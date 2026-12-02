"""Conferência da matemática: leitura dos documentos, Simples Nacional, Fator R, maquininhas, comissão, PIX e dias úteis.

Cada valor esperado foi calculado à mão a partir da lei ou do documento de exemplo (memória de cálculo nos comentários).
"""
from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from automine_bot.analysis import commission, payments, simples, tax
from automine_bot.calendar_br import add_business_days, competence_due_date, is_business_day, nth_business_day
from automine_bot.documents import extractors, nfe, tables
from automine_bot.pix import br_code, crc16
from automine_bot.references import Refs

FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.fixture
def refs(db):
    with db.session() as s:
        return Refs(s)  # valores padrão de references.DEFAULTS


# ---------------------------------------------------------------- leitura dos documentos (sem IA)
def test_pgdas_extract():
    text = (FIXTURES / "pgdas_2026_10.txt").read_text()
    assert extractors.classify(text, "pgdas.pdf")[0] == "pgdas"
    x, conf = extractors.extract_pgdas(text)
    assert conf == 1.0
    assert x["competencia"] == "2026-10" and x["rpa"] == 85_000 and x["rbt12"] == 910_000
    assert x["anexos"] == {"I": 85_000}
    # o DAS declarado bate com a fórmula da LC 123: (910.000 × 10,70% − 22.500) ÷ 910.000 = 8,2275% de 85.000
    assert x["valor_das"] == pytest.approx(simples.valor_das("I", x["rbt12"], x["rpa"]), abs=0.05)


def test_das_extract_with_fine():
    x, _ = extractors.extract_das((FIXTURES / "das_2026_10.txt").read_text())
    assert x["competencia"] == "2026-10" and x["pago"] is True
    assert (x["principal"], x["multa"], x["juros"], x["valor"]) == (6993.38, 69.93, 0.0, 7063.31)
    assert x["vencimento"] == "2026-11-20" and x["data_pagamento"] == "2026-11-25"


def test_energy_bill_extract():
    text = (FIXTURES / "energia_2026_10.txt").read_text()
    assert extractors.classify(text, "conta.pdf")[0] == "conta_energia"
    x, _ = extractors.extract_energy(text)
    assert x["distribuidora"] == "Enel" and x["grupo"] == "B" and x["competencia"] == "2026-10"
    assert (x["total"], x["consumo_kwh"], x["reativo_rs"], x["multa_juros_rs"]) == (1653.18, 1850.0, 86.4, 34.38)


def test_acquirer_csv_effective_rates():
    rows = tables.read_rows((FIXTURES / "maquininha_stone.csv").read_bytes(), "maquininha_stone.csv")
    x = tables.parse_acquirer_statement(rows, "stone")
    assert x["adquirente"] == "Stone" and x["transacoes"] == 7
    rates = {k: round(v, 2) for k, v in payments.effective_rates(x["modalidades"]).items()}
    # taxa efetiva = taxa cobrada ÷ bruto: 6,84 ÷ 360 = 1,90%; 26,95 ÷ 770 = 3,50%; 40,50 ÷ 900 = 4,50% ...
    assert rates == {"debito": 1.9, "credito_vista": 3.5, "credito_2a6": 4.5, "credito_7a12": 5.5, "pix": 0.75}


def test_ofx_bank_fees():
    x = tables.parse_ofx((FIXTURES / "banco.ofx").read_text(encoding="latin-1"), "banco.ofx")
    assert x["banco"] == "Itaú" and x["tarifas"] == pytest.approx(89.90 + 12.50) and x["juros"] == 45.32


def test_nfe_purchase():
    data = (FIXTURES / "nfe_compra.xml").read_bytes()
    assert nfe.is_nfe(data)
    x = nfe.parse_nfe(data, "11222333000181")
    assert x["tipo"] == "entrada" and x["emitente"]["cnpj"] == "99888777000166"
    assert x["valor_total"] == 1590.0 and len(x["itens"]) == 2
    item = x["itens"][0]
    assert (item["ncm"], item["quantidade"], item["valor_unitario"], item["csosn"]) == ("30049099", 100.0, 10.0, "500")


# ---------------------------------------------------------------- Simples Nacional (LC 123/2006, redação LC 155/2016)
@pytest.mark.parametrize("anexo,rbt12,expected", [
    ("I", 150_000, 4.00),        # 1ª faixa: alíquota nominal
    ("I", 360_000, 5.65),        # (360.000 × 7,30% − 5.940) ÷ 360.000
    ("III", 600_000, 10.56),     # (600.000 × 13,50% − 17.640) ÷ 600.000
    ("V", 600_000, 17.85),       # (600.000 × 19,50% − 9.900) ÷ 600.000
    ("I", 4_000_000, 9.55),      # (4.000.000 × 19% − 378.000) ÷ 4.000.000
])
def test_simples_effective_rate(anexo, rbt12, expected):
    assert simples.aliquota_efetiva(anexo, rbt12) == pytest.approx(expected, abs=0.005)


def test_fator_r_saving(refs):
    # Serviço no Anexo V, receita 12 meses R$ 600 mil, folha 12 meses R$ 120 mil → Fator R 20% (< 28%)
    profile = {"tax": {"pgdas": {"2026-10": {"anexos": {"V": 50_000}, "rpa": 50_000, "rbt12": 600_000, "fs12": 120_000}},
                       "payroll": {}}}
    f = tax.fator_r(profile, refs)
    # DAS Anexo V: 17,85% × 50.000 = 8.925,00 | Anexo III: 10,56% × 50.000 = 5.280,00
    # pró-labore extra: (28% × 600.000 − 120.000) ÷ 12 × 1,01 = 4.040,00; custo 38,5% = 1.555,40
    # economia: 8.925,00 − 5.280,00 − 1.555,40 = 2.089,60
    assert f is not None and f.monthly == pytest.approx(2089.60, abs=0.01)
    assert f.immediate and not f.requires_human


def test_fator_r_not_applicable_above_28_percent(refs):
    profile = {"tax": {"pgdas": {"2026-10": {"anexos": {"V": 50_000}, "rpa": 50_000, "rbt12": 600_000, "fs12": 180_000}},
                       "payroll": {}}}
    assert tax.fator_r(profile, refs) is None


# ---------------------------------------------------------------- maquininhas
def test_compare_rates_monthly_saving():
    mods = {"debito": {"bruto": 30_000, "taxa": 570}, "credito_vista": {"bruto": 60_000, "taxa": 2_100}}
    current = payments.effective_rates(mods)  # 1,90% e 3,50%
    total, lines = payments.compare_rates(mods, 3, current, {"debito": 1.09, "credito_vista": 2.69})
    # débito: 10.000/mês × 0,81 p.p. = 81,00 | crédito: 20.000/mês × 0,81 p.p. = 162,00
    assert total == pytest.approx(243.00) and len(lines) == 2


def test_compare_rates_ignores_worse_proposal():
    mods = {"debito": {"bruto": 30_000, "taxa": 300}}  # 1,00%
    assert payments.compare_rates(mods, 3, payments.effective_rates(mods), {"debito": 1.09})[0] == 0


# ---------------------------------------------------------------- comissão da Automine
def test_plan_commission():
    assert commission.commission_on(1_000, "plano", "bronze") == 150
    assert commission.commission_on(1_000, "plano", "prata") == 250
    assert commission.commission_on(1_000, "plano", "ouro") == 300
    assert commission.net_gain(1_000, "plano", "prata") == 750


def test_progressive_commission_uses_marginal_brackets():
    # 20% até 100 mil, 15% até 500 mil, 10% acima — faixas marginais sobre o acumulado
    assert commission.progressive_commission(150_000) == 20_000 + 7_500
    assert commission.progressive_commission(600_000) == 20_000 + 60_000 + 10_000
    # 50 mil novos sobre 80 mil já acumulados: 20 mil a 20% + 30 mil a 15%
    assert commission.commission_on(50_000, "progressiva", None, accumulated_before=80_000) == 4_000 + 4_500


# ---------------------------------------------------------------- PIX copia e cola
def test_pix_crc_matches_central_bank_example():
    # exemplo do Manual de Padrões para Iniciação do Pix (Banco Central)
    payload = ("00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000"
               "5204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***6304")
    assert crc16(payload) == "1D3D"


def test_pix_br_code_fields():
    code = br_code("vendas@automine.com.br", "Automine Intermediação", "São Paulo", 1234.5, txid="FAT-2027-000001")
    assert code.startswith("000201") and "br.gov.bcb.pix" in code and "5802BR" in code
    assert "54071234.50" in code and "FAT2027000001" in code and "AUTOMINE INTERMEDIACAO" in code
    assert code[-4:] == crc16(code[:-4])


# ---------------------------------------------------------------- dias úteis (prazos do contrato e das obrigações)
def test_business_days():
    assert nth_business_day(2027, 1, 5) == date(2027, 1, 8)  # 1º/jan feriado; 4 a 8 de janeiro
    assert competence_due_date("2026-12", 5) == date(2027, 1, 8)  # documentos de dezembro: 5º dia útil de janeiro
    assert not is_business_day(date(2026, 11, 20))  # Consciência Negra, feriado nacional desde 2024
    assert add_business_days(date(2026, 11, 19), 1) == date(2026, 11, 23)
