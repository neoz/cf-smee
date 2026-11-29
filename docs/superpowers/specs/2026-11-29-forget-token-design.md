# cf-smee: a "Forget token" button in the web UI

Date: 2026-11-29
Issue: #14

## Intent

The web UI keeps the admin token in `localStorage` and removes it only when
the server answers 401 (`public/common.js:64`). On a shared or long-lived
browser profile the token stays readable indefinitely (threat model
TM-2026-1129-CFSM, TM-09). The user needs a way to remove it.

## Goals

- A "Forget token" button in the header of the home and channel pages that
  removes `cf-smee-token` from `localStorage` and shows the token form.
- After forgetting, nothing on the page still holds or uses the token: no
  open viewer WebSocket, no forwarder token or ingest URL left in the DOM.

## Non-goals

- Switching to `sessionStorage` (a separate decision).
- Any server-side change.

## Approaches

1. **Clear and reload (chosen).** `clearToken()` then `location.reload()`.
   The page boots with no token, which already shows the token form
   (`public/home.js:76`, `public/channel.js:400`) and opens no socket.
2. **Clear in place.** `clearToken()` then `showTokenForm()`. On the channel
   page the viewer socket stays open and reconnects
   (`public/channel.js:183-240`), and the forwarder token and ingest URL stay
   in the hidden DOM, so it would also have to stop the socket and wipe the
   page. More code for the same result.

## Design

- `public/index.html` and `public/channel.html`: a
  `<button id="forget-token" type="button" class="btn">Forget token</button>`
  at the right end of `.topbar-inner`. On the channel page it sits after the
  `#status` badge.
- `public/common.js`: `setupForgetButton()` wires the click to `clearToken()`
  and `location.reload()`. The button is hidden while no token is stored,
  including after a 401 clears it in `api()`.
- `public/home.js` and `public/channel.js` call `setupForgetButton()` at
  start-up next to `setupTokenForm()`.
- `README.md`: the sentence about the token being stored in `localStorage`
  also mentions the button.

## Left to the builder

- Exact CSS for the button's placement (the home page header has no
  `margin-left: auto` element yet).

## How to verify

No DOM test setup exists for the static UI. Check in a browser that the
button removes `cf-smee-token` from `localStorage`, shows the token form and,
on the channel page, closes the viewer socket; attach screenshots to the pull
request. `npm test` and `npm run typecheck` pass.
