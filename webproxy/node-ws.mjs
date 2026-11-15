// node-ws.mjs - minimal dependency-free RFC 6455 server-side WebSocket.
//
// Exposes just the Cloudflare-Workers-style surface that worker.js uses:
//   addEventListener('message' | 'close' | 'error'), send(), close(code),
//   accept(), binaryType, bufferedAmount.

import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024; // worker.js itself caps carrier messages at 4 MiB

export class NodeWebSocket {
  constructor() {
    this.binaryType = 'arraybuffer';
    this.listeners = { message: [], close: [], error: [] };
    this.socket = null;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // { opcode, chunks, size }
  }

  accept() {}

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  get bufferedAmount() {
    return this.socket ? this.socket.writableLength : 0;
  }

  emit(type, event) {
    for (const fn of this.listeners[type] || []) {
      try { fn(event); } catch {}
    }
  }

  /** Completes the HTTP upgrade and starts reading frames. */
  attach(req, socket, head, protocol) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return false;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    let head101 =
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n`;
    if (protocol) head101 += `Sec-WebSocket-Protocol: ${protocol}\r\n`;
    head101 += '\r\n';

    this.socket = socket;
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.write(head101);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.finish());
    socket.on('close', () => this.finish());
    if (head && head.length) this.onData(head);
    return true;
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', { code: 1006 });
  }

  onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this.parseFrame()) {}
    } catch {
      this.close(1002);
    }
  }

  parseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return false;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return false;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return false;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) throw new Error('too big');
      len = Number(big);
      offset = 10;
    }
    if (!masked) throw new Error('unmasked client frame');
    if (len > MAX_MESSAGE) throw new Error('too big');
    if (buf.length < offset + 4 + len) return false;

    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(offset + 4 + len);

    if (opcode >= 0x8) {
      if (!fin || len > 125) throw new Error('bad control frame');
      if (opcode === 0x8) {
        this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
      } else if (opcode === 0x9) {
        this.writeFrame(0xa, payload);
      }
      return true;
    }

    if (opcode === 0x0) {
      if (!this.fragments) throw new Error('unexpected continuation');
      this.fragments.chunks.push(payload);
      this.fragments.size += payload.length;
      if (this.fragments.size > MAX_MESSAGE) throw new Error('too big');
      if (fin) {
        const { opcode: op, chunks } = this.fragments;
        this.fragments = null;
        this.deliver(op, Buffer.concat(chunks));
      }
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragments) throw new Error('interleaved data frame');
      if (fin) this.deliver(opcode, payload);
      else this.fragments = { opcode, chunks: [payload], size: payload.length };
    } else {
      throw new Error('bad opcode');
    }
    return true;
  }

  deliver(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', { data: payload.toString('utf8') });
    } else {
      const copy = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
      this.emit('message', { data: copy });
    }
  }

  writeFrame(opcode, payload) {
    if (this.closed || !this.socket || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(header);
    if (len) this.socket.write(payload);
  }

  send(data) {
    if (this.closed) throw new Error('WebSocket is closed');
    let bytes;
    if (typeof data === 'string') {
      this.writeFrame(0x1, Buffer.from(data));
      return;
    }
    if (ArrayBuffer.isView(data)) bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else bytes = Buffer.from(data);
    this.writeFrame(0x2, bytes);
  }

  close(code = 1000) {
    if (this.closed) return;
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      this.writeFrame(0x8, payload);
      socket.end();
    }
    this.finish();
  }
}
