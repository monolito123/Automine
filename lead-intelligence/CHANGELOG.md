# 0.3.0 — 07/12/2026
- Validação pública das 30 finalistas (`pipeline/validacao_top30.py`, `pipeline/validate.py` com cache BrasilAPI): situação, endereço, site, contato institucional, autonomia decisória, evidência de porte, riscos e fontes.
- Reclassificação por retorno esperado por hora (`pipeline/qualify.py`): horas até proposta, prazo comercial, dificuldade, autonomia local; nova seleção de 15 visitas (uma conta por grupo, sem risco reputacional, até 5 por dia).
- Benchmark ampliado para 50 comparações (`pipeline/benchmark_ext.py`) com tipo (canal/marca/tecnologia) e lista de 19 grupos de fornecedores.
- Aderência ao contrato v2.2 por oportunidade (`pipeline/contrato.py`).
- 15 fichas comerciais (`reports/fichas/`) e painel interativo com filtros, pipeline e acompanhamento de visitas (`reports/painel_comercial.html`).
- Testes: 23 passam (11 originais + 12 do pipeline).

# 0.2.0 — 07/12/2026
- Pipeline `pipeline/`: recorte DF/entorno da base aberta CNPJ (RFB 2026-11) com checkpoints, classificação 0–100 (35/30/20/15), seleção de 100 empresas presenciais, top 30, 15 visitas em rota de 3 dias, 50 grandes contas com estudos das 10 melhores, benchmark de substituição com preços citados, ranking de oportunidades com comissão parametrizável, roteiro e dashboard. Testes `tests/test_pipeline.py`.
- Módulos 0.1.0 (API, scoring manual, dry-run do Places) preservados sem alteração.

# 0.1.0 — 25/11/2026
- Protótipo local, triagem de 20 referências, base SQLite segregada, pontuação, pipeline via API, exportação CSV, simulador de custos e preparação Places em dry-run. Documentação e testes locais. Sem deploy.
