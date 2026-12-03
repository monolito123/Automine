# Gateway do WhatsApp (Node + Baileys): conecta o número do robô como "aparelho conectado",
# sem a API oficial, e repassa as mensagens ao bot pela rede interna do Docker.
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

# Usuário sem privilégios ("node", uid 1000). A sessão do WhatsApp fica no volume /data.
RUN mkdir -p /data && chown node:node /data
USER node

ENV GATEWAY_HOST=0.0.0.0 GATEWAY_PORT=3000 AUTH_DIR=/data/session
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/index.js"]
