import { env, runInDurableObject } from "cloudflare:test";
import { newChannelId } from "../src/ids";
import type { Channel } from "../src/channel";
import type { IngestInput } from "../src/types";

export async function channelStub(): Promise<{ id: string; stub: DurableObjectStub<Channel> }> {
  const id = newChannelId();
  const stub = env.CHANNEL.get(env.CHANNEL.idFromName(id));
  await stub.init();
  return { id, stub };
}

// Every table in the Durable Object's SQLite database, internal ones included.
export function tableNames(stub: DurableObjectStub<Channel>): Promise<string[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master ORDER BY name")
      .toArray()
      .map((r) => r.name),
  );
}

export function bytes(...n: number[]): ArrayBuffer {
  return new Uint8Array(n).buffer;
}

export function sampleInput(overrides: Partial<IngestInput> = {}): IngestInput {
  return {
    method: "POST",
    path: "/hook",
    query: "",
    headers: { "content-type": "application/json", "x-github-event": "push" },
    body: new TextEncoder().encode('{"a":1}').buffer as ArrayBuffer,
    receivedAt: Date.now(),
    sender: { ip: null, country: null, asn: null, organization: null },
    ...overrides,
  };
}

export function nextMessage(ws: WebSocket, timeoutMs = 1000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("timed out waiting for websocket message"));
    }, timeoutMs);
    function onMessage(e: MessageEvent): void {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(typeof e.data === "string" && e.data.startsWith("{") ? JSON.parse(e.data) : e.data);
    }
    ws.addEventListener("message", onMessage);
  });
}
