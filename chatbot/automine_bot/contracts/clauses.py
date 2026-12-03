"""Texto do Contrato v2 — fonte única para o PDF assinado no gov.br e para a página interativa.

Cada cláusula é um modelo Jinja2 preenchido com os dados do Quadro-Resumo (``t``). Cada seção
traz um resumo em linguagem simples (``resumo``), exibido na versão interativa e no WhatsApp.
Revisão por advogado recomendada antes do uso em produção (veja docs/CONTRATO.md).
A versão acompanha o texto: mudou uma cláusula, mude ``VERSION`` (fica registrada em cada contrato enviado).
"""
from __future__ import annotations

VERSION = "2.1"
TITLE = "Contrato de análise, negociação e gestão de custos com remuneração por êxito"

SECTIONS: list[dict] = [
    {
        "id": "definicoes", "titulo": "Definições",
        "resumo": "Explica os termos usados no contrato, como economia líquida, oportunidade e canal oficial.",
        "clausulas": [
            "Para este contrato: (a) <b>Oportunidade</b> é cada medida de redução de custo ou recuperação de valores "
            "registrada pela INTERMEDIADORA com código próprio; (b) <b>Economia líquida (E)</b> é a diferença favorável "
            "entre o custo que a CONTRATANTE suportaria pela linha de base e o custo efetivo, somada às recuperações "
            "efetivamente recebidas ou compensadas, deduzidos os custos diretos de implementação, os tributos diretamente "
            "incidentes e as reversões; (c) <b>Linha de base</b> é o custo, a taxa, o preço ou o volume de referência "
            "registrado na Oportunidade antes da medida; (d) <b>Canal oficial</b> é o WhatsApp da INTERMEDIADORA "
            "({{ t.automine_whatsapp }}), os números cadastrados pela CONTRATANTE e os e-mails do Quadro-Resumo; "
            "(e) <b>Assistente virtual</b> é o sistema automatizado da INTERMEDIADORA que atende pelo canal oficial; "
            "(f) <b>Competência</b> é o mês a que se referem os documentos e a economia; (g) <b>Dia útil</b> segue o "
            "calendário da sede da CONTRATANTE.",
        ],
    },
    {
        "id": "objeto", "titulo": "Objeto e forma de prestação",
        "resumo": "A Automine procura economias nos seus custos, negocia por você e só recebe comissão sobre o que você "
                  "economizar de verdade. O atendimento é feito por um assistente virtual, com revisão da equipe.",
        "clausulas": [
            "A INTERMEDIADORA prestará serviços de análise, identificação, negociação preparatória e acompanhamento de "
            "Oportunidades de redução de custos e de recuperação de valores nas frentes do Quadro-Resumo, sendo "
            "remunerada exclusivamente por êxito, na forma da cláusula 7.",
            "Os serviços são executados por meio do assistente virtual, com processamento automatizado e inteligência "
            "artificial, e com revisão humana dos achados relevantes antes de qualquer ato perante terceiros. As "
            "estimativas apresentadas na hora (\"economia estimada\") são indicativas; a comissão incide somente sobre a "
            "economia realizada.",
            "A INTERMEDIADORA tem autonomia técnica para escolher métodos, ferramentas, amostragens, ordem das análises, "
            "fornecedores consultados e estratégia de negociação, e poderá incluir novas frentes de análise mediante "
            "simples comunicação pelo canal oficial, sem custo fixo adicional.",
            "O serviço é obrigação de meio. A implementação de cada Oportunidade depende de aprovação da CONTRATANTE, "
            "expressa ou tácita (cláusula 6).",
            "Atos privativos de advogado, contador, corretor ou instituição autorizada serão praticados por profissionais "
            "habilitados escolhidos ou aprovados pela CONTRATANTE, cabendo à INTERMEDIADORA coordená-los. A "
            "INTERMEDIADORA não recebe recursos da CONTRATANTE, não movimenta suas contas e não presta atividade "
            "regulada sem habilitação.",
        ],
    },
    {
        "id": "formacao", "titulo": "Formação eletrônica, assinatura e vigência",
        "resumo": "Você assina pelo gov.br, de graça. A assinatura tem validade jurídica e o contrato vale por 24 meses, "
                  "renovando automaticamente.",
        "clausulas": [
            "Este contrato é celebrado por meio eletrônico: a proposta enviada pela INTERMEDIADORA pelo canal oficial "
            "(art. 427 do Código Civil) é aceita pela assinatura eletrônica avançada do representante da CONTRATANTE na "
            "plataforma gov.br (Lei 14.063/2020, art. 4º, II) ou por assinatura qualificada com certificado ICP-Brasil. "
            "As partes admitem como válida a autoria e a integridade comprovadas por esses meios (MP 2.200-2/2001, art. "
            "10, § 2º), e o contrato se forma com o envio do arquivo assinado (art. 434 do Código Civil).",
            "A INTERMEDIADORA manifesta sua vontade ao emitir esta proposta identificada pelo código {{ t.codigo }} e "
            "pela impressão digital (hash) do conteúdo, podendo também assiná-la eletronicamente. O registro de envio, o "
            "arquivo assinado e o relatório de validação da assinatura fazem prova da contratação.",
            "Nos termos do art. 784, III e § 4º, do Código de Processo Civil, a assinatura eletrônica cuja integridade é "
            "conferida pelo provedor dispensa testemunhas.",
            "O signatário declara ter poderes para representar a CONTRATANTE. O envio de documentos ou o uso dos "
            "serviços após a assinatura importa ratificação inequívoca (art. 662, parágrafo único, do Código Civil).",
            "O contrato vigora por {{ t.prazo_meses }} meses a contar da assinatura, renovando-se automaticamente por "
            "iguais períodos, salvo aviso de não renovação com 30 dias de antecedência.",
        ],
    },
    {
        "id": "canal", "titulo": "Canal oficial e comunicações",
        "resumo": "O WhatsApp e o e-mail cadastrados valem como canal oficial: avisos, aprovações, notificações e faturas "
                  "enviados por eles têm validade. Mantenha os números atualizados.",
        "clausulas": [
            "Notificações, avisos, aprovações, relatórios, demonstrativos e faturas serão válidos quando enviados pelo "
            "canal oficial (art. 107 do Código Civil).",
            "Considera-se recebida a mensagem entregue no número cadastrado ou, se não houver confirmação de entrega, a "
            "enviada há 1 dia útil, independentemente de confirmação de leitura. Comunicações ao último número ou e-mail "
            "cadastrado são eficazes até que a CONTRATANTE informe a alteração pelo próprio canal.",
            "Respostas enviadas pelos números cadastrados — inclusive a escolha de opções numeradas e expressões como "
            "\"APROVO\" — valem como manifestação escrita da CONTRATANTE, que responde pelo uso dos números que cadastrar.",
        ],
    },
    {
        "id": "documentos", "titulo": "Envio mensal de documentos e suspensão por omissão",
        "resumo": "Todo mês, até o {{ t.dia_util_documentos }}º dia útil, você envia os documentos do mês anterior "
                  "(Anexo II). Se faltar algo, o assistente avisa; persistindo a falta, o acesso fica suspenso até "
                  "regularizar — e a comissão das economias já implementadas continua valendo.",
        "clausulas": [
            "Para o diagnóstico inicial, a CONTRATANTE entregará os documentos do Anexo II em até 10 dias úteis da "
            "assinatura.",
            "Até o {{ t.dia_util_documentos }}º dia útil de cada mês, a CONTRATANTE enviará pelo canal oficial os "
            "documentos da competência anterior listados no Anexo II, completos, verdadeiros e atualizados, inclusive os "
            "desfavoráveis e os que mostrem a implementação de Oportunidades registradas. Lembretes automáticos não "
            "dispensam o dever.",
            "A falta de envio no prazo caracteriza descumprimento de dever essencial. Notificada pelo canal oficial, a "
            "CONTRATANTE terá {{ t.carencia_dias_uteis }} dias úteis para regularizar; persistindo a omissão, a "
            "INTERMEDIADORA poderá suspender o acesso ao assistente virtual e a execução dos serviços (arts. 476 e 477 do "
            "Código Civil) até a regularização, que restabelece o acesso automaticamente.",
            "A suspensão não afeta as comissões sobre Oportunidades implementadas, que continuam devidas, nem a presunção "
            "da cláusula 7.4. Suspensão por mais de 60 dias corridos autoriza a resolução do contrato pela "
            "INTERMEDIADORA, com os efeitos da cláusula 11.",
            "A CONTRATANTE autoriza a INTERMEDIADORA a solicitar diretamente a fornecedores, adquirentes, "
            "concessionárias, bancos e órgãos públicos as segundas vias, extratos e informações necessárias, na forma da "
            "procuração do Anexo III, e fornecerá as procurações eletrônicas e acessos de consulta que os destinatários "
            "exigirem.",
        ],
    },
    {
        "id": "oportunidades", "titulo": "Oportunidades, validação e aprovação",
        "resumo": "Cada economia encontrada ganha um código e a memória de cálculo. Você aprova pelo WhatsApp; se não "
                  "responder em {{ t.prazo_aprovacao }} dias úteis, economias até {{ t.alcada }} por mês contam como "
                  "aprovadas. Se você implementar por conta própria uma economia que apresentamos, a comissão é devida.",
        "clausulas": [
            "Cada Oportunidade será registrada e comunicada pelo canal oficial com código, data, dados de origem, medida "
            "proposta, linha de base e memória de cálculo. Economias imediatas são informadas na hora como estimativa; as "
            "que dependem de negociação com terceiros são comunicadas como \"economia validada\" após conferência humana.",
            "A CONTRATANTE aprovará ou recusará cada Oportunidade validada pelo canal oficial. Considera-se aprovada a "
            "Oportunidade validada cuja economia mensal estimada não ultrapasse {{ t.alcada }} e que não imponha nova "
            "obrigação financeira além da substituição do fornecedor ou da condição atual, se não houver recusa em "
            "{{ t.prazo_aprovacao }} dias úteis da comunicação (art. 111 do Código Civil). A recusa dispensa motivação.",
            "Se a CONTRATANTE, suas filiais, controladas ou partes relacionadas implementarem, diretamente ou por "
            "terceiros, Oportunidade registrada e comunicada — ainda que antes recusada — em até 12 meses da comunicação, "
            "presume-se a contribuição da INTERMEDIADORA e é devida a comissão, alocação de risco que as partes "
            "reconhecem como razoável (art. 421-A, II, do Código Civil). A presunção cede à prova documental de "
            "iniciativa própria anterior à comunicação.",
            "No diagnóstico inicial a CONTRATANTE informará as iniciativas de redução de custos já em curso; as não "
            "informadas presumem-se posteriores à comunicação da Oportunidade correspondente.",
        ],
    },
    {
        "id": "remuneracao", "titulo": "Remuneração por êxito",
        "resumo": "Sem economia, sem comissão. Você paga {{ t.comissao_texto }} sobre a economia líquida realizada, por "
                  "{{ t.captura_meses }} meses em cada economia recorrente, e sobre os valores efetivamente recuperados.",
        "clausulas": [
            "A comissão corresponde a {{ t.comissao_texto }} da Economia líquida (E) realizada em cada competência, "
            "conforme o Anexo I. Não há taxa fixa, de adesão ou de manutenção.",
            "Para economias recorrentes, a comissão incide sobre cada competência durante {{ t.captura_meses }} meses "
            "contados da primeira competência realizada da Oportunidade (período de captura). Para recuperações "
            "pontuais (restituições, compensações, estornos), incide sobre o valor efetivamente recebido, abatido ou "
            "utilizado para extinguir obrigação, quando ocorrer, ainda que após o término do contrato.",
            "Na apuração de E normalizam-se volume, mix, sazonalidade e reajustes contratuais; excluem-se quedas de "
            "demanda e benefícios gerais obrigatórios. Crédito tributário só entra quando restituído ou compensado; se "
            "glosado depois, a comissão correspondente será creditada na fatura seguinte ou devolvida.",
            "Implementada a Oportunidade, presume-se mantida em cada competência do período de captura a economia "
            "mensal validada, salvo se a CONTRATANTE demonstrar, com os documentos do Anexo II entregues no prazo, que a "
            "economia não ocorreu ou foi menor. As partes convencionam essa distribuição do ônus da prova nos termos do "
            "art. 373, § 3º, do Código de Processo Civil, e a regra de interpretação nos termos do art. 113, § 2º, do "
            "Código Civil.",
            "A comissão inclui os tributos da INTERMEDIADORA; retenções obrigatórias feitas pela CONTRATANTE serão "
            "comprovadas e abatidas. É vedado fracionar Oportunidades ou períodos para reduzir a comissão.",
            "A CONTRATANTE pode migrar para plano superior a qualquer tempo; a redução de plano vale a partir da "
            "renovação seguinte.",
        ],
    },
    {
        "id": "pagamento", "titulo": "Demonstrativo, faturamento e pagamento",
        "resumo": "Todo mês você recebe o demonstrativo com a economia de cada item e a comissão, mais a fatura com PIX. "
                  "Você tem {{ t.prazo_contestacao }} dias úteis para contestar; depois disso, o valor é considerado aceito.",
        "clausulas": [
            "Encerrado o prazo de envio dos documentos, a INTERMEDIADORA enviará o Demonstrativo de Economia e Comissão "
            "(Anexo V), discriminando cada Oportunidade, a linha de base, o método de apuração (medido ou presumido) e a "
            "comissão, acompanhado da fatura e do PIX para pagamento.",
            "A CONTRATANTE poderá contestar itens específicos em {{ t.prazo_contestacao }} dias úteis do recebimento, "
            "apresentando seus cálculos e documentos. Itens não contestados no prazo consideram-se aceitos (art. 111 do "
            "Código Civil), tornando a obrigação certa, líquida e exigível; itens contestados seguem para conciliação em "
            "até 10 dias úteis.",
            "O pagamento vence {{ t.vencimento_dias }} dias após a emissão da fatura. A parte incontroversa é paga "
            "independentemente dos itens em conciliação.",
            "A INTERMEDIADORA poderá emitir duplicata de prestação de serviços (Lei 5.474/1968, art. 20) e levá-la a "
            "protesto, servindo o demonstrativo aceito como comprovante da prestação.",
            "O atraso sujeita o valor devido a correção pelo IPCA, multa de 10%, juros de 1% ao mês pro rata die e "
            "despesas de cobrança, inclusive honorários advocatícios de 10% na cobrança extrajudicial, observada a Lei "
            "14.905/2024. Após 15 dias de atraso, a INTERMEDIADORA poderá suspender os serviços e, mediante aviso prévio, "
            "registrar o débito em cadastros de proteção ao crédito.",
            "A INTERMEDIADORA poderá ceder os créditos deste contrato a terceiros (art. 286 do Código Civil), com "
            "notificação à CONTRATANTE (art. 290).",
        ],
    },
    {
        "id": "dados", "titulo": "Dados pessoais, inteligência artificial e sigilo",
        "resumo": "Seus documentos ficam cifrados e só são usados para encontrar economias. Não treinamos IA com seus "
                  "dados. Usamos dados anonimizados e agregados para melhorar as referências de mercado e "
                  "comparar preços entre clientes, sem identificar ninguém. Encerrado o contrato, apagamos as cópias "
                  "em até 30 dias e guardamos só o que comprova as comissões, pelos prazos do Anexo IV.",
        "clausulas": [
            "Na análise feita segundo as instruções da CONTRATANTE, ela é controladora e a INTERMEDIADORA operadora dos "
            "dados pessoais; para finalidades próprias (faturamento, cobrança, obrigações legais e exercício de direitos) "
            "cada parte é controladora independente (Lei 13.709/2018 — LGPD, art. 7º, V e IX). O Anexo IV descreve "
            "categorias, finalidades, suboperadores e prazos.",
            "A INTERMEDIADORA mantém criptografia em trânsito e em repouso, segregação por cliente, acesso mínimo, "
            "registro de acessos e cópias de segurança. Transferências internacionais a suboperadores (aplicativo de "
            "mensagens, nuvem e provedores de IA) observarão o art. 33 da LGPD e a Resolução CD/ANPD 19/2024.",
            "É vedado usar os dados da CONTRATANTE para treinar modelos de IA de uso geral. A INTERMEDIADORA poderá usar "
            "dados anonimizados e agregados, que não identificam a CONTRATANTE nem pessoas (art. 12 da LGPD), para "
            "calibrar referências de mercado e melhorar seus serviços. A CONTRATANTE autoriza, em especial, o uso dos "
            "preços de suas compras, sem identificá-la, para comparar preços entre clientes, exibindo a cada um apenas "
            "valores agregados de pelo menos três empresas, e para buscar junto a fornecedores condições equivalentes "
            "para outros clientes, sem revelar a identidade da CONTRATANTE nem os preços por ela negociados.",
            "A CONTRATANTE não enviará número integral de cartão, CVV, senhas, códigos de autenticação, chaves privadas "
            "ou dados sensíveis dispensáveis. Incidentes relevantes serão comunicados entre as partes em até 24 horas da "
            "ciência.",
            "As partes guardarão sigilo sobre as informações recebidas durante o contrato e por 5 anos após o término. "
            "Encerrada a finalidade, as cópias operacionais serão eliminadas em até 30 dias e as cópias de segurança no "
            "rodízio seguinte, ressalvada a guarda exigida por lei ou necessária ao exercício de direitos, inclusive a "
            "cobrança das comissões e a defesa em contestações e processos, pelos prazos do Anexo IV.",
        ],
    },
    {
        "id": "responsabilidade", "titulo": "Responsabilidades",
        "resumo": "Você responde pelos dados que envia e pelas decisões que toma; a Automine responde pelo cuidado "
                  "técnico, com limite de responsabilidade, salvo dolo ou culpa grave.",
        "clausulas": [
            "A CONTRATANTE responde pela veracidade e licitude dos dados e documentos que fornece e por suas decisões de "
            "implementação. A INTERMEDIADORA responde pelo cuidado técnico exigível e pelos atos de seus prepostos, "
            "inclusive quando usar automação ou IA.",
            "Cada parte responde pelos danos diretos que causar. Em alocação de riscos que as partes reconhecem como "
            "paritária (art. 421-A do Código Civil), a responsabilidade da INTERMEDIADORA fica limitada ao total das "
            "comissões pagas nos 12 meses anteriores ao fato, salvo dolo, culpa grave, violação de sigilo ou de proteção "
            "de dados.",
            "Decisões de autoridades, glosas, inadimplemento de fornecedores e variações de mercado não geram, por si, "
            "responsabilidade da INTERMEDIADORA. Estimativas não são garantia de resultado.",
            "Métodos, sistemas e modelos da INTERMEDIADORA permanecem de sua titularidade; a CONTRATANTE pode usar os "
            "relatórios recebidos para gestão, auditoria e defesa. As partes cumprirão a Lei 12.846/2013 (anticorrupção).",
        ],
    },
    {
        "id": "encerramento", "titulo": "Encerramento",
        "resumo": "Depois dos primeiros 90 dias, qualquer parte pode encerrar com 30 dias de aviso. As comissões das "
                  "economias já implementadas continuam até o fim do período de captura.",
        "clausulas": [
            "Após os primeiros 90 dias (período de mobilização), qualquer parte pode resilir o contrato com aviso de 30 "
            "dias pelo canal oficial. A saída imotivada da CONTRATANTE durante a mobilização sujeita-a à multa "
            "compensatória do Anexo I, limitada a {{ t.multa_referencia }} e proporcional aos dias restantes.",
            "O inadimplemento material não sanado em 10 dias úteis da notificação autoriza a resolução pela parte "
            "prejudicada. Indício concreto de fraude ou adulteração de documentos autoriza a suspensão imediata e, "
            "comprovado, a resolução imediata pela INTERMEDIADORA, aplicando-se a mesma multa compensatória.",
            "Em qualquer encerramento: (a) as comissões sobre Oportunidades implementadas continuam devidas até o fim de "
            "cada período de captura, subsistindo o dever de envio dos documentos de medição e a presunção da cláusula "
            "7.4; (b) Oportunidades comunicadas antes do término e implementadas em até 12 meses após ele geram comissão "
            "(cláusula 6.3); (c) recuperações pontuais geram comissão quando realizadas.",
            "A multa compensatória observa os arts. 412 e 413 do Código Civil e não se aplica à saída por força maior "
            "comprovada. Investimentos significativos feitos pela INTERMEDIADORA para a CONTRATANTE estendem o aviso "
            "prévio pelo prazo compatível (art. 473, parágrafo único, do Código Civil).",
        ],
    },
    {
        "id": "gerais", "titulo": "Disposições gerais e foro",
        "resumo": "Regras gerais de interpretação, atualizações futuras do contrato e o foro de {{ t.foro }}.",
        "clausulas": [
            "As partes declaram que puderam esclarecer dúvidas e discutir as cláusulas pelo canal oficial antes da "
            "assinatura, que se trata de contrato empresarial paritário (art. 421-A do Código Civil) e que a alocação de "
            "riscos aqui definida reflete a remuneração exclusivamente por êxito.",
            "A INTERMEDIADORA poderá atualizar a versão deste contrato para Oportunidades futuras mediante aviso de 30 "
            "dias pelo canal oficial; a CONTRATANTE poderá, nesse prazo, recusar a nova versão e resilir o contrato sem "
            "multa.",
            "A tolerância de qualquer parte não implica novação ou renúncia. A invalidade de uma disposição não "
            "prejudica as demais. As partes são independentes, sem vínculo societário, trabalhista ou de exclusividade.",
            "Fica eleito o foro da comarca de {{ t.foro }}, domicílio da INTERMEDIADORA (art. 63, § 1º, do Código de "
            "Processo Civil), sem prejuízo de medidas urgentes.",
        ],
    },
]

ANNEX_TITLES = {
    "I": "Anexo I — Condições econômicas",
    "II": "Anexo II — Documentos do diagnóstico e envio mensal",
    "III": "Anexo III — Procuração para informações e diligências",
    "IV": "Anexo IV — Tratamento de dados pessoais",
    "V": "Anexo V — Modelo de demonstrativo mensal",
}

POWERS = (
    "Identificar-se como mandatária da OUTORGANTE; solicitar e receber diretamente informações, segundas vias, "
    "extratos, faturas, contratos e arquivos; consultar e conferir lançamentos; pedir esclarecimentos, contestar "
    "cobranças indevidas e pedir estornos e a correção de erros materiais; solicitar propostas, cotações e "
    "reduções de tarifas e taxas e negociar condições comerciais, sem vincular a OUTORGANTE; acompanhar protocolos "
    "e respostas. A aceitação de proposta vinculante, a assinatura de contratos, a movimentação de contas, a "
    "confissão de dívida, a renúncia de direitos e a representação em juízo dependem de aprovação específica da "
    "OUTORGANTE pelo canal oficial ou de instrumento próprio. Vedados o substabelecimento sem autorização e a "
    "representação de ambos os lados da mesma negociação. Validade: enquanto vigorar o contrato e pelo período de "
    "captura das Oportunidades implementadas."
)
