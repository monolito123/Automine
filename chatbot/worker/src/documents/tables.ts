/**
 * Planilhas (CSV/XLSX) e OFX: extratos de maquininha e de gateway, extratos bancários, estoque e vendas.
 *
 * Cada adquirente exporta num layout diferente; aqui as colunas são reconhecidas pelo nome (data, valor bruto, taxa,
 * líquido, modalidade, parcelas...), o que cobre Stone, Cielo, Rede, Getnet, PagBank, Mercado Pago, SumUp,
 * InfinitePay, Ton, Asaas, Pagar.me e afins sem código específico por marca.
 *
 * Vendas na maquininha e vendas online (link de pagamento, loja virtual, boleto) têm custos e soluções diferentes:
 * quem vende online não troca de gateway por uma maquininha. Por isso o extrato sai separado por canal (`canal`): a
 * parte online de uma adquirente que também tem maquininha vira outra "adquirente", ex.: "Mercado Pago (online)".
 */
import { clip, normalize, parseNumber, pyRound, sum } from "../util";
import { ACQUIRERS, BANKS, ONLINE_ONLY, WHOLE_WORD, channelName } from "./channels";
import { readCsvRows } from "./csv";
import { escapeRe, isRealDate, pyDate, pyFloat, pyIntOfFloat, pyRe, pyStrip, PyValueError } from "./pyre";
import { readXlsxRows } from "./xlsx";

export { ACQUIRERS, BANKS, ONLINE_ONLY, WHOLE_WORD, channelName };

export const COLUMNS: Record<string, readonly string[]> = {
  data: ["data da venda", "data venda", "data da transacao", "data transacao", "data/hora", "data e hora", "data", "dt venda",
    "data do lancamento", "data lancamento", "data de lancamento"],
  bruto: ["valor bruto", "valor da venda", "valor venda", "valor original", "bruto", "valor total da venda", "valor da transacao",
    "valor transacao", "valor total", "valor"],
  liquido: ["valor liquido", "liquido", "valor a receber", "valor recebido", "valor liquido da venda"],
  taxa: ["valor da taxa", "valor taxa", "taxa (r$)", "taxas", "taxa", "mdr", "valor do desconto", "desconto", "tarifa", "custo",
    "valor mdr"],
  taxa_pct: ["taxa (%)", "% taxa", "taxa percentual", "mdr (%)", "taxa %"],
  modalidade: ["forma de pagamento", "meio de pagamento", "tipo de pagamento", "modalidade", "tipo de venda", "produto", "tipo",
    "plano", "forma pagamento", "tipo de transacao"],
  parcelas: ["qtd parcelas", "quantidade de parcelas", "numero de parcelas", "parcelas", "qtd. parcelas", "parcela"],
  canal: ["canal de venda", "canal de vendas", "canal", "meio de captura", "tipo de captura", "forma de captura",
    "origem da venda", "origem"],
  status: ["status", "situacao", "status da venda"],
  descricao: ["descricao", "historico", "lancamento", "memo", "detalhe", "descricao do lancamento"],
  produto: ["produto", "descricao do produto", "item", "nome do produto", "descricao"],
  quantidade: ["quantidade", "qtd", "saldo", "estoque", "qtde", "saldo em estoque", "quantidade em estoque"],
  custo: ["custo unitario", "custo medio", "preco de custo", "custo", "valor unitario"],
  valor_estoque: ["valor total", "valor em estoque", "total", "valor"],
  ultima_venda: ["ultima venda", "data ultima venda", "data da ultima venda", "ult. venda"],
  dias_sem_venda: ["dias sem venda", "dias parado", "dias sem movimento", "dias sem giro"],
};
export const FEE_WORDS = ["tarifa", "tar ", "tar.", "pacote", "cesta", "manutencao", "mensalidade", "anuidade", "taxa",
  "emissao boleto", "liquidacao boleto", "cobranca", "ted ", "doc ", "saque", "extrato", "talao", "servicos"];
export const INTEREST_WORDS = ["juros", "encargos", "iof", "cheque especial", "limite", "mora"];
export const REJECT_STATUS = ["cancel", "estorn", "negad", "recusad", "chargeback", "charged_back", "charged back", "desfeit",
  "reembols", "devolv", "refund", "reject", "fail", "falh", "expir", "vencid"];
/** boleto que não foi pago não é venda (e quase nunca tem tarifa) */
export const BOLETO_UNPAID = ["aguard", "pendent", "em aberto", "nao pag", "a vencer", "emitid", "gerad", "registrad", "pending",
  "waiting", "open"];
/** a tarifa do boleto é fixa: num boleto pequeno passa de 20% do valor sem ser erro de coluna */
export const BOLETO_FEE_CAP = 15.0;
/** menos que isso num canal é engano de rótulo: as linhas vão para o outro canal */
export const MIN_ROWS = 3;

const EDGE_L = "(?<![a-z0-9])";
const EDGE_R = "(?![a-z0-9])";
const ONLINE =
  "links? de pagamentos?|pagamentos? (?:por|via) link|checkout|e[- ]?commerce|loja (?:virtual|online)|" +
  "(?:vendas?|pagamentos?|transac\\w*|cobranc\\w*) on[- ]?line|cartao nao presente|nao presente|venda digital|recorren\\w*";
const POS = "point|maquin\\w*|pos|smart ?pos|tef|presencial|chip|tarja|aproximacao|contactless|tap to pay|ponto de venda|loja fisica";
export const DOC_ONLINE = pyRe(`${EDGE_L}(?:${ONLINE})${EDGE_R}`);
export const ROW_ONLINE = pyRe(`${EDGE_L}(?:link|on[- ]?line|boletos?|${ONLINE})${EDGE_R}`);
export const POS_WORDS = pyRe(`${EDGE_L}(?:${POS})${EDGE_R}`);

const WHOLE_WORD_RE = new Map<string, RegExp>();

function mentions(t: string, rawKey: string): boolean {
  const key = rawKey.trim();
  if (WHOLE_WORD.has(key)) {
    let re = WHOLE_WORD_RE.get(key);
    if (!re) WHOLE_WORD_RE.set(key, (re = new RegExp(`${EDGE_L}${escapeRe(key)}${EDGE_R}`, "u")));
    return re.test(t);
  }
  return t.includes(key);
}

export function detectBrand(text: string, table: Record<string, string>): string | null {
  const t = ` ${normalize(text)} `;
  for (const [key, name] of Object.entries(table)) if (mentions(t, key)) return name;
  return null;
}

function words(text: string): string {
  return normalize(text).replace(/[_./\\]+/g, " ");
}

/** Canal de um extrato inteiro (PDF, foto ou planilha sem canal por linha): online, presencial ou misto. */
export function textChannel(text: string, brand: string | null): "online" | "presencial" | "misto" {
  if (brand && ONLINE_ONLY.has(brand)) return "online";
  const t = words(text);
  const online = DOC_ONLINE.test(t);
  const pos = POS_WORDS.test(t);
  return online && pos ? "misto" : online ? "online" : "presencial";
}

/** Canal de uma venda pelo que a linha diz (canal, produto, descrição); null se não diz ou se diz os dois. */
export function rowChannel(text: string): "online" | "presencial" | null {
  const t = words(text);
  const online = ROW_ONLINE.test(t);
  const pos = POS_WORDS.test(t);
  return online === pos ? null : online ? "online" : "presencial";
}

/** Linhas de uma planilha (XLSX) ou de um texto separado por vírgula, ponto e vírgula, tabulação ou barra. */
export async function readRows(data: Uint8Array, filename: string): Promise<string[][]> {
  const name = filename.toLowerCase();
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) return readXlsxRows(data);
  return readCsvRows(data);
}

type ColMap = Map<string, number>;

export function headerIndex(rows: string[][], fields: readonly string[]): [number, ColMap] | null {
  let best: [number, ColMap] | null = null;
  rows.slice(0, 40).forEach((row, i) => {
    const names = row.map((c) => normalize(c));
    const mapping: ColMap = new Map();
    const used = (j: number): boolean => [...mapping.values()].includes(j);
    for (const field of fields) {
      for (const alias of COLUMNS[field]!) {
        let hit = names.findIndex((n, j) => n === alias && !used(j));
        if (hit < 0) hit = names.findIndex((n, j) => n.includes(alias) && !used(j));
        if (hit >= 0) {
          mapping.set(field, hit);
          break;
        }
      }
    }
    if (mapping.size >= 2 && (best === null || mapping.size > best[1].size)) best = [i, mapping];
  });
  return best;
}

// ------------------------------------------------------------------ datas (texto "AAAA-MM-DD", como date.isoformat())

function iso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function dayNumber(isoDate: string): number {
  const d = new Date(0);
  d.setUTCFullYear(Number(isoDate.slice(0, 4)), Number(isoDate.slice(5, 7)) - 1, Number(isoDate.slice(8, 10)));
  return Math.round(d.getTime() / 86_400_000);
}

function fromDayNumber(n: number): string {
  const d = new Date(n * 86_400_000);
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** (fim - início) em dias, como `(date_a - date_b).days`. */
export function daysDiff(a: string, b: string): number {
  return dayNumber(a) - dayNumber(b);
}

const EXCEL_EPOCH = dayNumber("1899-12-30");

export function parseDate(raw: string | null | undefined): string | null {
  const value = pyStrip(raw ?? "");
  if (!value) return null;
  let m = /(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (m) return pyDate(Number(m[1]), Number(m[2]), Number(m[3])); // data ISO impossível: erro, como no Python
  m = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(value);
  if (m) {
    const year = Number(m[3]) + (m[3]!.length === 2 ? 2000 : 0);
    return isRealDate(year, Number(m[2]), Number(m[1])) ? iso(year, Number(m[2]), Number(m[1])) : null;
  }
  const serial = pyFloat(value);
  if (serial !== null && serial > 30000 && serial < 80000) return fromDayNumber(EXCEL_EPOCH + Math.trunc(serial));
  return null;
}

const comp = (d: string): string => d.slice(0, 7);
const dayOf = (d: string): number => Number(d.slice(8, 10));

// ------------------------------------------------------------------ extrato de maquininha / gateway

export function bucketFor(modality: string, installments: number | null): string | null {
  const m = normalize(modality);
  if (m.includes("pix")) return "pix";
  if (m.includes("boleto")) return "boleto";
  if (["voucher", "vale", "alelo", "sodexo", "pluxee", "ticket", "vr ", "flash", "caju"].some((w) => m.includes(w))) return "voucher";
  if (m.includes("antecip") || m.includes("aluguel")) return null;
  if (m.includes("debito") || m.includes("debit")) return "debito";
  if (m.includes("credit") || m.includes("parcel") || m.includes("credito")) {
    let n = installments;
    const found = /(\d{1,2})\s*x/.exec(m);
    if (n === null && found) n = Number(found[1]);
    if (n === null) n = m.includes("parcel") ? 2 : 1;
    return n <= 1 ? "credito_vista" : n <= 6 ? "credito_2a6" : "credito_7a12";
  }
  return null;
}

type Channel = "online" | "presencial";

interface Entry {
  tipo: "venda" | "antecipacao" | "aluguel";
  comp: string | null;
  canal: Channel | null;
  valor?: number;
  modalidade?: string;
  bruto?: number;
  taxa?: number;
  data?: string | null;
}

type Days = Map<string, [number, number]>;

function statementRows(rows: string[][], start: number, col: ColMap): [Entry[], Days] {
  const out: Entry[] = [];
  const days: Days = new Map();
  for (const row of rows.slice(start + 1)) {
    const get = (f: string): string => {
      const j = col.get(f);
      return j !== undefined && j < row.length ? row[j]! : "";
    };
    const status = normalize(get("status"));
    if (status && REJECT_STATUS.some((w) => status.includes(w))) continue;
    let gross = parseNumber(get("bruto"));
    if (gross === null) continue;
    gross = Math.abs(gross);
    let fee = parseNumber(get("taxa"));
    if (fee === null && col.has("liquido")) {
      const net = parseNumber(get("liquido"));
      fee = net !== null ? gross - Math.abs(net) : null;
    }
    if (fee === null && col.has("taxa_pct")) {
      const p = parseNumber(get("taxa_pct"));
      fee = p !== null ? (gross * p) / 100 : null;
    }
    fee = Math.abs(fee || 0.0);
    const d = parseDate(get("data"));
    const c = d ? comp(d) : null;
    if (c && d) {
      const span = days.get(c) ?? [dayOf(d), dayOf(d)];
      days.set(c, [Math.min(span[0], dayOf(d)), Math.max(span[1], dayOf(d))]);
    }
    const modality = `${get("modalidade")} ${get("descricao")}`;
    const nm = normalize(modality);
    const channel = rowChannel(`${get("canal")} ${modality}`);
    if (nm.includes("antecip")) {
      out.push({ tipo: "antecipacao", valor: fee || gross, comp: c, canal: channel });
      continue;
    }
    if (nm.includes("aluguel")) {
      out.push({ tipo: "aluguel", valor: gross, comp: c, canal: "presencial" });
      continue;
    }
    const parcelas = get("parcelas");
    const installments = pyStrip(parcelas) ? pyIntOfFloat(parcelas.replace(/,/g, ".")) : null;
    const bucket = bucketFor(modality, installments);
    if (bucket === null || gross === 0) continue;
    if (bucket === "boleto" && status && BOLETO_UNPAID.some((w) => status.includes(w))) continue;
    if (fee > (bucket === "boleto" ? Math.max(gross * 0.2, BOLETO_FEE_CAP) : gross * 0.2)) continue; // taxa absurda: coluna errada
    out.push({ tipo: "venda", modalidade: bucket, bruto: gross, taxa: fee, comp: c, data: d, canal: bucket === "boleto" ? "online" : channel });
  }
  return [out, days];
}

function counter<T>(items: T[]): Map<T, number> {
  const c = new Map<T, number>();
  for (const it of items) c.set(it, (c.get(it) ?? 0) + 1);
  return c;
}

/**
 * Canal de cada lançamento. Gateway só online (`ONLINE_ONLY`) não tem maquininha: tudo é online.
 *
 * Linha sem indicação é venda na maquininha, o produto de base das adquirentes ("Crédito", "Débito"), a não ser que a
 * maioria das vendas do arquivo diga que é online (relatório do checkout) ou, se nenhuma linha diz nada, o nome do
 * arquivo ou a legenda digam. Boleto é sempre online e não conta nessa maioria. Canal com menos de `MIN_ROWS` vendas
 * é engano de rótulo e vai para o outro.
 */
function assignChannels(entries: Entry[], brand: string | null, hintText: string): void {
  if (brand && ONLINE_ONLY.has(brand)) {
    for (const e of entries) e.canal = "online";
    return;
  }
  const voters = entries.filter((e) => e.tipo === "venda" && e.modalidade !== "boleto");
  const told = counter(voters.filter((e) => e.canal).map((e) => e.canal!));
  let def: Channel;
  if ((told.get("online") ?? 0) * 2 > voters.length) def = "online";
  else if (!told.size && textChannel(hintText, brand) === "online") def = "online";
  else def = "presencial";
  for (const e of entries) e.canal = e.canal || def;
  const sales = counter(entries.filter((e) => e.tipo === "venda").map((e) => e.canal!));
  let main: Channel | null = null;
  for (const [ch, n] of sales) {
    if (main === null) {
      main = ch;
      continue;
    }
    const cur = sales.get(main)!;
    if (n > cur || (n === cur && ch === def && main !== def)) main = ch;
  }
  const kept = new Set([...sales].filter(([, n]) => n >= MIN_ROWS).map(([ch]) => ch));
  kept.add(main!);
  for (const e of entries) if (!kept.has(e.canal!)) e.canal = main;
}

interface Slot {
  bruto: number;
  taxa: number;
  qtd: number;
}

function rounded(mods: Map<string, Slot>): Record<string, Slot> {
  const out: Record<string, Slot> = {};
  for (const [k, v] of mods) out[k] = { bruto: pyRound(v.bruto, 2), taxa: pyRound(v.taxa, 2), qtd: v.qtd };
  return out;
}

/** Totais de um canal. Cada mês do arquivo entra, mesmo sem venda no canal: o extrato cobre aqueles dias. */
function channelSummary(entries: Entry[], days: Days): Record<string, unknown> {
  const mods = new Map<string, Slot>();
  const months = new Map<string, { modalidades: Map<string, Slot>; antecipacao: number; aluguel: number }>();
  for (const c of days.keys()) months.set(c, { modalidades: new Map(), antecipacao: 0.0, aluguel: 0.0 });
  const total = { antecipacao: 0.0, aluguel: 0.0 };
  for (const e of entries) {
    const month = e.comp ? months.get(e.comp) : undefined;
    if (e.tipo !== "venda") {
      total[e.tipo] += e.valor!;
      if (month) month[e.tipo] += e.valor!;
      continue;
    }
    for (const target of [mods, month?.modalidades]) {
      if (!target) continue;
      let slot = target.get(e.modalidade!);
      if (!slot) target.set(e.modalidade!, (slot = { bruto: 0.0, taxa: 0.0, qtd: 0 }));
      slot.bruto += e.bruto!;
      slot.taxa += e.taxa!;
      slot.qtd += 1;
    }
  }
  const porMes: Record<string, unknown> = {};
  for (const c of [...months.keys()].sort()) {
    const m = months.get(c)!;
    porMes[c] = { modalidades: rounded(m.modalidades), antecipacao: pyRound(m.antecipacao, 2), aluguel: pyRound(m.aluguel, 2), dias: days.get(c) };
  }
  return {
    modalidades: rounded(mods),
    antecipacao: pyRound(total.antecipacao, 2),
    aluguel: pyRound(total.aluguel, 2),
    transacoes: entries.filter((e) => e.tipo === "venda").length,
    por_mes: porMes,
  };
}

/**
 * Extrato de vendas da maquininha ou do gateway, por modalidade, por mês e por canal.
 *
 * Devolve a parte presencial (maquininha) com a parte online em `"online"` quando o extrato tem as duas; se só tem
 * uma, ela é o próprio resultado. Cada parte tem o próprio nome (`channelName`) e o campo `canal`.
 */
export function parseAcquirerStatement(rows: string[][], hintText = ""): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  const found = headerIndex(rows, ["data", "bruto", "liquido", "taxa", "taxa_pct", "modalidade", "parcelas", "status", "descricao", "canal"]);
  if (!found) return null;
  const [start, col] = found;
  if (!col.has("bruto") || (!col.has("modalidade") && !col.has("descricao"))) return null;
  const [entries, days] = statementRows(rows, start, col);
  const dates = entries.filter((e) => e.tipo === "venda" && e.data).map((e) => e.data!);
  if (entries.filter((e) => e.tipo === "venda").length < MIN_ROWS) return null;
  const brand = detectBrand(hintText, ACQUIRERS);
  assignChannels(entries, brand, hintText);
  let months = new Set(dates.map(comp)).size || 1;
  const first = dates.length ? dates.reduce((a, b) => (b < a ? b : a)) : null;
  const last = dates.length ? dates.reduce((a, b) => (b > a ? b : a)) : null;
  if (first && last && months > 1) {
    const span = daysDiff(last, first) + 1;
    months = Math.max(1, pyRound(span / 30.4));
  }
  const parts: Record<string, Record<string, any>> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const channel of ["presencial", "online"] as const) {
    const mine = entries.filter((e) => e.canal === channel);
    if (mine.some((e) => e.tipo === "venda")) {
      parts[channel] = {
        adquirente: channelName(brand, channel),
        canal: channel,
        periodo_inicio: first,
        periodo_fim: last,
        months,
        ...channelSummary(mine, days),
      };
    }
  }
  const main = parts.presencial ?? parts.online;
  if (!main) return null;
  if (parts.presencial && parts.online) main.online = parts.online;
  return main;
}

// ------------------------------------------------------------------ extrato bancário

export function classifyBankLine(description: string): "juros" | "tarifa" | null {
  const d = ` ${normalize(description)} `;
  if (INTEREST_WORDS.some((w) => d.includes(w))) return "juros";
  if (FEE_WORDS.some((w) => d.includes(w)) && !d.includes("pix recebido") && !d.includes("transferencia recebida")) return "tarifa";
  return null;
}

export type BankEntry = [string | null, string, number];

export function summarizeBank(entries: BankEntry[], hintText = ""): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  let fees = 0.0;
  let interest = 0.0;
  const items = new Map<string, number>();
  const byMonth = new Map<string, { tarifas: number; juros: number; dias: [number, number] }>();
  const dates = entries.filter(([d]) => d).map(([d]) => d!);
  for (const [d, desc, value] of entries) {
    // todo mês com lançamento entra, mesmo sem tarifa: “zero de tarifa” também é medida
    let inMonth: { tarifas: number; juros: number; dias: [number, number] } | null = null;
    if (d) {
      const c = comp(d);
      inMonth = byMonth.get(c) ?? null;
      if (!inMonth) byMonth.set(c, (inMonth = { tarifas: 0.0, juros: 0.0, dias: [dayOf(d), dayOf(d)] }));
      inMonth.dias = [Math.min(inMonth.dias[0], dayOf(d)), Math.max(inMonth.dias[1], dayOf(d))];
    }
    if (value >= 0) continue;
    const kind = classifyBankLine(desc);
    if (kind === "tarifa") {
      fees += -value;
      const key = clip(pyStrip(normalize(desc).replace(/\d+/g, "")), 50) || "tarifa";
      items.set(key, (items.get(key) ?? 0.0) + -value);
      if (inMonth) inMonth.tarifas += -value;
    } else if (kind === "juros") {
      interest += -value;
      if (inMonth) inMonth.juros += -value;
    }
  }
  if (!entries.length) return null;
  const months = new Set(dates.map(comp)).size || 1;
  const porMes: Record<string, unknown> = {};
  for (const c of [...byMonth.keys()].sort()) {
    const m = byMonth.get(c)!;
    porMes[c] = { tarifas: pyRound(m.tarifas, 2), juros: pyRound(m.juros, 2), dias: m.dias };
  }
  return {
    banco: detectBrand(hintText, BANKS) || "Banco",
    months,
    tarifas: pyRound(fees, 2),
    juros: pyRound(interest, 2),
    itens: Object.fromEntries([...items].map(([k, v]) => [k, pyRound(v, 2)])),
    lancamentos: entries.length,
    por_mes: porMes,
  };
}

export function parseBankRows(rows: string[][], hintText = ""): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  const found = headerIndex(rows, ["data", "descricao", "bruto"]);
  if (!found || !found[1].has("descricao") || !found[1].has("bruto")) return null;
  const [start, col] = found;
  const maxCol = Math.max(...col.values());
  const entries: BankEntry[] = [];
  for (const row of rows.slice(start + 1)) {
    if (maxCol >= row.length) continue;
    const value = parseNumber(row[col.get("bruto")!]);
    if (value === null) continue;
    entries.push([col.has("data") ? parseDate(row[col.get("data")!]) : null, row[col.get("descricao")!]!, value]);
  }
  return summarizeBank(entries, hintText);
}

export function parseOfx(text: string, hintText = ""): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  const entries: BankEntry[] = [];
  const blocks = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|<\/BANKTRANLIST>)/gi;
  for (const b of text.matchAll(blocks)) {
    const block = b[1] ?? "";
    const amount = /<TRNAMT>\s*([-\d.,]+)/i.exec(block);
    const memo = /<(?:MEMO|NAME)>\s*([^<\r\n]+)/i.exec(block);
    const posted = /<DTPOSTED>\s*(\d{8})/i.exec(block);
    if (!amount) continue;
    const value = pyFloat(amount[1]!.replace(/,/g, "."));
    if (value === null) throw new PyValueError(`could not convert string to float: '${amount[1]}'`);
    let d: string | null = null;
    if (posted) {
      d = pyDate(Number(posted[1]!.slice(0, 4)), Number(posted[1]!.slice(4, 6)), Number(posted[1]!.slice(6, 8)));
    }
    entries.push([d, memo ? memo[1]! : "", value]);
  }
  const bank = /<ORG>\s*([^<\r\n]+)/i.exec(text);
  return summarizeBank(entries, `${hintText} ${bank ? bank[1] : ""}`);
}

// ------------------------------------------------------------------ estoque e vendas

export function parseStock(rows: string[][], todayIso: string): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  const found = headerIndex(rows, ["produto", "quantidade", "custo", "valor_estoque", "ultima_venda", "dias_sem_venda"]);
  if (!found || !found[1].has("produto") || !(found[1].has("ultima_venda") || found[1].has("dias_sem_venda"))) return null;
  const [start, col] = found;
  const items: { descricao: string; quantidade: number; valor: number; dias_sem_venda: number | null }[] = [];
  for (const row of rows.slice(start + 1)) {
    const get = (f: string): string => {
      const j = col.get(f);
      return j !== undefined && j < row.length ? row[j]! : "";
    };
    const qty = parseNumber(get("quantidade")) || 0.0;
    let value = col.has("valor_estoque") ? parseNumber(get("valor_estoque")) : null;
    if (value === null) value = qty * (parseNumber(get("custo")) || 0.0);
    let days = col.has("dias_sem_venda") ? parseNumber(get("dias_sem_venda")) : null;
    if (days === null && col.has("ultima_venda")) {
      const last = parseDate(get("ultima_venda"));
      days = last ? daysDiff(todayIso, last) : null;
    }
    if (get("produto")) {
      items.push({ descricao: clip(get("produto"), 80), quantidade: qty, valor: pyRound(value || 0.0, 2), dias_sem_venda: days });
    }
  }
  return items.length ? { itens: items, valor_total: pyRound(sum(items.map((i) => i.valor)), 2) } : null;
}

export function parseSales(rows: string[][]): Record<string, any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  const found = headerIndex(rows, ["data", "bruto", "status"]);
  if (!found || !found[1].has("data") || !found[1].has("bruto")) return null;
  const [start, col] = found;
  const maxCol = Math.max(...col.values());
  const byMonth = new Map<string, number>();
  for (const row of rows.slice(start + 1)) {
    if (maxCol >= row.length) continue;
    const status = col.has("status") ? normalize(row[col.get("status")!]) : "";
    if (status && REJECT_STATUS.some((w) => status.includes(w))) continue;
    const d = parseDate(row[col.get("data")!]);
    const value = parseNumber(row[col.get("bruto")!]);
    if (d && value) {
      const key = comp(d);
      byMonth.set(key, (byMonth.get(key) ?? 0.0) + value);
    }
  }
  if (!byMonth.size) return null;
  const c = [...byMonth.keys()].reduce((a, b) => (b > a ? b : a));
  return {
    competencia: c,
    receita: pyRound(byMonth.get(c)!, 2),
    por_mes: Object.fromEntries([...byMonth].map(([k, v]) => [k, pyRound(v, 2)])),
  };
}
