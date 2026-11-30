export const RETENTION_MS = 86_400_000;
export const MAX_BODY_BYTES = 1_048_576;
export const MAX_EVENTS = 500;
// Bodies sent per hello before the server asks the client to request the next page.
export const BACKLOG_PAGE_BYTES = 8 * 1024 * 1024;

export interface Env {
  ADMIN_TOKEN: string;
  ASSETS: Fetcher;
  CHANNEL: DurableObjectNamespace<import("./channel").Channel>;
  REGISTRY: DurableObjectNamespace<import("./registry").Registry>;
}

// Where a request came from, as Cloudflare saw it. Shown to the owner, never forwarded.
export interface Sender {
  ip: string | null;
  country: string | null;
  asn: number | null;
  organization: string | null;
}

export interface IngestInput {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: ArrayBuffer;
  receivedAt: number;
  sender: Sender;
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
  sender: Sender | null;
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
  | { type: "backlog"; last: number; more: boolean }
  | { type: "notify"; event: EventSummary }
  | { type: "cleared" }
  | { type: "deleted" };

export type ClientMessage = { type: "hello"; after?: number } | { type: "ack"; id: number };
