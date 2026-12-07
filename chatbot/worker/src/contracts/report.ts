/**
 * PDF do relatório mensal de economia, no mesmo visual do contrato e da fatura: custos do mês, custos ocultos,
 * comparação com o relatório anterior (economia aproximada da Automine), economias realizadas e identificadas e a
 * comparação com o mercado. Gerado no Worker, sem navegador.
 */
import type { Change, Comparison, CostLine } from "../analysis/report";
import type { Company } from "../config";
import { MM, writePdf } from "../pdf/doc";
import { plain, type Block } from "../pdf/layout";
import { competenceLabel, fmtDate } from "../timeutil";
import { brl, fmtCnpj, fmtThousands, hexToBytes, pct, sha256Hex } from "../util";
import { BADGE, C, S, cell, gridTable, h2, header, kvTable, newFlow, p } from "./render";

export interface ReportItem {
  op: string;
  title: string;
  monthly: number;
  one_off?: number;
  method?: string;
  status?: string;
}

export interface ReportView {
  code: string;
  period: string;
  created_at: number;
  client: { razao_social: string; cnpj: string };
  costs: CostLine[];
  hidden: [string, string, number][];
  comparison: Comparison | null;
  realized: ReportItem[];
  realized_total: number;
  accumulated: number;
  found: ReportItem[];
  open: ReportItem[];
  market: string[];
  plan: string;
}

const METHOD: Record<string, string> = { presumida: "presumida (cl. 7.4)", medida: "medida nos documentos", manual: "registrada pela equipe" };

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function number(x: number, nd: number): string {
  return fmtThousands(x, nd).replace(/,/g, "X").replace(/\./g, ",").replace(/X/g, ".");
}

/** Volume e custo por unidade de um custo do mês, para a tabela. */
export function volumeText(c: CostLine): [string, string] {
  if (!c.base || !c.unit) return ["—", "—"];
  switch (c.unit) {
    case "vendas":
      return [`${brl(c.base)} em vendas`, `${pct((c.cost / c.base) * 100)} das vendas`];
    case "receita":
      return [`${brl(c.base)} de receita`, `${pct((c.cost / c.base) * 100)} da receita`];
    case "kWh":
      return [`${number(c.base, 0)} kWh`, `${brl(c.cost / c.base)}/kWh`];
    case "m³":
      return [`${number(c.base, 1)} m³`, `${brl(c.cost / c.base)}/m³`];
    case "linhas":
      return [`${number(c.base, 0)} linha(s)`, `${brl(c.cost / c.base)}/linha`];
  }
}

function signed(v: number): string {
  if (Math.abs(v) < 0.005) return brl(0);
  return v > 0 ? `${brl(v)} a menos` : `${brl(-v)} a mais`;
}

function changeRow(c: Change): { cells: ReturnType<typeof cell>[] } {
  const right = { align: "right" as const, nowrap: true };
  return {
    cells: [
      { paras: [{ runs: plain(c.label), style: S.body }, { runs: plain(c.how), style: S.note }] },
      cell(plain(c.automine ? "Automine" : "—"), { nowrap: true }),
      cell(plain(brl(c.before)), right),
      cell(plain(brl(c.after)), right),
      cell(plain(signed(c.saving)), right),
    ],
  };
}

export function reportBlocks(r: ReportView, co: Company): Block[] {
  const b: Block[] = [];
  const period = competenceLabel(r.period);
  const right = { align: "right" as const, nowrap: true };
  b.push(header(`Relatório <b>${esc(r.code)}</b><br>Competência ${esc(period)}<br>Emitido em ${esc(fmtDate(r.created_at))}`));
  b.push(p(plain("Relatório mensal de economia"), S.kicker, { mt: 5 * MM, align: "left" }));
  b.push({
    kind: "para",
    runs: [{ text: brl(r.realized_total) }, { text: " " }, { text: "economia do mês", badge: BADGE }],
    style: S.h1,
    mt: 2 * MM,
    mb: 2 * MM,
  });
  const cmp = r.comparison;
  const lead =
    `Economia gerada pela Automine em ${period}, medida contra a linha de base de cada item (cláusula 7). ` +
    (cmp
      ? `Comparando com o relatório de ${competenceLabel(cmp.from)}, a economia aproximada das frentes em que a Automine ` +
        `atuou foi de ${brl(cmp.automine)} no mês, já descontada a variação de vendas e consumo.`
      : "A comparação com o mês anterior começa no próximo relatório.");
  b.push(p(plain(lead), S.lead, { mb: 3 * MM }));
  b.push(kvTable([
    ["Cliente", [{ text: r.client.razao_social, bold: true }, { text: ` · CNPJ ${fmtCnpj(r.client.cnpj)}` }]],
    ["Economia acumulada", plain(`${brl(r.accumulated)} desde o início do contrato (${r.plan})`)],
    ["Comparado com", plain(cmp ? `relatório de ${competenceLabel(cmp.from)}` : "primeiro relatório")],
  ]));

  b.push(h2("Custos acompanhados no mês"));
  if (r.costs.length) {
    b.push(gridTable(
      ["Item", { text: "Custo", align: "right" }, "Volume", "Custo por unidade"],
      r.costs.map((c) => {
        const [vol, unit] = volumeText(c);
        return {
          cells: [
            { paras: [{ runs: plain(c.label), style: S.body }, ...(c.partial ? [{ runs: plain("extrato parcial do mês"), style: S.note }] : [])] },
            cell(plain(brl(c.cost)), right),
            cell(plain(vol)),
            cell(plain(unit)),
          ],
        };
      }),
    ));
  } else {
    b.push(p(plain("Nenhum documento desta competência chegou até a emissão do relatório.")));
  }

  if (r.hidden.length) {
    b.push(h2("Custos ocultos do mês"));
    b.push(gridTable(
      ["Onde", "O quê", { text: "Valor", align: "right" }],
      r.hidden.map(([where, what, value]) => ({ cells: [cell(plain(where)), cell(plain(what)), cell(plain(brl(value)), right)] })),
    ));
    b.push(p(plain(
      "Custos que não aparecem na taxa ou na tarifa principal: aluguel e antecipação da maquininha, juros e encargos " +
        "bancários, multas e juros por atraso, energia reativa e ultrapassagem de demanda. Cada um entra na análise das " +
        "economias.",
    ), S.note));
  }

  if (cmp) {
    b.push(h2(`Comparação com ${competenceLabel(cmp.from)}`));
    if (cmp.changes.length) {
      b.push(gridTable(
        ["Item", "Ação", { text: competenceLabel(cmp.from), align: "right" }, { text: period, align: "right" }, { text: "Comparável", align: "right" }],
        [
          ...cmp.changes.map(changeRow),
          {
            cells: [
              cell(plain("Economia aproximada da Automine"), { style: S.th, colspan: 4 }),
              cell(plain(signed(cmp.automine)), { style: S.th, ...right }),
            ],
            bg: C.tint,
          },
          {
            cells: [cell(plain("Outras variações (sem ação da Automine)"), { colspan: 4 }), cell(plain(signed(cmp.others)), right)],
          },
        ],
      ));
      b.push(p(plain(
        "“Comparável” aplica o custo por unidade de cada mês (taxa efetiva, alíquota efetiva, preço do kWh, do m³ ou por " +
          "linha, preço dos mesmos produtos) ao volume do mês mais recente. A economia atribuída à Automine é a das frentes " +
          "com economia implementada entre os dois relatórios; é uma estimativa e não altera a fatura, que segue o " +
          "demonstrativo da cláusula 7.",
      ), S.note));
    } else {
      b.push(p(plain("Os dois meses não têm documentos do mesmo tipo para comparar.")));
    }
  }

  b.push(h2("Economias realizadas no mês"));
  if (r.realized.length) {
    b.push(gridTable(
      ["Item", "Descrição", "Método", { text: "Economia", align: "right" }],
      [
        ...r.realized.map((it) => ({
          cells: [
            cell(plain(it.op), { nowrap: true }),
            cell(plain(it.title)),
            cell(plain(METHOD[it.method || ""] ?? it.method ?? "")),
            cell(plain(brl(it.monthly)), right),
          ],
        })),
        { cells: [cell(plain("Total"), { style: S.th, colspan: 3 }), cell(plain(brl(r.realized_total)), { style: S.th, ...right })], bg: C.tint },
      ],
    ));
  } else {
    b.push(p(plain("Nenhuma economia implementada gerou resultado nesta competência.")));
  }

  const identified = [...r.found.map((o) => ({ ...o, status: "nova neste mês" })), ...r.open.filter((o) => !r.found.some((f) => f.op === o.op))];
  if (identified.length) {
    b.push(h2("Economias identificadas"));
    b.push(gridTable(
      ["Item", "Descrição", "Situação", { text: "Por mês", align: "right" }, { text: "Pontual", align: "right" }],
      identified.map((o) => ({
        cells: [
          cell(plain(o.op), { nowrap: true }),
          cell(plain(o.title)),
          cell(plain(o.status || "")),
          cell(plain(brl(o.monthly)), right),
          cell(plain(o.one_off ? brl(o.one_off) : "—"), right),
        ],
      })),
    ));
    b.push(p(plain("Para autorizar uma economia, responda APROVO e o código pelo WhatsApp; para ver a conta, DETALHES e o código."), S.note));
  }

  if (r.market.length) {
    b.push(h2("Comparação com o mercado (dados públicos)"));
    for (const line of r.market) b.push(p(plain(`• ${line}`), S.body, { align: "left" }));
  }

  b.push(p(plain(
    `${co.razao_social} · relatório gerado automaticamente a partir dos documentos enviados pelo WhatsApp. Valores ` +
      "aproximados; a cobrança segue o demonstrativo e a fatura de cada mês.",
  ), S.note, { mt: 4 * MM }));
  return b;
}

export async function renderReportPdf(r: ReportView, co: Company): Promise<Uint8Array> {
  const flow = newFlow(`${co.razao_social} · Relatório ${r.code} · ${competenceLabel(r.period)}`);
  flow.add(reportBlocks(r, co));
  const id = hexToBytes((await sha256Hex(`${r.code}|${r.created_at}|${r.realized_total}`)).slice(0, 32));
  return writePdf(flow.finish(), {
    title: `Relatório de economia ${r.code} — Automine`,
    author: co.razao_social,
    subject: "Relatório mensal de economia",
    lang: "pt-BR",
    created: r.created_at,
    id,
  });
}

