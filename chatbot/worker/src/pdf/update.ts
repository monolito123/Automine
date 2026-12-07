/**
 * Atualização incremental de PDF: objetos novos e versões novas de objetos existentes vão depois do %%EOF, com uma
 * seção xref nova que aponta para a anterior (/Prev). Os bytes originais ficam intactos — é o que preserva
 * assinaturas já feitas e o que o PAdES exige para assinar um documento.
 */
import { isDict, PdfError, PdfName, PdfReader, PdfRef, PdfStream, PdfString, type PdfDict, type PdfValue } from "./read";

const NAME_PLAIN = /^[!-~]$/;
const NAME_SPECIAL = new Set([..."()<>[]{}/%#"]);

function escapeName(name: string): string {
  let out = "";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    out += NAME_PLAIN.test(ch) && !NAME_SPECIAL.has(ch) ? ch : "#" + (code & 0xff).toString(16).padStart(2, "0");
  }
  return out;
}

function realText(v: number): string {
  const s = v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

const HEX = "0123456789abcdef";

export function hexOf(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += HEX[b >> 4]! + HEX[b & 15]!;
  return s;
}

/** Valor PDF → texto (strings em hexadecimal, que dispensam escapes). Fluxos só como objeto indireto. */
export function serialize(v: PdfValue): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : realText(v);
  if (v instanceof PdfName) return "/" + escapeName(v.name);
  if (v instanceof PdfRef) return `${v.num} ${v.gen} R`;
  if (v instanceof PdfString) return `<${hexOf(v.bytes)}>`;
  if (Array.isArray(v)) return `[${v.map(serialize).join(" ")}]`;
  if (isDict(v)) return `<<${[...v].map(([k, x]) => `/${escapeName(k)} ${serialize(x)}`).join(" ")}>>`;
  throw new PdfError("fluxo dentro de outro objeto");
}

const latin1Bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

type Body = { kind: "text"; text: string } | { kind: "stream"; dict: PdfDict; data: Uint8Array };

export class IncrementalUpdate {
  private readonly objects = new Map<number, { gen: number; body: Body }>();
  private nextNum: number;

  constructor(
    readonly original: Uint8Array,
    readonly reader: PdfReader,
  ) {
    if (reader.rebuilt) throw new PdfError("tabela xref danificada");
    if (reader.trailer.get("Encrypt")) throw new PdfError("PDF protegido por senha");
    let max = Number(reader.trailer.get("Size")) || 0;
    for (const n of reader.xref.keys()) max = Math.max(max, n + 1);
    this.nextNum = max;
  }

  /** Reserva um número de objeto (o conteúdo vem depois, com setText/set). */
  reserve(): PdfRef {
    return new PdfRef(this.nextNum++, 0);
  }

  add(v: PdfValue): PdfRef {
    const ref = this.reserve();
    this.set(ref, v);
    return ref;
  }

  addStream(dict: PdfDict, data: Uint8Array): PdfRef {
    const ref = this.reserve();
    this.objects.set(ref.num, { gen: ref.gen, body: { kind: "stream", dict, data } });
    return ref;
  }

  /** Nova versão de um objeto (existente ou reservado). */
  set(ref: PdfRef, v: PdfValue): void {
    if (v instanceof PdfStream) throw new PdfError("use addStream para fluxos");
    this.setText(ref, serialize(v));
  }

  /** Corpo já serializado (para marcadores que serão preenchidos depois, como /ByteRange e /Contents). */
  setText(ref: PdfRef, text: string): void {
    this.objects.set(ref.num, { gen: ref.gen, body: { kind: "text", text } });
  }

  /** Arquivo final: original + objetos + xref (no mesmo formato da última seção do original) + trailer. */
  finish(): Uint8Array {
    const parts: Uint8Array[] = [this.original];
    let pos = this.original.length;
    const last = this.original[this.original.length - 1];
    if (last !== 0x0a && last !== 0x0d) {
      parts.push(latin1Bytes("\n"));
      pos++;
    }
    const offsets = new Map<number, { offset: number; gen: number }>();
    const nums = [...this.objects.keys()].sort((a, b) => a - b);
    for (const num of nums) {
      const { gen, body } = this.objects.get(num)!;
      offsets.set(num, { offset: pos, gen });
      let chunk: Uint8Array;
      if (body.kind === "text") chunk = latin1Bytes(`${num} ${gen} obj\n${body.text}\nendobj\n`);
      else {
        const dict = new Map(body.dict);
        dict.set("Length", body.data.length);
        const head = latin1Bytes(`${num} ${gen} obj\n${serialize(dict)}\nstream\n`);
        const tail = latin1Bytes("\nendstream\nendobj\n");
        chunk = new Uint8Array(head.length + body.data.length + tail.length);
        chunk.set(head, 0);
        chunk.set(body.data, head.length);
        chunk.set(tail, head.length + body.data.length);
      }
      parts.push(chunk);
      pos += chunk.length;
    }

    const t = this.reader.trailer;
    const trailer: PdfDict = new Map();
    const oldId = t.get("ID");
    const firstId = Array.isArray(oldId) && oldId[0] instanceof PdfString ? oldId[0] : null;
    const newId = new PdfString(crypto.getRandomValues(new Uint8Array(16)));
    for (const k of ["Root", "Info"]) if (t.get(k) !== undefined) trailer.set(k, t.get(k)!);
    trailer.set("ID", [firstId ?? newId, newId]);
    trailer.set("Prev", this.reader.startxref);

    const xrefStart = pos;
    const asStream = t.get("Type") instanceof PdfName && (t.get("Type") as PdfName).name === "XRef";
    if (asStream) {
      // seção em fluxo (sem compressão): tipo(1) | posição(4) | geração(2)
      const self = this.nextNum++;
      offsets.set(self, { offset: xrefStart, gen: 0 });
      const all = [...offsets.keys()].sort((a, b) => a - b);
      const index: number[] = [];
      for (const n of all) {
        if (index.length && index[index.length - 2]! + index[index.length - 1]! === n) index[index.length - 1]!++;
        else index.push(n, 1);
      }
      const rows = new Uint8Array(all.length * 7);
      all.forEach((n, i) => {
        const { offset, gen } = offsets.get(n)!;
        const r = i * 7;
        rows[r] = 1;
        rows[r + 1] = (offset >>> 24) & 255;
        rows[r + 2] = (offset >>> 16) & 255;
        rows[r + 3] = (offset >>> 8) & 255;
        rows[r + 4] = offset & 255;
        rows[r + 5] = (gen >> 8) & 255;
        rows[r + 6] = gen & 255;
      });
      const dict: PdfDict = new Map<string, PdfValue>([
        ["Type", new PdfName("XRef")],
        ["Size", this.nextNum],
        ["W", [1, 4, 2]],
        ["Index", index],
        ...trailer,
        ["Length", rows.length],
      ]);
      parts.push(latin1Bytes(`${self} 0 obj\n${serialize(dict)}\nstream\n`), rows, latin1Bytes(`\nendstream\nendobj\nstartxref\n${xrefStart}\n%%EOF\n`));
    } else {
      let xref = "xref\n";
      const all = [...offsets.keys()].sort((a, b) => a - b);
      for (let i = 0; i < all.length; ) {
        let j = i;
        while (j + 1 < all.length && all[j + 1] === all[j]! + 1) j++;
        xref += `${all[i]} ${j - i + 1}\n`;
        for (let k = i; k <= j; k++) {
          const { offset, gen } = offsets.get(all[k]!)!;
          xref += `${String(offset).padStart(10, "0")} ${String(gen).padStart(5, "0")} n \n`;
        }
        i = j + 1;
      }
      trailer.set("Size", this.nextNum);
      parts.push(latin1Bytes(`${xref}trailer\n${serialize(trailer)}\nstartxref\n${xrefStart}\n%%EOF\n`));
    }

    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}
