'use strict';

/* RFC 1350 TFTP client used by the service console.

   Supports RRQ downloads and WRQ uploads with blksize / tsize / timeout
   option negotiation, retransmission on timeout, and the server's TID
   (a fresh source port selected by the server on its first reply). Errors
   from the peer are surfaced verbatim; nothing is simulated. */

const dgram = require('node:dgram');
const dns = require('node:dns').promises;
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

const OP_RRQ = 1;
const OP_WRQ = 2;
const OP_DATA = 3;
const OP_ACK = 4;
const OP_ERROR = 5;
const OP_OACK = 6;

const ERROR_TEXT = {
  0: '未定义错误',
  1: '文件不存在',
  2: '访问被拒绝',
  3: '磁盘已满或配额不足',
  4: '非法的 TFTP 操作',
  5: '未知传输标识（TID）',
  6: '文件已存在',
  7: '没有该用户',
  8: '选项协商失败'
};

function textBuffer(value) {
  return Buffer.from(String(value == null ? '' : value), 'utf8');
}
function requestPacket(opcode, filename, options) {
  const parts = [Buffer.from([opcode >> 8, opcode & 255]), textBuffer(filename), Buffer.from([0]), textBuffer('octet'), Buffer.from([0])];
  for (const [key, value] of options) {
    parts.push(textBuffer(key), Buffer.from([0]), textBuffer(value), Buffer.from([0]));
  }
  return Buffer.concat(parts);
}
function ackPacket(block) {
  const out = Buffer.alloc(4);
  out.writeUInt16BE(OP_ACK, 0);
  out.writeUInt16BE(block & 0xffff, 2);
  return out;
}
function dataPacket(block, chunk) {
  const out = Buffer.alloc(4 + chunk.length);
  out.writeUInt16BE(OP_DATA, 0);
  out.writeUInt16BE(block & 0xffff, 2);
  chunk.copy(out, 4);
  return out;
}
function parseError(message) {
  const code = message.length >= 4 ? message.readUInt16BE(2) : 0;
  let text = message.subarray(4).toString('utf8').replace(/\0.*$/, '').trim();
  if (!text) text = ERROR_TEXT[code] || '未知错误';
  return new Error('TFTP 服务器返回错误 ' + code + '：' + text);
}
function parseOack(message) {
  const parts = [];
  let start = 2;
  for (let i = 2; i < message.length; i++) {
    if (message[i] === 0) {
      if (i > start) parts.push(message.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  const options = {};
  for (let i = 0; i + 1 < parts.length; i += 2) options[parts[i].toLowerCase()] = parts[i + 1];
  return options;
}
function safeBlocksize(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(8, Math.min(65464, Math.round(n)));
}

class TftpTransfer {
  constructor(options) {
    const config = options.config || {};
    this.config = config;
    this.log = options.log || (() => { });
    this.onState = options.onState || (() => { });
    this.defaultDir = options.defaultDir || process.cwd();
    this.closed = false;
    this.socket = null;
    this.queue = [];
    this.waiter = null;
    this.peerAddress = '';
    this.serverPort = 0;
    /* TFTP 服务器在首个应答里切换到新的临时端口（TID）；peerPort 一旦锁定，
       后续只接受该端口的数据，防止其他主机注入。 */
    this.peerPort = 0;
    this.blockSize = safeBlocksize(config.blockSize, 512);
    this.timeout = Math.max(400, Math.min(60000, Number(config.timeout) || 3000));
    this.retries = Math.max(1, Math.min(20, Number(config.retries) || 5));
    this.rxBytes = 0;
    this.txBytes = 0;
    this.blocks = 0;
    this.direction = String(config.direction || 'download') === 'upload' ? 'upload' : 'download';
    this.remoteFile = String(config.remoteFile == null ? '' : config.remoteFile).replace(/\\/g, '/').replace(/^\/+/, '');
    this.localPath = '';
  }

  abort() {
    this.closed = true;
    if (this.socket) {
      try { this.socket.close(); } catch { }
      this.socket = null;
    }
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(null);
    }
  }

  async openSocket() {
    const target = String(this.config.target == null ? '' : this.config.target).replace(/^\[|\]$/g, '');
    if (!target) throw new Error('请填写 TFTP 服务器地址');
    let address = target;
    let family = net.isIP(target);
    if (!family) {
      const resolved = await dns.lookup(target, { family: 0 });
      address = resolved.address;
      family = resolved.family;
    }
    this.peerAddress = address;
    this.serverPort = Math.max(1, Math.min(65535, Number(this.config.targetPort) || 69));
    const socketType = family === 6 ? 'udp6' : 'udp4';
    const socket = dgram.createSocket(socketType);
    this.socket = socket;
    socket.on('message', (message, rinfo) => this.consume(message, rinfo));
    socket.on('error', err => {
      this.log('err', 'TFTP 套接字错误：' + err.message);
      if (this.waiter) {
        const waiter = this.waiter;
        this.waiter = null;
        waiter(null);
      }
    });
    let bindAddress = String(this.config.bind == null ? '' : this.config.bind).trim();
    if (!bindAddress || bindAddress === '0.0.0.0') bindAddress = socketType === 'udp6' ? '::' : '0.0.0.0';
    if (socketType === 'udp6' && net.isIP(bindAddress) === 4) throw new Error('目标为 IPv6，绑定地址也必须是 IPv6');
    if (socketType === 'udp4' && net.isIP(bindAddress) === 6) throw new Error('目标为 IPv4，绑定地址也必须是 IPv4');
    await new Promise((resolve, reject) => {
      const onError = err => { socket.off('listening', onListening); reject(err); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(Number(this.config.port) || 0, bindAddress);
    });
    return socket;
  }

  consume(message, rinfo) {
    if (this.closed) return;
    if (rinfo.address !== this.peerAddress) return;
    if (!this.peerPort) this.peerPort = rinfo.port;
    if (rinfo.port !== this.peerPort) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(message);
    } else {
      this.queue.push(message);
    }
  }

  take(timeoutMs) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.waiter === waiter) this.waiter = null;
        resolve(null);
      }, Math.max(50, timeoutMs));
      const waiter = value => { clearTimeout(timer); resolve(value); };
      this.waiter = waiter;
    });
  }

  send(buffer) {
    if (this.closed || !this.socket) throw new Error('传输已取消');
    return new Promise((resolve, reject) => {
      this.socket.send(buffer, this.peerPort || this.serverPort, this.peerAddress, err => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async exchange(packet, accept, stage) {
    let attempts = 0;
    while (true) {
      if (this.closed) throw new Error('传输已取消');
      await this.send(packet);
      const reply = await this.take(this.timeout);
      if (reply) {
        if (reply.length >= 2 && reply.readUInt16BE(0) === OP_ERROR) throw parseError(reply);
        const value = accept(reply);
        if (value !== undefined) return value;
        continue;
      }
      attempts += 1;
      if (attempts > this.retries) throw new Error(stage + '超时（' + this.timeout + ' ms，已重试 ' + this.retries + ' 次）');
      this.log('warn', stage + '超时，第 ' + attempts + ' 次重试');
    }
  }

  resolveLocalPath() {
    const configured = String(this.config.localFile == null ? '' : this.config.localFile).trim();
    if (!configured) {
      if (this.direction === 'upload') throw new Error('上传需要填写本地文件路径');
      const base = path.basename(this.remoteFile) || 'tftp-download.bin';
      return path.join(this.defaultDir, base);
    }
    const resolved = path.resolve(configured);
    try {
      if (fs.statSync(resolved).isDirectory()) {
        if (!this.remoteFile) throw new Error('下载需要填写远端文件名');
        return path.join(resolved, path.basename(this.remoteFile));
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
    return resolved;
  }

  async download() {
    if (!this.remoteFile) throw new Error('请填写远端文件名');
    this.localPath = this.resolveLocalPath();
    await fsp.mkdir(path.dirname(this.localPath), { recursive: true });
    const temp = path.join(path.dirname(this.localPath),
      '.' + path.basename(this.localPath) + '.part-' + process.pid + '-' + Date.now().toString(36));
    const options = [];
    if (this.blockSize !== 512) options.push(['blksize', String(this.blockSize)]);
    options.push(['tsize', '0']);
    if (this.timeout >= 1000) options.push(['timeout', String(Math.max(1, Math.min(5, Math.round(this.timeout / 1000))))]);
    const rrq = requestPacket(OP_RRQ, this.remoteFile, options);
    this.log('info', 'RRQ ' + this.remoteFile + ' · 块大小 ' + this.blockSize + ' B → ' + this.peerAddress + ':' + this.serverPort);

    let negotiated = this.blockSize;
    let expectedSize = 0;
    const first = await this.exchange(rrq, reply => {
      const op = reply.readUInt16BE(0);
      if (op === OP_OACK) {
        const oack = parseOack(reply);
        if (oack.blksize) negotiated = safeBlocksize(oack.blksize, this.blockSize);
        if (oack.tsize && Number.isFinite(Number(oack.tsize))) expectedSize = Number(oack.tsize);
        this.txBytes += reply.length;
        return { oack: true };
      }
      if (op === OP_DATA) return { data: reply };
      return undefined;
    }, '等待服务器响应');

    const handle = await fsp.open(temp, 'w');
    let total = 0;
    let expected = 1;
    let lastAck = null;
    try {
      if (first.oack) {
        lastAck = ackPacket(0);
        await this.send(lastAck);
        this.txBytes += lastAck.length;
      } else if (first.data) {
        this.queue.unshift(first.data);
      }
      let done = false;
      while (!done) {
        if (this.closed) throw new Error('传输已取消');
        const message = this.queue.length ? this.queue.shift() : await this.take(this.timeout);
        if (!message) {
          let attempts = 0;
          let got = null;
          while (attempts <= this.retries && !got) {
            if (this.closed) throw new Error('传输已取消');
            attempts += 1;
            if (lastAck) await this.send(lastAck);
            this.log('warn', '等待数据块超时，第 ' + attempts + ' 次重试（最后确认块 ' + ((expected - 1) & 0xffff) + '）');
            got = await this.take(this.timeout);
          }
          if (!got) throw new Error('等待数据块超时（已重试 ' + this.retries + ' 次）');
          this.queue.unshift(got);
          continue;
        }
        const op = message.readUInt16BE(0);
        if (op === OP_ERROR) throw parseError(message);
        if (op !== OP_DATA) continue;
        const block = message.readUInt16BE(2);
        const chunk = message.subarray(4);
        if (block === expected) {
          await handle.write(chunk);
          this.rxBytes += chunk.length;
          total += chunk.length;
          this.blocks += 1;
          lastAck = ackPacket(block);
          await this.send(lastAck);
          this.txBytes += lastAck.length;
          expected = (expected + 1) & 0xffff;
          if (expectedSize && total >= expectedSize) done = true;
          else if (chunk.length < negotiated) done = true;
          else if (this.blocks >= 65535) throw new Error('文件超过 ' + this.blocks + ' 个块，TFTP 无法继续（请增大块大小）');
          if (!done && this.blocks % 200 === 0) this.log('info', '下载中 · ' + total + ' B · ' + this.blocks + ' 块');
        } else if (block === ((expected - 1) & 0xffff)) {
          lastAck = ackPacket(block);
          await this.send(lastAck);
          this.txBytes += lastAck.length;
        }
      }
    } catch (err) {
      try { await handle.close(); } catch { }
      try { await fsp.unlink(temp); } catch { }
      throw err;
    }
    await handle.close();
    try {
      await fsp.rename(temp, this.localPath);
    } catch {
      await fsp.rm(this.localPath, { force: true });
      await fsp.rename(temp, this.localPath);
    }
    return {
      direction: 'download',
      bytes: total,
      blocks: this.blocks,
      blockSize: negotiated,
      remote: this.remoteFile,
      local: this.localPath,
      summary: 'TFTP 下载完成 · ' + this.remoteFile + ' → ' + this.localPath + ' · ' + total + ' B · ' + this.blocks + ' 块'
    };
  }

  async upload() {
    const remote = this.remoteFile;
    if (!remote) throw new Error('请填写远端文件名');
    const local = this.resolveLocalPath();
    const stat = await fsp.stat(local).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error('本地文件不存在：' + local);
    if (stat.size > this.blockSize * 65535) throw new Error('文件超过 ' + (this.blockSize * 65535) + ' B，TFTP 无法传输（请增大块大小）');
    this.localPath = local;
    const options = [];
    if (this.blockSize !== 512) options.push(['blksize', String(this.blockSize)]);
    options.push(['tsize', String(stat.size)]);
    if (this.timeout >= 1000) options.push(['timeout', String(Math.max(1, Math.min(5, Math.round(this.timeout / 1000))))]);
    const wrq = requestPacket(OP_WRQ, remote, options);
    this.log('info', 'WRQ ' + remote + ' ← ' + local + ' · ' + stat.size + ' B → ' + this.peerAddress + ':' + this.serverPort);

    let negotiated = this.blockSize;
    await this.exchange(wrq, reply => {
      const op = reply.readUInt16BE(0);
      if (op === OP_OACK) {
        const oack = parseOack(reply);
        if (oack.blksize) negotiated = safeBlocksize(oack.blksize, this.blockSize);
        return { accepted: true };
      }
      if (op === OP_ACK && reply.readUInt16BE(2) === 0) return { accepted: true };
      return undefined;
    }, '等待服务器确认 WRQ');
    const handle = await fsp.open(local, 'r');
    let block = 1;
    let total = 0;
    try {
      while (true) {
        const buffer = Buffer.alloc(negotiated);
        const { bytesRead } = await handle.read(buffer, 0, negotiated, total);
        const chunk = buffer.subarray(0, bytesRead);
        const packet = dataPacket(block, chunk);
        let acked = false;
        let attempts = 0;
        while (!acked) {
          if (this.closed) throw new Error('传输已取消');
          await this.send(packet);
          this.txBytes += chunk.length;
          const started = Date.now();
          while (Date.now() - started < this.timeout) {
            const reply = await this.take(this.timeout - (Date.now() - started));
            if (!reply) break;
            const op = reply.readUInt16BE(0);
            if (op === OP_ERROR) throw parseError(reply);
            if (op === OP_ACK && reply.readUInt16BE(2) === (block & 0xffff)) { acked = true; break; }
          }
          if (!acked) {
            attempts += 1;
            if (attempts > this.retries) throw new Error('块 ' + block + ' 等待 ACK 超时（已重试 ' + this.retries + ' 次）');
            this.log('warn', '块 ' + block + ' 等待 ACK 超时，第 ' + attempts + ' 次重试');
          }
        }
        total += bytesRead;
        this.blocks += 1;
        if (this.blocks % 200 === 0) this.log('info', '上传中 · ' + total + ' / ' + stat.size + ' B');
        if (bytesRead < negotiated) break;
        block = (block + 1) & 0xffff;
        if (block === 0) throw new Error('文件超过 65535 个块，TFTP 无法继续（请增大块大小）');
      }
    } finally {
      try { await handle.close(); } catch { }
    }
    return {
      direction: 'upload',
      bytes: total,
      blocks: this.blocks,
      blockSize: negotiated,
      remote: this.remoteFile,
      local: this.localPath,
      summary: 'TFTP 上传完成 · ' + this.localPath + ' → ' + this.remoteFile + ' · ' + total + ' B · ' + this.blocks + ' 块'
    };
  }

  async run() {
    const started = Date.now();
    await this.openSocket();
    try {
      const result = this.direction === 'upload' ? await this.upload() : await this.download();
      result.elapsedMs = Date.now() - started;
      return result;
    } finally {
      this.abort();
    }
  }
}

module.exports = { TftpTransfer, requestPacket, parseOack, parseError, safeBlocksize, ERROR_TEXT };
