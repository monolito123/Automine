/** Página do contrato no site e PDF de modelo: o mesmo texto das cláusulas, com os valores genéricos preenchidos. */
import { describe, expect, it } from "vitest";
import { PLANS } from "../src/analysis/commission";
import { SECTIONS, TITLE, VERSION } from "../src/contracts/clauses";
import { exampleContractPdf, PDF_NAME, renderContractPage } from "../src/contracts/page";
import { escapeHtml } from "../src/contracts/terms";
import { testSettings } from "./support/harness";

const settings = testSettings({ COMPANY_WHATSAPP: "5511911468446", COMPANY_EMAIL: "vendas@automine.com.br" });

describe("página do contrato", () => {
  const html = renderContractPage(settings);

  it("todas as seções e cláusulas, sem marcação por preencher", () => {
    expect(html).toContain(`<h1>${escapeHtml(TITLE)}</h1>`);
    expect(html).toContain(`Contrato v${VERSION} · remuneração só por êxito`);
    SECTIONS.forEach((s, i) => {
      expect(html).toContain(`<article class="ct-clause" id="${s.id}"`);
      expect(html).toContain(`<span>${i + 1}.</span> ${escapeHtml(s.titulo)}`);
      expect(html).toContain(`id="c${i + 1}-${s.clausulas.length}"`); // a última cláusula da seção tem âncora
    });
    expect(html).not.toMatch(/\{\{|\}\}|\{%/);
    expect(html).toContain("AM-AAAA-NNNNNN"); // código genérico no lugar do código de cada cliente
  });

  it("planos, simulador e contatos", () => {
    for (const p of Object.values(PLANS)) expect(html).toContain(`${p.nome} · ${p.taxa}%`);
    expect(html).toContain("Progressiva: 20% até R$ 100.000, 15% até R$ 500.000, 10% acima de economia acumulada");
    expect(html).toContain("var PROG = [[100000, 20], [500000, 15], [Infinity, 10]];");
    expect(html).toContain(`max="${settings.capture_months}" value="12"`); // período do simulador: até os meses de captura
    expect(html).toContain("https://wa.me/5511911468446?text=Ol%C3%A1%2C%20Automine%21%20Li%20o%20contrato");
    expect(html).toContain('href="mailto:vendas@automine.com.br?subject=Contrato%20Automine"');
    expect(html).toContain("O contrato em 8 números");
  });

  it("link do PDF de modelo só quando ele é gerado", () => {
    expect(html).toContain(`href="${PDF_NAME}" download`);
    expect(renderContractPage(settings, null)).not.toContain("download");
  });
});

it("PDF de modelo com dados fictícios", async () => {
  const pdf = await exampleContractPdf(settings, "2026-12-04");
  const text = Buffer.from(pdf).toString("latin1");
  expect(text.startsWith("%PDF-")).toBe(true);
  expect(text).toMatch(/AUTOMINE-CONTRATO:AM-MODELO:[0-9a-f]{64}/); // marca do contrato nos metadados
  expect(pdf.length).toBeGreaterThan(20_000);
});
