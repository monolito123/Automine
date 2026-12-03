"""Junta os dados extraídos dos documentos num perfil do cliente e roda todas as análises."""
from __future__ import annotations

import calendar
from collections import defaultdict
from datetime import date

from sqlalchemy import select

from .. import price_index
from ..models import Client, Document, Opportunity, OpportunityStatus, next_code
from ..offer_catalog import offers_for_analysis
from ..references import Refs
from ..timeutil import local_today
from . import banking, benchmark, payments, suppliers, tax, utilities
from .findings import Finding

ANALYZERS = (tax.analyze, payments.analyze, suppliers.analyze, benchmark.analyze, utilities.analyze, banking.analyze)


def _merge_modalities(target: dict, source: dict) -> None:
    for bucket, values in (source or {}).items():
        slot = target.setdefault(bucket, {"bruto": 0.0, "taxa": 0.0, "qtd": 0})
        for k in ("bruto", "taxa", "qtd"):
            slot[k] += values.get(k) or 0


def build_profile(session, client: Client, today: date | None = None) -> dict:
    docs = session.scalars(
        select(Document).where(Document.client_id == client.id, Document.status == "processado").order_by(Document.id)
    ).all()
    profile: dict = {
        "today": today or local_today(),
        "regime": client.regime,
        "cnae": client.cnae_codigo,
        "uf": client.uf,
        "opened": client.data_abertura,
        "tax": {"pgdas": {}, "payments": [], "payroll": {}, "revenue": {}},
        "sales_items": [], "purchase_items": [], "purchase_freight": {"frete": 0.0, "total": 0.0, "months": 0},
        "payments": {"acquirers": {}, "contracted": {}},
        "energy": [], "water": [], "telecom": [], "bank": {}, "stock": {},
    }
    seen_periods: set[tuple] = set()
    bills: dict[str, dict[str, dict]] = defaultdict(dict)
    purchase_months: set[str] = set()
    for doc in docs:
        x = doc.extracted or {}
        kind = doc.kind
        if kind == "pgdas" and x.get("competencia"):
            profile["tax"]["pgdas"][x["competencia"]] = x
            if x.get("rpa"):
                profile["tax"]["revenue"][x["competencia"]] = x["rpa"]
        elif kind in ("das", "darf"):
            profile["tax"]["payments"].append({**x, "tipo": kind, "doc_id": doc.id})
        elif kind == "folha" and x.get("competencia"):
            profile["tax"]["payroll"][x["competencia"]] = x
        elif kind == "faturamento" and x.get("competencia") and x.get("receita"):
            profile["tax"]["revenue"].setdefault(x["competencia"], x["receita"])
        elif kind == "nfe":
            items = [{**i, "data": x.get("data"), "competencia": (x.get("data") or "")[:7],
                      "fornecedor": (x.get("emitente") or {}).get("nome"),
                      "fornecedor_cnpj": (x.get("emitente") or {}).get("cnpj")} for i in x.get("itens") or []]
            if x.get("tipo") == "saida":
                profile["sales_items"] += items
            else:
                profile["purchase_items"] += items
                profile["purchase_freight"]["frete"] += x.get("frete") or 0.0
                profile["purchase_freight"]["total"] += x.get("valor_total") or 0.0
                if x.get("data"):
                    purchase_months.add(x["data"][:7])
        elif kind == "extrato_maquininha":
            name = x.get("adquirente") or "Maquininha"
            period = (name, x.get("periodo_inicio"), x.get("periodo_fim"))
            if period in seen_periods and period[1]:
                continue
            seen_periods.add(period)
            acq = profile["payments"]["acquirers"].setdefault(
                name, {"months": 0, "modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0, "antecipacao_taxa_am": None})
            acq["months"] += x.get("months") or 1
            _merge_modalities(acq["modalidades"], x.get("modalidades"))
            acq["antecipacao"] += x.get("antecipacao") or 0.0
            acq["aluguel"] += x.get("aluguel") or 0.0
            acq["antecipacao_taxa_am"] = x.get("antecipacao_taxa_am") or acq["antecipacao_taxa_am"]
        elif kind == "taxas_contratadas" and x.get("taxas"):
            profile["payments"]["contracted"].setdefault(x.get("adquirente") or "Maquininha", {}).update(x["taxas"])
        elif kind in ("conta_energia", "conta_agua", "conta_telecom"):
            bills[kind][x.get("competencia") or f"doc{doc.id}"] = x
        elif kind == "extrato_bancario":
            bank = profile["bank"].setdefault(x.get("banco") or "Banco", {"months": 0, "tarifas": 0.0, "juros": 0.0, "itens": {}})
            bank["months"] += x.get("months") or 1
            bank["tarifas"] += x.get("tarifas") or 0.0
            bank["juros"] += x.get("juros") or 0.0
            for desc, value in (x.get("itens") or {}).items():
                bank["itens"][desc] = bank["itens"].get(desc, 0.0) + value
        elif kind == "estoque":
            profile["stock"] = x
    profile["energy"] = list(bills["conta_energia"].values())
    profile["water"] = list(bills["conta_agua"].values())
    profile["telecom"] = list(bills["conta_telecom"].values())
    profile["purchase_freight"]["months"] = len(purchase_months)
    # taxas contratadas informadas pela equipe (/taxas) têm prioridade
    for name, rates in (client.profile.get("taxas_contratadas") or {}).items():
        profile["payments"]["contracted"].setdefault(name, {}).update(rates)
    profile["payments"]["prazo_recebimento"] = (client.profile or {}).get("prazo_recebimento")
    profile["offers"] = offers_for_analysis(session, profile["today"]) if profile["payments"]["acquirers"] else []
    profile["peer_prices"] = price_index.peer_prices(session, client, profile["purchase_items"], profile["today"])
    return profile


COVERAGE_SLACK = 5  # dias de folga no começo e no fim do mês (loja fechada no feriado, primeira venda no dia 3...)


def _complete(comp: str, days: list[int] | None) -> bool:
    """O mês inteiro está no extrato: movimento até o dia 6 e a partir de 5 dias antes do fim."""
    if not days:
        return False
    last = calendar.monthrange(int(comp[:4]), int(comp[5:7]))[1]
    return days[0] <= 1 + COVERAGE_SLACK and days[1] >= last - COVERAGE_SLACK


def _without_overlap(parts: list[dict]) -> list[dict]:
    """Extratos do mesmo mês que se sobrepõem (o período mandado de novo, completo ou corrigido) contam uma vez só:
    fica o que cobre mais dias e, no empate, o mais recente. Partes sem sobreposição (1ª e 2ª quinzena) se somam."""
    taken: list[dict] = []
    for part in sorted(parts, key=lambda p: (-(p["dias"][1] - p["dias"][0]), -p["ordem"])):
        if all(part["dias"][1] < t["dias"][0] or part["dias"][0] > t["dias"][1] for t in taken):
            taken.append(part)
    return taken


def build_months(session, client: Client) -> dict[str, dict]:
    """Documentos processados do cliente, competência por competência, para medir a economia realizada.

    Extrato que não cobre o mês inteiro fica marcado ``completo: False`` (a medição não usa mês pela metade).
    """
    docs = session.scalars(
        select(Document).where(Document.client_id == client.id, Document.status == "processado").order_by(Document.id)
    ).all()
    months: dict[str, dict] = defaultdict(lambda: {"acquirers": {}, "purchases": [], "bank": {}})
    parts: dict[tuple[str, str, str], list[dict]] = defaultdict(list)  # (competência, grupo, nome) -> pedaços do mês
    for doc in docs:
        x = doc.extracted or {}
        if doc.kind == "extrato_maquininha":
            per = x.get("por_mes")
            start, end = x.get("periodo_inicio") or "", x.get("periodo_fim") or ""
            if per is None and start and start[:7] == end[:7]:  # leitura anterior à quebra por mês
                per = {start[:7]: {**x, "dias": [int(start[8:10]), int(end[8:10])]}}
            for comp, data in (per or {}).items():
                parts[(comp, "acquirers", x.get("adquirente") or "Maquininha")].append(
                    {"dias": data.get("dias") or [1, 31], "ordem": doc.id, "dados": data})
        elif doc.kind == "nfe" and x.get("tipo") != "saida" and x.get("data"):
            months[x["data"][:7]]["purchases"] += [{**i, "data": x["data"]} for i in x.get("itens") or []]
        elif doc.kind == "extrato_bancario":
            for comp, data in (x.get("por_mes") or {}).items():
                parts[(comp, "bank", x.get("banco") or "Banco")].append(
                    {"dias": data.get("dias") or [1, 31], "ordem": doc.id, "dados": data})
    for (comp, group, name), pieces in parts.items():
        kept = _without_overlap(pieces)
        days = [min(p["dias"][0] for p in kept), max(p["dias"][1] for p in kept)]
        if group == "acquirers":
            slot = {"modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0}
            for p in kept:
                _merge_modalities(slot["modalidades"], p["dados"].get("modalidades"))
                slot["antecipacao"] += p["dados"].get("antecipacao") or 0.0
                slot["aluguel"] += p["dados"].get("aluguel") or 0.0
        else:
            slot = {"tarifas": sum(p["dados"].get("tarifas") or 0.0 for p in kept),
                    "juros": sum(p["dados"].get("juros") or 0.0 for p in kept)}
        # pedaços sem sobreposição só fecham o mês se não deixarem buraco grande entre eles
        gaps = sorted(p["dias"] for p in kept)
        holes = any(b[0] - a[1] > 1 + COVERAGE_SLACK for a, b in zip(gaps, gaps[1:]))
        slot.update(dias=days, completo=_complete(comp, days) and not holes)
        months[comp][group][name] = slot
    return dict(months)


def find_opportunities(profile: dict, refs: Refs) -> list[Finding]:
    findings: list[Finding] = []
    for analyzer in ANALYZERS:
        findings += analyzer(profile, refs)
    return findings


def _significant(old: float, new: float) -> bool:
    return abs(old - new) > max(10.0, abs(old) * 0.1)


def run_analysis(session, client: Client, today: date | None = None) -> list[tuple[Opportunity, str]]:
    """Atualiza as oportunidades do cliente. Devolve [(oportunidade, 'nova'|'atualizada')]."""
    refs = Refs(session)
    profile = build_profile(session, client, today)
    price_index.store_points(session, client, profile["purchase_items"])  # entra na comparação dos outros clientes
    findings = find_opportunities(profile, refs)
    existing = {o.dedupe_key: o for o in session.scalars(select(Opportunity).where(Opportunity.client_id == client.id))}
    changes: list[tuple[Opportunity, str]] = []
    for f in findings:
        opp = existing.get(f.key)
        fields = dict(front=f.front, kind=f.kind, title=f.title, description=f.description, calculation=f.calculation,
                      monthly_saving=f.monthly, one_off_saving=f.one_off, confidence=f.confidence,
                      immediate=f.immediate, requires_human=f.requires_human, baseline=f.baseline,
                      evidence={**f.evidence, "actions": f.actions})
        if opp is None:
            opp = Opportunity(code=next_code(session, "opportunity", "OP-"), client_id=client.id, dedupe_key=f.key,
                              status=OpportunityStatus.ESTIMATED, **fields)
            session.add(opp)
            changes.append((opp, "nova"))
        elif opp.status in (OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION):
            changed = _significant(opp.monthly_saving, f.monthly) or _significant(opp.one_off_saving, f.one_off)
            for k, v in fields.items():
                setattr(opp, k, v)
            if changed:
                changes.append((opp, "atualizada"))
    session.flush()
    return changes
