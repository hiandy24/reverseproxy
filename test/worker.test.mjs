import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";

const proxy = "https://proxy.example/";
const file = "https://origin.example/archive.zip";

function request(target, options) {
  return worker.fetch(new Request(proxy + target, options));
}

// Capture requests outside the assertions so a fetch retry cannot swallow failures.
function mockOrigin(t, respond) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = input instanceof Request && !init ? input : new Request(input, init);
    requests.push(req);
    return respond(req, requests.length);
  });
  return requests;
}

test("both URL formats preserve signed parameters, escapes and an upstream url parameter", async t => {
  const target = "https://origin.example/a%2Fb?sig=%2B+%26%23%252F&url=https%3A%2F%2Fother.example&x=1&x=2";
  const calls = mockOrigin(t, () => new Response("ok"));
  for (const path of [target, "?url=" + encodeURIComponent(target)]) {
    const res = await request(path);
    assert.equal(await res.text(), "ok");
  }
  assert.deepEqual(calls.map(r => r.url), [target, target]);
});

test("a cross-origin 303 keeps resume headers but drops authorization", async t => {
  const target = "https://cdn.example/asset?sig=a%2Fb%2B%3D";
  const bytes = Uint8Array.of(0, 255, 128);
  const headers = {
    "Content-Range": "bytes 5-7/8",
    "Accept-Ranges": "bytes",
    ETag: '"v1"',
    "Content-Disposition": 'attachment; filename="archive.zip"',
  };
  const calls = mockOrigin(t, (_, n) => n === 1
    ? Response.redirect(target, 303)
    : new Response(bytes, { status: 206, headers }));
  const res = await request(file, {
    headers: { Range: "bytes=5-", "If-Range": '"v1"', Authorization: "Bearer fixture" },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.get("Authorization"), "Bearer fixture");
  assert.equal(calls[1].url, target);
  assert.equal(calls[1].headers.has("Authorization"), false);
  for (const req of calls) {
    assert.equal(req.headers.get("Range"), "bytes=5-");
    assert.equal(req.headers.get("If-Range"), '"v1"');
  }
  assert.equal(res.status, 206);
  const exposed = res.headers.get("Access-Control-Expose-Headers").toLowerCase().split(/\s*,\s*/);
  for (const [name, value] of Object.entries(headers)) {
    assert.equal(res.headers.get(name), value);
    assert.ok(exposed.includes(name.toLowerCase()), name);
  }
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test("an unsatisfiable range preserves 416 and the upstream file size", async t => {
  const calls = mockOrigin(t, () => new Response(null, {
    status: 416, headers: { "Content-Range": "bytes */8" },
  }));
  const res = await request(file, { headers: { Range: "bytes=9-" } });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get("Content-Range"), "bytes */8");
  assert.equal(calls.length, 1);
});

test("GET recovers from a transient 503", async t => {
  const calls = mockOrigin(t, (_, n) => n === 1
    ? new Response(null, { status: 503 })
    : new Response("download"));
  const res = await request(file);
  assert.equal(calls.length, 2);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "download");
});

test("persistent upstream failures stop after one retry", async t => {
  const calls = mockOrigin(t, () => { throw new Error("Connection reset"); });
  const res = await request(file);
  assert.equal(calls.length, 2);
  assert.ok(res.status >= 500);
});

test("Retry-After is returned to the client without an immediate retry", async t => {
  const calls = mockOrigin(t, () => new Response(null, {
    status: 503, headers: { "Retry-After": "60" },
  }));
  const res = await request(file);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), "60");
  assert.equal(calls.length, 1);
});

test("MCP POST forwards the session and payload once, even on 503", async t => {
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const headers = {
    Authorization: "Bearer fixture",
    "Mcp-Session-Id": "test-session",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const calls = mockOrigin(t, () => new Response(null, { status: 503 }));
  const res = await request("https://origin.example/mcp", { method: "POST", headers, body });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(await calls[0].text(), body);
  for (const [name, value] of Object.entries(headers)) {
    assert.equal(calls[0].headers.get(name), value);
  }
  assert.equal(res.status, 503);
});

test("HTML attachments retain their original links and bytes", async t => {
  const content = '<a href="manual.pdf">manual</a>';
  mockOrigin(t, () => new Response(content, {
    headers: { "Content-Type": "text/html", "Content-Disposition": "attachment" },
  }));
  const res = await request("https://origin.example/index.html");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), content);
});

test("invalid and non-HTTP targets are rejected before contacting an origin", async t => {
  const calls = mockOrigin(t, () => new Response());
  for (const target of ["?url=invalid", "?url=ftp%3A%2F%2Forigin.example", "https://"]) {
    const res = await request(target);
    assert.ok(res.status >= 400 && res.status < 500, target);
  }
  assert.equal(calls.length, 0);
});

test("a redirect loop ends in a bounded error", async t => {
  const calls = mockOrigin(t, (_, n) => n <= 20
    ? Response.redirect(file, 302)
    : new Response("loop limit exceeded"));
  const res = await request(file);
  assert.ok(res.status >= 400);
  assert.ok(calls.length > 0 && calls.length <= 20);
});

test("browser resume preflight is answered without fetching the file", async t => {
  const calls = mockOrigin(t, () => new Response(null, { status: 405 }));
  const res = await request(file, { method: "OPTIONS", headers: {
    Origin: "https://client.example",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "Range, If-Range",
  } });
  assert.equal(res.status, 204);
  assert.match(res.headers.get("access-control-allow-headers"), /if-range/i);
  assert.equal(calls.length, 0);
});

test("a changed file returned as 200 must not be relabeled as a partial response", async t => {
  mockOrigin(t, () => new Response("new data", { headers: { ETag: '"new"' } }));
  const res = await request(file, { headers: { Range: "bytes=4-", "If-Range": '"old"' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-range"), null);
  assert.equal(await res.text(), "new data");
});
