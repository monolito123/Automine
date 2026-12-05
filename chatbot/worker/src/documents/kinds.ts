/** Catálogo de documentos: o que pedir ao cliente, onde ele encontra e qual obrigação mensal cumpre. */

export interface DocKind {
  key: string;
  label: string;
  how_to: string;
  requirement: string | null; // obrigação mensal que este documento cumpre
}

function kind(key: string, label: string, how_to: string, requirement: string | null = null): DocKind {
  return { key, label, how_to, requirement };
}

export const KINDS: Record<string, DocKind> = Object.fromEntries(
  [
    kind("pgdas", "Extrato do PGDAS-D (Simples Nacional)",
      "Portal do Simples Nacional > PGDAS-D > Consultar Declarações > Imprimir extrato (PDF)", "faturamento"),
    kind("faturamento", "Relatório de faturamento/vendas do mês",
      "Exportação do seu sistema de vendas ou ERP (Excel, CSV ou PDF)", "faturamento"),
    kind("das", "Guia DAS paga (com comprovante)", "PDF da guia + comprovante do banco; foto também serve", "guias_impostos"),
    kind("darf", "DARF pago (com comprovante)", "PDF da guia + comprovante do banco", "guias_impostos"),
    kind("folha", "Resumo da folha de pagamento e pró-labore", "Relatório 'resumo da folha' enviado pelo contador (PDF)", "folha"),
    kind("extrato_maquininha", "Extrato de vendas da maquininha e do gateway online",
      "No app ou site da maquininha ou do gateway (link de pagamento, loja virtual, boleto): Vendas/Recebíveis > " +
        "Exportar (Excel ou CSV), com todos os canais de venda", "extrato_maquininha"),
    kind("taxas_contratadas", "Contrato ou tabela de taxas da maquininha ou do gateway",
      "Proposta/contrato da adquirente ou do gateway, ou print da tela de taxas no app"),
    kind("nfe", "XML das notas fiscais de compra e venda",
      "Seu sistema emissor ou o contador: exportar XML do mês (pode mandar em .zip)", "notas_compra"),
    kind("conta_energia", "Conta de energia elétrica", "PDF da distribuidora ou foto da conta", "conta_energia"),
    kind("conta_agua", "Conta de água e esgoto", "PDF ou foto da conta", "conta_agua"),
    kind("conta_telecom", "Conta de telefone e internet", "PDF da operadora (com o detalhamento das linhas)", "conta_telecom"),
    kind("extrato_bancario", "Extrato bancário do mês", "Internet banking: extrato da conta PJ em PDF, Excel ou OFX", "tarifas_bancarias"),
    kind("estoque", "Relatório de posição de estoque", "Exportação do ERP com custo e data da última venda"),
    kind("contrato_assinado", "Contrato assinado", "Contrato da Automine assinado no gov.br"),
    kind("outro", "Outro documento", ""),
  ].map((k) => [k.key, k]),
);

/**
 * Obrigações mensais: o que o cliente envia até o 5º dia útil do mês seguinte.
 * Declarações e guias são do mês anterior (o PGDAS-D e o DAS de outubro são entregues/pagos em novembro):
 * veja LAGGED_KINDS e obligationCompetence().
 */
export const REQUIREMENTS: Record<string, [string, readonly string[]]> = {
  faturamento: ["Faturamento do mês (relatório de vendas ou o PGDAS-D declarado no mês)", ["pgdas", "faturamento"]],
  guias_impostos: ["Guias de impostos pagas no mês (DAS/DARF) com comprovante", ["das", "darf"]],
  folha: ["Resumo da folha de pagamento e pró-labore", ["folha"]],
  extrato_maquininha: ["Extrato da maquininha/gateway", ["extrato_maquininha"]],
  notas_compra: ["XML das notas de compra", ["nfe"]],
  conta_energia: ["Conta de energia", ["conta_energia"]],
  conta_agua: ["Conta de água", ["conta_agua"]],
  conta_telecom: ["Conta de telefone/internet", ["conta_telecom"]],
  tarifas_bancarias: ["Extrato bancário", ["extrato_bancario"]],
};
export const DEFAULT_REQUIREMENTS = ["faturamento", "guias_impostos"] as const;
/** documento recebido uma vez => passa a ser exigido todo mês (a análise depende da série) */
export const AUTO_REQUIRE = new Set(["folha", "extrato_maquininha", "conta_energia", "conta_agua", "conta_telecom", "tarifas_bancarias"]);

/** Documentos do diagnóstico inicial (kind, período pedido). */
export function initialChecklist(regime: string): [string, string][] {
  const tax: [string, string][] = ["simples", "mei", "desconhecido"].includes(regime)
    ? [["pgdas", "últimos 12 meses"], ["das", "últimos 12 meses, com comprovantes"]]
    : [["darf", "últimos 12 meses, com comprovantes"], ["faturamento", "últimos 12 meses"]];
  return [
    ...tax,
    ["folha", "últimos 12 meses"],
    ["extrato_maquininha", "últimos 3 meses"],
    ["taxas_contratadas", "atual"],
    ["nfe", "notas de compra dos últimos 3 meses"],
    ["conta_energia", "últimas 12 contas"],
    ["conta_agua", "últimas 6 contas"],
    ["conta_telecom", "últimas 3 contas"],
    ["extrato_bancario", "últimos 3 meses"],
  ];
}

export function requirementFor(kindKey: string, extracted: Record<string, unknown> | null = null): string | null {
  if (kindKey === "nfe" && (extracted ?? {}).tipo === "saida") return "faturamento";
  return KINDS[kindKey]?.requirement ?? null;
}

export const LAGGED_KINDS = new Set(["pgdas", "das", "darf"]);

/** Competência da obrigação que um documento cumpre (declaração/guia de M-1 é entregue/paga em M). */
export function obligationCompetence(kindKey: string, competence: string | null | undefined): string | null {
  if (!competence || competence.length !== 7) return null;
  if (!LAGGED_KINDS.has(kindKey)) return competence;
  let year = Number.parseInt(competence.slice(0, 4), 10);
  let month = Number.parseInt(competence.slice(5, 7), 10) + 1;
  if (month === 13) {
    year += 1;
    month = 1;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

export function kindLabel(kindKey: string): string {
  return (KINDS[kindKey] ?? KINDS.outro!).label;
}
