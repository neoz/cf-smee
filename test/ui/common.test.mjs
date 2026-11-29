// Tests for public/common.js: the script runs in a vm context with minimal fakes for the browser globals it uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../public/common.js", import.meta.url), "utf8");
const TOKEN_KEY = "cf-smee-token";

function fakeElement() {
  const classes = new Set();
  const listeners = {};
  return {
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    click: () => (listeners.click ?? []).forEach((fn) => fn({ preventDefault() {} })),
    focus() {},
    value: "",
  };
}

function loadPage({ token } = {}) {
  const store = new Map(token ? [[TOKEN_KEY, token]] : []);
  const elements = new Map();
  const windowListeners = {};
  const page = {
    store,
    reloads: 0,
    element: (id) => elements.get(id) ?? elements.set(id, fakeElement()).get(id),
    dispatch: (type, event) => (windowListeners[type] ?? []).forEach((fn) => fn(event)),
  };
  const context = vm.createContext({
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: { getElementById: page.element },
    location: { reload: () => page.reloads++ },
    addEventListener: (type, fn) => (windowListeners[type] ??= []).push(fn),
  });
  vm.runInContext(source, context);
  page.run = (code) => vm.runInContext(code, context);
  return page;
}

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
