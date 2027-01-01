import { RATES, getSavedKioskId, saveKioskId } from "./utils.js?v=6";
import {
    runHeroEntrance,
    initScrollReveals,
    initWorkflowRail,
    moveTabIndicator,
    pulseNumber,
    initSpotlights,
} from "./motion.js?v=13";
import { initScrollStage } from "./scroll-stage.js?v=22";
import {
    createKioskLocator,
    loadLeaflet,
    OSM_TILE_URL,
    OSM_TILE_ATTRIBUTION,
    hasCoords,
} from "./kiosk-map.js?v=13";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(window.location.search);

const heroKioskMapEl = $("hero-kiosk-map");
const heroKioskPill = $("hero-kiosk-pill");
const heroKioskState = $("hero-kiosk-state");
const heroKioskName = $("hero-kiosk-name");
const heroChangeKioskBtn = $("hero-change-kiosk-btn");
const seeAllKiosksBtn = $("see-all-kiosks-btn");

const estColorIndicator = $("est-color-indicator");
const estColorBtns = Array.from(document.querySelectorAll("[data-est-color]"));
const estSizeBtns = Array.from(document.querySelectorAll("[data-est-size]"));
const estPagesInput = $("est-pages-input");
const estPagesDec = $("est-pages-dec");
const estPagesInc = $("est-pages-inc");
const estPriceRange = $("est-price-range");
const estPriceBreakdown = $("est-price-breakdown");
const heroCommitBtn = $("hero-commit-btn");
const flowSteps = Array.from(document.querySelectorAll("[data-flow-step]"));


let kioskId = params.get("kiosk") || getSavedKioskId() || "kiosk-01";
let estState = { color: "bw", size: "a4", pages: 10 };
let heroMap = null;
let heroMarker = null;

function syncPayLinks() {
    document.querySelectorAll("[data-pay-link]").forEach((a) => {
        const u = new URL("/pay.html", window.location.origin);
        u.searchParams.set("kiosk", kioskId);
        if (a.dataset.payTab) u.searchParams.set("tab", a.dataset.payTab);
        if (a.dataset.payColor) u.searchParams.set("color", a.dataset.payColor);
        if (a.dataset.paySize) u.searchParams.set("size", a.dataset.paySize);
        a.setAttribute("href", u.pathname + u.search);
    });

    if (heroCommitBtn) {
        const u = new URL("/pay.html", window.location.origin);
        u.searchParams.set("kiosk", kioskId);
        u.searchParams.set("color", estState.color);
        u.searchParams.set("size", estState.size);
        heroCommitBtn.setAttribute("href", u.pathname + u.search);
    }

    const kioskSwitchHref = `/kiosks.html?kiosk=${encodeURIComponent(kioskId)}&return=${encodeURIComponent("/")}`;
    heroChangeKioskBtn?.setAttribute("href", kioskSwitchHref);
    seeAllKiosksBtn?.setAttribute("href", kioskSwitchHref);
}

async function renderHeroMiniMap(meta) {
    if (!heroKioskMapEl) return;
    const pos = hasCoords(meta)
        ? [Number(meta.lat), Number(meta.lng)]
        : [14.5905, 120.9781];

    try {
        const L = await loadLeaflet();
        if (!heroMap) {
            heroMap = L.map(heroKioskMapEl, {
                center: pos,
                zoom: 16,
                zoomControl: false,
                dragging: false,
                scrollWheelZoom: false,
                doubleClickZoom: false,
                boxZoom: false,
                keyboard: false,
                touchZoom: false,
                tap: false,
            });
            L.tileLayer(OSM_TILE_URL, {
                maxZoom: 19,
                attribution: OSM_TILE_ATTRIBUTION,
            }).addTo(heroMap);
        } else {
            heroMap.setView(pos, 16, { animate: true });
        }

        if (heroMarker) heroMarker.remove();
        const beaconIcon = L.divIcon({
            className: "qopy-leaflet-icon",
            html: `<div class="hero-map-beacon-marker"><span class="beacon-ring"></span><span class="beacon-core"></span></div>`,
            iconSize: [0, 0],
            iconAnchor: [0, 0],
        });
        heroMarker = L.marker(pos, { icon: beaconIcon, interactive: false }).addTo(heroMap);
        requestAnimationFrame(() => heroMap?.invalidateSize());
        if ("ResizeObserver" in window && !heroKioskMapEl.dataset.roBound) {
            heroKioskMapEl.dataset.roBound = "1";
            let raf = 0;
            new ResizeObserver(() => {
                if (raf) return;
                raf = requestAnimationFrame(() => {
                    raf = 0;
                    heroMap?.invalidateSize();
                });
            }).observe(heroKioskMapEl);
        }
    } catch { }
}

function clampPages(val) {
    const n = parseInt(val, 10);
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(500, n);
}

function updateEstimator(animate = true) {
    const light = RATES[estState.color].light[estState.size];
    const heavy = RATES[estState.color].heavy[estState.size];
    const minTotal = light * estState.pages;
    const maxTotal = heavy * estState.pages;

    if (estPagesInput && Number(estPagesInput.value) !== estState.pages) {
        estPagesInput.value = String(estState.pages);
    }
    if (estPagesDec) estPagesDec.disabled = estState.pages <= 1;
    if (estPagesInc) estPagesInc.disabled = estState.pages >= 500;

    if (estPriceRange) {
        estPriceRange.textContent = `₱${minTotal} – ₱${maxTotal}`;
        if (animate) pulseNumber(estPriceRange);
    }
    if (estPriceBreakdown) {
        estPriceBreakdown.innerHTML =
            `<span>₱${light} light ink</span>` +
            `<span class="meta-sep" aria-hidden="true"></span>` +
            `<span>₱${heavy} heavy ink per page</span>`;
    }
    syncPayLinks();
}

function syncEstimatorIndicator(instant = true) {
    const current = estColorBtns.find((b) => b.classList.contains("active"));
    moveTabIndicator(estColorIndicator, current, instant);
}

function initEstimator() {
    estColorBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
            estState.color = btn.dataset.estColor;
            estColorBtns.forEach((b) => {
                const active = b === btn;
                b.classList.toggle("active", active);
                b.setAttribute("aria-checked", String(active));
            });
            moveTabIndicator(estColorIndicator, btn, false);
            updateEstimator(true);
        });
    });

    estSizeBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
            estState.size = btn.dataset.estSize;
            estSizeBtns.forEach((b) => b.classList.toggle("active", b === btn));
            updateEstimator(true);
        });
    });

    estPagesDec?.addEventListener("click", () => {
        estState.pages = clampPages(estState.pages - 1);
        updateEstimator(true);
    });

    estPagesInc?.addEventListener("click", () => {
        estState.pages = clampPages(estState.pages + 1);
        updateEstimator(true);
    });

    estPagesInput?.addEventListener("input", () => {
        const raw = estPagesInput.value.trim();
        if (!raw) return;
        estState.pages = clampPages(raw);
        updateEstimator(false);
    });

    estPagesInput?.addEventListener("blur", () => {
        estState.pages = clampPages(estPagesInput.value);
        estPagesInput.value = String(estState.pages);
        updateEstimator(true);
    });

    syncEstimatorIndicator(true);
    document.fonts?.ready.then(() => syncEstimatorIndicator(true));
    updateEstimator(false);

    if (flowSteps.length && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        let step = 0;
        let heroVisible = true;
        const heroEl = $("top");
        if (heroEl && "IntersectionObserver" in window) {
            new IntersectionObserver(
                (entries) => { heroVisible = entries[0]?.isIntersecting ?? true; },
                { threshold: 0.05 }
            ).observe(heroEl);
        }
        setInterval(() => {
            if (document.hidden || !heroVisible) return;
            step = (step + 1) % flowSteps.length;
            flowSteps.forEach((el, idx) => el.classList.toggle("active", idx === step));
        }, 2200);
    }

    window.addEventListener("resize", () => syncEstimatorIndicator(true), { passive: true });
}

function applySelectedKiosk(meta) {
    if (!meta) return;
    kioskId = meta.kiosk_id;
    saveKioskId(kioskId);

    if (heroKioskPill) heroKioskPill.className = `hero-kiosk-pill ${meta.online ? "online" : "offline"}`;
    if (heroKioskState) heroKioskState.textContent = meta.online ? "Online" : "Offline";
    if (heroKioskName) heroKioskName.textContent = meta.name;

    syncPayLinks();
    renderHeroMiniMap(meta);
}

const locator = createKioskLocator({
    onSelectKiosk: (meta) => applySelectedKiosk(meta),
    showStatus: false,
    showSelectButton: false,
});

function startStageWhenReady() {
    let started = false;
    const launch = () => {
        if (started) return;
        started = true;
        initScrollStage({
            bgColor: "auto",
            desktop: {
                folder: "/frames-hd",
                prefix: "frame_",
                pad: 4,
                ext: "webp",
                frameCount: 240,
                maxWidth: 1600,
                maxHeight: 900,
                fit: "contain",
                lookahead: 14,
                lookbehind: 6,
                anchorCount: 16,
                maxBitmaps: 44,
            },
            mobile: {
                folder: "/frames-sm",
                prefix: "frame_",
                pad: 4,
                ext: "webp",
                frameCount: 150,
                maxWidth: 854,
                maxHeight: 480,
                fit: "contain",
                lookahead: 10,
                lookbehind: 5,
                anchorCount: 14,
                maxBitmaps: 44,
            },
        });
    };

    const stageEl = $("hardware-showcase");
    if (stageEl && "IntersectionObserver" in window) {
        const io = new IntersectionObserver(
            (entries) => {
                if (entries[0]?.isIntersecting) {
                    io.disconnect();
                    launch();
                }
            },
            { rootMargin: "1200px 0px" }
        );
        io.observe(stageEl);
    }

    setTimeout(launch, 480);
}

(async function init() {
    runHeroEntrance();
    initScrollReveals();
    initSpotlights();
    initWorkflowRail();
    initEstimator();
    startStageWhenReady();

    let kiosksList = [];
    try {
        const res = await fetch("/api/kiosks");
        if (res.ok) {
            const data = await res.json();
            kiosksList = data.kiosks || [];
        }
    } catch { }

    const initialMeta =
        kiosksList.find((k) => k.kiosk_id === kioskId) ||
        kiosksList.find((k) => k.online) ||
        kiosksList[0] || {
            kiosk_id: kioskId,
            name: kioskId,
            location_label: "Self-Service Print Unit",
            online: false,
        };

    applySelectedKiosk(initialMeta);
    locator.setData(kiosksList, initialMeta.kiosk_id);
})();
