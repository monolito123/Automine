/**
 * Equivalentes de `re` e de `str` do Python usados pelos leitores de documentos.
 *
 * Os extratores nasceram em Python; para ler um documento do mesmo jeito, as diferenças entre os motores de expressão
 * regular importam: no Python, \b e \w valem para letras acentuadas ("até10/03" não tem fronteira entre "é" e "1"),
 * `splitlines()` também quebra em \f (fim de página do pdftotext) e `float()` aceita "1_000" mas não "0x10".
 */

/**
 * Letras, números e "_" (o \w do Python) nas faixas dos documentos brasileiros: ASCII, Latin-1 (À-ÿ sem × e ÷, ª, º,
 * µ, ¹, ², ³, ¼-¾) e os blocos latinos estendidos. Em texto latino é o mesmo que \p{L}\p{N}_, mas compila dezenas de
 * vezes mais rápido: com as classes Unicode, as expressões com \b da primeira leitura de um documento passavam dos
 * 10 ms de CPU do plano gratuito da Cloudflare.
 */
export const WORD_BODY = "0-9A-Za-z_\\xaa\\xb2\\xb3\\xb5\\xb9\\xba\\xbc-\\xbe\\xc0-\\xd6\\xd8-\\xf6\\xf8-\\u02af\\u1e00-\\u1eff";
/** Só as letras de WORD_BODY (para o `str.title()`). */
const LETTERS = /[A-Za-z\xaa\xb5\xba\xc0-\xd6\xd8-\xf6\xf8-\u02af\u1e00-\u1eff]+/g;
const WORD = `[${WORD_BODY}]`;
/** Espaços do Python (`str.isspace()`, o \s do `re`): inclui \x1c-\x1f e \x85, não inclui \ufeff. */
export const SPACE_BODY = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const SPACE = `[${SPACE_BODY}]`;
const STRIP_RE = new RegExp(`^[${SPACE_BODY}]+|[${SPACE_BODY}]+$`, "gu");
/** \b do Python: fronteira entre letra/número/_ (de qualquer alfabeto) e o resto. */
export const B = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
const NOT_B = `(?:(?<=${WORD})(?=${WORD})|(?<!${WORD})(?!${WORD}))`;
const START = "(?<![\\s\\S])";
const END = "(?![\\s\\S])";
const SYNTAX = new Set([..."^$\\.*+?()[]{}|/"]);
const QUANT = /^\{(?:\d+|\d+,\d*|,\d+)\}/;

/**
 * Compila um padrão escrito como no `re` do Python, com o mesmo significado:
 * - \b, \B, \w e \W valem para letras acentuadas; \s e \S usam os espaços do Python;
 * - `.` não casa só com \n (no JavaScript também parava no \r); `^`/`$` como no Python (com "m": só em \n);
 * - \A, \Z, (?P<nome>...), (?P=nome) e escapes como \- \: \# fora de classe.
 * `flags`: i, m (MULTILINE), s (DOTALL) e g (para matchAll). \d continua só 0-9 (dígitos de outros alfabetos não
 * aparecem nos documentos).
 */
export function pyRe(source: string, flags = ""): RegExp {
  const multiline = flags.includes("m");
  const dotall = flags.includes("s");
  let out = "";
  let inClass = false;
  let classStart = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\") {
      const n = source[i + 1];
      if (n === undefined) throw new SyntaxError(`padrão termina em \\: ${source}`);
      i++;
      if (inClass) {
        if (n === "w") out += WORD_BODY;
        else if (n === "s") out += SPACE_BODY;
        else if (n === "S" && source.slice(classStart, i - 1) === "\\s") {
          out = `${out.slice(0, out.length - SPACE_BODY.length)}\\s\\S`; // [\s\S]: qualquer caractere
        }
        else if (n === "W" || n === "S") throw new SyntaxError(`\\${n} dentro de classe não é suportado: ${source}`);
        else if (n === "b") out += "\\x08";
        else if (/[A-Za-z0-9]/.test(n) || n === "-" || n === "]" || n === "^" || n === "\\") out += `\\${n}`;
        else out += SYNTAX.has(n) ? `\\${n}` : n;
        continue;
      }
      if (n === "b") out += B;
      else if (n === "B") out += NOT_B;
      else if (n === "w") out += WORD;
      else if (n === "W") out += `[^${WORD_BODY}]`;
      else if (n === "s") out += SPACE;
      else if (n === "S") out += `[^${SPACE_BODY}]`;
      else if (n === "A") out += START;
      else if (n === "Z") out += END;
      else if (/[A-Za-z0-9]/.test(n)) out += `\\${n}`;
      else out += SYNTAX.has(n) ? `\\${n}` : n;
      continue;
    }
    if (inClass) {
      if (c === "]" && i > classStart) inClass = false;
      out += c === "[" ? "\\[" : c;
      continue;
    }
    if (c === "[") {
      inClass = true;
      out += c;
      if (source[i + 1] === "^") out += source[++i];
      classStart = i + 1;
      // "]" logo no início da classe é literal no Python
      if (source[i + 1] === "]") {
        out += "\\]";
        i++;
      }
      continue;
    }
    if (c === "(" && source.startsWith("(?P<", i)) {
      out += "(?<";
      i += 3;
    } else if (c === "(" && source.startsWith("(?P=", i)) {
      const close = source.indexOf(")", i);
      out += `\\k<${source.slice(i + 4, close)}>`;
      i = close;
    } else if (c === ".") out += dotall ? "[\\s\\S]" : "[^\\n]";
    else if (c === "^") out += multiline ? `(?:${START}|(?<=\\n))` : START;
    else if (c === "$") out += multiline ? `(?=\\n|${END})` : `(?=\\n?${END})`;
    else if (c === "{") out += QUANT.test(source.slice(i)) ? c : "\\{";
    else if (c === "}") out += /\{(?:\d+|\d+,\d*|,\d+)$/.test(source.slice(0, i)) ? c : "\\}";
    else out += c;
  }
  const js = `u${flags.includes("i") ? "i" : ""}${flags.includes("g") ? "g" : ""}`;
  return new RegExp(out, js);
}

/** re.escape para textos simples (marcas, palavras-chave); vale no modo Unicode (sem escapar o hífen). */
export function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** str.splitlines(): quebra em \n, \r, \r\n, \v, \f, \x1c-\x1e, \x85, \u2028 e \u2029, sem a linha vazia do fim. */
export function splitlines(text: string): string[] {
  if (!text) return [];
  const parts = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** m.group(m.lastindex): o último grupo que casou. */
export function lastGroup(m: RegExpMatchArray | RegExpExecArray): string {
  for (let i = m.length - 1; i >= 1; i--) if (m[i] !== undefined) return m[i]!;
  return m[0];
}

/** re.findall com um grupo: os textos do grupo 1 (sem grupo: o trecho inteiro). */
export function findall(re: RegExp, text: string): string[] {
  const g = re.global ? re : new RegExp(re.source, `${re.flags}g`);
  const out: string[] = [];
  for (const m of text.matchAll(g)) out.push(m.length > 1 ? (m[1] ?? "") : m[0]);
  return out;
}

const FLOAT_RE = /^[+-]?(?:(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?|inf(?:inity)?|nan)$/i;

/** float() do Python: número ou null (onde o Python daria ValueError). */
export function pyFloat(text: string | number | null | undefined): number | null {
  if (typeof text === "number") return text;
  const s = String(text ?? "").trim();
  if (!FLOAT_RE.test(s)) return null;
  const lower = s.toLowerCase();
  if (lower.endsWith("nan")) return Number.NaN;
  if (lower.endsWith("inf") || lower.endsWith("infinity")) return lower.startsWith("-") ? -Infinity : Infinity;
  return Number(s.replace(/_/g, ""));
}

/** int(float(x)) do Python: trunca em direção ao zero; null onde o Python daria ValueError, erro como o Python no infinito. */
export function pyIntOfFloat(text: string): number | null {
  const f = pyFloat(text);
  if (f === null || Number.isNaN(f)) return null;
  if (!Number.isFinite(f)) throw new PyOverflowError("cannot convert float infinity to integer");
  return Math.trunc(f);
}

/** str.strip() do Python (sem argumentos): tira os espaços do Python das pontas. */
export function pyStrip(text: string): string {
  return text.replace(STRIP_RE, "");
}

/** repr(float) do Python: "5.0", "0.0001", "1e-05", "1.5e+16". */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const [mant, expText] = Math.abs(x).toExponential().split("e") as [string, string];
  const digits = mant.replace(".", "");
  const exp = Number(expText);
  if (exp >= -4 && exp < 16) {
    let body: string;
    if (exp >= 0) {
      const intPart = digits.length > exp + 1 ? digits.slice(0, exp + 1) : digits.padEnd(exp + 1, "0");
      const frac = digits.length > exp + 1 ? digits.slice(exp + 1) : "0";
      body = `${intPart}.${frac}`;
    } else {
      body = `0.${"0".repeat(-exp - 1)}${digits}`;
    }
    return sign + body;
  }
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
}

/** Python `str.title()` para textos simples (palavra = sequência de letras). */
export function pyTitle(text: string): string {
  return text.toLowerCase().replace(LETTERS, (w) => w[0]!.toUpperCase() + w.slice(1));
}

/** Data de verdade (ano 1..9999, mês e dia válidos), como `datetime.date(y, m, d)`. */
export function isRealDate(year: number, month: number, day: number): boolean {
  if (!(year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1)) return false;
  const last = new Date(Date.UTC(2000, month, 0)).getUTCDate(); // fevereiro de ano bissexto: 29
  if (day > last) return false;
  if (month === 2 && day === 29) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return true;
}

/** Erro equivalente ao ValueError do Python (data impossível, número malformado). */
export class PyValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export class PyOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverflowError";
  }
}

/** `datetime.date(y, m, d).isoformat()`, com o mesmo ValueError do Python quando a data não existe. */
export function pyDate(year: number, month: number, day: number): string {
  if (year < 1 || year > 9999) throw new PyValueError(`year ${year} is out of range`);
  if (month < 1 || month > 12) throw new PyValueError("month must be in 1..12");
  if (!isRealDate(year, month, day)) throw new PyValueError("day is out of range for month");
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
