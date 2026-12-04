/**
 * Leitura de PDF sem dependências: objetos, tabelas xref (clássicas e em fluxo, com fluxos de objetos), revisões
 * incrementais, assinaturas (/ByteRange) e texto das páginas (fontes simples e Type0 com ToUnicode). É o necessário
 * para conferir o contrato devolvido assinado e para acrescentar a assinatura da Automine.
 */

export class PdfName {
  constructor(readonly name: string) {}
}

export class PdfRef {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
}

export class PdfString {
  constructor(
    readonly bytes: Uint8Array,
    readonly hex = false,
  ) {}

  /** Texto (UTF-16BE com BOM ou PDFDocEncoding, que coincide com Latin-1 no que importa aqui). */
  text(): string {
    const b = this.bytes;
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      let s = "";
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!);
      return s;
    }
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
    let s = "";
    for (const x of b) s += String.fromCharCode(x);
    return s;
  }
}

export type PdfDict = Map<string, PdfValue>;

export class PdfStream {
  constructor(
    readonly dict: PdfDict,
    /** dados ainda codificados (como estão no arquivo) */
    readonly raw: Uint8Array,
  ) {}
}

export type PdfValue = null | boolean | number | PdfName | PdfRef | PdfString | PdfValue[] | PdfDict | PdfStream;

export const isDict = (v: PdfValue | undefined): v is PdfDict => v instanceof Map;
export const nameOf = (v: PdfValue | undefined): string | null => (v instanceof PdfName ? v.name : null);

export class PdfError extends Error {}

// ------------------------------------------------------------------------------------------- léxico

const WS = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of "()<>[]{}/%") DELIM[c.charCodeAt(0)] = 1;

export function latin1Of(b: Uint8Array): string {
  let s = "";
  // apply com o próprio Uint8Array: ~8x mais rápido que espalhar (...) os bytes
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192) as unknown as number[]);
  return s;
}

/** Leitor de valores PDF a partir de uma posição. `lengthOf` resolve /Length indireto dos fluxos. */
export class Parser {
  constructor(
    readonly buf: Uint8Array,
    public pos = 0,
    private readonly lengthOf?: (ref: PdfRef) => number | null,
  ) {}

  skipWs(): void {
    const b = this.buf;
    while (this.pos < b.length) {
      const c = b[this.pos]!;
      if (WS[c]) this.pos++;
      else if (c === 0x25) {
        while (this.pos < b.length && b[this.pos] !== 0x0a && b[this.pos] !== 0x0d) this.pos++;
      } else break;
    }
  }

  private regular(): string {
    const b = this.buf;
    const start = this.pos;
    while (this.pos < b.length && !WS[b[this.pos]!] && !DELIM[b[this.pos]!]) this.pos++;
    return latin1Of(b.subarray(start, this.pos));
  }

  /** Próxima palavra-chave/número sem consumir (para o "n g R"). */
  private peekInt(): number | null {
    const save = this.pos;
    this.skipWs();
    const t = this.regular();
    this.pos = save;
    return /^\d+$/.test(t) ? Number(t) : null;
  }

  keyword(): string {
    this.skipWs();
    return this.regular();
  }

  value(depth = 0): PdfValue {
    if (depth > 64) throw new PdfError("PDF aninhado demais");
    this.skipWs();
    const b = this.buf;
    if (this.pos >= b.length) throw new PdfError("fim inesperado do PDF");
    const c = b[this.pos]!;
    if (c === 0x2f) {
      this.pos++;
      return new PdfName(this.regular().replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))));
    }
    if (c === 0x28) return this.literal();
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) return this.dict(depth);
      return this.hexString();
    }
    if (c === 0x5b) {
      this.pos++;
      const arr: PdfValue[] = [];
      for (;;) {
        this.skipWs();
        if (this.pos >= b.length) throw new PdfError("vetor sem fim");
        if (b[this.pos] === 0x5d) {
          this.pos++;
          return arr;
        }
        arr.push(this.value(depth + 1));
      }
    }
    const t = this.regular();
    if (!t) {
      this.pos++;
      throw new PdfError(`caractere inesperado no PDF: ${String.fromCharCode(c)}`);
    }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) {
      if (/^\d+$/.test(t)) {
        const save = this.pos;
        const gen = this.peekInt();
        if (gen !== null) {
          this.skipWs();
          this.regular();
          if (this.keyword() === "R") return new PdfRef(Number(t), gen);
        }
        this.pos = save;
      }
      return Number(t);
    }
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    throw new PdfError(`palavra inesperada no PDF: ${t.slice(0, 20)}`);
  }

  private dict(depth: number): PdfDict | PdfStream {
    this.pos += 2;
    const d: PdfDict = new Map();
    const b = this.buf;
    for (;;) {
      this.skipWs();
      if (this.pos >= b.length) throw new PdfError("dicionário sem fim");
      if (b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e) {
        this.pos += 2;
        break;
      }
      const k = this.value(depth + 1);
      if (!(k instanceof PdfName)) throw new PdfError("chave de dicionário inválida");
      d.set(k.name, this.value(depth + 1));
    }
    // fluxo?
    const save = this.pos;
    this.skipWs();
    if (latin1Of(b.subarray(this.pos, this.pos + 6)) === "stream") {
      let p = this.pos + 6;
      if (b[p] === 0x0d) p++;
      if (b[p] === 0x0a) p++;
      const lenV = d.get("Length");
      let len = typeof lenV === "number" ? lenV : lenV instanceof PdfRef ? this.lengthOf?.(lenV) ?? null : null;
      const fits = len !== null && p + len <= b.length && /^\s*endstream/.test(latin1Of(b.subarray(p + len, p + len + 30)));
      if (!fits) {
        // /Length errado ou indireto sem resolução: procura o "endstream"
        const end = indexOf(b, "endstream", p);
        if (end < 0) throw new PdfError("fluxo sem endstream");
        let e = end;
        if (b[e - 1] === 0x0a) e--;
        if (b[e - 1] === 0x0d) e--;
        len = e - p;
      }
      const data = b.subarray(p, p + len!);
      this.pos = p + len!;
      const end = indexOf(b, "endstream", this.pos);
      if (end >= 0 && end - this.pos < 32) this.pos = end + 9;
      return new PdfStream(d, data);
    }
    this.pos = save;
    return d;
  }

  private literal(): PdfString {
    const b = this.buf;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < b.length) {
      const c = b[this.pos++]!;
      if (c === 0x5c) {
        const n = b[this.pos++]!;
        const map: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
        if (map[n] !== undefined) out.push(map[n]!);
        else if (n >= 0x30 && n <= 0x37) {
          let v = n - 0x30;
          for (let k = 0; k < 2 && b[this.pos]! >= 0x30 && b[this.pos]! <= 0x37; k++) v = v * 8 + (b[this.pos++]! - 0x30);
          out.push(v & 0xff);
        } else if (n === 0x0d) {
          if (b[this.pos] === 0x0a) this.pos++;
        } else if (n !== 0x0a) out.push(n);
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) break;
      out.push(c);
    }
    return new PdfString(Uint8Array.from(out));
  }

  private hexString(): PdfString {
    const b = this.buf;
    this.pos++;
    let hex = "";
    while (this.pos < b.length && b[this.pos] !== 0x3e) {
      const c = b[this.pos++]!;
      if (!WS[c]) hex += String.fromCharCode(c);
    }
    this.pos++;
    if (hex.length % 2) hex += "0";
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16) || 0;
    return new PdfString(out, true);
  }
}

export function indexOf(b: Uint8Array, needle: string, from = 0, to = b.length): number {
  const n0 = needle.charCodeAt(0);
  outer: for (let i = from; i <= to - needle.length; i++) {
    if (b[i] !== n0) continue;
    for (let k = 1; k < needle.length; k++) if (b[i + k] !== needle.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

export function lastIndexOf(b: Uint8Array, needle: string, before = b.length): number {
  const n0 = needle.charCodeAt(0);
  outer: for (let i = Math.min(before, b.length) - needle.length; i >= 0; i--) {
    if (b[i] !== n0) continue;
    for (let k = 1; k < needle.length; k++) if (b[i + k] !== needle.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

// ------------------------------------------------------------------------------------------- filtros

async function streamThrough(data: Uint8Array, format: "deflate" | "deflate-raw"): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  writer.write(data).catch(() => undefined);
  writer.close().catch(() => undefined);
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > 64 * 1024 * 1024) throw new PdfError("fluxo descomprimido grande demais");
    }
  } catch (exc) {
    // dados depois do fim do fluxo comprimido: fica com o que foi lido
    if (!chunks.length) throw exc;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export async function inflate(data: Uint8Array): Promise<Uint8Array> {
  try {
    return await streamThrough(data, "deflate");
  } catch {
    return streamThrough(data.subarray(2), "deflate-raw");
  }
}

function unpredict(data: Uint8Array, parms: PdfDict | null): Uint8Array {
  const predictor = Number(parms?.get("Predictor") ?? 1);
  if (predictor < 10) {
    if (predictor === 2) throw new PdfError("preditor TIFF não suportado");
    return data;
  }
  const colors = Number(parms?.get("Colors") ?? 1);
  const bpc = Number(parms?.get("BitsPerComponent") ?? 8);
  const columns = Number(parms?.get("Columns") ?? 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLen + 1)]!;
    const row = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const left = i >= bpp ? cur[i - bpp]! : 0;
      const up = prev[i]!;
      const ul = i >= bpp ? prev[i - bpp]! : 0;
      let v = row[i]!;
      if (type === 1) v += left;
      else if (type === 2) v += up;
      else if (type === 3) v += (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - ul;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - ul);
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      }
      cur[i] = v & 0xff;
    }
    prev = cur;
  }
  return out;
}

// ------------------------------------------------------------------------------------------- leitor

type XrefEntry = { type: 1; offset: number; gen: number } | { type: 2; stm: number; idx: number };

export class PdfReader {
  readonly xref = new Map<number, XrefEntry>();
  trailer: PdfDict = new Map();
  /** posição da última tabela xref (para o /Prev de uma atualização incremental) */
  startxref = -1;
  /** a tabela estava quebrada e foi refeita varrendo o arquivo */
  rebuilt = false;
  private objStms = new Map<number, Map<number, PdfValue>>();
  private cache = new Map<number, PdfValue>();

  private constructor(readonly buf: Uint8Array) {}

  static async open(buf: Uint8Array): Promise<PdfReader> {
    const r = new PdfReader(buf);
    try {
      const sx = lastIndexOf(buf, "startxref");
      if (sx < 0) throw new PdfError("sem startxref");
      const p = new Parser(buf, sx + 9);
      r.startxref = Number(p.keyword());
      if (!Number.isFinite(r.startxref)) throw new PdfError("startxref inválido");
      await r.loadXref(r.startxref, new Set());
      if (!r.trailer.get("Root")) throw new PdfError("sem /Root");
    } catch {
      r.rebuild();
    }
    return r;
  }

  private lengthOf = (ref: PdfRef): number | null => {
    const e = this.xref.get(ref.num);
    if (!e || e.type !== 1) return null;
    try {
      const p = new Parser(this.buf, e.offset);
      p.keyword();
      p.keyword();
      p.keyword();
      const v = p.value();
      return typeof v === "number" ? v : null;
    } catch {
      return null;
    }
  };

  private async loadXref(offset: number, seen: Set<number>): Promise<void> {
    if (seen.has(offset) || seen.size > 64) return;
    seen.add(offset);
    const p = new Parser(this.buf, offset, this.lengthOf);
    p.skipWs();
    let trailer: PdfDict;
    if (latin1Of(this.buf.subarray(p.pos, p.pos + 4)) === "xref") {
      p.pos += 4;
      for (;;) {
        const t = p.keyword();
        if (t === "trailer") break;
        const start = Number(t);
        const count = Number(p.keyword());
        if (!Number.isInteger(start) || !Number.isInteger(count)) throw new PdfError("xref inválida");
        for (let i = 0; i < count; i++) {
          const off = Number(p.keyword());
          const gen = Number(p.keyword());
          const kind = p.keyword();
          const num = start + i;
          if (kind === "n" && !this.xref.has(num) && off > 0) this.xref.set(num, { type: 1, offset: off, gen });
          else if (kind === "f" && !this.xref.has(num)) this.xref.set(num, { type: 1, offset: -1, gen });
        }
      }
      const t = p.value();
      if (!isDict(t)) throw new PdfError("trailer inválido");
      trailer = t;
      const stm = trailer.get("XRefStm");
      if (typeof stm === "number") await this.loadXref(stm, seen);
    } else {
      p.keyword();
      p.keyword();
      if (p.keyword() !== "obj") throw new PdfError("xref não encontrada");
      const s = p.value();
      if (!(s instanceof PdfStream) || nameOf(s.dict.get("Type")) !== "XRef") throw new PdfError("xref em fluxo inválida");
      trailer = s.dict;
      const data = await this.decode(s);
      if (!data) throw new PdfError("xref em fluxo ilegível");
      const w = (s.dict.get("W") as number[]).map(Number);
      const size = Number(s.dict.get("Size"));
      const index = (s.dict.get("Index") as number[] | undefined)?.map(Number) ?? [0, size];
      const rowLen = w[0]! + w[1]! + w[2]!;
      let pos = 0;
      const field = (n: number, def: number): number => {
        if (!n) return def;
        let v = 0;
        for (let i = 0; i < n; i++) v = v * 256 + data[pos++]!;
        return v;
      };
      for (let k = 0; k + 1 < index.length; k += 2) {
        for (let i = 0; i < index[k + 1]!; i++) {
          if (pos + rowLen > data.length) break;
          const type = field(w[0]!, 1);
          const f2 = field(w[1]!, 0);
          const f3 = field(w[2]!, 0);
          const num = index[k]! + i;
          if (this.xref.has(num)) continue;
          if (type === 1) this.xref.set(num, { type: 1, offset: f2, gen: f3 });
          else if (type === 2) this.xref.set(num, { type: 2, stm: f2, idx: f3 });
          else this.xref.set(num, { type: 1, offset: -1, gen: f3 });
        }
      }
    }
    for (const [k, v] of trailer) if (!this.trailer.has(k)) this.trailer.set(k, v);
    const prev = trailer.get("Prev");
    if (typeof prev === "number") await this.loadXref(prev, seen);
  }

  /** Refaz a tabela varrendo o arquivo (última definição de cada objeto vale). */
  private rebuild(): void {
    this.rebuilt = true;
    this.xref.clear();
    const s = latin1Of(this.buf);
    for (const m of s.matchAll(/(?<![\d])(\d+)\s+(\d+)\s+obj\b/g)) this.xref.set(Number(m[1]), { type: 1, offset: m.index!, gen: Number(m[2]) });
    for (const m of s.matchAll(/trailer\s*<</g)) {
      try {
        const t = new Parser(this.buf, m.index! + 7).value();
        if (isDict(t)) for (const [k, v] of t) this.trailer.set(k, v);
      } catch {
        // trailer quebrado: segue
      }
    }
    if (!this.trailer.get("Root")) {
      const m = /(\d+)\s+(\d+)\s+obj\s*<<[^>]*\/Type\s*\/Catalog/.exec(s);
      if (m) this.trailer.set("Root", new PdfRef(Number(m[1]), Number(m[2])));
    }
  }

  async get(num: number): Promise<PdfValue> {
    if (this.cache.has(num)) return this.cache.get(num)!;
    const e = this.xref.get(num);
    let v: PdfValue = null;
    if (e?.type === 1 && e.offset >= 0) {
      try {
        const p = new Parser(this.buf, e.offset, this.lengthOf);
        const n = Number(p.keyword());
        p.keyword();
        if (p.keyword() === "obj" && n === num) v = p.value();
      } catch {
        v = null;
      }
    } else if (e?.type === 2) {
      v = (await this.objStm(e.stm))?.get(num) ?? null;
    }
    this.cache.set(num, v);
    return v;
  }

  private async objStm(num: number): Promise<Map<number, PdfValue> | null> {
    if (this.objStms.has(num)) return this.objStms.get(num)!;
    const out = new Map<number, PdfValue>();
    this.objStms.set(num, out);
    const s = await this.get(num);
    if (!(s instanceof PdfStream)) return out;
    const data = await this.decode(s);
    if (!data) return out;
    const n = Number(s.dict.get("N"));
    const first = Number(s.dict.get("First"));
    const head = new Parser(data, 0);
    const pairs: [number, number][] = [];
    for (let i = 0; i < n; i++) pairs.push([Number(head.keyword()), Number(head.keyword())]);
    for (const [objNum, off] of pairs) {
      try {
        out.set(objNum, new Parser(data, first + off).value());
      } catch {
        // objeto ilegível: fica de fora
      }
    }
    return out;
  }

  async resolve(v: PdfValue | undefined, depth = 0): Promise<PdfValue> {
    if (v instanceof PdfRef) return depth > 16 ? null : this.resolve(await this.get(v.num), depth + 1);
    return v ?? null;
  }

  async dict(v: PdfValue | undefined): Promise<PdfDict | null> {
    const r = await this.resolve(v);
    if (r instanceof PdfStream) return r.dict;
    return isDict(r) ? r : null;
  }

  /** Dados decodificados do fluxo (só FlateDecode e sem filtro; outros → null). */
  async decode(s: PdfStream): Promise<Uint8Array | null> {
    const f = await this.resolve(s.dict.get("Filter"));
    const filters = (Array.isArray(f) ? f : f ? [f] : []).map(nameOf);
    const pr = await this.resolve(s.dict.get("DecodeParms"));
    const parmsList = Array.isArray(pr) ? pr : [pr];
    let data = s.raw;
    for (let i = 0; i < filters.length; i++) {
      const name = filters[i];
      if (name !== "FlateDecode" && name !== "Fl") return null;
      try {
        data = await inflate(data);
        const parms = parmsList[i];
        data = unpredict(data, isDict(parms ?? undefined) ? (parms as PdfDict) : null);
      } catch {
        return null;
      }
    }
    return data;
  }

  async catalog(): Promise<PdfDict | null> {
    return this.dict(this.trailer.get("Root"));
  }

  /** Páginas em ordem, com /Resources herdado. */
  async pages(): Promise<{ ref: PdfRef | null; dict: PdfDict; resources: PdfDict | null }[]> {
    const out: { ref: PdfRef | null; dict: PdfDict; resources: PdfDict | null }[] = [];
    const cat = await this.catalog();
    const walk = async (v: PdfValue | undefined, inherited: PdfDict | null, depth: number): Promise<void> => {
      if (depth > 32 || out.length > 5000) return;
      const d = await this.dict(v);
      if (!d) return;
      const res = (await this.dict(d.get("Resources"))) ?? inherited;
      const kids = await this.resolve(d.get("Kids"));
      if (Array.isArray(kids) && nameOf(d.get("Type")) !== "Page") {
        for (const k of kids) await walk(k, res, depth + 1);
      } else out.push({ ref: v instanceof PdfRef ? v : null, dict: d, resources: res });
    };
    await walk(cat?.get("Pages"), null, 0);
    return out;
  }
}

// ------------------------------------------------------------------------------------------- texto

const WIN_ANSI_HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

type Decoder = (bytes: Uint8Array) => string | null;

function winAnsiDecoder(): Decoder {
  return (bytes) => {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(WIN_ANSI_HIGH[b] ?? b);
    return s;
  };
}

/** CMap ToUnicode (bfchar/bfrange) → decodificador; o tamanho dos códigos vem do codespacerange. */
function cmapDecoder(cmap: string): Decoder | null {
  const map = new Map<string, string>();
  const hexToStr = (h: string): string => {
    let s = "";
    for (let i = 0; i + 3 < h.length + 1; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4).padEnd(4, "0"), 16));
    return s;
  };
  let codeLen = 0;
  for (const m of cmap.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const r of m[1]!.matchAll(/<([0-9a-fA-F]+)>/g)) codeLen = Math.max(codeLen, r[1]!.length / 2);
  }
  for (const m of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const r of m[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) {
      map.set(r[1]!.toLowerCase(), hexToStr(r[2]!));
      codeLen ||= r[1]!.length / 2;
    }
  }
  for (const m of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of m[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(r[1]!, 16);
      const hi = parseInt(r[2]!, 16);
      const width = r[1]!.length;
      codeLen ||= width / 2;
      if (hi - lo > 65536) continue;
      if (r[3]!.startsWith("[")) {
        const items = [...r[3]!.matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => hexToStr(x[1]!));
        items.forEach((s, i) => map.set((lo + i).toString(16).padStart(width, "0"), s));
      } else {
        const base = r[3]!.slice(1, -1);
        const head = base.slice(0, -4);
        const last = parseInt(base.slice(-4) || "0", 16);
        for (let c = lo; c <= hi; c++) map.set(c.toString(16).padStart(width, "0"), hexToStr(head) + String.fromCharCode(last + (c - lo)));
      }
    }
  }
  if (!map.size || !codeLen) return null;
  return (bytes) => {
    let s = "";
    for (let i = 0; i + codeLen <= bytes.length; i += codeLen) {
      let h = "";
      for (let k = 0; k < codeLen; k++) h += bytes[i + k]!.toString(16).padStart(2, "0");
      const t = map.get(h);
      if (t === undefined) return null;
      s += t;
    }
    return s;
  };
}

async function fontDecoder(reader: PdfReader, fontRef: PdfValue | undefined): Promise<Decoder | null> {
  const font = await reader.dict(fontRef);
  if (!font) return null;
  const tu = await reader.resolve(font.get("ToUnicode"));
  if (tu instanceof PdfStream) {
    const data = await reader.decode(tu);
    const dec = data ? cmapDecoder(latin1Of(data)) : null;
    if (dec) return dec;
  }
  const subtype = nameOf(font.get("Subtype"));
  if (subtype === "Type0") return null;
  const enc = await reader.resolve(font.get("Encoding"));
  const encName = nameOf(enc ?? undefined);
  if (encName === "WinAnsiEncoding" || (!enc && (subtype === "TrueType" || subtype === "Type1"))) return winAnsiDecoder();
  return null;
}

/** Tokens de um fluxo de conteúdo: operandos e operadores (imagens embutidas são puladas). */
function* contentTokens(data: Uint8Array): Generator<{ op: string; args: PdfValue[] }> {
  const p = new Parser(data, 0);
  let args: PdfValue[] = [];
  while (p.pos < data.length) {
    p.skipWs();
    if (p.pos >= data.length) break;
    const c = data[p.pos]!;
    const isOperand = c === 0x2f || c === 0x28 || c === 0x3c || c === 0x5b || c === 0x2b || c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39);
    if (isOperand) {
      try {
        args.push(p.value());
      } catch {
        p.pos++;
      }
      continue;
    }
    if (c === 0x5d || c === 0x3e || c === 0x7b || c === 0x7d || c === 0x29) {
      p.pos++;
      continue;
    }
    const op = p.keyword();
    if (!op) {
      p.pos++;
      continue;
    }
    if (op === "BI") {
      const id = indexOf(data, "ID", p.pos);
      const ei = id < 0 ? -1 : indexOf(data, "EI", id + 3);
      p.pos = ei < 0 ? data.length : ei + 2;
      args = [];
      continue;
    }
    if (op === "true" || op === "false" || op === "null") {
      args.push(op === "true" ? true : op === "false" ? false : null);
      continue;
    }
    yield { op, args };
    args = [];
  }
}

/**
 * Texto de cada página, na ordem do conteúdo. `ok` falso quando alguma fonte ou fluxo não pôde ser lido (o texto
 * fica incompleto e não serve para comparar).
 */
export async function pageTexts(reader: PdfReader): Promise<{ texts: string[]; ok: boolean }> {
  const texts: string[] = [];
  let ok = true;
  for (const page of await reader.pages()) {
    const fonts = (await reader.dict(page.resources?.get("Font"))) ?? new Map<string, PdfValue>();
    const decoders = new Map<string, Decoder | null>();
    const contents = await reader.resolve(page.dict.get("Contents"));
    const streams = Array.isArray(contents) ? contents : [contents];
    const parts: Uint8Array[] = [];
    for (const s of streams) {
      const st = await reader.resolve(s);
      if (!(st instanceof PdfStream)) continue;
      const d = await reader.decode(st);
      if (!d) {
        ok = false;
        continue;
      }
      parts.push(d, Uint8Array.of(0x0a));
    }
    let total = 0;
    for (const x of parts) total += x.length;
    const data = new Uint8Array(total);
    let o = 0;
    for (const x of parts) {
      data.set(x, o);
      o += x.length;
    }
    let text = "";
    let dec: Decoder | null = null;
    const show = (v: PdfValue): void => {
      if (!(v instanceof PdfString)) return;
      const t = dec ? dec(v.bytes) : null;
      if (t === null) ok = false;
      else text += t;
    };
    for (const { op, args } of contentTokens(data)) {
      if (op === "Tf") {
        const name = nameOf(args[0]);
        if (name !== null) {
          if (!decoders.has(name)) decoders.set(name, await fontDecoder(reader, fonts.get(name)));
          dec = decoders.get(name) ?? null;
        }
      } else if (op === "Tj" || op === "'") show(args[0] ?? null);
      else if (op === '"') show(args[2] ?? null);
      else if (op === "TJ") {
        const arr = args[0];
        if (Array.isArray(arr)) for (const v of arr) show(v);
      } else if (op === "Td" || op === "TD" || op === "T*" || op === "Tm" || op === "BT" || op === "ET") text += " ";
    }
    texts.push(text);
  }
  return { texts, ok };
}

// ------------------------------------------------------------------------------------------- assinaturas

export interface PdfSignature {
  byteRange: [number, number, number, number];
  /** CMS em DER (zeros de preenchimento no fim são inofensivos) */
  cms: Uint8Array;
  /** fim do trecho coberto (c + d) */
  coveredEnd: number;
  objNum: number | null;
  fieldName: string;
  /** horário declarado no /M (ms) */
  signedAt: number | null;
  subFilter: string;
}

/** Data no formato PDF ("D:AAAAMMDDHHmmSS+HH'mm'") → ms UTC. */
export function parsePdfDate(s: string): number | null {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(Z|[+-])?(\d{2})?'?(\d{2})?'?/.exec(s.trim());
  if (!m) return null;
  let t = Date.UTC(Number(m[1]), Number(m[2] ?? "01") - 1, Number(m[3] ?? "01"), Number(m[4] ?? "0"), Number(m[5] ?? "0"), Number(m[6] ?? "0"));
  if (m[7] === "+" || m[7] === "-") t -= (m[7] === "+" ? 1 : -1) * (Number(m[8] ?? "0") * 60 + Number(m[9] ?? "0")) * 60_000;
  return Number.isFinite(t) ? t : null;
}

function hexToBytesLoose(hex: string): Uint8Array {
  const h = hex.replace(/[^0-9a-fA-F]/g, "");
  const out = new Uint8Array(Math.floor(h.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Texto da string PDF (literal ou hexadecimal, com escapes) que vem depois de /`key` num trecho de dicionário. */
function stringAfter(dictText: string, key: string): string | null {
  const m = new RegExp(`/${key}\\s*([(<])(?!<)`).exec(dictText);
  if (!m) return null;
  try {
    const at = m.index + m[0].length - 1;
    const v = new Parser(Uint8Array.from(dictText.slice(at, at + 4096), (ch) => ch.charCodeAt(0) & 0xff), 0).value();
    return v instanceof PdfString ? v.text() : null;
  } catch {
    return null;
  }
}

/**
 * Assinaturas do arquivo, achadas pelo /ByteRange (o dicionário de assinatura nunca fica comprimido, porque o
 * intervalo aponta para os bytes do /Contents no arquivo).
 */
export function findSignatures(buf: Uint8Array): PdfSignature[] {
  const s = latin1Of(buf);
  const out: PdfSignature[] = [];
  const seen = new Set<string>();
  for (const m of s.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)) {
    const br = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
    const [a, b, c, d] = br;
    if (a !== 0 || b <= 0 || c <= b || c + d > buf.length || buf[b] !== 0x3c || buf[c - 1] !== 0x3e) continue;
    const key = br.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    // dicionário da assinatura: do "N G obj" anterior até o "endobj" seguinte
    const before = s.lastIndexOf(" obj", m.index);
    const head = /(\d+)\s+(\d+)\s+obj\s*$/.exec(s.slice(Math.max(0, before - 30), before + 4));
    const objNum = head ? Number(head[1]) : null;
    const objStart = head ? before : Math.max(0, m.index! - 2000);
    const endobj = s.indexOf("endobj", c);
    const dictText = s.slice(objStart, b) + s.slice(c, endobj < 0 ? Math.min(s.length, c + 2000) : endobj);
    const mDate = stringAfter(dictText, "M");
    const sub = /\/SubFilter\s*\/([^\s/<>[\]()]+)/.exec(dictText);
    let fieldName = "";
    if (objNum !== null) {
      const fm = new RegExp(`/V\\s+${objNum}\\s+\\d+\\s+R`).exec(s);
      if (fm) {
        const start = s.lastIndexOf("obj", fm.index);
        const end = s.indexOf("endobj", fm.index);
        const fieldText = s.slice(start < 0 ? 0 : start, end < 0 ? fm.index + 500 : end);
        fieldName = stringAfter(fieldText, "T") ?? "";
      }
    }
    out.push({
      byteRange: br,
      cms: hexToBytesLoose(s.slice(b + 1, c - 1)),
      coveredEnd: c + d,
      objNum,
      fieldName,
      signedAt: mDate ? parsePdfDate(mDate) : null,
      subFilter: sub ? sub[1]! : "",
    });
  }
  return out.sort((x, y) => x.coveredEnd - y.coveredEnd);
}

/** Fim de cada revisão (depois do "%%EOF" e da quebra de linha). */
export function revisionEnds(buf: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = indexOf(buf, "%%EOF"); i >= 0; i = indexOf(buf, "%%EOF", i + 5)) {
    let e = i + 5;
    if (buf[e] === 0x0d) e++;
    if (buf[e] === 0x0a) e++;
    out.push(e);
  }
  return out;
}

export type Coverage = "ENTIRE_FILE" | "ENTIRE_REVISION" | "UNCLEAR";

export function coverageOf(sig: PdfSignature, buf: Uint8Array): Coverage {
  let len = buf.length;
  while (len > sig.coveredEnd && WS[buf[len - 1]!]) len--;
  if (sig.coveredEnd >= len) return "ENTIRE_FILE";
  return revisionEnds(buf).some((e) => Math.abs(e - sig.coveredEnd) <= 2) ? "ENTIRE_REVISION" : "UNCLEAR";
}

// ------------------------------------------------------------------------------- alterações posteriores

export type Modification = "NONE" | "FORM_FILLING" | "OTHER";

function sameValue(a: PdfValue | undefined, b: PdfValue | undefined): boolean {
  if (a instanceof PdfRef && b instanceof PdfRef) return a.num === b.num && a.gen === b.gen;
  if (a instanceof PdfName && b instanceof PdfName) return a.name === b.name;
  if (typeof a === "number" || typeof a === "boolean" || a === null || a === undefined) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isDict(a) && isDict(b)) return a.size === b.size && [...a].every(([k, v]) => sameValue(v, b.get(k)));
  if (a instanceof PdfString && b instanceof PdfString) return a.bytes.length === b.bytes.length && a.bytes.every((x, i) => x === b.bytes[i]);
  return false;
}

/**
 * O que mudou no arquivo depois de `from` (fim do trecho assinado): só assinaturas, campos, aparências, dados de
 * validação (DSS) e metadados → FORM_FILLING; conteúdo de página, árvore de páginas ou outros objetos → OTHER.
 * Aproxima a análise de diferenças do pyHanko pelo lado conservador (na dúvida, revisão manual).
 */
export async function modificationAfter(buf: Uint8Array, from: number): Promise<Modification> {
  const tail = buf.subarray(from);
  if (!/\d+\s+\d+\s+obj\b/.test(latin1Of(tail))) return "NONE";
  const before = await PdfReader.open(buf.subarray(0, from));
  const after = await PdfReader.open(buf);
  const s = latin1Of(buf);
  const re = /(?<![\d])(\d+)\s+(\d+)\s+obj\b/g;
  re.lastIndex = from;
  const changed: [number, PdfValue][] = [];
  for (let m = re.exec(s); m; m = re.exec(s)) {
    try {
      const p = new Parser(buf, m.index);
      p.keyword();
      p.keyword();
      p.keyword();
      changed.push([Number(m[1]), p.value()]);
    } catch {
      return "OTHER";
    }
  }
  const objStmObjects: [number, PdfValue][] = [];
  for (const [, v] of changed) {
    if (v instanceof PdfStream && nameOf(v.dict.get("Type")) === "ObjStm") {
      const data = await after.decode(v);
      if (!data) return "OTHER";
      const n = Number(v.dict.get("N"));
      const first = Number(v.dict.get("First"));
      const head = new Parser(data, 0);
      for (let i = 0; i < n; i++) {
        const objNum = Number(head.keyword());
        const off = Number(head.keyword());
        try {
          objStmObjects.push([objNum, new Parser(data, first + off).value()]);
        } catch {
          return "OTHER";
        }
      }
    }
  }
  for (const [num, v] of [...changed, ...objStmObjects]) {
    const existed = before.xref.has(num) && (before.xref.get(num) as { offset?: number }).offset !== -1;
    const old = existed ? await before.get(num) : undefined;
    const d = v instanceof PdfStream ? v.dict : isDict(v) ? v : null;
    const type = nameOf(d?.get("Type"));
    if (v instanceof PdfStream) {
      if (type === "XRef" || type === "ObjStm" || type === "Metadata") continue;
      if (!existed) continue; // fluxo novo (aparência, dados de validação): só conta se for referenciado por algo alterado
      return "OTHER";
    }
    if (!d) {
      if (!existed) continue;
      // vetor reescrito: aceita só acréscimos (/Annots, /Fields)
      if (Array.isArray(v) && Array.isArray(old) && old.every((x, i) => sameValue(x, v[i]))) continue;
      return "OTHER";
    }
    if (type === "Sig" || type === "DocTimeStamp" || d.has("ByteRange")) continue;
    if (nameOf(d.get("FT")) === "Sig" || nameOf(d.get("Subtype")) === "Widget") continue;
    if (type === "DSS" || type === "VRI" || d.has("Certs") || d.has("OCSPs") || d.has("CRLs")) continue;
    if (type === "Font" || type === "FontDescriptor" || type === "Encoding" || type === "XObject") continue;
    if (d.has("Fields") && !type) continue;
    if (!type && (d.has("Producer") || d.has("ModDate") || d.has("CreationDate"))) continue;
    if (type === "Catalog") {
      const oldD = isDict(old ?? undefined) ? (old as PdfDict) : null;
      if (!oldD || sameValue(oldD.get("Pages"), d.get("Pages"))) continue;
      return "OTHER";
    }
    if (type === "Page") {
      const oldD = isDict(old ?? undefined) ? (old as PdfDict) : null;
      if (!existed || !oldD) return "OTHER";
      const same = ["Contents", "MediaBox", "CropBox", "Resources", "Parent", "Rotate"].every((k) => sameValue(oldD.get(k), d.get(k)));
      if (same) continue;
      return "OTHER";
    }
    if (type === "Annot") continue; // anotações (comentários) não mudam o texto do contrato
    if (!existed) continue;
    return "OTHER";
  }
  return "FORM_FILLING";
}
