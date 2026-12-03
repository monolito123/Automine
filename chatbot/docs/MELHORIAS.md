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
7. **Comparar fornecedores entre clientes:** com vários clientes do mesmo ramo, o robô pode apontar quem compra o mesmo produto (mesmo GTIN/NCM) mais barato, com dados anonimizados, como a cláusula 9.3 do contrato permite.
8. **Mercado livre de energia** para clientes do grupo A e geração distribuída para o grupo B, com propostas reais de comercializadoras. Não receba comissão do fornecedor: a procuração do contrato proíbe representar os dois lados da mesma negociação.

## Menos trabalho manual

9. **Extratos automáticos:** puxar vendas e taxas direto das adquirentes (APIs de Stone, Cielo, Rede…) e extratos bancários pelo Open Finance, com autorização do cliente. Reduz bloqueios por falta de documento e dá a economia medida, não presumida.
10. **Conciliação PIX automática:** vários bancos oferecem API PIX para empresas. Com um webhook, a fatura é marcada como paga sozinha, sem `/pago`.
11. **Nota fiscal de serviço da comissão:** emissão automática da NFS-e junto com a fatura, pela API da prefeitura ou de um emissor.
12. **IA só nos casos difíceis:** se a equipe gastar tempo conferindo documentos, ligue a IA opcional (centavos por documento, com teto) e acompanhe com `/custos`.

## Escala e segurança

13. **Migrar para a API oficial do WhatsApp** quando o volume crescer ou um bloqueio passar a custar caro: só o gateway muda.
14. **PostgreSQL** quando passar de algumas centenas de clientes ativos ou quando houver mais de uma máquina: basta definir `DATABASE_URL`.
15. **Painel web somente leitura** para os sócios (economias, comissões, inadimplência). Hoje tudo é consultado pelo WhatsApp (`/status`, `/ops`, `/resumo`).
16. **Monitoramento externo:** um aviso por e-mail se o robô ficar fora do ar (cron chamando `deploy/status.sh`, ou um serviço gratuito de verificação de disponibilidade).

## Observações sobre o que já existe

- As estimativas de **multas por atraso** usam a média das guias e contas recebidas. Com menos de 3 meses de histórico, aparecem com confiança média e avisam que ficam mais precisas a cada mês.
- A troca de regime (Simples → Presumido) aparece com **confiança baixa** e sempre passa pela equipe e pelo contador antes de chegar ao cliente como valor validado.
- A **economia presumida** (cláusula 7.4) é o que garante a comissão quando o cliente não manda documentos. Por isso o bloqueio por omissão e a cobrança mensal de documentos são parte central do modelo de receita.
