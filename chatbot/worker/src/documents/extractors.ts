/**
 * Classificação e extração por regras (expressões regulares): custo zero, roda no próprio Worker.
 *
 * Cada extrator devolve `[dados, confiança 0..1]`. Confiança baixa manda o documento para revisão humana (e, com a IA
 * ligada, tenta a leitura por IA antes). As expressões são as da versão Python, compiladas com `pyRe` para casar do
 * mesmo jeito (acentos em \b e \w, `.` que passa pelo \r, ^ e $).
 */
import { clip, normalize, parseNumber, pyRound, sum } from "../util";
import { findall, isRealDate, lastGroup, pyRe, pyStrip, pyTitle, splitlines } from "./pyre";
import {
  ACQUIRERS, BANKS, bucketFor, channelName, classifyBankLine, detectBrand, summarizeBank, textChannel, type BankEntry,
} from "./tables";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Data = Record<string, any>;
export type Extracted = [Data, number];

export const MONEY = "(\\d{1,3}(?:\\.\\d{3})*,\\d{2}|\\d+,\\d{2})";
export const MONTHS: Record<string, number> = {
  jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12,
};

const CACHE = new Map<string, RegExp>();

/** Expressão do Python compilada uma vez (flags: i, s, m, g). */
function rx(pattern: string, flags = ""): RegExp {
  const key = `${flags}\u0000${pattern}`;
  let re = CACHE.get(key);
  if (!re) CACHE.set(key, (re = pyRe(pattern, flags)));
  return re;
}

/** re.search */
function search(pattern: string, text: string, flags = ""): RegExpExecArray | null {
  return rx(pattern, flags.replace("g", "")).exec(text);
}

/** re.finditer */
function finditer(pattern: string, text: string, flags = ""): RegExpMatchArray[] {
  return [...text.matchAll(rx(pattern, flags.includes("g") ? flags : `${flags}g`))];
}

export const KEYWORDS: Record<string, [string, number][]> = {
  pgdas: [["extrato do simples nacional", 6], ["pgdas", 4], ["rbt12", 4], ["receita bruta do pa", 4],
    ["discriminativo de receitas", 3]],
  das: [["documento de arrecadacao do simples nacional", 6], ["das ", 1], ["simples nacional", 1],
    ["composicao do documento de arrecadacao", 2]],
  darf: [["documento de arrecadacao de receitas federais", 6], ["darf", 3], ["codigo da receita", 2]],
  conta_energia: [["kwh", 4], ["energia eletrica", 3], ["bandeira tarifaria", 3], ["aneel", 2], ["distribuidora", 1],
    ["demanda contratada", 3], ["consumo ativo", 2]],
  conta_agua: [["esgoto", 3], ["m3", 2], ["m³", 2], ["saneamento", 3], ["hidrometro", 3], ["agua", 1]],
  conta_telecom: [["telefonia", 3], ["internet", 1], ["anatel", 2], ["minutos", 2], ["linhas", 1], ["fibra", 1],
    ["gb", 1], ["servicos de telecomunicacoes", 4]],
  folha: [["folha de pagamento", 5], ["proventos", 3], ["pro-labore", 2], ["pro labore", 2], ["holerite", 3],
    ["fgts", 1], ["resumo da folha", 5], ["recibo de pagamento de salario", 4]],
  extrato_bancario: [["extrato de conta", 4], ["extrato bancario", 4], ["saldo anterior", 3], ["lancamentos", 2],
    ["agencia", 1], ["conta corrente", 2]],
  extrato_maquininha: [["recebiveis", 3], ["valor bruto", 2], ["valor liquido", 2], ["bandeira", 2], ["mdr", 3],
    ["vendas", 1], ["parcelado", 1]],
  taxas_contratadas: [["taxas contratadas", 5], ["proposta comercial", 3], ["condicoes comerciais", 3],
    ["credenciamento", 3], ["taxa de antecipacao", 2]],
  estoque: [["posicao de estoque", 5], ["saldo em estoque", 4], ["inventario", 3], ["estoque", 1]],
  faturamento: [["relatorio de vendas", 4], ["faturamento", 3], ["vendas por periodo", 4]],
};
export const CAPTION_HINTS: Record<string, string> = {
  luz: "conta_energia", energia: "conta_energia", agua: "conta_agua", telefone: "conta_telecom",
  internet: "conta_telecom", celular: "conta_telecom", das: "das", darf: "darf", pgdas: "pgdas",
  simples: "pgdas", folha: "folha", holerite: "folha", maquininha: "extrato_maquininha",
  vendas: "extrato_maquininha", extrato: "extrato_bancario", banco: "extrato_bancario",
  taxas: "taxas_contratadas", estoque: "estoque", faturamento: "faturamento", nota: "nfe", xml: "nfe",
};

export function classify(text: string, filename = "", caption = "", expected: string | null = null): [string, number] {
  const t = normalize(`${filename} ${clip(text, 20000)}`);
  const scores = new Map<string, number>();
  for (const [kind, words] of Object.entries(KEYWORDS)) {
    scores.set(kind, words.reduce((acc, [word, weight]) => acc + (t.includes(word) ? weight : 0), 0));
  }
  // uma vez só: extrato bancário cita várias (PIX recebido da Stone...)
  if (detectBrand(t, ACQUIRERS)) scores.set("extrato_maquininha", scores.get("extrato_maquininha")! + 2);
  const cap = normalize(caption);
  for (const [word, kind] of Object.entries(CAPTION_HINTS)) {
    if (search(`\\b${word}\\b`, cap)) scores.set(kind, (scores.get(kind) ?? 0) + 5);
  }
  if (expected) scores.set(expected, (scores.get(expected) ?? 0) + 2);
  let best: [string, number] | null = null;
  for (const entry of scores) if (best === null || entry[1] > best[1]) best = entry;
  const [kind, score] = best!;
  if (score < 3) return ["outro", 0.0];
  return [kind, Math.min(1.0, score / 10)];
}

// ------------------------------------------------------------------ utilitários

function money(pattern: string, text: string, flags = "is"): number | null {
  const m = search(pattern, text, flags);
  return m ? parseNumber(lastGroup(m)) : null;
}

function allMoney(pattern: string, text: string): number[] {
  const out: number[] = [];
  for (const m of finditer(pattern, text, "is")) {
    const v = parseNumber(lastGroup(m));
    if (v !== null) out.push(v);
  }
  return out;
}

/** Soma o último valor monetário das linhas que contêm as palavras-chave. */
function lineSum(text: string, keywords: string, exclude: string | null = null): number {
  let total = 0.0;
  for (const line of splitlines(text)) {
    const nl = normalize(line);
    if (search(keywords, nl) && !(exclude && search(exclude, nl))) {
      const values = findall(rx(MONEY, "g"), line);
      if (values.length) total += parseNumber(values[values.length - 1]) || 0.0;
    }
  }
  return pyRound(total, 2);
}

const DEFAULT_LABELS =
  "refer[eê]ncia|compet[eê]ncia|m[eê]s/ano|per[ií]odo de apura[cç][aã]o|m[eê]s de refer[eê]ncia|conta m[eê]s|\\(pa\\)|pa:";

export function competence(text: string, labels = DEFAULT_LABELS): string | null {
  let m = search(`(?:${labels})\\D{0,30}?(\\d{2})/(\\d{4})`, text, "is");
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${m[2]}-${m[1]}`;
  m = search("\\b(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\\.?\\s*(?:/|-|de)?\\s*(\\d{4})\\b", normalize(text));
  if (m) return `${m[2]}-${String(MONTHS[m[1]!]).padStart(2, "0")}`;
  return null;
}

/** "dd/mm/aaaa" → "aaaa-mm-dd" (data impossível: null). */
function brDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const [d, m, y] = value.split("/").map(Number) as [number, number, number];
  if (!isRealDate(y, m, d)) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function detect(text: string, names: Record<string, string>): string | null {
  return detectBrand(clip(text, 5000), names);
}

/** Quantos campos foram achados (valor "verdadeiro" no sentido do Python). */
function found(data: Data, keys: string[]): number {
  return keys.filter((k) => {
    const v = data[k];
    return v !== null && v !== undefined && v !== 0 && v !== "" && v !== false;
  }).length;
}

// ------------------------------------------------------------------ tributos

export const ANEXO_PATTERNS: [string, string][] = [
  ["revenda de mercadorias", "I"],
  ["industrializad", "II"],
  ["anexo\\s+iii\\b", "III"],
  ["anexo\\s+iv\\b", "IV"],
  ["anexo\\s+v\\b", "V"],
];
const ST_LABEL = "com substituicao tributaria/tributacao monofasica/antecipacao com encerramento de tributacao";

export function extractPgdas(text: string): Extracted {
  const data: Data = { competencia: competence(text, "per[ií]odo de apura[cç][aã]o(?: \\(pa\\))?") };
  data.rpa = money(`\\(RPA\\)[^\\n]*?${MONEY}(?:\\s+${MONEY}\\s+${MONEY})?`, text);
  let m = search("\\(RPA\\)[^\\n]*", text, "i");
  if (m) {
    const values = findall(rx(MONEY, "g"), m[0]);
    data.rpa = values.length ? parseNumber(values[values.length - 1]) : data.rpa;
  }
  m = search("\\(RBT12\\)[^\\n]*", text, "i");
  if (m) {
    const values = findall(rx(MONEY, "g"), m[0]);
    data.rbt12 = values.length ? parseNumber(values[values.length - 1]) : null;
  }
  data.fs12 = money(`\\(FS12\\)\\D{0,40}?${MONEY}`, text);
  const fator = search("fator r\\D{0,20}?(\\d+,\\d+)", normalize(text));
  data.fator_r = fator ? parseNumber(fator[1]) : null;
  const anexos: Record<string, number> = {};
  let mono = 0.0;
  let st = 0.0;
  const blocks = text.split(rx("Atividade:", "i")).slice(1);
  for (const block of blocks) {
    const head = normalize(clip(block, 600));
    const revenue = money(`Receita Bruta Informada:?\\s*(?:R\\$)?\\s*${MONEY}`, block);
    if (!revenue) continue;
    let anexo: string | null = null;
    for (const [pattern, value] of ANEXO_PATTERNS) {
      if (search(pattern, head)) {
        anexo = value;
        break;
      }
    }
    if (anexo === null && head.includes("fator")) anexo = (data.fator_r || 0) >= 0.28 ? "III" : "V";
    const key = anexo || "I";
    anexos[key] = (anexos[key] ?? 0.0) + revenue;
    if (head.includes("com substituicao tributaria")) {
      // tira o rótulo genérico da atividade e olha o detalhamento por tributo
      const detail = normalize(clip(block, 2000)).split(ST_LABEL).join("");
      let pisMono = detail.includes("pis") && detail.includes("monofas");
      let icmsSt = detail.includes("icms") && (detail.includes("substituicao") || detail.includes("antecipacao"));
      if (!(pisMono || icmsSt)) pisMono = icmsSt = true; // sem detalhe: considera segregado nos dois (conservador)
      mono += pisMono ? revenue : 0.0;
      st += icmsSt ? revenue : 0.0;
    }
  }
  data.anexos = anexos;
  data.monofasica = pyRound(mono, 2);
  data.st = pyRound(st, 2);
  data.valor_das = money(`(?:Total do D[ée]bito (?:Declarado|Exig[íi]vel)|Valor Total do D[ée]bito)[^\\n]*?${MONEY}`, text);
  if (!data.rpa && Object.keys(anexos).length) data.rpa = pyRound(sum(Object.values(anexos)), 2);
  return [data, found(data, ["competencia", "rpa", "rbt12"]) / 3];
}

const PAID_WORDS = ["comprovante de pagamento", "comprovante de arrecadacao", "autenticacao", "pagamento efetuado", "pago em",
  "data do pagamento", "transacao efetuada"];

function taxGuideCommon(text: string): Data {
  const nt = normalize(text);
  const data: Data = { pago: PAID_WORDS.some((w) => nt.includes(w)) };
  let m = search("(?:data (?:do )?pagamento|pago em|data da transacao|data de pagamento)\\D{0,20}?(\\d{2}/\\d{2}/\\d{4})", nt);
  data.data_pagamento = m ? brDate(m[1]) : null;
  m = search("(?:data de vencimento|vencimento|pagar este documento ate)\\D{0,60}?(\\d{2}/\\d{2}/\\d{4})", nt, "s");
  data.vencimento = m ? brDate(m[1]) : null;
  const totals = search(`Totais\\s+${MONEY}\\s+${MONEY}\\s+${MONEY}\\s+${MONEY}`, text, "i");
  if (totals) {
    data.principal = parseNumber(totals[1]);
    data.multa = parseNumber(totals[2]);
    data.juros = parseNumber(totals[3]);
    data.valor = parseNumber(totals[4]);
  }
  return data;
}

function paymentCompetence(data: Data, text: string): string | null {
  const comp = competence(text, "per[ií]odo de apura[cç][aã]o|compet[eê]ncia|\\(pa\\)");
  if (comp) return comp;
  if (data.data_pagamento) {
    // guia paga no mês M costuma ser da competência M-1
    let y = Number(data.data_pagamento.slice(0, 4));
    let m = Number(data.data_pagamento.slice(5, 7));
    [y, m] = m === 1 ? [y - 1, 12] : [y, m - 1];
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
  }
  return null;
}

export function extractDas(text: string): Extracted {
  const data = taxGuideCommon(text);
  data.competencia = paymentCompetence(data, text);
  if (!("valor" in data)) data.valor = null;
  if (!data.valor) data.valor = money(`(?:Valor Total do Documento|Valor (?:pago|total|do documento))\\D{0,120}?${MONEY}`, text);
  const m = search("N[úu]mero do Documento\\D{0,80}?([\\d.\\-]{10,})", text, "is");
  data.numero = m ? m[1] : null;
  data.codigo = "DAS";
  return [data, found(data, ["competencia", "valor"]) / 2];
}

export function extractDarf(text: string): Extracted {
  const data = taxGuideCommon(text);
  let m = search("PER[IÍ]ODO DE APURA[CÇ][AÃ]O\\D{0,40}?(\\d{2})/(\\d{2})/(\\d{4})", text, "is");
  data.competencia = m ? `${m[3]}-${m[2]}` : paymentCompetence(data, text);
  m = search("C[OÓ]DIGO DA RECEITA\\D{0,40}?(\\d{4})", text, "is");
  data.codigo = m ? m[1] : null;
  if (!data.valor) {
    data.principal = money(`VALOR DO PRINCIPAL\\D{0,40}?${MONEY}`, text);
    data.multa = money(`VALOR DA MULTA\\D{0,40}?${MONEY}`, text) || 0.0;
    data.juros = money(`VALOR DOS JUROS\\D{0,60}?${MONEY}`, text) || 0.0;
    data.valor = money(`VALOR TOTAL\\D{0,40}?${MONEY}`, text) || data.principal;
  }
  return [data, found(data, ["competencia", "valor", "codigo"]) / 3];
}

// ------------------------------------------------------------------ contas de consumo

const titled = (keys: string[]): Record<string, string> => Object.fromEntries(keys.map((k) => [k, pyTitle(k)]));
export const DISTRIBUTORS = titled(["enel", "cpfl", "cemig", "light", "copel", "celesc", "coelba", "neoenergia", "equatorial",
  "energisa", "rge", "edp", "celpe", "cosern", "elektro", "ceee", "amazonas energia", "sulgipe", "eletrobras"]);
export const WATER = titled(["sabesp", "copasa", "cedae", "sanepar", "embasa", "compesa", "caesb", "corsan", "casan", "cagece",
  "saneago", "aegea", "iguá", "brk", "aguas do rio"]);
export const TELECOM: Record<string, string> = {
  vivo: "Vivo", claro: "Claro", " tim ": "TIM", " oi ": "Oi", algar: "Algar", "nio ": "Nio", embratel: "Embratel",
  sky: "Sky", desktop: "Desktop", brisanet: "Brisanet",
};
export const TOTAL_RE =
  `(?:total a pagar|valor a pagar|valor total a pagar|total da fatura|valor do documento|total geral)\\D{0,60}?${MONEY}`;
export const FEES_RE = "\\bmulta\\b|\\bjuros\\b|\\bmora\\b|atualizacao monetaria";
export const FEES_EXCLUDE = "%|apos o vencimento|em caso de atraso|sera cobrad";
const NUM = "(\\d[\\d.]*(?:,\\d+)?)";

export function extractEnergy(text: string): Extracted {
  const nt = normalize(text);
  const data: Data = { competencia: competence(text), distribuidora: detect(text, DISTRIBUTORS), total: money(TOTAL_RE, text) };
  let m = search(`consumo[^\\n]{0,80}?${NUM}\\s*kwh`, nt) || search(`${NUM}\\s*kwh`, nt);
  data.consumo_kwh = m ? parseNumber(m[1]) : null;
  m = search(`demanda contratada[^\\n]{0,60}?${NUM}`, nt);
  data.demanda_contratada_kw = m ? parseNumber(m[1]) : null;
  m = search(`demanda (?:medida|registrada|lida|maxima)[^\\n]{0,60}?${NUM}`, nt);
  data.demanda_medida_kw = m ? parseNumber(m[1]) : null;
  data.ultrapassagem_rs = lineSum(text, "ultrapassagem");
  data.reativo_rs = lineSum(text, "reativ|ufer|dmcr");
  data.multa_juros_rs = lineSum(text, FEES_RE, FEES_EXCLUDE);
  if (search("\\bsubgrupo\\s*a\\d|\\bgrupo\\s*a\\b|\\ba4\\b|\\ba3a\\b|\\ba3\\b|\\ba2\\b|\\bths\\b|horosazonal", nt)) data.grupo = "A";
  else if (search("\\bgrupo\\s*b\\b|\\bb[1-4]\\b|\\bconvencional\\b|baixa tensao", nt)) data.grupo = "B";
  else data.grupo = null;
  return [data, found(data, ["competencia", "total", "consumo_kwh"]) / 3];
}

export function extractWater(text: string): Extracted {
  const nt = normalize(text);
  const data: Data = { competencia: competence(text), empresa: detect(text, WATER), total: money(TOTAL_RE, text) };
  const m = search(`consumo[^\\n]{0,60}?${NUM}\\s*m[3³]`, nt) || search(`${NUM}\\s*m[3³]`, nt);
  data.consumo_m3 = m ? parseNumber(m[1]) : null;
  data.multa_juros_rs = lineSum(text, FEES_RE, FEES_EXCLUDE);
  return [data, found(data, ["competencia", "total", "consumo_m3"]) / 3];
}

export function extractTelecom(text: string): Extracted {
  const nt = normalize(text);
  const data: Data = { competencia: competence(text), operadora: detect(` ${text} `, TELECOM), total: money(TOTAL_RE, text) };
  const m = search("(\\d{1,4})\\s+linhas", nt);
  const numbers = new Set(finditer("\\(?\\b\\d{2}\\)?\\s?9\\d{4}-?\\d{4}\\b", text).map((x) => x[0]));
  data.linhas = m ? Number(m[1]) : numbers.size || null;
  data.multa_juros_rs = lineSum(text, FEES_RE, FEES_EXCLUDE);
  return [data, found(data, ["competencia", "total", "linhas"]) / 3];
}

// ------------------------------------------------------------------ folha, bancos, maquininha

const pyMax = (values: number[]): number => values.reduce((a, b) => (b > a ? b : a));

export function extractPayroll(text: string): Extracted {
  const nt = normalize(text);
  const data: Data = { competencia: competence(text) };
  const proventos = allMoney(`total (?:de |dos )?(?:proventos|vencimentos|bruto)\\D{0,40}?${MONEY}`, nt);
  data.proventos = proventos.length ? pyMax(proventos) : null;
  const labore = allMoney(`pro.?labore\\D{0,40}?${MONEY}`, nt);
  data.pro_labore = labore.length ? pyMax(labore) : null;
  const fgts = allMoney(`(?:total|valor|base)?\\s*(?:do |de )?fgts\\D{0,30}?${MONEY}`, nt);
  data.fgts = fgts.length ? pyMax(fgts) : 0.0;
  const m = search("(?:total de |qtd\\.? (?:de )?|numero de )(?:funcionarios|empregados|colaboradores)\\D{0,10}?(\\d{1,4})", nt);
  data.funcionarios = m ? Number(m[1]) : null;
  const base = data.proventos || data.pro_labore;
  data.total = base ? pyRound((base || 0.0) + (data.fgts || 0.0), 2) : null;
  return [data, found(data, ["competencia", "total"]) / 2];
}

const DATE_IN_TEXT = "\\b\\d{2}/(\\d{2})/(\\d{4})\\b";

function monthsIn(text: string): number {
  return new Set(finditer(DATE_IN_TEXT, text).map((m) => `${m[2]}-${m[1]}`)).size;
}

export function extractBankText(text: string): Extracted {
  const entries: BankEntry[] = [];
  for (const line of splitlines(text)) {
    const values = findall(rx(MONEY, "g"), line);
    if (!values.length) continue;
    if (classifyBankLine(line)) {
      const d = search("\\b(\\d{2})/(\\d{2})/(\\d{2,4})\\b", line);
      let when: string | null = null;
      if (d) {
        const year = Number(d[3]) + (d[3]!.length === 2 ? 2000 : 0);
        if (isRealDate(year, Number(d[2]), Number(d[1]))) {
          when = `${String(year).padStart(4, "0")}-${d[2]}-${d[1]}`;
        }
      }
      entries.push([when, pyStrip(line), -(parseNumber(values[0]) || 0.0)]);
    }
  }
  const data: Data = summarizeBank(entries, text) ?? {
    banco: detect(text, BANKS) || "Banco", tarifas: 0.0, juros: 0.0, itens: {}, lancamentos: 0,
  };
  data.months = monthsIn(text) || 1;
  return [data, entries.length ? 0.7 : 0.4];
}

/**
 * Resumo de vendas em PDF ou foto. O canal é o do documento inteiro: com maquininha e venda online misturadas
 * (`misto`), não dá para separar, e a comparação com maquininhas fica de fora.
 */
export function extractAcquirerText(text: string): Extracted {
  const mods: Record<string, { bruto: number; taxa: number; qtd: number }> = {};
  for (const line of splitlines(text)) {
    const values = findall(rx(MONEY, "g"), line).map((x) => parseNumber(x)).filter((v): v is number => !!v);
    const bucket = bucketFor(line, null);
    if (bucket && values.length >= 2) {
      const gross = pyMax(values);
      const fee = values.reduce((a, b) => (b < a ? b : a));
      if (fee / gross > 0 && fee / gross < 0.15) {
        const slot = (mods[bucket] ??= { bruto: 0.0, taxa: 0.0, qtd: 0 });
        slot.bruto += gross;
        slot.taxa += fee;
        slot.qtd += bucket === "boleto" ? 0 : 1; // a linha do resumo não diz quantos boletos
      }
    }
  }
  const months = monthsIn(text) || 1;
  const brand = detect(text, ACQUIRERS);
  const channel = textChannel(clip(text, 20000), brand);
  const data: Data = {
    adquirente: channelName(brand, channel),
    canal: channel === "online" ? "online" : "presencial",
    months,
    modalidades: mods,
    antecipacao: lineSum(text, "antecipa"),
    aluguel: lineSum(text, "aluguel"),
  };
  if (channel === "misto") data.misto = true;
  return [data, Object.keys(mods).length ? 0.5 : 0.0];
}

export const RATE_BUCKETS: [string, string][] = [
  ["debito", "debito"], ["credito a vista|a vista|credito 1x|1x", "credito_vista"],
  ["2\\s*(?:x|a)\\s*6|2x a 6x|parcelado.*(?:2|6)x", "credito_2a6"], ["7\\s*(?:x|a)\\s*12|7x a 12x", "credito_7a12"],
  ["\\bpix\\b", "pix"], ["voucher|vale", "voucher"],
];

export function extractContractedRates(text: string): Extracted {
  const rates: Record<string, number | null> = {};
  let antecip: number | null = null;
  for (const line of splitlines(text)) {
    const nl = normalize(line);
    const pcts = findall(rx("(\\d{1,2}[,.]\\d{1,2})\\s*%", "g"), line);
    if (!pcts.length) continue;
    const value = parseNumber(pcts[0]);
    if (nl.includes("antecip")) {
      antecip = value;
      continue;
    }
    for (const [pattern, bucket] of RATE_BUCKETS) {
      if (search(pattern, nl) && !(bucket in rates)) {
        rates[bucket] = value;
        break;
      }
    }
  }
  const data: Data = { adquirente: detect(text, ACQUIRERS) || "Maquininha", taxas: rates, antecipacao_am: antecip };
  return [data, Math.min(1.0, Object.keys(rates).length / 3)];
}

export const TEXT_EXTRACTORS: Record<string, (text: string) => Extracted> = {
  pgdas: extractPgdas, das: extractDas, darf: extractDarf, conta_energia: extractEnergy, conta_agua: extractWater,
  conta_telecom: extractTelecom, folha: extractPayroll, extrato_bancario: extractBankText,
  extrato_maquininha: extractAcquirerText, taxas_contratadas: extractContractedRates,
};
