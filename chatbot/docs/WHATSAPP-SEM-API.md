# WhatsApp sem a API oficial: como funciona e como reduzir riscos

## Como funciona

O gateway (`gateway/`, biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys)) conecta o número do robô como um **aparelho conectado**, do mesmo jeito que o WhatsApp Web. Ele roda num celular Android com o Termux, ou num PC, e repassa as mensagens ao robô na Cloudflare por uma conexão de saída. O celular do número continua funcionando normalmente, e a equipe pode ler e responder as conversas por ele.

- **Custo zero por mensagem**, sem cadastro na Meta e sem aprovação de modelos de mensagem.
- A equipe pode **responder pelo celular** a qualquer momento: o robô percebe e fica quieto naquela conversa por 2 horas (`HUMAN_PAUSE_MINUTES`).
- A conversa **"Mensagem para você"** do número do robô também funciona como canal da equipe (`ADMIN_SELF_CHAT=1` no `.env` do gateway, o padrão).
- Grupos, listas de transmissão, status e canais são ignorados. Ligações são recusadas com uma mensagem pedindo texto.

## Os riscos (leia antes de usar)

1. **Fere os Termos de Serviço do WhatsApp.** A Meta pode **banir o número** a qualquer momento, sem aviso. Ninguém garante que isso não aconteça.
2. **Pode quebrar quando o WhatsApp muda.** A biblioteca é mantida pela comunidade. Se uma mudança do WhatsApp quebrar a conexão, é preciso atualizar a versão da biblioteca no `gateway/package.json` e reinstalar o gateway ([IMPLANTACAO.md](IMPLANTACAO.md#7-atualizar)).
3. **O celular do robô precisa de uso.** O WhatsApp desconecta os aparelhos conectados se o celular principal ficar 14 dias sem uso.

A probabilidade de bloqueio depende do **comportamento** do número, não da biblioteca em si. Os gatilhos mais citados são número novo com volume alto, mensagens para quem nunca falou com o número e o mesmo texto disparado para muita gente.

## O que o robô já faz para reduzir o risco

- **Ritmo humano:** mostra "digitando…" proporcional ao tamanho da mensagem, espera de 1,2 a 3,5 segundos entre envios e envia no máximo 20 mensagens por minuto (ajustável no `.env` do gateway).
- **Fila por conversa:** nunca dispara várias mensagens ao mesmo tempo para a mesma pessoa.
- **Só fala com quem já conversa:** responde clientes que escreveram primeiro, e os avisos mensais (lembretes, faturas) vão para clientes com contrato, que esperam essas mensagens.
- **Confere o número antes de enviar** e não insiste em número sem WhatsApp.
- **Não fica "online" o tempo todo** e marca as mensagens como lidas, como uma pessoa faria.

## O que a equipe deve fazer

1. **Use um número dedicado ao robô.** Não conecte o número principal de vendas (o do site). Se o robô for banido, o canal de vendas continua de pé. Quando o robô estiver estável, o site pode passar a apontar para o número dele.
2. **Aqueça o número novo:** use-o normalmente por 2 a 3 semanas antes de ligar o robô, com conversas reais, foto de perfil e nome "Automine".
3. **Nunca use o robô para prospecção em massa** (listas compradas, disparos frios). Esse é o principal motivo de banimento. Para prospectar, use o número de vendas, com calma, ou a API oficial.
4. **Peça que os clientes salvem o contato.** Números salvos e conversas de ida e volta contam a favor.
5. **Abra o WhatsApp no celular do robô** pelo menos uma vez por semana.
6. **Não instale pacotes "anti-ban" de terceiros** no gateway. Há relatos de pacotes desse tipo roubando a sessão do WhatsApp. O gateway usa só a biblioteca oficial do projeto Baileys, com versão fixada.
7. **Ligue o monitor externo** ([IMPLANTACAO.md](IMPLANTACAO.md#5-monitor-externo-gratuito)). Se o WhatsApp desconectar, por exemplo porque alguém removeu o aparelho no celular, a equipe é avisada em poucos minutos, em vez de descobrir quando um cliente reclamar.

## Se o número for bloqueado

1. No celular do robô, peça a revisão pelo próprio aplicativo (o WhatsApp mostra a opção na tela de bloqueio).
2. Enquanto isso, ative outro número: coloque o chip num celular e abra o WhatsApp. No aparelho do gateway, na pasta `chatbot/gateway`, pare o `npm run rodar` com `Ctrl+C`, apague a sessão do número antigo e conecte o novo como no [passo 3 da implantação](IMPLANTACAO.md#3-instalar-o-gateway-no-celular-termux):

```bash
rm -rf session
```

```bash
npm run parear -- 55DDDNUMERO
```

Quando o log mostrar "conectado ao WhatsApp", pare com `Ctrl+C` e volte a deixar rodando com `npm run rodar`.

Os clientes, contratos, documentos e economias ficam no banco do robô, não no WhatsApp. Nada se perde.

3. Avise os clientes pelo número de vendas sobre o número novo.

## Quando migrar para a API oficial (WhatsApp Cloud API, da Meta)

Vale a pena quando o volume de clientes crescer ou quando um banimento sair caro demais. Na API oficial:

- não há risco de banimento por automação, e o número ganha selo de empresa verificada se aprovado;
- respostas dentro de 24 horas da última mensagem do cliente não são cobradas; mensagens de modelo (template) fora dessa janela são cobradas por mensagem, conforme a [tabela da Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing), que muda com frequência;
- lembretes e faturas mensais precisariam de modelos aprovados pela Meta.

A troca é pequena no código: só o `gateway/` e a ponte com ele no robô (`worker/src/bot/transport.ts` e `worker/src/gateway/protocol.ts`) mudam. Conversas, análises, contrato e cobrança continuam iguais.
