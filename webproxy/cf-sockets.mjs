// cf-sockets.mjs - Node.js stand-in for Cloudflare's `cloudflare:sockets`.
//
// worker.js only needs `connect({hostname, port})` returning an object with
// { opened, closed, readable, writable, close() }. This builds exactly that on
// top of node:net so the unmodified worker code can run on a normal VPS.

import net from 'node:net';
import { Readable, Writable } from 'node:stream';

export function connect(address, options = {}) {
  // Test hook (same idea as the mock loader used by the upstream TWP tests).
  if (typeof globalThis.__twpConnectHook === 'function') {
    return globalThis.__twpConnectHook(address, options);
  }

  const socket = new net.Socket({ allowHalfOpen: Boolean(options.allowHalfOpen) });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30000);
  socket.on('error', () => {}); // errors surface through the web streams / `opened`

  const opened = new Promise((resolve, reject) => {
    socket.once('connect', () => resolve({ remoteAddress: address.hostname }));
    socket.once('error', reject);
  });
  const closed = new Promise((resolve) => socket.once('close', () => resolve()));

  socket.connect({ host: address.hostname, port: address.port });

  return {
    opened,
    closed,
    readable: Readable.toWeb(socket),
    writable: Writable.toWeb(socket),
    close() {
      socket.destroy();
    },
  };
}
