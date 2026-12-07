/**
 * O Durable Object do robô: um só objeto ("automine") guarda o banco SQLite, os documentos cifrados e a conexão com o
 * gateway do WhatsApp. Este arquivo só liga o núcleo (core.ts) ao Durable Object:
 *
 * - `/gateway`: o gateway (celular com Termux ou PC) abre um WebSocket de saída com `Authorization: Bearer <token>`.
 *   O WebSocket é hibernável: parado, o objeto dorme e não conta tempo; o ping do gateway é respondido sem acordá-lo;
 * - `/gateway/file/<id>`: o gateway baixa o PDF de um documento da fila (mesmo token);
 * - `/gateway/restaurar`: volta o banco a um instante dos últimos 30 dias (`npm run restaurar` no gateway, mesmo token);
 * - `/health`: com o token, a situação completa (sem ele, o Worker responde `{"ok":true}` sem chegar aqui);
 * - `alarm()`: rotinas, monitor externo, novas tentativas de envio — sempre com o próximo alarme marcado;
 * - `wake()`: chamado pelo cron a cada 30 min, só garante que há alarme marcado.
 */
import { DurableObject } from "cloudflare:workers";
import { buildServices, setupDatabase, type AiLike } from "./app";
import { loadSettings } from "./config";
import { BotCore, MIN_WAKE, RestoreError, type GatewaySocket, type Host } from "./core";
import { DurableSql } from "./db/sql";
import { PING, PONG, bearerToken } from "./gateway/protocol";

export interface WorkerEnv {
  BOT: DurableObjectNamespace<AutomineBot>;
  AI?: Ai;
  [name: string]: unknown;
}

const TAG = "gateway";

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export class AutomineBot extends DurableObject<WorkerEnv> {
  // campos e métodos privados de verdade (#): só `fetch`, os eventos e `wake` ficam visíveis para o RPC
  readonly #core: BotCore;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    const sql = new DurableSql(ctx.storage);
    const sv = buildServices(loadSettings(env), sql, { ai: (env.AI ?? null) as AiLike | null });
    const host: Host = {
      sockets: () => ctx.getWebSockets(TAG).filter((ws) => ws.readyState === WebSocket.OPEN),
      lastSeen: (ws: GatewaySocket) => {
        const socket = ws as WebSocket;
        const ping = ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
        const since = Number((socket.deserializeAttachment() as { since?: number } | null)?.since ?? 0);
        return Math.max(ping, since) || null;
      },
      getAlarm: () => ctx.storage.getAlarm(),
      setAlarm: (at) => ctx.storage.setAlarm(at),
      sync: () => ctx.storage.sync(),
      bookmarkForTime: (at) => ctx.storage.getBookmarkForTime(at),
      restoreOnNextSession: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
      // depois da resposta: o abort reinicia o objeto, que volta já restaurado
      restart: (reason) => void setTimeout(() => ctx.abort(reason), 1000),
    };
    this.#core = new BotCore(sv, host);
    // o ping do gateway é respondido pela própria Cloudflare, sem acordar o objeto (e sem contar tempo)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(async () => {
      setupDatabase(sql);
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + MIN_WAKE);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/gateway") return this.#acceptGateway(request);
    if (path === "/gateway/restaurar") return this.#restore(request);
    if (path.startsWith("/gateway/file/")) return this.#serveFile(request, path.slice("/gateway/file/".length));
    if (path === "/health") return this.#health(request);
    return text("não encontrado", 404);
  }

  async #acceptGateway(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return text("este endereço só aceita a conexão WebSocket do gateway", 426);
    }
    if (!this.#core.sv.settings.gateway_token) return text("GATEWAY_TOKEN não configurado (wrangler secret put GATEWAY_TOKEN)", 503);
    if (!(await this.#core.authorized(bearerToken(request)))) return text("token inválido", 401);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [TAG]);
    server.serializeAttachment({ since: Date.now() });
    await this.#core.connected(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async #serveFile(request: Request, idText: string): Promise<Response> {
    if (!(await this.#core.authorized(bearerToken(request)))) return text("token inválido", 401);
    const id = Number(idText);
    const file = /^\d{1,15}$/.test(idText) && id > 0 ? await this.#core.file(id) : null;
    if (!file) return text("não encontrado", 404);
    return new Response(file.data, {
      headers: {
        "content-type": file.mime,
        "content-length": String(file.data.length),
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        "cache-control": "no-store",
      },
    });
  }

  async #restore(request: Request): Promise<Response> {
    if (!(await this.#core.authorized(bearerToken(request)))) return text("token inválido", 401);
    if (request.method !== "POST") return text("use POST", 405);
    let body: { quando?: unknown; marcador?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return text("corpo JSON inválido", 400);
    }
    try {
      const done = await this.#core.restore({
        at: typeof body.quando === "number" ? body.quando : undefined,
        bookmark: typeof body.marcador === "string" ? body.marcador : undefined,
      });
      return Response.json({ ok: true, marcador: done.bookmark, desfazer: done.undo }, { headers: { "cache-control": "no-store" } });
    } catch (exc) {
      if (exc instanceof RestoreError) return text(exc.message, 400);
      throw exc;
    }
  }

  async #health(request: Request): Promise<Response> {
    const full = await this.#core.authorized(bearerToken(request));
    const body = full ? await this.#core.status() : { ok: true };
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.#core.message(ws, message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(); // completa o fechamento (sem efeito se a Cloudflare já respondeu)
    } catch {
      // já fechada
    }
    await this.#core.closed(ws, `gateway desconectado (código ${code}${reason ? `: ${reason}` : ""})`);
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.#core.closed(ws, `erro na conexão do gateway: ${error instanceof Error ? error.message : String(error)}`);
  }

  override async alarm(): Promise<void> {
    await this.#core.alarm();
  }

  /** Rede de segurança chamada pelo cron. */
  async wake(): Promise<void> {
    await this.#core.wake();
  }
}
