import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newChannelId } from "../src/ids";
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

  it("returns not_found for an unknown id", async () => {
    const { stub } = await channelStub();
    expect(await stub.replay(9999)).toBe("not_found");
  });
});
