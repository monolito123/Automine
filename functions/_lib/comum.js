// Utilidades compartilhadas pelas Functions da Automine.
export const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extra,
    },
  });

// Origens aceitas: lista em ALLOWED_ORIGINS (separada por vírgula) ou a própria origem do pedido no *.pages.dev.
export function origemPermitida(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  const lista = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (lista.includes(origin)) return true;
  const self = new URL(request.url).origin;
  return origin === self && /\.automine\.pages\.dev$|^https:\/\/automine\.pages\.dev$/.test(origin);
}

export function dispositivo(ua = '') {
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) return 'tablet';
  if (/Mobi|iPhone|Android/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function ambiente(request) {
  const host = new URL(request.url).hostname;
  return host === 'automine.com.br' ? 'producao' : host.endsWith('pages.dev') ? 'previa' : 'local';
}

export async function lerJson(request, limite) {
  const tipo = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (tipo !== 'application/json' && tipo !== 'text/plain') return { erro: [415, 'tipo_invalido'] };
  const texto = await request.text();
  if (!texto.length || new TextEncoder().encode(texto).length > limite) return { erro: [413, 'tamanho_invalido'] };
  return { texto };
}

const curto = (v, n = 180) => (typeof v === 'string' ? v.trim().slice(0, n) : '') || null;
export { curto };

// Limite simples por janela de 10 minutos, com chave = hash(IP + data + sal).
export async function excedeuLimite(env, request, escopo, maximo) {
  const ip = request.headers.get('cf-connecting-ip') || '0';
  const agora = new Date();
  const janela = agora.toISOString().slice(0, 15); // AAAA-MM-DDTHH:M (10 min)
  const dados = new TextEncoder().encode(`${escopo}|${ip}|${agora.toISOString().slice(0, 10)}|${env.HASH_SALT || 'automine'}`);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', dados))].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  const row = await env.DB.prepare(
    'INSERT INTO limites (chave, janela, total) VALUES (?1, ?2, 1) ON CONFLICT(chave, janela) DO UPDATE SET total = total + 1 RETURNING total'
  ).bind(hash, janela).first();
  return row.total > maximo;
}
