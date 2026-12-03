// Anonymous files only. A small bound keeps a slow client from causing a
// large queue on the cloned stream. Larger packages use native passthrough.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TTL = 3600;

function eligible(request, target) {
  if (request.method !== "GET" || target.search || new URL(request.url).search) return false;
  for (const name of request.headers.keys()) {
    if (name.startsWith("if-") || ["range", "cookie", "authorization", "pragma"].includes(name)) return false;
  }
  if (/no-cache|no-store|max-age\s*=\s*0/i.test(request.headers.get("cache-control") || "")) return false;
  if (target.hostname === "raw.githubusercontent.com") {
    return /^\/[^/]+\/[^/]+\/[a-f0-9]{40}\/./i.test(target.pathname);
  }
  if (target.hostname === "files.pythonhosted.org") {
    return /^\/packages\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{56,64}\/[^/]+\.(whl|zip|tar\.gz)(\.metadata)?$/i.test(target.pathname);
  }
  return target.hostname === "registry.npmjs.org" && target.pathname.endsWith(".tgz");
}

function freshness(response, target) {
  const h = response.headers;
  const size = Number(h.get("content-length"));
  if (response.status !== 200 || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES
      || h.has("content-range") || h.has("content-encoding")
      || /text\/html/i.test(h.get("content-type") || "")) return 0;
  const raw = target.hostname === "raw.githubusercontent.com";
  // Public Raw requests never send credentials and always use identity encoding.
  const vary = (h.get("vary") || "").toLowerCase().split(",").map(name => name.trim());
  if (vary.some(name => name && name !== "accept-encoding" && !(raw && name === "authorization"))) return 0;
  const policy = h.get("cache-control") || "";
  if ((!raw && !/\bpublic\b/i.test(policy)) || /private|no-store|no-cache/i.test(policy)) return 0;
  if (h.has("set-cookie")) {
    // The npm CDN also sets a bot cookie on public immutable archives.
    // Never store it or cache a response that sets any application cookie.
    const cookies = h.getSetCookie ? h.getSetCookie() : h.getAll("Set-Cookie");
    if (target.hostname !== "registry.npmjs.org" || !/\bimmutable\b/i.test(policy)
        || !cookies.length || !cookies.every(cookie => cookie.startsWith("__cf_bm="))) return 0;
  }
  const match = policy.match(/\bs-maxage=(\d+)/i) || policy.match(/\bmax-age=(\d+)/i);
  if (!match) return 0;
  return Math.min(MAX_TTL, Number(match[1]) - Number(h.get("age") || 0));
}

export async function packageFile(request, target, ctx, load) {
  const cache = globalThis.caches?.default;
  let key;
  if (cache && ctx?.waitUntil && eligible(request, target)) {
    // Separate namespace, canonical target URL, and no client-specific headers.
    key = new Request(new URL("/_package_cache/v1/" + encodeURIComponent(target.href), request.url));
    try {
      const hit = await cache.match(key);
      if (hit) return { response: hit, status: "HIT" };
    } catch {
      key = null;
    }
  }
  const response = await load();
  const ttl = key && freshness(response, target);
  if (!(ttl > 0)) return { response, status: "BYPASS" };

  const copy = new Response(response.clone().body, response);
  for (const name of ["set-cookie", "age", "date", "expires", "cdn-cache-control", "cloudflare-cdn-cache-control"]) {
    copy.headers.delete(name);
  }
  copy.headers.set("cache-control", "public, max-age=" + ttl + ", no-transform");
  ctx.waitUntil(cache.put(key, copy).catch(() => {}));
  return { response, status: "MISS" };
}
