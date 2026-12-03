# Operação: a rotina da equipe com o robô

A equipe fala com o robô pelo WhatsApp, a partir dos números em `ADMIN_NUMBERS` ou da conversa "Mensagem para você" do número do robô. Mande `/ajuda` para ver os comandos.

## O que chega para a equipe sozinho

- **Resumo do dia** às 9h e às 18h: pendências, documentos para conferir, economias para validar, contratos e faturas.
- **Contrato assinado:** a análise da assinatura e o PDF. Quando a assinatura confere por completo, o cliente já foi ativado. Caso contrário, use `/ativar` ou `/recusar`.
- **Documentos que pedem conferência** (`ADMIN_FORWARD_DOCS=revisar`): o arquivo e o que o robô entendeu dele.
- **Economias encontradas:** aviso na hora se passarem de R$ 2.000 por mês (`URGENT_SAVING_BRL`).
- **Economia medida:** quando os documentos do mês medem uma economia implementada (veja [abaixo](#economia-medida-nos-documentos-cláusula-73)). Se a medição ficar abaixo da metade do esperado, o aviso é urgente e o cliente não recebe nada até a equipe olhar.
- **Medição divergente:** chegou um documento que dá outro valor para um mês já faturado ou lançado pela equipe. O robô não muda nada sozinho; avisa uma vez.
- **Tabela de maquininha a conferir:** 7 dias antes de a tabela de uma oferta vencer e no dia do vencimento.
- **Erros:** qualquer falha numa conversa gera aviso com o número do cliente.
- **Robô fora do ar:** quem avisa é o monitor externo, por e-mail ou outro canal configurado nele ([IMPLANTACAO.md](IMPLANTACAO.md#9-monitor-externo-gratuito)).

## A jornada do cliente

```
cadastro (CNPJ, representante) → contrato PDF → assinatura gov.br → acesso liberado
   → documentos do diagnóstico → economias imediatas → validação da equipe → aprovação do cliente
   → implementação → todo mês: documentos → demonstrativo + fatura PIX
```

## Ciclo de cada economia (OP-n)

| Situação | Quem age | Como |
|---|---|---|
| **Estimada** | robô | Encontrada na hora, com a memória de cálculo. As que não dependem de terceiros (ex.: Fator R) o cliente já pode aprovar |
| **Em validação** | equipe | As que dependem de negociação (maquininha, fornecedor, energia, preço comparado com outros clientes). Negocie e registre: `/validar OP-12 850` ou, para maquininha, `/proposta OP-12 debito=0,99 vista=2,49 2a6=2,99 7a12=3,49` |
| **Validada** | cliente | Recebe o valor validado e responde `APROVO OP-12` ou `RECUSO OP-12`. Se não responder em 5 dias úteis e a economia for de até R$ 5.000/mês (`APPROVAL_LIMIT_BRL`), conta como aprovada (cláusula 6.2) |
| **Aprovada** | equipe | Execute a troca (maquininha, fornecedor…) e registre: `/implementado OP-12 2027-02` (mês em que a economia começa) |
| **Implementada** | robô | Todo mês **mede** a economia com os documentos do mês ([regras abaixo](#economia-medida-nos-documentos-cláusula-73)); sem documento que meça, lança a economia presumida (cláusula 7.4). Inclui na fatura durante 24 meses (`CAPTURE_MONTHS`). Para registrar um valor apurado de outro jeito, use `/realizado OP-12 910,50 2027-03`: o robô nunca muda o que a equipe lançou |
| **Descartada** | equipe | `/descartar OP-12 motivo` |

Para ajustar as taxas-alvo de maquininha e outros valores de referência das estimativas (com base nas propostas reais que a equipe consegue), use `/ref`. Exemplo: `/ref taxa_alvo.debito 0,99 proposta Stone jan/27`.

## Maquininhas: trocar ou negociar

Com o extrato da maquininha, o robô calcula quanto o cliente paga hoje em cada modalidade (débito, crédito à vista, parcelado, PIX) e mostra dois caminhos:

- **Trocar sozinho** por uma oferta da vitrine: a economia sai na hora, calculada sobre as vendas reais do cliente e na faixa de volume certa de cada oferta. A vitrine traz as tabelas publicadas pela InfinitePay (recebimento na hora, em 1 dia útil ou sem antecipação) e pelo Mercado Pago (Point Pro 3, na hora), em `automine_bot/data/ofertas.json`.
- **Negociar** com a maquininha atual: vai para a equipe validar com `/proposta`.

O cliente escolhe. Aprovar um caminho descarta o outro, e os totais contam só o melhor dos dois, nunca a soma.

- Só entram ofertas que pagam **tão rápido quanto hoje**. O robô deduz o prazo do extrato; para corrigir: `/ofertas <cliente> prazo 0|1|30|auto`.
- A troca só aparece se economizar pelo menos R$ 30/mês e 3% do custo atual, para valer o trabalho de trocar.
- Elo, Amex e Hipercard custam mais: entram com a parcela de referência dessas bandeiras nas vendas (`/ref pagamentos.outras_bandeiras`, 10%).
- Cada tabela vale **120 dias** depois de conferida (`/ref pagamentos.validade_ofertas`). O robô avisa 7 dias antes. Vencida, a oferta sai das comparações até alguém conferir o site do provedor e mandar `/oferta <id> ok`. Se as taxas mudaram, atualize o `ofertas.json` (com a nova data em `verificado_em`) e reinicie o robô.
- Uma condição que a equipe conseguiu também pode entrar na vitrine: `/oferta nova …`. Para o cliente, ela aparece como "proposta que a Automine obteve", e a equipe passa o contato para ele contratar.

## Preços de compra comparados entre clientes

Com o XML das notas de compra, o robô compara o preço que o cliente paga com o que **outras empresas clientes** pagam pelo mesmo produto, sem identificar ninguém (cláusula 9.3):

- Só produtos com **código de barras (GTIN)** e na mesma unidade (caixa com caixa, unidade com unidade).
- O cliente vê só a **mediana**, e só quando há pelo menos **3 outras empresas** com compras nos últimos 180 dias: primeiro do mesmo estado; sem 3 no estado, do país. Cada empresa conta uma vez, pelo seu preço médio.
- Diferenças abaixo de 5% ficam de fora (não pagam a negociação), e acima de 60% também (quase sempre é embalagem ou produto diferente). Os limites ficam em `/ref fornecedores.benchmark_*`; o mínimo de 3 empresas não deve baixar.
- Soma-se à economia "melhor preço que você já pagou" sem contar duas vezes: a comparação parte do melhor preço do próprio cliente.
- A **equipe** vê no `/ops OP-n` os fornecedores mais baratos, com CNPJ, preço e data. Use para pedir cotação em nome do cliente, **sem citar outras empresas nem os preços delas**.
- Clientes encerrados saem da comparação, e os preços deles são apagados no `/encerrar`.

## Economia medida nos documentos (cláusula 7.3)

Depois de implementada, cada economia é **medida** com os documentos do mês: a diferença de taxa, preço ou tarifa é aplicada ao que o cliente vendeu ou comprou naquele mês. Se as vendas caem, a economia medida cai junto.

| Economia | Documento que mede | Conta |
|---|---|---|
| Taxa negociada com a maquininha atual | extrato da mesma maquininha | (taxa antes − taxa do mês) × vendas do mês, modalidade por modalidade |
| Troca de maquininha | extrato da maquininha nova | o mesmo, mais a antecipação e o aluguel que deixaram de ser pagos |
| Aluguel ou antecipação | extrato da maquininha | valor antes − valor do mês |
| Preço de compra (melhor preço próprio ou comparação entre clientes) | XML das notas de compra do mês | (preço antes − preço pago) × quantidade, só para o mesmo produto e unidade |
| Tarifas bancárias | extrato do mesmo banco | tarifas antes − tarifas do mês |

- Só conta extrato do **mês inteiro**, com até 5 dias de folga no começo e no fim. Extratos que se sobrepõem contam uma vez: vale o que cobre mais dias e, empatados, o mais recente (uma correção).
- Compras só são medidas depois do prazo de documentos do mês, porque as notas chegam aos poucos.
- Sem documento que meça, vale a economia **presumida** (cláusula 7.4).
- O robô **nunca** muda um valor lançado pela equipe (`/realizado`) nem um mês já faturado. Se um documento novo der outro valor, a equipe recebe um aviso, uma vez, e decide.
- Medição abaixo da metade do esperado (por exemplo, a maquininha voltou a cobrar a taxa antiga) vai só para a equipe, com urgência. Nos outros casos, o cliente recebe o valor medido.
- A conta, com a linha de base e o método, vai no demonstrativo da fatura (cláusula 8.1). O cliente vê o histórico em `DETALHES OP-n`.

## Documentos que o robô pede

**Diagnóstico inicial** (Simples Nacional):

- extratos do PGDAS-D e guias DAS pagas: últimos 12 meses
- resumo da folha e pró-labore: 12 meses
- extratos da maquininha: 3 meses
- contrato ou tela de taxas da maquininha
- XML das notas de compra: 3 meses
- contas de energia: 12
- contas de água: 6
- contas de telefone e internet: 3
- extratos bancários: 3 meses

Para Lucro Presumido ou Real, o robô pede DARFs e relatórios de faturamento no lugar do PGDAS-D e do DAS. Ele explica ao cliente onde encontrar cada documento.

**Todo mês, até o 5º dia útil** (`MONTHLY_DUE_BUSINESS_DAY`):

- Sempre: faturamento (PGDAS-D ou relatório de vendas) e as guias de impostos pagas.
- Uma vez enviados, passam a ser exigidos todo mês: folha, extrato da maquininha, contas de energia, água e telefone, e extrato bancário. A análise depende da série histórica.

Para dispensar ou exigir um documento de um cliente: `/dispensar <cliente> conta_agua` ou `/exigir <cliente> folha`.

## Bloqueio por falta de documentos

| Quando | O que acontece |
|---|---|
| 2 dias úteis antes do prazo | lembrete ao cliente |
| no 5º dia útil | aviso de "vence hoje" |
| depois do prazo | notificação formal com a data do bloqueio (prazo + 5 dias úteis, `LOCK_GRACE_BUSINESS_DAYS`) |
| na data do bloqueio | acesso suspenso: o cliente só consegue enviar documentos, ver pendências, falar com a equipe e pagar faturas |
| ao enviar o que falta | acesso liberado na hora, sozinho |

Comandos: `/bloquear <cliente> motivo` (bloqueio manual, que só a equipe libera) e `/desbloquear <cliente>`. A suspensão não interrompe as comissões das economias já implementadas (cláusula 5.4).

## Faturas

- No dia útil seguinte ao prazo dos documentos, o robô emite o **demonstrativo e a fatura** (`FAT-AAAA-n`), com PDF e **PIX copia e cola**, com vencimento em 10 dias (`INVOICE_DUE_DAYS`).
- O cliente tem **5 dias úteis para contestar** (`CONTESTO` + motivo). Depois disso, os itens contam como aceitos (cláusula 8.2).
- Para faturas atrasadas, o robô lembra o cliente com 1, 7 e 15 dias de atraso. Aos 15 dias, a equipe é avisada (cláusula 8.5 permite suspender).
- Confirmou o PIX no banco? `/pago FAT-2027-3`. Errou algo? `/cancelar FAT-2027-3 motivo` e `/fatura <cliente> 2027-01` para reemitir.
- O cliente pede a segunda via com `PIX`.

## Comandos da equipe

`<cliente>` pode ser o CNPJ, `#id` ou o telefone.

| Comando | Para quê |
|---|---|
| `/status` | visão geral do dia, conexão do WhatsApp e monitor externo |
| `/clientes [ativos\|bloqueados\|assinatura\|cadastro\|encerrados\|busca]` | lista de clientes |
| `/cliente <busca>` | ficha completa |
| `/docs <cliente>` · `/doc <id> [ok \| tipo <tipo> [AAAA-MM]]` | documentos; corrigir o tipo e reler |
| `/anexar <cliente> [tipo] [AAAA-MM]` | na legenda de um arquivo: anexa um documento ao cliente |
| `/contrato <cliente>` | contrato e situação da assinatura |
| `/ativar <cliente> [forcar]` · `/recusar <cliente> <motivo>` | decidir uma assinatura que foi para revisão |
| `/vincular <telefone> <cliente>` | liberar outro número para o mesmo cliente |
| `/msg <cliente> <texto>` | mandar mensagem pelo robô |
| `/pausar <cliente\|telefone> [horas]` · `/retomar …` | silenciar o robô numa conversa |
| `/bloquear` · `/desbloquear` · `/dispensar` · `/exigir` · `/encerrar` | acesso e obrigações |
| `/ops [cliente\|OP-n] [validacao\|estimadas\|validadas\|aprovadas\|implementadas\|descartadas]` | economias |
| `/reanalisar <cliente>` | refazer a análise |
| `/validar OP-n [mensal] [pontual] [nota]` | registrar o valor negociado |
| `/proposta OP-n debito=… vista=… 2a6=… 7a12=… [aluguel=…] [antecipacao=…]` | proposta de maquininha: calcula a economia com o volume real |
| `/taxas <cliente> <adquirente> debito=… vista=…` | informar as taxas contratadas atuais |
| `/ofertas [cliente]` · `/ofertas <cliente> prazo 0\|1\|30\|auto` | vitrine de maquininhas: o catálogo ou a comparação de um cliente; em quantos dias ele recebe hoje |
| `/oferta <id> [ok\|on\|off]` · `/oferta nova <id> <prazo> debito=… vista=… 2a6=… 7a12=… [pix=…] <provedor>, <plano>` | ver, confirmar a tabela, ligar, desligar ou cadastrar uma oferta |
| `/descartar OP-n` · `/aprovar OP-n` · `/implementado OP-n [AAAA-MM]` · `/realizado OP-n <valor> [AAAA-MM]` | ciclo da economia |
| `/fatura <cliente> [AAAA-MM]` · `/pago FAT-…` · `/cancelar FAT-… <motivo>` | faturas |
| `/ref [categoria.chave valor [fonte]]` | valores de referência das estimativas |
| `/custos` | gasto com IA (se estiver ligada) |
| `/resumo` | resumo do dia agora |

## Responder pelo celular

Quando alguém da equipe responde um cliente direto pelo celular do robô, o robô **fica quieto naquela conversa por 2 horas** (`HUMAN_PAUSE_MINUTES`), para não atropelar. Para devolver antes, use `/retomar <cliente>`.
