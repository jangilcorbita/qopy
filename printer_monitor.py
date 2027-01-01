import os
import re
import subprocess
import time

PRINTER_NAME = os.environ.get("QOPY_PRINTER_NAME", "Epson_L3210").strip() or "Epson_L3210"
DRY_RUN = os.environ.get("QOPY_DRY_RUN", "false").strip().lower() in ("1", "true", "yes")

_C_ENV = {**os.environ, "LC_ALL": "C"}
_JOB_ID_RE = re.compile(r"request id is (\S+)")

# Keywords reported by CUPS / epson-escpr in `lpstat -l -p`
_ISSUE_RULES = [
    ("jam", ("media-jam", "paper jam", "jammed"),
     "Paper jam detected. Clear the jammed sheet, reload fresh paper, then tap Resume Print."),
    ("media_empty", ("media-empty", "media-needed", "out of paper", "no paper", "input-tray-missing"),
     "Printer is out of paper. Load bond paper into the rear tray, press the printer's paper button if blinking, then tap Resume Print."),
    ("ink", ("marker-supply-empty", "toner-empty", "ink-empty", "waste-receptacle-full"),
     "Printer reported an ink or maintenance alert. End the job or ask staff for help."),
    ("cover", ("cover-open", "door-open", "interlock-open"),
     "Printer cover is open. Close the cover firmly, then tap Resume Print."),
    ("offline", ("offline", "connecting-to-device", "unplugged", "unable to locate", "not connected"),
     "Printer connection lost. Check power or USB, then tap Resume Print or End Job."),
    ("paused", ("disabled since", "paused", "stopped", "is not accepting"),
     "Printer queue is paused. Check the printer for jams or paper, then tap Resume Print."),
]

_health_cache = {"ts": 0.0, "result": None}


def _run(cmd: list[str], timeout: float = 8.0) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=_C_ENV,
    )


def check_printer_health(printer: str = PRINTER_NAME, max_age_s: float = 0.0) -> dict:
    if DRY_RUN:
        return {"healthy": True, "code": "ok", "message": "Ready · dry run", "raw": ""}

    now = time.monotonic()
    if max_age_s > 0 and _health_cache["result"] is not None and (now - _health_cache["ts"]) < max_age_s:
        return _health_cache["result"]

    try:
        proc = _run(["lpstat", "-l", "-p", printer], timeout=5.0)
        raw = f"{proc.stdout}\n{proc.stderr}".strip()
        low = raw.lower()

        if proc.returncode != 0 or "invalid destination" in low or "unknown destination" in low:
            res = {
                "healthy": False,
                "code": "missing",
                "message": f"Printer queue '{printer}' is not configured.",
                "raw": raw,
            }
        else:
            res = {"healthy": True, "code": "ok", "message": "Ready", "raw": raw}
            for code, needles, msg in _ISSUE_RULES:
                if any(n in low for n in needles):
                    # Ignore harmless "Alerts: none" or "waiting for printer to finish"
                    if code == "offline" and "connecting-to-device" in low and "disabled" not in low:
                        continue
                    res = {"healthy": False, "code": code, "message": msg, "raw": raw}
                    break
    except Exception as exc:
        res = {
            "healthy": False,
            "code": "error",
            "message": f"Could not query printer status: {exc}.",
            "raw": "",
        }

    _health_cache["ts"] = now
    _health_cache["result"] = res
    return res


def submit_print_job(
    pdf_path: str,
    copies: int,
    media_flag: str,
    color_flag: str,
    printer: str = PRINTER_NAME,
    page_ranges: str | None = None,
) -> str:
    cmd = [
        "lp",
        "-d", printer,
        "-n", str(copies),
        "-o", media_flag,
        "-o", color_flag,
        "-o", "fit-to-page",
        "-o", "position=center",
    ]
    if page_ranges:
        cmd.extend(["-P", page_ranges])
    cmd.append(pdf_path)

    proc = _run(cmd, timeout=30.0)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "lp failed").strip()
        raise RuntimeError(err)

    match = _JOB_ID_RE.search(proc.stdout or "")
    if not match:
        raise RuntimeError(f"Could not parse CUPS job ID from: {proc.stdout!r}")
    return match.group(1)


def get_job_state(cups_job_id: str, printer: str = PRINTER_NAME) -> str:
    if DRY_RUN or not cups_job_id:
        return "completed"

    try:
        active = _run(["lpstat", "-W", "not-completed", "-o", printer], timeout=5.0)
        for line in (active.stdout or "").splitlines():
            if line.startswith(cups_job_id + " ") or line.strip() == cups_job_id:
                return "active"

        done = _run(["lpstat", "-W", "completed", "-o", printer], timeout=5.0)
        for line in (done.stdout or "").splitlines():
            if line.startswith(cups_job_id + " ") or line.strip() == cups_job_id:
                return "completed"
    except Exception:
        return "active"

    return "missing"


def resume_printer_and_job(cups_job_id: str | None = None, printer: str = PRINTER_NAME) -> None:
    if DRY_RUN:
        return

    for bin_name in ("cupsenable", "cupsaccept"):
        try:
            proc = _run(["sudo", "-n", bin_name, printer], timeout=5.0)
            if proc.returncode != 0:
                _run([bin_name, printer], timeout=5.0)
        except Exception:
            pass

    if cups_job_id:
        try:
            _run(["lp", "-i", cups_job_id, "-H", "resume"], timeout=5.0)
        except Exception:
            pass

    _health_cache["ts"] = 0.0


def cancel_job(cups_job_id: str | None, printer: str = PRINTER_NAME, wait_s: float = 2.5) -> bool:
    """Cancel a CUPS job and briefly confirm it is no longer active."""
    if DRY_RUN or not cups_job_id:
        return True

    try:
        proc = _run(["cancel", cups_job_id], timeout=5.0)
        if proc.returncode != 0:
            _run(["sudo", "-n", "cancel", cups_job_id], timeout=5.0)
    except Exception:
        pass

    _health_cache["ts"] = 0.0
    if wait_s <= 0:
        return True

    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        if get_job_state(cups_job_id, printer) != "active":
            return True
        time.sleep(0.25)
    return get_job_state(cups_job_id, printer) != "active"