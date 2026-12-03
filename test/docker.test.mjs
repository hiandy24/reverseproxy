import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const digest = "sha256:" + "a".repeat(64);
const media = "application/vnd.oci.image.index.v1+json";
const pull = (path, options) => worker.fetch(new Request("https://proxy.example/v2/" + path, options));

test("v2 ping, write rejection and malformed paths need no upstream request", async t => {
  const mock = t.mock.method(globalThis, "fetch", () => { throw new Error(); });
  assert.equal((await pull("")).headers.get("Docker-Distribution-API-Version"), "registry/2.0");
  assert.equal((await pull("library/test/blobs/uploads/", { method: "POST" })).status, 405);
  for (const path of ["_catalog", "ubuntu/manifests/latest", "a/b/blobs/latest",
    "org%2Fx/img/manifests/latest", "a/b/manifests/sha256:broken"]) {
    assert.ok((await pull(path)).status >= 400);
  }
  assert.equal(mock.mock.calls.length, 0);
});

test("anonymous pull grant is scoped and reused for manifest HEAD and GET", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", req => {
    if (new URL(req.url).hostname === "mirror.gcr.io") return new Response(null, { status: 404 });
    calls.push(req);
    if (calls.length === 1) return Response.json({ token: "anonymous", expires_in: 300 });
    return new Response(req.method === "HEAD" ? null : "{}", {
      headers: { "Content-Type": media, "Docker-Content-Digest": digest, "Content-Length": "2" },
    });
  });
  const headers = { Accept: media, Authorization: "Basic ignored", Cookie: "ignored" };
  for (const method of ["HEAD", "GET"]) {
    const res = await pull("library/ubuntu/manifests/24.04?ns=elsewhere.test", { method, headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("docker-content-digest"), digest);
    assert.equal(res.headers.get("content-type"), media);
    assert.equal(await res.text(), method === "HEAD" ? "" : "{}");
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.get("authorization"), null);
  const auth = new URL(calls[0].url);
  assert.equal(auth.origin, "https://auth.docker.io");
  assert.equal(auth.searchParams.get("scope"), "repository:library/ubuntu:pull");
  for (const req of calls.slice(1)) {
    assert.equal(req.url, "https://registry-1.docker.io/v2/library/ubuntu/manifests/24.04");
    assert.equal(req.headers.get("authorization"), "Bearer anonymous");
    assert.equal(req.headers.get("cookie"), null);
    assert.equal(req.headers.get("accept"), media);
  }
});

test("layer range follows signed HTTPS redirect without passing the grant to the CDN", async t => {
  const calls = [];
  const cdn = "https://cdn.example/asset?sig=%2F%26%3D";
  t.mock.method(globalThis, "fetch", req => {
    if (new URL(req.url).hostname === "mirror.gcr.io") return new Response(null, { status: 404 });
    calls.push(req);
    if (calls.length === 1) return Response.json({ token: "pull" });
    if (calls.length === 2) return Response.redirect(cdn, 307);
    return new Response("end", { status: 206, headers: { "Content-Range": "bytes 7-9/10" } });
  });
  const result = await pull("team/image/blobs/" + digest, { headers: { Range: "bytes=7-" } });
  assert.equal(result.status, 206);
  assert.equal(result.headers.get("content-range"), "bytes 7-9/10");
  assert.equal(await result.text(), "end");
  assert.equal(calls[2].url, cdn);
  assert.equal(calls[2].headers.get("authorization"), null);
  assert.equal(calls[2].headers.get("range"), "bytes=7-");
});

test("Docker Hub rate limits pass through and private repositories do not prompt for credentials", async t => {
  const responses = [
    new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
    Response.json({ token: "anonymous" }),
    new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }),
  ];
  t.mock.method(globalThis, "fetch", req => new URL(req.url).hostname === "mirror.gcr.io"
    ? new Response(null, { status: 404 }) : responses.shift());
  const path = "org/private/manifests/latest";
  const limited = await pull(path);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  const denied = await pull(path);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("www-authenticate"), null);
});

test("public mirror hit serves the original manifest without contacting Hub", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", req => {
    calls.push(req);
    return new Response("{}", { headers: { "Docker-Content-Digest": digest } });
  });
  const res = await pull("library/ubuntu/manifests/24.04", {
    headers: { Accept: media, Authorization: "Basic ignored" },
  });
  assert.equal(res.headers.get("x-docker-source"), "mirror.gcr.io");
  assert.equal(res.headers.get("docker-content-digest"), digest);
  assert.equal(await res.text(), "{}");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.equal(calls[0].headers.get("accept"), media);
});
