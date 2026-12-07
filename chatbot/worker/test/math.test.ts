/**
 * Conferência da matemática: leitura dos documentos, Simples Nacional, Fator R, maquininhas, comissão, PIX e dias úteis.
 *
 * Cada valor esperado foi calculado à mão a partir da lei ou do documento de exemplo (memória de cálculo nos comentários),
 * e não copiado de uma execução: estes testes conferem a conta, não só a igualdade com a versão anterior.
 */
import { describe, expect, it } from "vitest";
import * as commission from "../src/analysis/commission";
import * as payments from "../src/analysis/payments";
import type { Profile } from "../src/analysis/profile";
import * as simples from "../src/analysis/simples";
import * as tax from "../src/analysis/tax";
import { addBusinessDays, competenceDueDate, isBusinessDay, nthBusinessDay } from "../src/calendar";
import * as extractors from "../src/documents/extractors";
import { isNfe, parseNfe } from "../src/documents/nfe";
import { parseAcquirerStatement, parseOfx, readRows } from "../src/documents/tables";
import { brCode, crc16 } from "../src/pix";
import { Refs } from "../src/references";
import { pyRound } from "../src/util";
import { fixture, fixtureText } from "./support/harness";

const refs = new Refs({}); // valores padrão de references.DEFAULTS

function near(actual: number, expected: number, tol = 1e-6 * Math.max(1, Math.abs(expected))): void {
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected}`).toBeLessThanOrEqual(tol);
}

// --------------------------------------------------------------- leitura dos documentos (sem IA)
describe("leitura dos documentos", () => {
  it("PGDAS-D", () => {
    const text = fixtureText("pgdas_2026_10.txt");
    expect(extractors.classify(text, "pgdas.pdf")[0]).toBe("pgdas");
    const [x, conf] = extractors.extractPgdas(text);
    expect(conf).toBe(1.0);
    expect([x.competencia, x.rpa, x.rbt12]).toEqual(["2026-10", 85_000, 910_000]);
    expect(x.anexos).toEqual({ I: 85_000 });
    // o DAS declarado bate com a fórmula da LC 123: (910.000 × 10,70% − 22.500) ÷ 910.000 = 8,2275% de 85.000
    near(x.valor_das, simples.valorDas("I", x.rbt12, x.rpa), 0.05);
  });

  it("DAS pago com multa", () => {
    const [x] = extractors.extractDas(fixtureText("das_2026_10.txt"));
    expect(x.competencia).toBe("2026-10");
    expect(x.pago).toBe(true);
    expect([x.principal, x.multa, x.juros, x.valor]).toEqual([6993.38, 69.93, 0.0, 7063.31]);
    expect([x.vencimento, x.data_pagamento]).toEqual(["2026-11-20", "2026-11-25"]);
  });

  it("conta de energia", () => {
    const text = fixtureText("energia_2026_10.txt");
    expect(extractors.classify(text, "conta.pdf")[0]).toBe("conta_energia");
    const [x] = extractors.extractEnergy(text);
    expect([x.distribuidora, x.grupo, x.competencia]).toEqual(["Enel", "B", "2026-10"]);
    expect([x.total, x.consumo_kwh, x.reativo_rs, x.multa_juros_rs]).toEqual([1653.18, 1850.0, 86.4, 34.38]);
  });

  it("extrato da maquininha: taxas efetivas", async () => {
    const rows = await readRows(fixture("maquininha_stone.csv"), "maquininha_stone.csv");
    const x = parseAcquirerStatement(rows, "stone")!;
    expect(x.adquirente).toBe("Stone");
    expect(x.transacoes).toBe(7);
    const rates = Object.fromEntries(Object.entries(payments.effectiveRates(x.modalidades)).map(([k, v]) => [k, pyRound(v, 2)]));
    // taxa efetiva = taxa cobrada ÷ bruto: 6,84 ÷ 360 = 1,90%; 26,95 ÷ 770 = 3,50%; 40,50 ÷ 900 = 4,50% ...
    expect(rates).toEqual({ debito: 1.9, credito_vista: 3.5, credito_2a6: 4.5, credito_7a12: 5.5, pix: 0.75 });
  });

  it("OFX: tarifas e juros do banco", () => {
    const text = new TextDecoder("latin1").decode(fixture("banco.ofx"));
    const x = parseOfx(text, "banco.ofx")!;
    expect(x.banco).toBe("Itaú");
    near(x.tarifas, 89.9 + 12.5);
    expect(x.juros).toBe(45.32);
  });

  it("NF-e de compra", () => {
    const data = fixture("nfe_compra.xml");
    expect(isNfe(data)).toBe(true);
    const x = parseNfe(data, "11222333000181");
    expect(x.tipo).toBe("entrada");
    expect(x.emitente.cnpj).toBe("99888777000166");
    expect(x.valor_total).toBe(1590.0);
    expect(x.itens).toHaveLength(2);
    const item = x.itens[0]!;
    expect([item.ncm, item.quantidade, item.valor_unitario, item.csosn]).toEqual(["30049099", 100.0, 10.0, "500"]);
  });
});

// --------------------------------------------------------------- Simples Nacional (LC 123/2006, redação LC 155/2016)
describe("Simples Nacional", () => {
  it.each([
    ["I", 150_000, 4.0], // 1ª faixa: alíquota nominal
    ["I", 360_000, 5.65], // (360.000 × 7,30% − 5.940) ÷ 360.000
    ["III", 600_000, 10.56], // (600.000 × 13,50% − 17.640) ÷ 600.000
    ["V", 600_000, 17.85], // (600.000 × 19,50% − 9.900) ÷ 600.000
    ["I", 4_000_000, 9.55], // (4.000.000 × 19% − 378.000) ÷ 4.000.000
  ] as const)("alíquota efetiva: Anexo %s, RBT12 %d → %d%%", (anexo, rbt12, expected) => {
    near(simples.aliquotaEfetiva(anexo, rbt12), expected, 0.005);
  });

  const profile = (fs12: number) =>
    ({ tax: { pgdas: { "2026-10": { anexos: { V: 50_000 }, rpa: 50_000, rbt12: 600_000, fs12 } }, payroll: {} } }) as unknown as Profile;

  it("Fator R: economia de sair do Anexo V", () => {
    // Serviço no Anexo V, receita 12 meses R$ 600 mil, folha 12 meses R$ 120 mil → Fator R 20% (< 28%)
    const f = tax.fatorR(profile(120_000), refs)!;
    // DAS Anexo V: 17,85% × 50.000 = 8.925,00 | Anexo III: 10,56% × 50.000 = 5.280,00
    // pró-labore extra: (28% × 600.000 − 120.000) ÷ 12 × 1,01 = 4.040,00; custo 38,5% = 1.555,40
    // economia: 8.925,00 − 5.280,00 − 1.555,40 = 2.089,60
    expect(f).not.toBeNull();
    near(f.monthly, 2089.6, 0.01);
    expect(f.immediate).toBe(true);
    expect(f.requires_human).toBe(false);
  });

  it("Fator R já acima de 28%: nada a fazer", () => {
    expect(tax.fatorR(profile(180_000), refs)).toBeNull();
  });
});

// --------------------------------------------------------------- maquininhas
describe("maquininhas", () => {
  it("economia mensal da troca de taxas", () => {
    const mods = { debito: { bruto: 30_000, taxa: 570 }, credito_vista: { bruto: 60_000, taxa: 2_100 } };
    const current = payments.effectiveRates(mods); // 1,90% e 3,50%
    const [total, lines] = payments.compareRates(mods, 3, current, { debito: 1.09, credito_vista: 2.69 });
    // débito: 10.000/mês × 0,81 p.p. = 81,00 | crédito: 20.000/mês × 0,81 p.p. = 162,00
    near(total, 243.0);
    expect(lines).toHaveLength(2);
  });

  it("proposta pior que a taxa atual não conta", () => {
    const mods = { debito: { bruto: 30_000, taxa: 300 } }; // 1,00%
    expect(payments.compareRates(mods, 3, payments.effectiveRates(mods), { debito: 1.09 })[0]).toBe(0);
  });
});

// --------------------------------------------------------------- comissão da Automine
describe("comissão da Automine", () => {
  it("percentual fixo do plano", () => {
    expect(commission.commissionOn(1_000, "plano", "bronze")).toBe(150);
    expect(commission.commissionOn(1_000, "plano", "prata")).toBe(250);
    expect(commission.commissionOn(1_000, "plano", "ouro")).toBe(300);
    expect(commission.netGain(1_000, "plano", "prata")).toBe(750);
  });

  it("tabela progressiva usa faixas marginais", () => {
    // 20% até 100 mil, 15% até 500 mil, 10% acima — faixas marginais sobre o acumulado
    expect(commission.progressiveCommission(150_000)).toBe(20_000 + 7_500);
    expect(commission.progressiveCommission(600_000)).toBe(20_000 + 60_000 + 10_000);
    // 50 mil novos sobre 80 mil já acumulados: 20 mil a 20% + 30 mil a 15%
    expect(commission.commissionOn(50_000, "progressiva", null, 80_000)).toBe(4_000 + 4_500);
  });
});

// --------------------------------------------------------------- PIX copia e cola
describe("PIX copia e cola", () => {
  it("CRC igual ao do exemplo do Banco Central", () => {
    // exemplo do Manual de Padrões para Iniciação do Pix (Banco Central)
    const payload =
      "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000" +
      "5204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***6304";
    expect(crc16(payload)).toBe("1D3D");
  });

  it("campos do código", () => {
    const code = brCode("vendas@automine.com.br", "Automine Intermediação", "São Paulo", 1234.5, "FAT-2027-000001");
    expect(code.startsWith("000201")).toBe(true);
    for (const part of ["br.gov.bcb.pix", "5802BR", "54071234.50", "FAT2027000001", "AUTOMINE INTERMEDIACAO"]) expect(code).toContain(part);
    expect(code.slice(-4)).toBe(crc16(code.slice(0, -4)));
  });
});

// --------------------------------------------------------------- dias úteis (prazos do contrato e das obrigações)
it("dias úteis", () => {
  expect(nthBusinessDay(2027, 1, 5)).toBe("2027-01-08"); // 1º/jan feriado; 4 a 8 de janeiro
  expect(competenceDueDate("2026-12", 5)).toBe("2027-01-08"); // documentos de dezembro: 5º dia útil de janeiro
  expect(isBusinessDay("2026-11-20")).toBe(false); // Consciência Negra, feriado nacional desde 2024
  expect(addBusinessDays("2026-11-19", 1)).toBe("2026-11-23");
});
