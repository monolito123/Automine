#!/usr/bin/env node
/**
 * Certificado A1 da Automine (e-CNPJ, arquivo .pfx/.p12) → segredos do Worker para a pré-assinatura do contrato.
 *
 *     npm run pfx -- certificado.pfx                 grava SIGNING_KEY_PEM e SIGNING_CERT_PEM no Worker
 *     npm run pfx -- certificado.pfx --env producao  idem, repassando --env ao wrangler
 *     npm run pfx -- certificado.pfx --out pasta     só gera signing-key.pem e signing-cert.pem na pasta
 *
 * A senha do .pfx é pedida no terminal (ou lida de PFX_PASSWORD). Sem --out, nada é gravado em disco: os valores
 * vão direto para `wrangler secret put` pela entrada padrão. O segredo leva só a chave (PKCS#8) e o certificado do
 * titular — cada segredo tem no máximo 5 KB no plano gratuito; as ACs intermediárias o Worker completa sozinho pela
 * cadeia ICP-Brasil embutida (src/crypto/trust.generated.ts).
 */
import { spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import forge from "node-forge";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRUST_DIR = resolve(HERE, "../../certs/trust");
const MAX_SECRET = 5 * 1024;

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

function args() {
  const a = process.argv.slice(2);
  const out = { file: null, outDir: null, env: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--out") out.outDir = a[++i];
    else if (a[i] === "--env") out.env = a[++i];
    else if (a[i] === "-h" || a[i] === "--help") {
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
      process.exit(0);
    } else if (!out.file) out.file = a[i];
  }
  if (!out.file) fail("informe o arquivo: npm run pfx -- certificado.pfx");
  return out;
}

const CTRL_C = String.fromCharCode(3);
const CTRL_D = String.fromCharCode(4);
const BACKSPACE = [String.fromCharCode(8), String.fromCharCode(127)];

/** Senha sem eco no terminal. */
function askHidden(question) {
  if (process.env.PFX_PASSWORD !== undefined) return Promise.resolve(process.env.PFX_PASSWORD);
  const stdin = process.stdin;
  if (!stdin.isTTY) fail("defina PFX_PASSWORD ou rode num terminal para digitar a senha");
  process.stdout.write(question);
  return new Promise((done) => {
    let pass = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === CTRL_D) {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          done(pass);
          return;
        }
        if (ch === CTRL_C) process.exit(130);
        if (BACKSPACE.includes(ch)) pass = pass.slice(0, -1);
        else pass += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const pem = (label, der) => `-----BEGIN ${label}-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;
const derOf = (asn1) => Buffer.from(forge.asn1.toDer(asn1).getBytes(), "binary");

function readPfx(file, password) {
  const raw = readFileSync(file);
  let p12;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(raw.toString("binary")), false, password);
  } catch (e) {
    fail(`não consegui abrir o certificado (senha incorreta ou arquivo danificado): ${e.message}`);
  }
  const keys = [];
  for (const type of [forge.pki.oids.pkcs8ShroudedKeyBag, forge.pki.oids.keyBag]) {
    for (const bag of p12.getBags({ bagType: type })[type] ?? []) {
      // RSA vem decodificada (bag.key); EC e outras vêm como PrivateKeyInfo (bag.asn1)
      keys.push(bag.key ? derOf(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(bag.key))) : derOf(bag.asn1));
    }
  }
  const certs = [];
  for (const bag of p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? []) {
    certs.push(new X509Certificate(bag.cert ? derOf(forge.pki.certificateToAsn1(bag.cert)) : derOf(bag.asn1)));
  }
  if (!keys.length) fail("o arquivo não traz a chave privada");
  if (!certs.length) fail("o arquivo não traz o certificado");
  return { keys, certs };
}

function trustBundle() {
  const out = [];
  try {
    for (const f of readdirSync(TRUST_DIR).filter((n) => n.endsWith(".pem"))) {
      const text = readFileSync(join(TRUST_DIR, f), "utf8");
      for (const m of text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)) {
        try {
          out.push(new X509Certificate(m[0]));
        } catch {
          // certificado que o Node não lê: ignora
        }
      }
    }
  } catch {
    // sem a pasta de confiança: só não dá para conferir a cadeia
  }
  return out;
}

function chainCheck(leaf, extra) {
  const pool = [...extra, ...trustBundle()];
  const chain = [];
  let cur = leaf;
  for (let depth = 0; depth < 8; depth++) {
    const issuer = pool.find((c) => cur.checkIssued(c) && cur.verify(c.publicKey));
    if (!issuer) break;
    chain.push(issuer);
    if (issuer.subject === issuer.issuer) return { ok: true, chain };
    cur = issuer;
  }
  return { ok: false, chain };
}

function put(name, value, env) {
  const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const argv = ["wrangler", "secret", "put", name, ...(env ? ["--env", env] : [])];
  const r = spawnSync(cmd, argv, { input: value, stdio: ["pipe", "inherit", "inherit"], shell: process.platform === "win32" });
  if (r.status !== 0) fail(`wrangler secret put ${name} falhou (rode "npx wrangler login" antes?)`);
}

const opts = args();
const password = await askHidden("Senha do certificado: ");
const { keys, certs } = readPfx(opts.file, password);

// certificado do titular = o que corresponde à chave privada
let leaf = null;
let keyDer = null;
for (const k of keys) {
  const key = createPrivateKey({ key: k, format: "der", type: "pkcs8" });
  const match = certs.find((c) => c.checkPrivateKey(key));
  if (match) {
    leaf = match;
    keyDer = k;
    break;
  }
}
if (!leaf) fail("nenhum certificado do arquivo corresponde à chave privada");

const now = Date.now();
const validTo = Date.parse(leaf.validTo);
if (validTo < now) fail(`o certificado venceu em ${leaf.validTo}`);
const days = Math.floor((validTo - now) / 86_400_000);
console.log(`\nTitular: ${leaf.subject.split("\n").find((l) => l.startsWith("CN="))?.slice(3) ?? leaf.subject}`);
console.log(`Emissor: ${leaf.issuer.split("\n").find((l) => l.startsWith("CN="))?.slice(3) ?? leaf.issuer}`);
console.log(`Validade: até ${new Date(validTo).toLocaleDateString("pt-BR")} (${days} dias)${days < 30 ? "  ⚠ renove logo" : ""}`);

const cn = (c) => c.subject.split("\n").find((l) => l.startsWith("CN="))?.slice(3) ?? c.subject;
const keyPem = pem("PRIVATE KEY", keyDer);
let certPem = pem("CERTIFICATE", Buffer.from(leaf.raw));
// o Worker completa as intermediárias pela cadeia embutida; se ela não tiver as deste certificado, vão no segredo
const embedded = chainCheck(leaf, []);
if (embedded.ok) console.log(`Cadeia: as ACs estão na cadeia embutida (até "${cn(embedded.chain.at(-1))}")`);
else {
  const fromPfx = chainCheck(leaf, certs.filter((c) => c !== leaf));
  const intermediates = fromPfx.chain.filter((c) => c.subject !== c.issuer);
  const withChain = certPem + intermediates.map((c) => pem("CERTIFICATE", Buffer.from(c.raw))).join("");
  if (intermediates.length && Buffer.byteLength(withChain) <= MAX_SECRET) {
    certPem = withChain;
    console.log(`Cadeia: ${intermediates.length} AC(s) intermediária(s) do arquivo incluída(s) no segredo (fora da cadeia embutida)`);
  } else {
    console.log("⚠ Cadeia: as ACs deste certificado não estão na cadeia embutida. A assinatura funciona, mas pode aparecer");
    console.log("  como não confiável; atualize certs/trust (veja certs/trust/README.md) e rode npm run gen:trust.");
  }
}
for (const [name, value] of [["SIGNING_KEY_PEM", keyPem], ["SIGNING_CERT_PEM", certPem]]) {
  if (Buffer.byteLength(value) > MAX_SECRET) fail(`${name} passa de 5 KB (${Buffer.byteLength(value)} bytes): limite de segredo do Worker`);
}

if (opts.outDir) {
  mkdirSync(opts.outDir, { recursive: true });
  writeFileSync(join(opts.outDir, "signing-key.pem"), keyPem, { mode: 0o600 });
  writeFileSync(join(opts.outDir, "signing-cert.pem"), certPem);
  console.log(`\nGerados em ${resolve(opts.outDir)}: signing-key.pem e signing-cert.pem`);
  console.log("Para gravar no Worker (bash/cmd):");
  console.log(`  npx wrangler secret put SIGNING_KEY_PEM < ${join(opts.outDir, "signing-key.pem")}`);
  console.log(`  npx wrangler secret put SIGNING_CERT_PEM < ${join(opts.outDir, "signing-cert.pem")}`);
  console.log("No PowerShell:");
  console.log(`  Get-Content -Raw ${join(opts.outDir, "signing-key.pem")} | npx wrangler secret put SIGNING_KEY_PEM`);
  console.log("Depois APAGUE signing-key.pem: é a chave privada da empresa.");
} else {
  console.log("\nGravando os segredos no Worker…");
  put("SIGNING_KEY_PEM", keyPem, opts.env);
  put("SIGNING_CERT_PEM", certPem, opts.env);
  console.log("\n✓ Pronto: os próximos contratos saem pré-assinados pela Automine.");
}
