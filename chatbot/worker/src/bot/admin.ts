/**
 * Comandos do administrador pelo WhatsApp (números em ADMIN_NUMBERS ou a conversa "comigo" do número do robô).
 *
 * Aqui fica tudo o que precisa de decisão humana: liberar contrato com assinatura a conferir, validar valores negociados
 * com fornecedores e adquirentes, registrar implementação e economia realizada, faturar, suspender e liberar acesso.
 * Cliente pode ser indicado por CNPJ, `#id` ou telefone; oportunidade por código (`OP-12` ou `OP-000012`).
 */
import { buildProfile } from "../analysis/engine";
import {
  LABELS, OfferError, REQUIRED, bucketRates, compare, monthlyRent, monthsOf, newClientsOnly, settlementDays, settlementLabel, type Comparison,
} from "../analysis/offers";
import { BUCKETS, compareRates, effectiveRates } from "../analysis/payments";
import { addBusinessDays, nextMonth } from "../calendar";
import { missingContractData } from "../config";
import { create, type Session } from "../db/orm";
import { KINDS, REQUIREMENTS } from "../documents/kinds";
import {
  Client, ClientStatus, Contact, Contract, Document, Invoice, Obligation, Offer, OPEN_OPPORTUNITY_STATUSES, Opportunity,
  OpportunityStatus, OutboxMessage, Realization, Reference, audit, type Json,
} from "../models";
import * as market from "../market";
import * as offerCatalog from "../offerCatalog";
import * as priceIndex from "../priceIndex";
import { KeyError, Refs, setReference } from "../references";
import { webSearch } from "../search";
import { storageUsage } from "../storage";
import {
  DAY, HOUR, competenceLabel, competenceOf, dateOf, fmtDate, fmtDatetime, isoTs, localToUtc, pad2, parseIsoTs,
  previousCompetence, ymd, type Ts,
} from "../timeutil";
import { brl, clip, fmtCnpj, fmtFixed, fmtG, maskCpf, normalize, onlyDigits, parseNumber, pct, pyRound, truthy } from "../util";
import * as billing from "./billing";
import * as clientFlow from "./clientFlow";
import {
  clientContacts, clientLabel, dropAlternatives, findClients, findOpportunity, getOrCreateContact, netOf, oppBlock, oppDetail,
  oppStatusLabel, oppValueText, planText, say, tellClient, totals,
} from "./common";
import * as compliance from "./compliance";
import type { Inbound, Services } from "./context";
import * as contractFlow from "./contractFlow";
import { sendDigest } from "./jobs";
import * as privacy from "./privacy";
import * as reports from "./reports";
import * as retention from "./retention";
import * as signups from "./signups";
import * as texts from "./texts";
import { queueDocument } from "./transport";

const COMP_RE = /^(\d{4})-(\d{2})$/;
const FAT_RE = /FAT[-\s]?(\d{4})[-\s]?(\d{1,6})/i;
const TACIT_DAYS = 5; // cláusula 6.2

export const HELP = `*Comandos do administrador*
_<cliente> = CNPJ, #id ou telefone · OP-n = código da economia_

*Clientes*
/status — visão geral do dia
/clientes [ativos|bloqueados|assinatura|cadastro|encerrados|busca]
/cliente <busca> — ficha completa
/docs <cliente> · /doc <id> [ok | tipo <tipo> [AAAA-MM]]
/contrato <cliente>
/ativar <cliente> [forcar] · /recusar <cliente> <motivo>
/vincular <telefone> <cliente>
/msg <cliente> <texto>
/pausar <cliente|telefone> [horas] · /retomar <cliente|telefone>
/bloquear <cliente> <motivo> · /desbloquear <cliente>
/dispensar <cliente> <documento> · /exigir <cliente> <documento>
/encerrar <cliente> <motivo>
/guardar <cliente> [motivo | fim] — documentos depois do encerramento (cláusula 9.5) e dados de cadastro parado
/lgpd [cliente] · /lgpd <cliente> ok [nº] [nota] — pedidos de titulares (prazo de 15 dias)
/anexar <cliente> [tipo] [AAAA-MM] — na legenda de um arquivo

*Economias*
/ops [cliente|OP-n] [validacao|estimadas|validadas|aprovadas|implementadas|descartadas]
/reanalisar <cliente>
/validar OP-n [mensal] [pontual] [nota]
/proposta OP-n debito=0,99 vista=2,49 2a6=2,99 7a12=3,49 [aluguel=0] [antecipacao=1,49] [boleto=1,49] [nota]
/taxas <cliente> <adquirente> debito=1,2 vista=2,9 … [antecipacao=1,99]
/ofertas [cliente] — maquininhas: catálogo ou comparação do cliente
/ofertas <cliente> prazo 0|1|30|auto — em quantos dias ele recebe hoje
/oferta <id> [ok|on|off] — ver, confirmar a tabela, ligar ou desligar
/oferta nova <id> <prazo> debito=… vista=… 2a6=… 7a12=… [pix=…] <provedor>, <plano>
/descartar OP-n [motivo] · /aprovar OP-n
/implementado OP-n [AAAA-MM início da captura]
/realizado OP-n <valor> [AAAA-MM] [nota]

*Faturas*
/fatura <cliente> [AAAA-MM] · /fatura FAT-AAAA-n
/pago FAT-AAAA-n · /cancelar FAT-AAAA-n <motivo>

*Relatórios e mercado*
/relatorio <cliente> [AAAA-MM] [enviar] — relatório de economia (sem "enviar", só a prévia para a equipe)
/mercado [atualizar] — taxas de juros para empresas no Banco Central (as do relatório)
/pesquisar <termos> — busca na web para conferir preços de concorrentes (opcional, BRAVE_SEARCH_KEY)

*Sistema*
/ref [categoria.chave valor [fonte]] · /custos · /resumo`;

const RATE_KEYS: Record<string, string> = {
  debito: "debito", deb: "debito", credito: "credito_vista", vista: "credito_vista", avista: "credito_vista",
  credito_vista: "credito_vista", "2a6": "credito_2a6", credito_2a6: "credito_2a6", parcelado: "credito_2a6",
  "7a12": "credito_7a12", credito_7a12: "credito_7a12", voucher: "voucher", vale: "voucher", pix: "pix",
};
const EXTRA_KEYS: Record<string, string> = { aluguel: "aluguel", antecipacao: "antecipacao", antecip: "antecipacao", boleto: "boleto" };
const OPP_FILTERS: Record<string, readonly string[]> = {
  validacao: [OpportunityStatus.IN_VALIDATION], estimadas: [OpportunityStatus.ESTIMATED], validadas: [OpportunityStatus.VALIDATED],
  aprovadas: [OpportunityStatus.APPROVED], implementadas: [OpportunityStatus.IMPLEMENTED], descartadas: [OpportunityStatus.DISCARDED],
};
const CLIENT_FILTERS: Record<string, string> = {
  ativos: ClientStatus.ACTIVE, bloqueados: ClientStatus.LOCKED, assinatura: ClientStatus.AWAITING_SIGNATURE,
  cadastro: ClientStatus.ONBOARDING, encerrados: ClientStatus.TERMINATED,
};
export const STATUS_LABEL: Record<string, string> = {
  [ClientStatus.ONBOARDING]: "em cadastro", [ClientStatus.AWAITING_SIGNATURE]: "aguardando assinatura",
  [ClientStatus.ACTIVE]: "ativo", [ClientStatus.LOCKED]: "⛔ suspenso", [ClientStatus.TERMINATED]: "encerrado",
};
const REQUIREMENT_ALIASES: Record<string, string> = {
  energia: "conta_energia", luz: "conta_energia", agua: "conta_agua", telefone: "conta_telecom", telecom: "conta_telecom",
  internet: "conta_telecom", banco: "tarifas_bancarias", extrato: "tarifas_bancarias", maquininha: "extrato_maquininha",
  pos: "extrato_maquininha", notas: "notas_compra", nfe: "notas_compra", guias: "guias_impostos", impostos: "guias_impostos",
  das: "guias_impostos", darf: "guias_impostos", vendas: "faturamento", pgdas: "faturamento",
};
const HIDDEN_KINDS = ["outro", "contrato_assinado"];

/** Erro de uso do comando: vira resposta para o administrador. */
export class AdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminError";
  }
}

class Ctx {
  constructor(
    readonly sv: Services,
    readonly s: Session,
    /** quem mandou o comando */
    readonly wa: string,
    readonly actor: string,
    readonly ev: Inbound,
  ) {}

  reply(text: string): void {
    say(this.s, this.wa, text);
  }
}

type Command = (ctx: Ctx, rest: string) => string | null | Promise<string | null>;

export async function handle(sv: Services, s: Session, ev: Inbound): Promise<void> {
  const ctx = new Ctx(sv, s, ev.wa_id, `admin:${ev.wa_id}`, ev);
  const text = ev.body;
  if (ev.has_file && !text.startsWith("/")) {
    ctx.reply("Recebi o arquivo. Para anexar a um cliente, reenvie com a legenda */anexar <cliente> [tipo]*.");
    return;
  }
  if (!text.startsWith("/")) {
    if (["audio", "unsupported", "too_large"].includes(ev.type)) {
      ctx.reply("Só entendo comandos em texto. Envie /ajuda para ver a lista.");
    } else {
      ctx.reply(
        "Olá! Comandos começam com */* — envie */ajuda* para ver a lista. Avisos chegam por aqui e no resumo das " +
          sv.settings.digest_hours.map((h) => `${h}h`).join(" e ") + ".",
      );
    }
    return;
  }
  const space = /\s/.exec(text);
  const name = space ? text.slice(1, space.index) : text.slice(1);
  const rest = space ? text.slice(space.index + 1) : "";
  const command = COMMANDS.get(normalize(name));
  if (command === undefined) {
    ctx.reply(`Não conheço o comando /${name}. Envie /ajuda.`);
    return;
  }
  let answer: string | null;
  try {
    answer = await command(ctx, rest.trim());
  } catch (exc) {
    if (!(exc instanceof AdminError)) throw exc;
    answer = `⚠️ ${exc.message}`;
  }
  if (answer) ctx.reply(answer);
}

// --------------------------------------------------------------------------- auxiliares

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function own<T>(obj: Record<string, T>, key: string): T | undefined {
  return has(obj, key) ? obj[key] : undefined;
}

/** `str.partition` do Python. */
function partition(text: string, sep: string): [string, string, string] {
  const i = text.indexOf(sep);
  return i < 0 ? [text, "", ""] : [text.slice(0, i), sep, text.slice(i + sep.length)];
}

/** `str.split()` do Python (sem argumentos). */
function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/** `str.split(None, max)` do Python: no máximo `max` cortes; o resto fica inteiro. */
function splitMax(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trimStart();
  while (rest && out.length < max) {
    const m = /\s+/.exec(rest);
    if (!m) break;
    out.push(rest.slice(0, m.index));
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest) out.push(rest);
  return out;
}

function inList(n: number): string {
  return `(${Array.from({ length: n }, () => "?").join(", ")})`;
}

function statusLabel(status: string): string {
  return own(STATUS_LABEL, status) ?? status;
}

/** str() do Python para valores guardados em JSON. */
function pyStr(v: Json): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function clientOf(ctx: Ctx, query: string): Client {
  const found = findClients(ctx.s, query).filter((c) => c !== null);
  if (!found.length) throw new AdminError(`Cliente não encontrado: ${query || "(vazio)"}. Use CNPJ, #id ou telefone.`);
  if (found.length > 1) {
    throw new AdminError("Mais de um cliente encontrado:\n" + found.map((c) => `#${c.id} ${clientLabel(c)}`).join("\n") + "\nRepita com o #id.");
  }
  return found[0]!;
}

function clientAndRest(ctx: Ctx, rest: string): [Client, string] {
  const [token, , tail] = partition(rest.trim(), " ");
  if (!token) throw new AdminError("Informe o cliente (CNPJ, #id ou telefone).");
  return [clientOf(ctx, token), tail.trim()];
}

function oppOf(ctx: Ctx, rest: string): [Opportunity, string[]] {
  const parts = words(rest);
  const opp = parts.length ? findOpportunity(ctx.s, null, parts[0]!) : null;
  if (opp === null) throw new AdminError("Informe o código da economia, por exemplo OP-12.");
  return [opp, parts.slice(1)];
}

function invoiceOf(ctx: Ctx, text: string): Invoice {
  const m = FAT_RE.exec(text || "");
  if (!m) throw new AdminError("Informe o código da fatura, por exemplo FAT-2026-1.");
  const code = `FAT-${m[1]}-${String(Number(m[2])).padStart(6, "0")}`;
  const inv = ctx.s.first(Invoice, "code = ?", code);
  if (inv === null) throw new AdminError(`Fatura ${code} não encontrada.`);
  return inv;
}

function compOf(token: string | null | undefined): string | null {
  const m = COMP_RE.exec(token || "");
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) throw new AdminError(`Competência inválida: ${token} (use AAAA-MM).`);
  return token!;
}

/** Separa os primeiros números (até `limit`) do texto livre que vem depois. */
function numbersThenText(args: string[], limit: number): [number[], string] {
  const nums: number[] = [];
  let i = 0;
  while (i < args.length && nums.length < limit) {
    const token = args[i]!;
    if (!/^(R\$)?-?[\d.,]+$/i.test(token)) break;
    const value = parseNumber(token);
    if (value === null) break;
    nums.push(value);
    i += 1;
  }
  return [nums, args.slice(i).join(" ").trim()];
}

function parseRates(args: string[]): [Record<string, number>, Record<string, number>, string] {
  const rates: Record<string, number> = {};
  const extra: Record<string, number> = {};
  const note: string[] = [];
  for (const token of args) {
    if (!token.includes("=")) {
      note.push(token);
      continue;
    }
    const [rawKey, , raw] = partition(token, "=");
    const key = normalize(rawKey);
    const value = parseNumber(raw);
    if (value === null) throw new AdminError(`Valor inválido em ${token}.`);
    const rate = own(RATE_KEYS, key);
    const ext = own(EXTRA_KEYS, key);
    if (rate) rates[rate] = value;
    else if (ext) extra[ext] = value;
    else throw new AdminError(`Não conheço “${key}”. Use: debito, vista, 2a6, 7a12, voucher, pix, aluguel, antecipacao, boleto.`);
  }
  return [rates, extra, note.join(" ")];
}

function requirementOf(token: string): string {
  const t = normalize(token).split(" ").join("_");
  if (has(REQUIREMENTS, t)) return t;
  const alias = own(REQUIREMENT_ALIASES, t);
  if (alias) return alias;
  throw new AdminError("Documento mensal desconhecido. Opções: " + Object.keys(REQUIREMENTS).join(", "));
}

function contactsFor(ctx: Ctx, token: string): Contact[] {
  const digits = onlyDigits(token);
  if (digits.length >= 10 && !token.startsWith("#")) {
    const contact = ctx.s.first(Contact, "wa_id LIKE ? ORDER BY id", `%${digits.slice(-10)}`);
    if (contact !== null) return [contact];
  }
  return clientContacts(ctx.s, clientOf(ctx, token));
}

/** Primeira competência cheia com o novo custo: o mês atual até o dia 5, senão o seguinte (cl. 7.2). */
function captureDefault(ctx: Ctx): string {
  const today = ctx.sv.today();
  const [y, m, d] = ymd(today);
  if (d <= 5) return competenceOf(today);
  const [ny, nm] = nextMonth(y, m);
  return `${String(ny).padStart(4, "0")}-${pad2(nm)}`;
}

// --------------------------------------------------------------------------- visão geral

function cmdHelp(): string {
  return HELP;
}

/** O que depende da equipe agora (usado no /status e no resumo do dia). */
export function teamTodo(sv: Services, s: Session): string[] {
  const signed = s.count(Contract, "status = 'assinado'");
  const validating = s.count(Opportunity, "status = ?", OpportunityStatus.IN_VALIDATION);
  const approved = s.count(Opportunity, "status = ?", OpportunityStatus.APPROVED);
  const toReview = s.count(Document, "status = 'revisar'");
  const contested = s.count(Invoice, "status = 'contestada'");
  const failed = s.count(OutboxMessage, "failed_at >= ?", sv.now() - DAY);
  const stale = offerCatalog.staleOffers(s, sv.today()).length;
  const todo: string[] = [];
  if (signed) todo.push(`• ${signed} contrato(s) assinado(s) para conferir (/clientes assinatura)`);
  if (validating) todo.push(`• ${validating} economia(s) para negociar e validar (/ops validacao)`);
  if (approved) todo.push(`• ${approved} economia(s) aprovada(s) para implementar (/ops aprovadas)`);
  if (toReview) todo.push(`• ${toReview} documento(s) para conferir`);
  if (contested) todo.push(`• ${contested} fatura(s) contestada(s) em conciliação`);
  if (failed) todo.push(`• ${failed} mensagem(ns) não entregue(s) nas últimas 24h`);
  if (stale) todo.push(`• ${stale} oferta(s) de maquininha com tabela vencida, fora das comparações (/ofertas)`);
  const disk = storageUsage(sv.db.sql, sv.settings.storage_limit_mb).warning;
  if (disk) todo.push(`• ⚠️ ${disk}`);
  const missing = missingContractData(sv.settings.company);
  if (missing.length) {
    const held = contractFlow.heldContacts(s).length;
    todo.push(
      `• ⚠️ Faltam dados da Automine para o contrato (${missing.join(", ")})` +
        (held ? `: ${held} contrato(s) esperando` : "") + " — npx wrangler secret put <NOME>",
    );
  }
  if (!sv.settings.company.pix_chave) todo.push("• ⚠️ COMPANY_PIX_CHAVE não configurada: as faturas saem sem o PIX copia e cola");
  const lgpd = privacy.openRequests(s);
  if (lgpd.length) {
    const today = sv.today();
    const late = lgpd.filter(([, r]) => r.prazo < today).length;
    todo.push(`• ${lgpd.length} pedido(s) de titular (LGPD) em aberto` + (late ? `, ${late} vencido(s)` : "") + " (/lgpd)");
  }
  return todo;
}

function cmdStatus(ctx: Ctx): string {
  const { s, sv } = ctx;
  const byStatus = s.rows<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM clients GROUP BY status ORDER BY status");
  const opps = s.all(Opportunity, `status IN ${inList(OPEN_OPPORTUNITY_STATUSES.length)} ORDER BY id`, ...OPEN_OPPORTUNITY_STATUSES);
  const impl = opps.filter((o) => o.status === OpportunityStatus.IMPLEMENTED);
  const waiting = opps.filter((o) => o.status === OpportunityStatus.ESTIMATED || o.status === OpportunityStatus.VALIDATED);
  const validating = opps.filter((o) => o.status === OpportunityStatus.IN_VALIDATION);
  const approved = opps.filter((o) => o.status === OpportunityStatus.APPROVED);
  const invoices = s.all(Invoice, `status IN ${inList(billing.OPEN.length)} ORDER BY id`, ...billing.OPEN);
  const overdue = invoices.filter((i) => i.status === "vencida");
  const queued = s.count(OutboxMessage, "sent_at IS NULL AND failed_at IS NULL");
  const gateway = sv.state.get<string>("gateway") ?? "o gateway ainda não se conectou";
  const me = sv.state.get<string>("me");
  let monitor: string;
  if (!sv.settings.healthcheck_url) {
    monitor = "desligado (configure HEALTHCHECK_URL — docs/IMPLANTACAO.md, monitor externo)";
  } else if (sv.state.get<Ts>("heartbeat_at")) {
    const ok = sv.state.get<boolean>("heartbeat_ok");
    monitor = `último sinal ${fmtDatetime(sv.state.get<Ts>("heartbeat_at"))} (${ok ? "ok" : "falha: " + String(sv.state.get("heartbeat_note"))})`;
  } else {
    monitor = "ligado, primeiro sinal no próximo ciclo";
  }
  const disk = storageUsage(sv.db.sql, sv.settings.storage_limit_mb);
  const [implMonthly] = totals(impl);
  const [potMonthly, potOneOff] = totals(opps);
  const lines = [
    `📊 *Automine — ${fmtDatetime(sv.now())}*`,
    `WhatsApp: ${gateway}` + (me ? ` · número ${me}` : ""),
    `Monitor externo: ${monitor}`,
    `Armazenamento: ${Math.round(disk.mb)} MB de ${sv.settings.storage_limit_mb} MB (${Math.floor(disk.pct)}%)`,
    "",
    byStatus.length ? "*Clientes:* " + byStatus.map((r) => `${statusLabel(r.status)} ${r.n}`).join(" · ") : "*Clientes:* nenhum ainda",
    `*Economia implementada:* ${brl(implMonthly)}/mês (${impl.length} itens)`,
    `*Em implementação:* ${approved.length} · *aguardando o cliente:* ${waiting.length} · *em validação:* ${validating.length}`,
    `*Potencial identificado:* ${brl(potMonthly)}/mês + ${brl(potOneOff)} de recuperação`,
    `*Faturas em aberto:* ${invoices.length} (${brl(invoices.reduce((t, i) => t + i.amount, 0))})` +
      (overdue.length ? ` · ⚠️ ${overdue.length} vencida(s)` : ""),
    "",
  ];
  const todo = teamTodo(sv, s);
  lines.push("*Pendências da equipe:*", ...(todo.length ? todo : ["• nenhuma 🎉"]));
  if (queued) lines.push(`\nFila de envio: ${queued} mensagem(ns)`);
  return lines.join("\n");
}

function cmdClients(ctx: Ctx, rest: string): string {
  const f = normalize(rest);
  let rows: Client[];
  if (f && !has(CLIENT_FILTERS, f)) {
    rows = findClients(ctx.s, rest);
    if (!rows.length) return "Nenhum cliente encontrado.";
  } else if (f) {
    rows = ctx.s.all(Client, "status = ? ORDER BY id DESC LIMIT 40", CLIENT_FILTERS[f]!);
  } else {
    rows = ctx.s.all(Client, "ORDER BY id DESC LIMIT 40");
  }
  if (!rows.length) return "Nenhum cliente nessa situação.";
  return rows
    .map((c) => `#${c.id} ${clip(c.display_name, 40)} · ${fmtCnpj(c.cnpj)} · ${statusLabel(c.status)}` + (c.plan ? ` · ${planText(c)}` : ""))
    .join("\n");
}

function cmdClient(ctx: Ctx, rest: string): string {
  const { s, sv } = ctx;
  const c = clientOf(ctx, rest);
  const lines = [
    `*${c.razao_social}* (#${c.id})` + (c.nome_fantasia ? ` — ${c.nome_fantasia}` : ""),
    `CNPJ ${fmtCnpj(c.cnpj)} · ${c.municipio || "-"}/${c.uf || "-"} · regime ${c.regime}`,
    `Atividade: ${c.cnae_codigo || "-"} ${c.cnae_descricao || ""}`.trim(),
    `Situação: ${statusLabel(c.status)}` + (c.lock_reason ? ` — ${c.lock_reason.split(/\r?\n/)[0]}` : ""),
    `Comissão: ${planText(c)}` + (c.activated_at ? ` · ativo desde ${fmtDate(c.activated_at)}` : ""),
  ];
  for (const ct of clientContacts(s, c)) {
    const paused = ct.human_pause_until && ct.human_pause_until > sv.now() ? ` · ⏸️ pausado até ${fmtDatetime(ct.human_pause_until)}` : "";
    lines.push(
      `👤 ${ct.name || ct.profile_name || "-"} · ${ct.wa_id} · CPF ${maskCpf(ct.cpf)}` + (ct.email ? ` · ${ct.email}` : "") +
        (ct.is_primary ? " · principal" : "") + paused,
    );
  }
  const contract = s.first(Contract, "client_id = ? ORDER BY id DESC", c.id);
  if (contract) {
    const level = (contract.validation || {}).nivel;
    lines.push(`📄 Contrato ${contract.code}: ${contract.status}` + (level ? ` (assinatura ${level})` : ""));
  }
  const opps = s.all(Opportunity, "client_id = ? ORDER BY id", c.id);
  if (opps.length) {
    const counts = new Map<string, number>();
    for (const o of opps) counts.set(oppStatusLabel(o), (counts.get(oppStatusLabel(o)) ?? 0) + 1);
    const live = opps.filter((o) => o.status !== OpportunityStatus.DISCARDED);
    const impl = opps.filter((o) => o.status === OpportunityStatus.IMPLEMENTED);
    lines.push(`💰 ${opps.length} economias (${[...counts.entries()].map(([k, v]) => `${v} ${k}`).join(", ")})`);
    lines.push(`   implementado ${brl(totals(impl)[0])}/mês · potencial ${brl(totals(live)[0])}/mês + ${brl(totals(live)[1])}`);
  }
  const pend = compliance.pendingObligations(s, c);
  if (pend.length) {
    lines.push(
      "📌 Pendências: " + pend.slice(0, 6).map((o) => `${compliance.requirementLabel(o.requirement)} ${competenceLabel(o.competence)}`).join("; "),
    );
  }
  const waived: string[] = (c.profile || {}).dispensados || [];
  lines.push("📅 Exige todo mês: " + compliance.requirementsOf(c).join(", ") + (waived.length ? ` (dispensados: ${waived.join(", ")})` : ""));
  const inv = billing.openInvoices(s, c);
  if (inv.length) lines.push("🧾 Faturas em aberto: " + inv.map((i) => `${i.code} ${brl(i.amount)} (${i.status})`).join("; "));
  const ndocs = s.count(Document, "client_id = ?", c.id);
  lines.push(`📎 ${ndocs} documento(s) — /docs ${c.cnpj}`);
  const missing = compliance.missingDiagnosis(c);
  if (missing.length && (c.status === ClientStatus.ACTIVE || c.status === ClientStatus.LOCKED)) {
    lines.push("🔎 Diagnóstico sem: " + missing.slice(0, 6).map(([k]) => (KINDS[k]?.label ?? k).split(" (")[0]).join(", "));
  }
  return lines.join("\n");
}

// --------------------------------------------------------------------------- documentos

function cmdDocs(ctx: Ctx, rest: string): string {
  const c = clientOf(ctx, rest);
  const docs = ctx.s.all(Document, "client_id = ? ORDER BY id DESC LIMIT 20", c.id);
  if (!docs.length) return `${c.display_name}: nenhum documento ainda.`;
  const icon: Record<string, string> = { processado: "✅", revisar: "🟡", erro: "❌", conferido: "☑️", [retention.DELETED]: "🗑️" };
  return (
    `*Documentos de ${c.display_name}* (últimos ${docs.length})\n` +
    docs
      .map((d) => `${own(icon, d.status) ?? "•"} #${d.id} ${d.kind} ${d.competence ? competenceLabel(d.competence) : ""} — ${clip(d.summary || d.filename || "", 90)}`)
      .join("\n") +
    "\n\n/doc <id> mostra o arquivo; /doc <id> ok confirma."
  );
}

function hasData(doc: Document): boolean {
  return Object.keys(doc.extracted || {}).some((k) => !k.startsWith("_") && k !== "competencia");
}

function kindChoices(): string {
  return Object.keys(KINDS).filter((k) => !HIDDEN_KINDS.includes(k)).join(", ");
}

async function cmdDoc(ctx: Ctx, rest: string): Promise<string> {
  const parts = words(rest);
  const idText = (parts[0] || "").replace(/^#+/, "");
  if (!/^\d+$/.test(idText)) throw new AdminError("Use /doc <id> [ok | tipo <tipo> [AAAA-MM]].");
  const { s, sv } = ctx;
  const doc = s.get(Document, Number(idText));
  if (doc === null) throw new AdminError("Documento não encontrado.");
  const client = doc.client_id ? s.get(Client, doc.client_id) : null;
  const action = parts.length > 1 ? normalize(parts[1]) : "";
  if (doc.status === retention.DELETED) {
    if (action) throw new AdminError(`O documento #${doc.id} foi eliminado: não há arquivo nem dados para conferir.`);
    return `#${doc.id} · ${client ? client.display_name : "-"} · ${doc.kind} · ${competenceLabel(doc.competence)} · ${doc.summary || "eliminado"}`;
  }
  if (!action) {
    queueDocument(s, ctx.wa, doc.storage_path, doc.filename || `documento-${doc.id}`, doc.mime || "application/pdf", `Documento #${doc.id}`);
    const keys = clip(Object.keys(doc.extracted || {}).filter((k) => !k.startsWith("_")).join(", "), 300);
    return (
      `#${doc.id} · ${client ? client.display_name : "-"} · ${doc.kind} · ${competenceLabel(doc.competence)} · ` +
      `${doc.status} (confiança ${fmtFixed((doc.confidence || 0) * 100, 0)}%)\n${doc.summary || ""}` +
      (keys ? `\nCampos lidos: ${keys}` : "") + (doc.error ? `\nErro: ${doc.error}` : "")
    );
  }
  if (client === null) throw new AdminError("Documento sem cliente.");
  if (action === "ok") {
    if (HIDDEN_KINDS.includes(doc.kind)) throw new AdminError("Indique o tipo: /doc <id> tipo <tipo> [AAAA-MM]. Tipos: " + kindChoices());
    doc.status = hasData(doc) ? "processado" : "conferido";
  } else if (action === "tipo") {
    const kind = parts.length > 2 ? normalize(parts[2]) : "";
    if (!has(KINDS, kind) || HIDDEN_KINDS.includes(kind)) throw new AdminError("Tipos: " + kindChoices());
    const comp = parts.length > 3 ? compOf(parts[3]) : null;
    const result = await sv.pipeline.reprocess(s, doc, client, kind);
    if (result.kind !== kind || result.needs_review) {
      doc.kind = kind;
      doc.status = result.kind === kind && hasData(doc) ? "processado" : "conferido";
      if (result.kind !== kind) doc.extracted = { _conferido_pela_equipe: true };
      doc.summary = `${KINDS[kind]!.label} (conferido pela equipe)`;
    }
    if (comp) doc.competence = comp;
  } else {
    throw new AdminError("Use /doc <id>, /doc <id> ok ou /doc <id> tipo <tipo> [AAAA-MM].");
  }
  audit(s, ctx.actor, "documento_conferido", client.id, "document", doc.id, { tipo: doc.kind, competencia: doc.competence });
  compliance.recordDiagnosis(client, doc.kind);
  const ob = compliance.fulfill(sv, s, client, doc.kind, doc.competence, doc.extracted, doc.id);
  compliance.autoRequire(client, doc.kind, doc.extracted);
  if (doc.status === "processado") clientFlow.scheduleAnalysis(sv, client);
  const unlocked = client.status === ClientStatus.LOCKED ? compliance.checkUnlock(sv, s, client) : false;
  return (
    `#${doc.id} confirmado como ${doc.kind} ${doc.competence ? competenceLabel(doc.competence) : ""}` +
    (ob ? " · pendência cumprida" : "") + (unlocked ? " · acesso liberado" : "") +
    (doc.status === "processado" ? " · entra na próxima análise" : " · sem dados para análise")
  );
}

async function cmdAttach(ctx: Ctx, rest: string): Promise<string> {
  const { ev, s, sv } = ctx;
  if (!ev.has_file || !ev.media) throw new AdminError("Envie o arquivo com a legenda /anexar <cliente> [tipo] [AAAA-MM].");
  const [client, tail] = clientAndRest(ctx, rest);
  const args = words(tail).map((a) => normalize(a));
  const kind = args.find((a) => has(KINDS, a)) ?? null;
  const compToken = args.find((a) => COMP_RE.test(a));
  const comp = compToken !== undefined ? compOf(compToken) : null;
  if (kind === "contrato_assinado") {
    const contract = contractFlow.currentContract(s, client);
    const contacts = clientContacts(s, client);
    if (contract === null || !contacts.length) throw new AdminError("Cliente sem contrato emitido ou sem contato cadastrado.");
    if (!ev.is_pdf) throw new AdminError("O contrato assinado precisa ser o PDF.");
    await contractFlow.receiveSigned(sv, s, ev, contacts[0]!, client, contract);
    return `Contrato ${contract.code} recebido e conferido: ${(contract.validation || {}).decisao ?? "-"}.`;
  }
  const results = await sv.pipeline.ingest(s, {
    client, contact: null, data: ev.media, filename: ev.filename || "arquivo", mime: ev.mime || "application/octet-stream",
    caption: "", expectedKind: kind, source: "admin", receivedAt: sv.now(), pretext: ev.pretext,
  });
  if (comp) {
    for (const r of results) {
      if (!r.duplicate && r.document.competence === null) {
        r.document.competence = comp;
        r.competence = comp;
      }
    }
  }
  const [lines, review] = clientFlow.registerResults(sv, s, client, results);
  const unlocked = client.status === ClientStatus.LOCKED ? compliance.checkUnlock(sv, s, client) : false;
  let out = `Anexado a ${client.display_name}:\n` + lines.join("\n");
  if (review.length) out += "\nPara confirmar: " + review.map((r) => `/doc ${r.document.id} tipo <tipo>`).join(", ");
  return out + (unlocked ? "\nAcesso liberado." : "");
}

// --------------------------------------------------------------------------- contrato e acesso

function cmdContract(ctx: Ctx, rest: string): string {
  const c = clientOf(ctx, rest);
  const contract = ctx.s.first(Contract, "client_id = ? ORDER BY id DESC", c.id);
  if (contract === null) return `${c.display_name}: nenhum contrato emitido.`;
  const path = contract.signed_pdf_path || contract.pdf_path;
  const suffix = contract.signed_pdf_path ? "assinado" : "enviado";
  if (path) queueDocument(ctx.s, ctx.wa, path, `Contrato-${contract.code}-${suffix}.pdf`, "application/pdf", `Contrato ${contract.code} (${suffix})`);
  const v = contract.validation || {};
  const lines = [`Contrato ${contract.code} · ${contract.status} · enviado ${fmtDatetime(contract.sent_at)}`];
  if (Object.keys(v).length) {
    lines.push(
      `Assinatura: ${v.nivel ?? "-"} · decisão ${v.decisao ?? "-"} · signatário ${v.signatario || "-"} · gov.br ${v.govbr ? "sim" : "não"} · ` +
        `cadeia ${v.cadeia_confiavel ? "confiável" : "não confirmada"}`,
    );
    for (const m of v.motivos || []) lines.push(`• ${m}`);
    for (const n of v.notas || []) lines.push(`· ${n}`);
  }
  return lines.join("\n");
}

function cmdActivate(ctx: Ctx, rest: string): string {
  const [c, tail] = clientAndRest(ctx, rest);
  if (c.status === ClientStatus.ACTIVE || c.status === ClientStatus.LOCKED) return `${c.display_name} já está ativo.`;
  const contract = contractFlow.currentContract(ctx.s, c);
  if (contract === null) throw new AdminError("Cliente sem contrato emitido. O cadastro precisa chegar até a geração do contrato.");
  if (contract.status === "enviado") {
    if (!normalize(tail).includes("forcar")) {
      throw new AdminError(
        "O contrato ainda não voltou assinado. Se a assinatura chegou por outro canal, anexe o PDF com /anexar <cliente> " +
          "contrato_assinado ou use /ativar <cliente> forcar.",
      );
    }
    contract.validation = { ...(contract.validation || {}), ativado_sem_arquivo_por: ctx.actor };
  }
  contractFlow.activate(ctx.sv, ctx.s, c, contract, ctx.actor);
  return `✅ ${clientLabel(c)} ativado. O cliente já recebeu o checklist de documentos.`;
}

function cmdReject(ctx: Ctx, rest: string): string {
  const [c, reason] = clientAndRest(ctx, rest);
  if (reason.length < 5) throw new AdminError("Diga o motivo, ele vai para o cliente: /recusar <cliente> <motivo>.");
  const contract = contractFlow.currentContract(ctx.s, c);
  if (contract === null || contract.status !== "assinado") throw new AdminError("Não há contrato assinado aguardando conferência para este cliente.");
  contractFlow.reject(ctx.sv, ctx.s, c, contract, reason, ctx.actor);
  return `Assinatura recusada; ${c.display_name} recebeu o motivo e o pedido para assinar de novo.`;
}

function cmdLink(ctx: Ctx, rest: string): string {
  const [rawPhone, , query] = partition(rest, " ");
  const phone = onlyDigits(rawPhone);
  if (phone.length < 10 || !query.trim()) throw new AdminError("Use /vincular <telefone com DDI e DDD> <cliente>.");
  const c = clientOf(ctx, query.trim());
  const contact = getOrCreateContact(ctx.s, phone);
  contact.client_id = c.id;
  contact.is_primary = !clientContacts(ctx.s, c).some((x) => x.id !== contact.id && x.is_primary);
  contact.state_data = {};
  if (c.status === ClientStatus.ACTIVE || c.status === ClientStatus.LOCKED) {
    contact.state = "ativo";
    say(ctx.s, phone, `✅ Acesso autorizado! Este número agora também atende a *${c.display_name}*.\n\n` + texts.MENU);
  } else if (c.status === ClientStatus.AWAITING_SIGNATURE) {
    contact.state = "aguardando_assinatura";
    say(ctx.s, phone, `✅ Acesso autorizado para *${c.display_name}*. O contrato está aguardando assinatura.\n\n` + texts.AWAITING_HELP);
  }
  audit(ctx.s, ctx.actor, "numero_vinculado", c.id, "contact", contact.id, { telefone: phone });
  return `Número ${phone} vinculado a ${clientLabel(c)}.`;
}

function cmdMsg(ctx: Ctx, rest: string): string {
  const [token, , text] = partition(rest, " ");
  if (!text.trim()) throw new AdminError("Use /msg <cliente|telefone> <texto>.");
  const contacts = contactsFor(ctx, token);
  for (const ct of contacts) say(ctx.s, ct.wa_id, text.trim());
  audit(ctx.s, ctx.actor, "mensagem_admin", contacts.length ? contacts[0]!.client_id : null, null, null, { texto: text.slice(0, 300) });
  return `Enviado para ${contacts.length} número(s).`;
}

function cmdPause(ctx: Ctx, rest: string): string {
  const [token, , tail] = partition(rest, " ");
  if (!token) throw new AdminError("Use /pausar <cliente|telefone> [horas].");
  const hours = tail.trim() ? parseNumber(tail) : 24;
  const contacts = contactsFor(ctx, token);
  const until = ctx.sv.now() + (hours || 24) * HOUR;
  for (const ct of contacts) ct.human_pause_until = until;
  return `Robô pausado em ${contacts.length} conversa(s) até ${fmtDatetime(until)}. /retomar ${token} para voltar antes.`;
}

function cmdResume(ctx: Ctx, rest: string): string {
  const contacts = contactsFor(ctx, rest.trim());
  for (const ct of contacts) ct.human_pause_until = null;
  return `Robô de volta em ${contacts.length} conversa(s).`;
}

function cmdLock(ctx: Ctx, rest: string): string {
  const [c, reason] = clientAndRest(ctx, rest);
  if (c.status !== ClientStatus.ACTIVE) throw new AdminError(`${c.display_name} não está ativo (${statusLabel(c.status)}).`);
  compliance.lock(ctx.sv, ctx.s, c, reason || "Suspensão determinada pela equipe.", ctx.actor, true);
  return `⛔ ${c.display_name} suspenso. /desbloquear ${c.cnpj} para liberar.`;
}

function cmdUnlock(ctx: Ctx, rest: string): string {
  const { sv, s } = ctx;
  const c = clientOf(ctx, rest);
  if (c.status !== ClientStatus.LOCKED) return `${c.display_name} não está suspenso.`;
  const overdue = compliance.overdueForLock(s, c, sv.today());
  const newDate = addBusinessDays(sv.today(), sv.settings.lock_grace_business_days, c.uf || "SP");
  for (const ob of overdue) ob.lock_date = newDate; // novo prazo, senão a rotina diária suspende de novo amanhã
  compliance.unlock(sv, s, c, ctx.actor);
  return `✅ ${c.display_name} liberado.` + (overdue.length ? ` Documentos ainda pendentes com novo prazo: ${fmtDate(newDate)}.` : "");
}

function cmdWaive(ctx: Ctx, rest: string): string {
  const [c, tail] = clientAndRest(ctx, rest);
  const req = requirementOf(tail);
  compliance.setRequirement(c, req, false);
  let n = 0;
  for (const ob of ctx.s.all(Obligation, "client_id = ? AND requirement = ? AND status = 'pendente' ORDER BY id", c.id, req)) {
    ob.status = "dispensada";
    n += 1;
  }
  audit(ctx.s, ctx.actor, "documento_dispensado", c.id, null, null, { requisito: req });
  const unlocked = c.status === ClientStatus.LOCKED ? compliance.checkUnlock(ctx.sv, ctx.s, c) : false;
  return `${compliance.requirementLabel(req)} dispensado para ${c.display_name} (${n} pendência(s) baixada(s)).` + (unlocked ? " Acesso liberado." : "");
}

function cmdRequire(ctx: Ctx, rest: string): string {
  const [c, tail] = clientAndRest(ctx, rest);
  const req = requirementOf(tail);
  compliance.setRequirement(c, req, true);
  audit(ctx.s, ctx.actor, "documento_exigido", c.id, null, null, { requisito: req });
  return `${compliance.requirementLabel(req)} passa a ser exigido todo mês de ${c.display_name} (a partir da próxima competência).`;
}

function cmdTerminate(ctx: Ctx, rest: string): string {
  const { sv, s } = ctx;
  const [c, reason] = clientAndRest(ctx, rest);
  if (c.status === ClientStatus.TERMINATED) return `${c.display_name} já está encerrado.`;
  if (reason.length < 5) throw new AdminError("Diga o motivo: /encerrar <cliente> <motivo>.");
  c.status = ClientStatus.TERMINATED;
  c.terminated_at = sv.now();
  c.lock_reason = reason;
  const prof = { ...(c.profile || {}) };
  delete prof[retention.NOTICES_KEY]; // prazos novos, avisos novos
  c.profile = prof;
  priceIndex.purgeClient(s, c.id); // preços dele saem da comparação entre clientes
  for (const ct of clientContacts(s, c)) ct.state = "encerrado";
  audit(s, ctx.actor, "contrato_encerrado", c.id, null, null, { motivo: reason.slice(0, 300) });
  const tail = billing.captureTail(sv, s, c);
  tellClient(s, c, terminationNotice(ctx, c, tail));
  let billed: string;
  if (tail.length) {
    billed =
      "Seguem faturadas todo mês, sozinhas, até o fim da captura (cláusula 11.3): " +
      tail.map((o) => `${o.code} até ${competenceLabel(billing.captureEnd(sv, o))}`).join("; ") + ".";
  } else if (billing.collecting(sv, s, c)) {
    billed = "Nenhuma economia em captura; o que já foi realizado e as faturas em aberto continuam na cobrança.";
  } else {
    billed = "Nenhuma economia em captura: não há mais faturas a emitir.";
  }
  const docs = retention.planLines(s, c, sv.today());
  return (
    `${c.display_name} encerrado e avisado pelo WhatsApp. ${billed}` +
    (docs.length
      ? "\n\n*Documentos (cláusula 9.5)*\n" + docs.join("\n") + "\nAntes de cada eliminação a equipe é avisada. " +
        `Para segurar tudo (cobrança, contestação, processo): /guardar ${c.cnpj} <motivo>`
      : "")
  );
}

/** O que continua valendo depois do encerramento, por escrito para o cliente (cláusulas 6.3, 7.4, 9.5 e 11.3). */
function terminationNotice(ctx: Ctx, c: Client, tail: Opportunity[]): string {
  const { sv, s } = ctx;
  const lines = [`O contrato da *${c.display_name}* com a Automine foi encerrado em ${fmtDate(sv.now())}.`];
  if (tail.length) {
    lines.push("", "As comissões das economias já implementadas continuam até o fim de cada período de captura (cláusula 11.3):");
    for (const o of tail) lines.push(`• ${o.code} ${o.title}: até ${competenceLabel(billing.captureEnd(sv, o))}`);
    lines.push(
      "",
      "As faturas continuam chegando por aqui. Para que a economia seja medida, e não presumida (cláusula 7.4), mande o " +
        "extrato de cada mês.",
    );
  }
  const opps = s.all(Opportunity, "client_id = ? AND notified_at IS NOT NULL AND status != ? ORDER BY id", c.id, OpportunityStatus.IMPLEMENTED);
  if (opps.some((o) => o.status !== OpportunityStatus.DISCARDED || truthy((o.evidence || {}).recusa))) {
    lines.push(
      "",
      `Economias que apresentamos e que forem implementadas até ${fmtDate(retention.claimUntil(c))} também geram comissão, ` +
        "mesmo as recusadas (cláusulas 6.3 e 11.3).",
    );
  }
  lines.push(
    "",
    "Seus documentos: apagamos as cópias em até 30 dias e guardamos só o que comprova as comissões (cláusula 9.5). Para " +
      "falar com a equipe, responda *especialista*.",
  );
  return lines.join("\n");
}

/** Cláusula 9.5 e cadastros parados: o que fica e o que sai dos documentos e dados; segura ou libera a eliminação. */
function cmdGuard(ctx: Ctx, rest: string): string {
  const { sv, s } = ctx;
  const [c, arg] = clientAndRest(ctx, rest);
  const hold = retention.holdOf(c);
  const signup = signups.STATUSES.includes(c.status);
  const rule = signup ? "do cadastro parado (LGPD)" : "da cláusula 9.5";
  let head: string;
  if (["fim", "liberar", "off"].includes(normalize(arg))) {
    if (!hold) throw new AdminError(`${c.display_name} não tem guarda pedida.`);
    // avisos antigos não valem: cada eliminação ganha aviso novo, com 7 dias para baixar o que for preciso
    const prof = { ...(c.profile || {}) };
    for (const key of [retention.HOLD_KEY, retention.NOTICES_KEY, signups.NOTICE_KEY]) delete prof[key];
    c.profile = prof;
    audit(s, ctx.actor, "guarda_liberada", c.id, null, null, { motivo: hold.motivo ?? null });
    head = `Guarda de ${c.display_name} liberada: os prazos ${rule} voltam a valer, sempre com aviso antes.`;
  } else if (arg) {
    if (arg.length < 5) throw new AdminError("Diga o motivo: /guardar <cliente> <motivo> (cobrança, contestação, processo…).");
    c.profile = { ...(c.profile || {}), [retention.HOLD_KEY]: { motivo: arg.slice(0, 300), por: ctx.actor, em: isoTs(sv.now()) } };
    audit(s, ctx.actor, "guarda_pedida", c.id, null, null, { motivo: arg.slice(0, 300) });
    head = `Nenhum ${signup ? "dado" : "documento"} de ${c.display_name} será apagado até /guardar ${c.cnpj} fim. Motivo: ${arg.slice(0, 300)}`;
  } else {
    head =
      `*${signup ? "Dados" : "Documentos"} de ${c.display_name}*` +
      (hold
        ? `\n⏸️ Guarda pedida em ${fmtDate(parseIsoTs(hold.em))}: ${hold.motivo} — nada sai até /guardar ${c.cnpj} fim`
        : "");
  }
  if (signup) {
    const due = signups.deletionDate(sv, s, c);
    const since = fmtDate(signups.lastActivity(s, c));
    if (due) {
      return (
        head +
        `\n\nCadastro sem contrato assinado, sem resposta desde ${since}: os dados saem em ${fmtDate(due)} (LGPD), com aviso à ` +
        "pessoa e à equipe 7 dias antes. Uma resposta da pessoa reinicia o prazo." +
        (arg ? "" : `\nPara manter: /guardar ${c.cnpj} <motivo>`)
      );
    }
    return head + `\n\nCadastro sem resposta desde ${since}. Os dados ficam: ${signups.heldBecause(s, c)}.`;
  }
  if (c.status !== ClientStatus.TERMINATED || c.terminated_at === null) {
    return head + "\n\nContrato em vigor: os documentos ficam enquanto ele durar (cláusula 9.5).";
  }
  const planned = retention.planLines(s, c, sv.today());
  const lines = planned.length ? planned : ["• nenhum documento guardado"];
  return (
    head + `\n\nEncerrado em ${fmtDate(retention.endedOn(c))}. Pela cláusula 9.5:\n` + lines.join("\n") +
    (hold || arg ? "" : `\n\nPara segurar tudo (cobrança, contestação, processo): /guardar ${c.cnpj} <motivo>`)
  );
}

/** Pedidos de titulares (LGPD, arts. 18 e 19): lista com prazo e registro da resposta dada pela conversa. */
function cmdLgpd(ctx: Ctx, rest: string): string {
  const today = ctx.sv.today();
  if (!rest.trim()) {
    const items = privacy.openRequests(ctx.s);
    if (!items.length) return "Nenhum pedido de titular (LGPD) em aberto. ✅";
    return [
      `*Pedidos LGPD em aberto* (${items.length})`,
      ...items.map(([c, r]) => privacy.requestLine(c, r, today)),
      "",
      "Responda pela conversa e registre: /lgpd <cliente> ok [nº] [nota].",
    ].join("\n");
  }
  const [c, arg] = clientAndRest(ctx, rest);
  const [word, , tail] = partition(arg, " ");
  if (!["ok", "respondido", "respondida"].includes(normalize(word))) {
    if (arg) throw new AdminError("Use /lgpd <cliente> para ver ou /lgpd <cliente> ok [nº] [nota] para registrar a resposta.");
    const items = privacy.requestsOf(c);
    if (!items.length) return `${c.display_name}: nenhum pedido de titular registrado.`;
    return items.map((r) => privacy.requestLine(c, r, today)).join("\n");
  }
  let [number, , note] = partition(tail.trim(), " ");
  if (!/^\d+$/.test(number)) {
    number = "";
    note = tail.trim();
  }
  const done = privacy.close(ctx.s, c, ctx.actor, number ? Number(number) : null, note, today);
  if (!done.length) throw new AdminError(`${c.display_name}: nenhum pedido em aberto` + (number ? ` com o nº ${number}.` : "."));
  return "Resposta registrada: " + done.map((r) => `nº ${r.n} (${privacy.SHORT[r.tipo]})`).join(", ") + ".";
}

// --------------------------------------------------------------------------- economias

function cmdOps(ctx: Ctx, rest: string): string {
  const s = ctx.s;
  const args = words(rest);
  const single = args.length ? findOpportunity(s, null, args[0]!) : null;
  if (single !== null) {
    const opp = single;
    const client = s.get(Client, opp.client_id)!;
    const extra: string[] = [];
    const ev = opp.evidence || {};
    for (const [key, label] of [["aprovacao", "Aprovação"], ["validacao", "Validação"], ["recusa", "Recusa"]] as const) {
      if (truthy(ev[key])) {
        extra.push(`${label}: ` + Object.entries(ev[key] as Record<string, Json>).filter(([, v]) => truthy(v)).map(([k, v]) => `${k} ${pyStr(v)}`).join(", "));
      }
    }
    if (ev.captura_inicio) extra.push(`Captura desde ${competenceLabel(ev.captura_inicio)}`);
    if (truthy(ev.benchmark)) {
      extra.push("*Fornecedores mais baratos* (só para a equipe: peça cotação em nome do cliente, sem citar outras empresas)");
      for (const b of (ev.benchmark as Json[]).slice(0, 10)) {
        const sellers = ((b.mais_baratos || []) as Json[])
          .map((m) => `${m.fornecedor || "fornecedor"}` + (m.cnpj ? ` (${fmtCnpj(m.cnpj)})` : "") + ` ${brl(m.preco)} em ${fmtDate(m.data)}`)
          .join("; ");
        extra.push(
          `• ${clip(String(b.descricao), 40)} (${b.unidade}): cliente ${brl(b.referencia)} · mediana ${brl(b.mediana)} ` +
            `(${b.empresas} empresas, ${b.regiao}) — ${sellers || "sem fornecedor"}`,
        );
      }
    }
    const realized = s.all(Realization, "opportunity_id = ? ORDER BY period", opp.id);
    if (realized.length) {
      extra.push("Realizado: " + realized.slice(-6).map((r) => `${competenceLabel(r.period)} ${brl(r.amount)} (${r.method})`).join("; "));
    }
    return `[${clientLabel(client)}]\n` + oppDetail(opp, client) + (extra.length ? "\n\n" + extra.join("\n") : "");
  }
  let statuses: readonly string[] = OPEN_OPPORTUNITY_STATUSES;
  let client: Client | null = null;
  for (const a of args) {
    const f = normalize(a);
    const filter = own(OPP_FILTERS, f);
    if (filter) statuses = filter;
    else client = clientOf(ctx, a);
  }
  let where = `status IN ${inList(statuses.length)}`;
  const params: (string | number)[] = [...statuses];
  if (client !== null) {
    where += " AND client_id = ?";
    params.push(client.id);
  }
  const rows = s.all(Opportunity, `${where} ORDER BY id DESC LIMIT 30`, ...params);
  if (!rows.length) return "Nenhuma economia nesse filtro.";
  const ids = [...new Set(rows.map((o) => o.client_id))];
  const names = new Map(s.all(Client, `id IN ${inList(ids.length)}`, ...ids).map((c) => [c.id, c.display_name] as const));
  return (
    rows.map((o) => `${o.code} [${oppStatusLabel(o)}] ${clip(names.get(o.client_id) ?? "", 22)} — ${clip(o.title, 60)}: ${oppValueText(o)}`).join("\n") +
    "\n\n/ops OP-n mostra a memória de cálculo."
  );
}

function cmdReanalyze(ctx: Ctx, rest: string): string {
  const c = clientOf(ctx, rest);
  if (c.status !== ClientStatus.ACTIVE && c.status !== ClientStatus.LOCKED) throw new AdminError("Só clientes ativos têm análise.");
  const found = clientFlow.analyzeAndReport(ctx.sv, ctx.s, c);
  if (!found.length) return `Análise refeita para ${c.display_name}: nada novo (ou sem mudança relevante).`;
  const [m, one] = totals(found);
  return `Análise refeita: ${found.length} economia(s) nova(s)/atualizada(s), ${brl(m)}/mês + ${brl(one)}. Cliente avisado.`;
}

function announceValidated(ctx: Ctx, client: Client, opps: Opportunity[], note = ""): string {
  const sv = ctx.sv;
  const deadline = addBusinessDays(sv.today(), TACIT_DAYS, client.uf || "SP");
  const tacit: Opportunity[] = [];
  for (const o of opps) {
    const eligible = o.best_monthly <= sv.settings.approval_limit_brl;
    o.evidence = {
      ...(o.evidence || {}),
      validacao: { por: ctx.actor, em: isoTs(sv.now()), nota: note || null, prazo_aprovacao: eligible ? deadline : null },
    };
    o.notified_at = sv.now();
    if (eligible) tacit.push(o);
  }
  const [m, one] = totals(opps);
  const lines = [opps.length === 1 ? "✅ *Economia validada pela equipe*" : "✅ *Economias validadas pela equipe*", ""];
  lines.push(...opps.map((o) => oppBlock(o)));
  if (note) lines.push(`\n_${note}_`);
  if (m >= 1) {
    lines.push(`\nCom o ${planText(client)}, ficam com você *${brl(netOf(client, m))}/mês*` + (one >= 1 ? ` + ${brl(one)} de recuperação` : "") + ".");
  }
  const codes = opps.map((o) => o.code).join(" ");
  const first = opps[0]!.code;
  lines.push(
    `\nResponda *APROVO ${first}* para implementar` + (opps.length > 1 ? " (ou *APROVO TODAS*)" : "") +
      `, ou *RECUSO ${first}*. A conta completa: *DETALHES ${first}*.`,
  );
  if (tacit.length) {
    lines.push(
      `Sem recusa até ${fmtDate(deadline)}, ` +
        (tacit.length === 1
          ? "a economia é considerada aprovada"
          : "as economias até " + brl(sv.settings.approval_limit_brl) + "/mês são consideradas aprovadas") +
        " (cláusula 6.2 do contrato).",
    );
  }
  tellClient(ctx.s, client, lines.join("\n"));
  for (const o of opps) {
    audit(ctx.s, ctx.actor, "oportunidade_validada", client.id, "opportunity", o.code, { mensal: o.best_monthly, pontual: o.best_one_off });
  }
  return (
    `${codes} validada(s): ${brl(m)}/mês + ${brl(one)}. Cliente avisado` +
    (tacit.length ? `; aprovação tácita em ${fmtDate(deadline)} se não recusar.` : "; acima da alçada, precisa de APROVO expresso.")
  );
}

function validate(opp: Opportunity, actor: string, now: Ts, monthly: number, oneOff: number, note: string): void {
  if (!truthy((opp.evidence || {}).estimativa_inicial)) {
    opp.evidence = {
      ...(opp.evidence || {}),
      estimativa_inicial: { mensal: opp.monthly_saving, pontual: opp.one_off_saving, calculo: [...(opp.calculation || [])] },
    };
  }
  opp.validated_monthly = pyRound(monthly, 2);
  opp.validated_one_off = pyRound(oneOff, 2);
  opp.validated_by = actor;
  opp.validated_at = now;
  if (note) opp.validation_note = note;
  opp.status = OpportunityStatus.VALIDATED;
}

function cmdValidate(ctx: Ctx, rest: string): string {
  const [opp, args] = oppOf(ctx, rest);
  const open: string[] = [OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION, OpportunityStatus.VALIDATED];
  if (!open.includes(opp.status)) throw new AdminError(`${opp.code} já está ${oppStatusLabel(opp)}.`);
  const [nums, note] = numbersThenText(args, 2);
  const monthly = nums.length ? nums[0]! : opp.best_monthly;
  const oneOff = nums.length > 1 ? nums[1]! : opp.best_one_off;
  if (monthly < 0 || oneOff < 0) throw new AdminError("Valores não podem ser negativos.");
  if (monthly < 1 && oneOff < 1) throw new AdminError("Economia zerada: use /descartar se a negociação não deu resultado.");
  validate(opp, ctx.actor, ctx.sv.now(), monthly, oneOff, note);
  if (note) opp.calculation = [...(opp.calculation || []), `Validação da equipe: ${note}`];
  const client = ctx.s.get(Client, opp.client_id)!;
  return announceValidated(ctx, client, [opp], note);
}

function acquirerOf(acquirers: Record<string, Json>, opp: Opportunity): [string, Json] | null {
  const name = (opp.baseline || {}).adquirente;
  if (typeof name === "string" && has(acquirers, name)) return [name, acquirers[name]];
  const slug = opp.dedupe_key.slice(opp.dedupe_key.lastIndexOf(":") + 1);
  for (const [key, acq] of Object.entries(acquirers)) {
    if (clip(key.toLowerCase().split(" ").join("_"), 30) === slug) return [key, acq];
  }
  return null;
}

function cmdProposal(ctx: Ctx, rest: string): string {
  const { s, sv } = ctx;
  const [opp, args] = oppOf(ctx, rest);
  if (opp.front !== "pagamentos" || !["mdr", "aluguel_pos", "antecipacao", "boleto"].includes(opp.kind)) {
    throw new AdminError("/proposta é para taxas de maquininha e gateway (MDR, aluguel, antecipação, boleto). Para as demais: /validar.");
  }
  const [rates, extra, note] = parseRates(args);
  if (!Object.keys(rates).length && !Object.keys(extra).length) {
    throw new AdminError("Informe as taxas da proposta, ex.: /proposta OP-12 debito=0,99 vista=2,49 2a6=2,99 aluguel=0");
  }
  const client = s.get(Client, opp.client_id)!;
  const found = acquirerOf(buildProfile(s, client, sv.today()).payments.acquirers, opp);
  if (found === null) throw new AdminError("Não achei o extrato dessa maquininha no perfil do cliente.");
  const [name, acq] = found;
  const months = monthsOf(acq);
  const mods: Record<string, Json> = acq.modalidades || {};
  const slug = opp.dedupe_key.slice(opp.dedupe_key.lastIndexOf(":") + 1);
  const siblings = new Map<string, Opportunity>();
  for (const o of s.all(
    Opportunity, "client_id = ? AND front = 'pagamentos' AND status IN (?, ?, ?) ORDER BY id", client.id,
    OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION, OpportunityStatus.VALIDATED,
  )) {
    if (o.dedupe_key.endsWith(":" + slug)) siblings.set(o.kind, o);
  }
  const header = "Proposta negociada pela equipe" + (note ? ` — ${note}` : "");
  const done: Opportunity[] = [];
  if (Object.keys(rates).length) {
    const target = siblings.get("mdr");
    if (target === undefined) throw new AdminError(`Não há economia de taxa (MDR) aberta para ${name}. Use /validar na economia certa.`);
    const baseline = (target.baseline || {}).taxas;
    const base: Record<string, number> = truthy(baseline) ? baseline : effectiveRates(mods);
    const missing = Object.keys(base)
      .filter((b) => has(BUCKETS, b) && !(b in rates) && truthy((mods[b] || {}).bruto))
      .map((b) => BUCKETS[b]!);
    const [saving, lines] = compareRates(mods, months, base, rates);
    if (saving < 1) throw new AdminError("A proposta não reduz o custo frente às taxas atuais. Confira os valores.");
    validate(target, ctx.actor, sv.now(), saving, 0, note);
    target.calculation = [header, ...lines, ...(missing.length ? [`Sem proposta para: ${missing.join(", ")} (mantidas as atuais)`] : [])];
    target.evidence = { ...(target.evidence || {}), proposta: { taxas: rates, nota: note || null } };
    done.push(target);
  }
  if ("aluguel" in extra) {
    const target = siblings.get("aluguel_pos");
    const rent = monthlyRent(acq);
    if (target !== undefined && rent - extra.aluguel! >= 1) {
      validate(target, ctx.actor, sv.now(), rent - extra.aluguel!, 0, note);
      target.calculation = [header, `Aluguel atual ${brl(rent)}/mês → proposta ${brl(extra.aluguel)}/mês`];
      done.push(target);
    }
  }
  if ("antecipacao" in extra) {
    const target = siblings.get("antecipacao");
    const cost = (acq.antecipacao || 0) / months;
    const rate: number | null = acq.antecipacao_taxa_am ?? null;
    if (target !== undefined && rate && rate > extra.antecipacao! && cost >= 1) {
      const saving = (cost * (rate - extra.antecipacao!)) / rate;
      validate(target, ctx.actor, sv.now(), saving, 0, note);
      target.calculation = [
        header,
        `Antecipação ${brl(cost)}/mês a ${pct(rate)} a.m. → ${pct(extra.antecipacao)} a.m. = economia de ${brl(saving)}/mês`,
      ];
      done.push(target);
    }
  }
  if ("boleto" in extra) {
    const target = siblings.get("boleto");
    const slot = mods.boleto || {};
    const paid = slot.qtd || 0;
    const unit = paid ? (slot.taxa || 0) / paid : 0;
    if (target !== undefined && unit > extra.boleto!) {
      const count = paid / months;
      const saving = count * (unit - extra.boleto!);
      validate(target, ctx.actor, sv.now(), saving, 0, note);
      const perMonth = fmtFixed(count, 1).replace(".", ",");
      target.calculation = [
        header,
        `Boleto: ${brl(unit)} → ${brl(extra.boleto)} por boleto × ${perMonth} boletos/mês = economia de ${brl(saving)}/mês`,
      ];
      target.evidence = { ...(target.evidence || {}), proposta: { boleto: extra.boleto!, nota: note || null } };
      done.push(target);
    }
  }
  if (!done.length) throw new AdminError("Nada a validar com esses valores (sem economia aberta correspondente ou sem redução).");
  return announceValidated(ctx, client, done, note);
}

function cmdRates(ctx: Ctx, rest: string): string {
  const { s, sv } = ctx;
  const [c, tail] = clientAndRest(ctx, rest);
  const [rates, extra, name] = parseRates(words(tail));
  if (!name || !(Object.keys(rates).length || "antecipacao" in extra)) {
    throw new AdminError("Use /taxas <cliente> <adquirente> debito=1,2 vista=2,9 2a6=3,4 … [antecipacao=1,99 (% ao mês)]");
  }
  const known = Object.keys(buildProfile(s, c, sv.today()).payments.acquirers);
  const match = known.find((k) => normalize(k) === normalize(name));
  if (match === undefined && known.length) {
    throw new AdminError(`Adquirentes nos extratos de ${c.display_name}: ${known.join(", ")}. Use o mesmo nome.`);
  }
  const key = match ?? name;
  const prof = { ...(c.profile || {}) };
  const contracted = { ...(prof.taxas_contratadas || {}) };
  if (Object.keys(rates).length) contracted[key] = { ...(contracted[key] || {}), ...rates };
  prof.taxas_contratadas = contracted;
  if ("antecipacao" in extra) prof.antecipacao_contratada = { ...(prof.antecipacao_contratada || {}), [key]: extra.antecipacao! };
  c.profile = prof;
  audit(s, ctx.actor, "taxas_contratadas", c.id, null, null, { adquirente: key, taxas: rates, antecipacao_am: extra.antecipacao ?? null });
  const found = clientFlow.analyzeAndReport(sv, s, c);
  return (
    `Taxas contratadas de ${key} registradas para ${c.display_name}.` +
    (found.length ? ` A análise encontrou ${found.length} economia(s) nova(s)/atualizada(s).` : " Sem mudança na análise.")
  );
}

function offerCatalogText(ctx: Ctx): string {
  const s = ctx.s;
  const today = ctx.sv.today();
  const rows = s.all(Offer, "ORDER BY provider, id");
  if (!rows.length) return "Nenhuma oferta cadastrada.";
  const maxAge = offerCatalog.maxAgeDays(s);
  const lines = ["*Ofertas de maquininha e de gateway online* (comparadas com o extrato de cada cliente, no mesmo canal)"];
  for (const r of rows) {
    const state = !r.active ? "desligada" : offerCatalog.isStale(r, today, maxAge) ? "⚠️ conferir a tabela" : "ativa";
    const online = (r.spec || {}).canal === "online" ? " · venda online" : "";
    lines.push(
      `• ${r.id} — ${r.provider} (${r.plan})${online} · recebe ${settlementLabel(r.settlement_days)} · conferida em ` +
        `${fmtDate(r.verified_at)} · ${state}` + (r.source === "equipe" ? " · da equipe" : ""),
    );
  }
  lines.push(`\nCada tabela vale ${maxAge} dias depois de conferida. /oferta <id> ok confirma · /oferta <id> off desliga · /ofertas <cliente> compara.`);
  return lines.join("\n");
}

function clientOffersText(ctx: Ctx, client: Client): string {
  const s = ctx.s;
  const profile = buildProfile(s, client, ctx.sv.today());
  const acquirers = profile.payments.acquirers as Record<string, Json>;
  if (!Object.keys(acquirers).length) return `${client.display_name} ainda não mandou extrato de maquininha.`;
  const share = new Refs(s).call("pagamentos.outras_bandeiras") / 100;
  const lines = [`*Maquininhas e gateways — ${client.display_name}*`];
  for (const [name, acq] of Object.entries(acquirers)) {
    if (acq.misto) {
      lines.push(
        `\n*${name}*: o resumo mistura maquininha e venda online, sem separar. Peça o extrato em planilha (Excel ou CSV) para ` +
          "comparar com as ofertas",
      );
      continue;
    }
    const online = acq.canal === "online";
    const [days, how] = settlementDays(acq, profile.payments.prazo_recebimento ?? null);
    const pool = profile.offers.filter((o) => o.channel === (online ? "online" : "presencial"));
    const comps = pool
      .map((o) => compare(acq, o, share))
      .filter((c): c is Comparison => c !== null)
      .sort((a, b) => b.saving - a.saving);
    if (!comps.length) {
      lines.push(
        `\n*${name}*: ` +
          (online
            ? "venda online sem oferta de gateway comparável (sem venda em cartão, com débito ou ofertas vencidas): a economia " +
              "vem da negociação (/proposta)"
            : "nenhuma oferta comparável (sem venda em cartão ou ofertas vencidas)"),
      );
      continue;
    }
    lines.push(
      `\n*${name}*: ${brl(comps[0]!.card_volume)}/mês em cartão · custo hoje ${brl(comps[0]!.current_cost)}/mês · recebe ` +
        `${settlementLabel(days)} (${how})`,
    );
    comps.slice(0, 6).forEach((c, i) => {
      const slower = c.offer.settlement_days > days ? " · ⚠️ paga mais devagar que hoje" : "";
      const closed = newClientsOnly(c.offer, name) ? ` · ⚠️ só para clientes novos da ${c.offer.provider}` : "";
      const value = c.saving >= 0 ? `economia ${brl(c.saving)}/mês` : `custaria ${brl(-c.saving)}/mês a mais`;
      lines.push(`${i + 1}. ${c.offer.label}: ${brl(c.offer_cost)}/mês → ${value}${slower}${closed}`);
    });
  }
  lines.push(
    "\nAo cliente só vão ofertas que pagam tão rápido quanto hoje e que valem para ele (tabela só para clientes novos não vai " +
      "a quem já usa a mesma marca). Ajuste: /ofertas <cliente> prazo 0|1|30|auto",
  );
  return lines.join("\n");
}

function cmdOffers(ctx: Ctx, rest: string): string {
  const args = words(rest);
  if (!args.length) return offerCatalogText(ctx);
  const client = clientOf(ctx, args[0]!);
  if (args.length === 1) return clientOffersText(ctx, client);
  if (normalize(args[1]) !== "prazo") throw new AdminError("Use /ofertas <cliente> ou /ofertas <cliente> prazo 0|1|30|auto.");
  const value = args.length > 2 ? normalize(args[2]) : "";
  const prof = { ...(client.profile || {}) };
  let label: string;
  if (value === "auto" || value === "automatico") {
    delete prof.prazo_recebimento;
    label = "deduzido do extrato";
  } else if (["0", "1", "30"].includes(value)) {
    prof.prazo_recebimento = Number(value);
    label = settlementLabel(Number(value));
  } else {
    throw new AdminError("Use /ofertas <cliente> prazo 0|1|30|auto (dias em que o cliente recebe as vendas hoje).");
  }
  client.profile = prof;
  audit(ctx.s, ctx.actor, "prazo_recebimento", client.id, null, null, { prazo: prof.prazo_recebimento ?? null });
  const found =
    client.status === ClientStatus.ACTIVE || client.status === ClientStatus.LOCKED ? clientFlow.analyzeAndReport(ctx.sv, ctx.s, client) : [];
  return (
    `Prazo de recebimento de ${client.display_name}: ${label}.` +
    (found.length ? ` A análise mudou (${found.length} economia(s)); cliente avisado.` : " Sem mudança na análise.")
  );
}

function cmdOffer(ctx: Ctx, rest: string): string {
  const { s, sv } = ctx;
  const args = words(rest);
  const usage =
    "Use /oferta <id> [ok|on|off] ou /oferta nova <id> <prazo 0|1|30> [online] debito=… vista=… 2a6=… 7a12=… [pix=…] " +
    "[aluguel=…] <provedor>, <plano> (online: débito opcional)";
  if (!args.length) throw new AdminError(usage);
  if (normalize(args[0]) === "nova") {
    if (args.length < 4 || !/^\d+$/.test(args[2]!)) throw new AdminError(usage);
    const offerId = args[1]!.toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,38}$/.test(offerId)) throw new AdminError("Identificador com letras minúsculas, números e hífen, ex.: stone-parceria.");
    const channel = normalize(args[3]) === "online" ? "online" : "presencial";
    const [rates, extra, name] = parseRates(channel === "online" ? args.slice(4) : args.slice(3));
    const missing = REQUIRED[channel]!.filter((b) => !(b in rates)).map((b) => LABELS[b]);
    if (missing.length) throw new AdminError("Faltam as taxas de: " + missing.join(", ") + ".");
    if (!name) throw new AdminError("Termine com o nome: <provedor>, <plano>.");
    let row: Offer;
    try {
      row = offerCatalog.teamOffer(s, offerId, name, Number(args[2]), rates, extra.aluguel ?? 0, sv.today(), ctx.actor, channel);
    } catch (exc) {
      if (exc instanceof OfferError) throw new AdminError(exc.message);
      throw exc;
    }
    audit(s, ctx.actor, "oferta_registrada", null, "offer", row.id, { taxas: rates, prazo: row.settlement_days });
    return (
      `Oferta ${row.id} registrada: ${row.provider} (${row.plan}), recebe ${settlementLabel(row.settlement_days)}. ` +
      "Vale nas próximas análises; para refazer a de um cliente agora: /reanalisar <cliente>."
    );
  }
  const row = s.get(Offer, args[0]!.toLowerCase());
  if (row === null) throw new AdminError(`Oferta ${args[0]} não encontrada. Envie /ofertas para ver a lista.`);
  const action = args.length > 1 ? normalize(args[1]) : "";
  if (["ok", "conferida", "confirmo"].includes(action)) {
    row.verified_at = sv.today();
    row.updated_by = ctx.actor;
    audit(s, ctx.actor, "oferta_conferida", null, "offer", row.id);
    return `${row.id}: tabela conferida hoje; vale por ${offerCatalog.maxAgeDays(s)} dias.`;
  }
  if (["on", "off", "ligar", "desligar"].includes(action)) {
    row.active = action === "on" || action === "ligar";
    row.updated_by = ctx.actor;
    audit(s, ctx.actor, row.active ? "oferta_ligada" : "oferta_desligada", null, "offer", row.id);
    return `${row.id} ${row.active ? "ligada" : "desligada"}. Vale nas próximas análises.`;
  }
  if (action) throw new AdminError(usage);
  const spec = offerCatalog.toSpec(row);
  const lines = [
    `*${row.id}* — ${spec.label}` + (spec.channel === "online" ? " · venda online" : ""),
    `Recebimento: ${spec.settlement}`,
    `Conferida em ${fmtDate(row.verified_at)} · ${row.active ? "ativa" : "desligada"} · origem: ${row.source}`,
  ];
  if (spec.upfront || spec.monthly_fee) {
    lines.push(`Custos: maquininha ${spec.upfront ? brl(spec.upfront) : "-"} · mensalidade ${brl(spec.monthly_fee)}`);
  }
  if (spec.new_clients_only) lines.push(`Só para clientes novos da ${spec.provider}: não vai a quem já vende com ela.`);
  const names: [string, string][] = [
    ["debito", "débito"], ["credito_vista", "à vista"], ["credito_2a6", "2 a 6x"], ["credito_7a12", "7 a 12x"], ["pix", "PIX"],
  ];
  spec.tiers.forEach((tier, i) => {
    const r = bucketRates(tier.taxas);
    lines.push(`${spec.tierName(i)}: ` + names.filter(([b]) => b in r).map(([b, label]) => `${label} ${pct(r[b])}`).join(" · "));
  });
  if (spec.notes) lines.push(spec.notes);
  if (spec.url) lines.push(spec.url);
  return lines.join("\n");
}

function cmdDiscard(ctx: Ctx, rest: string): string {
  const [opp, args] = oppOf(ctx, rest);
  if (opp.status === OpportunityStatus.IMPLEMENTED || opp.status === OpportunityStatus.DISCARDED) {
    throw new AdminError(`${opp.code} já está ${oppStatusLabel(opp)}.`);
  }
  const reason = args.join(" ");
  opp.status = OpportunityStatus.DISCARDED;
  opp.validation_note = reason || "descartada pela equipe";
  const client = ctx.s.get(Client, opp.client_id)!;
  audit(ctx.s, ctx.actor, "oportunidade_descartada", client.id, "opportunity", opp.code, { motivo: reason.slice(0, 300) });
  if (opp.notified_at) {
    tellClient(
      ctx.s, client,
      `ℹ️ Atualização: a economia ${opp.code} (${opp.title}) saiu da lista` + (reason ? `: ${reason}` : "") + ". As demais seguem normalmente.",
    );
  }
  return `${opp.code} descartada` + (opp.notified_at ? " e cliente avisado." : ".");
}

function cmdApprove(ctx: Ctx, rest: string): string {
  const [opp, args] = oppOf(ctx, rest);
  if (opp.status === OpportunityStatus.IN_VALIDATION) throw new AdminError(`${opp.code} ainda está em validação: use /validar antes.`);
  if (opp.status !== OpportunityStatus.ESTIMATED && opp.status !== OpportunityStatus.VALIDATED) {
    throw new AdminError(`${opp.code} já está ${oppStatusLabel(opp)}.`);
  }
  opp.status = OpportunityStatus.APPROVED;
  opp.approved_at = ctx.sv.now();
  opp.evidence = {
    ...(opp.evidence || {}),
    aprovacao: { forma: "registrada pela equipe", por: ctx.actor, em: isoTs(ctx.sv.now()), nota: args.join(" ") || null },
  };
  const client = ctx.s.get(Client, opp.client_id)!;
  audit(ctx.s, ctx.actor, "oportunidade_aprovada", client.id, "opportunity", opp.code, { forma: "registrada pela equipe" });
  const dropped = dropAlternatives(ctx.s, client, opp, ctx.actor);
  tellClient(ctx.s, client, `✅ Registramos a sua aprovação de *${opp.code}* — ${opp.title} (${oppValueText(opp)}). A equipe já começa a implementação.`);
  return (
    `${opp.code} aprovada (registro da equipe). Cliente avisado. Depois: /implementado ${opp.code}` +
    (dropped.length ? `\nDescartadas por serem o caminho alternativo: ${dropped.map((o) => o.code).join(", ")}` : "")
  );
}

function cmdImplemented(ctx: Ctx, rest: string): string {
  const { sv, s } = ctx;
  const [opp, args] = oppOf(ctx, rest);
  if (opp.status === OpportunityStatus.IN_VALIDATION) throw new AdminError(`${opp.code} ainda está em validação: use /validar com o valor negociado antes.`);
  if (opp.status === OpportunityStatus.IMPLEMENTED || opp.status === OpportunityStatus.DISCARDED) {
    throw new AdminError(`${opp.code} já está ${oppStatusLabel(opp)}.`);
  }
  const start = (args.length ? compOf(args[0]) : null) || captureDefault(ctx);
  const client = s.get(Client, opp.client_id)!;
  if (client.status === ClientStatus.TERMINATED) {
    // cláusulas 6.3 e 11.3-b: apresentada antes, implementada em 12 meses
    const until = retention.claimUntil(client);
    if (!opp.notified_at || start > competenceOf(until)) {
      throw new AdminError(
        `${client.display_name} está encerrado desde ${fmtDate(retention.endedOn(client))}: só gera comissão a economia ` +
          `apresentada antes do encerramento e implementada até ${fmtDate(until)} (cláusulas 6.3 e 11.3).`,
      );
    }
  }
  if (opp.status !== OpportunityStatus.APPROVED) {
    // implementar sem aprovação expressa = aprovação pela execução
    opp.approved_at = sv.now();
    opp.evidence = { ...(opp.evidence || {}), aprovacao: { forma: "implementação", por: ctx.actor, em: isoTs(sv.now()) } };
  }
  opp.status = OpportunityStatus.IMPLEMENTED;
  opp.implemented_at = sv.now();
  opp.evidence = { ...(opp.evidence || {}), captura_inicio: start };
  audit(s, ctx.actor, "oportunidade_implementada", client.id, "opportunity", opp.code, { captura_inicio: start });
  dropAlternatives(s, client, opp, ctx.actor);
  const msg = [`🎉 *Economia implementada:* ${opp.code} — ${opp.title}`];
  if (opp.best_monthly >= 1) {
    msg.push(
      `${brl(opp.best_monthly)}/mês a partir de ${competenceLabel(start)}. Fica com você ${brl(netOf(client, opp.best_monthly))}/mês ` +
        "depois da comissão.",
    );
  }
  if (opp.best_one_off >= 1) {
    msg.push(`Recuperação prevista: ${brl(opp.best_one_off)} — a comissão só incide quando o valor for recebido ou compensado.`);
  }
  tellClient(s, client, msg.join("\n"));
  return `${opp.code} implementada; captura de ${sv.settings.capture_months} meses a partir de ${competenceLabel(start)}.`;
}

function cmdRealized(ctx: Ctx, rest: string): string {
  const { s, sv } = ctx;
  const [opp, args] = oppOf(ctx, rest);
  if (opp.status === OpportunityStatus.DISCARDED) throw new AdminError(`${opp.code} está descartada.`);
  const [nums, tail] = numbersThenText(args, 1);
  if (!nums.length || nums[0]! <= 0) throw new AdminError("Use /realizado OP-n <valor> [AAAA-MM] [nota].");
  const value = nums[0]!;
  const parts = words(tail);
  const given = parts.length && COMP_RE.test(parts[0]!) ? compOf(parts[0]) : null;
  const note = (given ? parts.slice(1) : parts).join(" ");
  const comp = given || competenceOf(sv.today());
  const existing = s.first(Realization, "opportunity_id = ? AND period = ?", opp.id, comp);
  if (existing !== null && existing.invoice_id) {
    const inv = s.get(Invoice, existing.invoice_id);
    throw new AdminError(
      `${competenceLabel(comp)} já foi faturada em ${inv ? inv.code : "outra fatura"}. Cancele a fatura (/cancelar) para corrigir ` +
        "ou registre em outra competência.",
    );
  }
  if (existing !== null) {
    existing.amount = pyRound(value, 2);
    existing.method = "medida";
    existing.note = note || null;
    existing.created_by = ctx.actor;
  } else {
    s.add(create(Realization, {
      opportunity_id: opp.id, client_id: opp.client_id, period: comp, amount: pyRound(value, 2), method: "medida", note: note || null,
      created_by: ctx.actor,
    }));
  }
  if (opp.status !== OpportunityStatus.IMPLEMENTED) {
    opp.status = OpportunityStatus.IMPLEMENTED;
    opp.implemented_at = opp.implemented_at || sv.now();
    opp.evidence = { ...(opp.evidence || {}), captura_inicio: (opp.evidence || {}).captura_inicio || comp };
    dropAlternatives(s, s.get(Client, opp.client_id)!, opp, ctx.actor);
  }
  audit(s, ctx.actor, "economia_realizada", opp.client_id, "opportunity", opp.code, { valor: value, competencia: comp });
  return (
    `${opp.code}: ${brl(value)} realizados em ${competenceLabel(comp)}` + (existing !== null ? " (substitui a presunção do mês)" : "") +
    ". Entra na próxima fatura."
  );
}

// --------------------------------------------------------------------------- faturas

async function cmdInvoice(ctx: Ctx, rest: string): Promise<string> {
  const { s, sv } = ctx;
  let inv: Invoice;
  let client: Client;
  if (FAT_RE.test(rest || "")) {
    inv = invoiceOf(ctx, rest);
    client = s.get(Client, inv.client_id)!;
  } else {
    let tail: string;
    [client, tail] = clientAndRest(ctx, rest);
    const parts = words(tail);
    const comp = (parts.length ? compOf(parts[0]) : null) || previousCompetence(sv.today());
    const current = s.first(Invoice, "client_id = ? AND period = ? ORDER BY id", client.id, comp);
    if (current === null || current.status === "cancelada") {
      const issued = await billing.generateInvoice(sv, s, client, comp, ctx.actor);
      if (issued === null) return `Nada a faturar para ${client.display_name} até ${competenceLabel(comp)} (sem economia realizada pendente).`;
      inv = issued;
    } else {
      inv = current;
    }
  }
  const path = (inv.details || {}).pdf_path;
  if (path) queueDocument(s, ctx.wa, String(path), `Fatura-${inv.code}.pdf`, "application/pdf", `Fatura ${inv.code}`);
  return (
    `${inv.code} · ${client.display_name} · ${competenceLabel(inv.period)} · economia ${brl(inv.savings_period)} · comissão ` +
    `${brl(inv.amount)} · ${inv.status} · vence ${fmtDate(inv.due_date)}`
  );
}

function cmdPaid(ctx: Ctx, rest: string): string {
  const inv = invoiceOf(ctx, rest);
  if (inv.status === "paga" || inv.status === "cancelada") return `${inv.code} já está ${inv.status}.`;
  billing.markPaid(ctx.sv, ctx.s, inv, ctx.actor);
  return `✅ ${inv.code} marcada como paga (${brl(inv.amount)}). Cliente avisado.`;
}

function cmdCancel(ctx: Ctx, rest: string): string {
  const inv = invoiceOf(ctx, rest);
  const reason = rest.replace(FAT_RE, "").trim();
  if (inv.status === "paga" || inv.status === "cancelada") throw new AdminError(`${inv.code} está ${inv.status}.`);
  if (reason.length < 5) throw new AdminError("Diga o motivo: /cancelar FAT-AAAA-n <motivo>.");
  const n = billing.cancelInvoice(ctx.sv, ctx.s, inv, reason, ctx.actor);
  return `${inv.code} cancelada; ${n} item(ns) voltaram para cobrança. Ajuste com /realizado e reemita com /fatura <cliente> ${inv.period}.`;
}

// --------------------------------------------------------------------------- sistema

function cmdRef(ctx: Ctx, rest: string): string {
  const s = ctx.s;
  const parts = splitMax(rest, 2);
  if (parts.length >= 2) {
    const value = parseNumber(parts[1]);
    if (value === null) throw new AdminError("Valor inválido.");
    let ref: Reference;
    try {
      ref = setReference(s, parts[0]!, value, ctx.actor, parts[2] ?? null);
    } catch (exc) {
      if (exc instanceof KeyError || (exc instanceof Error && exc.message.includes("categoria.chave"))) {
        throw new AdminError(`Referência desconhecida: ${parts[0]}. Envie /ref para ver a lista.`);
      }
      throw exc;
    }
    audit(s, ctx.actor, "referencia_alterada", null, "reference", `${ref.category}.${ref.key}`, { valor: value });
    return `${ref.category}.${ref.key} = ${fmtG(value)} ${ref.unit}. Vale para as próximas análises; para refazer a de um cliente: /reanalisar <cliente>.`;
  }
  let rows = s.all(Reference, "ORDER BY category, key");
  if (parts.length) {
    const prefix = parts[0]!.split(".")[0]!;
    rows = rows.filter((r) => r.category.startsWith(prefix));
  }
  const lines: string[] = [];
  let current: string | null = null;
  for (const r of rows) {
    if (r.category !== current) {
      current = r.category;
      lines.push(`\n*${current}*`);
    }
    lines.push(`${r.category}.${r.key} = ${fmtG(r.value)} ${r.unit} — ${r.description}`);
  }
  return ("*Valores de referência* (/ref categoria.chave valor [fonte])" + lines.join("\n")).trim();
}

function cmdCosts(ctx: Ctx): string {
  const { s, sv } = ctx;
  const local = sv.localNow();
  const monthStart = localToUtc(dateOf(local.year, local.month, 1));
  const dayStart = localToUtc(dateOf(local.year, local.month, local.day));
  const spent = (since: Ts) => Number(s.scalar("SELECT COALESCE(SUM(cost_usd), 0) FROM llm_usage WHERE created_at >= ?", since) ?? 0);
  const calls = Number(s.scalar("SELECT COUNT(*) FROM llm_usage WHERE created_at >= ?", monthStart) ?? 0);
  const docs = s.count(Document, "created_at >= ?", monthStart);
  const iaDocs = Number(
    s.scalar("SELECT COUNT(*) FROM documents WHERE created_at >= ? AND json_extract(extracted, '$._lido_por_ia') = 1", monthStart) ?? 0,
  );
  const sent = s.count(OutboxMessage, "sent_at >= ?", monthStart);
  const active = s.count(Client, "status IN (?, ?)", ClientStatus.ACTIVE, ClientStatus.LOCKED);
  const usd = (v: number) => `US$ ${fmtFixed(v, 2).replace(".", ",")}`;
  const models = sv.settings.llm_enabled && sv.llm !== null ? sv.llm.models : [];
  const llm = models.length ? `ligada (${models.join(", depois ")})` : "desligada (custo zero)";
  return [
    `💸 *Custos do mês* (${pad2(local.month)}/${local.year})`,
    `IA para documentos difíceis: ${llm}`,
    `Gasto com IA: ${usd(spent(monthStart))} no mês · ${usd(spent(dayStart))} hoje · ${calls} chamada(s)`,
    `Limites: ${usd(sv.settings.llm_budget_day_usd)}/dia · ${usd(sv.settings.llm_budget_client_month_usd)}/cliente/mês`,
    `Documentos lidos: ${docs} (${docs - iaDocs} só com leitura local)`,
    `Mensagens enviadas: ${sent} · clientes ativos: ${active}`,
    "Servidor: Cloudflare Worker + Durable Object no plano gratuito (sem VPS)",
    "WhatsApp: sem custo por mensagem (gateway próprio, sem API oficial)",
  ].join("\n");
}

/** /relatorio <cliente> [AAAA-MM] [enviar]: gera (ou refaz, com o mesmo código) o relatório de economia. */
async function cmdReport(ctx: Ctx, rest: string): Promise<string> {
  const { s, sv } = ctx;
  const [client, tail] = clientAndRest(ctx, rest);
  const parts = words(tail).map(normalize);
  const comp = parts.map((p) => compOf(p)).find((c) => c !== null) || previousCompetence(sv.today());
  const send = parts.includes("enviar");
  if (send && clientContacts(s, client).length === 0) throw new AdminError("O cliente não tem telefone cadastrado para receber o relatório.");
  const report = await reports.issueReport(sv, s, client, comp, { send, actor: ctx.actor, preview: [ctx.wa] });
  const snap = report.data as unknown as reports.Snapshot;
  const cmp = snap.comparison;
  return (
    `${report.code} · ${client.display_name} · ${competenceLabel(comp)} · economia realizada ${brl(snap.realized_total)}` +
    (cmp ? ` · comparado com ${competenceLabel(cmp.from)}: Automine ${brl(cmp.automine)}, demais ${brl(cmp.others)}` : "") +
    (send ? " · enviado ao cliente ✅" : `\nPrévia só para a equipe. Para mandar ao cliente: /relatorio ${client.cnpj} ${comp} enviar`)
  );
}

/** /mercado [atualizar]: taxas de juros da semana no Banco Central. */
async function cmdMarket(ctx: Ctx, rest: string): Promise<string> {
  const { sv } = ctx;
  if (normalize(rest) === "atualizar") {
    if (!sv.settings.market_data) return "Dados de mercado desligados (MARKET_DATA=0).";
    const out = await market.refreshMarket(sv, () => undefined); // o erro já volta nesta resposta
    if (out.erro) return `⚠️ Não consegui atualizar: ${String(out.erro)}\n\n${market.marketSummary(sv)}`;
  }
  return market.marketSummary(sv);
}

/** /pesquisar <termos>: busca na web para a equipe conferir preços de concorrentes (API do Brave, opcional). */
async function cmdSearch(ctx: Ctx, rest: string): Promise<string> {
  const query = rest.trim();
  if (!query) throw new AdminError("Use /pesquisar <termos>, por exemplo /pesquisar taxas maquininha débito crédito MEI.");
  const key = ctx.sv.settings.search_api_key;
  if (!key) {
    return (
      "Busca na web desligada. A API de busca do Google fechou para novos clientes e encerra em 1º/1/2027; o robô usa " +
      "a do Brave, opcional. Para ligar, crie a chave em api-dashboard.search.brave.com e grave com `npx wrangler " +
      "secret put BRAVE_SEARCH_KEY`. Sem ela, o relatório já compara com o Banco Central e as tabelas públicas das " +
      "maquininhas (/mercado, /ofertas)."
    );
  }
  let results;
  try {
    results = await webSearch(ctx.sv.fetcher, key, query);
  } catch (exc) {
    return `⚠️ A busca falhou: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  if (!results.length) return `Nada encontrado para “${clip(query, 80)}”.`;
  return [
    `🔎 *${clip(query, 80)}*`,
    ...results.map((r, i) => `\n*${i + 1}.* ${r.title}\n${r.snippet}\n${r.url}`),
    "\nConfira o preço na fonte antes de usar: tabela de maquininha entra com /oferta nova; valor de referência, com /ref.",
  ].join("\n");
}

function cmdDigest(ctx: Ctx): string | null {
  const n = sendDigest(ctx.sv, ctx.s, [ctx.wa]);
  return n ? null : "Nenhum aviso pendente. ✅";
}

export const COMMANDS = new Map<string, Command>([
  ["ajuda", cmdHelp], ["help", cmdHelp], ["menu", cmdHelp], ["comandos", cmdHelp],
  ["status", cmdStatus], ["clientes", cmdClients], ["cliente", cmdClient], ["docs", cmdDocs], ["doc", cmdDoc],
  ["anexar", cmdAttach], ["contrato", cmdContract], ["ativar", cmdActivate], ["recusar", cmdReject], ["vincular", cmdLink],
  ["msg", cmdMsg], ["pausar", cmdPause], ["retomar", cmdResume], ["bloquear", cmdLock], ["suspender", cmdLock],
  ["desbloquear", cmdUnlock], ["liberar", cmdUnlock], ["dispensar", cmdWaive], ["exigir", cmdRequire],
  ["encerrar", cmdTerminate], ["guardar", cmdGuard], ["lgpd", cmdLgpd], ["ops", cmdOps], ["economias", cmdOps],
  ["reanalisar", cmdReanalyze],
  ["validar", cmdValidate], ["proposta", cmdProposal], ["taxas", cmdRates], ["descartar", cmdDiscard],
  ["ofertas", cmdOffers], ["oferta", cmdOffer],
  ["aprovar", cmdApprove], ["implementado", cmdImplemented], ["implementada", cmdImplemented],
  ["realizado", cmdRealized], ["realizada", cmdRealized], ["fatura", cmdInvoice], ["pago", cmdPaid], ["paga", cmdPaid],
  ["cancelar", cmdCancel], ["ref", cmdRef], ["custos", cmdCosts], ["resumo", cmdDigest],
  ["relatorio", cmdReport], ["relatorios", cmdReport], ["mercado", cmdMarket], ["pesquisar", cmdSearch], ["busca", cmdSearch],
]);
