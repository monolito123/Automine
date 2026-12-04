import { defineConfig } from "vitest/config";

// Os testes rodam no Node com o SQLite embutido (node:sqlite) no lugar do SQLite do Durable Object:
// a lógica do robô não depende de nada exclusivo do Cloudflare (IA, PDF e WebSocket entram como dependências).
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
