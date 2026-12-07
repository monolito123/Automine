/**
 * Gera a versão interativa do contrato para o site: `<site>/contrato/index.html` e o PDF de modelo.
 *
 *     npm run contrato:pagina                       # escreve em ../../contrato/ (a pasta do site)
 *     npm run contrato:pagina -- --out /tmp/contrato
 *     npm run contrato:pagina -- --sem-pdf
 *
 * Os dados da Automine na página (WhatsApp, e-mail, foro) e os prazos vêm das mesmas variáveis do Worker
 * (COMPANY_WHATSAPP, COMPANY_EMAIL, CAPTURE_MONTHS...), lidas do ambiente; sem elas, valem os padrões de src/config.ts.
 * Não publica nada: para colocar no ar, use o processo do site (tools/ na raiz do repositório).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadSettings } from "../src/config";
import { exampleContractPdf, PDF_NAME, renderContractPage } from "../src/contracts/page";
import { localDate } from "../src/timeutil";

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: path.resolve(HERE, "../../../contrato") },
      "sem-pdf": { type: "boolean", default: false },
    },
  });
  const env = Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => kv[1] !== undefined));
  const settings = loadSettings(env);
  const out = path.resolve(values.out!);
  mkdirSync(out, { recursive: true });
  const pdfName = values["sem-pdf"] ? null : PDF_NAME;
  const html = renderContractPage(settings, pdfName);
  writeFileSync(path.join(out, "index.html"), html, "utf-8");
  console.log(`página: ${path.join(out, "index.html")} (${Math.floor(Buffer.byteLength(html) / 1024)} KB)`);
  if (pdfName) {
    const pdf = await exampleContractPdf(settings, localDate(Date.now()));
    writeFileSync(path.join(out, pdfName), pdf);
    console.log(`modelo: ${path.join(out, pdfName)} (${Math.floor(pdf.length / 1024)} KB)`);
  }
}

main().catch((exc) => {
  console.error(exc instanceof Error ? exc.message : exc);
  process.exitCode = 1;
});
