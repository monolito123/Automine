"""Tarifas bancárias e juros de cheque especial."""
from __future__ import annotations

from ..references import Refs
from ..util import brl
from .findings import Finding


def analyze(profile: dict, refs: Refs) -> list[Finding]:
    out: list[Finding] = []
    for bank, data in (profile.get("bank") or {}).items():
        months = max(1, int(data.get("months") or 1))
        slug = bank.lower().replace(" ", "_")[:30]
        fees = (data.get("tarifas") or 0.0) / months
        target = refs("bancos.tarifa_alvo")
        if fees - target >= 5:
            top = sorted((data.get("itens") or {}).items(), key=lambda kv: kv[1], reverse=True)[:4]
            out.append(Finding(
                front="bancos", kind="tarifas", key=f"bancos:tarifas:{slug}",
                title=f"Cortar tarifas bancárias ({bank})",
                description="Contas PJ digitais isentam pacote, TED/PIX e manutenção; também dá para renegociar o pacote atual.",
                monthly=round(fees - target, 2), confidence="alta", immediate=True,
                calculation=[f"Tarifas: {brl(fees)}/mês"] + [f"{desc[:40]}: {brl(v / months)}/mês" for desc, v in top],
                actions=["Pedir a redução/isenção do pacote ao gerente", "Ou mover a movimentação para uma conta PJ isenta"],
                baseline={"tarifas_mensais": round(fees, 2), "banco": bank},
            ))
        interest = (data.get("juros") or 0.0) / months
        if interest >= 10:
            out.append(Finding(
                front="bancos", kind="juros", key=f"bancos:juros:{slug}",
                title=f"Trocar o cheque especial por crédito mais barato ({bank})",
                description="Cheque especial e juros de conta estão entre os créditos mais caros do mercado.",
                monthly=round(interest * 0.6, 2), confidence="baixa", immediate=True, requires_human=True,
                calculation=[f"Juros/encargos: {brl(interest)}/mês", "Linhas como capital de giro custam bem menos (~60% de economia)"],
                actions=["Cotar capital de giro/antecipação mais barata para quitar o cheque especial"],
            ))
    return [f for f in out if f.relevant]
