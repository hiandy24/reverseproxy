// Only public download URLs and the two smart-HTTP read operations.
export function githubRoute(path, search) {
  const parts = /^\/gh\/([\w-]+)\/([\w.-]+)\/(.+)$/.exec(path);
  if (!parts) return null;
  const [, owner, repo, rest] = parts;
  const base = "/" + owner + "/" + repo + "/";
  const github = "https://github.com" + base;
  if (repo.endsWith(".git")) {
    if (rest === "info/refs" && search === "?service=git-upload-pack") {
      return { url: github + rest + search, kind: "git" };
    }
    if (rest === "git-upload-pack" && !search) {
      return { url: github + rest, kind: "git", post: true };
    }
  }
  if (search) return null;
  if (/^releases\/(download\/[^/]+|latest\/download)\/[^/]+$/.test(rest)) {
    return { url: github + rest, kind: "release" };
  }
  const archive = /^archive\/(.+)\.(tar\.gz|zip)$/.exec(rest);
  if (archive) {
    const [, ref, format] = archive;
    // Let GitHub resolve ambiguous short names. Preserve escaped refs verbatim.
    const explicit = /^refs\/(heads|tags)\/.+/.test(ref) || /^[a-f0-9]{40}$/i.test(ref);
    return { url: explicit ? "https://codeload.github.com" + base + format + "/" + ref
      : github + rest, kind: "archive" };
  }
  const raw = /^(?:blob|raw)\/([^/]+\/.+)$/.exec(rest);
  if (raw) {
    return { url: "https://raw.githubusercontent.com" + base + raw[1], kind: "raw" };
  }
  return null;
}

export function githubHost(host) {
  return host === "github.com" || host === "codeload.github.com"
    || host === "raw.githubusercontent.com" || host === "media.githubusercontent.com"
    || host === "release-assets.githubusercontent.com" || host === "objects.githubusercontent.com";
}

// Some Release CDN responses indicate an expired signed redirect. Re-resolve
// from the original public asset instead of retrying the same expired URL.
export function expiredRelease(response, target) {
  if (response.headers.has("retry-after") || !target.search
      || !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(target.hostname)) return false;
  return response.status === 618 || (response.status === 403
    && Date.parse(target.searchParams.get("se")) <= Date.now());
}

export function attachment(target) {
  const name = target.pathname.split("/").pop();
  try {
    const clean = decodeURIComponent(name).replace(/[\/\\\x00-\x1f\x7f]/g, "_");
    const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
    return "attachment; filename*=UTF-8''" + encoded;
  } catch {
    return "attachment";
  }
}
