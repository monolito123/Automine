"""Planilhas (CSV/XLSX) e OFX: extratos de maquininha e de gateway, extratos bancários, estoque e vendas.

Cada adquirente exporta num layout diferente; aqui as colunas são reconhecidas pelo nome
(data, valor bruto, taxa, líquido, modalidade, parcelas...), o que cobre Stone, Cielo, Rede,
Getnet, PagBank, Mercado Pago, SumUp, InfinitePay, Ton, Asaas, Pagar.me e afins sem código específico por marca.

Vendas na maquininha e vendas online (link de pagamento, loja virtual, boleto) têm custos e soluções diferentes: quem
vende online não troca de gateway por uma maquininha. Por isso o extrato sai separado por canal (``canal``): a parte
online de uma adquirente que também tem maquininha vira outra "adquirente", ex.: "Mercado Pago (online)".
"""
from __future__ import annotations

import csv
import io
import re
from collections import Counter
from datetime import date, datetime, timedelta

from ..util import normalize, parse_number

ACQUIRERS = {
    "stone": "Stone", "cielo": "Cielo", "rede": "Rede", "redecard": "Rede", "getnet": "Getnet", "pagseguro": "PagBank",
    "pagbank": "PagBank", "mercado pago": "Mercado Pago", "mercadopago": "Mercado Pago", "sumup": "SumUp",
    "infinitepay": "InfinitePay", "infinite pay": "InfinitePay", "ton": "Ton", "safrapay": "SafraPay",
    "sicredi": "Sicredi", "vero": "Vero", "bin": "Bin", "c6 pay": "C6 Pay", "picpay": "PicPay", "cora": "Cora",
    # gateways só online: link de pagamento, loja virtual, assinatura e boleto
    "asaas": "Asaas", "pagar.me": "Pagar.me", "pagarme": "Pagar.me", "iugu": "Iugu", "stripe": "Stripe",
    "paypal": "PayPal", "vindi": "Vindi", "ebanx": "Ebanx", "appmax": "Appmax", "yampi": "Yampi", "moip": "Moip",
    "wirecard": "Moip", "zoop": "Zoop", "paghiper": "PagHiper", "efi bank": "Efí", "gerencianet": "Efí",
}
ONLINE_ONLY = {"Asaas", "Pagar.me", "Iugu", "Stripe", "PayPal", "Vindi", "Ebanx", "Appmax", "Yampi", "Moip", "Zoop",
               "PagHiper", "Efí"}
# nomes curtos que aparecem dentro de outras palavras ("credenciamento", "verificado", "decoração", "internet"):
# só valem como palavra inteira
WHOLE_WORD = {"rede", "ton", "bin", "vero", "cora", "inter", "c6", "btg", "safra", "caixa", "original"}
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
    "canal": ("canal de venda", "canal de vendas", "canal", "meio de captura", "tipo de captura", "forma de captura",
              "origem da venda", "origem"),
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
REJECT_STATUS = ("cancel", "estorn", "negad", "recusad", "chargeback", "charged_back", "charged back", "desfeit",
                 "reembols", "devolv", "refund", "reject", "fail", "falh", "expir", "vencid")
BOLETO_UNPAID = ("aguard", "pendent", "em aberto", "nao pag", "a vencer", "emitid", "gerad", "registrad", "pending",
                 "waiting", "open")  # boleto que não foi pago não é venda (e quase nunca tem tarifa)
BOLETO_FEE_CAP = 15.0  # a tarifa do boleto é fixa: num boleto pequeno passa de 20% do valor sem ser erro de coluna
MIN_ROWS = 3  # menos que isso num canal é engano de rótulo: as linhas vão para o outro canal

_EDGE_L, _EDGE_R = r"(?<![a-z0-9])", r"(?![a-z0-9])"
_ONLINE = (r"links? de pagamentos?|pagamentos? (?:por|via) link|checkout|e[- ]?commerce|loja (?:virtual|online)|"
           r"(?:vendas?|pagamentos?|transac\w*|cobranc\w*) on[- ]?line|cartao nao presente|nao presente|venda digital|"
           r"recorren\w*")
_POS = (r"point|maquin\w*|pos|smart ?pos|tef|presencial|chip|tarja|aproximacao|contactless|tap to pay|ponto de venda|"
        r"loja fisica")
DOC_ONLINE = re.compile(f"{_EDGE_L}(?:{_ONLINE}){_EDGE_R}")
ROW_ONLINE = re.compile(f"{_EDGE_L}(?:link|on[- ]?line|boletos?|{_ONLINE}){_EDGE_R}")
POS_WORDS = re.compile(f"{_EDGE_L}(?:{_POS}){_EDGE_R}")


def _mentions(t: str, key: str) -> bool:
    key = key.strip()
    if key in WHOLE_WORD:
        return re.search(f"{_EDGE_L}{re.escape(key)}{_EDGE_R}", t) is not None
    return key in t


def detect_brand(text: str, table: dict[str, str]) -> str | None:
    t = f" {normalize(text)} "
    for key, name in table.items():
        if _mentions(t, key):
            return name
    return None


def channel_name(brand: str | None, channel: str) -> str:
    """Nome de cada parte do extrato: a parte online de quem também tem maquininha ganha "(online)"."""
    if channel != "online":
        return brand or "Maquininha"
    if brand in ONLINE_ONLY:
        return brand
    return f"{brand} (online)" if brand else "Gateway online"


def _words(text: str) -> str:
    return re.sub(r"[_./\\]+", " ", normalize(text))


def text_channel(text: str, brand: str | None) -> str:
    """Canal de um extrato inteiro (PDF, foto ou planilha sem canal por linha): online, presencial ou misto."""
    if brand in ONLINE_ONLY:
        return "online"
    t = _words(text)
    online, pos = DOC_ONLINE.search(t) is not None, POS_WORDS.search(t) is not None
    return "misto" if online and pos else "online" if online else "presencial"


def row_channel(text: str) -> str | None:
    """Canal de uma venda pelo que a linha diz (canal, produto, descrição); None se não diz ou se diz os dois."""
    t = _words(text)
    online, pos = ROW_ONLINE.search(t) is not None, POS_WORDS.search(t) is not None
    return None if online == pos else "online" if online else "presencial"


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
    if "boleto" in m:
        return "boleto"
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


def _statement_rows(rows: list[list[str]], start: int, col: dict[str, int]) -> tuple[list[dict], dict[str, list[int]]]:
    """Lançamentos do extrato (venda, antecipação ou aluguel) e, por competência, do 1º ao último dia com movimento."""
    out: list[dict] = []
    days: dict[str, list[int]] = {}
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
        comp = f"{d.year:04d}-{d.month:02d}" if d else None
        if comp:
            span = days.setdefault(comp, [d.day, d.day])
            days[comp] = [min(span[0], d.day), max(span[1], d.day)]
        modality = f"{get('modalidade')} {get('descricao')}"
        nm = normalize(modality)
        channel = row_channel(f"{get('canal')} {modality}")
        if "antecip" in nm:
            out.append({"tipo": "antecipacao", "valor": fee or gross, "comp": comp, "canal": channel})
            continue
        if "aluguel" in nm:
            out.append({"tipo": "aluguel", "valor": gross, "comp": comp, "canal": "presencial"})
            continue
        try:
            installments = int(float(get("parcelas").replace(",", "."))) if get("parcelas").strip() else None
        except ValueError:
            installments = None
        bucket = bucket_for(modality, installments)
        if bucket is None or gross == 0:
            continue
        if bucket == "boleto" and status and any(w in status for w in BOLETO_UNPAID):
            continue
        if fee > (max(gross * 0.2, BOLETO_FEE_CAP) if bucket == "boleto" else gross * 0.2):
            continue  # taxa absurda: provavelmente a coluna errada
        out.append({"tipo": "venda", "modalidade": bucket, "bruto": gross, "taxa": fee, "comp": comp, "data": d,
                    "canal": "online" if bucket == "boleto" else channel})
    return out, days


def _assign_channels(entries: list[dict], brand: str | None, hint_text: str) -> None:
    """Canal de cada lançamento. Gateway só online (``ONLINE_ONLY``) não tem maquininha: tudo é online.

    Linha sem indicação é venda na maquininha, o produto de base das adquirentes ("Crédito", "Débito"), a não ser que
    a maioria das vendas do arquivo diga que é online (relatório do checkout) ou, se nenhuma linha diz nada, o nome do
    arquivo ou a legenda digam. Boleto é sempre online e não conta nessa maioria. Canal com menos de ``MIN_ROWS``
    vendas é engano de rótulo e vai para o outro."""
    if brand in ONLINE_ONLY:
        for e in entries:
            e["canal"] = "online"
        return
    voters = [e for e in entries if e["tipo"] == "venda" and e["modalidade"] != "boleto"]
    told = Counter(e["canal"] for e in voters if e["canal"])
    if told["online"] * 2 > len(voters):
        default = "online"
    elif not told and text_channel(hint_text, brand) == "online":
        default = "online"
    else:
        default = "presencial"
    for e in entries:
        e["canal"] = e["canal"] or default
    sales = Counter(e["canal"] for e in entries if e["tipo"] == "venda")
    main = max(sales, key=lambda ch: (sales[ch], ch == default))
    kept = {ch for ch in sales if sales[ch] >= MIN_ROWS} | {main}
    for e in entries:  # antecipação ou aluguel de um canal sem vendas fica com o canal principal
        if e["canal"] not in kept:
            e["canal"] = main


def _rounded(mods: dict) -> dict:
    return {k: {"bruto": round(v["bruto"], 2), "taxa": round(v["taxa"], 2), "qtd": v["qtd"]} for k, v in mods.items()}


def _channel_summary(entries: list[dict], days: dict[str, list[int]]) -> dict:
    """Totais de um canal. Cada mês do arquivo entra, mesmo sem venda no canal: o extrato cobre aqueles dias."""
    mods: dict[str, dict] = {}
    months = {comp: {"modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0} for comp in days}
    total = {"antecipacao": 0.0, "aluguel": 0.0}
    for e in entries:
        month = months.get(e["comp"]) if e["comp"] else None
        if e["tipo"] != "venda":
            total[e["tipo"]] += e["valor"]
            if month is not None:
                month[e["tipo"]] += e["valor"]
            continue
        for target in (mods, month["modalidades"] if month is not None else None):
            if target is None:
                continue
            slot = target.setdefault(e["modalidade"], {"bruto": 0.0, "taxa": 0.0, "qtd": 0})
            slot["bruto"] += e["bruto"]
            slot["taxa"] += e["taxa"]
            slot["qtd"] += 1
    return {
        "modalidades": _rounded(mods), "antecipacao": round(total["antecipacao"], 2), "aluguel": round(total["aluguel"], 2),
        "transacoes": sum(1 for e in entries if e["tipo"] == "venda"),
        "por_mes": {comp: {"modalidades": _rounded(m["modalidades"]), "antecipacao": round(m["antecipacao"], 2),
                           "aluguel": round(m["aluguel"], 2), "dias": days[comp]}
                    for comp, m in sorted(months.items())},
    }


def parse_acquirer_statement(rows: list[list[str]], hint_text: str = "") -> dict | None:
    """Extrato de vendas da maquininha ou do gateway, por modalidade, por mês e por canal.

    Devolve a parte presencial (maquininha) com a parte online em ``"online"`` quando o extrato tem as duas; se só tem
    uma, ela é o próprio resultado. Cada parte tem o próprio nome (``channel_name``) e o campo ``canal``.
    """
    found = _header_index(rows, ("data", "bruto", "liquido", "taxa", "taxa_pct", "modalidade", "parcelas", "status",
                                 "descricao", "canal"))
    if not found:
        return None
    start, col = found
    if "bruto" not in col or ("modalidade" not in col and "descricao" not in col):
        return None
    entries, days = _statement_rows(rows, start, col)
    dates = [e["data"] for e in entries if e["tipo"] == "venda" and e["data"]]
    if sum(1 for e in entries if e["tipo"] == "venda") < MIN_ROWS:
        return None
    brand = detect_brand(hint_text, ACQUIRERS)
    _assign_channels(entries, brand, hint_text)
    months = len({(d.year, d.month) for d in dates}) or 1
    if dates and months > 1:
        span = (max(dates) - min(dates)).days + 1
        months = max(1, round(span / 30.4))
    parts = {}
    for channel in ("presencial", "online"):
        mine = [e for e in entries if e["canal"] == channel]
        if any(e["tipo"] == "venda" for e in mine):
            parts[channel] = {"adquirente": channel_name(brand, channel), "canal": channel,
                              "periodo_inicio": min(dates).isoformat() if dates else None,
                              "periodo_fim": max(dates).isoformat() if dates else None, "months": months,
                              **_channel_summary(mine, days)}
    if not parts:
        return None
    main = parts.get("presencial") or parts["online"]
    if "presencial" in parts and "online" in parts:
        main["online"] = parts["online"]
    return main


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
