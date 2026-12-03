"""Gateways online e boleto: venda pela internet não vira sugestão de maquininha, tem taxas-alvo próprias e a tarifa
de cada boleto pago é comparada com a referência."""
from __future__ import annotations

from datetime import date, datetime

import pytest
from conftest import ADMIN
from sqlalchemy import select

from automine_bot.analysis import engine, payments
from automine_bot.analysis.measurement import measure
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.documents import extractors, tables
from automine_bot.models import Client, ClientStatus, Document, Opportunity, OpportunityStatus
from automine_bot.references import Refs

CNPJ = "11444777000161"
OCTOBER = [date(2026, 10, d) for d in range(1, 32)]
RECEIVED = date(2026, 11, 5)  # outubro já tinha acabado: o extrato do mês conta inteiro


def money(value: float) -> str:
    return f"{value:.2f}".replace(".", ",")


def row(d: date, *cells) -> list[str]:
    return [d.strftime("%d/%m/%Y"), *cells]


def sale(d: date, channel: str, kind: str, installments: int, gross: float, fee: float, status: str = "Aprovado") -> list:
    return row(d, channel, kind, str(installments), money(gross), money(fee), money(gross - fee), status)


def mercado_pago() -> list[list[str]]:
    """Outubro no Mercado Pago: maquininha Point, link de pagamento e boletos no mesmo arquivo.

    Point: R$ 100 no débito a 1,99% e R$ 200 no crédito a 4,99%, todo dia (R$ 3.100 + R$ 6.200 no mês).
    Link de pagamento: R$ 300 no crédito à vista a 4,98% em 10 dias e R$ 600 em 3x a 6,99% em 5 dias.
    Boletos (checkout): 20 pagos de R$ 150 a R$ 3,49 cada; um vencido e um aguardando não contam.
    PIX sem canal na linha: fica com o canal da maioria (a maquininha).
    """
    rows = [["Data da venda", "Canal de venda", "Meio de pagamento", "Parcelas", "Valor bruto", "Tarifa", "Valor líquido",
             "Status"]]
    for d in OCTOBER:
        rows.append(sale(d, "Point", "Cartão de débito", 1, 100.0, 1.99))
        rows.append(sale(d, "Point", "Cartão de crédito", 1, 200.0, 9.98))
    for d in OCTOBER[:10]:
        rows.append(sale(d, "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94))
    for d in OCTOBER[10:15]:
        rows.append(sale(d, "Link de pagamento", "Cartão de crédito", 3, 600.0, 41.94))
    for d in OCTOBER[:20]:
        rows.append(sale(d, "Checkout", "Boleto", 1, 150.0, 3.49))
    rows.append(sale(OCTOBER[20], "Checkout", "Boleto", 1, 150.0, 0.0, "Vencido"))
    rows.append(sale(OCTOBER[21], "Checkout", "Boleto", 1, 150.0, 0.0, "Aguardando pagamento"))
    rows.append(sale(OCTOBER[22], "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94, "Reembolsado"))
    for d in OCTOBER[:4]:
        rows.append(sale(d, "", "Pix", 1, 50.0, 0.0))
    return rows


def asaas() -> list[list[str]]:
    """Outubro no Asaas (só online): 40 vendas de R$ 200 no cartão a 4,99%, 10 PIX de R$ 100 a R$ 1,99 e 30 boletos
    de R$ 150 a R$ 3,49; um boleto vencido e um aguardando pagamento ficam fora."""
    rows = [["Data", "Forma de pagamento", "Parcelas", "Valor", "Taxa", "Valor líquido", "Situação"]]
    for i in range(40):
        d = OCTOBER[i % 31]
        rows.append(row(d, "Cartão de Crédito", "1", "200,00", "9,98", "190,02", "Confirmado"))
    for d in OCTOBER[:10]:
        rows.append(row(d, "Pix", "1", "100,00", "1,99", "98,01", "Recebido"))
    for i in range(30):
        rows.append(row(OCTOBER[i], "Boleto Bancário", "1", "150,00", "3,49", "146,51", "Recebido"))
    rows.append(row(OCTOBER[30], "Boleto Bancário", "1", "150,00", "", "", "Vencido"))
    rows.append(row(OCTOBER[30], "Boleto Bancário", "1", "150,00", "", "", "Aguardando pagamento"))
    return rows


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


@pytest.fixture
def client_id(h) -> int:
    with h.sv.db.session() as s:
        c = Client(cnpj=CNPJ, razao_social="LOJA BOA LTDA", status=ClientStatus.ACTIVE, regime="simples", uf="SP",
                   fronts=[], profile={}, company_data={})
        s.add(c)
        s.flush()
        return c.id


def add(h: Harness, client_id: int, x: dict, received: date = RECEIVED) -> None:
    with h.sv.db.session() as s:
        n = s.query(Document).count()
        s.add(Document(client_id=client_id, kind="extrato_maquininha", status="processado", extracted=x,
                       filename=f"{n}.csv", mime="text/csv", size=1, sha256=f"{n:064d}", storage_path="-", source="teste",
                       created_at=datetime(received.year, received.month, received.day, 15, 0)))


def profile(h: Harness, client_id: int) -> dict:
    with h.sv.db.session() as s:
        return engine.build_profile(s, s.get(Client, client_id), date(2026, 12, 2))


def findings(h: Harness, client_id: int) -> dict[str, dict]:
    """Economias por adquirente, pelo fim da chave: {"mercado_pago_(online)": {tipo: economia}}."""
    with h.sv.db.session() as s:
        found = payments.analyze(engine.build_profile(s, s.get(Client, client_id), date(2026, 12, 2)), Refs(s))
    out: dict[str, dict] = {}
    for f in found:
        out.setdefault(f.key.rsplit(":", 1)[-1], {})[f.kind] = f
    return out


def ref(h: Harness, dotted: str) -> float:
    with h.sv.db.session() as s:
        return Refs(s)(dotted)


# --------------------------------------------------------------------------- leitura do extrato

def test_one_file_with_machine_and_online_sales_becomes_two_acquirers():
    x = tables.parse_acquirer_statement(mercado_pago(), "relatorio mercado pago outubro.csv")
    assert (x["adquirente"], x["canal"]) == ("Mercado Pago", "presencial")
    mods = x["modalidades"]
    assert mods["debito"] == {"bruto": 3100.0, "taxa": 61.69, "qtd": 31}
    assert mods["credito_vista"]["bruto"] == 6200.0
    assert mods["pix"] == {"bruto": 200.0, "taxa": 0.0, "qtd": 4}  # PIX sem canal: o da maioria das vendas
    assert "boleto" not in mods and "credito_2a6" not in mods

    online = x["online"]
    assert (online["adquirente"], online["canal"]) == ("Mercado Pago (online)", "online")
    assert online["modalidades"]["credito_vista"] == {"bruto": 3000.0, "taxa": 149.4, "qtd": 10}  # o reembolso sai
    assert online["modalidades"]["credito_2a6"] == {"bruto": 3000.0, "taxa": 209.7, "qtd": 5}
    assert online["modalidades"]["boleto"] == {"bruto": 3000.0, "taxa": 69.8, "qtd": 20}  # vencido e aguardando saem
    # o arquivo cobre outubro inteiro para os dois canais, mesmo que a venda online pare no dia 20
    assert x["por_mes"]["2026-10"]["dias"] == online["por_mes"]["2026-10"]["dias"] == [1, 31]
    assert online["periodo_inicio"] == "2026-10-01" and online["periodo_fim"] == "2026-10-31"


def test_a_few_mislabelled_rows_stay_with_the_main_channel():
    rows = [r for r in mercado_pago() if r[1] in ("Canal de venda", "Point")]
    rows.append(sale(OCTOBER[3], "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94))
    x = tables.parse_acquirer_statement(rows, "mercado pago")
    assert "online" not in x and x["canal"] == "presencial"
    assert x["modalidades"]["credito_vista"]["bruto"] == 6500.0  # a venda ficou no total, só não virou outro gateway


def test_rows_without_a_channel_are_machine_sales_unless_most_of_the_file_is_online():
    rows = [["Data da venda", "Produto", "Parcelas", "Valor bruto", "Valor da taxa", "Status"]]
    for d in OCTOBER:  # maquininha: o produto diz só "Crédito"
        rows.append(row(d, "Crédito", "1", "200,00", "7,98", "Aprovada"))
    for d in OCTOBER[:5]:
        rows.append(row(d, "Link de pagamento - Crédito", "1", "300,00", "14,94", "Aprovada"))
    x = tables.parse_acquirer_statement(rows, "extrato stone")
    assert x["modalidades"]["credito_vista"]["qtd"] == 31 and x["online"]["modalidades"]["credito_vista"]["qtd"] == 5
    checkout = [rows[0]] + rows[32:] + [row(d, "Pix", "1", "50,00", "0,50", "Aprovada") for d in OCTOBER[:2]]
    y = tables.parse_acquirer_statement(checkout, "extrato stone")  # relatório só do link: o PIX também é online
    assert (y["adquirente"], y["canal"]) == ("Stone (online)", "online") and y["modalidades"]["pix"]["qtd"] == 2


def test_online_only_gateway_with_boletos():
    x = tables.parse_acquirer_statement(asaas(), "extrato asaas.xlsx")
    assert (x["adquirente"], x["canal"]) == ("Asaas", "online") and "online" not in x
    assert x["modalidades"]["boleto"] == {"bruto": 4500.0, "taxa": 104.7, "qtd": 30}
    assert x["modalidades"]["pix"]["taxa"] == pytest.approx(19.9)
    # gateway desconhecido, mas o nome do arquivo diz que é loja virtual
    y = tables.parse_acquirer_statement(asaas(), "vendas da loja virtual.csv")
    assert (y["adquirente"], y["canal"]) == ("Gateway online", "online")


def test_short_brand_names_only_count_as_whole_words():
    assert tables.detect_brand("Credenciamento do Frederico", tables.ACQUIRERS) is None  # antes: "Rede"
    assert tables.detect_brand("Decoração verificada", tables.ACQUIRERS) is None  # antes: "Vero"
    assert tables.detect_brand("Extrato Rede - vendas", tables.ACQUIRERS) == "Rede"
    assert tables.detect_brand("vendas_stone_out.csv", tables.ACQUIRERS) == "Stone"
    assert tables.detect_brand("Internet banking", tables.BANKS) is None
    assert tables.detect_brand("Banco Inter S.A.", tables.BANKS) == "Inter"


def test_pdf_summary_channel():
    mixed = ("Mercado Pago - resumo de vendas de outubro\nVendas na maquininha Point e por link de pagamento\n"
             "Débito R$ 3.100,00 R$ 61,69\nCrédito à vista R$ 9.200,00 R$ 459,08\nBoleto R$ 3.000,00 R$ 69,80\n")
    data, _ = extractors.extract_acquirer_text(mixed)
    assert data["adquirente"] == "Mercado Pago" and data["misto"] is True
    assert data["modalidades"]["boleto"]["qtd"] == 0  # a linha do resumo não diz quantos boletos foram pagos
    online, _ = extractors.extract_acquirer_text("Asaas\nCobranças recebidas\nPix R$ 1.000,00 R$ 19,90\n"
                                                 "Cartão de crédito R$ 8.000,00 R$ 399,20\n")
    assert (online["adquirente"], online["canal"]) == ("Asaas", "online") and "misto" not in online


# --------------------------------------------------------------------------- análise

def test_online_sales_are_negotiated_with_gateway_targets_never_switched_to_a_machine(h, client_id):
    add(h, client_id, tables.parse_acquirer_statement(asaas(), "extrato asaas.csv"))
    acq = profile(h, client_id)["payments"]["acquirers"]["Asaas"]
    assert acq["canal"] == "online" and acq["months"] == 1.0
    f = findings(h, client_id)["asaas"]
    assert "troca_maquininha" not in f  # quem vende online não troca o gateway por maquininha

    mdr = f["mdr"]
    target_card, target_pix = ref(h, "taxa_alvo_online.credito_vista"), ref(h, "taxa_alvo_online.pix")
    expected = 8000.0 * (4.99 - target_card) / 100 + 1000.0 * (1.99 - target_pix) / 100
    assert mdr.monthly == pytest.approx(expected, abs=0.01)
    assert mdr.title == "Reduzir as taxas das vendas online (Asaas)" and "gateway" in mdr.actions[0]
    assert "boleto" not in mdr.baseline["taxas"]

    boleto = f["boleto"]
    target = ref(h, "bancos.custo_boleto")
    assert boleto.monthly == pytest.approx(30 * (3.49 - target), abs=0.01)
    assert boleto.title == "Pagar menos por boleto (Asaas)" and boleto.requires_human
    assert "Tarifa de hoje: R$ 104,70 ÷ 30 boletos = R$ 3,49 por boleto" in boleto.calculation
    assert boleto.baseline == {"custo_boleto": 3.49, "adquirente": "Asaas", "boletos_mes": 30.0}

    pix = f["pix"]
    assert pix.title == "Levar parte das vendas online para o PIX" and "checkout" in pix.actions[0]


def test_mixed_file_compares_only_the_machine_sales_with_machine_offers(h, client_id):
    add(h, client_id, tables.parse_acquirer_statement(mercado_pago(), "mercado pago"))
    f = findings(h, client_id)
    machine, web = f["mercado_pago"], f["mercado_pago_(online)"]
    switch = machine["troca_maquininha"]
    assert "você vende R$ 9.300,00/mês em cartão" in switch.calculation[0]  # só débito e crédito da Point
    assert "troca_maquininha" not in web
    assert web["mdr"].title == "Reduzir as taxas das vendas online (Mercado Pago)"
    assert web["mdr"].key == "pagamentos:mdr:mercado_pago_(online)"
    assert web["boleto"].monthly == pytest.approx(20 * (3.49 - ref(h, "bancos.custo_boleto")), abs=0.01)
    assert machine["mdr"].title == "Reduzir as taxas da maquininha (Mercado Pago)"


def test_pdf_mixing_both_channels_gets_no_machine_suggestion(h, client_id):
    text = ("Mercado Pago - resumo de vendas de outubro\nVendas na maquininha Point e por link de pagamento\n"
            "Débito R$ 3.100,00 R$ 61,69\nCrédito à vista R$ 9.200,00 R$ 459,08\n")
    add(h, client_id, extractors.extract_acquirer_text(text)[0])
    f = findings(h, client_id)["mercado_pago"]
    assert "troca_maquininha" not in f and "mdr" in f  # negociar continua valendo; trocar fica sem base
    reply = texts_to(h.send(ADMIN, f"/ofertas {CNPJ}"), ADMIN)
    assert "mistura maquininha e venda online" in reply


def test_team_compares_each_channel_with_its_own_offers(h, client_id):
    add(h, client_id, tables.parse_acquirer_statement(mercado_pago(), "mercado pago"))
    reply = texts_to(h.send(ADMIN, f"/ofertas {CNPJ}"), ADMIN)
    machine, online = (next(part for part in reply.split("\n\n") if part.startswith(f"*{name}*:"))
                       for name in ("Mercado Pago", "Mercado Pago (online)"))
    assert "R$ 9.300,00/mês em cartão" in machine and "Link de pagamento" not in machine
    assert "R$ 6.000,00/mês em cartão" in online and "Mercado Pago (Link de pagamento, recebimento na hora)" in online
    assert "Point" not in online
    catalog = texts_to(h.send(ADMIN, "/ofertas"), ADMIN)
    assert "mercadopago-link-na-hora — Mercado Pago (Link de pagamento, recebimento na hora) · venda online" in catalog
    reply = texts_to(h.send(ADMIN, f"/taxas {CNPJ} Mercado Pago (online) vista=3,99"), ADMIN)
    assert "Taxas contratadas de Mercado Pago (online) registradas" in reply
    with h.sv.db.session() as s:
        assert s.get(Client, client_id).profile["taxas_contratadas"] == {"Mercado Pago (online)": {"credito_vista": 3.99}}


def test_team_validates_the_boleto_fee_it_negotiated(h, client_id):
    add(h, client_id, tables.parse_acquirer_statement(asaas(), "extrato asaas.csv"))
    with h.sv.db.session() as s:
        engine.run_analysis(s, s.get(Client, client_id), date(2026, 12, 2))
        code = s.scalar(select(Opportunity.code).where(Opportunity.kind == "boleto"))
    reply = texts_to(h.send(ADMIN, f"/proposta {code} boleto=1,79 Asaas baixou a tarifa"), ADMIN)
    assert f"{code} validada(s): R$ 51,00/mês" in reply
    with h.sv.db.session() as s:
        opp = s.scalar(select(Opportunity).where(Opportunity.code == code))
        assert opp.status == OpportunityStatus.VALIDATED
        assert opp.validated_monthly == pytest.approx(30 * (3.49 - 1.79), abs=0.01)
        assert "Boleto: R$ 3,49 → R$ 1,79 por boleto × 30,0 boletos/mês = economia de R$ 51,00/mês" in opp.calculation
        assert opp.baseline["custo_boleto"] == 3.49  # a linha de base continua a de antes da negociação


# --------------------------------------------------------------------------- medição

def test_each_channel_is_measured_on_its_own_sales(h, client_id):
    add(h, client_id, tables.parse_acquirer_statement(mercado_pago(), "mercado pago"))
    with h.sv.db.session() as s:
        october = engine.build_months(s, s.get(Client, client_id))["2026-10"]
    assert set(october["acquirers"]) == {"Mercado Pago", "Mercado Pago (online)"}
    assert all(a["completo"] for a in october["acquirers"].values())

    online = {"adquirente": "Mercado Pago (online)", "taxas": {"credito_vista": 5.98, "credito_2a6": 7.99}}
    m = measure("mdr", online, {}, october)
    assert m.amount == pytest.approx(3000 * 1.0 / 100 + 3000 * 1.0 / 100)  # 1 p.p. a menos em cada, só no link
    assert m.source == "extrato da Mercado Pago (online)"

    boleto = measure("boleto", {"adquirente": "Mercado Pago (online)", "custo_boleto": 4.99}, {}, october)
    assert boleto.amount == pytest.approx(20 * 1.5) and boleto.lines == [
        "Boletos pagos: 20 × (R$ 4,99 → R$ 3,49) = R$ 30,00"]
    assert measure("boleto", {"adquirente": "Mercado Pago", "custo_boleto": 4.99}, {}, october) is None


def gateway_rows(month: list[date], card_fee: float, pix_fee: float) -> list[list[str]]:
    """Venda só online: 40 links de R$ 200 no crédito à vista e 10 PIX de R$ 100, com as tarifas dadas."""
    rows = [["Data da venda", "Canal de venda", "Meio de pagamento", "Parcelas", "Valor bruto", "Tarifa", "Valor líquido",
             "Status"]]
    rows += [sale(month[i % len(month)], "Link de pagamento", "Cartão de crédito", 1, 200.0, card_fee) for i in range(40)]
    return rows + [sale(d, "Link de pagamento", "Pix", 1, 100.0, pix_fee) for d in month[:10]]


def test_online_sales_switch_to_a_cheaper_gateway_and_are_measured_there(h, client_id):
    expensive = gateway_rows(OCTOBER, 12.98, 1.99)  # crédito a 6,49% e PIX a 1,99%
    expensive[0][1] = "Origem"  # outro gateway, outro layout: a origem diz que é venda online
    add(h, client_id, tables.parse_acquirer_statement(expensive, "extrato asaas.csv"))
    switch = findings(h, client_id)["asaas"]["troca_maquininha"]
    assert switch.title == "Trocar o gateway das vendas online (Asaas) pelo Mercado Pago"
    assert switch.monthly == pytest.approx(8000 * (6.49 - 4.98) / 100 + 1000 * (1.99 - 0.99) / 100)
    assert switch.evidence["oferta"] == "mercadopago-link-na-hora"  # recebe em até 1 dia: os planos de 14 e 30 ficam fora
    assert switch.evidence["provedor"] == "Mercado Pago (online)"
    assert switch.actions[0].startswith("Criar a conta no Mercado Pago em https://www.mercadopago.com.br/")
    assert "as suas vendas online custariam" in switch.description

    november = [date(2026, 11, d) for d in range(1, 31)]
    add(h, client_id, tables.parse_acquirer_statement(gateway_rows(november, 9.96, 0.99), "mercado pago novembro.csv"),
        received=date(2026, 12, 1))
    with h.sv.db.session() as s:
        month = engine.build_months(s, s.get(Client, client_id))["2026-11"]
    measured = measure("troca_maquininha", switch.baseline, switch.evidence, month)
    assert measured.amount == pytest.approx(switch.monthly) and measured.source == "extrato da Mercado Pago (online)"


def test_team_registers_an_online_gateway_proposal_without_debit(h):
    reply = texts_to(h.send(ADMIN, "/oferta nova gw-parceiro 1 online vista=3,49 2a6=5,2 7a12=7,9 pix=0,8 Gateway X, "
                                   "parceria Automine"), ADMIN)
    assert "Oferta gw-parceiro registrada: Gateway X (parceria Automine), recebe em 1 dia útil" in reply
    detail = texts_to(h.send(ADMIN, "/oferta gw-parceiro"), ADMIN)
    assert "*gw-parceiro* — Gateway X (parceria Automine) · venda online" in detail
    assert "faixa única: à vista 3,49% · 2 a 6x 5,20% · 7 a 12x 7,90% · PIX 0,80%" in detail and "débito" not in detail
    assert "Faltam as taxas de: Débito" in texts_to(h.send(ADMIN, "/oferta nova pos-x 1 vista=3 2a6=5 7a12=7 POS X, a"),
                                                    ADMIN)
