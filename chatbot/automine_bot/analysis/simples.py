"""Simples Nacional: tabelas da LC 123/2006 com a redação da LC 155/2016 (vigentes desde 2018).

Alíquota efetiva = (RBT12 × alíquota nominal − parcela a deduzir) ÷ RBT12.
"""
from __future__ import annotations

LIMITE_SIMPLES = 4_800_000.0
SUBLIMITE_ICMS_ISS = 3_600_000.0
FATOR_R_MINIMO = 0.28

# anexo: [(limite superior da faixa, alíquota nominal %, parcela a deduzir R$)]
TABELAS: dict[str, list[tuple[float, float, float]]] = {
    "I": [(180_000, 4.00, 0), (360_000, 7.30, 5_940), (720_000, 9.50, 13_860),
          (1_800_000, 10.70, 22_500), (3_600_000, 14.30, 87_300), (4_800_000, 19.00, 378_000)],
    "II": [(180_000, 4.50, 0), (360_000, 7.80, 5_940), (720_000, 10.00, 13_860),
           (1_800_000, 11.20, 22_500), (3_600_000, 14.70, 85_500), (4_800_000, 30.00, 720_000)],
    "III": [(180_000, 6.00, 0), (360_000, 11.20, 9_360), (720_000, 13.50, 17_640),
            (1_800_000, 16.00, 35_640), (3_600_000, 21.00, 125_640), (4_800_000, 33.00, 648_000)],
    "IV": [(180_000, 4.50, 0), (360_000, 9.00, 8_100), (720_000, 10.20, 12_420),
           (1_800_000, 14.00, 39_780), (3_600_000, 22.00, 183_780), (4_800_000, 33.00, 828_000)],
    "V": [(180_000, 15.50, 0), (360_000, 18.00, 4_500), (720_000, 19.50, 9_900),
          (1_800_000, 20.50, 17_100), (3_600_000, 23.00, 62_100), (4_800_000, 30.50, 540_000)],
}

# Repartição dos tributos (% do valor do DAS) — usada para segregar receitas monofásicas e com ICMS-ST
_I_1 = {"IRPJ": 5.50, "CSLL": 3.50, "COFINS": 12.74, "PIS": 2.76, "CPP": 41.50, "ICMS": 34.00}
_I_3 = {"IRPJ": 5.50, "CSLL": 3.50, "COFINS": 12.74, "PIS": 2.76, "CPP": 42.00, "ICMS": 33.50}
_I_6 = {"IRPJ": 13.50, "CSLL": 10.00, "COFINS": 28.27, "PIS": 6.13, "CPP": 42.10, "ICMS": 0.0}
_II_1 = {"IRPJ": 5.50, "CSLL": 3.50, "COFINS": 11.51, "PIS": 2.49, "CPP": 37.50, "IPI": 7.50, "ICMS": 32.00}
_II_6 = {"IRPJ": 8.50, "CSLL": 7.50, "COFINS": 20.96, "PIS": 4.54, "CPP": 23.50, "IPI": 35.00, "ICMS": 0.0}
REPARTICAO: dict[str, list[dict[str, float]]] = {
    "I": [_I_1, _I_1, _I_3, _I_3, _I_3, _I_6],
    "II": [_II_1, _II_1, _II_1, _II_1, _II_1, _II_6],
}


def faixa(rbt12: float) -> int:
    """Índice da faixa (0 a 5). Acima do limite usa a última faixa."""
    for i, (limite, _, _) in enumerate(TABELAS["I"]):
        if rbt12 <= limite:
            return i
    return 5


def aliquota_efetiva(anexo: str, rbt12: float) -> float:
    """Alíquota efetiva em %, para a receita acumulada de 12 meses (RBT12)."""
    anexo = anexo.upper()
    if rbt12 <= 0:
        return TABELAS[anexo][0][1]
    _, nominal, deduzir = TABELAS[anexo][faixa(rbt12)]
    return max(0.0, (rbt12 * nominal / 100 - deduzir) / rbt12 * 100)


def valor_das(anexo: str, rbt12: float, receita_mes: float) -> float:
    return receita_mes * aliquota_efetiva(anexo, rbt12) / 100


def parcela(anexo: str, rbt12: float, tributos: tuple[str, ...]) -> float:
    """Soma da participação (%) dos tributos informados no DAS da faixa."""
    tabela = REPARTICAO.get(anexo.upper())
    if not tabela:
        return 0.0
    rep = tabela[faixa(rbt12)]
    return sum(rep.get(t, 0.0) for t in tributos)


def anexo_por_cnae(cnae: str | None) -> str:
    """Aproximação do anexo pela divisão do CNAE (confirmar com o contador)."""
    if not cnae:
        return "III"
    divisao = int(str(cnae)[:2]) if str(cnae)[:2].isdigit() else 0
    if 45 <= divisao <= 47:
        return "I"
    if 10 <= divisao <= 33:
        return "II"
    if divisao in (41, 42, 43, 81):  # construção, vigilância e limpeza: anexo IV
        return "IV"
    return "III"


def atividade_por_cnae(cnae: str | None) -> str:
    anexo = anexo_por_cnae(cnae)
    return {"I": "comercio", "II": "industria"}.get(anexo, "servicos")
