# cf-smee: clear the channel status badge when a 401 stops the page

Date: 2026-11-30
Issue: #21

## Intent

On the channel page, when the token is rejected while the viewer socket is
reconnecting, the token form appears but the top bar keeps showing
"Reconnecting" (or "Live"). The page claims to be connected or connecting
after it has stopped for good. Cosmetic, but misleading; no data is exposed.

## Root cause

`loadEvents()` stops the page on a 401 (`public/channel.js:290-294`) by
setting `stopped = true`, without `setStatus(null)`. The other two stop paths,
"Channel not found" (`:288`) and "Channel deleted" (`:344`), go through
`showMessage()`, which clears the badge (`:32`). The badge was set just
before by the socket's close handler (`setStatus("reconnecting")`, `:360`) or
open handler (`setStatus("live")`, `:311`).

Sequence: the socket drops, the badge turns "Reconnecting", the retry fails to
upgrade, the close handler calls `loadEvents()` (`:354`), which gets 401; the
token form shows and the badge stays. Real trigger: `ADMIN_TOKEN` rotated with
`wrangler secret put` while a channel page is open.

## Goals

- After a 401 stops the channel page, no status badge is shown.

## Non-goals

- The 401 paths from Replay, Clear all, Regenerate and selecting an event,
  which leave the socket running (#22).
- Any change to `public/common.js` or the home page.

## Approaches

1. **`setStatus(null)` in the 401 branch of `loadEvents()` (chosen).** One
   line, the same thing the other stop paths already do.
2. **Hide `#status` in `showTokenForm()`.** Covers every 401 path, but the
   home page has no `#status`, and on the #22 paths the socket is still open:
   when it later drops, `setStatus("reconnecting")` shows the badge again.
   That belongs to #22.

## Design

- `public/channel.js`: in the 401 branch of `loadEvents()`, call
  `setStatus(null)` next to `stopped = true`.

## Testing

- New `test/ui/channel.test.mjs`, run by `npm test` through
  `node --test "test/ui/*.test.mjs"`. It loads `public/common.js` and
  `public/channel.js` into a `node:vm` context with fake `document`,
  `localStorage`, `location`, `fetch`, `WebSocket` and timers, and replays the
  sequence above: the socket opens (badge "Live"), drops (badge
  "Reconnecting"), the retry fails to upgrade, and `GET .../events` answers
  401. It asserts that `#status` is hidden and the token form is shown.
- The fake browser globals shared with `test/ui/common.test.mjs` move into a
  helper module in `test/ui/` (implementer's call on the exact shape).
- `npm test` and `npm run typecheck` pass.
