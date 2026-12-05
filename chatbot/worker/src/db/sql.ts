/**
 * Acesso mínimo ao SQLite, igual no Durable Object (`ctx.storage.sql`, síncrono) e nos testes (`node:sqlite`).
 * Toda a lógica do robô fala só com esta interface.
 */
export type SqlValue = string | number | null | Uint8Array | ArrayBuffer;
export type Row = Record<string, SqlValue>;

export interface Sql {
  /** Executa e devolve todas as linhas (consumidas na hora, antes de qualquer await). */
  all<T = Row>(query: string, ...params: SqlValue[]): T[];
  /** Executa um comando sem resultado. */
  run(query: string, ...params: SqlValue[]): void;
  /** Vários comandos separados por ";" (sem parâmetros) — usado na criação das tabelas. */
  script(sql: string): void;
  /** Transação atômica síncrona. */
  transaction<T>(fn: () => T): T;
  /** Tamanho do banco em bytes (para o /status). */
  size(): number;
}

/** SQLite do Durable Object. */
export class DurableSql implements Sql {
  constructor(private readonly storage: DurableObjectStorage) {}

  all<T = Row>(query: string, ...params: SqlValue[]): T[] {
    return this.storage.sql.exec(query, ...params).toArray() as T[];
  }

  run(query: string, ...params: SqlValue[]): void {
    this.storage.sql.exec(query, ...params).toArray();
  }

  script(sql: string): void {
    for (const stmt of splitStatements(sql)) this.storage.sql.exec(stmt).toArray();
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  size(): number {
    return this.storage.sql.databaseSize;
  }
}

/** Divide um script SQL simples (sem ";" dentro de textos) em comandos. */
export function splitStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
