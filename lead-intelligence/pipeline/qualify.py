"""Reclassificação das 30 finalistas por retorno esperado por hora de prospecção.

Determinístico, sem rede. Entradas: nota/componentes do ranking (RFB) + validação pública (validacao_top30).
Premissas (ajustáveis aqui e na planilha):
- horas até a proposta: 6 h base (preparo 1 h, visita 2 h, diagnóstico 3 h); +4 h decisão fora do DF (escalar à matriz);
  +2 h controle não confirmado (descobrir o decisor); +4 h conta grande (>50 unidades no Brasil ou capital ≥ R$ 100 mi:
  suprimentos estruturado); +2 h risco que pede checagem de compliance.
- prazo comercial (meses): 1,5 / 2,5 / 4 por faixa de capital; +2 decisão externa; +1 controle a confirmar; +1 conselho/concessão/comitê.
- probabilidade relativa = componente fechamento × fator de autonomia (local 1,0; a confirmar 0,75; externo 0,4) × 0,5 se risco reputacional.
- índice = potencial × probabilidade ÷ horas ÷ (1 + 0,1 × prazo), normalizado para 0–100 (o maior = 100).
O índice ordena onde investir horas; não é previsão de receita. O valor em R$/h só aparece na planilha quando o gasto real é preenchido.
"""
from . import validacao_top30 as VAL

FATOR_AUTONOMIA = {'local': 1.0, 'indefinido': 0.75, 'externo': 0.4}
REPUTACIONAL = ('CADE', 'CPI', 'TCU')
LENTO = ('conselho', 'Concessão', 'comitê', 'assembleia')


def avaliar(e):
    v = VAL.get(e['cnpj']) or dict(nome=e['fantasia'] or e['razao'], controle='indefinido', site='', contato=e.get('telefone', ''),
                                    evidencia='Sem validação pública registrada.', risco='', fontes='', autonomia=VAL.AUTONOMIA['indefinido'],
                                    situacao='não verificada', data='')
    c = e['comp']
    grande = e['un_brasil'] > 50 or e['capital'] >= 1e8
    reput = any(k in v['risco'] for k in REPUTACIONAL)
    horas = 6 + {'externo': 4, 'indefinido': 2}.get(v['controle'], 0) + (4 if grande else 0) + (2 if v['risco'] else 0)
    prazo = (1.5 if e['capital'] < 5e6 else 2.5 if e['capital'] < 5e7 else 4.0) + {'externo': 2, 'indefinido': 1}.get(v['controle'], 0) \
        + (1 if any(k.lower() in v['risco'].lower() for k in LENTO) else 0)
    prob = c['fechamento'] * FATOR_AUTONOMIA[v['controle']] * (0.5 if reput else 1.0)
    potencial = c['financeiro'] * (0.7 + 0.3 * c['recorrencia'])
    dificuldade = 1 + round((1 - c['fechamento']) * 2) + (v['controle'] == 'externo') + bool(v['risco']) + grande
    acesso_dono = ('Alta' if v['controle'] == 'local' and not grande else 'Média' if v['controle'] == 'local'
                   else 'A confirmar' if v['controle'] == 'indefinido' else 'Baixa')
    return dict(validacao=v, horas=horas, prazo_meses=prazo, prob=round(prob, 3), potencial=round(potencial, 3),
                dificuldade=min(5, dificuldade), acesso_dono=acesso_dono, reputacional=reput, grande=grande,
                bruto=potencial * prob / horas / (1 + 0.1 * prazo))


def grupo(e):
    """Contas do mesmo grupo (mesmo telefone cadastral) contam como uma abordagem só."""
    return (e['telefone'] or e['cnpj']).split(' / ')[0]


def reclassificar(top30, n=15, por_dia=5):
    for e in top30:
        e['q'] = avaliar(e)
    mx = max(e['q']['bruto'] for e in top30) or 1
    for e in top30:
        e['q']['indice'] = round(100 * e['q']['bruto'] / mx, 1)
    ordem = sorted(top30, key=lambda e: (-e['q']['indice'], -e['nota']))
    for i, e in enumerate(ordem, 1):
        e['q']['posicao'] = i
    escolha, dias, grupos = [], {}, set()
    for e in ordem:
        if e['q']['reputacional'] or grupo(e) in grupos or dias.get(e['dia'], 0) >= por_dia:
            continue
        escolha.append(e)
        grupos.add(grupo(e))
        dias[e['dia']] = dias.get(e['dia'], 0) + 1
        if len(escolha) == n:
            break
    for e in ordem:
        q = e['q']
        q['motivo_fora'] = ('' if e in escolha else 'Risco reputacional — avaliar com o jurídico' if q['reputacional']
                            else 'Mesmo grupo de outra conta selecionada' if any(grupo(x) == grupo(e) for x in escolha)
                            else 'Rota do dia já com 5 visitas' if dias.get(e['dia'], 0) >= por_dia else 'Índice abaixo do corte')
    return ordem, sorted(escolha, key=lambda e: (e['dia'], -e['q']['indice']))
