"""Maquininhas (POS) e gateways de pagamento: taxa efetiva por modalidade x taxa-alvo.

A taxa efetiva vem do extrato real (taxa cobrada ÷ valor bruto), então já inclui tudo o que a
adquirente desconta. Para cada maquininha há dois caminhos, e o cliente escolhe um:

- **negociar** com a atual (taxa, aluguel, antecipação): estimativa contra as taxas-alvo de referência, validada
  depois com a proposta real conseguida pela equipe (``/proposta``);
- **trocar sozinho** pela oferta pública mais barata para o volume dele (``offers.py``): economia imediata.

As economias dos dois caminhos levam ``evidence["exclusivo"]`` com o mesmo grupo: aprovar uma descarta a outra.

Venda online (link de pagamento, loja virtual, checkout) é outro mercado: não vira maquininha, e as taxas-alvo são as
de gateway (``taxa_alvo_online``). Por isso o extrato chega separado por canal (``acq["canal"]``), e a troca só
compara ofertas do mesmo canal: maquininha para a parte presencial, gateway online para a venda pela internet. Um resumo
em PDF que mistura os dois canais (``acq["misto"]``) fica sem a troca: não dá para saber quanto é de cada um. Boleto
tem tarifa fixa por boleto pago, comparada com ``bancos.custo_boleto``.
"""
from __future__ import annotations

from datetime import date
from math import ceil

from ..documents.tables import channel_name
from ..references import Refs
from ..timeutil import fmt_date
from ..util import brl, normalize, pct
from . import offers as offer_math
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


def compare_rates(modalidades: dict, months: float, current: dict[str, float], proposed: dict[str, float]) -> tuple[float, list[str]]:
    """Economia mensal de trocar as taxas ``current`` por ``proposed`` no volume real do cliente."""
    total, lines = 0.0, []
    for bucket, label in BUCKETS.items():
        data = modalidades.get(bucket)
        if not data or not data.get("bruto") or bucket not in proposed or bucket not in current:
            continue
        volume = data["bruto"] / max(months, offer_math.MIN_MONTHS)
        diff = current[bucket] - proposed[bucket]
        if diff <= 0:
            continue
        saving = volume * diff / 100
        total += saving
        lines.append(f"{label}: {brl(volume)}/mês × ({pct(current[bucket])} − {pct(proposed[bucket])}) = {brl(saving)}")
    return total, lines


def anticipation_share(acq: dict) -> float:
    """Custo de antecipação em % das vendas no crédito (base para medir depois com o volume do mês)."""
    mods = acq.get("modalidades") or {}
    credit = sum((mods.get(b) or {}).get("bruto") or 0.0 for b in ("credito_vista", "credito_2a6", "credito_7a12"))
    return (acq.get("antecipacao") or 0.0) / credit * 100 if credit > 0 else 0.0


def _switch_finding(name: str, slug: str, acq: dict, ranked: list[offer_math.Comparison], days: int, how: str,
                    group: str) -> Finding:
    best = ranked[0]
    offer = best.offer
    online = offer.channel == "online"
    brand = _brand(name)
    same = normalize(offer.provider) == normalize(brand)
    rent = (acq.get("aluguel") or 0.0) > 0
    calc = list(best.lines)
    if offer.upfront:
        calc.append(f"Maquininha: {brl(offer.upfront)} uma vez, pagos com cerca de "
                    f"{max(1, ceil(offer.upfront / (best.saving / 30)))} dias de economia")
    calc.append(f"Fonte: {offer.source or 'tabela pública'}, conferida em {fmt_date(offer.verified_at)}"
                + (f" — {offer.url}" if offer.url else ""))
    calc.append(f"Hoje você recebe {offer_math.settlement_label(days)}: {how}")
    others = [c for c in ranked[1:] if c.saving >= 1][:2]
    if others:
        calc.append("Outras opções: " + "; ".join(f"{c.offer.label}: {brl(c.saving)}/mês" for c in others))
    if same:
        title = f"Mudar de plano na {offer.provider}" + (" (vendas online)" if online else "")
        actions = [f"Mudar para o plano “{offer.plan}” " + ("na conta" if online else "no app") + f" da {offer.provider}"
                   + (f" ({offer.url})" if offer.url else ""),
                   "Mandar o próximo extrato por aqui para medirmos a economia"]
    elif online:
        title = f"Trocar o gateway das vendas online ({brand}) pelo {offer.provider}"
        actions = [f"Criar a conta no {offer.provider}" + (f" em {offer.url}" if offer.url else "")
                   + " (se preferir, a equipe ajuda)",
                   "Trocar os links de pagamento e o checkout da loja aos poucos, mantendo os dois até migrar tudo",
                   "Mandar o primeiro extrato do novo gateway por aqui para medirmos a economia"]
    else:
        title = f"Trocar a maquininha {name} pela {offer.provider}"
        actions = [f"Pedir a maquininha da {offer.provider}" + (f" em {offer.url}" if offer.url else "")
                   + " (se preferir, a equipe ajuda)",
                   "Usar as duas até a nova chegar e então devolver a antiga" + (", cancelando o aluguel" if rent else ""),
                   "Mandar o primeiro extrato da maquininha nova por aqui para medirmos a economia"]
    return Finding(
        front="pagamentos", kind="troca_maquininha", key=f"pagamentos:troca:{slug}", title=title,
        description=((f"Pela tabela pública da {offer.provider} ({offer.plan})" if offer.public else
                      f"Pela proposta que a Automine obteve da {offer.provider} ({offer.plan})")
                     + f", as suas vendas{' online' if online else ''} custariam {brl(best.offer_cost)}/mês em vez de "
                     f"{brl(best.current_cost)}/mês. "
                     f"Recebimento: {offer.settlement}. "
                     + ("Você mesmo pode contratar, sem esperar negociação." if offer.public else
                        "A equipe passa o contato para você contratar.")),
        monthly=round(best.saving, 2), confidence="media", immediate=True, requires_human=False,
        calculation=calc, actions=actions,
        baseline={"taxas": {b: round(v, 4) for b, v in effective_rates(acq.get("modalidades") or {}).items()
                            if b in BUCKETS},
                  "adquirente": name, "custo_mensal": round(best.current_cost, 2),
                  "antecipacao_pct": round(anticipation_share(acq), 4),
                  "aluguel_mensal": round(offer_math.monthly_rent(acq), 2)},
        evidence={"exclusivo": group, "caminho": "troca", "oferta": offer.id,
                  "provedor": channel_name(offer.provider, offer.channel),  # nome da parte do extrato que mede a troca
                  "oferta_conferida_em": offer.verified_at.isoformat(), "prazo_cliente": days,
                  "alternativas": [{"oferta": c.offer.id, "economia": round(c.saving, 2)} for c in ranked[1:4]]},
    )


def _brand(name: str) -> str:
    """Nome para os títulos: "Mercado Pago (online)" vira "Mercado Pago" (o título já diz que é a venda online)."""
    return name.removesuffix(" (online)")


def _count(value: float) -> str:
    return f"{value:.0f}" if abs(value - round(value)) < 0.05 else f"{value:.1f}".replace(".", ",")


def _boleto_finding(name: str, slug: str, acq: dict, months: float, refs: Refs) -> Finding | None:
    """Tarifa por boleto pago acima da referência. O resumo em PDF não diz quantos boletos: fica de fora."""
    slot = (acq.get("modalidades") or {}).get("boleto") or {}
    paid, fees = slot.get("qtd") or 0, slot.get("taxa") or 0.0
    if paid <= 0 or fees <= 0:
        return None
    unit, target = fees / paid, refs("bancos.custo_boleto")
    count = paid / months
    saving = count * (unit - target)
    if unit - target < 0.30 or saving < 10:
        return None
    brand = _brand(name)
    where = "" if brand == "Gateway online" else f" ({brand})"
    return Finding(
        front="pagamentos", kind="boleto", key=f"pagamentos:boleto:{slug}", title=f"Pagar menos por boleto{where}",
        description=(f"Você paga {brl(unit)} por boleto recebido. Bancos digitais e gateways cobram a partir de "
                     f"{brl(target)}: dá para negociar a tarifa ou emitir por outro lugar, sem mudar nada para quem paga."),
        monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
        calculation=[f"Boletos pagos: {_count(count)}/mês ({brl(slot.get('bruto', 0.0) / months)}/mês){_period(acq)}",
                     f"Tarifa de hoje: {brl(fees)} ÷ {paid} boletos = {brl(unit)} por boleto",
                     f"Referência: {brl(target)} por boleto",
                     f"{_count(count)} boletos/mês × ({brl(unit)} − {brl(target)}) = {brl(saving)}/mês"],
        actions=[f"Equipe Automine negocia a tarifa do boleto{' com o ' + brand if where else ''} e cota bancos e "
                 "gateways mais baratos",
                 "Oferecer PIX junto com o boleto (QR Code no boleto ou no link): custa menos e o dinheiro cai na hora"],
        baseline={"custo_boleto": round(unit, 4), "adquirente": name, "boletos_mes": round(count, 2)},
    )


def _period(acq: dict) -> str:
    """Período das vendas nos extratos, para a memória de cálculo (vazio se os extratos não têm datas)."""
    period = acq.get("periodo")
    if not period:
        return ""
    return f" (vendas de {fmt_date(date.fromisoformat(period[0]))} a {fmt_date(date.fromisoformat(period[1]))})"


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    out: list[Finding] = []
    payments = profile.get("payments") or {}
    targets_by_channel = {"presencial": {b: refs.get("taxa_alvo", b) for b in BUCKETS},
                          "online": {b: refs.get("taxa_alvo_online", b) for b in BUCKETS}}
    margin = refs("pagamentos.margem_minima")
    offers = profile.get("offers") or []
    for name, acq in (payments.get("acquirers") or {}).items():
        online = acq.get("canal") == "online"
        targets = targets_by_channel["online" if online else "presencial"]
        months = offer_math.months_of(acq)
        mods = acq.get("modalidades") or {}
        eff = {b: r for b, r in effective_rates(mods).items() if b in BUCKETS}  # boleto: tarifa fixa, à parte
        contracted = (payments.get("contracted") or {}).get(name) or {}
        slug = name.lower().replace(" ", "_")[:30]
        group = f"maquininha:{slug}"
        negotiate = {"exclusivo": group, "caminho": "negociacao"}

        # 0) Trocar sozinho pela oferta pública mais barata para o volume do cliente, no mesmo canal: maquininha com
        #    maquininha, venda online com gateway online. Resumo que mistura os dois canais não entra.
        switch = None
        other_share = refs("pagamentos.outras_bandeiras") / 100
        pool = [o for o in offers if o.channel == ("online" if online else "presencial")]
        if pool and not acq.get("misto"):
            days, how = offer_math.settlement_days(acq, payments.get("prazo_recebimento"))
            ranked = offer_math.rank(acq, pool, other_share, days)
            if ranked and ranked[0].saving >= max(refs("pagamentos.troca_minima"), 0.03 * ranked[0].current_cost):
                switch = ranked[0]
                out.append(_switch_finding(name, slug, acq, ranked, days, how, group))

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
                             f"sobre {brl(mods[b]['bruto'])}" for b in over]
                + [f"Estorno do período{_period(acq)}: {brl(refund)}"],
                actions=[f"Abrir contestação na {name} com o extrato e o contrato (fazemos por você)"],
                baseline={"taxas": {b: round(eff[b], 4) for b in eff}},
            ))

        # 2) Renegociação/troca de adquirente contra as taxas-alvo
        base = {b: min(eff[b], contracted.get(b, eff[b])) for b in eff}
        reneg = {b: targets[b] for b in base if b in targets and base[b] - targets[b] >= margin}
        saving, lines = compare_rates(mods, months, base, reneg)
        negotiated = saving >= 1
        if negotiated:
            volume = sum(v.get("bruto", 0) for b, v in mods.items() if b in BUCKETS) / months
            if online:
                brand = _brand(name)
                title = "Reduzir as taxas das vendas online" + ("" if brand == "Gateway online" else f" ({brand})")
                description = (f"Você recebe {brl(volume)}/mês online (link de pagamento, loja virtual) e paga taxas acima "
                               "do que empresas do seu porte conseguem nos gateways. Negociamos com o seu e cotamos "
                               "outros.")
                actions = ["Equipe Automine negocia a taxa com o gateway atual e cota gateways concorrentes",
                           "Você aprova a melhor proposta por aqui; dá para usar os dois gateways durante a mudança"]
            else:
                title = f"Reduzir as taxas da maquininha ({name})"
                description = (f"Você movimenta {brl(volume)}/mês e paga taxas acima do que empresas do seu porte "
                               "conseguem. Negociamos com a sua adquirente e com as concorrentes.")
                actions = ["Equipe Automine negocia a taxa atual e cota adquirentes concorrentes",
                           "Você aprova a melhor proposta por aqui; a troca não precisa parar suas vendas"]
            out.append(Finding(
                front="pagamentos", kind="mdr", key=f"pagamentos:mdr:{slug}", title=title, description=description,
                monthly=round(saving, 2), confidence="media", immediate=True, requires_human=True,
                calculation=lines, baseline={"taxas": {b: round(v, 4) for b, v in base.items()}, "adquirente": name},
                evidence=dict(negotiate), actions=actions,
            ))

        # 3) Aluguel de maquininhas
        rent = offer_math.monthly_rent(acq)
        target_rent = refs("taxa_alvo.aluguel_pos")
        if rent - target_rent >= 1:
            out.append(Finding(
                front="pagamentos", kind="aluguel_pos", key=f"pagamentos:aluguel:{slug}",
                title=f"Eliminar o aluguel das maquininhas ({name})",
                description="Há adquirentes que isentam o aluguel ou vendem a máquina por um valor que se paga em poucos meses.",
                monthly=round(rent - target_rent, 2), confidence="alta", immediate=True, requires_human=True,
                calculation=[f"Aluguel atual: {brl(rent)}/mês", f"Referência: {brl(target_rent)}/mês"],
                actions=["Negociar isenção do aluguel ou trocar por máquina própria"],
                baseline={"aluguel_mensal": round(rent, 2), "adquirente": name}, evidence=dict(negotiate),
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
                calculation=calc, evidence=dict(negotiate),
                baseline={"antecipacao_mensal": round(antecip, 2), "adquirente": name,
                          "antecipacao_pct": round(anticipation_share(acq), 4)},
                actions=["Negociar a taxa de antecipação", "Desligar a antecipação automática quando o caixa permitir"],
            ))

        # 5) Incentivo ao PIX, sobre a taxa de cartão que sobra depois da troca ou da negociação: a redução da taxa já
        #    está naquelas economias e não pode ser contada de novo aqui
        card = {b: mods[b]["bruto"] / months for b in CARD_BUCKETS if (mods.get(b) or {}).get("bruto")}
        card_volume = sum(card.values())
        card_fees = sum((mods.get(b) or {}).get("taxa", 0.0) for b in CARD_BUCKETS) / months
        if card_volume > 0 and card_fees > 0:
            avg_rate = card_fees / card_volume * 100
            after: dict[str, float] = {}
            if switch is not None:
                offered = switch.offer.rates(switch.card_volume, other_share)
                after[f"da troca para a {switch.offer.provider}"] = sum(v * offered[b] for b, v in card.items()) / card_volume
            if negotiated:
                after[f"da negociação com a {name}"] = sum(v * reneg.get(b, base[b]) for b, v in card.items()) / card_volume
            path, rate = min(after.items(), key=lambda kv: kv[1], default=(None, avg_rate))
            if rate >= avg_rate:
                path, rate = None, avg_rate
            shift = refs("pagamentos.desvio_pix") / 100
            pix_saving = card_volume * shift * (rate - targets["pix"]) / 100
            if pix_saving >= 20:
                calc = [f"Cartões: {brl(card_volume)}/mês a {pct(avg_rate)} em média"]
                if path:
                    calc.append(f"Depois {path}: {pct(rate)} em média. A conta usa essa taxa, porque a redução já "
                                "está naquela economia")
                calc.append(f"Se {pct(shift * 100, 0)} migrar para PIX a {pct(targets['pix'])}: "
                            f"{brl(card_volume * shift)}/mês × ({pct(rate)} − {pct(targets['pix'])}) = {brl(pix_saving)}/mês")
                if online:
                    title, description = ("Levar parte das vendas online para o PIX",
                                          "PIX em destaque no link de pagamento e no checkout, com um pequeno desconto, "
                                          "troca taxa de cartão por taxa de PIX.")
                    actions = ["Deixar o PIX como primeira opção no link de pagamento e no checkout",
                               "Oferecer pequeno desconto à vista no PIX"]
                else:
                    title, description = ("Levar parte das vendas no cartão para o PIX",
                                          "Um pequeno incentivo no PIX (ou PIX na própria maquininha) troca taxa de cartão "
                                          "por taxa quase zero.")
                    actions = ["Exibir QR Code PIX no caixa", "Oferecer pequeno desconto à vista no PIX"]
                out.append(Finding(
                    front="pagamentos", kind="pix", key=f"pagamentos:pix:{slug}", title=title, description=description,
                    monthly=round(pix_saving, 2), confidence="baixa", immediate=True, calculation=calc, actions=actions,
                ))

        # 6) Tarifa por boleto pago
        boleto = _boleto_finding(name, slug, acq, months, refs)
        if boleto is not None:
            out.append(boleto)
    return [f for f in out if f.relevant]
