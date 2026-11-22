#!/usr/bin/env node
// server.mjs - run the web proxy engine (worker.js) on your own server with plain Node.js.
//
// worker.js is written against a tiny "platform" interface; here it is implemented with node:net
// (TCP to the datacenters) and node-ws.mjs (WebSocket carrier). TLS is expected to be terminated
// by a reverse proxy (nginx/Caddy); this process listens on 127.0.0.1 by default.
//
// Environment (same names as the Cloudflare Worker variables):
//   SECRET       16-byte hex secret (or dd + 32 hex)          [required]
//   ADMIN        secret URL path of the admin page            [recommended]
//   MAX_DIALS    streams per carrier connection (default 45)
//   DECOY        URL of a real public website to show instead of the built-in placeholder page
// Server only:
//   PORT         listen port (default 8787)
//   HOST         listen address (default 127.0.0.1)
//   PUBLIC_HOST  public domain used to verify the bridge capability (default: Host header)

import http from 'node:http';
import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { NodeWebSocket } from './node-ws.mjs';
import worker from './worker.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto; // Node 18

const MAX_BODY = 1024 * 1024;

/** TCP connection with the same shape the engine expects: { readable, writable, close() } */
function tcpConnect(hostname, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.on('error', () => {});
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('connect timeout')); }, timeoutMs);
    socket.once('error', (e) => { clearTimeout(timer); reject(e); });
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve({ readable: Readable.toWeb(socket), writable: Writable.toWeb(socket), close: () => socket.destroy() });
    });
    socket.connect({ host: hostname, port });
  });
}

function toRequest(req, env, body) {
  const host = (env.PUBLIC_HOST || req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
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

function rawReply(socket, status, headers, body) {
  const lines = [`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Status'}`];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  lines.push(`content-length: ${body.length}`, 'connection: close', '', '');
  socket.end(Buffer.concat([Buffer.from(lines.join('\r\n')), body]));
}

export function createWebServer({ env = process.env, connect = tcpConnect, log = () => {} } = {}) {
  const stats = { active: 0, total: 0 };

  // The engine returns { response, socket } from accept(); we keep the socket on a marker response
  // and finish the HTTP upgrade ourselves once the engine has attached its listeners.
  const engine = worker.createEngine({
    connect,
    accept(_request, subprotocol) {
      const socket = new NodeWebSocket();
      const response = new Response(null, { status: 200, headers: subprotocol ? { 'Sec-WebSocket-Protocol': subprotocol } : {} });
      Object.defineProperty(response, 'upgrade', { value: socket });
      return { response, socket };
    },
  });
  const engineEnv = { SECRET: env.SECRET, PROXY_SECRET: env.PROXY_SECRET, ADMIN: env.ADMIN, MAX_DIALS: env.MAX_DIALS, DECOY: env.DECOY };

  async function run(req, body) {
    const request = toRequest(req, env, body);
    return request ? engine.handle(request, engineEnv) : null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const response = await run(req, await readBody(req));
      if (!response) return void res.writeHead(400).end();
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
      if (response && response.upgrade) {
        const ws = response.upgrade;
        if (ws.attach(req, socket, head, response.headers.get('sec-websocket-protocol') || '')) {
          stats.active++; stats.total++;
          log(`carrier open  (active=${stats.active}, total=${stats.total})`);
          ws.addEventListener('close', () => { stats.active--; log(`carrier close (active=${stats.active}, total=${stats.total})`); });
        }
        return;
      }
      const headers = {};
      if (response) response.headers.forEach((v, k) => { headers[k] = v; });
      delete headers['content-length'];
      rawReply(socket, response ? response.status : 400, headers, response ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0));
    } catch {
      rawReply(socket, 404, { 'content-type': 'text/plain' }, Buffer.from('Not Found'));
    }
  });

  server.keepAliveTimeout = 65000;
  server.stats = stats;
  return server;
}

function main() {
  if (Number(process.versions.node.split('.')[0]) < 18) {
    console.error(`Node.js 18+ is required (found ${process.versions.node}).`);
    process.exit(1);
  }
  const secret = (process.env.PROXY_SECRET || process.env.SECRET || '').trim();
  if (!/^(dd)?[0-9a-fA-F]{32}$/.test(secret)) {
    console.error('SECRET must be 32 hex characters (optionally prefixed with "dd").');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const server = createWebServer({ env: process.env, log: (m) => console.log(`[webproxy] ${m}`) });
  server.listen(port, host, () => console.log(`[webproxy] listening on http://${host}:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
