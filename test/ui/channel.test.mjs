// Tests for public/channel.js, run with public/common.js in a vm context with fake browser globals.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { assertFakesCovered, loadPage, REJECTED_KEY, TOKEN_KEY } from "./fake-browser.mjs";

afterEach(assertFakesCovered);

const CHANNEL = {
  id: "chan1",
  viewId: "view1",
  label: "demo",
  ingestUrl: "http://example.com/c/chan1",
  command: "node client/cf-smee.mjs",
};
const EVENT = { id: 1, method: "POST", path: "/github", receivedAt: Date.now(), size: 0, delivered: false, hints: {} };

// Fake API for one channel; `state` lets a test change how it answers.
function fakeApi(state) {
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  return async (url, init = {}) => {
    const method = init.method ?? "GET";
    state.requests.push(method + " " + url);
    if (state.rejected) return reply(401, { error: "unauthorized" });
    if (method === "GET" && url === "/api/channels") return reply(200, [CHANNEL]);
    if (method === "GET" && url === "/api/channels/chan1/forwarder-token") {
      return state.forwarderTokenStatus === 200 ? reply(200, { token: "fwd-token" }) : reply(state.forwarderTokenStatus, {});
    }
    if (method === "GET" && url === "/api/channels/chan1/events") {
      if (state.eventsFails) throw new TypeError("Failed to fetch");
      return state.eventsStatus === 200 ? reply(200, state.events) : reply(state.eventsStatus, { error: "unauthorized" });
    }
    if (method === "GET" && url === "/api/channels/chan1/events/1") {
      const listed = state.events.find((e) => e.id === 1) ?? EVENT;
      return reply(200, { ...listed, headers: {}, query: "", bodyText: "" });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
}

async function openChannelPage({ events = [], forwarderTokenStatus = 200 } = {}) {
  const state = { eventsStatus: 200, eventsFails: false, rejected: false, events, forwarderTokenStatus, requests: [] };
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

// Finds the first fake element below `root` that matches `predicate`.
function find(root, predicate) {
  for (const child of root.children) {
    if (typeof child !== "object") continue;
    if (predicate(child)) return child;
    const found = find(child, predicate);
    if (found) return found;
  }
  return null;
}

// Finds a fake element by its text, the way a user finds a button.
const findByText = (root, text) => find(root, (node) => node.textContent === text);
const findByClass = (root, name) => find(root, (node) => node.className.split(/\s+/).includes(name));

function assertRejectedAndReloaded(page) {
  assert.equal(page.reloads, 1);
  assert.equal(page.store.has(TOKEN_KEY), false);
  assert.equal(page.session.get(REJECTED_KEY), "1");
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
  assertRejectedAndReloaded(page);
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
  assertRejectedAndReloaded(page);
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

test("a 401 from selecting an event reloads the page", async () => {
  const { page, state } = await openChannelPage({ events: [EVENT] });
  state.rejected = true;
  page.run("selectEvent(1)");
  await page.settle();
  assertRejectedAndReloaded(page);
});

test("a 401 from Replay reloads the page", async () => {
  const { page, state } = await openChannelPage({ events: [EVENT] });
  page.run("selectEvent(1)");
  await page.settle();
  state.rejected = true;
  findByText(page.element("detail"), "Replay").click();
  await page.settle();
  assertRejectedAndReloaded(page);
});

test("a 401 from Clear all reloads the page", async () => {
  const { page, state } = await openChannelPage({ events: [EVENT] });
  state.rejected = true;
  page.element("clear").click();
  await page.settle();
  assertRejectedAndReloaded(page);
});

test("a 401 from Regenerate reloads the page", async () => {
  const { page, state } = await openChannelPage({ events: [EVENT] });
  state.rejected = true;
  const regenerate = findByText(page.element("forwarder-token"), "Regenerate");
  regenerate.click();
  await page.settle();
  assertRejectedAndReloaded(page);
  // The page stays visible until the reload takes over, so it must not claim the rotation failed.
  assert.equal(regenerate.textContent, "Regenerate");
});

test("a channel page without a token shows the form and makes no request", async () => {
  const page = loadPage({ pathname: "/ui/view1", scripts: ["common.js", "channel.js"], html: "channel.html" });
  await page.settle();
  assert.equal(page.reloads, 0);
  assert.equal(page.element("token-form").classList.contains("hidden"), false);
});

test("a 401 on the forwarder token during start-up reloads once and sends nothing more", async () => {
  const { page, state } = await openChannelPage({ forwarderTokenStatus: 401 });
  assertRejectedAndReloaded(page);
  assert.deepEqual(state.requests, ["GET /api/channels", "GET /api/channels/chan1/forwarder-token"]);
  assert.equal(page.sockets.length, 0);
});

const GITHUB = { ip: "140.82.115.4", country: "US", asn: 36459, organization: "GitHub, Inc." };

test("shows the sender organization and country in the event row", async () => {
  const { page } = await openChannelPage({ events: [{ ...EVENT, sender: GITHUB }] });
  assert.equal(findByClass(page.element("events"), "ev-sender")?.textContent, "GitHub, Inc. · US");
});

test("shows the full sender in the event detail", async () => {
  const { page } = await openChannelPage({ events: [{ ...EVENT, sender: GITHUB }] });
  page.run("selectEvent(1)");
  await page.settle();
  assert.equal(findByClass(page.element("detail"), "detail-sender")?.textContent, "From 140.82.115.4 · GitHub, Inc. (AS36459) · US");
});

test("shows only the sender fields that are known", async () => {
  const sender = { ip: "203.0.113.7", country: null, asn: null, organization: null };
  const { page } = await openChannelPage({ events: [{ ...EVENT, sender }] });
  assert.equal(findByClass(page.element("events"), "ev-sender"), null);
  page.run("selectEvent(1)");
  await page.settle();
  assert.equal(findByClass(page.element("detail"), "detail-sender")?.textContent, "From 203.0.113.7");
});

test("shows no sender when there is none", async () => {
  const { page } = await openChannelPage({ events: [{ ...EVENT, sender: null }] });
  assert.notEqual(findByClass(page.element("events"), "ev-kind"), null); // the row rendered
  assert.equal(findByClass(page.element("events"), "ev-sender"), null);
  page.run("selectEvent(1)");
  await page.settle();
  assert.notEqual(findByClass(page.element("detail"), "detail-meta"), null); // the detail rendered
  assert.equal(findByClass(page.element("detail"), "detail-sender"), null);
});

test("shows the network number when the organization is unknown", async () => {
  const sender = { ip: null, country: null, asn: 13335, organization: null };
  const { page } = await openChannelPage({ events: [{ ...EVENT, sender }] });
  assert.equal(findByClass(page.element("events"), "ev-sender"), null);
  page.run("selectEvent(1)");
  await page.settle();
  assert.equal(findByClass(page.element("detail"), "detail-sender")?.textContent, "From AS13335");
});
