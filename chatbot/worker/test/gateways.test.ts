/**
 * Gateways online e boleto: venda pela internet não vira sugestão de maquininha, tem taxas-alvo próprias e a tarifa
 * de cada boleto pago é comparada com a referência.
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as engine from "../src/analysis/engine";
import type { Finding } from "../src/analysis/findings";
import { measure } from "../src/analysis/measurement";
import * as payments from "../src/analysis/payments";
import { create } from "../src/db/orm";
import { extractAcquirerText } from "../src/documents/extractors";
import * as tables from "../src/documents/tables";
import { Client, ClientStatus, Document, Opportunity, OpportunityStatus } from "../src/models";
import { Refs } from "../src/references";
import { dateOf, fmtDate, type DateStr } from "../src/timeutil";
import { fmtFixed } from "../src/util";
import { ADMIN, Harness, textsTo } from "./support/harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

const CNPJ = "11444777000161";
const OCTOBER: DateStr[] = Array.from({ length: 31 }, (_, i) => dateOf(2026, 10, i + 1));
const RECEIVED: DateStr = "2026-11-05"; // outubro já tinha acabado: o extrato do mês conta inteiro

const money = (value: number) => fmtFixed(value, 2).replace(".", ",");
const row = (d: DateStr, ...cells: string[]) => [fmtDate(d), ...cells];

function near(actual: number, expected: number, tol = 1e-6 * Math.max(1, Math.abs(expected))): void {
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected}`).toBeLessThanOrEqual(tol);
}

function sale(d: DateStr, channel: string, kind: string, installments: number, gross: number, fee: number, status = "Aprovado"): string[] {
  return row(d, channel, kind, String(installments), money(gross), money(fee), money(gross - fee), status);
}

/**
 * Outubro no Mercado Pago: maquininha Point, link de pagamento e boletos no mesmo arquivo.
 *
 * Point: R$ 100 no débito a 1,99% e R$ 200 no crédito a 4,99%, todo dia (R$ 3.100 + R$ 6.200 no mês).
 * Link de pagamento: R$ 300 no crédito à vista a 4,98% em 10 dias e R$ 600 em 3x a 6,99% em 5 dias.
 * Boletos (checkout): 20 pagos de R$ 150 a R$ 3,49 cada; um vencido e um aguardando não contam.
 * PIX sem canal na linha: fica com o canal da maioria (a maquininha).
 */
function mercadoPago(): string[][] {
  const rows = [["Data da venda", "Canal de venda", "Meio de pagamento", "Parcelas", "Valor bruto", "Tarifa", "Valor líquido", "Status"]];
  for (const d of OCTOBER) {
    rows.push(sale(d, "Point", "Cartão de débito", 1, 100.0, 1.99));
    rows.push(sale(d, "Point", "Cartão de crédito", 1, 200.0, 9.98));
  }
  for (const d of OCTOBER.slice(0, 10)) rows.push(sale(d, "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94));
  for (const d of OCTOBER.slice(10, 15)) rows.push(sale(d, "Link de pagamento", "Cartão de crédito", 3, 600.0, 41.94));
  for (const d of OCTOBER.slice(0, 20)) rows.push(sale(d, "Checkout", "Boleto", 1, 150.0, 3.49));
  rows.push(sale(OCTOBER[20]!, "Checkout", "Boleto", 1, 150.0, 0.0, "Vencido"));
  rows.push(sale(OCTOBER[21]!, "Checkout", "Boleto", 1, 150.0, 0.0, "Aguardando pagamento"));
  rows.push(sale(OCTOBER[22]!, "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94, "Reembolsado"));
  for (const d of OCTOBER.slice(0, 4)) rows.push(sale(d, "", "Pix", 1, 50.0, 0.0));
  return rows;
}

/**
 * Outubro no Asaas (só online): 40 vendas de R$ 200 no cartão a 4,99%, 10 PIX de R$ 100 a R$ 1,99 e 30 boletos
 * de R$ 150 a R$ 3,49; um boleto vencido e um aguardando pagamento ficam fora.
 */
function asaas(): string[][] {
  const rows = [["Data", "Forma de pagamento", "Parcelas", "Valor", "Taxa", "Valor líquido", "Situação"]];
  for (let i = 0; i < 40; i++) rows.push(row(OCTOBER[i % 31]!, "Cartão de Crédito", "1", "200,00", "9,98", "190,02", "Confirmado"));
  for (const d of OCTOBER.slice(0, 10)) rows.push(row(d, "Pix", "1", "100,00", "1,99", "98,01", "Recebido"));
  for (let i = 0; i < 30; i++) rows.push(row(OCTOBER[i]!, "Boleto Bancário", "1", "150,00", "3,49", "146,51", "Recebido"));
  rows.push(row(OCTOBER[30]!, "Boleto Bancário", "1", "150,00", "", "", "Vencido"));
  rows.push(row(OCTOBER[30]!, "Boleto Bancário", "1", "150,00", "", "", "Aguardando pagamento"));
  return rows;
}

const parse = (rows: string[][], hint: string): J => tables.parseAcquirerStatement(rows, hint)!;

// --------------------------------------------------------------------------- leitura do extrato

describe("leitura do extrato", () => {
  it("um arquivo com maquininha e venda online vira duas adquirentes", () => {
    const x = parse(mercadoPago(), "relatorio mercado pago outubro.csv");
    expect([x.adquirente, x.canal]).toEqual(["Mercado Pago", "presencial"]);
    const mods = x.modalidades;
    expect(mods.debito).toEqual({ bruto: 3100.0, taxa: 61.69, qtd: 31 });
    expect(mods.credito_vista.bruto).toBe(6200.0);
    expect(mods.pix).toEqual({ bruto: 200.0, taxa: 0.0, qtd: 4 }); // PIX sem canal: o da maioria das vendas
    expect(mods).not.toHaveProperty("boleto");
    expect(mods).not.toHaveProperty("credito_2a6");

    const online = x.online;
    expect([online.adquirente, online.canal]).toEqual(["Mercado Pago (online)", "online"]);
    expect(online.modalidades.credito_vista).toEqual({ bruto: 3000.0, taxa: 149.4, qtd: 10 }); // o reembolso sai
    expect(online.modalidades.credito_2a6).toEqual({ bruto: 3000.0, taxa: 209.7, qtd: 5 });
    expect(online.modalidades.boleto).toEqual({ bruto: 3000.0, taxa: 69.8, qtd: 20 }); // vencido e aguardando saem
    // o arquivo cobre outubro inteiro para os dois canais, mesmo que a venda online pare no dia 20
    expect(x.por_mes["2026-10"].dias).toEqual([1, 31]);
    expect(online.por_mes["2026-10"].dias).toEqual([1, 31]);
    expect(online.periodo_inicio).toBe("2026-10-01");
    expect(online.periodo_fim).toBe("2026-10-31");
  });

  it("poucas linhas com o canal trocado ficam com o canal principal", () => {
    const rows = mercadoPago().filter((r) => r[1] === "Canal de venda" || r[1] === "Point");
    rows.push(sale(OCTOBER[3]!, "Link de pagamento", "Cartão de crédito", 1, 300.0, 14.94));
    const x = parse(rows, "mercado pago");
    expect(x).not.toHaveProperty("online");
    expect(x.canal).toBe("presencial");
    expect(x.modalidades.credito_vista.bruto).toBe(6500.0); // a venda ficou no total, só não virou outro gateway
  });

  it("linhas sem canal são da maquininha, a não ser que quase todo o arquivo seja online", () => {
    const rows = [["Data da venda", "Produto", "Parcelas", "Valor bruto", "Valor da taxa", "Status"]];
    for (const d of OCTOBER) rows.push(row(d, "Crédito", "1", "200,00", "7,98", "Aprovada")); // maquininha: só "Crédito"
    for (const d of OCTOBER.slice(0, 5)) rows.push(row(d, "Link de pagamento - Crédito", "1", "300,00", "14,94", "Aprovada"));
    const x = parse(rows, "extrato stone");
    expect(x.modalidades.credito_vista.qtd).toBe(31);
    expect(x.online.modalidades.credito_vista.qtd).toBe(5);
    const checkout = [rows[0]!, ...rows.slice(32), ...OCTOBER.slice(0, 2).map((d) => row(d, "Pix", "1", "50,00", "0,50", "Aprovada"))];
    const y = parse(checkout, "extrato stone"); // relatório só do link: o PIX também é online
    expect([y.adquirente, y.canal]).toEqual(["Stone (online)", "online"]);
    expect(y.modalidades.pix.qtd).toBe(2);
  });

  it("gateway só online, com boletos", () => {
    const x = parse(asaas(), "extrato asaas.xlsx");
    expect([x.adquirente, x.canal]).toEqual(["Asaas", "online"]);
    expect(x).not.toHaveProperty("online");
    expect(x.modalidades.boleto).toEqual({ bruto: 4500.0, taxa: 104.7, qtd: 30 });
    near(x.modalidades.pix.taxa, 19.9);
    // gateway desconhecido, mas o nome do arquivo diz que é loja virtual
    const y = parse(asaas(), "vendas da loja virtual.csv");
    expect([y.adquirente, y.canal]).toEqual(["Gateway online", "online"]);
  });

  it("nomes curtos de marcas só contam como palavra inteira", () => {
    expect(tables.detectBrand("Credenciamento do Frederico", tables.ACQUIRERS)).toBeNull(); // antes: "Rede"
    expect(tables.detectBrand("Decoração verificada", tables.ACQUIRERS)).toBeNull(); // antes: "Vero"
    expect(tables.detectBrand("Extrato Rede - vendas", tables.ACQUIRERS)).toBe("Rede");
    expect(tables.detectBrand("vendas_stone_out.csv", tables.ACQUIRERS)).toBe("Stone");
    expect(tables.detectBrand("Internet banking", tables.BANKS)).toBeNull();
    expect(tables.detectBrand("Banco Inter S.A.", tables.BANKS)).toBe("Inter");
  });

  it("canal do resumo em PDF", () => {
    const mixed =
      "Mercado Pago - resumo de vendas de outubro\nVendas na maquininha Point e por link de pagamento\n" +
      "Débito R$ 3.100,00 R$ 61,69\nCrédito à vista R$ 9.200,00 R$ 459,08\nBoleto R$ 3.000,00 R$ 69,80\n";
    const [data] = extractAcquirerText(mixed);
    expect(data.adquirente).toBe("Mercado Pago");
    expect(data.misto).toBe(true);
    expect(data.modalidades.boleto.qtd).toBe(0); // a linha do resumo não diz quantos boletos foram pagos
    const [online] = extractAcquirerText("Asaas\nCobranças recebidas\nPix R$ 1.000,00 R$ 19,90\nCartão de crédito R$ 8.000,00 R$ 399,20\n");
    expect([online.adquirente, online.canal]).toEqual(["Asaas", "online"]);
    expect(online).not.toHaveProperty("misto");
  });
});

// --------------------------------------------------------------------------- análise e medição

describe("análise e medição", () => {
  let h: Harness;
  let clientId: number;
  beforeEach(async () => {
    h = await Harness.create();
    clientId = h.q((s) => {
      const c = s.add(
        create(Client, {
          cnpj: CNPJ, razao_social: "LOJA BOA LTDA", status: ClientStatus.ACTIVE, regime: "simples", uf: "SP", fronts: [], profile: {},
          company_data: {},
        }),
      );
      s.flush();
      return c.id;
    });
  });

  function add(x: J, received: DateStr = RECEIVED): void {
    h.q((s) => {
      const n = s.count(Document);
      s.add(
        create(Document, {
          client_id: clientId, kind: "extrato_maquininha", status: "processado", extracted: x, filename: `${n}.csv`, mime: "text/csv",
          size: 1, sha256: String(n).padStart(64, "0"), storage_path: "-", source: "teste", created_at: Date.parse(`${received}T15:00:00Z`),
        }),
      );
    });
  }

  const profile = (): J => h.q((s) => engine.buildProfile(s, s.get(Client, clientId)!, "2026-12-02"));

  /** Economias por adquirente, pelo fim da chave: {"mercado_pago_(online)": {tipo: economia}}. */
  function findings(): Record<string, Record<string, Finding>> {
    const found = h.q((s) => payments.analyze(engine.buildProfile(s, s.get(Client, clientId)!, "2026-12-02"), new Refs(s)));
    const out: Record<string, Record<string, Finding>> = {};
    for (const f of found) (out[f.key.split(":").at(-1)!] ??= {})[f.kind] = f;
    return out;
  }

  const ref = (dotted: string) => h.q((s) => new Refs(s).call(dotted));

  it("venda online é negociada com as taxas-alvo de gateway e nunca trocada por maquininha", () => {
    add(parse(asaas(), "extrato asaas.csv"));
    const acq = profile().payments.acquirers.Asaas;
    expect(acq.canal).toBe("online");
    expect(acq.months).toBe(1.0);
    const f = findings().asaas!;
    expect(f).not.toHaveProperty("troca_maquininha"); // quem vende online não troca o gateway por maquininha

    const mdr = f.mdr!;
    const targetCard = ref("taxa_alvo_online.credito_vista");
    const targetPix = ref("taxa_alvo_online.pix");
    near(mdr.monthly, (8000.0 * (4.99 - targetCard)) / 100 + (1000.0 * (1.99 - targetPix)) / 100, 0.01);
    expect(mdr.title).toBe("Reduzir as taxas das vendas online (Asaas)");
    expect(mdr.actions[0]).toContain("gateway");
    expect(mdr.baseline.taxas).not.toHaveProperty("boleto");

    const boleto = f.boleto!;
    near(boleto.monthly, 30 * (3.49 - ref("bancos.custo_boleto")), 0.01);
    expect(boleto.title).toBe("Pagar menos por boleto (Asaas)");
    expect(boleto.requires_human).toBe(true);
    expect(boleto.calculation).toContain("Tarifa de hoje: R$ 104,70 ÷ 30 boletos = R$ 3,49 por boleto");
    expect(boleto.baseline).toEqual({ custo_boleto: 3.49, adquirente: "Asaas", boletos_mes: 30.0 });

    const pix = f.pix!;
    expect(pix.title).toBe("Levar parte das vendas online para o PIX");
    expect(pix.actions[0]).toContain("checkout");
  });

  it("arquivo misto compara só as vendas da maquininha com ofertas de maquininha", () => {
    add(parse(mercadoPago(), "mercado pago"));
    const f = findings();
    const machine = f.mercado_pago!;
    const web = f["mercado_pago_(online)"]!;
    expect(machine.troca_maquininha!.calculation[0]).toContain("você vende R$ 9.300,00/mês em cartão"); // só a Point
    expect(web).not.toHaveProperty("troca_maquininha");
    expect(web.mdr!.title).toBe("Reduzir as taxas das vendas online (Mercado Pago)");
    expect(web.mdr!.key).toBe("pagamentos:mdr:mercado_pago_(online)");
    near(web.boleto!.monthly, 20 * (3.49 - ref("bancos.custo_boleto")), 0.01);
    expect(machine.mdr!.title).toBe("Reduzir as taxas da maquininha (Mercado Pago)");
  });

  it("PDF que mistura os dois canais não recebe sugestão de maquininha", async () => {
    const text =
      "Mercado Pago - resumo de vendas de outubro\nVendas na maquininha Point e por link de pagamento\n" +
      "Débito R$ 3.100,00 R$ 61,69\nCrédito à vista R$ 9.200,00 R$ 459,08\n";
    add(extractAcquirerText(text)[0]);
    const f = findings().mercado_pago!;
    expect(f).not.toHaveProperty("troca_maquininha"); // negociar continua valendo; trocar fica sem base
    expect(f).toHaveProperty("mdr");
    expect(textsTo(await h.send(ADMIN, `/ofertas ${CNPJ}`), ADMIN)).toContain("mistura maquininha e venda online");
  });

  it("a equipe compara cada canal com as próprias ofertas", async () => {
    add(parse(mercadoPago(), "mercado pago"));
    const reply = textsTo(await h.send(ADMIN, `/ofertas ${CNPJ}`), ADMIN);
    const part = (name: string) => reply.split("\n\n").find((p) => p.startsWith(`*${name}*:`))!;
    const machine = part("Mercado Pago");
    const online = part("Mercado Pago (online)");
    expect(machine).toContain("R$ 9.300,00/mês em cartão");
    expect(machine).not.toContain("Link de pagamento");
    expect(online).toContain("R$ 6.000,00/mês em cartão");
    expect(online).toContain("Mercado Pago (Link de pagamento, recebimento na hora)");
    expect(online).not.toContain("Point");
    const catalog = textsTo(await h.send(ADMIN, "/ofertas"), ADMIN);
    expect(catalog).toContain("mercadopago-link-na-hora — Mercado Pago (Link de pagamento, recebimento na hora) · venda online");
    const rates = textsTo(await h.send(ADMIN, `/taxas ${CNPJ} Mercado Pago (online) vista=3,99`), ADMIN);
    expect(rates).toContain("Taxas contratadas de Mercado Pago (online) registradas");
    expect(h.q((s) => s.get(Client, clientId)!.profile.taxas_contratadas)).toEqual({ "Mercado Pago (online)": { credito_vista: 3.99 } });
  });

  it("a equipe valida a tarifa de boleto que negociou", async () => {
    add(parse(asaas(), "extrato asaas.csv"));
    const code = h.q((s) => {
      engine.runAnalysis(s, s.get(Client, clientId)!, "2026-12-02");
      return s.first(Opportunity, "kind = ?", "boleto")!.code;
    });
    const reply = textsTo(await h.send(ADMIN, `/proposta ${code} boleto=1,79 Asaas baixou a tarifa`), ADMIN);
    expect(reply).toContain(`${code} validada(s): R$ 51,00/mês`);
    const opp = h.q((s) => s.first(Opportunity, "code = ?", code)!);
    expect(opp.status).toBe(OpportunityStatus.VALIDATED);
    near(opp.validated_monthly!, 30 * (3.49 - 1.79), 0.01);
    expect(opp.calculation).toContain("Boleto: R$ 3,49 → R$ 1,79 por boleto × 30,0 boletos/mês = economia de R$ 51,00/mês");
    expect(opp.baseline.custo_boleto).toBe(3.49); // a linha de base continua a de antes da negociação
  });

  it("cada canal é medido nas próprias vendas", () => {
    add(parse(mercadoPago(), "mercado pago"));
    const october = h.q((s) => engine.buildMonths(s, s.get(Client, clientId)!))["2026-10"]!;
    expect(new Set(Object.keys(october.acquirers))).toEqual(new Set(["Mercado Pago", "Mercado Pago (online)"]));
    expect(Object.values(october.acquirers).every((a: J) => a.completo)).toBe(true);

    const online = { adquirente: "Mercado Pago (online)", taxas: { credito_vista: 5.98, credito_2a6: 7.99 } };
    const m = measure("mdr", online, {}, october)!;
    near(m.amount, (3000 * 1.0) / 100 + (3000 * 1.0) / 100); // 1 p.p. a menos em cada, só no link
    expect(m.source).toBe("extrato da Mercado Pago (online)");

    const boleto = measure("boleto", { adquirente: "Mercado Pago (online)", custo_boleto: 4.99 }, {}, october)!;
    near(boleto.amount, 20 * 1.5);
    expect(boleto.lines).toEqual(["Boletos pagos: 20 × (R$ 4,99 → R$ 3,49) = R$ 30,00"]);
    expect(measure("boleto", { adquirente: "Mercado Pago", custo_boleto: 4.99 }, {}, october)).toBeNull();
  });

  /** Venda só online: 40 links de R$ 200 no crédito à vista e 10 PIX de R$ 100, com as tarifas dadas. */
  function gatewayRows(month: DateStr[], cardFee: number, pixFee: number): string[][] {
    const rows = [["Data da venda", "Canal de venda", "Meio de pagamento", "Parcelas", "Valor bruto", "Tarifa", "Valor líquido", "Status"]];
    for (let i = 0; i < 40; i++) rows.push(sale(month[i % month.length]!, "Link de pagamento", "Cartão de crédito", 1, 200.0, cardFee));
    for (const d of month.slice(0, 10)) rows.push(sale(d, "Link de pagamento", "Pix", 1, 100.0, pixFee));
    return rows;
  }

  it("venda online troca para um gateway mais barato e é medida lá", () => {
    const expensive = gatewayRows(OCTOBER, 12.98, 1.99); // crédito a 6,49% e PIX a 1,99%
    expensive[0]![1] = "Origem"; // outro gateway, outro layout: a origem diz que é venda online
    add(parse(expensive, "extrato asaas.csv"));
    const sw = findings().asaas!.troca_maquininha!;
    expect(sw.title).toBe("Trocar o gateway das vendas online (Asaas) pelo Mercado Pago");
    near(sw.monthly, (8000 * (6.49 - 4.98)) / 100 + (1000 * (1.99 - 0.99)) / 100);
    expect(sw.evidence.oferta).toBe("mercadopago-link-na-hora"); // recebe em até 1 dia: os planos de 14 e 30 ficam fora
    expect(sw.evidence.provedor).toBe("Mercado Pago (online)");
    expect(sw.actions[0]!.startsWith("Criar a conta no Mercado Pago em https://www.mercadopago.com.br/")).toBe(true);
    expect(sw.description).toContain("as suas vendas online custariam");

    const november = Array.from({ length: 30 }, (_, i) => dateOf(2026, 11, i + 1));
    add(parse(gatewayRows(november, 9.96, 0.99), "mercado pago novembro.csv"), "2026-12-01");
    const month = h.q((s) => engine.buildMonths(s, s.get(Client, clientId)!))["2026-11"]!;
    const measured = measure("troca_maquininha", sw.baseline, sw.evidence, month)!;
    near(measured.amount, sw.monthly);
    expect(measured.source).toBe("extrato da Mercado Pago (online)");
  });

  it("a equipe registra uma proposta de gateway online sem débito", async () => {
    const reply = textsTo(
      await h.send(ADMIN, "/oferta nova gw-parceiro 1 online vista=3,49 2a6=5,2 7a12=7,9 pix=0,8 Gateway X, parceria Automine"),
      ADMIN,
    );
    expect(reply).toContain("Oferta gw-parceiro registrada: Gateway X (parceria Automine), recebe em 1 dia útil");
    const detail = textsTo(await h.send(ADMIN, "/oferta gw-parceiro"), ADMIN);
    expect(detail).toContain("*gw-parceiro* — Gateway X (parceria Automine) · venda online");
    expect(detail).toContain("faixa única: à vista 3,49% · 2 a 6x 5,20% · 7 a 12x 7,90% · PIX 0,80%");
    expect(detail).not.toContain("débito");
    expect(textsTo(await h.send(ADMIN, "/oferta nova pos-x 1 vista=3 2a6=5 7a12=7 POS X, a"), ADMIN)).toContain("Faltam as taxas de: Débito");
  });
});
