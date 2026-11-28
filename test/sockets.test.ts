import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newChannelId } from "../src/ids";
import { BACKLOG_PAGE_BYTES, MAX_BODY_BYTES } from "../src/types";
import { bytes, channelStub, nextMessage, sampleInput } from "./helpers";

type Stub = Awaited<ReturnType<typeof channelStub>>["stub"];

async function open(stub: Stub, role: string): Promise<WebSocket> {
  const res = await stub.fetch(`https://do/ws?role=${role}`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
}

async function expectSilence(ws: WebSocket): Promise<void> {
  await expect(nextMessage(ws, 150)).rejects.toThrow(/timed out/);
}

// Collects every message up to and including the next backlog frame.
function untilBacklog(ws: WebSocket, timeoutMs = 5000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const got: any[] = [];
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error(`timed out waiting for backlog after ${got.length} messages`));
    }, timeoutMs);
    function onMessage(e: MessageEvent): void {
      const msg = JSON.parse(e.data as string);
      got.push(msg);
      if (msg.type !== "backlog") return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(got);
    }
    ws.addEventListener("message", onMessage);
  });
}

describe("Channel websocket upgrade", () => {
  it("returns 404 for an unknown channel", async () => {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(newChannelId()));
    const res = await stub.fetch("https://do/ws?role=viewer", { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(404);
  });

  it("returns 426 without an Upgrade header", async () => {
    const { stub } = await channelStub();
    const res = await stub.fetch("https://do/ws?role=viewer");
    expect(res.status).toBe(426);
  });

  it("returns 400 for an unknown role", async () => {
    const { stub } = await channelStub();
    const res = await stub.fetch("https://do/ws?role=admin", { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(400);
  });
});

describe("Channel forwarder socket", () => {
  it("replays undelivered events in id order on hello", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput({ body: bytes(1, 2, 3) }));
    await stub.ingest(sampleInput({ body: bytes(4, 5) }));
    const ws = await open(stub, "forwarder");
    ws.send(JSON.stringify({ type: "hello" }));
    const a: any = await nextMessage(ws);
    const b: any = await nextMessage(ws);
    expect(a).toMatchObject({ type: "event", replay: false, method: "POST", path: "/hook" });
    expect(b.type).toBe("event");
    expect(b.id).toBeGreaterThan(a.id);
    expect(a.body).toBe(btoa("\x01\x02\x03"));
    expect(b.body).toBe(btoa("\x04\x05"));
    expect(await nextMessage(ws)).toEqual({ type: "backlog", last: b.id, more: false });
  });

  it("pages a large backlog and continues after the given id", async () => {
    const { stub } = await channelStub();
    for (let i = 0; i < 9; i++) {
      expect(await stub.ingest(sampleInput({ body: new Uint8Array(MAX_BODY_BYTES).fill(i).buffer }))).toBe("ok");
    }
    const ids = (await stub.listEvents()).map((e) => e.id).reverse();
    const ws = await open(stub, "forwarder");

    const first = untilBacklog(ws);
    ws.send(JSON.stringify({ type: "hello" }));
    const page1 = await first;
    const events1 = page1.slice(0, -1);
    expect(events1.length).toBe(Math.ceil(BACKLOG_PAGE_BYTES / MAX_BODY_BYTES));
    expect(events1.map((m) => m.id)).toEqual(ids.slice(0, events1.length));
    expect(page1.at(-1)).toEqual({ type: "backlog", last: events1.at(-1).id, more: true });

    const second = untilBacklog(ws);
    ws.send(JSON.stringify({ type: "hello", after: page1.at(-1).last }));
    const page2 = await second;
    expect(page2.slice(0, -1).map((m) => m.id)).toEqual(ids.slice(events1.length));
    expect(page2.at(-1)).toEqual({ type: "backlog", last: ids[8], more: false });
  }, 30_000);

  it("answers hello with an empty backlog when nothing is pending", async () => {
    const { stub } = await channelStub();
    const ws = await open(stub, "forwarder");
    ws.send(JSON.stringify({ type: "hello", after: 42 }));
    expect(await nextMessage(ws)).toEqual({ type: "backlog", last: 42, more: false });
  });

  it("pushes live events, marks delivered on ack and stops resending", async () => {
    const { stub } = await channelStub();
    const ws = await open(stub, "forwarder");
    const pending = nextMessage(ws);
    await stub.ingest(sampleInput());
    const msg: any = await pending;
    expect(msg).toMatchObject({ type: "event", replay: false });
    expect((await stub.getEvent(msg.id))!.delivered).toBe(false);
    ws.send(JSON.stringify({ type: "ack", id: msg.id }));
    await expect.poll(async () => (await stub.getEvent(msg.id))!.delivered).toBe(true);
    ws.send(JSON.stringify({ type: "hello" }));
    expect(await nextMessage(ws)).toEqual({ type: "backlog", last: 0, more: false });
    await expectSilence(ws);
  });

  it("ignores non-JSON messages and answers ping with pong", async () => {
    const { stub } = await channelStub();
    const ws = await open(stub, "forwarder");
    ws.send("not json");
    ws.send("ping");
    expect(await nextMessage(ws)).toBe("pong");
  });
});

describe("Channel viewer socket", () => {
  it("receives notify on ingest and again after a forwarder ack", async () => {
    const { stub } = await channelStub();
    const viewer = await open(stub, "viewer");
    const forwarder = await open(stub, "forwarder");
    const fwd = nextMessage(forwarder);
    const first = nextMessage(viewer);
    await stub.ingest(sampleInput());
    const n1: any = await first;
    expect(n1.type).toBe("notify");
    expect(n1.event.delivered).toBe(false);
    const ev: any = await fwd;
    const second = nextMessage(viewer);
    forwarder.send(JSON.stringify({ type: "ack", id: ev.id }));
    const n2: any = await second;
    expect(n2).toMatchObject({ type: "notify", event: { id: ev.id, delivered: true } });
  });

  it("cannot mark events delivered by sending ack", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [{ id }] = await stub.listEvents();
    const viewer = await open(stub, "viewer");
    viewer.send(JSON.stringify({ type: "ack", id }));
    await expectSilence(viewer);
    expect((await stub.getEvent(id))!.delivered).toBe(false);
  });

  it("receives cleared on clearEvents and deleted plus close on destroy", async () => {
    const { stub } = await channelStub();
    const viewer = await open(stub, "viewer");
    const forwarder = await open(stub, "forwarder");
    const cleared = nextMessage(viewer);
    await stub.clearEvents();
    expect(await cleared).toEqual({ type: "cleared" });

    const closed = new Promise<void>((resolve) => viewer.addEventListener("close", () => resolve()));
    const fwdClosed = new Promise<void>((resolve) => forwarder.addEventListener("close", () => resolve()));
    const deleted = nextMessage(viewer);
    await stub.destroy();
    expect(await deleted).toEqual({ type: "deleted" });
    await closed;
    await fwdClosed;
  });
});

describe("Channel replay", () => {
  it("sends to a connected forwarder with replay true", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [{ id }] = await stub.listEvents();
    const ws = await open(stub, "forwarder");
    const pending = nextMessage(ws);
    expect(await stub.replay(id)).toBe("sent");
    expect(await pending).toMatchObject({ type: "event", id, replay: true });
  });

  it("queues when no forwarder is connected and clears delivered", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [{ id }] = await stub.listEvents();
    const ws = await open(stub, "forwarder");
    ws.send(JSON.stringify({ type: "ack", id }));
    await expect.poll(async () => (await stub.getEvent(id))!.delivered).toBe(true);
    ws.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(await stub.replay(id)).toBe("queued");
    expect((await stub.getEvent(id))!.delivered).toBe(false);
  });

  it("delivers a queued replay with replay true until it is acked", async () => {
    const { stub } = await channelStub();
    await stub.ingest(sampleInput());
    const [{ id }] = await stub.listEvents();
    const first = await open(stub, "forwarder");
    first.send(JSON.stringify({ type: "ack", id }));
    await expect.poll(async () => (await stub.getEvent(id))!.delivered).toBe(true);
    first.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(await stub.replay(id)).toBe("queued");

    const second = await open(stub, "forwarder");
    const page = untilBacklog(second);
    second.send(JSON.stringify({ type: "hello" }));
    const [event, backlog] = await page;
    expect(event).toMatchObject({ type: "event", id, replay: true });
    expect(backlog).toEqual({ type: "backlog", last: id, more: false });
    second.send(JSON.stringify({ type: "ack", id }));
    await expect.poll(async () => (await stub.getEvent(id))!.delivered).toBe(true);
    const requeued = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ requeued: number }>("SELECT requeued FROM events WHERE id = ?", id).one().requeued,
    );
    expect(requeued).toBe(0);

    const third = await open(stub, "forwarder");
    third.send(JSON.stringify({ type: "hello" }));
    expect(await nextMessage(third)).toEqual({ type: "backlog", last: 0, more: false });
  });

  it("returns not_found for an unknown id", async () => {
    const { stub } = await channelStub();
    expect(await stub.replay(9999)).toBe("not_found");
  });
});
