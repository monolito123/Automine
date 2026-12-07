/**
 * ASN.1 (DER e o BER que alguns assinadores ainda produzem): leitura em árvore sem cópias e codificação DER para
 * montar as estruturas CMS da pré-assinatura. Só o necessário para X.509, CMS e carimbo do tempo.
 */

export const Tag = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8: 0x0c,
  NUMERIC: 0x12,
  PRINTABLE: 0x13,
  T61: 0x14,
  IA5: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  VISIBLE: 0x1a,
  UNIVERSAL: 0x1c,
  BMP: 0x1e,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const;

export class Asn1Error extends Error {}

/** Nó da árvore: aponta para o buffer original (sem copiar bytes). */
export interface Node {
  /** classe: 0 universal, 1 aplicação, 2 contexto, 3 privada */
  cls: number;
  constructed: boolean;
  /** número da etiqueta */
  num: number;
  /** primeiro octeto da etiqueta (para comparar com Tag.*) */
  tag: number;
  start: number;
  /** início do conteúdo */
  body: number;
  /** fim do conteúdo (antes do terminador, no comprimento indefinido) */
  bodyEnd: number;
  /** fim do nó */
  end: number;
  buf: Uint8Array;
  children: Node[];
}

const MAX_DEPTH = 40;

function readNode(buf: Uint8Array, pos: number, limit: number, depth: number): Node {
  if (depth > MAX_DEPTH) throw new Asn1Error("ASN.1 aninhado demais");
  const start = pos;
  if (pos >= limit) throw new Asn1Error("ASN.1 truncado");
  const first = buf[pos++]!;
  const cls = first >> 6;
  const constructed = (first & 0x20) !== 0;
  let num = first & 0x1f;
  if (num === 0x1f) {
    num = 0;
    let b: number;
    do {
      if (pos >= limit) throw new Asn1Error("ASN.1 truncado (etiqueta)");
      b = buf[pos++]!;
      num = num * 128 + (b & 0x7f);
      if (num > 0xffffff) throw new Asn1Error("etiqueta ASN.1 grande demais");
    } while (b & 0x80);
  }
  if (pos >= limit) throw new Asn1Error("ASN.1 truncado (comprimento)");
  let len = buf[pos++]!;
  let indefinite = false;
  if (len === 0x80) {
    if (!constructed) throw new Asn1Error("comprimento indefinido em tipo primitivo");
    indefinite = true;
  } else if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4) throw new Asn1Error("comprimento ASN.1 grande demais");
    len = 0;
    for (let i = 0; i < n; i++) {
      if (pos >= limit) throw new Asn1Error("ASN.1 truncado (comprimento)");
      len = len * 256 + buf[pos++]!;
    }
  }
  const body = pos;
  const children: Node[] = [];
  let bodyEnd: number;
  let end: number;
  if (indefinite) {
    let p = body;
    for (;;) {
      if (p + 2 > limit) throw new Asn1Error("ASN.1 sem terminador");
      if (buf[p] === 0 && buf[p + 1] === 0) break;
      const child = readNode(buf, p, limit, depth + 1);
      children.push(child);
      p = child.end;
    }
    bodyEnd = p;
    end = p + 2;
  } else {
    bodyEnd = body + len;
    if (bodyEnd > limit) throw new Asn1Error("ASN.1 truncado (conteúdo)");
    end = bodyEnd;
    if (constructed) {
      let p = body;
      while (p < bodyEnd) {
        const child = readNode(buf, p, bodyEnd, depth + 1);
        children.push(child);
        p = child.end;
      }
    }
  }
  return { cls, constructed, num, tag: first, start, body, bodyEnd, end, buf, children };
}

/** Lê um elemento ASN.1 (o primeiro do buffer; bytes depois dele são ignorados). */
export function parse(buf: Uint8Array, offset = 0): Node {
  return readNode(buf, offset, buf.length, 0);
}

/** Lê e exige que o buffer seja exatamente um elemento. */
export function parseExact(buf: Uint8Array): Node {
  const n = parse(buf);
  if (n.end !== buf.length) throw new Asn1Error("bytes sobrando depois do ASN.1");
  return n;
}

export const content = (n: Node): Uint8Array => n.buf.subarray(n.body, n.bodyEnd);
export const raw = (n: Node): Uint8Array => n.buf.subarray(n.start, n.end);

export function child(n: Node, i: number): Node {
  const c = n.children[i];
  if (!c) throw new Asn1Error(`elemento ${i} ausente`);
  return c;
}

export function expect(n: Node, tag: number, what: string): Node {
  if (n.tag !== tag) throw new Asn1Error(`${what}: esperava etiqueta 0x${tag.toString(16)}, veio 0x${n.tag.toString(16)}`);
  return n;
}

/** Etiqueta de contexto [num] (implícita ou explícita). */
export const isContext = (n: Node, num: number): boolean => n.cls === 2 && n.num === num;

/** Conteúdo de um tipo de cadeia de bytes, juntando os pedaços quando vem em BER construído. */
export function octets(n: Node): Uint8Array {
  if (!n.constructed) return content(n);
  const parts = n.children.map(octets);
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function oid(n: Node): string {
  if (n.tag !== Tag.OID) throw new Asn1Error("esperava OID");
  const b = content(n);
  if (!b.length) throw new Asn1Error("OID vazio");
  const parts: number[] = [];
  let v = 0;
  for (let i = 0; i < b.length; i++) {
    v = v * 128 + (b[i]! & 0x7f);
    if (!(b[i]! & 0x80)) {
      if (!parts.length) {
        const first = v < 80 ? Math.floor(v / 40) : 2;
        parts.push(first, v - first * 40);
      } else parts.push(v);
      v = 0;
    } else if (v > 2 ** 45) throw new Asn1Error("OID grande demais");
  }
  return parts.join(".");
}

export function integer(n: Node): bigint {
  if (n.tag !== Tag.INTEGER) throw new Asn1Error("esperava INTEGER");
  const b = content(n);
  if (!b.length) throw new Asn1Error("INTEGER vazio");
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  if (b[0]! & 0x80) v -= 1n << BigInt(8 * b.length);
  return v;
}

export function smallInt(n: Node): number {
  const v = integer(n);
  if (v > 2n ** 31n || v < -(2n ** 31n)) throw new Asn1Error("INTEGER grande demais");
  return Number(v);
}

/** Bytes sem sinal de um INTEGER positivo (sem o zero à esquerda). */
export function unsignedBytes(n: Node): Uint8Array {
  const b = content(n);
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
}

export function bool(n: Node): boolean {
  if (n.tag !== Tag.BOOLEAN) throw new Asn1Error("esperava BOOLEAN");
  return content(n)[0] !== 0;
}

export function bitString(n: Node): { unused: number; bytes: Uint8Array } {
  if ((n.tag & 0xdf) !== Tag.BIT_STRING) throw new Asn1Error("esperava BIT STRING");
  const b = octets(n);
  if (!b.length) throw new Asn1Error("BIT STRING vazio");
  return { unused: b[0]!, bytes: b.subarray(1) };
}

const latin1Decode = (b: Uint8Array): string => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return s;
};

/** Texto de qualquer tipo de cadeia de caracteres do X.509. */
export function text(n: Node): string {
  const b = octets(n);
  switch (n.tag & 0xdf) {
    case Tag.UTF8:
      return new TextDecoder("utf-8").decode(b);
    case Tag.BMP: {
      let s = "";
      for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!);
      return s;
    }
    case Tag.UNIVERSAL: {
      let s = "";
      for (let i = 0; i + 3 < b.length; i += 4) s += String.fromCodePoint(((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0);
      return s;
    }
    case Tag.PRINTABLE:
    case Tag.IA5:
    case Tag.NUMERIC:
    case Tag.VISIBLE:
    case Tag.T61:
    case Tag.OCTET_STRING:
      return latin1Decode(b);
    default:
      // tipo inesperado: tenta UTF-8
      return new TextDecoder("utf-8").decode(b);
  }
}

/** UTCTime ou GeneralizedTime → milissegundos desde 1970 (UTC). */
export function time(n: Node): number {
  const s = latin1Decode(content(n));
  let m: RegExpMatchArray | null;
  if (n.tag === Tag.UTC_TIME) {
    m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(Z|[+-]\d{4})$/.exec(s);
    if (!m) throw new Asn1Error(`UTCTime inválido: ${s}`);
    const yy = Number(m[1]);
    return toEpoch(yy >= 50 ? 1900 + yy : 2000 + yy, m[2]!, m[3]!, m[4]!, m[5]!, m[6] ?? "00", "", m[7]!);
  }
  if (n.tag === Tag.GENERALIZED_TIME) {
    m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})?(\d{2})?(?:[.,](\d+))?(Z|[+-]\d{4})?$/.exec(s);
    if (!m) throw new Asn1Error(`GeneralizedTime inválido: ${s}`);
    return toEpoch(Number(m[1]), m[2]!, m[3]!, m[4]!, m[5] ?? "00", m[6] ?? "00", m[7] ?? "", m[8] ?? "Z");
  }
  throw new Asn1Error("esperava data");
}

function toEpoch(y: number, mo: string, d: string, h: string, mi: string, s: string, frac: string, zone: string): number {
  let t = Date.UTC(y, Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (frac) t += Math.round(Number(`0.${frac}`) * 1000);
  if (zone !== "Z") {
    const sign = zone[0] === "-" ? -1 : 1;
    t -= sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5))) * 60_000;
  }
  if (!Number.isFinite(t)) throw new Asn1Error("data inválida");
  return t;
}

// ------------------------------------------------------------------------------------- codificação

function lengthBytes(len: number): number[] {
  if (len < 0x80) return [len];
  const out: number[] = [];
  for (let v = len; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return [0x80 | out.length, ...out];
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Elemento DER com etiqueta de um octeto. */
export function tlv(tag: number, body: Uint8Array | Uint8Array[]): Uint8Array {
  const b = Array.isArray(body) ? concatBytes(body) : body;
  const head = Uint8Array.from([tag, ...lengthBytes(b.length)]);
  return concatBytes([head, b]);
}

export const seq = (...items: Uint8Array[]): Uint8Array => tlv(Tag.SEQUENCE, items);

/** SET OF em DER: elementos em ordem crescente de codificação. */
export function setOf(...items: Uint8Array[]): Uint8Array {
  const sorted = [...items].sort(compareBytes);
  return tlv(Tag.SET, sorted);
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

export function encOid(dotted: string): Uint8Array {
  const parts = dotted.split(".").map(Number);
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0)) throw new Asn1Error(`OID inválido: ${dotted}`);
  const out: number[] = [];
  const push = (v: number): void => {
    const bytes = [v & 0x7f];
    for (v = Math.floor(v / 128); v > 0; v = Math.floor(v / 128)) bytes.unshift((v & 0x7f) | 0x80);
    out.push(...bytes);
  };
  push(parts[0]! * 40 + parts[1]!);
  for (const p of parts.slice(2)) push(p);
  return tlv(Tag.OID, Uint8Array.from(out));
}

export function encInt(v: bigint | number | Uint8Array): Uint8Array {
  if (!(v instanceof Uint8Array)) {
    let n = BigInt(v);
    if (n < 0n) throw new Asn1Error("INTEGER negativo não suportado");
    const bytes: number[] = [];
    do {
      bytes.unshift(Number(n & 0xffn));
      n >>= 8n;
    } while (n > 0n);
    v = Uint8Array.from(bytes);
  }
  let i = 0;
  while (i < v.length - 1 && v[i] === 0) i++;
  const mag = v.length ? v.subarray(i) : Uint8Array.of(0);
  return tlv(Tag.INTEGER, mag[0]! & 0x80 ? concatBytes([Uint8Array.of(0), mag]) : mag);
}

export const encBool = (v: boolean): Uint8Array => tlv(Tag.BOOLEAN, Uint8Array.of(v ? 0xff : 0));
export const encNull = (): Uint8Array => Uint8Array.of(Tag.NULL, 0);
export const encOctets = (b: Uint8Array): Uint8Array => tlv(Tag.OCTET_STRING, b);
export const encBits = (b: Uint8Array, unused = 0): Uint8Array => tlv(Tag.BIT_STRING, concatBytes([Uint8Array.of(unused), b]));
export const encUtf8 = (s: string): Uint8Array => tlv(Tag.UTF8, new TextEncoder().encode(s));
export const encPrintable = (s: string): Uint8Array => tlv(Tag.PRINTABLE, Uint8Array.from(s, (c) => c.charCodeAt(0)));

/** [num] explícito (construído). */
export const ctx = (num: number, ...items: Uint8Array[]): Uint8Array => tlv(0xa0 | num, items);
/** [num] implícito primitivo. */
export const ctxPrim = (num: number, body: Uint8Array): Uint8Array => tlv(0x80 | num, body);

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** Data em UTCTime até 2049 e GeneralizedTime depois (regra do X.509). */
export function encTime(ms: number): Uint8Array {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const rest = `${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;
  if (y >= 1950 && y < 2050) return tlv(Tag.UTC_TIME, Uint8Array.from(`${two(y % 100)}${rest}`, (c) => c.charCodeAt(0)));
  return tlv(Tag.GENERALIZED_TIME, Uint8Array.from(`${y}${rest}`, (c) => c.charCodeAt(0)));
}
