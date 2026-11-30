import { DurableObject } from "cloudflare:workers";
import { extractHints } from "./headers";
import {
  BACKLOG_PAGE_BYTES,
  MAX_EVENTS,
  RETENTION_MS,
  type Env,
  type EventSummary,
  type IngestInput,
  type IngestResult,
  type ReplayResult,
  type Sender,
  type ServerMessage,
  type StoredEvent,
} from "./types";

// Summary columns compute the body size in SQL so listing never loads bodies.
const SUMMARY_COLUMNS =
  "id, received_at, method, path, headers, delivered, COALESCE(length(body), 0) AS size, " +
  "sender_ip, sender_country, sender_asn, sender_org";
// Added after the first release; channels created before then get them when their object starts.
const SENDER_COLUMNS = [
  ["sender_ip", "TEXT"],
  ["sender_country", "TEXT"],
  ["sender_asn", "INTEGER"],
  ["sender_org", "TEXT"],
] as const;
const EVENT_COLUMNS = `${SUMMARY_COLUMNS}, query, body, requeued`;

interface SummaryRow extends Record<string, SqlStorageValue> {
  id: number;
  received_at: number;
  method: string;
  path: string;
  headers: string;
  delivered: number;
  size: number;
  sender_ip: string | null;
  sender_country: string | null;
  sender_asn: number | null;
  sender_org: string | null;
}

interface EventRow extends SummaryRow {
  query: string;
  body: ArrayBuffer;
  requeued: number;
}

function toBase64(buf: ArrayBuffer): string {
  const view = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    bin += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Null when nothing is known about the sender (older events, or a runtime without Cloudflare data such as the test pool).
function toSender(r: SummaryRow): Sender | null {
  const sender = { ip: r.sender_ip, country: r.sender_country, asn: r.sender_asn, organization: r.sender_org };
  return Object.values(sender).every((v) => v === null) ? null : sender;
}

export class Channel extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.addSenderColumns();
  }

  // Adds the sender columns an older events table lacks. Objects without an
  // events table (unknown ids) are left without storage.
  private addSenderColumns(): void {
    const { sql } = this.ctx.storage;
    const existing = new Set(
      sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('events')")
        .toArray()
        .map((c) => c.name),
    );
    if (existing.size === 0) return;
    for (const [name, type] of SENDER_COLUMNS) {
      if (!existing.has(name)) sql.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }
  }

  async fetch(req: Request): Promise<Response> {
    if (!(await this.exists())) return new Response("not found", { status: 404 });
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const role = new URL(req.url).searchParams.get("role");
    if (role !== "forwarder" && role !== "viewer") return new Response("bad role", { status: 400 });
    if (role === "forwarder") {
      const gen = new URL(req.url).searchParams.get("gen");
      if (gen === null || !/^(0|[1-9][0-9]{0,8})$/.test(gen) || Number(gen) !== (await this.forwarderGen())) {
        return new Response("unauthorized", { status: 401 });
      }
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let msg: { type?: unknown; id?: unknown; after?: unknown };
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (msg === null || typeof msg !== "object" || !this.ctx.getTags(ws).includes("forwarder")) return;
    if (!this.hasSchema()) return;
    if (msg.type === "hello") {
      const after = Number.isSafeInteger(msg.after) && (msg.after as number) > 0 ? (msg.after as number) : 0;
      this.sendBacklog(ws, after);
    } else if (msg.type === "ack" && typeof msg.id === "number") {
      const cursor = this.ctx.storage.sql.exec(
        "UPDATE events SET delivered = 1, requeued = 0 WHERE id = ? AND delivered = 0",
        msg.id,
      );
      if (cursor.rowsWritten > 0) this.notifyViewers(msg.id);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    ws.close(1000);
  }

  // Sends undelivered events with id > after, one page at a time: sent frames
  // stay buffered in memory, so a full backlog must not go out in one go. The
  // page budget counts serialized frame length; the first row always goes out.
  private sendBacklog(ws: WebSocket, after: number): void {
    const cursor = this.ctx.storage.sql.exec<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE delivered = 0 AND received_at >= ? AND id > ? ORDER BY id ASC`,
      Date.now() - RETENTION_MS,
      after,
    );
    let last = after;
    let bytes = 0;
    let more = false;
    for (const row of cursor) {
      // A queued replay must be forwarded even by a client that already handled it.
      const frame = JSON.stringify(this.toEventMessage(row, row.requeued === 1));
      if (bytes > 0 && bytes + frame.length > BACKLOG_PAGE_BYTES) {
        more = true;
        break;
      }
      this.sendFrame(ws, frame);
      last = row.id;
      bytes += frame.length;
    }
    this.send(ws, { type: "backlog", last, more });
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    this.sendFrame(ws, JSON.stringify(msg));
  }

  private sendFrame(ws: WebSocket, frame: string): void {
    try {
      ws.send(frame);
    } catch {
      // A dead socket must not break delivery to the others.
    }
  }

  private broadcast(tag: "forwarder" | "viewer", msg: ServerMessage): void {
    for (const ws of this.ctx.getWebSockets(tag)) this.send(ws, msg);
  }

  private getRow(id: number): EventRow | undefined {
    return this.ctx.storage.sql.exec<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events WHERE id = ?`, id).toArray()[0];
  }

  private notifyViewers(id: number): void {
    const row = this.ctx.storage.sql
      .exec<SummaryRow>(`SELECT ${SUMMARY_COLUMNS} FROM events WHERE id = ?`, id)
      .toArray()[0];
    if (row) this.broadcast("viewer", { type: "notify", event: this.toSummary(row) });
  }

  private toEventMessage(r: EventRow, replay: boolean): ServerMessage {
    return {
      type: "event",
      id: r.id,
      receivedAt: r.received_at,
      method: r.method,
      path: r.path,
      query: r.query,
      headers: JSON.parse(r.headers),
      body: toBase64(r.body),
      replay,
    };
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
        delivered INTEGER DEFAULT 0,
        requeued INTEGER DEFAULT 0,
        sender_ip TEXT,
        sender_country TEXT,
        sender_asn INTEGER,
        sender_org TEXT
      )`,
    );
    sql.exec("CREATE INDEX IF NOT EXISTS events_received_at ON events (received_at)");
  }

  // The exact row count of events, kept in meta so the cap check never scans.
  // Every insert or delete must adjust it in the same synchronous block.
  private eventCount(): number {
    return Number(this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'event_count'").one().value);
  }

  private adjustEventCount(delta: number): void {
    if (delta !== 0) {
      this.ctx.storage.sql.exec("UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = 'event_count'", delta);
    }
  }

  // Deletes expired rows and returns how many went away. changes() counts
  // table rows only, unlike rowsWritten which also counts index entries.
  private purgeExpired(): number {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM events WHERE received_at < ?", Date.now() - RETENTION_MS);
    const deleted = sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
    this.adjustEventCount(-deleted);
    return deleted;
  }

  // Tables exist only for channels created through init(); unknown ids must
  // never get any storage, so every entry point checks this first.
  private hasSchema(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
        .toArray().length > 0
    );
  }

  async init(): Promise<void> {
    this.createSchema();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)",
      String(Date.now()),
    );
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('event_count', '0')");
  }

  async exists(): Promise<boolean> {
    if (!this.hasSchema()) return false;
    return this.ctx.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'created_at'").toArray().length > 0;
  }

  // The forwarder token generation, kept in meta; a missing key means 0.
  // Null when the channel does not exist.
  async forwarderGen(): Promise<number | null> {
    if (!(await this.exists())) return null;
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'forwarder_gen'")
      .toArray()[0];
    return row ? Number(row.value) : 0;
  }

  // Bumps the generation so tokens issued before stop working, and drops every
  // forwarder socket. Viewers and stored events are untouched.
  async rotateForwarder(): Promise<number | null> {
    const current = await this.forwarderGen();
    if (current === null) return null;
    const next = current + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('forwarder_gen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(next),
    );
    for (const ws of this.ctx.getWebSockets("forwarder")) {
      try {
        ws.close(4001, "token rotated");
      } catch {
        // Already closed.
      }
    }
    return next;
  }

  async ingest(input: IngestInput): Promise<IngestResult> {
    if (!(await this.exists())) return "not_found";
    const sql = this.ctx.storage.sql;
    this.purgeExpired();
    if (this.eventCount() >= MAX_EVENTS) return "full";
    // A Worker from before the sender columns sends none while a deploy is rolling out.
    const sender: Partial<Sender> = input.sender ?? {};
    const { id } = sql
      .exec<{ id: number }>(
        "INSERT INTO events (received_at, method, path, query, headers, body, sender_ip, sender_country, sender_asn, sender_org) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        input.receivedAt,
        input.method,
        input.path,
        input.query,
        JSON.stringify(input.headers),
        input.body,
        sender.ip ?? null,
        sender.country ?? null,
        sender.asn ?? null,
        sender.organization ?? null,
      )
      .one();
    this.adjustEventCount(1);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(input.receivedAt + RETENTION_MS);
    }
    await this.onInserted(id);
    return "ok";
  }

  private async onInserted(id: number): Promise<void> {
    const row = this.getRow(id);
    if (!row) return;
    this.broadcast("forwarder", this.toEventMessage(row, false));
    this.broadcast("viewer", { type: "notify", event: this.toSummary(row) });
  }

  async replay(id: number): Promise<ReplayResult> {
    if (!this.hasSchema()) return "not_found";
    const row = this.getRow(id);
    if (!row) return "not_found";
    if (this.ctx.getWebSockets("forwarder").length > 0) {
      this.broadcast("forwarder", this.toEventMessage(row, true));
      return "sent";
    }
    this.ctx.storage.sql.exec("UPDATE events SET delivered = 0, requeued = 1 WHERE id = ?", id);
    this.notifyViewers(id);
    return "queued";
  }

  async listEvents(): Promise<EventSummary[]> {
    if (!this.hasSchema()) return [];
    const cutoff = Date.now() - RETENTION_MS;
    return this.ctx.storage.sql
      .exec<SummaryRow>(`SELECT ${SUMMARY_COLUMNS} FROM events WHERE received_at >= ? ORDER BY id DESC`, cutoff)
      .toArray()
      .map((r) => this.toSummary(r));
  }

  async getEvent(id: number): Promise<StoredEvent | null> {
    if (!this.hasSchema()) return null;
    const row = this.ctx.storage.sql
      .exec<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events WHERE id = ? AND received_at >= ?`, id, Date.now() - RETENTION_MS)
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
    if (!this.hasSchema()) return;
    this.ctx.storage.sql.exec("DELETE FROM events");
    this.ctx.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'event_count'");
    this.broadcast("viewer", { type: "cleared" });
  }

  // Returns whether the channel existed; an unknown id is left untouched.
  async destroy(): Promise<boolean> {
    if (!(await this.exists())) return false;
    this.broadcast("viewer", { type: "deleted" });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "channel deleted");
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return true;
  }

  async alarm(): Promise<void> {
    if (!this.hasSchema()) return;
    const sql = this.ctx.storage.sql;
    this.purgeExpired();
    const { oldest } = sql
      .exec<{ oldest: number | null }>("SELECT MIN(received_at) AS oldest FROM events")
      .one();
    if (oldest !== null) await this.ctx.storage.setAlarm(oldest + RETENTION_MS);
  }

  private toSummary(r: SummaryRow): EventSummary {
    return {
      id: r.id,
      receivedAt: r.received_at,
      method: r.method,
      path: r.path,
      size: r.size,
      delivered: r.delivered === 1,
      hints: extractHints(JSON.parse(r.headers)),
      sender: toSender(r),
    };
  }
}
