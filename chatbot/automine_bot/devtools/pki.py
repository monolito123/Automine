"""Cadeia de certificados de TESTE (raiz → intermediária → titular), no formato da ICP-Brasil/gov.br.

Só para testes e para o simulador: nada aqui tem valor jurídico, e a raiz de teste só é aceita quando é colocada
de propósito numa pasta de confiança temporária.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID

NOW = datetime.now(timezone.utc)


@dataclass
class Issued:
    key: ec.EllipticCurvePrivateKey
    cert: x509.Certificate

    def pem(self) -> bytes:
        return self.cert.public_bytes(serialization.Encoding.PEM)


def _name(cn: str, org: str = "ICP-Brasil Teste") -> x509.Name:
    return x509.Name([
        x509.NameAttribute(NameOID.COUNTRY_NAME, "BR"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, org),
        x509.NameAttribute(NameOID.COMMON_NAME, cn),
    ])


def _octet_string(text: str) -> bytes:
    raw = text.encode("ascii")
    assert len(raw) < 128
    return b"\x04" + bytes([len(raw)]) + raw


def make_ca(cn: str, issuer: Issued | None = None) -> Issued:
    key = ec.generate_private_key(ec.SECP256R1())
    builder = (x509.CertificateBuilder()
               .subject_name(_name(cn))
               .issuer_name(issuer.cert.subject if issuer else _name(cn))
               .public_key(key.public_key())
               .serial_number(x509.random_serial_number())
               .not_valid_before(NOW - timedelta(days=30))
               .not_valid_after(NOW + timedelta(days=3650))
               .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
               .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=False, key_encipherment=False,
                                            data_encipherment=False, key_agreement=False, key_cert_sign=True,
                                            crl_sign=True, encipher_only=False, decipher_only=False), critical=True)
               .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False))
    if issuer:
        builder = builder.add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer.key.public_key()), critical=False)
    signing_key = issuer.key if issuer else key
    return Issued(key, builder.sign(signing_key, hashes.SHA256()))


def make_person(issuer: Issued, name: str, cpf: str, birth: str = "01011980", cn_with_cpf: bool = True,
                cnpj: str | None = None) -> Issued:
    key = ec.generate_private_key(ec.SECP256R1())
    cn = f"{name}:{cnpj or cpf}" if cn_with_cpf else name
    others = [x509.OtherName(x509.ObjectIdentifier("2.16.76.1.3.1"), _octet_string(birth + cpf + "0" * 11))]
    if cnpj:
        others.append(x509.OtherName(x509.ObjectIdentifier("2.16.76.1.3.3"), _octet_string(cnpj)))
    cert = (x509.CertificateBuilder()
            .subject_name(_name(cn))
            .issuer_name(issuer.cert.subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(NOW - timedelta(days=1))
            .not_valid_after(NOW + timedelta(days=365))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=True, key_encipherment=False,
                                         data_encipherment=False, key_agreement=False, key_cert_sign=False,
                                         crl_sign=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(x509.SubjectAlternativeName(others), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer.key.public_key()), critical=False)
            .sign(issuer.key, hashes.SHA256()))
    return Issued(key, cert)


def to_p12(person: Issued, chain: list[Issued], password: bytes = b"teste") -> bytes:
    return pkcs12.serialize_key_and_certificates(
        b"assinante", person.key, person.cert, [c.cert for c in chain],
        serialization.BestAvailableEncryption(password))


@dataclass
class DevPKI:
    root: Issued
    intermediate: Issued

    def trust_pem(self) -> bytes:
        return self.root.pem() + self.intermediate.pem()


def build_pki() -> DevPKI:
    root = make_ca("AC Raiz de Teste do Governo v1")
    inter = make_ca("AC Final de Teste v1", issuer=root)
    return DevPKI(root, inter)
