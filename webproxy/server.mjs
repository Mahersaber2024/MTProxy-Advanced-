#!/usr/bin/env node
// server.mjs - run TWP (Telegram WEB Proxy) on your own server.
//
// Loads the *unmodified* upstream worker.js and gives it the two things that
// Cloudflare normally provides: `cloudflare:sockets` (see cf-sockets.mjs) and
// WebSocketPair (see node-ws.mjs). TLS is expected to be terminated by a
// reverse proxy (nginx/Caddy) in front of this process; it only listens on
// 127.0.0.1 by default.
//
// Environment (same names as the Cloudflare Worker variables):
//   SECRET       16-byte hex secret (or dd + 32 hex)          [required]
//   ADMIN        secret URL slug of the dashboard             [recommended]
//   MAX_DIALS    streams per carrier lane                     [optional]
// Server-only:
//   PORT         listen port            (default 8787)
//   HOST         listen address         (default 127.0.0.1)
//   PUBLIC_HOST  public domain used for the bridge capability (default: Host header)
//   TWP_BUILD_DIR where the generated Node build of worker.js is written
//                 (default: this directory)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NodeWebSocket } from './node-ws.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 1024 * 1024;

if (!globalThis.crypto) globalThis.crypto = webcrypto; // Node 18

/** Builds a Node-compatible copy of worker.js and imports it. */
export async function loadWorker(buildDir = HERE) {
  let src = fs.readFileSync(path.join(HERE, 'worker.js'), 'utf8');

  const importLine = "import { connect } from 'cloudflare:sockets';";
  if (!src.includes(importLine)) throw new Error('worker.js: cloudflare:sockets import not found (upstream changed?)');
  src = src.replace(importLine, `import { connect } from ${JSON.stringify(pathToFileURL(path.join(HERE, 'cf-sockets.mjs')).href)};`);

  const upgradeRe = /new Response\(null, \{\s*status: 101,\s*webSocket: clientSocket,/;
  if (!upgradeRe.test(src)) throw new Error('worker.js: websocket upgrade response not found (upstream changed?)');
  src = src.replace(upgradeRe, 'globalThis.__twpUpgrade(clientSocket, {');

  globalThis.WebSocketPair = class {
    constructor() {
      const ws = new NodeWebSocket();
      this[0] = ws; // "client" end
      this[1] = ws; // "server" end (same object here)
    }
  };
  globalThis.__twpUpgrade = (ws, init) => {
    const res = new Response(null, { status: 200, headers: init.headers });
    Object.defineProperty(res, '__upgrade', { value: ws });
    return res;
  };

  fs.mkdirSync(buildDir, { recursive: true });
  const out = path.join(buildDir, 'worker.node.mjs');
  fs.writeFileSync(out, src);
  return import(pathToFileURL(out).href);
}

function toRequest(req, env, body) {
  const rawHost = (env.PUBLIC_HOST || req.headers.host || '').toLowerCase();
  const host = rawHost.replace(/:\d+$/, '');
  if (!/^[a-z0-9.-]+$/.test(host) && !/^\[[0-9a-f:]+\]$/.test(host)) return null;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.startsWith(':')) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  const init = { method: req.method, headers };
  if (body && body.length) init.body = body;
  return new Request(`https://${host}${req.url}`, init);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve(null);
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function writeRawResponse(socket, status, headers, body) {
  const lines = [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Status'}`];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  lines.push(`content-length: ${body.length}`, 'connection: close', '', '');
  socket.end(Buffer.concat([Buffer.from(lines.join('\r\n')), body]));
}

export async function createTwpServer({ env = process.env, buildDir = HERE, log = () => {} } = {}) {
  const worker = await loadWorker(buildDir);
  const workerEnv = { SECRET: env.SECRET, PROXY_SECRET: env.PROXY_SECRET, ADMIN: env.ADMIN, MAX_DIALS: env.MAX_DIALS };
  const stats = { active: 0, total: 0 };

  async function run(req, body) {
    const request = toRequest(req, env, body);
    if (!request) return null;
    return worker.default.fetch(request, workerEnv);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const response = await run(req, await readBody(req));
      if (!response) { res.writeHead(400).end(); return; }
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      const payload = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, headers);
      res.end(req.method === 'HEAD' ? undefined : payload);
    } catch {
      if (!res.headersSent) res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
    }
  });

  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const response = await run(req, null);
      if (response && response.__upgrade) {
        const ws = response.__upgrade;
        const protocol = response.headers.get('sec-websocket-protocol') || '';
        if (ws.attach(req, socket, head, protocol)) {
          stats.active++; stats.total++;
          log(`ws open  (active=${stats.active}, total=${stats.total})`);
          ws.addEventListener('close', () => {
            stats.active--;
            log(`ws close (active=${stats.active}, total=${stats.total})`);
          });
        }
        return;
      }
      const status = response ? response.status : 400;
      const body = Buffer.from(response ? await response.arrayBuffer() : '');
      const headers = {};
      if (response) response.headers.forEach((v, k) => { headers[k] = v; });
      delete headers['content-length'];
      writeRawResponse(socket, status, headers, body);
    } catch {
      writeRawResponse(socket, 404, { 'content-type': 'text/plain' }, Buffer.from('Not Found'));
    }
  });

  server.keepAliveTimeout = 65000;
  server.twpStats = stats;
  return server;
}

async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    console.error(`Node.js 18+ is required (found ${process.versions.node}).`);
    process.exit(1);
  }
  const secret = (env => env.PROXY_SECRET || env.SECRET || '')(process.env).trim();
  if (!/^(dd)?[0-9a-fA-F]{32}$/.test(secret)) {
    console.error('SECRET must be 32 hex characters (optionally prefixed with "dd").');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const server = await createTwpServer({
    env: process.env,
    buildDir: process.env.TWP_BUILD_DIR || HERE,
    log: (m) => console.log(`[twp] ${m}`),
  });
  server.listen(port, host, () => console.log(`[twp] listening on http://${host}:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
