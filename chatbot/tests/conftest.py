"""Fixtures comuns: banco SQLite temporário, configurações de teste e um contrato real em PDF."""
from __future__ import annotations

import os
import sys
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("APP_ENV", "test")

from automine_bot.config import Company, Settings  # noqa: E402
from automine_bot.db import Database  # noqa: E402
from automine_bot.models import Client, Contact  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"
ADMIN = "5511900000001"
CLIENT_WA = "5511988887777"
CLIENT_CPF = "52998224725"  # CPF válido de exemplo (gerado, não pertence a ninguém)
CLIENT_CNPJ = "11222333000181"


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    from cryptography.fernet import Fernet

    return Settings(
        env="test", data_dir=tmp_path / "data", gateway_token="tok-teste", admin_numbers=(ADMIN,),
        storage_key=Fernet.generate_key().decode(), trust_dir=tmp_path / "trust",
        company=Company(cnpj="45723174000110", representante_nome="Maria Automine", pix_chave="vendas@automine.com.br",
                        endereco="Av. Paulista, 1000 — São Paulo/SP"),
    )


@pytest.fixture
def db(settings: Settings) -> Database:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    database = Database(settings.sqlalchemy_url)
    database.create_all()
    return database


def sample_client() -> tuple[Client, Contact]:
    client = Client(cnpj=CLIENT_CNPJ, razao_social="PADARIA PAO QUENTE LTDA", nome_fantasia="Pão Quente",
                    regime="simples", plan="prata", commission_mode="plano", municipio="São Paulo", uf="SP",
                    endereco="Rua das Flores, 10 — São Paulo/SP", fronts=[], profile={}, company_data={})
    contact = Contact(wa_id=CLIENT_WA, name="Fulano de Tal", cpf=CLIENT_CPF, email="fulano@exemplo.com.br",
                      state="novo", state_data={})
    contact.client = client
    return client, contact


@pytest.fixture(scope="session")
def contract_pdf() -> tuple[bytes, dict]:
    """Contrato v2 renderizado de verdade (WeasyPrint) — uma vez por sessão de testes."""
    from automine_bot.contracts.render import build_terms, render_contract_pdf

    client, contact = sample_client()
    s = Settings(company=Company(cnpj="45723174000110", representante_nome="Maria Automine"))
    terms = build_terms(s, client, contact, "AM-2026-000001", date(2026, 12, 2))
    return render_contract_pdf(terms), terms
