"""Funções auxiliares: CNPJ (inclusive alfanumérico), CPF, dinheiro, percentuais e texto."""
from __future__ import annotations

import re
import unicodedata

from .config import only_digits

__all__ = [
    "only_digits", "normalize", "clean_cnpj", "valid_cnpj", "fmt_cnpj", "valid_cpf", "fmt_cpf",
    "mask_cpf", "valid_email", "brl", "pct", "parse_number", "parse_brl", "split_message", "fmt_phone",
]


def normalize(text: str | None) -> str:
    """Minúsculas, sem acentos e com espaços simples (para comparar palavras-chave)."""
    if not text:
        return ""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", text.lower()).strip()


# --------------------------------------------------------------------------- CNPJ
# Desde julho de 2026 a Receita emite CNPJ alfanumérico (IN RFB 2.229/2024): 12 posições
# com letras ou números e 2 dígitos verificadores numéricos. O cálculo usa o código ASCII - 48.

def clean_cnpj(value: str | None) -> str:
    return re.sub(r"[^0-9A-Z]", "", (value or "").upper())


def _cnpj_dv(base: str) -> str:
    def digit(chars: str) -> int:
        weights = list(range(len(chars) - 7, 1, -1)) + list(range(9, 1, -1))
        total = sum((ord(c) - 48) * w for c, w in zip(chars, weights))
        rest = total % 11
        return 0 if rest < 2 else 11 - rest

    d1 = digit(base)
    d2 = digit(base + str(d1))
    return f"{d1}{d2}"


def valid_cnpj(value: str | None) -> bool:
    cnpj = clean_cnpj(value)
    if len(cnpj) != 14 or not re.fullmatch(r"[0-9A-Z]{12}[0-9]{2}", cnpj):
        return False
    if cnpj.isdigit() and len(set(cnpj)) == 1:
        return False
    return _cnpj_dv(cnpj[:12]) == cnpj[12:]


def fmt_cnpj(value: str | None) -> str:
    c = clean_cnpj(value)
    if len(c) != 14:
        return value or ""
    return f"{c[:2]}.{c[2:5]}.{c[5:8]}/{c[8:12]}-{c[12:]}"


# --------------------------------------------------------------------------- CPF

def valid_cpf(value: str | None) -> bool:
    cpf = only_digits(value)
    if len(cpf) != 11 or len(set(cpf)) == 1:
        return False
    for size in (9, 10):
        total = sum(int(cpf[i]) * (size + 1 - i) for i in range(size))
        dv = (total * 10) % 11 % 10
        if dv != int(cpf[size]):
            return False
    return True


def fmt_cpf(value: str | None) -> str:
    c = only_digits(value)
    if len(c) != 11:
        return value or ""
    return f"{c[:3]}.{c[3:6]}.{c[6:9]}-{c[9:]}"


def mask_cpf(value: str | None) -> str:
    c = only_digits(value)
    if len(c) != 11:
        return "***"
    return f"***.{c[3:6]}.{c[6:9]}-**"


_CPF_IN_TEXT = re.compile(r"(?<![\d./-])\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?![\d/-])")


def redact_cpf(text: str | None) -> str | None:
    """Mascara os CPFs válidos de um texto livre (o que fica guardado do histórico de mensagens)."""
    if not text:
        return text
    return _CPF_IN_TEXT.sub(lambda m: mask_cpf(m.group(0)) if valid_cpf(m.group(0)) else m.group(0), text)


def mask_email(value: str | None) -> str:
    user, at, domain = (value or "").partition("@")
    return f"{user[:2]}***@{domain}" if at and domain else "***"


def valid_email(value: str | None) -> bool:
    return bool(value) and re.fullmatch(r"[^@\s]+@[^@\s]+\.[A-Za-z]{2,}", value.strip()) is not None


def fmt_phone(wa_id: str | None) -> str:
    d = only_digits(wa_id)
    if (wa_id or "").startswith("lid"):
        return f"(id {d[-6:]})"
    if len(d) == 13 and d.startswith("55"):
        return f"({d[2:4]}) {d[4:9]}-{d[9:]}"
    if len(d) == 12 and d.startswith("55"):
        return f"({d[2:4]}) {d[4:8]}-{d[8:]}"
    return d


# --------------------------------------------------------------------------- números

def brl(value: float | int | None, cents: bool = True) -> str:
    """1234.5 -> 'R$ 1.234,50'."""
    if value is None:
        return "-"
    neg = value < 0
    value = abs(float(value))
    text = f"{value:,.2f}" if cents else f"{round(value):,.0f}"
    text = text.replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{'-' if neg else ''}R$ {text}"


def pct(value: float | None, digits: int = 2) -> str:
    """2.69 -> '2,69%' (o valor já está em pontos percentuais)."""
    if value is None:
        return "-"
    return f"{value:.{digits}f}".replace(".", ",") + "%"


_NUM_RE = re.compile(r"-?\(?\s*(?:R\$)?\s*-?\d[\d.,]*\)?")


def parse_number(text: str | float | int | None) -> float | None:
    """Converte números no formato brasileiro ou americano: '1.234,56', '1,234.56', '1234.56', '(12,00)'."""
    if text is None:
        return None
    if isinstance(text, (int, float)):
        return float(text)
    raw = str(text).strip()
    if not raw:
        return None
    negative = raw.startswith("-") or raw.endswith("-") or (raw.startswith("(") and raw.endswith(")"))
    raw = re.sub(r"[^\d.,]", "", raw)
    if not raw or not any(ch.isdigit() for ch in raw):
        return None
    if "," in raw and "." in raw:
        if raw.rfind(",") > raw.rfind("."):
            raw = raw.replace(".", "").replace(",", ".")
        else:
            raw = raw.replace(",", "")
    elif "," in raw:
        # uma vírgula = decimal brasileiro (1234,56); várias = separador de milhar (1,234,567)
        raw = raw.replace(",", ".") if raw.count(",") == 1 else raw.replace(",", "")
    elif raw.count(".") >= 1:
        head, _, tail = raw.rpartition(".")
        if len(tail) == 3 and (raw.count(".") > 1 or len(head) <= 3):
            raw = raw.replace(".", "")  # ponto de milhar: 1.234 / 1.234.567
    try:
        value = float(raw)
    except ValueError:
        return None
    return -value if negative else value


def parse_brl(text: str | None) -> float | None:
    return parse_number(text)


def split_message(text: str, limit: int = 3500) -> list[str]:
    """Divide textos longos em blocos (por parágrafo) para não mandar mensagens gigantes."""
    if len(text) <= limit:
        return [text]
    parts, current = [], ""
    for block in text.split("\n\n"):
        candidate = f"{current}\n\n{block}" if current else block
        if len(candidate) <= limit:
            current = candidate
            continue
        if current:
            parts.append(current)
        while len(block) > limit:
            cut = block.rfind("\n", 0, limit)
            cut = cut if cut > limit // 2 else limit
            parts.append(block[:cut])
            block = block[cut:].lstrip("\n")
        current = block
    if current:
        parts.append(current)
    return parts
