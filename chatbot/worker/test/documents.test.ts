/**
 * Paridade da leitura de documentos com a versão Python: casos gerados pelo script de referência (textos de DAS,
 * PGDAS, DARF, contas e extratos com variações de caixa, espaços e quebras de linha; planilhas CSV e XLSX geradas
 * com o módulo csv e o openpyxl; OFX; NF-e; leitura completa sem IA). Cada saída do Python tem de sair igual aqui.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { classify, competence, TEXT_EXTRACTORS } from "../src/documents/extractors";
import { isNfe, parseNfe } from "../src/documents/nfe";
import { DocumentPipeline, summarize } from "../src/documents/pipeline";
import {
  ACQUIRERS, BANKS, bucketFor, detectBrand, parseAcquirerStatement, parseBankRows, parseDate, parseOfx, parseSales, parseStock,
  readRows, rowChannel, textChannel,
} from "../src/documents/tables";
import { clock, localToUtc } from "../src/timeutil";
import { base64ToBytes } from "../src/util";
import { loadSettings } from "../src/config";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
type Res = { ok: J } | { error: string; message: string };

const g = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/golden-documents.json.gz", import.meta.url))).toString("utf-8")) as {
  today: string;
  cases: J[];
};

/** Forma canônica para comparar com o JSON do Python (chaves em ordem, -0 = 0, NaN/inf como no gerador). */
function canon(v: J): J {
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __float__: "nan" };
    if (!Number.isFinite(v)) return { __float__: v > 0 ? "inf" : "-inf" };
    return v === 0 ? 0 : v;
  }
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const out: Record<string, J> = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canon(v[k]);
    return out;
  }
  return v === undefined ? null : v;
}

const same = (a: J, b: J): boolean => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

/**
 * Defeito do openpyxl (somente leitura): qualquer pasta de trabalho com aba de gráfico quebra com
 * "AttributeError: 'list' object has no attribute 'find'". O Worker pula a aba de gráfico e lê as planilhas.
 */
const openpyxlChartsheetBug = (r: Res): boolean => "error" in r && r.error === "AttributeError" && r.message.includes("attribute 'find'");
let knownImprovements = 0;

async function compare(label: string, expected: Res, actual: () => J | Promise<J>, bad: string[]): Promise<void> {
  if (openpyxlChartsheetBug(expected)) {
    knownImprovements += 1;
    await actual(); // aqui a planilha precisa ser lida sem erro
    return;
  }
  let got: J;
  try {
    got = await actual();
  } catch (err) {
    if (!("error" in expected)) bad.push(`${label}: erro inesperado ${err instanceof Error ? err.message : err}`);
    return;
  }
  if ("error" in expected) {
    bad.push(`${label}: o Python deu ${expected.error} (${expected.message}), aqui veio ${JSON.stringify(got)?.slice(0, 300)}`);
    return;
  }
  if (!same(got, expected.ok)) {
    bad.push(`${label}:\n  python: ${JSON.stringify(canon(expected.ok)).slice(0, 1500)}\n  worker: ${JSON.stringify(canon(got)).slice(0, 1500)}`);
  }
}

function report(bad: string[]): void {
  if (bad.length) console.log(`${bad.length} diferenças; primeiras:\n${bad.slice(0, 8).join("\n")}`);
  expect(bad.length).toBe(0);
}

const byType = (t: string): J[] => g.cases.filter((c) => c.t === t);

describe("leitura de documentos igual à versão Python", () => {
  it("funções soltas (datas, modalidades, canais, marcas)", async () => {
    const bad: string[] = [];
    for (const [i, c] of byType("fn").entries()) {
      const label = `${c.fn}#${i} ${JSON.stringify(c.args)}`;
      if (c.fn === "parse_date") await compare(label, c.out, () => parseDate(c.args[0]), bad);
      else if (c.fn === "bucket_for") await compare(label, c.out, () => bucketFor(c.args[0], c.args[1]), bad);
      else if (c.fn === "row_channel") await compare(label, c.out, () => rowChannel(c.args[0]), bad);
      else if (c.fn === "text_channel") await compare(label, c.out, () => textChannel(c.args[0], c.args[1]), bad);
      else if (c.fn === "detect_brand") {
        await compare(label, c.out, () => detectBrand(c.args[0], c.args[1] === "BANKS" ? BANKS : ACQUIRERS), bad);
      }
    }
    report(bad);
  });

  it("textos: classificação, competência, extratores e resumo", async () => {
    const bad: string[] = [];
    for (const [i, c] of byType("text").entries()) {
      const label = `texto#${i}`;
      await compare(`${label} classify`, c.classify, () => classify(c.text, c.filename, c.caption, c.expected), bad);
      await compare(`${label} competence`, c.competence, () => competence(c.text), bad);
      for (const [kind, res] of Object.entries(c.extractors as Record<string, Res>)) {
        await compare(`${label} ${kind}`, res, () => TEXT_EXTRACTORS[kind]!(c.text), bad);
      }
      for (const [kind, res] of Object.entries(c.summaries as Record<string, Res>)) {
        await compare(`${label} resumo ${kind}`, res, () => summarize(kind, TEXT_EXTRACTORS[kind]!(c.text)[0]), bad);
      }
    }
    report(bad);
  });

  it("planilhas CSV e XLSX: linhas lidas e extratos", async () => {
    const bad: string[] = [];
    for (const [i, c] of byType("rows").entries()) {
      const label = `planilha#${i} ${c.name}`;
      const data = base64ToBytes(c.b64);
      await compare(`${label} linhas`, c.rows, () => readRows(data, c.name), bad);
      if (!("ok" in c.rows)) continue;
      const rows = c.rows.ok as string[][];
      const p = c.parsers as Record<string, Res>;
      await compare(`${label} maquininha`, p.acquirer!, () => parseAcquirerStatement(rows, c.hint), bad);
      await compare(`${label} estoque`, p.stock!, () => parseStock(rows, g.today), bad);
      await compare(`${label} banco`, p.bank!, () => parseBankRows(rows, c.hint), bad);
      await compare(`${label} vendas`, p.sales!, () => parseSales(rows), bad);
    }
    report(bad);
  });

  it("OFX", async () => {
    const bad: string[] = [];
    for (const [i, c] of byType("ofx").entries()) await compare(`ofx#${i}`, c.out, () => parseOfx(c.text, c.hint), bad);
    report(bad);
  });

  it("NF-e", async () => {
    const bad: string[] = [];
    for (const [i, c] of byType("nfe").entries()) {
      const data = base64ToBytes(c.b64);
      await compare(`nfe#${i} is_nfe`, c.is_nfe, () => isNfe(data), bad);
      await compare(`nfe#${i}`, c.out, () => parseNfe(data, c.client), bad);
      await compare(`nfe#${i} resumo`, c.summary, () => summarize("nfe", parseNfe(data, c.client)), bad);
    }
    report(bad);
  });

  it("leitura completa sem IA (texto, planilha, NF-e, OFX, arquivos desconhecidos)", async () => {
    const saved = clock.now;
    clock.now = () => localToUtc(g.today, 12);
    try {
      const settings = loadSettings({} as never);
      const pipe = new DocumentPipeline(settings, null as never, null, null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const extract = (pipe as any).extract.bind(pipe);
      const bad: string[] = [];
      for (const [i, c] of byType("extract").entries()) {
        const client = c.client ? { id: 1, cnpj: c.client } : null;
        const data = base64ToBytes(c.b64);
        const label = `leitura#${i} ${c.name} (${c.mime})`;
        const run = async (): Promise<J> => {
          const r = await extract(null, client, data, c.name, c.mime, c.caption, c.expected, null);
          return [r.kind, r.extracted, r.confidence];
        };
        await compare(label, c.out, run, bad);
        if (c.summary && "ok" in c.out) {
          await compare(`${label} resumo`, c.summary, async () => {
            const [kind, extracted] = await run();
            return summarize(kind, extracted);
          }, bad);
        }
      }
      report(bad);
    } finally {
      clock.now = saved;
    }
  });

  it("planilhas com aba de gráfico (quebravam no openpyxl) são lidas", () => {
    expect(knownImprovements).toBeGreaterThan(0);
  });
});
