"""Ofertas públicas de maquininhas e de gateways online: quanto o cliente pagaria em cada uma, com o volume real dele.

As taxas vêm da tabela pública de cada adquirente (catálogo em ``data/ofertas.json``, guardado no banco) ou de propostas
que a equipe registra com ``/oferta nova``. A comparação é justa porque:

- a faixa de preço da oferta sai do volume mensal em cartão do próprio cliente;
- Elo, Amex e Hipercard costumam custar mais: entram com a parcela de ``pagamentos.outras_bandeiras``;
- só concorrem ofertas que pagam pelo menos tão rápido quanto o cliente recebe hoje (quem recebe em 1 dia não é
  empurrado para um plano de 30 dias só porque a taxa é menor);
- o custo de hoje soma taxas, antecipação e aluguel; vale-refeição fica de fora e continua na solução atual;
- cada oferta tem um canal (``canal``: presencial ou online): a venda pela maquininha só é comparada com maquininhas e
  a venda por link de pagamento ou loja virtual só com gateways online. Oferta online pode não ter débito: quem vende
  no débito pela internet fica sem comparação (a conta seria incompleta).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date

from ..util import brl, pct

CARD_BUCKETS = ("debito", "credito_vista", "credito_2a6", "credito_7a12")
CHANNELS = ("presencial", "online")
REQUIRED = {"presencial": CARD_BUCKETS, "online": CARD_BUCKETS[1:]}  # gateway online: débito é raro e opcional
COMPARED = CARD_BUCKETS + ("pix",)
LABELS = {"debito": "Débito", "credito_vista": "Crédito à vista", "credito_2a6": "Crédito 2 a 6x",
          "credito_7a12": "Crédito 7 a 12x", "pix": "PIX", "voucher": "Vale-refeição"}
INSTALLMENT_GAP = 1.5  # p.p. entre parcelado e à vista que indica antecipação embutida na taxa
MIN_MONTHS = 0.5  # extrato de poucos dias: a média mensal não extrapola mais que o dobro (conservador)


def settlement_label(days: int) -> str:
    if days <= 0:
        return "na hora"
    if days == 1:
        return "em 1 dia útil"
    if days < 30:
        return f"em {days} dias"
    return "crédito em 30 dias e parcelas mês a mês"


def bucket_rates(taxas: dict | None) -> dict[str, float]:
    """Taxas por modalidade. ``parcelado`` (2x a 12x) vira a média de 2 a 6x e de 7 a 12x."""
    taxas = taxas or {}
    out = {k: float(v) for k, v in taxas.items() if k in COMPARED and v is not None}
    parcelado = taxas.get("parcelado")
    if parcelado:
        if len(parcelado) != 11:
            raise ValueError("'parcelado' precisa das 11 taxas de 2x a 12x")
        out.setdefault("credito_2a6", round(sum(parcelado[:5]) / 5, 4))
        out.setdefault("credito_7a12", round(sum(parcelado[5:]) / 6, 4))
    return out


def _thousands(value: float) -> str:
    return f"R$ {value / 1000:g} mil" if value >= 1000 and value % 1000 == 0 else brl(value)


@dataclass
class OfferSpec:
    id: str
    provider: str
    plan: str
    settlement_days: int
    tiers: list[dict]
    verified_at: date
    settlement: str = ""
    upfront: float | None = None
    monthly_fee: float = 0.0
    voucher: bool = False
    url: str | None = None
    source: str = ""
    notes: str = ""
    public: bool = True  # tabela pública do site; False = proposta obtida pela equipe
    channel: str = "presencial"  # presencial (maquininha) | online (link de pagamento, loja virtual)

    @classmethod
    def from_dict(cls, d: dict) -> "OfferSpec":
        tiers = list(d.get("faixas") or [])
        if not tiers:
            raise ValueError(f"oferta {d.get('id')}: sem faixas de taxas")
        limits = [t.get("ate") for t in tiers]
        if any(x is None for x in limits[:-1]) or limits[-1] is not None:
            raise ValueError(f"oferta {d.get('id')}: só a última faixa pode ser 'acima de' (ate = null)")
        if limits[:-1] != sorted(limits[:-1]):
            raise ValueError(f"oferta {d.get('id')}: faixas fora de ordem")
        channel = str(d.get("canal") or "presencial")
        if channel not in CHANNELS:
            raise ValueError(f"oferta {d.get('id')}: canal deve ser presencial ou online")
        for t in tiers:
            missing = [b for b in REQUIRED[channel] if b not in bucket_rates(t.get("taxas"))]
            if missing:
                raise ValueError(f"oferta {d.get('id')}: faltam taxas de {', '.join(missing)}")
        days = int(d.get("prazo_dias", 1))
        return cls(
            id=str(d["id"]), provider=str(d["provedor"]), plan=str(d.get("plano") or ""), settlement_days=days,
            tiers=tiers, verified_at=date.fromisoformat(str(d["verificado_em"])),
            settlement=str(d.get("recebimento") or settlement_label(days)),
            upfront=float(d["custo_inicial"]) if d.get("custo_inicial") else None,
            monthly_fee=float(d.get("mensalidade") or 0.0), voucher=bool(d.get("aceita_voucher")),
            url=d.get("url") or None, source=str(d.get("fonte") or ""), notes=str(d.get("observacao") or ""),
            public=bool(d.get("publica", True)), channel=channel,
        )

    @property
    def label(self) -> str:
        return f"{self.provider} ({self.plan})" if self.plan else self.provider

    def tier(self, card_volume: float) -> dict:
        for t in self.tiers:
            if t.get("ate") is None or card_volume <= float(t["ate"]):
                return t
        return self.tiers[-1]

    def tier_name(self, i: int) -> str:
        if len(self.tiers) == 1:
            return "faixa única"
        tier = self.tiers[i]
        if i == 0:
            return f"até {_thousands(float(tier['ate']))}/mês"
        low = _thousands(float(self.tiers[i - 1]["ate"]))
        return f"acima de {low}/mês" if tier.get("ate") is None else f"de {low} a {_thousands(float(tier['ate']))}/mês"

    def tier_label(self, card_volume: float) -> str:
        return self.tier_name(self.tiers.index(self.tier(card_volume)))

    def rates(self, card_volume: float, other_share: float = 0.0) -> dict[str, float]:
        tier = self.tier(card_volume)
        base = bucket_rates(tier.get("taxas"))
        other = bucket_rates(tier.get("outras_bandeiras"))
        return {b: (r * (1 - other_share) + other[b] * other_share) if b in CARD_BUCKETS and b in other else r
                for b, r in base.items()}


@dataclass
class Comparison:
    offer: OfferSpec
    card_volume: float
    current_cost: float
    offer_cost: float
    lines: list[str] = field(default_factory=list)

    @property
    def saving(self) -> float:
        return self.current_cost - self.offer_cost


def months_of(acq: dict) -> float:
    """Meses de vendas nos extratos; mês pela metade conta pela fração coberta (``engine.build_profile``)."""
    return max(MIN_MONTHS, float(acq.get("months") or 1))


def monthly_rent(acq: dict) -> float:
    """Aluguel por mês. É cobrado uma vez por mês: não cresce nem encolhe com os dias que o extrato cobre."""
    if acq.get("aluguel_mensal") is not None:
        return float(acq["aluguel_mensal"])
    return (acq.get("aluguel") or 0.0) / max(1, round(months_of(acq)))


def monthly_profile(acq: dict) -> tuple[dict[str, float], dict[str, float], float, float]:
    """Volume e taxa por modalidade, antecipação e aluguel — tudo por mês."""
    months = months_of(acq)
    mods = acq.get("modalidades") or {}
    volume = {b: (v.get("bruto") or 0.0) / months for b, v in mods.items() if (v.get("bruto") or 0.0) > 0}
    fees = {b: (mods[b].get("taxa") or 0.0) / months for b in volume}
    return volume, fees, (acq.get("antecipacao") or 0.0) / months, monthly_rent(acq)


def settlement_days(acq: dict, override: int | None = None) -> tuple[int, str]:
    """Em quantos dias o cliente recebe hoje (0, 1 ou 30) e como isso foi deduzido."""
    if override is not None:
        return int(override), "informado pela equipe"
    if (acq.get("antecipacao") or 0.0) > 0:
        return 1, "o extrato tem antecipação"
    mods = acq.get("modalidades") or {}
    eff = {b: v["taxa"] / v["bruto"] * 100 for b, v in mods.items() if v.get("bruto")}
    installments = [eff[b] for b in ("credito_2a6", "credito_7a12") if b in eff]
    if installments and "credito_vista" in eff:
        if min(installments) - eff["credito_vista"] >= INSTALLMENT_GAP:
            return 1, "a taxa do parcelado já inclui antecipação"
        return 30, "as parcelas caem mês a mês (taxa do parcelado próxima da do crédito à vista)"
    return 1, "o extrato não mostra o prazo; comparamos só com ofertas que pagam em até 1 dia"


def compare(acq: dict, offer: OfferSpec, other_share: float = 0.0) -> Comparison | None:
    """Custo mensal de hoje x custo com a oferta. None se a oferta não cobre alguma modalidade usada."""
    volume, fees, antecip, rent = monthly_profile(acq)
    card_volume = sum(v for b, v in volume.items() if b in CARD_BUCKETS)
    if card_volume <= 0:
        return None
    rates = offer.rates(card_volume, other_share)
    compared = {b: v for b, v in volume.items() if b in CARD_BUCKETS or (b == "pix" and b in rates)}
    if any(b not in rates for b in compared):
        return None
    current = sum(fees[b] for b in compared) + antecip + rent
    cost = sum(compared[b] * rates[b] / 100 for b in compared) + offer.monthly_fee
    lines = [f"Faixa da oferta: {offer.tier_label(card_volume)} (você vende {brl(card_volume)}/mês em cartão)"]
    for b in COMPARED:
        if b in compared:
            now = fees[b] / compared[b] * 100
            lines.append(f"{LABELS[b]}: {brl(compared[b])}/mês × ({pct(now)} → {pct(rates[b])}) = "
                         f"{brl(compared[b] * (now - rates[b]) / 100)}")
    if antecip >= 0.01:
        lines.append(f"Antecipação paga hoje: {brl(antecip)}/mês"
                     + (" (na oferta, o recebimento rápido já está na taxa)" if offer.settlement_days <= 1 else ""))
    if rent >= 0.01:
        lines.append(f"Aluguel de maquininha hoje: {brl(rent)}/mês" + ("" if offer.monthly_fee else " (a oferta não cobra)"))
    if offer.monthly_fee:
        lines.append(f"Mensalidade da oferta: {brl(offer.monthly_fee)}/mês")
    if other_share and offer.tier(card_volume).get("outras_bandeiras"):
        lines.append(f"Taxas de Visa e Mastercard; Elo, Amex e Hipercard (mais caras) contadas como {pct(other_share * 100, 0)} "
                     "das vendas")
    if "pix" in volume and "pix" not in compared:
        lines.append("PIX fica fora da conta: a oferta não informa taxa de PIX")
    if volume.get("voucher") and not offer.voucher:
        lines.append(f"Vale-refeição ({brl(volume['voucher'])}/mês) fica fora da conta e continua na solução atual")
    if volume.get("boleto"):
        lines.append(f"Boletos ({brl(volume['boleto'])}/mês) ficam fora da conta e continuam na solução atual")
    lines.append(f"Custo total: {brl(current)}/mês hoje → {brl(cost)}/mês = {brl(current - cost)}/mês")
    return Comparison(offer, card_volume, current, cost, lines)


def rank(acq: dict, offers: list[OfferSpec], other_share: float, client_days: int) -> list[Comparison]:
    """Ofertas que pagam pelo menos tão rápido quanto hoje, da maior para a menor economia."""
    out = [c for c in (compare(acq, o, other_share) for o in offers if o.settlement_days <= client_days) if c is not None]
    out.sort(key=lambda c: (-round(c.saving, 2), c.offer.settlement_days, c.offer.id))
    return out
