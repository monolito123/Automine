/**
 * Dados públicos de mercado: taxas de juros por banco do Banco Central (com um fetch falso, sem rede), a comparação no
 * relatório e a busca na web da equipe (opcional).
 */
import { describe, expect, it } from "vitest";
import { marketJob } from "../src/bot/jobs";
import type { Snapshot } from "../src/bot/reports";
import { bankRate, marketData, refreshMarket, standing, stats, type RateRow } from "../src/market";
import { Notification, Report } from "../src/models";
import { plainText, webSearch } from "../src/search";
import { ADMIN, CLIENT_WA, Harness, fixtureText, textsTo } from "./support/harness";
import { activate, CNPJ_DIGITS } from "./support/journey";

type Row = [string, string, number];
const ROWS: Record<string, Row[]> = {
  // antecipação de recebíveis de cartão
  "303101": [
    ["BCO VOTORANTIM S.A.", "59588111", 0.77], ["ITAÚ UNIBANCO S.A.", "60701190", 1.06], ["BCO SAFRA S.A.", "58160789", 1.12],
    ["BANCO BTG PACTUAL S.A.", "30306294", 1.15], ["BCO SANTANDER (BRASIL) S.A.", "90400888", 1.25],
    ["BCO BRADESCO S.A.", "60746948", 1.41], ["BCO DO BRASIL S.A.", "00000000", 1.43], ["BCO C6 S.A.", "31872495", 1.92],
    ["BANCO FICTICIO S.A.", "11111111", 3.61],
  ],
  // cheque especial
  "216101": [
    ["BANCO ORIGINAL", "92894922", 3.54], ["BCO SAFRA S.A.", "58160789", 11.73], ["BANCO INTER", "00416968", 14.28],
    ["BCO DO BRASIL S.A.", "00000000", 14.76], ["ITAÚ UNIBANCO S.A.", "60701190", 15.85], ["BCO SANTANDER (BRASIL) S.A.", "90400888", 16.21],
  ],
  // conta garantida
  "217101": [["BANCO SICOOB S.A.", "02038232", 0.04], ["BCO DO BRASIL S.A.", "00000000", 2.09], ["ITAÚ UNIBANCO S.A.", "60701190", 3.95]],
  // capital de giro até 365 dias
  "210101": [
    ["CORA SCFI", "37880206", 1.76], ["ITAÚ UNIBANCO S.A.", "60701190", 1.92], ["BCO SANTANDER (BRASIL) S.A.", "90400888", 2.2],
    ["BCO BRADESCO S.A.", "60746948", 2.5], ["BCO DO BRASIL S.A.", "00000000", 2.54], ["STONE CFI S.A.", "53505601", 4.4],
  ],
};

/** Banco Central falso: a semana de 13 a 19/11/2026 e as quatro modalidades. */
function fakeBcb(calls: string[], week = "2026-11-13"): typeof fetch {
  return async (input) => {
    const url = decodeURIComponent(String(input));
    calls.push(url);
    if (!url.startsWith("https://olinda.bcb.gov.br/")) throw new Error(`fora do Banco Central: ${url}`);
    if (url.includes("/ConsultaDatas?")) {
      return Response.json({ value: [{ inicioPeriodo: week, fimPeriodo: "2026-11-19", tipoModalidade: "D" }] });
    }
    expect(url).toContain("codigoSegmento eq '2'"); // só empresas
    const code = /codigoModalidade eq '(\d+)'/.exec(url)![1]!;
    return Response.json({
      value: (ROWS[code] ?? []).map(([name, cnpj8, am]) => ({ InstituicaoFinanceira: name, cnpj8, TaxaJurosAoMes: am, TaxaJurosAoAno: am * 12 })),
    });
  };
}

describe("taxas do Banco Central", () => {
  it("baixa a semana nova uma vez e calcula a posição de cada banco", async () => {
    const calls: string[] = [];
    const h = await Harness.create({ env: { MARKET_DATA: "1" }, fetcher: fakeBcb(calls) });
    const first = await h.sv.db.session((s) => marketJob(h.sv, s));
    expect(first).toMatchObject({ semana: "2026-11-13", nova: true, bancos: { antecipacao: 9, cheque_especial: 6 } });
    expect(calls).toHaveLength(5);
    expect(await refreshMarket(h.sv, () => undefined)).toEqual({ semana: "2026-11-13", nova: false });
    expect(calls).toHaveLength(6); // só a consulta da semana

    const data = marketData(h.sv)!;
    const advance = stats(data.taxas.antecipacao)!;
    expect([advance.n, advance.q1, advance.median, advance.max, advance.min[0]]).toEqual([9, 1.12, 1.25, 3.61, "BCO VOTORANTIM S.A."]);
    expect(standing(1.06, advance)).toBe("entre as mais baratas do mercado");
    expect(standing(1.3, advance)).toBe("acima da mediana do mercado");
    expect(bankRate(data.taxas.cheque_especial, "Itaú")![2]).toBe(15.85);
    expect(bankRate(data.taxas.capital_giro, "Stone")![2]).toBe(4.4);
    expect(bankRate(data.taxas.capital_giro, "Cora")![2]).toBe(1.76);
    expect(bankRate(data.taxas.capital_giro, "Sicredi")).toBeNull();
    // o nome vale quando o CNPJ muda
    const renamed: RateRow[] = [["ITAU UNIBANCO HOLDING", "99999999", 2, 24]];
    expect(bankRate(renamed, "Itaú")![2]).toBe(2);

    const summary = textsTo(await h.send(ADMIN, "/mercado"), ADMIN);
    expect(summary).toContain("semana de 13/11 a 19/11/2026");
    expect(summary).toContain("*Antecipação de recebíveis de cartão* (9 bancos): mediana 1,25%, 25% mais baratos até 1,12%");
    expect(summary).toContain("Fonte: Banco Central do Brasil");

    // semana velha demais sai das comparações
    h.goto("2027-01-19");
    expect(marketData(h.sv)).toBeNull();
  });

  it("sem rede, a semana guardada continua valendo e a equipe é avisada uma vez", async () => {
    const h = await Harness.create({ env: { MARKET_DATA: "1" } }); // fetch padrão dos testes: sem rede
    expect(await h.sv.db.session((s) => marketJob(h.sv, s))).toMatchObject({ erro: expect.stringContaining("sem rede") });
    await h.sv.db.session((s) => marketJob(h.sv, s));
    const notes = h.q((s) => s.all(Notification, "kind = 'mercado'"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("O relatório sai sem a comparação com o mercado até a API voltar");
    expect(textsTo(await h.send(ADMIN, "/mercado"), ADMIN)).toContain("Ainda não baixei as taxas do Banco Central");
  });

  it("desligado (MARKET_DATA=0), não chama a rede", async () => {
    const calls: string[] = [];
    const h = await Harness.create({ fetcher: fakeBcb(calls) });
    expect(await h.sv.db.session((s) => marketJob(h.sv, s))).toEqual({ desligado: true });
    expect(calls).toHaveLength(0);
  });

  it("o relatório compara os juros do banco do cliente com o mercado", async () => {
    const calls: string[] = [];
    const h = await Harness.create({ env: { MARKET_DATA: "1" }, fetcher: fakeBcb(calls) });
    await activate(h);
    await h.send(CLIENT_WA, "", { data: new Uint8Array(Buffer.from(fixtureText("banco.ofx"))), filename: "extrato-itau.ofx" });
    h.advance({ seconds: 60 });
    await h.tick();
    await h.sv.db.session((s) => marketJob(h.sv, s));
    h.outbox();
    await h.send(ADMIN, `/relatorio ${CNPJ_DIGITS} 2026-10`);
    const snap = h.q((s) => s.first(Report)!.data as unknown as Snapshot);
    expect(snap.hidden).toEqual([["Tarifas e juros — Itaú", "juros e encargos", 45.32]]);
    const market = snap.market.join("\n");
    expect(market).toContain("Juros no Itaú: R$ 45,32 no mês.");
    expect(market).toContain("o cheque especial para empresas do Itaú custou 15,85% ao mês (mediana dos bancos: 14,52%)");
    expect(market).toContain("capital de giro de até 365 dias saiu por 2,35% ao mês na mediana (1,92% no Itaú)");
    expect(market).toContain("Fonte das taxas: Banco Central do Brasil");
  });
});

describe("busca na web da equipe", () => {
  it("sem a chave, explica por que e como ligar", async () => {
    const h = await Harness.create();
    const text = textsTo(await h.send(ADMIN, "/pesquisar taxa maquininha débito"), ADMIN);
    expect(text).toContain("A API de busca do Google fechou para novos clientes e encerra em 1º/1/2027");
    expect(text).toContain("BRAVE_SEARCH_KEY");
  });

  it("com a chave, lista os resultados em texto puro", async () => {
    const seen: { url: string; key: string | null }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), key: new Headers(init?.headers).get("x-subscription-token") });
      return Response.json({
        web: {
          results: [
            { title: "Taxas da <strong>maquininha</strong> X", url: "https://exemplo.com.br/taxas", description: "Débito 0,99% &amp; crédito 2,99%" },
            { title: "sem link", url: "javascript:alert(1)", description: "descartado" },
          ],
        },
      });
    };
    const h = await Harness.create({ env: { BRAVE_SEARCH_KEY: "chave-teste" }, fetcher });
    const text = textsTo(await h.send(ADMIN, "/pesquisar taxa maquininha débito"), ADMIN);
    expect(seen[0]!.url).toContain("q=taxa%20maquininha%20d%C3%A9bito");
    expect(seen[0]!.key).toBe("chave-teste");
    expect(text).toContain("*1.* Taxas da maquininha X\nDébito 0,99% & crédito 2,99%\nhttps://exemplo.com.br/taxas");
    expect(text).not.toContain("javascript");
    expect(text).toContain("Confira o preço na fonte antes de usar");
    expect(textsTo(await h.send(CLIENT_WA, "/pesquisar x"), ADMIN)).toBe(""); // só a equipe
    expect(plainText("<b>a</b>&nbsp;b")).toBe("a b");
    await expect(webSearch(async () => new Response("", { status: 401 }), "k", "x")).rejects.toThrow("chave da busca recusada");
  });
});
