/** Serviços compartilhados pelo atendimento e o evento de entrada vindo do gateway. */
import { lookupCnpj, type CnpjLookup } from "../cnpj";
import { isAdminNumber, type Settings } from "../config";
import { DEFAULT_TRUST, type TrustStore } from "../crypto/trust";
import type { Database } from "../db/orm";
import type { Sql } from "../db/sql";
import type { LLMReader } from "../documents/llm";
import type { DocumentPipeline } from "../documents/pipeline";
import type { PdfConverter, Pretext } from "../documents/text";
import type { Storage } from "../storage";
import { localDate, localParts, utcnow, type DateStr, type LocalParts, type Ts } from "../timeutil";
import { base64ToBytes } from "../util";

/**
 * Estado do processo que precisa sobreviver à hibernação do Durable Object (conexão do gateway, número do robô,
 * último sinal do monitor). Fica na tabela `kv` com o prefixo "state:"; sem banco, só em memória.
 */
export class KvState {
  private readonly cache = new Map<string, unknown>();
  private loaded = false;

  constructor(private readonly sql: Sql | null = null) {}

  private load(): void {
    if (this.loaded || !this.sql) return;
    for (const row of this.sql.all<{ key: string; value: string }>("SELECT key, value FROM kv WHERE key LIKE 'state:%'")) {
      try {
        this.cache.set(row.key.slice(6), JSON.parse(row.value));
      } catch {
        // valor antigo ilegível: ignora
      }
    }
    this.loaded = true;
  }

  get<T = unknown>(key: string): T | undefined {
    this.load();
    return this.cache.get(key) as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.load();
    if (value === undefined) return this.delete(key);
    this.cache.set(key, value);
    this.sql?.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `state:${key}`, JSON.stringify(value));
  }

  delete(key: string): void {
    this.load();
    this.cache.delete(key);
    this.sql?.run("DELETE FROM kv WHERE key = ?", `state:${key}`);
  }

  /** Esquece o cache (outro processo pode ter gravado; usado nos testes). */
  reload(): void {
    this.cache.clear();
    this.loaded = false;
  }
}

export interface ServicesInit {
  settings: Settings;
  db: Database;
  storage: Storage;
  pipeline: DocumentPipeline;
  llm?: LLMReader | null;
  lookupCnpj?: CnpjLookup;
  state?: KvState;
  /** chamado depois de cada evento: há mensagens novas na fila de saída */
  onOutbox?: () => void;
  /** PDF → texto (toMarkdown do Workers AI), para conferir contratos regravados por outro programa */
  pdfToText?: PdfConverter | null;
  /** raízes de confiança das assinaturas (gov.br/ICP-Brasil); os testes trocam pela cadeia de teste */
  trust?: TrustStore;
  /** fetch para os dados públicos (Banco Central, busca); os testes trocam por um falso, sem rede */
  fetcher?: typeof fetch;
}

export class Services {
  readonly settings: Settings;
  readonly db: Database;
  readonly storage: Storage;
  readonly pipeline: DocumentPipeline;
  readonly llm: LLMReader | null;
  lookupCnpj: CnpjLookup;
  readonly state: KvState;
  onOutbox: () => void;
  readonly pdfToText: PdfConverter | null;
  readonly trust: TrustStore;
  readonly fetcher: typeof fetch;

  constructor(init: ServicesInit) {
    this.settings = init.settings;
    this.db = init.db;
    this.storage = init.storage;
    this.pipeline = init.pipeline;
    this.llm = init.llm ?? null;
    this.lookupCnpj = init.lookupCnpj ?? ((cnpj) => lookupCnpj(cnpj));
    this.state = init.state ?? new KvState(init.db.sql);
    this.onOutbox = init.onOutbox ?? (() => undefined);
    this.pdfToText = init.pdfToText ?? null;
    this.trust = init.trust ?? DEFAULT_TRUST;
    // função própria: o fetch global chamado como método de outro objeto falha no Worker ("Illegal invocation")
    this.fetcher = init.fetcher ?? ((input, reqInit) => fetch(input, reqInit));
  }

  /** Quem recebe os avisos: ADMIN_NUMBERS ou, sem eles, a conversa "comigo" do próprio número do robô. */
  adminTargets(): string[] {
    if (this.settings.admin_numbers.length) return this.settings.admin_numbers;
    const me = this.state.get<string>("me");
    return me ? [me] : [];
  }

  isAdmin(waId: string): boolean {
    return isAdminNumber(this.settings, waId);
  }

  now(): Ts {
    return utcnow();
  }

  localNow(): LocalParts {
    return localParts(utcnow());
  }

  today(): DateStr {
    return localDate(utcnow());
  }
}

// --------------------------------------------------------------------------- evento de entrada

export interface MediaMeta {
  mimetype?: string | null;
  filename?: string | null;
  size?: number | null;
  /** só no simulador e nos testes: o gateway manda os bytes num quadro binário à parte */
  base64?: string | null;
}

/** Mensagem (ou aviso) como o gateway manda. */
export interface InboundPayload {
  event?: string; // message | human_reply | connection
  id?: string | null;
  from?: string | null;
  push_name?: string | null;
  timestamp?: number | null;
  self?: boolean | null;
  type?: string | null; // text | image | document | audio | too_large | unsupported
  text?: string | null;
  caption?: string | null;
  media?: MediaMeta | null;
  status?: string | null;
  me?: string | null;
  /** texto que o gateway já extraiu do arquivo (pdftotext ou OCR no aparelho) */
  pretext?: Pretext | null;
}

export class Inbound {
  event = "message";
  id: string | null = null;
  wa_id = "";
  push_name: string | null = null;
  timestamp = 0;
  self_chat = false;
  type = "text";
  text = "";
  caption = "";
  media: Uint8Array | null = null;
  mime: string | null = null;
  filename: string | null = null;
  size: number | null = null;
  status: string | null = null;
  pretext: Pretext | null = null;

  static fromPayload(p: InboundPayload, data: Uint8Array | null = null): Inbound {
    const ev = new Inbound();
    const media = p.media ?? {};
    let bytes = data;
    if (!bytes && media.base64) {
      try {
        bytes = base64ToBytes(media.base64);
      } catch {
        bytes = null;
      }
    }
    ev.event = String(p.event || "message");
    ev.id = p.id ? String(p.id) : null;
    ev.wa_id = String(p.from || "");
    ev.push_name = p.push_name || null;
    ev.timestamp = Number(p.timestamp || 0) || 0;
    ev.self_chat = Boolean(p.self);
    ev.type = String(p.type || "text");
    ev.text = String(p.text || "");
    ev.caption = String(p.caption || "");
    ev.media = bytes && bytes.length ? bytes : null;
    ev.mime = media.mimetype || null;
    ev.filename = media.filename || null;
    ev.size = media.size ?? null;
    ev.status = p.status || null;
    ev.pretext = p.pretext && typeof p.pretext.text === "string" ? p.pretext : null;
    return ev;
  }

  get body(): string {
    return (this.text || this.caption || "").trim();
  }

  get has_file(): boolean {
    return this.type === "image" || this.type === "document";
  }

  get is_pdf(): boolean {
    const name = (this.filename || "").toLowerCase();
    const m = this.media;
    if (!m || !m.length) return false;
    const magic = m.length >= 5 && m[0] === 0x25 && m[1] === 0x50 && m[2] === 0x44 && m[3] === 0x46 && m[4] === 0x2d;
    return magic || (this.mime || "").includes("pdf") || name.endsWith(".pdf");
  }
}
