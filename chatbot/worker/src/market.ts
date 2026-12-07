/**
 * Dados públicos de mercado, sem chave nem custo: as taxas de juros que cada banco cobra das empresas, publicadas toda
 * semana pelo Banco Central (API Olinda, "Taxas de juros de operações de crédito"). Comparam o que o cliente paga de
 * antecipação de recebíveis e de juros de conta com o mercado, no relatório mensal e no /mercado da equipe.
 *
 * Por que não o Google: a API de busca do Google fechou para novos clientes e encerra em 1º/1/2027, e raspar a página
 * de resultados viola os termos de uso. A comparação automática usa só fontes oficiais e abertas: o Banco Central e as
 * tabelas públicas das maquininhas (a vitrine de ofertas). A busca aberta na web fica com a equipe (/pesquisar, pela
 * API do Brave, opcional), e o que ela encontrar só entra nas comparações depois de conferido (/oferta).
 */
import type { Services } from "./bot/context";
import { addDays, fmtDate, localDate, type DateStr, type Ts } from "./timeutil";
import { clip, normalize, pct } from "./util";

export const BCB_URL = "https://olinda.bcb.gov.br/olinda/servico/taxaJuros/versao/v2/odata";
export const BCB_SOURCE = "Banco Central do Brasil, taxas de juros de operações de crédito (dados abertos)";

/** Modalidades de crédito para empresas (segmento Pessoa Jurídica, prefixado): [código, nome]. */
export const MODALITIES = {
  antecipacao: ["303101", "antecipação de recebíveis de cartão"],
  cheque_especial: ["216101", "cheque especial"],
  conta_garantida: ["217101", "conta garantida"],
  capital_giro: ["210101", "capital de giro até 365 dias"],
} as const;
export type Modality = keyof typeof MODALITIES;

/** Uma instituição no ranking da semana: [nome, CNPJ (8 primeiros dígitos), % ao mês, % ao ano]. */
export type RateRow = [string, string, number, number];

export interface MarketData {
  /** semana das taxas (o Banco Central publica médias de 5 dias úteis, com algumas semanas de atraso) */
  inicio: DateStr;
  fim: DateStr;
  /** quando a semana foi baixada e quando a API respondeu pela última vez */
  buscado_em: Ts;
  conferido_em: Ts;
  /** ranking de cada modalidade, da menor para a maior taxa */
  taxas: Partial<Record<Modality, RateRow[]>>;
}

const STATE_KEY = "mercado_bcb";
/** Semana mais velha que isso (o Banco Central parou de publicar?) sai das comparações. */
export const MAX_AGE_DAYS = 60;
/** Sem resposta da API por esse tempo, a equipe é avisada (uma vez por semana guardada). */
const FAIL_DAYS = 14;
const MAX_ROWS = 150;
const TIMEOUT_MS = 15_000;

type Fetcher = typeof fetch;

function query(params: Record<string, string>): string {
  return Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
}

async function getJson(fetcher: Fetcher, path: string, params: Record<string, string>): Promise<unknown> {
  const res = await fetcher(`${BCB_URL}/${path}?${query({ $format: "json", ...params })}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Banco Central respondeu ${res.status}`);
  return res.json();
}

function values(json: unknown): Record<string, unknown>[] {
  const v = (json as { value?: unknown } | null)?.value;
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : [];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A semana mais recente publicada. */
export async function latestWeek(fetcher: Fetcher): Promise<{ inicio: DateStr; fim: DateStr }> {
  const row = values(await getJson(fetcher, "ConsultaDatas", { $top: "1", $orderby: "inicioPeriodo desc", $filter: "tipoModalidade eq 'D'" }))[0];
  const inicio = String(row?.inicioPeriodo ?? "");
  const fim = String(row?.fimPeriodo ?? "");
  if (!DATE.test(inicio) || !DATE.test(fim)) throw new Error("Banco Central sem semana publicada");
  return { inicio, fim };
}

/** Ranking de uma modalidade na semana, da menor para a maior taxa. */
export async function fetchRates(fetcher: Fetcher, code: string, start: DateStr): Promise<RateRow[]> {
  const rows = values(await getJson(fetcher, "ConsultaUnificada", {
    $top: String(MAX_ROWS),
    $select: "InstituicaoFinanceira,cnpj8,TaxaJurosAoMes,TaxaJurosAoAno",
    $filter: `codigoModalidade eq '${code}' and codigoSegmento eq '2' and InicioPeriodo eq '${start}'`,
  }));
  const out: RateRow[] = [];
  for (const r of rows) {
    const name = clip(String(r.InstituicaoFinanceira ?? "").trim(), 80);
    const am = Number(r.TaxaJurosAoMes);
    const aa = Number(r.TaxaJurosAoAno);
    if (!name || !Number.isFinite(am) || am < 0 || am > 100) continue;
    out.push([name, String(r.cnpj8 ?? "").replace(/\D/g, "").slice(0, 8), am, Number.isFinite(aa) ? aa : 0]);
  }
  return out.sort((a, b) => a[2] - b[2] || a[0].localeCompare(b[0]));
}

/** Dados guardados, mesmo velhos (para o /mercado). */
export function storedMarket(sv: Services): MarketData | null {
  const data = sv.state.get<MarketData>(STATE_KEY);
  return data && typeof data === "object" && data.taxas ? data : null;
}

/** Dados que valem para comparar: semana publicada há menos de MAX_AGE_DAYS. */
export function marketData(sv: Services): MarketData | null {
  const data = storedMarket(sv);
  if (!data || addDays(data.fim, MAX_AGE_DAYS) < sv.today()) return null;
  return data;
}

/**
 * Rotina diária: confere se o Banco Central publicou uma semana nova e, se sim, baixa as quatro modalidades. Falha de
 * rede não é erro da rotina (o dado da semana anterior continua valendo); a equipe só é avisada se a API ficar fora
 * por FAIL_DAYS.
 */
export async function refreshMarket(sv: Services, notify: (text: string, key: string) => void): Promise<Record<string, unknown>> {
  if (!sv.settings.market_data) return { desligado: true };
  const current = storedMarket(sv);
  try {
    const week = await latestWeek(sv.fetcher);
    if (current && current.inicio === week.inicio) {
      sv.state.set(STATE_KEY, { ...current, conferido_em: sv.now() });
      return { semana: week.inicio, nova: false };
    }
    const taxas: Partial<Record<Modality, RateRow[]>> = {};
    for (const [key, [code]] of Object.entries(MODALITIES) as [Modality, readonly [string, string]][]) {
      taxas[key] = await fetchRates(sv.fetcher, code, week.inicio);
    }
    if (!Object.values(taxas).some((rows) => rows && rows.length)) throw new Error("nenhuma taxa publicada na semana");
    sv.state.set(STATE_KEY, { inicio: week.inicio, fim: week.fim, buscado_em: sv.now(), conferido_em: sv.now(), taxas } satisfies MarketData);
    return { semana: week.inicio, nova: true, bancos: Object.fromEntries(Object.entries(taxas).map(([k, v]) => [k, v!.length])) };
  } catch (exc) {
    const why = exc instanceof Error ? exc.message : String(exc);
    console.warn("taxas do Banco Central indisponíveis:", why);
    const since = current ? localDate(current.conferido_em) : null;
    if (since === null || addDays(since, FAIL_DAYS) < sv.today()) {
      notify(
        `Não consegui baixar as taxas de juros do Banco Central (${clip(why, 120)}). ` +
          (current
            ? `As comparações usam a semana de ${weekLabel(current)} até ela passar de ${MAX_AGE_DAYS} dias.`
            : "O relatório sai sem a comparação com o mercado até a API voltar."),
        current ? current.inicio : "nunca",
      );
    }
    return { erro: clip(why, 120) };
  }
}

export function weekLabel(data: Pick<MarketData, "inicio" | "fim">): string {
  return `${fmtDate(data.inicio).slice(0, 5)} a ${fmtDate(data.fim)}`;
}

// --------------------------------------------------------------------------- estatísticas e bancos

export interface RateStats {
  n: number;
  /** menor taxa da semana */
  min: RateRow;
  /** até onde vão os 25% mais baratos */
  q1: number;
  median: number;
  max: number;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function stats(rows: RateRow[] | undefined): RateStats | null {
  if (!rows || !rows.length) return null;
  const sorted = rows.map((r) => r[2]).sort((a, b) => a - b);
  const round = (x: number) => Math.round(x * 100) / 100;
  return { n: rows.length, min: rows[0]!, q1: round(quantile(sorted, 0.25)), median: round(quantile(sorted, 0.5)), max: sorted.at(-1)! };
}

/**
 * Como cada banco dos extratos (documents/channels.ts) aparece no Banco Central: CNPJ (8 dígitos) das instituições do
 * grupo e o nome, para quando o CNPJ mudar.
 */
const BANK_IDS: Record<string, [string[], RegExp]> = {
  "Itaú": [["60701190"], /\bitau\b/],
  Bradesco: [["60746948"], /\bbradesco\b/],
  Santander: [["90400888"], /\bsantander\b/],
  "Banco do Brasil": [["00000000"], /\b(bco|banco) do brasil\b/],
  Caixa: [["00360305"], /\bcaixa economica\b/],
  Nubank: [["30680829", "18236120"], /\bnu (financeira|pagamentos)\b|\bnubank\b/],
  Inter: [["00416968"], /\b(bco|banco) inter\b/],
  "C6 Bank": [["31872495"], /\bc6\b/],
  Sicoob: [["02038232"], /\bsicoob\b/],
  Sicredi: [["01181521"], /\bsicredi\b/],
  Safra: [["58160789"], /\bsafra\b/],
  BTG: [["30306294"], /\bbtg\b/],
  Original: [["92894922"], /\b(bco|banco) original\b/],
  Cora: [["37880206"], /\bcora\b/],
  "Mercado Pago": [["37679449", "10573521"], /\bmercado (pago|credito)\b/],
  PagBank: [["08561701"], /\bpagseguro\b|\bpagbank\b/],
  Stone: [["53505601", "16501555"], /\bstone\b/],
  Banrisul: [["92702067"], /\bbanrisul\b|\b(bco|banco) do estado do rs\b/],
};

/** A taxa do banco do cliente na modalidade, se ele publicou na semana. */
export function bankRate(rows: RateRow[] | undefined, bank: string): RateRow | null {
  if (!rows) return null;
  const id = BANK_IDS[bank];
  if (id) {
    const [cnpjs, pattern] = id;
    return rows.find((r) => cnpjs.includes(r[1])) ?? rows.find((r) => pattern.test(normalize(r[0]))) ?? null;
  }
  const want = normalize(bank);
  return want.length >= 4 ? (rows.find((r) => normalize(r[0]).includes(want)) ?? null) : null;
}

/** Posição da taxa no mercado, em palavras. */
export function standing(rate: number, st: RateStats): string {
  if (rate <= st.q1) return "entre as mais baratas do mercado";
  if (rate <= st.median) return "abaixo da mediana do mercado";
  return "acima da mediana do mercado";
}

/** Resumo para a equipe (/mercado). */
export function marketSummary(sv: Services): string {
  const data = storedMarket(sv);
  if (!sv.settings.market_data) return "Dados de mercado desligados (MARKET_DATA=0).";
  if (!data) return "Ainda não baixei as taxas do Banco Central: a rotina diária tenta de novo no próximo dia útil.";
  const lines = [`📈 *Taxas de juros para empresas — Banco Central* (semana de ${weekLabel(data)}, % ao mês)`];
  if (!marketData(sv)) lines.push(`⚠️ Semana com mais de ${MAX_AGE_DAYS} dias: fora das comparações até a próxima atualização.`);
  for (const [key, [, label]] of Object.entries(MODALITIES) as [Modality, readonly [string, string]][]) {
    const st = stats(data.taxas[key]);
    if (!st) continue;
    lines.push(
      "",
      `*${label[0]!.toUpperCase()}${label.slice(1)}* (${st.n} bancos): mediana ${pct(st.median)}, ` +
        `25% mais baratos até ${pct(st.q1)}, menor ${pct(st.min[2])} (${st.min[0]}), maior ${pct(st.max)}`,
    );
  }
  lines.push("", `Fonte: ${BCB_SOURCE}.`);
  return lines.join("\n");
}
