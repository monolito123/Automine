/**
 * Oportunidades tributárias calculadas a partir dos documentos enviados.
 *
 * Tudo aqui é estimativa conservadora para mostrar ao cliente na hora; retificações, pedidos de
 * restituição e troca de regime são feitos pelo contador responsável (cláusula 2.1 do contrato).
 */
import type { Refs } from "../references";
import { competenceOf, type DateStr } from "../timeutil";
import { brl, maxBy, maxKey, mean, or, pct, pyRound, sortedKeys, sum, truthy } from "../util";
import * as simples from "./simples";
import { finding, relevant, type Finding } from "./findings";
import type { J, Profile } from "./profile";

// PIS/COFINS monofásico (incidência concentrada no fabricante/importador): prefixos de NCM.
// Lista dos grupos principais — confirmar item a item (há exceções por código) com o contador.
export const MONOFASICO: Record<string, string> = {
  "27101259": "gasolina", "27101921": "óleo diesel", "271119": "GLP", "220710": "álcool combustível",
  "220720": "álcool combustível", "382600": "biodiesel",
  "3001": "farmacêuticos", "300210": "farmacêuticos", "300220": "vacinas", "3003": "medicamentos",
  "3004": "medicamentos", "300510": "curativos", "300630": "reagentes", "300660": "anticoncepcionais",
  "3303": "perfumes", "3304": "cosméticos", "3305": "produtos capilares", "3307": "higiene pessoal",
  "340111": "sabonetes", "340120": "sabonetes", "960321": "escovas de dente",
  "4011": "pneus", "4013": "câmaras de ar", "4009": "tubos de borracha", "40103": "correias",
  "401693": "juntas de borracha", "6813": "pastilhas e lonas de freio", "700711": "vidros de segurança",
  "700721": "vidros laminados", "700910": "retrovisores", "7320": "molas", "830120": "fechaduras",
  "84073": "motores", "840820": "motores diesel", "8409": "partes de motor", "841330": "bombas de combustível",
  "842123": "filtros de óleo", "842131": "filtros de ar", "8482": "rolamentos", "8483": "transmissões",
  "850710": "baterias", "8511": "ignição", "85122": "faróis", "85123": "sinalização", "85124": "limpadores",
  "852721": "rádios automotivos", "854430": "chicotes elétricos", "8707": "carrocerias", "8708": "autopeças",
  "9029": "velocímetros e tacômetros", "910400": "relógios de painel",
  "21069010": "preparações para bebidas", "2201": "águas", "2202": "refrigerantes e isotônicos", "2203": "cervejas",
};
export const ST_CODES = new Set(["500", "60"]); // CSOSN 500 / CST 60: ICMS já recolhido por substituição tributária
export const FIM_PIS_COFINS = "2026-12"; // a partir de 2027 PIS/COFINS dão lugar à CBS (EC 132/2023, LC 214/2025)

export function itemValue(item: J): number {
  if (truthy(item.valor)) return Number(item.valor);
  return Number(item.quantidade || 0) * Number(item.valor_unitario || 0);
}

export function monofasicoGroup(ncm: string | null | undefined): string | null {
  const digits = (ncm || "").replace(/\D/g, "");
  for (let size = 8; size > 3; size--) {
    const group = MONOFASICO[digits.slice(0, size)];
    if (group) return group;
  }
  return null;
}

export function addMonthsComp(comp: string, n: number): string {
  const total = Number(comp.slice(0, 4)) * 12 + Number(comp.slice(5, 7)) - 1 + n;
  return `${String(Math.floor(total / 12)).padStart(4, "0")}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** Quantidade de competências de a até b, inclusive. */
function monthsBetween(a: string, b: string): number {
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7)) + 1;
}

function recoveryWindow(today: DateStr, opened: DateStr | null, refs: Refs, end: string | null = null): number {
  let start = addMonthsComp(competenceOf(today), -Math.trunc(refs.call("tributario.meses_recuperacao")));
  if (opened) {
    const o = competenceOf(opened);
    if (o > start) start = o;
  }
  const last = end || addMonthsComp(competenceOf(today), -1);
  return Math.max(0, monthsBetween(start, last));
}

function mainAnnex(row: J): string {
  const anexos: Record<string, number> = row.anexos || {};
  if (truthy(anexos)) return maxBy(Object.entries(anexos), ([, v]) => v || 0)[0];
  return row.anexo || "I";
}

/** Receita que deveria ter sido segregada no PGDAS-D (monofásica ou com ICMS-ST). */
function segregation(profile: Profile, refs: Refs, kind: "monofasico" | "icms_st"): Finding | null {
  const pgdas = profile.tax.pgdas;
  if (!truthy(pgdas)) return null;
  let isTarget: (item: J) => boolean;
  let tributos: string[];
  let declaredKey: string;
  let label: string;
  if (kind === "monofasico") {
    isTarget = (item) => monofasicoGroup(item.ncm) !== null;
    tributos = ["PIS", "COFINS"];
    declaredKey = "monofasica";
    label = "produtos com PIS/COFINS monofásico";
  } else {
    isTarget = (item) => ST_CODES.has(String(or(or(item.csosn, item.cst), ""))) || truthy(item.icms_st);
    tributos = ["ICMS"];
    declaredKey = "st";
    label = "mercadorias com ICMS já pago por substituição tributária";
  }

  const sales = profile.sales_items || [];
  const purchases = profile.purchase_items || [];
  const salesByComp = new Map<string, number>();
  for (const item of sales) {
    if (isTarget(item)) salesByComp.set(item.competencia, (salesByComp.get(item.competencia) ?? 0) + itemValue(item));
  }
  const totalPurchases = sum(purchases.map(itemValue));
  const share = totalPurchases ? sum(purchases.filter(isTarget).map(itemValue)) / totalPurchases : 0;
  const salesComps = new Set(sales.map((i) => i.competencia));

  const monthlySavings: number[] = [];
  const lines: string[] = [];
  let proxyUsed = false;
  for (const comp of sortedKeys(pgdas)) {
    const row = pgdas[comp]!;
    const anexo = mainAnnex(row);
    if (anexo !== "I" && anexo !== "II") continue;
    const commerceRevenue = or(or((row.anexos || {})[anexo], row.rpa), 0) as number;
    let targetRevenue: number;
    if (salesComps.has(comp)) targetRevenue = salesByComp.get(comp) ?? 0;
    else if (share > 0) {
      targetRevenue = commerceRevenue * share;
      proxyUsed = true;
    } else continue;
    const gap = Math.max(0, targetRevenue - (row[declaredKey] || 0));
    if (gap <= 0) {
      monthlySavings.push(0);
      continue;
    }
    const rbt12 = row.rbt12 || commerceRevenue * 12;
    const aliq = simples.aliquotaEfetiva(anexo, rbt12);
    const part = simples.parcela(anexo, rbt12, tributos);
    monthlySavings.push(((gap * aliq) / 100) * part / 100);
    if (lines.length < 3) {
      lines.push(
        `${comp.slice(5)}/${comp.slice(0, 4)}: ${brl(gap)} não segregados × ${pct(aliq)} × ${pct(part)} = ` +
          `${brl(((gap * aliq) / 100) * part / 100)}`,
      );
    }
  }
  if (!monthlySavings.length || Math.max(...monthlySavings) <= 0) return null;
  const avg = mean(monthlySavings);
  const today = profile.today;
  const opened = profile.opened;
  const title = kind === "monofasico" ? "Segregar receita monofásica no Simples (PIS/COFINS)" : "Segregar receita com ICMS-ST no Simples";
  const calc = [`Base: ${label}` + (proxyUsed ? " (estimada pela proporção nas compras)" : " (notas de venda)"), ...lines];
  let months: number;
  let oneOff: number;
  let monthly: number;
  let actions: string[];
  if (kind === "monofasico") {
    const todayComp = competenceOf(today);
    months = recoveryWindow(today, opened, refs, FIM_PIS_COFINS < todayComp ? FIM_PIS_COFINS : todayComp);
    oneOff = avg * months;
    monthly = 0;
    calc.push(
      `Média: ${brl(avg)}/mês pagos a maior`,
      `Meses recuperáveis (5 anos, CTN art. 168) até 12/2026: ${months}`,
      `Recuperação estimada: ${brl(oneOff)} + correção pela SELIC`,
      "A partir de 2027 PIS/COFINS são substituídos pela CBS: o ganho mensal termina em 12/2026.",
    );
    actions = [
      "Contador retifica os PGDAS-D marcando a receita como monofásica",
      "Pedido de restituição no portal do Simples Nacional (ou compensação com DAS futuros)",
    ];
  } else {
    months = recoveryWindow(today, opened, refs);
    oneOff = avg * months;
    monthly = avg;
    calc.push(`Economia mensal: ${brl(avg)}`, `Recuperação dos últimos ${months} meses: ${brl(oneOff)}`);
    actions = [
      "Declarar a receita como 'com substituição tributária' no PGDAS-D a partir de agora",
      "Retificar os meses anteriores e pedir a restituição do ICMS à Secretaria da Fazenda",
    ];
  }
  return finding({
    front: "tributario",
    kind,
    key: `tributario:${kind}`,
    title,
    description: `Parte do seu faturamento vem de ${label}, mas o DAS foi calculado como se não fosse.`,
    monthly: pyRound(monthly, 2),
    one_off: pyRound(oneOff, 2),
    confidence: proxyUsed ? "baixa" : "media",
    immediate: true,
    requires_human: true,
    calculation: calc,
    actions,
    baseline: { media_mensal: pyRound(avg, 2) },
  });
}

function payroll12m(profile: Profile): number | null {
  const payroll = profile.tax.payroll || {};
  const comps = sortedKeys(payroll);
  if (comps.length >= 3) {
    const recent = comps.slice(-12);
    return mean(recent.map((c) => payroll[c]!.total || 0)) * 12;
  }
  return null;
}

export function fatorR(profile: Profile, refs: Refs): Finding | null {
  const pgdas = profile.tax.pgdas;
  if (!truthy(pgdas)) return null;
  const comp = maxKey(pgdas);
  const row = pgdas[comp]!;
  const anexos = row.anexos || {};
  if (!("V" in anexos) && row.anexo !== "V") return null;
  const rbt12: number = row.rbt12 || 0;
  const fs12: number | null = or(row.fs12, payroll12m(profile));
  if (!rbt12 || fs12 === null || fs12 === undefined) return null;
  const ratio = fs12 / rbt12;
  if (ratio >= simples.FATOR_R_MINIMO) return null;
  const recent = sortedKeys(pgdas).slice(-3);
  const revenue = mean(recent.map((c) => or(or((pgdas[c]!.anexos || {}).V, pgdas[c]!.rpa), 0) as number));
  const dasV = revenue * simples.aliquotaEfetiva("V", rbt12) / 100;
  const dasIii = revenue * simples.aliquotaEfetiva("III", rbt12) / 100;
  const extra = (simples.FATOR_R_MINIMO * rbt12 - fs12) / 12 * 1.01;
  const cost = extra * refs.call("tributario.fator_r_custo") / 100;
  const saving = dasV - dasIii - cost;
  if (saving <= 0) return null;
  return finding({
    front: "tributario",
    kind: "fator_r",
    key: "tributario:fator_r",
    title: "Fator R: sair do Anexo V para o Anexo III do Simples",
    description:
      "Com a folha (incluindo pró-labore) em pelo menos 28% do faturamento, o serviço passa a ser " +
      "tributado pelo Anexo III, bem mais barato.",
    monthly: pyRound(saving, 2),
    confidence: "alta",
    immediate: true,
    requires_human: false,
    calculation: [
      `Fator R atual: ${pct(ratio * 100)} (folha 12 meses ${brl(fs12)} ÷ receita 12 meses ${brl(rbt12)})`,
      `DAS no Anexo V: ${pct(simples.aliquotaEfetiva("V", rbt12))} de ${brl(revenue)} = ${brl(dasV)}/mês`,
      `DAS no Anexo III: ${pct(simples.aliquotaEfetiva("III", rbt12))} = ${brl(dasIii)}/mês`,
      `Pró-labore adicional: ${brl(extra)}/mês, custo de INSS+IRPF (${pct(refs.call("tributario.fator_r_custo"), 1)}) = ${brl(cost)}`,
      `Economia líquida: ${brl(saving)}/mês`,
    ],
    actions: [`Aumentar o pró-labore em cerca de ${brl(extra)}/mês (com o contador)`, "Manter o Fator R acima de 28% todos os meses"],
    baseline: { anexo: "V", fator_r: pyRound(ratio, 4), das_mensal: pyRound(dasV, 2) },
  });
}

/** Simples x Lucro Presumido (regras de 2027, com CBS no lugar de PIS/COFINS). Baixa confiança. */
export function regimeChange(profile: Profile, refs: Refs): Finding | null {
  const pgdas = profile.tax.pgdas;
  if (!["simples", "desconhecido"].includes(profile.regime as string) || !truthy(pgdas)) return null;
  const row = pgdas[maxKey(pgdas)]!;
  const anexo = mainAnnex(row);
  const rbt12: number = row.rbt12 || 0;
  if ((anexo !== "III" && anexo !== "V") || rbt12 < 1_200_000) return null;
  const folha: number = or(or(row.fs12, payroll12m(profile)), 0) as number;
  const simplesTotal = rbt12 * simples.aliquotaEfetiva(anexo, rbt12) / 100;
  const base = 0.32 * rbt12;
  const irpj = 0.15 * base + 0.1 * Math.max(0, base - 240_000);
  const csll = 0.09 * base;
  const cbs = refs.call("tributario.cbs_2027") / 100 * rbt12;
  const iss = refs.call("tributario.iss_presumido") / 100 * rbt12;
  const inss = refs.call("tributario.inss_patronal") / 100 * folha / 1.08; // tira o FGTS que vem dentro da folha do Fator R
  const presumidoTotal = irpj + csll + cbs + iss + inss;
  const diff = simplesTotal - presumidoTotal;
  if (diff <= simplesTotal * 0.05) return null;
  return finding({
    front: "tributario",
    kind: "regime",
    key: "tributario:regime_presumido",
    title: "Avaliar troca do Simples pelo Lucro Presumido em janeiro",
    description: "Pelo seu faturamento e folha, o Lucro Presumido (já com as regras de 2027) pode sair mais barato.",
    monthly: pyRound(diff / 12, 2),
    confidence: "baixa",
    immediate: true,
    requires_human: true,
    calculation: [
      `Simples (Anexo ${anexo}): ${brl(simplesTotal)}/ano`,
      `Presumido 2027: IRPJ ${brl(irpj)} + CSLL ${brl(csll)} + CBS ${brl(cbs)} + ISS ${brl(iss)} + INSS ${brl(inss)} ` +
        `= ${brl(presumidoTotal)}/ano`,
      `Diferença: ${brl(diff)}/ano (CBS sem créditos de compras: cenário conservador)`,
    ],
    actions: [
      "Simulação completa com o contador (créditos de CBS/IBS, ISS do município, distribuição de lucros)",
      "Se confirmada, comunicar a exclusão do Simples até o último dia útil de janeiro (LC 123/2006, art. 30)",
    ],
  });
}

export function duplicatePayments(profile: Profile): Finding | null {
  const groups = new Map<string, { key: [string | null, string | null, string | null, number]; items: J[] }>();
  for (const p of profile.tax.payments || []) {
    if (truthy(p.pago) && truthy(p.valor)) {
      const key: [string | null, string | null, string | null, number] = [p.tipo ?? null, p.competencia ?? null, p.codigo ?? null, pyRound(p.valor, 2)];
      const id = JSON.stringify(key);
      let g = groups.get(id);
      if (!g) groups.set(id, (g = { key, items: [] }));
      g.items.push(p);
    }
  }
  const dup = [...groups.values()].filter((g) => g.items.length > 1);
  if (!dup.length) return null;
  const total = sum(dup.map((g) => g.key[3] * (g.items.length - 1)));
  return finding({
    front: "tributario",
    kind: "pagamento_duplicado",
    key: "tributario:pagamento_duplicado",
    title: "Guias de imposto pagas em duplicidade",
    description: "Encontrei o mesmo tributo pago mais de uma vez para a mesma competência.",
    one_off: pyRound(total, 2),
    confidence: "alta",
    immediate: true,
    requires_human: true,
    calculation: [
      ...dup.slice(0, 5).map((g) => `${(g.key[0] || "").toUpperCase()} ${g.key[1]} código ${g.key[2] || "-"}: ${g.items.length} pagamentos de ${brl(g.key[3])}`),
      `Total a recuperar: ${brl(total)} + SELIC`,
    ],
    actions: ["Pedido de restituição ou compensação (PER/DCOMP ou portal do Simples), feito pelo contador"],
  });
}

export function lateFees(profile: Profile): Finding | null {
  const start = addMonthsComp(competenceOf(profile.today), -12);
  const recent = (profile.tax.payments || []).filter((p) => (p.competencia || "0000-00") >= start);
  const total = sum(recent.map((p) => (p.multa || 0) + (p.juros || 0)));
  if (total < 1) return null;
  const months = new Set(recent.map((p) => p.competencia)).size || 1;
  const monthly = total / Math.max(months, 1);
  const few = months < 3; // média de poucas guias: estimativa, não certeza
  return finding({
    front: "tributario",
    kind: "multas_impostos",
    key: "tributario:multas_atraso",
    title: "Multas e juros por pagar impostos em atraso",
    description: "Parte do que você paga de imposto é multa e juros de atraso — dinheiro que dá para evitar.",
    monthly: pyRound(monthly, 2),
    confidence: few ? "media" : "alta",
    immediate: true,
    calculation: [
      `Multas e juros nos últimos 12 meses: ${brl(total)} em ${months} competência(s)`,
      `Média: ${brl(monthly)}/mês` + (few ? " (média de poucas guias; fica mais precisa a cada mês enviado)" : ""),
    ],
    actions: ["Lembretes automáticos de vencimento por aqui (já ativados)", "Débito automático das guias"],
    baseline: { media_mensal: pyRound(monthly, 2) },
  });
}

export function analyze(profile: Profile, refs: Refs): Finding[] {
  const found: (Finding | null)[] = [];
  if (["simples", "desconhecido", "mei"].includes(profile.regime as string)) {
    found.push(segregation(profile, refs, "monofasico"), segregation(profile, refs, "icms_st"), fatorR(profile, refs), regimeChange(profile, refs));
  }
  found.push(duplicatePayments(profile), lateFees(profile));
  return found.filter((f): f is Finding => f !== null && relevant(f));
}
