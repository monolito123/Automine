/**
 * Simples Nacional: tabelas da LC 123/2006 com a redação da LC 155/2016 (vigentes desde 2018).
 *
 * Alíquota efetiva = (RBT12 × alíquota nominal − parcela a deduzir) ÷ RBT12.
 */
export const LIMITE_SIMPLES = 4_800_000.0;
export const SUBLIMITE_ICMS_ISS = 3_600_000.0;
export const FATOR_R_MINIMO = 0.28;

type Faixa = [limite: number, nominal: number, deduzir: number];

// anexo: [(limite superior da faixa, alíquota nominal %, parcela a deduzir R$)]
export const TABELAS: Record<string, Faixa[]> = {
  I: [[180_000, 4.0, 0], [360_000, 7.3, 5_940], [720_000, 9.5, 13_860], [1_800_000, 10.7, 22_500], [3_600_000, 14.3, 87_300], [4_800_000, 19.0, 378_000]],
  II: [[180_000, 4.5, 0], [360_000, 7.8, 5_940], [720_000, 10.0, 13_860], [1_800_000, 11.2, 22_500], [3_600_000, 14.7, 85_500], [4_800_000, 30.0, 720_000]],
  III: [[180_000, 6.0, 0], [360_000, 11.2, 9_360], [720_000, 13.5, 17_640], [1_800_000, 16.0, 35_640], [3_600_000, 21.0, 125_640], [4_800_000, 33.0, 648_000]],
  IV: [[180_000, 4.5, 0], [360_000, 9.0, 8_100], [720_000, 10.2, 12_420], [1_800_000, 14.0, 39_780], [3_600_000, 22.0, 183_780], [4_800_000, 33.0, 828_000]],
  V: [[180_000, 15.5, 0], [360_000, 18.0, 4_500], [720_000, 19.5, 9_900], [1_800_000, 20.5, 17_100], [3_600_000, 23.0, 62_100], [4_800_000, 30.5, 540_000]],
};

// Repartição dos tributos (% do valor do DAS) — usada para segregar receitas monofásicas e com ICMS-ST
const I_1 = { IRPJ: 5.5, CSLL: 3.5, COFINS: 12.74, PIS: 2.76, CPP: 41.5, ICMS: 34.0 };
const I_3 = { IRPJ: 5.5, CSLL: 3.5, COFINS: 12.74, PIS: 2.76, CPP: 42.0, ICMS: 33.5 };
const I_6 = { IRPJ: 13.5, CSLL: 10.0, COFINS: 28.27, PIS: 6.13, CPP: 42.1, ICMS: 0.0 };
const II_1 = { IRPJ: 5.5, CSLL: 3.5, COFINS: 11.51, PIS: 2.49, CPP: 37.5, IPI: 7.5, ICMS: 32.0 };
const II_6 = { IRPJ: 8.5, CSLL: 7.5, COFINS: 20.96, PIS: 4.54, CPP: 23.5, IPI: 35.0, ICMS: 0.0 };
export const REPARTICAO: Record<string, Record<string, number>[]> = {
  I: [I_1, I_1, I_3, I_3, I_3, I_6],
  II: [II_1, II_1, II_1, II_1, II_1, II_6],
};

/** Índice da faixa (0 a 5). Acima do limite usa a última faixa. */
export function faixa(rbt12: number): number {
  const tabela = TABELAS.I!;
  for (let i = 0; i < tabela.length; i++) if (rbt12 <= tabela[i]![0]) return i;
  return 5;
}

/** Alíquota efetiva em %, para a receita acumulada de 12 meses (RBT12). */
export function aliquotaEfetiva(anexo: string, rbt12: number): number {
  const tabela = TABELAS[anexo.toUpperCase()]!;
  if (rbt12 <= 0) return tabela[0]![1];
  const [, nominal, deduzir] = tabela[faixa(rbt12)]!;
  return Math.max(0, (((rbt12 * nominal) / 100 - deduzir) / rbt12) * 100);
}

export function valorDas(anexo: string, rbt12: number, receitaMes: number): number {
  return (receitaMes * aliquotaEfetiva(anexo, rbt12)) / 100;
}

/** Soma da participação (%) dos tributos informados no DAS da faixa. */
export function parcela(anexo: string, rbt12: number, tributos: readonly string[]): number {
  const tabela = REPARTICAO[anexo.toUpperCase()];
  if (!tabela) return 0;
  const rep = tabela[faixa(rbt12)]!;
  let total = 0;
  for (const t of tributos) total += rep[t] ?? 0;
  return total;
}

/** Aproximação do anexo pela divisão do CNAE (confirmar com o contador). */
export function anexoPorCnae(cnae: string | null | undefined): string {
  if (!cnae) return "III";
  const two = String(cnae).slice(0, 2);
  const divisao = /^\d+$/.test(two) ? Number.parseInt(two, 10) : 0;
  if (divisao >= 45 && divisao <= 47) return "I";
  if (divisao >= 10 && divisao <= 33) return "II";
  if ([41, 42, 43, 81].includes(divisao)) return "IV"; // construção, vigilância e limpeza: anexo IV
  return "III";
}

export function atividadePorCnae(cnae: string | null | undefined): string {
  const anexo = anexoPorCnae(cnae);
  return ({ I: "comercio", II: "industria" } as Record<string, string>)[anexo] ?? "servicos";
}
