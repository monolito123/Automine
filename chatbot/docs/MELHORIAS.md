# Próximos passos recomendados

Em ordem de impacto para a Automine (comissão por êxito: mais economia comprovada, menos trabalho manual e menos risco).

## Antes de ligar para clientes reais

1. **Advogado revisar o contrato v2**, principalmente para MEIs e microempresas que possam ser tratados como consumidores ([CONTRATO.md](CONTRATO.md#pontos-para-revisar-com-o-advogado-antes-de-usar)).
2. **Número dedicado ao robô**, aquecido por 2 a 3 semanas ([WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md)).
3. **Valores de referência com números reais** (`/ref`): taxas que a equipe consegue com Stone, Cielo, Rede, PagBank e outras, e descontos de energia e telefonia. São a base das estimativas imediatas.
4. **Piloto com 3 a 5 clientes conhecidos**, com a equipe acompanhando as conversas pelo celular do robô.

## Mais economia encontrada

5. **Reforma tributária (CBS/IBS a partir de 2027):** para clientes do Simples que vendem para outras empresas, avaliar o recolhimento de CBS/IBS fora do Simples, que gera crédito para o comprador e pode aumentar vendas. A alíquota de referência fica em `/ref tributario.cbs_2027`. As regras e prazos de opção devem ser confirmados com o contador.
6. **Recuperação de tributos pagos a maior** nos últimos 5 anos (monofásicos e ICMS-ST já são analisados): incluir teses para empresas fora do Simples, como a exclusão do ICMS da base do PIS/COFINS, sempre validadas pelo contador ou advogado.
7. **Comparação de preços para produtos sem código de barras:** a comparação entre clientes já funciona para produtos com GTIN ([OPERACAO.md](OPERACAO.md#preços-de-compra-comparados-entre-clientes)). O passo seguinte é comparar por NCM e descrição normalizada (ex.: "farinha de trigo 25 kg"), sempre com a equipe validando antes de chegar ao cliente.
8. **Mercado livre de energia** para clientes do grupo A e geração distribuída para o grupo B, com propostas reais de comercializadoras. Não receba comissão do fornecedor: a procuração do contrato proíbe representar os dois lados da mesma negociação.

## Menos trabalho manual

9. **Extratos automáticos:** puxar vendas e taxas direto das adquirentes (APIs de Stone, Cielo, Rede…) e extratos bancários pelo Open Finance, com autorização do cliente. A medição da economia já usa os extratos do mês; com eles chegando sozinhos, há menos bloqueios por falta de documento e menos meses com economia só presumida.
10. **Conciliação PIX automática:** vários bancos oferecem API PIX para empresas. Com um webhook, a fatura é marcada como paga sozinha, sem `/pago`.
11. **Nota fiscal de serviço da comissão:** emissão automática da NFS-e junto com a fatura, pela API da prefeitura ou de um emissor.
12. **IA só nos casos difíceis:** se a equipe gastar tempo conferindo documentos, ligue a IA opcional (centavos por documento, com teto) e acompanhe com `/custos`.

## Escala e segurança

13. **Migrar para a API oficial do WhatsApp** quando o volume crescer ou um bloqueio passar a custar caro: só o gateway muda.
14. **PostgreSQL** quando passar de algumas centenas de clientes ativos ou quando houver mais de uma máquina: basta definir `DATABASE_URL`.
15. **Painel web somente leitura** para os sócios (economias, comissões, inadimplência). Hoje tudo é consultado pelo WhatsApp (`/status`, `/ops`, `/resumo`).
16. **Mais ofertas na vitrine de maquininhas:** cadastrar em `automine_bot/data/ofertas.json` outras tabelas públicas (PagBank, Ton, SumUp, Stone…), sempre com o link da tabela oficial e a data da conferência. Cada oferta a mais aumenta a chance de uma economia imediata, sem negociação.

## Limitações conhecidas (para corrigir)

- **Extratos sobrepostos no diagnóstico:** se o cliente manda um extrato parcial e depois o completo do mesmo mês, as estimativas iniciais somam os dois. A medição mensal já descarta a sobreposição; falta usar a mesma regra (`_without_overlap`, em `analysis/engine.py`) no diagnóstico.
- **PIX e troca de maquininha juntas:** a migração de vendas para o PIX e a troca de maquininha reduzem a mesma taxa. Quando as duas aparecem para o mesmo cliente, a soma pode passar do possível. Correção: calcular a do PIX com as taxas do caminho escolhido ou tratá-las como caminhos exclusivos, como já acontece entre trocar e negociar.
- **Comparação de preços defasada:** os preços de outras empresas são os da última análise de cada uma, refeita quando ela manda documentos (em geral uma vez por mês).
- **Medição de compras só para o mesmo produto:** se o cliente trocou para outra marca mais barata por indicação da Automine, a economia não é medida nas notas; vale a presumida ou um `/realizado` da equipe.
- **Eliminação de documentos de clientes encerrados:** a cláusula 9.5 promete eliminar as cópias operacionais em até 30 dias, e hoje isso é manual (só os preços da comparação são apagados sozinhos). Cuidado: as comissões continuam devidas depois do encerramento (cláusula 7.2), então o que prova cada economia (linha de base, demonstrativos, contrato) precisa ficar. Definir com o advogado o que guardar e automatizar o resto.

## Observações sobre o que já existe

- As estimativas de **multas por atraso** usam a média das guias e contas recebidas. Com menos de 3 meses de histórico, aparecem com confiança média e avisam que ficam mais precisas a cada mês.
- A troca de regime (Simples → Presumido) aparece com **confiança baixa** e sempre passa pela equipe e pelo contador antes de chegar ao cliente como valor validado.
- A **economia presumida** (cláusula 7.4) é o que garante a comissão quando o cliente não manda documentos. Por isso o bloqueio por omissão e a cobrança mensal de documentos são parte central do modelo de receita.
