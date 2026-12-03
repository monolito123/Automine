"""Tabelas do banco.

Status e tipos ficam como texto para facilitar consultas e auditoria. Os campos
JSON usam ``MutableDict``/``MutableList``: alterações diretas são salvas; para
estruturas aninhadas, reatribua o valor.
"""
from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    select,
)
from sqlalchemy.ext.mutable import MutableDict, MutableList
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base
from .timeutil import utcnow

JSONDict = MutableDict.as_mutable(JSON)
JSONList = MutableList.as_mutable(JSON)


class ClientStatus:
    ONBOARDING = "onboarding"
    AWAITING_SIGNATURE = "aguardando_assinatura"
    ACTIVE = "ativo"
    LOCKED = "bloqueado"
    TERMINATED = "encerrado"


class Client(Base):
    __tablename__ = "clients"

    id: Mapped[int] = mapped_column(primary_key=True)
    cnpj: Mapped[str] = mapped_column(String(14), unique=True, index=True)
    razao_social: Mapped[str] = mapped_column(String(200), default="")
    nome_fantasia: Mapped[str | None] = mapped_column(String(200))
    cnae_codigo: Mapped[str | None] = mapped_column(String(10))
    cnae_descricao: Mapped[str | None] = mapped_column(String(300))
    municipio: Mapped[str | None] = mapped_column(String(100))
    uf: Mapped[str | None] = mapped_column(String(2))
    endereco: Mapped[str | None] = mapped_column(String(300))
    data_abertura: Mapped[date | None] = mapped_column(Date)
    situacao_cadastral: Mapped[str | None] = mapped_column(String(40))
    # simples | mei | presumido | real | desconhecido
    regime: Mapped[str] = mapped_column(String(20), default="desconhecido")
    company_data: Mapped[dict] = mapped_column(JSONDict, default=dict)
    plan: Mapped[str | None] = mapped_column(String(10))
    commission_mode: Mapped[str] = mapped_column(String(12), default="plano")  # plano | progressiva
    fronts: Mapped[list] = mapped_column(JSONList, default=list)
    profile: Mapped[dict] = mapped_column(JSONDict, default=dict)
    status: Mapped[str] = mapped_column(String(24), default=ClientStatus.ONBOARDING, index=True)
    lock_reason: Mapped[str | None] = mapped_column(Text)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime)
    activated_at: Mapped[datetime | None] = mapped_column(DateTime)
    terminated_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)

    contacts: Mapped[list["Contact"]] = relationship(back_populates="client")

    @property
    def display_name(self) -> str:
        return self.nome_fantasia or self.razao_social or self.cnpj


class Contact(Base):
    __tablename__ = "contacts"

    id: Mapped[int] = mapped_column(primary_key=True)
    wa_id: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    profile_name: Mapped[str | None] = mapped_column(String(120))
    name: Mapped[str | None] = mapped_column(String(160))
    cpf: Mapped[str | None] = mapped_column(String(11))
    email: Mapped[str | None] = mapped_column(String(160))
    role: Mapped[str] = mapped_column(String(30), default="representante")
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id"), index=True)
    is_primary: Mapped[bool] = mapped_column(Boolean, default=True)
    state: Mapped[str] = mapped_column(String(40), default="novo")
    state_data: Mapped[dict] = mapped_column(JSONDict, default=dict)
    # Até quando o robô fica calado nesta conversa (alguém da equipe respondeu pelo celular)
    human_pause_until: Mapped[datetime | None] = mapped_column(DateTime)
    last_inbound_at: Mapped[datetime | None] = mapped_column(DateTime)
    privacy_ack_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)

    client: Mapped[Client | None] = relationship(back_populates="contacts")

    @property
    def first_name(self) -> str:
        source = self.name or self.profile_name or ""
        return source.split(" ")[0].title() if source else ""


class Contract(Base):
    __tablename__ = "contracts"

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(24), unique=True, index=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    template_version: Mapped[str] = mapped_column(String(10))
    terms: Mapped[dict] = mapped_column(JSONDict, default=dict)
    # rascunho | enviado | assinado | validado | recusado | cancelado
    status: Mapped[str] = mapped_column(String(16), default="rascunho", index=True)
    access_token: Mapped[str] = mapped_column(String(64), unique=True)
    pdf_path: Mapped[str | None] = mapped_column(String(300))
    pdf_sha256: Mapped[str | None] = mapped_column(String(64))
    automine_signed: Mapped[bool] = mapped_column(Boolean, default=False)
    signed_pdf_path: Mapped[str | None] = mapped_column(String(300))
    signed_sha256: Mapped[str | None] = mapped_column(String(64))
    signer_name: Mapped[str | None] = mapped_column(String(160))
    signer_cpf: Mapped[str | None] = mapped_column(String(11))
    signed_at: Mapped[datetime | None] = mapped_column(DateTime)
    validation: Mapped[dict] = mapped_column(JSONDict, default=dict)
    countersigned_pdf_path: Mapped[str | None] = mapped_column(String(300))
    countersigned_at: Mapped[datetime | None] = mapped_column(DateTime)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime)
    reminders_sent: Mapped[int] = mapped_column(Integer, default=0)
    activated_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Document(Base):
    __tablename__ = "documents"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int | None] = mapped_column(ForeignKey("clients.id"), index=True)
    contact_id: Mapped[int | None] = mapped_column(ForeignKey("contacts.id"))
    kind: Mapped[str] = mapped_column(String(40), default="outro", index=True)
    competence: Mapped[str | None] = mapped_column(String(7), index=True)
    filename: Mapped[str | None] = mapped_column(String(255))
    mime: Mapped[str | None] = mapped_column(String(100))
    size: Mapped[int] = mapped_column(Integer, default=0)
    sha256: Mapped[str] = mapped_column(String(64), index=True)
    storage_path: Mapped[str] = mapped_column(String(300))
    # recebido | processado | revisar | erro
    status: Mapped[str] = mapped_column(String(12), default="recebido")
    extracted: Mapped[dict] = mapped_column(JSONDict, default=dict)
    summary: Mapped[str | None] = mapped_column(Text)
    confidence: Mapped[float | None] = mapped_column(Float)
    error: Mapped[str | None] = mapped_column(Text)
    source: Mapped[str] = mapped_column(String(12), default="whatsapp")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class OpportunityStatus:
    ESTIMATED = "estimada"  # cálculo automático (economia imediata)
    IN_VALIDATION = "em_validacao"  # equipe negociando/conferindo
    VALIDATED = "validada"  # valor conferido/negociado por humano
    APPROVED = "aprovada"  # cliente aceitou implementar
    IMPLEMENTED = "implementada"
    DISCARDED = "descartada"

    OPEN = (ESTIMATED, IN_VALIDATION, VALIDATED, APPROVED, IMPLEMENTED)


class Opportunity(Base):
    __tablename__ = "opportunities"
    __table_args__ = (UniqueConstraint("client_id", "dedupe_key"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(16), unique=True, index=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    front: Mapped[str] = mapped_column(String(20), index=True)
    kind: Mapped[str] = mapped_column(String(40))
    dedupe_key: Mapped[str] = mapped_column(String(120))
    title: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    calculation: Mapped[list] = mapped_column(JSONList, default=list)
    monthly_saving: Mapped[float] = mapped_column(Float, default=0.0)
    one_off_saving: Mapped[float] = mapped_column(Float, default=0.0)
    confidence: Mapped[str] = mapped_column(String(8), default="media")  # alta | media | baixa
    immediate: Mapped[bool] = mapped_column(Boolean, default=True)
    requires_human: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[str] = mapped_column(String(16), default=OpportunityStatus.ESTIMATED, index=True)
    validated_monthly: Mapped[float | None] = mapped_column(Float)
    validated_one_off: Mapped[float | None] = mapped_column(Float)
    validation_note: Mapped[str | None] = mapped_column(Text)
    validated_by: Mapped[str | None] = mapped_column(String(32))
    validated_at: Mapped[datetime | None] = mapped_column(DateTime)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime)
    implemented_at: Mapped[datetime | None] = mapped_column(DateTime)
    baseline: Mapped[dict] = mapped_column(JSONDict, default=dict)
    evidence: Mapped[dict] = mapped_column(JSONDict, default=dict)
    notified_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)

    @property
    def best_monthly(self) -> float:
        return self.validated_monthly if self.validated_monthly is not None else self.monthly_saving

    @property
    def best_one_off(self) -> float:
        return self.validated_one_off if self.validated_one_off is not None else self.one_off_saving


class Realization(Base):
    """Economia efetivamente realizada num período (base da comissão)."""

    __tablename__ = "realizations"
    __table_args__ = (UniqueConstraint("opportunity_id", "period"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    opportunity_id: Mapped[int] = mapped_column(ForeignKey("opportunities.id"), index=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    period: Mapped[str] = mapped_column(String(7))
    amount: Mapped[float] = mapped_column(Float)
    method: Mapped[str] = mapped_column(String(20), default="manual")  # manual | medida | presumida
    note: Mapped[str | None] = mapped_column(Text)
    invoice_id: Mapped[int | None] = mapped_column(ForeignKey("invoices.id"), index=True)  # fatura que cobrou
    created_by: Mapped[str] = mapped_column(String(30), default="sistema")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Invoice(Base):
    __tablename__ = "invoices"
    __table_args__ = (UniqueConstraint("client_id", "period"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(20), unique=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    period: Mapped[str] = mapped_column(String(7))
    savings_period: Mapped[float] = mapped_column(Float, default=0.0)
    amount: Mapped[float] = mapped_column(Float, default=0.0)
    due_date: Mapped[date | None] = mapped_column(Date)
    # emitida | enviada | contestada | paga | vencida | cancelada
    status: Mapped[str] = mapped_column(String(12), default="emitida", index=True)
    pix_payload: Mapped[str | None] = mapped_column(Text)
    details: Mapped[dict] = mapped_column(JSONDict, default=dict)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime)
    contest_deadline: Mapped[date | None] = mapped_column(Date)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Obligation(Base):
    """Documento mensal exigido de um cliente numa competência."""

    __tablename__ = "obligations"
    __table_args__ = (UniqueConstraint("client_id", "competence", "requirement"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    competence: Mapped[str] = mapped_column(String(7), index=True)
    requirement: Mapped[str] = mapped_column(String(30))
    due_date: Mapped[date] = mapped_column(Date)
    lock_date: Mapped[date | None] = mapped_column(Date)
    # pendente | entregue | dispensada
    status: Mapped[str] = mapped_column(String(12), default="pendente", index=True)
    document_id: Mapped[int | None] = mapped_column(ForeignKey("documents.id"))
    reminders: Mapped[int] = mapped_column(Integer, default=0)
    notified_at: Mapped[datetime | None] = mapped_column(DateTime)
    fulfilled_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class MessageLog(Base):
    __tablename__ = "message_log"

    id: Mapped[int] = mapped_column(primary_key=True)
    wa_message_id: Mapped[str | None] = mapped_column(String(128), unique=True)
    wa_id: Mapped[str] = mapped_column(String(32), index=True)
    direction: Mapped[str] = mapped_column(String(3))  # in | out
    msg_type: Mapped[str] = mapped_column(String(20))
    body: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)


class OutboxMessage(Base):
    """Mensagem que não pôde ser entregue (gateway fora do ar); reenviada pelo agendador."""

    __tablename__ = "outbox"

    id: Mapped[int] = mapped_column(primary_key=True)
    wa_id: Mapped[str] = mapped_column(String(32), index=True)
    kind: Mapped[str] = mapped_column(String(10))  # text | document
    text: Mapped[str | None] = mapped_column(Text)
    storage_path: Mapped[str | None] = mapped_column(String(300))  # documento cifrado no armazenamento
    filename: Mapped[str | None] = mapped_column(String(255))
    mime: Mapped[str | None] = mapped_column(String(100))
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    next_attempt_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)
    gateway_id: Mapped[str | None] = mapped_column(String(128))
    sent_at: Mapped[datetime | None] = mapped_column(DateTime, index=True)
    failed_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class AuditLog(Base):
    __tablename__ = "audit_log"

    id: Mapped[int] = mapped_column(primary_key=True)
    actor: Mapped[str] = mapped_column(String(40))
    action: Mapped[str] = mapped_column(String(60), index=True)
    client_id: Mapped[int | None] = mapped_column(Integer, index=True)
    entity: Mapped[str | None] = mapped_column(String(40))
    entity_id: Mapped[str | None] = mapped_column(String(40))
    details: Mapped[dict] = mapped_column(JSONDict, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)


class LLMUsage(Base):
    __tablename__ = "llm_usage"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int | None] = mapped_column(Integer, index=True)
    purpose: Mapped[str] = mapped_column(String(40))
    model: Mapped[str] = mapped_column(String(40))
    input_tokens: Mapped[int] = mapped_column(Integer, default=0)
    output_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cache_read_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cache_write_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cost_usd: Mapped[float] = mapped_column(Float, default=0.0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)


class Reference(Base):
    """Parâmetros e valores de referência (taxas-alvo, descontos, alíquotas) editáveis pelo admin."""

    __tablename__ = "references"
    __table_args__ = (UniqueConstraint("category", "key"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    category: Mapped[str] = mapped_column(String(30))
    key: Mapped[str] = mapped_column(String(40))
    value: Mapped[float] = mapped_column(Float)
    unit: Mapped[str] = mapped_column(String(12), default="%")
    description: Mapped[str] = mapped_column(String(240), default="")
    source: Mapped[str] = mapped_column(String(160), default="padrão do sistema — revisar")
    updated_by: Mapped[str] = mapped_column(String(30), default="sistema")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)


class Offer(Base):
    """Oferta de maquininha que o cliente pode contratar sozinho (tabela pública ou proposta registrada pela equipe).

    ``spec`` guarda a oferta completa no formato de ``data/ofertas.json`` (faixas, taxas, custos, fonte). As do pacote
    são atualizadas quando o arquivo traz uma conferência mais nova; ``active`` e as ofertas da equipe ficam com o banco.
    """

    __tablename__ = "offers"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    provider: Mapped[str] = mapped_column(String(60))
    plan: Mapped[str] = mapped_column(String(120))
    settlement_days: Mapped[int] = mapped_column(Integer, default=1)
    spec: Mapped[dict] = mapped_column(JSONDict, default=dict)
    verified_at: Mapped[date] = mapped_column(Date)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    source: Mapped[str] = mapped_column(String(10), default="pacote")  # pacote | equipe
    updated_by: Mapped[str] = mapped_column(String(30), default="sistema")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)


class PricePoint(Base):
    """Preço unitário pago numa compra (item de NF-e com código de barras): base da comparação anônima entre clientes.

    Refeito a cada análise do cliente a partir das notas processadas; apagado quando o contrato é encerrado.
    """

    __tablename__ = "price_points"
    __table_args__ = (Index("ix_price_points_product_date", "product", "issued_on"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int] = mapped_column(ForeignKey("clients.id"), index=True)
    product: Mapped[str] = mapped_column(String(40))  # gtin:7891234567895
    description: Mapped[str] = mapped_column(String(120), default="")
    unit: Mapped[str] = mapped_column(String(12), default="")
    quantity: Mapped[float] = mapped_column(Float)
    unit_price: Mapped[float] = mapped_column(Float)
    supplier_cnpj: Mapped[str | None] = mapped_column(String(14))
    supplier_name: Mapped[str | None] = mapped_column(String(120))
    uf: Mapped[str | None] = mapped_column(String(2))
    issued_on: Mapped[date] = mapped_column(Date)


class Notification(Base):
    """Fila de avisos ao administrador (enviados na hora se urgentes, ou em resumo)."""

    __tablename__ = "notifications"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[int | None] = mapped_column(Integer, index=True)
    kind: Mapped[str] = mapped_column(String(40))
    text: Mapped[str] = mapped_column(Text)
    urgent: Mapped[bool] = mapped_column(Boolean, default=False)
    document_id: Mapped[int | None] = mapped_column(Integer)
    contract_id: Mapped[int | None] = mapped_column(Integer)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Counter(Base):
    """Sequências para códigos legíveis (AM-2026-000001, OP-000001, FAT-2026-000001)."""

    __tablename__ = "counters"

    name: Mapped[str] = mapped_column(String(30), primary_key=True)
    value: Mapped[int] = mapped_column(Integer, default=0)


class JobRun(Base):
    """Registro de execuções de rotinas agendadas (evita rodar duas vezes no mesmo dia)."""

    __tablename__ = "job_runs"
    __table_args__ = (UniqueConstraint("job", "run_key"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    job: Mapped[str] = mapped_column(String(40))
    run_key: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


def next_code(session, name: str, prefix: str, width: int = 6) -> str:
    counter = session.get(Counter, name)
    if counter is None:
        counter = Counter(name=name, value=0)
        session.add(counter)
    counter.value += 1
    session.flush()
    return f"{prefix}{counter.value:0{width}d}"


def run_once(session, job: str, key: str) -> bool:
    """Reserva a execução (rotina, chave) em ``job_runs``. False se já rodou."""
    if session.scalar(select(JobRun.id).where(JobRun.job == job, JobRun.run_key == key)) is not None:
        return False
    session.add(JobRun(job=job, run_key=key))
    session.flush()
    return True


def audit(session, actor: str, action: str, client_id: int | None = None, entity: str | None = None,
          entity_id: str | int | None = None, **details) -> None:
    session.add(AuditLog(actor=actor, action=action, client_id=client_id, entity=entity,
                         entity_id=str(entity_id) if entity_id is not None else None, details=details))
