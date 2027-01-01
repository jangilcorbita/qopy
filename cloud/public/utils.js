export const RATES = {
    bw: { light: { a4: 2, short: 2, long: 3 }, heavy: { a4: 4, short: 4, long: 5 } },
    color: { light: { a4: 5, short: 5, long: 7 }, heavy: { a4: 10, short: 10, long: 12 } },
};

export const SELECTED_KIOSK_KEY = "qopy_selected_kiosk_v1";

export const icon = (name, cls = "icon-sm") =>
    `<svg class="icon ${cls}" aria-hidden="true"><use href="/icons/icons.svg?v=7#${name}"></use></svg>`;

export const escapeHtml = (s) =>
    String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

export const cleanLabel = (s) => String(s || "").replace(/\s*·\s*/g, ", ");

export const getSavedKioskId = () => {
    try { return localStorage.getItem(SELECTED_KIOSK_KEY) || ""; } catch { return ""; }
};

export const saveKioskId = (id) => {
    try { localStorage.setItem(SELECTED_KIOSK_KEY, id); } catch { }
};

export const formatBytes = (b, { emptyZero = false } = {}) => {
    const n = Number(b || 0);
    if (emptyZero && !n) return "";
    return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
};
