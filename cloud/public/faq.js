import { runHeroEntrance, initSpotlights, animateSwap } from "./motion.js?v=13";
import { icon, getSavedKioskId } from "./utils.js?v=6";

function getPayHref(tab = "") {
    const kiosk = getSavedKioskId();
    const u = new URL("/pay.html", window.location.origin);
    if (kiosk) u.searchParams.set("kiosk", kiosk);
    if (tab) u.searchParams.set("tab", tab);
    return u.pathname + u.search;
}

const FAQ_GUIDES = {
    "how-to-print": {
        kicker: "HOW TO PRINT WITH QOPY",
        title: "Four steps from phone to paper",
        steps: [
            {
                icon: "map-pin",
                title: "Choose a kiosk",
                body: "Check the campus, kiosk status, and price per page.",
            },
            {
                icon: "cloud-upload",
                title: "Upload your PDFs",
                body: "Add up to 20 PDFs (50 MB total). Customize settings per PDF or per page.",
            },
            {
                icon: "qr-code",
                title: "Review the price and pay",
                body: "Check the exact ink-based quote, then pay using our GCash Merchant QR via GCash or a supported bank.",
            },
            {
                icon: "key",
                title: "Print at the kiosk",
                body: "Tap <strong>Redeem PIN</strong>, enter your 6-digit PIN, then load your paper.",
            },
        ],
        cta: { label: "Upload PDFs", icon: "upload", href: () => getPayHref() },
    },
    pricing: {
        kicker: "INK-BASED PRICING",
        title: "How every page is priced",
        steps: [
            {
                icon: "search",
                title: "72 DPI page analysis",
                body: "Each included page is scanned individually for ink coverage before you pay.",
            },
            {
                icon: "droplet",
                title: "Light ink (< 18% coverage)",
                body: "Text docs and notes: <strong>₱2</strong> (A4/Short) or <strong>₱3</strong> (Long) in Black and White; <strong>₱5 / ₱7</strong> in Full Color.",
            },
            {
                icon: "palette",
                title: "Heavy ink (18% and above)",
                body: "Dense charts, photos, or dark slides: <strong>₱4 / ₱5</strong> in Black and White; <strong>₱10 / ₱12</strong> in Full Color.",
            },
            {
                icon: "layers",
                title: "Mixed orders priced fairly",
                body: "Set specific pages to Black and White and others to Color so you only pay color rates where needed.",
            },
        ],
        cta: { label: "See Full Pricing", icon: "arrow-right", href: () => "/#pricing" },
    },
    "custom-editing": {
        kicker: "PER-PDF AND PER-PAGE EDITING",
        title: "Tailor every file and page",
        steps: [
            {
                icon: "file-text",
                title: "One Paper Size per order",
                body: "Pick A4, Short, or Long once for the order so your paper tray stays consistent.",
            },
            {
                icon: "sliders",
                title: "Customize each PDF",
                body: "Select any PDF in your queue to set its own Color Mode, Orientation, Page Range, and Copies.",
            },
            {
                icon: "layers",
                title: "Drill into Per-Page Editing",
                body: "Override Color, Orientation, or Copies for individual pages—then exit back to PDF settings anytime.",
            },
            {
                icon: "check",
                title: "Save and switch PDFs",
                body: "Save changes on one PDF and move right to the next while watching the live Print Preview update.",
            },
        ],
        cta: { label: "Try Custom Print Setup", icon: "upload", href: () => getPayHref() },
    },
    "pdf-limit": {
        kicker: "UPLOAD LIMITS AND QUEUE",
        title: "Multi-PDF uploads made easy",
        steps: [
            {
                icon: "cloud-upload",
                title: "Up to 20 PDFs and 50 MB total",
                body: "Drop multiple files at once or add more to your queue anytime before uploading.",
            },
            {
                icon: "layers",
                title: "Reorder and merge automatically",
                body: "Use the arrows in your queue to set the exact sequence. qopy compiles everything cleanly.",
            },
            {
                icon: "file-text",
                title: "Up to 500 sheets per order",
                body: "Need fewer pages from a huge textbook? Switch to Custom pages or toggle thumbnails directly.",
            },
            {
                icon: "clock",
                title: "Auto-deleted for privacy",
                body: "Uploaded PDFs delete immediately after printing or after 30 minutes of inactivity.",
            },
        ],
        cta: { label: "Upload PDFs", icon: "upload", href: () => getPayHref() },
    },
    "bank-transfers": {
        kicker: "PAYMENT METHODS",
        title: "GCash Merchant QR and Bank Transfers",
        steps: [
            {
                icon: "gcash",
                title: "GCash (Static QR — any amount)",
                body: "Scan our GCash Merchant QR in the GCash app and enter the <strong>exact displayed amount</strong> including centavos.",
            },
            {
                icon: "bank",
                title: "Other Banks (₱10 minimum)",
                body: "Our GCash Merchant QR also accepts bank transfers from Maya, BPI, MariBank, GoTyme, and other supported banks for orders of <strong>₱10 or more</strong>.",
            },
            {
                icon: "qr-code",
                title: "Pre-filled bank transfer amount",
                body: "Choosing Other Banks generates a dynamic GCash Merchant QR with the amount pre-filled (adjusted to ₱10 if below ₱10)—just scan and confirm.",
            },
            {
                icon: "check",
                title: "Exact static QR rule",
                body: "Static GCash QR payments must be exact; overpayments have no change and short payments cannot be retrieved.",
            },
        ],
        cta: { label: "Read Payment Terms", icon: "arrow-right", href: () => "/legal.html#terms" },
    },
    "find-pin": {
        kicker: "6-DIGIT RELEASE PIN",
        title: "Where to get and use your PIN",
        steps: [
            {
                icon: "check",
                title: "Shown right after payment",
                body: "Once your GCash or bank transfer clears, your 6-digit PIN appears immediately on screen.",
            },
            {
                icon: "file-text",
                title: "Saved on your device",
                body: "Closed the tab? Open <strong>Saved Orders</strong> anytime to view your PIN and order details.",
            },
            {
                icon: "key",
                title: "Redeem at your selected kiosk",
                body: "Tap <strong>Redeem PIN</strong> on the touchscreen, enter the 6 digits, and load your paper.",
            },
        ],
        cta: { label: "Open Saved Orders", icon: "file-text", href: () => getPayHref("saved") },
    },
    "track-device": {
        kicker: "CROSS-DEVICE TRACKING",
        title: "Check status from anywhere",
        steps: [
            {
                icon: "search",
                title: "Track with your 8-character code",
                body: "Type your <strong>QPY-XXXXXXXX</strong> code on the Track Order page to see live status on any device.",
            },
            {
                icon: "key",
                title: "Use the full tracking link for PINs",
                body: "For security, release PINs only appear on the originating device or when opening the full tracking URL.",
            },
            {
                icon: "clock",
                title: "Live updates in real time",
                body: "Watch your order progress from Analyze &rarr; Pay &rarr; PIN &rarr; Print without refreshing.",
            },
        ],
        cta: { label: "Track an Order", icon: "search", href: () => getPayHref("track") },
    },
};

(function initFaq() {
    runHeroEntrance();
    initSpotlights();

    const gridEl = document.getElementById("faq-grid");
    const accordion = document.getElementById("faq-accordion");
    const stepsCard = document.getElementById("faq-steps-card");
    const guideEl = document.getElementById("faq-guide-content");
    if (!accordion || !stepsCard || !guideEl) return;

    const items = Array.from(accordion.querySelectorAll(".faq-item"));
    let activeKey = null;

    function setItemOpen(item, open) {
        const trigger = item.querySelector(".faq-trigger");
        const panel = item.querySelector(".faq-panel");
        if (!trigger || !panel) return;
        item.classList.toggle("is-open", open);
        item.classList.toggle("is-selected", open);
        trigger.setAttribute("aria-expanded", String(open));
        panel.hidden = !open;
    }

    function renderGuide(key) {
        const data = FAQ_GUIDES[key];
        if (!data) return;
        const wasHidden = stepsCard.hidden;

        const stepsHtml = data.steps
            .map(
                (step) => `
                <li class="faq-step-item">
                    <span class="stage-timeline-icon">${icon(step.icon, "icon-btn")}</span>
                    <div>
                        <h3>${step.title}</h3>
                        <p>${step.body}</p>
                    </div>
                </li>`
            )
            .join("");

        guideEl.innerHTML = `
            <div class="faq-guide-head">
                <span class="faq-guide-kicker">${data.kicker}</span>
                <h2>${data.title}</h2>
            </div>
            <ol class="faq-steps-timeline">${stepsHtml}</ol>
            <a href="${data.cta.href()}" class="hero-btn-primary faq-upload-btn">
                ${icon(data.cta.icon, "icon-btn")}
                <span>${data.cta.label}</span>
            </a>
        `;

        if (wasHidden) {
            gridEl?.classList.remove("is-single");
            stepsCard.hidden = false;
            animateSwap(stepsCard, 1);
        } else {
            animateSwap(guideEl, 1);
        }
    }

    // Ensure all dropdowns start closed and explanation card stays hidden on initial load
    items.forEach((item) => setItemOpen(item, false));
    stepsCard.hidden = true;
    gridEl?.classList.add("is-single");

    accordion.addEventListener("click", (e) => {
        const trigger = e.target.closest(".faq-trigger");
        if (!trigger) return;
        const item = trigger.closest(".faq-item");
        if (!item) return;

        const key = item.dataset.faqKey;
        if (!key || key === activeKey) {
            return;
        }

        activeKey = key;
        items.forEach((other) => setItemOpen(other, other === item));
        renderGuide(key);
    });
})();
