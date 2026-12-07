/**
 * PDF da fatura mensal (demonstrativo de economia e comissão, Anexo V do contrato) com o PIX copia e cola e o QR Code,
 * no mesmo visual do contrato. Gerado no Worker, sem navegador.
 */
import type { Company } from "../config";
import { writePdf, MM, colorOp, num } from "../pdf/doc";
import { inline, plain, textAt, textHeight, type Block, type Run, type TextStyle } from "../pdf/layout";
import { QrCode, qrPdfOps } from "../pdf/qr";
import { competenceLabel, fmtDate, type DateStr } from "../timeutil";
import { brl, fmtCnpj, hexToBytes, sha256Hex } from "../util";
import { BADGE, C, S, cell, gridTable, h2, header, kvTable, newFlow, p } from "./render";

export interface InvoiceItem {
  op: string;
  titulo: string;
  competencia: string;
  metodo: string;
  nota?: string;
  economia: number;
  comissao: number;
}

export interface InvoiceView {
  code: string;
  period: string;
  amount: number;
  savings_period: number;
  due_date: DateStr | null;
  contest_deadline: DateStr | null;
  pix_payload: string | null;
  created_at: number;
  items: InvoiceItem[];
}

export interface InvoiceParty {
  razao_social: string;
  cnpj: string;
  endereco?: string | null;
}

const METHOD: Record<string, string> = { presumida: "presumida (cl. 7.4)", medida: "medida", manual: "registrada" };

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** QR à esquerda; valor, favorecido e o código copia e cola à direita. */
function pixBlock(inv: InvoiceView, co: Company): Block {
  const qrSide = 38 * MM;
  const gap = 6 * MM;
  const info: Run[] = inline(
    `<b>Valor:</b> ${esc(brl(inv.amount))} · <b>Vencimento:</b> ${esc(fmtDate(inv.due_date))}<br>` +
      `<b>Favorecido:</b> ${esc(co.razao_social)}${co.pix_chave ? ` · chave ${esc(co.pix_chave)}` : ""}`,
  );
  const mono: TextStyle = { font: "mono", size: 7, color: C.ink, leading: 1.35 };
  const label = plain("PIX copia e cola:");
  const code = plain(inv.pix_payload || "");
  const boxPad = 2 * MM;
  const qr = inv.pix_payload ? QrCode.encode(inv.pix_payload) : null;
  const textW = (width: number): number => width - qrSide - gap;
  const parts = (width: number): [number, number, number] => {
    const w = textW(width);
    return [textHeight(info, S.body, w), textHeight(label, S.note, w), textHeight(code, mono, w - 2 * boxPad) + 2 * boxPad];
  };
  const height = (width: number): number => {
    const [a, b, c] = parts(width);
    return Math.max(qrSide, a + 2 * MM + b + 1 * MM + c);
  };
  return {
    kind: "custom",
    mt: 2 * MM,
    mb: 3 * MM,
    height,
    draw: (out, x, top, width, pageH) => {
      if (qr) out.push(qrPdfOps(qr, x, top, qrSide, pageH));
      const tx = x + qrSide + gap;
      const w = textW(width);
      const [a, b, c] = parts(width);
      let y = top;
      textAt(out, info, S.body, tx, y, w, "left", pageH);
      y += a + 2 * MM;
      textAt(out, label, S.note, tx, y, w, "left", pageH);
      y += b + 1 * MM;
      out.push(`q ${colorOp(C.tint)} ${num(tx)} ${num(pageH - y - c)} ${num(w)} ${num(c)} re f Q`);
      out.push(`q ${colorOp(C.line, true)} 0.5 w ${num(tx)} ${num(pageH - y - c)} ${num(w)} ${num(c)} re S Q`);
      textAt(out, code, mono, tx + boxPad, y + boxPad, w - 2 * boxPad, "left", pageH);
    },
  };
}

export function invoiceBlocks(inv: InvoiceView, client: InvoiceParty, co: Company, plan: string): Block[] {
  const b: Block[] = [];
  const period = competenceLabel(inv.period);
  b.push(header(`Fatura <b>${esc(inv.code)}</b><br>Competência ${esc(period)}<br>Emitida em ${esc(fmtDate(inv.created_at))}`));
  b.push(p(plain("Demonstrativo de economia e comissão · Anexo V"), S.kicker, { mt: 5 * MM, align: "left" }));
  b.push({
    kind: "para",
    runs: [{ text: brl(inv.amount) }, { text: " " }, { text: `vence ${fmtDate(inv.due_date)}`, badge: BADGE }],
    style: S.h1,
    mt: 2 * MM,
    mb: 2 * MM,
  });
  b.push(p(plain(
    `Comissão sobre a economia líquida realizada (${plan}). Contestação de itens até ${fmtDate(inv.contest_deadline)} pelo ` +
      "WhatsApp oficial; depois disso, o demonstrativo é considerado aceito (cláusula 8.2).",
  ), S.lead, { mb: 3 * MM }));
  b.push(kvTable([
    ["Contratante", [
      { text: client.razao_social, bold: true },
      { text: ` · CNPJ ${fmtCnpj(client.cnpj)}${client.endereco ? ` · ${client.endereco}` : ""}` },
    ]],
    ["Intermediadora", [
      { text: co.razao_social, bold: true },
      { text: `${co.cnpj ? ` · CNPJ ${fmtCnpj(co.cnpj)}` : ""} · ${co.email}` },
    ]],
  ]));

  b.push(h2("Economias do período"));
  const right = { align: "right" as const, nowrap: true };
  b.push(gridTable(
    ["Item", "Descrição", "Competência", "Método", { text: "Economia", align: "right" }, { text: "Comissão", align: "right" }],
    [
      ...inv.items.map((it) => ({
        cells: [
          cell(plain(it.op), { nowrap: true }),
          {
            paras: [
              { runs: plain(it.titulo), style: S.body },
              ...(it.nota ? [{ runs: plain(it.nota), style: S.note }] : []),
            ],
          },
          cell(plain(competenceLabel(it.competencia)), { nowrap: true }),
          cell(plain(METHOD[it.metodo] ?? it.metodo)),
          cell(plain(brl(it.economia)), right),
          cell(plain(brl(it.comissao)), right),
        ],
      })),
      {
        cells: [
          cell(plain("Total"), { style: S.th, colspan: 4 }),
          cell(plain(brl(inv.savings_period)), { style: S.th, ...right }),
          cell(plain(brl(inv.amount)), { style: S.th, ...right }),
        ],
        bg: C.tint,
      },
    ],
  ));
  b.push(p(plain(
    "Economia líquida conforme a cláusula 7: diferença favorável sobre a linha de base de cada item, somada às recuperações " +
      "efetivamente recebidas ou compensadas. “Presumida” = economia mensal validada mantida no período de captura, salvo " +
      "prova documental em contrário (cl. 7.4).",
  ), S.note));

  b.push(h2("Pagamento via PIX"));
  if (inv.pix_payload) b.push(pixBlock(inv, co));
  else b.push(p(plain("Os dados de pagamento serão enviados pelo canal oficial.")));
  b.push(p(plain(
    "Atraso: correção pelo IPCA, multa de 10% e juros de 1% ao mês pro rata die (cláusula 8.5). A parte incontroversa é " +
      "paga independentemente dos itens em conciliação.",
  ), S.note));
  return b;
}

export async function renderInvoicePdf(inv: InvoiceView, client: InvoiceParty, co: Company, plan: string): Promise<Uint8Array> {
  const flow = newFlow(`${co.razao_social} · Fatura ${inv.code} · ${competenceLabel(inv.period)}`);
  flow.add(invoiceBlocks(inv, client, co, plan));
  const id = hexToBytes((await sha256Hex(`${inv.code}|${inv.created_at}|${inv.amount}`)).slice(0, 32));
  return writePdf(flow.finish(), {
    title: `Fatura ${inv.code} — Automine`,
    author: co.razao_social,
    subject: "Demonstrativo de economia e comissão",
    lang: "pt-BR",
    created: inv.created_at,
    id,
  });
}
