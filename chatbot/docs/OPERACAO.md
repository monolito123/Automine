# Operação: a rotina da equipe com o robô

A equipe fala com o robô pelo WhatsApp, a partir dos números em `ADMIN_NUMBERS` ou da conversa "Mensagem para você" do número do robô. Mande `/ajuda` para ver os comandos.

## O que chega para a equipe sozinho

- **Resumo do dia** às 9h e às 18h: pendências, documentos para conferir, economias para validar, contratos e faturas.
- **Contrato assinado:** a análise da assinatura e o PDF. Quando a assinatura confere por completo, o cliente já foi ativado. Caso contrário, use `/ativar` ou `/recusar`.
- **Documentos que pedem conferência** (`ADMIN_FORWARD_DOCS=revisar`): o arquivo e o que o robô entendeu dele.
- **Economias encontradas:** aviso na hora se passarem de R$ 2.000 por mês (`URGENT_SAVING_BRL`).
- **Economia medida:** quando os documentos do mês medem uma economia implementada (veja [abaixo](#economia-medida-nos-documentos-cláusula-73)). Se a medição ficar abaixo da metade do esperado, o aviso é urgente e o cliente não recebe nada até a equipe olhar.
- **Relatório de economia enviado:** um aviso por cliente, com a economia realizada e a economia aproximada da Automine. Se a comparação com o mês anterior der negativa, o aviso é urgente.
- **Contrato esperando os dados da Automine:** aviso urgente quando um cliente confirma o cadastro e falta `COMPANY_CNPJ`, `COMPANY_ENDERECO` ou `COMPANY_REPRESENTANTE_NOME` (veja [abaixo](#contrato-com-os-dados-da-automine)).
- **Fatura sem PIX:** aviso urgente quando a fatura sai sem a `COMPANY_PIX_CHAVE`, e de novo se o cliente pedir o PIX dela.
- **Taxas do Banco Central indisponíveis:** um aviso, se o robô nunca conseguiu baixar as taxas da semana ou se a última conferência tem mais de 14 dias. O relatório sai sem a comparação com o mercado até a consulta voltar.
- **Medição divergente:** chegou um documento que dá outro valor para um mês já faturado ou lançado pela equipe. O robô não muda nada sozinho; avisa uma vez.
- **Tabela de maquininha a conferir:** 7 dias antes de a tabela de uma oferta vencer e no dia do vencimento.
- **Documentos de cliente encerrado:** 7 dias antes de cada eliminação da cláusula 9.5 (veja [abaixo](#documentos-depois-do-encerramento-cláusula-95)).
- **Cadastro parado:** 7 dias antes de apagar os dados de quem começou o cadastro e não assinou (veja [abaixo](#cadastros-que-não-chegam-ao-contrato)). Também quando a pessoa pede para apagar.
- **Erros:** qualquer falha numa conversa gera aviso com o número do cliente.
- **Robô fora do ar:** quem avisa é o monitor externo, por e-mail ou outro canal configurado nele ([IMPLANTACAO.md](IMPLANTACAO.md#5-monitor-externo-gratuito)).

## A jornada do cliente

```
cadastro (CNPJ, representante) → contrato PDF → assinatura gov.br → acesso liberado
   → documentos do diagnóstico → economias imediatas → validação da equipe → aprovação do cliente
   → implementação → todo mês: documentos → demonstrativo + fatura PIX → relatório de economia
   → encerramento: faturas até o fim da captura de cada economia (cláusula 11.3)
```

## Contrato com os dados da Automine

O contrato sai preenchido com os dados do cliente (do cadastro e da consulta do CNPJ) e com os da Automine (segredos `COMPANY_*`, [IMPLANTACAO.md](IMPLANTACAO.md#2-segredos-e-dados-da-automine)). Sem o CNPJ, a sede ou o nome de quem assina pela Automine, o contrato não sai incompleto:

- o cliente fica sabendo que o contrato está sendo preparado e chega pelo WhatsApp; pode corrigir os dados dele enquanto espera (*2*);
- a equipe recebe um aviso urgente com o que falta, e o `/status` mostra quantos contratos estão esperando;
- gravado o dado que faltava (`npx wrangler secret put <NOME>`), o robô emite e envia sozinho cada contrato que esperava, em até 5 minutos e sem novo `deploy` (na hora, se o cliente mandar mensagem antes);
- enquanto espera, o prazo de 90 dias para apagar cadastros parados não corre contra o cliente.

O acesso às funções (documentos, economias, faturas e relatórios) só é liberado depois que o robô confere a assinatura gov.br no PDF devolvido ([CONTRATO.md](CONTRATO.md#assinatura-govbr-como-funciona)).

## Ciclo de cada economia (OP-n)

| Situação | Quem age | Como |
|---|---|---|
| **Estimada** | robô | Encontrada na hora, com a memória de cálculo. As que não dependem de terceiros (ex.: Fator R) o cliente já pode aprovar |
| **Em validação** | equipe | As que dependem de negociação (maquininha, fornecedor, energia, preço comparado com outros clientes). Negocie e registre: `/validar OP-12 850` ou, para maquininha, `/proposta OP-12 debito=0,99 vista=2,49 2a6=2,99 7a12=3,49` |
| **Validada** | cliente | Recebe o valor validado e responde `APROVO OP-12` ou `RECUSO OP-12`. Se não responder em 5 dias úteis e a economia for de até R$ 5.000/mês (`APPROVAL_LIMIT_BRL`), conta como aprovada (cláusula 6.2) |
| **Aprovada** | equipe | Execute a troca (maquininha, fornecedor…) e registre: `/implementado OP-12 2027-02` (mês em que a economia começa) |
| **Implementada** | robô | Todo mês **mede** a economia com os documentos do mês ([regras abaixo](#economia-medida-nos-documentos-cláusula-73)); sem documento que meça, lança a economia presumida (cláusula 7.4). Inclui na fatura durante 24 meses (`CAPTURE_MONTHS`). Para registrar um valor apurado de outro jeito, use `/realizado OP-12 910,50 2027-03`: o robô nunca muda o que a equipe lançou |
| **Descartada** | equipe | `/descartar OP-12 motivo` |

Para ajustar as taxas-alvo de maquininha e outros valores de referência das estimativas (com base nas propostas reais que a equipe consegue), use `/ref`. Exemplo: `/ref taxa_alvo.debito 0,99 proposta Stone jan/27`. As taxas-alvo de gateway online ficam em `taxa_alvo_online.*`, e a tarifa de referência por boleto em `bancos.custo_boleto`.

## Maquininhas: trocar ou negociar

Com o extrato da maquininha, o robô calcula quanto o cliente paga hoje em cada modalidade (débito, crédito à vista, parcelado, PIX) e mostra dois caminhos:

- **Trocar sozinho** por uma oferta da vitrine: a economia sai na hora, calculada sobre as vendas reais do cliente e na faixa de volume certa de cada oferta. A vitrine traz as tabelas publicadas pela InfinitePay (recebimento na hora, em 1 dia útil ou sem antecipação), pelo Mercado Pago (Point Pro 3, na hora; link de pagamento na hora, em 14 ou em 30 dias) e pela Ton (maquininha na hora ou em 1 dia útil; link de pagamento em 14 ou em 30 dias), em `worker/src/data/ofertas.json`. Cada oferta tem um canal: maquininha só concorre com a venda presencial, gateway online só com a venda pela internet.
- **Negociar** com a maquininha atual: vai para a equipe validar com `/proposta`.

O cliente escolhe. Aprovar um caminho descarta o outro, e os totais contam só o melhor dos dois, nunca a soma.

- **Cada período de vendas conta uma vez.** Extratos que se sobrepõem (o mesmo mês mandado de novo, ou um "últimos 90 dias" junto com o mês avulso) entram uma vez só, e a média mensal usa os dias que os extratos cobrem. Um mês passado mandado sozinho conta inteiro, mesmo sem vendas nos últimos dias; o mês corrente conta só pelos dias que já passaram, com no mínimo meio mês na conta, para não exagerar. O aluguel entra pela média dos meses inteiros.
- **Antecipação:** com a taxa contratada (tabela de taxas que o cliente mandou ou `/taxas <cliente> <adquirente> antecipacao=1,99`), a economia compara essa taxa com a taxa-alvo (`/ref taxa_alvo.antecipacao_am`). Sem ela, a estimativa corta 30% do que foi pago e sai com confiança baixa.
- **PIX sem contar duas vezes:** a economia de levar parte das vendas para o PIX usa a taxa média que sobra **depois** da troca ou da negociação, porque a redução da taxa já está naquela economia.
- Só entram ofertas que pagam **tão rápido quanto hoje**. O robô deduz o prazo do extrato; para corrigir: `/ofertas <cliente> prazo 0|1|30|auto`.
- Tabela marcada como só para clientes novos (`so_novos_clientes`, como a da Ton) não vai a quem já vende com a mesma marca: ele não conseguiria essas taxas mudando de plano. No `/ofertas <cliente>`, a equipe ainda vê essa oferta, com o aviso "só para clientes novos".
- A troca só aparece se economizar pelo menos R$ 30/mês e 3% do custo atual, para valer o trabalho de trocar.
- Elo, Amex e Hipercard custam mais: entram com a parcela de referência dessas bandeiras nas vendas (`/ref pagamentos.outras_bandeiras`, 10%).
- Cada tabela vale **120 dias** depois de conferida (`/ref pagamentos.validade_ofertas`). O robô avisa 7 dias antes. Vencida, a oferta sai das comparações até alguém conferir o site do provedor e mandar `/oferta <id> ok`. Se as taxas mudaram, atualize o `ofertas.json` (com a nova data em `verificado_em`) e publique o robô de novo (`npx wrangler deploy`).
- Uma condição que a equipe conseguiu também pode entrar na vitrine: `/oferta nova …` (com a palavra `online` depois do prazo, para gateway de venda online, em que o débito é opcional). Para o cliente, ela aparece como "proposta que a Automine obteve", e a equipe passa o contato para ele contratar.

### Vendas online e boleto

Venda por link de pagamento, loja virtual ou checkout não vira maquininha: o custo e a solução são outros. Por isso o robô separa o extrato por canal:

- **Como ele sabe o canal:** pela coluna de canal (canal de venda, meio de captura, origem) ou pelo que a linha diz ("Point", "maquininha", "TEF" contra "link de pagamento", "checkout", "e-commerce", "boleto"). Linha sem indicação ("Crédito", "Débito") conta como maquininha, a não ser que a maioria das vendas do arquivo seja online (relatório do checkout) ou, quando nenhuma linha diz nada, o nome do arquivo ou a legenda digam que é venda online. Menos de 3 vendas num canal é engano de rótulo e fica no outro. Gateways que só vendem online (Asaas, Pagar.me, Iugu, Stripe, PayPal, Vindi, Ebanx, Appmax, Yampi, Moip, Zoop, PagHiper, Efí) são online por inteiro.
- **Duas adquirentes no mesmo arquivo:** a parte online de quem também tem maquininha aparece como outra adquirente, por exemplo "Mercado Pago (online)". Cada parte tem as suas economias e é medida separada. Use o nome completo em `/taxas`, por exemplo `/taxas <cliente> Mercado Pago (online) vista=3,99`.
- **Troca só por outro gateway:** a parte online é comparada com as ofertas de gateway da vitrine (hoje, os links de pagamento do Mercado Pago e da Ton), nunca com maquininha. A troca vira "Trocar o gateway das vendas online (…) pelo …", com os passos de criar a conta e migrar os links e o checkout aos poucos, e é medida no extrato do gateway novo. Quem vende no débito pela internet fica sem comparação quando a oferta não tem débito; boleto fica fora da conta da troca.
- **Negociação:** a economia também pode vir da negociação com o gateway atual (`/proposta`), estimada contra as taxas-alvo de gateway (`/ref taxa_alvo_online.credito_vista`, 3,69%; débito 1,99%; 2 a 6x 4,29%; 7 a 12x 4,79%; PIX 0,99%), mais altas que as de maquininha porque venda sem cartão presente custa mais. Ajuste com as propostas reais que a equipe conseguir.
- **PIX no checkout:** a mesma conta do PIX da maquininha, com a taxa-alvo de PIX online.
- **Boleto:** tarifa fixa por boleto pago. O robô divide a tarifa pelos boletos pagos (vencidos e não pagos ficam fora) e compara com `/ref bancos.custo_boleto` (R$ 1,50). Aponta a economia a partir de R$ 0,30 por boleto e R$ 10/mês. Depois de negociar: `/proposta OP-n boleto=1,79`.
- **Resumo em PDF** que mistura maquininha e venda online não dá para separar: o robô negocia, mas não sugere troca. No `/ofertas <cliente>`, a equipe vê o aviso para pedir o extrato em planilha. O resumo também não diz quantos boletos foram pagos, então a economia de boleto só sai do extrato em planilha.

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
| Tarifa de boleto | extrato do mesmo gateway | (tarifa antes − tarifa do mês por boleto) × boletos pagos no mês. Sem boleto pago ali no mês (passou a emitir em outro lugar), vale a presunção |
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
- extratos da maquininha e do gateway online (link de pagamento, loja virtual, boleto): 3 meses
- contrato ou tela de taxas da maquininha ou do gateway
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
- Para faturas atrasadas, o robô lembra o cliente com 1, 7 e 15 dias de atraso. Aos 15 dias, a equipe é avisada (cláusula 8.5 permite suspender). Se o contrato já acabou, não há o que suspender: o aviso fala em protesto da duplicata (cláusula 8.4) e em negativação com aviso prévio (cláusula 8.5), e a decisão é da equipe.
- Confirmou o PIX no banco? `/pago FAT-2027-3`. Errou algo? `/cancelar FAT-2027-3 motivo` e `/fatura <cliente> 2027-01` para reemitir.
- O cliente pede a segunda via com `PIX`.
- **Sem a `COMPANY_PIX_CHAVE`**, a fatura sai sem o PIX copia e cola, o cliente fica sabendo que o código chega em seguida e a equipe recebe um aviso urgente. Gravada a chave, a rotina do dia seguinte gera o código de cada fatura em aberto e manda ao cliente.

## Relatório mensal de economia

No mesmo dia da fatura, logo depois dela, cada cliente ativo recebe o **relatório de economia** do mês faturado: o PDF (`Relatorio-REL-AAAA-n.pdf`) e um resumo no WhatsApp. O primeiro é o do mês em que o contrato começou.

**O que vai no relatório:**

- **Economia realizada** no mês, a mesma da fatura, e a acumulada desde o início.
- **Custos do mês** por frente (maquininha por modalidade, energia por kWh, compras por produto, tarifas e juros do banco) e os **custos ocultos**: aluguel, antecipação, tarifas, juros e multas.
- **Comparação com o relatório anterior.** No primeiro relatório, a comparação é com o mês anterior, pelos documentos que o cliente já mandou. Cada custo é comparado pelo preço unitário, aplicado ao volume do mês atual. Assim, vender ou consumir mais não esconde a queda do preço, e vender menos não vira economia. Na maquininha, a conta é feita modalidade por modalidade: vender mais no débito, que é mais barato, não conta como economia.
- **Economia aproximada da Automine:** só entram as frentes com economia implementada entre os dois meses. O resto aparece como "demais frentes". A comissão segue o demonstrativo da fatura (cláusula 8.1), não o relatório.
- **Economias novas** encontradas no mês, com o convite para aprovar (*2*).
- **Comparação com o mercado**, sempre com a fonte e a data (veja [abaixo](#comparação-com-o-mercado-dados-públicos)).

**Quando não sai:**

- Cliente sem nada para mostrar no mês (sem custo lido, economia ou comparação) não recebe relatório, e a rotina não tenta de novo.
- Cliente suspenso não recebe; ao voltar, recebe o do ciclo seguinte.
- Se a geração for interrompida 3 vezes (tempo de processamento), a equipe recebe um aviso urgente.

Em qualquer desses casos, a equipe manda o relatório de um mês com `/relatorio <cliente> AAAA-MM enviar`.

**Pela equipe:** `/relatorio <cliente> [AAAA-MM]` gera a prévia só para quem pediu (sem o mês, vale o mês anterior). Com `enviar` no fim, o relatório vai ao cliente. Refazer o mesmo mês mantém o código.

**Pelo cliente:** *8* no menu, ou um pedido escrito ("me manda o relatório de economia"), devolve o último relatório enviado. Antes do primeiro, o robô diz a data em que ele sai.

## Comparação com o mercado (dados públicos)

O robô compara os custos ocultos do cliente com fontes públicas que podem ser conferidas:

| Fonte | O que compara | Atualização |
|---|---|---|
| **Banco Central**: taxas de juros de operações de crédito, por banco (dados abertos, sem chave) | a taxa de antecipação contratada contra a de cada banco na antecipação de recebíveis de cartão; os juros do banco do cliente (cheque especial e conta garantida) contra a mediana dos bancos, com a alternativa do capital de giro | toda semana, na rotina do dia |
| **Tabelas públicas das maquininhas e gateways** (a vitrine, `/ofertas`) | taxas por modalidade, nas vendas reais do cliente | a equipe confere cada tabela a cada 120 dias |
| **Preços pagos por outras empresas clientes** (anônimos, mediana de pelo menos 3 empresas) | preço de compra do mesmo produto | a cada análise |

- `/mercado` mostra as taxas da semana em uso: a mediana, os 25% mais baratos, a menor e a maior de cada modalidade. `/mercado atualizar` consulta o Banco Central na hora.
- Semana com mais de 60 dias sai das comparações. Sem internet ou com a API fora do ar, vale a semana guardada.
- `MARKET_DATA=0` desliga a consulta.

**Por que não busca no Google:** a API de busca do Google fechou para novos clientes e encerra em 1º/1/2027, e raspar a página de resultados viola os termos de uso. Para a equipe pesquisar preços de concorrentes, há o `/pesquisar <termos>`, opcional, pela API do Brave (segredo `BRAVE_SEARCH_KEY`, [CUSTOS.md](CUSTOS.md#dados-públicos-e-busca-na-web)). Os resultados vão só para a equipe. Não ponha nome, CNPJ ou outro dado de cliente na busca: os termos vão para o Brave. Um preço achado na web só chega ao cliente depois de conferido na fonte e cadastrado: tabela de maquininha com `/oferta nova`, valor de referência com `/ref`.

## Conversa com IA

Mensagem com mais de 3 palavras vai primeiro para a IA, que entende o pedido inteiro. Mensagens curtas ("oi", "2", "contrato", "PIX") seguem pelas palavras-chave do menu, sem gastar IA. A IA pode:

- **responder** com os dados do próprio cliente (empresa, plano, economias, faturas em aberto, documentos pendentes, último relatório) e com as regras do serviço;
- **levar ao item do menu** certo (documentos, economias, faturas, PIX, contrato, relatório, dúvidas), respeitando a suspensão;
- **chamar a equipe** quando a resposta não está nos dados: o cliente recebe a mensagem de especialista e a equipe, um aviso urgente com a pergunta.

**Proteções:**

- Todo valor em R$, percentual e link da resposta tem de estar nos dados do cliente ou nas regras. Os links só podem ser dos domínios da Automine, do assinador e do gov.br. Se não estiverem, a resposta é descartada e o cliente recebe o menu.
- A IA não aprova, não contesta e não paga nada. Uma ação fora da lista é ignorada. Ela também nunca pede senha, código ou dados de cartão.
- Cada número tem até 30 respostas da IA por dia. A IA da conversa também respeita os tetos de gasto (`LLM_BUDGET_*`). Passado um limite, o robô volta ao menu de sempre.
- Quem ainda está no cadastro tira dúvidas sobre o serviço (planos, comissão, assinatura) sem dado de nenhum cliente, e o robô volta a pedir o CNPJ. Mensagem com CNPJ ou outro número longo não vai para a IA.
- O uso fica registrado com o propósito "conversa" no `/custos`. `LLM_CHAT=0` desliga a conversa com IA e mantém a leitura de documentos.

## Depois do encerramento: cobrança até o fim da captura (cláusula 11.3)

Encerrar o contrato não encerra as comissões: cada economia implementada continua faturada até o fim do seu período de captura (24 meses, `CAPTURE_MONTHS`). O robô cuida disso sozinho.

- **`/encerrar <cliente> <motivo>`** avisa o cliente pelo WhatsApp, por escrito: quais economias seguem faturadas e até quando, o prazo de 12 meses das economias apresentadas (cláusula 6.3) e o que acontece com os documentos (cláusula 9.5). A equipe vê na resposta o que segue faturado.
- **Fatura todo mês**, como antes, enquanto houver economia em captura, economia realizada sem fatura ou fatura em aberto. A fatura lembra que o contrato acabou e pede o extrato do mês, para a economia ser medida e não presumida (cláusula 7.4).
- **O cliente continua atendido nisso:** `FATURAS`, `PIX`, `CONTESTO` + motivo, `DETALHES OP-n`, `CONTRATO` e `ESPECIALISTA`. O extrato que ele manda mede a economia do mês na hora e conta como prova de comissão (não sai em 30 dias). Não há análise nova nem economias novas.
- **Acabou a captura e está tudo pago:** o robô só responde que o contrato está encerrado e encaminha quem pedir `ESPECIALISTA`. Arquivos não são mais guardados.
- **O cliente implementou sozinho uma economia que apresentamos?** Se foi em até 12 meses do encerramento, registre com `/implementado OP-n AAAA-MM` (mês em que começou): a cobrança volta sozinha (cláusulas 6.3 e 11.3). O robô recusa economia que nunca chegou ao cliente ou implementada depois do prazo.

## Documentos depois do encerramento (cláusula 9.5)

O contrato promete eliminar as cópias em até 30 dias depois do encerramento, guardando o que a lei exige ou o que serve para cobrar e defender as comissões. O robô faz isso sozinho, em grupos, com os prazos do Anexo IV:

| Grupo | Quais documentos | Até quando |
|---|---|---|
| Contrato assinado | o PDF assinado | fica: é registro da Automine, como as faturas |
| Provas de comissão | documentos das frentes com economia aprovada, implementada ou realizada (linha de base e medição), e tudo o que chega depois do encerramento | 5 anos depois do término ou do vencimento ou pagamento da última fatura, o que vier por último; nunca com fatura em aberto |
| Economias apresentadas | documentos das frentes com economia apresentada ao cliente e não aprovada | 12 meses depois do término: se o cliente implementar sozinho nesse prazo, a comissão é devida (cláusulas 6.3 e 11.3) |
| Cópias operacionais | todo o resto | até 30 dias depois do término (no último dia útil do prazo) |
| Texto do histórico de mensagens | as conversas pelo canal oficial (aprovações, contestações, avisos) | junto com as provas de comissão; fica o registro de cada mensagem (número, sentido, tipo e data), sem o texto |

- O `/encerrar` já mostra esse plano, com as datas. `/guardar <cliente>` mostra de novo.
- A equipe recebe um aviso **7 dias antes** de cada eliminação, para baixar o que precisar (`/docs` e `/doc <id>`). Se a data já passou quando o aviso sai (cliente encerrado antes desta rotina existir, robô parado), a eliminação fica para 7 dias depois do aviso: nada sai sem aviso.
- **Cobrança, contestação ou processo?** `/guardar <cliente> <motivo>` segura tudo até `/guardar <cliente> fim`. Ao liberar, cada eliminação ganha um aviso novo.
- Eliminar apaga o arquivo e o que o robô leu dele (valores, resumo, nome do arquivo). Fica só o registro (tipo, competência, tamanho, hash e data), marcado com 🗑️ no `/docs`, para a auditoria.
- **CPF fora do histórico:** o CPF digitado na conversa (no cadastro ou depois) é guardado mascarado no histórico de mensagens (`***.456.789-**`). O cadastro e o contrato guardam o CPF completo, porque precisam dele. O histórico gravado antes desta regra é mascarado uma vez, na primeira rotina diária.
- **Cópias de segurança:** a Cloudflare guarda o histórico do banco dos últimos 30 dias, para restaurar com `npm run restaurar` ([IMPLANTACAO.md](IMPLANTACAO.md#6-cópias-de-segurança-e-restauração)). O que sai do banco some desse histórico em até 30 dias, que é o rodízio prometido no Anexo IV. Se o banco for restaurado a um instante anterior, a rotina apaga de novo o que já tinha saído.
- **No aparelho do gateway**, cada mensagem recebida fica guardada só até o robô confirmar que a recebeu. As poucas que o robô nunca confirma vão para `estado/nao-entregues` (o `npm run status` do gateway mostra quantas, para a equipe conferir) e saem sozinhas 30 dias depois.

## Cadastros que não chegam ao contrato

Quem começa o cadastro informa CNPJ, nome, CPF e e-mail e recebe um contrato com esses dados. Se a pessoa some, os dados não têm mais finalidade e saem sozinhos (LGPD, arts. 15 e 16):

- **Prazo:** 90 dias sem nenhuma mensagem da pessoa (`SIGNUP_KEEP_DAYS`, mínimo 30). Qualquer resposta reinicia a contagem.
- **Aviso 7 dias antes:** a pessoa recebe um último convite para concluir, com a data (o robô oferece o contrato de novo ou repete a pergunta que ficou sem resposta), e a equipe recebe o aviso no resumo. `/guardar <cliente> <motivo>` segura; `/guardar <cliente>` mostra a data.
- **O que sai:** o cadastro da empresa, os números ligados a ele, os contratos não assinados (registro e PDF), os arquivos que a pessoa mandou, o histórico de mensagens desses números e os avisos da equipe sobre o cadastro. A auditoria continua mostrando o que aconteceu e quando, mas as ações da pessoa passam a constar como "titular", sem o telefone. O registro da eliminação guarda só o CNPJ, para responder a quem perguntar o que foi feito com os dados.
- **A pedido:** respondendo `APAGAR` (ou "apagar meus dados") antes de assinar, a pessoa apaga tudo na hora (LGPD, art. 18, VI) e a equipe é avisada. Se já houver contrato assinado em conferência ou guarda pedida, o pedido vai para a equipe, que responde em até 15 dias (registrado no `/lgpd`, com lembretes).
- **Números que só mandaram mensagem**, sem confirmar a empresa, saem no mesmo prazo, sem aviso.
- **Ficam de fora:** contrato assinado esperando `/ativar` ou `/recusar` (a equipe precisa decidir) e empresa que já foi cliente (essa segue a cláusula 9.5).
- O que já chegou à equipe pelo WhatsApp (resumos e avisos) continua no celular dela. O histórico de restauração do banco perde o cadastro em até 30 dias.

## Pedidos do titular (LGPD)

Qualquer pessoa que fala com o robô pode, em qualquer fase (inclusive com o atendimento suspenso por falta de documentos), exercer os direitos da LGPD pela conversa:

| A pessoa escreve | O robô faz |
|---|---|
| `MEUS DADOS`, "LGPD", "quais dados vocês têm sobre mim?" | manda na hora o resumo (art. 19, I): cadastro com CPF e e-mail mascarados, documentos guardados por tipo e período, contrato, economias, faturas, número de mensagens, para quê e até quando (com o contrato encerrado, a data de cada grupo da cláusula 9.5) |
| `DECLARAÇÃO COMPLETA` ("cópia dos meus dados") | gera e manda na hora a declaração completa (art. 19, II) em PDF: cada dado guardado com a origem (e "nenhum" quando não há registro), finalidades, bases legais, critérios (inclusive a suspensão automática da cláusula 5.3 e o direito de pedir revisão, art. 20), compartilhamento, guarda e direitos. Junto vai a cópia eletrônica em JSON (art. 19, § 3º), com o CPF e o e-mail completos, os contratos, os documentos, as economias, as faturas, as mensagens deste número e os pedidos LGPD. O pedido fica registrado como respondido, e a equipe recebe o PDF |
| `CÓPIA DOS DOCUMENTOS` ("quero a cópia dos meus documentos") | devolve os arquivos que a pessoa mandou por este número e seguem guardados, 30 por vez, dos mais recentes aos mais antigos. Um novo pedido nas 24 horas seguintes continua de onde o anterior parou; com tudo enviado, um envio completo novo só 24 horas depois. A equipe vê o pedido no resumo do dia |
| `CORRIGIR e-mail nome@empresa.com.br` ("atualizar meus dados") | registra o pedido de correção (art. 18, III) e repassa à equipe cada mensagem com o dado certo. Antes da assinatura, o cadastro tem o próprio *corrigir* |
| `APAGAR MEUS DADOS` ("excluir meu cadastro") | antes da assinatura, `APAGAR` apaga na hora. Com contrato em vigor, explica que os dados são necessários para cumpri-lo (art. 7º, V), mostra o que acontece depois do encerramento e registra o pedido para a equipe. Com contrato encerrado, mostra o prazo de cada grupo de documentos |
| `APAGAR` sozinho, depois de assinar | pergunta se a pessoa quer pedir a eliminação dos dados |

- **Só os dados da própria pessoa:** a declaração, a cópia em JSON e a cópia dos documentos de um número não trazem o CPF, o e-mail nem as mensagens de outros números da mesma empresa. Os documentos mandados por outros números (ou anexados pela equipe) só saem para quem os mandou; se a pessoa precisar deles (ela é orientada a responder *ESPECIALISTA*), a equipe recebe cada arquivo com `/doc <id>` e encaminha.
- **Pedido repetido:** a mesma declaração é reenviada se o pedido se repetir em 24 horas. Os arquivos da declaração ficam guardados por 30 dias para esse reenvio e depois saem; o registro do pedido fica.
- **Se a geração falhar** (o robô registra o erro no log do Worker), o pedido segue como antes: a equipe recebe o aviso urgente com o prazo de 15 dias, e o próximo pedido da pessoa tenta gerar de novo.
- Correção e eliminação têm **15 dias** de prazo. A equipe recebe o aviso na hora, de novo 3 dias antes do vencimento e no atraso; o `/status` mostra quantos estão abertos.
- A equipe responde pela conversa (pelo celular ou `/msg`) e registra: `/lgpd <cliente> ok [nº] [nota]`. `/lgpd` lista os abertos; `/lgpd <cliente>` mostra o histórico de pedidos do cliente.
- O mesmo pedido repetido não gera novo aviso; cada pessoa tem os seus pedidos, e o pedido e a resposta ficam na auditoria. No `/lgpd <cliente>`, as declarações geradas na hora aparecem como "respondido (pelo robô)".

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
| `/lgpd [cliente]` · `/lgpd <cliente> ok [nº] [nota]` | pedidos de titulares (LGPD) com prazo de 15 dias: listar e registrar a resposta |
| `/guardar <cliente> [motivo \| fim]` | documentos de cliente encerrado (cláusula 9.5) e dados de cadastro parado: ver o plano e as datas, segurar ou liberar a eliminação |
| `/ops [cliente\|OP-n] [validacao\|estimadas\|validadas\|aprovadas\|implementadas\|descartadas]` | economias |
| `/reanalisar <cliente>` | refazer a análise |
| `/validar OP-n [mensal] [pontual] [nota]` | registrar o valor negociado |
| `/proposta OP-n debito=… vista=… 2a6=… 7a12=… [aluguel=…] [antecipacao=…] [boleto=…]` | proposta de maquininha ou gateway: calcula a economia com o volume real (boleto em R$ por boleto pago) |
| `/taxas <cliente> <adquirente> debito=… vista=… [antecipacao=…]` | informar as taxas contratadas atuais, inclusive a de antecipação (% ao mês) |
| `/ofertas [cliente]` · `/ofertas <cliente> prazo 0\|1\|30\|auto` | vitrine de maquininhas e gateways online: o catálogo ou a comparação de um cliente, canal por canal; em quantos dias ele recebe hoje |
| `/oferta <id> [ok\|on\|off]` · `/oferta nova <id> <prazo> [online] debito=… vista=… 2a6=… 7a12=… [pix=…] <provedor>, <plano>` | ver, confirmar a tabela, ligar, desligar ou cadastrar uma oferta (online: débito opcional) |
| `/descartar OP-n` · `/aprovar OP-n` · `/implementado OP-n [AAAA-MM]` · `/realizado OP-n <valor> [AAAA-MM]` | ciclo da economia |
| `/fatura <cliente> [AAAA-MM]` · `/pago FAT-…` · `/cancelar FAT-… <motivo>` | faturas |
| `/ref [categoria.chave valor [fonte]]` | valores de referência das estimativas |
| `/relatorio <cliente> [AAAA-MM] [enviar]` | relatório de economia: prévia para a equipe ou, com `enviar`, para o cliente |
| `/mercado [atualizar]` | taxas de juros para empresas no Banco Central, as usadas no relatório |
| `/pesquisar <termos>` | busca na web para conferir preços de concorrentes (opcional, `BRAVE_SEARCH_KEY`) |
| `/custos` | gasto com IA (leitura de documentos e conversa) |
| `/resumo` | resumo do dia agora |

## Responder pelo celular

Quando alguém da equipe responde um cliente direto pelo celular do robô, o robô **fica quieto naquela conversa por 2 horas** (`HUMAN_PAUSE_MINUTES`), para não atropelar. Para devolver antes, use `/retomar <cliente>`.
