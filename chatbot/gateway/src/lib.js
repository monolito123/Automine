// Funções auxiliares do gateway, sem dependência da conexão com o WhatsApp (testáveis isoladamente).

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const digits = (value) => String(value ?? '').replace(/\D/g, '')

/** Converte telefone (só dígitos, com DDI) ou JID completo para o JID usado no envio. */
export function toJid (to) {
  const raw = String(to ?? '').trim()
  if (raw.includes('@')) return raw
  if (raw.startsWith('lid')) {
    const id = digits(raw)
    if (!id) throw new Error(`destinatário inválido: "${raw}"`)
    return `${id}@lid` // contato que só se identificou pelo LID (sem telefone visível)
  }
  const d = digits(raw)
  if (d.length < 10) throw new Error(`destinatário inválido: "${raw}"`)
  return `${d}@s.whatsapp.net`
}

/** JID já usado pelo contato (telefone ou LID) ou, se desconhecido, null. */
export function knownJid (to, known) {
  const raw = String(to ?? '').trim()
  return known.get(raw) || known.get(digits(raw)) || null
}

/** "5511999999999:12@s.whatsapp.net" → "5511999999999". */
export function jidNumber (jid) {
  return digits(String(jid ?? '').split(/[:@]/)[0])
}

/** Conjunto com tamanho máximo (descarta os itens mais antigos). */
export class BoundedSet {
  constructor (max = 5000) {
    this.max = max
    this.items = new Map()
  }

  add (key) {
    this.items.delete(key)
    this.items.set(key, true)
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value)
  }

  has (key) {
    return this.items.has(key)
  }
}

/** Limite global de envios por minuto (janela deslizante). */
export class RateLimiter {
  constructor (perMinute, now = () => Date.now(), wait = sleep) {
    this.perMinute = Math.max(1, perMinute)
    this.now = now
    this.wait = wait
    this.stamps = []
  }

  async take () {
    for (;;) {
      const t = this.now()
      this.stamps = this.stamps.filter((s) => t - s < 60_000)
      if (this.stamps.length < this.perMinute) {
        this.stamps.push(t)
        return
      }
      await this.wait(60_000 - (t - this.stamps[0]) + 50)
    }
  }
}

/** Executa tarefas em ordem por chave (uma fila por conversa). */
export class KeyedQueue {
  constructor () {
    this.tails = new Map()
  }

  run (key, task) {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const result = prev.then(() => task(), () => task())
    const tail = result.then(() => undefined, () => undefined)
    this.tails.set(key, tail)
    tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return result
  }

  get size () {
    return this.tails.size
  }
}

export const jitter = (min, max, rnd = Math.random) => Math.round(min + (max - min) * rnd())

/** Espera progressiva para reconectar: 1 s, 2 s, 4 s… até 1 min, com variação de ±20%. */
export function backoffMs (attempt, rnd = Math.random) {
  const base = Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(attempt, 0), 6))
  return Math.round(base * (0.8 + 0.4 * rnd()))
}

/** Tempo de "digitando..." proporcional ao tamanho do texto, com teto. */
export function typingDelayMs (textLength, { perChar = 20, max = 4000, min = 600 } = {}) {
  return Math.min(max, Math.max(min, Math.round(textLength * perChar)))
}

/** Texto de mensagens comuns e de respostas a botões/listas antigos. */
export function extractText (content) {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.title ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  )
}

const EXTENSIONS = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'text/xml': 'xml',
  'application/xml': 'xml',
  'application/zip': 'zip',
  'text/csv': 'csv',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx'
}

/** Descreve a mídia (imagem ou documento) de uma mensagem, se houver. */
export function describeMedia (type, content, messageId) {
  const node = content?.[type]
  if (!node) return null
  if (type === 'imageMessage') {
    const mimetype = node.mimetype || 'image/jpeg'
    return {
      kind: 'image',
      mimetype,
      filename: `foto-${messageId}.${EXTENSIONS[mimetype.split(';')[0]] || 'jpg'}`,
      size: Number(node.fileLength || 0),
      caption: node.caption || ''
    }
  }
  if (type === 'documentMessage') {
    const mimetype = node.mimetype || 'application/octet-stream'
    const ext = EXTENSIONS[mimetype.split(';')[0]]
    return {
      kind: 'document',
      mimetype,
      filename: node.fileName || node.title || `documento-${messageId}${ext ? '.' + ext : ''}`,
      size: Number(node.fileLength || 0),
      caption: node.caption || ''
    }
  }
  return null
}
