"""Consulta gratuita de CNPJ (BrasilAPI, com a ReceitaWS como reserva). Sem chave e sem custo."""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import date

import httpx

from .util import clean_cnpj

log = logging.getLogger(__name__)


@dataclass
class CompanyInfo:
    cnpj: str
    razao_social: str = ""
    nome_fantasia: str | None = None
    cnae_codigo: str | None = None
    cnae_descricao: str | None = None
    municipio: str | None = None
    uf: str | None = None
    endereco: str | None = None
    data_abertura: date | None = None
    situacao: str | None = None
    regime: str = "desconhecido"  # simples | mei | presumido | real | desconhecido
    porte: str | None = None
    raw: dict = field(default_factory=dict)


def _date(value) -> date | None:
    try:
        return date.fromisoformat(str(value)[:10]) if value else None
    except ValueError:
        try:
            d, m, y = str(value).split("/")
            return date(int(y), int(m), int(d))
        except ValueError:
            return None


def _from_brasilapi(cnpj: str, data: dict) -> CompanyInfo:
    regime = "desconhecido"
    if data.get("opcao_pelo_mei"):
        regime = "mei"
    elif data.get("opcao_pelo_simples"):
        regime = "simples"
    else:
        for item in data.get("regime_tributario") or []:  # último ano informado
            forma = (item.get("forma_de_tributacao") or "").lower()
            if "presumido" in forma:
                regime = "presumido"
            elif "real" in forma:
                regime = "real"
    endereco = ", ".join(str(p) for p in (
        f"{data.get('descricao_tipo_de_logradouro') or ''} {data.get('logradouro') or ''}".strip(),
        data.get("numero"), data.get("complemento"), data.get("bairro"),
        f"{data.get('municipio') or ''}/{data.get('uf') or ''}", data.get("cep")) if p)
    return CompanyInfo(
        cnpj=cnpj,
        razao_social=data.get("razao_social") or "",
        nome_fantasia=data.get("nome_fantasia") or None,
        cnae_codigo=str(data.get("cnae_fiscal") or "") or None,
        cnae_descricao=data.get("cnae_fiscal_descricao"),
        municipio=data.get("municipio"),
        uf=data.get("uf"),
        endereco=endereco or None,
        data_abertura=_date(data.get("data_inicio_atividade")),
        situacao=data.get("descricao_situacao_cadastral"),
        regime=regime,
        porte=data.get("porte"),
        raw={k: data.get(k) for k in ("cnaes_secundarios", "qsa", "capital_social", "natureza_juridica")},
    )


def _from_receitaws(cnpj: str, data: dict) -> CompanyInfo:
    atividade = (data.get("atividade_principal") or [{}])[0]
    simples = (data.get("simples") or {}).get("optante")
    mei = (data.get("simei") or {}).get("optante")
    return CompanyInfo(
        cnpj=cnpj,
        razao_social=data.get("nome") or "",
        nome_fantasia=data.get("fantasia") or None,
        cnae_codigo="".join(ch for ch in atividade.get("code", "") if ch.isdigit()) or None,
        cnae_descricao=atividade.get("text"),
        municipio=data.get("municipio"),
        uf=data.get("uf"),
        endereco=", ".join(p for p in (data.get("logradouro"), data.get("numero"), data.get("bairro"),
                                       data.get("municipio"), data.get("uf")) if p) or None,
        data_abertura=_date(data.get("abertura")),
        situacao=data.get("situacao"),
        regime="mei" if mei else "simples" if simples else "desconhecido",
        porte=data.get("porte"),
    )


def lookup_cnpj(cnpj: str, timeout: float = 15.0) -> CompanyInfo | None:
    cnpj = clean_cnpj(cnpj)
    sources = (
        (f"https://brasilapi.com.br/api/cnpj/v1/{cnpj}", _from_brasilapi),
        (f"https://receitaws.com.br/v1/cnpj/{cnpj}", _from_receitaws),
    )
    for url, parser in sources:
        try:
            resp = httpx.get(url, timeout=timeout, headers={"User-Agent": "automine-bot"})
        except httpx.HTTPError as exc:
            log.warning("consulta de CNPJ falhou em %s: %s", url.split("/")[2], exc)
            continue
        if resp.status_code == 200:
            data = resp.json()
            if data.get("status") == "ERROR":
                continue
            return parser(cnpj, data)
        if resp.status_code == 404:
            return None
    return None
