import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { buildTargetUrl, forwardEvent, classify, backoffMs, nextHello, isStale, isFatalUpgradeStatus, TOKEN_REJECTED_MESSAGE } from "./forward.mjs";

function startServer() {
  const received = [];
  const status = { code: 200 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.statusCode = status.code;
      res.end("ok");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        received,
        status,
        target: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const makeEvent = (over) => ({
  id: 1,
  method: "POST",
  path: "/github",
  query: "x=1",
  headers: {},
  body: "",
  replay: false,
  ...over,
});

test("buildTargetUrl joins target, path and query", () => {
  assert.equal(buildTargetUrl("http://localhost:3000/", "/github", "x=1"), "http://localhost:3000/github?x=1");
  assert.equal(buildTargetUrl("http://localhost:3000/hook?a=1", "", "b=2"), "http://localhost:3000/hook?a=1&b=2");
  assert.equal(buildTargetUrl("http://localhost:3000/hook", "", ""), "http://localhost:3000/hook");
});

test("forwards raw bytes so an HMAC signature still matches", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const raw = Buffer.from(JSON.stringify({ a: 1, b: [1, 2] }, null, 4));
  const sig = "sha256=" + crypto.createHmac("sha256", "s3cret").update(raw).digest("hex");
  const r = await forwardEvent(
    makeEvent({ headers: { "x-hub-signature-256": sig, "x-custom": "yes", "content-type": "application/json" }, body: raw.toString("base64") }),
    s.target,
  );
  assert.deepEqual(r, { ok: true, status: 200 });
  const got = s.received[0];
  assert.equal(got.method, "POST");
  assert.equal(got.url, "/github?x=1");
  assert.equal(got.headers["x-custom"], "yes");
  const recomputed = "sha256=" + crypto.createHmac("sha256", "s3cret").update(got.body).digest("hex");
  assert.equal(got.headers["x-hub-signature-256"], recomputed);
});

test("binary body arrives byte-identical", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const bin = Buffer.from([0xff, 0x00, 0xfe]);
  await forwardEvent(makeEvent({ body: bin.toString("base64") }), s.target);
  assert.deepEqual(s.received[0].body, bin);
});

test("empty body is forwarded without a payload", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const r = await forwardEvent(makeEvent({ body: "" }), s.target);
  assert.equal(r.status, 200);
  assert.equal(s.received[0].body.length, 0);
});

test("GET with a body does not throw", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const r = await forwardEvent(makeEvent({ method: "GET", body: Buffer.from("x").toString("base64") }), s.target);
  assert.equal(r.ok, true);
  assert.equal(s.received[0].method, "GET");
});

test("HTTP 500 from the target still counts as ok", async (t) => {
  const s = await startServer();
  t.after(s.close);
  s.status.code = 500;
  assert.deepEqual(await forwardEvent(makeEvent(), s.target), { ok: true, status: 500 });
});

test("closed target port reports a network error", async () => {
  const s = await startServer();
  await s.close();
  const r = await forwardEvent(makeEvent(), s.target);
  assert.equal(r.ok, false);
  assert.ok(r.error);
});

test("headers that fetch rejects are dropped instead of failing the event", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const r = await forwardEvent(
    makeEvent({ headers: { "bad name": "x", "x-bad-value": "a\nb", "x-good": "1" } }),
    s.target,
  );
  assert.deepEqual(r, { ok: true, status: 200 });
  assert.equal(s.received[0].headers["x-good"], "1");
  assert.equal(s.received[0].headers["x-bad-value"], undefined);
});

test("classify covers every branch", () => {
  const state = { done: new Set(), pending: new Set() };
  assert.equal(classify(state, { id: 1, replay: false }), "forward");
  state.pending.add(1);
  assert.equal(classify(state, { id: 1, replay: false }), "skip");
  state.pending.delete(1);
  assert.equal(classify(state, { id: 1, replay: false }), "forward");
  state.done.add(1);
  assert.equal(classify(state, { id: 1, replay: false }), "ack");
  assert.equal(classify(state, { id: 1, replay: true }), "forward");
  state.pending.add(2);
  assert.equal(classify(state, { id: 2, replay: true }), "forward");
});

test("unreachable target leaves the id out of done so redelivery is forwarded", async () => {
  const s = await startServer();
  await s.close();
  const state = { done: new Set(), pending: new Set() };
  const event = makeEvent({ id: 5 });
  assert.equal(classify(state, event), "forward");
  const r = await forwardEvent(event, s.target);
  if (r.ok) state.done.add(event.id);
  assert.equal(classify(state, event), "forward");
});

test("hop-by-hop and length headers are dropped, custom header kept", async (t) => {
  const s = await startServer();
  t.after(s.close);
  const headers = { host: "example.com", "content-length": "999", connection: "close", "transfer-encoding": "chunked", "keep-alive": "timeout=5", upgrade: "websocket", expect: "100-continue", "x-custom": "kept" };
  for (const method of ["POST", "GET"]) {
    const r = await forwardEvent(makeEvent({ method, headers, body: Buffer.from("abc").toString("base64") }), s.target);
    assert.deepEqual(r, { ok: true, status: 200 });
  }
  assert.equal(s.received[0].headers["x-custom"], "kept");
  assert.equal(s.received[0].body.toString(), "abc");
});

test("backoffMs doubles and caps at 30s", () => {
  assert.equal(backoffMs(0), 1000);
  assert.equal(backoffMs(3), 8000);
  assert.equal(backoffMs(10), 30000);
});

test("nextHello asks for the page after the last id only when more is pending", () => {
  assert.deepEqual(nextHello({ type: "backlog", last: 17, more: true }, 0), { type: "hello", after: 17 });
  assert.equal(nextHello({ type: "backlog", last: 17, more: false }, 0), null);
  assert.equal(nextHello({ type: "backlog", more: true }, 0), null);
  assert.equal(nextHello({ type: "event", id: 1 }, 0), null);
});

test("nextHello refuses a backlog reply that does not advance the cursor", () => {
  assert.equal(nextHello({ type: "backlog", last: 17, more: true }, 17), null);
  assert.equal(nextHello({ type: "backlog", last: 5, more: true }, 17), null);
  assert.deepEqual(nextHello({ type: "backlog", last: 18, more: true }, 17), { type: "hello", after: 18 });
});

test("isStale reports a socket silent for longer than the timeout", () => {
  assert.equal(isStale(1000, 1000 + 70_000), false);
  assert.equal(isStale(1000, 1000 + 70_001), true);
  assert.equal(isStale(1000, 1000 + 5_000), false);
  assert.equal(isStale(1000, 1000 + 5_000, 4_000), true);
});

test("only a 401 upgrade response is fatal", () => {
  assert.equal(isFatalUpgradeStatus(401), true);
  for (const status of [404, 426, 500, 502]) assert.equal(isFatalUpgradeStatus(status), false);
  assert.equal(TOKEN_REJECTED_MESSAGE, "token rejected (401): copy this channel's token from the web UI into CF_SMEE_TOKEN");
});
