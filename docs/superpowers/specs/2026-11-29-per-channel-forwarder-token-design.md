# cf-smee: per-channel forwarder tokens

Date: 2026-11-29
Issue: #9

## Intent

The CLI only needs to receive one channel, but today it must hold
`ADMIN_TOKEN`, which also lists every channel, reads every stored payload,
deletes channels and events, and replays events. The developer machine is the
most exposed place the secret lives (environment, shell history, process
list). A leaked CLI token should cost one channel, not the whole system.

Why it matters: the threat model (TM-03) ranks this as one of the three main
risks of the tool. The owner also wants to be able to revoke the token of a
single channel, for example a CLI left running on a machine they no longer
trust, without rotating `ADMIN_TOKEN` and without changing any ingest URL.

## Goals

- Each channel has its own forwarder token. It opens the forwarder socket
  `/ws/:id` of that channel and nothing else.
- `/ws/:id` no longer accepts `ADMIN_TOKEN`. The CLI must use the channel's
  forwarder token.
- The owner can regenerate the token of one channel from the web UI. The old
  token stops working at once, and forwarders connected with it are
  disconnected.
- Rotating `ADMIN_TOKEN` still invalidates every forwarder token (they are
  derived from it). Ingest URLs never change.
- A forged token is rejected in the Worker, without a Durable Object request,
  exactly as a wrong token is today.

## Non-goals

- Restricting what a forwarder can do inside its own channel. It still
  receives every payload of that channel and can `ack` any of its events.
- Changing the viewer socket (`/ws/:id/view`) or the API. Both keep using
  `ADMIN_TOKEN`; the token in the viewer query string is a separate issue.
- Rate limiting failed attempts, or the channel ID tag from #8.
- A version bump or release; that is its own issue, as in #5.
- Editing the original design document
  (`2026-11-28-cf-smee-design.md`); the README is the user-facing reference.

## Anti-goals

The change fails, even if it works, if:

- a forged or malformed token costs a Durable Object request;
- a forwarder token opens anything other than its own channel's forwarder
  socket (another channel, the viewer socket, any `/api` route);
- a token or secret is stored anywhere (only the generation number is);
- regenerating leaves an already connected forwarder receiving events.

## Constraints

- Cloudflare Workers Free plan; every DO request counts against the daily
  quota.
- WebCrypto only (`crypto.subtle`); no runtime dependencies in the Worker.
- Comparisons of secret material are constant time, like `safeEqual` in
  `src/auth.ts:11-14`.
- Fail closed: a missing or short `ADMIN_TOKEN` (`src/auth.ts:22-30`) rejects
  forwarder tokens too.
- The CLI keeps reading the token from `--token` or `CF_SMEE_TOKEN`
  (`client/cf-smee.mjs:13`); only the value changes.
- Repository rules from AGENTS.md: English, no emoji, tests first,
  `npm test`, `npm run typecheck`, `cd client && npm test`.

## Approaches

1. **Signed token carrying its generation (chosen).** Token =
   `<gen>.<HMAC(ADMIN_TOKEN, channelId:gen)>`. The Worker verifies the
   signature on its own and rejects forgeries with zero DO requests; only a
   correctly signed token reaches the Channel DO, which compares `gen` with
   its current value. Costs a few extra characters and splits the check
   between Worker and DO.
2. **Signature only, checked inside the DO.** Token =
   `HMAC(ADMIN_TOKEN, channelId:gen)`. The Worker cannot know `gen`, so every
   `/ws/:id` attempt, forged or not, reaches the DO. Rejected: it adds a DO
   request per bad attempt, which worsens the quota problem in #8.
3. **Random token stored in the DO.** Revocable per channel, but stores a
   secret and needs the same DO round trip per attempt. Rejected in favour of
   a derived token.
4. **Generation kept in the Registry DO.** One more DO request per
   connection for no gain over keeping it in the channel. Rejected.

The owner picked approach 1, and chose to stop accepting `ADMIN_TOKEN` on
`/ws/:id` rather than keep it for a smooth upgrade.

## Design

### Token

- Format: `<gen>.<mac>`.
  - `gen`: the channel's forwarder generation, a decimal integer, `0` or
    without leading zeros.
  - `mac`: base64url without padding (43 characters) of
    HMAC-SHA-256, keyed with `ADMIN_TOKEN`, over the string
    `forwarder:<channelId>:<gen>`. The `forwarder:` prefix keeps these MACs
    apart from any other use of the same key (our call).
- Example: `0.kQ9x...Zt2` (about 45 characters).
- Two pure helpers in `src/auth.ts` (names are the builder's call):
  - derive the token for `(secret, channelId, gen)`;
  - verify a request for a channel: read `Authorization: Bearer <token>`
    only (never the query string), check the format, recompute the MAC,
    compare in constant time, and return `gen` or a failure.

### Generation storage

- Stored in the Channel DO's existing `meta` table under the key
  `forwarder_gen`. A missing key means `0`, so existing channels need no
  migration and their first token is `0.<mac>`.
- The DO gets two methods:
  - read the current generation (for the API);
  - rotate: increment the generation, close every socket tagged
    `forwarder` with close code `4001` and reason `token rotated` (our
    call), and return the new generation.
- Both return "not found" for a channel without schema, like the existing
  entry points (`src/channel.ts:197-205`).

### Forwarder socket

In `handleSocket` (`src/index.ts:85-95`):

- Viewer (`/ws/:id/view`): unchanged, `isAuthorized` with `allowQuery`.
- Forwarder (`/ws/:id`): verify the forwarder token in the Worker. On
  failure, `401` without calling the DO. On success, call the DO with the
  role and the generation, for example `https://do/ws?role=forwarder&gen=3`.
- The DO's `fetch` (`src/channel.ts:51-61`) rejects a forwarder whose `gen`
  differs from the current one with `401`, and accepts it otherwise. The
  Worker returns the DO's response as it is.

### API

Two routes behind `isAuthorized` (`ADMIN_TOKEN`), handled in `handleApi`
after the existing channel existence check (`src/index.ts:137`):

| Method & path | Response |
| --- | --- |
| `GET /api/channels/:id/forwarder-token` | `{ "token": "<gen>.<mac>" }` |
| `POST /api/channels/:id/forwarder-token/rotate` | `{ "token": "<new token>" }` |

Unknown channel: `404`. Other methods on these paths: `405`, like the events
route. `GET /api/channels` and `POST /api/channels` stay unchanged (the list
is built from the Registry and does not know the generation).

### Web UI

In the "Run the client" section of the channel page
(`public/channel.html:42-48`, filled by `public/channel.js:388`):

```
Run the client on your machine
  Set CF_SMEE_TOKEN to this channel's token:
  [ 0.kQ9x...Zt2 ]  [Copy]  [Regenerate]
  node client/cf-smee.mjs --url wss://.../ws/<id> --target http://localhost:3000   [Copy]
```

- The token is loaded with `GET /api/channels/:id/forwarder-token` during
  `init()`.
- Regenerate asks for confirmation ("Connected clients will be
  disconnected and must use the new token."), then calls the rotate route and
  shows the new token.
- The `command` line is unchanged, so no shell-specific syntax is needed.
- All text goes through `el()`/textContent; no change to the CSP.

### CLI

- No change to how the token is read.
- When the server answers the upgrade with `401`, the CLI prints
  `token rejected (401): copy this channel's token from the web UI into CF_SMEE_TOKEN`
  and exits with code 1 instead of reconnecting forever (our call). Other
  failures keep the current backoff. A rotation closes the socket with
  `4001`; the reconnect then gets `401` and the CLI exits with that message.
- The decision is a pure function in `client/forward.mjs` so it can be unit
  tested (`cf-smee.mjs` connects at top level).

### README

- Step 3 (run the client): use the channel's token from the web UI instead
  of `ADMIN_TOKEN`, in both the shell and PowerShell examples.
- Security notes: the CLI holds a token scoped to one channel; regenerate it
  from the channel page if it leaks; rotating `ADMIN_TOKEN` invalidates all
  of them.
- API table: the two new routes; `/ws/:id` takes the forwarder token.
- Upgrade note: after deploying, CLIs that use `ADMIN_TOKEN` get `401` and
  must switch to the channel token.

## Tests

Worker (`test/worker.test.ts`), written first and failing:

- The channel's token opens `/ws/:id` (101).
- `ADMIN_TOKEN` on `/ws/:id` is rejected (401); update the existing
  forwarder test that uses it (`test/worker.test.ts:175`).
- The token of channel A on `/ws/<B>` is rejected; so is a tampered MAC, a
  malformed token, and the token passed as `?token=`.
- The forwarder token is rejected on `/ws/:id/view` and on `/api/channels`.
- `GET /api/channels/:id/forwarder-token` without `ADMIN_TOKEN` is 401; for an
  unknown channel it is 404.
- After rotate: the old token is rejected, the new one is accepted, and a
  forwarder socket opened before the rotation is closed with `4001`.
- A channel with no `forwarder_gen` key gets generation `0`.

Tests that open forwarder sockets on the DO directly must pass the
generation once the DO checks it: the `open()` helper in
`test/sockets.test.ts:9-15` and `test/channel.test.ts:184`.

Unit (`test/unit.test.ts`): token derivation is stable for the same input and
differs for another channel or generation; verification fails closed with a
weak or missing `ADMIN_TOKEN`.

Client (`client/forward.test.mjs`): the 401 decision function.

Web UI: static pages with no DOM test setup; verify manually in a browser
(token shown, copy, regenerate with confirmation, old CLI disconnected) and
attach screenshots to the pull request.

## Left to the builder

- Names of helpers, DO methods, and the exact error strings, apart from the
  CLI message above.
- How the Worker passes the generation to the DO (query parameter or
  header).
- Layout and styling of the token row, within the sketch above.
