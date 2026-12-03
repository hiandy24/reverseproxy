const INSTALL_JSON = "application/vnd.npm.install-v1+json";
const PACKAGE = /^(?:@[a-z0-9_~.-]+\/)?[a-z0-9_~.-]+$/i;
const ARCHIVE = /^[a-z0-9_~.+-]+\.tgz$/i;

function packageName(name) {
  return PACKAGE.test(name) && !name.split("/").some(part => [".", "..", "-"].includes(part));
}

// Some npm versions replace just the host of a registry URL from a lockfile.
// Accept only actual tarball paths at the root, leaving all other routes alone.
export function isNpmTarball(pathname) {
  if (!pathname.startsWith("/") || !pathname.includes("/-/")) return false;
  try {
    const [name, file, extra] = decodeURIComponent(pathname.slice(1)).split("/-/");
    return extra === undefined && packageName(name) && ARCHIVE.test(file);
  } catch {
    return false;
  }
}

// npm emits compact JSON. Retain enough trailing text to catch a tarball
// prefix split across chunks, without buffering entire version histories.
function rewriteTarballs(body, origin) {
  const prefix = /("tarball"\s{0,16}:\s{0,16}")https?:\/\/registry\.npmjs\.org\//g;
  let tail = "";
  return body.pipeThrough(new TextDecoderStream())
    .pipeThrough(new TransformStream({
      transform(chunk, controller) {
        const text = (tail + chunk).replace(prefix, (_, key) => key + origin + "/npm/");
        if (text.length > 80) controller.enqueue(text.slice(0, -80));
        tail = text.slice(-80);
      },
      flush(controller) {
        controller.enqueue(tail);
      },
    }))
    .pipeThrough(new TextEncoderStream());
}

export async function npm(request, url, download) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response("Read-only npm registry", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const path = isNpmTarball(url.pathname) ? url.pathname : url.pathname.slice(4);
  const target = new URL("https://registry.npmjs.org");
  target.pathname = path;
  if (isNpmTarball(path)) return download(target);

  let name;
  try {
    name = decodeURIComponent(path.slice(1));
  } catch {
    return new Response("Bad npm package name", { status: 400 });
  }
  const versionPath = name.match(/^(.+)\/([a-z0-9_~.+-]+)$/i);
  if (!packageName(name) && !(versionPath && packageName(versionPath[1]))
      && name !== "-/ping" && name !== "-/npm/v1/keys") {
    return new Response("Unknown npm registry path", { status: 404 });
  }
  const accept = request.headers.get("accept")?.includes(INSTALL_JSON) ? INSTALL_JSON : "application/json";
  const response = await download(target, { metadata: true, accept });
  if (response.status !== 200) return response;
  const type = response.headers.get("content-type") || "";
  if (!/^application\/(?:[\w.-]+\+)?json\b/i.test(type)) {
    response.body?.cancel().catch(() => {});
    return new Response("Unexpected npm registry response", { status: 502 });
  }
  // Byte counts and validators from the original packument no longer apply.
  return new Response(response.body ? rewriteTarballs(response.body, url.origin) : null, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "Vary": "Accept",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
