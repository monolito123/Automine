#!/usr/bin/env bash
# Mostra se o robô e o WhatsApp estão no ar.
#
#   bash deploy/status.sh
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
token=$(grep -E '^GATEWAY_TOKEN=' .env 2>/dev/null | tail -n1 | cut -d= -f2-)

echo "Bot:      $(curl -fsS --max-time 5 http://127.0.0.1:8080/health 2>/dev/null || echo 'FORA DO AR')"
echo "Gateway:  $(curl -fsS --max-time 5 -H "x-gateway-token: $token" http://127.0.0.1:3000/status 2>/dev/null || echo 'FORA DO AR')"
echo
echo "Leitura rápida:"
echo "  • \"connected\":true  → o número do robô está conectado ao WhatsApp"
echo "  • \"qr_available\":true → falta parear: rode  docker compose logs -f gateway  e escaneie o QR code"
echo "  • \"fila_envio\" alto no bot → mensagens esperando o WhatsApp reconectar"
if [ -d backups ]; then
  last=$(ls -1t backups/automine-* 2>/dev/null | head -n1)
  echo
  echo "Último backup: ${last:-nenhum}"
fi
