"""Recorte DF + entorno da base aberta de CNPJ da Receita Federal.

Lê os ZIPs mensais (Estabelecimentos, Empresas, Simples) em streaming, sem
descompactar em disco, e grava só o recorte útil num SQLite local.
Cada arquivo processado fica registrado em `checkpoint`: rodar de novo retoma
de onde parou e não relê o que já foi feito.

Uso:  python -m pipeline.rfb_extract <pasta_dos_zips> <saida.sqlite>
Fonte: https://arquivos.receitafederal.gov.br (dados abertos CNPJ, edição 2026-11).
"""
import csv, io, sqlite3, sys, zipfile
from pathlib import Path

csv.field_size_limit(10**7)

# Municípios (código RFB/SIAFI) por UF: DF e entorno goiano (RIDE-DF imediato).
MUNICIPIOS = {
    ('DF', '9701'): 'Brasília',
    ('GO', '9445'): 'Luziânia', ('GO', '1066'): 'Valparaíso de Goiás', ('GO', '1058'): 'Novo Gama',
    ('GO', '0077'): 'Cidade Ocidental', ('GO', '1052'): 'Águas Lindas de Goiás',
    ('GO', '9677'): 'Santo Antônio do Descoberto', ('GO', '9361'): 'Formosa', ('GO', '9595'): 'Planaltina',
    ('GO', '9325'): 'Cristalina', ('GO', '9205'): 'Alexânia', ('GO', '9509'): 'Padre Bernardo',
    ('GO', '0055'): 'Cocalzinho de Goiás',
}

# Prefixos de CNAE (subclasse, 7 dígitos) -> segmento comercial.
SEGMENTOS = {
    '47113': 'Supermercados e hipermercados', '4691': 'Atacadistas e distribuidoras',
    '4639': 'Atacadistas e distribuidoras', '4637': 'Atacadistas e distribuidoras',
    '4635': 'Distribuidoras de bebidas', '4632': 'Atacadistas e distribuidoras', '4634': 'Atacadistas e distribuidoras',
    '4644': 'Distribuidoras farmacêuticas e hospitalares', '4645': 'Distribuidoras farmacêuticas e hospitalares',
    '4646': 'Atacadistas e distribuidoras', '4649': 'Atacadistas e distribuidoras', '4686': 'Atacadistas e distribuidoras',
    '4671': 'Atacado de materiais de construção', '4672': 'Atacado de materiais de construção',
    '4673': 'Atacado de materiais de construção', '4674': 'Atacado de materiais de construção',
    '4679': 'Atacado de materiais de construção', '4681': 'Distribuidoras de combustíveis',
    '4744': 'Lojas de materiais de construção', '4742': 'Lojas de materiais de construção',
    '4930202': 'Transportadoras', '4930203': 'Transportadoras', '4930204': 'Transportadoras', '4930201': 'Transportadoras',
    '4921': 'Transporte de passageiros', '4922': 'Transporte de passageiros', '4929': 'Transporte de passageiros',
    '5211': 'Centros logísticos e armazéns', '5212': 'Centros logísticos e armazéns', '5250': 'Operadores logísticos',
    '5320': 'Operadores logísticos', '8610101': 'Hospitais', '8610102': 'Hospitais',
    '8640': 'Laboratórios e diagnóstico', '8630': 'Clínicas', '5510': 'Hotéis', '5611201': 'Redes de restaurantes',
    '5620': 'Alimentação coletiva', '8513': 'Escolas e faculdades privadas', '8520': 'Escolas e faculdades privadas',
    '8531': 'Escolas e faculdades privadas', '8532': 'Escolas e faculdades privadas', '9313': 'Academias',
    '4120': 'Construtoras', '4211': 'Construtoras', '4221': 'Construtoras', '4292': 'Construtoras', '4299': 'Construtoras',
    '8011': 'Segurança privada', '8012': 'Segurança privada', '8020': 'Segurança privada',
    '8121': 'Facilities e limpeza', '8111': 'Facilities e limpeza', '8112': 'Condomínios', '7820': 'Facilities e limpeza',
    '4511': 'Concessionárias', '4520': 'Oficinas', '4530': 'Autopeças', '4731': 'Postos de combustíveis',
    '4771': 'Redes de farmácias', '4781': 'Redes varejistas', '4753': 'Redes varejistas', '4754': 'Redes varejistas',
    '4755': 'Redes varejistas', '4789': 'Redes varejistas', '6810': 'Shoppings e gestão de imóveis',
    '3511': 'Energia', '3600': 'Saneamento', '3811': 'Gestão de resíduos', '3812': 'Gestão de resíduos',
    '6110': 'Telecomunicações', '6120': 'Telecomunicações', '6190': 'Telecomunicações',
}
# Indústria de transformação (divisões 10 a 33) inteira.
for d in range(10, 34):
    SEGMENTOS.setdefault(f'{d:02d}', 'Indústrias')


def segmento(cnae):
    for n in (7, 5, 4, 2):
        s = SEGMENTOS.get(cnae[:n])
        if s:
            return s
    return None


def rows(zpath, encoding='latin-1'):
    with zipfile.ZipFile(zpath) as z:
        for name in z.namelist():
            with z.open(name) as f:
                yield from csv.reader(io.TextIOWrapper(f, encoding=encoding, newline=''), delimiter=';', quotechar='"')


SCHEMA = '''
CREATE TABLE IF NOT EXISTS checkpoint(step TEXT, file TEXT, PRIMARY KEY(step, file));
CREATE TABLE IF NOT EXISTS est(cnpj TEXT PRIMARY KEY, basico TEXT, matriz INTEGER, fantasia TEXT, inicio TEXT,
  cnae TEXT, cnaes_sec TEXT, segmento TEXT, logradouro TEXT, numero TEXT, complemento TEXT, bairro TEXT, cep TEXT,
  uf TEXT, municipio TEXT, tel1 TEXT, tel2 TEXT, email TEXT);
CREATE INDEX IF NOT EXISTS est_basico ON est(basico);
CREATE TABLE IF NOT EXISTS unidades(basico TEXT, file TEXT, local INTEGER, brasil INTEGER, ufs TEXT, PRIMARY KEY(basico, file));
CREATE TABLE IF NOT EXISTS empresa(basico TEXT PRIMARY KEY, razao TEXT, natureza TEXT, capital REAL, porte TEXT, ente TEXT);
CREATE TABLE IF NOT EXISTS simples(basico TEXT PRIMARY KEY, simples TEXT, mei TEXT);
'''


def done(c, step, file):
    return c.execute('SELECT 1 FROM checkpoint WHERE step=? AND file=?', (step, file)).fetchone() is not None


def mark(c, step, file):
    c.execute('INSERT OR IGNORE INTO checkpoint VALUES(?,?)', (step, file))
    c.commit()


def pass_estab(c, z):
    batch = []
    for r in rows(z):
        if len(r) < 28 or r[5] != '02':
            continue
        mun = MUNICIPIOS.get((r[19], r[20]))
        if not mun:
            continue
        seg = segmento(r[11])
        if not seg:
            continue
        tel = lambda d, t: f'({d}) {t}' if t.strip() else ''
        batch.append((r[0] + r[1] + r[2], r[0], int(r[3] == '1'), r[4].strip(), r[10], r[11], r[12], seg,
                      f'{r[13]} {r[14]}'.strip(), r[15], r[16].strip(), r[17].strip(), r[18], r[19], mun,
                      tel(r[21], r[22]), tel(r[23], r[24]), r[27].strip().lower()))
    c.executemany('INSERT OR REPLACE INTO est VALUES(' + ','.join('?' * 18) + ')', batch)
    return len(batch)


def pass_unidades(c, z, alvo):
    local, brasil, ufs = {}, {}, {}
    for r in rows(z):
        if len(r) < 21 or r[0] not in alvo or r[5] != '02':
            continue
        b = r[0]
        brasil[b] = brasil.get(b, 0) + 1
        ufs.setdefault(b, set()).add(r[19])
        if (r[19], r[20]) in MUNICIPIOS:
            local[b] = local.get(b, 0) + 1
    c.executemany('INSERT OR REPLACE INTO unidades VALUES(?,?,?,?,?)',
                  [(b, Path(z).name, local.get(b, 0), n, ','.join(sorted(ufs[b]))) for b, n in brasil.items()])
    return len(brasil)


def pass_empresas(c, z, alvo):
    out = []
    for r in rows(z):
        if len(r) >= 7 and r[0] in alvo:
            out.append((r[0], r[1].strip(), r[2], float(r[4].replace('.', '').replace(',', '.') or 0), r[5], r[6].strip()))
    c.executemany('INSERT OR REPLACE INTO empresa VALUES(?,?,?,?,?,?)', out)
    return len(out)


def pass_simples(c, z, alvo):
    out = [(r[0], r[1], r[4]) for r in rows(z) if len(r) >= 5 and r[0] in alvo]
    c.executemany('INSERT OR REPLACE INTO simples VALUES(?,?,?)', out)
    return len(out)


def run(src, db):
    src = Path(src)
    c = sqlite3.connect(db)
    c.executescript(SCHEMA)
    est = sorted(src.glob('Estabelecimentos*.zip'))
    for z in est:
        if not done(c, 'est', z.name):
            print('est', z.name, pass_estab(c, z), flush=True)
            mark(c, 'est', z.name)
    if len(est) < 10 or not all(done(c, 'est', z.name) for z in est):
        print('aguardando os 10 arquivos de Estabelecimentos'); return
    alvo = {b for (b,) in c.execute('SELECT DISTINCT basico FROM est')}
    for step, files, fn in (('uni', est, pass_unidades), ('emp', sorted(src.glob('Empresas*.zip')), pass_empresas),
                            ('sim', sorted(src.glob('Simples*.zip')), pass_simples)):
        for z in files:
            if not done(c, step, z.name):
                print(step, z.name, fn(c, z, alvo), flush=True)
                mark(c, step, z.name)
    c.close()


if __name__ == '__main__':
    run(sys.argv[1], sys.argv[2])
