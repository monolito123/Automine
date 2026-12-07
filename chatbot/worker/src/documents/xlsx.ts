/**
 * Planilhas .xlsx lidas direto do zip, sem biblioteca: devolve as linhas como texto, do mesmo jeito que a versão
 * Python (openpyxl com `data_only=True`): datas viram "AAAA-MM-DDTHH:MM:SS", números o `str()` do Python
 * (int ou float), booleanos "True"/"False" e fórmulas o último valor calculado.
 *
 * A dimensão gravada no arquivo (`<dimension ref="A1:F30"/>`) completa as linhas até a última coluna, como no
 * openpyxl em modo somente leitura. Diferença proposital: dimensão errada (células fora dela, como "A1" em arquivos de
 * alguns sistemas) é ignorada em vez de cortar a planilha, que no openpyxl ficava escondida.
 */
import { pyRound } from "../util";
import { pyFloat, pyFloatRepr } from "./pyre";
import { child, children, decodeEntities, parseXml, type XmlElement } from "./xml";
import { listZip, readZipEntry, type ZipEntry } from "./zip";

const MAX_ROWS = 50_000;

// ------------------------------------------------------------------ formatos de número (openpyxl/styles/numbers.py)

const BUILTIN_FORMATS: Record<number, string> = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: '"$"#,##0_);("$"#,##0)', 6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)', 8: '"$"#,##0.00_);[Red]("$"#,##0.00)', 9: "0%", 10: "0.00%", 11: "0.00E+00",
  12: "# ?/?", 13: "# ??/??", 14: "mm-dd-yy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "m/d/yy h:mm", 37: "#,##0_);(#,##0)", 38: "#,##0_);[Red](#,##0)",
  39: "#,##0.00_);(#,##0.00)", 40: "#,##0.00_);[Red](#,##0.00)", 41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)', 43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_)_("$"* \\(#,##0.00\\)_("$"* "-"??_)_(@_)', 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0",
  48: "##0.0E+0", 49: "@",
};

const STRIP_RE = /".*?"|\[(?!hh?\]|mm?\]|ss?\])[^\]]*\]/g;
const TIMEDELTA_RE = /\[hh?\](:mm(:ss(\.0*)?)?)?|\[mm?\](:ss(\.0*)?)?|\[ss?\](\.0*)?/i;

export function isDateFormat(fmt: string | null | undefined): boolean {
  if (fmt === null || fmt === undefined) return false;
  const first = fmt.split(";")[0]!.replace(STRIP_RE, "");
  return /(?<![_\\])[dmhysDMHYS]/.test(first);
}

export function isTimedeltaFormat(fmt: string | null | undefined): boolean {
  if (fmt === null || fmt === undefined) return false;
  return TIMEDELTA_RE.test(fmt.split(";")[0]!);
}

interface Styles {
  dates: Set<number>;
  timedeltas: Set<number>;
}

function readStyles(xml: XmlElement | null): Styles {
  const dates = new Set<number>();
  const timedeltas = new Set<number>();
  if (!xml) return { dates, timedeltas };
  const custom = new Map<number, string>();
  for (const nf of children(child(xml, "numFmts"), "numFmt")) {
    const id = Number.parseInt(nf.attrs.numFmtId ?? "", 10);
    if (!Number.isNaN(id)) custom.set(id, nf.attrs.formatCode ?? "");
  }
  children(child(xml, "cellXfs"), "xf").forEach((xf, idx) => {
    const id = Number.parseInt(xf.attrs.numFmtId ?? "0", 10) || 0;
    const fmt = custom.has(id) ? custom.get(id)! : BUILTIN_FORMATS[id];
    if (isDateFormat(fmt)) dates.add(idx);
    if (isTimedeltaFormat(fmt)) timedeltas.add(idx);
  });
  return { dates, timedeltas };
}

// ------------------------------------------------------------------ valores

const WINDOWS_EPOCH = Date.UTC(1899, 11, 30);
const MAC_EPOCH = Date.UTC(1904, 0, 1);
const DAY_MS = 86_400_000;

/** divmod(x, 1) do Python para float. */
function divmod1(x: number): [number, number] {
  let mod = x % 1;
  let div = x - mod;
  if (mod) {
    if (mod < 0) {
      mod += 1;
      div -= 1;
    }
  } else {
    mod = 0;
  }
  let floordiv: number;
  if (div) {
    floordiv = Math.floor(div);
    if (div - floordiv > 0.5) floordiv += 1;
  } else {
    floordiv = 0;
  }
  return [floordiv, mod];
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

function isoDateTime(ms: number): string | null {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  if (y < 1 || y > 9999) return null;
  const micro = d.getUTCMilliseconds() * 1000;
  return (
    `${pad(y, 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:` +
    `${pad(d.getUTCSeconds())}${micro ? `.${pad(micro, 6)}` : ""}`
  );
}

function timeOfDay(ms: number): string {
  const total = Math.round(ms);
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const micro = (total % 1000) * 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)}${micro ? `.${pad(micro, 6)}` : ""}`;
}

/** str(timedelta) do Python. */
function timedeltaStr(days: number): string {
  let micro = Math.round(days * DAY_MS * 1000);
  micro = Math.round(micro / 1000) * 1000; // openpyxl arredonda para milissegundos
  const dayPart = Math.floor(micro / (DAY_MS * 1000));
  let rest = micro - dayPart * DAY_MS * 1000;
  const h = Math.floor(rest / 3_600_000_000);
  rest -= h * 3_600_000_000;
  const m = Math.floor(rest / 60_000_000);
  rest -= m * 60_000_000;
  const s = Math.floor(rest / 1_000_000);
  const us = rest - s * 1_000_000;
  const clock = `${h}:${pad(m)}:${pad(s)}${us ? `.${pad(us, 6)}` : ""}`;
  if (!dayPart) return clock;
  return `${dayPart} day${Math.abs(dayPart) === 1 ? "" : "s"}, ${clock}`;
}

/** Número de uma célula como `_cast_number` + `str()` do openpyxl/Python. */
function numberText(raw: string): { text: string; value: number } | null {
  if (raw.includes(".") || raw.includes("E") || raw.includes("e")) {
    const v = pyFloat(raw);
    if (v === null) throw new Error(`could not convert string to float: '${raw}'`);
    return { text: pyFloatRepr(v), value: v };
  }
  const t = raw.trim();
  if (!/^[+-]?\d+$/.test(t)) throw new Error(`invalid literal for int() with base 10: '${raw}'`);
  const big = BigInt(t.startsWith("+") ? t.slice(1) : t);
  return { text: big.toString(), value: Number(big) };
}

function excelDate(value: number, epoch: number, timedelta: boolean): string {
  if (timedelta) return timedeltaStr(value);
  const [day, fraction] = divmod1(value);
  const diff = pyRound(fraction * 86400 * 1000);
  if (value >= 0 && value < 1 && diff < DAY_MS) return timeOfDay(diff);
  const extra = value > 0 && value < 60 && epoch === WINDOWS_EPOCH ? 1 : 0;
  return isoDateTime(epoch + (day + extra) * DAY_MS + diff) ?? "#VALUE!";
}

function isoCell(raw: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?/.exec(raw.trim());
  if (!m) return raw;
  if (m[4] === undefined) return `${m[1]}-${m[2]}-${m[3]}`;
  const frac = m[7] ? m[7].padEnd(6, "0") : "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}${frac && Number(frac) ? `.${frac}` : ""}`;
}

// ------------------------------------------------------------------ textos compartilhados

function richText(el: XmlElement): string {
  const parts: string[] = [];
  const plain = child(el, "t");
  if (plain) parts.push(plain.text ?? "");
  for (const r of children(el, "r")) {
    const t = child(r, "t");
    if (t) parts.push(t.text ?? "");
  }
  return parts.join("");
}

function readSharedStrings(xml: XmlElement | null): string[] {
  if (!xml) return [];
  return children(xml, "si").map((si) => richText(si).replace(/x005F_/g, ""));
}

// ------------------------------------------------------------------ planilha

function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n;
}

const SHEET_TOKEN = /<(\/?)(?:[\w.-]+:)?(row|c|v|is|t|r|rPh)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function attrsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR.lastIndex = 0;
  for (let a = ATTR.exec(text); a; a = ATTR.exec(text)) {
    const name = a[1]!;
    out[name.includes(":") ? name.slice(name.indexOf(":") + 1) : name] = decodeEntities(a[2] ?? a[3] ?? "");
  }
  return out;
}

interface Ctx {
  shared: string[];
  styles: Styles;
  epoch: number;
}

function cellValue(t: string, s: number, v: string | null, inline: string | null, ctx: Ctx): string {
  if (t === "inlineStr") return inline ?? "";
  if (v === null || v === "") return "";
  if (t === "n") {
    const num = numberText(v)!;
    if (ctx.styles.dates.has(s)) return excelDate(num.value, ctx.epoch, ctx.styles.timedeltas.has(s));
    return num.text;
  }
  if (t === "s") {
    const idx = Number.parseInt(v, 10);
    const str = ctx.shared[idx];
    if (str === undefined) throw new Error("list index out of range");
    return str;
  }
  if (t === "b") return Number.parseInt(v, 10) ? "True" : "False";
  if (t === "d") return isoCell(v);
  return v; // str (fórmula de texto) e e (erro, ex.: #N/A)
}

/** Linhas de uma planilha (texto de cada célula), com linhas que faltam no arquivo como linhas vazias. */
export function sheetRows(xml: string, ctx: Ctx, limit = MAX_ROWS): string[][] {
  const rows = scanRows(xml, ctx, limit);
  // dimensão verdadeira (nenhuma célula fora dela): linhas completadas até a última coluna, como o openpyxl
  const dim = dimensionOf(xml);
  if (dim && dim[0] !== null) {
    const [maxCol, maxRow] = dim;
    const truthful = rows.every((r) => r.length <= maxCol) && (maxRow === null || rows.length <= maxRow);
    if (truthful) return rows.map((r) => (r.length < maxCol ? r.concat(new Array<string>(maxCol - r.length).fill("")) : r));
  }
  return rows;
}

function scanRows(xml: string, ctx: Ctx, limit: number): string[][] {
  const rows: string[][] = [];
  let rowCounter = 0;
  let colCounter = 0;
  let cells: [number, string][] = [];
  let cell: { col: number; t: string; s: number; v: string | null; inline: string | null } | null = null;
  let inInline = false;
  let inPhonetic = false;
  let inRow = false;
  const flushRow = (): boolean => {
    while (rows.length < rowCounter - 1) {
      rows.push([]);
      if (rows.length > limit) return false;
    }
    const width = cells.reduce((w, [c]) => Math.max(w, c), 0);
    const row = new Array<string>(width).fill("");
    for (const [c, value] of cells) if (c >= 1) row[c - 1] = value;
    rows.push(row);
    return rows.length <= limit;
  };
  SHEET_TOKEN.lastIndex = 0;
  for (let m = SHEET_TOKEN.exec(xml); m; m = SHEET_TOKEN.exec(xml)) {
    const closing = m[1] === "/";
    const tag = m[2]!;
    const selfClosing = m[4] === "/";
    if (tag === "row") {
      if (closing) {
        inRow = false;
        if (!flushRow()) break;
        continue;
      }
      const a = attrsOf(m[3] ?? "");
      if (a.r !== undefined) {
        rowCounter = rowNumber(a.r);
      } else rowCounter += 1;
      colCounter = 0;
      cells = [];
      inRow = !selfClosing;
      if (selfClosing && !flushRow()) break;
      continue;
    }
    if (!inRow) continue;
    if (tag === "c") {
      if (closing) {
        if (cell) cells.push([cell.col, cellValue(cell.t, cell.s, cell.v, cell.inline, ctx)]);
        cell = null;
        continue;
      }
      const a = attrsOf(m[3] ?? "");
      if (a.r) colCounter = colIndex(a.r);
      else colCounter += 1;
      const s = a.s ? Number.parseInt(a.s, 10) || 0 : 0;
      cell = { col: colCounter, t: a.t ?? "n", s, v: null, inline: null };
      if (selfClosing) {
        cells.push([cell.col, cellValue(cell.t, cell.s, null, null, ctx)]);
        cell = null;
      }
      continue;
    }
    if (!cell) continue;
    if (tag === "is") {
      inInline = !closing && !selfClosing;
      if (!closing && cell.inline === null) cell.inline = "";
      continue;
    }
    if (tag === "rPh") {
      inPhonetic = !closing && !selfClosing;
      continue;
    }
    if ((tag === "v" || tag === "t") && !closing && !selfClosing) {
      const end = xml.indexOf("<", SHEET_TOKEN.lastIndex);
      const raw = xml.slice(SHEET_TOKEN.lastIndex, end < 0 ? xml.length : end);
      const text = decodeEntities(raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw);
      if (tag === "v" && !inInline && cell.v === null) cell.v = text;
      else if (tag === "t" && inInline && !inPhonetic) cell.inline = (cell.inline ?? "") + text;
    }
  }
  return rows;
}

/** Número da linha como o openpyxl: int(r), senão float(r) inteiro; qualquer outra coisa é erro. */
function rowNumber(text: string): number {
  const f = pyFloat(text);
  if (f === null || !Number.isInteger(f)) throw new Error(`${text} is not a valid row number`);
  return f;
}

/** `range_boundaries` do openpyxl para o atributo ref da dimensão: [última coluna, última linha] (null se faltar). */
function dimensionOf(xml: string): [number | null, number | null] | null {
  const head = xml.slice(0, Math.max(0, xml.search(/<(?:[\w.-]+:)?sheetData[\s/>]/)) || xml.length);
  const tag = /<(?:[\w.-]+:)?dimension\b((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/.exec(head);
  if (!tag) return null;
  const ref = attrsOf(tag[1] ?? "").ref;
  if (!ref) return null;
  const m = /^\$?([A-Za-z]{1,3})?\$?(\d+)?(?::\$?([A-Za-z]{1,3})?\$?(\d+)?)?$/.exec(ref);
  if (!m || (!m[1] && !m[2])) return null;
  const maxCol = m[3] ? colIndex(m[3]) : m[1] ? colIndex(m[1]) : null;
  const maxRow = m[4] ? Number(m[4]) : m[2] ? Number(m[2]) : null;
  return [maxCol, maxRow];
}

// ------------------------------------------------------------------ pasta de trabalho

function resolveTarget(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

function relsPath(part: string): string {
  const i = part.lastIndexOf("/");
  return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`;
}

/** Linhas das três primeiras planilhas (no máximo 50 mil linhas por planilha), como o `read_rows` do Python. */
export async function readXlsxRows(data: Uint8Array, maxSheets = 3): Promise<string[][]> {
  const entries = listZip(data);
  const byName = new Map<string, ZipEntry>();
  for (const e of entries) if (!byName.has(e.filename.toLowerCase())) byName.set(e.filename.toLowerCase(), e);
  const read = async (name: string): Promise<Uint8Array | null> => {
    const e = byName.get(name.toLowerCase());
    return e ? readZipEntry(data, e) : null;
  };
  const xmlOf = async (name: string): Promise<XmlElement | null> => {
    const bytes = await read(name);
    return bytes ? parseXml(bytes) : null;
  };
  // onde está o workbook: _rels/.rels (officeDocument) ou o caminho de sempre
  let workbookPath = "xl/workbook.xml";
  const rootRels = await xmlOf("_rels/.rels");
  for (const rel of children(rootRels, "Relationship")) {
    if ((rel.attrs.Type ?? "").endsWith("/officeDocument") && rel.attrs.Target) {
      workbookPath = resolveTarget("", rel.attrs.Target);
      break;
    }
  }
  const workbook = await xmlOf(workbookPath);
  if (!workbook) throw new Error("planilha sem workbook.xml");
  const rels = new Map<string, { type: string; target: string }>();
  for (const rel of children(await xmlOf(relsPath(workbookPath)), "Relationship")) {
    rels.set(rel.attrs.Id ?? "", { type: rel.attrs.Type ?? "", target: resolveTarget(workbookPath, rel.attrs.Target ?? "") });
  }
  const relOfType = (suffix: string): string | null => {
    for (const r of rels.values()) if (r.type.endsWith(suffix)) return r.target;
    return null;
  };
  const sharedPath = relOfType("/sharedStrings");
  // date1904 é um Bool do openpyxl: só "false", "f", "0" e vazio são falsos
  const date1904 = child(workbook, "workbookPr")?.attrs.date1904;
  const ctx: Ctx = {
    shared: readSharedStrings(sharedPath ? await xmlOf(sharedPath) : null),
    styles: readStyles(await xmlOf("xl/styles.xml")), // o openpyxl só procura os estilos neste caminho
    epoch: date1904 !== undefined && date1904 !== "" && !["false", "f", "0"].includes(date1904) ? MAC_EPOCH : WINDOWS_EPOCH,
  };
  const rows: string[][] = [];
  let used = 0;
  for (const sheet of children(child(workbook, "sheets"), "sheet")) {
    if (used >= maxSheets) break;
    if (!sheet.attrs.id) continue; // o openpyxl descarta (com aviso) a planilha sem id
    const rel = rels.get(sheet.attrs.id);
    if (!rel) throw new Error(`KeyError: '${sheet.attrs.id}'`);
    const bytes = await read(rel.target);
    if (!bytes || rel.type.includes("chartsheet")) continue; // arquivo que falta e gráfico não contam
    used += 1;
    // para quando o total passa de 50 mil linhas (contando as planilhas anteriores), como o laço do Python
    const sheetLimit = MAX_ROWS - rows.length;
    const got = sheetRows(new TextDecoder("utf-8").decode(bytes), ctx, sheetLimit);
    for (const r of got) rows.push(r);
  }
  return rows;
}
