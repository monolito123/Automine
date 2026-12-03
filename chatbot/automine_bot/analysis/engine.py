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
from ..timeutil import local_today, to_local
from . import banking, benchmark, payments, suppliers, tax, utilities
from .findings import Finding

ANALYZERS = (tax.analyze, payments.analyze, suppliers.analyze, benchmark.analyze, utilities.analyze, banking.analyze)


def _merge_modalities(target: dict, source: dict) -> None:
    for bucket, values in (source or {}).items():
        slot = target.setdefault(bucket, {"bruto": 0.0, "taxa": 0.0, "qtd": 0})
        for k in ("bruto", "taxa", "qtd"):
            slot[k] += values.get(k) or 0


def statement_parts(x: dict) -> list[dict]:
    """Partes de um extrato de maquininha ou gateway: vendas presenciais e online contam como adquirentes separadas
    (``tables.parse_acquirer_statement``). Extrato lido antes da separação por canal tem uma parte só."""
    online = x.get("online")
    if not online:
        return [x]
    return [{k: v for k, v in x.items() if k != "online"}, online]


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
    bills: dict[str, dict[str, dict]] = defaultdict(dict)
    purchase_months: set[str] = set()
    dated: dict[tuple[str, str], list[dict]] = defaultdict(list)  # (maquininha, competência) -> pedaços do mês
    undated: dict[str, list[dict]] = defaultdict(list)  # extratos sem datas (PDF resumido, leitura por IA)
    anticipation_rate: dict[str, float] = {}  # taxa de antecipação contratada (% a.m.)
    channels: dict[str, dict] = {}  # maquininha -> {"canal": presencial|online, "misto": bool}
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
            for part in statement_parts(x):
                name = part.get("adquirente") or "Maquininha"
                seen = channels.setdefault(name, {"canal": part.get("canal") or "presencial", "misto": False})
                seen["misto"] = seen["misto"] or bool(part.get("misto"))
                per = _per_month(part, _received(doc))
                if per:
                    for comp, data in per.items():
                        dated[(name, comp)].append(_part(doc, data))
                else:
                    undated[name].append(part)
        elif kind == "taxas_contratadas" and (x.get("taxas") or x.get("antecipacao_am")):
            name = x.get("adquirente") or "Maquininha"
            profile["payments"]["contracted"].setdefault(name, {}).update(x.get("taxas") or {})
            if x.get("antecipacao_am"):
                anticipation_rate[name] = x["antecipacao_am"]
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
    anticipation_rate.update((client.profile or {}).get("antecipacao_contratada") or {})
    profile["payments"]["acquirers"] = _acquirers(dated, undated, anticipation_rate)
    for name, acq in profile["payments"]["acquirers"].items():
        acq.update(channels.get(name) or {"canal": "presencial", "misto": False})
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


def _month_length(comp: str) -> int:
    return calendar.monthrange(int(comp[:4]), int(comp[5:7]))[1]


def _received(doc: Document) -> date | None:
    return to_local(doc.created_at).date() if doc.created_at else None


def _per_month(x: dict, received: date | None = None) -> dict | None:
    """Fatias por competência de um extrato; None se ele não tem datas (PDF resumido, leitura por IA).

    Cada fatia traz ``dias`` (do primeiro ao último dia com venda) e ``janela`` (os dias que o arquivo cobre). Os meses
    do meio de um extrato de vários meses estão inteiros nele. No primeiro mês, o período exportado começa na primeira
    venda (ex.: "últimos 90 dias"). No último, vai até o fim do mês se o arquivo chegou depois que o mês acabou: faltar
    venda no fim de um mês passado é loja sem movimento, não extrato cortado. Pelo mesmo motivo, um mês passado mandado
    sozinho conta inteiro.
    """
    per = x.get("por_mes")
    start, end = x.get("periodo_inicio") or "", x.get("periodo_fim") or ""
    if per is None and start and start[:7] == end[:7]:  # leitura anterior à quebra por mês
        per = {start[:7]: {**x, "dias": [int(start[8:10]), int(end[8:10])]}}
    if not per:
        return None
    comps = sorted(per)
    out: dict[str, dict] = {}
    for i, comp in enumerate(comps):
        days = list(per[comp].get("dias") or [1, _month_length(comp)])
        last = _month_length(comp)
        past = received is not None and received > date(int(comp[:4]), int(comp[5:7]), last)
        alone = len(comps) == 1
        window = [1 if i > 0 or (alone and past) else days[0], last if i < len(comps) - 1 or past else days[1]]
        out[comp] = {**per[comp], "dias": days, "janela": window, "meio": 0 < i < len(comps) - 1}
    return out


def _part(doc: Document, data: dict) -> dict:
    return {"dias": data["dias"], "janela": data.get("janela") or data["dias"], "meio": bool(data.get("meio")),
            "ordem": doc.id, "dados": data}


def _covered_days(spans: list[list[int]]) -> int:
    total, current = 0, None
    for a, b in sorted(spans):
        if current is not None and a <= current[1] + 1:
            current[1] = max(current[1], b)
            continue
        if current is not None:
            total += current[1] - current[0] + 1
        current = [a, b]
    return total + (current[1] - current[0] + 1 if current is not None else 0)


def _combine(comp: str, group: str, pieces: list[dict]) -> dict:
    """Junta os pedaços de um mês sem contar sobreposição e diz se cobrem o mês inteiro (e que fração dele)."""
    kept = _without_overlap(pieces)
    if group == "acquirers":
        slot = {"modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0}
        for p in kept:
            _merge_modalities(slot["modalidades"], p["dados"].get("modalidades"))
            slot["antecipacao"] += p["dados"].get("antecipacao") or 0.0
            slot["aluguel"] += p["dados"].get("aluguel") or 0.0
    else:
        slot = {"tarifas": sum(p["dados"].get("tarifas") or 0.0 for p in kept),
                "juros": sum(p["dados"].get("juros") or 0.0 for p in kept)}
    spans = sorted(p["dias"] for p in kept)
    days = [spans[0][0], max(s[1] for s in spans)]
    # pedaços sem sobreposição só fecham o mês se não deixarem buraco grande entre eles
    holes = any(b[0] - a[1] > 1 + COVERAGE_SLACK for a, b in zip(spans, spans[1:]))
    # "completo" (para medir) exige vendas do começo ao fim do mês, ou o mês no meio de um extrato de vários meses;
    # "cobertura" (para as médias do diagnóstico) usa a janela do arquivo
    complete = (_complete(comp, days) and not holes) or any(p.get("meio") for p in kept)
    window = _covered_days([p.get("janela") or p["dias"] for p in kept]) / _month_length(comp)
    slot.update(dias=days, completo=complete, cobertura=1.0 if complete else round(min(1.0, window), 4))
    return slot


def _acquirers(dated: dict[tuple[str, str], list[dict]], undated: dict[str, list[dict]],
               anticipation_rate: dict[str, float]) -> dict[str, dict]:
    """Retrato de cada maquininha para o diagnóstico: totais sem contar duas vezes o mesmo período.

    ``months`` é quanto de vendas os extratos cobrem: mês inteiro vale 1, mês pela metade vale a fração coberta. As
    médias mensais de vendas, taxas e antecipação dividem por ele. O aluguel, cobrado uma vez por mês, tem a média
    própria (``aluguel_mensal``). Um resumo sem datas da mesma maquininha é deixado de lado: não dá para saber se
    repete o período de um extrato com datas.
    """
    out: dict[str, dict] = {}

    def new(name: str) -> dict:
        return out.setdefault(name, {"months": 0.0, "modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0,
                                     "aluguel_mensal": None, "antecipacao_taxa_am": anticipation_rate.get(name),
                                     "periodo": None, "meses": {}})

    for (name, comp), pieces in sorted(dated.items(), key=lambda kv: (kv[0][0], kv[0][1])):
        slot = _combine(comp, "acquirers", pieces)
        acq = new(name)
        acq["months"] += slot["cobertura"]
        _merge_modalities(acq["modalidades"], slot["modalidades"])
        acq["antecipacao"] += slot["antecipacao"]
        acq["aluguel"] += slot["aluguel"]
        acq["meses"][comp] = {"aluguel": slot["aluguel"], "completo": slot["completo"], "cobertura": slot["cobertura"]}
        start, end = f"{comp}-{slot['dias'][0]:02d}", f"{comp}-{slot['dias'][1]:02d}"
        acq["periodo"] = [(acq["periodo"] or [start])[0], end]  # competências em ordem
    for acq in out.values():
        whole = [m["aluguel"] for m in acq["meses"].values() if m["cobertura"] >= 1]
        rents = whole or [m["aluguel"] for m in acq["meses"].values()]
        acq["aluguel_mensal"] = round(sum(rents) / len(rents), 2)
        acq["months"] = round(acq["months"], 4)
    for name, docs in undated.items():
        if name in out:
            continue
        acq = new(name)
        for x in docs:
            acq["months"] += x.get("months") or 1
            _merge_modalities(acq["modalidades"], x.get("modalidades"))
            acq["antecipacao"] += x.get("antecipacao") or 0.0
            acq["aluguel"] += x.get("aluguel") or 0.0
    return out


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
            for part in statement_parts(x):
                for comp, data in (_per_month(part, _received(doc)) or {}).items():
                    parts[(comp, "acquirers", part.get("adquirente") or "Maquininha")].append(_part(doc, data))
        elif doc.kind == "nfe" and x.get("tipo") != "saida" and x.get("data"):
            months[x["data"][:7]]["purchases"] += [{**i, "data": x["data"]} for i in x.get("itens") or []]
        elif doc.kind == "extrato_bancario":
            for comp, data in (_per_month(x, _received(doc)) or {}).items():
                parts[(comp, "bank", x.get("banco") or "Banco")].append(_part(doc, data))
    for (comp, group, name), pieces in parts.items():
        months[comp][group][name] = _combine(comp, group, pieces)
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
