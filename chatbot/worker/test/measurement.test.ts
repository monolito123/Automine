/** Economia medida com os documentos do mês (cláusulas 7.3 e 7.4): regras por tipo e a jornada até a fatura. */
import { beforeEach, describe, expect, it } from "vitest";
import { complete, withoutOverlap, type Part } from "../src/analysis/engine";
import { measure, type Month } from "../src/analysis/measurement";
import { create } from "../src/db/orm";
import { Client, Invoice, Notification, Opportunity, OpportunityStatus, Realization } from "../src/models";
import { pyRound } from "../src/util";
import { ADMIN, CLIENT_WA, fixtureText, Harness, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS, implementedRateCut, NEW, OLD, sendNovember } from "./support/journey";

const GTIN = "gtin:7891234567895";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

function card(volume: number, rate: number): J {
  return { bruto: volume, taxa: pyRound((volume * rate) / 100, 2), qtd: 10 };
}

function month(acquirers: Record<string, J> = {}, purchases: J[] = [], bank: Record<string, J> = {}): Month {
  return { acquirers, purchases, bank };
}

function statement(mods: Record<string, J>, opts: { complete?: boolean; rent?: number; anticipation?: number } = {}): J {
  return { modalidades: mods, aluguel: opts.rent ?? 0, antecipacao: opts.anticipation ?? 0, completo: opts.complete ?? true };
}

// --------------------------------------------------------------------------- regras

describe("regras de medição", () => {
  it("redução de taxa é medida sobre o volume do mês", () => {
    const base = { adquirente: "Stone", taxas: { debito: 1.89, credito_vista: 3.79 } };
    const m = measure("mdr", base, {}, month({ STONE: statement({ debito: card(10000, 1.2), credito_vista: card(20000, 2.99) }) }))!;
    expect(m.amount).toBeCloseTo(229.0, 6); // 10.000 × 0,69% + 20.000 × 0,80%
    expect(m.lines).toContain("Débito: R$ 10.000,00 × (1,89% → 1,20%) = R$ 69,00");
    expect(m.source).toBe("extrato da STONE");
    const worse = measure("mdr", base, {}, month({ Stone: statement({ debito: card(10000, 2.5) }) }))!;
    expect(worse.amount).toBe(0); // taxa voltou a subir: economia zero, não negativa
    expect(worse.lines.at(-1)).toContain("não ocorreu");
  });

  it("nada é medido sem o mês inteiro daquela adquirente", () => {
    const base = { adquirente: "Stone", taxas: { debito: 1.89 } };
    expect(measure("mdr", base, {}, month({ Stone: statement({ debito: card(5000, 1.2) }, { complete: false }) }))).toBeNull();
    expect(measure("mdr", base, {}, month({ Cielo: statement({ debito: card(5000, 1.2) }) }))).toBeNull();
    expect(measure("mdr", base, {}, month({}, [{ gtin: "1" }]))).toBeNull();
  });

  it("troca de maquininha conta taxas, antecipação e aluguel", () => {
    const base = {
      adquirente: "Stone", taxas: { debito: 1.89, credito_vista: 3.79, credito_2a6: 8.5 }, antecipacao_pct: 1.0, aluguel_mensal: 60.0,
    };
    const fresh = statement({ debito: card(10000, 0.79), credito_vista: card(20000, 2.79), credito_2a6: card(5000, 5.4) });
    const ev = { provedor: "InfinitePay" };
    // taxas: 110 + 200 + 155 = 465; antecipação que deixou de pagar: 25.000 × 1% = 250; aluguel devolvido: 60
    expect(measure("troca_maquininha", base, ev, month({ InfinitePay: fresh }))!.amount).toBeCloseTo(775.0, 6);
    const stillRenting = { InfinitePay: fresh, Stone: statement({}, { complete: false, rent: 60 }) };
    expect(measure("troca_maquininha", base, ev, month(stillRenting))!.amount).toBeCloseTo(715.0, 6);
    expect(measure("troca_maquininha", base, ev, month({ Stone: statement({ debito: card(9000, 1.89) }) }))).toBeNull();
  });

  it("aluguel, antecipação e tarifas bancárias", () => {
    expect(
      measure("aluguel_pos", { aluguel_mensal: 80.0, adquirente: "Rede" }, {}, month({ Rede: statement({ debito: card(1000, 1.5) }) }))!.amount,
    ).toBe(80);
    const m = measure(
      "antecipacao", { antecipacao_pct: 2.0, adquirente: "Rede" }, {},
      month({ Rede: statement({ credito_vista: card(20000, 3.0) }, { anticipation: 200 }) }),
    )!;
    expect(m.amount).toBeCloseTo(200.0, 6); // 2% → 1% das vendas no crédito de R$ 20 mil
    const bank = { Itaú: { tarifas: 20.0, completo: true } };
    expect(measure("tarifas", { tarifas_mensais: 120.0, banco: "Itaú" }, {}, month({}, [], bank))!.amount).toBe(100);
    expect(
      measure("tarifas", { tarifas_mensais: 120.0, banco: "Itaú" }, {}, month({}, [], { Itaú: { tarifas: 20.0, completo: false } })),
    ).toBeNull();
  });

  it("economia de compras dividida entre o próprio melhor preço e a comparação com outras empresas", () => {
    const bought = [{ gtin: "7891234567895", descricao: "DIPIRONA", unidade: "CX", quantidade: 100.0, valor_unitario: 8.6 }];
    const own = measure(
      "preco_compra", { itens: { [GTIN]: { preco: 9.5, piso: 9.0, unidade: "cx", descricao: "DIPIRONA" } } }, {}, month({}, bought),
    )!;
    const peers = measure("benchmark_compra", { itens: { [GTIN]: { preco: 9.0, unidade: "cx" } } }, {}, month({}, bought))!;
    expect(own.amount).toBeCloseTo(50.0, 6); // de 9,50 até o próprio melhor
    expect(own.lines[0]).toContain("conta até R$ 9,00");
    expect(peers.amount).toBeCloseTo(40.0, 6); // de 9,00 até o que pagou
    expect(own.amount + peers.amount).toBeCloseTo((9.5 - 8.6) * 100, 6);
    const other = [{ ...bought[0], gtin: "7890000000000" }];
    expect(measure("benchmark_compra", { itens: { [GTIN]: { preco: 9.0, unidade: "cx" } } }, {}, month({}, other))!.amount).toBe(0);
    expect(measure("preco_compra", { itens: { DIPIRONA: 9.5 } }, {}, month({}, bought))).toBeNull(); // base antiga
  });

  it("extratos sobrepostos contam uma vez e metades se somam", () => {
    const part = (dias: [number, number], ordem: number) => ({ dias, ordem }) as unknown as Part;
    const full = part([1, 30], 1);
    const tail = part([10, 30], 2);
    expect(withoutOverlap([tail, full])).toEqual([full]); // o mês mandado de novo pela metade não soma
    const first = part([1, 15], 1);
    const second = part([16, 30], 2);
    expect(withoutOverlap([first, second]).map((p) => p.ordem).sort()).toEqual([1, 2]); // quinzenas se somam
    const fixed = part([1, 30], 3);
    expect(withoutOverlap([full, fixed])).toEqual([fixed]); // mesmo período: vale o mais recente (correção)
    expect(complete("2026-11", [3, 27])).toBe(true);
    expect(complete("2026-11", [7, 30])).toBe(false);
    expect(complete("2026-02", [1, 22])).toBe(false);
  });
});

// --------------------------------------------------------------------------- jornada

describe("jornada", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await Harness.create();
  });

  const realization = (where = "", ...params: (string | number)[]) => h.q((s) => s.first(Realization, where, ...params));

  it("redução de taxa medida no extrato seguinte e faturada", async () => {
    const mdr = await implementedRateCut(h);
    // validada com outubro (31 dias): 15.500 × 0,69% + 18.600 × 0,80% + 9.300 × 2,00% = 441,75
    expect(mdr.status).toBe(OpportunityStatus.IMPLEMENTED);
    expect(mdr.best_monthly).toBeCloseTo(441.75, 6);

    expect(realization()).toBeNull();
    await sendNovember(h, NEW, 10); // extrato pela metade: não mede (vale a presunção)
    expect(realization()).toBeNull();

    let out = await sendNovember(h, NEW);
    // novembro vendeu mais no débito: 18.000 × 0,69% + 18.000 × 0,80% + 9.000 × 2,00% = 448,20
    const r = realization("period = ?", "2026-11")!;
    expect(r.method).toBe("medida");
    expect(r.amount).toBeCloseTo(448.2, 6);
    expect(r.created_by).toBe("sistema");
    expect(r.note).toContain("Débito: R$ 18.000,00 × (1,89% → 1,20%)");
    expect(textsTo(out, CLIENT_WA)).toContain("Economia medida nos seus documentos");
    expect(textsTo(out, CLIENT_WA)).toContain("R$ 448,20");
    let note = h.q((s) => s.first(Notification, "kind = ?", "economia_medida")!);
    expect(note.text).toContain("esperado R$ 441,75/mês");
    expect(note.urgent).toBe(false); // vai no resumo do dia da equipe
    const detail = textsTo(await h.send(CLIENT_WA, `DETALHES ${mdr.code}`), CLIENT_WA);
    expect(detail).toContain("11/2026: R$ 448,20 (medida nos seus documentos)");
    expect(detail).toContain("Última medição");

    await h.send(ADMIN, `/fatura ${CNPJ_DIGITS} 2026-11`);
    const inv = h.q((s) => s.first(Invoice)!);
    const item = inv.details.itens[0];
    expect([item.metodo, item.economia, item.competencia]).toEqual(["medida", 448.2, "2026-11"]);
    expect(inv.amount).toBeCloseTo(112.05, 6); // plano Prata, 25%

    out = await sendNovember(h, NEW, 2); // pedaço que se sobrepõe ao mês inteiro: conta uma vez só, nada muda
    expect(textsTo(out, CLIENT_WA)).not.toContain("Economia medida");
    out = await sendNovember(h, OLD, 1, "corrigido"); // extrato corrigido depois de faturado: só a equipe é avisada
    expect(textsTo(out, CLIENT_WA)).not.toContain("Economia medida");
    note = h.q((s) => s.first(Notification, "kind = ?", "medicao_divergente")!);
    expect(note.text).toContain("os documentos medem R$ 0,00, mas a fatura já cobrou R$ 448,20 (medida)");
    expect(realization("period = ?", "2026-11")!.amount).toBe(448.2);
  });

  it("taxas que voltam a subir avisam a equipe primeiro", async () => {
    const mdr = await implementedRateCut(h);
    const out = await sendNovember(h, OLD);
    const r = realization("opportunity_id = ?", mdr.id)!;
    expect(r.method).toBe("medida");
    expect(r.amount).toBe(0);
    expect(textsTo(out, ADMIN)).toContain("🔔");
    expect(textsTo(out, ADMIN)).toContain("voltaram a subir");
    expect(textsTo(out, CLIENT_WA)).not.toContain("Economia medida"); // a equipe confere antes de falar com o cliente
  });

  it("o lançamento da equipe não é sobrescrito", async () => {
    const mdr = await implementedRateCut(h);
    await h.send(ADMIN, `/realizado ${mdr.code} 300 2026-11 combinado com o cliente`);
    await sendNovember(h, NEW);
    const r = realization("opportunity_id = ?", mdr.id)!;
    expect(r.amount).toBe(300);
    expect(r.created_by.startsWith("admin:")).toBe(true);
  });

  it("economia de compras espera o prazo de envio dos documentos", async () => {
    await activate(h);
    h.q((s) => {
      const client = s.first(Client)!;
      s.add(
        create(Opportunity, {
          code: "OP-000950", client_id: client.id, front: "fornecedores", kind: "benchmark_compra", dedupe_key: "fornecedores:benchmark",
          title: "Pagar o preço que outras empresas pagam (1 item)", monthly_saving: 150.0, status: OpportunityStatus.IMPLEMENTED,
          implemented_at: h.now, calculation: [], evidence: { captura_inicio: "2026-11" },
          baseline: { itens: { [GTIN]: { preco: 10.0, unidade: "cx", descricao: "DIPIRONA 500MG" } } },
        }),
      );
    });
    const xml = fixtureText("nfe_compra.xml")
      .replace("2026-10-05", "2026-11-05")
      .replace("<vUnCom>10.0000000000</vUnCom><vProd>1000.00</vProd>", "<vUnCom>8.6000000000</vUnCom><vProd>860.00</vProd>");
    await h.send(CLIENT_WA, "", { data: new Uint8Array(Buffer.from(xml, "utf-8")), filename: "nfe-novembro.xml" });
    h.advance({ seconds: 60 });
    await h.tick();
    expect(realization()).toBeNull(); // 02/12: ainda dentro do prazo de envio de novembro

    h.goto("2026-12-09"); // 5º dia útil de dezembro = 07/12
    await h.send(ADMIN, `/fatura ${CNPJ_DIGITS} 2026-11`);
    const r = realization()!;
    expect(r.method).toBe("medida");
    expect(r.amount).toBeCloseTo(140.0, 6); // (10,00 − 8,60) × 100 caixas
    expect(h.q((s) => s.first(Invoice)!).details.itens[0].metodo).toBe("medida");
  });
});
