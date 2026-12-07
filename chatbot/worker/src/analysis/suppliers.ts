/** Fornecedores (dispersão de preços nas notas de compra), frete e estoque parado. */
import type { Refs } from "../references";
import { brl, clip, minBy, normalize, pct, pyRound, sortBy, sum, truthy } from "../util";
import { finding, relevant, type Finding } from "./findings";
import type { J, Profile } from "./profile";

const STOP = new Set(["de", "da", "do", "das", "dos", "com", "para", "e", "c", "cx", "un", "und", "pct", "kg", "lt", "ml", "g"]);

export const UNITS: Record<string, string> = {
  un: "un", und: "un", unid: "un", unidade: "un", uni: "un", u: "un", pc: "pc", pca: "pc",
  peca: "pc", cx: "cx", caixa: "cx", kg: "kg", quilo: "kg", l: "l", lt: "l", litro: "l",
  pct: "pct", pacote: "pct", fd: "fd", fardo: "fd", dz: "dz", duzia: "dz", m: "m", mt: "m",
  metro: "m",
};

export function unitKey(unit: string | null | undefined): string {
  const u = normalize(unit || "").replace(/^[ .]+|[ .]+$/g, "");
  return clip(UNITS[u] ?? u, 12);
}

export function productKey(item: J): string {
  const gtin = String(item.gtin || "").replace(/\D/g, "");
  if ([8, 12, 13, 14].includes(gtin.length) && /[^0]/.test(gtin)) return `gtin:${gtin}`;
  const words = (normalize(item.descricao).match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w)).slice(0, 4);
  return `${item.ncm || ""}|${words.join(" ")}|${normalize(item.unidade)}`;
}

export function monthsSpan(dates: string[]): number {
  const comps = [...new Set(dates.filter(Boolean).map((d) => d.slice(0, 7)))].sort();
  if (!comps.length) return 1;
  const first = comps[0]!;
  const last = comps[comps.length - 1]!;
  return (Number(last.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(last.slice(5, 7)) - Number(first.slice(5, 7)) + 1;
}

export function analyzeSuppliers(profile: Profile, refs: Refs): Finding[] {
  const items = (profile.purchase_items || []).filter((i) => (i.quantidade || 0) > 0 && truthy(i.valor_unitario));
  if (items.length < 2) return [];
  const groups = new Map<string, J[]>();
  for (const item of items) {
    const key = productKey(item);
    const g = groups.get(key);
    if (g) g.push(item);
    else groups.set(key, [item]);
  }
  const minSpread = refs.call("fornecedores.dispersao_minima");
  type Row = { saving: number; desc: string; avg: number; best: J; spread: number; n: number; key: string; group: J[] };
  let rows: Row[] = [];
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const qty = sum(group.map((i) => i.quantidade));
    const avg = sum(group.map((i) => i.valor_unitario * i.quantidade)) / qty;
    const best = minBy(group, (i) => i.valor_unitario);
    const spread = avg ? (avg - best.valor_unitario) / avg * 100 : 0;
    if (spread < minSpread) continue;
    const months = monthsSpan(group.map((i) => i.data || ""));
    const saving = (avg - best.valor_unitario) * qty / months;
    const suppliers = new Set(group.map((i) => i.fornecedor || i.fornecedor_cnpj));
    rows.push({ saving, desc: group[0]!.descricao || key, avg, best, spread, n: suppliers.size, key, group });
  }
  const out: Finding[] = [];
  if (rows.length) {
    rows = sortBy(rows, (r) => r.saving, true);
    const total = sum(rows.map((r) => r.saving));
    const lines = rows
      .slice(0, 6)
      .map((r) => `${clip(r.desc, 40)}: média ${brl(r.avg)} x melhor ${brl(r.best.valor_unitario)} (${r.best.fornecedor || "fornecedor"}) → ${brl(r.saving)}/mês`);
    if (rows.length > 6) lines.push(`… e mais ${rows.length - 6} itens`);
    const itens: Record<string, J> = {};
    for (const r of rows.slice(0, 60)) {
      itens[r.key] = { preco: pyRound(r.avg, 4), piso: pyRound(r.best.valor_unitario, 4), unidade: unitKey(r.group[0]!.unidade), descricao: clip(r.desc, 60) };
    }
    out.push(
      finding({
        front: "fornecedores",
        kind: "preco_compra",
        key: "fornecedores:dispersao",
        title: `Comprar pelo melhor preço já praticado (${rows.length} itens)`,
        description:
          "O mesmo produto foi comprado por preços bem diferentes. Pagando sempre o melhor preço " +
          "que você mesmo já conseguiu, a economia é imediata.",
        monthly: pyRound(total, 2),
        confidence: "media",
        immediate: true,
        requires_human: true,
        calculation: lines,
        actions: ["Negociar com os fornecedores usando o menor preço como referência", "Concentrar as compras no fornecedor mais barato de cada item"],
        // por item: preço médio de antes e o melhor já pago (a economia medida vai do primeiro até o segundo)
        baseline: { itens },
      }),
    );
  }
  const freight = profile.purchase_freight || ({} as J);
  if (truthy(freight.total) && truthy(freight.frete)) {
    const share = freight.frete / freight.total * 100;
    const months = Math.max(1, freight.months || 1);
    if (share >= 5) {
      const saving = freight.frete / months * 0.15;
      out.push(
        finding({
          front: "fornecedores",
          kind: "frete",
          key: "fornecedores:frete",
          title: "Reduzir o frete pago nas compras",
          description: `O frete representa ${pct(share, 1)} do valor das suas compras.`,
          monthly: pyRound(saving, 2),
          confidence: "baixa",
          immediate: true,
          requires_human: true,
          calculation: [
            `Frete: ${brl(freight.frete / months)}/mês (${pct(share, 1)} das compras)`,
            "Renegociação (CIF, frete consolidado, transportadora própria) costuma cortar 15%",
          ],
          actions: ["Cotar transportadoras e negociar frete CIF com os maiores fornecedores"],
        }),
      );
    }
  }
  return out.filter(relevant);
}

export function analyzeStock(profile: Profile, refs: Refs): Finding[] {
  const stock = profile.stock || {};
  const items: J[] = stock.itens || [];
  const limit = refs.call("estoque.dias_parado");
  const stale = items.filter((i) => (i.dias_sem_venda || 0) >= limit && (i.valor || 0) > 0);
  if (!stale.length) return [];
  const value = sum(stale.map((i) => i.valor));
  const rate = refs.call("estoque.custo_manutencao_am");
  const monthly = value * rate / 100;
  if (monthly < 1) return [];
  return [
    finding({
      front: "estoque",
      kind: "estoque_parado",
      key: "estoque:parado",
      title: `Liberar caixa do estoque parado (${stale.length} itens)`,
      description: `${brl(value)} em mercadorias sem venda há mais de ${Math.trunc(limit)} dias custam dinheiro todo mês.`,
      monthly: pyRound(monthly, 2),
      confidence: "baixa",
      immediate: true,
      requires_human: true,
      calculation: [`Estoque parado: ${brl(value)}`, `Custo de manutenção: ${pct(rate)} a.m. = ${brl(monthly)}/mês`],
      actions: ["Promoção ou devolução negociada dos itens parados", "Ajustar o ponto de pedido dos itens de baixo giro"],
    }),
  ];
}

export function analyze(profile: Profile, refs: Refs): Finding[] {
  return [...analyzeSuppliers(profile, refs), ...analyzeStock(profile, refs)];
}
