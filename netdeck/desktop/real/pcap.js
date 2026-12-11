'use strict';

/* Classic pcap / pcapng reader. Dissection is shared with the deep analysis
   engine (pcap-analysis.js) so the packet table, the protocol tree and the
   display filter always agree on protocol names and summaries. */

const fs = require('node:fs');
const { dissectFrame } = require('./pcap-analysis');

function hhmmss(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function dissectEthernet(buf, tsMillis, index, ctx) {
  const detail = dissectFrame(buf, { id: index, tsMillis, wireLen: buf.length, ctx: ctx || null });
  return {
    id: index,
    time: hhmmss(tsMillis),
    tsMillis,
    src: detail.src,
    dst: detail.dst,
    proto: detail.proto,
    protoClass: detail.protoClass,
    len: buf.length,
    wireLen: detail.wireLen,
    info: detail.info,
    srcPort: detail.srcPort,
    dstPort: detail.dstPort,
    ttl: detail.ttl,
    colorKey: detail.colorKey,
    bytesHex: buf.toString('hex').toUpperCase()
  };
}

function parsePcap(buffer) {
  if (buffer.length < 24) throw new Error('文件太小，不是有效的 pcap');
  const magic = buffer.readUInt32LE(0);
  let endian = 'LE';
  let nano = false;
  if (magic === 0xa1b2c3d4) endian = 'LE';
  else if (magic === 0xd4c3b2a1) endian = 'BE';
  else if (magic === 0xa1b23c4d) { endian = 'LE'; nano = true; }
  else if (magic === 0x4d3cb2a1) { endian = 'BE'; nano = true; }
  else if (magic === 0x0a0d0d0a) return parsePcapng(buffer);
  const u32 = off => endian === 'LE' ? buffer.readUInt32LE(off) : buffer.readUInt32BE(off);
  const u16 = off => endian === 'LE' ? buffer.readUInt16LE(off) : buffer.readUInt16BE(off);
  const linkType = u32(20);
  if (linkType !== 1 && linkType !== 113 && linkType !== 101) {
    throw new Error('暂不支持链路类型 ' + linkType + '（仅支持 Ethernet / Linux cooked / raw IP）');
  }
  const packets = [];
  const ctx = { tls: new Map() };
  let off = 24;
  let index = 1;
  while (off + 16 <= buffer.length) {
    const sec = u32(off);
    const usec = u32(off + 4);
    const incl = u32(off + 8);
    off += 16;
    if (!incl || off + incl > buffer.length) break;
    let frame = buffer.subarray(off, off + incl);
    off += incl;
    if (linkType === 113) {
      if (frame.length >= 16) {
        const protocol = frame.readUInt16BE(14);
        frame = Buffer.concat([Buffer.alloc(12), Buffer.from([(protocol >> 8) & 255, protocol & 255]), frame.subarray(16)]);
      }
    } else if (linkType === 101) {
      const version = frame.length ? frame[0] >> 4 : 0;
      const type = version === 6 ? [0x86, 0xdd] : [0x08, 0x00];
      frame = Buffer.concat([Buffer.alloc(12), Buffer.from(type), frame]);
    }
    const tsMillis = sec * 1000 + Math.floor((nano ? usec / 1e6 : usec / 1e3));
    packets.push(dissectEthernet(frame, tsMillis, index++, ctx));
  }
  return packets;
}

function parsePcapng(buffer) {
  let off = 0;
  let endian = 'LE';
  let linkType = 1;
  const packets = [];
  const ctx = { tls: new Map() };
  let index = 1;
  while (off + 12 <= buffer.length) {
    const type = buffer.readUInt32LE(off);
    let length = buffer.readUInt32LE(off + 4);
    if (length < 12 || off + length > buffer.length) break;
    const body = buffer.subarray(off + 8, off + length - 4);
    if (type === 0x0a0d0d0a && body.length >= 12) {
      const bom = body.readUInt32LE(0);
      endian = bom === 0x1a2b3c4d ? 'LE' : 'BE';
    } else if (type === 1 && body.length >= 8) {
      linkType = endian === 'LE' ? body.readUInt16LE(0) : body.readUInt16BE(0);
    } else if (type === 6 && body.length >= 20) {
      const u32 = o => endian === 'LE' ? body.readUInt32LE(o) : body.readUInt32BE(o);
      const sec = u32(4);
      const frac = u32(8);
      const capLen = u32(12);
      if (body.length >= 20 + capLen) {
        const frame = body.subarray(20, 20 + capLen);
        packets.push(dissectEthernet(frame, sec * 1000 + Math.floor(frac / 1e6), index++, ctx));
      }
    } else if (type === 3 && body.length >= 4) {
      const capLen = endian === 'LE' ? body.readUInt32LE(0) : body.readUInt32BE(0);
      if (body.length >= 4 + capLen) {
        const frame = body.subarray(4, 4 + capLen);
        packets.push(dissectEthernet(frame, Date.now(), index++, ctx));
      }
    }
    off += length;
  }
  return packets;
}

function parseFile(filePath) {
  const buffer = fs.readFileSync(filePath);
  return parsePcap(buffer);
}

function writePcap(packets) {
  const frames = packets.map(p => Buffer.from(String(p.bytesHex || '').replace(/[^0-9a-f]/gi, ''), 'hex')).filter(b => b.length);
  const total = 24 + frames.reduce((n, f) => n + 16 + f.length, 0);
  const out = Buffer.alloc(total);
  let off = 0;
  out.writeUInt32LE(0xa1b2c3d4, off); off += 4;
  out.writeUInt16LE(2, off); off += 2;
  out.writeUInt16LE(4, off); off += 2;
  out.writeUInt32LE(0, off); off += 4;
  out.writeUInt32LE(0, off); off += 4;
  out.writeUInt32LE(65535, off); off += 4;
  out.writeUInt32LE(1, off); off += 4;
  const base = Date.now();
  frames.forEach((frame, i) => {
    const stamp = Number(packets[i] && packets[i].tsMillis);
    const ms = Number.isFinite(stamp) ? stamp : base + i * 1000;
    out.writeUInt32LE(Math.floor(ms / 1000), off); off += 4;
    out.writeUInt32LE(Math.floor((ms % 1000) * 1000), off); off += 4;
    out.writeUInt32LE(frame.length, off); off += 4;
    out.writeUInt32LE(Number(packets[i] && packets[i].wireLen) || frame.length, off); off += 4;
    frame.copy(out, off); off += frame.length;
  });
  return out;
}

module.exports = { dissectEthernet, parsePcap, parseFile, writePcap, hhmmss };
