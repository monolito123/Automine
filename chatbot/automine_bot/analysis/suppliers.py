"""Fornecedores (dispersão de preços nas notas de compra), frete e estoque parado."""
from __future__ import annotations

import re
from collections import defaultdict

from ..references import Refs
from ..util import brl, normalize, pct
from .findings import Finding

_STOP = {"de", "da", "do", "das", "dos", "com", "para", "e", "c", "cx", "un", "und", "pct", "kg", "lt", "ml", "g"}


UNITS = {"un": "un", "und": "un", "unid": "un", "unidade": "un", "uni": "un", "u": "un", "pc": "pc", "pca": "pc",
         "peca": "pc", "cx": "cx", "caixa": "cx", "kg": "kg", "quilo": "kg", "l": "l", "lt": "l", "litro": "l",
         "pct": "pct", "pacote": "pct", "fd": "fd", "fardo": "fd", "dz": "dz", "duzia": "dz", "m": "m", "mt": "m",
         "metro": "m"}


def unit_key(unit: str | None) -> str:
    u = normalize(unit or "").strip(" .")
    return UNITS.get(u, u)[:12]


def product_key(item: dict) -> str:
    gtin = re.sub(r"\D", "", str(item.get("gtin") or ""))
    if len(gtin) in (8, 12, 13, 14) and set(gtin) != {"0"}:
        return f"gtin:{gtin}"
    words = [w for w in re.findall(r"[a-z0-9]+", normalize(item.get("descricao"))) if w not in _STOP][:4]
    return f"{item.get('ncm') or ''}|{' '.join(words)}|{normalize(item.get('unidade'))}"


def months_span(dates: list[str]) -> int:
    comps = sorted({d[:7] for d in dates if d})
    if not comps:
        return 1
    first, last = comps[0], comps[-1]
    return (int(last[:4]) - int(first[:4])) * 12 + int(last[5:7]) - int(first[5:7]) + 1


def analyze_suppliers(profile: dict, refs: Refs) -> list[Finding]:
    items = [i for i in profile.get("purchase_items") or [] if (i.get("quantidade") or 0) > 0 and i.get("valor_unitario")]
    if len(items) < 2:
        return []
    groups: dict[str, list[dict]] = defaultdict(list)
    for item in items:
        groups[product_key(item)].append(item)
    min_spread = refs("fornecedores.dispersao_minima")
    rows = []
    for key, group in groups.items():
        if len(group) < 2:
            continue
        qty = sum(i["quantidade"] for i in group)
        avg = sum(i["valor_unitario"] * i["quantidade"] for i in group) / qty
        best = min(group, key=lambda i: i["valor_unitario"])
        spread = (avg - best["valor_unitario"]) / avg * 100 if avg else 0
        if spread < min_spread:
            continue
        months = months_span([i.get("data") or "" for i in group])
        saving = (avg - best["valor_unitario"]) * qty / months
        suppliers = {i.get("fornecedor") or i.get("fornecedor_cnpj") for i in group}
        rows.append((saving, group[0].get("descricao") or key, avg, best, spread, len(suppliers), key, group))
    out: list[Finding] = []
    if rows:
        rows.sort(key=lambda r: r[0], reverse=True)
        total = sum(r[0] for r in rows)
        lines = [f"{desc[:40]}: média {brl(avg)} x melhor {brl(best['valor_unitario'])} "
                 f"({best.get('fornecedor') or 'fornecedor'}) → {brl(saving)}/mês"
                 for saving, desc, avg, best, spread, n, _, _ in rows[:6]]
        if len(rows) > 6:
            lines.append(f"… e mais {len(rows) - 6} itens")
        out.append(Finding(
            front="fornecedores", kind="preco_compra", key="fornecedores:dispersao",
            title=f"Comprar pelo melhor preço já praticado ({len(rows)} itens)",
            description="O mesmo produto foi comprado por preços bem diferentes. Pagando sempre o melhor preço "
                        "que você mesmo já conseguiu, a economia é imediata.",
            monthly=round(total, 2), confidence="media", immediate=True, requires_human=True,
            calculation=lines,
            actions=["Negociar com os fornecedores usando o menor preço como referência",
                     "Concentrar as compras no fornecedor mais barato de cada item"],
            # por item: preço médio de antes e o melhor já pago (a economia medida vai do primeiro até o segundo)
            baseline={"itens": {key: {"preco": round(avg, 4), "piso": round(best["valor_unitario"], 4),
                                      "unidade": unit_key(group[0].get("unidade")), "descricao": desc[:60]}
                                for _, desc, avg, best, _, _, key, group in rows[:60]}},
        ))
    freight = profile.get("purchase_freight") or {}
    if freight.get("total") and freight.get("frete"):
        share = freight["frete"] / freight["total"] * 100
        months = max(1, freight.get("months") or 1)
        if share >= 5:
            saving = freight["frete"] / months * 0.15
            out.append(Finding(
                front="fornecedores", kind="frete", key="fornecedores:frete",
                title="Reduzir o frete pago nas compras",
                description=f"O frete representa {pct(share, 1)} do valor das suas compras.",
                monthly=round(saving, 2), confidence="baixa", immediate=True, requires_human=True,
                calculation=[f"Frete: {brl(freight['frete'] / months)}/mês ({pct(share, 1)} das compras)",
                             "Renegociação (CIF, frete consolidado, transportadora própria) costuma cortar 15%"],
                actions=["Cotar transportadoras e negociar frete CIF com os maiores fornecedores"],
            ))
    return [f for f in out if f.relevant]


def analyze_stock(profile: dict, refs: Refs) -> list[Finding]:
    stock = profile.get("stock") or {}
    items = stock.get("itens") or []
    limit = refs("estoque.dias_parado")
    stale = [i for i in items if (i.get("dias_sem_venda") or 0) >= limit and (i.get("valor") or 0) > 0]
    if not stale:
        return []
    value = sum(i["valor"] for i in stale)
    rate = refs("estoque.custo_manutencao_am")
    monthly = value * rate / 100
    return [Finding(
        front="estoque", kind="estoque_parado", key="estoque:parado",
        title=f"Liberar caixa do estoque parado ({len(stale)} itens)",
        description=f"{brl(value)} em mercadorias sem venda há mais de {int(limit)} dias custam dinheiro todo mês.",
        monthly=round(monthly, 2), confidence="baixa", immediate=True, requires_human=True,
        calculation=[f"Estoque parado: {brl(value)}", f"Custo de manutenção: {pct(rate)} a.m. = {brl(monthly)}/mês"],
        actions=["Promoção ou devolução negociada dos itens parados", "Ajustar o ponto de pedido dos itens de baixo giro"],
    )] if monthly >= 1 else []


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    return analyze_suppliers(profile, refs) + analyze_stock(profile, refs)
