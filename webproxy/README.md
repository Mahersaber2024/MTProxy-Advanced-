# Web Proxy engine

Runs the **Telegram WEB proxy** (`tg://webproxy`) on your own server or on Cloudflare Workers.

| File | Purpose |
| --- | --- |
| `worker.js` | The engine: bridge page, session API, WebSocket carrier, Obfuscated2 relay to the Telegram datacenters, admin page. One file; it is also exactly what gets deployed to Cloudflare Workers. |
| `server.mjs` | Node.js host for `worker.js` (no npm dependencies, Node 18+): TCP via `node:net`, HTTP/WebSocket glue. |
| `node-ws.mjs` | Minimal RFC 6455 WebSocket server used by `server.mjs`. |
| `test/e2e.test.mjs` | End-to-end test with a fake datacenter. |

## How it works

1. Telegram opens `https://<host>/?bridge=<capability>` in a hidden WebView; the capability is an HMAC of the host name keyed with your secret.
2. The page served there (the *bridge*) talks to the app and to the server over an HTTPS session call plus one or more WebSocket carriers.
3. Over a carrier the app multiplexes streams (OPEN / DATA / CLOSE / WINDOW frames). For each stream the server connects to a Telegram datacenter and re-keys the Obfuscated2 transport: client traffic is decrypted with a key derived from your secret and re-encrypted for the datacenter; the datacenter's replies are already encrypted for the client and pass through untouched.

`worker.js` only needs two platform functions (`connect` and `accept`), so the same code runs on Cloudflare (`cloudflare:sockets`, `WebSocketPair`) and on Node (`server.mjs`).

## Run by hand

```bash
SECRET=$(openssl rand -hex 16) ADMIN=my-panel PUBLIC_HOST=proxy.example.com node server.mjs
# link: tg://webproxy?server=proxy.example.com&secret=<SECRET>
```

| Variable | Meaning |
| --- | --- |
| `SECRET` | 32 hex chars (or `dd` + 32 hex) |
| `ADMIN` | secret admin-page path; `/` then serves the built-in cover site |
| `MAX_DIALS` | streams per carrier connection (default 45) |
| `DECOY` | optional: URL of a website you own, shown to visitors instead of the built-in cover site |
| `SITE_NAME` | optional: brand name used by the built-in cover site (default: derived from the domain) |
| `PORT` / `HOST` | listen address (default `8787` / `127.0.0.1`) |
| `PUBLIC_HOST` | public domain used for the bridge capability (default: `Host` header) |

## Test

```bash
node --test webproxy/test/e2e.test.mjs    # Node 22+
```
