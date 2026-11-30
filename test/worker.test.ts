import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { channelViewId } from "../src/auth";
import { newChannelId } from "../src/ids";
import { tableNames } from "./helpers";

const TOKEN = "test-token-0123456789";
const auth = { authorization: `Bearer ${TOKEN}` };

async function createChannel(label?: string): Promise<any> {
  const res = await SELF.fetch("https://example.com/api/channels", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(label === undefined ? {} : { label }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

function api(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    ...init,
    headers: { ...auth, ...(init.headers as Record<string, string>) },
  });
}

async function tokenFor(id: string): Promise<string> {
  const res = await api(`/api/channels/${id}/forwarder-token`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

const up = { Upgrade: "websocket" };
const wsGet = (path: string, headers: Record<string, string> = {}) =>
  SELF.fetch(`https://example.com${path}`, { headers: { ...up, ...headers } });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function closeSocket(res: Response): Promise<void> {
  res.webSocket!.accept();
  res.webSocket!.close();
}

describe("channel API", () => {
  it("creates and lists channels with urls and command", async () => {
    const ch = await createChannel("demo");
    expect(ch.label).toBe("demo");
    expect(ch.ingestUrl).toBe(`https://example.com/c/${ch.id}`);
    expect(ch.wsUrl).toBe(`wss://example.com/ws/${ch.id}`);
    expect(ch.command).toBe(`node client/cf-smee.mjs --url ${ch.wsUrl} --target http://localhost:3000`);
    expect(ch.viewId).toBe(await channelViewId(TOKEN, ch.id));
    const list: any[] = await (await api("/api/channels")).json();
    expect(list.some((c) => c.id === ch.id && c.label === "demo" && c.viewId === ch.viewId)).toBe(true);
  });

  it("deletes a channel and then rejects ingest", async () => {
    const ch = await createChannel();
    expect((await api(`/api/channels/${ch.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await SELF.fetch(`https://example.com/c/${ch.id}`, { method: "POST", body: "x" })).status).toBe(404);
    const list: any[] = await (await api("/api/channels")).json();
    expect(list.some((c) => c.id === ch.id)).toBe(false);
    expect((await api(`/api/channels/${ch.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(`/api/channels/${ch.id}/events`)).status).toBe(404);
  });

  it("deletes a registry row whose channel storage is already gone", async () => {
    const id = newChannelId();
    await env.REGISTRY.get(env.REGISTRY.idFromName("registry")).add(id, "orphan");
    expect((await api(`/api/channels/${id}`, { method: "DELETE" })).status).toBe(204);
    const list: any[] = await (await api("/api/channels")).json();
    expect(list.some((c) => c.id === id)).toBe(false);
    expect((await api(`/api/channels/${id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("deletes channel storage that has no registry row", async () => {
    const id = newChannelId();
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(id));
    await stub.init();
    expect((await api(`/api/channels/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(await stub.exists()).toBe(false);
  });

  it("returns 404 when deleting an unknown channel without creating storage", async () => {
    const id = newChannelId();
    expect((await api(`/api/channels/${id}`, { method: "DELETE" })).status).toBe(404);
    expect(await tableNames(env.CHANNEL.get(env.CHANNEL.idFromName(id)))).toEqual([]);
  });

  it("replays with no forwarder as queued, clears events", async () => {
    const ch = await createChannel();
    await SELF.fetch(`https://example.com/c/${ch.id}`, { method: "POST", body: "x" });
    const events: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
    const eid = events[0].id;
    const replay = await api(`/api/channels/${ch.id}/events/${eid}/replay`, { method: "POST" });
    expect(await replay.json()).toEqual({ result: "queued" });
    expect((await api(`/api/channels/${ch.id}/events/9999/replay`, { method: "POST" })).status).toBe(404);
    expect((await api(`/api/channels/${ch.id}/events/9999`)).status).toBe(404);
    expect((await api(`/api/channels/${ch.id}/events`, { method: "DELETE" })).status).toBe(204);
    expect(await (await api(`/api/channels/${ch.id}/events`)).json()).toEqual([]);
  });
});

describe("ingest", () => {
  it("stores path, query and filtered headers", async () => {
    const ch = await createChannel();
    const res = await SELF.fetch(`https://example.com/c/${ch.id}/github?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push" },
      body: '{"a":1}',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    const events: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
    expect(events[0].path).toBe("/github");
    const detail: any = await (await api(`/api/channels/${ch.id}/events/${events[0].id}`)).json();
    expect(detail.query).toBe("x=1");
    expect(detail.headers["x-github-event"]).toBe("push");
    expect(Object.keys(detail.headers).some((h) => h.startsWith("cf-"))).toBe(false);
  });

  it("returns 404 for unknown or malformed channel ids", async () => {
    const post = (id: string) => SELF.fetch(`https://example.com/c/${id}`, { method: "POST", body: "x" });
    expect((await post(newChannelId())).status).toBe(404);
    expect((await post("bad!id")).status).toBe(404);
  });

  it("creates no storage for an unknown channel id", async () => {
    const id = newChannelId();
    expect((await SELF.fetch(`https://example.com/c/${id}/x`, { method: "POST", body: "x" })).status).toBe(404);
    expect(await tableNames(env.CHANNEL.get(env.CHANNEL.idFromName(id)))).toEqual([]);
  });

  it("enforces the body size limit", async () => {
    const ch = await createChannel();
    const url = `https://example.com/c/${ch.id}`;
    const MAX = 1_048_576;
    expect((await SELF.fetch(url, { method: "POST", body: new Uint8Array(MAX) })).status).toBe(200);
    expect((await SELF.fetch(url, { method: "POST", body: new Uint8Array(MAX + 1) })).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(MAX + 1));
        c.close();
      },
    });
    const res = await SELF.fetch(url, {
      method: "POST",
      body: stream,
      // @ts-expect-error duplex is required for streaming bodies
      duplex: "half",
    });
    expect(res.status).toBe(413);
  });
});

describe("auth", () => {
  it("rejects every api route without a token", async () => {
    const id = newChannelId();
    const routes: [string, string][] = [
      ["GET", "/api/channels"],
      ["POST", "/api/channels"],
      ["DELETE", `/api/channels/${id}`],
      ["GET", `/api/channels/${id}/events`],
      ["GET", `/api/channels/${id}/events/1`],
      ["POST", `/api/channels/${id}/events/1/replay`],
      ["DELETE", `/api/channels/${id}/events`],
      ["GET", `/api/channels/${id}/forwarder-token`],
      ["POST", `/api/channels/${id}/forwarder-token/rotate`],
    ];
    for (const [method, path] of routes) {
      const res = await SELF.fetch(`https://example.com${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("does not accept the query token on api routes", async () => {
    const res = await SELF.fetch(`https://example.com/api/channels?token=${TOKEN}`);
    expect(res.status).toBe(401);
  });

  it("rejects the viewer socket without a token or with a wrong one", async () => {
    const ch = await createChannel();
    const up = { Upgrade: "websocket" };
    expect((await SELF.fetch(`https://example.com/ws/${ch.id}/view`, { headers: up })).status).toBe(401);
    const wrong = await SELF.fetch(`https://example.com/ws/${ch.id}/view?token=wrong-token-0123456789`, { headers: up });
    expect(wrong.status).toBe(401);
  });

  it("accepts the query token only on the viewer socket", async () => {
    const ch = await createChannel();
    expect((await SELF.fetch(`https://example.com/ws/${ch.id}?token=${TOKEN}`, { headers: up })).status).toBe(401);
    const view = await SELF.fetch(`https://example.com/ws/${ch.id}/view?token=${TOKEN}`, { headers: up });
    expect(view.status).toBe(101);
    view.webSocket!.accept();
    view.webSocket!.close();
    const fwd = await SELF.fetch(`https://example.com/ws/${ch.id}`, { headers: { ...up, ...auth } });
    expect(fwd.status).toBe(401);
  });
});

describe("forwarder token", () => {
  it("opens the forwarder socket with the channel token", async () => {
    const ch = await createChannel();
    const res = await wsGet(`/ws/${ch.id}`, bearer(await tokenFor(ch.id)));
    expect(res.status).toBe(101);
    await closeSocket(res);
  });

  it("rejects a forwarder token outside its own socket", async () => {
    const a = await createChannel();
    const b = await createChannel();
    const token = await tokenFor(a.id);
    expect((await wsGet(`/ws/${b.id}`, bearer(token))).status).toBe(401);
    expect((await wsGet(`/ws/${a.id}/view`, bearer(token))).status).toBe(401);
    expect((await wsGet(`/ws/${a.id}/view?token=${token}`)).status).toBe(401);
    expect((await wsGet(`/ws/${a.id}?token=${token}`)).status).toBe(401);
    expect((await SELF.fetch("https://example.com/api/channels", { headers: bearer(token) })).status).toBe(401);
    expect((await SELF.fetch(`https://example.com/api/channels/${a.id}/events`, { headers: bearer(token) })).status).toBe(401);
  });

  it("rejects tampered and malformed forwarder tokens", async () => {
    const ch = await createChannel();
    const token = await tokenFor(ch.id);
    const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    for (const bad of [tampered, "x", "5." + "A".repeat(43)]) {
      expect((await wsGet(`/ws/${ch.id}`, bearer(bad))).status, bad).toBe(401);
    }
    // A forged token is rejected in the Worker, before any Durable Object request.
    expect((await wsGet(`/ws/${newChannelId()}`, bearer("0." + "A".repeat(43)))).status).toBe(401);
  });

  it("serves and rotates the forwarder token", async () => {
    const ch = await createChannel();
    const old = await tokenFor(ch.id);
    expect(old.startsWith("0.")).toBe(true);
    const res = await api(`/api/channels/${ch.id}/forwarder-token/rotate`, { method: "POST" });
    expect(res.status).toBe(200);
    const fresh = ((await res.json()) as { token: string }).token;
    expect(fresh.startsWith("1.")).toBe(true);
    expect((await wsGet(`/ws/${ch.id}`, bearer(old))).status).toBe(401);
    const ok = await wsGet(`/ws/${ch.id}`, bearer(fresh));
    expect(ok.status).toBe(101);
    await closeSocket(ok);
  });

  it("protects the forwarder token routes", async () => {
    const ch = await createChannel();
    const missing = newChannelId();
    expect((await api(`/api/channels/${missing}/forwarder-token`)).status).toBe(404);
    expect((await api(`/api/channels/${missing}/forwarder-token/rotate`, { method: "POST" })).status).toBe(404);
    expect((await api(`/api/channels/${ch.id}/forwarder-token`, { method: "PUT" })).status).toBe(405);
    expect((await api(`/api/channels/${ch.id}/forwarder-token/rotate`)).status).toBe(405);
  });
});

describe("channel page", () => {
  it("serves the channel html without auth", async () => {
    const ch = await createChannel();
    const res = await SELF.fetch(`https://example.com/ui/${ch.viewId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("serves the page for any well-formed viewId", async () => {
    const res = await SELF.fetch(`https://example.com/ui/${newChannelId()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("rejects malformed page paths", async () => {
    const ch = await createChannel();
    for (const path of ["/ui/bad!id", "/ui/", `/ui/${ch.viewId}/`, `/ui/${ch.viewId}/x`, "/ui"]) {
      expect((await SELF.fetch(`https://example.com${path}`)).status, path).toBe(404);
    }
  });

  it("answers GET on ingest paths with 405", async () => {
    const ch = await createChannel();
    const get = await SELF.fetch(`https://example.com/c/${ch.id}`);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
    expect((await SELF.fetch(`https://example.com/c/${ch.id}/github`)).status).toBe(405);
    const post = await SELF.fetch(`https://example.com/c/${ch.id}`, { method: "POST", body: "x" });
    expect(post.status).toBe(200);
    expect(await post.text()).toBe("ok");
    const events: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
    expect(events).toHaveLength(1);
  });

  it("puts a Forget token button in the header of both pages", async () => {
    const ch = await createChannel();
    const pages = {
      home: await env.ASSETS.fetch("https://example.com/"),
      channel: await SELF.fetch(`https://example.com/ui/${ch.viewId}`),
    };
    for (const [name, res] of Object.entries(pages)) {
      expect(await res.text(), name).toContain(
        '<button id="forget-token" type="button" class="btn topbar-forget">Forget token</button>',
      );
    }
  });

  it("serves the channel html with a strict content security policy", async () => {
    const ch = await createChannel();
    const res = await SELF.fetch(`https://example.com/ui/${ch.viewId}`);
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

describe("event sender", () => {
  it("stores the sender and returns it with the event, not in its headers", async () => {
    const ch = await createChannel();
    await SELF.fetch(`https://example.com/c/${ch.id}`, {
      method: "POST",
      body: "{}",
      headers: { "cf-connecting-ip": "140.82.115.4" },
      cf: { country: "US", asn: 36459, asOrganization: "GitHub, Inc." },
    } as RequestInit);
    const sender = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." };
    const [summary]: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
    expect(summary.sender).toEqual(sender);
    const detail: any = await (await api(`/api/channels/${ch.id}/events/${summary.id}`)).json();
    expect(detail.sender).toEqual(sender);
    expect(detail.headers).not.toHaveProperty("cf-connecting-ip");
  });

  it("stores no sender when the request has no Cloudflare data", async () => {
    const ch = await createChannel();
    await SELF.fetch(`https://example.com/c/${ch.id}`, { method: "POST", body: "{}" });
    const [summary]: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
    expect(summary.sender).toBeNull();
  });
});
