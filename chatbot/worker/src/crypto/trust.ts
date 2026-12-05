/**
 * Cadeia de confiança sem rede: do certificado do signatário até uma raiz gov.br/ICP-Brasil embutida, conferindo
 * cada assinatura, a validade na data, as restrições básicas, o uso de chave dos emissores, o tamanho máximo do
 * caminho e as extensões críticas — o mesmo que o pyhanko-certvalidator fazia com revogação "soft-fail" sem busca.
 */
import { TRUST_CERTS, type TrustEntry } from "./trust.generated";
import { verifySignature } from "./verify";
import { parseExact } from "./asn1";
import { parseCertificate, parseName, selfIssued, SUPPORTED_CRITICAL, nameText, type Certificate } from "./x509";
import { base64ToBytes, bytesToBase64, normalize } from "../util";

export interface TrustStore {
  /** raízes e intermediárias embutidas, decodificadas sob demanda */
  entries: TrustEntry[];
}

/** Cadeia embutida (gov.br + ICP-Brasil). `entries` vazio = nenhuma raiz (tudo vai para revisão). */
export const DEFAULT_TRUST: TrustStore = { entries: TRUST_CERTS };

/** Monta uma cadeia a partir de certificados em DER (testes e cadeias extras). */
export function trustFromCertificates(certs: Uint8Array[]): TrustStore {
  return {
    entries: certs.map((der) => {
      const c = parseCertificate(der);
      return { root: selfIssued(c), cn: nameText(c.subject), subject: bytesToBase64(c.subject.raw), ski: c.ski ?? "", der: bytesToBase64(der) };
    }),
  };
}

interface Indexed {
  bySubject: Map<string, TrustEntry[]>;
  bySki: Map<string, TrustEntry[]>;
  /** nome canônico → entradas; montado só com os nomes em DER, sem decodificar os certificados */
  byName: Map<string, TrustEntry[]> | null;
  parsed: Map<TrustEntry, Certificate>;
}

const INDEX = new WeakMap<TrustStore, Indexed>();

function index(store: TrustStore): Indexed {
  let idx = INDEX.get(store);
  if (!idx) {
    idx = { bySubject: new Map(), bySki: new Map(), byName: null, parsed: new Map() };
    for (const e of store.entries) {
      idx.bySubject.set(e.subject, [...(idx.bySubject.get(e.subject) ?? []), e]);
      if (e.ski) idx.bySki.set(e.ski, [...(idx.bySki.get(e.ski) ?? []), e]);
    }
    INDEX.set(store, idx);
  }
  return idx;
}

function parsedEntry(idx: Indexed, e: TrustEntry): Certificate | null {
  if (!idx.parsed.has(e)) {
    try {
      idx.parsed.set(e, parseCertificate(base64ToBytes(e.der)));
    } catch {
      return null;
    }
  }
  return idx.parsed.get(e) ?? null;
}

/** Nome canônico do titular a partir do nome em DER guardado na entrada (sem decodificar o certificado). */
function subjectKey(e: TrustEntry): string | null {
  try {
    return parseName(parseExact(base64ToBytes(e.subject))).key;
  } catch {
    return null;
  }
}

const sameCert = (a: Certificate, b: Certificate): boolean => a.der.length === b.der.length && bytesToBase64(a.der) === bytesToBase64(b.der);

export interface PathResult {
  trusted: boolean;
  /** do signatário até a raiz */
  path: Certificate[];
  problems: string[];
  /** emitido pela cadeia do gov.br (assinatura eletrônica avançada da conta gov.br) */
  govbr: boolean;
}

const GOVBR_HINT = "governo federal do brasil";

/** Emissores possíveis de `cert`: primeiro pelo nome exato e pelo identificador de chave, depois pelo nome canônico. */
function issuerCandidates(cert: Certificate, store: TrustStore, extra: Certificate[]): { cert: Certificate; root: boolean }[] {
  const idx = index(store);
  const out: { cert: Certificate; root: boolean }[] = [];
  const push = (c: Certificate | null, root: boolean): void => {
    if (c && !out.some((o) => sameCert(o.cert, c))) out.push({ cert: c, root });
  };
  const issuerB64 = bytesToBase64(cert.issuer.raw);
  const fromStore = [...(idx.bySubject.get(issuerB64) ?? []), ...(cert.aki ? idx.bySki.get(cert.aki) ?? [] : [])];
  for (const e of fromStore) push(parsedEntry(idx, e), e.root);
  if (!fromStore.length) {
    if (!idx.byName) {
      // emissor fora do índice exato (nome com outra codificação, ou AC desconhecida): compara pelo nome canônico.
      // Decodificar os ~180 certificados embutidos custava mais que o limite de CPU do plano gratuito.
      idx.byName = new Map();
      for (const e of store.entries) {
        const key = subjectKey(e);
        if (key !== null) idx.byName.set(key, [...(idx.byName.get(key) ?? []), e]);
      }
    }
    for (const e of idx.byName.get(cert.issuer.key) ?? []) push(parsedEntry(idx, e), e.root);
  }
  for (const c of extra) {
    if (c.subject.key !== cert.issuer.key) continue;
    // um certificado enviado junto pode ser a própria raiz embutida
    const asRoot = store.entries.some((e) => e.root && e.der === bytesToBase64(c.der));
    push(c, asRoot);
  }
  // identificador de chave: se ambos têm, precisam bater
  return out.filter((o) => !cert.aki || !o.cert.ski || o.cert.ski === cert.aki);
}

function isRoot(cert: Certificate, store: TrustStore): boolean {
  const b64 = bytesToBase64(cert.der);
  return store.entries.some((e) => e.root && e.der === b64);
}

/** Restrições de cada certificado do caminho (exceto a raiz, que é confiável por definição). */
function pathProblems(path: Certificate[], at: number): string[] {
  const problems: string[] = [];
  const n = path.length;
  for (let i = 0; i < n - 1; i++) {
    const c = path[i]!;
    const label = i === 0 ? "certificado do signatário" : `certificado da AC "${nameText(c.subject)}"`;
    if (at < c.notBefore) problems.push(`${label} ainda não era válido na data`);
    if (at > c.notAfter) problems.push(`${label} está vencido`);
    for (const e of c.extensions) {
      if (e.critical && !SUPPORTED_CRITICAL.has(e.oid)) problems.push(`${label} tem extensão crítica não suportada (${e.oid})`);
    }
    if (i > 0) {
      if (c.version < 3 || c.ca !== true) problems.push(`${label} não é de autoridade certificadora`);
      if (c.keyUsage && !c.keyUsage.has("key_cert_sign")) problems.push(`${label} não pode emitir certificados`);
    }
  }
  // tamanho máximo do caminho: intermediárias (não autoemitidas) abaixo de cada AC
  for (let j = 1; j < n; j++) {
    const ca = path[j]!;
    if (ca.pathLen === null) continue;
    let below = 0;
    for (let k = 1; k < j; k++) if (!selfIssued(path[k]!)) below++;
    if (below > ca.pathLen) problems.push(`caminho mais longo que o permitido por "${nameText(ca.subject)}"`);
  }
  return problems;
}

/**
 * Procura e confere o caminho de `leaf` até uma raiz de `store`, usando também os certificados que vieram na
 * assinatura (`extra`). `at` é o momento da validação (agora, como no pyHanko sem carimbo do tempo).
 */
export async function validatePath(leaf: Certificate, extra: Certificate[], store: TrustStore = DEFAULT_TRUST, at = Date.now()): Promise<PathResult> {
  const verified = new Map<string, Promise<{ ok: boolean; problem?: string }>>();
  const signedBy = (child: Certificate, issuer: Certificate): Promise<{ ok: boolean; problem?: string }> => {
    const key = `${bytesToBase64(child.signature)}|${bytesToBase64(issuer.spki)}`;
    let p = verified.get(key);
    if (!p) {
      p = verifySignature(issuer.spki, issuer.keyAlg, child.sigAlg, child.tbs, child.signature);
      verified.set(key, p);
    }
    return p;
  };
  const sigProblems: string[] = [];
  const search = async (chain: Certificate[]): Promise<Certificate[] | null> => {
    const cur = chain[chain.length - 1]!;
    if (isRoot(cur, store)) return chain;
    if (chain.length > 10) return null;
    for (const cand of issuerCandidates(cur, store, extra)) {
      if (chain.some((c) => sameCert(c, cand.cert))) continue;
      const v = await signedBy(cur, cand.cert);
      if (!v.ok) {
        if (v.problem) sigProblems.push(v.problem);
        continue;
      }
      const found = await search([...chain, cand.cert]);
      if (found) return found;
    }
    return null;
  };
  const path = await search([leaf]);
  const govbr = (p: Certificate[]): boolean => p.some((c) => normalize(nameText(c.subject)).includes(GOVBR_HINT)) || normalize(nameText(leaf.issuer)).includes(GOVBR_HINT);
  if (!path) {
    const problems = ["não foi possível chegar a uma raiz gov.br/ICP-Brasil confiável"];
    for (const p of new Set(sigProblems)) problems.push(p);
    return { trusted: false, path: [leaf], problems, govbr: govbr([leaf]) };
  }
  const problems = pathProblems(path, at);
  return { trusted: problems.length === 0, path, problems, govbr: govbr(path) };
}

/** O titular pode assinar documentos (uso de chave "não repúdio", exigido pelo pyHanko). */
export function signerKeyUsageOk(cert: Certificate): boolean {
  return !!cert.keyUsage && cert.keyUsage.has("non_repudiation");
}
