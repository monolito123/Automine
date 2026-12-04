/** SQLite do Node no lugar do SQLite do Durable Object (mesma interface `Sql`). */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../../src/db/sql";

export class NodeSql implements Sql {
  readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private depth = 0;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
  }

  private stmt(query: string): StatementSync {
    let st = this.cache.get(query);
    if (!st) {
      st = this.db.prepare(query);
      this.cache.set(query, st);
    }
    return st;
  }

  all<T = Row>(query: string, ...params: SqlValue[]): T[] {
    return this.stmt(query).all(...(params as never[])) as T[];
  }

  run(query: string, ...params: SqlValue[]): void {
    this.stmt(query).run(...(params as never[]));
  }

  script(sql: string): void {
    this.db.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN");
    this.depth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.depth--;
    }
  }

  size(): number {
    const row = this.db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as { n: number };
    return Number(row.n);
  }
}
