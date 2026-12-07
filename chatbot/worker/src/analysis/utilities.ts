/** Contas de consumo: energia elétrica, água e telefonia/internet. */
import type { Refs } from "../references";
import { brl, fmtFixed, mean, median, pct, pyRound, sortBy, sum, truthy } from "../util";
import { finding, relevant, type Finding } from "./findings";
import type { J, Profile } from "./profile";

function recent(bills: J[], n = 12): J[] {
  return sortBy(bills, (b) => b.competencia || "").slice(-n);
}

function lastTruthy(bills: J[], field: string): J[string] | null {
  for (let i = bills.length - 1; i >= 0; i--) if (truthy(bills[i]![field])) return bills[i]![field];
  return null;
}

function lateFees(bills: J[], front: string, label: string): Finding | null {
  const fees = bills.map((b) => b.multa_juros_rs || 0);
  if (!bills.length || sum(fees) < 1) return null;
  const monthly = sum(fees) / bills.length;
  const few = bills.length < 3; // média de poucas contas: estimativa, não certeza
  return finding({
    front,
    kind: "multas_conta",
    key: `${front}:multas`,
    title: `Multas e juros por atraso na conta de ${label}`,
    description: "Dinheiro que sai só por causa do atraso no pagamento.",
    monthly: pyRound(monthly, 2),
    confidence: few ? "media" : "alta",
    immediate: true,
    calculation: [`${brl(sum(fees))} em ${bills.length} conta(s) → ${brl(monthly)}/mês` + (few ? " (média de poucas contas; fica mais precisa a cada mês enviado)" : "")],
    actions: ["Débito automático ou lembrete de vencimento"],
  });
}

const f0 = (x: number): string => fmtFixed(x, 0);

export function analyzeEnergy(profile: Profile, refs: Refs): Finding[] {
  const bills = recent(profile.energy || []);
  if (!bills.length) return [];
  const out: (Finding | null)[] = [];
  const n = bills.length;
  const group = lastTruthy(bills, "grupo");
  const totals = bills.map((b) => b.total || 0);
  const avgTotal = totals.length ? mean(totals) : 0;
  const tariff: number = lastTruthy(bills, "tarifa_demanda") || refs.call("energia.tarifa_demanda");

  const reactive = bills.map((b) => b.reativo_rs || 0);
  if (sum(reactive) >= 1) {
    const monthly = sum(reactive) / n;
    out.push(
      finding({
        front: "energia",
        kind: "reativo",
        key: "energia:reativo",
        title: "Eliminar a cobrança de energia reativa excedente",
        description: "A conta cobra multa por baixo fator de potência. Um banco de capacitores bem dimensionado zera essa cobrança.",
        monthly: pyRound(monthly, 2),
        confidence: "alta",
        immediate: true,
        requires_human: true,
        calculation: [`Energia reativa cobrada: ${brl(sum(reactive))} em ${n} conta(s) = ${brl(monthly)}/mês`],
        actions: ["Visita técnica para dimensionar ou reparar o banco de capacitores"],
        baseline: { reativo_mensal: pyRound(monthly, 2) },
      }),
    );
  }

  const contracted: number | null = lastTruthy(bills, "demanda_contratada_kw");
  const measured: number[] = bills.filter((b) => truthy(b.demanda_medida_kw)).map((b) => b.demanda_medida_kw);
  const overrun = bills.map((b) => b.ultrapassagem_rs || 0);
  const folga = 1 + refs.call("energia.folga_demanda") / 100;
  if (truthy(contracted) && measured.length) {
    const peak = Math.max(...measured);
    if (sum(overrun) >= 1 && peak > contracted!) {
      const novo = peak * folga;
      const extraCost = (novo - contracted!) * tariff;
      const saving = sum(overrun) / n - extraCost;
      if (saving > 0) {
        out.push(
          finding({
            front: "energia",
            kind: "ultrapassagem",
            key: "energia:ultrapassagem",
            title: "Ajustar a demanda contratada (ultrapassagem)",
            description: "A demanda medida passou da contratada e a distribuidora cobrou ultrapassagem (tarifa dobrada).",
            monthly: pyRound(saving, 2),
            confidence: "media",
            immediate: true,
            requires_human: true,
            calculation: [
              `Ultrapassagem média: ${brl(sum(overrun) / n)}/mês`,
              `Nova demanda sugerida: ${f0(novo)} kW (maior medida ${f0(peak)} kW + folga)`,
              `Custo da demanda extra: ${brl(extraCost)}/mês → economia ${brl(saving)}/mês`,
            ],
            actions: [`Pedir à distribuidora o aumento da demanda contratada para ${f0(novo)} kW`],
          }),
        );
      }
    } else if (measured.length >= 6 && peak < contracted! * 0.8) {
      const novo = peak * folga;
      const saving = (contracted! - novo) * tariff;
      out.push(
        finding({
          front: "energia",
          kind: "demanda_excesso",
          key: "energia:demanda_excesso",
          title: "Reduzir a demanda contratada (paga e não usada)",
          description: `Você paga ${f0(contracted!)} kW de demanda, mas nunca usou mais que ${f0(peak)} kW.`,
          monthly: pyRound(saving, 2),
          confidence: "media",
          immediate: true,
          requires_human: true,
          calculation: [`Demanda contratada ${f0(contracted!)} kW x maior medida ${f0(peak)} kW`, `Nova demanda: ${f0(novo)} kW × ${brl(tariff)}/kW = economia ${brl(saving)}/mês`],
          actions: [`Pedir a redução da demanda contratada para ${f0(novo)} kW (prazo de aviso da distribuidora)`],
        }),
      );
    }
  }

  if (group === "A" && avgTotal > 0) {
    const demandPart = (contracted || 0) * tariff;
    const energyPart = Math.max(0, avgTotal - demandPart);
    const disc = refs.call("energia.desconto_acl");
    out.push(
      finding({
        front: "energia",
        kind: "mercado_livre",
        key: "energia:mercado_livre",
        title: "Migrar para o mercado livre de energia",
        description: "Consumidores do grupo A (média/alta tensão) podem comprar energia no mercado livre, com desconto.",
        monthly: pyRound(energyPart * disc / 100, 2),
        confidence: "baixa",
        immediate: true,
        requires_human: true,
        calculation: [`Parcela de energia: ~${brl(energyPart)}/mês`, `Desconto de referência: ${pct(disc, 0)}`],
        actions: ["Cotar comercializadoras varejistas", "Analisar multa/prazo de saída do contrato atual"],
      }),
    );
  } else if ((group === "B" || group === null) && avgTotal >= 300) {
    const disc = refs.call("energia.desconto_gd");
    out.push(
      finding({
        front: "energia",
        kind: "geracao_distribuida",
        key: "energia:gd",
        title: "Energia por assinatura (geração distribuída compartilhada)",
        description: "Créditos de usinas solares abatem a sua conta da distribuidora com desconto, sem obra e sem investimento.",
        monthly: pyRound(avgTotal * disc / 100, 2),
        confidence: "media",
        immediate: true,
        requires_human: true,
        calculation: [`Conta média: ${brl(avgTotal)}/mês`, `Desconto de referência: ${pct(disc, 0)}`],
        actions: [
          "Cotar empresas de geração compartilhada da sua distribuidora",
          "Abertura do mercado livre para baixa tensão prevista a partir de 25/11/2027 (Lei 15.269/2025)",
        ],
      }),
    );
  }
  out.push(lateFees(bills, "energia", "energia"));
  return out.filter((f): f is Finding => f !== null && relevant(f));
}

export function analyzeWater(profile: Profile, refs: Refs): Finding[] {
  const bills = recent(profile.water || []);
  const out: (Finding | null)[] = [];
  const usage = bills.map((b): [number, number, string | null] => [b.consumo_m3 || 0, b.total || 0, b.competencia ?? null]).filter((u) => u[0] > 0);
  if (usage.length >= 3) {
    const med = median(usage.map((u) => u[0]));
    const limit = med * (1 + refs.call("agua.pico_consumo") / 100);
    const peaks = usage.filter((u) => u[0] > limit);
    const priced = usage.filter((u) => truthy(u[1])).map((u) => u[1] / u[0]); // contas sem valor não dizem quanto custa o m³
    if (med > 0 && peaks.length && priced.length) {
      const costM3 = mean(priced);
      const excess = sum(peaks.map((u) => (u[0] - med) * costM3));
      out.push(
        finding({
          front: "agua",
          kind: "vazamento",
          key: "agua:pico",
          title: "Possível vazamento de água",
          description: "O consumo saltou bem acima do normal. Vazamento oculto pode dar direito a revisão da conta.",
          one_off: pyRound(excess, 2),
          confidence: "media",
          immediate: true,
          requires_human: true,
          calculation: [`Consumo normal (mediana): ${f0(med)} m³`, ...peaks.slice(0, 3).map(([m, , c]) => `${c}: ${f0(m)} m³`), `Excesso pago: ${brl(excess)}`],
          actions: ["Teste de vazamento (hidrômetro com tudo fechado)", "Pedir revisão da conta por vazamento oculto"],
        }),
      );
    }
  }
  out.push(lateFees(bills, "agua", "água"));
  return out.filter((f): f is Finding => f !== null && relevant(f));
}

export function analyzeTelecom(profile: Profile, refs: Refs): Finding[] {
  const bills = recent(profile.telecom || [], 6);
  const out: (Finding | null)[] = [];
  const withLines = bills.filter((b) => truthy(b.linhas) && truthy(b.total));
  if (withLines.length) {
    const last = withLines[withLines.length - 1]!;
    const perLine = last.total / last.linhas;
    const ref = refs.call("telecom.custo_linha");
    if (perLine > ref * 1.15) {
      const saving = (perLine - ref) * last.linhas;
      out.push(
        finding({
          front: "telecom",
          kind: "telefonia",
          key: "telecom:linhas",
          title: "Renegociar ou portar as linhas de telefonia",
          description: `Você paga ${brl(perLine)} por linha; planos empresariais equivalentes saem por cerca de ${brl(ref)}.`,
          monthly: pyRound(saving, 2),
          confidence: "media",
          immediate: true,
          requires_human: true,
          calculation: [`${last.linhas} linhas × (${brl(perLine)} − ${brl(ref)}) = ${brl(saving)}/mês`],
          actions: ["Cotar operadoras (portabilidade mantém os números)", "Cancelar linhas sem uso"],
        }),
      );
    }
  }
  out.push(lateFees(bills, "telecom", "telefone/internet"));
  return out.filter((f): f is Finding => f !== null && relevant(f));
}

export function analyze(profile: Profile, refs: Refs): Finding[] {
  return [...analyzeEnergy(profile, refs), ...analyzeWater(profile, refs), ...analyzeTelecom(profile, refs)];
}
