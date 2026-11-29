# Separate Channel Page URL Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the channel page at `/ui/<viewId>`, where `viewId` is a one-way HMAC of the channel ID, so the page URL no longer reveals the ingest URL; `GET /c/:id` answers 405.

**Architecture:** A pure helper in `src/auth.ts` derives `viewId` from `ADMIN_TOKEN` and the channel ID. The Worker serves `channel.html` for any well-formed `/ui/<viewId>` and adds `viewId` to every channel view in the API. The static UI links to `/ui/<viewId>` and resolves the real channel from the authenticated channel list.

**Tech Stack:** TypeScript on Cloudflare Workers (WebCrypto, static assets), Vitest with `@cloudflare/vitest-plugin`; static UI in `public/`.

**Spec:** `docs/superpowers/specs/2026-11-29-separate-channel-page-url-design.md`

## Global Constraints

- `viewId` = base64url without padding of the first 16 bytes of HMAC-SHA-256 keyed with `ADMIN_TOKEN` over `view:<channelId>`; 22 characters matching `^[A-Za-z0-9_-]{22}$`.
- `GET /ui/:viewId` returns `channel.html` through `env.ASSETS` when `viewId` has the right shape, without auth; any other `/ui` path is 404. The CSP from `public/_headers` still applies.
- `/ui/*` is added to `run_worker_first` in `wrangler.jsonc`.
- `GET` on `/c/:id` (with or without a sub-path) returns 405; every other method still ingests exactly as today. No redirect.
- Every channel view returned by `GET /api/channels` and `POST /api/channels` gains `viewId`; all other fields stay unchanged.
- Ingest URLs, forwarder tokens and the viewer socket are unchanged. No new storage.
- English everywhere, no emoji, no attribution lines; commit messages imperative and ending with `Refs #11`.
- Before each commit: `npm test` and `npm run typecheck`.

## Review Focus

- A `GET` on an ingest sub-path (`/c/<id>/github`) used to serve the page too; it must now be 405, not ingested and not the page (Task 1 test `answers GET on ingest paths with 405`).
- A well-formed `viewId` that matches no channel still gets the page (the server cannot tell); the page must then show its existing "Channel not found" message (Task 1 test `serves the page for any well-formed viewId`; Task 2 manual check).
- Path shapes around `/ui`: a trailing slash, an extra segment, or a malformed `viewId` are 404, never the page (Task 1 test `rejects malformed page paths`).
- The `viewId` must not leak the channel ID: it differs from the ID and from other channels' `viewId` (Task 1 unit test `derives a view id that hides the channel id`).
- The channel page must keep working for a user who is not signed in yet: the token form appears, and after entering the token the page loads the right channel (Task 2 manual check).

---

### Task 1: View id and Worker routes

**Files:**
- Modify: `src/auth.ts` (new helper next to `forwarderToken`, reuse `base64url` and the HMAC import pattern), `src/index.ts:10-21` (`ChannelView`, `channelView`), `src/index.ts:62-67` (`handleIngest` GET branch), `src/index.ts:107-127` (callers of `channelView`), the `fetch` router (new `ui` case), `wrangler.jsonc` (`run_worker_first`)
- Test: `test/unit.test.ts`, `test/worker.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces:
  - `channelViewId(secret: string, channelId: string): Promise<string>` in `src/auth.ts`.
  - `ChannelView` gains `viewId: string`; `channelView(origin: string, info: ChannelInfo, secret: string): Promise<ChannelView>`.
  - HTTP: `GET /ui/:viewId` serves the page; `GET /c/:id[/...]` is 405.

- [ ] **Step 1: Write the failing unit test** `derives a view id that hides the channel id` in `test/unit.test.ts` (`env.ADMIN_TOKEN` is `test-token-0123456789`):

```ts
const A = "AAAAAAAAAAAAAAAAAAAAAA";
const B = "BBBBBBBBBBBBBBBBBBBBBB";
expect(await channelViewId(env.ADMIN_TOKEN, A)).toBe("7BSWQjXJF2_gZCQ74PzQbw");
expect(await channelViewId(env.ADMIN_TOKEN, B)).toBe("xRQ9kP82Q6aCrrsiy1UG7Q");
expect(await channelViewId(env.ADMIN_TOKEN, A)).toMatch(/^[A-Za-z0-9_-]{22}$/);
expect(await channelViewId(env.ADMIN_TOKEN, A)).not.toBe(A);
```

- [ ] **Step 2: Write the failing worker tests** in `test/worker.test.ts`:
  - In `creates and lists channels with urls and command`: `ch.viewId` equals `await channelViewId(TOKEN, ch.id)`, and the listed channel has the same `viewId`.
  - Move both `channel page` tests to `GET /ui/${ch.viewId}` (same assertions: 200, `text/html`, the exact CSP, `nosniff`, `no-referrer`).
  - `serves the page for any well-formed viewId`: `GET /ui/${newChannelId()}` is 200 `text/html`.
  - `rejects malformed page paths`: `GET /ui/bad!id`, `/ui/`, `/ui/${ch.viewId}/x`, `/ui` are each 404.
  - `answers GET on ingest paths with 405`: `GET /c/${ch.id}` and `GET /c/${ch.id}/github` are 405; a following `POST /c/${ch.id}` still returns 200 `ok` and the channel then lists one event.

- [ ] **Step 3: Run to verify they fail**

Run: `npx vitest run test/unit.test.ts test/worker.test.ts`
Expected: FAIL, `channelViewId` is not exported, `/ui/...` is 404 and `GET /c/:id` is 200.

- [ ] **Step 4: Implement.** `channelViewId` as in Global Constraints (sign `view:${channelId}`, take the first 16 bytes, `base64url`). `channelView` becomes async and adds `viewId`; both API callers await it (`Promise.all` for the list) and pass `env.ADMIN_TOKEN`. In `handleIngest`, `GET` returns `error("method not allowed", 405)`. New router case `ui`: when `parts.length === 2`, `req.method === "GET"` and `isChannelId(parts[1])` (same shape), return `env.ASSETS.fetch(new Request(new URL("/channel.html", req.url)))`; else `error("not found", 404)`. Add `"/ui/*"` to `run_worker_first`.

- [ ] **Step 5: Run to verify they pass**

Run: `npm test` and `npm run typecheck`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/auth.ts src/index.ts wrangler.jsonc test/unit.test.ts test/worker.test.ts
git commit -m "Serve the channel page at a view id instead of the ingest URL

Refs #11"
```

### Task 2: UI links and README

**Files:**
- Modify: `public/home.js:11` (channel link), `public/channel.js:3-4` (`channelId`, `base`) and `init()` (around line 400), `README.md` (diagram line 8 stays; step 4 at line 121; security notes; API table near line 189)
- Test: manual browser check (static UI, no DOM test setup)

**Interfaces:**
- Consumes: `viewId` on each channel in `GET /api/channels` (Task 1); `GET /ui/:viewId` serves the page.
- Produces: nothing for other tasks.

- [ ] **Step 1: Update `public/home.js`.** The link becomes `"/ui/" + encodeURIComponent(ch.viewId)`.

- [ ] **Step 2: Update `public/channel.js`.** Replace the constants with `const viewId = location.pathname.split("/")[2];` and `let channelId = "";` / `let base = "";`. In `init()`, find the channel with `c.viewId === viewId`; if none, keep the existing `showMessage("Channel not found")`; otherwise set `channelId = info.id` and `base = "/api/channels/" + encodeURIComponent(channelId)` before anything uses them (token row, events, viewer socket). Check every use of `channelId` and `base` in the file runs after `init()` sets them.

- [ ] **Step 3: Update `README.md`.**
  - Step 4: "Open the channel from the home page" (its address is `https://.../ui/<view id>`), no longer `https://.../c/<channel>`.
  - Security notes: the channel page address does not contain the channel ID, so sharing or bookmarking it does not reveal the ingest URL; the page itself still shows the ingest URL; rotating `ADMIN_TOKEN` changes page addresses.
  - API table: each channel object includes `viewId`; add `GET /ui/:viewId` (web UI channel page); GET on `/c/:id[/...]` returns 405.

- [ ] **Step 4: Verify by hand.** Run `npm run dev`. In the browser: the home page link opens `/ui/<viewId>`; the page shows the channel, its ingest URL, token row and events, and updates live when `curl -X POST` hits the ingest URL; in a fresh private window the token form appears first and then the right channel loads; `/ui/<22 random characters>` shows "Channel not found"; `/c/<id>` in the address bar answers 405. Take screenshots for the pull request. Then `npm test` and `npm run typecheck`: PASS.

- [ ] **Step 5: Commit**

```bash
git add public/home.js public/channel.js README.md
git commit -m "Link the channel page by its view id

Refs #11"
```
