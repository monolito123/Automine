"""Validação da assinatura do contrato com uma cadeia de certificados de teste (sem rede, sem custo)."""
from __future__ import annotations

from pathlib import Path

import pytest
from conftest import CLIENT_CPF
from automine_bot.devtools.pki import build_pki, make_person, to_p12

from automine_bot.contracts import signing
from automine_bot.contracts.validation import (
    RECUSADA,
    REVISAR,
    VALIDADA,
    cert_identity,
    decide,
    names_match,
    validate_signed_contract,
)


@pytest.fixture(scope="module")
def pki():
    return build_pki()


@pytest.fixture
def trust(tmp_path: Path, pki) -> Path:
    d = tmp_path / "trust"
    d.mkdir()
    (d / "teste.pem").write_bytes(pki.trust_pem())
    return d


def _signer(tmp_path: Path, pki, name="FULANO DE TAL", cpf=CLIENT_CPF, cnpj=None, cn_with_cpf=True):
    person = make_person(pki.intermediate, name, cpf, cnpj=cnpj, cn_with_cpf=cn_with_cpf)
    p12 = tmp_path / f"{cpf}-{cnpj or 'pf'}.p12"
    p12.write_bytes(to_p12(person, [pki.intermediate, pki.root]))
    return signing.load_signer(p12, "teste")


def _client_sign(pdf: bytes, signer) -> bytes:
    return signing.sign_pdf(pdf, signer, reason="Assinado pelo gov.br (teste)", location="Brasil", field_name="Signature1")


def test_valid_signature_is_validated(tmp_path, pki, trust, contract_pdf):
    original, terms = contract_pdf
    signed = _client_sign(original, _signer(tmp_path, pki))
    check = validate_signed_contract(signed, original, expected_cpf=CLIENT_CPF, expected_name="Fulano de Tal",
                                     trust_dir=trust, contract_code=terms["codigo"], content_hash=terms["hash"])
    assert check.level == VALIDADA, check.summary()
    assert check.client.signer_cpf == CLIENT_CPF and check.cpf_matches
    assert check.covers_original and "incremental" in check.coverage_method
    assert decide(check, "review") == "ativar"
    assert decide(check, "manual") == "admin"


def test_other_person_goes_to_review(tmp_path, pki, trust, contract_pdf):
    original, _ = contract_pdf
    signed = _client_sign(original, _signer(tmp_path, pki, name="BELTRANO SILVA", cpf="11144477735"))
    check = validate_signed_contract(signed, original, expected_cpf=CLIENT_CPF, expected_name="Fulano de Tal", trust_dir=trust)
    assert check.level == REVISAR
    assert check.cpf_matches is False
    assert decide(check, "auto") == "admin"


def test_tampered_file_is_refused(tmp_path, pki, trust, contract_pdf):
    original, _ = contract_pdf
    signed = bytearray(_client_sign(original, _signer(tmp_path, pki)))
    idx = signed.find(b"/Producer")
    assert idx > 0
    signed[idx + 1] = ord("Q")  # altera um byte coberto pela assinatura
    check = validate_signed_contract(bytes(signed), original, expected_cpf=CLIENT_CPF, trust_dir=trust)
    assert check.level == RECUSADA
    assert decide(check, "auto") == "recusar"


def test_other_document_is_refused(tmp_path, pki, trust, contract_pdf):
    from automine_bot.contracts.render import html_to_pdf

    original, _ = contract_pdf
    other = html_to_pdf("<html><body><h1>Outro documento</h1><p>Não é o contrato.</p></body></html>")
    signed = _client_sign(other, _signer(tmp_path, pki))
    check = validate_signed_contract(signed, original, expected_cpf=CLIENT_CPF, trust_dir=trust)
    assert check.level == RECUSADA
    assert not check.covers_original


def test_untrusted_chain_needs_review_unless_auto(tmp_path, pki, contract_pdf):
    original, _ = contract_pdf
    empty = tmp_path / "vazio"
    empty.mkdir()
    signed = _client_sign(original, _signer(tmp_path, pki))
    check = validate_signed_contract(signed, original, expected_cpf=CLIENT_CPF, expected_name="Fulano de Tal", trust_dir=empty)
    assert check.level == REVISAR and not check.client.trusted
    assert decide(check, "review") == "admin"
    assert decide(check, "auto") == "ativar"


def test_unsigned_pdf_and_non_pdf_are_refused(trust, contract_pdf):
    original, _ = contract_pdf
    assert validate_signed_contract(original, original, trust_dir=trust).level == RECUSADA
    assert validate_signed_contract(b"GIF89a....", original, trust_dir=trust).level == RECUSADA


def test_automine_presign_then_client(tmp_path, pki, trust, contract_pdf):
    original, _ = contract_pdf
    automine = make_person(pki.intermediate, "AUTOMINE GESTAO DE RECURSOS LTDA", "39053344705", cnpj="45723174000110")
    p12 = tmp_path / "automine.p12"
    p12.write_bytes(to_p12(automine, [pki.intermediate, pki.root]))
    presigned, ok = signing.presign_contract(original, p12, "teste", code="AM-2026-000001", location="São Paulo/SP")
    assert ok and presigned.startswith(original)
    signed = _client_sign(presigned, _signer(tmp_path, pki))
    check = validate_signed_contract(signed, presigned, expected_cpf=CLIENT_CPF, expected_name="Fulano de Tal",
                                     trust_dir=trust, automine_cnpj="45723174000110")
    assert check.level == VALIDADA, check.summary()
    assert len(check.signatures) == 2
    assert check.client.signer_cpf == CLIENT_CPF


def test_presign_without_certificate_is_noop(contract_pdf):
    original, _ = contract_pdf
    assert signing.presign_contract(original, "", None, code="X", location="SP") == (original, False)
    assert signing.presign_contract(original, "/nao/existe.p12", "x", code="X", location="SP") == (original, False)


def test_identity_from_san_when_cn_has_no_cpf(pki):
    person = make_person(pki.intermediate, "FULANO DE TAL", CLIENT_CPF, cn_with_cpf=False)
    from asn1crypto import x509 as asn1x509
    from cryptography.hazmat.primitives import serialization

    cert = asn1x509.Certificate.load(person.cert.public_bytes(serialization.Encoding.DER))
    name, cpf, cnpj = cert_identity(cert)
    assert name == "FULANO DE TAL" and cpf == CLIENT_CPF and cnpj is None


def test_names_match():
    assert names_match("Fulano de Tal", "FULANO DE TAL")
    assert names_match("José da Silva", "JOSE CARLOS DA SILVA")
    assert not names_match("José da Silva", "JOAO DA SILVA")
    assert not names_match("", "JOAO")


def test_real_trust_bundle_loads():
    from automine_bot.contracts.validation import load_trust

    roots, others = load_trust(Path(__file__).resolve().parent.parent / "certs" / "trust")
    names = [r.subject.native.get("common_name", "") for r in roots]
    assert any("Governo Federal do Brasil" in n for n in names)
    assert any("Raiz Brasileira v12" in n for n in names)
    assert len(others) > 100
