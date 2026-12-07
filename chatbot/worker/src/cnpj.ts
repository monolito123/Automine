/** Consulta gratuita de CNPJ (BrasilAPI, com a ReceitaWS como reserva). Sem chave e sem custo. */
import { dateOf, isValidDate, type DateStr } from "./timeutil";
import { cleanCnpj } from "./util";

export interface CompanyInfo {
  cnpj: string;
  razao_social: string;
  nome_fantasia: string | null;
  cnae_codigo: string | null;
  cnae_descricao: string | null;
  municipio: string | null;
  uf: string | null;
  endereco: string | null;
  data_abertura: DateStr | null;
  situacao: string | null;
  regime: string; // simples | mei | presumido | real | desconhecido
  porte: string | null;
  raw: Record<string, unknown>;
}

export type CnpjLookup = (cnpj: string) => Promise<CompanyInfo | null>;

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function parseDate(value: unknown): DateStr | null {
  if (!value) return null;
  const s = String(value);
  if (isValidDate(s.slice(0, 10))) return s.slice(0, 10);
  const parts = s.split("/");
  if (parts.length === 3) {
    const [d, m, y] = parts.map((p) => Number.parseInt(p, 10));
    if (d && m && y) {
      const iso = dateOf(y, m, d);
      if (isValidDate(iso)) return iso;
    }
  }
  return null;
}

export function fromBrasilApi(cnpj: string, data: J): CompanyInfo {
  let regime = "desconhecido";
  if (data.opcao_pelo_mei) regime = "mei";
  else if (data.opcao_pelo_simples) regime = "simples";
  else {
    for (const item of (data.regime_tributario as J[] | undefined) ?? []) {
      const forma = String(item.forma_de_tributacao ?? "").toLowerCase();
      if (forma.includes("presumido")) regime = "presumido";
      else if (forma.includes("real")) regime = "real";
    }
  }
  const endereco = [
    `${data.descricao_tipo_de_logradouro ?? ""} ${data.logradouro ?? ""}`.trim(),
    data.numero,
    data.complemento,
    data.bairro,
    `${data.municipio ?? ""}/${data.uf ?? ""}`,
    data.cep,
  ]
    .filter((p) => p)
    .map(String)
    .join(", ");
  return {
    cnpj,
    razao_social: data.razao_social || "",
    nome_fantasia: data.nome_fantasia || null,
    cnae_codigo: String(data.cnae_fiscal || "") || null,
    cnae_descricao: data.cnae_fiscal_descricao ?? null,
    municipio: data.municipio ?? null,
    uf: data.uf ?? null,
    endereco: endereco || null,
    data_abertura: parseDate(data.data_inicio_atividade),
    situacao: data.descricao_situacao_cadastral ?? null,
    regime,
    porte: data.porte ?? null,
    raw: Object.fromEntries(["cnaes_secundarios", "qsa", "capital_social", "natureza_juridica"].map((k) => [k, data[k] ?? null])),
  };
}

export function fromReceitaWs(cnpj: string, data: J): CompanyInfo {
  const atividade: J = ((data.atividade_principal as J[] | undefined) ?? [{}])[0] ?? {};
  const simples = (data.simples ?? {}).optante;
  const mei = (data.simei ?? {}).optante;
  return {
    cnpj,
    razao_social: data.nome || "",
    nome_fantasia: data.fantasia || null,
    cnae_codigo: String(atividade.code ?? "").replace(/\D/g, "") || null,
    cnae_descricao: atividade.text ?? null,
    municipio: data.municipio ?? null,
    uf: data.uf ?? null,
    endereco: [data.logradouro, data.numero, data.bairro, data.municipio, data.uf].filter((p) => p).join(", ") || null,
    data_abertura: parseDate(data.abertura),
    situacao: data.situacao ?? null,
    regime: mei ? "mei" : simples ? "simples" : "desconhecido",
    porte: data.porte ?? null,
    raw: {},
  };
}

export async function lookupCnpj(cnpjText: string, timeoutMs = 15_000): Promise<CompanyInfo | null> {
  const cnpj = cleanCnpj(cnpjText);
  const sources: [string, (c: string, d: J) => CompanyInfo][] = [
    [`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, fromBrasilApi],
    [`https://receitaws.com.br/v1/cnpj/${cnpj}`, fromReceitaWs],
  ];
  for (const [url, parser] of sources) {
    let resp: Response;
    try {
      resp = await fetch(url, { headers: { "User-Agent": "automine-bot" }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      console.warn(`consulta de CNPJ falhou em ${new URL(url).host}: ${String(err)}`);
      continue;
    }
    if (resp.status === 200) {
      const data = (await resp.json()) as J;
      if (data.status === "ERROR") continue;
      return parser(cnpj, data);
    }
    if (resp.status === 404) return null;
  }
  return null;
}
