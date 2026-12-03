"""Pedidos do titular dos dados (LGPD, arts. 18 e 19): ver o que está guardado, receber a declaração completa,
corrigir e pedir a eliminação — inclusive depois do contrato assinado e com o atendimento suspenso.

- *MEUS DADOS* (ou "LGPD", "quais dados vocês guardam"…): o resumo sai na hora, em formato simplificado (art. 19, I):
  cadastro (CPF e e-mail mascarados), o que está guardado, para quê e até quando.
- Declaração completa (art. 19, II), correção (art. 18, III) e eliminação (art. 18, VI) viram pedidos com prazo de
  ``DEADLINE_DAYS`` dias: a equipe é avisada na hora, lembrada perto do vencimento e no atraso, e registra a resposta
  com ``/lgpd <cliente> ok``.
- Eliminação com o contrato em vigor: os dados são necessários para cumpri-lo (art. 7º, V). O robô explica, mostra o que
  acontece depois do encerramento (cláusula 9.5) e passa o pedido à equipe. Com o contrato encerrado, mostra o prazo de
  cada grupo de documentos (``retention``). Antes da assinatura, *APAGAR* continua apagando na hora (``signups``).

Os pedidos ficam em ``Client.profile["lgpd"]``; a auditoria registra cada pedido e cada resposta.
"""
from __future__ import annotations

import json
import re
from collections import Counter
from datetime import date, timedelta

from sqlalchemy import func, select

from ..documents.kinds import KINDS
from ..models import Client, ClientStatus, Contact, Contract, Document, Invoice, MessageLog, Opportunity, audit
from ..timeutil import competence_label, fmt_date
from ..util import fmt_cnpj, fmt_phone, mask_cpf, mask_email, normalize
from . import retention, signups
from .common import client_contacts, notify_admin, say
from .context import Inbound, Services

ACCESS, DECLARATION, CORRECTION, ERASURE, CLARIFY = "acesso", "declaracao", "correcao", "eliminacao", "esclarecer"
LABELS = {DECLARATION: "a declaração completa dos dados (LGPD, art. 19, II)",
          CORRECTION: "a correção dos dados (LGPD, art. 18, III)", ERASURE: "a eliminação dos dados (LGPD, art. 18, VI)"}
SHORT = {DECLARATION: "declaração completa", CORRECTION: "correção", ERASURE: "eliminação"}
KEY = "lgpd"  # em Client.profile
DEADLINE_DAYS = 15  # art. 19, II
REMIND_DAYS = 3  # a rotina diária só roda em dia útil: 3 dias cobrem o fim de semana
SIGNED = (ClientStatus.ACTIVE, ClientStatus.LOCKED, ClientStatus.TERMINATED)

_PERSONAL = re.compile(r"\b(meus dados|minhas informacoes|meu cadastro|dados pessoais|meu cpf|meus registros|lgpd|"
                       r"(sobre|a respeito de) mim)\b")
_ERASE = re.compile(r"\b(apag|exclu|elimin|delet|remov|esquec)\w*")
_CORRECT = re.compile(r"\b(corrig|atualiz|alter|retific)\w*")
_CORRECT_FIELD = re.compile(r"^(corrigir|corrija|retificar)\b.*\b(e-?mail|nome|cpf|telefone|celular|numero|endereco)\b")
_ACCESS = re.compile(r"\b(quais|que|ver|veja|mostr\w*|consult\w*|acess\w*|saber|sabe|guard\w*|armazen\w*|tem|tratam\w*|"
                     r"usam|uso|resumo|lista)\b")
_DECLARATION = re.compile(r"\b(declaracao|portabilidade|copia)\b")
ACCESS_WORDS = {"meus dados", "lgpd", "privacidade", "dados pessoais", "meus dados pessoais", "politica de privacidade"}
BARE_ERASE = {"apagar", "excluir", "deletar", "apagar tudo", "excluir tudo"}

PURPOSE = ("Cumprir o contrato (LGPD, art. 7º, V): ler os documentos, calcular e medir as economias, faturar a comissão "
           "e cumprir obrigações legais (art. 7º, II). Não vendemos nem cedemos seus dados; os preços de compra entram "
           "na comparação entre clientes sem identificar a empresa (cláusula 9.3).")
AI_NOTE = (" Documentos que a leitura automática não entende podem passar por um provedor de IA contratado, que não os "
           "usa para treinar modelos (cláusulas 9.2 e 9.3).")
AFTER_END_RULES = ("Depois do encerramento (cláusula 9.5), as cópias operacionais saem em até 30 dias; os documentos "
                   "de economias apresentadas ficam 12 meses; as provas de comissão e o histórico das conversas, 5 anos; "
                   "o contrato assinado fica como registro.")
AFTER_END = "Enquanto o contrato durar. " + AFTER_END_RULES
FOOTER = ("Declaração completa, com origem, critérios e cópia (art. 19, II): responda *DECLARAÇÃO COMPLETA*. Corrigir: "
          "*CORRIGIR* e o dado certo (ex.: CORRIGIR e-mail nome@empresa.com.br). Eliminação: *APAGAR MEUS DADOS*.")


def request_kind(text: str | None) -> str | None:
    """Que pedido do titular a mensagem faz (ACCESS, DECLARATION, CORRECTION, ERASURE, CLARIFY), ou None."""
    n = normalize(text or "").strip(" .!?")
    if not n:
        return None
    if n in BARE_ERASE:
        return CLARIFY
    personal = bool(_PERSONAL.search(n))
    if "declaracao completa" in n or (personal and _DECLARATION.search(n)):
        return DECLARATION
    if personal and _ERASE.search(n):
        return ERASURE
    if _CORRECT_FIELD.search(n) or (personal and _CORRECT.search(n)):
        return CORRECTION
    if n in ACCESS_WORDS or (personal and _ACCESS.search(n)):
        return ACCESS
    return None


def applies(client: Client | None, kind: str | None) -> bool:
    """Correção antes da assinatura fica com o cadastro, que tem o próprio *corrigir* (onboarding e contract_flow)."""
    return bool(kind) and not (kind == CORRECTION and (client is None or client.status not in SIGNED))


def handle(sv: Services, s, ev: Inbound, contact: Contact, client: Client | None, kind: str) -> None:
    if kind == ACCESS or (client is None and kind in (DECLARATION, CORRECTION)):
        say(s, contact.wa_id, summary(sv, s, contact, client))
        audit(s, contact.wa_id, "lgpd_acesso", client.id if client else None, "contact", contact.id)
        return
    if kind == CLARIFY:
        say(s, contact.wa_id, "Quer pedir a eliminação dos seus dados pessoais? Responda *APAGAR MEUS DADOS*. Para ver o "
                              "que guardamos, *MEUS DADOS*. Para falar com a equipe, *ESPECIALISTA*.")
        return
    if kind == ERASURE and (client is None or client.status not in SIGNED):
        say(s, contact.wa_id, "Para apagar agora o cadastro e as mensagens desta conversa, responda *APAGAR*.")
        return
    req, new = register(sv, s, client, contact, kind, ev.body or "")
    due = date.fromisoformat(req["prazo"])
    if new or kind == CORRECTION:  # correção: cada mensagem pode trazer o dado certo
        notify_admin(sv, s, "pedido_lgpd", _team_text(sv, s, client, req, ev.body or ""), client=client, urgent=True)
    say(s, contact.wa_id, _reply(sv, s, client, kind, due))


def _reply(sv: Services, s, client: Client, kind: str, due: date) -> str:
    when = f"A equipe responde por aqui até {fmt_date(due)}."
    if kind == DECLARATION:
        return ("Pedido registrado ✅ A declaração completa dos seus dados (origem, finalidade, critérios e cópia do que "
                f"guardamos — LGPD, art. 19, II) sai por aqui até {fmt_date(due)}. O resumo está em *MEUS DADOS*.")
    if kind == CORRECTION:
        return (f"Pedido de correção registrado ✅ {when} Se ainda não mandou o dado certo, envie assim: *CORRIGIR e-mail "
                "nome@empresa.com.br* (ou nome, telefone…).")
    if client.status == ClientStatus.TERMINATED:
        return ("🔒 Pedido de eliminação registrado (LGPD, art. 18, VI).\n\n" + "\n".join(_until_lines(sv, s, client))
                + "\n\nO que a lei e o contrato não obrigam a guardar pode sair antes: " + when[0].lower() + when[1:])
    return ("🔒 Pedido de eliminação registrado (LGPD, art. 18, VI).\n\n"
            "Enquanto o contrato estiver em vigor, os dados são necessários para cumpri-lo (art. 7º, V): sem eles não há "
            "como analisar os documentos, medir a economia nem faturar a comissão. Para apagar, o contrato precisa ser "
            "encerrado — depois dos primeiros 90 dias, com 30 dias de aviso (cláusula 11).\n\n" + AFTER_END_RULES + "\n\n"
            + when)


def _team_text(sv: Services, s, client: Client, req: dict, text: str) -> str:
    who = f"{req['nome'] or 'O titular'} ({fmt_phone(req['numero'])})"
    out = (f"{who} pediu {LABELS[req['tipo']]}: “{text.strip()[:300]}”. Prazo: {fmt_date(date.fromisoformat(req['prazo']))}"
           f" (pedido nº {req['n']}). ")
    if req["tipo"] == DECLARATION:
        out += f"Documentos guardados: /docs {client.cnpj}. "
    elif req["tipo"] == CORRECTION:
        out += "Corrija o cadastro e confirme com a pessoa. "
    elif client.status == ClientStatus.TERMINATED and client.terminated_at:
        out += "Plano de guarda (cláusula 9.5):\n" + "\n".join(retention.plan_lines(s, client, sv.today())) + "\n"
    else:
        out += ("Contrato em vigor: os dados seguem necessários (art. 7º, V). Explique e, se a pessoa quiser encerrar, "
                "siga a cláusula 11 (/encerrar). ")
    return out + f"Ao responder: /lgpd {client.cnpj} ok [nota]."


# --------------------------------------------------------------------------- resumo (art. 19, I)

def summary(sv: Services, s, contact: Contact, client: Client | None) -> str:
    lines = ["🔒 *Seus dados na Automine* (resumo — LGPD, art. 19, I)", "", "*Cadastro*"]
    if contact.name:
        lines.append(f"• Nome: {contact.name}")
    if contact.cpf:
        lines.append(f"• CPF: {mask_cpf(contact.cpf)}")
    if contact.email:
        lines.append(f"• E-mail: {mask_email(contact.email)}")
    lines.append(f"• WhatsApp: {fmt_phone(contact.wa_id)}")
    messages = s.scalar(select(func.count()).select_from(MessageLog).where(MessageLog.wa_id == contact.wa_id)) or 0
    if client is None:
        lines += ["", f"Sem empresa cadastrada, guardamos só este número e as {messages} mensagens desta conversa. Sem "
                      f"resposta, saem em até {sv.settings.signup_keep_days} dias. Para apagar agora, responda *APAGAR*."]
        return "\n".join(lines)
    lines.append(f"• Empresa: {client.display_name} (CNPJ {fmt_cnpj(client.cnpj)})")
    others = len(client_contacts(s, client)) - 1
    if others > 0:
        lines.append(f"• Outros números da empresa: {others}")
    lines += ["", "*O que está guardado*"] + _stored_lines(s, client) + [f"• Mensagens desta conversa: {messages}"]
    if client.status in SIGNED:
        lines += ["", "*Para quê*", PURPOSE + (AI_NOTE if sv.settings.llm_enabled else "")]
    else:
        lines += ["", "*Para quê*", "Preparar e enviar o contrato (LGPD, art. 7º, V: procedimentos preliminares)."]
    lines += ["", "*Até quando*"] + _until_lines(sv, s, client)
    lines += ["", FOOTER if client.status in SIGNED else "Para apagar agora o cadastro e a conversa, responda *APAGAR*."]
    return "\n".join(lines)


def _stored_lines(s, client: Client) -> list[str]:
    docs = list(s.scalars(select(Document).where(Document.client_id == client.id, Document.status != retention.DELETED)))
    lines = []
    if docs:
        comps = sorted(d.competence for d in docs if d.competence)
        span = f" ({competence_label(comps[0])} a {competence_label(comps[-1])})" if comps else ""
        lines.append(f"• {len(docs)} documento(s) cifrado(s){span}:")
        by_kind = Counter(d.kind for d in docs).most_common()
        lines += [f"   – {KINDS[k].label if k in KINDS else k}: {n}" for k, n in by_kind[:6]]
        if len(by_kind) > 6:
            lines.append(f"   – outros {len(by_kind) - 6} tipo(s): {sum(n for _, n in by_kind[6:])}")
    else:
        lines.append("• Nenhum documento guardado")
    gone = s.scalar(select(func.count()).select_from(Document).where(Document.client_id == client.id,
                                                                     Document.status == retention.DELETED)) or 0
    if gone:
        lines.append(f"• Documentos já eliminados (fica só o registro de que existiram): {gone}")
    signed = s.scalar(select(Contract).where(Contract.client_id == client.id, Contract.signed_at.is_not(None))
                      .order_by(Contract.signed_at.desc()).limit(1))
    if signed:
        lines.append(f"• Contrato {signed.code} assinado em {fmt_date(signed.signed_at)}")
    opps = s.scalar(select(func.count()).select_from(Opportunity).where(Opportunity.client_id == client.id)) or 0
    invoices = s.scalar(select(func.count()).select_from(Invoice).where(Invoice.client_id == client.id)) or 0
    if opps or invoices:
        lines.append(f"• Economias analisadas: {opps} · faturas: {invoices}")
    return lines


def _until_lines(sv: Services, s, client: Client) -> list[str]:
    if client.status in signups.STATUSES:
        when = signups.deletion_date(sv, s, client)
        if when is None:
            return ["Enquanto a equipe confere o cadastro e o contrato assinado."]
        return [f"Se o contrato não for assinado, saem em {fmt_date(when)} ({sv.settings.signup_keep_days} dias sem "
                "resposta)."]
    if client.status != ClientStatus.TERMINATED or not client.terminated_at:
        return [AFTER_END]
    today = sv.today()
    lines = [f"Contrato encerrado em {fmt_date(retention.ended_on(client))}; o que está guardado segue a cláusula 9.5:"]
    for b in retention.plan(s, client):
        if b.until is None:
            when = f"ficam ({b.why})"
        elif b.until < today:
            when = "saem nos próximos dias"
        else:
            when = f"saem em {fmt_date(b.until)}" if b.code == retention.OPERATIONAL else f"ficam até {fmt_date(b.until)}"
        lines.append(f"• {b.label}: {b.amount()} — {when}")
    if len(lines) == 1:
        lines.append("• Nenhum documento guardado; ficam só os registros do contrato e das faturas.")
    if retention.hold_of(client):
        lines.append("• A eliminação está suspensa pela equipe para o exercício de direitos (cobrança ou processo — "
                     "LGPD, art. 7º, VI).")
    return lines


# --------------------------------------------------------------------------- pedidos com prazo

def requests_of(client: Client) -> list[dict]:
    """Cópia dos pedidos (alterar e gravar com ``_save``: o JSON do perfil só é salvo quando muda de objeto)."""
    return json.loads(json.dumps((client.profile or {}).get(KEY) or []))


def _save(client: Client, items: list[dict]) -> None:
    client.profile = {**(client.profile or {}), KEY: items}


def register(sv: Services, s, client: Client, contact: Contact, kind: str, text: str) -> tuple[dict, bool]:
    """Registra o pedido, ou junta a mensagem ao pedido do mesmo tipo ainda aberto. Devolve (pedido, se é novo)."""
    items = requests_of(client)
    text = text.strip()[:500]
    for r in items:
        if r["tipo"] == kind and not r.get("resposta"):
            if text and text not in r["texto"]:
                r["texto"] = (r["texto"] + " | " + text)[-1000:]
                _save(client, items)
            return r, False
    today = sv.today()
    r = {"n": max((x["n"] for x in items), default=0) + 1, "tipo": kind, "em": today.isoformat(),
         "prazo": (today + timedelta(days=DEADLINE_DAYS)).isoformat(), "numero": contact.wa_id,
         "nome": contact.name or contact.profile_name or "", "texto": text, "lembretes": []}
    _save(client, items + [r])
    audit(s, contact.wa_id, "lgpd_pedido", client.id, "client", client.id, tipo=kind, pedido=r["n"], prazo=r["prazo"])
    return r, True


def open_requests(s) -> list[tuple[Client, dict]]:
    out = []
    for client in s.scalars(select(Client).order_by(Client.id)):
        out += [(client, r) for r in requests_of(client) if not r.get("resposta")]
    return sorted(out, key=lambda cr: cr[1]["prazo"])


def close(s, client: Client, actor: str, number: int | None, note: str, today: date) -> list[dict]:
    """Registra a resposta da equipe ao pedido ``number`` (ou a todos os abertos do cliente)."""
    items = requests_of(client)
    done = [r for r in items if not r.get("resposta") and (number is None or r["n"] == number)]
    for r in done:
        r["resposta"] = {"em": today.isoformat(), "por": actor, "nota": note[:300]}
        audit(s, actor, "lgpd_respondido", client.id, "client", client.id, pedido=r["n"], tipo=r["tipo"], nota=note[:300])
    if done:
        _save(client, items)
    return done


def request_line(client: Client, r: dict, today: date) -> str:
    due = date.fromisoformat(r["prazo"])
    if r.get("resposta"):
        state = f"respondido em {fmt_date(date.fromisoformat(r['resposta']['em']))}"
    elif due < today:
        state = f"⚠️ venceu em {fmt_date(due)}"
    else:
        state = f"prazo {fmt_date(due)}"
    text = f" — “{r['texto'][:120]}”" if r.get("texto") else ""
    return (f"• [{client.display_name}] nº {r['n']} {SHORT[r['tipo']]}, de {r['nome'] or 'titular'} "
            f"({fmt_phone(r['numero'])}) em {fmt_date(date.fromisoformat(r['em']))}: {state}{text}")


def reminders(sv: Services, s) -> int:
    """Rotina diária: lembra a equipe dos pedidos perto do prazo e dos vencidos (uma vez cada)."""
    today, sent = sv.today(), 0
    for client in s.scalars(select(Client).order_by(Client.id)):
        items = requests_of(client)
        changed = False
        for r in items:
            if r.get("resposta"):
                continue
            due = date.fromisoformat(r["prazo"])
            stage = "vencido" if today > due else "aviso" if (due - today).days <= REMIND_DAYS else None
            if stage is None or stage in r["lembretes"]:
                continue
            r["lembretes"].append(stage)
            changed = True
            sent += 1
            verb = "venceu" if stage == "vencido" else "vence"
            notify_admin(sv, s, "lgpd_prazo", f"O pedido de {SHORT[r['tipo']]} (LGPD) de {r['nome'] or 'titular'} "
                         f"({fmt_phone(r['numero'])}) {verb} em {fmt_date(due)} e segue sem resposta registrada. Responda "
                         f"pela conversa e registre: /lgpd {client.cnpj} ok [nota].", client=client, urgent=True)
        if changed:
            _save(client, items)
    return sent
