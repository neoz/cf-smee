# Per-channel Forwarder Tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The CLI connects with a token scoped to one channel's forwarder socket, which the owner can regenerate per channel, and `/ws/:id` stops accepting `ADMIN_TOKEN`.

**Architecture:** The token is `<gen>.<base64url(HMAC-SHA-256(ADMIN_TOKEN, "forwarder:<channelId>:<gen>"))>`. The Worker verifies the signature without any Durable Object call and passes `gen` to the Channel DO, which compares it with `forwarder_gen` in its `meta` table. Rotation increments that value and closes forwarder sockets with code `4001`.

**Tech Stack:** TypeScript on Cloudflare Workers and Durable Objects (WebCrypto, SQLite), Vitest with `@cloudflare/vitest-plugin`; client: Node 20+, `ws`, `node:test`; static UI in `public/`.

**Spec:** `docs/superpowers/specs/2026-11-29-per-channel-forwarder-token-design.md`

## Global Constraints

- Token format `<gen>.<mac>`: `gen` is `0` or a decimal integer without leading zeros; `mac` is base64url without padding (43 characters) of HMAC-SHA-256 keyed with `ADMIN_TOKEN` over `forwarder:<channelId>:<gen>`.
- Accepted token pattern: `^(0|[1-9][0-9]{0,8})\.([A-Za-z0-9_-]{43})$`.
- The forwarder token is read from `Authorization: Bearer <token>` only, never from the query string.
- `/ws/:id` no longer accepts `ADMIN_TOKEN`; viewer `/ws/:id/view` and `/api/*` keep using `ADMIN_TOKEN` unchanged.
- A forged or malformed token is rejected in the Worker (401) with no Durable Object request.
- Fail closed: a missing or shorter than 16 characters `ADMIN_TOKEN` rejects forwarder tokens too.
- Comparisons of secret material are constant time (reuse `safeEqual` in `src/auth.ts:11-14`).
- Generation stored in the Channel DO `meta` table under key `forwarder_gen`; a missing key means `0`. No token or secret is stored.
- Rotation closes every `forwarder` socket with close code `4001` and reason `token rotated`; viewer sockets stay open.
- New routes: `GET /api/channels/:id/forwarder-token` and `POST /api/channels/:id/forwarder-token/rotate`, both returning `{ "token": "<gen>.<mac>" }`; unknown channel `404`; other methods on these paths `405`.
- `GET /api/channels` and `POST /api/channels` responses stay unchanged.
- CLI message on a 401 upgrade response, printed to stderr, then exit code 1: `token rejected (401): copy this channel's token from the web UI into CF_SMEE_TOKEN`
- Regenerate confirmation text: `Connected clients will be disconnected and must use the new token.`
- English everywhere, no emoji, no attribution lines; commit messages imperative and ending with `Refs #9`.
- Before each commit: `npm test` and `npm run typecheck`; when `client/` changes, also `cd client && npm test`.

## Review Focus

- Events not yet acknowledged when a rotation closes the forwarder must still reach a forwarder that reconnects with the new token (Task 2 test `keeps undelivered events across a rotation`).
- A malformed or missing `gen` reaching the DO (`gen=abc`, `gen=01`, no `gen`) is rejected with 401, never treated as `0` (Task 3 test `rejects a forwarder without a valid current gen`).
- Rotation leaves viewer sockets open, so the web UI keeps updating (Task 2 test `closes forwarders but not viewers on rotate`).
- Upgrade failures other than 401 (404 for a deleted channel, 500 or 502 during a deploy) keep the current reconnect backoff instead of exiting (Task 4 test `only a 401 upgrade response is fatal`).
- A weak or missing `ADMIN_TOKEN` rejects even a token signed with it (Task 1 test `fails closed with a weak or missing secret`).

---

### Task 1: Token derivation and verification

**Files:**
- Modify: `src/auth.ts`
- Test: `test/unit.test.ts`

**Interfaces:**
- Consumes: `Env` from `src/types.ts`; existing `safeEqual` and the weak-secret check in `src/auth.ts:22-30`.
- Produces:
  - `forwarderToken(secret: string, channelId: string, gen: number): Promise<string>` returns `<gen>.<mac>`.
  - `verifyForwarderToken(req: Request, env: Env, channelId: string): Promise<number | null>` returns the token's `gen` when its signature is valid for `channelId`, else `null`. It does not know the current generation.

- [ ] **Step 1: Write the failing tests** in a new `describe("forwarder tokens")` block in `test/unit.test.ts`. `env.ADMIN_TOKEN` is `test-token-0123456789` (from `vitest.config.ts:8`). Pinned vectors:

```ts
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit.test.ts`
Expected: FAIL, `forwarderToken` is not exported from `../src/auth`.

- [ ] **Step 3: Implement both functions in `src/auth.ts`.** HMAC with `crypto.subtle.importKey("raw", ..., { name: "HMAC", hash: "SHA-256" }, false, ["sign"])` and `crypto.subtle.sign`; base64url without padding. Verification: weak-secret check first (extract the existing check into a private helper shared with `isAuthorized`, keeping its one-time warning), then the Bearer header, then the pattern from Global Constraints, then `safeEqual(token, await forwarderToken(secret, channelId, gen))`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit.test.ts`, then `npm test` and `npm run typecheck`
Expected: all PASS (existing `isAuthorized` tests unchanged).

- [ ] **Step 5: Commit**

```bash
git add src/auth.ts test/unit.test.ts
git commit -m "Derive and verify per-channel forwarder tokens

Refs #9"
```

### Task 2: Forwarder generation in the Channel DO

**Files:**
- Modify: `src/channel.ts`, two public methods next to `exists()` (`src/channel.ts:216`)
- Test: `test/sockets.test.ts` (update `open()` at lines 9-15, add tests)

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces:
  - `Channel.forwarderGen(): Promise<number | null>`: current generation, `0` when `forwarder_gen` is missing, `null` when the channel does not exist.
  - `Channel.rotateForwarder(): Promise<number | null>`: increments and stores the generation, closes every `forwarder` socket with `4001` / `token rotated`, returns the new generation; `null` when the channel does not exist.
  - Test helper `open(stub, role, gen = 0)` in `test/sockets.test.ts`, appending `&gen=${gen}` for `role === "forwarder"` (the DO ignores it until Task 3).

- [ ] **Step 1: Update the helper and write the failing tests** in `test/sockets.test.ts`. Change `open()` as above. Add a helper `closeCode(ws): Promise<number>` that resolves with the `close` event's `code`. Tests:
  - `starts at generation 0 and rotates`: `forwarderGen()` is `0`; `rotateForwarder()` returns `1`; `forwarderGen()` is `1`.
  - `closes forwarders but not viewers on rotate`: open a forwarder and a viewer, `rotateForwarder()`, expect `closeCode(forwarder)` to be `4001`; then `ingest(sampleInput())` and expect the viewer to receive a message (`nextMessage`).
  - `keeps undelivered events across a rotation`: ingest one event with no forwarder, open a forwarder without acking, rotate, open a forwarder with gen 1, send `{"type":"hello"}`, and expect the backlog to contain that event id.
  - `has no generation for an unknown channel`: for a stub without `init()`, `forwarderGen()` and `rotateForwarder()` return `null` and `tableNames(stub)` stays `[]`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/sockets.test.ts`
Expected: FAIL, `forwarderGen` is not a function.

- [ ] **Step 3: Implement** `forwarderGen()` and `rotateForwarder()` in `src/channel.ts`. Store the value as text in `meta`, like `event_count` (`src/channel.ts:177-187`), with `INSERT ... ON CONFLICT(key) DO UPDATE`. Wrap each `close` in try/catch as `destroy()` does (`src/channel.ts:307-313`).

- [ ] **Step 4: Run to verify they pass**

Run: `npm test` and `npm run typecheck`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add src/channel.ts test/sockets.test.ts
git commit -m "Store and rotate the forwarder generation in each channel

Refs #9"
```

### Task 3: Worker routing for the forwarder socket and token API

The Worker and the DO change their socket contract together in this task, so every commit stays green.

**Files:**
- Modify: `src/channel.ts:51-61` (DO `fetch`), `src/index.ts:85-95` (`handleSocket`), `src/index.ts:137-138` (`handleApi`, after the existence check)
- Test: `test/sockets.test.ts`, `test/worker.test.ts`

**Interfaces:**
- Consumes: `forwarderToken`, `verifyForwarderToken` (Task 1); `Channel.forwarderGen`, `Channel.rotateForwarder`, the `open(stub, role, gen)` helper (Task 2).
- Produces:
  - DO socket URL contract: `https://do/ws?role=forwarder&gen=<n>`. The DO answers `401` when `gen` is missing, does not match `^(0|[1-9][0-9]{0,8})$`, or differs from the current generation. The existing checks keep their order first (exists 404, upgrade 426, role 400), then the gen check for forwarders only.
  - The HTTP behaviour in Global Constraints; the UI (Task 5) calls the two routes.

- [ ] **Step 1: Write the failing DO test** `rejects a forwarder without a valid current gen` in `test/sockets.test.ts`: on a fresh channel, the query suffixes `""`, `&gen=abc`, `&gen=01` and `&gen=1` each get `401` from `stub.fetch("https://do/ws?role=forwarder" + suffix, upgrade)`, and `&gen=0` gets `101`; after `rotateForwarder()`, `gen=0` gets `401` and `gen=1` gets `101`. `test/channel.test.ts:184` stays unchanged (an unknown id answers 404 before any gen check).

- [ ] **Step 2: Write the failing Worker tests** in `test/worker.test.ts`. Add a helper `tokenFor(id): Promise<string>` that calls `GET /api/channels/${id}/forwarder-token` with `auth` and returns `.token`.
  - Replace the forwarder part of `accepts the query token only on the viewer socket` (lines 175-178): `ADMIN_TOKEN` as Bearer on `/ws/${ch.id}` is now `401`.
  - `opens the forwarder socket with the channel token`: Bearer `await tokenFor(ch.id)` on `/ws/${ch.id}` is `101`.
  - `rejects a forwarder token outside its own socket`: token of channel A is `401` on `/ws/${B.id}`, on `/ws/${A.id}/view` (as Bearer and as `?token=`), on `GET /api/channels` and on `GET /api/channels/${A.id}/events`; as `?token=` on `/ws/${A.id}` it is `401`.
  - `rejects tampered and malformed forwarder tokens`: last character changed, `"x"`, and `"5." + 43 * "A"` are each `401` on `/ws/${ch.id}`.
  - `serves and rotates the forwarder token`: `GET .../forwarder-token` returns a token starting with `0.`; `POST .../forwarder-token/rotate` returns one starting with `1.`; the old token is now `401` on the socket and the new one `101`.
  - `protects the forwarder token routes`: both routes are `401` without auth (add them to the route list at `test/worker.test.ts:140-146`); `404` for `newChannelId()`; `PUT .../forwarder-token` and `GET .../forwarder-token/rotate` are `405`.

- [ ] **Step 3: Run to verify they fail**

Run: `npx vitest run test/sockets.test.ts test/worker.test.ts`
Expected: FAIL, the DO accepts forwarders without `gen`, the token routes answer 404, and the admin token still opens `/ws/:id`.

- [ ] **Step 4: Implement.** In the DO `fetch`, add the gen check from the contract above. In `handleSocket`, keep the viewer branch as is; for the forwarder, `const gen = await verifyForwarderToken(req, env, id)`, `401` when `null` without touching the stub, else fetch `https://do/ws?role=forwarder&gen=${gen}` and return the DO response. In `handleApi`, branch on `parts[3] === "forwarder-token"`: `parts.length === 4` with `GET`, or `parts.length === 5 && parts[4] === "rotate"` with `POST`; build the token with `forwarderToken(env.ADMIN_TOKEN, id, gen)`; a `null` generation gives `404`; other methods on those two paths `405`; anything else `404`.

- [ ] **Step 5: Run to verify they pass**

Run: `npm test` and `npm run typecheck`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/channel.ts src/index.ts test/sockets.test.ts test/worker.test.ts
git commit -m "Require the channel token on the forwarder socket

Refs #9"
```

### Task 4: CLI exits on a rejected token

**Files:**
- Modify: `client/forward.mjs`, `client/cf-smee.mjs:45-60` (`connect`)
- Test: `client/forward.test.mjs`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `isFatalUpgradeStatus(status: number): boolean` and `TOKEN_REJECTED_MESSAGE` (the exact CLI message from Global Constraints), both exported from `client/forward.mjs`.

- [ ] **Step 1: Write the failing test** `only a 401 upgrade response is fatal` in `client/forward.test.mjs`: `isFatalUpgradeStatus(401)` is `true`; `404`, `426`, `500`, `502` are `false`; `TOKEN_REJECTED_MESSAGE` equals the message from Global Constraints.

- [ ] **Step 2: Run to verify it fails**

Run: `cd client && npm test`
Expected: FAIL, `isFatalUpgradeStatus` is not exported.

- [ ] **Step 3: Implement** both exports, and in `connect()` listen to the `ws` `unexpected-response` event `(req, res)`. When `isFatalUpgradeStatus(res.statusCode)`, write `TOKEN_REJECTED_MESSAGE` to stderr and `process.exit(1)`. Otherwise abort the request and call `onDown(\`unexpected response ${res.statusCode}\`)` so the existing backoff applies (the `closed` flag already prevents a double reconnect).

- [ ] **Step 4: Run to verify it passes, then check by hand**

Run: `cd client && npm test`, then `npm test` and `npm run typecheck`
Expected: PASS. Manual check: with `npm run dev` running, start the CLI with `CF_SMEE_TOKEN` set to the admin token against `ws://localhost:8787/ws/<id>`; it prints the message and exits with code 1.

- [ ] **Step 5: Commit**

```bash
git add client/forward.mjs client/cf-smee.mjs client/forward.test.mjs
git commit -m "Exit the client with a clear message when the token is rejected

Refs #9"
```

### Task 5: Channel page and README

**Files:**
- Modify: `public/channel.html:42-48`, `public/channel.js` (`init()` near line 388; new render function), `README.md` (step 3 at lines 95-110, security notes near 158-160, API table near 184, upgrade note)
- Test: manual browser check (static UI, no DOM test setup)

**Interfaces:**
- Consumes: the two API routes from Task 3; `api()`, `el()`, `codeLine()`, `copyButton()` from `public/common.js`.
- Produces: nothing for other tasks.

- [ ] **Step 1: Update `public/channel.html`.** In `.client-body`, replace the sentence "Set `CF_SMEE_TOKEN` to your admin token, then run:" with "Set `CF_SMEE_TOKEN` to this channel's token:", followed by `<div id="forwarder-token" class="codeline"></div>`, then "Then run:" and the existing `#command` block.

- [ ] **Step 2: Implement `renderForwarderToken(token: string)` in `public/channel.js`.** It fills `#forwarder-token` with `codeLine(token)` plus a `Regenerate` button (`class: "btn"`). On click: `confirm("Connected clients will be disconnected and must use the new token.")`; if accepted, `POST /api/channels/${channelId}/forwarder-token/rotate` through `api()` and re-render with the returned token. In `init()`, after the command line, load the token with `GET /api/channels/${channelId}/forwarder-token`. All text goes through `el()`/textContent.

- [ ] **Step 3: Update `README.md`.**
  - Step 3: both examples set `CF_SMEE_TOKEN=<channel token>` and say where to copy it (the channel page, "Run the client"). The `--token` sentence refers to the channel token.
  - Security notes: the CLI holds a token that only opens its own channel's forwarder socket; regenerate it on the channel page if it leaks; rotating `ADMIN_TOKEN` invalidates all of them; ingest URLs never change.
  - API table: add the two routes; `/ws/:id` takes the channel's forwarder token as `Authorization: Bearer`.
  - Upgrade note: after deploying this version, clients that use `ADMIN_TOKEN` get `401` and exit; copy the channel token from the web UI.

- [ ] **Step 4: Verify by hand.** Run: `npm run dev`. In the browser: the channel page shows the token, Copy works, Regenerate asks for confirmation and shows a token whose generation is one higher, and a CLI connected with the old token is disconnected and exits with the Task 4 message. Take screenshots for the pull request. Then run `npm test`, `npm run typecheck` and `cd client && npm test`: all PASS.

- [ ] **Step 5: Commit**

```bash
git add public/channel.html public/channel.js README.md
git commit -m "Show and regenerate the channel token in the web UI

Refs #9"
```
