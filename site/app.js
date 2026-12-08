const config = window.AUTOMINE_CONFIG || {};
const form = document.querySelector('form');
form.addEventListener('submit', event => {
  event.preventDefault();
  const data = new FormData(form);
  const message = 'Olá, sou ' + data.get('nome') + ', da ' + data.get('empresa') + '. Frente: ' + data.get('frente') + (data.get('papel') ? '. Papel: ' + data.get('papel') : '') + (data.get('momento') ? '. Momento: ' + data.get('momento') : '') + '. Quero avaliar: ' + data.get('assunto');
  const result = document.querySelector('#ret');
  result.textContent = 'Mensagem preparada. Revise antes de enviar.';
  track('form_prepared');
  const preview = document.createElement('p');
  preview.textContent = message;
  const link = document.createElement('a');
  link.href = 'mailto:' + (config.email || '') + '?subject=' + encodeURIComponent('Conversa comercial — ' + data.get('empresa')) + '&body=' + encodeURIComponent(message);
  link.textContent = 'Abrir no aplicativo de e-mail';
  const whats = document.createElement('a');
  whats.href = 'https://wa.me/' + (config.whatsapp || '') + '?text=' + encodeURIComponent(message);
  whats.textContent = 'Abrir no WhatsApp';
  whats.target = '_blank';
  whats.rel = 'noopener noreferrer';
  for (const [anchor, channel] of [[link,'email'],[whats,'whatsapp']]) {
    anchor.addEventListener('click', () => track('channel_open_requested', {channel}));
  }
  result.append(preview);
  if (config.email) result.append(link);
  if (config.whatsapp) result.append(whats);
  const copy = document.createElement('button'); copy.type='button'; copy.textContent='Copiar mensagem';
  copy.addEventListener('click', async()=>{try{await navigator.clipboard.writeText(message);copy.textContent='Mensagem copiada';}catch{const selection=getSelection();const range=document.createRange();range.selectNodeContents(preview);selection.removeAllRanges();selection.addRange(range);copy.textContent='Seleção pronta para copiar';}});
  result.append(copy); copy.focus();
  if(!config.email && !config.whatsapp){const note=document.createElement('p');note.textContent='Prévia: nenhum canal comercial foi ativado; nenhum dado foi enviado.';result.append(note);}
});
const toggle = document.querySelector('.navtoggle');
const nav = document.querySelector('nav');
function setMenu(open) {
  toggle.setAttribute('aria-expanded', String(open));
  nav.classList.toggle('expanded', open);
}
toggle.addEventListener('click', () => setMenu(toggle.getAttribute('aria-expanded') === 'false'));
nav.addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    toggle.focus();
  }
});
function track(event, details = {}) {
  if (window.automineMedicao) { window.automineMedicao.enviar(event, details.channel ?? details.placement ?? ''); return; }
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({event: 'automine_' + event, ...details});
}
document.querySelectorAll('a[href="#contato"]').forEach((a,index) => a.addEventListener('click', () => track('cta_click',{placement:index})));
form.addEventListener('focusin', () => track('form_start'), {once:true});
// Integration hooks for verified CRM/backend callbacks. No contact fields enter analytics.
window.automineAnalytics = Object.freeze({
  confirmed: () => track('lead_send_confirmed'),
  qualified: () => track('lead_qualified')
});
form.addEventListener('input', () => document.querySelector('#ret').textContent = '');
document.querySelectorAll('[data-front]').forEach(link => {
  link.addEventListener('click', () => {
    form.elements.frente.selectedIndex = Number(link.dataset.front);
    document.querySelector('#ret').textContent = '';
  });
});
// O HTML offline continua usando os canais comerciais existentes.
if (config.capture === true && document.querySelector('meta[name=automine-captura]')) {
  fetch('/api/status',{credentials:'same-origin'}).then(r=>r.json()).then(async status=>{
    if (status.capture!==true) throw Error('Captura indisponível');
    let turnstileBox=null;
    if (status.turnstile) {
      await new Promise((ok,fail)=>{const s=document.createElement('script');s.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';s.async=true;s.onload=ok;s.onerror=fail;document.head.append(s);});
      turnstileBox=document.createElement('div');turnstileBox.className='full turnstile-box';
    }
    const label=document.createElement('label'),email=document.createElement('input'),send=document.createElement('button');
    label.textContent='E-mail para retorno (para registrar a solicitação)';email.type='email';email.autocomplete='email';email.maxLength=254;label.append(email);send.type='button';send.textContent='Registrar solicitação para retorno';
    email.name='email';email.required=true;label.className='full';send.className='full';form.append(label);if(turnstileBox){form.append(turnstileBox);window.turnstile.render(turnstileBox,{sitekey:status.turnstile,language:'pt-br',action:'lead'});}form.append(send);
    email.required=false; // só é obrigatório no envio direto, não na prévia local
    const privacy=document.createElement('p');privacy.className='full privacy-note';privacy.textContent='Ao registrar, os dados serão usados para retorno comercial. Não inclua documentos ou dados sensíveis.';form.append(privacy);
    let token;
    form.addEventListener('input',()=>{token=null;email.setCustomValidity('');});
    send.addEventListener('click',async()=>{
      if(!form.reportValidity())return;
      if(!email.value.trim()){email.setCustomValidity('Informe um e-mail para retorno.');email.reportValidity();email.focus();return;}
      email.setCustomValidity('');if(!email.reportValidity()){email.focus();return;}
      const query=new URL(document.baseURI).searchParams;
      const data=Object.fromEntries(new FormData(form));
      const c=window.automineMedicao?window.automineMedicao.campanha():{origem:query.get('utm_source')||'direto',midia:query.get('utm_medium')||'',campanha:query.get('utm_campaign')||'',conteudo:'',termo:''};
      Object.assign(data,{email:email.value,origem:c.origem.slice(0,180),midia:c.midia.slice(0,180),campanha:c.campanha.slice(0,180),conteudo:c.conteudo.slice(0,180),termo:c.termo.slice(0,180),segmento:(c.segmento||'').slice(0,40),pagina:location.pathname.slice(0,180),variante:(window.AUTOMINE_VARIANTE||'controle').slice(0,40)});
      if(turnstileBox){data.turnstile=window.turnstile.getResponse(turnstileBox)||'';if(!data.turnstile){result.textContent='Conclua a verificação de segurança e tente novamente.';return;}}
      track('lead_submit');
      token=token||crypto.randomUUID();const requestId=token;
      send.disabled=true;
      const result=document.querySelector('#ret');
      try{
        const r=await fetch('/api/leads',{method:'POST',credentials:'same-origin',signal:AbortSignal.timeout(12000),headers:{'Content-Type':'application/json'},body:JSON.stringify({...data,id:requestId})});
        const receipt=await r.json();
        if (receipt.erro==='frente_invalida') {
          result.textContent='Selecione uma frente de interesse válida.';
          form.elements.frente.focus();
          return;
        }
        if (receipt.erro==='verificacao_falhou') {
          result.textContent='A verificação de segurança expirou. Confirme novamente e registre.';
          if(turnstileBox)window.turnstile.reset(turnstileBox);
          return;
        }
        if (r.status===429) {
          result.textContent='Aguarde um minuto e tente registrar novamente.';
          return;
        }
        if(!r.ok||receipt.id!==requestId||receipt.received!==true)throw Error();
        result.textContent='Solicitação registrada. Protocolo '+receipt.id+'. O retorno será feito pelo e-mail informado.';
        if(send.dataset.last!==requestId){window.automineAnalytics.confirmed();send.dataset.last=requestId;}
      }catch{track('lead_send_failed');result.textContent='Registro não confirmado. Tente novamente ou prepare a mensagem pelos canais disponíveis.';}
      finally{send.disabled=false;}
    });
  }).catch(()=>{
    const status = document.createElement('p');
    status.className = 'capture-status';
    status.textContent = 'O registro direto está indisponível. Você pode preparar sua mensagem para e-mail ou WhatsApp.';
    form.after(status);
  });
}

const context = new URL(document.baseURI).searchParams;
const requestedFront = Number(context.get('frente'));
if (Number.isInteger(requestedFront) && requestedFront > 0 && requestedFront <= 6) {
  form.elements.frente.selectedIndex = requestedFront;
}
const contactHash = new URL(document.baseURI).hash;
if (contactHash.startsWith('#contato?')) {
  const simulation = new URLSearchParams(contactHash.split('?')[1]).get('simulacao');
  if (simulation) {
    form.elements.assunto.value = simulation.slice(0, 1450);
    if (location.protocol !== 'about:') history.replaceState(null, '', '#contato');
    form.scrollIntoView();
  }
}
