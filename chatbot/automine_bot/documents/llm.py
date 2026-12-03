"""IA paga OPCIONAL (Claude Haiku 5.5) para documentos que as regras locais não leram bem.

Desligada por padrão (``LLM_ENABLED=0``): o bot funciona inteiro sem ela, mandando esses casos
para revisão humana. Ligada, custa centavos: ~4 mil tokens de entrada por documento a
US$ 0,10/milhão (US$ 0,0004) + saída a US$ 0,50/milhão. Há teto por cliente/mês e por dia.
"""
from __future__ import annotations

import base64
import logging
import os
from datetime import datetime, time, timezone
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import func, select

from ..config import Settings
from ..models import LLMUsage
from . import tables
from ..timeutil import LOCAL_TZ, local_now, utcnow

log = logging.getLogger(__name__)

# US$ por milhão de tokens (entrada, saída) — prompts de até 100 mil tokens
PRICES = {"claude-haiku-5-5": (0.10, 0.50), "claude-sonnet-5-5": (2.00, 10.00)}
MAX_TEXT_CHARS = 14_000

Kind = Literal["pgdas", "das", "darf", "conta_energia", "conta_agua", "conta_telecom", "folha", "extrato_bancario",
               "extrato_maquininha", "taxas_contratadas", "faturamento", "outro"]
Bucket = Literal["debito", "credito_vista", "credito_2a6", "credito_7a12", "pix", "voucher"]


class Modalidade(BaseModel):
    modalidade: Literal["debito", "credito_vista", "credito_2a6", "credito_7a12", "pix", "voucher", "boleto"]
    valor_bruto: float
    taxa_cobrada: float = Field(description="valor em R$ descontado pela adquirente")
    canal: Literal["presencial", "online"] = Field(
        "presencial", description="presencial: maquininha/POS; online: link de pagamento, loja virtual, checkout, boleto")
    quantidade: int | None = Field(None, description="número de vendas ou de boletos pagos, se o documento informar")


class Taxa(BaseModel):
    modalidade: Bucket
    taxa_percentual: float


class LeituraDocumento(BaseModel):
    tipo: Kind
    competencia: str | None = Field(None, description="mês de referência no formato AAAA-MM")
    valor_total: float | None = Field(None, description="valor total do documento/conta/guia em R$")
    pago: bool = False
    multa_e_juros: float | None = None
    codigo_receita: str | None = None
    receita_do_mes: float | None = Field(None, description="PGDAS-D: receita bruta do período (RPA)")
    receita_12_meses: float | None = Field(None, description="PGDAS-D: RBT12")
    folha_12_meses: float | None = Field(None, description="PGDAS-D: FS12")
    anexo_simples: str | None = Field(None, description="I, II, III, IV ou V")
    consumo: float | None = Field(None, description="kWh (energia) ou m³ (água)")
    demanda_contratada_kw: float | None = None
    demanda_medida_kw: float | None = None
    energia_reativa_rs: float | None = None
    linhas_telefonicas: int | None = None
    total_folha: float | None = None
    pro_labore: float | None = None
    tarifas_bancarias: float | None = None
    juros_bancarios: float | None = None
    empresa_emissora: str | None = Field(None, description="banco, adquirente, distribuidora ou operadora")
    vendas_por_modalidade: list[Modalidade] = []
    taxas_contratadas: list[Taxa] = []
    confianca: float = Field(description="0 a 1: certeza da leitura")


SYSTEM = (
    "Você lê documentos financeiros e fiscais de pequenas empresas brasileiras (PGDAS-D, DAS, DARF, contas de luz, "
    "água e telefone, folha de pagamento, extratos bancários e de maquininha). Extraia só o que está escrito no "
    "documento; deixe nulo o que não aparecer. Valores em reais como número (1.234,56 -> 1234.56)."
)


def _to_extracted(r: LeituraDocumento) -> dict:
    k = r.tipo
    base = {"competencia": r.competencia}
    if k == "pgdas":
        anexo = (r.anexo_simples or "I").upper()
        return {**base, "rpa": r.receita_do_mes, "rbt12": r.receita_12_meses, "fs12": r.folha_12_meses,
                "anexos": {anexo: r.receita_do_mes or 0.0}, "valor_das": r.valor_total, "monofasica": 0.0, "st": 0.0}
    if k in ("das", "darf"):
        return {**base, "valor": r.valor_total, "pago": r.pago, "multa": r.multa_e_juros or 0.0, "juros": 0.0,
                "codigo": r.codigo_receita or ("DAS" if k == "das" else None)}
    if k == "conta_energia":
        return {**base, "total": r.valor_total, "consumo_kwh": r.consumo, "demanda_contratada_kw": r.demanda_contratada_kw,
                "demanda_medida_kw": r.demanda_medida_kw, "reativo_rs": r.energia_reativa_rs or 0.0,
                "multa_juros_rs": r.multa_e_juros or 0.0, "distribuidora": r.empresa_emissora,
                "grupo": "A" if r.demanda_contratada_kw else "B"}
    if k == "conta_agua":
        return {**base, "total": r.valor_total, "consumo_m3": r.consumo, "multa_juros_rs": r.multa_e_juros or 0.0}
    if k == "conta_telecom":
        return {**base, "total": r.valor_total, "linhas": r.linhas_telefonicas, "operadora": r.empresa_emissora,
                "multa_juros_rs": r.multa_e_juros or 0.0}
    if k == "folha":
        return {**base, "total": r.total_folha, "pro_labore": r.pro_labore}
    if k == "extrato_bancario":
        return {"banco": r.empresa_emissora or "Banco", "months": 1, "tarifas": r.tarifas_bancarias or 0.0,
                "juros": r.juros_bancarios or 0.0, "itens": {}}
    if k == "extrato_maquininha":
        brand = tables.detect_brand(r.empresa_emissora or "", tables.ACQUIRERS) or r.empresa_emissora
        parts: dict[str, dict] = {}
        for m in r.vendas_por_modalidade:
            channel = "online" if m.modalidade == "boleto" or brand in tables.ONLINE_ONLY else m.canal
            part = parts.setdefault(channel, {"adquirente": tables.channel_name(brand, channel), "canal": channel,
                                              "months": 1, "modalidades": {}, "antecipacao": 0.0, "aluguel": 0.0})
            slot = part["modalidades"].setdefault(m.modalidade, {"bruto": 0.0, "taxa": 0.0, "qtd": 0})
            slot["bruto"] += m.valor_bruto
            slot["taxa"] += m.taxa_cobrada
            slot["qtd"] += m.quantidade or 0
        main = parts.get("presencial") or parts.get("online") or {
            "adquirente": tables.channel_name(brand, "presencial"), "canal": "presencial", "months": 1, "modalidades": {},
            "antecipacao": 0.0, "aluguel": 0.0}
        if "presencial" in parts and "online" in parts:
            main["online"] = parts["online"]
        return main
    if k == "taxas_contratadas":
        return {"adquirente": r.empresa_emissora or "Maquininha",
                "taxas": {t.modalidade: t.taxa_percentual for t in r.taxas_contratadas}}
    if k == "faturamento":
        return {**base, "receita": r.receita_do_mes or r.valor_total}
    return base


class LLMReader:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._client = None

    @property
    def available(self) -> bool:
        return self.settings.llm_enabled and bool(os.environ.get("ANTHROPIC_API_KEY"))

    def spent(self, session, client_id: int | None = None, since: datetime | None = None) -> float:
        q = select(func.coalesce(func.sum(LLMUsage.cost_usd), 0.0))
        if client_id is not None:
            q = q.where(LLMUsage.client_id == client_id)
        if since is not None:
            q = q.where(LLMUsage.created_at >= since)
        return float(session.scalar(q) or 0.0)

    def within_budget(self, session, client_id: int | None) -> bool:
        now = local_now()
        to_utc = lambda d: datetime.combine(d, time.min, LOCAL_TZ).astimezone(timezone.utc).replace(tzinfo=None)  # noqa: E731
        day_start, month_start = to_utc(now.date()), to_utc(now.date().replace(day=1))
        if self.spent(session, since=day_start) >= self.settings.llm_budget_day_usd:
            return False
        return client_id is None or self.spent(session, client_id, month_start) < self.settings.llm_budget_client_month_usd

    def _record(self, session, client_id, purpose: str, model: str, usage) -> None:
        price_in, price_out = PRICES.get(model, PRICES["claude-haiku-5-5"])
        cache_read = getattr(usage, "cache_read_input_tokens", 0) or 0
        cache_write = getattr(usage, "cache_creation_input_tokens", 0) or 0
        cost = (usage.input_tokens * price_in + usage.output_tokens * price_out
                + cache_read * price_in * 0.1 + cache_write * price_in * 1.25) / 1_000_000
        session.add(LLMUsage(client_id=client_id, purpose=purpose, model=model, input_tokens=usage.input_tokens,
                             output_tokens=usage.output_tokens, cache_read_tokens=cache_read,
                             cache_write_tokens=cache_write, cost_usd=round(cost, 6), created_at=utcnow()))

    def _call(self, **kwargs):
        import anthropic

        if self._client is None:
            self._client = anthropic.Anthropic()
        try:
            return self._client.messages.parse(output_config={"effort": "low"}, **kwargs)
        except anthropic.BadRequestError:
            return self._client.messages.parse(**kwargs)  # modelo sem suporte a effort

    def read_document(self, session, client_id: int | None, text: str, image: bytes | None = None,
                      image_mime: str | None = None) -> tuple[str, dict, float] | None:
        if not self.available or not self.within_budget(session, client_id):
            return None
        content: list[dict] = []
        if image is not None and image_mime in ("image/jpeg", "image/png", "image/webp", "image/gif"):
            content.append({"type": "image", "source": {"type": "base64", "media_type": image_mime,
                                                        "data": base64.b64encode(image).decode()}})
        if text.strip():
            content.append({"type": "text", "text": f"<documento>\n{text[:MAX_TEXT_CHARS]}\n</documento>"})
        if not content:
            return None
        content.append({"type": "text", "text": "Classifique e extraia os campos deste documento."})
        model = self.settings.llm_model_fast
        try:
            resp = self._call(model=model, max_tokens=2000, system=SYSTEM,
                              messages=[{"role": "user", "content": content}], output_format=LeituraDocumento)
        except Exception as exc:  # noqa: BLE001 — falha da IA nunca derruba o atendimento
            log.warning("leitura por IA falhou: %s", exc)
            return None
        self._record(session, client_id, "documento", model, resp.usage)
        if resp.stop_reason == "refusal" or resp.parsed_output is None:
            return None
        parsed: LeituraDocumento = resp.parsed_output
        return parsed.tipo, _to_extracted(parsed), max(0.0, min(1.0, parsed.confianca))
