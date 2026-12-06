/**
 * Busca na web para a equipe (/pesquisar), pela API do Brave: a API de busca do Google fechou para novos clientes e
 * encerra em 1º/1/2027, e raspar a página de resultados do Google viola os termos de uso. É opcional: só funciona com
 * a chave em BRAVE_SEARCH_KEY (o plano do Brave dá um crédito mensal que cobre cerca de mil buscas e pede cartão).
 *
 * Os resultados vão só para a equipe. O preço de um concorrente só entra nas comparações com o cliente depois de
 * conferido na fonte e cadastrado (/oferta nova para maquininhas, /ref para valores de referência).
 */
import { clip } from "./util";

export const SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const TIMEOUT_MS = 15_000;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&nbsp;": " " };

/** Texto puro: o Brave marca os termos encontrados com <strong>. */
export function plainText(html: unknown): string {
  return String(html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39|#x27);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

export async function webSearch(fetcher: typeof fetch, key: string, query: string, count = 5): Promise<SearchResult[]> {
  const params = `q=${encodeURIComponent(clip(query, 300))}&count=${Math.min(Math.max(count, 1), 10)}&country=BR&safesearch=moderate`;
  const res = await fetcher(`${SEARCH_URL}?${params}`, {
    headers: { accept: "application/json", "x-subscription-token": key },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "chave da busca recusada" : `a busca respondeu ${res.status}`);
  const json = (await res.json()) as { web?: { results?: Record<string, unknown>[] } } | null;
  const out: SearchResult[] = [];
  for (const r of json?.web?.results ?? []) {
    const url = String(r.url ?? "");
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ title: clip(plainText(r.title), 120), url, snippet: clip(plainText(r.description), 240) });
    if (out.length >= count) break;
  }
  return out;
}
