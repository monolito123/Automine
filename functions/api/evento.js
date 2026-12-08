// Coleta própria de eventos (sem cookies e sem dados pessoais). Nomes e campos em lista fechada.
import { json, origemPermitida, lerJson, excedeuLimite, dispositivo, ambiente, curto } from '../_lib/comum.js';

const EVENTOS = new Set(['page_view', 'cta_click', 'whatsapp_click', 'email_click', 'channel_open_requested', 'simulator_use',
  'simulator_to_contact', 'simulator_download', 'form_start', 'form_prepared', 'lead_submit', 'lead_send_confirmed', 'lead_send_failed']);

export async function onRequestPost({ request, env }) {
  if (env.ANALYTICS_ENABLED !== '1' || !env.DB) return new Response(null, { status: 204 });
  if (!origemPermitida(request, env)) return json(403, { erro: 'origem_invalida' });
  const lido = await lerJson(request, 2000);
  if (lido.erro) return json(lido.erro[0], { erro: lido.erro[1] });
  let e; try { e = JSON.parse(lido.texto); } catch { return json(400, { erro: 'dados_invalidos' }); }
  if (!e || !EVENTOS.has(e.evento)) return json(400, { erro: 'evento_invalido' });
  if (await excedeuLimite(env, request, 'evento', Number(env.EVENT_LIMIT || 300))) return new Response(null, { status: 204 });
  const agora = new Date().toISOString();
  const pagina = curto(e.pagina, 180);
  await env.DB.prepare('INSERT INTO eventos (dia, hora, evento, pagina, detalhe, variante, origem, midia, campanha, dispositivo, pais, ambiente, visita, segmento) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)')
    .bind(agora.slice(0, 10), agora, e.evento, pagina && pagina.split('?')[0], curto(e.detalhe, 80), curto(e.variante, 40), curto(e.origem), curto(e.midia), curto(e.campanha),
      dispositivo(request.headers.get('user-agent') || ''), request.cf?.country || null, ambiente(request), curto(e.visita, 40), ['odonto', 'transporte', 'advocacia'].includes(e.segmento) ? e.segmento : null).run();
  return new Response(null, { status: 204 });
}
export const onRequest = () => json(405, { erro: 'metodo_invalido' }, { allow: 'POST' });
