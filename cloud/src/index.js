import { DurableObject } from "cloudflare:workers";

const VALID_COLORS = new Set(["bw", "color"]);
const VALID_SIZES = new Set(["a4", "short", "long"]);
const VALID_PAY_METHODS = new Set(["gcash", "bank"]);
const VALID_LIVE_JOB_STATUSES = new Set(["printing", "paused"]);
const OTHER_BANK_MIN_PHP = 10;
const MAX_PAYMENT_PHP = 100_000;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const SESSION_RE = /^[a-zA-Z0-9_-]{6,32}$/;
const KIOSK_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_RE = /^\d{6}$/;
const KIOSK_OFFLINE_MS = 90_000;
const DEVICE_OFFLINE_MS = 130_000;
const WALKIN_SESSION_TTL_MS = 15 * 60 * 1000;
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
            "X-Robots-Tag": "noindex, nofollow",
            "Cache-Control": "no-store",
            ...extraHeaders,
        },
    });
}

function isCrossSiteRequest(request, url) {
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return true;
    }
    const origin = request.headers.get("Origin");
    if (origin) {
        try {
            if (new URL(origin).host !== url.host) return true;
        } catch {
            return true;
        }
    }
    return false;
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

async function resolveQrph(env, kioskId) {
    const meta = await fetchKioskMeta(env, kioskId);
    return {
        account: meta?.qrph_account || env.QRPH_ACCOUNT || "",
        suffix: meta?.qrph_suffix || env.QRPH_SUFFIX || "",
    };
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

function buildOrderR2Meta(file, form) {
    const safeName =
        (file.name || "document.pdf").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "document.pdf";
    const rawOrient = String(form.get("orientation") || "").toLowerCase();
    const orientation = rawOrient === "landscape" ? "landscape" : "portrait";
    let sourceNames = [safeName];
    const rawNames = form.get("source_filenames");
    if (typeof rawNames === "string" && rawNames.trim()) {
        try {
            const parsed = JSON.parse(rawNames);
            if (Array.isArray(parsed) && parsed.length) {
                sourceNames = parsed
                    .map((n) => String(n || "").trim().slice(0, 120))
                    .filter(Boolean)
                    .slice(0, 20);
            }
        } catch { }
    }
    if (!sourceNames.length) sourceNames = [safeName];
    return {
        filename: safeName,
        source_filenames: JSON.stringify(sourceNames).slice(0, 900),
        orientation,
    };
}

async function readJobR2Meta(env, r2Key) {
    if (!r2Key) return null;
    try {
        const head = await env.BUCKET.head(r2Key);
        const cm = head?.customMetadata;
        if (!cm) return null;
        let filenames = null;
        if (cm.source_filenames) {
            try {
                const parsed = JSON.parse(cm.source_filenames);
                if (Array.isArray(parsed) && parsed.length) {
                    filenames = parsed.map((n) => String(n).slice(0, 140)).slice(0, 20);
                }
            } catch { }
        }
        if (!filenames && cm.filename) {
            filenames = [String(cm.filename).slice(0, 140)];
        }
        const orientation =
            cm.orientation === "landscape"
                ? "landscape"
                : cm.orientation === "portrait"
                    ? "portrait"
                    : null;
        return { filenames, orientation };
    } catch {
        return null;
    }
}

function formatOrder(job, { includePin = true, includeId = includePin, qrph = null, r2Meta = null } = {}) {
    const res = {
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
        updated_at: job.updated_at,
        pin: includePin && job.status === "paid" ? job.pin : undefined,
        pin_protected: !includePin && job.status === "paid",
    };
    if (includeId && job.status === "awaiting_payment" && qrph) {
        res.qrph_account = qrph.account;
        res.qrph_suffix = qrph.suffix;
    }
    if (r2Meta?.filenames?.length) {
        res.filenames = r2Meta.filenames;
    }
    if (r2Meta?.orientation) {
        res.orientation = r2Meta.orientation;
    }
    return res;
}

async function expireStaleOrders(env, kioskId, { sweepWalkins = false } = {}) {
    const now = Date.now();
    const cutoff = now - ORDER_TTL_MS;
    const { results } = await env.DB.prepare(
        `SELECT id, r2_key FROM jobs
         WHERE kiosk_id = ?
           AND status IN ('awaiting_payment', 'pricing', 'pricing_in_progress')
           AND updated_at < ?
         LIMIT 20`
    )
        .bind(kioskId, cutoff)
        .all();

    let expiredCount = 0;
    if (results?.length) {
        await Promise.allSettled(results.map((stale) => env.BUCKET.delete(stale.r2_key)));
        await env.DB.batch(
            results.map((stale) =>
                env.DB.prepare(
                    `UPDATE jobs SET status = 'expired', updated_at = ?
                     WHERE id = ? AND status IN ('awaiting_payment', 'pricing', 'pricing_in_progress')`
                ).bind(now, stale.id)
            )
        );
        expiredCount = results.length;
    }

    if (sweepWalkins) {
        try {
            const listed = await env.BUCKET.list({ prefix: "kiosk/", limit: 20 });
            const staleWalkins = (listed.objects || []).filter(
                (o) => o.uploaded && now - o.uploaded.getTime() > ORDER_TTL_MS
            );
            if (staleWalkins.length) {
                await Promise.allSettled(staleWalkins.map((o) => env.BUCKET.delete(o.key)));
            }
        } catch { }
    }

    return expiredCount;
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
          status TEXT NOT NULL DEFAULT 'offline',
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kiosk_runtime (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          busy INTEGER NOT NULL DEFAULT 0,
          dry_run INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS walkin_session (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          session_id TEXT,
          updated_at INTEGER NOT NULL DEFAULT 0
        );
      `);
            try {
                this.sql.exec(`ALTER TABLE device_health ADD COLUMN status TEXT NOT NULL DEFAULT 'offline'`);
            } catch { }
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
        server.serializeAttachment({ role, orderId: null, orderCode: null, walkinSession: null });

        try {
            server.send(JSON.stringify(this.formatClientStatus(this.getLatestHealth())));
        } catch { }

        if (role === "pi") {
            for (const p of this.getRecentUnmatchedPayments()) {
                try {
                    server.send(
                        JSON.stringify({
                            event: "gcash.payment",
                            amount: p.amount,
                            seq_no: p.seq_no,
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
            return;
        }
        if (typeof message !== "string" || message.length > 256 || !message.startsWith("{")) return;

        let msg;
        try {
            msg = JSON.parse(message);
        } catch {
            return;
        }
        if (msg?.type !== "subscribe") return;

        const att = ws.deserializeAttachment() || { role: "web" };
        if (att.role !== "web") return;

        const nextId = typeof msg.order_id === "string" && UUID_RE.test(msg.order_id)
            ? msg.order_id.toLowerCase()
            : null;
        const nextCode = nextId
            ? nextId.slice(0, 8).toUpperCase()
            : (typeof msg.order_code === "string" && /^[a-f0-9]{8}$/i.test(msg.order_code)
                ? msg.order_code.toUpperCase()
                : null);
        const nextSession = typeof msg.session === "string" && SESSION_RE.test(msg.session)
            ? msg.session
            : null;

        ws.serializeAttachment({ ...att, orderId: nextId, orderCode: nextCode, walkinSession: nextSession });

        if (nextSession && this.getActiveWalkinSession() !== nextSession) {
            try {
                ws.send(JSON.stringify({ event: "kiosk.session_ended", session: nextSession, reason: "cancelled" }));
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
                `SELECT device_id, status, updated_at
         FROM device_health ORDER BY updated_at DESC LIMIT 1`
            )
            .toArray();
        return rows.length ? rows[0] : null;
    }

    isDeviceOnline(row) {
        return Boolean(
            row &&
            (row.status === "online" || row.status === "healthy") &&
            Date.now() - Number(row.updated_at || 0) <= DEVICE_OFFLINE_MS
        );
    }

    formatClientStatus(row) {
        return {
            event: "device.status",
            online: this.isDeviceOnline(row),
        };
    }

    getActiveWalkinSession() {
        const rows = this.sql
            .exec("SELECT session_id, updated_at FROM walkin_session WHERE id = 1")
            .toArray();
        if (!rows.length || !rows[0].session_id) return null;
        if (Date.now() - Number(rows[0].updated_at || 0) > WALKIN_SESSION_TTL_MS) {
            return null;
        }
        return String(rows[0].session_id);
    }

    async isWalkinSessionActive(sessionId) {
        if (!sessionId || !SESSION_RE.test(sessionId)) return false;
        const active = this.getActiveWalkinSession();
        return Boolean(active && active === sessionId);
    }

    broadcastSessionEnded(sessionId, reason = "cancelled") {
        if (!sessionId) return;
        const text = JSON.stringify({ event: "kiosk.session_ended", session: sessionId, reason });
        for (const ws of this.ctx.getWebSockets("web")) {
            const att = ws.deserializeAttachment();
            if (!att || att.walkinSession !== sessionId) continue;
            try {
                ws.send(text);
            } catch {
                try {
                    ws.close(1011, "Broadcast failed");
                } catch { }
            }
        }
    }

    async setWalkinSession(sessionId, { expectedSession = null, reason = "cancelled" } = {}) {
        const prev = this.getActiveWalkinSession();
        const next = sessionId && SESSION_RE.test(sessionId) ? sessionId : null;

        if (!next && expectedSession && prev && prev !== expectedSession) {
            return { ok: true, active_session: prev, cleared: false };
        }

        const now = Date.now();
        this.sql.exec(
            `INSERT INTO walkin_session (id, session_id, updated_at)
             VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               session_id = excluded.session_id,
               updated_at = excluded.updated_at`,
            next,
            now
        );

        if (prev && prev !== next) {
            this.broadcastSessionEnded(prev, reason);
        }
        if (!next && expectedSession && expectedSession !== prev) {
            this.broadcastSessionEnded(expectedSession, reason);
        }

        return { ok: true, active_session: next, previous_session: prev };
    }

    async saveKioskRuntime(busy, dryRun) {
        const now = Date.now();
        this.sql.exec(
            `INSERT INTO kiosk_runtime (id, busy, dry_run, updated_at)
             VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               busy = excluded.busy,
               dry_run = excluded.dry_run,
               updated_at = excluded.updated_at`,
            busy ? 1 : 0,
            dryRun ? 1 : 0,
            now
        );
        return { ok: true };
    }

    async getKioskRuntime() {
        const rows = this.sql
            .exec("SELECT busy, dry_run, updated_at FROM kiosk_runtime WHERE id = 1")
            .toArray();
        if (!rows.length || Date.now() - Number(rows[0].updated_at || 0) > KIOSK_OFFLINE_MS) {
            return { busy: false, dry_run: false };
        }
        return {
            busy: Boolean(rows[0].busy),
            dry_run: Boolean(rows[0].dry_run),
        };
    }

    async alarm() {
        const latest = this.getLatestHealth();
        if (!latest || (latest.status !== "online" && latest.status !== "healthy")) return;

        const elapsed = Date.now() - Number(latest.updated_at || 0);
        if (elapsed >= DEVICE_OFFLINE_MS) {
            this.sql.exec(
                `UPDATE device_health SET status = 'offline' WHERE device_id = ?`,
                latest.device_id
            );
            this.broadcast(
                { event: "device.status", online: false },
                "all"
            );
        } else {
            await this.ctx.storage.setAlarm(Number(latest.updated_at) + DEVICE_OFFLINE_MS);
        }
    }

    getRecentUnmatchedPayments(windowMs = 60_000) {
        const cutoff = Date.now() - windowMs;
        return this.sql
            .exec(
                `SELECT seq_no, amount, received_at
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

    broadcastOrder(order, fullOrderId = null) {
        if (!order) return;
        const text = JSON.stringify({ event: "order.updated", order });
        const targetId = fullOrderId ? String(fullOrderId).toLowerCase() : null;
        const targetCode = String(order.order_code || "").toUpperCase();

        for (const ws of this.ctx.getWebSockets("web")) {
            const att = ws.deserializeAttachment();
            if (!att) continue;
            const matched =
                (targetId && att.orderId && att.orderId === targetId) ||
                (!att.orderId && targetCode && att.orderCode === targetCode);
            if (!matched) continue;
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

    async broadcastOrderEvent(order, fullOrderId = null) {
        this.broadcastOrder(order, fullOrderId);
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
            `INSERT INTO payments (seq_no, device_id, amount, matched_order_id, received_at)
       VALUES (?, ?, ?, NULL, ?)`,
            payment.seq_no,
            payment.device_id,
            payment.amount,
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
                amount: payment.amount,
                seq_no: payment.seq_no,
                received_at: receivedAt,
                matched_order_id: matchedOrder ? matchedOrder.order_code : null,
            },
            "pi"
        );

        if (matchedOrder) {
            this.broadcastOrder(matchedOrder, matchedOrderId);
        }

        return { ok: true };
    }

    async saveDeviceHealth(online) {
        const now = Date.now();
        const isOnline = online === true;
        const wasOnline = this.isDeviceOnline(this.getLatestHealth());

        this.sql.exec(
            `INSERT INTO device_health (device_id, status, updated_at)
       VALUES ('onlinepay', ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         status = excluded.status,
         updated_at = excluded.updated_at`,
            isOnline ? "online" : "offline",
            now
        );

        if (isOnline) {
            await this.ctx.storage.setAlarm(now + DEVICE_OFFLINE_MS);
        } else {
            await this.ctx.storage.deleteAlarm();
        }

        if (isOnline !== wasOnline) {
            this.broadcast(
                {
                    event: "device.status",
                    online: isOnline,
                },
                "all"
            );
        }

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
            const sessionParam = String(url.searchParams.get("session") || "").trim();
            const hub = getHub(env, kioskId);
            const [meta, runtime, sessionActive] = await Promise.all([
                fetchKioskMeta(env, kioskId),
                hub.getKioskRuntime().catch(() => ({ busy: false, dry_run: false })),
                sessionParam ? hub.isWalkinSessionActive(sessionParam).catch(() => false) : Promise.resolve(null),
            ]);
            const kioskOnline = Boolean(meta?.last_seen && Date.now() - meta.last_seen <= KIOSK_OFFLINE_MS);
            return json({
                default_kiosk_id: env.DEFAULT_KIOSK_ID || "kiosk-01",
                kiosk_id: kioskId,
                kiosk_online: kioskOnline,
                kiosk_busy: Boolean(kioskOnline && runtime?.busy),
                kiosk_dry_run: Boolean(kioskOnline && runtime?.dry_run),
                session_active: sessionParam ? Boolean(kioskOnline && sessionActive) : null,
                other_bank_min_php: OTHER_BANK_MIN_PHP,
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
            }));

            const payload = { kiosks };
            kiosksCache = { payload, expiresAt: now + KIOSKS_CACHE_TTL_MS };
            return json(payload, 200, { "Cache-Control": "public, max-age=15" });
        }

        // Per-kiosk WebSocket hub
        if (request.method === "GET" && pathname === "/ws") {
            const kioskId = resolveKioskId(url.searchParams.get("kiosk_id"), env);
            const isPi = await isPiAuthorized(request, env, kioskId);
            if (!isPi && isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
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
            if (body.is_received === false) {
                return json({ ok: true, ignored: true });
            }

            const seqNo = String(body.seq_no).trim();
            if (!seqNo || seqNo.length > 128) {
                return json({ error: "Invalid seq_no." }, 400);
            }

            const amountNum = Number(body.amount);
            if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > MAX_PAYMENT_PHP) {
                return json({ error: "Invalid payment amount." }, 400);
            }

            const payment = {
                device_id: String(body.device_id || "onlinepay").slice(0, 64),
                amount: amountNum,
                seq_no: seqNo,
            };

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

            if (!body || typeof body.online !== "boolean") {
                return json({ error: "online must be a boolean." }, 400);
            }

            await getHub(env, kioskId).saveDeviceHealth(body.online);
            return json({ ok: true });
        }

        // Pi: register or revoke active Walk-In upload session
        if (request.method === "POST" && pathname === "/api/pi/walkin-session") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const kioskId = resolveKioskId(body?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }

            const rawSession = body?.session;
            const session = rawSession ? String(rawSession).trim() : null;
            if (session !== null && !SESSION_RE.test(session)) {
                return json({ error: "Invalid session ID." }, 400);
            }
            const rawExpected = body?.expected_session;
            const expectedSession = rawExpected && SESSION_RE.test(String(rawExpected).trim())
                ? String(rawExpected).trim()
                : null;

            const result = await getHub(env, kioskId).setWalkinSession(session, {
                expectedSession,
                reason: "cancelled",
            });

            // Clean up any orphaned walk-in upload from a cancelled session
            const orphanSession = !session ? (expectedSession || result?.previous_session) : null;
            if (orphanSession) {
                await env.BUCKET.delete(`kiosk/${orphanSession}.pdf`).catch(() => { });
            }

            return json(result);
        }

        // Walk-in upload from phone
        if (request.method === "POST" && pathname === "/api/kiosk-upload") {
            if (isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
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
                const hb = await env.DB.prepare("SELECT last_seen FROM kiosks WHERE kiosk_id = ?")
                    .bind(kioskId)
                    .first();
                if (!hb || Date.now() - hb.last_seen > KIOSK_OFFLINE_MS) {
                    return json({ error: "qopy kiosk is currently offline. Please try again shortly." }, 503);
                }

                const hub = getHub(env, kioskId);
                const sessionActive = await hub.isWalkinSessionActive(session);
                if (!sessionActive) {
                    return json(
                        { error: "This upload session was cancelled or expired. Scan the new QR code on the kiosk." },
                        410
                    );
                }

                const pdfErr = await validatePdfUpload(file);
                if (pdfErr) return json({ error: pdfErr.message }, pdfErr.status);

                const r2Key = `kiosk/${session}.pdf`;
                if (await env.BUCKET.head(r2Key)) {
                    return json({ error: "A file was already uploaded for this kiosk session." }, 409);
                }

                const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "document.pdf";
                await env.BUCKET.put(r2Key, file, {
                    httpMetadata: { contentType: "application/pdf" },
                    customMetadata: { filename: safeName, kiosk_id: kioskId },
                });
                await hub.setWalkinSession(null, { expectedSession: session, reason: "uploaded" });
                await hub.broadcastEvent({ event: "kiosk.uploaded", session }, "pi");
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
            if (isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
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
                    customMetadata: buildOrderR2Meta(file, form),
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
                const isActive = !["done", "expired", "pricing_failed", "cancelled"].includes(job.status);
                const [qrph, r2Meta] = await Promise.all([
                    job.status === "awaiting_payment"
                        ? resolveQrph(env, resolveKioskId(job.kiosk_id, env))
                        : Promise.resolve(null),
                    isActive ? readJobR2Meta(env, job.r2_key) : Promise.resolve(null),
                ]);
                return json(formatOrder(job, { includePin: true, includeId: true, qrph, r2Meta }));
            }
            if (/^[a-f0-9]{8}$/.test(raw)) {
                const job = await env.DB.prepare(
                    "SELECT * FROM jobs WHERE id >= ? AND id < ? ORDER BY created_at DESC LIMIT 1"
                )
                    .bind(`${raw}-`, `${raw}.`)
                    .first();
                if (!job) return json({ error: "No order found for that Order Code." }, 404);
                const isEditableUnpaid = ["pricing", "pricing_in_progress", "awaiting_payment"].includes(job.status);
                const [qrph, r2Meta] = await Promise.all([
                    job.status === "awaiting_payment"
                        ? resolveQrph(env, resolveKioskId(job.kiosk_id, env))
                        : Promise.resolve(null),
                    isEditableUnpaid ? readJobR2Meta(env, job.r2_key) : Promise.resolve(null),
                ]);
                return json(formatOrder(job, { includePin: false, includeId: isEditableUnpaid, qrph, r2Meta }));
            }
            return json({ error: "Enter a valid Order Code (e.g. QPY-8EE6546E) or full Order ID." }, 400);
        }

        // Download uploaded PDF for an active order (cross-device preview & modify)
        const orderPdfMatch = pathname.match(/^\/api\/orders\/([^/]+)\/pdf$/);
        if (request.method === "GET" && orderPdfMatch) {
            const limited = await enforceRateLimit(
                env.TRACK_LIMITER,
                request,
                "order-pdf",
                "Too many requests. Please wait a minute."
            );
            if (limited) return limited;

            const id = orderPdfMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const job = await env.DB.prepare("SELECT r2_key, status FROM jobs WHERE id = ?")
                .bind(id)
                .first();
            if (!job) return json({ error: "Order not found." }, 404);
            if (["done", "expired", "pricing_failed", "cancelled"].includes(job.status)) {
                return json({ error: "Document is no longer available." }, 410);
            }

            const obj = await env.BUCKET.get(job.r2_key);
            if (!obj) return json({ error: "Document is no longer available." }, 404);

            const cm = obj.customMetadata || {};
            const safeName = (cm.filename || "document.pdf").replace(/[\r\n"]/g, "_");
            const headers = {
                "Content-Type": "application/pdf",
                "Content-Disposition": `attachment; filename="${safeName}"`,
                "Content-Security-Policy": "sandbox",
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Robots-Tag": "noindex, nofollow",
                "X-Original-Filename": safeName,
            };
            if (cm.orientation) headers["X-Order-Orientation"] = cm.orientation;
            return new Response(obj.body, { headers });
        }

        // Order status lookup & in-place modification
        const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
        if (request.method === "GET" && orderMatch) {
            const limited = await enforceRateLimit(
                env.TRACK_LIMITER,
                request,
                "order-get",
                "Too many requests. Please wait a minute."
            );
            if (limited) return limited;

            const id = orderMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);
            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?")
                .bind(id)
                .first();
            if (!job) return json({ error: "Order not found." }, 404);
            const isActive = !["done", "expired", "pricing_failed", "cancelled"].includes(job.status);
            const [qrph, r2Meta] = await Promise.all([
                job.status === "awaiting_payment"
                    ? resolveQrph(env, resolveKioskId(job.kiosk_id, env))
                    : Promise.resolve(null),
                isActive ? readJobR2Meta(env, job.r2_key) : Promise.resolve(null),
            ]);
            return json(formatOrder(job, { includePin: true, includeId: true, qrph, r2Meta }));
        }

        // Modify an unpaid Advance Pay order in place
        if (request.method === "PUT" && orderMatch) {
            if (isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
            const limited = await enforceRateLimit(
                env.UPLOAD_LIMITER,
                request,
                "upload",
                "Too many uploads. Please wait a minute."
            );
            if (limited) return limited;

            const id = orderMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            try {
                const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?")
                    .bind(id)
                    .first();
                if (!job) return json({ error: "Order not found." }, 404);

                if (!["pricing", "pricing_in_progress", "awaiting_payment"].includes(job.status)) {
                    return json(
                        { error: "This order can no longer be edited in place. Start a new order instead." },
                        409
                    );
                }

                const form = await request.formData();
                const kioskId = resolveKioskId(form.get("kiosk_id"), env);
                const now = Date.now();
                const hb = await env.DB.prepare("SELECT last_seen FROM kiosks WHERE kiosk_id = ?")
                    .bind(kioskId)
                    .first();
                if (!hb || now - hb.last_seen > KIOSK_OFFLINE_MS) {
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

                const newR2Key = `jobs/${id}-${crypto.randomUUID().slice(0, 8)}.pdf`;
                await env.BUCKET.put(newR2Key, file, {
                    httpMetadata: { contentType: "application/pdf" },
                    customMetadata: buildOrderR2Meta(file, form),
                });

                let upd;
                try {
                    upd = await env.DB.prepare(
                        `UPDATE jobs
                         SET kiosk_id = ?, r2_key = ?, color_mode = ?, paper_size = ?, copies = ?,
                             pages = 0, light_pages = 0, heavy_pages = 0,
                             base_amount = 0, amount_due = 0, amount_centavos = 0,
                             payment_method = NULL, status = 'pricing', error_message = NULL,
                             updated_at = ?
                         WHERE id = ? AND status IN ('pricing', 'pricing_in_progress', 'awaiting_payment')`
                    )
                        .bind(kioskId, newR2Key, colorMode, paperSize, copies, now, id)
                        .run();
                } catch (dbErr) {
                    await env.BUCKET.delete(newR2Key).catch(() => { });
                    throw dbErr;
                }

                if (!upd.meta?.changes) {
                    await env.BUCKET.delete(newR2Key).catch(() => { });
                    return json(
                        { error: "This order can no longer be edited in place because its status changed." },
                        409
                    );
                }

                if (job.r2_key && job.r2_key !== newR2Key) {
                    await env.BUCKET.delete(job.r2_key).catch(() => { });
                }

                const updatedOrder = formatOrder(
                    {
                        ...job,
                        kiosk_id: kioskId,
                        r2_key: newR2Key,
                        color_mode: colorMode,
                        paper_size: paperSize,
                        copies,
                        pages: 0,
                        light_pages: 0,
                        heavy_pages: 0,
                        base_amount: 0,
                        amount_due: 0,
                        amount_centavos: 0,
                        payment_method: null,
                        status: "pricing",
                        error_message: null,
                        updated_at: now,
                    },
                    { includePin: false, includeId: false }
                );

                const oldKioskId = resolveKioskId(job.kiosk_id, env);
                const targetHub = getHub(env, kioskId);
                await targetHub.broadcastEvent({ event: "order.created" }, "pi");
                await targetHub.broadcastOrderEvent(updatedOrder, id);
                if (oldKioskId !== kioskId) {
                    await getHub(env, oldKioskId).broadcastOrderEvent(updatedOrder, id);
                }

                return json({ order_id: id, kiosk_id: kioskId, status: "pricing" });
            } catch {
                return json({ error: "Could not save order changes. Please try again." }, 500);
            }
        }

        // Select payment method
        const methodMatch = pathname.match(/^\/api\/orders\/([^/]+)\/method$/);
        if (request.method === "POST" && methodMatch) {
            if (isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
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

            const now = Date.now();
            if (now - Number(job.updated_at) > ORDER_TTL_MS || now - Number(job.created_at) > ORDER_TTL_MS * 2) {
                await env.BUCKET.delete(job.r2_key).catch(() => { });
                await env.DB.prepare(
                    "UPDATE jobs SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'awaiting_payment'"
                )
                    .bind(now, id)
                    .run();
                return json({ error: "Order expired. Please upload your PDF(s) again." }, 410);
            }

            const kioskId = resolveKioskId(job.kiosk_id, env);
            const hb = await env.DB.prepare("SELECT last_seen FROM kiosks WHERE kiosk_id = ?")
                .bind(kioskId)
                .first();
            if (!hb || now - Number(hb.last_seen || 0) > KIOSK_OFFLINE_MS) {
                return json(
                    { error: "Selected kiosk is currently offline or needs printer attention. Please wait before paying." },
                    503
                );
            }

            const basePesos = Number(job.base_amount || Math.floor(Number(job.amount_due) || 0));
            const targetBase = method === "bank" ? Math.max(basePesos, OTHER_BANK_MIN_PHP) : basePesos;
            const targetBaseCents = Math.round(targetBase * 100);
            const currentCents = Number(job.amount_centavos || 0);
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
            await getHub(env, kioskId).broadcastOrderEvent(
                formatOrder(updatedJob, { includePin: false, includeId: false }),
                id
            );
            const qrph = await resolveQrph(env, kioskId);
            return json(formatOrder(updatedJob, { includePin: true, includeId: true, qrph }));
        }


        const cancelMatch = pathname.match(/^\/api\/orders\/([^/]+)\/cancel$/);
        if (request.method === "POST" && cancelMatch) {
            if (isCrossSiteRequest(request, url)) {
                return json({ error: "Forbidden" }, 403);
            }
            const limited = await enforceRateLimit(
                env.TRACK_LIMITER,
                request,
                "cancel",
                "Too many requests. Please wait a moment."
            );
            if (limited) return limited;

            const id = cancelMatch[1].toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            if (!job) return json({ error: "Order not found." }, 404);
            if (!["pricing", "pricing_in_progress", "awaiting_payment"].includes(job.status)) {
                return json({ error: "Only unpaid orders can be cancelled." }, 400);
            }

            const now = Date.now();
            const kioskId = resolveKioskId(job.kiosk_id, env);
            if (job.r2_key) {
                await env.BUCKET.delete(job.r2_key).catch(() => { });
            }
            await env.DB.prepare(
                "UPDATE jobs SET status = 'cancelled', amount_centavos = 0, payment_method = NULL, error_message = 'Cancelled by user.', updated_at = ? WHERE id = ? AND status IN ('pricing', 'pricing_in_progress', 'awaiting_payment')"
            )
                .bind(now, id)
                .run();

            const cancelledJob = {
                ...job,
                status: "cancelled",
                amount_centavos: 0,
                payment_method: null,
                error_message: "Cancelled by user.",
                updated_at: now,
            };
            await getHub(env, kioskId).broadcastOrderEvent(
                formatOrder(cancelledJob, { includePin: false, includeId: false }),
                id
            );
            return json(formatOrder(cancelledJob, { includePin: false, includeId: true }));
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
            await getHub(env, kioskId).broadcastOrderEvent(
                formatOrder(paidJob, { includePin: false, includeId: false }),
                id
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
                const printerOk = url.searchParams.get("printer_ok") !== "0";
                const busy = url.searchParams.get("busy") === "1";
                const dryRun = url.searchParams.get("dry_run") === "1";
                const seenValue = printerOk ? now : 0;
                await env.DB.prepare(
                    `INSERT INTO kiosks (kiosk_id, last_seen) VALUES (?, ?)
                     ON CONFLICT(kiosk_id) DO UPDATE SET last_seen = excluded.last_seen`
                )
                    .bind(kioskId, seenValue)
                    .run();
                kiosksCache.expiresAt = 0;
                await getHub(env, kioskId).saveKioskRuntime(busy, dryRun).catch(() => { });
                await expireStaleOrders(env, kioskId, { sweepWalkins: true });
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
            if (job.status !== "pricing_in_progress") {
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
                        const upd = await env.DB.prepare(
                            `UPDATE jobs
                             SET status = 'awaiting_payment', pages = ?, light_pages = ?, heavy_pages = ?,
                                 base_amount = ?, amount_due = ?, amount_centavos = ?, payment_method = NULL,
                                 error_message = NULL, updated_at = ?
                             WHERE id = ? AND status = 'pricing_in_progress'`
                        )
                            .bind(pages, lightPages, heavyPages, baseAmount, amountDue, centavos, Date.now(), id)
                            .run();
                        if (!upd.meta?.changes) {
                            return json({ ok: true, ignored: true });
                        }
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
                    const failUpd = await env.DB.prepare(
                        "UPDATE jobs SET status = 'pricing_failed', error_message = ?, updated_at = ? WHERE id = ? AND status = 'pricing_in_progress'"
                    )
                        .bind(errMsg, now, id)
                        .run();
                    if (!failUpd.meta?.changes) {
                        return json({ ok: true, ignored: true });
                    }
                    await env.BUCKET.delete(job.r2_key).catch(() => { });
                    const updated = formatOrder(
                        { ...job, status: "pricing_failed", error_message: errMsg },
                        { includePin: false, includeId: false }
                    );
                    await getHub(env, kioskId).broadcastOrderEvent(updated, id);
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
                await getHub(env, kioskId).broadcastOrderEvent(updated, id);
            } else {
                const errMsg = String(body.error || "Could not analyze PDF.");
                const failUpd = await env.DB.prepare(
                    "UPDATE jobs SET status = 'pricing_failed', error_message = ?, updated_at = ? WHERE id = ? AND status = 'pricing_in_progress'"
                )
                    .bind(errMsg, now, id)
                    .run();
                if (!failUpd.meta?.changes) {
                    return json({ ok: true, ignored: true });
                }
                await env.BUCKET.delete(job.r2_key).catch(() => { });

                const updated = formatOrder(
                    {
                        ...job,
                        status: "pricing_failed",
                        error_message: errMsg,
                    },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastOrderEvent(updated, id);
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
            if (!PIN_RE.test(pin)) {
                return json({ error: "Invalid PIN format." }, 400);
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
            await getHub(env, kioskId).broadcastOrderEvent(updated, job.id);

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

        // Pi Kiosk: Release a redeemed PIN back to paid if canceled before any sheet printed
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
                "UPDATE jobs SET status = 'paid', updated_at = ? WHERE id = ? AND status IN ('printing', 'paused')"
            )
                .bind(Date.now(), id)
                .run();

            if (upd.meta?.changes) {
                const updated = formatOrder(
                    { ...job, status: "paid" },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastOrderEvent(updated, id);
            }
            return json({ ok: true, released: Boolean(upd.meta?.changes) });
        }

        // Pi Kiosk: Sync live paused/printing status to customer web tracker
        if (request.method === "POST" && pathname === "/api/pi/job-status") {
            if (!request.headers.get("X-Qopy-Secret")) {
                return json({ error: "Unauthorized" }, 401);
            }
            const body = await request.json().catch(() => ({}));
            const id = String(body.order_id || "").toLowerCase();
            const nextStatus = String(body.status || "").toLowerCase();
            if (!UUID_RE.test(id)) return json({ error: "Order not found." }, 404);
            if (!VALID_LIVE_JOB_STATUSES.has(nextStatus)) {
                return json({ error: "Invalid status." }, 400);
            }

            const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first();
            const kioskId = resolveKioskId(job?.kiosk_id, env);
            if (!(await isPiAuthorized(request, env, kioskId))) {
                return json({ error: "Unauthorized" }, 401);
            }
            if (!job) return json({ error: "Order not found." }, 404);

            const upd = await env.DB.prepare(
                "UPDATE jobs SET status = ?, updated_at = ? WHERE id = ? AND status IN ('printing', 'paused')"
            )
                .bind(nextStatus, Date.now(), id)
                .run();

            if (upd.meta?.changes) {
                const updated = formatOrder(
                    { ...job, status: nextStatus },
                    { includePin: false, includeId: false }
                );
                await getHub(env, kioskId).broadcastOrderEvent(updated, id);
            }
            return json({ ok: true, status: nextStatus });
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
                await getHub(env, kioskId).broadcastOrderEvent(updated, id);
            }
            return json({ status: "done" });
        }

        return json({ error: "Not found" }, 404);
    },
};
