"""Comparação anônima de preços de compra entre clientes: anonimato, região, unidade e soma com o melhor preço próprio."""
from __future__ import annotations

from datetime import date

import pytest
from conftest import ADMIN, CLIENT_WA, FIXTURES
from sqlalchemy import func, select
from test_flow import CNPJ_DIGITS, activate, q

from automine_bot.analysis import benchmark, suppliers
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import Client, ClientStatus, Opportunity, OpportunityStatus, PricePoint

TODAY = date(2026, 12, 2)
GTIN = "7891234567895"
KEY = f"gtin:{GTIN}"


@pytest.fixture
def refs(db):
    from automine_bot.references import Refs

    with db.session() as s:
        return Refs(s)  # valores padrão


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def bought(price: float, qty: float = 100.0, day: str = "2026-10-05", unit: str = "CX") -> dict:
    return {"gtin": GTIN, "descricao": "DIPIRONA 500MG CX 10", "unidade": unit, "quantidade": qty, "valor_unitario": price,
            "data": day, "fornecedor": "DISTRIBUIDORA FARMA LTDA", "fornecedor_cnpj": "99888777000166"}


def peer(company: int, price: float, uf: str = "SP", unit: str = "cx", day: date = date(2026, 11, 10),
         supplier: str = "ATACADO REGIONAL", cnpj: str = "12345678000195") -> dict:
    return {"client_id": company, "unit": unit, "unit_price": price, "quantity": 50.0, "supplier_cnpj": cnpj,
            "supplier_name": supplier, "uf": uf, "issued_on": day}


def run(refs, items: list[dict], peers: list[dict], uf: str = "SP"):
    found = benchmark.analyze({"today": TODAY, "uf": uf, "purchase_items": items, "peer_prices": {KEY: peers}}, refs)
    return found[0] if found else None


def three_companies() -> list[dict]:
    return [peer(2, 8.0, supplier="ATACADO BARATO", cnpj="11111111000191"), peer(3, 8.4), peer(3, 8.6), peer(4, 9.0)]


def test_client_sees_only_the_median_of_other_companies(refs):
    f = run(refs, [bought(10.0)], three_companies())
    assert f.kind == "benchmark_compra" and f.requires_human
    assert f.monthly == pytest.approx(150.0)  # (10,00 − 8,50) × 100 caixas por mês
    assert ("DIPIRONA 500MG CX 10 (cx): você paga R$ 10,00 · mediana de 3 empresas de SP: R$ 8,50 · "
            "100 cx/mês → R$ 150,00/mês") in f.calculation
    assert not any("ATACADO" in line for line in f.calculation + [f.description])  # fornecedores só para a equipe
    team = f.evidence["benchmark"][0]
    assert team["mais_baratos"][0] == {"fornecedor": "ATACADO BARATO", "cnpj": "11111111000191", "preco": 8.0,
                                       "data": "2026-11-10"}
    assert f.baseline["itens"][KEY] == {"preco": 10.0, "unidade": "cx", "descricao": "DIPIRONA 500MG CX 10", "qtd_mes": 100.0}


def test_needs_at_least_three_other_companies(refs):
    two = [peer(2, 8.0), peer(2, 7.0), peer(3, 8.5)]  # várias compras da mesma empresa contam uma vez
    assert run(refs, [bought(10.0)], two) is None
    old = three_companies()[:3] + [peer(4, 9.0, day=date(2026, 5, 1))]  # fora da janela de 180 dias
    assert run(refs, [bought(10.0)], old) is None


def test_same_state_first_then_the_whole_country(refs):
    mixed = three_companies() + [peer(5, 4.5, uf="RJ"), peer(6, 4.6, uf="RJ")]
    assert "de SP: R$ 8,50" in run(refs, [bought(10.0)], mixed).calculation[0]  # 3 em SP: o RJ fica de fora
    national = run(refs, [bought(10.0)], mixed, uf="MG")
    assert "mediana de 5 empresas do país: R$ 8,00" in national.calculation[0]


def test_other_units_packaging_and_small_gaps_stay_out(refs):
    assert run(refs, [bought(10.0)], [peer(c, 1.0, unit="un") for c in (2, 3, 4)]) is None  # unidade diferente
    assert run(refs, [bought(10.0)], [peer(c, 3.0) for c in (2, 3, 4)]) is None  # 70% abaixo: embalagem diferente
    assert run(refs, [bought(10.0)], [peer(c, 9.7) for c in (2, 3, 4)]) is None  # só 3% abaixo
    assert run(refs, [bought(10.0), bought(9.0, unit="UN", day="2026-11-05")], three_companies()) is None


def test_adds_up_with_the_clients_own_best_price(refs):
    items = [bought(10.0, day="2026-10-05"), bought(9.0, day="2026-11-05")]
    f = run(refs, items, three_companies())
    # “melhor preço já praticado” leva de 9,50 (média) a 9,00; a comparação leva de 9,00 a 8,50 — sem contar duas vezes
    own = next(x for x in suppliers.analyze_suppliers({"purchase_items": items}, refs) if x.kind == "preco_compra")
    assert own.monthly == pytest.approx(50.0)
    assert f.monthly == pytest.approx(50.0)
    assert "você paga R$ 9,00 (seu melhor preço)" in f.calculation[0]
    assert own.monthly + f.monthly == pytest.approx((9.5 - 8.5) * 100)


# --------------------------------------------------------------------------- jornada

def _peer_clients(s) -> None:
    for i, (price, supplier, status) in enumerate([(8.0, "ATACADO BARATO", ClientStatus.ACTIVE),
                                                   (8.5, "DISTRIBUIDORA NORTE", ClientStatus.ACTIVE),
                                                   (9.0, "DISTRIBUIDORA FARMA LTDA", ClientStatus.LOCKED),
                                                   (5.0, "QUEIMA DE ESTOQUE", ClientStatus.TERMINATED)], start=1):
        c = Client(cnpj=f"{i:08d}000100", razao_social=f"PEER {i}", status=status, uf="SP", fronts=[], profile={},
                   company_data={})
        s.add(c)
        s.flush()
        s.add(PricePoint(client_id=c.id, product=KEY, description="DIPIRONA 500 MG C/10", unit="cx", quantity=40,
                         unit_price=price, supplier_cnpj=f"{i}" * 8 + "000191", supplier_name=supplier, uf="SP",
                         issued_on=date(2026, 11, 3)))


def test_journey_client_sees_the_median_team_sees_the_suppliers(h, tmp_path):
    activate(h, tmp_path)
    q(h, _peer_clients)
    assert "✅" in texts_to(h.send_file(CLIENT_WA, FIXTURES / "nfe_compra.xml"), CLIENT_WA)
    h.advance(seconds=60)
    h.tick()
    report = texts_to(h.outbox(), CLIENT_WA)
    assert "Pagar o preço que outras empresas pagam (1 item)" in report

    opp = q(h, lambda s: s.scalar(select(Opportunity).where(Opportunity.kind == "benchmark_compra")))
    assert opp.status == OpportunityStatus.IN_VALIDATION and opp.monthly_saving == pytest.approx(150.0)
    detail = texts_to(h.send(CLIENT_WA, f"DETALHES {opp.code}"), CLIENT_WA)
    assert "mediana de 3 empresas de SP: R$ 8,50" in detail  # o cliente encerrado não entra na conta
    assert "ATACADO" not in detail and "QUEIMA" not in detail

    team = texts_to(h.send(ADMIN, f"/ops {opp.code}"), ADMIN)
    assert "Fornecedores mais baratos" in team and "ATACADO BARATO (11.111.111/0001-91) R$ 8,00 em 03/11/2026" in team
    assert "QUEIMA DE ESTOQUE" not in team

    own = lambda s: s.scalar(select(func.count()).select_from(PricePoint).join(Client).where(  # noqa: E731
        Client.cnpj == CNPJ_DIGITS))
    assert q(h, own) == 1  # a dipirona (o biscoito não tem código de barras)
    h.send(ADMIN, f"/encerrar {CNPJ_DIGITS} cliente pediu o encerramento")
    assert q(h, own) == 0
