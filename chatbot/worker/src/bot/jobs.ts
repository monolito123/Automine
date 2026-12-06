/**
 * Rotinas agendadas. O alarme do Durable Object chama `tick` a cada 5 minutos, ou antes, quando há envio a repetir ou análise pendente.
 *
 * - análises pendentes (alguns segundos depois do último documento recebido);
 * - contratos que esperavam os dados da Automine (saem assim que COMPANY_CNPJ, COMPANY_ENDERECO e
 *   COMPANY_REPRESENTANTE_NOME estiverem configurados);
 * - rotina diária, em dias úteis a partir de DAILY_JOBS_HOUR: obrigações mensais (lembrete, notificação, suspensão),
 *   lembretes de contrato, cadastros parados (dados apagados depois de SIGNUP_KEEP_DAYS), aprovação tácita
 *   (cláusula 6.2), faturamento, cobrança, validade das tabelas de maquininha, eliminação dos documentos de clientes
 *   encerrados (cláusula 9.5), prazos dos pedidos LGPD e as taxas de juros da semana (Banco Central);
 * - relatórios mensais de economia, um por tarefa, depois das rotinas do dia (a fatura registra a economia realizada);
 * - resumo dos avisos para o administrador nas horas de ADMIN_DIGEST_HOURS.
 *
 * Cada rotina registra a execução em `job_runs`: um alarme repetido ou um Worker reiniciado não repete nada no mesmo
 * dia, e uma rotina que falha não fica tentando em laço — a equipe é avisada.
 *
 * No Durable Object cada acordada faz poucas tarefas pesadas (`StepBudget`) e agenda a próxima logo em seguida: o
 * tempo de CPU é contado por chamada, então o trabalho do dia fica dividido em chamadas curtas. Antes de cada tarefa a
 * tentativa é gravada no disco; uma tarefa que derrubou o robô (tempo de CPU esgotado) não é repetida sem fim.
 */
import { isBusinessDay } from "../calendar";
import { missingContractData } from "../config";
import type { Session } from "../db/orm";
import * as market from "../market";
import { Client, ClientStatus, Notification, Offer, Opportunity, OpportunityStatus, audit, runOnce } from "../models";
import * as offerCatalog from "../offerCatalog";
import { addDays, dateOf, daysBetween, fmtDate, fmtDatetime, isoTs, pad2, type DateStr } from "../timeutil";
import { teamTodo } from "./admin";
import * as billing from "./billing";
import * as clientFlow from "./clientFlow";
import { dropAlternatives, notifyAdmin, oppValueText, say, tellClient } from "./common";
import * as compliance from "./compliance";
import type { Services } from "./context";
import * as contractFlow from "./contractFlow";
import * as privacy from "./privacy";
import * as reports from "./reports";
import * as retention from "./retention";
import * as signups from "./signups";

export const DIGEST_MAX_ITEMS = 50;
/** Dia em que os relatórios devidos já saíram (o alarme não procura de novo). */
const REPORTS_DAY = "relatorios_dia";
const OFFER_WARNING_DAYS = 7; // aviso antes de a tabela de uma oferta vencer

/** Cláusula 6.2: economia validada até a alçada, sem recusa em 5 dias úteis da comunicação, conta como aprovada. */
export function tacitApprovals(sv: Services, s: Session): number {
  const today = sv.today();
  let approved = 0;
  for (const opp of s.all(Opportunity, "status = ? ORDER BY id", OpportunityStatus.VALIDATED)) {
    const validation = ((opp.evidence || {}).validacao || {}) as Record<string, unknown>;
    const deadline = validation.prazo_aprovacao as DateStr | undefined;
    if (!deadline || today <= deadline || opp.best_monthly > sv.settings.approval_limit_brl) continue;
    const client = s.get(Client, opp.client_id);
    if (client === null || client.status !== ClientStatus.ACTIVE) continue;
    opp.status = OpportunityStatus.APPROVED;
    opp.approved_at = sv.now();
    opp.evidence = { ...(opp.evidence || {}), aprovacao: { forma: "tácita (cláusula 6.2)", prazo: deadline, em: isoTs(sv.now()) } };
    audit(s, "sistema", "oportunidade_aprovada", client.id, "opportunity", opp.code, { forma: "tacita" });
    dropAlternatives(s, client, opp, "sistema");
    tellClient(
      s, client,
      `✅ Como não houve recusa até ${fmtDate(deadline)}, a economia *${opp.code}* — ${opp.title} (${oppValueText(opp)}) foi ` +
        "aprovada (cláusula 6.2 do contrato). A equipe começa a implementação e te avisa por aqui.",
    );
    notifyAdmin(
      sv, s, "aprovacao_tacita",
      `${opp.code} aprovada por silêncio (${oppValueText(opp)}). Depois de implementar: /implementado ${opp.code}`,
      { client, urgent: true },
    );
    approved += 1;
  }
  return approved;
}

/** Tabela de maquininha perto de vencer ou vencida: avisa a equipe (uma vez antes e uma vez no vencimento). */
export function offersCheck(sv: Services, s: Session): number {
  const today = sv.today();
  const maxAge = offerCatalog.maxAgeDays(s);
  let warned = 0;
  for (const row of s.all(Offer, "active = 1 ORDER BY id")) {
    const lastDay = addDays(row.verified_at, maxAge);
    if (daysBetween(today, lastDay) > OFFER_WARNING_DAYS) continue;
    const expired = today > lastDay;
    if (!runOnce(s, "oferta_tabela", `${row.id}:${row.verified_at}:${expired ? "vencida" : "aviso"}`)) continue;
    const url = (row.spec || {}).url;
    const where = url ? ` em ${String(url)}` : "";
    const text = expired
      ? `A tabela da oferta ${row.id} (${row.provider}) valeu até ${fmtDate(lastDay)} e saiu das comparações. ` +
        `Confira as taxas${where} e envie /oferta ${row.id} ok — ou /oferta ${row.id} off se mudou.`
      : `A tabela da oferta ${row.id} (${row.provider}) vale até ${fmtDate(lastDay)}. Confira as taxas${where} ` +
        `e envie /oferta ${row.id} ok para mantê-la nas comparações.`;
    notifyAdmin(sv, s, "oferta_tabela", text);
    warned += 1;
  }
  return warned;
}

/** Taxas de juros da semana no Banco Central. Sem rede não é erro: a semana anterior continua valendo. */
export function marketJob(sv: Services, s: Session): Promise<Record<string, unknown>> {
  return market.refreshMarket(sv, (text, key) => {
    if (runOnce(s, "mercado_aviso", key)) notifyAdmin(sv, s, "mercado", text);
  });
}

type DailyJob = (sv: Services, s: Session) => unknown;

export const DAILY: readonly [string, DailyJob][] = [
  ["obrigacoes", compliance.dailyCompliance],
  ["contratos", contractFlow.contractReminders],
  ["cadastros", signups.cleanup],
  ["aprovacao_tacita", tacitApprovals],
  ["faturamento", billing.monthlyBilling],
  ["pix", billing.backfillPix],
  ["cobranca", billing.invoiceFollowups],
  ["ofertas", offersCheck],
  ["guarda", retention.retention],
  ["lgpd", privacy.reminders],
  ["mercado", marketJob],
];

/**
 * Controle das tarefas de uma chamada: quantas tarefas pesadas ainda cabem (uma análise, uma rotina diária, um resumo)
 * e a proteção contra tarefa que derruba o robô. Sem argumentos (testes, simulador), não limita nada.
 */
export class StepBudget {
  steps = 0;
  /** sobrou trabalho para a próxima chamada */
  more = false;

  constructor(
    readonly max = Number.POSITIVE_INFINITY,
    /** chamado antes de cada tarefa com uma chave única; false = pular (a tarefa já foi interrompida vezes demais) */
    private readonly guard: ((ref: string) => Promise<boolean>) | null = null,
  ) {}

  /** false = acabou o limite desta chamada; o resto fica para a próxima. */
  take(): boolean {
    if (this.steps >= this.max) {
      this.more = true;
      return false;
    }
    this.steps += 1;
    return true;
  }

  allowed(ref: string): Promise<boolean> {
    return this.guard ? this.guard(ref) : Promise.resolve(true);
  }
}

const SKIPPED = Symbol("ja rodou");

/** Roda as rotinas do dia que ainda não rodaram; cada uma na própria transação. */
export async function runDaily(
  sv: Services,
  today: DateStr,
  jobs: readonly [string, DailyJob][] = DAILY,
  budget: StepBudget = new StepBudget(),
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of jobs) {
    const key = today;
    const done = await sv.db.session((s) => s.scalar("SELECT id FROM job_runs WHERE job = ? AND run_key = ?", name, key) !== null);
    if (done) continue;
    if (!budget.take()) break;
    if (!(await budget.allowed(`rotina:${name}:${key}`))) {
      await sv.db.session((s) => {
        runOnce(s, name, key);
        notifyAdmin(
          sv, s, "erro_rotina",
          `A rotina diária “${name}” foi interrompida várias vezes (tempo de processamento esgotado?) e ficou para o ` +
            "próximo dia útil. Veja os logs do Worker.",
          { urgent: true },
        );
      });
      out[name] = "interrompida";
      continue;
    }
    try {
      const result = await sv.db.session(async (s) => (runOnce(s, name, key) ? await fn(sv, s) : SKIPPED));
      if (result !== SKIPPED) out[name] = result;
    } catch (exc) {
      // uma rotina com erro não pode travar as outras
      console.error(`rotina diária ${name} falhou`, exc);
      const err = exc instanceof Error ? `${exc.name}: ${exc.message}` : String(exc);
      await sv.db.session((s) => {
        runOnce(s, name, key);
        notifyAdmin(sv, s, "erro_rotina", `A rotina diária “${name}” falhou: ${err}`.slice(0, 400), { urgent: true });
      });
      out[name] = "erro";
    }
  }
  return out;
}

/** Junta os avisos não urgentes numa mensagem só. Devolve quantos avisos foram enviados. */
export function sendDigest(sv: Services, s: Session, to: string[] | null = null): number {
  const targets = to && to.length ? to : sv.adminTargets();
  const notes = s.all(Notification, "sent_at IS NULL ORDER BY id");
  if (!targets.length || !notes.length) return 0;
  const lines = [`🗂️ *Resumo — ${fmtDatetime(sv.now())}* (${notes.length} aviso(s))`, ""];
  for (const n of notes.slice(0, DIGEST_MAX_ITEMS)) lines.push(`• ${n.text}`);
  if (notes.length > DIGEST_MAX_ITEMS) lines.push(`… e mais ${notes.length - DIGEST_MAX_ITEMS}.`);
  const todo = teamTodo(sv, s);
  if (todo.length) lines.push("", "*Pendências da equipe:*", ...todo);
  for (const target of targets) say(s, target, lines.join("\n"));
  const now = sv.now();
  for (const n of notes) n.sent_at = now;
  return notes.length;
}

/**
 * Uma rodada das rotinas. Com `budget` limitado (Durable Object), devolve `continua: true` quando sobrou trabalho
 * para a próxima chamada.
 */
export async function tick(sv: Services, budget: StepBudget = new StepBudget()): Promise<Record<string, unknown>> {
  const stats: Record<string, unknown> = {};
  const due = await sv.db.session((s) =>
    clientFlow.dueAnalyses(sv, s).map((c): [number, string] => [c.id, String((c.profile || {})[clientFlow.PENDING_KEY])]),
  );
  let analyses = 0;
  for (const [id, mark] of due) {
    if (!budget.take()) break;
    const allowed = await budget.allowed(`analise:${id}:${mark}`);
    const ran = await sv.db.session((s) => {
      const client = s.get(Client, id);
      if (client === null || String((client.profile || {})[clientFlow.PENDING_KEY]) !== mark) return false;
      if (!allowed) {
        clientFlow.abandonAnalysis(sv, s, client);
        return false;
      }
      clientFlow.analyzeAndReport(sv, s, client);
      return true;
    });
    if (ran) analyses += 1;
  }
  if (analyses) stats.analises = analyses;
  // contratos que esperavam os dados da Automine: saem assim que eles forem configurados
  if (!budget.more && !missingContractData(sv.settings.company).length) {
    const held = await sv.db.session((s) => contractFlow.heldContacts(s).map((c) => c.id));
    let released = 0;
    for (const id of held) {
      if (!budget.take()) break;
      const allowed = await budget.allowed(`contrato:${id}`);
      const done = await sv.db.session(async (s) => {
        if (allowed) return contractFlow.releaseHeld(sv, s, id);
        contractFlow.abandonHeld(sv, s, id);
        return false;
      });
      if (done) released += 1;
    }
    if (released) stats.contratos_liberados = released;
  }
  const local = sv.localNow();
  const today = dateOf(local.year, local.month, local.day);
  if (!budget.more && local.hour >= sv.settings.daily_jobs_hour && isBusinessDay(today)) {
    const daily = await runDaily(sv, today, DAILY, budget);
    if (Object.keys(daily).length) stats.diaria = daily;
  }
  // relatórios do mês: um por tarefa, depois das rotinas do dia (a fatura registra a economia realizada)
  if (!budget.more && local.hour >= sv.settings.daily_jobs_hour && isBusinessDay(today) && sv.state.get(REPORTS_DAY) !== today) {
    const ready = await sv.db.session((s) =>
      DAILY.every(([name]) => s.scalar("SELECT id FROM job_runs WHERE job = ? AND run_key = ?", name, today) !== null),
    );
    if (ready) {
      const due = await sv.db.session((s) => reports.dueReports(sv, s));
      let issued = 0;
      for (const [id, comp] of due) {
        if (!budget.take()) break;
        const allowed = await budget.allowed(`relatorio:${id}:${comp}`);
        const done = await sv.db.session(async (s) => {
          const client = s.get(Client, id);
          if (client === null) return false;
          if (!allowed) {
            reports.abandonReport(sv, s, client, comp);
            return false;
          }
          return (await reports.monthlyReport(sv, s, client, comp)) !== null;
        });
        if (done) issued += 1;
      }
      if (issued) stats.relatorios = issued;
      if (!budget.more) sv.state.set(REPORTS_DAY, today);
    }
  }
  for (const hour of sv.settings.digest_hours) {
    if (budget.more || local.hour < hour) continue;
    const key = `${today}T${pad2(hour)}`;
    const pending = await sv.db.session((s) => s.scalar("SELECT id FROM job_runs WHERE job = 'resumo' AND run_key = ?", key) === null);
    if (!pending || !budget.take()) continue;
    const sent = await sv.db.session((s) => (runOnce(s, "resumo", key) ? sendDigest(sv, s) : null));
    if (sent !== null) stats.resumo = sent;
  }
  if (budget.more) stats.continua = true;
  if (Object.keys(stats).length) console.log("rotinas:", JSON.stringify(stats));
  sv.onOutbox();
  return stats;
}
