/** Leitura do XML da NF-e/NFC-e (modelo 55/65) — formato oficial, leitura exata e sem custo. */
import { pyFloat } from "./pyre";
import { child, children, descendant, parseXml, path, type XmlElement } from "./xml";

export const NFE_NS = "http://www.portalfiscal.inf.br/nfe";

export interface NfeItem {
  codigo: string | null;
  gtin: string | null;
  descricao: string | null;
  ncm: string | null;
  cfop: string | null;
  unidade: string | null;
  quantidade: number;
  valor_unitario: number;
  valor: number;
  cst: string | null;
  csosn: string | null;
  icms_st: boolean;
}

export interface Nfe {
  chave: string;
  modelo: string | null;
  numero: string | null;
  data: string;
  tipo: "entrada" | "saida";
  emitente: { cnpj: string | null; nome: string | null };
  destinatario: { cnpj: string | null; nome: string | null };
  valor_total: number;
  frete: number;
  itens: NfeItem[];
}

function t(node: XmlElement | null, steps: string): string | null {
  if (!node) return null;
  const found = path(node, steps, NFE_NS);
  return found && found.text ? found.text.trim() : null;
}

function f(node: XmlElement | null, steps: string): number {
  const v = pyFloat(t(node, steps) || "0");
  return v === null ? 0 : v;
}

export function isNfe(data: Uint8Array): boolean {
  const head = new TextDecoder("utf-8").decode(data.subarray(0, 4000));
  return head.includes("portalfiscal.inf.br/nfe") && (head.includes("<infNFe") || head.includes("<nfeProc") || head.includes("<NFe"));
}

export function parseNfe(data: Uint8Array | string, clientCnpj: string | null = null): Nfe {
  const root = parseXml(data);
  const inf = descendant(root, "infNFe", NFE_NS);
  if (!inf) throw new Error("XML sem infNFe");
  const ide = child(inf, "ide", NFE_NS);
  const emit = child(inf, "emit", NFE_NS);
  const dest = child(inf, "dest", NFE_NS);
  const total = path(inf, "total/ICMSTot", NFE_NS);
  const emitCnpj = t(emit, "CNPJ") || t(emit, "CPF");
  const destCnpj = t(dest, "CNPJ") || t(dest, "CPF");
  const tipo = clientCnpj && emitCnpj === clientCnpj ? (t(ide, "tpNF") !== "0" ? "saida" : "entrada") : "entrada";
  const itens: NfeItem[] = [];
  for (const det of children(inf, "det", NFE_NS)) {
    const prod = child(det, "prod", NFE_NS);
    const icms = path(det, "imposto/ICMS", NFE_NS);
    const group = icms && icms.children.length ? icms.children[0]! : null;
    itens.push({
      codigo: t(prod, "cProd"),
      gtin: t(prod, "cEAN"),
      descricao: t(prod, "xProd"),
      ncm: t(prod, "NCM"),
      cfop: t(prod, "CFOP"),
      unidade: t(prod, "uCom"),
      quantidade: f(prod, "qCom"),
      valor_unitario: f(prod, "vUnCom"),
      valor: f(prod, "vProd") - f(prod, "vDesc"),
      cst: t(group, "CST"),
      csosn: t(group, "CSOSN"),
      icms_st: Boolean(f(group, "vICMSST") || f(group, "vICMSSTRet")),
    });
  }
  const issued = t(ide, "dhEmi") || t(ide, "dEmi") || "";
  const key = (inf.attrs.Id || "").replace(/NFe/g, "");
  return {
    chave: key,
    modelo: t(ide, "mod"),
    numero: t(ide, "nNF"),
    data: issued.slice(0, 10),
    tipo,
    emitente: { cnpj: emitCnpj, nome: t(emit, "xNome") },
    destinatario: { cnpj: destCnpj, nome: t(dest, "xNome") },
    valor_total: f(total, "vNF"),
    frete: f(total, "vFrete"),
    itens,
  };
}
