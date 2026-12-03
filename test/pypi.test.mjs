import test from "node:test";
import assert from "node:assert/strict";
import { pypi } from "../pypi.js";

function route(path, download, method = "GET") {
  const url = new URL("/pypi/" + path, "https://proxy.example");
  return pypi(new Request(url, { method }), url, download);
}

test("pip index preserves hashes and wheel metadata while keeping links on the proxy", async t => {
  const attributes = [
    { href: "https://files.pythonhosted.org/packages/ab/test.whl#sha256=abc", "data-core-metadata": "sha256=xyz" },
    { href: "../other/" },
    { href: "https://other.example/test.whl" },
  ];
  // Node has no HTMLRewriter. Exercise the actual element callback.
  globalThis.HTMLRewriter = class {
    on(selector, handler) {
      assert.equal(selector, "a[href]");
      this.handler = handler;
      return this;
    }
    transform(response) {
      for (const item of attributes) {
        this.handler.element({
          getAttribute: key => item[key],
          setAttribute(key, value) { item[key] = value; },
          removeAttribute(key) { delete item[key]; },
        });
      }
      return response;
    }
  };
  t.after(() => { delete globalThis.HTMLRewriter; });
  const result = await route("simple/My_Package/", (target, options) => {
    assert.equal(target.href, "https://pypi.org/simple/my-package/");
    assert.deepEqual(options, { metadata: true, accept: "text/html" });
    return new Response("", { headers: { "Content-Type": "text/html", ETag: '"origin"' } });
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.has("etag"), false);
  assert.deepEqual(attributes, [
    { href: "/pypi/files/packages/ab/test.whl#sha256=abc", "data-core-metadata": "sha256=xyz" },
    { href: "/pypi/simple/other/" },
    {},
  ]);
});

test("pip wheel sidecars use the package download path", async () => {
  const response = await route("files/packages/ab/test.whl.metadata", target => {
    assert.equal(target.href, "https://files.pythonhosted.org/packages/ab/test.whl.metadata");
    return new Response("Name: test");
  });
  assert.equal(await response.text(), "Name: test");
});

test("pip routes reject writes and external paths and preserve missing package status", async () => {
  const unexpected = () => assert.fail("unexpected download");
  assert.equal((await route("simple/test/", unexpected, "POST")).status, 405);
  assert.equal((await route("files//other.example/file.whl", unexpected)).status, 400);
  assert.equal((await route("files/packages/%2fother", unexpected)).status, 400);
  assert.equal((await route("simple/missing/", () => new Response(null, { status: 404 }))).status, 404);
});
