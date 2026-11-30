// Runs the web UI scripts from public/ in a node:vm context with minimal fakes for the browser globals they use.
import { readFileSync } from "node:fs";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import vm from "node:vm";

export const TOKEN_KEY = "cf-smee-token";

function fakeElement() {
  const listeners = {};
  let parent = null;
  const classes = () => new Set(node.className.split(/\s+/).filter(Boolean));
  const writeClasses = (set) => (node.className = [...set].join(" "));
  const node = {
    className: "",
    textContent: "",
    value: "",
    open: false,
    disabled: false,
    dataset: {},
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
      return (parent ??= fakeElement());
    },
    setAttribute: (k, v) => (node.attributes[k] = String(v)),
    append: (...children) => node.children.push(...children),
    replaceChildren: (...children) => (node.children = children),
    replaceWith() {},
    querySelectorAll: () => [],
    scrollIntoView() {},
    focus() {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    click: () => (listeners.click ?? []).forEach((fn) => fn({ preventDefault() {} })),
  };
  return node;
}

const readPublic = (file) => readFileSync(new URL("../../public/" + file, import.meta.url), "utf8");

// Elements start with the classes the page's HTML gives them, so "is hidden" checks start from the real state.
function initialClasses(html) {
  return new Map([...readPublic(html).matchAll(/\bid="([^"]+)"[^>]*?\bclass="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

export function loadPage({ token, pathname = "/", fetch, scripts = ["common.js"], html = "index.html" } = {}) {
  const store = new Map(token ? [[TOKEN_KEY, token]] : []);
  const classesById = initialClasses(html);
  const elements = new Map();
  const windowListeners = {};
  const sockets = [];
  let timers = [];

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
    send() {}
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

  const page = {
    store,
    reloads: 0,
    sockets,
    element: (id) => {
      if (!elements.has(id)) {
        const node = fakeElement();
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
    // Lets pending promise callbacks and fake fetches finish.
    settle: () => nextMacrotask(),
  };
  const context = vm.createContext({
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: {
      title: "",
      getElementById: page.element,
      createElement: () => fakeElement(),
      createDocumentFragment: () => fakeElement(),
    },
    location: { pathname, protocol: "http:", host: "example.com", reload: () => page.reloads++ },
    addEventListener: (type, fn) => (windowListeners[type] ??= []).push(fn),
    fetch: fetch ?? (() => Promise.reject(new Error("fetch is not faked in this test"))),
    WebSocket: FakeWebSocket,
    setTimeout: (fn) => timers.push(fn),
    setInterval: () => 0,
    clearInterval() {},
    confirm: () => true,
  });
  for (const script of scripts) vm.runInContext(readPublic(script), context);
  page.run = (code) => vm.runInContext(code, context);
  return page;
}
