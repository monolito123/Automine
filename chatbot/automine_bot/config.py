"""Configuração lida de variáveis de ambiente (veja ``.env.example``).

Nenhum segredo fica no código. ``scripts/setup.sh`` gera o ``.env`` com tokens aleatórios.
Padrões pensados para custo zero: IA paga desligada, OCR local ligado.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field, replace
from pathlib import Path


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _env_bool(name: str, default: bool) -> bool:
    raw = _env(name)
    if not raw:
        return default
    return raw.lower() not in {"0", "false", "nao", "não", "off", "no"}


def _env_int(name: str, default: int) -> int:
    raw = _env(name)
    return int(raw) if raw else default


def _env_float(name: str, default: float) -> float:
    raw = _env(name)
    return float(raw.replace(",", ".")) if raw else default


def _env_list(name: str) -> tuple[str, ...]:
    raw = _env(name)
    return tuple(p.strip() for p in raw.replace(";", ",").split(",") if p.strip())


def only_digits(value: str | None) -> str:
    return "".join(ch for ch in (value or "") if ch.isdigit())


@dataclass(frozen=True)
class Company:
    """Dados da intermediadora (Automine) usados no contrato, nas faturas e no PIX."""

    razao_social: str = "AUTOMINE GESTAO DE RECURSOS LTDA"
    nome_fantasia: str = "Automine"
    cnpj: str = ""
    endereco: str = ""
    cidade_foro: str = "São Paulo/SP"
    representante_nome: str = ""
    representante_cargo: str = "Sócio-administrador"
    representante_cpf: str = ""
    email: str = "vendas@automine.com.br"
    whatsapp: str = "5511911468446"
    site: str = "https://automine.com.br"
    pix_chave: str = ""
    pix_cidade: str = "SAO PAULO"


@dataclass(frozen=True)
class Settings:
    env: str = "dev"
    data_dir: Path = Path("./data")
    database_url: str = ""

    # Gateway WhatsApp (Baileys). O bot só conversa com o gateway pela rede interna.
    gateway_url: str = "http://127.0.0.1:3000"
    gateway_token: str = ""
    admin_numbers: tuple[str, ...] = ()
    human_pause_minutes: int = 120  # pausa do robô numa conversa depois que alguém da equipe responde pelo celular

    # Leitura de documentos
    ocr_enabled: bool = True
    ocr_lang: str = "por"
    max_doc_mb: int = 25

    # IA paga (opcional). Desligada por padrão; a chave fica em ANTHROPIC_API_KEY.
    llm_enabled: bool = False
    llm_model_fast: str = "claude-haiku-5-5"
    llm_model_strong: str = "claude-sonnet-5-5"
    llm_budget_client_month_usd: float = 1.0
    llm_budget_day_usd: float = 2.0

    # Contrato e assinatura
    signing_p12_path: str = ""
    signing_p12_password: str = ""
    trust_dir: Path = Path("./certs/trust")
    # "review": ativa sozinho só com validação completa; "auto": aceita também cadeia não confirmada;
    # "manual": o administrador sempre confirma (/ativar). Veja contracts/validation.py.
    signature_policy: str = "review"
    contract_reminder_days: tuple[int, ...] = (1, 3, 7)
    signup_keep_days: int = 90  # cadastro sem contrato assinado: dados apagados depois de N dias sem resposta (LGPD)

    # Comercial
    capture_months: int = 24  # meses de captura da economia recorrente por oportunidade
    approval_limit_brl: float = 5000.0  # alçada mensal para aceite com aprovação por silêncio
    penalty_reference_brl: float = 3000.0  # teto da multa por saída na mobilização
    invoice_due_days: int = 10

    # Obrigações mensais
    monthly_due_business_day: int = 5
    lock_grace_business_days: int = 5

    # Armazenamento cifrado dos documentos (chave Fernet)
    storage_key: str = ""

    # Resumo para o administrador (horas locais)
    digest_hours: tuple[int, ...] = (9, 18)
    urgent_saving_brl: float = 2000.0  # economia mensal acima disso avisa o admin na hora
    admin_forward_docs: str = "revisar"  # todos | revisar | nenhum — quais documentos de clientes vão para o admin
    analysis_debounce_seconds: int = 40  # espera sem novos arquivos antes de analisar (evita uma mensagem por arquivo)
    daily_jobs_hour: int = 8  # hora local das rotinas diárias (lembretes, bloqueios, faturas)

    # Monitor externo (ex.: Healthchecks.io): sinal a cada N minutos; sem sinal ou com /fail, o serviço avisa a equipe
    healthcheck_url: str = ""
    healthcheck_minutes: int = 5

    company: Company = field(default_factory=Company)

    @property
    def sqlalchemy_url(self) -> str:
        return self.database_url or f"sqlite:///{(self.data_dir / 'automine.db').as_posix()}"

    @property
    def files_dir(self) -> Path:
        return self.data_dir / "files"

    def is_admin(self, wa_id: str) -> bool:
        return only_digits(wa_id) in {only_digits(n) for n in self.admin_numbers}

    def with_overrides(self, **kwargs) -> "Settings":
        return replace(self, **kwargs)


def _healthcheck_url(url: str) -> str:
    """URL de ping do monitor externo; inválida, o monitor fica desligado (o robô sobe mesmo assim)."""
    url = (url or "").strip()
    if url and not url.startswith("https://"):
        logging.getLogger(__name__).error(
            "HEALTHCHECK_URL ignorada: precisa começar com https:// (ex.: https://hc-ping.com/<código>)")
        return ""
    return url


def load_settings() -> Settings:
    company = Company(
        razao_social=_env("COMPANY_RAZAO_SOCIAL", Company.razao_social),
        nome_fantasia=_env("COMPANY_NOME_FANTASIA", Company.nome_fantasia),
        cnpj=only_digits(_env("COMPANY_CNPJ")),
        endereco=_env("COMPANY_ENDERECO"),
        cidade_foro=_env("COMPANY_CIDADE_FORO", Company.cidade_foro),
        representante_nome=_env("COMPANY_REPRESENTANTE_NOME"),
        representante_cargo=_env("COMPANY_REPRESENTANTE_CARGO", Company.representante_cargo),
        representante_cpf=only_digits(_env("COMPANY_REPRESENTANTE_CPF")),
        email=_env("COMPANY_EMAIL", Company.email),
        whatsapp=only_digits(_env("COMPANY_WHATSAPP", Company.whatsapp)),
        site=_env("COMPANY_SITE", Company.site),
        pix_chave=_env("COMPANY_PIX_CHAVE"),
        pix_cidade=_env("COMPANY_PIX_CIDADE", Company.pix_cidade),
    )
    return Settings(
        env=_env("APP_ENV", "dev"),
        data_dir=Path(_env("DATA_DIR", "./data")),
        database_url=_env("DATABASE_URL"),
        gateway_url=_env("GATEWAY_URL", "http://127.0.0.1:3000").rstrip("/"),
        gateway_token=_env("GATEWAY_TOKEN"),
        admin_numbers=tuple(only_digits(n) for n in _env_list("ADMIN_NUMBERS")),
        human_pause_minutes=_env_int("HUMAN_PAUSE_MINUTES", 120),
        ocr_enabled=_env_bool("OCR_ENABLED", True),
        ocr_lang=_env("OCR_LANG", "por"),
        max_doc_mb=_env_int("MAX_DOC_MB", 25),
        llm_enabled=_env_bool("LLM_ENABLED", False),
        llm_model_fast=_env("LLM_MODEL_FAST", "claude-haiku-5-5"),
        llm_model_strong=_env("LLM_MODEL_STRONG", "claude-sonnet-5-5"),
        llm_budget_client_month_usd=_env_float("LLM_BUDGET_CLIENT_MONTH_USD", 1.0),
        llm_budget_day_usd=_env_float("LLM_BUDGET_DAY_USD", 2.0),
        signing_p12_path=_env("SIGNING_P12_PATH"),
        signing_p12_password=_env("SIGNING_P12_PASSWORD"),
        trust_dir=Path(_env("TRUST_DIR", "./certs/trust")),
        signature_policy=_env("SIGNATURE_POLICY", "review"),
        contract_reminder_days=tuple(int(x) for x in _env_list("CONTRACT_REMINDER_DAYS")) or (1, 3, 7),
        signup_keep_days=max(_env_int("SIGNUP_KEEP_DAYS", 90), 30),
        capture_months=_env_int("CAPTURE_MONTHS", 24),
        approval_limit_brl=_env_float("APPROVAL_LIMIT_BRL", 5000.0),
        penalty_reference_brl=_env_float("PENALTY_REFERENCE_BRL", 3000.0),
        invoice_due_days=_env_int("INVOICE_DUE_DAYS", 10),
        monthly_due_business_day=_env_int("MONTHLY_DUE_BUSINESS_DAY", 5),
        lock_grace_business_days=_env_int("LOCK_GRACE_BUSINESS_DAYS", 5),
        storage_key=_env("STORAGE_KEY"),
        digest_hours=tuple(int(x) for x in _env_list("ADMIN_DIGEST_HOURS")) or (9, 18),
        urgent_saving_brl=_env_float("URGENT_SAVING_BRL", 2000.0),
        admin_forward_docs=_env("ADMIN_FORWARD_DOCS", "revisar").lower(),
        analysis_debounce_seconds=_env_int("ANALYSIS_DEBOUNCE_SECONDS", 40),
        daily_jobs_hour=_env_int("DAILY_JOBS_HOUR", 8),
        healthcheck_url=_healthcheck_url(_env("HEALTHCHECK_URL")),
        healthcheck_minutes=max(1, _env_int("HEALTHCHECK_MINUTES", 5)),
        company=company,
    )
