import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadSettings } from "../src/config";
import { SECTIONS } from "../src/contracts/clauses";
import { contractMarker, renderContractPdf } from "../src/contracts/render";
import { buildTerms, fillTemplate, type Terms } from "../src/contracts/terms";
import { METRICS } from "../src/pdf/doc";
import { decodeEntities, layoutLines, plain, inline, type TextStyle } from "../src/pdf/layout";
import { fromWinAnsi } from "../src/pdf/winansi";

const settings = loadSettings({ COMPANY_CNPJ: "45723174000110", COMPANY_REPRESENTANTE_NOME: "Maria Automine" });
const client = {
  cnpj: "11222333000181",
  razao_social: "PADARIA PAO QUENTE LTDA",
  endereco: "Rua das Flores, 10 — São Paulo/SP",
  regime: "simples",
  plan: "prata",
  commission_mode: "plano",
};
const contact = { wa_id: "5511987654321", name: "Fulano de Tal", cpf: "52998224725", email: "fulano@exemplo.com.br" };
const CREATED = Date.UTC(2026, 11, 2, 15);

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

/** Texto de cada página, na ordem em que é desenhado (só para PDFs gerados por nós). */
function pageTexts(pdf: Uint8Array): string[] {
  const src = latin1(pdf);
  const out: string[] = [];
  const re = /<< \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/g;
  for (const m of src.matchAll(re)) {
    const start = m.index! + m[0].length;
    const data = inflateSync(Buffer.from(pdf.subarray(start, start + Number(m[1])))).toString("latin1");
    let text = "";
    const tok = /\((?:\\.|[^\\)])*\)|\[|\]|-?\d*\.?\d+|\/\w+|[A-Za-z*']+/g;
    for (const t of data.match(tok) ?? []) {
      if (t[0] === "(") {
        const raw = t.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : e));
        text += fromWinAnsi(raw);
      } else if (t === "Td" || t === "BT") text += " ";
    }
    out.push(text.replace(/\s+/g, " ").trim());
  }
  return out;
}

/** O texto como o PDF o mostra: sem marcas HTML e com as trocas de caracteres da fonte. */
function shown(html: string): string {
  const text = decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
  return fromWinAnsi(METRICS.regular.encode(text));
}

async function terms(overrides: Partial<typeof client> = {}): Promise<Terms> {
  return buildTerms(settings, { ...client, ...overrides }, contact, "AM-2026-000001", "2026-12-02");
}

describe("PDF do contrato", () => {
  it("traz todas as cláusulas, os dados das partes e a marca de validação", async () => {
    const t = await terms();
    const pdf = await renderContractPdf(t, CREATED);
    const src = latin1(pdf);
    expect(src.startsWith("%PDF-1.7\n")).toBe(true);
    expect(src.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(src).toContain(`/Keywords (${contractMarker(t)})`);
    expect(src.match(/\/Type \/Page /g)?.length).toBeGreaterThanOrEqual(10);
    expect(src.match(/\/FontFile2 /g)?.length).toBe(3);

    const pages = pageTexts(pdf);
    // rodapé com a paginação certa em todas as páginas; fora dele, o texto corre de uma página para a outra
    const footer = `${t.automine.razao_social} · Contrato ${t.codigo} · v${t.versao} · ${t.hash.slice(0, 16)}`;
    const all = pages
      .map((p, i) => {
        const tail = `${footer} Página ${i + 1} de ${pages.length}`;
        expect(p.endsWith(tail)).toBe(true);
        return p.slice(0, -tail.length).trim();
      })
      .join(" ");
    const T = t as unknown as Record<string, unknown>;
    for (const s of SECTIONS) {
      expect(all).toContain(shown(fillTemplate(s.resumo, T)));
      for (const cl of s.clausulas) expect(all).toContain(shown(fillTemplate(cl, T)));
    }
    expect(all).toContain("PADARIA PAO QUENTE LTDA");
    expect(all).toContain(t.contratante.cnpj);
    expect(all).toContain("Rua das Flores, 10 — São Paulo/SP");
  });

  it("é determinístico e muda quando os termos mudam", async () => {
    const t = await terms();
    const a = await renderContractPdf(t, CREATED);
    const b = await renderContractPdf(t, CREATED);
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0);
    const t2 = await terms({ plan: "ouro" });
    expect(t2.hash).not.toBe(t.hash);
    const c = await renderContractPdf(t2, CREATED);
    expect(latin1(c)).toContain(t2.hash);
    expect(latin1(c)).not.toContain(t.hash);
  });

  it("comissão progressiva mostra a tabela de faixas", async () => {
    const t = await terms({ commission_mode: "progressiva" });
    const all = pageTexts(await renderContractPdf(t, CREATED)).join(" ");
    expect(all).toContain(t.comissao_texto);
  });
});

describe("quebra de linhas", () => {
  const style: TextStyle = { font: "regular", size: 10, color: [0, 0, 0] };
  const textOf = (p: ReturnType<typeof layoutLines>, i: number): string => {
    const line = p.lines[i]!;
    let s = "";
    p.segs.forEach((seg, j) => {
      const off = p.offsets[j]!;
      const a = Math.max(line.start - off, 0);
      const b = Math.min(line.end - off, seg.text.length);
      if (a < b) s += seg.text.slice(a, b);
    });
    return fromWinAnsi(s);
  };

  it("junta espaços como o HTML e respeita <br>", () => {
    const p = layoutLines(inline("  um   dois <br>  três<br>"), style, 500);
    expect(p.lines.map((_, i) => textOf(p, i))).toEqual(["um dois", "três"]);
    expect(p.lines.every((l) => l.last)).toBe(true);
    const q = layoutLines(inline("a<br><br>b"), style, 500);
    expect(q.lines.map((_, i) => textOf(q, i))).toEqual(["a", "", "b"]);
    expect(layoutLines(plain(" "), style, 100).lines).toHaveLength(1);
  });

  it("nenhuma linha passa da largura e nenhum caractere se perde", () => {
    const words = Array.from({ length: 400 }, (_, i) => ["economia", "líquida", "é", "a", "diferença", "R$ 1.234,56", "favorável"][i % 7]);
    const text = words.join(" ");
    for (const width of [80, 150, 233.7, 400]) {
      const p = layoutLines([{ text: text.slice(0, 900) }, { text: text.slice(900), bold: true }], style, width);
      for (const l of p.lines) expect(l.width).toBeLessThanOrEqual(width + 0.01);
      expect(p.lines.map((_, i) => textOf(p, i)).join(" ")).toBe(text);
      expect(p.lines.slice(0, -1).every((l) => !l.last)).toBe(true);
    }
  });

  it("parte no meio só a palavra que não cabe numa linha", () => {
    const hash = "664c5aaf8bb3dd90b44e10b0c0c20355ab008ca14a4152b05e3e456d90d0015d";
    const p = layoutLines(plain(`Impressão ${hash} fim`), style, 120);
    const lines = p.lines.map((_, i) => textOf(p, i));
    expect(lines[0]).toBe("Impressão");
    expect(lines.join("").replace("Impressão", "").replace("fim", "").replace(/ /g, "")).toBe(hash);
    for (const l of p.lines) expect(l.width).toBeLessThanOrEqual(120.01);
  });

  it("selos não quebram e a linha cresce com o maior texto", () => {
    const badge = { bg: [0, 0, 0] as const, color: [1, 1, 1] as const, size: 7, padX: 4, padY: 1, radius: 3 };
    const p = layoutLines([{ text: "Prata " }, { text: "contratado", badge }, { text: " grande", size: 20 }], style, 500);
    expect(p.lines).toHaveLength(1);
    expect(p.badges).toBe(true);
    expect(p.lines[0]!.size).toBe(20);
    expect(p.lines[0]!.height).toBeCloseTo(20 * 1.45);
  });

  it("troca caracteres que a fonte não tem", () => {
    expect(fromWinAnsi(METRICS.regular.encode("≤ 5% → ok ✓ 😀 “aspas” — ç"))).toBe("<= 5% -> ok v  “aspas” — ç");
    expect(fromWinAnsi(METRICS.display.encode("10 µs"))).toBe("10 us");
  });
});
