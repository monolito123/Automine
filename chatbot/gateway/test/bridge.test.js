import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { WebSocketServer } from 'ws'

import { Bridge, CLOSE_REPLACED, encodeEvent, httpUrl, wsUrl } from '../src/bridge.js'
import { EventStore, SentLog } from '../src/store.js'

const TOKEN = 'token-de-teste-1234567890abcdef'
const quiet = { info () {}, warn () {}, error () {} }

async function tempDir () {
  return fs.mkdtemp(path.join(os.tmpdir(), 'gateway-teste-'))
}

/** Robô falso: aceita o WebSocket com o token, guarda os quadros e deixa o teste responder. */
async function fakeRobot ({ token = TOKEN, status = null } = {}) {
  const frames = []
  const sockets = []
  let connections = 0
  const wss = new WebSocketServer({
    port: 0,
    verifyClient: (info, done) => {
      if (status) return done(false, status, 'recusado')
      done(info.req.headers.authorization === `Bearer ${token}`, 401, 'token inválido')
    }
  })
  await new Promise((resolve) => wss.on('listening', resolve))
  wss.on('connection', (ws) => {
    connections += 1
    sockets.push(ws)
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data)
        const size = buf.readUInt32BE(0)
        frames.push({ ...JSON.parse(buf.subarray(4, 4 + size).toString('utf8')), media: buf.subarray(4 + size) })
      } else {
        const frame = JSON.parse(data.toString('utf8'))
        if (frame.type === 'ping') return ws.send('{"type":"pong"}')
        frames.push(frame)
      }
    })
    ws.send(JSON.stringify({ type: 'welcome', version: 1 }))
  })
  return {
    url: `http://127.0.0.1:${wss.address().port}`,
    frames,
    get connections () { return connections },
    last: () => sockets[sockets.length - 1],
    close: () => new Promise((resolve) => {
      for (const ws of sockets) ws.terminate()
      wss.close(resolve)
    })
  }
}

async function until (pred, ms = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = pred()
    if (v) return v
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('tempo esgotado')
}

function makeBridge (t, robot, store, extra = {}) {
  const bridge = new Bridge({ url: robot.url, token: TOKEN, device: 'teste', store, log: quiet, backoff: () => 20, ...extra })
  t.after(async () => {
    bridge.stop()
    await robot.close()
  })
  return bridge
}

test('endereços do robô', () => {
  assert.equal(wsUrl('https://bot.exemplo.workers.dev'), 'wss://bot.exemplo.workers.dev/gateway')
  assert.equal(wsUrl('https://bot.exemplo.workers.dev/'), 'wss://bot.exemplo.workers.dev/gateway')
  assert.equal(wsUrl('http://127.0.0.1:8787'), 'ws://127.0.0.1:8787/gateway')
  assert.equal(httpUrl('https://bot.exemplo.workers.dev/', '/gateway/file/7'), 'https://bot.exemplo.workers.dev/gateway/file/7')
})

test('evento com arquivo vai num quadro binário com o cabeçalho JSON', () => {
  const frame = encodeEvent({ id: 'A1', from: '5511999999999' }, Buffer.from('%PDF'))
  const size = frame.readUInt32BE(0)
  assert.deepEqual(JSON.parse(frame.subarray(4, 4 + size).toString()), { type: 'event', data: { id: 'A1', from: '5511999999999' } })
  assert.equal(frame.subarray(4 + size).toString(), '%PDF')
  assert.equal(typeof encodeEvent({ id: 'A2' }), 'string')
})

test('conecta com o token, apresenta-se, manda eventos e apaga os confirmados', async (t) => {
  const robot = await fakeRobot()
  const store = new EventStore(await tempDir())
  await store.load()
  const bridge = makeBridge(t, robot, store)
  bridge.status({ status: 'open', me: '5511900000000' })
  bridge.start()
  await until(() => robot.frames.find((f) => f.type === 'hello'))
  assert.ok(robot.frames.find((f) => f.type === 'connection' && f.status === 'open'))

  await bridge.event({ event: 'message', id: 'M1', from: '5511988887777', type: 'text', text: 'oi' })
  await bridge.event({ event: 'message', id: 'D1', from: '5511988887777', type: 'document' }, Buffer.from('%PDF-1.4 teste'))
  await until(() => robot.frames.find((f) => f.data?.id === 'D1'))
  const doc = robot.frames.find((f) => f.data?.id === 'D1')
  assert.equal(doc.media.toString(), '%PDF-1.4 teste')
  assert.equal(store.size, 2)

  robot.last().send(JSON.stringify({ type: 'done', ref: 'M1' }))
  robot.last().send(JSON.stringify({ type: 'done', ref: 'D1' }))
  await until(() => store.size === 0)
})

test('pedido de envio do robô vira evento e a confirmação volta', async (t) => {
  const robot = await fakeRobot()
  const store = new EventStore(await tempDir())
  await store.load()
  const bridge = makeBridge(t, robot, store)
  bridge.on('send', (frame) => bridge.ack(frame.id, `WA-${frame.id}`))
  bridge.start()
  await until(() => robot.frames.find((f) => f.type === 'hello'))
  robot.last().send(JSON.stringify({ type: 'send', id: 7, to: '5511988887777', kind: 'text', text: 'olá' }))
  const ack = await until(() => robot.frames.find((f) => f.type === 'ack'))
  assert.deepEqual(ack, { type: 'ack', id: 7, wa: 'WA-7' })
  bridge.nack(8, 'número sem WhatsApp', false)
  const nack = await until(() => robot.frames.find((f) => f.type === 'nack'))
  assert.deepEqual(nack, { type: 'nack', id: 8, error: 'número sem WhatsApp', retryable: false })
})

test('depois de cair, reconecta e reenvia o que não foi confirmado', async (t) => {
  const robot = await fakeRobot()
  const dir = await tempDir()
  const store = new EventStore(dir)
  await store.load()
  const bridge = makeBridge(t, robot, store)
  bridge.status({ status: 'open', me: '5511900000000' })
  bridge.start()
  await until(() => robot.frames.find((f) => f.type === 'hello'))
  await bridge.event({ event: 'message', id: 'P1', from: '5511988887777', type: 'text', text: 'primeira' })
  await until(() => robot.frames.find((f) => f.data?.id === 'P1'))
  robot.last().terminate() // queda sem aviso
  await until(() => robot.connections === 2)
  await until(() => robot.frames.filter((f) => f.data?.id === 'P1').length === 2)
  // o estado do WhatsApp também é repetido na conexão nova
  assert.equal(robot.frames.filter((f) => f.type === 'connection').length, 2)

  // o evento continua no disco para a próxima partida do gateway
  const again = new EventStore(dir)
  assert.equal(await again.load(), 1)
  assert.equal(again.pending()[0].payload.text, 'primeira')
})

test('outro gateway assumiu a conexão: este para de reconectar', async (t) => {
  const robot = await fakeRobot()
  const store = new EventStore(await tempDir())
  await store.load()
  const bridge = makeBridge(t, robot, store)
  let replaced = false
  bridge.on('replaced', () => { replaced = true })
  bridge.start()
  await until(() => robot.frames.find((f) => f.type === 'hello'))
  robot.last().close(CLOSE_REPLACED, 'substituída por uma conexão nova')
  await until(() => replaced)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(robot.connections, 1)
})

test('token recusado: espera antes de tentar de novo', async (t) => {
  const robot = await fakeRobot({ token: 'outro-token' })
  const store = new EventStore(await tempDir())
  await store.load()
  const errors = []
  const bridge = makeBridge(t, robot, store, { log: { ...quiet, error: (msg) => errors.push(String(msg)) }, rejectedWaitMs: 60_000 })
  bridge.start()
  await until(() => errors.some((e) => e.includes('token')))
  assert.equal(bridge.connected, false)
})

test('evento sem confirmação é reenviado e, depois do limite, guardado à parte', async (t) => {
  const robot = await fakeRobot()
  const dir = await tempDir()
  const store = new EventStore(dir)
  await store.load()
  let now = 1_000_000
  const bridge = makeBridge(t, robot, store, { now: () => now, resendMs: 1000, maxSends: 2 })
  bridge.start()
  await until(() => robot.frames.find((f) => f.type === 'hello'))
  await bridge.event({ event: 'message', id: 'R1', from: '5511988887777', type: 'text', text: 'oi' })
  await until(() => robot.frames.filter((f) => f.data?.id === 'R1').length === 1)
  now += 2000
  await bridge.resendOverdue()
  await until(() => robot.frames.filter((f) => f.data?.id === 'R1').length === 2)
  now += 2000
  await bridge.resendOverdue()
  assert.equal(store.size, 0)
  const dead = await fs.readdir(path.join(dir, 'nao-entregues'))
  assert.deepEqual(dead, ['R1.json'])
})

test('mensagens não entregues saem 30 dias depois de o gateway desistir delas', async () => {
  const DAY = 24 * 3600_000
  const t0 = Date.UTC(2026, 11, 1)
  const dir = await tempDir()
  const store = new EventStore(dir)
  await store.load()
  await store.add({ event: 'message', id: 'A', from: '5511988887777', type: 'text', text: 'oi' })
  await store.add({ event: 'message', id: 'B', from: '5511988887777', type: 'document' }, Buffer.from('%PDF-1.4'))
  await store.giveUp('A', t0)
  await store.giveUp('B', t0 + 10 * DAY)
  const deadDir = path.join(dir, 'nao-entregues')
  assert.deepEqual((await fs.readdir(deadDir)).sort(), ['A.json', 'B.bin', 'B.json'])
  assert.equal(await store.pruneDead(30 * DAY, t0 + 30 * DAY), 0) // no limite do prazo, ainda fica
  assert.equal(await store.pruneDead(30 * DAY, t0 + 31 * DAY), 1)
  assert.deepEqual((await fs.readdir(deadDir)).sort(), ['B.bin', 'B.json'])
  assert.equal(await store.pruneDead(30 * DAY, t0 + 41 * DAY), 1)
  assert.deepEqual(await fs.readdir(deadDir), [])
  assert.equal(await new EventStore(await tempDir()).pruneDead(30 * DAY), 0) // pasta ainda não existe
})

test('registro de enviadas: o mesmo id não é enviado duas vezes, nem depois de reiniciar', async (t) => {
  const dir = await tempDir()
  const log = new SentLog(dir, 3)
  await log.load()
  for (let i = 1; i <= 5; i++) await log.add(i, `WA${i}`)
  assert.equal(log.get(5), 'WA5')
  const again = new SentLog(dir, 3)
  assert.equal(await again.load(), 3) // guarda só os mais recentes
  assert.equal(again.get(1), null)
  assert.equal(again.get(4), 'WA4')
  assert.deepEqual(again.waIds(), ['WA3', 'WA4', 'WA5'])
})
