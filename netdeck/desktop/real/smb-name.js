'use strict';

/* 无凭据的 SMB2 计算机名探测。

   老式 IPOP 在 MAC 扫描后能列出主机名 / 工作组 / 用户，靠的是 NetBIOS 节点
   状态、反向 DNS 和 NetAPI。现代 Windows 经常关闭 NetBIOS over TCP/IP，也
   不注册 PTR，于是只剩 IP 和 MAC。这里补一条不依赖凭据的路径：

     TCP 445 → SMB2 NEGOTIATE → SESSION_SETUP（只发 NTLMSSP Type 1）

   服务器对匿名 Type 1 会回复 Type 2 挑战，挑战里的 TargetInfo AV_PAIR 带有
   NbComputerName / DnsComputerName / NbDomainName。我们不继续认证，也不发送
   任何账号密码，读完挑战就断开。这不会建立会话，更不会写入对端。

   只在 Windows 引擎的扫描流程中使用；纯函数导出便于在非 Windows 上做协议
   级回归测试。 */

const net = require('node:net');
const crypto = require('node:crypto');

const SMB2_PROTOCOL = 0x424D53FE;          // 0xFE 'S' 'M' 'B'
const SMB2_NEGOTIATE = 0;
const SMB2_SESSION_SETUP = 1;

/* TargetInfo AV_PAIR IDs（MS-NLMP 2.2.2.1）。1/3 是 NetBIOS/DNS 计算机名，
   2/4/5 是认证域 / DNS 域 / DNS 树；这里读取 1..5 整段。 */
const AV_NB_COMPUTER = 1;
const AV_DNS_TREE = 5;

function nbss(payload) {
  const header = Buffer.alloc(4);
  header[0] = 0x00;
  header.writeUIntBE(payload.length, 1, 3);
  return Buffer.concat([header, payload]);
}

function smbHeader(command, messageId) {
  const header = Buffer.alloc(64);
  header.writeUInt32LE(SMB2_PROTOCOL, 0);
  header.writeUInt16LE(64, 4);             // StructureSize
  header.writeUInt16LE(0, 6);              // CreditCharge
  header.writeUInt32LE(0, 8);              // Status
  header.writeUInt16LE(command, 12);
  header.writeUInt16LE(1, 14);             // CreditRequest
  header.writeUInt32LE(0, 16);             // Flags
  header.writeUInt32LE(0, 20);             // NextCommand
  header.writeBigUInt64LE(BigInt(messageId), 24);
  header.writeUInt32LE(0, 32);             // Reserved
  header.writeUInt32LE(0, 36);             // TreeId
  header.writeBigUInt64LE(0n, 40);         // SessionId
  return header;
}

function negotiatePacket() {
  /* 2.0.2 / 2.1 / 3.0 / 3.0.2。覆盖 Windows 7 到 Windows 11 / Server 2022；
     更高的 3.1.1 需要协商上下文，这里没有需要，不声明。 */
  const dialects = [0x0202, 0x0210, 0x0300, 0x0302];
  const body = Buffer.alloc(36 + dialects.length * 2);
  body.writeUInt16LE(36, 0);               // StructureSize
  body.writeUInt16LE(dialects.length, 2);
  body.writeUInt16LE(1, 4);                // SecurityMode: signing enabled
  body.writeUInt16LE(0, 6);                // Reserved
  body.writeUInt32LE(0, 8);                // Capabilities
  crypto.randomBytes(16).copy(body, 12);   // ClientGuid
  body.writeUInt32LE(0, 28);               // ClientStartTime
  body.writeUInt16LE(0, 32);               // NegotiateContextOffset
  body.writeUInt16LE(0, 34);               // NegotiateContextCount
  dialects.forEach((dialect, index) => body.writeUInt16LE(dialect, 36 + index * 2));
  return nbss(Buffer.concat([smbHeader(SMB2_NEGOTIATE, 0), body]));
}

function ntlmType1() {
  /* 只声明 Unicode / OEM / NTLM 能力，不填域和工作站。服务器据此返回挑战。 */
  const blob = Buffer.alloc(32);
  blob.write('NTLMSSP\0', 0, 'ascii');
  blob.writeUInt32LE(1, 8);
  blob.writeUInt32LE(0x00088207, 12);
  blob.writeUInt16LE(0, 16);
  blob.writeUInt16LE(0, 18);
  blob.writeUInt32LE(32, 20);
  blob.writeUInt16LE(0, 24);
  blob.writeUInt16LE(0, 26);
  blob.writeUInt32LE(32, 28);
  return blob;
}

function sessionSetupPacket() {
  /* 直接把 NTLMSSP 放在 SecurityBuffer 里。用 SPNEGO 包一层时 Server 2019
     返回 0xC000000D（STATUS_INVALID_PARAMETER）；裸 NTLMSSP 返回
     STATUS_MORE_PROCESSING_REQUIRED 和完整的 Type 2 挑战。 */
  const blob = ntlmType1();
  const body = Buffer.alloc(24 + blob.length);
  body.writeUInt16LE(25, 0);               // StructureSize
  body.writeUInt8(0, 2);                   // Flags
  body.writeUInt8(1, 3);                   // SecurityMode
  body.writeUInt32LE(0, 4);                // Capabilities
  body.writeUInt32LE(0, 8);                // Channel
  body.writeUInt16LE(88, 12);              // SecurityBufferOffset（SMB2 头 64 + 体 24）
  body.writeUInt16LE(blob.length, 14);
  body.writeBigUInt64LE(0n, 16);           // PreviousSessionId
  blob.copy(body, 24);
  return nbss(Buffer.concat([smbHeader(SMB2_SESSION_SETUP, 1), body]));
}

function utf16(buf) {
  return buf.toString('utf16le').replace(/\0+$/, '').trim();
}

/* 从 SMB2 报文里定位 NTLMSSP Type 2 并读取 TargetInfo。返回
   { target, av1..av5 }；报文不是 Type 2 时返回 null。 */
function parseType2(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 48) return null;
  const start = packet.indexOf('NTLMSSP\0', 0, 'ascii');
  if (start < 0 || start + 48 > packet.length) return null;
  if (packet.readUInt32LE(start + 8) !== 2) return null;
  const out = {};
  const targetLen = packet.readUInt16LE(start + 12);
  const targetOff = packet.readUInt32LE(start + 16);
  if (targetLen && targetOff + targetLen <= packet.length) {
    const target = utf16(packet.subarray(start + targetOff, start + targetOff + targetLen));
    if (target) out.target = target;
  }
  const infoLen = packet.readUInt16LE(start + 40);
  const infoOff = packet.readUInt32LE(start + 44);
  if (!infoLen || infoOff + infoLen > packet.length) return out;
  let pos = start + infoOff;
  const end = pos + infoLen;
  while (pos + 4 <= end) {
    const id = packet.readUInt16LE(pos);
    const len = packet.readUInt16LE(pos + 2);
    pos += 4;
    if (len > end - pos) break;
    if (id >= AV_NB_COMPUTER && id <= AV_DNS_TREE) {
      const value = utf16(packet.subarray(pos, pos + len));
      if (value) out['av' + id] = value;
    }
    pos += len;
    if (id === 0) break;                   // MsvAvEOL
  }
  return out;
}

/* 从 AV 对里挑选界面要显示的名称。计算机名优先 NetBIOS 名，域 / 工作组
   只在它和计算机名不同时采用（本地账号的 NTLM “域”就是计算机名，不能
   冒充工作组）。 */
function pickNames(info) {
  if (!info) return { host: '', group: '' };
  const host = String(info.av1 || info.av3 || info.target || '').trim();
  const candidates = [info.av2, info.av4, info.av5]
    .map(value => String(value || '').trim())
    .filter(Boolean);
  const group = candidates.find(value => value.toLowerCase() !== host.toLowerCase()) || '';
  return { host, group };
}

function normalizeIp(value) {
  const text = String(value || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return '';
  return text.split('.').every(part => Number(part) <= 255) ? text : '';
}

/* 单台主机探测。无论成功、超时还是对端拒绝，都在 timeoutMs 内 resolve。 */
function probe(ip, options) {
  const opts = options || {};
  const timeoutMs = Math.max(150, Number(opts.timeoutMs) || 1500);
  const port = Math.max(1, Number(opts.port) || 445);
  const address = normalizeIp(ip);
  if (!address) return Promise.resolve({ ip: String(ip || ''), host: '', group: '', error: 'invalid-ip' });
  return new Promise(resolve => {
    let settled = false;
    let stage = 0;
    let buffer = Buffer.alloc(0);
    const socket = net.connect({ host: address, port });
    socket.setNoDelay(true);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ip: address, host: '', group: '', error: 'timeout' }), timeoutMs);
    if (timer.unref) timer.unref();
    socket.on('connect', () => {
      try { socket.write(negotiatePacket()); } catch (err) { finish({ ip: address, host: '', group: '', error: err.code || err.message }); }
    });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      /* 对端异常时不能无限堆积；一条协商应答远小于 64 KB。 */
      if (buffer.length > 65536) {
        finish({ ip: address, host: '', group: '', error: 'oversize' });
        return;
      }
      while (!settled && buffer.length >= 4) {
        const length = buffer.readUIntBE(1, 3);
        if (buffer.length < 4 + length) break;
        const packet = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (packet.length < 64) continue;
        const status = packet.readUInt32LE(8);
        if (stage === 0) {
          if (status !== 0) {
            finish({ ip: address, host: '', group: '', error: 'negotiate-0x' + status.toString(16) });
            return;
          }
          stage = 1;
          try { socket.write(sessionSetupPacket()); } catch (err) {
            finish({ ip: address, host: '', group: '', error: err.code || err.message });
          }
        } else {
          const body = packet.subarray(64);
          if (body.length < 8) {
            finish({ ip: address, host: '', group: '', error: 'short-response' });
            return;
          }
          const offset = body.readUInt16LE(4);
          const blobLength = body.readUInt16LE(6);
          const blob = blobLength && offset + blobLength <= packet.length
            ? packet.subarray(offset, offset + blobLength)
            : packet;
          const info = parseType2(blob) || parseType2(packet);
          const names = pickNames(info);
          if (!names.host) {
            finish({ ip: address, host: '', group: '', error: 'no-target-info', status: '0x' + status.toString(16) });
            return;
          }
          finish({ ip: address, host: names.host, group: names.group, status: '0x' + status.toString(16) });
        }
      }
    });
    socket.on('timeout', () => finish({ ip: address, host: '', group: '', error: 'timeout' }));
    socket.on('error', err => finish({ ip: address, host: '', group: '', error: err.code || err.message }));
  });
}

/* 有界并发地探测一组地址。deadline 到点后不再启动新探测；已经开始的会在
   各自的 timeoutMs 内结束。onResult 每完成一台回调一次，便于界面渐进刷新。 */
async function resolveMany(ips, options) {
  const opts = options || {};
  const list = Array.from(new Set((Array.isArray(ips) ? ips : []).map(normalizeIp).filter(Boolean)));
  if (!list.length) return [];
  const concurrency = Math.max(1, Math.min(64, Number(opts.concurrency) || 24));
  const timeoutMs = Math.max(150, Number(opts.timeoutMs) || 1500);
  const deadlineMs = Math.max(timeoutMs, Number(opts.deadlineMs) || 5000);
  const startedAt = Date.now();
  const results = [];
  let cursor = 0;
  const expired = () => Date.now() - startedAt >= deadlineMs;
  const worker = async () => {
    while (cursor < list.length && !expired()) {
      const ip = list[cursor++];
      const result = await probe(ip, { timeoutMs, port: opts.port });
      results.push(result);
      if (typeof opts.onResult === 'function') {
        try { opts.onResult(result); } catch { }
      }
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, list.length); i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

module.exports = {
  probe,
  resolveMany,
  parseType2,
  pickNames,
  normalizeIp,
  /* 导出报文构造只给回归测试用；生产调用走 probe/resolveMany。 */
  buildNegotiatePacket: negotiatePacket,
  buildSessionSetupPacket: sessionSetupPacket
};
