"""Checagem cadastral atual das finalistas na BrasilAPI (gratuita, sem chave), com cache em disco.

Só consulta CNPJs que ainda não estão no cache: rodar de novo não repete chamadas.
Guarda apenas campos da empresa (situação, CNAE, porte, endereço, telefone) — sem quadro societário (LGPD).
Uso: python -m pipeline.validate <recorte.sqlite> <cache.json>
"""
import json, sys, time, urllib.request
from pathlib import Path

from . import build

CAMPOS = ('cnpj', 'razao_social', 'nome_fantasia', 'descricao_situacao_cadastral', 'data_situacao_cadastral',
          'cnae_fiscal', 'cnae_fiscal_descricao', 'porte', 'capital_social', 'logradouro', 'numero', 'bairro', 'cep',
          'municipio', 'uf', 'ddd_telefone_1', 'ddd_telefone_2', 'opcao_pelo_simples', 'natureza_juridica')


def consultar(cnpj, timeout=20):
    req = urllib.request.Request(f'https://brasilapi.com.br/api/cnpj/v1/{cnpj}', headers={'User-Agent': 'automine-lead-intelligence'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        d = json.load(r)
    return {k: d.get(k) for k in CAMPOS}


def run(db, cache_path, n=30, pausa=1.5):
    cache_path = Path(cache_path)
    cache = json.loads(cache_path.read_text()) if cache_path.exists() else {}
    pres, _ = build.selecionar(build.carregar(db))
    for e in pres[:n]:
        if e['cnpj'] in cache:
            continue
        try:
            cache[e['cnpj']] = {'consultado_em': time.strftime('%Y-%m-%d'), **consultar(e['cnpj'])}
        except Exception as ex:  # registra a falha e segue; a próxima execução tenta de novo
            print('falha', e['cnpj'], ex)
            continue
        cache_path.write_text(json.dumps(cache, ensure_ascii=False, indent=1))
        time.sleep(pausa)
    return cache


if __name__ == '__main__':
    c = run(sys.argv[1], sys.argv[2])
    print(len(c), 'CNPJs no cache')
