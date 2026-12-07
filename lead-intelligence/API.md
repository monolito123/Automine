# API local
GET / — dashboard; GET /docs — OpenAPI; GET /api/pilot — triagem segregada; GET /api/leads — registros autorizados; POST /api/leads — ingresso manual; POST /api/leads/{id}/score — valores, razões e confiança; POST /api/leads/{id}/stage — etapa; GET /api/export — CSV autorizado sem opt-out; GET /api/cost?sku=text_pro&n=1000&used=0&fx=5.50 — simulação; POST /api/maps/prepare — construtor sem envio.

Exemplo exclusivamente sintético para documentação, não inserir em operação real:
```json
{"name":"Fixture fictícia","segment":"teste","region":"DF","source":"https://example.org","license":"CC0","evidence":"exemplo fictício","approved":true,"origin":"independente"}
```
Erros de entrada tratados como HTTP 400 em operações principais. Sem autenticação: uso exclusivo em loopback por operador confiável. Não há comunicação com serviços externos.
