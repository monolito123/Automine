/**
 * CMS SignedData (o "envelope" das assinaturas de PDF — PAdES/CAdES e adbe.pkcs7.detached): leitura, conferência do
 * resumo e da assinatura do signatário, horário declarado e carimbo do tempo; e montagem da assinatura da Automine.
 */
import {
  child,
  concatBytes,
  ctx,
  encInt,
  encNull,
  encOctets,
  encOid,
  integer,
  isContext,
  octets,
  oid,
  parse,
  raw,
  seq,
  setOf,
  Tag,
  time,
  tlv,
  type Node,
} from "./asn1";
import { DIGEST_OIDS, digest, ecdsaRawToDer, HASH_OID, isWeakDigest, verifySignature, type HashName } from "./verify";
import { algId, parseCertificate, parseName, type AlgId, type Certificate, type Name } from "./x509";
import { bytesToHex } from "../util";

export const CMS_OID = {
  DATA: "1.2.840.113549.1.7.1",
  SIGNED_DATA: "1.2.840.113549.1.7.2",
  CONTENT_TYPE: "1.2.840.113549.1.9.3",
  MESSAGE_DIGEST: "1.2.840.113549.1.9.4",
  SIGNING_TIME: "1.2.840.113549.1.9.5",
  SIGNING_CERT: "1.2.840.113549.1.9.16.2.12",
  SIGNING_CERT_V2: "1.2.840.113549.1.9.16.2.47",
  TIMESTAMP_TOKEN: "1.2.840.113549.1.9.16.2.14",
  TST_INFO: "1.2.840.113549.1.9.16.1.4",
} as const;

export interface SignerInfo {
  issuer: Name | null;
  serial: bigint | null;
  ski: string | null;
  digestAlg: string;
  /** atributos assinados já com a etiqueta SET (é sobre eles que a assinatura é feita) */
  signedAttrs: Uint8Array | null;
  attrs: Map<string, Node[]>;
  sigAlg: AlgId;
  signature: Uint8Array;
  unsigned: Map<string, Node[]>;
}

export interface SignedData {
  eContentType: string;
  eContent: Uint8Array | null;
  certificates: Certificate[];
  signers: SignerInfo[];
}

function attributes(n: Node): Map<string, Node[]> {
  const out = new Map<string, Node[]>();
  for (const a of n.children) {
    const type = oid(child(a, 0));
    out.set(type, [...(out.get(type) ?? []), ...child(a, 1).children]);
  }
  return out;
}

/** Atributos assinados como SET (DER): troca a etiqueta [0] implícita por SET, refazendo se veio em BER. */
function signedAttrsAsSet(n: Node): Uint8Array {
  if (n.bodyEnd === n.end) {
    const bytes = raw(n).slice();
    bytes[0] = Tag.SET;
    return bytes;
  }
  return tlv(Tag.SET, n.children.map(raw));
}

export function parseSignedData(der: Uint8Array): SignedData {
  const ci = parse(der);
  if (oid(child(ci, 0)) !== CMS_OID.SIGNED_DATA) throw new Error("não é um CMS SignedData");
  const sd = child(child(ci, 1), 0);
  const encap = child(sd, 2);
  const eContentType = oid(child(encap, 0));
  const eNode = encap.children[1];
  const eContent = eNode && isContext(eNode, 0) ? octets(child(eNode, 0)) : null;
  const certificates: Certificate[] = [];
  let signerSet: Node | null = null;
  for (const n of sd.children.slice(3)) {
    if (isContext(n, 0)) {
      for (const c of n.children) {
        if (c.tag !== Tag.SEQUENCE) continue; // certificados de atributo e outros formatos ficam de fora
        try {
          certificates.push(parseCertificate(raw(c).slice()));
        } catch {
          // certificado ilegível: ignorado (a cadeia é procurada nos demais)
        }
      }
    } else if (n.tag === Tag.SET) signerSet = n;
  }
  const signers: SignerInfo[] = [];
  for (const si of signerSet?.children ?? []) {
    let i = 1;
    const sid = child(si, i++);
    let issuer: Name | null = null;
    let serial: bigint | null = null;
    let ski: string | null = null;
    if (isContext(sid, 0)) ski = bytesToHex(octets(sid));
    else {
      issuer = parseName(child(sid, 0));
      serial = integer(child(sid, 1));
    }
    const digestAlg = oid(child(child(si, i++), 0));
    let signedAttrs: Uint8Array | null = null;
    let attrs = new Map<string, Node[]>();
    if (isContext(child(si, i), 0)) {
      const n = child(si, i++);
      signedAttrs = signedAttrsAsSet(n);
      attrs = attributes(n);
    }
    const sigAlg = algId(child(si, i++));
    const signature = octets(child(si, i++));
    const u = si.children[i];
    signers.push({ issuer, serial, ski, digestAlg, signedAttrs, attrs, sigAlg, signature, unsigned: u && isContext(u, 1) ? attributes(u) : new Map() });
  }
  return { eContentType, eContent, certificates, signers };
}

export function findSignerCert(si: SignerInfo, certs: Certificate[]): Certificate | null {
  return (
    certs.find((c) => (si.ski ? c.ski === si.ski : c.serial === si.serial && si.issuer !== null && c.issuer.key === si.issuer.key)) ?? null
  );
}

export interface CmsCheck {
  /** o resumo assinado confere com o conteúdo (o arquivo não mudou) */
  intact: boolean;
  /** a assinatura matemática confere, com algoritmos aceitos */
  valid: boolean;
  signer: Certificate | null;
  certificates: Certificate[];
  /** horário declarado pelo signatário (atributo signingTime) */
  signingTime: number | null;
  /** horário do carimbo do tempo, quando íntegro */
  timestamp: number | null;
  problems: string[];
}

/**
 * Confere um CMS SignedData sobre `data` (conteúdo destacado, como nos PDFs). Sem rede: só integridade e assinatura;
 * a cadeia de confiança é conferida à parte.
 */
export async function checkSignedData(der: Uint8Array, data: Uint8Array | null, depth = 0): Promise<CmsCheck> {
  const out: CmsCheck = { intact: false, valid: false, signer: null, certificates: [], signingTime: null, timestamp: null, problems: [] };
  let sd: SignedData;
  try {
    sd = parseSignedData(der);
  } catch (exc) {
    out.problems.push(`assinatura ilegível (${(exc as Error).message})`);
    return out;
  }
  out.certificates = sd.certificates;
  const si = sd.signers[0];
  if (!si) {
    out.problems.push("assinatura sem signatário");
    return out;
  }
  if (sd.signers.length > 1) out.problems.push("mais de um signatário no mesmo envelope; só o primeiro foi conferido");
  const content = sd.eContent ?? data;
  if (!content) {
    out.problems.push("assinatura sem conteúdo para conferir");
    return out;
  }
  const signer = findSignerCert(si, sd.certificates);
  out.signer = signer;
  const hash = DIGEST_OIDS[si.digestAlg];
  if (!hash || hash === "MD2" || hash === "MD5" || hash === "SHA-224") {
    out.problems.push(`algoritmo de resumo não suportado (${hash ?? si.digestAlg})`);
    return out;
  }
  const weak = isWeakDigest(hash);
  if (weak) out.problems.push(`algoritmo de resumo fraco (${hash})`);

  const md = await digest(hash, content);
  let typeOk = true;
  if (si.signedAttrs) {
    const mdAttr = si.attrs.get(CMS_OID.MESSAGE_DIGEST)?.[0];
    out.intact = !!mdAttr && equalBytes(octets(mdAttr), md);
    const ct = si.attrs.get(CMS_OID.CONTENT_TYPE)?.[0];
    typeOk = !!ct && oid(ct) === sd.eContentType;
    if (!typeOk) out.problems.push("tipo de conteúdo assinado não confere");
    const st = si.attrs.get(CMS_OID.SIGNING_TIME)?.[0];
    if (st) {
      try {
        out.signingTime = time(st);
      } catch {
        // horário malformado: ignorado
      }
    }
  }
  if (!signer) {
    out.problems.push("certificado do signatário não veio junto da assinatura");
    return out;
  }
  const signed = si.signedAttrs ?? content;
  const v = await verifySignature(signer.spki, signer.keyAlg, si.sigAlg, signed, si.signature, hash);
  if (!si.signedAttrs) out.intact = v.ok;
  if (v.problem) out.problems.push(v.problem);
  out.valid = out.intact && v.ok && !weak && typeOk;

  // carimbo do tempo (RFC 3161) sobre o valor da assinatura
  const tst = si.unsigned.get(CMS_OID.TIMESTAMP_TOKEN)?.[0];
  if (tst && depth === 0) {
    try {
      out.timestamp = await timestampTime(raw(tst), si.signature);
    } catch {
      out.timestamp = null;
    }
  }
  return out;
}

/** Horário de um carimbo do tempo íntegro sobre `signature` (null se não conferir). */
async function timestampTime(token: Uint8Array, signature: Uint8Array): Promise<number | null> {
  const sd = parseSignedData(token);
  if (sd.eContentType !== CMS_OID.TST_INFO || !sd.eContent) return null;
  const info = parse(sd.eContent);
  const imprint = child(info, 2);
  const hash = DIGEST_OIDS[oid(child(child(imprint, 0), 0))];
  if (!hash || isWeakDigest(hash) || hash === "SHA-224") return null;
  const expected = await digest(hash as HashName, signature);
  if (!equalBytes(octets(child(imprint, 1)), expected)) return null;
  const check = await checkSignedData(token, null, 1);
  if (!check.intact || !check.valid) return null;
  return time(child(info, 4));
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ------------------------------------------------------------------------------- assinatura própria

export interface SigningKey {
  key: CryptoKey;
  kind: "rsa" | "ecdsa";
  /** tamanho de cada metade da assinatura ECDSA (32, 48, 66) */
  ecSize?: number;
}

const SIG_OID = { rsa: "1.2.840.113549.1.1.11", ecdsa: "1.2.840.10045.4.3.2" } as const;

/**
 * Monta um CMS SignedData destacado no perfil PAdES básico (B-B): content-type, message-digest e
 * signing-certificate-v2 assinados; sem signingTime (o horário vai no /M do PDF).
 */
export async function createSignedData(md: Uint8Array, signer: SigningKey, cert: Certificate, chain: Certificate[] = []): Promise<Uint8Array> {
  const sha256 = HASH_OID["SHA-256"];
  const certHash = await digest("SHA-256", cert.der);
  const essCertIdV2 = seq(encOctets(certHash), seq(seq(ctx(4, cert.issuer.raw)), encInt(cert.serial)));
  const attrs = [
    seq(encOid(CMS_OID.CONTENT_TYPE), setOf(encOid(CMS_OID.DATA))),
    seq(encOid(CMS_OID.MESSAGE_DIGEST), setOf(encOctets(md))),
    seq(encOid(CMS_OID.SIGNING_CERT_V2), setOf(seq(seq(essCertIdV2)))),
  ];
  const signedAttrsSet = setOf(...attrs);
  const toSign = signedAttrsSet;
  let signature: Uint8Array;
  if (signer.kind === "rsa") {
    signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, signer.key, toSign));
  } else {
    const rawSig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.key, toSign));
    signature = ecdsaRawToDer(rawSig);
  }
  const signedAttrsImplicit = concatBytes([Uint8Array.of(0xa0), signedAttrsSet.subarray(1)]);
  const sigAlg = signer.kind === "rsa" ? seq(encOid(SIG_OID.rsa), encNull()) : seq(encOid(SIG_OID.ecdsa));
  const signerInfo = seq(
    encInt(1),
    seq(cert.issuer.raw, encInt(cert.serial)),
    seq(encOid(sha256), encNull()),
    signedAttrsImplicit,
    sigAlg,
    encOctets(signature),
  );
  const certs = [cert, ...chain.filter((c) => !equalBytes(c.der, cert.der))];
  const signedData = seq(
    encInt(1),
    setOf(seq(encOid(sha256), encNull())),
    seq(encOid(CMS_OID.DATA)),
    tlv(0xa0, certs.map((c) => c.der)),
    setOf(signerInfo),
  );
  return seq(encOid(CMS_OID.SIGNED_DATA), ctx(0, signedData));
}

/** Chave privada PKCS#8 (PEM ou DER) pronta para assinar, conforme o tipo de chave do certificado. */
export async function importSigningKey(pkcs8: Uint8Array, cert: Certificate): Promise<SigningKey> {
  if (cert.keyAlg.oid === "1.2.840.113549.1.1.1") {
    const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    return { key, kind: "rsa" };
  }
  if (cert.keyAlg.oid === "1.2.840.10045.2.1" && cert.keyAlg.params) {
    const curves: Record<string, [string, number]> = {
      "1.2.840.10045.3.1.7": ["P-256", 32],
      "1.3.132.0.34": ["P-384", 48],
      "1.3.132.0.35": ["P-521", 66],
    };
    const c = curves[oid(cert.keyAlg.params)];
    if (!c) throw new Error("curva da chave não suportada");
    const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: c[0] }, false, ["sign"]);
    return { key, kind: "ecdsa", ecSize: c[1] };
  }
  throw new Error("tipo de chave não suportado para assinar (use RSA ou ECDSA)");
}

