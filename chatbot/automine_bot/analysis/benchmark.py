"""Comparação anônima de preços de compra entre os clientes da Automine.

O mesmo produto (mesmo código de barras e mesma unidade) comprado por outras empresas atendidas mostra quanto o cliente
poderia pagar. A cláusula de dados do contrato só permite usar dados anonimizados e agregados, então:

- só entram itens com código de barras (GTIN) válido — a descrição muda de fornecedor para fornecedor;
- cada empresa entra uma vez, com o seu preço médio no período (uma compra grande não pesa mais que as outras);
- o cliente vê só a mediana, e só quando há pelo menos ``fornecedores.benchmark_minimo`` outras empresas;
- fornecedor, preço e data de cada compra ficam com a equipe, que pede a cotação em nome do cliente, sem citar ninguém.

Quando o item também está em “Comprar pelo melhor preço já praticado” (o cliente já pagou menos em outra compra), a
conta parte desse melhor preço: as duas economias se somam sem contar a mesma diferença duas vezes.
"""
from __future__ import annotations

import statistics
from collections import defaultdict
from datetime import date, timedelta

from ..references import Refs
from ..util import brl, normalize
from .findings import Finding
from .suppliers import months_span, product_key

UNITS = {"un": "un", "und": "un", "unid": "un", "unidade": "un", "uni": "un", "u": "un", "pc": "pc", "pca": "pc",
         "peca": "pc", "cx": "cx", "caixa": "cx", "kg": "kg", "quilo": "kg", "l": "l", "lt": "l", "litro": "l",
         "pct": "pct", "pacote": "pct", "fd": "fd", "fardo": "fd", "dz": "dz", "duzia": "dz", "m": "m", "mt": "m",
         "metro": "m"}
MAX_LINES = 8
MAX_SUPPLIERS = 3


def unit_key(unit: str | None) -> str:
    u = normalize(unit or "").strip(" .")
    return UNITS.get(u, u)[:12]


def _per_company(rows: list[dict]) -> list[float]:
    acc: dict[int, list[float]] = defaultdict(lambda: [0.0, 0.0])
    for r in rows:
        acc[r["client_id"]][0] += r["unit_price"] * r["quantity"]
        acc[r["client_id"]][1] += r["quantity"]
    return [value / qty for value, qty in acc.values() if qty > 0]


def peer_summary(rows: list[dict], uf: str | None, min_companies: int) -> dict | None:
    """Mediana dos preços médios por empresa — da mesma UF quando há empresas suficientes, senão do país todo."""
    local = [r for r in rows if uf and r.get("uf") == uf]
    for region, scope in ((uf, local), (None, rows)):
        prices = _per_company(scope)
        if len(prices) < max(min_companies, 1):
            continue
        cheapest: list[dict] = []
        seen: set[str] = set()
        for r in sorted(scope, key=lambda r: (r["unit_price"], r["issued_on"])):
            who = r.get("supplier_cnpj") or normalize(r.get("supplier_name") or "")
            if who in seen:
                continue
            seen.add(who)
            cheapest.append({"fornecedor": r.get("supplier_name"), "cnpj": r.get("supplier_cnpj"),
                             "preco": round(r["unit_price"], 4), "data": r["issued_on"].isoformat()})
            if len(cheapest) == MAX_SUPPLIERS:
                break
        return {"median": statistics.median(prices), "companies": len(prices), "region": region, "cheapest": cheapest}
    return None


def _qty(value: float) -> str:
    return f"{value:.0f}" if value >= 10 else f"{value:.1f}".replace(".", ",")


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    peers = profile.get("peer_prices") or {}
    if not peers:
        return []
    today: date = profile["today"]
    window = int(refs("fornecedores.benchmark_janela"))
    since = (today - timedelta(days=window)).isoformat()
    min_companies = int(refs("fornecedores.benchmark_minimo"))
    gap_min, gap_max = refs("fornecedores.benchmark_diferenca_minima"), refs("fornecedores.benchmark_diferenca_maxima")
    spread_min = refs("fornecedores.dispersao_minima")
    bought = [i for i in profile.get("purchase_items") or []
              if (i.get("quantidade") or 0) > 0 and (i.get("valor_unitario") or 0) > 0 and i.get("data")]
    every: dict[str, list[dict]] = defaultdict(list)
    for item in bought:
        every[product_key(item)].append(item)
    recent = [i for i in bought if i["data"][:10] >= since]
    if not recent:
        return []
    coverage = months_span([i["data"] for i in recent])  # meses de notas de compra que o cliente mandou
    rows = []
    for key, all_items in every.items():
        items = [i for i in all_items if i["data"][:10] >= since]
        if not key.startswith("gtin:") or not items:
            continue
        units = {unit_key(i.get("unidade")) for i in all_items}
        if len(units) != 1:
            continue  # o mesmo código em unidades diferentes: não dá para comparar com segurança
        unit = units.pop()
        qty = sum(i["quantidade"] for i in items)
        avg = sum(i["valor_unitario"] * i["quantidade"] for i in items) / qty
        # mesma regra de “Comprar pelo melhor preço já praticado” (todas as compras do item)
        all_qty = sum(i["quantidade"] for i in all_items)
        all_avg = sum(i["valor_unitario"] * i["quantidade"] for i in all_items) / all_qty
        best = min(i["valor_unitario"] for i in all_items)
        own_best = len(all_items) >= 2 and (all_avg - best) / all_avg * 100 >= spread_min
        reference = best if own_best else avg
        summary = peer_summary([r for r in peers.get(key, []) if r["unit"] == unit and r["issued_on"].isoformat() >= since],
                               profile.get("uf"), min_companies)
        if summary is None:
            continue
        gap = (reference - summary["median"]) / reference * 100
        if not gap_min <= gap <= gap_max:
            continue
        monthly_qty = qty / coverage
        saving = (reference - summary["median"]) * monthly_qty
        if saving < 1:
            continue
        rows.append({"key": key, "desc": items[-1].get("descricao") or key, "unit": unit, "reference": reference,
                     "own_best": own_best, "monthly_qty": monthly_qty, "saving": saving, **summary})
    if not rows:
        return []
    rows.sort(key=lambda r: -r["saving"])
    total = sum(r["saving"] for r in rows)
    lines = []
    for r in rows[:MAX_LINES]:
        where = f" de {r['region']}" if r["region"] else " do país"
        lines.append(f"{r['desc'][:40]} ({r['unit']}): você paga {brl(r['reference'])}"
                     + (" (seu melhor preço)" if r["own_best"] else "")
                     + f" · mediana de {r['companies']} empresas{where}: {brl(r['median'])} · "
                       f"{_qty(r['monthly_qty'])} {r['unit']}/mês → {brl(r['saving'])}/mês")
    if len(rows) > MAX_LINES:
        lines.append(f"… e mais {len(rows) - MAX_LINES} itens ({brl(sum(r['saving'] for r in rows[MAX_LINES:]))}/mês)")
    lines.append(f"Comparação anônima entre empresas atendidas pela Automine: mesmo código de barras e mesma unidade, "
                 f"compras dos últimos {window} dias e só itens com pelo menos {min_companies} outras empresas. "
                 "Ninguém é identificado.")
    lines.append(f"Quantidade por mês calculada sobre {coverage} {'mês' if coverage == 1 else 'meses'} de notas de compra.")
    if any(r["own_best"] for r in rows):
        lines.append("Onde aparece “seu melhor preço”, a diferença até ele já está em “Comprar pelo melhor preço já "
                     "praticado”; aqui entra só o que fica abaixo dele.")
    n = len(rows)
    return [Finding(
        front="fornecedores", kind="benchmark_compra", key="fornecedores:benchmark",
        title=f"Pagar o preço que outras empresas pagam ({n} {'item' if n == 1 else 'itens'})",
        description=("Outras empresas atendidas pela Automine compram os mesmos produtos (mesmo código de barras) por "
                     "menos. A equipe pede cotação aos fornecedores mais baratos em seu nome, sem citar ninguém, e "
                     "confirma os preços antes de você decidir."),
        monthly=round(total, 2), confidence="media", immediate=False, requires_human=True,
        calculation=lines,
        actions=["A equipe pede cotação aos fornecedores mais baratos, em seu nome",
                 "Você passa a comprar pelo novo preço e manda as notas por aqui: medimos a economia item a item"],
        baseline={"itens": {r["key"]: {"preco": round(r["reference"], 4), "unidade": r["unit"],
                                       "qtd_mes": round(r["monthly_qty"], 3)} for r in rows[:60]}},
        evidence={"benchmark": [{"produto": r["key"], "descricao": r["desc"][:80], "unidade": r["unit"],
                                 "referencia": round(r["reference"], 4), "mediana": round(r["median"], 4),
                                 "empresas": r["companies"], "regiao": r["region"] or "Brasil",
                                 "economia": round(r["saving"], 2), "mais_baratos": r["cheapest"]} for r in rows[:30]]},
    )]
