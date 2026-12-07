/**
 * Fila de saída (tabela `outbox`). O atendimento grava as respostas na mesma transação em que atualiza o cliente;
 * o Durable Object entrega ao gateway (celular ou PC com o WhatsApp) pelo WebSocket, em ordem por conversa:
 * a próxima mensagem de uma conversa só sai depois da confirmação da anterior. Se o gateway ou o WhatsApp cair,
 * nada se perde: o envio é refeito com espera progressiva quando a conexão voltar.
 */
import { create, type Session } from "../db/orm";
import { MessageLog, OutboxMessage } from "../models";
import { MINUTE, type Ts } from "../timeutil";
import { clip, redactCpf, splitMessage } from "../util";

export const MAX_ATTEMPTS = 40; // com a espera progressiva (até 30 min) cobre mais de um dia fora do ar
/** Sem confirmação do gateway nesse tempo, a mensagem é entregue de novo (o gateway não repete o que já enviou). */
export const ACK_TIMEOUT = 5 * MINUTE;
/** Mensagens entregues ao gateway ao mesmo tempo (uma por conversa). */
export const MAX_IN_FLIGHT = 6;

export function queueText(s: Session, waId: string, text: string): void {
  for (const part of splitMessage(text.trim())) {
    s.add(create(OutboxMessage, { wa_id: waId, kind: "text", text: part }));
  }
}

export function queueDocument(
  s: Session,
  waId: string,
  storagePath: string,
  filename: string,
  mime = "application/pdf",
  caption: string | null = null,
): void {
  s.add(create(OutboxMessage, { wa_id: waId, kind: "document", storage_path: storagePath, filename, mime, text: caption }));
}

export function backoff(attempts: number): number {
  return Math.min(1800, 10 * 2 ** Math.min(attempts, 12)) * 1000;
}

/** O que vai para o gateway. Documento: o gateway baixa os bytes em /gateway/file/<id> com o próprio token. */
export interface Dispatch {
  id: number;
  to: string;
  kind: "text" | "document";
  text: string | null;
  filename?: string | null;
  mime?: string | null;
}

export function toDispatch(row: OutboxMessage): Dispatch {
  if (row.kind === "document") {
    return { id: row.id, to: row.wa_id, kind: "document", text: row.text, filename: row.filename, mime: row.mime };
  }
  return { id: row.id, to: row.wa_id, kind: "text", text: row.text };
}

/**
 * Próximas mensagens a entregar: a primeira pendente de cada conversa, se ainda não está com o gateway (ou se a
 * confirmação demorou demais). Marca como entregues ao gateway e devolve a lista. Respeita a espera de cada uma.
 */
export function takeForDispatch(s: Session, now: Ts, limit = MAX_IN_FLIGHT): OutboxMessage[] {
  const rows = s.all(OutboxMessage, "sent_at IS NULL AND failed_at IS NULL ORDER BY id");
  const heads = new Map<string, OutboxMessage>();
  for (const row of rows) if (!heads.has(row.wa_id)) heads.set(row.wa_id, row);
  let inFlight = 0;
  const ready: OutboxMessage[] = [];
  for (const row of heads.values()) {
    if (row.dispatched_at !== null && now - row.dispatched_at < ACK_TIMEOUT) {
      inFlight += 1;
      continue;
    }
    if (row.next_attempt_at && row.next_attempt_at > now) continue;
    ready.push(row);
  }
  const out: OutboxMessage[] = [];
  for (const row of ready) {
    if (inFlight + out.length >= limit) break;
    if (row.dispatched_at !== null) {
      // o gateway não confirmou a tempo: conta como tentativa
      row.attempts += 1;
      row.last_error = "sem confirmação do gateway";
      if (row.attempts >= MAX_ATTEMPTS) {
        row.failed_at = now;
        continue;
      }
    }
    row.dispatched_at = now;
    out.push(row);
  }
  s.flush();
  return out;
}

/**
 * Próximo instante (no futuro) em que a fila precisa de atenção — fim da espera de uma nova tentativa ou prazo da
 * confirmação do gateway —, para agendar o alarme; null se nada espera. Mensagens prontas que aguardam a anterior da
 * mesma conversa saem com a confirmação dela, sem alarme.
 */
export function nextDueAt(s: Session, now: Ts): Ts | null {
  const row = s.rows<{ t: number | null }>(
    "SELECT MIN(CASE WHEN dispatched_at IS NOT NULL AND dispatched_at + ? > ? THEN dispatched_at + ? " +
      "WHEN dispatched_at IS NULL AND next_attempt_at > ? THEN next_attempt_at END) AS t " +
      "FROM outbox WHERE sent_at IS NULL AND failed_at IS NULL",
    ACK_TIMEOUT, now, ACK_TIMEOUT, now,
  )[0];
  return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
}

/** Confirmação do gateway: enviada. Devolve false se a mensagem não estava pendente (confirmação repetida). */
export function markSent(s: Session, id: number, gatewayId: string | null, now: Ts): boolean {
  const row = s.get(OutboxMessage, id);
  if (!row || row.sent_at !== null || row.failed_at !== null) return false;
  row.sent_at = now;
  row.gateway_id = gatewayId || null;
  row.dispatched_at = row.dispatched_at ?? now;
  // o identificador do WhatsApp é único no histórico (a mesma mensagem nunca é registrada duas vezes)
  const known = gatewayId ? s.scalar("SELECT id FROM message_log WHERE wa_message_id = ?", gatewayId) !== null : false;
  s.add(
    create(MessageLog, {
      wa_message_id: gatewayId && !known ? gatewayId : null,
      wa_id: row.wa_id,
      direction: "out",
      msg_type: row.kind,
      body: clip(redactCpf(row.text || row.filename || "") ?? "", 4000),
    }),
  );
  s.flush();
  return true;
}

/** Erro do gateway: tenta de novo mais tarde (mantendo a ordem da conversa) ou desiste. */
export function markFailed(s: Session, id: number, error: string, retryable: boolean, now: Ts): void {
  const row = s.get(OutboxMessage, id);
  if (!row || row.sent_at !== null || row.failed_at !== null) return;
  row.attempts += 1;
  row.last_error = clip(error, 500);
  row.dispatched_at = null;
  if (!retryable || row.attempts >= MAX_ATTEMPTS) {
    row.failed_at = now;
    console.error(`mensagem ${id} descartada: ${error}`);
  } else {
    row.next_attempt_at = now + backoff(row.attempts);
  }
  s.flush();
}

/** O gateway desconectou: o que estava com ele volta para a fila (ele não repete o que já tinha enviado). */
export function releaseInFlight(s: Session): number {
  const rows = s.all(OutboxMessage, "sent_at IS NULL AND failed_at IS NULL AND dispatched_at IS NOT NULL");
  for (const row of rows) row.dispatched_at = null;
  s.flush();
  return rows.length;
}

export function pendingCount(s: Session): number {
  return s.count(OutboxMessage, "sent_at IS NULL AND failed_at IS NULL");
}
