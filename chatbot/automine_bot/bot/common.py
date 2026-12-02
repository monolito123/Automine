"""Funções usadas por todos os fluxos: contatos, avisos ao administrador e textos de economia."""
from __future__ import annotations

import re
from datetime import datetime

from sqlalchemy import func, or_, select

from ..analysis.commission import PLANS, commission_on, rate_label
from ..analysis.findings import FRONTS
from ..models import Client, Contact, Notification, Opportunity, OpportunityStatus
from ..transport import queue_document, queue_text
from ..util import brl, clean_cnpj, fmt_cnpj, fmt_phone, normalize, only_digits
from .context import Services

CODE_RE = re.compile(r"\b(OP|FAT|AM)[-\s]?(\d{4}[-\s]?)?(\d{1,6})\b", re.I)
YES = {"1", "sim", "s", "isso", "correto", "certo", "confirmo", "ok", "pode", "isso mesmo", "esta certo", "está certo", "yes"}
NO = {"2", "nao", "não", "n", "errado", "incorreto", "corrigir"}


def is_yes(text: str) -> bool:
    t = normalize(text).strip(" .!")
    return t in YES or t.startswith(("sim", "confirm", "pode ger", "pode seguir", "isso"))


def is_no(text: str) -> bool:
    t = normalize(text).strip(" .!")
    return t in NO or t.startswith(("nao", "não", "errad", "corrig"))


def say(s, wa_id: str, text: str) -> None:
    queue_text(s, wa_id, text)


def get_or_create_contact(s, wa_id: str, push_name: str | None = None) -> Contact:
    contact = s.scalar(select(Contact).where(Contact.wa_id == wa_id))
    if contact is None:
        contact = Contact(wa_id=wa_id, profile_name=(push_name or None), state="novo", state_data={})
        s.add(contact)
        s.flush()
    elif push_name and contact.profile_name != push_name:
        contact.profile_name = push_name[:120]
    return contact


def client_contacts(s, client: Client) -> list[Contact]:
    return list(s.scalars(select(Contact).where(Contact.client_id == client.id).order_by(Contact.is_primary.desc(), Contact.id)))


def tell_client(s, client: Client, text: str) -> None:
    """Mensagem para todos os números cadastrados da empresa."""
    for c in client_contacts(s, client):
        say(s, c.wa_id, text)


def client_label(client: Client) -> str:
    return f"{client.display_name} ({fmt_cnpj(client.cnpj)})"


def find_clients(s, query: str) -> list[Client]:
    """Busca por CNPJ, telefone, #id ou parte do nome."""
    q = (query or "").strip()
    if not q:
        return []
    if q.startswith("#") and q[1:].isdigit():
        c = s.get(Client, int(q[1:]))
        return [c] if c else []
    cnpj = clean_cnpj(q)
    if len(cnpj) == 14:
        c = s.scalar(select(Client).where(Client.cnpj == cnpj))
        if c:
            return [c]
    digits = only_digits(q)
    if len(digits) >= 10:
        contact = s.scalar(select(Contact).where(Contact.wa_id.like(f"%{digits[-10:]}")))
        if contact and contact.client_id:
            return [s.get(Client, contact.client_id)]
    like = f"%{q.lower()}%"
    return list(s.scalars(select(Client).where(or_(func.lower(Client.razao_social).like(like),
                                                       func.lower(Client.nome_fantasia).like(like))).limit(8)))


# --------------------------------------------------------------------------- avisos ao administrador

def notify_admin(sv: Services, s, kind: str, text: str, client: Client | None = None, urgent: bool = False,
                 document: tuple[str, str] | None = None, contract_id: int | None = None,
                 document_id: int | None = None) -> None:
    """Registra o aviso; urgentes (e os que levam arquivo) vão na hora, os demais no resumo do dia."""
    header = f"[{client.display_name}] " if client else ""
    note = Notification(client_id=client.id if client else None, kind=kind, text=header + text, urgent=urgent,
                        document_id=document_id, contract_id=contract_id)
    s.add(note)
    if urgent or document:
        for admin in sv.admin_targets():
            say(s, admin, ("🔔 " if urgent else "") + header + text)
            if document:
                queue_document(s, admin, document[0], document[1])
        note.sent_at = sv.now()


# --------------------------------------------------------------------------- economia

def plan_text(client: Client) -> str:
    return rate_label(client.commission_mode or "plano", client.plan)


def net_of(client: Client, monthly: float) -> float:
    return monthly - commission_on(monthly, client.commission_mode or "plano", client.plan)


def opp_status_label(opp: Opportunity) -> str:
    return {
        OpportunityStatus.ESTIMATED: "estimada", OpportunityStatus.IN_VALIDATION: "em validação pela equipe",
        OpportunityStatus.VALIDATED: "validada — aguardando sua aprovação", OpportunityStatus.APPROVED: "aprovada",
        OpportunityStatus.IMPLEMENTED: "implementada", OpportunityStatus.DISCARDED: "descartada",
    }.get(opp.status, opp.status)


def opp_value_text(opp: Opportunity) -> str:
    parts = []
    if opp.best_monthly >= 1:
        parts.append(f"{brl(opp.best_monthly)}/mês")
    if opp.best_one_off >= 1:
        parts.append(f"{brl(opp.best_one_off)} de recuperação")
    return " + ".join(parts) or "a definir"


def opp_block(opp: Opportunity, index: int | None = None) -> str:
    head = f"*{index}. {opp.title}*" if index else f"*{opp.title}*"
    front = FRONTS.get(opp.front, opp.front)
    tag = "🔎 estimativa preliminar, em validação pela equipe" if opp.status == OpportunityStatus.IN_VALIDATION else \
        ("✅ valor validado" if opp.status == OpportunityStatus.VALIDATED else f"confiança {opp.confidence}")
    return f"{head} ({opp.code})\n{front} · {opp_value_text(opp)}\n_{tag}_"


def opp_detail(opp: Opportunity, client: Client) -> str:
    lines = [f"*{opp.title}* ({opp.code})", opp.description, "", f"Situação: {opp_status_label(opp)}",
             f"Economia: {opp_value_text(opp)}"]
    if opp.best_monthly >= 1:
        fee = commission_on(opp.best_monthly, client.commission_mode or "plano", client.plan)
        lines.append(f"Comissão ({plan_text(client)}): {brl(fee)}/mês · fica com você {brl(opp.best_monthly - fee)}/mês")
    if opp.calculation:
        lines += ["", "*Memória de cálculo*"] + [f"• {c}" for c in opp.calculation]
    actions = (opp.evidence or {}).get("actions") or []
    if actions:
        lines += ["", "*Como implementar*"] + [f"• {a}" for a in actions]
    if opp.validation_note:
        lines += ["", f"Nota da equipe: {opp.validation_note}"]
    return "\n".join(lines)


def totals(opps: list[Opportunity]) -> tuple[float, float]:
    return sum(o.best_monthly for o in opps), sum(o.best_one_off for o in opps)


def find_opportunity(s, client: Client | None, code_text: str) -> Opportunity | None:
    m = re.search(r"OP[-\s]?(\d{1,6})", code_text or "", re.I)
    if not m:
        return None
    code = f"OP-{int(m.group(1)):06d}"
    q = select(Opportunity).where(Opportunity.code == code)
    if client is not None:
        q = q.where(Opportunity.client_id == client.id)
    return s.scalar(q)


def plans_menu() -> str:
    lines = ["*Escolha o modelo de comissão* (só sobre a economia realizada):"]
    for i, (key, p) in enumerate(PLANS.items(), start=1):
        star = " ⭐ mais escolhido" if key == "prata" else ""
        lines.append(f"*{i}* {p['nome']} — {p['taxa']:.0f}%{star}\n   _{p['suporte']}_")
    lines.append("*4* Progressiva — 20% até R$ 100 mil de economia acumulada por item, 15% até R$ 500 mil e 10% acima")
    return "\n".join(lines)


def phone(wa_id: str) -> str:
    return fmt_phone(wa_id)


def iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt else None
