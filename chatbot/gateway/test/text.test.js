import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { has, localText, ocrImage } from '../src/text.js'

/** PDF mínimo com uma camada de texto (Helvetica), para testar o pdftotext de verdade. */
function makePdf (lines) {
  const content = ['BT', '/F1 14 Tf', '50 780 Td', '18 TL']
  for (const line of lines) content.push(`(${line}) Tj`, 'T*')
  content.push('ET')
  const stream = content.join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const LINES = [
  'EXTRATO DE VENDAS CARTAO - NOVEMBRO 2026',
  'Debito 1.234,56 taxa 1,99% Credito a vista 2.345,67 taxa 3,49%',
  'Parcelado 2 a 6 3.456,78 taxa 4,29% Antecipacao 1,89% ao mes'
]

test('PDF digital: o texto sai pelo pdftotext', { skip: !(await has('pdftotext')) && 'pdftotext não instalado' }, async () => {
  const pre = await localText(makePdf(LINES), 'application/pdf', 'extrato.pdf')
  assert.equal(pre.method, 'pdf')
  assert.match(pre.text, /Credito a vista 2\.345,67/)
})

test('foto: o texto sai pelo OCR', { skip: !((await has('pdftoppm')) && (await has('tesseract'))) && 'OCR não instalado' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-teste-'))
  await fs.writeFile(path.join(dir, 'doc.pdf'), makePdf(LINES))
  await promisify(execFile)('pdftoppm', ['-r', '150', '-gray', '-png', '-singlefile', path.join(dir, 'doc.pdf'), path.join(dir, 'pagina')])
  const png = await fs.readFile(path.join(dir, 'pagina.png'))
  const text = await ocrImage(png)
  assert.match(text, /EXTRATO/)
  const pre = await localText(png, 'image/png', 'foto.png')
  assert.equal(pre.method, 'ocr')
})

test('outros arquivos ficam para o robô', async () => {
  assert.equal(await localText(Buffer.from('a;b\n1;2\n'), 'text/csv', 'vendas.csv'), null)
  assert.equal(await localText(Buffer.from('não é pdf'), 'application/pdf', 'quebrado.pdf', { ocr: false }), null)
})
