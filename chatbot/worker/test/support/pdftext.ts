/** Texto dos PDFs que o robô gera (contrato, fatura, declaração), para conferir o conteúdo nos testes. */
import { inflateSync } from "node:zlib";
import { fromWinAnsi } from "../../src/pdf/winansi";

const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

/** Texto de cada página, na ordem em que é desenhado (só para PDFs gerados por nós). */
export function pageTexts(pdf: Uint8Array): string[] {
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
