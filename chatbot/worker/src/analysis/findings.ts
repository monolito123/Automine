/** Resultado padronizado de cada análise (vira uma `Opportunity` no banco). */
import type { Json } from "../models";

export const FRONTS: Record<string, string> = {
  tributario: "Tributário",
  pagamentos: "Maquininhas e meios de pagamento",
  fornecedores: "Fornecedores",
  estoque: "Estoque",
  energia: "Energia elétrica",
  agua: "Água e esgoto",
  telecom: "Telefonia e internet",
  bancos: "Tarifas bancárias",
};

export interface Finding {
  front: string;
  kind: string;
  key: string; // chave de deduplicação por cliente
  title: string;
  description: string;
  monthly: number; // economia recorrente estimada por mês (R$)
  one_off: number; // recuperação pontual estimada (R$)
  confidence: string; // alta | media | baixa
  immediate: boolean; // pode ser apresentada ao cliente na hora
  requires_human: boolean; // depende de negociação/validação da equipe
  calculation: string[]; // memória de cálculo
  actions: string[]; // o que fazer
  baseline: Record<string, Json>; // linha de base para medir o realizado
  evidence: Record<string, Json>;
}

export type FindingInit = Pick<Finding, "front" | "kind" | "key" | "title" | "description"> & Partial<Finding>;

export function finding(init: FindingInit): Finding {
  return {
    monthly: 0,
    one_off: 0,
    confidence: "media",
    immediate: true,
    requires_human: false,
    calculation: [],
    actions: [],
    baseline: {},
    evidence: {},
    ...init,
  };
}

export function relevant(f: Finding): boolean {
  return f.monthly >= 1 || f.one_off >= 1;
}

export function monthsLabel(n: number): string {
  return `${n} ${n === 1 ? "mês" : "meses"}`;
}
