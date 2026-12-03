"""Guarda e eliminação dos documentos de clientes encerrados (cláusula 9.5 e Anexo IV do contrato).

Encerrado o contrato, as cópias operacionais saem em até 30 dias. Fica só o que a lei exige ou o que serve ao exercício
de direitos da Automine, cada grupo até o seu prazo:

- contrato assinado: não sai sozinho (é registro da Automine, como as faturas);
- documentos das frentes com economia aprovada, implementada ou já realizada, e os que chegam depois do encerramento
  (medição e contestação de faturas): linha de base e medição das comissões (cláusulas 7.3, 8.1 e 11.3-a), até 5 anos
  depois do término ou da última fatura, o que vier por último, e nunca com fatura em aberto;
- documentos das frentes com economia apresentada e não aprovada: até 12 meses depois do término, prazo em que a
  implementação pelo próprio cliente ainda gera comissão (cláusulas 6.3 e 11.3-b);
- o resto: em até 30 dias (no último dia útil do prazo, porque a rotina diária só roda em dia útil).

A equipe vê o plano ao encerrar o cliente, é avisada 7 dias antes de cada eliminação e pode segurá-la com ``/guardar``
(cobrança, contestação, processo). Se a data já passou quando o aviso sai (cliente encerrado antes desta rotina existir,
servidor parado), a eliminação fica para 7 dias depois do aviso: nada sai sem aviso.

Eliminar = o arquivo cifrado sai do armazenamento e o que foi lido dele (valores, resumo, nome do arquivo) sai do banco.
Fica o registro com tipo, competência, tamanho e hash, para a auditoria mostrar o que existiu e quando saiu. As cópias
de segurança cifradas saem no rodízio do backup (``BACKUP_KEEP_DAYS`` e ``BACKUP_REMOTE_KEEP_DAYS``).

O histórico das conversas (aprovações, contestações e avisos pelo canal oficial, cláusula 4) prova as comissões como
os documentos: o texto das mensagens sai junto com as provas de comissão, com o mesmo aviso, e fica o registro de cada
mensagem (número, sentido, tipo e data). CPFs digitados na conversa já ficam guardados mascarados (``redact_cpf``).
"""
from __future__ import annotations

import calendar
import logging
from dataclasses import dataclass, field
from datetime import date, timedelta

from sqlalchemy import func, or_, select, update

from ..calendar_br import is_business_day
from ..models import (
    Client,
    ClientStatus,
    Contract,
    Document,
    Invoice,
    MessageLog,
    Opportunity,
    OpportunityStatus,
    OutboxMessage,
    Realization,
    audit,
    run_once,
)
from ..timeutil import fmt_date, to_local
from ..util import redact_cpf
from .billing import OPEN
from .common import client_contacts, notify_admin
from .context import Services

log = logging.getLogger(__name__)
DELETED = "eliminado"
CLEANUP_DAYS = 30  # cláusula 9.5
NOTICE_DAYS = 7
CLAIM_MONTHS = 12  # cláusulas 6.3 e 11.3(b): implementação pelo próprio cliente ainda gera comissão
LEGAL_YEARS = 5  # Anexo IV: provas de comissão, 5 anos do término ou da última fatura
HOLD_KEY, NOTICES_KEY = "guarda", "guarda_avisos"  # em Client.profile

# Documentos que cada frente usa na linha de base e na medição.
FRONT_KINDS: dict[str, tuple[str, ...]] = {
    "tributario": ("pgdas", "faturamento", "das", "darf", "folha", "nfe"),
    "pagamentos": ("extrato_maquininha", "taxas_contratadas"),
    "fornecedores": ("nfe",),
    "estoque": ("estoque", "nfe"),
    "energia": ("conta_energia",),
    "agua": ("conta_agua",),
    "telecom": ("conta_telecom",),
    "bancos": ("extrato_bancario",),
}
CONTRACT, COMMISSION, PRESENTED, OPERATIONAL = "contrato", "comissoes", "apresentadas", "operacionais"
HISTORY = "historico"
LABELS = {CONTRACT: "contrato assinado", COMMISSION: "provas de comissão (linha de base e medição)",
          PRESENTED: "economias apresentadas (cláusula 6.3)", OPERATIONAL: "cópias operacionais",
          HISTORY: "texto do histórico de mensagens"}


@dataclass
class Batch:
    code: str
    until: date | None  # quando sai; None = fica
    why: str = ""  # por que fica, quando não tem data
    docs: list[Document] = field(default_factory=list)
    size: int | None = None  # histórico: mensagens com texto

    @property
    def label(self) -> str:
        return LABELS[self.code]

    @property
    def count(self) -> int:
        return len(self.docs) if self.size is None else self.size

    def amount(self) -> str:
        n = self.count
        return f"{n} mensage" + ("m" if n == 1 else "ns") if self.code == HISTORY else _count(n)


def _add_months(d: date, months: int) -> date:
    y, m = divmod(d.month - 1 + months, 12)
    year, month = d.year + y, m + 1
    return date(year, month, min(d.day, calendar.monthrange(year, month)[1]))


def ended_on(client: Client) -> date:
    return to_local(client.terminated_at).date()


def claim_until(client: Client) -> date:
    """Até quando a implementação pelo próprio cliente de uma economia apresentada gera comissão (cláusulas 6.3 e 11.3)."""
    return _add_months(ended_on(client), CLAIM_MONTHS)


def cleanup_date(end: date) -> date:
    """Último dia útil até 30 dias depois do término: a rotina diária só roda em dia útil."""
    d = end + timedelta(days=CLEANUP_DAYS)
    while not is_business_day(d):
        d -= timedelta(days=1)
    return d


def hold_of(client: Client) -> dict | None:
    return (client.profile or {}).get(HOLD_KEY)


def _fronts(s, client: Client) -> tuple[set[str], set[str]]:
    """(frentes com comissão: economia aprovada, implementada ou realizada; frentes só com economia apresentada)."""
    realized = set(s.scalars(select(Realization.opportunity_id).where(Realization.client_id == client.id)))
    billed, presented = set(), set()
    for o in s.scalars(select(Opportunity).where(Opportunity.client_id == client.id)):
        if o.status in (OpportunityStatus.APPROVED, OpportunityStatus.IMPLEMENTED) or o.approved_at or o.id in realized:
            billed.add(o.front)
        elif o.notified_at:
            presented.add(o.front)
    return billed, presented - billed


def plan(s, client: Client) -> list[Batch]:
    """Documentos ainda guardados de um cliente encerrado, em grupos, cada um com a data em que sai."""
    end = ended_on(client)
    billed, presented = _fronts(s, client)
    kinds_billed = {k for f in billed for k in FRONT_KINDS.get(f, ())}
    kinds_presented = {k for f in presented for k in FRONT_KINDS.get(f, ())}
    invoices = list(s.scalars(select(Invoice).where(Invoice.client_id == client.id)))
    # prazo contado do vencimento (cobrança) ou do pagamento (defesa), o que vier por último
    last = max([end] + [i.due_date for i in invoices if i.due_date]
               + [to_local(i.paid_at).date() for i in invoices if i.paid_at])
    unpaid = [i.code for i in invoices if i.status in OPEN]
    contract_files = {p for c in s.scalars(select(Contract).where(Contract.client_id == client.id))
                      for p in (c.pdf_path, c.signed_pdf_path, c.countersigned_pdf_path) if p}
    commission = Batch(COMMISSION, None, f"fatura em aberto: {', '.join(unpaid)}") if unpaid \
        else Batch(COMMISSION, _add_months(last, 12 * LEGAL_YEARS))
    batches = {
        CONTRACT: Batch(CONTRACT, None, "registro da Automine"),
        COMMISSION: commission,
        PRESENTED: Batch(PRESENTED, claim_until(client)),
        OPERATIONAL: Batch(OPERATIONAL, cleanup_date(end)),
    }
    docs = s.scalars(select(Document).where(Document.client_id == client.id, Document.status != DELETED)
                     .order_by(Document.id))
    for doc in docs:
        if doc.kind == "contrato_assinado" or doc.storage_path in contract_files:
            code = CONTRACT
        elif doc.kind in kinds_billed or doc.created_at > client.terminated_at:
            code = COMMISSION  # o que chega depois do encerramento é medição ou contestação de fatura (cl. 11.3)
        elif doc.kind in kinds_presented:
            code = PRESENTED
        else:
            code = OPERATIONAL
        batches[code].docs.append(doc)
    out = [b for b in batches.values() if b.docs]
    talk = s.scalar(select(func.count()).select_from(MessageLog).where(
        MessageLog.wa_id.in_([c.wa_id for c in client_contacts(s, client)]), MessageLog.body.is_not(None))) or 0
    if talk:  # o histórico prova aprovações e avisos: sai com as provas de comissão
        out.append(Batch(HISTORY, commission.until, commission.why, size=talk))
    return out


def forget_history(s, client: Client) -> int:
    """Apaga o texto das mensagens recebidas e enviadas; fica o registro de cada uma (número, sentido, tipo e data)."""
    wa_ids = [c.wa_id for c in client_contacts(s, client)]
    n = s.execute(update(MessageLog).where(MessageLog.wa_id.in_(wa_ids), MessageLog.body.is_not(None))
                  .values(body=None)).rowcount or 0
    s.execute(update(OutboxMessage).where(OutboxMessage.wa_id.in_(wa_ids), or_(
        OutboxMessage.sent_at.is_not(None), OutboxMessage.failed_at.is_not(None))).values(text=None))
    if n:
        audit(s, "sistema", "historico_eliminado", client.id, quantidade=n)
    return n


def redact_stored(s) -> int:
    """Uma vez: mascara os CPFs do histórico gravado antes de ``redact_cpf`` existir."""
    rows = s.execute(select(MessageLog.id, MessageLog.body).where(MessageLog.body.is_not(None))).all()
    changed = [(i, redact_cpf(body)) for i, body in rows if redact_cpf(body) != body]
    for i, clean in changed:
        s.execute(update(MessageLog).where(MessageLog.id == i).values(body=clean))
    return len(changed)


def eliminate(sv: Services, s, client: Client, batch: Batch) -> int:
    """Apaga o arquivo e o conteúdo lido; o registro fica (tipo, competência, tamanho, hash) para a auditoria."""
    if batch.code == HISTORY:
        return forget_history(s, client)
    queued = set(s.scalars(select(OutboxMessage.storage_path).where(
        OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None), OutboxMessage.storage_path.is_not(None))))
    note = f"Eliminado em {fmt_date(sv.now())} (cláusula 9.5): {batch.label}"
    gone = []
    for doc in batch.docs:
        if doc.storage_path in queued:
            continue  # ainda vai sair numa mensagem: fica para a próxima rodada
        try:
            if doc.storage_path:
                sv.storage.delete(doc.storage_path)
        except OSError as exc:
            log.warning("documento %s: arquivo não apagado (%s); tento de novo amanhã", doc.id, exc)
            continue
        doc.status, doc.storage_path, doc.filename = DELETED, "", None
        doc.extracted, doc.summary, doc.confidence, doc.error = {}, note, None, None
        gone.append(doc.id)
    if gone:
        audit(s, "sistema", "documentos_eliminados", client.id, grupo=batch.code, quantidade=len(gone), documentos=gone)
    return len(gone)


def _count(n: int) -> str:
    return f"{n} documento" + ("s" if n != 1 else "")


def _announced(b: Batch, notices: dict) -> date | None:
    """Data avisada à equipe, se o aviso vale para o prazo atual do grupo (uma fatura nova adia o prazo)."""
    if b.code not in notices or b.until is None:
        return None
    when = date.fromisoformat(notices[b.code])
    return when if when >= b.until else None


def plan_lines(s, client: Client, today: date) -> list[str]:
    """O plano de guarda em linhas para a equipe (/guardar, /encerrar)."""
    lines = []
    notices = (client.profile or {}).get(NOTICES_KEY) or {}
    for b in plan(s, client):
        announced = _announced(b, notices)
        due = announced or b.until
        if due is None:
            when = f"ficam ({b.why})"
        elif due >= today:
            when = f"saem em {fmt_date(due)}" if b.code == OPERATIONAL else f"ficam até {fmt_date(due)}"
        elif announced:
            when = "saem na próxima rotina diária"
        else:
            when = f"prazo vencido: saem {NOTICE_DAYS} dias depois do aviso à equipe"
        lines.append(f"• {b.label}: {b.amount()} — {when}")
    gone = len(s.scalars(select(Document.id).where(Document.client_id == client.id, Document.status == DELETED)).all())
    if gone:
        lines.append(f"• já eliminados: {_count(gone)}")
    return lines


def retention(sv: Services, s) -> int:
    """Rotina diária: avisa a equipe 7 dias antes de cada eliminação e apaga no prazo. Devolve quantos documentos saíram."""
    today = sv.today()
    removed = 0
    if run_once(s, "historico_cpf", "v1"):
        redact_stored(s)
    clients = s.scalars(select(Client).where(Client.status == ClientStatus.TERMINATED, Client.terminated_at.is_not(None))
                        .order_by(Client.id))
    for client in clients:
        if hold_of(client):
            continue
        notices = dict((client.profile or {}).get(NOTICES_KEY) or {})
        before = dict(notices)
        for b in plan(s, client):
            if b.until is None:
                continue
            announced = _announced(b, notices)
            if announced is not None:
                if today >= announced:
                    n = eliminate(sv, s, client, b)
                    removed += n if b.code != HISTORY else 0
                    if n == b.count:
                        notices.pop(b.code)  # documento que chegar depois nesse grupo ganha aviso novo
                continue
            if (b.until - today).days > NOTICE_DAYS:
                continue
            when = b.until if b.until >= today else today + timedelta(days=NOTICE_DAYS)
            notices[b.code] = when.isoformat()
            notify_admin(sv, s, "guarda_documentos",
                         f"Em {fmt_date(when)} saem {b.amount()} ({b.label}), conforme a cláusula 9.5 do contrato "
                         f"encerrado em {fmt_date(ended_on(client))}. Para baixar antes: /docs {client.cnpj}. Para "
                         f"segurar (cobrança, contestação, processo): /guardar {client.cnpj} <motivo>.", client=client)
        if notices != before:
            client.profile = {**(client.profile or {}), NOTICES_KEY: notices}
    return removed
