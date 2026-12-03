"""``python -m automine_bot`` — sobe o servidor do bot (lê o ``.env`` da pasta atual, se existir)."""
from __future__ import annotations

import logging
import os
from pathlib import Path


def _load_dotenv(path: Path) -> None:
    """Leitor mínimo de .env (KEY=valor), sem dependência extra; não sobrescreve variáveis já definidas."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        os.environ.setdefault(key.strip(), value)


def main() -> None:
    _load_dotenv(Path(os.environ.get("ENV_FILE", ".env")))
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    import uvicorn

    uvicorn.run("automine_bot.app:app", host=os.environ.get("BOT_HOST", "127.0.0.1"),
                port=int(os.environ.get("BOT_PORT", "8080")), log_level=os.environ.get("LOG_LEVEL", "info").lower(),
                proxy_headers=False, access_log=False)


if __name__ == "__main__":
    main()
