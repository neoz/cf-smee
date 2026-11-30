# cf-smee: reload the page when the admin token is rejected

Date: 2026-11-30
Issue: #22

## Intent

On the channel page, a 401 from Replay, Clear all, Regenerate or selecting an
event shows the token form but leaves the viewer WebSocket open: webhooks keep
arriving into the hidden page, and the forwarder token, ingest URL and event
list stay in the DOM behind the form. After #14 this is rare (removing the
token in any tab reloads every tab), so this is defence in depth. The rule
from #14 applies: once the page has no valid token, it holds nothing that was
fetched with one.

## Current behaviour

- `public/common.js:81-83`: on a 401, `api()` clears the token and calls
  `showTokenForm(true)`, nothing else.
- `public/channel.js` stops its viewer only in the 401 branch of
  `loadEvents()` (`:290-294`). The callers at `:213` (Replay), `:261`
  (selecting an event), `:369` (Clear all) and `:386` (Regenerate) do not.
- Entering a token on the form already reloads the page
  (`setupTokenForm()`), so after a 401 the page is reloaded anyway; reloading
  at the 401 itself loses nothing.

## Goals

- After any 401 from `api()`, on either page, the page is reloaded: no viewer
  socket, no status badge, no channel data left in the DOM.
- The reloaded page still says the token was rejected.

## Non-goals

- Server changes, or switching the token from `localStorage` to
  `sessionStorage`.
- Removing the 401 handling already in `public/channel.js` and
  `public/home.js`: it keeps the page quiet (no reconnect attempt, no error
  text) until the reload takes over.

## Approaches

1. **Reload on every 401 in `api()` (chosen).** One place covers every caller
   on both pages, now and later, and also clears the DOM. Needs a one-shot
   flag to keep the "That token was rejected" message across the reload.
2. **Stop the viewer on any 401 in `public/channel.js`** (a wrapper around
   `api()` that sets `stopped`, closes the socket and clears the badge).
   Local to one file, but the forwarder token and events stay in the hidden
   DOM.
3. **Stop the viewer at each of the four call sites** (the issue's first
   proposal). Same result as 2, and a future caller can forget it.

## Design

- `public/common.js`:
  - `api()`: on a 401, `clearToken()`, set the rejected flag, then
    `location.reload()`; it still returns the response, so callers' existing
    `status !== 401` checks keep working until the page unloads. It no longer
    calls `showTokenForm()`.
  - The rejected flag is `sessionStorage` key `cf-smee-token-rejected`, with
    the same try/catch as the token helpers. If `sessionStorage` is
    unavailable the page still reloads, just without the message.
  - `showTokenForm()` takes no argument: it shows the rejection message when
    the flag is set and clears the flag.
  - Submitting the token form also clears the flag, so a stale flag never
    shows "rejected" for a token that was not.
- No reload loop: a page with no token makes no API call, so it cannot get
  another 401.
- Removing the token fires the `storage` listener from #14 in other tabs,
  which reload too (without the message, which is right: their token was not
  rejected, it was removed).

## Testing

- `test/ui/fake-browser.mjs` gains a `sessionStorage` fake.
- `test/ui/common.test.mjs`: a 401 from `api()` removes the token, sets the
  flag and reloads; the token form shows the rejection message when the flag
  is set and clears it; it hides the message when the flag is not set;
  submitting the form clears the flag.
- `test/ui/channel.test.mjs`: a 401 from Replay, selecting an event, Clear all
  and Regenerate each reloads the page. The #21 tests change from "the token
  form is shown" to "the page reloads", and keep "the badge is hidden" and "no
  reconnect".
- `npm test` and `npm run typecheck` pass.
