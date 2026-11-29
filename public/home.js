"use strict";

const listEl = document.getElementById("list");
const errorEl = document.getElementById("error");

function formatCreated(ms) {
  return new Date(ms).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function renderChannel(ch) {
  const href = "/ui/" + encodeURIComponent(ch.viewId);
  const del = el("button", { type: "button", class: "btn danger", text: "Delete" });
  del.setAttribute("aria-label", "Delete " + (ch.label || ch.id));
  del.addEventListener("click", async () => {
    if (!confirm("Delete this channel and all its events?")) return;
    const res = await api("/api/channels/" + encodeURIComponent(ch.id), { method: "DELETE" });
    if (res.ok || res.status === 404) load();
    else if (res.status !== 401) errorEl.textContent = "Could not delete the channel (HTTP " + res.status + "). Try again.";
  });
  return el(
    "li",
    { class: "channel" },
    el(
      "div",
      { class: "channel-main" },
      el(
        "div",
        { class: "channel-head" },
        el("a", { class: "channel-name", href, text: ch.label || "(no label)" }),
        el("span", { class: "channel-meta", text: "Created " + formatCreated(ch.createdAt) }),
      ),
      el("div", { class: "channel-url mono", text: ch.ingestUrl, title: ch.ingestUrl }),
    ),
    el(
      "div",
      { class: "actions" },
      copyButton(() => ch.ingestUrl, "Copy URL"),
      el("a", { class: "btn soft", href, text: "Open" }),
      del,
    ),
  );
}

async function load() {
  errorEl.textContent = "";
  const res = await api("/api/channels");
  if (!res.ok) {
    if (res.status !== 401) errorEl.textContent = "Could not load channels (HTTP " + res.status + "). Reload the page to try again.";
    return;
  }
  const channels = await res.json();
  listEl.replaceChildren();
  if (channels.length === 0) {
    listEl.append(el("li", { class: "list-empty", text: "No channels yet. Create one to get a webhook URL." }));
  }
  for (const ch of channels) listEl.append(renderChannel(ch));
}

document.getElementById("new-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const labelInput = document.getElementById("new-label");
  const res = await api("/api/channels", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: labelInput.value.trim() }),
  });
  if (res.ok) {
    labelInput.value = "";
    load();
  } else if (res.status !== 401) {
    errorEl.textContent = "Could not create the channel (HTTP " + res.status + "). Try again.";
  }
});

setupTokenForm();
setupForgetButton();
if (getToken()) load();
else showTokenForm();
