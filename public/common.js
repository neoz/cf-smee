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

function showTokenForm(rejected) {
  document.getElementById("app").classList.add("hidden");
  document.getElementById("forget-token").classList.add("hidden");
  document.getElementById("token-form").classList.remove("hidden");
  document.getElementById("token-error").classList.toggle("hidden", !rejected);
  document.getElementById("token-input").focus();
}

function setupTokenForm() {
  document.getElementById("token-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const value = document.getElementById("token-input").value.trim();
    if (!value) return;
    setToken(value);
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
  opts.headers = { ...(opts.headers || {}), Authorization: "Bearer " + (getToken() || "") };
  const res = await fetch(path, opts);
  if (res.status === 401) {
    clearToken();
    showTokenForm(true);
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
