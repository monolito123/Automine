#!/usr/bin/env sh
# Mantém o gateway sempre ligado: reinicia sozinho se cair. Serve no celular (Termux) e em PC Linux/macOS.
#   sh scripts/rodar.sh            (ou: npm run rodar)
# No Termux, segura o celular acordado (termux-wake-lock) enquanto roda.
cd "$(dirname "$0")/.." || exit 1
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock; fi
while true; do
  node src/index.js "$@"
  code=$?
  if [ "$code" -eq 3 ]; then
    echo "Outro gateway assumiu a conexão com o robô; este fica desligado."
    exit 3
  fi
  echo "Gateway parou (código $code); reiniciando em 10 s..."
  sleep 10
done
