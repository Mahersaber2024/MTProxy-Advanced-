# Web Proxy engine (TWP)

This folder runs the **Telegram WEB proxy** protocol on your own server or on Cloudflare Workers.

| File | Purpose |
| --- | --- |
| `worker.js` | Upstream [TWP v2.3](https://github.com/Qorvhex/TWP) (MIT, see `LICENSE-TWP`). Byte-for-byte unmodified; this is also the file you deploy to Cloudflare. |
| `server.mjs` | Node.js server (no npm dependencies, Node 18+). Loads `worker.js` and provides what Cloudflare normally does. |
| `cf-sockets.mjs` | `cloudflare:sockets` replacement built on `node:net`. |
| `node-ws.mjs` | Minimal RFC 6455 WebSocket server (`WebSocketPair` replacement). |
| `test/e2e.test.mjs` | End-to-end test: bridge → session → WebSocket → Obfuscated2 relay to a fake DC. |

## How self-hosting works

`server.mjs` generates `worker.node.mjs` from `worker.js` at startup by swapping exactly two things
(the `cloudflare:sockets` import and the WebSocket-upgrade response) and aborts if either is not found,
so an upstream change can never be silently mis-patched. Updating TWP = replace `worker.js`.

TLS is terminated by nginx; the Node process listens on `127.0.0.1:8787` only.

## Run by hand

```bash
SECRET=$(openssl rand -hex 16) ADMIN=my-panel PUBLIC_HOST=proxy.example.com node server.mjs
# link: tg://webproxy?server=proxy.example.com&secret=<SECRET>
```

| Variable | Meaning |
| --- | --- |
| `SECRET` | 32 hex chars (or `dd` + 32 hex) |
| `ADMIN` | secret dashboard path; `/` then serves a plain static page |
| `MAX_DIALS` | streams per carrier lane (default 45) |
| `PORT` / `HOST` | listen address (default `8787` / `127.0.0.1`) |
| `PUBLIC_HOST` | public domain used for the bridge capability (default: `Host` header) |

## Test

```bash
node --test webproxy/test/e2e.test.mjs    # Node 22+ (uses the built-in WebSocket client)
```
