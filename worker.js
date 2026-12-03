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
  async fetch(request) {
    const proxy = new URL(request.url);
    if (CONFIG.homepage && proxy.pathname === "/" && !proxy.search && ["GET", "HEAD"].includes(request.method)) {
      return homePage(request.method);
    }

    // URLSearchParams decodes the wrapper once. Decoding again breaks signed URLs.
    const raw = proxy.pathname === "/"
      ? proxy.searchParams.get("url")
      : proxy.pathname.slice(1) + proxy.search;
    const target = parseTarget(raw, proxy);
    if (!target) return error(400, "Invalid target URL");

    if (!isDomainAllowed(target.hostname)) return error(403, "Domain not allowed");

    // Browser download clients preflight If-Range. Only answer read-only requests.
    if (request.method === "OPTIONS"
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

async function forward(request, target, proxy) {
  const read = request.method === "GET" || request.method === "HEAD";
  let headers = requestHeaders(request);
  const streamingAPI = headers.has("mcp-session-id") || headers.has("mcp-protocol-version")
    || /text\/event-stream/i.test(headers.get("accept") || "");
  const download = read && !streamingAPI;
  // Use the same representation for a complete transfer, HEAD and a later Range.
  if (download) headers.set("accept-encoding", "identity");

  const visited = new Set([target.href]);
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

    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || !location) {
      return proxyResponse(response, target, proxy, request, visited.size > 1);
    }

    const next = parseTarget(location, proxy, target);
    if (!next || visited.has(next.href) || visited.size > MAX_REDIRECTS) {
      discard(response);
      return error(502, "Invalid or excessive upstream redirects");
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

function proxyResponse(response, target, proxy, request, redirected = false) {
  const headers = new Headers(response.headers);
  for (const name of [...HOP_HEADERS, "set-cookie"]) headers.delete(name);
  headers.set("access-control-allow-origin", "*");
  headers.append("access-control-expose-headers", EXPOSE_HEADERS.join(", "));
  headers.set("referrer-policy", "no-referrer");

  const type = headers.get("content-type") || "";
  const html = /^(text\/html|application\/xhtml\+xml)\b/i.test(type);
  const rewrite = html && request.method === "GET" && response.status === 200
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

function homePage(method) {
  return new Response(
    method === "HEAD" ? null : `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Reverse Proxy</title>
      <style>
        body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; overflow-wrap: anywhere; }
        input { width: 70%; padding: 10px; }
        button { padding: 10px 20px; background: #007cba; color: white; border: none; cursor: pointer; }
        .examples { margin-top: 30px; background: #f5f5f5; padding: 20px; }
      </style>
    </head>
    <body>
      <h1>Reverse Proxy Service</h1>
      <form id="proxyForm">
        <input type="text" id="urlInput" placeholder="https://example.com" autocomplete="off">
        <button type="submit">Go</button>
      </form>

      <div class="examples">
        <h3>Examples:</h3>
        <p><span class="origin"></span>/https://example.com</p>
        <p><span class="origin"></span>/https://github.com/user/repo/releases/download/v1.0/file.deb</p>
      </div>

      <script>
        document.querySelectorAll('.origin').forEach(el => { el.textContent = location.origin })
        document.getElementById('proxyForm').onsubmit = function(e) {
          e.preventDefault()
          const url = document.getElementById('urlInput').value.trim()
          if (url) {
            const hasProtocol = url.startsWith('http://') || url.startsWith('https://')
            const target = hasProtocol ? url : 'https://' + url
            window.location.href = '/' + target
          }
        }
      </script>
    </body>
    </html>
  `,
    {
      headers: { "Content-Type": "text/html;charset=UTF-8" },
    },
  );
}
