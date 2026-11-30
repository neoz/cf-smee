// Tests for public/home.js, run with public/common.js in a vm context with fake browser globals.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertFakesCovered, loadPage, REJECTED_KEY, TOKEN_KEY } from "./fake-browser.mjs";

afterEach(assertFakesCovered);

const CHANNEL = { id: "chan1", viewId: "view1", label: "demo", createdAt: Date.now(), ingestUrl: "http://example.com/c/chan1" };

// Fake API for the home page; `state.rejected` makes every request answer 401.
function fakeApi(state) {
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  return async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (state.rejected) return reply(401, { error: "unauthorized" });
    if (method === "GET" && url === "/api/channels") return reply(200, [CHANNEL]);
    throw new Error(`unexpected request ${method} ${url}`);
  };
}

async function openHomePage({ rejected = false } = {}) {
  const state = { rejected };
  const page = loadPage({ token: "admin-token-0123456789", fetch: fakeApi(state), scripts: ["common.js", "home.js"] });
  await page.settle();
  return { page, state };
}

function findByText(root, text) {
  for (const child of root.children) {
    if (typeof child !== "object") continue;
    if (child.textContent === text) return child;
    const found = findByText(child, text);
    if (found) return found;
  }
  return null;
}

function assertRejectedAndReloadedQuietly(page) {
  assert.equal(page.reloads, 1);
  assert.equal(page.store.has(TOKEN_KEY), false);
  assert.equal(page.session.get(REJECTED_KEY), "1");
  assert.equal(page.element("error").textContent, "");
}

test("a 401 loading the channel list reloads the page without an error message", async () => {
  const { page } = await openHomePage({ rejected: true });
  assertRejectedAndReloadedQuietly(page);
});

test("a 401 from Create channel reloads the page without an error message", async () => {
  const { page, state } = await openHomePage();
  state.rejected = true;
  page.element("new-label").value = "next";
  page.element("new-form").fire("submit");
  await page.settle();
  assertRejectedAndReloadedQuietly(page);
});

test("a 401 from Delete reloads the page without an error message", async () => {
  const { page, state } = await openHomePage();
  state.rejected = true;
  findByText(page.element("list"), "Delete").click();
  await page.settle();
  assertRejectedAndReloadedQuietly(page);
});
