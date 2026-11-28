export const RETENTION_MS = 86_400_000;
export const MAX_BODY_BYTES = 1_048_576;
export const MAX_EVENTS = 500;

export interface Env {
  ADMIN_TOKEN: string;
  ASSETS: Fetcher;
  CHANNEL: DurableObjectNamespace<import("./channel").Channel>;
  REGISTRY: DurableObjectNamespace<import("./registry").Registry>;
}

export interface IngestInput {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: ArrayBuffer;
  receivedAt: number;
}

export type IngestResult = "ok" | "not_found" | "full";

export interface EventSummary {
  id: number;
  receivedAt: number;
  method: string;
  path: string;
  size: number;
  delivered: boolean;
  hints: Record<string, string>;
}

export interface StoredEvent extends EventSummary {
  query: string;
  headers: Record<string, string>;
  bodyText: string | null;
  bodyBase64: string | null;
}

export type ReplayResult = "sent" | "queued" | "not_found";

export interface ChannelInfo {
  id: string;
  label: string;
  createdAt: number;
}

export type ServerMessage =
  | {
      type: "event";
      id: number;
      receivedAt: number;
      method: string;
      path: string;
      query: string;
      headers: Record<string, string>;
      body: string;
      replay: boolean;
    }
  | { type: "notify"; event: EventSummary }
  | { type: "cleared" }
  | { type: "deleted" };

export type ClientMessage = { type: "hello" } | { type: "ack"; id: number };
