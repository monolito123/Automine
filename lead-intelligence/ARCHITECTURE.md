# Arquitetura
```
Pesquisa manual -> CSV de triagem (não exportável pelo CRM)
Fonte independente + revisão humana -> API -> validação -> SQLite -> dashboard/export
Google Places -> construtor de request dry-run (sem transporte/persistência)
Calculadora -> tabela de preços local -> projeções
```
Escolha: FastAPI, SQLite e HTML/JS sem compilação para reduzir dependências e custo. A interface é local, não Next.js. Evoluir para Postgres/RLS e frontend separado somente após validação. O banco tem leads, histórico de etapas e opt-out; não implementa proveniência por campo, apenas origem por registro. CNPJ numérico com dígitos verificadores; formato alfanumérico ainda não suportado. Deduplicação por CNPJ e nome/região exatos, não fuzzy.
