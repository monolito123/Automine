# Automine Lead Intelligence — 0.1.0
Protótipo de pesquisa comercial local. A triagem contém 20 empresas identificadas via resultados de pesquisa dos seus sites institucionais; nenhuma foi homologada para a base comercial. O sistema não envia mensagens nem faz chamadas faturáveis.

## Windows (PowerShell)
Extraia o ZIP, abra o terminal na pasta extraída e execute:
```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```
Abra http://127.0.0.1:8000 e http://127.0.0.1:8000/docs (API interativa). Não exponha a aplicação à rede: ela não tem autenticação. Dependências não foram instaladas no PC do usuário. Em Linux substitua o executável por `.venv/bin/python`.

Testes: `python -m pytest -q` na raiz com dependências instaladas. Para regenerar triagem: `python pilot.py`. A base SQLite é criada ao acessar a API. O CSV de pesquisa é separado do exportador de leads. Não usar o CSV de triagem como CRM até revisar a finalidade e permissões.

Aprovação de fonte é uma declaração humana e não parecer jurídico. A API exige `approved:true`, `origin:independente`, fonte HTTPS e licença aceita, além de nome, segmento, região e evidência. Use apenas dados com direitos confirmados, não copie registros do Google. Não use dados pessoais. Não utilize a interface Swagger para liberar registros sem revisão.

## Limitações
Google Maps: somente construção de requests em dry-run, sem transporte real, credencial ou consumo. Sem integração Sheets, RFB automatizada, auditoria Lighthouse, autenticação, RLS, geocodificação, IA ou deploy. Não houve acesso ao Windows, Google Cloud Console ou site da Automine. A amostra não é representativa nem valida demanda. O projeto não está pronto para produção.
