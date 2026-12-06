/**
 * Tabelas do banco (SQLite do Durable Object).
 *
 * Status e tipos ficam como texto para facilitar consultas e auditoria. Instantes em ms UTC, datas "AAAA-MM-DD".
 * Campos JSON podem ser alterados por dentro: a sessão confere e grava no flush.
 */
import { create, defineModel, Entity, metaFor, type ColKind, type ModelClass, type Session } from "./db/orm";
import type { Sql } from "./db/sql";
import { utcnow, type DateStr, type Ts } from "./timeutil";

const now = () => utcnow();
const obj = () => ({});
const list = () => [];

export const ClientStatus = {
  ONBOARDING: "onboarding",
  AWAITING_SIGNATURE: "aguardando_assinatura",
  ACTIVE: "ativo",
  LOCKED: "bloqueado",
  TERMINATED: "encerrado",
} as const;

export const OpportunityStatus = {
  ESTIMATED: "estimada",
  IN_VALIDATION: "em_validacao",
  VALIDATED: "validada",
  APPROVED: "aprovada",
  IMPLEMENTED: "implementada",
  DISCARDED: "descartada",
} as const;
export const OPEN_OPPORTUNITY_STATUSES: readonly string[] = [
  OpportunityStatus.ESTIMATED,
  OpportunityStatus.IN_VALIDATION,
  OpportunityStatus.VALIDATED,
  OpportunityStatus.APPROVED,
  OpportunityStatus.IMPLEMENTED,
];

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;

// --------------------------------------------------------------------------- empresas e contatos

export class Client extends Entity {
  declare id: number;
  declare cnpj: string;
  declare razao_social: string;
  declare nome_fantasia: string | null;
  declare cnae_codigo: string | null;
  declare cnae_descricao: string | null;
  declare municipio: string | null;
  declare uf: string | null;
  declare endereco: string | null;
  declare data_abertura: DateStr | null;
  declare situacao_cadastral: string | null;
  declare regime: string;
  declare company_data: Record<string, Json>;
  declare plan: string | null;
  declare commission_mode: string;
  declare fronts: string[];
  declare profile: Record<string, Json>;
  declare status: string;
  declare lock_reason: string | null;
  declare locked_at: Ts | null;
  declare activated_at: Ts | null;
  declare terminated_at: Ts | null;
  declare created_at: Ts;
  declare updated_at: Ts;

  get display_name(): string {
    return this.nome_fantasia || this.razao_social || this.cnpj;
  }
}
defineModel(Client, {
  table: "clients",
  cols: {
    id: "int", cnpj: "text", razao_social: "text", nome_fantasia: "text", cnae_codigo: "text", cnae_descricao: "text",
    municipio: "text", uf: "text", endereco: "text", data_abertura: "date", situacao_cadastral: "text", regime: "text",
    company_data: "json", plan: "text", commission_mode: "text", fronts: "json", profile: "json", status: "text",
    lock_reason: "text", locked_at: "ts", activated_at: "ts", terminated_at: "ts", created_at: "ts", updated_at: "ts",
  },
  defaults: {
    razao_social: () => "", regime: () => "desconhecido", company_data: obj, commission_mode: () => "plano", fronts: list,
    profile: obj, status: () => ClientStatus.ONBOARDING, created_at: now, updated_at: now,
  },
  touch: ["updated_at"],
});

export class Contact extends Entity {
  declare id: number;
  declare wa_id: string;
  declare profile_name: string | null;
  declare name: string | null;
  declare cpf: string | null;
  declare email: string | null;
  declare role: string;
  declare client_id: number | null;
  declare is_primary: boolean;
  declare state: string;
  declare state_data: Record<string, Json>;
  /** Até quando o robô fica calado nesta conversa (alguém da equipe respondeu pelo celular). */
  declare human_pause_until: Ts | null;
  declare last_inbound_at: Ts | null;
  declare privacy_ack_at: Ts | null;
  declare created_at: Ts;

  get first_name(): string {
    const source = this.name || this.profile_name || "";
    return source ? titleCase(source.split(" ")[0]!) : "";
  }
}
defineModel(Contact, {
  table: "contacts",
  cols: {
    id: "int", wa_id: "text", profile_name: "text", name: "text", cpf: "text", email: "text", role: "text", client_id: "int",
    is_primary: "bool", state: "text", state_data: "json", human_pause_until: "ts", last_inbound_at: "ts", privacy_ack_at: "ts",
    created_at: "ts",
  },
  defaults: { role: () => "representante", is_primary: () => true, state: () => "novo", state_data: obj, created_at: now },
});

/** str.title() do Python para uma palavra: primeira letra maiúscula, demais minúsculas (após não-letras, maiúscula). */
export function titleCase(text: string): string {
  let out = "";
  let prevLetter = false;
  for (const ch of text) {
    const isLetter = ch.toLowerCase() !== ch.toUpperCase();
    out += isLetter ? (prevLetter ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    prevLetter = isLetter;
  }
  return out;
}

// --------------------------------------------------------------------------- contrato e documentos

export class Contract extends Entity {
  declare id: number;
  declare code: string;
  declare client_id: number;
  declare template_version: string;
  declare terms: Record<string, Json>;
  declare status: string; // rascunho | enviado | assinado | validado | recusado | cancelado
  declare access_token: string;
  declare pdf_path: string | null;
  declare pdf_sha256: string | null;
  declare automine_signed: boolean;
  declare signed_pdf_path: string | null;
  declare signed_sha256: string | null;
  declare signer_name: string | null;
  declare signer_cpf: string | null;
  declare signed_at: Ts | null;
  declare validation: Record<string, Json>;
  declare countersigned_pdf_path: string | null;
  declare countersigned_at: Ts | null;
  declare sent_at: Ts | null;
  declare reminders_sent: number;
  declare activated_at: Ts | null;
  declare created_at: Ts;
}
defineModel(Contract, {
  table: "contracts",
  cols: {
    id: "int", code: "text", client_id: "int", template_version: "text", terms: "json", status: "text", access_token: "text",
    pdf_path: "text", pdf_sha256: "text", automine_signed: "bool", signed_pdf_path: "text", signed_sha256: "text",
    signer_name: "text", signer_cpf: "text", signed_at: "ts", validation: "json", countersigned_pdf_path: "text",
    countersigned_at: "ts", sent_at: "ts", reminders_sent: "int", activated_at: "ts", created_at: "ts",
  },
  defaults: { terms: obj, status: () => "rascunho", automine_signed: () => false, validation: obj, reminders_sent: () => 0, created_at: now },
});

export class Document extends Entity {
  declare id: number;
  declare client_id: number | null;
  declare contact_id: number | null;
  declare kind: string;
  declare competence: string | null;
  declare filename: string | null;
  declare mime: string | null;
  declare size: number;
  declare sha256: string;
  declare storage_path: string;
  declare status: string; // recebido | processado | revisar | erro
  declare extracted: Record<string, Json>;
  declare summary: string | null;
  declare confidence: number | null;
  declare error: string | null;
  declare source: string;
  /** texto extraído fora do Worker (pdftotext/OCR do gateway) ou pelo toMarkdown, guardado cifrado para reler */
  declare text_path: string | null;
  declare text_method: string | null;
  declare created_at: Ts;
}
defineModel(Document, {
  table: "documents",
  cols: {
    id: "int", client_id: "int", contact_id: "int", kind: "text", competence: "text", filename: "text", mime: "text", size: "int",
    sha256: "text", storage_path: "text", status: "text", extracted: "json", summary: "text", confidence: "float", error: "text",
    source: "text", text_path: "text", text_method: "text", created_at: "ts",
  },
  defaults: { kind: () => "outro", size: () => 0, status: () => "recebido", extracted: obj, source: () => "whatsapp", created_at: now },
});

// --------------------------------------------------------------------------- economia e cobrança

export class Opportunity extends Entity {
  declare id: number;
  declare code: string;
  declare client_id: number;
  declare front: string;
  declare kind: string;
  declare dedupe_key: string;
  declare title: string;
  declare description: string;
  declare calculation: string[];
  declare monthly_saving: number;
  declare one_off_saving: number;
  declare confidence: string; // alta | media | baixa
  declare immediate: boolean;
  declare requires_human: boolean;
  declare status: string;
  declare validated_monthly: number | null;
  declare validated_one_off: number | null;
  declare validation_note: string | null;
  declare validated_by: string | null;
  declare validated_at: Ts | null;
  declare approved_at: Ts | null;
  declare implemented_at: Ts | null;
  declare baseline: Record<string, Json>;
  declare evidence: Record<string, Json>;
  declare notified_at: Ts | null;
  declare created_at: Ts;
  declare updated_at: Ts;

  get best_monthly(): number {
    return this.validated_monthly !== null && this.validated_monthly !== undefined ? this.validated_monthly : this.monthly_saving;
  }

  get best_one_off(): number {
    return this.validated_one_off !== null && this.validated_one_off !== undefined ? this.validated_one_off : this.one_off_saving;
  }
}
defineModel(Opportunity, {
  table: "opportunities",
  cols: {
    id: "int", code: "text", client_id: "int", front: "text", kind: "text", dedupe_key: "text", title: "text", description: "text",
    calculation: "json", monthly_saving: "float", one_off_saving: "float", confidence: "text", immediate: "bool",
    requires_human: "bool", status: "text", validated_monthly: "float", validated_one_off: "float", validation_note: "text",
    validated_by: "text", validated_at: "ts", approved_at: "ts", implemented_at: "ts", baseline: "json", evidence: "json",
    notified_at: "ts", created_at: "ts", updated_at: "ts",
  },
  defaults: {
    description: () => "", calculation: list, monthly_saving: () => 0, one_off_saving: () => 0, confidence: () => "media",
    immediate: () => true, requires_human: () => false, status: () => OpportunityStatus.ESTIMATED, baseline: obj, evidence: obj,
    created_at: now, updated_at: now,
  },
  touch: ["updated_at"],
});

export class Realization extends Entity {
  declare id: number;
  declare opportunity_id: number;
  declare client_id: number;
  declare period: string;
  declare amount: number;
  declare method: string; // manual | medida | presumida
  declare note: string | null;
  declare invoice_id: number | null;
  declare created_by: string;
  declare created_at: Ts;
}
defineModel(Realization, {
  table: "realizations",
  cols: {
    id: "int", opportunity_id: "int", client_id: "int", period: "text", amount: "float", method: "text", note: "text",
    invoice_id: "int", created_by: "text", created_at: "ts",
  },
  defaults: { method: () => "manual", created_by: () => "sistema", created_at: now },
});

export class Invoice extends Entity {
  declare id: number;
  declare code: string;
  declare client_id: number;
  declare period: string;
  declare savings_period: number;
  declare amount: number;
  declare due_date: DateStr | null;
  declare status: string; // emitida | enviada | contestada | paga | vencida | cancelada
  declare pix_payload: string | null;
  declare details: Record<string, Json>;
  declare sent_at: Ts | null;
  declare contest_deadline: DateStr | null;
  declare paid_at: Ts | null;
  declare created_at: Ts;
}
defineModel(Invoice, {
  table: "invoices",
  cols: {
    id: "int", code: "text", client_id: "int", period: "text", savings_period: "float", amount: "float", due_date: "date",
    status: "text", pix_payload: "text", details: "json", sent_at: "ts", contest_deadline: "date", paid_at: "ts", created_at: "ts",
  },
  defaults: { savings_period: () => 0, amount: () => 0, status: () => "emitida", details: obj, created_at: now },
});

/** Relatório mensal de economia enviado ao cliente: retrato dos custos do mês e comparação com o anterior. */
export class Report extends Entity {
  declare id: number;
  declare code: string;
  declare client_id: number;
  declare period: string;
  declare data: Record<string, Json>;
  declare pdf_path: string | null;
  declare sent_at: Ts | null;
  declare created_at: Ts;
}
defineModel(Report, {
  table: "reports",
  cols: { id: "int", code: "text", client_id: "int", period: "text", data: "json", pdf_path: "text", sent_at: "ts", created_at: "ts" },
  defaults: { data: obj, created_at: now },
});

export class Obligation extends Entity {
  declare id: number;
  declare client_id: number;
  declare competence: string;
  declare requirement: string;
  declare due_date: DateStr;
  declare lock_date: DateStr | null;
  declare status: string; // pendente | entregue | dispensada
  declare document_id: number | null;
  declare reminders: number;
  declare notified_at: Ts | null;
  declare fulfilled_at: Ts | null;
  declare created_at: Ts;
}
defineModel(Obligation, {
  table: "obligations",
  cols: {
    id: "int", client_id: "int", competence: "text", requirement: "text", due_date: "date", lock_date: "date", status: "text",
    document_id: "int", reminders: "int", notified_at: "ts", fulfilled_at: "ts", created_at: "ts",
  },
  defaults: { status: () => "pendente", reminders: () => 0, created_at: now },
});

// --------------------------------------------------------------------------- mensagens

export class MessageLog extends Entity {
  declare id: number;
  declare wa_message_id: string | null;
  declare wa_id: string;
  declare direction: string; // in | out
  declare msg_type: string;
  declare body: string | null;
  declare created_at: Ts;
}
defineModel(MessageLog, {
  table: "message_log",
  cols: { id: "int", wa_message_id: "text", wa_id: "text", direction: "text", msg_type: "text", body: "text", created_at: "ts" },
  defaults: { created_at: now },
});

/** Fila de saída: o robô grava as respostas aqui; o envio ao gateway acontece depois, em ordem por conversa. */
export class OutboxMessage extends Entity {
  declare id: number;
  declare wa_id: string;
  declare kind: string; // text | document
  declare text: string | null;
  declare storage_path: string | null;
  declare filename: string | null;
  declare mime: string | null;
  declare attempts: number;
  declare last_error: string | null;
  declare next_attempt_at: Ts;
  /** Entregue ao gateway, aguardando a confirmação de envio. */
  declare dispatched_at: Ts | null;
  declare gateway_id: string | null;
  declare sent_at: Ts | null;
  declare failed_at: Ts | null;
  declare created_at: Ts;
}
defineModel(OutboxMessage, {
  table: "outbox",
  cols: {
    id: "int", wa_id: "text", kind: "text", text: "text", storage_path: "text", filename: "text", mime: "text", attempts: "int",
    last_error: "text", next_attempt_at: "ts", dispatched_at: "ts", gateway_id: "text", sent_at: "ts", failed_at: "ts",
    created_at: "ts",
  },
  defaults: { attempts: () => 0, next_attempt_at: now, created_at: now },
});

// --------------------------------------------------------------------------- controle

export class AuditLog extends Entity {
  declare id: number;
  declare actor: string;
  declare action: string;
  declare client_id: number | null;
  declare entity: string | null;
  declare entity_id: string | null;
  declare details: Record<string, Json>;
  declare created_at: Ts;
}
defineModel(AuditLog, {
  table: "audit_log",
  cols: { id: "int", actor: "text", action: "text", client_id: "int", entity: "text", entity_id: "text", details: "json", created_at: "ts" },
  defaults: { details: obj, created_at: now },
});

export class LLMUsage extends Entity {
  declare id: number;
  declare client_id: number | null;
  declare purpose: string;
  declare model: string;
  declare input_tokens: number;
  declare output_tokens: number;
  declare cache_read_tokens: number;
  declare cache_write_tokens: number;
  declare cost_usd: number;
  declare created_at: Ts;
}
defineModel(LLMUsage, {
  table: "llm_usage",
  cols: {
    id: "int", client_id: "int", purpose: "text", model: "text", input_tokens: "int", output_tokens: "int", cache_read_tokens: "int",
    cache_write_tokens: "int", cost_usd: "float", created_at: "ts",
  },
  defaults: { input_tokens: () => 0, output_tokens: () => 0, cache_read_tokens: () => 0, cache_write_tokens: () => 0, cost_usd: () => 0, created_at: now },
});

export class Reference extends Entity {
  declare id: number;
  declare category: string;
  declare key: string;
  declare value: number;
  declare unit: string;
  declare description: string;
  declare source: string;
  declare updated_by: string;
  declare updated_at: Ts;
}
defineModel(Reference, {
  table: "refs",
  cols: { id: "int", category: "text", key: "text", value: "float", unit: "text", description: "text", source: "text", updated_by: "text", updated_at: "ts" },
  defaults: { unit: () => "%", description: () => "", source: () => "padrão do sistema — revisar", updated_by: () => "sistema", updated_at: now },
  touch: ["updated_at"],
});

export class Offer extends Entity {
  declare id: string;
  declare provider: string;
  declare plan: string;
  declare settlement_days: number;
  declare spec: Record<string, Json>;
  declare verified_at: DateStr;
  declare active: boolean;
  declare source: string; // pacote | equipe
  declare updated_by: string;
  declare updated_at: Ts;
}
defineModel(Offer, {
  table: "offers",
  autoId: false,
  cols: {
    id: "text", provider: "text", plan: "text", settlement_days: "int", spec: "json", verified_at: "date", active: "bool",
    source: "text", updated_by: "text", updated_at: "ts",
  },
  defaults: { settlement_days: () => 1, spec: obj, active: () => true, source: () => "pacote", updated_by: () => "sistema", updated_at: now },
  touch: ["updated_at"],
});

/** Preço de compra lido de uma NF-e (comparação anônima entre clientes). */
export class PricePoint extends Entity {
  declare id: number;
  declare client_id: number;
  declare product: string; // gtin:7891234567895
  declare description: string;
  declare unit: string;
  declare quantity: number;
  declare unit_price: number;
  declare supplier_cnpj: string | null;
  declare supplier_name: string | null;
  declare uf: string | null;
  declare issued_on: DateStr;
}
defineModel(PricePoint, {
  table: "price_points",
  cols: {
    id: "int", client_id: "int", product: "text", description: "text", unit: "text", quantity: "float", unit_price: "float",
    supplier_cnpj: "text", supplier_name: "text", uf: "text", issued_on: "date",
  },
  defaults: { description: () => "", unit: () => "" },
});

export class Notification extends Entity {
  declare id: number;
  declare client_id: number | null;
  declare kind: string;
  declare text: string;
  declare urgent: boolean;
  declare document_id: number | null;
  declare contract_id: number | null;
  declare sent_at: Ts | null;
  declare created_at: Ts;
}
defineModel(Notification, {
  table: "notifications",
  cols: { id: "int", client_id: "int", kind: "text", text: "text", urgent: "bool", document_id: "int", contract_id: "int", sent_at: "ts", created_at: "ts" },
  defaults: { urgent: () => false, created_at: now },
});

export class Counter extends Entity {
  declare name: string;
  declare value: number;
}
defineModel(Counter, { table: "counters", pk: "name", autoId: false, cols: { name: "text", value: "int" }, defaults: { value: () => 0 } });

export class JobRun extends Entity {
  declare id: number;
  declare job: string;
  declare run_key: string;
  declare created_at: Ts;
}
defineModel(JobRun, { table: "job_runs", cols: { id: "int", job: "text", run_key: "text", created_at: "ts" }, defaults: { created_at: now } });

// --------------------------------------------------------------------------- esquema

const MODELS: ModelClass<Entity>[] = [
  Client, Contact, Contract, Document, Opportunity, Realization, Invoice, Report, Obligation, MessageLog, OutboxMessage, AuditLog,
  LLMUsage, Reference, Offer, PricePoint, Notification, Counter, JobRun,
] as unknown as ModelClass<Entity>[];

const SQL_TYPE: Record<ColKind, string> = {
  int: "INTEGER", float: "REAL", text: "TEXT", bool: "INTEGER", json: "TEXT", ts: "INTEGER", date: "TEXT", blob: "BLOB",
};

const INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_clients_cnpj ON clients(cnpj)",
  "CREATE INDEX IF NOT EXISTS ix_clients_status ON clients(status)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_contacts_wa ON contacts(wa_id)",
  "CREATE INDEX IF NOT EXISTS ix_contacts_client ON contacts(client_id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_contracts_code ON contracts(code)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_contracts_token ON contracts(access_token)",
  "CREATE INDEX IF NOT EXISTS ix_contracts_client ON contracts(client_id)",
  "CREATE INDEX IF NOT EXISTS ix_contracts_status ON contracts(status)",
  "CREATE INDEX IF NOT EXISTS ix_documents_client ON documents(client_id)",
  "CREATE INDEX IF NOT EXISTS ix_documents_kind ON documents(kind)",
  "CREATE INDEX IF NOT EXISTS ix_documents_comp ON documents(competence)",
  "CREATE INDEX IF NOT EXISTS ix_documents_sha ON documents(sha256)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_opportunities_code ON opportunities(code)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_opportunities_dedupe ON opportunities(client_id, dedupe_key)",
  "CREATE INDEX IF NOT EXISTS ix_opportunities_front ON opportunities(front)",
  "CREATE INDEX IF NOT EXISTS ix_opportunities_status ON opportunities(status)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_realizations_period ON realizations(opportunity_id, period)",
  "CREATE INDEX IF NOT EXISTS ix_realizations_client ON realizations(client_id)",
  "CREATE INDEX IF NOT EXISTS ix_realizations_invoice ON realizations(invoice_id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_invoices_code ON invoices(code)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_invoices_period ON invoices(client_id, period)",
  "CREATE INDEX IF NOT EXISTS ix_invoices_status ON invoices(status)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_code ON reports(code)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_period ON reports(client_id, period)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_obligations ON obligations(client_id, competence, requirement)",
  "CREATE INDEX IF NOT EXISTS ix_obligations_status ON obligations(status)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_message_log_wa ON message_log(wa_message_id)",
  "CREATE INDEX IF NOT EXISTS ix_message_log_wa_id ON message_log(wa_id)",
  "CREATE INDEX IF NOT EXISTS ix_message_log_created ON message_log(created_at)",
  "CREATE INDEX IF NOT EXISTS ix_outbox_pending ON outbox(sent_at, failed_at)",
  "CREATE INDEX IF NOT EXISTS ix_outbox_wa ON outbox(wa_id)",
  "CREATE INDEX IF NOT EXISTS ix_audit_action ON audit_log(action)",
  "CREATE INDEX IF NOT EXISTS ix_audit_client ON audit_log(client_id)",
  "CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_log(created_at)",
  "CREATE INDEX IF NOT EXISTS ix_llm_usage_created ON llm_usage(created_at)",
  "CREATE INDEX IF NOT EXISTS ix_llm_usage_client ON llm_usage(client_id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_refs ON refs(category, key)",
  "CREATE INDEX IF NOT EXISTS ix_price_points_product_date ON price_points(product, issued_on)",
  "CREATE INDEX IF NOT EXISTS ix_price_points_client ON price_points(client_id)",
  "CREATE INDEX IF NOT EXISTS ix_notifications_sent ON notifications(sent_at)",
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_job_runs ON job_runs(job, run_key)",
  // estado do processo (conexão do gateway, número do robô) e arquivos cifrados
  "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)",
  "CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, chunks INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS file_chunks (path TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, idx))",
  // tentativas de tratar cada evento do gateway (um evento que derruba o Worker não fica sendo reprocessado)
  "CREATE TABLE IF NOT EXISTS event_attempts (ref TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL)",
];

/** Assinatura do esquema (tabelas, colunas e índices): muda quando um modelo ganha coluna ou índice. */
export function schemaSignature(): string {
  return JSON.stringify([MODELS.map((cls) => [metaFor(cls).table, metaFor(cls).cols]), INDEXES]);
}

/** Cria as tabelas que faltam e acrescenta colunas novas (migração sem perder dados). */
export function migrate(sql: Sql): void {
  for (const cls of MODELS) {
    const meta = metaFor(cls);
    const cols = Object.entries(meta.cols).map(([name, kind]) => {
      if (name === meta.pk) return meta.autoId ? `${name} INTEGER PRIMARY KEY AUTOINCREMENT` : `${name} ${SQL_TYPE[kind]} PRIMARY KEY`;
      return `${name} ${SQL_TYPE[kind]}`;
    });
    sql.run(`CREATE TABLE IF NOT EXISTS ${meta.table} (${cols.join(", ")})`);
    const existing = new Set(sql.all<{ name: string }>(`PRAGMA table_info(${meta.table})`).map((r) => r.name));
    for (const [name, kind] of Object.entries(meta.cols)) {
      if (!existing.has(name)) sql.run(`ALTER TABLE ${meta.table} ADD COLUMN ${name} ${SQL_TYPE[kind]}`);
    }
  }
  for (const stmt of INDEXES) sql.run(stmt);
}

// --------------------------------------------------------------------------- utilidades

export function nextCode(s: Session, name: string, prefix: string, width = 6): string {
  let counter = s.get(Counter, name);
  if (!counter) {
    counter = s.add(create(Counter, { name, value: 0 }));
  }
  counter.value += 1;
  s.flush();
  return `${prefix}${String(counter.value).padStart(width, "0")}`;
}

/** Reserva a execução (rotina, chave) em `job_runs`. false se já rodou. */
export function runOnce(s: Session, job: string, key: string): boolean {
  if (s.scalar("SELECT id FROM job_runs WHERE job = ? AND run_key = ?", job, key) !== null) return false;
  s.add(create(JobRun, { job, run_key: key }));
  s.flush();
  return true;
}

export function audit(
  s: Session,
  actor: string,
  action: string,
  clientId: number | null = null,
  entity: string | null = null,
  entityId: string | number | null = null,
  details: Record<string, Json> = {},
): void {
  s.add(
    create(AuditLog, {
      actor,
      action,
      client_id: clientId,
      entity,
      entity_id: entityId !== null && entityId !== undefined ? String(entityId) : null,
      details,
    }),
  );
}
