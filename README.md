# Reverse Proxy Worker

A Cloudflare Worker reverse proxy for regular downloads and MCP Streamable HTTP traffic.

## Features

- Proxies arbitrary HTTP and HTTPS targets.
- Preserves end-to-end headers such as `Authorization`, `Accept`, `Content-Type`, and `Mcp-Session-Id`.
- Forwards POST request bodies.
- Streams upstream responses without buffering.
- Follows up to eight GET/HEAD redirects at the edge. On a change of origin, only download headers are forwarded.
- Retries a transient download failure once before sending response headers. Each header wait is limited to 20 seconds. Body transfers have no Worker-imposed deadline.
- Keeps range responses, validators, and attachment names intact. Cookies are not forwarded. MCP sessions, event streams and POST requests are excluded from automatic retries.

## Usage

Prefix the target URL with the deployed Worker URL:

```text
https://proxy.example.com/https://example.com/file.zip
```

For signed URLs, use `/?url=` followed by `encodeURIComponent(originalURL)` exactly once.
If a transfer stops after headers arrive, the client must resume it. For example, rerun this command for an immutable release asset on a server that supports byte ranges:

```sh
curl --fail --continue-at - -o file.zip 'https://proxy.example.com/https://example.com/file.zip'
```

For a mutable URL, send the original strong ETag in `If-Range` with the resume request. Append only a matching `206` range, and restart from scratch on `200`.

For the Jina AI MCP server:

```text
https://proxy.example.com/https://mcp.jina.ai/v1?include_tags=search%2Cread
```

Pass the Jina API key as an authorization header from the MCP client. Do not store the key in this Worker:

```text
Authorization: Bearer <JINA_API_KEY>
```

## GitHub 公开仓库与文件

在[下载首页](https://proxy.tokenflare.top/)粘贴 GitHub 文件页、Raw 文件、源码压缩包或 Release 附件链接，点「开始下载」或「复制代理链接」。下载 Release 时，在 Assets 列表中复制具体文件的链接。

命令行可把 `https://github.com/` 换成 `https://proxy.tokenflare.top/gh/`。自行部署时替换代理域名即可。

### 克隆和更新仓库

```sh
git clone --depth 1 https://proxy.tokenflare.top/gh/octocat/Hello-World.git
cd Hello-World
git pull --ff-only
```

保留仓库名后的 `.git`。默认远程地址指向代理，后续 `git fetch` 和 `git pull` 都沿用它。只取最新提交能减少首次传输量。需要完整历史时，去掉 `--depth 1` 或在浅克隆后执行 `git fetch --unshallow`。

该入口仅支持匿名读取公开仓库，无需令牌。它不支持推送或私有仓库，也不会自动代理 Git LFS 和子模块。

### 下载文件和源码

```sh
# 单个文件。blob 和 raw 都返回原文件
curl -f -o README https://proxy.tokenflare.top/gh/octocat/Hello-World/blob/master/README

# 分支源码。标签使用 archive/refs/tags/<标签>.tar.gz
curl -f -o source.zip https://proxy.tokenflare.top/gh/octocat/Hello-World/archive/refs/heads/master.zip

# 固定版本的 Release 附件。下载中断后可重跑同一命令
file=ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz
base=https://proxy.tokenflare.top/gh/BurntSushi/ripgrep/releases/download/14.1.1
curl -f -C - -o "$file" "$base/$file"
curl -f -o "$file.sha256" "$base/$file.sha256"
sha256sum -c "$file.sha256"  # macOS 可用 shasum -a 256 -c "$file.sha256"
```

断点续传取决于上游是否支持字节范围，且文件内容必须保持不变。若校验失败，请重新完整下载。`releases/latest/download/<文件名>` 会随版本变化，续传前应先确定版本或用强 ETag 和 `If-Range` 校验。

明确指定分支、标签或完整提交号的压缩包直接请求 GitHub 的 Codeload。无需改写现有的公开 Release 和源码包代理链接。带签名或其他查询参数的原始下载链接请继续使用通用代理格式。

通过 `/gh/` 下载的 Raw 文件，只有路径使用 40 位提交号、文件大小已知且不超过 4 MiB、上游允许缓存时，才可能在当前 Cloudflare 节点缓存。响应头 `X-GitHub-Cache` 显示 `HIT`、`MISS` 或 `BYPASS`。大文件流式传输，分支、标签和范围请求不使用这层缓存。

## Docker Hub 公开镜像

在镜像名之前加上代理域名，无需运行 `docker login` 或修改 Docker 守护进程配置。
官方镜像要写出 `library/`。以下命令拉取 Ubuntu 24.04。

```sh
docker pull proxy.tokenflare.top/library/ubuntu:24.04
```

用户或组织发布的镜像保留原有命名空间，例如 `moby/buildkit`。

```sh
docker pull proxy.tokenflare.top/moby/buildkit:latest
```

本地镜像名会保留代理域名。如果想继续用 `ubuntu:24.04` 这个短名称，可以添加本地标签。

```sh
docker tag proxy.tokenflare.top/library/ubuntu:24.04 ubuntu:24.04
```

此入口仅支持匿名拉取 Docker Hub 公开镜像。Worker 优先读取 [Google 的 Docker Hub 公共镜像缓存](https://docs.cloud.google.com/artifact-registry/docs/pull-cached-dockerhub-images)，缓存未命中时向 Docker Hub 匿名拉取。回源受 Docker Hub 限额约束，达到限额时可能返回 429。
缓存的标签可能滞后。如果需要固定版本，可用 `镜像名@sha256:摘要` 替代 `镜像名:标签`。
自行部署时，将 `proxy.tokenflare.top` 换成自己的 Worker 域名，省略 `https://`。

## Public package downloads

The homepage provides copyable commands for the current hostname.
Use per-command settings so private projects keep their own registry.

```sh
python3 -m pip download --index-url https://proxy.example.com/pypi/simple/ --only-binary=:all: requests
npm pack --registry=https://proxy.example.com/npm/ --ignore-scripts lodash
```

- PyPI project indexes rewrite official archive and metadata links, preserving hashes.
- npm package metadata points tarballs back through the Worker. New lockfiles may record this proxy host. For installs, use `--no-audit` on this read-only endpoint and run audits against your normal registry separately.
- In Maven or Gradle use `https://proxy.example.com/maven/` as a repository URL for Google’s public Maven Central mirror.
- Package endpoints accept GET and HEAD only. Private registries, login, publishing, external Git dependencies and separate downloads made by install scripts are outside these adapters.

Eligible PyPI/npm archives up to 4 MiB can be cached at the serving Cloudflare location for up to one hour, subject to the origin's public cache policy. Check `X-Package-Cache` on file responses. Range, conditional, signed and authenticated requests bypass this cache. Large files stream through.

## Deploy

Run `node --test` with Node 24 and deploy the modules with `npx wrangler deploy`. Bind the desired custom domain or route in the Cloudflare dashboard.
