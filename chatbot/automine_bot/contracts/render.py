"""Gera o contrato (e outros PDFs da marca) com Jinja2 + WeasyPrint, sem serviço externo."""
from __future__ import annotations

import hashlib
import json
import logging
from datetime import date
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, select_autoescape
from markupsafe import Markup

from ..analysis.commission import PLANS, commission_on, rate_label
from ..config import Settings
from ..documents.kinds import DEFAULT_REQUIREMENTS, KINDS, REQUIREMENTS, initial_checklist
from ..models import Client, Contact
from ..timeutil import fmt_date
from ..util import brl, fmt_cnpj, fmt_cpf, fmt_phone
from . import clauses

log = logging.getLogger(__name__)

HERE = Path(__file__).parent
ASSETS = HERE / "assets"
MONTHS = ("janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro",
          "novembro", "dezembro")
FRONT_LABELS = ["Tributário (Simples Nacional, guias, créditos e regime)", "Maquininhas, gateways e meios de pagamento",
                "Fornecedores, fretes e estoque", "Energia elétrica, água, telefonia e internet",
                "Tarifas e encargos bancários"]

env = Environment(loader=FileSystemLoader(HERE / "templates"), autoescape=select_autoescape(["html", "j2"]))


def long_date(d: date) -> str:
    return f"{d.day} de {MONTHS[d.month - 1]} de {d.year}"


def build_terms(settings: Settings, client: Client, contact: Contact, code: str, today: date,
                automine_signed: bool = False) -> dict:
    co = settings.company
    mode = client.commission_mode or "plano"
    plan = (client.plan or "prata").lower()
    example = 10_000.0
    fee = commission_on(example, mode, plan)
    rate_text = rate_label(mode, plan)
    t = {
        "codigo": code, "versao": clauses.VERSION, "data": fmt_date(today), "data_extenso": long_date(today),
        "cidade_assinatura": co.cidade_foro.split("/")[0],
        "contratante": {
            "razao_social": client.razao_social, "cnpj": fmt_cnpj(client.cnpj), "endereco": client.endereco or "",
            "representante_nome": contact.name or "", "representante_cpf": fmt_cpf(contact.cpf),
            "email": contact.email or "-", "whatsapp": fmt_phone(contact.wa_id),
        },
        "automine": {
            "razao_social": co.razao_social, "cnpj": fmt_cnpj(co.cnpj) if co.cnpj else "", "endereco": co.endereco,
            "representante_nome": co.representante_nome, "representante_cargo": co.representante_cargo,
            "email": co.email, "site": co.site,
        },
        "automine_whatsapp": fmt_phone(co.whatsapp),
        "automine_assinado": automine_signed,
        "plano": plan, "comissao_modo": mode,
        "comissao_texto": rate_text if mode == "progressiva" else f"{PLANS[plan]['taxa']:.0f}% (plano {PLANS[plan]['nome']})",
        "captura_meses": settings.capture_months, "prazo_meses": 24,
        "dia_util_documentos": settings.monthly_due_business_day, "carencia_dias_uteis": settings.lock_grace_business_days,
        "prazo_aprovacao": 5, "alcada": brl(settings.approval_limit_brl), "prazo_contestacao": 5,
        "vencimento_dias": settings.invoice_due_days, "multa_referencia": brl(settings.penalty_reference_brl),
        "multa_exemplo": brl(settings.penalty_reference_brl * 60 / 90), "foro": co.cidade_foro,
        "frentes": FRONT_LABELS,
        "exemplo_economia": brl(example), "exemplo_comissao": brl(fee), "exemplo_liquido": brl(example - fee),
        "exemplo_linha": brl(commission_on(1500.0, mode, plan)).replace("R$ ", ""),
        "diagnostico": [{"label": KINDS[k].label, "periodo": period, "how_to": KINDS[k].how_to}
                        for k, period in initial_checklist(client.regime)],
        "mensais": [{"label": label, "quando": "Sempre" if key in DEFAULT_REQUIREMENTS else
                     "Se a empresa tiver esse custo (passa a ser exigido após o primeiro envio)"}
                    for key, (label, _) in REQUIREMENTS.items()],
    }
    t["hash"] = content_hash(t)
    return t


def _render_clauses(t: dict) -> list[dict]:
    out = []
    for i, section in enumerate(clauses.SECTIONS, start=1):
        out.append({
            **section, "numero": i,
            "resumo_render": Markup(env.from_string(section["resumo"]).render(t=t)),
            "clausulas_render": [Markup(env.from_string(c).render(t=t)) for c in section["clausulas"]],
        })
    return out


def content_hash(t: dict) -> str:
    """Impressão digital do conteúdo (termos + texto das cláusulas), independente do PDF gerado."""
    data = {k: v for k, v in t.items() if k != "hash"}
    payload = json.dumps(data, sort_keys=True, ensure_ascii=False, default=str) + json.dumps(clauses.SECTIONS, ensure_ascii=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def _css(footer_left: str) -> str:
    return env.get_template("base.css").render(assets=ASSETS.as_uri(), footer_left=footer_left.replace('"', "'"))


def render_contract_html(t: dict) -> str:
    footer = f"{t['automine']['razao_social']} · Contrato {t['codigo']} · v{t['versao']} · {t['hash'][:16]}"
    return env.get_template("contract.html.j2").render(
        t=t, title=clauses.TITLE, sections=_render_clauses(t), annex_titles=clauses.ANNEX_TITLES, plans=PLANS,
        powers=clauses.POWERS, css=Markup(_css(footer)), assets=ASSETS.as_uri())


def html_to_pdf(html: str) -> bytes:
    import logging as _logging

    from weasyprint import HTML

    _logging.getLogger("weasyprint").setLevel(_logging.ERROR)
    _logging.getLogger("fontTools").setLevel(_logging.ERROR)
    return HTML(string=html, base_url=str(HERE)).write_pdf()


def render_contract_pdf(t: dict) -> bytes:
    return html_to_pdf(render_contract_html(t))


def render_branded(template: str, footer: str, **ctx) -> bytes:
    """PDFs da marca (fatura, demonstrativo, relatório) com o mesmo estilo do contrato."""
    html = env.get_template(template).render(css=Markup(_css(footer)), assets=ASSETS.as_uri(), **ctx)
    return html_to_pdf(html)
