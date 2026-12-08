"""Exportação local, sem transmissão externa. JSONL evita fórmulas de planilha.
Exige arquivo novo em diretório privado, fora do projeto. IDs permitem deduplicação no CRM.
"""
import json, os, sqlite3, sys
from pathlib import Path
from datetime import datetime, timezone
root = Path(__file__).resolve().parents[2]
source = Path(os.environ['AUTOMINE_LEADS_DB']).resolve(strict=True)
target = Path(sys.argv[1]).resolve()
if root in target.parents or root == target or source == target:
    raise SystemExit('Use diretório privado fora do projeto.')
os.umask(0o077)
with sqlite3.connect(source.as_uri()+'?mode=ro', uri=True) as db:
    rows = db.execute('SELECT id, recebido, estagio, dados FROM leads ORDER BY recebido,id')
    with target.open('x', encoding='utf-8') as out:
        for ident, received, stage, data in rows:
            out.write(json.dumps({'external_id':ident,'received_at':received,'stage':stage,'lead':json.loads(data)},ensure_ascii=False)+'\n')
print('Exportação local concluída. Nenhum dado enviado.')
