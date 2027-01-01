const HISTORY_KEY = "qopy_order_history_v2";
const LEGACY_RECENT_KEY = "qopy_recent_orders_v1";
const PREVIEW_DB_NAME = "qopy_order_previews_v1";
const PREVIEW_STORE = "previews";

export const MAX_STORED_ORDERS = 25;
export const MAX_STORED_PREVIEWS = 12;
export const MAX_PREVIEW_BYTES = 15 * 1024 * 1024;

export const ORDER_CATEGORIES = [
    { key: "all", label: "All Orders" },
    { key: "to_pay", label: "To Pay" },
    { key: "to_print", label: "To Print" },
    { key: "completed", label: "Completed" },
];

const TO_PAY_STATUSES = new Set(["pricing", "pricing_in_progress", "awaiting_payment"]);
const TO_PRINT_STATUSES = new Set(["paid", "printing", "paused"]);
export const TERMINAL_ORDER_STATUSES = new Set(["done", "expired", "pricing_failed", "cancelled"]);

let previewDbPromise = null;

export function getOrderCategory(status) {
    const s = String(status || "").toLowerCase();
    if (TO_PAY_STATUSES.has(s)) return "to_pay";
    if (TO_PRINT_STATUSES.has(s)) return "to_print";
    return "completed";
}

export function getOrderStorageKey(order) {
    if (!order) return "";
    if (order.order_id) return String(order.order_id).toLowerCase();
    if (order.order_code) return `code:${String(order.order_code).replace(/^qpy-/i, "").toUpperCase()}`;
    return "";
}

export function getOrderModifiedTime(order) {
    if (!order) return 0;
    return Number(order.updated_at || order.created_at || order.saved_at || 0);
}

function sortByRecentModified(list) {
    return [...list].sort((a, b) => getOrderModifiedTime(b) - getOrderModifiedTime(a));
}

function normalizeCode(order) {
    if (order.order_code) return String(order.order_code).replace(/^qpy-/i, "").toUpperCase();
    if (order.order_id) return String(order.order_id).slice(0, 8).toUpperCase();
    return "";
}

function sameStringArray(a, b) {
    const arrA = Array.isArray(a) ? a : [];
    const arrB = Array.isArray(b) ? b : [];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) {
        if (arrA[i] !== arrB[i]) return false;
    }
    return true;
}

function hasMeaningfulChange(existing, next) {
    const keys = [
        "status",
        "kiosk_id",
        "kiosk_name",
        "payment_method",
        "amount_due",
        "pages",
        "light_pages",
        "heavy_pages",
        "sheets_needed",
        "pin",
        "error_message",
        "color_mode",
        "paper_size",
        "copies",
        "orientation",
        "page_range_mode",
        "page_range_text",
        "modified_from",
        "is_mixed_color",
    ];
    for (const k of keys) {
        if (existing[k] !== next[k]) return true;
    }
    if (!sameStringArray(existing.filenames, next.filenames)) return true;
    return false;
}

function migrateLegacyRecent() {
    try {
        const raw = localStorage.getItem(LEGACY_RECENT_KEY);
        if (!raw) return [];
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return [];
        const migrated = list
            .filter((x) => x && (x.order_id || x.order_code))
            .map((x) => ({
                order_id: x.order_id || null,
                order_code: normalizeCode(x),
                kiosk_id: x.kiosk_id || null,
                kiosk_name: x.kiosk_name || "",
                kiosk_location: "",
                status: x.status || "awaiting_payment",
                filenames: Array.isArray(x.filenames) ? x.filenames : [],
                file_count: Array.isArray(x.filenames) ? x.filenames.length : 0,
                total_bytes: 0,
                color_mode: "bw",
                paper_size: "a4",
                copies: 1,
                orientation: "portrait",
                page_range_mode: "all",
                page_range_text: "",
                source_total_pages: 0,
                selected_page_count: 0,
                pages: 0,
                light_pages: 0,
                heavy_pages: 0,
                sheets_needed: 0,
                amount_due: 0,
                amount_str: "",
                payment_method: null,
                pin: null,
                error_message: null,
                has_preview: false,
                has_source_files: false,
                preview_thumb: "",
                modified_from: "",
                created_at: Number(x.saved_at || Date.now()),
                saved_at: Number(x.saved_at || Date.now()),
                updated_at: Number(x.saved_at || Date.now()),
            }));
        saveOrderList(migrated);
        localStorage.removeItem(LEGACY_RECENT_KEY);
        return sortByRecentModified(migrated);
    } catch {
        return [];
    }
}

function emitOrderHistoryChange(count) {
    try {
        window.dispatchEvent(new CustomEvent("qopy:orders-updated", { detail: { count } }));
    } catch { }
}

function saveOrderList(list) {
    const trimmed = sortByRecentModified(list).slice(0, MAX_STORED_ORDERS);
    try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
        emitOrderHistoryChange(trimmed.length);
        return;
    } catch {
        const stripped = trimmed.map((item, idx) =>
            idx >= 4 ? { ...item, preview_thumb: "" } : item
        );
        try {
            localStorage.setItem(HISTORY_KEY, JSON.stringify(stripped));
        } catch {
            const lean = trimmed.map((item) => ({ ...item, preview_thumb: "" }));
            try { localStorage.setItem(HISTORY_KEY, JSON.stringify(lean)); } catch { }
        }
        emitOrderHistoryChange(trimmed.length);
    }
}

export function getOrderHistory() {
    try {
        const raw = localStorage.getItem(HISTORY_KEY);
        if (!raw) return migrateLegacyRecent();
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? sortByRecentModified(parsed) : [];
    } catch {
        return [];
    }
}

export function findStoredOrder(idOrCode) {
    const needle = String(idOrCode || "").replace(/^qpy-/i, "").trim().toLowerCase();
    if (!needle) return null;
    return (
        getOrderHistory().find(
            (x) =>
                (x.order_id && x.order_id.toLowerCase() === needle) ||
                (x.order_code && x.order_code.toLowerCase() === needle)
        ) || null
    );
}

export function upsertOrderHistory(patch) {
    if (!patch || (!patch.order_id && !patch.order_code)) return null;
    const code = normalizeCode(patch);
    const idLower = patch.order_id ? String(patch.order_id).toLowerCase() : "";
    const list = getOrderHistory();

    const idx = list.findIndex(
        (x) =>
            (idLower && x.order_id && x.order_id.toLowerCase() === idLower) ||
            (code && x.order_code && x.order_code.toUpperCase() === code)
    );

    const isNew = idx < 0;
    const existing = !isNew ? list[idx] : {};
    const nextStatus = patch.status ?? existing.status ?? "pricing";
    const keepPin = nextStatus === "paid" || nextStatus === "paused";
    const now = Date.now();

    const merged = {
        order_id: patch.order_id || existing.order_id || null,
        order_code: code || existing.order_code || "",
        kiosk_id: patch.kiosk_id ?? existing.kiosk_id ?? "kiosk-01",
        kiosk_name: patch.kiosk_name || existing.kiosk_name || "",
        kiosk_location: patch.kiosk_location || existing.kiosk_location || "",
        status: nextStatus,
        filenames:
            Array.isArray(patch.filenames) && patch.filenames.length
                ? patch.filenames
                : existing.filenames || [],
        file_count:
            patch.file_count != null
                ? Number(patch.file_count)
                : existing.file_count || (existing.filenames?.length || 0),
        total_bytes: patch.total_bytes != null ? Number(patch.total_bytes) : existing.total_bytes || 0,
        color_mode: patch.color_mode ?? existing.color_mode ?? "bw",
        paper_size: patch.paper_size ?? existing.paper_size ?? "a4",
        copies: patch.copies != null ? Number(patch.copies) : existing.copies || 1,
        orientation: patch.orientation ?? existing.orientation ?? "portrait",
        page_range_mode: patch.page_range_mode ?? existing.page_range_mode ?? "all",
        page_range_text: patch.page_range_text ?? existing.page_range_text ?? "",
        source_total_pages:
            patch.source_total_pages != null
                ? Number(patch.source_total_pages)
                : existing.source_total_pages || 0,
        selected_page_count:
            patch.selected_page_count != null
                ? Number(patch.selected_page_count)
                : existing.selected_page_count || 0,
        pages: patch.pages != null ? Number(patch.pages) : existing.pages || 0,
        light_pages: patch.light_pages != null ? Number(patch.light_pages) : existing.light_pages || 0,
        heavy_pages: patch.heavy_pages != null ? Number(patch.heavy_pages) : existing.heavy_pages || 0,
        sheets_needed:
            patch.sheets_needed != null ? Number(patch.sheets_needed) : existing.sheets_needed || 0,
        amount_due: patch.amount_due != null ? Number(patch.amount_due) : existing.amount_due || 0,
        amount_str:
            patch.amount_str !== undefined
                ? patch.amount_str
                : patch.amount_due != null
                    ? (Number(patch.amount_due) > 0 ? Number(patch.amount_due).toFixed(2) : "")
                    : existing.amount_str || "",
        payment_method:
            patch.payment_method !== undefined
                ? patch.payment_method
                : existing.payment_method ?? null,
        pin: keepPin ? (patch.pin ?? existing.pin ?? null) : null,
        error_message:
            patch.error_message !== undefined
                ? patch.error_message
                : existing.error_message ?? null,
        has_preview: patch.has_preview ?? existing.has_preview ?? false,
        has_source_files: patch.has_source_files ?? existing.has_source_files ?? false,
        preview_thumb:
            patch.preview_thumb !== undefined
                ? patch.preview_thumb
                : existing.preview_thumb || "",
        modified_from: patch.modified_from ?? existing.modified_from ?? "",
        is_mixed_color: patch.is_mixed_color ?? existing.is_mixed_color ?? false,
        pdf_settings: patch.pdf_settings !== undefined ? patch.pdf_settings : (existing.pdf_settings || null),
        created_at: Number(existing.created_at || patch.created_at || now),
        saved_at: Number(existing.saved_at || patch.saved_at || now),
        updated_at: 0,
    };

    const incomingUpdated = Number(patch.updated_at || 0);
    const prevUpdated = getOrderModifiedTime(existing);
    if (isNew) {
        merged.updated_at = incomingUpdated || merged.created_at || now;
    } else if (patch.touch === true || hasMeaningfulChange(existing, merged)) {
        merged.updated_at = Math.max(now, incomingUpdated, prevUpdated);
    } else {
        merged.updated_at = Math.max(prevUpdated, incomingUpdated);
    }

    if (!isNew) list.splice(idx, 1);
    list.unshift(merged);
    saveOrderList(list);
    return merged;
}

export async function removeOrderHistory(orderKey) {
    const list = getOrderHistory();
    const target = list.find((x) => getOrderStorageKey(x) === orderKey);
    const next = list.filter((x) => getOrderStorageKey(x) !== orderKey);
    saveOrderList(next);
    if (target) {
        await deleteOrderPreview(getOrderStorageKey(target));
    }
}


export async function clearCompletedOrderHistory() {
    const list = getOrderHistory();
    const completed = list.filter((o) =>
        TERMINAL_ORDER_STATUSES.has(String(o.status || "").toLowerCase())
    );
    if (!completed.length) return 0;

    const remaining = list.filter(
        (o) => !TERMINAL_ORDER_STATUSES.has(String(o.status || "").toLowerCase())
    );
    saveOrderList(remaining);
    await Promise.all(completed.map((o) => deleteOrderPreview(getOrderStorageKey(o))));
    return completed.length;
}

/* IndexedDB: Full Multi-Page Prepared PDF Previews + Original Source PDFs */
function openPreviewDb() {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (!previewDbPromise) {
        previewDbPromise = new Promise((resolve) => {
            try {
                const req = indexedDB.open(PREVIEW_DB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(PREVIEW_STORE)) {
                        const store = db.createObjectStore(PREVIEW_STORE, { keyPath: "key" });
                        store.createIndex("savedAt", "savedAt", { unique: false });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }
    return previewDbPromise;
}

export async function saveOrderPreview(orderKey, pdfFile, sourceFiles = []) {
    if (!orderKey || !pdfFile || pdfFile.size > MAX_PREVIEW_BYTES) {
        return { savedPreview: false, savedSource: false };
    }
    try {
        const db = await openPreviewDb();
        if (!db) return { savedPreview: false, savedSource: false };

        const previewBuffer = await pdfFile.arrayBuffer();
        const validSources = Array.isArray(sourceFiles) ? sourceFiles.filter(Boolean) : [];
        const sameAsPreview = validSources.length === 1 && validSources[0] === pdfFile;

        let serializedSources = null;
        let savedSource = false;

        if (sameAsPreview) {
            savedSource = true;
        } else if (validSources.length > 0) {
            const totalSourceBytes = validSources.reduce((sum, f) => sum + Number(f.size || 0), 0);
            if (totalSourceBytes > 0 && totalSourceBytes <= MAX_PREVIEW_BYTES) {
                serializedSources = await Promise.all(
                    validSources.map(async (f) => ({
                        name: f.name || "document.pdf",
                        type: f.type || "application/pdf",
                        lastModified: f.lastModified || Date.now(),
                        buffer: await f.arrayBuffer(),
                    }))
                );
                savedSource = true;
            }
        }

        await new Promise((resolve) => {
            const tx = db.transaction(PREVIEW_STORE, "readwrite");
            tx.objectStore(PREVIEW_STORE).put({
                key: orderKey,
                name: pdfFile.name || "document.pdf",
                type: pdfFile.type || "application/pdf",
                lastModified: pdfFile.lastModified || Date.now(),
                buffer: previewBuffer,
                sameAsPreview,
                sourceFiles: serializedSources,
                savedAt: Date.now(),
            });
            tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
        });
        await pruneOldPreviews(db);
        return { savedPreview: true, savedSource };
    } catch {
        return { savedPreview: false, savedSource: false };
    }
}

async function pruneOldPreviews(db) {
    try {
        const records = await new Promise((resolve) => {
            const tx = db.transaction(PREVIEW_STORE, "readonly");
            const req = tx.objectStore(PREVIEW_STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => resolve([]);
        });
        if (records.length <= MAX_STORED_PREVIEWS) return;
        records.sort((a, b) => Number(b.savedAt || 0) - Number(a.savedAt || 0));
        const toDelete = records.slice(MAX_STORED_PREVIEWS);
        await new Promise((resolve) => {
            const tx = db.transaction(PREVIEW_STORE, "readwrite");
            const store = tx.objectStore(PREVIEW_STORE);
            toDelete.forEach((r) => store.delete(r.key));
            tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
        });
    } catch { }
}

async function getPreviewRecord(orderKey) {
    if (!orderKey) return null;
    try {
        const db = await openPreviewDb();
        if (!db) return null;
        return await new Promise((resolve) => {
            const tx = db.transaction(PREVIEW_STORE, "readonly");
            const req = tx.objectStore(PREVIEW_STORE).get(orderKey);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch {
        return null;
    }
}

export async function loadOrderPreviewBlob(orderKey) {
    const rec = await getPreviewRecord(orderKey);
    if (!rec || !rec.buffer) return null;
    return new Blob([rec.buffer], { type: rec.type || "application/pdf" });
}

export async function loadOrderSourceFiles(orderKey) {
    const rec = await getPreviewRecord(orderKey);
    if (!rec) return { files: [], isOriginal: false };

    if (Array.isArray(rec.sourceFiles) && rec.sourceFiles.length > 0) {
        const files = rec.sourceFiles.map(
            (item) =>
                new File([item.buffer], item.name || "document.pdf", {
                    type: item.type || "application/pdf",
                    lastModified: item.lastModified || Date.now(),
                })
        );
        return { files, isOriginal: true };
    }

    if (rec.buffer) {
        const file = new File([rec.buffer], rec.name || "document.pdf", {
            type: rec.type || "application/pdf",
            lastModified: rec.lastModified || Date.now(),
        });
        return { files: [file], isOriginal: Boolean(rec.sameAsPreview) };
    }

    return { files: [], isOriginal: false };
}

export async function deleteOrderPreview(orderKey) {
    if (!orderKey) return;
    try {
        const db = await openPreviewDb();
        if (!db) return;
        await new Promise((resolve) => {
            const tx = db.transaction(PREVIEW_STORE, "readwrite");
            tx.objectStore(PREVIEW_STORE).delete(orderKey);
            tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
        });
    } catch { }
}
