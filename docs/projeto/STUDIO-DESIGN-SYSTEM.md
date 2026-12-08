# Automine Studio — sistema visual e processo de decisão

## Princípios
- Marca: uma consultoria de intermediação empresarial, não um SaaS que ainda não existe.
- Linguagem visual: documento, apuração, cálculo, condições de contratação.
- Paleta existente: verde floresta #15382d, papel #faf8f1, tinta #182721, sálvia #e9ede2, dourado #b99450. Na proposta B: papel #f6f4ed, superfície #fffdf6, bordas #aebbad, seleção #15382d.
- Tipografia local: Manrope para textos, dados, botões e títulos da abertura B; Instrument Serif para títulos editoriais das demais seções.
- Controles: alvo mínimo de 44 px nos botões e entradas do simulador; CTA mínimo 48 px; 16 px no texto dos serviços e dos exemplos.
- Bordas discretas, sem gradientes decorativos, sem ícones arbitrários.
- Usar números tabulares para valores; explicitar unidade, período e natureza estimada do resultado.

## Alternativas
A — Editorial institucional: mantém a headline anterior e amplia a voz editorial, com simulador escuro.
B — Caderno de apuração: título em Manrope, simulação em documento claro com resultado destacado, catálogo de duas colunas. Candidata selecionada provisoriamente no projeto.
C — Consultoria direta: primeira dobra escura, headline curta, modelo comercial imediatamente após abertura, catálogo de duas colunas.

Os arquivos A/B/C-index.html de design-studio/ são variantes da página inicial pública; aplicar junto de A/B/C.css ao styles.css da base original. Não empilhar CSS de variantes. O projeto já contém B nas duas edições; outras páginas preservam o sistema anterior.

## Referências consultadas (conteúdo e estratégia, não clonagem visual)
- https://www.aboutsib.com/ — proposta de redução de despesas e relação com o ganho.
- https://www.costanalysts.com/ — prova social, objeções e oferta.
- https://www.eragroup.com/how-we-work — metodologia e inteligência de gastos.
- https://mobbin.com/explore/sites/sections — catálogo de seções; acesso ao índice, sem assinatura/MCP.
- https://21st.dev/community/components/explore/landing-page-components — catálogo de componentes; nenhum copiado nesta rodada.

## Testes e decisão
20 combinações de variante/largura (A, B, C públicas e B interna × 320, 390, 768, 1024, 1440). Três modos e alteração de valores em cada combinação; sem overflow ou erro JS observado. 27 verificações de fluxo B nas duas edições. 67 páginas e 2.188 referências locais verificadas. Não equivale a teste humano ou auditoria WCAG.

A seleção B é hipótese editorial, não uma medição de conversão. Comparar as três em testes cegos com decisores financeiros: clareza após 5 s, confiança, localização do contato, capacidade de alterar uma premissa, compreensão da comissão. Não publicar nem inventar logotipos, números de clientes ou avaliações. Não há WhatsApp confirmado. Manter noindex e captura desativada até homologação.
