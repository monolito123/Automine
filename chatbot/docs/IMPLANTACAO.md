# Colocar o robô no ar (Oracle Cloud, plano gratuito)

Tempo: cerca de uma hora. Custo: R$ 0 (só o chip do número do robô).

## O que você precisa

- Um **número de WhatsApp só para o robô**, num celular que fique com a equipe. Veja o porquê em [WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md).
- Uma conta na **Oracle Cloud**. Ela pede cartão para conferir a identidade, mas os recursos "Always Free" não são cobrados.
- O cartão da Automine para a faturação, se for fazer o passo 3 (recomendado).
- Uma conta gratuita no **Healthchecks.io**, para saber se o robô cair (passo 9, recomendado).

## 1. Criar a conta e escolher a região

Em [oracle.com/cloud/free](https://www.oracle.com/cloud/free/), crie a conta. A **região inicial (home region) não muda depois**, e os recursos gratuitos só existem nela. Escolha **Brazil East (São Paulo)** ou **Brazil Southeast (Vinhedo)**.

## 2. O que é gratuito

Valores da página oficial da Oracle ([Always Free Resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm)), conferidos em dezembro de 2026:

| Recurso | Limite gratuito |
|---|---|
| Máquina ARM (Ampere A1) | **2 núcleos (OCPU) e 12 GB de memória** no total, em 1 ou 2 máquinas |
| Máquina AMD (E2.1.Micro) | 2 máquinas de 1/8 de núcleo e 1 GB de memória |
| Disco (Block Volume) | 200 GB no total, incluindo o disco de sistema (mínimo de 47 GB por máquina) |
| Object Storage | 20 GB (serve para os backups) |
| Tráfego de saída | 10 TB por mês |

O robô usa menos de 1 GB de memória, então a máquina ARM sobra. Antes de 2026 o limite ARM era de 4 núcleos e 24 GB, e muitos tutoriais ainda citam esse número.

## 3. Atenção: a Oracle pode recuperar máquina "parada"

Pela regra oficial, uma máquina Always Free pode ser recuperada se, durante 7 dias, ficar com uso de CPU (percentil 95) abaixo de 20%, uso de rede abaixo de 20% e, nas máquinas ARM, uso de memória abaixo de 20%. Um robô de atendimento é leve e cai nessa regra.

O que fazer:

1. **Recomendado:** converta a conta para **Pay As You Go** (menu Billing → Upgrade). A Oracle diz que não cobra os recursos Always Free depois da conversão e cobra só o que passar dos limites. Usuários relatam que contas pagas não sofrem a recuperação por ociosidade e têm menos erros de falta de capacidade. A página oficial não diz isso. Crie também um **alerta de orçamento** (Billing → Budgets) com valor baixo, para ser avisado de qualquer cobrança.
2. **Obrigatório em qualquer caso:** ligue o **backup fora da máquina** (passo 8). Com ele, refazer tudo numa máquina nova leva uns 15 minutos.

Não use scripts que "gastam CPU à toa" para fugir da regra. Eles consomem recurso sem necessidade e podem violar os termos da Oracle.

## 4. Criar a máquina

Menu **Compute → Instances → Create instance**:

- **Image:** Ubuntu 24.04 (ou 22.04).
- **Shape:** Ampere → `VM.Standard.A1.Flex`, **2 OCPU e 12 GB**.
- **Networking:** a rede padrão, com IP público (só para o SSH; nenhuma outra porta é aberta).
- **SSH keys:** baixe a chave privada e guarde bem.

Se aparecer **"Out of host capacity"**, tente outro *availability domain*, tente mais tarde ou faça o passo 3, que dá prioridade.

Em último caso, a máquina AMD de 1 GB também roda o robô: o script cria memória virtual (swap), mas a leitura de fotos por OCR fica lenta.

## 5. Instalar

No seu computador:

```bash
ssh -i caminho/da/chave.key ubuntu@IP_DA_MAQUINA
```

Na máquina:

```bash
git clone https://github.com/monolito123/Automine.git
```

```bash
cd Automine/chatbot && bash deploy/oracle-setup.sh
```

Se o repositório for privado, crie na máquina uma chave SSH (`ssh-keygen -t ed25519`). Cadastre a chave pública como **Deploy key somente leitura** no GitHub (Settings → Deploy keys) e clone com `git clone git@github.com:monolito123/Automine.git`.

O script instala o Docker, gera o `.env` com senhas novas, sobe o robô e agenda o backup diário. **Nenhuma porta é aberta para a internet.**

## 6. Preencher o `.env`

```bash
nano ~/Automine/chatbot/.env
```

Preencha pelo menos:

| Variável | O que é |
|---|---|
| `ADMIN_NUMBERS` | celular(es) da equipe com DDI e DDD, ex.: `5511911468446`. Vazio = a conversa "Mensagem para você" do próprio número do robô |
| `COMPANY_CNPJ`, `COMPANY_ENDERECO` | dados da Automine no contrato e nas faturas |
| `COMPANY_REPRESENTANTE_NOME`, `COMPANY_REPRESENTANTE_CPF` | quem assina pela Automine |
| `COMPANY_PIX_CHAVE` | chave PIX que recebe as comissões |

Os demais campos têm valores padrão explicados no próprio arquivo, como prazos, alçada de aprovação por silêncio e política de assinatura. Depois de salvar, aplique:

```bash
docker compose up -d
```

**Guarde num cofre de senhas** a `STORAGE_KEY` e a `BACKUP_PASSPHRASE` do `.env`. Sem elas, os documentos cifrados e os backups não abrem.

## 7. Conectar o WhatsApp do robô

```bash
docker compose logs -f gateway
```

No celular do robô: **WhatsApp → Aparelhos conectados → Conectar um aparelho**, e escaneie o QR code que aparece no terminal. Ele se renova sozinho a cada poucos segundos. Para sair dos logs, use `Ctrl+C`.

Se preferir, use um **código de 8 dígitos** em vez do QR: ponha `PAIRING_PHONE=55DDDNUMERO` no `.env`, rode `docker compose up -d` e veja o código nos logs. No celular, toque em "Conectar com número de telefone".

Para conferir:

```bash
bash deploy/status.sh
```

Depois, de outro celular, mande "oi" para o número do robô: ele responde com o cadastro. Do celular da equipe, mande `/status`.

> O WhatsApp desconecta os aparelhos conectados se o celular principal ficar **14 dias sem uso**. Abra o WhatsApp no celular do robô pelo menos uma vez por semana.

## 8. Backups

O backup diário roda às 03:30 (Brasília) e guarda os últimos 14 dias em `chatbot/backups/`. Ele leva o banco, os documentos (já cifrados), a sessão do WhatsApp e o `.env`, tudo cifrado com a `BACKUP_PASSPHRASE`.

A cópia fora da máquina guarda 30 dias (`BACKUP_REMOTE_KEEP_DAYS`). Não passe de 30 em nenhum dos dois prazos: o Anexo IV do contrato promete que as cópias de segurança de documentos eliminados saem no rodízio seguinte, em até 30 dias. O script avisa se passar.

Para proteger contra a perda da máquina, mande uma cópia para **fora** dela com o `rclone`, que já vem instalado. Duas opções gratuitas:

**Object Storage da Oracle (20 GB grátis):**

1. Crie um bucket `automine-backups` em Storage → Buckets e anote o **Namespace** que aparece nos detalhes.
2. Em Perfil → **Customer secret keys**, gere uma chave e anote o *access key* e o *secret*.
3. Na máquina:

```bash
rclone config create oracle s3 provider=Other access_key_id=ACCESS secret_access_key=SECRET region=sa-saopaulo-1 endpoint=https://NAMESPACE.compat.objectstorage.sa-saopaulo-1.oraclecloud.com
```

Troque `sa-saopaulo-1` por `sa-vinhedo-1` se a sua região for Vinhedo.

**Cloudflare R2 (10 GB grátis; a Automine já usa Cloudflare):** crie o bucket e um token de API do R2 no painel. Depois:

```bash
rclone config create r2 s3 provider=Cloudflare access_key_id=ACCESS secret_access_key=SECRET endpoint=https://ID_DA_CONTA.r2.cloudflarestorage.com
```

Em seguida, no `.env`, coloque `BACKUP_RCLONE_REMOTE=oracle:automine-backups` (ou `r2:automine-backups`) e teste:

```bash
bash deploy/backup.sh
```

### Restaurar (na mesma máquina ou numa nova)

Numa máquina nova, faça os passos 4 e 5. Antes de restaurar, **desligue a máquina antiga**, se ela ainda existir: duas cópias com a mesma sessão do WhatsApp brigam entre si. Depois traga o backup:

```bash
rclone copy oracle:automine-backups/automine-AAAAMMDD-HHMMSS.tar.gz.gpg backups/
```

```bash
bash deploy/restore.sh backups/automine-AAAAMMDD-HHMMSS.tar.gz.gpg
```

O script pede a senha do backup se a do `.env` novo não servir. Ele traz de volta o banco, os documentos, o `.env` original e a sessão do WhatsApp, sem precisar parear de novo se a sessão ainda for válida. Os dados que estavam na máquina ficam guardados em `data.antes-da-restauracao-*`.

## 9. Monitor externo (gratuito)

Se a máquina cair, o robô não consegue avisar ninguém. Por isso ele manda um sinal a cada 5 minutos para um serviço de fora, que avisa a equipe quando os sinais param ou chegam com falha.

1. Crie uma conta em [healthchecks.io](https://healthchecks.io). O plano gratuito (Hobbyist) monitora até 20 verificações; o robô usa uma.
2. Crie uma verificação, por exemplo "Robô Automine", com agenda simples: **Period** de 5 minutos e **Grace Time** de 5 minutos.
3. Em **Integrations**, confira quem recebe o aviso. O e-mail da conta já vem configurado; veja ali os outros canais que o plano oferece.
4. Copie a URL de ping da verificação (`https://hc-ping.com/…`) para o `.env`, em `HEALTHCHECK_URL`, e aplique:

```bash
docker compose up -d
```

5. Do celular da equipe, mande `/status`: a linha "Monitor externo" mostra o último sinal.

| Situação | Quando chega o aviso |
|---|---|
| Máquina, Docker ou robô fora do ar, ou servidor sem internet | depois de 10 minutos sem sinal (Period + Grace Time) |
| WhatsApp desconectado, inclusive o aparelho removido no celular | 3 minutos depois de o robô perceber |
| Fila de envio parada: mensagem esperando há mais de 10 minutos sem nenhum envio nesse tempo | 3 minutos depois |
| Rotinas agendadas (lembretes, bloqueios, faturas) falhando seguidamente | 3 minutos depois |

Os 3 minutos de tolerância evitam alarme falso numa reconexão rápida do WhatsApp. Um lote grande de mensagens saindo devagar (o gateway envia até 20 por minuto) não conta como fila parada. Quando tudo volta ao normal, o próximo sinal fecha o alerta.

O sinal leva só o estado técnico, como "WhatsApp: desconectado" ou o número de mensagens na fila. Nunca leva mensagens, telefones ou dados de clientes.

## 10. Atualizar

```bash
bash deploy/update.sh
```

O script faz backup, baixa a versão nova, reconstrói e reinicia, em cerca de um minuto. Mensagens que chegarem durante a troca ficam guardadas pelo gateway e são entregues quando o robô volta.

## 11. Rodar num computador do escritório (piloto sem nuvem)

Funciona em qualquer Linux, ou no Windows com WSL. Também serve para testar antes da nuvem:

```bash
bash scripts/setup.sh
```

Depois, em dois terminais na pasta `chatbot/`:

```bash
.venv/bin/python -m automine_bot
```

```bash
node --env-file=.env gateway/src/index.js
```

O computador precisa ficar ligado. Para o dia a dia, a nuvem é melhor.

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| `status.sh` mostra `"qr_available":true` | Falta parear: passo 7 |
| O robô diz que o WhatsApp foi desconectado no celular | Alguém removeu o aparelho no celular. Rode `docker compose logs -f gateway` e escaneie o QR de novo |
| O número foi banido | Veja [WHATSAPP-SEM-API.md](WHATSAPP-SEM-API.md#se-o-número-for-bloqueado) |
| Os containers não acessam a internet | Confira se as regras do Docker vêm antes do `REJECT` em `sudo iptables -L FORWARD -n --line-numbers`, depois rode `sudo systemctl restart docker` |
| Erros ou respostas estranhas | `docker compose logs --tail 200 bot`. A equipe também recebe um aviso no WhatsApp a cada erro |
| Alerta do monitor externo | No Healthchecks.io, o evento de falha da verificação traz o motivo. Na máquina, rode `bash deploy/status.sh`. Se os sinais simplesmente pararam, a máquina, o Docker ou a internet do servidor caíram (veja o passo 3) |
| Disco cheio | `docker system prune -f` e confira a pasta `backups/` |
| Mensagens recebidas com o robô fora do ar | Ficam em `data/whatsapp/inbound-nao-entregues.jsonl` e são reenviadas sozinhas a cada 5 minutos |
