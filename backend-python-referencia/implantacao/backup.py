"""Cópia consistente do banco SQLite. Execute com ambiente e diretório privados."""
import os
from pathlib import Path
import sqlite3
import sys
os.umask(0o077)
source=Path(os.environ['AUTOMINE_LEADS_DB']).resolve(strict=True)
target=Path(sys.argv[1]).resolve()
if target.exists():
    raise SystemExit('Informe um caminho de backup ainda inexistente.')
with sqlite3.connect(source.as_uri()+'?mode=ro',uri=True) as live, sqlite3.connect(target) as archive:
    live.backup(archive)
    if archive.execute('PRAGMA integrity_check').fetchone()[0]!='ok':
        raise SystemExit('Falha na verificação da cópia.')
