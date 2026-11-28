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

function showTokenForm() {
  document.getElementById("app").classList.add("hidden");
  document.getElementById("token-form").classList.remove("hidden");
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

async function api(path, init) {
  const opts = init ? { ...init } : {};
  opts.headers = { ...(opts.headers || {}), Authorization: "Bearer " + (getToken() || "") };
  const res = await fetch(path, opts);
  if (res.status === 401) {
    clearToken();
    showTokenForm();
  }
  return res;
}

function copyButton(getText) {
  const btn = el("button", { type: "button", text: "Copy" });
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText());
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Failed";
    }
    setTimeout(() => (btn.textContent = "Copy"), 1500);
  });
  return btn;
}
