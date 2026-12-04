/**
 * Certificados X.509: leitura dos campos que a validação usa (nomes, validade, chave, restrições básicas, uso de
 * chave, identificadores de chave e os campos ICP-Brasil do SubjectAltName) e a identidade do titular (nome, CPF,
 * CNPJ) no padrão gov.br/ICP-Brasil.
 */
import { bitString, bool, child, content, integer, isContext, octets, oid, parseExact, raw, smallInt, Tag, text, time, type Node } from "./asn1";
import { base64ToBytes, bytesToHex, onlyDigits, validCpf } from "../util";

export const OID = {
  CN: "2.5.4.3",
  SERIAL_NUMBER: "2.5.4.5",
  OU: "2.5.4.11",
  SKI: "2.5.29.14",
  KEY_USAGE: "2.5.29.15",
  SAN: "2.5.29.17",
  BASIC_CONSTRAINTS: "2.5.29.19",
  NAME_CONSTRAINTS: "2.5.29.30",
  AKI: "2.5.29.35",
  EKU: "2.5.29.37",
  /** ICP-Brasil: nascimento (8) + CPF (11) + NIS (11) + RG (15) + órgão/UF */
  PF_DATA: "2.16.76.1.3.1",
  /** ICP-Brasil: CNPJ da pessoa jurídica (e-CNPJ) */
  PJ_CNPJ: "2.16.76.1.3.3",
} as const;

/**
 * Extensões críticas que a validação de caminho aceita — as mesmas do pyhanko-certvalidator, menos restrições de
 * nome (que não processamos; a ICP-Brasil não usa).
 */
export const SUPPORTED_CRITICAL = new Set([
  "1.3.6.1.5.5.7.1.1", // authorityInfoAccess
  "2.5.29.35", // authorityKeyIdentifier
  "2.5.29.19", // basicConstraints
  "2.5.29.31", // cRLDistributionPoints
  "2.5.29.37", // extKeyUsage
  "2.5.29.46", // freshestCRL
  "2.5.29.14", // subjectKeyIdentifier
  "2.5.29.15", // keyUsage
  "1.3.6.1.5.5.7.48.1.5", // ocspNoCheck
  "2.5.29.32", // certificatePolicies
  "2.5.29.33", // policyMappings
  "2.5.29.36", // policyConstraints
  "2.5.29.54", // inhibitAnyPolicy
  "2.5.29.17", // subjectAltName
  "1.3.6.1.5.5.7.1.3", // qcStatements
]);

export const KEY_USAGES = [
  "digital_signature",
  "non_repudiation",
  "key_encipherment",
  "data_encipherment",
  "key_agreement",
  "key_cert_sign",
  "crl_sign",
  "encipher_only",
  "decipher_only",
] as const;
export type KeyUsage = (typeof KEY_USAGES)[number];

export interface AlgId {
  oid: string;
  params?: Node;
}

export interface NameAttr {
  type: string;
  value: string;
}

export interface Name {
  raw: Uint8Array;
  /** atributos na ordem do certificado (RDNs com vários valores ficam em sequência) */
  attrs: NameAttr[];
  /** forma canônica para comparar nomes (sem diferença de maiúsculas, espaços ou tipo de cadeia) */
  key: string;
}

export interface Extension {
  oid: string;
  critical: boolean;
  value: Uint8Array;
}

export interface Certificate {
  der: Uint8Array;
  tbs: Uint8Array;
  version: number;
  serial: bigint;
  sigAlg: AlgId;
  signature: Uint8Array;
  issuer: Name;
  subject: Name;
  notBefore: number;
  notAfter: number;
  /** SubjectPublicKeyInfo inteiro (para importar a chave) */
  spki: Uint8Array;
  keyAlg: AlgId;
  extensions: Extension[];
  /** null quando não há a extensão de restrições básicas */
  ca: boolean | null;
  pathLen: number | null;
  keyUsage: Set<KeyUsage> | null;
  ski: string | null;
  aki: string | null;
  /** otherName do SubjectAltName (OID → texto) */
  otherNames: Map<string, string>;
}

export function algId(n: Node): AlgId {
  const o = oid(child(n, 0));
  const p = n.children[1];
  return p && p.tag !== Tag.NULL ? { oid: o, params: p } : { oid: o };
}

function canon(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function parseName(n: Node): Name {
  const attrs: NameAttr[] = [];
  const rdnKeys: string[] = [];
  for (const rdn of n.children) {
    const parts: string[] = [];
    for (const atv of rdn.children) {
      const type = oid(child(atv, 0));
      let value = "";
      try {
        value = text(child(atv, 1));
      } catch {
        value = bytesToHex(raw(child(atv, 1)));
      }
      attrs.push({ type, value });
      parts.push(`${type}=${canon(value)}`);
    }
    rdnKeys.push(parts.sort().join("+"));
  }
  return { raw: raw(n), attrs, key: rdnKeys.join(",") };
}

export const nameAttr = (name: Name, type: string): string | undefined => name.attrs.find((a) => a.type === type)?.value;

/** Nome legível (CN, ou a sequência de atributos). */
export function nameText(name: Name): string {
  return nameAttr(name, OID.CN) ?? name.attrs.map((a) => a.value).join(", ");
}

function parseOtherNames(ext: Uint8Array, out: Map<string, string>): void {
  const san = parseExact(ext);
  for (const gn of san.children) {
    if (!isContext(gn, 0)) continue; // otherName [0] IMPLICIT SEQUENCE { type-id, [0] EXPLICIT value }
    const typeId = oid(child(gn, 0));
    const holder = gn.children[1];
    if (!holder || !holder.children[0]) continue;
    const value = holder.children[0];
    let s: string;
    try {
      s = value.constructed ? String.fromCharCode(...octets(value)) : text(value);
    } catch {
      s = "";
    }
    if (!out.has(typeId)) out.set(typeId, s);
  }
}

export function parseCertificate(der: Uint8Array): Certificate {
  const cert = parseExact(der);
  const tbsNode = child(cert, 0);
  let i = 0;
  let version = 1;
  if (isContext(child(tbsNode, 0), 0)) {
    version = smallInt(child(child(tbsNode, 0), 0)) + 1;
    i = 1;
  }
  const serial = integer(child(tbsNode, i));
  const issuer = parseName(child(tbsNode, i + 2));
  const validity = child(tbsNode, i + 3);
  const subject = parseName(child(tbsNode, i + 4));
  const spkiNode = child(tbsNode, i + 5);
  const extensions: Extension[] = [];
  for (const n of tbsNode.children.slice(i + 6)) {
    if (!isContext(n, 3)) continue;
    for (const e of child(n, 0).children) {
      const hasCrit = e.children.length === 3;
      extensions.push({
        oid: oid(child(e, 0)),
        critical: hasCrit ? bool(child(e, 1)) : false,
        value: content(child(e, hasCrit ? 2 : 1)),
      });
    }
  }
  const out: Certificate = {
    der,
    tbs: raw(tbsNode),
    version,
    serial,
    sigAlg: algId(child(cert, 1)),
    signature: bitString(child(cert, 2)).bytes,
    issuer,
    subject,
    notBefore: time(child(validity, 0)),
    notAfter: time(child(validity, 1)),
    spki: raw(spkiNode),
    keyAlg: algId(child(spkiNode, 0)),
    extensions,
    ca: null,
    pathLen: null,
    keyUsage: null,
    ski: null,
    aki: null,
    otherNames: new Map(),
  };
  for (const e of extensions) {
    try {
      switch (e.oid) {
        case OID.BASIC_CONSTRAINTS: {
          const bc = parseExact(e.value);
          out.ca = false;
          for (const c of bc.children) {
            if (c.tag === Tag.BOOLEAN) out.ca = bool(c);
            else if (c.tag === Tag.INTEGER) out.pathLen = smallInt(c);
          }
          break;
        }
        case OID.KEY_USAGE: {
          const { bytes } = bitString(parseExact(e.value));
          const set = new Set<KeyUsage>();
          KEY_USAGES.forEach((name, bit) => {
            if ((bytes[bit >> 3] ?? 0) & (0x80 >> (bit & 7))) set.add(name);
          });
          out.keyUsage = set;
          break;
        }
        case OID.SKI:
          out.ski = bytesToHex(octets(parseExact(e.value)));
          break;
        case OID.AKI: {
          const aki = parseExact(e.value);
          const kid = aki.children.find((c) => isContext(c, 0));
          if (kid) out.aki = bytesToHex(octets(kid));
          break;
        }
        case OID.SAN:
          parseOtherNames(e.value, out.otherNames);
          break;
      }
    } catch {
      // extensão malformada: ignorada aqui; se for crítica, a validação do caminho recusa
      if (e.critical) out.extensions = out.extensions.map((x) => (x === e ? { ...x, oid: `${x.oid}#malformada` } : x));
    }
  }
  return out;
}

/** Certificados de um texto PEM (blocos CERTIFICATE). */
export function pemCertificates(pem: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const m of pem.matchAll(/-----BEGIN (?:X509 |TRUSTED )?CERTIFICATE-----([\s\S]*?)-----END (?:X509 |TRUSTED )?CERTIFICATE-----/g)) {
    out.push(base64ToBytes(m[1]!.replace(/\s+/g, "")));
  }
  return out;
}

/** Autoassinado no critério do asn1crypto ("yes" ou "maybe"): mesmo nome e identificadores de chave compatíveis. */
export function selfIssued(cert: Certificate): boolean {
  if (cert.subject.key !== cert.issuer.key) return false;
  return !cert.ski || !cert.aki || cert.ski === cert.aki;
}

// --------------------------------------------------------------------------------- identidade

function keepNumberGroups(value: string): string {
  return value.replace(/(?<=\d)[.\-/](?=\d)/g, "");
}

/** (nome, CPF, CNPJ) do titular — mesmas regras do validador anterior (CN "NOME:CPF", campos ICP-Brasil, etc.). */
export function certIdentity(cert: Certificate): { name: string; cpf: string | null; cnpj: string | null } {
  const cn = nameAttr(cert.subject, OID.CN) ?? "";
  let name = cn;
  let cpf: string | null = null;
  let cnpj: string | null = null;
  if (cn.includes(":")) {
    const idx = cn.lastIndexOf(":");
    const head = cn.slice(0, idx);
    const digits = onlyDigits(cn.slice(idx + 1));
    if (digits.length === 11 && validCpf(digits)) {
      name = head.trim();
      cpf = digits;
    } else if (digits.length === 14) {
      name = head.trim();
      cnpj = digits;
    }
  }
  const pf = cert.otherNames.get(OID.PF_DATA);
  if (!cpf && pf !== undefined) {
    const digits = onlyDigits(pf);
    if (digits.length >= 19 && validCpf(digits.slice(8, 19))) cpf = digits.slice(8, 19);
  }
  const pj = cert.otherNames.get(OID.PJ_CNPJ);
  if (!cnpj && pj !== undefined) {
    const digits = onlyDigits(pj);
    cnpj = digits.length >= 14 ? digits.slice(0, 14) : null;
  }
  if (!cpf) {
    outer: for (const a of cert.subject.attrs) {
      if (a.type !== OID.SERIAL_NUMBER && a.type !== OID.CN && a.type !== OID.OU) continue;
      for (const m of keepNumberGroups(a.value).matchAll(/(?<!\d)\d{11}(?!\d)/g)) {
        if (validCpf(m[0])) {
          cpf = m[0];
          break outer;
        }
      }
    }
  }
  return { name: name.trim(), cpf, cnpj };
}
