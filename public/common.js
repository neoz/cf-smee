"use strict";

const TOKEN_KEY = "cf-smee-token";

function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setToken(t) {
  try {
    localStorage.setItem(TOKEN_KEY, t);
  } catch {
    // storage unavailable; the token will be requested again on reload
  }
}

function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

// One-shot note that the token was rejected, so the page reloaded after a 401 can say so.
const REJECTED_KEY = "cf-smee-token-rejected";

function markTokenRejected() {
  try {
    sessionStorage.setItem(REJECTED_KEY, "1");
  } catch {
    // storage unavailable; the reloaded page shows the form without saying why
  }
}

// Returns whether the token was rejected, and forgets it.
function takeTokenRejected() {
  try {
    const rejected = sessionStorage.getItem(REJECTED_KEY) !== null;
    sessionStorage.removeItem(REJECTED_KEY);
    return rejected;
  } catch {
    return false;
  }
}

// Builds a DOM element; all text goes through textContent, never innerHTML.
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (k === "text") node.textContent = v;
      else if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function showTokenForm() {
  document.getElementById("app").classList.add("hidden");
  document.getElementById("forget-token").classList.add("hidden");
  document.getElementById("token-form").classList.remove("hidden");
  document.getElementById("token-error").classList.toggle("hidden", !takeTokenRejected());
  document.getElementById("token-input").focus();
}

function setupTokenForm() {
  // A page that starts with a token was not rejected, even if a flag was left by a reload another tab overtook.
  if (getToken()) takeTokenRejected();
  document.getElementById("token-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const value = document.getElementById("token-input").value.trim();
    if (!value) return;
    setToken(value);
    // A flag left from an earlier rejection must not mark the new token as rejected.
    takeTokenRejected();
    location.reload();
  });
}

// Reloading after clearing leaves no socket open and no token-derived data on the page.
function setupForgetButton() {
  document.getElementById("forget-token").addEventListener("click", () => {
    clearToken();
    location.reload();
  });
  // Back/Forward can restore a page from the cache with its old data after the token was forgotten.
  addEventListener("pageshow", (e) => {
    if (e.persisted && !getToken()) location.reload();
  });
  // Forgetting the token in another tab must stop this one too; a null key means storage was cleared.
  addEventListener("storage", (e) => {
    if ((e.key === TOKEN_KEY || e.key === null) && !getToken()) location.reload();
  });
}

async function api(path, init) {
  const opts = init ? { ...init } : {};
  const sentToken = getToken();
  opts.headers = { ...(opts.headers || {}), Authorization: "Bearer " + (sentToken || "") };
  const res = await fetch(path, opts);
  if (res.status === 401) {
    // Only the token this request carried was rejected; a token stored since then (or its removal) stands.
    if (getToken() === sentToken) {
      clearToken();
      markTokenRejected();
    }
    // Reloading leaves no socket open and nothing fetched with the rejected token on the page.
    location.reload();
  }
  return res;
}

function copyButton(getText, label = "Copy", className = "btn") {
  const btn = el("button", { type: "button", class: className, text: label });
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText());
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Copy failed";
    }
    setTimeout(() => (btn.textContent = label), 1500);
  });
  return btn;
}

// A command block with its own copy button.
function codeLine(text) {
  return [el("code", { text }), copyButton(() => text)];
}
