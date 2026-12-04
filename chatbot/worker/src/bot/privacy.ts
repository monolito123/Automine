/**
 * Pedidos do titular dos dados (LGPD, arts. 18 e 19): ver o que está guardado, receber a declaração completa, corrigir
 * e pedir a eliminação — inclusive depois do contrato assinado e com o atendimento suspenso.
 *
 * - *MEUS DADOS* (ou "LGPD", "quais dados vocês guardam"…): o resumo sai na hora, em formato simplificado (art. 19, I):
 *   cadastro (CPF e e-mail mascarados), o que está guardado, para quê e até quando.
 * - Declaração completa (art. 19, II), correção (art. 18, III) e eliminação (art. 18, VI) viram pedidos com prazo de
 *   DEADLINE_DAYS dias: a equipe é avisada na hora, lembrada perto do vencimento e no atraso, e registra a resposta com
 *   /lgpd <cliente> ok.
 * - Eliminação com o contrato em vigor: os dados são necessários para cumpri-lo (art. 7º, V). O robô explica, mostra o que
 *   acontece depois do encerramento (cláusula 9.5) e passa o pedido à equipe. Com o contrato encerrado, mostra o prazo de
 *   cada grupo de documentos (retention). Antes da assinatura, *APAGAR* continua apagando na hora (signups).
 *
 * Os pedidos ficam em Client.profile.lgpd; a auditoria registra cada pedido e cada resposta.
 */
import type { Session } from "../db/orm";
import { KINDS } from "../documents/kinds";
import { pyRe } from "../documents/pyre";
import { Client, ClientStatus, Contact, Contract, Document, audit } from "../models";
import { addDays, competenceLabel, daysBetween, fmtDate, type DateStr } from "../timeutil";
import { fmtCnpj, fmtPhone, maskCpf, maskEmail, normalize } from "../util";
import { clientContacts, notifyAdmin, say, stripChars } from "./common";
import type { Inbound, Services } from "./context";
import * as retention from "./retention";
import * as signups from "./signups";

export const ACCESS = "acesso";
export const DECLARATION = "declaracao";
export const CORRECTION = "correcao";
export const ERASURE = "eliminacao";
export const CLARIFY = "esclarecer";
const LABELS: Record<string, string> = {
  [DECLARATION]: "a declaração completa dos dados (LGPD, art. 19, II)",
  [CORRECTION]: "a correção dos dados (LGPD, art. 18, III)",
  [ERASURE]: "a eliminação dos dados (LGPD, art. 18, VI)",
};
export const SHORT: Record<string, string> = { [DECLARATION]: "declaração completa", [CORRECTION]: "correção", [ERASURE]: "eliminação" };
export const KEY = "lgpd"; // em Client.profile
export const DEADLINE_DAYS = 15; // art. 19, II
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
  "Declaração completa, com origem, critérios e cópia (art. 19, II): responda *DECLARAÇÃO COMPLETA*. Corrigir: *CORRIGIR* e " +
  "o dado certo (ex.: CORRIGIR e-mail nome@empresa.com.br). Eliminação: *APAGAR MEUS DADOS*.";

/** Que pedido do titular a mensagem faz (ACCESS, DECLARATION, CORRECTION, ERASURE, CLARIFY), ou null. */
export function requestKind(text: string | null | undefined): string | null {
  const n = stripChars(normalize(text || ""), " .!?");
  if (!n) return null;
  if (BARE_ERASE.has(n)) return CLARIFY;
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

export function handle(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client | null, kind: string): void {
  if (kind === ACCESS || (client === null && (kind === DECLARATION || kind === CORRECTION))) {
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
  const [req, isNew] = register(sv, s, client!, contact, kind, ev.body || "");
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
  const who = `${req.nome || "O titular"} (${fmtPhone(req.numero)})`;
  let out = `${who} pediu ${LABELS[req.tipo]}: “${text.trim().slice(0, 300)}”. Prazo: ${fmtDate(req.prazo)} (pedido nº ${req.n}). `;
  if (req.tipo === DECLARATION) out += `Documentos guardados: /docs ${client.cnpj}. `;
  else if (req.tipo === CORRECTION) out += "Corrija o cadastro e confirme com a pessoa. ";
  else if (client.status === ClientStatus.TERMINATED && client.terminated_at) {
    out += "Plano de guarda (cláusula 9.5):\n" + retention.planLines(s, client, sv.today()).join("\n") + "\n";
  } else {
    out += "Contrato em vigor: os dados seguem necessários (art. 7º, V). Explique e, se a pessoa quiser encerrar, siga a cláusula 11 (/encerrar). ";
  }
  return out + `Ao responder: /lgpd ${client.cnpj} ok [nota].`;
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
    // Counter.most_common(): mais frequentes primeiro; empate na ordem em que apareceram
    const counts = new Map<string, number>();
    for (const d of docs) counts.set(d.kind, (counts.get(d.kind) ?? 0) + 1);
    const byKind = [...counts.entries()].map((e, i) => [e, i] as const).sort((a, b) => b[0][1] - a[0][1] || a[1] - b[1]).map(([e]) => e);
    for (const [k, n] of byKind.slice(0, 6)) lines.push(`   – ${KINDS[k] ? KINDS[k]!.label : k}: ${n}`);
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
  resposta?: { em: DateStr; por: string; nota: string } | null;
}

/** Cópia dos pedidos (alterar e gravar com save). */
export function requestsOf(client: Client): LgpdRequest[] {
  return JSON.parse(JSON.stringify((client.profile || {})[KEY] || [])) as LgpdRequest[];
}

function save(client: Client, items: LgpdRequest[]): void {
  client.profile = { ...(client.profile || {}), [KEY]: items };
}

/** Registra o pedido, ou junta a mensagem ao pedido do mesmo tipo ainda aberto. Devolve [pedido, se é novo]. */
export function register(sv: Services, s: Session, client: Client, contact: Contact, kind: string, text: string): [LgpdRequest, boolean] {
  const items = requestsOf(client);
  const clean = text.trim().slice(0, 500);
  for (const r of items) {
    if (r.tipo === kind && !r.resposta) {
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
export function close(s: Session, client: Client, actor: string, number: number | null, note: string, today: DateStr): LgpdRequest[] {
  const items = requestsOf(client);
  const done = items.filter((r) => !r.resposta && (number === null || r.n === number));
  for (const r of done) {
    r.resposta = { em: today, por: actor, nota: note.slice(0, 300) };
    audit(s, actor, "lgpd_respondido", client.id, "client", client.id, { pedido: r.n, tipo: r.tipo, nota: note.slice(0, 300) });
  }
  if (done.length) save(client, items);
  return done;
}

export function requestLine(client: Client, r: LgpdRequest, today: DateStr): string {
  let state: string;
  if (r.resposta) state = `respondido em ${fmtDate(r.resposta.em)}`;
  else if (r.prazo < today) state = `⚠️ venceu em ${fmtDate(r.prazo)}`;
  else state = `prazo ${fmtDate(r.prazo)}`;
  const text = r.texto ? ` — “${r.texto.slice(0, 120)}”` : "";
  return `• [${client.display_name}] nº ${r.n} ${SHORT[r.tipo]}, de ${r.nome || "titular"} (${fmtPhone(r.numero)}) em ${fmtDate(r.em)}: ${state}${text}`;
}

/** Rotina diária: lembra a equipe dos pedidos perto do prazo e dos vencidos (uma vez cada). */
export function reminders(sv: Services, s: Session): number {
  const today = sv.today();
  let sent = 0;
  for (const client of s.all(Client, "ORDER BY id")) {
    const items = requestsOf(client);
    let changed = false;
    for (const r of items) {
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
