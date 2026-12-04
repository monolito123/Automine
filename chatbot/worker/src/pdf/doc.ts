/**
 * Escritor de PDF mínimo e determinístico: objetos numerados, fontes TrueType embutidas (WinAnsi), Courier padrão
 * para o "PIX copia e cola", logo como Form XObject, fluxos comprimidos (FlateDecode) e tabela xref clássica — formato
 * que o assinador do gov.br e os leitores de PDF aceitam sem ressalvas e que facilita a assinatura incremental.
 */
import { FONTS, LOGO, type FontData } from "./assets.generated";
import { toWinAnsi } from "./winansi";
import { base64ToBytes } from "../util";

export type RGB = readonly [number, number, number];
export type FontKey = "regular" | "bold" | "display" | "mono";

export function rgb(hexColor: string): RGB {
  const h = hexColor.replace("#", "");
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
}

export const MM = 72 / 25.4;
export const A4: [number, number] = [595.276, 841.89];

/** Número no formato do PDF (até 3 casas, sem expoente). */
export function num(x: number): string {
  const r = Math.round(x * 1000) / 1000;
  if (r === 0) return "0";
  if (!Number.isFinite(r)) throw new Error(`número inválido no PDF: ${x}`);
  return String(r); // com 3 casas no máximo, String() nunca usa expoente nesta faixa
}

const COLOR_CACHE = new WeakMap<RGB, [string, string]>();

export function colorOp(c: RGB, stroke = false): string {
  let ops = COLOR_CACHE.get(c);
  if (!ops) {
    const v = `${num(c[0])} ${num(c[1])} ${num(c[2])}`;
    ops = [`${v} rg`, `${v} RG`];
    COLOR_CACHE.set(c, ops);
  }
  return ops[stroke ? 1 : 0];
}

/** Medidas de uma fonte (larguras em milésimos de em, por código WinAnsi). */
export class FontMetrics {
  readonly widths = new Uint16Array(256);
  private readonly ok = new Uint8Array(256);
  readonly ascent: number;
  readonly descent: number;

  constructor(readonly key: FontKey, readonly data: FontData | null) {
    if (data) {
      for (let i = 0; i < 224; i++) {
        this.widths[32 + i] = data.widths[i]!;
        this.ok[32 + i] = data.supported[i] === "1" ? 1 : 0;
      }
      this.ascent = data.ascent;
      this.descent = data.descent;
    } else {
      // Courier (fonte padrão do PDF): todos os caracteres com 600
      this.widths.fill(600);
      for (let c = 32; c < 256; c++) this.ok[c] = c === 0x7f || c === 0x81 || c === 0x8d || c === 0x8f || c === 0x90 || c === 0x9d ? 0 : 1;
      this.ascent = 629;
      this.descent = -157;
    }
  }

  supported = (code: number): boolean => this.ok[code] === 1;

  /** Texto que já está em WinAnsi e só usa caracteres desta fonte (o caso comum: português sem símbolos). */
  private direct: RegExp | null = null;

  /** Texto → WinAnsi (string de bytes) com os caracteres que esta fonte tem. */
  encode(text: string): string {
    this.direct ??= directPattern(this.ok);
    return this.direct.test(text) ? text : toWinAnsi(text, this.supported);
  }

  /** Largura em pontos de um texto já codificado, com espaçamento entre letras (em pontos). */
  measure(s: string, size: number, tracking = 0): number {
    let w = 0;
    for (let i = 0; i < s.length; i++) w += this.widths[s.charCodeAt(i)]!;
    return (w * size) / 1000 + tracking * s.length;
  }
}

/** Regex dos códigos em que Unicode e WinAnsi coincidem e que a fonte tem (mais "\n"). */
function directPattern(ok: Uint8Array): RegExp {
  const hex = (c: number): string => `\\x${c.toString(16).padStart(2, "0")}`;
  let cls = "\\n";
  let from = -1;
  for (let c = 0x20; c <= 0x100; c++) {
    const direct = c <= 0xff && ok[c] === 1 && (c < 0x7f || c >= 0xa0) && c !== 0xad;
    if (direct && from < 0) from = c;
    if (!direct && from >= 0) {
      cls += from === c - 1 ? hex(from) : `${hex(from)}-${hex(c - 1)}`;
      from = -1;
    }
  }
  return new RegExp(`^[${cls}]*$`);
}

export const METRICS: Record<FontKey, FontMetrics> = {
  regular: new FontMetrics("regular", FONTS.regular),
  bold: new FontMetrics("bold", FONTS.bold),
  display: new FontMetrics("display", FONTS.display),
  mono: new FontMetrics("mono", null),
};

export const FONT_RES: Record<FontKey, string> = { regular: "F1", bold: "F2", display: "F3", mono: "F4" };

const PDF_ESCAPE = /[()\\\x00-\x1f\x7f]/;
const PDF_ESCAPE_ALL = /[()\\\x00-\x1f\x7f]/g;

/** String literal do PDF a partir de uma string de bytes (escapa parênteses, barra e controles). */
export function pdfString(s: string): string {
  if (!PDF_ESCAPE.test(s)) return `(${s})`;
  return `(${s.replace(PDF_ESCAPE_ALL, (c) => {
    const b = c.charCodeAt(0);
    return b < 32 || b === 127 ? "\\" + b.toString(8).padStart(3, "0") : "\\" + c;
  })})`;
}

/** Texto de metadados: ASCII direto; com acentos, UTF-16BE com BOM (o que todo leitor entende). */
export function pdfTextString(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return pdfString(text);
  let hex = "<FEFF";
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return hex + ">";
}

export function pdfDate(ts: number): string {
  // horário de Brasília (sem horário de verão desde 2019)
  const d = new Date(ts - 3 * 3600_000);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `D:${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-03'00'`;
}

export function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) throw new Error("caractere fora de Latin-1 no conteúdo do PDF");
    out[i] = c;
  }
  return out;
}

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Monta os objetos e serializa com xref clássica. */
export class PdfBuilder {
  private objs: (Uint8Array | null)[] = [];

  reserve(): number {
    this.objs.push(null);
    return this.objs.length;
  }

  put(n: number, body: string | Uint8Array): void {
    this.objs[n - 1] = typeof body === "string" ? latin1Bytes(body) : body;
  }

  add(body: string | Uint8Array): number {
    const n = this.reserve();
    this.put(n, body);
    return n;
  }

  /** Corpo de objeto de fluxo; `dict` sem os delimitadores << >> e sem /Length. */
  static stream(dict: string, data: Uint8Array): Uint8Array {
    return concat([latin1Bytes(`<< ${dict}${dict ? " " : ""}/Length ${data.length} >>\nstream\n`), data, latin1Bytes("\nendstream")]);
  }

  build(root: number, info: number, id: Uint8Array): Uint8Array {
    const parts: Uint8Array[] = [latin1Bytes("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
    let offset = parts[0]!.length;
    const offsets: number[] = [];
    this.objs.forEach((body, i) => {
      if (!body) throw new Error(`objeto ${i + 1} do PDF não preenchido`);
      offsets.push(offset);
      const head = latin1Bytes(`${i + 1} 0 obj\n`);
      const tail = latin1Bytes("\nendobj\n");
      parts.push(head, body, tail);
      offset += head.length + body.length + tail.length;
    });
    const idHex = [...id].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    let xref = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) xref += `${String(o).padStart(10, "0")} 00000 n \n`;
    xref += `trailer\n<< /Size ${this.objs.length + 1} /Root ${root} 0 R /Info ${info} 0 R /ID [<${idHex}> <${idHex}>] >>\nstartxref\n${offset}\n%%EOF\n`;
    parts.push(latin1Bytes(xref));
    return concat(parts);
  }
}

export interface DocMeta {
  title: string;
  author: string;
  subject: string;
  keywords?: string;
  creator?: string;
  lang?: string;
  created: number;
  id: Uint8Array;
}

export interface PageOut {
  ops: string;
}

/** Junta as páginas num PDF completo, com as fontes efetivamente usadas e o logo. */
export async function writePdf(pages: PageOut[], meta: DocMeta, size: [number, number] = A4): Promise<Uint8Array> {
  const b = new PdfBuilder();
  const catalog = b.reserve();
  const pagesNode = b.reserve();
  const info = b.reserve();
  const used = new Set<FontKey>();
  const usesLogo = pages.some((p) => p.ops.includes("/Logo Do"));
  for (const p of pages) for (const key of Object.keys(FONT_RES) as FontKey[]) if (p.ops.includes(`/${FONT_RES[key]} `)) used.add(key);

  const fontRefs: string[] = [];
  for (const key of ["regular", "bold", "display", "mono"] as FontKey[]) {
    if (!used.has(key)) continue;
    const m = METRICS[key];
    if (!m.data) {
      const n = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
      fontRefs.push(`/${FONT_RES[key]} ${n} 0 R`);
      continue;
    }
    const d = m.data;
    const tag = { regular: "AMNRGL", bold: "AMNRBD", display: "AMUNBD", mono: "" }[key];
    const file = b.add(PdfBuilder.stream(`/Filter /FlateDecode /Length1 ${d.length1}`, base64ToBytes(d.file)));
    const desc = b.add(
      `<< /Type /FontDescriptor /FontName /${tag}+${d.name} /Flags 32 /FontBBox [${d.bbox.join(" ")}] /ItalicAngle 0 ` +
        `/Ascent ${d.ascent} /Descent ${d.descent} /CapHeight ${d.capHeight} /StemV ${d.stemV} /FontFile2 ${file} 0 R >>`,
    );
    const widths = Array.from(m.widths.slice(32, 256)).join(" ");
    const font = b.add(
      `<< /Type /Font /Subtype /TrueType /BaseFont /${tag}+${d.name} /FirstChar 32 /LastChar 255 /Widths [${widths}] ` +
        `/Encoding /WinAnsiEncoding /FontDescriptor ${desc} 0 R >>`,
    );
    fontRefs.push(`/${FONT_RES[key]} ${font} 0 R`);
  }
  let xobj = "";
  if (usesLogo) {
    const [x, y, w, h] = LOGO.viewBox as [number, number, number, number];
    const data = await deflate(latin1Bytes(LOGO.ops));
    const logo = b.add(PdfBuilder.stream(`/Type /XObject /Subtype /Form /BBox [${num(x)} ${num(y)} ${num(x + w)} ${num(y + h)}] /Filter /FlateDecode`, data));
    xobj = ` /XObject << /Logo ${logo} 0 R >>`;
  }
  const resources = b.add(`<< /Font << ${fontRefs.join(" ")} >>${xobj} /ProcSet [/PDF /Text] >>`);
  const kids: number[] = [];
  for (const p of pages) {
    const content = b.add(PdfBuilder.stream("/Filter /FlateDecode", await deflate(latin1Bytes(p.ops))));
    kids.push(b.add(`<< /Type /Page /Parent ${pagesNode} 0 R /MediaBox [0 0 ${num(size[0])} ${num(size[1])}] /Resources ${resources} 0 R /Contents ${content} 0 R >>`));
  }
  b.put(pagesNode, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  b.put(catalog, `<< /Type /Catalog /Pages ${pagesNode} 0 R${meta.lang ? ` /Lang ${pdfTextString(meta.lang)}` : ""} >>`);
  const date = pdfDate(meta.created);
  b.put(
    info,
    `<< /Title ${pdfTextString(meta.title)} /Author ${pdfTextString(meta.author)} /Subject ${pdfTextString(meta.subject)}` +
      (meta.keywords ? ` /Keywords ${pdfTextString(meta.keywords)}` : "") +
      ` /Creator ${pdfTextString(meta.creator ?? "Automine")} /Producer (Automine PDF) /CreationDate (${date}) /ModDate (${date}) >>`,
  );
  return b.build(catalog, info, meta.id);
}
