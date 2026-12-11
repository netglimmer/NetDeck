'use strict';

/* Real local test services used by the service console: TCP/UDP echo, FTP,
   TFTP, HTTP file share, Telnet, Syslog and SMTP sink. Everything binds
   ordinary Node sockets; failures are reported as failures, never simulated. */

const net = require('node:net');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { bytes, uptime, clock } = require('./format');
const { startDhcp: launchDhcp } = require('./dhcp');
const { TftpTransfer } = require('./tftp-transfer');
const { createHttpShare, parseAclRules, normalizeShareLogo, containsSymlink } = require('./http-share');

const FTP_LEGACY_USER = 'netdeck';
const FTP_LEGACY_PASSWORD = 'netdeck123';

/* 首次启用 FTP 就生成随机口令，避免用户直接沿用可被扫到的默认密码。 */
function randomFtpPassword() {
  return crypto.randomBytes(12).toString('base64url').slice(0, 16);
}

const DEFS = [
  { id: 'tcp', name: 'TCP 服务端', short: 'TCP·S', icon: 'terminal', tone: 'blue', role: 'server', desc: '监听端口，接收客户端连接并按配置回显数据。' },
  { id: 'tcp-client', name: 'TCP 客户端', short: 'TCP·C', icon: 'terminal', tone: 'blue', role: 'client', desc: '主动连接远端 TCP 服务，可定时或手动发送报文。' },
  { id: 'udp', name: 'UDP 服务端', short: 'UDP·S', icon: 'waveform', tone: 'purple', role: 'server', desc: '监听 UDP 端口，记录收到的报文并按配置回显。' },
  { id: 'udp-client', name: 'UDP 客户端', short: 'UDP·C', icon: 'waveform', tone: 'purple', role: 'client', desc: '向指定地址/端口发送 UDP 报文并记录回程数据。' },
  { id: 'ping', name: 'Ping', short: 'PING', icon: 'crosshair', tone: 'amber', role: 'probe', desc: '使用 Windows IcmpSendEcho 的连通性探测。' },
  { id: 'batchping', name: '批量 Ping', short: 'B·PING', icon: 'crosshair', tone: 'green', role: 'probe', desc: '按 IP 段或列表批量探测，逐台统计丢包与 RTT（PingInfoView 风格）。' },
  { id: 'tcping', name: 'TCPing', short: 'TCPING', icon: 'ports', tone: 'blue', role: 'probe', desc: '对 IP / 域名的指定 TCP 端口做握手探测，统计连通率与握手时延（tcping 风格）。' },
  { id: 'telnet', name: 'Telnet 服务', short: 'TELNET', icon: 'code', tone: 'blue', role: 'server', desc: '轻量 Telnet 命令回显服务。' },
  { id: 'ftp', name: 'FTP 服务', short: 'FTP', icon: 'folder', tone: 'accent', role: 'server', desc: '带账号权限控制的 FTP 服务（下载/上传/删除/重命名）。' },
  { id: 'tftp', name: 'TFTP 服务', short: 'TFTP', icon: 'archive', tone: 'green', role: 'server', desc: '设备镜像与配置文件的快速传输。' },
  { id: 'dhcp', name: 'DHCP 服务', short: 'DHCP', icon: 'server', tone: 'amber', role: 'server', desc: '为局域网设备自动分配 IPv4 地址与网络参数（RFC 2131）。' },
  { id: 'web', name: 'WEB 服务', short: 'WEB', icon: 'globe', tone: 'blue', role: 'server', desc: 'HTTP 文件共享：目录浏览、上传下载与账号权限。' },
  { id: 'syslog', name: 'Syslog 服务', short: 'SYSLOG', icon: 'file', tone: 'amber', role: 'server', desc: '接收并归档网络设备日志。' },
  { id: 'smtp', name: 'SMTP 服务', short: 'SMTP', icon: 'mail', tone: 'accent', role: 'server', desc: '本地 SMTP 收件箱，用于验证邮件告警链路。' },
  { id: 'smtp-client', name: 'SMTP 客户端', short: 'SMTP·C', icon: 'mail', tone: 'green', role: 'client', desc: '向真实 SMTP 服务器投递测试邮件，验证告警邮件链路。' },
  { id: 'tftp-client', name: 'TFTP 客户端', short: 'TFTP·C', icon: 'archive', tone: 'green', role: 'client', desc: '从真实 TFTP 服务器下载或上传设备镜像与配置。' }
];

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { }
}
function safeNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function normalizeBind(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text) return '0.0.0.0';
  if (text === '::') return text;
  const family = net.isIP(text);
  if (family !== 4 && family !== 6) throw new Error('绑定地址必须是合法的 IPv4 或 IPv6 地址');
  return text;
}
function normalizeTarget(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text) return '';
  if (/^[\w.-]+$/.test(text) || net.isIP(text) === 4 || net.isIP(text) === 6) return text;
  throw new Error('目标地址只能是主机名、IPv4 或 IPv6 地址');
}
function udpSocketType(address) {
  const text = String(address == null ? '' : address).replace(/^\[|\]$/g, '');
  return text === '::' || net.isIP(text) === 6 ? 'udp6' : 'udp4';
}
function isIpv4Text(value) {
  return net.isIP(String(value == null ? '' : value).trim()) === 4;
}
function isIpv4Mask(value) {
  if (!isIpv4Text(value)) return false;
  const parts = String(value).trim().split('.').map(Number);
  const n = parts.reduce((acc, part) => ((acc << 8) | part) >>> 0, 0) >>> 0;
  if (n === 0) return false;
  const inverted = (~n) >>> 0;
  return (inverted & ((inverted + 1) >>> 0)) === 0;
}
/* DHCP 选项里多个地址用逗号或空格分隔，统一存成逗号分隔的纯 IPv4 列表。 */
function normalizeIpv4List(value, limit) {
  const list = String(value == null ? '' : value)
    .split(/[\s,;]+/)
    .map(item => item.trim())
    .filter(item => isIpv4Text(item) && item !== '0.0.0.0');
  const unique = Array.from(new Set(list));
  return unique.slice(0, limit || 4).join(', ');
}
function ipv4SortKey(value) {
  return String(value == null ? '' : value).split('.').reduce((n, part) => n * 256 + (Number(part) || 0), 0);
}
const FTP_RIGHTS = ['get', 'put', 'del', 'rename'];
/* 状态推送与定时间隔的两条下限。
   每发一包就推一份全量服务清单，渲染层会不停整页重建：按钮节点在 mousedown 与
   mouseup 之间被替换，click 永远不触发——用户看到的就是“启动按钮一直闪、点停止
   没反应”。所以每包级的更新一律合并到 250ms，定时间隔本身也给出 50ms 下限。 */
const STATE_PUSH_MS = 250;
const MIN_SEND_INTERVAL_MS = 50;
function clampSendInterval(value) {
  const ms = safeNumber(value, 0, 0, 3600000);
  return ms > 0 ? Math.max(MIN_SEND_INTERVAL_MS, ms) : 0;
}
function normalizeFtpUsers(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const name = String(item.name == null ? '' : item.name).trim();
    if (!name || /[/\\\s]/.test(name)) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower) || lower === 'anonymous' || lower === 'ftp') continue;
    seen.add(lower);
    const rights = item.rights && typeof item.rights === 'object' ? item.rights : {};
    const entry = { id: String(item.id || ('ftp-' + lower)), name, password: String(item.password == null ? '' : item.password).slice(0, 64) };
    entry.rights = {};
    for (const key of FTP_RIGHTS) entry.rights[key] = rights[key] !== false;
    entry.dir = String(item.dir == null ? '' : item.dir).replace(/[\\]/g, '/').replace(/^\/+|\/+$/g, '').slice(0, 120);
    out.push(entry);
  }
  return out;
}
function normalizeShareRights(value, fallback) {
  const src = value && typeof value === 'object' ? value : {};
  const base = fallback || {};
  const has = key => Object.prototype.hasOwnProperty.call(src, key);
  return {
    get: has('get') ? src.get !== false : base.get !== false,
    put: has('put') ? src.put === true : base.put === true,
    del: has('del') ? src.del === true : base.del === true
  };
}
/* 共享账号允许中文与常见符号，但要去掉 Basic 认证分隔符与控制字符。 */
function normalizeShareUsers(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const name = String(item.name == null ? '' : item.name).replace(/[\u0000-\u001f:]/g, '').trim().replace(/\s{2,}/g, ' ').slice(0, 64);
    if (!name) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push({
      id: String(item.id || ('share-' + lower.replace(/[^\w.-]/g, '_'))).slice(0, 72),
      name,
      password: String(item.password == null ? '' : item.password).slice(0, 128),
      rights: normalizeShareRights(item.rights, { get: true, put: false, del: false })
    });
  }
  return out.slice(0, 64);
}
function normalizePayloadMode(value) {
  const text = String(value == null ? 'TEXT' : value).trim().toUpperCase();
  return text === 'HEX' ? 'HEX' : 'TEXT';
}
function encodePayload(payload, mode) {
  const text = String(payload == null ? '' : payload);
  if (!text) return Buffer.alloc(0);
  if (normalizePayloadMode(mode) === 'HEX') {
    const hex = text.replace(/[^0-9a-fA-F]/g, '');
    if (hex.length % 2) throw new Error('HEX 内容必须是偶数个十六进制字符');
    return Buffer.from(hex, 'hex');
  }
  return Buffer.from(text.replace(/\\r/g, '\r').replace(/\\n/g, '\n'), 'utf8');
}
function safePath(root, cwd, arg) {
  const text = String(arg == null ? '' : arg).replace(/\\/g, '/');
  const base = text.startsWith('/') ? '' : (cwd || '');
  const combined = path.posix.normalize('/' + path.posix.join(base, text));
  const rel = combined.replace(/^\/+/, '');
  const full = path.resolve(root, rel);
  const rootResolved = path.resolve(root);
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) throw new Error('路径超出服务根目录');
  if (containsSymlink(rootResolved, full)) throw new Error('路径包含符号链接');
  return { full, cwd: rel };
}
function listDirectory(full) {
  return fs.readdirSync(full, { withFileTypes: true }).map(entry => {
    let size = 0;
    let date = new Date();
    try {
      const stat = fs.statSync(path.join(full, entry.name));
      size = stat.isDirectory() ? 0 : stat.size;
      date = stat.mtime;
    } catch { }
    const mode = entry.isDirectory() ? 'drwxr-xr-x' : '-rw-r--r--';
    const stamp = date.toISOString().slice(0, 16).replace('T', ' ');
    return { name: entry.name, dir: entry.isDirectory(), size, line: mode + ' 1 netdeck netdeck ' + String(size).padStart(10) + ' ' + stamp + ' ' + entry.name };
  }).sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
}
function normalizeMailAddress(value) {
  const text = String(value == null ? '' : value).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(text)) throw new Error('邮件地址无效：' + (text || '（空）'));
  return text;
}
function mailRecipients(value) {
  return String(value == null ? '' : value).split(/[,;]+/).map(item => item.trim()).filter(Boolean).map(normalizeMailAddress);
}
function mailHeaderText(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}
function encodeMailSubject(value) {
  const text = mailHeaderText(value);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}
function buildMailMessage(config, from, to) {
  const base64 = Buffer.from(String(config.body == null ? '' : config.body).replace(/\r\n/g, '\n'), 'utf8')
    .toString('base64').replace(/(.{76})/g, '$1\r\n');
  const id = Date.now().toString(36) + '.' + Math.random().toString(36).slice(2, 10);
  const domain = mailHeaderText(config.clientName || '').replace(/[^A-Za-z0-9.-]/g, '') || 'netdeck.local';
  return [
    'Date: ' + new Date().toUTCString(),
    'From: <' + from + '>',
    'To: ' + to.map(item => '<' + item + '>').join(', '),
    'Subject: ' + encodeMailSubject(config.subject || 'NetDeck SMTP test'),
    'Message-ID: <' + id + '@' + domain + '>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64
  ].join('\r\n');
}
function decodeTelnet(chunk) {
  const out = [];
  for (let i = 0; i < chunk.length; i++) {
    const byte = chunk[i];
    if (byte !== 255) { out.push(byte); continue; }
    const command = chunk[i + 1];
    if (command === 255) { out.push(255); i++; continue; }
    if (command === 251 || command === 252 || command === 253 || command === 254) {
      i += 2; // Negation is answered separately; strip option negotiation.
    } else if (command === 250) {
      let j = i + 2;
      while (j + 1 < chunk.length && !(chunk[j] === 255 && chunk[j + 1] === 240)) j++;
      i = j + 1;
    } else {
      i++;
    }
  }
  return Buffer.from(out).toString('utf8');
}

class ServiceManager extends EventEmitter {
  constructor(options) {
    super();
    this.dataDir = options.dataDir;
    this.store = options.store;
    this.logBase = options.logDir || path.join(this.dataDir, 'logs');
    this.logs = new Map();
    this.runtimes = new Map();
    this.starting = new Set();
    this.cancelled = new Set();
    this.errors = new Map();
    this.errorCodes = new Map();
    this.portLookup = typeof options.portLookup === 'function' ? options.portLookup : null;
    this.stopping = false;
    this.stateTick = null;
    ensureDir(this.dataDir);
    ensureDir(this.logBase);
  }

  defaultConfig(id) {
    const base = path.join(this.dataDir, 'service-data', id);
    const common = { port: 0, bind: '0.0.0.0', auto: false };
    switch (id) {
      case 'tcp': return { ...common, port: 9000, echo: true, logPayload: true, encoding: 'UTF-8' };
      case 'tcp-client': return { ...common, port: 0, target: '127.0.0.1', targetPort: 9000, connectOnStart: true, autoReconnect: true, timeout: 3000, sendInterval: 0, payload: 'NetDeck TCP client', payloadMode: 'TEXT', logPayload: true, appendNewline: false };
      case 'udp': return { ...common, port: 9001, echo: 'raw', logPayload: true, logHex: true, encoding: 'UTF-8' };
      case 'udp-client': return { ...common, port: 0, target: '127.0.0.1', targetPort: 9001, broadcast: false, timeout: 3000, sendInterval: 0, payload: 'NetDeck UDP client', payloadMode: 'TEXT', logPayload: true, logHex: true, appendNewline: false };
      case 'ping': return { ...common, port: 0, size: 32, timeout: 1000, interval: 1000 };
      case 'batchping': return { ...common, port: 0, targets: '', count: 4, size: 32, timeout: 1000, interval: 1000, workers: 16, source: '', disabled: [] };
      case 'tcping': return { ...common, port: 0, target: '', targetPort: 80, count: 4, timeout: 1000, interval: 1000, source: '' };
      case 'telnet': return { ...common, port: 23, greeting: 'NetDeck Telnet Service ready.', maxClients: 16 };
      /* FTP 默认只监听回环地址；需要给局域网设备用时再显式切换绑定地址。 */
      case 'ftp': return { ...common, bind: '127.0.0.1', port: 21, root: path.join(base, 'root'), listing: true, anonymous: false, perUserDir: true, maxClients: 16, allowWrite: true, allowDelete: true, users: [], initialPasswordGenerated: false };
      case 'tftp': return { ...common, port: 69, root: path.join(base, 'root'), readOnly: false, blockSize: 512 };
      case 'dhcp': return {
        ...common, port: 67, poolStart: '', poolSize: 50, leaseMinutes: 1440,
        subnetMask: '255.255.255.0', router: '', dns: '', wins: '', ntp: '', sip: '',
        domain: '', bootFile: '', extraOptions: '', pingBeforeAssign: true,
        persistentLeases: true, doubleAnswerRelay: false, replyPort: 68, allowPortShare: false
      };
      /* WEB 服务已从“静态站点发布”改为 HTTP 文件共享：默认只允许访客读取，
         写入与删除要显式开；根目录沿用旧的 www 名，避免升级后找不到文件。 */
      case 'web': return {
        ...common, port: 80, root: path.join(base, 'www'), listing: true,
        title: 'NetDeck 文件共享', notice: '', logo: '', thumbnails: true,
        allowGuest: true, guestRights: { get: true, put: false, del: false },
        users: [], sessionMinutes: 30,
        filterMode: 'off', filterRules: '',
        dirDownload: 'all', deleteMode: 'trash',
        allowWrite: true, allowDelete: false,
        certFile: '', keyFile: ''
      };
      case 'syslog': return { ...common, port: 514, protocol: 'UDP', logFile: path.join(this.logBase, 'syslog.log'), split: true };
      case 'smtp': return { ...common, port: 25, domain: 'netdeck.local', account: 'alert@netdeck.local', maxSizeMb: 10 };
      case 'smtp-client': return { ...common, port: 0, target: '127.0.0.1', targetPort: 25, timeout: 10000, sendInterval: 0, from: 'alert@netdeck.local', to: 'admin@netdeck.local', subject: 'NetDeck SMTP test', body: '这是一封来自 NetDeck 的测试邮件。', clientName: 'NetDeck', logPayload: true };
      case 'tftp-client': return { ...common, port: 0, target: '127.0.0.1', targetPort: 69, direction: 'download', remoteFile: '', localFile: '', blockSize: 512, timeout: 3000, retries: 5 };
      default: return { ...common, port: 9000 };
    }
  }

  /* One normalisation path for every config read, whether it came from the
     store, a default, or a UI patch, so the runtime never sees raw JSON. */
  sanitize(id, config) {
    const merged = { ...config };
    if (id === 'ping') return merged;
    if (id === 'batchping') {
      merged.targets = String(merged.targets == null ? '' : merged.targets).slice(0, 20000);
      merged.count = safeNumber(merged.count, 4, 0, 10000);
      merged.size = safeNumber(merged.size, 32, 0, 1400);
      merged.timeout = safeNumber(merged.timeout, 1000, 100, 10000);
      merged.interval = safeNumber(merged.interval, 1000, 100, 10000);
      merged.workers = safeNumber(merged.workers, 16, 1, 64);
      merged.source = String(merged.source == null ? '' : merged.source).trim().replace(/^\[|\]$/g, '').slice(0, 64);
      merged.disabled = (Array.isArray(merged.disabled) ? merged.disabled : [])
        .map(value => String(value == null ? '' : value).trim().slice(0, 255))
        .filter(Boolean)
        .slice(0, 1024);
      return merged;
    }
    if (id === 'tcping') {
      /* 目标列表与批量 Ping 同口径放宽长度；方括号由 runner 按项目摘除，
         这里整体摘会破坏列表中间的 IPv6 字面量。 */
      merged.target = String(merged.target == null ? '' : merged.target).trim().slice(0, 20000);
      merged.targetPort = safeNumber(merged.targetPort, 80, 1, 65535);
      merged.count = safeNumber(merged.count, 4, 0, 10000);
      merged.timeout = safeNumber(merged.timeout, 1000, 100, 10000);
      merged.interval = safeNumber(merged.interval, 1000, 100, 10000);
      merged.source = String(merged.source == null ? '' : merged.source).trim().replace(/^\[|\]$/g, '').slice(0, 64);
      return merged;
    }
    const def = DEFS.find(x => x.id === id);
    const isClient = def && def.role === 'client';
    const localDefault = isClient ? 0 : 9000;
    merged.port = isClient
      ? safeNumber(merged.port, localDefault, 0, 65535)
      : safeNumber(merged.port, 9000, 1, 65535);
    try { merged.bind = normalizeBind(merged.bind); } catch { merged.bind = '0.0.0.0'; }
    if (id === 'tftp-client') {
      /* TFTP 客户端不需要通用 payload 字段，单独归一化传输参数。 */
      merged.port = safeNumber(merged.port, 0, 0, 65535);
      try { merged.target = normalizeTarget(merged.target) || '127.0.0.1'; } catch { merged.target = '127.0.0.1'; }
      merged.targetPort = safeNumber(merged.targetPort, 69, 1, 65535);
      merged.direction = String(merged.direction || 'download').toLowerCase() === 'upload' ? 'upload' : 'download';
      merged.remoteFile = String(merged.remoteFile == null ? '' : merged.remoteFile).replace(/[\\]/g, '/').replace(/^\/+/, '').slice(0, 512);
      merged.localFile = String(merged.localFile == null ? '' : merged.localFile).slice(0, 1024);
      merged.blockSize = safeNumber(merged.blockSize, 512, 8, 65464);
      merged.timeout = safeNumber(merged.timeout, 3000, 400, 60000);
      merged.retries = safeNumber(merged.retries, 5, 1, 20);
      return merged;
    }
    if (isClient) {
      try { merged.target = normalizeTarget(merged.target) || '127.0.0.1'; } catch { merged.target = '127.0.0.1'; }
      merged.targetPort = safeNumber(merged.targetPort, 9000, 1, 65535);
      merged.timeout = safeNumber(merged.timeout, 3000, 200, 60000);
      merged.sendInterval = clampSendInterval(merged.sendInterval);
      merged.payloadMode = normalizePayloadMode(merged.payloadMode);
      merged.payload = String(merged.payload == null ? '' : merged.payload).slice(0, 4096);
      merged.logPayload = merged.logPayload !== false;
      merged.appendNewline = merged.appendNewline === true;
    }
    if (id === 'ftp') {
      merged.users = normalizeFtpUsers(merged.users);
      merged.anonymous = merged.anonymous === true;
      merged.perUserDir = merged.perUserDir !== false;
      merged.listing = merged.listing !== false;
      merged.allowWrite = merged.allowWrite !== false;
      merged.allowDelete = merged.allowDelete !== false;
      merged.maxClients = safeNumber(merged.maxClients, 16, 1, 256);
    }
    if (id === 'web') {
      merged.port = safeNumber(merged.port, 80, 1, 65535);
      merged.root = String(merged.root == null ? '' : merged.root).trim() || path.join(this.dataDir, 'service-data', 'web', 'www');
      merged.title = String(merged.title == null ? '' : merged.title).replace(/[\r\n]/g, ' ').trim().slice(0, 80) || 'NetDeck 文件共享';
      merged.notice = String(merged.notice == null ? '' : merged.notice).slice(0, 2000);
      merged.logo = normalizeShareLogo(merged.logo);
      merged.thumbnails = merged.thumbnails !== false;
      merged.listing = merged.listing !== false;
      merged.allowGuest = merged.allowGuest !== false;
      merged.guestRights = normalizeShareRights(merged.guestRights, { get: true, put: false, del: false });
      merged.users = normalizeShareUsers(merged.users);
      merged.sessionMinutes = safeNumber(merged.sessionMinutes, 30, 1, 525600);
      merged.filterMode = merged.filterMode === 'black' || merged.filterMode === 'white' ? merged.filterMode : 'off';
      merged.filterRules = String(merged.filterRules == null ? '' : merged.filterRules).slice(0, 4000);
      /* 非法条目不写回：规则解析在 http-share 里，这里只做一次同样的拆分，
         保证界面拿到的规则与运行时生效的规则完全一致。 */
      const acl = parseAclRules(merged.filterRules);
      merged.filterRulesValid = acl.rules.map(rule => rule.text);
      merged.filterRulesInvalid = acl.invalid.slice(0, 32);
      merged.dirDownload = merged.dirDownload === 'none' || merged.dirDownload === 'leaf' ? merged.dirDownload : 'all';
      merged.deleteMode = merged.deleteMode === 'hard' ? 'hard' : 'trash';
      merged.allowWrite = merged.allowWrite !== false;
      merged.allowDelete = merged.allowDelete === true;
      merged.certFile = String(merged.certFile == null ? '' : merged.certFile).trim().slice(0, 1024);
      merged.keyFile = String(merged.keyFile == null ? '' : merged.keyFile).trim().slice(0, 1024);
      /* 只填一半时不能悄悄退回 HTTP：那种配置看起来像加密其实没加密。 */
      merged.tls = !!merged.certFile && !!merged.keyFile;
      merged.tlsPartial = (!!merged.certFile) !== (!!merged.keyFile);
    }
    if (id === 'syslog') {
      merged.protocol = String(merged.protocol || 'UDP').toUpperCase() === 'TCP' ? 'TCP' : 'UDP';
      merged.split = merged.split !== false;
    }
    if (id === 'telnet') {
      /* greeting 直接写进应答行，剥 CRLF 防注入；连接上限统一钳制。 */
      merged.greeting = mailHeaderText(merged.greeting || 'NetDeck Telnet Service ready.').slice(0, 200) || 'NetDeck Telnet Service ready.';
      merged.maxClients = safeNumber(merged.maxClients, 16, 1, 256);
    }
    if (id === 'smtp') {
      /* domain/account 会拼进 220/250 应答，必须剥 CRLF，否则可注入额外应答行。 */
      merged.domain = mailHeaderText(merged.domain || 'netdeck.local').slice(0, 120) || 'netdeck.local';
      merged.account = mailHeaderText(merged.account || 'alert@netdeck.local').slice(0, 200) || 'alert@netdeck.local';
      merged.maxSizeMb = safeNumber(merged.maxSizeMb, 10, 1, 100);
    }
    if (id === 'smtp-client') {
      merged.from = mailHeaderText(merged.from).slice(0, 200);
      merged.to = mailHeaderText(merged.to).slice(0, 500);
      merged.subject = mailHeaderText(merged.subject).slice(0, 300);
      merged.body = String(merged.body == null ? '' : merged.body).slice(0, 20000);
      merged.clientName = mailHeaderText(merged.clientName || 'NetDeck').slice(0, 120) || 'NetDeck';
      merged.timeout = safeNumber(merged.timeout, 10000, 1000, 60000);
      merged.sendInterval = clampSendInterval(merged.sendInterval);
      merged.logPayload = merged.logPayload !== false;
    }
    if (id === 'dhcp') {
      merged.port = safeNumber(merged.port, 67, 1, 65535);
      /* DHCP 是 IPv4 协议：绑定地址只能是 IPv4，避免用户误选 :: 后启动失败。 */
      if (merged.bind === '::' || net.isIP(merged.bind) === 6) merged.bind = '0.0.0.0';
      merged.poolStart = isIpv4Text(merged.poolStart) && merged.poolStart.trim() !== '0.0.0.0' ? merged.poolStart.trim() : '';
      merged.poolSize = safeNumber(merged.poolSize, 50, 1, 4096);
      merged.leaseMinutes = safeNumber(merged.leaseMinutes, 1440, 1, 525600);
      merged.subnetMask = isIpv4Mask(merged.subnetMask) ? String(merged.subnetMask).trim() : '255.255.255.0';
      merged.router = isIpv4Text(merged.router) && merged.router.trim() !== '0.0.0.0' ? merged.router.trim() : '';
      merged.dns = normalizeIpv4List(merged.dns, 4);
      merged.wins = normalizeIpv4List(merged.wins, 2);
      merged.ntp = normalizeIpv4List(merged.ntp, 4);
      merged.sip = normalizeIpv4List(merged.sip, 4);
      merged.domain = String(merged.domain == null ? '' : merged.domain).replace(/[\r\n]/g, ' ').slice(0, 255);
      merged.bootFile = String(merged.bootFile == null ? '' : merged.bootFile).replace(/[\r\n]/g, ' ').slice(0, 255);
      merged.extraOptions = String(merged.extraOptions == null ? '' : merged.extraOptions).slice(0, 4096);
      merged.pingBeforeAssign = merged.pingBeforeAssign !== false;
      merged.persistentLeases = merged.persistentLeases !== false;
      merged.doubleAnswerRelay = merged.doubleAnswerRelay === true;
      merged.replyPort = safeNumber(merged.replyPort, 68, 1, 65535);
      /* 与系统 DHCP 服务共存是显式决定，默认关闭（见 start() 里的抢答风险说明）。 */
      merged.allowPortShare = merged.allowPortShare === true;
    }
    return merged;
  }

  /* 首次创建 FTP 配置或检测到旧版默认口令时，写入一次随机口令并持久化。
     只替换“恰好只有一个 netdeck/netdeck123 账号”的旧配置，用户自建账号不动。 */
  ensureFtpSecurity() {
    const configs = this.store.get('serviceConfigs', {});
    const stored = configs && typeof configs === 'object' ? configs.ftp : null;
    const users = stored && Array.isArray(stored.users) ? stored.users : null;
    const fresh = !stored;
    const legacy = !fresh && users && users.length === 1 &&
      String(users[0].name || '').toLowerCase() === FTP_LEGACY_USER &&
      String(users[0].password || '') === FTP_LEGACY_PASSWORD;
    if (!fresh && !legacy) return false;
    const password = randomFtpPassword();
    this.store.update(data => {
      if (!data.serviceConfigs || typeof data.serviceConfigs !== 'object') data.serviceConfigs = {};
      const base = data.serviceConfigs.ftp || {};
      data.serviceConfigs.ftp = {
        ...base,
        bind: fresh ? '127.0.0.1' : (base.bind || '127.0.0.1'),
        users: [{
          id: 'ftp-netdeck',
          name: FTP_LEGACY_USER,
          password,
          dir: '',
          rights: { get: true, put: true, del: true, rename: true }
        }],
        initialPasswordGenerated: true
      };
    });
    this.log('ftp', 'warn', fresh
      ? '已生成随机 FTP 初始口令，且默认只监听 127.0.0.1；可在服务设置中查看并修改。'
      : '检测到旧版默认 FTP 口令，已自动更换为随机口令；可在服务设置中查看并修改。');
    return true;
  }

  getConfig(id) {
    if (id === 'ftp') this.ensureFtpSecurity();
    const configs = this.store.get('serviceConfigs', {});
    const stored = configs && typeof configs === 'object' && configs[id] ? configs[id] : {};
    return this.sanitize(id, { ...this.defaultConfig(id), ...stored });
  }

  setConfig(id, patch) {
    const def = DEFS.find(x => x.id === id);
    if (!def) throw new Error('未知服务：' + id);
    const current = this.getConfig(id);
    const input = { ...(patch || {}) };
    /* 绑定地址由界面做即时校验；这里作为最后一道关，非法地址直接拒绝，
       不能悄悄退化成 0.0.0.0 而让用户以为绑定成功。目标地址同理，非法值
       不能退回 127.0.0.1，否则客户端会连到非预期的地址。 */
    if (Object.prototype.hasOwnProperty.call(input, 'bind')) input.bind = normalizeBind(input.bind);
    /* TCPing 的 target 是逗号分隔的目标列表，逐项校验在 tcpingStart 里做，
       这里不能按单主机归一化，否则整个列表会被拒绝。 */
    if (Object.prototype.hasOwnProperty.call(input, 'target') && id !== 'tcping') input.target = normalizeTarget(input.target);
    /* The UI never receives plaintext passwords, so a blank password field on a
       known account means "keep the stored one", not "clear it". */
    if ((id === 'ftp' || id === 'web') && Array.isArray(input.users)) {
      const previous = new Map((current.users || []).map(u => [String(u.id || u.name), u]));
      input.users = input.users.map(u => {
        const old = previous.get(String(u.id || u.name));
        if (old && (u.password == null || u.password === '') && u.hasPassword !== false) return { ...u, password: old.password };
        return u;
      });
    }
    const next = this.sanitize(id, { ...current, ...input });
    if (id === 'ftp' && Array.isArray(input.users)) {
      /* 用户自己录入过密码后，不再把初始随机口令回显到设置页。 */
      if (input.users.some(u => String((u && u.password) || '').length > 0)) {
        next.initialPasswordGenerated = false;
      }
    }
    if (id === 'web') {
      /* 过滤规则与证书路径在保存时就要判定：运行时会忽略非法条目，
         若这里放过，用户会以为黑名单已经生效。 */
      if (next.filterRulesInvalid.length) {
        throw new Error('地址过滤规则无法识别：' + next.filterRulesInvalid.slice(0, 4).join('、') +
          '。只支持 IP 或 CIDR，例如 192.168.1.0/24、fe80::1/64，一行一个。');
      }
      if (next.tlsPartial) {
        throw new Error('HTTPS 需要同时填写证书与私钥路径；只填一项不会启用加密，请补齐或全部留空。');
      }
    }
    this.store.update(data => {
      if (!data.serviceConfigs || typeof data.serviceConfigs !== 'object') data.serviceConfigs = {};
      data.serviceConfigs[id] = next;
    });
    if (this.runtimes.has(id)) {
      this.log(id, 'warn', '配置已保存，重启服务后新配置生效。');
    }
    return next;
  }

  /* Public config never carries plaintext FTP passwords; the UI gets a masked
     hint plus a hasPassword flag so it can edit without re-reading secrets. */
  publicConfig(id, config) {
    const out = { ...config };
    if (id === 'ftp' && Array.isArray(out.users)) {
      /* 初始随机口令只在用户尚未改过密码时回显给本机设置页；它不是网络下发字段。 */
      const initial = out.initialPasswordGenerated === true ? String((out.users[0] && out.users[0].password) || '') : '';
      out.users = out.users.map(u => ({ ...u, password: '', masked: '•'.repeat(Math.min(12, String(u.password || '').length || 0)), hasPassword: !!u.password }));
      if (initial) out.initialPassword = initial;
    }
    if (id === 'web' && Array.isArray(out.users)) {
      out.users = out.users.map(u => ({
        ...u,
        password: '',
        masked: '•'.repeat(Math.min(12, String(u.password || '').length || 0)),
        hasPassword: !!u.password
      }));
    }
    return out;
  }

  log(id, level, text) {
    const entry = { time: clock(), level, text: String(text == null ? '' : text).slice(0, 2000) };
    const list = this.logs.get(id) || [];
    list.push(entry);
    if (list.length > 300) list.splice(0, list.length - 300);
    this.logs.set(id, list);
    this.emit('log', { serviceId: id, ...entry });
    /* 会话数、上传/删除计数只在请求过程中变化，而状态事件原本只在启停与保存配置时
       发出，配置页会一直停在启动那一刻的数字。首个日志立刻补推，其后合并，
       避免高频请求把整份服务清单反复压进 IPC。 */
    this.pushStateSoon();
  }

  /* 每包、每条连接、每次请求级别的刷新都走这里：首个立刻推送，其后 STATE_PUSH_MS
     内的变化合并成一次。直接 emitState() 只留给启停、报错、保存配置这类用户
     必须立刻看到的转折——否则持续发包会把界面打成频闪。 */
  pushStateSoon() {
    if (this.stopping) return;
    const since = Date.now() - (this.lastStatePush || 0);
    if (since >= STATE_PUSH_MS) {
      this.emitState();
      return;
    }
    if (this.stateTick) return;
    this.stateTick = setTimeout(() => {
      this.stateTick = null;
      if (!this.stopping) this.emitState();
    }, STATE_PUSH_MS - since);
    if (this.stateTick.unref) this.stateTick.unref();
  }

  getLogs() {
    const out = {};
    for (const [id, list] of this.logs) out[id] = list.slice(-200);
    return out;
  }

  clearLogs(id) {
    if (id) this.logs.set(id, []);
    else this.logs.clear();
    this.emit('state', this.getPublic());
  }

  getRuntimeStats(id) {
    const runtime = this.runtimes.get(id);
    if (!runtime) {
      return { status: this.starting.has(id) ? 'starting' : this.errors.has(id) ? 'error' : 'stopped', uptime: '—', conns: 0, rx: '0 B', tx: '0 B', rxBytes: 0, txBytes: 0 };
    }
    return {
      status: 'running',
      uptime: uptime((Date.now() - runtime.startedAt) / 1000),
      conns: runtime.peers ? runtime.peers.size : (runtime.sockets ? runtime.sockets.size : (runtime.conns || 0)),
      rx: bytes(runtime.rxBytes || 0),
      tx: bytes(runtime.txBytes || 0),
      rxBytes: runtime.rxBytes || 0,
      txBytes: runtime.txBytes || 0
    };
  }

  getPublic() {
    return DEFS.map(def => {
      const config = this.getConfig(def.id);
      const runtime = this.runtimes.get(def.id);
      const stats = this.getRuntimeStats(def.id);
      const isClient = def.role === 'client';
      const isProbe = def.role === 'probe';
      /* A service may have been moved to the next free port because the
         configured one is taken or reserved by Windows. Always report the
         port that is actually listening. */
      const livePort = runtime && runtime.port ? runtime.port : config.port;
      const endpointHost = host => {
        const text = String(host == null ? '' : host);
        return text.includes(':') && !text.startsWith('[') ? '[' + text + ']' : text;
      };
      const endpoint = isClient
        ? endpointHost(config.target) + ':' + config.targetPort
        : isProbe ? '—' : endpointHost(config.bind) + ':' + livePort;
      return {
        ...def,
        port: isProbe ? '—' : String(isClient ? (config.port || '自动') : livePort),
        endpoint,
        requestedPort: isProbe ? '—' : String(runtime && runtime.requestedPort ? runtime.requestedPort : config.port),
        listening: isProbe ? '—' : String(isClient ? (runtime && runtime.localPort ? runtime.localPort : '自动') : livePort),
        status: stats.status === 'starting' ? 'starting' : isProbe ? 'ready' : stats.status === 'running' ? 'running' : stats.status === 'error' ? 'stopped' : 'stopped',
        link: (runtime && runtime.link) || (isProbe ? '—' : stats.status === 'running' ? (isClient ? '未连接' : '监听中') : '—'),
        auto: !!config.auto,
        uptime: stats.uptime,
        conns: stats.conns,
        sent: runtime ? runtime.sent || 0 : 0,
        rx: isProbe ? '—' : stats.rx,
        tx: isProbe ? '—' : stats.tx,
        rxBytes: stats.rxBytes,
        txBytes: stats.txBytes,
        config: this.publicConfig(def.id, config),
        error: this.errors.get(def.id) || null,
        errorCode: this.errorCodes.get(def.id) || null,
        ...(def.id === 'dhcp' ? { leases: this.dhcpLeaseList(), serverId: runtime ? runtime.serverIp : '' } : {}),
        /* 文件共享把逐次计数单独透出，配置页的“上传 / 删除 / 拦截”要用它做运行摘要。 */
        ...(def.id === 'web' ? {
          uploads: runtime ? runtime.uploads || 0 : 0,
          deletes: runtime ? runtime.deletes || 0 : 0,
          denied: runtime ? runtime.denied || 0 : 0
        } : {})
      };
    });
  }

  /* 运行中的 DHCP 直接读内存租约；停止后仍展示持久化的未到期租约，
     避免重启应用后表格突然变空。 */
  dhcpLeaseList() {
    const runtime = this.runtimes.get('dhcp');
    if (runtime && typeof runtime.list === 'function') return runtime.list();
    const saved = this.store.get('dhcpLeases', {});
    const now = Date.now();
    return Object.keys(saved && typeof saved === 'object' ? saved : {})
      .map(key => saved[key])
      .filter(row => row && isIpv4Text(row.ip) && Number(row.expiresAt) > now)
      .map(row => ({
        ip: row.ip,
        mac: String(row.mac || '').toUpperCase(),
        hostname: String(row.hostname || ''),
        allocatedAt: Number(row.allocatedAt) || 0,
        expiresAt: Number(row.expiresAt) || 0,
        state: 'active'
      }))
      .sort((a, b) => ipv4SortKey(a.ip) - ipv4SortKey(b.ip));
  }

  getSummary() {
    const list = this.getPublic();
    return {
      running: list.filter(x => x.status === 'running').length,
      conns: list.reduce((n, x) => n + (x.conns || 0), 0),
      rxBytes: list.reduce((n, x) => n + (x.rxBytes || 0), 0),
      txBytes: list.reduce((n, x) => n + (x.txBytes || 0), 0)
    };
  }

  emitState() {
    /* 立即推送要顺手取消待合并的那次，否则启停之后还会补一发陈旧状态。 */
    if (this.stateTick) {
      clearTimeout(this.stateTick);
      this.stateTick = null;
    }
    this.lastStatePush = Date.now();
    this.emit('state', this.getPublic());
  }

  isUdpService(def, config) {
    if (def.id === 'udp' || def.id === 'udp-client' || def.id === 'tftp' || def.id === 'tftp-client' || def.id === 'dhcp') return true;
    return def.id === 'syslog' && String(config.protocol || 'UDP').toUpperCase() === 'UDP';
  }

  /* Windows can report EADDRINUSE for a port that no process owns: Hyper-V,
     WinNAT and WSL reserve dynamic port blocks. Probe first so the console can
     transparently use the next free port instead of failing to start. */
  /* 探测返回 { ok, code }：code 是 bind/listen 失败的 errno。必须把
     “端口真被占 (EADDRINUSE)” 与 “绑定地址根本不在本机 (EADDRNOTAVAIL) /
     权限不足 (EACCES)” 区分开——后两种换端口毫无意义，若一律当成占用，
     就会出现“任何端口都提示被占用，但资源监视器里根本没有对应进程”。 */
  async probeListen(port, bind, udp) {
    if (!port) return { ok: false, code: 'EINVAL' };
    const address = !bind || bind === '0.0.0.0' ? '0.0.0.0' : bind;
    const v6 = address === '::' || net.isIP(address) === 6;
    if (udp) {
      return new Promise(resolve => {
        const socket = dgram.createSocket(v6 ? 'udp6' : 'udp4');
        let settled = false;
        const done = result => {
          if (settled) return;
          settled = true;
          /* 探针要真正释放端口再返回：否则紧随其后的真实 bind 会让第一条入站
             连接落到正在关闭的探针 socket 上，表现为客户端 “socket hang up”。 */
          try { socket.close(() => resolve(result)); } catch { resolve(result); }
        };
        socket.once('error', err => done({ ok: false, code: err && err.code }));
        /* 探测语义必须与服务真实绑定一致：各服务（dhcp.js 以及本文件的 UDP 监听）
           用的都是普通 bind。Windows 上 exclusive:true 会附加 SO_EXCLUSIVEADDRUSE，
           比普通 bind 严格得多——实测本机 svchost（Windows 自带 DHCP Server）只占了
           具体地址 203.0.113.10:67，普通 bind 0.0.0.0:67 成功、exclusive bind
           0.0.0.0:67 直接 WSAEADDRINUSE(10048)，于是出现“端口被占用、但资源监视器里
           找不到占用进程”的误报。 */
        try { socket.bind({ port, address }, () => done({ ok: true })); } catch (err) { done({ ok: false, code: err && err.code }); }
      });
    }
    return new Promise(resolve => {
      const server = net.createServer();
      let settled = false;
      const done = result => {
        if (settled) return;
        settled = true;
        try { server.close(() => resolve(result)); } catch { resolve(result); }
      };
      /* 探针不回应答，落到它上面的连接会一直挂着并拖住 close 回调；立刻销毁，
         让端口在真实 listen 之前彻底释放。 */
      server.on('connection', socket => socket.destroy());
      server.once('error', err => done({ ok: false, code: err && err.code }));
      server.once('listening', () => done({ ok: true }));
      try { server.listen(port, address); } catch (err) { done({ ok: false, code: err && err.code }); }
    });
  }

  async portAvailable(port, bind, udp) {
    return (await this.probeListen(port, bind, udp)).ok;
  }

  /* 把“绑定失败但并非端口冲突”的 errno 翻译成可操作提示。返回 Error 表示应
     直接报错（换端口没用）；返回 null 表示端口级冲突，交给占用进程排查。 */
  bindError(bind, code, port, udp) {
    const address = !bind || bind === '0.0.0.0' ? '0.0.0.0' : String(bind);
    if (code === 'EADDRNOTAVAIL') {
      const err = new Error('绑定地址 ' + address + ' 当前不在本机网卡上，因此所有端口都会显示“不可用/被占用”——' +
        '这其实是地址失效，不是端口冲突，资源监视器里自然也找不到占用进程。' +
        '请在 IP 绑定页确认该网卡仍在线且地址未变，或把绑定地址改为 0.0.0.0 后重新启动。');
      err.code = 'EADDRNOTAVAIL';
      err.isPortConflict = false;
      return err;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      const err = new Error('没有权限监听 ' + address + ':' + port + '：端口小于 1024 需要以管理员身份运行，' +
        '或该端口落在 Windows 保留区间（可用 netsh int ipv4 show excludedportrange protocol=' + (udp ? 'udp' : 'tcp') + ' 核对）。');
      err.code = code;
      err.isPortConflict = false;
      return err;
    }
    return null;
  }

  /* 端口占用者的统一表述：查得到主人就点名，查不到才说明是系统保留/隐藏占用。 */
  occupantText(owner) {
    if (owner && owner.pid) return '：已被进程 ' + (owner.name || '未知') + '（PID ' + owner.pid + '）占用';
    return '：未在任何进程的监听表里找到它，通常是 Windows（Hyper-V / WinNAT / WSL）保留端口块或内核态占用';
  }

  /* DHCP 只能钉在 UDP 67，占用它的最常见主人是 Windows 自带的 DHCP Server 服务，
     这点必须点名——否则用户按“换个端口”的思路永远走不出来。 */
  dhcpOccupantAdvice(config, owner, port) {
    const at = Number(port) || Number(config.port) || 67;
    const who = owner && owner.name ? String(owner.name).toLowerCase() : '';
    const suspected = who === 'svchost' || who === 'system' || who === 'svchost.exe' || !owner || !owner.pid;
    return ' DHCP 必须监听固定端口，不会自动改用其他端口。' +
      (suspected ? '若占用者是 svchost，多半是 Windows 自带的 “DHCP 服务器” 服务在跑：可用 Get-Service DHCPServer 确认，' +
        '在 services.msc 里停止它（或确认没有第二个 NetDeck 实例仍在监听 ' + config.bind + ':' + at + '）后重试。' : '') +
      ' 排查占用可用 Get-NetUDPEndpoint -LocalPort ' + at + '，再用 Get-Process -Id <PID> 对应到进程名。';
  }

  /* 端口真冲突时的成文逻辑（探测阶段与真实 bind 阶段共用一份，避免两套说法）：
     点名占用进程，并给出下一步；DHCP 额外说明固定端口与系统 DHCP 服务的排查。 */
  async conflictError(id, def, config, port, code, udp) {
    const owner = await this.portOwner(port, config.bind, udp);
    const err = new Error(def.name + ' 无法监听 ' + (udp ? 'UDP ' : 'TCP ') + config.bind + ':' + port +
      this.occupantText(owner) + '。' +
      (id === 'dhcp' ? this.dhcpOccupantAdvice(config, owner, port) :
        '请先停止占用该端口的程序，或在服务配置里改用其他端口后重新启动。'));
    err.code = code || 'EADDRINUSE';
    err.isPortConflict = true;
    return err;
  }

  /* 起服务最终的失败点是 startXxx() 里的 bind/listen。Node 抛出的原始文案形如
     "bind EADDRINUSE 0.0.0.0:67"，用户既看不懂也无从下手。把这类残余的 OS 绑定错误
     （探测通过后被抢占、或探测与真实绑定之间仍有差异）翻译成带占用者与处置建议的
     提示，避免原始 errno 直接进 toast 与状态卡。 */
  async translateBindFailure(id, def, config, err) {
    const message = String((err && err.message) || '');
    /* 有些封装只留下文案而丢了 err.code，从 "bind EADDRINUSE …" 里补回来。 */
    const sniff = /^(?:bind|listen)\s+(E[A-Z]+)/i.exec(message);
    const code = String((err && err.code) || (sniff ? sniff[1].toUpperCase() : ''));
    if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL' && code !== 'EACCES' && code !== 'EPERM') return null;
    /* 已经是探测阶段生成的中文提示，原样保留，别套第二层。 */
    if (/[一-鿿]/.test(message)) return null;
    const udp = this.isUdpService(def, config);
    const port = Number(err && err.port) || Number(config.port) || 0;
    const addrErr = this.bindError(config.bind, code, port, udp);
    if (addrErr) return addrErr;
    return this.conflictError(id, def, config, port, code, udp);
  }

  /* 占用进程查询由宿主注入（端口表缓存）：查不到主人说明是 Windows 保留端口块，
     那种情况才允许透明换端口；真有进程占用时必须报错，不能悄悄改端口。 */
  async portOwner(port, bind, udp) {
    if (!this.portLookup || !port) return null;
    try { return await this.portLookup(Number(port), bind, !!udp); } catch { return null; }
  }

  async pickListenPort(config, def) {
    const requested = Number(config.port) || 0;
    const udp = this.isUdpService(def, config);
    const first = await this.probeListen(requested, config.bind, udp);
    if (first.ok) return { port: requested, requested, changed: false };
    /* 先排除“地址不可用/权限不足”——这类失败换端口必然同样失败，若继续扫描并
       报“被占用”，就会出现用户遇到的“任何端口都提示占用、resmon 却查不到”。 */
    const addrErr = this.bindError(config.bind, first.code, requested, udp);
    if (addrErr) throw addrErr;
    const owner = await this.portOwner(requested, config.bind, udp);
    if (owner && owner.pid) {
      const err = new Error('端口 ' + requested + ' 已被进程 ' + (owner.name || '未知') + '（PID ' + owner.pid + '）占用。' +
        'NetDeck 不会自动改端口：请先停止占用进程，或在服务配置中改用其他端口后重新启动。');
      err.code = 'EADDRINUSE';
      err.isPortConflict = true;
      throw err;
    }
    const last = Math.min(65535, requested + 25);
    for (let port = requested + 1; requested > 0 && port <= last; port += 1) {
      const probe = await this.probeListen(port, config.bind, udp);
      if (probe.ok) return { port, requested, changed: true };
      /* 扫描途中若从端口冲突转为地址类错误（例如中途网卡掉线），立即终止并如实报错，
         不再把后续端口也伪装成“占用”。 */
      const midErr = this.bindError(config.bind, probe.code, port, udp);
      if (midErr) throw midErr;
    }
    throw new Error('端口 ' + requested + ' 不可用：可能被其他程序占用，或被 Windows（Hyper-V / WinNAT）保留。' +
      (requested > 0 && requested < 65535 ? ' 后续 25 个端口也不可用。' : ''));
  }

  async start(id) {
    const def = DEFS.find(x => x.id === id);
    if (!def) throw new Error('未知服务：' + id);
    if (def.role === 'probe') return { status: 'ready' };
    if (this.runtimes.has(id)) return { status: 'running' };
    if (this.starting.has(id)) throw new Error('服务正在启动，请稍候');
    const config = this.getConfig(id);
    this.starting.add(id);
    this.errors.delete(id);
    this.emitState();
    let requestedPort = config.port;
    try {
      let runtime;
      if (def.role !== 'client') {
        requestedPort = config.port;
        if (id === 'dhcp') {
          /* DHCP 客户端只会向 67 发请求；自动换端口等于对外隐身，
             因此这里必须固定端口，占用时给出明确原因。 */
          const probe = await this.probeListen(config.port, config.bind, true);
          if (!probe.ok) {
            const addrErr = this.bindError(config.bind, probe.code, config.port, true);
            if (addrErr) throw addrErr;
            throw await this.conflictError(id, def, config, config.port, probe.code, true);
          }
          /* 探测通过 ≠ 安全：Windows 上别人只占了具体地址（例如 svchost 持有
             203.0.113.10:67）时，本机普通 bind 0.0.0.0:67 依然能成功。真让它起来，
             这台机器就会同时跑两个 DHCP 服务，在同一网段互相抢答、给客户端发出
             冲突地址。因此这里显式拦停，除非用户在 DHCP 设置里勾选了共存开关。 */
          const foreign = await this.portOwner(config.port, '', true);
          if (foreign && foreign.pid && foreign.pid !== process.pid) {
            if (!config.allowPortShare) {
              const err = new Error('检测到本机已有其他程序在 UDP ' + config.port + ' 上监听：' +
                (foreign.name || '未知进程') + '（PID ' + foreign.pid + '）。' +
                '同一台机器上跑两个 DHCP 服务会在网段里互相抢答、给客户端发出冲突地址，NetDeck 不与它同时启动。' +
                '请先停止该进程（Windows 自带的那个叫 “DHCP 服务器” 服务，可用 Get-Service DHCPServer 查看），' +
                '或确认这是隔离实验网后，在 DHCP 设置里勾选“允许与其他 DHCP 服务共存”再启动。');
              err.code = 'DHCP_PORT_SHARED';
              err.isPortConflict = false;
              throw err;
            }
            this.log('dhcp', 'warn', '已按“允许与其他 DHCP 服务共存”启动：' +
              (foreign.name || '未知进程') + '（PID ' + foreign.pid + '）仍在监听 UDP ' + config.port +
              '，同一网段可能出现抢答与地址冲突。');
          }
        } else {
          const picked = await this.pickListenPort(config, def);
          if (picked.changed) {
            config.port = picked.port;
            this.log(id, 'warn', '配置端口 ' + picked.requested + ' 不可用（被其他程序或 Windows 保留端口占用），已自动改用 ' + picked.port + '。');
          }
        }
      }
      switch (id) {
        case 'tcp': runtime = await this.startTcp(config); break;
        case 'tcp-client': runtime = await this.startTcpClient(config); break;
        case 'udp': runtime = await this.startUdp(config); break;
        case 'udp-client': runtime = await this.startUdpClient(config); break;
        case 'telnet': runtime = await this.startTelnet(config); break;
        case 'ftp': runtime = await this.startFtp(config); break;
        case 'tftp': runtime = await this.startTftp(config); break;
        case 'dhcp': runtime = await this.startDhcp(config); break;
        case 'web': runtime = await this.startHttpShare(config); break;
        case 'syslog': runtime = await this.startSyslog(config); break;
        case 'smtp': runtime = await this.startSmtp(config); break;
        case 'smtp-client': runtime = await this.startSmtpClient(config); break;
        case 'tftp-client': runtime = await this.startTftpClient(config); break;
        default: throw new Error('服务未实现：' + id);
      }
      if (runtime) {
        runtime.port = config.port;
        runtime.requestedPort = requestedPort;
      }
      /* 启动过程中用户已点“停止”或应用正在退出：关闭刚建好的监听，
         不能先把服务注册进去再让 stopAll 漏掉它。 */
      if (this.cancelled.delete(id) || this.stopping) {
        if (runtime) { try { await runtime.close(); } catch { } }
        throw new Error('服务启动已取消');
      }
      this.runtimes.set(id, runtime);
      const where = def.role === 'client' ? config.target + ':' + config.targetPort : config.bind + ':' + config.port;
      this.log(id, 'ok', `${def.name} 已启动 · ${where}`);
      this.emitState();
      return { status: 'running', port: config.port, requestedPort, endpoint: where };
    } catch (err) {
      /* 原始 errno（形如 "bind EADDRINUSE 0.0.0.0:67"）不能直接进 toast 与状态卡：
         先翻译成“谁占了 / 怎么处置”，翻译不了再原样上报。 */
      let failure = err;
      try {
        const hint = await this.translateBindFailure(id, def, config, err);
        if (hint) {
          hint.rawMessage = err && err.message ? String(err.message) : String(err);
          failure = hint;
        }
      } catch { }
      this.errors.set(id, failure.message || String(failure));
      this.errorCodes.set(id, failure.code || '');
      this.log(id, 'err', '启动失败：' + (failure.message || failure) +
        (failure.rawMessage ? '（' + failure.rawMessage + '）' : ''));
      this.emitState();
      throw failure;
    } finally {
      this.starting.delete(id);
      this.cancelled.delete(id);
    }
  }

  async stop(id) {
    if (this.starting.has(id)) {
      this.cancelled.add(id);
      return true;
    }
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    this.runtimes.delete(id);
    try { await runtime.close(); } catch { }
    const def = DEFS.find(x => x.id === id);
    this.log(id, 'warn', (def ? def.name : id) + ' 已停止');
    this.emitState();
    return true;
  }

  async stopAll() {
    const ids = Array.from(new Set([...this.runtimes.keys(), ...this.starting.keys()]));
    for (const id of ids) await this.stop(id);
    return ids.length;
  }

  async startAuto() {
    for (const def of DEFS) {
      if (def.role === 'probe') continue;
      try {
        if (this.getConfig(def.id).auto) await this.start(def.id);
      } catch { }
    }
  }

  async close() {
    this.stopping = true;
    await this.stopAll();
  }

  /* 退出兜底：同步关闭监听与连接，不等待回调。 */
  forceClose() {
    this.stopping = true;
    for (const id of Array.from(this.runtimes.keys())) {
      const runtime = this.runtimes.get(id);
      this.runtimes.delete(id);
      try { runtime.close(); } catch { }
    }
  }

  runtimeSkeleton(extra) {
    return { startedAt: Date.now(), rxBytes: 0, txBytes: 0, sockets: new Set(), ...extra };
  }

  async startTcp(config) {
    const sockets = new Set();
    const server = net.createServer({ allowHalfOpen: false }, socket => {
      sockets.add(socket);
      runtime.sockets = sockets;
      runtime.conns = sockets.size;
      const peer = socket.remoteAddress + ':' + socket.remotePort;
      this.log('tcp', 'ok', '客户端 ' + peer + ' 已连接，共 ' + sockets.size + ' 个');
      this.pushStateSoon();
      socket.on('data', chunk => {
        runtime.rxBytes += chunk.length;
        if (config.logPayload) {
          const hex = chunk.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim();
          const text = config.encoding === 'HEX' ? hex : chunk.subarray(0, 64).toString('utf8').replace(/[^\x20-\x7e\r\n]/g, '.');
          this.log('tcp', 'info', 'RX ' + chunk.length + ' B · ' + text + (chunk.length > 64 ? '…' : ''));
        }
        if (config.echo) {
          socket.write(chunk);
          runtime.txBytes += chunk.length;
        }
      });
      socket.on('error', err => this.log('tcp', 'warn', '连接异常：' + err.message));
      socket.on('close', () => {
        sockets.delete(socket);
        runtime.conns = sockets.size;
        this.log('tcp', 'info', '客户端 ' + peer + ' 已断开');
        this.pushStateSoon();
      });
    });
    const runtime = this.runtimeSkeleton({ server, sent: 0 });
    runtime.send = buffer => {
      const list = Array.from(sockets).filter(s => !s.destroyed);
      if (!list.length) throw new Error('当前没有已连接的 TCP 客户端');
      for (const s of list) s.write(buffer);
      runtime.txBytes += buffer.length * list.length;
      runtime.sent++;
      this.log('tcp', 'info', '向 ' + list.length + ' 个客户端推送 ' + buffer.length + ' B');
      this.emitState();
      return { bytes: buffer.length, clients: list.length };
    };
    await this.listen(server, config);
    runtime.close = () => new Promise(resolve => {
      for (const s of sockets) { try { s.destroy(); } catch { } }
      server.close(() => resolve());
    });
    return runtime;
  }

  async startUdp(config) {
    const socket = dgram.createSocket(udpSocketType(config.bind));
    const runtime = this.runtimeSkeleton({ socket, conns: 0, sent: 0, peers: new Set(), peer: null });
    runtime.send = buffer => {
      if (!runtime.peer) throw new Error('尚未收到任何远端报文，无法回复');
      socket.send(buffer, runtime.peer.port, runtime.peer.address, err => {
        if (err) { this.log('udp', 'warn', '发送失败：' + err.message); return; }
        runtime.txBytes += buffer.length;
        runtime.sent++;
        this.log('udp', 'info', 'TX ' + buffer.length + ' B → ' + runtime.peer.address + ':' + runtime.peer.port);
        this.emitState();
      });
      return { bytes: buffer.length, target: runtime.peer.address + ':' + runtime.peer.port };
    };
    socket.on('message', (message, rinfo) => {
      runtime.rxBytes += message.length;
      runtime.peers.add(rinfo.address + ':' + rinfo.port);
      runtime.conns = runtime.peers.size;
      if (rinfo.address !== '255.255.255.255') runtime.peer = { address: rinfo.address, port: rinfo.port };
      if (config.logPayload) {
        const text = config.logHex
          ? message.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim()
          : message.subarray(0, 64).toString('utf8').replace(/[^\x20-\x7e\r\n]/g, '.');
        this.log('udp', 'info', 'RX ' + rinfo.address + ':' + rinfo.port + ' · ' + message.length + ' B · ' + text);
      }
      if (config.echo === 'raw' || config.echo === 'hex') {
        const payload = config.echo === 'hex'
          ? Buffer.from(message.toString('hex').toUpperCase() + '\n', 'utf8')
          : message;
        socket.send(payload, rinfo.port, rinfo.address, err => {
          if (err) this.log('udp', 'warn', '回显失败：' + err.message);
          else runtime.txBytes += payload.length;
        });
      }
      this.pushStateSoon();
    });
    socket.on('error', err => this.log('udp', 'err', 'UDP 服务错误：' + err.message));
    await new Promise((resolve, reject) => {
      const onError = err => { socket.off('listening', onListening); reject(err); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(config.port, config.bind);
    });
    runtime.close = () => new Promise(resolve => { try { socket.close(() => resolve()); } catch { resolve(); } });
    return runtime;
  }

  payloadFor(config, override, mode) {
    const payloadMode = normalizePayloadMode(mode || config.payloadMode);
    const text = override == null || override === '' ? config.payload : override;
    const buffer = encodePayload(text, payloadMode);
    if (!buffer.length) throw new Error('发送内容不能为空');
    if (buffer.length > 65507) throw new Error('单个报文不能超过 65507 字节');
    if (config.appendNewline && payloadMode === 'TEXT') return Buffer.concat([buffer, Buffer.from('\n', 'utf8')]);
    return buffer;
  }

  /* Manual transmission from the UI. Server runtimes reply to whoever is
     already connected; client runtimes push to their configured target. Always
     async so validation failures surface as rejections, never sync throws. */
  async send(id, params) {
    const def = DEFS.find(x => x.id === id);
    if (!def) throw new Error('未知服务：' + id);
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error(def.name + '未启动，无法发送');
    if (id === 'smtp-client') {
      if (typeof runtime.sendMail !== 'function') throw new Error(def.name + '尚未就绪');
      return runtime.sendMail();
    }
    if (id === 'tftp-client') {
      if (typeof runtime.transfer !== 'function') throw new Error(def.name + '尚未就绪');
      return runtime.transfer();
    }
    if (typeof runtime.send !== 'function') throw new Error(def.name + '不支持手动发送，请改用对应的客户端服务');
    const config = this.getConfig(id);
    const buffer = this.payloadFor(config, params && params.payload, params && params.mode);
    return runtime.send(buffer);
  }

  scheduleSender(id, config, runtime, sendOnce) {
    if (runtime.timer) clearInterval(runtime.timer);
    runtime.timer = null;
    runtime.scheduled = 0;
    if (!config.sendInterval) return;
    /* 界面与 sanitize 都会守住下限，这里再兜一次：存量的旧配置（0 < 间隔 < 50ms）
       一旦直接进 setInterval，就会以每包一次的频率冲刷状态与日志。 */
    const every = Math.max(MIN_SEND_INTERVAL_MS, Number(config.sendInterval) || MIN_SEND_INTERVAL_MS);
    runtime.timer = setInterval(() => {
      try {
        const buffer = this.payloadFor(config);
        const out = sendOnce(buffer, true);
        if (out && typeof out.catch === 'function') out.catch(err => this.log(id, 'warn', '定时发送失败：' + (err.message || err)));
      } catch (err) {
        this.log(id, 'warn', '定时发送失败：' + (err.message || err));
      }
    }, every);
  }

  async startTcpClient(config) {
    const sockets = new Set();
    const runtime = this.runtimeSkeleton({ sockets, conns: 0, sent: 0, link: '未连接', localPort: 0, timer: null, retry: null, stopped: false, socket: null, attempt: 0 });
    const describe = () => config.target + ':' + config.targetPort;

    runtime.send = buffer => new Promise((resolve, reject) => {
      const socket = runtime.socket;
      if (!socket || socket.destroyed || runtime.link !== '已连接') { reject(new Error('尚未连接到 ' + describe() + '，请检查目标地址与端口')); return; }
      socket.write(buffer, err => {
        if (err) { reject(err); return; }
        runtime.txBytes += buffer.length;
        runtime.sent++;
        this.log('tcp-client', 'info', 'TX ' + buffer.length + ' B · ' + buffer.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim());
        this.pushStateSoon();
        resolve({ bytes: buffer.length, target: describe() });
      });
    });

    const scheduleRetry = () => {
      if (runtime.stopped || !config.autoReconnect || runtime.retry) return;
      const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(4, runtime.attempt)));
      runtime.attempt++;
      runtime.link = '重连中';
      this.emitState();
      runtime.retry = setTimeout(() => { runtime.retry = null; connect(); }, delay);
    };

    const connect = () => {
      if (runtime.stopped) return;
      const socket = net.connect({
        host: config.target,
        port: config.targetPort,
        ...(config.port ? { localPort: config.port } : {}),
        ...(config.bind && config.bind !== '0.0.0.0' && config.bind !== '::' ? { localAddress: config.bind } : {})
      });
      runtime.socket = socket;
      runtime.link = '连接中';
      socket.setTimeout(config.timeout);
      sockets.add(socket);
      runtime.sockets = sockets;
      runtime.conns = sockets.size;
      socket.on('connect', () => {
        /* timeout 只用于建立连接；连接成功后必须关闭空闲超时，
           否则一条静默超过 3 秒的正常会话会被误判为超时并反复重连。 */
        socket.setTimeout(0);
        runtime.link = '已连接';
        runtime.attempt = 0;
        runtime.localPort = socket.localPort || 0;
        this.log('tcp-client', 'ok', '已连接 ' + describe() + (socket.localAddress ? ' · 本地端口 ' + socket.localPort : ''));
        this.scheduleSender('tcp-client', config, runtime, buffer => runtime.send(buffer).catch(err => this.log('tcp-client', 'warn', '定时发送失败：' + err.message)));
        this.emitState();
      });
      socket.on('data', chunk => {
        runtime.rxBytes += chunk.length;
        if (!config.logPayload) { this.pushStateSoon(); return; }
        const hex = chunk.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim();
        const text = chunk.subarray(0, 64).toString('utf8').replace(/[^\x20-\x7e\r\n]/g, '.');
        this.log('tcp-client', 'info', 'RX ' + chunk.length + ' B · ' + (config.payloadMode === 'HEX' ? hex : text) + (chunk.length > 64 ? '…' : ''));
        this.pushStateSoon();
      });
      socket.on('timeout', () => { this.log('tcp-client', 'warn', '连接空闲超时'); socket.destroy(); });
      socket.on('error', err => { this.log('tcp-client', 'warn', '连接 ' + describe() + ' 失败：' + err.message); });
      socket.on('close', () => {
        sockets.delete(socket);
        runtime.conns = sockets.size;
        if (runtime.socket === socket) runtime.socket = null;
        if (runtime.stopped) { this.emitState(); return; }
        runtime.link = '已断开';
        if (runtime.timer) { clearInterval(runtime.timer); runtime.timer = null; }
        this.log('tcp-client', 'warn', '与 ' + describe() + ' 的连接已断开');
        scheduleRetry();
        this.emitState();
      });
    };

    runtime.close = () => new Promise(resolve => {
      runtime.stopped = true;
      if (runtime.timer) clearInterval(runtime.timer);
      if (runtime.retry) clearTimeout(runtime.retry);
      runtime.timer = null;
      runtime.retry = null;
      for (const s of sockets) { try { s.destroy(); } catch { } }
      sockets.clear();
      setImmediate(resolve);
    });

    if (config.connectOnStart !== false) connect();
    else runtime.link = '未连接';
    return runtime;
  }

  async startUdpClient(config) {
    const family = udpSocketType(config.target);
    const socket = dgram.createSocket({ type: family, reuseAddr: !!config.port });
    const runtime = this.runtimeSkeleton({ socket, conns: 0, sent: 0, link: '未就绪', localPort: 0, timer: null, stopped: false, peers: new Set() });

    const push = buffer => new Promise((resolve, reject) => {
      socket.send(buffer, config.targetPort, config.target, err => {
        if (err) {
          this.log('udp-client', 'warn', '发送到 ' + config.target + ':' + config.targetPort + ' 失败：' + err.message);
          reject(err);
          return;
        }
        runtime.txBytes += buffer.length;
        runtime.sent++;
        this.log('udp-client', 'info', 'TX ' + buffer.length + ' B → ' + config.target + ':' + config.targetPort + ' · ' + buffer.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim());
        this.pushStateSoon();
        resolve(buffer.length);
      });
    });

    runtime.send = buffer => {
      if (runtime.link !== '就绪') return Promise.reject(new Error('本地 UDP 端口尚未就绪'));
      return push(buffer).then(size => ({ bytes: size, target: config.target + ':' + config.targetPort }));
    };

    socket.on('message', (message, rinfo) => {
      runtime.rxBytes += message.length;
      runtime.peers.add(rinfo.address + ':' + rinfo.port);
      runtime.conns = runtime.peers.size;
      if (config.logPayload) {
        const text = config.logHex
          ? message.subarray(0, 48).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim()
          : message.subarray(0, 64).toString('utf8').replace(/[^\x20-\x7e\r\n]/g, '.');
        this.log('udp-client', 'info', 'RX ' + rinfo.address + ':' + rinfo.port + ' · ' + message.length + ' B · ' + text);
      }
      this.pushStateSoon();
    });
    socket.on('error', err => this.log('udp-client', 'err', 'UDP 客户端错误：' + err.message));

    await new Promise((resolve, reject) => {
      const onError = err => { socket.off('listening', onListening); reject(err); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      /* 目标为 IPv6 时 socket 是 udp6，绑定 0.0.0.0 会直接 EINVAL。
         通配绑定跟随目标地址族，用户显式填写的具体地址保持原样。 */
      let bindAddress = config.bind;
      if (family === 'udp6' && (!bindAddress || bindAddress === '0.0.0.0')) bindAddress = '::';
      else if (family === 'udp4' && bindAddress === '::') bindAddress = '0.0.0.0';
      socket.bind(config.port || 0, bindAddress);
    });
    runtime.localPort = socket.address().port;
    runtime.link = '就绪';
    if (config.broadcast) {
      try { socket.setBroadcast(true); } catch (err) { this.log('udp-client', 'warn', '无法开启广播：' + err.message); }
    }
    this.log('udp-client', 'info', '本地端口 ' + runtime.localPort + ' → ' + config.target + ':' + config.targetPort);
    this.scheduleSender('udp-client', config, runtime, buffer => push(buffer));

    runtime.close = () => new Promise(resolve => {
      runtime.stopped = true;
      if (runtime.timer) clearInterval(runtime.timer);
      runtime.timer = null;
      try { socket.close(() => resolve()); } catch { resolve(); }
    });
    return runtime;
  }

  /* SMTP client: every send opens a fresh connection and speaks the real
     EHLO / MAIL / RCPT / DATA / QUIT dialogue. AUTH and STARTTLS are not
     implemented, so servers that require them fail with the server's own
     reply instead of pretending the mail was delivered. */
  async startSmtpClient(config) {
    const runtime = this.runtimeSkeleton({ sent: 0, link: '就绪', sending: false, lastError: '', timer: null, socket: null, stopped: false });
    const describe = () => config.target + ':' + config.targetPort;

    const sendMail = () => {
      if (runtime.stopped) return Promise.reject(new Error('SMTP 客户端已停止'));
      if (runtime.sending) return Promise.reject(new Error('上一封邮件仍在投递中'));
      let from;
      let to;
      try {
        from = normalizeMailAddress(config.from);
        to = mailRecipients(config.to);
        if (!to.length) throw new Error('请至少填写一个收件人地址');
      } catch (err) {
        return Promise.reject(err);
      }
      runtime.sending = true;
      runtime.link = '投递中';
      this.pushStateSoon();
      return new Promise((resolve, reject) => {
        let socket;
        try {
          socket = net.connect({
            host: config.target,
            port: config.targetPort,
            ...(config.bind && config.bind !== '0.0.0.0' && config.bind !== '::' ? { localAddress: config.bind } : {})
          });
        } catch (err) {
          runtime.sending = false;
          runtime.link = '就绪';
          this.pushStateSoon();
          reject(err);
          return;
        }
        runtime.socket = socket;
        let buffer = '';
        let replyLines = [];
        const replies = [];
        const waiters = [];
        let settled = false;
        let timer = null;
        const finish = (err, result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          timer = null;
          runtime.sending = false;
          runtime.link = '就绪';
          if (runtime.socket === socket) runtime.socket = null;
          for (const waiter of waiters.splice(0)) waiter({ code: -1, lines: ['连接已结束'] });
          try { socket.destroy(); } catch { }
          this.pushStateSoon();
          if (err) {
            runtime.lastError = err.message;
            this.log('smtp-client', 'err', err.message);
            reject(err);
          } else {
            runtime.lastError = '';
            resolve(result);
          }
        };
        const bump = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => finish(new Error('SMTP 响应超时（' + (config.timeout || 10000) + ' ms 无数据）')), config.timeout || 10000);
        };
        const nextReply = () => replies.length ? Promise.resolve(replies.shift()) : new Promise(res => waiters.push(res));
        const onData = chunk => {
          runtime.rxBytes += chunk.length;
          bump();
          buffer += chunk.toString('utf8');
          if (buffer.length > 65536) { finish(new Error('SMTP 响应过大')); return; }
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            let line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (!line) continue;
            if (config.logPayload) this.log('smtp-client', 'info', 'S: ' + line.slice(0, 400));
            replyLines.push(line);
            if (/^\d{3}(?: |$)/.test(line)) {
              const reply = { code: Number(line.slice(0, 3)), lines: replyLines.slice() };
              replyLines = [];
              const waiter = waiters.shift();
              if (waiter) waiter(reply);
              else replies.push(reply);
            }
          }
        };
        const command = line => {
          if (settled) return Promise.reject(new Error('SMTP 连接已结束'));
          const text = String(line).replace(/[\r\n]+/g, ' ');
          if (config.logPayload) this.log('smtp-client', 'info', 'C: ' + text.slice(0, 400));
          const raw = Buffer.from(text + '\r\n', 'utf8');
          runtime.txBytes += raw.length;
          try { socket.write(raw); } catch (err) { return Promise.reject(err); }
          bump();
          return nextReply();
        };
        const lastLine = reply => String(reply && reply.lines && reply.lines.length ? reply.lines[reply.lines.length - 1] : '无响应');
        const expect = (reply, codes, step) => {
          if (!codes.includes(reply.code)) throw new Error(step + ' 被服务器拒绝：' + lastLine(reply));
          return reply;
        };
        socket.on('data', onData);
        socket.once('error', err => finish(err));
        socket.once('close', () => { if (!settled) finish(new Error(runtime.stopped ? 'SMTP 客户端已停止' : 'SMTP 服务器关闭了连接')); });
        bump();
        (async () => {
          expect(await nextReply(), [220], '服务器问候');
          const ehlo = await command('EHLO ' + (config.clientName || 'NetDeck'));
          if (ehlo.code !== 250) {
            expect(await command('HELO ' + (config.clientName || 'NetDeck')), [250], 'HELO');
          }
          expect(await command('MAIL FROM:<' + from + '>'), [250], 'MAIL FROM');
          for (const recipient of to) {
            expect(await command('RCPT TO:<' + recipient + '>'), [250, 251], 'RCPT TO <' + recipient + '>');
          }
          expect(await command('DATA'), [354], 'DATA');
          const message = buildMailMessage(config, from, to);
          const raw = Buffer.from(message + '\r\n.\r\n', 'utf8');
          runtime.txBytes += raw.length;
          if (config.logPayload) this.log('smtp-client', 'info', 'C: [MESSAGE] ' + raw.length + ' B · ' + to.join(', '));
          socket.write(raw);
          bump();
          expect(await nextReply(), [250], '邮件投递');
          runtime.sent++;
          const summary = 'SMTP 邮件已投递 → ' + to.join(', ') + ' · ' + raw.length + ' B';
          if (config.logPayload) this.log('smtp-client', 'ok', summary);
          try { socket.write('QUIT\r\n'); } catch { }
          finish(null, { bytes: raw.length, target: describe(), recipients: to, summary });
        })().catch(err => finish(err));
      });
    };

    runtime.sendMail = sendMail;
    runtime.send = () => sendMail();
    if (config.sendInterval) {
      /* 与 scheduleSender 同口径：存量旧配置可能还带着小于 50ms 的间隔。 */
      const every = Math.max(MIN_SEND_INTERVAL_MS, Number(config.sendInterval) || MIN_SEND_INTERVAL_MS);
      runtime.timer = setInterval(() => {
        sendMail().catch(err => this.log('smtp-client', 'warn', '定时投递失败：' + (err.message || err)));
      }, every);
    }
    this.log('smtp-client', 'info', '就绪 · 目标 SMTP ' + describe() + (config.sendInterval ? ' · 每 ' + config.sendInterval + ' ms 投递一次' : ' · 手动投递'));
    runtime.close = () => new Promise(resolve => {
      runtime.stopped = true;
      if (runtime.timer) clearInterval(runtime.timer);
      runtime.timer = null;
      /* 停止服务必须中断正在投递的连接：只清定时器会让 socket 存活到超时，
         界面显示“已停止”但网络里仍有未完成的会话。 */
      if (runtime.socket) {
        try { runtime.socket.destroy(); } catch { }
        runtime.socket = null;
      }
      resolve();
    });
    return runtime;
  }

  async listen(server, config) {
    await new Promise((resolve, reject) => {
      const onError = err => { server.off('listening', onListening); reject(err); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.port, config.bind);
    });
  }

  async startTelnet(config) {
    const sockets = new Set();
    const server = net.createServer(socket => {
      const limit = safeNumber(config.maxClients, 16, 1, 256);
      if (sockets.size >= limit) {
        this.log('telnet', 'warn', '拒绝 ' + socket.remoteAddress + ' · 已连接数达到上限 ' + limit);
        try { socket.end('Too many clients, try again later.\r\n'); } catch { }
        return;
      }
      sockets.add(socket);
      runtime.sockets = sockets;
      const peer = socket.remoteAddress + ':' + socket.remotePort;
      this.log('telnet', 'ok', '客户端 ' + peer + ' 已连接');
      socket.write((config.greeting || 'NetDeck Telnet Service ready.') + '\r\n');
      socket.write('Type "help" for available commands.\r\n> ');
      let buffer = '';
      socket.on('data', chunk => {
        runtime.rxBytes += chunk.length;
        buffer += decodeTelnet(chunk);
        if (buffer.length > 8192) buffer = buffer.slice(-8192);
        let idx;
        while ((idx = buffer.search(/[\r\n]/)) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1).replace(/^\n/, '');
          const lower = line.toLowerCase();
          if (lower === 'quit' || lower === 'exit' || lower === 'logout') {
            socket.write('Bye.\r\n');
            socket.end();
            return;
          } else if (!line) {
            socket.write('> ');
          } else if (lower === 'help' || lower === '?') {
            socket.write('Commands: help, status, echo <text>, quit\r\n> ');
          } else if (lower === 'status') {
            socket.write('NetDeck Telnet service | port ' + config.port + ' | clients ' + sockets.size + '\r\n> ');
          } else if (lower.startsWith('echo ')) {
            const text = line.slice(5);
            socket.write(text + '\r\n');
            runtime.txBytes += Buffer.byteLength(text) + 2;
          } else {
            socket.write('% Unknown command. Type "help".\r\n> ');
          }
        }
      });
      socket.on('error', () => { });
      socket.on('close', () => {
        sockets.delete(socket);
        runtime.sockets = sockets;
        this.log('telnet', 'info', '客户端 ' + peer + ' 已断开');
        this.pushStateSoon();
      });
    });
    const runtime = this.runtimeSkeleton({ server });
    await this.listen(server, config);
    runtime.close = () => new Promise(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve()); });
    return runtime;
  }

  async startFtp(config) {
    ensureDir(config.root);
    const accounts = new Map();
    for (const account of config.users || []) accounts.set(account.name.toLowerCase(), account);
    if (!accounts.size && !config.anonymous) {
      this.log('ftp', 'warn', '未配置任何账号且匿名登录已关闭，服务启动后所有登录都会被拒绝。');
    }
    const sockets = new Set();
    /* PASV 监听器与数据连接都不在 sockets 里：停止服务时只销毁控制连接会留下
       监听端口和半开数据 socket，端口一直被占，下次启动只能换端口。 */
    const dataSockets = new Set();
    const pasvServers = new Set();
    const trackData = sock => {
      dataSockets.add(sock);
      sock.once('close', () => dataSockets.delete(sock));
      sock.once('error', () => dataSockets.delete(sock));
    };
    const server = net.createServer(socket => {
      const peer = socket.remoteAddress + ':' + socket.remotePort;
      if (sockets.size >= config.maxClients) {
        socket.write('421 Too many connected clients, try again later.\r\n');
        socket.end();
        this.log('ftp', 'warn', '拒绝 ' + peer + ' · 已连接数达到上限 ' + config.maxClients);
        return;
      }
      sockets.add(socket);
      runtime.sockets = sockets;
      runtime.conns = sockets.size;
      const state = { user: '', authed: false, pending: null, root: config.root, rights: { get: false, put: false, del: false, rename: false }, cwd: '', type: 'I', pasv: null, pasvSocket: null, active: null, renameFrom: null, restart: null };
      let buffer = '';
      const reply = text => { if (!socket.destroyed) socket.write(text + '\r\n'); };
      const closePasv = () => {
        if (state.pasv) { try { state.pasv.close(); } catch { } pasvServers.delete(state.pasv); state.pasv = null; }
        state.pasvWaiter = null;
        if (state.pasvSocket) { try { state.pasvSocket.destroy(); } catch { } state.pasvSocket = null; }
      };
      const getDataSocket = () => new Promise((resolve, reject) => {
        if (state.active) {
          const raw = net.connect(state.active.port, state.active.host, () => resolve(raw));
          trackData(raw);
          raw.once('error', reject);
          raw.setTimeout(10000, () => { raw.destroy(); reject(new Error('主动数据连接超时')); });
          return;
        }
        if (state.pasvSocket) {
          const ready = state.pasvSocket;
          state.pasvSocket = null;
          closePasv();
          resolve(ready);
          return;
        }
        if (!state.pasv) { reject(new Error('请先执行 PASV 或 EPSV')); return; }
        const timer = setTimeout(() => {
          state.pasvWaiter = null;
          reject(new Error('数据连接超时'));
        }, 10000);
        state.pasvWaiter = socket => { clearTimeout(timer); state.pasvWaiter = null; resolve(socket); };
      });
      /* Real clients open the data channel before sending STOR/RETR/LIST, so
         passive connections are accepted up-front and handed over later. */
      const openPasv = onReady => {
        closePasv();
        const pasv = net.createServer();
        state.pasv = pasv;
        pasvServers.add(pasv);
        pasv.on('connection', dataSocket => {
          try { pasv.close(); } catch { }
          pasvServers.delete(pasv);
          trackData(dataSocket);
          if (state.pasv === pasv) state.pasv = null;
          if (state.pasvWaiter) { const handover = state.pasvWaiter; state.pasvWaiter = null; handover(dataSocket); return; }
          if (state.pasvSocket && state.pasvSocket !== dataSocket) { try { dataSocket.destroy(); } catch { } return; }
          state.pasvSocket = dataSocket;
        });
        pasv.once('error', err => { this.log('ftp', 'warn', 'PASV 失败：' + err.message); closePasv(); reply('425 ' + err.message); });
        pasv.listen(0, config.bind, () => onReady(pasv.address().port));
      };
      const withData = async (mode, writer) => {
        let dataSocket;
        try { dataSocket = await getDataSocket(); } catch (err) { reply('425 ' + err.message); return; }
        reply('150 Opening ' + mode + ' data connection.');
        dataSocket.on('error', err => this.log('ftp', 'warn', '数据连接异常：' + err.message));
        try { await writer(dataSocket); } catch (err) {
          reply('426 ' + (err.message || 'Transfer aborted'));
          dataSocket.destroy();
          return;
        }
        if (!dataSocket.destroyed) dataSocket.end();
        reply('226 Transfer complete.');
      };
      const resolve = arg => safePath(state.root, state.cwd, arg);
      const permit = (command, key) => {
        if (!state.authed) { reply('530 Please login with USER and PASS.'); return false; }
        if (key && !state.rights[key]) { reply('550 Permission denied for user ' + state.user + ': ' + command + '.'); return false; }
        if (key === 'put' && !config.allowWrite) { reply('550 Write access is disabled for this service.'); return false; }
        if (key === 'del' && !config.allowDelete) { reply('550 Delete access is disabled for this service.'); return false; }
        return true;
      };
      const sendListing = async (dataSocket, namesOnly) => {
        if (!config.listing) throw new Error('目录列表功能已关闭');
        const target = state.cwd || '.';
        const full = path.resolve(state.root, target);
        if (!fs.existsSync(full)) throw new Error('目录不存在');
        const entries = listDirectory(full);
        const lines = entries.map(e => namesOnly ? e.name : e.line).join('\r\n') + '\r\n';
        dataSocket.write(lines);
        runtime.txBytes += Buffer.byteLength(lines);
      };

      socket.setTimeout(0);
      reply('220-NetDeck FTP test service ready.\r\n User accounts are managed in the FTP service settings.\r\n220 Connected.');
      this.pushStateSoon();
      socket.on('data', chunk => {
        runtime.rxBytes += chunk.length;
        buffer += chunk.toString('utf8');
        if (buffer.length > 16384) { reply('500 Line too long.'); buffer = ''; return; }
        let idx;
        while ((idx = buffer.indexOf('\r\n')) >= 0 || (idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + (buffer[idx] === '\r' ? 2 : 1));
          handle(line).catch(err => { this.log('ftp', 'err', err.message); reply('451 ' + err.message); });
        }
      });
      socket.on('error', () => { });
      socket.on('close', () => {
        closePasv();
        sockets.delete(socket);
        runtime.sockets = sockets;
        runtime.conns = sockets.size;
        this.log('ftp', 'info', '客户端 ' + peer + ' 已断开');
        this.pushStateSoon();
      });

      const handle = async line => {
        const space = line.indexOf(' ');
        const command = (space < 0 ? line : line.slice(0, space)).toUpperCase();
        const arg = space < 0 ? '' : line.slice(space + 1).trim();
        if (command === 'USER') {
          const name = String(arg || 'anonymous').trim();
          const lower = name.toLowerCase();
          state.pending = null;
          state.authed = false;
          if (lower === 'anonymous' || lower === 'ftp') {
            if (!config.anonymous) { reply('530 Anonymous login is disabled. Use a configured account.'); return; }
            state.pending = { anonymous: true, name: lower };
            reply('331 Please specify the password.');
            return;
          }
          const account = accounts.get(lower);
          if (!account) {
            this.log('ftp', 'warn', `未知账号 “${name}” 尝试登录 · ${peer}`);
            reply('530 User name not configured on this server.');
            return;
          }
          state.pending = { account };
          reply('331 Password required for ' + account.name + '.');
          return;
        }
        if (command === 'PASS') {
          const pending = state.pending;
          state.pending = null;
          if (!pending) { reply('503 Login with USER first.'); return; }
          if (pending.anonymous) {
            state.user = pending.name;
            state.root = config.root;
            state.rights = { get: true, put: false, del: false, rename: false };
            state.cwd = '';
            state.authed = true;
            ensureDir(state.root);
            reply('230 Login successful. Anonymous access is read-only.');
            this.log('ftp', 'ok', '匿名登录 ' + peer + ' · 只读');
            this.emitState();
            return;
          }
          const account = pending.account;
          /* 界面上新增账号时留空密码会被当成“沿用旧密码”，没有旧密码就留下空口令，
             客户端送一个空 PASS 就能登进来，等于给自己开了后门。 */
          if (!String(account.password || '')) {
            this.log('ftp', 'warn', '账号 ' + account.name + ' 未设置密码，已拒绝登录 · ' + peer);
            reply('530 This account has no password configured yet.');
            return;
          }
          if (arg !== String(account.password || '')) {
            this.log('ftp', 'warn', '账号 ' + account.name + ' 密码错误 · ' + peer);
            reply('530 Login incorrect.');
            return;
          }
          const sub = path.posix.join(config.perUserDir ? account.name : '', account.dir || '');
          const rootBase = path.resolve(config.root);
          const wantedRoot = sub ? path.resolve(rootBase, sub) : rootBase;
          /* 账号目录来自配置，必须仍落在服务根目录内；越界时回退到根目录，
             防止 FTP 客户端借个人目录跳出共享范围。 */
          const inside = wantedRoot === rootBase || wantedRoot.startsWith(rootBase + path.sep);
          state.user = account.name;
          state.root = inside ? wantedRoot : rootBase;
          if (!inside) this.log('ftp', 'warn', '账号 ' + account.name + ' 的个人目录超出服务根目录，已回退到根目录 · ' + peer);
          state.rights = { ...account.rights };
          state.cwd = '';
          state.authed = true;
          ensureDir(state.root);
          const rights = FTP_RIGHTS.filter(key => state.rights[key]).join('/') || '无';
          reply('230 Logged in as ' + account.name + '.');
          this.log('ftp', 'ok', '登录成功：' + account.name + ' · ' + peer + ' · 权限 ' + rights + ' · 目录 ' + state.root);
          this.emitState();
          return;
        }
        if (command === 'AUTH') { reply('530 TLS not supported; this is a local test server.'); return; }
        if (!state.authed) { reply('530 Please login with USER and PASS.'); return; }
        switch (command) {
          case 'QUIT': reply('221 Goodbye.'); socket.end(); return;
          case 'NOOP': reply('200 NOOP ok.'); return;
          case 'SYST': reply('215 UNIX Type: L8'); return;
          case 'FEAT': socket.write('211-Features:\r\n UTF8\r\n PASV\r\n EPSV\r\n SIZE\r\n MDTM\r\n REST STREAM\r\n211 End\r\n'); return;
          case 'OPTS': reply('200 Option accepted.'); return;
          case 'PWD': case 'XPWD': reply('257 "' + (state.cwd ? '/' + state.cwd : '/') + '" is the current directory.'); return;
          case 'CWD': case 'XCWD': {
            const resolved = resolve(arg || '/');
            if (!fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isDirectory()) { reply('550 Directory not found.'); return; }
            state.cwd = resolved.cwd;
            reply('250 Directory changed to /' + state.cwd);
            return;
          }
          case 'CDUP': {
            const parent = path.posix.dirname(state.cwd || '.');
            state.cwd = parent === '.' || parent === '/' ? '' : parent;
            reply('250 Directory changed to /' + state.cwd);
            return;
          }
          case 'TYPE': state.type = String(arg || 'I').toUpperCase()[0] || 'I'; reply('200 Type set to ' + state.type + '.'); return;
          case 'MODE': reply('200 Mode set to S.'); return;
          case 'STRU': reply('200 Structure set to F.'); return;
          case 'PASV': {
            /* 227 carries a dotted IPv4 address; IPv6 clients must use EPSV. */
            if (socket.localAddress && socket.localAddress.includes(':')) {
              reply('522 PASV is IPv4 only, use EPSV.');
              return;
            }
            openPasv(port => {
              let host = socket.localAddress || '127.0.0.1';
              if (host.includes(':') || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) host = '127.0.0.1';
              reply('227 Entering Passive Mode (' + host.split('.').join(',') + ',' + (port >> 8) + ',' + (port & 255) + ').');
            });
            return;
          }
          case 'EPSV': {
            openPasv(port => reply('229 Entering Extended Passive Mode (|||' + port + '|)'));
            return;
          }
          case 'PORT': {
            const parts = arg.split(',').map(Number);
            if (parts.length !== 6 || parts.some(x => !Number.isInteger(x) || x < 0 || x > 255)) { reply('501 Invalid PORT.'); return; }
            const host = parts.slice(0, 4).join('.');
            const dataPort = parts[4] * 256 + parts[5];
            /* 主动模式的连接目标必须就是控制连接对端，否则服务端会被
               当成 FTP bounce 反射器去连接任意内网地址/端口。 */
            const peerHost = String(socket.remoteAddress || '').replace(/^::ffff:/i, '').toLowerCase();
            if (!dataPort || dataPort > 65535 || host.toLowerCase() !== peerHost) {
              reply('501 Active mode address does not match control connection.');
              return;
            }
            state.active = { host, port: dataPort };
            reply('200 Active mode accepted.');
            return;
          }
          case 'EPRT': {
            const m = arg.match(/^\|([^|]+)\|([^|]*)\|([^|]+)\|/);
            if (!m) { reply('501 Invalid EPRT.'); return; }
            const host = String(m[2] || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
            const dataPort = Number(m[3]);
            const peerHost = String(socket.remoteAddress || '').replace(/^::ffff:/i, '');
            if (!Number.isInteger(dataPort) || dataPort < 1 || dataPort > 65535 || host.toLowerCase() !== peerHost.toLowerCase()) {
              reply('501 Active mode address does not match control connection.');
              return;
            }
            state.active = { host, port: dataPort };
            reply('200 Active mode accepted.');
            return;
          }
          case 'LIST': case 'NLST': {
            if (!permit(command, 'get')) return;
            const namesOnly = command === 'NLST';
            const dir = arg && !arg.startsWith('-') ? resolve(arg) : null;
            if (dir && (!fs.existsSync(dir.full) || !fs.statSync(dir.full).isDirectory())) { reply('550 Directory not found.'); return; }
            const oldCwd = state.cwd;
            if (dir) state.cwd = dir.cwd;
            await withData(command, dataSocket => sendListing(dataSocket, namesOnly));
            state.cwd = oldCwd;
            return;
          }
          case 'RETR': {
            if (!permit(command, 'get')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full) || !fs.statSync(target.full).isFile()) { reply('550 File not found.'); return; }
            const total = fs.statSync(target.full).size;
            const from = Number.isInteger(state.restart) && state.restart > 0 ? state.restart : 0;
            state.restart = null;
            if (from > total) { reply('550 Restart position is beyond end of file.'); return; }
            await withData('BINARY', dataSocket => new Promise((resolveTransfer, rejectTransfer) => {
              const stream = fs.createReadStream(target.full, {
                flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0), start: from, autoClose: true
              });
              stream.on('error', rejectTransfer);
              stream.on('data', chunk => { runtime.txBytes += chunk.length; });
              stream.on('end', resolveTransfer);
              stream.pipe(dataSocket);
            }));
            this.log('ftp', 'info', 'RETR /' + target.cwd + ' · ' + bytes(total - from) +
              (from ? ' · 从 ' + bytes(from) + ' 处续传' : ''));
            return;
          }
          case 'STOR': case 'APPE': {
            if (!permit(command, 'put')) return;
            /* 上传方向的续传要按偏移落盘，本服务只实现了下载续传。上传前收到 REST
               必须直接拒绝：若照样收下再按 'w' 打开，已有内容会被截断成空文件。 */
            if (Number.isInteger(state.restart)) {
              state.restart = null;
              reply('502 Restart is only supported for RETR; send the whole file.');
              return;
            }
            const target = resolve(arg);
            ensureDir(path.dirname(target.full));
            await withData('BINARY', dataSocket => new Promise((resolveTransfer, rejectTransfer) => {
              const flags = command === 'APPE'
                ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
                : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC;
              const stream = fs.createWriteStream(target.full, { flags: flags | (fs.constants.O_NOFOLLOW || 0), autoClose: true });
              stream.on('error', rejectTransfer);
              dataSocket.on('data', chunk => { runtime.rxBytes += chunk.length; });
              dataSocket.on('end', () => { stream.end(); });
              stream.on('finish', resolveTransfer);
              dataSocket.on('error', rejectTransfer);
              dataSocket.pipe(stream);
            }));
            this.log('ftp', 'ok', command + ' /' + target.cwd + ' · 完成');
            return;
          }
          case 'DELE': {
            if (!permit(command, 'del')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full)) { reply('550 File not found.'); return; }
            fs.unlinkSync(target.full);
            reply('250 File deleted.');
            this.log('ftp', 'warn', 'DELE /' + target.cwd);
            return;
          }
          case 'SIZE': {
            if (!permit(command, 'get')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full) || !fs.statSync(target.full).isFile()) { reply('550 File not found.'); return; }
            reply('213 ' + fs.statSync(target.full).size);
            return;
          }
          case 'MDTM': {
            if (!permit(command, 'get')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full)) { reply('550 File not found.'); return; }
            reply('213 ' + fs.statSync(target.full).mtime.toISOString().replace(/[-:T]/g, '').slice(0, 14));
            return;
          }
          case 'MKD': case 'XMKD': {
            if (!permit(command, 'put')) return;
            const target = resolve(arg);
            ensureDir(target.full);
            reply('257 "' + '/' + target.cwd + '" created.');
            return;
          }
          case 'RMD': case 'XRMD': {
            if (!permit(command, 'del')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full)) { reply('550 Directory not found.'); return; }
            fs.rmdirSync(target.full);
            reply('250 Directory removed.');
            return;
          }
          case 'RNFR': {
            if (!permit(command, 'rename')) return;
            const target = resolve(arg);
            if (!fs.existsSync(target.full)) { reply('550 File not found.'); return; }
            state.renameFrom = target.full;
            reply('350 Ready for RNTO.');
            return;
          }
          case 'RNTO': {
            if (!permit(command, 'rename')) return;
            if (!state.renameFrom) { reply('503 RNFR required first.'); return; }
            const target = resolve(arg);
            ensureDir(path.dirname(target.full));
            fs.renameSync(state.renameFrom, target.full);
            state.renameFrom = null;
            reply('250 Rename successful.');
            return;
          }
          case 'REST': {
            /* FEAT 里声明了 REST STREAM，就得真的按偏移续传：只回 350 而不记录偏移，
               curl -C - / WinSCP 会以为服务端从中间接着发，实际拿到的是整份新数据，
               续传后的本地文件开头被覆盖成另一份内容。 */
            const offset = Number(arg);
            if (!Number.isInteger(offset) || offset < 0) { reply('501 Syntax error.'); return; }
            if (state.type !== 'I') { reply('502 Restart requires binary (TYPE I).'); return; }
            state.restart = offset;
            reply('350 Restart position accepted (' + offset + ').');
            return;
          }
          case 'STAT': reply('211-NetDeck FTP service status OK.\r\n User: ' + state.user + '\r\n CWD: /' + state.cwd + '\r\n211 End.'); return;
          case 'ABOR': closePasv(); reply('226 Abort successful.'); return;
          default: reply('502 Command not implemented.');
        }
      }
    });
    const runtime = this.runtimeSkeleton({ server });
    await this.listen(server, config);
    this.log('ftp', 'info', '根目录：' + config.root + ' · 账号 ' + Array.from(accounts.keys()).join('、') + (config.anonymous ? ' · 匿名(只读)已启用' : ' · 匿名已禁用') + (config.perUserDir ? ' · 每账号独立目录' : ' · 所有账号共享目录'));
    runtime.close = () => new Promise(resolve => {
      /* 控制连接、PASV 监听器、数据连接都要收：漏掉后两者时停止服务不彻底，
         端口与 fd 一直留在主进程里。 */
      for (const s of sockets) { try { s.destroy(); } catch { } }
      for (const p of pasvServers) { try { p.close(); } catch { } }
      for (const d of dataSockets) { try { d.destroy(); } catch { } }
      pasvServers.clear();
      dataSockets.clear();
      server.close(() => resolve());
    });
    return runtime;
  }

  async startTftp(config) {
    ensureDir(config.root);
    const blockSize = safeNumber(config.blockSize, 512, 8, 1468);
    const transfers = new Set();
    const socketType = udpSocketType(config.bind);
    const socket = dgram.createSocket(socketType);
    const runtime = this.runtimeSkeleton({ socket, conns: 0 });
    let stopping = false;
    const makeTransfer = () => new Promise((resolve, reject) => {
      const transfer = dgram.createSocket(socketType);
      transfers.add(transfer);
      transfer.once('error', err => { transfers.delete(transfer); try { transfer.close(); } catch { } reject(err); });
      transfer.bind(0, config.bind, () => resolve(transfer));
    });
    const endTransfer = transfer => { transfers.delete(transfer); try { transfer.close(); } catch { } };
    const sendError = (target, code, text, rinfo) => new Promise(resolve => {
      const body = Buffer.from(String(text || 'TFTP error'), 'utf8');
      const packet = Buffer.alloc(4 + body.length + 1);
      packet.writeUInt16BE(5, 0);
      packet.writeUInt16BE(code & 0xffff, 2);
      body.copy(packet, 4);
      try { target.send(packet, rinfo.port, rinfo.address, () => resolve()); } catch { resolve(); }
    });
    const waitFor = (transfer, rinfo, timeoutMs, expectBlock) => new Promise(resolve => {
      let timer = null;
      const onMessage = (message, from) => {
        if (from.address !== rinfo.address || from.port !== rinfo.port) return;
        /* expectBlock：只认这一块的回显。客户端超时重传的旧 ACK 若被接受，
           后面的块会整体错位，文件坏了日志还写“已完成”。 */
        if (expectBlock != null &&
          (message.length < 4 || message.readUInt16BE(0) !== 4 || message.readUInt16BE(2) !== expectBlock)) return;
        cleanup(); resolve(message);
      };
      const cleanup = () => { clearTimeout(timer); transfer.off('message', onMessage); };
      timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
      transfer.on('message', onMessage);
    });
    const transferFile = async (op, filename, mode, options, rinfo) => {
      let target;
      try { target = safePath(config.root, '', filename); }
      catch (err) { this.log('tftp', 'warn', err.message); await sendError(socket, 2, err.message, rinfo); return; }
      if (op === 1) {
        if (!fs.existsSync(target.full) || !fs.statSync(target.full).isFile()) {
          this.log('tftp', 'warn', 'RRQ 文件不存在：' + filename);
          await sendError(socket, 1, 'File not found: ' + filename, rinfo);
          return;
        }
        let fileSize = 0;
        let fd = null;
        try {
          fileSize = fs.statSync(target.full).size;
          /* 整文件 readFileSync 会把镜像（交换机固件动辄上百 MB）一次性读进主进程，
             TFTP 本来就是一块一块发的，改成按块位读取，内存只占一个块。 */
          fd = fs.openSync(target.full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        } catch (err) {
          if (fd != null) { try { fs.closeSync(fd); } catch { } }
          this.log('tftp', 'warn', 'RRQ 读取失败：' + filename + ' · ' + err.message);
          await sendError(socket, 2, 'Cannot read file: ' + filename, rinfo);
          return;
        }
        const transfer = await makeTransfer();
        runtime.conns++;
        const size = options.blksize ? safeNumber(options.blksize, blockSize, 8, 1468) : blockSize;
        /* 块号是 16 位的，RFC1350 要求超过 65535 就回绕；偏移必须单独累加。
           早先按 block 算偏移并在 65535 处 break，512 字节块下 32MB 以上的镜像会被
           静默截断，而日志照样打“已完成”。 */
        const readBuf = Buffer.alloc(size);
        let offset = 0;
        let block = 1;
        const sendBlock = async () => {
          const got = fs.readSync(fd, readBuf, 0, size, offset);
          const chunk = got === size ? readBuf : readBuf.subarray(0, got);
          const packet = Buffer.alloc(4 + chunk.length);
          packet.writeUInt16BE(3, 0); packet.writeUInt16BE(block & 0xffff, 2);
          chunk.copy(packet, 4);
          const want = block & 0xffff;
          let ack = null;
          for (let attempt = 0; attempt < 5 && !ack; attempt++) {
            await new Promise(resolve => transfer.send(packet, rinfo.port, rinfo.address, () => resolve()));
            ack = await waitFor(transfer, rinfo, 1200, want);
          }
          if (!ack) throw new Error('TFTP ACK 超时');
          runtime.txBytes += chunk.length;
          offset += chunk.length;
          block = (block + 1) & 0xffff;
          return chunk.length === size;
        };
        try {
          if (options.blksize || options.tsize || options.timeout) {
            let oack = Buffer.from([0, 6]);
            if (options.blksize) oack = Buffer.concat([oack, Buffer.from('blksize\0' + size + '\0')]);
            if (options.timeout) oack = Buffer.concat([oack, Buffer.from('timeout\0' + safeNumber(options.timeout, 1, 1, 10) + '\0')]);
            if (options.tsize) oack = Buffer.concat([oack, Buffer.from('tsize\0' + fileSize + '\0')]);
            await new Promise(resolve => transfer.send(oack, rinfo.port, rinfo.address, () => resolve()));
            const ack0 = await waitFor(transfer, rinfo, 1500, 0);
            if (!ack0) throw new Error('TFTP OACK 未确认');
          }
          while (await sendBlock()) { /* 直到出现短包 */ }
          this.log('tftp', 'ok', 'RRQ ' + filename + ' · ' + bytes(fileSize) + ' · 已完成');
        } catch (err) { this.log('tftp', 'err', 'RRQ 失败：' + err.message); }
        finally {
          try { fs.closeSync(fd); } catch { }
          endTransfer(transfer); runtime.conns--; this.emitState();
        }
        return;
      }
      if (config.readOnly) {
        this.log('tftp', 'warn', 'WRQ 被拒绝：服务为只读模式');
        await sendError(socket, 2, 'Server is read-only', rinfo);
        return;
      }
      const transfer = await makeTransfer();
      runtime.conns++;
      let stream = null;
      let streamError = null;
      let tempFile = null;
      try {
        ensureDir(path.dirname(target.full));
        tempFile = path.join(path.dirname(target.full), '.' + path.basename(target.full) + '.' +
          process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.part');
        stream = fs.createWriteStream(tempFile, { flags: 'wx' });
        stream.on('error', err => { streamError = err; });
        const size = options.blksize ? safeNumber(options.blksize, blockSize, 8, 1468) : blockSize;
        if (options.blksize || options.timeout) {
          let oack = Buffer.from([0, 6]);
          if (options.blksize) oack = Buffer.concat([oack, Buffer.from('blksize\0' + size + '\0')]);
          if (options.timeout) oack = Buffer.concat([oack, Buffer.from('timeout\0' + safeNumber(options.timeout, 1, 1, 10) + '\0')]);
          await new Promise(resolve => transfer.send(oack, rinfo.port, rinfo.address, () => resolve()));
        } else {
          const ack0 = Buffer.from([0, 4, 0, 0]);
          await new Promise(resolve => transfer.send(ack0, rinfo.port, rinfo.address, () => resolve()));
        }
        let expected = 1;
        let total = 0;
        while (true) {
          const packet = await waitFor(transfer, rinfo, 5000);
          if (stopping) throw new Error('TFTP 服务已停止');
          if (streamError) throw streamError;
          if (!packet) throw new Error('等待数据超时');
          if (packet.readUInt16BE(0) === 5) throw new Error('客户端中止传输');
          if (packet.readUInt16BE(0) !== 3) continue;
          const block = packet.readUInt16BE(2);
          if (block === expected) {
            const chunk = packet.subarray(4);
            await new Promise((resolve, reject) => {
              stream.write(chunk, err => err ? reject(err) : resolve());
            });
            total += chunk.length;
            runtime.rxBytes += chunk.length;
            const ack = Buffer.from([0, 4, (block >> 8) & 255, block & 255]);
            await new Promise(resolve => transfer.send(ack, rinfo.port, rinfo.address, () => resolve()));
            expected = (expected + 1) & 0xffff;
            if (chunk.length < size) break;
          } else if (block === ((expected - 1) & 0xffff)) {
            const ack = Buffer.from([0, 4, (block >> 8) & 255, block & 255]);
            await new Promise(resolve => transfer.send(ack, rinfo.port, rinfo.address, () => resolve()));
          }
        }
        await new Promise((resolve, reject) => {
          stream.once('error', reject);
          stream.once('finish', resolve);
          stream.end();
        });
        if (stopping) throw new Error('TFTP 服务已停止');
        fs.renameSync(tempFile, target.full);
        tempFile = null;
        this.log('tftp', 'ok', 'WRQ ' + filename + ' · ' + bytes(total) + ' · 已保存');
      } catch (err) {
        /* 写流错误若不处理会变成未捕获异常直接结束主进程。
           失败时删除半成品，避免把不完整文件留在共享目录。 */
        if (stream) { try { stream.destroy(); } catch { } }
        if (tempFile) { try { fs.unlinkSync(tempFile); } catch { } }
        this.log('tftp', 'err', 'WRQ 失败：' + err.message);
        await sendError(transfer, 2, err.message, rinfo);
      } finally {
        endTransfer(transfer); runtime.conns--; this.emitState();
      }
    };

    socket.on('message', (message, rinfo) => {
      if (message.length < 4) return;
      const op = message.readUInt16BE(0);
      if (op !== 1 && op !== 2) return;
      const parts = [];
      let start = 2;
      for (let i = 2; i < message.length; i++) {
        if (message[i] === 0) { parts.push(message.subarray(start, i).toString('utf8')); start = i + 1; }
      }
      const filename = parts[0] || '';
      const mode = (parts[1] || 'octet').toLowerCase();
      const options = {};
      for (let i = 2; i + 1 < parts.length; i += 2) {
        options[parts[i].toLowerCase()] = parts[i + 1].toLowerCase();
      }
      if (!filename) return;
      transferFile(op, filename, mode, options, rinfo).catch(err => this.log('tftp', 'err', err.message));
    });
    socket.on('error', err => this.log('tftp', 'err', 'TFTP 服务错误：' + err.message));
    await new Promise((resolve, reject) => {
      const onError = err => { socket.off('listening', onListening); reject(err); };
      const onListening = () => { socket.off('error', onError); resolve(); };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(config.port, config.bind);
    });
    this.log('tftp', 'info', '根目录：' + config.root + ' · 块大小 ' + blockSize + ' B');
    runtime.close = () => new Promise(resolve => {
      stopping = true;
      for (const t of transfers) { try { t.close(); } catch { } }
      try { socket.close(() => resolve()); } catch { resolve(); }
    });
    return runtime;
  }

  async startDhcp(config) {
    const runtime = await launchDhcp({
      config,
      log: (level, text) => this.log('dhcp', level, text),
      onChange: () => this.emitState(),
      loadLeases: () => this.store.get('dhcpLeases', {}),
      saveLeases: leases => {
        this.store.update(data => { data.dhcpLeases = leases; });
      }
    });
    return runtime;
  }

  /* TFTP 客户端与 SMTP 客户端一样是“启动后按需传输”：启动只建立运行态，
     真正的 RRQ/WRQ 在点击“开始传输”时发出。 */
  async startTftpClient(config) {
    const defaultDir = path.join(this.dataDir, 'service-data', 'tftp-client');
    ensureDir(defaultDir);
    const runtime = this.runtimeSkeleton({ sent: 0, link: '就绪', transferring: false, job: null, stopped: false, lastError: '' });
    const describe = () => config.target + ':' + config.targetPort;
    runtime.transfer = () => {
      if (runtime.stopped) return Promise.reject(new Error('TFTP 客户端已停止'));
      if (runtime.transferring) return Promise.reject(new Error('上一次 TFTP 传输尚未结束'));
      const current = config;
      runtime.transferring = true;
      runtime.link = '传输中';
      this.emitState();
      const job = new TftpTransfer({
        config: current,
        defaultDir,
        log: (level, text) => this.log('tftp-client', level, text)
      });
      runtime.job = job;
      return job.run().then(result => {
        if (result.direction === 'download') runtime.rxBytes += result.bytes;
        else runtime.txBytes += result.bytes;
        runtime.sent++;
        runtime.link = '就绪';
        runtime.lastError = '';
        this.log('tftp-client', 'ok', result.summary);
        return result;
      }, err => {
        runtime.link = '就绪';
        runtime.lastError = err.message || String(err);
        this.log('tftp-client', 'err', 'TFTP 传输失败：' + runtime.lastError);
        throw err;
      }).finally(() => {
        runtime.transferring = false;
        runtime.job = null;
        this.emitState();
      });
    };
    runtime.send = () => runtime.transfer();
    this.log('tftp-client', 'info', '就绪 · 服务器 ' + describe() + ' · ' +
      (config.direction === 'upload' ? '上传' : '下载') + ' ' + (config.remoteFile || '（未设置远端文件）'));
    runtime.close = () => new Promise(resolve => {
      runtime.stopped = true;
      if (runtime.job) { try { runtime.job.abort(); } catch { } }
      runtime.job = null;
      runtime.transferring = false;
      resolve();
    });
    return runtime;
  }

  /* WEB 服务即 HTTP 文件共享。启动前做三件界面拦不住的事：没有账号又关掉
     访客等于监听一个谁都进不去的端口，证书只填一半会以为自己在用 HTTPS，
     访客可写/可删则要把风险写进日志，不能只在设置页里一闪而过。 */
  async startHttpShare(config) {
    const users = Array.isArray(config.users) ? config.users : [];
    if (!config.allowGuest && !users.length) {
      throw new Error('未启用访客访问且没有任何共享账号，文件共享不会启动；请先添加账号或开启访客。');
    }
    if (config.tlsPartial) throw new Error('HTTPS 需要同时填写证书与私钥路径，不能只填一项。');
    ensureDir(config.root);
    const runtime = this.runtimeSkeleton({ server: null, conns: 0, sent: 0, uploads: 0, deletes: 0, denied: 0 });
    /* 文件共享按在途响应自己计数，骨架里的 sockets 集合永远不会被写入；留着它
       会让统计优先读 sockets.size，会话数就一直是 0。 */
    runtime.sockets = null;
    const share = createHttpShare({
      config,
      dataDir: this.dataDir,
      runtime,
      log: (level, text) => this.log('web', level, text)
    });
    runtime.server = share.server;
    await this.listen(share.server, config);
    const guest = config.guestRights || {};
    if (config.allowGuest && config.allowWrite && guest.put) {
      this.log('web', 'warn', '访客可写入共享目录：任何能连到该端口的设备都能上传文件，建议只保留读取。');
    }
    if (config.allowGuest && config.allowDelete && guest.del) {
      this.log('web', 'warn', '访客可删除共享目录内的文件。');
    }
    if (users.length && !config.tls) {
      this.log('web', 'warn', '账号口令以明文 HTTP 传输，仅适合本机或受信局域网；需要加密请在 HTTPS 填写证书与私钥。');
    }
    if (config.deleteMode === 'trash') {
      this.log('web', 'info', '删除的文件移入本机回收目录 ' + path.join(this.dataDir, 'service-data', 'web', '.trash') + '，可在其中找回。');
    }
    runtime.close = () => new Promise(resolve => {
      try { if (share.server.closeAllConnections) share.server.closeAllConnections(); } catch { }
      share.dispose();
      share.server.close(() => resolve());
    });
    return runtime;
  }

  async startSyslog(config) {
    ensureDir(path.dirname(config.logFile));
    const runtime = this.runtimeSkeleton({ conns: 0 });
    /* “按日期分割”开关要真正生效：开启时在扩展名前插入 -YYYY-MM-DD，
       跨天自动换文件；关闭时一直写配置的原文件。 */
    const splitByDate = config.split !== false;
    let stampDay = '';
    let stampFile = config.logFile;
    const targetFile = () => {
      if (!splitByDate) return config.logFile;
      const now = new Date();
      const day = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
      if (day !== stampDay) {
        stampDay = day;
        const ext = path.extname(config.logFile);
        const base = ext ? config.logFile.slice(0, -ext.length) : config.logFile;
        stampFile = base + '-' + day + ext;
      }
      return stampFile;
    };
    const append = (text, rinfo) => {
      const line = new Date().toISOString() + ' ' + (rinfo ? rinfo.address + ':' + rinfo.port + ' ' : '') + text;
      try { fs.appendFileSync(targetFile(), line + '\n', 'utf8'); } catch { }
      this.log('syslog', 'info', text.slice(0, 500));
    };
    if (String(config.protocol).toUpperCase() === 'TCP') {
      const sockets = new Set();
      const server = net.createServer(socket => {
        sockets.add(socket); runtime.sockets = sockets; runtime.conns = sockets.size;
        let buffer = '';
        const decoder = new StringDecoder('utf8');
        socket.on('data', chunk => {
          runtime.rxBytes += chunk.length;
          buffer += decoder.write(chunk);
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (line) append(line, { address: socket.remoteAddress, port: socket.remotePort });
          }
          if (buffer.length > 64 * 1024) {
            this.log('syslog', 'warn', '客户端 ' + socket.remoteAddress + ' 发送的单行超过 64 KB，已断开');
            buffer = '';
            try { socket.destroy(); } catch { }
          }
          this.pushStateSoon();
        });
        socket.on('close', () => { sockets.delete(socket); runtime.sockets = sockets; runtime.conns = sockets.size; this.pushStateSoon(); });
        socket.on('error', () => { });
      });
      runtime.server = server;
      await this.listen(server, config);
      runtime.close = () => new Promise(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve()); });
    } else {
      const socket = dgram.createSocket(udpSocketType(config.bind));
      socket.on('message', (msg, rinfo) => {
        runtime.rxBytes += msg.length;
        append(msg.toString('utf8').trim(), rinfo);
        this.pushStateSoon();
      });
      socket.on('error', err => this.log('syslog', 'err', err.message));
      await new Promise((resolve, reject) => {
        const onError = err => { socket.off('listening', onListening); reject(err); };
        const onListening = () => { socket.off('error', onError); resolve(); };
        socket.once('error', onError); socket.once('listening', onListening);
        socket.bind(config.port, config.bind);
      });
      runtime.socket = socket;
      runtime.close = () => new Promise(resolve => { try { socket.close(() => resolve()); } catch { resolve(); } });
    }
    this.log('syslog', 'info', '日志写入：' + targetFile() + (splitByDate ? '（按日期分割）' : ''));
    return runtime;
  }

  async startSmtp(config) {
    ensureDir(path.join(this.dataDir, 'service-data', 'smtp', 'messages'));
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket); runtime.sockets = sockets; runtime.conns = sockets.size;
      const peer = socket.remoteAddress + ':' + socket.remotePort;
      const state = { mailFrom: '', rcpt: [], data: false, drop: false, size: 0, chunks: [], tail: '' };
      let buffer = '';
      /* 跨 TCP 包的多字节字符用 StringDecoder 拼接，逐 chunk toString 会把
         被截断的 UTF-8 序列解成替换符，命令与正文都会损坏。 */
      const decoder = new StringDecoder('utf8');
      const reply = text => { if (!socket.destroyed) socket.write(text + '\r\n'); };
      reply('220 ' + config.domain + ' NetDeck SMTP sink ready');
      this.log('smtp', 'ok', '客户端 ' + peer + ' 已连接');
      const finishData = () => {
        /* Strip the terminator from the complete body once, so it is also
           removed when CRLF . CRLF spans two TCP chunks. */
        const raw = state.chunks.join('').replace(/\r\n\.\r\n[\s\S]*$/, '');
        const subject = (raw.match(/^Subject:\s*(.*)$/mi) || [])[1] || '(无主题)';
        const recipients = state.rcpt.join(', ') || '—';
        const sender = state.mailFrom || '—';
        const name = 'mail-' + Date.now() + '-' + Math.floor(Math.random() * 999) + '.eml';
        let writeError = '';
        try { fs.writeFileSync(path.join(this.dataDir, 'service-data', 'smtp', 'messages', name), raw, 'utf8'); }
        catch (err) { writeError = err.message || String(err); }
        state.data = false; state.drop = false; state.chunks = []; state.tail = ''; state.rcpt = []; state.size = 0;
        if (writeError) {
          /* 落盘失败还回 250 accepted，客户端会把它当投递成功不再重发，邮件就此消失。 */
          this.log('smtp', 'err', '写收件箱失败：' + writeError + ' · 主题 “' + subject.slice(0, 120) + '”');
          reply('451 4.3.1 Unable to store message locally: ' + writeError);
          return;
        }
        this.log('smtp', 'ok', '接收邮件 · 发件人 ' + sender + ' · 收件人 ' + recipients + ' · 主题 “' + subject.slice(0, 120) + '” · ' + bytes(Buffer.byteLength(raw)));
        reply('250 2.0.0 Message accepted for delivery');
      };
      socket.on('data', chunk => {
        runtime.rxBytes += chunk.length;
        if (state.data) {
          const text = decoder.write(chunk);
          state.size += chunk.length;
          state.tail = (state.tail + text).slice(-8);
          if (state.drop) {
            /* 已经回过 552：正文剩下的部分必须继续吞到结束点，否则这些行会被当成
               命令逐条回 500，客户端等不到 DATA 的最终应答，整条会话就错乱了。 */
            if (state.tail.includes('\r\n.\r\n')) { state.data = false; state.drop = false; state.chunks = []; state.tail = ''; state.size = 0; }
            return;
          }
          if (state.size > (safeNumber(config.maxSizeMb, 10, 1, 100) * 1024 * 1024)) {
            reply('552 5.3.4 Message too big');
            state.drop = true;
            state.chunks = [];
            state.tail = '';
            return;
          }
          state.chunks.push(text);
          if (state.tail.includes('\r\n.\r\n')) finishData();
          return;
        }
        buffer += decoder.write(chunk);
        if (buffer.length > 64 * 1024) {
          reply('500 5.5.2 Line too long');
          try { socket.destroy(); } catch { }
          return;
        }
        let idx;
        while ((idx = buffer.indexOf('\r\n')) >= 0 || (idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + (buffer[idx] === '\r' ? 2 : 1));
          const space = line.indexOf(' ');
          const cmd = (space < 0 ? line : line.slice(0, space)).toUpperCase();
          const arg = space < 0 ? '' : line.slice(space + 1);
          if (cmd === 'EHLO') {
            socket.write('250-' + config.domain + ' Hello\r\n250-SIZE ' + (safeNumber(config.maxSizeMb, 10, 1, 100) * 1024 * 1024) + '\r\n250-8BITMIME\r\n250 OK\r\n');
          } else if (cmd === 'HELO') reply('250 ' + config.domain + ' Hello');
          else if (cmd === 'MAIL') { state.mailFrom = (arg.match(/<(.*)>/) || [])[1] || arg; reply('250 2.1.0 Ok'); }
          else if (cmd === 'RCPT') { state.rcpt.push((arg.match(/<(.*)>/) || [])[1] || arg); reply('250 2.1.5 Ok'); }
          else if (cmd === 'DATA') { state.data = true; state.chunks = []; state.size = 0; reply('354 End data with <CR><LF>.<CR><LF>'); }
          else if (cmd === 'RSET') { state.mailFrom = ''; state.rcpt = []; state.data = false; reply('250 2.0.0 Ok'); }
          else if (cmd === 'NOOP') reply('250 2.0.0 Ok');
          else if (cmd === 'QUIT') { reply('221 2.0.0 Bye'); socket.end(); return; }
          else if (cmd === 'STARTTLS' || cmd === 'AUTH') reply('502 5.5.1 Not supported on this local sink');
          else reply('500 5.5.2 Command unrecognized');
        }
      });
      socket.on('error', () => { });
      socket.on('close', () => { sockets.delete(socket); runtime.sockets = sockets; runtime.conns = sockets.size; this.log('smtp', 'info', '客户端 ' + peer + ' 已断开'); this.pushStateSoon(); });
    });
    const runtime = this.runtimeSkeleton({ server });
    await this.listen(server, config);
    this.log('smtp', 'info', '本地收件箱：' + path.join(this.dataDir, 'service-data', 'smtp', 'messages') + '（接收，不转发）');
    runtime.close = () => new Promise(resolve => { for (const s of sockets) { try { s.destroy(); } catch { } } server.close(() => resolve()); });
    return runtime;
  }
}

module.exports = { ServiceManager, DEFS };
