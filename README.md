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

## Deploy

Deploy `worker.js` as a Cloudflare Worker and bind the desired custom domain or route in the Cloudflare dashboard.
