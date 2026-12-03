#!/usr/bin/env bash
# Restaura um backup (na mesma VM ou numa VM nova):
#
#   bash deploy/restore.sh backups/automine-AAAAMMDD-HHMMSS.tar.gz.gpg
#
# Para o robô, guarda os dados atuais em data.antes-da-restauracao-*, extrai o backup e sobe de novo.
# Se o backup trouxer o .env (backups cifrados trazem), ele volta junto: a STORAGE_KEY precisa ser a do backup.
set -euo pipefail
cd "$(dirname "$0")/.."
file=${1:?informe o arquivo de backup, ex.: backups/automine-20270105-063000.tar.gz.gpg}
stamp=$(date -u +%Y%m%d-%H%M%S)

DOCKER=""
if command -v docker >/dev/null && [ -f docker-compose.yml ]; then
  if docker info >/dev/null 2>&1; then DOCKER="docker"; else DOCKER="sudo docker"; fi
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
decrypt() {
  gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 -d -o "$work/backup.tar.gz" "$file" 3<<<"$1"
}
case "$file" in
  *.gpg)
    # numa VM nova o .env tem outra senha: se a do .env não abrir, pergunta a senha de quando o backup foi feito
    pass=${BACKUP_PASSPHRASE:-$(grep -E '^BACKUP_PASSPHRASE=' .env 2>/dev/null | tail -n1 | cut -d= -f2- || true)}
    if [ -z "$pass" ] || ! decrypt "$pass" 2>/dev/null; then
      read -rsp "Senha do backup (BACKUP_PASSPHRASE da época do backup): " pass
      echo
      decrypt "$pass" || { echo "senha incorreta ou arquivo corrompido" >&2; exit 1; }
    fi
    tar -C "$work" -xzf "$work/backup.tar.gz"
    ;;
  *) tar -C "$work" -xzf "$file" ;;
esac
[ -d "$work/automine/data" ] || { echo "arquivo de backup inválido" >&2; exit 1; }

if [ -n "$DOCKER" ] && [ -f .env ]; then
  $DOCKER compose stop || true
fi

if [ -d data ]; then
  mv data "data.antes-da-restauracao-$stamp"
  echo "• dados atuais guardados em data.antes-da-restauracao-$stamp"
fi
mv "$work/automine/data" data
mkdir -p data/bot data/whatsapp

if [ -f "$work/automine/.env" ]; then
  key_now=$(grep -E '^STORAGE_KEY=' .env 2>/dev/null | cut -d= -f2- || true)
  key_bak=$(grep -E '^STORAGE_KEY=' "$work/automine/.env" | cut -d= -f2-)
  if [ ! -f .env ] || [ "$key_now" != "$key_bak" ]; then
    [ -f .env ] && mv .env ".env.antes-da-restauracao-$stamp"
    cp "$work/automine/.env" .env
    chmod 600 .env
    echo "• .env restaurado do backup (a STORAGE_KEY precisa ser a mesma dos arquivos)"
  fi
fi

if [ "$(id -u)" = 0 ]; then
  chown -R 1000:1000 data
fi

if [ -n "$DOCKER" ]; then
  $DOCKER compose up -d
  echo "✔ Restaurado e no ar. Confira com: bash deploy/status.sh"
else
  echo "✔ Restaurado. Suba o bot e o gateway de novo."
fi
