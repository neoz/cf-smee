# Status Badge After 401 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a 401 stops the channel page, the top bar shows no "Live" or "Reconnecting" badge.

**Architecture:** One line in the 401 branch of `loadEvents()` in `public/channel.js`. The regression test replays the reconnect sequence by loading `public/common.js` and `public/channel.js` into a `node:vm` context with fake browser globals; those fakes move out of `test/ui/common.test.mjs` into a shared helper.

**Tech Stack:** Static browser scripts in `public/`; tests with `node:test` and `node:vm` (no new dependencies), run by `npm test`.

**Spec:** `docs/superpowers/specs/2026-11-30-status-badge-after-401-design.md`

## Global Constraints

- Change only the 401 branch of `loadEvents()` in `public/channel.js`; `public/common.js` and the home page stay as they are.
- The 401 paths from Replay, Clear all, Regenerate and selecting an event are out of scope (#22).
- No new dependencies. UI tests live in `test/ui/*.test.mjs` and run through `node --test` from `npm test`.
- English everywhere, no emoji, no attribution lines; commit messages imperative and ending with `Refs #21`.
- Before each commit: `npm test` and `npm run typecheck`.

## Review Focus

- A 401 right after the socket opens (badge "Live"): the badge must clear too and the socket must close (Task 1 test `a 401 right after the socket opens clears the Live badge and closes the socket`).
- A network failure (fetch rejects) while reconnecting is not a 401: the badge must stay "Reconnecting" and another retry must be scheduled (Task 1 test `a network failure while reconnecting keeps the Reconnecting badge and retries`).
- After the 401 the page must not reconnect: running the pending timers opens no new socket (asserted in Task 1 test `a 401 while reconnecting clears the status badge`).
- The token form after a 401 still shows the rejection message (asserted in the same test).
- The existing `common.js` tests keep passing after their fakes move into the helper (Step 5 runs them).

---

### Task 1: Clear the badge on a 401 and pin it with a channel page test

**Files:**
- Create: `test/ui/fake-browser.mjs`, `test/ui/channel.test.mjs`
- Modify: `test/ui/common.test.mjs` (use the helper instead of its local fakes), `public/channel.js:290-294`

**Interfaces:**
- Produces: `loadPage(options) -> page` exported from `test/ui/fake-browser.mjs`.
  - `options`: `{ token?: string, pathname?: string, fetch?: (url: string, init?: object) => Promise<{ ok: boolean, status: number, json(): Promise<any> }>, scripts?: string[], html?: string }`. `scripts` are paths relative to `public/`, default `["common.js"]`, run in order in one vm context. `html` (default `"index.html"`) is the page whose `id`/`class` pairs give elements their starting classes. `pathname` defaults to `"/"`; `location.protocol` is `"http:"` and `location.host` is `"example.com"`.
  - `page`: `{ store: Map, reloads: number, missing: Set<string>, element(id): FakeElement, dispatch(type, event), run(code), sockets: FakeWebSocket[], runTimers(), settle(): Promise<void> }`.
    - `element(id)` returns the same fake for the same id, created on first use. Fake elements provide only what the tests reach (append, replaceChildren, setAttribute, textContent, value, `className`, `classList`, `parentElement`, `focus`, `addEventListener`, `click`). `classList` must reflect `className`, because `setStatus()` assigns `className` directly.
    - Reading a global, `document` member or element member the fakes lack is recorded in `page.missing` (JavaScript built-ins are served from the vm context). `assertFakesCovered()`, also exported and run with `afterEach` in each page test file, fails when a page loaded during the test recorded anything. The page scripts swallow errors on purpose, so without this a missing fake would look like a network failure.
    - `sockets` lists every `WebSocket` the page created. Each one has `url`, `readyState`, `closed` (set to `true` by `close()`, which fires no event), `close()`, and `emit(type)` to fire `open`, `close` or `message` listeners. The global `WebSocket` has `OPEN = 1`.
    - `runTimers()` runs every pending `setTimeout` callback once (callbacks scheduled while running wait for the next call). `setInterval` returns 0 and never runs its callback.
    - `settle()` waits until no fake fetch is in flight and the page has reacted to the last one, and throws after 2 seconds if one never settles.
    - `document.createElement` returns fake elements.

- [ ] **Step 1: Write the failing tests**

Create `test/ui/fake-browser.mjs` with `loadPage()` as above, move the fakes from `test/ui/common.test.mjs` into it, and point `common.test.mjs` at it with no change to its six tests. Then create `test/ui/channel.test.mjs`. Its fake API answers:
- `GET /api/channels` → 200 `[{ id: "chan1", viewId: "view1", label: "demo", ingestUrl: "http://example.com/c/chan1", command: "node client/cf-smee.mjs" }]`
- `GET /api/channels/chan1/forwarder-token` → 200 `{ token: "fwd-token" }`
- `GET /api/channels/chan1/events` → 200 `[]`, until the test switches it to 401 (or to a rejected promise).

Every test loads `{ token: "admin-token-0123456789", pathname: "/ui/view1", scripts: ["common.js", "channel.js"] }` and calls `await page.settle()` before acting.

```js
test("a 401 while reconnecting clears the status badge", async () => {
  // open -> Live; close -> Reconnecting; retry fails to upgrade; /events answers 401
  page.sockets[0].emit("open"); await page.settle();
  page.sockets[0].emit("close"); await page.settle();
  assert.equal(page.element("status").className, "status reconnecting");
  page.runTimers();
  assert.equal(page.sockets.length, 2);
  eventsStatus = 401;
  page.sockets[1].emit("close"); await page.settle();
  assert.equal(page.element("status").classList.contains("hidden"), true);
  assert.equal(page.element("token-form").classList.contains("hidden"), false);
  assert.equal(page.element("token-error").classList.contains("hidden"), false);
  page.runTimers();
  assert.equal(page.sockets.length, 2);
});

test("a 401 right after the socket opens clears the Live badge and closes the socket", async () => {
  eventsStatus = 401;
  page.sockets[0].emit("open"); await page.settle();
  assert.equal(page.element("status").classList.contains("hidden"), true);
  assert.equal(page.sockets[0].closed, true);
});

test("a network failure while reconnecting keeps the Reconnecting badge and retries", async () => {
  page.sockets[0].emit("open"); await page.settle();
  page.sockets[0].emit("close"); await page.settle();
  page.runTimers();
  eventsFails = true; // /events returns a rejected promise
  page.sockets[1].emit("close"); await page.settle();
  assert.equal(page.element("status").className, "status reconnecting");
  page.runTimers();
  assert.equal(page.sockets.length, 3);
});
```

`eventsStatus` and `eventsFails` are per-test variables read by that test's fake `fetch`; a fresh page per test.

- [ ] **Step 2: Run them and see the right ones fail**

Run: `node --test "test/ui/*.test.mjs"`
Expected: the six `common.test.mjs` tests and the network-failure test pass. `a 401 while reconnecting clears the status badge` fails on the hidden assertion (actual `status reconnecting`). `a 401 right after the socket opens ...` fails on the hidden assertion (actual `status live`).

- [ ] **Step 3: Fix `loadEvents()` in `public/channel.js`**

In the 401 branch (`public/channel.js:290-294`), call `setStatus(null)` next to `stopped = true`; keep the existing comment accurate.

- [ ] **Step 4: Run the UI tests**

Run: `node --test "test/ui/*.test.mjs"`
Expected: all 9 tests pass.

- [ ] **Step 5: Run the checks**

Run: `npm test` and `npm run typecheck`
Expected: 78 Vitest tests and 9 UI tests pass; no type errors.

- [ ] **Step 6: Commit**

```bash
git add public/channel.js test/ui/fake-browser.mjs test/ui/common.test.mjs test/ui/channel.test.mjs
git commit -m "Clear the channel status badge when a 401 stops the page

Refs #21"
```
