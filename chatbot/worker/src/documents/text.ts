/**
 * Texto de um documento, sem custo.
 *
 * - PDF digital e foto: o texto vem pronto do gateway (pdftotext e Tesseract no celular/PC, quando instalados),
 *   exatamente como a versão Python lia no servidor. Sem ele, o PDF é convertido pelo `toMarkdown` do Workers AI
 *   (gratuito para PDF) e a foto segue para a leitura por IA, que enxerga a imagem.
 * - Texto (.txt, .csv, .ofx): UTF-8 ou, se não for, latin-1.
 */
import { clip } from "../util";
import { pyStrip } from "./pyre";

export const MIN_TEXT_CHARS = 80;
const IMAGE_EXT = [".jpg", ".jpeg", ".png", ".webp", ".heic"];

/** Método de leitura: pdf (texto do PDF), ocr (foto ou PDF escaneado), texto (arquivo de texto) ou vazio. */
export type TextMethod = "pdf" | "ocr" | "texto" | "vazio";

/** Texto já extraído fora do Worker (pelo gateway) ou guardado de uma leitura anterior. */
export interface Pretext {
  text: string;
  method: TextMethod;
}

/** Conversão de PDF em texto (o `env.AI.toMarkdown` do Workers AI, ou um substituto nos testes). */
export type PdfConverter = (data: Uint8Array, filename: string) => Promise<string>;

/** `data.decode("utf-8")` (o BOM fica no texto) ou, se não for UTF-8 válido, latin-1 exato. */
export function decodeText(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    let out = "";
    for (let i = 0; i < data.length; i += 8192) out += String.fromCharCode.apply(null, data.subarray(i, i + 8192) as unknown as number[]);
    return out;
  }
}

/** Codepoints com espaço removido nas pontas, como `len(text.strip())` do Python. */
export function strippedLength(text: string): number {
  const s = pyStrip(text);
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

export function isPdf(mime: string, filename: string): boolean {
  return mime === "application/pdf" || filename.toLowerCase().endsWith(".pdf");
}

export function isImage(mime: string, filename: string): boolean {
  const name = filename.toLowerCase();
  return mime.startsWith("image/") || IMAGE_EXT.some((ext) => name.endsWith(ext));
}

export function isText(mime: string, filename: string): boolean {
  const name = filename.toLowerCase();
  return mime.startsWith("text/") || [".txt", ".csv", ".ofx"].some((ext) => name.endsWith(ext));
}

/**
 * Converte o PDF com o toMarkdown do Workers AI em texto simples (sem metadados, sem descrever imagens: isso usaria
 * modelos pagos). PDF escaneado volta quase vazio: sem o OCR do gateway, vai para a IA ou para a revisão.
 */
export function workersAiPdfConverter(ai: {
  toMarkdown(files: { name: string; blob: Blob }, options?: unknown): Promise<{ format: string; data?: string; error?: string }>;
}): PdfConverter {
  return async (data, filename) => {
    const res = await ai.toMarkdown(
      { name: filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf`, blob: new Blob([data], { type: "application/pdf" }) },
      { conversionOptions: { output: { format: "text" }, pdf: { metadata: false, images: { convert: false } } } },
    );
    if (res.format === "error") throw new Error(`toMarkdown: ${clip(res.error ?? "erro", 200)}`);
    return res.data ?? "";
  };
}

/**
 * Devolve [texto, método], como o `extract_text` do Python. `pretext` é o texto que o gateway já extraiu (pdftotext
 * ou OCR); sem ele, PDF passa pelo conversor do Worker e imagem fica sem texto (a IA olha a foto).
 */
export async function extractText(
  data: Uint8Array,
  mime: string,
  filename: string,
  opts: { pretext?: Pretext | null; pdf?: PdfConverter | null } = {},
): Promise<[string, TextMethod]> {
  const name = filename || "";
  const pre = opts.pretext;
  if (isPdf(mime, name)) {
    if (pre && pre.method !== "vazio") return [pre.text, pre.method];
    let text = "";
    if (opts.pdf) {
      try {
        text = await opts.pdf(data, name || "documento.pdf");
      } catch (err) {
        console.warn("conversão do PDF falhou:", err instanceof Error ? err.message : err);
      }
    }
    return [text, strippedLength(text) ? "pdf" : "vazio"];
  }
  if (isImage(mime, name)) return pre && pre.method !== "vazio" ? [pre.text, "ocr"] : ["", "vazio"];
  if (isText(mime, name)) return [decodeText(data), "texto"];
  return ["", "vazio"];
}
