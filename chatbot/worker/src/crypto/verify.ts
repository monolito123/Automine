/**
 * Verificação de assinaturas com a WebCrypto do Worker: RSA PKCS#1 v1.5, RSA-PSS, ECDSA (P-256/384/521) e Ed25519.
 * Algoritmos fracos (MD5, SHA-1) são recusados, como no pyHanko.
 */
import { child, isContext, oid, parse, smallInt, unsignedBytes, type Node } from "./asn1";
import type { AlgId } from "./x509";

export type HashName = "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";

/** OID do resumo → nome WebCrypto (MD5/MD2/SHA-224 não são suportados). */
export const DIGEST_OIDS: Record<string, HashName | "MD5" | "MD2" | "SHA-224"> = {
  "1.2.840.113549.2.2": "MD2",
  "1.2.840.113549.2.5": "MD5",
  "1.3.14.3.2.26": "SHA-1",
  "2.16.840.1.101.3.4.2.4": "SHA-224",
  "2.16.840.1.101.3.4.2.1": "SHA-256",
  "2.16.840.1.101.3.4.2.2": "SHA-384",
  "2.16.840.1.101.3.4.2.3": "SHA-512",
};

export const HASH_OID: Record<HashName, string> = {
  "SHA-1": "1.3.14.3.2.26",
  "SHA-256": "2.16.840.1.101.3.4.2.1",
  "SHA-384": "2.16.840.1.101.3.4.2.2",
  "SHA-512": "2.16.840.1.101.3.4.2.3",
};

const WEAK = new Set(["MD2", "MD5", "SHA-1"]);

type Kind = "rsa" | "pss" | "ecdsa" | "ed25519";

/** OID do algoritmo de assinatura → tipo e resumo (null: vem do algoritmo de resumo do CMS). */
const SIG_ALGS: Record<string, { kind: Kind; hash: string | null }> = {
  "1.2.840.113549.1.1.1": { kind: "rsa", hash: null }, // rsaEncryption (comum no CMS)
  "1.2.840.113549.1.1.2": { kind: "rsa", hash: "MD2" },
  "1.2.840.113549.1.1.4": { kind: "rsa", hash: "MD5" },
  "1.2.840.113549.1.1.5": { kind: "rsa", hash: "SHA-1" },
  "1.2.840.113549.1.1.14": { kind: "rsa", hash: "SHA-224" },
  "1.2.840.113549.1.1.11": { kind: "rsa", hash: "SHA-256" },
  "1.2.840.113549.1.1.12": { kind: "rsa", hash: "SHA-384" },
  "1.2.840.113549.1.1.13": { kind: "rsa", hash: "SHA-512" },
  "1.2.840.113549.1.1.10": { kind: "pss", hash: null },
  "1.2.840.10045.2.1": { kind: "ecdsa", hash: null }, // id-ecPublicKey usado como algoritmo de assinatura
  "1.2.840.10045.4.1": { kind: "ecdsa", hash: "SHA-1" },
  "1.2.840.10045.4.3.1": { kind: "ecdsa", hash: "SHA-224" },
  "1.2.840.10045.4.3.2": { kind: "ecdsa", hash: "SHA-256" },
  "1.2.840.10045.4.3.3": { kind: "ecdsa", hash: "SHA-384" },
  "1.2.840.10045.4.3.4": { kind: "ecdsa", hash: "SHA-512" },
  "1.3.101.112": { kind: "ed25519", hash: null },
};

const CURVES: Record<string, { name: string; size: number }> = {
  "1.2.840.10045.3.1.7": { name: "P-256", size: 32 },
  "1.3.132.0.34": { name: "P-384", size: 48 },
  "1.3.132.0.35": { name: "P-521", size: 66 },
};

export type VerifyResult = { ok: boolean; problem?: string };

export function isWeakDigest(name: string | undefined): boolean {
  return !name || WEAK.has(name);
}

export async function digest(hash: HashName, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(hash, data));
}

/** Parâmetros RSASSA-PSS: (resumo, tamanho do sal); a MGF1 precisa usar o mesmo resumo. */
function pssParams(params: Node | undefined): { hash: string; salt: number } | null {
  let hash = "SHA-1";
  let mgfHash = "SHA-1";
  let salt = 20;
  for (const p of params?.children ?? []) {
    if (isContext(p, 0)) hash = DIGEST_OIDS[oid(child(child(p, 0), 0))] ?? "?";
    else if (isContext(p, 1)) {
      const mgf = child(p, 0);
      if (oid(child(mgf, 0)) !== "1.2.840.113549.1.1.8") return null; // só MGF1
      mgfHash = DIGEST_OIDS[oid(child(child(mgf, 1), 0))] ?? "?";
    } else if (isContext(p, 2)) salt = smallInt(child(p, 0));
    else if (isContext(p, 3) && smallInt(child(p, 0)) !== 1) return null;
  }
  return hash === mgfHash ? { hash, salt } : null;
}

/** Assinatura ECDSA em DER (SEQUENCE r, s) → formato r||s da WebCrypto. */
export function ecdsaDerToRaw(der: Uint8Array, size: number): Uint8Array {
  const seq = parse(der);
  const out = new Uint8Array(size * 2);
  [0, 1].forEach((i) => {
    const v = unsignedBytes(child(seq, i));
    if (v.length > size) throw new Error("assinatura ECDSA maior que a curva");
    out.set(v, size * (i + 1) - v.length);
  });
  return out;
}

/** Assinatura r||s da WebCrypto → DER (para gravar no CMS). */
export function ecdsaRawToDer(rawSig: Uint8Array): Uint8Array {
  const half = rawSig.length / 2;
  const enc = (b: Uint8Array): number[] => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = Array.from(b.subarray(i));
    if (v[0]! & 0x80) v.unshift(0);
    return [0x02, v.length, ...v];
  };
  const body = [...enc(rawSig.subarray(0, half)), ...enc(rawSig.subarray(half))];
  return Uint8Array.from(body.length < 128 ? [0x30, body.length, ...body] : [0x30, 0x81, body.length, ...body]);
}

/**
 * Confere `signature` sobre `data` com a chave pública `spki`. `digestHash` é o resumo indicado à parte (CMS) quando o
 * algoritmo de assinatura não o traz.
 */
export async function verifySignature(spki: Uint8Array, keyAlg: AlgId, sigAlg: AlgId, data: Uint8Array, signature: Uint8Array, digestHash?: string): Promise<VerifyResult> {
  const alg = SIG_ALGS[sigAlg.oid];
  if (!alg) return { ok: false, problem: `algoritmo de assinatura não suportado (${sigAlg.oid})` };
  try {
    if (alg.kind === "ed25519") {
      const key = await crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
      return { ok: await crypto.subtle.verify({ name: "Ed25519" }, key, signature, data) };
    }
    let hash = alg.hash ?? digestHash ?? "";
    let salt = 0;
    if (alg.kind === "pss") {
      const p = pssParams(sigAlg.params);
      if (!p) return { ok: false, problem: "parâmetros RSA-PSS não suportados" };
      hash = p.hash;
      salt = p.salt;
    }
    if (isWeakDigest(hash)) return { ok: false, problem: `algoritmo fraco ou desconhecido (${hash || "sem resumo"})` };
    if (hash === "SHA-224") return { ok: false, problem: "SHA-224 não suportado" };
    if (alg.kind === "rsa" || alg.kind === "pss") {
      if (keyAlg.oid !== "1.2.840.113549.1.1.1") return { ok: false, problem: "chave RSA em formato não suportado" };
      const name = alg.kind === "rsa" ? "RSASSA-PKCS1-v1_5" : "RSA-PSS";
      const key = await crypto.subtle.importKey("spki", spki, { name, hash }, false, ["verify"]);
      const params = alg.kind === "rsa" ? { name } : { name, saltLength: salt };
      return { ok: await crypto.subtle.verify(params, key, signature, data) };
    }
    // ECDSA
    if (keyAlg.oid !== "1.2.840.10045.2.1" || !keyAlg.params) return { ok: false, problem: "chave EC em formato não suportado" };
    const curve = CURVES[oid(keyAlg.params)];
    if (!curve) return { ok: false, problem: "curva elíptica não suportada" };
    const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: curve.name }, false, ["verify"]);
    return { ok: await crypto.subtle.verify({ name: "ECDSA", hash }, key, ecdsaDerToRaw(signature, curve.size), data) };
  } catch (exc) {
    return { ok: false, problem: `assinatura ilegível (${(exc as Error).message})` };
  }
}
