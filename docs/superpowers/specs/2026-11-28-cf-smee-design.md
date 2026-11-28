# cf-smee: a private smee.io-style webhook relay on Cloudflare free tier

Date: 2026-11-28

## Intent

A personal webhook relay for local development. External services (GitHub,
Stripe, and similar) send webhooks to a public URL; the request is pushed in
real time to the developer's machine, where a small CLI client forwards it to
a localhost server.

Why: smee.io leaks data. Anyone who knows a channel URL can watch its
payloads, and payloads often carry tokens, emails, and customer data. This
tool keeps payloads inside the owner's own Cloudflare account and requires a
secret token to read them.

Single user (the owner). Runs entirely on the Cloudflare Workers free plan.

## Goals

- The webhook ingest URL is public (it must be, for providers to reach it);
  everything that reads payloads requires the admin token.
- Payloads are kept for 24 hours. If no client is connected when a webhook
  arrives, the client receives it when it next connects ("catch-up").
- Forward the original request faithfully: same method, headers (minus
  hop-by-hop and Cloudflare-added ones), query string, and the body byte for
  byte, so provider signature checks (GitHub, Stripe, ...) pass on localhost.
- A small web UI to list channels, browse the last 24h of events, inspect
  one, and replay it.
- Multiple channels (e.g. one per project), several of which can stay
  connected around the clock without exhausting the free plan.

## Non-goals

- Compatibility with the official `smee-client` or SSE. (Considered and
  dropped, see Approaches. Can be added later as a second output of the same
  Durable Object if ever needed.)
- Multi-user accounts, sign-up, or a public service.
- Retention beyond 24 hours, search, or export.
- Provider-specific validation.

## Anti-goals

- Any path where someone holding only the public ingest URL can read
  payloads.
- Exceeding the free plan in normal personal use.

## Constraints

- **Cloudflare free plan** (docs checked 2026-11-28). Workers: 100k
  requests/day, 10 ms CPU per request (I/O wait excluded). Durable Objects
  (SQLite-backed, available on free): 100k requests/day, 13,000 GB-s/day
  duration, max 2 MB per row; storage is listed as 5 GB in the pricing table
  (one FAQ says 1 GB; either is far more than 24h of personal webhooks).
  Exceeding a limit makes further operations of that type fail until
  00:00 UTC.
- **Duration is billed while a Durable Object is awake.** An open SSE or
  plain streaming response keeps it awake; a WebSocket accepted through the
  **WebSocket Hibernation API** does not, once handlers finish. Auto-response
  messages (`setWebSocketAutoResponse`) are answered without waking the
  object. This is why the design uses hibernatable WebSockets.
- Workers and connections can be dropped during Cloudflare runtime updates;
  the client must reconnect and rely on catch-up.

## Approaches considered

Storage and fan-out:

- **A. Worker + one Durable Object per channel (chosen).** The channel's DO
  holds client connections and stores events in its built-in SQLite; an
  alarm deletes rows older than 24h. Millisecond push latency, fits the free
  plan, and `idFromName(channelId)` gives per-channel isolation for free.
- **B. Worker + D1/KV with polling.** Seconds of latency, burns request quota
  while idle, KV free allows only 1,000 writes/day. Rejected.
- **C. One shared Durable Object for all channels.** Needs manual
  per-channel filtering that A gets for free. Rejected.
- Cloudflare Tunnel was dropped: it cannot hold payloads while the machine is
  off.

Client protocol (decided after the first draft):

- **SSE, compatible with the official `smee-client`.** No client to write,
  but an open SSE stream keeps the DO awake: the free duration quota covers
  only about 28 awake-hours per day across all channels, so two channels left
  connected overnight would exceed it and could make ingest fail. Also,
  `smee-client` re-serializes the body with `JSON.stringify`, breaking
  signature checks for providers that don't send compact JSON (e.g. Stripe).
- **WebSocket with hibernation + own client (chosen).** The DO sleeps between
  events, so idle connections cost almost nothing. Bodies are forwarded byte
  for byte, the client acknowledges each event (precise catch-up), and the
  token travels in a header. Cost: a small Node CLI to write and maintain;
  `npx smee-client` no longer works.
- WebSocket plus SSE fallback was rejected as extra code for a path the owner
  won't use.

The owner picked A with WebSocket only.

## Design

### Components

- **Worker** (`fetch` handler): routing, auth, serving static UI assets,
  forwarding ingest requests and WebSocket upgrades to Durable Objects.
- **`Channel` Durable Object** (one per channel, `idFromName(channelId)`):
  SQLite for its metadata and events; accepts hibernatable WebSockets tagged
  `forwarder` or `viewer`; runs the cleanup alarm.
- **`Registry` Durable Object** (single instance, `idFromName("registry")`):
  SQLite table of channels (`id`, `label`, `created_at`) so the UI can list
  them. Not on the webhook hot path.
- **Static UI**: plain HTML/CSS/JS served by Workers static assets, no build
  step, no framework.
- **CLI client** (`client/` in this repo): a Node script that connects as a
  forwarder and POSTs events to a local target.

### Auth

- One admin token, stored as a Worker secret `ADMIN_TOKEN`. Compared in
  constant time.
- Accepted as `Authorization: Bearer <token>`. The browser cannot set headers
  on a WebSocket, so the viewer socket alone may pass `?token=<token>`.
- Channel IDs are random and unguessable (at least 128 bits, base64url).
  Channels are created only through the authenticated API; requests to an
  unknown channel return 404, so strangers cannot fill storage under made-up
  names.

### Routes

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /c/:channel` | none | Serves the channel UI page (static, contains no data). |
| any other method on `/c/:channel` (and sub-paths `/c/:channel/*`) | none | Ingest a webhook. 404 if the channel doesn't exist. |
| `GET /ws/:channel` (Upgrade: websocket) | header | Forwarder socket for the CLI client. |
| `GET /ws/:channel/view` (Upgrade: websocket) | `?token=` or header | Viewer socket for the UI. |
| `GET /` | none | Home UI page (static). |
| `GET /api/channels` | token | List channels. |
| `POST /api/channels` | token | Create a channel (optional `label`). Returns ID, ingest URL, client command. |
| `DELETE /api/channels/:id` | token | Delete a channel and all its events. |
| `GET /api/channels/:id/events` | token | Events from the last 24h: id, time, method, path, a few telling headers (e.g. `x-github-event`, `stripe-signature` present), size, delivered. |
| `GET /api/channels/:id/events/:eventId` | token | Full stored event (body returned as text when it decodes as UTF-8, otherwise base64). |
| `POST /api/channels/:id/events/:eventId/replay` | token | Send this event again (see Replay). |
| `DELETE /api/channels/:id/events` | token | Clear all events in the channel. |

Sub-paths under `/c/:channel/` are kept as part of the event (`path`) and
appended to the client's target, so one channel can serve several local
endpoints.

### Ingest

1. Reject bodies over 1 MiB with 413 (under the 2 MB DO row limit).
2. Reject with 429 once the channel holds 500 events (flood guard; real
   webhooks already stored are never evicted). If the ingest URL leaks, the
   owner creates a new channel and deletes the old one.
3. Store: `id` (autoincrement), `received_at`, `method`, `path` (after the
   channel), `query` (raw query string), `headers` (JSON, original names and
   values, with `host`, `content-length`, `connection`, `transfer-encoding`,
   `cf-*`, `x-forwarded-*`, `x-real-ip`, `cdn-loop` removed), `body` (BLOB,
   raw bytes, no parsing), `delivered` (0/1).
4. Send the event to every connected forwarder socket and a short
   notification to every viewer socket.
5. Respond 200 to the provider immediately, whether or not a client is
   connected.

### WebSocket protocol

JSON text frames.

- Server to forwarder:
  `{"type":"event","id":N,"receivedAt":ms,"method":"POST","path":"/x","query":"a=1","headers":{...},"body":"<base64>","replay":false}`
- Forwarder to server: `{"type":"ack","id":N}`. The first ack for an event
  sets `delivered = 1`.
- Server to viewer: `{"type":"notify","event":{<same summary as the events list>}}`
  and `{"type":"cleared"}` / `{"type":"deleted"}` when relevant.
- Keep-alive: the client sends the text `ping` every 30 s; the DO answers
  `pong` through `setWebSocketAutoResponse`, without waking up.

On forwarder connect, the client sends `{"type":"hello","after":0}` and the
DO answers with undelivered events from the last 24h in `id` order, paged so
catch-up stays within Durable Object memory: each page holds at most
`BACKLOG_PAGE_BYTES` (8 MiB) of serialized frames (always at least one
event) and ends with `{"type":"backlog","last":<id>,"more":<bool>}`. When
`more` is true the client requests the next page with
`{"type":"hello","after":<last>}` once it has forwarded the current page.
If several forwarders are connected, each event goes to all of them. The
client re-acks (without forwarding) ids it already forwarded in its current
run, unless the event is marked `replay: true`.

### Replay

- With forwarders connected: send the event to them with `"replay": true`
  (delivered stays as is).
- With none connected: set `delivered = 0` and `requeued = 1` so it arrives
  at the next catch-up with `"replay": true` (a client that already handled
  it still forwards it); the first ack clears `requeued`. The UI shows it as
  queued.

### Retention

- An alarm on each Channel DO deletes events with `received_at` older than
  24 hours. Schedule it on insert if none is pending; it reschedules itself
  while rows remain.
- Deleting a channel closes its sockets, clears its DO storage (`deleteAll`),
  and removes its registry row.

### CLI client

- Usage: `node client/cf-smee.mjs --url https://<worker>/ws/<channel> --target http://localhost:3000/webhook`,
  token from `--token` or env `CF_SMEE_TOKEN`.
- For each event: build the target URL as `target + event.path`, merge
  `event.query` into it, send the original method, headers, and exact body
  bytes. Log one line per event (time, method, path, status).
- Ack when the target returns any HTTP response (including 4xx/5xx; the
  developer sees the status in the log and can replay). If the target is
  unreachable, don't ack: the event stays undelivered and comes back on the
  next reconnect or via replay.
- Reconnect automatically with backoff (1 s growing to 30 s); catch-up
  covers anything missed.
- Node 20+. The token must go in the `Authorization` header; the builder
  picks a WebSocket implementation that supports custom headers (e.g. the
  `ws` package).

### Web UI

- Home page: token entry (saved in `localStorage`), channel list, "new
  channel" with optional label, delete channel.
- Channel page: the ingest URL and the client command with copy buttons;
  events newest first, updated live through the viewer socket; a detail view
  showing method, path, query, headers, and body (pretty-printed when JSON);
  replay and clear-all buttons.
- API calls send the token in the `Authorization` header.

### Stack

- TypeScript for the Worker and DOs, Wrangler, deployed to a `workers.dev`
  subdomain. Durable Objects declared with a `new_sqlite_classes` migration.
- Tests with Vitest and `@cloudflare/vitest-pool-workers`, plus one manual
  end-to-end check: a signed GitHub-style webhook goes through the deployed
  Worker and the CLI client to a local server that verifies the HMAC
  signature.

## Known limitations

- Events are delivered at least once: with several forwarders, or a replay,
  the local handler can see the same event more than once.
- An event whose target was unreachable is only retried on reconnect or by
  manual replay, not on a timer.
- If the ingest URL leaks, a flood can still burn the daily request quota
  (the 500-event cap only protects storage); the fix is rotating the channel.

## Calls made without the owner (check these)

- Channels can only be created via the authenticated API; unknown channels
  return 404.
- 1 MiB body limit; 500 stored events per channel, 429 beyond.
- Sub-paths under `/c/:channel/` are forwarded to `target + path`.
- Ack on any HTTP response from the target; no ack when unreachable.
- Replay with no client connected queues the event for the next connect.
- Viewer sockets never mark events delivered.

## Left to the builder

- Router library (e.g. Hono) or hand-written routing.
- Exact SQLite schema, indexes, project layout, wrangler config, UI styling.
- WebSocket library for the client, as long as it sends the auth header.
