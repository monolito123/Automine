"""Versão interativa do contrato para o site (página estática gerada das mesmas cláusulas do PDF).

Gera ``contrato/index.html`` na raiz do site e um PDF de modelo com dados fictícios. Use
``python scripts/build_contract_page.py``; a publicação continua sendo pelo ``tools/deploy_cloudflare.py``.
"""
from __future__ import annotations

from datetime import date
from urllib.parse import quote

from markupsafe import Markup

from ..analysis.commission import PLANS, PROGRESSIVE
from ..config import Settings
from ..documents.kinds import DEFAULT_REQUIREMENTS, KINDS, REQUIREMENTS, initial_checklist
from ..models import Client, Contact
from ..util import brl, fmt_phone
from . import clauses
from .render import FRONT_LABELS, build_terms, env, render_contract_pdf

PDF_NAME = "modelo-contrato-automine.pdf"


def page_terms(settings: Settings) -> dict:
    """Valores genéricos no lugar dos dados de cada cliente."""
    co = settings.company
    rates = ", ".join(f"{p['taxa']:.0f}%" for p in PLANS.values())
    rates = rates.rsplit(", ", 1)[0] + " ou " + rates.rsplit(", ", 1)[1]
    return {
        "codigo": "AM-AAAA-NNNNNN", "automine_whatsapp": fmt_phone(co.whatsapp), "prazo_meses": 24,
        "dia_util_documentos": settings.monthly_due_business_day, "carencia_dias_uteis": settings.lock_grace_business_days,
        "prazo_aprovacao": 5, "alcada": brl(settings.approval_limit_brl), "captura_meses": settings.capture_months,
        "comissao_texto": f"{rates} (conforme o plano Bronze, Prata ou Ouro escolhido)",
        "prazo_contestacao": 5, "vencimento_dias": settings.invoice_due_days,
        "multa_referencia": brl(settings.penalty_reference_brl), "foro": co.cidade_foro,
    }


def _sections(t: dict) -> list[dict]:
    out = []
    for i, s in enumerate(clauses.SECTIONS, start=1):
        out.append({
            "id": s["id"], "numero": i, "titulo": s["titulo"],
            "resumo": Markup(env.from_string(s["resumo"]).render(t=t)),
            "clausulas": [Markup(env.from_string(c).render(t=t)) for c in s["clausulas"]],
        })
    return out


def example_contract_pdf(settings: Settings, today: date | None = None) -> bytes:
    client = Client(cnpj="11222333000181", razao_social="EMPRESA EXEMPLO LTDA", nome_fantasia="Exemplo", regime="simples",
                    plan="prata", commission_mode="plano", endereco="Rua Exemplo, 100 — São Paulo/SP", fronts=[],
                    profile={}, company_data={})
    contact = Contact(wa_id="5511900000000", name="Representante Exemplo", cpf="52998224725",
                      email="contato@exemplo.com.br", state_data={})
    terms = build_terms(settings, client, contact, "AM-MODELO", today or date.today())
    return render_contract_pdf(terms)


def render_contract_page(settings: Settings, pdf_name: str | None = PDF_NAME) -> str:
    co = settings.company
    t = page_terms(settings)
    wa_text = "Olá, Automine! Li o contrato no site e quero receber o meu para assinar pelo gov.br."
    return env.get_template("contract_page.html.j2").render(
        t=t, title=clauses.TITLE, version=clauses.VERSION, sections=_sections(t), annex_titles=clauses.ANNEX_TITLES,
        powers=clauses.POWERS, plans=PLANS, progressive=[(None if c == float("inf") else c, r) for c, r in PROGRESSIVE],
        fronts=FRONT_LABELS, wa_number=co.whatsapp, wa_link=f"https://wa.me/{co.whatsapp}?text={quote(wa_text)}",
        email=co.email, pdf_name=pdf_name,
        diagnostico=[(KINDS[k].label, period) for k, period in initial_checklist("simples")],
        mensais=[(label, key in DEFAULT_REQUIREMENTS) for key, (label, _) in REQUIREMENTS.items()],
        facts=[
            (f"{min(p['taxa'] for p in PLANS.values()):.0f}% a {max(p['taxa'] for p in PLANS.values()):.0f}%",
             "de comissão, conforme o plano — só sobre a economia realizada"),
            ("R$ 0", "de taxa fixa, adesão ou mensalidade"),
            (f"{settings.capture_months} meses", "de comissão por economia recorrente; depois, a economia é só sua"),
            (f"{settings.monthly_due_business_day}º dia útil", "prazo para enviar os documentos do mês anterior"),
            (f"{settings.lock_grace_business_days} dias úteis", "para regularizar documentos antes da suspensão do acesso"),
            (f"{t['prazo_aprovacao']} dias úteis", f"para recusar uma economia; até {t['alcada']}/mês, o silêncio vale como aprovação"),
            (f"{t['prazo_contestacao']} dias úteis", "para contestar o demonstrativo mensal"),
            ("30 dias", "de aviso para sair, depois dos 90 dias de mobilização"),
        ],
    )
