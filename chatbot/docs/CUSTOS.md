# Custos: quanto custa rodar o robô e onde economizar

## Desenvolvimento: R$ 0

- O **simulador** (`npm run simulate`, na pasta `worker/`) e os **testes** (`npm test`) rodam o robô inteiro no seu computador. Não usam WhatsApp, Cloudflare, IA paga nem consulta externa de CNPJ.
- A assinatura gov.br pode ser testada com certificados **de teste** gerados na hora, sem valor jurídico.
- Nenhum token de IA é gasto em desenvolvimento: no simulador e nos testes, a IA é um substituto local.

## Produção

| Item | Custo mensal | Observação |
|---|---|---|
| Robô no Cloudflare Workers + Durable Object (plano gratuito) | R$ 0 | Limites abaixo; o robô avisa antes de chegar neles |
| Gateway do WhatsApp num celular Android com Termux, ou num PC já ligado | R$ 0 | Só a energia e a internet do escritório |
| WhatsApp pelo gateway próprio | R$ 0 por mensagem | Só o chip pré-pago do número do robô |
| Leitura de documentos (pdftotext e OCR no celular; planilhas, OFX e XML no robô) | R$ 0 | Sem o gateway ler, os PDFs vão pelo conversor gratuito do Workers AI |
| IA para documentos difíceis (Gemma 4 no Workers AI) | R$ 0 | Dentro da cota gratuita diária ([detalhes](#ia-documentos-difíceis-e-conversa)) |
| Conversa com IA, para mensagens livres (Gemma 4 no Workers AI) | R$ 0 | Mesma cota gratuita; até 30 respostas por número por dia ([detalhes](#conversa-com-ia)) |
| Consulta de CNPJ (BrasilAPI) | R$ 0 | Pública e gratuita |
| Contrato em PDF e validação da assinatura gov.br | R$ 0 | Gerado e conferido no próprio robô; o cliente assina de graça no gov.br |
| Fatura com PIX "copia e cola" estático | R$ 0 de integração | Seu banco pode cobrar tarifa por PIX recebido em conta PJ; compare |
| Monitor externo (Healthchecks.io, plano gratuito) | R$ 0 | Avisa a equipe se o robô ou o WhatsApp caírem ([IMPLANTACAO.md](IMPLANTACAO.md#5-monitor-externo-gratuito)) |
| Vitrine de maquininhas e comparação de preços entre clientes | R$ 0 | Tabelas públicas e dados dos próprios clientes |
| Taxas de juros por banco, para o relatório mensal (Banco Central) | R$ 0 | Dados abertos, sem chave ([detalhes](#dados-públicos-e-busca-na-web)) |
| Relatório mensal de economia (PDF e WhatsApp) | R$ 0 | Gerado no próprio robô |
| Busca na web da equipe (`/pesquisar`, Brave) | opcional | Cerca de US$ 5 por mês de crédito, só se ligar ([detalhes](#dados-públicos-e-busca-na-web)) |
| **Total fixo** | **R$ 0 + chip** | |

## Limites do plano gratuito da Cloudflare

Valores da documentação oficial da Cloudflare, conferidos em dezembro de 2026. Os limites diários zeram à meia-noite UTC (21h em Brasília).

| Recurso | Limite gratuito | Uso do robô |
|---|---|---|
| Requisições ao Worker | 100 mil por dia | O gateway conecta uma vez e fica conectado; as mensagens dentro da conexão não contam como requisição ao Worker |
| Requisições ao Durable Object (mensagens, alarmes) | 100 mil por dia | Um alarme a cada 5 minutos (288 por dia), mais uma requisição por mensagem trocada; o "ping" do gateway, a cada 30 segundos, é respondido pela Cloudflare sem acordar o robô; pedidos sem o token param no Worker e não contam aqui |
| Tempo do Durable Object em memória | 13 mil GB-s por dia | Cabe o dia inteiro: o objeto dorme quando não há nada a fazer |
| Linhas lidas no banco | 5 milhões por dia | As consultas frequentes usam índices |
| Linhas gravadas no banco | 100 mil por dia | Dezenas por mensagem, um documento grava uma linha por MB |
| Armazenamento | 5 GB na conta, até 1 GB por Durable Object | O robô usa um só objeto ([veja abaixo](#armazenamento)) |
| Processamento por tarefa | 10 ms de CPU, com folga para picos ocasionais | Veja [quando o plano gratuito aperta](#quando-o-plano-gratuito-aperta) |
| Workers AI | 10 mil "neurons" por dia | Cerca de 70 documentos difíceis por dia no pior caso, ou pelo menos 400 respostas da conversa |

Se um limite diário estourar, as operações daquele tipo falham até a meia-noite UTC. O monitor externo avisa a equipe se o atendimento parar.

### Armazenamento

O banco guarda clientes, conversas e os documentos cifrados. Cada documento ocupa de 100 KB a 2 MB. Por exemplo, com 50 clientes mandando 8 documentos por mês, o banco cresce uns 100 a 150 MB por mês. Nesse ritmo, o 1 GB do plano gratuito dura de 6 a 9 meses.

- O `/status` mostra o espaço usado. A partir de 80% do limite (`STORAGE_LIMIT_MB`), a equipe recebe um aviso no `/status`, no resumo do dia e no `npm run status` do gateway.
- **Se o banco encher, o robô para de gravar**, e o atendimento para. Antes disso, passe para o Workers Paid (abaixo), que dá 10 GB por objeto, e mude `STORAGE_LIMIT_MB` para `10000`.
- Documentos de clientes encerrados saem sozinhos em até 30 dias (cláusula 9.5), e cadastros que nunca assinaram saem em 90 dias. O que comprova comissões fica pelos prazos do Anexo IV.

### Quando o plano gratuito aperta

No plano gratuito, cada tarefa tem 10 ms de CPU, e a Cloudflare tolera estouros ocasionais. Medições no robô publicado, num teste de ponta a ponta em dezembro de 2026:

| Tarefa | CPU por vez | Frequência |
|---|---|---|
| Mensagem comum da conversa | 0 a 6 ms | toda mensagem |
| Ler um documento (PGDAS, DAS, conta de luz, extrato da maquininha, OFX, NF-e) | 3 a 8 ms | cada documento |
| Análise completa com 10 economias | 16 ms | uma vez por mês por cliente |
| Conferir a assinatura gov.br | 19 ms | uma vez por cliente |
| Gerar o PDF do contrato | 25 a 31 ms | uma vez por cliente |
| Relatório mensal de economia (comparação e PDF) | cerca de 5 ms (medido fora da Cloudflare) | uma vez por mês por cliente |
| Declaração completa da LGPD (PDF e cópia em JSON) | 11 a 17 ms; cerca de 30 ms com 5 mil mensagens no histórico do número (medido fora da Cloudflare) | só quando alguém pede, no máximo uma por pessoa a cada 24 horas |

As medidas no robô publicado terminaram sem interrupção. As tarefas que passam de 10 ms são raras: uma vez por cliente, por mês ou por pedido de titular. Planilhas grandes e fotos lidas pela IA também podem passar. O robô faz uma tarefa pesada por vez. Se a Cloudflare interromper uma tarefa, o robô tenta de novo até 3 vezes. Se falhar nas três, o cliente recebe uma mensagem de erro, e a equipe recebe um aviso urgente que cita esta seção.

Se esse aviso aparecer, ou se o registro do Worker (`npx wrangler tail`, ou os logs do Worker no painel da Cloudflare) mostrar tarefas com resultado `exceededCpu`, passe para o **Workers Paid**:

- custa **US$ 5 por mês** e inclui 10 milhões de requisições, 1 milhão de requisições ao Durable Object e 400 mil GB-s por mês;
- cada tarefa pode usar até 30 segundos de CPU;
- dá 10 GB por Durable Object, com 5 GB-mês incluídos e US$ 0,20 por GB-mês acima disso;
- mantém os 10 mil neurons diários grátis do Workers AI e cobra US$ 0,011 por mil neurons acima disso;
- libera os modelos de IA maiores, como Kimi e DeepSeek.

A troca é feita no painel da Cloudflare, na página de planos do Workers, sem mudar nada no robô. No Workers Paid, crie também um **limite de gastos** nas configurações de cobrança da conta. Assim, um erro não vira cobrança alta.

## IA: documentos difíceis e conversa

A IA tem dois usos, com os mesmos tetos de gasto:

- **Documentos:** lê **apenas** o que as regras locais não entenderam, como uma foto sem OCR ou um documento fora do padrão.
- **Conversa:** entende as mensagens livres que não são opção do menu ([conversa com IA](#conversa-com-ia)).

**Padrão: Gemma 4 26B no Workers AI** (`@cf/google/gemma-4-26b-a4b-it`). Funciona no plano gratuito, lê fotos e devolve os dados no formato pedido. Custa US$ 0,10 por milhão de tokens de entrada e US$ 0,30 por milhão de saída, pagos com a cota gratuita diária de 10 mil neurons, que equivale a uns US$ 0,11 por dia.

- Por documento difícil, o robô manda até cerca de 8 mil tokens de entrada (texto limitado a 14 mil caracteres, mais a foto) e recebe até 2 mil de saída. Isso dá no máximo US$ 0,0014 por documento, ou cerca de 130 neurons.
- A cota diária cobre uns 70 documentos difíceis no pior caso, e mais no caso típico. Quando ela acaba, o documento vai para a equipe conferir, como acontece com a IA desligada.
- Tetos (segredos ou variáveis): US$ 1 por cliente por mês (`LLM_BUDGET_CLIENT_MONTH_USD`) e US$ 2 por dia no total (`LLM_BUDGET_DAY_USD`).
- `/custos` mostra o gasto do mês.

### Conversa com IA

Mensagens com mais de 3 palavras vão primeiro para a IA, que responde com os dados do próprio cliente ou leva ao item certo do menu ([OPERACAO.md](OPERACAO.md#conversa-com-ia)). Mensagens curtas e opções do menu não gastam nada.

- Cada resposta manda cerca de 1.200 tokens de entrada (as regras do serviço e os dados do cliente) e recebe até 500 de saída. Com o Gemma 4, isso dá no máximo US$ 0,0003 por resposta, ou cerca de 25 neurons. Se nenhum documento usar a cota, ela cobre pelo menos 400 respostas por dia.
- Cada número tem até 30 respostas da IA por dia. Passado o limite, ou acabada a cota, o robô responde pelo menu de sempre.
- `LLM_CHAT=0` desliga só a conversa; a leitura de documentos continua.

### Outros modelos (opcionais)

| Modelo | Onde | Preço por milhão de tokens (entrada / saída) | Plano |
|---|---|---|---|
| Gemma 4 26B (padrão) | Workers AI | US$ 0,10 / 0,30 | gratuito |
| DeepSeek V4.1 Flash | Workers AI (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`) | US$ 0,30 / 1,20 | Workers Paid |
| Kimi K2.6 | Workers AI (`@cf/moonshotai/kimi-k2.6`) | US$ 0,95 / 4,00 | Workers Paid |
| Kimi ou DeepSeek direto no provedor | API compatível com a da OpenAI | tabela do provedor | conta no provedor |

Para trocar de modelo no Workers AI, mude `LLM_MODEL` no `wrangler.jsonc` e rode `npx wrangler deploy`. Se o modelo recusar o pedido, a leitura volta sozinha para o `LLM_FALLBACK_MODEL`, que é o Gemma 4. O motivo pode ser falta de plano pago, falta de capacidade ou modelo retirado.

Para usar um provedor externo, defina:

- `LLM_PROVIDER_URL`: o endereço base, por exemplo `https://api.moonshot.ai/v1` para o Kimi ou `https://api.deepseek.com` para o DeepSeek;
- `LLM_PROVIDER_MODEL`: o nome do modelo, conforme a documentação do provedor;
- `LLM_PROVIDER_PRICES`: entrada e saída em US$ por milhão de tokens, por exemplo `0.60,2.50`; o robô usa esses valores nos tetos de gasto;
- o segredo `LLM_PROVIDER_KEY`, gravado com `npx wrangler secret put`.

O provedor externo tem prioridade, e o Workers AI vira a reserva.

**Antes de ligar um provedor externo**, confira duas coisas. O contrato promete ao cliente que os dados não treinam IA, então use só provedor que se comprometa com isso. E confira com o advogado o aviso de privacidade e a transferência internacional (Anexo IV).

**Recomendação:** fique no Gemma 4, que é gratuito e lê fotos. Troque só se a equipe estiver conferindo documentos demais por leitura errada.

## Dados públicos e busca na web

**Taxas de juros do Banco Central (gratuito, sem chave).** Toda semana, o robô baixa dos dados abertos do Banco Central as taxas de juros que cada banco cobrou de empresas na antecipação de recebíveis de cartão, no cheque especial, na conta garantida e no capital de giro. Na rotina de cada dia útil, o robô faz uma consulta pequena para ver se saiu semana nova e, quando sai, mais quatro para baixar as taxas. O relatório mensal usa essas taxas para comparar a antecipação e os juros do banco do cliente com o mercado. `MARKET_DATA=0` desliga.

**Busca do Google: não dá para usar.** A API de busca programável do Google (Custom Search JSON API) fechou para novos clientes e encerra em 1º de janeiro de 2027. Raspar a página de resultados viola os termos de uso e quebraria a cada mudança do Google.

**Busca do Brave (opcional).** O `/pesquisar` da equipe usa a API de busca do Brave. Ela não tem mais plano gratuito: dá um crédito mensal de US$ 5, que cobre cerca de mil buscas, e pede cartão de crédito. Sem a chave `BRAVE_SEARCH_KEY`, o comando só explica como ligar, e o resto do robô funciona igual. Os resultados vão só para a equipe, para conferir preços de concorrentes; o cliente vê um preço da web só depois de a equipe conferir na fonte e cadastrar.

## Onde a Automine pode economizar

1. **Não pague API oficial de WhatsApp enquanto o volume for pequeno.** Comece pelo gateway próprio com um número dedicado ([WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md)) e migre quando um banimento passar a custar mais do que a API.
2. **Reaproveite um celular Android antigo para o gateway.** Na tomada e no Wi-Fi, ele faz o papel do servidor, sem mensalidade.
3. **Fique no plano gratuito da Cloudflare até o robô avisar.** O aviso de espaço e as falhas repetidas por tempo de processamento são os sinais para passar ao Workers Paid (US$ 5 por mês).
4. **e-CNPJ A1 só se for necessário.** A pré-assinatura da Automine no contrato é opcional (`npm run pfx`). O contrato vale com a assinatura gov.br do cliente e o aceite registrado pelo robô. Compre o certificado só se algum cliente exigir.
5. **PIX estático em vez de boleto registrado.** Boleto costuma ter tarifa por título emitido ou pago. O PIX estático não exige integração paga. Para conciliar sozinho, veja a API PIX do seu banco em [MELHORIAS.md](MELHORIAS.md).
6. **Use valores de referência realistas** (`/ref`). Estimativas boas reduzem economias descartadas depois e o retrabalho da equipe.
