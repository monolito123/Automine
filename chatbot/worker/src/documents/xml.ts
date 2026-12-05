/**
 * Leitor de XML pequeno e sem dependências (o Worker não tem DOMParser): elementos com espaço de nomes resolvido,
 * atributos e o texto como no ElementTree do Python (`.text` é o texto antes do primeiro filho).
 *
 * Segurança como no defusedxml: DTD com entidades é recusado (sem expansão de entidades nem acesso externo).
 */

export interface XmlElement {
  /** nome sem prefixo */
  name: string;
  /** espaço de nomes (URI) ou "" */
  ns: string;
  attrs: Record<string, string>;
  /** texto antes do primeiro elemento filho (ElementTree `.text`); null se não houver */
  text: string | null;
  children: XmlElement[];
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function decodeEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][\w.-]*);?/g, (whole, ent: string) => {
    if (!whole.endsWith(";")) throw new XmlError("not well-formed (invalid token)");
    if (ent.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(Number.parseInt(ent.slice(1), 10));
    const v = ENTITIES[ent];
    if (v === undefined) throw new XmlError(`undefined entity &${ent};`);
    return v;
  });
}

/** Fim de linha do XML: \r\n e \r viram \n (o que o parser do Python também faz). */
function eol(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE(?:[^>[]|\[[\s\S]*?\])*>|<(\/?)([^\s/>!?]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

interface Frame {
  el: XmlElement;
  qname: string;
  nsmap: Map<string, string>;
}

/** Decodifica os bytes do XML respeitando a declaração de codificação (UTF-8 por padrão). */
export function decodeXml(data: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(data.subarray(0, 200));
  const m = /^\s*<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(head.replace(/^\ufeff|^ï»¿/, ""));
  const enc = (m?.[1] ?? "utf-8").toLowerCase();
  if (["iso-8859-1", "latin1", "latin-1", "windows-1252", "cp1252", "us-ascii", "ascii"].includes(enc)) {
    return new TextDecoder("windows-1252").decode(data);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    throw new XmlError("not well-formed (invalid token)");
  }
}

export function parseXml(input: string | Uint8Array): XmlElement {
  const text = typeof input === "string" ? input : decodeXml(input);
  const stack: Frame[] = [];
  let root: XmlElement | null = null;
  let last = 0;
  const appendText = (chunk: string): void => {
    if (!chunk) return;
    const top = stack[stack.length - 1];
    if (!top) {
      if (chunk.trim()) throw new XmlError("not well-formed (invalid token)");
      return;
    }
    if (top.el.children.length === 0) top.el.text = (top.el.text ?? "") + chunk;
  };
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(text); m; m = TOKEN.exec(text)) {
    appendText(eol(decodeEntities(text.slice(last, m.index))));
    last = TOKEN.lastIndex;
    const tok = m[0];
    if (tok.startsWith("<!--") || tok.startsWith("<?")) continue;
    if (tok.startsWith("<![CDATA[")) {
      appendText(eol(m[1] ?? ""));
      continue;
    }
    if (tok.startsWith("<!DOCTYPE")) {
      if (/<!ENTITY/i.test(tok)) throw new XmlError("DTD com entidades não é aceito");
      continue;
    }
    const closing = m[2] === "/";
    const qname = m[3]!;
    if (closing) {
      const top = stack.pop();
      if (!top || top.qname !== qname) throw new XmlError("mismatched tag");
      continue;
    }
    if (root && stack.length === 0) throw new XmlError("junk after document element");
    const parentMap = stack[stack.length - 1]?.nsmap ?? new Map<string, string>([["xml", "http://www.w3.org/XML/1998/namespace"]]);
    let nsmap = parentMap;
    const rawAttrs: [string, string][] = [];
    const attrText = m[4] ?? "";
    ATTR.lastIndex = 0;
    for (let a = ATTR.exec(attrText); a; a = ATTR.exec(attrText)) {
      const value = eol(decodeEntities(a[2] ?? a[3] ?? ""));
      const name = a[1]!;
      if (name === "xmlns" || name.startsWith("xmlns:")) {
        if (nsmap === parentMap) nsmap = new Map(parentMap);
        nsmap.set(name === "xmlns" ? "" : name.slice(6), value);
      } else {
        rawAttrs.push([name, value]);
      }
    }
    const colon = qname.indexOf(":");
    const prefix = colon < 0 ? "" : qname.slice(0, colon);
    const local = colon < 0 ? qname : qname.slice(colon + 1);
    const ns = nsmap.get(prefix);
    if (prefix && ns === undefined) throw new XmlError(`unbound prefix ${prefix}`);
    const attrs: Record<string, string> = {};
    for (const [name, value] of rawAttrs) {
      const c = name.indexOf(":");
      attrs[c < 0 ? name : name.slice(c + 1)] = value;
    }
    const el: XmlElement = { name: local, ns: ns ?? "", attrs, text: null, children: [] };
    const parent = stack[stack.length - 1];
    if (parent) parent.el.children.push(el);
    else root = el;
    if (m[5] !== "/") stack.push({ el, qname, nsmap });
  }
  appendText(text.slice(last));
  if (!root || stack.length) throw new XmlError(root ? "unclosed token" : "no element found");
  return root;
}

/** Primeiro filho com o nome (e o espaço de nomes) pedido — `find("n:nome")`. */
export function child(el: XmlElement | null | undefined, name: string, ns?: string): XmlElement | null {
  if (!el) return null;
  for (const c of el.children) if (c.name === name && (ns === undefined || c.ns === ns)) return c;
  return null;
}

/** Todos os filhos com o nome — `findall("n:nome")`. */
export function children(el: XmlElement | null | undefined, name: string, ns?: string): XmlElement[] {
  if (!el) return [];
  return el.children.filter((c) => c.name === name && (ns === undefined || c.ns === ns));
}

/** Caminho de filhos "a/b/c" — `find("n:a/n:b")`. */
export function path(el: XmlElement | null | undefined, steps: string, ns?: string): XmlElement | null {
  let cur: XmlElement | null = el ?? null;
  for (const step of steps.split("/")) {
    cur = child(cur, step, ns);
    if (!cur) return null;
  }
  return cur;
}

/** Primeiro descendente (sem contar o próprio elemento), em ordem de documento — `find(".//n:nome")`. */
export function descendant(el: XmlElement, name: string, ns?: string): XmlElement | null {
  for (const c of el.children) {
    if (c.name === name && (ns === undefined || c.ns === ns)) return c;
    const found = descendant(c, name, ns);
    if (found) return found;
  }
  return null;
}
