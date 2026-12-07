/**
 * Relatório mensal de economia: comparação do último com o penúltimo mês (descontado o volume), economia aproximada
 * da Automine só nas frentes implementadas entre os dois, envio automático depois da fatura e pedido pelo menu.
 */
import { describe, expect, it } from "vitest";
import { compare, type CostLine, type Picture } from "../src/analysis/report";
import { billingDue } from "../src/bot/billing";
import type { Snapshot } from "../src/bot/reports";
import { Client, Notification, Opportunity, Report } from "../src/models";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS, fileIn, implementedRateCut, NEW, OLD, pdfStart, sendNovember, stoneMonth } from "./support/journey";

const PER_DAY = { debito: 500, credito_vista: 600, credito_2a6: 300 };

function snapshot(h: Harness, period: string): Snapshot {
  return h.q((s) => s.first(Report, "period = ?", period)!.data as unknown as Snapshot);
}

async function sendMonth(h: Harness, year: number, month: number, rates: Record<string, number>): Promise<void> {
  await h.send(CLIENT_WA, "", { data: stoneMonth(year, month, PER_DAY, rates), filename: `vendas-stone-${year}-${month}.csv` });
  h.advance({ seconds: 60 });
  await h.tick();
  h.outbox();
}

describe("comparação entre dois meses", () => {
  const line = (key: string, cost: number, base: number | null, extra: Partial<CostLine> = {}): CostLine => ({
    key, front: key === "energia" ? "energia" : "pagamentos", label: key, cost, base, unit: base ? "kWh" : null, partial: false,
    hidden: [], ...extra,
  });

  it("desconta o volume e só atribui à Automine a frente implementada", () => {
    const prev: Picture = { period: "2026-10", costs: [line("energia", 1000, 1000)], products: { a: [10, 100, "Farinha"] } };
    const cur: Picture = { period: "2026-11", costs: [line("energia", 1080, 1200)], products: { a: [20, 180, "Farinha"] } };
    const cmp = compare(prev, cur, new Set(["energia"]));
    // R$ 1,00/kWh → R$ 0,90/kWh sobre 1.200 kWh: consumir mais não esconde a queda do preço
    expect(cmp.changes[0]).toMatchObject({ key: "energia", automine: true, saving: 120 });
    expect(cmp.changes[0]!.how).toContain("R$ 1,00 → R$ 0,90 por kWh");
    // compras: 20 unidades a R$ 10,00 custariam R$ 200,00; saíram por R$ 180,00 (fornecedor fora das frentes da Automine)
    expect(cmp.changes[1]).toMatchObject({ key: "compras", automine: false, before: 200, after: 180, saving: 20 });
    expect([cmp.automine, cmp.others]).toEqual([120, 20]);
  });

  it("maquininha por modalidade: vender mais no débito não vira economia", () => {
    const pos = (debito: [number, number], credito: [number, number]): CostLine =>
      line("pos:Stone", debito[1] + credito[1], debito[0] + credito[0], { unit: "vendas", parts: { debito, credito_vista: credito } });
    const prev: Picture = { period: "2026-10", costs: [pos([1000, 20], [1000, 30])], products: {} };
    const cur: Picture = { period: "2026-11", costs: [pos([3000, 60], [1000, 30])], products: {} };
    const cmp = compare(prev, cur, new Set());
    // as mesmas taxas: a taxa média caiu (mais débito), mas a economia comparável é zero
    expect(cmp.changes[0]!.saving).toBe(0);
    expect(cmp.changes[0]!.how).toContain("mesmas taxas");
  });
});

describe("relatório de economia", () => {
  it("prévia para a equipe, envio ao cliente e pedido pelo menu", async () => {
    const h = await Harness.create();
    const mdr = await implementedRateCut(h); // outubro nas taxas antigas; captura a partir de novembro
    await sendNovember(h, NEW);

    let out = await h.send(ADMIN, `/relatorio ${CNPJ_DIGITS} 2026-11`);
    const preview = fileIn(out);
    expect([preview.to, preview.filename]).toEqual([ADMIN, "Relatorio-REL-2026-000001.pdf"]);
    expect(pdfStart(await h.fileBytes(preview))).toBe("%PDF-");
    expect(out.some((m) => m.to === CLIENT_WA)).toBe(false);
    expect(textsTo(out, ADMIN)).toContain("Automine R$ 448,20");
    expect(textsTo(out, ADMIN)).toContain(`/relatorio ${CNPJ_DIGITS} 2026-11 enviar`);

    const snap = snapshot(h, "2026-11");
    expect(snap.comparison!.from).toBe("2026-10");
    const change = snap.comparison!.changes[0]!;
    // por modalidade, nas vendas de novembro: 18.000 × 0,69% + 18.000 × 0,80% + 9.000 × 2,00% = 448,20 (o mesmo da medição)
    expect(change).toMatchObject({ key: "pos:Stone", front: "pagamentos", automine: true, saving: 448.2 });
    expect(change.how).toContain("Débito 1,89% → 1,20%");
    expect(snap.realized).toEqual([{ op: mdr.code, title: mdr.title, monthly: 448.2, method: "medida" }]);
    expect(snap.costs.map((c) => c.key)).toEqual(["pos:Stone"]);
    expect(h.q((s) => s.first(Report)!.sent_at)).toBeNull();

    out = await h.send(ADMIN, `/relatorio ${CNPJ_DIGITS} 2026-11 enviar`);
    const toClient = out.filter((m) => m.to === CLIENT_WA);
    expect(fileIn(toClient).filename).toBe("Relatorio-REL-2026-000001.pdf"); // refeito com o mesmo código
    const text = textsTo(out, CLIENT_WA);
    expect(text).toContain("Economia realizada no mês: *R$ 448,20*");
    expect(text).toContain("Comparando com 10/2026: a Automine economizou cerca de *R$ 448,20* no mês");
    expect(h.q((s) => s.count(Report))).toBe(1);
    expect(h.q((s) => s.first(Report)!.sent_at)).not.toBeNull();

    expect(fileIn(await h.send(CLIENT_WA, "8")).filename).toBe("Relatorio-REL-2026-000001.pdf");
    const asked = await h.send(CLIENT_WA, "me manda o relatório de economia");
    expect(fileIn(asked).filename).toBe("Relatorio-REL-2026-000001.pdf");
    expect(textsTo(asked, CLIENT_WA)).toContain("📊 *Relatório de economia REL-2026-000001*");
  });

  it("antes do primeiro relatório o cliente sabe quando ele sai", async () => {
    const h = await Harness.create();
    await activate(h); // contrato de dezembro: o primeiro relatório é o de 12/2026
    const text = textsTo(await h.send(CLIENT_WA, "8"), CLIENT_WA);
    const client = h.q((s) => s.first(Client)!);
    const [, when] = billingDue(h.sv, client, "2027-01-04");
    expect(text).toContain(`primeiro relatório de economia (12/2026) sai em ${when.slice(8, 10)}/${when.slice(5, 7)}/${when.slice(0, 4)}`);
  });

  it("ciclo mensal: sai depois da fatura e compara o último com o penúltimo relatório", async () => {
    const h = await Harness.create();
    await activate(h);
    for (const req of ["guias", "faturamento"]) await h.send(ADMIN, `/dispensar ${CNPJ_DIGITS} ${req}`);
    await sendMonth(h, 2026, 11, OLD);
    const mdr = h.q((s) => s.first(Opportunity, "kind = 'mdr'")!);
    await h.send(ADMIN, `/proposta ${mdr.code} debito=1,2 vista=2,99 2a6=6,5 Stone reduziu`);
    await h.send(CLIENT_WA, `APROVO ${mdr.code}`);
    await h.send(ADMIN, `/implementado ${mdr.code} 2026-12`);
    h.outbox();

    h.goto("2027-01-04");
    await sendMonth(h, 2026, 12, NEW);
    const client = h.q((s) => s.first(Client)!);
    const [, january] = billingDue(h.sv, client, "2027-01-04");
    let sent = await h.runDays(january);
    const files = sent.filter((m) => m.isFile && m.to === CLIENT_WA).map((m) => m.filename);
    expect(files).toEqual(["Fatura-FAT-2027-000001.pdf", "Relatorio-REL-2027-000001.pdf"]); // a fatura primeiro
    let snap = snapshot(h, "2026-12");
    // sem relatório anterior, compara com novembro (os documentos do mês): 31 dias de vendas nas taxas novas
    expect(snap.comparison).toMatchObject({ from: "2026-11", automine: 441.75 });
    expect(textsTo(sent, CLIENT_WA)).toContain("a Automine economizou cerca de *R$ 441,75*");
    expect(h.q((s) => s.first(Notification, "kind = 'relatorio'")!.text)).toContain("economia aproximada da Automine R$ 441,75");

    // a rotina seguinte não repete
    sent = await h.runDays(addDay(january));
    expect(sent.some((m) => m.isFile && m.to === CLIENT_WA)).toBe(false);

    h.goto("2027-02-01");
    await sendMonth(h, 2027, 1, NEW);
    const [, february] = billingDue(h.sv, client, "2027-02-01");
    sent = await h.runDays(february);
    expect(sent.filter((m) => m.isFile && m.to === CLIENT_WA).map((m) => m.filename)).toContain("Relatorio-REL-2027-000002.pdf");
    snap = snapshot(h, "2027-01");
    // o penúltimo relatório é o de dezembro; nada foi implementado entre os dois: nada vai para a Automine
    expect(snap.comparison).toMatchObject({ from: "2026-12", automine: 0, others: 0 });
    expect(snap.comparison!.changes[0]!.automine).toBe(false);
    expect(textsTo(sent, CLIENT_WA)).toContain("sem economia nova implementada entre os dois meses, os custos acompanhados ficaram iguais");
    expect(snap.realized_total).toBeCloseTo(441.75, 2);
    expect(snap.accumulated).toBeCloseTo(883.5, 2);
  });

  it("cliente suspenso não recebe o relatório até voltar", async () => {
    const h = await Harness.create();
    await activate(h);
    await sendMonth(h, 2026, 11, OLD);
    await h.send(ADMIN, `/bloquear ${CNPJ_DIGITS} teste`);
    const client = h.q((s) => s.first(Client)!);
    const [, january] = billingDue(h.sv, client, "2027-01-04");
    const sent = await h.runDays(january);
    expect(sent.some((m) => m.isFile && (m.filename || "").startsWith("Relatorio"))).toBe(false);
    expect(textsTo(await h.send(CLIENT_WA, "8"), CLIENT_WA)).toContain("Atendimento suspenso");
  });
});

function addDay(d: string): string {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}
