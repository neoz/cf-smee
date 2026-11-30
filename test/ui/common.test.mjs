// Tests for public/common.js, run in a vm context with fake browser globals.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertFakesCovered, loadPage, REJECTED_KEY, TOKEN_KEY } from "./fake-browser.mjs";

afterEach(assertFakesCovered);

test("Forget token removes the stored token and reloads the page", () => {
  const page = loadPage({ token: "admin-token-0123456789" });
  page.run("setupForgetButton()");
  page.element("forget-token").click();
  assert.equal(page.store.has(TOKEN_KEY), false);
  assert.equal(page.reloads, 1);
});

test("the token form hides the Forget token button", () => {
  const page = loadPage();
  page.run("showTokenForm()");
  assert.equal(page.element("forget-token").classList.contains("hidden"), true);
  assert.equal(page.element("token-form").classList.contains("hidden"), false);
});

test("a page restored from the back/forward cache reloads only when the token is gone", () => {
  const signedOut = loadPage();
  signedOut.run("setupForgetButton()");
  signedOut.dispatch("pageshow", { persisted: false });
  assert.equal(signedOut.reloads, 0);
  signedOut.dispatch("pageshow", { persisted: true });
  assert.equal(signedOut.reloads, 1);

  const signedIn = loadPage({ token: "admin-token-0123456789" });
  signedIn.run("setupForgetButton()");
  signedIn.dispatch("pageshow", { persisted: true });
  assert.equal(signedIn.reloads, 0);
});

test("forgetting the token in another tab reloads this page", () => {
  const page = loadPage({ token: "admin-token-0123456789" });
  page.run("setupForgetButton()");
  page.store.delete(TOKEN_KEY);
  page.dispatch("storage", { key: TOKEN_KEY, oldValue: "admin-token-0123456789", newValue: null });
  assert.equal(page.reloads, 1);
});

test("clearing all storage in another tab reloads this page", () => {
  const page = loadPage({ token: "admin-token-0123456789" });
  page.run("setupForgetButton()");
  page.store.clear();
  page.dispatch("storage", { key: null, oldValue: null, newValue: null });
  assert.equal(page.reloads, 1);
});

test("storage changes that keep a token do not reload the page", () => {
  const page = loadPage({ token: "admin-token-0123456789" });
  page.run("setupForgetButton()");
  page.store.set(TOKEN_KEY, "other-token-0123456789");
  page.dispatch("storage", { key: TOKEN_KEY, oldValue: "admin-token-0123456789", newValue: "other-token-0123456789" });
  page.dispatch("storage", { key: "unrelated", oldValue: null, newValue: "x" });
  assert.equal(page.reloads, 0);
});

const unauthorized = async () => ({ ok: false, status: 401, json: async () => ({}) });

test("a 401 from api() removes the token, remembers the rejection and reloads", async () => {
  const page = loadPage({ token: "admin-token-0123456789", fetch: unauthorized });
  const res = await page.run(`api("/api/channels")`);
  assert.equal(res.status, 401);
  assert.equal(page.store.has(TOKEN_KEY), false);
  assert.equal(page.session.get(REJECTED_KEY), "1");
  assert.equal(page.reloads, 1);
  // The reloaded page shows the token form; api() itself does not.
  assert.equal(page.element("token-form").classList.contains("hidden"), true);
});

test("a 401 still reloads when sessionStorage is unavailable", async () => {
  const page = loadPage({ token: "admin-token-0123456789", fetch: unauthorized, sessionStorageThrows: true });
  await page.run(`api("/api/channels")`);
  assert.equal(page.store.has(TOKEN_KEY), false);
  assert.equal(page.reloads, 1);
});

test("a non-401 response keeps the token and does not reload", async () => {
  const page = loadPage({
    token: "admin-token-0123456789",
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  await page.run(`api("/api/channels")`);
  assert.equal(page.store.has(TOKEN_KEY), true);
  assert.equal(page.reloads, 0);
});

test("the token form shows the rejection message once", () => {
  const page = loadPage();
  page.session.set(REJECTED_KEY, "1");
  page.run("showTokenForm()");
  assert.equal(page.element("token-error").classList.contains("hidden"), false);
  assert.equal(page.session.has(REJECTED_KEY), false);
  page.run("showTokenForm()");
  assert.equal(page.element("token-error").classList.contains("hidden"), true);
});

test("submitting the token form clears the rejection flag", () => {
  const page = loadPage();
  page.session.set(REJECTED_KEY, "1");
  page.run("setupTokenForm()");
  page.element("token-input").value = "new-token-0123456789";
  page.element("token-form").fire("submit");
  assert.equal(page.session.has(REJECTED_KEY), false);
  assert.equal(page.store.get(TOKEN_KEY), "new-token-0123456789");
  assert.equal(page.reloads, 1);
});

test("a network error from api() keeps the token and does not reload", async () => {
  const page = loadPage({ token: "admin-token-0123456789", fetch: async () => Promise.reject(new TypeError("Failed to fetch")) });
  await assert.rejects(page.run(`api("/api/channels")`));
  assert.equal(page.store.has(TOKEN_KEY), true);
  assert.equal(page.reloads, 0);
});

test("a page that starts with a token drops a leftover rejection flag", () => {
  // Another tab stored a token while this one was reloading after a 401.
  const page = loadPage({ token: "admin-token-0123456789" });
  page.session.set(REJECTED_KEY, "1");
  page.run("setupTokenForm()");
  assert.equal(page.session.has(REJECTED_KEY), false);
  page.run("showTokenForm()");
  assert.equal(page.element("token-error").classList.contains("hidden"), true);
});

test("a late 401 for an old token keeps the new token and reloads", async () => {
  let page;
  const fetch = async () => {
    page.store.set(TOKEN_KEY, "token-b-0123456789"); // stored in another tab meanwhile
    return { ok: false, status: 401, json: async () => ({}) };
  };
  page = loadPage({ token: "token-a-0123456789", fetch });
  await page.run(`api("/api/channels")`);
  assert.equal(page.store.get(TOKEN_KEY), "token-b-0123456789");
  assert.equal(page.session.has(REJECTED_KEY), false);
  assert.equal(page.reloads, 1);
});

test("a late 401 after the token was removed reloads without the rejected flag", async () => {
  let page;
  const fetch = async () => {
    page.store.delete(TOKEN_KEY); // forgotten in another tab meanwhile
    return { ok: false, status: 401, json: async () => ({}) };
  };
  page = loadPage({ token: "token-a-0123456789", fetch });
  await page.run(`api("/api/channels")`);
  assert.equal(page.session.has(REJECTED_KEY), false);
  assert.equal(page.reloads, 1);
});
