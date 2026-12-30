import json
import os
import tempfile
import threading
import time
from urllib.parse import quote
import requests
import websocket
from pricing import calculate_pdf_ink_price

CLOUD_URL = os.environ.get("QOPY_CLOUD_URL", "").rstrip("/")
PI_SECRET = os.environ.get("QOPY_PI_SECRET", "")
KIOSK_ID = os.environ.get("QOPY_KIOSK_ID", "kiosk-01").strip() or "kiosk-01"
HEARTBEAT_INTERVAL = 45.0
FALLBACK_POLL_INTERVAL = 12.0

wake_event = threading.Event()
ws_connected = threading.Event()


def build_ws_url() -> str:
    ws_base = CLOUD_URL.replace("https://", "wss://").replace("http://", "ws://")
    return f"{ws_base}/ws?kiosk_id={quote(KIOSK_ID)}"


def process_job(session: requests.Session, job: dict) -> None:
    order_id = job["order_id"]
    print(f"[quote] Processing {order_id} ({job['color_mode']}/{job['paper_size']} x{job['copies']})", flush=True)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            pdf_path = os.path.join(tmpdir, "job.pdf")
            with session.get(f"{CLOUD_URL}/api/pi/download/{order_id}", stream=True, timeout=120) as dl:
                dl.raise_for_status()
                with open(pdf_path, "wb") as f:
                    for chunk in dl.iter_content(chunk_size=65536):
                        if chunk:
                            f.write(chunk)

            total, num_pages, breakdown = calculate_pdf_ink_price(
                pdf_path=pdf_path,
                paper_size=job["paper_size"],
                color_mode=job["color_mode"],
                copies=int(job["copies"]),
            )

        session.post(
            f"{CLOUD_URL}/api/pi/quote-result",
            json={
                "order_id": order_id,
                "ok": True,
                "pages": num_pages,
                "light_pages": breakdown["light"],
                "heavy_pages": breakdown["heavy"],
                "amount_due": total,
            },
            timeout=15,
        ).raise_for_status()
        print(
            f"[quote] Done {order_id}: {num_pages}p ({breakdown['light']}L/{breakdown['heavy']}H) = PHP {total}",
            flush=True,
        )

    except Exception as exc:
        print(f"[quote] Failed {order_id}: {exc}", flush=True)
        try:
            session.post(
                f"{CLOUD_URL}/api/pi/quote-result",
                json={
                    "order_id": order_id,
                    "ok": False,
                    "error": "Could not analyze PDF. Ensure it is not password-protected or corrupted.",
                },
                timeout=15,
            )
        except Exception:
            pass


def ws_listener() -> None:
    backoff = 2.0
    while True:
        ws = None
        try:
            ws = websocket.create_connection(
                build_ws_url(),
                header=[f"X-Qopy-Secret: {PI_SECRET}"],
                timeout=30,
            )
            ws_connected.set()
            backoff = 2.0
            wake_event.set()
            print(f"[qopy-worker] WS connected ({KIOSK_ID})", flush=True)
            ws.settimeout(30)

            while True:
                try:
                    raw = ws.recv()
                    if not raw:
                        break
                    if raw == "pong":
                        continue
                    msg = json.loads(raw)
                    if msg.get("event") == "order.created":
                        wake_event.set()
                except websocket.WebSocketTimeoutException:
                    ws.send("ping")
        except Exception as exc:
            print(f"[qopy-worker] WS reconnecting in {backoff:.0f}s: {exc}", flush=True)
        finally:
            ws_connected.clear()
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass
        time.sleep(backoff)
        backoff = min(backoff * 1.5, 30.0)


def main() -> None:
    if not CLOUD_URL or not PI_SECRET:
        raise SystemExit("Set QOPY_CLOUD_URL and QOPY_PI_SECRET in /etc/qopy.env first.")

    threading.Thread(target=ws_listener, daemon=True).start()

    session = requests.Session()
    session.headers.update({"X-Qopy-Secret": PI_SECRET})
    last_hb = -HEARTBEAT_INTERVAL

    print(f"[qopy-worker] Ready for {KIOSK_ID} on {CLOUD_URL}", flush=True)
    while True:
        wake_event.clear()
        now = time.monotonic()
        need_hb = (now - last_hb) >= HEARTBEAT_INTERVAL
        params = {"kiosk_id": KIOSK_ID}
        if need_hb:
            params["hb"] = "1"

        req_ok = False
        try:
            res = session.get(f"{CLOUD_URL}/api/pi/next-quote", params=params, timeout=15)
            if res.status_code == 200:
                req_ok = True
                if need_hb:
                    last_hb = time.monotonic()
                job = res.json().get("job")
                if job:
                    process_job(session, job)
                    continue
            elif res.status_code == 401:
                print("[qopy-worker] 401 Unauthorized — check PI_API_SECRET vs /etc/qopy.env", flush=True)
                wake_event.wait(timeout=15.0)
                continue
        except Exception as exc:
            print(f"[qopy-worker] Check error: {exc}", flush=True)

        if req_ok:
            remaining_hb = max(1.0, HEARTBEAT_INTERVAL - (time.monotonic() - last_hb))
            wait_s = remaining_hb if ws_connected.is_set() else min(FALLBACK_POLL_INTERVAL, remaining_hb)
        else:
            wait_s = FALLBACK_POLL_INTERVAL
        wake_event.wait(timeout=wait_s)


if __name__ == "__main__":
    main()