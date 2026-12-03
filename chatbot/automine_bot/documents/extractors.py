"""Classificação e extração por regras (expressões regulares) — custo zero, roda no próprio servidor.

Cada extrator devolve ``(dados, confiança 0..1)``. Confiança baixa manda o documento para revisão
humana (e, se a IA paga estiver ligada, tenta a leitura por IA antes).
"""
from __future__ import annotations

import re
from datetime import date

from ..util import normalize, parse_number
from . import tables

MONEY = r"(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})"
MONTHS = {"jan": 1, "fev": 2, "mar": 3, "abr": 4, "mai": 5, "jun": 6, "jul": 7, "ago": 8, "set": 9, "out": 10,
          "nov": 11, "dez": 12}

KEYWORDS: dict[str, tuple[tuple[str, int], ...]] = {
    "pgdas": (("extrato do simples nacional", 6), ("pgdas", 4), ("rbt12", 4), ("receita bruta do pa", 4),
              ("discriminativo de receitas", 3)),
    "das": (("documento de arrecadacao do simples nacional", 6), ("das ", 1), ("simples nacional", 1),
            ("composicao do documento de arrecadacao", 2)),
    "darf": (("documento de arrecadacao de receitas federais", 6), ("darf", 3), ("codigo da receita", 2)),
    "conta_energia": (("kwh", 4), ("energia eletrica", 3), ("bandeira tarifaria", 3), ("aneel", 2), ("distribuidora", 1),
                      ("demanda contratada", 3), ("consumo ativo", 2)),
    "conta_agua": (("esgoto", 3), ("m3", 2), ("m³", 2), ("saneamento", 3), ("hidrometro", 3), ("agua", 1)),
    "conta_telecom": (("telefonia", 3), ("internet", 1), ("anatel", 2), ("minutos", 2), ("linhas", 1), ("fibra", 1),
                      ("gb", 1), ("servicos de telecomunicacoes", 4)),
    "folha": (("folha de pagamento", 5), ("proventos", 3), ("pro-labore", 2), ("pro labore", 2), ("holerite", 3),
              ("fgts", 1), ("resumo da folha", 5), ("recibo de pagamento de salario", 4)),
    "extrato_bancario": (("extrato de conta", 4), ("extrato bancario", 4), ("saldo anterior", 3), ("lancamentos", 2),
                         ("agencia", 1), ("conta corrente", 2)),
    "extrato_maquininha": (("recebiveis", 3), ("valor bruto", 2), ("valor liquido", 2), ("bandeira", 2), ("mdr", 3),
                           ("vendas", 1), ("parcelado", 1)),
    "taxas_contratadas": (("taxas contratadas", 5), ("proposta comercial", 3), ("condicoes comerciais", 3),
                          ("credenciamento", 3), ("taxa de antecipacao", 2)),
    "estoque": (("posicao de estoque", 5), ("saldo em estoque", 4), ("inventario", 3), ("estoque", 1)),
    "faturamento": (("relatorio de vendas", 4), ("faturamento", 3), ("vendas por periodo", 4)),
}
CAPTION_HINTS = {
    "luz": "conta_energia", "energia": "conta_energia", "agua": "conta_agua", "telefone": "conta_telecom",
    "internet": "conta_telecom", "celular": "conta_telecom", "das": "das", "darf": "darf", "pgdas": "pgdas",
    "simples": "pgdas", "folha": "folha", "holerite": "folha", "maquininha": "extrato_maquininha",
    "vendas": "extrato_maquininha", "extrato": "extrato_bancario", "banco": "extrato_bancario",
    "taxas": "taxas_contratadas", "estoque": "estoque", "faturamento": "faturamento", "nota": "nfe", "xml": "nfe",
}


def classify(text: str, filename: str = "", caption: str = "", expected: str | None = None) -> tuple[str, float]:
    t = normalize(f"{filename} {text[:20000]}")
    scores: dict[str, float] = {}
    for kind, words in KEYWORDS.items():
        scores[kind] = sum(weight for word, weight in words if word in t)
    if tables.detect_brand(t, tables.ACQUIRERS):  # uma vez só: extrato bancário cita várias (PIX recebido da Stone...)
        scores["extrato_maquininha"] += 2
    for word, kind in CAPTION_HINTS.items():
        if re.search(rf"\b{word}\b", normalize(caption)):
            scores[kind] = scores.get(kind, 0) + 5
    if expected:
        scores[expected] = scores.get(expected, 0) + 2
    kind, score = max(scores.items(), key=lambda kv: kv[1])
    if score < 3:
        return "outro", 0.0
    return kind, min(1.0, score / 10)


# --------------------------------------------------------------------------- utilitários

def _money(pattern: str, text: str, flags=re.I | re.S) -> float | None:
    m = re.search(pattern, text, flags)
    return parse_number(m.group(m.lastindex)) if m else None


def _all_money(pattern: str, text: str) -> list[float]:
    return [v for v in (parse_number(m.group(m.lastindex)) for m in re.finditer(pattern, text, re.I | re.S)) if v is not None]


def _line_sum(text: str, keywords: str, exclude: str | None = None) -> float:
    """Soma o último valor monetário das linhas que contêm as palavras-chave."""
    total = 0.0
    for line in text.splitlines():
        nl = normalize(line)
        if re.search(keywords, nl) and not (exclude and re.search(exclude, nl)):
            values = re.findall(MONEY, line)
            if values:
                total += parse_number(values[-1]) or 0.0
    return round(total, 2)


def competence(text: str, labels: str = r"refer[eê]ncia|compet[eê]ncia|m[eê]s/ano|per[ií]odo de apura[cç][aã]o|"
                                        r"m[eê]s de refer[eê]ncia|conta m[eê]s|\(pa\)|pa:") -> str | None:
    m = re.search(rf"(?:{labels})\D{{0,30}}?(\d{{2}})/(\d{{4}})", text, re.I | re.S)
    if m and 1 <= int(m[1]) <= 12:
        return f"{m[2]}-{m[1]}"
    m = re.search(r"\b(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?\s*(?:/|-|de)?\s*(\d{4})\b",
                  normalize(text))
    if m:
        return f"{m[2]}-{MONTHS[m[1]]:02d}"
    return None


def _date(value: str | None) -> str | None:
    if not value:
        return None
    d, m, y = value.split("/")
    try:
        return date(int(y), int(m), int(d)).isoformat()
    except ValueError:
        return None


def _detect(text: str, names: dict[str, str]) -> str | None:
    return tables.detect_brand(text[:5000], names)


# --------------------------------------------------------------------------- tributos

ANEXO_PATTERNS = (
    (r"revenda de mercadorias", "I"),
    (r"industrializad", "II"),
    (r"anexo\s+iii\b", "III"),
    (r"anexo\s+iv\b", "IV"),
    (r"anexo\s+v\b", "V"),
)


def extract_pgdas(text: str) -> tuple[dict, float]:
    data: dict = {"competencia": competence(text, r"per[ií]odo de apura[cç][aã]o(?: \(pa\))?")}
    data["rpa"] = _money(rf"\(RPA\)[^\n]*?{MONEY}(?:\s+{MONEY}\s+{MONEY})?", text)
    m = re.search(r"\(RPA\)[^\n]*", text, re.I)
    if m:
        values = re.findall(MONEY, m.group(0))
        data["rpa"] = parse_number(values[-1]) if values else data["rpa"]
    m = re.search(r"\(RBT12\)[^\n]*", text, re.I)
    if m:
        values = re.findall(MONEY, m.group(0))
        data["rbt12"] = parse_number(values[-1]) if values else None
    data["fs12"] = _money(rf"\(FS12\)\D{{0,40}}?{MONEY}", text)
    fator = re.search(r"fator r\D{0,20}?(\d+,\d+)", normalize(text))
    data["fator_r"] = parse_number(fator[1]) if fator else None
    anexos: dict[str, float] = {}
    mono = st = 0.0
    blocks = re.split(r"Atividade:", text, flags=re.I)[1:]
    for block in blocks:
        head = normalize(block[:600])
        revenue = _money(rf"Receita Bruta Informada:?\s*(?:R\$)?\s*{MONEY}", block)
        if not revenue:
            continue
        anexo = None
        for pattern, value in ANEXO_PATTERNS:
            if re.search(pattern, head):
                anexo = value
                break
        if anexo is None and "fator" in head:
            anexo = "III" if (data["fator_r"] or 0) >= 0.28 else "V"
        anexos[anexo or "I"] = anexos.get(anexo or "I", 0.0) + revenue
        if "com substituicao tributaria" in head:
            # tira o rótulo genérico da atividade e olha o detalhamento por tributo
            detail = re.sub(r"com substituicao tributaria/tributacao monofasica/antecipacao com encerramento de tributacao",
                            "", normalize(block[:2000]))
            pis_mono = "pis" in detail and "monofas" in detail
            icms_st = "icms" in detail and ("substituicao" in detail or "antecipacao" in detail)
            if not (pis_mono or icms_st):  # sem detalhe: considera segregado nos dois (conservador)
                pis_mono = icms_st = True
            mono += revenue if pis_mono else 0.0
            st += revenue if icms_st else 0.0
    data["anexos"] = anexos
    data["monofasica"] = round(mono, 2)
    data["st"] = round(st, 2)
    data["valor_das"] = _money(rf"(?:Total do D[ée]bito (?:Declarado|Exig[íi]vel)|Valor Total do D[ée]bito)[^\n]*?{MONEY}", text)
    if not data["rpa"] and anexos:
        data["rpa"] = round(sum(anexos.values()), 2)
    found = sum(1 for k in ("competencia", "rpa", "rbt12") if data.get(k))
    return data, found / 3


def _tax_guide_common(text: str) -> dict:
    nt = normalize(text)
    paid = any(w in nt for w in ("comprovante de pagamento", "comprovante de arrecadacao", "autenticacao",
                                 "pagamento efetuado", "pago em", "data do pagamento", "transacao efetuada"))
    data = {"pago": paid}
    m = re.search(r"(?:data (?:do )?pagamento|pago em|data da transacao|data de pagamento)\D{0,20}?(\d{2}/\d{2}/\d{4})", nt)
    data["data_pagamento"] = _date(m[1]) if m else None
    m = re.search(r"(?:data de vencimento|vencimento|pagar este documento ate)\D{0,60}?(\d{2}/\d{2}/\d{4})", nt, re.S)
    data["vencimento"] = _date(m[1]) if m else None
    totals = re.search(rf"Totais\s+{MONEY}\s+{MONEY}\s+{MONEY}\s+{MONEY}", text, re.I)
    if totals:
        data["principal"], data["multa"], data["juros"], data["valor"] = (parse_number(totals[i]) for i in range(1, 5))
    return data


def _payment_competence(data: dict, text: str) -> str | None:
    comp = competence(text, r"per[ií]odo de apura[cç][aã]o|compet[eê]ncia|\(pa\)")
    if comp:
        return comp
    if data.get("data_pagamento"):  # guia paga no mês M costuma ser da competência M-1
        y, m = int(data["data_pagamento"][:4]), int(data["data_pagamento"][5:7])
        y, m = (y - 1, 12) if m == 1 else (y, m - 1)
        return f"{y:04d}-{m:02d}"
    return None


def extract_das(text: str) -> tuple[dict, float]:
    data = _tax_guide_common(text)
    data["competencia"] = _payment_competence(data, text)
    data.setdefault("valor", None)
    if not data.get("valor"):
        data["valor"] = _money(rf"(?:Valor Total do Documento|Valor (?:pago|total|do documento))\D{{0,120}}?{MONEY}", text)
    m = re.search(r"N[úu]mero do Documento\D{0,80}?([\d.\-]{10,})", text, re.I | re.S)
    data["numero"] = m[1] if m else None
    data["codigo"] = "DAS"
    found = sum(1 for k in ("competencia", "valor") if data.get(k))
    return data, found / 2


def extract_darf(text: str) -> tuple[dict, float]:
    data = _tax_guide_common(text)
    m = re.search(r"PER[IÍ]ODO DE APURA[CÇ][AÃ]O\D{0,40}?(\d{2})/(\d{2})/(\d{4})", text, re.I | re.S)
    data["competencia"] = f"{m[3]}-{m[2]}" if m else _payment_competence(data, text)
    m = re.search(r"C[OÓ]DIGO DA RECEITA\D{0,40}?(\d{4})", text, re.I | re.S)
    data["codigo"] = m[1] if m else None
    if not data.get("valor"):
        data["principal"] = _money(rf"VALOR DO PRINCIPAL\D{{0,40}}?{MONEY}", text)
        data["multa"] = _money(rf"VALOR DA MULTA\D{{0,40}}?{MONEY}", text) or 0.0
        data["juros"] = _money(rf"VALOR DOS JUROS\D{{0,60}}?{MONEY}", text) or 0.0
        data["valor"] = _money(rf"VALOR TOTAL\D{{0,40}}?{MONEY}", text) or data.get("principal")
    found = sum(1 for k in ("competencia", "valor", "codigo") if data.get(k))
    return data, found / 3


# --------------------------------------------------------------------------- contas de consumo

DISTRIBUTORS = {k: k.title() for k in ("enel", "cpfl", "cemig", "light", "copel", "celesc", "coelba", "neoenergia",
                                       "equatorial", "energisa", "rge", "edp", "celpe", "cosern", "elektro", "ceee",
                                       "amazonas energia", "sulgipe", "eletrobras")}
WATER = {k: k.title() for k in ("sabesp", "copasa", "cedae", "sanepar", "embasa", "compesa", "caesb", "corsan",
                                "casan", "cagece", "saneago", "aegea", "iguá", "brk", "aguas do rio")}
TELECOM = {"vivo": "Vivo", "claro": "Claro", " tim ": "TIM", " oi ": "Oi", "algar": "Algar", "nio ": "Nio",
           "embratel": "Embratel", "sky": "Sky", "desktop": "Desktop", "brisanet": "Brisanet"}
TOTAL_RE = rf"(?:total a pagar|valor a pagar|valor total a pagar|total da fatura|valor do documento|total geral)\D{{0,60}}?{MONEY}"
FEES_RE = r"\bmulta\b|\bjuros\b|\bmora\b|atualizacao monetaria"
FEES_EXCLUDE = r"%|apos o vencimento|em caso de atraso|sera cobrad"


def extract_energy(text: str) -> tuple[dict, float]:
    nt = normalize(text)
    data: dict = {"competencia": competence(text), "distribuidora": _detect(text, DISTRIBUTORS),
                  "total": _money(TOTAL_RE, text)}
    m = re.search(r"consumo[^\n]{0,80}?(\d[\d.]*(?:,\d+)?)\s*kwh", nt) or re.search(r"(\d[\d.]*(?:,\d+)?)\s*kwh", nt)
    data["consumo_kwh"] = parse_number(m[1]) if m else None
    m = re.search(r"demanda contratada[^\n]{0,60}?(\d[\d.]*(?:,\d+)?)", nt)
    data["demanda_contratada_kw"] = parse_number(m[1]) if m else None
    m = re.search(r"demanda (?:medida|registrada|lida|maxima)[^\n]{0,60}?(\d[\d.]*(?:,\d+)?)", nt)
    data["demanda_medida_kw"] = parse_number(m[1]) if m else None
    data["ultrapassagem_rs"] = _line_sum(text, r"ultrapassagem")
    data["reativo_rs"] = _line_sum(text, r"reativ|ufer|dmcr")
    data["multa_juros_rs"] = _line_sum(text, FEES_RE, FEES_EXCLUDE)
    if re.search(r"\bsubgrupo\s*a\d|\bgrupo\s*a\b|\ba4\b|\ba3a\b|\ba3\b|\ba2\b|\bths\b|horosazonal", nt):
        data["grupo"] = "A"
    elif re.search(r"\bgrupo\s*b\b|\bb[1-4]\b|\bconvencional\b|baixa tensao", nt):
        data["grupo"] = "B"
    else:
        data["grupo"] = None
    found = sum(1 for k in ("competencia", "total", "consumo_kwh") if data.get(k))
    return data, found / 3


def extract_water(text: str) -> tuple[dict, float]:
    nt = normalize(text)
    data: dict = {"competencia": competence(text), "empresa": _detect(text, WATER), "total": _money(TOTAL_RE, text)}
    m = re.search(r"consumo[^\n]{0,60}?(\d[\d.]*(?:,\d+)?)\s*m[3³]", nt) or re.search(r"(\d[\d.]*(?:,\d+)?)\s*m[3³]", nt)
    data["consumo_m3"] = parse_number(m[1]) if m else None
    data["multa_juros_rs"] = _line_sum(text, FEES_RE, FEES_EXCLUDE)
    found = sum(1 for k in ("competencia", "total", "consumo_m3") if data.get(k))
    return data, found / 3


def extract_telecom(text: str) -> tuple[dict, float]:
    nt = normalize(text)
    data: dict = {"competencia": competence(text), "operadora": _detect(f" {text} ", TELECOM),
                  "total": _money(TOTAL_RE, text)}
    m = re.search(r"(\d{1,4})\s+linhas", nt)
    numbers = set(re.findall(r"\(?\b\d{2}\)?\s?9\d{4}-?\d{4}\b", text))
    data["linhas"] = int(m[1]) if m else (len(numbers) or None)
    data["multa_juros_rs"] = _line_sum(text, FEES_RE, FEES_EXCLUDE)
    found = sum(1 for k in ("competencia", "total", "linhas") if data.get(k))
    return data, found / 3


# --------------------------------------------------------------------------- folha, bancos, maquininha

def extract_payroll(text: str) -> tuple[dict, float]:
    nt = normalize(text)
    data: dict = {"competencia": competence(text)}
    proventos = _all_money(rf"total (?:de |dos )?(?:proventos|vencimentos|bruto)\D{{0,40}}?{MONEY}", nt)
    data["proventos"] = max(proventos) if proventos else None
    labore = _all_money(rf"pro.?labore\D{{0,40}}?{MONEY}", nt)
    data["pro_labore"] = max(labore) if labore else None
    fgts = _all_money(rf"(?:total|valor|base)?\s*(?:do |de )?fgts\D{{0,30}}?{MONEY}", nt)
    data["fgts"] = max(fgts) if fgts else 0.0
    m = re.search(r"(?:total de |qtd\.? (?:de )?|numero de )(?:funcionarios|empregados|colaboradores)\D{0,10}?(\d{1,4})", nt)
    data["funcionarios"] = int(m[1]) if m else None
    base = data["proventos"] or data["pro_labore"]
    data["total"] = round((base or 0.0) + (data["fgts"] or 0.0), 2) if base else None
    found = sum(1 for k in ("competencia", "total") if data.get(k))
    return data, found / 2


def extract_bank_text(text: str) -> tuple[dict, float]:
    entries = []
    for line in text.splitlines():
        values = re.findall(MONEY, line)
        if not values:
            continue
        kind = tables._classify_bank_line(line)
        if kind:
            d = re.search(r"\b(\d{2})/(\d{2})/(\d{2,4})\b", line)
            when = None
            if d:
                year = int(d[3]) + (2000 if len(d[3]) == 2 else 0)
                try:
                    when = date(year, int(d[2]), int(d[1]))
                except ValueError:
                    when = None
            entries.append((when, line.strip(), -(parse_number(values[0]) or 0.0)))
    months = {(m[2], m[1]) for m in re.finditer(r"\b\d{2}/(\d{2})/(\d{4})\b", text)}
    data = tables.summarize_bank(entries, text) or {"banco": _detect(text, tables.BANKS) or "Banco", "tarifas": 0.0,
                                                     "juros": 0.0, "itens": {}, "lancamentos": 0}
    data["months"] = len(months) or 1
    return data, 0.7 if entries else 0.4


def extract_acquirer_text(text: str) -> tuple[dict, float]:
    """Resumo de vendas em PDF ou foto. O canal é o do documento inteiro: com maquininha e venda online misturadas
    (``misto``), não dá para separar, e a comparação com maquininhas fica de fora."""
    mods: dict[str, dict] = {}
    for line in text.splitlines():
        values = [v for v in (parse_number(x) for x in re.findall(MONEY, line)) if v]
        bucket = tables.bucket_for(line, None)
        if bucket and len(values) >= 2:
            gross, fee = max(values), min(values)
            if 0 < fee / gross < 0.15:
                slot = mods.setdefault(bucket, {"bruto": 0.0, "taxa": 0.0, "qtd": 0})
                slot["bruto"] += gross
                slot["taxa"] += fee
                slot["qtd"] += 0 if bucket == "boleto" else 1  # a linha do resumo não diz quantos boletos
    months = len({(m[2], m[1]) for m in re.finditer(r"\b\d{2}/(\d{2})/(\d{4})\b", text)}) or 1
    brand = _detect(text, tables.ACQUIRERS)
    channel = tables.text_channel(text[:20000], brand)
    data = {"adquirente": tables.channel_name(brand, channel), "canal": "online" if channel == "online" else "presencial",
            "months": months, "modalidades": mods,
            "antecipacao": _line_sum(text, r"antecipa"), "aluguel": _line_sum(text, r"aluguel")}
    if channel == "misto":
        data["misto"] = True
    return data, 0.5 if mods else 0.0


RATE_BUCKETS = (
    (r"debito", "debito"), (r"credito a vista|a vista|credito 1x|1x", "credito_vista"),
    (r"2\s*(?:x|a)\s*6|2x a 6x|parcelado.*(?:2|6)x", "credito_2a6"), (r"7\s*(?:x|a)\s*12|7x a 12x", "credito_7a12"),
    (r"\bpix\b", "pix"), (r"voucher|vale", "voucher"),
)


def extract_contracted_rates(text: str) -> tuple[dict, float]:
    rates: dict[str, float] = {}
    antecip = None
    for line in text.splitlines():
        nl = normalize(line)
        pcts = re.findall(r"(\d{1,2}[,.]\d{1,2})\s*%", line)
        if not pcts:
            continue
        value = parse_number(pcts[0])
        if "antecip" in nl:
            antecip = value
            continue
        for pattern, bucket in RATE_BUCKETS:
            if re.search(pattern, nl) and bucket not in rates:
                rates[bucket] = value
                break
    data = {"adquirente": _detect(text, tables.ACQUIRERS) or "Maquininha", "taxas": rates, "antecipacao_am": antecip}
    return data, min(1.0, len(rates) / 3)


TEXT_EXTRACTORS = {
    "pgdas": extract_pgdas, "das": extract_das, "darf": extract_darf, "conta_energia": extract_energy,
    "conta_agua": extract_water, "conta_telecom": extract_telecom, "folha": extract_payroll,
    "extrato_bancario": extract_bank_text, "extrato_maquininha": extract_acquirer_text,
    "taxas_contratadas": extract_contracted_rates,
}
