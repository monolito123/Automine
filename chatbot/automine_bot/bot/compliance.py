"""Obrigações mensais: o que cada cliente envia, lembretes, notificação, suspensão e liberação automática.

Regra do contrato (cláusula 5): até o N-ésimo dia útil do mês seguinte o cliente envia os documentos do mês.
Depois do prazo, recebe uma notificação e tem ``LOCK_GRACE_BUSINESS_DAYS`` dias úteis para regularizar; persistindo
a falta, o acesso é suspenso. A liberação é automática quando os documentos chegam.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date

from sqlalchemy import select

from ..calendar_br import add_business_days, business_days_between, competence_due_date
from ..documents.kinds import AUTO_REQUIRE, DEFAULT_REQUIREMENTS, KINDS, REQUIREMENTS, initial_checklist, \
    obligation_competence, requirement_for
from ..models import Client, ClientStatus, Document, Obligation, audit
from ..timeutil import competence_label, competence_of, previous_competence, to_local
from ..util import fmt_cnpj
from .common import notify_admin, tell_client
from .context import Services

ACTIVE_STATUSES = (ClientStatus.ACTIVE, ClientStatus.LOCKED)


def requirement_label(req: str) -> str:
    return REQUIREMENTS.get(req, (req, ()))[0]


def requirements_of(client: Client) -> list[str]:
    prof = client.profile or {}
    waived = set(prof.get("dispensados") or [])
    return [r for r in (prof.get("requirements") or DEFAULT_REQUIREMENTS) if r not in waived]


def ensure_requirements(client: Client) -> None:
    prof = dict(client.profile or {})
    prof.setdefault("requirements", list(DEFAULT_REQUIREMENTS))
    client.profile = prof


def set_requirement(client: Client, req: str, required: bool) -> None:
    prof = dict(client.profile or {})
    reqs = list(prof.get("requirements") or DEFAULT_REQUIREMENTS)
    waived = list(prof.get("dispensados") or [])
    if required:
        if req not in reqs:
            reqs.append(req)
        waived = [w for w in waived if w != req]
    else:
        reqs = [r for r in reqs if r != req]
        if req not in waived:
            waived.append(req)
    prof["requirements"], prof["dispensados"] = reqs, waived
    client.profile = prof


def auto_require(client: Client, kind: str, extracted: dict | None) -> str | None:
    """Conta/extrato enviado uma vez passa a ser exigido todo mês (a análise depende da série)."""
    req = requirement_for(kind, extracted)
    prof = client.profile or {}
    if not req or req not in AUTO_REQUIRE or req in (prof.get("dispensados") or []):
        return None
    reqs = list(prof.get("requirements") or DEFAULT_REQUIREMENTS)
    if req in reqs:
        return None
    reqs.append(req)
    client.profile = {**prof, "requirements": reqs}
    return req


def first_competence(client: Client) -> str | None:
    return competence_of(to_local(client.activated_at).date()) if client.activated_at else None


def _matching_document(s, client: Client, comp: str, req: str) -> Document | None:
    docs = s.scalars(select(Document).where(Document.client_id == client.id, Document.status != "erro")
                     .order_by(Document.id))
    for doc in docs:
        if requirement_for(doc.kind, doc.extracted) == req and obligation_competence(doc.kind, doc.competence) == comp:
            return doc
    return None


def create_obligations(sv: Services, s, client: Client, comp: str) -> list[Obligation]:
    due = competence_due_date(comp, sv.settings.monthly_due_business_day, client.uf or "SP")
    created = []
    for req in requirements_of(client):
        exists = s.scalar(select(Obligation).where(Obligation.client_id == client.id, Obligation.competence == comp,
                                                   Obligation.requirement == req))
        if exists is not None:
            continue
        ob = Obligation(client_id=client.id, competence=comp, requirement=req, due_date=due, status="pendente")
        doc = _matching_document(s, client, comp, req)
        if doc is not None:
            ob.status, ob.document_id, ob.fulfilled_at = "entregue", doc.id, sv.now()
        s.add(ob)
        created.append(ob)
    s.flush()
    return created


def ensure_obligations(sv: Services, s, today: date | None = None) -> int:
    today = today or sv.today()
    comp = previous_competence(today)
    total = 0
    for client in s.scalars(select(Client).where(Client.status.in_(ACTIVE_STATUSES))):
        start = first_competence(client)
        if start and comp >= start:
            total += len(create_obligations(sv, s, client, comp))
    return total


def fulfill(sv: Services, s, client: Client, kind: str, competence: str | None, extracted: dict | None,
            document_id: int) -> Obligation | None:
    """Marca como entregue a obrigação que o documento cumpre (a primeira, se ele cobrir vários meses)."""
    req = requirement_for(kind, extracted)
    if not req:
        return None
    pending = list(s.scalars(select(Obligation).where(Obligation.client_id == client.id, Obligation.requirement == req,
                                                      Obligation.status == "pendente").order_by(Obligation.competence)))
    comp = obligation_competence(kind, competence)
    x = extracted or {}
    start, end = (x.get("periodo_inicio") or "")[:7], (x.get("periodo_fim") or "")[:7]
    if comp:
        targets = [o for o in pending if o.competence == comp]
    elif start and end:  # extrato de vários meses: cumpre os meses que ele cobre
        targets = [o for o in pending if start <= o.competence <= end]
    else:  # sem data no documento: vale para a pendência mais antiga
        targets = pending[:1]
    for ob in targets:
        ob.status, ob.document_id, ob.fulfilled_at = "entregue", document_id, sv.now()
    return targets[0] if targets else None


def pending_obligations(s, client: Client) -> list[Obligation]:
    return list(s.scalars(select(Obligation).where(Obligation.client_id == client.id, Obligation.status == "pendente")
                          .order_by(Obligation.competence, Obligation.requirement)))


def overdue_for_lock(s, client: Client, today: date) -> list[Obligation]:
    return [o for o in pending_obligations(s, client) if o.lock_date and o.lock_date <= today]


def _list(obs: list[Obligation]) -> str:
    return "\n".join(f"• {requirement_label(o.requirement)} — {competence_label(o.competence)}" for o in obs)


def daily_compliance(sv: Services, s) -> dict:
    """Roda uma vez por dia: cria obrigações, lembra, notifica e suspende."""
    today = sv.today()
    stats = {"criadas": ensure_obligations(sv, s, today), "lembretes": 0, "notificacoes": 0, "bloqueios": 0}
    grace = sv.settings.lock_grace_business_days
    by_client: dict[int, list[Obligation]] = defaultdict(list)
    for ob in s.scalars(select(Obligation).where(Obligation.status == "pendente")):
        by_client[ob.client_id].append(ob)
    for client_id, obs in by_client.items():
        client = s.get(Client, client_id)
        if client is None or client.status not in ACTIVE_STATUSES:
            continue
        uf = client.uf or "SP"
        remind, due_today, notices, lock_now = [], [], [], []
        for ob in obs:
            if ob.lock_date and today >= ob.lock_date:
                lock_now.append(ob)
            elif today > ob.due_date and ob.notified_at is None:
                ob.notified_at = sv.now()
                ob.lock_date = add_business_days(today, grace, uf)
                notices.append(ob)
            elif today == ob.due_date and ob.reminders < 2:
                ob.reminders = 2
                due_today.append(ob)
            elif today < ob.due_date and ob.reminders == 0 and business_days_between(today, ob.due_date, uf) <= 2:
                ob.reminders = 1
                remind.append(ob)
        if remind:
            tell_client(s, client, f"📅 Lembrete: até {remind[0].due_date:%d/%m} preciso destes documentos:\n{_list(remind)}\n\n"
                                   "É só enviar por aqui (PDF, foto ou planilha).")
            stats["lembretes"] += 1
        if due_today:
            tell_client(s, client, f"⏰ Hoje é o último dia para enviar:\n{_list(due_today)}\n\nEnvie por aqui para manter "
                                   "o acompanhamento das economias em dia.")
            stats["lembretes"] += 1
        if notices:
            lock_date = notices[0].lock_date
            tell_client(s, client, "📌 *Notificação — documentos em atraso* (cláusula 5.3 do contrato)\n"
                                   f"Não recebi:\n{_list(notices)}\n\nVocê tem até *{lock_date:%d/%m/%Y}* para enviar. Depois "
                                   "disso o atendimento fica suspenso até a regularização (a liberação é automática quando os "
                                   "documentos chegarem).")
            notify_admin(sv, s, "notificacao_atraso", f"Notificado por atraso ({len(notices)} documento(s)); suspensão em "
                         f"{lock_date:%d/%m}.", client=client)
            stats["notificacoes"] += 1
        if lock_now and client.status == ClientStatus.ACTIVE:
            lock(sv, s, client, "Documentos mensais em atraso:\n" + _list(lock_now), actor="sistema")
            stats["bloqueios"] += 1
    return stats


def lock(sv: Services, s, client: Client, reason: str, actor: str, manual: bool = False) -> None:
    if client.status == ClientStatus.LOCKED:
        return
    client.status, client.lock_reason, client.locked_at = ClientStatus.LOCKED, reason, sv.now()
    if manual:
        client.profile = {**(client.profile or {}), "bloqueio_manual": True}
    audit(s, actor, "acesso_suspenso", client.id, "client", client.id, motivo=reason)
    tell_client(s, client, f"⛔ *Atendimento suspenso*\n{reason}\n\n" + (
        "Assim que os documentos chegarem por aqui, o acesso é liberado na hora. As economias já implementadas continuam "
        "valendo normalmente." if not manual else "Fale com a equipe para regularizar: responda *especialista*."))
    notify_admin(sv, s, "bloqueio", f"Acesso suspenso ({fmt_cnpj(client.cnpj)}): {reason}", client=client, urgent=manual)


def unlock(sv: Services, s, client: Client, actor: str) -> None:
    if client.status != ClientStatus.LOCKED:
        return
    client.status, client.lock_reason, client.locked_at = ClientStatus.ACTIVE, None, None
    prof = dict(client.profile or {})
    prof.pop("bloqueio_manual", None)
    client.profile = prof
    audit(s, actor, "acesso_liberado", client.id, "client", client.id)
    tell_client(s, client, "✅ *Acesso liberado!* Obrigado por regularizar. Responda *menu* para ver as opções.")
    notify_admin(sv, s, "desbloqueio", f"Acesso liberado ({actor}).", client=client)


def check_unlock(sv: Services, s, client: Client) -> bool:
    if client.status != ClientStatus.LOCKED or (client.profile or {}).get("bloqueio_manual"):
        return False
    if overdue_for_lock(s, client, sv.today()):
        return False
    unlock(sv, s, client, actor="sistema")
    return True


def record_diagnosis(client: Client, kind: str) -> None:
    prof = dict(client.profile or {})
    diag = dict(prof.get("diagnostico") or {"recebidos": {}})
    got = dict(diag.get("recebidos") or {})
    got[kind] = got.get(kind, 0) + 1
    diag["recebidos"] = got
    prof["diagnostico"] = diag
    client.profile = prof


def missing_diagnosis(client: Client) -> list[tuple[str, str]]:
    got = ((client.profile or {}).get("diagnostico") or {}).get("recebidos") or {}
    out = []
    for kind, period in initial_checklist(client.regime):
        if kind in ("pgdas", "das") and (got.get("pgdas") or got.get("das")) and kind not in got:
            continue  # recebeu um dos dois: o outro vira opcional
        if not got.get(kind):
            out.append((kind, period))
    return out


def pending_summary(sv: Services, s, client: Client) -> str:
    today = sv.today()
    lines = []
    obs = pending_obligations(s, client)
    if obs:
        lines.append("*Documentos mensais pendentes:*")
        for o in obs:
            if o.lock_date:
                when = f"⚠️ atrasado — regularize até {o.lock_date:%d/%m}"
            elif today > o.due_date:
                when = "⚠️ atrasado"
            else:
                when = f"até {o.due_date:%d/%m}"
            lines.append(f"• {requirement_label(o.requirement)} — {competence_label(o.competence)} ({when})")
    missing = missing_diagnosis(client)
    if missing:
        if lines:
            lines.append("")
        lines.append("*Ainda falta para o diagnóstico completo:*")
        lines += [f"• {KINDS[k].label} ({p})" for k, p in missing[:8]]
    if not lines:
        return "✅ Nenhuma pendência! Todos os documentos do mês estão em dia."
    if client.status == ClientStatus.LOCKED:
        lines.insert(0, "⛔ Atendimento suspenso até o envio dos documentos em atraso.\n")
    return "\n".join(lines)
