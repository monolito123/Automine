import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  BoundedSet,
  KeyedQueue,
  RateLimiter,
  backoffMs,
  describeMedia,
  digits,
  extractText,
  fmtBrasilia,
  jidNumber,
  knownJid,
  parseRestoreTime,
  wakeAfterRestore,
  toJid,
  typingDelayMs
} from '../src/lib.js'

test('digits e toJid', () => {
  assert.equal(digits('+55 (11) 91146-8446'), '5511911468446')
  assert.equal(toJid('+55 11 91146-8446'), '5511911468446@s.whatsapp.net')
  assert.equal(toJid('123@lid'), '123@lid')
  assert.equal(toJid('lid987654321'), '987654321@lid')
  assert.throws(() => toJid('123'))
})

test('knownJid devolve o JID em que o contato escreveu', () => {
  const known = new Map([['5511911468446', '551191146844@s.whatsapp.net'], ['lid42', '42@lid']])
  assert.equal(knownJid('+55 11 91146-8446', known), '551191146844@s.whatsapp.net')
  assert.equal(knownJid('lid42', known), '42@lid')
  assert.equal(knownJid('5511000000000', known), null)
})

test('BoundedSet descarta os mais antigos', () => {
  const s = new BoundedSet(2)
  s.add('a'); s.add('b'); s.add('c')
  assert.equal(s.has('a'), false)
  assert.equal(s.has('c'), true)
})

test('KeyedQueue mantém a ordem por chave', async () => {
  const q = new KeyedQueue()
  const order = []
  const slow = q.run('x', async () => { await new Promise((r) => setTimeout(r, 20)); order.push(1) })
  const fast = q.run('x', async () => { order.push(2) })
  await Promise.all([slow, fast])
  assert.deepEqual(order, [1, 2])
})

test('KeyedQueue continua depois de um erro', async () => {
  const q = new KeyedQueue()
  await assert.rejects(q.run('k', async () => { throw new Error('falhou') }))
  assert.equal(await q.run('k', async () => 'ok'), 'ok')
})

test('RateLimiter espera quando estoura o limite', async () => {
  let now = 0
  const waits = []
  const limiter = new RateLimiter(2, () => now, async (ms) => { waits.push(ms); now += ms })
  await limiter.take(); await limiter.take(); await limiter.take()
  assert.equal(waits.length, 1)
  assert.ok(waits[0] >= 60_000)
})

test('typingDelayMs respeita mínimo e máximo', () => {
  assert.equal(typingDelayMs(1, { perChar: 20, max: 4000, min: 600 }), 600)
  assert.equal(typingDelayMs(10_000, { perChar: 20, max: 4000, min: 600 }), 4000)
})

test('extractText cobre texto simples, estendido e respostas antigas de botão', () => {
  assert.equal(extractText({ conversation: 'oi' }), 'oi')
  assert.equal(extractText({ extendedTextMessage: { text: 'olá' } }), 'olá')
  assert.equal(extractText({ buttonsResponseMessage: { selectedDisplayText: 'Sim' } }), 'Sim')
})

test('describeMedia para documento e imagem', () => {
  const doc = describeMedia('documentMessage', { documentMessage: { mimetype: 'application/pdf', fileName: 'guia.pdf', fileLength: 10 } }, 'ID1')
  assert.deepEqual(doc, { kind: 'document', mimetype: 'application/pdf', filename: 'guia.pdf', size: 10, caption: '' })
  const img = describeMedia('imageMessage', { imageMessage: { mimetype: 'image/jpeg', caption: 'conta de luz' } }, 'ID2')
  assert.equal(img.kind, 'image')
  assert.equal(img.filename, 'foto-ID2.jpg')
  assert.equal(img.caption, 'conta de luz')
  assert.equal(describeMedia('audioMessage', { audioMessage: {} }, 'ID3'), null)
})

test('jidNumber tira o aparelho e o domínio do JID', () => {
  assert.equal(jidNumber('5511999999999:12@s.whatsapp.net'), '5511999999999')
  assert.equal(jidNumber('5511999999999@s.whatsapp.net'), '5511999999999')
})

test('backoffMs cresce até 1 minuto, com variação', () => {
  assert.equal(backoffMs(0, () => 0.5), 1000)
  assert.equal(backoffMs(3, () => 0.5), 8000)
  assert.equal(backoffMs(20, () => 0.5), 60_000)
  assert.equal(backoffMs(20, () => 1), 72_000)
})

test('parseRestoreTime: horário de Brasília, ISO com fuso e datas impossíveis', () => {
  const ms = Date.UTC(2026, 11, 1, 13, 0) // 01/12/2026 10:00 em Brasília
  assert.equal(parseRestoreTime('2026-12-01 10:00'), ms)
  assert.equal(parseRestoreTime(' 2026-12-01T10:00 '), ms)
  assert.equal(parseRestoreTime('2026-12-01T13:00:00Z'), ms)
  assert.equal(parseRestoreTime('2026-12-01T10:00-03:00'), ms)
  assert.equal(parseRestoreTime('2026-12-01'), Date.UTC(2026, 11, 1, 3, 0))
  for (const bad of ['2026-02-30 10:00', '2026-12-01 25:00', 'ontem', '', undefined, '01/12/2026 10:00']) {
    assert.equal(parseRestoreTime(bad), null, String(bad))
  }
  assert.equal(fmtBrasilia(ms), '01/12/2026 10:00')
})

test('wakeAfterRestore acorda o robô depois de agendar a restauração e espera ele voltar', async () => {
  const waits = []
  const wait = async (ms) => { waits.push(ms) }
  let calls = 0
  const back = await wakeAfterRestore(async () => {
    calls++
    if (calls === 1) throw new Error('reiniciando')
    if (calls === 2) return { ok: true } // sem o token: não é a situação completa
    return { ok: true, situacao: 'ok', banco_mb: 0 }
  }, { wait })
  assert.deepEqual(back, { ok: true, situacao: 'ok', banco_mb: 0 })
  assert.deepEqual(waits, [3000, 2000, 2000])

  waits.length = 0
  const never = await wakeAfterRestore(async () => { throw new Error('fora do ar') }, { wait, tries: 3 })
  assert.equal(never, null)
  assert.deepEqual(waits, [3000, 2000, 2000])
})
