# Prospecção e grandes contas (0.2.0)

## Como regenerar

```bash
# 1. baixar a edição mensal da base CNPJ (Estabelecimentos, Empresas, Simples) para uma pasta
# 2. recorte DF + entorno, com checkpoint por arquivo (rodar de novo retoma de onde parou)
python -m pipeline.rfb_extract <pasta_dos_zips> data/recorte.sqlite
# 3. entregáveis (sem rede, sem LLM)
python -m pipeline.build data/recorte.sqlite reports/
```

Saída em `reports/`: `prospeccao_presencial.xlsx`, `grandes_contas.xlsx`, `alternativas_economia.xlsx`,
`ranking_oportunidades.xlsx`, `roteiro_visitas.md`, `dashboard_comercial.html`, `metricas.json`.

## Método

1. **Universo**: estabelecimentos ativos da base aberta CNPJ (RFB) em Brasília e 12 municípios do entorno goiano,
   nos CNAEs dos segmentos-alvo (`pipeline/rfb_extract.py`: supermercados, atacado e distribuição, transporte e
   logística, indústria de transformação, hospitais, laboratórios, hotéis, restaurantes, escolas, academias,
   construtoras, segurança, facilities, condomínios, concessionárias, farmácias, varejo, resíduos etc.).
2. **Por empresa (CNPJ básico)**: unidades ativas no DF/entorno e no Brasil, UFs, capital social, porte RFB,
   opção pelo Simples, natureza jurídica. Saem administração pública, estatais, organismos internacionais e MEI.
3. **Nota 0–100** (`pipeline/ranking.py`): financeiro 35% (capital social, rede de unidades, porte, intensidade de
   despesas do segmento), fechamento 30% (aderência às frentes da Automine, decisão local, regime tributário, atuação
   regional), acessibilidade 20% (sede no DF/entorno, porte médio, sociedade fechada) e recorrência 15% (segmento).
   Os parâmetros por segmento são premissas comerciais explícitas no código, não dados das empresas.
4. **Frente 1**: só matrizes no DF/entorno (decisor local), capital ≥ R$ 100 mil, fora microempresa sem rede; até 15
   por segmento para não concentrar. Top 30 = 30 melhores notas. 15 visitas = os 3 dias de rota com maior nota somada
   entre os 30 melhores.
5. **Frente 2**: porte "demais" e capital ≥ R$ 10 milhões ou ≥ 20 unidades, inclusive redes nacionais com unidade no
   DF/entorno; nota = 50% financeiro + 20% recorrência + 15% fechamento + 15% acessibilidade; até 8 por segmento.
6. **Benchmark** (`pipeline/benchmark.py`): pares de itens com preço à vista observado em fontes públicas
   (07/12/2026), classificação técnica e riscos. Hipóteses de serviço (energia, diesel, pneus, vigilância,
   tributário, meios de pagamento) com a referência pública e o dado necessário.

## O que é fato e o que é hipótese

| Campo | Origem | Status |
|---|---|---|
| Razão social, fantasia, CNPJ, CNAE, endereço, telefone, capital, porte, Simples, unidades | RFB 2026-11 | fato cadastral (telefone pode ser do contador) |
| Site | domínio do e-mail cadastral, só quando bate com o nome | provável, conferir |
| Faturamento | — | não existe na base; nada foi estimado |
| Despesas, ineficiências, oportunidades | segmento | hipótese para o diagnóstico |
| Economia e remuneração | fórmulas com o gasto real a preencher × % de referência × plano | potencial, nunca realizada |
| Decisores | — | não coletados (sem dados pessoais); a planilha indica a facilidade de acesso |

## Custos e limites

- Google Places: nenhuma chamada (sem chave configurada; o módulo continua em dry-run). Links do Maps são URLs
  públicas gratuitas. Gasto com APIs: R$ 0.
- Base RFB: download público gratuito (~6,5 GB por edição). Os ZIPs e o SQLite ficam fora do Git.

## 0.3.0 — validação, retorno por hora e contrato

```bash
# só se quiser renovar a checagem cadastral (gratuita, sem chave, com cache: não repete CNPJ já consultado)
python -m pipeline.validate recorte.sqlite data/brasilapi_top30.json
python -m pipeline.build recorte.sqlite reports
```

- **Validação** (`pipeline/validacao_top30.py`): só dados da empresa (situação, endereço, site, telefone do cadastro, controle, porte publicado). Sem sócios nem contatos pessoais (LGPD). Situação 30/30 ativa em 07/12/2026.
- **Autonomia decisória**: local (sede/decisão no DF: 15), a confirmar (10), externa (5: Drogaria Rosário/Profarma, Ciplan/Vicat, Real Expresso e Rápido Federal/Guanabara, CBV/Vision One).
- **Retorno por hora** (`pipeline/qualify.py`): índice = potencial × probabilidade ÷ horas ÷ (1 + 0,1 × prazo). Horas: 6 base, +4 decisão externa, +2 controle a confirmar, +4 conta grande, +2 risco. Probabilidade cai para 40% com decisão externa e pela metade com risco reputacional (CADE/CPI/TCU). Premissas, não dados.
- **Seleção das 15**: maior índice, uma conta por grupo, sem risco reputacional (Cascol e VTCLog ficam para avaliação jurídica), até 5 por rota.
- **Benchmark (50)**: `canal` = mesmo item em canais diferentes (equivalência comprovada); `marca` = especificação equivalente declarada (provável até validar amostra, CA ou homologação); `tecnologia` = exige projeto e investimento. Sem preço público = "cotar", sem economia calculada.
- **Aderência ao contrato** (`pipeline/contrato.py`): Alta = documento do Anexo II + frente automatizada no robô; Média = documento do Anexo II com análise manual ou investimento a deduzir; Baixa = fora do Anexo II, exige nova frente (cl. 2.3). Economia líquida deduz implantação (1.1 b), recorrente por até 24 meses (7.2), crédito tributário só quando compensado (7.3).
- **Painel** (`reports/painel_comercial.html`): filtros, pipeline com as etapas de `core.STAGES`, acompanhamento das visitas salvo no navegador (localStorage) e exportação CSV. Nada é enviado a servidor.
