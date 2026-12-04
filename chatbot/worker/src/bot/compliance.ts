/**
 * Obrigações mensais: o que cada cliente envia, lembretes, notificação, suspensão e liberação automática.
 *
 * Regra do contrato (cláusula 5): até o N-ésimo dia útil do mês seguinte o cliente envia os documentos do mês.
 * Depois do prazo, recebe uma notificação e tem LOCK_GRACE_BUSINESS_DAYS dias úteis para regularizar; persistindo
 * a falta, o acesso é suspenso. A liberação é automática quando os documentos chegam.
 */
import { addBusinessDays, businessDaysBetween, competenceDueDate } from "../calendar";
import type { Session } from "../db/orm";
import { AUTO_REQUIRE, DEFAULT_REQUIREMENTS, initialChecklist, KINDS, obligationCompetence, REQUIREMENTS, requirementFor } from "../documents/kinds";
import { create } from "../db/orm";
import { Client, ClientStatus, Document, Obligation, audit, type Json } from "../models";
import { competenceLabel, competenceOf, fmtDate, localDate, previousCompetence, type DateStr } from "../timeutil";
import { fmtCnpj } from "../util";
import { notifyAdmin, tellClient } from "./common";
import type { Services } from "./context";

export const ACTIVE_STATUSES: readonly string[] = [ClientStatus.ACTIVE, ClientStatus.LOCKED];

/** "dd/mm" de uma data AAAA-MM-DD. */
export function dayMonth(d: DateStr): string {
  return `${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

export function requirementLabel(req: string): string {
  return (REQUIREMENTS[req] ?? [req])[0];
}

export function requirementsOf(client: Client): string[] {
  const prof = client.profile || {};
  const waived = new Set<string>(prof.dispensados || []);
  const reqs: string[] = prof.requirements && prof.requirements.length ? prof.requirements : [...DEFAULT_REQUIREMENTS];
  return reqs.filter((r) => !waived.has(r));
}

export function ensureRequirements(client: Client): void {
  const prof = { ...(client.profile || {}) };
  if (!("requirements" in prof)) prof.requirements = [...DEFAULT_REQUIREMENTS];
  client.profile = prof;
}

export function setRequirement(client: Client, req: string, required: boolean): void {
  const prof = { ...(client.profile || {}) };
  let reqs: string[] = [...(prof.requirements && prof.requirements.length ? prof.requirements : DEFAULT_REQUIREMENTS)];
  let waived: string[] = [...(prof.dispensados || [])];
  if (required) {
    if (!reqs.includes(req)) reqs.push(req);
    waived = waived.filter((w) => w !== req);
  } else {
    reqs = reqs.filter((r) => r !== req);
    if (!waived.includes(req)) waived.push(req);
  }
  prof.requirements = reqs;
  prof.dispensados = waived;
  client.profile = prof;
}

/** Conta/extrato enviado uma vez passa a ser exigido todo mês (a análise depende da série). */
export function autoRequire(client: Client, kind: string, extracted: Record<string, Json> | null): string | null {
  const req = requirementFor(kind, extracted);
  const prof = client.profile || {};
  if (!req || !AUTO_REQUIRE.has(req) || (prof.dispensados || []).includes(req)) return null;
  const reqs: string[] = [...(prof.requirements && prof.requirements.length ? prof.requirements : DEFAULT_REQUIREMENTS)];
  if (reqs.includes(req)) return null;
  reqs.push(req);
  client.profile = { ...prof, requirements: reqs };
  return req;
}

export function firstCompetence(client: Client): string | null {
  return client.activated_at ? competenceOf(localDate(client.activated_at)) : null;
}

function matchingDocument(s: Session, client: Client, comp: string, req: string): Document | null {
  for (const doc of s.all(Document, "client_id = ? AND status != 'erro' ORDER BY id", client.id)) {
    if (requirementFor(doc.kind, doc.extracted) === req && obligationCompetence(doc.kind, doc.competence) === comp) return doc;
  }
  return null;
}

export function createObligations(sv: Services, s: Session, client: Client, comp: string): Obligation[] {
  const due = competenceDueDate(comp, sv.settings.monthly_due_business_day, client.uf || "SP");
  const created: Obligation[] = [];
  for (const req of requirementsOf(client)) {
    if (s.first(Obligation, "client_id = ? AND competence = ? AND requirement = ?", client.id, comp, req) !== null) continue;
    const ob = create(Obligation, { client_id: client.id, competence: comp, requirement: req, due_date: due, status: "pendente" });
    const doc = matchingDocument(s, client, comp, req);
    if (doc !== null) {
      ob.status = "entregue";
      ob.document_id = doc.id;
      ob.fulfilled_at = sv.now();
    }
    s.add(ob);
    created.push(ob);
  }
  s.flush();
  return created;
}

export function ensureObligations(sv: Services, s: Session, today: DateStr | null = null): number {
  const day = today || sv.today();
  const comp = previousCompetence(day);
  let total = 0;
  for (const client of s.all(Client, "status IN (?, ?) ORDER BY id", ...ACTIVE_STATUSES)) {
    const start = firstCompetence(client);
    if (start && comp >= start) total += createObligations(sv, s, client, comp).length;
  }
  return total;
}

/** Marca como entregue a obrigação que o documento cumpre (a primeira, se ele cobrir vários meses). */
export function fulfill(
  sv: Services, s: Session, client: Client, kind: string, competence: string | null, extracted: Record<string, Json> | null,
  documentId: number,
): Obligation | null {
  const req = requirementFor(kind, extracted);
  if (!req) return null;
  const pending = s.all(Obligation, "client_id = ? AND requirement = ? AND status = 'pendente' ORDER BY competence", client.id, req);
  const comp = obligationCompetence(kind, competence);
  const x = extracted || {};
  const start = String(x.periodo_inicio || "").slice(0, 7);
  const end = String(x.periodo_fim || "").slice(0, 7);
  let targets: Obligation[];
  if (comp) targets = pending.filter((o) => o.competence === comp);
  else if (start && end) targets = pending.filter((o) => start <= o.competence && o.competence <= end); // extrato de vários meses
  else targets = pending.slice(0, 1); // sem data no documento: vale para a pendência mais antiga
  for (const ob of targets) {
    ob.status = "entregue";
    ob.document_id = documentId;
    ob.fulfilled_at = sv.now();
  }
  return targets[0] ?? null;
}

export function pendingObligations(s: Session, client: Client): Obligation[] {
  return s.all(Obligation, "client_id = ? AND status = 'pendente' ORDER BY competence, requirement", client.id);
}

export function overdueForLock(s: Session, client: Client, today: DateStr): Obligation[] {
  return pendingObligations(s, client).filter((o) => o.lock_date && o.lock_date <= today);
}

function list(obs: Obligation[]): string {
  return obs.map((o) => `• ${requirementLabel(o.requirement)} — ${competenceLabel(o.competence)}`).join("\n");
}

export interface ComplianceStats {
  criadas: number;
  lembretes: number;
  notificacoes: number;
  bloqueios: number;
}

/** Roda uma vez por dia: cria obrigações, lembra, notifica e suspende. */
export function dailyCompliance(sv: Services, s: Session): ComplianceStats {
  const today = sv.today();
  const stats: ComplianceStats = { criadas: ensureObligations(sv, s, today), lembretes: 0, notificacoes: 0, bloqueios: 0 };
  const grace = sv.settings.lock_grace_business_days;
  const byClient = new Map<number, Obligation[]>();
  for (const ob of s.all(Obligation, "status = 'pendente' ORDER BY id")) {
    let arr = byClient.get(ob.client_id);
    if (!arr) byClient.set(ob.client_id, (arr = []));
    arr.push(ob);
  }
  for (const [clientId, obs] of byClient) {
    const client = s.get(Client, clientId);
    if (client === null || !ACTIVE_STATUSES.includes(client.status)) continue;
    const uf = client.uf || "SP";
    const remind: Obligation[] = [];
    const dueToday: Obligation[] = [];
    const notices: Obligation[] = [];
    const lockNow: Obligation[] = [];
    for (const ob of obs) {
      if (ob.lock_date && today >= ob.lock_date) {
        lockNow.push(ob);
      } else if (today > ob.due_date && ob.notified_at === null) {
        ob.notified_at = sv.now();
        ob.lock_date = addBusinessDays(today, grace, uf);
        notices.push(ob);
      } else if (today === ob.due_date && ob.reminders < 2) {
        ob.reminders = 2;
        dueToday.push(ob);
      } else if (today < ob.due_date && ob.reminders === 0 && businessDaysBetween(today, ob.due_date, uf) <= 2) {
        ob.reminders = 1;
        remind.push(ob);
      }
    }
    if (remind.length) {
      tellClient(
        s, client,
        `📅 Lembrete: até ${dayMonth(remind[0]!.due_date)} preciso destes documentos:\n${list(remind)}\n\n` +
          "É só enviar por aqui (PDF, foto ou planilha).",
      );
      stats.lembretes += 1;
    }
    if (dueToday.length) {
      tellClient(
        s, client,
        `⏰ Hoje é o último dia para enviar:\n${list(dueToday)}\n\nEnvie por aqui para manter o acompanhamento das economias em dia.`,
      );
      stats.lembretes += 1;
    }
    if (notices.length) {
      const lockDate = notices[0]!.lock_date!;
      tellClient(
        s, client,
        "📌 *Notificação — documentos em atraso* (cláusula 5.3 do contrato)\n" +
          `Não recebi:\n${list(notices)}\n\nVocê tem até *${fmtDate(lockDate)}* para enviar. Depois ` +
          "disso o atendimento fica suspenso até a regularização (a liberação é automática quando os " +
          "documentos chegarem).",
      );
      notifyAdmin(sv, s, "notificacao_atraso", `Notificado por atraso (${notices.length} documento(s)); suspensão em ${dayMonth(lockDate)}.`, { client });
      stats.notificacoes += 1;
    }
    if (lockNow.length && client.status === ClientStatus.ACTIVE) {
      lock(sv, s, client, "Documentos mensais em atraso:\n" + list(lockNow), "sistema");
      stats.bloqueios += 1;
    }
  }
  return stats;
}

export function lock(sv: Services, s: Session, client: Client, reason: string, actor: string, manual = false): void {
  if (client.status === ClientStatus.LOCKED) return;
  client.status = ClientStatus.LOCKED;
  client.lock_reason = reason;
  client.locked_at = sv.now();
  if (manual) client.profile = { ...(client.profile || {}), bloqueio_manual: true };
  audit(s, actor, "acesso_suspenso", client.id, "client", client.id, { motivo: reason });
  tellClient(
    s, client,
    `⛔ *Atendimento suspenso*\n${reason}\n\n` +
      (!manual
        ? "Assim que os documentos chegarem por aqui, o acesso é liberado na hora. As economias já implementadas continuam " +
          "valendo normalmente."
        : "Fale com a equipe para regularizar: responda *especialista*."),
  );
  notifyAdmin(sv, s, "bloqueio", `Acesso suspenso (${fmtCnpj(client.cnpj)}): ${reason}`, { client, urgent: manual });
}

export function unlock(sv: Services, s: Session, client: Client, actor: string): void {
  if (client.status !== ClientStatus.LOCKED) return;
  client.status = ClientStatus.ACTIVE;
  client.lock_reason = null;
  client.locked_at = null;
  const prof = { ...(client.profile || {}) };
  delete prof.bloqueio_manual;
  client.profile = prof;
  audit(s, actor, "acesso_liberado", client.id, "client", client.id);
  tellClient(s, client, "✅ *Acesso liberado!* Obrigado por regularizar. Responda *menu* para ver as opções.");
  notifyAdmin(sv, s, "desbloqueio", `Acesso liberado (${actor}).`, { client });
}

export function checkUnlock(sv: Services, s: Session, client: Client): boolean {
  if (client.status !== ClientStatus.LOCKED || (client.profile || {}).bloqueio_manual) return false;
  if (overdueForLock(s, client, sv.today()).length) return false;
  unlock(sv, s, client, "sistema");
  return true;
}

export function recordDiagnosis(client: Client, kind: string): void {
  const prof = { ...(client.profile || {}) };
  const diag = { ...(prof.diagnostico || { recebidos: {} }) };
  const got = { ...(diag.recebidos || {}) };
  got[kind] = (got[kind] || 0) + 1;
  diag.recebidos = got;
  prof.diagnostico = diag;
  client.profile = prof;
}

export function missingDiagnosis(client: Client): [string, string][] {
  const got: Record<string, number> = ((client.profile || {}).diagnostico || {}).recebidos || {};
  const out: [string, string][] = [];
  for (const [kind, period] of initialChecklist(client.regime)) {
    if ((kind === "pgdas" || kind === "das") && (got.pgdas || got.das) && !(kind in got)) continue; // recebeu um dos dois: o outro vira opcional
    if (!got[kind]) out.push([kind, period]);
  }
  return out;
}

export function pendingSummary(sv: Services, s: Session, client: Client): string {
  const today = sv.today();
  const lines: string[] = [];
  const obs = pendingObligations(s, client);
  if (obs.length) {
    lines.push("*Documentos mensais pendentes:*");
    for (const o of obs) {
      let when: string;
      if (o.lock_date) when = `⚠️ atrasado — regularize até ${dayMonth(o.lock_date)}`;
      else if (today > o.due_date) when = "⚠️ atrasado";
      else when = `até ${dayMonth(o.due_date)}`;
      lines.push(`• ${requirementLabel(o.requirement)} — ${competenceLabel(o.competence)} (${when})`);
    }
  }
  const missing = missingDiagnosis(client);
  if (missing.length) {
    if (lines.length) lines.push("");
    lines.push("*Ainda falta para o diagnóstico completo:*");
    for (const [k, p] of missing.slice(0, 8)) lines.push(`• ${KINDS[k]!.label} (${p})`);
  }
  if (!lines.length) return "✅ Nenhuma pendência! Todos os documentos do mês estão em dia.";
  if (client.status === ClientStatus.LOCKED) lines.unshift("⛔ Atendimento suspenso até o envio dos documentos em atraso.\n");
  return lines.join("\n");
}
