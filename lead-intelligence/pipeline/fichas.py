"""Fichas comerciais individuais das 15 contas selecionadas (markdown), geradas só de dados já registrados.

Nada aqui afirma o que a empresa compra ou gasta: hipóteses vêm do segmento e do benchmark público, e viram número
apenas com os documentos do Anexo II do contrato.
"""
import re, unicodedata
from pathlib import Path

from . import benchmark as B
from . import contrato as K
from .ranking import FAMILIA, NOME_DIA, OPORT

PERGUNTAS = {
    'varejo_alimentar': ['Quantas lojas têm câmaras frias/balcões refrigerados e qual a demanda contratada de energia de cada uma?',
                         'Quais adquirentes (maquininhas) usam, qual a taxa média de débito/crédito e quanto antecipam por mês?',
                         'Compras de embalagens, bobinas e material de limpeza são centralizadas ou por loja?',
                         'Quem decide contratos de CFTV/manutenção e quando vencem?'],
    'distribuicao': ['Quantos veículos próprios, que consumo de diesel por mês e onde abastecem (posto, tanque, cartão frota)?',
                     'Qual o gasto anual com pneus e a política de recapagem? Há controle de custo/km?',
                     'Usam ARLA 32 em galão ou granel? Qual volume mensal?',
                     'Regime tributário atual e como aproveitam créditos de ICMS/PIS/COFINS nas compras?'],
    'logistica': ['Tamanho da frota, idade média e consumo mensal de diesel e ARLA 32?',
                  'Compram pneus, baterias e lubrificantes por contrato ou por cotação avulsa?',
                  'Qual empresa de rastreamento/telemetria, valor por veículo e prazo de fidelidade?',
                  'Há tanque próprio de combustível na garagem?'],
    'industria': ['Estão no mercado livre de energia? Qual a demanda contratada e a modalidade tarifária?',
                  'Qual o gasto anual com EPI e MRO e quem homologa fornecedores?',
                  'Embalagens (caixas, filme stretch, paletes) são compradas por programação ou sob demanda?',
                  'Que contratos de manutenção industrial vencem nos próximos 6 meses?'],
    'saude': ['Qual a demanda contratada de energia e a tarifa (Grupo A/B)? Há geradores e climatização central?',
              'Compras de descartáveis/EPI passam por comitê? Qual o volume mensal de luvas e respiradores?',
              'Contratos de manutenção de equipamentos, vigilância e limpeza: valor e vencimento?',
              'Quantas licenças de software corporativo (e-mail, escritório) e quantas estão ativas de fato?'],
}
GERAIS = ['Quem aprova uma economia em compras/contratos e em quanto tempo?',
          'Há alguma frente (energia, tributário, maquininhas, fornecedores) já revisada nos últimos 12 meses?',
          'Aceitam remuneração só por êxito sobre a economia líquida comprovada?']

GANCHO = {'varejo_alimentar': 'taxas de maquininha/antecipação e energia da refrigeração, comparadas com tabelas públicas',
          'distribuicao': 'custo por km da frota (diesel x ANP, pneus, ARLA 32 a granel) e créditos tributários nas compras',
          'logistica': 'custo por km da frota (diesel x ANP, pneus, baterias, lubrificantes) e contrato de rastreamento',
          'industria': 'energia (mercado livre/demanda) e compras recorrentes de EPI, embalagens e MRO',
          'saude': 'energia e descartáveis/EPI por volume, com comparação de preço nas próprias notas fiscais',
          'servicos': 'EPI, uniformes e frota leve', 'educacao_hotel': 'energia, climatização e licenças de software'}

DOCS_BASE = ['XML das notas de compra dos últimos 6 meses', 'Contas de energia (12 meses)', 'PGDAS ou guias DAS/DARF e regime atual']
DOCS_FAM = {'varejo_alimentar': ['Extrato da maquininha/gateway (3 meses)', 'Extrato bancário (tarifas)'],
            'distribuicao': ['Notas de combustível ou extrato do cartão frota'], 'logistica': ['Notas de combustível ou extrato do cartão frota'],
            'industria': ['Contas de água'], 'saude': ['Conta de telefone/internet', 'Contas de água']}


def _mid(a, b):
    return (a + b) / 2 if a is not None and b is not None else None


def economia_pct(it):
    a, b = _mid(it['atual_min'], it['atual_max']), _mid(it['alt_min'], it['alt_max'])
    return None if not a or b is None else 1 - b / a


def itens_para(e, limite=6):
    seg = e['segmento']
    ok = (B.EQ_COMPROVADA, B.EQ_PROVAVEL, B.SUPERIOR)
    cand = [it for it in B.ITENS if it['classificacao'] in ok and any(s.strip().split(' ')[0] in seg for s in it['segmentos'].split(';'))]
    nivel = {'Alta': 0, 'Média': 1, 'Baixa': 2}
    cand.sort(key=lambda it: (nivel[K.aderencia_item(it)['nivel']], it['classificacao'] != B.EQ_COMPROVADA, -(economia_pct(it) or 0)))
    return cand[:limite]


def hipoteses_para(e):
    return [h for h in B.HIPOTESES if any(s.strip().split(' ')[0] in e['segmento'] for s in h['segmentos'].split(';'))
            or h['segmentos'].startswith('Todos')]


def abordagem(e):
    v, q = e['q']['validacao'], e['q']
    nome = v['nome']
    if v['controle'] == 'local':
        quem = ('pedir reunião com sócio ou diretor financeiro — decisão é local' if q['acesso_dono'] == 'Alta'
                else 'pedir reunião com a diretoria de suprimentos/financeira na sede do DF (grupo grande: chegar com proposta estruturada)')
    elif v['controle'] == 'externo':
        quem = 'usar a unidade local para mapear o decisor no grupo e propor piloto restrito à operação do DF'
    else:
        quem = 'primeiro confirmar por telefone quem decide compras e onde fica a administração'
    gancho = GANCHO.get(FAMILIA.get(e['segmento'], ''), 'compras recorrentes e tributário') + \
        '; diagnóstico sem custo e remuneração só sobre economia líquida comprovada'
    return (f"{nome}: {quem}. Abrir com o que é público ({v['evidencia'].rstrip('.')}). Gancho: {gancho}. "
            f"Contato institucional: {v['contato']}.")


def ficha_md(i, e):
    v, q = e['q']['validacao'], e['q']
    fam = FAMILIA.get(e['segmento'], 'varejo')
    desp, opp = OPORT.get(fam, OPORT['varejo'])
    L = [f"# {i:02d}. {v['nome']}", '',
         f"**Razão social:** {e['razao']} · **CNPJ:** {e['cnpj'][:2]}.{e['cnpj'][2:5]}.{e['cnpj'][5:8]}/{e['cnpj'][8:12]}-{e['cnpj'][12:]}  ",
         f"**Segmento:** {e['segmento']} · **Região:** {e['regiao']} · **Rota:** {NOME_DIA[e['dia']]}  ",
         f"**Endereço (RFB):** {e['endereco']}, {e['bairro']}, {e['municipio']}/{e['uf']} — [mapa]({e['maps']})  ",
         f"**Situação cadastral:** {v['situacao']} ({v['data'] or 'não verificada'}) · **Site:** {v['site'] or 'não encontrado'}  ",
         f"**Contato institucional:** {v['contato']}", '',
         '## Qualificação', '',
         '| Nota RFB | Índice retorno/hora | Horas até proposta | Prazo comercial | Dificuldade (1–5) | Autonomia decisória | Acesso a donos/gestores |',
         '|---|---|---|---|---|---|---|',
         f"| {e['nota']} | {q['indice']} | {q['horas']} h | {q['prazo_meses']:.1f} meses | {q['dificuldade']} | {v['autonomia']} | {q['acesso_dono']} |", '',
         f"**Evidência pública de porte e controle:** {v['evidencia']}  ",
         f"**Riscos/cautelas:** {v['risco'] or 'nenhum encontrado na pesquisa pública'}  ",
         f"**Fontes:** {v['fontes'] or 'apenas cadastro RFB/BrasilAPI'}", '',
         '## Hipóteses de economia (a confirmar com documentos)', '',
         f"Despesas típicas do segmento: {desp}.", '',
         '| Frente | Referência pública | Cenários (cons./base/otim.) | Aderência ao contrato |', '|---|---|---|---|']
    for h in hipoteses_para(e):
        pct = (f"{h['pct_conservador']:.0%} / {h['pct_base']:.0%} / {h['pct_otimista']:.1%}" if h['pct_base'] is not None else 'sem % público')
        L.append(f"| {h['categoria']} | {h['referencia']} | {pct} | {K.texto(K.aderencia_hipotese(h))} |")
    L += ['', '**Itens de compra para levantar no diagnóstico (benchmark público, 07/12/2026):**', '',
          '| Item de referência | Alternativa | Classificação | Diferença de preço (meio da faixa) | Aderência |', '|---|---|---|---|---|']
    for it in itens_para(e):
        p = economia_pct(it)
        L.append(f"| {it['atual']} | {it['alt']} | {it['classificacao']} | {f'{p:.0%}' if p is not None else 'cotar'} | "
                 f"{K.aderencia_item(it)['nivel']} |")
    L += ['', '## Abordagem personalizada', '', abordagem(e), '', f"Frentes a propor: {opp}.", '',
          '## Perguntas para o diagnóstico presencial', '']
    L += [f'{n}. {p}' for n, p in enumerate(PERGUNTAS.get(fam, PERGUNTAS['industria']) + GERAIS, 1)]
    L += ['', '## Documentos a pedir (Anexo II do contrato)', '']
    L += [f'- {d}' for d in DOCS_BASE + DOCS_FAM.get(fam, [])]
    L += ['', '> Economia potencial ≠ economia realizada. A remuneração incide sobre a economia líquida (deduzidos custos de implantação), '
          'por até 24 meses para economia recorrente; crédito tributário só conta quando compensado ou restituído.', '']
    return '\n'.join(L)


def gerar(pasta, selecionadas):
    pasta = Path(pasta)
    pasta.mkdir(parents=True, exist_ok=True)
    for f in pasta.glob('*.md'):
        f.unlink()
    nomes = []
    for i, e in enumerate(selecionadas, 1):
        nome = unicodedata.normalize('NFKD', e['q']['validacao']['nome']).encode('ascii', 'ignore').decode().lower()
        slug = re.sub(r'[^a-z0-9]+', '-', nome).strip('-')[:40]
        p = pasta / f'{i:02d}-{slug}.md'
        p.write_text(ficha_md(i, e), encoding='utf-8')
        nomes.append(p.name)
    idx = ['# Fichas comerciais — 15 contas selecionadas', '', 'Ordem = rota e índice de retorno por hora (pipeline/qualify.py).', '']
    idx += [f'- [{n}]({n})' for n in nomes]
    (pasta / 'README.md').write_text('\n'.join(idx) + '\n', encoding='utf-8')
    return nomes
