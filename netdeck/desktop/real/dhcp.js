'use strict';

/* DHCPv4 server (RFC 2131/2132) used by the service console.

   Packets are real BOOTP datagrams on UDP 67/68: DISCOVER→OFFER,
   REQUEST→ACK/NAK, RELEASE, DECLINE and INFORM. Leases are keyed by MAC and
   can be persisted through the caller's store; nothing here fakes a reply. */

const dgram = require('node:dgram');
const os = require('node:os');
const net = require('node:net');
const { pingOnce } = require('./batch-ping');
const { clock } = require('./format');

const MAGIC_COOKIE = 0x63825363;
const BOOTREQUEST = 1;
const BOOTREPLY = 2;
const DHCPDISCOVER = 1;
const DHCPOFFER = 2;
const DHCPREQUEST = 3;
const DHCPDECLINE = 4;
const DHCPACK = 5;
const DHCPNAK = 6;
const DHCPRELEASE = 7;
const DHCPINFORM = 8;
const OPTION_MAGIC = [53, 54, 51, 58, 59, 82, 255];

function ipToInt(value) {
  const text = String(value == null ? '' : value).trim();
  if (net.isIP(text) !== 4) return null;
  return text.split('.').reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0) >>> 0;
}
function intToIp(value) {
  const n = Number(value) >>> 0;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}
function isValidIpv4(value) {
  return ipToInt(value) != null;
}
function isZeroIp(value) {
  return String(value == null ? '' : value).trim() === '0.0.0.0' || !value;
}
function macToString(buffer, length) {
  const bytes = [];
  for (let i = 0; i < Math.min(length || 6, buffer.length); i++) bytes.push(buffer[i].toString(16).padStart(2, '0'));
  return bytes.join('-').toUpperCase();
}
function printable(buffer) {
  return String(buffer == null ? '' : buffer).replace(/[^\x20-\x7e]/g, '').trim();
}
function listIps(value) {
  return String(value == null ? '' : value)
    .split(/[\s,;]+/)
    .map(item => item.trim())
    .filter(isValidIpv4);
}
function parseOptions(message, offset) {
  const options = new Map();
  let i = offset;
  while (i < message.length) {
    const code = message[i++];
    if (code === 0) continue;
    if (code === 255) break;
    if (i >= message.length) break;
    const length = message[i++];
    if (i + length > message.length) break;
    options.set(code, message.subarray(i, i + length));
    i += length;
  }
  return options;
}

function parsePacket(message) {
  if (!Buffer.isBuffer(message) || message.length < 240) return null;
  if (message.readUInt32BE(236) !== MAGIC_COOKIE) return null;
  if (message[0] !== BOOTREQUEST) return null;
  const hlen = message[2];
  if (message[1] !== 1 || hlen < 1 || hlen > 16) return null;
  const options = parseOptions(message, 240);
  const typeBuf = options.get(53);
  const packet = {
    xid: message.readUInt32BE(4),
    secs: message.readUInt16BE(8),
    flags: message.readUInt16BE(10),
    ciaddr: intToIp(message.readUInt32BE(12)),
    yiaddr: intToIp(message.readUInt32BE(16)),
    siaddr: intToIp(message.readUInt32BE(20)),
    giaddr: intToIp(message.readUInt32BE(24)),
    chaddr: message.subarray(28, 44),
    hlen,
    mac: macToString(message.subarray(28, 44), hlen),
    options,
    type: typeBuf && typeBuf.length ? typeBuf[0] : 0
  };
  packet.hostname = printable(options.get(12) ? options.get(12).toString('utf8') : '');
  packet.requestedIp = options.get(50) && options.get(50).length === 4 ? intToIp(options.get(50).readUInt32BE(0)) : '';
  packet.serverId = options.get(54) && options.get(54).length === 4 ? intToIp(options.get(54).readUInt32BE(0)) : '';
  packet.params = options.get(55) ? Array.from(options.get(55)) : [];
  return packet;
}

/* DHCP 选项长度是一个字节：以前把 UTF-8 字符数当字节数用（.slice(0, 255)），
   中文域名/引导文件名会编出 300~700 字节的载荷，长度字段溢出后整个报文错位，
   客户端表现为“收不到 OFFER”。这里按字节截断，并退回 UTF-8 字符边界。 */
const OPTION_MAX = 255;
function utf8Bytes(text, max) {
  const buf = Buffer.from(String(text == null ? '' : text), 'utf8');
  if (buf.length <= max) return buf;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}
function optionBytes(code, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const body = data.length <= OPTION_MAX ? data : data.subarray(0, OPTION_MAX);
  const head = Buffer.from([code, body.length]);
  return Buffer.concat([head, body]);
}
function optionIp(code, value) {
  const n = ipToInt(value);
  if (n == null) return null;
  const data = Buffer.alloc(4);
  data.writeUInt32BE(n, 0);
  return optionBytes(code, data);
}
function optionIps(code, value) {
  const list = listIps(value);
  if (!list.length) return null;
  /* 单个 IP 列表选项最多 63 条（252 字节），多出来的必须丢弃而不是溢出长度字段。 */
  const capped = list.slice(0, Math.floor(OPTION_MAX / 4));
  const data = Buffer.alloc(capped.length * 4);
  capped.forEach((ip, index) => data.writeUInt32BE(ipToInt(ip), index * 4));
  return optionBytes(code, data);
}
function optionU32(code, value) {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(Number(value) >>> 0, 0);
  return optionBytes(code, data);
}

function parseExtraOptions(text) {
  const out = [];
  const lines = String(text == null ? '' : text).split(/[\r\n;]+/);
  for (const line of lines) {
    const match = line.trim().match(/^(\d{1,3})\s*=\s*(.+)$/);
    if (!match) continue;
    const code = Number(match[1]);
    if (code < 1 || code > 254 || OPTION_MAGIC.includes(code)) continue;
    let raw = match[2].trim();
    let data;
    if (/^hex:/i.test(raw)) {
      const hex = raw.slice(4).replace(/[^0-9a-fA-F]/g, '');
      if (!hex || hex.length % 2) continue;
      data = Buffer.from(hex, 'hex');
    } else {
      data = Buffer.from(raw.replace(/^text:/i, ''), 'utf8');
    }
    if (!data.length || data.length > 255) continue;
    out.push({ code, data });
  }
  return out;
}

/* Server identifier: a specific bind address wins; otherwise use the first
   non-internal IPv4, preferring an interface inside the served subnet. */
function pickServerIp(bind, poolStart, subnetMask) {
  if (bind && bind !== '0.0.0.0') return bind;
  const candidates = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] || []) {
      if (info.family !== 'IPv4' || info.internal || !isValidIpv4(info.address)) continue;
      candidates.push(info.address);
    }
  }
  if (!candidates.length) return '127.0.0.1';
  const start = ipToInt(poolStart);
  const mask = ipToInt(subnetMask);
  if (start != null && mask != null) {
    const network = (start & mask) >>> 0;
    const same = candidates.find(ip => ((ipToInt(ip) & mask) >>> 0) === network);
    if (same) return same;
  }
  const privateFirst = candidates.filter(ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
  return (privateFirst[0] || candidates[0]);
}

function buildReply(packet, options) {
  const size = 240 + options.list.reduce((n, chunk) => n + chunk.length, 0) + 1;
  const buffer = Buffer.alloc(Math.max(300, size));
  buffer[0] = BOOTREPLY;
  buffer[1] = 1;
  buffer[2] = packet.hlen || 6;
  buffer[3] = 0;
  buffer.writeUInt32BE(packet.xid >>> 0, 4);
  buffer.writeUInt16BE(0, 8);
  buffer.writeUInt16BE(packet.flags & 0xffff, 10);
  const copyIp = (offset, value) => {
    const n = ipToInt(value);
    buffer.writeUInt32BE(n == null ? 0 : n, offset);
  };
  copyIp(12, options.ciaddr || '0.0.0.0');
  copyIp(16, options.yiaddr || '0.0.0.0');
  copyIp(20, options.siaddr || '0.0.0.0');
  copyIp(24, options.giaddr || '0.0.0.0');
  (packet.chaddr || Buffer.alloc(16)).copy(buffer, 28, 0, 16);
  /* file 字段 64 字节、sname 64 字节，bootp file 从 108 起共 128：按字节截断并
     退回字符边界，否则中文引导文件名会在末尾留下半个字符。 */
  if (options.bootFile) utf8Bytes(options.bootFile, 126).copy(buffer, 108);
  buffer.writeUInt32BE(MAGIC_COOKIE, 236);
  let offset = 240;
  for (const chunk of options.list) {
    chunk.copy(buffer, offset);
    offset += chunk.length;
  }
  buffer[offset] = 255;
  return buffer;
}

function poolIndexes(start, size, mask) {
  const base = ipToInt(start);
  const maskInt = ipToInt(mask);
  if (base == null || maskInt == null) return [];
  const network = (base & maskInt) >>> 0;
  const broadcast = (network | (~maskInt >>> 0)) >>> 0;
  const out = [];
  for (let i = 0; i < size; i++) {
    const value = (base + i) >>> 0;
    /* 地址池不能越过子网边界：192.168.1.250 × 20 曾在 .255 之后继续发
       192.168.2.x，这些地址不在服务网段内，客户端拿到也回不来。 */
    if (((value & maskInt) >>> 0) !== network) continue;
    if (value === network || value === broadcast || value === 0 || value === 0xffffffff) continue;
    out.push(intToIp(value));
  }
  return out;
}

class DhcpServer {
  constructor(options) {
    this.config = options.config;
    this.log = options.log || (() => { });
    this.onChange = options.onChange || (() => { });
    this.loadLeases = options.loadLeases || (() => ({}));
    this.saveLeases = options.saveLeases || (() => { });
    this.startedAt = Date.now();
    this.rxBytes = 0;
    this.txBytes = 0;
    this.sent = 0;
    this.conns = 0;
    this.leases = new Map();     // mac → lease
    this.offers = new Map();     // mac → { ip, expiresAt }
    this.declined = new Map();   // ip → until
    this.queue = Promise.resolve();
    this.stopped = false;
    this.serverIp = pickServerIp(this.config.bind, this.config.poolStart, this.config.subnetMask);
    this.pool = poolIndexes(this.config.poolStart, this.config.poolSize, this.config.subnetMask);
    this.replyPort = Math.max(1, Math.min(65535, Number(this.config.replyPort) || 68));
    this.loadPersisted();
  }

  loadPersisted() {
    if (!this.config.persistentLeases) return;
    let saved = {};
    try { saved = this.loadLeases() || {}; } catch { saved = {}; }
    const now = Date.now();
    const pool = new Set(this.pool);
    for (const key of Object.keys(saved)) {
      const row = saved[key];
      if (!row || !isValidIpv4(row.ip) || !pool.has(row.ip)) continue;
      if (Number(row.expiresAt) <= now) continue;
      const mac = String(row.mac || key).toUpperCase();
      this.leases.set(mac, {
        ip: row.ip,
        mac,
        hostname: String(row.hostname || '').slice(0, 128),
        allocatedAt: Number(row.allocatedAt) || now,
        expiresAt: Number(row.expiresAt),
        state: 'active'
      });
    }
    if (this.leases.size) this.log('info', '已载入 ' + this.leases.size + ' 个未到期租约');
    this.refreshCount();
  }

  persist() {
    if (!this.config.persistentLeases) { this.saveLeases({}); return; }
    const out = {};
    for (const lease of this.leases.values()) {
      if (lease.state !== 'active') continue;
      out[lease.mac] = { ip: lease.ip, mac: lease.mac, hostname: lease.hostname, allocatedAt: lease.allocatedAt, expiresAt: lease.expiresAt };
    }
    try { this.saveLeases(out); } catch (err) { this.log('warn', '租约保存失败：' + (err.message || err)); }
  }

  refreshCount() {
    this.conns = this.leases.size;
  }

  list() {
    const rows = Array.from(this.leases.values())
      .map(lease => ({ ...lease }))
      .sort((a, b) => ((ipToInt(a.ip) || 0) - (ipToInt(b.ip) || 0)));
    return rows;
  }

  leaseForMac(mac) {
    const lease = this.leases.get(mac);
    if (lease && lease.expiresAt > Date.now()) return lease;
    if (lease) this.leases.delete(mac);
    return null;
  }

  leaseForIp(ip) {
    for (const lease of this.leases.values()) {
      if (lease.ip === ip && lease.expiresAt > Date.now()) return lease;
    }
    return null;
  }

  available(ip, mac) {
    if (!ip || !this.pool.includes(ip)) return false;
    if (ip === this.serverIp) return false;
    const until = this.declined.get(ip);
    if (until && until > Date.now()) return false;
    const holder = this.leaseForIp(ip);
    if (holder && holder.mac !== mac) return false;
    const offer = this.offers.get(mac);
    if (offer && offer.ip === ip) return true;
    for (const [otherMac, entry] of this.offers) {
      if (otherMac !== mac && entry.ip === ip && entry.expiresAt > Date.now()) return false;
    }
    return true;
  }

  async pingBusy(ip) {
    if (!this.config.pingBeforeAssign) return false;
    try {
      const result = await pingOnce({ target: ip, size: 32, timeout: 700 });
      return !!(result && result.ok);
    } catch {
      /* Ping 不可用时不能因此拒绝分配：协议本身仍可用，IP 冲突留给客户端
         ARP/DECLINE 处理。 */
      return false;
    }
  }

  async allocate(mac, preferred) {
    const held = this.leaseForMac(mac);
    if (held) return held.ip;
    const candidateList = [];
    if (preferred && this.available(preferred, mac)) candidateList.push(preferred);
    const offer = this.offers.get(mac);
    if (offer && offer.expiresAt > Date.now() && offer.ip !== preferred && this.available(offer.ip, mac)) candidateList.push(offer.ip);
    for (const ip of this.pool) {
      if (candidateList.includes(ip)) continue;
      if (this.available(ip, mac)) candidateList.push(ip);
    }
    for (const ip of candidateList) {
      if (this.stopped) return '';
      if (await this.pingBusy(ip)) {
        if (this.stopped) return '';
        this.log('warn', '地址 ' + ip + ' 已被占用（Ping 有响应），跳过');
        continue;
      }
      return ip;
    }
    return '';
  }

  optionsFor(type, leaseSeconds, packet, yiaddr) {
    const config = this.config;
    const list = [];
    /* 选项区大小受客户端 MRU（选项 26，缺省 576 字节）约束：超出的报文会被客户端
       整包丢弃，现象是“DHCP 请求发了但永远拿不到地址”。所以先保证必填项，
       可选项按预算追加，装不下就在日志里说清楚省略了什么。 */
    const mruBuf = packet && packet.options ? packet.options.get(26) : null;
    const mru = mruBuf && mruBuf.length >= 2 ? mruBuf.readUInt16BE(0) : 576;
    const budget = Math.max(64, Math.min(1472, mru) - 241);
    let used = 0;
    const push = (chunk, label) => {
      if (!chunk) return;
      if (used + chunk.length > budget) {
        this.log('warn', '客户端 MRU ' + mru + ' 字节不足，已省略 DHCP 选项 ' + label);
        return;
      }
      list.push(chunk);
      used += chunk.length;
    };
    const pushRequired = chunk => {
      list.push(chunk);
      used += chunk.length;
    };
    pushRequired(Buffer.from([53, 1, type & 0xff]));
    pushRequired(optionIp(54, this.serverIp));
    if (type === DHCPOFFER || type === DHCPACK) {
      pushRequired(optionU32(51, leaseSeconds));
      pushRequired(optionU32(58, Math.max(60, Math.floor(leaseSeconds / 2))));
      pushRequired(optionU32(59, Math.max(120, Math.floor(leaseSeconds * 7 / 8))));
      push(optionIp(1, config.subnetMask), '子网掩码(1)');
      push(optionIp(3, config.router), '路由器(3)');
      push(optionIps(6, config.dns), 'DNS(6)');
      if (config.domain) push(optionBytes(15, utf8Bytes(config.domain, OPTION_MAX)), '域名(15)');
      push(optionIps(42, config.ntp), 'NTP(42)');
      push(optionIps(44, config.wins), 'WINS(44)');
      push(optionIps(120, config.sip), 'SIP(120)');
      if (config.bootFile) push(optionBytes(67, utf8Bytes(config.bootFile, OPTION_MAX)), '引导文件名(67)');
      for (const extra of parseExtraOptions(config.extraOptions)) push(optionBytes(extra.code, extra.data), '自定义选项(' + extra.code + ')');
    } else if (type === DHCPNAK) {
      push(optionBytes(56, Buffer.from('Requested address is not available', 'utf8')), '消息(56)');
    }
    /* RFC 3046: echo the relay agent information option back to the relay. */
    const relay = packet && packet.options ? packet.options.get(82) : null;
    if (relay && relay.length) push(optionBytes(82, relay), '中继代理信息(82)');
    return {
      list,
      ciaddr: type === DHCPNAK || !packet ? '0.0.0.0' : packet.ciaddr,
      yiaddr: yiaddr || '0.0.0.0',
      siaddr: this.serverIp,
      giaddr: packet ? packet.giaddr : '0.0.0.0',
      bootFile: config.bootFile || ''
    };
  }

  reply(packet, rinfo, type, yiaddr, leaseSeconds) {
    if (this.stopped) return;
    const buffer = buildReply(packet, this.optionsFor(type, leaseSeconds, packet, yiaddr));
    const targets = [];
    const relayed = packet.giaddr && packet.giaddr !== '0.0.0.0';
    if (relayed) {
      targets.push({ address: packet.giaddr, port: 67 });
      if (this.config.doubleAnswerRelay) targets.push({ address: '255.255.255.255', port: this.replyPort });
    } else if (type === DHCPNAK || (packet.flags & 0x8000) || packet.ciaddr === '0.0.0.0') {
      targets.push({ address: '255.255.255.255', port: this.replyPort });
    } else {
      targets.push({ address: packet.ciaddr, port: this.replyPort });
    }
    for (const target of targets) {
      this.socket.send(buffer, target.port, target.address, err => {
        if (err) {
          this.log('warn', '发送 ' + this.typeName(type) + ' 到 ' + target.address + ':' + target.port + ' 失败：' + err.message);
          return;
        }
        this.txBytes += buffer.length;
        this.sent += 1;
        this.onChange();
      });
    }
    this.log('info', 'TX ' + this.typeName(type) + ' · ' + packet.mac + ' · ' + (yiaddr || '—') +
      ' → ' + targets.map(t => t.address + ':' + t.port).join(', '));
  }

  typeName(type) {
    return { [DHCPOFFER]: 'OFFER', [DHCPACK]: 'ACK', [DHCPNAK]: 'NAK' }[type] || String(type);
  }

  commit(mac, ip, hostname, leaseSeconds) {
    const now = Date.now();
    const previous = this.leases.get(mac);
    const lease = {
      ip,
      mac,
      hostname: String(hostname || (previous && previous.hostname) || '').slice(0, 128),
      allocatedAt: previous && previous.ip === ip ? previous.allocatedAt : now,
      expiresAt: now + leaseSeconds * 1000,
      state: 'active'
    };
    this.leases.set(mac, lease);
    this.offers.delete(mac);
    this.refreshCount();
    this.persist();
    this.onChange();
    return lease;
  }

  async handle(packet, rinfo) {
    if (this.stopped || !packet || !packet.type) return;
    const config = this.config;
    const leaseSeconds = Math.max(60, Math.min(86400 * 365, Math.round(Number(config.leaseMinutes) * 60)));
    const mac = packet.mac;
    if (packet.type === DHCPDISCOVER) {
      const ip = await this.allocate(mac, packet.requestedIp);
      if (this.stopped) return;
      if (!ip) {
        this.log('warn', 'DISCOVER · ' + mac + ' · 地址池已无可用地址');
        return;
      }
      this.offers.set(mac, { ip, expiresAt: Date.now() + 60000 });
      this.reply(packet, rinfo, DHCPOFFER, ip, leaseSeconds);
      this.log('ok', 'DISCOVER · ' + mac + (packet.hostname ? ' (' + packet.hostname + ')' : '') + ' · OFFER ' + ip);
      return;
    }
    if (packet.type === DHCPREQUEST) {
      if (packet.serverId && packet.serverId !== this.serverIp) {
        /* 客户端选择了别的 DHCP 服务器，撤销本机为它保留的 OFFER。 */
        this.offers.delete(mac);
        return;
      }
      const requested = packet.requestedIp || (packet.ciaddr !== '0.0.0.0' ? packet.ciaddr : '');
      if (!requested) {
        this.reply(packet, rinfo, DHCPNAK, '', leaseSeconds);
        return;
      }
      if (!this.pool.includes(requested)) {
        this.log('warn', 'REQUEST · ' + mac + ' · ' + requested + ' 不在地址池内，回 NAK');
        this.reply(packet, rinfo, DHCPNAK, '', leaseSeconds);
        return;
      }
      const holder = this.leaseForIp(requested);
      if (holder && holder.mac !== mac) {
        this.log('warn', 'REQUEST · ' + mac + ' · ' + requested + ' 已租给 ' + holder.mac + '，回 NAK');
        this.reply(packet, rinfo, DHCPNAK, '', leaseSeconds);
        return;
      }
      const until = this.declined.get(requested);
      if (until && until > Date.now()) {
        this.log('warn', 'REQUEST · ' + mac + ' · ' + requested + ' 刚被 DECLINE，回 NAK');
        this.reply(packet, rinfo, DHCPNAK, '', leaseSeconds);
        return;
      }
      const ip = await this.allocate(mac, requested);
      if (this.stopped) return;
      if (!ip || ip !== requested) {
        this.log('warn', 'REQUEST · ' + mac + ' · 无法提供 ' + requested + '，回 NAK');
        this.reply(packet, rinfo, DHCPNAK, '', leaseSeconds);
        return;
      }
      const lease = this.commit(mac, ip, packet.hostname, leaseSeconds);
      this.reply(packet, rinfo, DHCPACK, ip, leaseSeconds);
      this.log('ok', 'ACK · ' + mac + (lease.hostname ? ' (' + lease.hostname + ')' : '') + ' · ' + ip +
        ' · 租期 ' + Math.round(leaseSeconds / 60) + ' 分钟');
      return;
    }
    if (packet.type === DHCPRELEASE) {
      const lease = this.leaseForMac(mac);
      if (lease && (!packet.ciaddr || packet.ciaddr === '0.0.0.0' || packet.ciaddr === lease.ip)) {
        this.leases.delete(mac);
        this.refreshCount();
        this.persist();
        this.onChange();
        this.log('warn', 'RELEASE · ' + mac + ' · ' + lease.ip + ' 已释放');
      }
      return;
    }
    if (packet.type === DHCPDECLINE) {
      const ip = packet.requestedIp || packet.ciaddr;
      if (isValidIpv4(ip)) {
        this.declined.set(ip, Date.now() + 10 * 60000);
        const lease = this.leaseForMac(mac);
        if (lease && lease.ip === ip) {
          this.leases.delete(mac);
          this.refreshCount();
          this.persist();
          this.onChange();
        }
        this.log('warn', 'DECLINE · ' + mac + ' · ' + ip + ' 标记为冲突，10 分钟内不再分配');
      }
      return;
    }
    if (packet.type === DHCPINFORM) {
      this.reply(packet, rinfo, DHCPACK, '', leaseSeconds);
      this.log('info', 'INFORM · ' + mac + ' · 仅下发配置选项');
    }
  }

  async start() {
    if (!this.pool.length) throw new Error('DHCP 地址池为空：请填写地址池起始地址（IPv4）与地址数量');
    const socketType = this.config.bind === '::' ? 'udp6' : 'udp4';
    if (socketType === 'udp6') throw new Error('DHCP 只支持 IPv4，绑定地址不能是 ::');
    const socket = dgram.createSocket({ type: socketType, reuseAddr: false });
    this.socket = socket;
    socket.on('message', (message, rinfo) => {
      this.rxBytes += message.length;
      let packet = null;
      try { packet = parsePacket(message); } catch (err) { this.log('warn', '报文解析失败：' + err.message); }
      if (!packet) return;
      /* 串行处理同一时刻到达的请求，避免两个 DISCOVER 抢到同一个地址。 */
      this.queue = this.queue
        .then(() => this.handle(packet, rinfo))
        .catch(err => this.log('err', '处理 ' + this.typeName(packet.type) + ' 失败：' + (err.message || err)));
    });
    socket.on('error', err => this.log('err', 'DHCP 服务错误：' + err.message));
    await new Promise((resolve, reject) => {
      const onError = err => { socket.off('listening', onListening); reject(err); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(this.config.port, this.config.bind);
    });
    try { socket.setBroadcast(true); } catch (err) { this.log('warn', '无法开启广播：' + err.message); }
    this.timer = setInterval(() => this.sweep(), 15000);
    this.log('ok', 'DHCP 已监听 ' + this.config.bind + ':' + this.config.port +
      ' · 服务器标识 ' + this.serverIp + ' · 地址池 ' + this.config.poolStart + ' × ' + this.pool.length +
      (this.config.pingBeforeAssign ? ' · 分配前 Ping 检测' : ''));
    return this;
  }

  sweep() {
    const now = Date.now();
    let changed = false;
    for (const [mac, lease] of this.leases) {
      if (lease.expiresAt <= now) {
        this.leases.delete(mac);
        changed = true;
        this.log('info', '租约到期 · ' + mac + ' · ' + lease.ip);
      }
    }
    for (const [mac, offer] of this.offers) {
      if (offer.expiresAt <= now) this.offers.delete(mac);
    }
    for (const [ip, until] of this.declined) {
      if (until <= now) this.declined.delete(ip);
    }
    if (changed) {
      this.refreshCount();
      this.persist();
      this.onChange();
    }
  }

  close() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.offers.clear();
    if (this.socket) {
      try { this.socket.close(); } catch { }
      this.socket = null;
    }
    return Promise.resolve();
  }
}

async function startDhcp(options) {
  const server = new DhcpServer(options);
  await server.start();
  return server;
}

module.exports = {
  startDhcp,
  DhcpServer,
  parsePacket,
  buildReply,
  parseOptions,
  poolIndexes,
  pickServerIp,
  ipToInt,
  intToIp,
  MAC_OPTIONS: OPTION_MAGIC
};
