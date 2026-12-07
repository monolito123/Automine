# Fontes (25/11/2026)
- Receita Federal (em uso desde 07/12/2026): base aberta CNPJ, edição 2026-11, compartilhamento público https://arquivos.receitafederal.gov.br/public.php/webdav/2026-11/ (WebDAV público do SERPRO). Recorte DF + entorno feito por `pipeline/rfb_extract.py` (situação ativa, CNAEs-alvo, unidades por CNPJ básico, capital social, porte, opção pelo Simples). Minimização: não se guardam sócios nem e-mails; do e-mail cadastral fica só o domínio quando coincide com o nome da empresa. Telefone cadastral pode ser do contador.
- JUCIS-DF: https://www.jucis.df.gov.br/planos-de-dados-abertos e https://www.dados.df.gov.br/about — pesquisa estatística regional; verificar granularidade e licença de cada dataset. Não ingerido.
- BrasilAPI: https://brasilapi.com.br/docs — documentação abriu apenas carregamento; termos/limites de reutilização não confirmados; não ingerida.
- OSM: https://www.openstreetmap.org/copyright — ODbL com atribuição e possíveis requisitos de compartilhamento; não habilitado para ingestão neste protótipo. Nominatim público tem política própria https://operations.osmfoundation.org/policies/nominatim/ . Não executar coleta massiva.
- Sites empresariais: 20 referências e observações factuais sucintas, sem contatos pessoais nem endereço residencial, registradas em reports/triagem_piloto.csv. Permissões comerciais individuais não homologadas. Não houve auditoria de desempenho nem verificação cadastral. Sem Google Maps como fonte de leads.
- Fornecedores comerciais, associações, dados licenciados e outras APIs: pendentes.

- BrasilAPI / Minha Receita / ReceitaWS: consulta pontual de CNPJ liberada na rede da sessão; não usada em massa (a base aberta já traz os campos).
- Preços de referência (Frente 2): lojas e páginas oficiais citadas em `pipeline/benchmark.py`, pesquisa de 07/12/2026.
- Google Maps: só links públicos de busca e rota (Maps URLs, sem chave e sem custo). Nenhuma chamada à Places API; nenhum conteúdo do Google armazenado.
