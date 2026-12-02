"""Assinatura opcional da Automine com certificado A1 (e-CNPJ, arquivo .pfx/.p12).

Sem certificado configurado, o contrato segue sem a assinatura da Automine: a proposta identificada por código e hash
já manifesta a vontade da intermediadora (cláusula de formação). Com ``SIGNING_P12_PATH`` definido, o PDF sai
pré-assinado — o cliente vê "assinado pela Automine, falta só você", o que costuma acelerar a assinatura.

A assinatura é de aprovação (não de certificação/DocMDP), então o gov.br aceita a assinatura do cliente depois.
"""
from __future__ import annotations

import io
import logging
import warnings
from pathlib import Path

log = logging.getLogger(__name__)

FIELD_NAME = "AssinaturaAutomine"


class SigningUnavailable(RuntimeError):
    pass


def load_signer(p12_path: Path | str, password: str | None):
    from pyhanko.sign import signers

    path = Path(p12_path)
    if not path.is_file():
        raise SigningUnavailable(f"certificado não encontrado: {path}")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        signer = signers.SimpleSigner.load_pkcs12(pfx_file=str(path), passphrase=password.encode() if password else None)
    if signer is None:
        raise SigningUnavailable("não foi possível abrir o certificado (senha incorreta?)")
    return signer


def sign_pdf(pdf: bytes, signer, *, reason: str, location: str, name: str | None = None,
             field_name: str = FIELD_NAME) -> bytes:
    """Acrescenta uma assinatura PAdES (incremental) ao PDF."""
    from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
    from pyhanko.sign import fields, signers

    meta = signers.PdfSignatureMetadata(
        field_name=field_name, reason=reason, location=location, name=name, md_algorithm="sha256",
        subfilter=fields.SigSeedSubFilter.PADES, certify=False)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        writer = IncrementalPdfFileWriter(io.BytesIO(pdf), strict=False)
        out = signers.sign_pdf(writer, meta, signer=signer)
    return out.getvalue()


def presign_contract(pdf: bytes, p12_path: Path | str | None, password: str | None, *, code: str,
                     location: str) -> tuple[bytes, bool]:
    """(pdf, assinado?) — devolve o PDF sem mudança se não houver certificado ou se a assinatura falhar."""
    if not p12_path:
        return pdf, False
    try:
        signer = load_signer(p12_path, password)
        return sign_pdf(pdf, signer, reason=f"Proposta de contrato {code} emitida pela Automine", location=location), True
    except Exception as exc:  # noqa: BLE001 — sem a assinatura da Automine o contrato continua válido
        log.error("pré-assinatura do contrato %s falhou: %s", code, exc)
        return pdf, False
