/**
 * Emissão do contrato, recebimento do PDF assinado no gov.br, validação e liberação do acesso.
 *
 * O contrato só sai com a qualificação completa da Automine (CNPJ, sede e representante, `missingContractData`).
 * Faltando algum dado, o cadastro fica em `aguardando_emissao`: o cliente sabe que o contrato chega em seguida, a equipe
 * recebe o aviso com o que configurar e, assim que os dados existirem, a rotina do alarme (`releaseHeld`, a cada 5 minutos) emite e envia
 * cada contrato que esperava.
 */
import { businessDaysBetween } from "../calendar";
import { missingContractData } from "../config";
import { DEFAULT_TRUST } from "../crypto/trust";
import { VERSION } from "../contracts/clauses";
import { renderContractPdf } from "../contracts/render";
import { presignContract } from "../contracts/signing";
import { buildTerms } from "../contracts/terms";
import { decide, validateSignedContract } from "../contracts/validation";
import { create, type Session } from "../db/orm";
import { Client, ClientStatus, Contact, Contract, Document, audit, nextCode } from "../models";
import { isoTs, localDate } from "../timeutil";
import { fmtCnpj, maskCpf, normalize, tokenUrlsafe } from "../util";
import * as compliance from "./compliance";
import { notifyAdmin, say } from "./common";
import type { Inbound, Services } from "./context";
import * as onboarding from "./onboarding";
import * as texts from "./texts";
import { queueDocument } from "./transport";

export function currentContract(s: Session, client: Client): Contract | null {
  return s.first(Contract, "client_id = ? AND status IN ('enviado', 'assinado', 'validado') ORDER BY id DESC", client.id);
}

/** Estado do contato cujo contrato espera os dados da Automine. */
export const ISSUE_HOLD = "aguardando_emissao";

export const HOLD_TEXT =
  "✅ *Dados conferidos!* Seu contrato está sendo preparado e chega por aqui assim que estiver pronto, normalmente no " +
  "mesmo dia útil. Não precisa fazer nada agora: eu te aviso. 🙂\n\nPrecisa corrigir algum dado? Responda *2*.";

/** Contatos com o contrato à espera dos dados da Automine, do mais antigo para o mais novo. */
export function heldContacts(s: Session): Contact[] {
  return s.all(Contact, "state = ? ORDER BY id", ISSUE_HOLD);
}

/**
 * O cliente confirmou os dados: emite o contrato ou, se faltar dado da Automine, segura o pedido e avisa a equipe.
 * Devolve o contrato emitido (null quando ficou esperando).
 */
export async function requestContract(sv: Services, s: Session, client: Client, contact: Contact): Promise<Contract | null> {
  const missing = missingContractData(sv.settings.company);
  if (!missing.length) return issueContract(sv, s, client, contact);
  contact.state = ISSUE_HOLD;
  contact.state_data = { ...(contact.state_data || {}), emissao_pedida: isoTs(sv.now()) };
  audit(s, contact.wa_id, "contrato_aguardando_dados", client.id, "client", client.id, { faltam: missing });
  say(s, contact.wa_id, HOLD_TEXT);
  notifyAdmin(
    sv, s, "contrato_aguardando",
    `⚠️ ${client.razao_social} (${fmtCnpj(client.cnpj)}) confirmou os dados, mas o contrato não pode sair: faltam os dados ` +
      `da Automine (${missing.join(", ")}). Grave cada um com \`npx wrangler secret put <NOME>\` (docs/IMPLANTACAO.md). ` +
      "Assim que estiverem configurados, o robô emite e envia sozinho este e os demais contratos que estiverem esperando.",
    { client, urgent: true },
  );
  return null;
}

/** Mensagem do cliente enquanto o contrato espera: corrigir dado, pedir o contrato de novo ou esperar. */
export async function handleHeld(sv: Services, s: Session, contact: Contact, client: Client, text: string): Promise<void> {
  const n = normalize(text);
  if (n === "2" || n.startsWith("corrig") || n.startsWith("alterar")) {
    contact.state = "corrigir_dados";
    say(s, contact.wa_id, onboarding.CORRECTION_MENU);
    return;
  }
  if (!missingContractData(sv.settings.company).length) {
    await issueContract(sv, s, client, contact); // os dados chegaram e a rotina ainda não passou: emite na hora
    return;
  }
  say(s, contact.wa_id, HOLD_TEXT);
}

/**
 * Rotina do alarme: com os dados da Automine configurados, emite o contrato de um contato que esperava.
 * Devolve true se emitiu.
 */
export async function releaseHeld(sv: Services, s: Session, contactId: number): Promise<boolean> {
  if (missingContractData(sv.settings.company).length) return false;
  const contact = s.get(Contact, contactId);
  if (contact === null || contact.state !== ISSUE_HOLD || !contact.client_id) return false;
  const client = s.get(Client, contact.client_id);
  if (client === null) {
    contact.state = "novo";
    return false;
  }
  if (client.status !== ClientStatus.ONBOARDING) {
    // a equipe resolveu por outro caminho: o fluxo segue pela situação da empresa
    contact.state = client.status === ClientStatus.AWAITING_SIGNATURE ? "aguardando_assinatura" : "ativo";
    return false;
  }
  const contract = await issueContract(sv, s, client, contact);
  audit(s, "sistema", "contrato_liberado", client.id, "contract", contract.id, { esperou_desde: (contact.state_data || {}).emissao_pedida ?? null });
  return true;
}

/** A emissão derrubou o robô repetidas vezes: devolve o cadastro para a confirmação e avisa a equipe. */
export function abandonHeld(sv: Services, s: Session, contactId: number): void {
  const contact = s.get(Contact, contactId);
  if (contact === null || contact.state !== ISSUE_HOLD) return;
  contact.state = "confirmar_dados";
  const client = contact.client_id ? s.get(Client, contact.client_id) : null;
  say(s, contact.wa_id, "Tive um problema para gerar o seu contrato. A equipe já foi avisada e te chama por aqui. 🙏");
  notifyAdmin(
    sv, s, "erro_contrato",
    "A emissão do contrato foi interrompida várias vezes (tempo de processamento esgotado?). Veja os logs do Worker; " +
      "o cliente pode responder *1* para tentar de novo.",
    { client, urgent: true },
  );
}

/** Gera o PDF do contrato (pré-assinado pela Automine, se houver certificado) e manda para o representante. */
export async function issueContract(sv: Services, s: Session, client: Client, contact: Contact): Promise<Contract> {
  const settings = sv.settings;
  const today = sv.today();
  for (const old of s.all(Contract, "client_id = ? AND status IN ('rascunho', 'enviado')", client.id)) old.status = "cancelado";
  const year = today.slice(0, 4);
  const code = nextCode(s, `contrato-${year}`, `AM-${year}-`);
  const willSign = Boolean(settings.signing_key_pem && settings.signing_cert_pem);
  let terms = await buildTerms(settings, client, contact, code, today, willSign);
  let pdf = await renderContractPdf(terms, sv.now());
  let signed = false;
  if (willSign) {
    [pdf, signed] = await presignContract(
      pdf,
      {
        keyPem: settings.signing_key_pem, certPem: settings.signing_cert_pem, location: settings.company.cidade_foro,
        trust: sv.trust === DEFAULT_TRUST ? undefined : sv.trust,
      },
      code,
    );
    if (!signed) {
      // certificado falhou: refaz sem a menção à assinatura da Automine
      terms = await buildTerms(settings, client, contact, code, today, false);
      pdf = await renderContractPdf(terms, sv.now());
    }
  }
  const [path, digest] = await sv.storage.put(pdf, "contracts", ".pdf");
  const contract = s.add(
    create(Contract, {
      code, client_id: client.id, template_version: VERSION, terms: terms as unknown as Record<string, unknown>, status: "enviado",
      access_token: tokenUrlsafe(32).slice(0, 64), pdf_path: path, pdf_sha256: digest, automine_signed: signed, sent_at: sv.now(),
    }),
  );
  client.status = ClientStatus.AWAITING_SIGNATURE;
  contact.state = "aguardando_assinatura";
  s.flush();
  audit(s, contact.wa_id, "contrato_emitido", client.id, "contract", contract.id, { code, sha256: digest });
  queueDocument(
    s, contact.wa_id, path, `Contrato-Automine-${code}.pdf`, "application/pdf",
    `📄 Contrato ${code} — ${client.razao_social}` + (signed ? " (já assinado pela Automine)" : ""),
  );
  say(s, contact.wa_id, texts.SIGNING_STEPS);
  notifyAdmin(
    sv, s, "contrato_emitido", `Contrato ${code} enviado para assinatura (${fmtCnpj(client.cnpj)}, representante ${contact.name}).`,
    { client, contractId: contract.id },
  );
  return contract;
}

export async function handleAwaiting(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client): Promise<void> {
  const contract = currentContract(s, client);
  if (contract === null) {
    // contrato cancelado: volta para a confirmação
    contact.state = "confirmar_dados";
    say(s, contact.wa_id, onboarding.confirmationText(contact, client));
    return;
  }
  if (ev.has_file) {
    if (!ev.media) say(s, contact.wa_id, texts.DOWNLOAD_FAILED);
    else if (ev.is_pdf) await receiveSigned(sv, s, ev, contact, client, contract);
    else {
      say(s, contact.wa_id, "Preciso do *arquivo PDF* assinado (foto ou print não valem como assinatura). No assinador.iti.br, toque em *Baixar* e envie o arquivo aqui.");
    }
    return;
  }
  const n = normalize(ev.body);
  if (contract.status === "assinado") {
    say(s, contact.wa_id, "Recebi o contrato assinado e ele está em conferência pela equipe. Aviso por aqui assim que o acesso for liberado. 🙂");
    return;
  }
  if (["1", "reenviar", "reenviar contrato", "contrato", "enviar de novo"].includes(n)) {
    queueDocument(s, contact.wa_id, contract.pdf_path!, `Contrato-Automine-${contract.code}.pdf`, "application/pdf", `📄 Contrato ${contract.code}`);
    say(s, contact.wa_id, "Reenviei o contrato acima. Quando assinar, me mande o PDF assinado. ✍️");
  } else if (["2", "como assinar", "passo a passo", "ajuda"].includes(n)) {
    say(s, contact.wa_id, texts.SIGNING_STEPS);
    say(s, contact.wa_id, texts.GOVBR_LEVEL);
  } else if (["3", "corrigir", "corrigir dados", "alterar"].includes(n)) {
    contract.status = "cancelado";
    client.status = ClientStatus.ONBOARDING;
    contact.state = "corrigir_dados";
    say(s, contact.wa_id, "Tudo bem. " + onboarding.CORRECTION_MENU);
  } else if (["4", "especialista", "atendente", "humano"].includes(n)) {
    notifyAdmin(
      sv, s, "pedido_especialista", `${contact.name} (${contact.wa_id}) pediu ajuda com a assinatura do contrato ${contract.code}.`,
      { client, urgent: true },
    );
    say(s, contact.wa_id, texts.ASK_SPECIALIST);
  } else if (["prata", "ouro", "nivel", "nível", "bronze", "nao consigo", "não consigo"].some((w) => n.includes(w))) {
    say(s, contact.wa_id, texts.GOVBR_LEVEL);
  } else {
    say(s, contact.wa_id, texts.AWAITING_HELP);
  }
}

/** PDF assinado: guarda, confere a assinatura e decide (ativar, mandar para a equipe ou recusar). */
export async function receiveSigned(sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client, contract: Contract): Promise<void> {
  const settings = sv.settings;
  const data = ev.media ?? new Uint8Array();
  const [path, digest] = await sv.storage.put(data, "contracts", ".pdf");
  const doc = s.add(
    create(Document, {
      client_id: client.id, contact_id: contact.id, kind: "contrato_assinado", filename: ev.filename || "contrato.pdf",
      mime: "application/pdf", size: data.length, sha256: digest, storage_path: path, status: "revisar",
      summary: `Contrato ${contract.code} assinado (enviado pelo cliente)`,
    }),
  );
  s.flush();
  let original: Uint8Array | null = null;
  try {
    original = contract.pdf_path ? await sv.storage.get(contract.pdf_path) : null;
  } catch {
    original = null;
  }
  const toText = sv.pdfToText;
  const check = await validateSignedContract(data, original, {
    trust: sv.trust,
    expectedCpf: contact.cpf,
    expectedName: contact.name,
    contractCode: contract.code,
    contentHash: (contract.terms || {}).hash ?? null,
    issuedAt: contract.sent_at,
    automineCnpj: settings.company.cnpj || null,
    now: sv.now(),
    toText: toText ? (pdf) => toText(pdf, "contrato.pdf").catch(() => null) : undefined,
  });
  const decision = decide(check, settings.signature_policy);
  const signer = check.client;
  contract.validation = {
    nivel: check.level, decisao: decision, motivos: check.reasons, notas: check.notes, metodo_cobertura: check.coverageMethod,
    cpf_confere: check.cpfMatches, nome_confere: check.nameMatches, signatario: signer ? signer.signerName : null,
    emissor: signer ? signer.issuer : null, cadeia_confiavel: Boolean(signer && signer.trusted), govbr: Boolean(signer && signer.govbr),
    documento_id: doc.id, verificado_em: isoTs(sv.now()),
  };
  audit(s, contact.wa_id, "contrato_recebido", client.id, "contract", contract.id, { nivel: check.level, decisao: decision, sha256: digest });
  const report = check.summary();
  const attachment: [string, string] = [path, `Contrato-${contract.code}-assinado.pdf`];

  if (decision === "recusar") {
    doc.status = "erro";
    doc.error = check.reasons.join("; ").slice(0, 500);
    const reason = check.reasons[0] ?? "Não consegui confirmar a assinatura.";
    say(
      s, contact.wa_id,
      `⚠️ Recebi o arquivo, mas não consegui aceitar a assinatura:\n_${reason}_\n\n` +
        "Assine o PDF que enviei (sem editar) em assinador.iti.br e me envie o arquivo baixado. " +
        "Se precisar, responda *1* para eu reenviar o contrato.",
    );
    notifyAdmin(sv, s, "assinatura_recusada", `Contrato ${contract.code}: arquivo recusado.\n${report}`, { client });
    return;
  }

  contract.status = "assinado";
  contract.signed_pdf_path = path;
  contract.signed_sha256 = digest;
  contract.signer_name = signer ? signer.signerName : null;
  contract.signer_cpf = signer ? signer.signerCpf : null;
  contract.signed_at = signer && signer.signedAt ? signer.signedAt : sv.now();
  doc.status = "processado";
  if (decision === "ativar") {
    activate(sv, s, client, contract, "sistema", report, attachment);
    return;
  }
  say(s, contact.wa_id, "✍️ Recebi o contrato assinado! A equipe está conferindo a assinatura e eu aviso por aqui assim que o acesso for liberado — normalmente no mesmo dia útil.");
  notifyAdmin(
    sv, s, "assinatura_revisar",
    `Contrato ${contract.code} assinado — conferir.\n${report}\n\nPara liberar: /ativar ${client.cnpj}\nPara recusar: /recusar ${client.cnpj} motivo`,
    { client, urgent: true, document: attachment, contractId: contract.id, documentId: doc.id },
  );
}

export function activate(
  sv: Services, s: Session, client: Client, contract: Contract | null, actor: string, report = "", attachment: [string, string] | null = null,
): void {
  const now = sv.now();
  if (contract !== null) {
    contract.status = "validado";
    contract.activated_at = now;
  }
  client.status = ClientStatus.ACTIVE;
  client.activated_at = client.activated_at || now;
  const profile = { ...(client.profile || {}) };
  if (!("diagnostico" in profile)) profile.diagnostico = { inicio: sv.today(), recebidos: {} };
  client.profile = profile;
  compliance.ensureRequirements(client);
  const contacts = s.all(Contact, "client_id = ? ORDER BY id", client.id);
  for (const c of contacts) c.state = "ativo";
  audit(s, actor, "cliente_ativado", client.id, "contract", contract ? contract.id : null);
  const primary = contacts.find((c) => c.is_primary) ?? contacts[0] ?? null;
  if (primary !== null) {
    say(
      s, primary.wa_id,
      `✅ *Contrato validado!* Seu acesso está liberado, ${primary.first_name || "tudo certo"}.\n\n` +
        "A partir de agora eu analiso os documentos da empresa e mostro cada economia com a conta feita.",
    );
    say(s, primary.wa_id, texts.diagnosisChecklist(client.regime));
    say(s, primary.wa_id, texts.MENU);
  }
  const label = `${client.razao_social} (${fmtCnpj(client.cnpj)})`;
  let text =
    `Cliente ativo: ${label}` +
    (contract ? ` · contrato ${contract.code}` : "") +
    (contract && contract.signer_cpf ? ` · signatário ${contract.signer_name} CPF ${maskCpf(contract.signer_cpf)}` : "");
  if (report) text += "\n" + report;
  notifyAdmin(sv, s, "cliente_ativo", text, { client, urgent: true, document: attachment, contractId: contract ? contract.id : null });
}

export function reject(sv: Services, s: Session, client: Client, contract: Contract, reason: string, actor: string): void {
  contract.status = "enviado";
  contract.validation = { ...(contract.validation || {}), recusado_por: actor, motivo_recusa: reason };
  client.status = ClientStatus.AWAITING_SIGNATURE;
  for (const c of s.all(Contact, "client_id = ? ORDER BY id", client.id)) {
    c.state = "aguardando_assinatura";
    say(
      s, c.wa_id,
      `⚠️ A equipe conferiu o contrato assinado e não pôde aceitar: _${reason}_\n\n` +
        "Por favor, assine novamente o PDF enviado (responda *1* para eu reenviar) e me mande o arquivo assinado.",
    );
  }
  audit(s, actor, "assinatura_recusada", client.id, "contract", contract.id, { motivo: reason });
}

/** Lembretes D+1, D+3 e D+7 (dias úteis) para quem não devolveu o contrato assinado. */
export function contractReminders(sv: Services, s: Session): number {
  const today = sv.today();
  let sent = 0;
  for (const contract of s.all(Contract, "status = 'enviado' ORDER BY id")) {
    if (!contract.sent_at) continue;
    const elapsed = businessDaysBetween(localDate(contract.sent_at), today);
    const steps = sv.settings.contract_reminder_days;
    if (contract.reminders_sent >= steps.length || elapsed < steps[contract.reminders_sent]!) continue;
    const client = s.get(Client, contract.client_id);
    if (client === null || client.status !== ClientStatus.AWAITING_SIGNATURE) continue;
    contract.reminders_sent += 1;
    const last = contract.reminders_sent === steps.length;
    for (const c of s.all(Contact, "client_id = ? ORDER BY id", client.id)) {
      say(
        s, c.wa_id,
        `Oi, ${c.first_name || "tudo bem"}! Passando para lembrar do contrato ${contract.code} 🙂 ` +
          "Assim que você me enviar o PDF assinado no gov.br, eu já começo a procurar as economias.\n" +
          "Responda *1* para receber o contrato de novo ou *2* para ver o passo a passo.",
      );
    }
    if (last) {
      notifyAdmin(sv, s, "contrato_parado", `Contrato ${contract.code} sem assinatura há ${elapsed} dias úteis — vale um contato humano.`, { client });
    }
    sent += 1;
  }
  return sent;
}
