import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { channelViewId, forwarderToken, isAuthorized, verifyForwarderToken } from "../src/auth";
import { extractHints, extractSender, filterHeaders } from "../src/headers";
import { isChannelId, newChannelId } from "../src/ids";

describe("channel ids", () => {
  it("generates 22 char base64url ids that are unique", () => {
    const id = newChannelId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const ids = new Set(Array.from({ length: 100 }, () => newChannelId()));
    expect(ids.size).toBe(100);
  });

  it("validates ids", () => {
    expect(isChannelId(newChannelId())).toBe(true);
    expect(isChannelId("../etc")).toBe(false);
    expect(isChannelId("")).toBe(false);
    expect(isChannelId("a".repeat(23))).toBe(false);
  });
});

describe("isAuthorized", () => {
  const req = (url: string, authorization?: string) =>
    new Request(url, authorization ? { headers: { authorization } } : {});

  it("accepts a correct bearer token", async () => {
    expect(await isAuthorized(req("https://x/", "Bearer test-token-0123456789"), env)).toBe(true);
  });

  it("rejects wrong, missing and non-bearer credentials", async () => {
    expect(await isAuthorized(req("https://x/", "Bearer wrong"), env)).toBe(false);
    expect(await isAuthorized(req("https://x/"), env)).toBe(false);
    expect(await isAuthorized(req("https://x/", "Basic test-token-0123456789"), env)).toBe(false);
  });

  it("fails closed when the secret is unset, empty or short", async () => {
    const r = req("https://x/", "Bearer test-token-0123456789");
    expect(await isAuthorized(r, { ...env, ADMIN_TOKEN: undefined as unknown as string })).toBe(false);
    expect(await isAuthorized(r, { ...env, ADMIN_TOKEN: "" })).toBe(false);
    const short = "short-secret";
    expect(await isAuthorized(req("https://x/", `Bearer ${short}`), { ...env, ADMIN_TOKEN: short })).toBe(false);
  });

  it("logs a weak or missing secret once per isolate and still rejects", async () => {
    vi.resetModules();
    const fresh = await import("../src/auth");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = req("https://x/", "Bearer short-secret");
      expect(await fresh.isAuthorized(r, { ...env, ADMIN_TOKEN: "short-secret" })).toBe(false);
      expect(await fresh.isAuthorized(r, { ...env, ADMIN_TOKEN: "short-secret" })).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain("ADMIN_TOKEN");
      spy.mockClear();
      expect(await fresh.isAuthorized(req("https://x/", "Bearer test-token-0123456789"), env)).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects an empty query token even with an empty secret", async () => {
    const r = req("https://x/?token=");
    expect(await isAuthorized(r, env, { allowQuery: true })).toBe(false);
    expect(await isAuthorized(r, { ...env, ADMIN_TOKEN: "" }, { allowQuery: true })).toBe(false);
  });

  it("accepts the query token only when allowed", async () => {
    const r = req("https://x/?token=test-token-0123456789");
    expect(await isAuthorized(r, env)).toBe(false);
    expect(await isAuthorized(r, env, { allowQuery: true })).toBe(true);
  });
});

describe("headers", () => {
  it("filters infrastructure headers", () => {
    const h = new Headers({
      Host: "example.com",
      "Content-Length": "5",
      "CF-Ray": "abc",
      "CF-Connecting-IP": "1.2.3.4",
      "X-Forwarded-For": "1.2.3.4",
      "X-Real-IP": "1.2.3.4",
      "True-Client-IP": "1.2.3.4",
      "CDN-Loop": "cloudflare",
      Connection: "keep-alive",
      "X-GitHub-Event": "push",
      "X-Hub-Signature-256": "sha256=abc",
    });
    expect(filterHeaders(h)).toEqual({
      "x-github-event": "push",
      "x-hub-signature-256": "sha256=abc",
    });
  });

  it("extracts truncated hints for known headers only", () => {
    expect(
      extractHints({ "x-github-event": "push", "user-agent": "u".repeat(150), "x-other": "1" }),
    ).toEqual({ "x-github-event": "push", "user-agent": "u".repeat(100) });
  });
});

describe("channel view ids", () => {
  it("derives a view id that hides the channel id", async () => {
    const A = "AAAAAAAAAAAAAAAAAAAAAA";
    const B = "BBBBBBBBBBBBBBBBBBBBBB";
    expect(await channelViewId(env.ADMIN_TOKEN, A)).toBe("7BSWQjXJF2_gZCQ74PzQbw");
    expect(await channelViewId(env.ADMIN_TOKEN, B)).toBe("xRQ9kP82Q6aCrrsiy1UG7Q");
    expect(await channelViewId(env.ADMIN_TOKEN, A)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await channelViewId(env.ADMIN_TOKEN, A)).not.toBe(A);
  });
});

describe("forwarder tokens", () => {
  const A = "AAAAAAAAAAAAAAAAAAAAAA";
  const B = "BBBBBBBBBBBBBBBBBBBBBB";
  const bearer = (t: string) => new Request("https://x/", { headers: { authorization: `Bearer ${t}` } });

  it("derives the pinned token format", async () => {
    expect(await forwarderToken(env.ADMIN_TOKEN, A, 0)).toBe("0.t8MxOtPBHKEMkv_zIaEbmYIj9_729f7zvpupJ-Ulb8I");
    expect(await forwarderToken(env.ADMIN_TOKEN, A, 1)).toBe("1.O8gYNgM-fk9MOdm_Ti-J9zz2wqWLhOeAytR38gTLI8Y");
    expect(await forwarderToken(env.ADMIN_TOKEN, B, 0)).toBe("0.z1yYO5bIl2qEpFp4sscjp_VCnJuiXldtX4-RywjIAjc");
  });

  it("verifies a token only for its own channel", async () => {
    const t1 = await forwarderToken(env.ADMIN_TOKEN, A, 1);
    expect(await verifyForwarderToken(bearer(t1), env, A)).toBe(1);
    expect(await verifyForwarderToken(bearer(t1), env, B)).toBeNull();
  });

  it("rejects tampered, malformed, admin and query tokens", async () => {
    const t0 = await forwarderToken(env.ADMIN_TOKEN, A, 0);
    for (const bad of [t0.slice(0, -1) + (t0.endsWith("A") ? "B" : "A"), "1" + t0.slice(1), "00." + t0.slice(2), t0 + "=", "x", env.ADMIN_TOKEN]) {
      expect(await verifyForwarderToken(bearer(bad), env, A), bad).toBeNull();
    }
    expect(await verifyForwarderToken(new Request(`https://x/?token=${t0}`), env, A)).toBeNull();
  });

  it("fails closed with a weak or missing secret", async () => {
    const weak = "short-secret";
    const t = await forwarderToken(weak, A, 0);
    expect(await verifyForwarderToken(bearer(t), { ...env, ADMIN_TOKEN: weak }, A)).toBeNull();
    expect(await verifyForwarderToken(bearer(t), { ...env, ADMIN_TOKEN: undefined as unknown as string }, A)).toBeNull();
  });
});

describe("extractSender", () => {
  it("extractSender reads the IP header and the cf properties", () => {
    const req = new Request("https://x/", {
      headers: { "cf-connecting-ip": "140.82.115.4" },
      cf: { country: "US", asn: 36459, asOrganization: "GitHub, Inc." },
    } as RequestInit);
    expect(extractSender(req)).toEqual({ ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." });
  });

  it("extractSender keeps only values of the expected type", () => {
    const req = new Request("https://x/", { cf: { country: 7, asn: "36459", asOrganization: null } } as unknown as RequestInit);
    expect(extractSender(req)).toEqual({ ip: null, country: null, asn: null, organization: null });
  });

  it("extractSender treats an empty IP header as unknown", () => {
    const req = new Request("https://x/", { headers: { "cf-connecting-ip": " " } });
    expect(extractSender(req).ip).toBeNull();
  });
});
