/** Textos do assistente (WhatsApp). Mantidos juntos para revisar o tom num lugar só. */
import { initialChecklist, KINDS } from "../documents/kinds";
import { titleCase } from "../models";

export const CONTRACT_PAGE = "https://automine.com.br/contrato/";

export const WELCOME =
  "Olá{nome}! Eu sou o assistente virtual da *Automine* 👋\n\n" +
  "Encontro economias nos custos da sua empresa — impostos, maquininha de cartão e vendas online, fornecedores, " +
  "energia, telefonia e tarifas bancárias — e mostro o valor na hora, com a conta feita.\n\n" +
  "A Automine só ganha uma comissão *sobre o que você economizar de verdade*. Sem economia, sem comissão.\n\n" +
  "Para começar, me envie o *CNPJ* da empresa.";

export const PRIVACY =
  "🔒 Seus dados e documentos ficam cifrados e são usados só para encontrar economias para a sua empresa " +
  "(LGPD). Detalhes na cláusula 9 do contrato: " + CONTRACT_PAGE + "#dados";

/** Aviso de privacidade do cadastro, com o prazo dos dados de quem não chega a assinar (LGPD, art. 9º). */
export function privacy(keepDays: number): string {
  return (
    PRIVACY + `\nSe o cadastro parar antes da assinatura, apago os dados depois de ${keepDays} dias sem ` +
    "resposta; para apagar na hora, responda *APAGAR*."
  );
}

export const ASK_CNPJ_AGAIN = "Não reconheci esse CNPJ 🤔 Envie os 14 caracteres, com ou sem pontuação (ex.: 00.000.000/0000-00).";
export const ASK_NAME = "Perfeito! Qual é o seu *nome completo*? Ele vai no contrato como representante da empresa.";
export function askCpf(nome: string): string {
  return (
    `Obrigado, ${nome}! Agora o seu *CPF* — ele confere a sua assinatura no gov.br. ` +
    "Fica guardado com segurança e não aparece completo nas mensagens."
  );
}
export const ASK_EMAIL = "E o seu *e-mail*? Ele entra como canal oficial do contrato, junto com este WhatsApp. (Se preferir, responda *pular*.)";
export const ASK_REGIME =
  "Qual é o regime tributário da empresa?\n*1* Simples Nacional\n*2* MEI\n*3* Lucro Presumido\n" + "*4* Lucro Real\n*5* Não sei";
export const ASK_RAZAO = "Não consegui consultar o CNPJ agora. Me diga a *razão social* da empresa (como está no cartão CNPJ):";

export const SIGNING_STEPS =
  "*Como assinar pelo gov.br (grátis, uns 2 minutos):*\n" +
  "1. Salve o PDF acima no celular ou computador\n" +
  "2. Acesse *assinador.iti.br* e entre com a sua conta gov.br (nível prata ou ouro)\n" +
  "3. Escolha o arquivo, posicione a assinatura e confirme com o código do app gov.br\n" +
  "4. Toque em *Baixar* e me envie aqui o PDF assinado\n\n" +
  "⚠️ Não edite nem imprima o PDF antes de assinar — eu confiro se é exatamente o arquivo enviado.\n" +
  "Quer ler com calma, com um resumo de cada cláusula? " + CONTRACT_PAGE;

export const AWAITING_HELP =
  "Estou aguardando o *contrato assinado* (o arquivo PDF baixado do assinador.iti.br).\n\n" +
  "*1* Reenviar o contrato\n*2* Ver o passo a passo da assinatura\n*3* Corrigir meus dados\n" +
  "*4* Falar com um especialista";

export const GOVBR_LEVEL =
  "Para assinar, a conta gov.br precisa ser *prata* ou *ouro*. Dá para subir de nível de graça pelo app gov.br, " +
  "validando o rosto ou pelo app do seu banco (em Conta gov.br > Níveis da conta).";

export const MENU =
  "*Menu* — responda com o número:\n" +
  "*1* Enviar documentos\n*2* Minhas economias\n*3* Pendências do mês\n*4* Faturas\n*5* Contrato\n" +
  "*6* Falar com um especialista\n*7* Dúvidas\n*8* Relatório de economia\n\n🔒 Seus dados (LGPD): responda *MEUS DADOS*";

export const SEND_DOCS =
  "Pode enviar aqui mesmo: PDF, foto, planilha (Excel/CSV), XML de nota fiscal ou extrato OFX — um de cada vez " +
  "ou vários juntos (também aceito .zip). Eu leio, guardo cifrado e calculo as economias. 📎";

export const FAQ_MENU =
  "*Dúvidas frequentes* — responda com o número:\n" +
  "*1* Como vocês calculam a economia?\n*2* Quando e como pago a comissão?\n*3* Quais documentos preciso enviar?\n" +
  "*4* Meus dados estão seguros?\n*5* E se eu atrasar os documentos?\n*6* Como cancelar?\n*0* Voltar ao menu";

export const FAQ: Record<string, string> = {
  "1":
    "Cada economia tem uma *linha de base* (quanto você pagava) e a conta do novo custo, com a memória de cálculo " +
    "(responda *DETALHES* e o código, ex.: DETALHES OP-000012). As economias imediatas são calculadas na hora a " +
    "partir dos seus documentos; as que dependem de negociação são validadas pela equipe antes.",
  "2":
    "Todo mês, depois do prazo de envio dos documentos, você recebe o demonstrativo com a economia de cada item e a " +
    "comissão, junto com a fatura em PIX. Você tem 5 dias úteis para contestar qualquer item. Sem economia " +
    "realizada, não há cobrança.",
  "3":
    "No início, o histórico para o diagnóstico (extratos do Simples/DAS, maquininha, contas, notas de compra). " +
    "Depois, todo mês até o 5º dia útil: faturamento e guias pagas, mais as contas e extratos que você já enviou " +
    "antes. Responda *3* no menu para ver o que falta.",
  "4":
    "Sim. Os arquivos ficam cifrados, separados por empresa, e só são usados para encontrar e medir economias. " +
    "Não usamos seus dados para treinar inteligência artificial. Para ver o que guardamos, responda *MEUS DADOS*; " +
    "a eliminação vale ao final do contrato, pelos prazos da cláusula 9.5.",
  "5":
    "Eu aviso antes do prazo. Se faltar algo, você recebe uma notificação e tem 5 dias úteis para regularizar. " +
    "Depois disso o atendimento fica suspenso até o envio — e volta na hora em que os documentos chegam.",
  "6":
    "Depois dos primeiros 90 dias, qualquer parte pode encerrar com 30 dias de aviso por aqui. As comissões das " +
    "economias já implementadas seguem até o fim do período de captura (cláusula 11).",
};

export const ASK_SPECIALIST =
  "Combinado! Avisei a equipe e um especialista vai falar com você por aqui mesmo, em horário comercial. " +
  "Enquanto isso, pode continuar enviando documentos. 🙂";

export const AUDIO = "Ainda não consigo ouvir áudios 🙏 Pode escrever a mensagem ou enviar o documento?";
export function tooLarge(mb: number): string {
  return `Esse arquivo passou de ${mb} MB e o WhatsApp não me entregou. Pode enviar em partes ou compactado (.zip)?`;
}
export const UNSUPPORTED = "Não consigo abrir esse tipo de mensagem. Pode enviar como texto, PDF, foto ou planilha?";
export const DOWNLOAD_FAILED = "Não consegui baixar esse arquivo 😕 Pode enviar de novo?";
export const ERROR = "Tive um problema para processar sua mensagem e já avisei a equipe. Pode tentar de novo em alguns minutos?";
export const PAUSED_NOTE = "A equipe está falando com você por aqui; volto a responder automaticamente mais tarde.";
export const TERMINATED = "O contrato desta empresa com a Automine está encerrado. Para retomar, responda *especialista*.";

export const TERMINATED_COLLECTING =
  "O contrato desta empresa com a Automine está encerrado. As comissões das economias já implementadas continuam " +
  "até o fim de cada período de captura (cláusula 11.3), e as faturas chegam por aqui.\n\n" +
  "Responda:\n*FATURAS* para ver as faturas\n*PIX* para pagar\n*CONTESTO* e o motivo para contestar uma fatura\n" +
  "*DETALHES OP-n* para ver a conta de uma economia\n*CONTRATO* para receber o contrato\n" +
  "*ESPECIALISTA* para falar com a equipe\n\n" +
  "Pode mandar por aqui o extrato de cada mês: com ele, a economia é medida, e não presumida (cláusula 7.4).";

export function diagnosisChecklist(regime: string): string {
  const lines = ["*Diagnóstico inicial* — envie o que tiver (quanto mais, mais economia eu encontro):"];
  initialChecklist(regime).forEach(([kind, period], i) => {
    const k = KINDS[kind]!;
    lines.push(`${i + 1}. *${k.label}* — ${period}\n   _${k.how_to}_`);
  });
  lines.push("\nPode mandar fotos, PDFs, planilhas ou um .zip com tudo. Comece pelo que for mais fácil 😉");
  return lines.join("\n");
}

export function welcome(name: string | null | undefined): string {
  const first = name ? name.trim().split(/\s+/)[0] : "";
  return WELCOME.replace("{nome}", first ? `, ${titleCase(first)}` : "");
}
