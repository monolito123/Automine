/** Vitrine de maquininhas: matemática das ofertas, sugestão de troca, escolha entre trocar e negociar, comandos da equipe. */
import { beforeEach, describe, expect, it } from "vitest";
import * as om from "../src/analysis/offers";
import * as payments from "../src/analysis/payments";
import { teamTodo } from "../src/bot/admin";
import { bestPaths, hasAlternatives, totals } from "../src/bot/common";
import { create } from "../src/db/orm";
import { Client, Offer, Opportunity, OpportunityStatus } from "../src/models";
import * as offerCatalog from "../src/offerCatalog";
import { Refs } from "../src/references";
import { fmtFixed, pyRound } from "../src/util";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS } from "./support/journey";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

const PARCELADO = [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0, 15.0]; // 2x a 12x
const FULL = { debito: 1.0, credito_vista: 3.0, parcelado: PARCELADO };
const ONE_DAY = ["infinitepay-1-dia", "infinitepay-na-hora", "mercadopago-point-na-hora"];

function offer(over: J = {}): om.OfferSpec {
  const raw = {
    id: "teste", provedor: "Teste", plano: "1 dia", prazo_dias: 1, verificado_em: "2026-12-01",
    faixas: [
      { ate: 20000, taxas: FULL, outras_bandeiras: { debito: 2.0, credito_vista: 4.0, parcelado: PARCELADO.map((x) => x + 1) } },
      { ate: null, taxas: { debito: 0.5, credito_vista: 2.0, credito_2a6: 4.0, credito_7a12: 6.0, pix: 0.0 } },
    ],
  };
  return om.OfferSpec.fromDict({ ...raw, ...over });
}

/** Um mês: R$ 10 mil no débito a 2%, R$ 8 mil no crédito à vista a 4% e R$ 2 mil em 2 a 6x a 7%. */
function acquirer(over: J = {}): J {
  return {
    months: 1, antecipacao: 0.0, aluguel: 0.0,
    modalidades: { debito: { bruto: 10000.0, taxa: 200.0 }, credito_vista: { bruto: 8000.0, taxa: 320.0 }, credito_2a6: { bruto: 2000.0, taxa: 140.0 } },
    ...over,
  };
}

// --------------------------------------------------------------------------- matemática

describe("matemática das ofertas", () => {
  it("a tabela do parcelado vira duas faixas", () => {
    const r = om.bucketRates({ ...FULL, pix: 0 });
    expect(r.credito_2a6).toBeCloseTo(7.0, 9); // média de 2x a 6x
    expect(r.credito_7a12).toBeCloseTo(12.5, 9); // média de 7x a 12x
    expect(r.pix).toBe(0);
    expect(() => om.bucketRates({ parcelado: PARCELADO.slice(0, 10) })).toThrow();
  });

  it.each([
    [[], /sem faixas/],
    [[{ ate: 1000, taxas: FULL }], /última faixa/],
    [[{ ate: null, taxas: FULL }, { ate: 1000, taxas: FULL }], /última faixa/],
    [[{ ate: 5000, taxas: FULL }, { ate: 1000, taxas: FULL }, { ate: null, taxas: FULL }], /fora de ordem/],
    [[{ ate: null, taxas: { debito: 1.0 } }], /faltam taxas/],
  ])("tabela inválida %# é recusada", (faixas, erro) => {
    expect(() => offer({ faixas })).toThrow(erro);
  });

  it("a faixa vem do volume em cartão e as outras bandeiras entram na média", () => {
    const o = offer();
    expect(o.tierLabel(20000)).toBe("até R$ 20 mil/mês");
    expect(o.tierLabel(20000.01)).toBe("acima de R$ 20 mil/mês");
    const r = o.rates(10000, 0.1);
    expect(r.debito).toBeCloseTo(1.1, 9); // 90% a 1% + 10% (Elo, Amex) a 2%
    expect(r.credito_2a6).toBeCloseTo(7.1, 9);
    expect(o.rates(30000, 0.1).debito).toBe(0.5); // faixa sem tabela separada para outras bandeiras
  });

  it("o prazo de recebimento é deduzido do extrato", () => {
    expect(om.settlementDays(acquirer())[0]).toBe(1); // 2 a 6x 3 p.p. acima do à vista: antecipação embutida
    const flat = acquirer({ modalidades: { credito_vista: { bruto: 1000.0, taxa: 30.0 }, credito_2a6: { bruto: 1000.0, taxa: 35.0 } } });
    expect(om.settlementDays(flat)[0]).toBe(30); // parcelado quase igual ao à vista: parcelas mês a mês
    expect(om.settlementDays(acquirer({ antecipacao: 50.0 }))[0]).toBe(1);
    expect(om.settlementDays({ modalidades: { debito: { bruto: 100.0, taxa: 1.0 } } })[0]).toBe(1); // na dúvida, 1 dia
    expect(om.settlementDays(flat, 0)).toEqual([0, "informado pela equipe"]);
  });

  it("a comparação conta taxas, antecipação e aluguel", () => {
    const c = om.compare(acquirer({ antecipacao: 100.0, aluguel: 60.0 }), offer(), 0)!;
    // hoje: 200 + 320 + 140 de taxas + 100 de antecipação + 60 de aluguel = 820
    // oferta (faixa até R$ 20 mil): 10.000 × 1% + 8.000 × 3% + 2.000 × 7% = 480
    expect(c.current_cost).toBeCloseTo(820.0, 6);
    expect(c.offer_cost).toBeCloseTo(480.0, 6);
    expect(c.saving).toBeCloseTo(340.0, 6);
    const text = c.lines.join("\n");
    expect(text).toContain("Antecipação paga hoje");
    expect(text).toContain("Aluguel de maquininha hoje");
    expect(c.lines.at(-1)).toBe("Custo total: R$ 820,00/mês hoje → R$ 480,00/mês = R$ 340,00/mês");
  });

  it("PIX só conta com taxa de PIX na oferta e vale-refeição fica de fora", () => {
    const mods = { ...acquirer().modalidades, pix: { bruto: 5000.0, taxa: 50.0 }, voucher: { bruto: 3000.0, taxa: 150.0 } };
    const low = om.compare(acquirer({ modalidades: mods }), offer(), 0)!; // faixa até R$ 20 mil não informa PIX
    expect(low.current_cost).toBeCloseTo(660.0, 6);
    expect(low.lines.join("\n")).toContain("PIX fica fora da conta");
    expect(low.lines.join("\n")).toContain("Vale-refeição");
    const high = om.compare(
      { months: 1, modalidades: { debito: { bruto: 25000.0, taxa: 500.0 }, pix: { bruto: 5000.0, taxa: 50.0 } } }, offer(), 0,
    )!;
    expect(high.current_cost).toBeCloseTo(550.0, 6);
    expect(high.offer_cost).toBeCloseTo(125.0, 6); // 25.000 × 0,5% + PIX grátis
    expect(high.lines.some((line) => line.startsWith("PIX:"))).toBe(true);
  });

  it("só concorrem ofertas que pagam tão rápido quanto hoje", () => {
    const fast = offer({ id: "rapida" });
    const slow = offer({
      id: "lenta", prazo_dias: 30, faixas: [{ ate: null, taxas: { debito: 0.1, credito_vista: 0.1, credito_2a6: 0.1, credito_7a12: 0.1 } }],
    });
    expect(om.rank(acquirer(), [slow, fast], 0, 1).map((c) => c.offer.id)).toEqual(["rapida"]);
    expect(om.rank(acquirer(), [fast, slow], 0, 30).map((c) => c.offer.id)).toEqual(["lenta", "rapida"]);
  });

  it("o catálogo do pacote é válido e tem fontes", () => {
    const raw = offerCatalog.packagedOffers();
    const ids = raw.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    for (const o of raw) {
      const spec = om.OfferSpec.fromDict(o);
      expect(spec.public).toBe(true);
      expect(spec.url!.startsWith("https://")).toBe(true);
      expect(spec.source).toBeTruthy();
    }
  });

  it("tabela da Ton: faixa pelas vendas do mês, Elo e Amex à parte e só para clientes novos", () => {
    const raw = offerCatalog.packagedOffers();
    const spec = (id: string) => om.OfferSpec.fromDict(raw.find((o) => o.id === id)!);
    const ton = spec("ton-1-dia");
    expect([ton.provider, ton.settlement_days, ton.new_clients_only, ton.upfront, ton.monthly_fee]).toEqual(["Ton", 1, true, 42.36, 0]);
    expect(ton.tiers.map((t) => t.ate)).toEqual([3000, 6000, 10000, 30000, null]);
    expect(ton.tierLabel(8000)).toBe("de R$ 6 mil a R$ 10 mil/mês");
    expect(ton.tierLabel(30000.01)).toBe("acima de R$ 30 mil/mês");
    const r = ton.rates(8000, 0.1); // 90% Visa e Mastercard, 10% Elo e Amex
    expect(r.debito).toBeCloseTo(1.32 * 0.9 + 2.61 * 0.1, 9);
    expect(r.credito_vista).toBeCloseTo(3.25 * 0.9 + 4.54 * 0.1, 9);
    expect(r.pix).toBe(0);
    expect(spec("ton-na-hora").settlement).toContain("contratos em aberto com outras instituições financeiras");
    const link = spec("ton-link-30-dias");
    expect([link.channel, link.settlement_days, "pix" in link.rates(5000), "debito" in link.rates(5000)]).toEqual(["online", 30, false, false]);

    expect(om.newClientsOnly(ton, "Ton")).toBe(true);
    expect(om.newClientsOnly(link, "Ton (online)")).toBe(true);
    expect(om.newClientsOnly(ton, "Stone")).toBe(false);
    expect(om.newClientsOnly(offer({ provedor: "Ton" }), "Ton")).toBe(false); // sem a marcação, vale para todos

    // R$ 8 mil/mês em cartão, recebendo em 1 dia (o parcelado já inclui antecipação), a R$ 380/mês de taxas
    const acq = acquirer({
      modalidades: { debito: { bruto: 4000.0, taxa: 120.0 }, credito_vista: { bruto: 3000.0, taxa: 150.0 }, credito_2a6: { bruto: 1000.0, taxa: 110.0 } },
    });
    const switchFrom = (name: string) =>
      payments.analyze({ payments: { acquirers: { [name]: acq } }, offers: [ton] } as J, new Refs({})).find((f) => f.kind === "troca_maquininha");
    const fromStone = switchFrom("Stone")!;
    expect(fromStone.evidence.oferta).toBe("ton-1-dia");
    expect(fromStone.calculation).toContain("Maquininha: R$ 42,36 uma vez, pagos com cerca de 10 dias de economia");
    expect(switchFrom("Ton")).toBeUndefined(); // quem já vende com a Ton não consegue a tabela de clientes novos
  });

  it("caminhos alternativos contam uma vez por cliente", () => {
    const alt = (clientId: number, path: string, monthly: number) =>
      create(Opportunity, {
        client_id: clientId, code: `OP-${clientId}-${path}`, monthly_saving: monthly, one_off_saving: 0,
        evidence: { exclusivo: "maquininha:stone", caminho: path },
      });
    const aSwitch = alt(1, "troca", 300.0);
    const aNegotiate = alt(1, "negociacao", 120.0);
    const bNegotiate = alt(2, "negociacao", 50.0);
    expect(totals([aSwitch, aNegotiate, bNegotiate])[0]).toBeCloseTo(350.0, 9); // o cliente 2 não some na soma geral
    expect(hasAlternatives([aSwitch, aNegotiate])).toBe(true);
    expect(hasAlternatives([aNegotiate, bNegotiate])).toBe(false);
    expect(bestPaths([aSwitch, aNegotiate, bNegotiate])).toEqual([aSwitch, bNegotiate]);
  });
});

// --------------------------------------------------------------------------- jornada

/** Outubro na Stone: R$ 50 mil em cartão (recebendo em 1 dia, com antecipação embutida no parcelado) + R$ 5 mil de PIX. */
function cardStatement(): Uint8Array {
  const rows = ["Data da venda;Tipo;Bandeira;Qtd parcelas;Valor bruto;Valor da taxa;Valor líquido;Status"];
  const sale = (day: number, kind: string, installments: number, gross: number, rate: number) => {
    const fee = pyRound((gross * rate) / 100, 2);
    const row = `${String(day).padStart(2, "0")}/10/2026;${kind};Visa;${installments};${fmtFixed(gross, 2)};${fmtFixed(fee, 2)};${fmtFixed(gross - fee, 2)};Aprovada`;
    rows.push(row.replaceAll(".", ","));
  };
  for (let d = 1; d <= 10; d++) {
    sale(d, "Débito", 1, 1500, 1.89);
    sale(d, "Crédito", 1, 2000, 3.79);
    sale(d + 10, "Crédito parcelado", 3, 1000, 8.5);
    sale(d + 10, "Pix", 1, 500, 0.99);
  }
  for (let d = 21; d <= 25; d++) sale(d, "Crédito parcelado", 10, 1000, 12.5);
  return new Uint8Array(Buffer.from(rows.join("\n"), "utf-8"));
}

describe("jornada", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await Harness.create();
  });

  const byKind = (kind: string) => h.q((s) => s.first(Opportunity, "kind = ?", kind)!);

  async function analyzeStatement(): Promise<[string, Opportunity, Opportunity]> {
    await activate(h);
    expect(textsTo(await h.send(CLIENT_WA, "", { data: cardStatement(), filename: "vendas-stone-outubro.csv" }), CLIENT_WA)).toContain("✅");
    h.advance({ seconds: 60 });
    await h.tick();
    const report = textsTo(h.outbox(), CLIENT_WA);
    return [report, byKind("troca_maquininha"), byKind("mdr")];
  }

  it("extrato grande recebe oferta de troca e o cliente escolhe um caminho", async () => {
    const [report, sw, mdr0] = await analyzeStatement();
    expect(sw.status).toBe(OpportunityStatus.ESTIMATED); // imediata: o próprio cliente contrata
    expect(mdr0.status).toBe(OpportunityStatus.IN_VALIDATION); // negociar depende da equipe
    expect(sw.evidence.exclusivo).toBe("maquininha:stone");
    expect(mdr0.evidence.exclusivo).toBe("maquininha:stone");
    expect(ONE_DAY).toContain(sw.evidence.oferta);
    expect(sw.evidence.prazo_cliente).toBe(1);
    expect(sw.monthly_saving).toBeGreaterThan(500);
    expect(sw.baseline.custo_mensal).toBeCloseTo(2566.0, 6);
    expect(report).toContain(sw.code);
    expect(report).toContain("dois caminhos");

    const detail = textsTo(await h.send(CLIENT_WA, `DETALHES ${sw.code}`), CLIENT_WA);
    expect(detail).toContain("Faixa da oferta");
    expect(detail).toContain("Custo total: R$ 2.566,00/mês hoje");
    expect(detail).toContain("conferida em");

    const out = await h.send(CLIENT_WA, `APROVO ${sw.code}`);
    expect(textsTo(out, CLIENT_WA)).toContain(`${mdr0.code} (`);
    expect(textsTo(out, CLIENT_WA)).toContain("saiu da lista");
    expect(textsTo(out, ADMIN)).toContain("Descartadas (caminho alternativo)");
    const mdr = h.q((s) => s.get(Opportunity, mdr0.id)!);
    expect(mdr.status).toBe(OpportunityStatus.DISCARDED);
    expect(mdr.validation_note).toContain(sw.code);
  });

  it("APROVO TODAS fica só com o caminho melhor", async () => {
    const [, sw, mdr] = await analyzeStatement();
    await h.send(ADMIN, `/proposta ${mdr.code} debito=1,85 vista=3,75 2a6=8,4 7a12=12,4 Stone só baixou um pouco`);
    expect(h.q((s) => s.get(Opportunity, mdr.id)!).status).toBe(OpportunityStatus.VALIDATED);
    const out = await h.send(CLIENT_WA, "APROVO TODAS");
    expect(textsTo(out, CLIENT_WA)).toContain(sw.code);
    expect(textsTo(out, CLIENT_WA)).toContain("saiu da lista");
    const status = h.q((s) => Object.fromEntries(s.all(Opportunity).map((o) => [o.kind, o.status])));
    expect(status.troca_maquininha).toBe(OpportunityStatus.APPROVED);
    expect(status.mdr).toBe(OpportunityStatus.DISCARDED);
  });

  it("comandos da equipe para as ofertas", async () => {
    await analyzeStatement();
    const adminSays = async (text: string) => textsTo(await h.send(ADMIN, text), ADMIN);
    const catalog = await adminSays("/ofertas");
    expect(catalog).toContain("infinitepay-1-dia");
    expect(catalog).toContain("mercadopago-point-na-hora");
    expect(catalog).toContain("conferida em 03/12/2026");

    const comparison = await adminSays(`/ofertas ${CNPJ_DIGITS}`);
    expect(comparison).toContain("*Stone*: R$ 50.000,00/mês em cartão");
    expect(comparison).toContain("paga mais devagar que hoje"); // o plano de 30 dias aparece só para a equipe

    const detail = await adminSays("/oferta infinitepay-1-dia");
    expect(detail).toContain("até R$ 20 mil/mês: débito 1,37%");
    expect(detail).toContain("https://www.infinitepay.io/taxas");

    const term = await adminSays(`/ofertas ${CNPJ_DIGITS} prazo 30`);
    expect(term).toContain("crédito em 30 dias");
    expect(term).toContain("A análise mudou");
    expect(h.q((s) => s.first(Client)!.profile.prazo_recebimento)).toBe(30);
    let sw = byKind("troca_maquininha");
    expect(sw.evidence.oferta).toBe("infinitepay-sem-antecipacao");
    expect(sw.evidence.prazo_cliente).toBe(30);
    await h.send(ADMIN, `/ofertas ${CNPJ_DIGITS} prazo auto`);
    expect(h.q((s) => s.first(Client)!.profile)).not.toHaveProperty("prazo_recebimento");
    sw = byKind("troca_maquininha");
    expect(ONE_DAY).toContain(sw.evidence.oferta);

    expect(await adminSays("/oferta infinitepay-na-hora off")).toContain("desligada");
    expect(h.q((s) => offerCatalog.offersForAnalysis(s, h.sv.today()).map((o) => o.id))).not.toContain("infinitepay-na-hora");

    const added = await adminSays("/oferta nova stone-parceria 1 debito=0,9 vista=2,5 2a6=4 7a12=6 Stone, Parceria Automine");
    expect(added).toContain("Oferta stone-parceria registrada");
    const row = h.q((s) => s.get(Offer, "stone-parceria")!);
    expect([row.source, row.provider, row.plan, row.settlement_days]).toEqual(["equipe", "Stone", "Parceria Automine", 1]);
    expect(await adminSays("/ofertas")).toContain("da equipe");
    await h.send(ADMIN, `/reanalisar ${CNPJ_DIGITS}`);
    sw = byKind("troca_maquininha");
    expect(sw.evidence.oferta).toBe("stone-parceria");
    expect(sw.title).toBe("Mudar de plano na Stone");
    expect(sw.description).toContain("proposta que a Automine obteve");

    expect(await adminSays("/oferta nova infinitepay-1-dia 1 debito=1 vista=2 2a6=3 7a12=4 X, Y")).toContain("oferta do pacote");
    expect(await adminSays("/oferta nova outra-x 1 debito=1 X, Y")).toContain("Faltam as taxas de: Crédito à vista");
  });

  it("quem já vende com a Ton não recebe a tabela de clientes novos da Ton", async () => {
    await activate(h);
    await h.send(CLIENT_WA, "", { data: cardStatement(), filename: "vendas-ton-outubro.csv" });
    h.advance({ seconds: 60 });
    await h.tick();
    const sw = byKind("troca_maquininha");
    expect(sw.evidence.exclusivo).toBe("maquininha:ton");
    expect(sw.evidence.oferta.startsWith("ton-")).toBe(false);
    expect(sw.evidence.alternativas.some((a: J) => a.oferta.startsWith("ton-"))).toBe(false);

    const comparison = textsTo(await h.send(ADMIN, `/ofertas ${CNPJ_DIGITS}`), ADMIN);
    expect(comparison).toContain("*Ton*: R$ 50.000,00/mês em cartão");
    expect(comparison).toContain("⚠️ só para clientes novos da Ton"); // a equipe vê; o cliente não recebe
    expect(textsTo(await h.send(ADMIN, "/oferta ton-1-dia"), ADMIN)).toContain("Só para clientes novos da Ton");
  });

  it("tabelas de ofertas vencem e a equipe é lembrada", async () => {
    // tabelas do pacote conferidas em 03/12/2026 valem 120 dias: até 02/04/2027
    h.goto("2027-03-29");
    await h.tick();
    expect(textsTo(h.outbox(), ADMIN)).toContain("A tabela da oferta infinitepay-1-dia (InfinitePay) vale até 02/04/2027");
    h.goto("2027-03-30");
    await h.tick();
    expect(textsTo(h.outbox(), ADMIN)).not.toContain("vale até"); // um aviso só antes do vencimento

    h.goto("2027-04-05");
    await h.tick();
    expect(textsTo(h.outbox(), ADMIN)).toContain("valeu até 02/04/2027 e saiu das comparações");
    h.q((s) => {
      expect(offerCatalog.offersForAnalysis(s, h.sv.today())).toEqual([]);
      expect(teamTodo(h.sv, s).some((line) => line.includes("tabela vencida"))).toBe(true);
    });

    expect(textsTo(await h.send(ADMIN, "/oferta infinitepay-1-dia ok"), ADMIN)).toContain("conferida hoje");
    expect(h.q((s) => offerCatalog.offersForAnalysis(s, h.sv.today()).map((o) => o.id))).toEqual(["infinitepay-1-dia"]);
  });
});
