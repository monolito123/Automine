"""Extração de texto sem custo: ``pdftotext`` (poppler) para PDFs digitais e Tesseract (OCR local)
para fotos e PDFs escaneados. Nada sai do servidor."""
from __future__ import annotations

import io
import logging
import shutil
import subprocess
import tempfile
from pathlib import Path

log = logging.getLogger(__name__)

MAX_OCR_PAGES = 6
MIN_TEXT_CHARS = 80


def _run(cmd: list[str], timeout: int = 90) -> str:
    try:
        res = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        log.warning("comando %s falhou: %s", cmd[0], exc)
        return ""
    return res.stdout.decode("utf-8", "replace")


def pdf_text(data: bytes) -> str:
    if shutil.which("pdftotext"):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "doc.pdf"
            src.write_bytes(data)
            text = _run(["pdftotext", "-layout", "-enc", "UTF-8", str(src), "-"])
            if text.strip():
                return text
    try:
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(data))
        return "\n".join((page.extract_text() or "") for page in reader.pages[:50])
    except Exception as exc:  # noqa: BLE001 — PDF corrompido ou protegido
        log.warning("pypdf não leu o PDF: %s", exc)
        return ""


def ocr_image(data: bytes, lang: str = "por") -> str:
    if not shutil.which("tesseract"):
        return ""
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "img"
        src.write_bytes(data)
        text = _run(["tesseract", str(src), "-", "-l", lang, "--psm", "1"], timeout=120)
        if len(text.strip()) < MIN_TEXT_CHARS:
            alt = _run(["tesseract", str(src), "-", "-l", lang, "--psm", "3"], timeout=120)
            text = alt if len(alt.strip()) > len(text.strip()) else text
        return text


def ocr_pdf(data: bytes, lang: str = "por") -> str:
    if not (shutil.which("pdftoppm") and shutil.which("tesseract")):
        return ""
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "doc.pdf"
        src.write_bytes(data)
        _run(["pdftoppm", "-r", "200", "-gray", "-png", "-l", str(MAX_OCR_PAGES), str(src), str(Path(tmp) / "p")], timeout=120)
        pages = sorted(Path(tmp).glob("p*.png"))
        return "\n\f".join(ocr_image(p.read_bytes(), lang) for p in pages)


def extract_text(data: bytes, mime: str, filename: str, ocr: bool = True, lang: str = "por") -> tuple[str, str]:
    """Devolve (texto, método) — método: pdf | ocr | texto | vazio."""
    name = (filename or "").lower()
    if mime == "application/pdf" or name.endswith(".pdf"):
        text = pdf_text(data)
        if len(text.strip()) >= MIN_TEXT_CHARS:
            return text, "pdf"
        if ocr:
            scanned = ocr_pdf(data, lang)
            if scanned.strip():
                return scanned, "ocr"
        return text, "pdf" if text.strip() else "vazio"
    if mime.startswith("image/") or name.endswith((".jpg", ".jpeg", ".png", ".webp", ".heic")):
        return (ocr_image(data, lang), "ocr") if ocr else ("", "vazio")
    if mime.startswith("text/") or name.endswith((".txt", ".csv", ".ofx")):
        for enc in ("utf-8", "latin-1"):
            try:
                return data.decode(enc), "texto"
            except UnicodeDecodeError:
                continue
    return "", "vazio"
