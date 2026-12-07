# Estado real em 07/12/2026
Sessão Linux na nuvem, rede limitada aos hosts da Receita Federal (arquivos.receitafederal.gov.br) e às APIs públicas de CNPJ (BrasilAPI, Minha Receita, ReceitaWS). Sem chave do Google Maps; nenhuma chamada faturável.

| Componente | Estado |
|---|---|
| FastAPI, SQLite, UI local, exportação e scoring manual (0.1.0) | preservados, testes passando |
| Google Places | dry-run (sem chave); roteiro usa links públicos do Maps, sem API |
| Base aberta CNPJ (RFB 2026-11) | ingerida: 214.900 estabelecimentos ativos em 207.863 empresas no recorte DF + entorno; 105.489 empresas avaliadas após filtros |
| Classificação 0–100 (35/30/20/15) | implementada e testada (`pipeline/ranking.py`) |
| Entregáveis | `reports/`: 4 planilhas, roteiro, dashboard, métricas |
| Benchmark de substituição | 9 pares de itens com preço citado + 6 hipóteses de serviço |
| Faturamento, decisores, equipamentos das empresas | não coletados (não existem em fonte aberta; nada presumido) |
| Homologação/produção | não realizada |

Testes: `PYTHONPATH=. python -m pytest -q` — 18 passam (11 originais + 7 do pipeline). Gasto com APIs: R$ 0.
