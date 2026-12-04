/**
 * Guarda e eliminação dos documentos de clientes encerrados (cláusula 9.5 e Anexo IV do contrato).
 *
 * Encerrado o contrato, as cópias operacionais saem em até 30 dias. Fica só o que a lei exige ou o que serve ao exercício
 * de direitos da Automine, cada grupo até o seu prazo:
 *
 * - contrato assinado: não sai sozinho (é registro da Automine, como as faturas);
 * - documentos das frentes com economia aprovada, implementada ou já realizada, e os que chegam depois do encerramento
 *   (medição e contestação de faturas): linha de base e medição das comissões (cláusulas 7.3, 8.1 e 11.3-a), até 5 anos
 *   depois do término ou da última fatura, o que vier por último, e nunca com fatura em aberto;
 * - documentos das frentes com economia apresentada e não aprovada: até 12 meses depois do término, prazo em que a
 *   implementação pelo próprio cliente ainda gera comissão (cláusulas 6.3 e 11.3-b);
 * - o resto: em até 30 dias (no último dia útil do prazo, porque a rotina diária só roda em dia útil).
 *
 * A equipe vê o plano ao encerrar o cliente, é avisada 7 dias antes de cada eliminação e pode segurá-la com /guardar
 * (cobrança, contestação, processo). Se a data já passou quando o aviso sai, a eliminação fica para 7 dias depois do
 * aviso: nada sai sem aviso.
 *
 * Eliminar = o arquivo cifrado (e o texto extraído dele) sai do armazenamento e o que foi lido (valores, resumo, nome do
 * arquivo) sai do banco. Fica o registro com tipo, competência, tamanho e hash, para a auditoria mostrar o que existiu e
 * quando saiu.
 *
 * O histórico das conversas (aprovações, contestações e avisos pelo canal oficial, cláusula 4) prova as comissões como
 * os documentos: o texto das mensagens sai junto com as provas de comissão, com o mesmo aviso, e fica o registro de cada
 * mensagem (número, sentido, tipo e data). CPFs digitados na conversa já ficam guardados mascarados (redactCpf).
 */
import { isBusinessDay } from "../calendar";
import type { Session } from "../db/orm";
import { Client, ClientStatus, Contract, Document, Invoice, Opportunity, OpportunityStatus, audit, runOnce, type Json } from "../models";
import { addDays, addMonths, daysBetween, fmtDate, localDate, type DateStr } from "../timeutil";
import { redactCpf } from "../util";
import { OPEN } from "./billing";
import { clientContacts, notifyAdmin } from "./common";
import type { Services } from "./context";

export const DELETED = "eliminado";
const CLEANUP_DAYS = 30; // cláusula 9.5
export const NOTICE_DAYS = 7;
const CLAIM_MONTHS = 12; // cláusulas 6.3 e 11.3(b): implementação pelo próprio cliente ainda gera comissão
const LEGAL_YEARS = 5; // Anexo IV: provas de comissão, 5 anos do término ou da última fatura
export const HOLD_KEY = "guarda";
export const NOTICES_KEY = "guarda_avisos"; // em Client.profile

/** Documentos que cada frente usa na linha de base e na medição. */
export const FRONT_KINDS: Record<string, readonly string[]> = {
  tributario: ["pgdas", "faturamento", "das", "darf", "folha", "nfe"],
  pagamentos: ["extrato_maquininha", "taxas_contratadas"],
  fornecedores: ["nfe"],
  estoque: ["estoque", "nfe"],
  energia: ["conta_energia"],
  agua: ["conta_agua"],
  telecom: ["conta_telecom"],
  bancos: ["extrato_bancario"],
};
export const CONTRACT = "contrato";
export const COMMISSION = "comissoes";
export const PRESENTED = "apresentadas";
export const OPERATIONAL = "operacionais";
export const HISTORY = "historico";
const LABELS: Record<string, string> = {
  [CONTRACT]: "contrato assinado",
  [COMMISSION]: "provas de comissão (linha de base e medição)",
  [PRESENTED]: "economias apresentadas (cláusula 6.3)",
  [OPERATIONAL]: "cópias operacionais",
  [HISTORY]: "texto do histórico de mensagens",
};

export class Batch {
  docs: Document[] = [];

  constructor(
    readonly code: string,
    /** quando sai; null = fica */
    readonly until: DateStr | null,
    /** por que fica, quando não tem data */
    readonly why = "",
    /** histórico: mensagens com texto */
    readonly size: number | null = null,
  ) {}

  get label(): string {
    return LABELS[this.code]!;
  }

  get count(): number {
    return this.size === null ? this.docs.length : this.size;
  }

  amount(): string {
    const n = this.count;
    return this.code === HISTORY ? `${n} mensage` + (n === 1 ? "m" : "ns") : countText(n);
  }
}

export function endedOn(client: Client): DateStr {
  return localDate(client.terminated_at!);
}

/** Até quando a implementação pelo próprio cliente de uma economia apresentada gera comissão (cláusulas 6.3 e 11.3). */
export function claimUntil(client: Client): DateStr {
  return addMonths(endedOn(client), CLAIM_MONTHS);
}

/** Último dia útil até 30 dias depois do término: a rotina diária só roda em dia útil. */
export function cleanupDate(end: DateStr): DateStr {
  let d = addDays(end, CLEANUP_DAYS);
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

export function holdOf(client: Client): Record<string, Json> | null {
  return (client.profile || {})[HOLD_KEY] || null;
}

/** [frentes com comissão: economia aprovada, implementada ou realizada; frentes só com economia apresentada]. */
function fronts(s: Session, client: Client): [Set<string>, Set<string>] {
  const realized = new Set(s.rows<{ id: number }>("SELECT opportunity_id AS id FROM realizations WHERE client_id = ?", client.id).map((r) => Number(r.id)));
  const billed = new Set<string>();
  const presented = new Set<string>();
  for (const o of s.all(Opportunity, "client_id = ? ORDER BY id", client.id)) {
    if (o.status === OpportunityStatus.APPROVED || o.status === OpportunityStatus.IMPLEMENTED || o.approved_at || realized.has(o.id)) {
      billed.add(o.front);
    } else if (o.notified_at) {
      presented.add(o.front);
    }
  }
  for (const f of billed) presented.delete(f);
  return [billed, presented];
}

/** Lista "(?, ?, ?)" para um IN com parâmetros. */
export function placeholders(n: number): string {
  return `(${new Array(n).fill("?").join(", ")})`;
}

/** Documentos ainda guardados de um cliente encerrado, em grupos, cada um com a data em que sai. */
export function plan(s: Session, client: Client): Batch[] {
  const end = endedOn(client);
  const [billed, presented] = fronts(s, client);
  const kindsBilled = new Set([...billed].flatMap((f) => FRONT_KINDS[f] ?? []));
  const kindsPresented = new Set([...presented].flatMap((f) => FRONT_KINDS[f] ?? []));
  const invoices = s.all(Invoice, "client_id = ? ORDER BY id", client.id);
  // prazo contado do vencimento (cobrança) ou do pagamento (defesa), o que vier por último
  const dates = [end, ...invoices.filter((i) => i.due_date).map((i) => i.due_date!), ...invoices.filter((i) => i.paid_at).map((i) => localDate(i.paid_at!))];
  const last = dates.reduce((a, b) => (b > a ? b : a));
  const unpaid = invoices.filter((i) => OPEN.includes(i.status)).map((i) => i.code);
  const contractFiles = new Set<string>();
  for (const c of s.all(Contract, "client_id = ? ORDER BY id", client.id)) {
    for (const p of [c.pdf_path, c.signed_pdf_path, c.countersigned_pdf_path]) if (p) contractFiles.add(p);
  }
  const commission = unpaid.length
    ? new Batch(COMMISSION, null, `fatura em aberto: ${unpaid.join(", ")}`)
    : new Batch(COMMISSION, addMonths(last, 12 * LEGAL_YEARS));
  const batches: Record<string, Batch> = {
    [CONTRACT]: new Batch(CONTRACT, null, "registro da Automine"),
    [COMMISSION]: commission,
    [PRESENTED]: new Batch(PRESENTED, claimUntil(client)),
    [OPERATIONAL]: new Batch(OPERATIONAL, cleanupDate(end)),
  };
  for (const doc of s.all(Document, "client_id = ? AND status != ? ORDER BY id", client.id, DELETED)) {
    let code: string;
    if (doc.kind === "contrato_assinado" || contractFiles.has(doc.storage_path)) code = CONTRACT;
    else if (kindsBilled.has(doc.kind) || doc.created_at > client.terminated_at!) code = COMMISSION; // o que chega depois é medição (cl. 11.3)
    else if (kindsPresented.has(doc.kind)) code = PRESENTED;
    else code = OPERATIONAL;
    batches[code]!.docs.push(doc);
  }
  const out = Object.values(batches).filter((b) => b.docs.length);
  const waIds = clientContacts(s, client).map((c) => c.wa_id);
  const talk = waIds.length
    ? Number(s.scalar(`SELECT COUNT(*) FROM message_log WHERE wa_id IN ${placeholders(waIds.length)} AND body IS NOT NULL`, ...waIds) ?? 0)
    : 0;
  if (talk) out.push(new Batch(HISTORY, commission.until, commission.why, talk)); // o histórico prova aprovações e avisos
  return out;
}

/** Apaga o texto das mensagens recebidas e enviadas; fica o registro de cada uma (número, sentido, tipo e data). */
export function forgetHistory(s: Session, client: Client): number {
  const waIds = clientContacts(s, client).map((c) => c.wa_id);
  if (!waIds.length) return 0;
  const inList = placeholders(waIds.length);
  const n = Number(s.scalar(`SELECT COUNT(*) FROM message_log WHERE wa_id IN ${inList} AND body IS NOT NULL`, ...waIds) ?? 0);
  s.execRaw("message_log", `UPDATE message_log SET body = NULL WHERE wa_id IN ${inList} AND body IS NOT NULL`, ...waIds);
  s.execRaw("outbox", `UPDATE outbox SET text = NULL WHERE wa_id IN ${inList} AND (sent_at IS NOT NULL OR failed_at IS NOT NULL)`, ...waIds);
  if (n) audit(s, "sistema", "historico_eliminado", client.id, null, null, { quantidade: n });
  return n;
}

/** Uma vez: mascara os CPFs do histórico gravado antes de redactCpf existir. */
export function redactStored(s: Session): number {
  let changed = 0;
  for (const row of s.rows<{ id: number; body: string }>("SELECT id, body FROM message_log WHERE body IS NOT NULL")) {
    const clean = redactCpf(row.body);
    if (clean !== row.body) {
      s.execRaw("message_log", "UPDATE message_log SET body = ? WHERE id = ?", clean ?? null, row.id);
      changed += 1;
    }
  }
  return changed;
}

/** Caminhos de arquivo ainda na fila de envio (não podem sumir antes de sair). */
export function queuedPaths(s: Session): Set<string> {
  return new Set(
    s.rows<{ p: string }>("SELECT storage_path AS p FROM outbox WHERE sent_at IS NULL AND failed_at IS NULL AND storage_path IS NOT NULL").map((r) => r.p),
  );
}

/** Apaga o arquivo, o texto extraído e o conteúdo lido; o registro fica (tipo, competência, tamanho, hash) para a auditoria. */
export function eliminate(sv: Services, s: Session, client: Client, batch: Batch): number {
  if (batch.code === HISTORY) return forgetHistory(s, client);
  const queued = queuedPaths(s);
  const note = `Eliminado em ${fmtDate(sv.now())} (cláusula 9.5): ${batch.label}`;
  const gone: number[] = [];
  for (const doc of batch.docs) {
    if (queued.has(doc.storage_path)) continue; // ainda vai sair numa mensagem: fica para a próxima rodada
    try {
      if (doc.storage_path) sv.storage.delete(doc.storage_path);
      if (doc.text_path) sv.storage.delete(doc.text_path);
    } catch (exc) {
      console.warn(`documento ${doc.id}: arquivo não apagado (${String(exc)}); tento de novo amanhã`);
      continue;
    }
    doc.status = DELETED;
    doc.storage_path = "";
    doc.filename = null;
    doc.text_path = null;
    doc.text_method = null;
    doc.extracted = {};
    doc.summary = note;
    doc.confidence = null;
    doc.error = null;
    gone.push(doc.id);
  }
  if (gone.length) audit(s, "sistema", "documentos_eliminados", client.id, null, null, { grupo: batch.code, quantidade: gone.length, documentos: gone });
  return gone.length;
}

function countText(n: number): string {
  return `${n} documento` + (n !== 1 ? "s" : "");
}

/** Data avisada à equipe, se o aviso vale para o prazo atual do grupo (uma fatura nova adia o prazo). */
function announced(b: Batch, notices: Record<string, string>): DateStr | null {
  if (!(b.code in notices) || b.until === null) return null;
  const when = notices[b.code]!;
  return when >= b.until ? when : null;
}

/** O plano de guarda em linhas para a equipe (/guardar, /encerrar). */
export function planLines(s: Session, client: Client, today: DateStr): string[] {
  const lines: string[] = [];
  const notices: Record<string, string> = (client.profile || {})[NOTICES_KEY] || {};
  for (const b of plan(s, client)) {
    const ann = announced(b, notices);
    const due = ann || b.until;
    let when: string;
    if (due === null) when = `ficam (${b.why})`;
    else if (due >= today) when = b.code === OPERATIONAL ? `saem em ${fmtDate(due)}` : `ficam até ${fmtDate(due)}`;
    else if (ann) when = "saem na próxima rotina diária";
    else when = `prazo vencido: saem ${NOTICE_DAYS} dias depois do aviso à equipe`;
    lines.push(`• ${b.label}: ${b.amount()} — ${when}`);
  }
  const gone = s.count(Document, "client_id = ? AND status = ?", client.id, DELETED);
  if (gone) lines.push(`• já eliminados: ${countText(gone)}`);
  return lines;
}

/** Rotina diária: avisa a equipe 7 dias antes de cada eliminação e apaga no prazo. Devolve quantos documentos saíram. */
export function retention(sv: Services, s: Session): number {
  const today = sv.today();
  let removed = 0;
  if (runOnce(s, "historico_cpf", "v1")) redactStored(s);
  for (const client of s.all(Client, "status = ? AND terminated_at IS NOT NULL ORDER BY id", ClientStatus.TERMINATED)) {
    if (holdOf(client)) continue;
    const notices: Record<string, string> = { ...((client.profile || {})[NOTICES_KEY] || {}) };
    const before = JSON.stringify(notices);
    for (const b of plan(s, client)) {
      if (b.until === null) continue;
      const ann = announced(b, notices);
      if (ann !== null) {
        if (today >= ann) {
          const n = eliminate(sv, s, client, b);
          removed += b.code !== HISTORY ? n : 0;
          if (n === b.count) delete notices[b.code]; // documento que chegar depois nesse grupo ganha aviso novo
        }
        continue;
      }
      if (daysBetween(today, b.until) > NOTICE_DAYS) continue;
      const when = b.until >= today ? b.until : addDays(today, NOTICE_DAYS);
      notices[b.code] = when;
      notifyAdmin(
        sv, s, "guarda_documentos",
        `Em ${fmtDate(when)} saem ${b.amount()} (${b.label}), conforme a cláusula 9.5 do contrato encerrado em ` +
          `${fmtDate(endedOn(client))}. Para baixar antes: /docs ${client.cnpj}. Para segurar (cobrança, contestação, ` +
          `processo): /guardar ${client.cnpj} <motivo>.`,
        { client },
      );
    }
    if (JSON.stringify(notices) !== before) client.profile = { ...(client.profile || {}), [NOTICES_KEY]: notices };
  }
  return removed;
}
