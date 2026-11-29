import type { Env } from "./types";

const MIN_TOKEN_LENGTH = 16;
let warnedWeakSecret = false;
const encoder = new TextEncoder();

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(s));
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

// Fail closed: a missing or weak secret must never authorize anything.
function hasStrongSecret(env: Env): boolean {
  if (typeof env.ADMIN_TOKEN === "string" && env.ADMIN_TOKEN.length >= MIN_TOKEN_LENGTH) return true;
  if (!warnedWeakSecret) {
    warnedWeakSecret = true;
    console.error(
      `ADMIN_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters; all authenticated requests are rejected`,
    );
  }
  return false;
}

export async function isAuthorized(
  req: Request,
  env: Env,
  opts: { allowQuery?: boolean } = {},
): Promise<boolean> {
  if (!hasStrongSecret(env)) return false;
  let token: string | null = null;
  const header = req.headers.get("authorization");
  if (header) {
    const match = /^Bearer (.+)$/.exec(header);
    if (match) token = match[1];
  } else if (opts.allowQuery) {
    token = new URL(req.url).searchParams.get("token");
  }
  if (!token) return false;
  return safeEqual(token, env.ADMIN_TOKEN);
}

const FORWARDER_TOKEN_PATTERN = /^(0|[1-9][0-9]{0,8})\.([A-Za-z0-9_-]{43})$/;

function base64url(bytes: ArrayBuffer): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacSha256(secret: string, message: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(message));
}

export async function forwarderToken(secret: string, channelId: string, gen: number): Promise<string> {
  return `${gen}.${base64url(await hmacSha256(secret, `forwarder:${channelId}:${gen}`))}`;
}

// The channel page is addressed by this id so its URL does not reveal the ingest URL.
export async function channelViewId(secret: string, channelId: string): Promise<string> {
  return base64url((await hmacSha256(secret, `view:${channelId}`)).slice(0, 16));
}

/** Returns the token's generation when its signature is valid for the channel, else null. */
export async function verifyForwarderToken(req: Request, env: Env, channelId: string): Promise<number | null> {
  if (!hasStrongSecret(env)) return null;
  const header = req.headers.get("authorization");
  const match = header ? /^Bearer (.+)$/.exec(header) : null;
  if (!match) return null;
  const parts = FORWARDER_TOKEN_PATTERN.exec(match[1]);
  if (!parts) return null;
  const gen = Number(parts[1]);
  return (await safeEqual(match[1], await forwarderToken(env.ADMIN_TOKEN, channelId, gen))) ? gen : null;
}
