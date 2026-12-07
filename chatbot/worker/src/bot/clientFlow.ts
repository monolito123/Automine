/**
 * Atendimento do cliente ativo (e do suspenso): documentos, economias, pendências, faturas e dúvidas. Depois do
 * encerramento, enquanto houver comissão a cobrar (cláusula 11.3), o cliente segue atendido nas faturas e na medição.
 *
 * Comandos e menus numerados primeiro, sem gastar IA. Só a mensagem livre (o que não é comando nem opção do menu) vai
 * para a IA (assistant.ts), que responde com os dados do próprio cliente ou leva ao item certo do menu; sem IA, volta o
 * menu. A análise roda alguns segundos depois do último arquivo recebido (ANALYSIS_DEBOUNCE_SECONDS), para não mandar
 * uma mensagem por arquivo quando o cliente envia vários juntos.
 */
import { runAnalysis } from "../analysis/engine";
import type { Session } from "../db/orm";
import type { Ingested } from "../documents/pipeline";
import { KINDS } from "../documents/kinds";
import { Client, ClientStatus, Contact, Contract, Opportunity, OpportunityStatus, Realization, audit } from "../models";
import { competenceLabel, isoTs, parseIsoTs } from "../timeutil";
import { brl, clip, normalize, redactCpf } from "../util";
import * as billing from "./billing";
import {
  ALTERNATIVES_NOTE, afterFirstSpace, bestPaths, clientContacts, dropAlternatives, findOpportunity, firstWord, hasAlternatives, netOf,
  notifyAdmin, oppBlock, oppDetail, oppStatusLabel, oppValueText, planText, say, stripChars, tellClient, totals,
} from "./common";
import * as assistant from "./assistant";
import * as compliance from "./compliance";
import type { Inbound, Services } from "./context";
import * as reports from "./reports";
import * as texts from "./texts";
import { queueDocument } from "./transport";

export const PENDING_KEY = "analise_pendente";
const GREETINGS = new Set([
  "oi", "ola", "olá", "bom dia", "boa tarde", "boa noite", "menu", "inicio", "início", "ajuda", "opcoes", "opções", "0", "voltar",
  "hello", "e ai", "e aí", "oii", "oie",
]);
const LOCKED_ALLOWED = new Set(["1", "3", "4", "6"]);
const APPROVE_WORDS = ["aprovo", "aprovar", "autorizo", "aprovado"];
const REFUSE_WORDS = ["recuso", "recusar", "rejeito"];
const DETAIL_WORDS = ["detalhes", "detalhe", "calculo", "cálculo", "memoria", "memória"];
const CONTEST_WORDS = ["contesto", "contestar", "contestacao", "contestação"];
const PIX_WORDS = ["pix", "codigo pix", "código pix", "boleto", "pagar", "2 via", "segunda via"];
const THANKS = ["valeu", "show", "otimo", "ótimo", "perfeito", "beleza", "ok"];

export async function handle(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client): Promise<void> {
  const locked = client.status === ClientStatus.LOCKED;
  if (ev.type === "audio") return say(s, contact.wa_id, texts.AUDIO);
  if (ev.type === "too_large") return say(s, contact.wa_id, texts.tooLarge(sv.settings.max_doc_mb));
  if (ev.type === "unsupported") return say(s, contact.wa_id, texts.UNSUPPORTED);
  if (ev.has_file) {
    await receiveFiles(sv, s, ev, contact, client);
    return;
  }

  const text = ev.body;
  const n = stripChars(normalize(text), " .!?");
  if (contact.state === "faq") {
    const answer = texts.FAQ[n];
    if (answer !== undefined) {
      say(s, contact.wa_id, answer + "\n\nOutra dúvida? Responda o número, ou *0* para o menu.");
      return;
    }
    contact.state = "ativo";
    if (n === "0" || n === "voltar" || n === "menu") {
      say(s, contact.wa_id, texts.MENU);
      return;
    }
  }

  const first = firstWord(n);
  if (APPROVE_WORDS.includes(first)) {
    if (locked) lockedReply(sv, s, contact, client);
    else approve(sv, s, contact, client, text);
    return;
  }
  if (REFUSE_WORDS.includes(first) || n.startsWith("nao aprovo")) return refuse(sv, s, contact, client, text);
  if (DETAIL_WORDS.includes(first)) return details(sv, s, contact, client, text);
  if (CONTEST_WORDS.includes(first)) {
    say(s, contact.wa_id, billing.contest(sv, s, client, afterFirstSpace(text)));
    return;
  }
  if (PIX_WORDS.includes(n)) {
    if (!billing.resendPix(sv, s, client, contact.wa_id)) say(s, contact.wa_id, "Não há fatura em aberto no momento. ✅");
    return;
  }

  const option = menuOption(n);
  // frase (mais de 3 palavras): a IA entende melhor que as palavras-chave ("quero cancelar o contrato" não é pedir a
  // cópia do contrato); sem IA, ou sem resposta segura, valem as palavras-chave
  const sentence = n.split(" ").filter(Boolean).length > 3;
  if (sentence && (await smartReply(sv, s, contact, client, text, locked))) return;
  if (option === null) {
    if (GREETINGS.has(n) || !n) say(s, contact.wa_id, (locked ? lockedHeader() + "\n\n" : "") + texts.MENU);
    else if (n.startsWith("obrigad") || THANKS.includes(n)) say(s, contact.wa_id, "Por nada! Qualquer coisa, é só chamar. 🙂");
    else if (sentence || !(await smartReply(sv, s, contact, client, text, locked))) {
      say(s, contact.wa_id, "Não entendi 🤔 " + (locked ? lockedHeader() + "\n\n" : "") + texts.MENU);
    }
    return;
  }
  if (locked && !LOCKED_ALLOWED.has(option)) {
    lockedReply(sv, s, contact, client);
    return;
  }
  MENU_ACTIONS[option]!(sv, s, contact, client);
}

const SPECIALIST_WORDS = ["especialista", "atendente", "retomar", "voltar", "humano"];

/**
 * Contrato encerrado. Enquanto houver comissão a cobrar ou a conciliar (cláusula 11.3), o cliente vê e paga as faturas,
 * contesta, confere a conta e manda os documentos que medem a economia; depois disso, só a equipe.
 */
export async function handleTerminated(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client): Promise<void> {
  const n = stripChars(normalize(ev.body || ""), " .!?");
  if (SPECIALIST_WORDS.some((w) => n.includes(w))) {
    notifyAdmin(
      sv, s, "pedido_especialista",
      `${contact.name || contact.profile_name || contact.wa_id} (${contact.wa_id}) quer falar sobre o contrato encerrado.`,
      { client, urgent: true },
    );
    say(s, contact.wa_id, texts.ASK_SPECIALIST);
    return;
  }
  if (!billing.collecting(sv, s, client)) {
    say(s, contact.wa_id, texts.TERMINATED);
    return;
  }
  if (ev.has_file) {
    await receiveTerminatedFiles(sv, s, ev, contact, client);
    return;
  }
  const first = firstWord(n);
  if (CONTEST_WORDS.includes(first)) say(s, contact.wa_id, billing.contest(sv, s, client, afterFirstSpace(ev.body)));
  else if (PIX_WORDS.includes(n)) {
    if (!billing.resendPix(sv, s, client, contact.wa_id)) say(s, contact.wa_id, "Não há fatura em aberto no momento. ✅");
  } else if (DETAIL_WORDS.includes(first)) details(sv, s, contact, client, ev.body);
  else if (["fatura", "cobranca", "cobrança", "comissao", "comissão", "pagamento"].some((w) => n.includes(w))) invoices(sv, s, contact, client);
  else if (n.includes("contrato")) contractCopy(sv, s, contact, client);
  else say(s, contact.wa_id, texts.TERMINATED_COLLECTING);
}

/** Documento de cliente encerrado ainda em captura: mede a economia do mês na hora (cláusulas 7.3 e 11.3). */
export async function receiveTerminatedFiles(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client, quiet = false): Promise<void> {
  if ((await receiveFiles(sv, s, ev, contact, client, quiet)).length) {
    try {
      billing.registerMeasured(sv, s, client);
    } catch (exc) {
      // a medição se repete na fatura; não pode travar o atendimento
      console.error(`medição falhou para o cliente ${client.id}:`, exc);
      notifyAdmin(sv, s, "erro_medicao", "A medição da economia realizada falhou; veja os logs.", { client, urgent: true });
    }
  }
}

const MENU_KEYWORDS: [string, string[]][] = [
  ["8", ["relatorio", "relatório"]], // antes do 2: "relatório de economia" também tem "economia"
  ["1", ["enviar documento", "mandar documento", "enviar arquivo", "documentos"]],
  ["2", ["economia", "minhas economias", "oportunidade", "resultado"]],
  ["3", ["pendencia", "pendência", "falta", "atrasad", "obrigac"]],
  ["4", ["fatura", "cobranca", "cobrança", "comissao", "comissão", "pagamento"]],
  ["5", ["contrato"]],
  ["6", ["especialista", "atendente", "humano", "pessoa", "consultor", "falar com"]],
  ["7", ["duvida", "dúvida", "pergunta", "faq", "como funciona", "cancelar", "cancelamento"]],
];

function menuOption(n: string): string | null {
  if (["1", "2", "3", "4", "5", "6", "7", "8"].includes(n)) return n;
  for (const [option, words] of MENU_KEYWORDS) if (words.some((w) => n.includes(w))) return option;
  return null;
}

// --------------------------------------------------------------------------- menu

type Action = (sv: Services, s: Session, contact: Contact, client: Client) => void;

const sendDocs: Action = (_sv, s, contact, client) => {
  let msg = texts.SEND_DOCS;
  const missing = compliance.missingDiagnosis(client);
  const pend = compliance.pendingObligations(s, client);
  if (pend.length) {
    msg += "\n\n*Pendentes do mês:*\n" +
      pend.slice(0, 6).map((o) => `• ${compliance.requirementLabel(o.requirement)} — ${competenceLabel(o.competence)}`).join("\n");
  } else if (missing.length) {
    msg += "\n\n*Sugestões para o diagnóstico:*\n" + missing.slice(0, 5).map(([k, p]) => `• ${KINDS[k]!.label} (${p})`).join("\n");
  }
  say(s, contact.wa_id, msg);
};

const economies: Action = (_sv, s, contact, client) => say(s, contact.wa_id, economiesText(s, client));

export function economiesText(s: Session, client: Client): string {
  const opps = s
    .all(Opportunity, "client_id = ? AND status != ? ORDER BY id", client.id, OpportunityStatus.DISCARDED)
    .filter((o) => o.best_monthly >= 1 || o.best_one_off >= 1);
  if (!opps.length) {
    return (
      "Ainda não encontrei economias com os documentos recebidos. Quanto mais documentos, mais eu encontro — " +
      "responda *3* para ver o que falta enviar."
    );
  }
  const groups: [string, Opportunity[]][] = [
    ["✅ *Implementadas*", opps.filter((o) => o.status === OpportunityStatus.IMPLEMENTED)],
    ["🛠️ *Aprovadas — em implementação*", opps.filter((o) => o.status === OpportunityStatus.APPROVED)],
    ["👉 *Aguardando sua aprovação*", opps.filter((o) => o.status === OpportunityStatus.ESTIMATED || o.status === OpportunityStatus.VALIDATED)],
    ["🔎 *Em validação pela equipe*", opps.filter((o) => o.status === OpportunityStatus.IN_VALIDATION)],
  ];
  const lines: string[] = [];
  for (const [title, items] of groups) {
    if (!items.length) continue;
    lines.push(title, ...items.map((o) => `• ${o.code} — ${o.title}: ${oppValueText(o)}`), "");
  }
  const [doneM, doneO] = totals(opps.filter((o) => o.status === OpportunityStatus.IMPLEMENTED));
  const [allM, allO] = totals(opps);
  if (doneM || doneO) lines.push(`Economia em andamento: *${brl(doneM)}/mês*` + (doneO ? ` + ${brl(doneO)} recuperados` : ""));
  lines.push(`Potencial total identificado: *${brl(allM)}/mês*` + (allO ? ` + ${brl(allO)} de recuperação` : ""));
  const open = opps.filter((o) =>
    o.status === OpportunityStatus.ESTIMATED || o.status === OpportunityStatus.VALIDATED || o.status === OpportunityStatus.IN_VALIDATION,
  );
  if (hasAlternatives(open)) lines.push("\n" + ALTERNATIVES_NOTE);
  if (opps.some((o) => o.status === OpportunityStatus.ESTIMATED || o.status === OpportunityStatus.VALIDATED)) {
    lines.push("\nPara autorizar: *APROVO* e o código (ex.: APROVO OP-000012). Para ver a conta: *DETALHES* e o código.");
  }
  return lines.join("\n").trim();
}

const pending: Action = (sv, s, contact, client) => say(s, contact.wa_id, compliance.pendingSummary(sv, s, client));

const invoices: Action = (_sv, s, contact, client) => say(s, contact.wa_id, billing.invoicesText(s, client));

const contractCopy: Action = (sv, s, contact, client) => {
  const contract = s.first(Contract, "client_id = ? AND status = 'validado' ORDER BY id DESC", client.id);
  if (contract === null) {
    say(s, contact.wa_id, "Não encontrei o contrato validado. Vou pedir para a equipe conferir. 🙂");
    notifyAdmin(sv, s, "contrato_ausente", "Cliente ativo sem contrato validado no sistema.", { client });
    return;
  }
  const path = contract.signed_pdf_path || contract.pdf_path!;
  queueDocument(s, contact.wa_id, path, `Contrato-${contract.code}-assinado.pdf`, "application/pdf", `📄 Contrato ${contract.code}`);
  say(
    s, contact.wa_id,
    `Aqui está o seu contrato (${planText(client)}). Resumo de cada cláusula em linguagem simples: ${texts.CONTRACT_PAGE}`,
  );
};

const specialist: Action = (sv, s, contact, client) => {
  notifyAdmin(sv, s, "pedido_especialista", `${contact.name || contact.profile_name} (${contact.wa_id}) pediu um especialista.`, {
    client,
    urgent: true,
  });
  say(s, contact.wa_id, texts.ASK_SPECIALIST);
};

const faq: Action = (_sv, s, contact) => {
  contact.state = "faq";
  say(s, contact.wa_id, texts.FAQ_MENU);
};

const report: Action = (sv, s, contact, client) => reports.latestForClient(sv, s, client, contact.wa_id);

const MENU_ACTIONS: Record<string, Action> = {
  1: sendDocs, 2: economies, 3: pending, 4: invoices, 5: contractCopy, 6: specialist, 7: faq, 8: report,
};

/** Mensagem livre: a IA responde ou leva ao item certo do menu. false = sem IA ou sem resposta segura. */
async function smartReply(sv: Services, s: Session, contact: Contact, client: Client, text: string, locked: boolean): Promise<boolean> {
  const reply = await assistant.understand(sv, s, contact, client, text);
  if (reply === null) return false;
  if (reply.acao === "responder") {
    say(s, contact.wa_id, `${reply.resposta}\n\n${assistant.FOOTER}`);
    return true;
  }
  const lead = reply.resposta.length <= 200 ? reply.resposta : "";
  if (reply.acao === "pix") {
    if (lead) say(s, contact.wa_id, lead);
    if (!billing.resendPix(sv, s, client, contact.wa_id)) say(s, contact.wa_id, "Não há fatura em aberto no momento. ✅");
    return true;
  }
  if (reply.acao === "especialista") {
    // a equipe recebe a pergunta junto (CPF mascarado: o aviso fica guardado)
    notifyAdmin(
      sv, s, "pedido_especialista",
      `${contact.name || contact.profile_name || contact.wa_id} (${contact.wa_id}) pediu um especialista: “${redactCpf(clip(text, 300))}”`,
      { client, urgent: true },
    );
    say(s, contact.wa_id, (lead ? `${lead}\n\n` : "") + texts.ASK_SPECIALIST);
    return true;
  }
  const option = assistant.MENU_OPTION[reply.acao];
  if (option === undefined) {
    say(s, contact.wa_id, (lead ? `${lead}\n\n` : "") + (locked ? lockedHeader() + "\n\n" : "") + texts.MENU);
    return true;
  }
  if (locked && !LOCKED_ALLOWED.has(option)) {
    lockedReply(sv, s, contact, client);
    return true;
  }
  if (lead) say(s, contact.wa_id, lead);
  MENU_ACTIONS[option]!(sv, s, contact, client);
  return true;
}

function lockedHeader(): string {
  return "⛔ *Atendimento suspenso* por documentos em atraso. Envie-os por aqui para liberar na hora.";
}

function lockedReply(sv: Services, s: Session, contact: Contact, client: Client): void {
  say(s, contact.wa_id, lockedHeader() + "\n\n" + compliance.pendingSummary(sv, s, client));
}

// --------------------------------------------------------------------------- aprovação

function awaiting(s: Session, client: Client): Opportunity[] {
  return s
    .all(Opportunity, "client_id = ? AND status IN (?, ?) ORDER BY id", client.id, OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED)
    .filter((o) => (o.best_monthly >= 1 || o.best_one_off >= 1) && !(o.requires_human && o.status === OpportunityStatus.ESTIMATED));
}

function approve(sv: Services, s: Session, contact: Contact, client: Client, text: string): void {
  const opp = findOpportunity(s, client, text);
  let targets: Opportunity[] = opp ? [opp] : [];
  if (!targets.length) {
    const waiting = awaiting(s, client);
    if (normalize(text).includes("toda") && waiting.length) targets = bestPaths(waiting);
    else if (waiting.length === 1) targets = waiting;
    else if (waiting.length) {
      say(
        s, contact.wa_id,
        "Qual delas? Responda *APROVO* e o código:\n" +
          waiting.map((o) => `• ${o.code} — ${o.title}: ${oppValueText(o)}`).join("\n") +
          "\n\nOu *APROVO TODAS*.",
      );
      return;
    } else {
      say(s, contact.wa_id, "Não há economia aguardando aprovação agora. Responda *2* para ver todas.");
      return;
    }
  }
  const approved: Opportunity[] = [];
  const dropped: Opportunity[] = [];
  for (const o of targets) {
    if (o.status === OpportunityStatus.DISCARDED && dropped.includes(o)) continue;
    if (o.status === OpportunityStatus.IN_VALIDATION || (o.requires_human && o.status === OpportunityStatus.ESTIMATED)) {
      say(s, contact.wa_id, `${o.code} ainda está em validação pela equipe. Aviso quando o valor estiver confirmado. 🙂`);
      continue;
    }
    if (o.status !== OpportunityStatus.ESTIMATED && o.status !== OpportunityStatus.VALIDATED) {
      say(s, contact.wa_id, `${o.code} já está ${oppStatusLabel(o)}.`);
      continue;
    }
    o.status = OpportunityStatus.APPROVED;
    o.approved_at = sv.now();
    o.evidence = { ...(o.evidence || {}), aprovacao: { forma: "expressa", por: contact.wa_id, em: isoTs(sv.now()) } };
    audit(s, contact.wa_id, "oportunidade_aprovada", client.id, "opportunity", o.code, { forma: "expressa" });
    approved.push(o);
    dropped.push(...dropAlternatives(s, client, o, contact.wa_id));
  }
  if (!approved.length) return;
  const [m, one] = totals(approved);
  const alt = dropped.length
    ? "\n" + dropped.map((o) => `${o.code} (${o.title}) saiu da lista: era o outro caminho para a mesma maquininha.`).join("\n")
    : "";
  say(
    s, contact.wa_id,
    "✅ *Aprovado!* " + approved.map((o) => o.code).join(", ") +
      `\nEconomia: ${brl(m)}/mês` + (one ? ` + ${brl(one)} de recuperação` : "") + alt +
      "\n\nA equipe começa a implementação e te mantém informado por aqui.",
  );
  notifyAdmin(
    sv, s, "aprovacao",
    "Cliente aprovou:\n" + approved.map((o) => `• ${o.code} ${o.title} — ${oppValueText(o)}`).join("\n") +
      (dropped.length ? "\nDescartadas (caminho alternativo): " + dropped.map((o) => o.code).join(", ") : "") +
      "\nDepois de implementar: /implementado " + approved[0]!.code,
    { client, urgent: true },
  );
}

function refuse(sv: Services, s: Session, contact: Contact, client: Client, text: string): void {
  const opp = findOpportunity(s, client, text);
  if (opp === null) {
    say(s, contact.wa_id, "Me diga qual código você não quer seguir (ex.: *RECUSO OP-000012*).");
    return;
  }
  const refusable: string[] = [OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED, OpportunityStatus.IN_VALIDATION];
  if (!refusable.includes(opp.status)) {
    say(s, contact.wa_id, `${opp.code} já está ${oppStatusLabel(opp)}. Para mudar, responda *especialista*.`);
    return;
  }
  opp.status = OpportunityStatus.DISCARDED;
  opp.validation_note = "recusada pelo cliente";
  opp.evidence = { ...(opp.evidence || {}), recusa: { por: contact.wa_id, em: isoTs(sv.now()) } };
  audit(s, contact.wa_id, "oportunidade_recusada", client.id, "opportunity", opp.code);
  say(s, contact.wa_id, `Combinado, não vamos seguir com ${opp.code}. Se mudar de ideia, é só me chamar. 🙂`);
  notifyAdmin(sv, s, "recusa", `Cliente recusou ${opp.code} (${opp.title}).`, { client });
}

const METHOD: Record<string, string> = {
  medida: "medida nos seus documentos", presumida: "presumida, cláusula 7.4", manual: "registrada pela equipe",
};

function details(sv: Services, s: Session, contact: Contact, client: Client, text: string): void {
  const opp = findOpportunity(s, client, text);
  if (opp === null) {
    let hint: string;
    if (client.status === ClientStatus.TERMINATED) {
      // sem o menu numerado: mostra as que ainda estão em captura
      const codes = billing.captureTail(sv, s, client).map((o) => o.code).join(", ");
      hint = codes ? ` Economias em captura: ${codes}.` : "";
    } else {
      hint = " Responda *2* para ver a lista.";
    }
    say(s, contact.wa_id, `Me diga o código, por exemplo: *DETALHES OP-000012*.${hint}`);
    return;
  }
  let out = oppDetail(opp, client);
  const realized = s.all(Realization, "opportunity_id = ? ORDER BY period", opp.id);
  if (realized.length) {
    out += "\n\n*Economia realizada*\n" +
      realized.slice(-6).map((r) => `• ${competenceLabel(r.period)}: ${brl(r.amount)} (${METHOD[r.method] ?? r.method})`).join("\n");
    const measured = [...realized].reverse().find((r) => r.method === "medida" && r.note);
    if (measured) out += `\n_Última medição (${competenceLabel(measured.period)}): ${measured.note}_`;
  }
  say(s, contact.wa_id, out);
}

// --------------------------------------------------------------------------- documentos e análise

export async function receiveFiles(
  sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client, quiet = false,
): Promise<Ingested[]> {
  if (!ev.media) {
    if (!quiet) say(s, contact.wa_id, texts.DOWNLOAD_FAILED);
    return [];
  }
  if (ev.media.length > sv.settings.max_doc_mb * 1024 * 1024) {
    if (!quiet) say(s, contact.wa_id, texts.tooLarge(sv.settings.max_doc_mb));
    return [];
  }
  const results = await sv.pipeline.ingest(s, {
    client, contact, data: ev.media, filename: ev.filename || "arquivo", mime: ev.mime || "application/octet-stream",
    caption: ev.caption, receivedAt: sv.now(), pretext: ev.pretext,
  });
  const [lines, review, fresh] = registerResults(sv, s, client, results);
  if (review.length) {
    notifyAdmin(
      sv, s, "doc_revisar",
      "Documento(s) para conferir: " + review.map((r) => `#${r.document.id} ${r.document.filename}`).join(", ") + " — use /doc <id>.",
      { client },
    );
  }
  if (sv.settings.admin_forward_docs === "todos") {
    for (const r of results) {
      if (r.duplicate) continue;
      notifyAdmin(sv, s, "doc_recebido", `Documento #${r.document.id}: ${r.summary}`, {
        client, document: [r.document.storage_path, r.document.filename || `doc-${r.document.id}`], documentId: r.document.id,
      });
    }
  }
  if (!quiet) {
    let msg = "Recebi:\n" + lines.slice(0, 12).join("\n") + (lines.length > 12 ? `\n… e mais ${lines.length - 12}` : "");
    if (fresh && client.status === ClientStatus.TERMINATED) {
      msg += "\n\nVou usar para medir a economia do mês (cláusula 7.3) e para conferir as faturas. 🔎";
    } else if (fresh) {
      msg += "\n\nVou cruzar os dados e já te mostro as economias. 🔎";
    }
    say(s, contact.wa_id, msg);
  }
  if (client.status === ClientStatus.LOCKED) compliance.checkUnlock(sv, s, client);
  return results;
}

/** Efeitos de cada documento lido: diagnóstico, pendência do mês cumprida, exigência mensal e análise agendada. */
export function registerResults(sv: Services, s: Session, client: Client, results: Ingested[]): [string[], Ingested[], number] {
  const lines: string[] = [];
  const review: Ingested[] = [];
  let fresh = 0;
  for (const r of results) {
    if (r.duplicate) {
      lines.push(`↩️ ${r.label}: este arquivo já tinha chegado`);
      continue;
    }
    fresh += 1;
    compliance.recordDiagnosis(client, r.kind);
    let ob = null;
    if (r.kind !== "outro" && !r.needs_review) {
      ob = compliance.fulfill(sv, s, client, r.kind, r.competence, r.document.extracted, r.document.id);
      compliance.autoRequire(client, r.kind, r.document.extracted);
    }
    if (r.kind === "outro") lines.push(`🟡 ${r.document.filename}: não reconheci o conteúdo — a equipe vai conferir`);
    else {
      lines.push(
        (r.needs_review ? "🟡 " : "✅ ") + r.summary + (ob ? " · pendência do mês cumprida" : "") + (r.needs_review ? " (vai para conferência)" : ""),
      );
    }
    if (r.needs_review) review.push(r);
  }
  if (fresh && client.status !== ClientStatus.TERMINATED) scheduleAnalysis(sv, client); // encerrado: só medição (cl. 11.3)
  return [lines, review, fresh];
}

export function scheduleAnalysis(sv: Services, client: Client): void {
  client.profile = { ...(client.profile || {}), [PENDING_KEY]: isoTs(sv.now()) };
}

/** Clientes com análise pendente prontos para analisar (alguns segundos sem novos arquivos e fora da pausa da equipe). */
export function dueAnalyses(sv: Services, s: Session, force = false): Client[] {
  const due: Client[] = [];
  const now = sv.now();
  for (const client of s.all(Client, "status IN (?, ?) ORDER BY id", ClientStatus.ACTIVE, ClientStatus.LOCKED)) {
    const mark = (client.profile || {})[PENDING_KEY];
    if (!mark) continue;
    const at = parseIsoTs(mark) ?? 0;
    if (!force && now - at < sv.settings.analysis_debounce_seconds * 1000) continue;
    if (!force && clientContacts(s, client).some((c) => c.human_pause_until && c.human_pause_until > now)) {
      continue; // a equipe está conversando pelo celular: o resultado espera a pausa acabar
    }
    due.push(client);
  }
  return due;
}

/** Roda a análise dos clientes que receberam documentos (depois de alguns segundos sem novos arquivos). */
export function pendingAnalyses(sv: Services, s: Session, force = false): number {
  const due = dueAnalyses(sv, s, force);
  for (const client of due) analyzeAndReport(sv, s, client);
  return due.length;
}

/** Quando a próxima análise pendente fica pronta (para o alarme do Durable Object), ou null. */
export function nextAnalysisAt(sv: Services, s: Session): number | null {
  let next: number | null = null;
  for (const client of s.all(Client, "status IN (?, ?) ORDER BY id", ClientStatus.ACTIVE, ClientStatus.LOCKED)) {
    const mark = (client.profile || {})[PENDING_KEY];
    if (!mark) continue;
    let due = (parseIsoTs(mark) ?? 0) + sv.settings.analysis_debounce_seconds * 1000;
    // durante a pausa da equipe a análise espera: o alarme não precisa acordar antes do fim da pausa
    for (const c of clientContacts(s, client)) if (c.human_pause_until && c.human_pause_until > due) due = c.human_pause_until;
    if (next === null || due < next) next = due;
  }
  return next;
}

/** A análise derrubou o robô repetidas vezes: desiste dela e avisa a equipe, em vez de tentar sem parar. */
export function abandonAnalysis(sv: Services, s: Session, client: Client): void {
  const prof = { ...(client.profile || {}) };
  delete prof[PENDING_KEY];
  client.profile = prof;
  notifyAdmin(
    sv, s, "erro_analise",
    "A análise automática foi interrompida várias vezes (tempo de processamento esgotado?) e ficou suspensa. " +
      `Veja os logs do Worker; para tentar de novo: /reanalisar #${client.id}`,
    { client, urgent: true },
  );
}

export function analyzeAndReport(sv: Services, s: Session, client: Client): Opportunity[] {
  const prof = { ...(client.profile || {}) };
  delete prof[PENDING_KEY];
  client.profile = prof;
  let changes: [Opportunity, string][];
  try {
    changes = runAnalysis(s, client, sv.today());
  } catch (exc) {
    // falha de análise não pode travar o atendimento
    console.error(`análise falhou para o cliente ${client.id}:`, exc);
    notifyAdmin(sv, s, "erro_analise", "A análise automática falhou; veja os logs.", { client, urgent: true });
    return [];
  }
  try {
    billing.registerMeasured(sv, s, client); // economias implementadas: medir com os documentos novos
  } catch (exc) {
    console.error(`medição falhou para o cliente ${client.id}:`, exc);
    notifyAdmin(sv, s, "erro_medicao", "A medição da economia realizada falhou; veja os logs.", { client, urgent: true });
  }
  const relevant = changes.map(([o]) => o).filter((o) => o.best_monthly >= 1 || o.best_one_off >= 1);
  if (!relevant.length) {
    if (s.scalar("SELECT id FROM opportunities WHERE client_id = ? LIMIT 1", client.id) === null) {
      const missing = compliance.missingDiagnosis(client);
      if (missing.length) {
        tellClient(
          s, client,
          "Li os documentos e ainda não apareceu economia com segurança. Para ir mais fundo, me envie também:\n" +
            missing.slice(0, 4).map(([k, p]) => `• ${KINDS[k]!.label} (${p})`).join("\n"),
        );
      }
    }
    return [];
  }
  for (const o of relevant) {
    if (o.requires_human && o.status === OpportunityStatus.ESTIMATED) o.status = OpportunityStatus.IN_VALIDATION;
    o.notified_at = sv.now();
  }
  const immediate = relevant.filter((o) => o.status === OpportunityStatus.ESTIMATED);
  const validating = relevant.filter((o) => o.status === OpportunityStatus.IN_VALIDATION);
  const lines = [
    `💰 *Encontrei ${relevant.length} ${relevant.length === 1 ? "economia" : "economias"} para a ${client.display_name}!*`,
    "",
  ];
  [...immediate, ...validating].forEach((o, i) => lines.push(oppBlock(o, i + 1), ""));
  if (hasAlternatives([...immediate, ...validating])) lines.push(ALTERNATIVES_NOTE, "");
  const [m, one] = totals(immediate);
  const [vm, vo] = totals(validating);
  if (immediate.length) {
    lines.push(`*Economia imediata:* ${brl(m)}/mês` + (one ? ` + ${brl(one)} de recuperação` : ""));
    if (m >= 1) lines.push(`Com o ${planText(client)}, ficam com você *${brl(netOf(client, m))}/mês*.`);
  }
  if (validating.length) {
    lines.push(
      `*Em validação pela equipe:* até ${brl(vm)}/mês` + (vo ? ` + ${brl(vo)}` : "") + " — aviso quando o valor negociado estiver confirmado.",
    );
  }
  if (immediate.length) {
    lines.push(
      `\nPara autorizar, responda *APROVO ${immediate[0]!.code}* (ou *APROVO TODAS*). Para ver a conta: *DETALHES ${immediate[0]!.code}*.`,
    );
  }
  tellClient(s, client, lines.join("\n").trim());
  const big = m + vm >= sv.settings.urgent_saving_brl || one + vo >= 5 * sv.settings.urgent_saving_brl;
  const adminLines = [`${relevant.length} economia(s) encontrada(s): ${brl(m + vm)}/mês + ${brl(one + vo)} pontual`];
  adminLines.push(...relevant.map((o) => `• ${o.code} ${o.title} — ${oppValueText(o)} [${oppStatusLabel(o)}]`));
  if (validating.length) adminLines.push("Validar após negociar: /validar " + validating[0]!.code + " <valor mensal> [pontual] [nota]");
  notifyAdmin(sv, s, "oportunidades", adminLines.join("\n"), { client, urgent: big });
  return relevant;
}
