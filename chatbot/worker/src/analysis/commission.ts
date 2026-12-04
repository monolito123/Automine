/** Comissão da Automine sobre a economia líquida gerada. */
import { fmtFixed, pyRound } from "../util";

export const PLANS: Record<string, { nome: string; taxa: number; suporte: string }> = {
  bronze: { nome: "Bronze", taxa: 15.0, suporte: "Suporte básico: diagnóstico e recomendações" },
  prata: { nome: "Prata", taxa: 25.0, suporte: "Suporte completo na implementação e acompanhamento" },
  ouro: { nome: "Ouro", taxa: 30.0, suporte: "Atendimento premium, prioritário e contínuo" },
};

// Tabela progressiva do contrato (faixas marginais sobre a economia acumulada por oportunidade)
export const PROGRESSIVE: [number, number][] = [
  [100_000.0, 20.0],
  [500_000.0, 15.0],
  [Number.POSITIVE_INFINITY, 10.0],
];

export function progressiveCommission(accumulated: number): number {
  let total = 0;
  let floor = 0;
  for (const [ceiling, rate] of PROGRESSIVE) {
    if (accumulated <= floor) break;
    total += ((Math.min(accumulated, ceiling) - floor) * rate) / 100;
    floor = ceiling;
  }
  return pyRound(total, 2);
}

function planInfo(plan: string | null | undefined) {
  return PLANS[(plan || "").toLowerCase()] ?? PLANS.prata!;
}

export function planRate(plan: string | null | undefined): number {
  return planInfo(plan).taxa;
}

/**
 * Comissão sobre `amount` de economia nova, considerando o acumulado anterior da oportunidade.
 * Modo "plano": percentual fixo do plano. Modo "progressiva": diferença da tabela marginal entre
 * o acumulado depois e antes (cláusula de saldo acumulado — evita reiniciar faixas).
 */
export function commissionOn(amount: number, mode: string, plan: string | null | undefined, accumulatedBefore = 0): number {
  const a = Math.max(0, amount);
  if (mode === "progressiva") {
    return pyRound(progressiveCommission(accumulatedBefore + a) - progressiveCommission(accumulatedBefore), 2);
  }
  return pyRound((a * planRate(plan)) / 100, 2);
}

export function rateLabel(mode: string, plan: string | null | undefined): string {
  if (mode === "progressiva") return "tabela progressiva (20% até R$ 100 mil, 15% até R$ 500 mil, 10% acima)";
  const info = planInfo(plan);
  return `plano ${info.nome} (${fmtFixed(info.taxa, 0)}%)`;
}

export function netGain(saving: number, mode: string, plan: string | null | undefined): number {
  return pyRound(saving - commissionOn(saving, mode, plan), 2);
}
