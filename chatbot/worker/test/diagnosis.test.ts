/** Diagnóstico das maquininhas: extratos sobrepostos contam uma vez e mês pela metade conta pela parte coberta. */
import { beforeEach, expect, it } from "vitest";
import * as engine from "../src/analysis/engine";
import type { Finding } from "../src/analysis/findings";
import * as om from "../src/analysis/offers";
import * as payments from "../src/analysis/payments";
import { create } from "../src/db/orm";
import { parseAcquirerStatement } from "../src/documents/tables";
import { Client, ClientStatus, Document, Opportunity } from "../src/models";
import { Refs } from "../src/references";
import { addDays, fmtDate, type DateStr } from "../src/timeutil";
import { fmtFixed, pyRound } from "../src/util";
import { ADMIN, Harness, textsTo } from "./support/harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

const CNPJ = "11444777000161";
const HEADER = ["Data da venda", "Tipo", "Bandeira", "Qtd parcelas", "Valor bruto", "Valor da taxa", "Valor líquido", "Status"];

const money = (value: number) => fmtFixed(value, 2).replace(".", ",");
const dayOf = (d: DateStr) => Number(d.slice(8, 10));
const monthOf = (d: DateStr) => Number(d.slice(5, 7));

function near(actual: number, expected: number, tol = 1e-6 * Math.max(1, Math.abs(expected))): void {
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected}`).toBeLessThanOrEqual(tol);
}

interface StatementOptions {
  rentDay?: number | null;
  anticipation?: number;
  skip?: (d: DateStr) => boolean;
}

/** Extrato da Stone: todo dia R$ 1.000 no débito a 1,99% e R$ 2.000 no crédito a 3,99%. */
function statement(start: DateStr, end: DateStr, opts: StatementOptions = {}): J {
  const rows = [HEADER];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    if (!opts.skip?.(d)) {
      for (const [kind, gross, rate] of [["Débito", 1000.0, 1.99], ["Crédito", 2000.0, 3.99]] as const) {
        const fee = pyRound((gross * rate) / 100, 2);
        rows.push([fmtDate(d), kind, "Visa", "1", money(gross), money(fee), money(gross - fee), "Aprovada"]);
      }
    }
    if (dayOf(d) === opts.rentDay) rows.push([fmtDate(d), "Aluguel POS", "", "", "100,00", "", "", "Aprovada"]);
    if (opts.anticipation && dayOf(d) === 15) {
      rows.push([fmtDate(d), "Antecipação", "", "", money(opts.anticipation), money(opts.anticipation), "0,00", "Aprovada"]);
    }
  }
  const x = parseAcquirerStatement(rows, "Extrato Stone");
  expect(x?.adquirente).toBe("Stone");
  return x;
}

let h: Harness;
let clientId: number;
beforeEach(async () => {
  h = await Harness.create();
  clientId = h.q((s) => {
    const c = s.add(
      create(Client, {
        cnpj: CNPJ, razao_social: "MERCADO BOM PRECO LTDA", status: ClientStatus.ACTIVE, regime: "simples", uf: "SP", fronts: [],
        profile: {}, company_data: {},
      }),
    );
    s.flush();
    return c.id;
  });
});

function add(x: J, received: DateStr, kind = "extrato_maquininha"): void {
  h.q((s) => {
    const n = s.count(Document);
    s.add(
      create(Document, {
        client_id: clientId, kind, status: "processado", extracted: x, filename: `${n}.csv`, mime: "text/csv", size: 1,
        sha256: String(n).padStart(64, "0"), storage_path: "-", source: "teste", created_at: Date.parse(`${received}T15:00:00Z`),
      }),
    );
  });
}

function stone(today: DateStr = "2026-12-10"): J {
  return h.q((s) => engine.buildProfile(s, s.get(Client, clientId)!, today).payments.acquirers.Stone);
}

function findings(today: DateStr = "2026-12-10"): Record<string, Finding> {
  return h.q((s) => {
    const profile = engine.buildProfile(s, s.get(Client, clientId)!, today);
    return Object.fromEntries(payments.analyze(profile, new Refs(s)).map((f) => [f.kind, f]));
  });
}

const refs = (key: string) => h.q((s) => new Refs(s).call(key));

it("mês mandado duas vezes conta uma vez", () => {
  add(statement("2026-09-03", "2026-12-02"), "2026-12-02"); // "últimos 90 dias"
  const alone = stone();
  add(statement("2026-11-01", "2026-11-30"), "2026-12-03"); // novembro de novo
  const both = stone();
  expect(both.modalidades).toEqual(alone.modalidades);
  near(both.modalidades.debito.bruto, 91 * 1000.0); // 03/09 a 02/12, sem repetir novembro
  // setembro (a partir do dia 3: dentro da folga), outubro e novembro inteiros + 2 dias de dezembro
  near(both.months, 3 + 2 / 31, 1e-3);
  expect(both.periodo).toEqual(["2026-09-03", "2026-12-02"]);
});

it("o pedido de estorno não dobra com um mês repetido", () => {
  h.q((s) => {
    s.get(Client, clientId)!.profile = { taxas_contratadas: { Stone: { debito: 1.49 } } };
  });
  add(statement("2026-09-03", "2026-12-02"), "2026-12-02");
  add(statement("2026-11-01", "2026-11-30"), "2026-12-03");
  const refund = findings().taxa_divergente!;
  near(refund.one_off, (91 * 1000.0 * 0.5) / 100); // 0,50 p.p. a mais em 91 dias de débito
  expect(refund.calculation).toContain("Estorno do período (vendas de 03/09/2026 a 02/12/2026): R$ 455,00");
});

it("mês cortado versus fim de mês sem vendas", () => {
  add(statement("2026-10-01", "2026-10-25"), "2026-12-02");
  expect(stone().months).toBe(1.0); // outubro mandado depois que acabou: sem venda no fim, não extrapola
});

it("extrato do mês corrente conta pelos dias que cobre", () => {
  add(statement("2026-12-01", "2026-12-10"), "2026-12-11");
  const acq = stone("2026-12-11");
  near(acq.months, 10 / 31, 1e-3);
  expect(om.monthsOf(acq)).toBe(om.MIN_MONTHS); // 10 dias não viram um mês inteiro: no máximo o dobro
  const [volume] = om.monthlyProfile(acq);
  near(volume.debito!, (10 * 1000.0) / 0.5);
});

it("exportação dos últimos 90 dias começa no meio do mês", () => {
  add(statement("2026-09-15", "2026-12-14"), "2026-12-14");
  const acq = stone("2026-12-14");
  near(acq.months, 16 / 30 + 1 + 1 + 14 / 31, 1e-3); // 91 dias ≈ 3 meses
  near(om.monthlyProfile(acq)[0].debito!, (91 * 1000.0) / acq.months);
});

it("aluguel é cobrança mensal", () => {
  add(statement("2026-09-01", "2026-12-02", { rentDay: 1 }), "2026-12-02");
  const acq = stone();
  near(acq.aluguel, 400.0); // setembro, outubro, novembro e dezembro
  near(om.monthlyRent(acq), 100.0); // média dos meses inteiros, não 400 ÷ 3,06 meses
  near(findings().aluguel_pos!.baseline.aluguel_mensal, 100.0);
});

it("resumo sem datas não dobra um extrato com datas", () => {
  const summary = {
    adquirente: "Stone", months: 1, antecipacao: 0.0, aluguel: 0.0, modalidades: { debito: { bruto: 30000.0, taxa: 597.0, qtd: 30 } },
  };
  add(summary, "2026-12-02");
  expect(stone().modalidades.debito.bruto).toBe(30000.0); // sozinho, vale
  add(statement("2026-11-01", "2026-11-30"), "2026-12-02");
  expect(stone().modalidades.debito.bruto).toBe(30 * 1000.0); // com datas, o resumo sai
});

it("mês do meio do extrato está inteiro para a medição", () => {
  const noSalesLateOctober = (d: DateStr) => monthOf(d) === 10 && dayOf(d) > 20;
  add(statement("2026-09-01", "2026-11-30", { skip: noSalesLateOctober }), "2026-12-02");
  add(statement("2026-08-01", "2026-08-20"), "2026-12-02");
  const months = h.q((s) => engine.buildMonths(s, s.get(Client, clientId)!));
  expect(months["2026-10"]!.acquirers.Stone.completo).toBeTruthy(); // no meio do extrato: o mês inteiro está ali
  const august = months["2026-08"]!.acquirers.Stone;
  expect(august.completo).toBeFalsy(); // mandado sozinho e sem venda depois do dia 20: medir exige o mês inteiro
  expect(august.cobertura).toBe(1.0); // já para as médias do diagnóstico conta como agosto inteiro
});

it("taxa de antecipação contratada", async () => {
  add(statement("2026-11-01", "2026-11-30", { anticipation: 900.0 }), "2026-12-02");
  const generic = findings().antecipacao!;
  expect(generic.confidence).toBe("baixa");
  near(generic.monthly, 270.0); // sem a taxa: corta 30%
  add({ adquirente: "Stone", taxas: {}, antecipacao_am: 2.99 }, "2026-12-02", "taxas_contratadas");
  const sheet = findings().antecipacao!;
  const target = refs("taxa_alvo.antecipacao_am"); // taxa-alvo de antecipação (% a.m.)
  expect(sheet.confidence).toBe("media");
  near(sheet.monthly, (900.0 * (2.99 - target)) / 2.99, 0.01);
  const reply = textsTo(await h.send(ADMIN, `/taxas ${CNPJ} Stone antecipacao=3,49`), ADMIN); // a equipe confirma outra taxa
  expect(reply).toContain("Taxas contratadas de Stone registradas");
  const team = findings().antecipacao!;
  expect(team.calculation[0]).toContain("a 3,49% a.m.");
  expect(h.q((s) => s.get(Client, clientId)!.profile.antecipacao_contratada)).toEqual({ Stone: 3.49 });
  expect(h.q((s) => s.first(Opportunity, "kind = ?", "antecipacao"))).not.toBeNull();
});

it("o PIX conta só o que a troca ou a negociação deixa", () => {
  add(statement("2026-11-01", "2026-11-30"), "2026-12-02");
  const f = findings();
  const volume = 90_000.0; // R$ 30 mil no débito + R$ 60 mil no crédito em novembro
  const now = (30_000 * 1.99 + 60_000 * 3.99) / volume; // taxa média de cartão hoje: 3,32%
  // taxa média que sobra em cada caminho, tirada da própria economia de cada um (só cartão: sem aluguel nem PIX)
  const after = Math.min(now - (f.troca_maquininha!.monthly / volume) * 100, now - (f.mdr!.monthly / volume) * 100);
  const shift = refs("pagamentos.desvio_pix") / 100;
  const pix = refs("taxa_alvo.pix");
  near(f.pix!.monthly, (volume * shift * (after - pix)) / 100, 0.05);
  expect(f.pix!.monthly).toBeLessThan((volume * shift * (now - pix)) / 100); // antes, a redução da taxa entrava duas vezes
  expect(f.pix!.calculation[1]).toContain("A conta usa essa taxa");
});
