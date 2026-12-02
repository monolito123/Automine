"""Datas e horas. No banco tudo fica em UTC sem fuso (naive); na tela, horário de Brasília."""
from __future__ import annotations

from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

LOCAL_TZ = ZoneInfo("America/Sao_Paulo")


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def local_now() -> datetime:
    return datetime.now(LOCAL_TZ)


def local_today() -> date:
    return local_now().date()


def to_local(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(LOCAL_TZ)


def fmt_date(d: date | datetime | None) -> str:
    if d is None:
        return "-"
    if isinstance(d, datetime):
        d = to_local(d).date()
    return d.strftime("%d/%m/%Y")


def fmt_datetime(dt: datetime | None) -> str:
    if dt is None:
        return "-"
    return to_local(dt).strftime("%d/%m/%Y %H:%M")


def competence_of(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def previous_competence(d: date) -> str:
    year, month = d.year, d.month - 1
    if month == 0:
        year, month = year - 1, 12
    return f"{year:04d}-{month:02d}"


def competence_label(comp: str | None) -> str:
    if not comp or len(comp) != 7:
        return comp or "-"
    return f"{comp[5:7]}/{comp[0:4]}"


def months_between(start: date, end: date) -> int:
    """Meses completos entre duas datas (end >= start)."""
    return max(0, (end.year - start.year) * 12 + (end.month - start.month))
