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
import qrcode
import requests
import websocket
from werkzeug.utils import secure_filename
from pricing import calculate_pdf_ink_price

app = Flask(__name__)

# Per-unit configuration from /etc/qopy.env
KIOSK_ID = os.environ.get("QOPY_KIOSK_ID", "kiosk-01").strip() or "kiosk-01"
PRINTER_NAME = os.environ.get("QOPY_PRINTER_NAME", "Epson_L3210").strip()
DRY_RUN = os.environ.get("QOPY_DRY_RUN", "false").strip().lower() in ("1", "true", "yes")
CLOUD_URL = os.environ.get("QOPY_CLOUD_URL", "").rstrip("/")
PI_SECRET = os.environ.get("QOPY_PI_SECRET", "")
QRPH_ACCOUNT = os.environ.get("QOPY_QRPH_ACCOUNT", "").strip()
QRPH_SUFFIX = os.environ.get("QOPY_QRPH_SUFFIX", "").strip()

OTHER_BANK_MIN_PHP = 10.00
PIN_MAX_FAILS = 5
PIN_WINDOW_S = 60.0
PIN_LOCKOUT_S = 30.0
VALID_JOBS = {"pdf", "photocopy"}
VALID_COLORS = {"bw", "color"}
VALID_SIZES = {"a4", "short", "long"}
MEDIA_MAP = {"a4": "A4", "short": "Letter", "long": "Legal"}
PHOTOCOPY_PRICING = {
    "bw": {"a4": 3, "short": 3, "long": 4},
    "color": {"a4": 6, "short": 6, "long": 8},
}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_FOLDER = os.path.join(BASE_DIR, "uploads")
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

QR_EMBLEM_PATH = os.path.join(BASE_DIR, "static", "qr_emblem.png")
QR_EMBLEM_IMG = None
if os.path.exists(QR_EMBLEM_PATH):
    try:
        with Image.open(QR_EMBLEM_PATH) as _im:
            QR_EMBLEM_IMG = _im.convert("RGBA")
    except OSError:
        QR_EMBLEM_IMG = None

state_lock = threading.Lock()
state_version = 0
pin_fail_times: list[float] = []
pin_locked_until = 0.0
processed_seq_nos: deque[str] = deque(maxlen=250)
walkin_wake = threading.Event()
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
    }


machine_state = default_state()


def snapshot_state() -> dict:
    with state_lock:
        return dict(machine_state)


def public_state_locked() -> dict:
    snap = dict(machine_state)
    snap.pop("file_path", None)
    snap["state_version"] = state_version
    return snap


def safe_remove(path: str | None) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def cleanup_stale_uploads() -> None:
    try:
        for name in os.listdir(UPLOAD_FOLDER):
            if name == ".gitkeep":
                continue
            path = os.path.join(UPLOAD_FOLDER, name)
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


def build_walkin_qr(session_id: str) -> str:
    base = CLOUD_URL or "http://127.0.0.1:5000"
    return make_qr_data_uri(f"{base}/?session={session_id}&kiosk={quote(KIOSK_ID)}", box_size=6)


def compute_payable_amount(amount_due: float, payment_method: str | None) -> float:
    due = round(float(amount_due or 0), 2)
    return round(max(due, OTHER_BANK_MIN_PHP), 2) if payment_method == "bank" else due


def release_cloud_pin_remote(order_id: str) -> None:
    if not order_id or not CLOUD_URL or not PI_SECRET:
        return
    headers = {"X-Qopy-Secret": PI_SECRET}
    for attempt in range(2):
        try:
            res = requests.post(
                f"{CLOUD_URL}/api/pi/release-pin",
                json={"order_id": order_id},
                headers=headers,
                timeout=6,
            )
            if res.ok:
                return
        except Exception:
            pass
        if attempt == 0:
            time.sleep(0.6)


def reset_state(expected_version: int | None = None, release_cloud_pin: bool = False) -> dict:
    global state_version
    order_to_release = None
    with state_lock:
        if expected_version is not None and state_version != expected_version:
            return public_state_locked()
        old_path = machine_state.get("file_path")
        if release_cloud_pin and machine_state.get("screen") == "load_paper" and machine_state.get("cloud_order_id"):
            order_to_release = machine_state.get("cloud_order_id")
        state_version += 1
        machine_state.clear()
        machine_state.update(default_state())
        snap = public_state_locked()

    if order_to_release:
        release_cloud_pin_remote(order_to_release)
    safe_remove(old_path)
    return snap


def apply_payment(
    paid_amount: float,
    seq_no: str | None = None,
    received_at: int | None = None,
) -> tuple[bool, dict]:
    global state_version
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
            return True, {
                "status": "waiting_for_paper",
                "method": method,
                "paid": paid_amount,
                "required": expected,
            }

        msg = f"Received ₱{paid_amount:.2f}. Exact amount required is ₱{expected:.2f}."
        state_version += 1
        machine_state["payment_error"] = msg
        return False, {
            "status": "amount_mismatch",
            "method": method,
            "paid": paid_amount,
            "required": expected,
            "message": msg,
        }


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
                "amount_due": round(float(total), 2),
                "payment_method": None,
                "payable_amount": 0.0,
                "payment_qr": "",
                "payment_error": "",
                "payment_started_at": int(time.time() * 1000),
                "status_text": (
                    f"{filename} • {num_pages}p ({breakdown['light']}L/{breakdown['heavy']}H) "
                    f"× {copies} • {size.upper()} ({color.upper()})"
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


def execute_hardware_job(expected_version: int) -> None:
    global state_version
    try:
        snap = snapshot_state()
        size = snap["paper_size"]
        color = snap["color_mode"]
        copies = str(snap["copies"])
        media_flag = f"media={MEDIA_MAP.get(size, 'A4')}"
        color_flag = "ColorModel=Gray" if color == "bw" else "ColorModel=RGB"
        cloud_order_id = snap.get("cloud_order_id")

        if DRY_RUN:
            time.sleep(4)
        elif snap["job_type"] == "photocopy":
            scan_jpg = os.path.join(UPLOAD_FOLDER, "scan.jpg")
            scan_pdf = os.path.join(UPLOAD_FOLDER, "scan.pdf")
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
                subprocess.run(
                    [
                        "lp", "-d", PRINTER_NAME, "-n", copies,
                        "-o", media_flag, "-o", color_flag,
                        "-o", "fit-to-page", "-o", "position=center",
                        scan_pdf,
                    ],
                    timeout=30,
                    check=True,
                )
            finally:
                safe_remove(scan_jpg)
                safe_remove(scan_pdf)
        elif snap["job_type"] == "pdf":
            pdf_path = snap["file_path"]
            if not pdf_path or not os.path.exists(pdf_path):
                raise RuntimeError("PDF file is missing.")
            subprocess.run(
                [
                    "lp", "-d", PRINTER_NAME, "-n", copies,
                    "-o", media_flag, "-o", color_flag,
                    "-o", "fit-to-page", "-o", "position=center",
                    pdf_path,
                ],
                timeout=30,
                check=True,
            )

        if cloud_order_id and CLOUD_URL and PI_SECRET:
            for attempt in range(3):
                try:
                    res = requests.post(
                        f"{CLOUD_URL}/api/pi/complete",
                        json={"order_id": cloud_order_id},
                        headers={"X-Qopy-Secret": PI_SECRET},
                        timeout=10,
                    )
                    if res.ok:
                        break
                except Exception:
                    pass
                time.sleep(1.5 * (attempt + 1))

        with state_lock:
            if state_version != expected_version:
                return
            state_version += 1
            done_ver = state_version
            machine_state["screen"] = "done"
            machine_state["status_text"] = "Printing complete! Collect your pages below."
        time.sleep(5)
        reset_state(expected_version=done_ver)

    except Exception as exc:
        with state_lock:
            if state_version != expected_version:
                return
            state_version += 1
            err_ver = state_version
            machine_state["screen"] = "error"
            machine_state["status_text"] = f"Hardware error: {exc}"
        time.sleep(6)
        reset_state(expected_version=err_ver)


@app.route("/")
@app.route("/kiosk")
def kiosk():
    return render_template("kiosk.html", upload_qr=snapshot_state().get("upload_qr", ""))


@app.route("/api/state", methods=["GET"])
def get_state():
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
        old_path = machine_state.get("file_path")
        state_version += 1
        if job_type == "photocopy":
            total = round(float(PHOTOCOPY_PRICING[color][size] * copies), 2)
            machine_state.update({
                "screen": "payment",
                "job_type": "photocopy",
                "color_mode": color,
                "paper_size": size,
                "copies": copies,
                "pages": 1,
                "sheets_needed": copies,
                "amount_due": total,
                "payment_method": None,
                "payable_amount": 0.0,
                "payment_qr": "",
                "payment_error": "",
                "payment_started_at": int(time.time() * 1000),
                "file_path": None,
                "upload_session": None,
                "cloud_order_id": None,
                "status_text": f"Photocopy • {copies}x {size.upper()} ({color.upper()})",
            })
        else:
            sid = secrets.token_urlsafe(9).replace("-", "").replace("_", "")[:12]
            machine_state.update({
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
                "upload_qr": build_walkin_qr(sid),
                "status_text": f"Print PDF • {copies}x {size.upper()} ({color.upper()})",
            })
        snap = public_state_locked()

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

    pin = str((request.get_json(silent=True) or {}).get("pin", "")).strip()
    if len(pin) != 6 or not pin.isdigit():
        return jsonify({"error": "Enter a valid 6-digit PIN."}), 400

    now_m = time.monotonic()
    with state_lock:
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

    with state_lock:
        old_path = machine_state.get("file_path")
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
            "status_text": (
                f"PIN Redeemed • {job['pages']}p ({job.get('light_pages', 0)}L/"
                f"{job.get('heavy_pages', 0)}H) × {job['copies']}"
            ),
        })
        snap = public_state_locked()

    if old_path and old_path != save_path:
        safe_remove(old_path)
    return jsonify(snap)


@app.route("/api/print/confirm", methods=["POST"])
def confirm_print():
    global state_version
    with state_lock:
        if machine_state["screen"] != "load_paper":
            return jsonify({"status": "ignored", "reason": "Not waiting for paper"}), 400
        state_version += 1
        print_ver = state_version
        machine_state["screen"] = "printing"
        machine_state["status_text"] = "Printing your document..."
        snap = public_state_locked()

    threading.Thread(target=execute_hardware_job, args=(print_ver,), daemon=True).start()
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


cleanup_stale_uploads()
threading.Thread(target=walkin_worker_loop, daemon=True).start()
threading.Thread(target=cloud_ws_loop, daemon=True).start()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=False)