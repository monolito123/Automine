"""Monitor externo: sinal periódico, tolerância a quedas curtas e /fail quando o cliente deixa de ser atendido."""
from __future__ import annotations

import asyncio
import dataclasses
from datetime import timedelta

import pytest
from conftest import ADMIN, CLIENT_WA

from automine_bot import heartbeat as hb
from automine_bot.app import _refresh_gateway
from automine_bot.bot.router import GATEWAY_STATUS, handle_event
from automine_bot.config import _healthcheck_url
from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import OutboxMessage
from automine_bot.transport import GatewayTransport

URL = "https://hc-ping.com/0f6c1c2e-0000-4000-8000-000000000000"
LOGGED_OUT = f"WhatsApp: {GATEWAY_STATUS['logged_out']}"


@pytest.fixture
def h(settings) -> Harness:
    harness = Harness(dataclasses.replace(settings, healthcheck_url=URL))
    harness.sv.state["whatsapp_ok"] = True
    return harness


class Monitor:
    """Faz o papel do Healthchecks.io: guarda os sinais recebidos."""

    def __init__(self, answers: bool = True):
        self.calls: list[tuple[bool, str]] = []
        self.answers = answers

    def __call__(self, url: str, healthy: bool, body: str) -> bool:
        assert url == URL
        self.calls.append((healthy, body))
        return self.answers


def beat(h: Harness, monitor: Monitor, **delta) -> str | None:
    h.advance(**delta)
    return hb.heartbeat(h.sv, send=monitor)


def disconnect(h: Harness) -> None:
    h.sv.state["whatsapp_ok"] = False
    h.sv.state["gateway"] = GATEWAY_STATUS["logged_out"]


def queued(h: Harness, minutes_ago: float, **fields) -> None:
    with h.sv.db.session() as s:
        s.add(OutboxMessage(wa_id=CLIENT_WA, kind="text", text="Olá, Padaria Pão Quente: sua fatura de R$ 112,05",
                            created_at=h.now - timedelta(minutes=minutes_ago), **fields))


def test_off_without_url(settings):
    monitor = Monitor()
    assert hb.heartbeat(Harness(settings).sv, send=monitor) is None
    assert monitor.calls == []


def test_pings_on_schedule_and_the_status_shows_it(h):
    monitor = Monitor()
    assert "Monitor externo: ligado, primeiro sinal no próximo ciclo" in texts_to(h.send(ADMIN, "/status"), ADMIN)
    assert beat(h, monitor) == "ok" and monitor.calls == [(True, "ok")]
    assert beat(h, monitor, seconds=30) is None  # o agendador roda a cada 30 s; o sinal, a cada 5 min
    assert beat(h, monitor, minutes=4) is None
    assert beat(h, monitor, seconds=30) == "ok" and len(monitor.calls) == 2
    assert "Monitor externo: último sinal 02/12/2026 10:05 (ok)" in texts_to(h.send(ADMIN, "/status"), ADMIN)


def test_short_disconnection_is_tolerated(h):
    monitor = Monitor()
    beat(h, monitor)
    disconnect(h)
    assert beat(h, monitor, minutes=2) is None  # reconexão curta: ninguém é acordado
    h.sv.state["whatsapp_ok"] = True
    assert beat(h, monitor, minutes=2) is None
    disconnect(h)
    assert beat(h, monitor, minutes=1, seconds=30) == "ok"  # hora do sinal, ainda na tolerância: segue “ok”
    assert monitor.calls[-1] == (True, f"ok (em observação: {LOGGED_OUT})")


def test_long_disconnection_fails_at_once_and_recovers_at_once(h):
    monitor = Monitor()
    beat(h, monitor)
    disconnect(h)
    assert beat(h, monitor, seconds=30) is None  # o ciclo seguinte percebe a queda
    assert beat(h, monitor, minutes=3) == "falha"  # 3 min depois: avisa sem esperar a hora do sinal
    assert monitor.calls[-1] == (False, LOGGED_OUT)
    assert f"Monitor externo: último sinal 02/12/2026 10:03 (falha: {LOGGED_OUT})" in texts_to(
        h.send(ADMIN, "/status"), ADMIN)
    assert beat(h, monitor, seconds=30) is None
    assert beat(h, monitor, minutes=5) == "falha"  # continua avisando enquanto não resolve
    h.sv.state["whatsapp_ok"] = True
    assert beat(h, monitor, seconds=30) == "ok"  # voltou: o serviço fecha o alerta na hora
    assert [ok for ok, _ in monitor.calls] == [True, False, False, True]


def test_stuck_queue_but_not_a_slow_batch(h):
    queued(h, minutes_ago=8)
    assert hb.health(h.sv) == (True, "ok")  # 8 min ainda é espera normal
    queued(h, minutes_ago=12)
    queued(h, minutes_ago=30, failed_at=h.now - timedelta(minutes=1))  # descartada: não conta
    healthy, why = hb.health(h.sv)
    assert not healthy and why == "envio parado: 1 mensagem(ns) esperando há mais de 10 minutos, sem nenhum envio nesse tempo"
    assert CLIENT_WA not in why and "Padaria" not in why and "112" not in why  # nada de dado de cliente no sinal
    queued(h, minutes_ago=15, sent_at=h.now - timedelta(minutes=1))
    assert hb.health(h.sv) == (True, "ok")  # um lote grande saindo a 20 por minuto: a fila anda


def test_scheduler_errors_count_after_the_grace(h):
    monitor = Monitor()
    beat(h, monitor)
    h.sv.state["tick_error"] = "OperationalError"
    assert beat(h, monitor, minutes=1) is None
    assert beat(h, monitor, minutes=3) == "falha"
    assert monitor.calls[-1] == (False, "rotinas agendadas com erro (OperationalError) — veja os logs do bot")


def test_unreachable_monitor_does_not_retry_every_cycle(h):
    monitor = Monitor(answers=False)
    assert beat(h, monitor) == "sem resposta"
    assert beat(h, monitor, seconds=30) is None
    assert beat(h, monitor, minutes=5) == "sem resposta" and len(monitor.calls) == 2


def test_ping_request(monkeypatch):
    seen = {}

    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(request, timeout):
        seen.update(url=request.full_url, method=request.get_method(), data=request.data, timeout=timeout,
                    agent=request.get_header("User-agent"))
        return Response()

    monkeypatch.setattr(hb.urllib.request, "urlopen", fake_urlopen)
    assert hb.ping(URL + "/", False, "ã" * 900) is True
    assert seen["url"] == URL + "/fail" and seen["method"] == "POST" and seen["timeout"] == hb.TIMEOUT_SECONDS
    assert seen["agent"] == "automine-bot"  # nada que identifique a empresa ou a pessoa
    assert len(seen["data"]) == 1000 and seen["data"].decode() == "ã" * 500
    assert hb.ping(URL, True, "ok") is True and seen["url"] == URL

    def offline(request, timeout):
        raise OSError("rede fora do ar")

    monkeypatch.setattr(hb.urllib.request, "urlopen", offline)
    assert hb.ping(URL, True, "ok") is False  # monitor fora do ar não derruba o robô


def test_gateway_state_feeds_the_monitor(h):
    class Gateway(GatewayTransport):
        def __init__(self, answer: dict):
            self.answer = answer

        async def status(self) -> dict:
            return self.answer

    asyncio.run(_refresh_gateway(h.sv, Gateway({"error": "gateway inacessível: conexão recusada"})))
    assert h.sv.state["whatsapp_ok"] is False
    assert hb.health(h.sv) == (False, "WhatsApp: aguardando conexão (gateway inacessível: conexão recusada)")
    asyncio.run(_refresh_gateway(h.sv, Gateway({"connected": True, "me": "5511900000009"})))
    assert h.sv.state["whatsapp_ok"] is True and hb.health(h.sv) == (True, "ok")
    handle_event(h.sv, {"event": "connection", "status": "close"})  # aviso que o gateway manda na hora da queda
    assert hb.health(h.sv) == (False, "WhatsApp: close")
    handle_event(h.sv, {"event": "connection", "status": "open"})
    assert hb.health(h.sv) == (True, "ok")


def test_invalid_monitor_url_is_ignored_not_fatal(settings, caplog):
    assert _healthcheck_url("") == ""
    assert _healthcheck_url(f"  {URL} ") == URL
    assert _healthcheck_url("http://hc-ping.com/abc") == ""  # o robô sobe; o monitor fica desligado
    assert "HEALTHCHECK_URL ignorada: precisa começar com https://" in caplog.text
    assert "Monitor externo: desligado" in texts_to(Harness(settings).send(ADMIN, "/status"), ADMIN)
