import base64
from collections import deque
from functools import lru_cache
import hmac
import io
import json
import os
import secrets
import subprocess
import threading
import time
from urllib.parse import quote
from flask import Flask, jsonify, render_template, request
from PIL import Image, ImageDraw
from pypdf import PageObject, PdfReader, PdfWriter, Transformation
import qrcode
import requests
import websocket
from werkzeug.utils import secure_filename
from pricing import calculate_pdf_ink_price, extract_page_color_modes
from printer_monitor import (
    cancel_job,
    check_printer_health,
    get_job_state,
    resume_printer_and_job,
    submit_print_job,
)

app = Flask(__name__)

# Per-unit configuration from /etc/qopy.env
KIOSK_ID = os.environ.get("QOPY_KIOSK_ID", "kiosk-01").strip() or "kiosk-01"
PRINTER_NAME = os.environ.get("QOPY_PRINTER_NAME", "Epson_L3210").strip() or "Epson_L3210"
DRY_RUN = os.environ.get("QOPY_DRY_RUN", "false").strip().lower() in ("1", "true", "yes")
CLOUD_URL = os.environ.get("QOPY_CLOUD_URL", "").rstrip("/")
PI_SECRET = os.environ.get("QOPY_PI_SECRET", "")
QRPH_ACCOUNT = os.environ.get("QOPY_QRPH_ACCOUNT", "").strip()
QRPH_SUFFIX = os.environ.get("QOPY_QRPH_SUFFIX", "").strip()
PRINT_TIMEOUT_PER_SHEET = max(10, int(os.environ.get("QOPY_PRINT_TIMEOUT_PER_SHEET", "35")))
RELEASE_PIN_ON_PRINT_ERROR = (
    os.environ.get("QOPY_RELEASE_PIN_ON_PRINT_ERROR", "true").strip().lower() in ("1", "true", "yes")
)

OTHER_BANK_MIN_PHP = 10.00
PIN_MAX_FAILS = 5
PIN_WINDOW_S = 60.0
PIN_LOCKOUT_S = 30.0
RECOVER_MAX_AGE_MS = 2 * 60 * 60 * 1000
OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000
VALID_JOBS = {"pdf", "photocopy"}
VALID_COLORS = {"bw", "color"}
VALID_SIZES = {"a4", "short", "long"}
MEDIA_MAP = {"a4": "A4", "short": "Letter", "long": "Legal"}
LEGAL_W_PT = 612.0   # 8.5 in
LEGAL_H_PT = 1008.0  # 14.0 in (CUPS media=Legal)
FOLIO_W_PT = 612.0   # 8.5 in
FOLIO_H_PT = 936.0   # 13.0 in (PH Long bond paper)
FOLIO_Y_OFFSET_PT = LEGAL_H_PT - FOLIO_H_PT  # 72.0 pt blank bottom strip
PHOTOCOPY_PRICING = {
    "bw": {"a4": 3, "short": 3, "long": 4},
    "color": {"a4": 6, "short": 6, "long": 8},
}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_FOLDER = os.path.join(BASE_DIR, "uploads")
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

STATE_FILE = os.path.join(UPLOAD_FOLDER, ".active_job.json")
OUTBOX_FILE = os.path.join(UPLOAD_FOLDER, ".cloud_outbox.json")
INTERNAL_UPLOAD_FILES = {".gitkeep", ".active_job.json", ".cloud_outbox.json"}
PERSIST_SCREENS = {"load_paper", "printing", "print_paused"}
PERSIST_KEYS = (
    "screen",
    "job_type",
    "file_path",
    "paper_size",
    "color_mode",
    "pages",
    "copies",
    "sheets_needed",
    "amount_due",
    "cloud_order_id",
    "cups_job_id",
    "next_sheet_index",
    "total_sheets",
    "current_copy",
    "current_page",
    "status_text",
)

QR_EMBLEM_PATH = os.path.join(BASE_DIR, "static", "qr_emblem.png")
QR_EMBLEM_IMG = None
if os.path.exists(QR_EMBLEM_PATH):
    try:
        with Image.open(QR_EMBLEM_PATH) as _im:
            QR_EMBLEM_IMG = _im.convert("RGBA")
    except OSError:
        QR_EMBLEM_IMG = None

state_lock = threading.Lock()
persist_lock = threading.Lock()
outbox_lock = threading.Lock()
state_version = 0
printer_healthy = True
printer_warning = ""
pin_fail_times: list[float] = []
pin_locked_until = 0.0
processed_seq_nos: deque[str] = deque(maxlen=250)
walkin_wake = threading.Event()
outbox_wake = threading.Event()
ws_connected = threading.Event()


def default_state() -> dict:
    return {
        "screen": "home",
        "job_type": "pdf",
        "file_path": None,
        "paper_size": "a4",
        "color_mode": "bw",
        "pages": 1,
        "copies": 1,
        "sheets_needed": 1,
        "amount_due": 0.0,
        "payment_method": None,
        "payable_amount": 0.0,
        "payment_qr": "",
        "payment_error": "",
        "payment_started_at": 0,
        "status_text": "Ready",
        "upload_qr": "",
        "upload_session": None,
        "cloud_order_id": None,
        "cups_job_id": None,
        "print_issue_code": "",
        "print_issue_detail": "",
        "next_sheet_index": 0,
        "total_sheets": 1,
        "current_copy": 1,
        "current_page": 1,
        "pause_requested": False,
        "can_resume_cups": False,
        "can_release_pin": False,
    }


machine_state = default_state()


def snapshot_state() -> dict:
    with state_lock:
        return dict(machine_state)


def sync_printer_health(max_age_s: float = 3.0) -> dict:
    """Poll CUPS outside state_lock and bump state_version when health changes."""
    global state_version, printer_healthy, printer_warning
    health = check_printer_health(PRINTER_NAME, max_age_s=max_age_s)
    new_healthy = bool(health["healthy"])
    new_warning = "" if new_healthy else str(health.get("message") or "")
    with state_lock:
        if new_healthy != printer_healthy or new_warning != printer_warning:
            printer_healthy = new_healthy
            printer_warning = new_warning
            state_version += 1
    return health


def public_state_locked() -> dict:
    snap = dict(machine_state)
    snap.pop("file_path", None)
    snap["state_version"] = state_version
    snap["printer_healthy"] = printer_healthy
    snap["printer_warning"] = printer_warning
    snap["dry_run"] = DRY_RUN
    return snap


def safe_remove(path: str | None) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def prepare_folio_on_legal_pdf(src_pdf_path: str, dst_pdf_path: str) -> str:
    """Fit each page centered inside the top 8.5x13in region of a Portrait Legal (8.5x14in) sheet."""
    reader = PdfReader(src_pdf_path)
    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception:
            pass

    writer = PdfWriter()
    for src_page in reader.pages:
        if src_page.rotation:
            src_page.transfer_rotation_to_content()

        box = src_page.cropbox
        if float(box.width) <= 0 or float(box.height) <= 0:
            box = src_page.mediabox
        llx, lly = float(box.left), float(box.bottom)
        w, h = float(box.width), float(box.height)

        out_page = PageObject.create_blank_page(width=LEGAL_W_PT, height=LEGAL_H_PT)
        if w > 0 and h > 0:
            if w > h:
                scale = min(FOLIO_W_PT / h, FOLIO_H_PT / w)
                tx = h * scale + (FOLIO_W_PT - h * scale) / 2.0
                ty = FOLIO_Y_OFFSET_PT + (FOLIO_H_PT - w * scale) / 2.0
                ctm = (
                    Transformation()
                    .translate(-llx, -lly)
                    .rotate(90)
                    .scale(scale, scale)
                    .translate(tx, ty)
                )
            else:
                scale = min(FOLIO_W_PT / w, FOLIO_H_PT / h)
                tx = (FOLIO_W_PT - w * scale) / 2.0
                ty = FOLIO_Y_OFFSET_PT + (FOLIO_H_PT - h * scale) / 2.0
                ctm = (
                    Transformation()
                    .translate(-llx, -lly)
                    .scale(scale, scale)
                    .translate(tx, ty)
                )
            out_page.merge_transformed_page(src_page, ctm)

        writer.add_page(out_page)

    with open(dst_pdf_path, "wb") as f:
        writer.write(f)
    return dst_pdf_path


def _atomic_write_json(path: str, data: object) -> None:
    tmp = f"{path}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except OSError:
        safe_remove(tmp)


def persist_state_snapshot(snap: dict) -> None:
    """Persist active paid/printing jobs to disk so a power loss never orphans them."""
    with persist_lock:
        if snap.get("screen") not in PERSIST_SCREENS:
            safe_remove(STATE_FILE)
            return
        payload = {k: snap.get(k) for k in PERSIST_KEYS}
        payload["saved_at"] = int(time.time() * 1000)
        _atomic_write_json(STATE_FILE, payload)


def _read_outbox_locked() -> list[dict]:
    if not os.path.exists(OUTBOX_FILE):
        return []
    try:
        with open(OUTBOX_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def _write_outbox_locked(items: list[dict]) -> None:
    if not items:
        safe_remove(OUTBOX_FILE)
        return
    _atomic_write_json(OUTBOX_FILE, items)


def enqueue_cloud_outbox(action: str, order_id: str) -> None:
    if not order_id or action not in ("release", "complete"):
        return
    now_ms = int(time.time() * 1000)
    with outbox_lock:
        items = _read_outbox_locked()
        if not any(i.get("action") == action and i.get("order_id") == order_id for i in items):
            items.append({"action": action, "order_id": order_id, "created_at": now_ms})
            _write_outbox_locked(items)
    outbox_wake.set()


def _send_cloud_action_once(action: str, order_id: str) -> bool:
    """Return True if acknowledged (2xx) or permanently gone (404)."""
    if not (order_id and CLOUD_URL and PI_SECRET):
        return True
    endpoint = "/api/pi/release-pin" if action == "release" else "/api/pi/complete"
    try:
        res = requests.post(
            f"{CLOUD_URL}{endpoint}",
            json={"order_id": order_id},
            headers={"X-Qopy-Secret": PI_SECRET},
            timeout=10,
        )
        return res.ok or res.status_code == 404
    except Exception:
        return False


def release_cloud_pin_remote(order_id: str | None) -> None:
    if not (order_id and CLOUD_URL and PI_SECRET):
        return
    for attempt in range(2):
        if _send_cloud_action_once("release", order_id):
            return
        if attempt == 0:
            time.sleep(0.6)
    print(f"[cloud-outbox] Queued release-pin retry for {order_id}", flush=True)
    enqueue_cloud_outbox("release", order_id)


def complete_cloud_order_remote(order_id: str | None) -> None:
    if not (order_id and CLOUD_URL and PI_SECRET):
        return
    for attempt in range(3):
        if _send_cloud_action_once("complete", order_id):
            return
        time.sleep(1.5 * (attempt + 1))
    print(f"[cloud-outbox] Queued complete retry for {order_id}", flush=True)
    enqueue_cloud_outbox("complete", order_id)


def register_walkin_session_remote(session_id: str) -> bool:
    """Register the active walk-in QR session on Cloudflare before showing the QR."""
    if not (session_id and CLOUD_URL and PI_SECRET):
        return True
    for attempt in range(2):
        try:
            res = requests.post(
                f"{CLOUD_URL}/api/pi/walkin-session",
                json={"kiosk_id": KIOSK_ID, "session": session_id},
                headers={"X-Qopy-Secret": PI_SECRET},
                timeout=6,
            )
            if res.ok:
                return True
        except Exception:
            pass
        if attempt == 0:
            time.sleep(0.4)
    return False


def revoke_walkin_session_async(expected_session: str | None = None) -> None:
    """Clear a cancelled or stale walk-in QR session on Cloudflare."""
    if not (CLOUD_URL and PI_SECRET):
        return

    def _post() -> None:
        payload: dict[str, object] = {"kiosk_id": KIOSK_ID, "session": None}
        if expected_session:
            payload["expected_session"] = expected_session
        for attempt in range(2):
            try:
                res = requests.post(
                    f"{CLOUD_URL}/api/pi/walkin-session",
                    json=payload,
                    headers={"X-Qopy-Secret": PI_SECRET},
                    timeout=6,
                )
                if res.ok:
                    return
            except Exception:
                pass
            if attempt == 0:
                time.sleep(0.5)

    threading.Thread(target=_post, daemon=True).start()


def notify_cloud_status_async(order_id: str | None, status: str) -> None:
    """Best-effort sync of paused/printing state to the cloud web tracker."""
    if not (order_id and CLOUD_URL and PI_SECRET):
        return

    def _post() -> None:
        try:
            requests.post(
                f"{CLOUD_URL}/api/pi/job-status",
                json={"order_id": order_id, "status": status},
                headers={"X-Qopy-Secret": PI_SECRET},
                timeout=6,
            )
        except Exception:
            pass

    threading.Thread(target=_post, daemon=True).start()


def cloud_outbox_loop() -> None:
    while True:
        outbox_wake.wait(timeout=15.0)
        outbox_wake.clear()
        if not (CLOUD_URL and PI_SECRET):
            continue

        with outbox_lock:
            items = _read_outbox_locked()
        if not items:
            continue

        now_ms = int(time.time() * 1000)
        remaining: list[dict] = []
        for item in items:
            action = str(item.get("action") or "")
            order_id = str(item.get("order_id") or "")
            created_at = int(item.get("created_at") or now_ms)
            if not order_id or action not in ("release", "complete"):
                continue
            if now_ms - created_at > OUTBOX_MAX_AGE_MS:
                continue
            if _send_cloud_action_once(action, order_id):
                print(f"[cloud-outbox] Replayed {action} for {order_id}", flush=True)
            else:
                remaining.append(item)

        with outbox_lock:
            current = _read_outbox_locked()
            handled_keys = {
                (str(i.get("action")), str(i.get("order_id")))
                for i in items
                if (str(i.get("action")), str(i.get("order_id")))
                not in {(r["action"], r["order_id"]) for r in remaining}
            }
            merged = [
                i for i in current
                if (str(i.get("action")), str(i.get("order_id"))) not in handled_keys
                and (now_ms - int(i.get("created_at") or now_ms)) <= OUTBOX_MAX_AGE_MS
            ]
            _write_outbox_locked(merged)


def cleanup_stale_uploads(keep_paths: set[str] | None = None) -> None:
    keep = {os.path.abspath(p) for p in (keep_paths or set()) if p}
    try:
        for name in os.listdir(UPLOAD_FOLDER):
            if name in INTERNAL_UPLOAD_FILES or name.endswith(".tmp"):
                continue
            path = os.path.abspath(os.path.join(UPLOAD_FOLDER, name))
            if path in keep:
                continue
            if os.path.isfile(path):
                safe_remove(path)
    except OSError:
        pass


def crc16_ccitt_false(payload: str) -> str:
    crc = 0xFFFF
    for b in payload.encode("utf-8"):
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
    return f"{crc:04X}"


def build_qrph_payload(amount: float | None = None) -> str:
    init_method = "12" if amount is not None else "11"
    amount_tag = ""
    if amount is not None:
        val = f"{amount:.2f}"
        amount_tag = f"54{len(val):02d}{val}"
    body = f"0002010102{init_method}{QRPH_ACCOUNT}{amount_tag}{QRPH_SUFFIX}"
    return body + crc16_ccitt_false(body)


@lru_cache(maxsize=64)
def make_qr_data_uri(data: str, box_size: int = 8, embed_emblem: bool = False) -> str:
    border = 4
    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_H,
        box_size=box_size,
        border=border,
    )
    qr.add_data(data)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white").convert("RGBA")

    if embed_emblem and QR_EMBLEM_IMG is not None:
        count = qr.modules_count
        cut = round(count * 0.235)
        if cut % 2 == 0:
            cut -= 1
        cut = max(9, cut)
        cut_start = (count - cut) // 2

        box_x = (cut_start + border) * box_size
        box_y = (cut_start + border) * box_size
        box_px = cut * box_size

        draw = ImageDraw.Draw(img)
        draw.rectangle(
            [box_x, box_y, box_x + box_px - 1, box_y + box_px - 1],
            fill=(255, 255, 255, 255),
        )

        max_dim = max(1, int(box_px * 0.88))
        emblem = QR_EMBLEM_IMG.copy()
        emblem.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
        draw_x = box_x + (box_px - emblem.width) // 2
        draw_y = box_y + (box_px - emblem.height) // 2
        img.paste(emblem, (draw_x, draw_y), emblem)

    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def build_walkin_qr(session_id: str, color_mode: str = "bw", paper_size: str = "a4") -> str:
    base = CLOUD_URL or "http://127.0.0.1:5000"
    return make_qr_data_uri(
        f"{base}/?session={session_id}&kiosk={quote(KIOSK_ID)}&color={quote(color_mode)}&size={quote(paper_size)}",
        box_size=6,
    )


def compute_payable_amount(amount_due: float, payment_method: str | None) -> float:
    due = round(float(amount_due or 0), 2)
    return round(max(due, OTHER_BANK_MIN_PHP), 2) if payment_method == "bank" else due


def _sheet_coords(sheet_idx: int, pages: int) -> tuple[int, int]:
    """Return 1-based (copy_num, page_num) for a 0-based sheet index."""
    safe_pages = max(1, pages)
    return (sheet_idx // safe_pages) + 1, (sheet_idx % safe_pages) + 1


def recover_from_crash() -> set[str]:
    """Restore an interrupted paid/printing job from disk after reboot or crash."""
    global state_version
    if not os.path.exists(STATE_FILE):
        return set()

    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            saved = json.load(f)
    except (OSError, ValueError):
        safe_remove(STATE_FILE)
        return set()

    if not isinstance(saved, dict):
        safe_remove(STATE_FILE)
        return set()

    saved_job_id = saved.get("cups_job_id")
    if saved_job_id and not DRY_RUN:
        cancel_job(saved_job_id)

    now_ms = int(time.time() * 1000)
    saved_at = int(saved.get("saved_at") or 0)
    screen = str(saved.get("screen") or "")
    file_path = saved.get("file_path")
    cloud_oid = saved.get("cloud_order_id")
    pages = max(1, int(saved.get("pages") or 1))
    copies = max(1, int(saved.get("copies") or 1))
    total_sheets = max(1, int(saved.get("total_sheets") or (pages * copies)))
    next_idx = max(0, min(int(saved.get("next_sheet_index") or 0), total_sheets))
    stale = saved_at > 0 and (now_ms - saved_at) > RECOVER_MAX_AGE_MS
    file_ready = DRY_RUN or bool(file_path and os.path.exists(file_path))

    if stale or screen not in PERSIST_SCREENS or not file_ready or next_idx >= total_sheets:
        if cloud_oid:
            if next_idx == 0 and RELEASE_PIN_ON_PRINT_ERROR:
                enqueue_cloud_outbox("release", cloud_oid)
            else:
                enqueue_cloud_outbox("complete", cloud_oid)
        safe_remove(STATE_FILE)
        return set()

    copy_num, page_num = _sheet_coords(next_idx, pages)
    with state_lock:
        state_version += 1
        restored = default_state()
        restored.update({
            "job_type": saved.get("job_type", "pdf"),
            "file_path": file_path,
            "paper_size": saved.get("paper_size", "a4"),
            "color_mode": saved.get("color_mode", "bw"),
            "pages": pages,
            "copies": copies,
            "sheets_needed": int(saved.get("sheets_needed") or total_sheets),
            "amount_due": float(saved.get("amount_due") or 0.0),
            "cloud_order_id": cloud_oid,
            "next_sheet_index": next_idx,
            "total_sheets": total_sheets,
            "current_copy": copy_num,
            "current_page": page_num,
        })
        if screen == "load_paper":
            restored["screen"] = "load_paper"
            restored["status_text"] = saved.get("status_text") or "Payment confirmed! Please insert your bond paper."
        else:
            pos_label = (
                f"Page {page_num} of {pages} · Copy {copy_num} of {copies}"
                if copies > 1
                else f"Page {page_num} of {pages}"
            )
            detail = f"Kiosk restarted on {pos_label}. Clear any partial sheet, reload paper, then tap Resume Print."
            restored.update({
                "screen": "print_paused",
                "print_issue_code": "power_loss",
                "print_issue_detail": detail,
                "can_resume_cups": True,
                "can_release_pin": bool(cloud_oid and RELEASE_PIN_ON_PRINT_ERROR and next_idx == 0),
                "status_text": detail,
            })
        machine_state.clear()
        machine_state.update(restored)
        persist_snap = dict(machine_state)

    persist_state_snapshot(persist_snap)
    if persist_snap["screen"] == "print_paused" and cloud_oid:
        notify_cloud_status_async(cloud_oid, "paused")
    print(f"[crash-recovery] Restored {persist_snap['screen']} state (sheet {next_idx}/{total_sheets})", flush=True)
    return {file_path} if file_path else set()


def reset_state(expected_version: int | None = None, release_cloud_pin: bool = False) -> dict:
    global state_version
    order_to_release = None
    order_to_complete = None
    job_to_cancel = None
    old_upload_session = None
    printed_sheets = 0
    with state_lock:
        if expected_version is not None and state_version != expected_version:
            return public_state_locked()
        old_path = machine_state.get("file_path")
        job_to_cancel = machine_state.get("cups_job_id")
        old_upload_session = machine_state.get("upload_session")
        screen = machine_state.get("screen")
        cloud_oid = machine_state.get("cloud_order_id")
        printed_sheets = int(machine_state.get("next_sheet_index") or 0)
        if release_cloud_pin and cloud_oid:
            if screen == "load_paper" or (
                screen in ("printing", "print_paused", "error")
                and RELEASE_PIN_ON_PRINT_ERROR
                and printed_sheets == 0
            ):
                order_to_release = cloud_oid
            elif screen in ("printing", "print_paused", "error") and printed_sheets > 0:
                order_to_complete = cloud_oid
        state_version += 1
        machine_state.clear()
        machine_state.update(default_state())
        persist_snap = dict(machine_state)
        snap = public_state_locked()

    persist_state_snapshot(persist_snap)
    if old_upload_session:
        revoke_walkin_session_async(old_upload_session)
    if job_to_cancel and not DRY_RUN:
        cancel_job(job_to_cancel)
    if order_to_release:
        print(f"[print-recovery] Releasing cloud PIN for order {order_to_release} (0 sheets printed)", flush=True)
        release_cloud_pin_remote(order_to_release)
    elif order_to_complete:
        print(
            f"[print-recovery] Completing partially printed order {order_to_complete} "
            f"({printed_sheets} sheet(s) printed)",
            flush=True,
        )
        complete_cloud_order_remote(order_to_complete)
    safe_remove(old_path)
    return snap


def apply_payment(
    paid_amount: float,
    seq_no: str | None = None,
    received_at: int | None = None,
) -> tuple[bool, dict]:
    global state_version
    persist_snap = None
    with state_lock:
        if seq_no and seq_no in processed_seq_nos:
            return False, {"status": "ignored", "reason": "Duplicate payment event"}
        if machine_state["screen"] != "payment":
            return False, {"status": "ignored", "reason": "No active payment session"}
        method = machine_state.get("payment_method")
        if method not in ("gcash", "bank"):
            return False, {"status": "ignored", "reason": "Waiting for payment method selection"}

        started_at = int(machine_state.get("payment_started_at") or 0)
        if received_at is not None and started_at > 0 and received_at < started_at - 10_000:
            return False, {"status": "ignored", "reason": "Payment predates current session"}

        expected = compute_payable_amount(machine_state["amount_due"], method)
        paid_cents = round(paid_amount * 100)
        expected_cents = round(expected * 100)

        # Advance Pay uses .01-.99 centavos; walk-in uses whole pesos (.00).
        if expected_cents % 100 == 0 and paid_cents % 100 != 0:
            return False, {"status": "ignored", "reason": "Centavo-tagged online payment ignored by walk-in"}

        if paid_cents == expected_cents:
            if seq_no:
                processed_seq_nos.append(seq_no)
            state_version += 1
            machine_state["screen"] = "load_paper"
            machine_state["payment_error"] = ""
            machine_state["status_text"] = "Payment confirmed! Please insert your bond paper."
            persist_snap = dict(machine_state)
            result = (
                True,
                {
                    "status": "waiting_for_paper",
                    "method": method,
                    "paid": paid_amount,
                    "required": expected,
                },
            )
        else:
            msg = f"Received ₱{paid_amount:.2f}. Exact amount required is ₱{expected:.2f}."
            state_version += 1
            machine_state["payment_error"] = msg
            result = (
                False,
                {
                    "status": "amount_mismatch",
                    "method": method,
                    "paid": paid_amount,
                    "required": expected,
                    "message": msg,
                },
            )

    if persist_snap is not None:
        persist_state_snapshot(persist_snap)
    return result


def fetch_walkin_upload(session: requests.Session) -> None:
    global state_version
    with state_lock:
        if machine_state["screen"] != "print_qr" or not machine_state["upload_session"]:
            return
        sid = machine_state["upload_session"]
        size = machine_state["paper_size"]
        color = machine_state["color_mode"]
        copies = machine_state["copies"]

    headers = {"X-Qopy-Secret": PI_SECRET}
    params = {"kiosk_id": KIOSK_ID}
    save_path = None
    try:
        with session.get(
            f"{CLOUD_URL}/api/pi/kiosk-upload/{sid}",
            headers=headers,
            params=params,
            stream=True,
            timeout=120,
        ) as res:
            if res.status_code != 200:
                return
            raw_name = res.headers.get("X-Original-Filename", "document.pdf")
            filename = secure_filename(raw_name) or "document.pdf"
            save_path = os.path.join(UPLOAD_FOLDER, f"walkin_{sid}_{filename}")
            with open(save_path, "wb") as f:
                for chunk in res.iter_content(chunk_size=65536):
                    if chunk:
                        f.write(chunk)

        try:
            session.delete(
                f"{CLOUD_URL}/api/pi/kiosk-upload/{sid}",
                headers=headers,
                params=params,
                timeout=10,
            )
        except Exception:
            pass

        try:
            total, num_pages, breakdown = calculate_pdf_ink_price(save_path, size, color, copies)
        except Exception:
            safe_remove(save_path)
            with state_lock:
                if machine_state["screen"] == "print_qr" and machine_state["upload_session"] == sid:
                    state_version += 1
                    machine_state.update({
                        "screen": "error",
                        "upload_session": None,
                        "status_text": "Could not read PDF. Ensure it is not password-protected.",
                    })
            return

        with state_lock:
            if machine_state["screen"] != "print_qr" or machine_state["upload_session"] != sid:
                safe_remove(save_path)
                return
            state_version += 1
            machine_state.update({
                "screen": "payment",
                "upload_session": None,
                "file_path": save_path,
                "pages": num_pages,
                "sheets_needed": num_pages * copies,
                "total_sheets": num_pages * copies,
                "amount_due": round(float(total), 2),
                "payment_method": None,
                "payable_amount": 0.0,
                "payment_qr": "",
                "payment_error": "",
                "payment_started_at": int(time.time() * 1000),
                "status_text": (
                    f"{filename} · {num_pages}p · {breakdown['light']}L/{breakdown['heavy']}H "
                    f"× {copies} · {size.upper()} · {color.upper()}"
                ),
            })
    except Exception as exc:
        safe_remove(save_path)
        print(f"[walkin] Error: {exc}", flush=True)


def walkin_worker_loop() -> None:
    session = requests.Session()
    while True:
        wait_s = 15.0 if ws_connected.is_set() else 2.5
        walkin_wake.wait(timeout=wait_s)
        walkin_wake.clear()
        if CLOUD_URL and PI_SECRET:
            fetch_walkin_upload(session)


def cloud_ws_loop() -> None:
    if not CLOUD_URL:
        return
    ws_base = CLOUD_URL.replace("https://", "wss://").replace("http://", "ws://")
    ws_url = f"{ws_base}/ws?kiosk_id={quote(KIOSK_ID)}"
    ws_headers = [f"X-Qopy-Secret: {PI_SECRET}"] if PI_SECRET else []
    backoff = 2.0

    while True:
        ws = None
        try:
            ws = websocket.create_connection(ws_url, header=ws_headers, timeout=30)
            ws_connected.set()
            outbox_wake.set()
            backoff = 2.0
            ws.settimeout(30)
            print(f"[kiosk-ws] Connected ({KIOSK_ID})", flush=True)

            while True:
                try:
                    raw = ws.recv()
                    if not raw:
                        break
                    if raw == "pong":
                        continue
                    msg = json.loads(raw)
                    ev = msg.get("event")
                    if ev == "kiosk.uploaded":
                        walkin_wake.set()
                    elif ev == "gcash.payment" and not msg.get("matched_order_id"):
                        amt = float(msg.get("amount") or 0)
                        if amt > 0:
                            seq = str(msg.get("seq_no") or "") or None
                            rec_at = msg.get("received_at")
                            apply_payment(
                                amt,
                                seq_no=seq,
                                received_at=int(rec_at) if rec_at else None,
                            )
                except websocket.WebSocketTimeoutException:
                    ws.send("ping")
        except Exception as exc:
            print(f"[kiosk-ws] Reconnecting in {backoff:.0f}s: {exc}", flush=True)
        finally:
            ws_connected.clear()
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass
        time.sleep(backoff)
        backoff = min(backoff * 1.5, 30.0)


def enter_print_paused(
    expected_version: int,
    code: str,
    detail: str,
    can_resume: bool,
) -> None:
    global state_version
    cloud_oid = None
    with state_lock:
        if state_version != expected_version:
            return
        printed_sheets = int(machine_state.get("next_sheet_index") or 0)
        cloud_oid = machine_state.get("cloud_order_id")
        state_version += 1
        machine_state["screen"] = "print_paused"
        machine_state["pause_requested"] = False
        machine_state["print_issue_code"] = code
        machine_state["print_issue_detail"] = detail
        machine_state["can_resume_cups"] = can_resume
        machine_state["can_release_pin"] = bool(
            cloud_oid and RELEASE_PIN_ON_PRINT_ERROR and printed_sheets == 0
        )
        machine_state["status_text"] = detail
        persist_snap = dict(machine_state)

    persist_state_snapshot(persist_snap)
    if cloud_oid:
        notify_cloud_status_async(cloud_oid, "paused")


def monitor_single_sheet(
    expected_version: int,
    cups_job_id: str,
    copy_num: int,
    page_num: int,
    pages: int,
    copies: int,
    total_sheets: int,
) -> str:
    """Wait for one single-sheet CUPS job. Returns 'completed', 'paused', or 'aborted'."""
    if DRY_RUN:
        sim_s = 2.5 if total_sheets <= 5 else 1.0
        deadline = time.monotonic() + sim_s
        while time.monotonic() < deadline:
            with state_lock:
                if state_version != expected_version:
                    return "aborted"
            time.sleep(0.25)
        return "completed"

    deadline = time.monotonic() + max(60.0, float(PRINT_TIMEOUT_PER_SHEET))
    unhealthy_strikes = 0
    pos_label = (
        f"Page {page_num} of {pages} · Copy {copy_num} of {copies}"
        if copies > 1
        else f"Page {page_num} of {pages}"
    )

    while True:
        with state_lock:
            if state_version != expected_version:
                return "aborted"

        job_state = get_job_state(cups_job_id, PRINTER_NAME)
        if job_state == "completed":
            return "completed"

        health = sync_printer_health(max_age_s=0.0)
        if not health["healthy"]:
            unhealthy_strikes += 1
            if unhealthy_strikes >= 2:
                enter_print_paused(
                    expected_version,
                    code=health["code"],
                    detail=f"Stopped on {pos_label}. {health['message']}",
                    can_resume=True,
                )
                return "paused"
        else:
            unhealthy_strikes = 0

        if job_state == "missing":
            enter_print_paused(
                expected_version,
                code="cancelled",
                detail=f"Stopped on {pos_label}. Job was cancelled on the printer. Tap Resume Print to continue from here.",
                can_resume=True,
            )
            return "paused"

        if time.monotonic() >= deadline:
            enter_print_paused(
                expected_version,
                code="stalled",
                detail=f"Printer stalled on {pos_label}. Check paper, ink, or jams, then tap Resume Print.",
                can_resume=True,
            )
            return "paused"

        time.sleep(0.75)


def execute_hardware_job(
    expected_version: int,
    start_sheet_idx: int = 0,
    skip_scan: bool = False,
    resume_active_job_id: str | None = None,
) -> None:
    global state_version
    cur_ver = expected_version
    with state_lock:
        if state_version != cur_ver:
            return
        snap = dict(machine_state)

    temp_long_pdf = None
    try:
        size = snap["paper_size"]
        color = snap["color_mode"]
        copies = max(1, int(snap["copies"]))
        pages = max(1, int(snap.get("pages") or 1))
        total_sheets = pages * copies
        cloud_order_id = snap.get("cloud_order_id")
        media_flag = f"media={MEDIA_MAP.get(size, 'A4')}"
        color_flag = "ColorModel=Gray" if color == "bw" else "ColorModel=RGB"

        pdf_path = snap.get("file_path")

        # Scan once for photocopies and keep the scanned PDF until all copies finish
        if not DRY_RUN and snap["job_type"] == "photocopy" and not (skip_scan and pdf_path and os.path.exists(pdf_path)):
            scan_jpg = os.path.join(UPLOAD_FOLDER, f"scan_{cur_ver}.jpg")
            scan_pdf = os.path.join(UPLOAD_FOLDER, f"scan_{cur_ver}.pdf")
            scan_mode = "Gray" if color == "bw" else "Color"
            try:
                with open(scan_jpg, "wb") as f:
                    subprocess.run(
                        ["scanimage", "--resolution", "300", f"--mode={scan_mode}", "--format=jpeg"],
                        stdout=f,
                        timeout=60,
                        check=True,
                    )
                with Image.open(scan_jpg) as im:
                    im.convert("RGB").save(scan_pdf, "PDF", resolution=300.0)
            finally:
                safe_remove(scan_jpg)

            with state_lock:
                if state_version != cur_ver:
                    safe_remove(scan_pdf)
                    return
                machine_state["file_path"] = scan_pdf
                persist_snap = dict(machine_state)
            persist_state_snapshot(persist_snap)
            pdf_path = scan_pdf

        if not DRY_RUN and (not pdf_path or not os.path.exists(pdf_path)):
            raise RuntimeError("Print file is missing.")

        page_color_modes = [color] * pages
        if pdf_path and os.path.exists(pdf_path):
            try:
                page_color_modes = extract_page_color_modes(PdfReader(pdf_path), pages, color)
            except Exception:
                page_color_modes = [color] * pages

        print_pdf_path = pdf_path
        if not DRY_RUN and size == "long":
            temp_long_pdf = os.path.join(UPLOAD_FOLDER, f"long_legal_{cur_ver}.pdf")
            prepare_folio_on_legal_pdf(pdf_path, temp_long_pdf)
            print_pdf_path = temp_long_pdf

        sheet_idx = max(0, min(start_sheet_idx, total_sheets))

        while sheet_idx < total_sheets:
            copy_num, page_num = _sheet_coords(sheet_idx, pages)
            sheet_label = (
                f"Printing page {page_num} of {pages} · Copy {copy_num} of {copies}..."
                if copies > 1
                else f"Printing page {page_num} of {pages}..."
            )

            # Check for a clean user pause BEFORE submitting the next sheet
            paused_now = False
            with state_lock:
                if state_version != cur_ver:
                    return
                if machine_state.get("pause_requested"):
                    next_copy, next_page = _sheet_coords(sheet_idx, pages)
                    next_label = (
                        f"Page {next_page} of {pages} · Copy {next_copy} of {copies}"
                        if copies > 1
                        else f"Page {next_page} of {pages}"
                    )
                    detail = f"Paused cleanly before {next_label}. Tap Resume Print to continue from here."
                    state_version += 1
                    machine_state.update({
                        "screen": "print_paused",
                        "cups_job_id": None,
                        "pause_requested": False,
                        "next_sheet_index": sheet_idx,
                        "current_copy": next_copy,
                        "current_page": next_page,
                        "print_issue_code": "user_paused",
                        "print_issue_detail": detail,
                        "can_resume_cups": True,
                        "can_release_pin": bool(
                            cloud_order_id and RELEASE_PIN_ON_PRINT_ERROR and sheet_idx == 0
                        ),
                        "status_text": detail,
                    })
                    persist_snap = dict(machine_state)
                    paused_now = True
                else:
                    state_version += 1
                    cur_ver = state_version
                    machine_state.update({
                        "next_sheet_index": sheet_idx,
                        "total_sheets": total_sheets,
                        "current_copy": copy_num,
                        "current_page": page_num,
                        "status_text": sheet_label,
                    })
                    persist_snap = dict(machine_state)

            persist_state_snapshot(persist_snap)
            if paused_now:
                if cloud_order_id:
                    notify_cloud_status_async(cloud_order_id, "paused")
                return

            # Submit this single sheet
            if resume_active_job_id:
                cups_job_id = resume_active_job_id
                resume_active_job_id = None
            elif DRY_RUN:
                cups_job_id = f"DRY_RUN-{sheet_idx + 1}"
            else:
                sheet_color = (
                    page_color_modes[page_num - 1]
                    if 0 <= (page_num - 1) < len(page_color_modes)
                    else color
                )
                sheet_color_flag = "ColorModel=Gray" if sheet_color == "bw" else "ColorModel=RGB"
                cups_job_id = submit_print_job(
                    pdf_path=print_pdf_path,
                    copies=1,
                    media_flag=media_flag,
                    color_flag=sheet_color_flag,
                    printer=PRINTER_NAME,
                    page_ranges=str(page_num) if pages > 1 else None,
                )

            with state_lock:
                if state_version != cur_ver:
                    if not DRY_RUN:
                        cancel_job(cups_job_id)
                    return
                machine_state["cups_job_id"] = cups_job_id
                persist_snap = dict(machine_state)
            persist_state_snapshot(persist_snap)

            outcome = monitor_single_sheet(
                cur_ver, cups_job_id, copy_num, page_num, pages, copies, total_sheets
            )
            if outcome != "completed":
                return

            # Sheet finished cleanly — advance pointer to the next sheet
            sheet_idx += 1
            with state_lock:
                if state_version != cur_ver:
                    return
                machine_state["cups_job_id"] = None
                machine_state["next_sheet_index"] = sheet_idx
                persist_snap = dict(machine_state)
            persist_state_snapshot(persist_snap)

        # Only mark cloud order complete and delete files once all sheets finish
        complete_cloud_order_remote(cloud_order_id)

        with state_lock:
            if state_version != cur_ver:
                return
            state_version += 1
            done_ver = state_version
            machine_state["cups_job_id"] = None
            machine_state["pause_requested"] = False
            machine_state["screen"] = "done"
            machine_state["status_text"] = (
                "DRY RUN complete! No physical paper was printed."
                if DRY_RUN
                else "Printing complete! Collect your pages below."
            )
            persist_snap = dict(machine_state)
        persist_state_snapshot(persist_snap)
        time.sleep(5)
        reset_state(expected_version=done_ver)

    except Exception as exc:
        print(f"[print] Hardware error: {exc}", flush=True)
        enter_print_paused(
            cur_ver,
            code="error",
            detail=f"Printer error: {exc}",
            can_resume=True,
        )
    finally:
        safe_remove(temp_long_pdf)


@app.route("/")
@app.route("/kiosk")
def kiosk():
    return render_template("kiosk.html", upload_qr=snapshot_state().get("upload_qr", ""))


@app.route("/api/health", methods=["GET"])
def get_health():
    health = sync_printer_health(max_age_s=2.0)
    with state_lock:
        screen = machine_state.get("screen", "home")
        busy = screen in ("printing", "print_paused")
    return jsonify({
        "ok": True,
        "printer_healthy": bool(health["healthy"]),
        "printer_warning": "" if health["healthy"] else str(health.get("message") or ""),
        "busy": busy,
        "screen": screen,
        "dry_run": DRY_RUN,
    })


@app.route("/api/state", methods=["GET"])
def get_state():
    sync_printer_health(max_age_s=3.0)
    client_ver = request.args.get("v")
    with state_lock:
        if client_ver is not None:
            try:
                if int(client_ver) == state_version:
                    return "", 204
            except ValueError:
                pass
        return jsonify(public_state_locked())


@app.route("/api/configure", methods=["POST"])
def configure_job():
    global state_version
    health = sync_printer_health(max_age_s=0.0)
    if not health["healthy"]:
        return jsonify({"error": f"Printer needs attention: {health['message']}"}), 503

    data = request.get_json(silent=True) or {}
    job_type = str(data.get("job_type", "pdf"))
    color = str(data.get("color_mode", "bw"))
    size = str(data.get("paper_size", "a4"))
    try:
        copies = int(data.get("copies", 1))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid copy count."}), 400

    if job_type not in VALID_JOBS or color not in VALID_COLORS or size not in VALID_SIZES:
        return jsonify({"error": "Invalid print configuration."}), 400
    copies = max(1, min(500, copies))

    with state_lock:
        if machine_state["screen"] in ("printing", "print_paused"):
            return jsonify({"error": "Another print job is currently active on this kiosk."}), 409

    sid = None
    if job_type == "pdf":
        sid = secrets.token_urlsafe(9).replace("-", "").replace("_", "")[:12]
        if CLOUD_URL and PI_SECRET and not register_walkin_session_remote(sid):
            return jsonify({"error": "Could not reach cloud server. Check internet."}), 502

    order_to_release = None
    old_upload_session = None
    busy_conflict = False
    with state_lock:
        if machine_state["screen"] in ("printing", "print_paused"):
            busy_conflict = True
        else:
            if machine_state["screen"] == "load_paper" and machine_state.get("cloud_order_id"):
                order_to_release = machine_state.get("cloud_order_id")
            old_path = machine_state.get("file_path")
            old_job_id = machine_state.get("cups_job_id")
            old_upload_session = machine_state.get("upload_session")
            state_version += 1
            common_reset = {
                "cups_job_id": None,
                "print_issue_code": "",
                "print_issue_detail": "",
                "next_sheet_index": 0,
                "total_sheets": 1,
                "current_copy": 1,
                "current_page": 1,
                "pause_requested": False,
                "can_resume_cups": False,
                "can_release_pin": False,
            }
            if job_type == "photocopy":
                total = round(float(PHOTOCOPY_PRICING[color][size] * copies), 2)
                machine_state.update({
                    **common_reset,
                    "screen": "payment",
                    "job_type": "photocopy",
                    "color_mode": color,
                    "paper_size": size,
                    "copies": copies,
                    "pages": 1,
                    "sheets_needed": copies,
                    "total_sheets": copies,
                    "amount_due": total,
                    "payment_method": None,
                    "payable_amount": 0.0,
                    "payment_qr": "",
                    "payment_error": "",
                    "payment_started_at": int(time.time() * 1000),
                    "file_path": None,
                    "upload_session": None,
                    "cloud_order_id": None,
                    "status_text": f"Photocopy · {copies}x {size.upper()} · {color.upper()}",
                })
            else:
                machine_state.update({
                    **common_reset,
                    "screen": "print_qr",
                    "job_type": "pdf",
                    "color_mode": color,
                    "paper_size": size,
                    "copies": copies,
                    "pages": 1,
                    "sheets_needed": 1,
                    "amount_due": 0.0,
                    "payment_method": None,
                    "payable_amount": 0.0,
                    "payment_qr": "",
                    "payment_error": "",
                    "payment_started_at": 0,
                    "file_path": None,
                    "cloud_order_id": None,
                    "upload_session": sid,
                    "upload_qr": build_walkin_qr(sid, color, size),
                    "status_text": f"Print PDF · {copies}x {size.upper()} · {color.upper()}",
                })
            persist_snap = dict(machine_state)
            snap = public_state_locked()

    if busy_conflict:
        if sid:
            revoke_walkin_session_async(sid)
        return jsonify({"error": "Another print job is currently active on this kiosk."}), 409

    persist_state_snapshot(persist_snap)
    if job_type != "pdf" and old_upload_session:
        revoke_walkin_session_async(old_upload_session)
    if old_job_id and not DRY_RUN:
        cancel_job(old_job_id)
    if order_to_release:
        release_cloud_pin_remote(order_to_release)
    safe_remove(old_path)
    return jsonify(snap)


@app.route("/api/payment/method", methods=["POST"])
def set_payment_method():
    global state_version
    data = request.get_json(silent=True) or {}
    method = data.get("method")
    if method not in ("gcash", "bank"):
        return jsonify({"error": "Invalid payment method. Choose 'gcash' or 'bank'."}), 400
    if not QRPH_ACCOUNT or not QRPH_SUFFIX:
        return jsonify({"error": "Merchant payment QR is not configured in /etc/qopy.env."}), 500

    with state_lock:
        if machine_state["screen"] != "payment":
            return jsonify({"error": "No active payment session."}), 400
        payable = compute_payable_amount(machine_state["amount_due"], method)
        payload = build_qrph_payload(payable if method == "bank" else None)
        state_version += 1
        machine_state.update({
            "payment_method": method,
            "payable_amount": payable,
            "payment_qr": make_qr_data_uri(payload, box_size=7, embed_emblem=True),
            "payment_error": "",
        })
        return jsonify(public_state_locked())


@app.route("/api/pin/redeem", methods=["POST"])
def redeem_pin():
    global state_version, pin_locked_until
    if not CLOUD_URL or not PI_SECRET:
        return jsonify({"error": "Cloud advance-pay is not configured in /etc/qopy.env."}), 500

    health = sync_printer_health(max_age_s=0.0)
    if not health["healthy"]:
        return jsonify({"error": f"Printer needs attention: {health['message']}"}), 503

    pin = str((request.get_json(silent=True) or {}).get("pin", "")).strip()
    if len(pin) != 6 or not pin.isdigit():
        return jsonify({"error": "Enter a valid 6-digit PIN."}), 400

    now_m = time.monotonic()
    with state_lock:
        if machine_state["screen"] in ("printing", "print_paused"):
            return jsonify({"error": "Another print job is currently active on this kiosk."}), 409
        if now_m < pin_locked_until:
            wait = int(pin_locked_until - now_m) + 1
            return jsonify({"error": f"Too many failed attempts. Try again in {wait}s."}), 429

    headers = {"X-Qopy-Secret": PI_SECRET}
    save_path = None
    redeemed_order_id = None
    try:
        with requests.Session() as s:
            res = s.post(
                f"{CLOUD_URL}/api/pi/redeem",
                json={"pin": pin, "kiosk_id": KIOSK_ID},
                headers=headers,
                timeout=10,
            )
            if res.status_code != 200:
                if res.status_code == 404:
                    with state_lock:
                        now_f = time.monotonic()
                        pin_fail_times[:] = [t for t in pin_fail_times if now_f - t < PIN_WINDOW_S]
                        pin_fail_times.append(now_f)
                        if len(pin_fail_times) >= PIN_MAX_FAILS:
                            pin_locked_until = now_f + PIN_LOCKOUT_S
                            pin_fail_times.clear()
                try:
                    err_msg = res.json().get("error", "Invalid or unpaid PIN.")
                except ValueError:
                    err_msg = "Invalid or unpaid PIN."
                return jsonify({"error": err_msg}), res.status_code
            job = res.json()
            redeemed_order_id = job.get("order_id")

            save_path = os.path.join(UPLOAD_FOLDER, f"cloud_{job['order_id']}.pdf")
            with s.get(
                f"{CLOUD_URL}/api/pi/download/{job['order_id']}",
                headers=headers,
                stream=True,
                timeout=120,
            ) as pdf_res:
                pdf_res.raise_for_status()
                with open(save_path, "wb") as f:
                    for chunk in pdf_res.iter_content(chunk_size=65536):
                        if chunk:
                            f.write(chunk)
    except Exception:
        safe_remove(save_path)
        if redeemed_order_id:
            release_cloud_pin_remote(redeemed_order_id)
        return jsonify({"error": "Could not reach cloud server. Check internet."}), 502

    busy_conflict = False
    prev_order_to_release = None
    old_upload_session = None
    with state_lock:
        if machine_state["screen"] in ("printing", "print_paused"):
            busy_conflict = True
        else:
            if machine_state["screen"] == "load_paper" and machine_state.get("cloud_order_id"):
                prev_order_to_release = machine_state.get("cloud_order_id")
            old_path = machine_state.get("file_path")
            old_job_id = machine_state.get("cups_job_id")
            old_upload_session = machine_state.get("upload_session")
            pin_fail_times.clear()
            state_version += 1
            machine_state.update({
                "screen": "load_paper",
                "job_type": "pdf",
                "color_mode": job["color_mode"],
                "paper_size": job["paper_size"],
                "copies": job["copies"],
                "pages": job["pages"],
                "sheets_needed": job["sheets_needed"],
                "amount_due": job["amount_due"],
                "payment_method": None,
                "payable_amount": 0.0,
                "payment_qr": "",
                "payment_error": "",
                "payment_started_at": 0,
                "file_path": save_path,
                "upload_session": None,
                "cloud_order_id": job["order_id"],
                "cups_job_id": None,
                "print_issue_code": "",
                "print_issue_detail": "",
                "next_sheet_index": 0,
                "total_sheets": job["sheets_needed"],
                "current_copy": 1,
                "current_page": 1,
                "pause_requested": False,
                "can_resume_cups": False,
                "can_release_pin": False,
                "status_text": (
                    f"PIN Redeemed · {job['pages']}p · {job.get('light_pages', 0)}L/"
                    f"{job.get('heavy_pages', 0)}H × {job['copies']}"
                ),
            })
            persist_snap = dict(machine_state)
            snap = public_state_locked()

    if busy_conflict:
        safe_remove(save_path)
        if redeemed_order_id:
            release_cloud_pin_remote(redeemed_order_id)
        return jsonify({"error": "Another print job is currently active on this kiosk."}), 409

    persist_state_snapshot(persist_snap)
    if old_upload_session:
        revoke_walkin_session_async(old_upload_session)
    if prev_order_to_release and prev_order_to_release != redeemed_order_id:
        release_cloud_pin_remote(prev_order_to_release)
    if old_job_id and not DRY_RUN:
        cancel_job(old_job_id)
    if old_path and old_path != save_path:
        safe_remove(old_path)
    return jsonify(snap)


@app.route("/api/print/confirm", methods=["POST"])
def confirm_print():
    global state_version
    with state_lock:
        if machine_state["screen"] != "load_paper":
            return jsonify({"status": "ignored", "reason": "Not waiting for paper"}), 400
        pages = max(1, int(machine_state.get("pages") or 1))
        copies = max(1, int(machine_state.get("copies") or 1))
        state_version += 1
        print_ver = state_version
        machine_state.update({
            "screen": "printing",
            "cups_job_id": None,
            "print_issue_code": "",
            "print_issue_detail": "",
            "next_sheet_index": 0,
            "total_sheets": pages * copies,
            "current_copy": 1,
            "current_page": 1,
            "pause_requested": False,
            "can_resume_cups": False,
            "can_release_pin": False,
            "status_text": "Starting print job...",
        })
        persist_snap = dict(machine_state)
        snap = public_state_locked()

    persist_state_snapshot(persist_snap)
    threading.Thread(target=execute_hardware_job, args=(print_ver, 0, False), daemon=True).start()
    return jsonify(snap)


@app.route("/api/print/pause", methods=["POST"])
def pause_active_print():
    """First tap pauses cleanly after current sheet; second tap (or force=true) stops immediately."""
    global state_version
    data = request.get_json(silent=True) or {}
    force = bool(data.get("force", False))

    job_to_cancel = None
    cloud_oid = None
    with state_lock:
        if machine_state["screen"] != "printing":
            return jsonify({"error": "No active print job to pause."}), 400

        cur_page = int(machine_state.get("current_page") or 1)
        cur_copy = int(machine_state.get("current_copy") or 1)
        pages = max(1, int(machine_state.get("pages") or 1))
        copies = max(1, int(machine_state.get("copies") or 1))
        printed_sheets = int(machine_state.get("next_sheet_index") or 0)
        total_sheets = max(1, int(machine_state.get("total_sheets") or (pages * copies)))
        already_requested = bool(machine_state.get("pause_requested"))

        # Graceful pause: let the current sheet finish, pause before the next sheet
        if not force and not already_requested:
            machine_state["pause_requested"] = True
            if printed_sheets + 1 >= total_sheets:
                machine_state["status_text"] = "Finishing final page..."
            else:
                machine_state["status_text"] = f"Pausing after Page {cur_page} finishes..."
            return jsonify(public_state_locked())

        # Force stop: cancel current sheet and stay on its index
        job_to_cancel = machine_state.get("cups_job_id")
        cloud_oid = machine_state.get("cloud_order_id")
        pos_label = (
            f"Page {cur_page} of {pages} · Copy {cur_copy} of {copies}"
            if copies > 1
            else f"Page {cur_page} of {pages}"
        )
        detail = f"Stopped on {pos_label}. Clear any jam or check ink/paper, then tap Resume Print to continue from here."
        state_version += 1
        machine_state.update({
            "screen": "print_paused",
            "cups_job_id": None,
            "pause_requested": False,
            "print_issue_code": "user_paused",
            "print_issue_detail": detail,
            "can_resume_cups": True,
            "can_release_pin": bool(
                cloud_oid and RELEASE_PIN_ON_PRINT_ERROR and printed_sheets == 0
            ),
            "status_text": detail,
        })
        persist_snap = dict(machine_state)
        snap = public_state_locked()

    persist_state_snapshot(persist_snap)
    if job_to_cancel and not DRY_RUN:
        cancel_job(job_to_cancel)
    if cloud_oid:
        notify_cloud_status_async(cloud_oid, "paused")
    return jsonify(snap)


@app.route("/api/print/resume", methods=["POST"])
def resume_paused_print():
    """Continue printing from the exact unfinished or next unprinted sheet."""
    global state_version
    with state_lock:
        if machine_state["screen"] != "print_paused":
            return jsonify({"error": "No paused job to resume."}), 400
        old_job_id = machine_state.get("cups_job_id")
        issue_code = machine_state.get("print_issue_code")
        cloud_oid = machine_state.get("cloud_order_id")
        next_idx = int(machine_state.get("next_sheet_index") or 0)
        total_sheets = max(1, int(machine_state.get("total_sheets") or 1))
        if next_idx >= total_sheets:
            next_idx = max(0, total_sheets - 1)

    # For out-of-paper or cover-open, keep the held CUPS job if it's still active
    # For jams or user pauses, cancel any lingering job and confirm removal before re-spooling.
    reuse_job_id = None
    if old_job_id and not DRY_RUN and issue_code in ("media_empty", "cover", "stalled"):
        if get_job_state(old_job_id, PRINTER_NAME) == "active":
            reuse_job_id = old_job_id

    if old_job_id and not reuse_job_id and not DRY_RUN:
        cancel_job(old_job_id)
        cancel_deadline = time.monotonic() + 3.0
        while time.monotonic() < cancel_deadline:
            if get_job_state(old_job_id, PRINTER_NAME) != "active":
                break
            time.sleep(0.3)

    resume_printer_and_job(reuse_job_id, PRINTER_NAME)
    sync_printer_health(max_age_s=0.0)

    with state_lock:
        if machine_state["screen"] != "print_paused":
            return jsonify(public_state_locked())
        state_version += 1
        resume_ver = state_version
        machine_state.update({
            "screen": "printing",
            "cups_job_id": reuse_job_id,
            "pause_requested": False,
            "print_issue_code": "",
            "print_issue_detail": "",
            "status_text": "Resuming print job...",
        })
        persist_snap = dict(machine_state)
        snap = public_state_locked()

    persist_state_snapshot(persist_snap)
    if cloud_oid:
        notify_cloud_status_async(cloud_oid, "printing")
    threading.Thread(
        target=execute_hardware_job,
        args=(resume_ver, next_idx, True, reuse_job_id),
        daemon=True,
    ).start()
    return jsonify(snap)


@app.route("/api/reset", methods=["POST"])
def api_reset():
    return jsonify(reset_state(release_cloud_pin=True))


@app.route("/api/payment-webhook", methods=["POST"])
def payment_webhook():
    if not PI_SECRET or not hmac.compare_digest(request.headers.get("X-Qopy-Secret", ""), PI_SECRET):
        return jsonify({"error": "Unauthorized"}), 401

    payload = request.get_json(silent=True) or {}
    try:
        paid = round(float(payload.get("amount", 0)), 2)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid amount."}), 400

    seq = str(payload.get("seq_no") or "") or None
    accepted, result = apply_payment(paid, seq_no=seq)
    return jsonify(result), (200 if accepted else 400)


_recovered_paths = recover_from_crash()
cleanup_stale_uploads(keep_paths=_recovered_paths)
revoke_walkin_session_async(None)
sync_printer_health(max_age_s=0.0)
threading.Thread(target=walkin_worker_loop, daemon=True).start()
threading.Thread(target=cloud_ws_loop, daemon=True).start()
threading.Thread(target=cloud_outbox_loop, daemon=True).start()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False)
