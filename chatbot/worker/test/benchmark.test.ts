/** Comparação anônima de preços de compra entre clientes: anonimato, região, unidade e soma com o melhor preço próprio. */
import { beforeEach, describe, expect, it } from "vitest";
import * as benchmark from "../src/analysis/benchmark";
import * as suppliers from "../src/analysis/suppliers";
import { create } from "../src/db/orm";
import { Client, ClientStatus, Opportunity, OpportunityStatus, PricePoint } from "../src/models";
import { Refs } from "../src/references";
import type { DateStr } from "../src/timeutil";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS } from "./support/journey";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

const TODAY: DateStr = "2026-12-02";
const GTIN = "7891234567895";
const KEY = `gtin:${GTIN}`;
const refs = new Refs({}); // valores padrão

function near(actual: number, expected: number, tol = 1e-6 * Math.max(1, Math.abs(expected))): void {
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected}`).toBeLessThanOrEqual(tol);
}

function bought(price: number, opts: { qty?: number; day?: string; unit?: string } = {}): J {
  return {
    gtin: GTIN, descricao: "DIPIRONA 500MG CX 10", unidade: opts.unit ?? "CX", quantidade: opts.qty ?? 100.0, valor_unitario: price,
    data: opts.day ?? "2026-10-05", fornecedor: "DISTRIBUIDORA FARMA LTDA", fornecedor_cnpj: "99888777000166",
  };
}

function peer(company: number, price: number, opts: { uf?: string; unit?: string; day?: DateStr; supplier?: string; cnpj?: string } = {}): J {
  return {
    client_id: company, unit: opts.unit ?? "cx", unit_price: price, quantity: 50.0, supplier_cnpj: opts.cnpj ?? "98765432000279",
    supplier_name: opts.supplier ?? "ATACADO REGIONAL", uf: opts.uf ?? "SP", issued_on: opts.day ?? "2026-11-10",
  };
}

function run(items: J[], peers: J[], uf = "SP") {
  const found = benchmark.analyze({ today: TODAY, uf, purchase_items: items, peer_prices: { [KEY]: peers } } as J, refs);
  return found[0] ?? null;
}

const threeCompanies = () => [peer(2, 8.0, { supplier: "ATACADO BARATO", cnpj: "11111111000191" }), peer(3, 8.4), peer(3, 8.6), peer(4, 9.0)];

describe("regras", () => {
  it("o cliente vê só a mediana das outras empresas", () => {
    const f = run([bought(10.0)], threeCompanies())!;
    expect(f.kind).toBe("benchmark_compra");
    expect(f.requires_human).toBe(true);
    near(f.monthly, 150.0); // (10,00 − 8,50) × 100 caixas por mês
    expect(f.calculation).toContain(
      "DIPIRONA 500MG CX 10 (cx): você paga R$ 10,00 · mediana de 3 empresas de SP: R$ 8,50 · 100 cx/mês → R$ 150,00/mês",
    );
    expect([...f.calculation, f.description].some((line) => line.includes("ATACADO"))).toBe(false); // fornecedores só para a equipe
    const team = f.evidence.benchmark[0];
    expect(team.mais_baratos[0]).toEqual({ fornecedor: "ATACADO BARATO", cnpj: "11111111000191", preco: 8.0, data: "2026-11-10" });
    expect(f.baseline.itens[KEY]).toEqual({ preco: 10.0, unidade: "cx", descricao: "DIPIRONA 500MG CX 10", qtd_mes: 100.0 });
  });

  it("precisa de pelo menos três outras empresas", () => {
    const two = [peer(2, 8.0), peer(2, 7.0), peer(3, 8.5)]; // várias compras da mesma empresa contam uma vez
    expect(run([bought(10.0)], two)).toBeNull();
    const old = [...threeCompanies().slice(0, 3), peer(4, 9.0, { day: "2026-05-01" })]; // fora da janela de 180 dias
    expect(run([bought(10.0)], old)).toBeNull();
  });

  it("primeiro o mesmo estado, depois o país inteiro", () => {
    const mixed = [...threeCompanies(), peer(5, 4.5, { uf: "RJ" }), peer(6, 4.6, { uf: "RJ" })];
    expect(run([bought(10.0)], mixed)!.calculation[0]).toContain("de SP: R$ 8,50"); // 3 em SP: o RJ fica de fora
    expect(run([bought(10.0)], mixed, "MG")!.calculation[0]).toContain("mediana de 5 empresas do país: R$ 8,00");
  });

  it("outras unidades, outra embalagem e diferenças pequenas ficam de fora", () => {
    expect(run([bought(10.0)], [2, 3, 4].map((c) => peer(c, 1.0, { unit: "un" })))).toBeNull(); // unidade diferente
    expect(run([bought(10.0)], [2, 3, 4].map((c) => peer(c, 3.0)))).toBeNull(); // 70% abaixo: embalagem diferente
    expect(run([bought(10.0)], [2, 3, 4].map((c) => peer(c, 9.7)))).toBeNull(); // só 3% abaixo
    expect(run([bought(10.0), bought(9.0, { unit: "UN", day: "2026-11-05" })], threeCompanies())).toBeNull();
  });

  it("soma com o melhor preço do próprio cliente", () => {
    const items = [bought(10.0, { day: "2026-10-05" }), bought(9.0, { day: "2026-11-05" })];
    const f = run(items, threeCompanies())!;
    // "melhor preço já praticado" leva de 9,50 (média) a 9,00; a comparação leva de 9,00 a 8,50 — sem contar duas vezes
    const own = suppliers.analyzeSuppliers({ purchase_items: items } as J, refs).find((x) => x.kind === "preco_compra")!;
    near(own.monthly, 50.0);
    near(f.monthly, 50.0);
    expect(f.calculation[0]).toContain("você paga R$ 9,00 (seu melhor preço)");
    near(own.monthly + f.monthly, (9.5 - 8.5) * 100);
  });
});

// --------------------------------------------------------------------------- jornada

describe("jornada", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await Harness.create();
  });

  function peerClients(): void {
    const peers: [number, string, string][] = [
      [8.0, "ATACADO BARATO", ClientStatus.ACTIVE],
      [8.5, "DISTRIBUIDORA NORTE", ClientStatus.ACTIVE],
      [9.0, "DISTRIBUIDORA FARMA LTDA", ClientStatus.LOCKED],
      [5.0, "QUEIMA DE ESTOQUE", ClientStatus.TERMINATED],
    ];
    h.q((s) =>
      peers.forEach(([price, supplier, status], idx) => {
        const i = idx + 1;
        const c = s.add(
          create(Client, {
            cnpj: `${String(i).padStart(8, "0")}000100`, razao_social: `PEER ${i}`, status, uf: "SP", fronts: [], profile: {}, company_data: {},
          }),
        );
        s.flush();
        s.add(
          create(PricePoint, {
            client_id: c.id, product: KEY, description: "DIPIRONA 500 MG C/10", unit: "cx", quantity: 40, unit_price: price,
            supplier_cnpj: `${String(i).repeat(8)}000191`, supplier_name: supplier, uf: "SP", issued_on: "2026-11-03",
          }),
        );
      }),
    );
  }

  it("o cliente vê a mediana; a equipe vê os fornecedores", async () => {
    await activate(h);
    peerClients();
    expect(textsTo(await h.sendFile(CLIENT_WA, "nfe_compra.xml"), CLIENT_WA)).toContain("✅");
    h.advance({ seconds: 60 });
    await h.tick();
    expect(textsTo(h.outbox(), CLIENT_WA)).toContain("Pagar o preço que outras empresas pagam (1 item)");

    const opp = h.q((s) => s.first(Opportunity, "kind = ?", "benchmark_compra")!);
    expect(opp.status).toBe(OpportunityStatus.IN_VALIDATION);
    near(opp.monthly_saving, 150.0);
    const detail = textsTo(await h.send(CLIENT_WA, `DETALHES ${opp.code}`), CLIENT_WA);
    expect(detail).toContain("mediana de 3 empresas de SP: R$ 8,50"); // o cliente encerrado não entra na conta
    expect(detail).not.toContain("ATACADO");
    expect(detail).not.toContain("QUEIMA");

    const team = textsTo(await h.send(ADMIN, `/ops ${opp.code}`), ADMIN);
    expect(team).toContain("Fornecedores mais baratos");
    expect(team).toContain("ATACADO BARATO (11.111.111/0001-91) R$ 8,00 em 03/11/2026");
    expect(team).not.toContain("QUEIMA DE ESTOQUE");

    const own = () =>
      h.q((s) => s.scalar<number>("SELECT COUNT(*) FROM price_points p JOIN clients c ON c.id = p.client_id WHERE c.cnpj = ?", CNPJ_DIGITS));
    expect(own()).toBe(1); // a dipirona (o biscoito não tem código de barras)
    await h.send(ADMIN, `/encerrar ${CNPJ_DIGITS} cliente pediu o encerramento`);
    expect(own()).toBe(0);
  });
});
