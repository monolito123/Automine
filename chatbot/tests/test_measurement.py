"""Economia medida com os documentos do mês (cláusulas 7.3 e 7.4): regras por tipo e a jornada até a fatura."""
from __future__ import annotations

import calendar
from datetime import date

import pytest
from conftest import ADMIN, CLIENT_WA, FIXTURES
from sqlalchemy import select
from test_flow import CNPJ_DIGITS, activate, q

from automine_bot.analysis.engine import _complete, _without_overlap
from automine_bot.analysis.measurement import measure
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import Client, Invoice, Notification, Opportunity, OpportunityStatus, Realization

GTIN = "gtin:7891234567895"


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def card(volume: float, rate: float) -> dict:
    return {"bruto": volume, "taxa": round(volume * rate / 100, 2), "qtd": 10}


def month(acquirers: dict | None = None, purchases: list | None = None, bank: dict | None = None) -> dict:
    return {"acquirers": acquirers or {}, "purchases": purchases or [], "bank": bank or {}}


def statement(complete: bool = True, rent: float = 0.0, anticipation: float = 0.0, **mods) -> dict:
    return {"modalidades": mods, "aluguel": rent, "antecipacao": anticipation, "completo": complete}


# --------------------------------------------------------------------------- regras

def test_rate_cut_is_measured_on_the_volume_of_the_month():
    base = {"adquirente": "Stone", "taxas": {"debito": 1.89, "credito_vista": 3.79}}
    m = measure("mdr", base, {}, month({"STONE": statement(debito=card(10000, 1.2), credito_vista=card(20000, 2.99))}))
    assert m.amount == pytest.approx(229.0)  # 10.000 × 0,69% + 20.000 × 0,80%
    assert "Débito: R$ 10.000,00 × (1,89% → 1,20%) = R$ 69,00" in m.lines and m.source == "extrato da STONE"
    worse = measure("mdr", base, {}, month({"Stone": statement(debito=card(10000, 2.5))}))
    assert worse.amount == 0 and "não ocorreu" in worse.lines[-1]  # taxa voltou a subir: economia zero, não negativa


def test_nothing_is_measured_without_the_whole_month_of_that_acquirer():
    base = {"adquirente": "Stone", "taxas": {"debito": 1.89}}
    assert measure("mdr", base, {}, month({"Stone": statement(complete=False, debito=card(5000, 1.2))})) is None
    assert measure("mdr", base, {}, month({"Cielo": statement(debito=card(5000, 1.2))})) is None
    assert measure("mdr", base, {}, month(purchases=[{"gtin": "1"}])) is None


def test_switch_counts_rates_anticipation_and_rent():
    base = {"adquirente": "Stone", "taxas": {"debito": 1.89, "credito_vista": 3.79, "credito_2a6": 8.5},
            "antecipacao_pct": 1.0, "aluguel_mensal": 60.0}
    new = statement(debito=card(10000, 0.79), credito_vista=card(20000, 2.79), credito_2a6=card(5000, 5.4))
    ev = {"provedor": "InfinitePay"}
    # taxas: 110 + 200 + 155 = 465; antecipação que deixou de pagar: 25.000 × 1% = 250; aluguel devolvido: 60
    assert measure("troca_maquininha", base, ev, month({"InfinitePay": new})).amount == pytest.approx(775.0)
    still_renting = {"InfinitePay": new, "Stone": statement(complete=False, rent=60.0)}
    assert measure("troca_maquininha", base, ev, month(still_renting)).amount == pytest.approx(715.0)
    assert measure("troca_maquininha", base, ev, month({"Stone": statement(debito=card(9000, 1.89))})) is None


def test_rent_anticipation_and_bank_fees():
    assert measure("aluguel_pos", {"aluguel_mensal": 80.0, "adquirente": "Rede"}, {},
                   month({"Rede": statement(debito=card(1000, 1.5))})).amount == 80.0
    m = measure("antecipacao", {"antecipacao_pct": 2.0, "adquirente": "Rede"}, {},
                month({"Rede": statement(anticipation=200.0, credito_vista=card(20000, 3.0))}))
    assert m.amount == pytest.approx(200.0)  # 2% → 1% das vendas no crédito de R$ 20 mil
    bank = {"Itaú": {"tarifas": 20.0, "completo": True}}
    assert measure("tarifas", {"tarifas_mensais": 120.0, "banco": "Itaú"}, {}, month(bank=bank)).amount == 100.0
    assert measure("tarifas", {"tarifas_mensais": 120.0, "banco": "Itaú"}, {},
                   month(bank={"Itaú": {"tarifas": 20.0, "completo": False}})) is None


def test_purchase_savings_split_between_own_best_price_and_benchmark():
    bought = [{"gtin": "7891234567895", "descricao": "DIPIRONA", "unidade": "CX", "quantidade": 100.0,
               "valor_unitario": 8.6}]
    own = measure("preco_compra", {"itens": {GTIN: {"preco": 9.5, "piso": 9.0, "unidade": "cx", "descricao": "DIPIRONA"}}},
                  {}, month(purchases=bought))
    peers = measure("benchmark_compra", {"itens": {GTIN: {"preco": 9.0, "unidade": "cx"}}}, {}, month(purchases=bought))
    assert own.amount == pytest.approx(50.0) and "conta até R$ 9,00" in own.lines[0]  # de 9,50 até o próprio melhor
    assert peers.amount == pytest.approx(40.0)  # de 9,00 até o que pagou
    assert own.amount + peers.amount == pytest.approx((9.5 - 8.6) * 100)
    other = [{**bought[0], "gtin": "7890000000000"}]
    assert measure("benchmark_compra", {"itens": {GTIN: {"preco": 9.0, "unidade": "cx"}}}, {},
                   month(purchases=other)).amount == 0  # não comprou o item no mês: não houve economia
    assert measure("preco_compra", {"itens": {"DIPIRONA": 9.5}}, {}, month(purchases=bought)) is None  # base antiga


def test_overlapping_statements_count_once_and_halves_add_up():
    full, tail = {"dias": [1, 30], "ordem": 1}, {"dias": [10, 30], "ordem": 2}
    assert _without_overlap([tail, full]) == [full]  # o mês mandado de novo pela metade não soma
    first, second = {"dias": [1, 15], "ordem": 1}, {"dias": [16, 30], "ordem": 2}
    assert sorted(p["ordem"] for p in _without_overlap([first, second])) == [1, 2]  # quinzenas se somam
    fixed = {"dias": [1, 30], "ordem": 3}
    assert _without_overlap([full, fixed]) == [fixed]  # mesmo período: vale o mais recente (correção)
    assert _complete("2026-11", [3, 27]) and not _complete("2026-11", [7, 30]) and not _complete("2026-02", [1, 22])


# --------------------------------------------------------------------------- jornada

KINDS = {"debito": ("Débito", 1), "credito_vista": ("Crédito", 1), "credito_2a6": ("Crédito parcelado", 3)}


def stone_month(year: int, mon: int, per_day: dict[str, float], rates: dict[str, float], first: int = 1) -> bytes:
    rows = ["Data da venda;Tipo;Bandeira;Qtd parcelas;Valor bruto;Valor da taxa;Valor líquido;Status"]
    for day in range(first, calendar.monthrange(year, mon)[1] + 1):
        for bucket, gross in per_day.items():
            kind, installments = KINDS[bucket]
            fee = round(gross * rates[bucket] / 100, 2)
            rows.append(f"{day:02d}/{mon:02d}/{year};{kind};Visa;{installments};{gross:.2f};{fee:.2f};{gross - fee:.2f};"
                        "Aprovada".replace(".", ","))
    return "\n".join(rows).encode()


OLD = {"debito": 1.89, "credito_vista": 3.79, "credito_2a6": 8.5}
NEW = {"debito": 1.2, "credito_vista": 2.99, "credito_2a6": 6.5}


def implemented_rate_cut(h: Harness, tmp_path) -> Opportunity:
    """Outubro com as taxas antigas → proposta da equipe → aprovação → implementada a partir de novembro."""
    activate(h, tmp_path)
    h.send(CLIENT_WA, data=stone_month(2026, 10, {"debito": 500, "credito_vista": 600, "credito_2a6": 300}, OLD),
           filename="vendas-stone-2026-10.csv")
    h.advance(seconds=60)
    h.tick()
    mdr = q(h, lambda s: s.scalar(select(Opportunity).where(Opportunity.kind == "mdr")))
    h.send(ADMIN, f"/proposta {mdr.code} debito=1,2 vista=2,99 2a6=6,5 Stone reduziu")
    h.send(CLIENT_WA, f"APROVO {mdr.code}")
    h.send(ADMIN, f"/implementado {mdr.code} 2026-11")
    h.outbox()
    return q(h, lambda s: s.get(Opportunity, mdr.id))


def send_november(h: Harness, rates: dict[str, float], first: int = 1, tag: str = "") -> list:
    h.send(CLIENT_WA, data=stone_month(2026, 11, {"debito": 600, "credito_vista": 600, "credito_2a6": 300}, rates, first),
           filename=f"vendas-stone-2026-11-{first}{tag}.csv")
    h.advance(seconds=60)
    h.tick()
    return h.outbox()


def test_journey_rate_cut_measured_on_the_next_statement_and_invoiced(h, tmp_path):
    mdr = implemented_rate_cut(h, tmp_path)
    # validada com outubro (31 dias): 15.500 × 0,69% + 18.600 × 0,80% + 9.300 × 2,00% = 441,75
    assert mdr.status == OpportunityStatus.IMPLEMENTED and mdr.best_monthly == pytest.approx(441.75)

    assert q(h, lambda s: s.scalar(select(Realization))) is None
    send_november(h, NEW, first=10)  # extrato pela metade: não mede (vale a presunção)
    assert q(h, lambda s: s.scalar(select(Realization))) is None

    out = send_november(h, NEW)
    # novembro vendeu mais no débito: 18.000 × 0,69% + 18.000 × 0,80% + 9.000 × 2,00% = 448,20
    r = q(h, lambda s: s.scalar(select(Realization).where(Realization.period == "2026-11")))
    assert (r.method, r.amount, r.created_by) == ("medida", pytest.approx(448.2), "sistema")
    assert "Débito: R$ 18.000,00 × (1,89% → 1,20%)" in r.note
    assert "Economia medida nos seus documentos" in texts_to(out, CLIENT_WA) and "R$ 448,20" in texts_to(out, CLIENT_WA)
    note = q(h, lambda s: s.scalar(select(Notification).where(Notification.kind == "economia_medida")))
    assert "esperado R$ 441,75/mês" in note.text and not note.urgent  # vai no resumo do dia da equipe
    detail = texts_to(h.send(CLIENT_WA, f"DETALHES {mdr.code}"), CLIENT_WA)
    assert "11/2026: R$ 448,20 (medida nos seus documentos)" in detail and "Última medição" in detail

    out = h.send(ADMIN, f"/fatura {CNPJ_DIGITS} 2026-11")
    inv = q(h, lambda s: s.scalar(select(Invoice)))
    item = inv.details["itens"][0]
    assert (item["metodo"], item["economia"], item["competencia"]) == ("medida", 448.2, "2026-11")
    assert inv.amount == pytest.approx(112.05)  # plano Prata, 25%

    out = send_november(h, NEW, first=2)  # pedaço que se sobrepõe ao mês inteiro: conta uma vez só, nada muda
    assert "Economia medida" not in texts_to(out, CLIENT_WA)
    out = send_november(h, OLD, tag="corrigido")  # extrato corrigido depois de faturado: só a equipe é avisada
    assert "Economia medida" not in texts_to(out, CLIENT_WA)
    note = q(h, lambda s: s.scalar(select(Notification).where(Notification.kind == "medicao_divergente")))
    assert "os documentos medem R$ 0,00, mas a fatura já cobrou R$ 448,20 (medida)" in note.text
    assert q(h, lambda s: s.scalar(select(Realization).where(Realization.period == "2026-11"))).amount == 448.2


def test_rates_back_up_alert_the_team_first(h, tmp_path):
    mdr = implemented_rate_cut(h, tmp_path)
    out = send_november(h, OLD)
    r = q(h, lambda s: s.scalar(select(Realization).where(Realization.opportunity_id == mdr.id)))
    assert r.method == "medida" and r.amount == 0
    assert "🔔" in texts_to(out, ADMIN) and "voltaram a subir" in texts_to(out, ADMIN)
    assert "Economia medida" not in texts_to(out, CLIENT_WA)  # a equipe confere antes de falar com o cliente


def test_team_entry_is_not_overwritten(h, tmp_path):
    mdr = implemented_rate_cut(h, tmp_path)
    h.send(ADMIN, f"/realizado {mdr.code} 300 2026-11 combinado com o cliente")
    send_november(h, NEW)
    r = q(h, lambda s: s.scalar(select(Realization).where(Realization.opportunity_id == mdr.id)))
    assert r.amount == 300 and r.created_by.startswith("admin:")


def test_purchase_savings_wait_for_the_document_deadline(h, tmp_path):
    activate(h, tmp_path)

    def implemented(s):
        client = s.scalar(select(Client))
        s.add(Opportunity(code="OP-000950", client_id=client.id, front="fornecedores", kind="benchmark_compra",
                          dedupe_key="fornecedores:benchmark", title="Pagar o preço que outras empresas pagam (1 item)",
                          monthly_saving=150.0, status=OpportunityStatus.IMPLEMENTED, implemented_at=h.now,
                          calculation=[], evidence={"captura_inicio": "2026-11"},
                          baseline={"itens": {GTIN: {"preco": 10.0, "unidade": "cx", "descricao": "DIPIRONA 500MG"}}}))

    q(h, implemented)
    xml = (FIXTURES / "nfe_compra.xml").read_text().replace("2026-10-05", "2026-11-05").replace(
        "<vUnCom>10.0000000000</vUnCom><vProd>1000.00</vProd>", "<vUnCom>8.6000000000</vUnCom><vProd>860.00</vProd>")
    h.send(CLIENT_WA, data=xml.encode(), filename="nfe-novembro.xml")
    h.advance(seconds=60)
    h.tick()
    assert q(h, lambda s: s.scalar(select(Realization))) is None  # 02/12: ainda dentro do prazo de envio de novembro

    h.goto(date(2026, 12, 9))  # 5º dia útil de dezembro = 07/12
    h.send(ADMIN, f"/fatura {CNPJ_DIGITS} 2026-11")
    r = q(h, lambda s: s.scalar(select(Realization)))
    assert (r.method, r.amount) == ("medida", pytest.approx(140.0))  # (10,00 − 8,60) × 100 caixas
    assert q(h, lambda s: s.scalar(select(Invoice))).details["itens"][0]["metodo"] == "medida"
