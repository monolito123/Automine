"""Serviços compartilhados pelo atendimento e o evento de entrada vindo do gateway."""
from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Callable

from ..cnpj_lookup import CompanyInfo, lookup_cnpj
from ..config import Settings
from ..db import Database
from ..documents.llm import LLMReader
from ..documents.pipeline import DocumentPipeline
from ..offer_catalog import sync_offers
from ..references import ensure_defaults
from ..storage import Storage, load_or_create_key
from ..timeutil import to_local, utcnow


@dataclass
class Services:
    settings: Settings
    db: Database
    storage: Storage
    pipeline: DocumentPipeline
    llm: LLMReader | None = None
    lookup_cnpj: Callable[[str], CompanyInfo | None] = lookup_cnpj
    clock: Callable[[], datetime] = utcnow  # UTC sem fuso, como no banco
    on_outbox: Callable[[], None] = field(default=lambda: None)
    state: dict = field(default_factory=dict)  # estado do processo: conexão do gateway, número do robô ("me")

    def admin_targets(self) -> tuple[str, ...]:
        """Quem recebe os avisos: ADMIN_NUMBERS ou, sem eles, a conversa "comigo" do próprio número do robô."""
        if self.settings.admin_numbers:
            return self.settings.admin_numbers
        me = self.state.get("me")
        return (me,) if me else ()

    def now(self) -> datetime:
        return self.clock()

    def local_now(self) -> datetime:
        return to_local(self.clock())

    def today(self) -> date:
        return self.local_now().date()


def build_services(settings: Settings) -> Services:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    db = Database(settings.sqlalchemy_url)
    db.create_all()
    with db.session() as s:
        ensure_defaults(s)
        sync_offers(s)
    storage = Storage(settings.files_dir, load_or_create_key(settings.storage_key, settings.data_dir))
    llm = LLMReader(settings) if settings.llm_enabled else None
    return Services(settings=settings, db=db, storage=storage, pipeline=DocumentPipeline(settings, storage, llm), llm=llm)


@dataclass
class Inbound:
    """Mensagem (ou aviso) recebida do gateway Baileys."""

    event: str = "message"  # message | human_reply | connection
    id: str | None = None
    wa_id: str = ""
    push_name: str | None = None
    timestamp: int = 0
    self_chat: bool = False
    type: str = "text"  # text | image | document | audio | too_large | unsupported
    text: str = ""
    caption: str = ""
    media: bytes | None = None
    mime: str | None = None
    filename: str | None = None
    size: int | None = None
    status: str | None = None

    @classmethod
    def from_payload(cls, p: dict) -> "Inbound":
        media = p.get("media") or {}
        data = None
        if media.get("base64"):
            try:
                data = base64.b64decode(media["base64"])
            except (binascii.Error, ValueError):
                data = None
        return cls(
            event=str(p.get("event") or "message"), id=(str(p["id"]) if p.get("id") else None),
            wa_id=str(p.get("from") or ""), push_name=(p.get("push_name") or None), timestamp=int(p.get("timestamp") or 0),
            self_chat=bool(p.get("self")), type=str(p.get("type") or "text"), text=str(p.get("text") or ""),
            caption=str(p.get("caption") or ""), media=data, mime=media.get("mimetype"), filename=media.get("filename"),
            size=media.get("size"), status=p.get("status"),
        )

    @property
    def body(self) -> str:
        return (self.text or self.caption or "").strip()

    @property
    def has_file(self) -> bool:
        return self.type in ("image", "document")

    @property
    def is_pdf(self) -> bool:
        name = (self.filename or "").lower()
        return bool(self.media) and (self.media[:5] == b"%PDF-" or "pdf" in (self.mime or "") or name.endswith(".pdf"))
