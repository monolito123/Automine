/**
 * Núcleo do robô no Durable Object, sem nada específico da Cloudflare: conexão com o gateway do WhatsApp, quadros do
 * protocolo (gateway/protocol.ts), fila de saída, alarme e rotinas. O `AutomineBot` (durable.ts) só liga este núcleo
 * ao `ctx` do Durable Object; os testes e o simulador ligam a um gateway falso.
 *
 * Regras que valem para tudo aqui:
 * - uma coisa de cada vez (`exclusive`): eventos, alarmes e conexões nunca se intercalam, mesmo quando um deles espera
 *   a IA ou a consulta de CNPJ no meio;
 * - nada se perde: o gateway guarda cada evento até receber `done`; a fila de saída guarda cada mensagem até o `ack`;
 * - nada fica em laço: cada evento e cada tarefa pesada tem a tentativa gravada no disco antes de começar — se derrubar
 *   o robô (tempo de CPU esgotado, por exemplo) MAX_ATTEMPTS vezes, é abandonado e a equipe é avisada;
 * - pouco trabalho por chamada: o tempo de CPU é contado por chamada (mensagem do WebSocket ou alarme), então cada
 *   alarme faz STEPS_PER_ALARM tarefas pesadas e agenda o próximo logo em seguida se sobrou trabalho.
 */
import * as clientFlow from "./bot/clientFlow";
import type { InboundPayload, Services } from "./bot/context";
import * as heartbeat from "./bot/heartbeat";
import * as jobs from "./bot/jobs";
import { connectionUpdate, handleEvent, recordFailure } from "./bot/router";
import * as transport from "./bot/transport";
import { configWarnings } from "./config";
import {
  FrameError, PROTOCOL_VERSION, parseBinaryFrame, parseTextFrame, sendFrame, tokensMatch, type BotFrame, type GatewayFrame,
} from "./gateway/protocol";
import { OutboxMessage } from "./models";
import { storageUsage } from "./storage";
import { DAY, MINUTE, type Ts } from "./timeutil";
import { clip } from "./util";

/** Sem nada marcado, o alarme acorda a cada 5 min (monitor externo, rotinas do dia, resumo). */
export const IDLE_WAKE = 5 * MINUTE;
/** Intervalo mínimo entre alarmes quando não sobrou trabalho (evita laço apertado por qualquer motivo). */
export const SETTLE_WAKE = 15_000;
/** Sobrou trabalho na chamada anterior: o próximo alarme vem logo. */
export const MIN_WAKE = 1_000;
/** Tentativas de um evento ou tarefa antes de desistir dele. */
export const MAX_ATTEMPTS = 3;
/** Tarefas pesadas (uma análise, uma rotina diária, um resumo) por alarme. */
export const STEPS_PER_ALARM = 1;
/** O gateway manda ping a cada 30 s; sem sinal por este tempo, a conexão está morta (celular sem rede ou dormindo). */
export const STALE_GATEWAY = 3 * MINUTE;
/** O gateway pode baixar o arquivo de um documento até um dia depois de enviado. */
export const FILE_TTL = DAY;
const ATTEMPTS_TTL = 2 * DAY;
/** Até quando dá para voltar o banco no tempo (recuperação do Durable Object, PITR). */
export const RESTORE_WINDOW = 30 * DAY;
/** Código de fechamento que avisa o gateway da reinicialização depois de uma restauração. */
export const CLOSE_RESTORING = 4003;

/** Conexão do gateway (WebSocket hibernável no Durable Object; objeto falso nos testes). */
export interface GatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** O que o núcleo precisa do Durable Object. */
export interface Host {
  /** conexões do gateway abertas, da mais antiga para a mais nova */
  sockets(): GatewaySocket[];
  /** último sinal da conexão (ping ou abertura), em ms desde 1970; null se não se sabe */
  lastSeen(ws: GatewaySocket): number | null;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  /** espera as gravações chegarem ao disco */
  sync(): Promise<void>;
  /** marcador do banco num instante dos últimos 30 dias (recuperação do Durable Object) */
  bookmarkForTime(at: number): Promise<string>;
  /** agenda a volta ao marcador no próximo início e devolve o marcador que desfaz a volta */
  restoreOnNextSession(bookmark: string): Promise<string>;
  /** reinicia o objeto logo depois da resposta (é o que aplica a restauração) */
  restart(reason: string): void;
}

/** Recusa da Cloudflare em português, para quem rodou o `npm run restaurar` (e não uma página de erro 500). */
export function restoreProblem(exc: unknown): string {
  const msg = exc instanceof Error ? exc.message : String(exc);
  if (/before this database existed/i.test(msg)) {
    return "o banco ainda não existia nesse instante: escolha um horário depois da primeira conexão do gateway";
  }
  return `a Cloudflare recusou a restauração: ${msg}`;
}

/** Pedido de restauração recusado (instante fora da janela, marcador inválido, recusa da Cloudflare). */
export class RestoreError extends Error {
  override name = "RestoreError";
}

export interface GatewayFile {
  data: Uint8Array;
  mime: string;
  filename: string;
}

function send(ws: GatewaySocket, frame: BotFrame): boolean {
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch (exc) {
    console.warn("não deu para enviar ao gateway:", exc instanceof Error ? exc.message : exc);
    return false;
  }
}

function safeClose(ws: GatewaySocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // já estava fechada
  }
}

function parse(message: string | ArrayBuffer | Uint8Array): { frame: GatewayFrame; media: Uint8Array | null } | null {
  try {
    if (typeof message === "string") return { frame: parseTextFrame(message), media: null };
    return parseBinaryFrame(message);
  } catch (exc) {
    console.warn("quadro do gateway ignorado:", exc instanceof FrameError ? exc.message : exc);
    return null;
  }
}

export class BotCore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly sv: Services,
    private readonly host: Host,
  ) {}

  /** Uma coisa de cada vez: a próxima só começa quando a anterior terminar (com sucesso ou erro). */
  exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  authorized(token: string): Promise<boolean> {
    return tokensMatch(token, this.sv.settings.gateway_token);
  }

  // ------------------------------------------------------------------------- conexão do gateway

  /** Conexão nova do gateway, já aceita. As anteriores são fechadas; o que estava com elas volta para a fila. */
  connected(ws: GatewaySocket): Promise<void> {
    return this.exclusive(async () => {
      for (const old of this.host.sockets()) if (old !== ws) safeClose(old, 4001, "substituída por uma conexão nova");
      send(ws, { type: "welcome", version: PROTOCOL_VERSION });
      // até o gateway contar o estado do WhatsApp, nada sai da fila
      this.sv.state.set("gateway", "gateway conectado; aguardando o WhatsApp");
      this.sv.state.set("whatsapp_ok", false);
      await this.sv.db.session((s) => transport.releaseInFlight(s));
      await this.scheduleAlarm();
    });
  }

  /** A conexão caiu. */
  closed(ws: GatewaySocket, why: string): Promise<void> {
    return this.exclusive(() => this.gone([ws], why));
  }

  /** Sem outra conexão aberta: o WhatsApp fica como desconectado e o que estava com o gateway volta para a fila. */
  private async gone(dead: GatewaySocket[], why: string): Promise<void> {
    if (this.host.sockets().some((w) => !dead.includes(w))) return;
    this.sv.state.set("gateway", clip(why, 200));
    this.sv.state.set("whatsapp_ok", false);
    await this.sv.db.session((s) => transport.releaseInFlight(s));
  }

  private gateway(): GatewaySocket | null {
    const open = this.host.sockets();
    return open.length ? open[open.length - 1]! : null;
  }

  private whatsappReady(): boolean {
    return this.gateway() !== null && this.sv.state.get("whatsapp_ok") === true;
  }

  /** Conexão sem sinal há STALE_GATEWAY: fecha (o gateway reconecta sozinho quando voltar a ter rede). */
  private async dropStaleGateway(): Promise<void> {
    const now = this.sv.now();
    const stale = this.host.sockets().filter((ws) => {
      const seen = this.host.lastSeen(ws);
      return seen === null || now - seen > STALE_GATEWAY;
    });
    if (!stale.length) return;
    for (const ws of stale) safeClose(ws, 4002, "sem sinal do gateway");
    await this.gone(stale, `gateway sem sinal há mais de ${STALE_GATEWAY / MINUTE} min (celular sem rede ou dormindo?)`);
  }

  // ------------------------------------------------------------------------- quadros recebidos

  /** Quadro recebido do gateway (texto JSON ou binário com arquivo). */
  async message(ws: GatewaySocket, message: string | ArrayBuffer | Uint8Array): Promise<void> {
    const parsed = parse(message);
    if (!parsed) return;
    const { frame, media } = parsed;
    if (frame.type === "ping") {
      // normalmente respondido pela resposta automática do Durable Object, sem acordar o robô
      send(ws, { type: "pong" });
      return;
    }
    await this.exclusive(async () => {
      await this.onFrame(ws, frame, media);
      await this.pump();
      await this.scheduleAlarm();
    });
  }

  private async onFrame(ws: GatewaySocket, frame: GatewayFrame, media: Uint8Array | null): Promise<void> {
    const sv = this.sv;
    switch (frame.type) {
      case "hello":
        sv.state.set("gateway_device", clip(String(frame.device || "gateway"), 80));
        if (frame.version !== undefined && frame.version !== PROTOCOL_VERSION) {
          console.warn(`gateway fala o protocolo ${frame.version}; o robô usa o ${PROTOCOL_VERSION} — atualize o gateway`);
        }
        return;
      case "connection":
        connectionUpdate(sv, frame.status ?? null, frame.me ?? null);
        return;
      case "event":
        await this.onEvent(ws, frame.data, media);
        return;
      case "ack": {
        const { id, wa } = frame;
        await sv.db.session((s) => transport.markSent(s, id, wa ? String(wa) : null, sv.now()));
        return;
      }
      case "nack": {
        const { id, error, retryable } = frame;
        await sv.db.session((s) => transport.markFailed(s, id, clip(String(error || "erro no gateway"), 300), retryable !== false, sv.now()));
        return;
      }
      case "ping":
        return;
    }
  }

  private async onEvent(ws: GatewaySocket, data: InboundPayload, media: Uint8Array | null): Promise<void> {
    const id = data.id ? String(data.id) : null;
    const ref = id ? `evento:${id}` : null;
    if (ref && (await this.attempt(ref)) > MAX_ATTEMPTS) {
      console.error(`evento ${id} abandonado: o tratamento foi interrompido ${MAX_ATTEMPTS} vezes`);
      await recordFailure(
        this.sv, data,
        new Error(
          `o tratamento foi interrompido ${MAX_ATTEMPTS} vezes, provavelmente pelo limite de CPU do plano gratuito da ` +
            "Cloudflare: veja “Quando o plano gratuito aperta” em docs/CUSTOS.md",
        ),
      );
    } else {
      await handleEvent(this.sv, data, media);
    }
    if (ref && id) {
      this.sv.db.sql.run("DELETE FROM event_attempts WHERE ref = ?", ref);
      send(ws, { type: "done", ref: id });
    }
  }

  /** Conta mais uma tentativa de um evento ou tarefa e grava no disco antes de começar. Devolve o total. */
  private async attempt(ref: string): Promise<number> {
    const sql = this.sv.db.sql;
    sql.run(
      "INSERT INTO event_attempts (ref, n, at) VALUES (?, 1, ?) ON CONFLICT(ref) DO UPDATE SET n = n + 1, at = excluded.at",
      ref, this.sv.now(),
    );
    const n = Number(sql.all<{ n: number }>("SELECT n FROM event_attempts WHERE ref = ?", ref)[0]?.n ?? 1);
    await this.host.sync();
    return n;
  }

  // ------------------------------------------------------------------------- fila de saída e alarme

  /** Entrega ao gateway as próximas mensagens da fila (só com o WhatsApp conectado). */
  private async pump(): Promise<number> {
    const ws = this.gateway();
    if (!ws || this.sv.state.get("whatsapp_ok") !== true) return 0;
    const batch = await this.sv.db.session((s) => transport.takeForDispatch(s, this.sv.now()).map(transport.toDispatch));
    for (const d of batch) send(ws, sendFrame(d));
    return batch.length;
  }

  /**
   * Agenda o próximo alarme: a próxima coisa com hora marcada (nova tentativa de envio, prazo de confirmação, análise
   * pendente) ou IDLE_WAKE. Só antecipa um alarme já marcado, salvo com `force` (dentro do próprio alarme).
   */
  private async scheduleAlarm(opts: { soon?: boolean; force?: boolean } = {}): Promise<void> {
    const now = this.sv.now();
    let at: Ts = now + IDLE_WAKE;
    if (opts.soon) {
      at = now + MIN_WAKE;
    } else {
      const connected = this.whatsappReady();
      const due = await this.sv.db.session((s) => [connected ? transport.nextDueAt(s, now) : null, clientFlow.nextAnalysisAt(this.sv, s)]);
      for (const t of due) if (t !== null && t < at) at = t;
      at = Math.max(at, now + SETTLE_WAKE);
    }
    const current = opts.force ? null : await this.host.getAlarm();
    if (current === null || current > at) await this.host.setAlarm(at);
  }

  /** O alarme do Durable Object: rotinas, monitor externo, conexão parada, limpeza e fila. Sempre deixa o próximo marcado. */
  async alarm(): Promise<Record<string, unknown>> {
    let stats: Record<string, unknown> = {};
    let scheduled = false;
    try {
      await this.exclusive(async () => {
        const budget = new jobs.StepBudget(STEPS_PER_ALARM, async (ref) => (await this.attempt(ref)) <= MAX_ATTEMPTS);
        try {
          stats = await jobs.tick(this.sv, budget);
          if (this.sv.state.get("tick_error") !== undefined) this.sv.state.delete("tick_error");
        } catch (exc) {
          console.error("rotinas agendadas falharam:", exc);
          this.sv.state.set("tick_error", exc instanceof Error ? exc.name : "Error");
        }
        await this.dropStaleGateway();
        try {
          const signal = await heartbeat.heartbeat(this.sv);
          if (signal) stats.monitor = signal;
        } catch (exc) {
          console.error("monitor externo falhou:", exc);
        }
        this.sv.db.sql.run("DELETE FROM event_attempts WHERE at < ?", this.sv.now() - ATTEMPTS_TTL);
        const sent = await this.pump();
        if (sent) stats.enviadas = sent;
        await this.scheduleAlarm({ soon: budget.more, force: true });
        scheduled = true;
      });
    } catch (exc) {
      console.error("alarme falhou:", exc);
    } finally {
      if (!scheduled) await this.host.setAlarm(this.sv.now() + IDLE_WAKE);
    }
    return stats;
  }

  /** Rede de segurança (cron a cada 30 min): garante que há um alarme marcado. */
  wake(): Promise<void> {
    return this.exclusive(async () => {
      if ((await this.host.getAlarm()) === null) await this.host.setAlarm(this.sv.now() + MIN_WAKE);
    });
  }

  // ------------------------------------------------------------------------- consultas do gateway

  /** Arquivo de um documento da fila, para o gateway baixar (até FILE_TTL depois do envio). */
  file(id: number): Promise<GatewayFile | null> {
    return this.exclusive(async () => {
      const row = await this.sv.db.session((s) => s.get(OutboxMessage, id));
      if (!row || row.kind !== "document" || !row.storage_path || row.failed_at !== null) return null;
      if (row.sent_at !== null && this.sv.now() - row.sent_at > FILE_TTL) return null;
      if (!this.sv.storage.exists(row.storage_path)) return null;
      return {
        data: await this.sv.storage.get(row.storage_path),
        mime: row.mime || "application/octet-stream",
        filename: row.filename || "documento.pdf",
      };
    });
  }

  /**
   * Volta o robô inteiro (banco e documentos) a um instante dos últimos 30 dias, para desfazer um erro grave; tudo o
   * que veio depois some. O marcador devolvido em `undo` desfaz a restauração. Usado pelo `npm run restaurar` do gateway.
   */
  restore(target: { at?: number; bookmark?: string }): Promise<{ bookmark: string; undo: string }> {
    return this.exclusive(async () => {
      let bookmark: string;
      if (target.bookmark !== undefined) {
        if (!/^[0-9A-Za-z][0-9A-Za-z-]{10,200}$/.test(target.bookmark)) throw new RestoreError("marcador inválido");
        bookmark = target.bookmark;
      } else {
        const at = Number(target.at);
        const now = this.sv.now();
        if (!Number.isFinite(at) || at >= now) throw new RestoreError("escolha um instante no passado");
        if (at <= now - RESTORE_WINDOW + MINUTE) throw new RestoreError("só dá para voltar até 30 dias");
        bookmark = await this.host.bookmarkForTime(at).catch((exc: unknown) => {
          throw new RestoreError(restoreProblem(exc));
        });
      }
      const undo = await this.host.restoreOnNextSession(bookmark).catch((exc: unknown) => {
        throw new RestoreError(restoreProblem(exc));
      });
      console.warn(`restauração do banco agendada (marcador ${bookmark}); para desfazer, volte ao marcador ${undo}`);
      for (const ws of this.host.sockets()) safeClose(ws, CLOSE_RESTORING, "robô reiniciando (restauração do banco)");
      this.host.restart("restauração do banco");
      return { bookmark, undo };
    });
  }

  /** Situação do robô para o gateway (`npm run status`) e para quem tem o token. */
  status(): Promise<Record<string, unknown>> {
    return this.exclusive(async () => {
      const [healthy, why] = await heartbeat.health(this.sv);
      const pending = await this.sv.db.session((s) => transport.pendingCount(s));
      const st = this.sv.state;
      const disk = storageUsage(this.sv.db.sql, this.sv.settings.storage_limit_mb);
      return {
        ok: healthy,
        situacao: why,
        gateway: st.get("gateway") ?? "o gateway ainda não se conectou",
        aparelho: st.get("gateway_device") ?? null,
        whatsapp: st.get("whatsapp_ok") === true,
        numero: st.get("me") ?? null,
        fila_envio: pending,
        monitor: this.sv.settings.healthcheck_url ? (st.get("heartbeat_note") ?? "aguardando o primeiro sinal") : "desligado",
        banco_mb: Math.round(disk.mb),
        avisos: [...configWarnings(this.sv.settings, this.sv.llm !== null), ...(disk.warning ? [disk.warning] : [])],
      };
    });
  }
}
