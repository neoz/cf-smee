"use strict";

const listEl = document.getElementById("list");
const errorEl = document.getElementById("error");

function renderChannel(ch) {
  const open = el("a", { href: "/c/" + encodeURIComponent(ch.id), text: ch.label || "(no label)" });
  const del = el("button", { type: "button", class: "danger", text: "Delete" });
  del.addEventListener("click", async () => {
    if (!confirm("Delete this channel and all its events?")) return;
    const res = await api("/api/channels/" + encodeURIComponent(ch.id), { method: "DELETE" });
    if (res.ok || res.status === 404) load();
    else if (res.status !== 401) errorEl.textContent = "Delete failed (" + res.status + ")";
  });
  return el(
    "div",
    { class: "item" },
    el("div", { class: "row" }, el("strong", {}, open), el("span", { class: "muted mono", text: ch.id }), del),
    el("div", { class: "muted", text: "Created " + new Date(ch.createdAt).toLocaleString() }),
    el("div", { class: "cmd" }, el("code", { text: ch.ingestUrl }), copyButton(() => ch.ingestUrl)),
  );
}

async function load() {
  errorEl.textContent = "";
  const res = await api("/api/channels");
  if (!res.ok) {
    if (res.status !== 401) errorEl.textContent = "Failed to load channels (" + res.status + ")";
    return;
  }
  const channels = await res.json();
  listEl.replaceChildren();
  if (channels.length === 0) listEl.append(el("div", { class: "muted", text: "No channels yet." }));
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
    errorEl.textContent = "Create failed (" + res.status + ")";
  }
});

setupTokenForm();
if (getToken()) load();
else showTokenForm();
