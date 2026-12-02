#!/usr/bin/env python3
"""Gera a versão interativa do contrato para o site: ``<site>/contrato/index.html`` e o PDF de modelo.

Uso (a partir de chatbot/):
    python scripts/build_contract_page.py            # escreve em ../contrato/
    python scripts/build_contract_page.py --out /tmp/contrato

Não publica nada: para colocar no ar, rode ``tools/deploy_cloudflare.py`` na raiz do site.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from automine_bot.config import load_settings  # noqa: E402
from automine_bot.contracts.page import PDF_NAME, example_contract_pdf, render_contract_page  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=ROOT.parent / "contrato", help="pasta de saída")
    parser.add_argument("--sem-pdf", action="store_true", help="não gera o PDF de modelo")
    args = parser.parse_args()

    settings = load_settings()
    args.out.mkdir(parents=True, exist_ok=True)
    pdf_name = None if args.sem_pdf else PDF_NAME
    html = render_contract_page(settings, pdf_name=pdf_name)
    (args.out / "index.html").write_text(html, encoding="utf-8")
    print(f"página: {args.out / 'index.html'} ({len(html) // 1024} KB)")
    if pdf_name:
        pdf = example_contract_pdf(settings)
        (args.out / pdf_name).write_bytes(pdf)
        print(f"modelo: {args.out / pdf_name} ({len(pdf) // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
