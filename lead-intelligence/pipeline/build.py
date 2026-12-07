"""Gera os entregáveis comerciais a partir do recorte RFB (pipeline.rfb_extract).

Uso: python -m pipeline.build <recorte.sqlite> <pasta_saida>
Sem rede, sem LLM: tudo determinístico e reprodutível a partir do SQLite.
"""
import html, json, re, sqlite3, sys, unicodedata
from datetime import date
from pathlib import Path
from urllib.parse import quote_plus

import xlsxwriter

from . import benchmark as B
from . import contrato as K
from . import fichas as FICHAS
from . import painel as PAINEL
from . import qualify as Q
from .ranking import (FAMILIA, capital_atipico, NOME_DIA, OPORT, PESOS, componentes, dia, dominio, natureza_excluida, nota, regiao)

FONTE_RFB = 'Receita Federal — Dados Abertos CNPJ, edição 2026-11 (arquivos.receitafederal.gov.br)'
HOJE = date.today().isoformat()


def norm(s):
    return re.sub(r'[^A-Z0-9 ]', ' ', unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().upper())


def site_provavel(dom, razao, fantasia):
    """Aceita o domínio do e-mail cadastral só se o nome dele aparece no nome da empresa."""
    if not dom:
        return ''
    raiz = re.sub(r'[^a-z0-9]', '', dom.split('.')[0])
    nome = norm(f'{razao} {fantasia}').replace(' ', '').lower()
    return dom if len(raiz) >= 4 and (raiz in nome or nome[:6] in raiz) else ''


def maps_url(r):
    q = f"{r['logradouro']}, {r['numero']} {r['bairro']}, {r['municipio']} - {r['uf']}, {r['cep']}"
    return 'https://www.google.com/maps/search/?api=1&query=' + quote_plus(q)


def carregar(db):
    c = sqlite3.connect(db)
    c.row_factory = sqlite3.Row
    uni = {}
    for b, loc, br, ufs in c.execute('SELECT basico, SUM(local), SUM(brasil), GROUP_CONCAT(ufs) FROM unidades GROUP BY basico'):
        uni[b] = (loc, br, len(set(','.join([ufs or '']).split(',')) - {''}))
    emp = {r['basico']: r for r in c.execute('SELECT * FROM empresa')}
    sim = {r['basico']: r for r in c.execute('SELECT * FROM simples')}
    por_basico = {}
    for r in c.execute('SELECT * FROM est ORDER BY basico, matriz DESC, cnpj'):
        por_basico.setdefault(r['basico'], []).append(dict(r))
    out = []
    for b, ests in por_basico.items():
        e = emp.get(b)
        if not e or natureza_excluida(e['natureza']):
            continue
        s = sim.get(b)
        if s and s['mei'] == 'S':
            continue
        m = ests[0]  # matriz local se existir, senão a primeira unidade local
        loc, br, nufs = uni.get(b, (len(ests), len(ests), 1))
        reg = regiao(m['uf'], m['municipio'], m['bairro'], m['cep'])
        d = dict(basico=b, cnpj=m['cnpj'], razao=e['razao'], fantasia=m['fantasia'], segmento=m['segmento'], cnae=m['cnae'],
                 natureza=e['natureza'], capital=e['capital'] or 0.0, porte=e['porte'], simples=(s['simples'] if s else 'N'),
                 un_local=loc, un_brasil=br, n_ufs=nufs, matriz_local=bool(m['matriz']), inicio=m['inicio'],
                 endereco=f"{m['logradouro']}, {m['numero']} {m['complemento']}".strip(' ,'), bairro=m['bairro'], cep=m['cep'],
                 uf=m['uf'], municipio=m['municipio'], regiao=reg, dia=dia(reg),
                 telefone=' / '.join(t for t in (m['tel1'], m['tel2']) if t),
                 site=site_provavel(dominio(m['email']), e['razao'], m['fantasia']), maps=maps_url(m))
        d['nota'], d['parciais'] = nota(d)
        d['comp'] = componentes(d)
        out.append(d)
    return out


PORTE = {'01': 'Microempresa', '03': 'Empresa de pequeno porte', '05': 'Demais (médio/grande)', '00': 'Não informado'}


def porte_txt(e):
    p = PORTE.get(e['porte'], 'Não informado')
    f = 'Simples Nacional' if e['simples'] == 'S' else 'fora do Simples'
    alerta = ' — CAPITAL ATÍPICO para 1–2 unidades (holding/SPE?): verificar; nota usa teto de R$ 10 mi' if capital_atipico(e) else ''
    return f"{p} (RFB); capital social R$ {e['capital']:,.0f}; {f}".replace(',', '.') + alerta


def acesso_txt(e):
    a = e['comp']['acessibilidade']
    return 'Alta' if a >= 0.8 else 'Média' if a >= 0.55 else 'Baixa'


def ciclo_txt(e):
    return '30–60 dias' if e['capital'] < 5e6 else '60–90 dias' if e['capital'] < 5e7 else '90–180 dias'


def prob_txt(e):
    f = e['comp']['fechamento']
    return 'Alta' if f >= 0.8 else 'Média' if f >= 0.6 else 'Baixa'


def oport(e):
    return OPORT.get(FAMILIA.get(e['segmento'], 'varejo'), OPORT['varejo'])


def argumento(e):
    nome = e['fantasia'] or e['razao'].title()
    un = f"{e['un_local']} unidades no DF/entorno" if e['un_local'] > 1 else 'operação no DF'
    frentes = oport(e)[1].split(';')[:2]
    trib = ' e revisão do enquadramento tributário' if e['simples'] != 'S' else ' e conferência do Simples/Fator R'
    return (f"{nome}: {un} no segmento {e['segmento'].lower()}. Propor diagnóstico sem custo de "
            f"{frentes[0].strip().lower()}{', ' + frentes[1].strip().lower() if len(frentes) > 1 else ''}{trib}; "
            f"a Automine só recebe se houver economia comprovada.")


def selecionar(empresas):
    # Frente 1: decisão local (matriz no DF/entorno), fora microempresas sem rede.
    elegiveis = [e for e in empresas if e['matriz_local'] and (e['porte'] != '01' or e['un_local'] >= 3) and e['capital'] >= 1e5]
    elegiveis.sort(key=lambda e: (-e['nota'], -e['capital']))
    pres, por_seg = [], {}
    for e in elegiveis:
        if por_seg.get(e['segmento'], 0) >= 15:
            continue
        por_seg[e['segmento']] = por_seg.get(e['segmento'], 0) + 1
        pres.append(e)
        if len(pres) == 100:
            break
    # Frente 2: grandes contas (porte demais + capital ou rede relevante), inclusive redes nacionais com unidades no DF.
    def nota_gc(e):
        c = e['comp']
        return round(100 * (0.50 * c['financeiro'] + 0.20 * c['recorrencia'] + 0.15 * c['fechamento'] + 0.15 * c['acessibilidade']), 1)
    grandes = [e for e in empresas if e['porte'] == '05' and (e['capital'] >= 1e7 or e['un_brasil'] >= 20)]
    for e in grandes:
        e['nota_gc'] = nota_gc(e)
    grandes.sort(key=lambda e: (-e['nota_gc'], -e['capital']))
    gc, por_seg = [], {}
    for e in grandes:
        if por_seg.get(e['segmento'], 0) >= 8:
            continue
        por_seg[e['segmento']] = por_seg.get(e['segmento'], 0) + 1
        gc.append(e)
        if len(gc) == 50:
            break
    return pres, gc


def escolher_visitas(top30, n=15, por_dia=5):
    """Dias de rota em ordem de nota somada (5 melhores de cada dia) entre os 30 melhores, até n visitas."""
    grupos = {}
    for e in top30:
        grupos.setdefault(e['dia'], []).append(e)
    valor = {d: sum(x['nota'] for x in es[:por_dia]) for d, es in grupos.items()}
    escolha = []
    for d in sorted(grupos, key=lambda d: -valor[d]):
        escolha += grupos[d][:por_dia]
        if len(escolha) >= n:
            break
    return sorted(escolha[:n], key=lambda e: (e['dia'], e['regiao'], -e['nota']))


# ----------------------------- XLSX -----------------------------

def _fmt(wb):
    return dict(h=wb.add_format({'bold': 1, 'bg_color': '#1B1530', 'font_color': '#F5D27A', 'text_wrap': 1, 'valign': 'top', 'border': 1}),
                w=wb.add_format({'text_wrap': 1, 'valign': 'top'}), brl=wb.add_format({'num_format': 'R$ #,##0.00', 'valign': 'top'}),
                pct=wb.add_format({'num_format': '0.0%', 'valign': 'top'}), inp=wb.add_format({'bg_color': '#FFF4CC', 'num_format': 'R$ #,##0.00'}),
                n=wb.add_format({'num_format': '0.0', 'valign': 'top'}), link=wb.add_format({'font_color': 'blue', 'underline': 1, 'valign': 'top'}),
                note=wb.add_format({'italic': 1, 'font_color': '#555555', 'text_wrap': 1}))


def _sheet(wb, f, nome, cols, rows, widths=None, nota_topo=None):
    ws = wb.add_worksheet(nome)
    r0 = 0
    if nota_topo:
        ws.merge_range(0, 0, 0, min(len(cols) - 1, 12), nota_topo, f['note'])
        ws.set_row(0, 48)
        r0 = 1
    for j, c in enumerate(cols):
        ws.write(r0, j, c, f['h'])
        ws.set_column(j, j, (widths or {}).get(c, 18))
    for i, row in enumerate(rows, start=r0 + 1):
        for j, v in enumerate(row):
            if isinstance(v, tuple):  # (valor, formato)
                ws.write(i, j, v[0], f[v[1]])
            elif isinstance(v, str) and v.startswith('https://'):
                ws.write_url(i, j, v, f['link'], string='abrir')
            elif isinstance(v, str) and v.startswith('='):
                ws.write_formula(i, j, v)
            else:
                ws.write(i, j, v, f['w'])
    ws.freeze_panes(r0 + 1, 2)
    ws.autofilter(r0, 0, r0 + len(rows), len(cols) - 1)
    return ws


COLS_EMP = ['#', 'Nota (0–100)', 'Empresa (razão social)', 'Nome fantasia', 'CNPJ', 'Segmento', 'CNAE principal', 'Endereço', 'Bairro',
            'Região', 'Município/UF', 'Telefone (cadastro RFB)', 'Site provável (domínio do e-mail cadastral)', 'Unidades DF/entorno',
            'Unidades Brasil', 'UFs', 'Porte e regime (RFB)', 'Despesas típicas do segmento (hipótese)', 'Oportunidades Automine (hipótese)',
            'Acesso ao decisor', 'Probabilidade de fechamento', 'Ciclo provável', 'Argumento comercial', 'Prioridade de visita',
            'Agrupamento geográfico', 'Financeiro (35)', 'Fechamento (30)', 'Acessibilidade (20)', 'Recorrência (15)', 'Mapa',
            'Fonte e data', 'Confiança']
W_EMP = {'Empresa (razão social)': 34, 'Endereço': 34, 'Argumento comercial': 60, 'Despesas típicas do segmento (hipótese)': 40,
         'Oportunidades Automine (hipótese)': 50, 'Porte e regime (RFB)': 34, 'Fonte e data': 30, 'Confiança': 40, 'Agrupamento geográfico': 28}


def linha_emp(i, e, prioridade):
    desp, opp = oport(e)
    return [i, (e['nota'], 'n'), e['razao'], e['fantasia'], fmt_cnpj(e['cnpj']), e['segmento'], e['cnae'], e['endereco'], e['bairro'],
            e['regiao'], f"{e['municipio']}/{e['uf']}", e['telefone'], e['site'], e['un_local'], e['un_brasil'], e['n_ufs'],
            porte_txt(e), desp, opp, acesso_txt(e), prob_txt(e), ciclo_txt(e), argumento(e), prioridade, NOME_DIA[e['dia']],
            e['parciais']['financeiro'], e['parciais']['fechamento'], e['parciais']['acessibilidade'], e['parciais']['recorrencia'],
            e['maps'], f'{FONTE_RFB}; gerado em {HOJE}',
            'Cadastro: alta (RFB). Porte/faturamento: não há faturamento na RFB, porte é proxy (capital social e nº de unidades). '
            'Despesas e oportunidades: hipótese por segmento, a confirmar no diagnóstico. Telefone pode ser do contador.']


def fmt_cnpj(c):
    return f'{c[:2]}.{c[2:5]}.{c[5:8]}/{c[8:12]}-{c[12:]}'


AVISO = ('Fonte: base aberta CNPJ da Receita Federal (edição 2026-11). Nenhum faturamento, contato pessoal ou equipamento foi presumido: '
         'porte = proxy por capital social e unidades; despesas/oportunidades = hipóteses por segmento para o diagnóstico. '
         'Nota 0–100 = financeiro 35% + fechamento 30% + acessibilidade 20% + recorrência 15% (pipeline/ranking.py).')


def xlsx_presencial(path, pres, top30, visitas):
    wb = xlsxwriter.Workbook(path)
    f = _fmt(wb)
    vis = {e['basico'] for e in visitas}
    top = {e['basico'] for e in top30}
    pri = lambda e: 'P1 — visitar' if e['basico'] in vis else 'P2 — top 30' if e['basico'] in top else 'P3 — base'
    _sheet(wb, f, '100 empresas', COLS_EMP, [linha_emp(i, e, pri(e)) for i, e in enumerate(pres, 1)], W_EMP, AVISO)
    _sheet(wb, f, 'Top 30', COLS_EMP, [linha_emp(i, e, pri(e)) for i, e in enumerate(top30, 1)], W_EMP, AVISO)
    _sheet(wb, f, '15 visitas', COLS_EMP, [linha_emp(i, e, pri(e)) for i, e in enumerate(visitas, 1)], W_EMP,
           AVISO + ' Seleção revisada por retorno/hora (aba Reclassificação R-h).')
    if all('q' in e for e in top30):
        vrows = []
        for i, e in enumerate(top30, 1):
            v = e['q']['validacao']
            vrows.append([i, e['razao'], v['nome'], fmt_cnpj(e['cnpj']), v['situacao'], f"{e['endereco']}, {e['bairro']}, {e['municipio']}/{e['uf']}",
                          v['site'] or 'não encontrado', v['contato'], v['autonomia'], v['evidencia'], v['risco'] or '—',
                          v['fontes'].replace(' ; ', '\n') or 'cadastro RFB/BrasilAPI', v['data']])
        _sheet(wb, f, 'Validação top 30', ['#', 'Razão social', 'Nome comercial', 'CNPJ', 'Situação (BrasilAPI)', 'Endereço (RFB)', 'Site',
                                           'Contato institucional', 'Autonomia decisória', 'Evidência de potencial e controle', 'Riscos', 'Fontes', 'Data'],
               vrows, {'Razão social': 30, 'Endereço (RFB)': 34, 'Evidência de potencial e controle': 60, 'Riscos': 45, 'Fontes': 60,
                       'Contato institucional': 30, 'Autonomia decisória': 22},
               'Validação pública de 07/12/2026: situação e telefone pela BrasilAPI (espelho RFB); controle e porte por notícias citadas. '
               'Só dados da empresa (sem sócios ou contatos pessoais). "Não encontrado" = a pesquisa pública não achou.')
        ordem = sorted(top30, key=lambda e: e['q']['posicao'])
        rrows = [[e['q']['posicao'], (e['q']['indice'], 'n'), (e['nota'], 'n'), e['q']['validacao']['nome'], e['segmento'], NOME_DIA[e['dia']],
                  e['q']['validacao']['autonomia'], e['q']['acesso_dono'], e['q']['horas'], e['q']['prazo_meses'], e['q']['dificuldade'],
                  e['q']['prob'], e['q']['potencial'], 'Selecionada' if e['basico'] in vis else e['q']['motivo_fora'],
                  ('', 'inp'), f"=IF(ISNUMBER(O{r}),O{r}*12*2*0.10*0.25*L{r}/I{r},\"\")"]
                 for r, e in ((i + 3, e) for i, e in enumerate(ordem))]
        _sheet(wb, f, 'Reclassificação R-h', ['Posição', 'Índice retorno/hora (0–100)', 'Nota RFB', 'Empresa', 'Segmento', 'Rota', 'Autonomia',
                                              'Acesso a donos/gestores', 'Horas até proposta', 'Prazo comercial (meses)', 'Dificuldade (1–5)',
                                              'Probabilidade relativa', 'Potencial relativo', 'Situação', 'Gasto mensal endereçável (preencher)',
                                              'R$/hora esperado (10% de economia, 24 meses, plano Prata)'], rrows,
               {'Empresa': 30, 'Rota': 34, 'Situação': 34, 'Segmento': 26},
               'Índice = potencial × probabilidade ÷ horas ÷ (1 + 0,1 × prazo), premissas em pipeline/qualify.py. R$/hora só com gasto real: '
               'gasto × 24 meses (cl. 7.2) × 10% (cenário base) × 25% (Prata) × probabilidade ÷ horas.')
    wb.close()


def xlsx_grandes(path, gc):
    wb = xlsxwriter.Workbook(path)
    f = _fmt(wb)
    cols = ['#', 'Nota grandes contas'] + COLS_EMP[1:]
    rows = []
    for i, e in enumerate(gc, 1):
        l = linha_emp(i, e, 'Top 10 — estudo' if i <= 10 else 'Top 20' if i <= 20 else 'Lista')
        rows.append([i, (e['nota_gc'], 'n')] + l[1:])
    aviso = AVISO + ' Nota grandes contas = 50% financeiro + 20% recorrência + 15% fechamento + 15% acessibilidade.'
    _sheet(wb, f, '50 grandes contas', cols, rows, W_EMP, aviso)
    _sheet(wb, f, 'Top 20', cols, rows[:20], W_EMP, aviso)
    # Estudos preliminares das 10 melhores: categorias candidatas e o que pedir no diagnóstico.
    est = []
    cats = {**{h['categoria']: h for h in B.HIPOTESES}}
    for i, e in enumerate(gc[:10], 1):
        fam = FAMILIA.get(e['segmento'], 'varejo')
        for h in B.HIPOTESES:
            if any(s.strip().split(' ')[0] in e['segmento'] for s in h['segmentos'].split(';')) or h['categoria'].startswith('Tributário'):
                est.append([i, e['razao'], e['segmento'], h['categoria'], 'Hipótese (não confirmada)', h['referencia'],
                            h['dado_necessario'], h['fontes']])
        for it in B.ITENS:
            if any(s.strip().split(' ')[0] in e['segmento'] for s in it['segmentos'].split(';')):
                est.append([i, e['razao'], e['segmento'], it['categoria'], 'Hipótese — exige inventário',
                            f"Par de referência: {it['atual']} x {it['alt']} ({it['classificacao']})",
                            'Inventário/NF do item atual, volume anual', it['fontes']])
    _sheet(wb, f, 'Estudos top 10', ['#', 'Empresa', 'Segmento', 'Categoria', 'Status da evidência', 'Referência pública',
                                     'Dado necessário no diagnóstico', 'Fontes'], est,
           {'Empresa': 34, 'Referência pública': 60, 'Dado necessário no diagnóstico': 45, 'Fontes': 50, 'Categoria': 30},
           'Nenhum equipamento ou contrato destas empresas foi identificado em fonte pública: tudo aqui é hipótese de investigação.')
    wb.close()


def xlsx_alternativas(path):
    wb = xlsxwriter.Workbook(path)
    f = _fmt(wb)
    cols = ['Categoria', 'Segmentos-alvo', 'Item de referência', 'Especificação', 'Preço mín. (R$)', 'Preço máx. (R$)', 'Alternativa',
            'Especificação alt.', 'Preço mín. alt. (R$)', 'Preço máx. alt. (R$)', 'Unidade', 'Economia unitária (meio da faixa)',
            'Economia %', 'Classificação', 'Vida útil considerada (anos)', 'Quantidade (preencher)', 'Economia na compra',
            'TCO 1 ano', 'TCO 3 anos', 'TCO 5 anos', 'Riscos e validações', 'Fontes', 'Data da pesquisa', 'Tipo de comparação',
            'Aderência contratual']
    rows = []
    for i, it in enumerate(B.ITENS):
        r = i + 3  # linha Excel (aviso + cabeçalho)
        a_min = it['atual_min'] if it['atual_min'] is not None else ''
        a_max = it['atual_max'] if it['atual_max'] is not None else ''
        eco = f'=IF(AND(ISNUMBER(E{r}),ISNUMBER(F{r})),(E{r}+F{r})/2-(I{r}+J{r})/2,"sem preço de referência")'
        pct = f'=IF(ISNUMBER(L{r}),L{r}/((E{r}+F{r})/2),"")'
        compra = f'=IF(AND(ISNUMBER(L{r}),ISNUMBER(P{r})),L{r}*P{r},"")'
        tco = lambda anos: (f'=IF(AND(ISNUMBER(L{r}),ISNUMBER(P{r})),L{r}*P{r}*ROUNDUP({anos}/O{r},0),"")')
        if it.get('economia_w'):
            compra = f'=IF(ISNUMBER(P{r}),"ver aba Energia LED","")'
            eco, pct = '="energia: ver aba Energia LED"', ''
        rows.append([it['categoria'], it['segmentos'], it['atual'], it['atual_spec'], (a_min, 'brl') if a_min != '' else '',
                     (a_max, 'brl') if a_max != '' else '', it['alt'], it['alt_spec'], (it['alt_min'], 'brl'), (it['alt_max'], 'brl'),
                     it['unidade'], eco, pct, it['classificacao'], it['vida_util_anos'], ('', 'inp'), compra, tco(1), tco(3), tco(5),
                     it['riscos'], it['fontes'].replace(' ; ', '\n'), B.DATA_PESQUISA,
                     {'canal': 'Mesmo item, canal diferente', 'marca': 'Troca de marca/modelo', 'tecnologia': 'Troca de tecnologia'}[it['tipo']],
                     K.texto(K.aderencia_item(it))])
    _sheet(wb, f, 'Benchmark', cols, rows, {'Item de referência': 28, 'Alternativa': 28, 'Riscos e validações': 60, 'Fontes': 60,
                                            'Especificação': 30, 'Especificação alt.': 30, 'Classificação': 28, 'Aderência contratual': 60},
           'Preços à vista observados em lojas públicas em 07/12/2026 (faixa mín–máx). Não descrevem o que uma empresa usa: '
           'servem para cotar no diagnóstico. TCO = economia na compra × reposições no período (só itens com preço dos dois lados). '
           'Células amarelas: preencher.')
    # Energia LED: cálculo parametrizado
    ws = wb.add_worksheet('Energia LED')
    lab = [('Lâmpadas trocadas', 100), ('Horas de uso por dia', 12), ('Dias por mês', 30), ('Redução por lâmpada (W)', 22),
           ('Tarifa R$/kWh (da fatura do cliente)', None), ('Preço LED por unidade (R$)', 25.77), ('Mão de obra por unidade (R$)', None)]
    for i, (k, v) in enumerate(lab):
        ws.write(i, 0, k, f['w'])
        ws.write(i, 1, v if v is not None else '', f['inp'])
    ws.write(8, 0, 'kWh economizados/mês', f['h']); ws.write_formula(8, 1, '=B1*B2*B3*B4/1000')
    ws.write(9, 0, 'Economia mensal (R$)', f['h']); ws.write_formula(9, 1, '=IF(ISNUMBER(B5),B9*B5,"informe a tarifa")', f['brl'])
    ws.write(10, 0, 'Investimento (R$)', f['h']); ws.write_formula(10, 1, '=B1*(B6+N(B7))', f['brl'])
    ws.write(11, 0, 'Payback (meses)', f['h']); ws.write_formula(11, 1, '=IF(ISNUMBER(B10),B11/B10,"")', f['n'])
    for j, anos in enumerate((1, 3, 5)):
        ws.write(12 + j, 0, f'Economia líquida {anos} ano(s) (R$)', f['h'])
        ws.write_formula(12 + j, 1, f'=IF(ISNUMBER(B10),B10*12*{anos}-B11,"")', f['brl'])
    ws.write(16, 0, 'Exemplo com 100 lâmpadas e 12 h/dia; tarifa deixada em branco de propósito (usar a fatura). Redução de 22 W = 40 W − 18 W, '
                    'sem contar perdas do reator (conservador). Preço LED: Philips T8 18 W no Pix, Ponto Frio, 07/12/2026.', f['note'])
    ws.set_column(0, 0, 42); ws.set_column(1, 1, 18)
    # Hipóteses dependentes de dados do cliente
    hrows = [[h['categoria'], h['segmentos'], h['referencia'],
              (h['pct_conservador'], 'pct'), (h['pct_base'], 'pct') if h['pct_base'] is not None else 'sem % público',
              (h['pct_otimista'], 'pct') if h['pct_otimista'] is not None else 'sem % público', h['dado_necessario'],
              h['fontes'].replace(' ; ', '\n')] for h in B.HIPOTESES]
    for row, h in zip(hrows, B.HIPOTESES):
        row.append(K.texto(K.aderencia_hipotese(h)))
    _sheet(wb, f, 'Hipóteses de serviço', ['Categoria', 'Segmentos', 'Referência pública', 'Cenário conservador', 'Cenário base',
                                           'Cenário otimista', 'Dado necessário', 'Fontes', 'Aderência contratual'], hrows,
           {'Referência pública': 70, 'Dado necessário': 50, 'Fontes': 60, 'Categoria': 34},
           'Percentuais de cenário: conservador = 0 (nada garantido); otimista = referência pública citada; base = premissa interna '
           'abaixo da referência. Só viram número depois de ler as faturas/contratos do cliente.')
    _sheet(wb, f, 'Fornecedores', ['Categoria', 'Empresas', 'Tipo', 'Alavanca de negociação (recomendação)'], [list(x) for x in B.FORNECEDORES],
           {'Empresas': 50, 'Alavanca de negociação (recomendação)': 60, 'Categoria': 26},
           'Fabricantes, distribuidores e importadores citados nas fontes do benchmark. Alavanca = recomendação de negociação '
           '(volume, contrato anual, compra direta), não condição já oferecida pelo fornecedor.')
    wb.close()


def xlsx_ranking(path, pres, gc):
    wb = xlsxwriter.Workbook(path)
    f = _fmt(wb)
    # Parâmetros de comissão (planos publicados em automine.com.br)
    ws = wb.add_worksheet('Parâmetros')
    ws.write_row(0, 0, ['Plano', '% da economia realizada (site automine.com.br)'], f['h'])
    for i, (k, v) in enumerate(B.COMISSAO.items(), 1):
        ws.write(i, 0, k); ws.write(i, 1, v, f['pct'])
    ws.write(5, 0, 'Plano usado nos cálculos', f['h']); ws.write(5, 1, 'Prata', f['inp'])
    ws.write_formula(6, 1, '=INDEX(B2:B4,MATCH(B6,A2:A4,0))', f['pct']); ws.write(6, 0, '% aplicado', f['h'])
    ws.write(8, 0, 'Os percentuais vêm da página pública de planos. Se o contrato aprovado for outro, troque aqui: todas as abas recalculam.', f['note'])
    ws.set_column(0, 0, 34); ws.set_column(1, 1, 40)
    cols = ['#', 'Frente', 'Nota', 'Empresa', 'CNPJ', 'Segmento', 'Região', 'Categoria de oportunidade', 'Evidência',
            'Gasto mensal na categoria (preencher no diagnóstico)', '% conservador', '% base', '% otimista',
            'Economia anual conservadora', 'Economia anual base', 'Economia anual otimista', 'Remuneração Automine (base, plano escolhido)',
            'Esforço estimado (h até proposta)', 'Remuneração base por hora', 'Fonte da referência', 'Aderência contratual']
    rows, i = [], 0
    alvo = [('Presencial', e) for e in pres[:30]] + [('Grandes contas', e) for e in gc[:20]]
    for frente, e in alvo:
        horas = e['q']['horas'] if frente == 'Presencial' and 'q' in e else 6 if frente == 'Presencial' else 16
        for h in B.HIPOTESES:
            casa = any(s.strip().split(' ')[0] in e['segmento'] for s in h['segmentos'].split(';')) or h['segmentos'].startswith('Todos')
            if not casa or h['pct_base'] is None:
                continue
            i += 1
            r = i + 2
            rows.append([i, frente, (e['nota_gc'] if frente == 'Grandes contas' else e['nota'], 'n'), e['razao'], fmt_cnpj(e['cnpj']),
                         e['segmento'], e['regiao'], h['categoria'], 'Hipótese — exige faturas/contratos', ('', 'inp'),
                         (h['pct_conservador'], 'pct'), (h['pct_base'], 'pct'), (h['pct_otimista'], 'pct'),
                         f'=IF(ISNUMBER(J{r}),J{r}*12*K{r},"")', f'=IF(ISNUMBER(J{r}),J{r}*12*L{r},"")', f'=IF(ISNUMBER(J{r}),J{r}*12*M{r},"")',
                         f"=IF(ISNUMBER(O{r}),O{r}*Parâmetros!$B$7,\"\")", horas, f'=IF(ISNUMBER(Q{r}),Q{r}/R{r},"")', h['fontes'],
                         K.texto(K.aderencia_hipotese(h))])
    _sheet(wb, f, 'Ranking', cols, rows, {'Empresa': 34, 'Categoria de oportunidade': 34, 'Fonte da referência': 50, 'Aderência contratual': 60},
           'Economia potencial identificada ≠ economia realizada: valores só aparecem quando o gasto real da categoria é preenchido. '
           'Ordene por "Remuneração base por hora" depois do diagnóstico para decidir onde investir horas. Esforço = premissa interna.')
    wb.close()


# ----------------------------- Roteiro e dashboard -----------------------------

def roteiro_md(path, visitas, top30):
    L = [f'# Roteiro de visitas — Automine ({HOJE})', '',
         'Seleção revisada por retorno esperado por hora (pipeline/qualify.py), até 5 visitas por dia, sem contas com risco reputacional '
         'e uma conta por grupo. Endereços do cadastro da Receita Federal: confirme horário e recepção antes de ir. '
         'Links abrem o Google Maps (URL pública, sem chamada de API, custo zero). Fichas individuais em `fichas/`.', '']
    por_dia = {}
    for e in visitas:
        por_dia.setdefault(e['dia'], []).append(e)
    for d, es in sorted(por_dia.items()):
        L += [f'## {NOME_DIA[d]}', '']
        paradas = [quote_plus(f"{e['endereco']}, {e['bairro']}, {e['municipio']} - {e['uf']}") for e in es]
        if len(paradas) >= 2:
            url = ('https://www.google.com/maps/dir/?api=1&origin=' + paradas[0] + '&destination=' + paradas[-1] +
                   ('&waypoints=' + '%7C'.join(paradas[1:-1]) if len(paradas) > 2 else '') + '&travelmode=driving')
            L += [f'[Abrir rota do dia no Google Maps]({url})', '']
        if d == 6 and len({e['municipio'] for e in es}) > 1:
            L += ['> Entorno: municípios distantes entre si — dividir em dois meios-períodos ou agendar por telefone antes.', '']
        L += ['| # | Empresa | Segmento | Região | Endereço | Telefone (RFB) | Nota | Índice R/h | Argumento |',
              '|---|---|---|---|---|---|---|---|---|']
        for i, e in enumerate(es, 1):
            nome = e['fantasia'] or e['razao']
            L.append(f"| {i} | [{nome}]({e['maps']}) | {e['segmento']} | {e['regiao']} | {e['endereco']}, {e['bairro']} | "
                     f"{e['telefone']} | {e['nota']} | {e.get('q', {}).get('indice', '')} | {argumento(e)} |")
        L.append('')
    L += ['## Reserva (top 30 fora do roteiro)', '']
    vis = {e['basico'] for e in visitas}
    for e in top30:
        if e['basico'] not in vis:
            fora = e.get('q', {}).get('motivo_fora', '')
            L.append(f"- {e['fantasia'] or e['razao']} — {e['segmento']}, {e['regiao']} (nota {e['nota']}){' — ' + fora if fora else ''} — [mapa]({e['maps']})")
    Path(path).write_text('\n'.join(L) + '\n', encoding='utf-8')


def dashboard(path, empresas, pres, top30, visitas, gc, metricas):
    def tab(es, nota_key='nota'):
        lin = ''.join(f"<tr><td>{i}</td><td>{html.escape(e['fantasia'] or e['razao'])}<br><small>{html.escape(e['razao'])}</small></td>"
                      f"<td>{html.escape(e['segmento'])}</td><td>{html.escape(e['regiao'])}</td><td class=n>{e[nota_key]}</td>"
                      f"<td class=n>{e['un_local']}/{e['un_brasil']}</td><td>{acesso_txt(e)}</td></tr>" for i, e in enumerate(es, 1))
        return ('<table><thead><tr><th>#</th><th>Empresa</th><th>Segmento</th><th>Região</th><th>Nota</th><th>Unid. DF/BR</th>'
                f'<th>Acesso</th></tr></thead><tbody>{lin}</tbody></table>')

    def barras(cont):
        mx = max(cont.values()) if cont else 1
        return ''.join(f'<div class=bar><span>{html.escape(k)}</span><i style="width:{100 * v / mx:.0f}%"></i><b>{v}</b></div>'
                       for k, v in sorted(cont.items(), key=lambda kv: -kv[1]))
    seg, reg = {}, {}
    for e in pres:
        seg[e['segmento']] = seg.get(e['segmento'], 0) + 1
        reg[e['regiao']] = reg.get(e['regiao'], 0) + 1
    m = metricas
    kpis = ''.join(f'<div class=kpi><b>{v}</b>{k}</div>' for k, v in [
        ('Estabelecimentos no recorte RFB', f"{m['estabelecimentos']:,}".replace(',', '.')),
        ('Empresas avaliadas', f"{m['empresas']:,}".replace(',', '.')), ('Prospecção presencial', len(pres)),
        ('Visitas prioritárias', len(visitas)), ('Dias de rota', len({e['dia'] for e in visitas})), ('Grandes contas', len(gc)), ('Gasto com APIs', 'R$ 0,00')])
    doc = f'''<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Automine — Dashboard comercial</title><style>
:root{{--bg:#0f0b1c;--card:#1b1530;--ink:#efe9ff;--mut:#a79fc2;--gold:#f5c451;--line:#2d2547}}
@media (prefers-color-scheme:light){{:root{{--bg:#f6f4fb;--card:#fff;--ink:#1b1530;--mut:#5b5375;--gold:#a8780a;--line:#e3def0}}}}
body{{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--ink)}}main{{max-width:1180px;margin:auto;padding:24px}}
h1{{margin:.2em 0;font-size:26px}}h2{{font-size:18px;margin:0 0 12px}}small,.mut{{color:var(--mut)}}
.kpis{{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:18px 0}}
.kpi{{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}}.kpi b{{display:block;font-size:24px;color:var(--gold)}}
section{{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:16px 0;overflow:auto}}
.grid{{display:grid;grid-template-columns:1fr 1fr;gap:16px}}@media(max-width:800px){{.grid{{grid-template-columns:1fr}}}}
table{{border-collapse:collapse;width:100%;font-size:13px}}th,td{{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line);vertical-align:top}}
td.n{{text-align:right;font-variant-numeric:tabular-nums}}.bar{{display:grid;grid-template-columns:190px 1fr 36px;gap:8px;align-items:center;font-size:13px;margin:4px 0}}
.bar i{{display:block;height:10px;background:var(--gold);border-radius:4px}}.bar b{{text-align:right}}
</style></head><body><main>
<h1>Automine — Inteligência comercial DF</h1><p class=mut>Base aberta CNPJ da Receita Federal (edição 2026-11), gerado em {HOJE}. Sem faturamento presumido:
porte por capital social e nº de unidades. Nota = financeiro 35% · fechamento 30% · acessibilidade 20% · recorrência 15%.</p>
<div class=kpis>{kpis}</div>
<section><h2>15 visitas prioritárias (retorno por hora, até 5 por dia)</h2>{tab(visitas)}</section>
<div class=grid><section><h2>Prospecção presencial por segmento</h2>{barras(seg)}</section>
<section><h2>Prospecção presencial por região</h2>{barras(reg)}</section></div>
<section><h2>Top 30 — prospecção presencial</h2>{tab(top30)}</section>
<section><h2>Top 20 — grandes contas</h2>{tab(gc[:20], 'nota_gc')}</section>
<section><h2>Painel interativo</h2><p>Filtros, pipeline comercial e acompanhamento das visitas: <a href="painel_comercial.html">painel_comercial.html</a>.
Fichas das 15 contas: <a href="fichas/README.md">fichas/</a>.</p></section>
<section><h2>Como ler</h2><p>Despesas e oportunidades são hipóteses por segmento até o diagnóstico com faturas, notas e contratos.
Economia potencial ≠ economia realizada: as planilhas só calculam valores quando o gasto real é preenchido. Remuneração usa os planos publicados
no site (15/25/30% da economia realizada), parametrizáveis em <code>ranking_oportunidades.xlsx</code>.</p></section>
</main></body></html>'''
    Path(path).write_text(doc, encoding='utf-8')


def run(db, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    empresas = carregar(db)
    pres, gc = selecionar(empresas)
    top30 = pres[:30]
    visitas = Q.reclassificar(top30)[1] if top30 else []
    c = sqlite3.connect(db)
    metricas = dict(estabelecimentos=c.execute('SELECT COUNT(*) FROM est').fetchone()[0], empresas=len(empresas),
                    presencial=len(pres), grandes=len(gc), visitas=len(visitas), gerado=HOJE, gasto_api_brl=0,
                    validadas=sum(1 for e in top30 if e['q']['validacao']['situacao'] == 'ATIVA'),
                    benchmark=len(B.ITENS), benchmark_por_classe={c: sum(1 for i in B.ITENS if i['classificacao'] == c)
                                                                    for c in sorted({i['classificacao'] for i in B.ITENS})},
                    hipoteses_servico=len(B.HIPOTESES), fornecedores=len(B.FORNECEDORES))
    xlsx_presencial(out / 'prospeccao_presencial.xlsx', pres, top30, visitas)
    xlsx_grandes(out / 'grandes_contas.xlsx', gc)
    xlsx_alternativas(out / 'alternativas_economia.xlsx')
    xlsx_ranking(out / 'ranking_oportunidades.xlsx', pres, gc)
    roteiro_md(out / 'roteiro_visitas.md', visitas, top30)
    dashboard(out / 'dashboard_comercial.html', empresas, pres, top30, visitas, gc, metricas)
    nomes = FICHAS.gerar(out / 'fichas', visitas)
    ordem = sorted(top30, key=lambda e: e['q']['posicao'])
    PAINEL.gerar(out / 'painel_comercial.html', ordem, visitas, nomes, HOJE)
    metricas['fichas'] = len(nomes)
    (out / 'metricas.json').write_text(json.dumps(metricas, ensure_ascii=False, indent=1), encoding='utf-8')
    return metricas, pres, gc, visitas


if __name__ == '__main__':
    print(json.dumps(run(sys.argv[1], sys.argv[2])[0], ensure_ascii=False))
