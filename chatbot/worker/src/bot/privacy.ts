/**
 * Pedidos do titular dos dados (LGPD, arts. 18 e 19): ver o que está guardado, receber a declaração completa, corrigir
 * e pedir a eliminação — inclusive depois do contrato assinado e com o atendimento suspenso.
 *
 * - *MEUS DADOS* (ou "LGPD", "quais dados vocês guardam"…): o resumo sai na hora, em formato simplificado (art. 19, I):
 *   cadastro (CPF e e-mail mascarados), o que está guardado, para quê e até quando.
 * - *DECLARAÇÃO COMPLETA* (art. 19, II): o robô gera na hora o PDF com a origem de cada dado, as finalidades, os
 *   critérios, o compartilhamento e a guarda, e a cópia eletrônica em JSON (art. 19, § 3º); o pedido fica respondido e a
 *   equipe recebe o PDF. Pedido repetido em 24 horas recebe os mesmos arquivos; eles saem depois de SENT_COPY_DAYS.
 * - *CÓPIA DOS DOCUMENTOS*: devolve os arquivos que a pessoa mandou por este número e seguem guardados, DOC_COPY_MAX por
 *   vez, dos mais recentes aos mais antigos (um novo pedido continua de onde o anterior parou). Os de outros números da
 *   empresa ficam de fora: cada número recebe o que mandou.
 * - Correção (art. 18, III) e eliminação (art. 18, VI) viram pedidos com prazo de DEADLINE_DAYS dias: a equipe é avisada
 *   na hora, lembrada perto do vencimento e no atraso, e registra a resposta com /lgpd <cliente> ok. A declaração também,
 *   se a geração automática falhar.
 * - Eliminação com o contrato em vigor: os dados são necessários para cumpri-lo (art. 7º, V). O robô explica, mostra o que
 *   acontece depois do encerramento (cláusula 9.5) e passa o pedido à equipe. Com o contrato encerrado, mostra o prazo de
 *   cada grupo de documentos (retention). Antes da assinatura, *APAGAR* continua apagando na hora (signups).
 *
 * Os pedidos ficam em Client.profile.lgpd; a auditoria registra cada pedido e cada resposta.
 */
import { renderDeclarationPdf } from "../contracts/declaration";
import type { Session } from "../db/orm";
import { KINDS } from "../documents/kinds";
import { pyRe } from "../documents/pyre";
import { AuditLog, Client, ClientStatus, Contact, Contract, Document, audit } from "../models";
import { addDays, competenceLabel, DAY, daysBetween, fmtDate, fmtDatetime, type DateStr } from "../timeutil";
import { fmtCnpj, fmtPhone, maskCpf, maskEmail, normalize, utf8 } from "../util";
import { clientContacts, notifyAdmin, say, stripChars } from "./common";
import type { Inbound, Services } from "./context";
import { countByKind, dataCopy, declarationView, type CopyRequest } from "./personalData";
import * as retention from "./retention";
import * as signups from "./signups";
import { queueDocument } from "./transport";

export const ACCESS = "acesso";
export const DECLARATION = "declaracao";
export const CORRECTION = "correcao";
export const ERASURE = "eliminacao";
export const CLARIFY = "esclarecer";
export const DOC_COPY = "copia_documentos";
const LABELS: Record<string, string> = {
  [DECLARATION]: "a declaração completa dos dados (LGPD, art. 19, II)",
  [CORRECTION]: "a correção dos dados (LGPD, art. 18, III)",
  [ERASURE]: "a eliminação dos dados (LGPD, art. 18, VI)",
};
export const SHORT: Record<string, string> = { [DECLARATION]: "declaração completa", [CORRECTION]: "correção", [ERASURE]: "eliminação" };
export const KEY = "lgpd"; // em Client.profile
export const DEADLINE_DAYS = 15; // art. 19, II
/** Documentos devolvidos por pedido (o gateway envia 20 por minuto: 30 chegam em um minuto e meio). */
export const DOC_COPY_MAX = 30;
/** A declaração e a cópia enviadas ficam guardadas para reenvio por este tempo; depois, fica só o registro do pedido. */
export const SENT_COPY_DAYS = 30;
const COPY_ACTION = "lgpd_copia_documentos"; // auditoria: cada lote enviado, com onde parou (antes_de)
const REMIND_DAYS = 3; // a rotina diária só roda em dia útil: 3 dias cobrem o fim de semana
const SIGNED: readonly string[] = [ClientStatus.ACTIVE, ClientStatus.LOCKED, ClientStatus.TERMINATED];

const PERSONAL = pyRe("\\b(meus dados|minhas informacoes|meu cadastro|dados pessoais|meu cpf|meus registros|lgpd|(sobre|a respeito de) mim)\\b");
const ERASE = pyRe("\\b(apag|exclu|elimin|delet|remov|esquec)\\w*");
const CORRECT = pyRe("\\b(corrig|atualiz|alter|retific)\\w*");
const CORRECT_FIELD = pyRe("^(corrigir|corrija|retificar)\\b.*\\b(e-?mail|nome|cpf|telefone|celular|numero|endereco)\\b");
const ACCESS_RE = pyRe(
  "\\b(quais|que|ver|veja|mostr\\w*|consult\\w*|acess\\w*|saber|sabe|guard\\w*|armazen\\w*|tem|tratam\\w*|usam|uso|resumo|lista)\\b",
);
const DECLARATION_RE = pyRe("\\b(declaracao|portabilidade|copia)\\b");
const DOC_COPY_RE = pyRe("\\bcopias? d[aoe]s? (meus |nossos )?(documentos|arquivos)\\b");
const DOC_COPY_BARE = pyRe("^(a |uma )?copias? d[aoe]s? (meus |nossos )?(documentos|arquivos)$");
// "segue a cópia dos documentos" e "vou mandar a cópia dos documentos" não são pedidos: vale o comando sozinho ou um
// pedido explícito de quem quer receber
const ASKING = pyRe(
  "\\b(quero|queria|preciso|gostaria|solicito|peco|pedir|receber|me (manda|mande|envia|envie|devolve|devolva)|" +
    "pode(m|ria)? (me )?(mandar|enviar|devolver)|devolv\\w*)\\b",
);
const SENDING = pyRe(
  "\\b((vou|vamos|quero|queria|preciso|irei|estou|estamos|posso) (te |lhe |lhes )?(mandar|enviar|mandando|enviando|anexar)|" +
    "segue|seguem|anexo|anexei|enviei|mandei|envio|mando)\\b[^.?!]*\\bcopia",
);
const ACCESS_WORDS = new Set(["meus dados", "lgpd", "privacidade", "dados pessoais", "meus dados pessoais", "politica de privacidade"]);
const BARE_ERASE = new Set(["apagar", "excluir", "deletar", "apagar tudo", "excluir tudo"]);

const PURPOSE =
  "Cumprir o contrato (LGPD, art. 7º, V): ler os documentos, calcular e medir as economias, faturar a comissão e cumprir " +
  "obrigações legais (art. 7º, II). Não vendemos nem cedemos seus dados; os preços de compra entram na comparação entre " +
  "clientes sem identificar a empresa (cláusula 9.3).";
const AI_NOTE =
  " Documentos que a leitura automática não entende podem passar por um provedor de IA contratado, que não os usa para " +
  "treinar modelos (cláusulas 9.2 e 9.3).";
const AFTER_END_RULES =
  "Depois do encerramento (cláusula 9.5), as cópias operacionais saem em até 30 dias; os documentos de economias " +
  "apresentadas ficam 12 meses; as provas de comissão e o histórico das conversas, 5 anos; o contrato assinado fica como registro.";
const AFTER_END = "Enquanto o contrato durar. " + AFTER_END_RULES;
const FOOTER =
  "Declaração completa, com origem, critérios e cópia eletrônica (art. 19, II): responda *DECLARAÇÃO COMPLETA*. Os " +
  "arquivos que você mandou: *CÓPIA DOS DOCUMENTOS*. Corrigir: *CORRIGIR* e o dado certo (ex.: CORRIGIR e-mail " +
  "nome@empresa.com.br). Eliminação: *APAGAR MEUS DADOS*.";

/** Que pedido do titular a mensagem faz (ACCESS, DECLARATION, DOC_COPY, CORRECTION, ERASURE, CLARIFY), ou null. */
export function requestKind(text: string | null | undefined): string | null {
  const n = stripChars(normalize(text || ""), " .!?");
  if (!n) return null;
  if (BARE_ERASE.has(n)) return CLARIFY;
  if (DOC_COPY_BARE.test(n) || (DOC_COPY_RE.test(n) && ASKING.test(n) && !SENDING.test(n))) return DOC_COPY;
  const personal = PERSONAL.test(n);
  if (n.includes("declaracao completa") || (personal && DECLARATION_RE.test(n))) return DECLARATION;
  if (personal && ERASE.test(n)) return ERASURE;
  if (CORRECT_FIELD.test(n) || (personal && CORRECT.test(n))) return CORRECTION;
  if (ACCESS_WORDS.has(n) || (personal && ACCESS_RE.test(n))) return ACCESS;
  return null;
}

/** Correção antes da assinatura fica com o cadastro, que tem o próprio *corrigir* (onboarding e contractFlow). */
export function applies(client: Client | null, kind: string | null): boolean {
  return Boolean(kind) && !(kind === CORRECTION && (client === null || !SIGNED.includes(client.status)));
}

export async function handle(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client | null, kind: string): Promise<void> {
  if (kind === ACCESS || (client === null && (kind === DECLARATION || kind === CORRECTION || kind === DOC_COPY))) {
    say(s, contact.wa_id, summary(sv, s, contact, client));
    audit(s, contact.wa_id, "lgpd_acesso", client ? client.id : null, "contact", contact.id);
    return;
  }
  if (kind === CLARIFY) {
    say(
      s, contact.wa_id,
      "Quer pedir a eliminação dos seus dados pessoais? Responda *APAGAR MEUS DADOS*. Para ver o que guardamos, *MEUS DADOS*. " +
        "Para falar com a equipe, *ESPECIALISTA*.",
    );
    return;
  }
  if (kind === ERASURE && (client === null || !SIGNED.includes(client.status))) {
    say(s, contact.wa_id, "Para apagar agora o cadastro e as mensagens desta conversa, responda *APAGAR*.");
    return;
  }
  if (kind === DOC_COPY) {
    sendDocuments(sv, s, client!, contact);
    return;
  }
  if (kind === DECLARATION && resendDeclaration(sv, s, client!, contact)) return;
  const [req, isNew] = register(sv, s, client!, contact, kind, ev.body || "");
  if (kind === DECLARATION && (await sendDeclaration(sv, s, client!, contact, req))) return;
  if (isNew || kind === CORRECTION) {
    // correção: cada mensagem pode trazer o dado certo
    notifyAdmin(sv, s, "pedido_lgpd", teamText(sv, s, client!, req, ev.body || ""), { client, urgent: true });
  }
  say(s, contact.wa_id, reply(sv, s, client!, kind, req.prazo));
}

function reply(sv: Services, s: Session, client: Client, kind: string, due: DateStr): string {
  const when = `A equipe responde por aqui até ${fmtDate(due)}.`;
  if (kind === DECLARATION) {
    return (
      "Pedido registrado ✅ A declaração completa dos seus dados (origem, finalidade, critérios e cópia do que guardamos — " +
      `LGPD, art. 19, II) sai por aqui até ${fmtDate(due)}. O resumo está em *MEUS DADOS*.`
    );
  }
  if (kind === CORRECTION) {
    return `Pedido de correção registrado ✅ ${when} Se ainda não mandou o dado certo, envie assim: *CORRIGIR e-mail nome@empresa.com.br* (ou nome, telefone…).`;
  }
  if (client.status === ClientStatus.TERMINATED) {
    return (
      "🔒 Pedido de eliminação registrado (LGPD, art. 18, VI).\n\n" + untilLines(sv, s, client).join("\n") +
      "\n\nO que a lei e o contrato não obrigam a guardar pode sair antes: " + when[0]!.toLowerCase() + when.slice(1)
    );
  }
  return (
    "🔒 Pedido de eliminação registrado (LGPD, art. 18, VI).\n\n" +
    "Enquanto o contrato estiver em vigor, os dados são necessários para cumpri-lo (art. 7º, V): sem eles não há como analisar " +
    "os documentos, medir a economia nem faturar a comissão. Para apagar, o contrato precisa ser encerrado — depois dos " +
    "primeiros 90 dias, com 30 dias de aviso (cláusula 11).\n\n" + AFTER_END_RULES + "\n\n" + when
  );
}

function teamText(sv: Services, s: Session, client: Client, req: LgpdRequest, text: string): string {
  let out = `${who(req)} pediu ${LABELS[req.tipo]}: “${text.trim().slice(0, 300)}”. Prazo: ${fmtDate(req.prazo)} (pedido nº ${req.n}). `;
  if (req.tipo === DECLARATION) out += `Documentos guardados: /docs ${client.cnpj}. `;
  else if (req.tipo === CORRECTION) out += "Corrija o cadastro e confirme com a pessoa. ";
  else if (client.status === ClientStatus.TERMINATED && client.terminated_at) {
    out += "Plano de guarda (cláusula 9.5):\n" + retention.planLines(s, client, sv.today()).join("\n") + "\n";
  } else {
    out += "Contrato em vigor: os dados seguem necessários (art. 7º, V). Explique e, se a pessoa quiser encerrar, siga a cláusula 11 (/encerrar). ";
  }
  return out + `Ao responder: /lgpd ${client.cnpj} ok [nota].`;
}

// --------------------------------------------------------------------------- declaração completa na hora (art. 19, II)

function who(req: LgpdRequest): string {
  return `${req.nome || "O titular"} (${fmtPhone(req.numero)})`;
}

/** Pedidos desta pessoa, como entram na cópia eletrônica (sem as notas internas da equipe). */
function copyRequests(client: Client, contact: Contact, current: LgpdRequest, today: DateStr): CopyRequest[] {
  return requestsOf(client)
    .filter((r) => r.numero === contact.wa_id)
    .map((r) => ({
      numero: r.n,
      tipo: SHORT[r.tipo] || r.tipo,
      em: r.em,
      prazo: r.prazo,
      texto: r.texto,
      respondido_em: r.n === current.n ? today : r.resposta ? r.resposta.em : null,
    }));
}

function queueFiles(s: Session, waId: string, files: SentFiles): void {
  queueDocument(s, waId, files.pdf, files.pdf_nome, "application/pdf");
  queueDocument(s, waId, files.json, files.json_nome, "application/json");
}

/**
 * Gera a declaração (PDF) e a cópia eletrônica (JSON), envia as duas e registra o pedido como respondido. Se a geração
 * falhar, devolve false e o pedido segue o caminho de antes: a equipe é avisada e responde no prazo.
 */
async function sendDeclaration(sv: Services, s: Session, client: Client, contact: Contact, req: LgpdRequest): Promise<boolean> {
  const today = sv.today();
  const base = `${client.cnpj}-${today}`;
  const names = { pdf: `declaracao-de-dados-${base}.pdf`, json: `copia-dos-dados-${base}.json` };
  const saved: string[] = [];
  let files: SentFiles;
  try {
    const view = declarationView(sv, s, client, contact, {
      numero: req.n, assinado: SIGNED.includes(client.status), guarda: untilLines(sv, s, client), copia: names.json,
    });
    const pdf = await renderDeclarationPdf(view, sv.settings.company);
    const json = utf8(JSON.stringify(dataCopy(sv, s, client, contact, copyRequests(client, contact, req, today)), null, 2));
    for (const [data, suffix] of [[pdf, ".pdf"], [json, ".json"]] as const) saved.push((await sv.storage.put(data, "lgpd", suffix))[0]);
    files = { pdf: saved[0]!, pdf_nome: names.pdf, json: saved[1]!, json_nome: names.json };
  } catch (exc) {
    console.error(`declaração LGPD do cliente ${client.id} não gerada: ${String(exc)}`);
    for (const path of saved) sv.storage.delete(path);
    return false;
  }
  close(s, client, "sistema", req.n, "declaração e cópia eletrônica enviadas na hora pelo robô", today, { ts: sv.now(), arquivos: files });
  const mine = s.count(Document, "client_id = ? AND contact_id = ? AND status != ?", client.id, contact.id, retention.DELETED);
  say(
    s, contact.wa_id,
    `📄 *Declaração completa dos seus dados* (LGPD, art. 19, II) — pedido nº ${req.n}\n\n` +
      "Seguem dois arquivos:\n" +
      "• o PDF, com cada dado guardado e a origem dele, para que usamos, os critérios, com quem compartilhamos e até quando guardamos;\n" +
      "• a cópia eletrônica, em formato aberto (JSON), que outros programas conseguem ler (art. 19, § 3º).\n\n" +
      (mine ? "Os arquivos que você mandou por este número também podem voltar: responda *CÓPIA DOS DOCUMENTOS*.\n" : "") +
      "Dúvidas: *ESPECIALISTA*. Algo errado no cadastro: *CORRIGIR* e o dado certo.",
  );
  queueFiles(s, contact.wa_id, files);
  notifyAdmin(
    sv, s, "pedido_lgpd",
    `${who(req)} pediu ${LABELS[DECLARATION]}. O robô gerou e enviou na hora a declaração (segue) e a cópia eletrônica; ` +
      `o pedido nº ${req.n} ficou registrado como respondido.`,
    { client, document: [files.pdf, files.pdf_nome] },
  );
  return true;
}

/** A mesma pessoa pediu de novo em menos de 24 horas: reenvia os mesmos arquivos, sem gerar outra declaração. */
function resendDeclaration(sv: Services, s: Session, client: Client, contact: Contact): boolean {
  const last = requestsOf(client).filter((r) => r.tipo === DECLARATION && r.numero === contact.wa_id && r.resposta?.arquivos).pop();
  const ts = last?.resposta?.ts ?? 0;
  if (!last || sv.now() - ts >= DAY) return false;
  const files = last.resposta!.arquivos!;
  if (!sv.storage.exists(files.pdf) || !sv.storage.exists(files.json)) return false;
  say(
    s, contact.wa_id,
    `📄 Reenviando a declaração do pedido nº ${last.n}, gerada em ${fmtDatetime(ts)} com o que estava guardado naquele ` +
      `momento. Uma nova pode ser pedida a partir de ${fmtDatetime(ts + DAY)}.`,
  );
  queueFiles(s, contact.wa_id, files);
  audit(s, contact.wa_id, "lgpd_declaracao_reenviada", client.id, "client", client.id, { pedido: last.n });
  return true;
}

// --------------------------------------------------------------------------- cópia dos documentos

/**
 * Devolve os arquivos que esta pessoa mandou e seguem guardados, DOC_COPY_MAX por vez, dos mais recentes aos mais
 * antigos; um novo pedido nas 24 horas seguintes continua de onde o anterior parou. Com tudo enviado, um envio completo
 * novo só depois de 24 horas (um pedido repetido sem querer não vira uma rajada de arquivos).
 */
function sendDocuments(sv: Services, s: Session, client: Client, contact: Contact): void {
  const kept = s.all(Document, "client_id = ? AND status != ? ORDER BY id", client.id, retention.DELETED).filter((d) => d.storage_path);
  const mine = kept.filter((d) => d.contact_id === contact.id);
  const others = kept.length - mine.length;
  const othersNote = others
    ? `\n\nOs ${others} documento(s) mandados por outros números da empresa (ou pela equipe) não entram: cada número recebe o ` +
      "que mandou. Para recebê-los aqui, responda *ESPECIALISTA*."
    : "";
  if (!mine.length) {
    say(s, contact.wa_id, "Não há documentos mandados por este número guardados." + othersNote);
    return;
  }
  const last = s.first(AuditLog, "actor = ? AND action = ? ORDER BY id DESC", contact.wa_id, COPY_ACTION);
  const recent = last && sv.now() - last.created_at < DAY ? last : null;
  const stop = recent ? Number(recent.details.antes_de || 0) : 0;
  const pending = stop ? mine.filter((d) => d.id < stop) : recent ? [] : mine;
  if (!pending.length) {
    say(
      s, contact.wa_id,
      `Os documentos que você mandou foram enviados em ${fmtDatetime(recent!.created_at)} e podem levar alguns minutos para ` +
        `chegar. Um novo envio pode ser pedido a partir de ${fmtDatetime(recent!.created_at + DAY)}.`,
    );
    return;
  }
  const batch = pending.slice(-DOC_COPY_MAX);
  const rest = pending.length - batch.length;
  const span = batch.length > 1
    ? `recebidos de ${fmtDate(batch[0]!.created_at)} a ${fmtDate(batch[batch.length - 1]!.created_at)}`
    : `recebido em ${fmtDate(batch[0]!.created_at)}`;
  say(
    s, contact.wa_id,
    `📎 Enviando ${batch.length} documento(s) que você mandou por este número (${span}). Eles chegam em seguida, aos poucos.` +
      (rest ? `\n\nFaltam ${rest} mais antigo(s): quando estes chegarem, responda de novo *CÓPIA DOS DOCUMENTOS*.` : "") +
      othersNote,
  );
  for (const d of batch) {
    const label = KINDS[d.kind] ? KINDS[d.kind]!.label : d.kind;
    const caption = `${label}${d.competence ? ` · ${competenceLabel(d.competence)}` : ""} · recebido em ${fmtDate(d.created_at)}`;
    queueDocument(s, contact.wa_id, d.storage_path, d.filename || `documento-${d.id}`, d.mime || "application/octet-stream", caption);
  }
  audit(s, contact.wa_id, COPY_ACTION, client.id, "client", client.id, { enviados: batch.length, restam: rest, antes_de: rest ? batch[0]!.id : 0 });
  notifyAdmin(
    sv, s, "pedido_lgpd",
    `${contact.name || contact.profile_name || "O titular"} (${fmtPhone(contact.wa_id)}) pediu a cópia dos documentos que ` +
      `mandou: ${batch.length} enviado(s)${rest ? `; faltam ${rest}, que a pessoa pede de novo` : ""}.`,
    { client },
  );
}

// --------------------------------------------------------------------------- resumo (art. 19, I)

export function summary(sv: Services, s: Session, contact: Contact, client: Client | null): string {
  const lines = ["🔒 *Seus dados na Automine* (resumo — LGPD, art. 19, I)", "", "*Cadastro*"];
  if (contact.name) lines.push(`• Nome: ${contact.name}`);
  if (contact.cpf) lines.push(`• CPF: ${maskCpf(contact.cpf)}`);
  if (contact.email) lines.push(`• E-mail: ${maskEmail(contact.email)}`);
  lines.push(`• WhatsApp: ${fmtPhone(contact.wa_id)}`);
  const messages = Number(s.scalar("SELECT COUNT(*) FROM message_log WHERE wa_id = ?", contact.wa_id) ?? 0);
  if (client === null) {
    lines.push(
      "",
      `Sem empresa cadastrada, guardamos só este número e as ${messages} mensagens desta conversa. Sem resposta, saem em até ` +
        `${sv.settings.signup_keep_days} dias. Para apagar agora, responda *APAGAR*.`,
    );
    return lines.join("\n");
  }
  lines.push(`• Empresa: ${client.display_name} (CNPJ ${fmtCnpj(client.cnpj)})`);
  const others = clientContacts(s, client).length - 1;
  if (others > 0) lines.push(`• Outros números da empresa: ${others}`);
  lines.push("", "*O que está guardado*", ...storedLines(s, client), `• Mensagens desta conversa: ${messages}`);
  if (SIGNED.includes(client.status)) lines.push("", "*Para quê*", PURPOSE + (sv.settings.llm_enabled ? AI_NOTE : ""));
  else lines.push("", "*Para quê*", "Preparar e enviar o contrato (LGPD, art. 7º, V: procedimentos preliminares).");
  lines.push("", "*Até quando*", ...untilLines(sv, s, client));
  lines.push("", SIGNED.includes(client.status) ? FOOTER : "Para apagar agora o cadastro e a conversa, responda *APAGAR*.");
  return lines.join("\n");
}

function storedLines(s: Session, client: Client): string[] {
  const docs = s.all(Document, "client_id = ? AND status != ? ORDER BY id", client.id, retention.DELETED);
  const lines: string[] = [];
  if (docs.length) {
    const comps = docs.map((d) => d.competence).filter((c): c is string => Boolean(c)).sort();
    const span = comps.length ? ` (${competenceLabel(comps[0])} a ${competenceLabel(comps[comps.length - 1])})` : "";
    lines.push(`• ${docs.length} documento(s) cifrado(s)${span}:`);
    const byKind = countByKind(docs);
    for (const [label, n] of byKind.slice(0, 6)) lines.push(`   – ${label}: ${n}`);
    if (byKind.length > 6) lines.push(`   – outros ${byKind.length - 6} tipo(s): ${byKind.slice(6).reduce((t, [, n]) => t + n, 0)}`);
  } else {
    lines.push("• Nenhum documento guardado");
  }
  const gone = s.count(Document, "client_id = ? AND status = ?", client.id, retention.DELETED);
  if (gone) lines.push(`• Documentos já eliminados (fica só o registro de que existiram): ${gone}`);
  const signed = s.first(Contract, "client_id = ? AND signed_at IS NOT NULL ORDER BY signed_at DESC", client.id);
  if (signed) lines.push(`• Contrato ${signed.code} assinado em ${fmtDate(signed.signed_at)}`);
  const opps = Number(s.scalar("SELECT COUNT(*) FROM opportunities WHERE client_id = ?", client.id) ?? 0);
  const invoices = Number(s.scalar("SELECT COUNT(*) FROM invoices WHERE client_id = ?", client.id) ?? 0);
  if (opps || invoices) lines.push(`• Economias analisadas: ${opps} · faturas: ${invoices}`);
  return lines;
}

function untilLines(sv: Services, s: Session, client: Client): string[] {
  if (signups.STATUSES.includes(client.status)) {
    const when = signups.deletionDate(sv, s, client);
    if (when === null) return ["Enquanto a equipe confere o cadastro e o contrato assinado."];
    return [`Se o contrato não for assinado, saem em ${fmtDate(when)} (${sv.settings.signup_keep_days} dias sem resposta).`];
  }
  if (client.status !== ClientStatus.TERMINATED || !client.terminated_at) return [AFTER_END];
  const today = sv.today();
  const lines = [`Contrato encerrado em ${fmtDate(retention.endedOn(client))}; o que está guardado segue a cláusula 9.5:`];
  for (const b of retention.plan(s, client)) {
    let when: string;
    if (b.until === null) when = `ficam (${b.why})`;
    else if (b.until < today) when = "saem nos próximos dias";
    else when = b.code === retention.OPERATIONAL ? `saem em ${fmtDate(b.until)}` : `ficam até ${fmtDate(b.until)}`;
    lines.push(`• ${b.label}: ${b.amount()} — ${when}`);
  }
  if (lines.length === 1) lines.push("• Nenhum documento guardado; ficam só os registros do contrato e das faturas.");
  if (retention.holdOf(client)) {
    lines.push("• A eliminação está suspensa pela equipe para o exercício de direitos (cobrança ou processo — LGPD, art. 7º, VI).");
  }
  return lines;
}

// --------------------------------------------------------------------------- pedidos com prazo

export interface LgpdRequest {
  n: number;
  tipo: string;
  em: DateStr;
  prazo: DateStr;
  numero: string;
  nome: string;
  texto: string;
  lembretes: string[];
  resposta?: { em: DateStr; por: string; nota: string; ts?: number; arquivos?: SentFiles | null } | null;
}

/** Declaração e cópia eletrônica enviadas (guardadas por SENT_COPY_DAYS dias para reenvio). */
export interface SentFiles {
  pdf: string;
  pdf_nome: string;
  json: string;
  json_nome: string;
}

/** Cópia dos pedidos (alterar e gravar com save). */
export function requestsOf(client: Client): LgpdRequest[] {
  return JSON.parse(JSON.stringify((client.profile || {})[KEY] || [])) as LgpdRequest[];
}

/** Arquivos de declarações ainda guardados (para apagar junto com o cadastro). */
export function sentFilePaths(client: Client): string[] {
  return requestsOf(client).flatMap((r) => (r.resposta?.arquivos ? [r.resposta.arquivos.pdf, r.resposta.arquivos.json] : []));
}

function save(client: Client, items: LgpdRequest[]): void {
  client.profile = { ...(client.profile || {}), [KEY]: items };
}

/**
 * Registra o pedido, ou junta a mensagem ao pedido do mesmo tipo ainda aberto desta pessoa (cada titular tem os seus).
 * Devolve [pedido, se é novo].
 */
export function register(sv: Services, s: Session, client: Client, contact: Contact, kind: string, text: string): [LgpdRequest, boolean] {
  const items = requestsOf(client);
  const clean = text.trim().slice(0, 500);
  for (const r of items) {
    if (r.tipo === kind && r.numero === contact.wa_id && !r.resposta) {
      if (clean && !r.texto.includes(clean)) {
        r.texto = (r.texto + " | " + clean).slice(-1000);
        save(client, items);
      }
      return [r, false];
    }
  }
  const today = sv.today();
  const r: LgpdRequest = {
    n: items.reduce((m, x) => Math.max(m, x.n), 0) + 1, tipo: kind, em: today, prazo: addDays(today, DEADLINE_DAYS),
    numero: contact.wa_id, nome: contact.name || contact.profile_name || "", texto: clean, lembretes: [],
  };
  save(client, [...items, r]);
  audit(s, contact.wa_id, "lgpd_pedido", client.id, "client", client.id, { tipo: kind, pedido: r.n, prazo: r.prazo });
  return [r, true];
}

export function openRequests(s: Session): [Client, LgpdRequest][] {
  const out: [Client, LgpdRequest][] = [];
  for (const client of s.all(Client, "ORDER BY id")) {
    for (const r of requestsOf(client)) if (!r.resposta) out.push([client, r]);
  }
  return out.sort((a, b) => (a[1].prazo < b[1].prazo ? -1 : a[1].prazo > b[1].prazo ? 1 : 0));
}

/** Registra a resposta da equipe ao pedido `number` (ou a todos os abertos do cliente). */
export function close(
  s: Session,
  client: Client,
  actor: string,
  number: number | null,
  note: string,
  today: DateStr,
  extra: { ts?: number; arquivos?: SentFiles } = {},
): LgpdRequest[] {
  const items = requestsOf(client);
  const done = items.filter((r) => !r.resposta && (number === null || r.n === number));
  for (const r of done) {
    r.resposta = { em: today, por: actor, nota: note.slice(0, 300), ...extra };
    audit(s, actor, "lgpd_respondido", client.id, "client", client.id, { pedido: r.n, tipo: r.tipo, nota: note.slice(0, 300) });
  }
  if (done.length) save(client, items);
  return done;
}

export function requestLine(client: Client, r: LgpdRequest, today: DateStr): string {
  let state: string;
  if (r.resposta) state = `respondido em ${fmtDate(r.resposta.em)}${r.resposta.por === "sistema" ? " (pelo robô)" : ""}`;
  else if (r.prazo < today) state = `⚠️ venceu em ${fmtDate(r.prazo)}`;
  else state = `prazo ${fmtDate(r.prazo)}`;
  const text = r.texto ? ` — “${r.texto.slice(0, 120)}”` : "";
  return `• [${client.display_name}] nº ${r.n} ${SHORT[r.tipo]}, de ${r.nome || "titular"} (${fmtPhone(r.numero)}) em ${fmtDate(r.em)}: ${state}${text}`;
}

/**
 * Rotina diária: lembra a equipe dos pedidos perto do prazo e dos vencidos (uma vez cada) e apaga a declaração e a
 * cópia eletrônica enviadas há mais de SENT_COPY_DAYS dias (o registro do pedido fica).
 */
export function reminders(sv: Services, s: Session): number {
  const today = sv.today();
  const expired = sv.now() - SENT_COPY_DAYS * DAY;
  const queued = new Set(
    s.rows<{ p: string }>("SELECT storage_path AS p FROM outbox WHERE sent_at IS NULL AND failed_at IS NULL AND storage_path IS NOT NULL").map((r) => r.p),
  );
  let sent = 0;
  for (const client of s.all(Client, "ORDER BY id")) {
    const items = requestsOf(client);
    let changed = false;
    for (const r of items) {
      const files = r.resposta?.arquivos;
      if (files && (r.resposta!.ts ?? 0) <= expired && !queued.has(files.pdf) && !queued.has(files.json)) {
        sv.storage.delete(files.pdf);
        sv.storage.delete(files.json);
        r.resposta!.arquivos = null;
        changed = true;
      }
      if (r.resposta) continue;
      const due = r.prazo;
      const stage = today > due ? "vencido" : daysBetween(today, due) <= REMIND_DAYS ? "aviso" : null;
      if (stage === null || r.lembretes.includes(stage)) continue;
      r.lembretes.push(stage);
      changed = true;
      sent += 1;
      const verb = stage === "vencido" ? "venceu" : "vence";
      notifyAdmin(
        sv, s, "lgpd_prazo",
        `O pedido de ${SHORT[r.tipo]} (LGPD) de ${r.nome || "titular"} (${fmtPhone(r.numero)}) ${verb} em ${fmtDate(due)} e segue ` +
          `sem resposta registrada. Responda pela conversa e registre: /lgpd ${client.cnpj} ok [nota].`,
        { client, urgent: true },
      );
    }
    if (changed) save(client, items);
  }
  return sent;
}
