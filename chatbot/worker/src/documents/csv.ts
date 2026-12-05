/**
 * CSV como o módulo `csv` do Python: o separador é adivinhado pelo `csv.Sniffer` (aspas ou frequência por linha) e a
 * leitura segue o leitor do CPython (dialeto excel com o separador escolhido), inclusive nos casos de erro.
 */
import { clip } from "../util";
import { WORD_BODY } from "./pyre";

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Error";
  }
}

const NOT_WORD = `[^${WORD_BODY}\\n"']`;
const BODY = "(?:\\k<quote>{2}|(?!\\k<quote>)[\\s\\S])*";
const QUOTE_PATTERNS = [
  `(?<delim>${NOT_WORD})(?<space> ?)(?<quote>["'])${BODY}\\k<quote>\\k<delim>`, // ,"...",
  `(?:^|\\n)(?<quote>["'])${BODY}\\k<quote>(?<delim>${NOT_WORD})(?<space> ?)`, //  "...",
  `(?<delim>${NOT_WORD})(?<space> ?)(?<quote>["'])${BODY}\\k<quote>(?:$|\\n)`, // ,"..."
  `(?:^|\\n)(?<quote>["'])${BODY}\\k<quote>(?:$|\\n)`, //  "..." (sem separador)
].map((src) => new RegExp(src, "gmu"));

function firstMax(counts: Map<string, number>): string {
  let best = "";
  let bestN = -Infinity;
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return best;
}

/** Sniffer._guess_quote_and_delimiter: só o separador interessa aqui. */
function guessQuoteAndDelimiter(data: string, delimiters: string | null): string {
  let matches: RegExpMatchArray[] = [];
  for (const re of QUOTE_PATTERNS) {
    re.lastIndex = 0;
    matches = [...data.matchAll(re)];
    if (matches.length) break;
  }
  if (!matches.length) return "";
  const delims = new Map<string, number>();
  for (const m of matches) {
    const key = m.groups?.delim;
    if (key === undefined) continue;
    if (key && (delimiters === null || delimiters.includes(key))) delims.set(key, (delims.get(key) ?? 0) + 1);
  }
  if (!delims.size) return "";
  const delim = firstMax(delims);
  return delim === "\n" ? "" : delim;
}

/** Sniffer._guess_delimiter: o caractere que aparece o mesmo número de vezes em quase todas as linhas. */
function guessDelimiter(sample: string, delimiters: string | null): string {
  const data = sample.split("\n").filter((l) => l);
  const chunkLength = Math.min(10, data.length);
  let iteration = 0;
  const charFrequency = new Map<string, Map<number, number>>();
  const modes = new Map<string, [number, number]>();
  const delims = new Map<string, [number, number]>();
  let start = 0;
  let end = chunkLength;
  while (start < data.length) {
    iteration += 1;
    for (const line of data.slice(start, end)) {
      const counts = new Map<string, number>();
      for (const ch of line) {
        const code = ch.charCodeAt(0);
        if (code < 127) counts.set(ch, (counts.get(ch) ?? 0) + 1);
      }
      for (let c = 0; c < 127; c++) {
        const ch = String.fromCharCode(c);
        let meta = charFrequency.get(ch);
        if (!meta) charFrequency.set(ch, (meta = new Map()));
        const freq = counts.get(ch) ?? 0;
        meta.set(freq, (meta.get(freq) ?? 0) + 1);
      }
    }
    for (const [ch, meta] of charFrequency) {
      const items = [...meta.entries()];
      if (items.length === 1 && items[0]![0] === 0) continue;
      if (items.length > 1) {
        let modeIdx = 0;
        for (let i = 1; i < items.length; i++) if (items[i]![1] > items[modeIdx]![1]) modeIdx = i;
        const mode = items[modeIdx]!;
        let others = 0;
        items.forEach((it, i) => {
          if (i !== modeIdx) others += it[1];
        });
        modes.set(ch, [mode[0], mode[1] - others]);
      } else {
        modes.set(ch, items[0]!);
      }
    }
    const total = Math.min(chunkLength * iteration, data.length);
    let consistency = 1.0;
    const threshold = 0.9;
    while (delims.size === 0 && consistency >= threshold) {
      for (const [k, v] of modes) {
        if (v[0] > 0 && v[1] > 0 && v[1] / total >= consistency && (delimiters === null || delimiters.includes(k))) {
          delims.set(k, v);
        }
      }
      consistency -= 0.01;
    }
    if (delims.size === 1) return [...delims.keys()][0]!;
    start = end;
    end += chunkLength;
  }
  if (!delims.size) return "";
  if (delims.size > 1) {
    for (const d of [",", "\t", ";", " ", ":"]) if (delims.has(d)) return d;
  }
  const items = [...delims.entries()].sort((a, b) => a[1][0] - b[1][0] || a[1][1] - b[1][1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return items[items.length - 1]![0];
}

/** csv.Sniffer().sniff(sample, delimiters).delimiter; lança CsvError se não achar. */
export function sniffDelimiter(sample: string, delimiters: string | null = null): string {
  const data = sample.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const delim = guessQuoteAndDelimiter(data, delimiters) || guessDelimiter(data, delimiters);
  if (!delim) throw new CsvError("Could not determine delimiter");
  return delim;
}

const FIELD_LIMIT = 131_072;

/** csv.reader(io.StringIO(text), delimiter=...): registros como no CPython (aspas duplas, linhas vazias = []). */
export function readCsv(text: string, delimiter: string): string[][] {
  const out: string[][] = [];
  // io.StringIO quebra as linhas só no \n (o \r fica no texto e o leitor do csv trata)
  const lines: string[] = [];
  let p = 0;
  while (p < text.length) {
    const nl = text.indexOf("\n", p);
    const end = nl < 0 ? text.length : nl + 1;
    lines.push(text.slice(p, end));
    p = end;
  }
  type State = "START_RECORD" | "START_FIELD" | "IN_FIELD" | "IN_QUOTED_FIELD" | "QUOTE_IN_QUOTED_FIELD" | "EAT_CRNL";
  let state: State = "START_RECORD";
  let fields: string[] = [];
  let field = "";
  let fieldLen = 0;
  const save = (): void => {
    fields.push(field);
    field = "";
    fieldLen = 0;
  };
  const add = (c: string): void => {
    if (fieldLen >= FIELD_LIMIT) throw new CsvError(`field larger than field limit (${FIELD_LIMIT})`);
    field += c;
    fieldLen += 1;
  };
  const EOL = "";
  const process = (c: string): void => {
    switch (state) {
      case "START_RECORD":
        if (c === EOL) break;
        if (c === "\n" || c === "\r") {
          state = "EAT_CRNL";
          break;
        }
        state = "START_FIELD";
        process(c);
        break;
      case "START_FIELD":
        if (c === "\n" || c === "\r" || c === EOL) {
          save();
          state = c === EOL ? "START_RECORD" : "EAT_CRNL";
        } else if (c === '"') {
          state = "IN_QUOTED_FIELD";
        } else if (c === delimiter) {
          save();
        } else {
          add(c);
          state = "IN_FIELD";
        }
        break;
      case "IN_FIELD":
        if (c === "\n" || c === "\r" || c === EOL) {
          save();
          state = c === EOL ? "START_RECORD" : "EAT_CRNL";
        } else if (c === delimiter) {
          save();
          state = "START_FIELD";
        } else {
          add(c);
        }
        break;
      case "IN_QUOTED_FIELD":
        if (c === EOL) break;
        if (c === '"') state = "QUOTE_IN_QUOTED_FIELD";
        else add(c);
        break;
      case "QUOTE_IN_QUOTED_FIELD":
        if (c === '"') {
          add(c);
          state = "IN_QUOTED_FIELD";
        } else if (c === delimiter) {
          save();
          state = "START_FIELD";
        } else if (c === "\n" || c === "\r" || c === EOL) {
          save();
          state = c === EOL ? "START_RECORD" : "EAT_CRNL";
        } else {
          add(c);
          state = "IN_FIELD";
        }
        break;
      case "EAT_CRNL":
        if (c === "\n" || c === "\r") break;
        if (c === EOL) {
          state = "START_RECORD";
          break;
        }
        throw new CsvError("new-line character seen in unquoted field - do you need to open the file with newline=''?");
    }
  };
  let li = 0;
  while (li < lines.length) {
    // um registro: lê linhas até voltar ao início de registro
    fields = [];
    field = "";
    fieldLen = 0;
    state = "START_RECORD";
    let ended = false;
    do {
      if (li >= lines.length) {
        if (fieldLen !== 0 || (state as State) === "IN_QUOTED_FIELD") {
          save();
          out.push(fields);
        }
        ended = true;
        break;
      }
      const line = lines[li++]!;
      for (const c of line) process(c);
      process(EOL);
    } while ((state as State) !== "START_RECORD");
    if (ended) break;
    out.push(fields);
  }
  return out;
}

/** Texto de um arquivo de planilha em texto: UTF-8 (sem BOM) ou, se não for, latin-1. */
export function decodeTable(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    let out = "";
    for (let i = 0; i < data.length; i += 8192) out += String.fromCharCode.apply(null, data.subarray(i, i + 8192) as unknown as number[]);
    return out;
  }
}

/** Linhas de um CSV/TXT como o `read_rows` do Python (separador por amostra; no máximo 50 mil linhas). */
export function readCsvRows(data: Uint8Array): string[][] {
  const text = decodeTable(data);
  const sample = clip(text, 5000);
  const semis = sample.split(";").length - 1;
  const commas = sample.split(",").length - 1;
  let delimiter = semis > commas ? ";" : ",";
  try {
    delimiter = sniffDelimiter(sample, ";,\t|");
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
  }
  return readCsv(text, delimiter).slice(0, 50_000);
}

