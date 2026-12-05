/** Funções auxiliares: CNPJ (inclusive alfanumérico), CPF, dinheiro, percentuais e texto. */

export function onlyDigits(value: string | null | undefined): string {
  return (value ?? "").replace(/\D+/g, "");
}

const PY_SPACE_CLASS = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PY_SPACES = new RegExp(`${PY_SPACE_CLASS}+`, "gu");
const PY_EDGES = new RegExp(`^${PY_SPACE_CLASS}+|${PY_SPACE_CLASS}+$`, "gu");

/**
 * Acentos soltos pelo NFKD: os blocos de marcas combinantes. Em texto latino é o mesmo que \p{M}, sem o custo de
 * compilar a classe Unicode na primeira mensagem (conta para o limite de CPU do Worker).
 */
export const MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;

/** Minúsculas, sem acentos e com espaços simples (para comparar palavras-chave). */
export function normalize(text: string | null | undefined): string {
  if (!text) return "";
  const t = text.normalize("NFKD").replace(MARKS, "");
  // espaços do Python (str.isspace): \x1c-\x1f e \x85 contam, \ufeff não
  return t.toLowerCase().replace(PY_SPACES, " ").replace(PY_EDGES, "");
}

/** Corta um texto em n caracteres (sem partir emojis), como o fatiamento do Python. */
export function clip(text: string | null | undefined, n: number): string {
  const s = text ?? "";
  if (s.length <= n) return s;
  return Array.from(s).slice(0, n).join("");
}

/** Comprimento em caracteres (pontos de código), como len() do Python. */
export function charLen(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

// --------------------------------------------------------------------------- CNPJ
// Desde julho de 2026 a Receita emite CNPJ alfanumérico (IN RFB 2.229/2024): 12 posições
// com letras ou números e 2 dígitos verificadores numéricos. O cálculo usa o código ASCII - 48.

export function cleanCnpj(value: string | null | undefined): string {
  return (value ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
}

function cnpjDigit(chars: string): number {
  const weights: number[] = [];
  for (let w = chars.length - 7; w > 1; w--) weights.push(w);
  for (let w = 9; w > 1; w--) weights.push(w);
  let total = 0;
  const n = Math.min(chars.length, weights.length);
  for (let i = 0; i < n; i++) total += (chars.charCodeAt(i) - 48) * weights[i]!;
  const rest = total % 11;
  return rest < 2 ? 0 : 11 - rest;
}

export function cnpjCheckDigits(base: string): string {
  const d1 = cnpjDigit(base);
  const d2 = cnpjDigit(base + String(d1));
  return `${d1}${d2}`;
}

export function validCnpj(value: string | null | undefined): boolean {
  const cnpj = cleanCnpj(value);
  if (cnpj.length !== 14 || !/^[0-9A-Z]{12}[0-9]{2}$/.test(cnpj)) return false;
  if (/^\d+$/.test(cnpj) && new Set(cnpj).size === 1) return false;
  return cnpjCheckDigits(cnpj.slice(0, 12)) === cnpj.slice(12);
}

export function fmtCnpj(value: string | null | undefined): string {
  const c = cleanCnpj(value);
  if (c.length !== 14) return value ?? "";
  return `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5, 8)}/${c.slice(8, 12)}-${c.slice(12)}`;
}

// --------------------------------------------------------------------------- CPF

export function validCpf(value: string | null | undefined): boolean {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || new Set(cpf).size === 1) return false;
  for (const size of [9, 10]) {
    let total = 0;
    for (let i = 0; i < size; i++) total += Number(cpf[i]) * (size + 1 - i);
    const dv = ((total * 10) % 11) % 10;
    if (dv !== Number(cpf[size])) return false;
  }
  return true;
}

export function fmtCpf(value: string | null | undefined): string {
  const c = onlyDigits(value);
  if (c.length !== 11) return value ?? "";
  return `${c.slice(0, 3)}.${c.slice(3, 6)}.${c.slice(6, 9)}-${c.slice(9)}`;
}

export function maskCpf(value: string | null | undefined): string {
  const c = onlyDigits(value);
  if (c.length !== 11) return "***";
  return `***.${c.slice(3, 6)}.${c.slice(6, 9)}-**`;
}

const CPF_IN_TEXT = /(?<![\d./-])\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?![\d/-])/g;

/** Mascara os CPFs válidos de um texto livre (o que fica guardado do histórico de mensagens). */
export function redactCpf(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  return text.replace(CPF_IN_TEXT, (m) => (validCpf(m) ? maskCpf(m) : m));
}

export function maskEmail(value: string | null | undefined): string {
  const v = value ?? "";
  const at = v.indexOf("@");
  if (at < 0) return "***";
  const user = v.slice(0, at);
  const domain = v.slice(at + 1);
  return domain ? `${user.slice(0, 2)}***@${domain}` : "***";
}

export function validEmail(value: string | null | undefined): boolean {
  return !!value && /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(value.trim());
}

export function fmtPhone(waId: string | null | undefined): string {
  const d = onlyDigits(waId);
  if ((waId ?? "").startsWith("lid")) return `(id ${d.slice(-6)})`;
  if (d.length === 13 && d.startsWith("55")) return `(${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9)}`;
  if (d.length === 12 && d.startsWith("55")) return `(${d.slice(2, 4)}) ${d.slice(4, 8)}-${d.slice(8)}`;
  return d;
}

// --------------------------------------------------------------------------- números (iguais ao Python)

/**
 * Arredonda como o Python (metade para o par, sobre o valor binário exato) e devolve o texto com `nd` casas —
 * equivalente a f"{x:.{nd}f}".
 */
export function fmtFixed(x: number, nd: number): string {
  if (!Number.isFinite(x)) return x > 0 ? "inf" : x < 0 ? "-inf" : "nan";
  const neg = x < 0 || Object.is(x, -0);
  const ax = Math.abs(x);
  if (ax >= 1e21) return (neg ? "-" : "") + ax.toFixed(nd);
  const exact = ax.toFixed(100);
  const dot = exact.indexOf(".");
  const intPart = exact.slice(0, dot);
  const frac = exact.slice(dot + 1);
  const keep = frac.slice(0, nd);
  const rest = frac.slice(nd);
  let roundUp = false;
  if (rest.length && rest[0]! >= "5") {
    if (rest[0]! > "5" || /[1-9]/.test(rest.slice(1))) roundUp = true;
    else {
      const last = nd > 0 ? keep[nd - 1]! : intPart[intPart.length - 1]!;
      roundUp = Number(last) % 2 === 1;
    }
  }
  let digits = intPart + keep;
  if (roundUp) {
    const arr = digits.split("");
    let i = arr.length - 1;
    while (i >= 0) {
      if (arr[i] === "9") {
        arr[i] = "0";
        i--;
      } else {
        arr[i] = String(Number(arr[i]) + 1);
        break;
      }
    }
    if (i < 0) arr.unshift("1");
    digits = arr.join("");
  }
  const ip = digits.slice(0, digits.length - nd) || "0";
  const fp = digits.slice(digits.length - nd);
  return (neg ? "-" : "") + ip.replace(/^0+(?=\d)/, "") + (nd > 0 ? `.${fp}` : "");
}

/** round() do Python (metade para o par). Sem `nd` devolve inteiro (sem -0), como no Python. */
export function pyRound(x: number, nd?: number): number {
  const v = Number(fmtFixed(x, nd ?? 0));
  return nd === undefined && v === 0 ? 0 : v;
}

/** f"{x:,.{nd}f}" do Python (vírgula como separador de milhar). */
export function fmtThousands(x: number, nd: number): string {
  const s = fmtFixed(x, nd);
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [ip, fp] = body.split(".");
  const grouped = ip!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + grouped + (fp !== undefined ? `.${fp}` : "");
}

/** 1234.5 -> "R$ 1.234,50". */
export function brl(value: number | null | undefined, cents = true): string {
  if (value === null || value === undefined) return "-";
  const neg = value < 0;
  const v = Math.abs(Number(value));
  const text = cents ? fmtThousands(v, 2) : fmtThousands(pyRound(v), 0);
  const swapped = text.replace(/,/g, "X").replace(/\./g, ",").replace(/X/g, ".");
  return `${neg ? "-" : ""}R$ ${swapped}`;
}

/** 2.69 -> "2,69%" (o valor já está em pontos percentuais). */
export function pct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return "-";
  return fmtFixed(value, digits).replace(".", ",") + "%";
}

/** Converte números no formato brasileiro ou americano: "1.234,56", "1,234.56", "1234.56", "(12,00)". */
export function parseNumber(text: string | number | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  if (typeof text === "number") return text;
  let raw = String(text).trim();
  if (!raw) return null;
  const negative = raw.startsWith("-") || raw.endsWith("-") || (raw.startsWith("(") && raw.endsWith(")"));
  raw = raw.replace(/[^\d.,]/g, "");
  if (!raw || !/\d/.test(raw)) return null;
  const commas = (raw.match(/,/g) ?? []).length;
  const dots = (raw.match(/\./g) ?? []).length;
  if (commas && dots) {
    if (raw.lastIndexOf(",") > raw.lastIndexOf(".")) raw = raw.replace(/\./g, "").replace(/,/g, ".");
    else raw = raw.replace(/,/g, "");
  } else if (commas) {
    // uma vírgula = decimal brasileiro (1234,56); várias = separador de milhar (1,234,567)
    raw = commas === 1 ? raw.replace(",", ".") : raw.replace(/,/g, "");
  } else if (dots >= 1) {
    const cut = raw.lastIndexOf(".");
    const head = raw.slice(0, cut);
    const tail = raw.slice(cut + 1);
    if (tail.length === 3 && (dots > 1 || head.length <= 3)) raw = raw.replace(/\./g, ""); // ponto de milhar
  }
  if (!/^\d*\.?\d*$/.test(raw) || raw === ".") return null;
  const value = Number(raw);
  if (Number.isNaN(value)) return null;
  return negative ? -value : value;
}

export const parseBrl = parseNumber;

/** Divide textos longos em blocos (por parágrafo) para não mandar mensagens gigantes. */
export function splitMessage(text: string, limit = 3500): string[] {
  if (charLen(text) <= limit) return [text];
  const parts: string[] = [];
  let current = "";
  for (let block of text.split("\n\n")) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (charLen(candidate) <= limit) {
      current = candidate;
      continue;
    }
    if (current) parts.push(current);
    while (charLen(block) > limit) {
      const chars = Array.from(block);
      const head = chars.slice(0, limit).join("");
      let cut = head.lastIndexOf("\n");
      cut = cut > Math.floor(limit / 2) ? Array.from(head.slice(0, cut)).length : limit;
      parts.push(chars.slice(0, cut).join(""));
      block = chars.slice(cut).join("").replace(/^\n+/, "");
    }
    current = block;
  }
  if (current) parts.push(current);
  return parts;
}

// --------------------------------------------------------------------------- bytes

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step) as unknown as number[]);
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

/** Bytes como texto latin-1 (1 byte = 1 caractere), para procurar marcadores em PDFs. */
/** bytes.decode("latin-1") do Python: ISO-8859-1 exato (o rótulo "latin1" do TextDecoder é o windows-1252). */
export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  return out;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export function randomHex(nBytes: number): string {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

/** Token aleatório seguro para URLs (como secrets.token_urlsafe). */
export function tokenUrlsafe(nBytes = 24): string {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function timingSafeEqual(a: string, b: string): boolean {
  const x = utf8(a);
  const y = utf8(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * sum() do Python 3.12+: soma compensada de Neumaier (o resultado binário é o mesmo do Python, o que importa para
 * arredondar centavos exatamente como a versão anterior).
 */
export function sum(values: Iterable<number>): number {
  let hi = 0;
  let lo = 0;
  for (const x of values) {
    const t = hi + x;
    if (Math.abs(hi) >= Math.abs(x)) lo += hi - t + x;
    else lo += x - t + hi;
    hi = t;
  }
  return lo && Number.isFinite(lo) ? hi + lo : hi;
}

const F64 = new DataView(new ArrayBuffer(8));

/** Valor exato de um double como inteiro × 2^-1074. */
function scaled(x: number): bigint {
  F64.setFloat64(0, x);
  const hi = F64.getUint32(0);
  const lo = F64.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  if (exp) mant |= 1n << 52n;
  const shift = BigInt(Math.max(exp, 1) - 1);
  const v = mant << shift;
  return hi >>> 31 ? -v : v;
}

function bitLength(n: bigint): number {
  return n === 0n ? 0 : n.toString(2).length;
}

/** num/den arredondado para o double mais próximo (metade para o par), como a divisão de inteiros do Python. */
export function ratioToDouble(num: bigint, den: bigint): number {
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  if (num === 0n) return 0;
  const neg = num < 0n;
  const a = neg ? -num : num;
  const s = 55 - (bitLength(a) - bitLength(den));
  const n = s >= 0 ? a << BigInt(s) : a;
  const d = s >= 0 ? den : den << BigInt(-s);
  let q = n / d;
  const sticky = n % d !== 0n;
  const bits = bitLength(q);
  let e = -s;
  if (bits > 53) {
    const shift = bits - 53;
    const mask = (1n << BigInt(shift)) - 1n;
    const low = q & mask;
    const half = 1n << BigInt(shift - 1);
    q >>= BigInt(shift);
    if (low > half || (low === half && (sticky || (q & 1n) === 1n))) q += 1n;
    e += shift;
  }
  let v = Number(q);
  while (e > 0) {
    const step = Math.min(e, 1000);
    v *= 2 ** step;
    e -= step;
  }
  while (e < 0) {
    const step = Math.max(e, -1000);
    v *= 2 ** step;
    e -= step;
  }
  return neg ? -v : v;
}

/** statistics.mean do Python: média exata dos valores, arredondada uma única vez. */
export function mean(values: Iterable<number>): number {
  let total = 0n;
  let n = 0n;
  for (const v of values) {
    total += scaled(v);
    n += 1n;
  }
  if (n === 0n) throw new Error("mean requires at least one data point");
  return ratioToDouble(total, n << 1074n);
}

/** statistics.median do Python. */
export function median(values: Iterable<number>): number {
  const data = [...values].sort((a, b) => a - b);
  const n = data.length;
  if (!n) throw new Error("no median for empty data");
  const i = Math.floor(n / 2);
  return n % 2 === 1 ? data[i]! : (data[i - 1]! + data[i]!) / 2;
}

export function isDigits(s: string): boolean {
  return s.length > 0 && /^\d+$/.test(s);
}

/** Verdade como no Python: vazio ("", 0, [], {}, null) é falso. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (typeof v === "number" && Number.isNaN(v)) return true;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) return Object.keys(v).length > 0;
  return true;
}

/** `a or b` do Python. */
export function or<A, B>(a: A, b: B): A | B {
  return truthy(a) ? a : b;
}

/** Maior chave em ordem de texto (max(dict) do Python). */
export function maxKey(obj: Record<string, unknown>): string {
  let best: string | undefined;
  for (const k of Object.keys(obj)) if (best === undefined || k > best) best = k;
  if (best === undefined) throw new Error("max() arg is an empty sequence");
  return best;
}

/** Chaves em ordem de texto (sorted(dict) do Python). */
export function sortedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).sort(cmp);
}

/** Comparação de textos/números como no Python (ordem de código). */
export function cmp(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** sorted(..., key=) estável do Python; `key` pode devolver uma tupla (array) comparada elemento a elemento. */
export function sortBy<T>(items: Iterable<T>, key: (item: T) => unknown, reverse = false): T[] {
  const arr = [...items].map((item, i) => ({ item, k: key(item), i }));
  arr.sort((a, b) => {
    const c = compareKeys(a.k, b.k);
    return c !== 0 ? (reverse ? -c : c) : a.i - b.i;
  });
  return arr.map((x) => x.item);
}

export function compareKeys(a: unknown, b: unknown): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const c = compareKeys(a[i], b[i]);
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  if (typeof a === "boolean" || typeof b === "boolean") return Number(a) - Number(b);
  return cmp(a, b);
}

/** max(items, key=) do Python: o primeiro maior. */
export function maxBy<T>(items: Iterable<T>, key: (item: T) => unknown): T {
  let best: T | undefined;
  let bestKey: unknown;
  let first = true;
  for (const item of items) {
    const k = key(item);
    if (first || compareKeys(k, bestKey) > 0) {
      best = item;
      bestKey = k;
      first = false;
    }
  }
  if (first) throw new Error("max() arg is an empty sequence");
  return best as T;
}

/** min(items, key=) do Python: o primeiro menor. */
export function minBy<T>(items: Iterable<T>, key: (item: T) => unknown): T {
  let best: T | undefined;
  let bestKey: unknown;
  let first = true;
  for (const item of items) {
    const k = key(item);
    if (first || compareKeys(k, bestKey) < 0) {
      best = item;
      bestKey = k;
      first = false;
    }
  }
  if (first) throw new Error("min() arg is an empty sequence");
  return best as T;
}

/** f"{x:g}" do Python (6 algarismos significativos, sem zeros à direita). */
export function fmtG(x: number, precision = 6): string {
  if (!Number.isFinite(x)) return x > 0 ? "inf" : x < 0 ? "-inf" : "nan";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const p = precision === 0 ? 1 : precision;
  const neg = x < 0;
  const ax = Math.abs(x);
  let exp = Math.floor(Math.log10(ax));
  if (10 ** exp > ax) exp -= 1;
  else if (10 ** (exp + 1) <= ax) exp += 1;
  // o arredondamento para p algarismos pode subir uma casa (999999.5 -> 1e+06)
  const probe = fmtFixed(ax, Math.max(0, p - 1 - exp));
  if (probe.split(".")[0]!.replace(/^0+/, "").length > exp + 1 && exp >= 0) exp += 1;
  let out: string;
  if (exp < -4 || exp >= p) {
    const [m0, e0] = ax.toExponential(p - 1).split("e");
    let m = m0!;
    if (m.includes(".")) m = m.replace(/0+$/, "").replace(/\.$/, "");
    const en = Number(e0);
    out = `${m}e${en < 0 ? "-" : "+"}${String(Math.abs(en)).padStart(2, "0")}`;
  } else {
    out = fmtFixed(ax, Math.max(0, p - 1 - exp));
    if (out.includes(".")) out = out.replace(/0+$/, "").replace(/\.$/, "");
  }
  return (neg ? "-" : "") + out;
}
