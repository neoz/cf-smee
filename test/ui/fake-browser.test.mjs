// Tests for the fake browser harness itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPage } from "./fake-browser.mjs";

test("browser APIs the fakes lack are recorded instead of failing silently", () => {
  const page = loadPage();
  page.run(`
    try { navigator.clipboard.writeText("x"); } catch {}
    try { document.getElementById("app").scrollIntoView(); } catch {}
    try { document.queryCommandSupported("copy"); } catch {}
  `);
  assert.deepEqual([...page.missing].sort(), ["document.queryCommandSupported", "element.scrollIntoView", "navigator"]);
  page.missing.clear();
});

test("settle waits for a fake fetch that resolves later", async () => {
  const fetch = () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, status: 200 }), 20));
  const page = loadPage({ fetch });
  page.run(`fetch("/later").then(() => { globalThis.done = true; })`);
  await page.settle();
  assert.equal(page.run("globalThis.done"), true);
});
