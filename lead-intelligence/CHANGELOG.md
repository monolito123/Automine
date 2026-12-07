# 0.2.0 — 07/12/2026
- Pipeline `pipeline/`: recorte DF/entorno da base aberta CNPJ (RFB 2026-11) com checkpoints, classificação 0–100 (35/30/20/15), seleção de 100 empresas presenciais, top 30, 15 visitas em rota de 3 dias, 50 grandes contas com estudos das 10 melhores, benchmark de substituição com preços citados, ranking de oportunidades com comissão parametrizável, roteiro e dashboard. Testes `tests/test_pipeline.py`.
- Módulos 0.1.0 (API, scoring manual, dry-run do Places) preservados sem alteração.

# 0.1.0 — 25/11/2026
- Protótipo local, triagem de 20 referências, base SQLite segregada, pontuação, pipeline via API, exportação CSV, simulador de custos e preparação Places em dry-run. Documentação e testes locais. Sem deploy.
