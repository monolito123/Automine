"""Validação local (e gratuita) do contrato assinado pelo gov.br ou com certificado ICP-Brasil.

O cliente assina o PDF em https://assinador.iti.br (conta gov.br nível prata ou ouro, sem custo) e devolve o
arquivo pelo WhatsApp. Aqui conferimos, sem chamar nenhum serviço externo:

1. **Integridade** — o arquivo não foi alterado depois de assinado (pyHanko confere o hash e a assinatura CMS).
2. **Confiança** — o certificado foi emitido pela AC do gov.br ou por uma AC ICP-Brasil (raízes em ``certs/trust``).
3. **Documento certo** — o PDF assinado contém o contrato enviado: o original é prefixo exato do arquivo assinado
   (assinatura incremental, o normal) ou, se o assinador regravou o arquivo, o texto é idêntico e o marcador
   ``AUTOMINE-CONTRATO:código:hash`` confere.
4. **Signatário** — quem assinou é o representante informado: CPF do certificado (CN ``NOME:CPF``, atributo
   serialNumber ou o campo ICP-Brasil 2.16.76.1.3.1) e, na falta do CPF, o nome.

O resultado tem três níveis: ``validada`` (pode ativar sozinho), ``revisar`` (vai para o administrador) e
``recusada`` (o cliente precisa reenviar). A política de ativação (``SIGNATURE_POLICY``) é aplicada por
:func:`decide`.
"""
from __future__ import annotations

import io
import logging
import re
import warnings
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

from ..util import normalize, only_digits, valid_cpf

log = logging.getLogger(__name__)

CERT_SUFFIXES = {".pem", ".crt", ".cer", ".der", ".p7b", ".p7c"}
OID_PF_DATA = "2.16.76.1.3.1"      # ICP-Brasil: nascimento (8) + CPF (11) + NIS (11) + RG (15) + órgão/UF
OID_PJ_CNPJ = "2.16.76.1.3.3"      # ICP-Brasil: CNPJ da pessoa jurídica (e-CNPJ)
GOVBR_ROOT_HINT = "governo federal do brasil"
NAME_STOPWORDS = {"da", "de", "do", "das", "dos", "e"}
MARKER_RE = re.compile(r"AUTOMINE-CONTRATO:([A-Z0-9-]+):([0-9a-f]{64})")

VALIDADA, REVISAR, RECUSADA = "validada", "revisar", "recusada"


# --------------------------------------------------------------------------- resultado

@dataclass
class SignatureInfo:
    field: str
    signer_name: str = ""
    signer_cpf: str | None = None
    signer_cnpj: str | None = None
    issuer: str = ""
    signed_at: datetime | None = None
    intact: bool = False
    valid: bool = False
    trusted: bool = False
    coverage: str = ""
    modification: str = ""
    govbr: bool = False
    error: str = ""
    covered_bytes: int = 0


@dataclass
class SignatureCheck:
    level: str
    reasons: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    signatures: list[SignatureInfo] = field(default_factory=list)
    client: SignatureInfo | None = None
    covers_original: bool = False
    coverage_method: str = ""
    cpf_matches: bool | None = None
    name_matches: bool = False

    @property
    def ok(self) -> bool:
        return self.level == VALIDADA

    @property
    def identity_ok(self) -> bool:
        return bool(self.cpf_matches) or (self.cpf_matches is None and self.name_matches)

    def summary(self) -> str:
        """Relatório curto para o administrador (WhatsApp)."""
        icon = {VALIDADA: "✅", REVISAR: "🟡", RECUSADA: "⛔"}[self.level]
        lines = [f"{icon} Assinatura: *{self.level.upper()}*"]
        c = self.client
        if c:
            from ..timeutil import fmt_datetime
            from ..util import mask_cpf

            lines.append(f"Signatário: {c.signer_name or '-'} · CPF {mask_cpf(c.signer_cpf) if c.signer_cpf else 'não informado no certificado'}")
            lines.append(f"Emissor: {c.issuer or '-'}{' (gov.br)' if c.govbr else ''}")
            lines.append(f"Assinado em: {fmt_datetime(c.signed_at)}")
            lines.append("Íntegro: " + ("sim" if c.intact else "NÃO") + " · Cadeia confiável: " + ("sim" if c.trusted else "não confirmada"))
        lines.append("Documento: " + ("é o contrato enviado" + (f" ({self.coverage_method})" if self.coverage_method else "")
                                       if self.covers_original else "NÃO corresponde ao contrato enviado"))
        lines += [f"• {r}" for r in self.reasons]
        lines += [f"· {n}" for n in self.notes]
        return "\n".join(lines)


# --------------------------------------------------------------------------- cadeias de confiança

def _read_certs(data: bytes) -> list:
    from asn1crypto import cms, pem, x509

    out = []
    blobs: list[tuple[str, bytes]] = []
    if pem.detect(data):
        blobs = [(kind, der) for kind, _, der in pem.unarmor(data, multiple=True)]
    else:
        blobs = [("", data)]
    for kind, der in blobs:
        if kind in ("PKCS7", "CMS") or (not kind and der[:1] == b"\x30" and _looks_like_pkcs7(der)):
            ci = cms.ContentInfo.load(der)
            for c in ci["content"]["certificates"] or []:
                out.append(c.chosen)
        elif kind in ("", "CERTIFICATE", "TRUSTED CERTIFICATE", "X509 CERTIFICATE"):
            out.append(x509.Certificate.load(der))
    return out


def _looks_like_pkcs7(der: bytes) -> bool:
    from asn1crypto import cms

    try:
        return cms.ContentInfo.load(der)["content_type"].native == "signed_data"
    except Exception:  # noqa: BLE001 — não é PKCS#7
        return False


def _dir_signature(trust_dir: Path) -> tuple:
    if not trust_dir.is_dir():
        return ()
    return tuple(sorted((f.name, f.stat().st_mtime_ns, f.stat().st_size)
                        for f in trust_dir.iterdir() if f.suffix.lower() in CERT_SUFFIXES))


def load_trust(trust_dir: Path | str) -> tuple[list, list]:
    """(raízes, intermediárias) lidas de ``trust_dir``. Autoassinados são raízes; o resto, intermediárias."""
    trust_dir = Path(trust_dir)
    return _load_trust_cached(str(trust_dir.resolve()), _dir_signature(trust_dir))


@lru_cache(maxsize=8)
def _load_trust_cached(path: str, _signature: tuple) -> tuple[list, list]:
    roots, others, seen = [], [], set()
    for f in sorted(Path(path).iterdir()) if Path(path).is_dir() else []:
        if f.suffix.lower() not in CERT_SUFFIXES:
            continue
        try:
            certs = _read_certs(f.read_bytes())
        except Exception as exc:  # noqa: BLE001
            log.warning("certificado ilegível em %s: %s", f.name, exc)
            continue
        for cert in certs:
            fp = cert.sha256
            if fp in seen:
                continue
            seen.add(fp)
            (roots if cert.self_signed in ("yes", "maybe") else others).append(cert)
    if not roots:
        log.warning("nenhuma raiz de confiança em %s — assinaturas irão para revisão manual", path)
    return roots, others


# --------------------------------------------------------------------------- identidade do signatário

def _subject_values(name) -> list[tuple[str, str]]:
    out = []
    for rdn in name.chosen:
        for attr in rdn:
            try:
                out.append((attr["type"].native, str(attr["value"].native)))
            except Exception:  # noqa: BLE001 — atributo com codificação incomum
                continue
    return out


def _other_names(cert) -> dict[str, str]:
    """Campos otherName do SubjectAltName (onde a ICP-Brasil guarda CPF e CNPJ)."""
    out: dict[str, str] = {}
    try:
        san = cert.subject_alt_name_value
    except Exception:  # noqa: BLE001
        return out
    for gn in san or []:
        if gn.name != "other_name":
            continue
        oid = gn.chosen["type_id"].dotted
        value = gn.chosen["value"]
        text = ""
        try:
            native = value.native
            text = native.decode("latin-1") if isinstance(native, bytes) else str(native)
        except Exception:  # noqa: BLE001
            text = value.dump().decode("latin-1", "replace")
        out[oid] = text
    return out


def cert_identity(cert) -> tuple[str, str | None, str | None]:
    """(nome, cpf, cnpj) a partir do certificado do signatário."""
    subject = _subject_values(cert.subject)
    cn = next((v for k, v in subject if k == "common_name"), "")
    name, cpf, cnpj = cn, None, None
    if ":" in cn:  # padrão ICP-Brasil: "NOME DO TITULAR:12345678909" (ou ":CNPJ" no e-CNPJ)
        head, _, tail = cn.rpartition(":")
        digits = only_digits(tail)
        if len(digits) == 11 and valid_cpf(digits):
            name, cpf = head.strip(), digits
        elif len(digits) == 14:
            name, cnpj = head.strip(), digits
    others = _other_names(cert)
    if not cpf and OID_PF_DATA in others:
        digits = only_digits(others[OID_PF_DATA])
        if len(digits) >= 19 and valid_cpf(digits[8:19]):
            cpf = digits[8:19]
    if not cnpj and OID_PJ_CNPJ in others:
        digits = only_digits(others[OID_PJ_CNPJ])
        cnpj = digits[:14] if len(digits) >= 14 else None
    if not cpf:
        for key, value in subject:
            if key in ("serial_number", "common_name", "organizational_unit_name"):
                for match in re.findall(r"(?<!\d)\d{11}(?!\d)", only_digits_keep_sep(value)):
                    if valid_cpf(match):
                        cpf = match
                        break
            if cpf:
                break
    return name.strip(), cpf, cnpj


def only_digits_keep_sep(value: str) -> str:
    """Remove pontuação de CPF (123.456.789-09 → 12345678909) mas mantém separação entre números."""
    return re.sub(r"(?<=\d)[.\-/](?=\d)", "", value)


def names_match(expected: str | None, actual: str | None) -> bool:
    """Nome do cadastro × nome do certificado (sem acento, ignorando 'da/de/dos')."""
    a = [w for w in normalize(expected).replace(".", " ").split() if w not in NAME_STOPWORDS]
    b = [w for w in normalize(actual).replace(".", " ").split() if w not in NAME_STOPWORDS]
    if not a or not b:
        return False
    if a == b:
        return True
    # primeiro e último nome iguais e todos os nomes informados presentes no certificado
    return a[0] == b[0] and a[-1] == b[-1] and set(a) <= set(b)


# --------------------------------------------------------------------------- validação

def _issuer_name(cert) -> str:
    try:
        return cert.issuer.native.get("common_name", "") or cert.issuer.human_friendly
    except Exception:  # noqa: BLE001
        return ""


def _signed_at(status, sig) -> datetime | None:
    ts = None
    try:
        tsv = status.timestamp_validity
        if tsv is not None and getattr(tsv, "intact", False):
            ts = tsv.timestamp
    except Exception:  # noqa: BLE001
        ts = None
    ts = ts or getattr(status, "signer_reported_dt", None) or getattr(sig, "self_reported_timestamp", None)
    if ts is not None and ts.tzinfo is not None:
        ts = ts.astimezone(timezone.utc).replace(tzinfo=None)
    return ts


def _inspect(sig, roots, others) -> SignatureInfo:
    from pyhanko.sign.validation import validate_pdf_signature
    from pyhanko_certvalidator import ValidationContext

    info = SignatureInfo(field=getattr(sig, "field_name", "") or "")
    try:
        br = list(sig.byte_range)
        info.covered_bytes = int(br[2]) + int(br[3])
    except Exception:  # noqa: BLE001
        info.covered_bytes = 0
    cert = None
    try:
        cert = sig.signer_cert
        info.signer_name, info.signer_cpf, info.signer_cnpj = cert_identity(cert)
        info.issuer = _issuer_name(cert)
    except Exception as exc:  # noqa: BLE001
        info.error = f"certificado ilegível: {exc}"
    try:
        vc = ValidationContext(trust_roots=roots, other_certs=others, allow_fetching=False,
                               revocation_mode="soft-fail")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            status = validate_pdf_signature(sig, signer_validation_context=vc)
        info.intact = bool(status.intact)
        info.valid = bool(status.valid)
        info.trusted = bool(status.trusted)
        info.coverage = getattr(status.coverage, "name", str(status.coverage))
        info.modification = getattr(status.modification_level, "name", str(status.modification_level or ""))
        info.signed_at = _signed_at(status, sig)
        path = getattr(status, "validation_path", None)
        chain_names = []
        if path is not None:
            try:
                chain_names = [normalize(c.subject.human_friendly) for c in path.iter_certs(include_root=True)]
            except Exception:  # noqa: BLE001
                chain_names = []
        info.govbr = any(GOVBR_ROOT_HINT in n for n in chain_names) or GOVBR_ROOT_HINT in normalize(info.issuer)
    except Exception as exc:  # noqa: BLE001 — assinatura malformada conta como não íntegra
        log.info("falha ao validar assinatura %s: %s", info.field, exc)
        info.error = info.error or f"assinatura ilegível: {exc}"
    return info


def _norm_text(text: str) -> str:
    return re.sub(r"\s+", " ", normalize(text)).strip()


def _metadata_marker(data: bytes) -> tuple[str, str] | None:
    m = MARKER_RE.search(data.decode("latin-1", "ignore"))
    return (m.group(1), m.group(2)) if m else None


def _same_contract_text(revision: bytes, original: bytes) -> bool:
    from ..documents.text import pdf_text

    a, b = _norm_text(pdf_text(revision)), _norm_text(pdf_text(original))
    return bool(a) and a == b


def validate_signed_contract(signed: bytes, original: bytes | None, *, expected_cpf: str | None = None,
                             expected_name: str | None = None, trust_dir: Path | str = "certs/trust",
                             contract_code: str | None = None, content_hash: str | None = None,
                             issued_at: datetime | None = None, automine_cnpj: str | None = None) -> SignatureCheck:
    """Confere o PDF devolvido pelo cliente. ``original`` é o PDF exatamente como foi enviado."""
    if not signed.lstrip()[:5].startswith(b"%PDF"):
        return SignatureCheck(RECUSADA, ["O arquivo enviado não é um PDF."])
    try:
        from pyhanko.pdf_utils.reader import PdfFileReader

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            reader = PdfFileReader(io.BytesIO(signed), strict=False)
            if reader.encrypted:
                return SignatureCheck(RECUSADA, ["O PDF está protegido por senha."])
            sigs = list(reader.embedded_signatures)
    except Exception as exc:  # noqa: BLE001
        return SignatureCheck(RECUSADA, [f"Não consegui ler o PDF ({exc.__class__.__name__})."])
    if not sigs:
        return SignatureCheck(RECUSADA, ["O PDF não tem assinatura digital. Assine pelo assinador.iti.br e envie o arquivo baixado."])

    roots, others = load_trust(trust_dir)
    infos = [_inspect(s, roots, others) for s in sigs]
    check = SignatureCheck(REVISAR, signatures=infos)

    # 1) qual assinatura é a do cliente: a do CPF esperado; senão a última que não é da Automine
    exp_cpf = only_digits(expected_cpf or "") or None
    auto_cnpj = only_digits(automine_cnpj or "") or None
    candidates = [i for i in infos if not (auto_cnpj and i.signer_cnpj == auto_cnpj) and i.field != "AssinaturaAutomine"]
    client = next((i for i in reversed(candidates) if exp_cpf and i.signer_cpf == exp_cpf), None)
    client = client or next((i for i in reversed(candidates) if names_match(expected_name, i.signer_name)), None)
    client = client or (candidates[-1] if candidates else infos[-1])
    check.client = client

    # 2) integridade
    if not client.intact:
        check.level = RECUSADA
        check.reasons.append("A assinatura não confere com o conteúdo: o arquivo foi alterado depois de assinado ou está corrompido.")
        if client.error:
            check.notes.append(client.error)
        return check

    # 3) o documento assinado é o contrato enviado?
    signed_revision = signed[:client.covered_bytes] if client.covered_bytes else signed
    if original:
        if signed.startswith(original) and client.covered_bytes >= len(original):
            check.covers_original, check.coverage_method = True, "assinatura incremental sobre o arquivo original"
        else:
            marker = _metadata_marker(signed_revision)
            marker_ok = marker is not None and (not contract_code or marker[0] == contract_code) and \
                (not content_hash or marker[1] == content_hash)
            if _same_contract_text(signed_revision, original):
                check.covers_original = True
                check.coverage_method = "texto idêntico" + (" e marcador do contrato conferido" if marker_ok else "")
                if not marker_ok:
                    check.notes.append("O assinador regravou o arquivo; o texto é idêntico ao contrato enviado.")
            else:
                check.level = RECUSADA
                check.reasons.append("O PDF assinado não é o contrato enviado (o conteúdo é diferente). Assine o arquivo original, sem editar.")
                return check
    else:
        marker = _metadata_marker(signed_revision)
        check.covers_original = bool(marker and (not contract_code or marker[0] == contract_code)
                                     and (not content_hash or marker[1] == content_hash))
        check.coverage_method = "marcador do contrato" if check.covers_original else ""
        if not check.covers_original:
            check.reasons.append("Não há o contrato original para comparar e o marcador do contrato não confere.")

    # 4) signatário
    if exp_cpf and client.signer_cpf:
        check.cpf_matches = client.signer_cpf == exp_cpf
        if not check.cpf_matches:
            check.reasons.append("Assinado com o CPF de outra pessoa, diferente do representante cadastrado.")
    else:
        check.cpf_matches = None
        if not client.signer_cpf:
            check.notes.append("O certificado não traz o CPF; conferido pelo nome.")
    check.name_matches = names_match(expected_name, client.signer_name)
    if check.cpf_matches is None and not check.name_matches:
        check.reasons.append("O nome no certificado não confere com o representante cadastrado.")

    # 5) cadeia de confiança, alterações posteriores e data
    if not client.trusted:
        check.reasons.append("Não foi possível confirmar a cadeia do certificado (gov.br/ICP-Brasil). Atualize certs/trust ou confira manualmente em validar.iti.gov.br.")
    if client.modification == "OTHER":
        check.reasons.append("O arquivo recebeu alterações depois da assinatura do cliente.")
    if issued_at and client.signed_at and client.signed_at < issued_at - timedelta(hours=1):
        check.reasons.append("A data da assinatura é anterior à emissão do contrato.")
    others_bad = [i for i in infos if i is not client and not i.intact]
    if others_bad:
        check.notes.append(f"{len(others_bad)} outra(s) assinatura(s) no arquivo não confere(m).")

    check.level = VALIDADA if (not check.reasons and check.covers_original and check.identity_ok and client.trusted) else REVISAR
    return check


def decide(check: SignatureCheck, policy: str) -> str:
    """Aplica ``SIGNATURE_POLICY`` → ``ativar`` | ``admin`` | ``recusar``.

    * ``manual``: nunca ativa sozinho; tudo vai para o administrador.
    * ``review`` (padrão): ativa só quando a validação é completa; o resto vai para o administrador.
    * ``auto``: ativa também quando só falta confirmar a cadeia (raízes desatualizadas), desde que o arquivo esteja
      íntegro, seja o contrato enviado e o signatário confira.
    """
    policy = (policy or "review").lower()
    if check.level == RECUSADA:
        return "recusar"
    if policy == "manual":
        return "admin"
    if check.level == VALIDADA:
        return "ativar"
    if policy == "auto" and check.client and check.client.intact and check.covers_original and check.identity_ok \
            and all("cadeia do certificado" in r for r in check.reasons):
        return "ativar"
    return "admin"
