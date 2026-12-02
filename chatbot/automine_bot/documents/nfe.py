"""Leitura do XML da NF-e/NFC-e (modelo 55/65) — formato oficial, leitura exata e sem custo."""
from __future__ import annotations

from defusedxml import ElementTree as ET

NS = {"n": "http://www.portalfiscal.inf.br/nfe"}


def _t(node, path: str) -> str | None:
    if node is None:
        return None
    found = node.find(path, NS)
    return found.text.strip() if found is not None and found.text else None


def _f(node, path: str) -> float:
    try:
        return float(_t(node, path) or 0)
    except ValueError:
        return 0.0


def is_nfe(data: bytes) -> bool:
    head = data[:4000].decode("utf-8", "ignore")
    return "portalfiscal.inf.br/nfe" in head and ("<infNFe" in head or "<nfeProc" in head or "<NFe" in head)


def parse_nfe(data: bytes, client_cnpj: str | None = None) -> dict:
    root = ET.fromstring(data)
    inf = root.find(".//n:infNFe", NS)
    if inf is None:
        raise ValueError("XML sem infNFe")
    ide, emit, dest = inf.find("n:ide", NS), inf.find("n:emit", NS), inf.find("n:dest", NS)
    total = inf.find("n:total/n:ICMSTot", NS)
    emit_cnpj = _t(emit, "n:CNPJ") or _t(emit, "n:CPF")
    dest_cnpj = _t(dest, "n:CNPJ") or _t(dest, "n:CPF")
    if client_cnpj and emit_cnpj == client_cnpj:
        tipo = "saida" if _t(ide, "n:tpNF") != "0" else "entrada"
    else:
        tipo = "entrada"
    items = []
    for det in inf.findall("n:det", NS):
        prod = det.find("n:prod", NS)
        icms = det.find("n:imposto/n:ICMS", NS)
        icms_group = list(icms)[0] if icms is not None and len(icms) else None
        items.append({
            "codigo": _t(prod, "n:cProd"),
            "gtin": _t(prod, "n:cEAN"),
            "descricao": _t(prod, "n:xProd"),
            "ncm": _t(prod, "n:NCM"),
            "cfop": _t(prod, "n:CFOP"),
            "unidade": _t(prod, "n:uCom"),
            "quantidade": _f(prod, "n:qCom"),
            "valor_unitario": _f(prod, "n:vUnCom"),
            "valor": _f(prod, "n:vProd") - _f(prod, "n:vDesc"),
            "cst": _t(icms_group, "n:CST"),
            "csosn": _t(icms_group, "n:CSOSN"),
            "icms_st": bool(_f(icms_group, "n:vICMSST") or _f(icms_group, "n:vICMSSTRet")),
        })
    issued = _t(ide, "n:dhEmi") or _t(ide, "n:dEmi") or ""
    key = (inf.get("Id") or "").replace("NFe", "")
    return {
        "chave": key,
        "modelo": _t(ide, "n:mod"),
        "numero": _t(ide, "n:nNF"),
        "data": issued[:10],
        "tipo": tipo,
        "emitente": {"cnpj": emit_cnpj, "nome": _t(emit, "n:xNome")},
        "destinatario": {"cnpj": dest_cnpj, "nome": _t(dest, "n:xNome")},
        "valor_total": _f(total, "n:vNF"),
        "frete": _f(total, "n:vFrete"),
        "itens": items,
    }
