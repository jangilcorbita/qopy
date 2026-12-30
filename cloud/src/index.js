import { DurableObject } from "cloudflare:workers";

const VALID_COLORS = new Set(["bw", "color"]);
const VALID_SIZES = new Set(["a4", "short", "long"]);
const VALID_PAY_METHODS = new Set(["gcash", "bank"]);
const OTHER_BANK_MIN_PHP = 10;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const SESSION_RE = /^[a-zA-Z0-9_-]{6,32}$/;
const KIOSK_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIOSK_OFFLINE_MS = 90_000;
const ORDER_TTL_MS = 30 * 60 * 1000;
const PAYMENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const KIOSKS_CACHE_TTL_MS = 10_000;
const CENTAVO_ALLOC_RETRIES = 4;

let kiosksCache = { payload: null, expiresAt: 0 };

function json(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            ...extraHeaders,
        },
    });
}

async function enforceRateLimit(limiter, request, prefix, errorMsg) {
    if (!limiter) return null;
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await limiter.limit({ key: `${prefix}:${ip}` });
    return success ? null : json({ error: errorMsg }, 429);
}

function safeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

function isUniqueConstraintError(err) {
    return /unique constraint/i.test(String(err?.message || err || ""));
}

async function sha256Hex(value) {
    const bytes = new TextEncoder().encode(String(value || ""));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

function resolveKioskId(raw, env) {
    const clean = String(raw || "").trim();
    if (KIOSK_ID_RE.test(clean)) return clean;
    return env.DEFAULT_KIOSK_ID || "kiosk-01";
}

function generatePin() {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return String(100000 + (buf[0] % 900000));
}

async function fetchKioskMeta(env, kioskId) {
    try {
        return await env.DB.prepare(
            `SELECT kiosk_id, last_seen, qrph_account, qrph_suffix, pi_secret_hash, device_secret_hash
             FROM kiosks WHERE kiosk_id = ?`
        )
            .bind(kioskId)
            .first();
    } catch {
        return await env.DB.prepare("SELECT kiosk_id, last_seen FROM kiosks WHERE kiosk_id = ?")
            .bind(kioskId)
            .first();
    }
}

async function isPiAuthorized(request, env, kioskId = null, kioskMeta = undefined) {
    const provided = request.headers.get("X-Qopy-Secret") || "";
    if (!provided) return false;

    if (kioskId) {
        const meta = kioskMeta !== undefined ? kioskMeta : await fetchKioskMeta(env, kioskId);
        if (meta?.pi_secret_hash) {
            return safeEqual(await sha256Hex(provided), String(meta.pi_secret_hash).toLowerCase());
        }
    }
    return safeEqual(provided, env.PI_API_SECRET || "");
}

async function isDeviceAuthorized(request, env, kioskId = null, kioskMeta = undefined) {
    const provided = request.headers.get("X-Device-Secret") || "";
    if (!provided) return false;

    if (kioskId) {
        const meta = kioskMeta !== undefined ? kioskMeta : await fetchKioskMeta(env, kioskId);
        if (meta?.device_secret_hash) {
            return safeEqual(await sha256Hex(provided), String(meta.device_secret_hash).toLowerCase());
        }
    }
    return safeEqual(provided, env.DEVICE_SECRET || "");
}

function getHub(env, kioskId) {
    const id = env.KIOSK_HUB.idFromName(resolveKioskId(kioskId, env));
    return env.KIOSK_HUB.get(id);
}

async function validatePdfUpload(file) {
    if (!file || typeof file === "string" || !file.name?.toLowerCase().endsWith(".pdf")) {
        return { status: 400, message: "Please attach a valid PDF file." };
    }
    if (file.size === 0) {
        return { status: 400, message: "PDF file is empty." };
    }
    if (file.size > MAX_PDF_BYTES) {
        return { status: 413, message: "PDF exceeds the 50 MB upload limit." };
    }
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isPdfMagic =
        header.length === 4 &&
        header[0] === 0x25 &&
        header[1] === 0x50 &&
        header[2] === 0x44 &&
        header[3] === 0x46;
    if (!isPdfMagic) {
        return { status: 400, message: "File is not a valid PDF document." };
    }
    return null;
}

function formatOrder(job, { includePin = true, includeId = includePin } = {}) {
    return {
        order_id: includeId ? job.id : null,
        order_code: job.id.slice(0, 8).toUpperCase(),
        kiosk_id: job.kiosk_id || "kiosk-01",
        status: job.status,
        color_mode: job.color_mode,
        paper_size: job.paper_size,
        copies: job.copies,
        pages: job.pages,
        light_pages: job.light_pages,
        heavy_pages: job.heavy_pages,
        sheets_needed: job.pages * job.copies,
        base_amount: Number(job.base_amount || Math.floor(Number(job.amount_due) || 0)),
        amount_due: Number(job.amount_due),
        amount_str: Number(job.amount_due).toFixed(2),
        payment_method: job.payment_method || null,
        error_message: job.error_message,
        created_at: job.created_at,
        pin: includePin && job.status === "paid" ? job.pin : undefined,
        pin_protected: !includePin && job.status === "paid",
    };
}

async function expireStaleOrders(env, kioskId) {
    const cutoff = Date.now() - ORDER_TTL_MS;
    const { results } = await env.DB.prepare(
        `SELECT id, r2_key FROM jobs
         WHERE kiosk_id = ?
           AND status IN ('awaiting_payment', 'pricing', 'pricing_in_progress')
           AND updated_at < ?
         LIMIT 20`
    )
        .bind(kioskId, cutoff)
        .all();

    if (!results?.length) return 0;

    const now = Date.now();
    await Promise.allSettled(results.map((stale) => env.BUCKET.delete(stale.r2_key)));
    await env.DB.batch(
        results.map((stale) =>
            env.DB.prepare(
                `UPDATE jobs SET status = 'expired', updated_at = ?
                 WHERE id = ? AND status IN ('awaiting_payment', 'pricing', 'pricing_in_progress')`
            ).bind(now, stale.id)
        )
    );
    return results.length;
}

async function allocateUniqueCentavos(env, kioskId, basePesos, exclude = null) {
    const base = Math.round(Number(basePesos) * 100);

    for (let pass = 0; pass < 2; pass++) {
        const { results } = await env.DB.prepare(
            `SELECT amount_centavos FROM jobs
             WHERE kiosk_id = ? AND status = 'awaiting_payment'
               AND amount_centavos >= ? AND amount_centavos < ?`
        )
            .bind(kioskId, base, base + 100)
            .all();

        const used = new Set((results || []).map((r) => Number(r.amount_centavos)));
        for (let offset = 1; offset <= 99; offset++) {
            const candidate = base + offset;
            if (!used.has(candidate) && (!exclude || !exclude.has(candidate))) {
                return candidate;
            }
        }

        if (pass === 0) {
            const expired = await expireStaleOrders(env, kioskId);
            if (!expired) break;
        }
    }
    return null;
}

export class KioskHub extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.ctx = ctx;
        this.env = env;
        this.sql = ctx.storage.sql;

        this.ctx.blockConcurrencyWhile(async () => {
            this.sql.exec(`
        CREATE TABLE IF NOT EXISTS payments (
          seq_no TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          amount REAL NOT NULL,
          amount_str TEXT,
          trace_id TEXT,
          submit_time INTEGER,
          is_received INTEGER NOT NULL DEFAULT 1,
          matched_order_id TEXT,
          received_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_payments_received_at ON payments(received_at);

        CREATE TABLE IF NOT EXISTS device_health (
          device_id TEXT PRIMARY KEY,
          service INTEGER,
          low_power INTEGER,
          net INTEGER,
          charge_status INTEGER,
          voltage_mv INTEGER,
          rssi INTEGER,
          uptime_s INTEGER,
          updated_at INTEGER NOT NULL
        );
      `);
        });
    }

    async fetch(request) {
        const upgradeHeader = request.headers.get("Upgrade");
        if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
            return new Response("Expected Upgrade: websocket", { status: 426 });
        }

        const role = new URL(request.url).searchParams.get("_role") === "pi" ? "pi" : "web";
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);

        this.ctx.acceptWebSocket(server, [role]);

        if (role === "pi") {
            const latestHealth = this.getLatestHealth();
            if (latestHealth) {
                try {
                    server.send(JSON.stringify({ event: "device.health", ...latestHealth }));
                } catch { }
            }
            for (const p of this.getRecentUnmatchedPayments()) {
                try {
                    server.send(
                        JSON.stringify({
                            event: "gcash.payment",
                            device_id: p.device_id,
                            amount: p.amount,
                            amount_str: p.amount_str,
                            seq_no: p.seq_no,
                            trace_id: p.trace_id,
                            submit_time: p.submit_time,
                            received_at: p.received_at,
                            matched_order_id: null,
                            replayed: true,
                        })
                    );
                } catch { }
            }
        }

        return new Response(null, { status: 101, webSocket: client });
    }

    webSocketMessage(ws, message) {
        if (message === "ping") {
            try {
                ws.send("pong");
            } catch { }
        }
    }

    webSocketClose(ws, code, reason) {
        try {
            ws.close(code, reason);
        } catch { }
    }

    webSocketError(ws) {
        try {
            ws.close(1011, "WebSocket error");
        } catch { }
    }

    getLatestHealth() {
        const rows = this.sql
            .exec(
                `SELECT device_id, service, low_power, net, charge_status, voltage_mv, rssi, uptime_s, updated_at
         FROM device_health ORDER BY updated_at DESC LIMIT 1`
            )
            .toArray();
        return rows.length ? rows[0] : null;
    }

    getRecentUnmatchedPayments(windowMs = 60_000) {
        const cutoff = Date.now() - windowMs;
        return this.sql
            .exec(
                `SELECT seq_no, device_id, amount, amount_str, trace_id, submit_time, received_at
                 FROM payments
                 WHERE is_received = 1 AND matched_order_id IS NULL AND received_at > ?
                 ORDER BY received_at ASC LIMIT 10`,
                cutoff
            )
            .toArray();
    }

    broadcast(payload, target = "web") {
        const text = JSON.stringify(payload);
        const sockets = target === "all" ? this.ctx.getWebSockets() : this.ctx.getWebSockets(target);
        for (const ws of sockets) {
            try {
                ws.send(text);
            } catch {
                try {
                    ws.close(1011, "Broadcast failed");
                } catch { }
            }
        }
    }

    async broadcastEvent(payload, target = "web") {
        this.broadcast(payload, target);
        return { ok: true };
    }

    async recordPaymentIfNew(payment) {
        const existing = this.sql
            .exec("SELECT seq_no, matched_order_id FROM payments WHERE seq_no = ?", payment.seq_no)
            .toArray();

        if (existing.length > 0) {
            return { duplicate: true, matched_order_id: existing[0].matched_order_id };
        }

        const now = Date.now();
        this.sql.exec(
            `INSERT INTO payments (seq_no, device_id, amount, amount_str, trace_id, submit_time, is_received, matched_order_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            payment.seq_no,
            payment.device_id,
            payment.amount,
            payment.amount_str,
            payment.trace_id,
            payment.submit_time,
            payment.is_received ? 1 : 0,
            now
        );

        this.sql.exec("DELETE FROM payments WHERE received_at < ?", now - PAYMENT_RETENTION_MS);

        return { duplicate: false, received_at: now };
    }

    async finalizePaymentAndBroadcast(payment, matchedOrder, matchedOrderId = null, receivedAt = Date.now()) {
        if (matchedOrderId) {
            this.sql.exec(
                "UPDATE payments SET matched_order_id = ? WHERE seq_no = ?",
                matchedOrderId,
                payment.seq_no
            );
        }

        this.broadcast(
            {
                event: "gcash.payment",
                device_id: payment.device_id,
                amount: payment.amount,
                amount_str: payment.amount_str,
                seq_no: payment.seq_no,
                trace_id: payment.trace_id,
                submit_time: payment.submit_time,
                received_at: receivedAt,
                matched_order_id: matchedOrder ? matchedOrder.order_code : null,
            },
            "pi"
        );

        if (matchedOrder) {
            this.broadcast(
                {
                    event: "order.updated",
                    order: matchedOrder,
                },
                "web"
            );
        }

        return { ok: true };
    }

    async saveDeviceHealth(health) {
        const now = Date.now();
        this.sql.exec(
            `INSERT INTO device_health (device_id, service, low_power, net, charge_status, voltage_mv, rssi, uptime_s, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         service = excluded.service,
         low_power = excluded.low_power,
         net = excluded.net,
         charge_status = excluded.charge_status,
         voltage_mv = excluded.voltage_mv,
         rssi = excluded.rssi,
         uptime_s = excluded.uptime_s,
         updated_at = excluded.updated_at`,
            health.device_id,
            health.service,
            health.low_power,
            health.net,
            health.charge_status,
            health.voltage_mv,
            health.rssi,
            health.uptime_s,
            now
        );

        this.broadcast(
            {
                event: "device.health",
                ...health,
                updated_at: now,
            },
            "pi"
        );

        return { ok: true };
    }
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const { pathname } = url;

        // Public non-secret runtime config for the web app
        if (request.method === "GET" && pathname === "/api/config") {
            const kioskId = resolveKioskId(url.searchParams.get("kiosk_id"), env);
            const meta = await fetchKioskMeta(env, kioskId);
            const kioskOnline = Boolean(meta?.last_seen && Date.now() - meta.last_seen <= KIOSK_OFFLINE_MS);
            return json({
                default_kiosk_id: env.DEFAULT_KIOSK_ID || "kiosk-01",
                kiosk_id: kioskId,
                kiosk_online: kioskOnline,
                other_bank_min_php: OTHER_BANK_MIN_PHP,
                qrph_account: meta?.qrph_account || env.QRPH_ACCOUNT || "",
                qrph_suffix: meta?.qrph_suffix || env.QRPH_SUFFIX || "",
            });
        }

        // Public list of active kiosks with live online or offline status and coordinates
        if (request.method === "GET" && pathname === "/api/kiosks") {
            const now = Date.now();
            if (kiosksCache.payload && now < kiosksCache.expiresAt) {
                return json(kiosksCache.payload, 200, { "Cache-Control": "public, max-age=15" });
            }

            const { results } = await env.DB.prepare(
                `SELECT kiosk_id, name, location_label, address, lat, lng, hours, last_seen
                 FROM kiosks WHERE active = 1 ORDER BY kiosk_id ASC`
            ).all();

            const kiosks = (results || []).map((k) => ({
                kiosk_id: k.kiosk_id,
                name: k.name || k.kiosk_id,
                location_label: k.location_label || "Self-Service Print Unit",
                address: k.address || "",
                lat: k.lat != null ? Number(k.lat) : null,
                lng: k.lng != null ? Number(k.lng) : null,
                hours: k.hours || "Daily · Self-Service",
                online: Boolean(k.last_seen && now - k.last_seen <= KIOSK_OFFLINE_MS),
                last_seen: k.last_seen || 0,
            }));

            const payload = { kiosks };
            kiosksCache = { payload, expiresAt: now + KIOSKS_CACHE_TTL_MS };
            return json(payload, 200, { "Cache-Control": "public, max-age=15" });
        }

        // Per-kiosk WebSocket hub
        if (request.method === "GET" && pathname === "/ws") {
            const kioskId = resolveKioskId(url.searchParams.get("kiosk_id"), env);
            const isPi = await isPiAuthorized(request, env, kioskId);
            const doUrl = new URL(request.url);
            doUrl.searchParams.set("_role", isPi ? "pi" : "web");
            return getHub(env, kioskId).fetch(new Request(doUrl.toString(), request));
        }

        // ESP32-S3 GCash payment webhook
        if (request.method === "POST" && pathname === "/api/payments/gcash") {
            if (!request.headers.get("X-Device-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => null);
            const kioskId = resolveKioskId(body?.kiosk_id, env);
            if (!(await isDeviceAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            if (!body || !body.seq_no || body.amount === undefined) {
                return json({ error: "Missing required payment fields (seq_no, amount)." }, 400);
            }

            const amountNum = Number(body.amount);
            if (!Number.isFinite(amountNum) || amountNum <= 0) {
                return json({ error: "Invalid payment amount." }, 400);
            }

            const payment = {
                device_id: String(body.device_id || "unknown"),
                amount: amountNum,
                amount_str: String(body.amount_str || amountNum.toFixed(2)),
                seq_no: String(body.seq_no),
                trace_id: String(body.trace_id || ""),
                submit_time: Number(body.submit_time || Date.now()),
                is_received: body.is_received !== false,
            };

            if (!payment.is_received) {
                return json({ ok: true, ignored: true });
            }

            const hub = getHub(env, kioskId);
            const dedup = await hub.recordPaymentIfNew(payment);
            if (dedup.duplicate) {
                return json({ ok: true, duplicate: true });
            }

            const paidCentavos = Math.round(amountNum * 100);
            const cutoff = Date.now() - ORDER_TTL_MS;
            const job = await env.DB.prepare(
                `SELECT * FROM jobs
                 WHERE kiosk_id = ? AND status = 'awaiting_payment'
                   AND amount_centavos = ? AND updated_at > ?
                 ORDER BY created_at ASC LIMIT 1`
            )
                .bind(kioskId, paidCentavos, cutoff)
                .first();

            let matchedOrder = null;
            let matchedOrderId = null;
            if (job) {
                const pin = job.pin || generatePin();
                const upd = await env.DB.prepare(
                    "UPDATE jobs SET status = 'paid', pin = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_payment'"
                )
                    .bind(pin, Date.now(), job.id)
                    .run();

                if (upd.meta?.changes) {
                    matchedOrderId = job.id;
                    matchedOrder = formatOrder(
                        { ...job, status: "paid", pin },
                        { includePin: false, includeId: false }
                    );
                }
            }

            await hub.finalizePaymentAndBroadcast(payment, matchedOrder, matchedOrderId, dedup.received_at);

            return json({
                ok: true,
                duplicate: false,
                matched_order_id: matchedOrderId,
            });
        }

        // ESP32-S3 device health webhook
        if (request.method === "POST" && pathname === "/api/device/health") {
            if (!request.headers.get("X-Device-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => null);
            const kioskId = resolveKioskId(body?.kiosk_id, env);
            if (!(await isDeviceAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            if (!body || !body.device_id) {
                return json({ error: "Missing device_id." }, 400);
            }

            const health = {
                device_id: String(body.device_id),
                service: Number(body.service ?? 0),
                low_power: Number(body.low_power ?? 0),
                net: Number(body.net ?? 0),
                charge_status: Number(body.charge_status ?? 0),
                voltage_mv: Number(body.voltage_mv ?? 0),
                rssi: Number(body.rssi ?? 0),
                uptime_s: Number(body.uptime_s ?? 0),
            };

            await getHub(env, kioskId).saveDeviceHealth(health);
            return json({ ok: true });
        }

        // Walk-in upload from phone
        if (request.method === "POST" && pathname === "/api/kiosk-upload") {
            const limited = await enforceRateLimit(
                env.UPLOAD_LIMITER,
                request,
                "upload",
                "Too many uploads. Please wait a minute."
            );
            if (limited) return limited;

            try {
                const form = await request.formData();
                const session = String(form.get("session") || "").trim();
                const kioskId = resolveKioskId(form.get("kiosk_id"), env);
                const file = form.get("pdf_file");

                if (!SESSION_RE.test(session)) {
                    return json({ error: "Invalid or expired kiosk session. Please scan the QR again." }, 400);
                }
                const pdfErr = await validatePdfUpload(file);
                if (pdfErr) return json({ error: pdfErr.message }, pdfErr.status);

                const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "document.pdf";
                await env.BUCKET.put(`kiosk/${session}.pdf`, file, {
                    httpMetadata: { contentType: "application/pdf" },
                    customMetadata: { filename: safeName, kiosk_id: kioskId },
                });
                await getHub(env, kioskId).broadcastEvent({ event: "kiosk.uploaded", session }, "pi");
                return json({ ok: true, filename: safeName });
            } catch {
                return json({ error: "Upload failed. Please try again." }, 500);
            }
        }

        // Pi: fetch or delete temporary walk-in upload
        const kioskMatch = pathname.match(/^\/api\/pi\/kiosk-upload\/([a-zA-Z0-9_-]{6,32})$/);
        if (kioskMatch) {
            const key = `kiosk/${kioskMatch[1]}.pdf`;
            const requestedKiosk = resolveKioskId(url.searchParams.get("kiosk_id"), env);
            if (!(await isPiAuthorized(request, env, requestedKiosk))) {
                return json({ error: "Unauthorized" }, 401);
            }

            if (request.method === "GET") {
                const obj = await env.BUCKET.get(key);
                if (!obj) return new Response(null, { status: 204 });
                const ownerKiosk = obj.customMetadata?.kiosk_id;
                if (ownerKiosk && ownerKiosk !== requestedKiosk) {
                    return json({ error: "Unauthorized" }, 401);
                }
                return new Response(obj.body, {
                    headers: {
                        "Content-Type": "application/pdf",
                        "X-Original-Filename": obj.customMetadata?.filename || "document.pdf",
                    },
                });
            }

            if (request.method === "DELETE") {
                const head = await env.BUCKET.head(key);
                if (!head) return json({ deleted: true });
                const ownerKiosk = head.customMetadata?.kiosk_id;
                if (ownerKiosk && ownerKiosk !== requestedKiosk) {
                    return json({ error: "Unauthorized" }, 401);
                }
                await env.BUCKET.delete(key);
                return json({ deleted: true });
            }
        }

        // Advance Pay order creation
        if (request.method === "POST" && pathname === "/api/orders") {
            const limited = await enforceRateLimit(
                env.UPLOAD_LIMITER,
                request,
                "upload",
                "Too many uploads. Please wait a minute."
            );
            if (limited) return limited;

            try {
                const form = await request.formData();
                const kioskId = resolveKioskId(form.get("kiosk_id"), env);
                const hb = await env.DB.prepare("SELECT last_seen FROM kiosks WHERE kiosk_id = ?")
                    .bind(kioskId)
                    .first();
                if (!hb || Date.now() - hb.last_seen > KIOSK_OFFLINE_MS) {
                    return json({ error: "qopy kiosk is currently offline. Please try again shortly." }, 503);
                }

                const file = form.get("pdf_file");
                const colorMode = String(form.get("color_mode") || "bw");
                const paperSize = String(form.get("paper_size") || "a4");
                const copies = Math.max(1, Math.min(500, parseInt(form.get("copies") || "1", 10) || 1));

                const pdfErr = await validatePdfUpload(file);
                if (pdfErr) return json({ error: pdfErr.message }, pdfErr.status);
                if (!VALID_COLORS.has(colorMode) || !VALID_SIZES.has(paperSize)) {
                    return json({ error: "Invalid color mode or paper size." }, 400);
                }

                const id = crypto.randomUUID();
                const pin = generatePin();
                const r2Key = `jobs/${id}.pdf`;
                const now = Date.now();

                await env.BUCKET.put(r2Key, file, {
                    httpMetadata: { contentType: "application/pdf" },
                });

                try {
                    await env.DB.prepare(
                        `INSERT INTO jobs (id, kiosk_id, pin, r2_key, color_mode, paper_size, copies, status, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 'pricing', ?, ?)`
                    )
                        .bind(id, kioskId, pin, r2Key, colorMode, paperSize, copies, now, now)
                        .run();
                } catch (dbErr) {
                    await env.BUCKET.delete(r2Key).catch(() => { });
                    throw dbErr;
                }

                await getHub(env, kioskId).broadcastEvent({ event: "order.created" }, "pi");
                return json({ order_id: id, kiosk_id: kioskId, status: "pricing" });
            } catch {
                return json({ error: "Upload failed. Please try again." }, 500);
            }
        }

        // Track order by 8-char Order Code or full UUID (indexed PK lookup)
        const trackMatch = pathname.match(/^\/api\/orders\/track\/([a-zA-Z0-9_-]{8,64})$/);
        if (request.method === "GET" && trackMatch) {
            const limited = await enforceRateLimit(
                env.TRACK_LIMITER,
                request,
                "track",
                "Too many lookups. Please wait a minute."
            );
            if (limited) return limited;

            const raw = trackMatch[1].replace(/^qpy-/i, "").trim().toLowerCase();
            if (UUID_RE.test(raw)) {
                const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?")
                    .bind(raw)
                    .first();
                if (!job) return json({ error: "Order not found." }, 404);
                return json(formatOrder(job, { includePin: true, includeId: true }));
            }
            if (/^[a-f0-9]{8}$/.test(raw)) {
                const job = await env.DB.prepare(
                    "SELECT * FROM jobs WHERE id >= ? AND id < ? ORDER BY created_at DESC LIMIT 1"
                )
                    .bind(`${raw}-`, `${raw}.`)
                    .first();
                if (!job) return json({ error: "No order found for that Order Code." }, 404);
                return json(formatOrder(job, { includePin: false, includeId: false }));
            }
            return json({ error: "Enter a valid Order Code (e.g. QPY-8EE6546E) or full Order ID." }, 400);
        }

        // Order status lookup
        const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
        if (request.method === "GET" && statusMatch) {
            const id = statusMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);
            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?")
                .bind(id)
                .first();
            if (!job) return json({ error: "Order not found." }, 404);
            return json(formatOrder(job, { includePin: true, includeId: true }));
        }

        // Select payment method
        const methodMatch = pathname.match(/^\/api\/orders\/([^/]+)\/method$/);
        if (request.method === "POST" && methodMatch) {
            const limited = await enforceRateLimit(
                env.TRACK_LIMITER,
                request,
                "method",
                "Too many requests. Please wait a moment."
            );
            if (limited) return limited;

            const id = methodMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const body = await request.json().catch(() => ({}));
            const method = String(body.method || "").toLowerCase();

            if (!VALID_PAY_METHODS.has(method)) {
                return json({ error: "Invalid payment method. Choose 'gcash' or 'bank'." }, 400);
            }

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            if (!job) return json({ error: "Order not found." }, 404);
            if (job.status !== "awaiting_payment") {
                return json({ error: "Order is not awaiting payment." }, 400);
            }

            const basePesos = Number(job.base_amount || Math.floor(Number(job.amount_due) || 0));
            const targetBase = method === "bank" ? Math.max(basePesos, OTHER_BANK_MIN_PHP) : basePesos;
            const targetBaseCents = Math.round(targetBase * 100);
            const currentCents = Number(job.amount_centavos || 0);
            const kioskId = resolveKioskId(job.kiosk_id, env);
            const keepCurrent = currentCents > targetBaseCents && currentCents < targetBaseCents + 100;

            const tried = new Set();
            let centavos = null;
            let amountDue = 0;
            let updated = false;

            for (let attempt = 0; attempt < CENTAVO_ALLOC_RETRIES; attempt++) {
                centavos = keepCurrent && attempt === 0
                    ? currentCents
                    : await allocateUniqueCentavos(env, kioskId, targetBase, tried);
                if (centavos === null) {
                    return json({ error: "Kiosk payment queue is temporarily full. Please try again in a moment." }, 503);
                }

                amountDue = Number((centavos / 100).toFixed(2));
                try {
                    const upd = await env.DB.prepare(
                        `UPDATE jobs
                         SET payment_method = ?, amount_due = ?, amount_centavos = ?, updated_at = ?
                         WHERE id = ? AND status = 'awaiting_payment'`
                    )
                        .bind(method, amountDue, centavos, Date.now(), id)
                        .run();

                    if (!upd.meta?.changes) {
                        return json({ error: "Order is no longer awaiting payment." }, 409);
                    }
                    updated = true;
                    break;
                } catch (err) {
                    if (isUniqueConstraintError(err) && attempt < CENTAVO_ALLOC_RETRIES - 1) {
                        tried.add(centavos);
                        continue;
                    }
                    throw err;
                }
            }

            if (!updated) {
                return json({ error: "Kiosk payment queue is temporarily busy. Please try again." }, 503);
            }

            const updatedJob = {
                ...job,
                payment_method: method,
                amount_due: amountDue,
                amount_centavos: centavos,
            };
            await getHub(env, kioskId).broadcastEvent(
                {
                    event: "order.updated",
                    order: formatOrder(updatedJob, { includePin: false, includeId: false }),
                },
                "web"
            );
            return json(formatOrder(updatedJob, { includePin: true, includeId: true }));
        }

        // Gated test-only payment endpoint
        const payMatch = pathname.match(/^\/api\/orders\/([^/]+)\/pay$/);
        if (request.method === "POST" && payMatch) {
            if (env.ALLOW_TEST_PAY !== "true") {
                return json({ error: "Test payment endpoint is disabled." }, 403);
            }

            const id = payMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            if (!job) return json({ error: "Order not found." }, 404);
            if (job.status !== "awaiting_payment") {
                return json({ error: "Order is not ready for payment yet." }, 400);
            }

            const pin = job.pin || generatePin();
            const kioskId = resolveKioskId(job.kiosk_id, env);
            const upd = await env.DB.prepare(
                "UPDATE jobs SET status = 'paid', pin = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_payment'"
            )
                .bind(pin, Date.now(), id)
                .run();
            if (!upd.meta?.changes) {
                return json({ error: "Order is no longer awaiting payment." }, 409);
            }

            const paidJob = { ...job, status: "paid", pin };
            await getHub(env, kioskId).broadcastEvent(
                {
                    event: "order.updated",
                    order: formatOrder(paidJob, { includePin: false, includeId: false }),
                },
                "web"
            );
            return json({ status: "paid", pin, amount_due: Number(job.amount_due) });
        }

        // Pi Worker: Claim next quote job + heartbeat + stale order cleanup
        if (request.method === "GET" && pathname === "/api/pi/next-quote") {
            const kioskId = resolveKioskId(url.searchParams.get("kiosk_id"), env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            const now = Date.now();
            if (url.searchParams.get("hb") === "1") {
                await env.DB.prepare(
                    `INSERT INTO kiosks (kiosk_id, last_seen) VALUES (?, ?)
                     ON CONFLICT(kiosk_id) DO UPDATE SET last_seen = excluded.last_seen`
                )
                    .bind(kioskId, now)
                    .run();
                await expireStaleOrders(env, kioskId);
            }

            const staleCutoff = now - 60_000;
            const job = await env.DB.prepare(
                `SELECT id, color_mode, paper_size, copies FROM jobs
                 WHERE kiosk_id = ? AND (status = 'pricing' OR (status = 'pricing_in_progress' AND updated_at < ?))
                 ORDER BY created_at ASC LIMIT 1`
            )
                .bind(kioskId, staleCutoff)
                .first();

            if (!job) return json({ job: null });

            const claimed = await env.DB.prepare(
                `UPDATE jobs SET status = 'pricing_in_progress', updated_at = ?
                 WHERE id = ? AND (status = 'pricing' OR (status = 'pricing_in_progress' AND updated_at < ?))`
            )
                .bind(now, job.id, staleCutoff)
                .run();
            if (!claimed.meta?.changes) return json({ job: null });

            return json({
                job: {
                    order_id: job.id,
                    color_mode: job.color_mode,
                    paper_size: job.paper_size,
                    copies: job.copies,
                },
            });
        }

        // Pi Worker: Submit ink-coverage quote and push via WebSocket
        if (request.method === "POST" && pathname === "/api/pi/quote-result") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const id = String(body.order_id || "").toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            const kioskId = resolveKioskId(job?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }
            if (!job) return json({ error: "Order not found." }, 404);
            if (job.status !== "pricing" && job.status !== "pricing_in_progress") {
                return json({ ok: true, ignored: true });
            }

            const now = Date.now();
            if (body.ok) {
                const baseAmount = Number(body.amount_due);
                const pages = Number(body.pages);
                const lightPages = Number(body.light_pages || 0);
                const heavyPages = Number(body.heavy_pages || 0);
                if (!Number.isFinite(baseAmount) || baseAmount <= 0 || !Number.isInteger(pages) || pages < 1) {
                    return json({ error: "Invalid quote values." }, 400);
                }

                const tried = new Set();
                let centavos = null;
                let amountDue = 0;
                let saved = false;

                for (let attempt = 0; attempt < CENTAVO_ALLOC_RETRIES; attempt++) {
                    centavos = await allocateUniqueCentavos(env, kioskId, baseAmount, tried);
                    if (centavos === null) break;

                    amountDue = Number((centavos / 100).toFixed(2));
                    try {
                        await env.DB.prepare(
                            `UPDATE jobs
                             SET status = 'awaiting_payment', pages = ?, light_pages = ?, heavy_pages = ?,
                                 base_amount = ?, amount_due = ?, amount_centavos = ?, payment_method = NULL,
                                 error_message = NULL, updated_at = ?
                             WHERE id = ? AND status IN ('pricing', 'pricing_in_progress')`
                        )
                            .bind(pages, lightPages, heavyPages, baseAmount, amountDue, centavos, Date.now(), id)
                            .run();
                        saved = true;
                        break;
                    } catch (err) {
                        if (isUniqueConstraintError(err) && attempt < CENTAVO_ALLOC_RETRIES - 1) {
                            tried.add(centavos);
                            continue;
                        }
                        throw err;
                    }
                }

                if (!saved) {
                    const errMsg = "Kiosk payment queue is temporarily full. Please try again in a minute.";
                    await env.BUCKET.delete(job.r2_key).catch(() => { });
                    await env.DB.prepare(
                        "UPDATE jobs SET status = 'pricing_failed', error_message = ?, updated_at = ? WHERE id = ?"
                    )
                        .bind(errMsg, now, id)
                        .run();
                    const updated = formatOrder(
                        { ...job, status: "pricing_failed", error_message: errMsg },
                        { includePin: false, includeId: false }
                    );
                    await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");
                    return json({ ok: true, queue_full: true });
                }

                const updated = formatOrder(
                    {
                        ...job,
                        status: "awaiting_payment",
                        pages,
                        light_pages: lightPages,
                        heavy_pages: heavyPages,
                        base_amount: baseAmount,
                        amount_due: amountDue,
                        payment_method: null,
                        error_message: null,
                    },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");
            } else {
                const errMsg = String(body.error || "Could not analyze PDF.");
                await env.BUCKET.delete(job.r2_key).catch(() => { });
                await env.DB.prepare(
                    "UPDATE jobs SET status = 'pricing_failed', error_message = ?, updated_at = ? WHERE id = ?"
                )
                    .bind(errMsg, now, id)
                    .run();

                const updated = formatOrder(
                    {
                        ...job,
                        status: "pricing_failed",
                        error_message: errMsg,
                    },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");
            }

            return json({ ok: true });
        }

        // Pi Kiosk: Redeem 6-digit PIN
        if (request.method === "POST" && pathname === "/api/pi/redeem") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const pin = String(body.pin || "").trim();
            const kioskId = resolveKioskId(body.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            const job = await env.DB.prepare(
                "SELECT * FROM jobs WHERE kiosk_id = ? AND pin = ? AND status = 'paid' ORDER BY created_at DESC LIMIT 1"
            )
                .bind(kioskId, pin)
                .first();

            if (!job) return json({ error: "Invalid or unpaid PIN." }, 404);

            const upd = await env.DB.prepare(
                "UPDATE jobs SET status = 'printing', updated_at = ? WHERE id = ? AND status = 'paid'"
            )
                .bind(Date.now(), job.id)
                .run();
            if (!upd.meta?.changes) {
                return json({ error: "PIN was already redeemed." }, 409);
            }

            const updated = formatOrder(
                { ...job, status: "printing" },
                { includePin: false, includeId: false }
            );
            await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");

            return json({
                order_id: job.id,
                color_mode: job.color_mode,
                paper_size: job.paper_size,
                copies: job.copies,
                pages: job.pages,
                light_pages: job.light_pages,
                heavy_pages: job.heavy_pages,
                sheets_needed: job.pages * job.copies,
                amount_due: Number(job.amount_due),
            });
        }

        // Pi Kiosk: Release a redeemed PIN back to paid if canceled on Load Paper before printing starts
        if (request.method === "POST" && pathname === "/api/pi/release-pin") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const id = String(body.order_id || "").toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            const kioskId = resolveKioskId(job?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }
            if (!job) return json({ error: "Order not found." }, 404);

            const upd = await env.DB.prepare(
                "UPDATE jobs SET status = 'paid', updated_at = ? WHERE id = ? AND status = 'printing'"
            )
                .bind(Date.now(), id)
                .run();

            if (upd.meta?.changes) {
                const updated = formatOrder(
                    { ...job, status: "paid" },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");
            }
            return json({ ok: true, released: Boolean(upd.meta?.changes) });
        }

        // Pi: Download Advance-Pay PDF from R2
        const dlMatch = pathname.match(/^\/api\/pi\/download\/([^/]+)$/);
        if (request.method === "GET" && dlMatch) {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const id = dlMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Not found" }, 404);

            const job = await env.DB.prepare("SELECT r2_key, kiosk_id FROM jobs WHERE id = ?")
                .bind(id)
                .first();
            const ownerKiosk = resolveKioskId(job?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, ownerKiosk))) {
                return json({ error: "Unauthorized" }, 401);
            }
            if (!job) return json({ error: "Not found" }, 404);

            const obj = await env.BUCKET.get(job.r2_key);
            if (!obj) return json({ error: "File missing in R2" }, 404);

            return new Response(obj.body, { headers: { "Content-Type": "application/pdf" } });
        }

        // Pi: Mark Advance-Pay print complete and delete PDF from R2
        if (request.method === "POST" && pathname === "/api/pi/complete") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const id = String(body.order_id || "").toLowerCase();
            if (!UUID_RE.test(id)) return json({ status: "done" });

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            const kioskId = resolveKioskId(job?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            if (job) {
                await env.BUCKET.delete(job.r2_key).catch(() => { });
                await env.DB.prepare("UPDATE jobs SET status = 'done', updated_at = ? WHERE id = ?")
                    .bind(Date.now(), id)
                    .run();

                const updated = formatOrder(
                    { ...job, status: "done" },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastEvent({ event: "order.updated", order: updated }, "web");
            }
            return json({ status: "done" });
        }

        return json({ error: "Not found" }, 404);
    },
};