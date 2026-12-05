/**
 * IA para o que as regras locais não leram bem (foto sem OCR, documento fora do padrão).
 *
 * Padrão: Gemma 4 26B no Workers AI (`@cf/google/gemma-4-26b-a4b-it`): disponível no plano gratuito, lê fotos,
 * devolve JSON no formato pedido e custa US$ 0,10 / 0,30 por milhão de tokens (entrada / saída), dentro da cota
 * gratuita diária de 10 mil neurons (≈ 1 milhão de tokens de entrada por dia).
 *
 * `LLM_MODEL` troca o modelo (ex.: `@cf/moonshotai/kimi-k2.6` ou `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, que
 * exigem o plano pago dos Workers); se ele recusar (plano, capacidade, modelo retirado), a leitura volta sozinha para
 * `LLM_FALLBACK_MODEL`. Um provedor externo compatível com a API da OpenAI (ex.: Kimi direto na Moonshot) entra com
 * `LLM_PROVIDER_URL`, `LLM_PROVIDER_MODEL` e o segredo `LLM_PROVIDER_KEY`, e tem prioridade.
 *
 * Todo uso fica em `llm_usage` com o custo estimado; há teto por dia e por cliente/mês. Falha da IA nunca derruba o
 * atendimento: o documento vai para a revisão humana.
 */
import type { Settings } from "../config";
import { create, type Session } from "../db/orm";
import { LLMUsage } from "../models";
import { localToUtc, today, utcnow, type Ts } from "../timeutil";
import { bytesToBase64, clip, pyRound } from "../util";
import { pyStrip } from "./pyre";
import { ACQUIRERS, channelName, detectBrand, ONLINE_ONLY } from "./tables";

/** O que o Worker usa do binding do Workers AI (`env.AI`); nos testes, um substituto. */
export interface AiBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** US$ por milhão de tokens: [entrada, entrada em cache, saída]. */
export const PRICES: Record<string, [number, number, number]> = {
  "@cf/google/gemma-4-26b-a4b-it": [0.1, 0.1, 0.3],
  "@cf/moonshotai/kimi-k2.6": [0.95, 0.16, 4.0],
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": [0.3, 0.006, 1.2],
  "@cf/zai-org/glm-4.7-flash": [0.06, 0.06, 0.4],
  "@cf/zai-org/glm-5.3-flash": [0.15, 0.03, 0.5],
  "@cf/nvidia/nemotron-3-120b-a12b": [0.5, 0.5, 1.5],
};
/** Modelo que não está na tabela: preço alto de propósito, para o teto de gasto não ser furado. */
const UNKNOWN_PRICE: [number, number, number] = [1.0, 0.2, 4.0];
/** Modelos com raciocínio regulável: para extrair dados, esforço baixo basta (e custa menos). */
const REASONING_EFFORT = [/kimi/i, /deepseek/i, /glm-5/i, /nemotron/i, /qwen3/i];

export const MAX_TEXT_CHARS = 14_000;
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
}

export type Part = { type: "text"; text: string } | { type: "image"; mime: string; data: Uint8Array };

export interface StructuredRequest {
  purpose: string;
  system: string;
  parts: Part[];
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens: number;
}

interface Candidate {
  label: string;
  call: (req: StructuredRequest) => Promise<unknown>;
  prices: [number, number, number];
}

// ------------------------------------------------------------------ esquema da leitura de documentos

export const DOC_KINDS = ["pgdas", "das", "darf", "conta_energia", "conta_agua", "conta_telecom", "folha", "extrato_bancario",
  "extrato_maquininha", "taxas_contratadas", "faturamento", "outro"] as const;
export const RATE_KINDS = ["debito", "credito_vista", "credito_2a6", "credito_7a12", "pix", "voucher"] as const;
const SALE_KINDS = [...RATE_KINDS, "boleto"] as const;

const nullable = (type: string, description?: string): Record<string, unknown> => ({
  type: [type, "null"],
  ...(description ? { description } : {}),
});

function object(properties: Record<string, Record<string, unknown>>): Record<string, unknown> {
  return { type: "object", additionalProperties: false, properties, required: Object.keys(properties) };
}

export const LEITURA_SCHEMA = object({
  tipo: { type: "string", enum: [...DOC_KINDS] },
  competencia: nullable("string", "mês de referência no formato AAAA-MM"),
  valor_total: nullable("number", "valor total do documento/conta/guia em R$"),
  pago: { type: "boolean" },
  multa_e_juros: nullable("number"),
  codigo_receita: nullable("string"),
  receita_do_mes: nullable("number", "PGDAS-D: receita bruta do período (RPA)"),
  receita_12_meses: nullable("number", "PGDAS-D: RBT12"),
  folha_12_meses: nullable("number", "PGDAS-D: FS12"),
  anexo_simples: nullable("string", "I, II, III, IV ou V"),
  consumo: nullable("number", "kWh (energia) ou m³ (água)"),
  demanda_contratada_kw: nullable("number"),
  demanda_medida_kw: nullable("number"),
  energia_reativa_rs: nullable("number"),
  linhas_telefonicas: nullable("integer"),
  total_folha: nullable("number"),
  pro_labore: nullable("number"),
  tarifas_bancarias: nullable("number"),
  juros_bancarios: nullable("number"),
  empresa_emissora: nullable("string", "banco, adquirente, distribuidora ou operadora"),
  vendas_por_modalidade: {
    type: "array",
    items: object({
      modalidade: { type: "string", enum: [...SALE_KINDS] },
      valor_bruto: { type: "number" },
      taxa_cobrada: { type: "number", description: "valor em R$ descontado pela adquirente" },
      canal: {
        type: "string", enum: ["presencial", "online"],
        description: "presencial: maquininha/POS; online: link de pagamento, loja virtual, checkout, boleto",
      },
      quantidade: nullable("integer", "número de vendas ou de boletos pagos, se o documento informar"),
    }),
  },
  taxas_contratadas: {
    type: "array",
    items: object({ modalidade: { type: "string", enum: [...RATE_KINDS] }, taxa_percentual: { type: "number" } }),
  },
  confianca: { type: "number", description: "0 a 1: certeza da leitura" },
});

export const SYSTEM =
  "Você lê documentos financeiros e fiscais de pequenas empresas brasileiras (PGDAS-D, DAS, DARF, contas de luz, " +
  "água e telefone, folha de pagamento, extratos bancários e de maquininha). Extraia só o que está escrito no " +
  "documento; deixe nulo o que não aparecer. Valores em reais como número (1.234,56 -> 1234.56).";

export interface Modalidade {
  modalidade: (typeof SALE_KINDS)[number];
  valor_bruto: number;
  taxa_cobrada: number;
  canal: "presencial" | "online";
  quantidade: number | null;
}

export interface Leitura {
  tipo: (typeof DOC_KINDS)[number];
  competencia: string | null;
  valor_total: number | null;
  pago: boolean;
  multa_e_juros: number | null;
  codigo_receita: string | null;
  receita_do_mes: number | null;
  receita_12_meses: number | null;
  folha_12_meses: number | null;
  anexo_simples: string | null;
  consumo: number | null;
  demanda_contratada_kw: number | null;
  demanda_medida_kw: number | null;
  energia_reativa_rs: number | null;
  linhas_telefonicas: number | null;
  total_folha: number | null;
  pro_labore: number | null;
  tarifas_bancarias: number | null;
  juros_bancarios: number | null;
  empresa_emissora: string | null;
  vendas_por_modalidade: Modalidade[];
  taxas_contratadas: { modalidade: (typeof RATE_KINDS)[number]; taxa_percentual: number }[];
  confianca: number;
}

/** Número vindo da IA: aceita "1.234,56" e "1234.56"; null se não der. */
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const t = v.trim().replace(/^R\$\s*/i, "");
  const n = /,\d{1,2}$/.test(t) ? Number(t.replace(/\./g, "").replace(",", ".")) : Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function int(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.round(n);
}

function str(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function oneOf<T extends string>(v: unknown, options: readonly T[]): T | null {
  return typeof v === "string" && (options as readonly string[]).includes(v) ? (v as T) : null;
}

/** Valida e normaliza a resposta da IA (como o modelo pydantic da versão Python); null se não é uma leitura. */
export function parseLeitura(raw: unknown): Leitura | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const tipo = oneOf(o.tipo, DOC_KINDS);
  const confianca = num(o.confianca);
  if (tipo === null || confianca === null) return null;
  const comp = str(o.competencia);
  const vendas: Modalidade[] = [];
  for (const item of Array.isArray(o.vendas_por_modalidade) ? o.vendas_por_modalidade : []) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const modalidade = oneOf(it.modalidade, SALE_KINDS);
    const bruto = num(it.valor_bruto);
    const taxa = num(it.taxa_cobrada);
    if (modalidade === null || bruto === null || taxa === null) continue;
    vendas.push({
      modalidade, valor_bruto: bruto, taxa_cobrada: taxa, canal: oneOf(it.canal, ["presencial", "online"] as const) ?? "presencial",
      quantidade: int(it.quantidade),
    });
  }
  const taxas: Leitura["taxas_contratadas"] = [];
  for (const item of Array.isArray(o.taxas_contratadas) ? o.taxas_contratadas : []) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const modalidade = oneOf(it.modalidade, RATE_KINDS);
    const pct = num(it.taxa_percentual);
    if (modalidade !== null && pct !== null) taxas.push({ modalidade, taxa_percentual: pct });
  }
  return {
    tipo,
    // AAAA-MM; "03/2026" também é aceito
    competencia: comp && /^\d{4}-\d{2}$/.test(comp) ? comp : comp && /^(\d{2})\/(\d{4})$/.test(comp) ? `${comp.slice(3)}-${comp.slice(0, 2)}` : null,
    valor_total: num(o.valor_total),
    pago: o.pago === true,
    multa_e_juros: num(o.multa_e_juros),
    codigo_receita: str(o.codigo_receita),
    receita_do_mes: num(o.receita_do_mes),
    receita_12_meses: num(o.receita_12_meses),
    folha_12_meses: num(o.folha_12_meses),
    anexo_simples: str(o.anexo_simples),
    consumo: num(o.consumo),
    demanda_contratada_kw: num(o.demanda_contratada_kw),
    demanda_medida_kw: num(o.demanda_medida_kw),
    energia_reativa_rs: num(o.energia_reativa_rs),
    linhas_telefonicas: int(o.linhas_telefonicas),
    total_folha: num(o.total_folha),
    pro_labore: num(o.pro_labore),
    tarifas_bancarias: num(o.tarifas_bancarias),
    juros_bancarios: num(o.juros_bancarios),
    empresa_emissora: str(o.empresa_emissora),
    vendas_por_modalidade: vendas,
    taxas_contratadas: taxas,
    confianca,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Data = Record<string, any>;

/** Leitura da IA no mesmo formato que os extratores por regras devolvem. */
export function toExtracted(r: Leitura): Data {
  const k = r.tipo;
  const base: Data = { competencia: r.competencia };
  if (k === "pgdas") {
    const anexo = (r.anexo_simples || "I").toUpperCase();
    return {
      ...base, rpa: r.receita_do_mes, rbt12: r.receita_12_meses, fs12: r.folha_12_meses, anexos: { [anexo]: r.receita_do_mes || 0.0 },
      valor_das: r.valor_total, monofasica: 0.0, st: 0.0,
    };
  }
  if (k === "das" || k === "darf") {
    return {
      ...base, valor: r.valor_total, pago: r.pago, multa: r.multa_e_juros || 0.0, juros: 0.0,
      codigo: r.codigo_receita || (k === "das" ? "DAS" : null),
    };
  }
  if (k === "conta_energia") {
    return {
      ...base, total: r.valor_total, consumo_kwh: r.consumo, demanda_contratada_kw: r.demanda_contratada_kw,
      demanda_medida_kw: r.demanda_medida_kw, reativo_rs: r.energia_reativa_rs || 0.0, multa_juros_rs: r.multa_e_juros || 0.0,
      distribuidora: r.empresa_emissora, grupo: r.demanda_contratada_kw ? "A" : "B",
    };
  }
  if (k === "conta_agua") return { ...base, total: r.valor_total, consumo_m3: r.consumo, multa_juros_rs: r.multa_e_juros || 0.0 };
  if (k === "conta_telecom") {
    return { ...base, total: r.valor_total, linhas: r.linhas_telefonicas, operadora: r.empresa_emissora, multa_juros_rs: r.multa_e_juros || 0.0 };
  }
  if (k === "folha") return { ...base, total: r.total_folha, pro_labore: r.pro_labore };
  if (k === "extrato_bancario") {
    return { banco: r.empresa_emissora || "Banco", months: 1, tarifas: r.tarifas_bancarias || 0.0, juros: r.juros_bancarios || 0.0, itens: {} };
  }
  if (k === "extrato_maquininha") {
    const brand = detectBrand(r.empresa_emissora || "", ACQUIRERS) || r.empresa_emissora;
    const parts: Record<string, Data> = {};
    for (const m of r.vendas_por_modalidade) {
      const channel = m.modalidade === "boleto" || (brand && ONLINE_ONLY.has(brand)) ? "online" : m.canal;
      const part = (parts[channel] ??= {
        adquirente: channelName(brand, channel), canal: channel, months: 1, modalidades: {}, antecipacao: 0.0, aluguel: 0.0,
      });
      const slot = (part.modalidades[m.modalidade] ??= { bruto: 0.0, taxa: 0.0, qtd: 0 });
      slot.bruto += m.valor_bruto;
      slot.taxa += m.taxa_cobrada;
      slot.qtd += m.quantidade || 0;
    }
    const main = parts.presencial ?? parts.online ?? {
      adquirente: channelName(brand, "presencial"), canal: "presencial", months: 1, modalidades: {}, antecipacao: 0.0, aluguel: 0.0,
    };
    if (parts.presencial && parts.online) main.online = parts.online;
    return main;
  }
  if (k === "taxas_contratadas") {
    return {
      adquirente: r.empresa_emissora || "Maquininha",
      taxas: Object.fromEntries(r.taxas_contratadas.map((t) => [t.modalidade, t.taxa_percentual])),
    };
  }
  if (k === "faturamento") return { ...base, receita: r.receita_do_mes || r.valor_total };
  return base;
}

// ------------------------------------------------------------------ chamadas

/** Texto da resposta (formato da OpenAI ou o antigo `{response}` do Workers AI). */
export function contentOf(res: unknown): string | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = res as any;
  if (!r || typeof r !== "object") return null;
  if (typeof r.response === "string") return r.response;
  if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
  const msg = r.choices?.[0]?.message;
  if (!msg || msg.refusal) return null;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) return msg.content.map((p: { text?: string }) => p.text ?? "").join("");
  return null;
}

export function usageOf(res: unknown): Usage {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const u = (res as any)?.usage ?? {};
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  return {
    input_tokens: n(u.prompt_tokens ?? u.input_tokens),
    output_tokens: n(u.completion_tokens ?? u.output_tokens),
    cache_read_tokens: n(u.prompt_tokens_details?.cached_tokens),
  };
}

/** O JSON da resposta, mesmo cercado por ```json ou por texto antes e depois. */
export function parseJson(text: string | null): unknown {
  if (!text) return null;
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a < 0 || b <= a) return null;
    try {
      return JSON.parse(t.slice(a, b + 1));
    } catch {
      return null;
    }
  }
}

function messages(req: StructuredRequest, schemaInPrompt: boolean): unknown[] {
  const content = req.parts.map((p) =>
    p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: `data:${p.mime};base64,${bytesToBase64(p.data)}` } },
  );
  const system = schemaInPrompt
    ? `${req.system}\n\nResponda só com um objeto JSON neste esquema:\n${JSON.stringify(req.schema)}`
    : req.system;
  return [
    { role: "system", content: system },
    { role: "user", content: content.length === 1 && content[0]!.type === "text" ? (content[0] as { text: string }).text : content },
  ];
}

export class LLMReader {
  constructor(
    private readonly settings: Settings,
    private readonly ai: AiBinding | null,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private get providerConfigured(): boolean {
    const s = this.settings;
    return Boolean(s.llm_provider_url && s.llm_provider_model && s.llm_provider_key);
  }

  get available(): boolean {
    return this.settings.llm_enabled && (this.ai !== null || this.providerConfigured);
  }

  /** Nomes dos modelos na ordem em que são tentados (para o /custos). */
  get models(): string[] {
    return this.candidates().map((c) => c.label);
  }

  /** Modelos na ordem de tentativa: provedor externo, LLM_MODEL e o modelo de reserva. */
  private candidates(): Candidate[] {
    const s = this.settings;
    const out: Candidate[] = [];
    if (this.providerConfigured) {
      const [pin, pout] = s.llm_provider_prices;
      out.push({ label: s.llm_provider_model, prices: [pin, pin, pout], call: (req) => this.callProvider(req) });
    }
    if (this.ai) {
      for (const model of [s.llm_model, s.llm_fallback_model]) {
        if (!model || out.some((c) => c.label === model)) continue;
        out.push({ label: model, prices: PRICES[model] ?? UNKNOWN_PRICE, call: (req) => this.callWorkersAi(model, req) });
      }
    }
    return out;
  }

  private callWorkersAi(model: string, req: StructuredRequest): Promise<unknown> {
    const input: Record<string, unknown> = {
      messages: messages(req, false),
      max_tokens: req.maxTokens,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: { name: req.schemaName, schema: req.schema, strict: true } },
    };
    if (/gemma-4/i.test(model)) input.chat_template_kwargs = { enable_thinking: false };
    else if (REASONING_EFFORT.some((re) => re.test(model))) input.reasoning_effort = "low";
    return this.ai!.run(model, input);
  }

  private async callProvider(req: StructuredRequest): Promise<unknown> {
    const s = this.settings;
    const res = await this.fetcher(`${s.llm_provider_url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${s.llm_provider_key}` },
      body: JSON.stringify({
        model: s.llm_provider_model,
        messages: messages(req, true),
        max_tokens: req.maxTokens,
        temperature: 0,
        response_format: { type: "json_object" },
      }),
    });
    if (!res.ok) throw new Error(`provedor de IA respondeu ${res.status}: ${clip(await res.text(), 200)}`);
    return res.json();
  }

  /** Gasto (US$) desde um instante, no total ou de um cliente. */
  spent(session: Session, clientId: number | null = null, since: Ts | null = null): number {
    const where: string[] = [];
    const params: (number | null)[] = [];
    if (clientId !== null) where.push("client_id = ?"), params.push(clientId);
    if (since !== null) where.push("created_at >= ?"), params.push(since);
    const q = `SELECT COALESCE(SUM(cost_usd), 0) FROM llm_usage${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
    return Number(session.scalar(q, ...params) ?? 0);
  }

  /** Dentro do teto do dia (todos os clientes) e do mês do cliente, no horário de Brasília. */
  withinBudget(session: Session, clientId: number | null): boolean {
    const day = today();
    if (this.spent(session, null, localToUtc(day)) >= this.settings.llm_budget_day_usd) return false;
    return clientId === null || this.spent(session, clientId, localToUtc(`${day.slice(0, 8)}01`)) < this.settings.llm_budget_client_month_usd;
  }

  private record(session: Session, clientId: number | null, purpose: string, model: string, prices: [number, number, number], u: Usage): void {
    const [pin, pcache, pout] = prices;
    const fresh = Math.max(0, u.input_tokens - u.cache_read_tokens);
    const cost = (fresh * pin + u.cache_read_tokens * pcache + u.output_tokens * pout) / 1_000_000;
    session.add(create(LLMUsage, {
      client_id: clientId, purpose, model, input_tokens: u.input_tokens, output_tokens: u.output_tokens,
      cache_read_tokens: u.cache_read_tokens, cache_write_tokens: 0, cost_usd: pyRound(cost, 6), created_at: utcnow(),
    }));
  }

  /**
   * Pede um JSON no esquema dado, tentando os modelos em ordem. Cada tentativa que chegou a responder entra no
   * custo. Devolve o objeto (ainda sem validar) e o modelo que respondeu, ou null.
   */
  async structured(session: Session, clientId: number | null, req: StructuredRequest): Promise<{ json: unknown; model: string } | null> {
    for (const c of this.candidates()) {
      let res: unknown;
      try {
        res = await c.call(req);
      } catch (err) {
        console.warn(`IA (${c.label}) falhou:`, err instanceof Error ? clip(err.message, 300) : err);
        continue;
      }
      this.record(session, clientId, req.purpose, c.label, c.prices, usageOf(res));
      const json = parseJson(contentOf(res));
      if (json !== null) return { json, model: c.label };
      console.warn(`IA (${c.label}) não devolveu JSON`);
    }
    return null;
  }

  /** [tipo, dados no formato dos extratores, confiança] ou null (sem IA, sem orçamento, sem leitura). */
  async readDocument(
    session: Session,
    clientId: number | null,
    text: string,
    image: Uint8Array | null = null,
    imageMime: string | null = null,
  ): Promise<[string, Data, number] | null> {
    if (!this.available || !this.withinBudget(session, clientId)) return null;
    const parts: Part[] = [];
    if (image !== null && imageMime !== null && IMAGE_MIMES.has(imageMime)) parts.push({ type: "image", mime: imageMime, data: image });
    if (pyStrip(text)) parts.push({ type: "text", text: `<documento>\n${clip(text, MAX_TEXT_CHARS)}\n</documento>` });
    if (!parts.length) return null;
    parts.push({ type: "text", text: "Classifique e extraia os campos deste documento." });
    const out = await this.structured(session, clientId, {
      purpose: "documento", system: SYSTEM, parts, schemaName: "leitura_documento", schema: LEITURA_SCHEMA, maxTokens: 2000,
    });
    const parsed = out ? parseLeitura(out.json) : null;
    if (!parsed) return null;
    return [parsed.tipo, toExtracted(parsed), Math.max(0.0, Math.min(1.0, parsed.confianca))];
  }
}
