"""Monitor externo do robô: se o servidor cair, o próprio robô não consegue avisar ninguém.

Um serviço gratuito de “dead man's switch” (por exemplo o Healthchecks.io, com 20 verificações no plano gratuito)
recebe um sinal a cada ``HEALTHCHECK_MINUTES``. Se os sinais param — VM desligada, bot travado, servidor sem
internet — o serviço avisa a equipe por e-mail ou outro canal configurado nele, de fora do servidor.

Quando o bot está vivo mas os clientes não estão sendo atendidos — WhatsApp desconectado, fila de envio parada (há
mensagem esperando há mais de 10 minutos e nada saiu nesse tempo) ou rotinas agendadas falhando —, o sinal vai para
``<url>/fail`` e o serviço avisa na hora. Problemas curtos, como a reconexão que o WhatsApp faz sozinho, têm 3 minutos
de tolerância. Um lote grande saindo devagar (o gateway envia no máximo 20 mensagens por minuto) não é fila parada.

O sinal leva só o estado técnico (ex.: “WhatsApp: desconectado”, número de mensagens, nome do erro); nunca o texto de
mensagens, números de telefone ou dados de clientes.
"""
from __future__ import annotations

import logging
import urllib.request
from datetime import timedelta

from sqlalchemy import func, select

from .models import OutboxMessage

log = logging.getLogger(__name__)
GRACE = timedelta(minutes=3)  # desconexão curta (o WhatsApp reconecta sozinho) não dispara alarme
STUCK = timedelta(minutes=10)  # mensagem na fila há mais tempo que isso = envio parado
TIMEOUT_SECONDS = 10
MAX_BODY = 1000  # bytes


def health(sv) -> tuple[bool, str]:
    """(saudável, descrição): WhatsApp conectado, fila de envio andando e rotinas rodando — o que o cliente sente."""
    problems = []
    if sv.state.get("whatsapp_ok") is False:
        problems.append(f"WhatsApp: {str(sv.state.get('gateway') or 'desconectado')[:150]}")
    limit = sv.now() - STUCK
    with sv.db.session() as s:
        waiting = s.scalar(select(func.count()).select_from(OutboxMessage).where(
            OutboxMessage.sent_at.is_(None), OutboxMessage.failed_at.is_(None), OutboxMessage.created_at < limit)) or 0
        last_sent = s.scalar(select(func.max(OutboxMessage.sent_at))) if waiting else None
    if waiting and (last_sent is None or last_sent < limit):
        problems.append(f"envio parado: {waiting} mensagem(ns) esperando há mais de "
                        f"{int(STUCK.total_seconds() // 60)} minutos, sem nenhum envio nesse tempo")
    if sv.state.get("tick_error"):
        problems.append(f"rotinas agendadas com erro ({sv.state['tick_error']}) — veja os logs do bot")
    return not problems, "; ".join(problems) or "ok"


def ping(url: str, healthy: bool, body: str) -> bool:
    target = url.rstrip("/") + ("" if healthy else "/fail")
    data = body.encode()[:MAX_BODY].decode(errors="ignore").encode()  # corta sem quebrar acento no meio
    request = urllib.request.Request(target, data=data, method="POST",
                                     headers={"User-Agent": "automine-bot", "Content-Type": "text/plain; charset=utf-8"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:  # noqa: S310 — URL da configuração
            return 200 <= response.status < 300
    except Exception as exc:  # noqa: BLE001 — monitor fora do ar não pode atrapalhar o robô
        log.warning("monitor externo não respondeu: %s", exc)
        return False


def heartbeat(sv, send=ping) -> str | None:
    """Chamado a cada ciclo do agendador. Sinaliza quando chega a hora ou quando a saúde muda.

    Devolve ``"ok"``/``"falha"`` quando sinalizou, ``"sem resposta"`` se o monitor não respondeu, ``None`` se não era hora.
    """
    url = sv.settings.healthcheck_url
    if not url:
        return None
    now, st = sv.now(), sv.state
    healthy, why = health(sv)
    if healthy:
        st.pop("unhealthy_since", None)
    else:
        since = st.setdefault("unhealthy_since", now)
        if now - since < GRACE:
            healthy, why = True, f"ok (em observação: {why})"
    last, last_ok = st.get("heartbeat_at"), st.get("heartbeat_ok")
    changed = last_ok is not None and last_ok != healthy
    if last is not None and not changed and now - last < timedelta(minutes=sv.settings.healthcheck_minutes):
        return None
    delivered = send(url, healthy, why)
    st["heartbeat_at"], st["heartbeat_ok"], st["heartbeat_note"] = now, healthy, why
    if not delivered:
        return "sem resposta"
    if not healthy:
        log.error("monitor externo avisado: %s", why)
    return "ok" if healthy else "falha"
