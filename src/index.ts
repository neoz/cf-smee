import { channelViewId, forwarderToken, isAuthorized, verifyForwarderToken } from "./auth";
import { extractSender, filterHeaders } from "./headers";
import { isChannelId, newChannelId } from "./ids";
import { MAX_BODY_BYTES } from "./types";
import type { ChannelInfo, Env } from "./types";

export { Channel } from "./channel";
export { Registry } from "./registry";

export type ChannelView = ChannelInfo & { viewId: string; ingestUrl: string; wsUrl: string; command: string };

export async function channelView(origin: string, info: ChannelInfo, secret: string): Promise<ChannelView> {
  const wsOrigin = origin.replace(/^http/, "ws");
  const wsUrl = `${wsOrigin}/ws/${info.id}`;
  return {
    ...info,
    viewId: await channelViewId(secret, info.id),
    ingestUrl: `${origin}/c/${info.id}`,
    wsUrl,
    command: `node client/cf-smee.mjs --url ${wsUrl} --target http://localhost:3000`,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const error = (message: string, status: number): Response => json({ error: message }, status);
const noContent = (): Response => new Response(null, { status: 204 });

// Reads the request body, returning null as soon as it exceeds MAX_BODY_BYTES.
async function readLimitedBody(req: Request): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

function channelStub(env: Env, id: string): DurableObjectStub<import("./channel").Channel> {
  return env.CHANNEL.get(env.CHANNEL.idFromName(id));
}

async function handleIngest(req: Request, env: Env, url: URL, parts: string[]): Promise<Response> {
  const id = parts[1];
  if (!isChannelId(id)) return error("not found", 404);
  if (req.method === "GET") {
    const res = error("method not allowed", 405);
    res.headers.set("allow", "POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
    return res;
  }
  const declared = Number(req.headers.get("content-length"));
  if (declared > MAX_BODY_BYTES) return error("payload too large", 413);
  const body = await readLimitedBody(req);
  if (body === null) return error("payload too large", 413);
  const result = await channelStub(env, id).ingest({
    method: req.method,
    path: url.pathname.slice(`/c/${id}`.length),
    query: url.search.replace(/^\?/, ""),
    headers: filterHeaders(req.headers),
    body,
    receivedAt: Date.now(),
    sender: extractSender(req),
  });
  if (result === "not_found") return error("not found", 404);
  if (result === "full") return error("channel is full", 429);
  return new Response("ok");
}

async function handleSocket(req: Request, env: Env, parts: string[]): Promise<Response> {
  const id = parts[1];
  const viewer = parts.length === 3 && parts[2] === "view";
  if (req.method !== "GET" || !isChannelId(id) || (parts.length !== 2 && !viewer)) {
    return error("not found", 404);
  }
  const upgrade = { headers: { Upgrade: "websocket" } };
  if (viewer) {
    if (!(await isAuthorized(req, env, { allowQuery: true }))) return error("unauthorized", 401);
    return channelStub(env, id).fetch("https://do/ws?role=viewer", upgrade);
  }
  const gen = await verifyForwarderToken(req, env, id);
  if (gen === null) return error("unauthorized", 401);
  return channelStub(env, id).fetch(`https://do/ws?role=forwarder&gen=${gen}`, upgrade);
}

async function handleApi(req: Request, env: Env, url: URL, parts: string[]): Promise<Response> {
  if (!(await isAuthorized(req, env))) return error("unauthorized", 401);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
  const { method } = req;

  if (parts[1] !== "channels") return error("not found", 404);

  if (parts.length === 2) {
    if (method === "GET") {
      const list = await registry.list();
      return json(await Promise.all(list.map((c) => channelView(url.origin, c, env.ADMIN_TOKEN))));
    }
    if (method === "POST") {
      let label = "";
      const text = await req.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { label?: unknown };
          if (typeof parsed.label === "string") label = parsed.label;
        } catch {
          return error("invalid json", 400);
        }
      }
      const id = newChannelId();
      await channelStub(env, id).init();
      return json(await channelView(url.origin, await registry.add(id, label), env.ADMIN_TOKEN), 201);
    }
    return error("method not allowed", 405);
  }

  const id = parts[2];
  if (!isChannelId(id)) return error("not found", 404);
  const stub = channelStub(env, id);

  if (parts.length === 3 && method === "DELETE") {
    // Destroy first: if it fails, the registry row stays and the delete can be retried.
    const destroyed = await stub.destroy();
    const removed = await registry.remove(id);
    return destroyed || removed ? noContent() : error("not found", 404);
  }
  if (!(await stub.exists())) return error("not found", 404);
  if (parts[3] === "forwarder-token") {
    const rotate = parts.length === 5 && parts[4] === "rotate";
    if (parts.length !== 4 && !rotate) return error("not found", 404);
    if (method !== (rotate ? "POST" : "GET")) return error("method not allowed", 405);
    const gen = rotate ? await stub.rotateForwarder() : await stub.forwarderGen();
    if (gen === null) return error("not found", 404);
    return json({ token: await forwarderToken(env.ADMIN_TOKEN, id, gen) });
  }
  if (parts[3] !== "events") return error("not found", 404);

  if (parts.length === 4) {
    if (method === "GET") return json(await stub.listEvents());
    if (method === "DELETE") {
      await stub.clearEvents();
      return noContent();
    }
    return error("method not allowed", 405);
  }

  if (!/^\d+$/.test(parts[4])) return error("not found", 404);
  const eventId = Number(parts[4]);
  if (parts.length === 5 && method === "GET") {
    const event = await stub.getEvent(eventId);
    return event ? json(event) : error("not found", 404);
  }
  if (parts.length === 6 && parts[5] === "replay" && method === "POST") {
    const result = await stub.replay(eventId);
    return result === "not_found" ? error("not found", 404) : json({ result });
  }
  return error("not found", 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter((_, i) => i > 0);
    switch (parts[0]) {
      case "c":
        return handleIngest(req, env, url, parts);
      case "ws":
        return handleSocket(req, env, parts);
      case "api":
        return handleApi(req, env, url, parts);
      case "ui":
        // A view id has the same shape as a channel id; the page resolves it after sign-in.
        if (req.method === "GET" && parts.length === 2 && isChannelId(parts[1])) {
          return env.ASSETS.fetch(new Request(new URL("/channel.html", req.url)));
        }
        return error("not found", 404);
      default:
        return error("not found", 404);
    }
  },
} satisfies ExportedHandler<Env>;
