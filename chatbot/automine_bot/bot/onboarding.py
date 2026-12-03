"""Cadastro de um novo cliente pelo WhatsApp: CNPJ → dados do representante → plano → contrato."""
from __future__ import annotations

import logging

from sqlalchemy import select

from ..analysis.commission import PLANS
from ..models import Client, ClientStatus, Contact, audit
from ..util import clean_cnpj, fmt_cnpj, fmt_cpf, mask_cpf, normalize, only_digits, valid_cnpj, valid_cpf, valid_email
from . import contract_flow, texts
from .common import is_no, is_yes, notify_admin, plans_menu, say
from .context import Inbound, Services

log = logging.getLogger(__name__)

REGIMES = {"1": "simples", "2": "mei", "3": "presumido", "4": "real", "5": "desconhecido"}
REGIME_LABEL = {"simples": "Simples Nacional", "mei": "MEI", "presumido": "Lucro Presumido", "real": "Lucro Real",
                "desconhecido": "a confirmar"}
PLAN_CHOICES = {"1": ("plano", "bronze"), "2": ("plano", "prata"), "3": ("plano", "ouro"), "4": ("progressiva", "prata"),
                "bronze": ("plano", "bronze"), "prata": ("plano", "prata"), "ouro": ("plano", "ouro"),
                "progressiva": ("progressiva", "prata")}
MAX_LOOKUPS = 6
RESTART = {"reiniciar", "recomecar", "recomeçar", "comecar de novo", "começar de novo"}


def handle(sv: Services, s, ev: Inbound, contact: Contact) -> None:
    text = ev.body
    n = normalize(text)
    state = contact.state or "novo"
    client = s.get(Client, contact.client_id) if contact.client_id else None

    if n in RESTART and state not in ("novo",):
        _reset(contact, client)
        say(s, contact.wa_id, "Tudo bem, vamos recomeçar. Me envie o *CNPJ* da empresa.")
        contact.state = "aguardando_cnpj"
        return
    if n in ("especialista", "atendente", "humano", "falar com alguem", "falar com alguém"):
        notify_admin(sv, s, "pedido_especialista", f"{contact.name or contact.profile_name or contact.wa_id} "
                     f"({contact.wa_id}) pediu atendimento durante o cadastro.", client=client, urgent=True)
        say(s, contact.wa_id, texts.ASK_SPECIALIST)
        return
    if ev.has_file and state != "novo":
        say(s, contact.wa_id, "Recebi o arquivo, mas primeiro vamos concluir o cadastro — os documentos entram logo "
                              "depois da assinatura do contrato. 🙂")
        repeat_question(s, contact, client)
        return

    handler = STATES.get(state, _novo)
    handler(sv, s, ev, contact, client, text)


# --------------------------------------------------------------------------- estados

def _novo(sv, s, ev, contact, client, text):
    cnpj = clean_cnpj(text)
    if len(cnpj) == 14 and valid_cnpj(cnpj):  # já chegou mandando o CNPJ
        contact.privacy_ack_at = sv.now()
        say(s, contact.wa_id, texts.welcome(contact.profile_name).split("\n\nPara começar")[0])
        say(s, contact.wa_id, texts.privacy(sv.settings.signup_keep_days))
        _receive_cnpj(sv, s, contact, cnpj)
        return
    say(s, contact.wa_id, texts.welcome(contact.profile_name))
    say(s, contact.wa_id, texts.privacy(sv.settings.signup_keep_days))
    contact.state = "aguardando_cnpj"


def _aguardando_cnpj(sv, s, ev, contact, client, text):
    cnpj = clean_cnpj(text)
    if len(cnpj) != 14 or not valid_cnpj(cnpj):
        say(s, contact.wa_id, texts.ASK_CNPJ_AGAIN)
        return
    contact.privacy_ack_at = contact.privacy_ack_at or sv.now()
    _receive_cnpj(sv, s, contact, cnpj)


def _receive_cnpj(sv, s, contact: Contact, cnpj: str) -> None:
    data = dict(contact.state_data or {})
    if data.get("lookups", 0) >= MAX_LOOKUPS:
        say(s, contact.wa_id, "Já tentamos vários CNPJs por aqui. Vou pedir para a equipe continuar com você. 🙂")
        notify_admin(sv, s, "cadastro_travado", f"{contact.wa_id} tentou {MAX_LOOKUPS} CNPJs no cadastro.")
        return
    data["lookups"] = data.get("lookups", 0) + 1
    existing = s.scalar(select(Client).where(Client.cnpj == cnpj))
    if existing is not None and existing.status != ClientStatus.ONBOARDING:
        if contact.client_id == existing.id:
            return
        data["vincular_cnpj"] = cnpj
        contact.state_data = data
        contact.state = "aguardando_vinculo"
        say(s, contact.wa_id, "Esta empresa já é atendida pela Automine em outro número. Pedi à equipe para autorizar este "
                              "número também — você recebe a confirmação aqui. ✅")
        notify_admin(sv, s, "vincular", f"O número {contact.wa_id} quer acessar {existing.display_name} "
                     f"({fmt_cnpj(cnpj)}). Para autorizar: /vincular {contact.wa_id} {cnpj}", client=existing, urgent=True)
        return

    info = None
    try:
        info = sv.lookup_cnpj(cnpj)
    except Exception as exc:  # noqa: BLE001 — consulta externa nunca derruba o cadastro
        log.warning("consulta de CNPJ falhou: %s", exc)
    data["cnpj"] = cnpj
    if info is None:
        data["empresa"] = None
        contact.state_data = data
        contact.state = "aguardando_razao"
        say(s, contact.wa_id, texts.ASK_RAZAO)
        return
    data["empresa"] = {
        "razao_social": info.razao_social, "nome_fantasia": info.nome_fantasia, "cnae_codigo": info.cnae_codigo,
        "cnae_descricao": info.cnae_descricao, "municipio": info.municipio, "uf": info.uf, "endereco": info.endereco,
        "data_abertura": info.data_abertura.isoformat() if info.data_abertura else None, "situacao": info.situacao,
        "regime": info.regime, "porte": info.porte,
    }
    contact.state_data = data
    contact.state = "confirmar_empresa"
    lines = [f"Encontrei: *{info.razao_social}*"]
    if info.nome_fantasia:
        lines.append(f"Nome fantasia: {info.nome_fantasia}")
    lines.append(f"CNPJ: {fmt_cnpj(cnpj)}")
    if info.cnae_descricao:
        lines.append(f"Atividade: {info.cnae_descricao}")
    if info.municipio:
        lines.append(f"Cidade: {info.municipio}/{info.uf or ''}")
    lines.append(f"Regime: {REGIME_LABEL.get(info.regime, 'a confirmar')}")
    if info.situacao and normalize(info.situacao) not in ("ativa", "ativo"):
        lines.append(f"⚠️ Situação cadastral: *{info.situacao}*")
    lines.append("\nEstá certo? *1* Sim · *2* Não, enviar outro CNPJ")
    say(s, contact.wa_id, "\n".join(lines))


def _aguardando_razao(sv, s, ev, contact, client, text):
    name = " ".join(text.split())[:200]
    if len(name) < 3:
        say(s, contact.wa_id, texts.ASK_RAZAO)
        return
    data = dict(contact.state_data or {})
    data["empresa"] = {"razao_social": name.upper(), "regime": "desconhecido", "manual": True}
    contact.state_data = data
    _create_client(sv, s, contact)


def _confirmar_empresa(sv, s, ev, contact, client, text):
    if is_yes(text):
        _create_client(sv, s, contact)
    elif is_no(text):
        contact.state = "aguardando_cnpj"
        say(s, contact.wa_id, "Sem problema. Me envie o CNPJ correto.")
    else:
        cnpj = clean_cnpj(text)
        if len(cnpj) == 14 and valid_cnpj(cnpj):
            _receive_cnpj(sv, s, contact, cnpj)
        else:
            say(s, contact.wa_id, "Responda *1* se os dados estão certos ou *2* para enviar outro CNPJ.")


def _create_client(sv, s, contact: Contact) -> None:
    from datetime import date

    data = dict(contact.state_data or {})
    emp = data.get("empresa") or {}
    cnpj = data["cnpj"]
    client = s.scalar(select(Client).where(Client.cnpj == cnpj))
    if client is None:
        client = Client(cnpj=cnpj, status=ClientStatus.ONBOARDING, fronts=[], profile={}, company_data={})
        s.add(client)
    client.razao_social = emp.get("razao_social") or client.razao_social or cnpj
    client.nome_fantasia = emp.get("nome_fantasia")
    client.cnae_codigo, client.cnae_descricao = emp.get("cnae_codigo"), emp.get("cnae_descricao")
    client.municipio, client.uf, client.endereco = emp.get("municipio"), emp.get("uf"), emp.get("endereco")
    client.situacao_cadastral = emp.get("situacao")
    client.data_abertura = date.fromisoformat(emp["data_abertura"]) if emp.get("data_abertura") else None
    client.regime = emp.get("regime") or "desconhecido"
    client.company_data = {k: v for k, v in emp.items() if v is not None}
    s.flush()
    # outro número que tinha começado o cadastro desta empresa deixa de ser o principal
    for other in s.scalars(select(Contact).where(Contact.client_id == client.id, Contact.id != contact.id)):
        other.is_primary = False
    contact.client_id = client.id
    contact.is_primary = True
    audit(s, contact.wa_id, "cadastro_iniciado", client.id, "client", client.id, cnpj=cnpj)
    notify_admin(sv, s, "novo_lead", f"Novo cadastro iniciado por {contact.profile_name or contact.wa_id} "
                 f"({contact.wa_id}): {client.razao_social} · {fmt_cnpj(cnpj)}", client=client)
    advance(s, contact, client)


def advance(s, contact: Contact, client: Client) -> None:
    """Pergunta o próximo dado que falta; com tudo preenchido, mostra a confirmação."""
    data = contact.state_data or {}
    if client.regime == "desconhecido" and not data.get("regime_ok"):
        contact.state = "perguntar_regime"
        say(s, contact.wa_id, texts.ASK_REGIME)
    elif not contact.name:
        contact.state = "aguardando_nome"
        say(s, contact.wa_id, texts.ASK_NAME)
    elif not contact.cpf:
        contact.state = "aguardando_cpf"
        say(s, contact.wa_id, texts.ASK_CPF.format(nome=contact.first_name))
    elif not data.get("email_ok"):
        contact.state = "aguardando_email"
        say(s, contact.wa_id, texts.ASK_EMAIL)
    elif not client.plan:
        contact.state = "escolher_plano"
        say(s, contact.wa_id, plans_menu())
    else:
        contact.state = "confirmar_dados"
        say(s, contact.wa_id, confirmation_text(contact, client))


def _flag(contact: Contact, key: str) -> None:
    data = dict(contact.state_data or {})
    data[key] = True
    contact.state_data = data


def _perguntar_regime(sv, s, ev, contact, client, text):
    choice = REGIMES.get(normalize(text)[:1]) if text else None
    n = normalize(text)
    for key, regime in (("simples", "simples"), ("mei", "mei"), ("presumido", "presumido"), ("real", "real")):
        if key in n:
            choice = regime
    if not choice:
        say(s, contact.wa_id, texts.ASK_REGIME)
        return
    client.regime = choice
    _flag(contact, "regime_ok")
    advance(s, contact, client)


def _aguardando_nome(sv, s, ev, contact, client, text):
    name = " ".join(w for w in text.replace("\n", " ").split() if w)[:160]
    words = [w for w in name.split() if len(w) > 1]
    if len(words) < 2 or any(ch.isdigit() for ch in name):
        say(s, contact.wa_id, "Preciso do seu *nome completo* (nome e sobrenome), como no documento.")
        return
    contact.name = name.title() if name.isupper() or name.islower() else name
    advance(s, contact, client)


def _aguardando_cpf(sv, s, ev, contact, client, text):
    cpf = only_digits(text)
    if not valid_cpf(cpf):
        say(s, contact.wa_id, "Esse CPF não parece válido. Confere e me envie de novo (11 números)?")
        return
    contact.cpf = cpf
    advance(s, contact, client)


def _aguardando_email(sv, s, ev, contact, client, text):
    n = normalize(text)
    if n in ("pular", "nao tenho", "não tenho", "sem email", "sem e-mail"):
        contact.email = None
    elif valid_email(text):
        contact.email = text.strip().lower()[:160]
    else:
        say(s, contact.wa_id, "Não reconheci esse e-mail. Envie no formato nome@empresa.com.br (ou responda *pular*).")
        return
    _flag(contact, "email_ok")
    advance(s, contact, client)


def _escolher_plano(sv, s, ev, contact, client, text):
    n = normalize(text)
    choice = PLAN_CHOICES.get(n) or PLAN_CHOICES.get(n[:1]) if n else None
    for key in ("bronze", "prata", "ouro", "progressiva"):
        if key in n:
            choice = PLAN_CHOICES[key]
    if not choice:
        say(s, contact.wa_id, "Responda *1*, *2*, *3* ou *4* para escolher.\n\n" + plans_menu())
        return
    client.commission_mode, client.plan = choice
    advance(s, contact, client)


def confirmation_text(contact: Contact, client: Client) -> str:
    from .common import plan_text

    return "\n".join([
        "*Confira os dados do contrato:*",
        f"Empresa: {client.razao_social}",
        f"CNPJ: {fmt_cnpj(client.cnpj)}",
        f"Regime: {REGIME_LABEL.get(client.regime, client.regime)}",
        f"Representante: {contact.name}",
        f"CPF: {mask_cpf(contact.cpf)}",
        f"E-mail: {contact.email or '—'}",
        f"Comissão: {plan_text(client)}",
        "",
        "*1* Está tudo certo, gerar o contrato\n*2* Corrigir algum dado",
    ])


def _confirmar_dados(sv, s, ev, contact, client, text):
    if is_yes(text) or normalize(text) in ("gerar", "gerar contrato"):
        contract_flow.issue_contract(sv, s, client, contact)
        return
    if is_no(text) or normalize(text).startswith("corrig"):
        contact.state = "corrigir_dados"
        say(s, contact.wa_id, "O que você quer corrigir?\n*1* Empresa (CNPJ)\n*2* Nome\n*3* CPF\n*4* E-mail\n*5* Plano\n*6* Regime tributário")
        return
    say(s, contact.wa_id, "Responda *1* para gerar o contrato ou *2* para corrigir algum dado.")


def _corrigir_dados(sv, s, ev, contact, client, text):
    n = normalize(text)[:1]
    target = {"1": ("aguardando_cnpj", "Me envie o CNPJ correto."), "2": ("aguardando_nome", "Qual é o nome completo correto?"),
              "3": ("aguardando_cpf", "Qual é o CPF correto?"), "4": ("aguardando_email", "Qual é o e-mail correto? (ou *pular*)"),
              "5": ("escolher_plano", plans_menu()), "6": ("perguntar_regime", texts.ASK_REGIME)}.get(n)
    if not target:
        say(s, contact.wa_id, "Responda com o número do dado: *1* Empresa · *2* Nome · *3* CPF · *4* E-mail · *5* Plano · *6* Regime")
        return
    contact.state, prompt = target
    say(s, contact.wa_id, prompt)


def _aguardando_vinculo(sv, s, ev, contact, client, text):
    say(s, contact.wa_id, "Seu pedido de acesso está com a equipe. Assim que for autorizado, aviso por aqui. 🙂")


def repeat_question(s, contact: Contact, client: Client | None) -> None:
    prompts = {
        "aguardando_cnpj": "Me envie o *CNPJ* da empresa.", "confirmar_empresa": "Os dados da empresa estão certos? *1* Sim · *2* Não",
        "aguardando_razao": texts.ASK_RAZAO, "perguntar_regime": texts.ASK_REGIME, "aguardando_nome": texts.ASK_NAME,
        "aguardando_cpf": "Qual é o seu *CPF*?", "aguardando_email": texts.ASK_EMAIL, "escolher_plano": plans_menu(),
    }
    if contact.state == "confirmar_dados" and client:
        say(s, contact.wa_id, confirmation_text(contact, client))
    elif contact.state in prompts:
        say(s, contact.wa_id, prompts[contact.state])


def _reset(contact: Contact, client: Client | None) -> None:
    contact.state_data = {}
    if client is not None and client.status == ClientStatus.ONBOARDING:
        contact.client_id = None


STATES = {
    "novo": _novo, "aguardando_cnpj": _aguardando_cnpj, "confirmar_empresa": _confirmar_empresa,
    "aguardando_razao": _aguardando_razao, "perguntar_regime": _perguntar_regime, "aguardando_nome": _aguardando_nome,
    "aguardando_cpf": _aguardando_cpf, "aguardando_email": _aguardando_email, "escolher_plano": _escolher_plano,
    "confirmar_dados": _confirmar_dados, "corrigir_dados": _corrigir_dados, "aguardando_vinculo": _aguardando_vinculo,
}


def describe_plan(client: Client) -> str:
    if (client.commission_mode or "plano") == "progressiva":
        return "Progressiva (20% / 15% / 10%)"
    p = PLANS.get(client.plan or "prata", PLANS["prata"])
    return f"{p['nome']} ({p['taxa']:.0f}%)"


__all__ = ["handle", "confirmation_text", "describe_plan", "fmt_cpf"]
