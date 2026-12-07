// npm run status — mostra a situação do robô (Worker) e do gateway deste aparelho.
import fs from 'node:fs/promises'
import path from 'node:path'

import { httpUrl } from './bridge.js'
import { configProblems, loadConfig } from './config.js'

const cfg = loadConfig()
const problems = configProblems(cfg)
if (problems.length) {
  for (const p of problems) console.error(`✗ ${p}`)
  process.exit(1)
}

async function count (dir) {
  try {
    return (await fs.readdir(dir)).filter((n) => n.endsWith('.json')).length
  } catch {
    return 0
  }
}

let body
try {
  const res = await fetch(httpUrl(cfg.botUrl, '/health'), {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(20_000)
  })
  body = await res.json()
} catch (err) {
  console.error(`✗ não consegui falar com o robô em ${cfg.botUrl}: ${err.message}`)
  process.exit(1)
}

if (body.situacao === undefined) {
  console.error('✗ o robô respondeu, mas recusou o token: confira GATEWAY_TOKEN (o mesmo valor do Worker)')
  process.exit(1)
}
console.log(`${body.ok ? '✓' : '✗'} Robô: ${body.situacao}`)
console.log(`  WhatsApp: ${body.gateway}${body.numero ? ` · número ${body.numero}` : ''}${body.aparelho ? ` · aparelho ${body.aparelho}` : ''}`)
console.log(`  Fila de envio no robô: ${body.fila_envio}`)
console.log(`  Monitor externo: ${body.monitor}`)
if (body.banco_mb !== undefined) console.log(`  Banco do robô: ${body.banco_mb} MB`)
for (const aviso of body.avisos || []) console.log(`  ⚠ ${aviso}`)
const waiting = await count(path.join(cfg.stateDir, 'pendentes'))
const failed = await count(path.join(cfg.stateDir, 'nao-entregues'))
console.log(`Gateway deste aparelho: ${waiting} mensagem(ns) esperando o robô${failed ? ` · ${failed} não entregue(s) em estado/nao-entregues` : ''}`)
process.exit(body.ok ? 0 : 2)
