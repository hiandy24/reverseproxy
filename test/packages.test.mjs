import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const base = "https://proxy.example";
const tgz = "/npm/hello/-/hello-1.0.0.tgz";

test("only full, small, explicitly public package reads populate the cache", async t => {
  const entries = new Map();
  const pending = [];
  const ctx = { waitUntil: job => pending.push(job) };
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  globalThis.caches = { default: {
    async match(key) { return entries.get(key.url)?.clone(); },
    async put(key, value) { entries.set(key.url, value); },
  } };
  const calls = [];
  const headers = new Headers({
    "Content-Length": "4", "Cache-Control": "public, max-age=600", Age: "20",
  });
  t.mock.method(globalThis, "fetch", async req => {
    calls.push(req);
    return new Response("file", { headers });
  });
  async function read(extra = {}) {
    const res = await worker.fetch(new Request(base + tgz, { headers: extra }), {}, ctx);
    assert.equal(await res.text(), "file");
    await Promise.all(pending);
    return res.headers.get("X-Package-Cache");
  }
  assert.equal(await read(), "MISS");
  assert.match([...entries.values()][0].headers.get("cache-control"), /max-age=580/);
  assert.equal(await read(), "HIT");
  assert.equal(calls.length, 1);
  assert.equal(await read({ Range: "bytes=1-", "If-Range": '"old"' }), "BYPASS");
  assert.equal(calls.at(-1).headers.get("if-range"), '"old"');
  assert.equal(await read({ Authorization: "fixture", Cookie: "test" }), "BYPASS");
  assert.equal(calls.at(-1).headers.has("authorization"), false);
  assert.equal(calls.at(-1).headers.has("cookie"), false);
  entries.clear();
  headers.set("cache-control", "public, immutable, max-age=600");
  headers.set("set-cookie", "__cf_bm=fixture");
  assert.equal(await read(), "MISS");
  assert.equal([...entries.values()][0].headers.has("set-cookie"), false);
  entries.clear();
  headers.append("set-cookie", "session=fixture");
  assert.equal(await read(), "BYPASS");
  headers.delete("set-cookie");
  headers.set("content-length", "5000000");
  assert.equal(await read(), "BYPASS");
  headers.set("content-length", "4");
  headers.set("cache-control", "private, max-age=600");
  assert.equal(await read(), "BYPASS");
  assert.equal(entries.size, 0);
});

test("Maven Central serves relative artifact paths without replaying writes", async t => {
  const path = "org/example/tool/1.0/tool-1.0.jar";
  const calls = [];
  t.mock.method(globalThis, "fetch", async req => {
    calls.push(req.url);
    return new Response("jar");
  });
  const url = base + "/maven/" + path;
  assert.equal(await (await worker.fetch(new Request(url))).text(), "jar");
  assert.equal((await worker.fetch(new Request(url, { method: "PUT" }))).status, 405);
  assert.deepEqual(calls, ["https://maven-central.storage-download.googleapis.com/maven2/" + path]);
});

test("Raw cache shares only full public reads pinned to a commit", async t => {
  const entries = new Map();
  const previous = globalThis.caches;
  t.after(() => { globalThis.caches = previous; });
  globalThis.caches = { default: {
    async match(key) { return entries.get(key.url)?.clone(); },
    async put(key, value) { entries.set(key.url, value); },
  } };
  const headers = new Headers({ "Content-Length": "4", "Cache-Control": "max-age=300",
    Vary: "Authorization,Accept-Encoding", Age: "87" });
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    return new Response("data", { headers });
  });
  const sha = "a".repeat(40);
  async function read(path, reqHeaders) {
    const req = new Request(base + "/gh/o/r/" + path + "/file", { headers: reqHeaders });
    const res = await worker.fetch(req, {}, { waitUntil() {} });
    assert.equal(await res.text(), "data");
    return res.headers.get("X-GitHub-Cache");
  }
  assert.equal(await read("blob/" + sha), "MISS");
  assert.match([...entries.values()][0].headers.get("cache-control"), /max-age=213/);
  assert.equal(await read("raw/" + sha), "HIT");
  assert.equal(count, 1);
  for (const extra of [{ Range: "bytes=0-" }, { Authorization: "fixture" }, { "If-None-Match": '"v1"' }]) {
    assert.equal(await read("raw/" + sha, extra), "BYPASS");
  }
  assert.equal(await read("raw/main"), "BYPASS");
  entries.clear();
  for (const [key, value] of [["Content-Length", "5000000"], ["Set-Cookie", "a=b"],
    ["Vary", "*"], ["Cache-Control", "private, max-age=300"]]) {
    const original = headers.get(key);
    headers.set(key, value);
    assert.equal(await read("raw/" + sha), "BYPASS");
    if (original) headers.set(key, original);
    else headers.delete(key);
  }
});
