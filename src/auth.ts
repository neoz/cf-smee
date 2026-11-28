import type { Env } from "./types";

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
  let token: string | null = null;
  const header = req.headers.get("authorization");
  if (header) {
    const match = /^Bearer (.+)$/.exec(header);
    if (match) token = match[1];
  } else if (opts.allowQuery) {
    token = new URL(req.url).searchParams.get("token");
  }
  if (token === null) return false;
  return safeEqual(token, env.ADMIN_TOKEN);
}
