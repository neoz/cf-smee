"use strict";

// The page URL carries a view id, not the channel id; init() resolves the channel after sign-in.
const viewId = location.pathname.split("/")[2];
let channelId = "";
let base = "";
const eventsEl = document.getElementById("events");
const detailEl = document.getElementById("detail");
const statusEl = document.getElementById("status");
const messageEl = document.getElementById("message");
const workspaceEl = document.getElementById("workspace");
const emptyEl = document.getElementById("empty");
const countEl = document.getElementById("count");
const clearBtn = document.getElementById("clear");

// Bodies larger than this are shown without syntax highlighting.
const HIGHLIGHT_MAX = 200 * 1024;

const events = new Map();
const fresh = new Set();
let selectedId = null;
let activeTab = "body";
let socket = null;
let pingTimer = null;
let retryDelay = 1000;
let stopped = false;

function showMessage(text) {
  document.getElementById("message-text").textContent = text;
  messageEl.classList.remove("hidden");
  document.getElementById("app").classList.add("hidden");
  setStatus(null);
}

function setStatus(state) {
  statusEl.className = "status" + (state ? " " + state : " hidden");
  statusEl.textContent = state === "live" ? "Live" : state === "reconnecting" ? "Reconnecting" : "";
}

function formatSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  return (n / 1024 / 1024).toFixed(1) + " MiB";
}

function formatDate(ms) {
  return new Date(ms).toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function timeAgo(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
  return Math.floor(s / 3600) + " h ago";
}

// A short name for what sent the event: the provider's event type when known.
function eventKind(hints) {
  const h = hints || {};
  if (h["x-github-event"]) return h["x-github-event"];
  if (h["x-gitlab-event"]) return h["x-gitlab-event"];
  if (h["stripe-signature"]) return "Stripe";
  if (h["user-agent"]) return h["user-agent"].split(/[/\s]/)[0];
  return "";
}

// Organization and country, enough to tell a real provider from someone else; "" when neither is known.
function senderShort(sender) {
  const s = sender || {};
  return [s.organization, s.country].filter(Boolean).join(" · ");
}

// Every known detail of where the request came from; "" when nothing is known.
function senderFull(sender) {
  const s = sender || {};
  const network = s.organization ? s.organization + (s.asn ? " (AS" + s.asn + ")" : "") : s.asn ? "AS" + s.asn : "";
  const parts = [s.ip, network, s.country].filter(Boolean);
  return parts.length ? "From " + parts.join(" · ") : "";
}

function stateBadge(delivered) {
  return el("span", { class: "state " + (delivered ? "delivered" : "queued"), text: delivered ? "Delivered" : "Queued" });
}

// Delivery state in the detail header; kept current by live notifications.
function deliveryState(delivered) {
  return el("span", {
    id: "detail-state",
    class: delivered ? "delivered" : "queued",
    text: delivered ? "Delivered to client" : "Waiting for a client",
  });
}

function renderEvents() {
  const sorted = [...events.values()].sort((a, b) => b.id - a.id);
  const empty = sorted.length === 0;
  workspaceEl.classList.toggle("is-empty", empty);
  emptyEl.classList.toggle("hidden", !empty);
  eventsEl.classList.toggle("hidden", empty);
  clearBtn.classList.toggle("hidden", empty);
  countEl.textContent = empty ? "None yet" : sorted.length + " in the last 24 hours";
  eventsEl.replaceChildren();
  for (const ev of sorted) {
    const row = el(
      "button",
      {
        type: "button",
        class: "event" + (ev.id === selectedId ? " selected" : "") + (fresh.has(ev.id) ? " fresh" : ""),
        "aria-pressed": String(ev.id === selectedId),
      },
      el(
        "span",
        { class: "ev-line" },
        el("span", { class: "method", text: ev.method }),
        el("span", { class: "ev-path", text: ev.path || "/" }),
        el("span", { class: "ev-time", text: timeAgo(ev.receivedAt), title: formatDate(ev.receivedAt), "data-at": ev.receivedAt }),
      ),
      el(
        "span",
        { class: "ev-line" },
        el("span", { class: "ev-kind", text: eventKind(ev.hints) }),
        senderShort(ev.sender) ? el("span", { class: "ev-sender", text: senderShort(ev.sender) }) : null,
        el("span", { text: formatSize(ev.size) }),
        stateBadge(ev.delivered),
      ),
    );
    row.addEventListener("click", () => selectEvent(ev.id));
    eventsEl.append(el("li", {}, row));
  }
  if (empty) {
    detailEl.classList.add("hidden");
  } else if (selectedId === null) {
    detailEl.replaceChildren(el("div", { class: "detail-placeholder", text: "Select an event to see its body and headers." }));
    detailEl.classList.remove("hidden");
  }
}

function rawBody(ev) {
  return ev.bodyText === null || ev.bodyText === undefined ? ev.bodyBase64 || "" : ev.bodyText;
}

// Splits pretty-printed JSON into tokens; every piece goes through textContent.
function highlightJson(text) {
  const frag = document.createDocumentFragment();
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    if (m[1]) {
      frag.append(el("span", { class: m[2] ? "j-key" : "j-str", text: m[1] }));
      if (m[2]) frag.append(m[2]);
    } else if (m[3]) frag.append(el("span", { class: "j-bool", text: m[3] }));
    else if (m[4]) frag.append(el("span", { class: "j-null", text: m[4] }));
    else frag.append(el("span", { class: "j-num", text: m[5] }));
    last = re.lastIndex;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

function bodyPanel(ev) {
  if (ev.bodyText === null || ev.bodyText === undefined) {
    return [
      el("div", { class: "panel-body" }, el("p", { class: "panel-note", text: "Binary body (" + formatSize(ev.size) + "), shown as base64." })),
      el("pre", { class: "body-pre wrap-text", text: ev.bodyBase64 || "" }),
    ];
  }
  if (ev.bodyText === "") {
    return [el("div", { class: "panel-body" }, el("p", { class: "panel-note", text: "This request had no body." }))];
  }
  let pretty = null;
  try {
    pretty = JSON.stringify(JSON.parse(ev.bodyText), null, 2);
  } catch {
    // not JSON; shown as plain text below
  }
  if (pretty === null) return [el("pre", { class: "body-pre wrap-text", text: ev.bodyText })];
  const pre = el("pre", { class: "body-pre" });
  if (pretty.length <= HIGHLIGHT_MAX) pre.append(highlightJson(pretty));
  else pre.textContent = pretty;
  return [pre];
}

function kvTable(entries, emptyText) {
  if (entries.length === 0) return el("div", { class: "panel-body" }, el("p", { class: "panel-note", text: emptyText }));
  const rows = entries.map(([k, v]) => el("tr", {}, el("td", { text: k }), el("td", { text: v })));
  return el("div", { class: "panel-body" }, el("table", { class: "kv" }, el("tbody", {}, ...rows)));
}

function renderDetail(ev) {
  const headers = Object.entries(ev.headers || {});
  const query = [...new URLSearchParams(ev.query || "")];
  const panels = {
    body: () => bodyPanel(ev),
    headers: () => [kvTable(headers, "No headers.")],
    query: () => [kvTable(query, "No query string.")],
  };
  const tabDefs = [
    ["body", "Body", null],
    ["headers", "Headers", headers.length],
    ["query", "Query", query.length || null],
  ];
  const panelEl = el("div", { role: "tabpanel" });
  const tabs = tabDefs.map(([key, label, n]) => {
    const tab = el("button", { type: "button", class: "tab", role: "tab", text: label });
    if (n !== null) tab.append(el("span", { class: "n", text: String(n) }));
    tab.addEventListener("click", () => {
      activeTab = key;
      showTab();
    });
    return [key, tab];
  });
  function showTab() {
    for (const [key, tab] of tabs) tab.setAttribute("aria-selected", String(key === activeTab));
    panelEl.replaceChildren(...panels[activeTab]());
  }

  const replayResult = el("span");
  const replay = el("button", { type: "button", class: "btn primary", text: "Replay" });
  replay.addEventListener("click", async () => {
    replay.disabled = true;
    const r = await api(base + "/events/" + ev.id + "/replay", { method: "POST" });
    replay.disabled = false;
    if (r.ok) {
      const result = (await r.json()).result;
      replayResult.className = result === "sent" ? "delivered" : "queued";
      replayResult.textContent = result === "sent" ? "Replay sent to client" : "Replay queued until a client connects";
    } else if (r.status !== 401) {
      replayResult.className = "error";
      replayResult.textContent = "Replay failed (HTTP " + r.status + ")";
    }
  });

  const kind = eventKind(ev.hints);
  detailEl.replaceChildren(
    el(
      "div",
      { class: "detail-head" },
      el(
        "div",
        { class: "detail-title" },
        el(
          "h2",
          {},
          el("span", { class: "method", text: ev.method }),
          el("span", { class: "ev-path", text: ev.path || "/" }),
          kind ? el("span", { text: kind }) : null,
        ),
        el(
          "div",
          { class: "detail-meta" },
          el("span", { text: "Received " + formatDate(ev.receivedAt) }),
          el("span", { text: formatSize(ev.size) }),
          deliveryState(ev.delivered),
          replayResult,
        ),
        senderFull(ev.sender) ? el("div", { class: "detail-sender", text: senderFull(ev.sender) }) : null,
      ),
      copyButton(() => rawBody(ev), "Copy body"),
      replay,
    ),
    el("div", { class: "tabs", role: "tablist" }, ...tabs.map(([, tab]) => tab)),
    panelEl,
  );
  showTab();
}

async function selectEvent(id) {
  selectedId = id;
  renderEvents();
  const res = await api(base + "/events/" + id);
  if (!res.ok) {
    if (res.status === 404) {
      events.delete(id);
      selectedId = null;
      renderEvents();
    }
    return;
  }
  const ev = await res.json();
  if (selectedId !== id) return;
  renderDetail(ev);
  detailEl.classList.remove("hidden");
  // On narrow screens the detail sits below the list; bring it into view.
  if (detailEl.offsetTop > eventsEl.offsetTop + eventsEl.offsetHeight) detailEl.scrollIntoView({ block: "start" });
}

function resetEvents() {
  events.clear();
  selectedId = null;
  renderEvents();
}

async function loadEvents() {
  const res = await api(base + "/events");
  if (res.status === 404) {
    stopped = true;
    return showMessage("Channel not found");
  }
  if (res.status === 401) {
    // api() already cleared the token and is reloading the page; stay quiet until it does.
    stopped = true;
    setStatus(null);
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
    setStatus("live");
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
      const id = msg.event.id;
      if (!events.has(id)) {
        fresh.add(id);
        setTimeout(() => fresh.delete(id), 1600);
      }
      events.set(id, msg.event);
      renderEvents();
      const detailState = document.getElementById("detail-state");
      if (id === selectedId && detailState) detailState.replaceWith(deliveryState(msg.event.delivered));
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
    setStatus("reconnecting");
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30000);
  });
}

clearBtn.addEventListener("click", async () => {
  if (!confirm("Delete all events in this channel?")) return;
  const res = await api(base + "/events", { method: "DELETE" });
  if (res.ok) resetEvents();
});

function renderIngest(url) {
  const cut = url.lastIndexOf("/") + 1;
  const ingest = document.getElementById("ingest");
  ingest.append(el("span", { class: "base", text: url.slice(0, cut) }), el("span", { class: "id", text: url.slice(cut) }));
  ingest.parentElement.append(copyButton(() => url, "Copy URL", "btn primary"));
}

function renderForwarderToken(token) {
  const regenerate = el("button", { type: "button", class: "btn", text: "Regenerate" });
  regenerate.addEventListener("click", async () => {
    if (!confirm("Connected clients will be disconnected and must use the new token.")) return;
    regenerate.disabled = true;
    try {
      const res = await api(base + "/forwarder-token/rotate", { method: "POST" });
      if (res.status === 401) return; // api() is reloading the page
      if (!res.ok) throw new Error("rotate failed");
      renderForwarderToken((await res.json()).token);
    } catch {
      // The old token is still valid; say so on the button instead of hiding the page.
      regenerate.textContent = "Not regenerated, try again";
      setTimeout(() => (regenerate.textContent = "Regenerate"), 4000);
    } finally {
      regenerate.disabled = false;
    }
  });
  document.getElementById("forwarder-token").replaceChildren(...codeLine(token), regenerate);
}

async function init() {
  setupTokenForm();
  setupForgetButton();
  if (!getToken()) return showTokenForm();
  const res = await api("/api/channels");
  if (!res.ok) return;
  const info = (await res.json()).find((c) => c.viewId === viewId);
  if (!info) return showMessage("Channel not found");
  channelId = info.id;
  base = "/api/channels/" + encodeURIComponent(channelId);
  document.getElementById("title").textContent = info.label || info.id;
  // History, bookmarks and sync keep the tab title, so it must not carry the channel id.
  document.title = (info.label || "Channel") + " - cf-smee";
  renderIngest(info.ingestUrl);
  document.getElementById("command").append(...codeLine(info.command));
  const tokenRes = await api(base + "/forwarder-token");
  if (tokenRes.status === 401) return; // api() is reloading the page
  if (tokenRes.ok) renderForwarderToken((await tokenRes.json()).token);
  document.getElementById("curl").append(
    ...codeLine("curl -X POST -H \"content-type: application/json\" -d '{\"hello\":\"world\"}' " + info.ingestUrl),
  );
  await loadEvents();
  if (events.size === 0) document.getElementById("client").open = true;
  // Keep the relative times in the list current.
  setInterval(() => {
    for (const t of eventsEl.querySelectorAll(".ev-time")) t.textContent = timeAgo(Number(t.dataset.at));
  }, 30000);
  if (!stopped) connect();
}

init();
