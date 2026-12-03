"""Índice de preços de compra (itens de NF-e com código de barras) para a comparação anônima entre clientes.

Cada análise refaz os preços do cliente a partir das notas de compra processadas; a análise dos outros clientes lê só
os preços recentes de quem continua com contrato. Os preços de um cliente encerrado saem do índice no encerramento.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta

from sqlalchemy import delete, select

from .analysis.benchmark import unit_key
from .analysis.suppliers import product_key
from .models import Client, ClientStatus, PricePoint
from .references import Refs
from .util import only_digits

CHUNK = 500  # códigos por consulta (limite de parâmetros do SQLite)


def _date(value) -> date | None:
    try:
        return date.fromisoformat(str(value or "")[:10])
    except ValueError:
        return None


def store_points(session, client: Client, items: list[dict]) -> int:
    """Troca os preços guardados do cliente pelos das notas de compra atuais."""
    session.execute(delete(PricePoint).where(PricePoint.client_id == client.id))
    stored = 0
    for item in items:
        key, issued = product_key(item), _date(item.get("data"))
        qty, price = item.get("quantidade") or 0.0, item.get("valor_unitario") or 0.0
        if not key.startswith("gtin:") or issued is None or qty <= 0 or price <= 0:
            continue
        session.add(PricePoint(
            client_id=client.id, product=key, description=(item.get("descricao") or "")[:120],
            unit=unit_key(item.get("unidade")), quantity=qty, unit_price=price,
            supplier_cnpj=only_digits(item.get("fornecedor_cnpj") or "")[:14] or None,
            supplier_name=(item.get("fornecedor") or "")[:120] or None, uf=client.uf, issued_on=issued,
        ))
        stored += 1
    session.flush()
    return stored


def purge_client(session, client_id: int) -> int:
    return session.execute(delete(PricePoint).where(PricePoint.client_id == client_id)).rowcount or 0


def peer_prices(session, client: Client, items: list[dict], today: date) -> dict[str, list[dict]]:
    """Compras recentes de outras empresas para os produtos (com código de barras) que o cliente compra."""
    products = sorted({k for k in (product_key(i) for i in items) if k.startswith("gtin:")})
    if not products:
        return {}
    since = today - timedelta(days=int(Refs(session)("fornecedores.benchmark_janela")))
    out: dict[str, list[dict]] = defaultdict(list)
    for start in range(0, len(products), CHUNK):
        q = (select(PricePoint).join(Client, Client.id == PricePoint.client_id)
             .where(PricePoint.product.in_(products[start:start + CHUNK]), PricePoint.client_id != client.id,
                    PricePoint.issued_on >= since, Client.status != ClientStatus.TERMINATED))
        for p in session.scalars(q):
            out[p.product].append({"client_id": p.client_id, "unit": p.unit, "unit_price": p.unit_price,
                                   "quantity": p.quantity, "supplier_cnpj": p.supplier_cnpj,
                                   "supplier_name": p.supplier_name, "uf": p.uf, "issued_on": p.issued_on})
    return dict(out)
