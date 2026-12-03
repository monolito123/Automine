"""Economia realizada, demonstrativo mensal, fatura com PIX e acompanhamento de pagamento (cláusulas 7 e 8)."""
from __future__ import annotations

import base64
import logging
from datetime import date

from sqlalchemy import func, select

from ..analysis.commission import commission_on
from ..analysis.engine import build_months
from ..analysis.measurement import MEASURABLE, measure
from ..calendar_br import add_business_days, competence_due_date
from ..models import Client, ClientStatus, Invoice, Opportunity, OpportunityStatus, Realization, audit, next_code, run_once
from ..pix import br_code
from ..timeutil import competence_label, competence_of, fmt_date, previous_competence, to_local
from ..transport import queue_document
from ..util import brl, fmt_cnpj
from .common import client_contacts, notify_admin, plan_text, say, tell_client
from .context import Services

log = logging.getLogger(__name__)
OPEN = ("emitida", "enviada", "contestada", "vencida")


def _months_from(start: str, comp: str) -> int:
    return (int(comp[:4]) - int(start[:4])) * 12 + int(comp[5:7]) - int(start[5:7])


def capture_start(opp: Opportunity) -> str | None:
    ev = opp.evidence or {}
    if ev.get("captura_inicio"):
        return ev["captura_inicio"]
    return competence_of(to_local(opp.implemented_at).date()) if opp.implemented_at else None


def capture_end(sv: Services, opp: Opportunity) -> str | None:
    """Última competência do período de captura da economia (cláusula 7.2)."""
    start = capture_start(opp)
    if not start:
        return None
    year, month = divmod(int(start[:4]) * 12 + int(start[5:7]) - 1 + sv.settings.capture_months - 1, 12)
    return f"{year:04d}-{month + 1:02d}"


def capture_tail(sv: Services, s, client: Client) -> list[Opportunity]:
    """Economias implementadas com mês ainda a faturar: a fatura de cada mês sai no mês seguinte (cláusula 11.3-a)."""
    last_billable = previous_competence(sv.today())
    opps = s.scalars(select(Opportunity).where(Opportunity.client_id == client.id,
                                               Opportunity.status == OpportunityStatus.IMPLEMENTED).order_by(Opportunity.id))
    return [o for o in opps if (capture_end(sv, o) or "") >= last_billable]


def collecting(sv: Services, s, client: Client) -> bool:
    """Depois do encerramento, ainda há o que cobrar ou conciliar: captura em curso, realização sem fatura ou fatura
    em aberto. Enquanto isso o robô fatura todo mês e atende o cliente nas faturas e na medição."""
    unbilled = s.scalar(select(Realization.id).where(Realization.client_id == client.id,
                                                     Realization.invoice_id.is_(None)).limit(1))
    return unbilled is not None or bool(open_invoices(s, client)) or bool(capture_tail(sv, s, client))


def register_presumed(sv: Services, s, client: Client, comp: str) -> list[Realization]:
    """Cláusula 7.4: implementada a economia, presume-se mantida a economia mensal validada no período de captura."""
    out = []
    opps = s.scalars(select(Opportunity).where(Opportunity.client_id == client.id,
                                               Opportunity.status == OpportunityStatus.IMPLEMENTED))
    for opp in opps:
        start = capture_start(opp)
        if not start or opp.best_monthly < 1:
            continue
        idx = _months_from(start, comp)
        if idx < 0 or idx >= sv.settings.capture_months:
            continue
        exists = s.scalar(select(Realization).where(Realization.opportunity_id == opp.id, Realization.period == comp))
        if exists is not None:
            continue
        r = Realization(opportunity_id=opp.id, client_id=client.id, period=comp, amount=round(opp.best_monthly, 2),
                        method="presumida", note=f"mês {idx + 1} de {sv.settings.capture_months} (cl. 7.4)")
        s.add(r)
        out.append(r)
    s.flush()
    return out


NOTE_LIMIT = 600  # a memória de cálculo da medição vai para o demonstrativo (cl. 8.1: linha de base e método)
LOW_SHARE = 0.5  # medido abaixo da metade do esperado: a equipe confere antes de o cliente ser avisado
PURCHASE_KINDS = ("preco_compra", "benchmark_compra")


def register_measured(sv: Services, s, client: Client) -> list[tuple[Opportunity, Realization]]:
    """Cláusulas 7.3 e 7.4: com o documento do mês, a economia deixa de ser presumida e passa a ser medida.

    Mede só meses já fechados, dentro do período de captura. Não mexe no que a equipe lançou (/realizado) nem no que já
    foi faturado — se a medição de um mês faturado diverge, a equipe é avisada para conciliar.
    """
    opps = [o for o in s.scalars(select(Opportunity).where(Opportunity.client_id == client.id,
                                                          Opportunity.status == OpportunityStatus.IMPLEMENTED))
            if o.kind in MEASURABLE]
    if not opps:
        return []
    months = build_months(s, client)
    today = sv.today()
    current = competence_of(today)
    changed = []
    for opp in opps:
        start = capture_start(opp)
        for comp in sorted(months):
            if not start or comp >= current or not 0 <= _months_from(start, comp) < sv.settings.capture_months:
                continue
            if opp.kind in PURCHASE_KINDS and today <= competence_due_date(
                    comp, sv.settings.monthly_due_business_day, client.uf or "SP"):
                continue  # notas de compra chegam aos poucos: mede depois do prazo de envio do mês
            m = measure(opp.kind, opp.baseline or {}, opp.evidence or {}, months[comp])
            if m is None:
                continue
            r = s.scalar(select(Realization).where(Realization.opportunity_id == opp.id, Realization.period == comp))
            if r is not None and r.invoice_id is not None:
                if abs(r.amount - m.amount) > max(10.0, 0.1 * r.amount) and run_once(
                        s, "medicao_faturada", f"{opp.id}:{comp}:{m.amount:.2f}"):
                    notify_admin(sv, s, "medicao_divergente",
                                 f"{opp.code} {competence_label(comp)}: os documentos medem {brl(m.amount)}, mas a fatura "
                                 f"já cobrou {brl(r.amount)} ({r.method}). Concilie com o cliente: /ops {opp.code}",
                                 client=client)
                continue
            if r is not None and r.created_by != "sistema":
                continue  # o lançamento da equipe prevalece
            if r is not None and r.method == "medida" and abs(r.amount - m.amount) < 0.01:
                continue
            if r is None:
                r = Realization(opportunity_id=opp.id, client_id=client.id, period=comp, created_by="sistema")
                s.add(r)
            r.amount, r.method, r.note = m.amount, "medida", m.summary[:NOTE_LIMIT]
            audit(s, "sistema", "economia_medida", client.id, "opportunity", opp.code, competencia=comp, valor=m.amount)
            changed.append((opp, r, m))
    s.flush()
    if changed:
        _announce_measured(sv, s, client, changed)
    return [(o, r) for o, r, _ in changed]


def _announce_measured(sv: Services, s, client: Client, changed: list) -> None:
    low = [(o, r) for o, r, _ in changed if o.best_monthly >= 1 and r.amount < LOW_SHARE * o.best_monthly]
    notify_admin(sv, s, "economia_medida", "📏 Economia medida com os documentos do mês:\n" + "\n".join(
        f"• {o.code} {competence_label(r.period)}: {brl(r.amount)} (esperado {brl(o.best_monthly)}/mês) — {m.source}"
        for o, r, m in changed) + ("\n⚠️ Abaixo da metade do esperado: confira se as taxas ou os preços voltaram a subir "
                                   "antes de falar com o cliente." if low else ""), client=client, urgent=bool(low))
    shown = [(o, r, m) for o, r, m in changed if (o, r) not in low]
    if shown:
        tell_client(s, client, "📏 *Economia medida nos seus documentos*\n" + "\n".join(
            f"• {competence_label(r.period)} — {o.title} ({o.code}): *{brl(r.amount)}* ({m.source})" for o, r, m in shown)
            + "\n\nO valor medido substitui a estimativa no demonstrativo do mês. Para ver a conta: *DETALHES* e o código.")


def _accumulated_before(s, opp_id: int, period: str, exclude_id: int) -> float:
    return float(s.scalar(select(func.coalesce(func.sum(Realization.amount), 0.0)).where(
        Realization.opportunity_id == opp_id, Realization.period < period, Realization.id != exclude_id)) or 0.0)


def _qr_data_uri(payload: str) -> str:
    import qrcode
    import qrcode.image.svg

    img = qrcode.make(payload, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=1)
    return "data:image/svg+xml;base64," + base64.b64encode(img.to_string()).decode()


def invoice_pdf(sv: Services, client: Client, invoice: Invoice) -> bytes:
    from ..contracts.render import render_branded

    co = sv.settings.company
    d = invoice.details or {}
    return render_branded(
        "invoice.html.j2", f"{co.razao_social} · Fatura {invoice.code} · {competence_label(invoice.period)}",
        inv=invoice, d=d, client=client, cnpj=fmt_cnpj(client.cnpj), co=co, co_cnpj=fmt_cnpj(co.cnpj) if co.cnpj else "",
        period=competence_label(invoice.period), brl=brl, fmt_date=fmt_date, plan=plan_text(client),
        qr=_qr_data_uri(invoice.pix_payload) if invoice.pix_payload else None)


def generate_invoice(sv: Services, s, client: Client, comp: str, actor: str = "sistema") -> Invoice | None:
    """Fatura das economias realizadas até a competência ``comp`` ainda não cobradas.

    Uma fatura cancelada da mesma competência é reemitida no mesmo registro (novo código; histórico em ``details``).
    """
    previous = s.scalar(select(Invoice).where(Invoice.client_id == client.id, Invoice.period == comp))
    if previous is not None and previous.status != "cancelada":
        return None
    register_measured(sv, s, client)  # medido primeiro: a presunção só cobre o mês sem documento
    register_presumed(sv, s, client, comp)
    rows = list(s.scalars(select(Realization).where(Realization.client_id == client.id, Realization.invoice_id.is_(None),
                                                    Realization.period <= comp).order_by(Realization.period, Realization.id)))
    if not rows:
        return None
    mode, plan = client.commission_mode or "plano", client.plan
    items, saving, fee_total = [], 0.0, 0.0
    for r in rows:
        opp = s.get(Opportunity, r.opportunity_id)
        before = _accumulated_before(s, r.opportunity_id, r.period, r.id) if mode == "progressiva" else 0.0
        fee = commission_on(r.amount, mode, plan, before)
        items.append({"op": opp.code if opp else "-", "titulo": opp.title if opp else "-", "competencia": r.period,
                      "metodo": r.method, "nota": r.note or "", "economia": round(r.amount, 2), "comissao": fee,
                      "realizacao_id": r.id})
        saving += r.amount
        fee_total += fee
    fee_total = round(fee_total, 2)
    if fee_total < 0.01:
        return None
    today = sv.today()
    uf = client.uf or "SP"
    fields = dict(code=next_code(s, f"fatura-{today.year}", f"FAT-{today.year}-"), savings_period=round(saving, 2),
                  amount=fee_total, status="emitida", due_date=date.fromordinal(today.toordinal() + sv.settings.invoice_due_days),
                  contest_deadline=add_business_days(today, 5, uf), pix_payload=None, sent_at=None, paid_at=None,
                  details={"itens": items, "emitida_em": today.isoformat()})
    if previous is not None:
        history = list((previous.details or {}).get("canceladas") or [])
        fields["details"]["canceladas"] = history
        inv = previous
        for key, value in fields.items():
            setattr(inv, key, value)
    else:
        inv = Invoice(client_id=client.id, period=comp, created_at=sv.now(), **fields)
        s.add(inv)
    s.flush()
    for r in rows:
        r.invoice_id = inv.id
    co = sv.settings.company
    if co.pix_chave:
        try:
            inv.pix_payload = br_code(co.pix_chave, co.razao_social, co.pix_cidade, fee_total, txid=inv.code.replace("-", ""))
        except ValueError as exc:
            log.error("PIX não gerado: %s", exc)
    pdf = invoice_pdf(sv, client, inv)
    path, _ = sv.storage.put(pdf, "invoices", ".pdf")
    inv.details = {**inv.details, "pdf_path": path}
    send_invoice(sv, s, client, inv)
    audit(s, actor, "fatura_emitida", client.id, "invoice", inv.id, valor=fee_total, periodo=comp)
    notify_admin(sv, s, "fatura", f"Fatura {inv.code} ({competence_label(comp)}): economia {brl(saving)} · comissão "
                 f"{brl(fee_total)} · vence {fmt_date(inv.due_date)}.", client=client)
    return inv


def send_invoice(sv: Services, s, client: Client, inv: Invoice) -> None:
    lines = [f"🧾 *Demonstrativo e fatura {inv.code}* — {competence_label(inv.period)}",
             f"Economia realizada: *{brl(inv.savings_period)}*", f"Comissão ({plan_text(client)}): *{brl(inv.amount)}*",
             f"Vencimento: {fmt_date(inv.due_date)}", "",
             f"Você pode contestar qualquer item até {fmt_date(inv.contest_deadline)} respondendo *CONTESTO* e o motivo. "
             "Depois disso o demonstrativo é considerado aceito (cláusula 8.2)."]
    if client.status == ClientStatus.TERMINATED:
        lines += ["", "Contrato encerrado: esta fatura cobra as economias já implementadas, até o fim de cada período de "
                      "captura (cláusula 11.3). Para que a economia seja medida, e não presumida (cláusula 7.4), mande por "
                      f"aqui o extrato de cada mês até o {sv.settings.monthly_due_business_day}º dia útil do mês seguinte."]
    path = (inv.details or {}).get("pdf_path")
    for c in client_contacts(s, client):
        if path:
            queue_document(s, c.wa_id, path, f"Fatura-{inv.code}.pdf", caption=f"Fatura {inv.code}")
        say(s, c.wa_id, "\n".join(lines))
        if inv.pix_payload:
            say(s, c.wa_id, "PIX copia e cola 👇")
            say(s, c.wa_id, inv.pix_payload)
    inv.status, inv.sent_at = "enviada", sv.now()


def billing_due(sv: Services, client: Client, today: date) -> tuple[str, date]:
    comp = previous_competence(today)
    due = competence_due_date(comp, sv.settings.monthly_due_business_day, client.uf or "SP")
    return comp, add_business_days(due, 1, client.uf or "SP")


def monthly_billing(sv: Services, s) -> int:
    today = sv.today()
    count = 0
    statuses = (ClientStatus.ACTIVE, ClientStatus.LOCKED, ClientStatus.TERMINATED)
    for client in s.scalars(select(Client).where(Client.status.in_(statuses)).order_by(Client.id)):
        if client.status == ClientStatus.TERMINATED and not collecting(sv, s, client):
            continue  # cláusula 11.3: depois do encerramento, só enquanto houver comissão a cobrar
        comp, when = billing_due(sv, client, today)
        if today >= when and generate_invoice(sv, s, client, comp) is not None:
            count += 1
    return count


def invoice_followups(sv: Services, s) -> int:
    today = sv.today()
    n = 0
    for inv in s.scalars(select(Invoice).where(Invoice.status.in_(("enviada", "vencida")))):
        if not inv.due_date or today <= inv.due_date:
            continue
        client = s.get(Client, inv.client_id)
        days = (today - inv.due_date).days
        details = dict(inv.details or {})
        sent = list(details.get("lembretes_atraso") or [])
        step = next((d for d in (1, 7, 15) if days >= d and d not in sent), None)
        if inv.status == "enviada":
            inv.status = "vencida"
        if step is None or client is None:
            continue
        sent.append(step)
        details["lembretes_atraso"] = sent
        inv.details = details
        msg = (f"Oi! A fatura {inv.code} ({brl(inv.amount)}) venceu em {fmt_date(inv.due_date)}. Se já pagou, desconsidere 🙂 "
               "Para receber o PIX de novo, responda *PIX*.")
        if step == 15 and client.status == ClientStatus.TERMINATED:
            msg += ("\nAtrasos acima de 15 dias permitem o protesto da duplicata e, com aviso prévio, o registro em "
                    "cadastros de proteção ao crédito (cláusulas 8.4 e 8.5).")
            notify_admin(sv, s, "fatura_atrasada", f"Fatura {inv.code} com {days} dias de atraso ({brl(inv.amount)}), "
                         "contrato encerrado. Avalie o protesto da duplicata (cláusula 8.4) ou a negativação com aviso "
                         "(cláusula 8.5).", client=client, urgent=True)
        elif step == 15:
            msg += "\nAtrasos acima de 15 dias permitem suspender os serviços (cláusula 8.5)."
            notify_admin(sv, s, "fatura_atrasada", f"Fatura {inv.code} com {days} dias de atraso ({brl(inv.amount)}). "
                         "Avalie /bloquear.", client=client, urgent=True)
        tell_client(s, client, msg)
        n += 1
    return n


def open_invoices(s, client: Client) -> list[Invoice]:
    return list(s.scalars(select(Invoice).where(Invoice.client_id == client.id, Invoice.status.in_(OPEN))
                          .order_by(Invoice.id)))


def invoices_text(s, client: Client) -> str:
    rows = list(s.scalars(select(Invoice).where(Invoice.client_id == client.id).order_by(Invoice.id.desc()).limit(6)))
    if not rows:
        return ("Ainda não há faturas. A primeira chega depois que alguma economia for implementada e realizada — "
                "sem economia, sem cobrança. 🙂")
    status = {"emitida": "emitida", "enviada": "em aberto", "contestada": "em conciliação", "paga": "paga ✅",
              "vencida": "vencida ⚠️", "cancelada": "cancelada"}
    lines = ["*Suas faturas:*"]
    for inv in rows:
        lines.append(f"• {inv.code} · {competence_label(inv.period)} · {brl(inv.amount)} · {status.get(inv.status, inv.status)}"
                     + (f" · vence {fmt_date(inv.due_date)}" if inv.status in ("enviada", "vencida") else ""))
    if any(i.status in ("enviada", "vencida") for i in rows):
        lines.append("\nResponda *PIX* para receber o código de pagamento ou *CONTESTO* e o motivo para contestar.")
    return "\n".join(lines)


def resend_pix(sv: Services, s, client: Client, wa_id: str) -> bool:
    pending = [i for i in open_invoices(s, client) if i.status in ("enviada", "vencida") and i.pix_payload]
    if not pending:
        return False
    for inv in pending:
        say(s, wa_id, f"Fatura {inv.code} · {brl(inv.amount)} · vence {fmt_date(inv.due_date)}\nPIX copia e cola 👇")
        say(s, wa_id, inv.pix_payload)
    return True


def contest(sv: Services, s, client: Client, reason: str) -> str:
    today = sv.today()
    candidates = [i for i in open_invoices(s, client) if i.status in ("enviada", "vencida")]
    if not candidates:
        return "Não há fatura em aberto para contestar."
    inv = candidates[-1]
    if inv.contest_deadline and today > inv.contest_deadline:
        return (f"O prazo para contestar a fatura {inv.code} terminou em {fmt_date(inv.contest_deadline)}. Se algo estiver "
                "errado, responda *especialista* que a equipe analisa com você.")
    if len(reason.strip()) < 5:
        return "Me conte o motivo da contestação (ex.: *CONTESTO a economia da OP-000012 não ocorreu em novembro*)."
    inv.status = "contestada"
    inv.details = {**(inv.details or {}), "contestacao": {"texto": reason[:1000], "em": sv.now().isoformat()}}
    audit(s, "cliente", "fatura_contestada", client.id, "invoice", inv.id, motivo=reason[:300])
    notify_admin(sv, s, "fatura_contestada", f"Fatura {inv.code} contestada: “{reason[:500]}”. A parte incontroversa "
                 "continua devida (cl. 8.3).", client=client, urgent=True)
    return (f"Recebido. A fatura {inv.code} entrou em conciliação e a equipe responde em até 10 dias úteis. "
            "Envie por aqui os documentos que comprovem a contestação. 📎")


def cancel_invoice(sv: Services, s, inv: Invoice, reason: str, actor: str) -> int:
    """Cancela a fatura e devolve as economias dela para a próxima cobrança (ajuste e reemissão). Devolve quantas."""
    released = list(s.scalars(select(Realization).where(Realization.invoice_id == inv.id)))
    for r in released:
        r.invoice_id = None
    details = dict(inv.details or {})
    history = list(details.get("canceladas") or [])
    history.append({"codigo": inv.code, "valor": inv.amount, "motivo": reason[:300], "pdf": details.get("pdf_path"),
                    "em": sv.now().isoformat(), "por": actor})
    details["canceladas"] = history
    inv.details = details
    inv.status = "cancelada"
    audit(s, actor, "fatura_cancelada", inv.client_id, "invoice", inv.id, codigo=inv.code, motivo=reason[:300])
    client = s.get(Client, inv.client_id)
    if client is not None and inv.sent_at:
        tell_client(s, client, f"ℹ️ A fatura {inv.code} ({brl(inv.amount)}) foi cancelada" + (f": {reason}" if reason else "") +
                    ". Se houver valor a cobrar, uma fatura corrigida segue por aqui.")
    return len(released)


def mark_paid(sv: Services, s, inv: Invoice, actor: str) -> None:
    inv.status, inv.paid_at = "paga", sv.now()
    audit(s, actor, "fatura_paga", inv.client_id, "invoice", inv.id, valor=inv.amount)
    client = s.get(Client, inv.client_id)
    if client:
        tell_client(s, client, f"✅ Pagamento da fatura {inv.code} confirmado. Obrigado!")
