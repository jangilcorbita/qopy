import { buildQrPhPayload, renderQrPhToCanvas, downloadQrCardPng, setOnEmblemReady } from "./qrph.js";
import {
    runHeroEntrance,
    initScrollReveals,
    initWorkflowRail,
    moveTabIndicator,
    moveNavIndicator,
    animateFileRows,
    animateSwap,
    initSpotlights,
} from "./motion.js";
import { initScrollStage } from "./scroll-stage.js";
import { createKioskLocator } from "./kiosk-map.js";

const params = new URLSearchParams(window.location.search);
const sessionId = params.get("session");
const isWalkIn = Boolean(sessionId);
const isDebug = params.get("debug") === "1";

const STORAGE_KEY = "qopy_active_order_v1";
const RECENT_KEY = "qopy_recent_orders_v1";
const TERMINAL_STATUSES = new Set(["done", "pricing_failed", "expired"]);
const MAX_PDF_FILES = 20;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_RECENT = 5;

const $ = (id) => document.getElementById(id);
const form = $("order-form");
const fileInput = $("pdf-input");
const addFilesBtn = $("add-files-btn");
const fileQueueEl = $("file-queue");
const queueSummaryEl = $("queue-summary");
const submitBtn = $("submit-btn");
const errEl = $("error");
const resultBox = $("result");
const wsPill = $("ws-pill");
const kioskStatusPill = $("kiosk-status-pill");
const liveKioskBadge = $("live-kiosk-badge");
const healthBar = $("health-bar");
const modeSubtitle = $("mode-subtitle");
const cardKicker = $("card-kiosk-kicker");

const navIndicator = $("nav-indicator");
const tabIndicator = $("tab-indicator");
const tabNew = $("tab-new");
const tabTrack = $("tab-track");
const recentCountBadge = $("recent-count-badge");
const panelNew = $("panel-new");
const panelTrack = $("panel-track");
const trackForm = $("track-form");
const trackInput = $("track-input");
const trackError = $("track-error");
const recentWrap = $("recent-orders-wrap");
const recentList = $("recent-orders-list");

let config = {
    default_kiosk_id: "kiosk-01",
    kiosk_online: null,
    other_bank_min_php: 10,
    qrph_account: "",
    qrph_suffix: "",
};
let kioskId = params.get("kiosk") || "kiosk-01";
let kiosksList = [];
let activeKioskMeta = null;
let activeTab = "new";
let activeNavId = "";
let selectedFiles = [];
let currentOrderId = null;
let currentOrderCode = null;
let currentOrder = null;
let currentFilenames = [];
let lastRenderedStatus = null;
let methodSwitching = false;
let onlinePayOnline = null;
let socket = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let pdfLibPromise = null;

if (isWalkIn) {
    document.body.classList.add("walkin-mode");
    if (cardKicker) cardKicker.textContent = "WALK-IN UPLOAD";
    modeSubtitle.textContent = "Send PDF(s) straight to the kiosk screen";
    $("advance-fields").style.display = "none";
    submitBtn.textContent = "Upload PDF to qopy";
}
if (healthBar) healthBar.style.display = "block";

const escapeHtml = (s) =>
    String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const formatBytes = (b) =>
    b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`;

const hasActiveOrder = () =>
    Boolean(currentOrderId && !(currentOrder && TERMINAL_STATUSES.has(currentOrder.status)));

function timeAgo(ts) {
    const mins = Math.max(0, Math.floor((Date.now() - Number(ts || Date.now())) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`;
}

/* Navbar Scroll-Spy with Sliding Spring Indicator */
function initNavScrollSpy() {
    const links = Array.from(document.querySelectorAll(".nav-links a[href^='#']"));
    if (!links.length || !("IntersectionObserver" in window)) return;

    const pairs = links
        .map((a) => ({ a, el: document.querySelector(a.getAttribute("href")) }))
        .filter((p) => p.el);

    const setActive = (id, instant = false) => {
        if (activeNavId === id && !instant) return;
        activeNavId = id;
        let activeLink = null;
        pairs.forEach(({ a, el }) => {
            const match = el.id === id;
            a.classList.toggle("active", match);
            if (match) activeLink = a;
        });
        moveNavIndicator(navIndicator, activeLink, instant);
    };

    const io = new IntersectionObserver(
        (entries) => {
            const visible = entries
                .filter((e) => e.isIntersecting)
                .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
            if (visible.length) setActive(visible[0].target.id);
        },
        { rootMargin: "-20% 0px -60% 0px", threshold: 0 }
    );
    pairs.forEach(({ el }) => io.observe(el));

    const hero = $("top");
    if (hero) {
        new IntersectionObserver(
            (entries) => {
                if (entries[0]?.isIntersecting) setActive("");
            },
            { threshold: 0.55 }
        ).observe(hero);
    }

    window.addEventListener("resize", () => {
        const current = pairs.find(({ el }) => el.id === activeNavId)?.a || null;
        moveNavIndicator(navIndicator, current, true);
    });
}

/* Kiosk Selection and Status */
function applySelectedKiosk(meta, { reconnect = false } = {}) {
    if (!meta) return;
    const kioskChanged = kioskId !== meta.kiosk_id;
    activeKioskMeta = meta;
    kioskId = meta.kiosk_id;
    config.kiosk_online = Boolean(meta.online);

    const navName = $("nav-kiosk-name");
    if (kioskStatusPill) {
        kioskStatusPill.className = `nav-kiosk-btn ${meta.online ? "online" : "offline"}`;
    }
    if (navName) {
        navName.textContent = `${meta.name} · ${meta.online ? "Online" : "Offline"}`;
    }
    if (liveKioskBadge) {
        liveKioskBadge.textContent = `${meta.name} (${meta.kiosk_id}) · ${meta.online ? "Online" : "Offline"}`;
    }

    const bar = $("selected-kiosk-bar");
    const cardName = $("card-kiosk-name");
    const cardLoc = $("card-kiosk-loc");
    if (bar) bar.classList.toggle("is-offline", !meta.online);
    if (cardName) cardName.textContent = meta.name;
    if (cardLoc) {
        cardLoc.textContent = `${meta.location_label || "Self-Service Print Unit"}${meta.online ? "" : " · Offline"}`;
    }

    if (!isWalkIn) {
        try {
            const u = new URL(window.location.href);
            u.searchParams.set("kiosk", kioskId);
            history.replaceState(null, "", u.toString());
        } catch { }
    }

    renderFileQueue();

    if (reconnect && kioskChanged) {
        const targetId = kioskId;
        fetch(`/api/config?kiosk_id=${encodeURIComponent(targetId)}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((cfg) => {
                if (!cfg || targetId !== kioskId) return;
                config = cfg;
                if (currentOrder?.status === "awaiting_payment" && currentOrder.payment_method) {
                    renderActiveOrderQr();
                }
            })
            .catch(() => { });
        reconnectDelay = 1000;
        connectWebSocket();
    }
}

const locator = createKioskLocator({
    onSelectKiosk: (meta) => applySelectedKiosk(meta, { reconnect: true }),
});

/* Tabs */
function switchTab(tab, instant = false) {
    if (isWalkIn) return;
    activeTab = tab;
    const isNew = tab === "new";
    tabNew.classList.toggle("active", isNew);
    tabTrack.classList.toggle("active", !isNew);
    tabNew.setAttribute("aria-selected", String(isNew));
    tabTrack.setAttribute("aria-selected", String(!isNew));
    moveTabIndicator(tabIndicator, isNew ? tabNew : tabTrack, instant);

    panelNew.style.display = isNew ? "block" : "none";
    panelTrack.style.display = isNew ? "none" : "block";
    if (!instant) animateSwap(isNew ? panelNew : panelTrack, isNew ? -1 : 1);

    if (!isNew) {
        modeSubtitle.textContent = "Check your print order status";
        renderRecentOrders();
    } else {
        modeSubtitle.textContent = currentOrder
            ? "Order Status"
            : "Upload from anywhere, release with a 6-digit PIN";
    }
}

/* Recent Orders History */
function getRecentOrders() {
    try {
        const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}

function updateRecentCountBadge() {
    if (!recentCountBadge) return;
    const n = getRecentOrders().length;
    recentCountBadge.textContent = String(n);
    recentCountBadge.style.display = n > 0 ? "inline-flex" : "none";
}

function recordRecentOrder(orderId, filenames) {
    if (!orderId) return;
    const code = orderId.slice(0, 8).toUpperCase();
    const list = getRecentOrders().filter((x) => x.order_id !== orderId);
    list.unshift({
        order_id: orderId,
        order_code: code,
        filenames: Array.isArray(filenames) ? filenames : [],
        saved_at: Date.now(),
    });
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT))); } catch { }
    updateRecentCountBadge();
}

function renderRecentOrders() {
    const list = getRecentOrders();
    updateRecentCountBadge();
    if (!list.length) {
        recentWrap.style.display = "none";
        return;
    }
    recentWrap.style.display = "block";
    recentList.innerHTML = list
        .map((item) => {
            const label = item.filenames?.length ? item.filenames[0] : "Print Job";
            const extra = item.filenames?.length > 1 ? ` (+${item.filenames.length - 1})` : "";
            return `
                <button type="button" class="recent-item" data-recent-id="${escapeHtml(item.order_id)}">
                    <div>
                        <div class="recent-code">QPY-${escapeHtml(item.order_code)}</div>
                        <div class="recent-meta">${escapeHtml(label + extra)} · ${timeAgo(item.saved_at)}</div>
                    </div>
                    <span>→</span>
                </button>
            `;
        })
        .join("");
}

/* PDF Lazy Merge */
function loadPdfLib() {
    if (window.PDFLib) return Promise.resolve(window.PDFLib);
    if (!pdfLibPromise) {
        pdfLibPromise = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js";
            s.onload = () => resolve(window.PDFLib);
            s.onerror = () => reject(new Error("Could not load PDF merger library."));
            document.head.appendChild(s);
        });
    }
    return pdfLibPromise;
}

function addIncomingFiles(fileList) {
    const incoming = Array.from(fileList || []);
    errEl.textContent = "";
    let added = false;
    for (const f of incoming) {
        if (!f.name.toLowerCase().endsWith(".pdf")) { errEl.textContent = `"${f.name}" is not a PDF.`; continue; }
        if (f.size === 0) { errEl.textContent = `"${f.name}" is empty.`; continue; }
        if (selectedFiles.length >= MAX_PDF_FILES) { errEl.textContent = `Maximum ${MAX_PDF_FILES} PDFs.`; break; }
        const total = selectedFiles.reduce((s, x) => s + x.size, 0);
        if (total + f.size > MAX_TOTAL_BYTES) { errEl.textContent = `Total size exceeds ${formatBytes(MAX_TOTAL_BYTES)}.`; break; }
        if (!selectedFiles.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) {
            selectedFiles.push(f);
            added = true;
        }
    }
    renderFileQueue(added);
}

function renderFileQueue(animate = false) {
    const count = selectedFiles.length;
    const kioskOffline = !isWalkIn && activeKioskMeta && !activeKioskMeta.online;
    submitBtn.disabled = count === 0 || kioskOffline;

    if (count === 0) {
        fileQueueEl.style.display = "none";
        fileQueueEl.innerHTML = "";
        queueSummaryEl.style.display = "none";
        submitBtn.textContent = kioskOffline
            ? "Selected Kiosk is Offline"
            : isWalkIn
                ? "Upload PDF to qopy"
                : "Upload and Calculate Price";
        return;
    }

    const totalBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    fileQueueEl.style.display = "flex";
    fileQueueEl.innerHTML = selectedFiles
        .map((file, idx) => `
            <div class="file-item">
                <div class="file-idx">${idx + 1}</div>
                <div class="file-info">
                    <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
                    <div class="file-size">${formatBytes(file.size)}</div>
                </div>
                <div class="file-actions">
                    ${count > 1 ? `
                        <button type="button" class="file-act-btn" data-action="move" data-idx="${idx}" data-delta="-1" ${idx === 0 ? "disabled" : ""}>▲</button>
                        <button type="button" class="file-act-btn" data-action="move" data-idx="${idx}" data-delta="1" ${idx === count - 1 ? "disabled" : ""}>▼</button>
                    ` : ""}
                    <button type="button" class="file-act-btn remove" data-action="remove" data-idx="${idx}">✕</button>
                </div>
            </div>
        `)
        .join("");

    if (animate) animateFileRows(fileQueueEl);

    queueSummaryEl.style.display = "block";
    queueSummaryEl.textContent =
        count === 1
            ? `1 PDF selected (${formatBytes(totalBytes)})`
            : `${count} PDFs selected (${formatBytes(totalBytes)}), merged in order`;
    submitBtn.textContent = kioskOffline
        ? "Selected Kiosk is Offline"
        : isWalkIn
            ? count === 1 ? "Upload PDF to qopy" : `Merge and Upload ${count} PDFs to qopy`
            : count === 1 ? "Upload and Calculate Price" : `Merge and Upload ${count} PDFs`;
}

async function prepareUploadPdf(files) {
    if (files.length === 1) return files[0];
    const { PDFDocument } = await loadPdfLib();
    const merged = await PDFDocument.create();

    for (const file of files) {
        const bytes = await file.arrayBuffer();
        let src;
        try { src = await PDFDocument.load(bytes); }
        catch {
            try { src = await PDFDocument.load(bytes, { ignoreEncryption: true }); }
            catch { throw new Error(`Could not read "${file.name}". Ensure it is not password-protected.`); }
        }
        const indices = src.getPageIndices();
        if (!indices.length) throw new Error(`"${file.name}" has no pages.`);
        const copied = await merged.copyPages(src, indices);
        copied.forEach((p) => merged.addPage(p));
    }

    const out = await merged.save();
    const base = files[0].name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
    return new File([out], `${files.length}_PDFs_${base || "merged"}.pdf`, { type: "application/pdf" });
}

/* Active Order Session */
function saveOrderSession(orderId, filenames) {
    if (isWalkIn || !orderId) return;
    currentOrderId = orderId;
    currentOrderCode = orderId.slice(0, 8).toUpperCase();
    if (Array.isArray(filenames) && filenames.length) currentFilenames = filenames;
    recordRecentOrder(orderId, currentFilenames);
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ order_id: orderId, filenames: currentFilenames, saved_at: Date.now() }));
        const url = new URL(window.location.href);
        url.searchParams.set("order", orderId);
        history.replaceState(null, "", url.toString());
    } catch { }
}

function clearOrderSession(skipConfirm = false) {
    if (!skipConfirm && currentOrder) {
        const msg = currentOrder.status === "paid" && currentOrder.pin
            ? "You already paid for this order. Make sure you saved your 6-digit PIN before leaving. Continue?"
            : ["awaiting_payment", "pricing", "pricing_in_progress"].includes(currentOrder.status)
                ? "Leave this order and upload different PDF(s)?"
                : null;
        if (msg && !window.confirm(msg)) return;
    }

    currentOrderId = null;
    currentOrderCode = null;
    currentOrder = null;
    currentFilenames = [];
    lastRenderedStatus = null;
    selectedFiles = [];
    errEl.textContent = "";
    try {
        localStorage.removeItem(STORAGE_KEY);
        const url = new URL(window.location.href);
        url.searchParams.delete("order");
        history.replaceState(null, "", url.toString());
    } catch { }

    resultBox.style.display = "none";
    resultBox.innerHTML = "";
    form.style.display = "block";
    form.reset();
    fileInput.value = "";
    modeSubtitle.textContent = "Upload from anywhere, release with a 6-digit PIN";
    renderFileQueue();
    animateSwap(form, -1);
}

function renderActiveOrderQr() {
    if (onlinePayOnline === false) return;
    if (!currentOrder || !currentOrder.payment_method) return;
    if (!config.qrph_account || !config.qrph_suffix) {
        errEl.textContent = "Merchant payment QR is not configured on the server.";
        return;
    }
    const canvas = $("cloud-qr-canvas");
    if (!canvas) return;
    const amt = currentOrder.payment_method === "bank" ? currentOrder.amount_due : null;
    renderQrPhToCanvas(canvas, buildQrPhPayload(config.qrph_account, config.qrph_suffix, amt));
}

setOnEmblemReady(() => {
    if (currentOrder && currentOrder.status === "awaiting_payment" && currentOrder.payment_method) {
        renderActiveOrderQr();
    }
});

function buildStepper(status) {
    const idx = { pricing: 0, pricing_in_progress: 0, awaiting_payment: 1, paid: 2, printing: 3, done: 4 }[status] ?? 0;
    const labels = ["1. Analyze", "2. Pay", "3. PIN", "4. Print"];
    return `<div class="stepper">${labels.map((l, i) => `<div class="step ${i < idx ? "done" : i === idx ? "active" : ""}">${l}</div>`).join("")}</div>`;
}

function buildOrderCodeBar(order) {
    const code = order.order_code || (order.order_id ? order.order_id.slice(0, 8).toUpperCase() : "--------");
    const hasLink = Boolean(order.order_id || currentOrderId);
    return `
        <div class="order-code-bar">
            <span>CODE <strong>QPY-${escapeHtml(code)}</strong></span>
            <button type="button" class="mini-copy-btn" data-action="${hasLink ? "copy-link" : "copy-code"}">
                ${hasLink ? "Copy Track Link" : "Copy Code"}
            </button>
        </div>
    `;
}

function buildSummary(order) {
    const kioskObj = kiosksList.find((k) => k.kiosk_id === order.kiosk_id);
    const kioskLabel = kioskObj ? kioskObj.name : order.kiosk_id;
    const badges = currentFilenames.length
        ? `<div class="file-badges">${currentFilenames.slice(0, 3).map((n) => `<span class="file-badge">${escapeHtml(n)}</span>`).join("")}${currentFilenames.length > 3 ? `<span class="file-badge">+${currentFilenames.length - 3} more</span>` : ""}</div>`
        : "";
    const unitLine = kioskLabel ? `<div class="meta">Kiosk: <strong>${escapeHtml(kioskLabel)}</strong></div>` : "";
    const details = Number(order.pages) > 0
        ? `<div class="meta">${order.pages}p (${order.light_pages}L/${order.heavy_pages}H) × ${order.copies} · ${order.sheets_needed} sheet(s) · ${order.paper_size.toUpperCase()} (${order.color_mode.toUpperCase()})</div>`
        : `<div class="meta">${order.copies} copy(s) · ${order.paper_size.toUpperCase()} (${order.color_mode.toUpperCase()})</div>`;
    return badges + unitLine + details;
}

function matchesCurrentOrder(order) {
    if (!order) return false;
    if (currentOrderId && order.order_id && order.order_id === currentOrderId) return true;
    const incomingCode = (order.order_code || (order.order_id ? order.order_id.slice(0, 8) : "")).toUpperCase();
    return Boolean(currentOrderCode && incomingCode && incomingCode === currentOrderCode);
}

function renderOrder(order) {
    if (!matchesCurrentOrder(order)) return;
    const prevStatus = lastRenderedStatus;
    currentOrder = order;
    if (order.order_id) currentOrderId = order.order_id;
    currentOrderCode = (order.order_code || (order.order_id ? order.order_id.slice(0, 8) : currentOrderCode) || "").toUpperCase();
    lastRenderedStatus = order.status;

    if (activeTab !== "new") switchTab("new");
    form.style.display = "none";
    modeSubtitle.textContent = "Order Status";
    resultBox.style.display = "block";
    errEl.textContent = "";

    const codeBar = buildOrderCodeBar(order);
    const stepper = buildStepper(order.status);
    const summary = buildSummary(order);

    if (order.status === "pricing" || order.status === "pricing_in_progress") {
        resultBox.innerHTML = `${codeBar}${stepper}${summary}<div class="spinner"></div><div class="status-title">Analyzing Your PDF(s)</div><div class="meta">Calculating ink coverage on the kiosk. Safe to refresh or check from another device.</div><button type="button" class="btn-ghost" data-action="clear">Cancel and Upload Another</button>`;
    } else if (order.status === "awaiting_payment") {
        const amt = order.amount_str || Number(order.amount_due).toFixed(2);
        const isGcash = order.payment_method === "gcash";
        const isBank = order.payment_method === "bank";
        const payOffline = onlinePayOnline === false;

        let details = `<div class="meta">Choose <strong>GCash</strong> or <strong>Other Banks</strong> above to display the payment QR.</div>`;
        if (payOffline) {
            details = `<div class="pay-note" style="border-color:rgba(248,113,113,0.45);color:#fecaca;">Payment verification (OnlinePay) is currently <strong>Offline</strong>. QRPh payments are temporarily disabled — please wait until it comes back online before sending payment.</div>`;
        } else if (isGcash) {
            details = `<div class="qr-wrap"><canvas id="cloud-qr-canvas" class="qr-canvas"></canvas><div class="qr-caption">GCash Payment QR</div><button type="button" class="btn-secondary" data-action="download-qr">Save / Download QR PNG</button></div><div class="meta">Scan in <strong>GCash</strong> and enter the <strong>exact amount (₱${amt})</strong>. Your PIN appears once payment clears.</div>`;
        } else if (isBank) {
            details = `<div class="pay-note">Minimum payment for other banks is <strong>₱${Number(config.other_bank_min_php || 10).toFixed(2)}</strong>. Your QR charges <strong>₱${amt}</strong>.</div><div class="qr-wrap"><canvas id="cloud-qr-canvas" class="qr-canvas"></canvas><div class="qr-caption">Bank Transfer QR · ₱${amt}</div><button type="button" class="btn-secondary" data-action="download-qr">Save / Download QR PNG</button></div><div class="meta">Scan with Maya, BPI, SeaBank, GoTyme, or other supported banks. Amount is pre-filled.</div>`;
        }

        const disabledAttr = payOffline ? ' disabled style="opacity:0.45;cursor:not-allowed;"' : "";
        resultBox.innerHTML = `${codeBar}${stepper}${summary}<div class="amount">₱${amt}</div>
            <div class="pay-method-row">
                <button type="button" class="btn-method ${isGcash ? "active" : ""}" data-action="method" data-method="gcash"${disabledAttr}>GCash<small>Static QR</small></button>
                <button type="button" class="btn-method ${isBank ? "active" : ""}" data-action="method" data-method="bank"${disabledAttr}>Other Banks<small>Dynamic · ₱10 min</small></button>
            </div>${details}<button type="button" class="btn-ghost" data-action="clear">Cancel and Upload Another</button>`;
        if (!payOffline && order.payment_method) renderActiveOrderQr();
    } else if (order.status === "paid") {
        if (order.pin) {
            const pin = escapeHtml(order.pin);
            resultBox.innerHTML = `${codeBar}${stepper}<div class="ok">Payment Confirmed</div><div class="status-title">Ready to Print at Kiosk</div>${summary}
                <div class="pin-box"><div class="meta">Your 6-Digit Kiosk Release PIN</div><div class="pin">${pin}</div></div>
                <button type="button" class="btn-secondary" data-action="copy-pin">Copy PIN</button>
                <ol class="kiosk-steps"><li>Tap <strong>Redeem PIN</strong> on qopy and enter <strong>${pin}</strong>.</li><li>Load <strong>${order.sheets_needed} sheet(s)</strong> of <strong>${order.paper_size.toUpperCase()}</strong> paper.</li></ol>
                <button type="button" class="btn-ghost" data-action="clear">Start Another Order</button>`;
        } else {
            resultBox.innerHTML = `${codeBar}${stepper}<div class="ok">Payment Confirmed</div><div class="status-title">Paid and Ready to Print</div>${summary}
                <div class="pin-box"><div class="meta">For security, the 6-digit release PIN is only shown on the original device or full tracking link.</div></div>
                <button type="button" class="btn-ghost" data-action="clear-force">Track Another Order</button>`;
        }
    } else if (order.status === "printing") {
        resultBox.innerHTML = `${codeBar}${stepper}<div class="spinner"></div><div class="status-title">Printing at qopy Kiosk…</div>${summary}`;
    } else if (order.status === "done") {
        resultBox.innerHTML = `${codeBar}${stepper}<div class="ok">Print Job Complete</div>${summary}<div class="meta">Collect your printed pages from the output tray.</div><button type="button" data-action="clear-force">Upload More PDF(s)</button>`;
    } else {
        resultBox.innerHTML = `${codeBar}<div class="status-title" style="color:#fca5a5;">${order.status === "expired" ? "Order Expired" : "Could Not Analyze PDF"}</div><div class="meta">${escapeHtml(order.error_message || "Please upload your PDF(s) again.")}</div><button type="button" data-action="clear-force">Try Again</button>`;
    }

    if (prevStatus !== order.status) animateSwap(resultBox, 1);
}

async function fetchOrder(id) {
    if (!id) return;
    try {
        const res = await fetch(`/api/orders/${encodeURIComponent(id)}`);
        if (res.status === 404) { clearOrderSession(true); return; }
        if (res.ok) renderOrder(await res.json());
    } catch { }
}

async function trackByInput(rawInput) {
    trackError.textContent = "";
    let cleaned = String(rawInput || "").trim();
    if (!cleaned) return;

    try {
        if (cleaned.includes("http") || cleaned.includes("order=")) {
            const parsed = new URL(cleaned.startsWith("http") ? cleaned : `https://x.local/?${cleaned}`);
            const fromUrl = parsed.searchParams.get("order");
            if (fromUrl) cleaned = fromUrl.trim();
        }
    } catch { }

    const codeParam = cleaned.replace(/^qpy-/i, "").trim();
    const recentMatch = getRecentOrders().find(
        (x) => x.order_id.toLowerCase() === codeParam.toLowerCase() || x.order_code.toLowerCase() === codeParam.toLowerCase()
    );

    const endpoint = recentMatch
        ? `/api/orders/${encodeURIComponent(recentMatch.order_id)}`
        : `/api/orders/track/${encodeURIComponent(codeParam)}`;

    $("track-btn").disabled = true;
    try {
        const res = await fetch(endpoint);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            trackError.textContent = data.error || "Order not found.";
            return;
        }
        currentFilenames = recentMatch?.filenames || [];
        if (data.order_id) {
            saveOrderSession(data.order_id, currentFilenames);
        } else {
            currentOrderId = null;
            currentOrderCode = data.order_code;
        }

        if (data.kiosk_id && data.kiosk_id !== kioskId) {
            const matchKiosk = kiosksList.find((k) => k.kiosk_id === data.kiosk_id);
            if (matchKiosk) applySelectedKiosk(matchKiosk, { reconnect: true });
        }

        renderOrder(data);
    } catch {
        trackError.textContent = "Connection error. Please try again.";
    } finally {
        $("track-btn").disabled = false;
    }
}

/* WebSocket */
function connectWebSocket() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (socket) {
        const old = socket;
        socket = null;
        try { old.close(); } catch { }
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws?kiosk_id=${encodeURIComponent(kioskId)}`);
    socket = ws;

    ws.addEventListener("open", () => {
        if (ws !== socket) return;
        reconnectDelay = 1000;
        wsPill.textContent = "Connected";
        wsPill.classList.add("live");
        if (hasActiveOrder()) fetchOrder(currentOrderId);
    });

    ws.addEventListener("message", (ev) => {
        if (ws !== socket || ev.data === "pong") return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.event === "order.updated") {
            const incoming = msg.order;
            if (!matchesCurrentOrder(incoming)) return;
            if (incoming.status === "paid" && !incoming.pin && currentOrderId) {
                fetchOrder(currentOrderId);
            } else {
                renderOrder(incoming);
            }
        } else if (msg.event === "device.status") {
            const prev = onlinePayOnline;
            onlinePayOnline = msg.online === true;
            if (healthBar) {
                healthBar.style.display = "block";
                healthBar.textContent = onlinePayOnline
                    ? "OnlinePay: Online"
                    : "OnlinePay: Offline — QRPh payments temporarily unavailable";
                healthBar.style.color = onlinePayOnline ? "" : "#fca5a5";
            }
            if (prev !== onlinePayOnline && currentOrder && currentOrder.status === "awaiting_payment") {
                renderOrder(currentOrder);
            }
        }
    });

    ws.addEventListener("close", () => {
        if (ws !== socket) return;
        wsPill.textContent = "Reconnecting…";
        wsPill.classList.remove("live");
        reconnectTimer = setTimeout(connectWebSocket, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 1.5, 10000);
    });

    ws.addEventListener("error", () => {
        if (ws !== socket) return;
        try { ws.close(); } catch { }
    });
}

/* Event Listeners */
tabNew.addEventListener("click", () => switchTab("new"));
tabTrack.addEventListener("click", () => {
    switchTab("track");
    setTimeout(() => trackInput.focus({ preventScroll: true }), 180);
});

$("kiosk-status-pill")?.addEventListener("click", () => locator.openAndLoad());
$("change-kiosk-btn")?.addEventListener("click", () => locator.openAndLoad());
$("stage-cta-btn")?.addEventListener("click", () => {
    if (activeTab !== "new") switchTab("new");
});

trackForm.addEventListener("submit", (e) => {
    e.preventDefault();
    trackByInput(trackInput.value);
});

recentList.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-recent-id]");
    if (!btn) return;
    trackByInput(btn.dataset.recentId);
});

$("clear-recent-btn")?.addEventListener("click", () => {
    try { localStorage.removeItem(RECENT_KEY); } catch { }
    renderRecentOrders();
});

addFilesBtn.addEventListener("click", () => fileInput.click());

/* Drag-and-Drop PDF Support */
["dragenter", "dragover"].forEach((evt) => {
    addFilesBtn.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        addFilesBtn.classList.add("is-dragover");
    });
});
["dragleave", "dragend"].forEach((evt) => {
    addFilesBtn.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        addFilesBtn.classList.remove("is-dragover");
    });
});
addFilesBtn.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    addFilesBtn.classList.remove("is-dragover");
    if (e.dataTransfer?.files?.length) addIncomingFiles(e.dataTransfer.files);
});

fileQueueEl.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    if (btn.dataset.action === "remove") selectedFiles.splice(idx, 1);
    else if (btn.dataset.action === "move") {
        const target = idx + Number(btn.dataset.delta);
        if (target >= 0 && target < selectedFiles.length) {
            [selectedFiles[idx], selectedFiles[target]] = [selectedFiles[target], selectedFiles[idx]];
        }
    }
    errEl.textContent = "";
    renderFileQueue(false);
});

resultBox.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === "clear") clearOrderSession(false);
    else if (action === "clear-force") clearOrderSession(true);
    else if (action === "download-qr" && currentOrder) {
        if (onlinePayOnline === false) return;
        downloadQrCardPng($("cloud-qr-canvas"), currentOrder);
    }
    else if (action === "copy-pin" && currentOrder?.pin) {
        try {
            await navigator.clipboard.writeText(String(currentOrder.pin));
            btn.textContent = "PIN Copied";
            setTimeout(() => { btn.textContent = "Copy PIN"; }, 1800);
        } catch { }
    } else if (action === "copy-link" && (currentOrder?.order_id || currentOrderId)) {
        const u = new URL(window.location.href);
        u.searchParams.set("order", currentOrder?.order_id || currentOrderId);
        try {
            await navigator.clipboard.writeText(u.toString());
            btn.textContent = "Link Copied";
            setTimeout(() => { btn.textContent = "Copy Track Link"; }, 1800);
        } catch { }
    } else if (action === "copy-code" && currentOrderCode) {
        try {
            await navigator.clipboard.writeText(`QPY-${currentOrderCode}`);
            btn.textContent = "Copied";
            setTimeout(() => { btn.textContent = "Copy Code"; }, 1800);
        } catch { }
    } else if (action === "method" && currentOrderId && !methodSwitching) {
        if (onlinePayOnline === false) {
            errEl.textContent = "Payment verification (OnlinePay) is currently offline. Please wait until it comes back online.";
            return;
        }
        if (currentOrder?.payment_method === btn.dataset.method) return;
        if (
            currentOrder?.payment_method &&
            !window.confirm("Switch payment method? Only switch if you haven't sent payment yet.")
        ) {
            return;
        }
        methodSwitching = true;
        errEl.textContent = "";
        resultBox.querySelectorAll("button.btn-method").forEach((b) => {
            b.classList.toggle("active", b === btn);
        });
        try {
            const res = await fetch(`/api/orders/${currentOrderId}/method`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ method: btn.dataset.method }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                errEl.textContent = data.error || "Could not select payment method.";
                if (currentOrder) renderOrder(currentOrder);
            } else {
                renderOrder(data);
            }
        } catch {
            errEl.textContent = "Network error. Please try again.";
            if (currentOrder) renderOrder(currentOrder);
        } finally {
            methodSwitching = false;
        }
    }
});

fileInput.addEventListener("change", () => {
    addIncomingFiles(fileInput.files);
    fileInput.value = "";
});

form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!selectedFiles.length) return;
    if (!isWalkIn && activeKioskMeta && !activeKioskMeta.online) {
        errEl.textContent = "Selected kiosk is currently offline. Choose another kiosk below.";
        return;
    }

    errEl.textContent = "";
    submitBtn.disabled = true;

    const files = [...selectedFiles];
    const names = files.map((f) => f.name);
    try {
        form.style.display = "none";
        resultBox.style.display = "block";
        resultBox.innerHTML = `<div class="spinner"></div><div class="meta">${files.length > 1 ? `Merging and uploading ${files.length} PDFs…` : `Uploading ${escapeHtml(names[0])}…`}</div>`;
        animateSwap(resultBox, 1);

        const pdf = await prepareUploadPdf(files);
        const fd = new FormData();
        fd.append("kiosk_id", kioskId);
        fd.append("pdf_file", pdf);

        if (isWalkIn) {
            fd.append("session", sessionId);
            const res = await fetch("/api/kiosk-upload", { method: "POST", body: fd });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || "Upload failed.");
            resultBox.innerHTML = `<div class="ok">Sent to qopy Kiosk</div><div class="meta">Check the kiosk screen for your price and payment QR.</div>`;
            animateSwap(resultBox, 1);
            return;
        }

        const colorMode = $("color-mode").value;
        const paperSize = $("paper-size").value;
        const copies = Number($("copies-input").value || 1);
        fd.append("color_mode", colorMode);
        fd.append("paper_size", paperSize);
        fd.append("copies", String(copies));

        const res = await fetch("/api/orders", { method: "POST", body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Upload failed.");

        saveOrderSession(data.order_id, names);
        renderOrder({
            order_id: data.order_id,
            order_code: data.order_id.slice(0, 8).toUpperCase(),
            kiosk_id: kioskId,
            status: "pricing",
            color_mode: colorMode,
            paper_size: paperSize,
            copies,
            pages: 0,
            light_pages: 0,
            heavy_pages: 0,
            sheets_needed: 0,
            amount_due: 0,
        });
    } catch (err) {
        form.style.display = "block";
        resultBox.style.display = "none";
        errEl.textContent = err?.message || "Network error. Please try again.";
        renderFileQueue();
    }
});

window.addEventListener("resize", () => {
    if (!isWalkIn) moveTabIndicator(tabIndicator, activeTab === "new" ? tabNew : tabTrack, true);
});
document.addEventListener("visibilitychange", () => {
    if (!document.hidden && hasActiveOrder()) fetchOrder(currentOrderId);
});

setInterval(() => {
    if (!hasActiveOrder()) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) fetchOrder(currentOrderId);
}, 5000);

// Keep WebSocket alive across mobile NATs while tab is visible
setInterval(() => {
    if (!document.hidden && socket && socket.readyState === WebSocket.OPEN) {
        try { socket.send("ping"); } catch { }
    }
}, 45000);

/* Boot */
(async function init() {
    runHeroEntrance();
    initScrollReveals();
    initSpotlights();
    if (!isWalkIn) {
        initNavScrollSpy();
        initWorkflowRail();
        updateRecentCountBadge();
        moveTabIndicator(tabIndicator, tabNew, true);
        initScrollStage({
            bgColor: "auto",
            desktop: {
                folder: "/frames-hd",
                prefix: "frame_",
                pad: 4,
                ext: "jpg",
                frameCount: 240,
                fit: "contain",
                lookahead: 14,
                lookbehind: 5,
                anchorCount: 16,
            },
            mobile: {
                folder: "/frames-sm",
                prefix: "frame_",
                pad: 4,
                ext: "jpg",
                frameCount: 240,
                fit: "contain",
                lookahead: 10,
                lookbehind: 4,
                anchorCount: 14,
            },
        });
    }

    const urlKiosk = params.get("kiosk");
    const cfgUrl = urlKiosk ? `/api/config?kiosk_id=${encodeURIComponent(urlKiosk)}` : "/api/config";
    try {
        const [cfgRes, kiosksRes] = await Promise.all([
            fetch(cfgUrl),
            isWalkIn ? Promise.resolve(null) : fetch("/api/kiosks"),
        ]);
        if (cfgRes?.ok) config = await cfgRes.json();
        if (kiosksRes?.ok) {
            const kData = await kiosksRes.json();
            kiosksList = kData.kiosks || [];
        }
    } catch { }

    kioskId = urlKiosk || config.kiosk_id || config.default_kiosk_id || "kiosk-01";
    const initialMeta =
        kiosksList.find((k) => k.kiosk_id === kioskId) ||
        kiosksList[0] || {
            kiosk_id: kioskId,
            name: kioskId,
            location_label: "Self-Service Print Unit",
            online: Boolean(config.kiosk_online),
        };

    applySelectedKiosk(initialMeta, { reconnect: false });

    if (!isWalkIn) {
        locator.setData(kiosksList, initialMeta.kiosk_id);
    }

    connectWebSocket();

    if (!isWalkIn) {
        const urlOrder = params.get("order");
        let stored = null;
        try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch { }
        const oid = urlOrder || stored?.order_id;
        if (oid) {
            currentOrderId = oid;
            currentOrderCode = oid.slice(0, 8).toUpperCase();
            currentFilenames = stored?.order_id === oid ? (stored.filenames || []) : [];
            saveOrderSession(oid, currentFilenames);
            form.style.display = "none";
            resultBox.style.display = "block";
            resultBox.innerHTML = `<div class="spinner"></div><div class="meta">Restoring order session…</div>`;
            await fetchOrder(oid);
        }
    }
})();