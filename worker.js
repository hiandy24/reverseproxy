import { docker } from "./docker.js";
import { githubRoute, githubHost, expiredRelease, attachment } from "./github.js";
import { homePage } from "./home.js";
import { pypi } from "./pypi.js";
import { npm, isNpmTarball } from "./npm.js";
import { packageFile } from "./package-cache.js";

const CONFIG = {
  homepage: true,
  allowedDomains: [],
  blockedDomains: [],
};

const MAX_REDIRECTS = 8;
const HEADER_TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 250;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const TRANSIENT = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];
const DOWNLOAD_HEADERS = [
  "accept", "accept-encoding", "user-agent", "range", "if-range",
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
];
const EXPOSE_HEADERS = [
  "Accept-Ranges", "Content-Range", "Content-Length", "Content-Disposition",
  "ETag", "Last-Modified", "Retry-After", "Mcp-Session-Id",
];

export default {
  async fetch(request, env, ctx) {
    const proxy = new URL(request.url);
    if (CONFIG.homepage && proxy.pathname === "/" && !proxy.search && ["GET", "HEAD"].includes(request.method)) {
      return homePage(request.method);
    }

    const path = proxy.pathname;
    if (path === "/v2" || path.startsWith("/v2/")) {
      try {
        return await docker(request, proxy, (target, method, headers, blob) => {
          if (!isDomainAllowed(target.hostname)) return error(403, "Registry not allowed");
          const clean = new Request(target, { method, headers, signal: request.signal });
          return forward(clean, target, proxy, blob ? "blob" : "registry");
        });
      } catch {
        return error(502, "Docker Hub request failed");
      }
    }
    if (path.startsWith("/pypi/") || path.startsWith("/npm/") || path.startsWith("/maven/")
        || isNpmTarball(path)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Public package routes are read-only", {
          status: 405, headers: { Allow: "GET, HEAD" },
        });
      }
      try {
        const download = (target, options) => publicPackage(request, proxy, target, ctx, options);
        if (path.startsWith("/pypi/")) return await pypi(request, proxy, download);
        if (path.startsWith("/maven/")) {
          const artifact = path.slice("/maven/".length);
          if (!artifact || !/^[a-zA-Z0-9_+./~-]+$/.test(artifact) || proxy.search) {
            return error(400, "Expected a Maven Central artifact path");
          }
          return await download(new URL("https://maven-central.storage-download.googleapis.com/maven2/" + artifact));
        }
        return await npm(request, proxy, download);
      } catch {
        return error(502, "Package registry request failed");
      }
    }

    // URLSearchParams decodes the wrapper once. Decoding again breaks signed URLs.
    const raw = proxy.pathname === "/"
      ? proxy.searchParams.get("url")
      : proxy.pathname.slice(1) + proxy.search;
    const github = path.startsWith("/gh/") ? githubRoute(path, proxy.search) : null;
    if (path.startsWith("/gh/") && !github) return error(400, "Expected a public GitHub download or Git read");
    const target = parseTarget(github?.url || raw, proxy);
    if (!target) return error(400, "Invalid target URL");

    if (!isDomainAllowed(target.hostname)) return error(403, "Domain not allowed");

    // Browser download clients preflight If-Range. Only answer read-only requests.
    if (!github?.post && request.method === "OPTIONS"
        && ["GET", "HEAD"].includes(request.headers.get("access-control-request-method"))) {
      const names = (request.headers.get("access-control-request-headers") || "")
        .toLowerCase().split(",").map(name => name.trim());
      if (names.every(name => DOWNLOAD_HEADERS.includes(name))) {
        return new Response(null, { status: 204, headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, HEAD",
          "access-control-allow-headers": names.join(", "),
          "access-control-max-age": "600",
        } });
      }
    }

    try {
      if (github) return await publicGithub(request, target, proxy, ctx, github);
      // Existing public download links benefit too. Leave web pages, signed
      // URLs, authenticated calls and Git clients on the generic path.
      if (target.origin === "https://github.com" && !target.search
          && ["GET", "HEAD"].includes(request.method) && !request.headers.has("authorization")) {
        const route = githubRoute("/gh" + target.pathname, "");
        if (route?.kind === "archive" || route?.kind === "release") {
          return await publicGithub(request, new URL(route.url), proxy, ctx, route);
        }
      }
      return await forward(request, target, proxy);
    } catch {
      return error(502, "Upstream request failed");
    }
  },
};

function parseTarget(raw, proxy, base) {
  if (!raw) return null;
  try {
    const url = new URL(raw, base);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.replace(/\.$/, "");
    if (host === proxy.hostname.replace(/\.$/, "")) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function isDomainAllowed(hostname) {
  const host = hostname.replace(/\.$/, "");
  const matches = domain => host === domain || host.endsWith("." + domain);
  return !CONFIG.blockedDomains.some(matches)
    && (!CONFIG.allowedDomains.length || CONFIG.allowedDomains.some(matches));
}

function requestHeaders(request) {
  const headers = new Headers(request.headers);
  for (const name of [
    ...HOP_HEADERS, "host", "content-length", "cookie", "referer",
    "cdn-loop", "forwarded", "x-real-ip",
  ]) headers.delete(name);
  for (const name of [...headers.keys()]) {
    if (name.startsWith("cf-") || name.startsWith("x-forwarded-")) headers.delete(name);
  }
  if (!headers.has("user-agent")) headers.set("user-agent", "ReverseProxy/1.0");
  return headers;
}

function crossOriginHeaders(headers) {
  const next = new Headers();
  for (const name of DOWNLOAD_HEADERS) {
    if (headers.has(name)) next.set(name, headers.get(name));
  }
  return next;
}

function discard(response) {
  response.body?.cancel().catch(() => {});
}

async function publicGithub(request, target, proxy, ctx, route) {
  if (!isDomainAllowed("github.com") || !isDomainAllowed(target.hostname)) return error(403, "Domain not allowed");
  if (route.post ? request.method !== "POST" : !["GET", "HEAD"].includes(request.method)) {
    return new Response("Invalid method for GitHub read", {
      status: 405, headers: { Allow: route.post ? "POST" : "GET, HEAD" },
    });
  }
  // One anonymous representation for downloads. Git also needs its negotiated
  // protocol and the encoding of the upload-pack request body.
  const headers = new Headers({ accept: "*/*", "accept-encoding": "identity" });
  const names = route.kind === "git"
    ? ["git-protocol", "content-type", "content-encoding", "accept", "user-agent"]
    : DOWNLOAD_HEADERS.filter(name => name === "range" || name.startsWith("if-"));
  for (const name of names) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  const clean = new Request(target, { headers, method: request.method, signal: request.signal,
    body: route.post ? request.body : null, duplex: "half" });
  const load = () => forward(clean, target, proxy, "github", route.kind);
  const { response, status } = route.kind === "raw"
    ? await packageFile(request, target, ctx, load) : { response: await load() };
  if (response.status === 401) {
    discard(response);
    return error(403, "GitHub refused anonymous access. This route only supports public repositories.");
  }
  if (response.ok && route.kind !== "raw" && !response.headers.has("content-disposition")
      && /^text\/html\b/i.test(response.headers.get("content-type") || "")) {
    discard(response);
    return error(502, "GitHub returned a web page instead of the requested download");
  }
  const result = proxyResponse(response, target, proxy, request, route.kind !== "raw", true);
  result.headers.set("x-content-type-options", "nosniff");
  if (status) {
    result.headers.set("X-GitHub-Cache", status);
    result.headers.append("access-control-expose-headers", "X-GitHub-Cache");
  }
  if (route.kind !== "git" && result.ok && !result.headers.has("content-disposition")) {
    result.headers.set("content-disposition", attachment(target));
  }
  return result;
}

async function publicPackage(request, proxy, target, ctx, options = {}) {
  if (target.protocol !== "https:" || target.username || target.password || target.port
      || !["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "maven-central.storage-download.googleapis.com"].includes(target.hostname)
      || !isDomainAllowed(target.hostname)) return error(403, "Registry not allowed");

  // Fixed representation for every anonymous package read. A user's registry
  // token, cookies and custom headers never reach the public origin.
  const headers = new Headers({ accept: options.accept || "*/*", "accept-encoding": "identity" });
  if (!options.metadata) {
    for (const name of DOWNLOAD_HEADERS) {
      if ((name === "range" || name.startsWith("if-")) && request.headers.has(name)) {
        headers.set(name, request.headers.get(name));
      }
    }
  }
  const clean = new Request(target.href, { method: request.method, headers, signal: request.signal });
  const load = () => forward(clean, target, proxy, "registry");
  if (options.metadata) return load();

  const { response, status } = await packageFile(request, target, ctx, load);
  const result = proxyResponse(response, target, proxy, request, false, true);
  result.headers.set("X-Package-Cache", status);
  return result;
}

async function forward(request, target, proxy, mode = "proxy", kind) {
  const read = request.method === "GET" || request.method === "HEAD";
  let headers = requestHeaders(request);
  const streamingAPI = headers.has("mcp-session-id") || headers.has("mcp-protocol-version")
    || /text\/event-stream/i.test(headers.get("accept") || "");
  const download = read && !streamingAPI;
  // Use the same representation for a complete transfer, HEAD and a later Range.
  if (download) headers.set("accept-encoding", "identity");

  const visited = new Set([target.href]);
  const start = target;
  let retried = false;
  for (;;) {
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const upstream = new Request(target.href, {
      method: request.method, headers, redirect: "manual", signal,
      body: read ? null : request.body, duplex: "half",
    });

    // A header deadline must never cut off the body of a large download.
    const timer = download ? setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS) : null;
    let response;
    try {
      response = await fetch(upstream);
    } catch {
      if (request.signal.aborted || !download || retried) {
        return controller.signal.aborted
          ? error(504, "Timed out waiting for upstream headers")
          : error(502, "Could not connect to upstream");
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    // One retry across the whole chain, only before any bytes reach the client.
    if (!response || (download && !retried && TRANSIENT.has(response.status)
        && !response.headers.has("retry-after"))) {
      if (response) discard(response);
      retried = true;
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      continue;
    }

    if (kind === "release" && !retried && expiredRelease(response, target)) {
      discard(response);
      retried = true;
      target = start;
      visited.clear();
      visited.add(start.href);
      headers.set("cache-control", "no-cache");
      continue;
    }
    if (mode === "registry") {
      if (!REDIRECTS.has(response.status)) return response;
      discard(response);
      return error(502, "Unexpected registry redirect");
    }
    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || !location) {
      if (mode === "blob" || mode === "github") {
        // A redirect must not make a Raw alias cacheable.
        if (kind === "raw" && visited.size > 1) {
          return proxyResponse(response, target, proxy, request, true, true);
        }
        return response;
      }
      return proxyResponse(response, target, proxy, request, visited.size > 1);
    }

    const next = parseTarget(location, proxy, target);
    if (!next || visited.has(next.href) || visited.size > MAX_REDIRECTS) {
      discard(response);
      return error(502, "Invalid or excessive upstream redirects");
    }
    if (mode === "blob" && (next.protocol !== "https:" || next.port)) {
      discard(response);
      return error(502, "Invalid blob redirect");
    }
    if (mode === "github" && (!read || next.protocol !== "https:" || next.port || !githubHost(next.hostname))) {
      discard(response);
      return error(502, "Unexpected GitHub redirect");
    }
    if (!isDomainAllowed(next.hostname)) {
      discard(response);
      return error(403, "Domain not allowed");
    }
    if (!read) {
      // Let the client handle method changes and request bodies. Never replay them here.
      if (next.origin !== target.origin) {
        discard(response);
        return error(502, "Cross-origin redirect for a non-read request");
      }
      const result = proxyResponse(response, target, proxy, request);
      result.headers.set("location", wrappedURL(proxy, next));
      return result;
    }

    discard(response);
    if (next.origin !== target.origin) headers = crossOriginHeaders(headers);
    visited.add(next.href);
    target = next;
  }
}

function wrappedURL(proxy, target) {
  return proxy.origin + "/?url=" + encodeURIComponent(target.href);
}

function proxyResponse(response, target, proxy, request, redirected = false, registry = false) {
  const headers = new Headers(response.headers);
  for (const name of [...HOP_HEADERS, "set-cookie"]) headers.delete(name);
  headers.set("access-control-allow-origin", "*");
  headers.append("access-control-expose-headers", EXPOSE_HEADERS.join(", "));
  headers.set("referrer-policy", "no-referrer");

  const type = headers.get("content-type") || "";
  const html = /^(text\/html|application\/xhtml\+xml)\b/i.test(type);
  const rewrite = !registry && html && request.method === "GET" && response.status === 200
    && !request.headers.has("range") && !headers.has("content-disposition")
    && !headers.has("content-range") && !/\bno-transform\b/i.test(headers.get("cache-control") || "");

  // A CDN's cache lifetime belongs to the final URL, not a mutable /latest link.
  if (redirected || request.headers.has("authorization")) {
    headers.set("cache-control", "private, no-store");
    headers.delete("cdn-cache-control");
    headers.delete("cloudflare-cdn-cache-control");
  }

  if (rewrite) {
    // The rewritten representation no longer matches the origin's byte metadata.
    for (const name of ["content-length", "etag", "accept-ranges", "content-md5", "digest"]) {
      headers.delete(name);
    }
  } else if (!/\bno-transform\b/i.test(headers.get("cache-control") || "")) {
    headers.append("cache-control", "no-transform");
  }

  // Native stream passthrough keeps backpressure and the origin's known length.
  const result = new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status, statusText: response.statusText, headers,
  });
  if (!rewrite) return result;

  const rewriter = new HTMLRewriter();
  for (const [tag, attribute] of [
    ["a", "href"], ["form", "action"], ["img", "src"], ["link", "href"], ["script", "src"],
  ]) {
    rewriter.on(tag + "[" + attribute + "]", {
      element(element) {
        const value = element.getAttribute(attribute);
        if (!value || value.startsWith("#")) return;
        const link = parseTarget(value, proxy, target);
        if (link) element.setAttribute(attribute, wrappedURL(proxy, link));
      },
    });
  }
  return rewriter.transform(result);
}

function error(status, message) {
  return new Response(message, {
    status,
    headers: { "cache-control": "no-store", "access-control-allow-origin": "*" },
  });
}
