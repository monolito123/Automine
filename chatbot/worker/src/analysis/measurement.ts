/**
 * Economia medida com os documentos do mês (cláusula 7): o que extratos e notas mostram, não o que foi estimado.
 *
 * A apuração normaliza volume e mix (cláusula 7.3): a diferença de taxa, de preço ou de tarifa é aplicada ao que o
 * cliente vendeu ou comprou no próprio mês. Se as vendas caem, a economia medida cai junto — a queda das taxas pagas
 * por vender menos não vira “economia”. Sem o documento que mede uma economia no mês, `measure` devolve `null` e vale
 * a presunção da cláusula 7.4.
 *
 * `month` é o retrato de uma competência, montado por `engine.buildMonths`:
 *
 *     {acquirers: {nome: {modalidades: {...}, antecipacao: x, aluguel: y}},
 *      purchases: [itens de NF-e de compra], bank: {banco: {tarifas: x, juros: y}}}
 */
import { brl, clip, fmtG, normalize, pct, pyRound, sortBy, sum, truthy } from "../util";
import { LABELS } from "./offers";
import type { J } from "./profile";
import { productKey, unitKey } from "./suppliers";

const CREDIT = ["credito_vista", "credito_2a6", "credito_7a12"];
const ORDER = ["debito", "credito_vista", "credito_2a6", "credito_7a12", "voucher", "pix"];
export const MEASURABLE = ["mdr", "troca_maquininha", "aluguel_pos", "antecipacao", "boleto", "preco_compra", "benchmark_compra", "tarifas"];
const MAX_LINES = 8;

export class Measured {
  constructor(
    readonly amount: number, // economia do mês, nunca negativa (se piorou, a economia não ocorreu: zero)
    readonly lines: string[] = [],
    readonly source = "", // documento que mediu, ex.: "extrato da Stone"
  ) {}

  get summary(): string {
    return `medida no ${this.source}: ` + this.lines.join("; ");
  }
}

export interface Month {
  acquirers: Record<string, J>;
  purchases: J[];
  bank: Record<string, J>;
}

function find(named: Record<string, J>, name: string | null | undefined): [string, J] | null {
  if (!name) return null;
  const target = normalize(name);
  for (const [k, v] of Object.entries(named)) if (normalize(k) === target) return [k, v];
  return null;
}

/** Diferença de taxa aplicada ao volume do mês, modalidade por modalidade. */
function rates(mods: Record<string, J>, before: Record<string, number>): [number, string[]] {
  let total = 0;
  const lines: string[] = [];
  for (const b of ORDER) {
    const slot = mods[b] || {};
    const volume: number = slot.bruto || 0;
    if (volume <= 0 || !(b in before)) continue;
    const now = (slot.taxa || 0) / volume * 100;
    const part = volume * (before[b]! - now) / 100;
    total += part;
    lines.push(`${LABELS[b] ?? b}: ${brl(volume)} × (${pct(before[b])} → ${pct(now)}) = ${brl(part)}`);
  }
  return [total, lines];
}

function credit(mods: Record<string, J>): number {
  return sum(CREDIT.map((b) => (mods[b] || {}).bruto || 0));
}

function done(total: number, lines: string[], source: string): Measured {
  let out = lines;
  if (out.length > 1) out = [...out, `Total do mês: ${brl(total)}`];
  if (total < 0) out.push("A conta ficou negativa: a economia não ocorreu no mês (registrada como zero)");
  return new Measured(pyRound(Math.max(0, total), 2), out, source);
}

function switchMeasure(baseline: J, evidence: J, acquirers: Record<string, J>, anyCoverage: Record<string, J>): Measured | null {
  const found = find(acquirers, evidence.provedor);
  if (found === null || !truthy(baseline.taxas)) return null;
  const [name, data] = found;
  const mods = data.modalidades || {};
  let [total, lines] = rates(mods, baseline.taxas);
  if (!lines.length) return null;
  const old = baseline.adquirente;
  const same = truthy(old) && normalize(old) === normalize(name);
  const cr = credit(mods);
  const beforePct = baseline.antecipacao_pct || 0;
  if (beforePct && cr > 0) {
    const part = cr * beforePct / 100;
    total += part;
    lines.push(`Antecipação que deixou de pagar: ${brl(cr)} no crédito × ${pct(beforePct)} = ${brl(part)}`);
  }
  if (truthy(data.antecipacao)) {
    total -= data.antecipacao;
    lines.push(`Antecipação paga no mês: −${brl(data.antecipacao)}`);
  }
  const oldRent: number = baseline.aluguel_mensal || 0;
  const newRent: number = data.aluguel || 0;
  const previous = same ? null : find(anyCoverage, old); // mesmo extrato parcial mostra se o aluguel continua
  let rent: number;
  let note: string;
  if (previous !== null && (previous[1].aluguel || 0) > 0) {
    rent = -newRent; // a maquininha antiga ainda cobra aluguel: não houve economia de aluguel
    note = `aluguel da ${previous[0]} ainda cobrado`;
  } else {
    rent = oldRent - newRent;
    note = `${brl(oldRent)} antes → ${brl(newRent)} no mês`;
  }
  if (Math.abs(rent) >= 0.01) {
    total += rent;
    lines.push(`Aluguel (${note}): ${brl(rent)}`);
  }
  return done(total, lines, `extrato da ${name}`);
}

function isDict(v: unknown): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function purchases(baseline: J, items: J[]): Measured | null {
  const base: Record<string, J> = baseline.itens || {};
  if (!truthy(base) || !Object.values(base).every(isDict)) return null; // linha de base antiga (sem código e unidade por item): fica a presunção
  const bought = new Map<string, [number, number]>();
  for (const i of items) {
    const key = productKey(i);
    const ref = base[key];
    const qty: number = i.quantidade || 0;
    const price: number = i.valor_unitario || 0;
    if (ref === undefined || ref === null || qty <= 0 || price <= 0 || unitKey(i.unidade) !== ref.unidade) continue;
    let acc = bought.get(key);
    if (!acc) bought.set(key, (acc = [0, 0]));
    acc[0] += price * qty;
    acc[1] += qty;
  }
  if (!bought.size) return new Measured(0, ["Nenhum dos itens desta economia foi comprado no mês"], "notas de compra do mês");
  let rows: [number, string][] = [];
  for (const [key, [value, qty]] of bought) {
    const ref = base[key]!;
    const paid = value / qty;
    const floor: number = ref.piso || 0;
    const part = Math.max(0, (ref.preco - Math.max(paid, floor)) * qty);
    const text =
      `${clip(ref.descricao || key, 40)}: ${fmtG(qty)} ${ref.unidade} × (${brl(ref.preco)} → ${brl(paid)})` +
      (paid < floor ? `, conta até ${brl(floor)}` : "") +
      ` = ${brl(part)}`;
    rows.push([part, text]);
  }
  rows = sortBy(rows, (r) => -r[0]);
  const total = sum(rows.map((r) => r[0]));
  const lines = rows.slice(0, MAX_LINES).map((r) => r[1]);
  if (rows.length > MAX_LINES) lines.push(`… e mais ${rows.length - MAX_LINES} itens`);
  return done(total, lines, "notas de compra do mês");
}

function whole(group: Record<string, J>): Record<string, J> {
  const out: Record<string, J> = {};
  for (const [k, v] of Object.entries(group)) if (truthy(v.completo ?? true)) out[k] = v;
  return out;
}

/** Economia de uma competência para uma oportunidade implementada, ou null sem documento que a meça. */
export function measure(kind: string, baseline: J, evidence: J, month: Partial<Month>): Measured | null {
  const acquirers = whole(month.acquirers || {}); // extrato pela metade não mede nada
  if (kind === "mdr") {
    const found = find(acquirers, baseline.adquirente);
    if (found === null || !truthy(baseline.taxas)) return null;
    const [total, lines] = rates(found[1].modalidades || {}, baseline.taxas);
    return lines.length ? done(total, lines, `extrato da ${found[0]}`) : null;
  }
  if (kind === "troca_maquininha") return switchMeasure(baseline, evidence, acquirers, month.acquirers || {});
  if (kind === "aluguel_pos") {
    const found = find(acquirers, baseline.adquirente);
    if (found === null || !("aluguel_mensal" in baseline)) return null;
    const now = found[1].aluguel || 0;
    return done(baseline.aluguel_mensal - now, [`Aluguel: ${brl(baseline.aluguel_mensal)}/mês antes → ${brl(now)} no mês`], `extrato da ${found[0]}`);
  }
  if (kind === "antecipacao") {
    const found = find(acquirers, baseline.adquirente);
    if (found === null || !truthy(baseline.antecipacao_pct)) return null;
    const cr = credit(found[1].modalidades || {});
    if (cr <= 0) return null;
    const now = (found[1].antecipacao || 0) / cr * 100;
    const total = cr * (baseline.antecipacao_pct - now) / 100;
    return done(total, [`Antecipação: ${pct(baseline.antecipacao_pct)} → ${pct(now)} das vendas no crédito (${brl(cr)}) = ${brl(total)}`], `extrato da ${found[0]}`);
  }
  if (kind === "boleto") {
    const found = find(acquirers, baseline.adquirente);
    if (found === null || !truthy(baseline.custo_boleto)) return null;
    const slot = (found[1].modalidades || {}).boleto || {};
    const paid: number = slot.qtd || 0;
    if (paid <= 0) return null; // nenhum boleto pago por ali no mês (pode ter passado a emitir em outro lugar): vale a presunção
    const before: number = baseline.custo_boleto;
    const now = (slot.taxa || 0) / paid;
    const total = paid * (before - now);
    return done(total, [`Boletos pagos: ${paid} × (${brl(before)} → ${brl(now)}) = ${brl(total)}`], `extrato da ${found[0]}`);
  }
  if (kind === "preco_compra" || kind === "benchmark_compra") {
    return truthy(month.purchases) ? purchases(baseline, month.purchases!) : null;
  }
  if (kind === "tarifas") {
    const found = find(whole(month.bank || {}), baseline.banco);
    if (found === null || !("tarifas_mensais" in baseline)) return null;
    const now = found[1].tarifas || 0;
    return done(baseline.tarifas_mensais - now, [`Tarifas: ${brl(baseline.tarifas_mensais)}/mês antes → ${brl(now)} no mês`], `extrato do ${found[0]}`);
  }
  return null;
}
