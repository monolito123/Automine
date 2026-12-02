"""Dias úteis (feriados nacionais e estaduais via biblioteca ``holidays``)."""
from __future__ import annotations

from datetime import date, timedelta
from functools import lru_cache

import holidays


@lru_cache(maxsize=64)
def _holidays(uf: str, year: int):
    try:
        return holidays.Brazil(subdiv=uf or None, years=year)
    except (NotImplementedError, KeyError):
        return holidays.Brazil(years=year)


def is_business_day(d: date, uf: str = "SP") -> bool:
    return d.weekday() < 5 and d not in _holidays(uf or "SP", d.year)


def add_business_days(d: date, n: int, uf: str = "SP") -> date:
    step = 1 if n >= 0 else -1
    remaining = abs(n)
    current = d
    while remaining:
        current += timedelta(days=step)
        if is_business_day(current, uf):
            remaining -= 1
    return current


def nth_business_day(year: int, month: int, n: int, uf: str = "SP") -> date:
    current = date(year, month, 1)
    count = 0
    while True:
        if is_business_day(current, uf):
            count += 1
            if count == n:
                return current
        current += timedelta(days=1)


def business_days_between(start: date, end: date, uf: str = "SP") -> int:
    """Dias úteis em (start, end]."""
    if end <= start:
        return 0
    count, current = 0, start
    while current < end:
        current += timedelta(days=1)
        if is_business_day(current, uf):
            count += 1
    return count


def next_month(year: int, month: int) -> tuple[int, int]:
    return (year + 1, 1) if month == 12 else (year, month + 1)


def competence_due_date(competence: str, business_day: int, uf: str = "SP") -> date:
    """Prazo de entrega dos documentos de uma competência: N-ésimo dia útil do mês seguinte."""
    year, month = int(competence[:4]), int(competence[5:7])
    y, m = next_month(year, month)
    return nth_business_day(y, m, business_day, uf)
