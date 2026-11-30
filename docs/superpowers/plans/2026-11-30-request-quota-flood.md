# Document the Request Quota Flood Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Correct the README so it states that anyone who knows the Worker hostname can use up the daily request quota, and record on issue #8 why the HMAC fix is not made.

**Architecture:** Documentation only. One README bullet is replaced; no code, ID format or ingest URL changes.

**Tech Stack:** Markdown, `gh` CLI, npm (vitest, tsc).

**Spec:** `docs/superpowers/specs/2026-11-30-request-quota-flood-design.md`

## Global Constraints

- Everything in the repository, the issue comment and the pull request is in English; no emoji; no attribution lines.
- Branch `fix/8-document-request-quota-flood` (already created from `master`, design committed as `925d581`).
- Commit messages end with `Refs #8`; the pull request into `master` ends with `Closes #8`.
- Do not merge the pull request.

## Review Focus

- The README diff touches only the one "Known limitations" bullet; "Ingest URLs never change" and the "Security notes" text stay as they are.
- The new bullet's numbers match the "Limits" section (100,000 Worker requests per day, reset at 00:00 UTC).

---

### Task 1: Replace the README bullet, explain on the issue, open the pull request

**Files:**
- Modify: `README.md:177` (last bullet of "## Known limitations")

**Interfaces:**
- Consumes: nothing.
- Produces: nothing other tasks use.

- [ ] **Step 1: Replace the bullet**

Replace exactly this line:

```
- A flood of webhooks to a leaked ingest URL can still use up the daily request quota. The 500-event cap protects storage, not requests.
```

with exactly this line:

```
- Anyone who knows the Worker hostname can use up the free plan's daily quota of 100,000 Worker requests by sending requests to any path the Worker handles, such as `/c/<id>` with a made-up ID, `/api/...` without a token, or any path that is not a static file. The service then stops for every channel until 00:00 UTC. Nothing inside the Worker can prevent this, because every request that reaches it counts, even one it rejects. To mitigate, serve the Worker from a custom domain and add a WAF rate limiting rule for the whole hostname, or move to Workers Paid.
```

- [ ] **Step 2: Check the diff**

Run: `git diff --stat`
Expected: `README.md | 2 +-` and nothing else.

- [ ] **Step 3: Run the checks**

Run: `npm test` then `npm run typecheck`
Expected: both exit 0 (no code changed).

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "Document that anyone can use up the daily request quota" -m "Refs #8"
```

- [ ] **Step 5: Comment on issue #8**

Run `gh issue comment 8 --body "<body>"` with a body that says, in this order:
- The HMAC fix is not made: the Free plan allows 100,000 Worker requests per day, the same as DO requests, and every request to `/c/<id>` (or to `/api/*`, `/ws/*`, `/ui/*` or any non-static path) still invokes the Worker, so the same 100,000 requests from one client still stop the service (error 1027).
- DO duration is not the tighter limit: a made-up ID returns `not_found` and the object is then idle and eligible for hibernation, which is not billed.
- `/c/:id` is the only anonymous route that reaches a DO (`/ws/:id` and `/api` authenticate first, `/ui` reads only assets), but that bounds the DO side only.
- The fix would also change the ID format and break ingest URLs registered with providers.
- Real mitigations are a custom domain with a WAF rate limiting rule for the whole hostname, or Workers Paid; the README now says so. Link the design doc path.

- [ ] **Step 6: Push and open the pull request**

```bash
git push -u origin fix/8-document-request-quota-flood
gh pr create --head fix/8-document-request-quota-flood --base master \
  --title "Document that anyone can use up the daily request quota" \
  --body "<summary of the README change and why the HMAC fix was dropped; testing: npm test and npm run typecheck pass, docs-only change; Closes #8>"
```

Expected: `gh` prints the pull request URL.
