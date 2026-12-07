/**
 * Protocolo entre o gateway do WhatsApp (celular Android com Termux, ou um PC, rodando o Baileys) e o robô no Durable
 * Object. Quem abre a conexão é o gateway: um WebSocket de saída para `wss://<worker>/gateway`, com o cabeçalho
 * `Authorization: Bearer <GATEWAY_TOKEN>`. Nenhuma porta aberta no celular, nenhum servidor alugado.
 *
 * Gateway → robô (quadros de texto, JSON):
 * - `{"type":"hello","version":1,"device":"…"}` ao conectar;
 * - `{"type":"connection","status":"open|close|logged_out|connecting","me":"5511…"}` — estado do WhatsApp;
 * - `{"type":"event","data":{...InboundPayload}}` — mensagem recebida (`data.event: message`) ou resposta da equipe
 *   pelo próprio celular (`data.event: human_reply`). Com arquivo, o mesmo objeto vai num quadro BINÁRIO:
 *   `[4 bytes: tamanho do cabeçalho, big-endian][cabeçalho JSON][bytes do arquivo]`;
 * - `{"type":"ack","id":123,"wa":"<id da mensagem no WhatsApp>"}` — mensagem da fila enviada;
 * - `{"type":"nack","id":123,"error":"…","retryable":true}` — não deu para enviar;
 * - `{"type":"ping"}` — respondido com `{"type":"pong"}` sem acordar o robô.
 *
 * Robô → gateway:
 * - `{"type":"welcome","version":1}`;
 * - `{"type":"done","ref":"<id do evento>"}` — evento gravado e tratado (o gateway guarda o evento até receber isto e
 *   reenvia depois de uma reconexão; o robô ignora repetidos pelo id);
 * - `{"type":"send","id":123,"to":"5511…","kind":"text","text":"…"}`;
 * - `{"type":"send","id":124,"to":"5511…","kind":"document","text":"legenda","filename":"…","mime":"…","file":"/gateway/file/124"}`
 *   — o gateway baixa os bytes com o mesmo token. O `id` é a chave de deduplicação: o gateway não envia duas vezes o
 *   mesmo `id` (se o `ack` se perdeu, responde de novo com o id do WhatsApp guardado).
 */
import type { InboundPayload } from "../bot/context";
import type { Dispatch } from "../bot/transport";

export const PROTOCOL_VERSION = 1;
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';
/** Maior arquivo aceito num quadro binário (o Durable Object recebe mensagens de até 32 MiB). */
export const MAX_BINARY_FRAME = 31 * 1024 * 1024;
/** Maior cabeçalho JSON de um quadro binário (o texto extraído pelo gateway vai nele). */
export const MAX_FRAME_HEADER = 2 * 1024 * 1024;

export type GatewayFrame =
  | { type: "hello"; version?: number; device?: string }
  | { type: "connection"; status?: string | null; me?: string | null }
  | { type: "event"; data: InboundPayload }
  | { type: "ack"; id: number; wa?: string | null }
  | { type: "nack"; id: number; error?: string | null; retryable?: boolean }
  | { type: "ping" };

export type BotFrame =
  | { type: "welcome"; version: number }
  | { type: "done"; ref: string }
  | ({ type: "send"; file?: string } & Dispatch)
  | { type: "pong" };

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

function asFrame(value: unknown): GatewayFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new FrameError("quadro não é um objeto JSON");
  const frame = value as { type?: unknown };
  if (typeof frame.type !== "string") throw new FrameError("quadro sem tipo");
  switch (frame.type) {
    case "hello":
    case "connection":
    case "ping":
      return value as GatewayFrame;
    case "event": {
      const data = (value as { data?: unknown }).data;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new FrameError("evento sem dados");
      return value as GatewayFrame;
    }
    case "ack":
    case "nack": {
      const id = Number((value as { id?: unknown }).id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new FrameError(`${frame.type} sem id válido`);
      return { ...(value as object), id } as GatewayFrame;
    }
    default:
      throw new FrameError(`tipo de quadro desconhecido: ${String(frame.type).slice(0, 40)}`);
  }
}

/** Quadro de texto do gateway. */
export function parseTextFrame(text: string): GatewayFrame {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FrameError("JSON inválido");
  }
  return asFrame(value);
}

/** Quadro binário: [tamanho do cabeçalho (4 bytes, big-endian)][cabeçalho JSON][bytes do arquivo]. */
export function parseBinaryFrame(data: ArrayBuffer | Uint8Array): { frame: GatewayFrame; media: Uint8Array } {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 4) throw new FrameError("quadro binário curto demais");
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
  if (size === 0 || 4 + size > bytes.length || size > MAX_FRAME_HEADER) throw new FrameError("cabeçalho do quadro binário inválido");
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + size)));
  } catch {
    throw new FrameError("cabeçalho do quadro binário não é JSON");
  }
  const frame = asFrame(header);
  if (frame.type !== "event") throw new FrameError("quadro binário precisa ser um evento");
  return { frame, media: bytes.subarray(4 + size) };
}

/** Monta um quadro binário (usado pelo gateway e pelos testes). */
export function encodeBinaryFrame(header: object, media: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + media.length);
  new DataView(out.buffer).setUint32(0, head.length, false);
  out.set(head, 4);
  out.set(media, 4 + head.length);
  return out;
}

export function sendFrame(d: Dispatch): BotFrame {
  return d.kind === "document" ? { type: "send", ...d, file: `/gateway/file/${d.id}` } : { type: "send", ...d };
}

/** Token enviado pelo gateway (`Authorization: Bearer …` ou `x-gateway-token`); confira com `tokensMatch`. */
export function bearerToken(request: Request): string {
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1]!.trim() : (request.headers.get("x-gateway-token") || "").trim();
}

/** Compara o token em tempo constante (compara os SHA-256: nem o tamanho do token vaza). */
export async function tokensMatch(given: string, expected: string): Promise<boolean> {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/**
 * Porteiro do Worker para os endereços do robô (`/gateway…` e `/health`): sem o token certo, a resposta sai daqui, sem
 * acordar o Durable Object. Cada pedido ao objeto conta na cota diária do plano gratuito, a mesma das mensagens do
 * WhatsApp; assim um curioso ou um robô de busca insistindo no endereço público não para o atendimento.
 * Devolve `null` quando o pedido pode seguir para o robô.
 */
export async function gatekeep(request: Request, token: string): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (await tokensMatch(bearerToken(request), token)) return null;
  if (path === "/health") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  if (!token) return new Response("GATEWAY_TOKEN não configurado (wrangler secret put GATEWAY_TOKEN)", { status: 503, headers });
  return new Response("token inválido", { status: 401, headers });
}
