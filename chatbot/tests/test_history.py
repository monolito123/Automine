"""Histórico de mensagens: CPF guardado mascarado e texto das conversas apagado junto com as provas de comissão."""
from __future__ import annotations

from datetime import date

import pytest
from conftest import ADMIN, CLIENT_CPF, CLIENT_WA
from sqlalchemy import select
from test_after_termination import terminate
from test_flow import CNPJ_DIGITS, activate, onboard, q

from automine_bot.devtools.harness import Harness, texts_to
from automine_bot.models import AuditLog, Contact, MessageLog
from automine_bot.util import redact_cpf


@pytest.fixture
def h(settings) -> Harness:
    return Harness(settings)


def bodies(h: Harness, wa: str = CLIENT_WA) -> list[str | None]:
    return q(h, lambda s: list(s.scalars(select(MessageLog.body).where(MessageLog.wa_id == wa))))


@pytest.mark.parametrize("text,expected", [
    ("meu cpf é 529.982.247-25", "meu cpf é ***.982.247-**"), ("52998224725", "***.982.247-**"),
    ("CPF 123.456.789-00", "CPF 123.456.789-00"),  # inválido: não é CPF
    ("CNPJ 11.222.333/0001-81 e 11222333000181", "CNPJ 11.222.333/0001-81 e 11222333000181"),
    ("fone 5511988887777", "fone 5511988887777"), ("", ""), (None, None),
])
def test_redact_cpf_masks_only_valid_cpfs(text, expected):
    assert redact_cpf(text) == expected


def test_cpf_typed_in_the_signup_is_stored_masked(h):
    onboard(h)
    stored = "\n".join(b or "" for b in bodies(h))
    assert CLIENT_CPF not in stored and "***.982.247-**" in stored
    assert q(h, lambda s: s.scalar(select(Contact.cpf).where(Contact.wa_id == CLIENT_WA))) == CLIENT_CPF


def test_history_recorded_before_the_mask_is_fixed_once(h):
    q(h, lambda s: s.add(MessageLog(wa_message_id="antiga", wa_id=CLIENT_WA, direction="in", msg_type="text",
                                    body="meu cpf: 529.982.247-25")))
    h.run_days(date(2026, 12, 3))
    assert bodies(h) == ["meu cpf: ***.982.247-**"]


def test_history_text_leaves_with_the_commission_proofs(h, tmp_path):
    activate(h, tmp_path)
    terminate(h)
    assert "• texto do histórico de mensagens: " in texts_to(h.send(ADMIN, f"/guardar {CNPJ_DIGITS}"), ADMIN)
    before = bodies(h)
    assert before and all(before)

    h.goto(date(2031, 11, 25))
    h.tick()
    notice = texts_to(h.outbox(), ADMIN)
    assert f"Em 02/12/2031 saem {len(before)} mensagens (texto do histórico de mensagens)" in notice

    h.goto(date(2031, 12, 2))
    h.tick()
    after = bodies(h)
    assert len(after) == len(before) and not any(after)  # fica o registro de cada mensagem, sem o texto
    assert q(h, lambda s: s.scalar(select(AuditLog.details).where(AuditLog.action == "historico_eliminado")))[
        "quantidade"] == len(before)
