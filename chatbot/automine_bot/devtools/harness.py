"""Robô completo em memória: conversa como se fosse o WhatsApp, com relógio controlado e consulta de CNPJ offline."""
from __future__ import annotations

import base64
import itertools
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path

from sqlalchemy import select

from ..bot.context import Services, build_services
from ..bot.jobs import tick
from ..bot.router import handle_event
from ..cnpj_lookup import CompanyInfo
from ..config import Settings
from ..models import OutboxMessage
from ..util import clean_cnpj
from .pki import DevPKI, build_pki, make_person, to_p12

MIME = {".pdf": "application/pdf", ".xml": "application/xml", ".csv": "text/csv", ".ofx": "application/x-ofx",
        ".txt": "text/plain", ".zip": "application/zip", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}


def offline_lookup(cnpj: str) -> CompanyInfo:
    """Consulta de CNPJ de mentira (nenhuma chamada externa)."""
    c = clean_cnpj(cnpj)
    return CompanyInfo(cnpj=c, razao_social=f"EMPRESA TESTE {c[:8]} LTDA", nome_fantasia="Empresa Teste",
                       cnae_codigo="4721102", cnae_descricao="Padaria e confeitaria com predominância de revenda",
                       municipio="São Paulo", uf="SP", endereco="Rua de Teste, 100 — São Paulo/SP",
                       data_abertura=date(2015, 3, 15), situacao="ATIVA", regime="simples", porte="EPP")


@dataclass
class Sent:
    to: str
    text: str | None
    filename: str | None = None
    storage_path: str | None = None

    @property
    def is_file(self) -> bool:
        return self.filename is not None

    def __str__(self) -> str:
        if self.is_file:
            return f"📎 [{self.filename}]" + (f" {self.text}" if self.text else "")
        return self.text or ""


class Harness:
    def __init__(self, settings: Settings, start: datetime | None = None, pki: DevPKI | None = None):
        self.pki = pki or build_pki()
        settings.trust_dir.mkdir(parents=True, exist_ok=True)
        (settings.trust_dir / "raiz-de-teste.pem").write_bytes(self.pki.trust_pem())
        self.sv: Services = build_services(settings)
        self.sv.lookup_cnpj = offline_lookup
        self.now = start or datetime(2026, 12, 2, 13, 0)  # UTC sem fuso = 10h em Brasília
        self.sv.clock = lambda: self.now
        self.sv.state["gateway"] = "simulado"
        self.history: list[Sent] = []
        self._ids = itertools.count(1)

    # ------------------------------------------------------------------ conversa
    def send(self, wa_id: str, text: str = "", *, data: bytes | None = None, filename: str | None = None,
             mime: str | None = None, kind: str | None = None, self_chat: bool = False,
             push_name: str = "Maria Silva") -> list[Sent]:
        if data is not None and mime is None and filename:
            mime = MIME.get(Path(filename).suffix.lower(), "application/octet-stream")
        msg_type = kind or ("text" if data is None else ("image" if (mime or "").startswith("image/") else "document"))
        payload = {"event": "message", "id": f"SIM{next(self._ids):06d}", "from": wa_id, "push_name": push_name,
                   "timestamp": int(self.now.timestamp()), "self": self_chat, "type": msg_type,
                   "text": text if data is None else "", "caption": text if data is not None else ""}
        if data is not None:
            payload["media"] = {"mimetype": mime, "filename": filename, "size": len(data),
                                "base64": base64.b64encode(data).decode()}
        handle_event(self.sv, payload)
        return self.outbox()

    def send_file(self, wa_id: str, path: Path | str, caption: str = "", filename: str | None = None) -> list[Sent]:
        path = Path(path)
        return self.send(wa_id, caption, data=path.read_bytes(), filename=filename or path.name)

    def human_reply(self, wa_id: str, text: str = "Oi, aqui é a equipe") -> None:
        handle_event(self.sv, {"event": "human_reply", "id": f"SIM{next(self._ids):06d}", "from": wa_id, "text": text})

    def outbox(self) -> list[Sent]:
        """Mensagens que o robô enviou desde a última chamada (ficam marcadas como entregues)."""
        out: list[Sent] = []
        with self.sv.db.session() as s:
            rows = s.scalars(select(OutboxMessage).where(OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None))
                             .order_by(OutboxMessage.id))
            for row in rows:
                row.sent_at = self.now
                out.append(Sent(row.wa_id, row.text, row.filename, row.storage_path))
        self.history += out
        return out

    def file_bytes(self, sent: Sent) -> bytes:
        return self.sv.storage.get(sent.storage_path)

    # ------------------------------------------------------------------ tempo
    def tick(self) -> dict:
        return tick(self.sv)

    def advance(self, **delta) -> None:
        self.now += timedelta(**delta)

    def goto(self, day: date, hour_local: int = 10) -> None:
        self.now = datetime(day.year, day.month, day.day, hour_local + 3, 0)  # Brasília = UTC-3

    def run_days(self, until: date, hour_local: int = 10) -> list[Sent]:
        """Avança dia a dia até ``until`` (inclusive) rodando as rotinas; devolve tudo o que foi enviado."""
        sent: list[Sent] = []
        day = (self.now - timedelta(hours=3)).date()  # data em Brasília
        while day < until:
            day += timedelta(days=1)
            self.goto(day, hour_local)
            self.tick()
            sent += self.outbox()
        return sent

    # ------------------------------------------------------------------ assinatura gov.br de teste
    def sign_as(self, pdf: bytes, name: str, cpf: str, tmp_dir: Path) -> bytes:
        """Assina o PDF como o assinador gov.br faria (assinatura incremental PAdES), com a cadeia de teste."""
        from ..contracts import signing

        person = make_person(self.pki.intermediate, name.upper(), cpf)
        p12 = Path(tmp_dir) / f"assinante-{cpf}.p12"
        p12.write_bytes(to_p12(person, [self.pki.intermediate, self.pki.root]))
        signer = signing.load_signer(p12, "teste")
        return signing.sign_pdf(pdf, signer, reason="Assinado digitalmente pelo gov.br (TESTE)", location="Brasil",
                                field_name="Signature1")


def texts_to(sent: list[Sent], wa_id: str) -> str:
    """Tudo o que foi para um número, num texto só (para conferir com ``in``)."""
    return "\n".join(str(m) for m in sent if m.to == wa_id)


def text_pdf(text: str) -> bytes:
    """PDF "digital" a partir de um texto (simula o extrato que o portal gera), para testar a leitura local."""
    from html import escape

    from weasyprint import HTML

    html = f"<html><body><pre style='font: 7pt monospace; white-space: pre'>{escape(text)}</pre></body></html>"
    return HTML(string=html).write_pdf()
