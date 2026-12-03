"""Envio de mensagens pelo gateway WhatsApp (sem API oficial).

Toda mensagem do bot passa por uma fila no banco (tabela ``outbox``): o atendimento grava as
respostas na mesma transação em que atualiza o cliente, e o ``OutboxSender`` entrega em ordem,
por conversa. Se o gateway ou o WhatsApp cair, nada se perde: o envio é refeito com espera
progressiva quando a conexão voltar.
"""
from __future__ import annotations

import asyncio
import base64
import uuid
import logging
from collections import OrderedDict
from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

import httpx
from sqlalchemy import select

from .db import Database
from .models import MessageLog, OutboxMessage
from .storage import Storage
from .timeutil import utcnow
from .util import redact_cpf, split_message

log = logging.getLogger(__name__)

MAX_ATTEMPTS = 40  # com a espera progressiva (até 30 min) cobre mais de um dia fora do ar


@dataclass
class Outgoing:
    to: str
    text: str | None = None
    document: bytes | None = None
    filename: str | None = None
    mime: str | None = None


class TransportError(Exception):
    def __init__(self, message: str, retryable: bool = True):
        super().__init__(message)
        self.retryable = retryable


class Transport(Protocol):
    async def send(self, msg: Outgoing) -> str: ...


class GatewayTransport:
    """Cliente da API HTTP interna do gateway Baileys (``gateway/src/index.js``)."""

    def __init__(self, base_url: str, token: str, timeout: float = 300.0):
        # timeout alto: o gateway segura a resposta enquanto simula digitação e respeita o limite de envios
        self._client = httpx.AsyncClient(base_url=base_url, headers={"x-gateway-token": token}, timeout=timeout)

    async def send(self, msg: Outgoing) -> str:
        body: dict = {"to": msg.to}
        if msg.document is not None:
            body["document"] = {
                "base64": base64.b64encode(msg.document).decode(),
                "filename": msg.filename or "documento.pdf",
                "mimetype": msg.mime or "application/pdf",
            }
            if msg.text:
                body["caption"] = msg.text
        else:
            body["text"] = msg.text or ""
        try:
            resp = await self._client.post("/send", json=body)
        except httpx.HTTPError as exc:
            raise TransportError(f"gateway inacessível: {exc}") from exc
        if resp.status_code == 200:
            return str(resp.json().get("id") or "")
        retryable = resp.status_code >= 500 or resp.status_code == 429
        raise TransportError(f"gateway {resp.status_code}: {resp.text[:200]}", retryable)

    async def status(self) -> dict:
        try:
            resp = await self._client.get("/status")
            return resp.json() if resp.status_code == 200 else {"error": resp.text[:200]}
        except httpx.HTTPError as exc:
            return {"error": f"gateway inacessível: {exc}"}

    async def qr_png(self) -> bytes | None:
        try:
            resp = await self._client.get("/qr")
        except httpx.HTTPError:
            return None
        return resp.content if resp.status_code == 200 else None

    async def check(self, phones: list[str]) -> list:
        resp = await self._client.post("/check", json={"phones": phones})
        return resp.json().get("result", []) if resp.status_code == 200 else []

    async def aclose(self) -> None:
        await self._client.aclose()


class FakeTransport:
    """Transporte de mentira para testes e para o simulador de terminal."""

    def __init__(self, printer=None):
        self.sent: list[Outgoing] = []
        self.fail = False
        self.printer = printer

    async def send(self, msg: Outgoing) -> str:
        if self.fail:
            raise TransportError("gateway desligado (simulação)")
        self.sent.append(msg)
        if self.printer:
            self.printer(msg)
        return f"fake-{uuid.uuid4().hex[:16]}"

    def texts_to(self, wa_id: str) -> list[str]:
        return [m.text or "" for m in self.sent if m.to == wa_id]

    def clear(self) -> None:
        self.sent.clear()


# --------------------------------------------------------------------------- fila de saída

def queue_text(session, wa_id: str, text: str) -> None:
    for part in split_message(text.strip()):
        session.add(OutboxMessage(wa_id=wa_id, kind="text", text=part))


def queue_document(session, wa_id: str, storage_path: str, filename: str, mime: str = "application/pdf",
                   caption: str | None = None) -> None:
    session.add(OutboxMessage(wa_id=wa_id, kind="document", storage_path=storage_path, filename=filename,
                              mime=mime, text=caption))


def _backoff(attempts: int) -> timedelta:
    return timedelta(seconds=min(1800, 10 * 2 ** min(attempts, 12)))


class OutboxSender:
    def __init__(self, db: Database, storage: Storage, transport: Transport, max_parallel: int = 4):
        self.db = db
        self.storage = storage
        self.transport = transport
        self.max_parallel = max_parallel
        self._wakeup = asyncio.Event()

    def notify(self) -> None:
        self._wakeup.set()

    async def run_forever(self, idle_seconds: float = 15.0) -> None:
        while True:
            try:
                await self.drain()
            except Exception:  # noqa: BLE001 — o laço de envio nunca pode morrer
                log.exception("erro no envio da fila")
            try:
                await asyncio.wait_for(self._wakeup.wait(), timeout=idle_seconds)
            except asyncio.TimeoutError:
                pass
            self._wakeup.clear()

    def _pending_chains(self) -> "OrderedDict[str, list[int]]":
        now = utcnow()
        chains: OrderedDict[str, list[int]] = OrderedDict()
        blocked: set[str] = set()
        with self.db.session() as s:
            rows = s.execute(
                select(OutboxMessage.id, OutboxMessage.wa_id, OutboxMessage.next_attempt_at)
                .where(OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None))
                .order_by(OutboxMessage.id)
            ).all()
        for msg_id, wa_id, next_at in rows:
            if wa_id in blocked:
                continue
            if wa_id not in chains and next_at and next_at > now:
                blocked.add(wa_id)  # a primeira mensagem da conversa ainda espera: mantém a ordem
                continue
            chains.setdefault(wa_id, []).append(msg_id)
        return chains

    async def drain(self) -> int:
        chains = self._pending_chains()
        if not chains:
            return 0
        sem = asyncio.Semaphore(self.max_parallel)

        async def run(ids: list[int]) -> int:
            async with sem:
                return await self._send_chain(ids)

        results = await asyncio.gather(*(run(ids) for ids in chains.values()))
        return sum(results)

    async def _send_chain(self, ids: list[int]) -> int:
        sent = 0
        for msg_id in ids:
            with self.db.session() as s:
                row = s.get(OutboxMessage, msg_id)
                if row is None or row.sent_at or row.failed_at:
                    continue
                out = Outgoing(to=row.wa_id, text=row.text)
                if row.kind == "document":
                    try:
                        out.document = self.storage.get(row.storage_path)
                    except Exception as exc:  # noqa: BLE001
                        row.failed_at, row.last_error = utcnow(), f"arquivo indisponível: {exc}"
                        continue
                    out.filename, out.mime = row.filename, row.mime
            try:
                gateway_id = await self.transport.send(out)
            except TransportError as exc:
                with self.db.session() as s:
                    row = s.get(OutboxMessage, msg_id)
                    row.attempts += 1
                    row.last_error = str(exc)[:500]
                    if not exc.retryable or row.attempts >= MAX_ATTEMPTS:
                        row.failed_at = utcnow()
                        log.error("mensagem %s descartada: %s", msg_id, exc)
                    else:
                        row.next_attempt_at = utcnow() + _backoff(row.attempts)
                if exc.retryable:
                    break  # preserva a ordem da conversa
                continue
            with self.db.session() as s:
                row = s.get(OutboxMessage, msg_id)
                row.sent_at = utcnow()
                row.gateway_id = gateway_id or None
                s.add(MessageLog(wa_message_id=gateway_id or None, wa_id=row.wa_id, direction="out",
                                 msg_type=row.kind, body=redact_cpf(row.text or row.filename or "")[:4000]))
            sent += 1
        return sent
