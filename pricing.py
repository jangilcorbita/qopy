import fcntl
import os
import re
import subprocess
import tempfile
from PIL import Image, ImageChops
from pypdf import PdfReader

INK_RATES = {
    "bw": {
        "light": {"a4": 2, "short": 2, "long": 3},
        "heavy": {"a4": 4, "short": 4, "long": 5},
    },
    "color": {
        "light": {"a4": 5, "short": 5, "long": 7},
        "heavy": {"a4": 10, "short": 10, "long": 12},
    },
}

HEAVY_INK_THRESHOLD = 0.18
PRICING_LOCK_PATH = "/tmp/qopy_pricing.lock"
MAX_PDF_PAGES = 500
PDFTOPPM_TIMEOUT_S = 120
RENDER_BATCH_PAGES = 20

# Precomputed 256-entry C-speed lookup tables for Pillow .point()
_MIN_INK_LUT = [255 if i < 230 else 0 for i in range(256)]
_CHROMA_LUT = [255 if i > 20 else 0 for i in range(256)]
_LUMA_DARK_LUT = [255 if i < 207 else 0 for i in range(256)]
_MODES_TAG_RE = re.compile(r"qopy:v1:([0-9bc,]+)")


def extract_page_color_modes(
    reader: PdfReader,
    num_pages: int,
    default_color: str = "bw",
) -> list[str]:
    """Decode optional per-page color modes embedded in PDF Keywords (qopy:v1:3b,2c,1b)."""
    fallback = default_color if default_color in INK_RATES else "bw"
    try:
        meta = reader.metadata or {}
        keywords = str(meta.get("/Keywords") or "")
        match = _MODES_TAG_RE.search(keywords)
        if not match:
            return [fallback] * num_pages

        expanded: list[str] = []
        for token in match.group(1).split(","):
            token = token.strip()
            if not token:
                continue
            code = token[-1]
            if code not in ("b", "c"):
                return [fallback] * num_pages
            count_str = token[:-1]
            count = int(count_str) if count_str else 1
            if count < 1 or len(expanded) + count > MAX_PDF_PAGES:
                return [fallback] * num_pages
            mode = "bw" if code == "b" else "color"
            expanded.extend([mode] * count)

        if len(expanded) == num_pages:
            return expanded
    except Exception:
        pass

    return [fallback] * num_pages


def estimate_page_ink_ratio(img: Image.Image, color_mode: str) -> float:
    sample = img.resize((200, 280), Image.Resampling.BILINEAR)
    total = sample.width * sample.height
    if not total:
        return 0.0

    if color_mode == "bw":
        gray = sample if sample.mode == "L" else sample.convert("L")
        hist = gray.histogram()
        return sum(hist[:235]) / total

    rgb = sample if sample.mode == "RGB" else sample.convert("RGB")
    r, g, b = rgb.split()
    mn = ImageChops.darker(ImageChops.darker(r, g), b)
    mx = ImageChops.lighter(ImageChops.lighter(r, g), b)

    mn_mask = mn.point(_MIN_INK_LUT)
    chroma_mask = ImageChops.subtract(mx, mn).point(_CHROMA_LUT)
    dark_mask = rgb.convert("L").point(_LUMA_DARK_LUT)
    ink_mask = ImageChops.darker(mn_mask, ImageChops.lighter(chroma_mask, dark_mask))
    return ink_mask.histogram()[255] / total


def calculate_pdf_ink_price(
    pdf_path: str,
    paper_size: str,
    color_mode: str,
    copies: int,
) -> tuple[int, int, dict]:
    """Returns (total_price, num_pages, {'light': int, 'heavy': int})."""
    if color_mode not in INK_RATES or paper_size not in INK_RATES[color_mode]["light"]:
        raise ValueError(f"Unsupported print config: {color_mode}/{paper_size}")

    reader = PdfReader(pdf_path)
    num_pdf_pages = len(reader.pages)
    if num_pdf_pages < 1:
        raise ValueError("PDF has no pages.")
    if num_pdf_pages > MAX_PDF_PAGES:
        raise ValueError(f"PDF exceeds maximum of {MAX_PDF_PAGES} pages.")

    page_modes = extract_page_color_modes(reader, num_pdf_pages, color_mode)
    all_bw = all(m == "bw" for m in page_modes)

    counts = {"light": 0, "heavy": 0}
    per_copy_total = 0
    rendered_pages = 0

    with open(PRICING_LOCK_PATH, "w") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        with tempfile.TemporaryDirectory() as tmpdir:
            for start_page in range(1, num_pdf_pages + 1, RENDER_BATCH_PAGES):
                end_page = min(start_page + RENDER_BATCH_PAGES - 1, num_pdf_pages)
                batch_prefix = f"b{start_page}_page"
                prefix = os.path.join(tmpdir, batch_prefix)

                cmd = ["pdftoppm", "-r", "72", "-f", str(start_page), "-l", str(end_page)]
                if all_bw:
                    cmd.append("-gray")
                cmd.extend([pdf_path, prefix])

                subprocess.run(
                    cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=PDFTOPPM_TIMEOUT_S,
                    check=True,
                )

                page_files = sorted(
                    f for f in os.listdir(tmpdir)
                    if f.startswith(batch_prefix) and f.endswith((".ppm", ".pgm"))
                )
                for offset, fname in enumerate(page_files):
                    fpath = os.path.join(tmpdir, fname)
                    page_idx = (start_page - 1) + offset
                    eff_mode = page_modes[page_idx] if page_idx < len(page_modes) else color_mode
                    try:
                        with Image.open(fpath) as im:
                            ratio = estimate_page_ink_ratio(im, eff_mode)
                        tier = "heavy" if ratio >= HEAVY_INK_THRESHOLD else "light"
                        counts[tier] += 1
                        per_copy_total += INK_RATES[eff_mode][tier][paper_size]
                        rendered_pages += 1
                    finally:
                        try:
                            os.remove(fpath)
                        except OSError:
                            pass

    if rendered_pages < 1:
        raise ValueError("Could not render PDF pages.")

    return per_copy_total * copies, rendered_pages, counts
