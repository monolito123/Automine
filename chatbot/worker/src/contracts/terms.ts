/**
 * Quadro-Resumo do contrato (os dados de cada cliente) e a impressão digital (hash) do conteúdo — igual à versão
 * Python, para que contratos emitidos por qualquer das duas versões tenham o mesmo código de conferência.
 */
import { commissionOn, PLANS, PROGRESSIVE, rateLabel } from "../analysis/commission";
import type { Settings } from "../config";
import { DEFAULT_REQUIREMENTS, initialChecklist, KINDS, REQUIREMENTS } from "../documents/kinds";
import { fmtDate, ymd, type DateStr } from "../timeutil";
import { brl, fmtCnpj, fmtCpf, fmtFixed, fmtPhone, sha256Hex } from "../util";
import { SECTIONS, VERSION } from "./clauses";

export const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
export const FRONT_LABELS = [
  "Tributário (Simples Nacional, guias, créditos e regime)",
  "Maquininhas, gateways e meios de pagamento",
  "Fornecedores, fretes e estoque",
  "Energia elétrica, água, telefonia e internet",
  "Tarifas e encargos bancários",
];

export interface Party {
  razao_social: string;
  cnpj: string;
  endereco: string;
  representante_nome: string;
  representante_cpf?: string;
  representante_cargo?: string;
  email: string;
  whatsapp?: string;
  site?: string;
}

export interface Terms {
  codigo: string;
  versao: string;
  data: string;
  data_extenso: string;
  cidade_assinatura: string;
  contratante: Party;
  automine: Party;
  automine_whatsapp: string;
  automine_assinado: boolean;
  plano: string;
  comissao_modo: string;
  comissao_texto: string;
  captura_meses: number;
  prazo_meses: number;
  dia_util_documentos: number;
  carencia_dias_uteis: number;
  prazo_aprovacao: number;
  alcada: string;
  prazo_contestacao: number;
  vencimento_dias: number;
  multa_referencia: string;
  multa_exemplo: string;
  foro: string;
  frentes: string[];
  exemplo_economia: string;
  exemplo_comissao: string;
  exemplo_liquido: string;
  exemplo_linha: string;
  diagnostico: { label: string; periodo: string; how_to: string }[];
  mensais: { label: string; quando: string }[];
  hash: string;
}

export interface ClientLike {
  cnpj: string;
  razao_social: string;
  endereco: string | null;
  regime: string;
  plan: string | null;
  commission_mode: string | null;
}

export interface ContactLike {
  wa_id: string;
  name: string | null;
  cpf: string | null;
  email: string | null;
}

export function longDate(d: DateStr): string {
  const [y, m, day] = ymd(d);
  return `${day} de ${MONTHS[m - 1]} de ${y}`;
}

/** json.dumps do Python (separadores ", " e ": ", sem escapar acentos), com ou sem chaves ordenadas. */
export function pyJson(value: unknown, sortKeys: boolean): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => pyJson(v, sortKeys)).join(", ")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as object).filter((k) => (value as Record<string, unknown>)[k] !== undefined);
    if (sortKeys) keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${pyJson((value as Record<string, unknown>)[k], sortKeys)}`).join(", ")}}`;
  }
  return JSON.stringify(String(value));
}

/** Impressão digital do conteúdo (termos + texto das cláusulas), independente do PDF gerado. */
export async function contentHash(t: Omit<Terms, "hash"> & { hash?: string }): Promise<string> {
  const data: Record<string, unknown> = { ...t };
  delete data.hash;
  return sha256Hex(pyJson(data, true) + pyJson(SECTIONS, false));
}

export async function buildTerms(
  settings: Settings,
  client: ClientLike,
  contact: ContactLike,
  code: string,
  today: DateStr,
  automineSigned = false,
): Promise<Terms> {
  const co = settings.company;
  const mode = client.commission_mode || "plano";
  const plan = (client.plan || "prata").toLowerCase();
  const info = PLANS[plan];
  if (!info) throw new Error(`plano desconhecido: ${plan}`);
  const example = 10_000.0;
  const fee = commissionOn(example, mode, plan);
  const t: Omit<Terms, "hash"> = {
    codigo: code,
    versao: VERSION,
    data: fmtDate(today),
    data_extenso: longDate(today),
    cidade_assinatura: co.cidade_foro.split("/")[0]!,
    contratante: {
      razao_social: client.razao_social,
      cnpj: fmtCnpj(client.cnpj),
      endereco: client.endereco || "",
      representante_nome: contact.name || "",
      representante_cpf: fmtCpf(contact.cpf),
      email: contact.email || "-",
      whatsapp: fmtPhone(contact.wa_id),
    },
    automine: {
      razao_social: co.razao_social,
      cnpj: co.cnpj ? fmtCnpj(co.cnpj) : "",
      endereco: co.endereco,
      representante_nome: co.representante_nome,
      representante_cargo: co.representante_cargo,
      email: co.email,
      site: co.site,
    },
    automine_whatsapp: fmtPhone(co.whatsapp),
    automine_assinado: automineSigned,
    plano: plan,
    comissao_modo: mode,
    comissao_texto: mode === "progressiva" ? rateLabel(mode, plan) : `${fmtFixed(info.taxa, 0)}% (plano ${info.nome})`,
    captura_meses: settings.capture_months,
    prazo_meses: 24,
    dia_util_documentos: settings.monthly_due_business_day,
    carencia_dias_uteis: settings.lock_grace_business_days,
    prazo_aprovacao: 5,
    alcada: brl(settings.approval_limit_brl),
    prazo_contestacao: 5,
    vencimento_dias: settings.invoice_due_days,
    multa_referencia: brl(settings.penalty_reference_brl),
    multa_exemplo: brl((settings.penalty_reference_brl * 60) / 90),
    foro: co.cidade_foro,
    frentes: FRONT_LABELS,
    exemplo_economia: brl(example),
    exemplo_comissao: brl(fee),
    exemplo_liquido: brl(example - fee),
    exemplo_linha: brl(commissionOn(1500.0, mode, plan)).replace("R$ ", ""),
    diagnostico: initialChecklist(client.regime).map(([k, periodo]) => ({ label: KINDS[k]!.label, periodo, how_to: KINDS[k]!.how_to })),
    mensais: Object.entries(REQUIREMENTS).map(([key, [label]]) => ({
      label,
      quando: (DEFAULT_REQUIREMENTS as readonly string[]).includes(key)
        ? "Sempre"
        : "Se a empresa tiver esse custo (passa a ser exigido após o primeiro envio)",
    })),
  };
  return { ...t, hash: await contentHash(t) };
}

/** Valores genéricos no lugar dos dados de cada cliente (página do site). */
export function pageTerms(settings: Settings): Record<string, string | number> {
  const co = settings.company;
  const rates = Object.values(PLANS).map((p) => `${fmtFixed(p.taxa, 0)}%`);
  const ratesText = `${rates.slice(0, -1).join(", ")} ou ${rates[rates.length - 1]}`;
  return {
    codigo: "AM-AAAA-NNNNNN",
    automine_whatsapp: fmtPhone(co.whatsapp),
    prazo_meses: 24,
    dia_util_documentos: settings.monthly_due_business_day,
    carencia_dias_uteis: settings.lock_grace_business_days,
    prazo_aprovacao: 5,
    alcada: brl(settings.approval_limit_brl),
    captura_meses: settings.capture_months,
    comissao_texto: `${ratesText} (conforme o plano Bronze, Prata ou Ouro escolhido)`,
    prazo_contestacao: 5,
    vencimento_dias: settings.invoice_due_days,
    multa_referencia: brl(settings.penalty_reference_brl),
    foro: co.cidade_foro,
  };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&#34;").replace(/'/g, "&#39;");
}

/** Preenche {{ t.campo }} (com escape de HTML, como o Jinja2 fazia). */
export function fillTemplate(template: string, t: Record<string, unknown>): string {
  return template.replace(/\{\{\s*t\.(\w+)\s*\}\}/g, (_m, key: string) => {
    const v = t[key];
    if (v === undefined) throw new Error(`campo do contrato ausente: ${key}`);
    return escapeHtml(String(v));
  });
}

export { PROGRESSIVE };
