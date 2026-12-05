// Ponte com o robô: um WebSocket de SAÍDA do gateway para o Worker na Cloudflare (wss://<worker>/gateway), com o
// token no cabeçalho. Nenhuma porta aberta no celular ou no PC; funciona atrás de qualquer rede (4G, Wi-Fi, NAT).
//
// - eventos (mensagens recebidas) ficam no disco até o robô responder `done`; depois de uma queda, tudo é reenviado;
// - `send` do robô vira evento 'send' para o index.js entregar no WhatsApp e responder com ack/nack;
// - ping a cada 30 s (respondido pela Cloudflare sem acordar o robô); sem resposta, reconecta;
// - reconexão com espera progressiva (1 s → 1 min); token recusado espera mais e avisa no log.
// O protocolo completo está em worker/src/gateway/protocol.ts.
import { EventEmitter } from 'node:events'

import WebSocket from 'ws'

import { backoffMs } from './lib.js'

export const PROTOCOL_VERSION = 1
export const PING = '{"type":"ping"}'
/** Código com que o robô fecha a conexão quando outro gateway conecta com o mesmo token. */
export const CLOSE_REPLACED = 4001

export function wsUrl (botUrl) {
  const u = new URL(botUrl)
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:'
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/gateway`
  u.search = ''
  u.hash = ''
  return u.toString()
}

export function httpUrl (botUrl, pathname) {
  const u = new URL(botUrl)
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${pathname}`
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** Evento sem arquivo: quadro de texto. Com arquivo: [tamanho do cabeçalho (4 bytes)][cabeçalho JSON][bytes]. */
export function encodeEvent (payload, media = null) {
  const header = JSON.stringify({ type: 'event', data: payload })
  if (!media) return header
  const head = Buffer.from(header, 'utf8')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(head.length)
  return Buffer.concat([size, head, media])
}

export class Bridge extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.url endereço do Worker (https://…)
   * @param {string} opts.token GATEWAY_TOKEN
   * @param {import('./store.js').EventStore} opts.store eventos pendentes
   */
  constructor ({
    url, token, device = 'gateway', store, log = console, WebSocketImpl = WebSocket, now = () => Date.now(),
    pingMs = 30_000, staleMs = 100_000, resendMs = 180_000, maxSends = 8, backoff = backoffMs, rejectedWaitMs = 5 * 60_000
  }) {
    super()
    this.url = wsUrl(url)
    this.token = token
    this.device = device
    this.store = store
    this.log = log
    this.WebSocketImpl = WebSocketImpl
    this.now = now
    this.pingMs = pingMs
    this.staleMs = staleMs
    this.resendMs = resendMs
    this.maxSends = maxSends
    this.backoff = backoff
    this.rejectedWaitMs = rejectedWaitMs
    this.ws = null
    this.attempt = 0
    this.stopped = true
    this.lastStatus = null
    this.lastSeen = 0
    this.timers = new Set()
    this.reconnectTimer = null
    this.flushing = Promise.resolve()
  }

  get connected () {
    return Boolean(this.ws) && this.ws.readyState === this.WebSocketImpl.OPEN
  }

  start () {
    if (!this.stopped) return
    this.stopped = false
    this.#every(this.pingMs, () => this.#ping())
    this.#every(Math.min(60_000, this.resendMs), () => {
      this.resendOverdue().catch((err) => this.log.error({ err: err.message }, 'falha ao reenviar eventos'))
    })
    this.#connect()
  }

  stop () {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.timers.clear()
    clearTimeout(this.reconnectTimer)
    try {
      this.ws?.close(1000, 'gateway encerrando')
    } catch { /* já fechado */ }
  }

  /** Estado da conexão com o WhatsApp (open, close, connecting, logged_out); repetido a cada reconexão. */
  status (update) {
    this.lastStatus = { ...update }
    this.#send(JSON.stringify({ type: 'connection', ...update }))
  }

  /** Mensagem recebida: grava no disco e manda (agora ou na próxima conexão). */
  async event (payload, media = null) {
    if (this.store.get(payload.id)) return // repetida (o WhatsApp às vezes entrega duas vezes)
    const rec = await this.store.add(payload, media)
    await this.#queue(() => this.#sendEvent(rec))
  }

  ack (id, wa) {
    this.#send(JSON.stringify({ type: 'ack', id, wa: wa ?? null }))
  }

  nack (id, error, retryable = true) {
    this.#send(JSON.stringify({ type: 'nack', id, error: String(error || 'erro').slice(0, 300), retryable: retryable !== false }))
  }

  // ---------------------------------------------------------------------------

  #every (ms, fn) {
    const t = setInterval(fn, ms)
    t.unref?.()
    this.timers.add(t)
  }

  /** Envios de eventos em ordem (leitura do arquivo no disco é assíncrona). */
  #queue (task) {
    const run = this.flushing.then(task, task)
    this.flushing = run.catch((err) => this.log.error({ err: err.message }, 'falha ao mandar evento ao robô'))
    return this.flushing
  }

  #send (data) {
    if (!this.connected) return false
    try {
      this.ws.send(data)
      return true
    } catch (err) {
      this.log.warn({ err: err.message }, 'não deu para mandar ao robô')
      return false
    }
  }

  async #sendEvent (rec) {
    if (!this.connected || !this.store.get(rec.payload.id)) return
    const media = rec.media ? await this.store.media(rec.payload.id) : null
    if (this.#send(encodeEvent(rec.payload, media))) {
      rec.sends += 1
      rec.lastSent = this.now()
    }
  }

  #connect () {
    if (this.stopped) return
    const ws = new this.WebSocketImpl(this.url, {
      headers: { Authorization: `Bearer ${this.token}` },
      handshakeTimeout: 20_000,
      maxPayload: 64 * 1024 * 1024
    })
    this.ws = ws
    let rejectedStatus = null

    ws.on('open', () => {
      this.attempt = 0
      this.lastSeen = this.now()
      this.log.info({ url: this.url }, 'conectado ao robô')
      ws.send(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION, device: this.device }))
      if (this.lastStatus) ws.send(JSON.stringify({ type: 'connection', ...this.lastStatus }))
      // tudo que ficou pendente vai de novo, na ordem (o robô ignora o que já tratou)
      for (const rec of this.store.pending()) this.#queue(() => this.#sendEvent(rec))
      this.emit('open')
    })

    ws.on('message', (data, isBinary) => {
      this.lastSeen = this.now()
      if (isBinary) return
      let frame
      try {
        frame = JSON.parse(data.toString('utf8'))
      } catch {
        return
      }
      this.#onFrame(frame).catch((err) => this.log.error({ err: err.message }, 'erro ao tratar quadro do robô'))
    })

    ws.on('unexpected-response', (_req, res) => {
      rejectedStatus = res.statusCode
      let body = ''
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        const why = body.trim().slice(0, 200)
        if (res.statusCode === 401) this.log.error('o robô recusou o token: confira GATEWAY_TOKEN (o mesmo valor do Worker)')
        else this.log.error({ status: res.statusCode, why }, 'o robô recusou a conexão')
      })
      try { ws.terminate() } catch { /* já fechado */ }
      this.#scheduleReconnect(rejectedStatus)
    })

    ws.on('error', (err) => {
      if (rejectedStatus === null) this.log.warn({ err: err.message }, 'erro na conexão com o robô')
    })

    ws.on('close', (code, reason) => {
      if (this.ws === ws) this.ws = null
      if (rejectedStatus !== null) return // já reagendado
      const why = reason?.toString?.() || ''
      this.emit('close', code, why)
      if (code === CLOSE_REPLACED) {
        this.log.error('outro gateway se conectou ao robô com o mesmo token; este aqui para para não disputar a conexão')
        this.stopped = true
        this.emit('replaced')
        return
      }
      this.log.warn({ code, why }, 'conexão com o robô fechada; reconectando')
      this.#scheduleReconnect(null)
    })
  }

  #scheduleReconnect (status) {
    if (this.stopped) return
    clearTimeout(this.reconnectTimer)
    // token recusado ou robô sem configuração: espera mais (não adianta insistir a cada segundo)
    const wait = status === 401 || status === 403 || status === 503 ? this.rejectedWaitMs : this.backoff(this.attempt++)
    this.reconnectTimer = setTimeout(() => this.#connect(), wait)
    this.reconnectTimer.unref?.()
  }

  #ping () {
    if (!this.connected) return
    if (this.now() - this.lastSeen > this.staleMs) {
      this.log.warn('o robô parou de responder; reconectando')
      try { this.ws.terminate() } catch { /* já fechado */ }
      return
    }
    this.#send(PING)
  }

  /**
   * Evento enviado há muito tempo sem `done`: manda de novo; depois de maxSends envios, desiste e guarda em
   * `estado/nao-entregues/` (chamado pelo relógio interno; devolve quando terminar).
   */
  async resendOverdue () {
    if (!this.connected) return
    const now = this.now()
    const work = []
    for (const rec of this.store.pending()) {
      if (!rec.lastSent || now - rec.lastSent < this.resendMs) continue
      if (rec.sends >= this.maxSends) {
        this.log.error({ id: rec.payload.id }, 'o robô nunca confirmou esta mensagem; guardada em estado/nao-entregues')
        work.push(this.store.giveUp(rec.payload.id, now))
        continue
      }
      work.push(this.#queue(() => this.#sendEvent(rec)))
    }
    await Promise.all(work)
  }

  async #onFrame (frame) {
    switch (frame?.type) {
      case 'welcome':
        if (frame.version !== PROTOCOL_VERSION) {
          this.log.warn({ robo: frame.version, gateway: PROTOCOL_VERSION }, 'versões diferentes do protocolo: atualize o gateway')
        }
        return
      case 'done':
        await this.store.done(String(frame.ref))
        return
      case 'send':
        this.emit('send', frame)
        return
      case 'pong':
      default:
    }
  }
}
