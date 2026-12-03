#!/usr/bin/env bash
# Atualiza o robô para a versão mais nova do Git: faz backup antes, reconstrói e reinicia (cerca de 1 minuto).
#
#   bash deploy/update.sh
#
# Mensagens que chegarem durante a troca ficam guardadas pelo gateway e são entregues quando o bot voltar.
set -euo pipefail
cd "$(dirname "$0")/.."
DOCKER=docker
docker info >/dev/null 2>&1 || DOCKER="sudo docker"

bash deploy/backup.sh
git pull --ff-only
$DOCKER compose up -d --build
$DOCKER image prune -f >/dev/null
$DOCKER compose ps
