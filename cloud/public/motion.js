import { scroll } from "https://cdn.jsdelivr.net/npm/motion@15.0.3/+esm";

const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const SUPPORTS_LINEAR = typeof CSS !== "undefined" && CSS.supports("animation-timing-function", "linear(0, 1)");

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

export const SPRING_SNAPPY = buildSpringCurve({ stiffness: 420, damping: 30, duration: 520 });
export const SPRING_SMOOTH = buildSpringCurve({ stiffness: 260, damping: 24, duration: 720 });
export const SPRING_BOUNCY = buildSpringCurve({ stiffness: 360, damping: 20, duration: 680 });

export function runHeroEntrance() {
    const els = Array.from(document.querySelectorAll("[data-motion='hero']"));
    if (REDUCED) {
        els.forEach((el) => { el.style.opacity = "1"; el.style.transform = "none"; el.style.filter = "none"; });
        return;
    }

    els.forEach((el, i) => {
        const delay = Number(el.dataset.delay ?? i * 65);
        el.animate(
            [
                { opacity: 0, transform: "translateY(18px) scale(0.99)", filter: "blur(4px)" },
                { opacity: 1, transform: "translateY(0) scale(1)", filter: "blur(0px)" },
            ],
            { duration: 680, delay, easing: SPRING_SMOOTH, fill: "forwards" }
        );
    });
}

export function initScrollReveals() {
    const targets = Array.from(document.querySelectorAll("[data-motion='reveal']"));
    if (!targets.length) return;

    if (REDUCED || typeof IntersectionObserver === "undefined") {
        targets.forEach((el) => { el.style.opacity = "1"; el.style.transform = "none"; });
        return;
    }

    const io = new IntersectionObserver(
        (entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                const el = entry.target;
                io.unobserve(el);

                const children = el.querySelectorAll("[data-motion='stagger-item']");
                if (children.length) {
                    el.style.opacity = "1";
                    children.forEach((child, idx) => {
                        child.animate(
                            [
                                { opacity: 0, transform: "translateY(22px) scale(0.98)" },
                                { opacity: 1, transform: "translateY(0) scale(1)" },
                            ],
                            { duration: 640, delay: idx * 75, easing: SPRING_SMOOTH, fill: "forwards" }
                        );
                    });
                } else {
                    el.animate(
                        [
                            { opacity: 0, transform: "translateY(20px)" },
                            { opacity: 1, transform: "translateY(0)" },
                        ],
                        { duration: 640, easing: SPRING_SMOOTH, fill: "forwards" }
                    );
                }
            });
        },
        { threshold: 0.14, rootMargin: "0px 0px -40px 0px" }
    );

    targets.forEach((el) => io.observe(el));
}

export function initWorkflowRail() {
    const section = document.getElementById("how-it-works");
    const railFill = document.getElementById("workflow-rail-fill");
    if (!section || !railFill) return;

    if (REDUCED) {
        railFill.style.transform = "scaleX(1)";
        return;
    }

    scroll(
        (progress) => {
            const p = Math.max(0, Math.min(1, progress));
            railFill.style.transform = `scaleX(${p.toFixed(4)})`;
        },
        { target: section, offset: ["start 82%", "center 45%"] }
    );
}

export function moveTabIndicator(indicatorEl, activeBtn, instant = false) {
    if (!indicatorEl || !activeBtn) return;
    const x = activeBtn.offsetLeft;
    const w = activeBtn.offsetWidth;

    if (instant || REDUCED) {
        indicatorEl.style.width = `${w}px`;
        indicatorEl.style.transform = `translateX(${x}px)`;
        return;
    }

    const prevRect = indicatorEl.getBoundingClientRect();
    const parentRect = indicatorEl.parentElement.getBoundingClientRect();
    const fromX = prevRect.width > 0 ? prevRect.left - parentRect.left : x;
    const fromW = prevRect.width > 0 ? prevRect.width : w;

    indicatorEl.style.width = `${w}px`;
    indicatorEl.style.transform = `translateX(${x}px)`;

    indicatorEl.animate(
        [
            { transform: `translateX(${fromX}px)`, width: `${fromW}px` },
            { transform: `translateX(${x}px)`, width: `${w}px` },
        ],
        { duration: 460, easing: SPRING_BOUNCY }
    );
}

export function moveNavIndicator(indicatorEl, activeLink, instant = false) {
    if (!indicatorEl) return;
    if (!activeLink) {
        indicatorEl.style.opacity = "0";
        return;
    }

    const x = activeLink.offsetLeft;
    const w = activeLink.offsetWidth;
    const wasHidden = indicatorEl.style.opacity !== "1";

    indicatorEl.style.opacity = "1";
    if (instant || REDUCED || wasHidden) {
        indicatorEl.style.width = `${w}px`;
        indicatorEl.style.transform = `translateX(${x}px)`;
        return;
    }

    const prevRect = indicatorEl.getBoundingClientRect();
    const parentRect = indicatorEl.parentElement.getBoundingClientRect();
    const fromX = prevRect.width > 0 ? prevRect.left - parentRect.left : x;
    const fromW = prevRect.width > 0 ? prevRect.width : w;

    indicatorEl.style.width = `${w}px`;
    indicatorEl.style.transform = `translateX(${x}px)`;

    indicatorEl.animate(
        [
            { transform: `translateX(${fromX}px)`, width: `${fromW}px` },
            { transform: `translateX(${x}px)`, width: `${w}px` },
        ],
        { duration: 440, easing: SPRING_SNAPPY }
    );
}

export function pulseNumber(el) {
    if (!el || REDUCED) return;
    el.animate(
        [
            { transform: "translateY(4px) scale(0.94)", opacity: 0.6 },
            { transform: "translateY(0) scale(1)", opacity: 1 },
        ],
        { duration: 320, easing: SPRING_SNAPPY }
    );
}

export function animateFileRows(container) {
    if (!container || REDUCED) return;
    const items = container.querySelectorAll(".file-item");
    items.forEach((item, idx) => {
        item.animate(
            [
                { opacity: 0, transform: "translateY(-6px) scale(0.985)" },
                { opacity: 1, transform: "translateY(0) scale(1)" },
            ],
            { duration: 300, delay: Math.min(idx * 35, 180), easing: SPRING_SNAPPY }
        );
    });
}

export function animateSwap(el, direction = 1) {
    if (!el || REDUCED) return;
    el.animate(
        [
            { opacity: 0, transform: `translateY(${direction * 10}px) scale(0.985)` },
            { opacity: 1, transform: "translateY(0) scale(1)" },
        ],
        { duration: 420, easing: SPRING_SNAPPY }
    );
}

export function initSpotlights() {
    if (REDUCED || window.matchMedia("(pointer: coarse)").matches) return;
    document.querySelectorAll(".spotlight-card").forEach((card) => {
        card.addEventListener("pointermove", (e) => {
            const r = card.getBoundingClientRect();
            card.style.setProperty("--mx", `${e.clientX - r.left}px`);
            card.style.setProperty("--my", `${e.clientY - r.top}px`);
        });
    });
}