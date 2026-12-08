/* Medição própria da Automine: sem cookies e sem dados pessoais. Envia eventos para /api/evento
   e mantém window.dataLayer para um eventual gerenciador de tags. Variante de experimento: ver experimentos.js. */
(() => {
  const q = new URL(document.baseURI).searchParams;
  const store = (k, v) => { try { if (v !== undefined) sessionStorage.setItem(k, v); return sessionStorage.getItem(k); } catch { return v || null; } };
  // Campanha: guarda a primeira origem da visita para atribuir leads e eventos posteriores.
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) if (q.get(k)) store('am_' + k, q.get(k).slice(0, 180));
  const SEGS = ['odonto', 'transporte', 'advocacia'];
  if (SEGS.includes(q.get('seg'))) store('am_seg', q.get('seg'));
  const ref = document.referrer && new URL(document.referrer).hostname !== location.hostname ? new URL(document.referrer).hostname : '';
  if (!store('am_utm_source') && ref) store('am_utm_source', 'ref:' + ref);
  const visita = store('am_visita') || store('am_visita', (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)).slice(0, 12));
  const campanha = () => ({ origem: store('am_utm_source') || 'direto', midia: store('am_utm_medium') || '', campanha: store('am_utm_campaign') || '',
    conteudo: store('am_utm_content') || '', termo: store('am_utm_term') || '', segmento: store('am_seg') || '' });
  const variante = () => (window.AUTOMINE_VARIANTE || 'controle');
  const enviar = (evento, detalhe) => {
    window.dataLayer = window.dataLayer || [];
    window.dataLayer.push({ event: 'automine_' + evento, detalhe, variante: variante() });
    if (!(window.AUTOMINE_CONFIG || {}).analyticsEndpoint) return; // endpoint próprio desativado até a integração (Pages Functions)
    const c = campanha();
    const corpo = JSON.stringify({ evento, detalhe: detalhe == null ? '' : String(detalhe).slice(0, 80), pagina: location.pathname, variante: variante(),
      origem: c.origem, midia: c.midia, campanha: c.campanha, segmento: c.segmento, visita });
    try { if (!navigator.sendBeacon('/api/evento', new Blob([corpo], { type: 'text/plain' }))) throw 0; }
    catch { fetch('/api/evento', { method: 'POST', body: corpo, headers: { 'content-type': 'text/plain' }, keepalive: true }).catch(() => {}); }
  };
  window.automineMedicao = Object.freeze({ enviar, campanha, variante, visita: () => visita });
  enviar('page_view');
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('a,button'); if (!a) return;
    const href = a.getAttribute('href') || '';
    if (/^https:\/\/wa\.me\//.test(href)) enviar('whatsapp_click', a.closest('[data-medida]')?.dataset.medida || 'link');
    else if (href.startsWith('mailto:')) enviar('email_click');
    else if (/#contato|contato\.html/.test(href)) enviar('cta_click', (a.textContent || '').trim().slice(0, 60));
    else if (a.id === 'usarfrete' || a.id === 'levar') enviar('simulator_to_contact', location.pathname.split('/').pop());
    else if (a.classList.contains('copy-result')) enviar('simulator_download', location.pathname.split('/').pop());
  }, { capture: true });
  let usou = false;
  document.addEventListener('input', (ev) => {
    if (usou || !ev.target.closest('main input[type=number], main select#modo, .signature-lab input')) return;
    usou = true; enviar('simulator_use', ev.target.closest('.signature-lab') ? 'home-lab' : location.pathname.split('/').pop());
  });
  document.addEventListener('focusin', (ev) => { if (ev.target.closest('form.lead-form')) { enviar('form_start'); } }, { once: true });
})();
