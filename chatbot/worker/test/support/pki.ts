/**
 * Cadeia de certificados de TESTE (raiz → intermediária → titular), no formato da ICP-Brasil/gov.br.
 *
 * Só para testes: nada aqui tem valor jurídico, e a raiz de teste só é aceita quando é passada de propósito como
 * cadeia de confiança. Mesmo perfil do antigo devtools/pki.py (EC P-256, SHA-256, CPF no otherName 2.16.76.1.3.1).
 */
import {
  bitString,
  child,
  ctx,
  ctxPrim,
  encBits,
  encBool,
  encInt,
  encOctets,
  encOid,
  encPrintable,
  encTime,
  encUtf8,
  parse,
  seq,
  setOf,
  tlv,
} from "../../src/crypto/asn1";
import { trustFromCertificates, type TrustStore } from "../../src/crypto/trust";
import { ecdsaRawToDer } from "../../src/crypto/verify";

const DAY = 86_400_000;

export interface Issued {
  keys: CryptoKeyPair;
  der: Uint8Array;
  /** nome do titular em DER */
  subject: Uint8Array;
  ski: Uint8Array;
  pkcs8: Uint8Array;
  kind: "ec" | "rsa";
}

function name(cn: string, org = "ICP-Brasil Teste"): Uint8Array {
  return seq(
    setOf(seq(encOid("2.5.4.6"), encPrintable("BR"))),
    setOf(seq(encOid("2.5.4.10"), encUtf8(org))),
    setOf(seq(encOid("2.5.4.3"), encUtf8(cn))),
  );
}

function ext(oid: string, critical: boolean, value: Uint8Array): Uint8Array {
  return critical ? seq(encOid(oid), encBool(true), encOctets(value)) : seq(encOid(oid), encOctets(value));
}

/** identificador de chave = SHA-1 da chave pública (método 1 da RFC 5280) */
async function keyId(spki: Uint8Array): Promise<Uint8Array> {
  const bits = bitString(child(parse(spki), 1)).bytes;
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bits));
}

async function newKeys(kind: "ec" | "rsa"): Promise<CryptoKeyPair> {
  return kind === "ec"
    ? ((await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair)
    : ((await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair);
}

function serial(): Uint8Array {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] = (b[0]! & 0x7f) | 0x01;
  return b;
}

interface Spec {
  subject: Uint8Array;
  issuer: Issued | null;
  kind: "ec" | "rsa";
  notBefore: number;
  notAfter: number;
  extensions: (ski: Uint8Array) => Uint8Array[];
}

async function issue(spec: Spec): Promise<Issued> {
  const keys = await newKeys(spec.kind);
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer);
  const ski = await keyId(spki);
  const signerKeys = spec.issuer?.keys ?? keys;
  const issuerName = spec.issuer?.subject ?? spec.subject;
  const issuerKind = spec.issuer?.kind ?? spec.kind;
  const sigAlg = issuerKind === "ec" ? seq(encOid("1.2.840.10045.4.3.2")) : seq(encOid("1.2.840.113549.1.1.11"), Uint8Array.of(5, 0));
  const tbs = seq(
    ctx(0, encInt(2)),
    encInt(serial()),
    sigAlg,
    issuerName,
    seq(encTime(spec.notBefore), encTime(spec.notAfter)),
    spec.subject,
    spki,
    ctx(3, seq(...spec.extensions(ski))),
  );
  const raw = new Uint8Array(
    issuerKind === "ec"
      ? await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signerKeys.privateKey, tbs)
      : await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, signerKeys.privateKey, tbs),
  );
  const signature = issuerKind === "ec" ? ecdsaRawToDer(raw) : raw;
  const der = seq(tbs, sigAlg, encBits(signature));
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
  return { keys, der, subject: spec.subject, ski, pkcs8, kind: spec.kind };
}

const aki = (issuer: Issued): Uint8Array => ext("2.5.29.35", false, seq(ctxPrim(0, issuer.ski)));

export async function makeCa(cn: string, issuer: Issued | null = null, now = Date.now()): Promise<Issued> {
  return issue({
    subject: name(cn),
    issuer,
    kind: "ec",
    notBefore: now - 30 * DAY,
    notAfter: now + 3650 * DAY,
    extensions: (ski) => [
      ext("2.5.29.19", true, seq(encBool(true))),
      // digitalSignature, keyCertSign, cRLSign
      ext("2.5.29.15", true, encBits(Uint8Array.of(0x86), 1)),
      ext("2.5.29.14", false, encOctets(ski)),
      ...(issuer ? [aki(issuer)] : []),
    ],
  });
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const otherName = (oid: string, value: string): Uint8Array => tlv(0xa0, [encOid(oid), ctx(0, encOctets(ascii(value)))]);

export interface PersonOptions {
  birth?: string;
  cnWithCpf?: boolean;
  cnpj?: string | null;
  kind?: "ec" | "rsa";
  /** sem "não repúdio" no uso de chave */
  noNonRepudiation?: boolean;
  notBefore?: number;
  notAfter?: number;
}

export async function makePerson(issuer: Issued, personName: string, cpf: string, opts: PersonOptions = {}): Promise<Issued> {
  const now = Date.now();
  const cn = opts.cnWithCpf === false ? personName : `${personName}:${opts.cnpj || cpf}`;
  const others = [otherName("2.16.76.1.3.1", (opts.birth ?? "01011980") + cpf + "0".repeat(11))];
  if (opts.cnpj) others.push(otherName("2.16.76.1.3.3", opts.cnpj));
  return issue({
    subject: name(cn),
    issuer,
    kind: opts.kind ?? "ec",
    notBefore: opts.notBefore ?? now - DAY,
    notAfter: opts.notAfter ?? now + 365 * DAY,
    extensions: () => [
      ext("2.5.29.19", true, seq()),
      // digitalSignature + contentCommitment (não repúdio)
      ext("2.5.29.15", true, opts.noNonRepudiation ? encBits(Uint8Array.of(0x80), 7) : encBits(Uint8Array.of(0xc0), 6)),
      ext("2.5.29.17", false, seq(...others)),
      aki(issuer),
    ],
  });
}

function pem(label: string, der: Uint8Array): string {
  const b64 = Buffer.from(der).toString("base64");
  return `-----BEGIN ${label}-----\n${b64.replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;
}

export const certPem = (...certs: Issued[]): string => certs.map((c) => pem("CERTIFICATE", c.der)).join("");
export const keyPem = (who: Issued): string => pem("PRIVATE KEY", who.pkcs8);

export interface DevPki {
  root: Issued;
  intermediate: Issued;
  trust: TrustStore;
}

/** `now`: data de referência da validade das ACs (o relógio simulado dos testes de conversa). */
export async function buildPki(now = Date.now()): Promise<DevPki> {
  const root = await makeCa("AC Raiz de Teste do Governo v1", null, now);
  const intermediate = await makeCa("AC Final de Teste v1", root, now);
  return { root, intermediate, trust: trustFromCertificates([root.der, intermediate.der]) };
}
