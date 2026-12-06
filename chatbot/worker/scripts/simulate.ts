/**
 * Simulador de terminal: converse com o robô da Automine como cliente e como administrador.
 *
 * Tudo roda no seu computador, com o mesmo código do Worker: sem WhatsApp, sem Cloudflare, sem IA paga e sem consulta
 * externa de CNPJ (dados fictícios). O contrato pode ser "assinado" com um certificado gov.br de TESTE (sem valor
 * jurídico) para ver a liberação do acesso. PDFs e fotos de verdade são lidos como o gateway lê no celular: com o
 * pdftotext e o Tesseract, se estiverem instalados.
 *
 *     npm run simulate                            # base em memória, relógio de agora
 *     npm run simulate -- --dados simulacao       # guarda a base (e o relógio simulado) entre execuções
 *     npm run simulate -- --data 2026-12-02       # começa nesta data, às 10h
 *     npm run simulate -- --cnpj-online           # consulta o CNPJ de verdade (BrasilAPI, gratuita)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { lookupCnpj } from "../src/cnpj";
import { newStorageKey } from "../src/storage";
import { fmtDatetime, type Ts } from "../src/timeutil";
import { onlyDigits } from "../src/util";
import { ADMIN, CLIENT_WA, fixture, fixtureText, Harness, textPdf, type Sent } from "../test/support/harness";
import { buildPki } from "../test/support/pki";
import { NodeSql } from "../test/support/sqlite";

const HELP = `Comandos (o resto do que você digitar vai como mensagem do cliente):
    :admin <texto>                fala como administrador, ex.: :admin /status
    :arquivo <caminho> [legenda]  envia um arquivo (PDF, foto, CSV, XLSX, XML, OFX, ZIP)
    :exemplo [nome] [legenda]     envia um documento de exemplo (sem nome: lista os exemplos)
    :assinar                      assina (gov.br de TESTE) o último contrato recebido e envia
    :tick [segundos]              avança o relógio (padrão 60 s) e roda as rotinas — dispara a análise
    :dia AAAA-MM-DD               avança dia a dia até a data rodando as rotinas (lembretes, bloqueio, faturas)
    :cliente <telefone>           troca o número do cliente (ex.: para testar um segundo número)
    :hora                         mostra a data e a hora simuladas
    :sair`;

/** Documentos de exemplo (os mesmos dos testes), todos da empresa de CNPJ 11.222.333/0001-81. */
const EXAMPLES: Record<string, { file: string; describe: string; load: () => Uint8Array }> = {
  pgdas: { file: "PGDASD-2026-10.pdf", describe: "extrato do Simples (PGDAS-D) de outubro", load: () => textPdf(fixtureText("pgdas_2026_10.txt")) },
  das: { file: "DAS-2026-10.pdf", describe: "guia do DAS de outubro, paga com multa", load: () => textPdf(fixtureText("das_2026_10.txt")) },
  energia: { file: "conta-energia-2026-10.pdf", describe: "conta de energia (Enel, grupo B)", load: () => textPdf(fixtureText("energia_2026_10.txt")) },
  maquininha: { file: "extrato-stone.csv", describe: "extrato da maquininha (Stone)", load: () => fixture("maquininha_stone.csv") },
  banco: { file: "extrato-banco.ofx", describe: "extrato bancário com tarifas e juros (OFX)", load: () => fixture("banco.ofx") },
  nfe: { file: "nfe-compra.xml", describe: "NF-e de compra de mercadorias", load: () => fixture("nfe_compra.xml") },
};

type Pretext = { text: string; method: "pdf" | "ocr" } | null;
type LocalText = (data: Uint8Array, mime: string, filename: string) => Promise<Pretext>;

/** Leitura de texto do próprio gateway (pdftotext e Tesseract, quando instalados). */
async function gatewayText(): Promise<LocalText | null> {
  try {
    const mod = (await import("../../gateway/src/text.js" as string)) as { localText: LocalText };
    return mod.localText;
  } catch {
    return null;
  }
}

/** Divide como o shell: aspas simples ou duplas agrupam palavras. */
function shellSplit(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dados: { type: "string" },
      data: { type: "string" },
      espera: { type: "string", default: "5" },
      "cnpj-online": { type: "boolean", default: false },
      ajuda: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.ajuda) {
    console.log(`${readFileSync(new URL(import.meta.url), "utf-8").split("*/")[0]!.replace(/^\/\*\*|^ \* ?/gm, "").trim()}\n\n${HELP}`);
    return;
  }
  if (values.data && !/^\d{4}-\d{2}-\d{2}$/.test(values.data)) throw new Error("--data precisa ser AAAA-MM-DD");

  // base, chave dos arquivos cifrados e relógio: numa pasta, se pedida; senão, tudo temporário
  const base = values.dados ? path.resolve(values.dados) : mkdtempSync(path.join(os.tmpdir(), "automine-sim-"));
  mkdirSync(base, { recursive: true });
  const keyFile = path.join(base, "chave-armazenamento.txt");
  const clockFile = path.join(base, "relogio.txt");
  if (values.dados && !existsSync(keyFile)) writeFileSync(keyFile, newStorageKey(), { mode: 0o600 });
  const saved = values.dados && existsSync(clockFile) ? Number(readFileSync(clockFile, "utf-8")) : NaN;
  const start: Ts = values.data
    ? Date.parse(`${values.data}T13:00:00Z`)
    : Number.isFinite(saved) ? saved : Math.floor(Date.now() / 1000) * 1000;

  const env: Record<string, string> = {
    APP_ENV: "simulacao",
    GATEWAY_TOKEN: "simulador",
    ADMIN_NUMBERS: ADMIN,
    // dados fictícios: sem eles o contrato fica esperando, como no Worker real
    COMPANY_CNPJ: "98765432000198",
    COMPANY_ENDERECO: "Endereço de simulação — São Paulo/SP",
    COMPANY_REPRESENTANTE_NOME: "Equipe Automine (simulação)",
    ANALYSIS_DEBOUNCE_SECONDS: String(Number(values.espera) || 5),
  };
  if (values.dados) env.STORAGE_KEY = readFileSync(keyFile, "utf-8").trim();
  // os dados da Automine podem vir do ambiente (COMPANY_CNPJ, COMPANY_PIX_CHAVE...), como no Worker
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("COMPANY_") && v) env[k] = v;

  const h = await Harness.create({
    env,
    start,
    pki: await buildPki(start),
    sql: values.dados ? new NodeSql(path.join(base, "automine.sqlite")) : undefined,
    lookupCnpj: values["cnpj-online"] ? (cnpj) => lookupCnpj(cnpj) : undefined,
    idPrefix: `SIM${Date.now().toString(36).toUpperCase()}-`, // o robô ignora id repetido: cada execução tem os seus
  });
  const outDir = path.join(base, "recebidos");
  mkdirSync(outDir, { recursive: true });
  const localText = await gatewayText();
  // o resumo das rotinas (o que iria para os logs do Worker) aparece apagado, para não confundir com as mensagens
  const log = console.log.bind(console);
  console.log = (...args: unknown[]) =>
    typeof args[0] === "string" && args[0].startsWith("rotinas:") ? log(`\x1b[2m${args.map(String).join(" ")}\x1b[0m`) : log(...args);

  let client = CLIENT_WA;
  let lastContract: string | null = null;

  const show = async (msgs: Sent[]): Promise<void> => {
    for (const m of msgs) {
      const who = m.to === client ? "cliente" : m.to === ADMIN ? "admin" : m.to;
      if (m.isFile) {
        const file = path.join(outDir, path.basename(m.filename || "documento.pdf"));
        writeFileSync(file, await h.fileBytes(m));
        console.log(`\x1b[36m🤖 → ${who}: 📎 ${m.filename}\x1b[0m  (salvo em ${file})` + (m.text ? `\n   ${m.text}` : ""));
        if ((m.filename || "").startsWith("Contrato-Automine-") && m.to === client) lastContract = file;
      } else {
        const color = m.to === client ? "\x1b[32m" : "\x1b[33m";
        console.log(`${color}🤖 → ${who}:\x1b[0m ${(m.text || "").replaceAll("\n", "\n   ")}`);
      }
      console.log();
    }
  };

  const sendFile = async (data: Uint8Array, filename: string, caption: string): Promise<Sent[]> => {
    const pretext = localText ? await localText(data, "", filename) : null;
    return h.send(client, caption, { data, filename, pretext });
  };

  // as linhas ficam guardadas enquanto o robô responde (dá para colar várias ou mandar por pipe)
  const rl = createInterface({ input: process.stdin, terminal: Boolean(process.stdin.isTTY) });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (prompt: string): Promise<string | null> => {
    process.stdout.write(prompt);
    const next = await lines.next();
    if (next.done) return null;
    if (!process.stdin.isTTY) process.stdout.write(`${next.value}\n`);
    return next.value as string;
  };

  const handle = async (line: string): Promise<Sent[] | "sair"> => {
    if (!line.startsWith(":")) return h.send(client, line);
    const [cmd = "", ...restParts] = line.slice(1).split(" ");
    const rest = restParts.join(" ").trim();
    switch (cmd) {
      case "sair":
      case "q":
      case "exit":
        return "sair";
      case "ajuda":
        console.log(HELP);
        return [];
      case "admin":
        return h.send(ADMIN, rest);
      case "cliente": {
        const wa = onlyDigits(rest);
        if (wa.length < 10) {
          console.log("Use :cliente <telefone com DDD>, ex.: :cliente 5511977776666");
          return [];
        }
        client = wa;
        console.log(`Agora você é o número ${client}.`);
        return [];
      }
      case "hora":
        console.log(`Agora (simulado): ${fmtDatetime(h.now)}`);
        return [];
      case "arquivo": {
        const [file, ...caption] = shellSplit(rest);
        if (!file) {
          console.log("Use :arquivo <caminho> [legenda]");
          return [];
        }
        const full = path.resolve(expandHome(file));
        return sendFile(new Uint8Array(readFileSync(full)), path.basename(full), caption.join(" "));
      }
      case "exemplo": {
        const [name, ...caption] = shellSplit(rest);
        const example = name ? EXAMPLES[name.toLowerCase()] : undefined;
        if (!example) {
          console.log("Exemplos (da empresa de CNPJ 11.222.333/0001-81 — use esse CNPJ no cadastro):");
          for (const [key, ex] of Object.entries(EXAMPLES)) console.log(`    :exemplo ${key.padEnd(11)} ${ex.describe}`);
          return [];
        }
        return h.send(client, caption.join(" "), { data: example.load(), filename: example.file });
      }
      case "assinar": {
        if (!lastContract) {
          console.log("Nenhum contrato recebido ainda.");
          return [];
        }
        const name = ((await ask("Nome do signatário [Fulano de Tal]: ")) || "").trim() || "Fulano de Tal";
        const cpf = onlyDigits((await ask("CPF do signatário [52998224725]: ")) || "") || "52998224725";
        const signed = await h.signAs(new Uint8Array(readFileSync(lastContract)), name, cpf);
        const filename = `${path.basename(lastContract, ".pdf")}-assinado.pdf`;
        writeFileSync(path.join(outDir, filename), signed);
        return h.send(client, "", { data: signed, filename });
      }
      case "tick": {
        const seconds = rest ? Number(rest) : 60;
        if (!Number.isFinite(seconds) || seconds <= 0) {
          console.log("Use :tick [segundos]");
          return [];
        }
        h.advance({ seconds });
        await h.tick();
        return h.outbox();
      }
      case "dia": {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rest)) {
          console.log("Use :dia AAAA-MM-DD");
          return [];
        }
        return h.runDays(rest);
      }
      default:
        console.log("Comando desconhecido. Use :ajuda.");
        return [];
    }
  };

  console.log("Simulador do robô da Automine (o mesmo código do Worker, rodando no seu computador).");
  console.log(`Base: ${values.dados ? base : "em memória"} · arquivos recebidos em ${outDir}`);
  console.log(`Agora (simulado): ${fmtDatetime(h.now)}`);
  if (!localText) console.log("(leitura de PDFs e fotos de verdade desligada: pasta do gateway não encontrada)");
  console.log("Digite como se fosse o cliente (ex.: oi). Use :ajuda para ver os comandos.\n");
  for (;;) {
    const line = await ask(`\x1b[1m${client} ›\x1b[0m `);
    if (line === null) {
      console.log();
      break;
    }
    if (!line.trim()) continue;
    try {
      const out = await handle(line.trim());
      if (out === "sair") break;
      await show(out);
    } catch (exc) {
      console.log(`⚠️  ${exc instanceof Error ? `${exc.name}: ${exc.message}` : String(exc)}`);
    }
    if (values.dados) writeFileSync(clockFile, String(h.now));
  }
  rl.close();
}

main().catch((exc) => {
  console.error(exc instanceof Error ? exc.message : exc);
  process.exitCode = 1;
});
