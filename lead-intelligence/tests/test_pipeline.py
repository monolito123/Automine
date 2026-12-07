"""Testes do pipeline RFB -> ranking -> entregáveis, com ZIPs sintéticos no layout da Receita."""
import io, json, sqlite3, zipfile
from pathlib import Path

import openpyxl
import pytest

from pipeline import rfb_extract, build, ranking, benchmark, contrato, qualify, painel, validacao_top30
import core


def est_row(basico, ordem, matriz, fantasia, cnae, bairro, cep, uf='DF', mun='9701', sit='02', email=''):
    r = [basico, ordem, '00', matriz, fantasia, sit, '20200101', '00', '', '', '20100101', cnae, '', 'RUA', 'A', '1', '',
         bairro, cep, uf, mun, '61', '33330000', '', '', '', '', email, '', '']
    return ';'.join(f'"{x}"' for x in r)


def zipcsv(path, name, lines):
    with zipfile.ZipFile(path, 'w') as z:
        z.writestr(name, ('\n'.join(lines) + '\n').encode('latin-1'))


@pytest.fixture
def base(tmp_path):
    src = tmp_path / 'rfb'
    src.mkdir()
    est = [
        est_row('11111111', '0001', '1', 'SUPER UM', '4711302', 'TAGUATINGA NORTE', '72000000', email='compras@superum.com.br'),
        est_row('11111111', '0002', '2', 'SUPER UM 2', '4711302', 'CEILANDIA', '72200000'),
        est_row('11111111', '0003', '2', 'SUPER UM SP', '4711302', 'CENTRO', '01000000', uf='SP', mun='7107'),
        est_row('22222222', '0001', '1', 'TRANS DOIS', '4930202', 'SETOR DE INDUSTRIA E ABASTECIMENTO', '71200000', email='x@gmail.com'),
        est_row('33333333', '0001', '1', 'PADARIA', '1091102', 'GAMA', '72400000'),
        est_row('44444444', '0001', '1', 'INATIVA', '4711302', 'GUARA', '71000000', sit='08'),
        est_row('55555555', '0001', '1', 'ORGAO', '8610101', 'ASA SUL', '70000000'),
        est_row('66666666', '0001', '1', 'LUZIANIA ATAC', '4691500', 'CENTRO', '72800000', uf='GO', mun='9445'),
        est_row('77777777', '0001', '1', 'BANCA', '4761003', 'ASA NORTE', '70700000'),  # CNAE fora do alvo
    ]
    for i in range(10):
        zipcsv(src / f'Estabelecimentos{i}.zip', 'E.ESTABELE', est if i == 0 else [])
    emp = ['"11111111";"SUPER UM LTDA";"2062";"49";"50000000,00";"05";""',
           '"22222222";"TRANS DOIS LTDA";"2062";"49";"2000000,00";"05";""',
           '"33333333";"PADARIA ME";"2135";"50";"10000,00";"01";""',
           '"55555555";"SECRETARIA";"1031";"05";"0,00";"05";""',
           '"66666666";"LUZIANIA ATACADO LTDA";"2062";"49";"800000,00";"03";""']
    zipcsv(src / 'Empresas0.zip', 'K.EMPRECSV', emp)
    zipcsv(src / 'Simples.zip', 'S.SIMPLES', ['"66666666";"S";"20100101";"00000000";"N";"";""'])
    db = tmp_path / 'r.sqlite'
    rfb_extract.run(src, db)
    return db, tmp_path


def test_extracao_filtra_e_conta_unidades(base):
    db, _ = base
    c = sqlite3.connect(db)
    nomes = {r[0] for r in c.execute('SELECT fantasia FROM est')}
    assert nomes == {'SUPER UM', 'SUPER UM 2', 'TRANS DOIS', 'PADARIA', 'ORGAO', 'LUZIANIA ATAC'}  # sem inativa, SP, fora do CNAE
    loc, br = c.execute("SELECT SUM(local), SUM(brasil) FROM unidades WHERE basico='11111111'").fetchone()
    assert (loc, br) == (2, 3)
    assert c.execute("SELECT capital FROM empresa WHERE basico='11111111'").fetchone()[0] == 50_000_000.0
    # rodar de novo não reprocessa (checkpoint)
    n = c.execute('SELECT COUNT(*) FROM checkpoint').fetchone()[0]
    rfb_extract.run(Path(db).parent / 'rfb', db)
    assert c.execute('SELECT COUNT(*) FROM checkpoint').fetchone()[0] == n


def test_extracao_espera_todos_os_arquivos(tmp_path):
    src = tmp_path / 'rfb'
    src.mkdir()
    zipcsv(src / 'Estabelecimentos0.zip', 'E', [est_row('11111111', '0001', '1', 'X', '4711302', 'GAMA', '72400000')])
    rfb_extract.run(src, tmp_path / 'r.sqlite')
    c = sqlite3.connect(tmp_path / 'r.sqlite')
    assert c.execute('SELECT COUNT(*) FROM unidades').fetchone()[0] == 0


def test_regiao_e_dominio():
    assert ranking.regiao('DF', 'Brasília', 'TAGUATINGA NORTE', '72000000') == 'Taguatinga'
    assert ranking.regiao('DF', 'Brasília', 'SETOR DE INDUSTRIA E ABASTECIMENTO', '71200000') == 'SIA / SCIA'
    assert ranking.regiao('DF', 'Brasília', '', '72400010') == 'Gama'
    assert ranking.regiao('GO', 'Luziânia', 'CENTRO', '72800000') == 'Entorno — Luziânia'
    assert ranking.dominio('a@gmail.com') == '' and ranking.dominio('a@contabilxyz.com.br') == ''
    assert build.site_provavel('superum.com.br', 'SUPER UM LTDA', '') == 'superum.com.br'
    assert build.site_provavel('outra.com.br', 'SUPER UM LTDA', '') == ''


def test_nota_respeita_pesos():
    e = dict(segmento='Supermercados e hipermercados', capital=1e9, porte='05', un_local=50, un_brasil=200, n_ufs=1,
             matriz_local=True, simples='N', natureza='2062')
    total, parc = ranking.nota(e)
    assert 0 <= total <= 100 and set(parc) == set(ranking.PESOS)
    assert all(parc[k] <= ranking.PESOS[k] for k in parc)
    menor = dict(e, capital=2e5, un_brasil=1, un_local=1, porte='03', simples='S')
    assert ranking.nota(menor)[0] < total


def test_build_gera_entregaveis(base):
    db, tmp = base
    out = tmp / 'out'
    m, pres, gc, vis = build.run(db, out)
    for f in ('prospeccao_presencial.xlsx', 'grandes_contas.xlsx', 'alternativas_economia.xlsx', 'ranking_oportunidades.xlsx',
              'roteiro_visitas.md', 'dashboard_comercial.html', 'metricas.json'):
        assert (out / f).exists(), f
    razoes = [e['razao'] for e in pres]
    assert 'SECRETARIA' not in razoes  # administração pública fora
    assert 'PADARIA ME' not in razoes  # microempresa sem rede
    assert razoes[0] == 'SUPER UM LTDA'
    assert pres[0]['site'] == 'superum.com.br' and pres[0]['un_local'] == 2
    assert json.loads((out / 'metricas.json').read_text())['gasto_api_brl'] == 0
    wb = openpyxl.load_workbook(out / 'prospeccao_presencial.xlsx')
    assert wb.sheetnames == ['100 empresas', 'Top 30', '15 visitas', 'Validação top 30', 'Reclassificação R-h']
    assert '<script' not in (out / 'dashboard_comercial.html').read_text()
    # empresas sem validação pública ficam "a confirmar", nunca com dados inventados
    assert all(e['q']['validacao']['situacao'] == 'não verificada' for e in pres[:30])
    assert len(list((out / 'fichas').glob('0*.md'))) == len(vis) == m['fichas']
    assert (out / 'painel_comercial.html').exists()
    assert 'Fornecedores' in openpyxl.load_workbook(out / 'alternativas_economia.xlsx').sheetnames


def test_capital_atipico_nao_infla_nota():
    base = dict(segmento='Atacadistas e distribuidoras', porte='05', un_local=1, un_brasil=1, n_ufs=1, matriz_local=True,
                simples='N', natureza='2062')
    assert ranking.nota(dict(base, capital=1e10))[0] == ranking.nota(dict(base, capital=1e7))[0]


def test_visitas_ate_cinco_por_dia():
    es = [dict(basico=str(i), dia=1 + i % 4, regiao='X', nota=90 - i) for i in range(30)]
    vis = build.escolher_visitas(es)
    assert len(vis) == 15 and all(sum(1 for v in vis if v['dia'] == d) <= 5 for d in (1, 2, 3, 4))


def test_benchmark_50_comparacoes_com_fonte():
    assert len(benchmark.ITENS) == 50
    for it in benchmark.ITENS:
        assert it['fontes'].startswith('https://'), it['atual']
        assert it['tipo'] in ('canal', 'marca', 'tecnologia') and it['frente'] in contrato.FRENTES
        # equivalência comprovada só quando é o mesmo item/especificação normatizada, nunca troca de tecnologia
        if it['classificacao'] == benchmark.EQ_COMPROVADA:
            assert it['tipo'] in ('canal', 'marca')
        for a, b in (('atual_min', 'atual_max'), ('alt_min', 'alt_max')):
            assert (it[a] is None) == (it[b] is None) and (it[a] is None or it[a] <= it[b])


def test_aderencia_contratual():
    assert {contrato.aderencia_item(it)['nivel'] for it in benchmark.ITENS} <= {'Alta', 'Média', 'Baixa'}
    for h in benchmark.HIPOTESES:
        assert contrato.aderencia_hipotese(h)['nivel'] in ('Alta', 'Média', 'Baixa')
    assert contrato.FRENTES['servico_sem_doc'][0] == 'Baixa'


def _e(cnpj, nota, fech, fin, capital=1e6, dia=1, un_brasil=3, tel=''):
    return dict(cnpj=cnpj, nota=nota, capital=capital, dia=dia, un_brasil=un_brasil, telefone=tel or cnpj, razao=cnpj, fantasia='',
                comp=dict(fechamento=fech, financeiro=fin, recorrencia=1.0, acessibilidade=1.0))


def test_reclassificacao_prioriza_decisao_local_e_exclui_risco():
    local, externo, cascol = '08616988000120', '00447821000170', '00306597000105'  # Superbom, Drogaria Rosário, Cascol
    es = [_e(externo, 95, 0.9, 1.0), _e(local, 80, 0.9, 0.9), _e(cascol, 99, 1.0, 1.0)]
    ordem, sel = qualify.reclassificar(es, n=3)
    assert ordem[0]['cnpj'] == local                     # decisão local vence nota maior com decisão fora do DF
    assert cascol not in {e['cnpj'] for e in sel}        # risco reputacional fica fora do roteiro
    assert ordem[0]['q']['horas'] < next(e for e in ordem if e['cnpj'] == externo)['q']['horas']
    assert max(e['q']['indice'] for e in ordem) == 100


def test_reclassificacao_um_por_grupo_e_cinco_por_dia():
    es = [_e(f'{i:014d}', 90 - i, 0.9, 0.9, dia=1, tel='6100000000' if i < 2 else '') for i in range(8)]
    _, sel = qualify.reclassificar(es, n=15)
    assert len(sel) == 5                                  # dia único: no máximo 5
    assert sum(1 for e in sel if e['telefone'] == '6100000000') == 1


def test_painel_usa_etapas_do_core_e_validacao_sem_pessoas():
    assert painel.STAGES == core.STAGES
    assert len(validacao_top30.V) == 30
    for v in validacao_top30.V.values():
        assert v['controle'] in validacao_top30.AUTONOMIA and 'cadastro' in v['contato']
