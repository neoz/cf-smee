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

export async function isAuthorized(
  req: Request,
  env: Env,
  opts: { allowQuery?: boolean } = {},
): Promise<boolean> {
  // Fail closed: a missing or weak secret must never authorize anything.
  if (typeof env.ADMIN_TOKEN !== "string" || env.ADMIN_TOKEN.length < MIN_TOKEN_LENGTH) {
    if (!warnedWeakSecret) {
      warnedWeakSecret = true;
      console.error(
        `ADMIN_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters; all authenticated requests are rejected`,
      );
    }
    return false;
  }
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
