/**
 * PDF do contrato (e dos demais documentos da marca) gerado no próprio Worker, sem navegador nem serviço externo:
 * mesmo conteúdo e mesmo visual do modelo anterior (fontes Manrope/Unbounded, cores e quadros da Automine).
 */
import { PLANS } from "../analysis/commission";
import { LOGO } from "../pdf/assets.generated";
import { MM, num, rgb, writePdf, colorOp, type RGB } from "../pdf/doc";
import { Flow, inline, plain, roundedRect, textAt, textHeight, type Block, type Cell, type Run, type TextStyle } from "../pdf/layout";
import { hexToBytes } from "../util";
import { ANNEX_TITLES, POWERS, SECTIONS, TITLE } from "./clauses";
import { fillTemplate, type Terms } from "./terms";

export const C = {
  violet: rgb("#5b49e6"),
  violetDark: rgb("#4b3bc4"),
  gold: rgb("#f2a23a"),
  ink: rgb("#160f33"),
  muted: rgb("#5d5780"),
  line: rgb("#dedbff"),
  tint: rgb("#f4f2fd"),
  footer: rgb("#6b6590"),
  resumo: rgb("#3b3460"),
  selected: rgb("#fff4d6"),
  white: rgb("#ffffff"),
};

const BODY = 8.6;
export const S = {
  body: { font: "regular", size: BODY, color: C.ink } as TextStyle,
  lead: { font: "regular", size: 8.4, color: C.muted } as TextStyle,
  note: { font: "regular", size: 7.4, color: C.muted } as TextStyle,
  kicker: { font: "bold", size: 7.4, color: C.violet, tracking: 0.14, uppercase: true } as TextStyle,
  h1: { font: "display", size: 15, color: C.ink, leading: 1.25, tracking: -0.01 } as TextStyle,
  h2: { font: "display", size: 9.5, color: C.ink } as TextStyle,
  h3: { font: "display", size: 8.4, color: C.violetDark } as TextStyle,
  th: { font: "bold", size: BODY, color: C.ink } as TextStyle,
  thead: { font: "bold", size: BODY, color: C.white } as TextStyle,
  resumo: { font: "regular", size: 8, color: C.resumo, boldColor: C.violetDark } as TextStyle,
  footer: { font: "regular", size: 7, color: C.footer } as TextStyle,
};

export const BADGE = { bg: C.violet, color: C.white, size: 7, padX: 1.6 * MM, padY: 0.3 * MM, radius: 1.2 * MM };
const BODY_MARGIN = 6; // margem padrão do <body> (8px) que o modelo anterior herdava
const PAGE_MARGIN = { top: 18 * MM + BODY_MARGIN, right: 16 * MM + BODY_MARGIN, bottom: 20 * MM, left: 16 * MM + BODY_MARGIN };
const CELL_PAD: [number, number] = [1.6 * MM, 2.2 * MM];

// ------------------------------------------------------------------------------- blocos reutilizáveis

export const p = (runs: Run[], style: TextStyle = S.body, extra: Partial<Block> = {}): Block =>
  ({ kind: "para", runs, style, align: "justify", mb: 1.6 * MM, ...extra }) as Block;

export const h1 = (text: string): Block => ({ kind: "para", runs: plain(text), style: S.h1, mt: 6 * MM, mb: 2 * MM, keepWithNext: true });
export const h2 = (text: string): Block => ({
  kind: "para", runs: plain(text), style: S.h2, mt: 6 * MM, mb: 2 * MM, keepWithNext: true,
  rule: { width: 1.4, color: C.violet, gap: 1.2 * MM },
});
export const h3 = (text: string): Block => ({ kind: "para", runs: plain(text), style: S.h3, mt: 4 * MM, mb: 1.5 * MM, keepWithNext: true });

export function cell(runs: Run[], opts: Partial<Cell> & { style?: TextStyle } = {}): Cell {
  const { style, ...rest } = opts;
  return { paras: [{ runs, style: style ?? S.body }], ...rest };
}

/** Tabela "rótulo | valor" (th com 30%). */
export function kvTable(rows: [string, Run[]][]): Block {
  return {
    kind: "table",
    colWidths: [0.3, 0.7],
    rows: rows.map(([k, v]) => ({ cells: [cell(plain(k), { style: S.th, bg: C.tint }), cell(v)] })),
    border: { width: 0.5, color: C.line },
    pad: CELL_PAD,
    mt: 2 * MM,
    mb: 4 * MM,
  };
}

/** Tabela com cabeçalho violeta. */
export function gridTable(head: (string | { text: string; align?: "right" })[], rows: { cells: Cell[]; bg?: RGB }[]): Block {
  return {
    kind: "table",
    headerRows: 1,
    rows: [
      { cells: head.map((h) => (typeof h === "string" ? cell(plain(h), { style: S.thead, bg: C.violet }) : cell(plain(h.text), { style: S.thead, bg: C.violet, align: h.align, nowrap: true }))) },
      ...rows,
    ],
    border: { width: 0.5, color: C.line },
    pad: CELL_PAD,
    mt: 2 * MM,
    mb: 4 * MM,
  };
}

export function resumoBox(html: string): Block {
  return {
    kind: "box",
    bg: C.tint,
    leftBar: { width: 2.4, color: C.gold },
    pad: [1.8 * MM, 3 * MM, 1.8 * MM, 3 * MM],
    mb: 2.5 * MM,
    children: [{ kind: "para", runs: [{ text: "Em resumo:", bold: true }, { text: " " }, ...inline(html)], style: S.resumo, align: "justify" }],
  };
}

/** Cabeçalho com o logo à esquerda e os dados do documento à direita. */
export function header(metaHtml: string): Block {
  const logoH = 9 * MM;
  const [, , vw, vh] = LOGO.viewBox as [number, number, number, number];
  const logoW = (logoH * vw) / vh;
  const metaStyle: TextStyle = { font: "regular", size: 7.4, color: C.muted };
  const pad = 3 * MM;
  const metaRuns = inline(metaHtml);
  const contentH = (width: number): number => Math.max(logoH, textHeight(metaRuns, metaStyle, width - logoW - 6 * MM));
  return {
    kind: "custom",
    height: (width) => contentH(width) + pad + 0.6,
    draw: (out, x, top, width, pageH) => {
      const h = contentH(width);
      const [vx, vy] = LOGO.viewBox as [number, number, number, number];
      const s = logoH / vh;
      const ly = top + (h - logoH) / 2;
      out.push(`q ${num(s)} 0 0 ${num(-s)} ${num(x - vx * s)} ${num(pageH - ly + vy * s)} cm /Logo Do Q`);
      const metaW = width - logoW - 6 * MM;
      const mh = textHeight(metaRuns, metaStyle, metaW);
      textAt(out, metaRuns, metaStyle, x + width - metaW, top + (h - mh) / 2, metaW, "right", pageH);
      const yy = pageH - (top + h + pad + 0.3);
      out.push(`q ${colorOp(C.line, true)} 0.6 w ${num(x)} ${num(yy)} m ${num(x + width)} ${num(yy)} l S Q`);
    },
  };
}

function signatures(t: Terms): Block {
  const gap = 8 * MM;
  const pad = 4 * MM;
  const role: TextStyle = { font: "bold", size: 7.2, color: C.violet, tracking: 0.12, uppercase: true };
  const name: TextStyle = { font: "bold", size: BODY, color: C.ink };
  const boxes: [string, string, string][] = [
    ["Contratante — assinatura gov.br", t.contratante.representante_nome, `CPF ${t.contratante.representante_cpf} · por ${t.contratante.razao_social}`],
    [
      "Intermediadora",
      t.automine.representante_nome || t.automine.razao_social,
      `${t.automine.razao_social} · proposta ${t.codigo}${t.automine_assinado ? " · assinada digitalmente (e-CNPJ)" : ""}`,
    ],
  ];
  const inner = (width: number): number => (width - gap) / 2 - 2 * pad;
  const contentH = (w: number, b: [string, string, string]): number =>
    textHeight(plain(b[0]), role, w) + 12 * MM + 1.5 * MM + textHeight(plain(b[1] || " "), name, w) + textHeight(plain(b[2]), S.note, w);
  const boxH = (width: number): number => Math.max(34 * MM, ...boxes.map((b) => contentH(inner(width), b) + 2 * pad));
  return {
    kind: "custom",
    mt: 8 * MM,
    height: boxH,
    draw: (out, x, top, width, pageH) => {
      const h = boxH(width);
      const w = (width - gap) / 2;
      boxes.forEach((b, i) => {
        const bx = x + i * (w + gap);
        out.push(`q ${colorOp(C.violet, true)} 0.8 w [3 2] 0 d ${roundedRect(bx + 0.4, pageH - top - h + 0.4, w - 0.8, h - 0.8, 2 * MM)} S Q`);
        const iw = w - 2 * pad;
        let y = top + pad;
        y += textAt(out, plain(b[0]), role, bx + pad, y, iw, "left", pageH);
        y += 12 * MM;
        const yy = pageH - y;
        out.push(`q ${colorOp(C.ink, true)} 0.6 w ${num(bx + pad)} ${num(yy)} m ${num(bx + pad + iw)} ${num(yy)} l S Q`);
        y += 1.5 * MM;
        y += textAt(out, plain(b[1] || " "), name, bx + pad, y, iw, "left", pageH);
        textAt(out, plain(b[2]), S.note, bx + pad, y, iw, "left", pageH);
      });
    },
  };
}

export function footerFor(left: string) {
  return (page: number, total: number, out: string[], size: [number, number]): void => {
    const style = S.footer;
    const top = size[1] - 10 * MM - (style.size * 1.45) / 2;
    const width = size[0] - 32 * MM;
    textAt(out, plain(left), style, 16 * MM, top, width * 0.75, "left", size[1]);
    textAt(out, plain(`Página ${page} de ${total}`), style, 16 * MM, top, width, "right", size[1]);
  };
}

export function newFlow(footerLeft: string): Flow {
  return new Flow({ margin: PAGE_MARGIN, footer: footerFor(footerLeft) });
}

// ------------------------------------------------------------------------------- contrato

export function contractBlocks(t: Terms): Block[] {
  const T = t as unknown as Record<string, unknown>;
  const c = t.contratante;
  const a = t.automine;
  const b: Block[] = [];
  b.push(header(`Contrato <b>${esc(t.codigo)}</b> · versão ${esc(t.versao)}<br>Emitido em ${esc(t.data)}<br>Impressão digital: ${t.hash.slice(0, 16)}`));
  b.push(p(plain("Instrumento particular · Assinatura eletrônica gov.br"), S.kicker, { mt: 5 * MM, align: "left" }));
  b.push(h1(TITLE));
  b.push(p(plain(
    "Proposta enviada pelo canal oficial da Automine. A assinatura eletrônica do representante da CONTRATANTE no gov.br forma o contrato. " +
      "Os quadros “Em resumo” explicam cada parte em linguagem simples e não substituem o texto das cláusulas.",
  ), S.lead, { mb: 4 * MM }));

  b.push(h2("Quadro-Resumo"));
  const contratante: Run[] = [
    { text: c.razao_social, bold: true },
    { text: `, CNPJ ${c.cnpj}${c.endereco ? `, sede em ${c.endereco}` : ""}, representada por ${c.representante_nome}, CPF ${c.representante_cpf}. E-mail: ${c.email} · WhatsApp: ${c.whatsapp}` },
  ];
  const intermediadora: Run[] = [
    { text: a.razao_social, bold: true },
    {
      text: `${a.cnpj ? `, CNPJ ${a.cnpj}` : ""}${a.endereco ? `, sede em ${a.endereco}` : ""}${a.representante_nome ? `, representada por ${a.representante_nome} (${a.representante_cargo})` : ""}. ` +
        `E-mail: ${a.email} · WhatsApp: ${t.automine_whatsapp}`,
    },
  ];
  b.push(kvTable([
    ["CONTRATANTE", contratante],
    ["INTERMEDIADORA", intermediadora],
    ["Objeto", plain("Análise, negociação e gestão de custos com remuneração exclusivamente por êxito (cláusula 2)")],
    ["Frentes", plain(t.frentes.join("; "))],
    ["Remuneração", plain(`${t.comissao_texto} sobre a economia líquida realizada (cláusula 7 e Anexo I). Sem taxa fixa.`)],
    ["Período de captura", plain(`${t.captura_meses} meses por economia recorrente; recuperações pontuais quando realizadas`)],
    ["Documentos mensais", plain(`Até o ${t.dia_util_documentos}º dia útil do mês seguinte, pelo WhatsApp (cláusula 5 e Anexo II)`)],
    ["Omissão de documentos", plain(`Notificação + ${t.carencia_dias_uteis} dias úteis; depois, suspensão do acesso até regularizar (cláusula 5.3)`)],
    ["Aprovação tácita", plain(`${t.prazo_aprovacao} dias úteis sem recusa, para economias de até ${t.alcada} por mês (cláusula 6.2)`)],
    ["Faturamento", plain(`Demonstrativo mensal; contestação em ${t.prazo_contestacao} dias úteis; vencimento em ${t.vencimento_dias} dias; PIX (cláusula 8)`)],
    ["Prazo", plain(`${t.prazo_meses} meses, com renovação automática (cláusula 3.5)`)],
    ["Saída na mobilização", plain(`Multa proporcional de até ${t.multa_referencia} nos primeiros 90 dias (cláusula 11.1 e Anexo I)`)],
    ["Assinatura e foro", plain(`Eletrônica avançada gov.br ou qualificada ICP-Brasil · Foro de ${t.foro}`)],
  ]));

  SECTIONS.forEach((s, i) => {
    const n = i + 1;
    b.push(h2(`${n}. ${s.titulo}`));
    b.push(resumoBox(fillTemplate(s.resumo, T)));
    s.clausulas.forEach((cl, k) => {
      b.push(p([{ text: `${n}.${k + 1}`, bold: true, color: C.violetDark, gapAfter: 1.2 * MM }, ...inline(fillTemplate(cl, T))]));
    });
  });

  b.push(h2("Assinaturas"));
  b.push(p(plain(`${t.cidade_assinatura}, ${t.data_extenso}. As partes assinam eletronicamente este contrato e seus Anexos I a V.`)));
  b.push(signatures(t));
  b.push(p(plain(
    "Como assinar: acesse assinador.iti.br com sua conta gov.br (nível prata ou ouro), envie este PDF, assine e devolva o arquivo assinado " +
      `pelo mesmo WhatsApp. Não altere o arquivo antes de assinar: a impressão digital ${t.hash.slice(0, 16)} identifica esta versão.`,
  ), S.note, { mt: 1.6 * MM }));

  // Anexo I
  b.push({ kind: "break" }, h2(ANNEX_TITLES.I), h3("A. Plano e percentual de comissão"));
  b.push(gridTable(
    ["Plano", "Comissão sobre a economia", "Suporte"],
    Object.entries(PLANS).map(([key, pl]) => {
      const sel = t.plano === key && t.comissao_modo === "plano";
      const name: Run[] = sel ? [{ text: pl.nome, bold: true }, { text: " " }, { text: "contratado", badge: BADGE }] : plain(pl.nome);
      const style = sel ? S.th : S.body;
      return { cells: [cell(name, { style }), cell(plain(`${Math.trunc(pl.taxa)}%`), { style }), cell(plain(pl.suporte), { style })], bg: sel ? C.selected : undefined };
    }),
  ));
  if (t.comissao_modo === "progressiva") {
    b.push(p([{ text: "Tabela progressiva contratada", bold: true }, { text: " (faixas marginais sobre a economia líquida acumulada por Oportunidade):" }]));
    b.push(gridTable(["Economia líquida acumulada por Oportunidade", "Comissão marginal"], [
      { cells: [cell(plain("Até R$ 100.000,00")), cell(plain("20% dessa parcela"))] },
      { cells: [cell(plain("De R$ 100.000,01 a R$ 500.000,00")), cell(plain("15% do excedente nessa faixa"))] },
      { cells: [cell(plain("Acima de R$ 500.000,00")), cell(plain("10% do excedente"))] },
    ]));
    b.push(p(plain("Exemplo: economia comprovada de R$ 160.000,00 com R$ 10.000,00 de custos elegíveis resulta em E = R$ 150.000,00 e comissão acumulada de R$ 27.500,00 (R$ 20.000,00 + R$ 7.500,00).")));
  } else {
    b.push(p(plain(`Exemplo: se as economias realizadas no mês somarem ${t.exemplo_economia}, a comissão será ${t.exemplo_comissao} e a CONTRATANTE fica com ${t.exemplo_liquido}. Sem economia realizada, não há comissão.`)));
  }
  b.push(h3("B. Multa compensatória por saída na mobilização"));
  b.push(p(plain(`Multa = ${t.multa_referencia} × (dias restantes dos primeiros 90 ÷ 90), contados da assinatura. Exemplo: saída imotivada no 30º dia = ${t.multa_referencia} × 60/90 = ${t.multa_exemplo}. Após 90 dias a multa é zero. Aplica-se também à resolução por fraude comprovada (cláusula 11.2).`)));
  b.push(h3("C. Alçada e prazos"));
  b.push(p(plain(`Aprovação tácita para economias validadas de até ${t.alcada} por mês após ${t.prazo_aprovacao} dias úteis sem recusa. Contestação do demonstrativo em ${t.prazo_contestacao} dias úteis. Vencimento da fatura em ${t.vencimento_dias} dias da emissão.`)));

  // Anexo II
  b.push({ kind: "break" }, h2(ANNEX_TITLES.II), h3("Diagnóstico inicial — enviar em até 10 dias úteis"));
  b.push(gridTable(["Documento", "Período", "Onde obter"], t.diagnostico.map((d) => ({ cells: [cell(plain(d.label)), cell(plain(d.periodo)), cell(plain(d.how_to))] }))));
  b.push(h3(`Envio mensal — até o ${t.dia_util_documentos}º dia útil do mês seguinte`));
  b.push(gridTable(["Obrigação", "Quando se aplica"], t.mensais.map((d) => ({ cells: [cell(plain(d.label)), cell(plain(d.quando))] }))));
  b.push(p(plain("Fotos legíveis, PDFs, planilhas (CSV/Excel), arquivos OFX e XML de notas fiscais são aceitos pelo WhatsApp. O assistente confirma cada documento recebido e lembra das pendências."), S.note));

  // Anexo III
  b.push({ kind: "break" }, h2(ANNEX_TITLES.III));
  b.push(p([{ text: "OUTORGANTE:", bold: true }, { text: ` ${c.razao_social}, CNPJ ${c.cnpj}, por seu representante ${c.representante_nome}, CPF ${c.representante_cpf}.` }]));
  b.push(p([{ text: "OUTORGADA:", bold: true }, { text: ` ${a.razao_social}${a.cnpj ? `, CNPJ ${a.cnpj}` : ""}, por seus sócios, empregados e prepostos identificados ao destinatário.` }]));
  b.push(p([{ text: "Destinatários:", bold: true }, { text: " adquirentes e subadquirentes de cartões e PIX, instituições financeiras, concessionárias de energia, água e telecomunicações, fornecedores, transportadoras, seguradoras e órgãos públicos de que a OUTORGANTE seja cliente ou contribuinte, nos limites das regras de cada destinatário." }]));
  b.push(p([{ text: "Poderes:", bold: true }, { text: ` ${POWERS}` }]));
  b.push(p(plain("Assinada eletronicamente com este contrato. Destinatários que exigirem instrumento próprio ou procuração eletrônica (ex.: e-CAC) terão o documento específico providenciado pela OUTORGANTE."), S.note));

  // Anexo IV
  b.push({ kind: "break" }, h2(ANNEX_TITLES.IV));
  b.push(kvTable([
    ["Dados tratados", plain("Dados cadastrais e de contato dos representantes; documentos fiscais, contábeis, financeiros e contratos da empresa; dados de empregados contidos em resumos de folha, quando enviados; histórico das conversas pelo canal oficial (mensagens, aprovações, contestações e avisos), com o CPF digitado na conversa guardado mascarado.")],
    ["Finalidades", plain("Identificar, negociar e medir economias; emitir demonstrativos e faturas; cumprir obrigações legais; exercer direitos.")],
    ["Bases legais (LGPD)", plain("Execução do contrato (art. 7º, V), legítimo interesse (art. 7º, IX) e cumprimento de obrigação legal (art. 7º, II).")],
    ["Suboperadores", plain(ANNEX_IV.suboperadores)],
    ["Local", plain(ANNEX_IV.local)],
    ["Segurança", plain("Arquivos cifrados em repouso (AES), acesso restrito por cliente, registro de acessos e cópias de segurança.")],
    ["Guarda", plain("Durante o contrato. Após o término: cópias operacionais, até 30 dias; documentos de economias apresentadas e não aprovadas, 12 meses (cláusula 6.3); documentos que comprovam comissões (linha de base e medição) e o texto do histórico das conversas, 5 anos contados do término ou da última fatura, o que for posterior, e enquanto houver fatura em aberto, contestação ou processo, ficando depois só o registro de cada mensagem (número, sentido, tipo e data); contrato e faturas, pelo prazo legal. As cópias de segurança cifradas saem no rodízio seguinte, em até 30 dias.")],
    ["Contato de privacidade", plain(a.email)],
  ]));

  // Anexo V
  b.push({ kind: "break" }, h2(ANNEX_TITLES.V));
  b.push(p(plain("Enviado todo mês pelo canal oficial, com a fatura e o PIX.")));
  b.push(gridTable(
    ["Oportunidade", "Linha de base", "Economia da competência", "Método", { text: "Comissão", align: "right" }],
    [
      { cells: [cell(plain("OP-000000 — exemplo: taxas da maquininha")), cell(plain("MDR crédito 3,40%")), cell(plain("R$ 1.500,00")), cell(plain("medido (extrato)")), cell(plain(`R$ ${t.exemplo_linha}`), { align: "right", nowrap: true })] },
      { cells: [cell(plain("Total da competência"), { style: S.th, colspan: 4 }), cell(plain(`R$ ${t.exemplo_linha}`), { style: S.th, align: "right", nowrap: true })], bg: C.tint },
    ],
  ));
  b.push(p(plain(`Itens não contestados em ${t.prazo_contestacao} dias úteis do recebimento consideram-se aceitos (cláusula 8.2). Contestação: responder ao demonstrativo pelo canal oficial indicando o item e os documentos.`)));
  return b;
}

/** Texto do Anexo IV sobre suboperadores (nuvem da Cloudflare e IA do Workers AI; desde a versão 2.2 do contrato). */
export const ANNEX_IV = {
  suboperadores:
    "Provedor de nuvem (Cloudflare: processamento e armazenamento cifrado); aplicativo de mensagens WhatsApp (Meta), com " +
    "criptografia de ponta a ponta; provedor de IA para leitura de documentos (Workers AI da Cloudflare e, quando " +
    "habilitado, outro provedor indicado no aviso de privacidade), sem uso dos dados para treinamento; serviço de e-mail.",
  local: "Brasil e, para os suboperadores acima, Estados Unidos e outros países, com as salvaguardas do art. 33 da LGPD.",
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function contractMarker(t: Pick<Terms, "codigo" | "hash">): string {
  return `AUTOMINE-CONTRATO:${t.codigo}:${t.hash}`;
}

export async function renderContractPdf(t: Terms, createdAt: number): Promise<Uint8Array> {
  const flow = newFlow(`${t.automine.razao_social} · Contrato ${t.codigo} · v${t.versao} · ${t.hash.slice(0, 16)}`);
  flow.add(contractBlocks(t));
  return writePdf(flow.finish(), {
    title: `Contrato ${t.codigo} — Automine`,
    author: t.automine.razao_social,
    subject: TITLE,
    keywords: contractMarker(t),
    lang: "pt-BR",
    created: createdAt,
    id: hexToBytes(t.hash.slice(0, 32)),
  });
}
