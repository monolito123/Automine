#!/usr/bin/env python3
"""Simulador de terminal: converse com o robô da Automine como cliente e como administrador.

Tudo roda na sua máquina: sem WhatsApp, sem servidor, sem IA paga e sem consulta externa de CNPJ (dados fictícios).
O contrato pode ser "assinado" com um certificado gov.br de TESTE (sem valor jurídico) para ver a liberação do acesso.

    python scripts/simulate.py                 # base temporária, relógio de hoje
    python scripts/simulate.py --dados ./sim   # guarda a base entre execuções
    python scripts/simulate.py --data 2026-12-02

Comandos (o resto do que você digitar vai como mensagem do cliente):
    :admin <texto>              fala como administrador, ex.: :admin /status
    :arquivo <caminho> [legenda] envia um arquivo (PDF, foto, CSV, XLSX, XML, OFX, ZIP)
    :assinar                    assina (gov.br de teste) o último contrato recebido e envia
    :tick [segundos]            avança o relógio (padrão 60 s) e roda as rotinas — dispara a análise
    :dia AAAA-MM-DD             avança dia a dia até a data rodando as rotinas (lembretes, bloqueio, faturas)
    :cliente <telefone>         troca o número do cliente (ex.: para testar um segundo número)
    :hora                       mostra a data e hora simuladas
    :sair
"""
from __future__ import annotations

import argparse
import shlex
import sys
import tempfile
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from automine_bot.config import Company, Settings, load_settings  # noqa: E402
from automine_bot.devtools.harness import Harness, Sent  # noqa: E402
from automine_bot.timeutil import fmt_datetime  # noqa: E402

ADMIN = "5511900000001"
CLIENT = "5511988887777"


def build(args) -> tuple[Harness, Path]:
    base = Path(args.dados) if args.dados else Path(tempfile.mkdtemp(prefix="automine-sim-"))
    base.mkdir(parents=True, exist_ok=True)
    env = load_settings()
    company = env.company if env.company.cnpj else Company(cnpj="45723174000110", pix_chave="vendas@automine.com.br",
                                                           representante_nome="Equipe Automine (simulação)")
    settings = Settings(env="sim", data_dir=base / "data", gateway_token="simulador", admin_numbers=(ADMIN,),
                        trust_dir=base / "trust", company=company, ocr_enabled=True, llm_enabled=False,
                        analysis_debounce_seconds=args.espera)
    start = datetime.fromisoformat(args.data).replace(hour=13) if args.data else \
        datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    h = Harness(settings, start=start)
    if args.cnpj_online:
        from automine_bot.cnpj_lookup import lookup_cnpj

        h.sv.lookup_cnpj = lookup_cnpj
    out = base / "recebidos"
    out.mkdir(exist_ok=True)
    return h, out


def show(h: Harness, msgs: list[Sent], out_dir: Path, client: str, last_contract: dict) -> None:
    for m in msgs:
        who = "cliente" if m.to == client else ("admin" if m.to == ADMIN else m.to)
        if m.is_file:
            path = out_dir / m.filename
            path.write_bytes(h.file_bytes(m))
            print(f"\033[36m🤖 → {who}: 📎 {m.filename}\033[0m  (salvo em {path})" + (f"\n   {m.text}" if m.text else ""))
            if m.filename.startswith("Contrato-Automine-") and m.to == client:
                last_contract["pdf"] = path
        else:
            color = "\033[32m" if m.to == client else "\033[33m"
            body = (m.text or "").replace("\n", "\n   ")
            print(f"{color}🤖 → {who}:\033[0m {body}")
        print()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dados", help="pasta para guardar a base entre execuções (padrão: temporária)")
    parser.add_argument("--data", help="data inicial simulada AAAA-MM-DD (padrão: hoje)")
    parser.add_argument("--espera", type=int, default=5, help="segundos sem novos arquivos antes de analisar (padrão 5)")
    parser.add_argument("--cnpj-online", action="store_true", help="consultar o CNPJ de verdade (BrasilAPI, gratuita)")
    args = parser.parse_args()
    h, out_dir = build(args)
    client = CLIENT
    last_contract: dict = {}
    print(__doc__.split("Comandos")[0].strip().splitlines()[0])
    print(f"Base: {h.sv.settings.data_dir.parent} · arquivos recebidos em {out_dir}")
    print("Digite como se fosse o cliente (ex.: oi). Use :ajuda para ver os comandos.\n")
    while True:
        try:
            line = input(f"\033[1m{client} ›\033[0m ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if not line:
            continue
        try:
            msgs = handle_line(h, line, client, last_contract)
        except SystemExit:
            break
        except Exception as exc:  # noqa: BLE001 — o simulador continua
            print(f"⚠️  {type(exc).__name__}: {exc}")
            continue
        if isinstance(msgs, str):  # troca de cliente
            client = msgs
            continue
        show(h, msgs or [], out_dir, client, last_contract)


def handle_line(h: Harness, line: str, client: str, last_contract: dict):
    if not line.startswith(":"):
        return h.send(client, line)
    cmd, _, rest = line[1:].partition(" ")
    if cmd in ("sair", "q", "exit"):
        raise SystemExit
    if cmd == "ajuda":
        print(__doc__.split("Comandos")[1])
        return []
    if cmd == "admin":
        return h.send(ADMIN, rest)
    if cmd == "cliente":
        print(f"Agora você é o número {rest.strip()}.")
        return rest.strip()
    if cmd == "hora":
        print(f"Agora (simulado): {fmt_datetime(h.now)}")
        return []
    if cmd == "arquivo":
        parts = shlex.split(rest)
        if not parts:
            print("Use :arquivo <caminho> [legenda]")
            return []
        return h.send_file(client, Path(parts[0]).expanduser(), caption=" ".join(parts[1:]))
    if cmd == "assinar":
        pdf = last_contract.get("pdf")
        if not pdf:
            print("Nenhum contrato recebido ainda.")
            return []
        name = input("Nome do signatário [Fulano de Tal]: ").strip() or "Fulano de Tal"
        cpf = input("CPF do signatário [52998224725]: ").strip() or "52998224725"
        signed = h.sign_as(Path(pdf).read_bytes(), name, "".join(c for c in cpf if c.isdigit()), Path(pdf).parent)
        return h.send(client, data=signed, filename=Path(pdf).stem + "-assinado.pdf")
    if cmd == "tick":
        h.advance(seconds=int(rest or 60))
        h.tick()
        return h.outbox()
    if cmd == "dia":
        return h.run_days(date.fromisoformat(rest.strip()))
    print("Comando desconhecido. Use :ajuda.")
    return []


if __name__ == "__main__":
    main()
