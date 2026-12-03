// Gateway WhatsApp da Automine.
//
// Conecta um número de WhatsApp como "aparelho vinculado" (WhatsApp Web multi-dispositivo)
// usando a biblioteca Baileys, sem a API oficial da Meta e sem custo por mensagem.
// Repassa as mensagens recebidas ao bot (POST BOT_INBOUND_URL) e expõe uma API HTTP
// interna (protegida por GATEWAY_TOKEN) para o bot enviar textos e documentos.
//
// ATENÇÃO: conexões não oficiais violam os Termos de Serviço do WhatsApp e o número pode
// ser banido. Use um número dedicado e mantenha o volume baixo (veja docs/WHATSAPP-SEM-API.md).
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  makeWASocket,
  normalizeMessageContent,
  useMultiFileAuthState
} from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'

import {
  BoundedSet,
  KeyedQueue,
  RateLimiter,
  describeMedia,
  digits,
  extractText,
  jitter,
  knownJid,
  readJsonBody,
  sendJson,
  sleep,
  toJid,
  tokenMatches,
  typingDelayMs
} from './lib.js'

const cfg = {
  port: Number(process.env.GATEWAY_PORT || 3000),
  host: process.env.GATEWAY_HOST || '0.0.0.0',
  token: process.env.GATEWAY_TOKEN || '',
  botUrl: process.env.BOT_INBOUND_URL || 'http://127.0.0.1:8080/internal/whatsapp/inbound',
  authDir: process.env.AUTH_DIR || './session',
  pairingPhone: digits(process.env.PAIRING_PHONE || ''),
  maxMediaBytes: Number(process.env.MAX_MEDIA_MB || process.env.MAX_DOC_MB || 25) * 1024 * 1024, // mesmo limite do bot
  minDelay: Number(process.env.SEND_MIN_DELAY_MS || 1200),
  maxDelay: Number(process.env.SEND_MAX_DELAY_MS || 3500),
  typingPerChar: Number(process.env.TYPING_MS_PER_CHAR || 20),
  typingMax: Number(process.env.TYPING_MAX_MS || 4000),
  ratePerMinute: Number(process.env.SEND_RATE_PER_MINUTE || 20),
  readReceipts: process.env.READ_RECEIPTS !== '0',
  rejectCalls: process.env.REJECT_CALLS !== '0',
  selfChatAdmin: process.env.ADMIN_SELF_CHAT !== '0',
  logLevel: process.env.LOG_LEVEL || 'info'
}

const log = pino({ level: cfg.logLevel, base: { svc: 'gateway' } })
const baileysLog = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn', base: { svc: 'baileys' } })

if (!cfg.token) {
  log.error('Defina GATEWAY_TOKEN (o mesmo valor no bot e no gateway).')
  process.exit(1)
}

const state = {
  sock: null,
  connected: false,
  me: null, // telefone (só dígitos) do número conectado
  qr: null,
  pairingCode: null,
  pairingRequested: false,
  loggedOut: false,
  lastDisconnect: null,
  startedAt: new Date().toISOString(),
  reconnectAttempt: 0
}

const sentIds = new BoundedSet(10_000) // mensagens enviadas por este gateway (para ignorar o eco)
const chatJidByPhone = new Map() // responde no mesmo JID (telefone ou LID) em que o cliente escreveu
const sendQueue = new KeyedQueue()
const inboundQueue = new KeyedQueue()
const limiter = new RateLimiter(cfg.ratePerMinute)
const deadLetterFile = path.join(path.dirname(path.resolve(cfg.authDir)), 'inbound-nao-entregues.jsonl')

// ---------------------------------------------------------------------------
// Conexão com o WhatsApp
// ---------------------------------------------------------------------------

async function connect () {
  await fs.mkdir(cfg.authDir, { recursive: true })
  const { state: auth, saveCreds } = await useMultiFileAuthState(cfg.authDir)
  let version
  try {
    ({ version } = await fetchLatestBaileysVersion())
  } catch (err) {
    log.warn({ err: err.message }, 'não consegui consultar a versão do WhatsApp Web; usando a padrão')
  }

  const sock = makeWASocket({
    version,
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, baileysLog) },
    logger: baileysLog,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, // não aparece "online" o tempo todo (o celular continua recebendo notificações)
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) => isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)
  })
  state.sock = sock

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr) {
      state.qr = qr
      if (cfg.pairingPhone && !state.pairingRequested && !sock.authState.creds.registered) {
        state.pairingRequested = true
        try {
          const code = await sock.requestPairingCode(cfg.pairingPhone)
          state.pairingCode = code.match(/.{1,4}/g).join('-')
          log.info(`CÓDIGO DE PAREAMENTO: ${state.pairingCode}  (WhatsApp > Aparelhos conectados > Conectar com número de telefone)`)
        } catch (err) {
          log.error({ err: err.message }, 'falha ao pedir código de pareamento; use o QR code')
        }
      }
      if (!cfg.pairingPhone) {
        try {
          const ascii = await QRCode.toString(qr, { type: 'terminal', small: true })
          log.info('Escaneie o QR code abaixo em WhatsApp > Aparelhos conectados > Conectar um aparelho')
          process.stdout.write(ascii + '\n')
        } catch { /* o QR também fica disponível em GET /qr */ }
      }
    }
    if (connection === 'open') {
      state.connected = true
      state.qr = null
      state.pairingCode = null
      state.loggedOut = false
      state.reconnectAttempt = 0
      state.me = digits(jidNormalizedUser(sock.user?.id || '').split('@')[0])
      log.info({ me: state.me }, 'conectado ao WhatsApp')
      notifyBot({ event: 'connection', status: 'open', me: state.me })
    }
    if (connection === 'close') {
      state.connected = false
      const code = lastDisconnect?.error?.output?.statusCode
      state.lastDisconnect = { code, message: lastDisconnect?.error?.message, at: new Date().toISOString() }
      if (code === DisconnectReason.loggedOut) {
        state.loggedOut = true
        log.error('sessão encerrada no celular (logout). Apagando a sessão local para parear de novo.')
        notifyBot({ event: 'connection', status: 'logged_out' })
        await fs.rm(cfg.authDir, { recursive: true, force: true })
        state.pairingRequested = false
      }
      const wait = Math.min(60_000, 2_000 * 2 ** state.reconnectAttempt++)
      log.warn({ code, wait }, 'conexão fechada; reconectando')
      setTimeout(() => connect().catch((err) => log.error({ err: err.message }, 'falha ao reconectar')), wait)
    }
  })

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      const key = msg.key?.remoteJid || 'desconhecido'
      inboundQueue.run(key, () => handleMessage(sock, msg)).catch((err) =>
        log.error({ err: err.message, id: msg.key?.id }, 'erro ao tratar mensagem recebida'))
    }
  })

  sock.ev.on('call', async (calls) => {
    if (!cfg.rejectCalls) return
    for (const call of calls) {
      if (call.status !== 'offer') continue
      try {
        await sock.rejectCall(call.id, call.from)
        await sendText(call.from, 'Este número é atendido por mensagens. Escreva aqui que respondemos em instantes.')
      } catch (err) {
        log.warn({ err: err.message }, 'não consegui recusar a ligação')
      }
    }
  })
}

/** Telefone (só dígitos) de quem escreveu, resolvendo o identificador LID quando preciso. */
async function resolvePhone (sock, key) {
  for (const jid of [key.remoteJid, key.remoteJidAlt]) {
    if (jid && isPnUser(jid)) return digits(jidNormalizedUser(jid).split('@')[0])
  }
  if (key.remoteJid && isLidUser(key.remoteJid)) {
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(key.remoteJid)
      if (pn) return digits(jidNormalizedUser(pn).split('@')[0])
    } catch { /* sem mapeamento ainda */ }
    return `lid${digits(key.remoteJid.split('@')[0])}`
  }
  return null
}

async function handleMessage (sock, msg) {
  const jid = msg.key?.remoteJid
  if (!jid || !msg.message || isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) return
  const content = normalizeMessageContent(msg.message)
  const type = getContentType(content)
  if (!type || ['protocolMessage', 'reactionMessage', 'pollUpdateMessage', 'stickerMessage', 'senderKeyDistributionMessage'].includes(type)) return

  const phone = await resolvePhone(sock, msg.key)
  if (!phone) return
  const selfChat = Boolean(state.me) && phone === state.me
  const base = {
    id: msg.key.id,
    from: phone,
    jid,
    push_name: msg.pushName || null,
    timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)),
    self: false
  }

  if (msg.key.fromMe) {
    if (sentIds.has(msg.key.id)) return // eco de uma mensagem enviada pelo próprio bot
    if (selfChat && cfg.selfChatAdmin) {
      base.self = true // comando digitado em "Conversar comigo" no celular da empresa
    } else if (!selfChat) {
      await forwardToBot({ event: 'human_reply', ...base }) // alguém da equipe respondeu pelo celular
      return
    } else {
      return
    }
  } else {
    chatJidByPhone.set(phone, jid)
    if (cfg.readReceipts) sock.readMessages([msg.key]).catch(() => {})
  }

  const payload = { event: 'message', ...base, type: 'text', text: extractText(content), caption: '', media: null }
  const media = describeMedia(type, content, msg.key.id)
  if (media) {
    payload.type = media.kind
    payload.caption = media.caption
    if (media.size && media.size > cfg.maxMediaBytes) {
      payload.type = 'too_large'
      payload.media = { mimetype: media.mimetype, filename: media.filename, size: media.size }
    } else {
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: baileysLog, reuploadRequest: sock.updateMediaMessage })
      payload.media = { mimetype: media.mimetype, filename: media.filename, size: buffer.length, base64: buffer.toString('base64') }
    }
  } else if (type === 'audioMessage') {
    payload.type = 'audio'
  } else if (!payload.text) {
    payload.type = 'unsupported'
    payload.text = type
  }
  await forwardToBot(payload)
}

// ---------------------------------------------------------------------------
// Entrega ao bot
// ---------------------------------------------------------------------------

async function forwardToBot (payload) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(cfg.botUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-token': cfg.token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000)
      })
      if (res.ok) return true
      if (res.status >= 400 && res.status < 500) {
        log.error({ status: res.status, id: payload.id }, 'o bot recusou a mensagem')
        return false
      }
    } catch (err) {
      log.warn({ err: err.message, attempt }, 'bot indisponível; tentando de novo')
    }
    await sleep(1_000 * 2 ** attempt)
  }
  await fs.appendFile(deadLetterFile, JSON.stringify({ ...payload, failed_at: new Date().toISOString() }) + '\n')
  log.error({ id: payload.id, file: deadLetterFile }, 'mensagem guardada para reenvio manual (bot fora do ar)')
  return false
}

function notifyBot (payload) {
  forwardToBot(payload).catch((err) => log.error({ err: err.message, id: payload.id }, 'falha ao repassar ao bot'))
}

let replaying = false

/** Reenvia ao bot as mensagens que ficaram pendentes enquanto ele estava fora do ar (o bot ignora repetidas). */
async function replayDeadLetters () {
  if (replaying) return
  replaying = true
  const batch = `${deadLetterFile}.reenvio`
  try {
    const leftover = await fs.access(batch).then(() => true, () => false) // lote interrompido: termina ele primeiro
    if (!leftover) {
      try {
        await fs.rename(deadLetterFile, batch) // falhas novas vão para um arquivo novo
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
    }
    let raw
    try {
      raw = await fs.readFile(batch, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
    let delivered = 0
    const lines = raw.split('\n').filter(Boolean)
    for (const line of lines) {
      let payload
      try {
        payload = JSON.parse(line)
      } catch {
        continue
      }
      delete payload.failed_at
      if (await forwardToBot(payload)) delivered++ // se falhar de novo, volta para o arquivo de pendentes
    }
    await fs.rm(batch, { force: true })
    log.info({ total: lines.length, delivered }, 'mensagens pendentes reenviadas ao bot')
  } finally {
    replaying = false
  }
}

// ---------------------------------------------------------------------------
// Envio (com fila por conversa, limite de taxa e pausa "digitando")
// ---------------------------------------------------------------------------

const jidCache = new Map() // número digitado -> JID real (resolve o "nono dígito" de celulares antigos)

async function resolveTarget (to) {
  const known = knownJid(to, chatJidByPhone)
  if (known) return known
  const jid = toJid(to)
  if (!jid.endsWith('@s.whatsapp.net')) return jid
  if (jidCache.has(jid)) return jidCache.get(jid)
  let res
  try {
    [res] = await state.sock.onWhatsApp(jid.split('@')[0])
  } catch {
    return jid // consulta indisponível: tenta o número como está
  }
  if (res && res.exists === false) throw Object.assign(new Error('número sem WhatsApp'), { status: 422 })
  const real = res?.jid || jid
  jidCache.set(jid, real)
  return real
}

async function deliver (to, content, typingLength) {
  if (!state.connected || !state.sock) throw Object.assign(new Error('WhatsApp desconectado'), { status: 503 })
  let jid
  try {
    jid = await resolveTarget(to)
  } catch (err) {
    throw Object.assign(err, { status: err.status || 400 })
  }
  return sendQueue.run(jid, async () => {
    await limiter.take()
    const sock = state.sock
    try {
      await sock.sendPresenceUpdate('composing', jid)
      await sleep(typingDelayMs(typingLength, { perChar: cfg.typingPerChar, max: cfg.typingMax }))
      await sock.sendPresenceUpdate('paused', jid)
    } catch { /* presença é opcional */ }
    const messageId = generateMessageIDV2(sock.user?.id)
    sentIds.add(messageId)
    const sent = await sock.sendMessage(jid, content, { messageId })
    await sleep(jitter(cfg.minDelay, cfg.maxDelay))
    return sent?.key?.id || messageId
  })
}

const sendText = (to, text) => deliver(to, { text }, text.length)

// ---------------------------------------------------------------------------
// API HTTP interna
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://gateway')
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, connected: state.connected })
    }
    if (!tokenMatches(req, cfg.token)) return sendJson(res, 401, { error: 'token inválido' })

    if (req.method === 'GET' && url.pathname === '/status') {
      return sendJson(res, 200, {
        connected: state.connected,
        me: state.me,
        logged_out: state.loggedOut,
        qr_available: Boolean(state.qr),
        pairing_code: state.pairingCode,
        last_disconnect: state.lastDisconnect,
        started_at: state.startedAt,
        pending_chats: sendQueue.size
      })
    }
    if (req.method === 'GET' && url.pathname === '/qr') {
      if (!state.qr) return sendJson(res, 404, { error: state.connected ? 'já conectado' : 'QR ainda não gerado' })
      const png = await QRCode.toBuffer(state.qr, { width: 360, margin: 2 })
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      return res.end(png)
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJsonBody(req, cfg.maxMediaBytes * 1.5)
      if (!body.to) return sendJson(res, 400, { error: 'informe "to"' })
      let id
      if (body.document) {
        const buffer = Buffer.from(body.document.base64 || '', 'base64')
        if (!buffer.length) return sendJson(res, 400, { error: 'documento vazio' })
        id = await deliver(body.to, {
          document: buffer,
          mimetype: body.document.mimetype || 'application/pdf',
          fileName: body.document.filename || 'documento.pdf',
          caption: body.caption || undefined
        }, (body.caption || '').length)
      } else if (body.text) {
        id = await sendText(body.to, String(body.text))
      } else {
        return sendJson(res, 400, { error: 'informe "text" ou "document"' })
      }
      return sendJson(res, 200, { id })
    }
    if (req.method === 'POST' && url.pathname === '/check') {
      const body = await readJsonBody(req, 64 * 1024)
      if (!state.connected) return sendJson(res, 503, { error: 'WhatsApp desconectado' })
      const phones = (body.phones || []).map(digits).filter(Boolean).slice(0, 20)
      const result = phones.length ? await state.sock.onWhatsApp(...phones) : []
      return sendJson(res, 200, { result })
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      if (state.sock) await state.sock.logout().catch(() => {})
      return sendJson(res, 200, { ok: true })
    }
    return sendJson(res, 404, { error: 'rota não encontrada' })
  } catch (err) {
    log.error({ err: err.message, path: url.pathname }, 'erro na API do gateway')
    return sendJson(res, err.status || 500, { error: err.message })
  }
})

server.listen(cfg.port, cfg.host, () => log.info({ port: cfg.port }, 'API do gateway no ar'))
const replay = () => replayDeadLetters().catch((err) => log.error({ err: err.message }, 'falha ao reenviar pendentes'))
setTimeout(replay, 15_000) // dá tempo de o bot subir junto
setInterval(replay, 5 * 60_000).unref()
connect().catch((err) => {
  log.error({ err: err.message }, 'falha ao iniciar a conexão com o WhatsApp')
  process.exit(1)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log.info('encerrando o gateway')
    server.close()
    try { state.sock?.end(undefined) } catch { /* já fechado */ }
    setTimeout(() => process.exit(0), 500)
  })
}
