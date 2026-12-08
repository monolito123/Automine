const numbers = ['ant','nova','volume','mudanca'].map(id => document.getElementById(id));
const currency = new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
function continueWithSimulation(summary, front) {
  const homepage = document.querySelector('header .brand').href;
  const destination = carryCampaign(new URL(homepage));
  if (front) destination.searchParams.set('frente', String(front));
  const details = 'Simulação ilustrativa: '+summary;
  destination.hash = 'contato?simulacao='+encodeURIComponent(details);
  if (location.protocol === 'about:' && destination.hostname === 'automine-preview.invalid') {
    parent.postMessage({kind:'automine-nav',url:destination.href},'*');
  } else { location.assign(destination.href); }
}

function addDownload(source, read, name) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy-result';
  button.textContent = 'Baixar memória em texto';
  source.after(button);
  button.addEventListener('click', () => {
    const report = read();
    if (!report) return;
    const url = URL.createObjectURL(new Blob(['Automine · Simulação ilustrativa\n'+report], {type:'text/plain;charset=utf-8'}));
    const link = document.createElement('a');
    link.href=url;
    link.download=name+'.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

if(numbers.every(Boolean)){
function calculate() {
  const [oldRate,newRate,volume,cost] = numbers.map(input => input.valueAsNumber);
  const net = (oldRate-newRate)*volume-cost;
  const valid = numbers.every(input => input.validity.valid) && Number.isFinite(net);
  document.querySelector('#valor').textContent = valid ? currency.format(net) : 'Revise os valores';
  document.querySelector('#conta').textContent = valid ? 'Custo anterior comparável: '+currency.format(oldRate*volume)+'. Novo custo: '+currency.format(newRate*volume)+'. Custo da mudança: '+currency.format(cost)+'.' : 'Informe tarifas e custos positivos ou zero e uma quantidade inteira de embarques.';
}
numbers.forEach(input => input.addEventListener('input',calculate));
calculate();
function showComparison() {
  const [previous, next] = numbers.map(input => input.valueAsNumber);
  const maximum = Math.max(previous, next, 1);
  const comparison = document.querySelector('.comparison');
  if (!comparison) return;
  for (const [name, value] of [['previous', previous], ['next', next]]) {
    comparison.style.setProperty('--' + name, (Number.isFinite(value) ? Math.max(0, value / maximum * 100) : 0) + '%');
  }
}
numbers.forEach(input => input.addEventListener('input', showComparison));
showComparison();
document.querySelector('#usarfrete').addEventListener('click',()=>{
  if(!numbers.every(input=>input.reportValidity()))return;
  continueWithSimulation('Frete de '+currency.format(numbers[0].valueAsNumber)+' para '+currency.format(numbers[1].valueAsNumber)+', '+numbers[2].value+' embarques e '+currency.format(numbers[3].valueAsNumber)+' de mudança. Diferença: '+document.querySelector('#valor').textContent, 1);
});

addDownload(document.querySelector('#usarfrete'), () => {
  if (!numbers.every(input => input.reportValidity())) return '';
  return document.querySelector('#conta').textContent+'\nDiferença: '+document.querySelector('#valor').textContent;
}, 'automine-frete');

}
if(document.querySelector("#modo")){
const modes = [
  [['Despesa mensal (R$)',50000],['Redução hipotética (%)',5],['Período (meses)',12],['Implantação (R$)',3000]],
  [['Vendas mensais elegíveis (R$)',100000],['Taxa anterior (%)',2.2],['Nova taxa (%)',1.9],['Período (meses)',6]],
  [['Custo mensal atual (R$)',9200],['Nova mensalidade (R$)',8600],['Período (meses)',12],['Custo de troca (R$)',2400]],
  [['Valor identificado (R$)',12000],['Já abatido (R$)',3000],['Custo direto (R$)',500]]
];
const mode = document.querySelector('#modo');
const fields = document.querySelector('#premissas');
for (const title of ['Custo total de contratação', 'Comparação de fornecedores', 'Retorno sobre investimento']) mode.add(new Option(title));
modes.push(
  [['Mensalidade (R$)',3500],['Período (meses)',12],['Implantação (R$)',5000],['Outros custos (R$)',800]],
  [['Proposta A no período (R$)',90000],['Proposta B no período (R$)',78000],['Custo de troca para B (R$)',7500]],
  [['Benefício total previsto (R$)',40000],['Investimento total (R$)',15000]]
);
const selected = document.body.dataset.simulador;
if (selected !== undefined && Number(selected)>0) {mode.selectedIndex=Number(selected)-1; mode.disabled=true;}
function updateProjection() {
  const inputs = [...fields.querySelectorAll('input')];
  const [a,b,c,d] = inputs.map(el => el.valueAsNumber);
  const k = mode.selectedIndex;
  const values = [a*b/100*c-d,a*(b-c)/100*d,(a-b)*c-d,a-b-c,a*b+c+d,a-b-c,(a-b)/b*100];
  const valid = inputs.every(el => el.validity.valid) && Number.isFinite(values[k]) && (k!==3 || b<=a);
  document.querySelector('#rotulo').textContent = ['Benefício projetado após implantação','Diferença projetada de taxas','Benefício projetado após troca','Potencial líquido de recuperação','Custo total da contratação','Vantagem líquida da proposta B','Retorno percentual sobre investimento'][k];
  document.querySelector('#estimativa').textContent = valid ? (k===6 ? new Intl.NumberFormat('pt-BR',{maximumFractionDigits:2}).format(values[k])+'%' : currency.format(values[k])) : 'Revise as premissas';
  document.querySelector('#formula').textContent = ['Despesa × redução × meses − implantação','Vendas × diferença das taxas × meses','Diferença mensal × meses − troca','Valor identificado − já abatido − custo direto','Mensalidade × meses + implantação + custos','Proposta A − proposta B − custo de troca','(Benefício − investimento) ÷ investimento × 100'][k] + '. Antes de comissão e demais ajustes.';
  document.querySelector('#levar').disabled = !valid;
}
function configureProjection() {
  fields.textContent = '';
  for (const [name,value] of modes[mode.selectedIndex]) {
    const label=document.createElement('label'),input=document.createElement('input');
    label.textContent=name;input.type='number';input.min=name.includes('meses')?'1':'0';input.step=name.includes('meses')?'1':'0.01';if(name.includes('%'))input.max='100';
    input.required=true;input.value=value;label.append(input);fields.append(label);
  }
  updateProjection();
}
mode.addEventListener('change',configureProjection);fields.addEventListener('input',updateProjection);configureProjection();
document.querySelector('#levar').addEventListener('click',()=>{
  const context = [...fields.querySelectorAll('label')].map(el => el.textContent+' '+el.querySelector('input').value).join(', ');
  continueWithSimulation(mode.value+'. '+context+'. Resultado: '+document.querySelector('#estimativa').textContent, ({1:2,2:3,3:1})[mode.selectedIndex]);
});
addDownload(document.querySelector('#levar'), () => {
  if (document.querySelector('#levar').disabled) return '';
  const assumptions = [...fields.querySelectorAll('label')].map(el => el.textContent+': '+el.querySelector('input').value);
  return mode.value+'\n'+assumptions.join('\n')+'\n'+document.querySelector('#formula').textContent+'\nResultado: '+document.querySelector('#estimativa').textContent;
}, 'automine-simulacao');

}

// Signature: carry assumptions from the homepage calculator into the detailed tool.
(()=>{const params=new URL(document.baseURI).searchParams;const values=['lab_a','lab_b','lab_v'].map(k=>params.get(k));if(values.some(v=>v===null||v.trim()===''||!Number.isFinite(Number(v))||Number(v)<0||Number(v)>1e8))return;let fields=[];const frete=['ant','nova','volume'].map(id=>document.getElementById(id));const mode=document.getElementById('modo');if(frete.every(Boolean))fields=frete;else if(mode){const inputs=[...document.querySelectorAll('#premissas input')];if(mode.selectedIndex===1)fields=[inputs[1],inputs[2],inputs[0]];else if(mode.selectedIndex===2)fields=[inputs[0],inputs[1],inputs[2]];}if(fields.length!==3||!fields.every(Boolean))return;const previous=fields.map(x=>x.value);fields.forEach((x,i)=>x.value=values[i]);if(!fields.every(x=>x.validity.valid)){fields.forEach((x,i)=>x.value=previous[i]);}else if(frete.every(Boolean)){document.getElementById('mudanca').value='0';}else if(mode){const inputs=[...document.querySelectorAll('#premissas input')];if(mode.selectedIndex===1)inputs[3].value='1';if(mode.selectedIndex===2)inputs[3].value='0';}fields[0].dispatchEvent(new Event('input',{bubbles:true}));})();
