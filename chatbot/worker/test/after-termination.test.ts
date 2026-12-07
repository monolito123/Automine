/**
 * Cláusula 11.3: depois do encerramento, o robô segue faturando sozinho as economias implementadas até o fim da
 * captura, atende o cliente nas faturas e na medição e, quando não há mais nada a cobrar, só encaminha à equipe.
 */
import { beforeEach, expect, it } from "vitest";
import * as retention from "../src/bot/retention";
import * as texts from "../src/bot/texts";
import { create } from "../src/db/orm";
import { Client, Document, Invoice, Opportunity, OpportunityStatus } from "../src/models";
import { addDays } from "../src/timeutil";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, implementedRateCut, makeClient, NEW, pgdas, stoneMonth, terminate } from "./support/journey";

const MDR = "OP-000900"; // implementada: captura de novembro e dezembro de 2026
const ENERGY = "OP-000901"; // apresentada ao cliente e não aprovada (cláusula 6.3)

let h: Harness;
beforeEach(async () => {
  h = await Harness.create({ env: { CAPTURE_MONTHS: "2" } }); // captura curta: o fim cabe no teste
});

/** Economia implementada (com o início da captura) ou só apresentada ao cliente. */
function addOpp(code: string, start: string | null = null, notified = true): void {
  h.q((s) => {
    const client = s.first(Client)!;
    const energy = start === null;
    s.add(
      create(Opportunity, {
        code, client_id: client.id, front: energy ? "energia" : "pagamentos", kind: energy ? "teste_energia" : "mdr",
        dedupe_key: `teste:${code}`, title: energy ? "Trocar a tarifa de energia" : "Reduzir as taxas da maquininha",
        monthly_saving: 1000, notified_at: notified ? h.now : null,
        status: energy ? OpportunityStatus.ESTIMATED : OpportunityStatus.IMPLEMENTED,
        approved_at: energy ? null : h.now, implemented_at: energy ? null : h.now,
        evidence: energy ? {} : { captura_inicio: start }, calculation: [], baseline: {},
      }),
    );
  });
}

const invoices = () => h.q((s) => s.all(Invoice, "1=1 ORDER BY id"));
const documents = () => h.q((s) => s.count(Document));

it("a captura continua sendo faturada até acabar", async () => {
  await activate(h);
  addOpp(MDR, "2026-11");
  addOpp(ENERGY);
  const out = await terminate(h);
  const team = textsTo(out, ADMIN);
  const notice = textsTo(out, CLIENT_WA);
  expect(team).toContain("encerrado e avisado pelo WhatsApp");
  expect(team).toContain(`${MDR} até 12/2026`);
  expect(notice).toContain("foi encerrado em 02/12/2026");
  expect(notice).toContain(`• ${MDR} Reduzir as taxas da maquininha: até 12/2026`);
  expect(notice).toContain("implementadas até 02/12/2027 também geram comissão, mesmo as recusadas (cláusulas 6.3 e 11.3)");
  expect(notice).toContain("guardamos só o que comprova as comissões (cláusula 9.5)");

  const sent = await h.runDays("2026-12-10"); // novembro: fatura no dia útil seguinte ao 5º dia útil de dezembro
  expect(invoices()).toHaveLength(1);
  let inv = invoices()[0]!;
  expect([inv.period, inv.amount, inv.status]).toEqual(["2026-11", 250, "enviada"]); // presumida (cl. 7.4), Prata 25%
  const text = textsTo(sent, CLIENT_WA);
  expect(text).toContain("R$ 250,00");
  expect(text).toContain("Contrato encerrado: esta fatura cobra as economias já implementadas");
  expect(sent.some((m) => m.to === CLIENT_WA && m.filename === `Fatura-${inv.code}.pdf`)).toBe(true);

  expect(textsTo(await h.send(CLIENT_WA, "oi"), CLIENT_WA)).toContain(texts.TERMINATED_COLLECTING);
  expect(textsTo(await h.send(CLIENT_WA, "pix"), CLIENT_WA)).toContain(inv.pix_payload!);
  expect(textsTo(await h.send(CLIENT_WA, "faturas"), CLIENT_WA)).toContain(`${inv.code} · 11/2026 · R$ 250,00 · em aberto`);
  const detail = textsTo(await h.send(CLIENT_WA, `detalhes ${MDR}`), CLIENT_WA);
  expect(detail).toContain("11/2026: R$ 1.000,00 (presumida, cláusula 7.4)");
  expect(textsTo(await h.send(CLIENT_WA, "detalhes"), CLIENT_WA)).toContain(`Economias em captura: ${MDR}.`);
  expect((await h.send(CLIENT_WA, "contrato")).some((m) => (m.filename || "").startsWith("Contrato-"))).toBe(true);
  const contest = await h.send(CLIENT_WA, "contesto a taxa nova só valeu no fim de novembro");
  expect(textsTo(contest, CLIENT_WA)).toContain("entrou em conciliação");
  expect(textsTo(contest, ADMIN)).toContain("contestada");
  expect(textsTo(await h.send(ADMIN, `/pago ${inv.code}`), CLIENT_WA)).toContain("confirmado");

  let before = documents();
  const measured = await h.send(CLIENT_WA, "", { data: pgdas("11"), filename: "pgdas-novembro.pdf" });
  expect(textsTo(measured, CLIENT_WA)).toContain("Vou usar para medir a economia do mês (cláusula 7.3)");
  expect(documents()).toBe(before + 1);
  await h.humanReply(CLIENT_WA); // a equipe falando pelo celular: o robô fica quieto, mas guarda o documento
  expect(textsTo(await h.send(CLIENT_WA, "", { data: pgdas("10"), filename: "pgdas-outubro.pdf" }), CLIENT_WA)).toBe("");
  expect(documents()).toBe(before + 2);
  h.q((s) => {
    // chegou depois do encerramento: prova de comissão, não cópia operacional
    const batches = new Map(retention.plan(s, s.first(Client)!).map((b) => [b.code, b]));
    expect(new Set(batches.get(retention.COMMISSION)!.docs.map((d) => d.kind))).toEqual(new Set(["pgdas"]));
    expect(batches.has(retention.OPERATIONAL)).toBe(false);
  });

  await h.runDays("2027-01-12"); // dezembro, o último mês da captura
  inv = invoices().at(-1)!;
  expect([inv.period, inv.amount]).toEqual(["2026-12", 250]);
  await h.send(ADMIN, `/pago ${inv.code}`);

  await h.runDays("2027-02-12");
  expect(invoices()).toHaveLength(2); // captura encerrada e tudo pago: nada mais a faturar
  expect(textsTo(await h.send(CLIENT_WA, "faturas"), CLIENT_WA)).toBe(texts.TERMINATED);
  before = documents();
  expect(textsTo(await h.send(CLIENT_WA, "", { data: pgdas("12"), filename: "pgdas-dezembro.pdf" }), CLIENT_WA)).toBe(texts.TERMINATED);
  expect(documents()).toBe(before);
});

it("fatura vencida depois do encerramento avisa do protesto", async () => {
  makeClient(h);
  addOpp(MDR, "2026-11");
  await terminate(h);
  await h.runDays("2026-12-10");
  expect(invoices()).toHaveLength(1);
  const inv = invoices()[0]!;
  const sent = await h.runDays(addDays(inv.due_date!, 20)); // 15 dias caem no Ano-Novo: a rotina roda no dia útil seguinte
  const text = textsTo(sent, CLIENT_WA);
  expect(text).toContain("protesto da duplicata");
  expect(text).toContain("(cláusulas 8.4 e 8.5)");
  expect(text).not.toContain("suspender");
  const team = sent.find((m) => m.to === ADMIN && (m.text || "").includes("dias de atraso"))!.text!;
  expect(team).toContain("contrato encerrado. Avalie o protesto da duplicata (cláusula 8.4)");
  expect(team).not.toContain("/bloquear");
});

it("extrato enviado depois do encerramento é medido e faturado", async () => {
  const mdr = await implementedRateCut(h); // Stone reduziu as taxas a partir de novembro
  await terminate(h);
  const out = await h.send(CLIENT_WA, "", {
    data: stoneMonth(2026, 11, { debito: 600, credito_vista: 600, credito_2a6: 300 }, NEW),
    filename: "vendas-stone-2026-11.csv",
  });
  const text = textsTo(out, CLIENT_WA);
  expect(text).toContain("Vou usar para medir a economia do mês");
  expect(text).toContain("Economia medida nos seus documentos");
  expect(text).toContain("R$ 448,20");
  await h.runDays("2026-12-10");
  expect(invoices()).toHaveLength(1);
  const inv = invoices()[0]!;
  const item = inv.details.itens[0];
  expect([item.op, item.metodo, item.economia]).toEqual([mdr.code, "medida", 448.2]);
  expect(inv.amount).toBeCloseTo(112.05, 6); // plano Prata, 25%
});

it("sem captura, só a equipe responde até uma economia apresentada ser implementada", async () => {
  makeClient(h);
  addOpp(ENERGY);
  addOpp("OP-000902", null, false); // nunca chegou ao cliente: fora da cláusula 6.3
  const out = await terminate(h);
  expect(textsTo(out, ADMIN)).toContain("Nenhuma economia em captura: não há mais faturas a emitir.");
  const notice = textsTo(out, CLIENT_WA);
  expect(notice).not.toContain("período de captura");
  expect(notice).toContain("mesmo as recusadas (cláusulas 6.3 e 11.3)");

  expect(textsTo(await h.send(CLIENT_WA, "faturas"), CLIENT_WA)).toBe(texts.TERMINATED);
  const before = documents();
  expect(textsTo(await h.send(CLIENT_WA, "", { data: pgdas(), filename: "pgdas.pdf" }), CLIENT_WA)).toBe(texts.TERMINATED);
  expect(documents()).toBe(before);
  const specialist = await h.send(CLIENT_WA, "quero falar com um especialista");
  expect(textsTo(specialist, CLIENT_WA)).toContain(texts.ASK_SPECIALIST);
  expect(textsTo(specialist, ADMIN)).toContain("contrato encerrado");

  await h.runDays("2027-01-12");
  expect(invoices()).toEqual([]);
  expect(textsTo(await h.send(ADMIN, "/implementado OP-000902 2027-01"), ADMIN)).toContain("só gera comissão a economia apresentada");
  expect(textsTo(await h.send(ADMIN, `/implementado ${ENERGY} 2027-01`), ADMIN)).toContain("captura de 2 meses a partir de 01/2027");
  await h.runDays("2027-02-12"); // o cliente implementou sozinho em janeiro: a cobrança volta (cláusula 11.3-b)
  expect(invoices()).toHaveLength(1);
  const inv = invoices()[0]!;
  expect([inv.period, inv.amount]).toEqual(["2027-01", 250]);
});

it("economia apresentada implementada depois de 12 meses é recusada", async () => {
  makeClient(h);
  addOpp(ENERGY);
  await terminate(h);
  h.goto("2028-01-10");
  const reply = textsTo(await h.send(ADMIN, `/implementado ${ENERGY} 2028-01`), ADMIN);
  expect(reply).toContain("encerrado desde 02/12/2026");
  expect(reply).toContain("implementada até 02/12/2027");
  expect(h.q((s) => s.first(Opportunity, "code = ?", ENERGY)!.status)).toBe(OpportunityStatus.ESTIMATED);
});
