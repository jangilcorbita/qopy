import { icon, escapeHtml, cleanLabel, RATES, getSavedKioskId, saveKioskId, formatBytes } from "./utils.js?v=6";
import { buildQrPhPayload, renderQrPhToCanvas, downloadQrCardPng, setOnEmblemReady, whenQrReady } from "./qrph.js?v=7";
import {
    runHeroEntrance,
    animateFileRows,
    animateSwap,
    initSpotlights,
} from "./motion.js?v=13";
import { createPrintPreview, formatCompactRange, renderPdfThumbDataUrl } from "./preview.js?v=10";
import {
    MAX_PREVIEW_BYTES,
    TERMINAL_ORDER_STATUSES,
    getOrderStorageKey,
    findStoredOrder,
    upsertOrderHistory,
    saveOrderPreview,
    loadOrderPreviewBlob,
    loadOrderSourceFiles,
    deleteOrderPreview,
} from "./order-store.js?v=9";
import { createOrderTracker } from "./track-order.js?v=14";

const params = new URLSearchParams(window.location.search);
const sessionId = params.get("session");
const isWalkIn = Boolean(sessionId);
const isDebug = params.get("debug") === "1";

const STORAGE_KEY = "qopy_active_order_v1";
const DRAFT_DB_NAME = "qopy_drafts_v1";
const DRAFT_STORE = "drafts";
const DRAFT_META_PREFIX = "qopy_draft_meta_v2:";
const WALKIN_DONE_PREFIX = "qopy_walkin_done_v1:";
const WALKIN_DRAFT_TTL_MS = 2 * 60 * 60 * 1000;
const ADVANCE_DRAFT_TTL_MS = 30 * 60 * 1000;
const DRAFT_KEY = isWalkIn ? `walkin:${sessionId}` : "advance";
const DRAFT_TTL_MS = isWalkIn ? WALKIN_DRAFT_TTL_MS : ADVANCE_DRAFT_TTL_MS;

const TERMINAL_STATUSES = TERMINAL_ORDER_STATUSES;
const MAX_PDF_FILES = 20;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_PRINT_PAGES = 500;

const PAPER_POINTS = {
    a4: [595.28, 841.89],
    short: [612, 792],
    long: [612, 936],
};

const $ = (id) => document.getElementById(id);
const form = $("order-form");
const fileInput = $("pdf-input");
const addFilesBtn = $("add-files-btn");
const fileQueueEl = $("file-queue");
const queueSummaryEl = $("queue-summary");
const submitBtn = $("submit-btn");
const errEl = $("error");
const resultBox = $("result");
const payWorkspace = $("pay-workspace");
const orderPaymentCard = $("order-payment-card");
const orderPaymentBody = $("order-payment-body");
const uploadCardHead = document.querySelector(".upload-card-head");
const healthBar = $("health-bar");
const modeSubtitle = $("mode-subtitle");
const cardKicker = $("card-kiosk-kicker");

const orderPaperSection = $("order-paper-section");
const sizeSelect = $("paper-size");
const pdfEditorPanel = $("pdf-editor-panel");
const pdfEditorKicker = $("pdf-editor-kicker");
const pdfEditorFilename = $("pdf-editor-filename");
const btnModePdf = $("btn-mode-pdf");
const btnModePage = $("btn-mode-page");
const pageOverrideCountBadge = $("page-override-count");
const pdfSettingsView = $("pdf-settings-view");
const pageSettingsView = $("page-settings-view");

const pageRangeSection = $("page-range-section");
const pageRangeBadge = $("page-range-badge");
const btnJumpPreview = $("btn-jump-preview");
const btnPagesAll = $("btn-pages-all");
const btnPagesCustom = $("btn-pages-custom");
const customPagesWrap = $("custom-pages-wrap");
const pageRangeInput = $("page-range-input");
const pageRangeMeta = $("page-range-meta");

const orientationSection = $("orientation-section");
const btnOrientPortrait = $("btn-orient-portrait");
const btnOrientLandscape = $("btn-orient-landscape");
const advanceFields = $("advance-fields");
const colorSelect = $("color-mode");
const copiesInput = $("copies-input");
const btnApplyAllPdfs = $("btn-apply-all-pdfs");
const btnSaveNextPdf = $("btn-save-next-pdf");
const pdfSaveToast = $("pdf-save-toast");

const btnPagePrev = $("btn-page-prev");
const btnPageNext = $("btn-page-next");
const pageEditorTitle = $("page-editor-title");
const pageEditorStateBadge = $("page-editor-state-badge");
const pageAdvanceFields = $("page-advance-fields");
const pageCopiesInput = $("page-copies-input");
const btnPgCopiesInherit = $("btn-pg-copies-inherit");
const pageResetFooter = $("page-reset-footer");
const btnResetPage = $("btn-reset-page");

const modifyBanner = $("modify-banner");
const modifyBannerCode = $("modify-banner-code");
const modifyBannerNote = $("modify-banner-note");
const modifyCancelBtn = $("modify-cancel-btn");

const viewNew = $("view-new");
const viewTrack = $("view-track");
const viewSaved = $("view-saved");
const navNew = $("nav-new");
const navTrack = $("nav-track");
const navSaved = $("nav-saved");
const trackForm = $("track-form");
const trackInput = $("track-input");
const trackPasteBtn = $("track-paste-btn");
const trackError = $("track-error");

const stageStepper = $("order-stage-stepper");
const cardKioskStatus = $("card-kiosk-status");
const cardKioskStatusText = $("card-kiosk-status-text");
const changeKioskLink = $("change-kiosk-btn");


let config = {
    default_kiosk_id: "kiosk-01",
    kiosk_online: null,
    kiosk_busy: false,
    kiosk_dry_run: false,
    session_active: null,
    other_bank_min_php: 10,
};
let kioskId = params.get("kiosk") || (!isWalkIn ? getSavedKioskId() : "") || "kiosk-01";
let kiosksList = [];
let activeKioskMeta = null;
let activeTab = "new";

// Per-PDF & Per-Page state model
const preColor = params.get("color") === "color" ? "color" : "bw";
const preSize = ["a4", "short", "long"].includes(params.get("size")) ? params.get("size") : "a4";
const preOrient = params.get("orientation") === "landscape" ? "landscape" : "portrait";

let orderPaperSize = preSize;
let selectedFiles = [];
const fileMetaMap = new WeakMap();
const fileSettingsMap = new WeakMap();
let activeFileIdx = 0;
let editorMode = "pdf"; // "pdf" | "page"
let activePageNum = 1; // 1-based page index inside selectedFiles[activeFileIdx]
let toastTimer = null;

let modifyingOrder = null;
let walkinSessionClosed = false;
let walkinSubmitting = false;
let walkinUploaded = false;
let draftReady = false;
let draftDbPromise = null;
let draftFileSaveChain = Promise.resolve();
let pendingPreviewSave = Promise.resolve();
const hydratingOrders = new Map();
const hydratedFailedSig = new Map();
let currentOrderId = null;
let currentOrderCode = null;
let currentOrder = null;
let currentFilenames = [];
let lastRenderedStatus = null;
let methodSwitching = false;
let autoSelectedOrderId = null;
let qrInteractedOrderId = null;
let orderRenderSeq = 0;
let socket = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let pdfLibPromise = null;

if (isWalkIn) {
    document.title = "Walk-In Upload";
    document.body.classList.add("walkin-mode");
    if (cardKicker) cardKicker.textContent = "WALK-IN UPLOAD";
    if (modeSubtitle) modeSubtitle.textContent = "Send PDF(s) straight to the kiosk screen";
    if (orderPaperSection) orderPaperSection.style.display = "none";
    if (advanceFields) advanceFields.style.display = "none";
    if (pageAdvanceFields) pageAdvanceFields.style.display = "none";
    submitBtn.textContent = "Upload";
} else if (sizeSelect) {
    sizeSelect.value = orderPaperSize;
}
if (isDebug) healthBar.style.display = "block";

/* ---------- Per-PDF / Per-Page Settings Helpers ---------- */
function createDefaultFileSettings(overrides = {}) {
    return {
        colorMode: overrides.colorMode === "color" ? "color" : preColor,
        orientation: overrides.orientation === "landscape" ? "landscape" : preOrient,
        copies: Math.max(1, Math.min(500, parseInt(overrides.copies, 10) || 1)),
        pageRangeMode: overrides.pageRangeMode === "custom" ? "custom" : "all",
        pageRangeText: overrides.pageRangeMode === "custom" ? String(overrides.pageRangeText || "") : "",
        pageOverrides: normalizePageOverrides(overrides.pageOverrides),
    };
}

function normalizePageOverrides(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
        const p = parseInt(k, 10);
        if (!Number.isInteger(p) || p < 1 || !v || typeof v !== "object") continue;
        const entry = {};
        if (v.colorMode === "bw" || v.colorMode === "color") entry.colorMode = v.colorMode;
        if (v.orientation === "portrait" || v.orientation === "landscape") entry.orientation = v.orientation;
        const c = parseInt(v.copies, 10);
        if (Number.isInteger(c) && c >= 1 && c <= 500) entry.copies = c;
        if (Object.keys(entry).length) out[p] = entry;
    }
    return out;
}

function getFileSettings(file) {
    if (!file) return createDefaultFileSettings();
    let cfg = fileSettingsMap.get(file);
    if (!cfg) {
        cfg = createDefaultFileSettings();
        fileSettingsMap.set(file, cfg);
    }
    return cfg;
}

function getActiveFile() {
    if (!selectedFiles.length) return null;
    if (activeFileIdx < 0 || activeFileIdx >= selectedFiles.length) activeFileIdx = 0;
    return selectedFiles[activeFileIdx];
}

function serializeAllSettings() {
    return selectedFiles.map((f) => {
        const cfg = getFileSettings(f);
        return {
            name: f.name,
            size: f.size,
            colorMode: cfg.colorMode,
            orientation: cfg.orientation,
            copies: cfg.copies,
            pageRangeMode: cfg.pageRangeMode,
            pageRangeText: cfg.pageRangeText,
            pageOverrides: cfg.pageOverrides,
        };
    });
}

function applySerializedSettings(files, list) {
    if (!Array.isArray(files) || !Array.isArray(list)) return;
    files.forEach((f, idx) => {
        const saved = list[idx];
        if (saved && typeof saved === "object") {
            fileSettingsMap.set(f, createDefaultFileSettings(saved));
        }
    });
}

function showEditorToast(msg) {
    if (!pdfSaveToast) return;
    pdfSaveToast.textContent = msg;
    pdfSaveToast.classList.add("is-visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        pdfSaveToast.classList.remove("is-visible");
    }, 2000);
}

/* ---------- Page Range Parser (per-PDF 1..pageCount) ---------- */
function parsePageRange(raw, totalPages) {
    const cleaned = String(raw || "").replace(/[–—]/g, "-").trim();
    if (!cleaned) {
        return { ok: false, empty: true, pages: [], error: "" };
    }
    if (totalPages < 1) {
        return { ok: false, empty: false, pages: [], error: "Waiting for PDF page count." };
    }

    const parts = cleaned.split(",");
    const seen = new Set();
    let hadDuplicates = false;

    for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part) {
            return { ok: false, empty: false, pages: [], error: "Remove empty commas (e.g. 1-5, 8)." };
        }
        const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
        if (rangeMatch) {
            const start = Number(rangeMatch[1]);
            const end = Number(rangeMatch[2]);
            if (start < 1 || end < 1) {
                return { ok: false, empty: false, pages: [], error: "Page numbers must start at 1." };
            }
            if (start > end) {
                return { ok: false, empty: false, pages: [], error: `Invalid range "${part}": start must be <= end.` };
            }
            if (end > totalPages) {
                return {
                    ok: false,
                    empty: false,
                    pages: [],
                    error: `Page ${end} exceeds this PDF's ${totalPages} ${totalPages === 1 ? "page" : "pages"}.`,
                };
            }
            for (let p = start; p <= end; p++) {
                if (seen.has(p)) {
                    hadDuplicates = true;
                } else {
                    seen.add(p);
                    if (seen.size > MAX_PRINT_PAGES) {
                        return { ok: false, empty: false, pages: [], error: `Maximum ${MAX_PRINT_PAGES} pages per print job.` };
                    }
                }
            }
        } else if (/^\d+$/.test(part)) {
            const p = Number(part);
            if (p < 1) {
                return { ok: false, empty: false, pages: [], error: "Page numbers must start at 1." };
            }
            if (p > totalPages) {
                return {
                    ok: false,
                    empty: false,
                    pages: [],
                    error: `Page ${p} exceeds this PDF's ${totalPages} ${totalPages === 1 ? "page" : "pages"}.`,
                };
            }
            if (seen.has(p)) {
                hadDuplicates = true;
            } else {
                seen.add(p);
                if (seen.size > MAX_PRINT_PAGES) {
                    return { ok: false, empty: false, pages: [], error: `Maximum ${MAX_PRINT_PAGES} pages per print job.` };
                }
            }
        } else {
            return {
                ok: false,
                empty: false,
                pages: [],
                error: `Invalid entry "${part}". Use numbers, commas, and hyphens (e.g. 1-5, 8).`,
            };
        }
    }

    const pages = Array.from(seen);
    if (!pages.length) {
        return { ok: false, empty: true, pages: [], error: "Enter at least one page to print." };
    }
    return { ok: true, empty: false, pages, hadDuplicates, error: "" };
}

function getFileIncludedPages(file) {
    const meta = fileMetaMap.get(file);
    const total = meta?.status === "ready" ? meta.pageCount : 0;
    const cfg = getFileSettings(file);
    if (!total) {
        return { total: 0, ok: false, empty: true, pages: [], hadDuplicates: false, error: "" };
    }
    if (cfg.pageRangeMode !== "custom") {
        const pages = [];
        for (let p = 1; p <= total; p++) pages.push(p);
        return { total, ok: true, empty: false, pages, hadDuplicates: false, error: "" };
    }
    const parsed = parsePageRange(cfg.pageRangeText, total);
    return { total, ...parsed };
}

function getEffectivePageSpec(file, localPage, includedSet = null) {
    const cfg = getFileSettings(file);
    const ov = cfg.pageOverrides[localPage] || {};
    const included = includedSet ? includedSet.has(localPage) : true;
    const colorMode = isWalkIn ? "bw" : (ov.colorMode || cfg.colorMode);
    const orientation = ov.orientation || cfg.orientation;
    const copies = isWalkIn ? 1 : (ov.copies || cfg.copies);
    const hasOverride = Boolean(
        ov.orientation || (!isWalkIn && (ov.colorMode || ov.copies))
    );
    return { localPage, included, colorMode, orientation, copies, hasOverride, rawOverride: ov };
}

function buildFilePageSpecs(file) {
    const inc = getFileIncludedPages(file);
    if (!inc.total) return [];
    const incSet = new Set(inc.ok ? inc.pages : []);
    const specs = [];
    for (let p = 1; p <= inc.total; p++) {
        specs.push(getEffectivePageSpec(file, p, incSet));
    }
    return specs;
}

function getOrderPlanSummary() {
    let loading = false;
    let firstError = "";
    let totalSourcePages = 0;
    let totalIncludedPages = 0;
    let totalSheets = 0;
    let hasColor = false;
    let hasBw = false;
    let hasLandscape = false;
    let hasPortrait = false;
    let copySet = new Set();
    let anyCustomRange = false;

    for (let i = 0; i < selectedFiles.length; i++) {
        const file = selectedFiles[i];
        const meta = fileMetaMap.get(file);
        if (!meta || meta.status === "loading") {
            loading = true;
            continue;
        }
        if (meta.status === "error") {
            if (!firstError) firstError = meta.error || `Could not read "${file.name}".`;
            continue;
        }
        totalSourcePages += meta.pageCount;
        const cfg = getFileSettings(file);
        if (cfg.pageRangeMode === "custom") anyCustomRange = true;

        const inc = getFileIncludedPages(file);
        if (!inc.ok) {
            if (!firstError) {
                firstError = inc.error || `Select at least one page in "${file.name}".`;
            }
            continue;
        }

        const incSet = new Set(inc.pages);
        for (const p of inc.pages) {
            const sp = getEffectivePageSpec(file, p, incSet);
            totalIncludedPages++;
            totalSheets += sp.copies;
            copySet.add(sp.copies);
            if (sp.colorMode === "color") hasColor = true;
            else hasBw = true;
            if (sp.orientation === "landscape") hasLandscape = true;
            else hasPortrait = true;
        }
    }

    const uniformCopies = copySet.size === 1 ? Array.from(copySet)[0] : null;
    const isMixedColor = !isWalkIn && hasColor && hasBw;
    const primaryColor = hasColor ? "color" : "bw";
    const primaryOrientation = hasLandscape && !hasPortrait ? "landscape" : "portrait";

    if (!firstError && !loading && selectedFiles.length > 0) {
        if (totalIncludedPages < 1) {
            firstError = "Select at least one page to print.";
        } else if (uniformCopies === null && totalSheets > MAX_PRINT_PAGES) {
            firstError = `Combined print job has ${totalSheets} sheets (max ${MAX_PRINT_PAGES} when using mixed copy counts).`;
        } else if (uniformCopies !== null && totalIncludedPages > MAX_PRINT_PAGES) {
            firstError = `Document has ${totalIncludedPages} selected pages (max ${MAX_PRINT_PAGES}).`;
        }
    }

    return {
        loading,
        firstError,
        totalSourcePages,
        totalIncludedPages,
        totalSheets,
        uniformCopies,
        isMixedColor,
        primaryColor,
        primaryOrientation,
        anyCustomRange,
    };
}

function encodeColorModesRle(modes) {
    if (!modes.length) return "";
    const runs = [];
    let cur = modes[0] === "color" ? "c" : "b";
    let count = 1;
    for (let i = 1; i < modes.length; i++) {
        const next = modes[i] === "color" ? "c" : "b";
        if (next === cur) {
            count++;
        } else {
            runs.push(`${count > 1 ? count : ""}${cur}`);
            cur = next;
            count = 1;
        }
    }
    runs.push(`${count > 1 ? count : ""}${cur}`);
    return `qopy:v1:${runs.join(",")}`;
}

/* ---------- Draft Persistence (IndexedDB for PDFs + localStorage for settings) ---------- */
function openDraftDb() {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (!draftDbPromise) {
        draftDbPromise = new Promise((resolve) => {
            try {
                const req = indexedDB.open(DRAFT_DB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(DRAFT_STORE)) {
                        db.createObjectStore(DRAFT_STORE, { keyPath: "key" });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }
    return draftDbPromise;
}

function saveDraftMeta() {
    if (!draftReady || walkinSessionClosed || walkinUploaded) return;
    if (!selectedFiles.length) {
        try { localStorage.removeItem(DRAFT_META_PREFIX + DRAFT_KEY); } catch { }
        return;
    }
    const payload = {
        paperSize: orderPaperSize,
        activeFileIdx,
        pdfSettings: serializeAllSettings(),
        savedAt: Date.now(),
    };
    try {
        localStorage.setItem(DRAFT_META_PREFIX + DRAFT_KEY, JSON.stringify(payload));
    } catch { }
}

function loadDraftMeta() {
    try {
        const raw = localStorage.getItem(DRAFT_META_PREFIX + DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || Date.now() - Number(parsed.savedAt || 0) > DRAFT_TTL_MS) {
            localStorage.removeItem(DRAFT_META_PREFIX + DRAFT_KEY);
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

function persistDraftFiles() {
    if (!draftReady || walkinSessionClosed || walkinUploaded) return;
    const filesSnapshot = [...selectedFiles];
    draftFileSaveChain = draftFileSaveChain
        .then(async () => {
            const db = await openDraftDb();
            if (!db) return;
            if (!filesSnapshot.length) {
                await new Promise((resolve) => {
                    const tx = db.transaction(DRAFT_STORE, "readwrite");
                    tx.objectStore(DRAFT_STORE).delete(DRAFT_KEY);
                    tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
                });
                return;
            }
            const serialized = await Promise.all(
                filesSnapshot.map(async (f) => ({
                    name: f.name,
                    type: f.type || "application/pdf",
                    lastModified: f.lastModified || Date.now(),
                    buffer: await f.arrayBuffer(),
                }))
            );
            await new Promise((resolve) => {
                const tx = db.transaction(DRAFT_STORE, "readwrite");
                tx.objectStore(DRAFT_STORE).put({
                    key: DRAFT_KEY,
                    files: serialized,
                    savedAt: Date.now(),
                });
                tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
            });
        })
        .catch(() => { });
}

async function loadDraftFiles() {
    try {
        const db = await openDraftDb();
        if (!db) return [];
        const record = await new Promise((resolve) => {
            const tx = db.transaction(DRAFT_STORE, "readonly");
            const req = tx.objectStore(DRAFT_STORE).get(DRAFT_KEY);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
        if (!record || !Array.isArray(record.files) || !record.files.length) return [];
        if (Date.now() - Number(record.savedAt || 0) > DRAFT_TTL_MS) {
            deleteDraftFiles(DRAFT_KEY);
            return [];
        }
        return record.files.map(
            (item) =>
                new File([item.buffer], item.name || "document.pdf", {
                    type: item.type || "application/pdf",
                    lastModified: item.lastModified || Date.now(),
                })
        );
    } catch {
        return [];
    }
}

function deleteDraftFiles(key = DRAFT_KEY) {
    draftFileSaveChain = draftFileSaveChain
        .then(async () => {
            const db = await openDraftDb();
            if (!db) return;
            await new Promise((resolve) => {
                const tx = db.transaction(DRAFT_STORE, "readwrite");
                tx.objectStore(DRAFT_STORE).delete(key);
                tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
            });
        })
        .catch(() => { });
}

function clearDraft() {
    try { localStorage.removeItem(DRAFT_META_PREFIX + DRAFT_KEY); } catch { }
    deleteDraftFiles(DRAFT_KEY);
}

function markWalkinUploaded(sid) {
    if (!sid) return;
    try { localStorage.setItem(WALKIN_DONE_PREFIX + sid, String(Date.now())); } catch { }
}

function wasWalkinUploaded(sid) {
    if (!sid) return false;
    try {
        const ts = Number(localStorage.getItem(WALKIN_DONE_PREFIX + sid) || 0);
        if (!ts) return false;
        if (Date.now() - ts > WALKIN_DRAFT_TTL_MS) {
            localStorage.removeItem(WALKIN_DONE_PREFIX + sid);
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

function pruneStaleDrafts() {
    const now = Date.now();
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (!k) continue;
            if (k.startsWith(WALKIN_DONE_PREFIX)) {
                const ts = Number(localStorage.getItem(k) || 0);
                if (!ts || now - ts > WALKIN_DRAFT_TTL_MS) localStorage.removeItem(k);
            } else if (k.startsWith(DRAFT_META_PREFIX) || k.startsWith("qopy_draft_meta_v1:")) {
                const ttl = k.includes(":walkin:") ? WALKIN_DRAFT_TTL_MS : ADVANCE_DRAFT_TTL_MS;
                try {
                    const parsed = JSON.parse(localStorage.getItem(k) || "null");
                    if (!parsed || now - Number(parsed.savedAt || 0) > ttl) localStorage.removeItem(k);
                } catch {
                    localStorage.removeItem(k);
                }
            }
        }
    } catch { }

    openDraftDb()
        .then((db) => {
            if (!db) return;
            const tx = db.transaction(DRAFT_STORE, "readwrite");
            const store = tx.objectStore(DRAFT_STORE);
            const req = store.openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return;
                const val = cursor.value;
                const ttl = String(val?.key || "").startsWith("walkin:")
                    ? WALKIN_DRAFT_TTL_MS
                    : ADVANCE_DRAFT_TTL_MS;
                if (!val || now - Number(val.savedAt || 0) > ttl) {
                    cursor.delete();
                }
                cursor.continue();
            };
        })
        .catch(() => { });
}

/* ---------- Page Inclusion Mutation Helpers (Sync Range + Per-Page + Preview) ---------- */
function setActiveFileIncludedPages(nextPages) {
    const file = getActiveFile();
    if (!file) return;
    const meta = fileMetaMap.get(file);
    if (!meta || meta.status !== "ready" || meta.pageCount < 1) return;
    const cfg = getFileSettings(file);
    const clean = Array.from(new Set(nextPages))
        .filter((p) => p >= 1 && p <= meta.pageCount)
        .sort((a, b) => a - b);

    if (clean.length === meta.pageCount) {
        cfg.pageRangeMode = "all";
        cfg.pageRangeText = "";
    } else {
        cfg.pageRangeMode = "custom";
        cfg.pageRangeText = formatCompactRange(clean);
    }
    if (pageRangeInput) pageRangeInput.value = cfg.pageRangeText;
    saveDraftMeta();
    renderAllEditorUI(false);
}

function togglePageInclusion(pageNum, forceInclude = null) {
    const file = getActiveFile();
    if (!file) return;
    const inc = getFileIncludedPages(file);
    if (!inc.total) return;
    const set = new Set(inc.ok ? inc.pages : []);
    const currentlyIncluded = set.has(pageNum);
    const nextIncluded = forceInclude === null ? !currentlyIncluded : Boolean(forceInclude);
    if (nextIncluded) set.add(pageNum);
    else set.delete(pageNum);
    setActiveFileIncludedPages(Array.from(set));
}

function setEditorMode(mode, { pageNum = null } = {}) {
    const next = mode === "page" ? "page" : "pdf";
    editorMode = next;
    if (Number.isInteger(pageNum) && pageNum >= 1) {
        activePageNum = pageNum;
    }
    renderEditorPanel();
    if (next === "page") {
        printPreview.setPage(activePageNum, { scrollThumb: true });
    }
}

/* ---------- Print Preview Instance ---------- */
const printPreview = createPrintPreview({
    onTogglePage(pageNum) {
        togglePageInclusion(pageNum);
    },
    onOnlyCurrentPage(pageNum) {
        setActiveFileIncludedPages([pageNum]);
    },
    onSelectAllPages() {
        const file = getActiveFile();
        if (!file) return;
        const cfg = getFileSettings(file);
        cfg.pageRangeMode = "all";
        cfg.pageRangeText = "";
        if (pageRangeInput) pageRangeInput.value = "";
        saveDraftMeta();
        renderAllEditorUI(false);
    },
    onPageChange(pageNum) {
        activePageNum = pageNum;
        if (editorMode === "page") {
            renderPageEditorControls();
        }
    },
});

function hydrateOrderFromCloud(order, { force = false } = {}) {
    if (isWalkIn || !order?.order_id) return Promise.resolve(null);
    if (TERMINAL_STATUSES.has(order.status)) return Promise.resolve(null);

    const id = String(order.order_id).toLowerCase();
    const failSig = `${id}:${Number(order.updated_at || 0)}`;
    if (!force && hydratedFailedSig.get(id) === failSig) {
        return Promise.resolve(null);
    }
    if (hydratingOrders.has(id)) return hydratingOrders.get(id);

    const task = (async () => {
        try {
            const stored = findStoredOrder(id) || order;
            const storageKey = getOrderStorageKey({ order_id: id, order_code: stored.order_code });
            const existingBlob = await loadOrderPreviewBlob(storageKey);

            if (existingBlob) {
                if (!stored.preview_thumb || !stored.has_preview) {
                    const thumb = await renderPdfThumbDataUrl(existingBlob);
                    upsertOrderHistory({
                        order_id: id,
                        order_code: stored.order_code,
                        has_preview: true,
                        has_source_files: true,
                        preview_thumb: thumb || stored.preview_thumb || "",
                    });
                    if (activeTab === "saved") orderTracker.render();
                }
                hydratedFailedSig.delete(id);
                return existingBlob;
            }

            const res = await fetch(`/api/orders/${encodeURIComponent(id)}/pdf`);
            if (!res.ok) {
                hydratedFailedSig.set(id, failSig);
                return null;
            }

            const blob = await res.blob();
            if (!blob.size || blob.size > MAX_PREVIEW_BYTES) {
                hydratedFailedSig.set(id, failSig);
                return null;
            }

            const headerName = res.headers.get("X-Original-Filename") || "";
            const headerOrient = res.headers.get("X-Order-Orientation") || "";
            const latest = findStoredOrder(id) || stored;
            const primaryName =
                (latest.filenames && latest.filenames[0]) ||
                headerName ||
                `QPY-${(latest.order_code || id.slice(0, 8)).toUpperCase()}.pdf`;

            const pdfFile = new File([blob], primaryName, {
                type: "application/pdf",
                lastModified: Number(latest.updated_at || latest.created_at || Date.now()),
            });

            const [{ savedPreview, savedSource }, thumb] = await Promise.all([
                saveOrderPreview(storageKey, pdfFile, [pdfFile]),
                renderPdfThumbDataUrl(blob),
            ]);

            const names = latest.filenames?.length ? latest.filenames : [primaryName];
            const orient =
                headerOrient === "landscape" || headerOrient === "portrait"
                    ? headerOrient
                    : latest.orientation;

            upsertOrderHistory({
                order_id: id,
                order_code: latest.order_code || id.slice(0, 8).toUpperCase(),
                filenames: names,
                file_count: names.length,
                total_bytes: latest.total_bytes || blob.size,
                orientation: orient,
                has_preview: savedPreview,
                has_source_files: savedSource,
                preview_thumb: thumb || "",
            });

            hydratedFailedSig.delete(id);

            if (currentOrderId === id && !currentFilenames.length) {
                currentFilenames = names;
                if (currentOrder) renderOrder(currentOrder);
            }
            if (activeTab === "saved") orderTracker.render();

            return pdfFile;
        } catch {
            hydratedFailedSig.set(id, failSig);
            return null;
        } finally {
            hydratingOrders.delete(id);
        }
    })();

    hydratingOrders.set(id, task);
    return task;
}

const orderTracker = createOrderTracker({
    onOpenOrder: (order) => trackByInput(order.order_id || order.order_code),
    onModifyOrder: (order) => openOrderForModify(order),
    onHydrateOrder: (order) => hydrateOrderFromCloud(order),
    getKioskMeta: (id) => kiosksList.find((k) => k.kiosk_id === id) || null,
});

function capturePreviewThumb() {
    const src = $("preview-canvas");
    if (!src || !src.width || !src.height) return "";
    try {
        const maxW = 160;
        const scale = Math.min(1, maxW / src.width);
        const w = Math.max(1, Math.round(src.width * scale));
        const h = Math.max(1, Math.round(src.height * scale));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(src, 0, 0, w, h);
        return c.toDataURL("image/jpeg", 0.72);
    } catch {
        return "";
    }
}

function renderModifyBanner() {
    if (!modifyBanner) return;
    if (isWalkIn || !modifyingOrder) {
        modifyBanner.style.display = "none";
        return;
    }
    modifyBanner.style.display = "flex";
    const kickerEl = modifyBanner.querySelector(".modify-banner-kicker");
    if (kickerEl) {
        kickerEl.textContent = modifyingOrder.canUpdateInPlace
            ? "EDITING ORDER IN PLACE"
            : "REORDERING FROM SAVED ORDER";
    }
    if (modifyBannerCode) modifyBannerCode.textContent = `QPY-${modifyingOrder.order_code}`;
    if (modifyBannerNote) {
        modifyBannerNote.textContent =
            modifyingOrder.note ||
            (modifyingOrder.canUpdateInPlace
                ? "Changes will save directly to this order and re-calculate its price."
                : "Adjust settings or PDFs and upload to create a new quote.");
    }
}

async function openOrderForModify(order) {
    if (isWalkIn || !order) return;

    await pendingPreviewSave.catch(() => { });

    let incomingOrder = order;
    let stored = findStoredOrder(incomingOrder.order_id || incomingOrder.order_code || currentOrderId) || {};
    let resolvedOrderId = incomingOrder.order_id || stored.order_id || currentOrderId || null;

    if (!resolvedOrderId && (incomingOrder.order_code || stored.order_code) && !TERMINAL_STATUSES.has(incomingOrder.status)) {
        try {
            const lookupCode = incomingOrder.order_code || stored.order_code;
            const res = await fetch(`/api/orders/track/${encodeURIComponent(lookupCode)}`);
            if (res.ok) {
                const fresh = await res.json();
                if (fresh?.order_id) {
                    resolvedOrderId = fresh.order_id;
                    incomingOrder = { ...incomingOrder, ...fresh };
                    stored = upsertOrderHistory({ ...stored, ...fresh }) || stored;
                }
            }
        } catch { }
    }

    let merged = {
        ...stored,
        ...incomingOrder,
        order_id: resolvedOrderId,
        order_code: (incomingOrder.order_code || stored.order_code || (resolvedOrderId ? resolvedOrderId.slice(0, 8) : "")).toUpperCase(),
        filenames: incomingOrder.filenames?.length ? incomingOrder.filenames : (stored.filenames || []),
        orientation: incomingOrder.orientation || stored.orientation || "portrait",
        page_range_mode: incomingOrder.page_range_mode || stored.page_range_mode || "all",
        page_range_text: incomingOrder.page_range_text ?? stored.page_range_text ?? "",
        color_mode: incomingOrder.color_mode || stored.color_mode || "bw",
        paper_size: incomingOrder.paper_size || stored.paper_size || "a4",
        copies: Number(incomingOrder.copies || stored.copies || 1),
        pdf_settings: incomingOrder.pdf_settings || stored.pdf_settings || null,
    };

    const storageKey = getOrderStorageKey(merged);
    let { files: restoredFiles, isOriginal } = await loadOrderSourceFiles(storageKey);

    if (restoredFiles.length === 0 && merged.order_id && !TERMINAL_STATUSES.has(merged.status)) {
        await hydrateOrderFromCloud(merged, { force: true });
        const refreshed = findStoredOrder(merged.order_id) || {};
        merged = {
            ...merged,
            filenames: refreshed.filenames?.length ? refreshed.filenames : merged.filenames,
            orientation: refreshed.orientation || merged.orientation,
        };
        ({ files: restoredFiles, isOriginal } = await loadOrderSourceFiles(storageKey));
    }

    currentOrderId = null;
    currentOrderCode = null;
    currentOrder = null;
    currentFilenames = [];
    lastRenderedStatus = null;
    errEl.textContent = "";
    try {
        localStorage.removeItem(STORAGE_KEY);
        const url = new URL(window.location.href);
        url.searchParams.delete("order");
        history.replaceState(null, "", url.toString());
    } catch { }
    syncWsSubscription();

    autoSelectedOrderId = null;
    qrInteractedOrderId = null;
    setOrderLayoutActive(false);
    resultBox.style.display = "none";
    resultBox.innerHTML = "";
    form.style.display = "block";
    fileInput.value = "";
    updateOrderStepper(null);

    if (merged.kiosk_id && merged.kiosk_id !== kioskId) {
        const matchKiosk = kiosksList.find((k) => k.kiosk_id === merged.kiosk_id);
        if (matchKiosk) applySelectedKiosk(matchKiosk, { reconnect: true });
    }

    orderPaperSize = ["a4", "short", "long"].includes(merged.paper_size) ? merged.paper_size : "a4";
    if (sizeSelect) sizeSelect.value = orderPaperSize;

    selectedFiles = restoredFiles;
    activeFileIdx = 0;
    activePageNum = 1;
    editorMode = "pdf";

    if (restoredFiles.length > 0) {
        if (isOriginal && Array.isArray(merged.pdf_settings) && merged.pdf_settings.length === restoredFiles.length) {
            applySerializedSettings(restoredFiles, merged.pdf_settings);
        } else {
            restoredFiles.forEach((f) => {
                fileSettingsMap.set(
                    f,
                    createDefaultFileSettings({
                        colorMode: merged.color_mode,
                        orientation: merged.orientation,
                        copies: merged.copies,
                        pageRangeMode: isOriginal ? merged.page_range_mode : "all",
                        pageRangeText: isOriginal ? merged.page_range_text : "",
                    })
                );
            });
        }
    }

    const canUpdateInPlace =
        Boolean(merged.order_id) &&
        ["pricing", "pricing_in_progress", "awaiting_payment"].includes(merged.status);

    const note = canUpdateInPlace
        ? restoredFiles.length > 0
            ? "PDF(s) and settings loaded. Saving will update this order in place and re-calculate its price."
            : "Settings restored. Re-select your PDF document(s) below to update this order in place."
        : restoredFiles.length > 0
            ? isOriginal
                ? "PDF(s) and per-file customization loaded. Edit anything below and submit a new order."
                : "Saved print PDF and settings loaded. Edit settings or add/replace PDFs below."
            : "Settings restored. Re-select your PDF document(s) below to reorder.";

    modifyingOrder = {
        order_code: merged.order_code,
        order_id: merged.order_id || null,
        canUpdateInPlace,
        note,
    };

    renderModifyBanner();
    persistDraftFiles();
    saveDraftMeta();
    renderAllEditorUI(false);
    selectedFiles.forEach((f) => inspectFilePages(f));

    switchTab("new");
    if (modeSubtitle) {
        modeSubtitle.textContent = canUpdateInPlace
            ? `Editing order QPY-${merged.order_code}`
            : `Reordering from QPY-${merged.order_code}`;
    }
    $("kiosk-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
}


const hasActiveOrder = () =>
    Boolean(currentOrderId && !(currentOrder && TERMINAL_STATUSES.has(currentOrder.status)));

function showWalkinSessionEnded(
    message = "This upload session was cancelled or expired. Tap Print PDF on the kiosk to scan a new QR code.",
    title = "Upload Session Cancelled"
) {
    if (!isWalkIn || walkinUploaded || walkinSessionClosed) return;
    walkinSessionClosed = true;
    walkinSubmitting = false;
    selectedFiles = [];
    clearDraft();
    errEl.textContent = "";
    form.style.display = "none";
    syncPrintPreview();

    if (modeSubtitle) modeSubtitle.textContent = "Scan a new QR code on the kiosk to upload";

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (socket) {
        const old = socket;
        socket = null;
        try { old.close(); } catch { }
    }

    resultBox.style.display = "block";
    resultBox.innerHTML = `<div class="status-title" style="color:#fca5a5;">${escapeHtml(title)}</div><div class="meta">${escapeHtml(message)}</div>`;
    animateSwap(resultBox, 1);
}

function syncWsSubscription() {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
        socket.send(
            JSON.stringify({
                type: "subscribe",
                order_id: currentOrderId || null,
                order_code: currentOrderId ? null : (currentOrderCode || null),
                session: isWalkIn && !walkinUploaded && !walkinSessionClosed ? sessionId : null,
            })
        );
    } catch { }
}

function renderDryRunNotice() {
    const bar = $("selected-kiosk-bar");
    if (!bar) return;
    let notice = $("form-dry-run-notice");
    const show = !isWalkIn && Boolean(config.kiosk_dry_run) && (!config.kiosk_id || config.kiosk_id === kioskId);
    if (!show) {
        if (notice) notice.remove();
        return;
    }
    if (!notice) {
        notice = document.createElement("div");
        notice.id = "form-dry-run-notice";
        notice.className = "pay-note";
        notice.innerHTML =
            "<strong>DRY RUN ENABLED:</strong> This kiosk is in simulated print mode. Do not send real payment.";
        bar.insertAdjacentElement("afterend", notice);
    }
}

/* Circular 4-Stage Status Stepper (Analyze -> Pay -> PIN -> Print) */
function updateOrderStepper(status = null) {
    if (!stageStepper) return;
    const map = {
        pricing: 0,
        pricing_in_progress: 0,
        awaiting_payment: 1,
        paid: 2,
        printing: 3,
        paused: 3,
        done: 4,
    };
    const isFailed = status === "expired" || status === "pricing_failed" || status === "cancelled";
    const activeIdx = isFailed ? -1 : status ? (map[status] ?? 0) : 0;

    stageStepper.querySelectorAll(".stage-step").forEach((el) => {
        const idx = Number(el.dataset.stageIdx);
        const circle = el.querySelector(".stage-step-circle");
        const isDone = !isFailed && idx < activeIdx;
        const isActive = !isFailed && idx === activeIdx;
        el.classList.toggle("is-done", isDone);
        el.classList.toggle("is-active", isActive);
        if (circle) {
            circle.innerHTML = isDone ? icon("check", "icon-sm") : String(idx + 1);
        }
    });
}

function applySelectedKiosk(meta, { reconnect = false } = {}) {
    if (!meta) return;
    const kioskChanged = kioskId !== meta.kiosk_id;
    activeKioskMeta = meta;
    kioskId = meta.kiosk_id;
    config.kiosk_online = Boolean(meta.online);
    if (!isWalkIn) {
        saveKioskId(kioskId);
    }

    const bar = $("selected-kiosk-bar");
    const cardName = $("card-kiosk-name");
    const cardLoc = $("card-kiosk-loc");
    if (bar) bar.classList.toggle("is-offline", !meta.online);
    if (cardName) cardName.textContent = meta.name;
    if (cardLoc) {
        cardLoc.textContent = cleanLabel(meta.location_label || "Self-Service Print Unit");
    }
    const statusWord = meta.online ? "Online" : "Offline";
    if (cardKioskStatus) {
        cardKioskStatus.className = `kiosk-status-dot ${meta.online ? "online" : "offline"}`;
        cardKioskStatus.title = statusWord;
        cardKioskStatus.setAttribute("aria-label", statusWord);
    }
    if (cardKioskStatusText) {
        cardKioskStatusText.textContent = statusWord;
    }
    if (changeKioskLink) {
        changeKioskLink.setAttribute(
            "href",
            `/kiosks.html?kiosk=${encodeURIComponent(kioskId)}&return=${encodeURIComponent("/pay.html")}`
        );
    }

    if (!isWalkIn) {
        try {
            const u = new URL(window.location.href);
            u.searchParams.set("kiosk", kioskId);
            history.replaceState(null, "", u.toString());
        } catch { }
    }

    renderAllEditorUI(false);

    if (reconnect && kioskChanged) {
        config.kiosk_dry_run = false;
        config.kiosk_busy = false;
        renderDryRunNotice();
        const targetId = kioskId;
        fetch(`/api/config?kiosk_id=${encodeURIComponent(targetId)}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((cfg) => {
                if (!cfg || targetId !== kioskId) return;
                config = cfg;
                renderDryRunNotice();
                if (currentOrder && currentOrder.status === "awaiting_payment") {
                    renderOrder(currentOrder);
                }
            })
            .catch(() => { });
        reconnectDelay = 1000;
        connectWebSocket();
    } else {
        renderDryRunNotice();
    }
}

/* Views (New Order, Track Order, Saved Orders) */
function switchTab(tab, instant = false, { pushHistory = false } = {}) {
    if (isWalkIn) return;
    const target = tab === "track" || tab === "saved" ? tab : "new";
    activeTab = target;

    const isNew = target === "new";
    const isTrack = target === "track";
    const isSaved = target === "saved";

    document.documentElement.dataset.bootTab = target;
    document.querySelector(".pay-page")?.classList.toggle("is-centered-view", isTrack || isSaved);

    if (viewNew) viewNew.style.display = isNew ? "block" : "none";
    if (viewTrack) viewTrack.style.display = isTrack ? "block" : "none";
    if (viewSaved) viewSaved.style.display = isSaved ? "block" : "none";

    navNew?.classList.toggle("active", isNew);
    navTrack?.classList.toggle("active", isTrack);
    navSaved?.classList.toggle("active", isSaved);
    window.dispatchEvent(new CustomEvent("qopy:nav-updated", { detail: { instant } }));

    const titles = {
        new: "New Order",
        track: "Track Order",
        saved: "Saved Orders",
    };
    document.title = titles[target];

    syncPrintPreview();
    if (isNew && currentOrder) setOrderLayoutActive(true);

    if (isSaved) {
        orderTracker.render({ autoPickCategory: false, collapse: true });
        orderTracker.refreshActiveOrders();
    } else {
        orderTracker.onHide();
    }

    if (isNew && modeSubtitle) {
        modeSubtitle.textContent = currentOrder
            ? "Order Status"
            : modifyingOrder
                ? modifyingOrder.canUpdateInPlace
                    ? `Editing order QPY-${modifyingOrder.order_code}`
                    : `Reordering from QPY-${modifyingOrder.order_code}`
                : "Upload from anywhere, release with a 6-digit PIN";
    }

    try {
        const u = new URL(window.location.href);
        if (isNew) {
            u.searchParams.delete("tab");
        } else {
            u.searchParams.set("tab", target);
            u.searchParams.delete("order");
        }
        if (pushHistory) {
            history.pushState({ tab: target }, "", u.pathname + u.search);
        } else {
            history.replaceState({ tab: target }, "", u.pathname + u.search);
        }
    } catch { }

    if (!instant) {
        const el = isNew ? viewNew : isTrack ? viewTrack : viewSaved;
        if (el) animateSwap(el, 1);
    }
}

/* ---------- PDF Loader & Page Inspection ---------- */
function loadPdfLib() {
    if (window.PDFLib) return Promise.resolve(window.PDFLib);
    if (!pdfLibPromise) {
        pdfLibPromise = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js";
            s.onload = () => resolve(window.PDFLib);
            s.onerror = () => {
                pdfLibPromise = null;
                s.remove();
                reject(new Error("Could not load PDF library. Check your connection."));
            };
            document.head.appendChild(s);
        });
    }
    return pdfLibPromise;
}

async function loadPdfDocument(file) {
    const { PDFDocument } = await loadPdfLib();
    const bytes = await file.arrayBuffer();
    try {
        return await PDFDocument.load(bytes);
    } catch {
        try {
            return await PDFDocument.load(bytes, { ignoreEncryption: true });
        } catch {
            throw new Error(`Could not read "${file.name}". Ensure it is not password-protected.`);
        }
    }
}

function getPageVisualBox(srcPage) {
    const crop = srcPage.getCropBox();
    const box = crop && crop.width > 0 && crop.height > 0 ? crop : srcPage.getMediaBox();
    const rot = ((srcPage.getRotation().angle % 360) + 360) % 360;
    const visW = rot === 90 || rot === 270 ? box.height : box.width;
    const visH = rot === 90 || rot === 270 ? box.width : box.height;
    return { box, rot, visW, visH, isLandscape: visW > visH };
}

async function inspectFilePages(file) {
    const existing = fileMetaMap.get(file);
    if (existing && (existing.status === "loading" || existing.status === "ready")) return;
    fileMetaMap.set(file, { status: "loading", pageCount: 0, allPortrait: false, allLandscape: false });
    try {
        const doc = await loadPdfDocument(file);
        const pageCount = doc.getPageCount();
        if (pageCount < 1) {
            fileMetaMap.set(file, { status: "error", pageCount: 0, error: `"${file.name}" has no pages.` });
        } else {
            let allPortrait = true;
            let allLandscape = true;
            for (let i = 0; i < pageCount; i++) {
                const { isLandscape } = getPageVisualBox(doc.getPage(i));
                if (isLandscape) allPortrait = false;
                else allLandscape = false;
            }
            fileMetaMap.set(file, { status: "ready", pageCount, allPortrait, allLandscape });
        }
    } catch (err) {
        fileMetaMap.set(file, {
            status: "error",
            pageCount: 0,
            error: err?.message || `Could not read "${file.name}".`,
        });
    }
    if (selectedFiles.includes(file)) renderAllEditorUI(false);
}

/* ---------- Render Per-PDF & Per-Page Editor Panel ---------- */
function renderPageEditorControls() {
    const file = getActiveFile();
    if (!file) return;
    const meta = fileMetaMap.get(file);
    const total = meta?.status === "ready" ? meta.pageCount : 0;
    if (!total) return;

    if (activePageNum < 1) activePageNum = 1;
    if (activePageNum > total) activePageNum = total;

    const cfg = getFileSettings(file);
    const inc = getFileIncludedPages(file);
    const incSet = new Set(inc.ok ? inc.pages : []);
    const spec = getEffectivePageSpec(file, activePageNum, incSet);
    const ov = spec.rawOverride;

    if (pageEditorTitle) pageEditorTitle.textContent = `Page ${activePageNum} of ${total}`;
    if (pageEditorStateBadge) {
        pageEditorStateBadge.textContent = !spec.included
            ? "Excluded"
            : spec.hasOverride
                ? "Custom page override"
                : "Using PDF defaults";
        pageEditorStateBadge.classList.toggle("is-custom", spec.hasOverride && spec.included);
        pageEditorStateBadge.classList.toggle("is-excluded", !spec.included);
    }

    if (btnPagePrev) btnPagePrev.disabled = activePageNum <= 1;
    if (btnPageNext) btnPageNext.disabled = activePageNum >= total;

    const orientVal = ov.orientation || "inherit";
    pageSettingsView?.querySelectorAll("[data-pg-orient]").forEach((b) => {
        b.classList.toggle("active", b.dataset.pgOrient === orientVal);
        b.disabled = !spec.included;
    });

    if (!isWalkIn) {
        const colorVal = ov.colorMode || "inherit";
        pageSettingsView?.querySelectorAll("[data-pg-color]").forEach((b) => {
            b.classList.toggle("active", b.dataset.pgColor === colorVal);
            b.disabled = !spec.included;
        });

        if (pageCopiesInput) {
            pageCopiesInput.disabled = !spec.included;
            pageCopiesInput.placeholder = `Match PDF (${cfg.copies}×)`;
            const nextVal = ov.copies ? String(ov.copies) : "";
            if (document.activeElement !== pageCopiesInput || pageCopiesInput.value !== nextVal) {
                pageCopiesInput.value = nextVal;
            }
        }
        if (btnPgCopiesInherit) {
            btnPgCopiesInherit.style.display = ov.copies ? "inline-block" : "none";
        }
    }

    if (pageResetFooter) {
        pageResetFooter.style.display = spec.hasOverride ? "flex" : "none";
    }
}

function renderEditorPanel() {
    if (!pdfEditorPanel) return;
    const file = getActiveFile();
    if (!file || walkinSessionClosed || walkinUploaded) {
        pdfEditorPanel.style.display = "none";
        return;
    }

    pdfEditorPanel.style.display = "flex";
    const meta = fileMetaMap.get(file);
    const cfg = getFileSettings(file);
    const total = meta?.status === "ready" ? meta.pageCount : 0;

    if (pdfEditorKicker) {
        pdfEditorKicker.textContent =
            selectedFiles.length > 1
                ? `EDITING PDF ${activeFileIdx + 1} OF ${selectedFiles.length}`
                : "PRINT SETTINGS";
    }
    if (pdfEditorFilename) {
        pdfEditorFilename.textContent = file.name;
        pdfEditorFilename.title = file.name;
    }

    const overrideCount = Object.keys(cfg.pageOverrides).filter((k) => {
        const p = Number(k);
        return p >= 1 && (total === 0 || p <= total);
    }).length;

    if (pageOverrideCountBadge) {
        pageOverrideCountBadge.style.display = overrideCount > 0 ? "inline-flex" : "none";
        pageOverrideCountBadge.textContent = String(overrideCount);
        pageOverrideCountBadge.classList.toggle("is-zero", overrideCount === 0);
    }

    const isPageMode = editorMode === "page" && total > 0;
    if (btnModePage) btnModePage.disabled = total < 1;
    btnModePdf?.classList.toggle("active", !isPageMode);
    btnModePage?.classList.toggle("active", isPageMode);
    btnModePdf?.setAttribute("aria-selected", String(!isPageMode));
    btnModePage?.setAttribute("aria-selected", String(isPageMode));

    if (pdfSettingsView) pdfSettingsView.style.display = isPageMode ? "none" : "block";
    if (pageSettingsView) pageSettingsView.style.display = isPageMode ? "block" : "none";

    // Sync PDF-level controls
    const isCustom = cfg.pageRangeMode === "custom";
    btnPagesAll?.classList.toggle("active", !isCustom);
    btnPagesCustom?.classList.toggle("active", isCustom);
    btnPagesAll?.setAttribute("aria-checked", String(!isCustom));
    btnPagesCustom?.setAttribute("aria-checked", String(isCustom));
    if (customPagesWrap) customPagesWrap.style.display = isCustom ? "block" : "none";

    if (pageRangeInput && document.activeElement !== pageRangeInput) {
        pageRangeInput.value = cfg.pageRangeText;
    }

    if (!meta || meta.status === "loading") {
        if (pageRangeBadge) pageRangeBadge.textContent = "Counting…";
        if (pageRangeMeta) {
            pageRangeMeta.className = "range-meta";
            pageRangeMeta.textContent = "Reading PDF page count…";
        }
        pageRangeInput?.classList.remove("is-invalid");
    } else if (meta.status === "error") {
        if (pageRangeBadge) pageRangeBadge.textContent = "Unreadable PDF";
        if (pageRangeMeta) {
            pageRangeMeta.className = "range-meta is-error";
            pageRangeMeta.textContent = meta.error || `Could not read "${file.name}".`;
        }
        pageRangeInput?.classList.remove("is-invalid");
    } else if (!isCustom) {
        pageRangeInput?.classList.remove("is-invalid");
        if (pageRangeBadge) {
            pageRangeBadge.textContent = `${total} ${total === 1 ? "page" : "pages"}`;
        }
    } else {
        const sep = `<span class="meta-sep" aria-hidden="true"></span>`;
        const parsed = parsePageRange(cfg.pageRangeText, total);
        if (parsed.empty) {
            pageRangeInput?.classList.remove("is-invalid");
            if (pageRangeBadge) pageRangeBadge.textContent = `0 of ${total} selected`;
            if (pageRangeMeta) {
                pageRangeMeta.className = "range-meta";
                pageRangeMeta.innerHTML =
                    `<span>Type pages (e.g. 1-5, 8) or tap</span>` +
                    `${icon("check", "icon-inline-check")}` +
                    `<span>on thumbnails</span>`;
            }
        } else if (!parsed.ok) {
            pageRangeInput?.classList.add("is-invalid");
            if (pageRangeBadge) pageRangeBadge.textContent = `${total} total`;
            if (pageRangeMeta) {
                pageRangeMeta.className = "range-meta is-error";
                pageRangeMeta.textContent = parsed.error;
            }
        } else {
            pageRangeInput?.classList.remove("is-invalid");
            if (pageRangeBadge) pageRangeBadge.textContent = `${parsed.pages.length} of ${total} selected`;
            if (pageRangeMeta) {
                pageRangeMeta.className = "range-meta is-valid";
                const dupHtml = parsed.hadDuplicates ? `${sep}<span>duplicates removed</span>` : "";
                pageRangeMeta.innerHTML =
                    `<span>Printing ${parsed.pages.length} ${parsed.pages.length === 1 ? "page" : "pages"} of ${total}</span>${dupHtml}`;
            }
        }
    }

    const isLandscape = cfg.orientation === "landscape";
    btnOrientPortrait?.classList.toggle("active", !isLandscape);
    btnOrientLandscape?.classList.toggle("active", isLandscape);
    btnOrientPortrait?.setAttribute("aria-checked", String(!isLandscape));
    btnOrientLandscape?.setAttribute("aria-checked", String(isLandscape));

    if (!isWalkIn) {
        if (colorSelect) colorSelect.value = cfg.colorMode;
        if (copiesInput && document.activeElement !== copiesInput) {
            copiesInput.value = String(cfg.copies);
        }
    }

    // Multi-PDF quick actions (Save & Next PDF / Apply to All PDFs)
    const multi = selectedFiles.length > 1;
    if (btnApplyAllPdfs) btnApplyAllPdfs.style.display = multi ? "inline-flex" : "none";
    if (btnSaveNextPdf) {
        btnSaveNextPdf.style.display = multi ? "inline-flex" : "none";
        btnSaveNextPdf.textContent =
            activeFileIdx < selectedFiles.length - 1 ? "Save and Next PDF" : "Save and Back to PDF 1";
    }

    if (isPageMode) {
        renderPageEditorControls();
    }
}

function syncPrintPreview(forceRender = false) {
    const formVisible =
        form &&
        form.style.display !== "none" &&
        !walkinSessionClosed &&
        !walkinUploaded &&
        (isWalkIn || activeTab === "new");
    const file = getActiveFile();
    const meta = file ? fileMetaMap.get(file) : null;
    const total = meta?.status === "ready" ? meta.pageCount : 0;

    const canShow = Boolean(formVisible && file && total > 0);
    if (btnJumpPreview) {
        btnJumpPreview.style.display = canShow ? "inline-flex" : "none";
    }

    if (!canShow) {
        printPreview.update({ visible: false, file: null, allFiles: selectedFiles });
        return;
    }

    if (activePageNum > total) activePageNum = total;
    if (activePageNum < 1) activePageNum = 1;

    printPreview.update({
        visible: true,
        file,
        allFiles: [...selectedFiles],
        fileIdx: activeFileIdx,
        fileCount: selectedFiles.length,
        totalPages: total,
        paperSize: orderPaperSize,
        isWalkIn,
        activePage: activePageNum,
        pageSpecs: buildFilePageSpecs(file),
        forceRender,
    });
}

function addIncomingFiles(fileList) {
    if (isWalkIn && (walkinSessionClosed || walkinUploaded)) return;
    const incoming = Array.from(fileList || []);
    errEl.textContent = "";
    const newlyAdded = [];
    for (const f of incoming) {
        if (!f.name.toLowerCase().endsWith(".pdf")) { errEl.textContent = `"${f.name}" is not a PDF.`; continue; }
        if (f.size === 0) { errEl.textContent = `"${f.name}" is empty.`; continue; }
        if (selectedFiles.length >= MAX_PDF_FILES) { errEl.textContent = `Maximum ${MAX_PDF_FILES} PDFs.`; break; }
        const total = selectedFiles.reduce((s, x) => s + x.size, 0);
        if (total + f.size > MAX_TOTAL_BYTES) { errEl.textContent = `Total size exceeds ${formatBytes(MAX_TOTAL_BYTES)}.`; break; }
        if (!selectedFiles.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) {
            fileSettingsMap.set(f, createDefaultFileSettings());
            selectedFiles.push(f);
            newlyAdded.push(f);
        }
    }
    if (newlyAdded.length > 0) {
        if (selectedFiles.length === newlyAdded.length) {
            activeFileIdx = 0;
            activePageNum = 1;
            editorMode = "pdf";
        }
        persistDraftFiles();
        saveDraftMeta();
    }
    renderAllEditorUI(newlyAdded.length > 0);
    newlyAdded.forEach((f) => inspectFilePages(f));
}

function renderFileQueue(animate = false) {
    if (walkinSessionClosed || walkinUploaded) return;
    const count = selectedFiles.length;
    const kioskOffline = !isWalkIn && activeKioskMeta && !activeKioskMeta.online;

    if (count === 0) {
        fileQueueEl.style.display = "none";
        fileQueueEl.innerHTML = "";
        queueSummaryEl.style.display = "none";
        submitBtn.disabled = true;
        submitBtn.textContent = kioskOffline
            ? "Selected Kiosk is Offline"
            : isWalkIn
                ? "Upload"
                : modifyingOrder
                    ? modifyingOrder.canUpdateInPlace
                        ? "Save Order Changes"
                        : "Submit Reorder"
                    : "Upload";
        return;
    }

    if (activeFileIdx >= count) activeFileIdx = count - 1;
    if (activeFileIdx < 0) activeFileIdx = 0;

    const totalBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);
    const plan = getOrderPlanSummary();
    const sep = `<span class="meta-sep" aria-hidden="true"></span>`;

    fileQueueEl.style.display = "flex";
    fileQueueEl.innerHTML = selectedFiles
        .map((file, idx) => {
            const meta = fileMetaMap.get(file);
            const cfg = getFileSettings(file);
            const isEditing = idx === activeFileIdx;
            const inc = getFileIncludedPages(file);
            const ovCount = Object.keys(cfg.pageOverrides).length;

            let pageInfoHtml = `<span>Counting…</span>`;
            if (meta?.status === "error") {
                pageInfoHtml = `<span>Unreadable PDF</span>`;
            } else if (meta?.status === "ready") {
                const printed = inc.ok ? inc.pages.length : 0;
                pageInfoHtml = cfg.pageRangeMode === "custom"
                    ? `<span>${printed}/${meta.pageCount}p</span>`
                    : `<span>${meta.pageCount} ${meta.pageCount === 1 ? "page" : "pages"}</span>`;
            }

            const chips = [];
            if (!isWalkIn) chips.push(cfg.colorMode === "color" ? "Color" : "B/W");
            chips.push(cfg.orientation === "landscape" ? "Landscape" : "Portrait");
            if (!isWalkIn) chips.push(`${cfg.copies}×`);
            if (ovCount > 0) chips.push(`${ovCount} custom p.`);

            return `
            <div class="file-item ${isEditing ? "is-editing" : ""} ${meta?.status === "error" || (meta?.status === "ready" && !inc.ok) ? "is-error" : ""}"
                 data-select-file="${idx}">
                <div class="file-idx">${idx + 1}</div>
                <div class="file-info">
                    <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
                    <div class="file-size"><span>${formatBytes(file.size)}</span>${sep}${pageInfoHtml}</div>
                    <div class="file-setting-chips">
                        ${chips.map((c) => `<span class="file-setting-chip ${c.includes("custom") ? "is-accent" : ""}">${escapeHtml(c)}</span>`).join("")}
                    </div>
                </div>
                <div class="file-actions">
                    ${count > 1 ? `
                        <button type="button" class="file-act-btn" data-action="move" data-idx="${idx}" data-delta="-1" aria-label="Move up" ${idx === 0 ? "disabled" : ""}>${icon("chevron-up", "icon-act")}</button>
                        <button type="button" class="file-act-btn" data-action="move" data-idx="${idx}" data-delta="1" aria-label="Move down" ${idx === count - 1 ? "disabled" : ""}>${icon("chevron-down", "icon-act")}</button>
                    ` : ""}
                    <button type="button" class="file-act-btn remove" data-action="remove" data-idx="${idx}" aria-label="Remove file">${icon("x", "icon-act")}</button>
                </div>
            </div>`;
        })
        .join("");

    if (animate) animateFileRows(fileQueueEl);

    const sheetSummary = plan.loading
        ? "counting pages…"
        : plan.firstError
            ? "check PDF settings"
            : isWalkIn
                ? `${plan.totalIncludedPages} ${plan.totalIncludedPages === 1 ? "page" : "pages"} to print`
                : `${plan.totalSheets} ${plan.totalSheets === 1 ? "sheet" : "sheets"} total`;

    queueSummaryEl.style.display = "flex";
    queueSummaryEl.innerHTML =
        `<span>${count} ${count === 1 ? "PDF" : "PDFs"}</span>${sep}` +
        `<span>${formatBytes(totalBytes)}</span>${sep}` +
        `<span>${escapeHtml(sheetSummary)}</span>` +
        (plan.isMixedColor ? `${sep}<span class="queue-mixed-tag">Mixed B/W + Color</span>` : "");

    if (plan.firstError) {
        errEl.textContent = plan.firstError;
    } else if (
        errEl.textContent.startsWith("Document has ") ||
        errEl.textContent.startsWith("Combined print job ") ||
        errEl.textContent.startsWith("Select at least ") ||
        errEl.textContent.startsWith("Page ")
    ) {
        errEl.textContent = "";
    }

    submitBtn.disabled =
        walkinSessionClosed || kioskOffline || plan.loading || Boolean(plan.firstError) || plan.totalIncludedPages < 1;

    if (kioskOffline) {
        submitBtn.textContent = "Selected Kiosk is Offline";
    } else if (plan.loading) {
        submitBtn.textContent = "Reading PDF Pages…";
    } else if (isWalkIn) {
        submitBtn.textContent = "Upload";
    } else {
        const s = plan.totalSheets;
        const unit = s === 1 ? "Sheet" : "Sheets";
        if (modifyingOrder) {
            submitBtn.textContent = modifyingOrder.canUpdateInPlace
                ? `Save Changes (${s} ${unit})`
                : `Submit Reorder (${s} ${unit})`;
        } else {
            submitBtn.textContent = "Upload";
        }
    }
}

function renderAllEditorUI(animateRows = false, { forcePreviewRender = false } = {}) {
    renderFileQueue(animateRows);
    renderEditorPanel();
    syncPrintPreview(forcePreviewRender);
}

/* ---------- PDF Compilation (Per-PDF + Per-Page Orientation, Copies & Color Tags) ---------- */
async function addOrientedPage(outDoc, srcDoc, localIdx, targetW, targetH, wantLandscape, degrees) {
    const srcPage = srcDoc.getPage(localIdx);
    const { box, rot, visW, visH, isLandscape } = getPageVisualBox(srcPage);

    if (isLandscape === wantLandscape) {
        const [copied] = await outDoc.copyPages(srcDoc, [localIdx]);
        outDoc.addPage(copied);
        return;
    }

    const outPage = outDoc.addPage([targetW, targetH]);
    if (visW <= 0 || visH <= 0) return;

    let embedded;
    try {
        embedded = await outDoc.embedPage(
            srcPage,
            { left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height },
            [1, 0, 0, 1, -box.x, -box.y]
        );
    } catch (err) {
        if (/missing contents/i.test(String(err?.message || ""))) {
            return;
        }
        throw err;
    }

    const scale = Math.min(targetW / visW, targetH / visH);
    const w = box.width * scale;
    const h = box.height * scale;

    if (rot === 0) {
        outPage.drawPage(embedded, {
            x: (targetW - w) / 2,
            y: (targetH - h) / 2,
            xScale: scale,
            yScale: scale,
        });
    } else if (rot === 90) {
        outPage.drawPage(embedded, {
            x: (targetW - h) / 2,
            y: (targetH - w) / 2 + w,
            xScale: scale,
            yScale: scale,
            rotate: degrees(-90),
        });
    } else if (rot === 180) {
        outPage.drawPage(embedded, {
            x: (targetW - w) / 2 + w,
            y: (targetH - h) / 2 + h,
            xScale: scale,
            yScale: scale,
            rotate: degrees(180),
        });
    } else {
        outPage.drawPage(embedded, {
            x: (targetW - h) / 2 + h,
            y: (targetH - w) / 2,
            xScale: scale,
            yScale: scale,
            rotate: degrees(90),
        });
    }
}

async function prepareUploadPdf(files, paperSize, plan) {
    // Build page build instructions across every file
    const pageTasks = [];
    const expandCopiesInline = !isWalkIn && plan.uniformCopies === null;
    const jobCopies = isWalkIn ? 1 : (plan.uniformCopies || 1);

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
        const file = files[fIdx];
        const inc = getFileIncludedPages(file);
        if (!inc.ok) throw new Error(inc.error || `Select at least one page in "${file.name}".`);
        const incSet = new Set(inc.pages);
        for (const localPage of inc.pages) {
            const sp = getEffectivePageSpec(file, localPage, incSet);
            const repeat = expandCopiesInline ? sp.copies : 1;
            for (let r = 0; r < repeat; r++) {
                pageTasks.push({
                    fileIdx: fIdx,
                    localIdx: localPage - 1,
                    orientation: sp.orientation,
                    colorMode: sp.colorMode,
                });
            }
        }
    }

    if (!pageTasks.length) throw new Error("Select at least one page to print.");
    if (pageTasks.length > MAX_PRINT_PAGES) {
        throw new Error(`Compiled PDF has ${pageTasks.length} pages (max ${MAX_PRINT_PAGES}).`);
    }

    // Fast path: 1 file, all pages in order, uniform orientation matching source, non-mixed color
    const meta0 = fileMetaMap.get(files[0]);
    const allSameOrient = pageTasks.every((t) => t.orientation === pageTasks[0].orientation);
    const wantLandscape0 = pageTasks[0].orientation === "landscape";
    const orientationMatches =
        meta0?.status === "ready" && (wantLandscape0 ? meta0.allLandscape : meta0.allPortrait);
    const isFullIdentity =
        files.length === 1 &&
        !plan.isMixedColor &&
        !expandCopiesInline &&
        allSameOrient &&
        orientationMatches &&
        pageTasks.length === meta0.pageCount &&
        pageTasks.every((t, idx) => t.localIdx === idx);

    if (isFullIdentity) {
        return { pdf: files[0], jobCopies };
    }

    const { PDFDocument, degrees } = await loadPdfLib();
    const outDoc = await PDFDocument.create();
    const [baseW, baseH] = PAPER_POINTS[paperSize] || PAPER_POINTS.a4;

    const loadedDocs = new Map();
    const getDoc = async (fileIdx) => {
        if (!loadedDocs.has(fileIdx)) {
            loadedDocs.set(fileIdx, await loadPdfDocument(files[fileIdx]));
        }
        return loadedDocs.get(fileIdx);
    };

    const outputColorModes = [];
    for (const task of pageTasks) {
        const src = await getDoc(task.fileIdx);
        const wantLandscape = task.orientation === "landscape";
        const targetW = wantLandscape ? baseH : baseW;
        const targetH = wantLandscape ? baseW : baseH;
        await addOrientedPage(outDoc, src, task.localIdx, targetW, targetH, wantLandscape, degrees);
        outputColorModes.push(task.colorMode);
    }

    if (!isWalkIn && plan.isMixedColor) {
        outDoc.setKeywords([encodeColorModesRle(outputColorModes)]);
    }

    const out = await outDoc.save();
    if (out.byteLength > MAX_TOTAL_BYTES) {
        throw new Error(`Prepared PDF exceeds ${formatBytes(MAX_TOTAL_BYTES)}.`);
    }

    const base = files[0].name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40) || "document";
    const suffix = `_${pageTasks.length}p`;
    const outName = files.length > 1
        ? `${files.length}_PDFs_${base}${suffix}.pdf`
        : `${base}${suffix}.pdf`;
    return { pdf: new File([out], outName, { type: "application/pdf" }), jobCopies };
}

/* ---------- Active Order Session ---------- */
function setOrderLayoutActive(active) {
    const showDual = Boolean(!isWalkIn && active);
    payWorkspace?.classList.toggle("has-order", showDual);
    if (orderPaymentCard) {
        orderPaymentCard.style.display = showDual ? "block" : "none";
        if (!showDual && orderPaymentBody) orderPaymentBody.innerHTML = "";
    }
    if (uploadCardHead && !isWalkIn) {
        uploadCardHead.style.display = showDual ? "none" : "";
    }
}

function showUnifiedOrderLoading(title, subtitle = "", { showActions = false } = {}) {
    form.style.display = "none";
    syncPrintPreview();
    setOrderLayoutActive(false);
    if (uploadCardHead && !isWalkIn) uploadCardHead.style.display = "none";
    resultBox.style.display = "block";
    errEl.textContent = "";
    const actionsHtml = showActions && !isWalkIn
        ? `
            <div class="summary-secondary-actions pay-unified-actions">
                <button type="button" class="btn-ghost summary-fresh-btn" data-action="clear">New Order</button>
                <button type="button" class="btn-ghost summary-cancel-btn" data-action="cancel-order">Cancel Order</button>
            </div>
        `
        : "";
    resultBox.innerHTML = `
        <div class="pay-state-center pay-unified-loading">
            <div class="spinner"></div>
            <div class="status-title">${escapeHtml(title)}</div>
            ${subtitle ? `<p class="pay-state-sub">${escapeHtml(subtitle)}</p>` : ""}
            ${actionsHtml}
        </div>
    `;
}

const BANK_DEEP_LINKS = {
    maya: {
        name: "Maya",
        ios: "paymaya://",
        android: "intent://#Intent;scheme=paymaya;package=com.paymaya;S.browser_fallback_url=https%3A%2F%2Fwww.maya.ph;end",
    },
    bpi: {
        name: "BPI",
        ios: "bpi://",
        android: "intent://#Intent;scheme=bpi;package=com.bpi.ng.app;S.browser_fallback_url=https%3A%2F%2Fwww.bpi.com.ph;end",
    },
    gotyme: {
        name: "GoTyme",
        ios: "gotymebank://",
        android: "intent://#Intent;scheme=gotymebank;package=ph.gotyme;S.browser_fallback_url=https%3A%2F%2Fwww.gotyme.com.ph;end",
    },
    maribank: {
        name: "MariBank",
        ios: "seabankph://home",
        android: "intent://home#Intent;scheme=seabankph;package=ph.seabank.seabank;S.browser_fallback_url=https%3A%2F%2Fwww.maribank.ph;end",
    },
};

let launchFallbackTimer = null;

function showSummaryNote(msg) {
    const el = $("summary-action-note");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("is-visible");
}

function launchMobileApp({ ios, android, label, amountStr, delayMs = 0 }) {
    const ua = navigator.userAgent || "";
    const isAndroid = /android/i.test(ua);
    const isIos = /iphone|ipad|ipod/i.test(ua);

    if (launchFallbackTimer) {
        clearTimeout(launchFallbackTimer);
        launchFallbackTimer = null;
    }

    if (!isAndroid && !isIos) {
        showSummaryNote(
            amountStr
                ? `Copied ₱${amountStr} — Open ${label} on your phone and scan the QR.`
                : `QR downloaded — Open ${label} on your phone and scan or upload the QR.`
        );
        return;
    }

    showSummaryNote(
        amountStr
            ? `Copied ₱${amountStr} — Opening ${label}… Log in, tap QR, and scan or upload.`
            : `Opening ${label}… Log in, tap Pay QR, and upload your saved QR.`
    );

    const targetUrl = isAndroid ? android : ios;
    const trigger = () => {
        let didHide = false;
        const onVis = () => {
            if (document.hidden) {
                didHide = true;
                if (launchFallbackTimer) {
                    clearTimeout(launchFallbackTimer);
                    launchFallbackTimer = null;
                }
                document.removeEventListener("visibilitychange", onVis);
            }
        };
        document.addEventListener("visibilitychange", onVis);

        window.location.href = targetUrl;

        launchFallbackTimer = setTimeout(() => {
            document.removeEventListener("visibilitychange", onVis);
            launchFallbackTimer = null;
            if (!didHide && !document.hidden) {
                showSummaryNote(
                    amountStr
                        ? `Copied ₱${amountStr} — Open ${label} manually, log in, and scan or upload the QR.`
                        : `Open ${label} manually, log in, tap Pay QR, and upload your saved QR.`
                );
            }
        }, 1800);
    };

    if (delayMs > 0) {
        setTimeout(trigger, delayMs);
    } else {
        trigger();
    }
}


function saveOrderSession(orderId, filenames) {
    if (isWalkIn || !orderId) return;
    currentOrderId = orderId;
    currentOrderCode = orderId.slice(0, 8).toUpperCase();
    if (Array.isArray(filenames) && filenames.length) currentFilenames = filenames;
    upsertOrderHistory({ order_id: orderId, filenames: currentFilenames });
    orderTracker.updateBadge();
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ order_id: orderId, filenames: currentFilenames, saved_at: Date.now() }));
        const url = new URL(window.location.href);
        url.searchParams.set("order", orderId);
        history.replaceState(null, "", url.toString());
    } catch { }
    syncWsSubscription();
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
    autoSelectedOrderId = null;
    qrInteractedOrderId = null;
    modifyingOrder = null;
    setOrderLayoutActive(false);
    selectedFiles = [];
    activeFileIdx = 0;
    activePageNum = 1;
    editorMode = "pdf";
    orderPaperSize = preSize;
    clearDraft();
    renderModifyBanner();
    errEl.textContent = "";
    try {
        localStorage.removeItem(STORAGE_KEY);
        const url = new URL(window.location.href);
        url.searchParams.delete("order");
        history.replaceState(null, "", url.toString());
    } catch { }
    syncWsSubscription();

    resultBox.style.display = "none";
    resultBox.innerHTML = "";
    form.style.display = "block";
    form.reset();
    if (sizeSelect) sizeSelect.value = orderPaperSize;
    fileInput.value = "";
    if (pageRangeInput) pageRangeInput.value = "";
    if (modeSubtitle) modeSubtitle.textContent = "Upload from anywhere, release with a 6-digit PIN";
    updateOrderStepper(null);
    renderAllEditorUI(false);
    animateSwap(form, -1);
}


async function cancelActiveOrder() {
    if (isWalkIn || !currentOrder) return;
    const ok = window.confirm(
        "Cancel this order? All current progress will be removed and the order will be moved to Completed as Cancelled."
    );
    if (!ok) return;

    const orderToCancel = { ...currentOrder };
    const id = orderToCancel.order_id || currentOrderId;
    const code = orderToCancel.order_code || currentOrderCode;

    if (id && ["pricing", "pricing_in_progress", "awaiting_payment"].includes(orderToCancel.status)) {
        try {
            await fetch(`/api/orders/${encodeURIComponent(id)}/cancel`, { method: "POST" });
        } catch { }
    }

    const kioskMeta = kiosksList.find((k) => k.kiosk_id === orderToCancel.kiosk_id);
    const updated = upsertOrderHistory({
        ...orderToCancel,
        order_id: id || null,
        order_code: code || "",
        kiosk_name: kioskMeta?.name || orderToCancel.kiosk_name || "",
        kiosk_location: kioskMeta?.location_label || orderToCancel.kiosk_location || "",
        filenames: currentFilenames,
        status: "cancelled",
        payment_method: null,
        pin: null,
        error_message: "Cancelled by user.",
        has_preview: false,
        has_source_files: false,
        touch: true,
    });
    if (updated) {
        await deleteOrderPreview(getOrderStorageKey(updated)).catch(() => { });
    }
    orderTracker.updateBadge();
    clearOrderSession(true);
}

function renderActiveOrderQr() {
    if (!currentOrder || !currentOrder.payment_method) return;
    const account = currentOrder.qrph_account || config.qrph_account;
    const suffix = currentOrder.qrph_suffix || config.qrph_suffix;
    if (!account || !suffix) {
        errEl.textContent = "Merchant payment QR is not configured on the server.";
        return;
    }
    const canvas = $("cloud-qr-canvas");
    if (!canvas) return;
    const amt = currentOrder.payment_method === "bank" ? currentOrder.amount_due : null;
    renderQrPhToCanvas(canvas, buildQrPhPayload(account, suffix, amt));
}

setOnEmblemReady(() => {
    if (currentOrder && currentOrder.status === "awaiting_payment" && currentOrder.payment_method) {
        renderActiveOrderQr();
    }
});

async function selectPaymentMethod(method, { silent = false } = {}) {
    if (!currentOrderId || methodSwitching) return;
    if (currentOrder?.payment_method === method) return;
    if (
        !silent &&
        currentOrder?.payment_method &&
        qrInteractedOrderId === currentOrderId &&
        !window.confirm("Switch payment method? Only switch if you have not sent payment yet.")
    ) {
        return;
    }
    methodSwitching = true;
    errEl.textContent = "";
    orderPaymentBody?.querySelectorAll("button.pay-method-card").forEach((b) => {
        b.classList.toggle("active", b.dataset.method === method);
    });
    try {
        const res = await fetch(`/api/orders/${currentOrderId}/method`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ method }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (!silent) errEl.textContent = data.error || "Could not select payment method.";
            if (currentOrder) renderOrder(currentOrder);
        } else {
            renderOrder(data);
        }
    } catch {
        if (!silent) errEl.textContent = "Network error. Please try again.";
        if (currentOrder) renderOrder(currentOrder);
    } finally {
        methodSwitching = false;
    }
}

function getOrderDisplayFields(order) {
    const kioskObj = kiosksList.find((k) => k.kiosk_id === order.kiosk_id);
    const stored = findStoredOrder(order.order_id || order.order_code);
    const kioskName = kioskObj?.name || stored?.kiosk_name || order.kiosk_id || "qopy Kiosk";
    const kioskLoc = cleanLabel(kioskObj?.location_label || stored?.kiosk_location || "Self-Service Print Unit");
    const orient = order.orientation || stored?.orientation || "portrait";
    const isMixed = Boolean(order.is_mixed_color || stored?.is_mixed_color);
    const sizeLabels = { a4: "A4", short: "Short (Letter)", long: "Long (Legal)" };
    const colorLabel = isMixed
        ? "Mixed (B/W + Color)"
        : order.color_mode === "color"
            ? "Full Color"
            : "Black and White";
    const sizeLabel = sizeLabels[order.paper_size] || String(order.paper_size || "A4").toUpperCase();
    const orientLabel = orient === "landscape" ? "Landscape" : "Portrait";
    const copies = Math.max(1, Number(order.copies || 1));
    const pages = Number(order.pages || 0);
    const lightPages = Number(order.light_pages || 0);
    const heavyPages = Number(order.heavy_pages || 0);
    const sheets = Number(order.sheets_needed || pages * copies);
    const baseAmt = Number(order.base_amount || Math.floor(Number(order.amount_due) || 0));
    const amtDue = Number(order.amount_due || 0);
    const amtStr = order.amount_str || (amtDue > 0 ? amtDue.toFixed(2) : "");
    return {
        kioskName,
        kioskLoc,
        isMixed,
        colorLabel,
        sizeLabel,
        orientLabel,
        copies,
        pages,
        lightPages,
        heavyPages,
        sheets,
        baseAmt,
        amtDue,
        amtStr,
    };
}

function buildOrderSummaryHtml(order) {
    const f = getOrderDisplayFields(order);
    const code = order.order_code || (order.order_id ? order.order_id.slice(0, 8).toUpperCase() : "--------");
    const hasLink = Boolean(order.order_id || currentOrderId);
    const isPricing = order.status === "pricing" || order.status === "pricing_in_progress";
    const isAwaiting = order.status === "awaiting_payment";
    const isEditable = isPricing || isAwaiting;
    const isGcash = order.payment_method === "gcash";
    const isBank = order.payment_method === "bank";
    const minBank = Number(config.other_bank_min_php || 10);

    const fileBadges = currentFilenames.length
        ? `<div class="summary-files-row">${currentFilenames
            .slice(0, 2)
            .map((n) => `<span class="file-badge" title="${escapeHtml(n)}">${escapeHtml(n)}</span>`)
            .join("")}${currentFilenames.length > 2 ? `<span class="file-badge">+${currentFilenames.length - 2} more</span>` : ""}</div>`
        : "";

    let breakdownHtml = "";
    if (isPricing) {
        breakdownHtml = `
            <div class="summary-row">
                <span>Ink analysis</span>
                <strong>Calculating…</strong>
            </div>
        `;
    } else if (f.pages > 0) {
        let lightCostText = "Mixed rates";
        let heavyCostText = "Mixed rates";
        if (!f.isMixed) {
            const lightRate = RATES[order.color_mode]?.light?.[order.paper_size] ?? 0;
            const heavyRate = RATES[order.color_mode]?.heavy?.[order.paper_size] ?? 0;
            lightCostText = `₱${(f.lightPages * lightRate * f.copies).toFixed(2)}`;
            heavyCostText = `₱${(f.heavyPages * heavyRate * f.copies).toFixed(2)}`;
        }
        const baseRef = isBank ? Math.max(f.baseAmt, minBank) : f.baseAmt;
        const centDiff = f.amtDue > 0 ? Math.round((f.amtDue - baseRef) * 100) : 0;
        const minRow =
            isBank && f.baseAmt < minBank
                ? `<div class="summary-row"><span>Bank transfer minimum</span><strong>₱${minBank.toFixed(2)}</strong></div>`
                : "";
        const centRow =
            centDiff > 0 && centDiff < 100
                ? `<div class="summary-row"><span>Verification centavos</span><strong>+₱${(centDiff / 100).toFixed(2)}</strong></div>`
                : "";

        breakdownHtml = `
            <div class="summary-row">
                <span>Light ink · ${f.lightPages} ${f.lightPages === 1 ? "page" : "pages"}</span>
                <strong>${lightCostText}</strong>
            </div>
            <div class="summary-row">
                <span>Heavy ink · ${f.heavyPages} ${f.heavyPages === 1 ? "page" : "pages"}</span>
                <strong>${heavyCostText}</strong>
            </div>
            ${minRow}
            ${centRow}
        `;
    }

    const totalRightHtml =
        f.amtDue > 0
            ? `<div class="summary-total-right">
                    <strong class="summary-total-val">₱${escapeHtml(f.amtStr)}</strong>
                    <button type="button" class="summary-copy-amt-btn" data-action="copy-amount" title="Copy exact amount">
                        ${icon("copy", "icon-xs")}
                        <span>Copy</span>
                    </button>
               </div>`
            : `<strong class="summary-total-val is-pending">${isPricing ? "Calculating…" : "—"}</strong>`;

    let noteHtml = "";
    let footerCtaHtml = "";

    if (isAwaiting) {
        const infoMsg = isBank
            ? `Minimum ₱${minBank} for other banks. Amount is pre-filled in the QR.`
            : f.baseAmt < minBank
                ? `For orders under ₱${minBank}, use GCash.`
                : `Enter the exact total (₱${f.amtStr}) in GCash.`;
        noteHtml = `<div class="summary-info-line">${icon("info", "icon-sm")}<span>${escapeHtml(infoMsg)}</span></div>`;

        footerCtaHtml = `
            <div class="summary-secondary-actions">
                <button type="button" class="btn-ghost summary-fresh-btn" data-action="clear">New Order</button>
                <button type="button" class="btn-ghost summary-cancel-btn" data-action="cancel-order">Cancel Order</button>
            </div>
        `;
    } else if (isPricing) {
        footerCtaHtml = `
            <div class="summary-secondary-actions">
                <button type="button" class="btn-ghost summary-fresh-btn" data-action="clear">New Order</button>
                <button type="button" class="btn-ghost summary-cancel-btn" data-action="cancel-order">Cancel Order</button>
            </div>
        `;
    } else if (order.status === "paid" || order.status === "done" || order.status === "expired" || order.status === "pricing_failed" || order.status === "cancelled") {
        footerCtaHtml = `
            <button type="button" class="btn-secondary summary-fresh-btn" data-action="modify-current">Modify and Reorder</button>
            <button type="button" class="btn-ghost summary-fresh-btn" data-action="${order.status === "paid" ? "clear" : "clear-force"}">New Order</button>
        `;
    }

    const editBtnHtml =
        order.status !== "printing" && order.status !== "paused"
            ? `<button type="button" class="summary-edit-btn" data-action="modify-current">
                    ${icon("edit", "icon-sm")}
                    <span>Edit Order</span>
               </button>`
            : "";

    const changeKioskHtml = isEditable
        ? `<button type="button" class="summary-change-btn" data-action="modify-current">
                ${icon("swap", "icon-sm")}
                <span>Change</span>
           </button>`
        : "";

    return `
        <div class="order-summary-shell">
            <div class="summary-head">
                <div class="summary-head-title">
                    ${icon("receipt", "icon-pin-accent")}
                    <h2>Order Summary</h2>
                </div>
                ${editBtnHtml}
            </div>

            <div class="summary-kiosk-box">
                <div class="summary-kiosk-left">
                    ${icon("map-pin", "icon-pin-accent")}
                    <div class="summary-kiosk-copy">
                        <strong>${escapeHtml(f.kioskName)}</strong>
                        <span>${escapeHtml(f.kioskLoc)}</span>
                    </div>
                </div>
                ${changeKioskHtml}
            </div>

            <div class="order-code-bar summary-code-bar">
                <span>CODE <strong>QPY-${escapeHtml(code)}</strong></span>
                <button type="button" class="mini-copy-btn" data-action="${hasLink ? "copy-link" : "copy-code"}">
                    ${hasLink ? "Copy Track Link" : "Copy Code"}
                </button>
            </div>

            ${fileBadges}

            <div class="summary-rows">
                <div class="summary-row">
                    <span>Color mode</span>
                    <strong>${escapeHtml(f.colorLabel)}</strong>
                </div>
                <div class="summary-row">
                    <span>Paper size</span>
                    <strong>${escapeHtml(f.sizeLabel)}</strong>
                </div>
                <div class="summary-row">
                    <span>Orientation</span>
                    <strong>${escapeHtml(f.orientLabel)}</strong>
                </div>
                <div class="summary-row">
                    <span>Copies</span>
                    <strong>${f.copies} ${f.copies === 1 ? "copy" : "copies"}</strong>
                </div>
                <div class="summary-row">
                    <span>Paper needed</span>
                    <strong>${f.sheets > 0 ? `${f.sheets} ${f.sheets === 1 ? "sheet" : "sheets"}` : "Calculating…"}</strong>
                </div>
            </div>

            <div class="summary-divider"></div>

            <div class="summary-rows">
                ${breakdownHtml}
            </div>

            <div class="summary-divider"></div>

            <div class="summary-total-row">
                <span class="summary-total-label">Total due</span>
                ${totalRightHtml}
            </div>

            ${noteHtml}
            ${footerCtaHtml}
        </div>
    `;
}

function buildOrderPaymentHtml(order) {
    const f = getOrderDisplayFields(order);
    const minBank = Number(config.other_bank_min_php || 10);
    const isOrderKioskDryRun = Boolean(
        config.kiosk_dry_run && (!order.kiosk_id || !config.kiosk_id || order.kiosk_id === config.kiosk_id)
    );

    if (order.status === "pricing" || order.status === "pricing_in_progress") {
        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("qr-code", "icon-pin-accent")}
                    <h2>Payment Method</h2>
                </div>
                <span class="pay-status-pill tone-amber">
                    ${icon("status-dot", "icon-status")}
                    <span>Analyzing</span>
                </span>
            </div>
            <div class="pay-state-center">
                <div class="spinner"></div>
                <div class="status-title">Analyzing Your PDF(s)</div>
                <p class="pay-state-sub">Calculating ink coverage on the kiosk. Your payment QR will appear here automatically.</p>
            </div>
        `;
    }

    if (order.status === "awaiting_payment") {
        const isGcash = order.payment_method === "gcash";
        const isBank = order.payment_method === "bank";
        const dryRunBanner = isOrderKioskDryRun
            ? `<div class="pay-note"><strong>DRY RUN ENABLED:</strong> This kiosk is in simulated print mode. Do not send real payment.</div>`
            : "";

        let qrBodyHtml = `
            <div class="pay-state-center">
                <div class="spinner"></div>
                <p class="pay-state-sub">Preparing your payment QR…</p>
            </div>
        `;

        if (isGcash || isBank) {
            const subInstruction = isBank
                ? "Scan in your banking app and confirm the pre-filled total."
                : `Scan in GCash and enter the exact total (₱${f.amtStr}).`;
            const footnote = isGcash
                ? `<p class="pay-qr-footnote">Exact amount required. Overpayments have no change and short payments cannot be retrieved. <a href="/legal.html">Terms</a></p>`
                : `<p class="pay-qr-footnote">Works with Maya, BPI, MariBank, GoTyme, and other supported banks.</p>`;

            const launchActionsHtml = isBank
                ? `
                    <div class="pay-launch-footer">
                        <div class="bank-launch-row">
                            <span class="bank-launch-label">Quick open bank</span>
                            <div class="bank-launch-chips">
                                <button type="button" class="bank-chip-btn" data-action="open-bank" data-bank="maya">Maya</button>
                                <button type="button" class="bank-chip-btn" data-action="open-bank" data-bank="bpi">BPI</button>
                                <button type="button" class="bank-chip-btn" data-action="open-bank" data-bank="gotyme">GoTyme</button>
                                <button type="button" class="bank-chip-btn" data-action="open-bank" data-bank="maribank">MariBank</button>
                            </div>
                        </div>
                        <div id="summary-action-note" class="summary-action-note" aria-live="polite"></div>
                    </div>
                `
                : `
                    <div class="pay-launch-footer">
                        <button type="button" class="summary-cta-btn pay-gcash-cta" data-action="open-gcash">
                            ${icon("credit-card", "icon-btn")}
                            <span>Continue to GCash</span>
                        </button>
                        <div id="summary-action-note" class="summary-action-note" aria-live="polite"></div>
                    </div>
                `;

            qrBodyHtml = `
                ${dryRunBanner}
                <div class="pay-qr-stage">
                    <div class="pay-qr-amount">₱${escapeHtml(f.amtStr)}</div>
                    <p class="pay-qr-sub">${escapeHtml(subInstruction)}</p>
                    <div class="pay-qr-frame">
                        <canvas id="cloud-qr-canvas" class="qr-canvas"></canvas>
                    </div>
                    <button type="button" class="btn-secondary pay-save-qr-btn" data-action="download-qr">
                        ${icon("download", "icon-sm")}
                        <span>Save QR code</span>
                    </button>
                    ${footnote}
                    ${launchActionsHtml}
                </div>
            `;
        }

        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("qr-code", "icon-pin-accent")}
                    <h2>Payment Method</h2>
                </div>
                <span class="pay-status-pill tone-amber">
                    ${icon("status-dot", "icon-status")}
                    <span>Awaiting Payment</span>
                </span>
            </div>

            <div class="pay-method-cards" role="radiogroup" aria-label="Choose payment method">
                <button type="button" class="pay-method-card ${isGcash ? "active" : ""}" data-action="method" data-method="gcash" aria-checked="${isGcash}">
                    <div class="pay-method-card-top">
                        <span class="pay-method-label">
                            ${icon("gcash", "icon-pay")}
                            <strong>GCash</strong>
                        </span>
                        <span class="pay-method-radio" aria-hidden="true">${isGcash ? icon("check", "icon-xs") : ""}</span>
                    </div>
                    <span class="pay-method-desc">Enter the exact total</span>
                </button>

                <button type="button" class="pay-method-card ${isBank ? "active" : ""}" data-action="method" data-method="bank" aria-checked="${isBank}">
                    <div class="pay-method-card-top">
                        <span class="pay-method-label">
                            ${icon("bank", "icon-pay")}
                            <strong>Other Banks</strong>
                        </span>
                        <span class="pay-method-radio" aria-hidden="true">${isBank ? icon("check", "icon-xs") : ""}</span>
                    </div>
                    <span class="pay-method-desc">₱${minBank} minimum</span>
                </button>
            </div>

            <div class="summary-divider"></div>

            ${qrBodyHtml}
        `;
    }

    if (order.status === "paid") {
        if (order.pin) {
            const pin = escapeHtml(order.pin);
            return `
                <div class="pay-card-head">
                    <div class="pay-card-title">
                        ${icon("key", "icon-pin-accent")}
                        <h2>Kiosk Release Pin</h2>
                    </div>
                    <span class="pay-status-pill tone-green">
                        ${icon("status-dot", "icon-status")}
                        <span>Payment confirmed</span>
                    </span>
                </div>
                <div class="pay-qr-stage">
                    <div class="pin-box pay-pin-hero">
                        <div class="meta">Enter this 6-digit PIN at ${escapeHtml(f.kioskName)}</div>
                        <div class="pin">${pin}</div>
                    </div>
                    <button type="button" class="btn-secondary pay-save-qr-btn" data-action="copy-pin">
                        ${icon("copy", "icon-sm")}
                        <span>Copy PIN</span>
                    </button>
                    <ol class="kiosk-steps">
                        <li>Tap <strong>Redeem PIN</strong> on the kiosk and enter <strong>${pin}</strong>.</li>
                        <li>Load <strong>${f.sheets} ${f.sheets === 1 ? "sheet" : "sheets"}</strong> of <strong>${escapeHtml(f.sizeLabel)}</strong> paper into the rear tray.</li>
                    </ol>
                </div>
            `;
        }
        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("key", "icon-pin-accent")}
                    <h2>Kiosk Release Pin</h2>
                </div>
                <span class="pay-status-pill tone-green">
                    ${icon("status-dot", "icon-status")}
                    <span>Paid</span>
                </span>
            </div>
            <div class="pay-state-center">
                <div class="status-title">Paid and Ready to Print</div>
                <p class="pay-state-sub">For security, the 6-digit release PIN is only shown on the original device or full tracking link.</p>
            </div>
        `;
    }

    if (order.status === "printing") {
        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("printer", "icon-pin-accent")}
                    <h2>Printing status</h2>
                </div>
                <span class="pay-status-pill tone-blue">
                    ${icon("status-dot", "icon-status")}
                    <span>Printing</span>
                </span>
            </div>
            <div class="pay-state-center">
                <div class="spinner"></div>
                <div class="status-title">Printing at ${escapeHtml(f.kioskName)}…</div>
                <p class="pay-state-sub">Stay near the output tray to collect your pages.</p>
            </div>
        `;
    }

    if (order.status === "paused") {
        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("printer", "icon-pin-accent")}
                    <h2>Printing status</h2>
                </div>
                <span class="pay-status-pill tone-amber">
                    ${icon("status-dot", "icon-status")}
                    <span>Paused</span>
                </span>
            </div>
            <div class="pay-state-center">
                <div class="status-title">Printer Needs Attention</div>
                <p class="pay-state-sub">Check the kiosk touchscreen to clear any paper jam or reload paper, then tap <strong>Resume Print</strong>.</p>
            </div>
        `;
    }

    if (order.status === "done") {
        return `
            <div class="pay-card-head">
                <div class="pay-card-title">
                    ${icon("check", "icon-pin-accent")}
                    <h2>Print complete</h2>
                </div>
                <span class="pay-status-pill tone-green">
                    ${icon("status-dot", "icon-status")}
                    <span>Completed</span>
                </span>
            </div>
            <div class="pay-state-center">
                <div class="ok">Print Job Complete</div>
                <div class="status-title">Collect your pages</div>
                <p class="pay-state-sub">Your uploaded PDF has been automatically deleted from the kiosk and cloud storage.</p>
            </div>
        `;
    }

    const statusBadge =
        order.status === "cancelled"
            ? "Cancelled"
            : order.status === "expired"
                ? "Expired"
                : "Failed";
    const statusHeading =
        order.status === "cancelled"
            ? "Order Cancelled"
            : order.status === "expired"
                ? "Order Expired"
                : "Could Not Analyze PDF";
    return `
        <div class="pay-card-head">
            <div class="pay-card-title">
                ${icon("info", "icon-pin-accent")}
                <h2>Order status</h2>
            </div>
            <span class="pay-status-pill tone-red">
                ${icon("status-dot", "icon-status")}
                <span>${statusBadge}</span>
            </span>
        </div>
        <div class="pay-state-center">
            <div class="status-title" style="color:#fca5a5;">${statusHeading}</div>
            <p class="pay-state-sub">${escapeHtml(order.error_message || "You can start a new order anytime.")}</p>
        </div>
    `;
}

function matchesCurrentOrder(order) {
    if (!order) return false;
    if (currentOrderId && order.order_id && order.order_id === currentOrderId) return true;
    const incomingCode = (order.order_code || (order.order_id ? order.order_id.slice(0, 8) : "")).toUpperCase();
    return Boolean(currentOrderCode && incomingCode && incomingCode === currentOrderCode);
}

function renderOrder(order) {
    if (!matchesCurrentOrder(order)) return;
    const seq = ++orderRenderSeq;
    const prevStatus = lastRenderedStatus;
    const resolvedOrderId = order.order_id || currentOrderId || null;
    if (resolvedOrderId) currentOrderId = resolvedOrderId;
    currentOrderCode = (order.order_code || (resolvedOrderId ? resolvedOrderId.slice(0, 8) : currentOrderCode) || "").toUpperCase();
    if (Array.isArray(order.filenames) && order.filenames.length && !currentFilenames.length) {
        currentFilenames = order.filenames;
    }
    currentOrder = {
        ...order,
        order_id: resolvedOrderId,
        order_code: currentOrderCode,
    };

    const kioskMeta = kiosksList.find((k) => k.kiosk_id === order.kiosk_id);
    const stored = upsertOrderHistory({
        ...currentOrder,
        kiosk_name: kioskMeta?.name || "",
        kiosk_location: kioskMeta?.location_label || "",
        filenames: currentFilenames,
    });
    orderTracker.updateBadge();

    if (
        stored &&
        stored.order_id &&
        !TERMINAL_STATUSES.has(stored.status) &&
        (!stored.has_preview || !stored.preview_thumb)
    ) {
        hydrateOrderFromCloud(stored);
    }

    if (activeTab !== "new") switchTab("new");

    // 1. While ink analysis is running, keep both cards behind one unified loader
    if (!isWalkIn && (order.status === "pricing" || order.status === "pricing_in_progress")) {
        lastRenderedStatus = order.status;
        updateOrderStepper(order.status);
        showUnifiedOrderLoading(
            "Analyzing Your PDF(s)…",
            "Calculating ink coverage. Payment Method and Order Summary will appear together once your QR is ready.",
            { showActions: true }
        );
        return;
    }

    // 2. When awaiting payment, hold Order Summary until payment_method AND QR credentials exist
    if (!isWalkIn && order.status === "awaiting_payment") {
        const hasMethod = Boolean(order.payment_method);
        const hasQrCreds = Boolean(
            (order.qrph_account || config.qrph_account) &&
            (order.qrph_suffix || config.qrph_suffix)
        );
        if (!hasMethod) {
            updateOrderStepper("pricing");
            if (!payWorkspace?.classList.contains("has-order")) {
                showUnifiedOrderLoading(
                    "Preparing Checkout…",
                    "Loading Payment Method QR and Order Summary together.",
                    { showActions: true }
                );
            }
            if (currentOrderId && autoSelectedOrderId !== currentOrderId) {
                autoSelectedOrderId = currentOrderId;
                selectPaymentMethod("gcash", { silent: true });
            }
            return;
        }
        if (!hasQrCreds && currentOrderId) {
            if (!payWorkspace?.classList.contains("has-order")) {
                showUnifiedOrderLoading(
                    "Preparing Checkout…",
                    "Loading Payment Method QR and Order Summary together.",
                    { showActions: true }
                );
            }
            fetchOrder(currentOrderId);
            return;
        }
    }

    const commitDualView = () => {
        if (seq !== orderRenderSeq || !matchesCurrentOrder(currentOrder)) return;
        const wasDual = Boolean(payWorkspace?.classList.contains("has-order"));
        lastRenderedStatus = currentOrder.status;
        updateOrderStepper(currentOrder.status);

        form.style.display = "none";
        syncPrintPreview();
        errEl.textContent = "";

        const summaryHtml = buildOrderSummaryHtml(currentOrder);
        const paymentHtml = !isWalkIn ? buildOrderPaymentHtml(currentOrder) : "";

        resultBox.innerHTML = summaryHtml;
        if (orderPaymentBody && !isWalkIn) {
            orderPaymentBody.innerHTML = paymentHtml;
        }
        if (currentOrder.status === "awaiting_payment" && currentOrder.payment_method) {
            renderActiveOrderQr();
        }

        // Reveal both cards in the exact same frame
        resultBox.style.display = "block";
        setOrderLayoutActive(true);

        if (!wasDual || prevStatus !== currentOrder.status) {
            const summaryCard = $("kiosk-card") || resultBox;
            animateSwap(summaryCard, 1);
            if (orderPaymentCard && !isWalkIn) animateSwap(orderPaymentCard, 1);
        }
    };

    // Wait for QR emblem readiness before revealing dual cards on initial payment screen load
    if (!isWalkIn && order.status === "awaiting_payment" && !payWorkspace?.classList.contains("has-order")) {
        showUnifiedOrderLoading(
            "Preparing Checkout…",
            "Loading Payment Method QR and Order Summary together.",
            { showActions: true }
        );
        whenQrReady(500).then(() => {
            requestAnimationFrame(commitDualView);
        });
    } else {
        commitDualView();
    }
}

async function fetchOrder(id) {
    if (!id) return;
    try {
        const res = await fetch(`/api/orders/${encodeURIComponent(id)}`);
        if (res.status === 404) { clearOrderSession(true); return; }
        if (res.ok) renderOrder(await res.json());
    } catch { }
}

async function checkWalkinSession() {
    if (!isWalkIn || !sessionId || walkinUploaded || walkinSubmitting || walkinSessionClosed) return;
    try {
        const res = await fetch(
            `/api/config?kiosk_id=${encodeURIComponent(kioskId)}&session=${encodeURIComponent(sessionId)}`
        );
        if (!res.ok) return;
        const cfg = await res.json();
        config = cfg;
        if (cfg.session_active === false) {
            showWalkinSessionEnded(
                cfg.kiosk_online === false
                    ? "qopy kiosk is currently offline. Please check the kiosk screen."
                    : "This upload session was cancelled or expired. Tap Print PDF on the kiosk to scan a new QR code."
            );
        }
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
    const storedMatch = findStoredOrder(codeParam);

    const endpoint = storedMatch?.order_id
        ? `/api/orders/${encodeURIComponent(storedMatch.order_id)}`
        : `/api/orders/track/${encodeURIComponent(codeParam)}`;

    $("track-btn").disabled = true;
    try {
        const res = await fetch(endpoint);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 404 && storedMatch) {
                const archivedStatus = TERMINAL_STATUSES.has(storedMatch.status) ? storedMatch.status : "expired";
                const archived = upsertOrderHistory({
                    ...storedMatch,
                    status: archivedStatus,
                    error_message:
                        storedMatch.error_message ||
                        (archivedStatus === "expired"
                            ? "This order expired on the server. Tap Modify and Reorder to upload again."
                            : null),
                });
                currentFilenames = archived.filenames || [];
                currentOrderId = archived.order_id || null;
                currentOrderCode = archived.order_code;
                renderOrder(archived);
                return;
            }
            trackError.textContent = data.error || "Order not found.";
            return;
        }
        currentFilenames =
            Array.isArray(data.filenames) && data.filenames.length
                ? data.filenames
                : (storedMatch?.filenames || []);
        if (data.order_id) {
            saveOrderSession(data.order_id, currentFilenames);
        } else {
            currentOrderId = null;
            currentOrderCode = data.order_code;
            syncWsSubscription();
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

/* ---------- WebSocket ---------- */
function connectWebSocket() {
    if (isWalkIn && (walkinSessionClosed || walkinUploaded)) return;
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
        syncWsSubscription();
        if (hasActiveOrder()) fetchOrder(currentOrderId);
    });

    ws.addEventListener("message", (ev) => {
        if (ws !== socket || ev.data === "pong") return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.event === "kiosk.session_ended") {
            if (!isWalkIn || msg.session !== sessionId || walkinUploaded) return;
            if (walkinSubmitting && msg.reason === "uploaded") return;
            if (msg.reason === "uploaded") {
                showWalkinSessionEnded(
                    "A file was already uploaded for this kiosk session.",
                    "Session Already Used"
                );
            } else {
                showWalkinSessionEnded(
                    "This upload session was cancelled on the kiosk. Tap Print PDF on the kiosk to scan a new QR code."
                );
            }
        } else if (msg.event === "order.updated") {
            const incoming = msg.order;
            if (!matchesCurrentOrder(incoming)) return;
            if (
                currentOrderId &&
                ((incoming.status === "paid" && !incoming.pin) ||
                    (incoming.status === "awaiting_payment" && incoming.payment_method && !incoming.qrph_account))
            ) {
                fetchOrder(currentOrderId);
            } else {
                renderOrder(incoming);
            }
        } else if (msg.event === "device.status" && isDebug) {
            healthBar.textContent = `Payment Listener (${kioskId}): ${msg.online ? "Online" : "Offline"}`;
        } else if (msg.event === "device.health" && isDebug) {
            const on = Number(msg.service) > 0 && Number(msg.net) > 0;
            healthBar.textContent = `SoundPay (${msg.device_id}): ${on ? "Online" : "Offline"} | ${msg.voltage_mv} mV | RSSI ${msg.rssi} dBm`;
        }
    });

    ws.addEventListener("close", () => {
        if (ws !== socket) return;
        if (isWalkIn && (walkinSessionClosed || walkinUploaded)) return;
        reconnectTimer = setTimeout(connectWebSocket, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 1.5, 10000);
    });

    ws.addEventListener("error", () => {
        if (ws !== socket) return;
        try { ws.close(); } catch { }
    });
}

/* ---------- Event Listeners ---------- */
document.addEventListener("click", (e) => {
    if (isWalkIn) return;
    const link = e.target.closest("a[data-nav-view]");
    if (!link) return;
    e.preventDefault();
    const view = link.dataset.navView;
    switchTab(view, false, { pushHistory: true });
    if (view === "track") {
        setTimeout(() => trackInput?.focus({ preventScroll: true }), 180);
    }
});

window.addEventListener("popstate", () => {
    if (isWalkIn) return;
    const t = new URLSearchParams(window.location.search).get("tab");
    switchTab(t === "track" || t === "saved" ? t : "new", true);
});

trackPasteBtn?.addEventListener("click", async () => {
    if (!navigator.clipboard?.readText || !trackInput) return;
    try {
        const text = await navigator.clipboard.readText();
        if (text) {
            trackInput.value = text.trim();
            trackInput.focus();
        }
    } catch { }
});

modifyCancelBtn?.addEventListener("click", () => {
    clearOrderSession(true);
});

/* Order-Wide Paper Size */
sizeSelect?.addEventListener("change", () => {
    orderPaperSize = ["a4", "short", "long"].includes(sizeSelect.value) ? sizeSelect.value : "a4";
    saveDraftMeta();
    syncPrintPreview();
});

/* Mode Switcher: Per-PDF <-> Per-Page */
btnModePdf?.addEventListener("click", () => setEditorMode("pdf"));
btnModePage?.addEventListener("click", () => setEditorMode("page"));
btnJumpPreview?.addEventListener("click", () => printPreview.jumpTo());

/* Per-PDF Controls */
btnPagesAll?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);
    cfg.pageRangeMode = "all";
    cfg.pageRangeText = "";
    if (pageRangeInput) pageRangeInput.value = "";
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnPagesCustom?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);
    cfg.pageRangeMode = "custom";
    saveDraftMeta();
    renderAllEditorUI(false);
    pageRangeInput?.focus();
});

pageRangeInput?.addEventListener("input", () => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);
    cfg.pageRangeMode = "custom";
    cfg.pageRangeText = pageRangeInput.value;
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnOrientPortrait?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    getFileSettings(file).orientation = "portrait";
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnOrientLandscape?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    getFileSettings(file).orientation = "landscape";
    saveDraftMeta();
    renderAllEditorUI(false);
});

colorSelect?.addEventListener("change", () => {
    const file = getActiveFile();
    if (!file) return;
    getFileSettings(file).colorMode = colorSelect.value === "color" ? "color" : "bw";
    saveDraftMeta();
    renderAllEditorUI(false);
});

copiesInput?.addEventListener("input", () => {
    const file = getActiveFile();
    if (!file) return;
    const n = parseInt(copiesInput.value, 10);
    if (!Number.isFinite(n) || n < 1) return;
    getFileSettings(file).copies = Math.min(500, n);
    saveDraftMeta();
    renderAllEditorUI(false);
});

copiesInput?.addEventListener("blur", () => {
    const file = getActiveFile();
    if (!file) return;
    const n = Math.max(1, Math.min(500, parseInt(copiesInput.value, 10) || 1));
    getFileSettings(file).copies = n;
    copiesInput.value = String(n);
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnSaveNextPdf?.addEventListener("click", () => {
    if (selectedFiles.length < 2) return;
    saveDraftMeta();
    const prevIdx = activeFileIdx;
    activeFileIdx = (activeFileIdx + 1) % selectedFiles.length;
    activePageNum = 1;
    editorMode = "pdf";
    renderAllEditorUI(false);
    showEditorToast(`Saved PDF ${prevIdx + 1}. Now editing PDF ${activeFileIdx + 1}.`);
});

btnApplyAllPdfs?.addEventListener("click", () => {
    const srcFile = getActiveFile();
    if (!srcFile || selectedFiles.length < 2) return;
    const srcCfg = getFileSettings(srcFile);
    selectedFiles.forEach((f) => {
        if (f === srcFile) return;
        const dst = getFileSettings(f);
        dst.colorMode = srcCfg.colorMode;
        dst.orientation = srcCfg.orientation;
        dst.copies = srcCfg.copies;
    });
    saveDraftMeta();
    renderAllEditorUI(false);
    showEditorToast(`Applied settings to all ${selectedFiles.length} PDFs.`);
});

/* Per-Page Controls */
btnPagePrev?.addEventListener("click", () => {
    if (activePageNum <= 1) return;
    activePageNum--;
    renderPageEditorControls();
    printPreview.setPage(activePageNum, { scrollThumb: true });
});

btnPageNext?.addEventListener("click", () => {
    const file = getActiveFile();
    const total = file ? (fileMetaMap.get(file)?.pageCount || 1) : 1;
    if (activePageNum >= total) return;
    activePageNum++;
    renderPageEditorControls();
    printPreview.setPage(activePageNum, { scrollThumb: true });
});

pageSettingsView?.addEventListener("click", (e) => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);

    const orientBtn = e.target.closest("button[data-pg-orient]");
    if (orientBtn) {
        const val = orientBtn.dataset.pgOrient;
        const cur = cfg.pageOverrides[activePageNum] || {};
        if (val === "inherit") delete cur.orientation;
        else cur.orientation = val;
        if (Object.keys(cur).length) cfg.pageOverrides[activePageNum] = cur;
        else delete cfg.pageOverrides[activePageNum];
        saveDraftMeta();
        renderAllEditorUI(false);
        return;
    }

    const colorBtn = e.target.closest("button[data-pg-color]");
    if (colorBtn && !isWalkIn) {
        const val = colorBtn.dataset.pgColor;
        const cur = cfg.pageOverrides[activePageNum] || {};
        if (val === "inherit") delete cur.colorMode;
        else cur.colorMode = val;
        if (Object.keys(cur).length) cfg.pageOverrides[activePageNum] = cur;
        else delete cfg.pageOverrides[activePageNum];
        saveDraftMeta();
        renderAllEditorUI(false);
    }
});

pageCopiesInput?.addEventListener("input", () => {
    const file = getActiveFile();
    if (!file || isWalkIn) return;
    const cfg = getFileSettings(file);
    const raw = pageCopiesInput.value.trim();
    const cur = cfg.pageOverrides[activePageNum] || {};
    if (!raw) {
        delete cur.copies;
    } else {
        const n = parseInt(raw, 10);
        if (!Number.isFinite(n) || n < 1) return;
        cur.copies = Math.min(500, n);
    }
    if (Object.keys(cur).length) cfg.pageOverrides[activePageNum] = cur;
    else delete cfg.pageOverrides[activePageNum];
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnPgCopiesInherit?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);
    const cur = cfg.pageOverrides[activePageNum];
    if (cur) {
        delete cur.copies;
        if (!Object.keys(cur).length) delete cfg.pageOverrides[activePageNum];
    }
    if (pageCopiesInput) pageCopiesInput.value = "";
    saveDraftMeta();
    renderAllEditorUI(false);
});

btnResetPage?.addEventListener("click", () => {
    const file = getActiveFile();
    if (!file) return;
    const cfg = getFileSettings(file);
    delete cfg.pageOverrides[activePageNum];
    saveDraftMeta();
    renderAllEditorUI(false);
});

trackForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    trackByInput(trackInput.value);
});

addFilesBtn.addEventListener("click", () => fileInput.click());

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
    if (btn) {
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        if (btn.dataset.action === "remove") {
            selectedFiles.splice(idx, 1);
            if (activeFileIdx >= selectedFiles.length) {
                activeFileIdx = Math.max(0, selectedFiles.length - 1);
                activePageNum = 1;
            } else if (idx === activeFileIdx) {
                activePageNum = 1;
            } else if (idx < activeFileIdx) {
                activeFileIdx--;
            }
        } else if (btn.dataset.action === "move") {
            const target = idx + Number(btn.dataset.delta);
            if (target >= 0 && target < selectedFiles.length) {
                [selectedFiles[idx], selectedFiles[target]] = [selectedFiles[target], selectedFiles[idx]];
                if (activeFileIdx === idx) activeFileIdx = target;
                else if (activeFileIdx === target) activeFileIdx = idx;
            }
        }
        errEl.textContent = "";
        if (selectedFiles.length === 0) {
            editorMode = "pdf";
            activePageNum = 1;
            clearDraft();
        } else {
            persistDraftFiles();
            saveDraftMeta();
        }
        renderAllEditorUI(false);
        return;
    }

    const row = e.target.closest(".file-item[data-select-file]");
    if (row) {
        const idx = Number(row.dataset.selectFile);
        if (idx >= 0 && idx < selectedFiles.length && idx !== activeFileIdx) {
            activeFileIdx = idx;
            activePageNum = 1;
            editorMode = "pdf";
            saveDraftMeta();
            renderAllEditorUI(false);
        }
    }
});

async function handleOrderActionClick(e) {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === "clear") clearOrderSession(false);
    else if (action === "clear-force") clearOrderSession(true);
    else if (action === "cancel-order") {
        btn.disabled = true;
        try {
            await cancelActiveOrder();
        } finally {
            btn.disabled = false;
        }
    }
    else if (action === "modify-current" && currentOrder) {
        btn.disabled = true;
        try {
            await openOrderForModify(currentOrder);
        } finally {
            btn.disabled = false;
        }
    } else if (action === "download-qr" && currentOrder) {
        qrInteractedOrderId = currentOrderId;
        downloadQrCardPng($("cloud-qr-canvas"), currentOrder);
        showSummaryNote("Payment QR saved to your device.");
    } else if (action === "copy-amount" && currentOrder) {
        const amt = currentOrder.amount_str || Number(currentOrder.amount_due || 0).toFixed(2);
        try {
            await navigator.clipboard.writeText(amt);
            const lbl = btn.querySelector("span") || btn;
            lbl.textContent = "Copied";
            btn.classList.add("is-copied");
            setTimeout(() => {
                lbl.textContent = "Copy";
                btn.classList.remove("is-copied");
            }, 1800);
        } catch { }
    } else if (action === "open-gcash" && currentOrder) {
        qrInteractedOrderId = currentOrderId;
        const amt = currentOrder.amount_str || Number(currentOrder.amount_due || 0).toFixed(2);
        try { await navigator.clipboard.writeText(amt); } catch { }
        launchMobileApp({
            label: "GCash",
            ios: "gcash://",
            android: "intent://#Intent;scheme=gcash;package=com.globe.gcash.android;S.browser_fallback_url=https%3A%2F%2Fm.gcash.com;end",
            amountStr: amt,
        });
    } else if (action === "open-bank" && currentOrder) {
        const bankKey = btn.dataset.bank;
        const bankMeta = BANK_DEEP_LINKS[bankKey];
        if (!bankMeta) return;
        qrInteractedOrderId = currentOrderId;
        const isMobileDevice = /android|iphone|ipad|ipod/i.test(navigator.userAgent || "");
        if (!isMobileDevice) {
            const canvas = $("cloud-qr-canvas");
            if (canvas && canvas.width > 0) {
                downloadQrCardPng(canvas, currentOrder);
            }
        }
        launchMobileApp({
            label: bankMeta.name,
            ios: bankMeta.ios,
            android: bankMeta.android,
            amountStr: "",
            delayMs: 0,
        });
    } else if (action === "copy-pin" && currentOrder?.pin) {
        try {
            await navigator.clipboard.writeText(String(currentOrder.pin));
            const lbl = btn.querySelector("span") || btn;
            lbl.textContent = "PIN Copied";
            setTimeout(() => { lbl.textContent = "Copy PIN"; }, 1800);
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
    } else if (action === "method") {
        await selectPaymentMethod(btn.dataset.method);
    }
}

resultBox.addEventListener("click", handleOrderActionClick);
orderPaymentBody?.addEventListener("click", handleOrderActionClick);

fileInput.addEventListener("change", () => {
    addIncomingFiles(fileInput.files);
    fileInput.value = "";
});

form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!selectedFiles.length) return;
    if (isWalkIn && (walkinSessionClosed || walkinUploaded)) return;
    if (!isWalkIn && activeKioskMeta && !activeKioskMeta.online) {
        errEl.textContent = "Selected kiosk is currently offline. Tap Switch above to pick another kiosk.";
        return;
    }

    const plan = getOrderPlanSummary();
    if (plan.loading) {
        errEl.textContent = "Please wait while we finish reading your PDF pages.";
        return;
    }
    if (plan.firstError) {
        errEl.textContent = plan.firstError;
        return;
    }

    errEl.textContent = "";
    submitBtn.disabled = true;

    const files = [...selectedFiles];
    const names = files.map((f) => f.name);
    const activePaperSize = orderPaperSize;
    const capturedThumb = !isWalkIn ? capturePreviewThumb() : "";
    const capturedPdfSettings = !isWalkIn ? serializeAllSettings() : null;
    const capturedTotalBytes = files.reduce((s, f) => s + f.size, 0);
    const capturedModifiedFrom = modifyingOrder?.order_code || "";
    const isInPlaceUpdate = Boolean(!isWalkIn && modifyingOrder?.canUpdateInPlace && modifyingOrder?.order_id);
    const targetOrderId = isInPlaceUpdate ? modifyingOrder.order_id : null;

    const progressLabel = isInPlaceUpdate
        ? `Saving changes to QPY-${escapeHtml(capturedModifiedFrom)}…`
        : files.length > 1
            ? `Compiling and uploading ${files.length} customized PDFs…`
            : `Preparing and uploading ${escapeHtml(names[0])}…`;

    try {
        if (isWalkIn) walkinSubmitting = true;
        showUnifiedOrderLoading(
            isWalkIn ? "Sending to Kiosk…" : "Uploading Your PDF(s)…",
            progressLabel
        );
        animateSwap(resultBox, 1);

        const { pdf, jobCopies } = await prepareUploadPdf(files, activePaperSize, plan);
        const fd = new FormData();
        fd.append("kiosk_id", kioskId);
        fd.append("pdf_file", pdf);

        if (isWalkIn) {
            fd.append("session", sessionId);
            const res = await fetch("/api/kiosk-upload", { method: "POST", body: fd });
            const data = await res.json().catch(() => ({}));
            if (res.status === 410) {
                walkinSubmitting = false;
                showWalkinSessionEnded(
                    data.error || "This upload session was cancelled or expired. Scan the new QR code on the kiosk."
                );
                return;
            }
            if (!res.ok) throw new Error(data.error || "Upload failed.");
            walkinSubmitting = false;
            walkinUploaded = true;
            markWalkinUploaded(sessionId);
            clearDraft();
            resultBox.innerHTML = `<div class="ok">Sent to qopy Kiosk</div><div class="meta">Check the kiosk screen for your price and payment QR.</div>`;
            animateSwap(resultBox, 1);
            return;
        }

        const colorMode = plan.primaryColor;
        const paperSize = activePaperSize;
        const copies = jobCopies;
        fd.append("color_mode", colorMode);
        fd.append("paper_size", paperSize);
        fd.append("copies", String(copies));
        fd.append("orientation", plan.primaryOrientation);
        fd.append("source_filenames", JSON.stringify(names));

        const endpoint = isInPlaceUpdate
            ? `/api/orders/${encodeURIComponent(targetOrderId)}`
            : "/api/orders";

        const res = await fetch(endpoint, {
            method: isInPlaceUpdate ? "PUT" : "POST",
            body: fd,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Upload failed.");

        const finalOrderId = data.order_id || targetOrderId;
        if (!finalOrderId) throw new Error("Server did not return an order ID.");

        clearDraft();
        modifyingOrder = null;
        renderModifyBanner();
        saveOrderSession(finalOrderId, names);

        const canSavePreview = pdf.size <= MAX_PREVIEW_BYTES;
        const canSaveSource = capturedTotalBytes <= MAX_PREVIEW_BYTES;
        const now = Date.now();
        const stored = upsertOrderHistory({
            order_id: finalOrderId,
            order_code: finalOrderId.slice(0, 8).toUpperCase(),
            kiosk_id: kioskId,
            kiosk_name: activeKioskMeta?.name || "",
            kiosk_location: activeKioskMeta?.location_label || "",
            status: "pricing",
            filenames: names,
            file_count: names.length,
            total_bytes: capturedTotalBytes,
            color_mode: colorMode,
            is_mixed_color: plan.isMixedColor,
            paper_size: paperSize,
            copies,
            orientation: plan.primaryOrientation,
            page_range_mode: plan.anyCustomRange ? "custom" : "all",
            page_range_text: files.length === 1 ? getFileSettings(files[0]).pageRangeText : "",
            source_total_pages: plan.totalSourcePages,
            selected_page_count: plan.totalIncludedPages,
            pdf_settings: capturedPdfSettings,
            pages: 0,
            light_pages: 0,
            heavy_pages: 0,
            sheets_needed: 0,
            amount_due: 0,
            amount_str: "",
            payment_method: null,
            error_message: null,
            has_preview: canSavePreview,
            has_source_files: canSavePreview && canSaveSource,
            preview_thumb: capturedThumb,
            modified_from: isInPlaceUpdate ? "" : capturedModifiedFrom,
            created_at: now,
            updated_at: now,
            touch: true,
        });
        orderTracker.updateBadge();
        if (stored && canSavePreview) {
            pendingPreviewSave = saveOrderPreview(getOrderStorageKey(stored), pdf, files)
                .then(({ savedPreview, savedSource }) => {
                    if (!savedPreview || !savedSource) {
                        upsertOrderHistory({
                            order_id: stored.order_id,
                            order_code: stored.order_code,
                            has_preview: savedPreview,
                            has_source_files: savedSource,
                        });
                    }
                })
                .catch(() => { });
        }

        renderOrder({
            order_id: finalOrderId,
            order_code: finalOrderId.slice(0, 8).toUpperCase(),
            kiosk_id: kioskId,
            status: "pricing",
            color_mode: colorMode,
            is_mixed_color: plan.isMixedColor,
            paper_size: paperSize,
            copies,
            pages: 0,
            light_pages: 0,
            heavy_pages: 0,
            sheets_needed: 0,
            amount_due: 0,
        });

        setTimeout(() => {
            if (
                currentOrderId === finalOrderId &&
                (currentOrder?.status === "pricing" || currentOrder?.status === "pricing_in_progress")
            ) {
                fetchOrder(finalOrderId);
            }
        }, 1500);
    } catch (err) {
        walkinSubmitting = false;
        if (isWalkIn && walkinSessionClosed) return;
        setOrderLayoutActive(false);
        form.style.display = "block";
        resultBox.style.display = "none";
        errEl.textContent = err?.message || "Network error. Please try again.";
        renderAllEditorUI(false);
    }
});

document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (hasActiveOrder()) fetchOrder(currentOrderId);
    if (isWalkIn) checkWalkinSession();
});

setInterval(() => {
    if (!hasActiveOrder()) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) fetchOrder(currentOrderId);
}, 5000);

setInterval(() => {
    if (!document.hidden && socket && socket.readyState === WebSocket.OPEN) {
        try { socket.send("ping"); } catch { }
    }
}, 45000);

/* ---------- Boot ---------- */
(async function init() {
    runHeroEntrance();
    initSpotlights();
    pruneStaleDrafts();

    if (isWalkIn && wasWalkinUploaded(sessionId)) {
        walkinUploaded = true;
        draftReady = true;
        form.style.display = "none";
        syncPrintPreview();
        resultBox.style.display = "block";
        resultBox.innerHTML = `<div class="ok">Sent to qopy Kiosk</div><div class="meta">Check the kiosk screen for your price and payment QR.</div>`;
        return;
    }

    if (!isWalkIn) {
        orderTracker.updateBadge();
        updateOrderStepper(null);
        const tabParam = params.get("tab");
        const initialTab = tabParam === "track" || tabParam === "saved" ? tabParam : "new";
        switchTab(initialTab, true);
    }

    const forceNewForm = params.get("new") === "1";
    let pendingAdvanceOrderId = null;
    let storedOrder = null;
    if (!isWalkIn && activeTab === "new" && !forceNewForm) {
        try { storedOrder = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch { }
        pendingAdvanceOrderId = params.get("order") || storedOrder?.order_id || null;
    }
    if (!isWalkIn && pendingAdvanceOrderId) {
        showUnifiedOrderLoading("Restoring Order…", "Loading Payment Method and Order Summary.");
    }
    if (forceNewForm) {
        try {
            const u = new URL(window.location.href);
            u.searchParams.delete("new");
            history.replaceState(null, "", u.pathname + u.search);
        } catch { }
    }

    const urlKiosk = params.get("kiosk");
    const savedKiosk = !isWalkIn ? getSavedKioskId() : "";
    const requestedKiosk = urlKiosk || savedKiosk;
    const cfgParams = new URLSearchParams();
    if (requestedKiosk) cfgParams.set("kiosk_id", requestedKiosk);
    if (isWalkIn && sessionId) cfgParams.set("session", sessionId);
    const cfgUrl = cfgParams.toString() ? `/api/config?${cfgParams.toString()}` : "/api/config";

    const draftFilesPromise = pendingAdvanceOrderId ? Promise.resolve([]) : loadDraftFiles();
    const draftMeta = pendingAdvanceOrderId ? null : loadDraftMeta();

    let restoredFiles = [];
    try {
        const [cfgRes, kiosksRes, loadedFiles] = await Promise.all([
            fetch(cfgUrl),
            isWalkIn ? Promise.resolve(null) : fetch("/api/kiosks"),
            draftFilesPromise,
        ]);
        if (cfgRes?.ok) config = await cfgRes.json();
        if (kiosksRes?.ok) {
            const kData = await kiosksRes.json();
            kiosksList = kData.kiosks || [];
        }
        restoredFiles = loadedFiles || [];
    } catch { }

    kioskId = requestedKiosk || config.kiosk_id || config.default_kiosk_id || "kiosk-01";
    const initialMeta =
        kiosksList.find((k) => k.kiosk_id === kioskId) ||
        kiosksList[0] || {
            kiosk_id: kioskId,
            name: kioskId,
            location_label: "Self-Service Print Unit",
            online: Boolean(config.kiosk_online),
        };

    applySelectedKiosk(initialMeta, { reconnect: false });
    if (!isWalkIn && activeTab === "saved") {
        orderTracker.render();
    }

    if (isWalkIn && config.session_active === false) {
        draftReady = true;
        showWalkinSessionEnded(
            config.kiosk_online === false
                ? "qopy kiosk is currently offline. Please check the kiosk screen."
                : "This upload session was cancelled or expired. Tap Print PDF on the kiosk to scan a new QR code."
        );
        return;
    }

    if (!pendingAdvanceOrderId && restoredFiles.length > 0) {
        selectedFiles = restoredFiles;
        if (!isWalkIn && draftMeta?.paperSize && ["a4", "short", "long"].includes(draftMeta.paperSize)) {
            orderPaperSize = draftMeta.paperSize;
            if (sizeSelect) sizeSelect.value = orderPaperSize;
        }
        if (Array.isArray(draftMeta?.pdfSettings)) {
            applySerializedSettings(selectedFiles, draftMeta.pdfSettings);
        } else {
            selectedFiles.forEach((f) => fileSettingsMap.set(f, createDefaultFileSettings()));
        }
        activeFileIdx = Math.max(0, Math.min(selectedFiles.length - 1, Number(draftMeta?.activeFileIdx) || 0));
        activePageNum = 1;
        draftReady = true;
        renderAllEditorUI(false);
        selectedFiles.forEach((f) => inspectFilePages(f));
    } else {
        draftReady = true;
    }

    connectWebSocket();

    if (!isWalkIn && pendingAdvanceOrderId) {
        currentOrderId = pendingAdvanceOrderId;
        currentOrderCode = pendingAdvanceOrderId.slice(0, 8).toUpperCase();
        currentFilenames =
            storedOrder?.order_id === pendingAdvanceOrderId
                ? (storedOrder.filenames || [])
                : (findStoredOrder(pendingAdvanceOrderId)?.filenames || []);
        saveOrderSession(pendingAdvanceOrderId, currentFilenames);
        showUnifiedOrderLoading("Restoring Order…", "Loading payment method and order summary.");
        await fetchOrder(pendingAdvanceOrderId);
    }
})();
