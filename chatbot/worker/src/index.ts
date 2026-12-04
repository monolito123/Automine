/**
 * Entrada do Worker. Tudo que importa acontece no Durable Object `AutomineBot` (um só, chamado "automine"):
 * o Worker só encaminha o gateway e o /health para ele e, pelo cron, garante que o alarme do robô está marcado.
 */
import { loadSettings } from "./config";
import { AutomineBot, type WorkerEnv } from "./durable";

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
    if (path === "/gateway" || path.startsWith("/gateway/") || path === "/health") return bot(env).fetch(request);
    if (path === "/" || path === "") {
      try {
        loadSettings(env);
      } catch (exc) {
        console.error("configuração inválida:", exc);
        return text("Automine: configuração inválida — veja os logs do Worker (npx wrangler tail).", 503);
      }
      return text("Automine — robô de WhatsApp no ar.");
    }
    return text("não encontrado", 404);
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(bot(env).wake());
  },
} satisfies ExportedHandler<WorkerEnv>;
