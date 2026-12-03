const HUB = "https://registry-1.docker.io";
const API = { "Docker-Distribution-API-Version": "registry/2.0" };
const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[\w][\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// Only anonymous, pull-scoped grants live here. Never store client credentials
// or stream objects across Worker invocations.
const grants = new Map();

function failure(status, code, message, headers = {}) {
  return Response.json({ errors: [{ code, message }] }, {
    status, headers: { ...API, "Cache-Control": "no-store", ...headers },
  });
}

async function anonymousGrant(repository, send) {
  const cached = grants.get(repository);
  if (cached && Date.now() < cached.expires) return cached.token;

  const url = new URL("https://auth.docker.io/token");
  url.searchParams.set("service", "registry.docker.io");
  url.searchParams.set("scope", "repository:" + repository + ":pull");
  const response = await send(url, "GET", new Headers({ Accept: "application/json" }));
  if (response.status !== 200) {
    const retry = response.headers.get("retry-after");
    response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      return failure(429, "TOOMANYREQUESTS", "Docker Hub rate limit", retry ? { "Retry-After": retry } : {});
    }
    return failure(502, "UNKNOWN", "Docker Hub anonymous authorization failed");
  }
  const data = await response.json();
  const token = data.token || data.access_token;
  if (typeof token !== "string" || !token || token.length > 16384) {
    return failure(502, "UNKNOWN", "Invalid Docker Hub response");
  }

  const issued = Date.parse(data.issued_at);
  const now = Date.now();
  const start = Number.isFinite(issued) ? Math.min(now, issued) : now;
  const expires = Math.min(now + 120_000, start + (Number(data.expires_in ?? 60) - 15) * 1000);
  if (expires > now) {
    if (grants.size >= 32) grants.delete(grants.keys().next().value);
    grants.set(repository, { token, expires });
  }
  return token;
}

export async function docker(request, url, send) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return failure(405, "UNSUPPORTED", "Read-only Docker Hub proxy", { Allow: "GET, HEAD" });
  }
  if (url.pathname === "/v2/" || url.pathname === "/v2") {
    return new Response(request.method === "HEAD" ? null : "{}", {
      headers: { ...API, "Content-Type": "application/json" },
    });
  }
  const path = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
  if (!path) return failure(404, "UNSUPPORTED", "Only manifest and blob reads are supported");
  const [, repository, kind, ref] = path;
  if (!repository.includes("/") || repository.length > 255
      || !repository.split("/").every(part => COMPONENT.test(part))) {
    return failure(400, "NAME_INVALID", "Specify namespace/image, such as library/ubuntu");
  }
  if (!DIGEST.test(ref) && !(kind === "manifests" && TAG.test(ref))) {
    return failure(400, "DIGEST_INVALID", "Expected a manifest tag or sha256 digest");
  }

  // Build both URLs locally. Do not accept a client-specified auth realm,
  // namespace override, token, query parameters or upstream registry.
  const headers = new Headers();
  for (const name of ["accept", "range", "if-range", "if-match", "if-none-match"]) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  // Google caches popular public Hub images. Query it anonymously before
  // using the shared Cloudflare egress address's Docker Hub pull quota.
  const mirror = new URL(url.pathname, "https://mirror.gcr.io");
  const cached = await send(mirror, request.method, headers, kind === "blobs");
  if ([200, 206, 304, 412, 416].includes(cached.status)) {
    return imageResponse(cached, request.method, "mirror.gcr.io");
  }
  cached.body?.cancel().catch(() => {});

  const token = await anonymousGrant(repository, send);
  if (token instanceof Response) return token;
  headers.set("authorization", "Bearer " + token);
  const target = new URL(url.pathname, HUB);
  const upstream = await send(target, request.method, headers, kind === "blobs");
  if (upstream.status === 401) {
    grants.delete(repository);
    upstream.body?.cancel().catch(() => {});
    return failure(403, "DENIED", "Docker Hub requires authorization or the repository does not exist");
  }
  return imageResponse(upstream, request.method, "registry-1.docker.io");
}

function imageResponse(upstream, method, source) {
  const result = new Response(method === "HEAD" ? null : upstream.body, upstream);
  result.headers.set("X-Docker-Source", source);
  for (const name of ["set-cookie", "www-authenticate", "location", "cdn-cache-control",
    "cloudflare-cdn-cache-control"]) result.headers.delete(name);
  result.headers.set("Docker-Distribution-API-Version", "registry/2.0");
  result.headers.set("Cache-Control", "private, no-store, no-transform");
  return result;
}
