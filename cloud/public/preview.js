import { icon, RATES } from "./utils.js?v=6";

const PDFJS_VERSION = "6.5.438";
const PDFJS_PKG_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const PDFJS_BUILD_BASE = `${PDFJS_PKG_BASE}/legacy/build`;
const PDFJS_LIB_URL = `${PDFJS_BUILD_BASE}/pdf.min.mjs`;
const PDFJS_WORKER_URL = `${PDFJS_BUILD_BASE}/pdf.worker.min.mjs`;
const PDFJS_CMAP_URL = `${PDFJS_PKG_BASE}/cmaps/`;
const PDFJS_STD_FONT_URL = `${PDFJS_PKG_BASE}/standard_fonts/`;
const PDFJS_WASM_URL = `${PDFJS_PKG_BASE}/wasm/`;

const SIZE_LABELS = { a4: "A4", short: "Short", long: "Long" };
const COLOR_LABELS = { bw: "B/W", color: "Color" };
const ORIENTATION_LABELS = { portrait: "Portrait", landscape: "Landscape" };
const HEAVY_INK_THRESHOLD = 0.18;

let pdfjsPromise = null;
let workerBlobUrl = null;
let sampleCanvas = null;

function getSampleCanvas() {
    if (!sampleCanvas) {
        sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = 200;
        sampleCanvas.height = 280;
    }
    return sampleCanvas;
}

/**
 * Matches pricing.py estimate_page_ink_ratio():
 * - Resamples rendered page to 200x280
 * - B/W: grayscale luminance < 235
 * - Color: min(r,g,b) < 230 && ((max - min) > 20 || luma < 207)
 * - Heavy ink threshold: >= 18%
 */
function analyzeCanvasInk(srcCanvas, colorMode) {
    if (!srcCanvas || !srcCanvas.width || !srcCanvas.height) {
        return { ratio: 0, percent: 0, tier: "light" };
    }
    const sc = getSampleCanvas();
    const ctx = sc.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sc.width, sc.height);
    ctx.drawImage(srcCanvas, 0, 0, sc.width, sc.height);

    const { data } = ctx.getImageData(0, 0, sc.width, sc.height);
    const total = sc.width * sc.height;
    let inkPixels = 0;

    if (colorMode === "bw") {
        for (let i = 0; i < data.length; i += 4) {
            const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            if (gray < 235) inkPixels++;
        }
    } else {
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
            if (mn >= 230) continue;
            const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
            if (mx - mn > 20) {
                inkPixels++;
                continue;
            }
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            if (luma < 207) inkPixels++;
        }
    }

    const ratio = total ? inkPixels / total : 0;
    const percent = Math.round(ratio * 1000) / 10;
    const tier = ratio >= HEAVY_INK_THRESHOLD ? "heavy" : "light";
    return { ratio, percent, tier };
}

async function loadPdfJs() {
    if (!pdfjsPromise) {
        pdfjsPromise = (async () => {
            const mod = await import(PDFJS_LIB_URL);
            try {
                if (!workerBlobUrl) {
                    const res = await fetch(PDFJS_WORKER_URL);
                    if (res.ok) {
                        const code = await res.text();
                        workerBlobUrl = URL.createObjectURL(
                            new Blob([code], { type: "text/javascript" })
                        );
                    }
                }
                mod.GlobalWorkerOptions.workerSrc = workerBlobUrl || PDFJS_WORKER_URL;
            } catch {
                mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
            }
            return mod;
        })().catch((err) => {
            pdfjsPromise = null;
            throw err;
        });
    }
    return pdfjsPromise;
}

export async function openPdfBlob(blob, { useWasm = true } = {}) {
    const pdfjs = await loadPdfJs();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const open = (wasm) =>
        pdfjs.getDocument({
            data: bytes,
            cMapUrl: PDFJS_CMAP_URL,
            cMapPacked: true,
            standardFontDataUrl: PDFJS_STD_FONT_URL,
            wasmUrl: PDFJS_WASM_URL,
            useWasm: wasm,
            isOffscreenCanvasSupported: false,
        }).promise;

    try {
        return await open(useWasm);
    } catch (err) {
        if (!useWasm) throw err;
        return await open(false);
    }
}

export async function renderPdfThumbDataUrl(blob) {
    let doc = null;
    try {
        doc = await openPdfBlob(blob);
        const page = await doc.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const maxW = 160;
        const maxH = 220;
        const scale = Math.min(maxW / baseVp.width, maxH / baseVp.height, 1.5);
        const vp = page.getViewport({ scale });

        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.floor(vp.width));
        c.height = Math.max(1, Math.floor(vp.height));
        const ctx = c.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        return c.toDataURL("image/jpeg", 0.72);
    } catch {
        return "";
    } finally {
        doc?.destroy?.().catch?.(() => { });
    }
}

export function formatCompactRange(pages) {
    const sorted = Array.from(new Set(pages))
        .filter((n) => Number.isInteger(n) && n >= 1)
        .sort((a, b) => a - b);
    if (!sorted.length) return "";

    const parts = [];
    let start = sorted[0];
    let prev = sorted[0];

    for (let i = 1; i < sorted.length; i++) {
        const cur = sorted[i];
        if (cur === prev + 1) {
            prev = cur;
        } else {
            parts.push(start === prev ? `${start}` : `${start}-${prev}`);
            start = cur;
            prev = cur;
        }
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    return parts.join(", ");
}

export function createPrintPreview({
    onTogglePage,
    onOnlyCurrentPage,
    onSelectAllPages,
    onPageChange,
} = {}) {
    const workspace = document.getElementById("pay-workspace");
    const card = document.getElementById("preview-card");
    const specEl = document.getElementById("preview-spec");
    const inkToggleBtn = document.getElementById("preview-ink-toggle");
    const togglePageBtn = document.getElementById("preview-toggle-page");
    const paperEl = document.getElementById("preview-paper");
    const canvas = document.getElementById("preview-canvas");
    const loadingEl = document.getElementById("preview-loading");
    const excludedRibbon = document.getElementById("preview-excluded-ribbon");
    const inkPanelEl = document.getElementById("preview-ink-panel");
    const inkTierPill = document.getElementById("preview-ink-tier");
    const inkPctEl = document.getElementById("preview-ink-pct");
    const inkRateEl = document.getElementById("preview-ink-rate");
    const inkFillEl = document.getElementById("preview-ink-fill");
    const prevBtn = document.getElementById("preview-prev");
    const nextBtn = document.getElementById("preview-next");
    const pageLabelEl = document.getElementById("preview-page-label");
    const fileLabelEl = document.getElementById("preview-file-label");
    const thumbsSummaryEl = document.getElementById("preview-thumbs-summary");
    const onlyCurrentBtn = document.getElementById("preview-only-current");
    const selectAllBtn = document.getElementById("preview-select-all");
    const thumbsEl = document.getElementById("preview-thumbs");

    if (!card || !canvas || !thumbsEl) {
        return { update() { }, setPage() { }, jumpTo() { }, destroy() { } };
    }

    const docCache = new Map();
    const inkCache = new Map();
    let inkViewOpen = false;
    let state = {
        visible: false,
        file: null,
        fileIdx: 0,
        fileCount: 1,
        totalPages: 0,
        paperSize: "a4",
        isWalkIn: false,
        pageSpecs: [],
    };

    let currentPage = 1;
    let lastDeckSig = "";
    let lastRenderedOrientation = "portrait";
    let mainRenderTask = null;
    let mainRenderGen = 0;
    let mainRenderBusy = false;
    let thumbObserver = null;
    const thumbQueue = [];
    const thumbQueued = new Set();
    let thumbBusy = false;
    let deckVersion = 0;

    function buildDeckSig(file, totalPages) {
        if (!file) return "";
        return `${file.name}:${file.size}:${file.lastModified}:${totalPages}`;
    }

    function inkCacheKey(file, pageNum, colorMode) {
        if (!file) return "";
        return `${file.name}:${file.size}:${file.lastModified}:${pageNum}:${colorMode}`;
    }

    function reconcileDocCache(activeFiles) {
        const keep = new Set((activeFiles || []).filter(Boolean));
        for (const [file, promise] of docCache.entries()) {
            if (!keep.has(file)) {
                docCache.delete(file);
                promise.then((doc) => doc?.destroy?.()).catch(() => { });
            }
        }
    }

    async function openPdfDoc(file, { useWasm = true } = {}) {
        const pdfjs = await loadPdfJs();
        const bytes = new Uint8Array(await file.arrayBuffer());
        return await pdfjs.getDocument({
            data: bytes,
            cMapUrl: PDFJS_CMAP_URL,
            cMapPacked: true,
            standardFontDataUrl: PDFJS_STD_FONT_URL,
            wasmUrl: PDFJS_WASM_URL,
            useWasm,
            isOffscreenCanvasSupported: false,
        }).promise;
    }

    async function getPdfDoc(file, { forceFallback = false } = {}) {
        if (forceFallback) {
            const old = docCache.get(file);
            docCache.delete(file);
            if (old) old.then((doc) => doc?.destroy?.()).catch(() => { });
        }
        if (!docCache.has(file)) {
            const p = openPdfDoc(file, { useWasm: !forceFallback }).catch(async (err) => {
                if (forceFallback) {
                    docCache.delete(file);
                    throw err;
                }
                try {
                    return await openPdfDoc(file, { useWasm: false });
                } catch (err2) {
                    docCache.delete(file);
                    throw err2;
                }
            });
            docCache.set(file, p);
        }
        return docCache.get(file);
    }

    function getSpec(pageNum) {
        const fallback = {
            localPage: pageNum,
            included: true,
            colorMode: "bw",
            orientation: "portrait",
            copies: 1,
            hasOverride: false,
        };
        return state.pageSpecs[pageNum - 1] || fallback;
    }

    function renderInkInfo() {
        if (!inkPanelEl) return;
        inkToggleBtn?.classList.toggle("is-active", inkViewOpen);
        inkToggleBtn?.setAttribute("aria-pressed", String(inkViewOpen));

        if (!inkViewOpen || !state.file || state.totalPages < 1) {
            inkPanelEl.style.display = "none";
            return;
        }

        inkPanelEl.style.display = "flex";
        const curSpec = getSpec(currentPage);
        const mode = state.isWalkIn ? "bw" : curSpec.colorMode;
        const size = state.paperSize || "a4";
        const key = inkCacheKey(state.file, currentPage, mode);

        let result = inkCache.get(key);
        if (!result && !mainRenderBusy && canvas.width > 0 && canvas.height > 0) {
            result = analyzeCanvasInk(canvas, mode);
            inkCache.set(key, result);
        }

        if (!result) {
            if (inkTierPill) {
                inkTierPill.className = "preview-ink-pill";
                inkTierPill.textContent = "Analyzing…";
            }
            if (inkPctEl) inkPctEl.textContent = "";
            if (inkRateEl) inkRateEl.textContent = "";
            if (inkFillEl) {
                inkFillEl.style.width = "0%";
                inkFillEl.classList.remove("is-heavy");
            }
            return;
        }

        const isHeavy = result.tier === "heavy";
        const unitRate = RATES[mode]?.[result.tier]?.[size] ?? RATES.bw.light.a4;

        if (inkTierPill) {
            inkTierPill.className = `preview-ink-pill ${isHeavy ? "is-heavy" : "is-light"}`;
            inkTierPill.textContent = isHeavy ? "Heavy Ink" : "Light Ink";
        }
        if (inkPctEl) {
            inkPctEl.textContent = `${result.percent.toFixed(1)}% coverage`;
        }
        if (inkRateEl) {
            inkRateEl.textContent = state.isWalkIn
                ? `${isHeavy ? "18% or higher" : "Under 18%"}`
                : `₱${unitRate} / page`;
        }
        if (inkFillEl) {
            const visualPct = Math.min(100, Math.max(2, (result.percent / 40) * 100));
            inkFillEl.style.width = `${visualPct.toFixed(1)}%`;
            inkFillEl.classList.toggle("is-heavy", isHeavy);
        }
    }

    function updateHeaderAndStatus() {
        const curSpec = getSpec(currentPage);
        const sizeLabel = SIZE_LABELS[state.paperSize] || "A4";
        const colorLabel = COLOR_LABELS[curSpec.colorMode] || "B/W";
        const orientLabel = ORIENTATION_LABELS[curSpec.orientation] || "Portrait";
        const isBw = curSpec.colorMode === "bw";
        const isLandscape = curSpec.orientation === "landscape";
        const sep = `<span class="meta-sep" aria-hidden="true"></span>`;
        const checkSvg = icon("check", "icon-inline-check");

        if (specEl) {
            const copiesBit = !state.isWalkIn ? `${sep}<span>${curSpec.copies}×</span>` : "";
            const colorBit = !state.isWalkIn ? `${sep}<span>${colorLabel}</span>` : "";
            const customBit = curSpec.hasOverride ? `${sep}<span class="spec-custom-tag">Custom</span>` : "";
            specEl.innerHTML = `<span>${sizeLabel}</span>${colorBit}${sep}<span>${orientLabel}</span>${copiesBit}${customBit}`;
        }

        if (paperEl) {
            paperEl.classList.remove("size-a4", "size-short", "size-long");
            paperEl.classList.add(`size-${state.paperSize || "a4"}`);
            paperEl.classList.toggle("is-bw", !state.isWalkIn && isBw);
            paperEl.classList.toggle("is-landscape", isLandscape);
            paperEl.classList.toggle("is-excluded", !curSpec.included);
        }
        if (excludedRibbon) excludedRibbon.style.display = curSpec.included ? "none" : "flex";

        if (togglePageBtn) {
            togglePageBtn.classList.toggle("is-included", curSpec.included);
            togglePageBtn.classList.toggle("is-excluded", !curSpec.included);
            togglePageBtn.textContent = curSpec.included ? "Included" : "Excluded";
            togglePageBtn.setAttribute("aria-pressed", String(curSpec.included));
        }

        if (prevBtn) prevBtn.disabled = currentPage <= 1;
        if (nextBtn) nextBtn.disabled = currentPage >= state.totalPages;

        const includedCount = state.pageSpecs.filter((s) => s.included).length;

        if (pageLabelEl) {
            const pdfPrefix = state.fileCount > 1 ? `<span>PDF ${state.fileIdx + 1} of ${state.fileCount}</span>${sep}` : "";
            pageLabelEl.innerHTML = `${pdfPrefix}<span>Page ${currentPage} of ${state.totalPages}</span>`;
        }

        if (fileLabelEl) {
            fileLabelEl.textContent = state.file ? state.file.name : "";
            fileLabelEl.title = state.file ? state.file.name : "";
        }

        if (thumbsSummaryEl) {
            thumbsSummaryEl.innerHTML =
                `<span>${includedCount} of ${state.totalPages} selected</span>${sep}` +
                `<span class="inline-icon-hint"><span>tap</span>${checkSvg}<span>to toggle</span></span>`;
        }
        if (selectAllBtn) {
            selectAllBtn.style.display = includedCount < state.totalPages ? "inline-block" : "none";
        }
        if (onlyCurrentBtn) {
            onlyCurrentBtn.style.display =
                state.totalPages > 1 && !(includedCount === 1 && curSpec.included)
                    ? "inline-block"
                    : "none";
        }

        thumbsEl.querySelectorAll(".preview-thumb").forEach((el) => {
            const p = Number(el.dataset.page);
            const sp = getSpec(p);
            const active = p === currentPage;
            el.classList.toggle("is-active", active);
            el.classList.toggle("is-excluded", !sp.included);
            el.classList.toggle("is-bw", !state.isWalkIn && sp.colorMode === "bw");
            el.classList.toggle("is-landscape", sp.orientation === "landscape");
            el.classList.toggle("has-override", Boolean(sp.hasOverride));

            const checkBtn = el.querySelector(".thumb-check");
            if (checkBtn) {
                checkBtn.classList.toggle("is-checked", sp.included);
                checkBtn.setAttribute("aria-pressed", String(sp.included));
                checkBtn.setAttribute(
                    "aria-label",
                    sp.included ? `Exclude page ${p}` : `Include page ${p}`
                );
            }
            const dotEl = el.querySelector(".thumb-custom-dot");
            if (dotEl) dotEl.style.display = sp.hasOverride ? "block" : "none";
        });

        renderInkInfo();
    }

    async function drawPageToCanvas(doc, localPage, targetCanvas, maxW, maxH, maxDpr, trackMain = false) {
        const page = await doc.getPage(localPage);
        const baseVp = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
        const scale = Math.min(maxW / baseVp.width, maxH / baseVp.height) * dpr;
        const viewport = page.getViewport({ scale });

        targetCanvas.width = Math.max(1, Math.floor(viewport.width));
        targetCanvas.height = Math.max(1, Math.floor(viewport.height));

        const ctx = targetCanvas.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetCanvas.width, targetCanvas.height);

        const task = page.render({ canvasContext: ctx, viewport });
        if (trackMain) mainRenderTask = task;
        await task.promise;
    }

    async function renderMainPage(pageNum) {
        if (!state.file || pageNum < 1 || pageNum > state.totalPages) return;

        const gen = ++mainRenderGen;
        mainRenderBusy = true;

        if (mainRenderTask) {
            const prev = mainRenderTask;
            mainRenderTask = null;
            try { prev.cancel(); } catch { }
            await prev.promise.catch(() => { });
        }
        if (gen !== mainRenderGen) return;

        if (loadingEl) {
            loadingEl.classList.add("is-visible");
            loadingEl.innerHTML = `<div class="spinner"></div>`;
        }
        if (inkViewOpen) renderInkInfo();

        const curSpec = getSpec(pageNum);
        const isLandscape = curSpec.orientation === "landscape";
        lastRenderedOrientation = curSpec.orientation;
        const targetW = isLandscape ? 540 : 420;
        const targetH = isLandscape ? 420 : 560;

        try {
            let doc = await getPdfDoc(state.file);
            if (gen !== mainRenderGen) return;
            try {
                await drawPageToCanvas(doc, pageNum, canvas, targetW, targetH, 1.75, true);
            } catch (firstErr) {
                if (firstErr?.name === "RenderingCancelledException" || gen !== mainRenderGen) return;
                doc = await getPdfDoc(state.file, { forceFallback: true });
                if (gen !== mainRenderGen) return;
                await drawPageToCanvas(doc, pageNum, canvas, targetW, targetH, 1.5, true);
            }

            if (gen === mainRenderGen) {
                mainRenderTask = null;
                loadingEl?.classList.remove("is-visible");
                // Compute ink tier right after page finishes rendering
                const mode = state.isWalkIn ? "bw" : getSpec(pageNum).colorMode;
                const key = inkCacheKey(state.file, pageNum, mode);
                if (!inkCache.has(key)) {
                    inkCache.set(key, analyzeCanvasInk(canvas, mode));
                }
            }
        } catch (err) {
            if (err?.name === "RenderingCancelledException" || gen !== mainRenderGen) return;
            if (loadingEl) {
                loadingEl.classList.add("is-visible");
                loadingEl.innerHTML = `<span class="preview-err-msg">Preview unavailable for this page</span>`;
            }
        } finally {
            if (gen === mainRenderGen) {
                mainRenderBusy = false;
                if (inkViewOpen) renderInkInfo();
                if (thumbQueue.length > 0) drainThumbQueue(deckVersion);
            }
        }
    }

    async function drainThumbQueue(ver) {
        if (thumbBusy || mainRenderBusy || !state.file) return;
        thumbBusy = true;
        try {
            while (thumbQueue.length > 0 && ver === deckVersion && !mainRenderBusy) {
                const pageNum = thumbQueue.shift();
                const thumbEl = thumbsEl.querySelector(`.preview-thumb[data-page="${pageNum}"]`);
                if (!thumbEl || thumbEl.dataset.rendered === "1") continue;

                const tCanvas = thumbEl.querySelector("canvas");
                if (!tCanvas) continue;

                try {
                    const doc = await getPdfDoc(state.file);
                    if (ver !== deckVersion) break;
                    await drawPageToCanvas(doc, pageNum, tCanvas, 108, 124, 1.25, false);
                    if (ver === deckVersion) {
                        thumbEl.dataset.rendered = "1";
                        thumbEl.classList.add("is-loaded");
                    }
                } catch { }
            }
        } finally {
            thumbBusy = false;
            if (thumbQueue.length > 0 && ver === deckVersion && !mainRenderBusy) {
                drainThumbQueue(ver);
            }
        }
    }

    function queueThumb(pageNum) {
        if (thumbQueued.has(pageNum)) return;
        thumbQueued.add(pageNum);
        thumbQueue.push(pageNum);
        drainThumbQueue(deckVersion);
    }

    function rebuildThumbs() {
        deckVersion++;
        thumbQueue.length = 0;
        thumbQueued.clear();
        if (thumbObserver) {
            thumbObserver.disconnect();
            thumbObserver = null;
        }

        const checkIcon = icon("check", "icon-thumb-check");
        const items = [];
        for (let p = 1; p <= state.totalPages; p++) {
            const sp = getSpec(p);
            const active = p === currentPage;
            items.push(`
                <div class="preview-thumb ${active ? "is-active" : ""} ${sp.included ? "" : "is-excluded"} ${!state.isWalkIn && sp.colorMode === "bw" ? "is-bw" : ""} ${sp.orientation === "landscape" ? "is-landscape" : ""} ${sp.hasOverride ? "has-override" : ""}"
                     data-page="${p}" role="listitem" tabindex="0">
                    <button type="button" class="thumb-check ${sp.included ? "is-checked" : ""}"
                            data-toggle-page="${p}"
                            aria-pressed="${sp.included}"
                            aria-label="${sp.included ? `Exclude page ${p}` : `Include page ${p}`}">
                        ${checkIcon}
                    </button>
                    <span class="thumb-custom-dot" title="Custom page settings" style="display:${sp.hasOverride ? "block" : "none"};"></span>
                    <div class="thumb-paper">
                        <canvas class="thumb-canvas"></canvas>
                    </div>
                    <span class="thumb-num">${p}</span>
                </div>
            `);
        }
        thumbsEl.innerHTML = items.join("");

        const nodes = thumbsEl.querySelectorAll(".preview-thumb");
        if ("IntersectionObserver" in window) {
            thumbObserver = new IntersectionObserver(
                (entries) => {
                    for (const entry of entries) {
                        if (!entry.isIntersecting) continue;
                        const p = Number(entry.target.dataset.page);
                        thumbObserver?.unobserve(entry.target);
                        queueThumb(p);
                    }
                },
                { root: thumbsEl, rootMargin: "0px 240px" }
            );
            nodes.forEach((n) => thumbObserver.observe(n));
        } else {
            const cap = Math.min(state.totalPages, 24);
            for (let p = 1; p <= cap; p++) queueThumb(p);
        }
    }

    function goToPage(pageNum, { scrollThumb = true, notify = true } = {}) {
        if (state.totalPages < 1) return;
        const clamped = Math.max(1, Math.min(state.totalPages, pageNum));
        const changed = clamped !== currentPage;
        currentPage = clamped;
        updateHeaderAndStatus();
        if (changed || !canvas.width) {
            renderMainPage(currentPage);
        }
        if (scrollThumb) {
            const thumb = thumbsEl.querySelector(`.preview-thumb[data-page="${currentPage}"]`);
            thumb?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        }
        if (notify && typeof onPageChange === "function") {
            onPageChange(currentPage);
        }
    }

    inkToggleBtn?.addEventListener("click", () => {
        inkViewOpen = !inkViewOpen;
        renderInkInfo();
    });
    prevBtn?.addEventListener("click", () => goToPage(currentPage - 1));
    nextBtn?.addEventListener("click", () => goToPage(currentPage + 1));
    togglePageBtn?.addEventListener("click", () => onTogglePage?.(currentPage));
    onlyCurrentBtn?.addEventListener("click", () => onOnlyCurrentPage?.(currentPage));
    selectAllBtn?.addEventListener("click", () => onSelectAllPages?.());

    thumbsEl.addEventListener("click", (e) => {
        const toggleBtn = e.target.closest("button[data-toggle-page]");
        if (toggleBtn) {
            e.stopPropagation();
            onTogglePage?.(Number(toggleBtn.dataset.togglePage));
            return;
        }
        const thumb = e.target.closest(".preview-thumb[data-page]");
        if (thumb) {
            goToPage(Number(thumb.dataset.page), { scrollThumb: false });
        }
    });

    thumbsEl.addEventListener("keydown", (e) => {
        const thumb = e.target.closest(".preview-thumb[data-page]");
        if (!thumb) return;
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            goToPage(Number(thumb.dataset.page), { scrollThumb: false });
        }
    });

    card.addEventListener("keydown", (e) => {
        if (!state.visible || e.target.tagName === "INPUT") return;
        if (e.key === "ArrowLeft") {
            e.preventDefault();
            goToPage(currentPage - 1);
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            goToPage(currentPage + 1);
        }
    });

    return {
        update(next) {
            const prevVisible = state.visible;
            state = { ...state, ...next };
            reconcileDocCache(next.allFiles || (state.file ? [state.file] : []));

            const shouldShow = Boolean(state.visible && state.file && state.totalPages > 0);
            card.style.display = shouldShow ? "block" : "none";
            workspace?.classList.toggle("has-preview", shouldShow);

            if (!shouldShow) {
                lastDeckSig = "";
                if (mainRenderTask) {
                    try { mainRenderTask.cancel(); } catch { }
                    mainRenderTask = null;
                }
                return;
            }

            if (Number.isInteger(next.activePage) && next.activePage >= 1 && next.activePage <= state.totalPages) {
                currentPage = next.activePage;
            } else {
                if (currentPage > state.totalPages) currentPage = state.totalPages;
                if (currentPage < 1) currentPage = 1;
            }

            const sig = buildDeckSig(state.file, state.totalPages);
            const deckChanged = sig !== lastDeckSig || !prevVisible;
            const curSpec = getSpec(currentPage);
            const orientationChanged = curSpec.orientation !== lastRenderedOrientation;

            if (deckChanged) {
                lastDeckSig = sig;
                rebuildThumbs();
                updateHeaderAndStatus();
                renderMainPage(currentPage);
            } else {
                updateHeaderAndStatus();
                if (orientationChanged || next.forceRender) {
                    renderMainPage(currentPage);
                }
            }
        },
        setPage(pageNum, { scrollThumb = true } = {}) {
            goToPage(pageNum, { scrollThumb, notify: false });
        },
        jumpTo() {
            card.scrollIntoView({ behavior: "smooth", block: "start" });
        },
        destroy() {
            if (thumbObserver) thumbObserver.disconnect();
            reconcileDocCache([]);
        },
    };
}
