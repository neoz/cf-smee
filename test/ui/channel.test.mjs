// Tests for public/channel.js, run with public/common.js in a vm context with fake browser globals.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertFakesCovered, loadPage } from "./fake-browser.mjs";

afterEach(assertFakesCovered);

const CHANNEL = {
  id: "chan1",
  viewId: "view1",
  label: "demo",
  ingestUrl: "http://example.com/c/chan1",
  command: "node client/cf-smee.mjs",
};

// Fake API for one channel; `state` lets a test change how GET .../events answers.
function fakeApi(state) {
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  return async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET" && url === "/api/channels") return reply(200, [CHANNEL]);
    if (method === "GET" && url === "/api/channels/chan1/forwarder-token") return reply(200, { token: "fwd-token" });
    if (method === "GET" && url === "/api/channels/chan1/events") {
      if (state.eventsFails) throw new TypeError("Failed to fetch");
      return state.eventsStatus === 200 ? reply(200, []) : reply(state.eventsStatus, { error: "unauthorized" });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
}

async function openChannelPage() {
  const state = { eventsStatus: 200, eventsFails: false };
  const page = loadPage({
    token: "admin-token-0123456789",
    pathname: "/ui/view1",
    fetch: fakeApi(state),
    scripts: ["common.js", "channel.js"],
    html: "channel.html",
  });
  await page.settle();
  return { page, state };
}

test("a 401 while reconnecting clears the status badge", async () => {
  const { page, state } = await openChannelPage();
  page.sockets[0].emit("open");
  await page.settle();
  page.sockets[0].emit("close");
  await page.settle();
  assert.equal(page.element("status").className, "status reconnecting");
  page.runTimers();
  assert.equal(page.sockets.length, 2);
  state.eventsStatus = 401;
  page.sockets[1].emit("close");
  await page.settle();
  assert.equal(page.element("status").classList.contains("hidden"), true);
  assert.equal(page.element("token-form").classList.contains("hidden"), false);
  assert.equal(page.element("token-error").classList.contains("hidden"), false);
  page.runTimers();
  assert.equal(page.sockets.length, 2);
});

test("a 401 right after the socket opens clears the Live badge and closes the socket", async () => {
  const { page, state } = await openChannelPage();
  state.eventsStatus = 401;
  page.sockets[0].emit("open");
  await page.settle();
  assert.equal(page.element("status").classList.contains("hidden"), true);
  assert.equal(page.sockets[0].closed, true);
  // The browser then fires close for the socket the page closed; the page must stay stopped.
  page.sockets[0].emit("close");
  await page.settle();
  page.runTimers();
  assert.equal(page.element("status").classList.contains("hidden"), true);
  assert.equal(page.sockets.length, 1);
});

test("a network failure while reconnecting keeps the Reconnecting badge and retries", async () => {
  const { page, state } = await openChannelPage();
  page.sockets[0].emit("open");
  await page.settle();
  page.sockets[0].emit("close");
  await page.settle();
  page.runTimers();
  state.eventsFails = true;
  page.sockets[1].emit("close");
  await page.settle();
  assert.equal(page.element("status").className, "status reconnecting");
  page.runTimers();
  assert.equal(page.sockets.length, 3);
});
