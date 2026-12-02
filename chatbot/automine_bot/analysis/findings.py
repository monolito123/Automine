"""Resultado padronizado de cada análise (vira uma ``Opportunity`` no banco)."""
from __future__ import annotations

from dataclasses import dataclass, field

FRONTS = {
    "tributario": "Tributário",
    "pagamentos": "Maquininhas e meios de pagamento",
    "fornecedores": "Fornecedores",
    "estoque": "Estoque",
    "energia": "Energia elétrica",
    "agua": "Água e esgoto",
    "telecom": "Telefonia e internet",
    "bancos": "Tarifas bancárias",
}


@dataclass
class Finding:
    front: str
    kind: str
    key: str  # chave de deduplicação por cliente
    title: str
    description: str
    monthly: float = 0.0  # economia recorrente estimada por mês (R$)
    one_off: float = 0.0  # recuperação pontual estimada (R$)
    confidence: str = "media"  # alta | media | baixa
    immediate: bool = True  # pode ser apresentada ao cliente na hora
    requires_human: bool = False  # depende de negociação/validação da equipe
    calculation: list[str] = field(default_factory=list)  # memória de cálculo
    actions: list[str] = field(default_factory=list)  # o que fazer
    baseline: dict = field(default_factory=dict)  # linha de base para medir o realizado
    evidence: dict = field(default_factory=dict)

    @property
    def relevant(self) -> bool:
        return self.monthly >= 1 or self.one_off >= 1


def months_label(n: int) -> str:
    return f"{n} {'mês' if n == 1 else 'meses'}"
