export function buildTargetUrl(target, path, query) {
  let url = target.replace(/\/+$/, "") + path;
  if (query) url += (url.includes("?") ? "&" : "?") + query;
  return url;
}

const DROPPED_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "keep-alive", "upgrade", "expect"]);

// Build a Headers object, dropping any header that fetch refuses to accept.
function safeHeaders(raw) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw ?? {})) {
    if (DROPPED_HEADERS.has(name.toLowerCase())) continue;
    try {
      headers.set(name, value);
    } catch {
      // invalid name or value: skip this header
    }
  }
  return headers;
}

export async function forwardEvent(event, target, fetchImpl = fetch) {
  const bytes = Buffer.from(event.body ?? "", "base64");
  const hasBody = bytes.length > 0 && event.method !== "GET" && event.method !== "HEAD";
  try {
    const res = await fetchImpl(buildTargetUrl(target, event.path, event.query), {
      method: event.method,
      headers: safeHeaders(event.headers),
      body: hasBody ? bytes : undefined,
      redirect: "manual",
    });
    await res.arrayBuffer().catch(() => {});
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.cause?.code ?? err?.message ?? String(err) };
  }
}

export function classify(state, event) {
  if (event.replay === true) return "forward";
  if (state.done.has(event.id)) return "ack";
  if (state.pending.has(event.id)) return "skip";
  return "forward";
}

// The hello that requests the next backlog page, or null when none is pending.
// A reply that does not move past the current cursor is refused so a faulty
// server cannot make the client loop on the same page.
export function nextHello(msg, cursor) {
  if (msg.type !== "backlog" || msg.more !== true || !Number.isSafeInteger(msg.last)) return null;
  if (msg.last <= cursor) return null;
  return { type: "hello", after: msg.last };
}

export function backoffMs(attempt) {
  return Math.min(1000 * 2 ** attempt, 30000);
}

// A half-open socket never errors or closes; silence past the timeout is the only signal.
export function isStale(lastMessageAt, now, timeoutMs = 70_000) {
  return now - lastMessageAt > timeoutMs;
}

export const TOKEN_REJECTED_MESSAGE = "token rejected (401): copy this channel's token from the web UI into CF_SMEE_TOKEN";

// Only a 401 on the upgrade means the token is wrong; retrying cannot fix it.
export function isFatalUpgradeStatus(status) {
  return status === 401;
}
