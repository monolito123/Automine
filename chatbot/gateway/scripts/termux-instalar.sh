#!/usr/bin/env sh
# Instala o gateway num celular Android com Termux (instale o Termux pelo F-Droid ou GitHub, não pela Play Store).
# Rode dentro da pasta chatbot/gateway:  sh scripts/termux-instalar.sh
set -e
cd "$(dirname "$0")/.."
pkg update -y
# Node.js, pdftotext/pdftoppm (poppler) e OCR (tesseract): a leitura dos documentos fica no próprio celular, de graça
pkg install -y nodejs-lts poppler tesseract
# OCR em português (o pacote do Termux traz só o inglês)
TESSDATA="${PREFIX}/share/tessdata"
if [ -d "$TESSDATA" ] && [ ! -f "$TESSDATA/por.traineddata" ]; then
  curl -fsSL -o "$TESSDATA/por.traineddata" https://github.com/tesseract-ocr/tessdata_fast/raw/main/por.traineddata \
    || echo "Aviso: não baixei o OCR em português; o gateway usa o inglês e o robô completa a leitura."
fi
npm ci --omit=dev
[ -f .env ] || cp .env.example .env
# liga sozinho quando o celular reiniciar (precisa do app Termux:Boot, aberto uma vez)
mkdir -p "$HOME/.termux/boot"
cat > "$HOME/.termux/boot/automine-gateway" <<BOOT
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd "$(pwd)" && sh scripts/rodar.sh >> "$(pwd)/gateway.log" 2>&1
BOOT
chmod +x "$HOME/.termux/boot/automine-gateway"
echo
echo "Pronto. Agora:"
echo "  1. nano .env   → preencha BOT_URL e GATEWAY_TOKEN"
echo "  2. npm run parear -- 55DDDNUMERO   → digite o código em WhatsApp > Aparelhos conectados"
echo "  3. depois de conectado: Ctrl+C e  sh scripts/rodar.sh  (ou reinicie o celular: o Termux:Boot liga sozinho)"
echo "Desative a otimização de bateria do Termux (Configurações > Apps > Termux > Bateria > Sem restrições)."
