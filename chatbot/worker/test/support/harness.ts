/**
 * Robô completo em memória: conversa como se fosse o WhatsApp, com relógio controlado, consulta de CNPJ offline,
 * cadeia de assinatura de TESTE e o SQLite do Node no lugar do Durable Object. Mesmo papel do antigo
 * devtools/harness.py — os testes de conversa foram portados de lá quase linha a linha.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildServices, setupDatabase } from "../../src/app";
import type { CompanyInfo } from "../../src/cnpj";
import { loadSettings, type Settings } from "../../src/config";
import { loadSigner, signPdf } from "../../src/contracts/signing";
import type { Services } from "../../src/bot/context";
import { handleEvent } from "../../src/bot/router";
import * as jobs from "../../src/bot/jobs";
import type { Session } from "../../src/db/orm";
import { OutboxMessage } from "../../src/models";
import { newStorageKey } from "../../src/storage";
import { addDays, clock, DAY, HOUR, localDate, localToUtc, MINUTE, type DateStr, type Ts } from "../../src/timeutil";
import { onlyDigits } from "../../src/util";
import { buildPki, certPem, keyPem, makePerson, type DevPki } from "./pki";
import { NodeSql } from "./sqlite";

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
export const ADMIN = "5511900000001";
export const CLIENT_WA = "5511988887777";
export const CLIENT_CPF = "52998224725"; // CPF válido de exemplo (gerado, não pertence a ninguém)
export const CLIENT_CNPJ = "11222333000181";
/** 2 de dezembro de 2026, 10h em Brasília (13h UTC). */
export const START: Ts = Date.UTC(2026, 11, 2, 13, 0);

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".xml": "application/xml", ".csv": "text/csv", ".ofx": "application/x-ofx", ".txt": "text/plain",
  ".zip": "application/zip", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(path.join(FIXTURES, name)));
}

export function fixtureText(name: string): string {
  return readFileSync(path.join(FIXTURES, name), "utf-8");
}

/** Configuração dos testes (como o conftest.py): admin, chave de armazenamento e dados da Automine. */
export function testSettings(env: Record<string, string> = {}): Settings {
  return loadSettings({
    APP_ENV: "test",
    GATEWAY_TOKEN: "tok-teste",
    ADMIN_NUMBERS: ADMIN,
    STORAGE_KEY: newStorageKey(),
    COMPANY_CNPJ: "45723174000110",
    COMPANY_REPRESENTANTE_NOME: "Maria Automine",
    COMPANY_PIX_CHAVE: "vendas@automine.com.br",
    COMPANY_ENDERECO: "Av. Paulista, 1000 — São Paulo/SP",
    LLM_ENABLED: "0",
    MARKET_DATA: "0",
    ...env,
  });
}

/** Consulta de CNPJ de mentira (nenhuma chamada externa). */
export async function offlineLookup(cnpj: string): Promise<CompanyInfo | null> {
  const c = onlyDigits(cnpj);
  return {
    cnpj: c, razao_social: `EMPRESA TESTE ${c.slice(0, 8)} LTDA`, nome_fantasia: "Empresa Teste", cnae_codigo: "4721102",
    cnae_descricao: "Padaria e confeitaria com predominância de revenda", municipio: "São Paulo", uf: "SP",
    endereco: "Rua de Teste, 100 — São Paulo/SP", data_abertura: "2015-03-15", situacao: "ATIVA", regime: "simples",
    porte: "EPP", raw: {},
  };
}

// --------------------------------------------------------------------------- PDF "digital" de teste

const TEXT_MARK = "%AUTOMINE-TEXTO:";

function pdfEscape(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, "?").replace(/([\\()])/g, "\\$1");
}

/**
 * PDF válido com o texto numa página (Helvetica) e uma marca com o texto exato em UTF-8 — o "toMarkdown" falso dos
 * testes lê a marca, como o pdftotext do gateway leria o PDF de verdade. Simula o extrato que o portal gera.
 */
export function textPdf(text: string): Uint8Array {
  const lines = text.split("\n").slice(0, 60);
  const ops = ["BT", "/F1 7 Tf", "30 810 Td", "9 TL", ...lines.map((l) => `(${pdfEscape(l)}) Tj T*`), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(ops, "latin1")} >>\nstream\n${ops}\nendstream`,
  ];
  let out = `%PDF-1.4\n${TEXT_MARK}${Buffer.from(text, "utf-8").toString("base64")}\n`;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

/** "toMarkdown" dos testes: devolve o texto marcado por `textPdf` (outros PDFs: vazio). */
export async function fakePdfToText(data: Uint8Array): Promise<string> {
  const head = Buffer.from(data.subarray(0, Math.min(data.length, 4_000_000))).toString("latin1");
  const m = new RegExp(`${TEXT_MARK}([A-Za-z0-9+/=]+)`).exec(head);
  return m ? Buffer.from(m[1]!, "base64").toString("utf-8") : "";
}

// --------------------------------------------------------------------------- o robô

export interface Sent {
  to: string;
  text: string | null;
  filename: string | null;
  storagePath: string | null;
  isFile: boolean;
}

export function show(m: Sent): string {
  return m.isFile ? `📎 [${m.filename}]` + (m.text ? ` ${m.text}` : "") : m.text || "";
}

/** Tudo o que foi para um número, num texto só. */
export function textsTo(sent: Sent[], waId: string): string {
  return sent.filter((m) => m.to === waId).map(show).join("\n");
}

export interface SendOptions {
  data?: Uint8Array;
  filename?: string;
  mime?: string;
  kind?: string;
  selfChat?: boolean;
  pushName?: string;
  /** texto já extraído pelo gateway (pdftotext/OCR no celular) */
  pretext?: { text: string; method: "pdf" | "ocr" | "texto" | "vazio" } | null;
}

export interface HarnessOptions {
  settings?: Settings;
  env?: Record<string, string>;
  start?: Ts;
  pki?: DevPki;
  /** banco já aberto (o simulador guarda num arquivo entre execuções); padrão: em memória */
  sql?: NodeSql;
  /** consulta de CNPJ; padrão: dados fictícios, sem chamada externa */
  lookupCnpj?: (cnpj: string) => Promise<CompanyInfo | null>;
  /** início dos ids das mensagens simuladas (com o banco guardado, cada execução precisa de ids novos) */
  idPrefix?: string;
  /** fetch dos dados públicos e da IA externa; padrão: sem rede (qualquer chamada falha) */
  fetcher?: typeof fetch;
  /** binding do Workers AI (falso nos testes da conversa com IA) */
  ai?: import("../../src/app").AiLike | null;
}

/** Nos testes nada sai para a internet: quem precisa de rede passa um fetch falso. */
export const offlineFetch: typeof fetch = async (input) => {
  throw new Error(`sem rede nos testes: ${String(input instanceof Request ? input.url : input)}`);
};

export class Harness {
  history: Sent[] = [];
  private ids = 1;
  private idPrefix = "SIM";

  private constructor(
    readonly sv: Services,
    readonly sql: NodeSql,
    readonly pki: DevPki,
    public now: Ts,
  ) {}

  static async create(opts: HarnessOptions = {}): Promise<Harness> {
    const pki = opts.pki ?? (await sharedPki());
    const settings = opts.settings ?? testSettings(opts.env);
    const sql = opts.sql ?? new NodeSql();
    setupDatabase(sql);
    const sv = buildServices(settings, sql, {
      lookupCnpj: opts.lookupCnpj ?? offlineLookup, pdfToText: fakePdfToText, trust: pki.trust, ai: opts.ai ?? null,
      fetcher: opts.fetcher ?? offlineFetch,
    });
    const h = new Harness(sv, sql, pki, opts.start ?? START);
    if (opts.idPrefix) h.idPrefix = opts.idPrefix;
    clock.now = () => h.now;
    sv.state.set("gateway", "simulado");
    return h;
  }

  q<T>(fn: (s: Session) => T): T {
    return this.sv.db.sessionSync(fn);
  }

  // ------------------------------------------------------------------ conversa

  async send(waId: string, text = "", opts: SendOptions = {}): Promise<Sent[]> {
    const data = opts.data ?? null;
    let mime = opts.mime ?? null;
    if (data && !mime && opts.filename) mime = MIME[path.extname(opts.filename).toLowerCase()] ?? "application/octet-stream";
    const type = opts.kind ?? (data === null ? "text" : (mime || "").startsWith("image/") ? "image" : "document");
    const payload = {
      event: "message", id: this.nextId(), from: waId, push_name: opts.pushName ?? "Maria Silva",
      timestamp: Math.floor(this.now / 1000), self: Boolean(opts.selfChat), type,
      text: data === null ? text : "", caption: data !== null ? text : "",
      media: data !== null ? { mimetype: mime, filename: opts.filename ?? null, size: data.length } : null,
      pretext: opts.pretext ?? null,
    };
    await handleEvent(this.sv, payload, data);
    return this.outbox();
  }

  private nextId(): string {
    return `${this.idPrefix}${String(this.ids++).padStart(6, "0")}`;
  }

  sendFile(waId: string, name: string, caption = "", filename?: string): Promise<Sent[]> {
    return this.send(waId, caption, { data: fixture(name), filename: filename ?? name });
  }

  async humanReply(waId: string, text = "Oi, aqui é a equipe"): Promise<void> {
    await handleEvent(this.sv, { event: "human_reply", id: this.nextId(), from: waId, text });
  }

  /** Mensagens que o robô enviou desde a última chamada (ficam marcadas como entregues). */
  outbox(): Sent[] {
    const out = this.q((s) => {
      const rows = s.all(OutboxMessage, "sent_at IS NULL AND failed_at IS NULL ORDER BY id");
      return rows.map((row) => {
        row.sent_at = this.now;
        return {
          to: row.wa_id, text: row.text, filename: row.filename, storagePath: row.storage_path, isFile: row.kind === "document",
        };
      });
    });
    this.history.push(...out);
    return out;
  }

  fileBytes(sent: Sent): Promise<Uint8Array> {
    return this.sv.storage.get(sent.storagePath!);
  }

  // ------------------------------------------------------------------ tempo

  tick(): Promise<Record<string, unknown>> {
    return jobs.tick(this.sv);
  }

  advance(delta: { days?: number; hours?: number; minutes?: number; seconds?: number }): void {
    this.now += (delta.days ?? 0) * DAY + (delta.hours ?? 0) * HOUR + (delta.minutes ?? 0) * MINUTE + (delta.seconds ?? 0) * 1000;
  }

  goto(day: DateStr, hourLocal = 10): void {
    this.now = localToUtc(day, hourLocal);
  }

  today(): DateStr {
    return localDate(this.now);
  }

  /** Avança dia a dia até `until` (inclusive) rodando as rotinas; devolve tudo o que foi enviado. */
  async runDays(until: DateStr, hourLocal = 10): Promise<Sent[]> {
    const sent: Sent[] = [];
    let day = localDate(this.now);
    while (day < until) {
      day = addDays(day, 1);
      this.goto(day, hourLocal);
      await this.tick();
      sent.push(...this.outbox());
    }
    return sent;
  }

  // ------------------------------------------------------------------ assinatura gov.br de teste

  /** Assina o PDF como o assinador gov.br faria (assinatura incremental PAdES), com a cadeia de teste. */
  async signAs(pdf: Uint8Array, name: string, cpf: string): Promise<Uint8Array> {
    // validade a partir do relógio simulado (e não do relógio do computador)
    const person = await makePerson(this.pki.intermediate, name.toUpperCase(), cpf, {
      notBefore: this.now - DAY,
      notAfter: this.now + 365 * DAY,
    });
    const signer = await loadSigner(keyPem(person), certPem(person, this.pki.intermediate, this.pki.root), this.pki.trust);
    return signPdf(pdf, signer, { reason: "Assinado digitalmente pelo gov.br (TESTE)", location: "Brasil", fieldName: "Signature1", at: this.now });
  }
}

let pkiPromise: Promise<DevPki> | null = null;

/** A cadeia de teste é cara de gerar: uma por arquivo de teste. */
export function sharedPki(): Promise<DevPki> {
  pkiPromise ??= buildPki(START);
  return pkiPromise;
}
