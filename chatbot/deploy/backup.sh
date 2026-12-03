#!/usr/bin/env bash
# Backup do robô: banco (cópia consistente, mesmo com o robô rodando), documentos cifrados e sessão do WhatsApp.
#
#   bash deploy/backup.sh
#
# Com BACKUP_PASSPHRASE no .env, o arquivo sai cifrado (gpg, AES-256) e leva junto o .env: dá para restaurar
# em outra máquina só com essa senha. Com BACKUP_RCLONE_REMOTE, uma cópia vai para fora do servidor
# (ex.: Object Storage gratuito da Oracle ou Cloudflare R2), o que protege contra a perda da VM.
set -euo pipefail
cd "$(dirname "$0")/.."

env_get() { grep -E "^$1=" .env 2>/dev/null | tail -n1 | cut -d= -f2- || true; }
PASS=${BACKUP_PASSPHRASE:-$(env_get BACKUP_PASSPHRASE)}
REMOTE=${BACKUP_RCLONE_REMOTE:-$(env_get BACKUP_RCLONE_REMOTE)}
KEEP=${BACKUP_KEEP_DAYS:-$(env_get BACKUP_KEEP_DAYS)}
KEEP=${KEEP:-14}
REMOTE_KEEP=${BACKUP_REMOTE_KEEP_DAYS:-$(env_get BACKUP_REMOTE_KEEP_DAYS)}
REMOTE_KEEP=${REMOTE_KEEP:-30}
OUT=${BACKUP_DIR:-backups}
for days in "$KEEP" "$REMOTE_KEEP"; do
  if [ "$days" -gt 30 ]; then
    echo "AVISO: backups guardados por $days dias. O Anexo IV do contrato promete apagar as cópias de segurança" \
      "dos documentos eliminados em até 30 dias: use BACKUP_KEEP_DAYS e BACKUP_REMOTE_KEEP_DAYS de até 30." >&2
  fi
done
DB=data/bot/automine.db

stamp=$(date -u +%Y%m%d-%H%M%S)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/automine/data/bot" "$OUT"

# 1) banco: API de backup do SQLite (cópia íntegra mesmo com o robô gravando)
if [ -f "$DB" ]; then
  python3 - "$DB" "$work/automine/$DB" <<'PY'
import sqlite3, sys

src = sqlite3.connect(sys.argv[1], timeout=60)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
ok = dst.execute("PRAGMA integrity_check").fetchone()[0]
dst.close()
src.close()
if ok != "ok":
    sys.exit(f"cópia do banco com problema: {ok}")
PY
fi

# 2) documentos, contratos e faturas (já cifrados com a STORAGE_KEY) e a sessão do WhatsApp
[ -d data/bot/files ] && cp -a data/bot/files "$work/automine/data/bot/"
[ -f data/bot/.storage_key ] && cp -a data/bot/.storage_key "$work/automine/data/bot/"
[ -d data/whatsapp ] && cp -a data/whatsapp "$work/automine/data/"

name="automine-$stamp.tar.gz"
if [ -n "$PASS" ]; then
  [ -f .env ] && cp .env "$work/automine/.env"
  tar -C "$work" -czf - automine | gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 \
    --symmetric --cipher-algo AES256 -o "$OUT/$name.gpg" 3<<<"$PASS"
  file="$OUT/$name.gpg"
else
  tar -C "$work" -czf "$OUT/$name" automine
  file="$OUT/$name"
  echo "aviso: sem BACKUP_PASSPHRASE o backup fica sem cifra e sem o .env (guarde a STORAGE_KEY à parte)" >&2
fi
chmod 600 "$file"
echo "$(date -u +%FT%TZ) backup: $file ($(du -h "$file" | cut -f1))"

# 3) cópia fora do servidor
if [ -n "$REMOTE" ]; then
  if [ -z "$PASS" ]; then
    echo "BACKUP_RCLONE_REMOTE exige BACKUP_PASSPHRASE: o backup não sai do servidor sem cifra" >&2
    exit 1
  fi
  rclone copy "$file" "$REMOTE" --quiet
  rclone delete "$REMOTE" --min-age "${REMOTE_KEEP}d" --include 'automine-*.tar.gz*' --quiet || true
  echo "copiado para $REMOTE"
fi

# 4) apaga os backups locais antigos
find "$OUT" -maxdepth 1 -name 'automine-*.tar.gz*' -mtime +"$KEEP" -delete
