# Robô de WhatsApp da Automine

Assistente que atende os clientes da Automine pelo WhatsApp do começo ao fim, sozinho:

1. **Cadastra** a empresa pelo CNPJ (consulta gratuita) e o representante.
2. **Envia o contrato** em PDF, espera a **assinatura gov.br**, confere a assinatura no próprio servidor e **libera o acesso** daquele número na hora.
3. **Pede os documentos certos** (PGDAS-D, guias, folha, extratos da maquininha, XML de notas, contas de consumo, extratos bancários), lê cada um **sem IA paga** e mostra na hora as **economias imediatas** com a memória de cálculo:
   - tributário: Fator R, segregação de receitas monofásicas e com ICMS-ST, troca de regime, guias pagas em dobro, multas por atraso;
   - maquininhas e gateways: taxa efetiva por modalidade, cobrança acima do contratado, aluguel e antecipação, e a comparação com as tabelas públicas (InfinitePay, Mercado Pago): o cliente escolhe entre **trocar sozinho** ou deixar a equipe **negociar**. Venda online (link de pagamento, loja virtual) sai separada da maquininha: é comparada só com gateways online (troca de gateway) e com as taxas-alvo de gateway, e a tarifa de cada **boleto** pago é comparada com a referência;
   - fornecedores e estoque: mesmo produto comprado mais caro, parado no estoque, e o preço que **outras empresas clientes** pagam pelo mesmo produto (só a mediana, sem identificar ninguém);
   - energia, água, telefonia e tarifas bancárias.
4. Manda para a **equipe validar** as economias que dependem de negociação (maquininha, fornecedor). Depois da validação, o cliente **aprova pelo WhatsApp**, ou a economia conta como aprovada pelo silêncio, nos termos do contrato.
5. Todo mês **cobra os documentos**, **bloqueia o acesso** de quem não envia (com avisos antes) e libera sozinho quando o cliente regulariza.
6. **Mede a economia realizada** com os documentos do mês (extrato da maquininha, notas de compra, extrato bancário), emite a **fatura da comissão com PIX** e trata contestação, cancelamento e pagamento. A economia presumida só vale quando falta documento.
7. Conversa com a **equipe** pelo WhatsApp: resumo diário, documentos para conferir, contratos assinados e mais de 40 comandos (`/status`, `/validar`, `/proposta`…).

A Automine só ganha comissão sobre a economia gerada. Por isso o robô registra a linha de base de cada economia, o período de captura e a aprovação, que sustentam a cobrança.

Quando um contrato é encerrado, o robô continua faturando as economias implementadas até o fim da captura (cláusula 11.3), com o cliente vendo e pagando as faturas pelo WhatsApp. Ele também apaga as cópias dos documentos em até 30 dias (cláusula 9.5) e guarda só o que prova as comissões, pelos prazos do Anexo IV, sempre com aviso à equipe antes. Quem começa o cadastro e não assina tem os dados apagados depois de 90 dias sem resposta (LGPD), com aviso antes, ou na hora, se pedir.

Os direitos do titular (LGPD) também passam pelo robô, em qualquer fase: *MEUS DADOS* traz na hora o resumo do que está guardado, para quê e até quando; declaração completa, correção e eliminação viram pedidos com prazo de 15 dias, lembrados à equipe (`/lgpd`). O CPF digitado na conversa fica mascarado no histórico, e o texto das conversas de clientes encerrados sai junto com as provas de comissão.

## Como funciona

```
 cliente ──WhatsApp──► celular do robô ◄──"aparelho conectado"── gateway (Node + Baileys)
                                                                    │  rede interna (token)
 equipe ──WhatsApp──► (mesmo número)                                ▼
                                                     bot (Python + FastAPI)
                                    ├─ leitura de documentos: pdftotext, OCR Tesseract, CSV/XLSX/OFX/XML
                                    ├─ análises de economia e comissão
                                    ├─ contrato (PDF) e validação da assinatura gov.br/ICP-Brasil
                                    ├─ rotinas diárias: lembretes, bloqueios, faturas, aprovação por silêncio, guarda
                                    └─ SQLite + arquivos cifrados (data/)
```

- **Sem a API oficial do WhatsApp:** o número do robô funciona como "aparelho conectado", igual ao WhatsApp Web, sem custo por mensagem. Isso tem riscos, então leia [docs/WHATSAPP-SEM-API.md](docs/WHATSAPP-SEM-API.md) antes de usar.
- **Sem IA paga:** os documentos são lidos por regras locais e OCR. Se quiser, a IA pode ficar ligada só para documentos difíceis, com teto de gasto (centavos por documento).
- **Nenhuma porta aberta na internet:** o gateway se conecta ao WhatsApp de dentro para fora.

## Testar sem gastar nada

Tudo roda no seu computador, sem WhatsApp, sem servidor e sem IA:

```bash
bash scripts/setup.sh
```

```bash
.venv/bin/python scripts/simulate.py
```

No simulador, você conversa como cliente; `:admin /status` fala como equipe. Também dá para mandar arquivos (`:arquivo tests/fixtures/maquininha_stone.csv`), assinar o contrato com um gov.br de **teste** (`:assinar`) e avançar o calendário (`:dia 2027-01-20`) para ver lembretes, bloqueio e fatura.

Testes automáticos (jornada completa, assinatura e matemática das economias):

```bash
.venv/bin/python -m pytest
```

## Colocar no ar

Passo a passo no servidor gratuito da Oracle Cloud: [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md). Resumo:

```bash
git clone https://github.com/monolito123/Automine.git
```

```bash
cd Automine/chatbot && bash deploy/oracle-setup.sh
```

Depois, preencha o `.env`, escaneie o QR code com o celular do robô (`docker compose logs -f gateway`) e confira com `bash deploy/status.sh`. Ligue também o **monitor externo gratuito** (passo 9 da implantação): se o robô ou o WhatsApp caírem, a equipe recebe um aviso.

## Custos

| Item | Custo |
|---|---|
| Servidor (Oracle Cloud Always Free, ARM 2 núcleos e 12 GB) | R$ 0 |
| WhatsApp (sem API oficial) | R$ 0 por mensagem, só o chip do número |
| Leitura de documentos (OCR e regras locais) | R$ 0 |
| Consulta de CNPJ (BrasilAPI) | R$ 0 |
| Assinatura gov.br do cliente | R$ 0 |
| PIX estático nas faturas | R$ 0 de integração (veja a tarifa de recebimento do seu banco) |
| IA para documentos difíceis (opcional, desligada) | menos de 1 centavo por documento, com teto diário |
| Monitor externo (Healthchecks.io, plano gratuito) | R$ 0 |

Detalhes e sugestões de economia: [docs/CUSTOS.md](docs/CUSTOS.md).

## Documentação

- [docs/IMPLANTACAO.md](docs/IMPLANTACAO.md): servidor, WhatsApp, backups, atualização e problemas comuns
- [docs/WHATSAPP-SEM-API.md](docs/WHATSAPP-SEM-API.md): como a conexão funciona, riscos e como reduzir a chance de bloqueio
- [docs/OPERACAO.md](docs/OPERACAO.md): rotina da equipe, comandos, documentos pedidos, bloqueio e faturas
- [docs/CONTRATO.md](docs/CONTRATO.md): o contrato v2, a assinatura gov.br e o que conferir com o advogado
- [docs/CUSTOS.md](docs/CUSTOS.md): custos detalhados e onde economizar
- [docs/MELHORIAS.md](docs/MELHORIAS.md): próximos passos recomendados

## Estrutura

| Pasta | Conteúdo |
|---|---|
| `automine_bot/bot/` | conversa: cadastro, contrato, cliente ativo, equipe, rotinas, cobrança |
| `automine_bot/documents/` | leitura de documentos (PDF, foto, planilha, OFX, XML de NF-e) |
| `automine_bot/analysis/` | cálculo das economias e da comissão |
| `automine_bot/contracts/` | contrato v2 (texto, PDF, página do site, validação da assinatura) |
| `automine_bot/data/` | tabelas públicas de maquininhas e gateways online da vitrine (`ofertas.json`) |
| `gateway/` | conexão com o WhatsApp (Node + Baileys) |
| `deploy/` | instalação na Oracle, backup, restauração, atualização e status |
| `scripts/` | configuração inicial, simulador e geração da página do contrato |
| `certs/trust/` | certificados públicos do gov.br e da ICP-Brasil |
| `tests/` | testes automáticos |
