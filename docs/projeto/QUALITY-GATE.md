# Referências externas e responsabilidades
Consulta em 07/12/2026. Critérios abaixo são adaptação própria, não instalação nem reprodução integral dos pacotes.
| Fonte oficial | Aplicação |
|---|---|
| https://github.com/pbakaus/impeccable | crítica por superfície, refinamento, renderização |
| https://github.com/Leonxlnx/taste-skill | composição, personalidade, entrega visual |
| https://github.com/anthropics/skills/tree/main/skills/frontend-design | direção ligada ao assunto real, não ao template |
| https://github.com/emilkowalski/skills | movimento necessário, coerente e acessível |
| https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines | teclado, interação e semântica |
| https://github.com/coreyhaines31/marketingskills/tree/main/skills/copy-editing | passes editoriais independentes |
| https://github.com/coreyhaines31/marketingskills/tree/main/skills/cro | propósito, fricção, objeções, hipótese de conversão |
| https://github.com/coreyhaines31/marketingskills/tree/main/skills/seo-audit | metadados, rastreabilidade e evidência de auditoria |
| https://github.com/anthropics/skills/tree/main/skills/webapp-testing | testes de Playwright e inspeção renderizada |
| https://github.com/openai/skills/tree/main/skills/.curated/security-best-practices | revisão frontend/backend e configuração de produção |

## Gates
- Copy: cada promessa tem escopo, método ou evidência. Evitar repetição e termos genéricos. Não confundir simulação e resultado real.
- UI: verificar por página a composição, densidade mobile, hierarquia, foco, teclado, contraste, toque e movimento. Revisar capturas e não somente DOM.
- CRO: CTA principal coerente, formulário com objetivo claro, contexto de interesse transferido, mensagem de sucesso apenas após confirmação real. Medir leads recebidos e qualificados, não cliques isolados.
- SEO: título/descrição/H1 únicos, links válidos, canonical público, sitemap e noindex de homologação. Não medir indexação ou tráfego por inspeção local.
- Segurança: validar entradas, repetir ID sem duplicar, impedir origem indevida, configurar TLS/proxy/rate-limit, proteger banco e segredos, verificar dados pessoais. Sem teste real do ambiente de produção, gate permanece aberto.
- Testes: executar script local e registrar resultados, browser e limitações. Acessibilidade automatizada é parcial. Não há garantia de aparência "indetectável por IA" nem de 10/10.

## Próxima etapa
A revisão atual não é uma auditoria nativa das dez skills. A rede do terminal não resolveu raw.githubusercontent.com. Instale as skills originais no ambiente com acesso e leia as instruções e referências de cada versão antes de executar. As duas personalizadas estão preservadas; a terceira é a orquestração local.
