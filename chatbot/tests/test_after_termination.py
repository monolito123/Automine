"""Cláusula 11.3: depois do encerramento, o robô segue faturando sozinho as economias implementadas até o fim da captura,
atende o cliente nas faturas e na medição e, quando não há mais nada a cobrar, só encaminha à equipe."""
from __future__ import annotations

import dataclasses
from datetime import date, timedelta

import pytest
from conftest import ADMIN, CLIENT_WA, sample_client
from sqlalchemy import func, select
from test_flow import CNPJ_DIGITS, activate, pgdas, q
from test_measurement import NEW, implemented_rate_cut, stone_month

from automine_bot.bot import retention, texts
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import Client, ClientStatus, Document, Invoice, Opportunity, OpportunityStatus

MDR = "OP-000900"  # implementada: captura de novembro e dezembro de 2026
ENERGY = "OP-000901"  # apresentada ao cliente e não aprovada (cláusula 6.3)


@pytest.fixture
def h(settings) -> Harness:
    return Harness(dataclasses.replace(settings, capture_months=2))  # captura curta: o fim cabe no teste


def make_client(h: Harness) -> None:
    """Cliente ativo sem passar pelo cadastro (mais rápido, quando o contrato não importa)."""
    with h.sv.db.session() as s:
        client, contact = sample_client()
        client.status = ClientStatus.ACTIVE
        s.add_all([client, contact])


def add_opp(h: Harness, code: str, start: str | None = None, notified: bool = True) -> None:
    """Economia implementada (com o início da captura) ou só apresentada ao cliente."""
    def add(s):
        client = s.scalar(select(Client))
        energy = start is None
        s.add(Opportunity(code=code, client_id=client.id, front="energia" if energy else "pagamentos",
                          kind="teste_energia" if energy else "mdr", dedupe_key=f"teste:{code}",
                          title="Trocar a tarifa de energia" if energy else "Reduzir as taxas da maquininha",
                          monthly_saving=1000.0, notified_at=h.now if notified else None,
                          status=OpportunityStatus.ESTIMATED if energy else OpportunityStatus.IMPLEMENTED,
                          approved_at=None if energy else h.now, implemented_at=None if energy else h.now,
                          evidence={} if energy else {"captura_inicio": start}, calculation=[], baseline={}))

    q(h, add)


def invoices(h: Harness) -> list[Invoice]:
    return q(h, lambda s: list(s.scalars(select(Invoice).order_by(Invoice.id))))


def documents(h: Harness) -> int:
    return q(h, lambda s: s.scalar(select(func.count(Document.id))))


def terminate(h: Harness) -> list:
    return h.send(ADMIN, f"/encerrar {CNPJ_DIGITS} cliente pediu a saída")


def test_capture_keeps_being_billed_until_it_ends(h, tmp_path):
    activate(h, tmp_path)
    add_opp(h, MDR, start="2026-11")
    add_opp(h, ENERGY)
    out = terminate(h)
    team, notice = texts_to(out, ADMIN), texts_to(out, CLIENT_WA)
    assert "encerrado e avisado pelo WhatsApp" in team and f"{MDR} até 12/2026" in team
    assert "foi encerrado em 02/12/2026" in notice
    assert f"• {MDR} Reduzir as taxas da maquininha: até 12/2026" in notice
    assert "implementadas até 02/12/2027 também geram comissão, mesmo as recusadas (cláusulas 6.3 e 11.3)" in notice
    assert "guardamos só o que comprova as comissões (cláusula 9.5)" in notice

    sent = h.run_days(date(2026, 12, 10))  # novembro: fatura no dia útil seguinte ao 5º dia útil de dezembro
    [inv] = invoices(h)
    assert (inv.period, inv.amount, inv.status) == ("2026-11", 250.0, "enviada")  # presumida (cl. 7.4), Prata 25%
    text = texts_to(sent, CLIENT_WA)
    assert "R$ 250,00" in text and "Contrato encerrado: esta fatura cobra as economias já implementadas" in text
    assert any(m.filename == f"Fatura-{inv.code}.pdf" for m in sent if m.to == CLIENT_WA)

    assert texts.TERMINATED_COLLECTING in texts_to(h.send(CLIENT_WA, "oi"), CLIENT_WA)
    assert inv.pix_payload in texts_to(h.send(CLIENT_WA, "pix"), CLIENT_WA)
    assert f"{inv.code} · 11/2026 · R$ 250,00 · em aberto" in texts_to(h.send(CLIENT_WA, "faturas"), CLIENT_WA)
    detail = texts_to(h.send(CLIENT_WA, f"detalhes {MDR}"), CLIENT_WA)
    assert "11/2026: R$ 1.000,00 (presumida, cláusula 7.4)" in detail
    assert f"Economias em captura: {MDR}." in texts_to(h.send(CLIENT_WA, "detalhes"), CLIENT_WA)
    assert any((m.filename or "").startswith("Contrato-") for m in h.send(CLIENT_WA, "contrato"))
    out = h.send(CLIENT_WA, "contesto a taxa nova só valeu no fim de novembro")
    assert "entrou em conciliação" in texts_to(out, CLIENT_WA) and "contestada" in texts_to(out, ADMIN)
    assert "confirmado" in texts_to(h.send(ADMIN, f"/pago {inv.code}"), CLIENT_WA)

    before = documents(h)
    out = h.send(CLIENT_WA, data=pgdas("11"), filename="pgdas-novembro.pdf")
    assert "Vou usar para medir a economia do mês (cláusula 7.3)" in texts_to(out, CLIENT_WA)
    assert documents(h) == before + 1
    h.human_reply(CLIENT_WA)  # a equipe falando pelo celular: o robô fica quieto, mas guarda o documento
    assert texts_to(h.send(CLIENT_WA, data=pgdas("10"), filename="pgdas-outubro.pdf"), CLIENT_WA) == ""
    assert documents(h) == before + 2
    with h.sv.db.session() as s:  # chegou depois do encerramento: prova de comissão, não cópia operacional
        batches = {b.code: b for b in retention.plan(s, s.scalar(select(Client)))}
        assert {d.kind for d in batches[retention.COMMISSION].docs} == {"pgdas"}
        assert retention.OPERATIONAL not in batches

    h.run_days(date(2027, 1, 12))  # dezembro, o último mês da captura
    inv = invoices(h)[-1]
    assert (inv.period, inv.amount) == ("2026-12", 250.0)
    h.send(ADMIN, f"/pago {inv.code}")

    h.run_days(date(2027, 2, 12))
    assert len(invoices(h)) == 2  # captura encerrada e tudo pago: nada mais a faturar
    assert texts_to(h.send(CLIENT_WA, "faturas"), CLIENT_WA) == texts.TERMINATED
    before = documents(h)
    assert texts_to(h.send(CLIENT_WA, data=pgdas("12"), filename="pgdas-dezembro.pdf"), CLIENT_WA) == texts.TERMINATED
    assert documents(h) == before


def test_overdue_invoice_after_termination_warns_of_protest(h):
    make_client(h)
    add_opp(h, MDR, start="2026-11")
    terminate(h)
    h.run_days(date(2026, 12, 10))
    [inv] = invoices(h)
    sent = h.run_days(inv.due_date + timedelta(days=20))  # 15 dias caem no Ano-Novo: a rotina roda no dia útil seguinte
    text = texts_to(sent, CLIENT_WA)
    assert "protesto da duplicata" in text and "(cláusulas 8.4 e 8.5)" in text and "suspender" not in text
    team = next(m.text for m in sent if m.to == ADMIN and "dias de atraso" in (m.text or ""))
    assert "contrato encerrado. Avalie o protesto da duplicata (cláusula 8.4)" in team and "/bloquear" not in team


def test_statement_sent_after_termination_is_measured_and_invoiced(h, tmp_path):
    mdr = implemented_rate_cut(h, tmp_path)  # Stone reduziu as taxas a partir de novembro
    terminate(h)
    out = h.send(CLIENT_WA, data=stone_month(2026, 11, {"debito": 600, "credito_vista": 600, "credito_2a6": 300}, NEW),
                 filename="vendas-stone-2026-11.csv")
    text = texts_to(out, CLIENT_WA)
    assert "Vou usar para medir a economia do mês" in text
    assert "Economia medida nos seus documentos" in text and "R$ 448,20" in text
    h.run_days(date(2026, 12, 10))
    [inv] = invoices(h)
    item = inv.details["itens"][0]
    assert (item["op"], item["metodo"], item["economia"]) == (mdr.code, "medida", 448.2)
    assert inv.amount == pytest.approx(112.05)  # plano Prata, 25%


def test_without_capture_only_the_team_answers_until_a_presented_economy_is_implemented(h):
    make_client(h)
    add_opp(h, ENERGY)
    add_opp(h, "OP-000902", notified=False)  # nunca chegou ao cliente: fora da cláusula 6.3
    out = terminate(h)
    assert "Nenhuma economia em captura: não há mais faturas a emitir." in texts_to(out, ADMIN)
    notice = texts_to(out, CLIENT_WA)
    assert "período de captura" not in notice and "mesmo as recusadas (cláusulas 6.3 e 11.3)" in notice

    assert texts_to(h.send(CLIENT_WA, "faturas"), CLIENT_WA) == texts.TERMINATED
    before = documents(h)
    assert texts_to(h.send(CLIENT_WA, data=pgdas(), filename="pgdas.pdf"), CLIENT_WA) == texts.TERMINATED
    assert documents(h) == before
    out = h.send(CLIENT_WA, "quero falar com um especialista")
    assert texts.ASK_SPECIALIST in texts_to(out, CLIENT_WA) and "contrato encerrado" in texts_to(out, ADMIN)

    h.run_days(date(2027, 1, 12))
    assert invoices(h) == []
    assert "só gera comissão a economia apresentada" in texts_to(h.send(ADMIN, "/implementado OP-000902 2027-01"), ADMIN)
    assert "captura de 2 meses a partir de 01/2027" in texts_to(h.send(ADMIN, f"/implementado {ENERGY} 2027-01"), ADMIN)
    h.run_days(date(2027, 2, 12))  # o cliente implementou sozinho em janeiro: a cobrança volta (cláusula 11.3-b)
    [inv] = invoices(h)
    assert (inv.period, inv.amount) == ("2027-01", 250.0)


def test_presented_economy_implemented_after_twelve_months_is_refused(h):
    make_client(h)
    add_opp(h, ENERGY)
    terminate(h)
    h.goto(date(2028, 1, 10))
    reply = texts_to(h.send(ADMIN, f"/implementado {ENERGY} 2028-01"), ADMIN)
    assert "encerrado desde 02/12/2026" in reply and "implementada até 02/12/2027" in reply
    status = q(h, lambda s: s.scalar(select(Opportunity.status).where(Opportunity.code == ENERGY)))
    assert status == OpportunityStatus.ESTIMATED
