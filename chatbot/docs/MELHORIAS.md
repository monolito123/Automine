# Próximos passos recomendados

Em ordem de impacto para a Automine (comissão por êxito: mais economia comprovada, menos trabalho manual e menos risco).

## Antes de ligar para clientes reais

1. **Advogado revisar o contrato v2.2**, principalmente para MEIs e microempresas que possam ser tratados como consumidores ([CONTRATO.md](CONTRATO.md#pontos-para-revisar-com-o-advogado-antes-de-usar)).
2. **Número dedicado ao robô**, aquecido por 2 a 3 semanas ([WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md)).
3. **Valores de referência com números reais** (`/ref`): taxas que a equipe consegue com Stone, Cielo, Rede, PagBank e outras, as de gateway online (`taxa_alvo_online.*`) e a tarifa por boleto (`bancos.custo_boleto`), e descontos de energia e telefonia. São a base das estimativas imediatas.
4. **Piloto com 3 a 5 clientes conhecidos**, com a equipe acompanhando as conversas pelo celular do robô.

## Mais economia encontrada

5. **Reforma tributária (CBS/IBS a partir de 2027):** para clientes do Simples que vendem para outras empresas, avaliar o recolhimento de CBS/IBS fora do Simples, que gera crédito para o comprador e pode aumentar vendas. A alíquota de referência fica em `/ref tributario.cbs_2027`. As regras e prazos de opção devem ser confirmados com o contador.
6. **Recuperação de tributos pagos a maior** nos últimos 5 anos (monofásicos e ICMS-ST já são analisados): incluir teses para empresas fora do Simples, como a exclusão do ICMS da base do PIS/COFINS, sempre validadas pelo contador ou advogado.
7. **Comparação de preços para produtos sem código de barras:** a comparação entre clientes já funciona para produtos com GTIN ([OPERACAO.md](OPERACAO.md#preços-de-compra-comparados-entre-clientes)). O passo seguinte é comparar por NCM e descrição normalizada (ex.: "farinha de trigo 25 kg"), sempre com a equipe validando antes de chegar ao cliente.
8. **Mais dados públicos no relatório:** o relatório já compara a antecipação e os juros do banco com as taxas de cada banco no Banco Central. Dois próximos passos com dados abertos: as tarifas bancárias que cada banco publica no Banco Central, para a comparação das tarifas do extrato, e as tarifas de energia de cada distribuidora na ANEEL, para conferir a classe tarifária e o preço do kWh nas contas de luz.
9. **Mercado livre de energia** para clientes do grupo A e geração distribuída para o grupo B, com propostas reais de comercializadoras. Não receba comissão do fornecedor: a procuração do contrato proíbe representar os dois lados da mesma negociação.

## Menos trabalho manual

10. **Extratos automáticos:** puxar vendas e taxas direto das adquirentes (APIs de Stone, Cielo, Rede…) e extratos bancários pelo Open Finance, com autorização do cliente. A medição da economia já usa os extratos do mês; com eles chegando sozinhos, há menos bloqueios por falta de documento e menos meses com economia só presumida.
11. **Conciliação PIX automática:** vários bancos oferecem API PIX para empresas. Com um webhook, a fatura é marcada como paga sozinha, sem `/pago`.
12. **Nota fiscal de serviço da comissão:** emissão automática da NFS-e junto com a fatura, pela API da prefeitura ou de um emissor.
13. **Modelo de IA maior só se precisar:** a IA já lê os documentos difíceis e responde as mensagens livres com o Gemma 4, dentro da cota gratuita. Se a equipe ainda gastar tempo corrigindo leituras erradas, ou se as respostas da conversa caírem muito no menu de sempre, teste o Kimi K2.6 ou o DeepSeek (exigem o Workers Paid) e acompanhe o gasto com `/custos` ([CUSTOS.md](CUSTOS.md#outros-modelos-opcionais)).

## Escala e segurança

14. **Migrar para a API oficial do WhatsApp** quando o volume crescer ou um bloqueio passar a custar caro: só o gateway muda.
15. **Documentos no R2:** hoje os documentos cifrados ficam dentro do banco do Durable Object, que tem 1 GB no plano gratuito ([CUSTOS.md](CUSTOS.md#armazenamento)). Guardá-los no R2, o armazenamento de arquivos da Cloudflare (10 GB gratuitos), deixa o banco leve e adia a troca para o Workers Paid.
16. **Exportação completa do banco para fora da Cloudflare:** hoje há o histórico de 30 dias da Cloudflare e as cópias que chegam ao WhatsApp da equipe. Uma exportação cifrada periódica (por exemplo, toda semana para o R2 ou o Google Drive) protege contra a perda da conta. Cada exportação deve sair em até 30 dias, como as cópias de segurança prometidas no Anexo IV.
17. **Endereço próprio para o robô, com limite de pedidos:** ligar o Worker a um subdomínio como `robo.automine.com.br`, desligar o endereço `workers.dev` e criar na zona uma regra de limite de taxa (o plano gratuito da Cloudflare inclui uma). Pedidos sem o token já param no Worker sem acordar o robô, mas uma enxurrada deles ainda gastaria os 100 mil pedidos diários do Worker. Nesse caso, a conexão do gateway já aberta continua, mas uma reconexão só volta a funcionar depois da meia-noite UTC.
18. **Painel web somente leitura** para os sócios (economias, comissões, inadimplência), no próprio Worker, com o acesso protegido pelo Cloudflare Access. Hoje tudo é consultado pelo WhatsApp (`/status`, `/ops`, `/resumo`).
19. **Mais ofertas na vitrine de maquininhas:** a vitrine tem as tabelas públicas da InfinitePay, do Mercado Pago e da Ton. As outras grandes não publicam a tabela completa, conferido em dezembro de 2026:
    - **PagBank:** o custo do parcelado para o vendedor depende de uma taxa por parcela que só aparece no app. O PIX grátis vale nos primeiros 30 dias, e a taxa depois disso não é publicada. As taxas do site são as "iniciais".
    - **SumUp:** a tabela traz só Visa e Mastercard, e os limites das faixas de faturamento mudam de uma página para outra.
    - **Stone:** não publica tabela; as taxas são negociadas.

    Confirme com o comercial de cada uma e cadastre com `/oferta nova`, ou complete o `ofertas.json` com a fonte e publique de novo (`npx wrangler deploy`). Cada oferta a mais aumenta a chance de uma economia imediata, sem negociação.
20. **Mais gateways na vitrine online:** a venda por link ou loja virtual já pode trocar sozinha de gateway. A vitrine tem o link de pagamento do Mercado Pago (na hora, 14 e 30 dias) e o da Ton (14 e 30 dias). Asaas, Pagar.me, PagBank e SumUp não publicam a tabela completa (falta o crédito sem promoção ou o parcelado de 7 a 12x): confirme com o comercial de cada um e cadastre com `/oferta nova <id> <prazo> online …`, ou complete o `ofertas.json` com a fonte. Boleto com tarifa fixa ainda fica fora da conta da troca.

## Limitações conhecidas (para corrigir)

- **Relatório só compara o que tem documento nos dois meses:** uma frente sem documento num dos meses fica fora da comparação e aparece só no mês em que há documento. A economia aproximada da Automine é uma estimativa (preço unitário aplicado ao volume do mês atual); a comissão segue a medição da cláusula 7.3.
- **Preço de concorrente achado na web não entra sozinho:** a API de busca do Google fechou, e a do Brave (`/pesquisar`) é só para a equipe conferir. O preço só chega ao cliente depois de cadastrado com `/oferta nova` ou `/ref`.
- **Comparação de preços defasada:** os preços de outras empresas são os da última análise de cada uma, refeita quando ela manda documentos (em geral uma vez por mês).
- **Medição de compras só para o mesmo produto:** se o cliente trocou para outra marca mais barata por indicação da Automine, a economia não é medida nas notas; vale a presumida ou um `/realizado` da equipe.
- **Boleto medido só no mesmo gateway:** se o cliente passou a emitir boletos por outro banco ou gateway, a economia não é medida (o extrato do novo emissor teria de ser ligado à economia); vale a presumida ou um `/realizado` da equipe. O mesmo vale para a venda online que mudou de gateway depois da negociação.

## Observações sobre o que já existe

- As estimativas de **multas por atraso** usam a média das guias e contas recebidas. Com menos de 3 meses de histórico, aparecem com confiança média e avisam que ficam mais precisas a cada mês.
- A troca de regime (Simples → Presumido) aparece com **confiança baixa** e sempre passa pela equipe e pelo contador antes de chegar ao cliente como valor validado.
- A **economia presumida** (cláusula 7.4) é o que garante a comissão quando o cliente não manda documentos. Por isso o bloqueio por omissão e a cobrança mensal de documentos são parte central do modelo de receita.
