# Robô de WhatsApp da Automine

Assistente que atende os clientes da Automine pelo WhatsApp do começo ao fim, sozinho:

1. **Cadastra** a empresa pelo CNPJ (consulta gratuita) e o representante.
2. **Envia o contrato** em PDF, já preenchido com os dados do cliente e os da Automine, espera a **assinatura gov.br**, confere a assinatura no próprio robô e **libera o acesso** daquele número na hora. Documentos, economias e faturas só ficam disponíveis depois da assinatura conferida; antes disso, o robô completa o cadastro, tira dúvidas e chama a equipe. Se faltar algum dado da Automine, o contrato espera e sai sozinho quando o dado for gravado.
3. **Pede os documentos certos** (PGDAS-D, guias, folha, extratos da maquininha, XML de notas, contas de consumo, extratos bancários), lê cada um **sem IA paga** e mostra na hora as **economias imediatas** com a memória de cálculo:
   - tributário: Fator R, segregação de receitas monofásicas e com ICMS-ST, troca de regime, guias pagas em dobro, multas por atraso;
   - maquininhas e gateways: taxa efetiva por modalidade, cobrança acima do contratado, aluguel e antecipação, e a comparação com as tabelas públicas (InfinitePay, Mercado Pago, Ton): o cliente escolhe entre **trocar sozinho** ou deixar a equipe **negociar**. Venda online (link de pagamento, loja virtual) sai separada da maquininha: é comparada só com gateways online (troca de gateway) e com as taxas-alvo de gateway, e a tarifa de cada **boleto** pago é comparada com a referência;
   - fornecedores e estoque: mesmo produto comprado mais caro, parado no estoque, e o preço que **outras empresas clientes** pagam pelo mesmo produto (só a mediana, sem identificar ninguém);
   - energia, água, telefonia e tarifas bancárias.
4. Manda para a **equipe validar** as economias que dependem de negociação (maquininha, fornecedor). Depois da validação, o cliente **aprova pelo WhatsApp**, ou a economia conta como aprovada pelo silêncio, nos termos do contrato.
5. Todo mês **cobra os documentos**, **bloqueia o acesso** de quem não envia (com avisos antes) e libera sozinho quando o cliente regulariza.
6. **Mede a economia realizada** com os documentos do mês (extrato da maquininha, notas de compra, extrato bancário), emite a **fatura da comissão com PIX** e trata contestação, cancelamento e pagamento. A economia presumida só vale quando falta documento.
7. Todo mês, depois da fatura, envia o **relatório de economia** em PDF e um resumo no WhatsApp:
   - a economia realizada e os custos ocultos do mês;
   - as economias novas que encontrou;
   - a comparação com o **mercado**: taxas de juros de cada banco publicadas pelo **Banco Central**, tabelas públicas de maquininhas e preços que outras empresas pagam;
   - a **economia aproximada da Automine**, comparando o último relatório com o penúltimo, já descontada a variação de vendas e de consumo.
8. **Entende mensagens livres** com IA: responde com os dados do próprio cliente, leva ao item certo do menu ou chama a equipe. Confere cada valor, percentual e link antes de mandar.
9. Conversa com a **equipe** pelo WhatsApp: resumo diário, documentos para conferir, contratos assinados e mais de 40 comandos (`/status`, `/validar`, `/proposta`, `/relatorio`, `/mercado`…).

A Automine só ganha comissão sobre a economia gerada. Por isso o robô registra a linha de base de cada economia, o período de captura e a aprovação, que sustentam a cobrança.

Quando um contrato é encerrado, o robô continua faturando as economias implementadas até o fim da captura (cláusula 11.3), com o cliente vendo e pagando as faturas pelo WhatsApp. Ele também apaga as cópias dos documentos em até 30 dias (cláusula 9.5) e guarda só o que prova as comissões, pelos prazos do Anexo IV, sempre com aviso à equipe antes. Quem começa o cadastro e não assina tem os dados apagados depois de 90 dias sem resposta (LGPD), com aviso antes, ou na hora, se pedir.

Os direitos do titular (LGPD) também passam pelo robô, em qualquer fase: *MEUS DADOS* traz na hora o resumo do que está guardado, para quê e até quando; *DECLARAÇÃO COMPLETA* gera na hora o PDF com a origem, a finalidade e os critérios de cada dado, junto com a cópia em formato aberto (JSON); *CÓPIA DOS DOCUMENTOS* devolve os arquivos que a pessoa mandou. Correção e eliminação viram pedidos com prazo de 15 dias, lembrados à equipe (`/lgpd`). O CPF digitado na conversa fica mascarado no histórico, e o texto das conversas de clientes encerrados sai junto com as provas de comissão.

## Como funciona

```
 cliente ──WhatsApp──► número do robô ◄──"aparelho conectado"── gateway (Node + Baileys)
                                                                 celular Android (Termux) ou PC
 equipe ──WhatsApp──► (mesmo número)                                  │  WebSocket de saída (senha)
                                                                      ▼
                                     robô: Cloudflare Worker + Durable Object (plano gratuito)
                          ├─ conversas: cadastro, contrato, cliente ativo, equipe
                          ├─ leitura de documentos: planilhas, OFX e XML no robô; texto de PDFs e fotos
                          │  extraído no aparelho (pdftotext, OCR); IA só para os difíceis
                          ├─ análises de economia e comissão
                          ├─ contrato (PDF) e validação da assinatura gov.br/ICP-Brasil
                          ├─ rotinas: lembretes, bloqueios, faturas, aprovação por silêncio, guarda
                          └─ banco SQLite do Durable Object, com os documentos cifrados (AES-256-GCM)
```

- **Sem servidor para manter:** o robô roda no plano gratuito da Cloudflare. No escritório só fica ligado o gateway, num celular Android antigo com o Termux ou num PC.
- **Sem a API oficial do WhatsApp:** o número do robô funciona como "aparelho conectado", igual ao WhatsApp Web, sem custo por mensagem. Isso tem riscos, então leia [docs/WHATSAPP-SEM-API.md](docs/WHATSAPP-SEM-API.md) antes de usar.
- **IA barata e só quando precisa:** os documentos são lidos por regras locais. A IA lê só o que as regras não entenderam e responde as mensagens que não são opção do menu, com teto de gasto e limite de 30 respostas por número por dia. O padrão é o Gemma 4 26B no Workers AI, de graça dentro da cota diária. Dá para trocar pelo Kimi K2.6 ou pelo DeepSeek ([docs/CUSTOS.md](docs/CUSTOS.md#outros-modelos-opcionais)).
- **Nenhuma porta aberta:** o gateway conecta para fora, no WhatsApp e no robô. O celular não recebe conexões.
- **Nada se perde se o gateway cair:** as mensagens recebidas esperam no aparelho até o robô confirmar, e as respostas esperam na fila do robô até o gateway voltar.

## Testar sem gastar nada

Tudo roda no seu computador, com o mesmo código do robô, sem WhatsApp, sem Cloudflare e sem IA. Precisa do Node.js 22.12 ou mais novo:

```bash
cd chatbot/worker
```

```bash
npm install
```

```bash
npm run simulate
```

No simulador, você conversa como cliente; `:admin /status` fala como equipe. `:exemplo` lista documentos de exemplo (`:exemplo maquininha` envia um extrato de maquininha), `:arquivo <caminho>` envia um arquivo seu, `:assinar` assina o contrato com um gov.br de **teste** e `:dia 2027-01-20` avança o calendário para ver lembretes, bloqueio e fatura. `:ajuda` mostra todos os comandos.

Testes automáticos (jornada completa, assinatura, matemática das economias), na pasta `chatbot/worker` e depois na `chatbot/gateway`:

```bash
npm test
```

## Colocar no ar

Passo a passo: [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md). Resumo:

1. Publique o robô numa conta gratuita da Cloudflare: na pasta `chatbot/worker`, `npx wrangler login` e `npx wrangler deploy`.
2. Grave os segredos com `npx wrangler secret put`: senha do gateway, números da equipe, chave dos documentos e dados da Automine.
3. No celular Android, instale o Termux e o gateway (`sh scripts/termux-instalar.sh`), conecte o número do robô (`npm run parear -- 55DDDNUMERO`) e deixe rodando (`npm run rodar`).
4. Ligue o **monitor externo gratuito** ([passo 5](docs/IMPLANTACAO.md#5-monitor-externo-gratuito)): se o robô ou o WhatsApp caírem, a equipe recebe um aviso.

## Custos

| Item | Custo |
|---|---|
| Robô (Cloudflare Workers e Durable Objects, plano gratuito) | R$ 0 |
| Gateway (celular Android antigo com Termux, ou um PC já ligado) | R$ 0 |
| WhatsApp (sem API oficial) | R$ 0 por mensagem, só o chip do número |
| Leitura de documentos (regras locais, pdftotext e OCR no aparelho) | R$ 0 |
| IA para documentos difíceis (Gemma 4 no Workers AI) | R$ 0 dentro da cota gratuita diária, com teto de gasto |
| Conversa com IA (Gemma 4 no Workers AI) | R$ 0 dentro da cota gratuita diária, com teto de gasto |
| Consulta de CNPJ (BrasilAPI) | R$ 0 |
| Taxas de juros por banco (dados abertos do Banco Central) | R$ 0 |
| Busca na web da equipe (`/pesquisar`, Brave, opcional) | cerca de US$ 5 por mês, só se ligar |
| Assinatura gov.br do cliente | R$ 0 |
| PIX estático nas faturas | R$ 0 de integração (veja a tarifa de recebimento do seu banco) |
| Monitor externo (Healthchecks.io, plano gratuito) | R$ 0 |

Quando o volume crescer, o plano pago da Cloudflare (Workers Paid) custa US$ 5 por mês. O robô avisa quando o espaço do banco estiver acabando. Limites, preços dos modelos de IA e onde economizar: [docs/CUSTOS.md](docs/CUSTOS.md).

## Documentação

- [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md): Cloudflare, segredos, gateway no celular, monitor, cópias de segurança, atualização e problemas comuns
- [docs/WHATSAPP-SEM-API.md](docs/WHATSAPP-SEM-API.md): como a conexão funciona, riscos e como reduzir a chance de bloqueio
- [docs/OPERACAO.md](docs/OPERACAO.md): rotina da equipe, comandos, documentos pedidos, bloqueio e faturas
- [docs/CONTRATO.md](docs/CONTRATO.md): o contrato v2, a assinatura gov.br e o que conferir com o advogado
- [docs/CUSTOS.md](docs/CUSTOS.md): limites do plano gratuito, modelos de IA e onde economizar
- [docs/MELHORIAS.md](docs/MELHORIAS.md): próximos passos recomendados

## Estrutura

| Pasta | Conteúdo |
|---|---|
| `worker/src/bot/` | conversa: cadastro, contrato, cliente ativo, IA da conversa, equipe, rotinas, cobrança, relatórios, privacidade |
| `worker/src/documents/` | leitura de documentos (PDF, foto, planilha, OFX, XML de NF-e) e IA para os difíceis |
| `worker/src/analysis/` | cálculo das economias, da comissão e da comparação entre dois meses do relatório |
| `worker/src/market.ts`, `worker/src/search.ts` | taxas de juros do Banco Central e a busca na web da equipe (opcional) |
| `worker/src/contracts/` | contrato v2 (cláusulas, PDF, página do site, validação da assinatura), fatura e relatório de economia |
| `worker/src/pdf/`, `worker/src/crypto/` | geração e leitura de PDF, conferência de assinaturas (CMS, X.509), sem bibliotecas externas |
| `worker/src/data/` | tabelas públicas de maquininhas e gateways online da vitrine (`ofertas.json`) |
| `worker/src/core.ts`, `worker/src/durable.ts` | núcleo do robô: conexão com o gateway, fila de envio, alarmes, status e restauração |
| `worker/scripts/` | simulador, página do contrato, cadeias de confiança e e-CNPJ da Automine (`build-assets.py` só para trocar fonte ou logo do PDF) |
| `worker/test/` | testes automáticos (vitest) |
| `gateway/` | conexão com o WhatsApp (Node + Baileys), no Termux ou no PC |
| `certs/trust/` | certificados públicos do gov.br e da ICP-Brasil |
