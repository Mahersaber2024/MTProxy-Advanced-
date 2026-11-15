// End-to-end test of the self-hosted server: real HTTP + real WebSocket client,
// a fake Telegram DC on localhost, full Obfuscated2 re-encryption in both directions.
//   node --test webproxy/test/e2e.test.mjs   (Node 22+ for the global WebSocket client)

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { createTwpServer } from '../server.mjs';

const SECRET = '00112233445566778899aabbccddeeff';
const HOST = 'proxy.example.test';

const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const ctr = (key, iv) => crypto.createCipheriv('aes-256-ctr', key, iv);
const rev = (b) => Buffer.from(b).reverse();

function frame(type, id, payload = Buffer.alloc(0)) {
  const h = Buffer.alloc(8);
  h[0] = type;
  h.writeUIntBE(id, 1, 3);
  h.writeUInt32BE(payload.length, 4);
  return Buffer.concat([h, payload]);
}

function request(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: HOST, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function start(extraEnv = {}) {
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twp-test-'));
  const server = await createTwpServer({ env: { SECRET, ADMIN: 'panel-x', ...extraEnv }, buildDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

test('stealth root, admin dashboard and 404s', async () => {
  const { server, port } = await start();
  try {
    const root = await request(port);
    assert.equal(root.status, 200);
    assert.ok(!root.body.toString().includes('webproxy'));

    const admin = await request(port, { url: '/panel-x' });
    assert.equal(admin.status, 200);
    assert.ok(admin.body.toString().includes(SECRET));

    assert.equal((await request(port, { url: '/nope' })).status, 404);
    assert.equal((await request(port, { url: '/?bridge=bad' })).status, 404);
    assert.equal((await request(port, { url: '/api/v1/session', method: 'POST' })).status, 404);
  } finally {
    server.close();
  }
});

test('bridge -> session -> websocket -> obfuscated2 relay to a (fake) DC', async () => {
  const { server, port } = await start();

  // Fake Telegram DC: decrypts what the worker re-encrypted and answers.
  const secret16 = Buffer.from(SECRET, 'hex');
  const clientPlain = Buffer.from('hello telegram dc, this is an mtproto payload!!');
  const dcReply = Buffer.from('reply from the datacenter');
  let dcSaw = null;
  const dc = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < 64 + clientPlain.length || dcSaw) return;
      const wire = buf.subarray(0, 64);
      const dec = ctr(wire.subarray(8, 40), wire.subarray(40, 56));
      const header = dec.update(wire);
      const body = dec.update(buf.subarray(64, 64 + clientPlain.length));
      dcSaw = { tag: header.readUInt32BE(56), dcId: header.readInt16LE(60), body };
      // DC -> client keystream is the reversed wire[8:56] (key||iv), by construction.
      const down = rev(wire.subarray(8, 56));
      sock.write(ctr(down.subarray(0, 32), down.subarray(32, 48)).update(dcReply));
    });
  });
  await new Promise((r) => dc.listen(0, '127.0.0.1', r));
  globalThis.__twpConnectHook = () => {
    const sock = net.connect(dc.address().port, '127.0.0.1');
    const { Readable, Writable } = require_streams();
    return {
      opened: new Promise((res, rej) => { sock.once('connect', () => res({})); sock.once('error', rej); }),
      closed: new Promise((res) => sock.once('close', res)),
      readable: Readable.toWeb(sock),
      writable: Writable.toWeb(sock),
      close() { sock.destroy(); },
    };
  };

  try {
    // 1) bridge page, capability = HMAC-SHA256(secret, "tdesktop-web-proxy-bridge-v1\n" + host)
    const cap = crypto.createHmac('sha256', Buffer.from(SECRET, 'hex')).update(`tdesktop-web-proxy-bridge-v1\n${HOST}`).digest('base64url');
    const bridge = await request(port, { url: `/?bridge=${cap}` });
    assert.equal(bridge.status, 200);
    const boot = /BOOT=("[^"]+")/.exec(bridge.body.toString());
    assert.ok(boot, 'bootstrap token present in bridge html');
    const bootToken = JSON.parse(boot[1]);

    // 2) session
    const hello = Buffer.from([0x10, 0, 0, 0, 0, 0, 0, 1, 1]);
    const sess = await request(port, { url: '/api/v1/session', method: 'POST', headers: { authorization: `Bearer ${bootToken}` }, body: hello });
    assert.equal(sess.status, 200);
    const sessionToken = sess.headers['x-session-token'];
    assert.match(sessionToken, /^[A-Za-z0-9_-]{43}$/);

    // 3) websocket carrier
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, [`tproxy-v1.${sessionToken}`], { headers: { host: HOST } });
    ws.binaryType = 'arraybuffer';
    const inbox = [];
    let wake;
    ws.onmessage = (e) => { inbox.push(Buffer.from(e.data)); wake?.(); };
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    assert.equal(ws.protocol, `tproxy-v1.${sessionToken}`);

    // 4) Obfuscated2 client init (tag 0xdddddddd = padded intermediate, DC 2)
    const init = crypto.randomBytes(64);
    init[0] = 0x01; init.writeUInt32LE(1, 4);
    const upKey = sha256(init.subarray(8, 40), secret16);
    const upIv = init.subarray(40, 56);
    const plainInit = Buffer.from(init);
    plainInit.writeUInt32BE(0xdddddddd, 56);
    plainInit.writeInt16LE(2, 60);
    const up = ctr(upKey, upIv);
    const sealed = up.update(plainInit);                 // keystream bytes 0..63
    const wireInit = Buffer.concat([init.subarray(0, 56), sealed.subarray(56, 64)]);
    const payloadEnc = up.update(clientPlain);           // continues at offset 64
    const downSrc = rev(init.subarray(8, 56));
    const downKey = sha256(downSrc.subarray(0, 32), secret16);
    const downIv = downSrc.subarray(32, 48);

    ws.send(Buffer.concat([frame(1, 1), frame(2, 1, Buffer.concat([wireInit, payloadEnc]))]));

    // 5) read DATA frame back, decrypt with client's down keystream
    const deadline = Date.now() + 5000;
    let received = Buffer.alloc(0);
    while (Date.now() < deadline) {
      for (const msg of inbox.splice(0)) {
        let off = 0;
        while (off + 8 <= msg.length) {
          const type = msg[off];
          const len = msg.readUInt32BE(off + 4);
          if (type === 2) received = Buffer.concat([received, msg.subarray(off + 8, off + 8 + len)]);
          off += 8 + len;
        }
      }
      if (received.length >= dcReply.length) break;
      await new Promise((r) => { wake = r; setTimeout(r, 100); });
    }
    assert.ok(dcSaw, 'fake DC received data');
    assert.equal(dcSaw.tag, 0xdddddddd);
    assert.equal(dcSaw.dcId, 2);
    assert.deepEqual(dcSaw.body, clientPlain);
    assert.deepEqual(ctr(downKey, downIv).update(received), dcReply);
    ws.close();
  } finally {
    delete globalThis.__twpConnectHook;
    dc.close();
    server.close();
  }
});

test('websocket with a bad token is rejected', async () => {
  const { server, port } = await start();
  try {
    const bad = 'A'.repeat(43);
    const result = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, [`tproxy-v1.${bad}`]);
      ws.onopen = () => resolve('open');
      ws.onerror = () => resolve('rejected');
      ws.onclose = () => resolve('rejected');
    });
    assert.equal(result, 'rejected');
  } finally {
    server.close();
  }
});

import { Readable, Writable } from 'node:stream';
function require_streams() { return { Readable, Writable }; }
