// O que o gateway guarda no disco (pasta STATE_DIR): eventos esperando a confirmação do robô e o registro das
// mensagens já enviadas. Sobrevive a reinício do gateway, do celular ou do PC.
import fs from 'node:fs/promises'
import path from 'node:path'

const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)

async function writeAtomic (file, data) {
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, data)
  await fs.rename(tmp, file)
}

/**
 * Eventos (mensagens recebidas) esperando o `done` do robô. Cada um fica em `pendentes/<id>.json` (+ `.bin` com o
 * arquivo) até o robô confirmar; depois de uma reconexão, tudo que está aqui é reenviado (o robô ignora repetidos).
 */
export class EventStore {
  constructor (dir) {
    this.dir = path.join(dir, 'pendentes')
    this.deadDir = path.join(dir, 'nao-entregues')
    this.items = new Map()
    this.seq = 0
  }

  async load () {
    await fs.mkdir(this.dir, { recursive: true })
    const loaded = []
    for (const name of await fs.readdir(this.dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const rec = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8'))
        if (rec?.payload?.id) loaded.push(rec)
      } catch {
        // arquivo incompleto (queda de energia no meio da gravação): ignora
      }
    }
    loaded.sort((a, b) => a.created - b.created || a.seq - b.seq)
    for (const rec of loaded) {
      this.items.set(String(rec.payload.id), { ...rec, sends: 0, lastSent: 0 })
      this.seq = Math.max(this.seq, (rec.seq || 0) + 1)
    }
    return loaded.length
  }

  get size () {
    return this.items.size
  }

  get (id) {
    return this.items.get(String(id)) || null
  }

  /** Pendentes, na ordem em que chegaram. */
  pending () {
    return [...this.items.values()]
  }

  async add (payload, media = null) {
    const id = String(payload.id)
    const base = path.join(this.dir, safeName(id))
    if (media) await writeAtomic(`${base}.bin`, media)
    const rec = { payload, media: Boolean(media), created: Date.now(), seq: this.seq++ }
    await writeAtomic(`${base}.json`, JSON.stringify(rec))
    const item = { ...rec, sends: 0, lastSent: 0 }
    this.items.set(id, item)
    return item
  }

  async media (id) {
    return fs.readFile(path.join(this.dir, `${safeName(id)}.bin`))
  }

  async done (id) {
    const key = String(id)
    if (!this.items.delete(key)) return false
    const base = path.join(this.dir, safeName(key))
    await fs.rm(`${base}.json`, { force: true })
    await fs.rm(`${base}.bin`, { force: true })
    return true
  }

  /**
   * Desiste do evento (o robô nunca confirmou): guarda em `nao-entregues/` para conferência, com a data de hoje no
   * arquivo, que conta o prazo de `pruneDead`.
   */
  async giveUp (id, now = Date.now()) {
    const key = String(id)
    if (!this.items.delete(key)) return
    await fs.mkdir(this.deadDir, { recursive: true })
    const stamp = new Date(now)
    for (const ext of ['.json', '.bin']) {
      const name = `${safeName(key)}${ext}`
      const dest = path.join(this.deadDir, name)
      try {
        await fs.rename(path.join(this.dir, name), dest)
        await fs.utimes(dest, stamp, stamp)
      } catch {
        // mensagem sem arquivo (.bin) ou já movida
      }
    }
  }

  /**
   * Apaga de `nao-entregues/` o que está lá há mais de `maxAgeMs`. São cópias de mensagens de clientes (às vezes com
   * documentos), e o contrato (Anexo IV) promete eliminar cópias operacionais em até 30 dias. Devolve quantas
   * mensagens saíram.
   */
  async pruneDead (maxAgeMs, now = Date.now()) {
    let names
    try {
      names = await fs.readdir(this.deadDir)
    } catch (err) {
      if (err.code === 'ENOENT') return 0
      throw err
    }
    let removed = 0
    for (const name of names) {
      const file = path.join(this.deadDir, name)
      const info = await fs.stat(file).catch(() => null)
      if (!info?.isFile() || now - info.mtimeMs <= maxAgeMs) continue
      await fs.rm(file, { force: true })
      if (name.endsWith('.json')) removed++
    }
    return removed
  }
}

/**
 * Mensagens da fila do robô já enviadas: id na fila → id da mensagem no WhatsApp. Se o robô mandar o mesmo id de
 * novo (a confirmação se perdeu numa queda de conexão), o gateway só confirma de novo, sem enviar duas vezes.
 */
export class SentLog {
  constructor (dir, max = 5000) {
    this.file = path.join(dir, 'enviadas.log')
    this.max = max
    this.map = new Map()
  }

  async load () {
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    let raw = ''
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    for (const line of raw.split('\n')) {
      const [id, wa] = line.split('\t')
      if (id && wa) this.map.set(Number(id), wa)
    }
    await this.compact()
    return this.map.size
  }

  get (id) {
    return this.map.get(Number(id)) || null
  }

  waIds () {
    return [...this.map.values()]
  }

  async add (id, wa) {
    this.map.set(Number(id), String(wa))
    await fs.appendFile(this.file, `${Number(id)}\t${String(wa).replace(/\s/g, '')}\n`)
    if (this.map.size > this.max * 1.2) await this.compact()
  }

  async compact () {
    const entries = [...this.map.entries()].slice(-this.max)
    this.map = new Map(entries)
    await writeAtomic(this.file, entries.map(([id, wa]) => `${id}\t${wa}\n`).join(''))
  }
}
