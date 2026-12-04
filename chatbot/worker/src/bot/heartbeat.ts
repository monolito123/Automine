/**
 * Monitor externo do robô: se o Worker parar de rodar as rotinas, o próprio robô não consegue avisar ninguém.
 *
 * Um serviço gratuito de “dead man's switch” (por exemplo o Healthchecks.io, com 20 verificações no plano gratuito)
 * recebe um sinal a cada HEALTHCHECK_MINUTES. Se os sinais param — alarme do Durable Object parado, conta suspensa,
 * erro de implantação — o serviço avisa a equipe por e-mail ou outro canal configurado nele, de fora da Cloudflare.
 *
 * Quando o robô está vivo mas os clientes não estão sendo atendidos — celular do gateway desconectado, fila de envio
 * parada (há mensagem esperando há mais de 10 minutos e nada saiu nesse tempo) ou rotinas agendadas falhando —, o sinal
 * vai para `<url>/fail` e o serviço avisa na hora. Problemas curtos, como a reconexão que o WhatsApp faz sozinho, têm
 * 3 minutos de tolerância. Um lote grande saindo devagar (o gateway envia no máximo 20 mensagens por minuto) não é fila
 * parada.
 *
 * O sinal leva só o estado técnico (ex.: “WhatsApp: desconectado”, número de mensagens, nome do erro); nunca o texto de
 * mensagens, números de telefone ou dados de clientes.
 */
import { MINUTE, type Ts } from "../timeutil";
import type { Services } from "./context";

export const GRACE = 3 * MINUTE; // desconexão curta (o WhatsApp reconecta sozinho) não dispara alarme
export const STUCK = 10 * MINUTE; // mensagem na fila há mais tempo que isso = envio parado
const TIMEOUT_MS = 10_000;
const MAX_BODY = 1000; // bytes

/** (saudável, descrição): WhatsApp conectado, fila de envio andando e rotinas rodando — o que o cliente sente. */
export async function health(sv: Services): Promise<[boolean, string]> {
  const problems: string[] = [];
  if (sv.state.get("whatsapp_ok") === false) {
    problems.push(`WhatsApp: ${String(sv.state.get("gateway") || "desconectado").slice(0, 150)}`);
  }
  const limit = sv.now() - STUCK;
  const [waiting, lastSent] = await sv.db.session((s) => {
    const w = Number(s.scalar("SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL AND failed_at IS NULL AND created_at < ?", limit) ?? 0);
    const last = w ? (s.scalar<number>("SELECT MAX(sent_at) FROM outbox") ?? null) : null;
    return [w, last] as const;
  });
  if (waiting && (lastSent === null || lastSent < limit)) {
    problems.push(
      `envio parado: ${waiting} mensagem(ns) esperando há mais de ${Math.floor(STUCK / MINUTE)} minutos, sem nenhum envio nesse tempo`,
    );
  }
  const tickError = sv.state.get<string>("tick_error");
  if (tickError) problems.push(`rotinas agendadas com erro (${tickError}) — veja os logs do Worker`);
  return [problems.length === 0, problems.join("; ") || "ok"];
}

/** Corta em até `max` bytes sem quebrar um caractere no meio (como decode(errors="ignore")). */
export function cutUtf8(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export type PingFn = (url: string, healthy: boolean, body: string) => Promise<boolean>;

export async function ping(url: string, healthy: boolean, body: string): Promise<boolean> {
  const target = url.replace(/\/+$/, "") + (healthy ? "" : "/fail");
  try {
    const response = await fetch(target, {
      method: "POST",
      body: cutUtf8(body, MAX_BODY),
      headers: { "User-Agent": "automine-bot", "Content-Type": "text/plain; charset=utf-8" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.status >= 200 && response.status < 300;
  } catch (exc) {
    // monitor fora do ar não pode atrapalhar o robô
    console.warn("monitor externo não respondeu:", String(exc));
    return false;
  }
}

/**
 * Chamado a cada alarme. Sinaliza quando chega a hora ou quando a saúde muda.
 *
 * Devolve "ok"/"falha" quando sinalizou, "sem resposta" se o monitor não respondeu, null se não era hora.
 */
export async function heartbeat(sv: Services, send: PingFn = ping): Promise<string | null> {
  const url = sv.settings.healthcheck_url;
  if (!url) return null;
  const now = sv.now();
  const st = sv.state;
  let [healthy, why] = await health(sv);
  if (healthy) {
    if (st.get("unhealthy_since") !== undefined) st.delete("unhealthy_since");
  } else {
    let since = st.get<Ts>("unhealthy_since");
    if (since === undefined) {
      since = now;
      st.set("unhealthy_since", now);
    }
    if (now - since < GRACE) {
      healthy = true;
      why = `ok (em observação: ${why})`;
    }
  }
  const last = st.get<Ts>("heartbeat_at");
  const lastOk = st.get<boolean>("heartbeat_ok");
  const changed = lastOk !== undefined && lastOk !== healthy;
  if (last !== undefined && !changed && now - last < sv.settings.healthcheck_minutes * MINUTE) return null;
  const delivered = await send(url, healthy, why);
  st.set("heartbeat_at", now);
  st.set("heartbeat_ok", healthy);
  st.set("heartbeat_note", why);
  if (!delivered) return "sem resposta";
  if (!healthy) console.error("monitor externo avisado:", why);
  return healthy ? "ok" : "falha";
}
