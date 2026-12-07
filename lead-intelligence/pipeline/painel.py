"""Painel comercial interativo (HTML único, sem dependências externas, sem rede).

Filtros, pipeline (etapas de core.STAGES), acompanhamento de visitas e benchmark. O estado das visitas e do pipeline
fica no localStorage do navegador de quem usa (nada é enviado a servidor) e pode ser exportado em CSV.
"""
import json
from pathlib import Path

from . import benchmark as B
from . import contrato as K
from .fichas import economia_pct, hipoteses_para
from .ranking import NOME_DIA

STAGES = ['Identificado', 'Em investigação', 'Qualificado', 'Aprovado para abordagem', 'Contato realizado', 'Reunião agendada',
          'Diagnóstico comercial', 'Proposta enviada', 'Negociação', 'Cliente conquistado', 'Perdido', 'Não contatar']


def dados(ordem, selecionadas, fichas):
    sel = {e['cnpj']: i for i, e in enumerate(selecionadas)}
    emp = []
    for e in ordem:
        q, v = e['q'], e['q']['validacao']
        ad = [K.aderencia_hipotese(h)['nivel'] for h in hipoteses_para(e)]
        emp.append(dict(cnpj=e['cnpj'], nome=v['nome'], razao=e['razao'], seg=e['segmento'], reg=e['regiao'], rota=NOME_DIA[e['dia']].split(' — ')[0],
                        nota=e['nota'], ind=q['indice'], pos=q['posicao'], horas=q['horas'], prazo=q['prazo_meses'], dif=q['dificuldade'],
                        aut=v['autonomia'], dono=q['acesso_dono'], risco=v['risco'], contato=v['contato'], site=v['site'],
                        evid=v['evidencia'], sel=e['cnpj'] in sel, fora=q['motivo_fora'], maps=e['maps'],
                        ficha=('fichas/' + fichas[sel[e['cnpj']]]) if e['cnpj'] in sel else '', alta=ad.count('Alta'),
                        etapa_ini='Aprovado para abordagem' if e['cnpj'] in sel else ('Não contatar' if q['reputacional'] else 'Qualificado')))
    bench = []
    for it in B.ITENS:
        p = economia_pct(it)
        bench.append(dict(cat=it['categoria'], atual=it['atual'], alt=it['alt'], cls=it['classificacao'], tipo=it['tipo'],
                          eco=None if p is None else round(100 * p), ad=K.aderencia_item(it)['nivel'], un=it['unidade'], risco=it['riscos']))
    return dict(empresas=emp, bench=bench, stages=STAGES)


HTML = r'''<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Automine — Painel comercial</title><style>
:root{--bg:#0f0b1c;--card:#1b1530;--ink:#efe9ff;--mut:#a79fc2;--gold:#f5c451;--line:#2d2547;--ok:#5fd39a;--warn:#ff8a7a}
@media (prefers-color-scheme:light){:root{--bg:#f6f4fb;--card:#fff;--ink:#1b1530;--mut:#5b5375;--gold:#8a6200;--line:#e3def0;--ok:#16794a;--warn:#b3261e}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--ink)}main{max-width:1280px;margin:auto;padding:20px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:0 0 10px}.mut{color:var(--mut)}a{color:var(--gold)}
nav{display:flex;gap:6px;margin:14px 0;flex-wrap:wrap}nav button{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px 14px;cursor:pointer}
nav button.on{border-color:var(--gold);color:var(--gold)}section{display:none}section.on{display:block}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0;overflow:auto}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}.kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.kpi b{display:block;font-size:22px;color:var(--gold)}.f{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}
select,input,textarea{background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:6px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px;border-bottom:1px solid var(--line);vertical-align:top}
th{position:sticky;top:0;background:var(--card);cursor:pointer}td.n{text-align:right;font-variant-numeric:tabular-nums}
.tag{display:inline-block;padding:1px 7px;border-radius:9px;border:1px solid var(--line);font-size:12px}.sel{color:var(--ok);border-color:var(--ok)}.risk{color:var(--warn);border-color:var(--warn)}
.kan{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(190px,1fr);gap:8px;overflow:auto}.col{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px;min-height:120px}
.col h3{font-size:12px;margin:0 0 6px;color:var(--mut)}.it{border:1px solid var(--line);border-radius:8px;padding:6px;margin:6px 0;font-size:12px}
.it select{width:100%;margin-top:4px;font-size:12px}button.b{background:var(--gold);color:#1b1530;border:0;border-radius:6px;padding:7px 12px;cursor:pointer}
</style></head><body><main>
<h1>Automine — Painel comercial DF</h1>
<p class=mut>30 finalistas validadas em __DATA__ · índice de retorno por hora = potencial × probabilidade ÷ horas ÷ prazo (relativo, 100 = melhor).
Pipeline e visitas ficam salvos só neste navegador; use “Exportar CSV” para compartilhar.</p>
<div class=kpis id=kpis></div>
<nav><button data-t=emp class=on>Empresas</button><button data-t=pipe>Pipeline</button><button data-t=vis>Visitas</button><button data-t=ben>Benchmark (50)</button></nav>
<section id=emp class=on><div class=card><div class=f>
<input id=q placeholder="Buscar empresa" size=22><select id=fseg><option value="">Todos os segmentos</option></select>
<select id=frota><option value="">Todas as rotas</option></select><select id=faut><option value="">Qualquer autonomia</option></select>
<select id=fsel><option value="">Top 30</option><option value=1>Só as 15 selecionadas</option></select></div>
<table><thead><tr><th data-k=pos>#</th><th data-k=nome>Empresa</th><th data-k=seg>Segmento</th><th data-k=rota>Rota</th><th data-k=ind>Índice R/h</th>
<th data-k=nota>Nota RFB</th><th data-k=horas>Horas</th><th data-k=prazo>Prazo (m)</th><th data-k=dif>Dific.</th><th data-k=aut>Autonomia</th><th data-k=alta>Frentes de alta aderência</th><th>Situação</th></tr></thead><tbody id=tb></tbody></table></div></section>
<section id=pipe><div class=card><h2>Pipeline comercial</h2><div class=kan id=kan></div></div></section>
<section id=vis><div class=card><h2>Acompanhamento das visitas (15 selecionadas)</h2><p><button class=b id=csv>Exportar CSV</button></p>
<table><thead><tr><th>Empresa</th><th>Rota</th><th>Data</th><th>Status</th><th>Etapa</th><th>Anotações / próximo passo</th><th>Links</th></tr></thead><tbody id=vb></tbody></table></div></section>
<section id=ben><div class=card><div class=f><select id=bcls><option value="">Todas as classificações</option></select><select id=btipo><option value="">Todos os tipos</option></select>
<select id=bad><option value="">Qualquer aderência</option></select></div>
<table><thead><tr><th>Categoria</th><th>Item atual</th><th>Alternativa</th><th>Classificação</th><th>Tipo</th><th>Diferença</th><th>Aderência</th><th>Riscos</th></tr></thead><tbody id=bb></tbody></table></div></section>
</main><script>
const D=__JSON__;const K='automine_painel_v1';const S=JSON.parse(localStorage.getItem(K)||'{}');
const st=c=>S[c]||(S[c]={etapa:D.empresas.find(e=>e.cnpj==c).etapa_ini,data:'',status:'Planejada',nota:''});const save=()=>{localStorage.setItem(K,JSON.stringify(S));kpis()};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const opts=(id,vals)=>[...new Set(vals)].sort().forEach(v=>document.getElementById(id).insertAdjacentHTML('beforeend',`<option>${esc(v)}</option>`));
opts('fseg',D.empresas.map(e=>e.seg));opts('frota',D.empresas.map(e=>e.rota));opts('faut',D.empresas.map(e=>e.aut));
opts('bcls',D.bench.map(b=>b.cls));opts('btipo',D.bench.map(b=>b.tipo));opts('bad',D.bench.map(b=>b.ad));
let sk='pos',sd=1;
function emp(){const q=document.getElementById('q').value.toLowerCase(),g=id=>document.getElementById(id).value;
 const L=D.empresas.filter(e=>(!q||(e.nome+e.razao).toLowerCase().includes(q))&&(!g('fseg')||e.seg==g('fseg'))&&(!g('frota')||e.rota==g('frota'))&&(!g('faut')||e.aut==g('faut'))&&(!g('fsel')||e.sel))
 .sort((a,b)=>(a[sk]>b[sk]?1:a[sk]<b[sk]?-1:0)*sd);
 document.getElementById('tb').innerHTML=L.map(e=>`<tr><td>${e.pos}</td><td><b>${esc(e.nome)}</b><br><small class=mut>${esc(e.razao)}</small><br><small>${esc(e.contato)}</small></td><td>${esc(e.seg)}</td><td>${esc(e.rota)}</td>
 <td class=n>${e.ind}</td><td class=n>${e.nota}</td><td class=n>${e.horas}</td><td class=n>${e.prazo}</td><td class=n>${e.dif}</td><td>${esc(e.aut)}<br><small class=mut>donos: ${esc(e.dono)}</small></td><td class=n>${e.alta}</td>
 <td>${e.sel?'<span class="tag sel">selecionada</span>':`<span class=tag>${esc(e.fora)}</span>`} ${e.risco?`<br><small class=${/CADE|CPI|TCU/.test(e.risco)?'risk':'mut'}>${esc(e.risco)}</small>`:''}
 <br>${e.ficha?`<a href="${e.ficha}">ficha</a> · `:''}<a href="${e.maps}" target=_blank rel=noopener>mapa</a></td></tr>`).join('')}
document.querySelectorAll('#emp th[data-k]').forEach(th=>th.onclick=()=>{sd=sk==th.dataset.k?-sd:1;sk=th.dataset.k;emp()});
['q','fseg','frota','faut','fsel'].forEach(id=>document.getElementById(id).oninput=emp);
const sel=(c,v)=>`<select data-c="${c}" data-f=etapa>${D.stages.map(s=>`<option ${s==v?'selected':''}>${s}</option>`).join('')}</select>`;
function kan(){document.getElementById('kan').innerHTML=D.stages.map(s=>`<div class=col><h3>${s} (${D.empresas.filter(e=>st(e.cnpj).etapa==s).length})</h3>${D.empresas.filter(e=>st(e.cnpj).etapa==s).map(e=>`<div class=it><b>${esc(e.nome)}</b><br><span class=mut>${esc(e.seg)}</span>${sel(e.cnpj,s)}</div>`).join('')}</div>`).join('');bind()}
function vis(){document.getElementById('vb').innerHTML=D.empresas.filter(e=>e.sel).map(e=>{const x=st(e.cnpj);return `<tr><td><b>${esc(e.nome)}</b><br><small>${esc(e.contato)}</small></td><td>${esc(e.rota)}</td>
 <td><input type=date data-c="${e.cnpj}" data-f=data value="${x.data}"></td><td><select data-c="${e.cnpj}" data-f=status>${['Planejada','Confirmada','Realizada','Reagendar','Cancelada'].map(s=>`<option ${s==x.status?'selected':''}>${s}</option>`).join('')}</select></td>
 <td>${sel(e.cnpj,x.etapa)}</td><td><textarea data-c="${e.cnpj}" data-f=nota rows=2 cols=34>${esc(x.nota)}</textarea></td><td><a href="${e.ficha}">ficha</a> · <a href="${e.maps}" target=_blank rel=noopener>mapa</a></td></tr>`}).join('');bind()}
function bind(){document.querySelectorAll('[data-c]').forEach(el=>el.onchange=()=>{st(el.dataset.c)[el.dataset.f]=el.value;save();if(el.dataset.f=='etapa'){kan();vis()}})}
function ben(){const g=id=>document.getElementById(id).value;document.getElementById('bb').innerHTML=D.bench.filter(b=>(!g('bcls')||b.cls==g('bcls'))&&(!g('btipo')||b.tipo==g('btipo'))&&(!g('bad')||b.ad==g('bad')))
 .map(b=>`<tr><td>${esc(b.cat)}</td><td>${esc(b.atual)}</td><td>${esc(b.alt)}</td><td>${esc(b.cls)}</td><td>${esc(b.tipo)}</td><td class=n>${b.eco==null?'cotar':b.eco+'%'}</td><td>${esc(b.ad)}</td><td><small>${esc(b.risco)}</small></td></tr>`).join('')}
['bcls','btipo','bad'].forEach(id=>document.getElementById(id).oninput=ben);
function kpis(){const E=D.empresas,c=s=>E.filter(e=>st(e.cnpj).etapa==s).length;const v=E.filter(e=>e.sel&&st(e.cnpj).status=='Realizada').length;
 document.getElementById('kpis').innerHTML=[['Finalistas validadas',E.length],['Selecionadas para visita',E.filter(e=>e.sel).length],['Visitas realizadas',v+' / '+E.filter(e=>e.sel).length],
 ['Reuniões agendadas',c('Reunião agendada')],['Propostas enviadas',c('Proposta enviada')],['Clientes conquistados',c('Cliente conquistado')],['Comparações de benchmark',D.bench.length]].map(([k,x])=>`<div class=kpi><b>${x}</b>${k}</div>`).join('')}
document.getElementById('csv').onclick=()=>{const rows=[['cnpj','empresa','rota','data','status','etapa','anotacoes']].concat(D.empresas.filter(e=>e.sel).map(e=>{const x=st(e.cnpj);return [e.cnpj,e.nome,e.rota,x.data,x.status,x.etapa,x.nota]}));
 const blob=new Blob(['﻿'+rows.map(r=>r.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(';')).join('\n')],{type:'text/csv'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='visitas_automine.csv';a.click()};
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{document.querySelectorAll('nav button,section').forEach(x=>x.classList.remove('on'));b.classList.add('on');document.getElementById(b.dataset.t).classList.add('on')});
emp();kan();vis();ben();kpis();
</script></body></html>'''


def gerar(path, ordem, selecionadas, fichas, data):
    js = json.dumps(dados(ordem, selecionadas, fichas), ensure_ascii=False).replace('</', '<\\/')
    Path(path).write_text(HTML.replace('__JSON__', js).replace('__DATA__', data), encoding='utf-8')
