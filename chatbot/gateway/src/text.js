// Texto dos documentos extraído no próprio aparelho, de graça: pdftotext (poppler) para PDFs digitais e Tesseract
// para fotos e PDFs escaneados — quando estão instalados (Termux: pkg install poppler tesseract). O robô recebe o
// texto pronto junto com o arquivo e não gasta IA nem tempo de processamento com isso. Sem as ferramentas, o robô
// lê sozinho (toMarkdown e IA da Cloudflare).
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const MAX_OCR_PAGES = 6
export const MIN_TEXT_CHARS = 80
/** O texto vai no cabeçalho do quadro binário (até 2 MiB no robô). */
export const MAX_TEXT_CHARS = 500_000

const found = new Map()

/** O comando existe no PATH? (resultado guardado) */
export async function has (cmd) {
  if (found.has(cmd)) return found.get(cmd)
  let ok = false
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    try {
      await fs.access(path.join(dir, cmd), fs.constants.X_OK)
      ok = true
      break
    } catch { /* próximo */ }
  }
  found.set(cmd, ok)
  return ok
}

function run (cmd, args, timeout = 90_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      resolve(err && !stdout ? '' : stdout || '')
    })
  })
}

async function withTemp (fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'automine-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const stripped = (text) => text.replace(/\s+/g, '').length

let langs = null

/** Idioma do OCR: o pedido (por) se estiver instalado; senão, inglês (melhor que nada para números). */
async function ocrLanguage (wanted) {
  if (langs === null) {
    const out = await run('tesseract', ['--list-langs'], 15_000)
    langs = new Set(out.split('\n').map((l) => l.trim()).filter(Boolean))
  }
  return langs.has(wanted) || !langs.size ? wanted : langs.has('eng') ? 'eng' : wanted
}

export async function pdfText (data) {
  if (!(await has('pdftotext'))) return ''
  return withTemp(async (dir) => {
    const src = path.join(dir, 'doc.pdf')
    await fs.writeFile(src, data)
    return run('pdftotext', ['-layout', '-enc', 'UTF-8', src, '-'])
  })
}

async function ocrFile (file, lang) {
  let text = await run('tesseract', [file, '-', '-l', lang, '--psm', '1'], 120_000)
  if (stripped(text) < MIN_TEXT_CHARS) {
    const alt = await run('tesseract', [file, '-', '-l', lang, '--psm', '3'], 120_000)
    if (stripped(alt) > stripped(text)) text = alt
  }
  return text
}

export async function ocrImage (data, lang = 'por') {
  if (!(await has('tesseract'))) return ''
  const language = await ocrLanguage(lang)
  return withTemp(async (dir) => {
    const src = path.join(dir, 'img')
    await fs.writeFile(src, data)
    return ocrFile(src, language)
  })
}

export async function ocrPdf (data, lang = 'por') {
  if (!((await has('pdftoppm')) && (await has('tesseract')))) return ''
  const language = await ocrLanguage(lang)
  return withTemp(async (dir) => {
    const src = path.join(dir, 'doc.pdf')
    await fs.writeFile(src, data)
    await run('pdftoppm', ['-r', '200', '-gray', '-png', '-l', String(MAX_OCR_PAGES), src, path.join(dir, 'p')], 120_000)
    const pages = (await fs.readdir(dir)).filter((n) => /^p.*\.png$/.test(n)).sort()
    const out = []
    for (const page of pages) out.push(await ocrFile(path.join(dir, page), language))
    return out.join('\n\f')
  })
}

const isPdf = (mime, name) => mime === 'application/pdf' || name.endsWith('.pdf')
const isImage = (mime, name) => mime.startsWith('image/') || /\.(jpe?g|png|webp|heic)$/.test(name)

/**
 * Texto do arquivo para mandar junto ao robô: `{ text, method }` (method: pdf | ocr) ou null quando não deu (o robô
 * tenta sozinho). Só PDFs e fotos; planilhas, XML e textos o robô lê direto.
 */
export async function localText (data, mime, filename, { ocr = true, lang = 'por' } = {}) {
  const name = String(filename || '').toLowerCase()
  const type = String(mime || '').split(';')[0].trim().toLowerCase()
  let result = null
  if (isPdf(type, name)) {
    const text = await pdfText(data)
    if (stripped(text) >= MIN_TEXT_CHARS) {
      result = { text, method: 'pdf' }
    } else if (ocr) {
      const scanned = await ocrPdf(data, lang)
      if (stripped(scanned)) result = { text: scanned, method: 'ocr' }
    }
  } else if (isImage(type, name) && ocr) {
    const text = await ocrImage(data, lang)
    if (stripped(text)) result = { text, method: 'ocr' }
  }
  if (result && result.text.length > MAX_TEXT_CHARS) result.text = result.text.slice(0, MAX_TEXT_CHARS)
  return result
}
