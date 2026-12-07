/**
 * Comparação anônima de preços de compra entre os clientes da Automine.
 *
 * O mesmo produto (mesmo código de barras e mesma unidade) comprado por outras empresas atendidas mostra quanto o cliente
 * poderia pagar. A cláusula de dados do contrato só permite usar dados anonimizados e agregados, então:
 *
 * - só entram itens com código de barras (GTIN) válido — a descrição muda de fornecedor para fornecedor;
 * - cada empresa entra uma vez, com o seu preço médio no período (uma compra grande não pesa mais que as outras);
 * - o cliente vê só a mediana, e só quando há pelo menos `fornecedores.benchmark_minimo` outras empresas;
 * - fornecedor, preço e data de cada compra ficam com a equipe, que pede a cotação em nome do cliente, sem citar ninguém.
 *
 * Quando o item também está em “Comprar pelo melhor preço já praticado” (o cliente já pagou menos em outra compra), a
 * conta parte desse melhor preço: as duas economias se somam sem contar a mesma diferença duas vezes.
 */
import type { Refs } from "../references";
import { addDays } from "../timeutil";
import { brl, clip, fmtFixed, median, normalize, pyRound, sortBy, sum, truthy } from "../util";
import { finding, type Finding } from "./findings";
import type { J, PeerRow, Profile } from "./profile";
import { monthsSpan, productKey, unitKey } from "./suppliers";

const MAX_LINES = 8;
const MAX_SUPPLIERS = 3;

function perCompany(rows: PeerRow[]): number[] {
  const acc = new Map<number, [number, number]>();
  for (const r of rows) {
    let a = acc.get(r.client_id);
    if (!a) acc.set(r.client_id, (a = [0, 0]));
    a[0] += r.unit_price * r.quantity;
    a[1] += r.quantity;
  }
  return [...acc.values()].filter(([, qty]) => qty > 0).map(([value, qty]) => value / qty);
}

export interface PeerSummary {
  median: number;
  companies: number;
  region: string | null;
  cheapest: J[];
}

/** Mediana dos preços médios por empresa — da mesma UF quando há empresas suficientes, senão do país todo. */
export function peerSummary(rows: PeerRow[], uf: string | null, minCompanies: number): PeerSummary | null {
  const local = rows.filter((r) => uf && r.uf === uf);
  for (const [region, scope] of [[uf, local], [null, rows]] as [string | null, PeerRow[]][]) {
    const prices = perCompany(scope);
    if (prices.length < Math.max(minCompanies, 1)) continue;
    const cheapest: J[] = [];
    const seen = new Set<string>();
    for (const r of sortBy(scope, (x) => [x.unit_price, x.issued_on])) {
      const who = r.supplier_cnpj || normalize(r.supplier_name || "");
      if (seen.has(who)) continue;
      seen.add(who);
      cheapest.push({ fornecedor: r.supplier_name, cnpj: r.supplier_cnpj, preco: pyRound(r.unit_price, 4), data: r.issued_on });
      if (cheapest.length === MAX_SUPPLIERS) break;
    }
    return { median: median(prices), companies: prices.length, region, cheapest };
  }
  return null;
}

function qtyText(value: number): string {
  return value >= 10 ? fmtFixed(value, 0) : fmtFixed(value, 1).replace(".", ",");
}

export function analyze(profile: Profile, refs: Refs): Finding[] {
  const peers = profile.peer_prices || {};
  if (!truthy(peers)) return [];
  const window = Math.trunc(refs.call("fornecedores.benchmark_janela"));
  const since = addDays(profile.today, -window);
  const minCompanies = Math.trunc(refs.call("fornecedores.benchmark_minimo"));
  const gapMin = refs.call("fornecedores.benchmark_diferenca_minima");
  const gapMax = refs.call("fornecedores.benchmark_diferenca_maxima");
  const spreadMin = refs.call("fornecedores.dispersao_minima");
  const bought = (profile.purchase_items || []).filter((i) => (i.quantidade || 0) > 0 && (i.valor_unitario || 0) > 0 && truthy(i.data));
  const every = new Map<string, J[]>();
  for (const item of bought) {
    const key = productKey(item);
    const g = every.get(key);
    if (g) g.push(item);
    else every.set(key, [item]);
  }
  const recent = bought.filter((i) => i.data.slice(0, 10) >= since);
  if (!recent.length) return [];
  const coverage = monthsSpan(recent.map((i) => i.data)); // meses de notas de compra que o cliente mandou
  type Row = PeerSummary & { key: string; desc: string; unit: string; reference: number; own_best: boolean; monthly_qty: number; saving: number };
  let rows: Row[] = [];
  for (const [key, allItems] of every) {
    const items = allItems.filter((i) => i.data.slice(0, 10) >= since);
    if (!key.startsWith("gtin:") || !items.length) continue;
    const units = new Set(allItems.map((i) => unitKey(i.unidade)));
    if (units.size !== 1) continue; // o mesmo código em unidades diferentes: não dá para comparar com segurança
    const unit = [...units][0]!;
    const qty = sum(items.map((i) => i.quantidade));
    const avg = sum(items.map((i) => i.valor_unitario * i.quantidade)) / qty;
    // mesma regra de “Comprar pelo melhor preço já praticado” (todas as compras do item)
    const allQty = sum(allItems.map((i) => i.quantidade));
    const allAvg = sum(allItems.map((i) => i.valor_unitario * i.quantidade)) / allQty;
    const best = Math.min(...allItems.map((i) => i.valor_unitario));
    const ownBest = allItems.length >= 2 && (allAvg - best) / allAvg * 100 >= spreadMin;
    const reference = ownBest ? best : avg;
    const summary = peerSummary((peers[key] || []).filter((r) => r.unit === unit && r.issued_on >= since), profile.uf, minCompanies);
    if (summary === null) continue;
    const gap = (reference - summary.median) / reference * 100;
    if (!(gapMin <= gap && gap <= gapMax)) continue;
    const monthlyQty = qty / coverage;
    const saving = (reference - summary.median) * monthlyQty;
    if (saving < 1) continue;
    rows.push({ key, desc: items[items.length - 1]!.descricao || key, unit, reference, own_best: ownBest, monthly_qty: monthlyQty, saving, ...summary });
  }
  if (!rows.length) return [];
  rows = sortBy(rows, (r) => -r.saving);
  const total = sum(rows.map((r) => r.saving));
  const lines: string[] = [];
  for (const r of rows.slice(0, MAX_LINES)) {
    const where = r.region ? ` de ${r.region}` : " do país";
    lines.push(
      `${clip(r.desc, 40)} (${r.unit}): você paga ${brl(r.reference)}` +
        (r.own_best ? " (seu melhor preço)" : "") +
        ` · mediana de ${r.companies} empresas${where}: ${brl(r.median)} · ` +
        `${qtyText(r.monthly_qty)} ${r.unit}/mês → ${brl(r.saving)}/mês`,
    );
  }
  if (rows.length > MAX_LINES) lines.push(`… e mais ${rows.length - MAX_LINES} itens (${brl(sum(rows.slice(MAX_LINES).map((r) => r.saving)))}/mês)`);
  lines.push(
    "Comparação anônima entre empresas atendidas pela Automine: mesmo código de barras e mesma unidade, " +
      `compras dos últimos ${window} dias e só itens com pelo menos ${minCompanies} outras empresas. ` +
      "Ninguém é identificado.",
  );
  lines.push(`Quantidade por mês calculada sobre ${coverage} ${coverage === 1 ? "mês" : "meses"} de notas de compra.`);
  if (rows.some((r) => r.own_best)) {
    lines.push("Onde aparece “seu melhor preço”, a diferença até ele já está em “Comprar pelo melhor preço já praticado”; aqui entra só o que fica abaixo dele.");
  }
  const n = rows.length;
  const itens: Record<string, J> = {};
  for (const r of rows.slice(0, 60)) {
    itens[r.key] = { preco: pyRound(r.reference, 4), unidade: r.unit, descricao: clip(r.desc, 60), qtd_mes: pyRound(r.monthly_qty, 3) };
  }
  return [
    finding({
      front: "fornecedores",
      kind: "benchmark_compra",
      key: "fornecedores:benchmark",
      title: `Pagar o preço que outras empresas pagam (${n} ${n === 1 ? "item" : "itens"})`,
      description:
        "Outras empresas atendidas pela Automine compram os mesmos produtos (mesmo código de barras) por " +
        "menos. A equipe pede cotação aos fornecedores mais baratos em seu nome, sem citar ninguém, e " +
        "confirma os preços antes de você decidir.",
      monthly: pyRound(total, 2),
      confidence: "media",
      immediate: false,
      requires_human: true,
      calculation: lines,
      actions: [
        "A equipe pede cotação aos fornecedores mais baratos, em seu nome",
        "Você passa a comprar pelo novo preço e manda as notas por aqui: medimos a economia item a item",
      ],
      baseline: { itens },
      evidence: {
        benchmark: rows.slice(0, 30).map((r) => ({
          produto: r.key,
          descricao: clip(r.desc, 80),
          unidade: r.unit,
          referencia: pyRound(r.reference, 4),
          mediana: pyRound(r.median, 4),
          empresas: r.companies,
          regiao: r.region || "Brasil",
          economia: pyRound(r.saving, 2),
          mais_baratos: r.cheapest,
        })),
      },
    }),
  ];
}
