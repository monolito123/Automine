// npm run restaurar — volta o robô inteiro (banco e documentos) a um instante dos últimos 30 dias.
//
//   npm run restaurar -- "2026-12-01 10:00"        horário de Brasília
//   npm run restaurar -- --desfazer MARCADOR       desfaz uma restauração (o marcador aparece no fim de cada uma)
//
// Use só em emergência (um comando apagou o que não devia, dados corrompidos): tudo o que aconteceu depois do instante
// escolhido some, inclusive mensagens já respondidas. Pede confirmação; --sim pula a pergunta.
import readline from 'node:readline/promises'

import { httpUrl } from './bridge.js'
import { configProblems, loadConfig } from './config.js'
import { fmtBrasilia, parseRestoreTime, wakeAfterRestore } from './lib.js'

const args = process.argv.slice(2)
const yes = args.includes('--sim')
const undoIndex = args.indexOf('--desfazer')
const positional = args.filter((a, i) => !a.startsWith('--') && (undoIndex < 0 || i !== undoIndex + 1))

const cfg = loadConfig([])
const problems = configProblems(cfg)
if (problems.length) {
  for (const p of problems) console.error(`✗ ${p}`)
  process.exit(1)
}

let body
let what
if (undoIndex >= 0) {
  const bookmark = (args[undoIndex + 1] || '').trim()
  if (!bookmark) {
    console.error('✗ falta o marcador: npm run restaurar -- --desfazer MARCADOR')
    process.exit(1)
  }
  body = { marcador: bookmark }
  what = `o estado de antes da última restauração (marcador ${bookmark})`
} else {
  const at = parseRestoreTime(positional.join(' '))
  if (at === null) {
    console.error('Uso: npm run restaurar -- "AAAA-MM-DD HH:MM"   (horário de Brasília, nos últimos 30 dias)')
    console.error('     npm run restaurar -- --desfazer MARCADOR')
    process.exit(1)
  }
  body = { quando: at }
  what = `${fmtBrasilia(at)} (horário de Brasília)`
}

console.log(`Isto volta o robô inteiro (clientes, conversas, documentos, contratos e faturas) para ${what}.`)
console.log('Tudo o que aconteceu depois some, inclusive mensagens já respondidas. O robô reinicia e o gateway reconecta sozinho.')
if (!yes) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question('Para confirmar, digite RESTAURAR: ')).trim()
  rl.close()
  if (answer !== 'RESTAURAR') {
    console.log('Nada foi feito.')
    process.exit(1)
  }
}

let res
try {
  res = await fetch(httpUrl(cfg.botUrl, '/gateway/restaurar'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  })
} catch (err) {
  console.error(`✗ não consegui falar com o robô em ${cfg.botUrl}: ${err.message}`)
  process.exit(1)
}
if (!res.ok) {
  const why = (await res.text()).trim()
  // erro inesperado do Worker vem como página HTML da Cloudflare: o detalhe fica no log (npx wrangler tail)
  const detail = /^<(!doctype|html)/i.test(why) ? 'erro interno do robô; veja o log com npx wrangler tail' : why.slice(0, 300)
  console.error(`✗ o robô recusou (${res.status}): ${detail}`)
  process.exit(1)
}
const done = await res.json()
console.log('✓ Restauração agendada. Acordando o robô para aplicá-la…')
const status = await wakeAfterRestore(async () => {
  const health = await fetch(httpUrl(cfg.botUrl, '/health'), {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(15_000)
  })
  return health.json()
})
if (status) {
  console.log(`✓ Robô de volta, já restaurado: ${status.situacao}`)
  console.log(`  WhatsApp: ${status.gateway}${status.banco_mb !== undefined ? ` · banco com ${status.banco_mb} MB` : ''}`)
} else {
  console.log('⚠ O robô ainda não respondeu. A restauração vale quando ele acordar: em até 5 minutos ou quando o gateway reconectar.')
  console.log('  Antes de restaurar de novo, confira com: npm run status')
}
console.log('  Para desfazer, guarde este comando:')
console.log(`  npm run restaurar -- --desfazer ${done.desfazer}`)
