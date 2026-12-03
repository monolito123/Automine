"""Vitrine de maquininhas: matemática das ofertas, sugestão de troca, escolha entre trocar e negociar, comandos da equipe."""
from __future__ import annotations

from datetime import date

import pytest
from conftest import ADMIN, CLIENT_WA
from sqlalchemy import select
from test_flow import CNPJ_DIGITS, activate, q

from automine_bot import offer_catalog
from automine_bot.analysis import offers as om
from automine_bot.bot.admin import team_todo
from automine_bot.bot.common import best_paths, has_alternatives, totals
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import Client, Offer, Opportunity, OpportunityStatus

PARCELADO = [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0, 15.0]  # 2x a 12x
FULL = {"debito": 1.0, "credito_vista": 3.0, "parcelado": PARCELADO}
ONE_DAY = {"infinitepay-1-dia", "infinitepay-na-hora", "mercadopago-point-na-hora"}


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def offer(**over) -> om.OfferSpec:
    raw = {"id": "teste", "provedor": "Teste", "plano": "1 dia", "prazo_dias": 1, "verificado_em": "2026-12-01",
           "faixas": [{"ate": 20000, "taxas": FULL,
                       "outras_bandeiras": {"debito": 2.0, "credito_vista": 4.0, "parcelado": [x + 1 for x in PARCELADO]}},
                      {"ate": None, "taxas": {"debito": 0.5, "credito_vista": 2.0, "credito_2a6": 4.0, "credito_7a12": 6.0,
                                              "pix": 0.0}}]}
    raw.update(over)
    return om.OfferSpec.from_dict(raw)


def acquirer(**over) -> dict:
    """Um mês: R$ 10 mil no débito a 2%, R$ 8 mil no crédito à vista a 4% e R$ 2 mil em 2 a 6x a 7%."""
    acq = {"months": 1, "antecipacao": 0.0, "aluguel": 0.0,
           "modalidades": {"debito": {"bruto": 10000.0, "taxa": 200.0}, "credito_vista": {"bruto": 8000.0, "taxa": 320.0},
                           "credito_2a6": {"bruto": 2000.0, "taxa": 140.0}}}
    acq.update(over)
    return acq


# --------------------------------------------------------------------------- matemática

def test_installment_table_becomes_two_buckets():
    r = om.bucket_rates({**FULL, "pix": 0})
    assert r["credito_2a6"] == pytest.approx(7.0)  # média de 2x a 6x
    assert r["credito_7a12"] == pytest.approx(12.5)  # média de 7x a 12x
    assert r["pix"] == 0.0
    with pytest.raises(ValueError):
        om.bucket_rates({"parcelado": PARCELADO[:10]})


@pytest.mark.parametrize("faixas, erro", [
    ([], "sem faixas"),
    ([{"ate": 1000, "taxas": FULL}], "última faixa"),
    ([{"ate": None, "taxas": FULL}, {"ate": 1000, "taxas": FULL}], "última faixa"),
    ([{"ate": 5000, "taxas": FULL}, {"ate": 1000, "taxas": FULL}, {"ate": None, "taxas": FULL}], "fora de ordem"),
    ([{"ate": None, "taxas": {"debito": 1.0}}], "faltam taxas"),
])
def test_offer_tables_are_validated(faixas, erro):
    with pytest.raises(ValueError, match=erro):
        offer(faixas=faixas)


def test_tier_comes_from_the_card_volume_and_other_brands_are_blended():
    o = offer()
    assert o.tier_label(20000) == "até R$ 20 mil/mês"
    assert o.tier_label(20000.01) == "acima de R$ 20 mil/mês"
    r = o.rates(10000, other_share=0.1)
    assert r["debito"] == pytest.approx(1.1)  # 90% a 1% + 10% (Elo, Amex) a 2%
    assert r["credito_2a6"] == pytest.approx(7.1)
    assert o.rates(30000, 0.1)["debito"] == 0.5  # faixa sem tabela separada para outras bandeiras


def test_settlement_term_is_deduced_from_the_statement():
    assert om.settlement_days(acquirer())[0] == 1  # 2 a 6x 3 p.p. acima do à vista: antecipação embutida
    flat = acquirer(modalidades={"credito_vista": {"bruto": 1000.0, "taxa": 30.0},
                                 "credito_2a6": {"bruto": 1000.0, "taxa": 35.0}})
    assert om.settlement_days(flat)[0] == 30  # parcelado quase igual ao à vista: parcelas mês a mês
    assert om.settlement_days(acquirer(antecipacao=50.0))[0] == 1
    assert om.settlement_days({"modalidades": {"debito": {"bruto": 100.0, "taxa": 1.0}}})[0] == 1  # na dúvida, 1 dia
    assert om.settlement_days(flat, override=0) == (0, "informado pela equipe")


def test_comparison_counts_fees_anticipation_and_rent():
    c = om.compare(acquirer(antecipacao=100.0, aluguel=60.0), offer(), other_share=0.0)
    # hoje: 200 + 320 + 140 de taxas + 100 de antecipação + 60 de aluguel = 820
    # oferta (faixa até R$ 20 mil): 10.000 × 1% + 8.000 × 3% + 2.000 × 7% = 480
    assert c.current_cost == pytest.approx(820.0)
    assert c.offer_cost == pytest.approx(480.0)
    assert c.saving == pytest.approx(340.0)
    text = "\n".join(c.lines)
    assert "Antecipação paga hoje" in text and "Aluguel de maquininha hoje" in text
    assert c.lines[-1] == "Custo total: R$ 820,00/mês hoje → R$ 480,00/mês = R$ 340,00/mês"


def test_pix_counts_only_with_a_pix_rate_and_meal_vouchers_stay_out():
    mods = {**acquirer()["modalidades"], "pix": {"bruto": 5000.0, "taxa": 50.0}, "voucher": {"bruto": 3000.0, "taxa": 150.0}}
    low = om.compare(acquirer(modalidades=mods), offer(), 0.0)  # faixa até R$ 20 mil não informa PIX
    assert low.current_cost == pytest.approx(660.0)
    assert "PIX fica fora da conta" in "\n".join(low.lines) and "Vale-refeição" in "\n".join(low.lines)
    high = om.compare({"months": 1, "modalidades": {"debito": {"bruto": 25000.0, "taxa": 500.0},
                                                     "pix": {"bruto": 5000.0, "taxa": 50.0}}}, offer(), 0.0)
    assert high.current_cost == pytest.approx(550.0)
    assert high.offer_cost == pytest.approx(125.0)  # 25.000 × 0,5% + PIX grátis
    assert any(line.startswith("PIX:") for line in high.lines)


def test_only_offers_that_pay_as_fast_as_today_compete():
    fast = offer(id="rapida")
    slow = offer(id="lenta", prazo_dias=30, faixas=[{"ate": None, "taxas": {
        "debito": 0.1, "credito_vista": 0.1, "credito_2a6": 0.1, "credito_7a12": 0.1}}])
    assert [c.offer.id for c in om.rank(acquirer(), [slow, fast], 0.0, client_days=1)] == ["rapida"]
    assert [c.offer.id for c in om.rank(acquirer(), [fast, slow], 0.0, client_days=30)] == ["lenta", "rapida"]


def test_packaged_catalog_is_valid_and_has_sources():
    raw = offer_catalog.packaged_offers()
    ids = [o["id"] for o in raw]
    assert len(ids) == len(set(ids)) >= 3
    for o in raw:
        spec = om.OfferSpec.from_dict(o)
        assert spec.public and spec.url.startswith("https://") and spec.source


def _alt(client_id: int, path: str, monthly: float) -> Opportunity:
    return Opportunity(client_id=client_id, code=f"OP-{client_id}-{path}", monthly_saving=monthly, one_off_saving=0.0,
                       evidence={"exclusivo": "maquininha:stone", "caminho": path})


def test_alternative_paths_count_once_per_client():
    a_switch, a_negotiate, b_negotiate = _alt(1, "troca", 300.0), _alt(1, "negociacao", 120.0), _alt(2, "negociacao", 50.0)
    assert totals([a_switch, a_negotiate, b_negotiate])[0] == pytest.approx(350.0)  # o cliente 2 não some na soma geral
    assert has_alternatives([a_switch, a_negotiate]) and not has_alternatives([a_negotiate, b_negotiate])
    assert best_paths([a_switch, a_negotiate, b_negotiate]) == [a_switch, b_negotiate]


# --------------------------------------------------------------------------- jornada

def card_statement() -> bytes:
    """Outubro na Stone: R$ 50 mil em cartão (recebendo em 1 dia, com antecipação embutida no parcelado) + R$ 5 mil de PIX."""
    rows = ["Data da venda;Tipo;Bandeira;Qtd parcelas;Valor bruto;Valor da taxa;Valor líquido;Status"]

    def sale(day: int, kind: str, installments: int, gross: float, rate: float) -> None:
        fee = round(gross * rate / 100, 2)
        rows.append(f"{day:02d}/10/2026;{kind};Visa;{installments};{gross:.2f};{fee:.2f};{gross - fee:.2f};Aprovada"
                    .replace(".", ","))

    for d in range(1, 11):
        sale(d, "Débito", 1, 1500, 1.89)
        sale(d, "Crédito", 1, 2000, 3.79)
        sale(d + 10, "Crédito parcelado", 3, 1000, 8.5)
        sale(d + 10, "Pix", 1, 500, 0.99)
    for d in range(21, 26):
        sale(d, "Crédito parcelado", 10, 1000, 12.5)
    return "\n".join(rows).encode()


def analyze_statement(h: Harness, tmp_path) -> tuple[str, Opportunity, Opportunity]:
    activate(h, tmp_path)
    assert "✅" in texts_to(h.send(CLIENT_WA, data=card_statement(), filename="vendas-stone-outubro.csv"), CLIENT_WA)
    h.advance(seconds=60)
    h.tick()
    report = texts_to(h.outbox(), CLIENT_WA)
    opps = q(h, lambda s: list(s.scalars(select(Opportunity))))
    return report, next(o for o in opps if o.kind == "troca_maquininha"), next(o for o in opps if o.kind == "mdr")


def test_big_statement_gets_a_switch_offer_and_the_client_picks_one_path(h, tmp_path):
    report, switch, mdr = analyze_statement(h, tmp_path)
    assert switch.status == OpportunityStatus.ESTIMATED  # imediata: o próprio cliente contrata
    assert mdr.status == OpportunityStatus.IN_VALIDATION  # negociar depende da equipe
    assert switch.evidence["exclusivo"] == mdr.evidence["exclusivo"] == "maquininha:stone"
    assert switch.evidence["oferta"] in ONE_DAY and switch.evidence["prazo_cliente"] == 1
    assert switch.monthly_saving > 500 and switch.baseline["custo_mensal"] == pytest.approx(2566.0)
    assert switch.code in report and "dois caminhos" in report

    detail = texts_to(h.send(CLIENT_WA, f"DETALHES {switch.code}"), CLIENT_WA)
    assert "Faixa da oferta" in detail and "Custo total: R$ 2.566,00/mês hoje" in detail and "conferida em" in detail

    out = h.send(CLIENT_WA, f"APROVO {switch.code}")
    assert f"{mdr.code} (" in texts_to(out, CLIENT_WA) and "saiu da lista" in texts_to(out, CLIENT_WA)
    assert "Descartadas (caminho alternativo)" in texts_to(out, ADMIN)
    mdr = q(h, lambda s: s.get(Opportunity, mdr.id))
    assert mdr.status == OpportunityStatus.DISCARDED and switch.code in mdr.validation_note


def test_approve_all_keeps_only_the_better_path(h, tmp_path):
    _, switch, mdr = analyze_statement(h, tmp_path)
    h.send(ADMIN, f"/proposta {mdr.code} debito=1,85 vista=3,75 2a6=8,4 7a12=12,4 Stone só baixou um pouco")
    assert q(h, lambda s: s.get(Opportunity, mdr.id)).status == OpportunityStatus.VALIDATED
    out = h.send(CLIENT_WA, "APROVO TODAS")
    assert switch.code in texts_to(out, CLIENT_WA) and "saiu da lista" in texts_to(out, CLIENT_WA)
    status = q(h, lambda s: {o.kind: o.status for o in s.scalars(select(Opportunity))})
    assert status["troca_maquininha"] == OpportunityStatus.APPROVED and status["mdr"] == OpportunityStatus.DISCARDED


def test_team_commands_for_offers(h, tmp_path):
    analyze_statement(h, tmp_path)
    catalog = texts_to(h.send(ADMIN, "/ofertas"), ADMIN)
    assert "infinitepay-1-dia" in catalog and "mercadopago-point-na-hora" in catalog and "conferida em 03/12/2026" in catalog

    comparison = texts_to(h.send(ADMIN, f"/ofertas {CNPJ_DIGITS}"), ADMIN)
    assert "*Stone*: R$ 50.000,00/mês em cartão" in comparison
    assert "paga mais devagar que hoje" in comparison  # o plano de 30 dias aparece só para a equipe

    detail = texts_to(h.send(ADMIN, "/oferta infinitepay-1-dia"), ADMIN)
    assert "até R$ 20 mil/mês: débito 1,37%" in detail and "https://www.infinitepay.io/taxas" in detail

    out = texts_to(h.send(ADMIN, f"/ofertas {CNPJ_DIGITS} prazo 30"), ADMIN)
    assert "crédito em 30 dias" in out and "A análise mudou" in out
    assert q(h, lambda s: s.scalar(select(Client)).profile["prazo_recebimento"]) == 30
    switch = q(h, lambda s: s.scalar(select(Opportunity).where(Opportunity.kind == "troca_maquininha")))
    assert switch.evidence["oferta"] == "infinitepay-sem-antecipacao" and switch.evidence["prazo_cliente"] == 30
    h.send(ADMIN, f"/ofertas {CNPJ_DIGITS} prazo auto")
    assert "prazo_recebimento" not in q(h, lambda s: s.scalar(select(Client)).profile)
    switch = q(h, lambda s: s.scalar(select(Opportunity).where(Opportunity.kind == "troca_maquininha")))
    assert switch.evidence["oferta"] in ONE_DAY

    assert "desligada" in texts_to(h.send(ADMIN, "/oferta infinitepay-na-hora off"), ADMIN)
    with h.sv.db.session() as s:
        assert "infinitepay-na-hora" not in {o.id for o in offer_catalog.offers_for_analysis(s, h.sv.today())}

    out = texts_to(h.send(ADMIN, "/oferta nova stone-parceria 1 debito=0,9 vista=2,5 2a6=4 7a12=6 Stone, Parceria Automine"),
                   ADMIN)
    assert "Oferta stone-parceria registrada" in out
    row = q(h, lambda s: s.get(Offer, "stone-parceria"))
    assert (row.source, row.provider, row.plan, row.settlement_days) == ("equipe", "Stone", "Parceria Automine", 1)
    assert "da equipe" in texts_to(h.send(ADMIN, "/ofertas"), ADMIN)
    h.send(ADMIN, f"/reanalisar {CNPJ_DIGITS}")
    switch = q(h, lambda s: s.scalar(select(Opportunity).where(Opportunity.kind == "troca_maquininha")))
    assert switch.evidence["oferta"] == "stone-parceria" and switch.title == "Mudar de plano na Stone"
    assert "proposta que a Automine obteve" in switch.description

    assert "oferta do pacote" in texts_to(
        h.send(ADMIN, "/oferta nova infinitepay-1-dia 1 debito=1 vista=2 2a6=3 7a12=4 X, Y"), ADMIN)
    assert "Faltam as taxas de: Crédito à vista" in texts_to(h.send(ADMIN, "/oferta nova outra-x 1 debito=1 X, Y"), ADMIN)


def test_offer_tables_expire_and_the_team_is_reminded(h):
    # tabelas do pacote conferidas em 03/12/2026 valem 120 dias: até 02/04/2027
    h.goto(date(2027, 3, 29))
    h.tick()
    sent = texts_to(h.outbox(), ADMIN)
    assert "A tabela da oferta infinitepay-1-dia (InfinitePay) vale até 02/04/2027" in sent
    h.goto(date(2027, 3, 30))
    h.tick()
    assert "vale até" not in texts_to(h.outbox(), ADMIN)  # um aviso só antes do vencimento

    h.goto(date(2027, 4, 5))
    h.tick()
    assert "valeu até 02/04/2027 e saiu das comparações" in texts_to(h.outbox(), ADMIN)
    with h.sv.db.session() as s:
        assert offer_catalog.offers_for_analysis(s, h.sv.today()) == []
        assert any("tabela vencida" in line for line in team_todo(h.sv, s))

    assert "conferida hoje" in texts_to(h.send(ADMIN, "/oferta infinitepay-1-dia ok"), ADMIN)
    with h.sv.db.session() as s:
        assert [o.id for o in offer_catalog.offers_for_analysis(s, h.sv.today())] == ["infinitepay-1-dia"]
