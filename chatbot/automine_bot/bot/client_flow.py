"""Atendimento do cliente ativo (e do suspenso): documentos, economias, pendências, faturas e dúvidas. Depois do
encerramento, enquanto houver comissão a cobrar (cláusula 11.3), o cliente segue atendido nas faturas e na medição.

Tudo por palavras-chave e menus numerados — sem IA paga. A análise roda alguns segundos depois do último arquivo
recebido (``ANALYSIS_DEBOUNCE_SECONDS``), para não mandar uma mensagem por arquivo quando o cliente envia vários juntos.
"""
from __future__ import annotations

import logging
from datetime import datetime

from sqlalchemy import select

from ..analysis.engine import run_analysis
from ..models import Client, ClientStatus, Contact, Contract, Opportunity, OpportunityStatus, Realization, audit
from ..timeutil import competence_label
from ..transport import queue_document
from ..util import brl, normalize
from . import billing, compliance, texts
from .common import (ALTERNATIVES_NOTE, best_paths, client_contacts, drop_alternatives, find_opportunity, has_alternatives,
                     net_of, notify_admin, opp_block, opp_detail, opp_status_label, opp_value_text, plan_text, say, tell_client,
                     totals)
from .context import Inbound, Services

log = logging.getLogger(__name__)

PENDING_KEY = "analise_pendente"
GREETINGS = {"oi", "ola", "olá", "bom dia", "boa tarde", "boa noite", "menu", "inicio", "início", "ajuda", "opcoes",
             "opções", "0", "voltar", "hello", "e ai", "e aí", "oii", "oie"}
LOCKED_ALLOWED = {"1", "3", "4", "6"}


def handle(sv: Services, s, ev: Inbound, contact: Contact, client: Client) -> None:
    locked = client.status == ClientStatus.LOCKED
    if ev.type == "audio":
        say(s, contact.wa_id, texts.AUDIO)
        return
    if ev.type == "too_large":
        say(s, contact.wa_id, texts.TOO_LARGE.format(mb=sv.settings.max_doc_mb))
        return
    if ev.type == "unsupported":
        say(s, contact.wa_id, texts.UNSUPPORTED)
        return
    if ev.has_file:
        receive_files(sv, s, ev, contact, client)
        return

    text = ev.body
    n = normalize(text).strip(" .!?")
    if contact.state == "faq":
        if n in texts.FAQ:
            say(s, contact.wa_id, texts.FAQ[n] + "\n\nOutra dúvida? Responda o número, ou *0* para o menu.")
            return
        contact.state = "ativo"
        if n in ("0", "voltar", "menu"):
            say(s, contact.wa_id, texts.MENU)
            return

    first = n.split(" ", 1)[0] if n else ""
    if first in ("aprovo", "aprovar", "autorizo", "aprovado"):
        return _approve(sv, s, contact, client, text) if not locked else _locked_reply(sv, s, contact, client)
    if first in ("recuso", "recusar", "rejeito") or n.startswith("nao aprovo"):
        return _refuse(sv, s, contact, client, text)
    if first in ("detalhes", "detalhe", "calculo", "cálculo", "memoria", "memória"):
        return _details(sv, s, contact, client, text)
    if first in ("contesto", "contestar", "contestacao", "contestação"):
        say(s, contact.wa_id, billing.contest(sv, s, client, text.split(" ", 1)[1] if " " in text else ""))
        return
    if n in ("pix", "codigo pix", "código pix", "boleto", "pagar", "2 via", "segunda via"):
        if not billing.resend_pix(sv, s, client, contact.wa_id):
            say(s, contact.wa_id, "Não há fatura em aberto no momento. ✅")
        return

    option = _menu_option(n)
    if option is None:
        if n in GREETINGS or not n:
            say(s, contact.wa_id, (_locked_header(s, client) + "\n\n" if locked else "") + texts.MENU)
        elif n.startswith("obrigad") or n in ("valeu", "show", "otimo", "ótimo", "perfeito", "beleza", "ok"):
            say(s, contact.wa_id, "Por nada! Qualquer coisa, é só chamar. 🙂")
        else:
            say(s, contact.wa_id, "Não entendi 🤔 " + ("" if not locked else _locked_header(s, client) + "\n\n") + texts.MENU)
        return
    if locked and option not in LOCKED_ALLOWED:
        _locked_reply(sv, s, contact, client)
        return
    MENU_ACTIONS[option](sv, s, contact, client)


SPECIALIST_WORDS = ("especialista", "atendente", "retomar", "voltar", "humano")


def handle_terminated(sv: Services, s, ev: Inbound, contact: Contact, client: Client) -> None:
    """Contrato encerrado. Enquanto houver comissão a cobrar ou a conciliar (cláusula 11.3), o cliente vê e paga as
    faturas, contesta, confere a conta e manda os documentos que medem a economia; depois disso, só a equipe."""
    n = normalize(ev.body or "").strip(" .!?")
    if any(w in n for w in SPECIALIST_WORDS):
        notify_admin(sv, s, "pedido_especialista", f"{contact.name or contact.profile_name or contact.wa_id} "
                     f"({contact.wa_id}) quer falar sobre o contrato encerrado.", client=client, urgent=True)
        say(s, contact.wa_id, texts.ASK_SPECIALIST)
        return
    if not billing.collecting(sv, s, client):
        say(s, contact.wa_id, texts.TERMINATED)
        return
    if ev.has_file:
        receive_terminated_files(sv, s, ev, contact, client)
        return
    first = n.split(" ", 1)[0] if n else ""
    if first in ("contesto", "contestar", "contestacao", "contestação"):
        say(s, contact.wa_id, billing.contest(sv, s, client, ev.body.split(" ", 1)[1] if " " in ev.body else ""))
    elif n in ("pix", "codigo pix", "código pix", "boleto", "pagar", "2 via", "segunda via"):
        if not billing.resend_pix(sv, s, client, contact.wa_id):
            say(s, contact.wa_id, "Não há fatura em aberto no momento. ✅")
    elif first in ("detalhes", "detalhe", "calculo", "cálculo", "memoria", "memória"):
        _details(sv, s, contact, client, ev.body)
    elif any(w in n for w in ("fatura", "cobranca", "cobrança", "comissao", "comissão", "pagamento")):
        _invoices(sv, s, contact, client)
    elif "contrato" in n:
        _contract(sv, s, contact, client)
    else:
        say(s, contact.wa_id, texts.TERMINATED_COLLECTING)


def receive_terminated_files(sv: Services, s, ev: Inbound, contact: Contact, client: Client, quiet: bool = False) -> None:
    """Documento de cliente encerrado ainda em captura: mede a economia do mês na hora (cláusulas 7.3 e 11.3)."""
    if receive_files(sv, s, ev, contact, client, quiet=quiet):
        try:
            billing.register_measured(sv, s, client)
        except Exception:  # noqa: BLE001 — a medição se repete na fatura; não pode travar o atendimento
            log.exception("medição falhou para o cliente %s", client.id)
            notify_admin(sv, s, "erro_medicao", "A medição da economia realizada falhou; veja os logs.", client=client,
                         urgent=True)


def _menu_option(n: str) -> str | None:
    if n in ("1", "2", "3", "4", "5", "6", "7"):
        return n
    keywords = (
        ("1", ("enviar documento", "mandar documento", "enviar arquivo", "documentos")),
        ("2", ("economia", "minhas economias", "oportunidade", "resultado")),
        ("3", ("pendencia", "pendência", "falta", "atrasad", "obrigac")),
        ("4", ("fatura", "cobranca", "cobrança", "comissao", "comissão", "pagamento")),
        ("5", ("contrato",)),
        ("6", ("especialista", "atendente", "humano", "pessoa", "consultor", "falar com")),
        ("7", ("duvida", "dúvida", "pergunta", "faq", "como funciona", "cancelar", "cancelamento")),
    )
    for option, words in keywords:
        if any(w in n for w in words):
            return option
    return None


# --------------------------------------------------------------------------- menu

def _send_docs(sv, s, contact, client):
    msg = texts.SEND_DOCS
    missing = compliance.missing_diagnosis(client)
    pend = compliance.pending_obligations(s, client)
    if pend:
        msg += "\n\n*Pendentes do mês:*\n" + "\n".join(
            f"• {compliance.requirement_label(o.requirement)} — {competence_label(o.competence)}" for o in pend[:6])
    elif missing:
        from ..documents.kinds import KINDS

        msg += "\n\n*Sugestões para o diagnóstico:*\n" + "\n".join(f"• {KINDS[k].label} ({p})" for k, p in missing[:5])
    say(s, contact.wa_id, msg)


def _economies(sv, s, contact, client):
    say(s, contact.wa_id, economies_text(s, client))


def economies_text(s, client: Client) -> str:
    opps = list(s.scalars(select(Opportunity).where(Opportunity.client_id == client.id,
                                                    Opportunity.status != OpportunityStatus.DISCARDED)
                          .order_by(Opportunity.id)))
    opps = [o for o in opps if o.best_monthly >= 1 or o.best_one_off >= 1]
    if not opps:
        return ("Ainda não encontrei economias com os documentos recebidos. Quanto mais documentos, mais eu encontro — "
                "responda *3* para ver o que falta enviar.")
    groups = (
        ("✅ *Implementadas*", [o for o in opps if o.status == OpportunityStatus.IMPLEMENTED]),
        ("🛠️ *Aprovadas — em implementação*", [o for o in opps if o.status == OpportunityStatus.APPROVED]),
        ("👉 *Aguardando sua aprovação*", [o for o in opps if o.status in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED)]),
        ("🔎 *Em validação pela equipe*", [o for o in opps if o.status == OpportunityStatus.IN_VALIDATION]),
    )
    lines = []
    for title, items in groups:
        if not items:
            continue
        lines.append(title)
        lines += [f"• {o.code} — {o.title}: {opp_value_text(o)}" for o in items]
        lines.append("")
    done_m, done_o = totals([o for o in opps if o.status == OpportunityStatus.IMPLEMENTED])
    all_m, all_o = totals(opps)
    if done_m or done_o:
        lines.append(f"Economia em andamento: *{brl(done_m)}/mês*" + (f" + {brl(done_o)} recuperados" if done_o else ""))
    lines.append(f"Potencial total identificado: *{brl(all_m)}/mês*" + (f" + {brl(all_o)} de recuperação" if all_o else ""))
    if has_alternatives([o for o in opps if o.status in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED,
                                                          OpportunityStatus.IN_VALIDATION)]):
        lines.append("\n" + ALTERNATIVES_NOTE)
    if any(o.status in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED) for o in opps):
        lines.append("\nPara autorizar: *APROVO* e o código (ex.: APROVO OP-000012). Para ver a conta: *DETALHES* e o código.")
    return "\n".join(lines).strip()


def _pending(sv, s, contact, client):
    say(s, contact.wa_id, compliance.pending_summary(sv, s, client))


def _invoices(sv, s, contact, client):
    say(s, contact.wa_id, billing.invoices_text(s, client))


def _contract(sv, s, contact, client):
    contract = s.scalar(select(Contract).where(Contract.client_id == client.id, Contract.status == "validado")
                        .order_by(Contract.id.desc()))
    if contract is None:
        say(s, contact.wa_id, "Não encontrei o contrato validado. Vou pedir para a equipe conferir. 🙂")
        notify_admin(sv, s, "contrato_ausente", "Cliente ativo sem contrato validado no sistema.", client=client)
        return
    path = contract.signed_pdf_path or contract.pdf_path
    queue_document(s, contact.wa_id, path, f"Contrato-{contract.code}-assinado.pdf", caption=f"📄 Contrato {contract.code}")
    say(s, contact.wa_id, f"Aqui está o seu contrato ({plan_text(client)}). Resumo de cada cláusula em linguagem simples: "
                          f"{texts.CONTRACT_PAGE}")


def _specialist(sv, s, contact, client):
    notify_admin(sv, s, "pedido_especialista", f"{contact.name or contact.profile_name} ({contact.wa_id}) pediu um especialista.",
                 client=client, urgent=True)
    say(s, contact.wa_id, texts.ASK_SPECIALIST)


def _faq(sv, s, contact, client):
    contact.state = "faq"
    say(s, contact.wa_id, texts.FAQ_MENU)


MENU_ACTIONS = {"1": _send_docs, "2": _economies, "3": _pending, "4": _invoices, "5": _contract, "6": _specialist, "7": _faq}


def _locked_header(s, client: Client) -> str:
    return "⛔ *Atendimento suspenso* por documentos em atraso. Envie-os por aqui para liberar na hora."


def _locked_reply(sv, s, contact, client):
    say(s, contact.wa_id, _locked_header(s, client) + "\n\n" + compliance.pending_summary(sv, s, client))


# --------------------------------------------------------------------------- aprovação

def _awaiting(s, client: Client) -> list[Opportunity]:
    rows = s.scalars(select(Opportunity).where(Opportunity.client_id == client.id, Opportunity.status.in_(
        (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED))).order_by(Opportunity.id))
    return [o for o in rows if (o.best_monthly >= 1 or o.best_one_off >= 1) and
            not (o.requires_human and o.status == OpportunityStatus.ESTIMATED)]


def _approve(sv, s, contact, client, text):
    opp = find_opportunity(s, client, text)
    targets = [opp] if opp else []
    if not targets:
        waiting = _awaiting(s, client)
        if "toda" in normalize(text) and waiting:
            targets = best_paths(waiting)
        elif len(waiting) == 1:
            targets = waiting
        elif waiting:
            say(s, contact.wa_id, "Qual delas? Responda *APROVO* e o código:\n" +
                "\n".join(f"• {o.code} — {o.title}: {opp_value_text(o)}" for o in waiting) + "\n\nOu *APROVO TODAS*.")
            return
        else:
            say(s, contact.wa_id, "Não há economia aguardando aprovação agora. Responda *2* para ver todas.")
            return
    approved, dropped = [], []
    for o in targets:
        if o.status == OpportunityStatus.DISCARDED and o in dropped:
            continue
        if o.status == OpportunityStatus.IN_VALIDATION or (o.requires_human and o.status == OpportunityStatus.ESTIMATED):
            say(s, contact.wa_id, f"{o.code} ainda está em validação pela equipe. Aviso quando o valor estiver confirmado. 🙂")
            continue
        if o.status not in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED):
            say(s, contact.wa_id, f"{o.code} já está {opp_status_label(o)}.")
            continue
        o.status, o.approved_at = OpportunityStatus.APPROVED, sv.now()
        o.evidence = {**(o.evidence or {}), "aprovacao": {"forma": "expressa", "por": contact.wa_id, "em": sv.now().isoformat()}}
        audit(s, contact.wa_id, "oportunidade_aprovada", client.id, "opportunity", o.code, forma="expressa")
        approved.append(o)
        dropped += drop_alternatives(s, client, o, contact.wa_id)
    if not approved:
        return
    m, one = totals(approved)
    alt = ("\n" + "\n".join(f"{o.code} ({o.title}) saiu da lista: era o outro caminho para a mesma maquininha."
                             for o in dropped)) if dropped else ""
    say(s, contact.wa_id, "✅ *Aprovado!* " + ", ".join(o.code for o in approved) +
        f"\nEconomia: {brl(m)}/mês" + (f" + {brl(one)} de recuperação" if one else "") + alt +
        "\n\nA equipe começa a implementação e te mantém informado por aqui.")
    notify_admin(sv, s, "aprovacao", "Cliente aprovou:\n" + "\n".join(f"• {o.code} {o.title} — {opp_value_text(o)}" for o in approved)
                 + ("\nDescartadas (caminho alternativo): " + ", ".join(o.code for o in dropped) if dropped else "")
                 + "\nDepois de implementar: /implementado " + approved[0].code, client=client, urgent=True)


def _refuse(sv, s, contact, client, text):
    opp = find_opportunity(s, client, text)
    if opp is None:
        say(s, contact.wa_id, "Me diga qual código você não quer seguir (ex.: *RECUSO OP-000012*).")
        return
    if opp.status not in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED, OpportunityStatus.IN_VALIDATION):
        say(s, contact.wa_id, f"{opp.code} já está {opp_status_label(opp)}. Para mudar, responda *especialista*.")
        return
    opp.status = OpportunityStatus.DISCARDED
    opp.validation_note = "recusada pelo cliente"
    opp.evidence = {**(opp.evidence or {}), "recusa": {"por": contact.wa_id, "em": sv.now().isoformat()}}
    audit(s, contact.wa_id, "oportunidade_recusada", client.id, "opportunity", opp.code)
    say(s, contact.wa_id, f"Combinado, não vamos seguir com {opp.code}. Se mudar de ideia, é só me chamar. 🙂")
    notify_admin(sv, s, "recusa", f"Cliente recusou {opp.code} ({opp.title}).", client=client)


def _details(sv, s, contact, client, text):
    opp = find_opportunity(s, client, text)
    if opp is None:
        if client.status == ClientStatus.TERMINATED:  # sem o menu numerado: mostra as que ainda estão em captura
            codes = ", ".join(o.code for o in billing.capture_tail(sv, s, client))
            hint = f" Economias em captura: {codes}." if codes else ""
        else:
            hint = " Responda *2* para ver a lista."
        say(s, contact.wa_id, f"Me diga o código, por exemplo: *DETALHES OP-000012*.{hint}")
        return
    text = opp_detail(opp, client)
    realized = list(s.scalars(select(Realization).where(Realization.opportunity_id == opp.id).order_by(Realization.period)))
    if realized:
        text += "\n\n*Economia realizada*\n" + "\n".join(
            f"• {competence_label(r.period)}: {brl(r.amount)} ({METHOD.get(r.method, r.method)})" for r in realized[-6:])
        measured = next((r for r in reversed(realized) if r.method == "medida" and r.note), None)
        if measured:
            text += f"\n_Última medição ({competence_label(measured.period)}): {measured.note}_"
    say(s, contact.wa_id, text)


METHOD = {"medida": "medida nos seus documentos", "presumida": "presumida, cláusula 7.4", "manual": "registrada pela equipe"}


# --------------------------------------------------------------------------- documentos e análise

def receive_files(sv: Services, s, ev: Inbound, contact: Contact, client: Client, quiet: bool = False) -> list:
    if not ev.media:
        if not quiet:
            say(s, contact.wa_id, texts.DOWNLOAD_FAILED)
        return []
    if len(ev.media) > sv.settings.max_doc_mb * 1024 * 1024:
        if not quiet:
            say(s, contact.wa_id, texts.TOO_LARGE.format(mb=sv.settings.max_doc_mb))
        return []
    results = sv.pipeline.ingest(s, client=client, contact=contact, data=ev.media, filename=ev.filename or "arquivo",
                                 mime=ev.mime or "application/octet-stream", caption=ev.caption, received_at=sv.now())
    lines, review, new = register_results(sv, s, client, results)
    if review:
        notify_admin(sv, s, "doc_revisar", "Documento(s) para conferir: " + ", ".join(
            f"#{r.document.id} {r.document.filename}" for r in review) + " — use /doc <id>.", client=client)
    if sv.settings.admin_forward_docs == "todos":
        for r in results:
            if not r.duplicate:
                notify_admin(sv, s, "doc_recebido", f"Documento #{r.document.id}: {r.summary}", client=client,
                             document=(r.document.storage_path, r.document.filename or f"doc-{r.document.id}"),
                             document_id=r.document.id)
    if not quiet:
        msg = "Recebi:\n" + "\n".join(lines[:12]) + (f"\n… e mais {len(lines) - 12}" if len(lines) > 12 else "")
        if new and client.status == ClientStatus.TERMINATED:
            msg += "\n\nVou usar para medir a economia do mês (cláusula 7.3) e para conferir as faturas. 🔎"
        elif new:
            msg += "\n\nVou cruzar os dados e já te mostro as economias. 🔎"
        say(s, contact.wa_id, msg)
    if client.status == ClientStatus.LOCKED:
        compliance.check_unlock(sv, s, client)
    return results


def register_results(sv: Services, s, client: Client, results: list) -> tuple[list[str], list, int]:
    """Efeitos de cada documento lido: diagnóstico, pendência do mês cumprida, exigência mensal e análise agendada."""
    lines, review, new = [], [], 0
    for r in results:
        if r.duplicate:
            lines.append(f"↩️ {r.label}: este arquivo já tinha chegado")
            continue
        new += 1
        compliance.record_diagnosis(client, r.kind)
        ob = None
        if r.kind != "outro" and not r.needs_review:
            ob = compliance.fulfill(sv, s, client, r.kind, r.competence, r.document.extracted, r.document.id)
            compliance.auto_require(client, r.kind, r.document.extracted)
        if r.kind == "outro":
            lines.append(f"🟡 {r.document.filename}: não reconheci o conteúdo — a equipe vai conferir")
        else:
            lines.append(("🟡 " if r.needs_review else "✅ ") + r.summary + (" · pendência do mês cumprida" if ob else "") +
                         (" (vai para conferência)" if r.needs_review else ""))
        if r.needs_review:
            review.append(r)
    if new and client.status != ClientStatus.TERMINATED:  # encerrado: sem economias novas, só medição (cl. 11.3)
        schedule_analysis(sv, client)
    return lines, review, new


def schedule_analysis(sv: Services, client: Client) -> None:
    client.profile = {**(client.profile or {}), PENDING_KEY: sv.now().isoformat()}


def pending_analyses(sv: Services, s, force: bool = False) -> int:
    """Roda a análise dos clientes que receberam documentos (depois de alguns segundos sem novos arquivos)."""
    done = 0
    now = sv.now()
    for client in s.scalars(select(Client).where(Client.status.in_((ClientStatus.ACTIVE, ClientStatus.LOCKED)))):
        mark = (client.profile or {}).get(PENDING_KEY)
        if not mark:
            continue
        if not force and (now - datetime.fromisoformat(mark)).total_seconds() < sv.settings.analysis_debounce_seconds:
            continue
        if not force and any(c.human_pause_until and c.human_pause_until > now for c in client_contacts(s, client)):
            continue  # a equipe está conversando pelo celular: o resultado espera a pausa acabar
        analyze_and_report(sv, s, client)
        done += 1
    return done


def analyze_and_report(sv: Services, s, client: Client) -> list[Opportunity]:
    prof = dict(client.profile or {})
    prof.pop(PENDING_KEY, None)
    client.profile = prof
    try:
        changes = run_analysis(s, client, today=sv.today())
    except Exception:  # noqa: BLE001 — falha de análise não pode travar o atendimento
        log.exception("análise falhou para o cliente %s", client.id)
        notify_admin(sv, s, "erro_analise", "A análise automática falhou; veja os logs.", client=client, urgent=True)
        return []
    try:
        billing.register_measured(sv, s, client)  # economias implementadas: medir com os documentos novos
    except Exception:  # noqa: BLE001 — a medição se repete na fatura; não pode travar o relatório
        log.exception("medição falhou para o cliente %s", client.id)
        notify_admin(sv, s, "erro_medicao", "A medição da economia realizada falhou; veja os logs.", client=client,
                     urgent=True)
    relevant = [o for o, _ in changes if o.best_monthly >= 1 or o.best_one_off >= 1]
    if not relevant:
        if not s.scalar(select(Opportunity.id).where(Opportunity.client_id == client.id).limit(1)):
            missing = compliance.missing_diagnosis(client)
            if missing:
                from ..documents.kinds import KINDS

                tell_client(s, client, "Li os documentos e ainda não apareceu economia com segurança. Para ir mais fundo, "
                                       "me envie também:\n" + "\n".join(f"• {KINDS[k].label} ({p})" for k, p in missing[:4]))
        return []
    for o in relevant:
        if o.requires_human and o.status == OpportunityStatus.ESTIMATED:
            o.status = OpportunityStatus.IN_VALIDATION
        o.notified_at = sv.now()
    immediate = [o for o in relevant if o.status == OpportunityStatus.ESTIMATED]
    validating = [o for o in relevant if o.status == OpportunityStatus.IN_VALIDATION]
    lines = [f"💰 *Encontrei {len(relevant)} {'economia' if len(relevant) == 1 else 'economias'} para a "
             f"{client.display_name}!*", ""]
    for i, o in enumerate(immediate + validating, start=1):
        lines += [opp_block(o, i), ""]
    if has_alternatives(immediate + validating):
        lines += [ALTERNATIVES_NOTE, ""]
    m, one = totals(immediate)
    vm, vo = totals(validating)
    if immediate:
        lines.append(f"*Economia imediata:* {brl(m)}/mês" + (f" + {brl(one)} de recuperação" if one else ""))
        if m >= 1:
            lines.append(f"Com o {plan_text(client)}, ficam com você *{brl(net_of(client, m))}/mês*.")
    if validating:
        lines.append(f"*Em validação pela equipe:* até {brl(vm)}/mês" + (f" + {brl(vo)}" if vo else "") +
                     " — aviso quando o valor negociado estiver confirmado.")
    if immediate:
        lines.append(f"\nPara autorizar, responda *APROVO {immediate[0].code}* (ou *APROVO TODAS*). "
                     f"Para ver a conta: *DETALHES {immediate[0].code}*.")
    tell_client(s, client, "\n".join(lines).strip())
    big = (m + vm) >= sv.settings.urgent_saving_brl or (one + vo) >= 5 * sv.settings.urgent_saving_brl
    admin_lines = [f"{len(relevant)} economia(s) encontrada(s): {brl(m + vm)}/mês + {brl(one + vo)} pontual"]
    admin_lines += [f"• {o.code} {o.title} — {opp_value_text(o)} [{opp_status_label(o)}]" for o in relevant]
    if validating:
        admin_lines.append("Validar após negociar: /validar " + validating[0].code + " <valor mensal> [pontual] [nota]")
    notify_admin(sv, s, "oportunidades", "\n".join(admin_lines), client=client, urgent=big)
    return relevant
