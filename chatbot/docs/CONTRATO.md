# Contrato v2: o que mudou, a assinatura gov.br e o que revisar com o advogado

O contrato é gerado para cada cliente a partir de `worker/src/contracts/clauses.ts`. Ele sai como PDF com a marca da Automine (`render.ts`) e como página interativa no site (`/contrato/`, gerada com `npm run contrato:pagina` na pasta `worker/`). A página tem índice, busca e simulador de comissão. PDF e página usam as mesmas cláusulas.

## O que o cliente recebe

- **Quadro-resumo** na primeira página: partes, plano, comissão, prazos, alçada de aprovação e código do contrato.
- **Resumo em linguagem simples** antes de cada seção, para o cliente entender sem advogado e não alegar depois que não entendeu.
- **Anexos:** I (condições econômicas), II (documentos do diagnóstico e do envio mensal), III (procuração para informações), IV (dados pessoais) e V (modelo de demonstrativo).
- **Marcador de autenticidade** (`AUTOMINE-CONTRATO:código:hash`): permite provar que o PDF assinado é o mesmo que foi enviado.

## Mais poderes para a Automine (e onde estão)

| Proteção | Cláusula |
|---|---|
| Contrato formado pela assinatura gov.br do cliente sobre a proposta enviada pelo robô, sem testemunhas (título executivo) | 3.1 a 3.3 |
| WhatsApp e e-mail como canal oficial; "APROVO" e opções numeradas valem como manifestação escrita | 4 |
| Dever de enviar documentos todo mês, com **suspensão automática** do acesso por omissão e resolução após 60 dias de suspensão | 5.2 a 5.4 |
| Procuração para pedir segundas vias, extratos e propostas direto a fornecedores, adquirentes, bancos e órgãos públicos | 5.5 e Anexo III |
| **Aprovação por silêncio** das economias validadas até a alçada (R$ 5.000/mês) depois de 5 dias úteis | 6.2 |
| **Comissão devida se o cliente implementar sozinho** uma economia apresentada, em até 12 meses, mesmo que antes recusada | 6.3 |
| Iniciativas de economia não informadas no diagnóstico presumem-se posteriores à Automine | 6.4 |
| Comissão por **24 meses** em cada economia recorrente; recuperações pontuais pagam quando realizadas, mesmo após o fim do contrato | 7.2 |
| **Economia presumida mantida** todo mês (o cliente prova o contrário, com documentos entregues no prazo) | 7.4 |
| Proibição de fracionar oportunidades para reduzir a comissão | 7.5 |
| Prazo de 5 dias úteis para contestar a fatura; depois disso, o valor fica certo, líquido e exigível | 8.2 |
| **Duplicata e protesto**, multa de 10%, juros de 1% ao mês, IPCA e honorários de 10%; suspensão e negativação (com aviso) após 15 dias de atraso | 8.4 e 8.5 |
| Cessão dos créditos (ex.: antecipar recebíveis das comissões) | 8.6 |
| Limite de responsabilidade em 12 meses de comissões, salvo dolo, culpa grave ou dados | 10.2 |
| Comissões sobrevivem ao encerramento (o robô continua faturando sozinho até o fim da captura e avisa o cliente por escrito no `/encerrar`, veja [OPERACAO.md](OPERACAO.md#depois-do-encerramento-cobrança-até-o-fim-da-captura-cláusula-113)); multa na saída durante os primeiros 90 dias; resolução imediata por fraude | 11 |
| Atualização do contrato para oportunidades futuras com aviso de 30 dias | 12.2 |
| Foro do domicílio da Automine | 12.4 |
| Uso dos preços de compra, sem identificar o cliente, para comparar preços entre clientes (cada um vê só valores agregados de pelo menos 3 empresas) e para buscar condições equivalentes com fornecedores (desde a v2.1) | 9.3 |
| Guarda do que prova as comissões depois do encerramento (5 anos da última fatura e enquanto houver fatura em aberto, contestação ou processo), com prazos por grupo de documento; o resto sai em até 30 dias e os backups no rodízio seguinte (desde a v2.1; o robô aplica sozinho, veja [OPERACAO.md](OPERACAO.md#documentos-depois-do-encerramento-cláusula-95)) | 9.5 e Anexo IV |

Como o robô aplica as cláusulas 7.3 e 7.4: todo mês ele **mede** cada economia implementada com os documentos do mês, aplicando a diferença de taxa ou preço ao volume real (normalização de volume e mix). Quando falta o documento que mede, vale a economia **presumida**. O método usado fica no demonstrativo (8.1). Detalhes em [OPERACAO.md](OPERACAO.md#economia-medida-nos-documentos-cláusula-73).

## Assinatura gov.br: como funciona

1. O robô envia o PDF e explica o passo a passo: [assinador.iti.br](https://assinador.iti.br), com conta gov.br **prata ou ouro**, sem custo para o cliente. Mais informações em [Assinatura eletrônica gov.br](https://www.gov.br/governodigital/pt-br/identidade/assinatura-eletronica).
2. O cliente devolve o PDF assinado pelo WhatsApp.
3. O próprio robô confere, sem serviço externo:
   - **integridade**: o arquivo não foi alterado depois de assinado;
   - **confiança**: certificado emitido pela AC do gov.br ou por AC da ICP-Brasil (cadeias públicas em `certs/trust`, atualizáveis com `npm run trust:atualizar`);
   - **documento certo**: o PDF assinado contém exatamente o contrato enviado;
   - **signatário**: o CPF do certificado é o do representante cadastrado. Se o certificado não trouxer o CPF num campo legível, o robô confere o nome.
4. Com `SIGNATURE_POLICY=review` (padrão), se tudo confere, o **acesso é liberado na hora**. Na dúvida (assinatura de outra pessoa, cadeia não confirmada), o caso vai para a equipe, que decide com `/ativar` ou `/recusar`.

Qualquer pessoa também pode conferir um PDF assinado no validador oficial, [validar.iti.gov.br](https://validar.iti.gov.br). Para ver a assinatura no Adobe Reader, o gov.br orienta [importar os certificados do gov.br](https://www.gov.br/governodigital/pt-br/identidade/assinatura-eletronica/saiba-como-importar-os-certificados-do-gov-br-no-adobe-acrobat-reader).

## Pontos para revisar com o advogado antes de usar

Este texto foi preparado para dar o máximo de proteção possível à Automine dentro da lei, mas **não substitui a revisão de um advogado**. Atenção especial a:

1. **Cliente que pode ser tratado como consumidor.** A Justiça às vezes aplica o Código de Defesa do Consumidor a microempresas e MEIs vulneráveis. Nesse caso, a aprovação por silêncio, a inversão do ônus da prova, o limite de responsabilidade e o foro podem ser questionados (CDC, art. 51). A declaração de contrato empresarial paritário (art. 421-A do Código Civil) ajuda, mas não é absoluta. Uma saída é uma versão com menos poderes para MEIs.
2. **Valores do Anexo I:** multa da mobilização, alçada de aprovação e planos.
3. **Anexo IV (dados pessoais):** mantenha atualizada a lista de suboperadores. Desde a v2.2, que também passou a citar o histórico das conversas, são a Cloudflare (onde o robô roda e guarda os dados cifrados, e a IA Workers AI), o WhatsApp (Meta) e, se for ligado, um provedor de IA externo indicado no aviso de privacidade ([CUSTOS.md](CUSTOS.md#outros-modelos-opcionais)). Os dados podem ser tratados fora do Brasil: confirme se as salvaguardas do art. 33 da LGPD citadas no anexo bastam. As versões 2.0 e 2.1 citavam outra nuvem e outro provedor de IA. Se algum cliente assinou essas versões, avise-o da troca pelo canal oficial.
4. **Canal oficial e WhatsApp não oficial:** se o número do robô for bloqueado, o contrato continua válido pelo e-mail cadastrado. Avise os clientes do número novo pelo canal oficial.
5. **Negativação:** sempre com aviso prévio por escrito (o robô já avisa antes).
6. **Comparação de preços entre clientes (9.3, v2.1):** o cliente vê só a mediana de pelo menos 3 outras empresas; a equipe vê fornecedor, preço e data para pedir cotações, sem citar quem comprou. Confirme se a autorização basta diante do dever de sigilo (9.5) e se o Anexo IV deve citar essa finalidade. Contratos enviados na v2.0 não têm a autorização expressa.
7. **Prazos de guarda (9.5 e Anexo IV, v2.1):** provas de comissão por 5 anos da última fatura, economias apresentadas por 12 meses (cláusula 6.3) e cópias operacionais por até 30 dias. Confirme se 5 anos bastam: a cobrança de dívida líquida prescreve em 5 anos (art. 206, § 5º, I, do Código Civil), mas o STJ aplica 10 anos (art. 205) a pedidos de indenização por descumprimento de contrato. Se o advogado pedir mais, mude `LEGAL_YEARS` em `worker/src/bot/retention.ts` e o Anexo IV juntos.
8. **Cadastros sem contrato assinado:** os dados de quem desiste antes de assinar saem depois de 90 dias sem resposta (`SIGNUP_KEEP_DAYS`), com aviso 7 dias antes, ou na hora com `APAGAR` ([OPERACAO.md](OPERACAO.md#cadastros-que-não-chegam-ao-contrato)). O aviso de privacidade do começo do cadastro informa o prazo. Confirme o prazo e se o registro da eliminação pode guardar o CNPJ (no MEI, ligado a uma pessoa).
9. **Histórico das conversas e pedidos do titular:** o robô guarda o texto das conversas de clientes encerrados junto com as provas de comissão (5 anos) e mascara o CPF digitado na conversa; a declaração completa (art. 19, II) sai na hora, em PDF, com a cópia eletrônica em JSON (art. 19, § 3º); pedidos de correção e eliminação têm prazo de 15 dias ([OPERACAO.md](OPERACAO.md#pedidos-do-titular-lgpd)). Desde a v2.2, o Anexo IV cita o histórico das conversas em "Dados tratados" e em "Guarda". Confirme se o resumo em formato simplificado (art. 19, I), com CPF e e-mail mascarados, atende ao direito de acesso, e se os textos fixos da declaração completa (em `worker/src/contracts/declaration.ts`: papéis, finalidades, bases legais, critérios e compartilhamento) estão de acordo com o contrato e o Anexo IV.

**Versão:** cada contrato enviado registra a versão do texto (hoje 2.2, em `worker/src/contracts/clauses.ts`). Ao mudar uma cláusula, mude a versão, gere de novo a página do site com `npm run contrato:pagina` (na pasta `worker/`), publique o robô (`npx wrangler deploy`) e publique o site.
