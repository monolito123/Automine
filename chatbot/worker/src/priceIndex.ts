/**
 * Índice de preços de compra (itens de NF-e com código de barras) para a comparação anônima entre clientes.
 *
 * Cada análise refaz os preços do cliente a partir das notas de compra processadas; a análise dos outros clientes lê só
 * os preços recentes de quem continua com contrato. Os preços de um cliente encerrado saem do índice no encerramento.
 */
import type { J, PeerRow } from "./analysis/profile";
import { productKey, unitKey } from "./analysis/suppliers";
import { create, type Session } from "./db/orm";
import { ClientStatus, PricePoint, type Client } from "./models";
import { Refs } from "./references";
import { addDays, isValidDate, type DateStr } from "./timeutil";
import { clip, onlyDigits } from "./util";

const CHUNK = 90; // códigos por consulta (o SQLite do Durable Object aceita até 100 parâmetros)

function dateOf(value: unknown): DateStr | null {
  const d = String(value || "").slice(0, 10);
  return isValidDate(d) ? d : null;
}

/** Troca os preços guardados do cliente pelos das notas de compra atuais. */
export function storePoints(s: Session, client: Client, items: J[]): number {
  s.execRaw("price_points", "DELETE FROM price_points WHERE client_id = ?", client.id);
  let stored = 0;
  for (const item of items) {
    const key = productKey(item);
    const issued = dateOf(item.data);
    const qty = item.quantidade || 0;
    const price = item.valor_unitario || 0;
    if (!key.startsWith("gtin:") || issued === null || qty <= 0 || price <= 0) continue;
    s.add(
      create(PricePoint, {
        client_id: client.id,
        product: key,
        description: clip(item.descricao || "", 120),
        unit: unitKey(item.unidade),
        quantity: qty,
        unit_price: price,
        supplier_cnpj: clip(onlyDigits(item.fornecedor_cnpj || ""), 14) || null,
        supplier_name: clip(item.fornecedor || "", 120) || null,
        uf: client.uf,
        issued_on: issued,
      }),
    );
    stored += 1;
  }
  s.flush();
  return stored;
}

export function purgeClient(s: Session, clientId: number): number {
  const n = s.count(PricePoint, "client_id = ?", clientId);
  s.execRaw("price_points", "DELETE FROM price_points WHERE client_id = ?", clientId);
  return n;
}

/** Compras recentes de outras empresas para os produtos (com código de barras) que o cliente compra. */
export function peerPrices(s: Session, client: Client, items: J[], today: DateStr): Record<string, PeerRow[]> {
  const products = [...new Set(items.map(productKey).filter((k) => k.startsWith("gtin:")))].sort();
  if (!products.length) return {};
  const since = addDays(today, -Math.trunc(new Refs(s).call("fornecedores.benchmark_janela")));
  const out: Record<string, PeerRow[]> = {};
  for (let start = 0; start < products.length; start += CHUNK) {
    const chunk = products.slice(start, start + CHUNK);
    const rows = s.rows<PeerRow & { product: string }>(
      `SELECT p.product, p.client_id, p.unit, p.unit_price, p.quantity, p.supplier_cnpj, p.supplier_name, p.uf, p.issued_on
         FROM price_points p JOIN clients c ON c.id = p.client_id
        WHERE p.product IN (${chunk.map(() => "?").join(", ")}) AND p.client_id != ? AND p.issued_on >= ? AND c.status != ?
        ORDER BY p.id`,
      ...chunk,
      client.id,
      since,
      ClientStatus.TERMINATED,
    );
    for (const { product, ...row } of rows) (out[product] ??= []).push(row);
  }
  return out;
}
