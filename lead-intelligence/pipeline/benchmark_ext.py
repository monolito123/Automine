"""Ampliação do benchmark para 50 comparações (40 novas, pesquisa pública de 07/12/2026) e lista de fornecedores.

Mesmas regras de benchmark.py: preços à vista observados em anúncios públicos (faixa mín–máx), sem presumir o que
uma empresa usa. `tipo` diz o que está sendo comparado:
- 'canal'      = MESMO item (mesmo modelo/especificação), lojas ou canais diferentes -> equivalência técnica comprovada;
- 'marca'      = troca de marca/modelo com especificação equivalente declarada -> provável até validar amostra/CA/homologação;
- 'tecnologia' = troca de tecnologia (ex.: LED x descarga) -> exige projeto e investimento.
Preço ausente (None) = não encontrado em fonte pública: a comparação fica como pauta de cotação, sem economia calculada.
"""
from .benchmark import EQ_COMPROVADA, EQ_PROVAVEL, INADEQUADA, SEM_GANHO, SUPERIOR

FROTA = 'Transportadoras; Distribuidoras; Transporte de passageiros; Operadores logísticos'
VAREJO = 'Supermercados; Atacadistas; Redes varejistas; Farmácias'
GALPAO = 'Centros logísticos; Indústrias; Atacadistas; Distribuidoras'
ESCRIT = 'Todas com escritório (hospitais, laboratórios, faculdades, distribuidoras)'
FACIL = 'Hospitais; Laboratórios; Supermercados; Escolas; Indústrias; Facilities'
EPI = 'Construtoras; Indústrias; Transportadoras; Centros logísticos; Facilities'


def _i(categoria, segmentos, atual, atual_spec, a, alt, alt_spec, b, unidade, classificacao, tipo, frente, vida, riscos, fontes,
       economia_w=None):
    return dict(categoria=categoria, segmentos=segmentos, atual=atual, atual_spec=atual_spec, atual_min=a[0], atual_max=a[1],
                alt=alt, alt_spec=alt_spec, alt_min=b[0], alt_max=b[1], unidade=unidade, classificacao=classificacao, tipo=tipo,
                frente=frente, vida_util_anos=vida, riscos=riscos, fontes=fontes, economia_w=economia_w)


ITENS_EXT = [
    # ---------------- Frota ----------------
    _i('Frota — ARLA 32', FROTA, 'ARLA 32 galão 20 L (varejo)', 'ISO 22241 / NBR ISO 22241', (28.70, 28.70),
       'ARLA 32 em IBC 1.000 L ou granel', 'Mesma norma ISO 22241', (None, None), 'galão 20 L',
       EQ_COMPROVADA, 'canal', 'compras', 1,
       'Mesmo produto normatizado: ganho só vem do canal (IBC/granel com tanque próprio). Nenhum preço de IBC/granel publicado: cotar com '
       'distribuidores informando volume mensal; deduzir custo do tanque/bomba (economia líquida, cl. 1.1(b)).',
       'https://www.mfrural.com.br/detalhe/348214/arla-32 ; https://m.magazineluiza.com.br/busca/balde+20+litros/'),
    _i('Frota — óleo de motor diesel', FROTA, 'Mobil Delvac Modern MX 15W-40 20 L', 'API CI-4', (629.00, 629.00),
       'Lubrax 15W-40 20 L', 'API CI-4/SL', (549.99, 579.90), 'balde 20 L', EQ_COMPROVADA, 'marca', 'compras', 1,
       'Mesma classe API declarada. Conferir homologação exigida pela montadora/plano de manutenção (garantia).',
       'https://lista.mercadolivre.com.br/15w40 ; https://www.mercadolivre.com.br/pagina/prlubrificantes'),
    _i('Frota — óleo de motor diesel', FROTA, 'Mobil Delvac Modern MX 15W-40 20 L', 'API CI-4', (629.00, 629.00),
       'Shell Rimula R3 Extra 20 L', 'Especificação API não confirmada no anúncio', (494.00, 494.00), 'balde 20 L', EQ_PROVAVEL, 'marca',
       'compras', 1, 'Anúncio não mostra a classe API: só substituir após ficha técnica do fabricante.',
       'https://www.magazineluiza.com.br/busca/15w40+ch4'),
    _i('Frota — óleo de motor diesel', FROTA, 'Mobil Delvac Modern 15W-40 CK-4 20 L', 'API CK-4 (motores Euro 6/P8)', (889.14, 889.14),
       'Mobil Delvac MX 15W-40 20 L', 'API CI-4 (classe anterior)', (629.00, 629.00), 'balde 20 L', INADEQUADA, 'marca', 'compras', 1,
       'Mais barato, mas classe inferior: não usar onde o manual exige CK-4 (risco de garantia do motor).',
       'https://www.mobil.com/pt-BR/Commercial-Vehicle-Lube/pds/br-xx-Mobil-Delvac-Modern-15W40-Advanced-Protection-V1 ; '
       'https://m.magazineluiza.com.br/busca/oleo+ck4/'),
    _i('Frota — pneus', FROTA, 'Pirelli 295/80R22.5 FG88 (kit 4, preço por pneu)', '152/148L, radial', (3071.45, 3071.45),
       'Xbri Ecoplus 295/80R22.5', '295/80R22.5, radial (modelo econômico importado)', (1596.68, 1677.00), 'pneu', EQ_PROVAVEL, 'marca',
       'compras', 2, 'Preço por pneu não basta: comparar custo/km, recapabilidade da carcaça e garantia. Testar em parte da frota com controle de km.',
       'https://www.extra.com.br/kit-4-pneu-pirelli-aro-225-295-80r225-152-148l-tl-fg88/p/1560360696 ; https://m.magazineluiza.com.br/busca/295+xbri/'),
    _i('Frota — pneus', FROTA, 'Goodyear Steelmark AGD 295/80R22.5', 'Tração', (3415.06, 3415.06),
       'Xbri Forza Plus F1 295/80R22.5', '295/80R22.5 (posição/eixo a confirmar)', (2180.00, 2257.48), 'pneu', EQ_PROVAVEL, 'marca',
       'compras', 2, 'Confirmar posição (tração x livre) e índice de carga. Mesmo critério de custo/km.',
       'https://m.magazineluiza.com.br/busca/pneu+29/ ; https://m.magazineluiza.com.br/busca/295+xbri/'),
    _i('Frota — baterias', FROTA, 'Moura M150BD (Log Diesel 150 Ah)', '12 V 150 Ah', (1197.00, 1559.00),
       'Moura M150BD — mesmo modelo, menor preço encontrado', '12 V 150 Ah (idêntico)', (1197.00, 1209.00), 'bateria', EQ_COMPROVADA,
       'canal', 'compras', 2, 'Mesmo SKU: diferença é só de canal. Negociar contrato com retorno da sucata (logística reversa).',
       'https://www.casasbahia.com.br/bateria-m150bd-he-15-meses/p/1505924266 ; https://lista.mercadolivre.com.br/bateria-para-caminhao'),
    _i('Frota — baterias', FROTA, 'Moura M150BD 150 Ah', '12 V 150 Ah', (1197.00, 1559.00), 'Líder 150 Ah', '12 V 150 Ah', (699.90, 699.90),
       'bateria', EQ_PROVAVEL, 'marca', 'compras', 2, 'Comparar CCA, reserva de capacidade, dimensões e garantia; durabilidade não comparada.',
       'https://lista.mercadolivre.com.br/bateria-para-caminhao'),
    _i('Frota — baterias', FROTA, 'Moura M150BD 150 Ah', '12 V 150 Ah', (1197.00, 1559.00), 'Zetta Z180E 180 Ah', '12 V 180 Ah',
       (1189.00, 1189.00), 'bateria', EQ_PROVAVEL, 'marca', 'compras', 2,
       'Mais capacidade por preço igual ou menor; conferir dimensões da caixa de bateria e polaridade.',
       'https://m.magazineluiza.com.br/busca/bateria+zetta/'),
    _i('Frota — rastreamento/telemetria', FROTA, 'Contrato atual de rastreamento (Sascar/Omnilink/outro)', 'Mensalidade por veículo',
       (None, None), 'Cobli / Vivo Frota Inteligente / Geotab', 'Rastreamento e telemetria', (None, None), 'veículo/mês', EQ_PROVAVEL,
       'marca', 'servico_sem_doc', 1, 'Nenhum preço por veículo publicado (todos sob cotação). Comparar comodato, fidelidade e multa rescisória.',
       'https://vivo.com.br/para-empresas/produtos-e-servicos/digitais/iot/frota-inteligente/compare-os-planos ; '
       'https://www.geotab.com/pt-br/opcoes-planos/ ; https://www.b2bstack.com.br/compare/frota-certa-vs-cobli'),
    # ---------------- Varejo / embalagens ----------------
    _i('Varejo — bobina térmica PDV', VAREJO, 'Bobina térmica 80×40 (cx 30) — faixa alta', 'Papel térmico 80 mm × 40 m', (169.00, 222.72),
       'Bobina térmica 80×40 (cx 30) — faixa baixa', 'Mesma medida', (113.69, 145.00), 'caixa 30', EQ_COMPROVADA, 'canal', 'compras', 1,
       'Conferir gramatura (48 g x 44 g) e cor: mesma medida com gramatura menor não é o mesmo item.',
       'https://m.magazineluiza.com.br/busca/bobinas+termicas/ ; https://www.mercadolivre.com.br/loja/alphaterm ; https://www.magazineluiza.com.br/marcas/aloform'),
    _i('Embalagem — filme stretch', GALPAO + '; ' + VAREJO, 'Filme stretch 500 mm × 25 µm (2 kg, R$ 73,99)', '500 mm, 25 µm', (37.00, 37.00),
       'Filme stretch 500 mm × 25 µm (2,5 kg, R$ 63,12)', '500 mm, 25 µm', (25.25, 28.80), 'kg', EQ_COMPROVADA, 'canal', 'compras', 1,
       'Preço por kg calculado do anúncio (preço ÷ peso). Conferir resina virgem x reciclada e peso do tubete.',
       'https://lista.mercadolivre.com.br/filme-stretch-preto ; https://lista.mercadolivre.com.br/plastico-filme-strech-para-embalagens'),
    _i('Embalagem — caixa de papelão', GALPAO, 'Caixa 60×40×40 avulsa', 'Papelão ondulado (onda não confirmada)', (27.12, 33.90),
       'Caixa 60×40×40 em kit de 10', 'Mesma medida (onda não confirmada)', (14.10, 14.10), 'caixa', EQ_PROVAVEL, 'canal', 'compras', 1,
       'Volume baixa o preço pela metade, mas os anúncios não confirmam onda dupla. Para lote ≥100, cotar com fabricante (gramatura e coluna/ECT).',
       'https://www.telhanorte.com.br/caixa-de-papelao-mudanca-60x40x40-bag-brasil-2390736/p ; https://lista.mercadolivre.com.br/caixa-de-papelao-onda-dupla'),
    _i('Logística — paletes', GALPAO, 'Palete PBR novo', 'PBR 1,00 × 1,20 m', (40.00, 45.00), 'Palete PBR semi-novo/revisado',
       'PBR 1,00 × 1,20 m reaproveitado', (20.00, 33.00), 'palete', EQ_PROVAVEL, 'marca', 'compras', 2,
       'Usado serve para armazenagem e expedição comum; não para exportação (tratamento fitossanitário) nem cargas críticas. Inspecionar lote.',
       'https://www.mfrural.com.br/busca/pbr-usado ; https://www.mfrural.com.br/detalhe/304700/palete-pbr'),
    # ---------------- Limpeza e copa ----------------
    _i('Limpeza — papel toalha', FACIL, 'Papel toalha interfolha luxo (1.000 fls)', 'Folha dupla, 100% celulose', (25.93, 25.93),
       'Papel toalha interfolha 2 dobras 20×21 (1.000 fls)', '2 dobras, 20×21 cm', (11.31, 11.31), 'pacote 1.000', EQ_PROVAVEL, 'marca',
       'compras', 1, 'Medir consumo por uso: folha mais fina pode elevar o consumo e anular a economia. Testar em 1 unidade.',
       'https://www.magazineluiza.com.br/busca/papel+interfoha+1000 ; https://www.magazineluiza.com.br/busca/fardo+interfolhada'),
    _i('Limpeza — papel higiênico', FACIL, 'Rolão 300 m 100% celulose Indaial (fardo 8)', 'Folha simples, 300 m', (77.85, 77.85),
       'Rolão 300 m 100% celulose Paris (fardo 8)', 'Folha simples, 300 m', (33.58, 33.58), 'fardo 8', EQ_PROVAVEL, 'marca', 'compras', 1,
       'Mesma metragem e celulose declaradas; conferir gramatura e compatibilidade com o dispenser instalado.',
       'https://www.magazineluiza.com.br/busca/papel+300 ; https://www.magazineluiza.com.br/busca/papel+fd'),
    _i('Limpeza — papel higiênico', FACIL, 'Rolão extra luxo Isapel (fardo 8)', 'Folha simples extra luxo', (189.99, 189.99),
       'Rolão 300 m 100% celulose Paris (fardo 8)', 'Folha simples', (33.58, 33.58), 'fardo 8', INADEQUADA, 'marca', 'compras', 1,
       'Linhas de qualidade diferentes: troca só se o padrão "extra luxo" não for exigência (ex.: hotelaria, hospital de alto padrão).',
       'https://www.magazineluiza.com.br/marcas/isapel'),
    _i('Limpeza — desengraxante', FACIL + '; ' + FROTA, 'Desengraxante Vonder 5 L', 'Uso geral', (109.90, 134.91),
       'Desengordurante alcalino Solupan 5 L', 'Alcalino (concentração a conferir)', (31.29, 37.61), 'galão 5 L', EQ_PROVAVEL, 'marca',
       'compras', 1, 'Comparar diluição recomendada (custo por litro de solução), FISPQ e compatibilidade com superfícies/peças.',
       'https://www.lojadomecanico.com.br/produto/128695/32/378/desengraxante-5-litros-vonder-5185005000 ; '
       'https://www.magazineluiza.com.br/busca/solupan+detergente/'),
    _i('Copa — copos descartáveis', FACIL, 'Copo 180 ml (cx 2.500) Verocopo', 'PP 180 ml', (276.45, 276.45), 'Copo 180 ml (cx 2.500) Copomais',
       'PP 180 ml', (271.53, 271.53), 'caixa 2.500', SEM_GANHO, 'marca', 'compras', 1,
       'Diferença de 2%: o ganho está em contrato de volume ou em reduzir o consumo (canecas), não na marca.',
       'https://www.magazineluiza.com.br/busca/copo+plast'),
    _i('Copa — copos descartáveis', FACIL, 'Copo 180 ml (cx 2.500) Verocopo', 'PP 180 ml', (276.45, 276.45),
       'Copo 180 ml Totalplast (pacote 100 × 25)', 'PP 180 ml', (259.75, 259.75), 'equivalente 2.500', SEM_GANHO, 'marca', 'compras', 1,
       'Preço por 2.500 calculado de pacote de 100 a R$ 10,39. Ganho marginal.',
       'https://www.magazineluiza.com.br/marcas/totalplast/'),
    _i('Copa — café', FACIL, 'Café Melitta Tradicional 500 g', 'Torrado e moído', (32.89, 35.99), 'Café 3 Corações Tradicional 500 g',
       'Torrado e moído, a vácuo', (26.79, 30.99), 'pacote 500 g', EQ_PROVAVEL, 'marca', 'compras', 1,
       'Preferência de sabor é subjetiva; comprar em atacarejo com CNPJ ou distribuidor reduz mais que a troca de marca.',
       'https://www.paodeacucar.com/produto/322383/cafe-torrado-e-moido-tradicional-melitta-pacote-500g ; https://www.magazineluiza.com.br/busca/oferta+cafe/'),
    _i('Copa — café', FACIL, 'Café Pilão Tradicional 500 g (faixa alta)', 'Torrado e moído', (39.99, 39.99), 'Café Pilão Tradicional 500 g a vácuo (faixa baixa)',
       'Mesmo produto', (28.49, 28.49), 'pacote 500 g', EQ_COMPROVADA, 'canal', 'compras', 1, 'Mesmo item: diferença de canal/embalagem.',
       'https://lista.mercadolivre.com.br/fardo-de-cafe-pilao ; https://www.tendaatacado.com.br/produto/cafe-torrado-e-moido-tradicional-pilao-pacote-500g'),
    # ---------------- EPI ----------------
    _i('EPI — capacete', EPI, 'MSA V-Gard com jugular (CA 498)', 'Classe B', (77.11, 94.83), '3M H-700 com jugular (CA 29638)', 'Classe B',
       (96.00, 96.00), 'capacete', SEM_GANHO, 'marca', 'compras', 2, 'Preços equivalentes: ganho só por volume.',
       'https://www.extra.com.br/capacete-v-gard-com-carneira-e-jugular-msa-ca-498/p/1573110119 ; '
       'https://www.casasbahia.com.br/capacete-seguranca-h-700-suspensao-jugular-classe-b-isolante-3m-ca-29638/p/1573153816'),
    _i('EPI — capacete', EPI, 'MSA V-Gard (CA 498)', 'Classe B, com jugular', (77.11, 94.83), 'Delta Plus Essential', 'CA e classe a conferir',
       (16.91, 19.90), 'capacete', EQ_PROVAVEL, 'marca', 'compras', 2,
       'Diferença grande; só é equivalente se o CA cobrir a mesma classe (A/B) e o uso exigir a mesma proteção. Conferir CA no MTE.',
       'https://www.telhanorte.com.br/delta-plus'),
    _i('EPI — respirador PFF2', EPI + '; Hospitais', '3M 9820 PFF2 sem válvula', 'PFF2', (None, None), 'Delta Plus PFF2 sem válvula (cx 50, CA 38504)',
       'PFF2', (1.46, 1.46), 'unidade', EQ_PROVAVEL, 'marca', 'compras', 1,
       'Preço unitário confiável da 3M 9820 não encontrado (anúncio de R$ 0,99 ambíguo). Conferir CA vigente e ensaio de vedação.',
       'https://www.casasbahia.com.br/kit-50-respirador-pff2-sem-valvula-alta-filtragem-azul-deltaplus-ca-38504/p/1575551895 ; '
       'https://www.lojadomecanico.com.br/produto/136544/36/314/mascara-de-protecao-respiratoria-dobravel-9820-pff-2-s-sem-valvula-3m-hb004541296'),
    _i('EPI — protetor auricular', EPI, '3M 1100 plug espuma (cx 200 pares) — faixa alta', 'NRRsf conforme CA', (253.00, 259.99),
       '3M 1100 (cx 200 pares) — faixa baixa', 'Mesmo item', (234.00, 244.15), 'caixa 200', EQ_COMPROVADA, 'canal', 'compras', 1,
       'Mesmo SKU; ganho de canal pequeno (~8%). Cotar com distribuidor de EPI por volume anual.',
       'https://www.drogasil.com.br/caixa-200-protetor-auditivo-plug-espuma-auricular-1100-3m-867966.html ; '
       'https://m.magazineluiza.com.br/busca/protetor+auricular+3m+plug/'),
    _i('EPI — luvas', EPI, 'Luva de vaqueta petroleira (CA)', 'Couro, proteção mecânica', (26.90, 29.00), 'Luva poliéster com revestimento nitrílico',
       'Malha com banho nitrílico', (10.90, 13.90), 'par', INADEQUADA, 'tecnologia', 'compras', 1,
       'Proteções diferentes (abrasão/corte/calor): só trocar onde o PGR/análise de risco permitir. Não é substituição automática.',
       'https://www.lojadomecanico.com.br/produto/122327/36/316/luva-de-vaqueta-tipo-petroleira-meleto-lvp00 ; '
       'https://www.lojadomecanico.com.br/produto/103402/36/316/luva-de-poliester-nitrilica-tamanho-10-vonder-7025000110'),
    # ---------------- TI ----------------
    _i('TI — toner', ESCRIT, 'HP 26A CF226A original', '~3.100 páginas (HP)', (None, None), 'Toner compatível 26A', '3.100 páginas declaradas',
       (42.74, 59.79), 'cartucho', EQ_PROVAVEL, 'marca', 'compras', 1,
       'Preço do original no Brasil não encontrado (US$ 173,99 nos EUA). Rendimento do compatível não testado: medir páginas/cartucho e '
       'conferir se o contrato de garantia da impressora exclui compatíveis. Alternativa: outsourcing de impressão por página.',
       'https://hp.com/us-en/shop/pdp/hp-26a-black-original-laserjet-toner-cartridge ; https://m.magazineluiza.com.br/busca/compativel+hp+m426dw/'),
    _i('TI — monitor', ESCRIT, 'Dell P2422H 23,8" (faixa alta)', 'IPS Full HD, base ajustável', (1944.33, 2439.84), 'Dell P2422H (menor preço)',
       'Mesmo modelo', (1516.00, 1516.00), 'monitor', EQ_COMPROVADA, 'canal', 'compras', 4,
       'Mesmo modelo: 22–38% de diferença só por canal. Comprar via canal corporativo com cotação.',
       'https://www.buscape.com.br/monitor/monitor-led-23-8-dell-full-hd-p2422h ; https://m.magazineluiza.com.br/busca/dell+p2422h/ ; '
       'https://escorregaopreco.com.br/ofertas/kabum/2283561'),
    _i('TI — monitor', ESCRIT, 'Dell P2422H 23,8"', 'IPS Full HD, base com ajuste de altura', (1516.00, 2439.84), 'LG 24ML600M-B 23,8"',
       'IPS Full HD 75 Hz, base simples', (1058.81, 1058.81), 'monitor', EQ_PROVAVEL, 'marca', 'compras', 4,
       'Perde ajuste ergonômico de altura (NR-17) e hub USB; avaliar posto a posto.', 'https://m.magazineluiza.com.br/busca/monitor+dell/'),
    _i('TI — armazenamento', ESCRIT, 'WD Green SN350 1 TB NVMe', 'NVMe', (1035.00, 1035.00), 'Kingston NV2 1 TB NVMe', 'NVMe, 3.500/2.100 MB/s',
       (310.00, 310.00), 'SSD', EQ_PROVAVEL, 'marca', 'compras', 4,
       'Preço do NV2 vem de matéria antiga (pode ter subido); conferir preço atual antes de usar a economia.',
       'https://canaltech.com.br/hardware/por-que-o-ssd-kingston-nv2-1-tb-vende-tanto-249524/ ; https://m.magazineluiza.com.br/busca/nvme+1tb/'),
    _i('TI — notebook', ESCRIT, 'Lenovo ThinkPad E14 i5 16 GB 512 GB (geração anterior)', 'i5, 16 GB, 512 GB', (5759.00, 6899.00),
       'Dell 15 DC15 i5-1334U 16 GB 512 GB', 'i5 13ª ger., 16 GB, 512 GB', (4499.10, 5613.55), 'notebook', EQ_PROVAVEL, 'marca', 'compras', 4,
       'Linhas diferentes (ThinkPad é linha corporativa: teclado, garantia on-site, vPro). Comparar garantia e suporte, não só preço.',
       'https://www.kabum.com.br/produto/1028021 ; https://lista.mercadolivre.com.br/l14'),
    _i('TI — cabeamento', ESCRIT + '; ' + GALPAO, 'Intelbras Impact Giga IG6CAZ Cat6 305 m', 'Cat6 23 AWG cobre', (1979.99, 1979.99),
       'Furukawa Sohoplus Cat6 305 m', 'Cat6 CMX', (1374.16, 1755.00), 'caixa 305 m', EQ_COMPROVADA, 'marca', 'compras', 10,
       'Ambos Cat6 certificados por fabricantes reconhecidos; conferir CMX x LSZH conforme o ambiente.',
       'https://www.magazineluiza.com.br/busca/cabo+de+rede+cat6+cmx+soho+305m+preto+furukawa/ ; https://m.magazineluiza.com.br/busca/caixa+de+rede+cat6'),
    _i('TI — cabeamento', ESCRIT + '; ' + GALPAO, 'Furukawa Sohoplus Cat6 305 m', 'Cat6 CMX', (1374.16, 1755.00), 'Seclan Cat6 23 AWG CMX 305 m',
       'Cat6 23 AWG CMX', (901.00, 959.00), 'caixa 305 m', EQ_PROVAVEL, 'marca', 'compras', 10,
       'Confirmar cobre 100% (não CCA) e certificação; cabeamento ruim gera custo de retrabalho.',
       'https://www.kabum.com.br/produto/895390/caixa-de-cabo-de-rede-cat6-23awg-cmx-305m-seclan'),
    # ---------------- Energia ----------------
    _i('Energia — iluminação de galpão', GALPAO + '; Supermercados', 'Luminária vapor metálico 400 W (~455 W com reator)', '~36.000 lm',
       (None, None), 'High bay LED 150 W', '~27.000 lm (eficiência ~180 lm/W)', (200.00, 309.90), 'luminária', SUPERIOR, 'tecnologia',
       'energia', 5, 'Redução de ~305 W por ponto, mas fluxo menor: exige projeto luminotécnico (lux na altura real). Economia = W × h × tarifa da fatura; '
       'deduzir luminária e instalação (economia líquida). Fonte de eficiência estrangeira.',
       'https://www.telhanorte.com.br/luminaria-high-bay-led-pro-150w-ip65-aluminio-redondo-270mm-bivolt-6500k-preto-blumenau-2629550/p ; '
       'https://www.ledlightingsupply.com/blog/replace-400w-metal-halide'),
    _i('Energia — iluminação', FACIL + '; ' + VAREJO, 'LED bulbo 9 W Philips (kit 10)', 'E27 6500 K', (41.35, 53.46), 'LED bulbo 9 W Elgin (kit 10, Inmetro)',
       'E27 6500 K', (39.88, 49.99), 'kit 10', SEM_GANHO, 'marca', 'compras', 3, 'Preços equivalentes.',
       'https://www.magazineluiza.com.br/busca/lampada+led+bulbo/'),
    _i('Energia — iluminação', FACIL + '; ' + VAREJO, 'LED bulbo 9 W Philips (kit 10)', 'E27 6500 K', (41.35, 53.46), 'LED bulbo 9 W Kian Bilux (kit 10)',
       'E27, bivolt (fluxo não informado)', (26.90, 26.90), 'kit 10', EQ_PROVAVEL, 'marca', 'compras', 3,
       'Conferir registro Inmetro, lúmens e garantia; vida útil menor anula a diferença.', 'https://www.magazineluiza.com.br/busca/lampada+led+bulbo/'),
    _i('Energia — climatização', FACIL + '; ' + ESCRIT, 'Split convencional 24.000 BTU (existente)', 'Consumo não publicado', (None, None),
       'Split inverter 24.000 BTU (Electrolux/TCL/Philco)', 'Selo Procel/Inmetro', (3533.07, 4049.10), 'aparelho', SUPERIOR, 'tecnologia',
       'energia', 10, 'Troca só se paga com uso intenso: medir horas/dia e consumo real; usar etiqueta Inmetro (ex.: 833 kWh/ano no Elgin Eco II). '
       'Deduzir equipamento e instalação.', 'https://www.buscape.com.br/busca/ar+condicionado+24000 ; '
       'https://www.mercadolivre.com.br/blog/como-calcular-consumo-de-ar-condicionado'),
    # ---------------- Segurança patrimonial ----------------
    _i('Prevenção — extintores', FACIL + '; ' + GALPAO, 'Extintor PQS ABC 4 kg novo', 'Com selo Inmetro', (189.91, 260.90),
       'Recarga PQS ABC 4 kg (empresa credenciada)', 'Recarga + inspeção', (48.00, 87.02), 'extintor', SUPERIOR, 'tecnologia', 'servico_sem_doc', 1,
       'Recarga vale enquanto o cilindro estiver no prazo do teste hidrostático. Referências de preço: atas/licitações públicas (fora do DF).',
       'https://portal.trf6.jus.br/wp-content/uploads/2024/04/Mapa-comparativo-de-precos.pdf ; '
       'https://goias.gov.br/administracao/wp-content/uploads/sites/27/2026/05/10-Ata-de-Registro-de-Precos-no-04-2026-Manutencao-de-Extintores.pdf ; '
       'https://m.magazineluiza.com.br/busca/extintor+abc+4kg'),
    _i('Prevenção — extintores', FACIL + '; ' + GALPAO, 'Recarga PQS ABC 4 kg (mercado)', 'Recarga + inspeção', (65.00, 87.02),
       'Recarga PQS 4 kg (preço registrado em ata)', 'Mesmo serviço', (29.98, 45.05), 'recarga', EQ_COMPROVADA, 'canal', 'servico_sem_doc', 1,
       'Mesmo serviço normatizado; preços de ata servem de âncora para negociação com recarregadora do DF.',
       'https://goias.gov.br/administracao/wp-content/uploads/sites/27/2026/05/10-Ata-de-Registro-de-Precos-no-04-2026-Manutencao-de-Extintores.pdf ; '
       'https://portal.tjce.jus.br/uploads/2023/07/MAPA_COMPARATIVO-2.pdf'),
]

# Fornecedores nacionais por categoria (fabricantes, distribuidores e importadores citados nas fontes do benchmark).
# Tipo vem do papel da empresa na cadeia; "negociação" = alavanca recomendada, não condição já oferecida.
FORNECEDORES = [
    ('CFTV e redes', 'Intelbras', 'Fabricante nacional (SC)', 'Distribuidores autorizados regionais; projeto + volume; homologação de lote'),
    ('CFTV e redes', 'Hikvision do Brasil', 'Fabricante estrangeiro com operação no Brasil', 'Via distribuidor; conferir Anatel'),
    ('CFTV e redes', 'Furukawa', 'Fabricante nacional (cabos)', 'Integrador credenciado; preço por projeto'),
    ('Energia — nobreak', 'SMS (Legrand)', 'Fabricante nacional', 'Distribuidor de TI; volume'),
    ('Energia — nobreak', 'NHS', 'Fabricante nacional (PR)', 'Distribuidor; baterias estacionárias de reposição'),
    ('Energia — iluminação', 'Philips/Signify, Ledvance, Avant, Elgin', 'Fabricantes/importadores', 'Distribuidor de material elétrico; volume por obra'),
    ('Energia — mercado livre', 'Comercializadoras associadas à Abraceel', 'Comercializadoras', 'Cotação com 3+ comercializadoras; contrato 3–5 anos'),
    ('Frota — pneus', 'Pirelli, Goodyear, Michelin, Xbri (importador)', 'Fabricantes e importador', 'Revenda com contrato por custo/km; recapagem Vipal/Bandag'),
    ('Frota — baterias', 'Moura, Heliar (Clarios), Zetta (Moura)', 'Fabricantes nacionais', 'Contrato com logística reversa da sucata'),
    ('Frota — lubrificantes', 'Vibra (Lubrax), Moove (Mobil), Raízen (Shell)', 'Fabricantes/licenciados nacionais', 'Distribuidor regional; granel/tambor para frota'),
    ('Frota — ARLA 32', 'Distribuidores de ARLA (granel/IBC)', 'Distribuidores', 'Tanque em comodato; preço por litro em contrato'),
    ('EPI', 'Marluvas, Bracol, 3M, MSA, Delta Plus, Volk, Descarpack', 'Fabricantes nacionais e estrangeiros', 'Distribuidor de EPI com contrato anual e CA conferido'),
    ('Papel e limpeza', 'Suzano (Report), Sylvamo (Chamex), Santher, Melhoramentos', 'Fabricantes nacionais', 'Distribuidor institucional; dispenser em comodato'),
    ('Embalagens', 'Fabricantes de papelão ondulado e filme stretch da região Centro-Oeste', 'Fabricantes/distribuidores', 'Pedido programado; especificação ECT/µm'),
    ('Copa', 'Copobras, Totalplast, 3 Corações, Melitta', 'Fabricantes nacionais', 'Atacarejo com CNPJ ou distribuidor food service'),
    ('TI', 'Dell, Lenovo, Positivo, Kingston', 'Fabricantes', 'Canal corporativo/licitação privada; leasing de equipamentos'),
    ('Software', 'Microsoft, Google (revendas autorizadas)', 'Revendas', 'Revisão de licenças ociosas antes de migrar'),
    ('Telemetria', 'Sascar (Michelin), Omnilink, Cobli, Vivo, Geotab', 'Prestadores', 'Comodato sem fidelidade longa; preço por veículo'),
    ('Extintores', 'Recarregadoras credenciadas Inmetro no DF', 'Prestadores', 'Contrato anual de inspeção + recarga'),
]
