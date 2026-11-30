# Record Sender Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each stored event records the sender's IP, country, ASN and network organization; the API and the channel page show them, and the local app never receives them.

**Architecture:** The Worker reads the IP from `cf-connecting-ip` and the rest from `req.cf` and passes them to the Channel Durable Object, which stores them in four new columns of `events`. Old channels get the columns when their object starts. Summaries (list, detail, viewer `notify`) carry `sender`; the forwarder message does not change. The channel page renders `sender` in the event row and the detail header.

**Tech Stack:** TypeScript on Cloudflare Workers with SQLite-backed Durable Objects, Vitest with `@cloudflare/vitest-plugin`; static UI in `public/` tested with `node --test` through `test/ui/fake-browser.mjs`.

**Spec:** `docs/superpowers/specs/2026-11-30-record-sender-design.md`

## Global Constraints

- Columns: `sender_ip TEXT`, `sender_country TEXT`, `sender_asn INTEGER`, `sender_org TEXT`, all nullable.
- API field: `sender: { ip: string | null, country: string | null, asn: number | null, organization: string | null } | null`; `null` when all four columns are `NULL`.
- `toEventMessage()` and `ServerMessage` do not change; `filterHeaders()` keeps dropping `cf-*`.
- Objects with no `events` table get no storage (the existing test `leaves no storage behind for an unknown id` must keep passing).
- Page text goes through `textContent` only.
- English everywhere, no emoji, no attribution lines; commit messages imperative and ending with `Refs #12`.
- Before each commit: `npm test` and `npm run typecheck`.
- Verified while planning: in the Vitest runtime, `SELF.fetch(url, { headers: { "cf-connecting-ip": "203.0.113.7" }, cf: { country: "NL", asn: 14061, asOrganization: "DigitalOcean, LLC" } })` reaches the Worker with exactly those values; without them, `req.cf` fields are `undefined` and the header is `null`.

## Review Focus

- A request without `cf` data or the header (local `wrangler dev`): the event stores all `NULL` and the API returns `sender: null` (Task 1 test `stores no sender when the request has no Cloudflare data`).
- Replay of an event: the forwarder message still carries no sender, and the event keeps its original sender (Task 1 test `keeps sender data out of the forwarder message, also on replay`).
- An old channel whose `events` table predates the columns, with stored rows: after the object restarts, the columns exist, old rows return `sender: null`, new rows store the sender (Task 1 test `adds the sender columns to an old events table when the object starts`).
- Only some fields known (IP without `cf`): the row shows nothing extra, the detail shows `From 203.0.113.7` (Task 2 test `shows only the sender fields that are known`).
- Unexpected types in `req.cf` (for example `asn` as a string): stored as `NULL`, not as a wrong type (Task 1 unit test `extractSender keeps only values of the expected type`).

---

### Task 1: Store and return the sender

**Files:**
- Modify: `src/types.ts` (`Sender`, `IngestInput`, `EventSummary`), `src/headers.ts` (`extractSender`), `src/index.ts` (`handleIngest`), `src/channel.ts` (schema, start-up upgrade, `ingest`, summary columns, `toSummary`), `test/helpers.ts` (`sampleInput` default `sender`), `README.md` (Security notes, API reference)
- Test: `test/unit.test.ts`, `test/worker.test.ts`, `test/sockets.test.ts`, `test/channel.test.ts`

**Interfaces:**
- Produces:
  - `export interface Sender { ip: string | null; country: string | null; asn: number | null; organization: string | null }` in `src/types.ts`; `IngestInput.sender: Sender`; `EventSummary.sender: Sender | null`.
  - `export function extractSender(req: Request): Sender` in `src/headers.ts`.
  - Event JSON from `GET /api/channels/:id/events`, `GET .../events/:eventId` and viewer `notify` includes `sender` as above (Task 2 renders it).

- [ ] **Step 1: Write the failing tests**

`test/unit.test.ts`:
```ts
it("extractSender reads the IP header and the cf properties", () => {
  const req = new Request("https://x/", { headers: { "cf-connecting-ip": "140.82.115.4" }, cf: { country: "US", asn: 36459, asOrganization: "GitHub, Inc." } } as RequestInit);
  expect(extractSender(req)).toEqual({ ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." });
});
it("extractSender keeps only values of the expected type", () => {
  const req = new Request("https://x/", { cf: { country: 7, asn: "36459", asOrganization: null } } as unknown as RequestInit);
  expect(extractSender(req)).toEqual({ ip: null, country: null, asn: null, organization: null });
});
```
If `new Request(..., { cf })` does not carry `cf` in the unit-test runtime, build the request through a minimal object with `headers` and `cf` instead and record a ruling.

`test/worker.test.ts` (with `createChannel` and `api` from that file):
```ts
it("stores the sender and returns it with the event, not in its headers", async () => {
  const ch = await createChannel();
  await SELF.fetch(`https://example.com/c/${ch.id}`, {
    method: "POST", body: "{}",
    headers: { "cf-connecting-ip": "140.82.115.4" },
    cf: { country: "US", asn: 36459, asOrganization: "GitHub, Inc." },
  } as RequestInit);
  const sender = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." };
  const [summary]: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
  expect(summary.sender).toEqual(sender);
  const detail: any = await (await api(`/api/channels/${ch.id}/events/${summary.id}`)).json();
  expect(detail.sender).toEqual(sender);
  expect(detail.headers).not.toHaveProperty("cf-connecting-ip");
});
it("stores no sender when the request has no Cloudflare data", async () => {
  const ch = await createChannel();
  await SELF.fetch(`https://example.com/c/${ch.id}`, { method: "POST", body: "{}" });
  const [summary]: any[] = await (await api(`/api/channels/${ch.id}/events`)).json();
  expect(summary.sender).toBeNull();
});
```

`test/sockets.test.ts` (with `channelStub`, `open`, `nextMessage`, `sampleInput`):
```ts
it("keeps sender data out of the forwarder message, also on replay", async () => {
  const { stub } = await channelStub();
  const sender = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." };
  await stub.ingest(sampleInput({ sender }));
  const ws = await open(stub, "forwarder");
  ws.send(JSON.stringify({ type: "hello" }));
  const first: any = await nextMessage(ws);
  expect(first).not.toHaveProperty("sender");
  expect(JSON.stringify(first)).not.toContain("140.82.115.4");
  await nextMessage(ws); // backlog
  await stub.replay(first.id);
  const replayed: any = await nextMessage(ws);
  expect(replayed.replay).toBe(true);
  expect(JSON.stringify(replayed)).not.toContain("140.82.115.4");
  expect((await stub.listEvents())[0].sender).toEqual(sender);
});
```

`test/channel.test.ts`:
- `adds the sender columns to an old events table when the object starts`. For a fresh id, inside `runInDurableObject`:
  1. create the pre-change schema by hand: the `meta` table with `created_at` and `event_count = '1'`, an `events` table without the four columns, and one row in it;
  2. restart the object, so the next call constructs it again. The preferred way is `state.abort()` inside `runInDurableObject`; expect that call to reject.
  
  Then `listEvents()` returns the old row with `sender: null`. `ingest(sampleInput({ sender }))` succeeds and the new row returns that `sender`. If `abort()` is not supported in this runtime, call the upgrade method on the instance directly and record a ruling.
- The existing `leaves no storage behind for an unknown id` must stay unchanged and passing.

`test/helpers.ts`: `sampleInput()` defaults to `sender: { ip: null, country: null, asn: null, organization: null }`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run`
Expected: the new tests fail. `extractSender` is missing, `sender` is `undefined` in the API, and the old-table test fails on the missing columns. Existing tests still pass, or fail only to compile until the types exist.

- [ ] **Step 3: Implement**

- `extractSender()`: `ip` is the `cf-connecting-ip` header or `null`. `country` and `organization` come from `req.cf` only when they are strings. `asn` comes from `req.cf` only when it is an integer number. Anything else is `null`.
- `handleIngest()` passes `sender: extractSender(req)`.
- `createSchema()` adds the four columns to `CREATE TABLE events`.
- A private start-up upgrade, called from the constructor, reads `PRAGMA table_info(events)`. If the table does not exist, it does nothing. Otherwise it adds each missing column with `ALTER TABLE events ADD COLUMN`.
- `ingest()` writes the four columns.
- The summary columns include them, and `toSummary()` maps them to `sender`, or `null` when all four are `NULL`.
- README:
  - Security notes: each event records the sender's IP, country and network for 24 hours. These are shown in the web UI and API and never forwarded to the local target.
  - API reference: events include `sender`.

- [ ] **Step 4: Run the checks**

Run: `npm test` and `npm run typecheck`
Expected: all Vitest tests pass (the 78 existing plus the new ones), the UI tests pass, and there are no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/headers.ts src/index.ts src/channel.ts test/helpers.ts test/unit.test.ts test/worker.test.ts test/sockets.test.ts test/channel.test.ts README.md
git commit -m "Record the sender IP, country and network of each event

Refs #12"
```

### Task 2: Show the sender on the channel page

**Files:**
- Modify: `public/channel.js` (`renderEvents`, `renderDetail`), `public/style.css` (event row sender style), `test/ui/channel.test.mjs`

**Interfaces:**
- Consumes: `sender` on events from Task 1 (`{ ip, country, asn, organization } | null`).

- [ ] **Step 1: Write the failing tests**

In `test/ui/channel.test.mjs`:
- Generalize the test-local `findByText` into `find(root, predicate)`.
- Give the fake API events and an event detail with `sender`.
- Tests:
  - `shows the sender organization and country in the event row`: for `sender = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." }`, `page.element("events")` contains an element with class `ev-sender` and text `GitHub, Inc. · US`.
  - `shows the full sender in the event detail`: after `selectEvent(1)`, `page.element("detail")` contains an element with class `detail-sender` and text `From 140.82.115.4 · GitHub, Inc. (AS36459) · US`.
  - `shows only the sender fields that are known`: for `{ ip: "203.0.113.7", country: null, asn: null, organization: null }`, the row has no `ev-sender` element, and the detail's `detail-sender` text is `From 203.0.113.7`.
  - `shows no sender when there is none`: for `sender: null`, there is no `ev-sender` and no `detail-sender` element.

- [ ] **Step 2: Run them and see them fail**

Run: `node --test "test/ui/*.test.mjs"`
Expected: the four new tests fail, because there is no `ev-sender`/`detail-sender` element yet. The last test passes already; it pins the empty case. All existing tests pass.

- [ ] **Step 3: Implement**

- `renderEvents()`: on the second line of the row, after the kind, add a `span.ev-sender` with organization and country joined by ` · `. Add it only when at least one of them is known.
- `renderDetail()`: in the detail meta, add a `span.detail-sender` with `From ` followed by IP, organization with ` (AS<asn>)` when the ASN is known, and country, joined by ` · `. Add it only when at least one of these is known.
- `public/style.css`: `.ev-sender` is muted and truncates with an ellipsis like `.ev-kind`.

- [ ] **Step 4: Run the checks**

Run: `npm test` and `npm run typecheck`
Expected: all tests pass; no type errors.

- [ ] **Step 5: Check in a browser and commit**

Check with `npm run dev`. `wrangler dev` has no real Cloudflare data, so events show no sender. Confirm that the page renders normally, and inject a `sender` into an event through the viewer page's DevTools only to look at the row and detail. Then:

```bash
git add public/channel.js public/style.css test/ui/channel.test.mjs
git commit -m "Show the sender of each event on the channel page

Refs #12"
```
