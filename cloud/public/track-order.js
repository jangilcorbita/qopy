import { icon, escapeHtml, cleanLabel, formatBytes } from "./utils.js?v=6";
import { openPdfBlob } from "./preview.js?v=10";
import {
    ORDER_CATEGORIES,
    TERMINAL_ORDER_STATUSES,
    getOrderCategory,
    getOrderStorageKey,
    getOrderModifiedTime,
    getOrderHistory,
    upsertOrderHistory,
    removeOrderHistory,
    clearCompletedOrderHistory,
    loadOrderPreviewBlob,
} from "./order-store.js?v=9";

const COLOR_LABELS = { bw: "Black and White", color: "Full Color" };
const SIZE_LABELS = { a4: "A4", short: "Short (Letter)", long: "Long (Legal)" };
const ORIENT_LABELS = { portrait: "Portrait", landscape: "Landscape" };

const STATUS_META = {
    pricing: { label: "Analyzing", tone: "amber" },
    pricing_in_progress: { label: "Analyzing", tone: "amber" },
    awaiting_payment: { label: "Awaiting Payment", tone: "rose" },
    paid: { label: "Ready to Print", tone: "green" },
    printing: { label: "Printing", tone: "blue" },
    paused: { label: "Paused at Kiosk", tone: "amber" },
    done: { label: "Completed", tone: "green" },
    expired: { label: "Expired", tone: "muted" },
    pricing_failed: { label: "Failed", tone: "red" },
    cancelled: { label: "Cancelled", tone: "red" },
};

function cssEsc(val) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(String(val));
    }
    return String(val).replace(/["\\]/g, "\\$&");
}


function timeAgo(ts) {
    const mins = Math.max(0, Math.floor((Date.now() - Number(ts || Date.now())) / 60000));
    if (mins < 1) return "Just Now";
    if (mins < 60) return `${mins}m Ago`;
    const hrs = Math.floor(mins / 60);
    return hrs < 24 ? `${hrs}h Ago` : `${Math.floor(hrs / 24)}d Ago`;
}

function formatDateTime(ts) {
    if (!ts) return "—";
    try {
        return new Intl.DateTimeFormat(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
        }).format(new Date(Number(ts)));
    } catch {
        return "—";
    }
}

export function createOrderTracker({ onOpenOrder, onModifyOrder, onHydrateOrder, getKioskMeta } = {}) {
    const wrap = document.getElementById("recent-orders-wrap");
    const catBar = document.getElementById("order-cat-bar");
    const listEl = document.getElementById("recent-orders-list");
    const refreshBtn = document.getElementById("refresh-orders-btn");
    const clearBtn = document.getElementById("clear-recent-btn");
    const subtitleEl = document.getElementById("saved-orders-subtitle");
    const navCountBadge = document.getElementById("nav-saved-count");

    let activeCategory = "all";
    let expandedKey = null;
    let refreshing = false;

    let activePdfDoc = null;
    let activePdfKey = null;
    let activePdfPage = 1;
    let activePdfTotal = 0;
    let activeRenderTask = null;
    let previewGen = 0;

    function destroyActivePdf() {
        previewGen++;
        if (activeRenderTask) {
            try { activeRenderTask.cancel(); } catch { }
            activeRenderTask = null;
        }
        if (activePdfDoc) {
            const doc = activePdfDoc;
            activePdfDoc = null;
            doc.destroy?.().catch?.(() => { });
        }
        activePdfKey = null;
        activePdfPage = 1;
        activePdfTotal = 0;
    }

    function updateBadge() {
        const list = getOrderHistory();
        const count = list.length;
        if (navCountBadge) {
            navCountBadge.textContent = String(count);
            navCountBadge.classList.toggle("is-zero", count === 0);
        }
        if (subtitleEl) {
            const activeCount = list.filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status)).length;
            const activeWord = activeCount === 1 ? "Active Order" : "Active Orders";
            subtitleEl.innerHTML =
                `<strong>${activeCount} ${activeWord}</strong>` +
                `<span class="meta-sep" aria-hidden="true"></span>` +
                `<span>${count} Saved on this Device</span>`;
        }
    }

    function resolveKioskText(order) {
        const meta = typeof getKioskMeta === "function" ? getKioskMeta(order.kiosk_id) : null;
        const name = meta?.name || order.kiosk_name || order.kiosk_id || "qopy Kiosk";
        const loc = cleanLabel(meta?.location_label || order.kiosk_location || "");
        return { name, loc };
    }

    function buildPagesSpec(order) {
        const printed = Number(order.pages || order.selected_page_count || 0);
        const source = Number(order.source_total_pages || printed);
        const pageWord = printed === 1 ? "Page" : "Pages";
        if (order.page_range_mode === "custom" && order.page_range_text) {
            const countLabel =
                printed > 0
                    ? ` (${printed}${source > printed ? ` of ${source}` : ""} ${pageWord})`
                    : "";
            return `Custom: ${order.page_range_text}${countLabel}`;
        }
        return printed > 0 ? `All Pages (${printed} ${pageWord})` : "All Pages";
    }

    function buildExpandedDetailsHtml(order, key) {
        const { name: kioskName, loc: kioskLoc } = resolveKioskText(order);
        const colorLabel = order.is_mixed_color ? "Mixed (B/W + Color)" : (COLOR_LABELS[order.color_mode] || "Black and White");
        const sizeLabel = SIZE_LABELS[order.paper_size] || "A4";
        const orientLabel = ORIENT_LABELS[order.orientation] || "Portrait";
        const copies = Number(order.copies || 1);
        const sheets = Number(order.sheets_needed || (Number(order.pages || 0) * copies));
        const pagesSpec = buildPagesSpec(order);
        const inkSpec =
            Number(order.pages) > 0
                ? `${order.light_pages || 0} Light / ${order.heavy_pages || 0} Heavy`
                : "Pending Quote";
        const payLabel =
            order.payment_method === "gcash"
                ? "GCash (Static QR)"
                : order.payment_method === "bank"
                    ? "Other Banks (Dynamic)"
                    : "Not Selected Yet";
        const amtLabel =
            Number(order.amount_due) > 0
                ? `₱${order.amount_str || Number(order.amount_due).toFixed(2)}`
                : "Pending";
        const sizeMeta = formatBytes(order.total_bytes, { emptyZero: true });
        const fileCount = order.filenames?.length || Number(order.file_count || 0);
        const modifiedAt = getOrderModifiedTime(order);
        const createdAt = Number(order.created_at || order.saved_at || modifiedAt);

        const modifiedFromHtml = order.modified_from
            ? `<div class="ord-origin-note">Modified from <strong>QPY-${escapeHtml(order.modified_from)}</strong></div>`
            : "";

        const filesHtml =
            order.filenames?.length > 0
                ? `<div class="ord-files-section">
                        <div class="ord-files-head">
                            <span class="ord-spec-k">DOCUMENTS (${fileCount}${sizeMeta ? ` · ${sizeMeta}` : ""})</span>
                        </div>
                        <div class="ord-files-list">${order.filenames
                    .map((n) => `<span class="file-badge" title="${escapeHtml(n)}">${escapeHtml(n)}</span>`)
                    .join("")}</div>
                   </div>`
                : "";

        const pinHtml =
            order.status === "paid" && order.pin
                ? `<div class="ord-pin-strip">
                        <div>
                            <span class="ord-spec-k">RELEASE PIN</span>
                            <strong class="ord-pin-val">${escapeHtml(order.pin)}</strong>
                        </div>
                        <button type="button" class="mini-copy-btn" data-ord-action="copy-pin" data-ord-key="${escapeHtml(key)}">Copy PIN</button>
                   </div>`
                : "";

        const errHtml = order.error_message
            ? `<div class="ord-error-note">${escapeHtml(order.error_message)}</div>`
            : "";

        const paperCls = `ord-preview-paper size-${escapeHtml(order.paper_size || "a4")} ${order.color_mode === "bw" ? "is-bw" : ""} ${order.orientation === "landscape" ? "is-landscape" : ""}`;
        const previewBlock = order.has_preview
            ? `<div class="ord-preview-box" data-ord-preview-box="${escapeHtml(key)}">
                    <div class="ord-preview-head">
                        <span class="ord-spec-k">PREVIOUS PRINT PREVIEW</span>
                        <span class="ord-preview-spec">${escapeHtml(sizeLabel.split(" ")[0])} · ${order.color_mode === "color" ? "Color" : "B/W"} · ${escapeHtml(orientLabel)}</span>
                    </div>
                    <div class="ord-preview-stage">
                        <div class="${paperCls}">
                            <canvas class="ord-preview-canvas" data-ord-canvas="${escapeHtml(key)}"></canvas>
                            <div class="ord-preview-loading is-visible" data-ord-loading="${escapeHtml(key)}">
                                <div class="spinner"></div>
                            </div>
                        </div>
                    </div>
                    <div class="ord-preview-nav" data-ord-nav="${escapeHtml(key)}" style="display:none;">
                        <button type="button" class="preview-nav-btn" data-ord-action="prev-page" data-ord-key="${escapeHtml(key)}" aria-label="Previous page">
                            ${icon("chevron-left", "icon-btn")}
                        </button>
                        <span class="ord-preview-page-label" data-ord-page-label="${escapeHtml(key)}">Page 1 of 1</span>
                        <button type="button" class="preview-nav-btn" data-ord-action="next-page" data-ord-key="${escapeHtml(key)}" aria-label="Next page">
                            ${icon("chevron-right", "icon-btn")}
                        </button>
                    </div>
               </div>`
            : order.preview_thumb
                ? `<div class="ord-preview-box">
                        <div class="ord-preview-head">
                            <span class="ord-spec-k">SAVED PREVIEW SNAPSHOT</span>
                        </div>
                        <div class="ord-preview-stage">
                            <div class="${paperCls}">
                                <img class="ord-preview-img" src="${order.preview_thumb}" alt="Saved print preview" />
                            </div>
                        </div>
                   </div>`
                : `<div class="ord-preview-empty">Full print preview is stored on the device that uploaded this order.</div>`;

        const cat = getOrderCategory(order.status);
        const openCta =
            cat === "to_pay"
                ? "Open and Pay"
                : cat === "to_print"
                    ? "Open Live Status"
                    : "Open Order";
        const modifyCta = cat === "to_pay" ? "Modify Order" : "Modify and Reorder";

        return `
            <div class="ord-details">
                ${modifiedFromHtml}
                ${pinHtml}
                ${errHtml}
                ${filesHtml}
                <div class="ord-spec-grid">
                    <div class="ord-spec">
                        <span class="ord-spec-k">KIOSK</span>
                        <span class="ord-spec-v">${escapeHtml(kioskName)}${kioskLoc ? `<small>${escapeHtml(kioskLoc)}</small>` : ""}</span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">TOTAL / PAYMENT</span>
                        <span class="ord-spec-v">${escapeHtml(amtLabel)}<small>${escapeHtml(payLabel)}</small></span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">COLOR AND INK</span>
                        <span class="ord-spec-v">${escapeHtml(colorLabel)}<small>${escapeHtml(inkSpec)}</small></span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">PAPER AND LAYOUT</span>
                        <span class="ord-spec-v">${escapeHtml(sizeLabel)}<small>${escapeHtml(orientLabel)}</small></span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">PAGES</span>
                        <span class="ord-spec-v">${escapeHtml(pagesSpec)}</span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">COPIES AND SHEETS</span>
                        <span class="ord-spec-v">${copies} ${copies === 1 ? "Copy" : "Copies"}<small>${sheets > 0 ? `${sheets} ${sheets === 1 ? "Sheet" : "Sheets"} Total` : "Calculating…"}</small></span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">CREATED</span>
                        <span class="ord-spec-v">${escapeHtml(formatDateTime(createdAt))}</span>
                    </div>
                    <div class="ord-spec">
                        <span class="ord-spec-k">LAST MODIFIED</span>
                        <span class="ord-spec-v">${escapeHtml(formatDateTime(modifiedAt))}<small>${timeAgo(modifiedAt)}</small></span>
                    </div>
                </div>
                ${previewBlock}
                <div class="ord-actions-grid">
                    <button type="button" class="ord-action-btn ord-primary-btn" data-ord-action="open" data-ord-key="${escapeHtml(key)}">${openCta}</button>
                    <button type="button" class="btn-secondary ord-action-btn ord-modify-btn" data-ord-action="modify" data-ord-key="${escapeHtml(key)}">${modifyCta}</button>
                    <button type="button" class="btn-ghost ord-action-btn ord-mini-btn" data-ord-action="copy-code" data-ord-key="${escapeHtml(key)}">Copy Code</button>
                    <button type="button" class="btn-ghost ord-action-btn ord-mini-btn ord-remove-btn" data-ord-action="remove" data-ord-key="${escapeHtml(key)}" aria-label="Remove from device">Remove</button>
                </div>
            </div>
        `;
    }

    async function renderExpandedPdfPage(key, pageNum) {
        if (!activePdfDoc || activePdfKey !== key) return;
        const esc = cssEsc(key);
        const canvas = listEl?.querySelector(`canvas[data-ord-canvas="${esc}"]`);
        const loading = listEl?.querySelector(`[data-ord-loading="${esc}"]`);
        const nav = listEl?.querySelector(`[data-ord-nav="${esc}"]`);
        const label = listEl?.querySelector(`[data-ord-page-label="${esc}"]`);
        if (!canvas) return;

        const clamped = Math.max(1, Math.min(activePdfTotal, pageNum));
        activePdfPage = clamped;
        const gen = ++previewGen;

        if (activeRenderTask) {
            try { activeRenderTask.cancel(); } catch { }
            await activeRenderTask.promise.catch(() => { });
            activeRenderTask = null;
        }
        if (gen !== previewGen) return;

        loading?.classList.add("is-visible");
        if (nav) nav.style.display = activePdfTotal > 1 ? "grid" : "none";
        if (label) label.textContent = `Page ${activePdfPage} of ${activePdfTotal}`;

        const prevBtn = nav?.querySelector(`[data-ord-action="prev-page"]`);
        const nextBtn = nav?.querySelector(`[data-ord-action="next-page"]`);
        if (prevBtn) prevBtn.disabled = activePdfPage <= 1;
        if (nextBtn) nextBtn.disabled = activePdfPage >= activePdfTotal;

        try {
            const page = await activePdfDoc.getPage(activePdfPage);
            if (gen !== previewGen) return;
            const baseVp = page.getViewport({ scale: 1 });
            const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
            const scale = Math.min(360 / baseVp.width, 460 / baseVp.height) * dpr;
            const vp = page.getViewport({ scale });

            canvas.width = Math.max(1, Math.floor(vp.width));
            canvas.height = Math.max(1, Math.floor(vp.height));
            const ctx = canvas.getContext("2d", { alpha: false });
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            const task = page.render({ canvasContext: ctx, viewport: vp });
            activeRenderTask = task;
            await task.promise;
            if (gen === previewGen) {
                activeRenderTask = null;
                loading?.classList.remove("is-visible");
            }
        } catch (err) {
            if (err?.name === "RenderingCancelledException" || gen !== previewGen) return;
            if (loading) {
                loading.classList.add("is-visible");
                loading.innerHTML = `<span class="preview-err-msg">Preview unavailable</span>`;
            }
        }
    }

    async function mountExpandedPreview(order, key) {
        if (!order?.has_preview) return;
        destroyActivePdf();
        const myGen = ++previewGen;
        const loading = listEl?.querySelector(`[data-ord-loading="${cssEsc(key)}"]`);

        try {
            const blob = await loadOrderPreviewBlob(key);
            if (myGen !== previewGen) return;
            if (!blob) {
                if (order.preview_thumb && loading?.parentElement) {
                    loading.parentElement.innerHTML = `<img class="ord-preview-img" src="${order.preview_thumb}" alt="Saved print preview" />`;
                } else if (loading) {
                    loading.innerHTML = `<span class="preview-err-msg">Preview expired on device</span>`;
                }
                return;
            }
            const doc = await openPdfBlob(blob);
            if (myGen !== previewGen) {
                doc.destroy?.().catch?.(() => { });
                return;
            }
            activePdfDoc = doc;
            activePdfKey = key;
            activePdfTotal = doc.numPages || 1;
            activePdfPage = 1;
            await renderExpandedPdfPage(key, 1);
        } catch {
            if (myGen !== previewGen) return;
            if (loading) {
                loading.innerHTML = `<span class="preview-err-msg">Could not render preview</span>`;
            }
        }
    }

    function render({ autoPickCategory = false, collapse = false } = {}) {
        const all = getOrderHistory();
        updateBadge();
        if (!wrap || !listEl) return;

        if (collapse) {
            expandedKey = null;
            destroyActivePdf();
        }

        // Always show the categorized order menu even when there are 0 orders
        wrap.style.display = "block";

        const buckets = { all: [...all], to_pay: [], to_print: [], completed: [] };
        all.forEach((order) => {
            buckets[getOrderCategory(order.status)].push(order);
        });

        // Sort every category by most recently modified first
        Object.keys(buckets).forEach((cat) => {
            buckets[cat].sort((a, b) => getOrderModifiedTime(b) - getOrderModifiedTime(a));
        });

        if (autoPickCategory && activeCategory !== "all" && all.length > 0 && buckets[activeCategory].length === 0) {
            activeCategory = "all";
        }

        if (refreshBtn && !refreshing) {
            const hasActive = all.some((o) => !TERMINAL_ORDER_STATUSES.has(o.status));
            refreshBtn.disabled = !hasActive;
        }
        if (clearBtn) {
            const completedCount = buckets.completed.length;
            clearBtn.disabled = completedCount === 0;
            clearBtn.title = completedCount
                ? `Clear ${completedCount} completed order(s)`
                : "No completed orders to clear";
        }

        if (catBar) {
            ORDER_CATEGORIES.forEach(({ key }) => {
                const btn = catBar.querySelector(`button[data-order-cat="${key}"]`);
                const badge = catBar.querySelector(`[data-cat-count="${key}"]`);
                const isAct = key === activeCategory;
                btn?.classList.toggle("active", isAct);
                btn?.setAttribute("aria-selected", String(isAct));
                if (badge) {
                    const n = buckets[key].length;
                    badge.textContent = String(n);
                    badge.style.display = "inline-flex";
                    badge.classList.toggle("is-zero", n === 0);
                }
            });
        }

        const visible = buckets[activeCategory] || [];
        if (!visible.length) {
            destroyActivePdf();
            expandedKey = null;

            const emptyTitles = {
                all: "No Saved Orders Yet",
                to_pay: "No Orders to Pay",
                to_print: "No Orders to Print",
                completed: "No Completed Orders",
            };
            const emptySubs =
                all.length === 0
                    ? {
                        all: "Orders you create or track on this device will appear here.",
                        to_pay: "You have no orders on this device yet. Uploaded orders waiting for payment will appear here.",
                        to_print: "You have no orders on this device yet. Paid orders with a 6-digit release PIN will appear here.",
                        completed: "You have no orders on this device yet. Finished, cancelled, expired, or failed orders will appear here.",
                    }
                    : {
                        all: "Orders you create or track on this device will appear here.",
                        to_pay: "Orders waiting for ink calculation or payment will appear here.",
                        to_print: "Paid orders ready to release or printing at the kiosk will appear here.",
                        completed: "Finished, cancelled, expired, or failed orders will appear here.",
                    };

            listEl.innerHTML = `
                <div class="ord-empty-state">
                    <div class="ord-empty-title">${emptyTitles[activeCategory]}</div>
                    <div class="ord-empty-sub">${emptySubs[activeCategory]}</div>
                </div>
            `;
            return;
        }

        const sep = `<span class="meta-sep" aria-hidden="true"></span>`;
        listEl.innerHTML = visible
            .map((order) => {
                const key = getOrderStorageKey(order);
                const isExpanded = expandedKey === key;
                const st = STATUS_META[order.status] || { label: order.status || "Order", tone: "muted" };
                const primaryFile = order.filenames?.length ? order.filenames[0] : "Print Job";
                const extra = order.filenames?.length > 1 ? ` (+${order.filenames.length - 1})` : "";
                const { name: kioskName } = resolveKioskText(order);
                const amtText =
                    Number(order.amount_due) > 0
                        ? `₱${order.amount_str || Number(order.amount_due).toFixed(2)}`
                        : "";
                const modifiedAt = getOrderModifiedTime(order);
                const thumbHtml = order.preview_thumb
                    ? `<div class="ord-mini-thumb ${order.color_mode === "bw" ? "is-bw" : ""} ${order.orientation === "landscape" ? "is-landscape" : ""}">
                            <img src="${order.preview_thumb}" alt="" loading="lazy" />
                       </div>`
                    : `<div class="ord-mini-thumb is-placeholder">${icon("file-text", "icon-sm")}</div>`;

                const summaryChips = [
                    order.paper_size ? order.paper_size.toUpperCase() : "A4",
                    order.is_mixed_color ? "Mixed" : (order.color_mode === "color" ? "Color" : "B/W"),
                    order.orientation === "landscape" ? "Landscape" : "Portrait",
                    `${order.copies || 1}×`,
                ].join(" · ");

                return `
                    <article class="ord-card ${isExpanded ? "is-expanded" : ""}" data-ord-card="${escapeHtml(key)}">
                        <button type="button" class="ord-card-head" data-ord-toggle="${escapeHtml(key)}" aria-expanded="${isExpanded}">
                            ${thumbHtml}
                            <div class="ord-card-main">
                                <div class="ord-card-top">
                                    <span class="recent-code">QPY-${escapeHtml(order.order_code)}</span>
                                    <span class="ord-status-pill tone-${st.tone}">${escapeHtml(st.label)}</span>
                                </div>
                                <div class="ord-card-file" title="${escapeHtml(primaryFile + extra)}">${escapeHtml(primaryFile + extra)}</div>
                                <div class="ord-card-sub">
                                    <span>${escapeHtml(kioskName)}</span>
                                    ${sep}
                                    <span>${escapeHtml(summaryChips)}</span>
                                    ${amtText ? `${sep}<strong class="ord-card-amt">${escapeHtml(amtText)}</strong>` : ""}
                                    ${sep}
                                    <span title="Last modified ${escapeHtml(formatDateTime(modifiedAt))}">Updated ${timeAgo(modifiedAt)}</span>
                                </div>
                            </div>
                            <span class="ord-chevron" aria-hidden="true">${icon("chevron-down", "icon-recent")}</span>
                        </button>
                        <div class="ord-collapse" ${isExpanded ? "" : 'aria-hidden="true"'}>
                            <div class="ord-collapse-inner" data-ord-body="${escapeHtml(key)}">
                                ${isExpanded ? buildExpandedDetailsHtml(order, key) : ""}
                            </div>
                        </div>
                    </article>
                `;
            })
            .join("");

        if (typeof onHydrateOrder === "function") {
            visible.forEach((order) => {
                if (
                    order.order_id &&
                    !TERMINAL_ORDER_STATUSES.has(order.status) &&
                    (!order.has_preview || !order.preview_thumb)
                ) {
                    onHydrateOrder(order);
                }
            });
        }

        if (expandedKey) {
            const expandedOrder = visible.find((o) => getOrderStorageKey(o) === expandedKey);
            if (expandedOrder) {
                mountExpandedPreview(expandedOrder, expandedKey);
            } else {
                destroyActivePdf();
            }
        }
    }

    async function refreshActiveOrders() {
        if (refreshing) return;
        const active = getOrderHistory().filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status));
        if (!active.length) return;

        refreshing = true;
        const refreshLabel = refreshBtn?.querySelector("span") || refreshBtn;
        if (refreshBtn) refreshBtn.disabled = true;
        if (refreshLabel) refreshLabel.textContent = "Syncing…";

        try {
            const batch = active.slice(0, 8);
            const hydratedTargets = [];
            await Promise.all(
                batch.map(async (order) => {
                    const endpoint = order.order_id
                        ? `/api/orders/${encodeURIComponent(order.order_id)}`
                        : `/api/orders/track/${encodeURIComponent(order.order_code)}`;
                    try {
                        const res = await fetch(endpoint);
                        if (res.status === 404) {
                            if (Date.now() - Number(order.created_at || 0) > 30 * 60 * 1000) {
                                upsertOrderHistory({
                                    order_id: order.order_id,
                                    order_code: order.order_code,
                                    status: "expired",
                                    error_message: "Order expired or no longer available on server.",
                                });
                            }
                            return;
                        }
                        if (!res.ok) return;
                        const data = await res.json();
                        const updated = upsertOrderHistory({
                            ...data,
                            order_id: data.order_id || order.order_id,
                            order_code: data.order_code || order.order_code,
                        });
                        if (
                            updated &&
                            updated.order_id &&
                            !TERMINAL_ORDER_STATUSES.has(updated.status) &&
                            (!updated.has_preview || !updated.preview_thumb)
                        ) {
                            hydratedTargets.push(updated);
                        }
                    } catch { }
                })
            );
            render();
            if (typeof onHydrateOrder === "function") {
                hydratedTargets.forEach((o) => onHydrateOrder(o));
            }
        } finally {
            refreshing = false;
            if (refreshLabel) refreshLabel.textContent = "Refresh";
            if (refreshBtn) {
                const stillActive = getOrderHistory().some((o) => !TERMINAL_ORDER_STATUSES.has(o.status));
                refreshBtn.disabled = !stillActive;
            }
        }
    }

    catBar?.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-order-cat]");
        if (!btn) return;
        const nextCat = btn.dataset.orderCat;
        if (nextCat === activeCategory) return;
        activeCategory = nextCat;
        expandedKey = null;
        destroyActivePdf();
        render();
    });

    listEl?.addEventListener("click", async (e) => {
        const actionBtn = e.target.closest("button[data-ord-action]");
        if (actionBtn) {
            e.stopPropagation();
            const action = actionBtn.dataset.ordAction;
            const key = actionBtn.dataset.ordKey;
            const order = getOrderHistory().find((o) => getOrderStorageKey(o) === key);

            if (action === "open" && order && typeof onOpenOrder === "function") {
                expandedKey = null;
                destroyActivePdf();
                onOpenOrder(order);
            } else if (action === "modify" && order && typeof onModifyOrder === "function") {
                actionBtn.disabled = true;
                const origLabel = actionBtn.textContent;
                actionBtn.textContent = "Loading…";
                try {
                    expandedKey = null;
                    destroyActivePdf();
                    await onModifyOrder(order);
                } finally {
                    actionBtn.disabled = false;
                    actionBtn.textContent = origLabel;
                }
            } else if (action === "prev-page") {
                renderExpandedPdfPage(key, activePdfPage - 1);
            } else if (action === "next-page") {
                renderExpandedPdfPage(key, activePdfPage + 1);
            } else if (action === "copy-pin" && order?.pin) {
                try {
                    await navigator.clipboard.writeText(String(order.pin));
                    actionBtn.textContent = "Copied";
                    setTimeout(() => { actionBtn.textContent = "Copy PIN"; }, 1600);
                } catch { }
            } else if (action === "copy-code" && order?.order_code) {
                try {
                    await navigator.clipboard.writeText(`QPY-${order.order_code}`);
                    actionBtn.textContent = "Copied";
                    setTimeout(() => { actionBtn.textContent = "Copy Code"; }, 1600);
                } catch { }
            } else if (action === "remove") {
                if (
                    order &&
                    !TERMINAL_ORDER_STATUSES.has(order.status) &&
                    !window.confirm(`Remove active order QPY-${order.order_code} from this device?`)
                ) {
                    return;
                }
                if (expandedKey === key) {
                    expandedKey = null;
                    destroyActivePdf();
                }
                await removeOrderHistory(key);
                render({ autoPickCategory: true });
            }
            return;
        }

        const toggleBtn = e.target.closest("button[data-ord-toggle]");
        if (toggleBtn) {
            const key = toggleBtn.dataset.ordToggle;
            const prevKey = expandedKey;
            const isClosing = prevKey === key;

            const collapseCard = (targetKey) => {
                if (!targetKey || !listEl) return;
                const esc = cssEsc(targetKey);
                const cardEl = listEl.querySelector(`article[data-ord-card="${esc}"]`);
                if (!cardEl) return;
                cardEl.classList.remove("is-expanded");
                cardEl.querySelector("button[data-ord-toggle]")?.setAttribute("aria-expanded", "false");
                cardEl.querySelector(".ord-collapse")?.setAttribute("aria-hidden", "true");
                setTimeout(() => {
                    if (expandedKey !== targetKey) {
                        const body = cardEl.querySelector(`[data-ord-body="${esc}"]`);
                        if (body) body.innerHTML = "";
                    }
                }, 340);
            };

            if (isClosing) {
                expandedKey = null;
                destroyActivePdf();
                collapseCard(key);
                return;
            }

            if (prevKey) {
                destroyActivePdf();
                collapseCard(prevKey);
            }

            expandedKey = key;
            const esc = cssEsc(key);
            const cardEl = listEl?.querySelector(`article[data-ord-card="${esc}"]`);
            const order = getOrderHistory().find((o) => getOrderStorageKey(o) === key);
            if (!cardEl || !order) {
                render();
                return;
            }

            const bodyEl = cardEl.querySelector(`[data-ord-body="${esc}"]`);
            if (bodyEl) {
                bodyEl.innerHTML = buildExpandedDetailsHtml(order, key);
            }
            cardEl.querySelector("button[data-ord-toggle]")?.setAttribute("aria-expanded", "true");
            cardEl.querySelector(".ord-collapse")?.setAttribute("aria-hidden", "false");

            void cardEl.offsetHeight;
            cardEl.classList.add("is-expanded");
            mountExpandedPreview(order, key);
        }
    });

    refreshBtn?.addEventListener("click", () => refreshActiveOrders());

    clearBtn?.addEventListener("click", async () => {
        const completedCount = getOrderHistory().filter((o) =>
            TERMINAL_ORDER_STATUSES.has(String(o.status || "").toLowerCase())
        ).length;
        if (!completedCount) return;

        const msg = `Clear ${completedCount} completed ${completedCount === 1 ? "order" : "orders"} and saved previews from this device? Active To Pay and To Print orders will be kept.`;
        if (!window.confirm(msg)) return;

        expandedKey = null;
        destroyActivePdf();
        await clearCompletedOrderHistory();
        render();
    });

    return {
        render,
        refreshActiveOrders,
        updateBadge,
        onHide() {
            expandedKey = null;
            destroyActivePdf();
        },
    };
}
