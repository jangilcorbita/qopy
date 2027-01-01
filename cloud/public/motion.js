const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const SUPPORTS_LINEAR = typeof CSS !== "undefined" && CSS.supports("animation-timing-function", "linear(0, 1)");
const HAS_WAAPI = typeof Element.prototype.animate === "function";
const MOTION_CDN_URL = "https://cdn.jsdelivr.net/npm/motion@15.0.3/+esm";

let motionLibPromise = null;

export function loadMotion() {
    if (REDUCED) return Promise.resolve(null);
    if (!motionLibPromise) {
        motionLibPromise = import(MOTION_CDN_URL).catch(() => null);
    }
    return motionLibPromise;
}

export function buildSpringCurve({ stiffness = 320, damping = 26, mass = 1, duration = 680 } = {}) {
    if (!SUPPORTS_LINEAR) return "cubic-bezier(0.22, 1, 0.36, 1)";
    const w0 = Math.sqrt(stiffness / mass);
    const zeta = damping / (2 * Math.sqrt(stiffness * mass));
    const samples = 48;
    const pts = [];

    for (let i = 0; i <= samples; i++) {
        const t = (i / samples) * (duration / 1000);
        let x;
        if (zeta < 1) {
            const wd = w0 * Math.sqrt(1 - zeta * zeta);
            const env = Math.exp(-zeta * w0 * t);
            x = 1 - env * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t));
        } else {
            const env = Math.exp(-w0 * t);
            x = 1 - env * (1 + w0 * t);
        }
        pts.push(i === samples ? "1" : x.toFixed(4));
    }
    return `linear(${pts.join(", ")})`;
}

export const SPRING_SNAPPY = buildSpringCurve({ stiffness: 420, damping: 32, duration: 480 });
export const SPRING_SMOOTH = buildSpringCurve({ stiffness: 260, damping: 24, duration: 700 });
export const SPRING_CONTAINED = buildSpringCurve({ stiffness: 480, damping: 44, duration: 360 });

function playReveal(el, fromTransform, delay = 0) {
    el.style.opacity = "";
    if (!HAS_WAAPI) return;
    el.animate(
        [
            { opacity: 0, transform: fromTransform },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
        ],
        { duration: 660, delay, easing: SPRING_SMOOTH, fill: "backwards" }
    );
}

export async function animateOverlayEnter(overlayEl, staggerItems = [], { lineEl = null } = {}) {
    if (!overlayEl || REDUCED) return;
    const mod = await loadMotion();
    if (mod?.animate) {
        try {
            mod.animate(
                overlayEl,
                { opacity: [0, 1], y: [-14, 0] },
                { type: "spring", stiffness: 360, damping: 34, mass: 0.9 }
            );
            if (lineEl) {
                mod.animate(
                    lineEl,
                    { scaleX: [0, 1], opacity: [0.4, 1] },
                    { type: "spring", stiffness: 340, damping: 34, delay: 0.06 }
                );
            }
            if (staggerItems.length) {
                mod.animate(
                    staggerItems,
                    { opacity: [0, 1], y: [14, 0] },
                    {
                        type: "spring",
                        stiffness: 380,
                        damping: 34,
                        delay: typeof mod.stagger === "function" ? mod.stagger(0.04, { startDelay: 0.05 }) : 0.06,
                    }
                );
            }
            return;
        } catch { }
    }

    if (!HAS_WAAPI) return;
    overlayEl.animate(
        [
            { opacity: 0, transform: "translate3d(0, -12px, 0)" },
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 360, easing: SPRING_SNAPPY, fill: "both" }
    );
    if (lineEl) {
        lineEl.animate(
            [
                { transform: "scaleX(0)", opacity: 0.4 },
                { transform: "scaleX(1)", opacity: 1 },
            ],
            { duration: 420, delay: 50, easing: SPRING_SNAPPY, fill: "forwards" }
        );
    }
    staggerItems.forEach((item, idx) => {
        item.animate(
            [
                { opacity: 0, transform: "translate3d(0, 12px, 0)" },
                { opacity: 1, transform: "translate3d(0, 0, 0)" },
            ],
            { duration: 340, delay: 50 + Math.min(idx * 40, 260), easing: SPRING_SNAPPY, fill: "both" }
        );
    });
}

export async function animateOverlayExit(overlayEl) {
    if (!overlayEl || REDUCED) return;
    const mod = await loadMotion();
    if (mod?.animate) {
        try {
            const ctrl = mod.animate(
                overlayEl,
                { opacity: [1, 0], y: [0, -10] },
                { duration: 0.2, ease: [0.4, 0, 1, 1] }
            );
            if (ctrl?.finished) await ctrl.finished;
            return;
        } catch { }
    }
    if (!HAS_WAAPI) return;
    const anim = overlayEl.animate(
        [
            { opacity: 1, transform: "translate3d(0, 0, 0)" },
            { opacity: 0, transform: "translate3d(0, -10px, 0)" },
        ],
        { duration: 190, easing: "ease-in", fill: "forwards" }
    );
    await anim.finished.catch(() => { });
}

export function runHeroEntrance() {
    const els = Array.from(document.querySelectorAll("[data-motion='hero']"));
    if (!els.length || REDUCED || !HAS_WAAPI) return;

    els.forEach((el, i) => {
        const delay = Number(el.dataset.delay ?? i * 65);
        el.animate(
            [
                { opacity: 0, transform: "translate3d(0, 18px, 0) scale(0.985)" },
                { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
            ],
            { duration: 660, delay, easing: SPRING_SMOOTH, fill: "backwards" }
        );
    });
}

export function initScrollReveals() {
    const sections = Array.from(document.querySelectorAll("[data-motion='reveal']"));
    if (!sections.length || REDUCED || !("IntersectionObserver" in window)) return;

    const io = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const section = entry.target;
                io.unobserve(section);

                const head = section.querySelector(".section-head");
                const items = Array.from(section.querySelectorAll("[data-motion='stagger-item']"));
                const dir = section.querySelector(".kiosk-directory");
                const mapShell = section.querySelector(".map-shell");

                if (head) playReveal(head, "translate3d(0, 18px, 0)", 0);
                items.forEach((el, idx) => {
                    playReveal(el, "translate3d(0, 24px, 0) scale(0.97)", 60 + idx * 70);
                });
                if (dir) playReveal(dir, "translate3d(-16px, 0, 0)", 70);
                if (mapShell) playReveal(mapShell, "translate3d(16px, 0, 0) scale(0.985)", 130);
            }
        },
        { threshold: 0.1, rootMargin: "0px 0px -32px 0px" }
    );

    const vh = window.innerHeight || 800;
    sections.forEach((section) => {
        if (section.getBoundingClientRect().top <= vh * 0.92) return;
        const head = section.querySelector(".section-head");
        const items = section.querySelectorAll("[data-motion='stagger-item']");
        const dir = section.querySelector(".kiosk-directory");
        const mapShell = section.querySelector(".map-shell");

        if (head) head.style.opacity = "0";
        items.forEach((el) => { el.style.opacity = "0"; });
        if (dir) dir.style.opacity = "0";
        if (mapShell) mapShell.style.opacity = "0";

        io.observe(section);
    });
}

export function initWorkflowRail() {
    const section = document.getElementById("how-it-works");
    const railFill = document.getElementById("workflow-rail-fill");
    if (!section || !railFill) return;

    const cards = Array.from(section.querySelectorAll(".feature-card"));

    if (REDUCED) {
        railFill.style.transform = "scaleX(1)";
        cards.forEach((c) => c.classList.add("is-lit"));
        return;
    }

    let sectionTop = 0;
    let sectionHeight = 1;
    let vh = window.innerHeight || 1;
    let inRange = true;
    let ticking = false;
    let lastP = -1;

    const measure = () => {
        const rect = section.getBoundingClientRect();
        sectionTop = rect.top + window.scrollY;
        sectionHeight = rect.height;
        vh = window.innerHeight || 1;
    };

    const update = () => {
        ticking = false;
        const startY = sectionTop - vh * 0.85;
        const span = Math.max(1, vh * 0.43 + sectionHeight * 0.5);
        const p = Math.max(0, Math.min(1, (window.scrollY - startY) / span));
        if (p === lastP) return;
        lastP = p;

        railFill.style.transform = `scaleX(${p.toFixed(4)})`;
        cards.forEach((card, idx) => {
            const threshold = (idx + 0.35) / Math.max(1, cards.length);
            card.classList.toggle("is-lit", p >= threshold);
        });
    };

    if ("IntersectionObserver" in window) {
        new IntersectionObserver(
            (entries) => {
                inRange = entries[0]?.isIntersecting ?? true;
                if (inRange) {
                    measure();
                    update();
                }
            },
            { rootMargin: "200px 0px" }
        ).observe(section);
    }

    window.addEventListener("scroll", () => {
        if (!inRange || ticking) return;
        ticking = true;
        requestAnimationFrame(update);
    }, { passive: true });

    window.addEventListener("resize", () => {
        measure();
        update();
    }, { passive: true });

    measure();
    update();
}

export function moveTabIndicator(indicatorEl, activeBtn, instant = false) {
    if (!indicatorEl || !activeBtn) return;
    const x = activeBtn.offsetLeft;
    const w = activeBtn.offsetWidth;
    if (w <= 0) return;

    const targetTransform = `translateX(${x}px)`;
    const alreadyAligned =
        Math.abs(parseFloat(indicatorEl.style.width || "0") - w) < 0.5 &&
        indicatorEl.style.transform === targetTransform;

    if (instant && alreadyAligned) return;

    if (typeof indicatorEl.getAnimations === "function") {
        indicatorEl.getAnimations().forEach((anim) => anim.cancel());
    }

    if (instant || REDUCED || !HAS_WAAPI) {
        indicatorEl.style.width = `${w}px`;
        indicatorEl.style.transform = targetTransform;
        return;
    }

    const prevRect = indicatorEl.getBoundingClientRect();
    const parentRect = indicatorEl.parentElement.getBoundingClientRect();
    const fromW = prevRect.width > 0 ? Math.min(prevRect.width, parentRect.width) : w;
    const rawFromX = prevRect.width > 0 ? prevRect.left - parentRect.left : x;
    const fromX = Math.max(0, Math.min(rawFromX, Math.max(0, parentRect.width - fromW)));

    indicatorEl.style.width = `${w}px`;
    indicatorEl.style.transform = targetTransform;

    if (Math.abs(fromX - x) < 0.5 && Math.abs(fromW - w) < 0.5) return;

    indicatorEl.animate(
        [
            { transform: `translateX(${fromX}px)`, width: `${fromW}px` },
            { transform: targetTransform, width: `${w}px` },
        ],
        { duration: 360, easing: SPRING_CONTAINED }
    );
}


export function pulseNumber(el) {
    if (!el || REDUCED || !HAS_WAAPI) return;
    el.animate(
        [
            { transform: "translateY(4px) scale(0.94)", opacity: 0.6 },
            { transform: "translateY(0) scale(1)", opacity: 1 },
        ],
        { duration: 300, easing: SPRING_SNAPPY }
    );
}

export function animateFileRows(container) {
    if (!container || REDUCED || !HAS_WAAPI) return;
    container.querySelectorAll(".file-item").forEach((item, idx) => {
        item.animate(
            [
                { opacity: 0, transform: "translateY(-6px) scale(0.985)" },
                { opacity: 1, transform: "translateY(0) scale(1)" },
            ],
            { duration: 280, delay: Math.min(idx * 35, 160), easing: SPRING_SNAPPY }
        );
    });
}

export function animateSwap(el, direction = 1) {
    if (!el || REDUCED || !HAS_WAAPI) return;
    el.animate(
        [
            { opacity: 0, transform: `translateY(${direction * 10}px) scale(0.985)` },
            { opacity: 1, transform: "translateY(0) scale(1)" },
        ],
        { duration: 360, easing: SPRING_SNAPPY }
    );
}

export function initSpotlights() {
    if (REDUCED || window.matchMedia("(pointer: coarse)").matches) return;
    document.querySelectorAll(".spotlight-card").forEach((card) => {
        let raf = 0;
        let lastEvent = null;
        card.addEventListener(
            "pointermove",
            (e) => {
                lastEvent = e;
                if (raf) return;
                raf = requestAnimationFrame(() => {
                    raf = 0;
                    const r = card.getBoundingClientRect();
                    card.style.setProperty("--mx", `${lastEvent.clientX - r.left}px`);
                    card.style.setProperty("--my", `${lastEvent.clientY - r.top}px`);
                });
            },
            { passive: true }
        );
    });
}
