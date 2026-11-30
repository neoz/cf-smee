import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newChannelId } from "../src/ids";
import { MAX_EVENTS, RETENTION_MS, type IngestInput } from "../src/types";
import { bytes, channelStub, sampleInput, tableNames } from "./helpers";

describe("Channel storage", () => {
  it("is not found before init", async () => {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(newChannelId()));
    expect(await stub.exists()).toBe(false);
    expect(await stub.ingest(sampleInput())).toBe("not_found");
  });

  it("stores an event with hints", async () => {
    const { stub } = await channelStub();
    expect(await stub.ingest(sampleInput())).toBe("ok");
    const list = await stub.listEvents();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      method: "POST",
      path: "/hook",
      size: 7,
      delivered: false,
      hints: { "x-github-event": "push" },
    });
  });

  it("stores a text body as text", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [summary] = await stub.listEvents();
    const ev = await stub.getEvent(summary.id);
    expect(ev?.bodyText).toBe('{"a":1}');
    expect(ev?.bodyBase64).toBeNull();
  });

  it("stores a binary body as base64", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput({ body: bytes(0xff, 0x00, 0xfe) }));
    const [summary] = await stub.listEvents();
    const ev = await stub.getEvent(summary.id);
    expect(ev?.bodyText).toBeNull();
    expect(ev?.bodyBase64).toBe("/wD+");
    expect(ev?.size).toBe(3);
  });

  it("reports size in bytes, not characters", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput({ body: new TextEncoder().encode("héllo").buffer as ArrayBuffer }));
    const [summary] = await stub.listEvents();
    expect(summary.size).toBe(6);
  });

  it("stores an empty body", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput({ body: new ArrayBuffer(0) }));
    const [summary] = await stub.listEvents();
    const ev = await stub.getEvent(summary.id);
    expect(ev?.size).toBe(0);
    expect(ev?.bodyText).toBe("");
  });

  it("returns null for an unknown event", async () => {
    const { stub } = await channelStub();
    expect(await stub.getEvent(12345)).toBeNull();
  });

  it("rejects events beyond the cap", async () => {
    const { stub } = await channelStub();
    for (let i = 0; i < MAX_EVENTS; i++) {
      expect(await stub.ingest(sampleInput())).toBe("ok");
    }
    expect(await stub.ingest(sampleInput())).toBe("full");
  });

  it("purges expired events on alarm and reschedules", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    await stub.ingest(sampleInput());
    const [newest, oldest] = await stub.listEvents();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "UPDATE events SET received_at = ? WHERE id = ?",
        Date.now() - RETENTION_MS - 1,
        oldest.id,
      );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const list = await stub.listEvents();
    expect(list.map((e) => e.id)).toEqual([newest.id]);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("hides expired but unpurged events from getEvent", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [{ id }] = await stub.listEvents();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE events SET received_at = ? WHERE id = ?", Date.now() - RETENTION_MS - 1, id);
    });
    expect(await stub.getEvent(id)).toBeNull();
  });

  it("does not count expired rows toward the event cap", async () => {
    const { stub } = await channelStub();
    await runInDurableObject(stub, (_i, state) => {
      const old = Date.now() - RETENTION_MS - 1;
      for (let i = 0; i < MAX_EVENTS; i++) {
        state.storage.sql.exec("INSERT INTO events (received_at, method, path, query, headers, body) VALUES (?, 'POST', '/', '', '{}', x'00')", old);
      }
    });
    expect(await stub.ingest(sampleInput())).toBe("ok");
    expect(await stub.listEvents()).toHaveLength(1);
  });

  it("clears events", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    await stub.clearEvents();
    expect(await stub.listEvents()).toEqual([]);
    expect(await stub.exists()).toBe(true);
  });

  it("keeps the event counter in step with the table", async () => {
    const { stub } = await channelStub();
    const counts = () =>
      runInDurableObject(stub, (_i, state) => {
        const sql = state.storage.sql;
        const counter = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'event_count'").one().value);
        const actual = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n;
        return { counter, actual };
      });
    for (let i = 0; i < 3; i++) await stub.ingest(sampleInput());
    expect(await counts()).toEqual({ counter: 3, actual: 3 });

    // Alarm purge of an expired row.
    const [, , oldest] = await stub.listEvents();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE events SET received_at = ? WHERE id = ?", Date.now() - RETENTION_MS - 1, oldest.id);
    });
    await runDurableObjectAlarm(stub);
    expect(await counts()).toEqual({ counter: 2, actual: 2 });

    // Ingest-time purge of an expired row.
    const [, older] = await stub.listEvents();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE events SET received_at = ? WHERE id = ?", Date.now() - RETENTION_MS - 1, older.id);
    });
    await stub.ingest(sampleInput());
    expect(await counts()).toEqual({ counter: 2, actual: 2 });

    await stub.clearEvents();
    expect(await counts()).toEqual({ counter: 0, actual: 0 });
  });

  it("creates an index on received_at", async () => {
    const { stub } = await channelStub();
    const names = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
        .toArray()
        .map((r) => r.name),
    );
    expect(names).toContain("events_received_at");
  });

  it("destroys the channel", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    await stub.destroy();
    expect(await stub.exists()).toBe(false);
  });

  it("leaves no storage behind for an unknown id", async () => {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(newChannelId()));
    expect(await stub.exists()).toBe(false);
    expect(await stub.ingest(sampleInput())).toBe("not_found");
    expect(await stub.listEvents()).toEqual([]);
    expect(await stub.getEvent(1)).toBeNull();
    expect(await stub.replay(1)).toBe("not_found");
    await stub.clearEvents();
    for (const role of ["forwarder", "viewer"]) {
      const res = await stub.fetch(`https://do/ws?role=${role}`, { headers: { Upgrade: "websocket" } });
      expect(res.status).toBe(404);
    }
    expect(await tableNames(stub)).toEqual([]);
  });

  it("leaves no storage behind after destroy and can be initialised again", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    await stub.destroy();
    expect(await stub.exists()).toBe(false);
    expect(await tableNames(stub)).toEqual([]);
    await stub.init();
    expect(await stub.exists()).toBe(true);
    expect(await stub.ingest(sampleInput())).toBe("ok");
    expect(await stub.listEvents()).toHaveLength(1);
  });
});

describe("Registry", () => {
  it("adds, lists newest first and removes", async () => {
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("test-" + newChannelId()));
    const a = await reg.add("aaa", "first");
    const b = await reg.add("bbb", "second");
    expect(a).toMatchObject({ id: "aaa", label: "first" });
    expect((await reg.list()).map((c) => c.id)).toEqual([b.id, a.id]);
    expect(await reg.remove("aaa")).toBe(true);
    expect(await reg.list()).toHaveLength(1);
    expect(await reg.remove("nope")).toBe(false);
  });
});

describe("Channel sender", () => {
  it("returns a partly known sender with its unknown fields as null", async () => {
    const { stub } = await channelStub();
    const sender = { ip: "203.0.113.7", country: null, asn: null, organization: null };
    await stub.ingest(sampleInput({ sender }));
    const [ev] = await stub.listEvents();
    expect(ev.sender).toEqual(sender);
    expect((await stub.getEvent(ev.id))!.sender).toEqual(sender);
  });

  it("ingests from a Worker that does not send a sender yet", async () => {
    // During a deploy an older Worker can still call a newer Channel object.
    const { stub } = await channelStub();
    const { sender: _omitted, ...older } = sampleInput();
    expect(await stub.ingest(older as IngestInput)).toBe("ok");
    expect((await stub.listEvents())[0].sender).toBeNull();
  });
});

describe("Channel schema upgrade", () => {
  it("adds the sender columns to an old events table when the object starts", async () => {
    const name = newChannelId();
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(name));
    const now = Date.now();
    // The schema as it was before the sender columns, with one stored event.
    await runInDurableObject(stub, (_i, state) => {
      const { sql } = state.storage;
      sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
      sql.exec("INSERT INTO meta (key, value) VALUES ('created_at', ?), ('event_count', '1')", String(now));
      sql.exec(
        `CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, received_at INTEGER, method TEXT, path TEXT, query TEXT,
          headers TEXT, body BLOB, delivered INTEGER DEFAULT 0, requeued INTEGER DEFAULT 0
        )`,
      );
      sql.exec("CREATE INDEX events_received_at ON events (received_at)");
      sql.exec(
        "INSERT INTO events (received_at, method, path, query, headers, body) VALUES (?, 'POST', '/old', '', '{}', ?)",
        now,
        new Uint8Array([1]).buffer,
      );
    });
    // Restart in a separate call: aborting in the same call would drop the writes above.
    await expect(runInDurableObject(stub, (_i, state) => state.abort("restart with the old schema"))).rejects.toThrow();
    // A stub to an aborted object stays broken; a new one reaches the restarted object.
    const restarted = env.CHANNEL.get(env.CHANNEL.idFromName(name));
    const sender = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." };
    const [old] = await restarted.listEvents();
    expect(old.path).toBe("/old");
    expect(old.sender).toBeNull();
    expect(await restarted.ingest(sampleInput({ sender }))).toBe("ok");
    const [latest] = await restarted.listEvents();
    expect(latest.sender).toEqual(sender);
  });
});
