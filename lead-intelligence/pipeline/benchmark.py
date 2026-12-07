"""Benchmark de substituição: preços observados em fontes públicas em 07/12/2026.

Nenhum item aqui descreve o que uma empresa específica usa. São pares de referência
para levar ao diagnóstico: só viram economia depois de confirmar o item atual
(inventário, nota fiscal ou contrato) e cotar no volume real.
Faixas de preço = menor e maior valor à vista encontrados nas fontes citadas.
"""
DATA_PESQUISA = '2026-12-07'

# Classificações pedidas no briefing.
EQ_COMPROVADA, EQ_PROVAVEL, SUPERIOR, INADEQUADA, SEM_GANHO = (
    'Equivalência técnica comprovada', 'Equivalência provável, sujeita à validação', 'Alternativa superior',
    'Alternativa inadequada', 'Sem ganho de preço relevante (negociar volume)')

ITENS = [
    dict(categoria='CFTV — armazenamento', segmentos='Supermercados; Centros logísticos; Hospitais; Condomínios; Indústrias',
         atual='WD Purple 4TB (WD43PURZ)', atual_spec='3,5", 5400 rpm, cache 256 MB, SATA 6 Gb/s, linha vigilância',
         atual_min=1199.99, atual_max=2011.00,
         alt='Seagate SkyHawk 4TB (ST4000VX016)', alt_spec='3,5", 5400 rpm, cache 256 MB, linha vigilância',
         alt_min=1118.42, alt_max=1399.99, unidade='disco',
         classificacao=EQ_PROVAVEL, vida_util_anos=3,
         riscos='Conferir lista de compatibilidade do NVR e garantia de cada lote; faixas de preço se sobrepõem, ganho depende da cotação.',
         fontes='https://www.pichau.com.br/hd-western-digital-wd-purple-4tb-3-5-5400rpm-sata-iii-6gb-s-cache-256mb-wd43purz ; '
                'https://www.kabum.com.br/produto/618330/hd-wd-purple-4tb-3-5-5400rpm-sata-iii-6gb-s-cache-256mb-wd43purz ; '
                'https://escorregaopreco.com.br/ofertas/kabum/5860819'),
    dict(categoria='CFTV — câmera IP', segmentos='Supermercados; Centros logísticos; Condomínios; Escolas',
         atual='Intelbras VIP 1230 B G5', atual_spec='Bullet 2 MP, PoE, IR 30 m, IP67',
         atual_min=342.87, atual_max=362.60,
         alt='Hikvision DS-2CD1023G2-LIU', alt_spec='Bullet 2 MP, PoE, luz híbrida, áudio, H.265+',
         alt_min=350.54, alt_max=360.99, unidade='câmera',
         classificacao=SEM_GANHO, vida_util_anos=5,
         riscos='Preços praticamente iguais: a troca não se paga. Conferir homologação Anatel do lote. Hikvision tem restrições '
               'regulatórias nos EUA, relevante para multinacionais. Economia real está em volume, projeto (nº de câmeras/retenção) e manutenção.',
         fontes='https://www.kabum.com.br/produto/878451/camera-de-seguranca-ip-bullet-vip-1230-b-g5-4570045-intelbras-bivolt ; '
                'https://m.magazineluiza.com.br/busca/camera+ip+2mp+hikvision/ ; '
                'https://www.hikvision.com/content/dam/hikvision/pt-br/datasheets-br/DS-2CD1023G2-LIUF_SL_Datasheet-20230811_PTBR.pdf'),
    dict(categoria='CFTV — gravador', segmentos='Supermercados; Centros logísticos; Hospitais',
         atual='Hikvision DS-7616NI-Q2/16P', atual_spec='NVR 16 canais, 16 PoE, 4K, entrada 160 Mbps',
         atual_min=2787.59, atual_max=4109.70,
         alt='Intelbras NVD 1516-P', alt_spec='NVR 16 canais PoE (modelo diferente; especificação a conferir)',
         alt_min=2495.81, alt_max=2495.81, unidade='gravador',
         classificacao=EQ_PROVAVEL, vida_util_anos=5,
         riscos='Modelos não idênticos: validar banda de entrada, nº de HDs, PoE total e compatibilidade com câmeras instaladas (ONVIF).',
         fontes='https://www.magazineluiza.com.br/busca/nvr+16 ; '
                'https://www.hikvision.com/content/dam/hikvision/pt-br/data-sheets/DS-7616NI-Q2-16P-NVR-V4.30.210-20201219.pdf'),
    dict(categoria='Rede — switch PoE', segmentos='Redes varejistas; Hospitais; Escolas; Centros logísticos',
         atual='TP-Link TL-SG3428MP', atual_spec='24 portas Gigabit PoE+ (384 W), 4 SFP, L2+ gerenciável',
         atual_min=4300.00, atual_max=5000.00,
         alt='Intelbras SG 2404 PoE', alt_spec='24 portas PoE, 4 SFP, gerenciável',
         alt_min=4439.00, alt_max=4439.00, unidade='switch',
         classificacao=SEM_GANHO, vida_util_anos=6,
         riscos='Comparar orçamento PoE total e recursos L2+/L3. Cisco CBS250 sem preço nacional encontrado.',
         fontes='https://kabum.com.br/produto/255380/switch-tp-link-24-portas-10-100-1000-poe-e-4-slots-sfp-rack-e-mesa-tl-sg3428mp ; '
                'https://lista.mercadolivre.com.br/sg-2404-poe ; https://www.zoom.com.br/switch?page=7'),
    dict(categoria='Energia — nobreak', segmentos='Redes varejistas (PDV); Clínicas; Escritórios',
         atual='NHS Premium GIII 1500VA', atual_spec='1500 VA, bateria estacionária 58 Ah, 8 tomadas',
         atual_min=2508.86, atual_max=2508.86,
         alt='SMS Pro 1500VA (29401)', alt_spec='1500 VA, bivolt, 8 tomadas, bateria interna',
         alt_min=1029.99, alt_max=1528.00, unidade='nobreak',
         classificacao=INADEQUADA, vida_util_anos=5,
         riscos='Mesma potência nominal, autonomia muito menor (bateria interna x estacionária 58 Ah). Só substitui onde autonomia longa não é requisito.',
         fontes='https://www.kabum.com.br/produto/891511/nobreak-nhs-premium-giii-1500va-ent-bivolt-sai-120v-1x58ah-12v-8-tomadas-90-d1-015700 ; '
                'https://www.extra.com.br/nobreak-1500va-biv-biv-pro-29401-sms/p/1560467237'),
    dict(categoria='Iluminação', segmentos='Supermercados; Indústrias; Centros logísticos; Escolas; Hospitais',
         atual='Lâmpada fluorescente tubular T8 40 W', atual_spec='120 cm, 40 W (sem contar reator)',
         atual_min=None, atual_max=None,
         alt='LED tubular T8 18 W (Philips / Avant / Lumanti)', alt_spec='120 cm, 18 W, ~1850–2000 lm, G13',
         alt_min=14.68, alt_max=28.01, unidade='lâmpada', economia_w=22,
         classificacao=SUPERIOR, vida_util_anos=5,
         riscos='Economia de energia por fabricante varia (58% Ledvance a 80% B Bauer); confirmar lux no ponto. Preço da fluorescente 40 W não encontrado. '
               'Economia = 22 W × horas × tarifa da fatura do cliente.',
         fontes='https://www.pontofrio.com.br/lampada-led-tubular-120cm-18-watts-t8-6500k-bivolt-philips/p/1577997259 ; '
                'https://m.magazineluiza.com.br/busca/led+t8/ ; https://ledvance.com/pt/product-datasheet/245370/229091'),
    dict(categoria='Software — produtividade', segmentos='Todas com escritório (faculdades, construtoras, distribuidoras)',
         atual='Microsoft 365 Business Standard', atual_spec='E-mail, Office desktop, Teams; US$ 14/usuário/mês a partir de 1/7/2026',
         atual_min=None, atual_max=None,
         alt='Google Workspace Business Standard', alt_spec='E-mail, Docs/Sheets, Meet; R$ 81,80/usuário/mês (anual, promo 12 meses até 20 usuários)',
         alt_min=81.80, alt_max=98.00, unidade='usuário/mês',
         classificacao=EQ_PROVAVEL, vida_util_anos=1,
         riscos='Preço BR do Microsoft 365 sem Copilot não confirmado (página oficial mostra R$ 134,60 com Copilot). Migração exige inventário '
               '(macros Excel, integrações, arquivos). Primeiro passo sem risco: cortar licenças ociosas e ajustar plano por usuário.',
         fontes='https://www.tecmundo.com.br/software/409113-microsoft-vai-aumentar-precos-de-assinaturas-comerciais-do-office-em-2026.htm ; '
                'https://workspace.google.com/intl/pt-BR/lp/solutions/ai/ ; '
                'https://knowledge.workspace.google.com/admin/billing/compare-flexible-and-annual-fixed-term-payment-plans?hl=pt-BR'),
    dict(categoria='EPI — calçado', segmentos='Construtoras; Indústrias; Transportadoras; Centros logísticos; Facilities',
         atual='Marluvas 50B26 CB BP (CA 45611)', atual_spec='Botina nobuck, bico de PVC, cadarço',
         atual_min=133.22, atual_max=206.50,
         alt='Bracol bico de PVC (ex.: Denver nobuck)', alt_spec='Botina nobuck, bico de PVC, com CA',
         alt_min=65.01, alt_max=99.90, unidade='par',
         classificacao=EQ_PROVAVEL, vida_util_anos=1,
         riscos='Conferir CA vigente e mesmas proteções (bico, solado, impermeabilidade). Durabilidade não comparada: '
               'testar com amostra antes de trocar o lote.',
         fontes='https://www.casasbahia.com.br/bota-de-seguranca-50b26-cb-bp-em-couro-nobuck-e-bico-de-pvc-marluvas/p/1566532616 ; '
                'https://www.lojadomecanico.com.br/buscar/botina-manobreiro-marluvas ; https://www.buscape.com.br/busca/botina+bracol'),
    dict(categoria='EPI — luvas descartáveis', segmentos='Hospitais; Laboratórios; Alimentação coletiva; Facilities',
         atual='Descarpack nitrílica sem pó (cx 100)', atual_spec='Nitrílica, sem pó', atual_min=28.08, atual_max=39.93,
         alt='Supermax nitrílica sem pó (cx 100)', alt_spec='Nitrílica, sem pó', alt_min=31.82, alt_max=43.98, unidade='caixa',
         classificacao=SEM_GANHO, vida_util_anos=1,
         riscos='Marcas em faixa igual. Economia vem de compra por volume/contrato e controle de consumo, não da troca de marca.',
         fontes='https://lista.mercadolivre.com.br/luva-nitrilica ; https://m.magazineluiza.com.br/busca/luvas+dpk+descarpack'),
    dict(categoria='Insumos administrativos', segmentos='Escolas e faculdades; Escritórios',
         atual='Papel A4 75 g Chamex (cx 10 resmas)', atual_spec='A4 75 g/m²', atual_min=344.01, atual_max=566.90,
         alt='Papel A4 75 g Report (cx 10 resmas)', alt_spec='A4 75 g/m²', alt_min=381.50, alt_max=381.50, unidade='caixa',
         classificacao=SEM_GANHO, vida_util_anos=1,
         riscos='Variação entre lojas (R$ 344 a R$ 567 para o mesmo item) é maior que entre marcas: ganho está na cotação e no contrato anual.',
         fontes='https://www.magazineluiza.com.br/marcas/chamex/ ; https://www.pontofrio.com.br/papel-sulfite-chamex-a4-210x297-75gr-caixa-c-10/p/1569967425 ; '
                'https://www.magazineluiza.com.br/busca/resma+a4'),
]

# Oportunidades que dependem de dados do cliente: entram como hipótese com a referência pública.
HIPOTESES = [
    dict(categoria='Energia elétrica — mercado livre (Grupo A)', segmentos='Supermercados; Indústrias; Hospitais; Shoppings; Centros logísticos',
         referencia='Abraceel: economia de 27% no custo da energia para quem migrou (dez/2025). Média citada para o Centro-Oeste: 15,2%. '
                    'Preço de longo prazo subiu 59% (jan/2024–mar/2026) e migrações caíram 87,65% (jan–mai/2026).',
         pct_conservador=0.0, pct_base=0.10, pct_otimista=0.152,
         dado_necessario='12 faturas (demanda contratada, consumo ponta/fora ponta, modalidade tarifária). Neoenergia Brasília: reajuste médio provisório de +1,92% desde 22/10/2026.',
         fontes='https://www.gazetadopovo.com.br/economia/mercado-livre-de-energia-economia-consumidor/ ; '
                'https://eixos.com.br/energia-eletrica/preco-da-energia-no-mercado-livre-dispara-em-dois-anos-aponta-abraceel/ ; '
                'https://cenarioenergia.com.br/2026/10/20/aneel-aprova-novas-tarifas-de-energia-para-neoenergia-brasilia-e-equatorial-goias/'),
    dict(categoria='Combustível — diesel S10 (frotas)', segmentos='Transportadoras; Distribuidoras; Transporte de passageiros',
         referencia='ANP: preço médio nacional do diesel S10 R$ 7,25/l (levantamento divulgado em 27/11/2026). Comparar preço pago por litro com a série da ANP em Brasília.',
         pct_conservador=0.0, pct_base=0.02, pct_otimista=0.05,
         dado_necessario='Notas de abastecimento ou extrato do cartão frota (litros, preço, posto).',
         fontes='https://cnnbrasil.com.br/infra/diesel-s-10-registra-alta-acumulada-de-18-em-2026-aponta-pesquisa ; '
                'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/precos/arq-sintese-semanal/2026/sintese-precos-47.pdf'),
    dict(categoria='Pneus — gestão por custo/km e recapagem', segmentos='Transportadoras; Distribuidoras; Transporte de passageiros',
         referencia='Simulação Dunlop: pneu 25% mais caro com 17,5% menos custo/km. Estudo citado em portal setorial: até 57% menos por km com recapagem (metodologia não verificada).',
         pct_conservador=0.0, pct_base=0.10, pct_otimista=0.25,
         dado_necessario='Histórico de compra de pneus, recapagens e km por veículo.',
         fontes='https://www.portaldotransito.com.br/noticias/mobilidade-e-tecnologia/seguranca/pneu-de-caminhao-mais-barato-pode-sair-caro-entenda-o-que-entra-nessa-conta/amp/ ; '
                'https://mundologistica.com.br/noticias/recapagem-pneus-economia-sustentavel'),
    dict(categoria='Vigilância — postos x monitoramento eletrônico', segmentos='Condomínios; Centros logísticos; Escolas; Indústrias',
         referencia='Referência pública mais recente encontrada (SEGES/DF 2019, defasada): posto 12x36 diurno R$ 15.420,95–16.773,12/mês; noturno R$ 18.267,70–19.872,13/mês.',
         pct_conservador=0.0, pct_base=0.10, pct_otimista=0.25,
         dado_necessario='Contrato de vigilância (nº de postos, escala, valor), mapa de riscos. Substituir posto só com análise de risco e aceite do cliente.',
         fontes='https://www.gov.br/compras/pt-br/agente-publico/cadernos-tecnicos-e-valores-limites/cts-2019/ct_vig_df_2019.pdf'),
    dict(categoria='Tributário — enquadramento e créditos', segmentos='Todos (prioridade: Lucro Presumido/Real com muitas compras)',
         referencia='Frente já automatizada no robô da Automine (Simples, Fator R, regime, créditos). Sem percentual de mercado verificável.',
         pct_conservador=0.0, pct_base=None, pct_otimista=None,
         dado_necessario='PGDAS/DAS ou SPED, NF-e de compra, regime atual.', fontes='chatbot/worker/src/analysis (PR #1 do repositório)'),
    dict(categoria='Meios de pagamento e tarifas bancárias', segmentos='Supermercados; Redes varejistas; Restaurantes; Farmácias; Academias',
         referencia='Robô da Automine compara extrato da maquininha com tabelas públicas (InfinitePay, Mercado Pago, Ton) e juros de antecipação com dados do Banco Central.',
         pct_conservador=0.0, pct_base=None, pct_otimista=None,
         dado_necessario='Extrato da adquirente (3 meses) e extrato bancário.', fontes='chatbot/worker/src (PR #1 do repositório)'),
]

# Condições publicadas em automine.com.br (planos Bronze/Prata/Ouro): % da economia realizada.
COMISSAO = {'Bronze': 0.15, 'Prata': 0.25, 'Ouro': 0.30}

# Aplicação mínima do tipo e da frente contratual aos 10 pares originais; os 40 novos vêm de benchmark_ext.
_TIPO = {'Iluminação': ('tecnologia', 'energia'), 'Software — produtividade': ('marca', 'software'),
         'Energia — nobreak': ('marca', 'capex')}
for _it in ITENS:
    _t, _f = _TIPO.get(_it['categoria'], ('marca', 'capex' if _it['categoria'].startswith(('CFTV', 'Rede')) else 'compras'))
    _it.setdefault('tipo', _t)
    _it.setdefault('frente', _f)

from .benchmark_ext import FORNECEDORES, ITENS_EXT  # noqa: E402

ITENS = ITENS + ITENS_EXT
