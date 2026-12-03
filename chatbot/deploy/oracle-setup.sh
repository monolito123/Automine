#!/usr/bin/env bash
# Prepara uma VM Ubuntu 22.04/24.04 da Oracle Cloud (Always Free: Ampere A1 ARM ou AMD Micro) para o robô.
# Rode na VM, como o usuário "ubuntu", na pasta chatbot do projeto:
#
#   git clone https://github.com/monolito123/Automine.git
#   cd Automine/chatbot && bash deploy/oracle-setup.sh
#
# O que faz: instala Docker, cria swap em máquinas pequenas, gera o .env com segredos novos,
# sobe o bot e o gateway e agenda o backup diário. Não abre nenhuma porta para a internet.
set -euo pipefail
cd "$(dirname "$0")/.."
HERE=$(pwd)
if [ "$(id -u)" = 0 ]; then
  echo "Rode como o usuário ubuntu (não como root): o script usa sudo quando precisa." >&2
  exit 1
fi
step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

step "1/5 Pacotes: Docker, git, gpg, sqlite3 e rclone"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2 git gnupg sqlite3 rclone curl
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"  # vale a partir do próximo login (até lá o script usa sudo)

step "2/5 Memória virtual (swap) em máquinas com pouca RAM"
mem_mb=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
if [ "$mem_mb" -lt 4000 ] && ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  echo "swap de 2 GB criado (RAM: ${mem_mb} MB)"
else
  echo "RAM: ${mem_mb} MB — swap não é necessário"
fi

step "3/5 Configuração (.env com segredos novos e pastas de dados)"
bash scripts/setup.sh --docker

step "4/5 Construindo e subindo o bot e o gateway (a primeira vez leva alguns minutos)"
sudo docker compose up -d --build

step "5/5 Backup diário às 03:30 de Brasília"
echo "30 6 * * * $USER cd $HERE && bash deploy/backup.sh >> $HERE/backups/backup.log 2>&1" \
  | sudo tee /etc/cron.d/automine-backup >/dev/null
sudo chmod 644 /etc/cron.d/automine-backup

cat <<EOF

Pronto! Agora:
  1. Preencha os dados da Automine e o número da equipe:   nano $HERE/.env
     (ADMIN_NUMBERS, COMPANY_CNPJ, COMPANY_REPRESENTANTE_NOME, COMPANY_ENDERECO, COMPANY_PIX_CHAVE)
     e aplique:                                             sudo docker compose up -d
  2. Conecte o WhatsApp do robô:                            sudo docker compose logs -f gateway
     No celular do robô: WhatsApp > Aparelhos conectados > Conectar um aparelho > escaneie o QR code.
     (Prefere código de 8 dígitos? Ponha PAIRING_PHONE=55DDDNUMERO no .env e rode o passo 1 de novo.)
  3. Confira:                                               bash deploy/status.sh
  4. Guarde num cofre de senhas a STORAGE_KEY e a BACKUP_PASSPHRASE que estão no .env.

Depois de sair e entrar de novo no SSH, os comandos docker funcionam sem sudo.
EOF
