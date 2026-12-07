/**
 * PDF da declaração completa dos dados pessoais (LGPD, art. 19, II), no mesmo visual do contrato: origem de cada dado
 * (e a inexistência de registro, quando não há), finalidades, critérios, compartilhamento, guarda e direitos. Os dados
 * chegam prontos do robô (privacy.ts); aqui ficam só a diagramação e os textos fixos, alinhados ao Anexo IV.
 */
import type { Company } from "../config";
import { writePdf, MM } from "../pdf/doc";
import { plain, type Block } from "../pdf/layout";
import { fmtDate, fmtDatetime } from "../timeutil";
import { fmtCnpj, hexToBytes, sha256Hex } from "../util";
import { ANNEX_IV, S, cell, gridTable, h2, header, kvTable, newFlow, p } from "./render";

export interface DeclarationRow {
  dado: string;
  /** o que está guardado, ou "nenhum" (art. 19, II: a inexistência de registro também se declara) */
  conteudo: string;
  origem: string;
  /** desde quando (data), ou "" */
  desde: string;
}

export interface DeclarationView {
  /** número do pedido (Client.profile.lgpd) */
  numero: number;
  emitida_em: number;
  titular: { nome: string; whatsapp: string };
  empresa: { razao_social: string; cnpj: string };
  /** contrato assinado: finalidades e papéis do contrato; senão, só a preparação do contrato */
  assinado: boolean;
  linhas: DeclarationRow[];
  /** outros números da mesma empresa, com cadastro próprio (cada pessoa pede a sua declaração) */
  outros_numeros: number;
  /** leitura de documentos difíceis por IA ligada */
  ia: boolean;
  /** até quando os dados ficam (o mesmo texto do MEUS DADOS) */
  guarda: string[];
  /** nome do arquivo com a cópia eletrônica que acompanha a declaração */
  copia: string;
}

const ROLES_SIGNED =
  "Na análise feita para a empresa, ela é a controladora dos dados e a Automine a operadora. No faturamento, na " +
  "cobrança, nas obrigações legais e no exercício de direitos, cada uma é controladora independente (cláusula 9.1 do " +
  "contrato).";
const ROLES_UNSIGNED = "Antes da assinatura, a Automine trata os dados só para preparar e enviar o contrato.";

const PURPOSES_SIGNED: [string, string][] = [
  ["Finalidades", "Identificar, negociar e medir economias; emitir demonstrativos e faturas; cumprir obrigações legais; exercer direitos."],
  [
    "Bases legais",
    "Execução do contrato (LGPD, art. 7º, V), legítimo interesse (art. 7º, IX) e cumprimento de obrigação legal (art. 7º, II).",
  ],
  [
    "O que não fazemos",
    "Não vendemos nem cedemos seus dados e não os usamos para treinar modelos de IA. Os preços de compra entram na " +
      "comparação entre clientes sem identificar a empresa (cláusula 9.3).",
  ],
];
const PURPOSES_UNSIGNED: [string, string][] = [
  ["Finalidade", "Preparar e enviar o contrato e conferir a assinatura."],
  ["Base legal", "Procedimentos preliminares a um contrato, a pedido do titular (LGPD, art. 7º, V)."],
];

function criteria(d: DeclarationView): string[] {
  const out = [
    "Leitura dos documentos: regras automáticas leem planilhas, extratos (OFX e CSV), notas fiscais (XML) e o texto de " +
      "PDFs e fotos." +
      (d.ia
        ? " O que as regras não entendem passa por um modelo de IA (Workers AI da Cloudflare ou outro provedor indicado " +
          "no Anexo IV), que não usa os dados para treinamento."
        : ""),
    "Cálculo das economias: os valores dos documentos são comparados com referências de mercado (taxas de maquininhas " +
      "e gateways publicadas pelas empresas, tarifas bancárias, regras do Simples Nacional e dos demais regimes, tarifas " +
      "de energia, água e telefonia). As economias que dependem de negociação passam pela equipe antes de chegar a você.",
    "Comparação de preços entre clientes: os preços de compra das notas entram, sem identificar a empresa, numa mediana " +
      "de pelo menos 3 empresas (cláusula 9.3).",
    "Medição e comissão: cada economia implementada é medida com os documentos do mês; sem eles, vale a economia " +
      "presumida (cláusula 7.4). A comissão é calculada sobre a economia (cláusula 7).",
    "Decisão automática: se os documentos do mês não chegarem e a falta continuar depois do aviso, o atendimento é " +
      "suspenso automaticamente até a regularização (cláusula 5.3). Você pode pedir que uma pessoa da equipe revise essa " +
      "decisão (LGPD, art. 20): responda ESPECIALISTA. Nenhuma outra decisão sobre você é tomada só pelo sistema.",
  ];
  return d.assinado ? out : ["Análise: nenhuma. Documentos só são analisados, e economias só são calculadas, depois da assinatura do contrato."];
}

const SHARING =
  "Com a sua aprovação, a Automine apresenta os dados da empresa a fornecedores, adquirentes, bancos e concessionárias " +
  "para negociar em seu nome (procuração do Anexo III). O CNPJ é enviado à BrasilAPI ou à ReceitaWS para buscar os " +
  "dados públicos da empresa.";
const SECURITY =
  "Arquivos cifrados em repouso (AES-256-GCM), acesso restrito por cliente, registro de acessos e cópias de segurança. " +
  "O CPF digitado na conversa fica mascarado no texto guardado.";

export function declarationBlocks(d: DeclarationView, co: Company): Block[] {
  const b: Block[] = [];
  b.push(header(`Declaração de dados pessoais<br>Pedido nº ${d.numero} · ${fmtDate(d.emitida_em)}`));
  b.push(p(plain("LGPD · art. 19, II"), S.kicker, { mt: 5 * MM, align: "left" }));
  b.push(p(plain("Declaração completa dos seus dados"), S.h1, { mt: 2 * MM, mb: 2 * MM, align: "left" }));
  b.push(p(plain(
    "Esta declaração mostra quais dados pessoais a Automine guarda sobre você, de onde vieram, para que são usados, com " +
      "que critérios, com quem são compartilhados e até quando ficam guardados. Ela foi gerada em " +
      `${fmtDatetime(d.emitida_em)} (horário de Brasília), com o que estava guardado nesse momento.`,
  ), S.lead, { mb: 3 * MM }));
  b.push(kvTable([
    ["Titular", [{ text: d.titular.nome || "não informado", bold: true }, { text: ` · WhatsApp ${d.titular.whatsapp}` }]],
    ["Empresa", plain(`${d.empresa.razao_social} · CNPJ ${fmtCnpj(d.empresa.cnpj)}`)],
    ["Quem trata os dados", plain(
      `${co.razao_social}${co.cnpj ? ` · CNPJ ${fmtCnpj(co.cnpj)}` : ""} · contato de privacidade: ${co.email}`,
    )],
    ["Papéis", plain(d.assinado ? ROLES_SIGNED : ROLES_UNSIGNED)],
  ]));

  b.push(h2("Dados guardados e origem"));
  b.push(gridTable(
    ["Dado", "O que está guardado", "Origem", "Desde"],
    d.linhas.map((r) => ({
      cells: [
        cell(plain(r.dado), { style: S.th }),
        cell(plain(r.conteudo)),
        cell(plain(r.origem), { style: S.note }),
        cell(plain(r.desde || "—"), { nowrap: true }),
      ],
    })),
  ));
  if (d.outros_numeros > 0) {
    b.push(p(plain(
      `Outros ${d.outros_numeros} número(s) da empresa têm cadastro próprio e não entram nesta declaração: são dados de ` +
        "outras pessoas, e cada uma pode pedir a sua.",
    ), S.note));
  }

  b.push(h2("Para que usamos"));
  b.push(kvTable((d.assinado ? PURPOSES_SIGNED : PURPOSES_UNSIGNED).map(([k, v]) => [k, plain(v)])));

  b.push(h2("Critérios utilizados"));
  for (const line of criteria(d)) {
    const [title, ...rest] = line.split(": ");
    b.push(p([{ text: `${title}: `, bold: true }, { text: rest.join(": ") }]));
  }

  b.push(h2("Com quem compartilhamos"));
  b.push(kvTable([
    ["Suboperadores", plain(ANNEX_IV.suboperadores)],
    ["Local", plain(ANNEX_IV.local)],
    ["Outros", plain(SHARING)],
    ["Segurança", plain(SECURITY)],
  ]));

  b.push(h2("Até quando guardamos"));
  for (const line of d.guarda) b.push(p(plain(line)));

  b.push(h2("Seus direitos"));
  b.push(kvTable([
    ["Ver o resumo", plain("Responda MEUS DADOS.")],
    ["Corrigir", plain("Responda CORRIGIR e o dado certo (ex.: CORRIGIR e-mail nome@empresa.com.br).")],
    ["Eliminar", plain("Responda APAGAR MEUS DADOS. Com o contrato em vigor, os dados seguem necessários para cumpri-lo.")],
    ["Cópia dos documentos", plain("Responda CÓPIA DOS DOCUMENTOS para receber de volta os arquivos que você mandou por este número.")],
    ["Falar com uma pessoa", plain(`Responda ESPECIALISTA ou escreva para ${co.email}.`)],
    ["Reclamar", plain("Você também pode peticionar à Autoridade Nacional de Proteção de Dados (ANPD), em gov.br/anpd (art. 18, § 1º).")],
  ]));

  b.push(h2("Cópia eletrônica"));
  b.push(p(plain(
    `Junto com esta declaração vai o arquivo ${d.copia}, com a cópia dos seus dados em formato aberto (JSON), que outros ` +
      "programas conseguem ler (art. 19, § 3º).",
  )));
  b.push(p(plain(
    "Os dados de outras pessoas, como os de outros números da empresa e os da equipe, ficam de fora da cópia.",
  ), S.note));
  return b;
}

export async function renderDeclarationPdf(d: DeclarationView, co: Company): Promise<Uint8Array> {
  const flow = newFlow(`${co.razao_social} · Declaração de dados pessoais · pedido nº ${d.numero}`);
  flow.add(declarationBlocks(d, co));
  const id = hexToBytes((await sha256Hex(`${d.empresa.cnpj}|${d.titular.whatsapp}|${d.numero}|${d.emitida_em}`)).slice(0, 32));
  return writePdf(flow.finish(), {
    title: `Declaração de dados pessoais — ${d.empresa.razao_social}`,
    author: co.razao_social,
    subject: "Declaração completa dos dados pessoais (LGPD, art. 19, II)",
    lang: "pt-BR",
    created: d.emitida_em,
    id,
  });
}
