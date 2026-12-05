/**
 * Entrada do Worker. Tudo que importa acontece no Durable Object `AutomineBot` (um só, chamado "automine"):
 * o Worker só encaminha o gateway e o /health para ele (pedidos sem o token param aqui) e, pelo cron, garante que o
 * alarme do robô está marcado.
 */
import { loadSettings } from "./config";
import { AutomineBot, type WorkerEnv } from "./durable";
import { gatekeep } from "./gateway/protocol";

export { AutomineBot };

function bot(env: WorkerEnv): DurableObjectStub<AutomineBot> {
  return env.BOT.get(env.BOT.idFromName("automine"));
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async fetch(request, env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const toBot = path === "/gateway" || path.startsWith("/gateway/") || path === "/health";
    if (!toBot && path !== "/" && path !== "") return text("não encontrado", 404);
    let token: string;
    try {
      token = loadSettings(env).gateway_token;
    } catch (exc) {
      console.error("configuração inválida:", exc);
      return text("Automine: configuração inválida — veja os logs do Worker (npx wrangler tail).", 503);
    }
    if (!toBot) return text("Automine — robô de WhatsApp no ar.");
    return (await gatekeep(request, token)) ?? bot(env).fetch(request);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(bot(env).wake());
  },
} satisfies ExportedHandler<WorkerEnv>;
