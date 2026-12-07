# Go-live checklist — automine.com.br

The site is live at **https://automine.com.br** (Cloudflare Worker `automine`, published with `tools/deploy_cloudflare.py`). E-mail for the domain is forwarded by Cloudflare Email Routing.

## Status (22 Nov 2026)

| Item | Status |
|---|---|
| Nameservers at Registro.br → `lewis.ns.cloudflare.com`, `samara.ns.cloudflare.com` | Done. The zone is active |
| Site on `automine.com.br`. `www` and `http://` redirect to `https://automine.com.br` | Done |
| Cloudflare zone settings: Always Use HTTPS on, minimum TLS 1.2 | Done |
| Email Routing on (MX `route1/2/3.mx.cloudflare.net`, SPF, DKIM `cf2024-1`) | Done |
| `vendas@`, `felipe@`, `rafael@` and `lucas@automine.com.br` → `automine40@gmail.com` | Done (destination verified) |
| Lighthouse (mobile and desktop) | 100 in performance, accessibility, best practices and SEO |

## Contract page (5 Dec 2026)

`https://automine.com.br/contrato/` shows contract **v2.2** and the model PDF (`/contrato/modelo-contrato-automine.pdf`).

## WhatsApp bot (6 Dec 2026)

| Item | Status |
|---|---|
| Worker `automine-bot` (free Workers plan, one SQLite Durable Object) at `https://automine-bot.automine40.workers.dev` | Live |
| Secrets `GATEWAY_TOKEN` and `STORAGE_KEY` | Set. The values were handed over privately. Keep `STORAGE_KEY` in a password manager: without it the stored documents can't be opened |
| AI for hard-to-read documents (Gemma 4 on Workers AI, free daily quota) | On |
| AI chat for free-form messages (same model and quota, up to 30 replies per number per day, every amount and link checked against the client's data) | On (`LLM_CHAT=1`) |
| Monthly savings report (PDF and WhatsApp, sent right after the invoice) | On |
| Interest rates per bank from the Central Bank's open data, for the report and `/mercado` | On (`MARKET_DATA=1`). The first download runs with the daily jobs on the next business day |
| End-to-end test on the live bot with a fictitious company: sign-up, contract, signature check, activation, six documents and the savings analysis | Passed. The database was then restored to empty |
| Requests without the token | Answered by the Worker without waking the Durable Object, so they don't use the daily quota that WhatsApp messages need |

Before the first client (step by step, in Portuguese, in `chatbot/docs/IMPLANTACAO.md`):

- [ ] Team phone numbers: `npx wrangler secret put ADMIN_NUMBERS`.
- [ ] Automine's details for contracts and invoices: `COMPANY_CNPJ`, `COMPANY_ENDERECO`, `COMPANY_REPRESENTANTE_NOME`, `COMPANY_REPRESENTANTE_CPF` and `COMPANY_PIX_CHAVE`. Until the CNPJ, address and representative's name are set, contracts wait: the client is told the contract is on its way, the team is alerted, and the bot sends each waiting contract by itself once the details exist. Without the PIX key, invoices go out without the PIX code, which follows by itself the day after the key is set.
- [ ] A WhatsApp number just for the bot, on an Android phone running the gateway (Termux). Its `.env` takes `BOT_URL` (the address above) and `GATEWAY_TOKEN`.
- [ ] External monitor: `HEALTHCHECK_URL` from Healthchecks.io.
- [ ] A lawyer reviews contract v2.2 (`chatbot/docs/CONTRATO.md`).
- [ ] If the team gets the "interrompido 3 vezes" alert, or the Worker logs show `exceededCpu`, move to Workers Paid (US$ 5 a month). See "Quando o plano gratuito aperta" in `chatbot/docs/CUSTOS.md`.

Optional for the bot:

- [ ] Web search for the team (`/pesquisar`): `npx wrangler secret put BRAVE_SEARCH_KEY` (Brave Search API, about US$ 5 a month of credit, needs a card). Google's search API is closed to new customers and shuts down on 1 Jan 2027, so the bot doesn't use it.

## Test once

- [ ] From an account **other than** `automine40@gmail.com`, send a message to each address. It should arrive within a minute or two. Gmail hides copies of messages you sent yourself, so a self-test looks like a failure.
- [ ] Open the site on a phone and tap the WhatsApp buttons. They open a chat with +55 (11) 91146-8446.

## Optional

- [ ] **DNSSEC:** Cloudflare → automine.com.br → DNSSEC → Enable, then add the DS it shows at Registro.br. Ask Claude to verify it afterwards, because a wrong DS takes the domain down for validating resolvers.
- [ ] **Send as these addresses from Gmail.** Email Routing only receives, so replies currently go out from `automine40@gmail.com`. To send as `vendas@` and the others, Gmail's "Send mail as" needs an SMTP server for the domain:
  - **Cloudflare Email Sending:** needs the paid Workers plan and is in beta (3,000 e-mails a month included). Onboard the domain under **Email Service → Email Sending**. Create an API token with **Email Sending: Edit**. Then, in Gmail, set SMTP server `smtp.mx.cloudflare.net`, port 465, SSL, username `api_token`, and the token as the password.
  - **A free SMTP provider** (for example Brevo; check its current limits). Add the DNS records its dashboard shows. If it needs an SPF `include:`, add it to the same single SPF record.
- [ ] **Tighten DMARC:** `_dmarc` is `v=DMARC1; p=reject;`. That's right while the domain doesn't send mail. If you set up sending, check that SPF and DKIM pass first.
- [ ] **Automatic deploys on every push:** connect this repository in Cloudflare (Workers & Pages → Create → Import a repository). Until then, run `tools/deploy_cloudflare.py` after changing the site.
- [ ] Add the site to Google Search Console and submit `https://automine.com.br/sitemap.xml`.
