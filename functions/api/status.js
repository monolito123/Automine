import { json } from '../_lib/comum.js';
// Informa ao formulário se o registro direto está ativo neste ambiente e qual site key do Turnstile usar.
export const onRequestGet = ({ env }) =>
  json(200, { capture: env.CAPTURE_ENABLED === '1' && !!env.DB, turnstile: env.TURNSTILE_SITE_KEY || null });
export const onRequest = () => json(405, { erro: 'metodo_invalido' }, { allow: 'GET' });
