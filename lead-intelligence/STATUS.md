# Estado real em 07/12/2026
Sessão Linux na nuvem, rede limitada aos hosts da Receita Federal (arquivos.receitafederal.gov.br) e às APIs públicas de CNPJ (BrasilAPI, Minha Receita, ReceitaWS). Sem chave do Google Maps; nenhuma chamada faturável.

| Componente | Estado |
|---|---|
| FastAPI, SQLite, UI local, exportação e scoring manual (0.1.0) | preservados, testes passando |
| Google Places | dry-run (sem chave); roteiro usa links públicos do Maps, sem API |
| Base aberta CNPJ (RFB 2026-11) | ingerida: 214.900 estabelecimentos ativos em 207.863 empresas no recorte DF + entorno; 105.489 empresas avaliadas após filtros |
| Classificação 0–100 (35/30/20/15) | implementada e testada (`pipeline/ranking.py`) |
| Entregáveis | `reports/`: 4 planilhas, roteiro, dashboard, painel interativo, 15 fichas, métricas |
| Validação top 30 | 30/30 ativas (BrasilAPI, 07/12/2026); controle e porte por fontes públicas citadas; 5 sem informação além do cadastro |
| Reclassificação | retorno por hora (`pipeline/qualify.py`); 15 visitas em 5 rotas |
| Benchmark de substituição | 50 comparações com preço citado (10 comprovadas, 24 prováveis, 4 superiores, 4 inadequadas, 8 sem ganho) + 6 hipóteses de serviço + 19 grupos de fornecedores |
| Aderência contratual | por item e hipótese (`pipeline/contrato.py`), base minuta v2.2 ainda sem revisão jurídica |
| Faturamento, decisores, equipamentos das empresas | não coletados (não existem em fonte aberta; nada presumido) |
| Homologação/produção | não realizada |

Testes: `PYTHONPATH=. python -m pytest -q` — 23 passam (11 originais + 12 do pipeline). Gasto com APIs: R$ 0.
