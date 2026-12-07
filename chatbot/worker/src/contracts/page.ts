/**
 * Versão interativa do contrato para o site: página estática gerada das mesmas cláusulas do PDF (resumo de cada parte,
 * simulador de comissão, busca e passo a passo da assinatura gov.br) e o PDF de modelo com dados fictícios.
 *
 * Gerada por `npm run contrato:pagina` (scripts/build-contract-page.ts) em `<site>/contrato/`; a publicação continua
 * sendo a do site (tools/ na raiz). Nada aqui roda no Worker.
 */
import { PLANS, PROGRESSIVE } from "../analysis/commission";
import type { Settings } from "../config";
import { DEFAULT_REQUIREMENTS, REQUIREMENTS } from "../documents/kinds";
import type { DateStr } from "../timeutil";
import { fmtFixed, fmtThousands } from "../util";
import { ANNEX_TITLES, POWERS, SECTIONS, TITLE, VERSION } from "./clauses";
import { renderContractPdf } from "./render";
import { buildTerms, escapeHtml as e, fillTemplate, pageTerms } from "./terms";

export const PDF_NAME = "modelo-contrato-automine.pdf";

/** PDF de modelo: o contrato de uma empresa fictícia, igual ao que o robô envia (sem a pré-assinatura). */
export async function exampleContractPdf(settings: Settings, today: DateStr): Promise<Uint8Array> {
  const client = {
    cnpj: "11222333000181", razao_social: "EMPRESA EXEMPLO LTDA", endereco: "Rua Exemplo, 100 — São Paulo/SP", regime: "simples",
    plan: "prata", commission_mode: "plano",
  };
  const contact = { wa_id: "5511900000000", name: "Representante Exemplo", cpf: "52998224725", email: "contato@exemplo.com.br" };
  const terms = await buildTerms(settings, client, contact, "AM-MODELO", today);
  return renderContractPdf(terms, Date.parse(`${today}T12:00:00Z`));
}

const pctText = (rate: number) => `${fmtFixed(rate, 0)}%`;
const thousands = (x: number) => fmtThousands(x, 0).replace(/,/g, ".");

/** "20% até R$ 100.000, 15% até R$ 500.000, 10% acima" */
function progressiveText(sep: string): string {
  return PROGRESSIVE.map(([ceil, rate]) => `${pctText(rate)}${Number.isFinite(ceil) ? ` até R$ ${thousands(ceil)}` : " acima"}`).join(sep);
}

export function renderContractPage(settings: Settings, pdfName: string | null = PDF_NAME): string {
  const co = settings.company;
  const t = pageTerms(settings);
  const waText = "Olá, Automine! Li o contrato no site e quero receber o meu para assinar pelo gov.br.";
  // escapa também !'()* (como o quote do Python): o mesmo endereço da página anterior
  const query = encodeURIComponent(waText).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const waLink = `https://wa.me/${co.whatsapp}?text=${query}`;
  const rates = Object.values(PLANS).map((p) => p.taxa);
  const facts: [string, string][] = [
    [`${fmtFixed(Math.min(...rates), 0)}% a ${fmtFixed(Math.max(...rates), 0)}%`, "de comissão, conforme o plano — só sobre a economia realizada"],
    ["R$ 0", "de taxa fixa, adesão ou mensalidade"],
    [`${settings.capture_months} meses`, "de comissão por economia recorrente; depois, a economia é só sua"],
    [`${settings.monthly_due_business_day}º dia útil`, "prazo para enviar os documentos do mês anterior"],
    [`${settings.lock_grace_business_days} dias úteis`, "para regularizar documentos antes da suspensão do acesso"],
    [`${t.prazo_aprovacao} dias úteis`, `para recusar uma economia; até ${t.alcada}/mês, o silêncio vale como aprovação`],
    [`${t.prazo_contestacao} dias úteis`, "para contestar o demonstrativo mensal"],
    ["30 dias", "de aviso para sair, depois dos 90 dias de mobilização"],
  ];
  const sections = SECTIONS.map((s, i) => ({
    id: s.id, numero: i + 1, titulo: s.titulo, resumo: fillTemplate(s.resumo, t), clausulas: s.clausulas.map((c) => fillTemplate(c, t)),
  }));
  const monthly = Object.entries(REQUIREMENTS).map(([key, [label]]) => ({ label, always: (DEFAULT_REQUIREMENTS as readonly string[]).includes(key) }));
  const pdfButton = pdfName ? `\n          <a class="btn btn--ghost" href="${e(pdfName)}" download>Baixar modelo em PDF</a>` : "";
  const pdfFooter = pdfName ? ` · <a href="${e(pdfName)}" download>modelo em PDF</a>` : "";
  const plural = (n: number) => (n === 1 ? "cláusula" : "cláusulas");

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Contrato Automine — leia, simule e assine pelo gov.br</title>
  <meta name="description" content="Contrato da Automine com resumo em linguagem simples em cada cláusula, simulador de comissão e passo a passo da assinatura gratuita pelo gov.br.">
  <link rel="canonical" href="https://automine.com.br/contrato/">
  <meta name="theme-color" content="#0C0924">
  <meta name="color-scheme" content="dark">
  <meta property="og:type" content="article">
  <meta property="og:locale" content="pt_BR">
  <meta property="og:site_name" content="Automine">
  <meta property="og:url" content="https://automine.com.br/contrato/">
  <meta property="og:title" content="Contrato Automine — sem economia, sem comissão">
  <meta property="og:description" content="Leia cada cláusula com resumo em linguagem simples, simule a comissão e assine de graça pelo gov.br.">
  <meta property="og:image" content="https://automine.com.br/assets/img/og-image.jpg">
  <link rel="icon" href="/assets/img/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/img/apple-touch-icon.png">
  <link rel="preload" href="/assets/fonts/unbounded-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/assets/fonts/manrope-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/assets/css/styles.css">
  <style>
${STYLE}
  </style>
</head>
<body>
  <a class="skip-link" href="#conteudo">Pular para o conteúdo</a>

  <header class="ct-header">
    <div class="container ct-header__inner">
      <a class="brand" href="/" aria-label="Automine — página inicial">
${LOGO}
        <span class="brand__name">automine</span>
      </a>
      <nav class="ct-nav" aria-label="Seções do contrato">
        <a href="#resumo">Resumo</a>
        <a href="#simulador">Simulador</a>
        <a href="#assinar">Como assinar</a>
        <a href="#clausulas">Cláusulas</a>
        <a href="#anexos">Anexos</a>
      </nav>
      <a class="btn btn--sm btn--gold" href="${e(waLink)}" target="_blank" rel="noopener">Quero o meu</a>
    </div>
  </header>

  <main id="conteudo">
    <section class="ct-hero">
      <div class="container">
        <p class="ct-kicker">Contrato v${e(VERSION)} · remuneração só por êxito</p>
        <h1>${e(TITLE)}</h1>
        <p class="ct-lead">Este é o mesmo texto do PDF que o nosso assistente envia no WhatsApp. Cada parte tem um resumo em linguagem simples. Você assina de graça pelo gov.br, direto do celular, e o atendimento começa na hora.</p>
        <ul class="ct-chips">
          <li>Sem economia, sem comissão</li>
          <li>Assinatura gov.br gratuita</li>
          <li>Sem taxa fixa ou mensalidade</li>
          <li>Documentos cifrados, sem treino de IA</li>
        </ul>
        <div class="ct-ctas">
          <a class="btn btn--gold" href="#clausulas">Ler as cláusulas</a>
          <a class="btn btn--ghost" href="#simulador">Simular a comissão</a>${pdfButton}
        </div>
      </div>
    </section>

    <section class="ct-section" id="resumo" aria-labelledby="resumo-title">
      <div class="container">
        <h2 id="resumo-title">O contrato em ${facts.length} números</h2>
        <p class="ct-sub">O essencial antes de ler as cláusulas. Os detalhes de cada ponto estão logo abaixo.</p>
        <div class="ct-facts">
${facts.map(([big, text]) => `          <div class="ct-fact"><b>${e(big)}</b><span>${e(text)}</span></div>`).join("\n")}
        </div>
      </div>
    </section>

    <section class="ct-section" id="simulador" aria-labelledby="sim-title">
      <div class="container">
        <h2 id="sim-title">Simule a sua comissão</h2>
        <p class="ct-sub">Informe quanto a sua empresa passaria a economizar por mês. A comissão incide só sobre a economia líquida realizada e comprovada, durante ${t.captura_meses} meses por economia recorrente.</p>
        <div class="ct-sim">
          <form class="ct-card" id="sim-form" onsubmit="return false">
            <label class="ct-field">
              <span>Economia líquida por mês</span>
              <input class="ct-input" id="sim-valor" inputmode="decimal" autocomplete="off" value="R$ 3.000" aria-describedby="sim-ajuda">
            </label>
            <fieldset class="ct-plans">
              <legend>Modelo de comissão</legend>
${Object.entries(PLANS).map(([key, p]) => `              <label><input type="radio" name="plano" value="${p.taxa}"${key === "prata" ? " checked" : ""}> ${e(p.nome)} · ${pctText(p.taxa)}</label>`).join("\n")}
              <label><input type="radio" name="plano" value="progressiva"> Progressiva</label>
            </fieldset>
            <label class="ct-field">
              <span>Período: <output id="sim-meses-out">12</output> meses</span>
              <input class="ct-range" id="sim-meses" type="range" min="1" max="${t.captura_meses}" value="12">
            </label>
            <p class="ct-note" id="sim-ajuda">Progressiva: ${progressiveText(", ")} de economia acumulada por oportunidade.</p>
          </form>
          <div class="ct-card" aria-live="polite">
            <div class="ct-out">
              <div><small>Comissão no 1º mês</small><output id="o-fee">—</output></div>
              <div class="keep"><small>Fica com você no 1º mês</small><output id="o-keep">—</output></div>
              <div><small>Comissão no período</small><output id="o-fee-total">—</output></div>
              <div class="keep"><small>Fica com você no período</small><output id="o-keep-total">—</output></div>
            </div>
            <div class="ct-bar" aria-hidden="true"><i class="k" id="bar-keep" style="width:75%"></i><i class="f" id="bar-fee" style="width:25%"></i></div>
            <p class="ct-note" id="o-text">—</p>
            <p class="ct-note">Valores ilustrativos. Depois dos ${t.captura_meses} meses de cada economia, ela fica 100% com a sua empresa. Recuperações de tributos pagam comissão só quando o valor é efetivamente restituído ou compensado.</p>
            <noscript><p class="ct-note">Ative o JavaScript para usar o simulador.</p></noscript>
          </div>
        </div>
      </div>
    </section>

    <section class="ct-section" id="assinar" aria-labelledby="assinar-title">
      <div class="container">
        <h2 id="assinar-title">Como assinar pelo gov.br</h2>
        <p class="ct-sub">Grátis, com a mesma validade de uma assinatura com firma reconhecida para contratos entre empresas. Você precisa de uma conta gov.br nível prata ou ouro.</p>
        <ol class="ct-steps">
          <li><b>Receba o PDF</b><p>O assistente da Automine envia o seu contrato no WhatsApp, já com os dados da sua empresa.</p></li>
          <li><b>Assine no gov.br</b><p>Abra assinador.iti.br, entre com a conta gov.br, escolha o arquivo e posicione a assinatura. Não edite o PDF antes.</p></li>
          <li><b>Baixe o assinado</b><p>Toque em “Baixar” para salvar o arquivo já assinado no celular ou no computador.</p></li>
          <li><b>Devolva no WhatsApp</b><p>Envie o PDF assinado na mesma conversa. A assinatura é conferida na hora e o atendimento é liberado.</p></li>
        </ol>
      </div>
    </section>

    <section class="ct-section" id="clausulas" aria-labelledby="clausulas-title">
      <div class="container">
        <h2 id="clausulas-title">Cláusulas</h2>
        <p class="ct-sub">Leia o resumo de cada parte e abra o texto completo quando quiser. No PDF de cada cliente, o código do contrato e o plano escolhido aparecem preenchidos.</p>
        <div class="ct-layout">
          <nav class="ct-toc" aria-label="Índice das cláusulas">
            <b>Índice</b>
            <ol>
${sections.map((s) => `              <li><a href="#${s.id}"><span>${s.numero}</span>${e(s.titulo)}</a></li>`).join("\n")}
              <li><a href="#anexos"><span>A</span>Anexos I a V</a></li>
            </ol>
          </nav>
          <div>
            <div class="ct-tools">
              <label class="sr-only" for="busca">Buscar no contrato</label>
              <input class="ct-input" id="busca" type="search" placeholder="Buscar no contrato (ex.: multa, prazo, dados)" autocomplete="off">
              <button class="btn btn--sm btn--ghost" type="button" id="abrir-tudo" aria-pressed="false">Abrir todas</button>
              <span class="ct-count" id="busca-res" aria-live="polite"></span>
            </div>
${sections
  .map(
    (s) => `            <article class="ct-clause" id="${s.id}" aria-labelledby="${s.id}-t">
              <h3 id="${s.id}-t"><span>${s.numero}.</span> ${e(s.titulo)}</h3>
              <p class="ct-resumo"><b>Em resumo:</b> ${s.resumo}</p>
              <details>
                <summary>Texto completo (${s.clausulas.length} ${plural(s.clausulas.length)})</summary>
                <ol>
${s.clausulas.map((c, j) => `                  <li id="c${s.numero}-${j + 1}"><a class="ct-n" href="#c${s.numero}-${j + 1}">${s.numero}.${j + 1}</a>${c}</li>`).join("\n")}
                </ol>
              </details>
            </article>`,
  )
  .join("\n")}

            <article class="ct-clause" id="anexos" aria-labelledby="anexos-t">
              <h3 id="anexos-t"><span>A.</span> Anexos</h3>
              <p class="ct-resumo"><b>Em resumo:</b> os anexos detalham as condições econômicas, os documentos que você envia, a procuração limitada para pedirmos segundas vias e negociarmos por você, o tratamento de dados e o modelo do demonstrativo mensal.</p>
              <div class="ct-annex">
                <div>
                  <h4>${e(ANNEX_TITLES.I)}</h4>
                  <ul>
${Object.values(PLANS).map((p) => `                    <li>Plano ${e(p.nome)}: ${pctText(p.taxa)} — ${e(p.suporte)}</li>`).join("\n")}
                    <li>Ou tabela progressiva por oportunidade: ${progressiveText("; ")}</li>
                    <li>Saída nos primeiros 90 dias: multa proporcional de até ${e(String(t.multa_referencia))}</li>
                  </ul>
                </div>
                <div>
                  <h4>${e(ANNEX_TITLES.II)}</h4>
                  <ul>
${monthly.map((m) => `                    <li>${e(m.label)}${m.always ? '<span class="ct-tag">todo mês</span>' : ""}</li>`).join("\n")}
                  </ul>
                  <p style="margin-top:8px">Os demais passam a ser mensais depois do primeiro envio. No diagnóstico inicial pedimos também o histórico de 3 a 12 meses.</p>
                </div>
                <div>
                  <h4>${e(ANNEX_TITLES.III)}</h4>
                  <p>${e(POWERS)}</p>
                </div>
                <div>
                  <h4>${e(ANNEX_TITLES.IV)}</h4>
                  <ul>
                    <li>Dados tratados: cadastro do representante, documentos fiscais e de consumo enviados</li>
                    <li>Finalidade: encontrar e medir economias, faturar e cumprir obrigações legais</li>
                    <li>Arquivos cifrados, segregados por cliente e eliminados ao fim da finalidade</li>
                    <li>Sem treino de IA de uso geral com os seus dados</li>
                  </ul>
                </div>
                <div>
                  <h4>${e(ANNEX_TITLES.V)}</h4>
                  <p>Para cada economia: código, linha de base, valor do mês, método (medido ou presumido), período de captura e comissão. Junto vai a fatura com PIX copia e cola.</p>
                </div>
              </div>
            </article>
          </div>
        </div>
      </div>
    </section>

    <section class="ct-section ct-final" aria-labelledby="final-title">
      <div class="container">
        <h2 id="final-title">Pronto para começar?</h2>
        <p>Chame o assistente no WhatsApp: ele confere o CNPJ, preenche o contrato com os dados da sua empresa e envia o PDF para assinatura. As primeiras economias aparecem assim que os documentos chegam.</p>
        <div class="ct-ctas">
          <a class="btn btn--gold btn--lg" href="${e(waLink)}" target="_blank" rel="noopener">Receber meu contrato no WhatsApp</a>
          <a class="btn btn--ghost btn--lg" href="mailto:${e(co.email)}?subject=Contrato%20Automine">Falar por e-mail</a>
        </div>
      </div>
    </section>
  </main>

  <footer class="ct-footer">
    <div class="container">
      <span>Contrato v${e(VERSION)} · O PDF enviado para assinatura prevalece sobre esta página.</span>
      <span><a href="/">automine.com.br</a>${pdfFooter}</span>
    </div>
  </footer>

  <script>
${script()}
  </script>
</body>
</html>
`;
}

const LOGO = `        <svg class="brand__mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
          <polygon points="24,4 2,43 24,43" fill="#A99DFF"/>
          <polygon points="24,4 46,43 24,43" fill="#5B49E6"/>
          <polygon points="24,19 33.5,30.5 24,42 14.5,30.5" fill="#0C0924"/>
          <polygon points="24,22.5 30.5,30.5 24,30.5" fill="#FFC85A"/>
          <polygon points="24,22.5 17.5,30.5 24,30.5" fill="#FFE7A0"/>
          <polygon points="17.5,30.5 24,38.5 24,30.5" fill="#F2A23A"/>
          <polygon points="30.5,30.5 24,38.5 24,30.5" fill="#D9821E"/>
        </svg>`;

const STYLE = `    body { background: var(--bg-1); }
    .ct-header { position: sticky; top: 0; z-index: 30; background: rgba(12, 9, 36, 0.86); backdrop-filter: blur(12px); border-bottom: 1px solid var(--line); }
    .ct-header__inner { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 64px; }
    .ct-nav { display: flex; gap: 22px; font-weight: 600; font-size: 0.92rem; color: var(--text-muted); }
    .ct-nav a:hover, .ct-nav a:focus-visible { color: var(--text); }
    @media (max-width: 860px) { .ct-nav { display: none; } }
    .ct-hero { padding: clamp(40px, 7vw, 88px) 0 clamp(28px, 5vw, 56px);
      background: radial-gradient(60% 70% at 85% 0%, rgba(91, 73, 230, 0.32), transparent 70%), radial-gradient(40% 50% at 0% 100%, rgba(242, 162, 58, 0.12), transparent 70%); }
    .ct-kicker { font-size: 0.78rem; letter-spacing: 0.16em; text-transform: uppercase; color: var(--gold-300); font-weight: 700; margin: 0 0 14px; }
    .ct-hero h1 { font-family: var(--font-display); font-size: clamp(1.6rem, 1.1rem + 2.6vw, 3rem); line-height: 1.12; letter-spacing: -0.02em; max-width: 22ch; margin: 0 0 18px; }
    .ct-lead { color: var(--text-muted); max-width: 62ch; font-size: 1.05rem; margin: 0 0 24px; }
    .ct-chips { display: flex; flex-wrap: wrap; gap: 10px; list-style: none; padding: 0; margin: 0 0 28px; }
    .ct-chips li { border: 1px solid var(--line-strong); border-radius: 999px; padding: 7px 14px; font-size: 0.86rem; font-weight: 600; background: rgba(255, 255, 255, 0.03); }
    .ct-chips li::before { content: "✓"; color: var(--gold-300); margin-right: 8px; font-weight: 800; }
    .ct-ctas { display: flex; flex-wrap: wrap; gap: 12px; }
    .ct-section { padding: clamp(36px, 6vw, 72px) 0; border-top: 1px solid var(--line); }
    .ct-section h2 { font-family: var(--font-display); font-size: clamp(1.3rem, 1rem + 1.4vw, 2rem); letter-spacing: -0.01em; margin: 0 0 8px; }
    .ct-section .ct-sub { color: var(--text-muted); margin: 0 0 28px; max-width: 64ch; }
    .ct-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .ct-fact { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 20px; }
    .ct-fact b { display: block; font-family: var(--font-display); font-size: 1.25rem; color: var(--gold-200); margin-bottom: 6px; }
    .ct-fact span { color: var(--text-muted); font-size: 0.93rem; }
    .ct-sim { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 22px; }
    @media (max-width: 860px) { .ct-sim { grid-template-columns: 1fr; } }
    .ct-card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: clamp(18px, 3vw, 28px); }
    .ct-field { display: block; margin-bottom: 20px; }
    .ct-field > span { display: block; font-weight: 700; margin-bottom: 8px; }
    .ct-input { width: 100%; padding: 14px 16px; border-radius: var(--radius-sm); border: 1px solid var(--line-strong); background: var(--bg-2); color: var(--text); font: inherit; font-size: 1.1rem; }
    .ct-input:focus-visible { outline: 2px solid var(--violet-400); outline-offset: 2px; }
    .ct-plans { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; border: 0; padding: 0; margin: 0 0 20px; }
    .ct-plans legend { font-weight: 700; margin-bottom: 8px; padding: 0; }
    .ct-plans label { display: flex; align-items: center; gap: 8px; border: 1px solid var(--line-strong); border-radius: var(--radius-sm); padding: 10px 12px; cursor: pointer; font-weight: 600; font-size: 0.92rem; }
    .ct-plans input { accent-color: var(--gold-400); }
    .ct-plans label:has(input:checked) { border-color: var(--gold-400); background: rgba(248, 192, 78, 0.08); }
    .ct-range { width: 100%; accent-color: var(--gold-400); }
    .ct-out { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
    .ct-out div { background: var(--bg-2); border-radius: var(--radius-sm); padding: 14px 16px; border: 1px solid var(--line); }
    .ct-out small { display: block; color: var(--text-dim); font-size: 0.8rem; font-weight: 600; margin-bottom: 4px; }
    .ct-out output { font-family: var(--font-display); font-size: clamp(1.05rem, 0.9rem + 0.8vw, 1.4rem); }
    .ct-out .keep output { color: var(--gold-200); }
    .ct-bar { display: flex; height: 14px; border-radius: 999px; overflow: hidden; background: var(--bg-2); margin: 6px 0 10px; }
    .ct-bar i { display: block; height: 100%; }
    .ct-bar .k { background: var(--grad-gold); }
    .ct-bar .f { background: var(--violet-500); }
    .ct-note { color: var(--text-dim); font-size: 0.86rem; margin: 10px 0 0; }
    .ct-steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; counter-reset: step; list-style: none; padding: 0; margin: 0; }
    .ct-steps li { counter-increment: step; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 22px 20px 20px; position: relative; }
    .ct-steps li::before { content: counter(step); display: grid; place-items: center; width: 34px; height: 34px; border-radius: 50%; background: var(--grad-gold); color: var(--ink); font-weight: 800; margin-bottom: 12px; }
    .ct-steps b { display: block; margin-bottom: 6px; }
    .ct-steps p { color: var(--text-muted); font-size: 0.93rem; margin: 0; }
    .ct-layout { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 32px; align-items: start; }
    @media (max-width: 960px) { .ct-layout { grid-template-columns: 1fr; } }
    .ct-toc { position: sticky; top: 84px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: 18px; }
    @media (max-width: 960px) { .ct-toc { position: static; } }
    .ct-toc ol { list-style: none; padding: 0; margin: 12px 0 0; display: grid; gap: 2px; font-size: 0.9rem; }
    .ct-toc a { display: flex; gap: 10px; padding: 6px 8px; border-radius: 8px; color: var(--text-muted); }
    .ct-toc a:hover, .ct-toc a:focus-visible, .ct-toc a[aria-current="true"] { background: rgba(122, 107, 255, 0.14); color: var(--text); }
    .ct-toc a span { color: var(--violet-300); font-weight: 700; min-width: 1.6em; }
    @media (max-width: 960px) { .ct-toc ol { grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); } }
    .ct-tools { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 18px; }
    .ct-tools .ct-input { flex: 1 1 260px; font-size: 1rem; padding: 11px 14px; }
    .ct-count { color: var(--text-dim); font-size: 0.86rem; }
    .ct-clause { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); padding: clamp(18px, 3vw, 26px); margin-bottom: 14px; scroll-margin-top: 84px; }
    .ct-clause[hidden] { display: none; }
    .ct-clause h3 { display: flex; gap: 12px; align-items: baseline; font-family: var(--font-display); font-size: clamp(1rem, 0.9rem + 0.5vw, 1.25rem); margin: 0 0 12px; }
    .ct-clause h3 span { color: var(--gold-300); }
    .ct-resumo { background: rgba(248, 192, 78, 0.07); border-left: 3px solid var(--gold-400); border-radius: 0 12px 12px 0; padding: 12px 16px; margin: 0 0 12px; color: var(--text); }
    .ct-resumo b { color: var(--gold-200); }
    .ct-clause summary { cursor: pointer; font-weight: 700; color: var(--violet-300); padding: 6px 0; }
    .ct-clause summary:focus-visible { outline: 2px solid var(--violet-400); outline-offset: 2px; border-radius: 6px; }
    .ct-clause ol { list-style: none; padding: 0; margin: 10px 0 0; display: grid; gap: 10px; }
    .ct-clause li { color: var(--text-muted); line-height: 1.65; text-align: justify; hyphens: auto; scroll-margin-top: 84px; }
    .ct-clause li b { color: var(--text); }
    .ct-n { font-weight: 800; color: var(--violet-300); margin-right: 6px; }
    .ct-clause li:target { background: rgba(122, 107, 255, 0.14); border-radius: 8px; outline: 6px solid rgba(122, 107, 255, 0.14); }
    mark { background: rgba(248, 192, 78, 0.35); color: inherit; border-radius: 3px; padding: 0 1px; }
    .ct-annex { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
    .ct-annex h4 { margin: 0 0 10px; font-size: 1rem; }
    .ct-annex ul { margin: 0; padding-left: 18px; color: var(--text-muted); font-size: 0.93rem; display: grid; gap: 6px; }
    .ct-annex p { color: var(--text-muted); font-size: 0.93rem; margin: 0; }
    .ct-tag { display: inline-block; font-size: 0.72rem; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink); background: var(--gold-300); border-radius: 6px; padding: 1px 6px; margin-left: 6px; }
    .ct-final { text-align: center; }
    .ct-final p { color: var(--text-muted); margin: 0 auto 22px; max-width: 56ch; }
    .ct-final .ct-ctas { justify-content: center; }
    .ct-footer { border-top: 1px solid var(--line); padding: 28px 0 40px; color: var(--text-dim); font-size: 0.86rem; }
    .ct-footer .container { display: flex; flex-wrap: wrap; gap: 12px 28px; justify-content: space-between; }
    .ct-footer a { color: var(--text-muted); text-decoration: underline; text-underline-offset: 3px; }
    @media print {
      .ct-header, .ct-toc, .ct-tools, #simulador, .ct-ctas, .ct-final { display: none !important; }
      body { background: #fff; color: #111; }
      .ct-clause, .ct-fact, .ct-card { background: #fff; border-color: #ccc; break-inside: avoid; }
      .ct-clause li, .ct-resumo, .ct-fact span { color: #222; }
      .ct-layout { display: block; }
    }
    @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }`;

/** Simulador de comissão (mesma tabela progressiva do robô), busca nas cláusulas e abertura da cláusula do endereço. */
function script(): string {
  const prog = PROGRESSIVE.map(([ceil, rate]) => `[${Number.isFinite(ceil) ? ceil : "Infinity"}, ${rate}]`).join(", ");
  return `  (function () {
    var PROG = [${prog}];
    var brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
    var $ = function (id) { return document.getElementById(id); };

    function parse(text) {
      var s = String(text).replace(/[^\\d,.-]/g, '');
      if (s.indexOf(',') >= 0) s = s.replace(/\\./g, '').replace(',', '.');
      else if ((s.match(/\\./g) || []).length > 1 || /\\.\\d{3}$/.test(s)) s = s.replace(/\\./g, '');
      var n = parseFloat(s);
      return isFinite(n) && n > 0 ? n : 0;
    }
    function progressive(acc) {
      var total = 0, floor = 0;
      for (var i = 0; i < PROG.length && acc > floor; i++) {
        total += (Math.min(acc, PROG[i][0]) - floor) * PROG[i][1] / 100;
        floor = PROG[i][0];
      }
      return total;
    }
    function simulate() {
      var value = parse($('sim-valor').value);
      var months = parseInt($('sim-meses').value, 10);
      $('sim-meses-out').textContent = months;
      var plan = (document.querySelector('input[name="plano"]:checked') || {}).value || '25';
      var first = 0, total = 0;
      for (var m = 1; m <= months; m++) {
        var fee = plan === 'progressiva' ? progressive(value * m) - progressive(value * (m - 1)) : value * parseFloat(plan) / 100;
        if (m === 1) first = fee;
        total += fee;
      }
      var gross = value * months;
      $('o-fee').textContent = brl.format(first);
      $('o-keep').textContent = brl.format(value - first);
      $('o-fee-total').textContent = brl.format(total);
      $('o-keep-total').textContent = brl.format(gross - total);
      var share = gross > 0 ? total / gross : 0;
      $('bar-fee').style.width = (share * 100).toFixed(1) + '%';
      $('bar-keep').style.width = ((1 - share) * 100).toFixed(1) + '%';
      $('o-text').textContent = gross > 0
        ? 'Em ' + months + (months === 1 ? ' mês' : ' meses') + ' a economia soma ' + brl.format(gross) + ': ' +
          brl.format(gross - total) + ' ficam com a sua empresa (' + ((1 - share) * 100).toFixed(1).replace('.', ',') + '%).'
        : 'Informe um valor para simular.';
    }
    ['input', 'change'].forEach(function (ev) { $('sim-form').addEventListener(ev, simulate); });
    $('sim-valor').addEventListener('blur', function (e) { var v = parse(e.target.value); if (v) e.target.value = brl.format(v); });
    simulate();

    // Busca nas cláusulas
    var articles = Array.prototype.slice.call(document.querySelectorAll('.ct-clause'));
    var originals = articles.map(function (a) { return a.innerHTML; });
    var openAll = $('abrir-tudo');
    function norm(s) { return s.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase(); }
    function highlight(node, q) {
      var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, null), texts = [], t;
      while ((t = walker.nextNode())) texts.push(t);
      texts.forEach(function (tn) {
        var raw = tn.nodeValue, n = norm(raw), i = n.indexOf(q);
        if (i < 0 || !tn.parentNode || tn.parentNode.closest('summary')) return;
        var frag = document.createDocumentFragment(), last = 0;
        while (i >= 0) {
          frag.appendChild(document.createTextNode(raw.slice(last, i)));
          var mk = document.createElement('mark'); mk.textContent = raw.slice(i, i + q.length); frag.appendChild(mk);
          last = i + q.length; i = n.indexOf(q, last);
        }
        frag.appendChild(document.createTextNode(raw.slice(last)));
        tn.parentNode.replaceChild(frag, tn);
      });
    }
    var timer;
    $('busca').addEventListener('input', function (e) {
      clearTimeout(timer);
      timer = setTimeout(function () {
        var q = norm(e.target.value.trim()), shown = 0;
        articles.forEach(function (a, idx) {
          a.innerHTML = originals[idx];
          if (q.length < 2) { a.hidden = false; return; }
          var hit = norm(a.textContent).indexOf(q) >= 0;
          a.hidden = !hit;
          if (hit) { shown++; highlight(a, q); var d = a.querySelector('details'); if (d && norm(d.textContent).indexOf(q) >= 0) d.open = true; }
        });
        $('busca-res').textContent = q.length < 2 ? '' : (shown ? shown + (shown === 1 ? ' seção encontrada' : ' seções encontradas') : 'Nada encontrado');
      }, 150);
    });
    openAll.addEventListener('click', function () {
      var open = openAll.getAttribute('aria-pressed') !== 'true';
      document.querySelectorAll('.ct-clause details').forEach(function (d) { d.open = open; });
      openAll.setAttribute('aria-pressed', String(open));
      openAll.textContent = open ? 'Fechar todas' : 'Abrir todas';
    });
    // Abre a cláusula indicada no endereço (#c7-4)
    function openTarget() {
      var el = location.hash && document.getElementById(location.hash.slice(1));
      var d = el && el.closest && el.closest('details');
      if (d) d.open = true;
    }
    window.addEventListener('hashchange', openTarget);
    openTarget();
  })();`;
}
