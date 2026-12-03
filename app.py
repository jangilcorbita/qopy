import base64
import io
import os
import re
import secrets
import subprocess
import threading
import time
from flask import Flask, abort, jsonify, render_template, request
from PIL import Image
from pypdf import PdfReader
import qrcode
from werkzeug.utils import secure_filename

app = Flask(__name__)

# Set to False once Epson_L3210 is connected
DRY_RUN = False
PRINTER_NAME = "Epson_L3210"

MEDIA_MAP = {
    "a4": "A4",
    "short": "Letter",
    "long": "Legal",
}

PRICING = {
    "bw": {"a4": 3, "short": 3, "long": 4},
    "color": {"a4": 6, "short": 6, "long": 8},
}

UPLOAD_FOLDER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "uploads")
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

ACTIVE_UPLOAD_TOKEN = secrets.token_urlsafe(6)


def get_tunnel_url() -> str:
    try:
        with open("/tmp/qopy_tunnel.log", "r") as f:
            match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", f.read())
            if match:
                return match.group(0)
    except FileNotFoundError:
        pass
    return "http://localhost:5000"


def generate_qr_base64(data: str) -> str:
    img = qrcode.make(data)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("utf-8")


def rotate_upload_token() -> str:
    global ACTIVE_UPLOAD_TOKEN
    ACTIVE_UPLOAD_TOKEN = secrets.token_urlsafe(6)
    return ACTIVE_UPLOAD_TOKEN


def get_upload_qr() -> str:
    upload_url = f"{get_tunnel_url()}/upload?token={ACTIVE_UPLOAD_TOKEN}"
    return generate_qr_base64(upload_url)


machine_state = {
    "screen": "home",
    "job_type": "pdf",
    "file_path": None,
    "paper_size": "a4",
    "color_mode": "bw",
    "pages": 1,
    "copies": 1,
    "sheets_needed": 1,
    "amount_due": 0,
    "status_text": "Ready",
    "upload_qr": "",
}


def reset_state():
    if machine_state["file_path"] and os.path.exists(machine_state["file_path"]):
        try:
            os.remove(machine_state["file_path"])
        except OSError:
            pass

    rotate_upload_token()
    machine_state.update({
        "screen": "home",
        "job_type": "pdf",
        "file_path": None,
        "paper_size": "a4",
        "color_mode": "bw",
        "pages": 1,
        "copies": 1,
        "sheets_needed": 1,
        "amount_due": 0,
        "status_text": "Ready",
        "upload_qr": get_upload_qr(),
    })


def execute_hardware_job():
    try:
        size = machine_state["paper_size"]
        color = machine_state["color_mode"]
        copies = str(machine_state["copies"])
        media_flag = f"media={MEDIA_MAP.get(size, 'A4')}"
        color_flag = "ColorModel=Gray" if color == "bw" else "ColorModel=RGB"

        if DRY_RUN:
            time.sleep(4)
        else:
            if machine_state["job_type"] == "photocopy":
                scan_jpg = os.path.join(UPLOAD_FOLDER, "scan.jpg")
                scan_pdf = os.path.join(UPLOAD_FOLDER, "scan.pdf")
                scan_mode = "Gray" if color == "bw" else "Color"

                with open(scan_jpg, "wb") as f:
                    subprocess.run(
                        ["scanimage", "--resolution", "300", f"--mode={scan_mode}", "--format=jpeg"],
                        stdout=f,
                        check=True,
                    )
                with Image.open(scan_jpg) as im:
                    im.convert("RGB").save(scan_pdf, "PDF", resolution=300.0)
                subprocess.run(
                    [
                        "lp",
                        "-d", PRINTER_NAME,
                        "-n", copies,
                        "-o", media_flag,
                        "-o", color_flag,
                        "-o", "fit-to-page",
                        "-o", "position=center",
                        scan_pdf,
                    ],
                    check=True,
                )
                for path in (scan_jpg, scan_pdf):
                    if os.path.exists(path):
                        os.remove(path)

            elif machine_state["job_type"] == "pdf":
                pdf_path = machine_state["file_path"]
                subprocess.run(
                    [
                        "lp",
                        "-d", PRINTER_NAME,
                        "-n", copies,
                        "-o", media_flag,
                        "-o", color_flag,
                        "-o", "fit-to-page",
                        "-o", "position=center",
                        pdf_path,
                    ],
                    check=True,
                )
                if pdf_path and os.path.exists(pdf_path):
                    os.remove(pdf_path)

        machine_state["screen"] = "done"
        machine_state["status_text"] = "Printing complete! Collect your pages below."
        time.sleep(5)
        reset_state()

    except Exception as e:
        machine_state["screen"] = "error"
        machine_state["status_text"] = f"Hardware error: {e}"
        time.sleep(6)
        reset_state()


@app.route("/")
@app.route("/kiosk")
def kiosk():
    qr_b64 = get_upload_qr()
    machine_state["upload_qr"] = qr_b64
    return render_template("kiosk.html", upload_qr=qr_b64)


@app.route("/api/state", methods=["GET"])
def get_state():
    return jsonify(machine_state)


@app.route("/api/configure", methods=["POST"])
def configure_job():
    data = request.json or {}
    job_type = data.get("job_type", "pdf")
    color = data.get("color_mode", "bw")
    size = data.get("paper_size", "a4")
    copies = max(1, min(500, int(data.get("copies", 1))))

    machine_state.update({
        "job_type": job_type,
        "color_mode": color,
        "paper_size": size,
        "copies": copies,
    })

    if job_type == "photocopy":
        total = PRICING[color][size] * copies
        machine_state.update({
            "screen": "payment",
            "pages": 1,
            "sheets_needed": copies,
            "amount_due": total,
            "status_text": f"Photocopy • {copies}x {size.upper()} ({color.upper()})",
        })
    else:
        rotate_upload_token()
        machine_state.update({
            "screen": "print_qr",
            "status_text": f"Print PDF • {copies}x {size.upper()} ({color.upper()})",
            "upload_qr": get_upload_qr(),
        })

    return jsonify(machine_state)


@app.route("/api/print/confirm", methods=["POST"])
def confirm_print():
    if machine_state["screen"] != "load_paper":
        return jsonify({"status": "ignored", "reason": "Not waiting for paper"}), 400

    machine_state["screen"] = "printing"
    machine_state["status_text"] = "Printing your document..."
    threading.Thread(target=execute_hardware_job, daemon=True).start()
    return jsonify(machine_state)


@app.route("/api/reset", methods=["POST"])
def api_reset():
    reset_state()
    return jsonify(machine_state)


@app.route("/upload", methods=["GET", "POST"])
def upload():
    token = request.args.get("token") or request.form.get("token")
    if token != ACTIVE_UPLOAD_TOKEN:
        abort(403, description="Session expired. Please scan the QR code on the qopy screen again.")

    if request.method == "GET":
        return render_template("upload.html", state=machine_state, token=token)

    file = request.files.get("pdf_file")
    if not file or not file.filename.lower().endswith(".pdf"):
        return render_template("upload.html", state=machine_state, token=token, error="Only PDF files are accepted.")

    filename = secure_filename(file.filename)
    save_path = os.path.join(UPLOAD_FOLDER, filename)
    file.save(save_path)

    try:
        reader = PdfReader(save_path)
        num_pages = len(reader.pages)
    except Exception:
        os.remove(save_path)
        return render_template("upload.html", state=machine_state, token=token, error="Could not read PDF. Ensure it is not password-protected.")

    size = machine_state["paper_size"]
    color = machine_state["color_mode"]
    copies = machine_state["copies"]
    sheets_needed = num_pages * copies
    total = PRICING[color][size] * sheets_needed

    rotate_upload_token()
    machine_state.update({
        "screen": "payment",
        "file_path": save_path,
        "pages": num_pages,
        "sheets_needed": sheets_needed,
        "amount_due": total,
        "status_text": f"{filename} • {num_pages}p × {copies} • {size.upper()} ({color.upper()})",
        "upload_qr": get_upload_qr(),
    })
    return render_template("upload.html", state=machine_state, success=True, total=total, pages=num_pages)


@app.route("/api/payment-webhook", methods=["GET", "POST"])
def payment_webhook():
    """
    Accepts either:
    - ?amount=12
    - ?text=You+have+received+PHP+12.00+of+GCash...
    """
    if machine_state["screen"] != "payment":
        return jsonify({"status": "ignored", "reason": "No active payment session"}), 400

    paid_amount = 0.0
    if "amount" in request.args:
        paid_amount = float(request.args.get("amount", 0))
    else:
        raw_text = request.args.get("text") or (request.json or {}).get("text", "")
        match = re.search(r"PHP\s*(\d+(?:\.\d{1,2})?)", raw_text, re.IGNORECASE)
        if match:
            paid_amount = float(match.group(1))

    if paid_amount >= machine_state["amount_due"]:
        machine_state["screen"] = "load_paper"
        machine_state["status_text"] = "Payment confirmed! Please insert your bond paper."
        return jsonify({"status": "waiting_for_paper", "paid": paid_amount})

    return jsonify({
        "status": "insufficient",
        "paid": paid_amount,
        "required": machine_state["amount_due"],
    }), 400


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=True)