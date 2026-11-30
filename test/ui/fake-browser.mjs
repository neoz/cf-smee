// Runs the web UI scripts from public/ in a node:vm context with minimal fakes for the browser globals they use.
//
// The page scripts swallow errors on purpose (a failed fetch means "retry"), so a fake the harness lacks would
// otherwise look like a network failure. Instead, every read of a global, document member or element member that
// the fakes do not provide is recorded in page.missing, and assertFakesCovered() fails the test when it is not empty.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import vm from "node:vm";

export const TOKEN_KEY = "cf-smee-token";
export const REJECTED_KEY = "cf-smee-token-rejected";
const SETTLE_LIMIT_MS = 2000;
const loadedPages = [];

const readPublic = (file) => readFileSync(new URL("../../public/" + file, import.meta.url), "utf8");

// Elements start with the classes the page's HTML gives them, so "is hidden" checks start from the real state.
function initialClasses(html) {
  return new Map([...readPublic(html).matchAll(/\bid="([^"]+)"[^>]*?\bclass="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

// Wraps a fake so that reading a member it does not have is recorded as `<label>.<name>`.
function recordMissing(target, label, missing) {
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === "string" && key !== "then" && !(key in t)) missing.add(label + "." + key);
      return Reflect.get(t, key, receiver);
    },
  });
}

function fakeElement(missing) {
  const listeners = {};
  let parent = null;
  const classes = () => new Set(node.className.split(/\s+/).filter(Boolean));
  const writeClasses = (set) => (node.className = [...set].join(" "));
  const node = {
    className: "",
    textContent: "",
    value: "",
    attributes: {},
    children: [],
    offsetTop: 0,
    offsetHeight: 0,
    // classList is derived from className, because the page also assigns className directly.
    classList: {
      add: (c) => writeClasses(classes().add(c)),
      remove: (c) => {
        const set = classes();
        set.delete(c);
        writeClasses(set);
      },
      toggle: (c, force) => {
        const set = classes();
        const on = force === undefined ? !set.has(c) : Boolean(force);
        if (on) set.add(c);
        else set.delete(c);
        writeClasses(set);
        return on;
      },
      contains: (c) => classes().has(c),
    },
    get parentElement() {
      return (parent ??= fakeElement(missing));
    },
    setAttribute: (k, v) => (node.attributes[k] = String(v)),
    append: (...children) => node.children.push(...children),
    replaceChildren: (...children) => (node.children = children),
    focus() {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    fire: (type) => (listeners[type] ?? []).forEach((fn) => fn({ preventDefault() {} })),
    click: () => node.fire("click"),
  };
  return recordMissing(node, "element", missing);
}

export function loadPage({
  token,
  pathname = "/",
  fetch,
  scripts = ["common.js"],
  html = "index.html",
  sessionStorageThrows = false,
} = {}) {
  const store = new Map(token ? [[TOKEN_KEY, token]] : []);
  const session = new Map();
  const classesById = initialClasses(html);
  const elements = new Map();
  const windowListeners = {};
  const sockets = [];
  const missing = new Set();
  let timers = [];
  let fetchesInFlight = 0;

  class FakeWebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    // Records the call only; tests fire the close event themselves with emit("close").
    close() {
      this.closed = true;
    }
    emit(type, event = {}) {
      if (type === "open") this.readyState = FakeWebSocket.OPEN;
      if (type === "close") this.readyState = 3;
      (this.listeners[type] ?? []).forEach((fn) => fn(event));
    }
  }

  const fakeFetch =
    fetch ??
    (() => {
      missing.add("fetch");
      return Promise.reject(new Error("fetch is not faked in this test"));
    });

  const page = {
    store,
    session,
    reloads: 0,
    sockets,
    missing,
    element: (id) => {
      if (!elements.has(id)) {
        const node = fakeElement(missing);
        node.className = classesById.get(id) ?? "";
        elements.set(id, node);
      }
      return elements.get(id);
    },
    dispatch: (type, event) => (windowListeners[type] ?? []).forEach((fn) => fn(event)),
    // Runs each pending setTimeout callback once; callbacks scheduled meanwhile wait for the next call.
    runTimers: () => {
      const due = timers;
      timers = [];
      due.forEach((fn) => fn());
    },
    // Waits until no fake fetch is in flight and the page has reacted to the last one.
    settle: async () => {
      const deadline = Date.now() + SETTLE_LIMIT_MS;
      do {
        await nextMacrotask();
        if (Date.now() > deadline) throw new Error(`settle: ${fetchesInFlight} fake fetch(es) still pending`);
      } while (fetchesInFlight > 0);
    },
  };

  const contextObject = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    sessionStorage: {
      getItem: (k) => {
        if (sessionStorageThrows) throw new Error("sessionStorage is unavailable");
        return session.has(k) ? session.get(k) : null;
      },
      setItem: (k, v) => {
        if (sessionStorageThrows) throw new Error("sessionStorage is unavailable");
        session.set(k, String(v));
      },
      removeItem: (k) => {
        if (sessionStorageThrows) throw new Error("sessionStorage is unavailable");
        session.delete(k);
      },
    },
    document: recordMissing(
      { getElementById: page.element, createElement: () => fakeElement(missing) },
      "document",
      missing,
    ),
    location: { pathname, protocol: "http:", host: "example.com", reload: () => page.reloads++ },
    addEventListener: (type, fn) => (windowListeners[type] ??= []).push(fn),
    fetch: (...args) => {
      fetchesInFlight++;
      return Promise.resolve()
        .then(() => fakeFetch(...args))
        .finally(() => fetchesInFlight--);
    },
    WebSocket: FakeWebSocket,
    URLSearchParams,
    confirm: () => true,
    setTimeout: (fn) => timers.push(fn),
    setInterval: () => 0,
    clearInterval() {},
  };
  const context = vm.createContext(contextObject);
  // Globals the fakes lack: serve the context's own JavaScript built-ins, record everything else.
  const builtins = vm.runInContext(
    "Object.fromEntries(Object.getOwnPropertyNames(globalThis).map((k) => [k, globalThis[k]]))",
    context,
  );
  Object.setPrototypeOf(
    contextObject,
    new Proxy(
      {},
      {
        get(t, key) {
          if (typeof key !== "string") return undefined;
          if (Object.hasOwn(builtins, key)) return builtins[key];
          missing.add(key);
          return undefined;
        },
        has: (t, key) => typeof key === "string" && Object.hasOwn(builtins, key),
      },
    ),
  );
  for (const script of scripts) vm.runInContext(readPublic(script), context);
  page.run = (code) => vm.runInContext(code, context);
  loadedPages.push(page);
  return page;
}

// Fails when a page loaded since the last call read a browser API the fakes lack.
export function assertFakesCovered() {
  for (const page of loadedPages.splice(0)) {
    assert.deepEqual([...page.missing], [], "the page used browser APIs the fakes lack");
  }
}
