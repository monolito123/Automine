"""Diagnóstico das maquininhas: extratos sobrepostos contam uma vez e mês pela metade conta pela parte coberta."""
from __future__ import annotations

from datetime import date, datetime, timedelta

import pytest
from conftest import ADMIN
from sqlalchemy import select

from automine_bot.analysis import engine, payments
from automine_bot.analysis import offers as om
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.documents import tables
from automine_bot.models import Client, ClientStatus, Document, Opportunity
from automine_bot.references import Refs

CNPJ = "11444777000161"
HEADER = ["Data da venda", "Tipo", "Bandeira", "Qtd parcelas", "Valor bruto", "Valor da taxa", "Valor líquido", "Status"]


def money(value: float) -> str:
    return f"{value:.2f}".replace(".", ",")


def statement(start: date, end: date, *, rent_day: int | None = None, anticipation: float = 0.0,
              skip=lambda d: False) -> dict:
    """Extrato da Stone: todo dia R$ 1.000 no débito a 1,99% e R$ 2.000 no crédito a 3,99%."""
    rows = [HEADER]
    d = start
    while d <= end:
        if not skip(d):
            for kind, gross, rate in (("Débito", 1000.0, 1.99), ("Crédito", 2000.0, 3.99)):
                fee = round(gross * rate / 100, 2)
                rows.append([d.strftime("%d/%m/%Y"), kind, "Visa", "1", money(gross), money(fee), money(gross - fee),
                             "Aprovada"])
        if d.day == rent_day:
            rows.append([d.strftime("%d/%m/%Y"), "Aluguel POS", "", "", "100,00", "", "", "Aprovada"])
        if anticipation and d.day == 15:
            rows.append([d.strftime("%d/%m/%Y"), "Antecipação", "", "", money(anticipation), money(anticipation), "0,00",
                         "Aprovada"])
        d += timedelta(days=1)
    x = tables.parse_acquirer_statement(rows, "Extrato Stone")
    assert x and x["adquirente"] == "Stone"
    return x


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


@pytest.fixture
def client_id(h) -> int:
    with h.sv.db.session() as s:
        c = Client(cnpj=CNPJ, razao_social="MERCADO BOM PRECO LTDA", status=ClientStatus.ACTIVE, regime="simples", uf="SP",
                   fronts=[], profile={}, company_data={})
        s.add(c)
        s.flush()
        return c.id


def add(h: Harness, client_id: int, x: dict, received: date, kind: str = "extrato_maquininha") -> None:
    with h.sv.db.session() as s:
        n = s.query(Document).count()
        s.add(Document(client_id=client_id, kind=kind, status="processado", extracted=x, filename=f"{n}.csv",
                       mime="text/csv", size=1, sha256=f"{n:064d}", storage_path="-", source="teste",
                       created_at=datetime(received.year, received.month, received.day, 15, 0)))


def stone(h: Harness, client_id: int, today: date = date(2026, 12, 10)) -> dict:
    with h.sv.db.session() as s:
        return engine.build_profile(s, s.get(Client, client_id), today)["payments"]["acquirers"]["Stone"]


def findings(h: Harness, client_id: int, today: date = date(2026, 12, 10)) -> dict:
    with h.sv.db.session() as s:
        profile = engine.build_profile(s, s.get(Client, client_id), today)
        return {f.kind: f for f in payments.analyze(profile, Refs(s))}


def test_a_month_sent_twice_counts_once(h, client_id):
    add(h, client_id, statement(date(2026, 9, 3), date(2026, 12, 2)), date(2026, 12, 2))  # "últimos 90 dias"
    alone = stone(h, client_id)
    add(h, client_id, statement(date(2026, 11, 1), date(2026, 11, 30)), date(2026, 12, 3))  # novembro de novo
    both = stone(h, client_id)
    assert both["modalidades"] == alone["modalidades"]
    assert both["modalidades"]["debito"]["bruto"] == pytest.approx(91 * 1000.0)  # 03/09 a 02/12, sem repetir novembro
    # setembro (a partir do dia 3: dentro da folga), outubro e novembro inteiros + 2 dias de dezembro
    assert both["months"] == pytest.approx(3 + 2 / 31, abs=1e-3)
    assert both["periodo"] == ["2026-09-03", "2026-12-02"]


def test_refund_claim_is_not_doubled_by_a_repeated_month(h, client_id):
    with h.sv.db.session() as s:
        s.get(Client, client_id).profile = {"taxas_contratadas": {"Stone": {"debito": 1.49}}}
    add(h, client_id, statement(date(2026, 9, 3), date(2026, 12, 2)), date(2026, 12, 2))
    add(h, client_id, statement(date(2026, 11, 1), date(2026, 11, 30)), date(2026, 12, 3))
    refund = findings(h, client_id)["taxa_divergente"]
    assert refund.one_off == pytest.approx(91 * 1000.0 * 0.5 / 100)  # 0,50 p.p. a mais em 91 dias de débito
    assert "Estorno do período (vendas de 03/09/2026 a 02/12/2026): R$ 455,00" in refund.calculation


def test_month_cut_short_versus_a_quiet_end_of_month(h, client_id):
    add(h, client_id, statement(date(2026, 10, 1), date(2026, 10, 25)), date(2026, 12, 2))
    assert stone(h, client_id)["months"] == 1.0  # outubro mandado depois que acabou: sem venda no fim, não extrapola


def test_current_month_export_counts_by_the_days_it_covers(h, client_id):
    add(h, client_id, statement(date(2026, 12, 1), date(2026, 12, 10)), date(2026, 12, 11))
    acq = stone(h, client_id, date(2026, 12, 11))
    assert acq["months"] == pytest.approx(10 / 31, abs=1e-3)
    assert om.months_of(acq) == om.MIN_MONTHS  # 10 dias não viram um mês inteiro: no máximo o dobro
    volume, _, _, _ = om.monthly_profile(acq)
    assert volume["debito"] == pytest.approx(10 * 1000.0 / 0.5)


def test_rolling_export_starts_mid_month(h, client_id):
    add(h, client_id, statement(date(2026, 9, 15), date(2026, 12, 14)), date(2026, 12, 14))
    acq = stone(h, client_id, date(2026, 12, 14))
    assert acq["months"] == pytest.approx(16 / 30 + 1 + 1 + 14 / 31, abs=1e-3)  # 91 dias ≈ 3 meses
    assert om.monthly_profile(acq)[0]["debito"] == pytest.approx(91 * 1000.0 / acq["months"])


def test_rent_is_a_monthly_charge(h, client_id):
    add(h, client_id, statement(date(2026, 9, 1), date(2026, 12, 2), rent_day=1), date(2026, 12, 2))
    acq = stone(h, client_id)
    assert acq["aluguel"] == pytest.approx(400.0)  # setembro, outubro, novembro e dezembro
    assert om.monthly_rent(acq) == pytest.approx(100.0)  # média dos meses inteiros, não 400 ÷ 3,06 meses
    assert findings(h, client_id)["aluguel_pos"].baseline["aluguel_mensal"] == pytest.approx(100.0)


def test_summary_without_dates_does_not_double_a_dated_statement(h, client_id):
    summary = {"adquirente": "Stone", "months": 1, "antecipacao": 0.0, "aluguel": 0.0,
               "modalidades": {"debito": {"bruto": 30000.0, "taxa": 597.0, "qtd": 30}}}
    add(h, client_id, summary, date(2026, 12, 2))
    assert stone(h, client_id)["modalidades"]["debito"]["bruto"] == 30000.0  # sozinho, vale
    add(h, client_id, statement(date(2026, 11, 1), date(2026, 11, 30)), date(2026, 12, 2))
    assert stone(h, client_id)["modalidades"]["debito"]["bruto"] == 30 * 1000.0  # com datas, o resumo sai


def test_middle_month_is_whole_for_measuring(h, client_id):
    no_sales_late_october = lambda d: d.month == 10 and d.day > 20  # noqa: E731
    add(h, client_id, statement(date(2026, 9, 1), date(2026, 11, 30), skip=no_sales_late_october), date(2026, 12, 2))
    add(h, client_id, statement(date(2026, 8, 1), date(2026, 8, 20)), date(2026, 12, 2))
    with h.sv.db.session() as s:
        months = engine.build_months(s, s.get(Client, client_id))
    assert months["2026-10"]["acquirers"]["Stone"]["completo"]  # no meio do extrato: o mês inteiro está ali
    august = months["2026-08"]["acquirers"]["Stone"]
    assert not august["completo"]  # mandado sozinho e sem venda depois do dia 20: medir exige o mês inteiro
    assert august["cobertura"] == 1.0  # já para as médias do diagnóstico conta como agosto inteiro


def test_contracted_anticipation_rate(h, client_id):
    add(h, client_id, statement(date(2026, 11, 1), date(2026, 11, 30), anticipation=900.0), date(2026, 12, 2))
    generic = findings(h, client_id)["antecipacao"]
    assert generic.confidence == "baixa" and generic.monthly == pytest.approx(270.0)  # sem a taxa: corta 30%
    add(h, client_id, {"adquirente": "Stone", "taxas": {}, "antecipacao_am": 2.99}, date(2026, 12, 2), "taxas_contratadas")
    sheet = findings(h, client_id)["antecipacao"]
    with h.sv.db.session() as s:
        target = Refs(s)("taxa_alvo.antecipacao_am")  # taxa-alvo de antecipação (% a.m.)
    assert sheet.confidence == "media" and sheet.monthly == pytest.approx(900.0 * (2.99 - target) / 2.99, abs=0.01)
    reply = texts_to(h.send(ADMIN, f"/taxas {CNPJ} Stone antecipacao=3,49"), ADMIN)  # a equipe confirma outra taxa
    assert "Taxas contratadas de Stone registradas" in reply
    team = findings(h, client_id)["antecipacao"]
    assert "a 3,49% a.m." in team.calculation[0]
    with h.sv.db.session() as s:
        assert s.get(Client, client_id).profile["antecipacao_contratada"] == {"Stone": 3.49}
        assert s.scalar(select(Opportunity).where(Opportunity.kind == "antecipacao")) is not None


def test_pix_counts_only_what_the_switch_or_negotiation_leaves(h, client_id):
    add(h, client_id, statement(date(2026, 11, 1), date(2026, 11, 30)), date(2026, 12, 2))
    f = findings(h, client_id)
    volume = 90_000.0  # R$ 30 mil no débito + R$ 60 mil no crédito em novembro
    now = (30_000 * 1.99 + 60_000 * 3.99) / volume  # taxa média de cartão hoje: 3,32%
    # taxa média que sobra em cada caminho, tirada da própria economia de cada um (só cartão: sem aluguel nem PIX)
    after = min(now - f["troca_maquininha"].monthly / volume * 100, now - f["mdr"].monthly / volume * 100)
    with h.sv.db.session() as s:
        shift, pix = Refs(s)("pagamentos.desvio_pix") / 100, Refs(s)("taxa_alvo.pix")
    assert f["pix"].monthly == pytest.approx(volume * shift * (after - pix) / 100, abs=0.05)
    assert f["pix"].monthly < volume * shift * (now - pix) / 100  # antes, a redução da taxa entrava duas vezes
    assert "A conta usa essa taxa" in f["pix"].calculation[1]
