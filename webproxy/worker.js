/**
 * Telegram WEB proxy engine.
 *
 * One self-contained module that runs in two places:
 *   - Cloudflare Workers: `export default` is a normal Worker (uses cloudflare:sockets).
 *   - Node.js: server.mjs calls `default.createEngine(platform)` with its own TCP/WebSocket glue.
 *
 * What it does, in short:
 *   1. Telegram opens  https://<host>/?bridge=<capability>  in a hidden WebView.
 *      The capability proves the app knows the secret (HMAC over the hostname).
 *   2. We answer with a tiny "bridge" page. Its script talks to the app (Android bridge object or
 *      a MessageChannel on desktop) and to us (HTTPS session call + WebSocket carrier).
 *   3. Over the WebSocket the app multiplexes streams (OPEN/DATA/CLOSE/WINDOW frames). For every
 *      stream we open a TCP connection to a Telegram datacenter and translate the client's
 *      Obfuscated2 transport (keyed with the proxy secret) into the datacenter's own transport.
 */

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

const DEFAULT_SECRET = '000102030405060708090a0b0c0d0e0f';

// Frame types of the carrier protocol.
const F = { OPEN: 1, DATA: 2, CLOSE: 3, WINDOW: 4, PING: 5, PONG: 6, HELLO: 0x10, WELCOME: 0x11, BYE: 0x1f };

const HELLO_BYTES = Uint8Array.of(F.HELLO, 0, 0, 0, 0, 0, 0, 1, 1);
const WELCOME_BYTES = Uint8Array.of(F.WELCOME, 0, 0, 0, 0, 0, 0, 0);

const LIMITS = {
  chunk: 64 * 1024,            // max DATA payload we emit
  batch: 128 * 1024,           // coalesce outgoing frames up to this size
  wsBacklog: 2 * 1024 * 1024,  // pause reading from DC when the socket has this much queued
  window: 4 * 1024 * 1024,     // initial downlink credit per stream
  windowGrantAt: 64 * 1024,    // send WINDOW once this many uplink bytes were consumed
  framePayload: 1024 * 1024,
  framesPerMessage: 4096,
  message: 4 * 1024 * 1024,
  streams: 48,                 // concurrent streams per carrier
  retiredIds: 4096,
  dialTimeoutMs: 4500,
  pingMs: 20000,
};

const TOKEN_TTL = { boot: 120, session: 600, renew: 3600 };
const KIND_BOOT = 1;
const KIND_SESSION = 2;

// Public Telegram datacenter addresses (TCP/443). Negative DC ids are media DCs of the same number.
const DATACENTERS = {
  1: ['149.154.175.50', '149.154.175.51', '149.154.175.54'],
  2: ['149.154.167.50', '149.154.167.51', '149.154.167.92'],
  3: ['149.154.175.100', '149.154.175.101'],
  4: ['149.154.167.91', '149.154.167.92'],
  5: ['149.154.171.5', '149.154.171.6'],
};

const TRANSPORT_TAGS = new Set([0xefefefef, 0xeeeeeeee, 0xdddddddd]);
const PADDED_TAG = 0xdddddddd;
// First-word values a transport init must never start with (they look like other protocols).
const RESERVED_FIRST_WORDS = new Set([0x44414548, 0x54534f50, 0x20544547, 0x4954504f, 0xdddddddd, 0xeeeeeeee, 0x02010316]);

const enc = new TextEncoder();

// ---------------------------------------------------------------------------------------------
// Small byte helpers
// ---------------------------------------------------------------------------------------------

const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function fromHex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

function b64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const reversed = (b) => Uint8Array.from(b).reverse();

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-256', cat(...parts)));

async function hmacKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC', key, data));

// ---------------------------------------------------------------------------------------------
// AES-256-CTR as a stateful stream (WebCrypto only offers one-shot calls)
// ---------------------------------------------------------------------------------------------

const MASK128 = (1n << 128n) - 1n;

function bigFromBytes(b) {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function bytesFromBig(n) {
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

async function ctrStream(keyBytes, iv) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['encrypt']);
  const base = bigFromBytes(iv);
  let pos = 0; // bytes already consumed from the keystream
  return {
    /** XORs `data` with the next keystream bytes. Position advances synchronously, so call order = stream order. */
    async apply(data) {
      if (!data.length) return data;
      const lead = pos % 16;
      const counter = bytesFromBig((base + BigInt(Math.floor(pos / 16))) & MASK128);
      pos += data.length;
      let input = data;
      if (lead) { input = new Uint8Array(lead + data.length); input.set(data, lead); }
      const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 128 }, key, input));
      return lead ? out.subarray(lead) : out;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Frames: [type:1][stream id:3][length:4][payload]
// ---------------------------------------------------------------------------------------------

function frame(type, id, payload) {
  const n = payload ? payload.length : 0;
  const out = new Uint8Array(8 + n);
  out[0] = type;
  out[1] = id >>> 16; out[2] = id >>> 8; out[3] = id;
  out[4] = n >>> 24; out[5] = n >>> 16; out[6] = n >>> 8; out[7] = n;
  if (n) out.set(payload, 8);
  return out;
}

function parseFrames(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const list = [];
  let at = 0;
  while (at < bytes.length) {
    if (list.length >= LIMITS.framesPerMessage || bytes.length - at < 8) throw new Error('bad batch');
    const n = view.getUint32(at + 4);
    if (n > LIMITS.framePayload || at + 8 + n > bytes.length) throw new Error('bad length');
    list.push({ type: bytes[at], id: (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3], payload: bytes.subarray(at + 8, at + 8 + n) });
    at += 8 + n;
  }
  if (!list.length) throw new Error('empty batch');
  return list;
}

/** Frames a client is allowed to send once the session exists. */
function checkClientFrame(f) {
  const n = f.payload.length;
  if (f.id === 0) {
    if ((f.type !== F.PONG && f.type !== F.BYE) || n > 64) throw new Error('bad control frame');
    return;
  }
  switch (f.type) {
    case F.OPEN:
    case F.CLOSE:
      if (n !== 0) throw new Error('unexpected payload');
      return;
    case F.DATA:
      if (n === 0) throw new Error('empty data');
      return;
    case F.WINDOW:
      if (n !== 4 || new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0) === 0) throw new Error('bad window');
      return;
    default:
      throw new Error('unknown frame');
  }
}

// ---------------------------------------------------------------------------------------------
// Configuration and signed tokens
// ---------------------------------------------------------------------------------------------

const configCache = { raw: null, value: null };

function readSecret(env) {
  const v = (env && (env.PROXY_SECRET || env.SECRET)) || '';
  return String(v).trim().toLowerCase() || DEFAULT_SECRET;
}

async function loadConfig(env) {
  const raw = readSecret(env);
  if (configCache.raw !== raw) {
    configCache.raw = raw;
    configCache.value = buildConfig(raw).catch((e) => { configCache.raw = null; throw e; });
  }
  return configCache.value;
}

async function buildConfig(raw) {
  const m = /^(dd)?([0-9a-f]{32})$/.exec(raw);
  if (!m) return null;
  const full = fromHex(raw);
  const secret16 = fromHex(m[2]);
  const padded = Boolean(m[1]);
  const capKey = await hmacKey(full);
  return {
    raw,
    full,
    secret16,
    padded,
    capKey,
    capKey16: padded ? await hmacKey(secret16) : capKey,
    tokenKey: await hmacKey(await hmac(capKey, enc.encode('webproxy-token-key'))),
  };
}

/** token = base64url( kind | issuedAt(4) | random(11) | mac(16) ) -> 43 chars */
async function issueToken(cfg, kind, now = Math.floor(Date.now() / 1000)) {
  const body = new Uint8Array(16);
  body[0] = kind;
  new DataView(body.buffer).setUint32(1, now);
  body.set(randomBytes(11), 5);
  const mac = (await hmac(cfg.tokenKey, body)).subarray(0, 16);
  return b64u(cat(body, mac));
}

async function checkToken(cfg, token, kind, maxAge, now = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  let raw;
  try { raw = unb64u(token); } catch { return false; }
  if (raw.length !== 32 || raw[0] !== kind) return false;
  const mac = (await hmac(cfg.tokenKey, raw.subarray(0, 16))).subarray(0, 16);
  if (!sameBytes(mac, raw.subarray(16))) return false;
  const age = now - new DataView(raw.buffer, raw.byteOffset, 16).getUint32(1);
  return age >= -30 && age <= maxAge;
}

function bearer(request) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec((request.headers.get('Authorization') || '').trim());
  return m ? m[1] : '';
}

function adminPath(env) {
  if (!env || typeof env.ADMIN !== 'string') return null;
  const p = env.ADMIN.trim().replace(/^\/+|\/+$/g, '');
  return p || null;
}

function dialLimit(env) {
  const n = parseInt(env && env.MAX_DIALS, 10);
  return Number.isFinite(n) && n >= 4 ? Math.min(n, 100000) : 45;
}

// ---------------------------------------------------------------------------------------------
// Obfuscated2: client transport <-> datacenter transport
// ---------------------------------------------------------------------------------------------

function normalizeDc(raw) {
  if (raw === 0) return 2;
  let n = Math.abs(raw);
  if (n > 10000) n %= 10000;
  if (!DATACENTERS[n]) return null;
  return raw < 0 ? -n : n;
}

/**
 * The first 64 bytes of every client stream are an init block. Bytes 8..55 carry the key material;
 * the real key is SHA-256(material || secret). Decrypting the block reveals transport tag + DC id.
 */
async function readClientInit(cfg, init) {
  const upKey = await sha256(init.subarray(8, 40), cfg.secret16);
  const up = await ctrStream(upKey, init.slice(40, 56));
  const plain = await up.apply(init); // consumes keystream bytes 0..63

  const rev = reversed(init.subarray(8, 56));
  const downKey = await sha256(rev.subarray(0, 32), cfg.secret16);
  const downIv = rev.slice(32, 48);

  const view = new DataView(plain.buffer, plain.byteOffset, 64);
  const tag = view.getUint32(56);
  const dcRaw = view.getInt16(60, true);
  const dc = normalizeDc(dcRaw);
  return { up, downKey, downIv, tag, dc: dc === null ? dcRaw : dc };
}

/**
 * Builds the init block for the datacenter. We bake the *client's* downlink key into it (reversed,
 * as the DC will reverse it again), so everything the DC sends back is already encrypted for the
 * client and can be forwarded untouched.
 */
async function buildDcInit(client) {
  for (;;) {
    const init = randomBytes(64);
    const view = new DataView(init.buffer);
    const w0le = view.getUint32(0, true);
    const w0be = view.getUint32(0, false);
    if (init[0] === 0xef || (init[0] === 0x16 && init[1] === 0x03) || RESERVED_FIRST_WORDS.has(w0le) || RESERVED_FIRST_WORDS.has(w0be) || view.getUint32(4, false) === 0) continue;

    init.set(reversed(cat(client.downKey, client.downIv)), 8);
    view.setUint32(56, client.tag);
    view.setInt16(60, client.dc, true);

    const up = await ctrStream(init.slice(8, 40), init.slice(40, 56));
    const sealed = await up.apply(init); // keystream bytes 0..63 used
    const wire = init.slice();
    wire.set(sealed.subarray(56, 64), 56);
    return { wire, up };
  }
}

// ---------------------------------------------------------------------------------------------
// Carrier session: one WebSocket, many multiplexed streams
// ---------------------------------------------------------------------------------------------

function runCarrier(ws, cfg, opts) {
  const { connect, maxDials } = opts;
  const streams = new Map();
  const retired = new Set();
  let dials = 0;
  let closed = false;
  let pinger = null;

  const send = (bytes) => {
    if (closed) return;
    try { ws.send(bytes); } catch { shutdown(4001); }
  };

  function shutdown(code) {
    if (closed) return;
    closed = true;
    if (pinger) clearInterval(pinger);
    for (const s of streams.values()) killStream(s);
    streams.clear();
    try { ws.close(code); } catch {}
  }

  function killStream(s) {
    if (s.dead) return;
    s.dead = true;
    if (s.wake) { const w = s.wake; s.wake = null; w(); }
    try { s.reader && s.reader.cancel().catch(() => {}); } catch {}
    try { s.tcp && s.tcp.close(); } catch {}
    s.tcp = null;
  }

  function endStream(s, tellPeer) {
    if (s.dead) return;
    killStream(s);
    streams.delete(s.id);
    if (tellPeer && !closed) send(frame(F.CLOSE, s.id));
  }

  // --- credit we give back to the client for uplink bytes we consumed
  function grant(s, n) {
    s.owed += n;
    if (s.owed >= LIMITS.windowGrantAt) return flushGrant(s);
    if (s.grantQueued) return;
    s.grantQueued = true;
    queueMicrotask(() => flushGrant(s));
  }
  function flushGrant(s) {
    s.grantQueued = false;
    if (s.dead || closed || s.owed <= 0) return;
    const n = s.owed;
    s.owed = 0;
    send(frame(F.WINDOW, s.id, Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n)));
  }

  // --- DC -> client
  async function pump(s) {
    try {
      while (!s.dead && !closed) {
        if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > LIMITS.wsBacklog) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        const { value, done } = await s.reader.read();
        if (done || s.dead || closed) break;
        if (!value || !value.length) continue;
        await forward(s, value);
      }
    } catch {}
    endStream(s, true);
  }

  async function forward(s, chunk) {
    let batch = [];
    let size = 0;
    const flush = () => {
      if (!batch.length) return;
      send(batch.length === 1 ? batch[0] : cat(...batch));
      batch = [];
      size = 0;
    };
    for (let at = 0; at < chunk.length;) {
      while (s.credit <= 0 && !s.dead && !closed) {
        flush();
        await new Promise((r) => { s.wake = r; });
      }
      if (s.dead || closed) return;
      const n = Math.min(LIMITS.chunk, chunk.length - at, s.credit);
      s.credit -= n;
      const f = frame(F.DATA, s.id, chunk.subarray(at, at + n));
      batch.push(f);
      size += f.length;
      at += n;
      if (size >= LIMITS.batch) flush();
    }
    flush();
  }

  // --- client -> DC
  async function openUpstream(s, rest) {
    const client = await readClientInit(cfg, s.init);
    const okTag = TRANSPORT_TAGS.has(client.tag) && (!cfg.padded || client.tag === PADDED_TAG);
    if (!okTag || normalizeDc(client.dc) === null) throw new Error('rejected init');

    const [dcInit, tcp] = await Promise.all([buildDcInit(client), dialDatacenter(connect, client.dc)]);
    if (s.dead || closed) { try { tcp.close(); } catch {} return; }

    s.tcp = tcp;
    s.writer = tcp.writable.getWriter();
    s.reader = tcp.readable.getReader();
    s.clientUp = client.up;
    s.dcUp = dcInit.up;

    let first = dcInit.wire;
    if (rest.length) first = cat(first, await s.dcUp.apply(await s.clientUp.apply(rest)));
    await s.writer.write(first);
    s.ready = true;
    pump(s);
  }

  async function uplink(s, data) {
    if (s.dead || closed) return;
    let body = data;
    if (!s.ready) {
      const take = Math.min(64 - s.initLen, body.length);
      s.init.set(body.subarray(0, take), s.initLen);
      s.initLen += take;
      body = body.subarray(take);
      if (s.initLen < 64) return grant(s, data.length);
      await openUpstream(s, body);
      if (!s.dead) grant(s, data.length);
      return;
    }
    if (body.length) await s.writer.write(await s.dcUp.apply(await s.clientUp.apply(body)));
    grant(s, data.length);
  }

  function onFrame(f) {
    if (f.id === 0) {
      if (f.type === F.BYE) shutdown(1000);
      return;
    }
    if (f.type === F.OPEN) {
      if (retired.has(f.id)) return shutdown(4001); // ids are single-use
      if (retired.size >= LIMITS.retiredIds) retired.delete(retired.values().next().value);
      retired.add(f.id);
      if (dials >= maxDials || streams.size >= LIMITS.streams) return send(frame(F.CLOSE, f.id));
      dials++;
      streams.set(f.id, {
        id: f.id, dead: false, ready: false,
        credit: LIMITS.window, wake: null, owed: 0, grantQueued: false,
        init: new Uint8Array(64), initLen: 0,
        tcp: null, reader: null, writer: null, clientUp: null, dcUp: null,
        chain: Promise.resolve(),
      });
      return;
    }
    const s = streams.get(f.id);
    if (!s) { if (!retired.has(f.id)) shutdown(4001); return; }
    if (f.type === F.DATA) {
      const copy = f.payload.slice();
      s.chain = s.chain.then(() => uplink(s, copy)).catch(() => endStream(s, true));
    } else if (f.type === F.CLOSE) {
      endStream(s, false);
    } else if (f.type === F.WINDOW) {
      s.credit = Math.min(0x7fffffff, s.credit + new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0));
      if (s.wake) { const w = s.wake; s.wake = null; w(); }
    }
  }

  // incoming websocket messages are handled strictly in order
  let inbox = Promise.resolve();
  ws.addEventListener('message', (ev) => {
    if (closed) return;
    inbox = inbox.then(async () => {
      if (closed) return;
      let data = ev.data;
      if (typeof Blob !== 'undefined' && data instanceof Blob) data = await data.arrayBuffer();
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
      if (!bytes || !bytes.length || bytes.length > LIMITS.message) return shutdown(4001);
      let frames;
      try { frames = parseFrames(bytes); frames.forEach(checkClientFrame); } catch { return shutdown(4001); }
      for (const f of frames) { if (closed) return; onFrame(f); }
    }).catch(() => shutdown(4001));
  });
  ws.addEventListener('close', () => shutdown(1000));
  ws.addEventListener('error', () => shutdown(1000));

  // keep-alive; the PING payload is a fresh session token the client uses to renew its session
  pinger = setInterval(() => {
    if (closed) return;
    issueToken(cfg, KIND_SESSION).then((t) => send(frame(F.PING, 0, enc.encode(t))), () => {});
  }, LIMITS.pingMs);
}

async function dialDatacenter(connect, dc) {
  const hosts = DATACENTERS[Math.abs(dc)];
  if (!hosts) throw new Error('unsupported dc');
  let last = null;
  for (const host of hosts) {
    try { return await connect(host, 443, LIMITS.dialTimeoutMs); } catch (e) { last = e; }
  }
  throw last || new Error('dc unreachable');
}

// ---------------------------------------------------------------------------------------------
// Bridge page (runs inside Telegram's hidden WebView)
// ---------------------------------------------------------------------------------------------

const BRIDGE_JS = String.raw`(() => {
'use strict';
const nonce = (/^#android=([A-Za-z0-9_-]{43})$/.exec(location.hash) || [])[1] || '';
history.replaceState(null, '', location.pathname);

const HELLO = new Uint8Array([16, 0, 0, 0, 0, 0, 0, 1, 1]);
const MAX_PAYLOAD = 1048576, MAX_FRAMES = 4096, MAX_MSG = 262144, BACKLOG = 4194304, QUEUE_MAX = 33554432;
const IDLE_MS = 60000, CONNECT_MS = 9000, TRIES = 3, DEATHS = 4, DEATH_WINDOW = 30000;

let token = CFG.boot, closed = false, started = false, port = null, queued = 0, current = null, standby = null, watchdog = 0;
const lanes = new Set(), routes = new Map(), deaths = [];
let up = 0, down = 0;

const post = (v) => { if (port && !closed) port.postMessage(v); };
const status = (state) => post({ t: 'status', state });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function frameBytes(type, id, payload) {
  const n = payload ? payload.length : 0, out = new Uint8Array(8 + n);
  out[0] = type; out[1] = id >>> 16; out[2] = id >>> 8; out[3] = id;
  new DataView(out.buffer).setUint32(4, n);
  if (n) out.set(payload, 8);
  return out;
}
function split(buf) {
  const v = new DataView(buf), list = [];
  for (let at = 0; at < buf.byteLength;) {
    if (buf.byteLength - at < 8 || list.length >= MAX_FRAMES) throw new Error('batch');
    const n = v.getUint32(at + 4), end = at + 8 + n;
    if (n > MAX_PAYLOAD || end > buf.byteLength) throw new Error('frame');
    list.push({ type: v.getUint8(at), id: v.getUint32(at) & 0xffffff, bytes: new Uint8Array(buf, at, end - at), payload: new Uint8Array(buf, at + 8, n) });
    at = end;
  }
  if (!list.length) throw new Error('empty');
  return list;
}
const toBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

function fail() {
  if (closed) return;
  status('failed'); post({ t: 'close' }); shutdown(true);
}
function shutdown(notify) {
  if (closed) return;
  closed = true;
  if (watchdog) clearInterval(watchdog);
  for (const l of Array.from(lanes)) drop(l);
  if (notify && token !== CFG.boot) fetch(CFG.base + 'api/v1/session', req('DELETE', token)).catch(() => {});
  if (port && port.close) port.close();
}
function req(method, tok, body, signal) {
  const headers = {};
  if (tok) headers.Authorization = 'Bearer ' + tok;
  if (body) headers['Content-Type'] = 'application/octet-stream';
  return { method, body, signal, headers, keepalive: method === 'DELETE', mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' };
}

// ---- lanes: one session + one websocket each; a new lane is opened before the old one hits the server's dial limit
function newLane() {
  const l = { ws: null, ready: false, dead: false, opens: 0, streams: new Set(), out: [], outSize: 0, flushing: false, heard: Date.now() };
  lanes.add(l);
  return l;
}
function drop(l) {
  if (l.dead) return false;
  l.dead = true; l.ready = false; lanes.delete(l);
  queued -= l.outSize; l.out = []; l.outSize = 0;
  try { if (l.ws) l.ws.close(); } catch (e) {}
  if (current === l) current = null;
  if (standby === l) standby = null;
  return true;
}
function lost(l) {
  if (!drop(l) || closed) return;
  for (const id of l.streams) { if (routes.get(id) === l) routes.delete(id); post(frameBytes(3, id)); }
  l.streams.clear();
  const now = Date.now();
  deaths.push(now);
  while (deaths.length && now - deaths[0] > DEATH_WINDOW) deaths.shift();
  if (deaths.length >= DEATHS) fail();
}
function idle(l) {
  if (l !== current && l !== standby && !l.streams.size && !l.out.length) drop(l);
}
function openWs(l, session) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(CFG.base.replace(/^http/, 'ws') + 'api/v1/ws', 'tproxy-v1.' + session);
    l.ws = ws; ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => { if (!l.ready) { try { ws.close(); } catch (e) {} reject(new Error('timeout')); } }, CONNECT_MS);
    ws.onopen = () => { clearTimeout(timer); if (l.ws !== ws || l.dead) return reject(new Error('gone')); l.ready = true; l.heard = Date.now(); resolve(); };
    ws.onerror = () => { if (!l.ready) { clearTimeout(timer); reject(new Error('socket')); } };
    ws.onclose = () => { clearTimeout(timer); if (l.ws !== ws) return; if (l.ready) lost(l); else reject(new Error('socket')); };
    ws.onmessage = (ev) => { if (l.ws === ws) fromRelay(l, ev.data); };
  });
}
async function bringUp(l, hello) {
  for (let i = 1; ; i++) {
    let timer = 0;
    try {
      const ctl = new AbortController();
      timer = setTimeout(() => ctl.abort(), CONNECT_MS);
      const r = await fetch(CFG.base + 'api/v1/session', req('POST', token, hello, ctl.signal));
      clearTimeout(timer);
      if (r.status !== 200 || r.headers.get('X-Carrier-Mode') !== 'websocket') throw new Error(r.status === 404 ? 'refused' : 'rejected');
      const session = r.headers.get('X-Session-Token') || '';
      if (!session) throw new Error('token');
      const welcome = await r.arrayBuffer();
      if (l.dead) return null;
      token = session;
      await openWs(l, session);
      return welcome;
    } catch (e) {
      clearTimeout(timer);
      if (l.dead || i >= TRIES || e.message === 'refused') throw e;
      try { if (l.ws) l.ws.close(); } catch (x) {}
      await sleep(500 * i);
    }
  }
}
function prepareStandby() {
  if (standby || closed) return;
  const l = newLane(); standby = l;
  bringUp(l, HELLO.buffer.slice(0)).then((w) => { if (w && !closed && !l.dead) pushOut(l); }, () => { if (!closed) lost(l); });
}
function pickLane() {
  if (current && current.opens < CFG.dials) {
    if (current.opens >= CFG.dials - 12) prepareStandby();
    return current;
  }
  if (standby && standby.opens < CFG.dials) { const old = current; current = standby; standby = null; if (old) idle(old); return current; }
  const l = newLane(); current = l;
  bringUp(l, HELLO.buffer.slice(0)).then(() => pushOut(l), () => { if (!closed) lost(l); });
  return l;
}

// ---- sending (coalesced per tick)
function enqueue(l, bytes) {
  if (l.dead) return;
  if (queued + bytes.length > QUEUE_MAX) return fail();
  queued += bytes.length; l.outSize += bytes.length; l.out.push(bytes);
  pushOut(l);
}
function pushOut(l) {
  if (closed || !l.ready || l.flushing) return;
  l.flushing = true;
  queueMicrotask(() => { l.flushing = false; drain(l); });
}
function drain(l) {
  if (closed || l.dead || !l.ready) return;
  while (l.out.length) {
    if (l.ws.bufferedAmount > BACKLOG) { setTimeout(() => { drain(l); idle(l); }, 10); return; }
    let n = 0, size = 0;
    while (n < l.out.length && n < MAX_FRAMES && (!n || size + l.out[n].length <= MAX_MSG)) size += l.out[n++].length;
    const body = new Uint8Array(size);
    let at = 0;
    for (const b of l.out.splice(0, n)) { body.set(b, at); at += b.length; }
    queued -= size; l.outSize -= size;
    try { l.ws.send(body); } catch (e) { return lost(l); }
    up += size; post({ t: 'traffic', up: size, down: 0 });
  }
}

// ---- app -> relay
function fromApp(f) {
  if (!f.id) return;
  if (f.type === 1) {
    const l = pickLane();
    routes.set(f.id, l); l.streams.add(f.id); l.opens++;
    return enqueue(l, f.bytes.slice());
  }
  const l = routes.get(f.id);
  if (!l) return;
  if (f.type === 3) { routes.delete(f.id); l.streams.delete(f.id); }
  enqueue(l, f.bytes.slice());
  if (f.type === 3) idle(l);
}
// ---- relay -> app
function fromRelay(l, data) {
  if (l.dead || closed) return;
  if (!(data instanceof ArrayBuffer) || !data.byteLength) return lost(l);
  let frames;
  try { frames = split(data); } catch (e) { return lost(l); }
  l.heard = Date.now();
  down += data.byteLength; post({ t: 'traffic', up: 0, down: data.byteLength });
  for (const f of frames) {
    if (!f.id) {
      if (f.type === 5 && f.payload.length <= 64) {
        const text = String.fromCharCode.apply(null, f.payload);
        if (/^[A-Za-z0-9_-]{43}$/.test(text)) token = text;
        enqueue(l, frameBytes(6, 0, f.payload));
      }
      continue;
    }
    if (f.type === 3) { l.streams.delete(f.id); if (routes.get(f.id) === l) routes.delete(f.id); }
    post(toBuffer(f.bytes));
  }
  idle(l);
}

async function start(hello) {
  status('connecting');
  const l = newLane(); current = l;
  try {
    const welcome = await bringUp(l, hello);
    if (!welcome || closed) return;
    post(welcome); status('connected');
    pushOut(l);
    watchdog = setInterval(() => { const now = Date.now(); for (const x of Array.from(lanes)) if (x.ready && now - x.heard > IDLE_MS) lost(x); }, 15000);
  } catch (e) { fail(); }
}
function onApp(data) {
  if (data instanceof ArrayBuffer) {
    if (!started) { started = true; return start(data); }
    let frames;
    try { frames = split(data); } catch (e) { return fail(); }
    frames.forEach(fromApp);
  } else if (data && data.t === 'close') shutdown(true);
}

// ---- how the app reaches us: Android exposes TelegramWebProxy, desktop hands over a MessageChannel
const android = globalThis.TelegramWebProxy;
if (nonce && android && typeof android.postMessage === 'function') {
  port = { postMessage(v) { android.postMessage(v instanceof ArrayBuffer ? v : JSON.stringify(v)); }, close() { android.onmessage = null; } };
  android.onmessage = (ev) => {
    let d = ev.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return; } }
    onApp(d);
  };
  status('connecting');
  android.postMessage(JSON.stringify({ t: 'tproxy-android-init', v: 1, nonce }));
}
addEventListener('message', (ev) => {
  if (port || ev.source !== parent || !ev.data || typeof ev.data !== 'object') return;
  const keys = Object.keys(ev.data).sort();
  if (keys.join() !== 't,v' || ev.data.t !== 'tproxy-init' || ev.data.v !== 1 || ev.ports.length !== 1) return;
  let from; try { from = new URL(ev.origin); } catch (e) { return; }
  if (from.protocol !== 'http:' || from.hostname !== '127.0.0.1' || !from.port || from.origin !== ev.origin) return;
  const ch = ev.ports[0];
  port = { postMessage(v) { if (v instanceof ArrayBuffer) ch.postMessage(v, [v]); else ch.postMessage(v); }, close() { ch.close(); } };
  ch.onmessage = (m) => onApp(m.data);
  ch.start(); status('connecting');
});
addEventListener('pagehide', () => shutdown(true), { once: true });
})();`;

const PERMISSIONS_POLICY = ['accelerometer', 'autoplay', 'camera', 'clipboard-read', 'clipboard-write', 'display-capture', 'encrypted-media', 'fullscreen', 'geolocation', 'gyroscope', 'hid', 'idle-detection', 'magnetometer', 'microphone', 'midi', 'payment', 'picture-in-picture', 'screen-wake-lock', 'serial', 'usb', 'xr-spatial-tracking'].map((p) => `${p}=()`).join(', ');

function bridgePage(host, bootToken, dials) {
  const nonce = b64u(randomBytes(18));
  const cfg = JSON.stringify({ base: `https://${host}/`, boot: bootToken, dials }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connection</title></head><body><script nonce="${nonce}">const CFG=${cfg};${BRIDGE_JS}</script></body></html>`;
  const csp = [
    "default-src 'none'", "base-uri 'none'", "child-src 'none'", `connect-src 'self' wss://${host}`, "font-src 'none'",
    "form-action 'none'", 'frame-ancestors http://127.0.0.1:*', "frame-src 'none'", "img-src 'none'", "manifest-src 'none'",
    "media-src 'none'", "object-src 'none'", `script-src 'nonce-${nonce}'`, "style-src 'none'", "worker-src 'none'",
    'sandbox allow-same-origin allow-scripts',
  ].join('; ');
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, 'Permissions-Policy': PERMISSIONS_POLICY,
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Public pages
// ---------------------------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}


/**
 * Minimal admin page: shows the connection links and warns about weak settings.
 * Self-contained (no external requests, no third-party scripts).
 */
function renderAdminPage(hostname, secretHex, securityStatus = {}) {
  const adminMissing = Boolean(securityStatus.adminMissing);
  const secretDefault = Boolean(securityStatus.secretDefault);
  const deepLink = `tg://webproxy?server=${hostname}&secret=${secretHex}`;
  const webLink = `https://t.me/webproxy?server=${hostname}&secret=${secretHex}`;
  const warnings = [];
  if (secretDefault) warnings.push('SECRET is the public default value. Set your own 32-hex secret. / مقدار SECRET پیش‌فرض و عمومی است؛ یک secret اختصاصی بگذارید.');
  if (adminMissing) warnings.push('ADMIN is not set; this page is public at "/". Set ADMIN to hide it. / متغیر ADMIN تنظیم نشده و این صفحه عمومی است.');
  const warnHtml = warnings.map((w) => `<p class="warn">${escapeHtml(w)}</p>`).join('');

  const html = `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Web Proxy</title>
<style>
:root{color-scheme:dark light;--bg:#0e1116;--fg:#e6e8eb;--mut:#8b94a0;--card:#171b22;--line:#262c36;--acc:#3b9eff;--warn:#f0b429}
@media (prefers-color-scheme:light){:root{--bg:#f5f6f8;--fg:#14181f;--mut:#5b6572;--card:#fff;--line:#dfe3e8;--acc:#0b6bcb;--warn:#8a5a00}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:24px 16px}h1{font-size:20px;margin:0 0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 12px}
.lbl{color:var(--mut);font-size:13px;margin:0 0 4px}
code{display:block;direction:ltr;text-align:left;word-break:break-all;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:13px ui-monospace,monospace}
.row{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
a.btn,button{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:8px 14px;font:inherit;text-decoration:none;cursor:pointer}
button.alt{background:transparent;color:var(--acc);border:1px solid var(--acc)}
.warn{color:var(--warn);border:1px solid var(--warn);border-radius:8px;padding:8px 12px;margin:0 0 12px}
</style>
</head>
<body><main>
<h1>Telegram Web Proxy</h1>
${warnHtml}
<div class="card"><p class="lbl">Server</p><code>${escapeHtml(hostname)}</code></div>
<div class="card"><p class="lbl">Secret</p><code id="s">${escapeHtml(secretHex)}</code></div>
<div class="card"><p class="lbl">Link</p><code id="l">${escapeHtml(deepLink)}</code>
<div class="row"><a class="btn" href="${escapeHtml(deepLink)}">Open in Telegram</a><button class="alt" data-c="l">Copy</button></div></div>
<div class="card"><p class="lbl">Share link</p><code id="w">${escapeHtml(webLink)}</code>
<div class="row"><button class="alt" data-c="w">Copy</button></div></div>
<script>
document.querySelectorAll('button[data-c]').forEach(function(b){b.onclick=function(){
var t=document.getElementById(b.dataset.c).textContent;
if(navigator.clipboard){navigator.clipboard.writeText(t).then(function(){b.textContent='Copied'})}
};});
</script>
</main></body></html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}



// ---------------------------------------------------------------------------------------------
// Built-in cover site: a generic technology news magazine (fictional brand taken from the domain)
// ---------------------------------------------------------------------------------------------

const CATEGORIES = { mobile: 'Mobile', software: 'Software', security: 'Security', hardware: 'Hardware', web: 'Web & Cloud', guides: 'Guides' };

const POSTS = [
  { slug: 'phone-battery-health-2026', cat: 'mobile', date: '2026-11-12', title: 'How to keep your phone battery healthy for years', lead: 'Charging habits matter less than heat, but a few simple rules still add up.', body: [
    'Lithium-ion batteries wear out by cycles and by stress. Fast charging in a hot room or leaving a phone on a car dashboard does more damage than topping up at 80 percent ever will.',
    'Most recent phones include an optimised-charging mode that pauses at 80 percent overnight and finishes shortly before you wake up. Turn it on once and forget about it.',
    'If battery life drops suddenly rather than gradually, check the battery usage screen first. A single misbehaving app is a far more common culprit than a failing cell.' ] },
  { slug: 'browser-updates-explained', cat: 'software', date: '2026-11-10', title: 'Why your browser updates so often, and why you should let it', lead: 'Short release cycles are not a gimmick. They are how most security fixes reach you.', body: [
    'Major browsers now ship a new version roughly every four weeks, with smaller security patches in between. The cadence looks hectic, but each release carries fewer changes and is easier to test.',
    'The practical advice has not changed in a decade: restart when the browser asks, keep extensions to the ones you actually use, and remove anything you installed once and forgot.',
    'Extensions deserve special suspicion. They can read every page you visit, and ownership of popular ones changes hands more often than most people realise.' ] },
  { slug: 'passkeys-for-everyone', cat: 'security', date: '2026-11-08', title: 'Passkeys for everyone: what changes and what does not', lead: 'Signing in without a password is finally easy. Here is what to set up first.', body: [
    'A passkey replaces the password with a key pair stored on your device. The website only ever sees the public half, so there is nothing for an attacker to steal from a breached database.',
    'Start with your email and your primary cloud account, because those unlock everything else. Add a passkey, keep the old password for now and make sure you have a recovery method.',
    'The weak point moves from the website to the device, so a screen lock and device backups matter more than they used to.' ] },
  { slug: 'ssd-buying-guide', cat: 'hardware', date: '2026-11-05', title: 'SSD buying guide: what the spec sheet does not tell you', lead: 'Peak speeds sell drives; sustained performance and endurance decide whether you are happy.', body: [
    'Headline sequential speeds are measured in short bursts. Once the fast cache fills, many budget drives fall to a fraction of the advertised figure, which only matters if you move large files often.',
    'For a system drive, look at random read performance and the warranty. A five-year warranty with a generous terabytes-written rating is a better signal than a bigger number on the box.',
    'Heat is the other variable. A drive that throttles under a graphics card is slower in practice than a cooler, nominally slower model.' ] },
  { slug: 'home-wifi-checklist', cat: 'guides', date: '2026-11-03', title: 'A ten-minute checklist for faster home Wi-Fi', lead: 'Most slow networks are fixed by placement and settings, not by a new router.', body: [
    'Move the router out of the cabinet and off the floor. Height and open space matter more than any antenna marketing.',
    'Use the 5 GHz band for nearby devices and leave 2.4 GHz for things that are far away or only need a trickle, such as sensors and plugs.',
    'If you rely on a range extender, a wired access point or a mesh system with a cable backhaul will almost always beat it.' ] },
  { slug: 'cloud-costs-small-teams', cat: 'web', date: '2026-10-30', title: 'Cloud costs for small teams: five line items that surprise people', lead: 'The compute bill is rarely the problem. Egress, logs and idle resources are.', body: [
    'Data leaving a provider is billed per gigabyte, and a popular download or a chatty integration can quietly outgrow the servers that produce it.',
    'Logs are the second surprise. Retention defaults are generous, and verbose debug output left on in production turns into a monthly line you never planned for.',
    'Set budgets and alerts on day one. A notification at 50 percent of the expected spend has saved more projects than any optimisation.' ] },
  { slug: 'update-your-router', cat: 'security', date: '2026-10-27', title: 'Your router is probably out of date, and that matters', lead: 'It is the one device every other device trusts, and the one we update least.', body: [
    'Consumer routers receive fewer patches than phones, and many ship with remote administration or default credentials still enabled.',
    'Log in once, change the admin password, disable remote management and check for firmware. If the vendor stopped issuing updates years ago, that is a good reason to replace it.',
    'Guest networks are worth the minute they take to set up. Smart-home gadgets do not need to see your laptop.' ] },
  { slug: 'tablet-or-laptop', cat: 'hardware', date: '2026-10-22', title: 'Tablet or laptop? A practical way to decide', lead: 'Start from the tasks you do every week, not from the spec sheet.', body: [
    'If most of your day is reading, video calls, notes and light editing, a tablet with a keyboard case does the job and weighs less than a bag of apples.',
    'The moment you rely on several windows, a file manager, or software that is not available as an app, a laptop saves you time every single day.',
    'Used or refurbished business laptops are often the best value, with better keyboards and more ports than consumer models at the same price.' ] },
  { slug: 'offline-maps-travel', cat: 'mobile', date: '2026-10-18', title: 'Offline maps: the travel trick that still saves the day', lead: 'Downloading a region takes a minute and works without a signal or a roaming plan.', body: [
    'Most map apps let you download a city or a whole region over Wi-Fi. Do it before you leave, because airport and hotel networks are not the place to discover you need it.',
    'Offline navigation uses very little battery compared with streaming maps, and it keeps working in tunnels and on trains.',
    'Save your accommodation and a few key places as pins so you can find them even when search is unavailable.' ] },
  { slug: 'markdown-for-notes', cat: 'software', date: '2026-10-14', title: 'Why plain text notes outlive every app', lead: 'Formats change, companies pivot, but a text file opens on everything.', body: [
    'Notes apps come and go. Plain text with light Markdown formatting can be searched, synced by any service and read decades from now without a converter.',
    'A simple folder structure and a consistent date in the file name beats an elaborate system you stop maintaining after a month.',
    'Keep attachments next to the notes that use them, so moving the folder moves everything.' ] },
  { slug: 'two-factor-backup', cat: 'guides', date: '2026-10-09', title: 'Two-factor authentication: do not skip the backup step', lead: 'Losing the phone should be an inconvenience, not a lockout.', body: [
    'When you enable two-factor sign-in, the service offers recovery codes. Store them in your password manager or print them and keep them somewhere safe.',
    'Authenticator apps that support encrypted backup or multiple devices make a replacement phone painless. Set that up while the old one still works.',
    'For your most important accounts, register a second method such as a hardware key or a passkey on another device.' ] },
  { slug: 'static-sites-return', cat: 'web', date: '2026-10-05', title: 'The quiet return of static sites', lead: 'Fast, cheap and hard to break: why more teams are going back to files.', body: [
    'A static site is pre-built pages served from a CDN. There is no database to patch and almost nothing to attack, and pages load fast everywhere.',
    'Dynamic features have not gone away. They moved into small API calls and third-party services that are loaded only where needed.',
    'For documentation, marketing pages and blogs, the maintenance saved is usually worth more than any feature you give up.' ] },
];

const PAGE_SIZE = 6;

function siteBrand(host, env) {
  if (env && env.SITE_NAME) return String(env.SITE_NAME).slice(0, 40);
  const l = host.split('.').filter(Boolean);
  let label = l.length >= 2 ? l[l.length - 2] : l[0] || 'Daily';
  if (l.length >= 3 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].includes(label)) label = l[l.length - 3];
  return label.charAt(0).toUpperCase() + label.slice(1).replace(/[-_]+/g, ' ');
}

function hostHash(host) {
  let h = 2166136261;
  for (const c of host) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
}

function siteCss(host) {
  const hue = hostHash(host) % 360;
  return `:root{--a:hsl(${hue} 70% 42%);--bg:#f6f7f9;--card:#fff;--fg:#1b1f24;--mut:#667085;--line:#e4e7ec}
@media (prefers-color-scheme:dark){:root{--a:hsl(${hue} 75% 66%);--bg:#101317;--card:#181c22;--fg:#e9ebee;--mut:#9aa3af;--line:#2a2f37}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit;text-decoration:none}a:hover{color:var(--a)}.wrap{max-width:1040px;margin:0 auto;padding:0 20px}
.top{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}.bar{display:flex;align-items:center;gap:20px;height:60px}
.brand{font-weight:800;font-size:22px;letter-spacing:-.5px;color:var(--a)}nav{display:flex;gap:16px;overflow-x:auto;flex:1;font-size:15px;white-space:nowrap}nav a{color:var(--mut)}nav a.on,nav a:hover{color:var(--a)}
form.s{display:flex}form.s input{width:150px;padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:14px}
main{padding:28px 0 48px}h1{font-size:30px;line-height:1.25;margin:0 0 10px;letter-spacing:-.5px}h2{font-size:19px;margin:30px 0 12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:18px}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.thumb{height:130px;display:flex;align-items:flex-end;padding:12px;color:#fff;font-weight:700;font-size:13px;letter-spacing:.5px;text-transform:uppercase}
.card .in{padding:14px 16px 16px}.card h3{margin:0 0 6px;font-size:18px;line-height:1.3}.card p{margin:0;color:var(--mut);font-size:14.5px}
.meta{color:var(--mut);font-size:13px;margin-bottom:6px}.hero{display:grid;grid-template-columns:1.4fr 1fr;gap:18px;margin-bottom:8px}.hero .card:first-child .thumb{height:230px}
article{max-width:700px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 28px}article p{margin:0 0 16px;font-size:17px}.lead{font-size:19px;color:var(--mut)}
.pager{display:flex;gap:10px;margin-top:24px}.pager a,.tag{border:1px solid var(--line);background:var(--card);padding:6px 14px;border-radius:999px;font-size:14px}
footer{border-top:1px solid var(--line);background:var(--card);padding:22px 0;color:var(--mut);font-size:14px}footer .wrap{display:flex;flex-wrap:wrap;gap:8px 22px;justify-content:space-between}
@media(max-width:720px){.hero{grid-template-columns:1fr}form.s input{width:100px}}`;
}

function sitePage(host, brand, title, inner, active, desc) {
  const esc = escapeHtml;
  const nav = Object.entries(CATEGORIES).map(([k, v]) => `<a href="/category/${k}"${active === k ? ' class="on"' : ''}>${esc(v)}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title ? `${title} | ${brand}` : `${brand} - Technology news, guides and reviews`)}</title><meta name="description" content="${esc(desc || 'Technology news, practical guides and honest reviews.')}"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="alternate" type="application/rss+xml" title="${esc(brand)}" href="/feed.xml"><link rel="stylesheet" href="/assets/style.css"></head><body><header class="top"><div class="wrap bar"><a class="brand" href="/">${esc(brand)}</a><nav>${nav}</nav><form class="s" action="/search" method="get"><input name="q" placeholder="Search" aria-label="Search"></form></div></header><main class="wrap">${inner}</main><footer><div class="wrap"><span>&copy; ${new Date().getUTCFullYear()} ${esc(brand)}</span><span><a href="/about">About</a> &middot; <a href="/contact">Contact</a> &middot; <a href="/privacy">Privacy</a> &middot; <a href="/feed.xml">RSS</a></span></div></footer></body></html>`;
}

function serveSite(request, host, env) {
  const brand = siteBrand(host, env);
  const esc = escapeHtml;
  const u = new URL(request.url);
  const path = decodeSafe(u.pathname).replace(/(.)\/+$/, '$1');
  const hue = hostHash(host) % 360;
  const html = (status, title, inner, active, desc, ttl = 600) => new Response(request.method === 'HEAD' ? null : sitePage(host, brand, title, inner, active, desc), {
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': status === 200 ? `public, max-age=${ttl}` : 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
  const file = (type, text) => new Response(request.method === 'HEAD' ? null : text, { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' } });
  const thumb = (p) => `<div class="thumb" style="background:linear-gradient(135deg,hsl(${(hue + hostHash(p.slug) % 70) % 360} 60% 40%),hsl(${(hue + 40 + hostHash(p.slug) % 90) % 360} 65% 28%))">${esc(CATEGORIES[p.cat])}</div>`;
  const card = (p) => `<div class="card"><a href="/news/${p.slug}">${thumb(p)}</a><div class="in"><div class="meta">${esc(CATEGORIES[p.cat])} &middot; ${p.date}</div><h3><a href="/news/${p.slug}">${esc(p.title)}</a></h3><p>${esc(p.lead)}</p></div></div>`;
  const pageOf = (items, base, page) => {
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const cur = Math.min(Math.max(page, 1), pages);
    const slice = items.slice((cur - 1) * PAGE_SIZE, cur * PAGE_SIZE);
    const pager = pages > 1 ? `<div class="pager">${cur > 1 ? `<a href="${base}?page=${cur - 1}">&larr; Newer</a>` : ''}${cur < pages ? `<a href="${base}?page=${cur + 1}">Older &rarr;</a>` : ''}</div>` : '';
    return `<div class="grid">${slice.map(card).join('')}</div>${pager}`;
  };
  const page = Math.max(1, parseInt(u.searchParams.get('page') || '1', 10) || 1);

  if (path === '/') {
    const [a, b, c] = POSTS;
    return html(200, '', `<div class="hero">${card(a)}<div class="grid" style="grid-template-columns:1fr">${card(b)}${card(c)}</div></div><h2>Latest</h2>${pageOf(POSTS.slice(3), '/', page)}`);
  }
  if (path === '/news') return html(200, 'News', `<h1>News</h1>${pageOf(POSTS, '/news', page)}`);
  const post = POSTS.find((p) => path === '/news/' + p.slug);
  if (post) {
    const related = POSTS.filter((p) => p.cat === post.cat && p !== post).concat(POSTS.filter((p) => p.cat !== post.cat)).slice(0, 3);
    return html(200, post.title, `<article><div class="meta"><a href="/category/${post.cat}">${esc(CATEGORIES[post.cat])}</a> &middot; ${post.date} &middot; ${esc(brand)} Staff</div><h1>${esc(post.title)}</h1><p class="lead">${esc(post.lead)}</p>${post.body.map((t) => `<p>${esc(t)}</p>`).join('')}</article><h2>Keep reading</h2><div class="grid">${related.map(card).join('')}</div>`, post.cat, post.lead);
  }
  const cat = path.startsWith('/category/') ? path.slice(10) : null;
  if (cat && CATEGORIES[cat]) return html(200, CATEGORIES[cat], `<h1>${esc(CATEGORIES[cat])}</h1>${pageOf(POSTS.filter((p) => p.cat === cat), '/category/' + cat, page)}`, cat);
  if (path === '/search') {
    const q = (u.searchParams.get('q') || '').trim().slice(0, 80);
    const hits = q ? POSTS.filter((p) => (p.title + ' ' + p.lead + ' ' + p.body.join(' ')).toLowerCase().includes(q.toLowerCase())) : [];
    return html(200, 'Search', `<h1>Search</h1><p class="meta">${q ? `${hits.length} result(s) for "${esc(q)}"` : 'Type a word in the box above.'}</p>${hits.length ? `<div class="grid">${hits.map(card).join('')}</div>` : ''}`);
  }
  if (path === '/about') return html(200, 'About', `<article><h1>About ${esc(brand)}</h1><p>${esc(brand)} is an independent technology publication. We write about phones, software, security and the web in plain language, and we test what we recommend.</p><p>Articles are written and edited by a small group of contributors. Corrections are welcome and are noted at the bottom of the article that changed.</p></article>`);
  if (path === '/contact') return html(200, 'Contact', `<article><h1>Contact</h1><p>Tips, corrections and general questions: <a href="mailto:editor@${esc(host)}">editor@${esc(host)}</a>. We read everything, but replies can take a few days.</p></article>`);
  if (path === '/privacy') return html(200, 'Privacy', `<article><h1>Privacy</h1><p>This site does not use advertising trackers or third-party analytics. Server logs are kept for a short time for troubleshooting and security, and are not shared.</p></article>`);
  if (path === '/assets/style.css') return file('text/css; charset=utf-8', siteCss(host));
  if (path === '/favicon.svg' || path === '/favicon.ico') return file('image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="hsl(${hue} 65% 42%)"/><text x="16" y="23" font-size="19" text-anchor="middle" fill="#fff" font-family="sans-serif" font-weight="700">${esc(brand.charAt(0))}</text></svg>`);
  if (path === '/robots.txt') return file('text/plain; charset=utf-8', `User-agent: *\nAllow: /\nSitemap: https://${host}/sitemap.xml\n`);
  if (path === '/feed.xml') {
    const items = POSTS.map((p) => `<item><title>${esc(p.title)}</title><link>https://${host}/news/${p.slug}</link><guid>https://${host}/news/${p.slug}</guid><pubDate>${new Date(p.date + 'T08:00:00Z').toUTCString()}</pubDate><description>${esc(p.lead)}</description></item>`).join('');
    return file('application/rss+xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${esc(brand)}</title><link>https://${host}/</link><description>Technology news, guides and reviews</description>${items}</channel></rss>`);
  }
  if (path === '/sitemap.xml') {
    const urls = ['/', '/news', '/about', '/contact', '/privacy', ...Object.keys(CATEGORIES).map((k) => '/category/' + k), ...POSTS.map((p) => '/news/' + p.slug)];
    return file('application/xml; charset=utf-8', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((x) => `<url><loc>https://${host}${x}</loc></url>`).join('')}</urlset>`);
  }
  return html(404, 'Page not found', `<article><h1>Page not found</h1><p>The page you are looking for does not exist or has moved. Try the <a href="/">home page</a> or search above.</p></article>`);
}

const notFound = () => new Response('<!doctype html><title>404 Not Found</title><h1>404 Not Found</h1>', {
  status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
});

// ---------------------------------------------------------------------------------------------
// Decoy: show a real public website for everything that is not part of the proxy
// ---------------------------------------------------------------------------------------------

const REWRITE_TYPES = /^(text\/(html|css|plain|xml)|application\/(javascript|json|xml|xhtml\+xml|rss\+xml|atom\+xml)|image\/svg\+xml)/i;
const PASS_HEADERS = ['content-type', 'cache-control', 'etag', 'last-modified', 'expires', 'content-language', 'accept-ranges', 'content-range'];

/** Returns a Response mirrored from env.DECOY, or null when no decoy is configured / it is unreachable. */
async function decoy(request, env, host) {
  if (!env || !env.DECOY) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  let base;
  try { base = new URL(String(env.DECOY).trim()); } catch { return null; }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
  if (base.hostname.toLowerCase() === host) return null; // never mirror ourselves

  const url = new URL(request.url);
  const headers = new Headers();
  for (const h of ['accept', 'accept-language', 'user-agent', 'range', 'if-none-match', 'if-modified-since']) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }
  let upstream;
  try {
    upstream = await fetch(new URL(url.pathname + url.search, base.origin), {
      method: request.method, headers, redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
  } catch {
    return null;
  }

  const out = new Headers();
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  const loc = upstream.headers.get('location');
  if (loc) {
    try {
      const to = new URL(loc, base.origin);
      out.set('location', to.origin === base.origin ? `https://${host}${to.pathname}${to.search}${to.hash}` : to.href);
    } catch {}
  }
  const type = upstream.headers.get('content-type') || '';
  if (request.method === 'HEAD' || !upstream.body || upstream.status === 304) {
    return new Response(null, { status: upstream.status, headers: out });
  }
  if (REWRITE_TYPES.test(type)) {
    // only rewrite URLs that point at the mirrored site (relative links need nothing); bare words stay untouched
    const urlRe = new RegExp('(?:https?:)?//' + base.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9.-])', 'gi');
    const text = (await upstream.text()).replace(urlRe, `https://${host}`);
    return new Response(text, { status: upstream.status, headers: out });
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// ---------------------------------------------------------------------------------------------
// Request routing
// ---------------------------------------------------------------------------------------------

/**
 * platform.connect(host, port, timeoutMs) -> Promise<{ readable, writable, close() }>
 * platform.accept(request, subprotocol)   -> { response, socket }   (socket: addEventListener/send/close/bufferedAmount)
 */
function createEngine(platform) {
  async function handle(request, env) {
    const miss = async () => {
      const h = new URL(request.url).hostname.toLowerCase();
      const mirrored = await decoy(request, env, h);
      if (mirrored) return mirrored;
      return request.method === 'GET' || request.method === 'HEAD' ? serveSite(request, h, env) : notFound();
    };
    const cfg = await loadConfig(env);
    if (!cfg) return await miss();

    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    const admin = adminPath(env);
    const method = request.method;

    // 1) bridge entry, opened by the Telegram app
    if (url.pathname === '/' && method === 'GET' && /^\?bridge=[A-Za-z0-9_-]{43}$/.test(url.search)) {
      const given = enc.encode(url.search.slice(8));
      const ctx = enc.encode('tdesktop-web-proxy-bridge-v1\n' + host);
      let ok = sameBytes(given, enc.encode(b64u(await hmac(cfg.capKey, ctx))));
      if (!ok && cfg.padded) ok = sameBytes(given, enc.encode(b64u(await hmac(cfg.capKey16, ctx))));
      return ok ? bridgePage(host, await issueToken(cfg, KIND_BOOT), dialLimit(env)) : await miss();
    }
    if (url.pathname === '/' && url.searchParams.has('bridge')) return await miss();

    // 2) session API used by the bridge page
    if (url.pathname === '/api/v1/session') {
      const tok = bearer(request);
      if (method === 'POST') {
        const allowed = (await checkToken(cfg, tok, KIND_BOOT, TOKEN_TTL.boot)) || (await checkToken(cfg, tok, KIND_SESSION, TOKEN_TTL.renew));
        if (!allowed) return await miss();
        if (parseInt(request.headers.get('Content-Length') || '0', 10) > 64) return await miss();
        const body = new Uint8Array(await request.arrayBuffer());
        if (!sameBytes(body, HELLO_BYTES)) return await miss();
        return new Response(WELCOME_BYTES, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
            'X-Session-Token': await issueToken(cfg, KIND_SESSION), 'X-Down-Cursor': '0', 'X-Carrier-Mode': 'websocket',
          },
        });
      }
      if (method === 'DELETE') {
        return (await checkToken(cfg, tok, KIND_SESSION, TOKEN_TTL.renew)) ? new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }) : await miss();
      }
      return await miss();
    }

    // 3) websocket carrier
    if (url.pathname === '/api/v1/ws' && method === 'GET' && (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      let chosen = '';
      let token = '';
      for (const p of (request.headers.get('Sec-WebSocket-Protocol') || '').split(',')) {
        const m = /^tproxy-v1\.([A-Za-z0-9_-]{43})$/.exec(p.trim());
        if (m) { chosen = p.trim(); token = m[1]; break; }
      }
      if (!token || !(await checkToken(cfg, token, KIND_SESSION, TOKEN_TTL.session))) return await miss();
      const { response, socket } = platform.accept(request, chosen);
      runCarrier(socket, cfg, { connect: platform.connect, maxDials: dialLimit(env) });
      return response;
    }

    // 4) admin page (secret path) / landing page / robots
    const path = decodeSafe(url.pathname).replace(/(.)\/+$/, '$1');
    if (admin !== null && method === 'GET' && path === '/' + admin) {
      return renderAdminPage(host, toHex(cfg.full), { adminMissing: false, secretDefault: cfg.raw === DEFAULT_SECRET || cfg.raw === 'dd' + DEFAULT_SECRET });
    }
    if (url.pathname === '/' && admin === null && method === 'GET') {
      return renderAdminPage(host, toHex(cfg.full), { adminMissing: true, secretDefault: cfg.raw === DEFAULT_SECRET || cfg.raw === 'dd' + DEFAULT_SECRET });
    }
    const mirrored = await decoy(request, env, host);
    if (mirrored) return mirrored;
    if (method === 'GET' || method === 'HEAD') return serveSite(request, host, env);
    return await miss();
  }
  return { handle };
}

function decodeSafe(p) {
  try { return decodeURIComponent(p); } catch { return p; }
}

// ---------------------------------------------------------------------------------------------
// Cloudflare Workers entry point
// ---------------------------------------------------------------------------------------------

let cfEngine = null;

async function cloudflareEngine() {
  if (cfEngine) return cfEngine;
  const { connect } = await import('cloudflare:sockets');
  cfEngine = createEngine({
    async connect(hostname, port, timeoutMs) {
      const sock = connect({ hostname, port }, { secureTransport: 'off', allowHalfOpen: false });
      sock.closed.catch(() => {});
      sock.opened.catch(() => {});
      let timer;
      try {
        await Promise.race([sock.opened, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('connect timeout')), timeoutMs); })]);
      } catch (e) {
        try { sock.close(); } catch {}
        throw e;
      } finally {
        clearTimeout(timer);
      }
      return { readable: sock.readable, writable: sock.writable, close: () => { try { sock.close(); } catch {} } };
    },
    accept(_request, subprotocol) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      try { server.binaryType = 'arraybuffer'; } catch {}
      server.accept();
      return {
        socket: server,
        response: new Response(null, { status: 101, webSocket: client, headers: subprotocol ? { 'Sec-WebSocket-Protocol': subprotocol } : {} }),
      };
    },
  });
  return cfEngine;
}

export default {
  createEngine,
  async fetch(request, env) {
    try {
      return await (await cloudflareEngine()).handle(request, env);
    } catch {
      return notFound();
    }
  },
};
