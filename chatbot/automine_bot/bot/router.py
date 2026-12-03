"""Porta de entrada de cada evento do gateway: deduplica, descobre quem escreveu e chama o fluxo certo.

- número de administrador (ou a conversa "comigo" do número do robô) → comandos (``admin``);
- sem empresa ou em cadastro → ``onboarding``; contrato enviado → ``contract_flow``; *APAGAR* antes do contrato
  assinado → ``signups`` (LGPD, art. 18); *MEUS DADOS*, declaração, correção e eliminação em qualquer fase →
  ``privacy`` (LGPD, arts. 18 e 19);
- cliente ativo ou suspenso → ``client_flow``; contrato encerrado → faturas e medição enquanto houver comissão a
  cobrar (cláusula 11.3), depois só o aviso e o encaminhamento à equipe.

Quando alguém da equipe responde pelo próprio celular, o robô fica em silêncio naquela conversa por
``HUMAN_PAUSE_MINUTES`` (documentos recebidos nesse intervalo continuam sendo guardados e lidos).
"""
from __future__ import annotations

import logging
from datetime import timedelta

from sqlalchemy import select

from ..models import Client, ClientStatus, Contact, MessageLog
from ..util import only_digits, redact_cpf
from . import admin, billing, client_flow, contract_flow, onboarding, privacy, signups, texts
from .common import get_or_create_contact, notify_admin, say
from .context import Inbound, Services

log = logging.getLogger(__name__)
GATEWAY_STATUS = {"open": "conectado ✅", "logged_out": "⚠️ desconectado no celular — pareie de novo pelo gateway (/qr)"}


def handle_event(sv: Services, payload: dict) -> None:
    ev = Inbound.from_payload(payload)
    if ev.event == "connection":
        sv.state["gateway"] = GATEWAY_STATUS.get(ev.status or "", ev.status or "desconhecido")
        sv.state["whatsapp_ok"] = ev.status == "open"
        if payload.get("me"):
            sv.state["me"] = only_digits(str(payload["me"]))
        if ev.status == "logged_out":
            log.error("WhatsApp desconectado no celular: é preciso parear o gateway de novo")
        return
    if not ev.wa_id:
        return
    try:
        with sv.db.session() as s:
            if _seen(s, ev):
                return
            if ev.event == "human_reply":
                _human_reply(sv, s, ev)
                return
            s.add(MessageLog(wa_message_id=ev.id, wa_id=ev.wa_id, direction="in", msg_type=ev.type,
                             body=redact_cpf(ev.body or ev.filename or "")[:4000]))
            s.flush()
            route(sv, s, ev)
    except Exception as exc:  # noqa: BLE001 — o cliente sempre recebe uma resposta e a equipe é avisada
        log.exception("erro ao tratar mensagem %s de %s", ev.id, ev.wa_id)
        with sv.db.session() as s:
            if not _seen(s, ev):  # o gateway reenvia em caso de erro: não processa de novo
                s.add(MessageLog(wa_message_id=ev.id, wa_id=ev.wa_id, direction="in", msg_type="erro",
                                 body=redact_cpf(ev.body or ev.filename or "")[:4000]))
            if is_admin(sv, ev):
                say(s, ev.wa_id, f"⚠️ Erro ao executar: {type(exc).__name__}: {exc}"[:500])
            else:
                say(s, ev.wa_id, texts.ERROR)
                notify_admin(sv, s, "erro", f"Erro ao tratar a mensagem de {ev.wa_id}: {type(exc).__name__}: {exc}"[:500],
                             urgent=True)
    sv.on_outbox()


def _seen(s, ev: Inbound) -> bool:
    return bool(ev.id) and s.scalar(select(MessageLog.id).where(MessageLog.wa_message_id == ev.id)) is not None


def _human_reply(sv: Services, s, ev: Inbound) -> None:
    s.add(MessageLog(wa_message_id=ev.id, wa_id=ev.wa_id, direction="out", msg_type="humano",
                     body=redact_cpf(ev.body or "")[:4000]))
    contact = s.scalar(select(Contact).where(Contact.wa_id == ev.wa_id))
    if contact is not None:
        contact.human_pause_until = sv.now() + timedelta(minutes=sv.settings.human_pause_minutes)


def is_admin(sv: Services, ev: Inbound) -> bool:
    return ev.self_chat or sv.settings.is_admin(ev.wa_id)


def route(sv: Services, s, ev: Inbound) -> None:
    if is_admin(sv, ev):
        admin.handle(sv, s, ev)
        return
    contact = get_or_create_contact(s, ev.wa_id, ev.push_name)
    contact.last_inbound_at = sv.now()
    client = s.get(Client, contact.client_id) if contact.client_id else None

    if contact.human_pause_until and contact.human_pause_until > sv.now():
        if ev.has_file and client is not None and client.status in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
            client_flow.receive_files(sv, s, ev, contact, client, quiet=True)
        elif ev.has_file and client is not None and client.status == ClientStatus.TERMINATED and \
                billing.collecting(sv, s, client):
            client_flow.receive_terminated_files(sv, s, ev, contact, client, quiet=True)
        return
    if ev.type == "audio":
        say(s, contact.wa_id, texts.AUDIO)
        return
    if ev.type == "too_large":
        say(s, contact.wa_id, texts.TOO_LARGE.format(mb=sv.settings.max_doc_mb))
        return
    if ev.type == "unsupported":
        say(s, contact.wa_id, texts.UNSUPPORTED)
        return

    lgpd = None if ev.has_file else privacy.request_kind(ev.body)
    if (client is None or client.status in signups.STATUSES) and not ev.has_file and signups.wants_erasure(ev.body):
        signups.erase_on_request(sv, s, ev, contact, client)
    elif privacy.applies(client, lgpd):  # direitos do titular valem em qualquer fase, inclusive com o atendimento suspenso
        privacy.handle(sv, s, ev, contact, client, lgpd)
    elif client is None or client.status == ClientStatus.ONBOARDING:
        onboarding.handle(sv, s, ev, contact)
    elif client.status == ClientStatus.AWAITING_SIGNATURE:
        contract_flow.handle_awaiting(sv, s, ev, contact, client)
    elif client.status in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
        if contact.state not in ("ativo", "faq"):
            contact.state = "ativo"
        client_flow.handle(sv, s, ev, contact, client)
    else:  # encerrado
        client_flow.handle_terminated(sv, s, ev, contact, client)
