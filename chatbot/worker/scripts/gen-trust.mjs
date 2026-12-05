#!/usr/bin/env node
/**
 * Gera src/crypto/trust.generated.ts com as cadeias de confiança públicas de ../certs/trust (gov.br e ICP-Brasil).
 *
 *     npm run gen:trust
 *
 * Rode depois de atualizar os .pem (veja certs/trust/README.md). Para cada certificado guarda o DER, o nome do
 * titular em DER (para achar o emissor sem decodificar todos), o identificador de chave e se é raiz. Certificados com
 * chave que a WebCrypto do Worker não confere (Ed448, algoritmos desconhecidos) ficam de fora — uma assinatura
 * emitida por eles vai para revisão manual.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRUST_DIR = resolve(HERE, "../../certs/trust");
const OUT = resolve(HERE, "../src/crypto/trust.generated.ts");

const SUPPORTED_KEYS = new Map([
  ["1.2.840.113549.1.1.1", "RSA"],
  ["1.2.840.10045.2.1", "EC"],
  ["1.3.101.112", "Ed25519"],
]);

/** Elemento DER: { tag, start, body, end, children } (só o necessário para o certificado). */
function node(buf, pos) {
  const start = pos;
  const tag = buf[pos++];
  let len = buf[pos++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
  }
  const out = { tag, start, body: pos, end: pos + len, children: [] };
  if (tag & 0x20) {
    for (let p = pos; p < out.end; ) {
      const c = node(buf, p);
      out.children.push(c);
      p = c.end;
    }
  }
  return out;
}

function oid(buf, n) {
  const b = buf.subarray(n.body, n.end);
  const parts = [];
  let v = 0;
  for (const x of b) {
    v = v * 128 + (x & 0x7f);
    if (!(x & 0x80)) {
      if (!parts.length) parts.push(v < 80 ? Math.floor(v / 40) : 2, v < 80 ? v % 40 : v - 80);
      else parts.push(v);
      v = 0;
    }
  }
  return parts.join(".");
}

function info(der) {
  const cert = node(der, 0);
  const tbs = cert.children[0];
  const k = (tbs.children[0].tag & 0xe0) === 0xa0 ? 1 : 0;
  const issuer = tbs.children[k + 2];
  const subject = tbs.children[k + 4];
  const spki = tbs.children[k + 5];
  const keyAlg = oid(der, spki.children[0].children[0]);
  let ski = "";
  let aki = "";
  let cn = "";
  for (const rdn of subject.children) {
    for (const atv of rdn.children) {
      if (oid(der, atv.children[0]) === "2.5.4.3") {
        const v = atv.children[1];
        const bytes = der.subarray(v.body, v.end);
        cn = v.tag === 0x1e ? Buffer.from(bytes).swap16().toString("utf16le") : Buffer.from(bytes).toString(v.tag === 0x0c ? "utf8" : "latin1");
      }
    }
  }
  const ext = tbs.children.find((c) => c.tag === 0xa3);
  for (const e of ext ? ext.children[0].children : []) {
    const id = oid(der, e.children[0]);
    const val = e.children[e.children.length - 1];
    const inner = node(der.subarray(val.body, val.end), 0);
    const ib = der.subarray(val.body, val.end);
    if (id === "2.5.29.14") ski = Buffer.from(ib.subarray(inner.body, inner.end)).toString("hex");
    if (id === "2.5.29.35") {
      const kid = inner.children.find((c) => c.tag === 0x80);
      if (kid) aki = Buffer.from(ib.subarray(kid.body, kid.end)).toString("hex");
    }
  }
  const subjectDer = Buffer.from(der.subarray(subject.start, subject.end));
  const issuerDer = Buffer.from(der.subarray(issuer.start, issuer.end));
  const root = subjectDer.equals(issuerDer) && (!ski || !aki || ski === aki);
  return { cn, keyAlg, ski, root, subject: subjectDer.toString("base64") };
}

function pemBlocks(text) {
  return [...text.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map((m) => Buffer.from(m[1].replace(/\s+/g, ""), "base64"));
}

const files = readdirSync(TRUST_DIR).filter((f) => f.endsWith(".pem")).sort();
const seen = new Set();
const entries = [];
const sources = [];
const skipped = [];
for (const f of files) {
  let n = 0;
  for (const der of pemBlocks(readFileSync(join(TRUST_DIR, f), "utf8"))) {
    const fp = createHash("sha256").update(der).digest("hex");
    if (seen.has(fp)) continue;
    seen.add(fp);
    const i = info(new Uint8Array(der));
    if (!SUPPORTED_KEYS.has(i.keyAlg)) {
      skipped.push(`${i.cn} (${i.keyAlg})`);
      continue;
    }
    entries.push({ ...i, der: der.toString("base64") });
    n++;
  }
  sources.push(`${f} (${n})`);
}
entries.sort((a, b) => Number(b.root) - Number(a.root) || a.cn.localeCompare(b.cn));

const lines = [
  "// Gerado por scripts/gen-trust.mjs a partir de certs/trust/*.pem — não edite à mão (rode npm run gen:trust).",
  "// Certificados públicos de autoridades certificadoras (gov.br e ICP-Brasil); nenhuma chave privada.",
  "",
  "export interface TrustEntry {",
  "  root: boolean;",
  "  cn: string;",
  "  /** nome do titular em DER (base64), para achar o emissor sem decodificar todos */",
  "  subject: string;",
  "  ski: string;",
  "  der: string;",
  "}",
  "",
  `export const TRUST_SOURCES = ${JSON.stringify(sources.join(", "))};`,
  "",
  "export const TRUST_CERTS: TrustEntry[] = [",
  ...entries.map((e) => `  ${JSON.stringify({ root: e.root, cn: e.cn, subject: e.subject, ski: e.ski, der: e.der })},`),
  "];",
  "",
];
writeFileSync(OUT, lines.join("\n"));
console.log(`gerado ${OUT}: ${entries.length} certificados (${entries.filter((e) => e.root).length} raízes) de ${sources.join(", ")}`);
if (skipped.length) console.log(`fora (chave não suportada na WebCrypto): ${skipped.join("; ")}`);
