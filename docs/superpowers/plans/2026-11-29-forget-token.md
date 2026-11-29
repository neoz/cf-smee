# Forget Token Button Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a "Forget token" button to the header of the home and channel pages that removes the admin token from `localStorage` and returns the page to the token form.

**Architecture:** The button is static HTML in both pages. A shared helper in `public/common.js` wires it to `clearToken()` followed by `location.reload()`; the reloaded page has no token and takes the existing no-token path (token form, no socket, no data in the DOM). `showTokenForm()` hides the button, which covers both the no-token start-up and a 401.

**Tech Stack:** Static HTML/CSS/JS in `public/` served as Worker assets; Vitest with `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-11-29-forget-token-design.md`

## Global Constraints

- Button markup, identical on both pages: `<button id="forget-token" type="button" class="btn topbar-forget">Forget token</button>`, last child of `.topbar-inner`.
- Storage stays `localStorage` under the key `cf-smee-token`; no server-side change.
- Text goes through `textContent` only; no inline scripts or styles (the CSP in `public/_headers` forbids them).
- English everywhere, no emoji, no attribution lines; commit messages imperative and ending with `Refs #14`.
- Before each commit: `npm test` and `npm run typecheck`.

## Review Focus

- Channel page with a live viewer socket: after clicking, the socket must be gone and must not reconnect (manual check in Step 6: Network tab shows the `/view` socket closed, no new one).
- Channel page header with the `Live` / `Reconnecting` badge visible: the badge sits directly left of the button, both at the right end, not split across the bar (manual check in Step 6, CSS rule in Step 4).
- A 401 (token rotated on the server): the token form appears and the button is hidden, since there is nothing left to forget (manual check in Step 6 with a wrong token in `localStorage`).
- First visit with no token: the button is not shown on the token form (manual check in Step 6).
- Narrow screens (about 400px): the channel page header with crumb, badge and button does not overflow (manual check in Step 6).

---

### Task 1: Forget token button

**Files:**
- Modify: `public/index.html:11-16`, `public/channel.html:54-62` (header), `public/common.js` (`showTokenForm`, new `setupForgetButton`), `public/home.js:75`, `public/channel.js:400` (call next to `setupTokenForm()`), `public/style.css:42` (top bar section), `README.md:64`
- Test: `test/worker.test.ts` (`channel page` describe block)

**Interfaces:**
- Consumes: `clearToken(): void` and `showTokenForm(rejected?: boolean): void` from `public/common.js`.
- Produces: `setupForgetButton(): void` in `public/common.js`.

- [ ] **Step 1: Write the failing test**

In the `channel page` describe block of `test/worker.test.ts`:

```ts
it("puts a Forget token button in the header of both pages", async () => {
  const ch = await createChannel();
  for (const path of ["/", `/ui/${ch.viewId}`]) {
    const html = await (await SELF.fetch(`https://example.com${path}`)).text();
    expect(html, path).toContain('<button id="forget-token" type="button" class="btn topbar-forget">Forget token</button>');
  }
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `npx vitest run test/worker.test.ts -t "Forget token"`
Expected: FAIL, the HTML does not contain the button.

- [ ] **Step 3: Add the button to both headers**

Insert the button from Global Constraints as the last child of `.topbar-inner` in `public/index.html` and `public/channel.html` (on the channel page, after `#status`).

- [ ] **Step 4: Style and wire it**

- `public/style.css`, top bar section: `.topbar-forget { margin-left: auto; flex: none; }` and `.status:not(.hidden) + .topbar-forget { margin-left: 0; }`, so the button sits at the right end and a visible status badge keeps its own `margin-left: auto` directly to its left.
- `public/common.js`: `showTokenForm()` also adds `hidden` to `#forget-token`. New `setupForgetButton()` adds a click listener that calls `clearToken()` then `location.reload()`.
- `public/home.js` and `public/channel.js`: call `setupForgetButton()` right after `setupTokenForm()`.
- `README.md:64`: after "it is stored in this browser's `localStorage`", add that "Forget token" in the page header removes it.

- [ ] **Step 5: Run the checks**

Run: `npm test` and `npm run typecheck`
Expected: all tests pass, including the new one; no type errors.

- [ ] **Step 6: Check in a browser**

Run `npm run dev` (needs `.dev.vars` with `ADMIN_TOKEN`), then:
- Home page with a token: button at the right of the header. Click: page reloads to the token form, button hidden, `cf-smee-token` gone from `localStorage` (DevTools > Application).
- Channel page with the `Live` badge: badge directly left of the button. Click: same result, and the `/view` WebSocket is closed with no reconnect (DevTools > Network > WS).
- Set `cf-smee-token` to a wrong value and reload: rejection message, button hidden.
- Viewport about 400px wide: the channel header does not overflow.
- Take screenshots of the header with the button and of the token form after clicking, for the pull request.

- [ ] **Step 7: Commit**

```bash
git add public/index.html public/channel.html public/common.js public/home.js public/channel.js public/style.css README.md test/worker.test.ts
git commit -m "Add a Forget token button to the web UI header

Refs #14"
```
