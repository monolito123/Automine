/**
 * Paridade das análises com a versão Python: entradas e saídas gravadas durante a suíte de testes original
 * (perfis montados a partir dos documentos, oportunidades encontradas, meses para a medição e economias medidas).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import catalog from "../src/data/ofertas.json";
import { buildMonths, buildProfile, findOpportunities } from "../src/analysis/engine";
import { measure } from "../src/analysis/measurement";
import { OfferSpec } from "../src/analysis/offers";
import type { J, Profile } from "../src/analysis/profile";
import { create, Session } from "../src/db/orm";
import { Client, Document, migrate, Offer } from "../src/models";
import { Refs } from "../src/references";
import { NodeSql } from "./support/sqlite";

function fixture<T>(name: string): T {
  return JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))).toString("utf-8")) as T;
}

const g = fixture<{ profiles: J[]; findings: J[]; months: J[]; measure: J[] }>("golden-analysis.json.gz");
const fuzz = fixture<J[]>("golden-fuzz.json.gz");

function serOffer(o: OfferSpec): J {
  return {
    id: o.id, provedor: o.provider, plano: o.plan, prazo_dias: o.settlement_days, faixas: o.tiers,
    verificado_em: o.verified_at, recebimento: o.settlement, custo_inicial: o.upfront, mensalidade: o.monthly_fee,
    aceita_voucher: o.voucher, url: o.url, fonte: o.source, observacao: o.notes, publica: o.public, canal: o.channel,
  };
}

function revive(p: J): Profile {
  const copy = structuredClone(p);
  copy.offers = (copy.offers || []).map((o: J) => OfferSpec.fromDict(o));
  return copy as Profile;
}

/** Python grava datas sem fuso (UTC) com microssegundos. */
function ts(iso: string | null): number | null {
  if (!iso) return null;
  const [main, frac = "0"] = iso.split(".");
  return Date.parse(`${main}Z`) + Math.floor(Number(`0.${frac}`) * 1000);
}

function seed(client: J, docs: J[], offers: J[] = []): [Session, Client] {
  const sql = new NodeSql();
  migrate(sql);
  const s = new Session(sql);
  const c = s.add(
    create(Client, {
      id: client.id, cnpj: "11222333000181", razao_social: "CLIENTE", regime: client.regime, cnae_codigo: client.cnae_codigo,
      uf: client.uf, data_abertura: client.data_abertura, profile: client.profile,
    }),
  );
  for (const d of docs) {
    s.add(create(Document, { id: d.id, client_id: client.id, kind: d.kind, status: d.status, extracted: d.extracted, sha256: "x", storage_path: "x", created_at: ts(d.created_at)! }));
  }
  for (const o of offers) {
    s.add(create(Offer, { id: o.id, provider: o.provedor, plan: o.plano, settlement_days: o.prazo_dias, spec: o, verified_at: o.verificado_em, active: true, source: "pacote" }));
  }
  s.flush();
  return [s, c];
}

describe("paridade das análises com a versão Python", () => {
  it(`oportunidades encontradas (${g.findings.length} perfis)`, () => {
    for (const [i, c] of g.findings.entries()) {
      const found = findOpportunities(revive(c.profile), new Refs(c.refs));
      expect(JSON.parse(JSON.stringify(found)), `caso ${i}`).toEqual(c.findings);
    }
  });

  it(`perfis aleatórios cobrindo todos os analisadores (${fuzz.length} casos)`, () => {
    const byId = new Map((catalog as J).ofertas.map((o: J) => [o.id, o]));
    for (const [i, c] of fuzz.entries()) {
      const p = structuredClone(c.profile);
      p.offers = p.offers.map((id: string) => OfferSpec.fromDict(byId.get(id) as J));
      const found = findOpportunities(p as Profile, new Refs(c.refs));
      expect(JSON.parse(JSON.stringify(found)), `caso ${i}`).toEqual(c.findings);
    }
  });

  it(`perfil montado dos documentos (${g.profiles.length} casos)`, () => {
    for (const [i, c] of g.profiles.entries()) {
      const [s, client] = seed(c.client, c.docs, c.profile.offers);
      const profile = buildProfile(s, client, c.today) as J;
      const { peer_prices: _p, offers, ...rest } = profile;
      const { peer_prices: _q, offers: expectedOffers, ...expected } = c.profile;
      expect(JSON.parse(JSON.stringify(rest)), `caso ${i}`).toEqual(expected);
      expect(offers.map(serOffer), `ofertas ${i}`).toEqual(expectedOffers);
    }
  });

  it(`meses para a medição (${g.months.length} casos)`, () => {
    for (const [i, c] of g.months.entries()) {
      const [s, client] = seed(c.client, c.docs);
      expect(JSON.parse(JSON.stringify(buildMonths(s, client))), `caso ${i}`).toEqual(c.months);
    }
  });

  it(`economia medida (${g.measure.length} casos)`, () => {
    for (const [i, c] of g.measure.entries()) {
      const m = measure(c.kind, c.baseline, c.evidence, c.month);
      expect(m === null ? null : { amount: m.amount, lines: m.lines, source: m.source }, `caso ${i}`).toEqual(c.result);
    }
  });
});
