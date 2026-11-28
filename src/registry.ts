import { DurableObject } from "cloudflare:workers";
import type { ChannelInfo, Env } from "./types";

export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
  }

  async add(id: string, label: string): Promise<ChannelInfo> {
    const createdAt = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO channels (id, label, created_at) VALUES (?, ?, ?)",
      id,
      label,
      createdAt,
    );
    return { id, label, createdAt };
  }

  async list(): Promise<ChannelInfo[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; label: string; created_at: number }>(
        "SELECT id, label, created_at FROM channels ORDER BY created_at DESC, rowid DESC",
      )
      .toArray()
      .map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at }));
  }

  async remove(id: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("DELETE FROM channels WHERE id = ?", id).rowsWritten > 0;
  }
}
