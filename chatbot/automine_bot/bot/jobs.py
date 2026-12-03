"""Rotinas agendadas. O servidor chama ``tick`` a cada 30 segundos.

- análises pendentes (alguns segundos depois do último documento recebido);
- rotina diária, em dias úteis a partir de ``DAILY_JOBS_HOUR``: obrigações mensais (lembrete, notificação, suspensão),
  lembretes de contrato, aprovação tácita (cláusula 6.2), faturamento, cobrança e validade das tabelas de maquininha;
- resumo dos avisos para o administrador nas horas de ``ADMIN_DIGEST_HOURS``.

Cada rotina registra a execução em ``job_runs``: reiniciar o servidor não repete nada no mesmo dia, e uma rotina que
falha não fica tentando em laço — a equipe é avisada.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta

from sqlalchemy import select

from .. import offer_catalog
from ..calendar_br import is_business_day
from ..models import Client, ClientStatus, JobRun, Notification, Offer, Opportunity, OpportunityStatus, audit
from ..timeutil import fmt_date, fmt_datetime
from . import billing, client_flow, compliance, contract_flow
from .common import drop_alternatives, notify_admin, opp_value_text, say, tell_client
from .context import Services

log = logging.getLogger(__name__)
DIGEST_MAX_ITEMS = 50
OFFER_WARNING_DAYS = 7  # aviso antes de a tabela de uma oferta vencer


def _claim(s, job: str, key: str) -> bool:
    """Reserva a execução (job, chave). False se já rodou."""
    if s.scalar(select(JobRun.id).where(JobRun.job == job, JobRun.run_key == key)) is not None:
        return False
    s.add(JobRun(job=job, run_key=key))
    s.flush()
    return True


def tacit_approvals(sv: Services, s) -> int:
    """Cláusula 6.2: economia validada até a alçada, sem recusa em 5 dias úteis da comunicação, conta como aprovada."""
    today = sv.today()
    approved = 0
    for opp in s.scalars(select(Opportunity).where(Opportunity.status == OpportunityStatus.VALIDATED)):
        deadline = ((opp.evidence or {}).get("validacao") or {}).get("prazo_aprovacao")
        if not deadline or today <= date.fromisoformat(deadline) or opp.best_monthly > sv.settings.approval_limit_brl:
            continue
        client = s.get(Client, opp.client_id)
        if client is None or client.status != ClientStatus.ACTIVE:
            continue
        opp.status, opp.approved_at = OpportunityStatus.APPROVED, sv.now()
        opp.evidence = {**(opp.evidence or {}), "aprovacao": {"forma": "tácita (cláusula 6.2)", "prazo": deadline,
                                                              "em": sv.now().isoformat()}}
        audit(s, "sistema", "oportunidade_aprovada", client.id, "opportunity", opp.code, forma="tacita")
        drop_alternatives(s, client, opp, "sistema")
        tell_client(s, client, f"✅ Como não houve recusa até {fmt_date(date.fromisoformat(deadline))}, a economia "
                               f"*{opp.code}* — {opp.title} ({opp_value_text(opp)}) foi aprovada (cláusula 6.2 do contrato). "
                               "A equipe começa a implementação e te avisa por aqui.")
        notify_admin(sv, s, "aprovacao_tacita", f"{opp.code} aprovada por silêncio ({opp_value_text(opp)}). Depois de "
                     f"implementar: /implementado {opp.code}", client=client, urgent=True)
        approved += 1
    return approved


def offers_check(sv: Services, s) -> int:
    """Tabela de maquininha perto de vencer ou vencida: avisa a equipe (uma vez antes e uma vez no vencimento)."""
    today = sv.today()
    max_age = offer_catalog.max_age_days(s)
    warned = 0
    for row in s.scalars(select(Offer).where(Offer.active.is_(True)).order_by(Offer.id)):
        last_day = row.verified_at + timedelta(days=max_age)
        if (last_day - today).days > OFFER_WARNING_DAYS:
            continue
        expired = today > last_day
        if not _claim(s, "oferta_tabela", f"{row.id}:{row.verified_at.isoformat()}:{'vencida' if expired else 'aviso'}"):
            continue
        url = (row.spec or {}).get("url")
        where = f" em {url}" if url else ""
        if expired:
            text = (f"A tabela da oferta {row.id} ({row.provider}) valeu até {fmt_date(last_day)} e saiu das comparações. "
                    f"Confira as taxas{where} e envie /oferta {row.id} ok — ou /oferta {row.id} off se mudou.")
        else:
            text = (f"A tabela da oferta {row.id} ({row.provider}) vale até {fmt_date(last_day)}. Confira as taxas{where} "
                    f"e envie /oferta {row.id} ok para mantê-la nas comparações.")
        notify_admin(sv, s, "oferta_tabela", text)
        warned += 1
    return warned


DAILY = (
    ("obrigacoes", compliance.daily_compliance),
    ("contratos", contract_flow.contract_reminders),
    ("aprovacao_tacita", tacit_approvals),
    ("faturamento", billing.monthly_billing),
    ("cobranca", billing.invoice_followups),
    ("ofertas", offers_check),
)


def run_daily(sv: Services, today: date) -> dict:
    out: dict = {}
    for name, fn in DAILY:
        key = today.isoformat()
        try:
            with sv.db.session() as s:
                if not _claim(s, name, key):
                    continue
                out[name] = fn(sv, s)
        except Exception as exc:  # noqa: BLE001 — uma rotina com erro não pode travar as outras
            log.exception("rotina diária %s falhou", name)
            with sv.db.session() as s:
                _claim(s, name, key)
                notify_admin(sv, s, "erro_rotina", f"A rotina diária “{name}” falhou: {type(exc).__name__}: {exc}"[:400],
                             urgent=True)
            out[name] = "erro"
    return out


def send_digest(sv: Services, s, to: tuple[str, ...] | None = None) -> int:
    """Junta os avisos não urgentes numa mensagem só. Devolve quantos avisos foram enviados."""
    from .admin import team_todo

    targets = to or sv.admin_targets()
    notes = list(s.scalars(select(Notification).where(Notification.sent_at.is_(None)).order_by(Notification.id)))
    if not targets or not notes:
        return 0
    lines = [f"🗂️ *Resumo — {fmt_datetime(sv.now())}* ({len(notes)} aviso(s))", ""]
    lines += [f"• {n.text}" for n in notes[:DIGEST_MAX_ITEMS]]
    if len(notes) > DIGEST_MAX_ITEMS:
        lines.append(f"… e mais {len(notes) - DIGEST_MAX_ITEMS}.")
    todo = team_todo(sv, s)
    if todo:
        lines += ["", "*Pendências da equipe:*"] + todo
    for target in targets:
        say(s, target, "\n".join(lines))
    now = sv.now()
    for n in notes:
        n.sent_at = now
    return len(notes)


def tick(sv: Services) -> dict:
    stats: dict = {}
    with sv.db.session() as s:
        n = client_flow.pending_analyses(sv, s)
        if n:
            stats["analises"] = n
    local = sv.local_now()
    today = local.date()
    if local.hour >= sv.settings.daily_jobs_hour and is_business_day(today):
        daily = run_daily(sv, today)
        if daily:
            stats["diaria"] = daily
    for hour in sv.settings.digest_hours:
        if local.hour >= hour:
            with sv.db.session() as s:
                if _claim(s, "resumo", f"{today.isoformat()}T{hour:02d}"):
                    stats["resumo"] = send_digest(sv, s)
    if stats:
        log.info("rotinas: %s", stats)
    sv.on_outbox()
    return stats
