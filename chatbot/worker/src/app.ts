/**
 * Montagem do robô: banco, armazenamento cifrado, leitura de documentos e IA. Usada pelo Durable Object (produção),
 * pelo simulador e pelos testes — a mesma lógica nos três.
 */
import packaged from "./data/ofertas.json";
import type { CnpjLookup } from "./cnpj";
import type { Settings } from "./config";
import type { TrustStore } from "./crypto/trust";
import { Services } from "./bot/context";
import { Database } from "./db/orm";
import type { Sql } from "./db/sql";
import { LLMReader, type AiBinding } from "./documents/llm";
import { DocumentPipeline } from "./documents/pipeline";
import { workersAiPdfConverter, type PdfConverter } from "./documents/text";
import { migrate, schemaSignature } from "./models";
import { syncOffers } from "./offerCatalog";
import { DEFAULTS, ensureDefaults } from "./references";
import { Storage } from "./storage";

/** O binding `env.AI` do Workers AI (modelos e o toMarkdown). */
export type AiLike = AiBinding & Partial<Pick<Ai, "toMarkdown">>;

export interface BuildOptions {
  ai?: AiLike | null;
  /** fetch para o provedor de IA externo e os dados públicos (testes trocam por um falso) */
  fetcher?: typeof fetch;
  lookupCnpj?: CnpjLookup;
  /** PDF → texto; padrão: toMarkdown do Workers AI, quando há o binding */
  pdfToText?: PdfConverter | null;
  onOutbox?: () => void;
  /** raízes de confiança das assinaturas (padrão: gov.br/ICP-Brasil embutidas) */
  trust?: TrustStore;
}

export function buildServices(settings: Settings, sql: Sql, opts: BuildOptions = {}): Services {
  const db = new Database(sql);
  const storage = new Storage(sql, settings.storage_key);
  const ai = opts.ai ?? null;
  const reader = new LLMReader(settings, ai, opts.fetcher);
  const llm = reader.available ? reader : null;
  const pdfToText =
    opts.pdfToText !== undefined
      ? opts.pdfToText
      : ai && typeof ai.toMarkdown === "function"
        ? workersAiPdfConverter(ai as Pick<Ai, "toMarkdown">)
        : null;
  const pipeline = new DocumentPipeline(settings, storage, llm, pdfToText);
  return new Services({
    settings, db, storage, pipeline, llm, lookupCnpj: opts.lookupCnpj, pdfToText, onOutbox: opts.onOutbox, trust: opts.trust,
    fetcher: opts.fetcher,
  });
}

/** FNV-1a de 32 bits: detecta mudança de esquema ou do catálogo de ofertas sem custo de CPU relevante. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Versão do que a partida precisa preparar (tabelas, referências e o catálogo de ofertas do pacote). */
export const SETUP_VERSION = fnv1a(JSON.stringify(packaged) + schemaSignature() + Object.keys(DEFAULTS).join(","));

/**
 * Cria/atualiza as tabelas, os valores de referência e as ofertas do pacote — só quando algo mudou desde a última
 * partida (o Durable Object acorda muitas vezes por dia; refazer isso a cada vez gastaria CPU à toa).
 */
export function setupDatabase(sql: Sql, force = false): boolean {
  sql.run("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)");
  const current = sql.all<{ value: string }>("SELECT value FROM kv WHERE key = 'setup_version'")[0]?.value;
  if (!force && current === SETUP_VERSION) return false;
  migrate(sql);
  new Database(sql).sessionSync((s) => {
    ensureDefaults(s);
    syncOffers(s);
  });
  sql.run(
    "INSERT INTO kv (key, value) VALUES ('setup_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    SETUP_VERSION,
  );
  return true;
}
