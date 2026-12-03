"""Planilhas (CSV/XLSX) e OFX: extratos de maquininha, extratos bancários, estoque e vendas.

Cada adquirente exporta num layout diferente; aqui as colunas são reconhecidas pelo nome
(data, valor bruto, taxa, líquido, modalidade, parcelas...), o que cobre Stone, Cielo, Rede,
Getnet, PagBank, Mercado Pago, SumUp, InfinitePay, Ton e afins sem código específico por marca.
"""
from __future__ import annotations

import csv
import io
import re
from datetime import date, datetime, timedelta

from ..util import normalize, parse_number

ACQUIRERS = {
    "stone": "Stone", "cielo": "Cielo", "rede": "Rede", "getnet": "Getnet", "pagseguro": "PagBank",
    "pagbank": "PagBank", "mercado pago": "Mercado Pago", "mercadopago": "Mercado Pago", "sumup": "SumUp",
    "infinitepay": "InfinitePay", "infinite pay": "InfinitePay", " ton ": "Ton", "safrapay": "SafraPay",
    "sicredi": "Sicredi", "vero": "Vero", "bin ": "Bin", "c6 pay": "C6 Pay", "picpay": "PicPay",
    "asaas": "Asaas", "pagar.me": "Pagar.me", "pagarme": "Pagar.me", "iugu": "Iugu", "cora": "Cora",
}
BANKS = {
    "itau": "Itaú", "bradesco": "Bradesco", "santander": "Santander", "banco do brasil": "Banco do Brasil",
    "caixa": "Caixa", "sicoob": "Sicoob", "sicredi": "Sicredi", "inter": "Inter", "nubank": "Nubank",
    "c6": "C6 Bank", "btg": "BTG", "safra": "Safra", "banrisul": "Banrisul", "cora": "Cora",
    "mercado pago": "Mercado Pago", "pagbank": "PagBank", "stone": "Stone", "original": "Original",
}

COLUMNS = {
    "data": ("data da venda", "data venda", "data da transacao", "data transacao", "data/hora", "data e hora",
             "data", "dt venda", "data do lancamento", "data lancamento", "data de lancamento"),
    "bruto": ("valor bruto", "valor da venda", "valor venda", "valor original", "bruto", "valor total da venda",
              "valor da transacao", "valor transacao", "valor total", "valor"),
    "liquido": ("valor liquido", "liquido", "valor a receber", "valor recebido", "valor liquido da venda"),
    "taxa": ("valor da taxa", "valor taxa", "taxa (r$)", "taxas", "taxa", "mdr", "valor do desconto", "desconto",
             "tarifa", "custo", "valor mdr"),
    "taxa_pct": ("taxa (%)", "% taxa", "taxa percentual", "mdr (%)", "taxa %"),
    "modalidade": ("forma de pagamento", "meio de pagamento", "tipo de pagamento", "modalidade", "tipo de venda",
                   "produto", "tipo", "plano", "forma pagamento", "tipo de transacao"),
    "parcelas": ("qtd parcelas", "quantidade de parcelas", "numero de parcelas", "parcelas", "qtd. parcelas", "parcela"),
    "status": ("status", "situacao", "status da venda"),
    "descricao": ("descricao", "historico", "lancamento", "memo", "detalhe", "descricao do lancamento"),
    "produto": ("produto", "descricao do produto", "item", "nome do produto", "descricao"),
    "quantidade": ("quantidade", "qtd", "saldo", "estoque", "qtde", "saldo em estoque", "quantidade em estoque"),
    "custo": ("custo unitario", "custo medio", "preco de custo", "custo", "valor unitario"),
    "valor_estoque": ("valor total", "valor em estoque", "total", "valor"),
    "ultima_venda": ("ultima venda", "data ultima venda", "data da ultima venda", "ult. venda"),
    "dias_sem_venda": ("dias sem venda", "dias parado", "dias sem movimento", "dias sem giro"),
}
FEE_WORDS = ("tarifa", "tar ", "tar.", "pacote", "cesta", "manutencao", "mensalidade", "anuidade", "taxa", "emissao boleto",
             "liquidacao boleto", "cobranca", "ted ", "doc ", "saque", "extrato", "talao", "servicos")
INTEREST_WORDS = ("juros", "encargos", "iof", "cheque especial", "limite", "mora")
REJECT_STATUS = ("cancel", "estorn", "negad", "recusad", "chargeback", "desfeit")


def detect_brand(text: str, table: dict[str, str]) -> str | None:
    t = f" {normalize(text)} "
    for key, name in table.items():
        if key in t:
            return name
    return None


def read_rows(data: bytes, filename: str) -> list[list[str]]:
    name = filename.lower()
    if name.endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        rows: list[list[str]] = []
        for ws in wb.worksheets[:3]:
            for row in ws.iter_rows(values_only=True):
                rows.append(["" if v is None else (v.isoformat() if isinstance(v, (datetime, date)) else str(v)) for v in row])
                if len(rows) > 50_000:
                    break
        return rows
    text = None
    for enc in ("utf-8-sig", "latin-1"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    text = text or ""
    sample = text[:5000]
    delimiter = ";" if sample.count(";") > sample.count(",") else ","
    try:
        delimiter = csv.Sniffer().sniff(sample, delimiters=";,\t|").delimiter
    except csv.Error:
        pass
    return [row for row in csv.reader(io.StringIO(text), delimiter=delimiter)][:50_000]


def _header_index(rows: list[list[str]], fields: tuple[str, ...]) -> tuple[int, dict[str, int]] | None:
    best: tuple[int, dict[str, int]] | None = None
    for i, row in enumerate(rows[:40]):
        names = [normalize(c) for c in row]
        mapping: dict[str, int] = {}
        for field in fields:
            for alias in COLUMNS[field]:
                hit = next((j for j, n in enumerate(names) if n == alias and j not in mapping.values()), None)
                if hit is None:
                    hit = next((j for j, n in enumerate(names) if alias in n and j not in mapping.values()), None)
                if hit is not None:
                    mapping[field] = hit
                    break
        if len(mapping) >= 2 and (best is None or len(mapping) > len(best[1])):
            best = (i, mapping)
    return best


def parse_date(value: str) -> date | None:
    value = (value or "").strip()
    if not value:
        return None
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", value)
    if m:
        return date(int(m[1]), int(m[2]), int(m[3]))
    m = re.search(r"(\d{1,2})/(\d{1,2})/(\d{2,4})", value)
    if m:
        year = int(m[3]) + (2000 if len(m[3]) == 2 else 0)
        try:
            return date(year, int(m[2]), int(m[1]))
        except ValueError:
            return None
    try:
        serial = float(value)
        if 30000 < serial < 80000:  # data serial do Excel
            return date(1899, 12, 30) + timedelta(days=int(serial))
    except ValueError:
        pass
    return None


def bucket_for(modality: str, installments: int | None) -> str | None:
    m = normalize(modality)
    if "pix" in m:
        return "pix"
    if any(w in m for w in ("voucher", "vale", "alelo", "sodexo", "pluxee", "ticket", "vr ", "flash", "caju")):
        return "voucher"
    if "antecip" in m or "aluguel" in m:
        return None
    if "debito" in m or "debit" in m:
        return "debito"
    if "credit" in m or "parcel" in m or "credito" in m:
        n = installments
        found = re.search(r"(\d{1,2})\s*x", m)
        if n is None and found:
            n = int(found[1])
        if n is None:
            n = 2 if "parcel" in m else 1
        return "credito_vista" if n <= 1 else "credito_2a6" if n <= 6 else "credito_7a12"
    return None


def parse_acquirer_statement(rows: list[list[str]], hint_text: str = "") -> dict | None:
    found = _header_index(rows, ("data", "bruto", "liquido", "taxa", "taxa_pct", "modalidade", "parcelas", "status", "descricao"))
    if not found:
        return None
    start, col = found
    if "bruto" not in col or ("modalidade" not in col and "descricao" not in col):
        return None
    mods: dict[str, dict] = {}
    dates: list[date] = []
    antecip = aluguel = 0.0
    counted = 0
    by_month: dict[str, dict] = {}  # o mesmo, por competência (para medir a economia mês a mês)

    def month(d: date | None) -> dict | None:
        if d is None:
            return None
        slot = by_month.setdefault(f"{d.year:04d}-{d.month:02d}",
                                   {"modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0, "dias": [d.day, d.day]})
        slot["dias"] = [min(slot["dias"][0], d.day), max(slot["dias"][1], d.day)]
        return slot

    for row in rows[start + 1:]:
        get = lambda f: row[col[f]] if f in col and col[f] < len(row) else ""  # noqa: E731
        status = normalize(get("status"))
        if status and any(w in status for w in REJECT_STATUS):
            continue
        gross = parse_number(get("bruto"))
        if gross is None:
            continue
        gross = abs(gross)
        fee = parse_number(get("taxa"))
        if fee is None and "liquido" in col:
            net = parse_number(get("liquido"))
            fee = gross - abs(net) if net is not None else None
        if fee is None and "taxa_pct" in col:
            p = parse_number(get("taxa_pct"))
            fee = gross * p / 100 if p is not None else None
        fee = abs(fee or 0.0)
        d = parse_date(get("data"))
        in_month = month(d)
        modality = f"{get('modalidade')} {get('descricao')}"
        nm = normalize(modality)
        if "antecip" in nm:
            antecip += fee or gross
            if in_month is not None:
                in_month["antecipacao"] += fee or gross
            continue
        if "aluguel" in nm:
            aluguel += gross
            if in_month is not None:
                in_month["aluguel"] += gross
            continue
        try:
            installments = int(float(get("parcelas").replace(",", "."))) if get("parcelas").strip() else None
        except ValueError:
            installments = None
        bucket = bucket_for(modality, installments)
        if bucket is None or gross == 0:
            continue
        if fee > gross * 0.2:  # taxa absurda: provavelmente a coluna errada
            continue
        slots = [mods.setdefault(bucket, {"bruto": 0.0, "taxa": 0.0, "qtd": 0})]
        if in_month is not None:
            slots.append(in_month["modalidades"].setdefault(bucket, {"bruto": 0.0, "taxa": 0.0, "qtd": 0}))
        for slot in slots:
            slot["bruto"] += gross
            slot["taxa"] += fee
            slot["qtd"] += 1
        counted += 1
        if d:
            dates.append(d)
    if counted < 3:
        return None
    months = len({(d.year, d.month) for d in dates}) or 1
    if dates and months > 1:
        span = (max(dates) - min(dates)).days + 1
        months = max(1, round(span / 30.4))
    return {
        "adquirente": detect_brand(hint_text, ACQUIRERS) or "Maquininha",
        "periodo_inicio": min(dates).isoformat() if dates else None,
        "periodo_fim": max(dates).isoformat() if dates else None,
        "months": months,
        "modalidades": {k: {"bruto": round(v["bruto"], 2), "taxa": round(v["taxa"], 2), "qtd": v["qtd"]} for k, v in mods.items()},
        "antecipacao": round(antecip, 2),
        "aluguel": round(aluguel, 2),
        "transacoes": counted,
        "por_mes": {comp: {"modalidades": {k: {"bruto": round(v["bruto"], 2), "taxa": round(v["taxa"], 2), "qtd": v["qtd"]}
                                           for k, v in m["modalidades"].items()},
                           "antecipacao": round(m["antecipacao"], 2), "aluguel": round(m["aluguel"], 2), "dias": m["dias"]}
                    for comp, m in sorted(by_month.items())},
    }


def _classify_bank_line(description: str) -> str | None:
    d = f" {normalize(description)} "
    if any(w in d for w in INTEREST_WORDS):
        return "juros"
    if any(w in d for w in FEE_WORDS) and "pix recebido" not in d and "transferencia recebida" not in d:
        return "tarifa"
    return None


def summarize_bank(entries: list[tuple[date | None, str, float]], hint_text: str = "") -> dict | None:
    fees, interest, items = 0.0, 0.0, {}
    by_month: dict[str, dict[str, float]] = {}
    dates = [d for d, _, _ in entries if d]
    for d, desc, value in entries:
        # todo mês com lançamento entra, mesmo sem tarifa: “zero de tarifa” também é medida
        in_month = by_month.setdefault(f"{d.year:04d}-{d.month:02d}", {"tarifas": 0.0, "juros": 0.0, "dias": [d.day, d.day]}) \
            if d else None
        if in_month is not None:
            in_month["dias"] = [min(in_month["dias"][0], d.day), max(in_month["dias"][1], d.day)]
        if value >= 0:
            continue
        kind = _classify_bank_line(desc)
        if kind == "tarifa":
            fees += -value
            key = re.sub(r"\d+", "", normalize(desc)).strip()[:50] or "tarifa"
            items[key] = items.get(key, 0.0) + -value
            if in_month is not None:
                in_month["tarifas"] += -value
        elif kind == "juros":
            interest += -value
            if in_month is not None:
                in_month["juros"] += -value
    if not entries:
        return None
    months = len({(d.year, d.month) for d in dates}) or 1
    return {"banco": detect_brand(hint_text, BANKS) or "Banco", "months": months, "tarifas": round(fees, 2),
            "juros": round(interest, 2), "itens": {k: round(v, 2) for k, v in items.items()},
            "lancamentos": len(entries),
            "por_mes": {comp: {"tarifas": round(m["tarifas"], 2), "juros": round(m["juros"], 2), "dias": m["dias"]}
                        for comp, m in sorted(by_month.items())}}


def parse_bank_rows(rows: list[list[str]], hint_text: str = "") -> dict | None:
    found = _header_index(rows, ("data", "descricao", "bruto"))
    if not found or "descricao" not in found[1] or "bruto" not in found[1]:
        return None
    start, col = found
    entries = []
    for row in rows[start + 1:]:
        if max(col.values()) >= len(row):
            continue
        value = parse_number(row[col["bruto"]])
        if value is None:
            continue
        entries.append((parse_date(row[col["data"]]) if "data" in col else None, row[col["descricao"]], value))
    return summarize_bank(entries, hint_text)


def parse_ofx(text: str, hint_text: str = "") -> dict | None:
    entries = []
    for block in re.findall(r"<STMTTRN>(.*?)(?:</STMTTRN>|(?=<STMTTRN>)|</BANKTRANLIST>)", text, re.S | re.I):
        amount = re.search(r"<TRNAMT>\s*([-\d.,]+)", block, re.I)
        memo = re.search(r"<(?:MEMO|NAME)>\s*([^<\r\n]+)", block, re.I)
        posted = re.search(r"<DTPOSTED>\s*(\d{8})", block, re.I)
        if not amount:
            continue
        value = float(amount[1].replace(",", "."))
        d = date(int(posted[1][:4]), int(posted[1][4:6]), int(posted[1][6:8])) if posted else None
        entries.append((d, memo[1] if memo else "", value))
    bank = re.search(r"<ORG>\s*([^<\r\n]+)", text, re.I)
    return summarize_bank(entries, f"{hint_text} {bank[1] if bank else ''}")


def parse_stock(rows: list[list[str]], today: date) -> dict | None:
    found = _header_index(rows, ("produto", "quantidade", "custo", "valor_estoque", "ultima_venda", "dias_sem_venda"))
    if not found or "produto" not in found[1] or not ({"ultima_venda", "dias_sem_venda"} & set(found[1])):
        return None
    start, col = found
    items = []
    for row in rows[start + 1:]:
        get = lambda f: row[col[f]] if f in col and col[f] < len(row) else ""  # noqa: E731
        qty = parse_number(get("quantidade")) or 0.0
        value = parse_number(get("valor_estoque")) if "valor_estoque" in col else None
        if value is None:
            value = qty * (parse_number(get("custo")) or 0.0)
        days = parse_number(get("dias_sem_venda")) if "dias_sem_venda" in col else None
        if days is None and "ultima_venda" in col:
            last = parse_date(get("ultima_venda"))
            days = (today - last).days if last else None
        if get("produto"):
            items.append({"descricao": get("produto")[:80], "quantidade": qty, "valor": round(value or 0.0, 2),
                          "dias_sem_venda": days})
    return {"itens": items, "valor_total": round(sum(i["valor"] for i in items), 2)} if items else None


def parse_sales(rows: list[list[str]]) -> dict | None:
    found = _header_index(rows, ("data", "bruto", "status"))
    if not found or "data" not in found[1] or "bruto" not in found[1]:
        return None
    start, col = found
    by_month: dict[str, float] = {}
    for row in rows[start + 1:]:
        if max(col.values()) >= len(row):
            continue
        status = normalize(row[col["status"]]) if "status" in col else ""
        if status and any(w in status for w in REJECT_STATUS):
            continue
        d, value = parse_date(row[col["data"]]), parse_number(row[col["bruto"]])
        if d and value:
            key = f"{d.year:04d}-{d.month:02d}"
            by_month[key] = by_month.get(key, 0.0) + value
    if not by_month:
        return None
    comp = max(by_month)
    return {"competencia": comp, "receita": round(by_month[comp], 2), "por_mes": {k: round(v, 2) for k, v in by_month.items()}}
