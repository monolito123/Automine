/**
 * Ofertas públicas de maquininhas e de gateways online: quanto o cliente pagaria em cada uma, com o volume real dele.
 *
 * As taxas vêm da tabela pública de cada adquirente (catálogo em `data/ofertas.json`, guardado no banco) ou de propostas
 * que a equipe registra com `/oferta nova`. A comparação é justa porque:
 *
 * - a faixa de preço da oferta sai do volume mensal em cartão do próprio cliente;
 * - Elo, Amex e Hipercard costumam custar mais: entram com a parcela de `pagamentos.outras_bandeiras`;
 * - só concorrem ofertas que pagam pelo menos tão rápido quanto o cliente recebe hoje (quem recebe em 1 dia não é
 *   empurrado para um plano de 30 dias só porque a taxa é menor);
 * - o custo de hoje soma taxas, antecipação e aluguel; vale-refeição fica de fora e continua na solução atual;
 * - cada oferta tem um canal (`canal`: presencial ou online): a venda pela maquininha só é comparada com maquininhas e
 *   a venda por link de pagamento ou loja virtual só com gateways online. Oferta online pode não ter débito: quem vende
 *   no débito pela internet fica sem comparação (a conta seria incompleta);
 * - tabela que vale só para clientes novos (`so_novos_clientes`) não vai a quem já usa a mesma marca: ele não
 *   conseguiria essas taxas mudando de plano.
 */
import { isValidDate, type DateStr } from "../timeutil";
import { brl, fmtG, normalize, pct, pyRound, sortBy, sum, truthy } from "../util";
import type { Acquirer, J } from "./profile";

export const CARD_BUCKETS = ["debito", "credito_vista", "credito_2a6", "credito_7a12"] as const;
export const CHANNELS = ["presencial", "online"] as const;
export const REQUIRED: Record<string, readonly string[]> = { presencial: CARD_BUCKETS, online: CARD_BUCKETS.slice(1) }; // gateway online: débito é raro e opcional
export const COMPARED: readonly string[] = [...CARD_BUCKETS, "pix"];
export const LABELS: Record<string, string> = {
  debito: "Débito",
  credito_vista: "Crédito à vista",
  credito_2a6: "Crédito 2 a 6x",
  credito_7a12: "Crédito 7 a 12x",
  pix: "PIX",
  voucher: "Vale-refeição",
};
export const INSTALLMENT_GAP = 1.5; // p.p. entre parcelado e à vista que indica antecipação embutida na taxa
export const MIN_MONTHS = 0.5; // extrato de poucos dias: a média mensal não extrapola mais que o dobro (conservador)

const isCard = (b: string): boolean => (CARD_BUCKETS as readonly string[]).includes(b);

export class OfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export function settlementLabel(days: number): string {
  if (days <= 0) return "na hora";
  if (days === 1) return "em 1 dia útil";
  if (days < 30) return `em ${days} dias`;
  return "crédito em 30 dias e parcelas mês a mês";
}

/** Taxas por modalidade. `parcelado` (2x a 12x) vira a média de 2 a 6x e de 7 a 12x. */
export function bucketRates(taxas: J | null | undefined): Record<string, number> {
  const t = taxas || {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(t)) if (COMPARED.includes(k) && v !== null && v !== undefined) out[k] = Number(v);
  const parcelado = t.parcelado as number[] | undefined;
  if (truthy(parcelado)) {
    if (parcelado!.length !== 11) throw new OfferError("'parcelado' precisa das 11 taxas de 2x a 12x");
    if (!("credito_2a6" in out)) out.credito_2a6 = pyRound(sum(parcelado!.slice(0, 5).map(Number)) / 5, 4);
    if (!("credito_7a12" in out)) out.credito_7a12 = pyRound(sum(parcelado!.slice(5).map(Number)) / 6, 4);
  }
  return out;
}

function thousands(value: number): string {
  return value >= 1000 && value % 1000 === 0 ? `R$ ${fmtG(value / 1000)} mil` : brl(value);
}

export interface Tier extends J {
  ate: number | null;
  taxas: J;
  outras_bandeiras?: J;
}

export class OfferSpec {
  id = "";
  provider = "";
  plan = "";
  settlement_days = 1;
  tiers: Tier[] = [];
  verified_at: DateStr = "";
  settlement = "";
  upfront: number | null = null;
  monthly_fee = 0;
  voucher = false;
  url: string | null = null;
  source = "";
  notes = "";
  public = true; // tabela pública do site; false = proposta obtida pela equipe
  channel = "presencial"; // presencial (maquininha) | online (link de pagamento, loja virtual)
  new_clients_only = false; // a tabela só vale para quem ainda não é cliente do provedor

  constructor(init: Partial<OfferSpec> = {}) {
    Object.assign(this, init);
  }

  static fromDict(d: J): OfferSpec {
    const tiers: Tier[] = [...(d.faixas || [])];
    if (!tiers.length) throw new OfferError(`oferta ${d.id}: sem faixas de taxas`);
    const limits = tiers.map((t) => (t.ate === undefined ? null : t.ate));
    if (limits.slice(0, -1).some((x) => x === null) || limits[limits.length - 1] !== null) {
      throw new OfferError(`oferta ${d.id}: só a última faixa pode ser 'acima de' (ate = null)`);
    }
    const head = limits.slice(0, -1) as number[];
    if (head.some((x, i) => i > 0 && head[i - 1]! > x)) throw new OfferError(`oferta ${d.id}: faixas fora de ordem`);
    const channel = String(d.canal || "presencial");
    if (!(CHANNELS as readonly string[]).includes(channel)) throw new OfferError(`oferta ${d.id}: canal deve ser presencial ou online`);
    for (const t of tiers) {
      const rates = bucketRates(t.taxas);
      const missing = REQUIRED[channel]!.filter((b) => !(b in rates));
      if (missing.length) throw new OfferError(`oferta ${d.id}: faltam taxas de ${missing.join(", ")}`);
    }
    const days = Math.trunc(Number(d.prazo_dias ?? 1));
    if (Number.isNaN(days)) throw new OfferError(`oferta ${d.id}: prazo_dias inválido`);
    const verified = String(d.verificado_em ?? "");
    if (!isValidDate(verified)) throw new OfferError(`Invalid isoformat string: '${verified}'`);
    if (d.id === undefined || d.provedor === undefined) throw new OfferError("oferta sem id ou provedor");
    return new OfferSpec({
      id: String(d.id),
      provider: String(d.provedor),
      plan: String(d.plano || ""),
      settlement_days: days,
      tiers,
      verified_at: verified,
      settlement: String(d.recebimento || settlementLabel(days)),
      upfront: truthy(d.custo_inicial) ? Number(d.custo_inicial) : null,
      monthly_fee: Number(d.mensalidade || 0),
      voucher: truthy(d.aceita_voucher),
      url: d.url || null,
      source: String(d.fonte || ""),
      notes: String(d.observacao || ""),
      public: truthy(d.publica ?? true),
      channel,
      new_clients_only: truthy(d.so_novos_clientes),
    });
  }

  get label(): string {
    return this.plan ? `${this.provider} (${this.plan})` : this.provider;
  }

  tier(cardVolume: number): Tier {
    for (const t of this.tiers) {
      if (t.ate === null || t.ate === undefined || cardVolume <= Number(t.ate)) return t;
    }
    return this.tiers[this.tiers.length - 1]!;
  }

  tierName(i: number): string {
    if (this.tiers.length === 1) return "faixa única";
    const tier = this.tiers[i]!;
    if (i === 0) return `até ${thousands(Number(tier.ate))}/mês`;
    const low = thousands(Number(this.tiers[i - 1]!.ate));
    return tier.ate === null || tier.ate === undefined ? `acima de ${low}/mês` : `de ${low} a ${thousands(Number(tier.ate))}/mês`;
  }

  tierLabel(cardVolume: number): string {
    return this.tierName(this.tiers.indexOf(this.tier(cardVolume)));
  }

  rates(cardVolume: number, otherShare = 0): Record<string, number> {
    const tier = this.tier(cardVolume);
    const base = bucketRates(tier.taxas);
    const other = bucketRates(tier.outras_bandeiras);
    const out: Record<string, number> = {};
    for (const [b, r] of Object.entries(base)) {
      out[b] = isCard(b) && b in other ? r * (1 - otherShare) + other[b]! * otherShare : r;
    }
    return out;
  }
}

export class Comparison {
  constructor(
    readonly offer: OfferSpec,
    readonly card_volume: number,
    readonly current_cost: number,
    readonly offer_cost: number,
    readonly lines: string[] = [],
  ) {}

  get saving(): number {
    return this.current_cost - this.offer_cost;
  }
}

/**
 * A oferta vale só para clientes novos do provedor e a empresa já vende com ele (`acquirer` é o nome do extrato, como
 * "Ton" ou "Mercado Pago (online)"): essas taxas não chegam a ela.
 */
export function newClientsOnly(offer: OfferSpec, acquirer: string): boolean {
  const brand = acquirer.endsWith(" (online)") ? acquirer.slice(0, -" (online)".length) : acquirer;
  return offer.new_clients_only && normalize(offer.provider) === normalize(brand);
}

/** Meses de vendas nos extratos; mês pela metade conta pela fração coberta (`engine.buildProfile`). */
export function monthsOf(acq: J): number {
  return Math.max(MIN_MONTHS, Number(acq.months || 1));
}

/** Aluguel por mês. É cobrado uma vez por mês: não cresce nem encolhe com os dias que o extrato cobre. */
export function monthlyRent(acq: J): number {
  if (acq.aluguel_mensal !== null && acq.aluguel_mensal !== undefined) return Number(acq.aluguel_mensal);
  return (acq.aluguel || 0) / Math.max(1, pyRound(monthsOf(acq)));
}

/** Volume e taxa por modalidade, antecipação e aluguel — tudo por mês. */
export function monthlyProfile(acq: J): [Record<string, number>, Record<string, number>, number, number] {
  const months = monthsOf(acq);
  const mods: Record<string, J> = acq.modalidades || {};
  const volume: Record<string, number> = {};
  for (const [b, v] of Object.entries(mods)) if ((v.bruto || 0) > 0) volume[b] = (v.bruto || 0) / months;
  const fees: Record<string, number> = {};
  for (const b of Object.keys(volume)) fees[b] = (mods[b]!.taxa || 0) / months;
  return [volume, fees, (acq.antecipacao || 0) / months, monthlyRent(acq)];
}

/** Em quantos dias o cliente recebe hoje (0, 1 ou 30) e como isso foi deduzido. */
export function settlementDays(acq: J, override: number | null = null): [number, string] {
  if (override !== null && override !== undefined) return [Math.trunc(override), "informado pela equipe"];
  if ((acq.antecipacao || 0) > 0) return [1, "o extrato tem antecipação"];
  const mods: Record<string, J> = acq.modalidades || {};
  const eff: Record<string, number> = {};
  for (const [b, v] of Object.entries(mods)) if (truthy(v.bruto)) eff[b] = (v.taxa / v.bruto) * 100;
  const installments = ["credito_2a6", "credito_7a12"].filter((b) => b in eff).map((b) => eff[b]!);
  if (installments.length && "credito_vista" in eff) {
    if (Math.min(...installments) - eff.credito_vista! >= INSTALLMENT_GAP) return [1, "a taxa do parcelado já inclui antecipação"];
    return [30, "as parcelas caem mês a mês (taxa do parcelado próxima da do crédito à vista)"];
  }
  return [1, "o extrato não mostra o prazo; comparamos só com ofertas que pagam em até 1 dia"];
}

/** Custo mensal de hoje x custo com a oferta. null se a oferta não cobre alguma modalidade usada. */
export function compare(acq: Acquirer | J, offer: OfferSpec, otherShare = 0): Comparison | null {
  const [volume, fees, antecip, rent] = monthlyProfile(acq);
  const cardVolume = sum(Object.entries(volume).filter(([b]) => isCard(b)).map(([, v]) => v));
  if (cardVolume <= 0) return null;
  const rates = offer.rates(cardVolume, otherShare);
  const compared: Record<string, number> = {};
  for (const [b, v] of Object.entries(volume)) if (isCard(b) || (b === "pix" && b in rates)) compared[b] = v;
  if (Object.keys(compared).some((b) => !(b in rates))) return null;
  const current = sum(Object.keys(compared).map((b) => fees[b]!)) + antecip + rent;
  const cost = sum(Object.keys(compared).map((b) => compared[b]! * rates[b]! / 100)) + offer.monthly_fee;
  const lines = [`Faixa da oferta: ${offer.tierLabel(cardVolume)} (você vende ${brl(cardVolume)}/mês em cartão)`];
  for (const b of COMPARED) {
    if (b in compared) {
      const now = fees[b]! / compared[b]! * 100;
      lines.push(`${LABELS[b]}: ${brl(compared[b])}/mês × (${pct(now)} → ${pct(rates[b])}) = ${brl(compared[b]! * (now - rates[b]!) / 100)}`);
    }
  }
  if (antecip >= 0.01) {
    lines.push(`Antecipação paga hoje: ${brl(antecip)}/mês` + (offer.settlement_days <= 1 ? " (na oferta, o recebimento rápido já está na taxa)" : ""));
  }
  if (rent >= 0.01) lines.push(`Aluguel de maquininha hoje: ${brl(rent)}/mês` + (offer.monthly_fee ? "" : " (a oferta não cobra)"));
  if (offer.monthly_fee) lines.push(`Mensalidade da oferta: ${brl(offer.monthly_fee)}/mês`);
  if (otherShare && truthy(offer.tier(cardVolume).outras_bandeiras)) {
    lines.push(`Taxas de Visa e Mastercard; Elo, Amex e Hipercard (mais caras) contadas como ${pct(otherShare * 100, 0)} das vendas`);
  }
  if ("pix" in volume && !("pix" in compared)) lines.push("PIX fica fora da conta: a oferta não informa taxa de PIX");
  if (truthy(volume.voucher) && !offer.voucher) {
    lines.push(`Vale-refeição (${brl(volume.voucher)}/mês) fica fora da conta e continua na solução atual`);
  }
  if (truthy(volume.boleto)) lines.push(`Boletos (${brl(volume.boleto)}/mês) ficam fora da conta e continuam na solução atual`);
  lines.push(`Custo total: ${brl(current)}/mês hoje → ${brl(cost)}/mês = ${brl(current - cost)}/mês`);
  return new Comparison(offer, cardVolume, current, cost, lines);
}

/** Ofertas que pagam pelo menos tão rápido quanto hoje, da maior para a menor economia. */
export function rank(acq: Acquirer | J, offers: OfferSpec[], otherShare: number, clientDays: number): Comparison[] {
  const out = offers
    .filter((o) => o.settlement_days <= clientDays)
    .map((o) => compare(acq, o, otherShare))
    .filter((c): c is Comparison => c !== null);
  return sortBy(out, (c) => [-pyRound(c.saving, 2), c.offer.settlement_days, c.offer.id]);
}
