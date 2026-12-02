"""Maquininhas (POS) e gateways de pagamento: taxa efetiva por modalidade x taxa-alvo.

A taxa efetiva vem do extrato real (taxa cobrada ÷ valor bruto), então já inclui tudo o que a
adquirente desconta. A economia imediata é estimada contra as taxas-alvo de referência; a economia
validada vem depois, com a proposta real negociada pela equipe (comando ``/proposta``).
"""
from __future__ import annotations

from ..references import Refs
from ..util import brl, pct
from .findings import Finding

BUCKETS = {
    "debito": "Débito",
    "credito_vista": "Crédito à vista",
    "credito_2a6": "Crédito 2 a 6x",
    "credito_7a12": "Crédito 7 a 12x",
    "voucher": "Voucher",
    "pix": "PIX",
}
CARD_BUCKETS = ("debito", "credito_vista", "credito_2a6", "credito_7a12")


def effective_rates(modalidades: dict) -> dict[str, float]:
    return {b: (v["taxa"] / v["bruto"] * 100) for b, v in modalidades.items() if v.get("bruto")}


def compare_rates(modalidades: dict, months: int, current: dict[str, float], proposed: dict[str, float]) -> tuple[float, list[str]]:
    """Economia mensal de trocar as taxas ``current`` por ``proposed`` no volume real do cliente."""
    total, lines = 0.0, []
    for bucket, label in BUCKETS.items():
        data = modalidades.get(bucket)
        if not data or not data.get("bruto") or bucket not in proposed or bucket not in current:
            continue
        volume = data["bruto"] / max(months, 1)
        diff = current[bucket] - proposed[bucket]
        if diff <= 0:
            continue
        saving = volume * diff / 100
        total += saving
        lines.append(f"{label}: {brl(volume)}/mês × ({pct(current[bucket])} − {pct(proposed[bucket])}) = {brl(saving)}")
    return total, lines


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    out: list[Finding] = []
    payments = profile.get("payments") or {}
    targets = {b: refs.get("taxa_alvo", b) for b in BUCKETS}
    margin = refs("pagamentos.margem_minima")
    for name, acq in (payments.get("acquirers") or {}).items():
        months = max(1, int(acq.get("months") or 1))
        mods = acq.get("modalidades") or {}
        eff = effective_rates(mods)
        contracted = (payments.get("contracted") or {}).get(name) or {}
        slug = name.lower().replace(" ", "_")[:30]

        # 1) Cobrança acima do contratado: estorno + correção imediata
        over = {b: eff[b] - contracted[b] for b in eff if b in contracted and eff[b] - contracted[b] > 0.05}
        if over:
            refund = sum(mods[b]["bruto"] * d / 100 for b, d in over.items())
            monthly = refund / months
            out.append(Finding(
                front="pagamentos", kind="taxa_divergente", key=f"pagamentos:divergencia:{slug}",
                title=f"{name} cobrando taxa acima da contratada",
                description="O extrato mostra desconto maior que o combinado em contrato: dá para pedir estorno.",
                monthly=round(monthly, 2), one_off=round(refund, 2), confidence="alta", immediate=True,
                requires_human=True,
                calculation=[f"{BUCKETS[b]}: cobrado {pct(eff[b])} x contratado {pct(contracted[b])} "
                             f"sobre {brl(mods[b]['bruto'])}" for b in over] + [f"Estorno do período: {brl(refund)}"],
                actions=[f"Abrir contestação na {name} com o extrato e o contrato (fazemos por você)"],
                baseline={"taxas": {b: round(eff[b], 4) for b in eff}},
            ))

        # 2) Renegociação/troca de adquirente contra as taxas-alvo
        base = {b: min(eff[b], contracted.get(b, eff[b])) for b in eff}
        reneg = {b: targets[b] for b in base if b in targets and base[b] - targets[b] >= margin}
        saving, lines = compare_rates(mods, months, base, reneg)
        if saving >= 1:
            volume = sum(v.get("bruto", 0) for v in mods.values()) / months
            out.append(Finding(
                front="pagamentos", kind="mdr", key=f"pagamentos:mdr:{slug}",
                title=f"Reduzir as taxas da maquininha ({name})",
                description=f"Você movimenta {brl(volume)}/mês e paga taxas acima do que empresas do seu porte "
                            "conseguem. Negociamos com a sua adquirente e com as concorrentes.",
                monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
                calculation=lines, baseline={"taxas": {b: round(v, 4) for b, v in base.items()}, "adquirente": name},
                actions=["Equipe Automine negocia a taxa atual e cota adquirentes concorrentes",
                         "Você aprova a melhor proposta por aqui; a troca não precisa parar suas vendas"],
            ))

        # 3) Aluguel de maquininhas
        rent = (acq.get("aluguel") or 0.0) / months
        target_rent = refs("taxa_alvo.aluguel_pos")
        if rent - target_rent >= 1:
            out.append(Finding(
                front="pagamentos", kind="aluguel_pos", key=f"pagamentos:aluguel:{slug}",
                title=f"Eliminar o aluguel das maquininhas ({name})",
                description="Há adquirentes que isentam o aluguel ou vendem a máquina por um valor que se paga em poucos meses.",
                monthly=round(rent - target_rent, 2), confidence="alta", immediate=True, requires_human=True,
                calculation=[f"Aluguel atual: {brl(rent)}/mês", f"Referência: {brl(target_rent)}/mês"],
                actions=["Negociar isenção do aluguel ou trocar por máquina própria"],
                baseline={"aluguel_mensal": round(rent, 2)},
            ))

        # 4) Antecipação de recebíveis
        antecip = (acq.get("antecipacao") or 0.0) / months
        if antecip >= 1:
            rate = acq.get("antecipacao_taxa_am")
            target = refs("taxa_alvo.antecipacao_am")
            if rate and rate > target:
                saving_ant = antecip * (rate - target) / rate
                calc = [f"Custo de antecipação: {brl(antecip)}/mês a {pct(rate)} a.m.",
                        f"Taxa-alvo: {pct(target)} a.m. → economia {brl(saving_ant)}/mês"]
                conf = "media"
            else:
                saving_ant = antecip * 0.3
                calc = [f"Custo de antecipação: {brl(antecip)}/mês",
                        "Renegociação ou recebimento no prazo normal costuma cortar ao menos 30%"]
                conf = "baixa"
            out.append(Finding(
                front="pagamentos", kind="antecipacao", key=f"pagamentos:antecipacao:{slug}",
                title=f"Reduzir o custo de antecipação ({name})",
                description="Antecipar recebíveis é um empréstimo caro. Dá para negociar a taxa ou planejar o caixa para antecipar menos.",
                monthly=round(saving_ant, 2), confidence=conf, immediate=True, requires_human=True,
                calculation=calc, baseline={"antecipacao_mensal": round(antecip, 2)},
                actions=["Negociar a taxa de antecipação", "Desligar a antecipação automática quando o caixa permitir"],
            ))

        # 5) Incentivo ao PIX
        card_volume = sum((mods.get(b) or {}).get("bruto", 0.0) for b in CARD_BUCKETS) / months
        card_fees = sum((mods.get(b) or {}).get("taxa", 0.0) for b in CARD_BUCKETS) / months
        if card_volume > 0 and card_fees > 0:
            avg_rate = card_fees / card_volume * 100
            shift = refs("pagamentos.desvio_pix") / 100
            pix_saving = card_volume * shift * (avg_rate - targets["pix"]) / 100
            if pix_saving >= 20:
                out.append(Finding(
                    front="pagamentos", kind="pix", key=f"pagamentos:pix:{slug}",
                    title="Levar parte das vendas no cartão para o PIX",
                    description="Um pequeno incentivo no PIX (ou PIX na própria maquininha) troca taxa de cartão por taxa quase zero.",
                    monthly=round(pix_saving, 2), confidence="baixa", immediate=True,
                    calculation=[f"Cartões: {brl(card_volume)}/mês a {pct(avg_rate)} em média",
                                 f"Se {pct(shift * 100, 0)} migrar para PIX a {pct(targets['pix'])}: {brl(pix_saving)}/mês"],
                    actions=["Exibir QR Code PIX no caixa", "Oferecer pequeno desconto à vista no PIX"],
                ))
    return [f for f in out if f.relevant]
