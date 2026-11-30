# cf-smee: document that anyone can use up the request quota

Date: 2026-11-30
Issue: #8

## Intent

Issue #8 reports that requests to made-up channel IDs reach the Channel Durable
Object, so an anonymous attacker can use up the Free plan's 100,000 daily DO
requests and stop the service until 00:00 UTC. It proposes self-authenticating
channel IDs (random bytes plus a truncated HMAC tag) so the Worker rejects
made-up IDs without calling a DO.

That fix does not raise the attacker's cost, so it is not worth its price. The
real limitation is that the README understates the risk. This change corrects
the README and explains the decision on the issue.

## Findings

- The Free plan allows 100,000 Worker requests per day, the same as DO
  requests. Every request to `/c/<id>` still invokes the Worker
  (`wrangler.jsonc` `run_worker_first`), and so does every request to
  `/api/*`, `/ws/*`, `/ui/*` or any path that is not a static file, even when
  it is rejected with 401 or 404. So after the proposed fix the same
  100,000 requests from one client still stop the service, this time with
  error 1027 from the Worker limit.
- DO duration (13,000 GB-s per day) is not the tighter limit: a made-up ID runs
  `exists()` (`src/channel.ts:263`), returns `not_found` and is then idle and
  eligible for hibernation, which Cloudflare does not bill.
- `/c/:id` is the only anonymous route that reaches a DO: `/ws/:id` checks the
  forwarder token or admin token first (`src/index.ts:97`, `src/index.ts:100`),
  `/api` checks the admin token (`src/index.ts:106`), and `/ui` only reads
  ASSETS. This bounds the DO side only; the Worker quota can be used up
  through any of these routes.
- The deployment runs on `workers.dev` without a custom domain, so a WAF rate
  limiting rule is not available today.

## Goals

- The README states that anyone who knows the Worker hostname can use up the
  daily Worker request quota with requests to any path the Worker handles,
  that nothing inside the Worker prevents it, and how to mitigate it.
- Issue #8 records why the HMAC fix was not made.

## Non-goals

- Any change to code, channel ID format or ingest URLs ("Ingest URLs never
  change" in the README stays true).
- Setting up a custom domain, a WAF rule or a paid plan.

## Approaches

- **Self-authenticating IDs with an HMAC tag** (the issue's proposal): stops DO
  calls for made-up IDs, but each request still costs one Worker request
  against an equal limit. It needs a new ID format, a key, and a decision on
  existing 22-character IDs, which either breaks every ingest URL registered
  with providers or keeps the hole open for them. Rejected: high cost, no gain.
- **A per-isolate cache of known channel IDs**: no ID change, but the Worker
  request is still consumed. Rejected for the same reason.
- **Correct the README and close the issue with an explanation** (chosen):
  matches what can actually be done on `workers.dev`.

## Change

1. In `README.md`, "Known limitations", replace the bullet
   "A flood of webhooks to a leaked ingest URL can still use up the daily
   request quota. The 500-event cap protects storage, not requests." with:

   > Anyone who knows the Worker hostname can use up the free plan's daily
   > quota of 100,000 Worker requests by sending requests to any path the
   > Worker handles, such as `/c/<id>` with a made-up ID, `/api/...` without a
   > token, or any path that is not a static file. The service then stops for
   > every channel until 00:00 UTC. Nothing inside the Worker can prevent
   > this, because every request that reaches it counts, even one it rejects.
   > To mitigate, serve the Worker from a custom domain and add a WAF rate
   > limiting rule for the whole hostname, or move to Workers Paid.

2. Comment on #8 with the findings above and that the HMAC fix is not made.
3. Branch `fix/8-document-request-quota-flood`, commit ending `Refs #8`, pull
   request into `master` ending `Closes #8`.

## How to verify

- `npm test` and `npm run typecheck` pass (no code changes).
- The README diff touches only that one bullet.
