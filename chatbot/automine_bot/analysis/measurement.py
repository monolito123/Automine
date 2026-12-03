"""Economia medida com os documentos do mês (cláusula 7): o que extratos e notas mostram, não o que foi estimado.

A apuração normaliza volume e mix (cláusula 7.3): a diferença de taxa, de preço ou de tarifa é aplicada ao que o
cliente vendeu ou comprou no próprio mês. Se as vendas caem, a economia medida cai junto — a queda das taxas pagas
por vender menos não vira “economia”. Sem o documento que mede uma economia no mês, ``measure`` devolve ``None`` e vale
a presunção da cláusula 7.4.

``month`` é o retrato de uma competência, montado por ``engine.build_months``::

    {"acquirers": {nome: {"modalidades": {...}, "antecipacao": x, "aluguel": y}},
     "purchases": [itens de NF-e de compra], "bank": {banco: {"tarifas": x, "juros": y}}}
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field

from ..util import brl, normalize, pct
from .offers import LABELS
from .suppliers import product_key, unit_key

CREDIT = ("credito_vista", "credito_2a6", "credito_7a12")
ORDER = ("debito", "credito_vista", "credito_2a6", "credito_7a12", "voucher", "pix")
MEASURABLE = ("mdr", "troca_maquininha", "aluguel_pos", "antecipacao", "boleto", "preco_compra", "benchmark_compra",
              "tarifas")
MAX_LINES = 8


@dataclass
class Measured:
    amount: float  # economia do mês, nunca negativa (se piorou, a economia não ocorreu: zero)
    lines: list[str] = field(default_factory=list)
    source: str = ""  # documento que mediu, ex.: "extrato da Stone"

    @property
    def summary(self) -> str:
        return f"medida no {self.source}: " + "; ".join(self.lines)


def _find(named: dict, name: str | None) -> tuple[str, dict] | None:
    if not name:
        return None
    target = normalize(name)
    return next(((k, v) for k, v in named.items() if normalize(k) == target), None)


def _rates(mods: dict, before: dict[str, float]) -> tuple[float, list[str]]:
    """Diferença de taxa aplicada ao volume do mês, modalidade por modalidade."""
    total, lines = 0.0, []
    for b in ORDER:
        slot = mods.get(b) or {}
        volume = slot.get("bruto") or 0.0
        if volume <= 0 or b not in before:
            continue
        now = (slot.get("taxa") or 0.0) / volume * 100
        part = volume * (before[b] - now) / 100
        total += part
        lines.append(f"{LABELS.get(b, b)}: {brl(volume)} × ({pct(before[b])} → {pct(now)}) = {brl(part)}")
    return total, lines


def _credit(mods: dict) -> float:
    return sum((mods.get(b) or {}).get("bruto") or 0.0 for b in CREDIT)


def _done(total: float, lines: list[str], source: str) -> Measured:
    if len(lines) > 1:
        lines = lines + [f"Total do mês: {brl(total)}"]
    if total < 0:
        lines.append("A conta ficou negativa: a economia não ocorreu no mês (registrada como zero)")
    return Measured(round(max(0.0, total), 2), lines, source)


def _switch(baseline: dict, evidence: dict, acquirers: dict, any_coverage: dict) -> Measured | None:
    found = _find(acquirers, evidence.get("provedor"))
    if found is None or not baseline.get("taxas"):
        return None
    name, data = found
    mods = data.get("modalidades") or {}
    total, lines = _rates(mods, baseline["taxas"])
    if not lines:
        return None
    old = baseline.get("adquirente")
    same = bool(old) and normalize(old) == normalize(name)
    credit, before_pct = _credit(mods), baseline.get("antecipacao_pct") or 0.0
    if before_pct and credit > 0:
        part = credit * before_pct / 100
        total += part
        lines.append(f"Antecipação que deixou de pagar: {brl(credit)} no crédito × {pct(before_pct)} = {brl(part)}")
    if data.get("antecipacao"):
        total -= data["antecipacao"]
        lines.append(f"Antecipação paga no mês: −{brl(data['antecipacao'])}")
    old_rent, new_rent = baseline.get("aluguel_mensal") or 0.0, data.get("aluguel") or 0.0
    previous = None if same else _find(any_coverage, old)  # mesmo extrato parcial mostra se o aluguel continua
    if previous is not None and (previous[1].get("aluguel") or 0.0) > 0:
        rent = -new_rent  # a maquininha antiga ainda cobra aluguel: não houve economia de aluguel
        note = f"aluguel da {previous[0]} ainda cobrado"
    else:
        rent = old_rent - new_rent
        note = f"{brl(old_rent)} antes → {brl(new_rent)} no mês"
    if abs(rent) >= 0.01:
        total += rent
        lines.append(f"Aluguel ({note}): {brl(rent)}")
    return _done(total, lines, f"extrato da {name}")


def _purchases(baseline: dict, items: list[dict]) -> Measured | None:
    base = baseline.get("itens") or {}
    if not base or not all(isinstance(v, dict) for v in base.values()):
        return None  # linha de base antiga (sem código e unidade por item): fica a presunção
    bought: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
    for i in items:
        key = product_key(i)
        ref = base.get(key)
        qty, price = i.get("quantidade") or 0.0, i.get("valor_unitario") or 0.0
        if ref is None or qty <= 0 or price <= 0 or unit_key(i.get("unidade")) != ref.get("unidade"):
            continue
        bought[key][0] += price * qty
        bought[key][1] += qty
    if not bought:
        return Measured(0.0, ["Nenhum dos itens desta economia foi comprado no mês"], "notas de compra do mês")
    rows = []
    for key, (value, qty) in bought.items():
        ref = base[key]
        paid = value / qty
        floor = ref.get("piso") or 0.0
        part = max(0.0, (ref["preco"] - max(paid, floor)) * qty)
        text = (f"{(ref.get('descricao') or key)[:40]}: {qty:g} {ref['unidade']} × ({brl(ref['preco'])} → {brl(paid)})"
                + (f", conta até {brl(floor)}" if paid < floor else "") + f" = {brl(part)}")
        rows.append((part, text))
    rows.sort(key=lambda r: -r[0])
    total = sum(p for p, _ in rows)
    lines = [text for _, text in rows[:MAX_LINES]]
    if len(rows) > MAX_LINES:
        lines.append(f"… e mais {len(rows) - MAX_LINES} itens")
    return _done(total, lines, "notas de compra do mês")


def _whole(group: dict) -> dict:
    return {k: v for k, v in group.items() if v.get("completo", True)}


def measure(kind: str, baseline: dict, evidence: dict, month: dict) -> Measured | None:
    """Economia de uma competência para uma oportunidade implementada, ou None sem documento que a meça."""
    acquirers = _whole(month.get("acquirers") or {})  # extrato pela metade não mede nada
    if kind == "mdr":
        found = _find(acquirers, baseline.get("adquirente"))
        if found is None or not baseline.get("taxas"):
            return None
        total, lines = _rates(found[1].get("modalidades") or {}, baseline["taxas"])
        return _done(total, lines, f"extrato da {found[0]}") if lines else None
    if kind == "troca_maquininha":
        return _switch(baseline, evidence, acquirers, month.get("acquirers") or {})
    if kind == "aluguel_pos":
        found = _find(acquirers, baseline.get("adquirente"))
        if found is None or "aluguel_mensal" not in baseline:
            return None
        now = found[1].get("aluguel") or 0.0
        return _done(baseline["aluguel_mensal"] - now,
                     [f"Aluguel: {brl(baseline['aluguel_mensal'])}/mês antes → {brl(now)} no mês"], f"extrato da {found[0]}")
    if kind == "antecipacao":
        found = _find(acquirers, baseline.get("adquirente"))
        if found is None or not baseline.get("antecipacao_pct"):
            return None
        credit = _credit(found[1].get("modalidades") or {})
        if credit <= 0:
            return None
        now = (found[1].get("antecipacao") or 0.0) / credit * 100
        total = credit * (baseline["antecipacao_pct"] - now) / 100
        return _done(total, [f"Antecipação: {pct(baseline['antecipacao_pct'])} → {pct(now)} das vendas no crédito "
                             f"({brl(credit)}) = {brl(total)}"], f"extrato da {found[0]}")
    if kind == "boleto":
        found = _find(acquirers, baseline.get("adquirente"))
        if found is None or not baseline.get("custo_boleto"):
            return None
        slot = (found[1].get("modalidades") or {}).get("boleto") or {}
        paid = slot.get("qtd") or 0
        if paid <= 0:
            return None  # nenhum boleto pago por ali no mês (pode ter passado a emitir em outro lugar): vale a presunção
        before, now = baseline["custo_boleto"], (slot.get("taxa") or 0.0) / paid
        total = paid * (before - now)
        return _done(total, [f"Boletos pagos: {paid} × ({brl(before)} → {brl(now)}) = {brl(total)}"], f"extrato da {found[0]}")
    if kind in ("preco_compra", "benchmark_compra"):
        return _purchases(baseline, month.get("purchases") or []) if month.get("purchases") else None
    if kind == "tarifas":
        found = _find(_whole(month.get("bank") or {}), baseline.get("banco"))
        if found is None or "tarifas_mensais" not in baseline:
            return None
        now = found[1].get("tarifas") or 0.0
        return _done(baseline["tarifas_mensais"] - now,
                     [f"Tarifas: {brl(baseline['tarifas_mensais'])}/mês antes → {brl(now)} no mês"], f"extrato do {found[0]}")
    return None
