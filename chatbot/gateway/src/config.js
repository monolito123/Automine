// Configuração do gateway: variáveis de ambiente ou o arquivo .env na pasta do gateway (copie de .env.example).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { digits } from './lib.js'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const envFile = process.env.GATEWAY_ENV_FILE || path.join(ROOT, '.env')
if (fs.existsSync(envFile)) process.loadEnvFile(envFile)

const num = (name, def) => {
  const n = Number(process.env[name])
  return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(n) ? n : def
}
const flag = (name, def) => {
  const raw = (process.env[name] || '').trim().toLowerCase()
  if (!raw) return def
  return !['0', 'false', 'nao', 'não', 'off', 'no'].includes(raw)
}

export function loadConfig (argv = process.argv.slice(2)) {
  const pairIndex = argv.indexOf('--parear')
  const pairArg = pairIndex >= 0 ? digits(argv[pairIndex + 1] || '') : ''
  return {
    // endereço do robô na Cloudflare, ex.: https://automine-bot.<sua-conta>.workers.dev
    botUrl: (process.env.BOT_URL || '').trim().replace(/\/+$/, ''),
    token: (process.env.GATEWAY_TOKEN || '').trim(),
    device: (process.env.DEVICE_NAME || os.hostname() || 'gateway').slice(0, 60),
    authDir: path.resolve(ROOT, process.env.AUTH_DIR || 'session'),
    stateDir: path.resolve(ROOT, process.env.STATE_DIR || 'estado'),
    pairing: pairIndex >= 0,
    pairingPhone: pairArg || digits(process.env.PAIRING_PHONE || ''),
    maxMediaBytes: Math.min(num('MAX_DOC_MB', 25), 30) * 1024 * 1024, // o robô recebe arquivos de até 30 MB
    minDelay: num('SEND_MIN_DELAY_MS', 1200),
    maxDelay: num('SEND_MAX_DELAY_MS', 3500),
    typingPerChar: num('TYPING_MS_PER_CHAR', 20),
    typingMax: num('TYPING_MAX_MS', 4000),
    ratePerMinute: num('SEND_RATE_PER_MINUTE', 20),
    readReceipts: flag('READ_RECEIPTS', true),
    rejectCalls: flag('REJECT_CALLS', true),
    selfChatAdmin: flag('ADMIN_SELF_CHAT', true),
    localText: flag('LOCAL_TEXT', true), // pdftotext e Tesseract no aparelho, quando instalados
    ocrLang: process.env.OCR_LANG || 'por',
    logLevel: process.env.LOG_LEVEL || 'info',
    baileysLogLevel: process.env.BAILEYS_LOG_LEVEL || 'warn'
  }
}

/** Problemas que impedem o gateway de funcionar (mensagens para a pessoa que está configurando). */
export function configProblems (cfg) {
  const out = []
  if (!cfg.botUrl) out.push('BOT_URL vazio: use o endereço do Worker, ex.: https://automine-bot.<sua-conta>.workers.dev')
  else if (!/^https?:\/\//.test(cfg.botUrl)) out.push('BOT_URL precisa começar com https://')
  else if (cfg.botUrl.startsWith('http://') && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(cfg.botUrl)) {
    out.push('BOT_URL precisa ser https:// (http só para testes locais)')
  }
  if (!cfg.token) out.push('GATEWAY_TOKEN vazio: use o mesmo valor gravado no Worker (npx wrangler secret put GATEWAY_TOKEN)')
  return out
}
