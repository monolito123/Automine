/**
 * Cadastros que não chegam ao contrato assinado: os dados saem depois de SIGNUP_KEEP_DAYS dias sem resposta.
 *
 * Quem começa o cadastro informa CNPJ, nome, CPF e e-mail e recebe um contrato com esses dados. Se a pessoa some, nada
 * disso tem mais finalidade (LGPD, arts. 15 e 16). Depois de 90 dias sem mensagem dela (ajustável), o robô apaga o
 * cadastro da empresa, os números ligados a ele, os contratos não assinados (registros e arquivos cifrados), os arquivos
 * que a pessoa mandou, o histórico de mensagens daqueles números e os avisos da equipe sobre o cadastro.
 *
 * Sete dias antes, a pessoa recebe um último convite para concluir, com a data, e a equipe é avisada. Qualquer resposta
 * reinicia o prazo; /guardar segura. A pessoa pode pedir para apagar na hora respondendo *APAGAR* (art. 18, VI).
 *
 * A auditoria continua mostrando o que aconteceu e quando, mas sem o telefone: as ações da pessoa passam a constar como
 * "titular". O registro da eliminação guarda só o CNPJ (cadastro público da empresa).
 *
 * Fora da regra: cadastro com contrato assinado à espera da conferência da equipe, empresa que já foi cliente e cadastro
 * cujo contrato espera os dados da Automine (a demora é da equipe; *APAGAR* continua valendo na hora). Números que só
 * mandaram mensagem, sem confirmar a empresa, saem no mesmo prazo e sem aviso: não há cadastro a perder.
 */
import type { Session } from "../db/orm";
import { Client, ClientStatus, Contact, Contract, Document, audit, runOnce } from "../models";
import { addDays, daysBetween, fmtDate, localDate, type DateStr } from "../timeutil";
import { fmtCnpj, normalize } from "../util";
import { clientContacts, notifyAdmin, say, stripChars } from "./common";
import type { Inbound, Services } from "./context";
import { ISSUE_HOLD } from "./contractFlow";
import * as onboarding from "./onboarding";
import * as privacy from "./privacy";
import { holdOf, placeholders } from "./retention";

export const NOTICE_DAYS = 7;
export const NOTICE_KEY = "cadastro_aviso"; // em Client.profile: data marcada para a eliminação, já avisada
export const SUBJECT = "titular"; // quem passa a constar na auditoria no lugar do telefone
export const STATUSES: readonly string[] = [ClientStatus.ONBOARDING, ClientStatus.AWAITING_SIGNATURE];
const KEEP_CONTRACT = ["assinado", "validado"]; // assinado à espera da equipe, ou já valeu: não é cadastro abandonado
const ERASE_WORDS = new Set([
  "apagar", "apagar meus dados", "apague meus dados", "excluir meus dados", "exclua meus dados", "apagar cadastro", "excluir cadastro",
  "apagar meu cadastro", "excluir meu cadastro",
]);

/** Por que os dados do cadastro não saem sozinhos; null se é só cadastro (pode apagar). */
export function keptBecause(s: Session, client: Client): string | null {
  if (!STATUSES.includes(client.status) || client.activated_at) return "empresa que já foi cliente";
  if (holdOf(client)) return "guarda pedida pela equipe";
  if (s.scalar(`SELECT id FROM contracts WHERE client_id = ? AND status IN ${placeholders(KEEP_CONTRACT.length)} LIMIT 1`, client.id, ...KEEP_CONTRACT) !== null) {
    return "contrato assinado à espera da conferência";
  }
  for (const table of ["opportunities", "invoices", "obligations", "price_points"]) {
    if (s.scalar(`SELECT id FROM ${table} WHERE client_id = ? LIMIT 1`, client.id) !== null) {
      return "há registros de cliente (economias, faturas ou pendências)";
    }
  }
  return null;
}

export function erasable(s: Session, client: Client): boolean {
  return keptBecause(s, client) === null;
}

/** Contrato pronto para sair, à espera dos dados da Automine: o prazo de eliminação não corre contra a pessoa. */
export function awaitingIssue(s: Session, client: Client): boolean {
  return clientContacts(s, client).some((c) => c.state === ISSUE_HOLD);
}

/** Por que o cadastro não sai sozinho pelo prazo (inclui a espera pelos dados da Automine); null se pode sair. */
export function heldBecause(s: Session, client: Client): string | null {
  return keptBecause(s, client) ?? (awaitingIssue(s, client) ? "contrato à espera dos dados da Automine" : null);
}

/** Data da última mensagem de qualquer número do cadastro (ou da criação, se não houver número). */
export function lastActivity(s: Session, client: Client): DateStr {
  const seen = clientContacts(s, client).map((c) => c.last_inbound_at || c.created_at);
  return localDate(seen.length ? Math.max(...seen) : client.created_at);
}

/** Quando os dados do cadastro saem; null se ficam (fora da regra ou com guarda). */
export function deletionDate(sv: Services, s: Session, client: Client): DateStr | null {
  if (heldBecause(s, client) !== null) return null;
  const due = addDays(lastActivity(s, client), sv.settings.signup_keep_days);
  const notice: string | undefined = (client.profile || {})[NOTICE_KEY];
  return notice ? (notice > due ? notice : due) : due;
}

/** Rotina diária: avisa 7 dias antes e apaga os cadastros parados. Devolve quantos cadastros e números saíram. */
export function cleanup(sv: Services, s: Session): number {
  const today = sv.today();
  let removed = 0;
  for (const client of s.all(Client, `status IN ${placeholders(STATUSES.length)} ORDER BY id`, ...STATUSES)) {
    if (heldBecause(s, client) !== null) continue;
    const due = addDays(lastActivity(s, client), sv.settings.signup_keep_days);
    let notice: string | null = (client.profile || {})[NOTICE_KEY] || null;
    if (notice && notice < due) {
      // a pessoa respondeu depois do aviso: prazo novo, aviso novo
      const prof = { ...(client.profile || {}) };
      delete prof[NOTICE_KEY];
      client.profile = prof;
      notice = null;
    }
    if (notice === null) {
      if (daysBetween(today, due) <= NOTICE_DAYS) {
        const minimum = addDays(today, NOTICE_DAYS);
        const when = due > minimum ? due : minimum; // nada sai sem 7 dias de aviso
        announce(sv, s, client, when);
        client.profile = { ...(client.profile || {}), [NOTICE_KEY]: when };
      }
    } else if (today >= notice && eliminate(sv, s, client)) {
      removed += 1;
    }
  }
  return removed + bareContacts(sv, s);
}

function announce(sv: Services, s: Session, client: Client, when: DateStr): void {
  const since = fmtDate(lastActivity(s, client));
  const contract = s.first(Contract, "client_id = ? AND status = 'enviado' ORDER BY id DESC", client.id);
  const step = contract
    ? `Falta só assinar o contrato ${contract.code} no gov.br: responda *1* para recebê-lo de novo.`
    : "Falta pouco: é só responder a pergunta abaixo que eu continuo de onde paramos.";
  const issued = s.scalar("SELECT id FROM contracts WHERE client_id = ? LIMIT 1", client.id) !== null;
  const data = issued ? "nome, CPF, e-mail e o contrato não assinado" : "nome, CPF e e-mail";
  for (const c of clientContacts(s, client)) {
    say(
      s, c.wa_id,
      `Oi${c.first_name ? ", " + c.first_name : ""}! O cadastro da *${client.display_name}* na Automine está parado desde ${since}. ` +
        `${step}\n\nSe não houver resposta até ${fmtDate(when)}, apago os dados que você informou (${data}), como prevê a LGPD. ` +
        "Se preferir que eu apague agora, responda *APAGAR*. 🔒",
    );
    if (contract === null) onboarding.repeatQuestion(s, c, client);
  }
  notifyAdmin(
    sv, s, "cadastro_parado",
    `Cadastro parado desde ${since}: em ${fmtDate(when)} saem os dados (números${issued ? ", contrato não assinado" : ""} e mensagens), ` +
      `como prevê a LGPD. A pessoa foi avisada. Para manter: /guardar ${client.cnpj} <motivo>.`,
    { client },
  );
}

/**
 * Histórico de mensagens e fila de envio desses números. Da mensagem em tratamento fica só o identificador, para não
 * tratá-la de novo se o gateway reenviar.
 */
function forget(s: Session, waIds: string[], keepMessage: string | null = null): number {
  if (!waIds.length) return 0;
  const inList = placeholders(waIds.length);
  const keep = keepMessage || "";
  const where = `wa_id IN ${inList} AND (wa_message_id IS NULL OR wa_message_id != ?)`;
  const gone = Number(s.scalar(`SELECT COUNT(*) FROM message_log WHERE ${where}`, ...waIds, keep) ?? 0);
  s.execRaw("message_log", `DELETE FROM message_log WHERE ${where}`, ...waIds, keep);
  s.execRaw("message_log", `UPDATE message_log SET body = NULL, wa_id = ? WHERE wa_id IN ${inList}`, SUBJECT, ...waIds);
  s.execRaw("outbox", `DELETE FROM outbox WHERE wa_id IN ${inList}`, ...waIds);
  s.execRaw("audit_log", `UPDATE audit_log SET actor = ? WHERE actor IN ${inList}`, SUBJECT, ...waIds);
  return gone;
}

/** Apaga o cadastro: primeiro os arquivos (se algum falhar, tenta de novo amanhã), depois os registros. */
export function eliminate(sv: Services, s: Session, client: Client, reason = "prazo", keepMessage: string | null = null): boolean {
  const cid = client.id;
  const cnpj = client.cnpj;
  const contacts = clientContacts(s, client);
  const waIds = contacts.map((c) => c.wa_id);
  const contracts = s.all(Contract, "client_id = ? ORDER BY id", cid);
  const contactIds = contacts.map((c) => c.id);
  const docs = contactIds.length
    ? s.all(Document, `client_id = ? OR contact_id IN ${placeholders(contactIds.length)} ORDER BY id`, cid, ...contactIds)
    : s.all(Document, "client_id = ? ORDER BY id", cid);
  const files = new Set<string>();
  for (const c of contracts) for (const p of [c.pdf_path, c.signed_pdf_path, c.countersigned_pdf_path]) if (p) files.add(p);
  for (const d of docs) {
    if (d.storage_path) files.add(d.storage_path);
    if (d.text_path) files.add(d.text_path);
  }
  for (const path of privacy.sentFilePaths(client)) files.add(path);
  try {
    for (const path of [...files].sort()) sv.storage.delete(path);
  } catch (exc) {
    console.warn(`cadastro ${cid}: arquivo não apagado (${String(exc)}); tento de novo amanhã`);
    if (runOnce(s, "cadastro_erro_arquivo", `${cid}:${sv.today()}`)) {
      notifyAdmin(sv, s, "erro_cadastro", `Não consegui apagar um arquivo do cadastro (${String(exc)}); tento de novo amanhã.`, { client, urgent: true });
    }
    return false;
  }
  const messages = forget(s, waIds, keepMessage);
  if (files.size) {
    const paths = [...files];
    s.execRaw("outbox", `DELETE FROM outbox WHERE storage_path IN ${placeholders(paths.length)} AND sent_at IS NULL`, ...paths);
  }
  s.execRaw("notifications", "DELETE FROM notifications WHERE client_id = ?", cid);
  for (const row of [...docs, ...contracts]) s.delete(row);
  s.flush();
  for (const c of contacts) s.delete(c);
  s.flush();
  s.delete(client);
  s.flush();
  audit(s, "sistema", "cadastro_eliminado", cid, "client", cid, {
    cnpj, motivo: reason, numeros: waIds.length, contratos: contracts.length, arquivos: files.size, mensagens: messages,
  });
  const why = reason === "pedido" ? "a pedido da pessoa (LGPD, art. 18)" : `depois de ${sv.settings.signup_keep_days} dias sem resposta (LGPD)`;
  notifyAdmin(
    sv, s, "cadastro_eliminado",
    `Cadastro ${fmtCnpj(cnpj)} apagado ${why}: ${waIds.length} número(s), ${contracts.length} contrato(s) não assinado(s), ` +
      `${files.size} arquivo(s) e ${messages} mensagem(ns).`,
  );
  return true;
}

/** Números que nunca chegaram a confirmar a empresa: saem no mesmo prazo, sem aviso (não há cadastro a perder). */
function bareContacts(sv: Services, s: Session): number {
  const today = sv.today();
  const old = s
    .all(Contact, "client_id IS NULL ORDER BY id")
    .filter((c) => addDays(localDate(c.last_inbound_at || c.created_at), sv.settings.signup_keep_days) <= today);
  if (!old.length) return 0;
  eraseContacts(sv, s, old);
  audit(s, "sistema", "contatos_eliminados", null, null, null, { quantidade: old.length });
  return old.length;
}

function eraseContacts(sv: Services, s: Session, contacts: Contact[], keepMessage: string | null = null): void {
  const ids = contacts.map((c) => c.id);
  const docs = ids.length ? s.all(Document, `contact_id IN ${placeholders(ids.length)} ORDER BY id`, ...ids) : [];
  for (const d of docs) {
    if (d.storage_path) sv.storage.delete(d.storage_path);
    if (d.text_path) sv.storage.delete(d.text_path);
    s.delete(d);
  }
  forget(s, contacts.map((c) => c.wa_id), keepMessage);
  s.flush();
  for (const c of contacts) s.delete(c);
  s.flush();
}

export function wantsErasure(text: string | null | undefined): boolean {
  return ERASE_WORDS.has(stripChars(normalize(text || ""), " .!"));
}

/** A pessoa pediu para apagar (LGPD, art. 18, VI): apaga na hora o que é só cadastro; o resto vai para a equipe. */
export async function eraseOnRequest(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client | null): Promise<void> {
  if (client === null) {
    eraseContacts(sv, s, [contact], ev.id);
    audit(s, "sistema", "contatos_eliminados", null, null, null, { quantidade: 1, motivo: "pedido" });
    say(s, ev.wa_id, "Pronto: apaguei este número e as mensagens da nossa conversa. Se quiser voltar, é só mandar o CNPJ da empresa. 👋");
    return;
  }
  const why = keptBecause(s, client);
  if (why) {
    const [req, isNew] = privacy.register(sv, s, client, contact, privacy.ERASURE, ev.body || "");
    const due = fmtDate(req.prazo);
    if (isNew) {
      notifyAdmin(
        sv, s, "pedido_eliminacao",
        `${contact.name || contact.profile_name || "O titular"} (${contact.wa_id}) pediu para apagar os dados do cadastro ` +
          `(LGPD, art. 18, VI), que ficaram: ${why}. Responda por aqui até ${due} e registre: /lgpd ${client.cnpj} ok [nota].`,
        { client, urgent: true },
      );
    }
    say(s, ev.wa_id, `Recebi o pedido e passei para a equipe, que confere o que pode ser apagado e responde por aqui até ${due}. 🔒`);
    return;
  }
  if (eliminate(sv, s, client, "pedido", ev.id)) {
    say(
      s, ev.wa_id,
      "Pronto: apaguei os dados do cadastro (nome, CPF, e-mail e o contrato não assinado) e as mensagens da nossa conversa. " +
        "Se quiser recomeçar, é só mandar o CNPJ da empresa. 👋",
    );
  } else {
    say(s, ev.wa_id, "Recebi o pedido e já avisei a equipe: os dados saem em seguida. 🔒");
  }
}
