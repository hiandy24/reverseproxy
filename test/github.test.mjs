import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const proxy = "https://proxy.example/";
const gh = "gh/owner/repo";
const release = "/releases/download/v1/file.zip";
const origin = "https://github.com/owner/repo";
const cdn = "https://release-assets.githubusercontent.com/assets/1";

function request(path, init) {
  return worker.fetch(new Request(proxy + path, init));
}

function upstream(t, respond = () => new Response("ok")) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (req) => {
    calls.push(req);
    return respond(req, calls.length);
  });
  return calls;
}

test("explicit archives skip the redirect, ambiguous refs go through GitHub", async t => {
  const sha = "abc1".repeat(10);
  const calls = upstream(t);
  for (const file of ["refs/heads/fix%2Fdocs.zip", "refs/tags/v1.tar.gz", sha + ".zip", "v1.zip"]) {
    await request(gh + "/archive/" + file);
  }
  const base = "https://codeload.github.com/owner/repo/";
  assert.deepEqual(calls.map(r => r.url), [
    base + "zip/refs/heads/fix%2Fdocs", base + "tar.gz/refs/tags/v1",
    base + "zip/" + sha, origin + "/archive/v1.zip",
  ]);
});

test("blob and raw return original file bytes with a UTF-8 attachment name", async t => {
  const file = encodeURIComponent("文档 %.html");
  const content = '<a href="other.html">link</a>';
  const calls = upstream(t, () => new Response(content, { headers: { "Content-Type": "text/html" } }));
  for (const route of ["blob", "raw"]) {
    const result = await request(gh + "/" + route + "/main/docs/" + file);
    assert.equal(await result.text(), content);
    assert.equal(result.headers.get("content-disposition"), "attachment; filename*=UTF-8''" + file);
  }
  assert.deepEqual(calls.map(r => r.url),
    Array(2).fill("https://raw.githubusercontent.com/owner/repo/main/docs/" + file));
});

test("expired signed asset is re-resolved once, keeping resume validators and bytes", async t => {
  const expired = cdn + "?se=2020-01-01T00%3A00%3A00Z";
  const fresh = cdn + "?sig=%2F%2B%3D";
  const headers = { "Content-Range": "bytes 2-3/4", ETag: '"v1"',
    "Content-Disposition": 'attachment; filename="file.zip"' };
  const calls = upstream(t, (_, n) => {
    if (n === 1 || n === 3) return Response.redirect(n === 1 ? expired : fresh);
    if (n === 2) return new Response(null, { status: 403 });
    return new Response(Uint8Array.of(0, 255), { status: 206, headers });
  });
  const result = await request(gh + release, { headers: { Range: "bytes=2-", "If-Range": '"v1"' } });
  assert.deepEqual(calls.map(r => r.url), [origin + release, expired, origin + release, fresh]);
  for (const r of calls) {
    assert.equal(r.headers.get("range"), "bytes=2-");
    assert.equal(r.headers.get("if-range"), '"v1"');
  }
  assert.equal(result.status, 206);
  for (const [k, v] of Object.entries(headers)) assert.equal(result.headers.get(k), v);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), Uint8Array.of(0, 255));
});

test("repeat expiry is bounded and Retry-After suppresses refresh", async t => {
  let limited = false;
  const calls = upstream(t, (r, n) => n <= 6 && r.url === origin + release
    ? Response.redirect(cdn + "?se=2020-01-01")
    : new Response(null, { status: 403, headers: limited ? { "Retry-After": "60" } : {} }));
  assert.equal((await request(gh + release)).status, 403);
  assert.equal(calls.length, 4);
  limited = true;
  assert.equal((await request(gh + release)).headers.get("retry-after"), "60");
  assert.equal(calls.length, 6);
});

test("latest release follows GitHub redirects and preserves an unsatisfiable range", async t => {
  const calls = upstream(t, (_, n) => {
    if (n === 1) return Response.redirect(origin + release);
    if (n === 2) return Response.redirect(cdn);
    return new Response(null, { status: 416, headers: { "Content-Range": "bytes */4" } });
  });
  const result = await request(gh + "/releases/latest/download/file.zip", { headers: { Range: "bytes=8-" } });
  assert.equal(calls.length, 3);
  assert.equal(result.status, 416);
  assert.equal(result.headers.get("content-range"), "bytes */4");
});

test("GitHub download redirects cannot leave the allowed HTTPS origins", async t => {
  const urls = ["https://github.com.example/asset", "http://github.com/asset", "https://github.com:444/asset"];
  const calls = upstream(t, (_, n) => Response.redirect(urls[n - 1]));
  for (let i = 0; i < urls.length; i++) {
    assert.ok((await request(gh + release)).status >= 400);
    assert.equal(calls.length, i + 1);
  }
});

test("Git discovery and upload-pack keep protocol headers and payload without credentials or POST retries", async t => {
  const calls = upstream(t, r => new Response(null, { status: r.method === "POST" ? 503 : 200 }));
  const discovery = ".git/info/refs?service=git-upload-pack";
  const rpc = ".git/git-upload-pack";
  const headers = { "Git-Protocol": "version=2", Authorization: "Bearer fixture", Cookie: "test=value" };
  await request(gh + discovery, { headers });
  const type = "application/x-git-upload-pack-request";
  const result = await request(gh + rpc, { method: "POST", body: "0000", headers: { ...headers, "Content-Type": type } });
  assert.equal(result.status, 503);
  assert.deepEqual(calls.map(r => r.url), [origin + discovery, origin + rpc]);
  for (const r of calls) {
    assert.equal(r.headers.get("git-protocol"), "version=2");
    assert.equal(r.headers.has("authorization"), false);
    assert.equal(r.headers.has("cookie"), false);
  }
  assert.equal(calls[1].headers.get("content-type"), type);
  assert.equal(await calls[1].text(), "0000");
});

test("public shortcut rejects writes, unexpected queries and unsupported routes", async t => {
  const calls = upstream(t);
  for (const [suffix, method] of [
    [".git/info/refs?service=git-receive-pack", "GET"], [".git/git-receive-pack", "POST"],
    [".git/git-upload-pack", "GET"], [release, "POST"], [release + "?x=y", "GET"],
    ["/issues", "GET"],
  ]) {
    const { status } = await request(gh + suffix, { method });
    assert.ok(status >= 400 && status < 500, suffix);
  }
  assert.equal(calls.length, 0);
});

test("generic GitHub links keep signed query parameters verbatim", async t => {
  const calls = upstream(t);
  const url = origin + "/archive/refs/heads/main.zip?sig=%2F+%252F%26&x=1&x=2";
  for (const path of [url, "?url=" + encodeURIComponent(url)]) await request(path);
  assert.deepEqual(calls.map(r => r.url), [url, url]);
});

test("existing anonymous archive URLs also skip the redirect; authenticated URLs do not", async t => {
  const calls = upstream(t);
  const url = origin + "/archive/refs/heads/main.zip";
  for (const path of [url, "?url=" + encodeURIComponent(url)]) await request(path);
  await request(url, { headers: { Authorization: "Bearer fixture" } });
  const direct = "https://codeload.github.com/owner/repo/zip/refs/heads/main";
  assert.deepEqual(calls.map(r => r.url), [direct, direct, url]);
  assert.equal(calls.at(-1).headers.get("authorization"), "Bearer fixture");
});

test("the public route rejects login prompts and unexpected download pages", async t => {
  upstream(t, (_, n) => n === 1
    ? new Response(null, { status: 401, headers: { "WWW-Authenticate": "Basic" } })
    : new Response("login", { headers: { "Content-Type": "text/html" } }));
  const git = await request(gh + ".git/info/refs?service=git-upload-pack");
  assert.equal(git.status, 403);
  assert.equal(git.headers.has("www-authenticate"), false);
  assert.equal((await request(gh + release)).status, 502);
});
