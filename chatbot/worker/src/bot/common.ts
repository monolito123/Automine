/** Funções usadas por todos os fluxos: contatos, avisos ao administrador e textos de economia. */
import { commissionOn, PLANS, rateLabel } from "../analysis/commission";
import { FRONTS } from "../analysis/findings";
import { create, type Session } from "../db/orm";
import { Client, Contact, Notification, Opportunity, OpportunityStatus, audit } from "../models";
import { isoTs, type Ts } from "../timeutil";
import { brl, cleanCnpj, clip, fmtCnpj, fmtFixed, fmtPhone, normalize, onlyDigits } from "../util";
import type { Services } from "./context";
import { queueDocument, queueText } from "./transport";

export const CONFIDENCE: Record<string, string> = { alta: "alta", media: "média", baixa: "baixa" };
const YES = new Set(["1", "sim", "s", "isso", "correto", "certo", "confirmo", "ok", "pode", "isso mesmo", "esta certo", "está certo", "yes"]);
const NO = new Set(["2", "nao", "não", "n", "errado", "incorreto", "corrigir"]);

/** str.strip(chars) do Python: tira os caracteres indicados das duas pontas. */
export function stripChars(text: string, chars: string): string {
  let a = 0;
  let b = text.length;
  while (a < b && chars.includes(text[a]!)) a++;
  while (b > a && chars.includes(text[b - 1]!)) b--;
  return text.slice(a, b);
}

/** Primeira palavra (até o primeiro espaço) de um texto já normalizado. */
export function firstWord(n: string): string {
  if (!n) return "";
  const i = n.indexOf(" ");
  return i < 0 ? n : n.slice(0, i);
}

/** Texto depois do primeiro espaço ("" se não houver). */
export function afterFirstSpace(text: string): string {
  const i = text.indexOf(" ");
  return i < 0 ? "" : text.slice(i + 1);
}

export function isYes(text: string): boolean {
  const t = stripChars(normalize(text), " .!");
  return YES.has(t) || ["sim", "confirm", "pode ger", "pode seguir", "isso"].some((p) => t.startsWith(p));
}

export function isNo(text: string): boolean {
  const t = stripChars(normalize(text), " .!");
  return NO.has(t) || ["nao", "não", "errad", "corrig"].some((p) => t.startsWith(p));
}

export function say(s: Session, waId: string, text: string): void {
  queueText(s, waId, text);
}

export function getOrCreateContact(s: Session, waId: string, pushName: string | null = null): Contact {
  let contact = s.first(Contact, "wa_id = ?", waId);
  if (contact === null) {
    contact = s.add(create(Contact, { wa_id: waId, profile_name: pushName || null, state: "novo", state_data: {} }));
    s.flush();
  } else if (pushName && contact.profile_name !== pushName) {
    contact.profile_name = clip(pushName, 120);
  }
  return contact;
}

export function clientContacts(s: Session, client: Client): Contact[] {
  return s.all(Contact, "client_id = ? ORDER BY is_primary DESC, id", client.id);
}

/** Mensagem para todos os números cadastrados da empresa. */
export function tellClient(s: Session, client: Client, text: string): void {
  for (const c of clientContacts(s, client)) say(s, c.wa_id, text);
}

export function clientLabel(client: Client): string {
  return `${client.display_name} (${fmtCnpj(client.cnpj)})`;
}

/** Busca por CNPJ, telefone, #id ou parte do nome. */
export function findClients(s: Session, query: string): Client[] {
  const q = (query || "").trim();
  if (!q) return [];
  if (q.startsWith("#") && /^\d+$/.test(q.slice(1))) {
    const c = s.get(Client, Number(q.slice(1)));
    return c ? [c] : [];
  }
  const cnpj = cleanCnpj(q);
  if (cnpj.length === 14) {
    const c = s.first(Client, "cnpj = ?", cnpj);
    if (c) return [c];
  }
  const digits = onlyDigits(q);
  if (digits.length >= 10) {
    const contact = s.first(Contact, "wa_id LIKE ?", `%${digits.slice(-10)}`);
    if (contact && contact.client_id) {
      const c = s.get(Client, contact.client_id);
      return c ? [c] : [];
    }
  }
  const like = `%${q.toLowerCase()}%`;
  return s.all(Client, "lower(razao_social) LIKE ? OR lower(nome_fantasia) LIKE ? LIMIT 8", like, like);
}

// --------------------------------------------------------------------------- avisos ao administrador

export interface NotifyOptions {
  client?: Client | null;
  urgent?: boolean;
  /** [caminho no armazenamento, nome do arquivo] */
  document?: [string, string] | null;
  contractId?: number | null;
  documentId?: number | null;
}

/** Registra o aviso; urgentes (e os que levam arquivo) vão na hora, os demais no resumo do dia. */
export function notifyAdmin(sv: Services, s: Session, kind: string, text: string, opts: NotifyOptions = {}): void {
  const client = opts.client ?? null;
  const header = client ? `[${client.display_name}] ` : "";
  const note = s.add(
    create(Notification, {
      client_id: client ? client.id : null,
      kind,
      text: header + text,
      urgent: Boolean(opts.urgent),
      document_id: opts.documentId ?? null,
      contract_id: opts.contractId ?? null,
    }),
  );
  if (opts.urgent || opts.document) {
    for (const admin of sv.adminTargets()) {
      say(s, admin, (opts.urgent ? "🔔 " : "") + header + text);
      if (opts.document) queueDocument(s, admin, opts.document[0], opts.document[1]);
    }
    note.sent_at = sv.now();
  }
}

// --------------------------------------------------------------------------- economia

export function planText(client: Client): string {
  return rateLabel(client.commission_mode || "plano", client.plan);
}

export function netOf(client: Client, monthly: number): number {
  return monthly - commissionOn(monthly, client.commission_mode || "plano", client.plan);
}

const STATUS_LABELS: Record<string, string> = {
  [OpportunityStatus.ESTIMATED]: "estimada",
  [OpportunityStatus.IN_VALIDATION]: "em validação pela equipe",
  [OpportunityStatus.VALIDATED]: "validada — aguardando sua aprovação",
  [OpportunityStatus.APPROVED]: "aprovada",
  [OpportunityStatus.IMPLEMENTED]: "implementada",
  [OpportunityStatus.DISCARDED]: "descartada",
};

export function oppStatusLabel(opp: Opportunity): string {
  return STATUS_LABELS[opp.status] ?? opp.status;
}

export function oppValueText(opp: Opportunity): string {
  const parts: string[] = [];
  if (opp.best_monthly >= 1) parts.push(`${brl(opp.best_monthly)}/mês`);
  if (opp.best_one_off >= 1) parts.push(`${brl(opp.best_one_off)} de recuperação`);
  return parts.join(" + ") || "a definir";
}

export function oppBlock(opp: Opportunity, index: number | null = null): string {
  const head = index ? `*${index}. ${opp.title}*` : `*${opp.title}*`;
  const front = FRONTS[opp.front] ?? opp.front;
  const tag =
    opp.status === OpportunityStatus.IN_VALIDATION
      ? "🔎 estimativa preliminar, em validação pela equipe"
      : opp.status === OpportunityStatus.VALIDATED
        ? "✅ valor validado"
        : `confiança ${CONFIDENCE[opp.confidence] ?? opp.confidence}`;
  return `${head} (${opp.code})\n${front} · ${oppValueText(opp)}\n_${tag}_`;
}

export function oppDetail(opp: Opportunity, client: Client): string {
  const lines = [`*${opp.title}* (${opp.code})`, opp.description, "", `Situação: ${oppStatusLabel(opp)}`, `Economia: ${oppValueText(opp)}`];
  if (opp.best_monthly >= 1) {
    const fee = commissionOn(opp.best_monthly, client.commission_mode || "plano", client.plan);
    lines.push(`Comissão (${planText(client)}): ${brl(fee)}/mês · fica com você ${brl(opp.best_monthly - fee)}/mês`);
  }
  if (opp.calculation && opp.calculation.length) {
    lines.push("", "*Memória de cálculo*", ...opp.calculation.map((c) => `• ${c}`));
  }
  const actions: string[] = (opp.evidence || {}).actions || [];
  if (actions.length) lines.push("", "*Como implementar*", ...actions.map((a) => `• ${a}`));
  if (opp.validation_note) lines.push("", `Nota da equipe: ${opp.validation_note}`);
  return lines.join("\n");
}

/** Soma das economias. Caminhos alternativos (ex.: trocar ou negociar a maquininha) contam só o maior. */
export function totals(opps: Opportunity[]): [number, number] {
  let monthly = 0;
  let oneOff = 0;
  const paths = new Map<string, Map<string, [number, number]>>(); // grupo -> caminho -> [mensal, pontual]
  for (const o of opps) {
    const ev = o.evidence || {};
    if (!ev.exclusivo) {
      monthly += o.best_monthly;
      oneOff += o.best_one_off;
      continue;
    }
    const gkey = `${o.client_id}:${ev.exclusivo}`;
    let group = paths.get(gkey);
    if (!group) paths.set(gkey, (group = new Map()));
    const pkey = ev.caminho || o.code;
    let slot = group.get(pkey);
    if (!slot) group.set(pkey, (slot = [0, 0]));
    slot[0] += o.best_monthly;
    slot[1] += o.best_one_off;
  }
  for (const group of paths.values()) {
    let best: [number, number] | null = null;
    for (const v of group.values()) {
      if (best === null || v[0] > best[0] || (v[0] === best[0] && v[1] > best[1])) best = v;
    }
    monthly += best![0];
    oneOff += best![1];
  }
  return [monthly, oneOff];
}

export function hasAlternatives(opps: Opportunity[]): boolean {
  const groups = new Map<string, Set<unknown>>();
  for (const o of opps) {
    const ev = o.evidence || {};
    if (!ev.exclusivo) continue;
    const key = `${o.client_id}:${ev.exclusivo}`;
    let set = groups.get(key);
    if (!set) groups.set(key, (set = new Set()));
    set.add(ev.caminho ?? null);
  }
  return [...groups.values()].some((p) => p.size > 1);
}

export const ALTERNATIVES_NOTE =
  "_Na maquininha são dois caminhos e você escolhe um: trocar por uma oferta melhor ou negociar com a " +
  "atual. Ao aprovar um, o outro sai da lista. O total acima conta só o maior._";

/** Para “APROVO TODAS”: em cada grupo de alternativas, só o caminho de maior economia. */
export function bestPaths(opps: Opportunity[]): Opportunity[] {
  const group = (o: Opportunity): string | null => {
    const ev = o.evidence || {};
    return ev.exclusivo ? `${o.client_id}:${ev.exclusivo}` : null;
  };
  const path = (o: Opportunity): string => (o.evidence || {}).caminho || o.code;
  const byPath = new Map<string, { g: string; p: string; value: number; order: number }>();
  for (const o of opps) {
    const g = group(o);
    if (!g) continue;
    const key = `${g}\u0000${path(o)}`;
    const cur = byPath.get(key) ?? { g, p: path(o), value: 0, order: byPath.size };
    cur.value += o.best_monthly + o.best_one_off / 12;
    byPath.set(key, cur);
  }
  // sorted() do Python é estável: empate fica com o caminho que apareceu primeiro
  const ranked = [...byPath.values()].sort((a, b) => b.value - a.value || a.order - b.order);
  const chosen = new Map<string, string>();
  for (const r of ranked) if (!chosen.has(r.g)) chosen.set(r.g, r.p);
  return opps.filter((o) => {
    const g = group(o);
    return g === null || chosen.get(g) === path(o);
  });
}

/** Aprovado um caminho, descarta as economias do caminho alternativo ainda em aberto. */
export function dropAlternatives(s: Session, client: Client, chosen: Opportunity, actor: string): Opportunity[] {
  const ev = chosen.evidence || {};
  const group = ev.exclusivo;
  const path = ev.caminho;
  if (!group) return [];
  const dropped: Opportunity[] = [];
  const rows = s.all(
    Opportunity,
    "client_id = ? AND id != ? AND status IN (?, ?, ?)",
    client.id,
    chosen.id,
    OpportunityStatus.ESTIMATED,
    OpportunityStatus.IN_VALIDATION,
    OpportunityStatus.VALIDATED,
  );
  for (const o of rows) {
    const oev = o.evidence || {};
    if (oev.exclusivo !== group || oev.caminho === path) continue;
    o.status = OpportunityStatus.DISCARDED;
    o.validation_note = `caminho alternativo a ${chosen.code}, que foi aprovada`;
    audit(s, actor, "oportunidade_descartada", client.id, "opportunity", o.code, { motivo: o.validation_note });
    dropped.push(o);
  }
  return dropped;
}

export function findOpportunity(s: Session, client: Client | null, codeText: string): Opportunity | null {
  const m = /OP[-\s]?(\d{1,6})/i.exec(codeText || "");
  if (!m) return null;
  const code = `OP-${String(Number(m[1])).padStart(6, "0")}`;
  if (client !== null) return s.first(Opportunity, "code = ? AND client_id = ?", code, client.id);
  return s.first(Opportunity, "code = ?", code);
}

export function plansMenu(): string {
  const lines = ["*Escolha o modelo de comissão* (só sobre a economia realizada):"];
  Object.entries(PLANS).forEach(([key, p], i) => {
    const star = key === "prata" ? " ⭐ mais escolhido" : "";
    lines.push(`*${i + 1}* ${p.nome} — ${fmtFixed(p.taxa, 0)}%${star}\n   _${p.suporte}_`);
  });
  lines.push("*4* Progressiva — 20% até R$ 100 mil de economia acumulada por item, 15% até R$ 500 mil e 10% acima");
  return lines.join("\n");
}

export function phone(waId: string): string {
  return fmtPhone(waId);
}

export function iso(ts: Ts | null | undefined): string | null {
  return isoTs(ts);
}
