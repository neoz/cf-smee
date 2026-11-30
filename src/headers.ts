import type { Sender } from "./types";

const DROPPED = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "expect",
  "x-real-ip",
  // Added by Cloudflare's "Add True-Client-IP header" transform; the sender IP is recorded, never forwarded.
  "true-client-ip",
  "cdn-loop",
]);

export const HINT_HEADERS = ["x-github-event", "x-gitlab-event", "stripe-signature", "user-agent"];
const HINT_MAX_LENGTH = 100;

export function filterHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((value, name) => {
    const key = name.toLowerCase();
    if (DROPPED.has(key) || key.startsWith("cf-") || key.startsWith("x-forwarded-")) return;
    out[key] = value;
  });
  return out;
}

// The sender as Cloudflare saw it: cf-connecting-ip is set by Cloudflare and overwrites any client value.
export function extractSender(req: Request): Sender {
  const cf = (req.cf ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    ip: req.headers.get("cf-connecting-ip")?.trim() || null,
    country: text(cf.country),
    asn: Number.isInteger(cf.asn) ? (cf.asn as number) : null,
    organization: text(cf.asOrganization),
  };
}

export function extractHints(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of HINT_HEADERS) {
    const value = headers[name];
    if (value !== undefined) out[name] = value.slice(0, HINT_MAX_LENGTH);
  }
  return out;
}
