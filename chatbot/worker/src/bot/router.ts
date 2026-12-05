/**
 * Porta de entrada de cada evento do gateway: deduplica, descobre quem escreveu e chama o fluxo certo.
 *
 * - número de administrador (ou a conversa "comigo" do número do robô) → comandos (`admin`);
 * - sem empresa ou em cadastro → `onboarding`; contrato enviado → `contractFlow`; *APAGAR* antes do contrato
 *   assinado → `signups` (LGPD, art. 18); *MEUS DADOS*, declaração, correção e eliminação em qualquer fase →
 *   `privacy` (LGPD, arts. 18 e 19);
 * - cliente ativo ou suspenso → `clientFlow`; contrato encerrado → faturas e medição enquanto houver comissão a
 *   cobrar (cláusula 11.3), depois só o aviso e o encaminhamento à equipe.
 *
 * Quando alguém da equipe responde pelo próprio celular, o robô fica em silêncio naquela conversa por
 * HUMAN_PAUSE_MINUTES (documentos recebidos nesse intervalo continuam sendo guardados e lidos).
 */
import { create, type Session } from "../db/orm";
import { Client, ClientStatus, Contact, MessageLog } from "../models";
import { MINUTE } from "../timeutil";
import { clip, onlyDigits, redactCpf } from "../util";
import * as admin from "./admin";
import * as billing from "./billing";
import * as clientFlow from "./clientFlow";
import { getOrCreateContact, notifyAdmin, say } from "./common";
import { Inbound, type InboundPayload, type Services } from "./context";
import * as contractFlow from "./contractFlow";
import * as onboarding from "./onboarding";
import * as privacy from "./privacy";
import * as signups from "./signups";
import * as texts from "./texts";

export const GATEWAY_STATUS: Record<string, string> = {
  open: "conectado ✅",
  logged_out: "⚠️ desconectado no celular — pareie o gateway de novo (npm run parear)",
};

/** Trata um evento do gateway. `media` traz os bytes do arquivo (quadro binário do WebSocket). */
export async function handleEvent(sv: Services, payload: InboundPayload | Inbound, media: Uint8Array | null = null): Promise<void> {
  const ev = payload instanceof Inbound ? payload : Inbound.fromPayload(payload, media);
  if (ev.event === "connection") {
    connectionUpdate(sv, ev.status, (payload as InboundPayload).me ?? null);
    return;
  }
  if (!ev.wa_id) return;
  try {
    await sv.db.session(async (s) => {
      if (seen(s, ev)) return;
      if (ev.event === "human_reply") {
        humanReply(sv, s, ev);
        return;
      }
      s.add(
        create(MessageLog, {
          wa_message_id: ev.id,
          wa_id: ev.wa_id,
          direction: "in",
          msg_type: ev.type,
          body: clip(redactCpf(ev.body || ev.filename || "") ?? "", 4000),
        }),
      );
      s.flush();
      await route(sv, s, ev);
    });
  } catch (exc) {
    const err = exc instanceof Error ? exc : new Error(String(exc));
    console.error(`erro ao tratar mensagem ${ev.id} de ${ev.wa_id}:`, err);
    await recordFailure(sv, ev, err);
  }
  sv.onOutbox();
}

/**
 * A mensagem não pôde ser tratada: fica registrada (o gateway pode reenviar; não processa de novo), o cliente recebe
 * uma resposta e a equipe é avisada.
 */
export async function recordFailure(sv: Services, payload: InboundPayload | Inbound, err: Error): Promise<void> {
  const ev = payload instanceof Inbound ? payload : Inbound.fromPayload(payload, null);
  if (!ev.wa_id) return;
  await sv.db.session((s) => {
    if (!seen(s, ev)) {
      s.add(
        create(MessageLog, {
          wa_message_id: ev.id,
          wa_id: ev.wa_id,
          direction: "in",
          msg_type: "erro",
          body: clip(redactCpf(ev.body || ev.filename || "") ?? "", 4000),
        }),
      );
    }
    if (ev.event === "human_reply") return;
    if (isAdmin(sv, ev)) {
      say(s, ev.wa_id, clip(`⚠️ Erro ao executar: ${err.name}: ${err.message}`, 500));
    } else {
      say(s, ev.wa_id, texts.ERROR);
      notifyAdmin(sv, s, "erro", clip(`Erro ao tratar a mensagem de ${ev.wa_id}: ${err.name}: ${err.message}`, 500), { urgent: true });
    }
  });
  sv.onOutbox();
}

/** Estado da conexão do WhatsApp informado pelo gateway. */
export function connectionUpdate(sv: Services, status: string | null, me: string | null = null): void {
  sv.state.set("gateway", GATEWAY_STATUS[status || ""] ?? (status || "desconhecido"));
  sv.state.set("whatsapp_ok", status === "open");
  // "5511999999999:12@s.whatsapp.net" → "5511999999999"
  if (me) sv.state.set("me", onlyDigits(String(me).split(/[:@]/)[0]));
  if (status === "logged_out") console.error("WhatsApp desconectado no celular: é preciso parear o gateway de novo");
}

function seen(s: Session, ev: Inbound): boolean {
  return Boolean(ev.id) && s.scalar("SELECT id FROM message_log WHERE wa_message_id = ?", ev.id) !== null;
}

function humanReply(sv: Services, s: Session, ev: Inbound): void {
  s.add(
    create(MessageLog, {
      wa_message_id: ev.id,
      wa_id: ev.wa_id,
      direction: "out",
      msg_type: "humano",
      body: clip(redactCpf(ev.body || "") ?? "", 4000),
    }),
  );
  const contact = s.first(Contact, "wa_id = ?", ev.wa_id);
  if (contact !== null) contact.human_pause_until = sv.now() + sv.settings.human_pause_minutes * MINUTE;
}

export function isAdmin(sv: Services, ev: Inbound): boolean {
  return ev.self_chat || sv.isAdmin(ev.wa_id);
}

export async function route(sv: Services, s: Session, ev: Inbound): Promise<void> {
  if (isAdmin(sv, ev)) {
    await admin.handle(sv, s, ev);
    return;
  }
  const contact = getOrCreateContact(s, ev.wa_id, ev.push_name);
  contact.last_inbound_at = sv.now();
  const client = contact.client_id ? s.get(Client, contact.client_id) : null;

  if (contact.human_pause_until && contact.human_pause_until > sv.now()) {
    if (ev.has_file && client !== null && (client.status === ClientStatus.ACTIVE || client.status === ClientStatus.LOCKED)) {
      await clientFlow.receiveFiles(sv, s, ev, contact, client, true);
    } else if (ev.has_file && client !== null && client.status === ClientStatus.TERMINATED && billing.collecting(sv, s, client)) {
      await clientFlow.receiveTerminatedFiles(sv, s, ev, contact, client, true);
    }
    return;
  }
  if (ev.type === "audio") return say(s, contact.wa_id, texts.AUDIO);
  if (ev.type === "too_large") return say(s, contact.wa_id, texts.tooLarge(sv.settings.max_doc_mb));
  if (ev.type === "unsupported") return say(s, contact.wa_id, texts.UNSUPPORTED);

  const lgpd = ev.has_file ? null : privacy.requestKind(ev.body);
  if ((client === null || signups.STATUSES.includes(client.status)) && !ev.has_file && signups.wantsErasure(ev.body)) {
    await signups.eraseOnRequest(sv, s, ev, contact, client);
  } else if (privacy.applies(client, lgpd)) {
    // direitos do titular valem em qualquer fase, inclusive com o atendimento suspenso
    await privacy.handle(sv, s, ev, contact, client, lgpd!);
  } else if (client === null || client.status === ClientStatus.ONBOARDING) {
    await onboarding.handle(sv, s, ev, contact);
  } else if (client.status === ClientStatus.AWAITING_SIGNATURE) {
    await contractFlow.handleAwaiting(sv, s, ev, contact, client);
  } else if (client.status === ClientStatus.ACTIVE || client.status === ClientStatus.LOCKED) {
    if (contact.state !== "ativo" && contact.state !== "faq") contact.state = "ativo";
    await clientFlow.handle(sv, s, ev, contact, client);
  } else {
    await clientFlow.handleTerminated(sv, s, ev, contact, client);
  }
}
