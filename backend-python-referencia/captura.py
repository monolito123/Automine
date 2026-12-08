"""Validação e persistência compartilhadas pela homologação e pelo serviço WSGI."""
import logging
import json
import os
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from email.headerregistry import Address
from email.errors import HeaderParseError
import stat

ROOT = Path(__file__).resolve().parent
DB = Path(os.environ.get('AUTOMINE_LEADS_DB', str(Path.home()/'.automine-homologacao/leads.sqlite'))).resolve()
LIMITS = dict(nome=120, empresa=160, frente=100, assunto=1800, segmento=100,
              papel=100, momento=100, email=254, origem=180, campanha=180, midia=180, simulacao=1800, site=120)
ALLOWED = {'frente': ['', 'Fornecedores, estoque ou frete', 'Cartões e repasses', 'Energia, telecom e outros serviços', 'Tributos e contribuições', 'Seguros e bancos', 'Créditos e precatórios', 'A definir na conversa'], 'papel': ['', 'Decido sobre a contratação', 'Conduzo a avaliação', 'Encaminho ao responsável'], 'momento': ['', 'Renovação nos próximos 90 dias', 'Divergência em análise', 'Revisão de despesas planejada', 'Exploração inicial']}
REQUIRED = {'nome','empresa','frente','assunto','email'}
LABEL = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?')
logger = logging.getLogger('automine.captura')

def valid_email(email):
    if len(email) > 254 or any(c.isspace() for c in email) or email.count('@') != 1:
        return False
    try:
        local, domain = email.rsplit('@', 1)
        host = domain.encode('idna').decode('ascii')
        labels = host.split('.')
        if not 1 <= len(local.encode('utf-8')) <= 64 or len(host) > 253:
            return False
        if len(labels) < 2 or not all(LABEL.fullmatch(x) for x in labels):
            return False
        if len(labels[-1]) < 2 or labels[-1].isdigit() or local.startswith('"'):
            return False
        return Address(addr_spec=local+'@'+host).username == local
    except (UnicodeError, ValueError, HeaderParseError):
        return False

def init_db():
    if ROOT.parent in DB.parents or ROOT.parent == DB:
        raise ValueError('Configure o banco fora de toda a raiz do projeto')
    if DB.exists() and (not DB.is_file() or stat.S_IMODE(DB.stat().st_mode) & 0o077):
        raise ValueError('O banco precisa ser um arquivo privado (0600)')
    DB.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.umask(0o077)
    with sqlite3.connect(DB) as conn:
        conn.execute('CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, recebido TEXT NOT NULL, estagio TEXT NOT NULL, dados TEXT NOT NULL)')

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("campo duplicado")
        result[key] = value
    return result

def register(raw):
    try:
        data=json.loads(raw, object_pairs_hook=unique_object)
        if not isinstance(data,dict):
            raise ValueError()
        uid = uuid.UUID(data.pop('id'))
        if uid.version != 4:
            raise ValueError()
        token = str(uid)
        if not REQUIRED <= data.keys() or data.keys()-LIMITS.keys():
            raise ValueError()
        if any(not isinstance(v,str) or len(v)>LIMITS[k] or any((ord(c)<32 or 0xD800<=ord(c)<=0xDFFF or ord(c)==127) and not (k=='assunto' and c in '\r\n\t') for c in v) for k,v in data.items()):
            raise ValueError()
        if data.pop('site','').strip() or any(not data[k].strip() for k in REQUIRED) or not valid_email(data['email'].strip()):
            raise ValueError()
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return 400, {'erro':'dados_invalidos'}
    for key, choices in ALLOWED.items():
        if key in data and data[key].strip() not in choices:
            return 400, {'erro': 'frente_invalida' if key == 'frente' else 'dados_invalidos'}
    payload=json.dumps({k:v.strip() for k,v in data.items()},sort_keys=True,ensure_ascii=False)
    try:
        with sqlite3.connect(DB,timeout=3) as conn:
            conn.execute('INSERT OR IGNORE INTO leads VALUES (?,?,?,?)',(token,datetime.now(timezone.utc).isoformat(),'recebido',payload))
            if conn.execute('SELECT dados FROM leads WHERE id=?',(token,)).fetchone()[0]!=payload:
                return 409, {'erro':'solicitacao_alterada'}
    except sqlite3.Error:
        logger.error('Falha na persistência de lead')
        return 503, {'erro':'servico_indisponivel'}
    return 200, {'received':True,'id':token}
