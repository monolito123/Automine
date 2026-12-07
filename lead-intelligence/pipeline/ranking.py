"""Classificação determinística (0–100) a partir do recorte RFB.

Pesos do briefing: potencial financeiro 35%, probabilidade de fechamento 30%,
acessibilidade 20%, recorrência 15%. Cada componente vai de 0 a 1.

Os parâmetros por segmento são PREMISSAS do modelo (julgamento comercial sobre
peso de despesas operacionais, aderência às frentes da Automine — logística,
tributário e recursos — e recorrência de compras), não dados das empresas.
Todos os dados da empresa vêm da base aberta da Receita Federal.
"""
import math, re

PESOS = {'financeiro': 35, 'fechamento': 30, 'acessibilidade': 20, 'recorrencia': 15}

# segmento: (intensidade de despesas operacionais, aderência às frentes Automine, recorrência de compras)
PARAM = {
    'Supermercados e hipermercados': (1.0, 1.0, 1.0), 'Atacadistas e distribuidoras': (0.9, 1.0, 1.0),
    'Distribuidoras de bebidas': (0.9, 1.0, 1.0), 'Distribuidoras farmacêuticas e hospitalares': (0.8, 0.9, 1.0),
    'Atacado de materiais de construção': (0.8, 0.9, 0.9), 'Lojas de materiais de construção': (0.7, 0.8, 0.9),
    'Distribuidoras de combustíveis': (0.8, 0.8, 1.0), 'Transportadoras': (1.0, 1.0, 1.0),
    'Operadores logísticos': (0.9, 1.0, 1.0), 'Centros logísticos e armazéns': (0.8, 1.0, 0.9),
    'Transporte de passageiros': (1.0, 0.8, 1.0), 'Indústrias': (1.0, 0.9, 0.9), 'Hospitais': (1.0, 0.8, 1.0),
    'Laboratórios e diagnóstico': (0.8, 0.7, 0.9), 'Clínicas': (0.5, 0.6, 0.7), 'Hotéis': (0.8, 0.7, 0.8),
    'Redes de restaurantes': (0.7, 0.8, 0.9), 'Alimentação coletiva': (0.8, 0.9, 1.0),
    'Escolas e faculdades privadas': (0.6, 0.6, 0.6), 'Academias': (0.5, 0.6, 0.6), 'Construtoras': (0.8, 0.7, 0.7),
    'Segurança privada': (0.7, 0.8, 0.8), 'Facilities e limpeza': (0.8, 0.8, 0.9), 'Condomínios': (0.6, 0.6, 0.8),
    'Concessionárias': (0.6, 0.7, 0.7), 'Oficinas': (0.4, 0.6, 0.7), 'Autopeças': (0.6, 0.7, 0.8),
    'Postos de combustíveis': (0.6, 0.8, 1.0), 'Redes de farmácias': (0.7, 0.9, 1.0), 'Redes varejistas': (0.7, 0.8, 0.8),
    'Shoppings e gestão de imóveis': (0.7, 0.6, 0.8), 'Energia': (0.6, 0.3, 0.6), 'Saneamento': (0.6, 0.3, 0.6),
    'Gestão de resíduos': (0.8, 0.8, 0.9), 'Telecomunicações': (0.6, 0.4, 0.6),
}

# Despesas típicas e frentes Automine por família de segmento (hipóteses para o diagnóstico).
OPORT = {
    'varejo_alimentar': ('Energia (refrigeração), embalagens, perdas, maquininhas, fretes de abastecimento, CFTV',
                         'Energia/mercado livre; taxas de maquininha e antecipação; fretes; créditos de PIS/COFINS e ICMS-ST; CFTV e manutenção'),
    'distribuicao': ('Frota (diesel, pneus, manutenção), armazenagem, embalagens, tributos sobre circulação',
                     'Custo/km da frota e pneus; diesel x média ANP; créditos de ICMS/PIS/COFINS; fretes de terceiros; tarifas bancárias'),
    'logistica': ('Diesel, pneus, manutenção, pedágio, seguros, rastreamento',
                  'Diesel x ANP; recapagem e custo/km; rastreamento/telemetria; créditos tributários; renegociação de seguros'),
    'industria': ('Energia, insumos, manutenção industrial, EPI, embalagens, frete',
                  'Mercado livre de energia; MRO e EPI; embalagens; fretes; créditos tributários'),
    'saude': ('Energia, materiais descartáveis, manutenção de equipamentos, lavanderia, vigilância, TI',
              'Energia; EPI e descartáveis por volume; contratos de manutenção e vigilância; licenças de software'),
    'servicos': ('Folha terceirizada, uniformes, EPI, frota leve, telecom',
                 'Uniformes e EPI; frota e combustível; telecom e licenças; enquadramento tributário'),
    'educacao_hotel': ('Energia, climatização, limpeza, TI, licenças, vigilância',
                       'Energia e climatização; licenças de software; contratos de limpeza/vigilância; tarifas bancárias'),
    'varejo': ('Aluguel, energia, maquininhas, estoque, logística de reposição',
               'Taxas de maquininha e antecipação; energia; fretes; compras de reposição; tributário'),
}
FAMILIA = {
    'Supermercados e hipermercados': 'varejo_alimentar', 'Atacadistas e distribuidoras': 'distribuicao',
    'Distribuidoras de bebidas': 'distribuicao', 'Distribuidoras farmacêuticas e hospitalares': 'distribuicao',
    'Atacado de materiais de construção': 'distribuicao', 'Distribuidoras de combustíveis': 'distribuicao',
    'Transportadoras': 'logistica', 'Operadores logísticos': 'logistica', 'Centros logísticos e armazéns': 'logistica',
    'Transporte de passageiros': 'logistica', 'Indústrias': 'industria', 'Hospitais': 'saude',
    'Laboratórios e diagnóstico': 'saude', 'Clínicas': 'saude', 'Segurança privada': 'servicos',
    'Facilities e limpeza': 'servicos', 'Construtoras': 'servicos', 'Gestão de resíduos': 'servicos',
    'Alimentação coletiva': 'servicos', 'Escolas e faculdades privadas': 'educacao_hotel', 'Hotéis': 'educacao_hotel',
    'Academias': 'educacao_hotel', 'Condomínios': 'educacao_hotel', 'Shoppings e gestão de imóveis': 'educacao_hotel',
}

# Naturezas jurídicas fora do alvo: administração pública (1xxx), estatais (2011, 2038), organismos internacionais (5xxx).
def natureza_excluida(n):
    return n.startswith('1') or n in ('2011', '2038') or n.startswith('5')

S_A_ABERTA = '2046'


def _escala_log(v, lo, hi):
    if not v or v <= lo:
        return 0.0
    return min(1.0, math.log10(v / lo) / math.log10(hi / lo))


def capital_atipico(e):
    """Capital social muito alto com 1 ou 2 unidades costuma ser holding, SPE ou erro de cadastro."""
    return e['capital'] >= 5e8 and e['un_brasil'] <= 2


def capital_util(e):
    return min(e['capital'], 1e7) if capital_atipico(e) else e['capital']


def componentes(e):
    """e: dict com segmento, capital, porte, un_local, un_brasil, n_ufs, matriz_local, simples, natureza."""
    inten, ader, rec = PARAM.get(e['segmento'], (0.5, 0.5, 0.5))
    cap = _escala_log(capital_util(e), 1e5, 1e9)
    uni = _escala_log(max(e['un_brasil'], 1), 1, 200) if e['un_brasil'] > 1 else 0.0
    porte = {'05': 1.0, '03': 0.4, '01': 0.1}.get(e['porte'], 0.3)
    financeiro = 0.40 * cap + 0.25 * uni + 0.15 * porte + 0.20 * inten
    # Fechamento: aderência às frentes, decisão local e regime com espaço tributário.
    local = 1.0 if e['matriz_local'] else 0.3
    regime = 0.5 if e['simples'] == 'S' else 1.0
    nacional = 1.0 if e['n_ufs'] <= 2 else 0.6 if e['n_ufs'] <= 5 else 0.3
    fechamento = 0.45 * ader + 0.25 * local + 0.15 * regime + 0.15 * nacional
    # Acessibilidade: sede no DF/entorno, porte médio (gigantes têm compras centralizadas), sociedade fechada.
    if capital_util(e) >= 5e8 or e['un_brasil'] > 150:
        faixa = 0.3
    elif capital_util(e) >= 5e7 or e['un_brasil'] > 40:
        faixa = 0.7
    elif capital_util(e) >= 5e5:
        faixa = 1.0
    else:
        faixa = 0.6
    acess = 0.5 * local + 0.35 * faixa + 0.15 * (0.3 if e['natureza'] == S_A_ABERTA else 1.0)
    return {'financeiro': financeiro, 'fechamento': fechamento, 'acessibilidade': acess, 'recorrencia': rec}


def nota(e):
    c = componentes(e)
    total = sum(PESOS[k] * c[k] for k in PESOS)
    return round(total, 1), {k: round(v * PESOS[k], 1) for k, v in c.items()}


# --- Região administrativa (DF) a partir de bairro e CEP do cadastro ---
RA_BAIRRO = [
    (r'AGUAS CLARAS|ARNIQUEIRA|ADE AGUAS|AREA DE DESENVOLVIMENTO ECONOMICO', 'Águas Claras'),
    (r'VICENTE PIRES', 'Vicente Pires'), (r'TAGUATINGA|SETOR DE INDUSTRIA.*TAGUATINGA|\bQNL\b|\bQND\b|\bQNA\b', 'Taguatinga'),
    (r'CEILANDIA|SETOR DE INDUSTRIA.*CEI|\bSOL NASCENTE|\bPOR DO SOL', 'Ceilândia'),
    (r'POLO JK|POLO DE DESENVOLVIMENTO JUSCELINO|POLO DE DESENVOLVIMENTO JK', 'Polo JK'),
    (r'SANTA MARIA', 'Santa Maria'), (r'SAMAMBAIA', 'Samambaia'), (r'\bGAMA\b|SETOR INDUSTRIAL.*GAMA', 'Gama'),
    (r'\bSIA\b|SETOR DE INDUSTRIA E ABASTECIMENTO|SETOR DE INDUSTRIAS E ABASTECIMENTO|ZONA INDUSTRIAL.*GUARA|\bSCIA\b|ESTRUTURAL', 'SIA / SCIA'),
    (r'\bSOF\b|SETOR DE OFICINAS', 'SOF Norte / SOF Sul'), (r'\bSAAN\b|ARMAZENAGEM E ABASTECIMENTO', 'SAAN'),
    (r'\bGUARA\b', 'Guará'), (r'NUCLEO BANDEIRANTE|CANDANGOLANDIA', 'Núcleo Bandeirante'),
    (r'RIACHO FUNDO', 'Riacho Fundo'), (r'RECANTO DAS EMAS', 'Recanto das Emas'), (r'SOBRADINHO', 'Sobradinho'),
    (r'PLANALTINA', 'Planaltina-DF'), (r'BRAZLANDIA', 'Brazlândia'), (r'LAGO SUL|JARDIM BOTANICO', 'Lago Sul'),
    (r'LAGO NORTE', 'Lago Norte'), (r'SUDOESTE|OCTOGONAL|CRUZEIRO', 'Sudoeste / Cruzeiro'),
    (r'ASA SUL|ASA NORTE|PLANO PILOTO|ZONA CIVICO|SETOR COMERCIAL|SETOR BANCARIO|SETOR HOTELEIRO|SETOR DE AUTARQUIAS|'
     r'SETOR DE RADIO|SETOR HOSPITALAR|SETOR DE CLUBES|NOROESTE|VILA PLANALTO|BRASILIA', 'Plano Piloto'),
    (r'PARANOA|ITAPOA', 'Paranoá'), (r'SAO SEBASTIAO', 'São Sebastião'),
]
RA_CEP = [  # faixas de CEP dos Correios (prefixo de 5 dígitos), usadas quando o bairro não identifica a RA
    (70000, 70999, 'Plano Piloto'), (71000, 71199, 'Guará'), (71200, 71299, 'SIA / SCIA'),
    (71500, 71599, 'Lago Norte'), (71600, 71699, 'Lago Sul'), (71700, 71799, 'Núcleo Bandeirante'),
    (71800, 71899, 'Riacho Fundo'), (71900, 71999, 'Águas Claras'), (72000, 72199, 'Taguatinga'),
    (72200, 72299, 'Ceilândia'), (72300, 72399, 'Samambaia'), (72400, 72499, 'Gama'), (72500, 72599, 'Santa Maria'),
    (72600, 72699, 'Recanto das Emas'), (72700, 72799, 'Brazlândia'), (73000, 73099, 'Sobradinho'),
    (73300, 73399, 'Planaltina-DF'), (73000, 73999, 'DF — outras RAs'),
]


def regiao(uf, municipio, bairro, cep):
    if uf != 'DF':
        return f'Entorno — {municipio}'
    import unicodedata
    b = unicodedata.normalize('NFKD', bairro or '').encode('ascii', 'ignore').decode().upper()
    for pat, ra in RA_BAIRRO:
        if re.search(pat, b):
            return ra
    try:
        p = int((cep or '0')[:5])
    except ValueError:
        p = 0
    for a, z, ra in RA_CEP:
        if a <= p <= z:
            return ra
    return 'DF — RA a confirmar'


# Agrupamento em dias de visita (rota por proximidade das RAs).
DIA = {
    'SIA / SCIA': 1, 'SOF Norte / SOF Sul': 1, 'Guará': 1, 'Núcleo Bandeirante': 1, 'Riacho Fundo': 1, 'SAAN': 1,
    'Taguatinga': 2, 'Águas Claras': 2, 'Vicente Pires': 2, 'Ceilândia': 2, 'Samambaia': 2, 'Recanto das Emas': 2,
    'Gama': 3, 'Santa Maria': 3, 'Polo JK': 3,
    'Plano Piloto': 4, 'Sudoeste / Cruzeiro': 4, 'Lago Sul': 4, 'Lago Norte': 4, 'Paranoá': 4, 'São Sebastião': 4,
    'Sobradinho': 5, 'Planaltina-DF': 5, 'Brazlândia': 5,
}
NOME_DIA = {1: 'Rota SIA — SIA, SOF, SAAN, Guará, Núcleo Bandeirante, Riacho Fundo',
            2: 'Rota Oeste — Taguatinga, Águas Claras, Vicente Pires, Ceilândia, Samambaia, Recanto das Emas',
            3: 'Rota Sul — Gama, Santa Maria, Polo JK', 4: 'Rota Centro — Plano Piloto e Lagos',
            5: 'Rota Norte — Sobradinho, Planaltina, Brazlândia', 6: 'Rota Entorno (GO)'}


def dia(reg):
    return 6 if reg.startswith('Entorno') else DIA.get(reg, 4)


WEBMAIL = {'gmail.com', 'hotmail.com', 'yahoo.com', 'yahoo.com.br', 'outlook.com', 'live.com', 'bol.com.br', 'uol.com.br',
           'terra.com.br', 'ig.com.br', 'icloud.com', 'globo.com', 'msn.com', 'hotmail.com.br', 'outlook.com.br'}


def dominio(email):
    """Domínio próprio do e-mail cadastral (candidato a site). Webmail e escritórios contábeis não servem."""
    if '@' not in (email or ''):
        return ''
    d = email.split('@', 1)[1].strip().lower()
    if d in WEBMAIL or re.search(r'contab|contador|escritorio|assessoria|cont\.|fiscal', d):
        return ''
    return d
