// Tests for public/common.js, run in a vm context with fake browser globals.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertFakesCovered, loadPage, TOKEN_KEY } from "./fake-browser.mjs";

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
  page.run("showTokenForm(true)");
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
