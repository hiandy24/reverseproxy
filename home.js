export function homePage(method) {
  return new Response(method === "HEAD" ? null : String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>下载代理</title>
  <style>
    :root {
      color-scheme: light dark;
      --page: #f5f7fa; --surface: #fff; --ink: #182439; --muted: #52617b;
      --border: #d5ddeb; --brand: #204fb5; --button: #245acb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --page: #131a26; --surface: #1c2636; --ink: #f0f4fc; --muted: #b6c4dc;
        --border: #40506b; --brand: #afcbff; --button: #3062c8;
      }
    }
    @media (min-width: 701px) and (max-width: 1280px) and (max-aspect-ratio: 2/3) {
      :root { font-size: clamp(1rem, 4.1vw, 3.25rem); }
    }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--page); font: 1rem/1.5 system-ui, sans-serif; }
    main { max-width: 42rem; padding: clamp(1.4rem, 6vw, 4rem) 1rem 3rem; margin: auto; }
    header, .row { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
    h1, h2, h3, p { margin: 0; }
    h1 { font-size: 1.6rem; }
    h2 { margin-top: 1.6rem; font-size: 1.2rem; }
    h3, label { font-size: 1rem; font-weight: 650; }
    header span, p { color: var(--muted); font-size: .9rem; }
    form, section { margin-top: .85rem; background: var(--surface); border: 1px solid var(--border); border-radius: 1rem; }
    form, article { padding: clamp(1rem, 4vw, 1.5rem); }
    article + article { border-top: 1px solid var(--border); }
    input, button { font: inherit; border-radius: .55rem; border: 1px solid var(--border); }
    input { width: 100%; margin: .6rem 0 .9rem; padding: .75rem; color: var(--ink); background: var(--surface); }
    button {
      min-height: 2.75rem; padding: .4rem .65rem; cursor: pointer;
      color: var(--brand); background: var(--surface); font-weight: 600;
    }
    button:active { opacity: .72; }
    :focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
    form button { flex: 1; }
    button[type=submit] { color: white; background: var(--button); border-color: var(--button); }
    article button { border-color: transparent; font-size: .9rem; }
    code {
      display: block; background: var(--page); padding: .75rem; border-radius: .5rem;
      overflow-wrap: anywhere; font: .875rem/1.6 ui-monospace, Consolas, monospace;
    }
    code span { display: inline-block; max-width: 100%; }
    code + p { margin-top: .5rem; }
    #status:not(:empty) {
      position: fixed; left: 50%; bottom: max(1.25rem, env(safe-area-inset-bottom));
      transform: translateX(-50%); padding: .6rem 1rem; border-radius: .6rem;
      color: var(--surface); background: var(--ink);
    }
  </style>
</head>
<body>
<main>
  <header><h1>下载代理</h1><span>v1.3.0</span></header>
  <form id="download">
    <label for="target">公开文件链接</label>
    <p id="hint">支持 GitHub 文件页、Raw 文件、Release 附件、源码压缩包和其他站点的下载直链。</p>
    <input id="target" inputmode="url" placeholder="https://…" required aria-describedby="hint"
           autocomplete="off" autocapitalize="off" spellcheck="false">
    <div class="row">
      <button type="submit">开始下载</button>
      <button type="button" id="copyLink">复制代理链接</button>
    </div>
  </form>
  <h2 id="packages">常用命令</h2>
  <p>以下入口只读，可替换仓库名、包名或镜像名。</p>
  <section aria-labelledby="packages">
    <article>
      <div class="row"><h3>GitHub 公开仓库</h3>
        <button data-copy="git" aria-label="复制 git clone 命令">复制命令</button>
      </div>
      <code id="git">git clone --depth 1 <span class="origin"></span><span>/gh/octocat/Hello-World.git</span></code>
      <p>需要完整历史时，去掉 --depth 1。</p>
    </article>
    <article>
      <div class="row"><h3>Docker Hub</h3>
        <button data-copy="docker" aria-label="复制 docker pull 命令">复制命令</button>
      </div>
      <code id="docker">docker pull <span id="registryHost"></span><span>/library/ubuntu:24.04</span></code>
      <p>仅限公开镜像。官方镜像用 library/，其他镜像保留用户名或组织名。</p>
    </article>
    <article>
      <div class="row"><h3>Python · pip</h3>
        <button data-copy="pip" aria-label="复制 pip 命令">复制命令</button>
      </div>
      <code id="pip">pip download packaging <span>--only-binary=:all:</span> <span>--index-url</span> <span class="origin"></span><span>/pypi/simple/</span></code>
    </article>
    <article>
      <div class="row"><h3>Node.js · npm</h3>
        <button data-copy="npm" aria-label="复制 npm 命令">复制命令</button>
      </div>
      <code id="npm">npm pack lodash <span>--ignore-scripts</span> <span>--registry=</span><span class="origin"></span><span>/npm/</span></code>
    </article>
    <article>
      <div class="row"><h3>Maven Central</h3>
        <button data-copy="maven" aria-label="复制 Maven 仓库地址">复制地址</button>
      </div>
      <code id="maven"><span class="origin"></span><span>/maven/</span></code>
      <p>Google 维护的中央仓库镜像，适用于 Maven 和 Gradle。</p>
    </article>
  </section>
  <p role="status" id="status"></p>
</main>
<script>
  const input = document.getElementById("target");
  const notice = document.getElementById("status");
  let timer;
  document.querySelectorAll(".origin").forEach(node => { node.textContent = location.origin; });
  document.getElementById("registryHost").textContent = location.host;

  function githubPath(url) {
    if (!["https://github.com", "https://raw.githubusercontent.com"].includes(url.origin)) return;
    const match = url.pathname.match(/^\/([\w-]+\/[\w.-]+)\/(.+)/);
    if (!match) return;
    const [, repo, path] = match;
    if (url.hostname === "raw.githubusercontent.com") {
      if (!url.search && /^[^/]+\/.+/.test(path)) return "/gh/" + repo + "/raw/" + path;
      return;
    }
    // Drop only GitHub view options. Other queries can contain signed parameters.
    if (url.search && !(path.startsWith("blob/") && ["?raw=true", "?raw=1", "?plain=1"].includes(url.search))) return;
    if (/^(?:blob|raw)\/[^/]+\/.+/.test(path)
        || /^releases\/(?:download\/[^/]+|latest\/download)\/[^/]+$/.test(path)
        || /^archive\/.+\.(?:zip|tar\.gz)$/.test(path)) {
      return "/gh" + url.pathname;
    }
  }

  function proxyLink() {
    const raw = input.value.trim();
    try {
      const target = new URL(raw.includes("://") ? raw : "https://" + raw);
      if (["https:", "http:"].includes(target.protocol) &&
          target.hostname !== location.hostname && !target.username && !target.password) {
        return location.origin + (githubPath(target) || "/" + target.href);
      }
    } catch {}
    input.setCustomValidity("请填写有效的公开文件链接");
    input.reportValidity();
  }
  input.addEventListener("input", () => input.setCustomValidity(""));

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      notice.textContent = "已复制";
      clearTimeout(timer);
      timer = setTimeout(() => { notice.textContent = ""; }, 1800);
    } catch {
      window.prompt("请手动复制", text);
    }
  }

  document.getElementById("download").addEventListener("submit", event => {
    event.preventDefault();
    const link = proxyLink();
    if (link) location.assign(link);
  });
  document.getElementById("copyLink").addEventListener("click", () => {
    const link = proxyLink();
    if (link) copy(link);
  });
  document.querySelectorAll("[data-copy]").forEach(button => {
    button.addEventListener("click", () => copy(document.getElementById(button.dataset.copy).textContent));
  });
</script>
</body>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-cache",
    },
  });
}
