/** Recebe um arquivo do cliente, guarda cifrado, identifica o tipo e extrai os dados. */
import type { Settings } from "../config";
import { create, type Session } from "../db/orm";
import { Client, Contact, Document } from "../models";
import type { Storage } from "../storage";
import { today, utcnow, type Ts } from "../timeutil";
import { brl, clip, fmtFixed, fromUtf8, latin1, pct, pyRound, sha256Hex, sum, utf8 } from "../util";
import { classify, TEXT_EXTRACTORS, type Data } from "./extractors";
import { kindLabel } from "./kinds";
import type { LLMReader } from "./llm";
import { isNfe, parseNfe } from "./nfe";
import { pyFloatRepr, pyStrip } from "./pyre";
import { parseAcquirerStatement, parseBankRows, parseOfx, parseSales, parseStock, readRows } from "./tables";
import { extractText, type PdfConverter, type Pretext, type TextMethod } from "./text";
import { listZip, readZipEntry } from "./zip";

export const ZIP_MAX_MEMBERS = 500;
export const ZIP_MAX_MEMBER_BYTES = 15 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 150 * 1024 * 1024;
export const MIN_CONFIDENCE = 0.5;

export class Ingested {
  constructor(
    public document: Document,
    public kind: string,
    public competence: string | null,
    public summary: string,
    public needs_review: boolean,
    public duplicate = false,
  ) {}

  get label(): string {
    return kindLabel(this.kind);
  }
}

export interface IngestOptions {
  client: Client | null;
  contact: Contact | null;
  data: Uint8Array;
  filename: string;
  mime: string;
  caption?: string;
  expectedKind?: string | null;
  source?: string;
  receivedAt?: Ts | null;
  /** texto que o gateway já extraiu (pdftotext/OCR no celular ou PC) */
  pretext?: Pretext | null;
}

/** Extrato que cobre um único mês: esse mês é a competência (extratos de vários meses ficam sem). */
function singleMonth(x: Data): string | null {
  const start = x.periodo_inicio;
  const end = x.periodo_fim;
  return start && end && start.slice(0, 7) === end.slice(0, 7) ? end.slice(0, 7) : null;
}

function compLabel(comp: string | null | undefined): string {
  return comp && comp.length >= 7 ? `${comp.slice(5, 7)}/${comp.slice(0, 4)}` : "sem competência";
}

/** Um valor dentro de um f-string do Python (None, True, 3, 2.5). */
function py(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : pyFloatRepr(v);
  return String(v);
}

const truthy = (v: unknown): boolean =>
  !(v === null || v === undefined || v === false || v === 0 || v === "" || (Array.isArray(v) && !v.length) ||
    (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length));

/** Resumo de uma linha do documento lido (mostrado ao cliente e à equipe). */
export function summarize(kind: string, x: Data): string {
  const c = compLabel(x.competencia);
  if (kind === "pgdas") {
    return `PGDAS-D ${c}: receita ${brl(x.rpa)}, receita 12 meses ${brl(x.rbt12)}` + (truthy(x.valor_das) ? `, DAS ${brl(x.valor_das)}` : "");
  }
  if (kind === "das" || kind === "darf") {
    const extra = truthy(x.multa) || truthy(x.juros) ? `, multa/juros ${brl((x.multa || 0) + (x.juros || 0))}` : "";
    return `${kind.toUpperCase()} ${c}: ${brl(x.valor)}${truthy(x.pago) ? " (pago)" : ""}${extra}`;
  }
  if (kind === "nfe") {
    return `NF-e ${py(x.numero)} de ${(x.emitente || {}).nome || "-"}: ${brl(x.valor_total)}, ` +
      `${(x.itens || []).length} itens (${x.tipo === "saida" ? "venda" : "compra"})`;
  }
  if (kind === "extrato_maquininha") {
    const texts: string[] = [];
    for (const part of [x, x.online] as Data[]) {
      if (!truthy(part)) continue;
      const mods: Record<string, Data> = part.modalidades || {};
      const gross = sum(Object.values(mods).map((v) => v.bruto ?? 0));
      const fees = sum(Object.values(mods).map((v) => v.taxa ?? 0));
      const rate = gross ? ` (taxa média ${pct((fees / gross) * 100)})` : "";
      texts.push(`${py(part.adquirente)}: vendas ${brl(gross)}, taxas ${brl(fees)}${rate}`);
    }
    return "Extrato " + texts.join("; ");
  }
  if (kind === "taxas_contratadas") {
    return `Taxas contratadas ${py(x.adquirente)}: ` + Object.entries(x.taxas || {}).map(([k, v]) => `${k} ${pct(v as number | null)}`).join(", ");
  }
  if (kind === "conta_energia") return `Energia ${c}: ${brl(x.total)}` + (truthy(x.consumo_kwh) ? `, ${fmtFixed(x.consumo_kwh, 0)} kWh` : "");
  if (kind === "conta_agua") return `Água ${c}: ${brl(x.total)}` + (truthy(x.consumo_m3) ? `, ${fmtFixed(x.consumo_m3, 0)} m³` : "");
  if (kind === "conta_telecom") return `Telefonia ${c}: ${brl(x.total)}` + (truthy(x.linhas) ? `, ${py(x.linhas)} linhas` : "");
  if (kind === "folha") return `Folha ${c}: ${brl(x.total)}` + (truthy(x.pro_labore) ? ` (pró-labore ${brl(x.pro_labore)})` : "");
  if (kind === "extrato_bancario") return `Extrato ${py(x.banco)}: tarifas ${brl(x.tarifas)}` + (truthy(x.juros) ? `, juros ${brl(x.juros)}` : "");
  if (kind === "estoque") return `Estoque: ${(x.itens || []).length} itens, ${brl(x.valor_total)}`;
  if (kind === "faturamento") return `Faturamento ${c}: ${brl(x.receita)}`;
  return "documento recebido";
}

/** `data[:3000].upper()` de bytes: só as letras ASCII mudam. */
function asciiUpperHead(data: Uint8Array, n: number): string {
  return latin1(data.subarray(0, n)).replace(/[a-z]+/g, (s) => s.toUpperCase());
}

interface Reading {
  kind: string;
  extracted: Data;
  confidence: number;
  /** texto que precisou de leitura externa (gateway ou toMarkdown): guardado para reler sem refazer */
  text: { text: string; method: TextMethod } | null;
}

export class DocumentPipeline {
  constructor(
    private readonly settings: Settings,
    private readonly storage: Storage,
    private readonly llm: LLMReader | null = null,
    private readonly pdf: PdfConverter | null = null,
  ) {}

  async ingest(session: Session, opts: IngestOptions): Promise<Ingested[]> {
    const { client, contact, data } = opts;
    const name = clip(pyStrip(opts.filename || "arquivo"), 200);
    const mime = opts.mime || "";
    if (name.toLowerCase().endsWith(".zip") || mime === "application/zip" || mime === "application/x-zip-compressed") {
      return this.ingestZip(session, opts);
    }
    const digest = await sha256Hex(data);
    if (client !== null) {
      const dup = session.first(Document, "client_id = ? AND sha256 = ? AND status != 'eliminado' ORDER BY id", client.id, digest);
      if (dup !== null) return [new Ingested(dup, dup.kind, dup.competence, dup.summary || "", dup.status === "revisar", true)];
    }
    const [path] = await this.storage.put(data, "docs", "");
    const doc = session.add(create(Document, {
      client_id: client ? client.id : null, contact_id: contact ? contact.id : null, filename: name, mime, size: data.length,
      sha256: digest, storage_path: path, source: opts.source ?? "whatsapp", created_at: opts.receivedAt ?? utcnow(),
    }));
    session.flush();
    return [await this.read(session, client, doc, data, opts.caption ?? "", opts.expectedKind ?? null, opts.pretext ?? null)];
  }

  /** Lê de novo um documento guardado (por exemplo, depois que a equipe indicou o tipo certo). */
  async reprocess(session: Session, doc: Document, client: Client | null, expectedKind: string | null = null): Promise<Ingested> {
    doc.error = null;
    let pretext: Pretext | null = null;
    if (doc.text_path && this.storage.exists(doc.text_path)) {
      pretext = { text: fromUtf8(await this.storage.get(doc.text_path)), method: (doc.text_method as TextMethod) || "pdf" };
    }
    return this.read(session, client, doc, await this.storage.get(doc.storage_path), "", expectedKind, pretext);
  }

  private async read(
    session: Session, client: Client | null, doc: Document, data: Uint8Array, caption: string, expectedKind: string | null,
    pretext: Pretext | null,
  ): Promise<Ingested> {
    const name = doc.filename || "arquivo";
    let reading: Reading;
    try {
      reading = await this.extract(session, client, data, name, doc.mime || "", caption, expectedKind, pretext);
    } catch (err) {
      // arquivo estranho não pode derrubar a conversa
      console.error(`falha ao ler documento ${doc.id}:`, err);
      reading = { kind: "outro", extracted: {}, confidence: 0.0, text: null };
      doc.error = clip(err instanceof Error ? err.message : String(err), 500);
    }
    if (reading.text && pyStrip(reading.text.text) && !doc.text_path) {
      [doc.text_path] = await this.storage.put(utf8(reading.text.text), "texts", ".txt");
      doc.text_method = reading.text.method;
    }
    const { kind, extracted, confidence } = reading;
    doc.kind = kind;
    doc.extracted = extracted;
    doc.confidence = pyRound(confidence, 2);
    doc.competence = extracted.competencia || clip(extracted.data || "", 7) || singleMonth(extracted);
    const needsReview = kind === "outro" || confidence < MIN_CONFIDENCE;
    doc.status = needsReview ? "revisar" : "processado";
    doc.summary = kind !== "outro" ? summarize(kind, extracted) : `${name}: não identifiquei o conteúdo`;
    session.flush();
    return new Ingested(doc, kind, doc.competence, doc.summary, needsReview);
  }

  private async ingestZip(session: Session, opts: IngestOptions): Promise<Ingested[]> {
    const out: Ingested[] = [];
    let total = 0;
    const members = listZip(opts.data).filter((m) => !m.isDir && !m.filename.split("/").pop()!.startsWith("."));
    for (const member of members.slice(0, ZIP_MAX_MEMBERS)) {
      if (member.fileSize > ZIP_MAX_MEMBER_BYTES || member.filename.toLowerCase().endsWith(".zip")) continue;
      total += member.fileSize;
      if (total > ZIP_MAX_TOTAL_BYTES) break;
      const inner = await readZipEntry(opts.data, member);
      const innerName = member.filename.split("/").pop()!;
      const lower = innerName.toLowerCase();
      const mime = lower.endsWith(".xml") ? "application/xml" : lower.endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
      out.push(...(await this.ingest(session, { ...opts, data: inner, filename: innerName, mime, pretext: null })));
    }
    return out;
  }

  private async extract(
    session: Session, client: Client | null, data: Uint8Array, name: string, mime: string, caption: string,
    expected: string | null, pretext: Pretext | null,
  ): Promise<Reading> {
    const lower = name.toLowerCase();
    const done = (kind: string, extracted: Data, confidence: number): Reading => ({ kind, extracted, confidence, text: null });
    if ((lower.endsWith(".xml") || mime.includes("xml")) && isNfe(data)) return done("nfe", parseNfe(data, client ? client.cnpj : null), 1.0);
    if (lower.endsWith(".ofx") || asciiUpperHead(data, 3000).includes("<OFX>")) {
      const parsed = parseOfx(latin1(data), `${name} ${caption}`);
      if (parsed) return done("extrato_bancario", parsed, 0.9);
    }
    if ([".csv", ".xlsx", ".xlsm", ".txt"].some((e) => lower.endsWith(e)) || mime.includes("spreadsheet") || mime === "text/csv" ||
      mime === "text/plain") {
      const rows = await readRows(data, name);
      const hint = `${name} ${caption} ` + rows.slice(0, 15).map((r) => r.join(" ")).join(" ");
      const attempts: [string, () => Data | null, number][] = [
        ["extrato_maquininha", () => parseAcquirerStatement(rows, hint), 0.9],
        ["estoque", () => parseStock(rows, today()), 0.8],
        ["extrato_bancario", () => parseBankRows(rows, hint), 0.8],
        ["faturamento", () => parseSales(rows), 0.7],
      ];
      for (const [kind, parser, conf] of attempts) {
        const parsed = parser();
        if (parsed) return done(kind, parsed, conf);
      }
      if (!(lower.endsWith(".txt") || mime === "text/plain")) return done("outro", {}, 0.0);
      // .txt que não é planilha: segue para a leitura como texto (ex.: extrato do PGDAS copiado)
    }
    const [text, method] = await extractText(data, mime, name, { pretext, pdf: this.pdf });
    const external = method === "ocr" || (method === "pdf" && text !== "");
    let [kind] = classify(text, name, caption, expected);
    let extracted: Data = {};
    let confidence = 0.0;
    const extractor = TEXT_EXTRACTORS[kind];
    if (extractor) {
      [extracted, confidence] = extractor(text);
      if (method === "ocr") confidence *= 0.9; // foto: um pouco menos de certeza
    }
    if ((kind === "outro" || confidence < MIN_CONFIDENCE) && this.llm !== null && this.llm.available) {
      const image = mime.startsWith("image/") ? data : null;
      const result = await this.llm.readDocument(session, client ? client.id : null, text, image, image && image.length ? mime : null);
      if (result && result[2] >= 0.6 && result[0] !== "outro") {
        [kind, extracted, confidence] = result;
        extracted._lido_por_ia = true;
      }
    }
    return { kind, extracted, confidence, text: external ? { text, method } : null };
  }
}
