"""Pedidos do titular (LGPD, arts. 18 e 19) em qualquer fase: resumo na hora, pedidos com prazo de 15 dias para a
equipe, lembretes e registro da resposta com /lgpd."""
from __future__ import annotations

from datetime import date

import pytest
from conftest import ADMIN, CLIENT_WA
from sqlalchemy import select
from test_after_termination import terminate
from test_flow import CNPJ, CNPJ_DIGITS, activate, client_row, pgdas, q

from automine_bot.bot import privacy, retention
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import AuditLog, Client, ClientStatus

NEW_WA = "5511955554444"


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


@pytest.mark.parametrize("text,kind", [
    ("MEUS DADOS", privacy.ACCESS), ("lgpd", privacy.ACCESS), ("Quais dados vocês têm sobre mim?", privacy.ACCESS),
    ("vocês guardam meus dados?", privacy.ACCESS), ("Quero apagar meus dados", privacy.ERASURE),
    ("excluir meu cadastro, por favor", privacy.ERASURE), ("apagar", privacy.CLARIFY),
    ("corrigir e-mail novo@empresa.com.br", privacy.CORRECTION), ("preciso atualizar meus dados", privacy.CORRECTION),
    ("DECLARAÇÃO COMPLETA", privacy.DECLARATION), ("quero uma cópia dos meus dados", privacy.DECLARATION),
    ("mandei a declaração do imposto de renda", None), ("portabilidade do número de telefone", None),
    ("enviei meus dados ontem", None), ("quais documentos preciso enviar?", None), ("corrigir a fatura", None),
    ("1", None), ("", None),
])
def test_requests_are_recognized_without_catching_other_subjects(text, kind):
    assert privacy.request_kind(text) == kind


def test_summary_is_immediate_even_with_the_service_locked(h, tmp_path):
    activate(h, tmp_path)
    out = texts_to(h.send(CLIENT_WA, "MEUS DADOS"), CLIENT_WA)
    assert "*Seus dados na Automine* (resumo — LGPD, art. 19, I)" in out
    assert "• Nome: Fulano de Tal" in out and "• CPF: ***.982.247-**" in out and "52998224725" not in out
    assert "• Contrato AM-" in out and "assinado em" in out  # data da assinatura gov.br (relógio real)
    assert "Enquanto o contrato durar" in out and "*APAGAR MEUS DADOS*" in out
    assert q(h, lambda s: s.scalar(select(AuditLog.id).where(AuditLog.action == "lgpd_acesso")))

    h.send(ADMIN, f"/bloquear {CNPJ_DIGITS} teste de suspensão")
    assert client_row(h).status == ClientStatus.LOCKED
    assert "Seus dados na Automine" in texts_to(h.send(CLIENT_WA, "lgpd"), CLIENT_WA)


def test_erasure_while_active_is_explained_tracked_reminded_and_closed(h, tmp_path):
    activate(h, tmp_path)
    out = h.send(CLIENT_WA, "Quero apagar meus dados")
    client, team = texts_to(out, CLIENT_WA), texts_to(out, ADMIN)
    assert "Pedido de eliminação registrado (LGPD, art. 18, VI)" in client and "art. 7º, V" in client
    assert "com 30 dias de aviso (cláusula 11)" in client and "A equipe responde por aqui até 17/12/2026." in client
    assert "pediu a eliminação dos dados (LGPD, art. 18, VI)" in team and "Prazo: 17/12/2026" in team
    assert f"/lgpd {CNPJ_DIGITS} ok" in team

    again = h.send(CLIENT_WA, "apagar meus dados")  # repetido: mesmo pedido, sem novo aviso à equipe
    assert texts_to(again, ADMIN) == "" and "17/12/2026" in texts_to(again, CLIENT_WA)
    assert "1 pedido(s) de titular (LGPD) em aberto" in texts_to(h.send(ADMIN, "/status"), ADMIN)
    listing = texts_to(h.send(ADMIN, "/lgpd"), ADMIN)
    assert "nº 1 eliminação, de Fulano de Tal" in listing and "prazo 17/12/2026" in listing

    soon = texts_to(h.run_days(date(2026, 12, 14)), ADMIN)
    assert "vence em 17/12/2026 e segue sem resposta registrada" in soon
    late = texts_to(h.run_days(date(2026, 12, 18)), ADMIN)
    assert "venceu em 17/12/2026" in late and "vence em" not in late

    done = texts_to(h.send(ADMIN, f"/lgpd {CNPJ_DIGITS} ok expliquei a cláusula 11 por telefone"), ADMIN)
    assert "Resposta registrada: nº 1 (eliminação)." in done
    assert "Nenhum pedido de titular (LGPD) em aberto" in texts_to(h.send(ADMIN, "/lgpd"), ADMIN)
    assert "respondido em 18/12/2026" in texts_to(h.send(ADMIN, f"/lgpd {CNPJ_DIGITS}"), ADMIN)
    assert texts_to(h.run_days(date(2026, 12, 22)), ADMIN).count("LGPD") == 0


def test_terminated_client_sees_what_stays_and_until_when(h, tmp_path):
    activate(h, tmp_path)
    h.send(CLIENT_WA, data=pgdas(), filename="pgdas-outubro.pdf")
    terminate(h)
    out = h.send(CLIENT_WA, "Quero excluir meus dados")
    client, team = texts_to(out, CLIENT_WA), texts_to(out, ADMIN)
    gone = retention.cleanup_date(date(2026, 12, 2)).strftime("%d/%m/%Y")
    assert "Contrato encerrado em 02/12/2026" in client
    assert f"• cópias operacionais: 1 documento — saem em {gone}" in client
    assert "• texto do histórico de mensagens: " in client and "mensagens — ficam até 02/12/2031" in client
    assert "pode sair antes: a equipe responde por aqui até 17/12/2026." in client
    assert "Plano de guarda (cláusula 9.5)" in team and "cópias operacionais" in team


def test_declaration_and_correction_go_to_the_team_with_the_new_data(h, tmp_path):
    activate(h, tmp_path)
    out = h.send(CLIENT_WA, "DECLARAÇÃO COMPLETA")
    assert "sai por aqui até 17/12/2026" in texts_to(out, CLIENT_WA)
    assert f"/docs {CNPJ_DIGITS}" in texts_to(out, ADMIN)

    out = h.send(CLIENT_WA, "corrigir e-mail novo@empresa.com.br")
    assert "Pedido de correção registrado" in texts_to(out, CLIENT_WA)
    assert "novo@empresa.com.br" in texts_to(out, ADMIN)
    out = h.send(CLIENT_WA, "corrigir nome Fulano de Tal Souza")  # o dado certo também chega à equipe
    assert "Fulano de Tal Souza" in texts_to(out, ADMIN)
    items = privacy.requests_of(client_row(h))
    assert [(r["n"], r["tipo"]) for r in items] == [(1, privacy.DECLARATION), (2, privacy.CORRECTION)]
    assert "novo@empresa.com.br | corrigir nome Fulano de Tal Souza" in items[1]["texto"]

    assert "nº 2 (correção)" in texts_to(h.send(ADMIN, f"/lgpd {CNPJ_DIGITS} ok 2 e-mail e nome trocados"), ADMIN)
    still = privacy.requests_of(client_row(h))
    assert still[1]["resposta"]["nota"] == "e-mail e nome trocados" and not still[0].get("resposta")


def test_before_signing_the_signup_flow_keeps_erasure_and_correction(h):
    assert "Sem empresa cadastrada" in texts_to(h.send(NEW_WA, "lgpd"), NEW_WA)
    for text in ("Oi", CNPJ, "1", "Fulano de Tal"):
        h.send(CLIENT_WA, text)
    summary = texts_to(h.send(CLIENT_WA, "meus dados"), CLIENT_WA)
    assert "Se o contrato não for assinado, saem em" in summary and "Preparar e enviar o contrato" in summary
    assert "responda *APAGAR*" in texts_to(h.send(CLIENT_WA, "quero excluir meus dados"), CLIENT_WA)
    assert q(h, lambda s: s.scalar(select(Client.id))) is not None  # pedido amplo não apaga sem o APAGAR
    assert privacy.request_kind("corrigir nome") == privacy.CORRECTION
    assert not privacy.applies(client_row(h), privacy.CORRECTION)  # o cadastro tem o próprio "corrigir"
