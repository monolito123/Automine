/** Cadastro de um novo cliente pelo WhatsApp: CNPJ → dados do representante → plano → contrato. */
import { PLANS } from "../analysis/commission";
import type { CompanyInfo } from "../cnpj";
import { create, type Session } from "../db/orm";
import { Client, ClientStatus, Contact, audit, titleCase } from "../models";
import { cleanCnpj, clip, fmtCnpj, fmtCpf, fmtFixed, maskCpf, normalize, onlyDigits, validCnpj, validCpf, validEmail } from "../util";
import * as assistant from "./assistant";
import { isNo, isYes, notifyAdmin, plansMenu, planText, say } from "./common";
import type { Inbound, Services } from "./context";
import * as contractFlow from "./contractFlow";
import * as texts from "./texts";

const REGIMES: Record<string, string> = { "1": "simples", "2": "mei", "3": "presumido", "4": "real", "5": "desconhecido" };
export const REGIME_LABEL: Record<string, string> = {
  simples: "Simples Nacional",
  mei: "MEI",
  presumido: "Lucro Presumido",
  real: "Lucro Real",
  desconhecido: "a confirmar",
};
const PLAN_CHOICES: Record<string, [string, string]> = {
  "1": ["plano", "bronze"],
  "2": ["plano", "prata"],
  "3": ["plano", "ouro"],
  "4": ["progressiva", "prata"],
  bronze: ["plano", "bronze"],
  prata: ["plano", "prata"],
  ouro: ["plano", "ouro"],
  progressiva: ["progressiva", "prata"],
};
const MAX_LOOKUPS = 6;
const RESTART = new Set(["reiniciar", "recomecar", "recomeçar", "comecar de novo", "começar de novo"]);
const SPECIALIST = new Set(["especialista", "atendente", "humano", "falar com alguem", "falar com alguém"]);

type Handler = (sv: Services, s: Session, ev: Inbound, contact: Contact, client: Client | null, text: string) => Promise<void> | void;

export async function handle(sv: Services, s: Session, ev: Inbound, contact: Contact): Promise<void> {
  const text = ev.body;
  const n = normalize(text);
  const state = contact.state || "novo";
  const client = contact.client_id ? s.get(Client, contact.client_id) : null;

  if (RESTART.has(n) && state !== "novo") {
    reset(contact, client);
    say(s, contact.wa_id, "Tudo bem, vamos recomeçar. Me envie o *CNPJ* da empresa.");
    contact.state = "aguardando_cnpj";
    return;
  }
  if (SPECIALIST.has(n)) {
    notifyAdmin(
      sv, s, "pedido_especialista",
      `${contact.name || contact.profile_name || contact.wa_id} (${contact.wa_id}) pediu atendimento durante o cadastro.`,
      { client, urgent: true },
    );
    say(s, contact.wa_id, texts.ASK_SPECIALIST);
    return;
  }
  if (ev.has_file && state !== "novo") {
    say(s, contact.wa_id, "Recebi o arquivo, mas primeiro vamos concluir o cadastro — os documentos entram logo depois da assinatura do contrato. 🙂");
    repeatQuestion(s, contact, client);
    return;
  }
  const handler = STATES[state] ?? novo;
  await handler(sv, s, ev, contact, client, text);
}

// --------------------------------------------------------------------------- estados

async function novo(sv: Services, s: Session, _ev: Inbound, contact: Contact, _client: Client | null, text: string): Promise<void> {
  const cnpj = cleanCnpj(text);
  if (cnpj.length === 14 && validCnpj(cnpj)) {
    // já chegou mandando o CNPJ
    contact.privacy_ack_at = sv.now();
    say(s, contact.wa_id, texts.welcome(contact.profile_name).split("\n\nPara começar")[0]!);
    say(s, contact.wa_id, texts.privacy(sv.settings.signup_keep_days));
    await receiveCnpj(sv, s, contact, cnpj);
    return;
  }
  say(s, contact.wa_id, texts.welcome(contact.profile_name));
  say(s, contact.wa_id, texts.privacy(sv.settings.signup_keep_days));
  contact.state = "aguardando_cnpj";
}

async function aguardandoCnpj(sv: Services, s: Session, _ev: Inbound, contact: Contact, _client: Client | null, text: string): Promise<void> {
  const cnpj = cleanCnpj(text);
  if (cnpj.length !== 14 || !validCnpj(cnpj)) {
    if (!(await prospectReply(sv, s, contact, text))) say(s, contact.wa_id, texts.ASK_CNPJ_AGAIN);
    return;
  }
  contact.privacy_ack_at = contact.privacy_ack_at || sv.now();
  await receiveCnpj(sv, s, contact, cnpj);
}

/**
 * Pergunta de quem ainda não mandou o CNPJ ("quanto custa?", "é seguro?"): a IA responde pelas regras do serviço, sem
 * dado de cliente nenhum, e o cadastro continua. Número com cara de CNPJ errado fica com o pedido de sempre.
 */
async function prospectReply(sv: Services, s: Session, contact: Contact, text: string): Promise<boolean> {
  if ((text.match(/\d/g) || []).length >= 8) return false;
  const reply = await assistant.understand(sv, s, contact, null, text);
  if (reply === null) return false;
  if (reply.acao === "especialista") {
    notifyAdmin(
      sv, s, "pedido_especialista",
      `${contact.profile_name || contact.wa_id} (${contact.wa_id}), ainda no cadastro, perguntou: “${clip(text, 200)}”`,
      { urgent: true },
    );
    say(s, contact.wa_id, texts.ASK_SPECIALIST + "\n\nSe quiser adiantar, me envie o *CNPJ* da empresa.");
    return true;
  }
  say(s, contact.wa_id, (reply.resposta ? `${reply.resposta}\n\n` : "") + "Para começar, me envie o *CNPJ* da empresa.");
  return true;
}

async function receiveCnpj(sv: Services, s: Session, contact: Contact, cnpj: string): Promise<void> {
  const data: Record<string, unknown> = { ...(contact.state_data || {}) };
  const lookups = Number(data.lookups || 0);
  if (lookups >= MAX_LOOKUPS) {
    say(s, contact.wa_id, "Já tentamos vários CNPJs por aqui. Vou pedir para a equipe continuar com você. 🙂");
    notifyAdmin(sv, s, "cadastro_travado", `${contact.wa_id} tentou ${MAX_LOOKUPS} CNPJs no cadastro.`);
    return;
  }
  data.lookups = lookups + 1;
  const existing = s.first(Client, "cnpj = ?", cnpj);
  if (existing !== null && existing.status !== ClientStatus.ONBOARDING) {
    if (contact.client_id === existing.id) return;
    data.vincular_cnpj = cnpj;
    contact.state_data = data;
    contact.state = "aguardando_vinculo";
    say(s, contact.wa_id, "Esta empresa já é atendida pela Automine em outro número. Pedi à equipe para autorizar este número também — você recebe a confirmação aqui. ✅");
    notifyAdmin(
      sv, s, "vincular",
      `O número ${contact.wa_id} quer acessar ${existing.display_name} (${fmtCnpj(cnpj)}). Para autorizar: /vincular ${contact.wa_id} ${cnpj}`,
      { client: existing, urgent: true },
    );
    return;
  }

  let info: CompanyInfo | null = null;
  try {
    info = await sv.lookupCnpj(cnpj);
  } catch (exc) {
    // consulta externa nunca derruba o cadastro
    console.warn(`consulta de CNPJ falhou: ${(exc as Error).message}`);
  }
  data.cnpj = cnpj;
  if (info === null) {
    data.empresa = null;
    contact.state_data = data;
    contact.state = "aguardando_razao";
    say(s, contact.wa_id, texts.ASK_RAZAO);
    return;
  }
  data.empresa = {
    razao_social: info.razao_social, nome_fantasia: info.nome_fantasia, cnae_codigo: info.cnae_codigo,
    cnae_descricao: info.cnae_descricao, municipio: info.municipio, uf: info.uf, endereco: info.endereco,
    data_abertura: info.data_abertura || null, situacao: info.situacao, regime: info.regime, porte: info.porte,
  };
  contact.state_data = data;
  contact.state = "confirmar_empresa";
  const lines = [`Encontrei: *${info.razao_social}*`];
  if (info.nome_fantasia) lines.push(`Nome fantasia: ${info.nome_fantasia}`);
  lines.push(`CNPJ: ${fmtCnpj(cnpj)}`);
  if (info.cnae_descricao) lines.push(`Atividade: ${info.cnae_descricao}`);
  if (info.municipio) lines.push(`Cidade: ${info.municipio}/${info.uf || ""}`);
  lines.push(`Regime: ${REGIME_LABEL[info.regime] ?? "a confirmar"}`);
  if (info.situacao && !["ativa", "ativo"].includes(normalize(info.situacao))) lines.push(`⚠️ Situação cadastral: *${info.situacao}*`);
  lines.push("\nEstá certo? *1* Sim · *2* Não, enviar outro CNPJ");
  say(s, contact.wa_id, lines.join("\n"));
}

function aguardandoRazao(sv: Services, s: Session, _ev: Inbound, contact: Contact, _client: Client | null, text: string): void {
  const name = clip(text.split(/\s+/).filter(Boolean).join(" "), 200);
  if (name.length < 3) {
    say(s, contact.wa_id, texts.ASK_RAZAO);
    return;
  }
  const data = { ...(contact.state_data || {}) };
  data.empresa = { razao_social: name.toUpperCase(), regime: "desconhecido", manual: true };
  contact.state_data = data;
  createClient(sv, s, contact);
}

async function confirmarEmpresa(sv: Services, s: Session, _ev: Inbound, contact: Contact, _client: Client | null, text: string): Promise<void> {
  if (isYes(text)) {
    createClient(sv, s, contact);
  } else if (isNo(text)) {
    contact.state = "aguardando_cnpj";
    say(s, contact.wa_id, "Sem problema. Me envie o CNPJ correto.");
  } else {
    const cnpj = cleanCnpj(text);
    if (cnpj.length === 14 && validCnpj(cnpj)) await receiveCnpj(sv, s, contact, cnpj);
    else say(s, contact.wa_id, "Responda *1* se os dados estão certos ou *2* para enviar outro CNPJ.");
  }
}

function createClient(sv: Services, s: Session, contact: Contact): void {
  const data = { ...(contact.state_data || {}) };
  const emp: Record<string, unknown> = (data.empresa as Record<string, unknown>) || {};
  const cnpj = String(data.cnpj);
  let client = s.first(Client, "cnpj = ?", cnpj);
  if (client === null) client = s.add(create(Client, { cnpj, status: ClientStatus.ONBOARDING, fronts: [], profile: {}, company_data: {} }));
  const str = (k: string): string | null => (emp[k] === undefined || emp[k] === null ? null : String(emp[k]));
  client.razao_social = str("razao_social") || client.razao_social || cnpj;
  client.nome_fantasia = str("nome_fantasia");
  client.cnae_codigo = str("cnae_codigo");
  client.cnae_descricao = str("cnae_descricao");
  client.municipio = str("municipio");
  client.uf = str("uf");
  client.endereco = str("endereco");
  client.situacao_cadastral = str("situacao");
  client.data_abertura = str("data_abertura");
  client.regime = str("regime") || "desconhecido";
  client.company_data = Object.fromEntries(Object.entries(emp).filter(([, v]) => v !== null && v !== undefined));
  s.flush();
  // outro número que tinha começado o cadastro desta empresa deixa de ser o principal
  for (const other of s.all(Contact, "client_id = ? AND id != ?", client.id, contact.id)) other.is_primary = false;
  contact.client_id = client.id;
  contact.is_primary = true;
  audit(s, contact.wa_id, "cadastro_iniciado", client.id, "client", client.id, { cnpj });
  notifyAdmin(
    sv, s, "novo_lead",
    `Novo cadastro iniciado por ${contact.profile_name || contact.wa_id} (${contact.wa_id}): ${client.razao_social} · ${fmtCnpj(cnpj)}`,
    { client },
  );
  advance(s, contact, client);
}

/** Pergunta o próximo dado que falta; com tudo preenchido, mostra a confirmação. */
export function advance(s: Session, contact: Contact, client: Client): void {
  const data = contact.state_data || {};
  if (client.regime === "desconhecido" && !data.regime_ok) {
    contact.state = "perguntar_regime";
    say(s, contact.wa_id, texts.ASK_REGIME);
  } else if (!contact.name) {
    contact.state = "aguardando_nome";
    say(s, contact.wa_id, texts.ASK_NAME);
  } else if (!contact.cpf) {
    contact.state = "aguardando_cpf";
    say(s, contact.wa_id, texts.askCpf(contact.first_name));
  } else if (!data.email_ok) {
    contact.state = "aguardando_email";
    say(s, contact.wa_id, texts.ASK_EMAIL);
  } else if (!client.plan) {
    contact.state = "escolher_plano";
    say(s, contact.wa_id, plansMenu());
  } else {
    contact.state = "confirmar_dados";
    say(s, contact.wa_id, confirmationText(contact, client));
  }
}

function flag(contact: Contact, key: string): void {
  contact.state_data = { ...(contact.state_data || {}), [key]: true };
}

function perguntarRegime(_sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): void {
  const n = normalize(text);
  let choice: string | null = text ? (REGIMES[n.slice(0, 1)] ?? null) : null;
  for (const [key, regime] of [["simples", "simples"], ["mei", "mei"], ["presumido", "presumido"], ["real", "real"]] as const) {
    if (n.includes(key)) choice = regime;
  }
  if (!choice) {
    say(s, contact.wa_id, texts.ASK_REGIME);
    return;
  }
  client!.regime = choice;
  flag(contact, "regime_ok");
  advance(s, contact, client!);
}

/** str.isupper()/islower() do Python: todas as letras com caixa numa caixa só (e pelo menos uma letra). */
function allCase(text: string, upper: boolean): boolean {
  let cased = false;
  for (const ch of text) {
    const lo = ch.toLowerCase();
    const up = ch.toUpperCase();
    if (lo === up) continue;
    cased = true;
    if (upper ? ch !== up : ch !== lo) return false;
  }
  return cased;
}

function aguardandoNome(_sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): void {
  const name = clip(text.replace(/\n/g, " ").split(/\s+/).filter(Boolean).join(" "), 160);
  const words = name.split(" ").filter((w) => [...w].length > 1);
  if (words.length < 2 || /\d/.test(name)) {
    say(s, contact.wa_id, "Preciso do seu *nome completo* (nome e sobrenome), como no documento.");
    return;
  }
  contact.name = allCase(name, true) || allCase(name, false) ? titleCase(name) : name;
  advance(s, contact, client!);
}

function aguardandoCpf(_sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): void {
  const cpf = onlyDigits(text);
  if (!validCpf(cpf)) {
    say(s, contact.wa_id, "Esse CPF não parece válido. Confere e me envie de novo (11 números)?");
    return;
  }
  contact.cpf = cpf;
  advance(s, contact, client!);
}

function aguardandoEmail(_sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): void {
  const n = normalize(text);
  if (["pular", "nao tenho", "não tenho", "sem email", "sem e-mail"].includes(n)) {
    contact.email = null;
  } else if (validEmail(text)) {
    contact.email = clip(text.trim().toLowerCase(), 160);
  } else {
    say(s, contact.wa_id, "Não reconheci esse e-mail. Envie no formato nome@empresa.com.br (ou responda *pular*).");
    return;
  }
  flag(contact, "email_ok");
  advance(s, contact, client!);
}

function escolherPlano(_sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): void {
  const n = normalize(text);
  let choice: [string, string] | null = n ? (PLAN_CHOICES[n] ?? PLAN_CHOICES[n.slice(0, 1)] ?? null) : null;
  for (const key of ["bronze", "prata", "ouro", "progressiva"]) if (n.includes(key)) choice = PLAN_CHOICES[key]!;
  if (!choice) {
    say(s, contact.wa_id, "Responda *1*, *2*, *3* ou *4* para escolher.\n\n" + plansMenu());
    return;
  }
  [client!.commission_mode, client!.plan] = choice;
  advance(s, contact, client!);
}

export function confirmationText(contact: Contact, client: Client): string {
  return [
    "*Confira os dados do contrato:*",
    `Empresa: ${client.razao_social}`,
    `CNPJ: ${fmtCnpj(client.cnpj)}`,
    `Regime: ${REGIME_LABEL[client.regime] ?? client.regime}`,
    `Representante: ${contact.name}`,
    `CPF: ${maskCpf(contact.cpf)}`,
    `E-mail: ${contact.email || "—"}`,
    `Comissão: ${planText(client)}`,
    "",
    "*1* Está tudo certo, gerar o contrato\n*2* Corrigir algum dado",
  ].join("\n");
}

export const CORRECTION_MENU = "O que você quer corrigir?\n*1* Empresa (CNPJ)\n*2* Nome\n*3* CPF\n*4* E-mail\n*5* Plano\n*6* Regime tributário";

async function confirmarDados(sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): Promise<void> {
  if (isYes(text) || ["gerar", "gerar contrato"].includes(normalize(text))) {
    await contractFlow.requestContract(sv, s, client!, contact);
    return;
  }
  if (isNo(text) || normalize(text).startsWith("corrig")) {
    contact.state = "corrigir_dados";
    say(s, contact.wa_id, CORRECTION_MENU);
    return;
  }
  say(s, contact.wa_id, "Responda *1* para gerar o contrato ou *2* para corrigir algum dado.");
}

function corrigirDados(_sv: Services, s: Session, _ev: Inbound, contact: Contact, _client: Client | null, text: string): void {
  const n = normalize(text).slice(0, 1);
  const targets: Record<string, [string, string]> = {
    "1": ["aguardando_cnpj", "Me envie o CNPJ correto."],
    "2": ["aguardando_nome", "Qual é o nome completo correto?"],
    "3": ["aguardando_cpf", "Qual é o CPF correto?"],
    "4": ["aguardando_email", "Qual é o e-mail correto? (ou *pular*)"],
    "5": ["escolher_plano", plansMenu()],
    "6": ["perguntar_regime", texts.ASK_REGIME],
  };
  const target = targets[n];
  if (!target) {
    say(s, contact.wa_id, "Responda com o número do dado: *1* Empresa · *2* Nome · *3* CPF · *4* E-mail · *5* Plano · *6* Regime");
    return;
  }
  contact.state = target[0];
  say(s, contact.wa_id, target[1]);
}

function aguardandoVinculo(_sv: Services, s: Session, _ev: Inbound, contact: Contact): void {
  say(s, contact.wa_id, "Seu pedido de acesso está com a equipe. Assim que for autorizado, aviso por aqui. 🙂");
}

/** Contrato à espera dos dados da Automine (`contractFlow.requestContract`). */
async function aguardandoEmissao(sv: Services, s: Session, _ev: Inbound, contact: Contact, client: Client | null, text: string): Promise<void> {
  if (client === null) {
    contact.state = "aguardando_cnpj";
    say(s, contact.wa_id, "Me envie o *CNPJ* da empresa.");
    return;
  }
  await contractFlow.handleHeld(sv, s, contact, client, text);
}

export function repeatQuestion(s: Session, contact: Contact, client: Client | null): void {
  const prompts: Record<string, string> = {
    aguardando_cnpj: "Me envie o *CNPJ* da empresa.",
    confirmar_empresa: "Os dados da empresa estão certos? *1* Sim · *2* Não",
    aguardando_razao: texts.ASK_RAZAO,
    perguntar_regime: texts.ASK_REGIME,
    aguardando_nome: texts.ASK_NAME,
    aguardando_cpf: "Qual é o seu *CPF*?",
    aguardando_email: texts.ASK_EMAIL,
    escolher_plano: plansMenu(),
  };
  if (contact.state === "confirmar_dados" && client) say(s, contact.wa_id, confirmationText(contact, client));
  else if (contact.state === contractFlow.ISSUE_HOLD) say(s, contact.wa_id, contractFlow.HOLD_TEXT);
  else if (contact.state in prompts) say(s, contact.wa_id, prompts[contact.state]!);
}

function reset(contact: Contact, client: Client | null): void {
  contact.state_data = {};
  if (client !== null && client.status === ClientStatus.ONBOARDING) contact.client_id = null;
}

const STATES: Record<string, Handler> = {
  novo,
  aguardando_cnpj: aguardandoCnpj,
  confirmar_empresa: confirmarEmpresa,
  aguardando_razao: aguardandoRazao,
  perguntar_regime: perguntarRegime,
  aguardando_nome: aguardandoNome,
  aguardando_cpf: aguardandoCpf,
  aguardando_email: aguardandoEmail,
  escolher_plano: escolherPlano,
  confirmar_dados: confirmarDados,
  corrigir_dados: corrigirDados,
  aguardando_vinculo: aguardandoVinculo,
  aguardando_emissao: aguardandoEmissao,
};

export function describePlan(client: Client): string {
  if ((client.commission_mode || "plano") === "progressiva") return "Progressiva (20% / 15% / 10%)";
  const p = PLANS[client.plan || "prata"] ?? PLANS.prata!;
  return `${p.nome} (${fmtFixed(p.taxa, 0)}%)`;
}

export { fmtCpf };
