"""Cláusula 9.5: documentos de cliente encerrado saem no prazo, com aviso, guardando o que prova comissões."""
from __future__ import annotations

from datetime import date, datetime, timedelta

import pytest
from conftest import ADMIN, CLIENT_CNPJ, sample_client
from sqlalchemy import select

from automine_bot.analysis.findings import FRONTS
from automine_bot.bot import retention
from automine_bot.calendar_br import is_business_day
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.documents.kinds import KINDS
from automine_bot.models import AuditLog, Client, ClientStatus, Document, Invoice, Opportunity, OpportunityStatus
from automine_bot.transport import queue_document

TERMINATED = date(2026, 12, 2)  # o harness começa nesse dia, 10h em Brasília


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def make_client(h: Harness, status: str = ClientStatus.ACTIVE) -> int:
    with h.sv.db.session() as s:
        client, contact = sample_client()
        client.status = status
        s.add_all([client, contact])
        s.flush()
        return client.id


def add_doc(h: Harness, client_id: int, kind: str, competence: str = "2026-10", received: datetime | None = None) -> int:
    data = f"{kind} {competence} {datetime.now().timestamp()}".encode()
    path, digest = h.sv.storage.put(data, "docs")
    with h.sv.db.session() as s:
        doc = Document(client_id=client_id, kind=kind, competence=competence, filename=f"{kind}-joao-silva.pdf",
                       mime="application/pdf", size=len(data), sha256=digest, storage_path=path, status="processado",
                       extracted={"valor": 123.45}, summary=f"{kind} lido", source="teste",
                       created_at=received or h.now - timedelta(days=20))  # antes do encerramento (relógio do harness)
        s.add(doc)
        s.flush()
        return doc.id


def add_opp(h: Harness, client_id: int, front: str, status: str, notified: bool = True) -> None:
    with h.sv.db.session() as s:
        n = s.query(Opportunity).count() + 1
        s.add(Opportunity(code=f"OP-{n:06d}", client_id=client_id, front=front, kind=f"teste_{front}",
                          dedupe_key=f"{front}:{n}", title=f"Economia {front}", monthly_saving=100.0, status=status,
                          notified_at=h.now if notified else None,
                          approved_at=h.now if status in (OpportunityStatus.APPROVED, OpportunityStatus.IMPLEMENTED) else None,
                          implemented_at=h.now if status == OpportunityStatus.IMPLEMENTED else None))


def doc(h: Harness, doc_id: int) -> Document:
    with h.sv.db.session() as s:
        d = s.get(Document, doc_id)
        s.expunge(d)
        return d


def business_day_on_or_before(d: date) -> date:
    while not is_business_day(d):
        d -= timedelta(days=1)
    return d


@pytest.fixture
def scenario(h):
    """Cliente com economia aprovada nas maquininhas, economia apresentada na energia e nada nos bancos.

    Aprovada e não implementada: sem captura, não há fatura depois do encerramento (essa parte está em
    test_after_termination.py) e o prazo das provas de comissão conta do término."""
    cid = make_client(h)
    add_opp(h, cid, "pagamentos", OpportunityStatus.APPROVED)
    add_opp(h, cid, "energia", OpportunityStatus.ESTIMATED)  # apresentada, não aprovada
    add_opp(h, cid, "bancos", OpportunityStatus.ESTIMATED, notified=False)  # nunca chegou ao cliente
    ids = {kind: add_doc(h, cid, kind) for kind in ("contrato_assinado", "extrato_maquininha", "taxas_contratadas",
                                                     "conta_energia", "extrato_bancario", "pgdas", "outro")}
    return cid, ids


def test_every_document_kind_and_front_has_a_rule():
    classified = {k for kinds in retention.FRONT_KINDS.values() for k in kinds}
    assert set(KINDS) - classified == {"outro", "contrato_assinado"}  # tipo novo precisa dizer a que frente serve
    assert set(retention.FRONT_KINDS) == set(FRONTS)


def test_cleanup_is_within_30_days_on_a_business_day():
    for start in (date(2026, 12, 2), date(2027, 2, 3), date(2027, 3, 5), date(2027, 10, 2)):
        end = retention.cleanup_date(start)
        assert is_business_day(end) and 23 <= (end - start).days <= 30


def test_terminating_shows_what_stays_and_what_goes(h, scenario):
    reply = texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    cleanup = retention.cleanup_date(TERMINATED)
    assert "*Documentos (cláusula 9.5)*" in reply
    assert "contrato assinado: 1 documento — ficam (registro da Automine)" in reply
    assert "provas de comissão (linha de base e medição): 2 documentos — ficam até 02/12/2031" in reply
    assert "economias apresentadas (cláusula 6.3): 1 documento — ficam até 02/12/2027" in reply
    assert f"cópias operacionais: 3 documentos — saem em {cleanup:%d/%m/%Y}" in reply
    assert f"/guardar {CLIENT_CNPJ} <motivo>" in reply


def test_operational_copies_go_within_30_days_after_a_notice(h, scenario):
    cid, ids = scenario
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    cleanup = retention.cleanup_date(TERMINATED)
    sent = h.run_days(cleanup - timedelta(days=1))
    notices = [m.text for m in sent if m.to == ADMIN and m.text and "cláusula 9.5" in m.text]
    assert any(f"Em {cleanup:%d/%m/%Y} saem 3 documentos (cópias operacionais)" in t for t in notices)
    assert doc(h, ids["outro"]).status == "processado"  # o aviso vem antes; nada saiu ainda
    with h.sv.db.session() as s:
        when = s.scalar(select(AuditLog.created_at).where(AuditLog.action == "documentos_eliminados"))
    assert when is None

    h.run_days(cleanup)
    for kind in ("extrato_bancario", "pgdas", "outro"):  # sem economia apresentada: sai
        gone = doc(h, ids[kind])
        assert gone.status == retention.DELETED and gone.extracted == {} and gone.filename is None
        assert gone.storage_path == "" and gone.summary.startswith(f"Eliminado em {cleanup:%d/%m/%Y} (cláusula 9.5)")
        assert gone.sha256 and gone.kind == kind and gone.competence == "2026-10"  # o registro fica para a auditoria
    for kind in ("contrato_assinado", "extrato_maquininha", "taxas_contratadas", "conta_energia"):
        kept = doc(h, ids[kind])
        assert kept.status == "processado" and h.sv.storage.get(kept.storage_path)
    with h.sv.db.session() as s:
        row = s.scalar(select(AuditLog).where(AuditLog.action == "documentos_eliminados"))
        assert row.details["grupo"] == "operacionais" and sorted(row.details["documentos"]) == sorted(
            ids[k] for k in ("extrato_bancario", "pgdas", "outro"))


def test_the_file_itself_is_deleted(h, scenario):
    cid, ids = scenario
    path = doc(h, ids["outro"]).storage_path
    assert (h.sv.storage.root / path).exists()
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    h.run_days(retention.cleanup_date(TERMINATED))
    assert not (h.sv.storage.root / path).exists()


def test_presented_savings_stay_12_months_and_commission_proof_5_years(h, scenario):
    cid, ids = scenario
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    for until, kinds in ((date(2027, 12, 2), ("conta_energia",)),
                         (date(2031, 12, 2), ("extrato_maquininha", "taxas_contratadas"))):
        h.goto(business_day_on_or_before(until - timedelta(days=3)))
        h.tick()
        assert all(doc(h, ids[k]).status == "processado" for k in kinds)
        notice = texts_to(h.outbox(), ADMIN)  # resumo do dia para a equipe
        assert f"Em {until:%d/%m/%Y} saem" in notice
        h.goto(until + timedelta(days=7))
        h.tick()
        assert all(doc(h, ids[k]).status == retention.DELETED for k in kinds)
    assert doc(h, ids["contrato_assinado"]).status == "processado"  # o contrato fica


def test_open_invoice_holds_commission_proof(h, scenario):
    cid, ids = scenario
    with h.sv.db.session() as s:
        s.add(Invoice(code="FAT-2026-000001", client_id=cid, period="2026-11", amount=50.0, status="vencida",
                      due_date=date(2026, 12, 10), created_at=datetime(2026, 12, 1, 15, 0)))  # sem relógio real
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    reply = texts_to(h.send(ADMIN, f"/guardar {CLIENT_CNPJ}"), ADMIN)
    assert "provas de comissão (linha de base e medição): 2 documentos — ficam (fatura em aberto: FAT-2026-000001)" in reply
    h.goto(date(2032, 1, 5))
    h.tick()
    assert doc(h, ids["extrato_maquininha"]).status == "processado"
    with h.sv.db.session() as s:
        s.scalar(select(Invoice)).status = "paga"
    with h.sv.db.session() as s:  # paga: 5 anos contados da fatura (vencimento 10/12/2026)
        plan = {b.code: b for b in retention.plan(s, s.get(Client, cid))}
        assert plan["comissoes"].until == date(2031, 12, 10)


def test_hold_stops_everything_and_release_gives_a_fresh_notice(h, scenario):
    cid, ids = scenario
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    reply = texts_to(h.send(ADMIN, f"/guardar {CLIENT_CNPJ} cobrança judicial da fatura de novembro"), ADMIN)
    assert "Nenhum documento de" in reply and f"/guardar {CLIENT_CNPJ} fim" in reply
    h.goto(date(2028, 3, 1))
    h.tick()
    assert doc(h, ids["outro"]).status == "processado" and doc(h, ids["conta_energia"]).status == "processado"
    reply = texts_to(h.send(ADMIN, f"/guardar {CLIENT_CNPJ}"), ADMIN)
    assert "⏸️ Guarda pedida em" in reply and "cobrança judicial" in reply

    reply = texts_to(h.send(ADMIN, f"/guardar {CLIENT_CNPJ} fim"), ADMIN)
    assert "liberada" in reply and "prazo vencido: saem 7 dias depois do aviso à equipe" in reply
    h.tick()  # mesmo dia: a rotina já rodou
    h.goto(date(2028, 3, 2))
    h.tick()
    notice = texts_to(h.outbox(), ADMIN)
    assert "Em 09/03/2028 saem 3 documentos (cópias operacionais)" in notice
    assert doc(h, ids["outro"]).status == "processado"  # o aviso vem antes, mesmo com o prazo vencido
    h.goto(date(2028, 3, 9))
    h.tick()
    assert doc(h, ids["outro"]).status == retention.DELETED
    assert doc(h, ids["conta_energia"]).status == retention.DELETED  # os 12 meses da cláusula 6.3 também já passaram
    assert doc(h, ids["extrato_maquininha"]).status == "processado"
    with h.sv.db.session() as s:
        actions = [a.action for a in s.scalars(select(AuditLog).where(AuditLog.client_id == cid))]
    assert "guarda_pedida" in actions and "guarda_liberada" in actions


def test_client_terminated_before_the_rule_gets_a_notice_first(h):
    cid = make_client(h, ClientStatus.TERMINATED)
    with h.sv.db.session() as s:
        s.get(Client, cid).terminated_at = datetime(2026, 9, 1, 15, 0)
    old = add_doc(h, cid, "extrato_bancario", received=datetime(2026, 8, 3, 15, 0))
    h.tick()  # 02/12/2026: o prazo de 30 dias já passou, mas a equipe ainda não foi avisada
    assert doc(h, old).status == "processado"
    assert "Em 09/12/2026 saem 1 documento (cópias operacionais)" in texts_to(h.outbox(), ADMIN)
    h.run_days(date(2026, 12, 8))
    assert doc(h, old).status == "processado"
    h.run_days(date(2026, 12, 9))
    assert doc(h, old).status == retention.DELETED


def test_active_client_keeps_everything(h, scenario):
    cid, ids = scenario
    h.goto(date(2027, 6, 1))
    h.tick()
    assert all(doc(h, i).status == "processado" for i in ids.values())
    reply = texts_to(h.send(ADMIN, f"/guardar {CLIENT_CNPJ}"), ADMIN)
    assert "Contrato em vigor: os documentos ficam enquanto ele durar" in reply


def test_eliminated_document_in_admin_commands_and_resend(h, scenario):
    cid, ids = scenario
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    h.run_days(retention.cleanup_date(TERMINATED))
    sent = h.send(ADMIN, f"/doc {ids['outro']}")
    assert all(m.storage_path is None for m in sent)  # sem arquivo para mandar
    assert "Eliminado em" in texts_to(sent, ADMIN)
    assert "foi eliminado" in texts_to(h.send(ADMIN, f"/doc {ids['outro']} ok"), ADMIN)
    assert "🗑️" in texts_to(h.send(ADMIN, f"/docs {CLIENT_CNPJ}"), ADMIN)

    gone = doc(h, ids["extrato_bancario"])
    with h.sv.db.session() as s:  # o mesmo arquivo chegando de novo (cliente que volta) é lido de novo
        client = s.get(Client, cid)
        data = b"mesmo arquivo"
        s.get(Document, gone.id).sha256 = h.sv.storage.put(data, "docs")[1]
        again = h.sv.pipeline.ingest(s, client=client, contact=None, data=data, filename="extrato.pdf",
                                     mime="application/pdf")
        assert not again[0].duplicate and again[0].document.id != gone.id


def test_document_waiting_in_the_outbox_is_kept_for_the_next_round(h, scenario):
    cid, ids = scenario
    texts_to(h.send(ADMIN, f"/encerrar {CLIENT_CNPJ} cliente pediu a saída"), ADMIN)
    cleanup = retention.cleanup_date(TERMINATED)
    h.run_days(cleanup - timedelta(days=1))
    with h.sv.db.session() as s:  # a equipe pediu o arquivo e o WhatsApp ainda não entregou
        queue_document(s, ADMIN, doc(h, ids["outro"]).storage_path, "outro.pdf")
    h.goto(cleanup)
    h.tick()  # sem h.outbox(): a mensagem continua na fila
    assert doc(h, ids["outro"]).status == "processado" and doc(h, ids["pgdas"]).status == retention.DELETED
    assert any(m.filename == "outro.pdf" for m in h.outbox())  # o arquivo ainda estava lá para sair
    h.run_days(cleanup + timedelta(days=5))
    assert doc(h, ids["outro"]).status == retention.DELETED
