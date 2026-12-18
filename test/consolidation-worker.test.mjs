import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://fast.example.invalid";
const current = source.match(/^const CACHE = "([^"]+)";$/m)[1];

function fixture() {
  const handlers = new Map(), stores = new Map(), deleted = [], requests = [], navigated = [];
  let network = async () => { throw new Error("offline"); }, broken = false;
  let claimed = 0, skipped = 0, focused = 0;
  const store = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const self = {
    location: { origin }, addEventListener: (name, fn) => handlers.set(name, fn),
    skipWaiting: async () => { skipped++; },
    clients: {
      claim: async () => { claimed++; },
      matchAll: async () => [
        { url: origin + "/apps/git/", navigate: async () => { throw new Error("sibling navigation"); } },
        { url: origin + "/", navigate: async url => navigated.push(url), focus: async () => { focused++; } }
      ],
      openWindow: async url => navigated.push(url)
    }
  };
  const caches = {
    keys: async () => { if (broken) throw new Error("storage"); return [...stores.keys()]; },
    delete: async name => { deleted.push(name); return stores.delete(name); },
    open: async name => {
      if (broken) throw new Error("storage");
      const entries = store(name);
      return { put: async (req, res) => entries.set(req.url, res), match: async req => entries.get(req.url)?.clone(), delete: async req => entries.delete(req.url) };
    }
  };
  runInNewContext(source, { self, caches, URL, Response, fetch: async (req, opts) => { requests.push({ req, opts }); return network(req, opts); } });
  const event = (name, props = {}) => {
    let promise;
    handlers.get(name)({ ...props, waitUntil: p => { promise = p; }, respondWith: p => { promise = p; } });
    return promise;
  };
  const request = (path, opts = {}) => ({ url: new URL(path, origin).href, method: "GET", headers: new Headers(), mode: "cors", ...opts });
  return { stores, store, deleted, requests, navigated, event, request,
    setNetwork: fn => { network = fn; }, failStorage: () => { broken = true; },
    counts: () => ({ claimed, skipped, focused }) };
}
const publicResponse = () => new Response("public metadata", { headers: { "cache-control": "public, max-age=60" } });

test("activation deletes only old FAST cache generations and install never precaches the shell", async () => {
  const f = fixture();
  for (const name of ["devmoter-fast-v23", "devmoter-fast-v24-build1", "devmoter-home-v1", "git-cache", "devmoter-fast-other"]) f.store(name);
  await f.event("install");
  assert.equal(f.store(current).size, 0);
  assert.equal(f.requests.length, 0);
  await f.event("activate");
  assert.deepEqual(f.deleted.sort(), ["devmoter-fast-v23", "devmoter-fast-v24-build1"]);
  assert.deepEqual(f.counts(), { claimed: 1, skipped: 1, focused: 0 });
});

test("sibling applications, API, login, other origins and non-GET bypass the worker", () => {
  const f = fixture();
  for (const path of ["/apps", "/apps/git/", "/api", "/api/chat", "/login.html", "/login.js", "/pair.html", "/pair.js", "/sw.js", "https://other.example.invalid/"]) {
    assert.equal(f.event("fetch", { request: f.request(path) }), undefined, path);
  }
  assert.equal(f.event("fetch", { request: f.request("/", { method: "POST" }) }), undefined);
  assert.equal(f.requests.length, 0);
});

test("authenticated shell and arbitrary pages never persist or replay even with a public response", async () => {
  const f = fixture();
  for (const path of ["/", "/assets/app.js", "/preview/private"]) {
    const request = f.request(path);
    f.setNetwork(publicResponse);
    assert.equal((await f.event("fetch", { request })).status, 200);
    assert.equal(f.store(current).has(request.url), false);
    f.store(current).set(request.url, publicResponse());
    f.store("devmoter-fast-v23").set(request.url, publicResponse());
    f.setNetwork(async () => { throw new Error("offline"); });
    const response = await f.event("fetch", { request });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("only public metadata is cached without credentials; private response evicts it", async () => {
  const f = fixture(), request = f.request("/manifest.webmanifest");
  f.setNetwork(publicResponse);
  await f.event("fetch", { request });
  assert.equal(f.requests[0].opts.credentials, "omit");
  assert.equal(f.store(current).has(request.url), true);
  f.setNetwork(async () => { throw new Error("offline"); });
  assert.equal(await (await f.event("fetch", { request })).text(), "public metadata");
  f.setNetwork(() => new Response("private", { headers: { "cache-control": "public, no-store" } }));
  await f.event("fetch", { request });
  assert.equal(f.store(current).has(request.url), false);
  f.setNetwork(async () => { throw new Error("offline"); });
  assert.equal((await f.event("fetch", { request })).status, 503);
});

test("query strings, authorization and navigation do not qualify as public metadata", async () => {
  const f = fixture();
  f.setNetwork(publicResponse);
  for (const request of [f.request("/icon-192.png?x=1"), f.request("/icon-192.png", { headers: new Headers({ authorization: "fixture" }) }), f.request("/icon-192.png", { mode: "navigate" })]) {
    await f.event("fetch", { request });
    assert.equal(f.store(current).has(request.url), false);
    assert.equal(f.requests.at(-1).opts.credentials, undefined);
  }
});

test("storage failure does not prevent activation or successful network response", async () => {
  const f = fixture();
  f.failStorage();
  await f.event("install");
  await f.event("activate");
  assert.equal(f.counts().claimed, 1);
  f.setNetwork(publicResponse);
  assert.equal((await f.event("fetch", { request: f.request("/icon-192.png") })).status, 200);
  f.setNetwork(async () => { throw new Error("offline"); });
  assert.equal((await f.event("fetch", { request: f.request("/icon-192.png") })).status, 503);
});

test("notifications cannot navigate sibling applications or external origins", async () => {
  const f = fixture();
  for (const url of ["/apps/git/", "https://other.example.invalid/", "/session/123"]) {
    await f.event("notificationclick", { notification: { close() {}, data: { url } } });
  }
  assert.deepEqual(f.navigated, [origin + "/", origin + "/", origin + "/session/123"]);
  assert.equal(f.counts().focused, 3);
});
