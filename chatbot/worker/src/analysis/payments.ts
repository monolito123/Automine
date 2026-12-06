/**
 * Maquininhas (POS) e gateways de pagamento: taxa efetiva por modalidade x taxa-alvo.
 *
 * A taxa efetiva vem do extrato real (taxa cobrada ÷ valor bruto), então já inclui tudo o que a
 * adquirente desconta. Para cada maquininha há dois caminhos, e o cliente escolhe um:
 *
 * - **negociar** com a atual (taxa, aluguel, antecipação): estimativa contra as taxas-alvo de referência, validada
 *   depois com a proposta real conseguida pela equipe (`/proposta`);
 * - **trocar sozinho** pela oferta pública mais barata para o volume dele (`offers.ts`): economia imediata.
 *
 * As economias dos dois caminhos levam `evidence.exclusivo` com o mesmo grupo: aprovar uma descarta a outra.
 *
 * Venda online (link de pagamento, loja virtual, checkout) é outro mercado: não vira maquininha, e as taxas-alvo são as
 * de gateway (`taxa_alvo_online`). Por isso o extrato chega separado por canal (`acq.canal`), e a troca só
 * compara ofertas do mesmo canal: maquininha para a parte presencial, gateway online para a venda pela internet. Um resumo
 * em PDF que mistura os dois canais (`acq.misto`) fica sem a troca: não dá para saber quanto é de cada um. Boleto
 * tem tarifa fixa por boleto pago, comparada com `bancos.custo_boleto`.
 */
import { channelName } from "../documents/channels";
import type { Refs } from "../references";
import { fmtDate } from "../timeutil";
import { brl, clip, fmtFixed, minBy, normalize, pct, pyRound, sum, truthy } from "../util";
import * as offerMath from "./offers";
import { finding, relevant, type Finding } from "./findings";
import type { J, Profile } from "./profile";

export const BUCKETS: Record<string, string> = {
  debito: "Débito",
  credito_vista: "Crédito à vista",
  credito_2a6: "Crédito 2 a 6x",
  credito_7a12: "Crédito 7 a 12x",
  voucher: "Voucher",
  pix: "PIX",
};
export const CARD_BUCKETS = ["debito", "credito_vista", "credito_2a6", "credito_7a12"] as const;

export function effectiveRates(modalidades: Record<string, J>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [b, v] of Object.entries(modalidades)) if (truthy(v.bruto)) out[b] = v.taxa / v.bruto * 100;
  return out;
}

/** Economia mensal de trocar as taxas `current` por `proposed` no volume real do cliente. */
export function compareRates(
  modalidades: Record<string, J>,
  months: number,
  current: Record<string, number>,
  proposed: Record<string, number>,
): [number, string[]] {
  let total = 0;
  const lines: string[] = [];
  for (const [bucket, label] of Object.entries(BUCKETS)) {
    const data = modalidades[bucket];
    if (!truthy(data) || !truthy(data!.bruto) || !(bucket in proposed) || !(bucket in current)) continue;
    const volume = data!.bruto / Math.max(months, offerMath.MIN_MONTHS);
    const diff = current[bucket]! - proposed[bucket]!;
    if (diff <= 0) continue;
    const saving = volume * diff / 100;
    total += saving;
    lines.push(`${label}: ${brl(volume)}/mês × (${pct(current[bucket])} − ${pct(proposed[bucket])}) = ${brl(saving)}`);
  }
  return [total, lines];
}

/** Custo de antecipação em % das vendas no crédito (base para medir depois com o volume do mês). */
export function anticipationShare(acq: J): number {
  const mods: Record<string, J> = acq.modalidades || {};
  const credit = sum(["credito_vista", "credito_2a6", "credito_7a12"].map((b) => (mods[b] || {}).bruto || 0));
  return credit > 0 ? (acq.antecipacao || 0) / credit * 100 : 0;
}

/** Nome para os títulos: "Mercado Pago (online)" vira "Mercado Pago" (o título já diz que é a venda online). */
function brandOf(name: string): string {
  return name.endsWith(" (online)") ? name.slice(0, -" (online)".length) : name;
}

function countText(value: number): string {
  return Math.abs(value - pyRound(value)) < 0.05 ? fmtFixed(value, 0) : fmtFixed(value, 1).replace(".", ",");
}

/** Período das vendas nos extratos, para a memória de cálculo (vazio se os extratos não têm datas). */
function period(acq: J): string {
  const p = acq.periodo;
  if (!truthy(p)) return "";
  return ` (vendas de ${fmtDate(p[0])} a ${fmtDate(p[1])})`;
}

function switchFinding(name: string, slug: string, acq: J, ranked: offerMath.Comparison[], days: number, how: string, group: string): Finding {
  const best = ranked[0]!;
  const offer = best.offer;
  const online = offer.channel === "online";
  const brand = brandOf(name);
  const same = normalize(offer.provider) === normalize(brand);
  const rent = (acq.aluguel || 0) > 0;
  const calc = [...best.lines];
  if (offer.upfront) {
    calc.push(`Maquininha: ${brl(offer.upfront)} uma vez, pagos com cerca de ${Math.max(1, Math.ceil(offer.upfront / (best.saving / 30)))} dias de economia`);
  }
  calc.push(`Fonte: ${offer.source || "tabela pública"}, conferida em ${fmtDate(offer.verified_at)}` + (offer.url ? ` — ${offer.url}` : ""));
  calc.push(`Hoje você recebe ${offerMath.settlementLabel(days)}: ${how}`);
  const others = ranked.slice(1).filter((c) => c.saving >= 1).slice(0, 2);
  if (others.length) calc.push("Outras opções: " + others.map((c) => `${c.offer.label}: ${brl(c.saving)}/mês`).join("; "));
  let title: string;
  let actions: string[];
  if (same) {
    title = `Mudar de plano na ${offer.provider}` + (online ? " (vendas online)" : "");
    actions = [
      `Mudar para o plano “${offer.plan}” ` + (online ? "na conta" : "no app") + ` da ${offer.provider}` + (offer.url ? ` (${offer.url})` : ""),
      "Mandar o próximo extrato por aqui para medirmos a economia",
    ];
  } else if (online) {
    title = `Trocar o gateway das vendas online (${brand}) pelo ${offer.provider}`;
    actions = [
      `Criar a conta no ${offer.provider}` + (offer.url ? ` em ${offer.url}` : "") + " (se preferir, a equipe ajuda)",
      "Trocar os links de pagamento e o checkout da loja aos poucos, mantendo os dois até migrar tudo",
      "Mandar o primeiro extrato do novo gateway por aqui para medirmos a economia",
    ];
  } else {
    title = `Trocar a maquininha ${name} pela ${offer.provider}`;
    actions = [
      `Pedir a maquininha da ${offer.provider}` + (offer.url ? ` em ${offer.url}` : "") + " (se preferir, a equipe ajuda)",
      "Usar as duas até a nova chegar e então devolver a antiga" + (rent ? ", cancelando o aluguel" : ""),
      "Mandar o primeiro extrato da maquininha nova por aqui para medirmos a economia",
    ];
  }
  const taxas: Record<string, number> = {};
  for (const [b, v] of Object.entries(effectiveRates(acq.modalidades || {}))) if (b in BUCKETS) taxas[b] = pyRound(v, 4);
  return finding({
    front: "pagamentos",
    kind: "troca_maquininha",
    key: `pagamentos:troca:${slug}`,
    title,
    description:
      (offer.public ? `Pela tabela pública da ${offer.provider} (${offer.plan})` : `Pela proposta que a Automine obteve da ${offer.provider} (${offer.plan})`) +
      `, as suas vendas${online ? " online" : ""} custariam ${brl(best.offer_cost)}/mês em vez de ` +
      `${brl(best.current_cost)}/mês. ` +
      `Recebimento: ${offer.settlement}. ` +
      (offer.public ? "Você mesmo pode contratar, sem esperar negociação." : "A equipe passa o contato para você contratar."),
    monthly: pyRound(best.saving, 2),
    confidence: "media",
    immediate: true,
    requires_human: false,
    calculation: calc,
    actions,
    baseline: {
      taxas,
      adquirente: name,
      custo_mensal: pyRound(best.current_cost, 2),
      antecipacao_pct: pyRound(anticipationShare(acq), 4),
      aluguel_mensal: pyRound(offerMath.monthlyRent(acq), 2),
    },
    evidence: {
      exclusivo: group,
      caminho: "troca",
      oferta: offer.id,
      provedor: channelName(offer.provider, offer.channel), // nome da parte do extrato que mede a troca
      oferta_conferida_em: offer.verified_at,
      prazo_cliente: days,
      alternativas: ranked.slice(1, 4).map((c) => ({ oferta: c.offer.id, economia: pyRound(c.saving, 2) })),
    },
  });
}

/** Tarifa por boleto pago acima da referência. O resumo em PDF não diz quantos boletos: fica de fora. */
function boletoFinding(name: string, slug: string, acq: J, months: number, refs: Refs): Finding | null {
  const slot: J = (acq.modalidades || {}).boleto || {};
  const paid: number = slot.qtd || 0;
  const fees: number = slot.taxa || 0;
  if (paid <= 0 || fees <= 0) return null;
  const unit = fees / paid;
  const target = refs.call("bancos.custo_boleto");
  const count = paid / months;
  const saving = count * (unit - target);
  if (unit - target < 0.3 || saving < 10) return null;
  const brand = brandOf(name);
  const where = brand === "Gateway online" ? "" : ` (${brand})`;
  return finding({
    front: "pagamentos",
    kind: "boleto",
    key: `pagamentos:boleto:${slug}`,
    title: `Pagar menos por boleto${where}`,
    description:
      `Você paga ${brl(unit)} por boleto recebido. Bancos digitais e gateways cobram a partir de ` +
      `${brl(target)}: dá para negociar a tarifa ou emitir por outro lugar, sem mudar nada para quem paga.`,
    monthly: pyRound(saving, 2),
    confidence: "media",
    immediate: true,
    requires_human: true,
    calculation: [
      `Boletos pagos: ${countText(count)}/mês (${brl((slot.bruto ?? 0) / months)}/mês)${period(acq)}`,
      `Tarifa de hoje: ${brl(fees)} ÷ ${paid} boletos = ${brl(unit)} por boleto`,
      `Referência: ${brl(target)} por boleto`,
      `${countText(count)} boletos/mês × (${brl(unit)} − ${brl(target)}) = ${brl(saving)}/mês`,
    ],
    actions: [
      `Equipe Automine negocia a tarifa do boleto${where ? " com o " + brand : ""} e cota bancos e gateways mais baratos`,
      "Oferecer PIX junto com o boleto (QR Code no boleto ou no link): custa menos e o dinheiro cai na hora",
    ],
    baseline: { custo_boleto: pyRound(unit, 4), adquirente: name, boletos_mes: pyRound(count, 2) },
  });
}

export function analyze(profile: Profile, refs: Refs): Finding[] {
  const out: Finding[] = [];
  const payments = profile.payments || ({} as Profile["payments"]);
  const targetsByChannel: Record<string, Record<string, number>> = { presencial: {}, online: {} };
  for (const b of Object.keys(BUCKETS)) {
    targetsByChannel.presencial![b] = refs.get("taxa_alvo", b);
    targetsByChannel.online![b] = refs.get("taxa_alvo_online", b);
  }
  const margin = refs.call("pagamentos.margem_minima");
  const offers = profile.offers || [];
  for (const [name, acq] of Object.entries(payments.acquirers || {})) {
    const online = acq.canal === "online";
    const targets = targetsByChannel[online ? "online" : "presencial"]!;
    const months = offerMath.monthsOf(acq);
    const mods: Record<string, J> = acq.modalidades || {};
    const eff: Record<string, number> = {};
    for (const [b, r] of Object.entries(effectiveRates(mods))) if (b in BUCKETS) eff[b] = r; // boleto: tarifa fixa, à parte
    const contracted: Record<string, number> = (payments.contracted || {})[name] || {};
    const slug = clip(name.toLowerCase().replaceAll(" ", "_"), 30);
    const group = `maquininha:${slug}`;
    const negotiate = { exclusivo: group, caminho: "negociacao" };

    // 0) Trocar sozinho pela oferta pública mais barata para o volume do cliente, no mesmo canal: maquininha com
    //    maquininha, venda online com gateway online. Resumo que mistura os dois canais não entra.
    let switched: offerMath.Comparison | null = null;
    const otherShare = refs.call("pagamentos.outras_bandeiras") / 100;
    const pool = offers.filter((o) => o.channel === (online ? "online" : "presencial") && !offerMath.newClientsOnly(o, name));
    if (pool.length && !truthy(acq.misto)) {
      const [days, how] = offerMath.settlementDays(acq, payments.prazo_recebimento ?? null);
      const ranked = offerMath.rank(acq, pool, otherShare, days);
      if (ranked.length && ranked[0]!.saving >= Math.max(refs.call("pagamentos.troca_minima"), 0.03 * ranked[0]!.current_cost)) {
        switched = ranked[0]!;
        out.push(switchFinding(name, slug, acq, ranked, days, how, group));
      }
    }

    // 1) Cobrança acima do contratado: estorno + correção imediata
    const over: Record<string, number> = {};
    for (const b of Object.keys(eff)) if (b in contracted && eff[b]! - contracted[b]! > 0.05) over[b] = eff[b]! - contracted[b]!;
    if (truthy(over)) {
      const refund = sum(Object.entries(over).map(([b, d]) => mods[b]!.bruto * d / 100));
      const monthly = refund / months;
      const taxas: Record<string, number> = {};
      for (const b of Object.keys(eff)) taxas[b] = pyRound(eff[b]!, 4);
      out.push(
        finding({
          front: "pagamentos",
          kind: "taxa_divergente",
          key: `pagamentos:divergencia:${slug}`,
          title: `${name} cobrando taxa acima da contratada`,
          description: "O extrato mostra desconto maior que o combinado em contrato: dá para pedir estorno.",
          monthly: pyRound(monthly, 2),
          one_off: pyRound(refund, 2),
          confidence: "alta",
          immediate: true,
          requires_human: true,
          calculation: [
            ...Object.keys(over).map((b) => `${BUCKETS[b]}: cobrado ${pct(eff[b])} x contratado ${pct(contracted[b])} sobre ${brl(mods[b]!.bruto)}`),
            `Estorno do período${period(acq)}: ${brl(refund)}`,
          ],
          actions: [`Abrir contestação na ${name} com o extrato e o contrato (fazemos por você)`],
          baseline: { taxas },
        }),
      );
    }

    // 2) Renegociação/troca de adquirente contra as taxas-alvo
    const base: Record<string, number> = {};
    for (const b of Object.keys(eff)) base[b] = Math.min(eff[b]!, b in contracted ? contracted[b]! : eff[b]!);
    const reneg: Record<string, number> = {};
    for (const b of Object.keys(base)) if (b in targets && base[b]! - targets[b]! >= margin) reneg[b] = targets[b]!;
    const [saving, lines] = compareRates(mods, months, base, reneg);
    const negotiated = saving >= 1;
    if (negotiated) {
      const volume = sum(Object.entries(mods).filter(([b]) => b in BUCKETS).map(([, v]) => v.bruto ?? 0)) / months;
      let title: string;
      let description: string;
      let actions: string[];
      if (online) {
        const brand = brandOf(name);
        title = "Reduzir as taxas das vendas online" + (brand === "Gateway online" ? "" : ` (${brand})`);
        description =
          `Você recebe ${brl(volume)}/mês online (link de pagamento, loja virtual) e paga taxas acima ` +
          "do que empresas do seu porte conseguem nos gateways. Negociamos com o seu e cotamos outros.";
        actions = [
          "Equipe Automine negocia a taxa com o gateway atual e cota gateways concorrentes",
          "Você aprova a melhor proposta por aqui; dá para usar os dois gateways durante a mudança",
        ];
      } else {
        title = `Reduzir as taxas da maquininha (${name})`;
        description =
          `Você movimenta ${brl(volume)}/mês e paga taxas acima do que empresas do seu porte ` +
          "conseguem. Negociamos com a sua adquirente e com as concorrentes.";
        actions = [
          "Equipe Automine negocia a taxa atual e cota adquirentes concorrentes",
          "Você aprova a melhor proposta por aqui; a troca não precisa parar suas vendas",
        ];
      }
      const taxas: Record<string, number> = {};
      for (const [b, v] of Object.entries(base)) taxas[b] = pyRound(v, 4);
      out.push(
        finding({
          front: "pagamentos",
          kind: "mdr",
          key: `pagamentos:mdr:${slug}`,
          title,
          description,
          monthly: pyRound(saving, 2),
          confidence: "media",
          immediate: true,
          requires_human: true,
          calculation: lines,
          baseline: { taxas, adquirente: name },
          evidence: { ...negotiate },
          actions,
        }),
      );
    }

    // 3) Aluguel de maquininhas
    const rent = offerMath.monthlyRent(acq);
    const targetRent = refs.call("taxa_alvo.aluguel_pos");
    if (rent - targetRent >= 1) {
      out.push(
        finding({
          front: "pagamentos",
          kind: "aluguel_pos",
          key: `pagamentos:aluguel:${slug}`,
          title: `Eliminar o aluguel das maquininhas (${name})`,
          description: "Há adquirentes que isentam o aluguel ou vendem a máquina por um valor que se paga em poucos meses.",
          monthly: pyRound(rent - targetRent, 2),
          confidence: "alta",
          immediate: true,
          requires_human: true,
          calculation: [`Aluguel atual: ${brl(rent)}/mês`, `Referência: ${brl(targetRent)}/mês`],
          actions: ["Negociar isenção do aluguel ou trocar por máquina própria"],
          baseline: { aluguel_mensal: pyRound(rent, 2), adquirente: name },
          evidence: { ...negotiate },
        }),
      );
    }

    // 4) Antecipação de recebíveis
    const antecip = (acq.antecipacao || 0) / months;
    if (antecip >= 1) {
      const rate = acq.antecipacao_taxa_am;
      const target = refs.call("taxa_alvo.antecipacao_am");
      let savingAnt: number;
      let calc: string[];
      let conf: string;
      if (truthy(rate) && rate! > target) {
        savingAnt = antecip * (rate! - target) / rate!;
        calc = [`Custo de antecipação: ${brl(antecip)}/mês a ${pct(rate)} a.m.`, `Taxa-alvo: ${pct(target)} a.m. → economia ${brl(savingAnt)}/mês`];
        conf = "media";
      } else {
        savingAnt = antecip * 0.3;
        calc = [`Custo de antecipação: ${brl(antecip)}/mês`, "Renegociação ou recebimento no prazo normal costuma cortar ao menos 30%"];
        conf = "baixa";
      }
      out.push(
        finding({
          front: "pagamentos",
          kind: "antecipacao",
          key: `pagamentos:antecipacao:${slug}`,
          title: `Reduzir o custo de antecipação (${name})`,
          description: "Antecipar recebíveis é um empréstimo caro. Dá para negociar a taxa ou planejar o caixa para antecipar menos.",
          monthly: pyRound(savingAnt, 2),
          confidence: conf,
          immediate: true,
          requires_human: true,
          calculation: calc,
          evidence: { ...negotiate },
          baseline: { antecipacao_mensal: pyRound(antecip, 2), adquirente: name, antecipacao_pct: pyRound(anticipationShare(acq), 4) },
          actions: ["Negociar a taxa de antecipação", "Desligar a antecipação automática quando o caixa permitir"],
        }),
      );
    }

    // 5) Incentivo ao PIX, sobre a taxa de cartão que sobra depois da troca ou da negociação: a redução da taxa já
    //    está naquelas economias e não pode ser contada de novo aqui
    const card: Record<string, number> = {};
    for (const b of CARD_BUCKETS) if (truthy((mods[b] || {}).bruto)) card[b] = mods[b]!.bruto / months;
    const cardVolume = sum(Object.values(card));
    const cardFees = sum(CARD_BUCKETS.map((b) => (mods[b] || {}).taxa ?? 0)) / months;
    if (cardVolume > 0 && cardFees > 0) {
      const avgRate = cardFees / cardVolume * 100;
      const after: [string, number][] = [];
      if (switched !== null) {
        const offered = switched.offer.rates(switched.card_volume, otherShare);
        after.push([`da troca para a ${switched.offer.provider}`, sum(Object.entries(card).map(([b, v]) => v * offered[b]!)) / cardVolume]);
      }
      if (negotiated) {
        after.push([`da negociação com a ${name}`, sum(Object.entries(card).map(([b, v]) => v * (b in reneg ? reneg[b]! : base[b]!))) / cardVolume]);
      }
      let [path, rate]: [string | null, number] = after.length ? minBy(after, (kv) => kv[1]) : [null, avgRate];
      if (rate >= avgRate) [path, rate] = [null, avgRate];
      const shift = refs.call("pagamentos.desvio_pix") / 100;
      const pixSaving = cardVolume * shift * (rate - targets.pix!) / 100;
      if (pixSaving >= 20) {
        const calc = [`Cartões: ${brl(cardVolume)}/mês a ${pct(avgRate)} em média`];
        if (path) calc.push(`Depois ${path}: ${pct(rate)} em média. A conta usa essa taxa, porque a redução já está naquela economia`);
        calc.push(
          `Se ${pct(shift * 100, 0)} migrar para PIX a ${pct(targets.pix)}: ` +
            `${brl(cardVolume * shift)}/mês × (${pct(rate)} − ${pct(targets.pix)}) = ${brl(pixSaving)}/mês`,
        );
        const [title, description, actions] = online
          ? [
              "Levar parte das vendas online para o PIX",
              "PIX em destaque no link de pagamento e no checkout, com um pequeno desconto, troca taxa de cartão por taxa de PIX.",
              ["Deixar o PIX como primeira opção no link de pagamento e no checkout", "Oferecer pequeno desconto à vista no PIX"],
            ]
          : [
              "Levar parte das vendas no cartão para o PIX",
              "Um pequeno incentivo no PIX (ou PIX na própria maquininha) troca taxa de cartão por taxa quase zero.",
              ["Exibir QR Code PIX no caixa", "Oferecer pequeno desconto à vista no PIX"],
            ];
        out.push(
          finding({
            front: "pagamentos",
            kind: "pix",
            key: `pagamentos:pix:${slug}`,
            title,
            description,
            monthly: pyRound(pixSaving, 2),
            confidence: "baixa",
            immediate: true,
            calculation: calc,
            actions,
          }),
        );
      }
    }

    // 6) Tarifa por boleto pago
    const boleto = boletoFinding(name, slug, acq, months, refs);
    if (boleto !== null) out.push(boleto);
  }
  return out.filter(relevant);
}
