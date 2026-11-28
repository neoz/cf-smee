const DROPPED = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "expect",
  "x-real-ip",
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

export function extractHints(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of HINT_HEADERS) {
    const value = headers[name];
    if (value !== undefined) out[name] = value.slice(0, HINT_MAX_LENGTH);
  }
  return out;
}
