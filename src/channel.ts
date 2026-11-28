import { DurableObject } from "cloudflare:workers";
import { extractHints } from "./headers";
import {
  MAX_EVENTS,
  RETENTION_MS,
  type Env,
  type EventSummary,
  type IngestInput,
  type IngestResult,
  type StoredEvent,
} from "./types";

interface EventRow extends Record<string, SqlStorageValue> {
  id: number;
  received_at: number;
  method: string;
  path: string;
  query: string;
  headers: string;
  body: ArrayBuffer;
  delivered: number;
}

function toBase64(buf: ArrayBuffer): string {
  const view = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    bin += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export class Channel extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.createSchema();
  }

  private createSchema(): void {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
    sql.exec(
      `CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        received_at INTEGER,
        method TEXT,
        path TEXT,
        query TEXT,
        headers TEXT,
        body BLOB,
        delivered INTEGER DEFAULT 0
      )`,
    );
  }

  async init(): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)",
      String(Date.now()),
    );
  }

  async exists(): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'created_at'").toArray().length > 0;
  }

  async ingest(input: IngestInput): Promise<IngestResult> {
    if (!(await this.exists())) return "not_found";
    const sql = this.ctx.storage.sql;
    const { n } = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one();
    if (n >= MAX_EVENTS) return "full";
    const { id } = sql
      .exec<{ id: number }>(
        "INSERT INTO events (received_at, method, path, query, headers, body) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        input.receivedAt,
        input.method,
        input.path,
        input.query,
        JSON.stringify(input.headers),
        input.body,
      )
      .one();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(input.receivedAt + RETENTION_MS);
    }
    await this.onInserted(id);
    return "ok";
  }

  private async onInserted(_id: number): Promise<void> {}

  async listEvents(): Promise<EventSummary[]> {
    const cutoff = Date.now() - RETENTION_MS;
    return this.ctx.storage.sql
      .exec<EventRow>("SELECT * FROM events WHERE received_at >= ? ORDER BY id DESC", cutoff)
      .toArray()
      .map((r) => this.toSummary(r));
  }

  async getEvent(id: number): Promise<StoredEvent | null> {
    const row = this.ctx.storage.sql
      .exec<EventRow>("SELECT * FROM events WHERE id = ?", id)
      .toArray()[0];
    if (!row) return null;
    let bodyText: string | null = null;
    let bodyBase64: string | null = null;
    try {
      bodyText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.body);
    } catch {
      bodyBase64 = toBase64(row.body);
    }
    return {
      ...this.toSummary(row),
      query: row.query,
      headers: JSON.parse(row.headers),
      bodyText,
      bodyBase64,
    };
  }

  async clearEvents(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM events");
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // The instance stays alive after deleteAll, so restore the empty schema.
    this.createSchema();
  }

  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM events WHERE received_at < ?", Date.now() - RETENTION_MS);
    const { oldest } = sql
      .exec<{ oldest: number | null }>("SELECT MIN(received_at) AS oldest FROM events")
      .one();
    if (oldest !== null) await this.ctx.storage.setAlarm(oldest + RETENTION_MS);
  }

  private toSummary(r: EventRow): EventSummary {
    return {
      id: r.id,
      receivedAt: r.received_at,
      method: r.method,
      path: r.path,
      size: r.body.byteLength,
      delivered: r.delivered === 1,
      hints: extractHints(JSON.parse(r.headers)),
    };
  }
}
