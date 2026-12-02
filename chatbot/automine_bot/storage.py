"""Armazenamento dos arquivos (documentos, contratos, faturas) cifrado em disco com Fernet (AES-128 + HMAC).

Sem ``STORAGE_KEY`` definida, uma chave é gerada em ``data/.storage_key`` (prático no desenvolvimento;
em produção o ``scripts/setup.sh`` coloca a chave no ``.env`` — guarde uma cópia: sem ela os arquivos
não podem ser lidos)."""
from __future__ import annotations

import hashlib
import logging
import os
import uuid
from pathlib import Path

from cryptography.fernet import Fernet

from .timeutil import local_today

log = logging.getLogger(__name__)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_or_create_key(key: str, data_dir: Path) -> str:
    if key:
        return key
    path = data_dir / ".storage_key"
    if path.exists():
        return path.read_text().strip()
    data_dir.mkdir(parents=True, exist_ok=True)
    new_key = Fernet.generate_key().decode()
    path.write_text(new_key)
    os.chmod(path, 0o600)
    log.warning("STORAGE_KEY não definida: gerei %s (faça backup dela)", path)
    return new_key


class Storage:
    def __init__(self, root: Path, key: str):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._fernet = Fernet(key.encode() if isinstance(key, str) else key)

    def put(self, data: bytes, category: str, suffix: str = "") -> tuple[str, str]:
        """Grava os bytes cifrados e devolve (caminho relativo, sha256 do conteúdo original)."""
        today = local_today()
        rel = Path(category) / f"{today:%Y}" / f"{today:%m}" / f"{uuid.uuid4().hex}{suffix}.enc"
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(self._fernet.encrypt(data))
        tmp.replace(path)
        return rel.as_posix(), sha256(data)

    def get(self, rel_path: str) -> bytes:
        path = (self.root / rel_path).resolve()
        if self.root.resolve() not in path.parents:
            raise ValueError("caminho fora do armazenamento")
        return self._fernet.decrypt(path.read_bytes())

    def delete(self, rel_path: str) -> None:
        path = (self.root / rel_path).resolve()
        if self.root.resolve() in path.parents and path.exists():
            path.unlink()
