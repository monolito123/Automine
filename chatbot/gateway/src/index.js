// Gateway WhatsApp da Automine.
//
// Conecta um número de WhatsApp como "aparelho vinculado" (WhatsApp Web multi-dispositivo, biblioteca Baileys) —
// sem a API oficial da Meta e sem custo por mensagem — e liga esse número ao robô no Cloudflare Worker por um
// WebSocket de saída (bridge.js). Roda num celular Android com Termux ou em qualquer PC ligado: não precisa de
// servidor, de IP fixo nem de porta aberta.
//
// ATENÇÃO: conexões não oficiais violam os Termos de Serviço do WhatsApp e o número pode ser banido. Use um número
// dedicado e mantenha o volume baixo (veja docs/WHATSAPP-SEM-API.md).
import fs from 'node:fs/promises'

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

import { Bridge, httpUrl } from './bridge.js'
import { configProblems, loadConfig } from './config.js'
import {
  BoundedSet,
  KeyedQueue,
  RateLimiter,
  describeMedia,
  digits,
  extractText,
  jidNumber,
  jitter,
  knownJid,
  sleep,
  toJid,
  typingDelayMs
} from './lib.js'
import { EventStore, SentLog } from './store.js'
import { localText } from './text.js'

const cfg = loadConfig()
const log = pino({ level: cfg.logLevel, base: { svc: 'gateway' } })
const baileysLog = pino({ level: cfg.baileysLogLevel, base: { svc: 'baileys' } })

const problems = configProblems(cfg)
if (problems.length) {
  for (const p of problems) log.error(p)
  log.error('Copie .env.example para .env e preencha (veja docs/IMPLANTACAO.md).')
  process.exit(1)
}

/** Saída quando outro gateway assumiu a conexão: o script de reinício (scripts/rodar.sh) não religa este. */
const EXIT_REPLACED = 3
/** Quanto um envio espera o WhatsApp reconectar antes de devolver ao robô (que tenta de novo mais tarde). */
const WAIT_WHATSAPP_MS = 60_000
/** Cópias de mensagens que o robô nunca confirmou (estado/nao-entregues): saem em 30 dias, como promete o Anexo IV. */
const DEAD_KEEP_MS = 30 * 24 * 3600_000

const state = {
  sock: null,
  connected: false,
  me: null, // telefone (só dígitos) do número conectado
  pairingRequested: false,
  reconnectAttempt: 0,
  waiters: new Set()
}

const sentIds = new BoundedSet(10_000) // mensagens enviadas por este gateway (para ignorar o eco)
const chatJidByPhone = new Map() // responde no mesmo JID (telefone ou LID) em que o cliente escreveu
const sendQueue = new KeyedQueue()
const inboundQueue = new KeyedQueue()
const limiter = new RateLimiter(cfg.ratePerMinute)
const events = new EventStore(cfg.stateDir)
const sentLog = new SentLog(cfg.stateDir)
const inflight = new Set() // ids da fila do robô sendo enviados agora

const bridge = new Bridge({ url: cfg.botUrl, token: cfg.token, device: cfg.device, store: events, log })

// ---------------------------------------------------------------------------
// Conexão com o WhatsApp
// ---------------------------------------------------------------------------

function setWhatsApp (connected) {
  state.connected = connected
  if (!connected) return
  for (const resolve of state.waiters) resolve()
  state.waiters.clear()
}

/** Espera o WhatsApp conectar (até `ms`). */
function waitForWhatsApp (ms) {
  if (state.connected && state.sock) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.waiters.delete(done)
      reject(Object.assign(new Error('WhatsApp desconectado'), { retryable: true }))
    }, ms)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    state.waiters.add(done)
  })
}

async function connectWhatsApp () {
  await fs.mkdir(cfg.authDir, { recursive: true })
  const { state: auth, saveCreds } = await useMultiFileAuthState(cfg.authDir)
  let version
  try {
    ({ version } = await fetchLatestBaileysVersion())
  } catch (err) {
    log.warn({ err: err.message }, 'não consegui consultar a versão do WhatsApp Web; usando a padrão')
  }
  if (cfg.pairing && auth.creds.registered) {
    log.info('este gateway já está pareado; para trocar de número, apague a pasta da sessão e rode de novo')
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
    if (qr) await showPairing(sock, qr)
    if (connection === 'connecting') bridge.status({ status: 'connecting' })
    if (connection === 'open') {
      state.reconnectAttempt = 0
      state.me = jidNumber(jidNormalizedUser(sock.user?.id || ''))
      setWhatsApp(true)
      log.info({ me: state.me }, 'conectado ao WhatsApp')
      bridge.status({ status: 'open', me: state.me })
    }
    if (connection === 'close') {
      setWhatsApp(false)
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        log.error('sessão encerrada no celular (logout). Apagando a sessão local: rode "npm run parear" para conectar de novo.')
        bridge.status({ status: 'logged_out' })
        await fs.rm(cfg.authDir, { recursive: true, force: true })
        state.pairingRequested = false
      } else {
        bridge.status({ status: 'close' })
      }
      const wait = Math.min(60_000, 2_000 * 2 ** state.reconnectAttempt++)
      log.warn({ code, wait }, 'conexão com o WhatsApp fechada; reconectando')
      setTimeout(() => connectWhatsApp().catch((err) => log.error({ err: err.message }, 'falha ao reconectar ao WhatsApp')), wait)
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
        await deliver(call.from, { text: 'Este número é atendido por mensagens. Escreva aqui que respondemos em instantes.' }, 60)
      } catch (err) {
        log.warn({ err: err.message }, 'não consegui recusar a ligação')
      }
    }
  })
}

/** QR code no terminal (PC) ou código de 8 dígitos (celular: o mesmo aparelho não consegue ler o próprio QR). */
async function showPairing (sock, qr) {
  if (cfg.pairingPhone) {
    if (state.pairingRequested || sock.authState.creds.registered) return
    state.pairingRequested = true
    try {
      const code = await sock.requestPairingCode(cfg.pairingPhone)
      const pretty = code.match(/.{1,4}/g).join('-')
      log.info(`CÓDIGO DE PAREAMENTO: ${pretty}`)
      log.info('No WhatsApp do número do robô: Aparelhos conectados > Conectar um aparelho > Conectar com número de telefone')
    } catch (err) {
      state.pairingRequested = false
      log.error({ err: err.message }, 'falha ao pedir o código de pareamento; tente de novo ou use o QR code (sem PAIRING_PHONE)')
    }
    return
  }
  try {
    const ascii = await QRCode.toString(qr, { type: 'terminal', small: true })
    log.info('Escaneie o QR code abaixo em WhatsApp > Aparelhos conectados > Conectar um aparelho')
    process.stdout.write(ascii + '\n')
  } catch (err) {
    log.warn({ err: err.message }, 'não consegui desenhar o QR code')
  }
}

/** Telefone (só dígitos) de quem escreveu, resolvendo o identificador LID quando preciso. */
async function resolvePhone (sock, key) {
  for (const jid of [key.remoteJid, key.remoteJidAlt]) {
    if (jid && isPnUser(jid)) return jidNumber(jidNormalizedUser(jid))
  }
  if (key.remoteJid && isLidUser(key.remoteJid)) {
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(key.remoteJid)
      if (pn) return jidNumber(jidNormalizedUser(pn))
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
    push_name: msg.pushName || null,
    timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)),
    self: false
  }

  if (msg.key.fromMe) {
    if (sentIds.has(msg.key.id)) return // eco de uma mensagem enviada pelo próprio robô
    if (selfChat && cfg.selfChatAdmin) {
      base.self = true // comando digitado em "Conversar comigo" no celular do robô
    } else if (!selfChat) {
      // alguém da equipe respondeu pelo celular: o robô fica quieto nessa conversa por um tempo
      await bridge.event({ event: 'human_reply', ...base, type: 'text', text: extractText(content) })
      return
    } else {
      return
    }
  } else {
    chatJidByPhone.set(phone, jid)
    if (cfg.readReceipts) sock.readMessages([msg.key]).catch(() => {})
  }

  const payload = { event: 'message', ...base, type: 'text', text: extractText(content), caption: '', media: null }
  let buffer = null
  const media = describeMedia(type, content, msg.key.id)
  if (media) {
    payload.type = media.kind
    payload.caption = media.caption
    if (media.size && media.size > cfg.maxMediaBytes) {
      payload.type = 'too_large'
      payload.media = { mimetype: media.mimetype, filename: media.filename, size: media.size }
    } else {
      buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: baileysLog, reuploadRequest: sock.updateMediaMessage })
      if (buffer.length > cfg.maxMediaBytes) {
        payload.type = 'too_large'
        buffer = null
      }
      payload.media = { mimetype: media.mimetype, filename: media.filename, size: buffer ? buffer.length : media.size }
      if (buffer && cfg.localText) {
        const pre = await localText(buffer, media.mimetype, media.filename, { lang: cfg.ocrLang }).catch((err) => {
          log.warn({ err: err.message }, 'leitura local do arquivo falhou; o robô lê sozinho')
          return null
        })
        if (pre) payload.pretext = pre
      }
    }
  } else if (type === 'audioMessage') {
    payload.type = 'audio'
  } else if (!payload.text) {
    payload.type = 'unsupported'
    payload.text = type
  }
  await bridge.event(payload, buffer)
}

// ---------------------------------------------------------------------------
// Envio (fila por conversa, limite por minuto e pausa "digitando")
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
  if (res && res.exists === false) throw Object.assign(new Error('número sem WhatsApp'), { retryable: false })
  const real = res?.jid || jid
  jidCache.set(jid, real)
  return real
}

async function deliver (to, content, typingLength) {
  await waitForWhatsApp(WAIT_WHATSAPP_MS)
  let jid
  try {
    jid = await resolveTarget(to)
  } catch (err) {
    throw Object.assign(err, { retryable: err.retryable ?? false })
  }
  return sendQueue.run(jid, async () => {
    await limiter.take()
    await waitForWhatsApp(WAIT_WHATSAPP_MS)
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

async function downloadDocument (filePath) {
  const res = await fetch(httpUrl(cfg.botUrl, filePath), {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(60_000)
  })
  if (res.status === 404) throw Object.assign(new Error('arquivo não encontrado no robô'), { retryable: false })
  if (!res.ok) throw Object.assign(new Error(`o robô não entregou o arquivo (HTTP ${res.status})`), { retryable: true })
  return Buffer.from(await res.arrayBuffer())
}

/** Mensagem da fila do robô: envia pelo WhatsApp e confirma (ou devolve o erro). Nunca envia o mesmo id duas vezes. */
async function handleSend (frame) {
  const id = Number(frame.id)
  const already = sentLog.get(id)
  if (already) return bridge.ack(id, already)
  if (inflight.has(id)) return
  inflight.add(id)
  try {
    let waId
    if (frame.kind === 'document') {
      const file = await downloadDocument(frame.file || `/gateway/file/${id}`)
      waId = await deliver(frame.to, {
        document: file,
        mimetype: frame.mime || 'application/pdf',
        fileName: frame.filename || 'documento.pdf',
        caption: frame.text || undefined
      }, (frame.text || '').length)
    } else {
      const text = String(frame.text || '')
      if (!text.trim()) throw Object.assign(new Error('mensagem vazia'), { retryable: false })
      waId = await deliver(frame.to, { text }, text.length)
    }
    await sentLog.add(id, waId)
    bridge.ack(id, waId)
  } catch (err) {
    log.warn({ id, err: err.message }, 'não deu para enviar a mensagem')
    bridge.nack(id, err.message, err.retryable !== false)
  } finally {
    inflight.delete(id)
  }
}

/** Ao conectar, mostra no log a situação do robô e os avisos de configuração. */
async function showRobotStatus () {
  const res = await fetch(httpUrl(cfg.botUrl, '/health'), {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(20_000)
  })
  if (!res.ok) return
  const body = await res.json()
  for (const aviso of body.avisos || []) log.warn(`robô: ${aviso}`)
  if (body.fila_envio) log.info({ fila: body.fila_envio }, 'mensagens na fila do robô')
}

// ---------------------------------------------------------------------------
// Partida e encerramento
// ---------------------------------------------------------------------------

function shutdown (code = 0) {
  log.info('encerrando o gateway')
  bridge.stop()
  try { state.sock?.end(undefined) } catch { /* já fechado */ }
  setTimeout(() => process.exit(code), 500)
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(0))

async function pruneUndelivered () {
  try {
    const removed = await events.pruneDead(DEAD_KEEP_MS)
    if (removed) log.info({ apagadas: removed }, 'mensagens não entregues com mais de 30 dias apagadas de estado/nao-entregues')
  } catch (err) {
    log.warn({ err: err.message }, 'não consegui limpar estado/nao-entregues')
  }
}

const pending = await events.load()
await sentLog.load()
for (const wa of sentLog.waIds()) sentIds.add(wa)
if (pending) log.info({ pendentes: pending }, 'mensagens recebidas esperando o robô; vão na próxima conexão')
await pruneUndelivered()
setInterval(pruneUndelivered, 6 * 3600_000).unref()

bridge.on('send', (frame) => {
  handleSend(frame).catch((err) => log.error({ err: err.message }, 'erro no envio'))
})
bridge.on('open', () => {
  showRobotStatus().catch(() => {})
})
bridge.on('replaced', () => shutdown(EXIT_REPLACED))
bridge.start()

connectWhatsApp().catch((err) => {
  log.error({ err: err.message }, 'falha ao iniciar a conexão com o WhatsApp')
  process.exit(1)
})
