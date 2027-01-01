import { loadMotion } from "./motion.js?v=13";

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const smoothstep = (t) => {
    const x = clamp(t, 0, 1);
    return x * x * (3 - 2 * x);
};

function sampleCornerHex(bitmap) {
    try {
        const probe = document.createElement("canvas");
        probe.width = 4;
        probe.height = 4;
        const pctx = probe.getContext("2d", { willReadFrequently: true });
        pctx.drawImage(bitmap, 4, 4, 4, 4, 0, 0, 4, 4);
        const { data } = pctx.getImageData(1, 1, 1, 1);
        return `#${[data[0], data[1], data[2]].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    } catch {
        return null;
    }
}

function buildInterleavedOrder(total) {
    const order = [];
    const seen = new Set();
    for (const stride of [4, 2, 1]) {
        for (let i = 0; i < total; i += stride) {
            if (!seen.has(i)) {
                seen.add(i);
                order.push(i);
            }
        }
    }
    return order;
}

export function initScrollStage({
    sectionId = "hardware-showcase",
    bgColor = "auto",
    mobileBreakpoint = 768,
    desktop = {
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
    mobile = {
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
} = {}) {
    const section = document.getElementById(sectionId);
    const stickyEl = section?.querySelector(".scroll-stage-sticky");
    const canvas = document.getElementById("stage-canvas");
    const canvasWrap = section?.querySelector(".stage-canvas-wrap");
    const progressFill = document.getElementById("stage-progress-fill");
    const loaderPctEl = document.getElementById("stage-loader-pct");
    const mobileStepEl = document.getElementById("stage-mobile-step");
    const mobileDots = Array.from(document.querySelectorAll(".mobile-dot"));
    const beats = Array.from(document.querySelectorAll(".stage-beat"));
    const beat4El = beats[3] || null;
    const beat4Parts = beat4El
        ? [
            beat4El.querySelector(".stage-tag"),
            beat4El.querySelector("h2"),
            beat4El.querySelector("p"),
            beat4El.querySelector(".stage-cta-btn"),
        ].filter(Boolean)
        : [];
    const navbar = document.querySelector(".navbar");
    if (!section || !canvas) return;

    const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mobileQuery = window.matchMedia(`(max-width: ${mobileBreakpoint}px)`);

    // Desktop scroll timeline:
    // 0.00 -> 0.21  : Beat 1 (Meet the kiosk)
    // 0.21 -> 0.45  : Beat 2 (Priced by ink)
    // 0.45 -> 0.64  : Beat 3 (Pay on your phone)
    // 0.64 -> 0.72  : Smooth feather tightening (7%/8% -> soft 2.8%/3.4% glowing TV screen) + gentle room halo
    // 0.72 -> 0.92  : "Step Into the TV Light" — volumetric light spill + perspective portal dolly-in +
    //                 luminous navbar wash + subtle eye-adaptation glow + staggered Beat 4 reveal
    // 0.92 -> 1.00  : Pure all-white final plateau + gentle one-shot Framer Motion snap at 0.945
    const DESKTOP_FRAME_END = 0.74;
    const FEATHER_TIGHTEN_START = 0.64;
    const TV_LIGHT_START = 0.72;
    const TV_LIGHT_END = 0.92;
    const SNAP_TARGET = 0.945;

    let motionApi = null;
    loadMotion().then((m) => { motionApi = m; });

    let activeBg = bgColor === "auto" ? "#000000" : bgColor;
    const endBg = "#ffffff";
    let bgMatched = bgColor !== "auto";
    section.style.setProperty("--stage-bg", activeBg);
    section.style.setProperty("--stage-end-bg", endBg);

    let profile = null;
    let modeKey = null;
    let generation = 0;

    const blobs = new Map();
    const fetchingBlobs = new Map();
    const bitmaps = new Map();
    const decoding = new Set();
    const decodeQueue = [];
    const queuedSet = new Set();
    let activeDecodes = 0;

    let anchors = new Set();
    const beatState = beats.map(() => ({ opacity: 0, interactive: false, visible: false }));
    let lastActiveMobileBeat = -1;

    // Desktop layout & TV-Light state
    let currentDesktopLayout = "";
    let isWhitePhaseActive = false;
    let lastCanvasFilter = "";
    let lastCanvasMaskKey = "";
    let wrapAnimCtrl = null;
    const beatAnimCtrls = new Map();
    let endSnapArmed = true;
    let endSnapCtrl = null;
    let snapDetentUntil = 0;

    // GPU "Step Into the TV Light" overlay layers + dual-layer light navbar
    let stageTvLight = null;
    let tvAmbientEl = null;
    let tvFlareEl = null;
    let tvPortalEl = null;
    let tvWashEl = null;
    let navLightLayer = null;
    let navLightLinks = [];
    let navLightSearchBtn = null;
    let navLightSavedBadge = null;
    let navRealLinks = [];
    let navMenuOpen = false;

    let isReady = false;
    let isVisible = false;
    let isPageScrolling = false;
    let pageScrollIdleTimer = null;
    let sectionTop = 0;
    let scrollableDist = 1;

    let lastProgress = 0;
    let smoothedProgress = 0;
    let lightVelocity = 0; // velocity-coupled subtle light flare intensity
    let targetFrame = 0;
    let currentFrame = 0;
    let lastDrawnIndex = -1;
    let lastSyncedCenter = -1;
    let scrollDir = 1;
    let rafId = null;
    let scrollTicking = false;
    let lastTickTime = 0;

    function selectMode() {
        return mobileQuery.matches ? "mobile" : "desktop";
    }

    function maxDecodes() {
        return modeKey === "mobile" ? 3 : 4;
    }

    function frameUrl(prof, idx) {
        const num = String(idx + 1).padStart(prof.pad ?? 4, "0");
        return `${prof.folder}/${prof.prefix ?? "frame_"}${num}.${prof.ext ?? "webp"}`;
    }

    function progressToFrame(progress) {
        if (!profile) return 0;
        const maxIdx = profile.frameCount - 1;
        if (mobileQuery.matches) return clamp(progress, 0, 1) * maxIdx;
        return clamp(progress / DESKTOP_FRAME_END, 0, 1) * maxIdx;
    }

    function measureSection() {
        const rect = section.getBoundingClientRect();
        sectionTop = rect.top + window.scrollY;
        scrollableDist = Math.max(1, rect.height - window.innerHeight);
    }

    function clearCaches() {
        for (const bmp of bitmaps.values()) {
            try { bmp.close(); } catch { }
        }
        bitmaps.clear();
        decoding.clear();
        decodeQueue.length = 0;
        queuedSet.clear();
        blobs.clear();
        fetchingBlobs.clear();
        lastDrawnIndex = -1;
        lastSyncedCenter = -1;
    }

    function stopEndSnap() {
        if (endSnapCtrl) {
            try { endSnapCtrl.stop?.(); } catch { }
            endSnapCtrl = null;
        }
        snapDetentUntil = 0;
    }

    function stopMotionAnimations() {
        if (wrapAnimCtrl) {
            try { wrapAnimCtrl.stop?.(); } catch { }
            wrapAnimCtrl = null;
        }
        beatAnimCtrls.forEach((ctrl) => {
            try { ctrl.stop?.(); } catch { }
        });
        beatAnimCtrls.clear();
        stopEndSnap();
    }

    /* ---------- GPU "Step Into the TV Light" Layers & Dual-Layer Light Navbar ---------- */
    function ensureDesktopOverlays() {
        if (stickyEl && !stageTvLight) {
            const host = document.createElement("div");
            host.className = "stage-tv-light";
            host.setAttribute("aria-hidden", "true");

            // 1. Soft atmospheric room glow radiating outward from the TV screen
            const ambient = document.createElement("div");
            ambient.className = "stage-tv-ambient";

            // 2. Subtle horizontal anamorphic screen-light flare when crossing the threshold
            const flare = document.createElement("div");
            flare.className = "stage-tv-flare";

            // 3. The glowing TV light portal rushing smoothly outward as you go inside it
            const portal = document.createElement("div");
            portal.className = "stage-tv-portal";

            // 4. Final pure-white immersion wash that seals all edges to #ffffff
            const wash = document.createElement("div");
            wash.className = "stage-tv-wash";

            host.appendChild(ambient);
            host.appendChild(flare);
            host.appendChild(portal);
            host.appendChild(wash);
            stickyEl.insertBefore(host, stickyEl.firstChild);

            stageTvLight = host;
            tvAmbientEl = ambient;
            tvFlareEl = flare;
            tvPortalEl = portal;
            tvWashEl = wash;
        }

        if (navbar && !navLightLayer) {
            const navInner = navbar.querySelector(".nav-inner");
            if (navInner) {
                const layer = document.createElement("div");
                layer.className = "navbar-light-layer";
                layer.setAttribute("aria-hidden", "true");

                const clone = navInner.cloneNode(true);
                clone.querySelectorAll("[id]").forEach((node) => {
                    if (node.id === "nav-saved-count") {
                        node.setAttribute("data-light-saved-count", "1");
                    }
                    node.removeAttribute("id");
                });
                clone.querySelectorAll("a, button").forEach((node) => {
                    node.setAttribute("tabindex", "-1");
                });

                layer.appendChild(clone);
                navbar.appendChild(layer);

                navLightLayer = layer;
                navRealLinks = Array.from(navInner.querySelectorAll(".nav-links a"));
                navLightLinks = Array.from(clone.querySelectorAll(".nav-links a"));
                navLightSearchBtn = clone.querySelector(".nav-search-btn");
                navLightSavedBadge = clone.querySelector("[data-light-saved-count]");

                syncLightNavbarContent();
                bindNavbarHoverMirror();
            }
        }
    }

    function syncLightNavbarContent() {
        if (!navLightLayer || !navbar) return;
        const realBadge = document.getElementById("nav-saved-count");
        if (realBadge && navLightSavedBadge) {
            navLightSavedBadge.textContent = realBadge.textContent;
            navLightSavedBadge.classList.toggle("is-zero", realBadge.classList.contains("is-zero"));
        }
        navRealLinks.forEach((realA, i) => {
            const lightA = navLightLinks[i];
            if (lightA) {
                lightA.classList.toggle("active", realA.classList.contains("active"));
            }
        });
    }

    let hoverMirrorBound = false;
    function bindNavbarHoverMirror() {
        if (!navbar || hoverMirrorBound) return;
        hoverMirrorBound = true;

        const clearHovers = () => {
            navLightLinks.forEach((a) => a.classList.remove("is-light-hover"));
            navLightSearchBtn?.classList.remove("is-light-hover");
        };

        navbar.addEventListener("pointerover", (e) => {
            if (!navLightLayer || navLightLayer.style.visibility === "hidden") return;
            const link = e.target.closest(".nav-links a");
            if (link) {
                const idx = navRealLinks.indexOf(link);
                navLightLinks.forEach((a, i) => a.classList.toggle("is-light-hover", i === idx));
                navLightSearchBtn?.classList.remove("is-light-hover");
                return;
            }
            if (e.target.closest("#nav-search-btn")) {
                navLightLinks.forEach((a) => a.classList.remove("is-light-hover"));
                navLightSearchBtn?.classList.add("is-light-hover");
            }
        }, { passive: true });

        navbar.addEventListener("pointerleave", clearHovers, { passive: true });

        window.addEventListener("qopy:orders-updated", syncLightNavbarContent);
        window.addEventListener("storage", syncLightNavbarContent);
        window.addEventListener("qopy:nav-updated", syncLightNavbarContent);
    }

    function getTvBoxViewport() {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const topSafe = 86;
        const bottomReserve = Math.max(254, Math.round(vh * 0.31));
        const availH = Math.max(200, vh - topSafe - bottomReserve);
        const cx = vw * 0.5;
        const cy = topSafe + availH * 0.5;
        const baseW = canvasWrap?.offsetWidth || Math.min(vw * 0.94, 1400);
        const baseH = canvasWrap?.offsetHeight || (baseW * 9) / 16;
        const scale3 = clamp((availH * 0.95) / Math.max(1, baseH), 0.54, 0.74);
        const w = baseW * scale3;
        const h = baseH * scale3;
        return { vw, vh, cx, cy, w, h };
    }

    /**
     * Smoothly updates the 4-edge feathered mask on canvasWrap so:
     * - Beats 1-3 (0..0.64): 7% horiz / 8% vert dark-studio feather
     * - TV resting box (0.72): soft luminous 2.8% horiz / 3.4% vert feather (NO harsh straight cut!)
     * - Inside pure white (0.92+): gentle 4.8% horiz / 5.8% vert feather so the white box blends
     *   invisibly into #ffffff with ZERO visible seam or top line.
     */
    function applySmoothCanvasFeather(fh, fv) {
        if (!canvasWrap) return;
        const hStr = fh.toFixed(2);
        const vStr = fv.toFixed(2);
        const key = `${hStr}:${vStr}`;
        if (key === lastCanvasMaskKey) return;
        lastCanvasMaskKey = key;

        const h1 = (100 - fh).toFixed(2);
        const v1 = (100 - fv).toFixed(2);
        const maskVal =
            `linear-gradient(to right, transparent 0%, #000 ${hStr}%, #000 ${h1}%, transparent 100%), ` +
            `linear-gradient(to bottom, transparent 0%, #000 ${vStr}%, #000 ${v1}%, transparent 100%)`;
        canvasWrap.style.webkitMaskImage = maskVal;
        canvasWrap.style.maskImage = maskVal;
    }

    function clearNavMasks() {
        if (!navLightLayer) return;
        navLightLayer.style.clipPath = "";
        navLightLayer.style.webkitClipPath = "";
        navLightLayer.style.maskImage = "";
        navLightLayer.style.webkitMaskImage = "";
        navLightLayer.style.opacity = "";
    }

    function clearBeat4Styles() {
        if (beat4El) {
            beat4El.style.opacity = "";
            beat4El.style.transform = "";
        }
        beat4Parts.forEach((el) => {
            el.style.opacity = "";
            el.style.transform = "";
        });
    }

    /**
     * Renders the "Watching a TV -> Stepping Inside the Light of the TV" transition:
     * - 0.64 -> 0.72: Smoothly tightens dark-studio feather into a softly glowing TV box
     * - 0.72 -> 0.92: Perspective light portal rushes outward from the TV box while volumetric
     *                 ambient glow, horizontal screen flare, eye-adaptation bloom, and a rising
     *                 feathered light wash transform the entire stage + navbar into pure white.
     */
    function renderTvLightTransition(p) {
        if (mobileQuery.matches) {
            if (stageTvLight) stageTvLight.style.visibility = "hidden";
            if (navLightLayer) {
                navLightLayer.style.visibility = "hidden";
                clearNavMasks();
            }
            if (canvasWrap && lastCanvasMaskKey) {
                canvasWrap.style.webkitMaskImage = "";
                canvasWrap.style.maskImage = "";
                lastCanvasMaskKey = "";
            }
            if (lastCanvasFilter) {
                canvas.style.filter = "";
                lastCanvasFilter = "";
            }
            navbar?.classList.remove("nav-dark-opaque");
            document.documentElement.classList.remove("nav-search-light");
            return;
        }

        ensureDesktopOverlays();
        const prog = clamp(p, 0, 1);

        // 1. Continuous, butter-smooth 4-edge feather interpolation (never snaps to straight cut!)
        const prepT = smoothstep((prog - FEATHER_TIGHTEN_START) / (TV_LIGHT_START - FEATHER_TIGHTEN_START));
        const t = clamp((prog - TV_LIGHT_START) / (TV_LIGHT_END - TV_LIGHT_START), 0, 1);
        const mergeT = smoothstep((t - 0.25) / 0.75);

        // 7.0%/8.0% -> 2.8%/3.4% (glowing TV edge) -> 4.8%/5.8% (seamless merge into #ffffff)
        const featherH = 7.0 - 4.2 * prepT + 2.0 * mergeT;
        const featherV = 8.0 - 4.6 * prepT + 2.4 * mergeT;
        applySmoothCanvasFeather(featherH, featherV);

        const nowWhite = t >= 0.44;
        if (nowWhite !== isWhitePhaseActive) {
            isWhitePhaseActive = nowWhite;
            if (currentDesktopLayout === "end") {
                section.dataset.stagePhase = nowWhite ? "3" : "bridge";
            }
        }

        // 2. Eye-adaptation exposure curve on the TV canvas:
        //    Gently brightens & blooms slightly as you cross into the light (peak at t=0.45),
        //    then settles seamlessly at exact white-paper normalization (brightness 1.12, contrast 1.22).
        const normT = smoothstep(clamp(t / 0.34, 0, 1));
        const glarePeak = Math.sin(Math.PI * clamp(t / 0.85, 0, 1));
        const brightVal = 1 + 0.12 * normT + 0.06 * glarePeak;
        const contrastVal = 1 + 0.22 * normT - 0.03 * glarePeak;
        const nextFilter = t <= 0.001
            ? ""
            : t >= 0.995
                ? "brightness(1.12) contrast(1.22)"
                : `brightness(${brightVal.toFixed(3)}) contrast(${contrastVal.toFixed(3)})`;
        if (nextFilter !== lastCanvasFilter) {
            canvas.style.filter = nextFilter;
            lastCanvasFilter = nextFilter;
        }

        // 3. TV Box & Perspective Light Portal Geometry
        const { vw, vh, cx, cy, w: boxW, h: boxH } = getTvBoxViewport();
        const stickyTop = stickyEl ? stickyEl.getBoundingClientRect().top : 0;
        const localY = cy - stickyTop;

        // Subtle ambient room glow begins gently during 0.67..0.72 so the TV feels alive in the dark room
        const preGlow = smoothstep((prog - 0.67) / (TV_LIGHT_START - 0.67));

        if (stageTvLight && tvAmbientEl && tvFlareEl && tvPortalEl && tvWashEl) {
            if (preGlow <= 0.001 && t <= 0.001) {
                stageTvLight.style.visibility = "hidden";
            } else if (t >= 0.998) {
                stageTvLight.style.visibility = "visible";
                tvAmbientEl.style.opacity = "0";
                tvFlareEl.style.opacity = "0";
                tvPortalEl.style.opacity = "0";
                tvWashEl.style.opacity = "1";
            } else {
                stageTvLight.style.visibility = "visible";

                // Perspective camera-dolly acceleration: starts locked to TV box (1.0x),
                // then rushes outward past all 4 edges as you step inside the light of the TV!
                const needHalfW = Math.max(cx, vw - cx) + 140;
                const needHalfH = Math.max(cy, vh - cy) + 140;
                const fullScale = Math.max(needHalfW / (boxW * 0.5), needHalfH / (boxH * 0.5)) * 1.1;

                const dolly = Math.pow(smoothstep(t), 2.0);
                const portalScale = 1 + (fullScale - 1) * dolly;

                // Soft atmospheric light spilling from the TV onto the dark room around it
                const ambRx = boxW * (0.68 + 1.35 * smoothstep(clamp(t * 1.15, 0, 1)));
                const ambRy = boxH * (0.76 + 1.55 * smoothstep(clamp(t * 1.15, 0, 1)));
                const ambAlpha = preGlow * 0.24 + smoothstep(clamp(t / 0.55, 0, 1)) * 0.72;
                tvAmbientEl.style.opacity = clamp(ambAlpha, 0, 1).toFixed(3);
                tvAmbientEl.style.background =
                    `radial-gradient(ellipse ${ambRx.toFixed(1)}px ${ambRy.toFixed(1)}px at ${cx.toFixed(1)}px ${localY.toFixed(1)}px, ` +
                    `rgba(255, 255, 255, 0.95) 0%, ` +
                    `rgba(255, 255, 255, 0.52) 44%, ` +
                    `rgba(255, 255, 255, 0.14) 72%, ` +
                    `rgba(255, 255, 255, 0) 100%)`;

                // Subtle horizontal cinema / screen-glass light flare peaking mid-entry
                const flareEnv = Math.sin(Math.PI * clamp(t / 0.90, 0, 1));
                const flareAlpha = flareEnv * (0.34 + lightVelocity * 0.18);
                const flareW = boxW * (1.25 + 1.2 * smoothstep(t));
                const flareH = boxH * (0.28 + 0.55 * smoothstep(t));
                tvFlareEl.style.opacity = clamp(flareAlpha, 0, 0.65).toFixed(3);
                tvFlareEl.style.background =
                    `radial-gradient(ellipse ${flareW.toFixed(1)}px ${flareH.toFixed(1)}px at ${cx.toFixed(1)}px ${localY.toFixed(1)}px, ` +
                    `rgba(255, 255, 255, 0.9) 0%, ` +
                    `rgba(255, 255, 255, 0.32) 52%, ` +
                    `rgba(255, 255, 255, 0) 100%)`;

                // The glowing TV light aperture itself (softly feathered white glow around its edges,
                // sized slightly inside the feathered canvas at t=0 so there is ZERO harsh border)
                const innerW = boxW * 0.94;
                const innerH = boxH * 0.93;
                const portalOp = clamp(t / 0.10, 0, 1);
                const blurGlow = Math.round(34 + 66 * smoothstep(t));
                const spreadGlow = Math.round(14 + 34 * smoothstep(t));
                const cornerR = Math.round(18 * (1 - smoothstep(clamp(t / 0.55, 0, 1))));

                tvPortalEl.style.width = `${innerW.toFixed(1)}px`;
                tvPortalEl.style.height = `${innerH.toFixed(1)}px`;
                tvPortalEl.style.left = `${(cx - innerW * 0.5).toFixed(1)}px`;
                tvPortalEl.style.top = `${(localY - innerH * 0.5).toFixed(1)}px`;
                tvPortalEl.style.borderRadius = `${cornerR}px`;
                tvPortalEl.style.boxShadow = `0 0 ${blurGlow}px ${spreadGlow}px rgba(255, 255, 255, 0.96)`;
                tvPortalEl.style.transform = `scale3d(${portalScale.toFixed(4)}, ${portalScale.toFixed(4)}, 1)`;
                tvPortalEl.style.opacity = portalOp.toFixed(3);

                // Final pure-white immersion wash smoothly seals corners over t = 0.72..0.98
                const washOp = smoothstep((t - 0.70) / 0.28);
                tvWashEl.style.opacity = washOp.toFixed(3);
            }
        }

        // 4. Staggered editorial reveal for Beat 4 ("Print with your PIN") inside the light
        if (beat4El) {
            const master = smoothstep((t - 0.40) / 0.60);
            const rounded = Math.round(master * 1000) / 1000;
            if (beatState[3].opacity !== rounded) {
                beatState[3].opacity = rounded;
                beat4El.style.opacity = master > 0.001 ? "1" : "0";
                beat4El.style.transform = "translate3d(0, 0, 0) scale(1)";

                const offsets = [0.0, 0.09, 0.19, 0.30];
                beat4Parts.forEach((el, idx) => {
                    const start = offsets[idx] ?? 0.25;
                    const local = smoothstep((master - start) / Math.max(0.01, 1 - start));
                    const dy = (1 - local) * 18;
                    el.style.opacity = local.toFixed(3);
                    el.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
                });

                const interactive = master > 0.62;
                if (beatState[3].interactive !== interactive) {
                    beatState[3].interactive = interactive;
                    beat4El.classList.toggle("is-interactive", interactive);
                }
            }
        }

        // 5. Dual-layer Light Navbar bathed in the rising TV screen light
        if (!navLightLayer || !navbar) return;

        if (navMenuOpen || t <= 0.001) {
            navLightLayer.style.visibility = "hidden";
            clearNavMasks();
            navbar.classList.remove("nav-dark-opaque");
            document.documentElement.classList.remove("nav-search-light");
            return;
        }

        const secRect = section.getBoundingClientRect();
        const navH = navbar.offsetHeight || 64;

        if (secRect.bottom <= 0 || secRect.top >= navH) {
            navLightLayer.style.visibility = "hidden";
            clearNavMasks();
            navbar.classList.remove("nav-dark-opaque");
            document.documentElement.classList.remove("nav-search-light");
            return;
        }

        const seamNearNavbar = secRect.bottom < navH + 24 && secRect.bottom > -24;
        navbar.classList.toggle("nav-dark-opaque", seamNearNavbar);

        // CASE A: Seamless pixel-locked vertical wipe when scrolling down into #how-it-works (or back up)
        if (secRect.bottom < navH) {
            const cutBottom = clamp(navH - secRect.bottom, 0, navH);
            const clip = `inset(0px 0px ${cutBottom.toFixed(1)}px 0px)`;
            navLightLayer.style.visibility = "visible";
            navLightLayer.style.opacity = "1";
            navLightLayer.style.maskImage = "none";
            navLightLayer.style.webkitMaskImage = "none";
            navLightLayer.style.clipPath = clip;
            navLightLayer.style.webkitClipPath = clip;
            document.documentElement.classList.toggle("nav-search-light", secRect.bottom > navH * 0.5);
            return;
        }

        // CASE B: Soft feathered TV light rising from the screen center across the navbar
        navLightLayer.style.clipPath = "none";
        navLightLayer.style.webkitClipPath = "none";
        document.documentElement.classList.toggle("nav-search-light", t >= 0.46);

        if (t >= 0.94) {
            navLightLayer.style.visibility = "visible";
            navLightLayer.style.opacity = "1";
            navLightLayer.style.maskImage = "none";
            navLightLayer.style.webkitMaskImage = "none";
        } else {
            const navWave = smoothstep((t - 0.14) / 0.78);
            if (navWave <= 0.001) {
                navLightLayer.style.visibility = "hidden";
                clearNavMasks();
            } else {
                const startR = boxH * 0.44;
                const maxNavR = Math.hypot(Math.max(cx, vw - cx), cy) + 220;
                const innerR = startR + (maxNavR - startR) * Math.pow(navWave, 1.35);
                const featherR = Math.max(150, Math.min(vw, vh) * 0.20);
                const maskGrad =
                    `radial-gradient(circle at ${cx.toFixed(1)}px ${cy.toFixed(1)}px, ` +
                    `#000 ${innerR.toFixed(1)}px, transparent ${(innerR + featherR).toFixed(1)}px)`;
                navLightLayer.style.visibility = "visible";
                navLightLayer.style.opacity = clamp(navWave / 0.14, 0, 1).toFixed(3);
                navLightLayer.style.webkitMaskImage = maskGrad;
                navLightLayer.style.maskImage = maskGrad;
            }
        }
    }

    function snapToFinalWhiteFrame() {
        if (reduced || mobileQuery.matches || !endSnapArmed) return;
        endSnapArmed = false;
        const targetY = Math.round(sectionTop + scrollableDist * SNAP_TARGET);
        const startY = window.scrollY;
        if (Math.abs(targetY - startY) < 6) {
            snapDetentUntil = performance.now() + 340;
            return;
        }
        snapDetentUntil = performance.now() + 380;
        if (endSnapCtrl) {
            try { endSnapCtrl.stop?.(); } catch { }
            endSnapCtrl = null;
        }
        if (motionApi?.animate) {
            endSnapCtrl = motionApi.animate(startY, targetY, {
                duration: 0.28,
                ease: [0.22, 1, 0.36, 1],
                onUpdate: (y) => window.scrollTo(0, y),
                onComplete: () => {
                    endSnapCtrl = null;
                },
            });
        } else {
            window.scrollTo({ top: targetY, behavior: "smooth" });
        }
    }

    function computeDesktopLayout(progress) {
        if (progress < 0.21) return "0";
        if (progress < 0.45) return "1";
        if (progress < 0.66) return "2";
        return "end";
    }

    function computeDesktopStageTransform(layout) {
        if (!canvasWrap) {
            return { x: 0, y: 0, scale: 1 };
        }
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const baseW = canvasWrap.offsetWidth || Math.min(vw * 0.94, 1400);
        const baseH = canvasWrap.offsetHeight || (baseW * 9) / 16;

        // Beat 1 (layout "0"): Centered full 16:9 frame with overlaid caption
        if (layout === "0") {
            return { x: 0, y: 0, scale: 1 };
        }

        // End sequence (layout "end"): Centered glowing QOPY TV box below navbar, above Beat 4
        if (layout === "end") {
            const topSafe = 86;
            const bottomReserve = Math.max(254, Math.round(vh * 0.31));
            const availH = Math.max(200, vh - topSafe - bottomReserve);
            const targetScale = clamp((availH * 0.95) / Math.max(1, baseH), 0.54, 0.74);
            const targetCenterY = topSafe + availH / 2;
            return {
                x: 0,
                y: Math.round(targetCenterY - vh / 2),
                scale: Number(targetScale.toFixed(4)),
            };
        }

        // Beat 2 ("1" -> frame right) & Beat 3 ("2" -> frame left)
        const containerW = Math.min(vw - 64, 1340);
        const sidePad = Math.max(32, (vw - containerW) / 2);
        const targetW = clamp(containerW * 0.58, 420, 820);
        const splitScale = clamp(targetW / Math.max(1, baseW), 0.44, 0.66);
        const renderedW = baseW * splitScale;
        const shiftX = Math.max(0, vw / 2 - sidePad - renderedW / 2);
        return {
            x: layout === "1" ? Math.round(shiftX) : -Math.round(shiftX),
            y: 0,
            scale: Number(splitScale.toFixed(4)),
        };
    }

    function applyDesktopLayout(layout, { instant = false } = {}) {
        if (!canvasWrap) return;
        const prevLayout = currentDesktopLayout;
        const changed = layout !== prevLayout;

        currentDesktopLayout = layout;
        section.dataset.stagePhase =
            layout === "end" ? (isWhitePhaseActive ? "3" : "bridge") : layout;

        const target = computeDesktopStageTransform(layout);

        if (wrapAnimCtrl) {
            try { wrapAnimCtrl.stop?.(); } catch { }
            wrapAnimCtrl = null;
        }

        if (instant || reduced) {
            canvasWrap.style.transform = `translate3d(${target.x}px, ${target.y}px, 0) scale(${target.scale})`;
        } else if (motionApi?.animate) {
            wrapAnimCtrl = motionApi.animate(
                canvasWrap,
                { x: target.x, y: target.y, scale: target.scale },
                { type: "spring", stiffness: 175, damping: 26, mass: 0.9 }
            );
        } else {
            canvasWrap.style.transition = "transform 0.52s cubic-bezier(0.22, 1, 0.36, 1)";
            canvasWrap.style.transform = `translate3d(${target.x}px, ${target.y}px, 0) scale(${target.scale})`;
        }

        if (!changed && !instant) return;

        // Animate Beats 0, 1, 2 with Framer Motion springs; Beat 3 (final) is scroll-synced inside the light
        const activeBeatIdx = layout === "0" ? 0 : layout === "1" ? 1 : layout === "2" ? 2 : -1;

        for (let idx = 0; idx < Math.min(3, beats.length); idx++) {
            const beat = beats[idx];
            const isActive = idx === activeBeatIdx;
            const prevCtrl = beatAnimCtrls.get(beat);
            if (prevCtrl) {
                try { prevCtrl.stop?.(); } catch { }
                beatAnimCtrls.delete(beat);
            }

            const wasVisible = beatState[idx].visible;
            beat.classList.toggle("is-interactive", isActive);
            beatState[idx].interactive = isActive;
            beatState[idx].visible = isActive;
            beatState[idx].opacity = isActive ? 1 : 0;

            const enterX = idx === 1 ? -18 : idx === 2 ? 18 : 0;
            const enterY = idx === 0 ? 18 : 10;

            if (instant || reduced) {
                beat.style.opacity = isActive ? "1" : "0";
                beat.style.transform = isActive
                    ? "translate3d(0, 0, 0) scale(1)"
                    : `translate3d(${enterX}px, ${enterY}px, 0) scale(0.975)`;
                continue;
            }

            if (motionApi?.animate) {
                if (isActive) {
                    const animTarget = !wasVisible && parseFloat(beat.style.opacity || "0") < 0.05
                        ? { opacity: [0, 1], x: [enterX, 0], y: [enterY, 0], scale: [0.978, 1] }
                        : { opacity: 1, x: 0, y: 0, scale: 1 };
                    const ctrl = motionApi.animate(beat, animTarget, {
                        type: "spring",
                        stiffness: 240,
                        damping: 28,
                        mass: 0.8,
                    });
                    beatAnimCtrls.set(beat, ctrl);
                } else {
                    const ctrl = motionApi.animate(
                        beat,
                        { opacity: 0, x: enterX * 0.4, y: -8, scale: 0.985 },
                        { duration: 0.18, ease: [0.4, 0, 1, 1] }
                    );
                    beatAnimCtrls.set(beat, ctrl);
                }
            } else {
                beat.style.transition = "opacity 0.28s ease, transform 0.36s cubic-bezier(0.22, 1, 0.36, 1)";
                beat.style.opacity = isActive ? "1" : "0";
                beat.style.transform = isActive
                    ? "translate3d(0, 0, 0) scale(1)"
                    : `translate3d(${enterX}px, ${enterY}px, 0) scale(0.975)`;
            }
        }
    }

    function resetDesktopTransformsForMobile() {
        stopMotionAnimations();
        currentDesktopLayout = "";
        isWhitePhaseActive = false;
        lightVelocity = 0;
        endSnapArmed = true;
        delete section.dataset.stagePhase;
        if (stageTvLight) stageTvLight.style.visibility = "hidden";
        if (navLightLayer) {
            navLightLayer.style.visibility = "hidden";
            clearNavMasks();
        }
        if (lastCanvasFilter) {
            canvas.style.filter = "";
            lastCanvasFilter = "";
        }
        clearBeat4Styles();
        navbar?.classList.remove("nav-dark-opaque");
        document.documentElement.classList.remove("nav-search-light");
        if (canvasWrap) {
            canvasWrap.style.webkitMaskImage = "";
            canvasWrap.style.maskImage = "";
            lastCanvasMaskKey = "";
            canvasWrap.style.transition = "";
            canvasWrap.style.transform = "";
        }
        beats.forEach((beat) => {
            beat.style.transition = "";
        });
    }

    function resizeCanvas() {
        if (!profile) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const cssW = canvas.offsetWidth || canvas.getBoundingClientRect().width;
        const cssH = canvas.offsetHeight || canvas.getBoundingClientRect().height;
        if (!cssW || !cssH) return;

        const capW = profile.maxWidth ?? 1600;
        const capH = profile.maxHeight ?? 900;
        const rawW = cssW * dpr;
        const rawH = cssH * dpr;
        const capScale = Math.min(1, capW / rawW, capH / rawH);
        const nextW = Math.max(1, Math.round(rawW * capScale));
        const nextH = Math.max(1, Math.round(rawH * capScale));
        if (canvas.width === nextW && canvas.height === nextH) return;

        canvas.width = nextW;
        canvas.height = nextH;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        const prev = lastDrawnIndex;
        lastDrawnIndex = -1;
        if (isReady || reduced) {
            drawFrame(prev >= 0 ? prev : Math.round(currentFrame));
        }
    }

    function findNearestBitmap(index) {
        if (bitmaps.has(index)) return { idx: index, bmp: bitmaps.get(index) };
        const total = profile.frameCount;
        for (let offset = 1; offset < total; offset++) {
            const back = index - offset;
            if (back >= 0 && bitmaps.has(back)) return { idx: back, bmp: bitmaps.get(back) };
            const fwd = index + offset;
            if (fwd < total && bitmaps.has(fwd)) return { idx: fwd, bmp: bitmaps.get(fwd) };
        }
        return null;
    }

    function drawFrame(index) {
        if (!profile) return;
        const clamped = clamp(index, 0, profile.frameCount - 1);
        const found = findNearestBitmap(clamped);
        if (!found || found.idx === lastDrawnIndex) return;

        lastDrawnIndex = found.idx;
        const { bmp } = found;
        const cw = canvas.width;
        const ch = canvas.height;

        // Crop 3px off source video edges to strip any 1px black encoder border,
        // and cover-fill the exact 16:9 canvas on desktop so zero 1px dark line can ever leak.
        const inset = bmp.width > 32 && bmp.height > 32 ? 3 : 0;
        const sw = bmp.width - inset * 2;
        const sh = bmp.height - inset * 2;
        const useCover = profile.fit === "cover" || !mobileQuery.matches;
        const scale = useCover
            ? Math.max(cw / sw, ch / sh)
            : Math.min(cw / sw, ch / sh);
        const dw = Math.ceil(sw * scale);
        const dh = Math.ceil(sh * scale);
        const dx = Math.floor((cw - dw) / 2);
        const dy = Math.floor((ch - dh) / 2);

        if (dw < cw || dh < ch) {
            ctx.fillStyle = isWhitePhaseActive && !mobileQuery.matches ? endBg : activeBg;
            ctx.fillRect(0, 0, cw, ch);
        }
        ctx.drawImage(bmp, inset, inset, sw, sh, dx, dy, dw, dh);
    }

    function evictFarthestBitmaps(center) {
        const limit = profile?.maxBitmaps ?? 44;
        if (bitmaps.size <= limit) return;

        const candidates = [];
        for (const idx of bitmaps.keys()) {
            if (anchors.has(idx) || idx === lastDrawnIndex) continue;
            candidates.push({ idx, dist: Math.abs(idx - center) });
        }
        candidates.sort((a, b) => b.dist - a.dist);

        let toRemove = bitmaps.size - limit;
        for (let i = 0; i < candidates.length && toRemove > 0; i++) {
            const { idx } = candidates[i];
            const bmp = bitmaps.get(idx);
            if (bmp) {
                try { bmp.close(); } catch { }
                bitmaps.delete(idx);
                toRemove--;
            }
        }
    }

    function fetchBlob(idx, gen, priority = "auto") {
        if (gen !== generation || !profile || idx < 0 || idx >= profile.frameCount) {
            return Promise.resolve(null);
        }
        if (blobs.has(idx)) return Promise.resolve(blobs.get(idx));
        if (fetchingBlobs.has(idx)) return fetchingBlobs.get(idx);

        const url = frameUrl(profile, idx);
        const req = (async () => {
            try {
                const res = await fetch(url, { cache: "force-cache", priority });
                if (!res.ok || gen !== generation) return null;
                const blob = await res.blob();
                if (gen !== generation) return null;
                blobs.set(idx, blob);
                return blob;
            } catch {
                return null;
            } finally {
                if (fetchingBlobs.get(idx) === req) {
                    fetchingBlobs.delete(idx);
                }
            }
        })();

        fetchingBlobs.set(idx, req);
        return req;
    }

    async function decodeFrameNow(idx, gen, { keep = false } = {}) {
        if (gen !== generation || !profile || idx < 0 || idx >= profile.frameCount) return false;
        if (bitmaps.has(idx)) return true;
        if (decoding.has(idx)) return false;

        decoding.add(idx);
        try {
            const blob = blobs.get(idx) || (await fetchBlob(idx, gen, keep ? "high" : "auto"));
            if (!blob || gen !== generation) return false;

            const bmp = await createImageBitmap(blob);
            if (gen !== generation) {
                bmp.close();
                return false;
            }

            if (!bgMatched && idx === 0) {
                const sampled = sampleCornerHex(bmp);
                if (sampled) {
                    activeBg = sampled;
                    section.style.setProperty("--stage-bg", activeBg);
                }
                bgMatched = true;
            }

            const center = Math.round(targetFrame);
            const ahead = profile.lookahead ?? 14;
            if (!keep && !anchors.has(idx) && Math.abs(idx - center) > ahead + 12) {
                bmp.close();
                return false;
            }

            bitmaps.set(idx, bmp);
            if (!keep) evictFarthestBitmaps(center);

            if (isReady) {
                const cur = Math.round(currentFrame);
                if (idx === cur || lastDrawnIndex === -1 || Math.abs(idx - cur) < Math.abs(lastDrawnIndex - cur)) {
                    drawFrame(cur);
                }
            }
            return true;
        } catch {
            return false;
        } finally {
            decoding.delete(idx);
        }
    }

    function drainDecodeQueue(gen) {
        const cap = maxDecodes();
        while (activeDecodes < cap && decodeQueue.length > 0 && gen === generation) {
            const idx = decodeQueue.shift();
            queuedSet.delete(idx);
            if (bitmaps.has(idx) || decoding.has(idx)) continue;

            activeDecodes++;
            decodeFrameNow(idx, gen).finally(() => {
                activeDecodes--;
                if (gen === generation) drainDecodeQueue(gen);
            });
        }
    }

    function syncDecodeWindow(center) {
        if (!profile || center === lastSyncedCenter) return;
        lastSyncedCenter = center;

        const ahead = profile.lookahead ?? 14;
        const behind = profile.lookbehind ?? 5;
        const gen = generation;

        evictFarthestBitmaps(center);

        decodeQueue.length = 0;
        queuedSet.clear();

        const windowOrder = [];
        const pushIdx = (i) => {
            if (i < 0 || i >= profile.frameCount) return;
            windowOrder.push(i);
            if (bitmaps.has(i) || decoding.has(i) || queuedSet.has(i)) return;
            queuedSet.add(i);
            decodeQueue.push(i);
        };

        pushIdx(center);
        for (let step = 1; step <= ahead; step++) {
            pushIdx(center + step * scrollDir);
            if (step <= behind) pushIdx(center - step * scrollDir);
        }

        let prefetchCount = 0;
        for (const i of windowOrder) {
            if (prefetchCount >= 6) break;
            if (!blobs.has(i) && !fetchingBlobs.has(i)) {
                fetchBlob(i, gen, "high");
                prefetchCount++;
            }
        }

        drainDecodeQueue(gen);
    }

    function startBackgroundBlobCache(gen) {
        if (!profile) return;
        const order = buildInterleavedOrder(profile.frameCount).filter((i) => !blobs.has(i));
        if (!order.length) return;

        let cursor = 0;
        const slowNet = ["slow-2g", "2g", "3g"].includes(navigator.connection?.effectiveType || "");
        const concurrency = slowNet ? 1 : modeKey === "mobile" ? 2 : 3;

        async function worker() {
            while (cursor < order.length && gen === generation) {
                if (isPageScrolling) {
                    await new Promise((r) => setTimeout(r, 160));
                    continue;
                }
                const idx = order[cursor++];
                if (blobs.has(idx) || fetchingBlobs.has(idx)) continue;
                await fetchBlob(idx, gen, "low");
            }
        }

        for (let i = 0; i < concurrency; i++) worker();
    }

    function updateBeats(progress, force = false) {
        const isMobileLayout = mobileQuery.matches;

        if (!isMobileLayout) {
            const nextLayout = computeDesktopLayout(progress);
            if (force || nextLayout !== currentDesktopLayout) {
                applyDesktopLayout(nextLayout, { instant: force && currentDesktopLayout === "" });
            }
            if (force) {
                smoothedProgress = progress;
                lightVelocity = 0;
                renderTvLightTransition(smoothedProgress);
            }
            return;
        }

        if (currentDesktopLayout !== "") {
            resetDesktopTransformsForMobile();
        }

        let activeBeatIdx = 0;
        beats.forEach((beat, idx) => {
            const start = Number(beat.dataset.start ?? 0);
            const end = Number(beat.dataset.end ?? 1);
            const span = Math.max(0.001, end - start);
            const fade = Math.min(0.05, span * 0.24);

            if (progress >= start) activeBeatIdx = idx;

            let opacity = 0;
            let shiftY = 18;
            let scale = 0.975;

            if (progress >= start && progress <= end) {
                const inP = start === 0 ? 1 : clamp((progress - start) / fade, 0, 1);
                const outP = end === 1 ? 1 : clamp((end - progress) / fade, 0, 1);
                const env = Math.min(inP, outP);
                const eased = env * env * (3 - 2 * env);

                opacity = eased;
                scale = 0.975 + eased * 0.025;
                if (inP < 1) shiftY = (1 - eased) * 18;
                else if (outP < 1) shiftY = -(1 - eased) * 14;
                else shiftY = 0;
            }

            const prev = beatState[idx];
            const roundedOp = Math.round(opacity * 1000) / 1000;
            if (!force && prev.opacity === 0 && roundedOp === 0) return;

            prev.opacity = roundedOp;
            beat.style.opacity = roundedOp.toFixed(3);

            const interactive = roundedOp > 0.55;
            if (prev.interactive !== interactive || force) {
                prev.interactive = interactive;
                beat.classList.toggle("is-interactive", interactive);
            }

            beat.style.transform = `translate3d(-50%, ${shiftY.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
        });

        if (activeBeatIdx !== lastActiveMobileBeat || force) {
            lastActiveMobileBeat = activeBeatIdx;
            if (mobileStepEl) {
                mobileStepEl.textContent = `${String(activeBeatIdx + 1).padStart(2, "0")} / ${String(beats.length).padStart(2, "0")}`;
            }
            mobileDots.forEach((dot, idx) => dot.classList.toggle("active", idx === activeBeatIdx));
        }
    }

    function tick(now) {
        if (!isVisible || !isReady) {
            rafId = null;
            lastTickTime = 0;
            return;
        }
        const dt = lastTickTime ? Math.min(0.05, (now - lastTickTime) / 1000) : 0.016;
        lastTickTime = now;

        const alpha = 1 - Math.exp(-17 * dt);
        const frameDiff = targetFrame - currentFrame;
        const progDiff = lastProgress - smoothedProgress;

        let keepGoing = false;

        if (Math.abs(frameDiff) < 0.04) {
            currentFrame = targetFrame;
        } else {
            currentFrame += frameDiff * alpha;
            keepGoing = true;
        }
        drawFrame(Math.round(currentFrame));

        if (!mobileQuery.matches) {
            if (Math.abs(progDiff) < 0.00035) {
                smoothedProgress = lastProgress;
            } else {
                smoothedProgress += progDiff * alpha;
                keepGoing = true;
            }

            const targetVel = clamp(Math.abs(progDiff) * 18, 0, 1);
            const velAlpha = 1 - Math.exp(-10 * dt);
            lightVelocity += (targetVel - lightVelocity) * velAlpha;
            if (lightVelocity > 0.004) {
                keepGoing = true;
            } else {
                lightVelocity = 0;
            }

            renderTvLightTransition(smoothedProgress);
        }

        if (keepGoing) {
            rafId = requestAnimationFrame(tick);
        } else {
            rafId = null;
            lastTickTime = 0;
        }
    }

    function syncScrollProgress() {
        scrollTicking = false;
        const rawProgress = (window.scrollY - sectionTop) / scrollableDist;
        const nextProgress = clamp(rawProgress, 0, 1);

        if (!mobileQuery.matches) {
            if (nextProgress < 0.68 || window.scrollY > sectionTop + scrollableDist + window.innerHeight * 0.6) {
                endSnapArmed = true;
            }
            if (isReady) {
                renderTvLightTransition(smoothedProgress);
            }
        }

        if (nextProgress === lastProgress && isReady) return;

        scrollDir = nextProgress > lastProgress ? 1 : -1;
        lastProgress = nextProgress;
        if (progressFill) progressFill.style.transform = `scaleX(${lastProgress.toFixed(4)})`;

        if (!isReady || !profile) return;
        targetFrame = progressToFrame(lastProgress);
        syncDecodeWindow(Math.round(targetFrame));
        updateBeats(lastProgress);

        // Snap ONLY after you have completely entered the pure-white light world
        if (!mobileQuery.matches && scrollDir > 0 && lastProgress >= TV_LIGHT_END && lastProgress < 0.98 && endSnapArmed) {
            snapToFinalWhiteFrame();
        }

        if (!rafId && isVisible) rafId = requestAnimationFrame(tick);
    }

    async function preloadSequence(gen) {
        const total = profile.frameCount;
        const opening = Math.min(total - 1, 8);
        const set = new Set([0, total - 1]);
        anchors.forEach((i) => set.add(i));
        for (let i = 1; i <= opening; i++) set.add(i);

        const totalPreload = set.size;
        let completed = 0;

        await decodeFrameNow(0, gen, { keep: true });
        if (gen !== generation) return;
        completed = 1;
        set.delete(0);
        if (loaderPctEl) {
            loaderPctEl.textContent = `${Math.round((completed / totalPreload) * 100)}%`;
        }

        const queue = Array.from(set).sort((a, b) => a - b);
        let cursor = 0;
        const concurrency = modeKey === "mobile" ? 3 : 4;

        async function worker() {
            while (cursor < queue.length && gen === generation) {
                if (isPageScrolling && !isVisible) {
                    await new Promise((r) => setTimeout(r, 120));
                    continue;
                }
                const idx = queue[cursor++];
                await decodeFrameNow(idx, gen, { keep: true });
                completed++;
                if (loaderPctEl && gen === generation) {
                    loaderPctEl.textContent = `${Math.round((completed / totalPreload) * 100)}%`;
                }
            }
        }

        await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
        if (gen !== generation) return;

        isReady = true;
        measureSection();
        lastProgress = clamp((window.scrollY - sectionTop) / scrollableDist, 0, 1);
        smoothedProgress = lastProgress;
        targetFrame = progressToFrame(lastProgress);
        currentFrame = targetFrame;
        section.classList.add("is-ready");
        resizeCanvas();
        drawFrame(Math.round(currentFrame));
        updateBeats(lastProgress, true);
        if (progressFill) progressFill.style.transform = `scaleX(${lastProgress.toFixed(4)})`;
        syncDecodeWindow(Math.round(targetFrame));
        startBackgroundBlobCache(gen);
    }

    function activateProfile(force = false) {
        const nextMode = selectMode();
        if (!force && nextMode === modeKey) return;

        generation++;
        const gen = generation;
        modeKey = nextMode;
        profile = nextMode === "mobile" ? mobile : desktop;
        isReady = false;
        section.classList.remove("is-ready");
        if (loaderPctEl) loaderPctEl.textContent = "0%";
        clearCaches();
        if (nextMode === "mobile") {
            resetDesktopTransformsForMobile();
        } else {
            ensureDesktopOverlays();
            currentDesktopLayout = "";
            isWhitePhaseActive = false;
            lightVelocity = 0;
            endSnapArmed = true;
        }

        const total = Math.max(1, profile.frameCount);
        const step = Math.max(1, Math.floor(total / (profile.anchorCount ?? 14)));
        anchors = new Set([0, total - 1]);
        for (let i = 0; i < total; i += step) anchors.add(i);

        if (reduced) {
            isReady = true;
            section.classList.add("is-ready");
            resizeCanvas();
            if (nextMode === "desktop") {
                smoothedProgress = 0.96;
                applyDesktopLayout("end", { instant: true });
                renderTvLightTransition(smoothedProgress);
            }
            decodeFrameNow(total - 1, gen, { keep: true }).then(() => drawFrame(total - 1));
            return;
        }

        preloadSequence(gen);
    }

    // Watch ONLY mobile menu-open (desktop search-open KEEPS light mode active)
    if (navbar && "MutationObserver" in window) {
        navMenuOpen = navbar.classList.contains("menu-open");
        new MutationObserver(() => {
            const nextMenu = navbar.classList.contains("menu-open");
            if (nextMenu !== navMenuOpen) {
                navMenuOpen = nextMenu;
                if (isReady && !mobileQuery.matches) renderTvLightTransition(smoothedProgress);
            }
        }).observe(navbar, { attributes: true, attributeFilter: ["class"] });
    }

    if ("IntersectionObserver" in window) {
        new IntersectionObserver(
            (entries) => {
                isVisible = entries[0]?.isIntersecting ?? true;
                if (isVisible && isReady) {
                    measureSection();
                    syncDecodeWindow(Math.round(targetFrame));
                    if (!rafId) rafId = requestAnimationFrame(tick);
                }
                if (isReady && !mobileQuery.matches) renderTvLightTransition(smoothedProgress);
            },
            { rootMargin: "480px 0px" }
        ).observe(section);
    }

    const locationsEl = document.getElementById("locations");
    if (locationsEl && "ResizeObserver" in window) {
        let measureRaf = 0;
        new ResizeObserver(() => {
            if (measureRaf) return;
            measureRaf = requestAnimationFrame(() => {
                measureRaf = 0;
                measureSection();
                if (isReady && !mobileQuery.matches) renderTvLightTransition(smoothedProgress);
            });
        }).observe(locationsEl);
    }

    window.addEventListener("wheel", (e) => {
        if (mobileQuery.matches || reduced) return;
        if (performance.now() < snapDetentUntil && e.deltaY > 0) {
            e.preventDefault();
        } else if (endSnapCtrl && e.deltaY < 0) {
            stopEndSnap();
        }
    }, { passive: false });

    window.addEventListener("resize", () => {
        activateProfile(false);
        measureSection();
        resizeCanvas();
        if (isReady && !reduced) {
            if (!mobileQuery.matches && currentDesktopLayout) {
                applyDesktopLayout(currentDesktopLayout, { instant: true });
            }
            syncScrollProgress();
            updateBeats(lastProgress, true);
        }
    }, { passive: true });

    measureSection();
    activateProfile(true);
    if (reduced) return;

    window.addEventListener("scroll", () => {
        isPageScrolling = true;
        clearTimeout(pageScrollIdleTimer);
        pageScrollIdleTimer = setTimeout(() => { isPageScrolling = false; }, 180);

        if (!scrollTicking) {
            scrollTicking = true;
            requestAnimationFrame(syncScrollProgress);
        }
    }, { passive: true });
}
