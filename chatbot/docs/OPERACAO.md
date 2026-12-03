# Operação: a rotina da equipe com o robô

A equipe fala com o robô pelo WhatsApp, a partir dos números em `ADMIN_NUMBERS` ou da conversa "Mensagem para você" do número do robô. Mande `/ajuda` para ver os comandos.

## O que chega para a equipe sozinho

- **Resumo do dia** às 9h e às 18h: pendências, documentos para conferir, economias para validar, contratos e faturas.
- **Contrato assinado:** a análise da assinatura e o PDF. Quando a assinatura confere por completo, o cliente já foi ativado. Caso contrário, use `/ativar` ou `/recusar`.
- **Documentos que pedem conferência** (`ADMIN_FORWARD_DOCS=revisar`): o arquivo e o que o robô entendeu dele.
- **Economias encontradas:** aviso na hora se passarem de R$ 2.000 por mês (`URGENT_SAVING_BRL`).
- **Erros:** qualquer falha numa conversa gera aviso com o número do cliente.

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
| **Em validação** | equipe | As que dependem de negociação (maquininha, fornecedor, energia). Negocie e registre: `/validar OP-12 850` ou, para maquininha, `/proposta OP-12 debito=0,99 vista=2,49 2a6=2,99 7a12=3,49` |
| **Validada** | cliente | Recebe o valor validado e responde `APROVO OP-12` ou `RECUSO OP-12`. Se não responder em 5 dias úteis e a economia for de até R$ 5.000/mês (`APPROVAL_LIMIT_BRL`), conta como aprovada (cláusula 6.2) |
| **Aprovada** | equipe | Execute a troca (maquininha, fornecedor…) e registre: `/implementado OP-12 2027-02` (mês em que a economia começa) |
| **Implementada** | robô | Todo mês lança a economia presumida (cláusula 7.4) e a inclui na fatura durante 24 meses (`CAPTURE_MONTHS`). Para registrar um valor medido, use `/realizado OP-12 910,50 2027-03` |
| **Descartada** | equipe | `/descartar OP-12 motivo` |

Para ajustar as taxas-alvo de maquininha e outros valores de referência das estimativas (com base nas propostas reais que a equipe consegue), use `/ref`. Exemplo: `/ref taxa_alvo.debito 0,99 proposta Stone jan/27`.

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
| `/status` | visão geral do dia |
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
| `/descartar OP-n` · `/aprovar OP-n` · `/implementado OP-n [AAAA-MM]` · `/realizado OP-n <valor> [AAAA-MM]` | ciclo da economia |
| `/fatura <cliente> [AAAA-MM]` · `/pago FAT-…` · `/cancelar FAT-… <motivo>` | faturas |
| `/ref [categoria.chave valor [fonte]]` | valores de referência das estimativas |
| `/custos` | gasto com IA (se estiver ligada) |
| `/resumo` | resumo do dia agora |

## Responder pelo celular

Quando alguém da equipe responde um cliente direto pelo celular do robô, o robô **fica quieto naquela conversa por 2 horas** (`HUMAN_PAUSE_MINUTES`), para não atropelar. Para devolver antes, use `/retomar <cliente>`.
