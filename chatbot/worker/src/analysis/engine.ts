/** Junta os dados extraídos dos documentos num perfil do cliente e roda todas as análises. */
import { create, type Session } from "../db/orm";
import { Document, nextCode, Opportunity, OpportunityStatus, type Client } from "../models";
import { offersForAnalysis } from "../offerCatalog";
import * as priceIndex from "../priceIndex";
import { Refs } from "../references";
import { lastDayOfMonth, localDate, pad2, today as localToday, type DateStr } from "../timeutil";
import { compareKeys, or, pyRound, sortBy, sum, truthy } from "../util";
import * as banking from "./banking";
import * as benchmark from "./benchmark";
import type { Finding } from "./findings";
import * as payments from "./payments";
import type { Acquirer, BankData, J, Modality, Profile } from "./profile";
import * as suppliers from "./suppliers";
import * as tax from "./tax";
import * as utilities from "./utilities";

export const ANALYZERS: ((profile: Profile, refs: Refs) => Finding[])[] = [
  tax.analyze,
  payments.analyze,
  suppliers.analyze,
  benchmark.analyze,
  utilities.analyze,
  banking.analyze,
];

function mergeModalities(target: Record<string, Modality>, source: Record<string, J> | null | undefined): void {
  for (const [bucket, values] of Object.entries(source || {})) {
    const slot = (target[bucket] ??= { bruto: 0, taxa: 0, qtd: 0 });
    for (const k of ["bruto", "taxa", "qtd"] as const) slot[k] += values[k] || 0;
  }
}

/**
 * Partes de um extrato de maquininha ou gateway: vendas presenciais e online contam como adquirentes separadas
 * (`tables.parseAcquirerStatement`). Extrato lido antes da separação por canal tem uma parte só.
 */
export function statementParts(x: J): J[] {
  const online = x.online;
  if (!truthy(online)) return [x];
  const { online: _omit, ...rest } = x;
  return [rest, online];
}

function processedDocs(s: Session, client: Client): Document[] {
  return s.all(Document, "client_id = ? AND status = 'processado' ORDER BY id", client.id);
}

export function buildProfile(s: Session, client: Client, today: DateStr | null = null): Profile {
  const docs = processedDocs(s, client);
  const day = today || localToday();
  const profile: Profile = {
    today: day,
    regime: client.regime,
    cnae: client.cnae_codigo,
    uf: client.uf,
    opened: client.data_abertura,
    tax: { pgdas: {}, payments: [], payroll: {}, revenue: {} },
    sales_items: [],
    purchase_items: [],
    purchase_freight: { frete: 0, total: 0, months: 0 },
    payments: { acquirers: {}, contracted: {} },
    energy: [],
    water: [],
    telecom: [],
    bank: {},
    stock: {},
    offers: [],
    peer_prices: {},
  };
  const bills: Record<string, Record<string, J>> = { conta_energia: {}, conta_agua: {}, conta_telecom: {} };
  const purchaseMonths = new Set<string>();
  const dated = new Map<string, { name: string; comp: string; pieces: Part[] }>(); // (maquininha, competência) -> pedaços do mês
  const undated = new Map<string, J[]>(); // extratos sem datas (PDF resumido, leitura por IA)
  const anticipationRate: Record<string, number> = {}; // taxa de antecipação contratada (% a.m.)
  const channels: Record<string, { canal: string; misto: boolean }> = {}; // maquininha -> canal
  for (const doc of docs) {
    const x: J = doc.extracted || {};
    const kind = doc.kind;
    if (kind === "pgdas" && truthy(x.competencia)) {
      profile.tax.pgdas[x.competencia] = x;
      if (truthy(x.rpa)) profile.tax.revenue[x.competencia] = x.rpa;
    } else if (kind === "das" || kind === "darf") {
      profile.tax.payments.push({ ...x, tipo: kind, doc_id: doc.id });
    } else if (kind === "folha" && truthy(x.competencia)) {
      profile.tax.payroll[x.competencia] = x;
    } else if (kind === "faturamento" && truthy(x.competencia) && truthy(x.receita)) {
      if (!(x.competencia in profile.tax.revenue)) profile.tax.revenue[x.competencia] = x.receita;
    } else if (kind === "nfe") {
      const emitente: J = x.emitente || {};
      const items = (x.itens || []).map((i: J) => ({
        ...i,
        data: x.data ?? null,
        competencia: (x.data || "").slice(0, 7),
        fornecedor: emitente.nome ?? null,
        fornecedor_cnpj: emitente.cnpj ?? null,
      }));
      if (x.tipo === "saida") profile.sales_items.push(...items);
      else {
        profile.purchase_items.push(...items);
        profile.purchase_freight.frete += x.frete || 0;
        profile.purchase_freight.total += x.valor_total || 0;
        if (truthy(x.data)) purchaseMonths.add(x.data.slice(0, 7));
      }
    } else if (kind === "extrato_maquininha") {
      for (const part of statementParts(x)) {
        const name: string = part.adquirente || "Maquininha";
        const seen = (channels[name] ??= { canal: part.canal || "presencial", misto: false });
        seen.misto = seen.misto || truthy(part.misto);
        const per = perMonth(part, received(doc));
        if (truthy(per)) {
          for (const [comp, data] of Object.entries(per!)) {
            const id = `${name}\u0000${comp}`;
            let slot = dated.get(id);
            if (!slot) dated.set(id, (slot = { name, comp, pieces: [] }));
            slot.pieces.push(makePart(doc, data));
          }
        } else {
          const list = undated.get(name);
          if (list) list.push(part);
          else undated.set(name, [part]);
        }
      }
    } else if (kind === "taxas_contratadas" && (truthy(x.taxas) || truthy(x.antecipacao_am))) {
      const name: string = x.adquirente || "Maquininha";
      Object.assign((profile.payments.contracted[name] ??= {}), x.taxas || {});
      if (truthy(x.antecipacao_am)) anticipationRate[name] = x.antecipacao_am;
    } else if (kind === "conta_energia" || kind === "conta_agua" || kind === "conta_telecom") {
      bills[kind]![x.competencia || `doc${doc.id}`] = x;
    } else if (kind === "extrato_bancario") {
      const bank: BankData = (profile.bank[x.banco || "Banco"] ??= { months: 0, tarifas: 0, juros: 0, itens: {} });
      bank.months += x.months || 1;
      bank.tarifas += x.tarifas || 0;
      bank.juros += x.juros || 0;
      for (const [desc, value] of Object.entries((x.itens || {}) as Record<string, number>)) bank.itens[desc] = (bank.itens[desc] ?? 0) + value;
    } else if (kind === "estoque") {
      profile.stock = x;
    }
  }
  profile.energy = Object.values(bills.conta_energia!);
  profile.water = Object.values(bills.conta_agua!);
  profile.telecom = Object.values(bills.conta_telecom!);
  profile.purchase_freight.months = purchaseMonths.size;
  // taxas contratadas informadas pela equipe (/taxas) têm prioridade
  for (const [name, rates] of Object.entries((client.profile.taxas_contratadas || {}) as Record<string, Record<string, number>>)) {
    Object.assign((profile.payments.contracted[name] ??= {}), rates);
  }
  Object.assign(anticipationRate, (client.profile || {}).antecipacao_contratada || {});
  profile.payments.acquirers = acquirers(dated, undated, anticipationRate);
  for (const [name, acq] of Object.entries(profile.payments.acquirers)) {
    Object.assign(acq, channels[name] || { canal: "presencial", misto: false });
  }
  profile.payments.prazo_recebimento = (client.profile || {}).prazo_recebimento ?? null;
  profile.offers = truthy(profile.payments.acquirers) ? offersForAnalysis(s, profile.today) : [];
  profile.peer_prices = priceIndex.peerPrices(s, client, profile.purchase_items, profile.today);
  return profile;
}

export const COVERAGE_SLACK = 5; // dias de folga no começo e no fim do mês (loja fechada no feriado, primeira venda no dia 3...)

function monthLength(comp: string): number {
  return lastDayOfMonth(Number(comp.slice(0, 4)), Number(comp.slice(5, 7)));
}

/** O mês inteiro está no extrato: movimento até o dia 6 e a partir de 5 dias antes do fim. */
export function complete(comp: string, days: number[] | null): boolean {
  if (!days || !days.length) return false;
  const last = monthLength(comp);
  return days[0]! <= 1 + COVERAGE_SLACK && days[1]! >= last - COVERAGE_SLACK;
}

export interface Part {
  dias: [number, number];
  janela: [number, number];
  meio: boolean;
  ordem: number;
  dados: J;
}

/**
 * Extratos do mesmo mês que se sobrepõem (o período mandado de novo, completo ou corrigido) contam uma vez só:
 * fica o que cobre mais dias e, no empate, o mais recente. Partes sem sobreposição (1ª e 2ª quinzena) se somam.
 */
export function withoutOverlap(parts: Part[]): Part[] {
  const taken: Part[] = [];
  for (const part of sortBy(parts, (p) => [-(p.dias[1] - p.dias[0]), -p.ordem])) {
    if (taken.every((t) => part.dias[1] < t.dias[0] || part.dias[0] > t.dias[1])) taken.push(part);
  }
  return taken;
}

function received(doc: Document): DateStr | null {
  return doc.created_at ? localDate(doc.created_at) : null;
}

/**
 * Fatias por competência de um extrato; null se ele não tem datas (PDF resumido, leitura por IA).
 *
 * Cada fatia traz `dias` (do primeiro ao último dia com venda) e `janela` (os dias que o arquivo cobre). Os meses
 * do meio de um extrato de vários meses estão inteiros nele. No primeiro mês, o período exportado começa na primeira
 * venda (ex.: "últimos 90 dias"). No último, vai até o fim do mês se o arquivo chegou depois que o mês acabou: faltar
 * venda no fim de um mês passado é loja sem movimento, não extrato cortado. Pelo mesmo motivo, um mês passado mandado
 * sozinho conta inteiro.
 */
export function perMonth(x: J, receivedOn: DateStr | null = null): Record<string, J> | null {
  let per: Record<string, J> | null | undefined = x.por_mes;
  const start: string = x.periodo_inicio || "";
  const end: string = x.periodo_fim || "";
  if ((per === null || per === undefined) && start && start.slice(0, 7) === end.slice(0, 7)) {
    per = { [start.slice(0, 7)]: { ...x, dias: [Number.parseInt(start.slice(8, 10), 10), Number.parseInt(end.slice(8, 10), 10)] } };
  }
  if (!truthy(per)) return null;
  const comps = Object.keys(per!).sort();
  const out: Record<string, J> = {};
  comps.forEach((comp, i) => {
    const days = [...(or(per![comp]!.dias, null) || [1, monthLength(comp)])];
    const last = monthLength(comp);
    const past = receivedOn !== null && receivedOn > `${comp}-${pad2(last)}`;
    const alone = comps.length === 1;
    const window = [i > 0 || (alone && past) ? 1 : days[0], i < comps.length - 1 || past ? last : days[1]];
    out[comp] = { ...per![comp], dias: days, janela: window, meio: 0 < i && i < comps.length - 1 };
  });
  return out;
}

function makePart(doc: Document, data: J): Part {
  return { dias: data.dias, janela: or(data.janela, data.dias), meio: truthy(data.meio), ordem: doc.id, dados: data };
}

function coveredDays(spans: number[][]): number {
  let total = 0;
  let current: [number, number] | null = null;
  for (const [a, b] of sortBy(spans, (x) => x)) {
    if (current !== null && a! <= current[1] + 1) {
      current[1] = Math.max(current[1], b!);
      continue;
    }
    if (current !== null) total += current[1] - current[0] + 1;
    current = [a!, b!];
  }
  return total + (current !== null ? current[1] - current[0] + 1 : 0);
}

/** Junta os pedaços de um mês sem contar sobreposição e diz se cobrem o mês inteiro (e que fração dele). */
function combine(comp: string, group: string, pieces: Part[]): J {
  const kept = withoutOverlap(pieces);
  let slot: J;
  if (group === "acquirers") {
    slot = { modalidades: {}, antecipacao: 0, aluguel: 0 };
    for (const p of kept) {
      mergeModalities(slot.modalidades, p.dados.modalidades);
      slot.antecipacao += p.dados.antecipacao || 0;
      slot.aluguel += p.dados.aluguel || 0;
    }
  } else {
    slot = { tarifas: sum(kept.map((p) => p.dados.tarifas || 0)), juros: sum(kept.map((p) => p.dados.juros || 0)) };
  }
  const spans = kept.map((p) => p.dias).sort((a, b) => compareKeys(a, b));
  const days = [spans[0]![0], Math.max(...spans.map((sp) => sp[1]))];
  // pedaços sem sobreposição só fecham o mês se não deixarem buraco grande entre eles
  let holes = false;
  for (let i = 0; i + 1 < spans.length; i++) if (spans[i + 1]![0] - spans[i]![1] > 1 + COVERAGE_SLACK) holes = true;
  // "completo" (para medir) exige vendas do começo ao fim do mês, ou o mês no meio de um extrato de vários meses;
  // "cobertura" (para as médias do diagnóstico) usa a janela do arquivo
  const isComplete = (complete(comp, days) && !holes) || kept.some((p) => p.meio);
  const window = coveredDays(kept.map((p) => or(p.janela, p.dias))) / monthLength(comp);
  Object.assign(slot, { dias: days, completo: isComplete, cobertura: isComplete ? 1.0 : pyRound(Math.min(1, window), 4) });
  return slot;
}

function newAcquirer(rate: number | undefined): Acquirer {
  return {
    months: 0,
    modalidades: {},
    antecipacao: 0,
    aluguel: 0,
    aluguel_mensal: null,
    antecipacao_taxa_am: rate ?? null,
    periodo: null,
    meses: {},
  };
}

/**
 * Retrato de cada maquininha para o diagnóstico: totais sem contar duas vezes o mesmo período.
 *
 * `months` é quanto de vendas os extratos cobrem: mês inteiro vale 1, mês pela metade vale a fração coberta. As
 * médias mensais de vendas, taxas e antecipação dividem por ele. O aluguel, cobrado uma vez por mês, tem a média
 * própria (`aluguel_mensal`). Um resumo sem datas da mesma maquininha é deixado de lado: não dá para saber se
 * repete o período de um extrato com datas.
 */
function acquirers(
  dated: Map<string, { name: string; comp: string; pieces: Part[] }>,
  undated: Map<string, J[]>,
  anticipationRate: Record<string, number>,
): Record<string, Acquirer> {
  const out: Record<string, Acquirer> = {};
  const get = (name: string): Acquirer => (out[name] ??= newAcquirer(anticipationRate[name]));
  for (const { name, comp, pieces } of sortBy(dated.values(), (d) => [d.name, d.comp])) {
    const slot = combine(comp, "acquirers", pieces);
    const acq = get(name);
    acq.months += slot.cobertura;
    mergeModalities(acq.modalidades, slot.modalidades);
    acq.antecipacao += slot.antecipacao;
    acq.aluguel += slot.aluguel;
    acq.meses[comp] = { aluguel: slot.aluguel, completo: slot.completo, cobertura: slot.cobertura };
    const start = `${comp}-${pad2(slot.dias[0])}`;
    const end = `${comp}-${pad2(slot.dias[1])}`;
    acq.periodo = [(acq.periodo || [start])[0]!, end]; // competências em ordem
  }
  for (const acq of Object.values(out)) {
    const months = Object.values(acq.meses);
    const wholeMonths = months.filter((m) => m.cobertura >= 1).map((m) => m.aluguel);
    const rents = wholeMonths.length ? wholeMonths : months.map((m) => m.aluguel);
    acq.aluguel_mensal = pyRound(sum(rents) / rents.length, 2);
    acq.months = pyRound(acq.months, 4);
  }
  for (const [name, docs] of undated) {
    if (name in out) continue;
    const acq = get(name);
    for (const x of docs) {
      acq.months += x.months || 1;
      mergeModalities(acq.modalidades, x.modalidades);
      acq.antecipacao += x.antecipacao || 0;
      acq.aluguel += x.aluguel || 0;
    }
  }
  return out;
}

/**
 * Documentos processados do cliente, competência por competência, para medir a economia realizada.
 *
 * Extrato que não cobre o mês inteiro fica marcado `completo: false` (a medição não usa mês pela metade).
 */
export function buildMonths(s: Session, client: Client): Record<string, { acquirers: Record<string, J>; purchases: J[]; bank: Record<string, J> }> {
  const months: Record<string, { acquirers: Record<string, J>; purchases: J[]; bank: Record<string, J> }> = {};
  const month = (comp: string) => (months[comp] ??= { acquirers: {}, purchases: [], bank: {} });
  const parts = new Map<string, { comp: string; group: "acquirers" | "bank"; name: string; pieces: Part[] }>();
  const add = (comp: string, group: "acquirers" | "bank", name: string, part: Part) => {
    const id = `${comp}\u0000${group}\u0000${name}`;
    let slot = parts.get(id);
    if (!slot) parts.set(id, (slot = { comp, group, name, pieces: [] }));
    slot.pieces.push(part);
  };
  for (const doc of processedDocs(s, client)) {
    const x: J = doc.extracted || {};
    if (doc.kind === "extrato_maquininha") {
      for (const part of statementParts(x)) {
        for (const [comp, data] of Object.entries(perMonth(part, received(doc)) || {})) add(comp, "acquirers", part.adquirente || "Maquininha", makePart(doc, data));
      }
    } else if (doc.kind === "nfe" && x.tipo !== "saida" && truthy(x.data)) {
      month(x.data.slice(0, 7)).purchases.push(...(x.itens || []).map((i: J) => ({ ...i, data: x.data })));
    } else if (doc.kind === "extrato_bancario") {
      for (const [comp, data] of Object.entries(perMonth(x, received(doc)) || {})) add(comp, "bank", x.banco || "Banco", makePart(doc, data));
    }
  }
  for (const { comp, group, name, pieces } of parts.values()) month(comp)[group][name] = combine(comp, group, pieces);
  return months;
}

export function findOpportunities(profile: Profile, refs: Refs): Finding[] {
  const findings: Finding[] = [];
  for (const analyzer of ANALYZERS) findings.push(...analyzer(profile, refs));
  return findings;
}

function significant(old: number, now: number): boolean {
  return Math.abs(old - now) > Math.max(10, Math.abs(old) * 0.1);
}

/** Atualiza as oportunidades do cliente. Devolve [(oportunidade, 'nova'|'atualizada')]. */
export function runAnalysis(s: Session, client: Client, today: DateStr | null = null): [Opportunity, "nova" | "atualizada"][] {
  const refs = new Refs(s);
  const profile = buildProfile(s, client, today);
  priceIndex.storePoints(s, client, profile.purchase_items); // entra na comparação dos outros clientes
  const findings = findOpportunities(profile, refs);
  const existing = new Map(s.all(Opportunity, "client_id = ?", client.id).map((o) => [o.dedupe_key, o]));
  const changes: [Opportunity, "nova" | "atualizada"][] = [];
  for (const f of findings) {
    const opp = existing.get(f.key);
    const fields = {
      front: f.front,
      kind: f.kind,
      title: f.title,
      description: f.description,
      calculation: f.calculation,
      monthly_saving: f.monthly,
      one_off_saving: f.one_off,
      confidence: f.confidence,
      immediate: f.immediate,
      requires_human: f.requires_human,
      baseline: f.baseline,
      evidence: { ...f.evidence, actions: f.actions },
    };
    if (opp === undefined) {
      const created = create(Opportunity, {
        code: nextCode(s, "opportunity", "OP-"),
        client_id: client.id,
        dedupe_key: f.key,
        status: OpportunityStatus.ESTIMATED,
        ...fields,
      });
      s.add(created);
      changes.push([created, "nova"]);
    } else if (opp.status === OpportunityStatus.ESTIMATED || opp.status === OpportunityStatus.IN_VALIDATION) {
      const changed = significant(opp.monthly_saving, f.monthly) || significant(opp.one_off_saving, f.one_off);
      Object.assign(opp, fields);
      if (changed) changes.push([opp, "atualizada"]);
    }
  }
  s.flush();
  return changes;
}
