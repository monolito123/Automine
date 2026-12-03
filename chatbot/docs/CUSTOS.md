# Custos: quanto custa rodar o robô e onde economizar

## Desenvolvimento: R$ 0

- O **simulador** (`scripts/simulate.py`) e os **testes** (`pytest`) rodam o robô inteiro no seu computador: sem WhatsApp, sem servidor, sem IA e sem consulta externa de CNPJ.
- A assinatura gov.br pode ser testada com certificados **de teste** gerados na hora, sem valor jurídico.
- Nenhum token de IA é gasto em desenvolvimento: a IA fica desligada por padrão (`LLM_ENABLED=0`).

## Produção

| Item | Custo mensal | Observação |
|---|---|---|
| Servidor Oracle Cloud Always Free (ARM, 2 núcleos, 12 GB) | R$ 0 | Veja o cuidado com a recuperação de máquinas ociosas em [IMPLANTACAO.md](IMPLANTACAO.md#3-atenção-a-oracle-pode-recuperar-máquina-parada) |
| Backup fora do servidor (Object Storage da Oracle, 20 GB) | R$ 0 | Ou Cloudflare R2, com 10 GB grátis |
| WhatsApp pelo gateway próprio | R$ 0 por mensagem | Só o chip pré-pago do número do robô |
| Leitura de documentos (pdftotext, OCR Tesseract, planilhas, OFX, XML) | R$ 0 | Roda no próprio servidor |
| Consulta de CNPJ (BrasilAPI) | R$ 0 | Pública e gratuita |
| Contrato em PDF e validação da assinatura gov.br | R$ 0 | Gerado e conferido no servidor; o cliente assina de graça no gov.br |
| Fatura com PIX "copia e cola" estático | R$ 0 de integração | Seu banco pode cobrar tarifa por PIX recebido em conta PJ; compare |
| Monitor externo (Healthchecks.io, plano gratuito) | R$ 0 | Avisa a equipe se o robô ou o WhatsApp caírem ([IMPLANTACAO.md](IMPLANTACAO.md#9-monitor-externo-gratuito)) |
| Vitrine de maquininhas e comparação de preços entre clientes | R$ 0 | Tabelas públicas e dados dos próprios clientes, sem serviço pago |
| **Total fixo** | **R$ 0 + chip** | |

### IA paga (opcional)

Ligada (`LLM_ENABLED=1` e `ANTHROPIC_API_KEY`), a IA lê **apenas** os documentos que as regras locais não entenderam. Ela não conversa com o cliente.

- Modelo: Claude Haiku 5.5, a US$ 0,10 por milhão de tokens de entrada e US$ 0,50 por milhão de saída.
- Por documento difícil: até cerca de 8 mil tokens de entrada (texto limitado a 14 mil caracteres, mais uma foto) e até 2 mil de saída. O máximo é **US$ 0,002, menos de 1 centavo de real**, e o caso típico custa metade disso.
- Tetos no `.env`: US$ 1 por cliente por mês (`LLM_BUDGET_CLIENT_MONTH_USD`) e US$ 2 por dia no total (`LLM_BUDGET_DAY_USD`). No pior caso, o gasto mensal não passa de cerca de US$ 60. No uso real, deve ficar em centavos.
- Passou do teto, o documento vai para a equipe conferir, como acontece com a IA desligada.
- `/custos` mostra o gasto do mês.

**Recomendação:** comece com a IA desligada. Ligue só se a equipe estiver gastando tempo demais conferindo documentos.

## Onde a Automine pode economizar

1. **Não pague API oficial de WhatsApp enquanto o volume for pequeno.** Comece pelo gateway próprio com um número dedicado ([WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md)) e migre quando um banimento passar a custar mais do que a API.
2. **Converta a Oracle para Pay As You Go com alerta de orçamento baixo.** Os recursos gratuitos continuam gratuitos, e isso evita perder a máquina por ociosidade ou falta de capacidade.
3. **e-CNPJ A1 só se for necessário.** A pré-assinatura da Automine no contrato é opcional (`SIGNING_P12_PATH`). O contrato vale com a assinatura gov.br do cliente e o aceite registrado pelo robô. Compre o certificado só se algum cliente exigir.
4. **PIX estático em vez de boleto registrado.** Boleto costuma ter tarifa por título emitido ou pago; o PIX estático não exige integração paga. Para conciliar sozinho, veja a API PIX do seu banco em [MELHORIAS.md](MELHORIAS.md).
5. **Valores de referência realistas** (`/ref`). Estimativas boas reduzem economias descartadas depois e o retrabalho da equipe.
6. **SQLite em vez de banco gerenciado.** Atende centenas de clientes na mesma máquina, sem custo e com backup simples.
