"""Jornada completa pelo robô em memória (sem WhatsApp, sem rede, sem IA paga).

Cadastro → contrato → assinatura gov.br (cadeia de teste) → documentos → economias → validação humana → aprovação →
implementação → fatura com PIX → pendências mensais, suspensão e liberação. Mais os comandos do administrador.
"""
from __future__ import annotations

from datetime import date, datetime

import pytest
from conftest import ADMIN, CLIENT_CPF, CLIENT_WA, FIXTURES
from sqlalchemy import select

from automine_bot.bot import onboarding, texts
from automine_bot.bot.router import handle_event
from automine_bot.devtools.harness import Harness, text_pdf, texts_to
from automine_bot.models import (Client, ClientStatus, Contact, Contract, Document, Invoice, Obligation, Opportunity,
                                 OpportunityStatus, Realization, Reference)
from automine_bot.pix import crc16

CNPJ = "11.222.333/0001-81"
CNPJ_DIGITS = "11222333000181"
OTHER_WA = "5511977776666"


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def q(h: Harness, fn):
    with h.sv.db.session() as s:
        return fn(s)


def client_row(h: Harness) -> Client:
    return q(h, lambda s: s.scalar(select(Client).where(Client.cnpj == CNPJ_DIGITS)))


def onboard(h: Harness, wa: str = CLIENT_WA, name: str = "Fulano de Tal", cpf: str = CLIENT_CPF):
    """Conversa de cadastro até o contrato; devolve a mensagem com o PDF."""
    for text in ("Oi", CNPJ, "1", name, cpf, "pular", "2"):
        h.send(wa, text)
    out = h.send(wa, "1")
    return next(m for m in out if m.is_file)


def activate(h: Harness, tmp_path, wa: str = CLIENT_WA):
    pdf = onboard(h, wa)
    signed = h.sign_as(h.file_bytes(pdf), "Fulano de Tal", CLIENT_CPF, tmp_path)
    return h.send(wa, data=signed, filename="contrato-assinado.pdf")


def pgdas(month: str = "10") -> bytes:
    return text_pdf((FIXTURES / "pgdas_2026_10.txt").read_text().replace("10/2026", f"{month}/2026"))


def das(month_name: str = "Outubro", month: str = "10") -> bytes:
    text = (FIXTURES / "das_2026_10.txt").read_text().replace("Outubro/2026", f"{month_name}/2026")
    return text_pdf(text.replace("/11/2026", f"/{int(month) + 1:02d}/2026"))


# --------------------------------------------------------------------------- cadastro e contrato

def test_onboarding_and_govbr_signature_activate_the_client(h, tmp_path):
    assert "CNPJ" in texts_to(h.send(CLIENT_WA, "Oi"), CLIENT_WA)
    assert "Encontrei: *EMPRESA TESTE 11222333 LTDA*" in texts_to(h.send(CLIENT_WA, CNPJ), CLIENT_WA)
    assert "nome completo" in texts_to(h.send(CLIENT_WA, "1"), CLIENT_WA)  # regime já veio da consulta
    assert "CPF" in texts_to(h.send(CLIENT_WA, "Fulano de Tal"), CLIENT_WA)
    assert "não parece válido" in texts_to(h.send(CLIENT_WA, "123.456.789-00"), CLIENT_WA)
    assert "e-mail" in texts_to(h.send(CLIENT_WA, CLIENT_CPF), CLIENT_WA)
    assert "modelo de comissão" in texts_to(h.send(CLIENT_WA, "fulano@exemplo.com.br"), CLIENT_WA)
    summary = texts_to(h.send(CLIENT_WA, "prata"), CLIENT_WA)
    assert "Prata (25%)" in summary and "***.982.247-**" in summary
    out = h.send(CLIENT_WA, "1")
    pdf = next(m for m in out if m.is_file)
    assert pdf.filename == "Contrato-Automine-AM-2026-000001.pdf"
    assert h.file_bytes(pdf)[:5] == b"%PDF-"
    assert "assinador.iti.br" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.AWAITING_SIGNATURE

    assert "nível" in texts_to(h.send(CLIENT_WA, "2"), CLIENT_WA).lower()
    assert "arquivo PDF" in texts_to(h.send(CLIENT_WA, data=b"\x89PNG....", filename="foto.png"), CLIENT_WA)

    signed = h.sign_as(h.file_bytes(pdf), "Fulano de Tal", CLIENT_CPF, tmp_path)
    out = h.send(CLIENT_WA, data=signed, filename="Contrato-assinado.pdf")
    client_msgs = texts_to(out, CLIENT_WA)
    assert "Contrato validado!" in client_msgs and "Diagnóstico inicial" in client_msgs and "*Menu*" in client_msgs
    admin_msgs = [m for m in out if m.to == ADMIN]
    assert any("Cliente ativo" in str(m) and "VALIDADA" in str(m) for m in admin_msgs)
    assert any(m.is_file and m.filename.endswith("-assinado.pdf") for m in admin_msgs)
    assert client_row(h).status == ClientStatus.ACTIVE
    contract = q(h, lambda s: s.scalar(select(Contract)))
    assert contract.status == "validado" and contract.validation["nivel"] == "validada"
    assert contract.signer_cpf == CLIENT_CPF


def test_signature_by_another_person_waits_for_admin(h, tmp_path):
    pdf = onboard(h)
    signed = h.sign_as(h.file_bytes(pdf), "Beltrano Silva", "11144477735", tmp_path)
    out = h.send(CLIENT_WA, data=signed, filename="assinado.pdf")
    assert "conferindo a assinatura" in texts_to(out, CLIENT_WA)
    assert f"/ativar {CNPJ_DIGITS}" in texts_to(out, ADMIN)
    assert "em conferência" in texts_to(h.send(CLIENT_WA, "oi"), CLIENT_WA)

    out = h.send(ADMIN, f"/ativar {CNPJ_DIGITS}")
    assert "Contrato validado!" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.ACTIVE


def test_signed_file_of_another_document_is_refused(h, tmp_path):
    onboard(h)
    signed = h.sign_as(text_pdf("Outro documento qualquer " * 20), "Fulano de Tal", CLIENT_CPF, tmp_path)
    out = h.send(CLIENT_WA, data=signed, filename="assinado.pdf")
    assert "não consegui aceitar a assinatura" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.AWAITING_SIGNATURE
    assert q(h, lambda s: s.scalar(select(Contract))).status == "enviado"


def test_admin_can_reject_a_signature(h, tmp_path):
    pdf = onboard(h)
    signed = h.sign_as(h.file_bytes(pdf), "Beltrano Silva", "11144477735", tmp_path)
    h.send(CLIENT_WA, data=signed, filename="assinado.pdf")
    out = h.send(ADMIN, f"/recusar {CNPJ_DIGITS} assinado por pessoa sem poderes de representação")
    assert "não pôde aceitar" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.AWAITING_SIGNATURE


# --------------------------------------------------------------------------- documentos, análise e negociação

def test_documents_analysis_validation_and_tacit_approval(h, tmp_path):
    activate(h, tmp_path)
    for msg in (h.send_file(CLIENT_WA, FIXTURES / "maquininha_stone.csv", filename="vendas-stone.csv"),
                h.send_file(CLIENT_WA, FIXTURES / "nfe_compra.xml"),
                h.send(CLIENT_WA, data=pgdas(), filename="PGDAS-10-2026.pdf"),
                h.send(CLIENT_WA, data=das(), filename="DAS.pdf"),
                h.send(CLIENT_WA, data=text_pdf((FIXTURES / "energia_2026_10.txt").read_text()), filename="luz.pdf")):
        assert "✅" in texts_to(msg, CLIENT_WA)
    assert "já tinha chegado" in texts_to(h.send_file(CLIENT_WA, FIXTURES / "nfe_compra.xml"), CLIENT_WA)

    h.advance(seconds=5)
    h.tick()
    assert "Encontrei" not in texts_to(h.outbox(), CLIENT_WA)  # espera mais arquivos antes de analisar
    h.advance(seconds=60)
    h.tick()
    out = h.outbox()
    report = texts_to(out, CLIENT_WA)
    assert "Encontrei" in report and "OP-0000" in report
    assert "economia(s) encontrada(s)" in texts_to(out, ADMIN)

    opps = q(h, lambda s: list(s.scalars(select(Opportunity))))
    mdr = next(o for o in opps if o.kind == "mdr")
    assert mdr.status == OpportunityStatus.IN_VALIDATION  # depende de negociação: vai para a equipe

    out = h.send(ADMIN, f"/proposta {mdr.code} debito=0,99 vista=2,49 2a6=2,99 7a12=3,49 Stone reduziu")
    assert "validada pela equipe" in texts_to(out, CLIENT_WA) and "cláusula 6.2" in texts_to(out, CLIENT_WA)
    mdr = q(h, lambda s: s.get(Opportunity, mdr.id))
    assert mdr.status == OpportunityStatus.VALIDATED and mdr.validated_monthly > 0
    assert any("Débito" in line for line in mdr.calculation)
    assert "Memória de cálculo" in texts_to(h.send(CLIENT_WA, f"DETALHES {mdr.code}"), CLIENT_WA)

    other = next(o for o in opps if o.status == OpportunityStatus.ESTIMATED)
    assert "não vamos seguir" in texts_to(h.send(CLIENT_WA, f"RECUSO {other.code}"), CLIENT_WA)
    assert q(h, lambda s: s.get(Opportunity, other.id)).status == OpportunityStatus.DISCARDED

    deadline = date.fromisoformat(mdr.evidence["validacao"]["prazo_aprovacao"])
    sent = h.run_days(deadline)
    assert q(h, lambda s: s.get(Opportunity, mdr.id)).status == OpportunityStatus.VALIDATED  # ainda no prazo
    sent = h.run_days(date.fromordinal(deadline.toordinal() + 3))
    assert "foi aprovada (cláusula 6.2" in texts_to(sent, CLIENT_WA)
    mdr = q(h, lambda s: s.get(Opportunity, mdr.id))
    assert mdr.status == OpportunityStatus.APPROVED and mdr.evidence["aprovacao"]["forma"].startswith("tácita")

    out = h.send(ADMIN, f"/implementado {mdr.code} 2026-12")
    assert "Economia implementada" in texts_to(out, CLIENT_WA)
    mdr = q(h, lambda s: s.get(Opportunity, mdr.id))
    assert mdr.status == OpportunityStatus.IMPLEMENTED and mdr.evidence["captura_inicio"] == "2026-12"


def test_client_approves_and_sees_economies(h, tmp_path):
    activate(h, tmp_path)
    h.send(CLIENT_WA, data=das(), filename="DAS.pdf")  # DAS com multa: economia imediata
    h.advance(seconds=60)
    h.tick()
    report = texts_to(h.outbox(), CLIENT_WA)
    assert "Multas e juros" in report
    out = h.send(CLIENT_WA, "aprovo")
    assert "*Aprovado!*" in texts_to(out, CLIENT_WA)
    assert "Cliente aprovou" in texts_to(out, ADMIN)
    assert "Implementadas" not in texts_to(h.send(CLIENT_WA, "2"), CLIENT_WA)
    assert "aprovada" in texts_to(h.send(CLIENT_WA, "minhas economias"), CLIENT_WA).lower()


# --------------------------------------------------------------------------- faturamento

def _implemented_opportunity(h: Harness, monthly: float = 1000.0, start: str = "2026-12") -> str:
    def add(s):
        client = s.scalar(select(Client))
        opp = Opportunity(code="OP-000900", client_id=client.id, front="pagamentos", kind="mdr", dedupe_key="teste:mdr",
                          title="Reduzir as taxas da maquininha", monthly_saving=monthly, status=OpportunityStatus.IMPLEMENTED,
                          implemented_at=h.now, evidence={"captura_inicio": start}, calculation=[], baseline={})
        s.add(opp)
        return opp.code

    return q(h, add)


def test_monthly_invoice_with_pix_contest_cancel_reissue_and_payment(h, tmp_path):
    activate(h, tmp_path)
    _implemented_opportunity(h)
    h.send(ADMIN, f"/dispensar {CNPJ_DIGITS} guias")  # foco no faturamento
    h.send(ADMIN, f"/dispensar {CNPJ_DIGITS} faturamento")
    sent = h.run_days(date(2027, 1, 11))  # 5º dia útil de janeiro = 08/01; fatura no dia útil seguinte
    pdf = next(m for m in sent if m.is_file and m.to == CLIENT_WA)
    assert pdf.filename == "Fatura-FAT-2027-000001.pdf" and h.file_bytes(pdf)[:5] == b"%PDF-"
    text = texts_to(sent, CLIENT_WA)
    assert "R$ 250,00" in text and "CONTESTO" in text
    payload = next(m.text for m in sent if m.to == CLIENT_WA and (m.text or "").startswith("000201"))
    assert crc16(payload[:-4]) == payload[-4:] and "250.00" in payload

    assert payload in texts_to(h.send(CLIENT_WA, "pix"), CLIENT_WA)
    out = h.send(CLIENT_WA, "contesto a taxa nova só começou no meio de dezembro")
    assert "conciliação" in texts_to(out, CLIENT_WA) and "contestada" in texts_to(out, ADMIN)

    out = h.send(ADMIN, "/cancelar FAT-2027-1 economia de dezembro foi parcial")
    assert "cancelada" in texts_to(out, CLIENT_WA)
    out = h.send(ADMIN, "/realizado OP-900 600 2026-12 medido no extrato de dezembro")
    assert "R$ 600,00" in texts_to(out, ADMIN)
    out = h.send(ADMIN, f"/fatura {CNPJ_DIGITS} 2026-12")
    assert "R$ 150,00" in texts_to(out, CLIENT_WA)
    inv = q(h, lambda s: s.scalar(select(Invoice)))
    assert inv.code == "FAT-2027-000002" and inv.amount == 150.0 and len(inv.details["canceladas"]) == 1
    real = q(h, lambda s: s.scalar(select(Realization)))
    assert real.method == "medida" and real.invoice_id == inv.id

    out = h.send(ADMIN, "/pago FAT-2027-2")
    assert "confirmado" in texts_to(out, CLIENT_WA)
    assert q(h, lambda s: s.scalar(select(Invoice))).status == "paga"


def test_overdue_invoice_reminders(h, tmp_path):
    activate(h, tmp_path)
    _implemented_opportunity(h)
    for req in ("guias", "faturamento"):
        h.send(ADMIN, f"/dispensar {CNPJ_DIGITS} {req}")
    h.run_days(date(2027, 1, 11))
    inv = q(h, lambda s: s.scalar(select(Invoice)))
    sent = h.run_days(date.fromordinal(inv.due_date.toordinal() + 16))
    text = texts_to(sent, CLIENT_WA)
    assert text.count(f"A fatura {inv.code}") >= 2 and "cláusula 8.5" in text
    assert "dias de atraso" in texts_to(sent, ADMIN)
    assert q(h, lambda s: s.scalar(select(Invoice))).status == "vencida"


# --------------------------------------------------------------------------- pendências mensais

def test_missing_monthly_documents_lock_and_unlock(h, tmp_path):
    activate(h, tmp_path)
    sent = h.run_days(date(2027, 1, 7))
    assert "📅 Lembrete" in texts_to(sent, CLIENT_WA)
    sent = h.run_days(date(2027, 1, 8))
    assert "Hoje é o último dia" in texts_to(sent, CLIENT_WA)
    sent = h.run_days(date(2027, 1, 11))
    assert "Notificação — documentos em atraso" in texts_to(sent, CLIENT_WA)
    sent = h.run_days(date(2027, 1, 18))
    assert "⛔ *Atendimento suspenso*" in texts_to(sent, CLIENT_WA)
    assert client_row(h).status == ClientStatus.LOCKED

    assert "suspenso" in texts_to(h.send(CLIENT_WA, "2"), CLIENT_WA)
    assert texts.ASK_SPECIALIST in texts_to(h.send(CLIENT_WA, "6"), CLIENT_WA)

    out = h.send(CLIENT_WA, data=pgdas("11"), filename="PGDAS-11-2026.pdf")  # declarado em dezembro
    assert "pendência do mês cumprida" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.LOCKED
    out = h.send(CLIENT_WA, data=das("Novembro", "11"), filename="DAS-11-2026.pdf")  # pago em dezembro
    assert "Acesso liberado" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.ACTIVE
    pending = q(h, lambda s: list(s.scalars(select(Obligation).where(Obligation.status == "pendente"))))
    assert pending == []


def test_manual_lock_is_not_released_by_documents(h, tmp_path):
    activate(h, tmp_path)
    h.send(ADMIN, f"/bloquear {CNPJ_DIGITS} pagamento em atraso")
    assert client_row(h).status == ClientStatus.LOCKED
    h.send(CLIENT_WA, data=pgdas("11"), filename="PGDAS.pdf")
    assert client_row(h).status == ClientStatus.LOCKED
    out = h.send(ADMIN, f"/desbloquear {CNPJ_DIGITS}")
    assert "Acesso liberado" in texts_to(out, CLIENT_WA)
    assert client_row(h).status == ClientStatus.ACTIVE


# --------------------------------------------------------------------------- administrador

def test_admin_commands(h, tmp_path):
    activate(h, tmp_path)
    assert "/validar" in texts_to(h.send(ADMIN, "/ajuda"), ADMIN)
    assert "Clientes" in texts_to(h.send(ADMIN, "/status"), ADMIN)
    assert "#1" in texts_to(h.send(ADMIN, "/clientes ativos"), ADMIN)
    assert "11.222.333/0001-81" in texts_to(h.send(ADMIN, f"/cliente {CNPJ_DIGITS}"), ADMIN)
    assert "contrato_assinado" in texts_to(h.send(ADMIN, f"/docs {CNPJ_DIGITS}"), ADMIN)
    assert any(m.is_file for m in h.send(ADMIN, "/doc 1"))
    assert any(m.is_file for m in h.send(ADMIN, f"/contrato {CNPJ_DIGITS}"))
    assert "taxa_alvo.debito" in texts_to(h.send(ADMIN, "/ref taxa_alvo"), ADMIN)
    h.send(ADMIN, "/ref taxa_alvo.debito 0,95 proposta Stone dez/26")
    ref = q(h, lambda s: s.scalar(select(Reference).where(Reference.category == "taxa_alvo", Reference.key == "debito")))
    assert ref.value == 0.95 and ref.source == "proposta Stone dez/26"
    assert "IA paga: desligada" in texts_to(h.send(ADMIN, "/custos"), ADMIN)
    assert "Olá do time" in texts_to(h.send(ADMIN, f"/msg {CNPJ_DIGITS} Olá do time Automine"), CLIENT_WA)
    assert "Não conheço o comando" in texts_to(h.send(ADMIN, "/xyz"), ADMIN)
    assert "/ajuda" in texts_to(h.send(ADMIN, "bom dia"), ADMIN)
    assert "⚠️" in texts_to(h.send(ADMIN, "/validar OP-999"), ADMIN)
    assert "⚠️" in texts_to(h.send(ADMIN, "/cliente 99.999.999/0001-91"), ADMIN)

    h.send(ADMIN, f"/pausar {CLIENT_WA} 2")
    assert h.send(CLIENT_WA, "oi") == []
    h.send(ADMIN, f"/retomar {CLIENT_WA}")
    assert "*Menu*" in texts_to(h.send(CLIENT_WA, "oi"), CLIENT_WA)

    h.send(ADMIN, f"/exigir {CNPJ_DIGITS} energia")
    h.send(ADMIN, f"/dispensar {CNPJ_DIGITS} guias")
    reqs = client_row(h).profile["requirements"]
    assert "conta_energia" in reqs and "guias_impostos" not in reqs

    doc_pdf = text_pdf("Relatório interno sem formato conhecido " * 10)
    out = h.send(ADMIN, f"/anexar {CNPJ_DIGITS} conta_energia 2026-12", data=doc_pdf, filename="conta-dez.pdf")
    assert "Anexado" in texts_to(out, ADMIN)
    doc_id = q(h, lambda s: max(d.id for d in s.scalars(select(Document))))
    out = h.send(ADMIN, f"/doc {doc_id} tipo conta_energia 2026-12")
    assert "confirmado como conta_energia" in texts_to(out, ADMIN)


def test_admin_self_chat_and_digest(h, tmp_path):
    activate(h, tmp_path)
    me = "5511911468446"
    h.sv.state["me"] = me
    assert "Clientes" in texts_to(h.send(me, "/status", self_chat=True), me)
    h.send(CLIENT_WA, "especialista")  # urgente: vai na hora
    h.send(ADMIN, f"/msg {CNPJ_DIGITS} teste")
    out = h.send(ADMIN, "/resumo")
    assert "Resumo" in texts_to(out, ADMIN) or "Nenhum aviso" in texts_to(out, ADMIN)


def test_human_reply_pauses_the_bot(h, tmp_path):
    activate(h, tmp_path)
    h.human_reply(CLIENT_WA)
    assert h.send(CLIENT_WA, "oi, tudo bem?") == []
    h.advance(minutes=h.sv.settings.human_pause_minutes + 1)
    assert "*Menu*" in texts_to(h.send(CLIENT_WA, "oi"), CLIENT_WA)


def test_second_number_is_linked_by_admin(h, tmp_path):
    activate(h, tmp_path)
    h.send(OTHER_WA, "oi")
    out = h.send(OTHER_WA, CNPJ)
    assert "outro número" in texts_to(out, OTHER_WA)
    assert f"/vincular {OTHER_WA} {CNPJ_DIGITS}" in texts_to(out, ADMIN)
    out = h.send(ADMIN, f"/vincular {OTHER_WA} {CNPJ_DIGITS}")
    assert "Acesso autorizado" in texts_to(out, OTHER_WA)
    assert "Ainda não encontrei" in texts_to(h.send(OTHER_WA, "2"), OTHER_WA)
    contact = q(h, lambda s: s.scalar(select(Contact).where(Contact.wa_id == OTHER_WA)))
    assert contact.client_id == client_row(h).id and not contact.is_primary


# --------------------------------------------------------------------------- robustez

def test_duplicate_events_are_ignored(h):
    payload = {"event": "message", "id": "ABC123", "from": CLIENT_WA, "type": "text", "text": "oi"}
    handle_event(h.sv, payload)
    assert h.outbox()
    handle_event(h.sv, payload)
    assert h.outbox() == []


def test_errors_reach_the_client_and_the_team(h, monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("falha simulada")

    monkeypatch.setattr(onboarding, "handle", boom)
    out = h.send(CLIENT_WA, "oi")
    assert texts.ERROR in texts_to(out, CLIENT_WA)
    assert "falha simulada" in texts_to(out, ADMIN)


def test_audio_and_unsupported_messages(h):
    assert texts.AUDIO in texts_to(h.send(CLIENT_WA, kind="audio"), CLIENT_WA)
    assert texts.UNSUPPORTED in texts_to(h.send(CLIENT_WA, "stickerMessage", kind="unsupported"), CLIENT_WA)


# --------------------------------------------------------------------------- servidor HTTP

def test_http_inbound_endpoint(settings):
    import time

    from fastapi.testclient import TestClient

    from automine_bot.app import create_app
    from automine_bot.models import OutboxMessage
    from automine_bot.transport import FakeTransport

    app = create_app(settings, transport=FakeTransport(), run_background=False)
    with TestClient(app) as client:
        assert client.post("/internal/whatsapp/inbound", json={}).status_code == 401
        r = client.post("/internal/whatsapp/inbound", headers={"x-gateway-token": settings.gateway_token},
                        json={"event": "message", "id": "HTTP1", "from": CLIENT_WA, "type": "text", "text": "oi"})
        assert r.status_code == 202
        sv = app.state.sv
        deadline = time.time() + 10
        texts_out: list[str] = []
        while time.time() < deadline and not texts_out:
            with sv.db.session() as s:
                texts_out = [m.text for m in s.scalars(select(OutboxMessage).where(OutboxMessage.wa_id == CLIENT_WA))]
            time.sleep(0.05)
        assert any("CNPJ" in (t or "") for t in texts_out)
        health = client.get("/health").json()
        assert health["ok"] is True


def test_harness_clock_is_used(h):
    assert h.sv.now() == datetime(2026, 12, 2, 13, 0)
    assert h.sv.today() == date(2026, 12, 2)
