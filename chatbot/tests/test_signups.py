"""Cadastros que não chegam ao contrato assinado: dados apagados depois de 90 dias sem resposta, com aviso, ou na hora
a pedido da pessoa (LGPD)."""
from __future__ import annotations

from datetime import date

import pytest
from conftest import ADMIN, CLIENT_CPF, CLIENT_WA
from sqlalchemy import func, select
from test_flow import CNPJ, CNPJ_DIGITS, OTHER_WA, onboard, q

from automine_bot.bot import signups
from automine_bot.bot.router import handle_event
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import AuditLog, Client, ClientStatus, Contact, Contract, MessageLog, Notification

NOTICE = date(2027, 2, 23)  # primeiro dia útil a 7 dias do prazo: 02/12/2026 + 90 dias = 02/03/2027
DUE = date(2027, 3, 2)


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def count(h: Harness, model, *where) -> int:
    return q(h, lambda s: s.scalar(select(func.count()).select_from(model).where(*where)))


def contract_files(h: Harness) -> list:
    rows = q(h, lambda s: list(s.scalars(select(Contract))))
    return [h.sv.storage.root / r.pdf_path for r in rows]


def day(h: Harness, when: date) -> list:
    h.goto(when)
    h.tick()
    return h.outbox()


def test_stalled_signup_is_announced_and_erased_after_90_days(h):
    onboard(h)  # contrato enviado em 02/12/2026 e nunca devolvido
    files = contract_files(h)
    assert files and all(f.exists() for f in files)
    assert "os dados saem em 02/03/2027" in texts_to(h.send(ADMIN, f"/guardar {CNPJ_DIGITS}"), ADMIN)

    assert "parado" not in texts_to(day(h, date(2027, 2, 22)), CLIENT_WA)
    notice = texts_to(day(h, NOTICE), CLIENT_WA)
    assert "O cadastro da *Empresa Teste* na Automine está parado desde 02/12/2026" in notice
    assert "Falta só assinar o contrato AM-2026-000001 no gov.br" in notice
    assert "Se não houver resposta até 02/03/2027, apago os dados" in notice and "*APAGAR*" in notice
    team = q(h, lambda s: s.scalar(select(Notification.text).where(Notification.kind == "cadastro_parado")))
    assert "em 02/03/2027 saem os dados" in team and f"/guardar {CNPJ_DIGITS} <motivo>" in team

    day(h, date(2027, 3, 1))
    assert count(h, Client) == 1  # o aviso dá 7 dias inteiros
    assert texts_to(day(h, DUE), CLIENT_WA) == ""  # sai sem nova mensagem para a pessoa
    for model in (Client, Contact, Contract):
        assert count(h, model) == 0
    assert not any(f.exists() for f in files)  # o contrato com nome, CPF e e-mail saiu do armazenamento
    assert count(h, MessageLog, MessageLog.wa_id == CLIENT_WA) == 0
    assert count(h, AuditLog, AuditLog.actor == CLIENT_WA) == 0  # a auditoria fica, sem o telefone
    assert count(h, AuditLog, AuditLog.actor == signups.SUBJECT, AuditLog.action == "contrato_emitido") == 1
    erased = q(h, lambda s: s.scalar(select(AuditLog).where(AuditLog.action == "cadastro_eliminado")))
    assert erased.details["cnpj"] == CNPJ_DIGITS and erased.details["contratos"] == 1
    texts = q(h, lambda s: list(s.scalars(select(Notification.text))))
    assert not any("Fulano" in t for t in texts)
    assert any(f"Cadastro {CNPJ} apagado depois de 90 dias sem resposta" in t for t in texts)

    out = h.send(CLIENT_WA, "Oi")  # a pessoa volta: cadastro novo, do zero
    assert "CNPJ" in texts_to(out, CLIENT_WA)
    assert q(h, lambda s: s.scalar(select(Contact.state).where(Contact.wa_id == CLIENT_WA))) == "aguardando_cnpj"


def test_any_reply_restarts_the_deadline(h):
    for text in ("Oi", CNPJ, "1", "Fulano de Tal", CLIENT_CPF):  # parou no e-mail: ainda sem contrato
        h.send(CLIENT_WA, text)
    notice = texts_to(day(h, NOTICE), CLIENT_WA)
    assert "é só responder a pergunta abaixo" in notice and "e-mail" in notice  # repete a pergunta que ficou

    h.goto(date(2027, 2, 25))
    h.send(CLIENT_WA, "pular")
    day(h, DUE)
    assert count(h, Client) == 1
    assert signups.NOTICE_KEY not in q(h, lambda s: s.scalar(select(Client.profile)))  # aviso velho não vale mais
    assert "até 26/05/2027" in texts_to(day(h, date(2027, 5, 19)), CLIENT_WA)  # 25/02 + 90 dias, com aviso novo


def test_team_hold_keeps_the_data(h):
    onboard(h)
    reply = texts_to(h.send(ADMIN, f"/guardar {CNPJ_DIGITS} cliente pediu para esperar o contador"), ADMIN)
    assert "Nenhum dado de Empresa Teste será apagado" in reply
    assert "parado" not in texts_to(day(h, NOTICE), CLIENT_WA)
    day(h, DUE)
    assert count(h, Client) == 1

    assert "os prazos do cadastro parado (LGPD) voltam a valer" in texts_to(h.send(ADMIN, f"/guardar {CNPJ_DIGITS} fim"),
                                                                            ADMIN)
    assert "até 10/03/2027" in texts_to(day(h, date(2027, 3, 3)), CLIENT_WA)  # prazo vencido: 7 dias depois do aviso
    day(h, date(2027, 3, 10))
    assert count(h, Client) == 0


def test_person_can_ask_to_erase_at_once(h):
    welcome = texts_to(h.send(CLIENT_WA, "Oi"), CLIENT_WA)
    assert "apago os dados depois de 90 dias sem resposta; para apagar na hora, responda *APAGAR*" in welcome
    for text in (CNPJ, "1", "Fulano de Tal", CLIENT_CPF):
        h.send(CLIENT_WA, text)
    out = h.send(CLIENT_WA, "APAGAR")
    assert "Pronto: apaguei os dados do cadastro" in texts_to(out, CLIENT_WA)
    assert count(h, Client) == 0 and count(h, Contact) == 0
    bodies = q(h, lambda s: [m.body or "" for m in s.scalars(select(MessageLog))])
    assert not any(CLIENT_CPF in b or "Fulano" in b for b in bodies)
    assert "a pedido da pessoa (LGPD, art. 18)" in q(h, lambda s: s.scalar(
        select(Notification.text).where(Notification.kind == "cadastro_eliminado")))
    kept = q(h, lambda s: s.scalar(select(MessageLog).where(MessageLog.wa_id == signups.SUBJECT)))
    assert kept.body is None  # do pedido fica só o identificador da mensagem
    handle_event(h.sv, {"event": "message", "id": kept.wa_message_id, "from": CLIENT_WA, "type": "text", "text": "APAGAR"})
    assert h.outbox() == [] and count(h, Contact) == 0  # o gateway reenviou o pedido: não trata de novo

    h.send(OTHER_WA, "Oi")  # só disse oi: some o número e a conversa
    assert "apaguei este número" in texts_to(h.send(OTHER_WA, "apagar meus dados"), OTHER_WA)
    assert count(h, Contact, Contact.wa_id == OTHER_WA) == 0


def test_signed_contract_waiting_for_the_team_is_not_erased(h, tmp_path):
    pdf = onboard(h)
    signed = h.sign_as(h.file_bytes(pdf), "Beltrano Silva", "11144477735", tmp_path)  # outra pessoa assinou
    h.send(CLIENT_WA, data=signed, filename="assinado.pdf")
    assert q(h, lambda s: s.scalar(select(Contract.status))) == "assinado"
    out = h.send(CLIENT_WA, "apagar")
    assert "passei para a equipe" in texts_to(out, CLIENT_WA)
    assert "contrato assinado à espera da conferência" in texts_to(out, ADMIN)
    day(h, date(2027, 3, 15))
    assert count(h, Client) == 1 and count(h, Contract) == 1


def test_numbers_that_never_confirmed_a_company_go_silently(h):
    h.send(OTHER_WA, "Oi")
    with h.sv.db.session() as s:  # cliente ativo que não escreve há meses: nada muda
        client = Client(cnpj="11444777000161", razao_social="MERCADO BOM LTDA", status=ClientStatus.ACTIVE, fronts=[],
                        profile={}, company_data={})
        s.add_all([client, Contact(wa_id=CLIENT_WA, name="Ciclano", client=client, state="ativo", state_data={},
                                   last_inbound_at=h.now)])
    assert texts_to(day(h, date(2027, 3, 1)), OTHER_WA) == ""  # 89 dias: ainda fica
    assert count(h, Contact, Contact.wa_id == OTHER_WA) == 1
    assert texts_to(day(h, DUE), OTHER_WA) == ""
    assert count(h, Contact, Contact.wa_id == OTHER_WA) == 0
    assert count(h, Contact, Contact.wa_id == CLIENT_WA) == 1 and count(h, Client) == 1
    assert q(h, lambda s: s.scalar(select(AuditLog.details).where(AuditLog.action == "contatos_eliminados"))) == {
        "quantidade": 1}
