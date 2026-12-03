#!/usr/bin/env bash
# Configuração inicial do robô da Automine.
#
#   bash scripts/setup.sh            desenvolvimento local: .env, pastas, ambiente Python e gateway
#   bash scripts/setup.sh --docker   servidor com Docker: só o .env e as pastas de dados
#
# Pode rodar de novo quando quiser: nunca sobrescreve um .env que já existe.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE=local
[ "${1:-}" = "--docker" ] && MODE=docker

say() { printf '\033[1m%s\033[0m\n' "$*"; }

# 1) .env com segredos novos ---------------------------------------------------
if [ -f .env ]; then
  say "• .env já existe: mantido como está."
else
  cp .env.example .env
  token=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
  key=$(python3 -c 'import base64, os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')  # chave Fernet
  backup=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  sed -i "s|^GATEWAY_TOKEN=.*|GATEWAY_TOKEN=${token}|; s|^STORAGE_KEY=.*|STORAGE_KEY=${key}|; s|^BACKUP_PASSPHRASE=.*|BACKUP_PASSPHRASE=${backup}|" .env
  chmod 600 .env
  say "✔ .env criado com GATEWAY_TOKEN, STORAGE_KEY e BACKUP_PASSPHRASE novos."
  echo "  Guarde a STORAGE_KEY e a BACKUP_PASSPHRASE num cofre de senhas: sem elas os arquivos e os backups não abrem."
  echo "  Depois preencha no .env: ADMIN_NUMBERS, COMPANY_CNPJ, COMPANY_REPRESENTANTE_NOME, COMPANY_ENDERECO e COMPANY_PIX_CHAVE."
fi

# 2) pastas de dados -----------------------------------------------------------
mkdir -p data/bot data/whatsapp backups
chmod 700 data backups
if [ "$(id -u)" = 0 ]; then
  chown -R 1000:1000 data  # os containers rodam com o usuário 1000
fi
say "✔ Pastas data/bot (banco e arquivos cifrados), data/whatsapp (sessão) e backups/ prontas."

if [ "$MODE" = docker ]; then
  say "Próximo passo: docker compose up -d --build   e depois   docker compose logs -f gateway   (QR code)"
  exit 0
fi

# 3) ambiente Python -------------------------------------------------------------
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv || { echo "Instale o venv: sudo apt install python3-venv"; exit 1; }
fi
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements-dev.txt
say "✔ Ambiente Python em .venv"

# 4) programas de leitura de documentos (opcionais, mas recomendados) -------------
missing=()
command -v pdftotext >/dev/null || missing+=(poppler-utils)
command -v tesseract >/dev/null || missing+=("tesseract-ocr tesseract-ocr-por")
if [ ${#missing[@]} -gt 0 ]; then
  echo "• Para ler PDFs e fotos sem IA, instale: sudo apt install ${missing[*]}"
fi
command -v pango-view >/dev/null 2>&1 || true  # WeasyPrint avisa sozinho se faltar a biblioteca Pango

# 5) gateway do WhatsApp ----------------------------------------------------------
if command -v npm >/dev/null; then
  (cd gateway && npm ci --silent)
  say "✔ Gateway do WhatsApp instalado"
else
  echo "• Instale o Node.js 20 ou mais novo para o gateway do WhatsApp (o simulador e os testes não precisam dele)."
fi

cat <<'EOF'

Pronto. Para testar sem WhatsApp e sem custo:
  .venv/bin/python scripts/simulate.py          # converse com o robô no terminal
  .venv/bin/python -m pytest                    # testes automáticos

Para rodar de verdade nesta máquina (dois terminais, na pasta chatbot/):
  .venv/bin/python -m automine_bot              # bot
  node --env-file=.env gateway/src/index.js     # gateway: escaneie o QR code com o celular do robô
EOF
