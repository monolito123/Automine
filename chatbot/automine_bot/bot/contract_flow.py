"""Emissão do contrato, recebimento do PDF assinado no gov.br, validação e liberação do acesso."""
from __future__ import annotations

import logging
import secrets

from sqlalchemy import select

from ..calendar_br import business_days_between
from ..contracts import clauses
from ..contracts.render import build_terms, render_contract_pdf
from ..contracts.signing import presign_contract
from ..contracts.validation import decide, validate_signed_contract
from ..models import Client, ClientStatus, Contact, Contract, Document, audit, next_code
from ..timeutil import to_local
from ..transport import queue_document
from ..util import fmt_cnpj, mask_cpf, normalize
from . import compliance, texts
from .common import notify_admin, say
from .context import Inbound, Services

log = logging.getLogger(__name__)


def current_contract(s, client: Client) -> Contract | None:
    return s.scalar(select(Contract).where(Contract.client_id == client.id,
                                           Contract.status.in_(("enviado", "assinado", "validado")))
                    .order_by(Contract.id.desc()))


def issue_contract(sv: Services, s, client: Client, contact: Contact) -> Contract:
    settings = sv.settings
    today = sv.today()
    for old in s.scalars(select(Contract).where(Contract.client_id == client.id, Contract.status.in_(("rascunho", "enviado")))):
        old.status = "cancelado"
    code = next_code(s, f"contrato-{today.year}", f"AM-{today.year}-")
    will_sign = bool(settings.signing_p12_path)
    terms = build_terms(settings, client, contact, code, today, automine_signed=will_sign)
    pdf = render_contract_pdf(terms)
    pdf, signed = presign_contract(pdf, settings.signing_p12_path or None, settings.signing_p12_password or None,
                                   code=code, location=settings.company.cidade_foro)
    if will_sign and not signed:  # certificado falhou: refaz sem a menção à assinatura da Automine
        terms = build_terms(settings, client, contact, code, today, automine_signed=False)
        pdf = render_contract_pdf(terms)
    path, digest = sv.storage.put(pdf, "contracts", ".pdf")
    contract = Contract(code=code, client_id=client.id, template_version=clauses.VERSION, terms=terms, status="enviado",
                        access_token=secrets.token_urlsafe(32)[:64], pdf_path=path, pdf_sha256=digest,
                        automine_signed=signed, sent_at=sv.now())
    s.add(contract)
    client.status = ClientStatus.AWAITING_SIGNATURE
    contact.state = "aguardando_assinatura"
    s.flush()
    audit(s, contact.wa_id, "contrato_emitido", client.id, "contract", contract.id, code=code, sha256=digest)
    queue_document(s, contact.wa_id, path, f"Contrato-Automine-{code}.pdf",
                   caption=f"📄 Contrato {code} — {client.razao_social}" + (" (já assinado pela Automine)" if signed else ""))
    say(s, contact.wa_id, texts.SIGNING_STEPS)
    notify_admin(sv, s, "contrato_emitido", f"Contrato {code} enviado para assinatura ({fmt_cnpj(client.cnpj)}, "
                 f"representante {contact.name}).", client=client, contract_id=contract.id)
    return contract


def handle_awaiting(sv: Services, s, ev: Inbound, contact: Contact, client: Client) -> None:
    contract = current_contract(s, client)
    if contract is None:  # contrato cancelado: volta para a confirmação
        from .onboarding import confirmation_text

        contact.state = "confirmar_dados"
        say(s, contact.wa_id, confirmation_text(contact, client))
        return
    if ev.has_file:
        if not ev.media:
            say(s, contact.wa_id, texts.DOWNLOAD_FAILED)
        elif ev.is_pdf:
            receive_signed(sv, s, ev, contact, client, contract)
        else:
            say(s, contact.wa_id, "Preciso do *arquivo PDF* assinado (foto ou print não valem como assinatura). "
                                  "No assinador.iti.br, toque em *Baixar* e envie o arquivo aqui.")
        return
    n = normalize(ev.body)
    if contract.status == "assinado":
        say(s, contact.wa_id, "Recebi o contrato assinado e ele está em conferência pela equipe. Aviso por aqui assim que "
                              "o acesso for liberado. 🙂")
        return
    if n in ("1", "reenviar", "reenviar contrato", "contrato", "enviar de novo"):
        queue_document(s, contact.wa_id, contract.pdf_path, f"Contrato-Automine-{contract.code}.pdf",
                       caption=f"📄 Contrato {contract.code}")
        say(s, contact.wa_id, "Reenviei o contrato acima. Quando assinar, me mande o PDF assinado. ✍️")
    elif n in ("2", "como assinar", "passo a passo", "ajuda"):
        say(s, contact.wa_id, texts.SIGNING_STEPS)
        say(s, contact.wa_id, texts.GOVBR_LEVEL)
    elif n in ("3", "corrigir", "corrigir dados", "alterar"):
        contract.status = "cancelado"
        client.status = ClientStatus.ONBOARDING
        contact.state = "corrigir_dados"
        say(s, contact.wa_id, "Tudo bem. O que você quer corrigir?\n*1* Empresa (CNPJ)\n*2* Nome\n*3* CPF\n*4* E-mail\n*5* Plano\n*6* Regime tributário")
    elif n in ("4", "especialista", "atendente", "humano"):
        notify_admin(sv, s, "pedido_especialista", f"{contact.name} ({contact.wa_id}) pediu ajuda com a assinatura do "
                     f"contrato {contract.code}.", client=client, urgent=True)
        say(s, contact.wa_id, texts.ASK_SPECIALIST)
    elif any(w in n for w in ("prata", "ouro", "nivel", "nível", "bronze", "nao consigo", "não consigo")):
        say(s, contact.wa_id, texts.GOVBR_LEVEL)
    else:
        say(s, contact.wa_id, texts.AWAITING_HELP)


def receive_signed(sv: Services, s, ev: Inbound, contact: Contact, client: Client, contract: Contract) -> None:
    settings = sv.settings
    data = ev.media or b""
    path, digest = sv.storage.put(data, "contracts", ".pdf")
    doc = Document(client_id=client.id, contact_id=contact.id, kind="contrato_assinado", filename=ev.filename or "contrato.pdf",
                   mime="application/pdf", size=len(data), sha256=digest, storage_path=path, status="revisar",
                   summary=f"Contrato {contract.code} assinado (enviado pelo cliente)")
    s.add(doc)
    s.flush()
    try:
        original = sv.storage.get(contract.pdf_path)
    except Exception:  # noqa: BLE001
        original = None
    check = validate_signed_contract(
        data, original, expected_cpf=contact.cpf, expected_name=contact.name, trust_dir=settings.trust_dir,
        contract_code=contract.code, content_hash=(contract.terms or {}).get("hash"), issued_at=contract.sent_at,
        automine_cnpj=settings.company.cnpj or None)
    decision = decide(check, settings.signature_policy)
    signer = check.client
    contract.validation = {
        "nivel": check.level, "decisao": decision, "motivos": check.reasons, "notas": check.notes,
        "metodo_cobertura": check.coverage_method, "cpf_confere": check.cpf_matches, "nome_confere": check.name_matches,
        "signatario": signer.signer_name if signer else None, "emissor": signer.issuer if signer else None,
        "cadeia_confiavel": bool(signer and signer.trusted), "govbr": bool(signer and signer.govbr),
        "documento_id": doc.id, "verificado_em": sv.now().isoformat(),
    }
    audit(s, contact.wa_id, "contrato_recebido", client.id, "contract", contract.id, nivel=check.level, decisao=decision,
          sha256=digest)
    report = check.summary()
    attachment = (path, f"Contrato-{contract.code}-assinado.pdf")

    if decision == "recusar":
        doc.status = "erro"
        doc.error = "; ".join(check.reasons)[:500]
        reason = check.reasons[0] if check.reasons else "Não consegui confirmar a assinatura."
        say(s, contact.wa_id, f"⚠️ Recebi o arquivo, mas não consegui aceitar a assinatura:\n_{reason}_\n\n"
                              "Assine o PDF que enviei (sem editar) em assinador.iti.br e me envie o arquivo baixado. "
                              "Se precisar, responda *1* para eu reenviar o contrato.")
        notify_admin(sv, s, "assinatura_recusada", f"Contrato {contract.code}: arquivo recusado.\n{report}", client=client)
        return

    contract.status = "assinado"
    contract.signed_pdf_path, contract.signed_sha256 = path, digest
    contract.signer_name = signer.signer_name if signer else None
    contract.signer_cpf = signer.signer_cpf if signer else None
    contract.signed_at = (signer.signed_at if signer and signer.signed_at else sv.now())
    doc.status = "processado"
    if decision == "ativar":
        activate(sv, s, client, contract, actor="sistema", report=report, attachment=attachment)
        return
    say(s, contact.wa_id, "✍️ Recebi o contrato assinado! A equipe está conferindo a assinatura e eu aviso por aqui assim "
                          "que o acesso for liberado — normalmente no mesmo dia útil.")
    notify_admin(sv, s, "assinatura_revisar", f"Contrato {contract.code} assinado — conferir.\n{report}\n\n"
                 f"Para liberar: /ativar {client.cnpj}\nPara recusar: /recusar {client.cnpj} motivo",
                 client=client, urgent=True, document=attachment, contract_id=contract.id, document_id=doc.id)


def activate(sv: Services, s, client: Client, contract: Contract | None, actor: str, report: str = "",
             attachment: tuple[str, str] | None = None) -> None:
    now = sv.now()
    if contract is not None:
        contract.status = "validado"
        contract.activated_at = now
    client.status = ClientStatus.ACTIVE
    client.activated_at = client.activated_at or now
    profile = dict(client.profile or {})
    profile.setdefault("diagnostico", {"inicio": sv.today().isoformat(), "recebidos": {}})
    client.profile = profile
    compliance.ensure_requirements(client)
    contacts = s.scalars(select(Contact).where(Contact.client_id == client.id)).all()
    for c in contacts:
        c.state = "ativo"
    audit(s, actor, "cliente_ativado", client.id, "contract", contract.id if contract else None)
    primary = next((c for c in contacts if c.is_primary), contacts[0] if contacts else None)
    if primary is not None:
        say(s, primary.wa_id, f"✅ *Contrato validado!* Seu acesso está liberado, {primary.first_name or 'tudo certo'}.\n\n"
                              "A partir de agora eu analiso os documentos da empresa e mostro cada economia com a conta feita.")
        say(s, primary.wa_id, texts.diagnosis_checklist(client.regime))
        say(s, primary.wa_id, texts.MENU)
    label = f"{client.razao_social} ({fmt_cnpj(client.cnpj)})"
    text = f"Cliente ativo: {label}" + (f" · contrato {contract.code}" if contract else "") + \
        (f" · signatário {contract.signer_name} CPF {mask_cpf(contract.signer_cpf)}" if contract and contract.signer_cpf else "")
    if report:
        text += "\n" + report
    notify_admin(sv, s, "cliente_ativo", text, client=client, urgent=True, document=attachment,
                 contract_id=contract.id if contract else None)


def reject(sv: Services, s, client: Client, contract: Contract, reason: str, actor: str) -> None:
    contract.status = "enviado"
    contract.validation = {**(contract.validation or {}), "recusado_por": actor, "motivo_recusa": reason}
    client.status = ClientStatus.AWAITING_SIGNATURE
    for c in s.scalars(select(Contact).where(Contact.client_id == client.id)):
        c.state = "aguardando_assinatura"
        say(s, c.wa_id, f"⚠️ A equipe conferiu o contrato assinado e não pôde aceitar: _{reason}_\n\n"
                        "Por favor, assine novamente o PDF enviado (responda *1* para eu reenviar) e me mande o arquivo assinado.")
    audit(s, actor, "assinatura_recusada", client.id, "contract", contract.id, motivo=reason)


def contract_reminders(sv: Services, s) -> int:
    """Lembretes D+1, D+3 e D+7 (dias úteis) para quem não devolveu o contrato assinado."""
    today = sv.today()
    sent = 0
    for contract in s.scalars(select(Contract).where(Contract.status == "enviado")):
        if not contract.sent_at:
            continue
        elapsed = business_days_between(to_local(contract.sent_at).date(), today)
        steps = sv.settings.contract_reminder_days
        if contract.reminders_sent >= len(steps) or elapsed < steps[contract.reminders_sent]:
            continue
        client = s.get(Client, contract.client_id)
        if client is None or client.status != ClientStatus.AWAITING_SIGNATURE:
            continue
        contract.reminders_sent += 1
        last = contract.reminders_sent == len(steps)
        for c in s.scalars(select(Contact).where(Contact.client_id == client.id)):
            say(s, c.wa_id, f"Oi, {c.first_name or 'tudo bem'}! Passando para lembrar do contrato {contract.code} 🙂 "
                            "Assim que você me enviar o PDF assinado no gov.br, eu já começo a procurar as economias.\n"
                            "Responda *1* para receber o contrato de novo ou *2* para ver o passo a passo.")
        if last:
            notify_admin(sv, s, "contrato_parado", f"Contrato {contract.code} sem assinatura há {elapsed} dias úteis — "
                         "vale um contato humano.", client=client)
        sent += 1
    return sent
