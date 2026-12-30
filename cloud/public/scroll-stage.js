import { scroll } from "https://cdn.jsdelivr.net/npm/motion@15.0.3/+esm";

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function sampleCornerHex(bitmap) {
    try {
        const probe = document.createElement("canvas");
        probe.width = 4;
        probe.height = 4;
        const pctx = probe.getContext("2d", { willReadFrequently: true });
        pctx.drawImage(bitmap, 0, 0, 4, 4, 0, 0, 4, 4);
        const { data } = pctx.getImageData(1, 1, 1, 1);
        return `#${[data[0], data[1], data[2]].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    } catch {
        return null;
    }
}

export function initScrollStage({
    sectionId = "hardware-showcase",
    bgColor = "auto",
    mobileBreakpoint = 768,
    desktop = {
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
    mobile = {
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
} = {}) {
    const section = document.getElementById(sectionId);
    const canvas = document.getElementById("stage-canvas");
    const progressFill = document.getElementById("stage-progress-fill");
    const loaderPctEl = document.getElementById("stage-loader-pct");
    const ctaBtn = document.getElementById("stage-cta-btn");
    const mobileStepEl = document.getElementById("stage-mobile-step");
    const mobileDots = Array.from(document.querySelectorAll(".mobile-dot"));
    const beats = Array.from(document.querySelectorAll(".stage-beat"));
    if (!section || !canvas) return;

    const ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mobileQuery = window.matchMedia(`(max-width: ${mobileBreakpoint}px)`);

    let activeBg = bgColor === "auto" ? "#000000" : bgColor;
    let bgMatched = bgColor !== "auto";
    section.style.setProperty("--stage-bg", activeBg);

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
    const MAX_CONCURRENT_DECODES = 2;

    let anchors = new Set();
    const beatState = beats.map(() => ({ opacity: -1, interactive: false }));
    let lastActiveMobileBeat = -1;

    let isReady = false;
    let isVisible = true;
    let isScrolling = false;
    let scrollIdleTimer = null;
    let lastProgress = 0;
    let targetFrame = 0;
    let currentFrame = 0;
    let lastDrawnIndex = -1;
    let lastSyncedCenter = -1;
    let scrollDir = 1;
    let rafId = null;
    let lastTickTime = 0;

    function selectMode() {
        return mobileQuery.matches ? "mobile" : "desktop";
    }

    function frameUrl(prof, idx) {
        const num = String(idx + 1).padStart(prof.pad ?? 4, "0");
        return `${prof.folder}/${prof.prefix ?? "frame_"}${num}.${prof.ext ?? "jpg"}`;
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

    function resizeCanvas() {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;

        const nextW = Math.max(1, Math.min(1920, Math.round(rect.width * dpr)));
        const nextH = Math.max(1, Math.min(1080, Math.round(rect.height * dpr)));
        if (canvas.width === nextW && canvas.height === nextH) return;

        canvas.width = nextW;
        canvas.height = nextH;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "medium";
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
        const scale = profile.fit === "cover"
            ? Math.max(cw / bmp.width, ch / bmp.height)
            : Math.min(cw / bmp.width, ch / bmp.height);
        const dw = Math.round(bmp.width * scale);
        const dh = Math.round(bmp.height * scale);
        const dx = Math.round((cw - dw) / 2);
        const dy = Math.round((ch - dh) / 2);

        if (dw < cw || dh < ch) {
            ctx.fillStyle = activeBg;
            ctx.fillRect(0, 0, cw, ch);
        }
        ctx.drawImage(bmp, dx, dy, dw, dh);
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

            if (!bgMatched) {
                const sampled = sampleCornerHex(bmp);
                if (sampled) {
                    activeBg = sampled;
                    section.style.setProperty("--stage-bg", activeBg);
                }
                bgMatched = true;
            }

            const ahead = profile.lookahead ?? 14;
            const dist = Math.abs(idx - Math.round(targetFrame));
            if (!keep && !anchors.has(idx) && dist > ahead + 8) {
                bmp.close();
                return false;
            }

            bitmaps.set(idx, bmp);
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
        while (activeDecodes < MAX_CONCURRENT_DECODES && decodeQueue.length > 0 && gen === generation) {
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
        const minIdx = clamp(scrollDir > 0 ? center - behind : center - ahead, 0, profile.frameCount - 1);
        const maxIdx = clamp(scrollDir > 0 ? center + ahead : center + behind, 0, profile.frameCount - 1);
        const gen = generation;

        for (const [idx, bmp] of bitmaps.entries()) {
            if (anchors.has(idx) || idx === lastDrawnIndex) continue;
            if (idx < minIdx - 4 || idx > maxIdx + 4) {
                try { bmp.close(); } catch { }
                bitmaps.delete(idx);
            }
        }

        decodeQueue.length = 0;
        queuedSet.clear();

        const enqueue = (i) => {
            if (i < 0 || i >= profile.frameCount) return;
            if (bitmaps.has(i) || decoding.has(i) || queuedSet.has(i)) return;
            queuedSet.add(i);
            decodeQueue.push(i);
        };

        enqueue(center);
        for (let step = 1; step <= ahead; step++) {
            enqueue(center + step * scrollDir);
            if (step <= behind) enqueue(center - step * scrollDir);
        }

        drainDecodeQueue(gen);
    }

    function startBackgroundBlobCache(gen) {
        if (!profile) return;
        const total = profile.frameCount;
        const missing = [];
        for (let i = 0; i < total; i++) {
            if (!blobs.has(i)) missing.push(i);
        }
        if (!missing.length) return;

        let cursor = 0;
        const concurrency = modeKey === "mobile" ? 2 : 3;

        async function worker() {
            while (cursor < missing.length && gen === generation) {
                if (isScrolling) {
                    await new Promise((r) => setTimeout(r, 120));
                    continue;
                }
                const idx = missing[cursor++];
                if (blobs.has(idx) || fetchingBlobs.has(idx)) continue;
                await fetchBlob(idx, gen, "low");
            }
        }

        for (let i = 0; i < concurrency; i++) worker();
    }

    function updateBeats(progress, force = false) {
        const isMobileLayout = mobileQuery.matches;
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

            if (isMobileLayout) {
                beat.style.transform = `translate3d(-50%, calc(-50% + ${shiftY.toFixed(1)}px), 0) scale(${scale.toFixed(3)})`;
            } else if (beat.classList.contains("beat-center")) {
                beat.style.transform = `translate3d(-50%, ${shiftY.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
            } else {
                beat.style.transform = `translate3d(0, calc(-50% + ${shiftY.toFixed(1)}px), 0) scale(${scale.toFixed(3)})`;
            }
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

        const diff = targetFrame - currentFrame;
        if (Math.abs(diff) < 0.04) {
            currentFrame = targetFrame;
            drawFrame(Math.round(currentFrame));
            rafId = null;
            lastTickTime = 0;
            return;
        }

        currentFrame += diff * (1 - Math.exp(-18 * dt));
        drawFrame(Math.round(currentFrame));
        rafId = requestAnimationFrame(tick);
    }

    async function preloadSequence(gen) {
        const total = profile.frameCount;
        const opening = Math.min(total - 1, (profile.lookahead ?? 14) + 2);
        const set = new Set([0, total - 1]);
        anchors.forEach((i) => set.add(i));
        for (let i = 1; i <= opening; i++) set.add(i);

        const queue = Array.from(set).sort((a, b) => a - b);
        let completed = 0;
        let cursor = 0;
        const concurrency = modeKey === "mobile" ? 3 : 4;

        async function worker() {
            while (cursor < queue.length && gen === generation) {
                const idx = queue[cursor++];
                await decodeFrameNow(idx, gen, { keep: true });
                completed++;
                if (loaderPctEl && gen === generation) {
                    loaderPctEl.textContent = `${Math.round((completed / queue.length) * 100)}%`;
                }
            }
        }

        await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
        if (gen !== generation) return;

        isReady = true;
        targetFrame = lastProgress * (profile.frameCount - 1);
        currentFrame = targetFrame;
        section.classList.add("is-ready");
        resizeCanvas();
        drawFrame(Math.round(currentFrame));
        updateBeats(lastProgress, true);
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

        const total = Math.max(1, profile.frameCount);
        const step = Math.max(1, Math.floor(total / (profile.anchorCount ?? 14)));
        anchors = new Set([0, total - 1]);
        for (let i = 0; i < total; i += step) anchors.add(i);

        if (reduced) {
            isReady = true;
            section.classList.add("is-ready");
            resizeCanvas();
            decodeFrameNow(total - 1, gen, { keep: true }).then(() => drawFrame(total - 1));
            return;
        }

        preloadSequence(gen);
    }

    ctaBtn?.addEventListener("click", (e) => {
        e.preventDefault();
        document.getElementById("kiosk-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    if ("IntersectionObserver" in window) {
        new IntersectionObserver(
            (entries) => {
                isVisible = entries[0]?.isIntersecting ?? true;
                if (isVisible && isReady) {
                    syncDecodeWindow(Math.round(targetFrame));
                    if (!rafId) rafId = requestAnimationFrame(tick);
                }
            },
            { rootMargin: "320px 0px" }
        ).observe(section);
    }

    window.addEventListener("resize", () => {
        activateProfile(false);
        resizeCanvas();
        if (isReady && !reduced) updateBeats(lastProgress, true);
    });

    activateProfile(true);
    if (reduced) return;

    scroll(
        (progress) => {
            lastProgress = clamp(progress, 0, 1);
            if (progressFill) progressFill.style.transform = `scaleX(${lastProgress.toFixed(4)})`;

            isScrolling = true;
            clearTimeout(scrollIdleTimer);
            scrollIdleTimer = setTimeout(() => { isScrolling = false; }, 140);

            if (!isReady || !profile) return;
            const nextTarget = lastProgress * (profile.frameCount - 1);
            if (Math.abs(nextTarget - targetFrame) > 0.01) {
                scrollDir = nextTarget > targetFrame ? 1 : -1;
            }
            targetFrame = nextTarget;
            syncDecodeWindow(Math.round(targetFrame));
            updateBeats(lastProgress);
            if (!rafId && isVisible) rafId = requestAnimationFrame(tick);
        },
        { target: section, offset: ["start start", "end end"] }
    );
}