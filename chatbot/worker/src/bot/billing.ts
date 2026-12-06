/** Economia realizada, demonstrativo mensal, fatura com PIX e acompanhamento de pagamento (cláusulas 7 e 8). */
import { commissionOn } from "../analysis/commission";
import { buildMonths } from "../analysis/engine";
import { MEASURABLE, measure, type Measured } from "../analysis/measurement";
import { addBusinessDays, competenceDueDate } from "../calendar";
import { renderInvoicePdf, type InvoiceItem } from "../contracts/invoice";
import { create, type Session } from "../db/orm";
import { Client, ClientStatus, Invoice, Opportunity, OpportunityStatus, Realization, audit, nextCode, runOnce } from "../models";
import { brCode } from "../pix";
import { addDays, competenceLabel, competenceOf, daysBetween, fmtDate, isoTs, localDate, previousCompetence, type DateStr } from "../timeutil";
import { brl, fmtFixed, pyRound } from "../util";
import { clientContacts, notifyAdmin, planText, say, tellClient } from "./common";
import type { Services } from "./context";
import { queueDocument } from "./transport";

export const OPEN: readonly string[] = ["emitida", "enviada", "contestada", "vencida"];

function monthsFrom(start: string, comp: string): number {
  return (Number(comp.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(comp.slice(5, 7)) - Number(start.slice(5, 7));
}

export function captureStart(opp: Opportunity): string | null {
  const ev = opp.evidence || {};
  if (ev.captura_inicio) return ev.captura_inicio;
  return opp.implemented_at ? competenceOf(localDate(opp.implemented_at)) : null;
}

/** Última competência do período de captura da economia (cláusula 7.2). */
export function captureEnd(sv: Services, opp: Opportunity): string | null {
  const start = captureStart(opp);
  if (!start) return null;
  const idx = Number(start.slice(0, 4)) * 12 + Number(start.slice(5, 7)) - 1 + sv.settings.capture_months - 1;
  return `${String(Math.floor(idx / 12)).padStart(4, "0")}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

/** Economias implementadas com mês ainda a faturar: a fatura de cada mês sai no mês seguinte (cláusula 11.3-a). */
export function captureTail(sv: Services, s: Session, client: Client): Opportunity[] {
  const lastBillable = previousCompetence(sv.today());
  return s
    .all(Opportunity, "client_id = ? AND status = ? ORDER BY id", client.id, OpportunityStatus.IMPLEMENTED)
    .filter((o) => (captureEnd(sv, o) || "") >= lastBillable);
}

/**
 * Depois do encerramento, ainda há o que cobrar ou conciliar: captura em curso, realização sem fatura ou fatura em
 * aberto. Enquanto isso o robô fatura todo mês e atende o cliente nas faturas e na medição.
 */
export function collecting(sv: Services, s: Session, client: Client): boolean {
  const unbilled = s.scalar("SELECT id FROM realizations WHERE client_id = ? AND invoice_id IS NULL LIMIT 1", client.id);
  return unbilled !== null || openInvoices(s, client).length > 0 || captureTail(sv, s, client).length > 0;
}

/** Cláusula 7.4: implementada a economia, presume-se mantida a economia mensal validada no período de captura. */
export function registerPresumed(sv: Services, s: Session, client: Client, comp: string): Realization[] {
  const out: Realization[] = [];
  for (const opp of s.all(Opportunity, "client_id = ? AND status = ? ORDER BY id", client.id, OpportunityStatus.IMPLEMENTED)) {
    const start = captureStart(opp);
    if (!start || opp.best_monthly < 1) continue;
    const idx = monthsFrom(start, comp);
    if (idx < 0 || idx >= sv.settings.capture_months) continue;
    if (s.first(Realization, "opportunity_id = ? AND period = ?", opp.id, comp) !== null) continue;
    const r = s.add(
      create(Realization, {
        opportunity_id: opp.id, client_id: client.id, period: comp, amount: pyRound(opp.best_monthly, 2), method: "presumida",
        note: `mês ${idx + 1} de ${sv.settings.capture_months} (cl. 7.4)`,
      }),
    );
    out.push(r);
  }
  s.flush();
  return out;
}

const NOTE_LIMIT = 600; // a memória de cálculo da medição vai para o demonstrativo (cl. 8.1: linha de base e método)
const LOW_SHARE = 0.5; // medido abaixo da metade do esperado: a equipe confere antes de o cliente ser avisado
const PURCHASE_KINDS = ["preco_compra", "benchmark_compra"];

/**
 * Cláusulas 7.3 e 7.4: com o documento do mês, a economia deixa de ser presumida e passa a ser medida.
 *
 * Mede só meses já fechados, dentro do período de captura. Não mexe no que a equipe lançou (/realizado) nem no que já
 * foi faturado — se a medição de um mês faturado diverge, a equipe é avisada para conciliar.
 */
export function registerMeasured(sv: Services, s: Session, client: Client): [Opportunity, Realization][] {
  const opps = s
    .all(Opportunity, "client_id = ? AND status = ? ORDER BY id", client.id, OpportunityStatus.IMPLEMENTED)
    .filter((o) => MEASURABLE.includes(o.kind));
  if (!opps.length) return [];
  const months = buildMonths(s, client);
  const today = sv.today();
  const current = competenceOf(today);
  const changed: [Opportunity, Realization, Measured][] = [];
  for (const opp of opps) {
    const start = captureStart(opp);
    for (const comp of Object.keys(months).sort()) {
      if (!start || comp >= current) continue;
      const idx = monthsFrom(start, comp);
      if (!(idx >= 0 && idx < sv.settings.capture_months)) continue;
      if (PURCHASE_KINDS.includes(opp.kind) && today <= competenceDueDate(comp, sv.settings.monthly_due_business_day, client.uf || "SP")) {
        continue; // notas de compra chegam aos poucos: mede depois do prazo de envio do mês
      }
      const m = measure(opp.kind, opp.baseline || {}, opp.evidence || {}, months[comp]!);
      if (m === null) continue;
      let r = s.first(Realization, "opportunity_id = ? AND period = ?", opp.id, comp);
      if (r !== null && r.invoice_id !== null) {
        if (
          Math.abs(r.amount - m.amount) > Math.max(10.0, 0.1 * r.amount) &&
          runOnce(s, "medicao_faturada", `${opp.id}:${comp}:${fmtFixed(m.amount, 2)}`)
        ) {
          notifyAdmin(
            sv, s, "medicao_divergente",
            `${opp.code} ${competenceLabel(comp)}: os documentos medem ${brl(m.amount)}, mas a fatura já cobrou ${brl(r.amount)} ` +
              `(${r.method}). Concilie com o cliente: /ops ${opp.code}`,
            { client },
          );
        }
        continue;
      }
      if (r !== null && r.created_by !== "sistema") continue; // o lançamento da equipe prevalece
      if (r !== null && r.method === "medida" && Math.abs(r.amount - m.amount) < 0.01) continue;
      if (r === null) {
        r = s.add(create(Realization, { opportunity_id: opp.id, client_id: client.id, period: comp, created_by: "sistema", amount: 0 }));
      }
      r.amount = m.amount;
      r.method = "medida";
      r.note = m.summary.slice(0, NOTE_LIMIT);
      audit(s, "sistema", "economia_medida", client.id, "opportunity", opp.code, { competencia: comp, valor: m.amount });
      changed.push([opp, r, m]);
    }
  }
  s.flush();
  if (changed.length) announceMeasured(sv, s, client, changed);
  return changed.map(([o, r]) => [o, r]);
}

function announceMeasured(sv: Services, s: Session, client: Client, changed: [Opportunity, Realization, Measured][]): void {
  const low = changed.filter(([o, r]) => o.best_monthly >= 1 && r.amount < LOW_SHARE * o.best_monthly);
  notifyAdmin(
    sv, s, "economia_medida",
    "📏 Economia medida com os documentos do mês:\n" +
      changed
        .map(([o, r, m]) => `• ${o.code} ${competenceLabel(r.period)}: ${brl(r.amount)} (esperado ${brl(o.best_monthly)}/mês) — ${m.source}`)
        .join("\n") +
      (low.length
        ? "\n⚠️ Abaixo da metade do esperado: confira se as taxas ou os preços voltaram a subir antes de falar com o cliente."
        : ""),
    { client, urgent: low.length > 0 },
  );
  const shown = changed.filter((c) => !low.includes(c));
  if (shown.length) {
    tellClient(
      s, client,
      "📏 *Economia medida nos seus documentos*\n" +
        shown.map(([o, r, m]) => `• ${competenceLabel(r.period)} — ${o.title} (${o.code}): *${brl(r.amount)}* (${m.source})`).join("\n") +
        "\n\nO valor medido substitui a estimativa no demonstrativo do mês. Para ver a conta: *DETALHES* e o código.",
    );
  }
}

function accumulatedBefore(s: Session, oppId: number, period: string, excludeId: number): number {
  return Number(
    s.scalar("SELECT COALESCE(SUM(amount), 0.0) FROM realizations WHERE opportunity_id = ? AND period < ? AND id != ?", oppId, period, excludeId) ?? 0,
  );
}

export async function invoicePdf(sv: Services, client: Client, inv: Invoice): Promise<Uint8Array> {
  const items = ((inv.details || {}).itens || []) as InvoiceItem[];
  return renderInvoicePdf(
    {
      code: inv.code, period: inv.period, amount: inv.amount, savings_period: inv.savings_period, due_date: inv.due_date,
      contest_deadline: inv.contest_deadline, pix_payload: inv.pix_payload, created_at: inv.created_at, items,
    },
    { razao_social: client.razao_social, cnpj: client.cnpj, endereco: client.endereco },
    sv.settings.company,
    planText(client),
  );
}

/**
 * Fatura das economias realizadas até a competência `comp` ainda não cobradas.
 * Uma fatura cancelada da mesma competência é reemitida no mesmo registro (novo código; histórico em `details`).
 */
export async function generateInvoice(sv: Services, s: Session, client: Client, comp: string, actor = "sistema"): Promise<Invoice | null> {
  const previous = s.first(Invoice, "client_id = ? AND period = ?", client.id, comp);
  if (previous !== null && previous.status !== "cancelada") return null;
  registerMeasured(sv, s, client); // medido primeiro: a presunção só cobre o mês sem documento
  registerPresumed(sv, s, client, comp);
  const rows = s.all(Realization, "client_id = ? AND invoice_id IS NULL AND period <= ? ORDER BY period, id", client.id, comp);
  if (!rows.length) return null;
  const mode = client.commission_mode || "plano";
  const plan = client.plan;
  const items: (InvoiceItem & { realizacao_id: number })[] = [];
  let saving = 0;
  let feeTotal = 0;
  for (const r of rows) {
    const opp = s.get(Opportunity, r.opportunity_id);
    const before = mode === "progressiva" ? accumulatedBefore(s, r.opportunity_id, r.period, r.id) : 0;
    const fee = commissionOn(r.amount, mode, plan, before);
    items.push({
      op: opp ? opp.code : "-", titulo: opp ? opp.title : "-", competencia: r.period, metodo: r.method, nota: r.note || "",
      economia: pyRound(r.amount, 2), comissao: fee, realizacao_id: r.id,
    });
    saving += r.amount;
    feeTotal += fee;
  }
  feeTotal = pyRound(feeTotal, 2);
  if (feeTotal < 0.01) return null;
  const today = sv.today();
  const uf = client.uf || "SP";
  const year = today.slice(0, 4);
  const details: Record<string, unknown> = { itens: items, emitida_em: today };
  const fields = {
    code: nextCode(s, `fatura-${year}`, `FAT-${year}-`), savings_period: pyRound(saving, 2), amount: feeTotal, status: "emitida",
    due_date: addDays(today, sv.settings.invoice_due_days), contest_deadline: addBusinessDays(today, 5, uf), pix_payload: null,
    sent_at: null, paid_at: null, details,
  };
  let inv: Invoice;
  if (previous !== null) {
    details.canceladas = [...((previous.details || {}).canceladas || [])];
    inv = previous;
    Object.assign(inv, fields);
  } else {
    inv = s.add(create(Invoice, { client_id: client.id, period: comp, created_at: sv.now(), ...fields }));
  }
  s.flush();
  for (const r of rows) r.invoice_id = inv.id;
  const co = sv.settings.company;
  if (co.pix_chave) {
    try {
      inv.pix_payload = brCode(co.pix_chave, co.razao_social, co.pix_cidade, feeTotal, inv.code.replace(/-/g, ""));
    } catch (exc) {
      console.error("PIX não gerado:", exc);
    }
  }
  const pdf = await invoicePdf(sv, client, inv);
  const [path] = await sv.storage.put(pdf, "invoices", ".pdf");
  inv.details = { ...inv.details, pdf_path: path };
  sendInvoice(sv, s, client, inv);
  audit(s, actor, "fatura_emitida", client.id, "invoice", inv.id, { valor: feeTotal, periodo: comp });
  notifyAdmin(
    sv, s, "fatura",
    `Fatura ${inv.code} (${competenceLabel(comp)}): economia ${brl(saving)} · comissão ${brl(feeTotal)} · vence ${fmtDate(inv.due_date)}.` +
      (inv.pix_payload
        ? ""
        : "\n⚠️ Saiu sem PIX: grave a chave com `npx wrangler secret put COMPANY_PIX_CHAVE` e o código vai sozinho ao cliente " +
          "na rotina do dia seguinte."),
    { client, urgent: !inv.pix_payload },
  );
  return inv;
}

export function sendInvoice(sv: Services, s: Session, client: Client, inv: Invoice): void {
  const lines = [
    `🧾 *Demonstrativo e fatura ${inv.code}* — ${competenceLabel(inv.period)}`,
    `Economia realizada: *${brl(inv.savings_period)}*`,
    `Comissão (${planText(client)}): *${brl(inv.amount)}*`,
    `Vencimento: ${fmtDate(inv.due_date)}`,
    "",
    `Você pode contestar qualquer item até ${fmtDate(inv.contest_deadline)} respondendo *CONTESTO* e o motivo. ` +
      "Depois disso o demonstrativo é considerado aceito (cláusula 8.2).",
  ];
  if (client.status === ClientStatus.TERMINATED) {
    lines.push(
      "",
      "Contrato encerrado: esta fatura cobra as economias já implementadas, até o fim de cada período de captura " +
        "(cláusula 11.3). Para que a economia seja medida, e não presumida (cláusula 7.4), mande por aqui o extrato de " +
        `cada mês até o ${sv.settings.monthly_due_business_day}º dia útil do mês seguinte.`,
    );
  }
  if (!inv.pix_payload) lines.push("", "O código PIX para o pagamento chega em seguida, por aqui.");
  const path: string | undefined = (inv.details || {}).pdf_path;
  for (const c of clientContacts(s, client)) {
    if (path) queueDocument(s, c.wa_id, path, `Fatura-${inv.code}.pdf`, "application/pdf", `Fatura ${inv.code}`);
    say(s, c.wa_id, lines.join("\n"));
    if (inv.pix_payload) {
      say(s, c.wa_id, "PIX copia e cola 👇");
      say(s, c.wa_id, inv.pix_payload);
    }
  }
  inv.status = "enviada";
  inv.sent_at = sv.now();
}

export function billingDue(sv: Services, client: Client, today: DateStr): [string, DateStr] {
  const comp = previousCompetence(today);
  const due = competenceDueDate(comp, sv.settings.monthly_due_business_day, client.uf || "SP");
  return [comp, addBusinessDays(due, 1, client.uf || "SP")];
}

export async function monthlyBilling(sv: Services, s: Session): Promise<number> {
  const today = sv.today();
  let count = 0;
  const clients = s.all(Client, "status IN (?, ?, ?) ORDER BY id", ClientStatus.ACTIVE, ClientStatus.LOCKED, ClientStatus.TERMINATED);
  for (const client of clients) {
    if (client.status === ClientStatus.TERMINATED && !collecting(sv, s, client)) continue; // cl. 11.3: só enquanto houver o que cobrar
    const [comp, when] = billingDue(sv, client, today);
    if (today >= when && (await generateInvoice(sv, s, client, comp)) !== null) count += 1;
  }
  return count;
}

export function invoiceFollowups(sv: Services, s: Session): number {
  const today = sv.today();
  let n = 0;
  for (const inv of s.all(Invoice, "status IN ('enviada', 'vencida') ORDER BY id")) {
    if (!inv.due_date || today <= inv.due_date) continue;
    const client = s.get(Client, inv.client_id);
    const days = daysBetween(inv.due_date, today);
    const details = { ...(inv.details || {}) };
    const sent: number[] = [...(details.lembretes_atraso || [])];
    const step = [1, 7, 15].find((d) => days >= d && !sent.includes(d)) ?? null;
    if (inv.status === "enviada") inv.status = "vencida";
    if (step === null || client === null) continue;
    sent.push(step);
    details.lembretes_atraso = sent;
    inv.details = details;
    let msg =
      `Oi! A fatura ${inv.code} (${brl(inv.amount)}) venceu em ${fmtDate(inv.due_date)}. Se já pagou, desconsidere 🙂 ` +
      "Para receber o PIX de novo, responda *PIX*.";
    if (step === 15 && client.status === ClientStatus.TERMINATED) {
      msg +=
        "\nAtrasos acima de 15 dias permitem o protesto da duplicata e, com aviso prévio, o registro em cadastros de " +
        "proteção ao crédito (cláusulas 8.4 e 8.5).";
      notifyAdmin(
        sv, s, "fatura_atrasada",
        `Fatura ${inv.code} com ${days} dias de atraso (${brl(inv.amount)}), contrato encerrado. Avalie o protesto da ` +
          "duplicata (cláusula 8.4) ou a negativação com aviso (cláusula 8.5).",
        { client, urgent: true },
      );
    } else if (step === 15) {
      msg += "\nAtrasos acima de 15 dias permitem suspender os serviços (cláusula 8.5).";
      notifyAdmin(sv, s, "fatura_atrasada", `Fatura ${inv.code} com ${days} dias de atraso (${brl(inv.amount)}). Avalie /bloquear.`, {
        client,
        urgent: true,
      });
    }
    tellClient(s, client, msg);
    n += 1;
  }
  return n;
}

export function openInvoices(s: Session, client: Client): Invoice[] {
  return s.all(Invoice, "client_id = ? AND status IN (?, ?, ?, ?) ORDER BY id", client.id, ...OPEN);
}

const STATUS_TEXT: Record<string, string> = {
  emitida: "emitida", enviada: "em aberto", contestada: "em conciliação", paga: "paga ✅", vencida: "vencida ⚠️", cancelada: "cancelada",
};

export function invoicesText(s: Session, client: Client): string {
  const rows = s.all(Invoice, "client_id = ? ORDER BY id DESC LIMIT 6", client.id);
  if (!rows.length) {
    return "Ainda não há faturas. A primeira chega depois que alguma economia for implementada e realizada — sem economia, sem cobrança. 🙂";
  }
  const lines = ["*Suas faturas:*"];
  for (const inv of rows) {
    lines.push(
      `• ${inv.code} · ${competenceLabel(inv.period)} · ${brl(inv.amount)} · ${STATUS_TEXT[inv.status] ?? inv.status}` +
        (inv.status === "enviada" || inv.status === "vencida" ? ` · vence ${fmtDate(inv.due_date)}` : ""),
    );
  }
  if (rows.some((i) => i.status === "enviada" || i.status === "vencida")) {
    lines.push("\nResponda *PIX* para receber o código de pagamento ou *CONTESTO* e o motivo para contestar.");
  }
  return lines.join("\n");
}

export function resendPix(sv: Services, s: Session, client: Client, waId: string): boolean {
  const pending = openInvoices(s, client).filter((i) => i.status === "enviada" || i.status === "vencida");
  if (!pending.length) return false;
  for (const inv of pending) {
    if (inv.pix_payload) {
      say(s, waId, `Fatura ${inv.code} · ${brl(inv.amount)} · vence ${fmtDate(inv.due_date)}\nPIX copia e cola 👇`);
      say(s, waId, inv.pix_payload);
      continue;
    }
    say(
      s, waId,
      `Fatura ${inv.code} · ${brl(inv.amount)} · vence ${fmtDate(inv.due_date)}\nO código PIX desta fatura ainda não está ` +
        "disponível. A equipe já foi avisada e te manda os dados de pagamento por aqui. 🙏",
    );
    notifyAdmin(
      sv, s, "pix_ausente",
      `${client.display_name} pediu o PIX da fatura ${inv.code}, que saiu sem código: a COMPANY_PIX_CHAVE não está configurada. ` +
        `Grave a chave (o código vai sozinho na rotina do dia) ou mande os dados de pagamento com /msg ${client.cnpj} <texto>.`,
      { client, urgent: true },
    );
  }
  return true;
}

/**
 * Rotina diária: faturas em aberto que saíram sem PIX (chave ainda não configurada) ganham o código assim que a
 * COMPANY_PIX_CHAVE existir, e o cliente recebe o copia e cola. Devolve quantas.
 */
export function backfillPix(sv: Services, s: Session): number {
  const co = sv.settings.company;
  if (!co.pix_chave) return 0;
  let n = 0;
  for (const inv of s.all(Invoice, "status IN ('enviada', 'vencida') AND pix_payload IS NULL ORDER BY id")) {
    try {
      inv.pix_payload = brCode(co.pix_chave, co.razao_social, co.pix_cidade, inv.amount, inv.code.replace(/-/g, ""));
    } catch (exc) {
      console.error("PIX não gerado:", exc);
      continue;
    }
    const client = s.get(Client, inv.client_id);
    if (client !== null) {
      for (const c of clientContacts(s, client)) {
        say(s, c.wa_id, `Fatura ${inv.code} · ${brl(inv.amount)} · vence ${fmtDate(inv.due_date)}\nPIX copia e cola 👇`);
        say(s, c.wa_id, inv.pix_payload);
      }
    }
    audit(s, "sistema", "pix_gerado", inv.client_id, "invoice", inv.id, { codigo: inv.code });
    n += 1;
  }
  return n;
}

export function contest(sv: Services, s: Session, client: Client, reason: string): string {
  const today = sv.today();
  const candidates = openInvoices(s, client).filter((i) => i.status === "enviada" || i.status === "vencida");
  if (!candidates.length) return "Não há fatura em aberto para contestar.";
  const inv = candidates[candidates.length - 1]!;
  if (inv.contest_deadline && today > inv.contest_deadline) {
    return (
      `O prazo para contestar a fatura ${inv.code} terminou em ${fmtDate(inv.contest_deadline)}. Se algo estiver errado, ` +
      "responda *especialista* que a equipe analisa com você."
    );
  }
  if (reason.trim().length < 5) return "Me conte o motivo da contestação (ex.: *CONTESTO a economia da OP-000012 não ocorreu em novembro*).";
  inv.status = "contestada";
  inv.details = { ...(inv.details || {}), contestacao: { texto: reason.slice(0, 1000), em: isoTs(sv.now()) } };
  audit(s, "cliente", "fatura_contestada", client.id, "invoice", inv.id, { motivo: reason.slice(0, 300) });
  notifyAdmin(
    sv, s, "fatura_contestada",
    `Fatura ${inv.code} contestada: “${reason.slice(0, 500)}”. A parte incontroversa continua devida (cl. 8.3).`,
    { client, urgent: true },
  );
  return (
    `Recebido. A fatura ${inv.code} entrou em conciliação e a equipe responde em até 10 dias úteis. ` +
    "Envie por aqui os documentos que comprovem a contestação. 📎"
  );
}

/** Cancela a fatura e devolve as economias dela para a próxima cobrança (ajuste e reemissão). Devolve quantas. */
export function cancelInvoice(sv: Services, s: Session, inv: Invoice, reason: string, actor: string): number {
  const released = s.all(Realization, "invoice_id = ? ORDER BY id", inv.id);
  for (const r of released) r.invoice_id = null;
  const details = { ...(inv.details || {}) };
  const history = [...(details.canceladas || [])];
  history.push({
    codigo: inv.code, valor: inv.amount, motivo: reason.slice(0, 300), pdf: details.pdf_path ?? null, em: isoTs(sv.now()), por: actor,
  });
  details.canceladas = history;
  inv.details = details;
  inv.status = "cancelada";
  audit(s, actor, "fatura_cancelada", inv.client_id, "invoice", inv.id, { codigo: inv.code, motivo: reason.slice(0, 300) });
  const client = s.get(Client, inv.client_id);
  if (client !== null && inv.sent_at) {
    tellClient(
      s, client,
      `ℹ️ A fatura ${inv.code} (${brl(inv.amount)}) foi cancelada` + (reason ? `: ${reason}` : "") +
        ". Se houver valor a cobrar, uma fatura corrigida segue por aqui.",
    );
  }
  return released.length;
}

export function markPaid(sv: Services, s: Session, inv: Invoice, actor: string): void {
  inv.status = "paga";
  inv.paid_at = sv.now();
  audit(s, actor, "fatura_paga", inv.client_id, "invoice", inv.id, { valor: inv.amount });
  const client = s.get(Client, inv.client_id);
  if (client) tellClient(s, client, `✅ Pagamento da fatura ${inv.code} confirmado. Obrigado!`);
}
