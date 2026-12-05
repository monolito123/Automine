/**
 * Arquivos (documentos, contratos, faturas) cifrados com AES-256-GCM e guardados em blocos no SQLite do
 * Durable Object — sem bucket nem disco à parte.
 *
 * A chave vem do segredo STORAGE_KEY (32 bytes em base64). Sem ele, uma chave é gerada e guardada no próprio banco
 * (prático para testar; em produção defina o segredo e guarde uma cópia: sem a chave os arquivos não podem ser lidos).
 */
import type { Sql } from "./db/sql";
import { localDate, utcnow } from "./timeutil";
import { base64ToBytes, bytesToBase64, randomHex, sha256Hex } from "./util";

const CHUNK = 1024 * 1024; // 1 MiB por linha (bem abaixo do limite de linha do SQLite do Durable Object)
const IV_BYTES = 12;

/**
 * Espaço usado pelo banco (documentos cifrados inclusos) contra o limite do plano (`STORAGE_LIMIT_MB`). Cheio, o
 * Durable Object recusa gravações (SQLITE_FULL) e o robô deixa de atender; a partir de 80% a equipe é avisada.
 */
export function storageUsage(sql: Sql, limitMb: number): { mb: number; pct: number; warning: string | null } {
  const mb = sql.size() / 1_000_000;
  const pct = limitMb > 0 ? (mb / limitMb) * 100 : 0;
  const warning =
    pct >= 80
      ? `banco com ${Math.round(mb)} MB de ${limitMb} MB (${Math.floor(pct)}%): cheio, o robô para de gravar — veja docs/CUSTOS.md (armazenamento)`
      : null;
  return { mb, pct, warning };
}

export function newStorageKey(): string {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return bytesToBase64(raw);
}

export class Storage {
  private key: Promise<CryptoKey> | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly keyB64: string,
  ) {}

  /** Chave em uso: a do segredo ou a gerada e guardada no banco. */
  private resolveKey(): string {
    if (this.keyB64) return this.keyB64;
    const row = this.sql.all<{ value: string }>("SELECT value FROM kv WHERE key = 'storage_key'")[0];
    if (row) return row.value;
    const generated = newStorageKey();
    this.sql.run("INSERT INTO kv (key, value) VALUES ('storage_key', ?)", generated);
    console.warn("STORAGE_KEY não definida: gerei uma chave e guardei no banco (defina o segredo em produção)");
    return generated;
  }

  get usingGeneratedKey(): boolean {
    return !this.keyB64;
  }

  private cryptoKey(): Promise<CryptoKey> {
    if (!this.key) {
      const raw = base64ToBytes(this.resolveKey());
      if (raw.length !== 32) throw new Error("STORAGE_KEY precisa ter 32 bytes em base64 (gere com: openssl rand -base64 32)");
      this.key = crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    }
    return this.key;
  }

  /** Grava os bytes cifrados e devolve [caminho, sha256 do conteúdo original]. */
  async put(data: Uint8Array, category: string, suffix = ""): Promise<[string, string]> {
    const day = localDate(utcnow());
    const path = `${category}/${day.slice(0, 4)}/${day.slice(5, 7)}/${randomHex(16)}${suffix}.enc`;
    const iv = new Uint8Array(IV_BYTES);
    crypto.getRandomValues(iv);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.cryptoKey(), data as BufferSource));
    const blob = new Uint8Array(IV_BYTES + cipher.length);
    blob.set(iv, 0);
    blob.set(cipher, IV_BYTES);
    const digest = await sha256Hex(data);
    const chunks = Math.max(1, Math.ceil(blob.length / CHUNK));
    this.sql.transaction(() => {
      for (let i = 0; i < chunks; i++) {
        this.sql.run("INSERT INTO file_chunks (path, idx, data) VALUES (?, ?, ?)", path, i, blob.subarray(i * CHUNK, (i + 1) * CHUNK));
      }
      this.sql.run("INSERT INTO files (path, size, chunks, created_at) VALUES (?, ?, ?, ?)", path, data.length, chunks, utcnow());
    });
    return [path, digest];
  }

  async get(path: string): Promise<Uint8Array> {
    const rows = this.sql.all<{ data: Uint8Array | ArrayBuffer }>("SELECT data FROM file_chunks WHERE path = ? ORDER BY idx", path);
    if (!rows.length) throw new Error(`arquivo não encontrado: ${path}`);
    const parts = rows.map((r) => (r.data instanceof ArrayBuffer ? new Uint8Array(r.data) : r.data));
    const total = parts.reduce((n, p) => n + p.length, 0);
    const blob = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      blob.set(p, offset);
      offset += p.length;
    }
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: blob.subarray(0, IV_BYTES) },
      await this.cryptoKey(),
      blob.subarray(IV_BYTES) as BufferSource,
    );
    return new Uint8Array(plain);
  }

  exists(path: string): boolean {
    return this.sql.all("SELECT 1 AS x FROM files WHERE path = ?", path).length > 0;
  }

  delete(path: string): void {
    this.sql.run("DELETE FROM file_chunks WHERE path = ?", path);
    this.sql.run("DELETE FROM files WHERE path = ?", path);
  }

  /** Quantidade e bytes guardados (para o /status). */
  usage(): { files: number; bytes: number } {
    const row = this.sql.all<{ n: number; b: number | null }>("SELECT COUNT(*) AS n, SUM(size) AS b FROM files")[0];
    return { files: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0) };
  }
}

export { sha256Hex as sha256 };
