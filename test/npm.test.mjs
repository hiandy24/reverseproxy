import assert from "node:assert/strict";
import test from "node:test";
import { isNpmTarball, npm } from "../npm.js";

const origin = "https://proxy.example";
const registry = "https://registry.npmjs.org";
const run = (path, download, init) => {
  const url = new URL(origin + path);
  return npm(new Request(url, init), url, download);
};

test("npm metadata rewrites split tarball URLs, preserving Unicode, integrity and signatures", async () => {
  const path = "/@types/node/-/node-22.0.0.tgz";
  const dist = { tarball: registry + path, integrity: "sha512-abc", signatures: [{ sig: "xyz" }] };
  const data = { description: "📦包".repeat(32), homepage: registry + path, versions: { "22.0.0": { dist } } };
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const accept = "application/vnd.npm.install-v1+json";
  let i = 0;
  const response = await run("/npm/@types%2fnode", (target, options) => {
    assert.equal(target.href, registry + "/@types%2fnode");
    assert.deepEqual(options, { metadata: true, accept });
    return new Response(new ReadableStream({
      pull(controller) {
        if (i === bytes.length) return controller.close();
        controller.enqueue(bytes.subarray(i, ++i));
      },
    }), { headers: { "Content-Type": accept, ETag: '"old"', "Content-Length": bytes.length } });
  }, { headers: { Accept: accept + ", application/json" } });
  dist.tarball = origin + "/npm" + path;
  assert.deepEqual(await response.json(), data);
  assert.equal(response.headers.get("Content-Length"), null);
  assert.equal(response.headers.get("ETag"), null);
});

test("npm tarballs, including lockfile paths without the registry prefix, pass through intact", async () => {
  for (const path of ["/is-number/-/is-number-7.0.0.tgz", "/@types/node/-/node-22.0.0.tgz", "/npm/-/npm-10.0.0.tgz"]) {
    assert.ok(isNpmTarball(path));
    for (const prefix of ["", "/npm"]) {
      const artifact = new Response("partial", { status: 206 });
      assert.equal(await run(prefix + path, target => {
        assert.equal(target.href, registry + path);
        return artifact;
      }), artifact);
    }
  }
  for (const path of ["/other", "/https://example.org/-/pkg.tgz", "/foo/-/bar/baz.tgz"]) {
    assert.equal(isNpmTarball(path), false);
  }
});

test("npm registry is read-only, fixed-host and preserves upstream errors", async () => {
  const unexpected = () => assert.fail("Unexpected upstream request");
  assert.equal((await run("/npm/example", unexpected, { method: "PUT" })).status, 405);
  assert.equal((await run("/npm//other.example/path", unexpected)).status, 404);
  const error = new Response('{"error":"Not found"}', { status: 404 });
  assert.equal(await run("/npm/missing", () => error), error);
});
