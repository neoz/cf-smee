# cf-smee: a channel page URL that does not reveal the ingest URL

Date: 2026-11-29
Issue: #11

## Intent

The channel page is served at `GET /c/:id`, the same URL as ingest. Opening
the page, sharing its link, browser history and sync all expose the ingest
URL, which lets anyone send requests into the local app (#7) and fill the
channel. The owner uses one channel for many providers, so rotating a leaked
channel is costly; the ingest URL must stay unchanged.

## Goals

- The page URL contains nothing from which the ingest URL can be derived.
- Ingest URLs stay exactly as they are.
- No new storage.

## Non-goals

- Hiding the ingest URL on the page itself: the page still shows it with a
  copy button, so a screenshot of the page still reveals it.
- Changing the channel ID format (#8 decides that separately).
- Keeping old `/c/:id` page bookmarks working.

## Approaches

1. **Derived `viewId` in the page URL (chosen).** `/ui/<viewId>`, where
   `viewId` is a one-way HMAC of the channel ID. No storage; rotating
   `ADMIN_TOKEN` breaks page bookmarks.
2. **Random `viewId` stored in the Registry.** Bookmarks survive a token
   rotation, at the cost of a Registry column, a backfill for existing
   channels, and more code.
3. **No identifier in the URL** (`/channel`, selection kept in
   `sessionStorage`). Simplest, but no bookmarks, no links, and a new tab
   does not know the channel.

Dropped: the ID after `#` (`/ui#<id>`), which still sits in the address bar
and history. Putting a secret into the ingest URL instead would change every
ingest URL, which the owner wants to avoid.

## Design

- **viewId:** base64url without padding of the first 16 bytes of
  HMAC-SHA-256 keyed with `ADMIN_TOKEN` over `view:<channelId>`; 22
  characters, the same shape as a channel ID (`^[A-Za-z0-9_-]{22}$`). The
  `view:` prefix separates it from the `forwarder:` tokens of #9. Helper in
  `src/auth.ts` next to `forwarderToken`.
- **Page route:** `GET /ui/:viewId` returns `channel.html` through
  `env.ASSETS` when `viewId` has the right shape, without auth, like the
  current page; otherwise 404. Add `/ui/*` to `run_worker_first` in
  `wrangler.jsonc`. The CSP from `public/_headers` still applies.
- **`GET /c/:id`:** returns `405` (ingest accepts every method except GET).
  No redirect, so the browser does not keep visiting `/c/` URLs.
- **API:** each channel view (`GET /api/channels`, `POST /api/channels`)
  gains `viewId`. `channelView` becomes async.
- **UI:** the home page links to `/ui/<viewId>`. The channel page reads
  `viewId` from the address bar, loads the channel list, picks the channel
  whose `viewId` matches, and uses its real ID for the API and the viewer
  socket. Unknown `viewId`: the existing "Channel not found" message.
- **README:** step 4 path, API table (`GET /ui/:viewId`; GET on `/c/:id` is
  405), one security note that page links do not reveal the ingest URL but
  rotating `ADMIN_TOKEN` changes them.

## Tests

- Unit: the `viewId` helper is stable, 22 characters, differs per channel,
  and is not the channel ID (pin one vector).
- Worker: `GET /ui/<viewId>` serves the page with the CSP headers (move the
  two `channel page` tests from `/c/:id`); a malformed `viewId` is 404;
  `GET /c/:id` is 405 and POST still ingests; channel views include the
  right `viewId`.
- UI (static, no DOM tests): check by hand that the home link opens the page
  and the page loads its events; screenshots in the pull request.

## Left to the builder

Helper names, and the exact 404/405 error bodies (follow the existing
`error()` JSON).
