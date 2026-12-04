"""Contas de consumo: energia elétrica, água e telefonia/internet."""
from __future__ import annotations

from statistics import mean, median

from ..references import Refs
from ..util import brl, pct
from .findings import Finding


def _recent(bills: list[dict], n: int = 12) -> list[dict]:
    return sorted(bills, key=lambda b: b.get("competencia") or "")[-n:]


def _late_fees(bills: list[dict], front: str, label: str) -> Finding | None:
    fees = [b.get("multa_juros_rs") or 0.0 for b in bills]
    if not bills or sum(fees) < 1:
        return None
    monthly = sum(fees) / len(bills)
    few = len(bills) < 3  # média de poucas contas: estimativa, não certeza
    return Finding(
        front=front, kind="multas_conta", key=f"{front}:multas",
        title=f"Multas e juros por atraso na conta de {label}",
        description="Dinheiro que sai só por causa do atraso no pagamento.",
        monthly=round(monthly, 2), confidence="media" if few else "alta", immediate=True,
        calculation=[f"{brl(sum(fees))} em {len(bills)} conta(s) → {brl(monthly)}/mês"
                     + (" (média de poucas contas; fica mais precisa a cada mês enviado)" if few else "")],
        actions=["Débito automático ou lembrete de vencimento"],
    )


def analyze_energy(profile: dict, refs: Refs) -> list[Finding]:
    bills = _recent(profile.get("energy") or [])
    if not bills:
        return []
    out: list[Finding | None] = []
    n = len(bills)
    group = next((b.get("grupo") for b in reversed(bills) if b.get("grupo")), None)
    totals = [b.get("total") or 0.0 for b in bills]
    avg_total = mean(totals) if totals else 0.0
    tariff = next((b.get("tarifa_demanda") for b in reversed(bills) if b.get("tarifa_demanda")), None) \
        or refs("energia.tarifa_demanda")

    reactive = [b.get("reativo_rs") or 0.0 for b in bills]
    if sum(reactive) >= 1:
        monthly = sum(reactive) / n
        out.append(Finding(
            front="energia", kind="reativo", key="energia:reativo",
            title="Eliminar a cobrança de energia reativa excedente",
            description="A conta cobra multa por baixo fator de potência. Um banco de capacitores bem dimensionado zera essa cobrança.",
            monthly=round(monthly, 2), confidence="alta", immediate=True, requires_human=True,
            calculation=[f"Energia reativa cobrada: {brl(sum(reactive))} em {n} conta(s) = {brl(monthly)}/mês"],
            actions=["Visita técnica para dimensionar ou reparar o banco de capacitores"],
            baseline={"reativo_mensal": round(monthly, 2)},
        ))

    contracted = next((b.get("demanda_contratada_kw") for b in reversed(bills) if b.get("demanda_contratada_kw")), None)
    measured = [b.get("demanda_medida_kw") for b in bills if b.get("demanda_medida_kw")]
    overrun = [b.get("ultrapassagem_rs") or 0.0 for b in bills]
    folga = 1 + refs("energia.folga_demanda") / 100
    if contracted and measured:
        peak = max(measured)
        if sum(overrun) >= 1 and peak > contracted:
            new = peak * folga
            extra_cost = (new - contracted) * tariff
            saving = sum(overrun) / n - extra_cost
            if saving > 0:
                out.append(Finding(
                    front="energia", kind="ultrapassagem", key="energia:ultrapassagem",
                    title="Ajustar a demanda contratada (ultrapassagem)",
                    description="A demanda medida passou da contratada e a distribuidora cobrou ultrapassagem (tarifa dobrada).",
                    monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
                    calculation=[f"Ultrapassagem média: {brl(sum(overrun) / n)}/mês",
                                 f"Nova demanda sugerida: {new:.0f} kW (maior medida {peak:.0f} kW + folga)",
                                 f"Custo da demanda extra: {brl(extra_cost)}/mês → economia {brl(saving)}/mês"],
                    actions=[f"Pedir à distribuidora o aumento da demanda contratada para {new:.0f} kW"],
                ))
        elif len(measured) >= 6 and peak < contracted * 0.8:
            new = peak * folga
            saving = (contracted - new) * tariff
            out.append(Finding(
                front="energia", kind="demanda_excesso", key="energia:demanda_excesso",
                title="Reduzir a demanda contratada (paga e não usada)",
                description=f"Você paga {contracted:.0f} kW de demanda, mas nunca usou mais que {peak:.0f} kW.",
                monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
                calculation=[f"Demanda contratada {contracted:.0f} kW x maior medida {peak:.0f} kW",
                             f"Nova demanda: {new:.0f} kW × {brl(tariff)}/kW = economia {brl(saving)}/mês"],
                actions=[f"Pedir a redução da demanda contratada para {new:.0f} kW (prazo de aviso da distribuidora)"],
            ))

    if group == "A" and avg_total > 0:
        demand_part = (contracted or 0) * tariff
        energy_part = max(0.0, avg_total - demand_part)
        disc = refs("energia.desconto_acl")
        out.append(Finding(
            front="energia", kind="mercado_livre", key="energia:mercado_livre",
            title="Migrar para o mercado livre de energia",
            description="Consumidores do grupo A (média/alta tensão) podem comprar energia no mercado livre, com desconto.",
            monthly=round(energy_part * disc / 100, 2), confidence="baixa", immediate=True, requires_human=True,
            calculation=[f"Parcela de energia: ~{brl(energy_part)}/mês", f"Desconto de referência: {pct(disc, 0)}"],
            actions=["Cotar comercializadoras varejistas", "Analisar multa/prazo de saída do contrato atual"],
        ))
    elif group in ("B", None) and avg_total >= 300:
        disc = refs("energia.desconto_gd")
        out.append(Finding(
            front="energia", kind="geracao_distribuida", key="energia:gd",
            title="Energia por assinatura (geração distribuída compartilhada)",
            description="Créditos de usinas solares abatem a sua conta da distribuidora com desconto, sem obra e sem investimento.",
            monthly=round(avg_total * disc / 100, 2), confidence="media", immediate=True, requires_human=True,
            calculation=[f"Conta média: {brl(avg_total)}/mês", f"Desconto de referência: {pct(disc, 0)}"],
            actions=["Cotar empresas de geração compartilhada da sua distribuidora",
                     "Abertura do mercado livre para baixa tensão prevista a partir de 25/11/2027 (Lei 15.269/2025)"],
        ))
    out.append(_late_fees(bills, "energia", "energia"))
    return [f for f in out if f and f.relevant]


def analyze_water(profile: dict, refs: Refs) -> list[Finding]:
    bills = _recent(profile.get("water") or [])
    out: list[Finding | None] = []
    usage = [(b.get("consumo_m3") or 0.0, b.get("total") or 0.0, b.get("competencia")) for b in bills]
    usage = [u for u in usage if u[0] > 0]
    if len(usage) >= 3:
        med = median(u[0] for u in usage)
        limit = med * (1 + refs("agua.pico_consumo") / 100)
        peaks = [u for u in usage if u[0] > limit]
        priced = [u[1] / u[0] for u in usage if u[1]]  # contas sem valor não dizem quanto custa o m³
        if med > 0 and peaks and priced:
            cost_m3 = mean(priced)
            excess = sum((u[0] - med) * cost_m3 for u in peaks)
            out.append(Finding(
                front="agua", kind="vazamento", key="agua:pico",
                title="Possível vazamento de água",
                description="O consumo saltou bem acima do normal. Vazamento oculto pode dar direito a revisão da conta.",
                one_off=round(excess, 2), confidence="media",
                immediate=True, requires_human=True,
                calculation=[f"Consumo normal (mediana): {med:.0f} m³", *[f"{c}: {m:.0f} m³" for m, _, c in peaks[:3]],
                             f"Excesso pago: {brl(excess)}"],
                actions=["Teste de vazamento (hidrômetro com tudo fechado)", "Pedir revisão da conta por vazamento oculto"],
            ))
    out.append(_late_fees(bills, "agua", "água"))
    return [f for f in out if f and f.relevant]


def analyze_telecom(profile: dict, refs: Refs) -> list[Finding]:
    bills = _recent(profile.get("telecom") or [], 6)
    out: list[Finding | None] = []
    with_lines = [b for b in bills if b.get("linhas") and b.get("total")]
    if with_lines:
        last = with_lines[-1]
        per_line = last["total"] / last["linhas"]
        ref = refs("telecom.custo_linha")
        if per_line > ref * 1.15:
            saving = (per_line - ref) * last["linhas"]
            out.append(Finding(
                front="telecom", kind="telefonia", key="telecom:linhas",
                title="Renegociar ou portar as linhas de telefonia",
                description=f"Você paga {brl(per_line)} por linha; planos empresariais equivalentes saem por cerca de {brl(ref)}.",
                monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
                calculation=[f"{last['linhas']} linhas × ({brl(per_line)} − {brl(ref)}) = {brl(saving)}/mês"],
                actions=["Cotar operadoras (portabilidade mantém os números)", "Cancelar linhas sem uso"],
            ))
    out.append(_late_fees(bills, "telecom", "telefone/internet"))
    return [f for f in out if f and f.relevant]


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    return analyze_energy(profile, refs) + analyze_water(profile, refs) + analyze_telecom(profile, refs)
