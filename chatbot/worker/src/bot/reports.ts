/**
 * Relatório mensal de economia, em PDF e com um resumo no WhatsApp. Sai para cada cliente ativo junto com o ciclo de
 * faturamento da competência: no dia útil seguinte ao prazo dos documentos, depois da fatura, que é
 * quando as economias realizadas do mês ficam registradas.
 *
 * - custos acompanhados no mês e os custos ocultos (aluguel e antecipação da maquininha, juros de conta, multas...);
 * - comparação com o relatório anterior (o penúltimo): quanto a Automine economizou, aproximadamente, nas frentes com
 *   economia implementada entre os dois, descontada a variação de vendas e de consumo (analysis/report.ts);
 * - economias realizadas no mês (as da fatura), a acumulada e as identificadas ainda em aberto;
 * - comparação com o mercado: taxas do Banco Central (market.ts), tabelas públicas das maquininhas e preços pagos por
 *   outras empresas (anônimo).
 *
 * Cada relatório é uma tarefa pesada própria (monta o PDF): o alarme faz um por vez, depois das rotinas do
 * dia. A equipe gera ou refaz qualquer competência com /relatorio.
 */
import { compare, hiddenCosts, periodCosts, type Comparison, type MonthCosts, type Picture } from "../analysis/report";
import { renderReportPdf, type ReportItem, type ReportView } from "../contracts/report";
import { create, type Session } from "../db/orm";
import {
  Client, ClientStatus, Document, Opportunity, OpportunityStatus, Realization, Report, audit, nextCode, runOnce, type Json,
} from "../models";
import * as market from "../market";
import { competenceLabel, competenceOf, fmtDate, localDate, localToUtc, previousCompetence, type DateStr } from "../timeutil";
import { brl, pct, pyRound, sum, truthy } from "../util";
import { billingDue, captureStart } from "./billing";
import { clientContacts, notifyAdmin, oppStatusLabel, oppValueText, planText, say } from "./common";
import type { Services } from "./context";
import { queueDocument } from "./transport";

/** O que fica guardado em `Report.data`: o retrato do mês e tudo o que o relatório mostrou. */
export interface Snapshot extends Picture {
  hidden: [string, string, number][];
  comparison: Comparison | null;
  realized: ReportItem[];
  realized_total: number;
  accumulated: number;
  /** economias implementadas e a competência em que a captura começou */
  implemented: { op: string; front: string; since: string }[];
  /** abertas e encontradas depois do relatório anterior */
  found: ReportItem[];
  open: ReportItem[];
  market: string[];
}

/** Só o cliente ativo: o suspenso recebe o relatório pendente quando manda os documentos e volta a ativo. */
const STATUSES_WITH_REPORT: readonly string[] = [ClientStatus.ACTIVE];
/** Economias identificadas que ainda esperam alguém (cliente ou equipe): as implementadas ficam em "realizadas". */
export const PENDING_STATUSES: readonly string[] = [
  OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION, OpportunityStatus.VALIDATED, OpportunityStatus.APPROVED,
];
const ABANDONED = "relatorio";

function prevPeriod(period: string): string {
  return previousCompetence(`${period}-01`);
}

/** Um dia do mês seguinte à competência (para saber quando sai o relatório dela). */
function nextMonthDay(period: string): DateStr {
  const [y, m] = [Number(period.slice(0, 4)), Number(period.slice(5, 7))];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/** Taxa de antecipação contratada por maquininha (% a.m.): tabela enviada pelo cliente ou informada pela equipe. */
function contractedAnticipation(s: Session, client: Client): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of s.all(Document, "client_id = ? AND status = 'processado' AND kind = 'taxas_contratadas' ORDER BY id", client.id)) {
    const x = (d.extracted || {}) as Record<string, unknown>;
    if (truthy(x.antecipacao_am)) out[String(x.adquirente || "Maquininha")] = Number(x.antecipacao_am);
  }
  Object.assign(out, ((client.profile || {}).antecipacao_contratada || {}) as Record<string, number>);
  return out;
}

function hiddenValue(line: { hidden: [string, number][] }, prefix: string): number {
  return sum(line.hidden.filter(([d]) => d.startsWith(prefix)).map(([, v]) => v));
}

/** Comparação com o mercado: Banco Central, tabelas públicas das maquininhas e preços de outras empresas. */
export function marketLines(sv: Services, s: Session, client: Client, picture: MonthCosts): string[] {
  const out: string[] = [];
  const data = market.marketData(sv);
  if (data) {
    const week = `No Banco Central (semana de ${market.weekLabel(data)})`;
    const advance = market.stats(data.taxas.antecipacao);
    const rates = contractedAnticipation(s, client);
    for (const c of picture.costs) {
      const value = c.key.startsWith("pos:") ? hiddenValue(c, "antecipação") : 0;
      if (value < 1 || !advance) continue;
      const name = c.key.slice(4).replace(/ \(online\)$/, "");
      const rate = rates[c.key.slice(4)] ?? rates[name];
      const mkt =
        `a antecipação de recebíveis de cartão para empresas custou ${pct(advance.median)} ao mês na mediana de ` +
        `${advance.n} bancos, e até ${pct(advance.q1)} entre os 25% mais baratos`;
      out.push(
        rate
          ? `Antecipação na ${name}: ${pct(rate)} ao mês contratada, ${brl(value)} no mês. ${week}, ${mkt}. ` +
              `A sua taxa está ${market.standing(rate, advance)}.`
          : `Antecipação na ${name}: ${brl(value)} no mês. ${week}, ${mkt}. Para comparar a sua taxa, envie a ` +
              "tabela de taxas contratadas da maquininha.",
      );
    }
    const overdraft = market.stats(data.taxas.cheque_especial);
    const giro = market.stats(data.taxas.capital_giro);
    for (const c of picture.costs) {
      const interest = c.key.startsWith("banco:") ? hiddenValue(c, "juros") : 0;
      if (interest < 1 || !giro) continue;
      const bank = c.key.slice(6);
      const own = market.bankRate(data.taxas.cheque_especial, bank);
      const ownGiro = market.bankRate(data.taxas.capital_giro, bank);
      const parts = [`Juros no ${bank}: ${brl(interest)} no mês.`];
      if (own) {
        parts.push(
          `${week}, o cheque especial para empresas do ${bank} custou ${pct(own[2])} ao mês` +
            (overdraft ? ` (mediana dos bancos: ${pct(overdraft.median)}).` : "."),
        );
      } else if (overdraft) {
        parts.push(`${week}, o cheque especial para empresas custou ${pct(overdraft.median)} ao mês na mediana dos bancos.`);
      }
      parts.push(
        `Um capital de giro de até 365 dias saiu por ${pct(giro.median)} ao mês na mediana` +
          (ownGiro ? ` (${pct(ownGiro[2])} no ${bank})` : "") +
          ": trocar o saldo negativo por ele costuma reduzir bastante os juros.",
      );
      out.push(parts.join(" "));
    }
    if (out.length) out.push(`Fonte das taxas: ${market.BCB_SOURCE}.`);
  }
  const offers = s
    .all(Opportunity, "client_id = ? AND kind IN ('troca_maquininha', 'benchmark_compra') ORDER BY id", client.id)
    .filter((o) => PENDING_STATUSES.includes(o.status) && (o.best_monthly >= 1 || o.best_one_off >= 1));
  for (const o of offers) {
    const source = o.kind === "troca_maquininha" ? "Tabelas públicas das maquininhas" : "Preços pagos por outras empresas (anônimo)";
    out.push(`${source}: ${o.title}, ${oppValueText(o)} (${o.code}).`);
  }
  return out;
}

function item(o: Opportunity): ReportItem {
  return { op: o.code, title: o.title, monthly: pyRound(o.best_monthly, 2), one_off: pyRound(o.best_one_off, 2), status: oppStatusLabel(o) };
}

/** O relatório anterior ao da competência (o "penúltimo"). */
function previousReport(s: Session, client: Client, period: string): Report | null {
  return s.first(Report, "client_id = ? AND period < ? ORDER BY period DESC", client.id, period);
}

/**
 * Retrato da competência e comparação com a anterior: a do relatório anterior ou, no primeiro relatório, o mês de
 * antes. O mês anterior é recalculado com os documentos de agora (um extrato que chegou atrasado entra), e o que só o
 * relatório guardado tinha (documento já eliminado) continua valendo.
 */
export function buildSnapshot(sv: Services, s: Session, client: Client, period: string): Snapshot {
  const prev = previousReport(s, client, period);
  const before = prev ? prev.period : prevPeriod(period);
  const computed = periodCosts(s, client, [period, before]);
  const cur = computed[period]!;
  const stored = prev ? (prev.data as unknown as Partial<Snapshot>) : {};
  const fresh = computed[before]!;
  const keys = new Set(fresh.costs.map((c) => c.key));
  const old: Picture = {
    period: before,
    costs: [...fresh.costs, ...(stored.costs || []).filter((c) => !keys.has(c.key))],
    products: { ...(stored.products || {}), ...fresh.products },
  };

  const implemented = s
    .all(Opportunity, "client_id = ? AND status = ? ORDER BY id", client.id, OpportunityStatus.IMPLEMENTED)
    .map((o) => ({ op: o.code, front: o.front, since: captureStart(o) || "" }));
  const automineFronts = new Set(implemented.filter((i) => i.since > before && i.since <= period).map((i) => i.front));
  const comparison = old.costs.length || Object.keys(old.products).length ? compare(old, { period, ...cur }, automineFronts) : null;

  const realized: ReportItem[] = s
    .all(Realization, "client_id = ? AND period = ? ORDER BY id", client.id, period)
    .map((r) => {
      const o = s.get(Opportunity, r.opportunity_id);
      return { op: o ? o.code : "-", title: o ? o.title : "-", monthly: pyRound(r.amount, 2), method: r.method };
    });
  const accumulated = Number(s.scalar("SELECT COALESCE(SUM(amount), 0.0) FROM realizations WHERE client_id = ? AND period <= ?", client.id, period) ?? 0);

  const since = prev ? prev.created_at : localToUtc(`${period}-01`);
  const openOpps = s
    .all(Opportunity, "client_id = ? ORDER BY id", client.id)
    .filter((o) => PENDING_STATUSES.includes(o.status) && (o.best_monthly >= 1 || o.best_one_off >= 1));
  return {
    period,
    costs: cur.costs,
    products: cur.products,
    hidden: hiddenCosts(cur.costs),
    comparison: comparison && comparison.changes.length ? comparison : null,
    realized,
    realized_total: pyRound(sum(realized.map((r) => r.monthly)), 2),
    accumulated: pyRound(accumulated, 2),
    implemented,
    found: openOpps.filter((o) => o.created_at >= since).map(item),
    open: openOpps.map(item),
    market: marketLines(sv, s, client, cur),
  };
}

function isEmpty(snap: Snapshot): boolean {
  return !snap.costs.length && !snap.realized.length && !snap.open.length && !snap.comparison;
}

export function viewOf(report: Report, client: Client): ReportView {
  const d = report.data as unknown as Snapshot;
  return {
    code: report.code, period: report.period, created_at: report.created_at,
    client: { razao_social: client.razao_social, cnpj: client.cnpj },
    costs: d.costs || [], hidden: d.hidden || [], comparison: d.comparison ?? null, realized: d.realized || [],
    realized_total: d.realized_total || 0, accumulated: d.accumulated || 0, found: d.found || [], open: d.open || [],
    market: d.market || [], plan: planText(client),
  };
}

/** Variação de custo em palavras (positiva = gastou menos). */
function costChange(v: number, word: "custo" | "custos"): string {
  if (Math.abs(v) < 0.01) return word === "custo" ? "igual" : "iguais";
  const [less, more] = word === "custo" ? ["menor", "maior"] : ["menores", "maiores"];
  return v > 0 ? `${brl(v)} ${less}` : `${brl(-v)} ${more}`;
}

/** Resumo do relatório no WhatsApp (o PDF vai junto). */
export function reportText(r: ReportView): string {
  const lines = [`📊 *Relatório de economia ${r.code}* — ${competenceLabel(r.period)}`, ""];
  lines.push(`Economia realizada no mês: *${brl(r.realized_total)}*` + (r.accumulated > r.realized_total + 0.005 ? ` (acumulada: ${brl(r.accumulated)})` : ""));
  const cmp = r.comparison;
  if (cmp) {
    const ours = cmp.changes.filter((c) => c.automine);
    if (ours.length && cmp.automine >= 0.01) {
      lines.push(
        `Comparando com ${competenceLabel(cmp.from)}: a Automine economizou cerca de *${brl(cmp.automine)}* no mês, já ` +
          "descontada a variação de vendas e de consumo.",
      );
    } else if (ours.length) {
      lines.push(
        `Comparando com ${competenceLabel(cmp.from)}: nas frentes em que a Automine atuou, o custo comparável ficou ` +
          `${costChange(cmp.automine, "custo")}. A equipe vai conferir o motivo.`,
      );
    } else {
      lines.push(
        `Comparando com ${competenceLabel(cmp.from)}: sem economia nova implementada entre os dois meses, os custos ` +
          `acompanhados ficaram ${costChange(cmp.others, "custos")} pelo mesmo volume.`,
      );
    }
  }
  const hidden = sum(r.hidden.map(([, , v]) => v));
  if (hidden >= 1) {
    const what = [...new Set(r.hidden.map(([, d]) => d))].slice(0, 3).join(", ");
    lines.push(`Custos ocultos no mês: ${brl(hidden)} (${what}).`);
  }
  if (r.found.length) {
    const monthly = sum(r.found.map((o) => o.monthly));
    lines.push(
      `Economias novas identificadas: ${r.found.length}` + (monthly >= 1 ? ` (${brl(monthly)}/mês)` : "") +
        ". Responda *2* para ver e aprovar.",
    );
  }
  if (r.market.length) lines.push("Comparação com o mercado: no PDF, com as taxas do Banco Central e as tabelas públicas.");
  lines.push("", "O PDF traz cada custo, a conta da comparação e as fontes. A cobrança segue o demonstrativo da fatura.");
  return lines.join("\n");
}

export interface IssueOptions {
  /** manda ao cliente (PDF e resumo) e marca como enviado */
  send: boolean;
  actor: string;
  /** manda também para estes números (a prévia da equipe) */
  preview?: string[];
}

/** Gera (ou refaz, com o mesmo código) o relatório da competência. */
export async function issueReport(sv: Services, s: Session, client: Client, period: string, opts: IssueOptions): Promise<Report> {
  const snap = buildSnapshot(sv, s, client, period);
  const now = sv.now();
  let report = s.first(Report, "client_id = ? AND period = ?", client.id, period);
  const data = snap as unknown as Record<string, Json>;
  if (report === null) {
    const year = sv.today().slice(0, 4);
    report = s.add(create(Report, { code: nextCode(s, `relatorio-${year}`, `REL-${year}-`), client_id: client.id, period, data, created_at: now }));
  } else {
    report.data = data;
    report.created_at = now;
  }
  s.flush();
  const view = viewOf(report, client);
  const pdf = await renderReportPdf(view, sv.settings.company);
  const [path] = await sv.storage.put(pdf, "reports", ".pdf");
  report.pdf_path = path;
  const filename = `Relatorio-${report.code}.pdf`;
  const text = reportText(view);
  const targets = [...(opts.send ? clientContacts(s, client).map((c) => c.wa_id) : []), ...(opts.preview || [])];
  for (const to of targets) {
    queueDocument(s, to, path, filename, "application/pdf", `Relatório ${report.code}`);
    say(s, to, text);
  }
  if (opts.send) report.sent_at = now;
  audit(s, opts.actor, "relatorio_emitido", client.id, "report", report.code, {
    periodo: period, economia: view.realized_total, automine: snap.comparison ? snap.comparison.automine : null, enviado: opts.send,
  });
  return report;
}

// --------------------------------------------------------------------------- ciclo mensal

/** Clientes com relatório da competência a emitir hoje: [id, competência]. */
export function dueReports(sv: Services, s: Session): [number, string][] {
  const today = sv.today();
  const out: [number, string][] = [];
  for (const client of s.all(Client, `status IN (${STATUSES_WITH_REPORT.map(() => "?").join(", ")}) ORDER BY id`, ...STATUSES_WITH_REPORT)) {
    const [comp, when] = billingDue(sv, client, today);
    if (today < when) continue;
    // o primeiro é o da competência em que o contrato começou (o diagnóstico de antes já foi mostrado na hora)
    if (client.activated_at && comp < competenceOf(localDate(client.activated_at))) continue;
    if (s.scalar("SELECT id FROM reports WHERE client_id = ? AND period = ?", client.id, comp) !== null) continue;
    if (s.scalar("SELECT id FROM job_runs WHERE job = ? AND run_key = ?", ABANDONED, `${client.id}:${comp}`) !== null) continue;
    out.push([client.id, comp]);
  }
  return out;
}

/** Relatório do ciclo mensal; null quando não há o que mostrar (nada se repete: a competência fica marcada). */
export async function monthlyReport(sv: Services, s: Session, client: Client, period: string): Promise<Report | null> {
  const snap = buildSnapshot(sv, s, client, period);
  if (isEmpty(snap)) {
    runOnce(s, ABANDONED, `${client.id}:${period}`);
    return null;
  }
  const report = await issueReport(sv, s, client, period, { send: true, actor: "sistema" });
  const cmp = (report.data as unknown as Snapshot).comparison;
  notifyAdmin(
    sv, s, "relatorio",
    `Relatório ${report.code} (${competenceLabel(period)}) enviado: economia realizada ${brl((report.data as unknown as Snapshot).realized_total)}` +
      (cmp
        ? `; comparado com ${competenceLabel(cmp.from)}, economia aproximada da Automine ${brl(cmp.automine)} e das demais ` +
          `frentes ${brl(cmp.others)}`
        : "") +
      ".",
    { client, urgent: Boolean(cmp && cmp.changes.some((c) => c.automine) && cmp.automine <= -0.01) },
  );
  return report;
}

/** Relatório que derrubou o robô várias vezes: fica para a equipe. */
export function abandonReport(sv: Services, s: Session, client: Client, period: string): void {
  runOnce(s, ABANDONED, `${client.id}:${period}`);
  notifyAdmin(
    sv, s, "erro_relatorio",
    `O relatório de ${competenceLabel(period)} foi interrompido várias vezes e não saiu. Tente /relatorio ` +
      `${client.cnpj} ${period} enviar e veja os logs do Worker.`,
    { client, urgent: true },
  );
}

/** Último relatório enviado ao cliente (menu 8), ou quando sai o primeiro. */
export function latestForClient(sv: Services, s: Session, client: Client, waId: string): void {
  const report = s.first(Report, "client_id = ? AND sent_at IS NOT NULL ORDER BY period DESC", client.id);
  if (report !== null && report.pdf_path) {
    queueDocument(s, waId, report.pdf_path, `Relatorio-${report.code}.pdf`, "application/pdf", `Relatório ${report.code}`);
    say(s, waId, reportText(viewOf(report, client)));
    return;
  }
  const today = sv.today();
  let [comp, when] = billingDue(sv, client, today);
  const start = client.activated_at ? competenceOf(localDate(client.activated_at)) : comp;
  if (comp < start) [comp, when] = billingDue(sv, client, nextMonthDay(start));
  const first: DateStr = today < when ? when : today;
  say(
    s, waId,
    `O seu primeiro relatório de economia (${competenceLabel(comp)}) sai em ${fmtDate(first)}, junto com o ` +
      "demonstrativo do mês: custos, custos ocultos, economias e a comparação com o mercado. Enquanto isso, responda " +
      "*2* para ver as economias encontradas até agora.",
  );
}
