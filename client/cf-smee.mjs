#!/usr/bin/env node
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { forwardEvent, classify, backoffMs, nextHello, isStale, isFatalUpgradeStatus, TOKEN_REJECTED_MESSAGE } from "./forward.mjs";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    target: { type: "string" },
    token: { type: "string" },
  },
});
const token = values.token ?? process.env.CF_SMEE_TOKEN;
const { url, target } = values;

if (!url || !target || !token) {
  console.error("Usage: cf-smee --url <wss://host/ws/channelId> --target <http://localhost:3000> [--token <token> | CF_SMEE_TOKEN]");
  process.exit(1);
}

const state = { done: new Set(), pending: new Set() };
let attempts = 0;
let queue = Promise.resolve();

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

async function handleEvent(ws, event) {
  const action = classify(state, event);
  if (action === "skip") return;
  const sendAck = () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ack", id: event.id }));
  };
  if (action === "ack") return sendAck();
  state.pending.add(event.id);
  const result = await forwardEvent(event, target);
  state.pending.delete(event.id);
  const prefix = event.replay ? "[replay] " : "";
  log(`${prefix}${event.method} ${event.path} -> ${result.ok ? result.status : result.error}`);
  if (result.ok) {
    state.done.add(event.id);
    sendAck();
  }
}

function connect() {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  let pingTimer;
  let closed = false;
  // Id after which the latest hello on this connection asked for events.
  let cursor = 0;
  let lastMessageAt = Date.now();

  const onDown = (reason) => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    const delay = backoffMs(attempts++);
    log(`disconnected (${reason}); reconnecting in ${delay} ms`);
    setTimeout(connect, delay);
  };

  ws.on("open", () => {
    attempts = 0;
    log("connected");
    ws.send(JSON.stringify({ type: "hello" }));
    lastMessageAt = Date.now();
    pingTimer = setInterval(() => {
      if (isStale(lastMessageAt, Date.now())) return ws.terminate();
      ws.send("ping");
    }, 30_000);
  });

  ws.on("message", (data) => {
    lastMessageAt = Date.now();
    const text = data.toString();
    if (text === "pong") return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === "backlog") {
      // Request the next page only after this page's events were forwarded.
      const hello = nextHello(msg, cursor);
      if (!hello) return;
      cursor = hello.after;
      queue = queue
        .then(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(hello));
        })
        .catch((err) => log(`error: ${err.message}`));
      return;
    }
    if (msg.type !== "event") return;
    queue = queue.then(() => handleEvent(ws, msg)).catch((err) => log(`error: ${err.message}`));
  });

  // With this listener ws no longer emits an error for the response, so end the attempt here.
  ws.on("unexpected-response", (req, res) => {
    if (isFatalUpgradeStatus(res.statusCode)) {
      console.error(TOKEN_REJECTED_MESSAGE);
      process.exit(1);
    }
    req.destroy();
    onDown(`unexpected response ${res.statusCode}`);
  });
  ws.on("close", (code) => onDown(`closed ${code}`));
  ws.on("error", (err) => onDown(err.message));
}

connect();
