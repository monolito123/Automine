/** Monitor externo: sinal periódico, tolerância a quedas curtas e /fail quando o cliente deixa de ser atendido. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as hb from "../src/bot/heartbeat";
import { GATEWAY_STATUS, handleEvent } from "../src/bot/router";
import { healthcheckUrl } from "../src/config";
import { create } from "../src/db/orm";
import { OutboxMessage } from "../src/models";
import { MINUTE, type Ts } from "../src/timeutil";
import { ADMIN, CLIENT_WA, Harness, textsTo } from "./support/harness";

const URL = "https://hc-ping.com/0f6c1c2e-0000-4000-8000-000000000000";
const LOGGED_OUT = `WhatsApp: ${GATEWAY_STATUS.logged_out}`;

let h: Harness;
beforeEach(async () => {
  h = await Harness.create({ env: { HEALTHCHECK_URL: URL } });
  h.sv.state.set("whatsapp_ok", true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Faz o papel do Healthchecks.io: guarda os sinais recebidos. */
class Monitor {
  calls: [boolean, string][] = [];
  constructor(readonly answers = true) {}
  send = async (url: string, healthy: boolean, body: string): Promise<boolean> => {
    expect(url).toBe(URL);
    this.calls.push([healthy, body]);
    return this.answers;
  };
}

function beat(monitor: Monitor, delta: { minutes?: number; seconds?: number } = {}): Promise<string | null> {
  h.advance(delta);
  return hb.heartbeat(h.sv, monitor.send);
}

function disconnect(): void {
  h.sv.state.set("whatsapp_ok", false);
  h.sv.state.set("gateway", GATEWAY_STATUS.logged_out);
}

function queued(minutesAgo: number, fields: { failed_at?: Ts; sent_at?: Ts } = {}): void {
  h.q((s) =>
    s.add(
      create(OutboxMessage, {
        wa_id: CLIENT_WA, kind: "text", text: "Olá, Padaria Pão Quente: sua fatura de R$ 112,05", created_at: h.now - minutesAgo * MINUTE,
        ...fields,
      }),
    ),
  );
}

const status = async () => textsTo(await h.send(ADMIN, "/status"), ADMIN);

it("desligado sem a URL", async () => {
  const monitor = new Monitor();
  const plain = await Harness.create();
  expect(await hb.heartbeat(plain.sv, monitor.send)).toBeNull();
  expect(monitor.calls).toEqual([]);
});

it("sinaliza no horário e o /status mostra", async () => {
  const monitor = new Monitor();
  expect(await status()).toContain("Monitor externo: ligado, primeiro sinal no próximo ciclo");
  expect(await beat(monitor)).toBe("ok");
  expect(monitor.calls).toEqual([[true, "ok"]]);
  expect(await beat(monitor, { seconds: 30 })).toBeNull(); // o alarme roda a cada pouco; o sinal, a cada 5 min
  expect(await beat(monitor, { minutes: 4 })).toBeNull();
  expect(await beat(monitor, { seconds: 30 })).toBe("ok");
  expect(monitor.calls).toHaveLength(2);
  expect(await status()).toContain("Monitor externo: último sinal 02/12/2026 10:05 (ok)");
});

it("queda curta é tolerada", async () => {
  const monitor = new Monitor();
  await beat(monitor);
  disconnect();
  expect(await beat(monitor, { minutes: 2 })).toBeNull(); // reconexão curta: ninguém é acordado
  h.sv.state.set("whatsapp_ok", true);
  expect(await beat(monitor, { minutes: 2 })).toBeNull();
  disconnect();
  expect(await beat(monitor, { minutes: 1, seconds: 30 })).toBe("ok"); // hora do sinal, ainda na tolerância: segue "ok"
  expect(monitor.calls.at(-1)).toEqual([true, `ok (em observação: ${LOGGED_OUT})`]);
});

it("queda longa avisa na hora e a volta também", async () => {
  const monitor = new Monitor();
  await beat(monitor);
  disconnect();
  expect(await beat(monitor, { seconds: 30 })).toBeNull(); // o ciclo seguinte percebe a queda
  expect(await beat(monitor, { minutes: 3 })).toBe("falha"); // 3 min depois: avisa sem esperar a hora do sinal
  expect(monitor.calls.at(-1)).toEqual([false, LOGGED_OUT]);
  expect(await status()).toContain(`Monitor externo: último sinal 02/12/2026 10:03 (falha: ${LOGGED_OUT})`);
  expect(await beat(monitor, { seconds: 30 })).toBeNull();
  expect(await beat(monitor, { minutes: 5 })).toBe("falha"); // continua avisando enquanto não resolve
  h.sv.state.set("whatsapp_ok", true);
  expect(await beat(monitor, { seconds: 30 })).toBe("ok"); // voltou: o serviço fecha o alerta na hora
  expect(monitor.calls.map(([ok]) => ok)).toEqual([true, false, false, true]);
});

it("fila parada, mas não um lote demorado", async () => {
  queued(8);
  expect(await hb.health(h.sv)).toEqual([true, "ok"]); // 8 min ainda é espera normal
  queued(12);
  queued(30, { failed_at: h.now - MINUTE }); // descartada: não conta
  const [healthy, why] = await hb.health(h.sv);
  expect(healthy).toBe(false);
  expect(why).toBe("envio parado: 1 mensagem(ns) esperando há mais de 10 minutos, sem nenhum envio nesse tempo");
  for (const secret of [CLIENT_WA, "Padaria", "112"]) expect(why).not.toContain(secret); // nada de dado de cliente no sinal
  queued(15, { sent_at: h.now - MINUTE });
  expect(await hb.health(h.sv)).toEqual([true, "ok"]); // um lote grande saindo a 20 por minuto: a fila anda
});

it("erro nas rotinas conta depois da tolerância", async () => {
  const monitor = new Monitor();
  await beat(monitor);
  h.sv.state.set("tick_error", "SqlError");
  expect(await beat(monitor, { minutes: 1 })).toBeNull();
  expect(await beat(monitor, { minutes: 3 })).toBe("falha");
  expect(monitor.calls.at(-1)).toEqual([false, "rotinas agendadas com erro (SqlError) — veja os logs do Worker"]);
});

it("monitor fora do ar não é chamado de novo a cada ciclo", async () => {
  const monitor = new Monitor(false);
  expect(await beat(monitor)).toBe("sem resposta");
  expect(await beat(monitor, { seconds: 30 })).toBeNull();
  expect(await beat(monitor, { minutes: 5 })).toBe("sem resposta");
  expect(monitor.calls).toHaveLength(2);
});

it("o pedido ao monitor", async () => {
  const seen: { url?: string; method?: string; body?: string; agent?: string; signal?: unknown } = {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    Object.assign(seen, {
      url, method: init.method, body: init.body, agent: (init.headers as Record<string, string>)["User-Agent"], signal: init.signal,
    });
    return new Response("", { status: 200 });
  });
  expect(await hb.ping(URL + "/", false, "ã".repeat(900))).toBe(true);
  expect(seen.url).toBe(URL + "/fail");
  expect(seen.method).toBe("POST");
  expect(seen.signal).toBeInstanceOf(AbortSignal); // com prazo
  expect(seen.agent).toBe("automine-bot"); // nada que identifique a empresa ou a pessoa
  expect(Buffer.byteLength(seen.body!)).toBe(1000);
  expect(seen.body).toBe("ã".repeat(500));
  expect(await hb.ping(URL, true, "ok")).toBe(true);
  expect(seen.url).toBe(URL);

  vi.stubGlobal("fetch", async () => {
    throw new Error("rede fora do ar");
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await hb.ping(URL, true, "ok")).toBe(false); // monitor fora do ar não derruba o robô
});

it("o estado do WhatsApp contado pelo gateway alimenta o monitor", async () => {
  // gateway conectado, WhatsApp ainda não (o que o núcleo marca quando o gateway conecta)
  h.sv.state.set("gateway", "gateway conectado; aguardando o WhatsApp");
  h.sv.state.set("whatsapp_ok", false);
  expect(await hb.health(h.sv)).toEqual([false, "WhatsApp: gateway conectado; aguardando o WhatsApp"]);
  await handleEvent(h.sv, { event: "connection", status: "open", me: "5511900000009:3@s.whatsapp.net" });
  expect(h.sv.state.get("whatsapp_ok")).toBe(true);
  expect(h.sv.state.get("me")).toBe("5511900000009");
  expect(await hb.health(h.sv)).toEqual([true, "ok"]);
  await handleEvent(h.sv, { event: "connection", status: "close" }); // aviso que o gateway manda na hora da queda
  expect(await hb.health(h.sv)).toEqual([false, "WhatsApp: close"]);
  await handleEvent(h.sv, { event: "connection", status: "open" });
  expect(await hb.health(h.sv)).toEqual([true, "ok"]);
});

it("URL inválida do monitor é ignorada, sem derrubar o robô", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(healthcheckUrl("")).toBe("");
  expect(healthcheckUrl(`  ${URL} `)).toBe(URL);
  expect(healthcheckUrl("http://hc-ping.com/abc")).toBe(""); // o robô sobe; o monitor fica desligado
  expect(errors.mock.calls.some((c) => String(c[0]).includes("HEALTHCHECK_URL ignorada: precisa começar com https://"))).toBe(true);
  const plain = await Harness.create({ env: { HEALTHCHECK_URL: "http://hc-ping.com/abc" } });
  const status = textsTo(await plain.send(ADMIN, "/status"), ADMIN);
  expect(status).toContain("Monitor externo: desligado");
  expect(status).toContain("Armazenamento: 0 MB de 1000 MB (0%)"); // limite do plano gratuito (STORAGE_LIMIT_MB)
});
