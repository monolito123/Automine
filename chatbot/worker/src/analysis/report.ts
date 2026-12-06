/**
 * Relatório mensal de economia: o retrato dos custos de cada competência (o que os documentos do mês mostram, incluindo
 * os custos ocultos) e a comparação entre dois relatórios, para estimar quanto a Automine economizou.
 *
 * A comparação desconta o volume: a maquininha é comparada pela taxa efetiva sobre as vendas, os tributos pela alíquota
 * efetiva sobre a receita, a energia pelo preço do kWh, a água pelo do m³, a telefonia pelo custo por linha e as compras
 * pelo preço dos mesmos produtos, sempre aplicados ao volume do mês mais recente. Assim, vender ou consumir menos não
 * vira "economia". Fica atribuída à Automine a variação das frentes com economia implementada entre os dois relatórios
 * (a captura começou depois do penúltimo e até o último); as demais variações aparecem à parte, sem cobrança. A economia
 * que vai para a fatura continua sendo a medida contra a linha de base de cada item (cláusula 7), não esta estimativa.
 */
import type { Session } from "../db/orm";
import { Document, type Client } from "../models";
import { brl, fmtThousands, pct, pyRound, sortBy, sum, truthy } from "../util";
import { buildMonths } from "./engine";
import { LABELS } from "./offers";
import type { J } from "./profile";
import { productKey } from "./suppliers";

export type Unit = "vendas" | "receita" | "kWh" | "m³" | "linhas";

/** Um custo acompanhado no mês. */
export interface CostLine {
  /** identificador estável entre meses: "pos:Stone", "banco:Itaú", "tributos", "energia"... */
  key: string;
  /** frente da economia (a mesma das oportunidades) */
  front: string;
  label: string;
  /** custo do mês (R$) */
  cost: number;
  /** volume que explica o custo (vendas ou receita em R$, kWh, m³, linhas) */
  base: number | null;
  unit: Unit | null;
  /** extrato que não cobre o mês inteiro */
  partial: boolean;
  /** custos ocultos dentro do custo: [descrição, valor] */
  hidden: [string, number][];
  /** maquininha: vendas e taxas de cada modalidade (débito, crédito à vista...): [vendas, taxas] */
  parts?: Record<string, [number, number]>;
}

/** Compras do mês por produto: [quantidade, valor, descrição]. */
export type Products = Record<string, [number, number, string]>;

export interface MonthCosts {
  costs: CostLine[];
  products: Products;
}

const MAX_PRODUCTS = 200; // o retrato guarda os produtos de maior valor (a comparação usa os comprados nos dois meses)

function money(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round(line: CostLine): CostLine {
  return {
    ...line,
    cost: pyRound(line.cost, 2),
    base: line.base === null ? null : pyRound(line.base, 2),
    hidden: line.hidden.filter(([, v]) => v >= 0.01).map(([d, v]) => [d, pyRound(v, 2)]),
  };
}

function compOf(doc: Document): string | null {
  const x: J = doc.extracted || {};
  const comp = x.competencia || doc.competence;
  return typeof comp === "string" && /^\d{4}-\d{2}$/.test(comp) ? comp : null;
}

/**
 * Contas de consumo da competência somadas (várias unidades ou linhas), com o volume só quando todas o trazem.
 */
function bills(docs: Document[], front: string, label: string, unit: Unit, volumeField: string): CostLine | null {
  if (!docs.length) return null;
  let cost = 0;
  let volume = 0;
  let allVolumes = true;
  let fees = 0;
  let reactive = 0;
  let excess = 0;
  for (const d of docs) {
    const x: J = d.extracted || {};
    cost += money(x.total);
    const v = money(x[volumeField]);
    if (v > 0) volume += v;
    else allVolumes = false;
    fees += money(x.multa_juros_rs);
    reactive += money(x.reativo_rs);
    excess += money(x.ultrapassagem_rs);
  }
  if (cost < 0.01) return null;
  const hidden: [string, number][] = [["multa e juros por atraso", fees]];
  if (front === "energia") hidden.push(["energia reativa", reactive], ["ultrapassagem de demanda", excess]);
  return round({ key: front, front, label, cost, base: allVolumes && volume > 0 ? volume : null, unit, partial: false, hidden });
}

/** Custos da competência `period` a partir dos documentos já lidos do cliente. */
export function monthCosts(s: Session, client: Client, period: string): MonthCosts {
  return periodCosts(s, client, [period])[period]!;
}

/** Custos de várias competências de uma vez (os documentos são lidos uma vez só). */
export function periodCosts(s: Session, client: Client, periods: string[]): Record<string, MonthCosts> {
  const docs = s.all(Document, "client_id = ? AND status = 'processado' ORDER BY id", client.id);
  const months = buildMonths(s, client);
  const out: Record<string, MonthCosts> = {};
  for (const period of periods) out[period] = costsOf(docs, months[period], period);
  return out;
}

function costsOf(docs: Document[], month: ReturnType<typeof buildMonths>[string] | undefined, period: string): MonthCosts {
  const costs: CostLine[] = [];
  const ofKind = (...kinds: string[]) => docs.filter((d) => kinds.includes(d.kind) && compOf(d) === period);

  // maquininhas e gateways: taxas, aluguel e antecipação sobre as vendas do mês
  for (const [name, a] of Object.entries((month?.acquirers || {}) as Record<string, J>)) {
    const mods = Object.values((a.modalidades || {}) as Record<string, J>);
    const gross = sum(mods.map((m) => money(m.bruto)));
    const fees = sum(mods.map((m) => money(m.taxa)));
    const rent = money(a.aluguel);
    const advance = money(a.antecipacao);
    if (fees + rent + advance < 0.01) continue;
    const online = name.endsWith(" (online)");
    const parts: Record<string, [number, number]> = {};
    for (const [bucket, m] of Object.entries((a.modalidades || {}) as Record<string, J>)) {
      if (money(m.bruto) > 0) parts[bucket] = [pyRound(money(m.bruto), 2), pyRound(money(m.taxa), 2)];
    }
    costs.push(round({
      key: `pos:${name}`, front: "pagamentos",
      label: online ? `Vendas online ${name.slice(0, -" (online)".length)}` : `Maquininha ${name}`,
      cost: fees + rent + advance, base: gross > 0 ? gross : null, unit: "vendas", partial: !truthy(a.completo),
      hidden: [["aluguel", rent], ["antecipação de recebíveis", advance]], parts,
    }));
  }

  // bancos: tarifas e juros do extrato
  for (const [name, b] of Object.entries((month?.bank || {}) as Record<string, J>)) {
    const fees = money(b.tarifas);
    const interest = money(b.juros);
    if (fees + interest < 0.01) continue;
    costs.push(round({
      key: `banco:${name}`, front: "bancos", label: `Tarifas e juros — ${name}`, cost: fees + interest, base: null, unit: null,
      partial: !truthy(b.completo), hidden: [["juros e encargos", interest]],
    }));
  }

  // tributos: o PGDAS-D traz o DAS e a receita; sem ele, as guias pagas da competência
  const pgdas = ofKind("pgdas").map((d) => (d.extracted || {}) as J).filter((x) => money(x.valor_das) > 0);
  const guides = ofKind("das", "darf").map((d) => (d.extracted || {}) as J);
  const penalties = sum(guides.map((g) => money(g.multa) + money(g.juros)));
  const revenue = pgdas.length
    ? money(pgdas[pgdas.length - 1]!.rpa)
    : money(ofKind("faturamento").map((d) => (d.extracted || {}) as J).at(-1)?.receita);
  const taxCost = pgdas.length ? money(pgdas[pgdas.length - 1]!.valor_das) + penalties : sum(guides.map((g) => money(g.valor)));
  if (taxCost >= 0.01) {
    costs.push(round({
      key: "tributos", front: "tributario", label: "Tributos (guias da competência)", cost: taxCost,
      base: revenue > 0 ? revenue : null, unit: "receita", partial: false, hidden: [["multa e juros nas guias", penalties]],
    }));
  }

  for (const line of [
    bills(ofKind("conta_energia"), "energia", "Energia elétrica", "kWh", "consumo_kwh"),
    bills(ofKind("conta_agua"), "agua", "Água e esgoto", "m³", "consumo_m3"),
    bills(ofKind("conta_telecom"), "telecom", "Telefonia e internet", "linhas", "linhas"),
  ]) {
    if (line) costs.push(line);
  }

  // compras de mercadorias: o total e cada produto (para comparar o preço dos mesmos itens)
  const products: Products = {};
  let spent = 0;
  for (const item of month?.purchases || []) {
    const qty = money(item.quantidade);
    const value = money(item.valor ?? money(item.valor_unitario) * qty);
    if (qty <= 0 || value <= 0) continue;
    spent += value;
    const key = productKey(item);
    const slot = (products[key] ??= [0, 0, String(item.descricao || key).slice(0, 80)]);
    slot[0] += qty;
    slot[1] += value;
  }
  const top = sortBy(Object.entries(products), ([, [, v]]) => v, true).slice(0, MAX_PRODUCTS);
  const kept: Products = Object.fromEntries(top.map(([k, [q, v, d]]) => [k, [pyRound(q, 4), pyRound(v, 2), d]]));
  if (spent >= 0.01) {
    costs.push(round({ key: "compras", front: "fornecedores", label: "Compras de mercadorias", cost: spent, base: null, unit: null, partial: false, hidden: [] }));
  }
  return { costs, products: kept };
}

// --------------------------------------------------------------------------- comparação

export interface Change {
  key: string;
  front: string;
  label: string;
  before: number;
  after: number;
  /** economia comparável no mês mais recente (positiva = gastou menos pelo mesmo volume) */
  saving: number;
  /** como a conta foi feita */
  how: string;
  /** frente com economia implementada pela Automine entre os dois relatórios */
  automine: boolean;
}

export interface Comparison {
  from: string;
  to: string;
  changes: Change[];
  /** economia aproximada da Automine entre os dois relatórios */
  automine: number;
  /** variação comparável das demais frentes (positiva = custos menores) */
  others: number;
}

/** O mínimo do retrato que a comparação usa. */
export interface Picture {
  period: string;
  costs: CostLine[];
  products: Products;
}

function rateText(unit: Unit, before: number, after: number, base: number): string {
  const n = (x: number, nd: number) => fmtThousands(x, nd).replace(/,/g, "X").replace(/\./g, ",").replace(/X/g, ".");
  switch (unit) {
    case "vendas":
      return `taxa efetiva ${pct(before * 100)} → ${pct(after * 100)} sobre ${brl(base)} em vendas`;
    case "receita":
      return `alíquota efetiva ${pct(before * 100)} → ${pct(after * 100)} sobre ${brl(base)} de receita`;
    case "kWh":
      return `${brl(before)} → ${brl(after)} por kWh, ${n(base, 0)} kWh no mês`;
    case "m³":
      return `${brl(before)} → ${brl(after)} por m³, ${n(base, 1)} m³ no mês`;
    case "linhas":
      return `${brl(before)} → ${brl(after)} por linha, ${n(base, 0)} linha(s)`;
  }
}

function hiddenOf(line: CostLine, prefix: string): number {
  return sum(line.hidden.filter(([d]) => d.startsWith(prefix)).map(([, v]) => v));
}

/**
 * Maquininha com as vendas por modalidade nos dois meses: cada modalidade pela própria taxa (vender mais no débito,
 * que é mais barato, não vira economia), o aluguel pelo valor do mês e a antecipação pela fração das vendas.
 */
function posChange(p: CostLine, c: CostLine): [number, string] | null {
  if (!p.parts || !c.parts || !p.base || !c.base) return null;
  let saving = 0;
  const shown: string[] = [];
  for (const [bucket, [gross, fee]] of Object.entries(c.parts)) {
    const old = p.parts[bucket];
    if (!old || old[0] <= 0 || gross <= 0) continue;
    const was = old[1] / old[0];
    const now = fee / gross;
    saving += (was - now) * gross;
    if (Math.abs(was - now) >= 0.00005) shown.push(`${LABELS[bucket] ?? bucket} ${pct(was * 100)} → ${pct(now * 100)}`);
  }
  if (!shown.length && !Object.keys(c.parts).some((b) => p.parts![b])) return null;
  const rent = [hiddenOf(p, "aluguel"), hiddenOf(c, "aluguel")];
  const advance = [hiddenOf(p, "antecipação") / p.base, hiddenOf(c, "antecipação") / c.base];
  saving += rent[0]! - rent[1]! + (advance[0]! - advance[1]!) * c.base;
  const extra: string[] = [];
  if (Math.abs(rent[0]! - rent[1]!) >= 0.01) extra.push(`aluguel ${brl(rent[0])} → ${brl(rent[1])}`);
  if (Math.abs(advance[0]! - advance[1]!) >= 0.00005) {
    extra.push(`antecipação ${pct(advance[0]! * 100)} → ${pct(advance[1]! * 100)} das vendas`);
  }
  const what = [...shown.slice(0, 4), ...extra];
  return [saving, `${what.length ? what.join(", ") : "mesmas taxas"}, sobre ${brl(c.base)} em vendas`];
}

/**
 * Compara dois retratos (o penúltimo e o último). `automineFronts` são as frentes com economia implementada entre os
 * dois, que entram na economia atribuída à Automine.
 */
export function compare(prev: Picture, cur: Picture, automineFronts: ReadonlySet<string>): Comparison {
  const before = new Map(prev.costs.map((c) => [c.key, c]));
  const changes: Change[] = [];
  for (const c of cur.costs) {
    const p = before.get(c.key);
    if (!p || c.key === "compras") continue;
    let saving: number;
    let how: string;
    const pos = posChange(p, c);
    if (pos) {
      [saving, how] = pos;
    } else if (c.unit && c.unit === p.unit && c.base && p.base) {
      const was = p.cost / p.base;
      const now = c.cost / c.base;
      saving = (was - now) * c.base;
      how = rateText(c.unit, was, now, c.base);
    } else if (!c.partial && !p.partial) {
      saving = p.cost - c.cost;
      how = `${brl(p.cost)} → ${brl(c.cost)} no mês`;
    } else {
      continue; // extrato parcial sem volume para comparar: a conta não seria justa
    }
    changes.push({
      key: c.key, front: c.front, label: c.label, before: p.cost, after: c.cost, saving: pyRound(saving, 2), how,
      automine: automineFronts.has(c.front),
    });
  }
  // compras: o que as mesmas quantidades custariam aos preços do mês anterior
  let was = 0;
  let now = 0;
  let matched = 0;
  for (const [key, [qty, value]] of Object.entries(cur.products)) {
    const old = prev.products[key];
    if (!old || old[0] <= 0 || qty <= 0) continue;
    was += (old[1] / old[0]) * qty;
    now += value;
    matched += 1;
  }
  if (matched) {
    changes.push({
      key: "compras", front: "fornecedores", label: "Compras (mesmos produtos)", before: pyRound(was, 2), after: pyRound(now, 2),
      saving: pyRound(was - now, 2), how: `${matched} produto(s) comprado(s) nos dois meses, nas quantidades do mês mais recente`,
      automine: automineFronts.has("fornecedores") || automineFronts.has("estoque"),
    });
  }
  const sorted = sortBy(changes, (c) => [c.automine ? 0 : 1, -Math.abs(c.saving)]);
  return {
    from: prev.period,
    to: cur.period,
    changes: sorted,
    automine: pyRound(sum(sorted.filter((c) => c.automine).map((c) => c.saving)), 2),
    others: pyRound(sum(sorted.filter((c) => !c.automine).map((c) => c.saving)), 2),
  };
}

/** Custos ocultos do mês, do maior para o menor: [item, descrição, valor]. */
export function hiddenCosts(costs: CostLine[]): [string, string, number][] {
  const out: [string, string, number][] = [];
  for (const c of costs) for (const [desc, value] of c.hidden) if (value >= 0.01) out.push([c.label, desc, value]);
  return sortBy(out, ([, , v]) => v, true);
}
