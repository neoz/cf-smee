export function buildTargetUrl(target, path, query) {
  let url = target.replace(/\/+$/, "") + path;
  if (query) url += (url.includes("?") ? "&" : "?") + query;
  return url;
}

// Build a Headers object, dropping any header that fetch refuses to accept.
function safeHeaders(raw) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw ?? {})) {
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

export function shouldHandle(seen, event) {
  if (seen.has(event.id) && event.replay !== true) return false;
  seen.add(event.id);
  return true;
}

export function backoffMs(attempt) {
  return Math.min(1000 * 2 ** attempt, 30000);
}
