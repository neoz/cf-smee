# cf-smee

A private, self-hosted webhook relay in the spirit of [smee.io](https://smee.io), running entirely on the Cloudflare Workers **free plan**.

External services (GitHub, Stripe, ...) send webhooks to a public URL on your Worker. The Worker stores each request for 24 hours and pushes it in real time to a small CLI on your machine, which replays it against your local server. Unlike smee.io, payloads are only readable with your secret token, and the request body is forwarded **byte for byte**, so signature checks (`x-hub-signature-256`, `stripe-signature`, ...) pass on localhost.

```
Provider --POST /c/<channel>--> Worker --> Channel Durable Object (SQLite, 24h)
                                                 |  hibernatable WebSocket
                                                 v
                              node client/cf-smee.mjs --> http://localhost:3000
```

## Features

- One public ingest URL per channel; create as many channels as you like (for example one per project).
- 24-hour retention. If the client is offline when a webhook arrives, the client receives it on its next connection (catch-up).
- The client acknowledges each event. An event is marked delivered only after your local server has responded.
- Web UI for listing channels, browsing the last 24 hours of events, inspecting headers and body, replaying an event, and clearing a channel.
- Idle connections cost almost nothing, because the Durable Object sleeps between events (WebSocket Hibernation API).

## Requirements

- A Cloudflare account (the free plan is enough).
- Node.js 20 or newer.

## Deploy

1. Install dependencies:

   ```sh
   npm install
   ```

2. Log in to Cloudflare:

   ```sh
   npx wrangler login
   ```

3. Deploy the Worker:

   ```sh
   npm run deploy
   ```

   On the first deploy Wrangler may ask you to register a `workers.dev` subdomain. When it finishes, it prints the URL, for example `https://cf-smee.<your-subdomain>.workers.dev`.

4. Set the admin token. It must be **at least 16 characters**; a long random value is recommended:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   npx wrangler secret put ADMIN_TOKEN
   ```

   Paste the generated value when prompted and keep it somewhere safe; you need it for the web UI and the client. Until the secret is set, or if it is shorter than 16 characters, every authenticated request is rejected with 401 and the Worker logs an error.

To update later, run `npm run deploy` again. The secret is kept.

## Usage

### 1. Create a channel

Open `https://cf-smee.<your-subdomain>.workers.dev/` in a browser, enter the admin token (it is stored in this browser's `localStorage`; "Forget token" in the page header removes it), and click "Create channel".

Or use the API:

```sh
curl -X POST https://cf-smee.<your-subdomain>.workers.dev/api/channels \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"label":"my-project"}'
```

The response contains:

- `ingestUrl`: the public URL to give to the webhook provider, `https://.../c/<channel>`.
- `wsUrl`: the URL the client connects to, `wss://.../ws/<channel>`.
- `command`: a ready-to-run client command.
- `viewId`: the id in the channel page address, `https://.../ui/<viewId>`.

### 2. Point the provider at the ingest URL

Use `ingestUrl` as the webhook URL in GitHub, Stripe, and so on. It does not contain the token, and it can only be used to send webhooks, not to read them.

Sub-paths are kept. A webhook sent to `https://.../c/<channel>/github` is forwarded to `<target>/github`, so one channel can feed several local endpoints.

### 3. Run the client

```sh
cd client
npm install        # first time only
cd ..
```

Then, on macOS or Linux:

```sh
CF_SMEE_TOKEN=<channel token> node client/cf-smee.mjs \
  --url wss://cf-smee.<your-subdomain>.workers.dev/ws/<channel> \
  --target http://localhost:3000
```

On Windows (PowerShell):

```powershell
$env:CF_SMEE_TOKEN = "<channel token>"
node client/cf-smee.mjs --url wss://cf-smee.<your-subdomain>.workers.dev/ws/<channel> --target http://localhost:3000
```

Copy the channel token from the channel page, under "Run the client on your machine". If you created the channel with curl, `GET /api/channels/<channel>/forwarder-token` (with `Authorization: Bearer <ADMIN_TOKEN>`) returns it as `{"token": "..."}`. It only opens this channel's forwarder socket; the admin token is rejected there. You can also pass `--token <channel token>` instead of the environment variable, but it then shows up in your shell history and process list.

The client:

- forwards each event with its original method, headers, query string, and exact body bytes, and logs one line per event, for example `2026-11-28T10:00:00.000Z POST /github -> 200`;
- acknowledges an event once the target answers with any HTTP status, including 4xx and 5xx. If the target is unreachable, the event stays undelivered and is sent again on the next connection, or when you replay it;
- reconnects automatically with backoff (1 s, growing to 30 s), and reconnects if the connection goes silent for 70 s;
- receives everything it missed while offline when it reconnects.

### 4. Inspect and replay

Click the channel on the home page. Its page is at `https://.../ui/<viewId>`, an address that does not contain the channel ID. Events appear live. Click one to see method, path, query, headers, and body. **Replay** sends it again to the connected client; if no client is connected, the event is queued and delivered on the next connection. **Clear all** deletes the channel's events.

### Upgrading

Clients no longer authenticate to `/ws/:id` with `ADMIN_TOKEN`. After deploying this version, pull the client checkout too, and set `CF_SMEE_TOKEN` to the channel token from the channel page (it now shows the token with Copy and Regenerate buttons). A client from an older version keeps retrying and logs `disconnected (Unexpected server response: 401)`; the updated client exits with `token rejected (401)`. Ingest URLs do not change.

The channel page moved from `/c/<channel>` to `/ui/<viewId>`. Old bookmarks of `/c/<channel>` now return `405`; open the channel from the home page and bookmark the new address. Existing browser history and bookmarks still contain the old address, which is the ingest URL, so delete them if they may be shared or synced.

## Local development

```sh
printf 'ADMIN_TOKEN=dev-token-0123456789\n' > .dev.vars   # gitignored; at least 16 characters
npm run dev                                              # http://localhost:8787
```

Point the client at `ws://localhost:8787/ws/<channel>`.

Tests and type checks:

```sh
npm test               # Worker, Durable Object and web UI script tests (no ports used)
npm run typecheck
cd client && npm test  # client tests
```

If port 8787 stays busy after a dev session, a `wrangler dev` process is still running. Stopping only `workerd.exe` is not enough, because Wrangler starts it again. On Windows, stop the whole process tree:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -match 'wrangler' | ForEach-Object { taskkill /PID $_.ProcessId /T /F }
```

## Limits

| Limit | Value |
|---|---|
| Retention | 24 hours |
| Max body size | 1 MiB (larger requests get 413) |
| Max stored events per channel | 500 (further webhooks get 429 until old ones expire; stored events are never evicted) |

The Cloudflare free plan allows 100,000 Worker requests and 100,000 Durable Object requests per day. Each webhook uses about one of each.

## Security notes

- Anyone who knows an ingest URL can **send** webhooks to that channel, but nothing can be **read** without the admin token. Channel IDs are random (128 bits), and requests to unknown channels return 404 without creating any storage.
- The client holds a token that only opens its own channel's forwarder socket, so a leaked client token exposes one channel, not the admin API. If it leaks, click "Regenerate" on the channel page: connected clients are disconnected and must use the new token. Rotating `ADMIN_TOKEN` invalidates every channel token. Ingest URLs never change.
- If an ingest URL leaks, create a new channel, update the provider, and delete the old channel.
- Each event records who sent it: the sender IP, country and network (ASN and organization), as Cloudflare saw them. They are kept for 24 hours with the event, shown on the channel page and in the API, and never forwarded to your local target. Use them to tell a real provider (for example `GitHub, Inc.`) from someone else who knows the ingest URL.
- The channel page address (`/ui/<viewId>`) does not contain the channel ID, so sharing, bookmarking, or syncing it does not reveal the ingest URL. The page itself still shows the ingest URL, so a screenshot of it does. Rotating `ADMIN_TOKEN` changes every page address.
- The browser cannot send headers on a WebSocket, so the web UI passes the token as `?token=` on the viewer socket only. That URL can appear in your own Worker logs if you enable logging. Every other route requires `Authorization: Bearer`.
- HTML pages are served with a strict Content-Security-Policy.

## Known limitations

- Delivery is at least once. With several clients connected, or after a replay, your local handler can receive the same event more than once.
- An event whose target was unreachable is retried only on reconnect or by manual replay, not on a timer.
- Anyone who knows the Worker hostname can use up the free plan's daily quota of 100,000 Worker requests by sending requests to any path the Worker handles, such as `/c/<id>` with a made-up ID, `/api/...` without a token, or any path that is not a static file. The service then stops for every channel until 00:00 UTC. Nothing inside the Worker can prevent this, because every request that reaches it counts, even one it rejects. To mitigate, serve the Worker from a custom domain and add a WAF rate limiting rule for the whole hostname, or move to Workers Paid.

## API reference

Every `/api` route requires `Authorization: Bearer <ADMIN_TOKEN>`.

| Method and path | Purpose |
|---|---|
| `GET /api/channels` | List channels |
| `POST /api/channels` | Create a channel. Body `{"label": "..."}` (optional) |
| `DELETE /api/channels/:id` | Delete a channel and its events |
| `GET /api/channels/:id/events` | List events from the last 24 hours. Each event has `sender`: `{"ip", "country", "asn", "organization"}` (unknown fields are `null`), or `null` when nothing is known |
| `GET /api/channels/:id/events/:eventId` | Get one event, including headers, body and `sender` |
| `POST /api/channels/:id/events/:eventId/replay` | Replay an event. Returns `{"result": "sent"}` or `{"result": "queued"}` |
| `DELETE /api/channels/:id/events` | Clear all events |
| `GET /api/channels/:id/forwarder-token` | Get the channel's forwarder token, `{"token": "..."}` |
| `POST /api/channels/:id/forwarder-token/rotate` | Issue a new forwarder token and disconnect connected clients. Returns `{"token": "..."}` |
| any method except GET on `/c/:id[/...]` | Public ingest. GET returns 405 |
| `GET /ui/:viewId` | Web UI channel page (`viewId` comes from the channel object) |
| `GET /ws/:id` | Client (forwarder) WebSocket. Requires the channel's forwarder token as `Authorization: Bearer` (not `ADMIN_TOKEN`) |
| `GET /ws/:id/view?token=...` | Web UI (viewer) WebSocket |

Design notes: `docs/superpowers/specs/2026-11-28-cf-smee-design.md`.
