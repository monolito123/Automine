"""Comandos do administrador pelo WhatsApp (números em ADMIN_NUMBERS ou a conversa "comigo" do número do robô).

Aqui fica tudo o que precisa de decisão humana: liberar contrato com assinatura a conferir, validar valores negociados
com fornecedores e adquirentes, registrar implementação e economia realizada, faturar, suspender e liberar acesso.
Cliente pode ser indicado por CNPJ, ``#id`` ou telefone; oportunidade por código (``OP-12`` ou ``OP-000012``).
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from sqlalchemy import func, select

from .. import offer_catalog, price_index
from ..analysis.engine import build_profile
from ..analysis.offers import (LABELS, REQUIRED, bucket_rates, compare, monthly_rent, months_of, settlement_days,
                               settlement_label)
from ..analysis.payments import BUCKETS, compare_rates, effective_rates
from ..calendar_br import add_business_days
from ..documents.kinds import KINDS, REQUIREMENTS
from ..models import (Client, ClientStatus, Contact, Contract, Document, Invoice, LLMUsage, Obligation, Offer, Opportunity,
                      OpportunityStatus, OutboxMessage, Realization, Reference, audit)
from ..references import Refs, set_reference
from ..timeutil import competence_label, competence_of, fmt_date, fmt_datetime, previous_competence
from ..transport import queue_document
from ..util import brl, fmt_cnpj, mask_cpf, normalize, only_digits, parse_number, pct
from . import billing, client_flow, compliance, contract_flow, privacy, retention, signups, texts
from .common import (client_contacts, client_label, drop_alternatives, find_clients, find_opportunity, get_or_create_contact,
                     net_of, opp_block, opp_detail, opp_status_label, opp_value_text, plan_text, say, tell_client, totals)
from .context import Inbound, Services

COMP_RE = re.compile(r"^(\d{4})-(\d{2})$")
FAT_RE = re.compile(r"FAT[-\s]?(\d{4})[-\s]?(\d{1,6})", re.I)
TACIT_DAYS = 5  # cláusula 6.2

HELP = """*Comandos do administrador*
_<cliente> = CNPJ, #id ou telefone · OP-n = código da economia_

*Clientes*
/status — visão geral do dia
/clientes [ativos|bloqueados|assinatura|cadastro|encerrados|busca]
/cliente <busca> — ficha completa
/docs <cliente> · /doc <id> [ok | tipo <tipo> [AAAA-MM]]
/contrato <cliente>
/ativar <cliente> [forcar] · /recusar <cliente> <motivo>
/vincular <telefone> <cliente>
/msg <cliente> <texto>
/pausar <cliente|telefone> [horas] · /retomar <cliente|telefone>
/bloquear <cliente> <motivo> · /desbloquear <cliente>
/dispensar <cliente> <documento> · /exigir <cliente> <documento>
/encerrar <cliente> <motivo>
/guardar <cliente> [motivo | fim] — documentos depois do encerramento (cláusula 9.5) e dados de cadastro parado
/lgpd [cliente] · /lgpd <cliente> ok [nº] [nota] — pedidos de titulares (prazo de 15 dias)
/anexar <cliente> [tipo] [AAAA-MM] — na legenda de um arquivo

*Economias*
/ops [cliente|OP-n] [validacao|estimadas|validadas|aprovadas|implementadas|descartadas]
/reanalisar <cliente>
/validar OP-n [mensal] [pontual] [nota]
/proposta OP-n debito=0,99 vista=2,49 2a6=2,99 7a12=3,49 [aluguel=0] [antecipacao=1,49] [boleto=1,49] [nota]
/taxas <cliente> <adquirente> debito=1,2 vista=2,9 … [antecipacao=1,99]
/ofertas [cliente] — maquininhas: catálogo ou comparação do cliente
/ofertas <cliente> prazo 0|1|30|auto — em quantos dias ele recebe hoje
/oferta <id> [ok|on|off] — ver, confirmar a tabela, ligar ou desligar
/oferta nova <id> <prazo> debito=… vista=… 2a6=… 7a12=… [pix=…] <provedor>, <plano>
/descartar OP-n [motivo] · /aprovar OP-n
/implementado OP-n [AAAA-MM início da captura]
/realizado OP-n <valor> [AAAA-MM] [nota]

*Faturas*
/fatura <cliente> [AAAA-MM] · /fatura FAT-AAAA-n
/pago FAT-AAAA-n · /cancelar FAT-AAAA-n <motivo>

*Sistema*
/ref [categoria.chave valor [fonte]] · /custos · /resumo"""

RATE_KEYS = {"debito": "debito", "deb": "debito", "credito": "credito_vista", "vista": "credito_vista",
             "avista": "credito_vista", "credito_vista": "credito_vista", "2a6": "credito_2a6", "credito_2a6": "credito_2a6",
             "parcelado": "credito_2a6", "7a12": "credito_7a12", "credito_7a12": "credito_7a12", "voucher": "voucher",
             "vale": "voucher", "pix": "pix"}
EXTRA_KEYS = {"aluguel": "aluguel", "antecipacao": "antecipacao", "antecip": "antecipacao", "boleto": "boleto"}
OPP_FILTERS = {"validacao": (OpportunityStatus.IN_VALIDATION,), "estimadas": (OpportunityStatus.ESTIMATED,),
               "validadas": (OpportunityStatus.VALIDATED,), "aprovadas": (OpportunityStatus.APPROVED,),
               "implementadas": (OpportunityStatus.IMPLEMENTED,), "descartadas": (OpportunityStatus.DISCARDED,)}
CLIENT_FILTERS = {"ativos": ClientStatus.ACTIVE, "bloqueados": ClientStatus.LOCKED,
                  "assinatura": ClientStatus.AWAITING_SIGNATURE, "cadastro": ClientStatus.ONBOARDING,
                  "encerrados": ClientStatus.TERMINATED}
STATUS_LABEL = {ClientStatus.ONBOARDING: "em cadastro", ClientStatus.AWAITING_SIGNATURE: "aguardando assinatura",
                ClientStatus.ACTIVE: "ativo", ClientStatus.LOCKED: "⛔ suspenso", ClientStatus.TERMINATED: "encerrado"}


class AdminError(Exception):
    """Erro de uso do comando: vira resposta para o administrador."""


@dataclass
class Ctx:
    sv: Services
    s: object
    wa: str  # quem mandou o comando
    actor: str
    ev: Inbound

    def reply(self, text: str) -> None:
        say(self.s, self.wa, text)


def handle(sv: Services, s, ev: Inbound) -> None:
    ctx = Ctx(sv, s, ev.wa_id, f"admin:{ev.wa_id}", ev)
    text = ev.body
    if ev.has_file and not text.startswith("/"):
        ctx.reply("Recebi o arquivo. Para anexar a um cliente, reenvie com a legenda */anexar <cliente> [tipo]*.")
        return
    if not text.startswith("/"):
        if ev.type in ("audio", "unsupported", "too_large"):
            ctx.reply("Só entendo comandos em texto. Envie /ajuda para ver a lista.")
        else:
            ctx.reply("Olá! Comandos começam com */* — envie */ajuda* para ver a lista. Avisos chegam por aqui e no "
                      "resumo das " + " e ".join(f"{h}h" for h in sv.settings.digest_hours) + ".")
        return
    name, _, rest = text[1:].partition(" ")
    command = COMMANDS.get(normalize(name))
    if command is None:
        ctx.reply(f"Não conheço o comando /{name}. Envie /ajuda.")
        return
    try:
        answer = command(ctx, rest.strip())
    except AdminError as exc:
        answer = f"⚠️ {exc}"
    if answer:
        ctx.reply(answer)


# --------------------------------------------------------------------------- auxiliares

def _client(ctx: Ctx, query: str) -> Client:
    found = [c for c in find_clients(ctx.s, query) if c is not None]
    if not found:
        raise AdminError(f"Cliente não encontrado: {query or '(vazio)'}. Use CNPJ, #id ou telefone.")
    if len(found) > 1:
        raise AdminError("Mais de um cliente encontrado:\n" + "\n".join(f"#{c.id} {client_label(c)}" for c in found)
                         + "\nRepita com o #id.")
    return found[0]


def _client_and_rest(ctx: Ctx, rest: str) -> tuple[Client, str]:
    token, _, tail = rest.strip().partition(" ")
    if not token:
        raise AdminError("Informe o cliente (CNPJ, #id ou telefone).")
    return _client(ctx, token), tail.strip()


def _opp(ctx: Ctx, rest: str) -> tuple[Opportunity, list[str]]:
    parts = rest.split()
    opp = find_opportunity(ctx.s, None, parts[0]) if parts else None
    if opp is None:
        raise AdminError("Informe o código da economia, por exemplo OP-12.")
    return opp, parts[1:]


def _invoice(ctx: Ctx, text: str) -> Invoice:
    m = FAT_RE.search(text or "")
    if not m:
        raise AdminError("Informe o código da fatura, por exemplo FAT-2026-1.")
    code = f"FAT-{m.group(1)}-{int(m.group(2)):06d}"
    inv = ctx.s.scalar(select(Invoice).where(Invoice.code == code))
    if inv is None:
        raise AdminError(f"Fatura {code} não encontrada.")
    return inv


def _comp(token: str | None) -> str | None:
    m = COMP_RE.match(token or "")
    if not m:
        return None
    if not 1 <= int(m.group(2)) <= 12:
        raise AdminError(f"Competência inválida: {token} (use AAAA-MM).")
    return token


def _numbers_then_text(args: list[str], limit: int) -> tuple[list[float], str]:
    """Separa os primeiros números (até ``limit``) do texto livre que vem depois."""
    nums: list[float] = []
    i = 0
    while i < len(args) and len(nums) < limit:
        token = args[i]
        if not re.fullmatch(r"(R\$)?-?[\d.,]+", token, re.I):
            break
        value = parse_number(token)
        if value is None:
            break
        nums.append(value)
        i += 1
    return nums, " ".join(args[i:]).strip()


def _parse_rates(args: list[str]) -> tuple[dict[str, float], dict[str, float], str]:
    rates: dict[str, float] = {}
    extra: dict[str, float] = {}
    note: list[str] = []
    for token in args:
        if "=" not in token:
            note.append(token)
            continue
        key, _, raw = token.partition("=")
        key = normalize(key)
        value = parse_number(raw)
        if value is None:
            raise AdminError(f"Valor inválido em {token}.")
        if key in RATE_KEYS:
            rates[RATE_KEYS[key]] = value
        elif key in EXTRA_KEYS:
            extra[EXTRA_KEYS[key]] = value
        else:
            raise AdminError(f"Não conheço “{key}”. Use: debito, vista, 2a6, 7a12, voucher, pix, aluguel, antecipacao, "
                             "boleto.")
    return rates, extra, " ".join(note)


def _requirement(token: str) -> str:
    t = normalize(token).replace(" ", "_")
    if t in REQUIREMENTS:
        return t
    aliases = {"energia": "conta_energia", "luz": "conta_energia", "agua": "conta_agua", "telefone": "conta_telecom",
               "telecom": "conta_telecom", "internet": "conta_telecom", "banco": "tarifas_bancarias",
               "extrato": "tarifas_bancarias", "maquininha": "extrato_maquininha", "pos": "extrato_maquininha",
               "notas": "notas_compra", "nfe": "notas_compra", "guias": "guias_impostos", "impostos": "guias_impostos",
               "das": "guias_impostos", "darf": "guias_impostos", "vendas": "faturamento", "pgdas": "faturamento"}
    if t in aliases:
        return aliases[t]
    raise AdminError("Documento mensal desconhecido. Opções: " + ", ".join(REQUIREMENTS))


def _contacts_for(ctx: Ctx, token: str) -> list[Contact]:
    digits = only_digits(token)
    if len(digits) >= 10 and not token.startswith("#"):
        contact = ctx.s.scalar(select(Contact).where(Contact.wa_id.like(f"%{digits[-10:]}")))
        if contact is not None:
            return [contact]
    return client_contacts(ctx.s, _client(ctx, token))


def _capture_default(ctx: Ctx) -> str:
    """Primeira competência cheia com o novo custo: o mês atual até o dia 5, senão o seguinte (cl. 7.2)."""
    today = ctx.sv.today()
    if today.day <= 5:
        return competence_of(today)
    return competence_of((today.replace(day=28) + timedelta(days=4)).replace(day=1))


# --------------------------------------------------------------------------- visão geral

def cmd_help(ctx: Ctx, rest: str) -> str:
    return HELP


def team_todo(sv: Services, s) -> list[str]:
    """O que depende da equipe agora (usado no /status e no resumo do dia)."""
    count = lambda q: s.scalar(q) or 0  # noqa: E731
    signed = count(select(func.count()).select_from(Contract).where(Contract.status == "assinado"))
    validating = count(select(func.count()).select_from(Opportunity).where(
        Opportunity.status == OpportunityStatus.IN_VALIDATION))
    approved = count(select(func.count()).select_from(Opportunity).where(Opportunity.status == OpportunityStatus.APPROVED))
    to_review = count(select(func.count()).select_from(Document).where(Document.status == "revisar"))
    contested = count(select(func.count()).select_from(Invoice).where(Invoice.status == "contestada"))
    failed = count(select(func.count()).select_from(OutboxMessage).where(
        OutboxMessage.failed_at >= sv.now() - timedelta(days=1)))
    stale = len(offer_catalog.stale_offers(s, sv.today()))
    todo = []
    if signed:
        todo.append(f"• {signed} contrato(s) assinado(s) para conferir (/clientes assinatura)")
    if validating:
        todo.append(f"• {validating} economia(s) para negociar e validar (/ops validacao)")
    if approved:
        todo.append(f"• {approved} economia(s) aprovada(s) para implementar (/ops aprovadas)")
    if to_review:
        todo.append(f"• {to_review} documento(s) para conferir")
    if contested:
        todo.append(f"• {contested} fatura(s) contestada(s) em conciliação")
    if failed:
        todo.append(f"• {failed} mensagem(ns) não entregue(s) nas últimas 24h")
    if stale:
        todo.append(f"• {stale} oferta(s) de maquininha com tabela vencida, fora das comparações (/ofertas)")
    lgpd = privacy.open_requests(s)
    if lgpd:
        late = sum(1 for _, r in lgpd if date.fromisoformat(r["prazo"]) < sv.today())
        todo.append(f"• {len(lgpd)} pedido(s) de titular (LGPD) em aberto" + (f", {late} vencido(s)" if late else "")
                    + " (/lgpd)")
    return todo


def cmd_status(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    by_status = dict(s.execute(select(Client.status, func.count()).group_by(Client.status)).all())
    opps = list(s.scalars(select(Opportunity).where(Opportunity.status.in_(OpportunityStatus.OPEN))))
    impl = [o for o in opps if o.status == OpportunityStatus.IMPLEMENTED]
    waiting = [o for o in opps if o.status in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED)]
    validating = [o for o in opps if o.status == OpportunityStatus.IN_VALIDATION]
    approved = [o for o in opps if o.status == OpportunityStatus.APPROVED]
    invoices = list(s.scalars(select(Invoice).where(Invoice.status.in_(billing.OPEN))))
    overdue = [i for i in invoices if i.status == "vencida"]
    queued = s.scalar(select(func.count()).select_from(OutboxMessage).where(
        OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None))) or 0
    gateway = sv.state.get("gateway", "sem notícia desde que o bot iniciou")
    if not sv.settings.healthcheck_url:
        monitor = "desligado (configure HEALTHCHECK_URL — docs/IMPLANTACAO.md, passo 9)"
    elif sv.state.get("heartbeat_at"):
        monitor = (f"último sinal {fmt_datetime(sv.state['heartbeat_at'])} "
                   f"({'ok' if sv.state.get('heartbeat_ok') else 'falha: ' + str(sv.state.get('heartbeat_note'))})")
    else:
        monitor = "ligado, primeiro sinal no próximo ciclo"
    lines = [f"📊 *Automine — {fmt_datetime(sv.now())}*",
             f"WhatsApp: {gateway}" + (f" · número {sv.state['me']}" if sv.state.get("me") else ""),
             f"Monitor externo: {monitor}",
             "",
             "*Clientes:* " + " · ".join(f"{STATUS_LABEL.get(k, k)} {v}" for k, v in sorted(by_status.items())) if by_status
             else "*Clientes:* nenhum ainda",
             f"*Economia implementada:* {brl(totals(impl)[0])}/mês ({len(impl)} itens)",
             f"*Em implementação:* {len(approved)} · *aguardando o cliente:* {len(waiting)} · *em validação:* {len(validating)}",
             f"*Potencial identificado:* {brl(totals(opps)[0])}/mês + {brl(totals(opps)[1])} de recuperação",
             f"*Faturas em aberto:* {len(invoices)} ({brl(sum(i.amount for i in invoices))})"
             + (f" · ⚠️ {len(overdue)} vencida(s)" if overdue else ""),
             ""]
    lines += ["*Pendências da equipe:*"] + (team_todo(sv, s) or ["• nenhuma 🎉"])
    if queued:
        lines.append(f"\nFila de envio: {queued} mensagem(ns)")
    return "\n".join(lines)


def cmd_clients(ctx: Ctx, rest: str) -> str:
    f = normalize(rest)
    if f and f not in CLIENT_FILTERS:
        found = find_clients(ctx.s, rest)
        if not found:
            return "Nenhum cliente encontrado."
        rows = found
    else:
        q = select(Client).order_by(Client.id.desc()).limit(40)
        if f:
            q = q.where(Client.status == CLIENT_FILTERS[f])
        rows = list(ctx.s.scalars(q))
    if not rows:
        return "Nenhum cliente nessa situação."
    return "\n".join(f"#{c.id} {c.display_name[:40]} · {fmt_cnpj(c.cnpj)} · {STATUS_LABEL.get(c.status, c.status)}"
                     + (f" · {plan_text(c)}" if c.plan else "") for c in rows)


def cmd_client(ctx: Ctx, rest: str) -> str:
    s = ctx.s
    c = _client(ctx, rest)
    lines = [f"*{c.razao_social}* (#{c.id})" + (f" — {c.nome_fantasia}" if c.nome_fantasia else ""),
             f"CNPJ {fmt_cnpj(c.cnpj)} · {c.municipio or '-'}/{c.uf or '-'} · regime {c.regime}",
             f"Atividade: {c.cnae_codigo or '-'} {c.cnae_descricao or ''}".strip(),
             f"Situação: {STATUS_LABEL.get(c.status, c.status)}" + (f" — {c.lock_reason.splitlines()[0]}" if c.lock_reason else ""),
             f"Comissão: {plan_text(c)}" + (f" · ativo desde {fmt_date(c.activated_at)}" if c.activated_at else "")]
    for ct in client_contacts(s, c):
        paused = f" · ⏸️ pausado até {fmt_datetime(ct.human_pause_until)}" if ct.human_pause_until and \
            ct.human_pause_until > ctx.sv.now() else ""
        lines.append(f"👤 {ct.name or ct.profile_name or '-'} · {ct.wa_id} · CPF {mask_cpf(ct.cpf)}"
                     + (f" · {ct.email}" if ct.email else "") + (" · principal" if ct.is_primary else "") + paused)
    contract = s.scalar(select(Contract).where(Contract.client_id == c.id).order_by(Contract.id.desc()))
    if contract:
        level = (contract.validation or {}).get("nivel")
        lines.append(f"📄 Contrato {contract.code}: {contract.status}" + (f" (assinatura {level})" if level else ""))
    opps = list(s.scalars(select(Opportunity).where(Opportunity.client_id == c.id)))
    if opps:
        counts: dict[str, int] = {}
        for o in opps:
            counts[opp_status_label(o)] = counts.get(opp_status_label(o), 0) + 1
        live = [o for o in opps if o.status != OpportunityStatus.DISCARDED]
        impl = [o for o in opps if o.status == OpportunityStatus.IMPLEMENTED]
        lines.append(f"💰 {len(opps)} economias ({', '.join(f'{v} {k}' for k, v in counts.items())})")
        lines.append(f"   implementado {brl(totals(impl)[0])}/mês · potencial {brl(totals(live)[0])}/mês + "
                     f"{brl(totals(live)[1])}")
    pend = compliance.pending_obligations(s, c)
    if pend:
        lines.append("📌 Pendências: " + "; ".join(f"{compliance.requirement_label(o.requirement)} "
                                                   f"{competence_label(o.competence)}" for o in pend[:6]))
    waived = (c.profile or {}).get("dispensados") or []
    lines.append("📅 Exige todo mês: " + ", ".join(compliance.requirements_of(c))
                 + (f" (dispensados: {', '.join(waived)})" if waived else ""))
    inv = billing.open_invoices(s, c)
    if inv:
        lines.append("🧾 Faturas em aberto: " + "; ".join(f"{i.code} {brl(i.amount)} ({i.status})" for i in inv))
    ndocs = s.scalar(select(func.count()).select_from(Document).where(Document.client_id == c.id)) or 0
    lines.append(f"📎 {ndocs} documento(s) — /docs {c.cnpj}")
    missing = compliance.missing_diagnosis(c)
    if missing and c.status in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
        lines.append("🔎 Diagnóstico sem: " + ", ".join(KINDS[k].label.split(" (")[0] for k, _ in missing[:6]))
    return "\n".join(lines)


# --------------------------------------------------------------------------- documentos

def cmd_docs(ctx: Ctx, rest: str) -> str:
    c = _client(ctx, rest)
    docs = list(ctx.s.scalars(select(Document).where(Document.client_id == c.id).order_by(Document.id.desc()).limit(20)))
    if not docs:
        return f"{c.display_name}: nenhum documento ainda."
    icon = {"processado": "✅", "revisar": "🟡", "erro": "❌", "conferido": "☑️", retention.DELETED: "🗑️"}
    return f"*Documentos de {c.display_name}* (últimos {len(docs)})\n" + "\n".join(
        f"{icon.get(d.status, '•')} #{d.id} {d.kind} {competence_label(d.competence) if d.competence else ''} — "
        f"{(d.summary or d.filename or '')[:90]}" for d in docs) + "\n\n/doc <id> mostra o arquivo; /doc <id> ok confirma."


def cmd_doc(ctx: Ctx, rest: str) -> str:
    parts = rest.split()
    if not parts or not parts[0].lstrip("#").isdigit():
        raise AdminError("Use /doc <id> [ok | tipo <tipo> [AAAA-MM]].")
    s, sv = ctx.s, ctx.sv
    doc = s.get(Document, int(parts[0].lstrip("#")))
    if doc is None:
        raise AdminError("Documento não encontrado.")
    client = s.get(Client, doc.client_id) if doc.client_id else None
    action = normalize(parts[1]) if len(parts) > 1 else ""
    if doc.status == retention.DELETED:
        if action:
            raise AdminError(f"O documento #{doc.id} foi eliminado: não há arquivo nem dados para conferir.")
        return (f"#{doc.id} · {client.display_name if client else '-'} · {doc.kind} · {competence_label(doc.competence)} · "
                f"{doc.summary or 'eliminado'}")
    if not action:
        queue_document(s, ctx.wa, doc.storage_path, doc.filename or f"documento-{doc.id}", mime=doc.mime or "application/pdf",
                       caption=f"Documento #{doc.id}")
        keys = ", ".join(k for k in (doc.extracted or {}) if not k.startswith("_"))[:300]
        return (f"#{doc.id} · {client.display_name if client else '-'} · {doc.kind} · {competence_label(doc.competence)} · "
                f"{doc.status} (confiança {doc.confidence or 0:.0%})\n{doc.summary or ''}"
                + (f"\nCampos lidos: {keys}" if keys else "") + (f"\nErro: {doc.error}" if doc.error else ""))
    if client is None:
        raise AdminError("Documento sem cliente.")
    if action == "ok":
        if doc.kind in ("outro", "contrato_assinado"):
            raise AdminError("Indique o tipo: /doc <id> tipo <tipo> [AAAA-MM]. Tipos: " + ", ".join(
                k for k in KINDS if k not in ("outro", "contrato_assinado")))
        doc.status = "processado" if _has_data(doc) else "conferido"
    elif action == "tipo":
        kind = normalize(parts[2]) if len(parts) > 2 else ""
        if kind not in KINDS or kind in ("outro", "contrato_assinado"):
            raise AdminError("Tipos: " + ", ".join(k for k in KINDS if k not in ("outro", "contrato_assinado")))
        comp = _comp(parts[3]) if len(parts) > 3 else None
        result = sv.pipeline.reprocess(s, doc, client, expected_kind=kind)
        if result.kind != kind or result.needs_review:
            doc.kind, doc.status = kind, ("processado" if result.kind == kind and _has_data(doc) else "conferido")
            if result.kind != kind:
                doc.extracted = {"_conferido_pela_equipe": True}
            doc.summary = f"{KINDS[kind].label} (conferido pela equipe)"
        if comp:
            doc.competence = comp
    else:
        raise AdminError("Use /doc <id>, /doc <id> ok ou /doc <id> tipo <tipo> [AAAA-MM].")
    audit(s, ctx.actor, "documento_conferido", client.id, "document", doc.id, tipo=doc.kind, competencia=doc.competence)
    compliance.record_diagnosis(client, doc.kind)
    ob = compliance.fulfill(sv, s, client, doc.kind, doc.competence, doc.extracted, doc.id)
    compliance.auto_require(client, doc.kind, doc.extracted)
    if doc.status == "processado":
        client_flow.schedule_analysis(sv, client)
    unlocked = compliance.check_unlock(sv, s, client) if client.status == ClientStatus.LOCKED else False
    return (f"#{doc.id} confirmado como {doc.kind} {competence_label(doc.competence) if doc.competence else ''}"
            + (" · pendência cumprida" if ob else "") + (" · acesso liberado" if unlocked else "")
            + (" · entra na próxima análise" if doc.status == "processado" else " · sem dados para análise"))


def _has_data(doc: Document) -> bool:
    return any(not k.startswith("_") and k != "competencia" for k in (doc.extracted or {}))


def cmd_attach(ctx: Ctx, rest: str) -> str:
    ev, s, sv = ctx.ev, ctx.s, ctx.sv
    if not ev.has_file or not ev.media:
        raise AdminError("Envie o arquivo com a legenda /anexar <cliente> [tipo] [AAAA-MM].")
    client, tail = _client_and_rest(ctx, rest)
    args = [normalize(a) for a in tail.split()]
    kind = next((a for a in args if a in KINDS), None)
    comp = next((_comp(a) for a in args if COMP_RE.match(a)), None)
    if kind == "contrato_assinado":
        contract = contract_flow.current_contract(s, client)
        contacts = client_contacts(s, client)
        if contract is None or not contacts:
            raise AdminError("Cliente sem contrato emitido ou sem contato cadastrado.")
        if not ev.is_pdf:
            raise AdminError("O contrato assinado precisa ser o PDF.")
        contract_flow.receive_signed(sv, s, ev, contacts[0], client, contract)
        return f"Contrato {contract.code} recebido e conferido: {(contract.validation or {}).get('decisao', '-')}."
    results = sv.pipeline.ingest(s, client=client, contact=None, data=ev.media, filename=ev.filename or "arquivo",
                                 mime=ev.mime or "application/octet-stream", caption="", expected_kind=kind, source="admin",
                                 received_at=sv.now())
    if comp:
        for r in results:
            if not r.duplicate and r.document.competence is None:
                r.document.competence = r.competence = comp
    lines, review, _new = client_flow.register_results(sv, s, client, results)
    unlocked = compliance.check_unlock(sv, s, client) if client.status == ClientStatus.LOCKED else False
    out = f"Anexado a {client.display_name}:\n" + "\n".join(lines)
    if review:
        out += "\nPara confirmar: " + ", ".join(f"/doc {r.document.id} tipo <tipo>" for r in review)
    return out + ("\nAcesso liberado." if unlocked else "")


# --------------------------------------------------------------------------- contrato e acesso

def cmd_contract(ctx: Ctx, rest: str) -> str:
    c = _client(ctx, rest)
    contract = ctx.s.scalar(select(Contract).where(Contract.client_id == c.id).order_by(Contract.id.desc()))
    if contract is None:
        return f"{c.display_name}: nenhum contrato emitido."
    path = contract.signed_pdf_path or contract.pdf_path
    suffix = "assinado" if contract.signed_pdf_path else "enviado"
    queue_document(ctx.s, ctx.wa, path, f"Contrato-{contract.code}-{suffix}.pdf", caption=f"Contrato {contract.code} ({suffix})")
    v = contract.validation or {}
    lines = [f"Contrato {contract.code} · {contract.status} · enviado {fmt_datetime(contract.sent_at)}"]
    if v:
        lines.append(f"Assinatura: {v.get('nivel', '-')} · decisão {v.get('decisao', '-')} · signatário "
                     f"{v.get('signatario') or '-'} · gov.br {'sim' if v.get('govbr') else 'não'} · cadeia "
                     f"{'confiável' if v.get('cadeia_confiavel') else 'não confirmada'}")
        lines += [f"• {m}" for m in (v.get("motivos") or [])] + [f"· {n}" for n in (v.get("notas") or [])]
    return "\n".join(lines)


def cmd_activate(ctx: Ctx, rest: str) -> str:
    c, tail = _client_and_rest(ctx, rest)
    if c.status in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
        return f"{c.display_name} já está ativo."
    contract = contract_flow.current_contract(ctx.s, c)
    if contract is None:
        raise AdminError("Cliente sem contrato emitido. O cadastro precisa chegar até a geração do contrato.")
    if contract.status == "enviado":
        if "forcar" not in normalize(tail):
            raise AdminError("O contrato ainda não voltou assinado. Se a assinatura chegou por outro canal, anexe o PDF "
                             "com /anexar <cliente> contrato_assinado ou use /ativar <cliente> forcar.")
        contract.validation = {**(contract.validation or {}), "ativado_sem_arquivo_por": ctx.actor}
    contract_flow.activate(ctx.sv, ctx.s, c, contract, actor=ctx.actor)
    return f"✅ {client_label(c)} ativado. O cliente já recebeu o checklist de documentos."


def cmd_reject(ctx: Ctx, rest: str) -> str:
    c, reason = _client_and_rest(ctx, rest)
    if len(reason) < 5:
        raise AdminError("Diga o motivo, ele vai para o cliente: /recusar <cliente> <motivo>.")
    contract = contract_flow.current_contract(ctx.s, c)
    if contract is None or contract.status != "assinado":
        raise AdminError("Não há contrato assinado aguardando conferência para este cliente.")
    contract_flow.reject(ctx.sv, ctx.s, c, contract, reason, ctx.actor)
    return f"Assinatura recusada; {c.display_name} recebeu o motivo e o pedido para assinar de novo."


def cmd_link(ctx: Ctx, rest: str) -> str:
    phone, _, query = rest.partition(" ")
    phone = only_digits(phone)
    if len(phone) < 10 or not query.strip():
        raise AdminError("Use /vincular <telefone com DDI e DDD> <cliente>.")
    c = _client(ctx, query.strip())
    contact = get_or_create_contact(ctx.s, phone)
    contact.client_id = c.id
    contact.is_primary = not any(x.is_primary for x in client_contacts(ctx.s, c) if x.id != contact.id)
    contact.state_data = {}
    if c.status in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
        contact.state = "ativo"
        say(ctx.s, phone, f"✅ Acesso autorizado! Este número agora também atende a *{c.display_name}*.\n\n" + texts.MENU)
    elif c.status == ClientStatus.AWAITING_SIGNATURE:
        contact.state = "aguardando_assinatura"
        say(ctx.s, phone, f"✅ Acesso autorizado para *{c.display_name}*. O contrato está aguardando assinatura.\n\n"
                          + texts.AWAITING_HELP)
    audit(ctx.s, ctx.actor, "numero_vinculado", c.id, "contact", contact.id, telefone=phone)
    return f"Número {phone} vinculado a {client_label(c)}."


def cmd_msg(ctx: Ctx, rest: str) -> str:
    token, _, text = rest.partition(" ")
    if not text.strip():
        raise AdminError("Use /msg <cliente|telefone> <texto>.")
    contacts = _contacts_for(ctx, token)
    for ct in contacts:
        say(ctx.s, ct.wa_id, text.strip())
    audit(ctx.s, ctx.actor, "mensagem_admin", contacts[0].client_id if contacts else None, texto=text[:300])
    return f"Enviado para {len(contacts)} número(s)."


def cmd_pause(ctx: Ctx, rest: str) -> str:
    token, _, tail = rest.partition(" ")
    if not token:
        raise AdminError("Use /pausar <cliente|telefone> [horas].")
    hours = parse_number(tail) if tail.strip() else 24.0
    contacts = _contacts_for(ctx, token)
    until = ctx.sv.now() + timedelta(hours=hours or 24.0)
    for ct in contacts:
        ct.human_pause_until = until
    return f"Robô pausado em {len(contacts)} conversa(s) até {fmt_datetime(until)}. /retomar {token} para voltar antes."


def cmd_resume(ctx: Ctx, rest: str) -> str:
    contacts = _contacts_for(ctx, rest.strip())
    for ct in contacts:
        ct.human_pause_until = None
    return f"Robô de volta em {len(contacts)} conversa(s)."


def cmd_lock(ctx: Ctx, rest: str) -> str:
    c, reason = _client_and_rest(ctx, rest)
    if c.status != ClientStatus.ACTIVE:
        raise AdminError(f"{c.display_name} não está ativo ({STATUS_LABEL.get(c.status, c.status)}).")
    compliance.lock(ctx.sv, ctx.s, c, reason or "Suspensão determinada pela equipe.", ctx.actor, manual=True)
    return f"⛔ {c.display_name} suspenso. /desbloquear {c.cnpj} para liberar."


def cmd_unlock(ctx: Ctx, rest: str) -> str:
    sv, s = ctx.sv, ctx.s
    c = _client(ctx, rest)
    if c.status != ClientStatus.LOCKED:
        return f"{c.display_name} não está suspenso."
    overdue = compliance.overdue_for_lock(s, c, sv.today())
    new_date = add_business_days(sv.today(), sv.settings.lock_grace_business_days, c.uf or "SP")
    for ob in overdue:
        ob.lock_date = new_date  # novo prazo, senão a rotina diária suspende de novo amanhã
    compliance.unlock(sv, s, c, actor=ctx.actor)
    return f"✅ {c.display_name} liberado." + (f" Documentos ainda pendentes com novo prazo: {fmt_date(new_date)}."
                                              if overdue else "")


def cmd_waive(ctx: Ctx, rest: str) -> str:
    c, tail = _client_and_rest(ctx, rest)
    req = _requirement(tail)
    compliance.set_requirement(c, req, required=False)
    n = 0
    for ob in ctx.s.scalars(select(Obligation).where(Obligation.client_id == c.id, Obligation.requirement == req,
                                                     Obligation.status == "pendente")):
        ob.status = "dispensada"
        n += 1
    audit(ctx.s, ctx.actor, "documento_dispensado", c.id, requisito=req)
    unlocked = compliance.check_unlock(ctx.sv, ctx.s, c) if c.status == ClientStatus.LOCKED else False
    return f"{compliance.requirement_label(req)} dispensado para {c.display_name} ({n} pendência(s) baixada(s))." + \
        (" Acesso liberado." if unlocked else "")


def cmd_require(ctx: Ctx, rest: str) -> str:
    c, tail = _client_and_rest(ctx, rest)
    req = _requirement(tail)
    compliance.set_requirement(c, req, required=True)
    audit(ctx.s, ctx.actor, "documento_exigido", c.id, requisito=req)
    return f"{compliance.requirement_label(req)} passa a ser exigido todo mês de {c.display_name} (a partir da próxima competência)."


def cmd_terminate(ctx: Ctx, rest: str) -> str:
    c, reason = _client_and_rest(ctx, rest)
    if c.status == ClientStatus.TERMINATED:
        return f"{c.display_name} já está encerrado."
    if len(reason) < 5:
        raise AdminError("Diga o motivo: /encerrar <cliente> <motivo>.")
    c.status, c.terminated_at = ClientStatus.TERMINATED, ctx.sv.now()
    c.lock_reason = reason
    c.profile = {k: v for k, v in (c.profile or {}).items() if k != retention.NOTICES_KEY}  # prazos novos, avisos novos
    price_index.purge_client(ctx.s, c.id)  # preços dele saem da comparação entre clientes
    for ct in client_contacts(ctx.s, c):
        ct.state = "encerrado"
    audit(ctx.s, ctx.actor, "contrato_encerrado", c.id, motivo=reason[:300])
    tail = billing.capture_tail(ctx.sv, ctx.s, c)
    tell_client(ctx.s, c, _termination_notice(ctx, c, tail))
    if tail:
        billed = ("Seguem faturadas todo mês, sozinhas, até o fim da captura (cláusula 11.3): "
                  + "; ".join(f"{o.code} até {competence_label(billing.capture_end(ctx.sv, o))}" for o in tail) + ".")
    elif billing.collecting(ctx.sv, ctx.s, c):
        billed = "Nenhuma economia em captura; o que já foi realizado e as faturas em aberto continuam na cobrança."
    else:
        billed = "Nenhuma economia em captura: não há mais faturas a emitir."
    docs = retention.plan_lines(ctx.s, c, ctx.sv.today())
    return (f"{c.display_name} encerrado e avisado pelo WhatsApp. {billed}"
            + ("\n\n*Documentos (cláusula 9.5)*\n" + "\n".join(docs) + f"\nAntes de cada eliminação a equipe é avisada. "
               f"Para segurar tudo (cobrança, contestação, processo): /guardar {c.cnpj} <motivo>" if docs else ""))


def _termination_notice(ctx: Ctx, c: Client, tail: list[Opportunity]) -> str:
    """O que continua valendo depois do encerramento, por escrito para o cliente (cláusulas 6.3, 7.4, 9.5 e 11.3)."""
    lines = [f"O contrato da *{c.display_name}* com a Automine foi encerrado em {fmt_date(ctx.sv.now())}."]
    if tail:
        lines += ["", "As comissões das economias já implementadas continuam até o fim de cada período de captura "
                      "(cláusula 11.3):"]
        lines += [f"• {o.code} {o.title}: até {competence_label(billing.capture_end(ctx.sv, o))}" for o in tail]
        lines += ["", "As faturas continuam chegando por aqui. Para que a economia seja medida, e não presumida "
                      "(cláusula 7.4), mande o extrato de cada mês."]
    opps = ctx.s.scalars(select(Opportunity).where(Opportunity.client_id == c.id, Opportunity.notified_at.is_not(None),
                                                   Opportunity.status != OpportunityStatus.IMPLEMENTED))
    if any(o.status != OpportunityStatus.DISCARDED or (o.evidence or {}).get("recusa") for o in opps):
        lines += ["", f"Economias que apresentamos e que forem implementadas até {fmt_date(retention.claim_until(c))} "
                      "também geram comissão, mesmo as recusadas (cláusulas 6.3 e 11.3)."]
    lines += ["", "Seus documentos: apagamos as cópias em até 30 dias e guardamos só o que comprova as comissões "
                  "(cláusula 9.5). Para falar com a equipe, responda *especialista*."]
    return "\n".join(lines)


def cmd_guard(ctx: Ctx, rest: str) -> str:
    """Cláusula 9.5 e cadastros parados: o que fica e o que sai dos documentos e dados; segura ou libera a eliminação."""
    c, arg = _client_and_rest(ctx, rest)
    hold = retention.hold_of(c)
    signup = c.status in signups.STATUSES
    rule = "do cadastro parado (LGPD)" if signup else "da cláusula 9.5"
    if normalize(arg) in ("fim", "liberar", "off"):
        if not hold:
            raise AdminError(f"{c.display_name} não tem guarda pedida.")
        # avisos antigos não valem: cada eliminação ganha aviso novo, com 7 dias para baixar o que for preciso
        drop = (retention.HOLD_KEY, retention.NOTICES_KEY, signups.NOTICE_KEY)
        c.profile = {k: v for k, v in (c.profile or {}).items() if k not in drop}
        audit(ctx.s, ctx.actor, "guarda_liberada", c.id, motivo=hold.get("motivo"))
        head = f"Guarda de {c.display_name} liberada: os prazos {rule} voltam a valer, sempre com aviso antes."
    elif arg:
        if len(arg) < 5:
            raise AdminError("Diga o motivo: /guardar <cliente> <motivo> (cobrança, contestação, processo…).")
        c.profile = {**(c.profile or {}), retention.HOLD_KEY: {"motivo": arg[:300], "por": ctx.actor,
                                                               "em": ctx.sv.now().isoformat()}}
        audit(ctx.s, ctx.actor, "guarda_pedida", c.id, motivo=arg[:300])
        head = (f"Nenhum {'dado' if signup else 'documento'} de {c.display_name} será apagado até /guardar {c.cnpj} fim. "
                f"Motivo: {arg[:300]}")
    else:
        head = f"*{'Dados' if signup else 'Documentos'} de {c.display_name}*" + (
            f"\n⏸️ Guarda pedida em {fmt_date(datetime.fromisoformat(hold['em']))}: {hold['motivo']} — nada sai até "
            f"/guardar {c.cnpj} fim" if hold else "")
    if signup:
        due = signups.deletion_date(ctx.sv, ctx.s, c)
        since = fmt_date(signups.last_activity(ctx.s, c))
        if due:
            return (head + f"\n\nCadastro sem contrato assinado, sem resposta desde {since}: os dados saem em {fmt_date(due)} "
                    "(LGPD), com aviso à pessoa e à equipe 7 dias antes. Uma resposta da pessoa reinicia o prazo."
                    + ("" if arg else f"\nPara manter: /guardar {c.cnpj} <motivo>"))
        return head + f"\n\nCadastro sem resposta desde {since}. Os dados ficam: {signups.kept_because(ctx.s, c)}."
    if c.status != ClientStatus.TERMINATED or c.terminated_at is None:
        return head + "\n\nContrato em vigor: os documentos ficam enquanto ele durar (cláusula 9.5)."
    lines = retention.plan_lines(ctx.s, c, ctx.sv.today()) or ["• nenhum documento guardado"]
    return (head + f"\n\nEncerrado em {fmt_date(retention.ended_on(c))}. Pela cláusula 9.5:\n" + "\n".join(lines)
            + ("" if hold or arg else f"\n\nPara segurar tudo (cobrança, contestação, processo): /guardar {c.cnpj} <motivo>"))


# --------------------------------------------------------------------------- economias

def cmd_lgpd(ctx: Ctx, rest: str) -> str:
    """Pedidos de titulares (LGPD, arts. 18 e 19): lista com prazo e registro da resposta dada pela conversa."""
    today = ctx.sv.today()
    if not rest.strip():
        items = privacy.open_requests(ctx.s)
        if not items:
            return "Nenhum pedido de titular (LGPD) em aberto. ✅"
        return "\n".join([f"*Pedidos LGPD em aberto* ({len(items)})"] + [privacy.request_line(c, r, today) for c, r in items]
                         + ["", "Responda pela conversa e registre: /lgpd <cliente> ok [nº] [nota]."])
    c, arg = _client_and_rest(ctx, rest)
    word, _, tail = arg.partition(" ")
    if normalize(word) not in ("ok", "respondido", "respondida"):
        if arg:
            raise AdminError("Use /lgpd <cliente> para ver ou /lgpd <cliente> ok [nº] [nota] para registrar a resposta.")
        items = privacy.requests_of(c)
        if not items:
            return f"{c.display_name}: nenhum pedido de titular registrado."
        return "\n".join(privacy.request_line(c, r, today) for r in items)
    number, _, note = tail.strip().partition(" ")
    if not number.isdigit():
        number, note = "", tail.strip()
    done = privacy.close(ctx.s, c, ctx.actor, int(number) if number else None, note, today)
    if not done:
        raise AdminError(f"{c.display_name}: nenhum pedido em aberto" + (f" com o nº {number}." if number else "."))
    return "Resposta registrada: " + ", ".join(f"nº {r['n']} ({privacy.SHORT[r['tipo']]})" for r in done) + "."


def cmd_ops(ctx: Ctx, rest: str) -> str:
    s = ctx.s
    args = rest.split()
    if args and find_opportunity(s, None, args[0]):
        opp = find_opportunity(s, None, args[0])
        client = s.get(Client, opp.client_id)
        extra = []
        ev = opp.evidence or {}
        for key, label in (("aprovacao", "Aprovação"), ("validacao", "Validação"), ("recusa", "Recusa")):
            if ev.get(key):
                extra.append(f"{label}: " + ", ".join(f"{k} {v}" for k, v in ev[key].items() if v))
        if ev.get("captura_inicio"):
            extra.append(f"Captura desde {competence_label(ev['captura_inicio'])}")
        if ev.get("benchmark"):
            extra.append("*Fornecedores mais baratos* (só para a equipe: peça cotação em nome do cliente, sem citar outras "
                         "empresas)")
            for b in ev["benchmark"][:10]:
                sellers = "; ".join(f"{m.get('fornecedor') or 'fornecedor'}"
                                    + (f" ({fmt_cnpj(m['cnpj'])})" if m.get("cnpj") else "")
                                    + f" {brl(m['preco'])} em {fmt_date(date.fromisoformat(m['data']))}"
                                    for m in b.get("mais_baratos") or [])
                extra.append(f"• {b['descricao'][:40]} ({b['unidade']}): cliente {brl(b['referencia'])} · mediana "
                             f"{brl(b['mediana'])} ({b['empresas']} empresas, {b['regiao']}) — {sellers or 'sem fornecedor'}")
        realized = list(s.scalars(select(Realization).where(Realization.opportunity_id == opp.id).order_by(Realization.period)))
        if realized:
            extra.append("Realizado: " + "; ".join(f"{competence_label(r.period)} {brl(r.amount)} ({r.method})"
                                                   for r in realized[-6:]))
        return f"[{client_label(client)}]\n" + opp_detail(opp, client) + ("\n\n" + "\n".join(extra) if extra else "")
    statuses: tuple[str, ...] = tuple(st for st in OpportunityStatus.OPEN)
    client = None
    for a in args:
        f = normalize(a)
        if f in OPP_FILTERS:
            statuses = OPP_FILTERS[f]
        else:
            client = _client(ctx, a)
    q = select(Opportunity).where(Opportunity.status.in_(statuses)).order_by(Opportunity.id.desc()).limit(30)
    if client is not None:
        q = q.where(Opportunity.client_id == client.id)
    rows = list(s.scalars(q))
    if not rows:
        return "Nenhuma economia nesse filtro."
    names = {c.id: c.display_name for c in s.scalars(select(Client).where(Client.id.in_({o.client_id for o in rows})))}
    return "\n".join(f"{o.code} [{opp_status_label(o)}] {names.get(o.client_id, '')[:22]} — {o.title[:60]}: "
                     f"{opp_value_text(o)}" for o in rows) + "\n\n/ops OP-n mostra a memória de cálculo."


def cmd_reanalyze(ctx: Ctx, rest: str) -> str:
    c = _client(ctx, rest)
    if c.status not in (ClientStatus.ACTIVE, ClientStatus.LOCKED):
        raise AdminError("Só clientes ativos têm análise.")
    found = client_flow.analyze_and_report(ctx.sv, ctx.s, c)
    if not found:
        return f"Análise refeita para {c.display_name}: nada novo (ou sem mudança relevante)."
    m, one = totals(found)
    return f"Análise refeita: {len(found)} economia(s) nova(s)/atualizada(s), {brl(m)}/mês + {brl(one)}. Cliente avisado."


def _announce_validated(ctx: Ctx, client: Client, opps: list[Opportunity], note: str = "") -> str:
    sv = ctx.sv
    deadline = add_business_days(sv.today(), TACIT_DAYS, client.uf or "SP")
    tacit = []
    for o in opps:
        eligible = o.best_monthly <= sv.settings.approval_limit_brl
        o.evidence = {**(o.evidence or {}), "validacao": {
            "por": ctx.actor, "em": sv.now().isoformat(), "nota": note or None,
            "prazo_aprovacao": deadline.isoformat() if eligible else None}}
        o.notified_at = sv.now()
        if eligible:
            tacit.append(o)
    m, one = totals(opps)
    lines = ["✅ *Economia validada pela equipe*" if len(opps) == 1 else "✅ *Economias validadas pela equipe*", ""]
    lines += [opp_block(o) for o in opps]
    if note:
        lines.append(f"\n_{note}_")
    if m >= 1:
        lines.append(f"\nCom o {plan_text(client)}, ficam com você *{brl(net_of(client, m))}/mês*"
                     + (f" + {brl(one)} de recuperação" if one >= 1 else "") + ".")
    codes = " ".join(o.code for o in opps)
    lines.append(f"\nResponda *APROVO {opps[0].code}* para implementar" + (" (ou *APROVO TODAS*)" if len(opps) > 1 else "")
                 + f", ou *RECUSO {opps[0].code}*. A conta completa: *DETALHES {opps[0].code}*.")
    if tacit:
        lines.append(f"Sem recusa até {fmt_date(deadline)}, " + ("a economia é considerada aprovada" if len(tacit) == 1
                     else "as economias até " + brl(sv.settings.approval_limit_brl) + "/mês são consideradas aprovadas")
                     + " (cláusula 6.2 do contrato).")
    tell_client(ctx.s, client, "\n".join(lines))
    for o in opps:
        audit(ctx.s, ctx.actor, "oportunidade_validada", client.id, "opportunity", o.code, mensal=o.best_monthly,
              pontual=o.best_one_off)
    return (f"{codes} validada(s): {brl(m)}/mês + {brl(one)}. Cliente avisado"
            + (f"; aprovação tácita em {fmt_date(deadline)} se não recusar." if tacit else
               "; acima da alçada, precisa de APROVO expresso."))


def _validate(opp: Opportunity, actor: str, now: datetime, monthly: float, one_off: float, note: str) -> None:
    if not (opp.evidence or {}).get("estimativa_inicial"):
        opp.evidence = {**(opp.evidence or {}), "estimativa_inicial": {
            "mensal": opp.monthly_saving, "pontual": opp.one_off_saving, "calculo": list(opp.calculation or [])}}
    opp.validated_monthly, opp.validated_one_off = round(monthly, 2), round(one_off, 2)
    opp.validated_by, opp.validated_at = actor, now
    if note:
        opp.validation_note = note
    opp.status = OpportunityStatus.VALIDATED


def cmd_validate(ctx: Ctx, rest: str) -> str:
    opp, args = _opp(ctx, rest)
    if opp.status not in (OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION, OpportunityStatus.VALIDATED):
        raise AdminError(f"{opp.code} já está {opp_status_label(opp)}.")
    nums, note = _numbers_then_text(args, 2)
    monthly = nums[0] if nums else opp.best_monthly
    one_off = nums[1] if len(nums) > 1 else opp.best_one_off
    if monthly < 0 or one_off < 0:
        raise AdminError("Valores não podem ser negativos.")
    if monthly < 1 and one_off < 1:
        raise AdminError("Economia zerada: use /descartar se a negociação não deu resultado.")
    _validate(opp, ctx.actor, ctx.sv.now(), monthly, one_off, note)
    if note:
        opp.calculation = list(opp.calculation or []) + [f"Validação da equipe: {note}"]
    client = ctx.s.get(Client, opp.client_id)
    return _announce_validated(ctx, client, [opp], note)


def _acquirer_of(profile: dict, opp: Opportunity) -> tuple[str, dict] | None:
    acquirers = profile["payments"]["acquirers"]
    name = (opp.baseline or {}).get("adquirente")
    if name in acquirers:
        return name, acquirers[name]
    slug = opp.dedupe_key.rsplit(":", 1)[-1]
    for name, acq in acquirers.items():
        if name.lower().replace(" ", "_")[:30] == slug:
            return name, acq
    return None


def cmd_proposal(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    opp, args = _opp(ctx, rest)
    if opp.front != "pagamentos" or opp.kind not in ("mdr", "aluguel_pos", "antecipacao", "boleto"):
        raise AdminError("/proposta é para taxas de maquininha e gateway (MDR, aluguel, antecipação, boleto). Para as "
                         "demais: /validar.")
    rates, extra, note = _parse_rates(args)
    if not rates and not extra:
        raise AdminError("Informe as taxas da proposta, ex.: /proposta OP-12 debito=0,99 vista=2,49 2a6=2,99 aluguel=0")
    client = s.get(Client, opp.client_id)
    found = _acquirer_of(build_profile(s, client, sv.today()), opp)
    if found is None:
        raise AdminError("Não achei o extrato dessa maquininha no perfil do cliente.")
    name, acq = found
    months = months_of(acq)
    mods = acq.get("modalidades") or {}
    slug = opp.dedupe_key.rsplit(":", 1)[-1]
    siblings = {o.kind: o for o in s.scalars(select(Opportunity).where(
        Opportunity.client_id == client.id, Opportunity.front == "pagamentos",
        Opportunity.status.in_((OpportunityStatus.ESTIMATED, OpportunityStatus.IN_VALIDATION, OpportunityStatus.VALIDATED))))
        if o.dedupe_key.endswith(":" + slug)}
    header = "Proposta negociada pela equipe" + (f" — {note}" if note else "")
    done: list[Opportunity] = []
    if rates:
        target = siblings.get("mdr")
        if target is None:
            raise AdminError(f"Não há economia de taxa (MDR) aberta para {name}. Use /validar na economia certa.")
        base = (target.baseline or {}).get("taxas") or effective_rates(mods)
        missing = [BUCKETS[b] for b in base if b in BUCKETS and b not in rates and (mods.get(b) or {}).get("bruto")]
        saving, lines = compare_rates(mods, months, base, rates)
        if saving < 1:
            raise AdminError("A proposta não reduz o custo frente às taxas atuais. Confira os valores.")
        _validate(target, ctx.actor, sv.now(), saving, 0.0, note)
        target.calculation = [header] + lines + ([f"Sem proposta para: {', '.join(missing)} (mantidas as atuais)"]
                                                 if missing else [])
        target.evidence = {**(target.evidence or {}), "proposta": {"taxas": rates, "nota": note or None}}
        done.append(target)
    if "aluguel" in extra:
        target = siblings.get("aluguel_pos")
        rent = monthly_rent(acq)
        if target is not None and rent - extra["aluguel"] >= 1:
            _validate(target, ctx.actor, sv.now(), rent - extra["aluguel"], 0.0, note)
            target.calculation = [header, f"Aluguel atual {brl(rent)}/mês → proposta {brl(extra['aluguel'])}/mês"]
            done.append(target)
    if "antecipacao" in extra:
        target = siblings.get("antecipacao")
        cost = (acq.get("antecipacao") or 0.0) / months
        rate = acq.get("antecipacao_taxa_am")
        if target is not None and rate and rate > extra["antecipacao"] and cost >= 1:
            saving = cost * (rate - extra["antecipacao"]) / rate
            _validate(target, ctx.actor, sv.now(), saving, 0.0, note)
            target.calculation = [header, f"Antecipação {brl(cost)}/mês a {pct(rate)} a.m. → {pct(extra['antecipacao'])} a.m."
                                  f" = economia de {brl(saving)}/mês"]
            done.append(target)
    if "boleto" in extra:
        target = siblings.get("boleto")
        slot = mods.get("boleto") or {}
        paid = slot.get("qtd") or 0
        unit = (slot.get("taxa") or 0.0) / paid if paid else 0.0
        if target is not None and unit > extra["boleto"]:
            count = paid / months
            saving = count * (unit - extra["boleto"])
            _validate(target, ctx.actor, sv.now(), saving, 0.0, note)
            per_month = f"{count:.1f}".replace(".", ",")
            target.calculation = [header, f"Boleto: {brl(unit)} → {brl(extra['boleto'])} por boleto × {per_month} "
                                  f"boletos/mês = economia de {brl(saving)}/mês"]
            target.evidence = {**(target.evidence or {}), "proposta": {"boleto": extra["boleto"], "nota": note or None}}
            done.append(target)
    if not done:
        raise AdminError("Nada a validar com esses valores (sem economia aberta correspondente ou sem redução).")
    return _announce_validated(ctx, client, done, note)


def cmd_rates(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    c, tail = _client_and_rest(ctx, rest)
    words = tail.split()
    rates, extra, name = _parse_rates(words)
    if not name or not (rates or "antecipacao" in extra):
        raise AdminError("Use /taxas <cliente> <adquirente> debito=1,2 vista=2,9 2a6=3,4 … [antecipacao=1,99 (% ao mês)]")
    known = list(build_profile(s, c, sv.today())["payments"]["acquirers"])
    match = next((k for k in known if normalize(k) == normalize(name)), None)
    if match is None and known:
        raise AdminError(f"Adquirentes nos extratos de {c.display_name}: {', '.join(known)}. Use o mesmo nome.")
    key = match or name
    prof = dict(c.profile or {})
    contracted = dict(prof.get("taxas_contratadas") or {})
    if rates:
        contracted[key] = {**(contracted.get(key) or {}), **rates}
    prof["taxas_contratadas"] = contracted
    if "antecipacao" in extra:
        prof["antecipacao_contratada"] = {**(prof.get("antecipacao_contratada") or {}), key: extra["antecipacao"]}
    c.profile = prof
    audit(s, ctx.actor, "taxas_contratadas", c.id, adquirente=key, taxas=rates,
          antecipacao_am=extra.get("antecipacao"))
    found = client_flow.analyze_and_report(sv, s, c)
    return f"Taxas contratadas de {key} registradas para {c.display_name}." + (
        f" A análise encontrou {len(found)} economia(s) nova(s)/atualizada(s)." if found else " Sem mudança na análise.")


def _offer_catalog_text(ctx: Ctx) -> str:
    s, today = ctx.s, ctx.sv.today()
    rows = list(s.scalars(select(Offer).order_by(Offer.provider, Offer.id)))
    if not rows:
        return "Nenhuma oferta cadastrada."
    max_age = offer_catalog.max_age_days(s)
    lines = ["*Ofertas de maquininha e de gateway online* (comparadas com o extrato de cada cliente, no mesmo canal)"]
    for r in rows:
        state = "desligada" if not r.active else ("⚠️ conferir a tabela" if offer_catalog.is_stale(r, today, max_age) else "ativa")
        online = " · venda online" if (r.spec or {}).get("canal") == "online" else ""
        lines.append(f"• {r.id} — {r.provider} ({r.plan}){online} · recebe {settlement_label(r.settlement_days)} · conferida em "
                     f"{fmt_date(r.verified_at)} · {state}" + (" · da equipe" if r.source == "equipe" else ""))
    lines.append(f"\nCada tabela vale {max_age} dias depois de conferida. /oferta <id> ok confirma · /oferta <id> off desliga · "
                 "/ofertas <cliente> compara.")
    return "\n".join(lines)


def _client_offers_text(ctx: Ctx, client: Client) -> str:
    s = ctx.s
    profile = build_profile(s, client, ctx.sv.today())
    acquirers = profile["payments"]["acquirers"]
    if not acquirers:
        return f"{client.display_name} ainda não mandou extrato de maquininha."
    share = Refs(s)("pagamentos.outras_bandeiras") / 100
    lines = [f"*Maquininhas e gateways — {client.display_name}*"]
    for name, acq in acquirers.items():
        if acq.get("misto"):
            lines.append(f"\n*{name}*: o resumo mistura maquininha e venda online, sem separar. Peça o extrato em planilha "
                         "(Excel ou CSV) para comparar com as ofertas")
            continue
        online = acq.get("canal") == "online"
        days, how = settlement_days(acq, profile["payments"].get("prazo_recebimento"))
        pool = [o for o in profile["offers"] if o.channel == ("online" if online else "presencial")]
        comps = sorted((c for c in (compare(acq, o, share) for o in pool) if c), key=lambda c: -c.saving)
        if not comps:
            lines.append(f"\n*{name}*: " + ("venda online sem oferta de gateway comparável (sem venda em cartão, com "
                                              "débito ou ofertas vencidas): a economia vem da negociação (/proposta)"
                                              if online else "nenhuma oferta comparável (sem venda em cartão ou ofertas "
                                              "vencidas)"))
            continue
        lines.append(f"\n*{name}*: {brl(comps[0].card_volume)}/mês em cartão · custo hoje {brl(comps[0].current_cost)}/mês · "
                     f"recebe {settlement_label(days)} ({how})")
        for i, c in enumerate(comps[:6], start=1):
            slower = " · ⚠️ paga mais devagar que hoje" if c.offer.settlement_days > days else ""
            value = f"economia {brl(c.saving)}/mês" if c.saving >= 0 else f"custaria {brl(-c.saving)}/mês a mais"
            lines.append(f"{i}. {c.offer.label}: {brl(c.offer_cost)}/mês → {value}{slower}")
    lines.append("\nAo cliente só vão ofertas que pagam tão rápido quanto hoje. Ajuste: /ofertas <cliente> prazo 0|1|30|auto")
    return "\n".join(lines)


def cmd_offers(ctx: Ctx, rest: str) -> str:
    args = rest.split()
    if not args:
        return _offer_catalog_text(ctx)
    client = _client(ctx, args[0])
    if len(args) == 1:
        return _client_offers_text(ctx, client)
    if normalize(args[1]) != "prazo":
        raise AdminError("Use /ofertas <cliente> ou /ofertas <cliente> prazo 0|1|30|auto.")
    value = normalize(args[2]) if len(args) > 2 else ""
    prof = dict(client.profile or {})
    if value in ("auto", "automatico"):
        prof.pop("prazo_recebimento", None)
        label = "deduzido do extrato"
    elif value in ("0", "1", "30"):
        prof["prazo_recebimento"] = int(value)
        label = settlement_label(int(value))
    else:
        raise AdminError("Use /ofertas <cliente> prazo 0|1|30|auto (dias em que o cliente recebe as vendas hoje).")
    client.profile = prof
    audit(ctx.s, ctx.actor, "prazo_recebimento", client.id, prazo=prof.get("prazo_recebimento"))
    found = client_flow.analyze_and_report(ctx.sv, ctx.s, client) if client.status in (ClientStatus.ACTIVE,
                                                                                        ClientStatus.LOCKED) else []
    return (f"Prazo de recebimento de {client.display_name}: {label}."
            + (f" A análise mudou ({len(found)} economia(s)); cliente avisado." if found else " Sem mudança na análise."))


def cmd_offer(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    args = rest.split()
    usage = ("Use /oferta <id> [ok|on|off] ou /oferta nova <id> <prazo 0|1|30> [online] debito=… vista=… 2a6=… 7a12=… "
             "[pix=…] [aluguel=…] <provedor>, <plano> (online: débito opcional)")
    if not args:
        raise AdminError(usage)
    if normalize(args[0]) == "nova":
        if len(args) < 4 or not args[2].isdigit():
            raise AdminError(usage)
        offer_id = args[1].lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,38}", offer_id):
            raise AdminError("Identificador com letras minúsculas, números e hífen, ex.: stone-parceria.")
        channel = "online" if normalize(args[3]) == "online" else "presencial"
        rates, extra, name = _parse_rates(args[4:] if channel == "online" else args[3:])
        missing = [LABELS[b] for b in REQUIRED[channel] if b not in rates]
        if missing:
            raise AdminError("Faltam as taxas de: " + ", ".join(missing) + ".")
        if not name:
            raise AdminError("Termine com o nome: <provedor>, <plano>.")
        try:
            row = offer_catalog.team_offer(s, offer_id, name, int(args[2]), rates, extra.get("aluguel", 0.0), sv.today(),
                                           ctx.actor, channel)
        except ValueError as exc:
            raise AdminError(str(exc)) from None
        audit(s, ctx.actor, "oferta_registrada", None, "offer", row.id, taxas=rates, prazo=row.settlement_days)
        return (f"Oferta {row.id} registrada: {row.provider} ({row.plan}), recebe {settlement_label(row.settlement_days)}. "
                "Vale nas próximas análises; para refazer a de um cliente agora: /reanalisar <cliente>.")
    row = s.get(Offer, args[0].lower())
    if row is None:
        raise AdminError(f"Oferta {args[0]} não encontrada. Envie /ofertas para ver a lista.")
    action = normalize(args[1]) if len(args) > 1 else ""
    if action in ("ok", "conferida", "confirmo"):
        row.verified_at, row.updated_by = sv.today(), ctx.actor
        audit(s, ctx.actor, "oferta_conferida", None, "offer", row.id)
        return f"{row.id}: tabela conferida hoje; vale por {offer_catalog.max_age_days(s)} dias."
    if action in ("on", "off", "ligar", "desligar"):
        row.active, row.updated_by = action in ("on", "ligar"), ctx.actor
        audit(s, ctx.actor, "oferta_ligada" if row.active else "oferta_desligada", None, "offer", row.id)
        return f"{row.id} {'ligada' if row.active else 'desligada'}. Vale nas próximas análises."
    if action:
        raise AdminError(usage)
    spec = offer_catalog.to_spec(row)
    lines = [f"*{row.id}* — {spec.label}" + (" · venda online" if spec.channel == "online" else ""),
             f"Recebimento: {spec.settlement}",
             f"Conferida em {fmt_date(row.verified_at)} · {'ativa' if row.active else 'desligada'} · origem: {row.source}"]
    if spec.upfront or spec.monthly_fee:
        lines.append(f"Custos: maquininha {brl(spec.upfront) if spec.upfront else '-'} · mensalidade {brl(spec.monthly_fee)}")
    for i, tier in enumerate(spec.tiers):
        r = bucket_rates(tier.get("taxas"))
        lines.append(f"{spec.tier_name(i)}: " + " · ".join(f"{name} {pct(r[b])}" for b, name in (
            ("debito", "débito"), ("credito_vista", "à vista"), ("credito_2a6", "2 a 6x"), ("credito_7a12", "7 a 12x"),
            ("pix", "PIX")) if b in r))
    if spec.notes:
        lines.append(spec.notes)
    if spec.url:
        lines.append(spec.url)
    return "\n".join(lines)


def cmd_discard(ctx: Ctx, rest: str) -> str:
    opp, args = _opp(ctx, rest)
    if opp.status in (OpportunityStatus.IMPLEMENTED, OpportunityStatus.DISCARDED):
        raise AdminError(f"{opp.code} já está {opp_status_label(opp)}.")
    reason = " ".join(args)
    opp.status = OpportunityStatus.DISCARDED
    opp.validation_note = reason or "descartada pela equipe"
    client = ctx.s.get(Client, opp.client_id)
    audit(ctx.s, ctx.actor, "oportunidade_descartada", client.id, "opportunity", opp.code, motivo=reason[:300])
    if opp.notified_at:
        tell_client(ctx.s, client, f"ℹ️ Atualização: a economia {opp.code} ({opp.title}) saiu da lista"
                                   + (f": {reason}" if reason else "") + ". As demais seguem normalmente.")
    return f"{opp.code} descartada" + (" e cliente avisado." if opp.notified_at else ".")


def cmd_approve(ctx: Ctx, rest: str) -> str:
    opp, args = _opp(ctx, rest)
    if opp.status == OpportunityStatus.IN_VALIDATION:
        raise AdminError(f"{opp.code} ainda está em validação: use /validar antes.")
    if opp.status not in (OpportunityStatus.ESTIMATED, OpportunityStatus.VALIDATED):
        raise AdminError(f"{opp.code} já está {opp_status_label(opp)}.")
    opp.status, opp.approved_at = OpportunityStatus.APPROVED, ctx.sv.now()
    opp.evidence = {**(opp.evidence or {}), "aprovacao": {"forma": "registrada pela equipe", "por": ctx.actor,
                                                          "em": ctx.sv.now().isoformat(), "nota": " ".join(args) or None}}
    client = ctx.s.get(Client, opp.client_id)
    audit(ctx.s, ctx.actor, "oportunidade_aprovada", client.id, "opportunity", opp.code, forma="registrada pela equipe")
    dropped = drop_alternatives(ctx.s, client, opp, ctx.actor)
    tell_client(ctx.s, client, f"✅ Registramos a sua aprovação de *{opp.code}* — {opp.title} ({opp_value_text(opp)}). "
                               "A equipe já começa a implementação.")
    return (f"{opp.code} aprovada (registro da equipe). Cliente avisado. Depois: /implementado {opp.code}"
            + (f"\nDescartadas por serem o caminho alternativo: {', '.join(o.code for o in dropped)}" if dropped else ""))


def cmd_implemented(ctx: Ctx, rest: str) -> str:
    opp, args = _opp(ctx, rest)
    if opp.status == OpportunityStatus.IN_VALIDATION:
        raise AdminError(f"{opp.code} ainda está em validação: use /validar com o valor negociado antes.")
    if opp.status in (OpportunityStatus.IMPLEMENTED, OpportunityStatus.DISCARDED):
        raise AdminError(f"{opp.code} já está {opp_status_label(opp)}.")
    start = _comp(args[0]) if args else None
    start = start or _capture_default(ctx)
    client = ctx.s.get(Client, opp.client_id)
    if client.status == ClientStatus.TERMINATED:  # cláusulas 6.3 e 11.3-b: apresentada antes, implementada em 12 meses
        until = retention.claim_until(client)
        if not opp.notified_at or start > competence_of(until):
            raise AdminError(f"{client.display_name} está encerrado desde {fmt_date(retention.ended_on(client))}: só gera "
                             f"comissão a economia apresentada antes do encerramento e implementada até {fmt_date(until)} "
                             "(cláusulas 6.3 e 11.3).")
    if opp.status != OpportunityStatus.APPROVED:  # implementar sem aprovação expressa = aprovação pela execução
        opp.approved_at = ctx.sv.now()
        opp.evidence = {**(opp.evidence or {}), "aprovacao": {"forma": "implementação", "por": ctx.actor,
                                                              "em": ctx.sv.now().isoformat()}}
    opp.status, opp.implemented_at = OpportunityStatus.IMPLEMENTED, ctx.sv.now()
    opp.evidence = {**(opp.evidence or {}), "captura_inicio": start}
    audit(ctx.s, ctx.actor, "oportunidade_implementada", client.id, "opportunity", opp.code, captura_inicio=start)
    drop_alternatives(ctx.s, client, opp, ctx.actor)
    msg = [f"🎉 *Economia implementada:* {opp.code} — {opp.title}"]
    if opp.best_monthly >= 1:
        msg.append(f"{brl(opp.best_monthly)}/mês a partir de {competence_label(start)}. Fica com você "
                   f"{brl(net_of(client, opp.best_monthly))}/mês depois da comissão.")
    if opp.best_one_off >= 1:
        msg.append(f"Recuperação prevista: {brl(opp.best_one_off)} — a comissão só incide quando o valor for recebido "
                   "ou compensado.")
    tell_client(ctx.s, client, "\n".join(msg))
    return f"{opp.code} implementada; captura de {ctx.sv.settings.capture_months} meses a partir de {competence_label(start)}."


def cmd_realized(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    opp, args = _opp(ctx, rest)
    if opp.status == OpportunityStatus.DISCARDED:
        raise AdminError(f"{opp.code} está descartada.")
    nums, tail = _numbers_then_text(args, 1)
    if not nums or nums[0] <= 0:
        raise AdminError("Use /realizado OP-n <valor> [AAAA-MM] [nota].")
    words = tail.split()
    comp = _comp(words[0]) if words and COMP_RE.match(words[0]) else None
    note = " ".join(words[1:] if comp else words)
    comp = comp or competence_of(sv.today())
    existing = s.scalar(select(Realization).where(Realization.opportunity_id == opp.id, Realization.period == comp))
    if existing is not None and existing.invoice_id:
        inv = s.get(Invoice, existing.invoice_id)
        raise AdminError(f"{competence_label(comp)} já foi faturada em {inv.code if inv else 'outra fatura'}. Cancele a "
                         "fatura (/cancelar) para corrigir ou registre em outra competência.")
    if existing is not None:
        existing.amount, existing.method, existing.note, existing.created_by = round(nums[0], 2), "medida", note or None, ctx.actor
    else:
        s.add(Realization(opportunity_id=opp.id, client_id=opp.client_id, period=comp, amount=round(nums[0], 2),
                          method="medida", note=note or None, created_by=ctx.actor))
    if opp.status != OpportunityStatus.IMPLEMENTED:
        opp.status, opp.implemented_at = OpportunityStatus.IMPLEMENTED, opp.implemented_at or sv.now()
        opp.evidence = {**(opp.evidence or {}), "captura_inicio": (opp.evidence or {}).get("captura_inicio") or comp}
        drop_alternatives(s, s.get(Client, opp.client_id), opp, ctx.actor)
    audit(s, ctx.actor, "economia_realizada", opp.client_id, "opportunity", opp.code, valor=nums[0], competencia=comp)
    return (f"{opp.code}: {brl(nums[0])} realizados em {competence_label(comp)}"
            + (" (substitui a presunção do mês)" if existing is not None else "") + ". Entra na próxima fatura.")


# --------------------------------------------------------------------------- faturas

def cmd_invoice(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    if FAT_RE.search(rest or ""):
        inv = _invoice(ctx, rest)
        client = s.get(Client, inv.client_id)
    else:
        client, tail = _client_and_rest(ctx, rest)
        comp = _comp(tail.split()[0]) if tail.split() else None
        comp = comp or previous_competence(sv.today())
        inv = s.scalar(select(Invoice).where(Invoice.client_id == client.id, Invoice.period == comp))
        if inv is None or inv.status == "cancelada":
            inv = billing.generate_invoice(sv, s, client, comp, actor=ctx.actor)
            if inv is None:
                return f"Nada a faturar para {client.display_name} até {competence_label(comp)} (sem economia realizada pendente)."
    path = (inv.details or {}).get("pdf_path")
    if path:
        queue_document(s, ctx.wa, path, f"Fatura-{inv.code}.pdf", caption=f"Fatura {inv.code}")
    return (f"{inv.code} · {client.display_name} · {competence_label(inv.period)} · economia {brl(inv.savings_period)} · "
            f"comissão {brl(inv.amount)} · {inv.status} · vence {fmt_date(inv.due_date)}")


def cmd_paid(ctx: Ctx, rest: str) -> str:
    inv = _invoice(ctx, rest)
    if inv.status in ("paga", "cancelada"):
        return f"{inv.code} já está {inv.status}."
    billing.mark_paid(ctx.sv, ctx.s, inv, ctx.actor)
    return f"✅ {inv.code} marcada como paga ({brl(inv.amount)}). Cliente avisado."


def cmd_cancel(ctx: Ctx, rest: str) -> str:
    inv = _invoice(ctx, rest)
    reason = FAT_RE.sub("", rest, count=1).strip()
    if inv.status in ("paga", "cancelada"):
        raise AdminError(f"{inv.code} está {inv.status}.")
    if len(reason) < 5:
        raise AdminError("Diga o motivo: /cancelar FAT-AAAA-n <motivo>.")
    n = billing.cancel_invoice(ctx.sv, ctx.s, inv, reason, ctx.actor)
    return (f"{inv.code} cancelada; {n} item(ns) voltaram para cobrança. Ajuste com /realizado e reemita com "
            f"/fatura <cliente> {inv.period}.")


# --------------------------------------------------------------------------- sistema

def cmd_ref(ctx: Ctx, rest: str) -> str:
    s = ctx.s
    parts = rest.split(None, 2)
    if len(parts) >= 2:
        value = parse_number(parts[1])
        if value is None:
            raise AdminError("Valor inválido.")
        try:
            ref = set_reference(s, parts[0], value, ctx.actor, parts[2] if len(parts) > 2 else None)
        except (KeyError, ValueError):
            raise AdminError(f"Referência desconhecida: {parts[0]}. Envie /ref para ver a lista.") from None
        audit(s, ctx.actor, "referencia_alterada", None, "reference", f"{ref.category}.{ref.key}", valor=value)
        return (f"{ref.category}.{ref.key} = {value:g} {ref.unit}. Vale para as próximas análises; para refazer a de um "
                "cliente: /reanalisar <cliente>.")
    rows = list(s.scalars(select(Reference).order_by(Reference.category, Reference.key)))
    if parts:
        rows = [r for r in rows if r.category.startswith(parts[0].split(".")[0])]
    lines, current = [], None
    for r in rows:
        if r.category != current:
            current = r.category
            lines.append(f"\n*{current}*")
        lines.append(f"{r.category}.{r.key} = {r.value:g} {r.unit} — {r.description}")
    return ("*Valores de referência* (/ref categoria.chave valor [fonte])" + "\n".join(lines)).strip()


def cmd_costs(ctx: Ctx, rest: str) -> str:
    s, sv = ctx.s, ctx.sv
    local = sv.local_now()
    month_start = (local.replace(day=1, hour=0, minute=0, second=0, microsecond=0) - local.utcoffset()).replace(tzinfo=None)
    day_start = (local.replace(hour=0, minute=0, second=0, microsecond=0) - local.utcoffset()).replace(tzinfo=None)

    def spent(since):
        return float(s.scalar(select(func.coalesce(func.sum(LLMUsage.cost_usd), 0.0)).where(LLMUsage.created_at >= since)) or 0)

    calls = s.scalar(select(func.count()).select_from(LLMUsage).where(LLMUsage.created_at >= month_start)) or 0
    docs = s.scalar(select(func.count()).select_from(Document).where(Document.created_at >= month_start)) or 0
    ia_docs = sum(1 for d in s.scalars(select(Document).where(Document.created_at >= month_start))
                  if (d.extracted or {}).get("_lido_por_ia"))
    sent = s.scalar(select(func.count()).select_from(OutboxMessage).where(OutboxMessage.sent_at >= month_start)) or 0
    active = s.scalar(select(func.count()).select_from(Client).where(
        Client.status.in_((ClientStatus.ACTIVE, ClientStatus.LOCKED)))) or 0
    llm = "ligada" if sv.settings.llm_enabled and sv.llm is not None else "desligada (custo zero)"
    lines = [f"💸 *Custos do mês* ({local:%m/%Y})",
             f"IA paga: {llm}",
             f"Gasto com IA: US$ {spent(month_start):.2f} no mês · US$ {spent(day_start):.2f} hoje · {calls} chamada(s)",
             f"Limites: US$ {sv.settings.llm_budget_day_usd:.2f}/dia · US$ {sv.settings.llm_budget_client_month_usd:.2f}"
             "/cliente/mês",
             f"Documentos lidos: {docs} ({docs - ia_docs} só com leitura local)",
             f"Mensagens enviadas: {sent} · clientes ativos: {active}",
             "WhatsApp: sem custo por mensagem (gateway próprio, sem API oficial)"]
    return "\n".join(lines)


def cmd_digest(ctx: Ctx, rest: str) -> str | None:
    from .jobs import send_digest

    n = send_digest(ctx.sv, ctx.s, to=(ctx.wa,))
    return None if n else "Nenhum aviso pendente. ✅"


COMMANDS = {
    "ajuda": cmd_help, "help": cmd_help, "menu": cmd_help, "comandos": cmd_help,
    "status": cmd_status, "clientes": cmd_clients, "cliente": cmd_client, "docs": cmd_docs, "doc": cmd_doc,
    "anexar": cmd_attach, "contrato": cmd_contract, "ativar": cmd_activate, "recusar": cmd_reject, "vincular": cmd_link,
    "msg": cmd_msg, "pausar": cmd_pause, "retomar": cmd_resume, "bloquear": cmd_lock, "suspender": cmd_lock,
    "desbloquear": cmd_unlock, "liberar": cmd_unlock, "dispensar": cmd_waive, "exigir": cmd_require,
    "encerrar": cmd_terminate, "guardar": cmd_guard, "lgpd": cmd_lgpd, "ops": cmd_ops, "economias": cmd_ops,
    "reanalisar": cmd_reanalyze,
    "validar": cmd_validate, "proposta": cmd_proposal, "taxas": cmd_rates, "descartar": cmd_discard,
    "ofertas": cmd_offers, "oferta": cmd_offer,
    "aprovar": cmd_approve, "implementado": cmd_implemented, "implementada": cmd_implemented,
    "realizado": cmd_realized, "realizada": cmd_realized, "fatura": cmd_invoice, "pago": cmd_paid, "paga": cmd_paid,
    "cancelar": cmd_cancel, "ref": cmd_ref, "custos": cmd_costs, "resumo": cmd_digest,
}

__all__ = ["handle", "HELP", "COMMANDS"]
