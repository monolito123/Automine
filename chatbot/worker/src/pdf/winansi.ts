/**
 * Codificação WinAnsi (a das fontes simples do PDF): cobre todo o português, aspas tipográficas, travessão, "º", "§"
 * e "€". O que não existe nela vira um equivalente próximo (ex.: "≤" → "<=") ou some, para o PDF nunca mostrar
 * quadradinhos.
 *
 * O texto codificado é uma string em que cada caractere é um byte (0 a 255): assim a diagramação mede e corta sem
 * criar vetores de bytes por palavra, e o conteúdo da página vira bytes uma única vez no fim.
 */
import { MARKS } from "../util";

const HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** Unicode → código WinAnsi. */
export const UNICODE_TO_WINANSI = new Map<number, number>();
for (let code = 0x20; code <= 0xff; code++) {
  if (code >= 0x7f && code <= 0x9f) continue;
  UNICODE_TO_WINANSI.set(code, code);
}
for (const [code, cp] of Object.entries(HIGH)) UNICODE_TO_WINANSI.set(cp, Number(code));

const SUBSTITUTES: Record<string, string> = {
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2212": "-", "\u2015": "\u2014", "\u2264": "<=", "\u2265": ">=",
  "\u2192": "->", "\u2190": "<-", "\u2194": "<->", "\u2713": "v", "\u2714": "v", "\u2715": "x", "\u2716": "x",
  // espaços finos viram espaço comum; os que não quebram linha viram espaço inseparável
  "\u2002": " ", "\u2003": " ", "\u2008": " ", "\u2009": " ", "\u200a": " ", "\u2007": "\u00a0", "\u202f": "\u00a0",
  "\u2032": "'", "\u2033": "\"", "\u2044": "/", "\u2219": "\u00b7", "\u22c5": "\u00b7",
  "\u2248": "~", "\u2260": "!=", "\u221e": "inf.", "\u0160": "S", "\u0161": "s", "\u017d": "Z", "\u017e": "z",
  "\u0178": "Y", "\u0192": "f", "\u2020": "+", "\u2021": "+", "\u2030": "%o", "\u00b5": "u",
};

/** Hífen opcional, caracteres de largura zero, seletor de variação e emojis: somem (salvo os da tabela acima). */
const DROP = /[\u00ad\u200b-\u200d\u2060\ufeff\ufe0f\u{1f000}-\u{1faff}\u{2600}-\u{27bf}\u{2b00}-\u{2bff}]/u;

/**
 * Texto → WinAnsi (string de bytes). `supported` diz quais códigos (32 a 255) a fonte tem; o que faltar é trocado por
 * um equivalente (tabela acima ou a letra sem acento) e, em último caso, por "?". Quebras "\n" são mantidas; os demais
 * caracteres de controle viram espaço.
 */
export function toWinAnsi(text: string, supported: (code: number) => boolean): string {
  // caminho rápido: ASCII imprimível e Latin-1 que a fonte tem (o mesmo código em Unicode e em WinAnsi)
  let i = 0;
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) continue;
    if ((c >= 0x20 && c < 0x7f) || (c >= 0xa0 && c <= 0xff && c !== 0xad)) {
      if (!supported(c)) break;
    } else break;
  }
  if (i === text.length) return text;

  let out = text.slice(0, i);
  const push = (ch: string, depth: number): void => {
    const cp = ch.codePointAt(0)!;
    if (cp === 10) {
      out += "\n";
      return;
    }
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) {
      out += " ";
      return;
    }
    if (DROP.test(ch) && SUBSTITUTES[ch] === undefined) return;
    const code = UNICODE_TO_WINANSI.get(cp);
    if (code !== undefined && supported(code)) {
      out += String.fromCharCode(code);
      return;
    }
    if (depth > 2) {
      out += "?";
      return;
    }
    const sub = SUBSTITUTES[ch];
    if (sub !== undefined && sub !== ch) {
      for (const c of sub) push(c, depth + 1);
      return;
    }
    const base = ch.normalize("NFKD").replace(MARKS, "");
    if (base && base !== ch) {
      for (const c of base) push(c, depth + 1);
      return;
    }
    out += "?";
  };
  for (const ch of text.slice(i)) push(ch, 0);
  return out;
}

/** WinAnsi (string de bytes) de volta para Unicode (testes e extração de texto). */
export function fromWinAnsi(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const b = s.charCodeAt(i);
    out += String.fromCodePoint(HIGH[b] ?? b);
  }
  return out;
}
