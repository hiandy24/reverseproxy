const INDEX = "https://pypi.org";
const FILES = "https://files.pythonhosted.org";

// Preserve the path (including the wheel filename) so pip can append .metadata.
function filePath(path) {
  return path.startsWith("/packages/") && !/%(?:2f|5c)/i.test(path);
}

function rewriteLink(element, base) {
  const href = element.getAttribute("href");
  let target;
  try {
    target = new URL(href, base);
  } catch {
    element.removeAttribute("href");
    return;
  }

  // The fragment is pip's integrity check. Leave all data-* attributes intact.
  if (target.origin === FILES && filePath(target.pathname) && !target.search) {
    element.setAttribute("href", "/pypi/files" + target.pathname + target.hash);
  } else if (target.origin === INDEX && target.pathname.startsWith("/simple/")) {
    element.setAttribute("href", "/pypi" + target.pathname + target.hash);
  } else {
    element.removeAttribute("href");
  }
}

export async function pypi(request, url, download) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (url.pathname.startsWith("/pypi/files/")) {
    const path = url.pathname.slice("/pypi/files".length);
    if (!filePath(path) || url.search) return new Response(null, { status: 400 });
    return download(new URL(FILES + path));
  }

  if (/^\/pypi\/simple\/?$/.test(url.pathname)) {
    const usage = "pip install --index-url " + url.origin + "/pypi/simple/ PACKAGE";
    return new Response(request.method === "HEAD" ? null : usage);
  }

  const project = /^\/pypi\/simple\/([a-zA-Z0-9._-]+)\/?$/.exec(url.pathname);
  if (!project) return new Response(null, { status: 404 });
  const name = project[1].toLowerCase().replace(/[-_.]+/g, "-");
  const target = INDEX + "/simple/" + name + "/";

  // pip accepts HTML and JSON. The HTML representation can be rewritten as a
  // stream even for projects with many wheels, without buffering a JSON index.
  const upstream = await download(new URL(target), { metadata: true, accept: "text/html" });
  const headers = new Headers({ "cache-control": "no-store" });
  if (upstream.headers.has("retry-after")) headers.set("retry-after", upstream.headers.get("retry-after"));
  const type = upstream.headers.get("content-type") || "";
  if (upstream.status !== 200 || !/^(text\/html|application\/vnd\.pypi\.simple\.v1\+html)\b/i.test(type)) {
    upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: upstream.status >= 400 ? upstream.status : 502, headers });
  }

  headers.set("content-type", "text/html; charset=utf-8");
  if (request.method === "HEAD") return new Response(null, { headers });
  return new HTMLRewriter()
    .on("a[href]", { element: element => rewriteLink(element, target) })
    .transform(new Response(upstream.body, { headers }));
}
