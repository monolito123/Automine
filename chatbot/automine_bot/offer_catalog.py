"""Catálogo de ofertas de maquininhas no banco: carga do arquivo do pacote, validade e ofertas da equipe.

- ``data/ofertas.json`` traz as tabelas públicas conferidas pelos desenvolvedores. Na partida, ofertas novas entram no
  banco e as existentes são atualizadas quando o arquivo traz uma conferência mais nova.
- A equipe liga/desliga ofertas, confirma que a tabela continua valendo (``/oferta <id> ok``) e registra propostas
  próprias (``/oferta nova``).
- Oferta sem conferência há mais de ``pagamentos.validade_ofertas`` dias não é mostrada a clientes: preço desatualizado
  vira promessa errada.
"""
from __future__ import annotations

import json
from datetime import date
from pathlib import Path

from sqlalchemy import select

from .analysis.offers import OfferSpec, settlement_label
from .models import Offer
from .references import Refs

PACKAGED = Path(__file__).resolve().parent / "data" / "ofertas.json"


def packaged_offers(path: Path = PACKAGED) -> list[dict]:
    return list(json.loads(path.read_text(encoding="utf-8")).get("ofertas") or [])


def sync_offers(session, path: Path = PACKAGED) -> dict[str, int]:
    added = updated = 0
    for raw in packaged_offers(path):
        spec = OfferSpec.from_dict(raw)  # valida antes de gravar
        row = session.get(Offer, spec.id)
        if row is None:
            session.add(Offer(id=spec.id, provider=spec.provider, plan=spec.plan, settlement_days=spec.settlement_days,
                              spec=raw, verified_at=spec.verified_at, active=bool(raw.get("ativa", True)), source="pacote"))
            added += 1
        elif row.source == "pacote" and spec.verified_at > row.verified_at:
            row.provider, row.plan, row.settlement_days = spec.provider, spec.plan, spec.settlement_days
            row.spec, row.verified_at, row.updated_by = raw, spec.verified_at, "pacote"
            updated += 1
    session.flush()
    return {"novas": added, "atualizadas": updated}


def to_spec(row: Offer) -> OfferSpec:
    return OfferSpec.from_dict({**(row.spec or {}), "id": row.id, "verificado_em": row.verified_at.isoformat()})


def max_age_days(session) -> int:
    return int(Refs(session)("pagamentos.validade_ofertas"))


def is_stale(row: Offer, today: date, max_age: int) -> bool:
    return (today - row.verified_at).days > max_age


def offers_for_analysis(session, today: date) -> list[OfferSpec]:
    """Ofertas ativas e conferidas dentro da validade — as únicas que chegam aos clientes."""
    max_age = max_age_days(session)
    rows = session.scalars(select(Offer).where(Offer.active.is_(True)).order_by(Offer.id))
    return [to_spec(r) for r in rows if not is_stale(r, today, max_age)]


def stale_offers(session, today: date) -> list[Offer]:
    max_age = max_age_days(session)
    rows = session.scalars(select(Offer).where(Offer.active.is_(True)).order_by(Offer.id))
    return [r for r in rows if is_stale(r, today, max_age)]


def team_offer(session, offer_id: str, provider_and_plan: str, days: int, rates: dict[str, float],
               monthly_fee: float, today: date, actor: str, channel: str = "presencial") -> Offer:
    """Proposta da equipe (faixa única) que passa a valer para todos os clientes do canal na comparação."""
    provider, _, plan = provider_and_plan.partition(",")
    raw = {"id": offer_id, "provedor": provider.strip(), "plano": plan.strip() or "proposta negociada", "canal": channel,
           "recebimento": settlement_label(days), "prazo_dias": days, "mensalidade": monthly_fee,
           "aceita_voucher": "voucher" in rates, "fonte": "proposta registrada pela equipe Automine", "publica": False,
           "verificado_em": today.isoformat(), "faixas": [{"ate": None, "taxas": rates}]}
    spec = OfferSpec.from_dict(raw)
    row = session.get(Offer, offer_id)
    if row is not None and row.source == "pacote":
        raise ValueError(f"{offer_id} é uma oferta do pacote; escolha outro identificador")
    if row is None:
        row = Offer(id=offer_id, source="equipe")
        session.add(row)
    row.provider, row.plan, row.settlement_days = spec.provider, spec.plan, spec.settlement_days
    row.spec, row.verified_at, row.active, row.updated_by = raw, today, True, actor
    session.flush()
    return row
