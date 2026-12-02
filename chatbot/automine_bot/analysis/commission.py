"""Comissão da Automine sobre a economia líquida gerada."""
from __future__ import annotations

PLANS = {
    "bronze": {"nome": "Bronze", "taxa": 15.0, "suporte": "Suporte básico: diagnóstico e recomendações"},
    "prata": {"nome": "Prata", "taxa": 25.0, "suporte": "Suporte completo na implementação e acompanhamento"},
    "ouro": {"nome": "Ouro", "taxa": 30.0, "suporte": "Atendimento premium, prioritário e contínuo"},
}

# Tabela progressiva do contrato (faixas marginais sobre a economia acumulada por oportunidade)
PROGRESSIVE = [(100_000.0, 20.0), (500_000.0, 15.0), (float("inf"), 10.0)]


def progressive_commission(accumulated: float) -> float:
    total, floor = 0.0, 0.0
    for ceiling, rate in PROGRESSIVE:
        if accumulated <= floor:
            break
        total += (min(accumulated, ceiling) - floor) * rate / 100
        floor = ceiling
    return round(total, 2)


def plan_rate(plan: str | None) -> float:
    return PLANS.get((plan or "").lower(), PLANS["prata"])["taxa"]


def commission_on(amount: float, mode: str, plan: str | None, accumulated_before: float = 0.0) -> float:
    """Comissão sobre ``amount`` de economia nova, considerando o acumulado anterior da oportunidade.

    Modo "plano": percentual fixo do plano. Modo "progressiva": diferença da tabela marginal entre
    o acumulado depois e antes (cláusula de saldo acumulado — evita reiniciar faixas)."""
    amount = max(0.0, amount)
    if mode == "progressiva":
        return round(progressive_commission(accumulated_before + amount) - progressive_commission(accumulated_before), 2)
    return round(amount * plan_rate(plan) / 100, 2)


def rate_label(mode: str, plan: str | None) -> str:
    if mode == "progressiva":
        return "tabela progressiva (20% até R$ 100 mil, 15% até R$ 500 mil, 10% acima)"
    info = PLANS.get((plan or "").lower(), PLANS["prata"])
    return f"plano {info['nome']} ({info['taxa']:.0f}%)"


def net_gain(saving: float, mode: str, plan: str | None) -> float:
    return round(saving - commission_on(saving, mode, plan), 2)
