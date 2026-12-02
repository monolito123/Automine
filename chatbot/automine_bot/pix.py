"""PIX "copia e cola" estático (BR Code, padrão EMV do Banco Central). Gratuito e sem API bancária."""
from __future__ import annotations

import re
import unicodedata


def _ascii(text: str) -> str:
    text = unicodedata.normalize("NFKD", text or "")
    return "".join(ch for ch in text if not unicodedata.combining(ch) and ord(ch) < 128)


def _field(tag: str, value: str) -> str:
    if len(value) > 99:
        raise ValueError(f"campo {tag} maior que 99 caracteres")
    return f"{tag}{len(value):02d}{value}"


def crc16(payload: str) -> str:
    """CRC16-CCITT (polinômio 0x1021, valor inicial 0xFFFF)."""
    crc = 0xFFFF
    for byte in payload.encode("utf-8"):
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) if crc & 0x8000 else (crc << 1)
            crc &= 0xFFFF
    return f"{crc:04X}"


def br_code(key: str, name: str, city: str, amount: float | None = None, txid: str = "***",
            description: str = "") -> str:
    if not key:
        raise ValueError("chave PIX não configurada (COMPANY_PIX_CHAVE)")
    account = _field("00", "br.gov.bcb.pix") + _field("01", key.strip())
    if description:
        account += _field("02", _ascii(description)[:40])
    txid = re.sub(r"[^A-Za-z0-9]", "", txid)[:25] or "***"
    payload = (
        _field("00", "01")
        + _field("26", account)
        + _field("52", "0000")
        + _field("53", "986")
        + (_field("54", f"{amount:.2f}") if amount else "")
        + _field("58", "BR")
        + _field("59", _ascii(name).upper()[:25] or "AUTOMINE")
        + _field("60", _ascii(city).upper()[:15] or "SAO PAULO")
        + _field("62", _field("05", txid))
        + "6304"
    )
    return payload + crc16(payload)
