"""API opt-in. Proxy HTTPS e rate limit são pré-requisitos de produção."""
import json
import os
from http import HTTPStatus
from urllib.parse import urlsplit
from captura import init_db, register

ENABLED = os.environ.get('AUTOMINE_CAPTURE_ENABLED') == '1'
ORIGIN = os.environ.get('AUTOMINE_PUBLIC_ORIGIN', '')
if ENABLED:
    origin = urlsplit(ORIGIN)
    if origin.scheme != 'https' or not origin.hostname or origin.username or origin.password or origin.path or origin.query or origin.fragment or not os.environ.get('AUTOMINE_LEADS_DB'):
        raise RuntimeError('Configure origem HTTPS sem caminho e banco privado')
    init_db()

def application(env, start_response):
    route, method = env.get('PATH_INFO'), env.get('REQUEST_METHOD')
    if route == '/api/status' and method == 'GET':
        code, data = 200, {'capture': ENABLED}
    elif route != '/api/leads':
        code, data = 404, {}
    elif method != 'POST':
        code, data = 405, {'erro':'metodo_invalido'}
    elif not ENABLED:
        code, data = 503, {'erro':'captura_desativada'}
    elif env.get('HTTP_ORIGIN') != ORIGIN or env.get('HTTP_SEC_FETCH_SITE') == 'cross-site':
        code, data = 403, {'erro':'origem_invalida'}
    elif env.get('CONTENT_TYPE','').split(';')[0].strip().lower() != 'application/json':
        code, data = 415, {'erro':'tipo_invalido'}
    else:
        try:
            length = int(env.get('CONTENT_LENGTH') or 0)
        except ValueError:
            length = 0
        if not 0 < length <= 10000:
            code, data = 413, {'erro':'tamanho_invalido'}
        else:
            raw = env['wsgi.input'].read(length)
            code, data = register(raw) if len(raw) == length else (400, {'erro':'corpo_incompleto'})
    body = json.dumps(data).encode()
    headers = [('Content-Type','application/json; charset=utf-8'),('Cache-Control','no-store'),('Content-Length',str(len(body))),('X-Content-Type-Options','nosniff'),('Referrer-Policy','no-referrer')]
    if code == 405: headers.append(('Allow','POST'))
    start_response(f'{code} {HTTPStatus(code).phrase}', headers)
    return [body]
