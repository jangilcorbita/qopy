import QRCode from "https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm";

const QUIET_ZONE = 4;
const EMBLEM_RATIO = 0.88;

const emblemImg = new Image();
let emblemReady = false;
let emblemSettled = false;
let onReadyCallback = null;
const settledWaiters = [];

function resolveEmblemWaiters() {
    if (emblemSettled) return;
    emblemSettled = true;
    while (settledWaiters.length) {
        const fn = settledWaiters.shift();
        try { fn(); } catch { }
    }
}

emblemImg.onload = () => {
    emblemReady = emblemImg.naturalWidth > 0;
    resolveEmblemWaiters();
    if (emblemReady && typeof onReadyCallback === "function") onReadyCallback();
};
emblemImg.onerror = () => {
    emblemReady = false;
    resolveEmblemWaiters();
};
emblemImg.src = "/icons/qr_emblem.png";
if (emblemImg.complete) {
    emblemReady = emblemImg.naturalWidth > 0;
    resolveEmblemWaiters();
}

export function setOnEmblemReady(cb) {
    onReadyCallback = cb;
}

export function whenQrReady(timeoutMs = 500) {
    if (emblemSettled) return Promise.resolve();
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            resolve();
        };
        settledWaiters.push(finish);
        setTimeout(finish, timeoutMs);
    });
}

function crc16CcittFalse(str) {
    let crc = 0xffff;
    for (const b of new TextEncoder().encode(str)) {
        crc ^= b << 8;
        for (let i = 0; i < 8; i++) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function buildQrPhPayload(account, suffix, amount = null) {
    const init = amount != null ? "12" : "11";
    let tag54 = "";
    if (amount != null) {
        const val = Number(amount).toFixed(2);
        tag54 = "54" + String(val.length).padStart(2, "0") + val;
    }
    const body = `0002010102${init}${account}${tag54}${suffix}`;
    return body + crc16CcittFalse(body);
}

function drawFallbackEmblem(ctx, x, y, size) {
    ctx.save();
    let fontSize = Math.round(size * 0.34);
    ctx.font = `900 ${fontSize}px system-ui, -apple-system, sans-serif`;
    const baseW = ctx.measureText("qopy.").width;
    if (baseW > 0) {
        fontSize = Math.max(10, Math.floor(fontSize * ((size * EMBLEM_RATIO) / baseW)));
        ctx.font = `900 ${fontSize}px system-ui, -apple-system, sans-serif`;
    }
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const wordW = ctx.measureText("qopy").width;
    const dotW = ctx.measureText(".").width;
    const startX = x + (size - (wordW + dotW)) / 2;
    const midY = y + size / 2;
    ctx.fillStyle = "#09090B";
    ctx.fillText("qopy", startX, midY);
    ctx.fillStyle = "#FB7185";
    ctx.fillText(".", startX + wordW, midY);
    ctx.restore();
}

export function renderQrPhToCanvas(canvas, payload) {
    if (!canvas || !payload) return;
    const qr = QRCode.create([{ data: payload, mode: "byte" }], {
        errorCorrectionLevel: "H",
        maskPattern: 0,
    });

    const count = qr.modules.size;
    const scale = 6;
    const size = (count + QUIET_ZONE * 2) * scale;
    let cut = Math.round(count * 0.235);
    if (cut % 2 === 0) cut -= 1;
    cut = Math.max(9, cut);
    const cutStart = (count - cut) / 2;
    const cutEnd = cutStart + cut;

    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, size, size);

    ctx.fillStyle = "#000000";
    for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
            if (r >= cutStart && r < cutEnd && c >= cutStart && c < cutEnd) continue;
            if (qr.modules.get(r, c)) {
                ctx.fillRect((c + QUIET_ZONE) * scale, (r + QUIET_ZONE) * scale, scale, scale);
            }
        }
    }

    const boxX = (cutStart + QUIET_ZONE) * scale;
    const boxY = (cutStart + QUIET_ZONE) * scale;
    const boxSize = cut * scale;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(boxX, boxY, boxSize, boxSize);

    if (emblemReady) {
        ctx.imageSmoothingEnabled = true;
        const maxSide = boxSize * EMBLEM_RATIO;
        const aspect = emblemImg.naturalHeight / emblemImg.naturalWidth;
        let drawW = maxSide;
        let drawH = maxSide * aspect;
        if (drawH > maxSide) {
            drawH = maxSide;
            drawW = drawH / aspect;
        }
        ctx.drawImage(emblemImg, boxX + (boxSize - drawW) / 2, boxY + (boxSize - drawH) / 2, drawW, drawH);
    } else {
        drawFallbackEmblem(ctx, boxX, boxY, boxSize);
    }
}

export function downloadQrCardPng(qrCanvas, order) {
    const amt = order.amount_str || Number(order.amount_due).toFixed(2);
    const isBank = order.payment_method === "bank";
    const card = document.createElement("canvas");
    card.width = 900;
    card.height = 1120;
    const ctx = card.getContext("2d");

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, 900, 1120);
    ctx.textAlign = "center";
    ctx.fillStyle = "#09090B";
    ctx.font = "800 54px system-ui, sans-serif";
    ctx.fillText("qopy.", 450, 100);
    ctx.fillStyle = "#52525B";
    ctx.font = "600 26px system-ui, sans-serif";
    ctx.fillText(isBank ? "Bank Transfer QR · Other Banks" : "GCash Merchant QR", 450, 144);
    ctx.fillStyle = "#09090B";
    ctx.font = "800 62px system-ui, sans-serif";
    ctx.fillText(`₱${amt}`, 450, 224);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(qrCanvas, 110, 265, 680, 680);

    ctx.fillStyle = "#52525B";
    ctx.font = "500 24px system-ui, sans-serif";
    ctx.fillText(
        isBank ? `Pre-filled amount ₱${amt}` : `Pay exact amount ₱${amt} inside GCash app`,
        450,
        1015
    );

    const link = document.createElement("a");
    link.download = `qopy_PaymentQR_${isBank ? "OtherBanks" : "GCash"}_PHP_${amt}.png`;
    link.href = card.toDataURL("image/png");
    link.click();
}
