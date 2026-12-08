# Automine — estado da produção e pendências

## No ar
- automine.com.br serve `site/` (Studio B) pelo Worker `automine`: `CLOUDFLARE_API_TOKEN=... python3 tools/deploy_cloudflare.py`.
- Indexação liberada (robots.txt + sitemap.xml). DNS e e-mail (MX, SPF, DKIM, DMARC) inalterados.
- Contato: o formulário prepara a mensagem e abre e-mail (vendas@automine.com.br) ou WhatsApp (+55 11 91146-8446). Registro direto desligado (`capture:false`).
- Medição: Cloudflare Web Analytics (gratuito, sem cookies) injetado pela zona. Painel: Cloudflare → Analytics & Logs → Web Analytics.
  O endpoint próprio de eventos (`site/medicao.js` → `/api/evento`) fica desligado até existir `analyticsEndpoint` em `site/config.js`.

## Rollback
Publicar uma versão anterior: `git checkout <commit> && python3 tools/deploy_cloudflare.py`. A landing anterior está em `legado/landing-2026-11/`.

## Pendências (dependem do responsável)
1. Dados do controlador para a política de privacidade definitiva (razão social, CNPJ, e-mail para titulares, retenção). Sem isso, a captura direta segue desligada.
2. Captura de leads e eventos próprios: código pronto em `functions/` + D1 `automine-leads` + Turnstile. Exige migrar para Cloudflare Pages (conectar o GitHub no painel) ou portar as rotas para o Worker.
3. Deploy automático: só após conectar o repositório ao Cloudflare Pages.
4. Google Search Console: verificar o domínio (registro TXT no DNS, com autorização) e enviar o sitemap.
5. O Worker `automine-bot` na conta não faz parte deste projeto; confirmar a origem.

## Atualização 08/12
- Worker `automine` agora atende `/api/status`, `/api/evento` e `/api/leads` (código em `functions/`, D1 `automine-leads`, Turnstile; segredos no Worker).
- Conversões gravadas no D1 (tabela `eventos`): page_view, cta_click, whatsapp_click, email_click, simulator_use, simulator_to_contact, form_start, form_prepared, lead_submit, lead_send_confirmed.
  Consulta: `select dia, evento, count(*) from eventos group by 1,2 order by 1 desc`.
- Captura direta pronta, desligada (`CAPTURE_ENABLED=0`). Para ligar após a política definitiva: `capture:true` em `site/config.js` e variável `CAPTURE_ENABLED=1` (repositório: Settings → Variables).
- Deploy automático: `.github/workflows/deploy.yml` publica a cada push na `main`. Requer o segredo `CLOUDFLARE_API_TOKEN` no ambiente `producao` do GitHub (Workers Scripts: Edit; Zone: Read).
- `automine-bot`: Worker de 05/12 (não criado nesta sessão), cron a cada 30 min, Durable Object `AutomineBot`, Workers AI e token de gateway; sem rota no domínio. Mantido intacto.

## Inteligência comercial (ICPs)
- `interno/inteligencia-comercial/index.html`: ferramenta offline (não publicada) para registrar visitas e comparar odontologia, transporte e advocacia. Dados ficam só no aparelho; exporte JSON/CSV e não suba exportações (repositório público).
- Links de teste por segmento: `?seg=odonto|transporte|advocacia` + UTM. Eventos: coluna `segmento`; leads: `json_extract(dados,'$.segmento')`.
  Consulta: `select segmento, evento, count(*) from eventos where segmento is not null group by 1,2`.
