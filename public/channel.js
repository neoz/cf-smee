"use strict";

const channelId = location.pathname.split("/")[2];
const base = "/api/channels/" + encodeURIComponent(channelId);
const eventsEl = document.getElementById("events");
const detailEl = document.getElementById("detail");
const statusEl = document.getElementById("status");
const messageEl = document.getElementById("message");

const events = new Map();
let selectedId = null;
let socket = null;
let pingTimer = null;
let retryDelay = 1000;
let stopped = false;

function showMessage(text) {
  messageEl.textContent = text;
  messageEl.classList.remove("hidden");
  document.getElementById("app").classList.add("hidden");
}

function formatSize(n) {
  return n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KiB";
}

function renderEvents() {
  const sorted = [...events.values()].sort((a, b) => b.id - a.id);
  eventsEl.replaceChildren();
  if (sorted.length === 0) eventsEl.append(el("div", { class: "muted", text: "No events yet." }));
  for (const ev of sorted) {
    const hints = Object.entries(ev.hints || {}).map(([k, v]) => k + "=" + v).join(" ");
    const badge = ev.delivered ? "delivered" : "queued";
    const row = el(
      "div",
      { class: "event" + (ev.id === selectedId ? " selected" : "") },
      el("span", { class: "muted mono", text: new Date(ev.receivedAt).toLocaleTimeString() }),
      el("span", { class: "method mono", text: ev.method }),
      el("span", { class: "mono", text: ev.path || "/" }),
      el("span", { class: "muted mono", text: hints }),
      el("span", { class: "muted", text: formatSize(ev.size) }),
      el("span", { class: "badge " + badge, text: badge }),
    );
    row.addEventListener("click", () => selectEvent(ev.id));
    eventsEl.append(row);
  }
}

function prettyBody(ev) {
  if (ev.bodyText === null || ev.bodyText === undefined) {
    return "Binary body (" + formatSize(ev.size) + "), base64:\n" + (ev.bodyBase64 || "");
  }
  try {
    return JSON.stringify(JSON.parse(ev.bodyText), null, 2);
  } catch {
    return ev.bodyText;
  }
}

async function selectEvent(id) {
  selectedId = id;
  renderEvents();
  const res = await api(base + "/events/" + id);
  if (!res.ok) {
    if (res.status === 404) {
      detailEl.classList.add("hidden");
      events.delete(id);
      renderEvents();
    }
    return;
  }
  const ev = await res.json();
  if (selectedId !== id) return;
  const rows = Object.entries(ev.headers || {}).map(([k, v]) =>
    el("tr", {}, el("td", { text: k }), el("td", { class: "mono", text: v })),
  );
  const replayResult = el("span", { class: "muted" });
  const replay = el("button", { type: "button", text: "Replay" });
  replay.addEventListener("click", async () => {
    const r = await api(base + "/events/" + id + "/replay", { method: "POST" });
    replayResult.textContent = r.ok ? (await r.json()).result : "failed (" + r.status + ")";
  });
  detailEl.replaceChildren(
    el("div", { class: "row" }, el("h2", { class: "grow", text: ev.method + " " + (ev.path || "/") }), replay, replayResult),
    el("div", { class: "muted mono", text: "Query: " + (ev.query || "(none)") }),
    el("h2", { text: "Headers" }),
    el("table", {}, ...rows),
    el("h2", { text: "Body" }),
    el("pre", { text: prettyBody(ev) }),
  );
  detailEl.classList.remove("hidden");
}

function resetEvents() {
  events.clear();
  selectedId = null;
  detailEl.classList.add("hidden");
  renderEvents();
}

async function loadEvents() {
  const res = await api(base + "/events");
  if (res.status === 404) {
    stopped = true;
    return showMessage("Channel not found");
  }
  if (res.status === 401) {
    // api() already cleared the token and showed the token form.
    stopped = true;
    return;
  }
  if (!res.ok) return;
  events.clear();
  for (const ev of await res.json()) events.set(ev.id, ev);
  renderEvents();
}

function connect() {
  if (stopped) return;
  const scheme = location.protocol === "https:" ? "wss://" : "ws://";
  const url =
    scheme + location.host + "/ws/" + encodeURIComponent(channelId) + "/view?token=" + encodeURIComponent(getToken() || "");
  socket = new WebSocket(url);
  let opened = false;
  socket.addEventListener("open", () => {
    opened = true;
    retryDelay = 1000;
    statusEl.textContent = "(live)";
    // Catch up on anything that changed while the socket was down.
    loadEvents()
      .then(() => {
        if (stopped) socket.close();
      })
      .catch(() => {});
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (socket && socket.readyState === WebSocket.OPEN) socket.send("ping");
    }, 30000);
  });
  socket.addEventListener("message", (m) => {
    let msg;
    try {
      msg = JSON.parse(m.data);
    } catch {
      return;
    }
    if (msg.type === "notify" && msg.event) {
      events.set(msg.event.id, msg.event);
      renderEvents();
    } else if (msg.type === "cleared") {
      resetEvents();
    } else if (msg.type === "deleted") {
      stopped = true;
      showMessage("Channel deleted");
    }
  });
  socket.addEventListener("close", async () => {
    clearInterval(pingTimer);
    if (stopped) return;
    // A browser cannot see why a WebSocket upgrade failed, so ask the API:
    // a bad token or a missing channel makes loadEvents stop reconnecting.
    if (!opened) {
      try {
        await loadEvents();
      } catch {
        // Network failure: fall through to the normal backoff.
      }
      if (stopped) return;
    }
    statusEl.textContent = "(reconnecting)";
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30000);
  });
}

document.getElementById("clear").addEventListener("click", async () => {
  if (!confirm("Delete all events in this channel?")) return;
  const res = await api(base + "/events", { method: "DELETE" });
  if (res.ok) resetEvents();
});

async function init() {
  setupTokenForm();
  if (!getToken()) return showTokenForm();
  const res = await api("/api/channels");
  if (!res.ok) return;
  const info = (await res.json()).find((c) => c.id === channelId);
  if (!info) return showMessage("Channel not found");
  document.getElementById("title").textContent = info.label || info.id;
  document.getElementById("ingest").append(el("code", { text: info.ingestUrl }), copyButton(() => info.ingestUrl));
  document.getElementById("command").append(el("code", { text: info.command }), copyButton(() => info.command));
  await loadEvents();
  if (!stopped) connect();
}

init();
