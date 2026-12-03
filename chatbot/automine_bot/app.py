"""Servidor do bot (FastAPI): recebe os eventos do gateway, entrega a fila de saída e roda as rotinas.

Escuta só na rede interna (127.0.0.1 ou a rede do Docker); o gateway Baileys é quem fala com o WhatsApp.
Rodar: ``python -m automine_bot`` (ou ``uvicorn automine_bot.app:app``).
"""
from __future__ import annotations

import asyncio
import hmac
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy import func, select

from .bot.context import Services, build_services
from .bot.jobs import tick
from .bot.router import GATEWAY_STATUS, handle_event
from .config import Settings, load_settings
from .heartbeat import heartbeat
from .models import OutboxMessage
from .transport import GatewayTransport, OutboxSender, Transport
from .util import only_digits

log = logging.getLogger("automine")
TICK_SECONDS = 30


class Dispatcher:
    """Uma fila por conversa: mensagens do mesmo número em ordem, números diferentes em paralelo (com limite)."""

    def __init__(self, sv: Services, max_parallel: int = 3):
        self.sv = sv
        self.queues: dict[str, asyncio.Queue] = {}
        self.sem = asyncio.Semaphore(max_parallel)
        self.tasks: set[asyncio.Task] = set()

    def submit(self, payload: dict) -> None:
        key = str(payload.get("from") or "_")
        queue = self.queues.get(key)
        if queue is None:
            queue = self.queues[key] = asyncio.Queue()
            task = asyncio.create_task(self._worker(key, queue))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        queue.put_nowait(payload)

    async def _worker(self, key: str, queue: asyncio.Queue) -> None:
        try:
            while True:
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=60)
                except asyncio.TimeoutError:
                    if queue.empty():
                        return
                    continue
                async with self.sem:
                    try:
                        await asyncio.to_thread(handle_event, self.sv, payload)
                    except Exception:  # noqa: BLE001
                        log.exception("falha ao tratar evento de %s", key)
        finally:
            self.queues.pop(key, None)

    async def idle(self) -> None:
        """Espera as filas esvaziarem (testes e desligamento)."""
        while any(not q.empty() for q in self.queues.values()) or self.tasks:
            if all(q.empty() for q in self.queues.values()):
                for task in list(self.tasks):
                    task.cancel()
                await asyncio.gather(*self.tasks, return_exceptions=True)
                return
            await asyncio.sleep(0.05)


async def _refresh_gateway(sv: Services, gw: Transport) -> None:
    """Situação do WhatsApp para o /status da equipe e o /health (o gateway pode subir depois do bot)."""
    if not isinstance(gw, GatewayTransport):
        return
    status = await gw.status()
    if status.get("me"):
        sv.state["me"] = only_digits(str(status["me"]))
    sv.state["whatsapp_ok"] = bool(status.get("connected"))
    if status.get("connected"):
        sv.state["gateway"] = GATEWAY_STATUS["open"]
    elif status.get("logged_out"):
        sv.state["gateway"] = GATEWAY_STATUS["logged_out"]
    else:
        sv.state["gateway"] = f"aguardando conexão ({status.get('error') or 'pareie pelo QR code do gateway'})"


async def _scheduler(sv: Services, gw: Transport) -> None:
    while True:
        try:
            await _refresh_gateway(sv, gw)
            await asyncio.to_thread(tick, sv)
            sv.state.pop("tick_error", None)
        except Exception as exc:  # noqa: BLE001 — o agendador nunca pode morrer
            log.exception("erro nas rotinas agendadas")
            sv.state["tick_error"] = type(exc).__name__  # só o nome: a mensagem pode ter dados de cliente
        try:
            await asyncio.to_thread(heartbeat, sv)  # depois das rotinas: só sinaliza “vivo” se o ciclo rodou
        except Exception:  # noqa: BLE001
            log.exception("erro no sinal do monitor externo")
        await asyncio.sleep(TICK_SECONDS)


def create_app(settings: Settings | None = None, transport: Transport | None = None, run_background: bool = True) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        cfg = settings or load_settings()
        sv = build_services(cfg)
        gw = transport or GatewayTransport(cfg.gateway_url, cfg.gateway_token)
        sender = OutboxSender(sv.db, sv.storage, gw)
        loop = asyncio.get_running_loop()
        sv.on_outbox = lambda: loop.call_soon_threadsafe(sender.notify)
        await _refresh_gateway(sv, gw)
        app.state.sv, app.state.sender, app.state.dispatcher = sv, sender, Dispatcher(sv)
        tasks = [asyncio.create_task(sender.run_forever()), asyncio.create_task(_scheduler(sv, gw))] if run_background else []
        if not cfg.gateway_token:
            log.error("GATEWAY_TOKEN vazio: o bot vai recusar os eventos do gateway (rode scripts/setup.sh)")
        log.info("Automine bot no ar (admins: %s, IA paga: %s)", ", ".join(cfg.admin_numbers) or "conversa 'comigo'",
                 "ligada" if cfg.llm_enabled else "desligada")
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if isinstance(gw, GatewayTransport):
                await gw.aclose()

    app = FastAPI(title="Automine Bot", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.post("/internal/whatsapp/inbound")
    async def inbound(request: Request):
        sv: Services = request.app.state.sv
        token = request.headers.get("x-gateway-token", "")
        expected = sv.settings.gateway_token
        if not expected or not hmac.compare_digest(token.encode(), expected.encode()):
            return JSONResponse({"error": "token inválido"}, status_code=401)
        try:
            payload = await request.json()
        except ValueError:
            return JSONResponse({"error": "JSON inválido"}, status_code=400)
        if not isinstance(payload, dict):
            return JSONResponse({"error": "JSON inválido"}, status_code=400)
        request.app.state.dispatcher.submit(payload)
        return JSONResponse({"ok": True}, status_code=202)

    @app.get("/health")
    async def health(request: Request):
        sv: Services = request.app.state.sv

        def pending() -> int:
            with sv.db.session() as s:
                return s.scalar(select(func.count()).select_from(OutboxMessage).where(
                    OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None))) or 0

        return {"ok": True, "gateway": sv.state.get("gateway"), "fila_envio": await asyncio.to_thread(pending)}

    return app


app = create_app()
