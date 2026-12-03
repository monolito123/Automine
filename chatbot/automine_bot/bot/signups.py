"""Cadastros que não chegam ao contrato assinado: os dados saem depois de ``SIGNUP_KEEP_DAYS`` dias sem resposta.

Quem começa o cadastro informa CNPJ, nome, CPF e e-mail e recebe um contrato com esses dados. Se a pessoa some, nada
disso tem mais finalidade (LGPD, arts. 15 e 16). Depois de 90 dias sem mensagem dela (ajustável), o robô apaga o
cadastro da empresa, os números ligados a ele, os contratos não assinados (registros e arquivos cifrados), os arquivos
que a pessoa mandou, o histórico de mensagens daqueles números e os avisos da equipe sobre o cadastro.

Sete dias antes, a pessoa recebe um último convite para concluir, com a data, e a equipe é avisada. Qualquer resposta
reinicia o prazo; ``/guardar`` segura. A pessoa pode pedir para apagar na hora respondendo *APAGAR* (art. 18, VI).

A auditoria continua mostrando o que aconteceu e quando, mas sem o telefone: as ações da pessoa passam a constar como
"titular". O registro da eliminação guarda só o CNPJ (cadastro público da empresa), para responder a quem perguntar o
que foi feito com os dados.

Fora da regra: cadastro com contrato assinado à espera da conferência da equipe e empresa que já foi cliente. Números
que só mandaram mensagem, sem confirmar a empresa, saem no mesmo prazo e sem aviso: não há cadastro a perder. As cópias
de segurança cifradas saem no rodízio do backup.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta

from sqlalchemy import delete, or_, select, update

from ..models import (
    AuditLog,
    Client,
    ClientStatus,
    Contact,
    Contract,
    Document,
    Invoice,
    MessageLog,
    Notification,
    Obligation,
    Opportunity,
    OutboxMessage,
    PricePoint,
    audit,
    run_once,
)
from ..timeutil import fmt_date, to_local
from ..util import fmt_cnpj, normalize
from .common import client_contacts, notify_admin, say
from .context import Inbound, Services
from .retention import hold_of

log = logging.getLogger(__name__)
NOTICE_DAYS = 7
NOTICE_KEY = "cadastro_aviso"  # em Client.profile: data marcada para a eliminação, já avisada
SUBJECT = "titular"  # quem passa a constar na auditoria no lugar do telefone
STATUSES = (ClientStatus.ONBOARDING, ClientStatus.AWAITING_SIGNATURE)
KEEP_CONTRACT = ("assinado", "validado")  # assinado à espera da equipe, ou já valeu: não é cadastro abandonado
ERASE_WORDS = {"apagar", "apagar meus dados", "apague meus dados", "excluir meus dados", "exclua meus dados",
               "apagar cadastro", "excluir cadastro", "apagar meu cadastro", "excluir meu cadastro"}


def kept_because(s, client: Client) -> str | None:
    """Por que os dados do cadastro não saem sozinhos; None se é só cadastro (pode apagar)."""
    if client.status not in STATUSES or client.activated_at:
        return "empresa que já foi cliente"
    if hold_of(client):
        return "guarda pedida pela equipe"
    if s.scalar(select(Contract.id).where(Contract.client_id == client.id, Contract.status.in_(KEEP_CONTRACT)).limit(1)):
        return "contrato assinado à espera da conferência"
    if any(s.scalar(select(m.id).where(m.client_id == client.id).limit(1)) for m in (Opportunity, Invoice, Obligation,
                                                                                    PricePoint)):
        return "há registros de cliente (economias, faturas ou pendências)"
    return None


def erasable(s, client: Client) -> bool:
    return kept_because(s, client) is None


def last_activity(s, client: Client) -> date:
    """Data da última mensagem de qualquer número do cadastro (ou da criação, se não houver número)."""
    seen = [c.last_inbound_at or c.created_at for c in client_contacts(s, client)]
    return to_local(max(seen) if seen else client.created_at).date()


def deletion_date(sv: Services, s, client: Client) -> date | None:
    """Quando os dados do cadastro saem; None se ficam (fora da regra ou com guarda)."""
    if not erasable(s, client):
        return None
    due = last_activity(s, client) + timedelta(days=sv.settings.signup_keep_days)
    notice = (client.profile or {}).get(NOTICE_KEY)
    return max(due, date.fromisoformat(notice)) if notice else due


def cleanup(sv: Services, s) -> int:
    """Rotina diária: avisa 7 dias antes e apaga os cadastros parados. Devolve quantos cadastros e números saíram."""
    today = sv.today()
    removed = 0
    for client in list(s.scalars(select(Client).where(Client.status.in_(STATUSES)).order_by(Client.id))):
        if not erasable(s, client):
            continue
        due = last_activity(s, client) + timedelta(days=sv.settings.signup_keep_days)
        notice = (client.profile or {}).get(NOTICE_KEY)
        if notice and date.fromisoformat(notice) < due:  # a pessoa respondeu depois do aviso: prazo novo, aviso novo
            client.profile = {k: v for k, v in (client.profile or {}).items() if k != NOTICE_KEY}
            notice = None
        if notice is None:
            if (due - today).days <= NOTICE_DAYS:
                when = max(due, today + timedelta(days=NOTICE_DAYS))  # nada sai sem 7 dias de aviso
                _announce(sv, s, client, when)
                client.profile = {**(client.profile or {}), NOTICE_KEY: when.isoformat()}
        elif today >= date.fromisoformat(notice) and eliminate(sv, s, client):
            removed += 1
    return removed + _bare_contacts(sv, s)


def _announce(sv: Services, s, client: Client, when: date) -> None:
    from .onboarding import repeat_question

    since = fmt_date(last_activity(s, client))
    contract = s.scalar(select(Contract).where(Contract.client_id == client.id, Contract.status == "enviado")
                        .order_by(Contract.id.desc()))
    step = (f"Falta só assinar o contrato {contract.code} no gov.br: responda *1* para recebê-lo de novo."
            if contract else "Falta pouco: é só responder a pergunta abaixo que eu continuo de onde paramos.")
    issued = s.scalar(select(Contract.id).where(Contract.client_id == client.id).limit(1)) is not None
    data = "nome, CPF, e-mail e o contrato não assinado" if issued else "nome, CPF e e-mail"
    for c in client_contacts(s, client):
        say(s, c.wa_id, f"Oi{', ' + c.first_name if c.first_name else ''}! O cadastro da *{client.display_name}* na Automine "
                        f"está parado desde {since}. {step}\n\nSe não houver resposta até {fmt_date(when)}, apago os dados "
                        f"que você informou ({data}), como prevê a LGPD. Se preferir que eu apague agora, responda "
                        "*APAGAR*. 🔒")
        if contract is None:
            repeat_question(s, c, client)
    notify_admin(sv, s, "cadastro_parado", f"Cadastro parado desde {since}: em {fmt_date(when)} saem os dados (números"
                 f"{', contrato não assinado' if issued else ''} e mensagens), como prevê a LGPD. A pessoa foi avisada. "
                 f"Para manter: /guardar {client.cnpj} <motivo>.", client=client)


def _forget(s, wa_ids: list[str], keep_message: str | None = None) -> int:
    """Histórico de mensagens e fila de envio desses números. Da mensagem em tratamento fica só o identificador, para
    não tratá-la de novo se o gateway reenviar."""
    if not wa_ids:
        return 0
    gone = s.execute(delete(MessageLog).where(MessageLog.wa_id.in_(wa_ids), or_(
        MessageLog.wa_message_id.is_(None), MessageLog.wa_message_id != (keep_message or "")))).rowcount or 0
    s.execute(update(MessageLog).where(MessageLog.wa_id.in_(wa_ids)).values(body=None, wa_id=SUBJECT))
    s.execute(delete(OutboxMessage).where(OutboxMessage.wa_id.in_(wa_ids)))
    s.execute(update(AuditLog).where(AuditLog.actor.in_(wa_ids)).values(actor=SUBJECT))
    return gone


def eliminate(sv: Services, s, client: Client, reason: str = "prazo", keep_message: str | None = None) -> bool:
    """Apaga o cadastro: primeiro os arquivos (se algum falhar, tenta de novo amanhã), depois os registros."""
    cid, cnpj = client.id, client.cnpj
    contacts = client_contacts(s, client)
    wa_ids = [c.wa_id for c in contacts]
    contracts = list(s.scalars(select(Contract).where(Contract.client_id == cid)))
    docs = list(s.scalars(select(Document).where(or_(Document.client_id == cid,
                                                     Document.contact_id.in_([c.id for c in contacts])))))
    files = {p for c in contracts for p in (c.pdf_path, c.signed_pdf_path, c.countersigned_pdf_path) if p}
    files |= {d.storage_path for d in docs if d.storage_path}
    try:
        for path in sorted(files):
            sv.storage.delete(path)
    except OSError as exc:
        log.warning("cadastro %s: arquivo não apagado (%s); tento de novo amanhã", cid, exc)
        if run_once(s, "cadastro_erro_arquivo", f"{cid}:{sv.today().isoformat()}"):
            notify_admin(sv, s, "erro_cadastro", f"Não consegui apagar um arquivo do cadastro ({exc}); tento de novo "
                         "amanhã.", client=client, urgent=True)
        return False
    messages = _forget(s, wa_ids, keep_message)
    s.execute(delete(OutboxMessage).where(OutboxMessage.storage_path.in_(files), OutboxMessage.sent_at.is_(None)))
    s.execute(delete(Notification).where(Notification.client_id == cid))
    for row in docs + contracts:
        s.delete(row)
    s.flush()
    for c in contacts:
        s.delete(c)
    s.flush()
    s.delete(client)
    s.flush()
    audit(s, "sistema", "cadastro_eliminado", cid, "client", cid, cnpj=cnpj, motivo=reason, numeros=len(wa_ids),
          contratos=len(contracts), arquivos=len(files), mensagens=messages)
    why = "a pedido da pessoa (LGPD, art. 18)" if reason == "pedido" else \
        f"depois de {sv.settings.signup_keep_days} dias sem resposta (LGPD)"
    notify_admin(sv, s, "cadastro_eliminado", f"Cadastro {fmt_cnpj(cnpj)} apagado {why}: {len(wa_ids)} número(s), "
                 f"{len(contracts)} contrato(s) não assinado(s), {len(files)} arquivo(s) e {messages} mensagem(ns).")
    return True


def _bare_contacts(sv: Services, s) -> int:
    """Números que nunca chegaram a confirmar a empresa: saem no mesmo prazo, sem aviso (não há cadastro a perder)."""
    keep, today = timedelta(days=sv.settings.signup_keep_days), sv.today()
    old = [c for c in s.scalars(select(Contact).where(Contact.client_id.is_(None)))
           if to_local(c.last_inbound_at or c.created_at).date() + keep <= today]
    if not old:
        return 0
    _erase_contacts(sv, s, old)
    audit(s, "sistema", "contatos_eliminados", None, quantidade=len(old))
    return len(old)


def _erase_contacts(sv: Services, s, contacts: list[Contact], keep_message: str | None = None) -> None:
    docs = list(s.scalars(select(Document).where(Document.contact_id.in_([c.id for c in contacts]))))
    for d in docs:
        if d.storage_path:
            sv.storage.delete(d.storage_path)
        s.delete(d)
    _forget(s, [c.wa_id for c in contacts], keep_message)
    s.flush()
    for c in contacts:
        s.delete(c)
    s.flush()


def wants_erasure(text: str | None) -> bool:
    return normalize(text or "").strip(" .!") in ERASE_WORDS


def erase_on_request(sv: Services, s, ev: Inbound, contact: Contact, client: Client | None) -> None:
    """A pessoa pediu para apagar (LGPD, art. 18, VI): apaga na hora o que é só cadastro; o resto vai para a equipe."""
    if client is None:
        _erase_contacts(sv, s, [contact], keep_message=ev.id)
        audit(s, "sistema", "contatos_eliminados", None, quantidade=1, motivo="pedido")
        say(s, ev.wa_id, "Pronto: apaguei este número e as mensagens da nossa conversa. Se quiser voltar, é só mandar o "
                         "CNPJ da empresa. 👋")
        return
    why = kept_because(s, client)
    if why:
        from .privacy import ERASURE, register  # aqui dentro: privacy usa este módulo

        req, new = register(sv, s, client, contact, ERASURE, ev.body or "")
        due = fmt_date(date.fromisoformat(req["prazo"]))
        if new:
            notify_admin(sv, s, "pedido_eliminacao", f"{contact.name or contact.profile_name or 'O titular'} "
                         f"({contact.wa_id}) pediu para apagar os dados do cadastro (LGPD, art. 18, VI), que ficaram: {why}. "
                         f"Responda por aqui até {due} e registre: /lgpd {client.cnpj} ok [nota].", client=client,
                         urgent=True)
        say(s, ev.wa_id, f"Recebi o pedido e passei para a equipe, que confere o que pode ser apagado e responde por aqui até "
                         f"{due}. 🔒")
        return
    if eliminate(sv, s, client, reason="pedido", keep_message=ev.id):
        say(s, ev.wa_id, "Pronto: apaguei os dados do cadastro (nome, CPF, e-mail e o contrato não assinado) e as mensagens "
                         "da nossa conversa. Se quiser recomeçar, é só mandar o CNPJ da empresa. 👋")
    else:
        say(s, ev.wa_id, "Recebi o pedido e já avisei a equipe: os dados saem em seguida. 🔒")
