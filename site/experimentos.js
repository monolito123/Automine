/* Testes A/B. Sem experimento ativo, todos veem "controle". Para ativar, preencha EXPERIMENTO
   (ex.: {nome:'headline-2027-01', variantes:['controle','b'], ativo:true}) e use data-variante="b" no HTML
   para o bloco alternativo. A atribuição fica na sessão; ?variante=b força uma variante para revisão. */
(() => {
  const EXPERIMENTO = { nome: '', variantes: ['controle'], ativo: false };
  const forcada = new URL(document.baseURI).searchParams.get('variante');
  let v = 'controle';
  if (EXPERIMENTO.ativo) {
    try { v = sessionStorage.getItem('am_var_' + EXPERIMENTO.nome); } catch {}
    if (!v || !EXPERIMENTO.variantes.includes(v)) v = EXPERIMENTO.variantes[Math.floor(Math.random() * EXPERIMENTO.variantes.length)];
    try { sessionStorage.setItem('am_var_' + EXPERIMENTO.nome, v); } catch {}
  }
  if (forcada && EXPERIMENTO.variantes.includes(forcada)) v = forcada;
  window.AUTOMINE_VARIANTE = EXPERIMENTO.ativo ? EXPERIMENTO.nome + ':' + v : 'controle';
  document.documentElement.dataset.variante = v;
})();
