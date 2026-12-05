/**
 * Catálogo de ofertas de maquininhas no banco: carga do arquivo do pacote, validade e ofertas da equipe.
 *
 * - `data/ofertas.json` traz as tabelas públicas conferidas pelos desenvolvedores. Na partida, ofertas novas entram no
 *   banco e as existentes são atualizadas quando o arquivo traz uma conferência mais nova.
 * - A equipe liga/desliga ofertas, confirma que a tabela continua valendo (`/oferta <id> ok`) e registra propostas
 *   próprias (`/oferta nova`).
 * - Oferta sem conferência há mais de `pagamentos.validade_ofertas` dias não é mostrada a clientes: preço desatualizado
 *   vira promessa errada.
 */
import packaged from "./data/ofertas.json";
import { OfferError, OfferSpec, settlementLabel } from "./analysis/offers";
import type { J } from "./analysis/profile";
import { create, type Session } from "./db/orm";
import { Offer } from "./models";
import { Refs } from "./references";
import { daysBetween, type DateStr } from "./timeutil";
import { truthy } from "./util";

export function packagedOffers(data: J = packaged): J[] {
  return [...(data.ofertas || [])];
}

export function syncOffers(s: Session, data: J = packaged): { novas: number; atualizadas: number } {
  let added = 0;
  let updated = 0;
  for (const raw of packagedOffers(data)) {
    const spec = OfferSpec.fromDict(raw); // valida antes de gravar
    const row = s.get(Offer, spec.id);
    if (row === null) {
      s.add(
        create(Offer, {
          id: spec.id,
          provider: spec.provider,
          plan: spec.plan,
          settlement_days: spec.settlement_days,
          spec: raw,
          verified_at: spec.verified_at,
          active: truthy("ativa" in raw ? raw.ativa : true),
          source: "pacote",
        }),
      );
      added += 1;
    } else if (row.source === "pacote" && spec.verified_at > row.verified_at) {
      row.provider = spec.provider;
      row.plan = spec.plan;
      row.settlement_days = spec.settlement_days;
      row.spec = raw;
      row.verified_at = spec.verified_at;
      row.updated_by = "pacote";
      updated += 1;
    }
  }
  s.flush();
  return { novas: added, atualizadas: updated };
}

export function toSpec(row: Offer): OfferSpec {
  return OfferSpec.fromDict({ ...(row.spec || {}), id: row.id, verificado_em: row.verified_at });
}

export function maxAgeDays(s: Session): number {
  return Math.trunc(new Refs(s).call("pagamentos.validade_ofertas"));
}

export function isStale(row: Offer, today: DateStr, maxAge: number): boolean {
  return daysBetween(row.verified_at, today) > maxAge;
}

/** Ofertas ativas e conferidas dentro da validade — as únicas que chegam aos clientes. */
export function offersForAnalysis(s: Session, today: DateStr): OfferSpec[] {
  const maxAge = maxAgeDays(s);
  return s
    .all(Offer, "active = 1 ORDER BY id")
    .filter((r) => !isStale(r, today, maxAge))
    .map(toSpec);
}

export function staleOffers(s: Session, today: DateStr): Offer[] {
  const maxAge = maxAgeDays(s);
  return s.all(Offer, "active = 1 ORDER BY id").filter((r) => isStale(r, today, maxAge));
}

/** Proposta da equipe (faixa única) que passa a valer para todos os clientes do canal na comparação. */
export function teamOffer(
  s: Session,
  offerId: string,
  providerAndPlan: string,
  days: number,
  rates: Record<string, number>,
  monthlyFee: number,
  today: DateStr,
  actor: string,
  channel = "presencial",
): Offer {
  const comma = providerAndPlan.indexOf(",");
  const provider = comma < 0 ? providerAndPlan : providerAndPlan.slice(0, comma);
  const plan = comma < 0 ? "" : providerAndPlan.slice(comma + 1);
  const raw = {
    id: offerId,
    provedor: provider.trim(),
    plano: plan.trim() || "proposta negociada",
    canal: channel,
    recebimento: settlementLabel(days),
    prazo_dias: days,
    mensalidade: monthlyFee,
    aceita_voucher: "voucher" in rates,
    fonte: "proposta registrada pela equipe Automine",
    publica: false,
    verificado_em: today,
    faixas: [{ ate: null, taxas: rates }],
  };
  const spec = OfferSpec.fromDict(raw);
  let row = s.get(Offer, offerId);
  if (row !== null && row.source === "pacote") throw new OfferError(`${offerId} é uma oferta do pacote; escolha outro identificador`);
  if (row === null) row = s.add(create(Offer, { id: offerId, source: "equipe" }));
  row.provider = spec.provider;
  row.plan = spec.plan;
  row.settlement_days = spec.settlement_days;
  row.spec = raw;
  row.verified_at = today;
  row.active = true;
  row.updated_by = actor;
  s.flush();
  return row;
}
