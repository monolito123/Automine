// Porta da validação de backend-python-referencia/captura.py para Pages Functions + D1.
import { json, origemPermitida, lerJson, excedeuLimite, dispositivo, ambiente, curto } from '../_lib/comum.js';

const LIMITS = { nome: 120, empresa: 160, frente: 100, assunto: 1800, segmento: 100, papel: 100, momento: 100, email: 254,
  origem: 180, campanha: 180, midia: 180, conteudo: 180, termo: 180, simulacao: 1800, site: 120, pagina: 180, variante: 40, segmento: 40 };
const ALLOWED = {
  frente: ['', 'Fornecedores, estoque ou frete', 'Cartões e repasses', 'Energia, telecom e outros serviços', 'Tributos e contribuições', 'Seguros e bancos', 'Créditos e precatórios', 'A definir na conversa'],
  papel: ['', 'Decido sobre a contratação', 'Conduzo a avaliação', 'Encaminho ao responsável'],
  momento: ['', 'Renovação nos próximos 90 dias', 'Divergência em análise', 'Revisão de despesas planejada', 'Exploração inicial'],
};
const REQUIRED = ['nome', 'empresa', 'frente', 'assunto', 'email'];
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function emailValido(email) {
  if (email.length > 254 || /\s/.test(email) || email.split('@').length !== 2) return false;
  const [local, dominio] = email.split('@');
  let host;
  try { host = new URL('http://' + dominio).hostname; } catch { return false; }
  const labels = host.split('.');
  if (!local.length || new TextEncoder().encode(local).length > 64 || host.length > 253) return false;
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return false;
  if (labels.at(-1).length < 2 || /^\d+$/.test(labels.at(-1)) || local.startsWith('"')) return false;
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}

function temChaveDuplicada(texto) {
  // JSON.parse aceita chaves repetidas; o backend Python recusava. Verificação simples no nível superior.
  const chaves = [...texto.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].map((m) => m[1]);
  return new Set(chaves).size !== chaves.length;
}

export function validar(texto) {
  let data;
  try { data = JSON.parse(texto); } catch { return { erro: 'dados_invalidos' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || temChaveDuplicada(texto)) return { erro: 'dados_invalidos' };
  const { id, turnstile, ...campos } = data;
  if (typeof id !== 'string' || !UUID4.test(id)) return { erro: 'dados_invalidos' };
  if (!REQUIRED.every((k) => k in campos) || Object.keys(campos).some((k) => !(k in LIMITS))) return { erro: 'dados_invalidos' };
  for (const [k, v] of Object.entries(campos)) {
    if (typeof v !== 'string' || v.length > LIMITS[k]) return { erro: 'dados_invalidos' };
    for (const c of v) {
      const o = c.codePointAt(0);
      if ((o < 32 || o === 127) && !(k === 'assunto' && '\r\n\t'.includes(c))) return { erro: 'dados_invalidos' };
    }
  }
  if ((campos.site || '').trim()) return { erro: 'dados_invalidos', spam: true }; // honeypot
  delete campos.site;
  if (REQUIRED.some((k) => !campos[k].trim()) || !emailValido(campos.email.trim())) return { erro: 'dados_invalidos' };
  for (const [k, opcoes] of Object.entries(ALLOWED)) {
    if (k in campos && !opcoes.includes(campos[k].trim())) return { erro: k === 'frente' ? 'frente_invalida' : 'dados_invalidos' };
  }
  const limpo = Object.fromEntries(Object.entries(campos).map(([k, v]) => [k, v.trim()]).sort(([a], [b]) => a.localeCompare(b)));
  return { id, turnstile, campos: limpo };
}

async function turnstileOk(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return env.REQUIRE_TURNSTILE !== '1';
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET); form.append('response', token); if (ip) form.append('remoteip', ip);
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    return (await r.json()).success === true;
  } catch { return false; }
}

export async function onRequestPost({ request, env }) {
  if (env.CAPTURE_ENABLED !== '1' || !env.DB) return json(503, { erro: 'captura_desativada' });
  if (!origemPermitida(request, env)) return json(403, { erro: 'origem_invalida' });
  const lido = await lerJson(request, 10000);
  if (lido.erro) return json(lido.erro[0], { erro: lido.erro[1] });
  if (await excedeuLimite(env, request, 'lead', Number(env.LEAD_LIMIT || 5))) return json(429, { erro: 'muitas_tentativas' }, { 'retry-after': '600' });
  const v = validar(lido.texto);
  if (v.erro) return json(400, { erro: v.erro });
  if (!(await turnstileOk(env, v.turnstile, request.headers.get('cf-connecting-ip')))) return json(400, { erro: 'verificacao_falhou' });

  const c = v.campos;
  const payload = JSON.stringify(c);
  const meta = [curto(c.origem), curto(c.midia), curto(c.campanha), curto(c.conteudo), curto(c.termo), curto(c.pagina), curto(c.variante, 40),
    ambiente(request), request.cf?.country || null, dispositivo(request.headers.get('user-agent') || '')];
  try {
    await env.DB.prepare('INSERT OR IGNORE INTO leads (id, recebido, estagio, dados, origem, midia, campanha, conteudo, termo, pagina, variante, ambiente, pais, dispositivo) VALUES (?1, ?2, \'recebido\', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)')
      .bind(v.id, new Date().toISOString(), payload, ...meta).run();
    const row = await env.DB.prepare('SELECT dados FROM leads WHERE id = ?1').bind(v.id).first();
    if (row.dados !== payload) return json(409, { erro: 'solicitacao_alterada' });
  } catch (e) {
    console.error('falha_persistencia', e && e.message);
    return json(503, { erro: 'servico_indisponivel' });
  }
  return json(200, { received: true, id: v.id });
}

export const onRequest = () => json(405, { erro: 'metodo_invalido' }, { allow: 'POST' });
