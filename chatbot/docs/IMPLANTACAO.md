# Colocar o robô no ar (Cloudflare + celular, sem servidor)

Tempo: cerca de uma hora. Custo: R$ 0. Você só precisa do chip do número do robô e de um celular Android que fique na tomada.

> **Situação em 05/12/2026:** o passo 1 já está feito. O robô está no ar em `https://automine-bot.automine40.workers.dev`, e o `GATEWAY_TOKEN` e a `STORAGE_KEY` do passo 2 já estão gravados (os valores foram entregues à equipe em separado). Falta o resto do passo 2 (celulares da equipe e dados da Automine), o gateway no celular do robô (passo 3) e o monitor externo (passo 5). O banco está vazio: o teste com uma empresa fictícia foi desfeito com a restauração.

## Como fica

- **O robô** roda na Cloudflare, num Worker com um Durable Object, no **plano gratuito**. Ali ficam o banco, os documentos cifrados, as rotinas do dia, o contrato e as faturas. Não há servidor para alugar nem manter.
- **O gateway** liga o número do robô ao WhatsApp como "aparelho conectado". Ele roda num **celular Android com o Termux** ou em qualquer PC que fique ligado. Abre uma conexão de saída para o Worker: não precisa de IP fixo nem de porta aberta.
- O próprio celular do robô pode rodar as duas coisas: o WhatsApp do número e o gateway no Termux.

## O que você precisa

- Um **número de WhatsApp só para o robô**. Veja o porquê em [WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md).
- Um **celular Android** para o gateway, de preferência sempre na tomada e no Wi-Fi do escritório. Pode ser um aparelho antigo, com Android 7 ou mais novo.
- Uma **conta gratuita na Cloudflare**. A Automine já usa a Cloudflare para o site.
- Um **computador com Node.js 22.12** ou mais novo (Windows, Mac ou Linux). Ele serve para publicar o robô, agora e nas atualizações.
- Uma conta gratuita no **Healthchecks.io**, para saber se algo cair (passo 5, recomendado).

## 1. Publicar o robô na Cloudflare

No computador:

```bash
git clone https://github.com/monolito123/Automine.git
```

```bash
cd Automine/chatbot/worker
```

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler deploy
```

O `login` abre o navegador para autorizar a sua conta. No primeiro `deploy`, a Cloudflare pode pedir um subdomínio `workers.dev`. No fim, o `deploy` mostra o endereço do robô, como `https://automine-bot.SUA-CONTA.workers.dev`. Abra esse endereço no navegador: deve aparecer "Automine — robô de WhatsApp no ar."

## 2. Segredos e dados da Automine

Cada comando abaixo pede o valor no terminal. Segredos nunca vão para o Git nem para o `wrangler.jsonc`.

**Senha do gateway.** Gere com o comando abaixo e copie o resultado:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

```bash
npx wrangler secret put GATEWAY_TOKEN
```

**Chave dos documentos.** Gere, copie e **guarde num cofre de senhas**. Sem ela, os documentos cifrados não abrem:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

```bash
npx wrangler secret put STORAGE_KEY
```

**Celulares da equipe** (DDI + DDD + número, separados por vírgula, ex.: `5511911468446`). Eles recebem os avisos e podem usar os comandos (`/status`, `/clientes`…). Se ficar vazio, vale a conversa "Mensagem para você" do próprio número do robô.

```bash
npx wrangler secret put ADMIN_NUMBERS
```

**Dados da Automine no contrato e nas faturas.** Grave um por vez:

```bash
npx wrangler secret put COMPANY_CNPJ
```

```bash
npx wrangler secret put COMPANY_ENDERECO
```

```bash
npx wrangler secret put COMPANY_REPRESENTANTE_NOME
```

```bash
npx wrangler secret put COMPANY_REPRESENTANTE_CPF
```

```bash
npx wrangler secret put COMPANY_PIX_CHAVE
```

Sem o CNPJ, a sede ou o nome do representante, o contrato não sai: o cliente fica sabendo que o contrato chega em seguida, a equipe recebe um aviso, e o robô envia sozinho cada contrato que esperava assim que o dado for gravado. Sem a chave PIX, as faturas saem sem o PIX copia e cola, e o código vai ao cliente na rotina do dia seguinte à gravação da chave. O `/status` mostra o que falta.

Os outros dados (razão social, e-mail, WhatsApp de vendas, site, foro) já vêm preenchidos com os da Automine. Para mudar algum, grave do mesmo jeito (`COMPANY_EMAIL`, `COMPANY_WHATSAPP`, `COMPANY_SITE`, `COMPANY_CIDADE_FORO`, `COMPANY_RAZAO_SOCIAL`, `COMPANY_REPRESENTANTE_CARGO`, `COMPANY_PIX_CIDADE`).

**Certificado A1 da Automine (opcional).** Com um e-CNPJ, o robô pré-assina cada contrato antes de enviar:

```bash
npm run pfx -- caminho/do/certificado.pfx
```

O comando pede a senha do certificado e grava a chave e o certificado como segredos, sem salvar nada no disco.

**Busca na web da equipe (opcional).** O `/pesquisar` usa a API de busca do Brave, que cobra por uso, com um crédito mensal de US$ 5, e pede cartão ([CUSTOS.md](CUSTOS.md#dados-públicos-e-busca-na-web)). Crie a chave em api-dashboard.search.brave.com e grave:

```bash
npx wrangler secret put BRAVE_SEARCH_KEY
```

Os segredos valem na hora, sem novo `deploy`. Os ajustes que não são segredo estão no fim deste guia.

## 3. Instalar o gateway no celular (Termux)

1. Instale o **Termux** e o **Termux:Boot** pelo [F-Droid](https://f-droid.org/packages/com.termux/). Não use a Play Store, cuja versão está desatualizada. Abra o Termux:Boot uma vez, para ele ligar o gateway quando o celular reiniciar.
2. Em **Configurações → Apps → Termux → Bateria**, escolha **Sem restrições**. Faça o mesmo com o Termux:Boot. Em aparelhos Xiaomi, Samsung e Huawei, veja também as dicas do seu modelo em [dontkillmyapp.com](https://dontkillmyapp.com).
3. No Termux:

```bash
pkg install -y git
```

```bash
git clone https://github.com/monolito123/Automine.git
```

```bash
cd Automine/chatbot/gateway && sh scripts/termux-instalar.sh
```

Se o repositório for privado, o `git clone` pede usuário e senha. Use um token do GitHub somente leitura como senha: em **Settings → Developer settings → Fine-grained tokens**, dê acesso só a este repositório, com **Contents: Read**.

O script instala o Node.js, a leitura de PDF (`pdftotext`) e o OCR em português (`tesseract`). Com eles, o texto dos documentos é extraído no próprio celular, de graça. O script também cria o `.env` e o arquivo que liga o gateway no boot.

4. Preencha o `.env`:

```bash
nano .env
```

Preencha duas linhas: `BOT_URL`, com o endereço do passo 1, e `GATEWAY_TOKEN`, com a mesma senha gravada no Worker. Salve com `Ctrl+O` e saia com `Ctrl+X`.

5. Conecte o número do robô:

```bash
npm run parear -- 55DDDNUMERO
```

Aparece um **código de 8 dígitos**. No WhatsApp do número do robô, vá em **Aparelhos conectados → Conectar um aparelho → Conectar com número de telefone** e digite o código. Quando o log mostrar "conectado ao WhatsApp", pare com `Ctrl+C` e deixe rodando de vez:

```bash
npm run rodar
```

O `rodar` mantém o celular acordado e reinicia o gateway se ele cair. Se o celular reiniciar, o Termux:Boot liga o gateway sozinho.

6. Confira:

```bash
npm run status
```

Depois, de outro celular, mande "oi" para o número do robô: ele responde com o cadastro. Do celular da equipe, mande `/status`.

> O WhatsApp desconecta os aparelhos conectados se o celular principal ficar **14 dias sem uso**. Abra o WhatsApp no celular do robô pelo menos uma vez por semana.

### Gateway num PC (em vez do celular)

Qualquer computador que fique ligado, com Node.js 22 ou mais novo:

```bash
cd Automine/chatbot/gateway && npm ci --omit=dev && cp .env.example .env
```

Preencha o `.env` como no celular, mas deixe `PAIRING_PHONE` vazio. Depois rode o pareamento e escaneie o QR code que aparece no terminal (**Aparelhos conectados → Conectar um aparelho**):

```bash
npm run parear
```

No Linux e no Mac, deixe rodando com `npm run rodar`. No Windows, use `npm start` e crie uma tarefa no Agendador de Tarefas para ligar o gateway com o computador. Para ler PDFs e fotos no PC, instale o `poppler` (pdftotext) e o `tesseract` com o idioma português. Sem eles, o robô lê os PDFs com texto sozinho, e as fotos vão para a IA.

**Só um gateway por vez.** Se um segundo gateway conectar, ele assume e o primeiro se desliga. Por isso, o `rodar` não religa um gateway substituído.

## 4. Ajuste do ritmo de envio (opcional)

O `.env` do gateway já vem com um ritmo de envio parecido com o de uma pessoa: até 20 mensagens por minuto, com "digitando…" e pausas. Ele também marca as mensagens como lidas e recusa ligações com uma mensagem de texto. Os valores estão explicados no próprio arquivo. Leia [WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md) antes de mudar.

## 5. Monitor externo (gratuito)

Se o robô parar, ele não consegue avisar ninguém. Por isso, ele manda um sinal a cada 5 minutos para um serviço de fora. Esse serviço avisa a equipe quando os sinais param ou chegam com falha.

1. Crie uma conta em [healthchecks.io](https://healthchecks.io). O plano gratuito (Hobbyist) monitora até 20 verificações, e o robô usa uma.
2. Crie uma verificação, por exemplo "Robô Automine", com agenda simples: **Period** de 5 minutos e **Grace Time** de 5 minutos.
3. Em **Integrations**, confira quem recebe o aviso. O e-mail da conta já vem configurado. Veja ali os outros canais do plano.
4. Copie a URL de ping (`https://hc-ping.com/…`) e grave no Worker:

```bash
npx wrangler secret put HEALTHCHECK_URL
```

5. Do celular da equipe, mande `/status`. A linha "Monitor externo" mostra o último sinal.

| Situação | Quando chega o aviso |
|---|---|
| Robô parado na Cloudflare (conta suspensa, erro de implantação) | depois de 10 minutos sem sinal (Period + Grace Time) |
| Celular do gateway desligado, sem internet ou com o Termux fechado pelo Android | uns 6 minutos depois: 3 para o robô notar a falta de sinal e 3 de tolerância |
| WhatsApp desconectado, inclusive o aparelho removido no celular | 3 minutos depois de o robô perceber |
| Fila de envio parada: mensagem esperando há mais de 10 minutos sem nenhum envio nesse tempo | 3 minutos depois |
| Rotinas agendadas (lembretes, bloqueios, faturas) falhando seguidamente | 3 minutos depois |

Os 3 minutos de tolerância evitam alarme falso numa reconexão rápida do WhatsApp. Um lote grande de mensagens saindo devagar não conta como fila parada. Quando tudo volta ao normal, o próximo sinal fecha o alerta.

O sinal leva só o estado técnico, como "WhatsApp: desconectado" ou o número de mensagens na fila. Nunca leva mensagens, telefones ou dados de clientes.

## 6. Cópias de segurança e restauração

- **O banco fica na Cloudflare**, que guarda os dados do Durable Object com redundância. Não há disco para perder.
- **Volta no tempo:** a Cloudflare guarda o histórico do banco dos **últimos 30 dias**. Se um erro grave apagar ou estragar dados, volte o robô inteiro a um instante anterior. Rode o comando na pasta do gateway, no celular ou no PC:

```bash
npm run restaurar -- "2026-12-01 10:00"
```

O horário é o de Brasília. O comando pede confirmação, reinicia o robô e mostra a situação dele já restaurado. **Tudo o que aconteceu depois do instante escolhido some**, inclusive mensagens já respondidas. Use só em emergência. No fim, o comando mostra como desfazer a restauração, com um marcador. Guarde esse comando:

```bash
npm run restaurar -- --desfazer MARCADOR
```

A Cloudflare só aplica a restauração quando o robô volta a rodar, e o comando o acorda logo em seguida. Se ele avisar que o robô ainda não respondeu, rode `npm run status` antes de restaurar de novo: um instante escolhido antes de o robô voltar ainda tem o banco sem a primeira restauração.

- **A `STORAGE_KEY` é insubstituível:** sem ela, os documentos guardados não abrem, nem depois de uma restauração. Guarde-a num cofre de senhas.
- **Fora da Cloudflare:** os contratos assinados e os documentos que precisam de conferência chegam ao WhatsApp da equipe (`ADMIN_FORWARD_DOCS`). Uma exportação completa do banco para fora da Cloudflare ainda não existe (veja [MELHORIAS.md](MELHORIAS.md)).
- **Sessão do WhatsApp:** a pasta `session/` do gateway equivale ao login do número. Se o celular do gateway quebrar, instale o gateway em outro aparelho e pareie de novo. Os dados dos clientes ficam no robô e nada se perde.

## 7. Atualizar

**O robô.** No computador, na pasta do repositório:

```bash
git pull
```

```bash
cd chatbot/worker && npm ci && npx wrangler deploy
```

A troca leva segundos. O gateway reconecta sozinho, e as mensagens que chegarem nesse meio-tempo esperam no celular e são entregues em seguida.

**O gateway.** No Termux, na pasta `Automine`:

```bash
git pull
```

```bash
cd chatbot/gateway && npm ci --omit=dev
```

Depois, pare o `npm run rodar` com `Ctrl+C` e rode de novo, ou reinicie o celular.

Quando o WhatsApp muda e a conexão quebra, a correção costuma ser atualizar a biblioteca Baileys no `gateway/package.json` e reinstalar.

## 8. Testar antes de ligar (opcional)

O **simulador** roda o robô inteiro no computador, sem WhatsApp e sem Cloudflare:

```bash
cd chatbot/worker && npm run simulate
```

Para testar com um WhatsApp de verdade sem publicar, rode o Worker no computador. Copie `worker/.dev.vars.example` para `worker/.dev.vars`, preencha e rode `npx wrangler dev`. No `.env` do gateway, use `BOT_URL=http://127.0.0.1:8787`. A volta no tempo não funciona no modo local.

## Ajustes (sem segredo)

Mude em `vars`, no `chatbot/worker/wrangler.jsonc`, e rode `npx wrangler deploy`. Uma variável que não está no arquivo também pode ser criada no painel da Cloudflare (**Workers → automine-bot → Settings → Variables**): ela vale na hora e é mantida nos próximos deploys (`keep_vars`). Se a mesma variável estiver no arquivo, o valor do arquivo volta a valer no deploy seguinte.

| Variável | Padrão | O que faz |
|---|---|---|
| `ADMIN_DIGEST_HOURS` | `9,18` | horários do resumo do dia para a equipe |
| `ADMIN_FORWARD_DOCS` | `revisar` | documentos de clientes que vão para a equipe: `todos`, `revisar` (só os que precisam de conferência) ou `nenhum` |
| `HUMAN_PAUSE_MINUTES` | `120` | quanto tempo o robô fica quieto numa conversa depois que alguém da equipe responde pelo celular |
| `DAILY_JOBS_HOUR` | `8` | hora das rotinas do dia: lembretes, bloqueios e faturas |
| `ANALYSIS_DEBOUNCE_SECONDS` | `40` | espera depois do último documento antes de analisar, porque o cliente costuma mandar vários |
| `MAX_DOC_MB` | `25` | maior arquivo aceito, até 30 |
| `STORAGE_LIMIT_MB` | `1000` | limite do banco para o aviso de espaço: `1000` no plano gratuito, `10000` no Workers Paid |
| `SIGNATURE_POLICY` | `review` | `review`: libera sozinho só com a assinatura validada por completo; `auto`: aceita também cadeia não confirmada; `manual`: a equipe sempre confirma (`/ativar`) |
| `CONTRACT_REMINDER_DAYS` | `1,3,7` | dias, depois do envio do contrato, em que o cliente recebe lembrete |
| `SIGNUP_KEEP_DAYS` | `90` | cadastro sem contrato assinado é apagado depois desses dias sem resposta (mínimo de 30) |
| `CAPTURE_MONTHS` | `24` | meses de captura de cada economia recorrente |
| `APPROVAL_LIMIT_BRL` | `5000` | economia de até este valor por mês conta como aprovada pelo silêncio (cláusula 6.2) |
| `PENALTY_REFERENCE_BRL` | `3000` | teto da multa por saída na mobilização |
| `INVOICE_DUE_DAYS` | `10` | prazo de vencimento das faturas, em dias |
| `MONTHLY_DUE_BUSINESS_DAY` | `5` | dia útil do mês seguinte em que vencem os documentos do mês |
| `LOCK_GRACE_BUSINESS_DAYS` | `5` | dias úteis de tolerância antes do bloqueio |
| `URGENT_SAVING_BRL` | `2000` | economia mensal a partir da qual a equipe é avisada na hora |
| `LLM_ENABLED` | `1` | IA para os documentos que as regras locais não leem |
| `LLM_MODEL`, `LLM_FALLBACK_MODEL` | Gemma 4 26B | modelo do Workers AI e o de reserva (veja [CUSTOS.md](CUSTOS.md)) |
| `LLM_PROVIDER_URL`, `LLM_PROVIDER_MODEL`, `LLM_PROVIDER_PRICES` | vazio | provedor de IA externo, como Kimi ou DeepSeek; a chave vai no segredo `LLM_PROVIDER_KEY` |
| `LLM_BUDGET_DAY_USD`, `LLM_BUDGET_CLIENT_MONTH_USD` | `2`, `1` | tetos de gasto com IA, por dia e por cliente por mês |
| `LLM_CHAT` | `1` | a IA também responde mensagens livres, até 30 por número por dia ([OPERACAO.md](OPERACAO.md#conversa-com-ia)); `0` deixa só o menu |
| `MARKET_DATA` | `1` | baixa toda semana as taxas de juros dos bancos no Banco Central, para o relatório mensal e o `/mercado` |
| `HEALTHCHECK_MINUTES` | `5` | intervalo do sinal para o monitor externo |

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| `npm run status` diz que não consegue falar com o robô | Confira o `BOT_URL` no `.env` do gateway e a internet do celular |
| `npm run status` diz que o robô recusou o token | O `GATEWAY_TOKEN` do `.env` precisa ser igual ao gravado no Worker. Grave de novo com `npx wrangler secret put GATEWAY_TOKEN` |
| O log do gateway diz "sessão encerrada no celular (logout)" | Alguém removeu o aparelho no WhatsApp. Rode `npm run parear -- 55DDDNUMERO` de novo |
| O gateway para quando a tela apaga | Bateria do Termux em "Sem restrições" (passo 3) e o gateway rodando com `npm run rodar` |
| O número foi banido | Veja [WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md#se-o-número-for-bloqueado) |
| Erros ou respostas estranhas | Rode `npx wrangler tail` no computador para ver os logs ao vivo, ou abra **Workers → automine-bot → Logs** no painel. A equipe também recebe um aviso no WhatsApp a cada erro |
| Alerta do monitor externo | O evento de falha no Healthchecks.io traz o motivo. Rode `npm run status` no gateway. Se os sinais simplesmente pararam, veja o robô no painel da Cloudflare |
| Aviso "banco com … MB" | O banco está perto do limite do plano gratuito. Veja [CUSTOS.md](CUSTOS.md#armazenamento) |
| Cliente avisado de "erro" depois de mandar um documento grande | O plano gratuito limita o processamento de cada tarefa; veja [CUSTOS.md](CUSTOS.md#quando-o-plano-gratuito-aperta) |
| Mensagens recebidas com o robô fora do ar | Ficam no gateway (`estado/pendentes`) e são entregues quando a conexão volta. As que o robô recusou ficam em `estado/nao-entregues` |
