#!/usr/bin/env python3
"""Atualiza as cadeias de confiança usadas para validar assinaturas do contrato (``certs/trust``).

* ICP-Brasil: baixa o pacote oficial de ACs do ITI (acraiz.icpbrasil.gov.br) e grava ``icp-brasil.pem``.
* gov.br: a cadeia da assinatura gov.br é publicada na página oficial "Saiba como importar os certificados do
  gov.br no Adobe Acrobat Reader" (arquivo ``Cadeia_GovBr-der.p7b``). Baixe-a pelo navegador e passe o caminho em
  ``--govbr`` (aceita também uma URL).

Depois, confira as impressões digitais das raízes em ``certs/trust/RAIZES-SHA256.txt`` com as publicadas pelo ITI.

Uso (a partir de chatbot/):
    python scripts/fetch_trust_roots.py
    python scripts/fetch_trust_roots.py --govbr ~/Downloads/Cadeia_GovBr-der.p7b
"""
from __future__ import annotations

import argparse
import io
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from automine_bot.contracts.validation import _read_certs  # noqa: E402

ICP_URL = "http://acraiz.icpbrasil.gov.br/credenciadas/CertificadosAC-ICP-Brasil/ACcompactado.zip"
MAX_DOWNLOAD = 20 * 1024 * 1024


def fetch(src: str) -> bytes:
    if src.startswith(("http://", "https://")):
        with urllib.request.urlopen(src, timeout=60) as resp:  # noqa: S310 — URL oficial ou informada pelo operador
            data = resp.read(MAX_DOWNLOAD + 1)
        if len(data) > MAX_DOWNLOAD:
            raise SystemExit(f"download grande demais: {src}")
        return data
    return Path(src).expanduser().read_bytes()


def certs_from_zip(data: bytes) -> list:
    out = []
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        for info in zf.infolist():
            if info.is_dir() or info.file_size > 1024 * 1024:
                continue
            try:
                out += _read_certs(zf.read(info))
            except Exception as exc:  # noqa: BLE001
                print(f"  ignorado {info.filename}: {exc}")
    return out


def to_pem(certs: list) -> str:
    from asn1crypto import pem

    seen, parts = set(), []
    for c in certs:
        if c.sha256 in seen:
            continue
        seen.add(c.sha256)
        parts.append(f"# {c.subject.native.get('common_name', '')}\n" + pem.armor("CERTIFICATE", c.dump()).decode())
    return "".join(parts)


def main() -> int:
    ap = argparse.ArgumentParser(description="Atualiza certs/trust")
    ap.add_argument("--out", type=Path, default=ROOT / "certs" / "trust")
    ap.add_argument("--icp", default=ICP_URL, help="URL ou arquivo .zip com as ACs ICP-Brasil")
    ap.add_argument("--govbr", help="URL ou arquivo .p7b/.pem com a cadeia do gov.br")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    icp = certs_from_zip(fetch(args.icp))
    if not icp:
        print("nenhum certificado ICP-Brasil lido — nada alterado")
        return 1
    (args.out / "icp-brasil.pem").write_text(to_pem(icp))
    print(f"icp-brasil.pem: {len(icp)} certificados")

    if args.govbr:
        gov = _read_certs(fetch(args.govbr))
        if not gov:
            print("cadeia gov.br vazia — mantida a anterior")
        else:
            (args.out / "govbr.pem").write_text(to_pem(gov))
            print(f"govbr.pem: {len(gov)} certificados")

    from automine_bot.contracts.validation import load_trust

    roots, others = load_trust(args.out)
    lines = ["# Impressões digitais SHA-256 das raízes (confira com as publicadas pelo ITI)", ""]
    for r in sorted(roots, key=lambda c: c.subject.native.get("common_name", "")):
        until = r["tbs_certificate"]["validity"]["not_after"].native.date()
        lines.append(f"{r.sha256.hex()}  {r.subject.native.get('common_name')}  (até {until})")
    (args.out / "RAIZES-SHA256.txt").write_text("\n".join(lines) + "\n")
    print(f"raízes: {len(roots)} · intermediárias: {len(others)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
