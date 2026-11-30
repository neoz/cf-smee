# cf-smee: record who sent each event

Date: 2026-11-30
Issue: #12

## Intent

Stored events do not record where a request came from (threat model TM-07).
During a flood or after a forged webhook, the owner cannot tell the real
provider from an attacker and has nothing to block on. Each event records its
sender (IP, country and network) so the owner can see at a glance whether a
webhook really came from, say, GitHub, and investigate abuse of an ingest URL.

## Current behaviour

- `src/headers.ts:16-24`: `filterHeaders()` drops `x-real-ip`, `cf-*` and
  `x-forwarded-*`. That is correct for what is forwarded, but the values are
  not stored anywhere.
- `src/channel.ts:162-178`: the `events` table has no sender columns. The
  schema is created only in `init()`, when a channel is created, so existing
  channels keep the old table.
- `src/channel.ts:148-160`: `toEventMessage()` builds what the forwarder (the
  local client) receives; `toSummary()` (`:365-375`) builds what the web UI
  and API receive. They are separate, so sender data can stay out of the
  forwarder message.

## Goals

- Every new event stores the sender IP, country, ASN and network organization.
- The event list, event detail and the viewer `notify` message include them.
- The channel page shows them: organization and country in the event list,
  the full line in the event detail.
- Sender data never reaches the local app: not in the forwarded headers, not
  in the forwarder message.
- Channels created before this change keep ingesting and listing events.

## Non-goals

- Blocking or filtering by IP, country or network (the separate columns leave
  room for it later).
- Structured logs or Workers observability (the issue defers these until the
  viewer socket stops carrying the admin token in its query string).
- Backfilling sender data for events stored before the change.

## Anti-goals

- Any path that forwards the sender IP to the local app.

## Approaches

1. **Four separate columns (chosen by the owner).** `sender_ip`,
   `sender_country`, `sender_asn`, `sender_org`. Each is queryable on its own,
   which keeps later features such as blocking simple; costs four
   `ALTER TABLE` statements for old channels and a little more mapping code.
2. **One JSON column `sender`.** One `ALTER`, less code, but not queryable by
   field in SQL.
3. **Store the values inside the `headers` JSON under a reserved key and strip
   it before forwarding.** Dropped: it mixes what is forwarded with what must
   never be, so one missed strip would leak the IP to the local app.

## Design

- **Source of the values** (`src/index.ts`, `handleIngest`):
  - IP: the `cf-connecting-ip` request header. Cloudflare sets it and
    overwrites any value a client sends.
  - Country, ASN, organization: `req.cf?.country`, `req.cf?.asn`,
    `req.cf?.asOrganization`. `req.cf.country` is always present in
    production, unlike the `cf-ipcountry` header, which needs IP Geolocation
    on the zone.
  - Any value that is missing or not the expected type is stored as `NULL`.
- **Input**: `IngestInput` gains
  `sender: { ip: string | null; country: string | null; asn: number | null; organization: string | null }`.
- **Storage** (`src/channel.ts`):
  - New channels: `CREATE TABLE events` includes `sender_ip TEXT`,
    `sender_country TEXT`, `sender_asn INTEGER`, `sender_org TEXT`.
  - Existing channels: when a Channel object starts and its `events` table
    exists, every missing sender column is added with
    `ALTER TABLE events ADD COLUMN`. Objects with no `events` table (unknown
    ids) get no storage, as today.
  - `ingest()` writes the four columns.
- **Output**:
  - `EventSummary` gains `sender: { ip, country, asn, organization } | null`.
    It is `null` when all four columns are `NULL` (old events, or a
    runtime without Cloudflare data such as the Vitest pool; `wrangler dev`
    does supply `req.cf` for the dev machine and `cf-connecting-ip:
    127.0.0.1`); otherwise the missing fields are `null`.
  - The summary columns read the four sender columns, so the list, detail and
    viewer `notify` message all carry `sender`.
  - `toEventMessage()` and `ServerMessage` do not change.
- **Channel page** (`public/channel.js`):
  - Event row, second line: organization and country next to the event kind,
    for example `push · GitHub, Inc. · US`. Long names are cut with an
    ellipsis.
  - Event detail header: a line `From 140.82.115.4 · GitHub, Inc. (AS36459) · US`.
  - Fields that are missing are left out. No sender means no line and nothing
    extra in the row. Text goes through `textContent` only.
- **README**: Security notes say that each event records the sender's IP,
  country and network for 24 hours, shown in the web UI and API and never
  forwarded. The API reference mentions `sender` on events.

## Testing

- Worker tests, `npm test`:
  - ingesting a request with `cf-connecting-ip` stores the IP; the event list
    and detail return it in `sender`, and it is not in the forwarded headers;
  - the forwarder message carries no sender data;
  - a channel whose `events` table predates the sender columns gets them
    added, then keeps ingesting and listing events, with `sender: null` for
    the old rows.
- Country, ASN and organization come from `req.cf`. If the test runtime can
  set `cf` on a request, assert them; otherwise assert what it provides.
  This is the builder's call, and it is noted in the plan.
- UI tests (`test/ui`): the event row shows organization and country, the
  detail shows the full line, and an event with `sender: null` shows neither.
- Manual check in a browser with `wrangler dev`: the page renders with and
  without sender data.
- `npm test` and `npm run typecheck` pass.
