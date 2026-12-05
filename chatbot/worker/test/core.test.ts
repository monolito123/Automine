/**
 * Núcleo do robô (core.ts) com um gateway falso no lugar do WebSocket do Durable Object: conexão, quadros do protocolo,
 * fila de saída com confirmação, alarme, arquivo dos documentos e situação. Substitui o teste do endpoint HTTP da
 * versão em Python (o gateway agora conecta no robô, e não o contrário).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BotCore, CLOSE_RESTORING, FILE_TTL, IDLE_WAKE, MAX_ATTEMPTS, MIN_WAKE, RESTORE_WINDOW, RestoreError, STALE_GATEWAY,
  type GatewaySocket, type Host,
} from "../src/core";
import * as clientFlow from "../src/bot/clientFlow";
import { GATEWAY_STATUS } from "../src/bot/router";
import * as texts from "../src/bot/texts";
import * as transport from "../src/bot/transport";
import { encodeBinaryFrame, gatekeep, PING, PROTOCOL_VERSION } from "../src/gateway/protocol";
import { Client, Document, MessageLog, OutboxMessage } from "../src/models";
import { DAY, MINUTE } from "../src/timeutil";
import { ADMIN, CLIENT_CNPJ, CLIENT_WA, fixture, Harness } from "./support/harness";
import { activate, CNPJ, OTHER_WA } from "./support/journey";

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;

// rotinas agendadas que falham (para ver o alarme seguir mesmo assim)
const fail = vi.hoisted(() => ({ tick: false }));
vi.mock("../src/bot/jobs", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/bot/jobs")>();
  return {
    ...mod,
    tick: (...args: Parameters<typeof mod.tick>) => {
      if (fail.tick) {
        const err = new Error("database disk image is malformed");
        err.name = "SqlError";
        return Promise.reject(err);
      }
      return mod.tick(...args);
    },
  };
});

/** O WebSocket do gateway, visto do robô: guarda os quadros enviados. */
class FakeSocket implements GatewaySocket {
  frames: J[] = [];
  closed: [number | undefined, string | undefined] | null = null;
  acked = new Set<number>();

  send(data: string): void {
    if (this.closed) throw new Error("WebSocket fechado");
    this.frames.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    this.closed = [code, reason];
  }

  of(type: string): J[] {
    return this.frames.filter((f) => f.type === type);
  }

  sentTo(wa: string): J[] {
    return this.of("send").filter((f) => f.to === wa);
  }
}

/** O Durable Object, visto do núcleo: conexões abertas, último sinal de cada uma e o alarme. */
class FakeHost implements Host {
  open: FakeSocket[] = [];
  seen = new Map<GatewaySocket, number>();
  alarm: number | null = null;
  syncs = 0;
  failNextSetAlarm = false;

  sockets(): GatewaySocket[] {
    return this.open.filter((ws) => !ws.closed);
  }

  lastSeen(ws: GatewaySocket): number | null {
    return this.seen.get(ws) ?? null;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    if (this.failNextSetAlarm) {
      this.failNextSetAlarm = false;
      throw new Error("armazenamento indisponível");
    }
    this.alarm = at;
  }

  async sync(): Promise<void> {
    this.syncs += 1;
  }

  restoring: string | null = null;
  restarts: string[] = [];

  async bookmarkForTime(at: number): Promise<string> {
    return `0000007b-${at.toString(16).padStart(12, "0")}-00001538-0c3e87bb37b3db5c`;
  }

  async restoreOnNextSession(bookmark: string): Promise<string> {
    this.restoring = bookmark;
    return "0000007b-ffffffffffff-00001538-0c3e87bb37b3db5c";
  }

  restart(reason: string): void {
    this.restarts.push(reason);
  }
}

let h: Harness;
let host: FakeHost;
let core: BotCore;
let ids = 1;

beforeEach(async () => {
  h = await Harness.create();
  host = new FakeHost();
  core = new BotCore(h.sv, host);
  fail.tick = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** O gateway conecta (como o Durable Object faz: aceita, marca o horário e avisa o núcleo). */
async function connect(opts: { whatsapp?: boolean } = {}): Promise<FakeSocket> {
  const ws = new FakeSocket();
  host.open.push(ws);
  host.seen.set(ws, h.now);
  await core.connected(ws);
  if (opts.whatsapp) await frame(ws, { type: "connection", status: "open", me: "5511900000009:3@s.whatsapp.net" });
  return ws;
}

function frame(ws: FakeSocket, value: object): Promise<void> {
  return core.message(ws, JSON.stringify(value));
}

function payload(from: string, text: string, id = `WAMID${ids++}`): J {
  return {
    event: "message", id, from, push_name: "Maria Silva", timestamp: Math.floor(h.now / 1000), self: false, type: "text", text,
    caption: "", media: null,
  };
}

function event(ws: FakeSocket, from: string, text: string, id?: string): Promise<void> {
  return frame(ws, { type: "event", data: payload(from, text, id) });
}

/** O gateway envia tudo o que recebeu e confirma cada mensagem (a confirmação libera a seguinte da conversa). */
async function deliver(ws: FakeSocket): Promise<J[]> {
  const delivered: J[] = [];
  for (let round = 0; round < 50; round++) {
    const pending = ws.of("send").filter((f) => !ws.acked.has(f.id));
    if (!pending.length) return delivered;
    for (const f of pending) {
      ws.acked.add(f.id);
      delivered.push(f);
      await frame(ws, { type: "ack", id: f.id, wa: `3EB0${String(f.id).padStart(8, "0")}` });
    }
  }
  throw new Error("a fila não esvaziou");
}

function queue(wa: string, text: string): number {
  return h.q((s) => {
    transport.queueText(s, wa, text);
    s.flush();
    return s.scalar<number>("SELECT MAX(id) FROM outbox")!;
  });
}

const row = (id: number) => h.q((s) => s.get(OutboxMessage, id)!);
const attempts = () => h.sv.db.sql.all<{ ref: string; n: number }>("SELECT ref, n FROM event_attempts ORDER BY ref");

// --------------------------------------------------------------------------- conexão

describe("conexão do gateway", () => {
  it("só com o token certo", async () => {
    expect(await core.authorized("tok-teste")).toBe(true);
    expect(await core.authorized("tok-teste ")).toBe(false);
    expect(await core.authorized("outro")).toBe(false);
    expect(await core.authorized("")).toBe(false);
    const open = await Harness.create({ env: { GATEWAY_TOKEN: "" } });
    expect(await new BotCore(open.sv, new FakeHost()).authorized("")).toBe(false); // sem token configurado ninguém entra
  });

  it("boas-vindas e WhatsApp aguardando até o gateway contar o estado", async () => {
    const ws = await connect();
    expect(ws.frames).toEqual([{ type: "welcome", version: PROTOCOL_VERSION }]);
    expect(h.sv.state.get("gateway")).toBe("gateway conectado; aguardando o WhatsApp");
    expect(h.sv.state.get("whatsapp_ok")).toBe(false);
    expect(host.alarm).toBe(h.now + IDLE_WAKE);

    await frame(ws, { type: "hello", version: PROTOCOL_VERSION, device: "Moto G (Termux)" });
    expect(h.sv.state.get("gateway_device")).toBe("Moto G (Termux)");
    await frame(ws, { type: "connection", status: "open", me: "5511900000009:3@s.whatsapp.net" });
    expect(h.sv.state.get("whatsapp_ok")).toBe(true);
    expect(h.sv.state.get("gateway")).toBe(GATEWAY_STATUS.open);
    expect(h.sv.state.get("me")).toBe("5511900000009");
    await frame(ws, { type: "connection", status: "logged_out" });
    expect(h.sv.state.get("whatsapp_ok")).toBe(false);
  });

  it("a conexão nova substitui a anterior; o fechamento atrasado da antiga não derruba nada", async () => {
    const old = await connect({ whatsapp: true });
    const ws = await connect({ whatsapp: true });
    expect(old.closed).toEqual([4001, "substituída por uma conexão nova"]);
    expect(ws.of("welcome")).toHaveLength(1);
    await core.closed(old, "gateway desconectado (código 4001)");
    expect(h.sv.state.get("whatsapp_ok")).toBe(true);
    expect(h.sv.state.get("gateway")).toBe(GATEWAY_STATUS.open);
  });

  it("ping, versão diferente e quadros inválidos", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ws = await connect();
    await core.message(ws, PING);
    expect(ws.frames.at(-1)).toEqual({ type: "pong" });
    await frame(ws, { type: "hello", version: 2, device: "PC" });
    expect(String(warn.mock.calls.at(-1)![0])).toContain("gateway fala o protocolo 2");
    const before = ws.frames.length;
    for (const bad of ["não é JSON", '{"type":"desconhecido"}', '{"type":"ack","id":0}', '{"type":"event"}', "[]"]) await core.message(ws, bad);
    await core.message(ws, new Uint8Array([0, 0]));
    await core.message(ws, encodeBinaryFrame({ type: "ack", id: 1 }, new Uint8Array([1])));
    expect(ws.frames).toHaveLength(before); // nada respondido, nada quebrado
    expect(warn.mock.calls.filter((c) => String(c[0]).startsWith("quadro do gateway ignorado"))).toHaveLength(7);
  });
});

// --------------------------------------------------------------------------- mensagens recebidas

describe("mensagens recebidas", () => {
  it("tratada, confirmada com done e respondida pela fila; a repetida não é tratada de novo", async () => {
    const ws = await connect({ whatsapp: true });
    await event(ws, CLIENT_WA, "Oi", "WAMID-OI");
    expect(ws.of("done")).toEqual([{ type: "done", ref: "WAMID-OI" }]);
    const replies = await deliver(ws);
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.every((f) => f.to === CLIENT_WA && f.kind === "text")).toBe(true);
    expect(replies.map((f) => f.text).join("\n")).toContain("CNPJ");
    expect(attempts()).toEqual([]); // tratada: a tentativa não fica para trás

    await event(ws, CLIENT_WA, "Oi", "WAMID-OI"); // o gateway reenviou depois de uma reconexão
    expect(ws.of("done")).toHaveLength(2);
    expect(await deliver(ws)).toEqual([]);
    expect(h.q((s) => s.count(MessageLog, "wa_message_id = ?", "WAMID-OI"))).toBe(1);
  });

  it("cadastro inteiro pelo protocolo, com o contrato baixado pelo gateway", async () => {
    const ws = await connect({ whatsapp: true });
    for (const text of ["Oi", CNPJ, "1", "Fulano de Tal", "52998224725", "pular", "2", "1"]) {
      await event(ws, CLIENT_WA, text);
      await deliver(ws);
    }
    const doc = ws.sentTo(CLIENT_WA).find((f) => f.kind === "document")!;
    expect(doc.filename).toMatch(/^Contrato-Automine-.*\.pdf$/);
    expect(doc.mime).toBe("application/pdf");
    expect(doc.file).toBe(`/gateway/file/${doc.id}`);
    const file = (await core.file(doc.id))!;
    expect(new TextDecoder().decode(file.data.subarray(0, 5))).toBe("%PDF-");
    expect(file.filename).toBe(doc.filename);
    expect(h.q((s) => s.count(OutboxMessage, "sent_at IS NULL"))).toBe(0); // tudo confirmado pelo gateway
  });

  it("arquivo no quadro binário", async () => {
    await activate(h);
    h.outbox();
    const ws = await connect({ whatsapp: true });
    const xml = fixture("nfe_compra.xml");
    const data = {
      ...payload(CLIENT_WA, "", "WAMID-NFE"), type: "document", media: { mimetype: "application/xml", filename: "nfe_compra.xml", size: xml.length },
    };
    const docs = h.q((s) => s.count(Document));
    await core.message(ws, encodeBinaryFrame({ type: "event", data }, xml));
    expect(ws.of("done")).toEqual([{ type: "done", ref: "WAMID-NFE" }]);
    expect(h.q((s) => s.count(Document))).toBe(docs + 1);
    expect(h.q((s) => s.first(Document, "filename = ?", "nfe_compra.xml"))).not.toBeNull();
    expect((await deliver(ws)).map((f) => f.text).join("\n")).toContain("✅");
  });

  it("evento que derrubou o robô várias vezes é abandonado, com resposta ao cliente e aviso à equipe", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = await connect({ whatsapp: true });
    // o robô caiu MAX_ATTEMPTS vezes tratando esta mensagem (tempo de CPU esgotado, por exemplo)
    h.sv.db.sql.run("INSERT INTO event_attempts (ref, n, at) VALUES (?, ?, ?)", "evento:WAMID-PESADA", MAX_ATTEMPTS, h.now);
    const syncs = host.syncs;
    await event(ws, CLIENT_WA, "planilha enorme", "WAMID-PESADA");
    expect(host.syncs).toBe(syncs + 1); // a tentativa vai para o disco antes de tratar
    expect(ws.of("done")).toEqual([{ type: "done", ref: "WAMID-PESADA" }]); // o gateway não reenvia mais
    expect(attempts()).toEqual([]);
    const sent = await deliver(ws);
    expect(sent.filter((f) => f.to === CLIENT_WA).map((f) => f.text)).toEqual([texts.ERROR]);
    expect(sent.filter((f) => f.to === ADMIN).map((f) => f.text).join("\n")).toContain(`Erro ao tratar a mensagem de ${CLIENT_WA}`);
    expect(h.q((s) => s.first(MessageLog, "wa_message_id = ?", "WAMID-PESADA"))!.msg_type).toBe("erro");
  });
});

// --------------------------------------------------------------------------- fila de saída

describe("fila de saída", () => {
  it("só anda com o WhatsApp conectado, uma mensagem por conversa de cada vez", async () => {
    const a1 = queue(CLIENT_WA, "primeira");
    const a2 = queue(CLIENT_WA, "segunda");
    const b1 = queue(OTHER_WA, "outra conversa");
    const ws = await connect();
    await frame(ws, { type: "connection", status: "connecting" });
    expect(ws.of("send")).toEqual([]);
    await frame(ws, { type: "connection", status: "open" });
    expect(ws.of("send").map((f) => f.id)).toEqual([a1, b1]);
    expect(ws.of("send")[0]).toEqual({ type: "send", id: a1, to: CLIENT_WA, kind: "text", text: "primeira" });

    await frame(ws, { type: "ack", id: a1, wa: "3EB0AAAA" });
    expect(ws.of("send").map((f) => f.id)).toEqual([a1, b1, a2]); // confirmada a primeira, sai a segunda
    expect(row(a1).sent_at).toBe(h.now);
    expect(h.q((s) => s.first(MessageLog, "wa_message_id = ?", "3EB0AAAA"))!.body).toBe("primeira");
    await frame(ws, { type: "ack", id: a1, wa: "3EB0AAAA" }); // confirmação repetida
    expect(h.q((s) => s.count(MessageLog, "direction = 'out'"))).toBe(1);
    expect(ws.of("send")).toHaveLength(3);
  });

  it("erro no envio: nova tentativa depois da espera; erro definitivo descarta", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = queue(CLIENT_WA, "fatura");
    const b = queue(OTHER_WA, "número que não existe");
    const ws = await connect({ whatsapp: true });
    await frame(ws, { type: "nack", id: a, error: "Timed Out", retryable: true });
    expect(row(a).attempts).toBe(1);
    expect(row(a).next_attempt_at).toBe(h.now + transport.backoff(1));
    expect(host.alarm).toBe(h.now + transport.backoff(1)); // o alarme acorda na hora da nova tentativa
    expect(ws.sentTo(CLIENT_WA)).toHaveLength(1);

    h.advance({ seconds: 20 });
    await core.alarm();
    expect(ws.sentTo(CLIENT_WA).map((f) => f.id)).toEqual([a, a]); // mesmo id: o gateway não manda duas vezes

    await frame(ws, { type: "nack", id: b, error: "não está no WhatsApp", retryable: false });
    expect(row(b).failed_at).toBe(h.now);
    expect(row(b).last_error).toBe("não está no WhatsApp");
    h.advance({ minutes: 30 });
    await core.alarm();
    expect(ws.sentTo(OTHER_WA)).toHaveLength(1);
  });

  it("conexão que cai devolve para a fila o que estava com o gateway", async () => {
    const id = queue(CLIENT_WA, "seu relatório");
    const ws = await connect({ whatsapp: true });
    expect(row(id).dispatched_at).toBe(h.now);
    await core.closed(ws, "gateway desconectado (código 1006)");
    expect(h.sv.state.get("gateway")).toBe("gateway desconectado (código 1006)");
    expect(h.sv.state.get("whatsapp_ok")).toBe(false);
    expect(row(id).dispatched_at).toBeNull();

    ws.closed = [1006, ""];
    const again = await connect({ whatsapp: true });
    expect(again.sentTo(CLIENT_WA).map((f) => f.id)).toEqual([id]);
  });
});

// --------------------------------------------------------------------------- alarme

describe("alarme", () => {
  it("sempre deixa o próximo marcado; com trabalho sobrando, logo em seguida", async () => {
    const first = await core.alarm(); // 10h de um dia útil: as rotinas do dia, uma por alarme
    expect(first.continua).toBe(true);
    expect(host.alarm).toBe(h.now + MIN_WAKE);
    let rounds = 1;
    for (; rounds < 40; rounds++) {
      h.advance({ seconds: 1 });
      if (!(await core.alarm()).continua) break;
      expect(host.alarm).toBe(h.now + MIN_WAKE);
    }
    expect(rounds).toBeLessThan(40);
    expect(host.alarm).toBe(h.now + IDLE_WAKE); // nada pendente: a cada 5 min
  });

  it("análise que derrubou o robô várias vezes é suspensa e a equipe avisada", async () => {
    await activate(h);
    await h.sendFile(CLIENT_WA, "nfe_compra.xml");
    const [id, mark] = h.q((s) => {
      const c = s.first(Client, "cnpj = ?", CLIENT_CNPJ)!;
      return [c.id, String(c.profile[clientFlow.PENDING_KEY])];
    });
    h.outbox();
    h.advance({ seconds: 60 });
    h.sv.db.sql.run("INSERT INTO event_attempts (ref, n, at) VALUES (?, ?, ?)", `analise:${id}:${mark}`, MAX_ATTEMPTS, h.now);
    await core.alarm();
    expect(h.q((s) => s.get(Client, id)!.profile[clientFlow.PENDING_KEY])).toBeUndefined();
    const team = h.outbox().filter((m) => m.to === ADMIN).map((m) => m.text).join("\n");
    expect(team).toContain("A análise automática foi interrompida várias vezes");
    expect(team).toContain(`/reanalisar #${id}`);
  });

  it("gateway sem sinal é fechado e o WhatsApp fica como desconectado", async () => {
    const ws = await connect({ whatsapp: true });
    h.advance({ minutes: 2 });
    host.seen.set(ws, h.now); // ping
    h.advance({ minutes: 2 });
    await core.alarm();
    expect(ws.closed).toBeNull();
    h.advance({ minutes: 1, seconds: 1 }); // 3 min e 1 s desde o último sinal
    expect(h.now - host.seen.get(ws)!).toBeGreaterThan(STALE_GATEWAY);
    await core.alarm();
    expect(ws.closed).toEqual([4002, "sem sinal do gateway"]);
    expect(h.sv.state.get("whatsapp_ok")).toBe(false);
    expect(h.sv.state.get("gateway")).toBe("gateway sem sinal há mais de 3 min (celular sem rede ou dormindo?)");
  });

  it("rotinas com erro não param o resto, e o erro fica registrado até passar", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = await connect({ whatsapp: true });
    fail.tick = true;
    const id = queue(CLIENT_WA, "lembrete");
    await core.alarm();
    expect(h.sv.state.get("tick_error")).toBe("SqlError");
    expect(errors.mock.calls.some((c) => String(c[0]).includes("rotinas agendadas falharam"))).toBe(true);
    expect(ws.sentTo(CLIENT_WA).map((f) => f.id)).toEqual([id]); // a fila andou mesmo assim
    expect(host.alarm).not.toBeNull();
    fail.tick = false;
    await core.alarm();
    expect(h.sv.state.get("tick_error")).toBeUndefined();
  });

  it("alarme que falha por inteiro ainda deixa o próximo marcado", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    host.failNextSetAlarm = true;
    await core.alarm();
    expect(host.alarm).toBe(h.now + IDLE_WAKE);
  });

  it("tentativas antigas são esquecidas", async () => {
    h.sv.db.sql.run("INSERT INTO event_attempts (ref, n, at) VALUES (?, 1, ?)", "evento:VELHO", h.now - 3 * DAY);
    h.sv.db.sql.run("INSERT INTO event_attempts (ref, n, at) VALUES (?, 1, ?)", "evento:NOVO", h.now - MINUTE);
    await core.alarm();
    expect(attempts().map((a) => a.ref).filter((ref) => ref.startsWith("evento:"))).toEqual(["evento:NOVO"]);
  });

  it("rede de segurança do cron: só marca alarme se não houver um", async () => {
    await core.wake();
    expect(host.alarm).toBe(h.now + MIN_WAKE);
    host.alarm = h.now + 10 * MINUTE;
    await core.wake();
    expect(host.alarm).toBe(h.now + 10 * MINUTE);
  });
});

// --------------------------------------------------------------------------- consultas do gateway

describe("consultas do gateway", () => {
  it("arquivo de documento: pendente ou enviado há menos de um dia", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4 contrato");
    const [path] = await h.sv.storage.put(pdf, "saida", ".pdf");
    const id = h.q((s) => {
      transport.queueDocument(s, CLIENT_WA, path, "Contrato.pdf", "application/pdf", "Seu contrato");
      s.flush();
      return s.scalar<number>("SELECT MAX(id) FROM outbox")!;
    });
    expect(await core.file(id)).toEqual({ data: pdf, mime: "application/pdf", filename: "Contrato.pdf" });
    expect(await core.file(queue(CLIENT_WA, "texto"))).toBeNull(); // não é documento
    expect(await core.file(99_999)).toBeNull();
    h.q((s) => {
      s.get(OutboxMessage, id)!.sent_at = h.now;
    });
    h.advance({ hours: 23 });
    expect(await core.file(id)).not.toBeNull(); // o gateway ainda pode baixar para reenviar
    h.advance({ hours: 1, seconds: 1 });
    expect(FILE_TTL).toBe(DAY);
    expect(await core.file(id)).toBeNull();
  });

  it("situação para o gateway e para quem tem o token", async () => {
    h.sv.state.delete("gateway");
    expect((await core.status()).gateway).toBe("o gateway ainda não se conectou");
    const ws = await connect();
    await frame(ws, { type: "hello", version: PROTOCOL_VERSION, device: "Moto G (Termux)" });
    await frame(ws, { type: "connection", status: "open", me: "5511900000009" });
    queue(OTHER_WA, "na fila");
    const st = await core.status();
    expect(st).toMatchObject({
      ok: true, situacao: "ok", gateway: GATEWAY_STATUS.open, aparelho: "Moto G (Termux)", whatsapp: true, numero: "5511900000009",
      fila_envio: 1, monitor: "desligado",
    });
    expect(st.banco_mb).toBe(0); // banco de teste: poucos KB
    expect(st.avisos).toContain("GATEWAY_TOKEN curto: use pelo menos 24 caracteres (openssl rand -hex 24)");
    expect(JSON.stringify(st)).not.toContain("tok-teste"); // o token nunca aparece
  });
});

// --------------------------------------------------------------------------- uma coisa de cada vez

it("eventos, alarmes e conexões nunca se intercalam; um erro não trava a fila", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const a = core.exclusive(async () => {
    order.push("a começa");
    await gate; // esperando a IA, por exemplo
    order.push("a termina");
  });
  const b = core.exclusive(() => {
    order.push("b");
    throw new Error("falhou");
  });
  const c = core.exclusive(() => order.push("c"));
  await Promise.resolve();
  expect(order).toEqual(["a começa"]);
  release();
  await a;
  await expect(b).rejects.toThrow("falhou");
  await c;
  expect(order).toEqual(["a começa", "a termina", "b", "c"]);
});

// --------------------------------------------------------------------------- volta no tempo (PITR)

describe("restauração do banco", () => {
  it("volta a um instante dos últimos 30 dias, derruba o gateway e reinicia", async () => {
    const ws = await connect();
    const at = h.now - 2 * DAY;
    const done = await core.restore({ at });
    expect(done.bookmark).toBe(await host.bookmarkForTime(at));
    expect(host.restoring).toBe(done.bookmark);
    expect(done.undo).toBe("0000007b-ffffffffffff-00001538-0c3e87bb37b3db5c"); // desfaz a restauração
    expect(ws.closed).toEqual([CLOSE_RESTORING, "robô reiniciando (restauração do banco)"]);
    expect(host.restarts).toEqual(["restauração do banco"]);
  });

  it("desfazer: volta a um marcador", async () => {
    await core.restore({ bookmark: "0000007b-ffffffffffff-00001538-0c3e87bb37b3db5c" });
    expect(host.restoring).toBe("0000007b-ffffffffffff-00001538-0c3e87bb37b3db5c");
  });

  it.each([
    [{ at: Number.NaN }, "escolha um instante no passado"],
    [{}, "escolha um instante no passado"],
    [{ at: Date.UTC(2100, 0, 1) }, "escolha um instante no passado"],
    [{ at: -RESTORE_WINDOW }, "só dá para voltar até 30 dias"],
    [{ bookmark: "x; DROP TABLE" }, "marcador inválido"],
  ])("recusa %j", async (target, message) => {
    const ws = await connect();
    await expect(core.restore(target)).rejects.toThrow(new RestoreError(message));
    expect(host.restoring).toBeNull();
    expect(host.restarts).toEqual([]);
    expect(ws.closed).toBeNull();
  });

  it("explica a recusa da Cloudflare em vez de devolver erro 500", async () => {
    const ws = await connect();
    vi.spyOn(host, "bookmarkForTime").mockRejectedValueOnce(new Error("Requested time is before this database existed."));
    await expect(core.restore({ at: h.now - DAY })).rejects.toThrow(
      new RestoreError("o banco ainda não existia nesse instante: escolha um horário depois da primeira conexão do gateway"),
    );
    vi.spyOn(host, "restoreOnNextSession").mockRejectedValueOnce(new Error("Invalid bookmark"));
    await expect(core.restore({ bookmark: "0000007b-ffffffffffff-00001538-0c3e87bb37b3db5c" })).rejects.toThrow(
      new RestoreError("a Cloudflare recusou a restauração: Invalid bookmark"),
    );
    expect(host.restarts).toEqual([]);
    expect(ws.closed).toBeNull();
  });

  it("recusa o limite de 30 dias", async () => {
    await expect(core.restore({ at: h.now - RESTORE_WINDOW })).rejects.toThrow("só dá para voltar até 30 dias");
    await core.restore({ at: h.now - RESTORE_WINDOW + 2 * MINUTE });
    expect(host.restarts).toHaveLength(1);
  });
});

describe("porteiro do Worker", () => {
  const TOKEN = "t".repeat(32);
  const req = (path: string, headers: Record<string, string> = {}) => new Request(`https://robo.exemplo${path}`, { headers });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  it("sem o token certo, responde sem acordar o robô", async () => {
    const health = await gatekeep(req("/health"), TOKEN);
    expect(health!.status).toBe(200);
    expect(await health!.json()).toEqual({ ok: true });
    for (const path of ["/gateway", "/gateway/file/1", "/gateway/restaurar"]) {
      for (const headers of [{}, bearer("errado"), bearer(`${TOKEN}x`)]) {
        const res = await gatekeep(req(path, headers), TOKEN);
        expect(res!.status).toBe(401);
        expect(await res!.text()).toBe("token inválido");
      }
    }
    const unset = await gatekeep(req("/gateway", bearer("qualquer")), "");
    expect(unset!.status).toBe(503);
    expect(await unset!.text()).toContain("GATEWAY_TOKEN não configurado");
  });

  it("com o token certo, o pedido segue para o robô", async () => {
    for (const path of ["/health", "/gateway", "/gateway/file/1", "/gateway/restaurar"]) {
      expect(await gatekeep(req(path, bearer(TOKEN)), TOKEN)).toBeNull();
    }
    expect(await gatekeep(req("/gateway", { "x-gateway-token": TOKEN }), TOKEN)).toBeNull();
  });
});
