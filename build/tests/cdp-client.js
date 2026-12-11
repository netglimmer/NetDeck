'use strict';
/* Minimal Chrome DevTools Protocol client — no third-party deps.
   Implements just enough of RFC 6455 to talk to Electron's remote debugger. */

const http = require('http');
const crypto = require('crypto');
const net = require('net');

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}

function encodeFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81;
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/* Decoder that accumulates continuation frames (CDP sends large messages
   across multiple TCP reads and sometimes fragmented WS frames). */
class FrameReader {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.fragments = Buffer.alloc(0);
    this.onMessage = onMessage;
  }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const msg = this.take();
      if (msg === null) return;
      this.onMessage(msg);
    }
  }
  take() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < offset + 2) return null;
      len = b.readUInt16BE(offset); offset += 2;
    } else if (len === 127) {
      if (b.length < offset + 8) return null;
      len = Number(b.readBigUInt64BE(offset)); offset += 8;
    }
    let maskKey = null;
    if (masked) {
      if (b.length < offset + 4) return null;
      maskKey = b.slice(offset, offset + 4); offset += 4;
    }
    if (b.length < offset + len) return null;
    const payload = Buffer.from(b.slice(offset, offset + len));
    this.buf = b.slice(offset + len);
    if (maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
    }
    if (opcode === 0x8) return { close: true };
    if (opcode === 0x9 || opcode === 0xa) return { control: true };
    if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
      this.fragments = Buffer.concat([this.fragments, payload]);
      if (!fin) return { ignore: true };
      const text = this.fragments.toString('utf8');
      this.fragments = Buffer.alloc(0);
      return { text };
    }
    return { ignore: true };
  }
}

async function connect(wsUrl) {
  const u = new URL(wsUrl);
  const port = Number(u.port || 80);
  const pathName = (u.pathname + u.search) || '/';
  const key = crypto.randomBytes(16).toString('base64');
  const socket = net.connect(port, u.hostname || '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const handshake = [
    `GET ${pathName} HTTP/1.1`,
    `Host: ${u.hostname}:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    '\r\n'
  ].join('\r\n');
  socket.write(handshake);

  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

  let id = 0;
  const waiting = new Map();
  const listeners = [];
  let reader = null;
  let upgraded = false;
  let acc = Buffer.alloc(0);
  let handshakeDone = null;
  let handshakeFail = null;

  /* One permanent data sink: bytes before the 101 response are parsed as the
     HTTP handshake, everything after it is fed to the frame reader. Nothing can
     be dropped in the gap between handshake and reader installation. */
  socket.on('data', chunk => {
    acc = Buffer.concat([acc, chunk]);
    if (upgraded) {
      const b = acc;
      acc = Buffer.alloc(0);
      if (reader) reader.push(b);
      return;
    }
    const text = acc.toString('latin1');
    const end = text.indexOf('\r\n\r\n');
    if (end === -1) return;
    const head = text.slice(0, end);
    const restBytes = acc.slice(Buffer.byteLength(head, 'latin1') + 4);
    if (!/HTTP\/1\.1 101/.test(head)) { handshakeFail(new Error('WS handshake failed: ' + head.split('\n')[0])); return; }
    if (head.indexOf(accept) === -1) { handshakeFail(new Error('WS accept key mismatch')); return; }
    upgraded = true;
    acc = restBytes;
    handshakeDone();
  });
  socket.once('error', err => { if (!upgraded && handshakeFail) handshakeFail(err); });

  await new Promise((resolve, reject) => {
    handshakeDone = resolve;
    handshakeFail = reject;
    setTimeout(() => { if (!upgraded) reject(new Error('WS handshake timeout')); }, 15000).unref();
  });

  reader = new FrameReader(msg => {
    if (msg.close) { socket.end(); return; }
    if (msg.ignore || msg.control || !msg.text) return;
    let data;
    try { data = JSON.parse(msg.text); } catch { return; }
    if (data.id !== undefined && waiting.has(data.id)) {
      const { resolve, reject } = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) reject(new Error(data.error.message || JSON.stringify(data.error)));
      else resolve(data.result);
    } else {
      listeners.forEach(fn => fn(data));
    }
  });
  if (acc.length) { const b = acc; acc = Buffer.alloc(0); reader.push(b); }

  const api = {
    socket,
    send(method, params, sessionId) {
      const msgId = ++id;
      const payload = { id: msgId, method, params: params || {} };
      if (sessionId) payload.sessionId = sessionId;
      socket.write(encodeFrame(JSON.stringify(payload)));
      return new Promise((resolve, reject) => {
        waiting.set(msgId, { resolve, reject });
        setTimeout(() => {
          if (waiting.has(msgId)) { waiting.delete(msgId); reject(new Error('CDP timeout: ' + method)); }
        }, 120000).unref();
      });
    },
    on(fn) { listeners.push(fn); },
    close() { try { socket.end(); } catch (e) {} }
  };
  return api;
}

async function attachPage(port, urlMatch) {
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      const list = await getJSON(`http://127.0.0.1:${port}/json`);
      const page = list.find(t => t.type === 'page' && (!urlMatch || (t.url || '').includes(urlMatch)));
      if (page) return page;
    } catch (err) { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('no CDP page target on port ' + port);
    await new Promise(r => setTimeout(r, 400));
  }
}

module.exports = { connect, attachPage, getJSON };
