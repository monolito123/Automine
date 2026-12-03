"""Catálogo de documentos: o que pedir ao cliente, onde ele encontra e qual obrigação mensal cumpre."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class DocKind:
    key: str
    label: str
    how_to: str
    requirement: str | None = None  # obrigação mensal que este documento cumpre


KINDS: dict[str, DocKind] = {k.key: k for k in (
    DocKind("pgdas", "Extrato do PGDAS-D (Simples Nacional)",
            "Portal do Simples Nacional > PGDAS-D > Consultar Declarações > Imprimir extrato (PDF)", "faturamento"),
    DocKind("faturamento", "Relatório de faturamento/vendas do mês",
            "Exportação do seu sistema de vendas ou ERP (Excel, CSV ou PDF)", "faturamento"),
    DocKind("das", "Guia DAS paga (com comprovante)",
            "PDF da guia + comprovante do banco; foto também serve", "guias_impostos"),
    DocKind("darf", "DARF pago (com comprovante)", "PDF da guia + comprovante do banco", "guias_impostos"),
    DocKind("folha", "Resumo da folha de pagamento e pró-labore",
            "Relatório 'resumo da folha' enviado pelo contador (PDF)", "folha"),
    DocKind("extrato_maquininha", "Extrato de vendas da maquininha e do gateway online",
            "No app ou site da maquininha ou do gateway (link de pagamento, loja virtual, boleto): Vendas/Recebíveis > "
            "Exportar (Excel ou CSV), com todos os canais de venda", "extrato_maquininha"),
    DocKind("taxas_contratadas", "Contrato ou tabela de taxas da maquininha ou do gateway",
            "Proposta/contrato da adquirente ou do gateway, ou print da tela de taxas no app"),
    DocKind("nfe", "XML das notas fiscais de compra e venda",
            "Seu sistema emissor ou o contador: exportar XML do mês (pode mandar em .zip)", "notas_compra"),
    DocKind("conta_energia", "Conta de energia elétrica", "PDF da distribuidora ou foto da conta", "conta_energia"),
    DocKind("conta_agua", "Conta de água e esgoto", "PDF ou foto da conta", "conta_agua"),
    DocKind("conta_telecom", "Conta de telefone e internet", "PDF da operadora (com o detalhamento das linhas)", "conta_telecom"),
    DocKind("extrato_bancario", "Extrato bancário do mês",
            "Internet banking: extrato da conta PJ em PDF, Excel ou OFX", "tarifas_bancarias"),
    DocKind("estoque", "Relatório de posição de estoque", "Exportação do ERP com custo e data da última venda"),
    DocKind("contrato_assinado", "Contrato assinado", "Contrato da Automine assinado no gov.br"),
    DocKind("outro", "Outro documento", ""),
)}

# Obrigações mensais: o que o cliente envia até o 5º dia útil do mês seguinte.
# Declarações e guias são do mês anterior (o PGDAS-D e o DAS de outubro são entregues/pagos em novembro):
# veja LAGGED_KINDS e obligation_competence().
REQUIREMENTS: dict[str, tuple[str, tuple[str, ...]]] = {
    "faturamento": ("Faturamento do mês (relatório de vendas ou o PGDAS-D declarado no mês)", ("pgdas", "faturamento")),
    "guias_impostos": ("Guias de impostos pagas no mês (DAS/DARF) com comprovante", ("das", "darf")),
    "folha": ("Resumo da folha de pagamento e pró-labore", ("folha",)),
    "extrato_maquininha": ("Extrato da maquininha/gateway", ("extrato_maquininha",)),
    "notas_compra": ("XML das notas de compra", ("nfe",)),
    "conta_energia": ("Conta de energia", ("conta_energia",)),
    "conta_agua": ("Conta de água", ("conta_agua",)),
    "conta_telecom": ("Conta de telefone/internet", ("conta_telecom",)),
    "tarifas_bancarias": ("Extrato bancário", ("extrato_bancario",)),
}
DEFAULT_REQUIREMENTS = ("faturamento", "guias_impostos")
# documento recebido uma vez => passa a ser exigido todo mês (a análise depende da série)
AUTO_REQUIRE = {"folha", "extrato_maquininha", "conta_energia", "conta_agua", "conta_telecom", "tarifas_bancarias"}


def initial_checklist(regime: str) -> list[tuple[str, str]]:
    """Documentos do diagnóstico inicial (kind, período pedido)."""
    tax = [("pgdas", "últimos 12 meses"), ("das", "últimos 12 meses, com comprovantes")] if regime in ("simples", "mei", "desconhecido") \
        else [("darf", "últimos 12 meses, com comprovantes"), ("faturamento", "últimos 12 meses")]
    return tax + [
        ("folha", "últimos 12 meses"),
        ("extrato_maquininha", "últimos 3 meses"),
        ("taxas_contratadas", "atual"),
        ("nfe", "notas de compra dos últimos 3 meses"),
        ("conta_energia", "últimas 12 contas"),
        ("conta_agua", "últimas 6 contas"),
        ("conta_telecom", "últimas 3 contas"),
        ("extrato_bancario", "últimos 3 meses"),
    ]


def requirement_for(kind: str, extracted: dict | None = None) -> str | None:
    if kind == "nfe" and (extracted or {}).get("tipo") == "saida":
        return "faturamento"
    k = KINDS.get(kind)
    return k.requirement if k else None


LAGGED_KINDS = {"pgdas", "das", "darf"}


def obligation_competence(kind: str, competence: str | None) -> str | None:
    """Competência da obrigação que um documento cumpre (declaração/guia de M-1 é entregue/paga em M)."""
    if not competence or len(competence) != 7:
        return None
    if kind not in LAGGED_KINDS:
        return competence
    year, month = int(competence[:4]), int(competence[5:7]) + 1
    if month == 13:
        year, month = year + 1, 1
    return f"{year:04d}-{month:02d}"
