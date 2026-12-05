/**
 * Atualiza as cadeias de confiança usadas para validar as assinaturas do contrato (`../certs/trust`) e regenera
 * `src/crypto/trust.generated.ts` (o que vai embutido no Worker).
 *
 * - ICP-Brasil: baixa o pacote oficial de ACs do ITI (acraiz.icpbrasil.gov.br) e grava `icp-brasil.pem`;
 * - gov.br: a cadeia da assinatura gov.br é publicada na página oficial "Saiba como importar os certificados do gov.br
 *   no Adobe Acrobat Reader" (arquivo `Cadeia_GovBr-der.p7b`). Baixe-a pelo navegador e passe o caminho em `--govbr`
 *   (aceita também uma URL).
 *
 * Depois, confira as impressões digitais das raízes em `certs/trust/RAIZES-SHA256.txt` com as publicadas pelo ITI,
 * rode os testes e faça o deploy.
 *
 *     npm run trust:atualizar
 *     npm run trust:atualizar -- --govbr ~/Downloads/Cadeia_GovBr-der.p7b
 *     npm run trust:atualizar -- --icp ./ACcompactado.zip       # pacote já baixado
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSignedData } from "../src/crypto/cms";
import { nameText, parseCertificate, pemCertificates, selfIssued, type Certificate } from "../src/crypto/x509";
import { listZip, readZipEntry } from "../src/documents/zip";
import { base64ToBytes, bytesToBase64 } from "../src/util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICP_URL = "http://acraiz.icpbrasil.gov.br/credenciadas/CertificadosAC-ICP-Brasil/ACcompactado.zip";
const MAX_DOWNLOAD = 20 * 1024 * 1024;

async function fetchBytes(src: string): Promise<Uint8Array> {
  if (/^https?:\/\//.test(src)) {
    const resp = await fetch(src, { signal: AbortSignal.timeout(60_000) });
    if (!resp.ok) throw new Error(`download falhou (${resp.status}): ${src}`);
    const data = new Uint8Array(await resp.arrayBuffer());
    if (data.length > MAX_DOWNLOAD) throw new Error(`download grande demais: ${src}`);
    return data;
  }
  const file = src === "~" || src.startsWith("~/") ? path.join(os.homedir(), src.slice(1)) : src;
  return new Uint8Array(readFileSync(file));
}

/** Certificados de um arquivo: PEM (um ou vários), DER ou PKCS#7 (.p7b, em DER ou PEM). */
export function readCerts(data: Uint8Array): Certificate[] {
  const head = Buffer.from(data.subarray(0, Math.min(data.length, 64 * 1024))).toString("latin1");
  if (head.includes("-----BEGIN")) {
    const text = Buffer.from(data).toString("latin1");
    const out = pemCertificates(text).map((der) => parseCertificate(der));
    for (const m of text.matchAll(/-----BEGIN PKCS7-----([\s\S]*?)-----END PKCS7-----/g)) {
      out.push(...parseSignedData(base64ToBytes(m[1]!.replace(/\s+/g, ""))).certificates);
    }
    return out;
  }
  try {
    return [parseCertificate(data)];
  } catch {
    return parseSignedData(data).certificates;
  }
}

async function certsFromZip(data: Uint8Array): Promise<Certificate[]> {
  const out: Certificate[] = [];
  for (const entry of listZip(data)) {
    if (entry.isDir || entry.fileSize > 1024 * 1024) continue;
    try {
      out.push(...readCerts(await readZipEntry(data, entry)));
    } catch (exc) {
      console.log(`  ignorado ${entry.filename}: ${exc instanceof Error ? exc.message : exc}`);
    }
  }
  return out;
}

const sha256 = (der: Uint8Array) => createHash("sha256").update(der).digest("hex");

function toPem(certs: Certificate[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const c of certs) {
    const digest = sha256(c.der);
    if (seen.has(digest)) continue;
    seen.add(digest);
    const b64 = bytesToBase64(c.der).replace(/.{64}/g, "$&\n").replace(/\n$/, "");
    parts.push(`# ${nameText(c.subject)}\n-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`);
  }
  return parts.join("");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: path.resolve(HERE, "../../certs/trust") },
      icp: { type: "string", default: ICP_URL },
      govbr: { type: "string" },
      "sem-gerar": { type: "boolean", default: false },
    },
  });
  const out = path.resolve(values.out!);
  mkdirSync(out, { recursive: true });

  const icp = await certsFromZip(await fetchBytes(values.icp!));
  if (!icp.length) {
    console.log("nenhum certificado ICP-Brasil lido — nada alterado");
    return 1;
  }
  writeFileSync(path.join(out, "icp-brasil.pem"), toPem(icp));
  console.log(`icp-brasil.pem: ${icp.length} certificados`);

  if (values.govbr) {
    const gov = readCerts(await fetchBytes(values.govbr));
    if (!gov.length) console.log("cadeia gov.br vazia — mantida a anterior");
    else {
      writeFileSync(path.join(out, "govbr.pem"), toPem(gov));
      console.log(`govbr.pem: ${gov.length} certificados`);
    }
  }

  // raízes (autoassinadas) de todos os .pem da pasta, para conferir com as publicadas pelo ITI
  const all = new Map<string, Certificate>();
  for (const name of ["govbr.pem", "icp-brasil.pem"]) {
    let text: string;
    try {
      text = readFileSync(path.join(out, name), "latin1");
    } catch {
      continue;
    }
    for (const der of pemCertificates(text)) all.set(sha256(der), parseCertificate(der));
  }
  const roots = [...all.entries()].filter(([, c]) => selfIssued(c)).sort(([, a], [, b]) => nameText(a.subject).localeCompare(nameText(b.subject)));
  const lines = ["# Impressões digitais SHA-256 das raízes (confira com as publicadas pelo ITI)", ""];
  for (const [digest, c] of roots) lines.push(`${digest}  ${nameText(c.subject)}  (até ${new Date(c.notAfter).toISOString().slice(0, 10)})`);
  writeFileSync(path.join(out, "RAIZES-SHA256.txt"), `${lines.join("\n")}\n`);
  console.log(`raízes: ${roots.length} · intermediárias: ${all.size - roots.length}`);

  if (!values["sem-gerar"]) {
    execFileSync(process.execPath, [path.join(HERE, "gen-trust.mjs")], { stdio: "inherit" });
    console.log("Agora confira RAIZES-SHA256.txt, rode `npm test` e faça o deploy (npm run deploy).");
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    (exc) => {
      console.error(exc instanceof Error ? exc.message : exc);
      process.exitCode = 1;
    },
  );
}
