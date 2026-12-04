/**
 * Valores de referência usados nas estimativas (taxas-alvo, descontos, alíquotas).
 *
 * São padrões conservadores para estimar a economia *na hora*. O administrador ajusta pelo WhatsApp
 * (`/ref categoria.chave valor`) conforme as propostas reais que a equipe consegue negociar.
 */
import { create, Session } from "./db/orm";
import { Reference } from "./models";

/** "categoria.chave" -> [valor, unidade, descrição, fonte] */
export const DEFAULTS: Record<string, [number, string, string, string]> = {
  // Meios de pagamento: taxas que a equipe costuma conseguir para PMEs (MDR por modalidade)
  "taxa_alvo.debito": [1.09, "%", "MDR débito", "média de propostas negociadas — revisar"],
  "taxa_alvo.credito_vista": [2.69, "%", "MDR crédito à vista", "média de propostas negociadas — revisar"],
  "taxa_alvo.credito_2a6": [3.19, "%", "MDR crédito parcelado 2 a 6x", "média de propostas negociadas — revisar"],
  "taxa_alvo.credito_7a12": [3.69, "%", "MDR crédito parcelado 7 a 12x", "média de propostas negociadas — revisar"],
  "taxa_alvo.voucher": [3.5, "%", "Vale-refeição/alimentação (após portabilidade, Lei 14.442/2022)", "referência — revisar"],
  "taxa_alvo.pix": [0.5, "%", "PIX recebido via maquininha/gateway", "referência — revisar"],
  "taxa_alvo.antecipacao_am": [1.69, "% a.m.", "Antecipação de recebíveis", "referência — revisar"],
  "taxa_alvo.aluguel_pos": [0.0, "R$/mês", "Aluguel por maquininha", "máquinas próprias ou isenção negociada"],
  // Gateways online (link de pagamento, loja virtual): venda sem cartão presente custa mais que na maquininha
  "taxa_alvo_online.debito": [1.99, "%", "Gateway online: débito", "tabelas públicas de gateways — revisar"],
  "taxa_alvo_online.credito_vista": [3.69, "%", "Gateway online: crédito à vista", "tabelas públicas de gateways — revisar"],
  "taxa_alvo_online.credito_2a6": [4.29, "%", "Gateway online: crédito parcelado 2 a 6x", "tabelas públicas de gateways — revisar"],
  "taxa_alvo_online.credito_7a12": [4.79, "%", "Gateway online: crédito parcelado 7 a 12x", "tabelas públicas de gateways — revisar"],
  "taxa_alvo_online.voucher": [3.5, "%", "Gateway online: vale-refeição/alimentação", "referência — revisar"],
  "taxa_alvo_online.pix": [0.99, "%", "Gateway online: PIX no link ou no checkout", "tabelas públicas de gateways — revisar"],
  "pagamentos.desvio_pix": [15.0, "%", "Parcela das vendas em cartão que costuma migrar para PIX com incentivo", "estimativa conservadora"],
  "pagamentos.margem_minima": [0.15, "p.p.", "Diferença mínima de taxa para apontar renegociação", "regra interna"],
  "pagamentos.troca_minima": [30.0, "R$/mês", "Economia mínima para sugerir trocar de maquininha", "regra interna"],
  "pagamentos.outras_bandeiras": [10.0, "%", "Parcela das vendas com Elo, Amex e Hipercard (taxas maiores)", "estimativa de mercado — ajustar com os extratos"],
  "pagamentos.validade_ofertas": [120.0, "dias", "Depois disso, a tabela de uma oferta precisa ser conferida de novo", "regra interna"],
  // Tributário
  "tributario.fator_r_custo": [38.5, "%", "Custo do pró-labore adicional (INSS 11% + IRPF 27,5%)", "conservador: maior faixa do IRPF"],
  "tributario.iss_presumido": [5.0, "%", "ISS na comparação com o Lucro Presumido", "teto legal — ajustar ao município"],
  "tributario.cbs_2027": [8.8, "%", "CBS estimada a partir de 2027 (substitui PIS/COFINS)", "estimativa — conferir alíquota de referência"],
  "tributario.inss_patronal": [27.8, "%", "INSS patronal + RAT + terceiros fora do Simples", "média — conferir FAP/RAT"],
  "tributario.meses_recuperacao": [60.0, "meses", "Janela de recuperação de tributos pagos a maior (CTN art. 168)", "lei"],
  // Consumo
  "energia.desconto_acl": [20.0, "%", "Desconto típico no mercado livre (grupo A)", "propostas de comercializadoras — revisar"],
  "energia.desconto_gd": [12.0, "%", "Desconto em geração distribuída compartilhada (grupo B)", "propostas de mercado — revisar"],
  "energia.tarifa_demanda": [35.0, "R$/kW", "Tarifa de demanda quando a conta não informa", "média de distribuidoras — revisar"],
  "energia.folga_demanda": [5.0, "%", "Folga sobre a maior demanda medida ao redimensionar", "regra interna"],
  "agua.pico_consumo": [50.0, "%", "Alta sobre a mediana que indica vazamento", "regra interna"],
  "telecom.custo_linha": [49.9, "R$/linha", "Plano empresarial de referência por linha", "ofertas de mercado — revisar"],
  "bancos.tarifa_alvo": [0.0, "R$/mês", "Tarifas mensais em conta PJ digital", "bancos digitais com isenção"],
  "bancos.custo_boleto": [1.5, "R$", "Custo por boleto pago (banco digital ou gateway negociado)", "referência — revisar"],
  // Fornecedores e estoque
  "fornecedores.dispersao_minima": [3.0, "%", "Diferença mínima de preço entre compras do mesmo item", "regra interna"],
  "fornecedores.benchmark_minimo": [3.0, "empresas", "Mínimo de outras empresas com o mesmo item para comparar preços (anonimato)", "regra interna — não baixar de 3"],
  "fornecedores.benchmark_janela": [180.0, "dias", "Compras consideradas na comparação entre clientes", "regra interna"],
  "fornecedores.benchmark_diferenca_minima": [5.0, "%", "Diferença mínima para a mediana das outras empresas", "regra interna"],
  "fornecedores.benchmark_diferenca_maxima": [60.0, "%", "Diferença acima disso costuma ser embalagem diferente: o item fica fora", "regra interna"],
  "estoque.custo_manutencao_am": [1.5, "% a.m.", "Custo de manter estoque parado (capital, espaço, perdas)", "referência — revisar"],
  "estoque.dias_parado": [90.0, "dias", "Sem venda há mais de N dias = estoque parado", "regra interna"],
};

function split(dotted: string): [string, string] {
  const i = dotted.indexOf(".");
  return i < 0 ? [dotted, ""] : [dotted.slice(0, i), dotted.slice(i + 1)];
}

export function ensureDefaults(s: Session): number {
  const existing = new Set(s.all(Reference).map((r) => `${r.category}.${r.key}`));
  let added = 0;
  for (const [dotted, [value, unit, description, source]] of Object.entries(DEFAULTS)) {
    if (existing.has(dotted)) continue;
    const [category, key] = split(dotted);
    s.add(create(Reference, { category, key, value, unit, description, source }));
    added += 1;
  }
  s.flush();
  return added;
}

/** Leitura rápida dos valores de referência (com o padrão como reserva). */
export class Refs {
  private readonly values = new Map<string, number>();

  /** Lê os valores do banco (sessão) ou de um dicionário "categoria.chave" -> valor (testes). */
  constructor(source: Session | Record<string, number>) {
    if (source instanceof Session) {
      for (const r of source.all(Reference)) this.values.set(`${r.category}.${r.key}`, r.value);
    } else {
      for (const [k, v] of Object.entries(source)) this.values.set(k, v);
    }
  }

  get(category: string, key: string): number {
    return this.call(`${category}.${key}`);
  }

  call(dotted: string): number {
    const v = this.values.get(dotted);
    if (v !== undefined && v !== null) return Number(v);
    const def = DEFAULTS[dotted];
    if (!def) throw new Error(`referência desconhecida: ${dotted}`);
    return def[0];
  }
}

export function setReference(s: Session, dotted: string, value: number, actor: string, source: string | null = null): Reference {
  const [category, key] = split(dotted);
  if (!key) throw new Error("use categoria.chave, ex.: taxa_alvo.debito");
  let ref = s.first(Reference, "category = ? AND key = ?", category, key);
  if (!ref) {
    const def = DEFAULTS[dotted];
    if (!def) throw new KeyError(dotted);
    const [, unit, description, defaultSource] = def;
    ref = s.add(create(Reference, { category, key, unit, description, source: defaultSource, value }));
  }
  ref.value = value;
  ref.updated_by = actor;
  if (source) ref.source = source;
  s.flush();
  return ref;
}

export class KeyError extends Error {
  constructor(readonly key: string) {
    super(key);
    this.name = "KeyError";
  }
}
