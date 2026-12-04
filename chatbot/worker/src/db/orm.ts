/**
 * Camada de dados mínima no estilo do SQLAlchemy usado na versão anterior:
 * - entidades são objetos comuns (campos com o mesmo nome das colunas);
 * - a sessão guarda um mapa de identidade (a mesma linha é sempre o mesmo objeto);
 * - alterações são gravadas no `flush()` (automático antes de cada consulta e no fim da sessão);
 * - `rollback()` desfaz tudo o que a sessão gravou (diário de desfazer), mesmo depois de `await`s —
 *   seguro porque o Durable Object trata um evento de cada vez.
 */
import type { Row, Sql, SqlValue } from "./sql";
import { utcnow } from "../timeutil";

export type ColKind = "int" | "float" | "text" | "bool" | "json" | "ts" | "date" | "blob";

export interface ModelMeta {
  table: string;
  pk: string;
  autoId: boolean;
  cols: Record<string, ColKind>;
  defaults: Record<string, () => unknown>;
  /** Colunas atualizadas com o horário atual a cada UPDATE (onupdate). */
  touch: string[];
}

export const META = Symbol.for("automine.meta");
const VALUES = Symbol.for("automine.values");
const SESSION = Symbol.for("automine.session");
const SNAP = Symbol.for("automine.snap");

export class Entity {
  [VALUES]: Record<string, unknown> = {};
  [SESSION]?: Session;
  [SNAP]?: Record<string, SqlValue>;
}

/** Classe de entidade registrada com `defineModel` (os metadados ficam na própria classe). */
export type ModelClass<T extends Entity> = new () => T;

export function metaFor(cls: ModelClass<Entity>): ModelMeta {
  const meta = (cls as unknown as { [META]?: ModelMeta })[META];
  if (!meta) throw new Error(`${cls.name} não foi registrada com defineModel`);
  return meta;
}

/** Campos graváveis de uma entidade (para criação). */
export type Init<T> = { [K in keyof T]?: T[K] extends (...args: never[]) => unknown ? never : T[K] };

export function defineModel<T extends Entity>(
  cls: new () => T,
  spec: { table: string; pk?: string; autoId?: boolean; cols: Record<string, ColKind>; defaults?: Record<string, () => unknown>; touch?: string[] },
): ModelClass<T> {
  const meta: ModelMeta = {
    table: spec.table,
    pk: spec.pk ?? "id",
    autoId: spec.autoId ?? true,
    cols: spec.cols,
    defaults: spec.defaults ?? {},
    touch: spec.touch ?? [],
  };
  for (const [col, kind] of Object.entries(meta.cols)) {
    Object.defineProperty(cls.prototype, col, {
      configurable: true,
      enumerable: true,
      get(this: Entity) {
        // estruturas JSON podem ser alteradas por dentro: entram na conferência do próximo flush
        if (kind === "json") this[SESSION]?.markDirty(this);
        return this[VALUES][col];
      },
      set(this: Entity, value: unknown) {
        this[VALUES][col] = value;
        this[SESSION]?.markDirty(this);
      },
    });
  }
  (cls as unknown as { [META]: ModelMeta })[META] = meta;
  return cls;
}

export function metaOf(e: Entity): ModelMeta {
  return metaFor(e.constructor as ModelClass<Entity>);
}

/** Nova entidade (ainda fora do banco) com os valores padrão do modelo. */
export function create<T extends Entity>(cls: ModelClass<T>, init: Init<T> = {}): T {
  const e = new cls();
  const meta = metaFor(cls);
  const values = e[VALUES];
  for (const col of Object.keys(meta.cols)) values[col] = null;
  for (const [col, make] of Object.entries(meta.defaults)) values[col] = make();
  for (const [k, v] of Object.entries(init)) {
    if (v === undefined) continue;
    if (k in meta.cols) values[k] = v;
    else (e as Record<string, unknown>)[k] = v;
  }
  return e;
}

export function isPersisted(e: Entity): boolean {
  return e[SNAP] !== undefined;
}

/** Valores atuais das colunas (cópia rasa), para exportações e auditoria. */
export function columnsOf(e: Entity): Record<string, unknown> {
  return { ...e[VALUES] };
}

function serialize(kind: ColKind, v: unknown): SqlValue {
  if (v === null || v === undefined) return null;
  switch (kind) {
    case "bool":
      return v ? 1 : 0;
    case "json":
      return JSON.stringify(v);
    case "blob":
      return v as Uint8Array;
    case "int":
    case "ts":
      return typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
    case "float":
      return Number(v);
    default:
      return String(v);
  }
}

function deserialize(kind: ColKind, v: SqlValue | bigint | boolean): unknown {
  if (v === null || v === undefined) return null;
  switch (kind) {
    case "bool":
      return v === 1 || v === true || v === "1";
    case "json":
      return typeof v === "string" ? JSON.parse(v) : v;
    case "blob":
      return v instanceof ArrayBuffer ? new Uint8Array(v) : v;
    case "int":
    case "ts":
    case "float":
      return typeof v === "bigint" ? Number(v) : v;
    default:
      return v;
  }
}

function sameValue(a: SqlValue, b: SqlValue): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}

/** Monta "SELECT ... FROM t [WHERE ...]" aceitando condição ou cláusulas ORDER/LIMIT direto. */
function tail(where: string): string {
  const w = where.trim();
  if (!w) return "";
  return /^(order|limit|group)\b/i.test(w) ? ` ${w}` : ` WHERE ${w}`;
}

export class Session {
  private readonly identity = new Map<string, Map<SqlValue, Entity>>();
  private pending: Entity[] = [];
  private readonly dirty = new Set<Entity>();
  private deleted: Entity[] = [];
  private undo: Array<() => void> = [];
  private closed = false;

  constructor(readonly sql: Sql) {}

  // ------------------------------------------------------------------ objetos

  add<T extends Entity>(e: T): T {
    if (e[SESSION] === this && !this.closed) return e;
    if (e[SNAP] !== undefined) {
      // objeto já gravado, vindo de outra sessão: passa a ser acompanhado por esta
      const meta = metaOf(e);
      const id = e[VALUES][meta.pk] as SqlValue;
      const current = this.identity.get(meta.table)?.get(id);
      if (current && current !== e) throw new Error(`${meta.table}#${String(id)} já carregado nesta sessão`);
      this.attach(meta, id, e);
      this.dirty.add(e);
      return e;
    }
    e[SESSION] = this;
    this.pending.push(e);
    return e;
  }

  delete(e: Entity): void {
    const idx = this.pending.indexOf(e);
    if (idx >= 0) {
      this.pending.splice(idx, 1);
      e[SESSION] = undefined;
      return;
    }
    if (e[SNAP] !== undefined) {
      if (e[SESSION] !== this) this.add(e);
      this.dirty.delete(e);
      this.deleted.push(e);
    }
  }

  markDirty(e: Entity): void {
    if (!this.closed && e[SNAP] !== undefined) this.dirty.add(e);
  }

  // ------------------------------------------------------------------ consultas

  get<T extends Entity>(cls: ModelClass<T>, id: SqlValue | undefined): T | null {
    if (id === null || id === undefined) return null;
    const meta = metaFor(cls);
    const hit = this.identity.get(meta.table)?.get(id);
    if (hit) return hit as T;
    this.flush();
    const rows = this.sql.all(`SELECT * FROM ${meta.table} WHERE ${meta.pk} = ?`, id);
    return rows.length ? this.load(cls, rows[0]!) : null;
  }

  /** Lista de entidades: `where` é a condição SQL (sem WHERE), podendo terminar com ORDER BY / LIMIT. */
  all<T extends Entity>(cls: ModelClass<T>, where = "", ...params: SqlValue[]): T[] {
    this.flush();
    const meta = metaFor(cls);
    const rows = this.sql.all(`SELECT * FROM ${meta.table}${tail(where)}`, ...params);
    return rows.map((r) => this.load(cls, r));
  }

  /** Primeira entidade que atende à condição (ou null). */
  first<T extends Entity>(cls: ModelClass<T>, where = "", ...params: SqlValue[]): T | null {
    const clause = /\blimit\b/i.test(where) ? where : `${where} LIMIT 1`;
    return this.all(cls, clause, ...params)[0] ?? null;
  }

  count<T extends Entity>(cls: ModelClass<T>, where = "", ...params: SqlValue[]): number {
    this.flush();
    const row = this.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${metaFor(cls).table}${tail(where)}`, ...params)[0];
    return Number(row?.n ?? 0);
  }

  /** Primeiro valor da primeira linha de uma consulta livre (contagens, somas). */
  scalar<T = SqlValue>(query: string, ...params: SqlValue[]): T | null {
    this.flush();
    const row = this.sql.all(query, ...params)[0];
    if (!row) return null;
    const first = Object.values(row)[0];
    return (typeof first === "bigint" ? Number(first) : first) as T;
  }

  rows<T = Row>(query: string, ...params: SqlValue[]): T[] {
    this.flush();
    return this.sql.all<T>(query, ...params);
  }

  /** Comando livre (exclusões em massa). Não entra no diário de desfazer; tira a tabela do mapa de identidade. */
  execRaw(table: string, query: string, ...params: SqlValue[]): void {
    this.flush();
    this.sql.run(query, ...params);
    const map = this.identity.get(table);
    if (map) {
      for (const e of map.values()) {
        e[SESSION] = undefined;
      }
      map.clear();
    }
  }

  // ------------------------------------------------------------------ gravação

  flush(): void {
    if (this.closed) throw new Error("sessão encerrada");
    if (!this.pending.length && !this.dirty.size && !this.deleted.length) return;
    const pending = this.pending;
    this.pending = [];
    for (const e of pending) this.insert(e);
    for (const e of [...this.dirty]) this.update(e);
    this.dirty.clear();
    const deleted = this.deleted;
    this.deleted = [];
    for (const e of deleted) this.remove(e);
  }

  /** Confirma: grava o que falta e descarta o diário de desfazer. */
  commit(): void {
    this.flush();
    this.undo = [];
  }

  /** Desfaz tudo o que esta sessão gravou desde o último commit. */
  rollback(): void {
    const undo = this.undo.reverse();
    this.undo = [];
    if (undo.length) {
      this.sql.transaction(() => {
        for (const fn of undo) fn();
      });
    }
    this.close();
  }

  close(): void {
    for (const map of this.identity.values()) for (const e of map.values()) e[SESSION] = undefined;
    for (const e of this.pending) e[SESSION] = undefined;
    this.identity.clear();
    this.pending = [];
    this.dirty.clear();
    this.deleted = [];
    this.closed = true;
  }

  // ------------------------------------------------------------------ interno

  private attach(meta: ModelMeta, id: SqlValue, e: Entity): void {
    let map = this.identity.get(meta.table);
    if (!map) this.identity.set(meta.table, (map = new Map()));
    map.set(id, e);
    e[SESSION] = this;
  }

  private load<T extends Entity>(cls: ModelClass<T>, row: Row): T {
    const meta = metaFor(cls);
    const id = row[meta.pk] as SqlValue;
    const hit = this.identity.get(meta.table)?.get(id);
    if (hit) return hit as T;
    const e = new cls();
    const values = e[VALUES];
    const snap: Record<string, SqlValue> = {};
    for (const [col, kind] of Object.entries(meta.cols)) {
      const raw = (row[col] ?? null) as SqlValue;
      values[col] = deserialize(kind, raw);
      snap[col] = serialize(kind, values[col]);
    }
    e[SNAP] = snap;
    this.attach(meta, id, e);
    return e;
  }

  private insert(e: Entity): void {
    const meta = metaOf(e);
    const values = e[VALUES];
    const cols = Object.keys(meta.cols).filter((c) => !(meta.autoId && c === meta.pk && (values[c] === null || values[c] === undefined)));
    const params = cols.map((c) => serialize(meta.cols[c]!, values[c]));
    const sql = `INSERT INTO ${meta.table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING ${meta.pk}`;
    const row = this.sql.all(sql, ...params)[0]!;
    const id = row[meta.pk] as SqlValue;
    values[meta.pk] = typeof id === "bigint" ? Number(id) : id;
    const snap: Record<string, SqlValue> = {};
    for (const [col, kind] of Object.entries(meta.cols)) snap[col] = serialize(kind, values[col]);
    e[SNAP] = snap;
    this.attach(meta, values[meta.pk] as SqlValue, e);
    const pk = values[meta.pk] as SqlValue;
    this.undo.push(() => this.sql.run(`DELETE FROM ${meta.table} WHERE ${meta.pk} = ?`, pk));
  }

  private update(e: Entity): void {
    const meta = metaOf(e);
    const snap = e[SNAP];
    if (!snap) return;
    const values = e[VALUES];
    const changed: string[] = [];
    for (const [col, kind] of Object.entries(meta.cols)) {
      if (!sameValue(serialize(kind, values[col]), snap[col] ?? null)) changed.push(col);
    }
    if (!changed.length) return;
    for (const col of meta.touch) {
      if (!changed.includes(col)) {
        values[col] = utcnow();
        changed.push(col);
      }
    }
    const params = changed.map((c) => serialize(meta.cols[c]!, values[c]));
    const pk = snap[meta.pk] ?? null;
    this.sql.run(`UPDATE ${meta.table} SET ${changed.map((c) => `${c} = ?`).join(", ")} WHERE ${meta.pk} = ?`, ...params, pk);
    const old = changed.map((c) => snap[c] ?? null);
    this.undo.push(() =>
      this.sql.run(`UPDATE ${meta.table} SET ${changed.map((c) => `${c} = ?`).join(", ")} WHERE ${meta.pk} = ?`, ...old, pk),
    );
    for (const c of changed) snap[c] = serialize(meta.cols[c]!, values[c]);
  }

  private remove(e: Entity): void {
    const meta = metaOf(e);
    const snap = e[SNAP];
    if (!snap) return;
    const pk = snap[meta.pk] ?? null;
    this.sql.run(`DELETE FROM ${meta.table} WHERE ${meta.pk} = ?`, pk);
    const cols = Object.keys(snap);
    const old = cols.map((c) => snap[c] ?? null);
    this.undo.push(() =>
      this.sql.run(`INSERT INTO ${meta.table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...old),
    );
    this.identity.get(meta.table)?.delete(pk);
    e[SNAP] = undefined;
    e[SESSION] = undefined;
  }
}

/** Banco: abre sessões (uma por evento), grava no fim e desfaz tudo se der erro. */
export class Database {
  constructor(readonly sql: Sql) {}

  async session<T>(fn: (s: Session) => Promise<T> | T): Promise<T> {
    const s = new Session(this.sql);
    let result: T;
    try {
      result = await fn(s);
      s.commit();
    } catch (err) {
      s.rollback();
      throw err;
    }
    s.close();
    return result;
  }

  /** Sessão síncrona (sem await dentro): rotinas curtas e testes. */
  sessionSync<T>(fn: (s: Session) => T): T {
    const s = new Session(this.sql);
    try {
      const result = fn(s);
      s.commit();
      s.close();
      return result;
    } catch (err) {
      s.rollback();
      throw err;
    }
  }
}
