"""Oportunidades tributárias calculadas a partir dos documentos enviados.

Tudo aqui é estimativa conservadora para mostrar ao cliente na hora; retificações, pedidos de
restituição e troca de regime são feitos pelo contador responsável (cláusula 2.1 do contrato).
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date
from statistics import mean

from ..references import Refs
from ..timeutil import competence_of
from ..util import brl, pct
from . import simples
from .findings import Finding

# PIS/COFINS monofásico (incidência concentrada no fabricante/importador): prefixos de NCM.
# Lista dos grupos principais — confirmar item a item (há exceções por código) com o contador.
MONOFASICO = {
    "27101259": "gasolina", "27101921": "óleo diesel", "271119": "GLP", "220710": "álcool combustível",
    "220720": "álcool combustível", "382600": "biodiesel",
    "3001": "farmacêuticos", "300210": "farmacêuticos", "300220": "vacinas", "3003": "medicamentos",
    "3004": "medicamentos", "300510": "curativos", "300630": "reagentes", "300660": "anticoncepcionais",
    "3303": "perfumes", "3304": "cosméticos", "3305": "produtos capilares", "3307": "higiene pessoal",
    "340111": "sabonetes", "340120": "sabonetes", "960321": "escovas de dente",
    "4011": "pneus", "4013": "câmaras de ar", "4009": "tubos de borracha", "40103": "correias",
    "401693": "juntas de borracha", "6813": "pastilhas e lonas de freio", "700711": "vidros de segurança",
    "700721": "vidros laminados", "700910": "retrovisores", "7320": "molas", "830120": "fechaduras",
    "84073": "motores", "840820": "motores diesel", "8409": "partes de motor", "841330": "bombas de combustível",
    "842123": "filtros de óleo", "842131": "filtros de ar", "8482": "rolamentos", "8483": "transmissões",
    "850710": "baterias", "8511": "ignição", "85122": "faróis", "85123": "sinalização", "85124": "limpadores",
    "852721": "rádios automotivos", "854430": "chicotes elétricos", "8707": "carrocerias", "8708": "autopeças",
    "9029": "velocímetros e tacômetros", "910400": "relógios de painel",
    "21069010": "preparações para bebidas", "2201": "águas", "2202": "refrigerantes e isotônicos", "2203": "cervejas",
}
ST_CODES = {"500", "60"}  # CSOSN 500 / CST 60: ICMS já recolhido por substituição tributária
FIM_PIS_COFINS = "2026-12"  # a partir de 2027 PIS/COFINS dão lugar à CBS (EC 132/2023, LC 214/2025)


def item_value(item: dict) -> float:
    if item.get("valor"):
        return float(item["valor"])
    return float(item.get("quantidade") or 0) * float(item.get("valor_unitario") or 0)


def monofasico_group(ncm: str | None) -> str | None:
    ncm = "".join(ch for ch in (ncm or "") if ch.isdigit())
    for size in range(8, 3, -1):
        group = MONOFASICO.get(ncm[:size])
        if group:
            return group
    return None


def _add_months(comp: str, n: int) -> str:
    total = int(comp[:4]) * 12 + int(comp[5:7]) - 1 + n
    return f"{total // 12:04d}-{total % 12 + 1:02d}"


def _months_between(a: str, b: str) -> int:
    """Quantidade de competências de a até b, inclusive."""
    return (int(b[:4]) - int(a[:4])) * 12 + int(b[5:7]) - int(a[5:7]) + 1


def _recovery_window(today: date, opened: date | None, refs: Refs, end: str | None = None) -> int:
    start = _add_months(competence_of(today), -int(refs("tributario.meses_recuperacao")))
    if opened:
        start = max(start, competence_of(opened))
    end = end or _add_months(competence_of(today), -1)
    return max(0, _months_between(start, end))


def _main_annex(row: dict) -> str:
    anexos = row.get("anexos") or {}
    if anexos:
        return max(anexos.items(), key=lambda kv: kv[1] or 0)[0]
    return row.get("anexo") or "I"


def _segregation(profile: dict, refs: Refs, *, kind: str) -> Finding | None:
    """Receita que deveria ter sido segregada no PGDAS-D (monofásica ou com ICMS-ST)."""
    pgdas: dict = profile["tax"]["pgdas"]
    if not pgdas:
        return None
    if kind == "monofasico":
        is_target = lambda item: monofasico_group(item.get("ncm")) is not None  # noqa: E731
        tributos, declared_key, label = ("PIS", "COFINS"), "monofasica", "produtos com PIS/COFINS monofásico"
    else:
        is_target = lambda item: str(item.get("csosn") or item.get("cst") or "") in ST_CODES or bool(item.get("icms_st"))  # noqa: E731
        tributos, declared_key, label = ("ICMS",), "st", "mercadorias com ICMS já pago por substituição tributária"

    sales = profile.get("sales_items") or []
    purchases = profile.get("purchase_items") or []
    sales_by_comp: dict[str, float] = defaultdict(float)
    for item in sales:
        if is_target(item):
            sales_by_comp[item["competencia"]] += item_value(item)
    total_purchases = sum(item_value(i) for i in purchases)
    share = (sum(item_value(i) for i in purchases if is_target(i)) / total_purchases) if total_purchases else 0.0
    sales_comps = {i["competencia"] for i in sales}

    monthly_savings, lines, proxy_used = [], [], False
    for comp in sorted(pgdas):
        row = pgdas[comp]
        anexo = _main_annex(row)
        if anexo not in ("I", "II"):
            continue
        commerce_revenue = (row.get("anexos") or {}).get(anexo) or row.get("rpa") or 0.0
        if comp in sales_comps:
            target_revenue = sales_by_comp.get(comp, 0.0)
        elif share > 0:
            target_revenue, proxy_used = commerce_revenue * share, True
        else:
            continue
        gap = max(0.0, target_revenue - (row.get(declared_key) or 0.0))
        if gap <= 0:
            monthly_savings.append(0.0)
            continue
        rbt12 = row.get("rbt12") or commerce_revenue * 12
        aliq = simples.aliquota_efetiva(anexo, rbt12)
        part = simples.parcela(anexo, rbt12, tributos)
        monthly_savings.append(gap * aliq / 100 * part / 100)
        if len(lines) < 3:
            lines.append(f"{comp[5:]}/{comp[:4]}: {brl(gap)} não segregados × {pct(aliq)} × {pct(part)} = "
                         f"{brl(gap * aliq / 100 * part / 100)}")
    if not monthly_savings or max(monthly_savings) <= 0:
        return None
    avg = mean(monthly_savings)
    today: date = profile["today"]
    opened = profile.get("opened")
    title = "Segregar receita monofásica no Simples (PIS/COFINS)" if kind == "monofasico" else \
        "Segregar receita com ICMS-ST no Simples"
    calc = [f"Base: {label}" + (" (estimada pela proporção nas compras)" if proxy_used else " (notas de venda)")] + lines
    if kind == "monofasico":
        months = _recovery_window(today, opened, refs, end=min(FIM_PIS_COFINS, competence_of(today)))
        one_off, monthly = avg * months, 0.0
        calc += [f"Média: {brl(avg)}/mês pagos a maior",
                 f"Meses recuperáveis (5 anos, CTN art. 168) até 12/2026: {months}",
                 f"Recuperação estimada: {brl(one_off)} + correção pela SELIC",
                 "A partir de 2027 PIS/COFINS são substituídos pela CBS: o ganho mensal termina em 12/2026."]
        actions = ["Contador retifica os PGDAS-D marcando a receita como monofásica",
                   "Pedido de restituição no portal do Simples Nacional (ou compensação com DAS futuros)"]
    else:
        months = _recovery_window(today, opened, refs)
        one_off, monthly = avg * months, avg
        calc += [f"Economia mensal: {brl(avg)}", f"Recuperação dos últimos {months} meses: {brl(one_off)}"]
        actions = ["Declarar a receita como 'com substituição tributária' no PGDAS-D a partir de agora",
                   "Retificar os meses anteriores e pedir a restituição do ICMS à Secretaria da Fazenda"]
    return Finding(
        front="tributario", kind=kind, key=f"tributario:{kind}", title=title,
        description=f"Parte do seu faturamento vem de {label}, mas o DAS foi calculado como se não fosse.",
        monthly=round(monthly, 2), one_off=round(one_off, 2),
        confidence="baixa" if proxy_used else "media", immediate=True, requires_human=True,
        calculation=calc, actions=actions, baseline={"media_mensal": round(avg, 2)},
    )


def _payroll_12m(profile: dict) -> float | None:
    payroll = profile["tax"].get("payroll") or {}
    if len(payroll) >= 3:
        recent = sorted(payroll)[-12:]
        return mean(payroll[c].get("total") or 0.0 for c in recent) * 12
    return None


def fator_r(profile: dict, refs: Refs) -> Finding | None:
    pgdas = profile["tax"]["pgdas"]
    if not pgdas:
        return None
    comp = max(pgdas)
    row = pgdas[comp]
    anexos = row.get("anexos") or {}
    if "V" not in anexos and row.get("anexo") != "V":
        return None
    rbt12 = row.get("rbt12") or 0.0
    fs12 = row.get("fs12") or _payroll_12m(profile)
    if not rbt12 or fs12 is None:
        return None
    ratio = fs12 / rbt12
    if ratio >= simples.FATOR_R_MINIMO:
        return None
    recent = sorted(pgdas)[-3:]
    revenue = mean((pgdas[c].get("anexos") or {}).get("V") or pgdas[c].get("rpa") or 0.0 for c in recent)
    das_v = revenue * simples.aliquota_efetiva("V", rbt12) / 100
    das_iii = revenue * simples.aliquota_efetiva("III", rbt12) / 100
    extra = (simples.FATOR_R_MINIMO * rbt12 - fs12) / 12 * 1.01
    cost = extra * refs("tributario.fator_r_custo") / 100
    saving = das_v - das_iii - cost
    if saving <= 0:
        return None
    return Finding(
        front="tributario", kind="fator_r", key="tributario:fator_r",
        title="Fator R: sair do Anexo V para o Anexo III do Simples",
        description="Com a folha (incluindo pró-labore) em pelo menos 28% do faturamento, o serviço passa a ser "
                    "tributado pelo Anexo III, bem mais barato.",
        monthly=round(saving, 2), confidence="alta", immediate=True, requires_human=False,
        calculation=[
            f"Fator R atual: {pct(ratio * 100)} (folha 12 meses {brl(fs12)} ÷ receita 12 meses {brl(rbt12)})",
            f"DAS no Anexo V: {pct(simples.aliquota_efetiva('V', rbt12))} de {brl(revenue)} = {brl(das_v)}/mês",
            f"DAS no Anexo III: {pct(simples.aliquota_efetiva('III', rbt12))} = {brl(das_iii)}/mês",
            f"Pró-labore adicional: {brl(extra)}/mês, custo de INSS+IRPF ({pct(refs('tributario.fator_r_custo'), 1)}) = {brl(cost)}",
            f"Economia líquida: {brl(saving)}/mês",
        ],
        actions=[f"Aumentar o pró-labore em cerca de {brl(extra)}/mês (com o contador)",
                 "Manter o Fator R acima de 28% todos os meses"],
        baseline={"anexo": "V", "fator_r": round(ratio, 4), "das_mensal": round(das_v, 2)},
    )


def regime_change(profile: dict, refs: Refs) -> Finding | None:
    """Simples x Lucro Presumido (regras de 2027, com CBS no lugar de PIS/COFINS). Baixa confiança."""
    pgdas = profile["tax"]["pgdas"]
    if profile.get("regime") not in ("simples", "desconhecido") or not pgdas:
        return None
    row = pgdas[max(pgdas)]
    anexo = _main_annex(row)
    rbt12 = row.get("rbt12") or 0.0
    if anexo not in ("III", "V") or rbt12 < 1_200_000:
        return None
    folha = row.get("fs12") or _payroll_12m(profile) or 0.0
    simples_total = rbt12 * simples.aliquota_efetiva(anexo, rbt12) / 100
    base = 0.32 * rbt12
    irpj = 0.15 * base + 0.10 * max(0.0, base - 240_000)
    csll = 0.09 * base
    cbs = refs("tributario.cbs_2027") / 100 * rbt12
    iss = refs("tributario.iss_presumido") / 100 * rbt12
    inss = refs("tributario.inss_patronal") / 100 * folha / 1.08  # tira o FGTS que vem dentro da folha do Fator R
    presumido_total = irpj + csll + cbs + iss + inss
    diff = simples_total - presumido_total
    if diff <= simples_total * 0.05:
        return None
    return Finding(
        front="tributario", kind="regime", key="tributario:regime_presumido",
        title="Avaliar troca do Simples pelo Lucro Presumido em janeiro",
        description="Pelo seu faturamento e folha, o Lucro Presumido (já com as regras de 2027) pode sair mais barato.",
        monthly=round(diff / 12, 2), confidence="baixa", immediate=True, requires_human=True,
        calculation=[
            f"Simples (Anexo {anexo}): {brl(simples_total)}/ano",
            f"Presumido 2027: IRPJ {brl(irpj)} + CSLL {brl(csll)} + CBS {brl(cbs)} + ISS {brl(iss)} + INSS {brl(inss)} "
            f"= {brl(presumido_total)}/ano",
            f"Diferença: {brl(diff)}/ano (CBS sem créditos de compras: cenário conservador)",
        ],
        actions=["Simulação completa com o contador (créditos de CBS/IBS, ISS do município, distribuição de lucros)",
                 "Se confirmada, comunicar a exclusão do Simples até o último dia útil de janeiro (LC 123/2006, art. 30)"],
    )


def duplicate_payments(profile: dict) -> Finding | None:
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for p in profile["tax"].get("payments") or []:
        if p.get("pago") and p.get("valor"):
            groups[(p.get("tipo"), p.get("competencia"), p.get("codigo"), round(p["valor"], 2))].append(p)
    dup = [(key, items) for key, items in groups.items() if len(items) > 1]
    if not dup:
        return None
    total = sum(key[3] * (len(items) - 1) for key, items in dup)
    return Finding(
        front="tributario", kind="pagamento_duplicado", key="tributario:pagamento_duplicado",
        title="Guias de imposto pagas em duplicidade",
        description="Encontrei o mesmo tributo pago mais de uma vez para a mesma competência.",
        one_off=round(total, 2), confidence="alta", immediate=True, requires_human=True,
        calculation=[f"{(k[0] or '').upper()} {k[1]} código {k[2] or '-'}: {len(v)} pagamentos de {brl(k[3])}"
                     for k, v in dup[:5]] + [f"Total a recuperar: {brl(total)} + SELIC"],
        actions=["Pedido de restituição ou compensação (PER/DCOMP ou portal do Simples), feito pelo contador"],
    )


def late_fees(profile: dict) -> Finding | None:
    today: date = profile["today"]
    start = _add_months(competence_of(today), -12)
    fees = [(p.get("multa") or 0.0) + (p.get("juros") or 0.0) for p in profile["tax"].get("payments") or []
            if (p.get("competencia") or "0000-00") >= start]
    total = sum(fees)
    if total < 1:
        return None
    months = len({p.get("competencia") for p in profile["tax"].get("payments") or []
                  if (p.get("competencia") or "0000-00") >= start}) or 1
    monthly = total / max(months, 1)
    few = months < 3  # média de poucas guias: estimativa, não certeza
    return Finding(
        front="tributario", kind="multas_impostos", key="tributario:multas_atraso",
        title="Multas e juros por pagar impostos em atraso",
        description="Parte do que você paga de imposto é multa e juros de atraso — dinheiro que dá para evitar.",
        monthly=round(monthly, 2), confidence="media" if few else "alta", immediate=True,
        calculation=[f"Multas e juros nos últimos 12 meses: {brl(total)} em {months} competência(s)",
                     f"Média: {brl(monthly)}/mês"
                     + (" (média de poucas guias; fica mais precisa a cada mês enviado)" if few else "")],
        actions=["Lembretes automáticos de vencimento por aqui (já ativados)", "Débito automático das guias"],
        baseline={"media_mensal": round(monthly, 2)},
    )


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    found: list[Finding | None] = []
    if profile.get("regime") in ("simples", "desconhecido", "mei"):
        found += [_segregation(profile, refs, kind="monofasico"), _segregation(profile, refs, kind="icms_st"),
                  fator_r(profile, refs), regime_change(profile, refs)]
    found += [duplicate_payments(profile), late_fees(profile)]
    return [f for f in found if f and f.relevant]
