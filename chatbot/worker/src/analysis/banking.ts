/** Tarifas bancárias e juros de cheque especial. */
import type { Refs } from "../references";
import { brl, clip, pyRound } from "../util";
import { finding, relevant, type Finding } from "./findings";
import type { Profile } from "./profile";

export function analyze(profile: Profile, refs: Refs): Finding[] {
  const out: Finding[] = [];
  for (const [bank, data] of Object.entries(profile.bank ?? {})) {
    const months = Math.max(1, Math.trunc(Number(data.months) || 1));
    const slug = clip(bank.toLowerCase().replaceAll(" ", "_"), 30);
    const fees = (data.tarifas || 0) / months;
    const target = refs.call("bancos.tarifa_alvo");
    if (fees - target >= 5) {
      const top = Object.entries(data.itens ?? {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);
      out.push(
        finding({
          front: "bancos",
          kind: "tarifas",
          key: `bancos:tarifas:${slug}`,
          title: `Cortar tarifas bancárias (${bank})`,
          description: "Contas PJ digitais isentam pacote, TED/PIX e manutenção; também dá para renegociar o pacote atual.",
          monthly: pyRound(fees - target, 2),
          confidence: "alta",
          immediate: true,
          calculation: [`Tarifas: ${brl(fees)}/mês`, ...top.map(([desc, v]) => `${clip(desc, 40)}: ${brl(v / months)}/mês`)],
          actions: ["Pedir a redução/isenção do pacote ao gerente", "Ou mover a movimentação para uma conta PJ isenta"],
          baseline: { tarifas_mensais: pyRound(fees, 2), banco: bank },
        }),
      );
    }
    const interest = (data.juros || 0) / months;
    if (interest >= 10) {
      out.push(
        finding({
          front: "bancos",
          kind: "juros",
          key: `bancos:juros:${slug}`,
          title: `Trocar o cheque especial por crédito mais barato (${bank})`,
          description: "Cheque especial e juros de conta estão entre os créditos mais caros do mercado.",
          monthly: pyRound(interest * 0.6, 2),
          confidence: "baixa",
          immediate: true,
          requires_human: true,
          calculation: [`Juros/encargos: ${brl(interest)}/mês`, "Linhas como capital de giro custam bem menos (~60% de economia)"],
          actions: ["Cotar capital de giro/antecipação mais barata para quitar o cheque especial"],
        }),
      );
    }
  }
  return out.filter(relevant);
}
