import { env } from "cloudflare:test";
import { newChannelId } from "../src/ids";
import type { Channel } from "../src/channel";
import type { IngestInput } from "../src/types";

export async function channelStub(): Promise<{ id: string; stub: DurableObjectStub<Channel> }> {
  const id = newChannelId();
  const stub = env.CHANNEL.get(env.CHANNEL.idFromName(id));
  await stub.init();
  return { id, stub };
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
    ...overrides,
  };
}
