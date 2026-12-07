/**
 * Diagramação em fluxo para os PDFs da marca: parágrafos (justificados, com negrito e selos), títulos que não ficam
 * sozinhos no pé da página, caixas sem quebra interna, tabelas com largura automática de colunas e cabeçalho repetido,
 * quebras de página com controle de linhas órfãs/viúvas e rodapé "Página X de Y". Imita o CSS do modelo anterior
 * (WeasyPrint), sem navegador e em poucos milissegundos.
 */
import { A4, colorOp, FONT_RES, METRICS, MM, num, pdfString, type FontKey, type PageOut, type RGB } from "./doc";

export type Align = "left" | "right" | "center" | "justify";

export interface TextStyle {
  font: FontKey;
  size: number;
  color: RGB;
  /** fonte do <b> (padrão: bold; títulos em display continuam display) */
  boldFont?: FontKey;
  boldColor?: RGB;
  /** altura de linha (múltiplo do tamanho), padrão 1.45 */
  leading?: number;
  /** espaçamento entre letras, em em */
  tracking?: number;
  uppercase?: boolean;
}

export interface Badge {
  bg: RGB;
  color: RGB;
  size: number;
  padX: number;
  padY: number;
  radius: number;
}

export interface Run {
  text: string;
  bold?: boolean;
  color?: RGB;
  font?: FontKey;
  size?: number;
  badge?: Badge;
  /** espaço fixo depois do trecho (ex.: número da cláusula colado ao texto) */
  gapAfter?: number;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", "#39": "'", "#34": "\"" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML simples (<b>, <strong>, <br>) → trechos. Outras marcas são ignoradas. */
export function inline(html: string, extra: Partial<Run> = {}): Run[] {
  const runs: Run[] = [];
  let bold = 0;
  const re = /<(\/?)(b|strong|br)\b[^>]*>|<[^>]+>|([^<]+)/gi;
  for (const m of html.matchAll(re)) {
    if (m[3] !== undefined) {
      runs.push({ ...extra, text: decodeEntities(m[3]), bold: bold > 0 || extra.bold });
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      if (tag === "br") runs.push({ ...extra, text: "\n" });
      else bold += m[1] ? -1 : 1;
      if (bold < 0) bold = 0;
    }
  }
  return runs;
}

export const plain = (text: string, extra: Partial<Run> = {}): Run[] => [{ ...extra, text }];

// ------------------------------------------------------------------------------------------- linhas

/** Trecho de parágrafo com estilo resolvido e texto em WinAnsi (string de bytes, espaços já colapsados). */
interface Seg {
  text: string;
  font: FontKey;
  size: number;
  color: RGB;
  tracking: number;
  gapAfter: number;
  badge?: Badge;
  /** selo: largura total (texto, respiros e espaço depois) */
  width: number;
}

export interface Line {
  /** posições na concatenação dos trechos: [start, end) */
  start: number;
  end: number;
  /** primeiro trecho que aparece na linha */
  seg: number;
  width: number;
  spaces: number;
  height: number;
  size: number;
  font: FontKey;
  last: boolean;
}

/** Parágrafo quebrado em linhas. */
export interface Lines {
  segs: Seg[];
  offsets: number[];
  lines: Line[];
  height: number;
  badges: boolean;
}

function segsOf(runs: Run[], style: TextStyle): Seg[] {
  const segs: Seg[] = [];
  let afterSpace = true; // espaço no começo do parágrafo, da linha ou depois de outro espaço some (como no HTML)
  for (const run of runs) {
    const badge = run.badge;
    let font: FontKey = run.font ?? style.font;
    if (run.bold && !run.font) font = style.boldFont ?? (style.font === "display" ? "display" : "bold");
    const size = badge ? badge.size : run.size ?? style.size;
    const color = badge ? badge.color : run.color ?? (run.bold && style.boldColor ? style.boldColor : style.color);
    const tracking = (style.tracking ?? 0) * size;
    const gapAfter = run.gapAfter ?? 0;
    const m = METRICS[font];
    let text = m.encode(style.uppercase ? run.text.toLocaleUpperCase("pt-BR") : run.text);
    if (badge) {
      text = text.replace(/[ \n]+/g, " ").trim();
      if (!text) continue;
      segs.push({ text, font, size, color, tracking, gapAfter, badge, width: m.measure(text, size, tracking) + 2 * badge.padX + gapAfter });
      afterSpace = false;
      continue;
    }
    if (/ {2}|\n/.test(text)) text = text.replace(/ {2,}/g, " ").replace(/ ?\n ?/g, "\n");
    if (afterSpace && text.charCodeAt(0) === 32) text = text.slice(1);
    if (!text) continue;
    segs.push({ text, font, size, color, tracking, gapAfter, width: 0 });
    const last = text.charCodeAt(text.length - 1);
    afterSpace = last === 32 || last === 10;
  }
  return segs;
}

export function lineHeightOf(style: TextStyle): number {
  return style.size * (style.leading ?? 1.45);
}

/**
 * Quebra gulosa, como o navegador: corta nos espaços (que ficam pendurados no fim da linha), respeita "\n" e parte no
 * meio só a palavra que não cabe sozinha numa linha (hash, URL, PIX).
 */
export function layoutLines(runs: Run[], style: TextStyle, maxWidth: number): Lines {
  const segs = segsOf(runs, style);
  const offsets = new Array<number>(segs.length);
  const lines: Line[] = [];
  const limit = maxWidth + 0.01;
  let start = 0; // início da linha atual
  let width = 0; // largura do início da linha até aqui (com o espaço pendente)
  let spaces = 0;
  let trailing = false; // o último caractere foi espaço
  let brk = -1; // último espaço da linha (onde dá para quebrar)
  let brkWidth = 0;
  let brkSpaces = 0;
  let brkSpaceW = 0;
  let badges = false;

  const push = (end: number, w: number, sp: number, last: boolean): void => {
    lines.push({ start, end, seg: 0, width: w, spaces: sp, height: 0, size: 0, font: style.font, last });
  };
  const wrap = (pos: number): void => {
    if (brk >= 0) {
      push(brk, brkWidth, brkSpaces, false);
      width -= brkWidth + brkSpaceW;
      spaces -= brkSpaces + 1;
      start = brk + 1;
      brk = -1;
    } else {
      push(pos, width, spaces, false);
      start = pos;
      width = 0;
      spaces = 0;
    }
    trailing = false;
  };
  const fit = (pos: number, w: number): void => {
    if (pos > start && width + w > limit) {
      wrap(pos);
      if (pos > start && width + w > limit) wrap(pos); // palavra maior que a linha
    }
  };

  let pos = 0;
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si]!;
    offsets[si] = pos;
    const text = seg.text;
    if (seg.badge) {
      badges = true;
      fit(pos, seg.width);
      width += seg.width;
      trailing = false;
      pos += text.length;
      continue;
    }
    const widths = METRICS[seg.font].widths;
    const k = seg.size / 1000;
    const tr = seg.tracking;
    const lastIdx = text.length - 1;
    for (let ci = 0; ci <= lastIdx; ci++, pos++) {
      const c = text.charCodeAt(ci);
      if (c === 10) {
        if (trailing) push(brk, brkWidth, brkSpaces, true);
        else push(pos, width, spaces, true);
        start = pos + 1;
        width = 0;
        spaces = 0;
        brk = -1;
        trailing = false;
        continue;
      }
      let cw = widths[c]! * k + tr;
      if (ci === lastIdx) cw += seg.gapAfter;
      if (c === 32) {
        if (pos === start) {
          start = pos + 1;
          continue;
        }
        brk = pos;
        brkWidth = width;
        brkSpaces = spaces;
        brkSpaceW = cw;
        width += cw;
        spaces++;
        trailing = true;
        continue;
      }
      fit(pos, cw);
      width += cw;
      trailing = false;
    }
  }
  if (pos > start || !lines.length) {
    if (trailing) push(brk, brkWidth, brkSpaces, true);
    else push(pos, width, spaces, true);
  } else lines[lines.length - 1]!.last = true;

  // altura de cada linha: a do maior texto nela (selos não contam)
  const leading = style.leading ?? 1.45;
  const base = style.size * leading;
  let height = 0;
  let si = 0;
  for (const line of lines) {
    while (si < segs.length - 1 && offsets[si]! + segs[si]!.text.length <= line.start) si++;
    line.seg = si;
    let size = 0;
    let font = style.font;
    if (line.end > line.start) {
      for (let j = si; j < segs.length && offsets[j]! < line.end; j++) {
        const sg = segs[j]!;
        if (!sg.badge && sg.size > size) {
          size = sg.size;
          font = sg.font;
        }
      }
    }
    line.size = size || style.size;
    line.font = font;
    line.height = Math.max(base, line.size * leading);
    height += line.height;
  }
  return { segs, offsets, lines, height, badges };
}

/** Larguras mínima (maior palavra) e máxima (sem quebrar) de um texto — colunas automáticas das tabelas. */
function contentWidths(runs: Run[], style: TextStyle): [number, number] {
  let min = 0;
  let max = 0;
  let word = 0;
  let line = 0;
  let solid = 0; // largura da linha sem o espaço do fim
  for (const seg of segsOf(runs, style)) {
    if (seg.badge) {
      word += seg.width;
      line += seg.width;
      solid = line;
      if (word > min) min = word;
      continue;
    }
    const widths = METRICS[seg.font].widths;
    const k = seg.size / 1000;
    const text = seg.text;
    for (let ci = 0; ci < text.length; ci++) {
      const c = text.charCodeAt(ci);
      if (c === 10) {
        if (solid > max) max = solid;
        word = line = solid = 0;
        continue;
      }
      let cw = widths[c]! * k + seg.tracking;
      if (ci === text.length - 1) cw += seg.gapAfter;
      line += cw;
      if (c === 32) {
        word = 0;
        continue;
      }
      word += cw;
      solid = line;
      if (word > min) min = word;
    }
  }
  return [min, Math.max(max, solid)];
}

const round3 = (v: number): number => Math.round(v * 1000);

/**
 * Desenha as linhas [from, to) de um parágrafo, empilhadas a partir de `top` (distância do topo da página). Um único
 * bloco de texto por trecho: fonte, cor e espaçamentos só são repetidos quando mudam.
 */
function drawLines(out: string[], p: Lines, from: number, to: number, x: number, top: number, maxWidth: number, align: Align, pageH: number): number {
  let open = false;
  let font: FontKey | null = null;
  let size = 0;
  let color = "";
  let tc = Number.NaN;
  let twState = Number.NaN;
  let px = 0; // posição da linha anterior (milésimos de ponto), para o Td relativo
  let py = 0;
  let y = top;
  const begin = (X: number, Y: number): void => {
    out.push(`BT ${num(X / 1000)} ${num(Y / 1000)} Td`);
    open = true;
    font = null;
    color = "";
    tc = Number.NaN;
    twState = Number.NaN;
    px = X;
    py = Y;
  };
  const end = (): void => {
    if (open) out.push("ET");
    open = false;
  };
  for (let li = from; li < to; li++) {
    const line = p.lines[li]!;
    const lineTop = y;
    y += line.height;
    if (line.end <= line.start) continue;
    const m = METRICS[line.font];
    const contentH = (line.size * (m.ascent - m.descent)) / 1000;
    const baseline = lineTop + (line.height - contentH) / 2 + (line.size * m.ascent) / 1000;
    let x0 = x;
    let tw = 0;
    if (align === "right") x0 = x + maxWidth - line.width;
    else if (align === "center") x0 = x + (maxWidth - line.width) / 2;
    else if (align === "justify" && !line.last && line.spaces > 0) tw = (maxWidth - line.width) / line.spaces;
    const X = round3(x0);
    const Y = round3(pageH - baseline);
    if (!open) begin(X, Y);
    else {
      out.push(`${num((X - px) / 1000)} ${num((Y - py) / 1000)} Td`);
      px = X;
      py = Y;
    }
    if (tw !== twState) {
      out.push(`${num(tw)} Tw`);
      twState = tw;
    }
    let cursor = x0;
    for (let j = line.seg; j < p.segs.length; j++) {
      const off = p.offsets[j]!;
      if (off >= line.end) break;
      const seg = p.segs[j]!;
      if (seg.badge) {
        // selo: fundo arredondado e texto num bloco próprio; o texto seguinte recomeça depois dele
        end();
        const b = seg.badge;
        const textH = (seg.size * (METRICS[seg.font].ascent - METRICS[seg.font].descent)) / 1000;
        const by = pageH - baseline + (seg.size * METRICS[seg.font].descent) / 1000 - b.padY;
        out.push(`q ${colorOp(b.bg)}`, roundedRect(cursor, by, seg.width - seg.gapAfter, textH + 2 * b.padY, b.radius), "f Q");
        out.push(
          `BT ${num(cursor + b.padX)} ${num(pageH - baseline)} Td 0 Tw /${FONT_RES[seg.font]} ${num(seg.size)} Tf ${colorOp(seg.color)} ${num(seg.tracking)} Tc ${pdfString(seg.text)} Tj ET`,
        );
        cursor += seg.width;
        continue;
      }
      const a = Math.max(line.start - off, 0);
      const b = Math.min(line.end - off, seg.text.length);
      const text = a === 0 && b === seg.text.length ? seg.text : seg.text.slice(a, b);
      if (!open) {
        begin(round3(cursor), Y);
        out.push(`${num(tw)} Tw`);
        twState = tw;
      }
      if (seg.font !== font || seg.size !== size) {
        out.push(`/${FONT_RES[seg.font]} ${num(seg.size)} Tf`);
        font = seg.font;
        size = seg.size;
      }
      const c = colorOp(seg.color);
      if (c !== color) {
        out.push(c);
        color = c;
      }
      if (seg.tracking !== tc) {
        out.push(`${num(seg.tracking)} Tc`);
        tc = seg.tracking;
      }
      const gap = b === seg.text.length ? seg.gapAfter : 0;
      if (gap) out.push(`[${pdfString(text)} ${num((-gap * 1000) / seg.size)}] TJ`);
      else out.push(`${pdfString(text)} Tj`);
      if (p.badges) {
        let n = 0;
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 32) n++;
        cursor += METRICS[seg.font].measure(text, seg.size, seg.tracking) + gap + tw * n;
      }
    }
    if (p.badges) end(); // depois de um selo as posições relativas não valem mais
  }
  end();
  return y - top;
}

export function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  if (r <= 0) return `${num(x)} ${num(y)} ${num(w)} ${num(h)} re`;
  r = Math.min(r, w / 2, h / 2);
  const k = 0.5523 * r;
  return [
    `${num(x + r)} ${num(y)} m`,
    `${num(x + w - r)} ${num(y)} l`,
    `${num(x + w - r + k)} ${num(y)} ${num(x + w)} ${num(y + r - k)} ${num(x + w)} ${num(y + r)} c`,
    `${num(x + w)} ${num(y + h - r)} l`,
    `${num(x + w)} ${num(y + h - r + k)} ${num(x + w - r + k)} ${num(y + h)} ${num(x + w - r)} ${num(y + h)} c`,
    `${num(x + r)} ${num(y + h)} l`,
    `${num(x + r - k)} ${num(y + h)} ${num(x)} ${num(y + h - r + k)} ${num(x)} ${num(y + h - r)} c`,
    `${num(x)} ${num(y + r)} l`,
    `${num(x)} ${num(y + r - k)} ${num(x + r - k)} ${num(y)} ${num(x + r)} ${num(y)} c`,
    "h",
  ].join(" ");
}

// ------------------------------------------------------------------------------------------- blocos

export interface Para {
  kind: "para";
  runs: Run[];
  style: TextStyle;
  align?: Align;
  mt?: number;
  mb?: number;
  /** filete embaixo (títulos) */
  rule?: { width: number; color: RGB; gap: number };
  keepWithNext?: boolean;
}

export interface BoxBlock {
  kind: "box";
  children: Block[];
  bg?: RGB;
  leftBar?: { width: number; color: RGB };
  pad: [number, number, number, number];
  mt?: number;
  mb?: number;
}

export interface Cell {
  paras: { runs: Run[]; style: TextStyle }[];
  bg?: RGB;
  align?: Align;
  nowrap?: boolean;
  colspan?: number;
}

export interface TableBlock {
  kind: "table";
  rows: { cells: Cell[]; bg?: RGB }[];
  headerRows?: number;
  colWidths?: number[];
  border: { width: number; color: RGB };
  pad: [number, number];
  mt?: number;
  mb?: number;
}

export interface CustomBlock {
  kind: "custom";
  height: (width: number) => number;
  draw: (out: string[], x: number, top: number, width: number, pageH: number) => void;
  mt?: number;
  mb?: number;
  keepWithNext?: boolean;
}

export interface PageBreak {
  kind: "break";
}

export type Block = Para | BoxBlock | TableBlock | CustomBlock | PageBreak;

export interface FlowOptions {
  size?: [number, number];
  margin: { top: number; right: number; bottom: number; left: number };
  footer?: (page: number, total: number, out: string[], size: [number, number]) => void;
}

const ORPHANS = 2;

interface ParaLayout {
  lines: Lines;
  height: number;
}

interface TableLayout {
  cols: number[];
  rows: { height: number; cells: { x: number; w: number; paras: Lines[] }[] }[];
}

export class Flow {
  readonly size: [number, number];
  private pages: string[][] = [];
  private out: string[] = [];
  private y = 0;
  private pending = 0;
  private atTop = true;
  private forced = true;

  constructor(private readonly opts: FlowOptions) {
    this.size = opts.size ?? A4;
    this.startPage();
  }

  get left(): number {
    return this.opts.margin.left;
  }

  get width(): number {
    return this.size[0] - this.opts.margin.left - this.opts.margin.right;
  }

  private get bottom(): number {
    return this.size[1] - this.opts.margin.bottom;
  }

  private startPage(): void {
    this.out = [];
    this.pages.push(this.out);
    this.y = this.opts.margin.top;
    this.pending = 0;
    this.atTop = true;
  }

  private newPage(forced: boolean): void {
    this.startPage();
    this.forced = forced;
  }

  private gap(mt: number): number {
    if (this.atTop) return this.forced ? mt : 0;
    return Math.max(this.pending, mt);
  }

  private remaining(mt: number): number {
    return this.bottom - this.y - this.gap(mt);
  }

  add(blocks: Block[]): void {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.kind === "break") {
        this.newPage(true);
        continue;
      }
      if ((b.kind === "para" || b.kind === "custom") && b.keepWithNext) {
        const next = blocks[i + 1];
        const need = this.height(b, this.width) + (next && next.kind !== "break" ? this.minChunk(next, this.width) : 0);
        if (need > this.remaining(b.mt ?? 0) && !this.atTop) this.newPage(false);
      }
      this.place(b, this.left, this.width);
    }
  }

  /** Altura total de um bloco (sem margens externas). */
  height(b: Block, width: number): number {
    switch (b.kind) {
      case "para":
        return this.paraLayout(b, width).height;
      case "box":
        return this.boxHeight(b, width);
      case "table":
        return this.tableLayout(b, width).rows.reduce((s, r) => s + r.height, 0);
      case "custom":
        return b.height(width);
      default:
        return 0;
    }
  }

  /** Menor pedaço do bloco que precisa caber junto do título anterior. */
  private minChunk(b: Block, width: number): number {
    const mt = "mt" in b ? b.mt ?? 0 : 0;
    if (b.kind === "para") {
      const l = this.paraLayout(b, width).lines.lines;
      let h = 0;
      for (let i = 0; i < Math.min(ORPHANS, l.length); i++) h += l[i]!.height;
      return mt + h;
    }
    if (b.kind === "table") {
      const t = this.tableLayout(b, width);
      return mt + t.rows.slice(0, (b.headerRows ?? 0) + 1).reduce((s, r) => s + r.height, 0);
    }
    return mt + this.height(b, width);
  }

  private paraCache = new WeakMap<Para, { width: number; layout: ParaLayout }>();
  private tableCache = new WeakMap<TableBlock, { width: number; layout: TableLayout }>();

  private paraLayout(b: Para, width: number): ParaLayout {
    const hit = this.paraCache.get(b);
    if (hit && hit.width === width) return hit.layout;
    const layout = this.computePara(b, width);
    this.paraCache.set(b, { width, layout });
    return layout;
  }

  private computePara(b: Para, width: number): ParaLayout {
    const lines = layoutLines(b.runs, b.style, width);
    let height = lines.height;
    if (b.rule) height += b.rule.gap + b.rule.width;
    return { lines, height };
  }

  private boxHeight(b: BoxBlock, width: number): number {
    const inner = width - b.pad[1] - b.pad[3] - (b.leftBar?.width ?? 0);
    let h = 0;
    let pending = 0;
    b.children.forEach((c, i) => {
      if (c.kind === "break") return;
      const mt = "mt" in c ? c.mt ?? 0 : 0;
      h += i === 0 ? 0 : Math.max(pending, mt);
      h += this.height(c, inner);
      pending = "mb" in c ? c.mb ?? 0 : 0;
    });
    return h + b.pad[0] + b.pad[2];
  }

  private place(b: Block, x: number, width: number): void {
    if (b.kind === "break") return;
    const mt = b.mt ?? 0;
    const mb = b.mb ?? 0;
    if (b.kind === "para") {
      this.placePara(b, x, width);
    } else if (b.kind === "table") {
      this.placeTable(b, x, width);
    } else {
      const h = b.kind === "box" ? this.boxHeight(b, width) : b.height(width);
      if (h > this.remaining(mt) && !this.atTop) this.newPage(false);
      this.y += this.gap(mt);
      if (b.kind === "box") this.drawBox(b, x, width, h);
      else b.draw(this.out, x, this.y, width, this.size[1]);
      this.y += h;
    }
    this.pending = mb;
    this.atTop = false;
  }

  private placePara(b: Para, x: number, width: number): void {
    const para = this.paraLayout(b, width).lines;
    const lines = para.lines;
    const align = b.align ?? "left";
    let i = 0;
    this.y += this.gap(b.mt ?? 0);
    while (i < lines.length) {
      // quantas linhas cabem nesta página
      let room = this.bottom - this.y;
      let n = 0;
      let h = 0;
      while (i + n < lines.length && h + lines[i + n]!.height <= room + 0.01) {
        h += lines[i + n]!.height;
        n++;
      }
      const rest = lines.length - i - n;
      if (rest > 0) {
        // órfãs e viúvas
        if (n < ORPHANS && !this.atTop) n = 0;
        else if (rest < ORPHANS && n - (ORPHANS - rest) >= ORPHANS) n -= ORPHANS - rest;
      }
      if (n === 0) {
        if (this.atTop) n = 1; // linha maior que a página: desenha assim mesmo
        else {
          this.newPage(false);
          room = this.bottom - this.y;
          continue;
        }
      }
      this.y += drawLines(this.out, para, i, i + n, x, this.y, width, align, this.size[1]);
      this.atTop = false;
      i += n;
      if (i < lines.length) this.newPage(false);
    }
    if (b.rule) {
      this.y += b.rule.gap + b.rule.width / 2;
      const yy = this.size[1] - this.y;
      this.out.push(`q ${colorOp(b.rule.color, true)} ${num(b.rule.width)} w ${num(x)} ${num(yy)} m ${num(x + width)} ${num(yy)} l S Q`);
      this.y += b.rule.width / 2;
    }
  }

  private drawBox(b: BoxBlock, x: number, width: number, h: number): void {
    const top = this.y;
    const pageH = this.size[1];
    if (b.bg) this.out.push(`q ${colorOp(b.bg)} ${num(x)} ${num(pageH - top - h)} ${num(width)} ${num(h)} re f Q`);
    if (b.leftBar) this.out.push(`q ${colorOp(b.leftBar.color)} ${num(x)} ${num(pageH - top - h)} ${num(b.leftBar.width)} ${num(h)} re f Q`);
    const ix = x + (b.leftBar?.width ?? 0) + b.pad[3];
    const iw = width - b.pad[1] - b.pad[3] - (b.leftBar?.width ?? 0);
    let y = top + b.pad[0];
    let pending = 0;
    b.children.forEach((c, i) => {
      if (c.kind === "break") return;
      const mt = "mt" in c ? c.mt ?? 0 : 0;
      y += i === 0 ? 0 : Math.max(pending, mt);
      if (c.kind === "para") {
        const para = this.paraLayout(c, iw).lines;
        y += drawLines(this.out, para, 0, para.lines.length, ix, y, iw, c.align ?? "left", pageH);
      } else if (c.kind === "custom") {
        c.draw(this.out, ix, y, iw, pageH);
        y += c.height(iw);
      } else {
        throw new Error("caixa só aceita parágrafos e blocos simples");
      }
      pending = "mb" in c ? c.mb ?? 0 : 0;
    });
  }

  // ------------------------------------------------------------------------------- tabelas

  private tableLayout(b: TableBlock, width: number): TableLayout {
    const hit = this.tableCache.get(b);
    if (hit && hit.width === width) return hit.layout;
    const layout = this.computeTable(b, width);
    this.tableCache.set(b, { width, layout });
    return layout;
  }

  private computeTable(b: TableBlock, width: number): TableLayout {
    const ncols = Math.max(...b.rows.map((r) => r.cells.reduce((s, c) => s + (c.colspan ?? 1), 0)));
    const [padV, padH] = b.pad;
    let cols: number[];
    if (b.colWidths) {
      const total = b.colWidths.reduce((s, v) => s + v, 0);
      cols = b.colWidths.map((v) => (v / total) * width);
    } else {
      const minW = new Array<number>(ncols).fill(0);
      const maxW = new Array<number>(ncols).fill(0);
      for (const row of b.rows) {
        let ci = 0;
        for (const cell of row.cells) {
          const span = cell.colspan ?? 1;
          if (span === 1) {
            let mn = 0;
            let mx = 0;
            for (const p of cell.paras) {
              const [a, b] = contentWidths(p.runs, p.style);
              if (a > mn) mn = a;
              if (b > mx) mx = b;
            }
            if (cell.nowrap) mn = mx;
            minW[ci] = Math.max(minW[ci]!, mn + 2 * padH);
            maxW[ci] = Math.max(maxW[ci]!, mx + 2 * padH);
          }
          ci += span;
        }
      }
      const sumMax = maxW.reduce((s, v) => s + v, 0);
      const sumMin = minW.reduce((s, v) => s + v, 0);
      if (sumMax <= width) cols = maxW.map((v) => v + ((width - sumMax) * v) / (sumMax || 1));
      else if (sumMin >= width) cols = minW.map((v) => (v * width) / sumMin);
      else {
        const flex = sumMax - sumMin;
        cols = minW.map((v, i) => v + ((width - sumMin) * (maxW[i]! - v)) / (flex || 1));
      }
    }
    const rows = b.rows.map((row) => {
      let ci = 0;
      let x = 0;
      let height = 0;
      const cells = row.cells.map((cell) => {
        const span = cell.colspan ?? 1;
        const w = cols.slice(ci, ci + span).reduce((s, v) => s + v, 0);
        ci += span;
        const cx = x;
        x += w;
        const inner = Math.max(1, w - 2 * padH);
        const paras = cell.paras.map((p) => layoutLines(p.runs, p.style, cell.nowrap ? 1e6 : inner));
        const h = paras.reduce((s, p) => s + p.height, 0) + 2 * padV;
        height = Math.max(height, h);
        return { x: cx, w, paras };
      });
      return { height, cells };
    });
    return { cols, rows };
  }

  private placeTable(b: TableBlock, x: number, width: number): void {
    const t = this.tableLayout(b, width);
    const header = b.headerRows ?? 0;
    const firstNeed = t.rows.slice(0, header + 1).reduce((s, r) => s + r.height, 0);
    if (firstNeed > this.remaining(b.mt ?? 0) && !this.atTop) this.newPage(false);
    this.y += this.gap(b.mt ?? 0);
    const drawRow = (ri: number): void => {
      const row = t.rows[ri]!;
      const src = b.rows[ri]!;
      const pageH = this.size[1];
      const top = this.y;
      row.cells.forEach((c, ci) => {
        const cell = src.cells[ci]!;
        const bg = cell.bg ?? src.bg;
        if (bg) this.out.push(`q ${colorOp(bg)} ${num(x + c.x)} ${num(pageH - top - row.height)} ${num(c.w)} ${num(row.height)} re f Q`);
      });
      this.out.push(`q ${colorOp(b.border.color, true)} ${num(b.border.width)} w`);
      for (const c of row.cells) this.out.push(`${num(x + c.x)} ${num(pageH - top - row.height)} ${num(c.w)} ${num(row.height)} re S`);
      this.out.push("Q");
      row.cells.forEach((c, ci) => {
        const cell = src.cells[ci]!;
        let y = top + b.pad[0];
        const inner = c.w - 2 * b.pad[1];
        for (const p of c.paras) y += drawLines(this.out, p, 0, p.lines.length, x + c.x + b.pad[1], y, inner, cell.align ?? "left", pageH);
      });
      this.y += row.height;
      this.atTop = false;
    };
    for (let ri = 0; ri < t.rows.length; ri++) {
      const row = t.rows[ri]!;
      if (ri >= header && this.y + row.height > this.bottom + 0.01 && !this.atTop) {
        this.newPage(false);
        for (let h = 0; h < header; h++) drawRow(h);
      }
      drawRow(ri);
    }
  }

  finish(): PageOut[] {
    const total = this.pages.length;
    return this.pages.map((ops, i) => {
      const out = [...ops];
      this.opts.footer?.(i + 1, total, out, this.size);
      return { ops: out.join("\n") };
    });
  }
}

/** Texto solto numa posição (rodapés, cabeçalhos). */
export function textAt(out: string[], runs: Run[], style: TextStyle, x: number, top: number, width: number, align: Align, pageH: number): number {
  const p = layoutLines(runs, style, width);
  return drawLines(out, p, 0, p.lines.length, x, top, width, align, pageH);
}

export function textHeight(runs: Run[], style: TextStyle, width: number): number {
  return layoutLines(runs, style, width).height;
}

export { MM };
