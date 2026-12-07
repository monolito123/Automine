"""Validação das 30 finalistas presenciais (pesquisa pública de 07/12/2026).

Cada registro junta:
- situação cadastral e telefone da empresa: BrasilAPI (espelho da RFB), consulta de 07/12/2026, cache em data/brasilapi_top30.json;
- controle/autonomia decisória, site e evidências de porte: notícias e páginas públicas citadas em `fontes`.

Regras: só dados da EMPRESA (sem sócios, sem contatos pessoais — LGPD). "Não encontrado" quer dizer que a
pesquisa pública não achou, não que não exista. Nenhum faturamento foi estimado: só o que a fonte publicou.

controle:  'local'   = grupo com sede e decisão no DF/entorno (família/sócios locais ou cooperativa)
           'externo' = controle ou decisão de compras fora do DF (grupo nacional/estrangeiro, fundo)
           'indefinido' = a pesquisa não permitiu afirmar
risco: fato público que pede cautela comercial ou de compliance antes da abordagem.
"""
DATA_VALIDACAO = '2026-12-07'
FONTE_CADASTRO = 'BrasilAPI /cnpj/v1 (espelho RFB), consulta 07/12/2026'

V = {
    '08616988000120': dict(nome='Superbom Supermercado', controle='local', site='',
        contato='(61) 3084-1100 (cadastro); loja Samambaia (61) 3358-2728 (diretório)',
        evidencia='Rede de supermercados do DF iniciada em 1999 em Samambaia; várias lojas listadas em diretórios. Sem site oficial encontrado.',
        risco='', fontes='https://www.benditoguia.com.br/empresa/superbom-supermercado-samambaia-brasilia ; '
                         'https://www.tiendeo.com.br/Lojas/brasilia/superbom-supermercado-qi-bloco-a/207481'),
    '17457404000101': dict(nome='Atacadão Dia a Dia', controle='local', site='',
        contato='(61) 3562-3354 / (61) 8167-9990 (cadastro)',
        evidencia='Grupo familiar do DF (não é o Atacadão do Carrefour); faturamento publicado de ~R$ 6,6 bi (2025), mais de 30 lojas em 4 UFs + DF.',
        risco='Porte grande: decisão de compras centralizada em diretoria; ciclo mais longo que o de um supermercado de bairro.',
        fontes='https://www.correio24horas.com.br/economia/da-pequena-mercearia-de-bairro-ao-atacarejo-de-r-66-bilhoes-com-lojas-em-salvador-0926 ; '
               'https://gironews.com/atacado-cash-carry/dia-a-dia-atacadista-chega-a-37-lojas-com-inauguracao-no-distrito-federal/'),
    '29761779000140': dict(nome='Melhor Atacadista', controle='indefinido', site='', contato='(61) 3130-5140 (cadastro)',
        evidencia='Só dados cadastrais encontrados (matriz em Luziânia-GO). Sem notícia ou site.', risco='',
        fontes='https://cnpja.com/municipality/5212501'),
    '00447821000170': dict(nome='Drogaria Rosário', controle='externo', site='https://ri.profarma.com.br',
        contato='(21) 4009-0200 (cadastro, DDD do RJ — sede do grupo)',
        evidencia='Rede de origem brasiliense comprada pela Profarma (sede no Rio de Janeiro); compras e contratos centralizados no grupo.',
        risco='Decisão fora do DF: abordagem local tende a ser encaminhada à matriz.',
        fontes='https://monitormercantil.com.br/profarma-compra-rede-rosario-e-dobra-plataforma-de-varejo/ ; '
               'https://investnews.com.br/negocios/familia-eleva-fatia-profarma-drogarias/'),
    '00057240000122': dict(nome='Ciplan', controle='externo', site='https://www.vicat.com',
        contato='(61) 3487-9144 (cadastro)',
        evidencia='Cimenteira com fábrica em Sobradinho; controle do grupo francês Vicat (participação majoritária); comprou a Realmix em 2025.',
        risco='Compras corporativas sob política do grupo estrangeiro: ciclo longo, homologação de fornecedores.',
        fontes='https://globalcement.com/news/item/8657-vicat-completes-purchase-of-majority-stake-in-ciplan ; '
               'https://www.vicat.com/news/ciplan-completes-acquisition-realmix'),
    '07738069000166': dict(nome='Super Adega', controle='local', site='site próprio com loja on-line (endereço a confirmar)',
        contato='(61) 3771-4740 (cadastro)',
        evidencia='Rede atacadista de bebidas e alimentos do DF com sede no SIA; 7ª loja inaugurada (Gama).',
        risco='', fontes='https://gironews.com/atacado-cash-carry/atacadista-super-adega-inaugura-setima-loja-no-distrito-federal/ ; '
                         'https://jornaldebrasilia.com.br/brasilia/super-adega-inaugura-unidade-no-gama/'),
    '00649756000166': dict(nome='HOB Brasília', controle='indefinido', site='', contato='(61) 3442-4000 (cadastro)',
        evidencia='Hospital oftalmológico ativo; não foi possível confirmar controle por grupo (Vision One não lista o HOB nas fontes lidas).',
        risco='', fontes='https://monitorcnpj.com.br/cnpj/00649756000166/'),
    '21333974000167': dict(nome='Bellavia Supermercado (SIC Comercial)', controle='indefinido', site='',
        contato='(61) 3025-7777 (cadastro)', evidencia='Nenhuma notícia ou site encontrado além do cadastro.', risco='', fontes=''),
    '08482850000185': dict(nome='Disdal Distribuidora', controle='local', site='', contato='(61) 3039-9900 (cadastro)',
        evidencia='Distribuidor B2B com sede em Santa Maria-DF (DF-290), fundado em 2006, filiais em GO/RO/AC; '
                  'distribui marcas como Red Bull, Kraft Heinz, Mondelez e PepsiCo.',
        risco='', fontes='https://cnpja.com/office/08482850000185 ; https://blogs.correiobraziliense.com.br/marcas-e-negocios/?p=948'),
    '37621414000148': dict(nome='Cereais Sul', controle='indefinido', site='', contato='(61) 3642-2005 (cadastro)',
        evidencia='Só cadastro (Formosa-GO). Diretório lista empresa de cereais no setor industrial de Formosa (não confirmado que seja a mesma).',
        risco='', fontes='https://www.guiatelefone.com/empresas/formosa-go/bairro/setor-industrial-i/alimentacao-saudavel/cereais'),
    '01627142000146': dict(nome='BsBus Mobilidade (Expresso São José)', controle='local', site='https://bsbusmobilidade.com.br',
        contato='(61) 3363-4333 (cadastro)',
        evidencia='Concessionária do transporte coletivo do DF; frota de 473 ônibus novos anunciada em 2024; programa de compliance publicado.',
        risco='Concessão pública: compras sujeitas a regras do contrato e compliance; decisão de frota/diesel em diretoria.',
        fontes='https://mecanicaonline.com.br/2024/01/bsbus-inicia-nova-era-no-transporte-coletivo-de-brasilia-com-473-onibus-urbanos-mercedes-benz-of-1721/ ; '
               'https://bsbusmobilidade.com.br/compliance/POLITICA_ANTICORRUPCAO.pdf'),
    '05830982000162': dict(nome='Viação Pioneira', controle='indefinido', site='', contato='(61) 2106-9433 / (61) 2106-9400 (cadastro)',
        evidencia='Concessionária do transporte coletivo do DF; informação de controle inconsistente entre fontes.',
        risco='Concessão pública: compliance e regras de compra.', fontes='https://jornaldebrasilia.com.br/brasilia-65-anos/tradicao-que-move-a-capital-do-pais/'),
    '37098480000185': dict(nome='UTB União Transporte Brasília', controle='local', site='', contato='(61) 3968-9311 (cadastro)',
        evidencia='Operadora de linhas DF–entorno com autorizações da AGR-GO; compras de frota noticiadas (26 ônibus em 2021).',
        risco='', fontes='https://goias.gov.br/agr/utb-uniao-transporte-brasilia-ltda/ ; '
                         'https://diariodotransporte.com.br/2021/06/14/uniao-transporte-brasilia-adquire-26-onibus-mercedes-benz-para-renovacao-de-frota/'),
    '01612795000151': dict(nome='Brasal Refrigerantes', controle='local', site='https://www.brasal.com.br',
        contato='(61) 3356-9999 / (61) 3356-4030 (cadastro)',
        evidencia='Fabricante do Sistema Coca-Cola, do Grupo Brasal (sede em Brasília); fábricas em Taguatinga e Luziânia.',
        risco='Insumos principais e marca seguem padrões do Sistema Coca-Cola: foco em despesas indiretas (energia, frota, facilities).',
        fontes='https://www.coca-cola.com/br/pt/about-us/history/nossos-fabricantes ; '
               'https://blogs.correiobraziliense.com.br/marcas-e-negocios/2022/11/26/expansao-com-foco-nas-pessoas-e-a-base-do-maior-grupo-empresarial-do-df/'),
    '00736546000105': dict(nome='Indústrias Rossi', controle='indefinido', site='', contato='(11) 4674-8000 (cadastro, DDD de SP)',
        evidencia='Metalurgia/eletromecânica na ADE Águas Claras (vagas de automação e injeção). Capital social atípico (alerta do ranking).',
        risco='Telefone de SP sugere administração fora do DF; confirmar antes de visitar.',
        fontes='https://br.indeed.com/cmp/Industrias-Rossi ; '
               'https://www.telelistas.net/locais/df/brasilia/esquadrias/bu-5731937/metalurgia+rossi+em+area+de+desenvolvimento+economico+aguas+claras'),
    '00025841000153': dict(nome='Hospital Santa Lúcia', controle='local', site='', contato='(61) 3445-0000 (cadastro)',
        evidencia='Grupo Santa, sede em Brasília, 8 hospitais; família fundadora com 80% e Bradesco (Atlântica) com 20% desde 2023.',
        risco='Compras hospitalares com comitês técnicos; ciclo longo.',
        fontes='https://investnews.com.br/negocios/bradesco-anuncia-aquisicao-de-20-do-hospital-santa-lucia-por-controlada/ ; '
               'https://www.correiobraziliense.com.br/economia/2023/08/amp/5117434-grupo-santa-amplia-negocios-e-foca-em-alta-complexidade.html'),
    '00718528000109': dict(nome='Sabin', controle='local', site='https://www.sabin.com.br', contato='(61) 3329-8000 (cadastro)',
        evidencia='Fundado em Brasília, capital fechado sob controle das fundadoras; mais de 360 unidades; receita ~R$ 1,75 bi (2024).',
        risco='Escala nacional: suprimentos centralizados e profissionalizados (pede proposta estruturada).',
        fontes='https://www.correio24horas.com.br/economia/imperio-bilionario-de-diagnosticos-comecou-em-sala-com-quatro-funcionarias-e-duas-cientistas-brilhantes-0526 ; '
               'https://www.sabin.com.br/wp-content/uploads/2024/05/relatoriodesustentabilidade_2023_port_v2.pdf'),
    '00053165000121': dict(nome='Transportadora Wadel', controle='local', site='', contato='(61) 3362-1100 (cadastro)',
        evidencia='Transportadora de cargas fundada em 1968, sede no Guará (SGCV).', risco='',
        fontes='https://monitorcnpj.com.br/cnpj/00053165000121/'),
    '25634569000130': dict(nome='Rápido Federal (Grupo Guanabara)', controle='externo', site='',
        contato='(61) 2106-7100 / (61) 2106-7133 (cadastro)',
        evidencia='Nome fantasia "Guanabara" no próprio cadastro; empresa do Grupo Guanabara (linhas interestaduais autorizadas pela ANTT).',
        risco='Compras de frota e diesel decididas no grupo (fora do DF).',
        fontes='https://diariodotransporte.com.br/2026/02/20/rapido-federal-do-grupo-guanabara-e-autorizada-pela-antt-a-operar-brasilia-df-bom-jesus-da-lapa-ba/'),
    '72589294000140': dict(nome='Nely Construções e Logística', controle='indefinido', site='', contato='(62) 3251-5354 (cadastro, DDD de GO)',
        evidencia='Nenhuma informação pública além do cadastro.', risco='Telefone de Goiânia: confirmar onde fica a administração.', fontes=''),
    '06160688000153': dict(nome='CBV Hospital de Olhos', controle='externo', site='https://visionone.com.br',
        contato='(61) 3214-5012 / (61) 3214-5000 (cadastro)',
        evidencia='Integra a Vision One (rede de oftalmologia com investimento de private equity).',
        risco='Compras e contratos centralizados na rede.', fontes='https://futurodasaude.com.br/rafael-mendes-ceo-da-vision-one/ ; '
                                                              'https://visionone.com.br/wp-content/uploads/2024/03/relatorio-de-sustentabilidade-1.pdf'),
    '25634551000138': dict(nome='Real Expresso (Grupo Guanabara)', controle='externo', site='',
        contato='(61) 2106-7100 / (61) 2106-7133 (cadastro)',
        evidencia='Nome fantasia "Guanabara" no cadastro; mesmo grupo e telefone da Rápido Federal.',
        risco='Decisão no grupo; mesma conta comercial da Rápido Federal (abordar uma vez só).',
        fontes='https://diariodotransporte.com.br/2025/04/15/real-expresso-do-grupo-guanabara-obtem-autorizacao-da-antt-para-operar-linha-entre-brasilia-df-e-goiania-go/amp/'),
    '37056132000145': dict(nome='Brassol', controle='local', site='', contato='(61) 3561-2449 (cadastro)',
        evidencia='Distribuidora de alimentos e sorvetes no DF (cadastro e anúncios de vagas).', risco='',
        fontes='https://www.infojobs.com.br/empresa-brassol-brasilia-alimentos-sorvetes-ltda__-52820.aspx'),
    '24893687000108': dict(nome='VTCLog', controle='indefinido', site='', contato='(61) 2106-6400 (cadastro)',
        evidencia='Operador logístico de medicamentos do Ministério da Saúde.',
        risco='Investigada na CPI da Covid; TCU suspendeu aditivo de contrato: risco reputacional e de compliance para a Automine.',
        fontes='https://www.agazeta.com.br/brasil/tcu-suspende-aditivo-de-contrato-de-empresa-investigada-pela-cpi-da-covid-0921'),
    '51754240000112': dict(nome='Novadata', controle='local', site='', contato='(61) 3486-9900 / (61) 3468-9858 (cadastro)',
        evidencia='Fabricante/integradora de computadores com sede no Núcleo Bandeirante (fundada em 1979).', risco='',
        fontes='https://www.emis.cn/php/company-profile/BR/Novadata_Sistemas_e_Computadores_SA_en_1152045.html'),
    '00306597000105': dict(nome='Cascol', controle='local', site='', contato='(61) 3217-8585 (cadastro)',
        evidencia='Maior rede de postos do DF.',
        risco='Condenada pelo CADE por cartel (multa e venda de postos): risco reputacional; avaliar com o jurídico antes de abordar.',
        fontes='https://congressoemfoco.com.br/noticia/45763/rede-cascol-tera-que-pagar-multa-por-pratica-de-cartel ; '
               'https://www.gazetadopovo.com.br/economia/cade-faz-intervencao-inedita-em-postos-de-combustiveis-investigados-por-cartel-26wh0tve2pxxn0ufr7upn6gog/'),
    '61467167000151': dict(nome='URBI Mobilidade', controle='indefinido', site='', contato='(62) 3095-9200 (cadastro, DDD de GO)',
        evidencia='Concessionária do transporte coletivo do DF (reajuste de tarifa técnica concedido pelo GDF).',
        risco='Concessão com exposição política e de imprensa; telefone de GO sugere administração fora do DF.',
        fontes='https://jornaldebrasilia.com.br/brasilia/gdf-concede-reajuste-na-tarifa-tecnica-de-transporte-para-a-urbi/'),
    '00518969000159': dict(nome='COOPA-DF', controle='local', site='', contato='(61) 3339-6500 (cadastro)',
        evidencia='Cooperativa agropecuária do DF (1978), armazéns de grãos, ligada à criação da AgroBrasília.',
        risco='Decisão em conselho/assembleia: ciclo mais longo.',
        fontes='https://mundocoop.com.br/supercampo/cooperativa-impulsiona-desenvolvimento-agricola-no-cerrado-do-distrito-federal/ ; '
               'https://cnpja.com/office/00518969000159'),
    '12506375000107': dict(nome='DFLOG', controle='local', site='', contato='(61) 9231-9498 (cadastro)',
        evidencia='Transportadora na ADE Águas Claras; sem site encontrado.', risco='',
        fontes='https://monitorcnpj.com.br/cnpj/12506375000107/'),
    '44964190000132': dict(nome='DF Aves', controle='indefinido', site='', contato='(45) 3229-1061 (cadastro, DDD do PR)',
        evidencia='Nenhuma informação pública além do cadastro.', risco='Telefone do Paraná: administração provavelmente fora do DF.',
        fontes=''),
}

AUTONOMIA = {'local': 'Alta — decisão no DF', 'indefinido': 'A confirmar', 'externo': 'Baixa — decisão fora do DF'}


def get(cnpj):
    """Situação 'ATIVA' confirmada para as 30 na consulta de 07/12/2026 (cache BrasilAPI)."""
    v = V.get(cnpj)
    if not v:
        return None
    return {**v, 'situacao': 'ATIVA', 'autonomia': AUTONOMIA[v['controle']], 'data': DATA_VALIDACAO}
