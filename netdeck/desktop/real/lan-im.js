'use strict';

/*
 * LAN instant messaging and P2P transfer.
 *
 *   discovery  UDP <port>      (default 2425)  signed broadcast/multicast HELLO, NAMECARD, BYE
 *   control    TCP <port + 1>                 signed newline-delimited JSON
 *   data       TCP <port + 2>                 encrypted OPEN handshake and framed transfer data
 *
 * Chat history is sealed with AES-256-GCM using a per-install random key kept
 * in <dataDir>/lan-im/session.key (mode 0600).
 */

const dgram = require('node:dgram');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { DeviceIdentity } = require('./lan/identity');
const { TransferManager } = require('./lan/transfer/manager');
const { APP_NAMESPACE, PROTOCOL_VERSION } = require('./lan/constants');

const DEFAULT_PORT = 2425;
const DISCOVERY_INTERVAL = 15000;
const HEARTBEAT_INTERVAL = 20000;
const HEARTBEAT_TIMEOUT = 60000;
const CONTROL_TIMEOUT = 5000;
const MAX_HISTORY = 1000;
const MAX_INLINE_IMAGE = 4 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const MULTICAST_GROUP = '224.0.0.245';
const MAX_SCAN_TARGETS = 1024;
const MAX_PEER_ADDRESSES = 64;
/* 只有这些状态才是“这一程结束了”：interrupted/paused/asked 还在重试，写进会话只会噪音。 */
const TRANSFER_NOTE_STATUS = new Set(['complete', 'cancelled', 'expired', 'failed']);
const MAX_GROUPS = 100;
const MAX_GROUP_MEMBERS = 64;
const MAX_ENDPOINTS = 64;
const MAX_DISCOVERED_CONTACTS = 512;
const MAX_CONTACTS_PER_IP = 16;
const SECURE_WINDOW_MS = 120000;
const SECURE_NONCE_TTL = 300000;
const DISCOVERY_CONTROL_TYPES = new Set(['HELLO', 'NAMECARD', 'BYE', 'PING', 'PULL']);
const CAP_REVERSE_QUEUE = 2;
const PULL_MIN_INTERVAL = 3000;

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out * 256) + n;
  }
  return out >>> 0;
}

function intToIPv4(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function localIPv4s(includeLoopback) {
  const interfaces = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      const family = typeof iface.family === 'string' ? iface.family : 'IPv4';
      if (family !== 'IPv4') continue;
      if (iface.internal && !includeLoopback) continue;
      out.push({ name, address: iface.address, netmask: iface.netmask });
    }
  }
  return out;
}

function primaryIPv4(preferred) {
  if (net.isIPv4(String(preferred || ''))) return String(preferred);
  const list = localIPv4s(false);
  return list.length > 0 ? list[0].address : '127.0.0.1';
}

function isLocalAddress(ip) {
  return localIPv4s(false).some(item => item.address === ip);
}

function isLoopback(ip) {
  return /^127\./.test(String(ip || ''));
}

function normalizePeerIP(value) {
  const text = String(value || '');
  return text.startsWith('::ffff:') ? text.slice(7) : text;
}

/* 控制连接的真实来源优先于报文自称的 from_ip；仅本机回环测试保留原名片 IP。 */
function effectivePeerIP(claimed, remote) {
  const source = normalizePeerIP(remote);
  const self = String(claimed || '');
  if (!net.isIPv4(self)) return source;
  if (self === source) return source;
  /* 回环来源不可能是远端伪造：允许本机/回环对端声明自己的地址，
     与 UDP 发现口径一致，避免同一对端被拆成两个联系人。 */
  if (isLoopback(source) && (isLocalAddress(self) || isLoopback(self))) return self;
  return source;
}

/* 把底层 socket 错误翻译成用户能据此排查的原因，避免一律显示“对方离线”。 */
function describeControlError(err) {
  const code = err && err.code;
  switch (code) {
    case 'ECONNREFUSED': return '对方控制端口未监听（服务未启动或端口不一致）';
    case 'EHOSTUNREACH': return '主机不可达（检查 IP 与路由）';
    case 'ENETUNREACH': return '网络不可达（检查本机网络）';
    case 'ETIMEDOUT': return '连接超时（对方可能被防火墙拦截入站 TCP）';
    case 'ECONNRESET': return '连接被对端重置（可能是防火墙或安全软件拦截）';
    case 'EACCES': return '没有权限建立连接（安全软件拦截）';
    default: return '控制通道不可达' + (code ? '（' + code + '）' : '');
  }
}

function hostName() {
  try {
    return os.hostname() || 'NetDeck-User';
  } catch {
    return 'NetDeck-User';
  }
}

function stamp() {
  return Date.now();
}

function newId(bytes) {
  return crypto.randomBytes(bytes || 10).toString('hex');
}

function cleanGroupName(value) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, ' ').slice(0, 24);
}

/* 备注是本机私有字段：只有界面能改，对端名片里的 username 永远不能覆盖它。 */
const MAX_REMARK_LENGTH = 24;
function cleanRemark(value) {
  return String(value == null ? '' : value).trim().replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').slice(0, MAX_REMARK_LENGTH);
}

/* 头像只接受内置样式编号或压缩后的小图 data URL：名片要在界面与持久化文件里
   反复读写，放开任意字符串会把配置文件撑成图片仓库。 */
const AVATAR_DATA_MAX = 120000;
function cleanAvatar(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  if (/^preset:[0-7]$/.test(text)) return text;
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(text)) {
    if (text.length > AVATAR_DATA_MAX) throw new Error('头像图片过大，请换一张更小的图片');
    return text;
  }
  throw new Error('头像只能是内置样式或 PNG/JPEG/WebP 图片');
}
function safeAvatar(value) {
  try { return cleanAvatar(value); } catch { return ''; }
}

/* 会话笔记里的大小展示：与界面同款四位数以内可读格式。 */
function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return value + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return (size >= 10 ? Math.round(size) : Math.round(size * 10) / 10) + ' ' + units[index];
}

/* 传输卡片落进聊天记录时只保留展示与跳转需要的字段：任务对象里有 peer、files 这类
   大结构，直接塞进 messages.json 会把聊天历史变成传输仓库。 */
function cleanTransferNote(value) {
  if (!value || typeof value !== 'object') return null;
  const transferId = String(value.transferId || '').trim().slice(0, 64);
  if (!transferId) return null;
  const note = {
    transferId,
    direction: value.direction === 'receive' ? 'receive' : 'send',
    type: value.type === 'receive' ? 'receive' : 'send',
    fileName: String(value.fileName == null ? '' : value.fileName).replace(/[\u0000-\u001f\u007f/\\]/g, '').trim().slice(0, 180),
    isFolder: value.isFolder === true,
    fileCount: Math.max(0, Math.min(1000000, Number(value.fileCount) || 0)),
    totalSize: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Number(value.totalSize) || 0)),
    status: String(value.status || 'complete').trim().slice(0, 24) || 'complete',
    error: String(value.error == null ? '' : value.error).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160),
    contactIP: net.isIPv4(String(value.contactIP)) ? String(value.contactIP) : '',
    peerName: String(value.peerName == null ? '' : value.peerName).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64),
    peerFingerprint: cleanFingerprint(value.peerFingerprint),
    sourcePath: String(value.sourcePath || '').slice(0, 512),
    savedPath: String(value.savedPath || '').slice(0, 512),
    updatedAt: Number(value.updatedAt) || 0
  };
  return note;
}

function cleanFingerprint(value) {
  const text = String(value || '').toUpperCase();
  return /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(text) ? text : '';
}

function atomicWrite(filePath, data, mode) {
  const tmp = filePath + '.' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, data, mode ? { mode } : undefined);
  fs.renameSync(tmp, filePath);
}

class LanIM extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    const baseDir = opts.dataDir || path.join(os.homedir(), '.netdeck');
    this.dataDir = path.join(baseDir, 'lan-im');
    this.configFile = path.join(this.dataDir, 'config.json');
    this.contactsFile = path.join(this.dataDir, 'devices.json');
    this.deletedContactsFile = path.join(this.dataDir, 'deleted-devices.json');
    this.messagesFile = path.join(this.dataDir, 'messages.dat');
    this.collaborationFile = path.join(this.dataDir, 'collaboration.dat');
    this.keyFile = path.join(this.dataDir, 'session.key');
    this.inboxDir = path.join(this.dataDir, 'inbox');
    this.getStack = typeof opts.getStack === 'function' ? opts.getStack : () => 'v4';
    this.readClipboard = typeof opts.readClipboard === 'function' ? opts.readClipboard : null;
    this.writeClipboard = typeof opts.writeClipboard === 'function' ? opts.writeClipboard : null;

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.inboxDir, { recursive: true });

    /* 密钥/记录异常先攒起来：构造函数阶段还没有事件监听者，等 start() 时再提示。 */
    this.pendingNotices = [];
    this.historyLocked = false;
    this.keyPersisted = true;
    this.key = this.loadKey();
    this.seenNonces = new Map();
    this.securityCounts = Object.create(null);
    this.lastNoncePrune = 0;
    this.config = this.loadConfig();
    try {
      const saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      if (!/^[a-f0-9]{32}$/.test(String(saved && saved.deviceId || ''))) this.saveConfig();
    } catch { }
    this.identity = new DeviceIdentity(this.dataDir, this.config);
    this.deletedContacts = this.loadDeletedContacts();
    this.contacts = this.loadContacts();
    if (this.contactsCoalesced) this.saveContacts();
    this.messages = this.loadMessages();
    this.collaboration = this.loadCollaboration();
    this.pendingClipboard = new Map();
    this.on('message', message => this.updateGroupDelivery(message));
    this.mergeContactMessages();
    this.running = false;
    this.discoverySocket = null;
    this.controlServer = null;
    this.controlSockets = new Set();
    this.dataServer = null;
    this.dataSockets = new Set();
    this.discoveryTimer = null;
    this.heartbeatTimer = null;
    this.scan = null;
    this.controlAcks = new WeakMap();
    this.recentIncoming = new Map();
    this.peerSeen = new Map();
    this.contactSaveTimer = null;
    this.flushing = new Set();
    /* 正在写出的消息 id：普通连接与反向取队列可能同时发生，必须去重。 */
    this.inflight = new Set();
    this.pullRequests = new Map();
    this.pullServed = new Map();
    this.lastStateEmit = 0;
    this.transferManager = new TransferManager({
      dataDir: this.dataDir,
      identity: this.identity,
      getContact: value => this.resolveContact(value),
      receiveBaseDir: () => this.receiveBaseDir(),
      localAddress: () => this.config.bindIP || ''
    });
    for (const event of ['file-request', 'file-progress', 'file-complete', 'file-error', 'file-rejected', 'transfer-state']) {
      this.transferManager.on(event, payload => this.emit(event, payload));
    }
    /* 传输结束后在会话里留一条记录。transfer-state 覆盖正常落盘的状态变化，file-error
       覆盖超时清理这类不再写盘的路径；两条都指向同一个 transferId，重复写入是幂等的。 */
    this.transferManager.on('file-complete', payload => this.recordTransferNote(payload));
    this.transferManager.on('transfer-state', payload => {
      if (payload && TRANSFER_NOTE_STATUS.has(payload.status)) this.recordTransferNote(payload);
    });
    this.transferManager.on('file-error', payload => {
      if (payload && payload.recoverable !== true && TRANSFER_NOTE_STATUS.has(payload.status)) this.recordTransferNote(payload);
    });
    for (const [event, type] of [['pause-request', 'FILE_PAUSE_V2'], ['resume-request', 'FILE_RESUME_V2']]) {
      this.transferManager.on(event, payload => {
        const peer = payload && payload.peer;
        if (!peer) return;
        this.sendControl(
          { ip: peer.ip, addresses: peer.addresses, controlPort: peer.controlPort },
          this.envelope(type, { transferId: payload.transferId })
        ).catch(() => {});
      });
    }
    this.transferManager.on('offer-expired', payload => {
      const peer = payload && payload.peer;
      if (!peer) return;
      const type = payload.direction === 'receive' ? 'FILE_REJECT_V2' : 'FILE_CANCEL_V2';
      this.sendControl(
        { ip: peer.ip, addresses: peer.addresses, controlPort: peer.controlPort },
        this.envelope(type, { transferId: payload.transferId })
      ).catch(() => {});
    });
  }

  /* ------------------------------------------------------------ config */

  loadConfig() {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    } catch {
      data = null;
    }
    if (!data || typeof data !== 'object') {
      const config = { username: hostName(), port: DEFAULT_PORT, bindIP: '', deviceId: newId(16), autoStart: true };
      try {
        atomicWrite(this.configFile, JSON.stringify(config, null, 2));
      } catch { }
      return config;
    }
    const port = Number(data.port);
    const bindIP = String(data.bindIP || '').trim();
    return {
      username: typeof data.username === 'string' && data.username.trim() ? data.username.trim() : hostName(),
      port: Number.isInteger(port) && port >= 1024 && port <= 65000 ? port : DEFAULT_PORT,
      bindIP: net.isIPv4(bindIP) ? bindIP : '',
      receiveDir: typeof data.receiveDir === 'string' ? data.receiveDir.trim() : '',
      avatar: safeAvatar(data.avatar),
      deviceId: /^[a-f0-9]{32}$/.test(String(data.deviceId || '')) ? data.deviceId : newId(16),
      autoStart: data.autoStart !== false
    };
  }

  saveConfig() {
    try {
      atomicWrite(this.configFile, JSON.stringify(this.config, null, 2));
    } catch { }
  }

  getPort() {
    return this.config.port || DEFAULT_PORT;
  }

  get controlPort() {
    return this.getPort() + 1;
  }

  get dataPort() {
    return this.getPort() + 2;
  }

  advertisedAddresses() {
    return this.config.bindIP ? [this.config.bindIP] : localIPv4s(false).map(item => item.address);
  }

  localAddressForPeer(peerIP) {
    if (this.config.bindIP) return this.config.bindIP;
    const peer = ipv4ToInt(peerIP);
    if (peer != null) {
      const match = localIPv4s(false).find(iface => {
        const local = ipv4ToInt(iface.address);
        const mask = ipv4ToInt(iface.netmask);
        return local != null && mask != null && ((local & mask) === (peer & mask));
      });
      if (match) return match.address;
    }
    return primaryIPv4();
  }

  getConfig() {
    return {
      username: this.config.username,
      port: this.getPort(),
      controlPort: this.controlPort,
      dataPort: this.dataPort,
      bindIP: this.config.bindIP || '',
      interfaces: localIPv4s(false),
      dataDir: this.dataDir,
      receiveDir: this.config.receiveDir || '',
      avatar: this.config.avatar || '',
      inboxDir: this.inboxDir,
      securityFingerprint: this.identity.fingerprint,
      autoStart: this.config.autoStart !== false
    };
  }

  receiveBaseDir() {
    return this.config.receiveDir || this.inboxDir;
  }

  async updateConfig(updates) {
    const patch = updates || {};
    let changed = false;
    let previousPort = null;
    let previousBindIP = null;
    if (patch.username !== undefined) {
      const name = String(patch.username == null ? '' : patch.username).trim();
      if (!name) throw new Error('用户名不能为空');
      if (name.length > 32) throw new Error('用户名不能超过 32 个字符');
      if (name !== this.config.username) {
        this.config.username = name;
        changed = true;
      }
    }
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 64998) {
        throw new Error('端口需在 1024-64998 之间（控制/数据端口为基址 +1/+2）');
      }
      if (port !== this.config.port) {
        previousPort = this.config.port;
        this.config.port = port;
        changed = true;
      }
    }
    if (patch.bindIP !== undefined) {
      const bindIP = String(patch.bindIP == null ? '' : patch.bindIP).trim();
      if (bindIP && (!net.isIPv4(bindIP) || !localIPv4s(true).some(item => item.address === bindIP))) {
        throw new Error('请选择本机当前可用的 IPv4 地址');
      }
      if (bindIP !== (this.config.bindIP || '')) {
        previousBindIP = this.config.bindIP || '';
        this.config.bindIP = bindIP;
        changed = true;
      }
    }
    if (patch.avatar !== undefined) {
      const avatar = cleanAvatar(patch.avatar);
      if (avatar !== (this.config.avatar || '')) {
        this.config.avatar = avatar;
        changed = true;
      }
    }
    if (patch.receiveDir !== undefined) {
      const dir = String(patch.receiveDir == null ? '' : patch.receiveDir).trim();
      if (dir) {
        if (!path.isAbsolute(dir)) throw new Error('存储路径必须是绝对路径，例如 D:\\NetDeck\\Received');
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
        } catch (err) {
          throw new Error('存储路径不可用：' + err.message);
        }
      }
      if (dir !== (this.config.receiveDir || '')) {
        this.config.receiveDir = dir;
        changed = true;
      }
    }
    if (changed) {
      this.saveConfig();
      this.emit('config', this.getConfig());
      if (this.running && previousPort == null) this.broadcastNamecard();
    }
    const restartRequired = previousPort != null || previousBindIP != null;
    if (restartRequired && this.running) {
      this.cleanupRuntime(false);
      try {
        await this.bindAll();
        this.startTimers();
        this.broadcastHello();
        this.emit('state', this.getState());
        this.emit('config', this.getConfig());
      } catch (err) {
        this.cleanupRuntime(false);
        this.config.port = previousPort == null ? this.config.port : previousPort;
        this.config.bindIP = previousBindIP == null ? this.config.bindIP : previousBindIP;
        this.saveConfig();
        let restored = false;
        try {
          await this.bindAll();
          this.startTimers();
          this.broadcastHello();
          restored = true;
        } catch { }
        if (!restored) this.running = false;
        this.emit('state', this.getState());
        this.emit('config', this.getConfig());
        const setting = previousPort != null && previousBindIP != null
          ? '网络设置' : (previousPort != null ? '端口' : '网卡');
        const suffix = previousPort != null ? '，已恢复原端口 ' + previousPort : '';
        throw new Error(setting + '切换失败：' + err.message + (restored ? suffix : '，服务已停止'));
      }
    }
    return Object.assign(this.getConfig(), { restarted: restartRequired && this.running });
  }

  /* ------------------------------------------------------------- crypto */

  loadKey() {
    let existing = null;
    try {
      existing = fs.readFileSync(this.keyFile);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.issue('无法读取会话密钥：' + err.message);
      }
    }
    if (existing && existing.length === 32) return existing;
    if (existing) {
      /* 密钥文件存在但长度不对：绝不能直接覆盖 —— 先留档，用户仍有恢复机会。 */
      const backup = this.keyFile + '.corrupt-' + Date.now();
      try {
        fs.renameSync(this.keyFile, backup);
        this.issue('会话密钥文件损坏，已备份为 ' + path.basename(backup) + '；此前的加密聊天记录将无法解密');
      } catch (err) {
        this.issue('会话密钥文件损坏且无法备份：' + err.message);
      }
    }
    const key = crypto.randomBytes(32);
    try {
      atomicWrite(this.keyFile, key, 0o600);
      this.keyPersisted = true;
    } catch (err) {
      /* 密钥只存在内存里也能继续聊天，但重启后历史将读不出来，必须明确告知。 */
      this.keyPersisted = false;
      this.issue('会话密钥无法写入磁盘：' + err.message + '；重启后新的聊天记录也将无法解密');
    }
    return key;
  }

  /* 构造函数阶段没有监听者，先入队；start() 时统一推给界面。 */
  issue(message) {
    if (!message) return;
    this.pendingNotices = this.pendingNotices || [];
    if (this.pendingNotices.indexOf(message) < 0) this.pendingNotices.push(message);
    if (this.running) this.flushNotices();
  }

  flushNotices() {
    const list = this.pendingNotices || [];
    this.pendingNotices = [];
    for (const text of list) this.emit('notice', { text });
  }

  seal(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, body]).toString('base64');
  }

  unseal(payload) {
    try {
      const raw = Buffer.from(String(payload || ''), 'base64');
      if (raw.length < 29) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return text;
    } catch {
      return null;
    }
  }

  protectControl(message) {
    if (!message || typeof message.type !== 'string' || !message.type) {
      throw new Error('无效的控制消息');
    }
    const signed = Object.assign({}, this.envelope(message.type), message, {
      app: APP_NAMESPACE,
      protocol: PROTOCOL_VERSION,
      timestamp: stamp()
    });
    delete signed.sig;
    signed.sig = this.identity.sign(signed);
    return signed;
  }

  protectControlForSocket(socket, message) {
    const source = normalizePeerIP(socket && socket.localAddress);
    if (!net.isIPv4(source)) return this.protectControl(message);
    const scoped = Object.assign({}, message, {
      from_ip: source,
      addresses: [...new Set([source].concat(this.advertisedAddresses()))]
    });
    return this.protectControl(scoped);
  }

  emitSecurity(kind, ip) {
    this.securityCounts[kind] = (this.securityCounts[kind] || 0) + 1;
    const now = Date.now();
    if (this.lastSecurityEvent && now - this.lastSecurityEvent < 1000) return;
    this.lastSecurityEvent = now;
    this.emit('security', { kind, ip: normalizePeerIP(ip), at: now });
  }

  pruneNonces() {
    const now = Date.now();
    if (this.seenNonces.size < 4096 && now - (this.lastNoncePrune || 0) < 30000) return;
    for (const [key, until] of this.seenNonces) {
      if (until <= now) this.seenNonces.delete(key);
    }
    while (this.seenNonces.size > 20000) {
      this.seenNonces.delete(this.seenNonces.keys().next().value);
    }
    this.lastNoncePrune = now;
  }

  unprotectControl(message, remoteIP) {
    if (!message || typeof message !== 'object' || message.app !== APP_NAMESPACE ||
        Number(message.protocol) !== PROTOCOL_VERSION || typeof message.sig !== 'string') {
      this.emitSecurity('plaintext-rejected', remoteIP);
      return null;
    }
    const ts = Number(message.timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SECURE_WINDOW_MS) {
      this.emitSecurity('stale-packet', remoteIP);
      return null;
    }
    let info;
    try {
      info = DeviceIdentity.parsePublicInfo(message);
    } catch {
      this.emitSecurity('bad-identity', remoteIP);
      return null;
    }
    if (info.fingerprint === this.identity.fingerprint) return null;
    const unsigned = Object.assign({}, message);
    delete unsigned.sig;
    if (!this.identity.verify(unsigned, message.sig, info.signPublicJwk)) {
      this.emitSecurity('bad-signature', remoteIP);
      return null;
    }
    const source = normalizePeerIP(remoteIP);
    const claimed = String(message.from_ip || '');
    if (net.isIPv4(claimed) && claimed !== source &&
        !(isLoopback(source) && (isLocalAddress(claimed) || isLoopback(claimed)))) {
      this.emitSecurity('bad-source', remoteIP);
      return null;
    }
    this.pruneNonces();
    if (this.seenNonces.has(message.sig)) {
      if (!DISCOVERY_CONTROL_TYPES.has(message.type)) this.emitSecurity('replay', remoteIP);
      return null;
    }
    this.seenNonces.set(message.sig, Date.now() + SECURE_NONCE_TTL);
    const inner = Object.assign({}, message, { from_ip: source, fingerprint: info.fingerprint });
    return { message: inner, secure: true };
  }

  /* ----------------------------------------------------------- contacts */

  loadDeletedContacts() {
    try {
      const data = JSON.parse(fs.readFileSync(this.deletedContactsFile, 'utf8'));
      if (!Array.isArray(data)) return [];
      return data.filter(item => item && cleanFingerprint(item.fingerprint)).map(item => ({
        fingerprint: cleanFingerprint(item.fingerprint),
        deletedAt: Number(item.deletedAt) || 0
      }));
    } catch {
      return [];
    }
  }

  saveDeletedContacts() {
    try {
      atomicWrite(this.deletedContactsFile, JSON.stringify(this.deletedContacts, null, 2));
      return true;
    } catch {
      return false;
    }
  }

  isDeletedPeer(info) {
    const fingerprint = cleanFingerprint(info && info.fingerprint);
    return !!fingerprint && this.deletedContacts.some(item => item.fingerprint === fingerprint);
  }

  forgetDeletedPeer(info) {
    const fingerprint = cleanFingerprint(info && info.fingerprint);
    const before = this.deletedContacts.length;
    this.deletedContacts = this.deletedContacts.filter(item => item.fingerprint !== fingerprint);
    if (this.deletedContacts.length !== before) return this.saveDeletedContacts();
    return true;
  }

  loadContacts() {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.contactsFile, 'utf8'));
    } catch { }
    if (!Array.isArray(data)) return [];
    const contacts = [];
    const byFingerprint = new Map();
    this.contactsCoalesced = false;
    for (const item of data) {
      if (!item || Number(item.protocol) !== PROTOCOL_VERSION || !net.isIPv4(String(item.ip))) continue;
      let identity;
      try {
        identity = DeviceIdentity.parsePublicInfo(item);
      } catch {
        continue;
      }
      if (identity.fingerprint === this.identity.fingerprint || this.isDeletedPeer(identity)) continue;
      const ip = item.ip;
      /* 读取时不再把主地址强行挪到数组首位：主地址会因为换网而改变，若顺序跟着变，
         每次重启都会重写一遍 addresses，去重判断也会失去稳定性。缺主地址时补在末尾。 */
      const addresses = [...new Set((Array.isArray(item.addresses) ? item.addresses : []).concat([ip]))]
        .filter(value => net.isIPv4(String(value))).slice(0, MAX_PEER_ADDRESSES);
      const contact = {
        deviceId: identity.fingerprint,
        ip,
        addresses,
        username: item.username || ip,
        controlPort: Number(item.controlPort) || 0,
        dataPort: Number(item.dataPort) || 0,
        port: Number(item.port) || 0,
        caps: Number(item.caps) || 0,
        signPublicJwk: identity.signPublicJwk,
        exchangePublicJwk: identity.exchangePublicJwk,
        fingerprint: identity.fingerprint,
        status: 'offline',
        lastSeen: Number(item.lastSeen) || 0,
        previousIP: net.isIPv4(String(item.previousIP)) ? String(item.previousIP) : '',
        source: item.source === 'manual' ? 'manual' : (item.source === 'scan' ? 'scan' : 'discovery'),
        starred: item.starred === true,
        trusted: item.trusted === true,
        group: cleanGroupName(item.group),
        remark: cleanRemark(item.remark),
        avatar: safeAvatar(item.avatar),
        peerAvatar: safeAvatar(item.peerAvatar),
        unread: 0,
        reachable: null,
        transportError: '',
        lastProbeAt: 0
      };
      const existing = byFingerprint.get(contact.fingerprint);
      if (existing) {
        this.mergeContact(existing, contact);
        this.contactsCoalesced = true;
      } else {
        byFingerprint.set(contact.fingerprint, contact);
        contacts.push(contact);
      }
    }
    return contacts;
  }

  mergeContact(target, other) {
    target.addresses = [...new Set((target.addresses || []).concat(other.addresses || []))]
      .filter(value => net.isIPv4(String(value))).slice(0, MAX_PEER_ADDRESSES);
    /* 主地址取最近一次出现的那条记录：同一台机器换过 IP 后，历史文件里可能同时
       残留新旧两条重复记录，界面应显示它当前真正在用的地址。 */
    if (Number(other.lastSeen) > Number(target.lastSeen) && net.isIPv4(String(other.ip)) && other.ip !== target.ip) {
      if (net.isIPv4(String(target.ip))) target.previousIP = target.ip;
      target.ip = other.ip;
    }
    if (!target.ip || !net.isIPv4(String(target.ip))) target.ip = other.ip;
    if (!target.previousIP && net.isIPv4(String(other.previousIP)) && other.previousIP !== target.ip) {
      target.previousIP = other.previousIP;
    }
    target.starred = target.starred || other.starred;
    if (!target.remark && other.remark) target.remark = other.remark;
    if (target.source !== 'manual' && other.source === 'manual') target.source = 'manual';
    if (!target.group && other.group) target.group = other.group;
    if (!target.avatar && other.avatar) target.avatar = other.avatar;
    if (!target.peerAvatar && other.peerAvatar) target.peerAvatar = other.peerAvatar;
    for (const field of ['controlPort', 'dataPort', 'port', 'caps', 'lastSeen']) {
      target[field] = Math.max(Number(target[field]) || 0, Number(other[field]) || 0);
    }
    if (other.status === 'online') target.status = 'online';
    if (target.reachable == null) target.reachable = other.reachable == null ? null : other.reachable;
    target.unread = (target.unread || 0) + (other.unread || 0);
    return target;
  }

  mergeContactMessages() {
    const merged = {};
    for (const [key, list] of Object.entries(this.messages)) {
      if (!Array.isArray(list)) continue;
      for (const message of list) {
        const fingerprint = cleanFingerprint(message.deviceId);
        const contact = fingerprint
          ? this.contacts.find(item => item.fingerprint === fingerprint)
          : this.resolveContact(key);
        const target = fingerprint || (contact ? contact.deviceId : key);
        if (!merged[target]) merged[target] = [];
        if (!merged[target].some(item => item.id === message.id)) merged[target].push(message);
      }
    }
    for (const list of Object.values(merged)) {
      list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      if (list.length > MAX_HISTORY) list.splice(0, list.length - MAX_HISTORY);
    }
    this.messages = merged;
  }

  queueContactSave() {
    if (this.contactSaveTimer) return;
    this.contactSaveTimer = setTimeout(() => {
      this.contactSaveTimer = null;
      this.saveContacts();
    }, 500);
    this.contactSaveTimer.unref();
  }

  saveContacts() {
    if (this.contactSaveTimer) {
      clearTimeout(this.contactSaveTimer);
      this.contactSaveTimer = null;
    }
    try {
      const list = this.contacts.map(item => ({
        protocol: PROTOCOL_VERSION,
        deviceId: item.deviceId,
        ip: item.ip,
        addresses: (item.addresses || []).slice(),
        username: item.username,
        controlPort: item.controlPort,
        dataPort: item.dataPort,
        port: item.port || 0,
        caps: item.caps || 0,
        signPublicJwk: item.signPublicJwk || null,
        exchangePublicJwk: item.exchangePublicJwk || null,
        fingerprint: item.fingerprint || '',
        lastSeen: item.lastSeen,
        previousIP: item.previousIP || '',
        source: item.source,
        starred: !!item.starred,
        trusted: !!item.trusted,
        group: cleanGroupName(item.group),
        remark: cleanRemark(item.remark),
        avatar: item.avatar || '',
        peerAvatar: item.peerAvatar || ''
      }));
      atomicWrite(this.contactsFile, JSON.stringify(list, null, 2));
      return true;
    } catch {
      return false;
    }
  }

  publicContact(contact) {
    /* pending = 该联系人下仍在队列里的本机发送消息数，界面用它提示“N 条待发送”。 */
    const pending = (this.messages[contact.deviceId] || [])
      .filter(item => item.direction === 'outgoing' && item.status === 'queued').length;
    return {
      protocol: PROTOCOL_VERSION,
      deviceId: contact.deviceId,
      ip: contact.ip,
      addresses: (contact.addresses || []).slice(),
      username: contact.username,
      status: contact.status,
      lastSeen: contact.lastSeen,
      previousIP: contact.previousIP || '',
      source: contact.source,
      controlPort: contact.controlPort || this.controlPort,
      dataPort: contact.dataPort || this.dataPort,
      caps: contact.caps || 0,
      signPublicJwk: contact.signPublicJwk || null,
      exchangePublicJwk: contact.exchangePublicJwk || null,
      fingerprint: contact.fingerprint || '',
      reachable: contact.reachable === true ? true : contact.reachable === false ? false : null,
      transportError: contact.transportError || '',
      lastProbeAt: contact.lastProbeAt || 0,
      pending,
      starred: !!contact.starred,
      trusted: !!contact.trusted,
      group: contact.group || '',
      remark: cleanRemark(contact.remark),
      displayName: cleanRemark(contact.remark) || contact.username || contact.ip,
      avatar: contact.avatar || '',
      peerAvatar: contact.peerAvatar || '',
      unread: contact.unread || 0
    };
  }

  getContacts() {
    return this.contacts
      .slice()
      .sort((a, b) => {
        const rank = c => (c.status === 'online' ? 0 : 1);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        return (b.lastSeen || 0) - (a.lastSeen || 0);
      })
      .map(item => this.publicContact(item));
  }

  resolveContact(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    const key = String(value);
    return this.contacts.find(item => item.deviceId === key || item.fingerprint === key || item.ip === key ||
      (item.addresses || []).includes(key)) || null;
  }

  touch(info, options) {
    const ip = String((info && info.ip) || '').trim();
    if (!net.isIPv4(ip) || (isLocalAddress(ip) && !isLoopback(ip))) return null;
    let identity;
    try {
      identity = DeviceIdentity.parsePublicInfo(info);
    } catch {
      return null;
    }
    if (identity.fingerprint === this.identity.fingerprint) return null;
    const allowSelf = !!(options && options.allowSelf && isLoopback(ip));
    const addresses = [...new Set([ip].concat(Array.isArray(info.addresses) ? info.addresses : []))]
      .filter(value => net.isIPv4(String(value)) && (!isLocalAddress(String(value)) || (allowSelf && String(value) === ip)))
      .slice(0, MAX_PEER_ADDRESSES);
    if (!(options && options.allowDeleted) && this.isDeletedPeer(identity)) return null;
    let contact = this.contacts.find(item => item.fingerprint === identity.fingerprint);
    const isNew = !contact;
    const source = info.source === 'manual' ? 'manual' : (info.source === 'scan' ? 'scan' : 'discovery');
    if (isNew && source !== 'manual') {
      const discovered = this.contacts.filter(item => item.source !== 'manual').length;
      const fromIP = this.contacts.filter(item => item.ip === ip || (item.addresses || []).includes(ip)).length;
      if (discovered >= MAX_DISCOVERED_CONTACTS || fromIP >= MAX_CONTACTS_PER_IP) {
        this.emitSecurity('contact-limit', ip);
        return null;
      }
    }
    let changed = isNew;
    if (!contact) {
      contact = {
        deviceId: identity.fingerprint,
        ip,
        addresses,
        username: info.username || ip,
        controlPort: Number(info.controlPort) || 0,
        dataPort: Number(info.dataPort) || 0,
        port: Number(info.port) || 0,
        caps: Number(info.caps) || 0,
        signPublicJwk: identity.signPublicJwk,
        exchangePublicJwk: identity.exchangePublicJwk,
        fingerprint: identity.fingerprint,
        status: 'offline',
        lastSeen: 0,
        previousIP: '',
        source,
        starred: false,
        trusted: false,
        group: '',
        remark: '',
        avatar: '',
        peerAvatar: '',
        unread: 0,
        reachable: null,
        transportError: '',
        lastProbeAt: 0
      };
      this.contacts.push(contact);
    }
    const mergedAddresses = [...new Set(contact.addresses.concat(addresses))].slice(0, MAX_PEER_ADDRESSES);
    if (mergedAddresses.length !== contact.addresses.length) changed = true;
    /* 对端换网：名片里已经不再广播旧的主地址时，把这次真正听到的源地址提升为主地址，
       旧地址继续留在 addresses 里以备回切。只看本次广播（addresses）而不是累计列表，
       多网卡设备才不会在两个地址之间来回跳。 */
    if (!isNew && contact.ip !== ip && !addresses.includes(contact.ip)) {
      contact.previousIP = contact.ip;
      contact.ip = ip;
      contact.activeIP = '';
      contact.reachable = null;
      contact.transportError = '';
      changed = true;
    }
    contact.addresses = mergedAddresses;
    if (!this.peerSeen.has(contact.deviceId)) this.peerSeen.set(contact.deviceId, new Map());
    this.peerSeen.get(contact.deviceId).set(ip, Date.now());
    if (info.username && info.username !== contact.username) {
      contact.username = info.username;
      changed = true;
    }
    if (info.peerAvatar !== undefined) {
      const peerAvatar = safeAvatar(info.peerAvatar);
      if (peerAvatar !== (contact.peerAvatar || '')) {
        contact.peerAvatar = peerAvatar;
        changed = true;
      }
    }
    if (Number(info.controlPort) && Number(info.controlPort) !== contact.controlPort) {
      contact.controlPort = Number(info.controlPort);
      contact.reachable = null;
      contact.transportError = '';
      changed = true;
    }
    if (Number(info.dataPort) && Number(info.dataPort) !== contact.dataPort) {
      contact.dataPort = Number(info.dataPort);
      changed = true;
    }
    if (Number(info.port) && Number(info.port) !== contact.port) {
      contact.port = Number(info.port);
      changed = true;
    }
    if (Number(info.caps) !== contact.caps) {
      contact.caps = Number(info.caps) || 0;
      changed = true;
    }
    if (info.source === 'manual' && contact.source !== 'manual') {
      contact.source = 'manual';
      changed = true;
    }
    if (contact.status !== 'online') {
      contact.status = 'online';
      changed = true;
    }
    const seenAt = Number(info.lastSeen) || Date.now();
    if (seenAt > contact.lastSeen) {
      if (seenAt - contact.lastSeen >= 15000) changed = true;
      contact.lastSeen = seenAt;
    }
    if (changed) {
      this.mergeContactMessages();
      this.queueContactSave();
      this.emit('contact', { action: 'upsert', contact: this.publicContact(contact) });
    }
    if (!info.skipFlush) this.flushQueue(contact.deviceId).catch(() => { });
    return contact;
  }

  /* 本机主动出站连接的最近一次结果。与“发现层在线”分开记录：
     对方广播在线，不代表本机一定能连上它的控制端口（常见于单侧防火墙）。 */
  setTransport(ip, ok, error) {
    const contact = this.resolveContact(ip);
    if (!contact) return;
    contact.lastProbeAt = Date.now();
    const reachable = ok === true;
    const text = reachable ? '' : String(error || '控制通道不可达');
    let changed = contact.reachable !== reachable || contact.transportError !== text;
    contact.reachable = reachable;
    contact.transportError = text;
    if (reachable && contact.status !== 'online') {
      contact.status = 'online';
      contact.lastSeen = Date.now();
      changed = true;
      this.queueContactSave();
    }
    if (changed) this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
  }

  emitContact(ip) {
    const contact = this.resolveContact(ip);
    if (contact) this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
  }

  markOffline(ip, reason) {
    const contact = this.resolveContact(ip);
    if (!contact || contact.status === 'offline') return;
    const seen = this.peerSeen.get(contact.deviceId);
    if (seen && [...seen.values()].some(at => Date.now() - at <= HEARTBEAT_TIMEOUT)) return;
    contact.status = 'offline';
    this.queueContactSave();
    this.emit('contact', { action: 'status', contact: this.publicContact(contact), reason: reason || 'timeout' });
  }

  historyKey(value) {
    const contact = this.resolveContact(value);
    return contact ? contact.deviceId : String(value || '');
  }

  /* 单条与批量删除共用同一段“摘除”逻辑：写墓碑、移出联系人表、清掉该指纹名下的
     所有历史键（含旧 IP 与全部备用地址），落盘由调用方一次性完成。 */
  _detachContact(target) {
    const text = String(target == null ? '' : target).trim();
    const contact = this.resolveContact(text);
    if (!contact) return null;
    const tombstone = this.deletedContacts.find(item => item.fingerprint === contact.fingerprint);
    if (tombstone) {
      tombstone.deletedAt = stamp();
    } else {
      this.deletedContacts.push({
        fingerprint: contact.fingerprint,
        deletedAt: stamp()
      });
    }
    const keys = new Set([text, contact.deviceId, contact.ip].concat(contact.addresses || []));
    this.contacts = this.contacts.filter(item => item !== contact);
    for (const key of keys) delete this.messages[key];
    return { contact, keys };
  }

  removeContact(ip) {
    const removed = this._detachContact(ip);
    if (!removed) throw new Error('联系人不存在');
    if (!this.saveDeletedContacts()) throw new Error('删除状态保存失败，请检查数据目录权限');
    if (!this.saveMessages()) throw new Error('聊天记录删除失败，请检查数据目录权限');
    if (!this.saveContacts()) throw new Error('联系人删除失败，请检查数据目录权限');
    this.emit('contact', { action: 'remove', ip: removed.contact.ip, fingerprint: removed.contact.fingerprint });
    return { ok: true };
  }

  removeContacts(targets) {
    const list = Array.isArray(targets) ? targets : (targets == null ? [] : [targets]);
    const removed = [];
    const failed = [];
    const seen = new Set();
    /* 空选择是“什么都不做”，不是错误：界面进入批量模式后可能一个都没勾就点了删除。 */
    if (!list.length) return { ok: true, removed, failed };
    for (const value of list) {
      const text = String(value == null ? '' : value).trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const detached = this._detachContact(text);
      if (!detached) {
        failed.push({ target: text, error: '联系人不存在' });
        continue;
      }
      removed.push({
        ip: detached.contact.ip,
        deviceId: detached.contact.deviceId,
        fingerprint: detached.contact.fingerprint,
        username: detached.contact.username
      });
    }
    if (!removed.length) {
      if (!failed.length) throw new Error('没有可删除的联系人');
      return { ok: true, removed, failed };
    }
    if (!this.saveDeletedContacts()) throw new Error('删除状态保存失败，请检查数据目录权限');
    if (!this.saveMessages()) throw new Error('聊天记录删除失败，请检查数据目录权限');
    if (!this.saveContacts()) throw new Error('联系人删除失败，请检查数据目录权限');
    for (const item of removed) {
      this.emit('contact', { action: 'remove', ip: item.ip, fingerprint: item.fingerprint });
    }
    return { ok: true, removed, failed };
  }

  setContactStar(ip, starred) {
    const target = String(ip || '').trim();
    const contact = this.resolveContact(target);
    if (!contact) throw new Error('联系人不存在');
    const value = !!starred;
    if (contact.starred !== value) {
      contact.starred = value;
      this.saveContacts();
      this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
    }
    return { ok: true, contact: this.publicContact(contact) };
  }

  setContactTrusted(ip, trusted) {
    const target = String(ip || '').trim();
    const contact = this.resolveContact(target);
    if (!contact) throw new Error('联系人不存在');
    const value = !!trusted;
    if (contact.trusted !== value) {
      contact.trusted = value;
      if (!this.saveContacts()) throw new Error('信任设置保存失败，请检查数据目录权限');
      this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
    }
    return { ok: true, contact: this.publicContact(contact) };
  }

  setContactAvatar(ip, avatar) {
    const target = String(ip || '').trim();
    const contact = this.resolveContact(target);
    if (!contact) throw new Error('联系人不存在');
    const value = cleanAvatar(avatar);
    if (contact.avatar !== value) {
      contact.avatar = value;
      this.saveContacts();
      this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
    }
    return { ok: true, contact: this.publicContact(contact) };
  }

  setContactGroup(ip, group) {
    const target = String(ip || '').trim();
    const contact = this.resolveContact(target);
    if (!contact) throw new Error('联系人不存在');
    const value = cleanGroupName(group);
    if (group != null && String(group).trim().length > 24) throw new Error('分组名称不能超过 24 个字符');
    if (contact.group !== value) {
      contact.group = value;
      this.saveContacts();
      this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
    }
    return { ok: true, contact: this.publicContact(contact) };
  }

  /* 备注只写在本机 devices.json，不进入名片：重新扫描、换 IP、对端改名都不会丢。 */
  setContactRemark(ip, remark) {
    const target = String(ip || '').trim();
    const contact = this.resolveContact(target);
    if (!contact) throw new Error('联系人不存在');
    if (remark != null && String(remark).trim().length > MAX_REMARK_LENGTH) {
      throw new Error('备注不能超过 ' + MAX_REMARK_LENGTH + ' 个字符');
    }
    const value = cleanRemark(remark);
    if (contact.remark !== value) {
      contact.remark = value;
      if (!this.saveContacts()) throw new Error('备注保存失败，请检查数据目录权限');
      this.emit('contact', { action: 'update', contact: this.publicContact(contact) });
    }
    return { ok: true, contact: this.publicContact(contact) };
  }

  probeControl(ip, port, timeout) {
    return new Promise(resolve => {
      const socket = net.connect({ host: ip, port, localAddress: this.config.bindIP || undefined });
      let settled = false;
      let buffer = '';
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, error: '连接超时（对方可能被防火墙拦截入站 TCP）' }), timeout || CONTROL_TIMEOUT);
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        try {
          socket.write(JSON.stringify(this.protectControlForSocket(socket, this.envelope('PING'))) + '\n');
        } catch {
          finish({ ok: false, error: '连接失败' });
        }
      });
      socket.on('data', chunk => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          try {
            const opened = this.unprotectControl(JSON.parse(line), ip);
            if (!opened) continue;
            if (opened.message.type === 'MSG') {
              this.receiveMessage(opened.message);
              try {
                socket.write(JSON.stringify(this.protectControlForSocket(socket, this.envelope('MSG_ACK', {
                  id: String(opened.message.id || ''), status: 'received'
                }))) + '\n');
              } catch { }
              continue;
            }
            if (opened.message.type === 'PONG') {
              finish({ ok: true, reply: opened.message });
              return;
            }
          } catch { }
        }
      });
      socket.on('error', err => finish({ ok: false, error: describeControlError(err) }));
      socket.on('close', () => {
        if (!settled) finish({ ok: false, error: '对方未响应' });
      });
    });
  }

  async addContactByIP(ip, options) {
    const target = String(ip || '').trim();
    if (!net.isIPv4(target)) throw new Error('无效的 IP 地址');
    if (isLocalAddress(target)) throw new Error('不能添加自己');
    const opts = options || {};
    let port = Number(opts.controlPort) || 0;
    if (!port && opts.port !== undefined && opts.port !== null && opts.port !== '') {
      const base = Number(opts.port);
      if (!Number.isInteger(base) || base < 1024 || base > 64998) throw new Error('端口需在 1024-64998 之间');
      port = base + 1;
    }
    if (!port) port = this.controlPort;

    const reply = await this.probeControl(target, port);
    if (!reply.ok) return reply;
    const peer = {
      ip: target,
      deviceId: String(reply.reply.fingerprint || ''),
      addresses: Array.isArray(reply.reply.addresses) ? reply.reply.addresses : [target],
      username: reply.reply.from_user || target,
      peerAvatar: reply.reply.avatar,
      controlPort: Number(reply.reply.controlPort) || port,
      dataPort: Number(reply.reply.dataPort) || this.dataPort,
      port: Number(reply.reply.port) || 0,
      caps: Number(reply.reply.caps) || 0,
      signPublicJwk: reply.reply.signPublicJwk || null,
      exchangePublicJwk: reply.reply.exchangePublicJwk || null,
      fingerprint: String(reply.reply.fingerprint || ''),
      lastSeen: stamp(),
      source: 'manual'
    };
    if (!this.forgetDeletedPeer(peer)) throw new Error('联系人恢复失败，请检查数据目录权限');
    const contact = this.touch(peer, { allowSelf: true, allowDeleted: true });
    if (!contact) return { ok: false, error: '不能添加自己' };
    this.setTransport(contact.deviceId, true);
    return { ok: true, contact: this.publicContact(contact) };
  }

  /* -------------------------------------------------------------- start */

  async start(remember) {
    if (remember !== false && this.config.autoStart === false) {
      this.config.autoStart = true;
      this.saveConfig();
      this.emit('config', this.getConfig());
    }
    if (this.running) return { ok: true, already: true };
    if (this.getStack() === 'v6') {
      return { ok: false, error: '当前协议栈为仅 IPv6，局域网通讯需要 IPv4。请在 设置 → 常规 → 协议栈 中开启 IPv4。' };
    }
    try {
      await this.bindAll();
      this.transferManager.start();
      this.running = true;
      this.startTimers();
      this.broadcastHello();
      this.flushNotices();
      this.emit('state', this.getState());
      return { ok: true };
    } catch (err) {
      this.cleanupRuntime(false);
      return { ok: false, error: err.message };
    }
  }

  async bindAll() {
    await this.bindDiscovery();
    await this.bindControl();
    await this.bindData();
  }

  startTimers() {
    this.discoveryTimer = setInterval(() => this.broadcastHello(), DISCOVERY_INTERVAL);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_INTERVAL);
    this.askSweepTimer = setInterval(() => { this.sweepAskedTransfers().catch(() => {}); }, 30000);
  }

  async stop(remember) {
    if (remember === true && this.config.autoStart !== false) {
      this.config.autoStart = false;
      this.saveConfig();
      this.emit('config', this.getConfig());
    }
    if (!this.running) {
      await this.transferManager.stop();
      this.cleanupRuntime(false);
      return { ok: true };
    }
    try {
      this.broadcast(this.envelope('BYE'));
    } catch { }
    for (const contact of this.contacts) {
      if (contact.status !== 'online') continue;
      this.sendControl(contact, this.envelope('BYE')).catch(() => { });
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveMessages();
    await this.transferManager.stop();
    this.cleanupRuntime(false);
    this.running = false;
    this.emit('state', this.getState());
    return { ok: true };
  }

  cleanupRuntime() {
    this.saveContacts();
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.askSweepTimer) {
      clearInterval(this.askSweepTimer);
      this.askSweepTimer = null;
    }
    if (this.discoverySocket) {
      try { this.discoverySocket.close(); } catch { }
      this.discoverySocket = null;
    }
    if (this.controlServer) {
      try { this.controlServer.close(); } catch { }
      this.controlServer = null;
    }
    if (this.dataServer) {
      try { this.dataServer.close(); } catch { }
      this.dataServer = null;
    }
    for (const socket of this.dataSockets) {
      try { socket.destroy(); } catch { }
    }
    this.dataSockets.clear();
    for (const socket of this.controlSockets) {
      try { socket.destroy(); } catch { }
    }
    this.controlSockets.clear();
  }

  /* ----------------------------------------------------------- discovery */

  bindDiscovery() {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        try { socket.close(); } catch { }
        reject(err);
      };
      socket.once('error', fail);
      socket.on('message', (msg, rinfo) => this.onDatagram(msg, rinfo));
      socket.on('listening', () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', fail);
        socket.on('error', () => { });
        try { socket.setBroadcast(true); } catch { }
        try { socket.setMulticastTTL(1); } catch { }
        try {
          if (this.config.bindIP) socket.addMembership(MULTICAST_GROUP, this.config.bindIP);
          else socket.addMembership(MULTICAST_GROUP);
        } catch { }
        this.discoverySocket = socket;
        resolve();
      });
      socket.bind(this.getPort(), this.config.bindIP || '0.0.0.0');
    });
  }

  envelope(type, extra) {
    const message = Object.assign({
      type,
      app: APP_NAMESPACE,
      from_ip: primaryIPv4(this.config.bindIP),
      from_id: this.identity.fingerprint,
      addresses: this.advertisedAddresses(),
      from_user: this.config.username,
      avatar: this.config.avatar || '',
      controlPort: this.controlPort,
      dataPort: this.dataPort,
      port: this.getPort(),
      caps: CAP_REVERSE_QUEUE,
      protocol: PROTOCOL_VERSION,
      signPublicJwk: this.identity.signPublicJwk,
      exchangePublicJwk: this.identity.exchangePublicJwk,
      fingerprint: this.identity.fingerprint,
      timestamp: stamp()
    }, extra || {});
    return message;
  }

  broadcast(extra) {
    const socket = this.discoverySocket;
    if (!socket) return;
    const message = extra || {};
    let payload;
    try {
      payload = Buffer.from(JSON.stringify(this.protectControl(message)));
    } catch {
      return;
    }
    const send = (wire, host) => {
      try {
        socket.send(wire, this.getPort(), host, () => { });
      } catch { }
    };
    send(payload, '255.255.255.255');
    send(payload, MULTICAST_GROUP);
    const interfaces = this.config.bindIP
      ? localIPv4s(false).filter(iface => iface.address === this.config.bindIP)
      : localIPv4s(false);
    for (const iface of interfaces) {
      const ip = ipv4ToInt(iface.address);
      const mask = ipv4ToInt(iface.netmask);
      if (ip == null || mask == null) continue;
      const scoped = Object.assign({}, message, {
        from_ip: iface.address,
        addresses: this.advertisedAddresses()
      });
      try {
        send(Buffer.from(JSON.stringify(this.protectControl(scoped))),
          intToIPv4((ip & mask) | ((~mask) >>> 0)));
      } catch { }
    }
  }

  broadcastHello() {
    this.broadcast(this.envelope('HELLO'));
  }

  broadcastNamecard() {
    this.broadcast(this.envelope('NAMECARD'));
    for (const contact of this.contacts) {
      if (contact.status !== 'online') continue;
      this.sendControl(contact, this.envelope('NAMECARD')).catch(() => { });
    }
  }

  onDatagram(raw, rinfo) {
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || data.app !== APP_NAMESPACE ||
        !DISCOVERY_CONTROL_TYPES.has(data.type)) return;
    const opened = this.unprotectControl(data, rinfo.address);
    if (!opened) return;
    data = opened.message;
    if (data.type === 'PING' && this.discoverySocket) {
      const extra = data.scanToken ? { scanToken: String(data.scanToken) } : {};
      const reply = Buffer.from(JSON.stringify(this.protectControl(this.envelope('HELLO', Object.assign(extra, {
        from_ip: this.localAddressForPeer(rinfo.address)
      })))));
      try {
        this.discoverySocket.send(reply, rinfo.port, rinfo.address, () => { });
      } catch { }
      return;
    }
    const advertised = Array.isArray(data.addresses) ? data.addresses : [];
    if (isLocalAddress(data.from_ip) || advertised.some(ip => isLocalAddress(String(ip)))) return;

    if (data.type === 'HELLO' || data.type === 'NAMECARD') {
      this.touch({
        ip: data.from_ip,
        addresses: data.addresses,
        username: data.from_user,
        peerAvatar: data.avatar,
        controlPort: data.controlPort,
        dataPort: data.dataPort,
        port: rinfo.port || data.port,
        caps: data.caps,
        signPublicJwk: data.signPublicJwk,
        exchangePublicJwk: data.exchangePublicJwk,
        fingerprint: data.fingerprint,
        source: 'discovery'
      });
      return;
    }
    if (data.type === 'PULL') {
      const contact = this.contacts.find(item => item.fingerprint === cleanFingerprint(data.fingerprint));
      if (!contact) return;
      this.pullFromPeer(contact.deviceId, data).catch(() => { });
      return;
    }
    if (data.type === 'BYE') {
      const contact = this.contacts.find(item => item.fingerprint === cleanFingerprint(data.fingerprint));
      if (contact) this.markOffline(contact.deviceId, 'bye');
      return;
    }
  }

  /* 请求对端主动连过来：本机出站端口可能被对方防火墙拦截，但对端出站通常可用。
     对端收到 PULL 后调用 pullFromPeer，用一条新的控制连接把本机队列取走。 */
  requestPull(contact) {
    const target = typeof contact === 'string'
      ? this.resolveContact(contact)
      : contact;
    if (!target || !this.discoverySocket) return false;
    if (!((Number(target.caps) || 0) & CAP_REVERSE_QUEUE)) return false;
    const now = Date.now();
    if (now - (this.pullRequests.get(target.deviceId) || 0) < PULL_MIN_INTERVAL) return false;
    this.pullRequests.set(target.deviceId, now);
    const port = Number(target.port) || this.getPort();
    try {
      const message = this.envelope('PULL', {
        from_ip: this.localAddressForPeer(target.activeIP || target.ip)
      });
      this.discoverySocket.send(Buffer.from(JSON.stringify(this.protectControl(message))), port, target.ip, () => { });
      return true;
    } catch {
      return false;
    }
  }

  async pullFromPeer(ip, info) {
    const contact = this.resolveContact(ip);
    /* 只响应已知联系人：避免任意主机发一个 PULL 就让本机去连接它。 */
    if (!contact || contact.status !== 'online') return { ok: false, error: '未知联系人' };
    if (info && info.fingerprint && contact.fingerprint !== info.fingerprint) {
      return { ok: false, error: '设备身份不匹配' };
    }
    if (!((Number((info && info.caps) || contact.caps) || 0) & CAP_REVERSE_QUEUE)) {
      return { ok: false, error: '对端不支持反向取队列' };
    }
    const now = Date.now();
    if (now - (this.pullServed.get(contact.deviceId) || 0) < PULL_MIN_INTERVAL) return { ok: false, error: '请求过于频繁' };
    this.pullServed.set(contact.deviceId, now);
    if (info) {
      this.touch({
        ip,
        deviceId: info.from_id,
        addresses: info.addresses,
        username: info.from_user,
        peerAvatar: info.avatar,
        controlPort: info.controlPort,
        dataPort: info.dataPort,
        port: info.port,
        caps: info.caps,
        source: 'discovery'
      });
    }
    const result = await this.exchangeControl(contact, this.envelope('HEARTBEAT'));
    this.setTransport(contact.deviceId, result.ok, result.error);
    return result;
  }

  heartbeat() {
    const online = this.contacts.filter(item => item.status === 'online');
    for (const contact of online) {
      this.exchangeControl(contact, this.envelope('HEARTBEAT')).then(result => {
        if (result.ok) {
          this.flushQueue(contact.deviceId).catch(() => { });
        } else if (this.hasQueued(contact.deviceId)) {
          /* 本机连不上对方时，反向请求对端来取，队列不会无限搁置。 */
          this.requestPull(contact);
        }
      }).catch(() => { });
    }
    this.checkTimeouts();
  }

  checkTimeouts() {
    const now = Date.now();
    for (const contact of this.contacts) {
      if (contact.status === 'online' && contact.lastSeen && now - contact.lastSeen > HEARTBEAT_TIMEOUT) {
        this.markOffline(contact.deviceId, 'timeout');
      }
    }
  }

  /* --------------------------------------------------------------- scan */

  normalizeScanTargets(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) throw new Error('请输入要扫描的 IP 或 IP 段');
    const parts = raw.split(/[\s,;]+/).filter(Boolean);
    const out = [];
    const pushRange = (start, end) => {
      if (end < start) throw new Error('IP 段起止顺序不正确');
      if (end - start + 1 > MAX_SCAN_TARGETS) throw new Error('单次最多扫描 ' + MAX_SCAN_TARGETS + ' 个地址');
      for (let n = start; n <= end; n += 1) {
        const ip = intToIPv4(n);
        if (!out.includes(ip)) out.push(ip);
      }
    };
    for (const part of parts) {
      const dash = part.indexOf('-');
      if (dash > 0) {
        const left = part.slice(0, dash).trim();
        const right = part.slice(dash + 1).trim();
        const startInt = ipv4ToInt(left);
        if (startInt == null) throw new Error('IP 段格式不正确：' + part);
        let endInt = null;
        if (net.isIPv4(right)) {
          endInt = ipv4ToInt(right);
        } else if (/^\d{1,3}$/.test(right)) {
          const octets = left.split('.');
          endInt = ipv4ToInt(octets.slice(0, 3).concat(right).join('.'));
        }
        if (endInt == null) throw new Error('IP 段格式不正确：' + part);
        pushRange(startInt, endInt);
      } else if (net.isIPv4(part)) {
        if (!out.includes(part)) out.push(part);
      } else {
        throw new Error('IP 格式不正确：' + part);
      }
    }
    const targets = out.filter(ip => !isLocalAddress(ip));
    if (targets.length === 0) throw new Error('没有可扫描的地址（已排除本机地址）');
    return targets;
  }

  normalizeScanPorts(value) {
    const raw = Array.isArray(value) ? value.slice() : String(value == null ? '' : value).split(/[\s,;]+/);
    const ports = [];
    for (const item of raw) {
      if (item === '' || item == null) continue;
      const port = Number(item);
      if (!Number.isInteger(port) || port < 1024 || port > 64998) {
        throw new Error('端口需在 1024-64998 之间：' + item);
      }
      if (!ports.includes(port)) ports.push(port);
    }
    if (ports.length === 0) {
      ports.push(this.getPort());
      if (!ports.includes(DEFAULT_PORT)) ports.push(DEFAULT_PORT);
    }
    if (ports.length > 8) throw new Error('一次最多扫描 8 个端口');
    return ports;
  }

  getScanState() {
    const state = this.scan;
    if (!state) {
      return {
        running: false, target: '', ports: [], total: 0, done: 0,
        found: 0, cancelled: false, startedAt: 0, finishedAt: 0, foundList: []
      };
    }
    return {
      running: !!state.running,
      target: state.targetText,
      ports: state.ports.slice(),
      total: state.total,
      done: state.done,
      found: state.foundEntries.length,
      cancelled: !!state.cancelled,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      foundList: state.foundEntries.slice(-50)
    };
  }

  async startScan(options) {
    if (this.scan && this.scan.running) throw new Error('扫描正在进行中');
    const opts = options || {};
    const targetText = String(opts.target != null ? opts.target : (opts.ipRange || '')).trim();
    const targets = this.normalizeScanTargets(targetText);
    const ports = this.normalizeScanPorts(opts.ports);
    const socket = dgram.createSocket('udp4');
    const state = {
      running: true,
      targetText,
      ports,
      targets,
      total: targets.length,
      done: 0,
      foundEntries: [],
      startedAt: Date.now(),
      finishedAt: 0,
      cancelled: false,
      socket,
      pending: new Map(),
      lastEmit: 0
    };
    this.scan = state;
    await new Promise((resolve, reject) => {
      const onError = err => {
        socket.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        socket.removeListener('error', onError);
        socket.on('error', () => { });
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(0, this.config.bindIP || '0.0.0.0');
    });
    socket.on('message', (msg, rinfo) => this.onScanReply(state, msg, rinfo));
    this.emitScan(true);
    this.runScan(state).catch(() => { });
    return { ok: true, total: targets.length, ports };
  }

  onScanReply(state, raw, rinfo) {
    if (!state || !state.running) return;
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!data || data.app !== APP_NAMESPACE || !['HELLO', 'NAMECARD', 'PONG'].includes(data.type)) return;
    const opened = this.unprotectControl(data, rinfo.address);
    if (!opened) return;
    data = opened.message;
    const token = String(data.scanToken || '');
    let finish = token ? state.pending.get(token) : null;
    if (!finish) finish = state.pending.get('@' + rinfo.address + ':' + rinfo.port);
    if (!finish) return;
    finish(data);
  }

  probeScanUdp(state, ip, port) {
    return new Promise(resolve => {
      const token = newId(8);
      let done = false;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        state.pending.delete(token);
        state.pending.delete('@' + ip + ':' + port);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 700);
      state.pending.set(token, finish);
      state.pending.set('@' + ip + ':' + port, finish);
      let payload;
      try {
        const message = this.envelope('PING', {
          scanToken: token,
          from_ip: this.localAddressForPeer(ip)
        });
        payload = Buffer.from(JSON.stringify(this.protectControl(message)));
      } catch {
        finish(null);
        return;
      }
      try {
        state.socket.send(payload, port, ip, () => { });
      } catch {
        finish(null);
      }
    });
  }

  async probeScanTarget(state, ip, port) {
    if (state.cancelled) return null;
    const viaUdp = await this.probeScanUdp(state, ip, port);
    if (state.cancelled) return null;
    if (viaUdp) {
      return {
        ip,
        deviceId: viaUdp.fingerprint || '',
        addresses: Array.isArray(viaUdp.addresses) ? viaUdp.addresses : [ip],
        username: viaUdp.from_user || ip,
        peerAvatar: viaUdp.avatar,
        discoveryPort: port,
        controlPort: Number(viaUdp.controlPort) || (port + 1),
        dataPort: Number(viaUdp.dataPort) || (port + 2),
        caps: Number(viaUdp.caps) || 0,
        signPublicJwk: viaUdp.signPublicJwk || null,
        exchangePublicJwk: viaUdp.exchangePublicJwk || null,
        fingerprint: String(viaUdp.fingerprint || ''),
        via: 'udp'
      };
    }
    const reply = await this.probeControl(ip, port + 1, 1500);
    if (state.cancelled || !reply.ok) return null;
    return {
      ip,
      deviceId: String(reply.reply && reply.reply.fingerprint || ''),
      addresses: reply.reply && Array.isArray(reply.reply.addresses) ? reply.reply.addresses : [ip],
      username: (reply.reply && reply.reply.from_user) || ip,
      peerAvatar: reply.reply && reply.reply.avatar,
      discoveryPort: Number(reply.reply && reply.reply.discoveryPort) || port,
      controlPort: port + 1,
      dataPort: Number(reply.reply && reply.reply.dataPort) || (port + 2),
      caps: Number(reply.reply && reply.reply.caps) || 0,
      signPublicJwk: reply.reply && reply.reply.signPublicJwk || null,
      exchangePublicJwk: reply.reply && reply.reply.exchangePublicJwk || null,
      fingerprint: String(reply.reply && reply.reply.fingerprint || ''),
      via: 'tcp'
    };
  }

  async runScan(state) {
    const targets = state.targets.slice();
    const ports = state.ports;
    const concurrency = Math.min(24, Math.max(4, Math.ceil(targets.length / 4)));
    let index = 0;
    const worker = async () => {
      while (!state.cancelled && state.running) {
        const i = index;
        index += 1;
        if (i >= targets.length) return;
        const ip = targets[i];
        let found = null;
        for (const port of ports) {
          if (state.cancelled) break;
          found = await this.probeScanTarget(state, ip, port);
          if (found) break;
        }
        if (state.cancelled && !found) return;
        state.done += 1;
        if (found) {
          const addresses = [found.ip].concat(Array.isArray(found.addresses) ? found.addresses : []);
          const existing = found.fingerprint
            ? state.foundEntries.find(item => item.fingerprint === found.fingerprint)
            : null;
          if (existing) {
            existing.addresses = [...new Set((existing.addresses || []).concat(addresses))];
            if (found.username) existing.username = found.username;
          } else {
            state.foundEntries.push(Object.assign({}, found, { addresses }));
          }
          this.touch({
            ip: found.ip,
            deviceId: found.deviceId,
            addresses: found.addresses,
            username: found.username,
            controlPort: found.controlPort,
            dataPort: found.dataPort,
            caps: found.caps,
            signPublicJwk: found.signPublicJwk,
            exchangePublicJwk: found.exchangePublicJwk,
            fingerprint: found.fingerprint,
            lastSeen: Date.now(),
            source: 'scan'
          });
        }
        if (found || state.done >= state.total || Date.now() - state.lastEmit > 250) this.emitScan(false);
      }
    };
    const workers = [];
    for (let i = 0; i < concurrency; i += 1) workers.push(worker());
    await Promise.all(workers);
    state.running = false;
    state.finishedAt = Date.now();
    if (!state.cancelled) state.done = state.total;
    this.closeScanSocket(state);
    this.emitScan(true);
  }

  closeScanSocket(state) {
    if (state.socket) {
      try { state.socket.close(); } catch { }
      state.socket = null;
    }
    const pending = Array.from(state.pending.values());
    state.pending.clear();
    for (const finish of pending) {
      try { finish(null); } catch { }
    }
  }

  stopScan() {
    const state = this.scan;
    if (!state || !state.running) return { ok: true, stopped: false };
    state.cancelled = true;
    this.closeScanSocket(state);
    return { ok: true, stopped: true };
  }

  emitScan(force) {
    const state = this.scan;
    if (!state) return;
    const now = Date.now();
    if (!force && now - state.lastEmit < 250) return;
    state.lastEmit = now;
    this.emit('scan', this.getScanState());
  }

  /* ------------------------------------------------------------ control */

  bindControl() {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true }, socket => this.handleControlSocket(socket));
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        try { server.close(); } catch { }
        reject(err);
      };
      server.once('error', fail);
      server.listen(this.controlPort, this.config.bindIP || '0.0.0.0', () => {
        if (settled) return;
        settled = true;
        server.removeListener('error', fail);
        server.on('error', () => { });
        this.controlServer = server;
        resolve();
      });
    });
  }

  bindData() {
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => {
        this.dataSockets.add(socket);
        socket.once('close', () => this.dataSockets.delete(socket));
        socket.on('error', () => { });
        this.transferManager.handleSocket(socket).catch(() => socket.destroy());
      });
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        try { server.close(); } catch { }
        reject(err);
      };
      server.once('error', fail);
      server.listen(this.dataPort, this.config.bindIP || '0.0.0.0', () => {
        if (settled) return;
        settled = true;
        server.removeListener('error', fail);
        server.on('error', () => { });
        this.dataServer = server;
        resolve();
      });
    });
  }

  registerControlAck(socket, id) {
    let pending = this.controlAcks.get(socket);
    if (!pending) {
      pending = new Map();
      this.controlAcks.set(socket, pending);
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(false);
      }, CONTROL_TIMEOUT);
      pending.set(id, { resolve, timer });
    });
  }

  settleControlAck(socket, id, accepted) {
    const pending = this.controlAcks.get(socket);
    const item = pending && pending.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(id);
    item.resolve(accepted === true);
  }

  rejectControlAcks(socket) {
    const pending = this.controlAcks.get(socket);
    if (!pending) return;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.resolve(false);
    }
    pending.clear();
  }

  handleControlSocket(socket) {
    this.controlSockets.add(socket);
    socket.on('close', () => this.controlSockets.delete(socket));
    let buffer = '';
    let handling = Promise.resolve();
    const remoteIP = normalizePeerIP(socket.remoteAddress);
    socket.setEncoding('utf8');
    socket.setTimeout(CONTROL_TIMEOUT * 2, () => socket.destroy());
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) {
        buffer = '';
        socket.destroy();
        return;
      }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let opened;
        try {
          opened = this.unprotectControl(JSON.parse(line), remoteIP);
        } catch {
          continue;
        }
        if (!opened) {
          socket.destroy();
          continue;
        }
        /* ACK 必须与等待它的反向发送并行处理，不能排在同一 socket 的异步处理队列后。 */
        if (opened.message.type === 'MSG_ACK') {
          this.settleControlAck(socket, String(opened.message.id || ''), opened.message.status === 'received');
          continue;
        }
        handling = handling.then(async () => {
          try {
            await this.handleControlMessage(socket, opened.message, remoteIP);
          } catch { }
        });
      }
    });
    socket.on('error', () => { });
    socket.on('close', () => this.rejectControlAcks(socket));
  }

  _isTransferPeer(task, message) {
    if (!task || !message) return false;
    return !!task.peerFingerprint && cleanFingerprint(message.fingerprint) === task.peerFingerprint;
  }

  async handleControlMessage(socket, message, remoteIP) {
    if (!message || typeof message.type !== 'string') return;
    if (message.app && message.app !== APP_NAMESPACE) return;
    if (message.type === 'MSG_ACK') {
      this.settleControlAck(socket, String(message.id || ''), message.status === 'received');
      return;
    }
    const from = effectivePeerIP(message.from_ip, remoteIP);
    message.from_ip = from;
    const reverseCapable = ((Number(message.caps) || 0) & CAP_REVERSE_QUEUE) !== 0;
    let sender = null;
    if (net.isIPv4(from) && !isLocalAddress(from)) {
      sender = this.touch({
        ip: from,
        deviceId: message.fingerprint || message.from_id,
        addresses: message.addresses,
        username: message.from_user,
        peerAvatar: message.avatar,
        controlPort: message.controlPort,
        dataPort: message.dataPort,
        caps: message.caps,
        signPublicJwk: message.signPublicJwk,
        exchangePublicJwk: message.exchangePublicJwk,
        fingerprint: message.fingerprint,
        source: 'discovery',
        /* 入站连接马上会把队列反向写回，避免两条发送路径争抢同一条消息。 */
        skipFlush: reverseCapable
      });
    }

    switch (message.type) {
      case 'PING':
        if (reverseCapable && sender) await this.flushQueueToSocket(socket, sender.deviceId);
        try { socket.end(JSON.stringify(this.protectControlForSocket(socket, this.envelope('PONG'))) + '\n'); } catch { }
        return;
      case 'HEARTBEAT':
      case 'NAMECARD':
        break;
      case 'BYE':
        if (sender) this.markOffline(sender.deviceId, 'bye');
        break;
      case 'MSG': {
        const received = this.receiveMessage(message);
        const ack = this.envelope('MSG_ACK', {
          id: String(message.id || ''), status: received ? 'received' : 'rejected',
          reason: received ? '' : '对方拒绝了此消息'
        });
        try { socket.end(JSON.stringify(this.protectControlForSocket(socket, ack)) + '\n'); } catch { }
        return;
      }
      case 'FILE_REQ_V2': {
        const sender = this.contacts.find(item => item.fingerprint === cleanFingerprint(message.fingerprint)) || null;
        const autoAccept = !!(sender && sender.trusted);
        try {
          const transfer = await this.transferManager.receiveOffer(message, { autoAccept });
          if (autoAccept && transfer && transfer.status === 'asked') {
            await this.acceptFile(transfer.transferId, '');
          }
        } catch (err) {
          this.sendControl(
            { ip: from, controlPort: Number(message.controlPort) || this.controlPort },
            this.envelope('FILE_REJECT_V2', { transferId: String(message.transferId || ''), reason: err.message })
          ).catch(() => { });
        }
        break;
      }
      case 'FILE_ACCEPT_V2': {
        const task = this.transferManager.get(String(message.transferId || ''));
        if (this._isTransferPeer(task, message)) {
          await this.transferManager.handleAccept(String(message.transferId || ''), message);
        }
        break;
      }
      case 'FILE_REJECT_V2': {
        const transfer = this.transferManager.get(String(message.transferId || ''));
        if (!this._isTransferPeer(transfer, message)) break;
        this.transferManager.cancel(String(message.transferId || ''), { remote: true, reason: 'rejected' });
        if (transfer) this.emit('file-rejected', { transferId: transfer.transferId, fileName: transfer.rootName });
        break;
      }
      case 'FILE_CANCEL_V2':
        if (this._isTransferPeer(this.transferManager.get(String(message.transferId || '')), message)) {
          this.transferManager.cancel(String(message.transferId || ''), { remote: true });
        }
        break;
      case 'FILE_PAUSE_V2':
        if (this._isTransferPeer(this.transferManager.get(String(message.transferId || '')), message)) {
          await this.transferManager.pauseFromPeer(String(message.transferId || ''));
        }
        break;
      case 'FILE_RESUME_V2':
        if (this._isTransferPeer(this.transferManager.get(String(message.transferId || '')), message)) {
          await this.transferManager.resumeFromPeer(String(message.transferId || ''));
        }
        break;
      default:
        break;
    }
    /* 反向通道每次只结算最早一条未确认消息，不能越过仍在直发途中的首条。 */
    if (reverseCapable && sender) await this.flushQueueToSocket(socket, sender.deviceId);
    try { socket.end(); } catch { }
  }

  /**
   * 发起一次控制交互：写入消息并等待对端响应/反向队列 ACK。
   * 返回结构化结果，便于界面区分“对方离线”“端口未监听”“防火墙拦截”。
   */
  exchangeControl(contact, message, timeout) {
    const target = typeof contact === 'string'
      ? this.resolveContact(contact)
      : contact;
    if (!target) return Promise.resolve({ ok: false, error: '联系人不存在' });
    const port = Number(target.controlPort) || this.controlPort;
    const limit = timeout || CONTROL_TIMEOUT;
    const hosts = [...new Set([target.activeIP, target.ip].concat(target.addresses || []))]
      .filter(Boolean).slice(0, 8);
    const attempt = host => new Promise(resolve => {
      const socket = net.connect({ host, port, localAddress: this.config.bindIP || undefined });
      let settled = false;
      let connected = false;
      let buffer = '';
      const expectsAck = message.type === 'MSG';
      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (lingerTimer) clearTimeout(lingerTimer);
        socket.destroy();
        resolve({ ok, error: ok ? '' : (error || '控制通道不可达') });
      };
      const timer = setTimeout(() => finish(false, expectsAck
        ? '未收到应用 ACK（对方未确认消息）'
        : '连接超时（对方可能被防火墙拦截入站 TCP）'), limit);
      let lingerTimer = null;
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        connected = true;
        try {
          socket.write(JSON.stringify(this.protectControlForSocket(socket, message)) + '\n');
        } catch {
          finish(false, '控制消息发送失败');
          return;
        }
        /* 非消息控制可用旧版本的正常 EOF 作为响应；MSG 只能由匹配的应用 ACK 结算。 */
        if (!expectsAck) {
          lingerTimer = setTimeout(() => finish(true), Math.min(1000, Math.max(300, limit)));
        }
      });
      socket.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 8 * 1024 * 1024) {
          finish(false, '控制响应过大');
          return;
        }
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let opened;
          try {
            opened = this.unprotectControl(JSON.parse(line), host);
          } catch {
            continue;
          }
          if (!opened) continue;
          if (opened.message.type === 'MSG') {
            const received = this.receiveMessage(opened.message);
            try {
              socket.write(JSON.stringify(this.protectControlForSocket(socket, this.envelope('MSG_ACK', {
                id: String(opened.message.id || ''), status: received ? 'received' : 'rejected'
              }))) + '\n');
            } catch { }
          } else if (opened.message.type === 'MSG_ACK') {
            if (expectsAck && String(opened.message.id || '') === String(message.id || '')) {
              finish(opened.message.status === 'received', opened.message.status === 'received' ? '' : '对方拒绝消息');
              return;
            }
          } else if (opened.message.type === 'PONG' && message.type === 'PING') {
            finish(true);
            return;
          }
        }
      });
      socket.on('end', () => finish(expectsAck ? false : true, expectsAck ? '未收到应用 ACK' : ''));
      socket.on('close', () => {
        if (expectsAck) finish(false, connected ? '未收到应用 ACK' : '对方未响应');
        else if (connected) finish(true);
      });
      socket.on('error', err => finish(false, describeControlError(err)));
    });
    return (async () => {
      let result = { ok: false, error: '控制通道不可达' };
      for (const host of hosts) {
        result = await attempt(host);
        if (result.ok) {
          target.activeIP = host;
          if (!this.peerSeen.has(target.deviceId)) this.peerSeen.set(target.deviceId, new Map());
          this.peerSeen.get(target.deviceId).set(host, Date.now());
          target.lastSeen = Date.now();
          break;
        }
      }
      this.setTransport(target.deviceId, result.ok, result.error);
      return result;
    })();
  }

  sendControl(contact, message, timeout) {
    return this.exchangeControl(contact, message, timeout).then(result => result.ok);
  }

  hasQueued(ip) {
    const key = this.historyKey(ip);
    return (this.messages[key] || []).some(item => item.direction === 'outgoing' && item.status === 'queued');
  }

  /**
   * 把本机对某联系人的队列写到一条对端主动发起的连接上。
   * 这是单侧防火墙场景的兜底：对方能连进来，本机就不需要能连出去。
   */
  async flushQueueToSocket(socket, ip, limit) {
    if (!socket || socket.destroyed) return 0;
    ip = this.historyKey(ip);
    const history = this.messages[ip] || [];
    const first = history.find(item => item.direction === 'outgoing' &&
      (item.status === 'queued' || this.inflight.has(item.id)));
    /* 首条仍在直发/反向 ACK 途中时，后续消息不得插队。 */
    if (!first || first.status !== 'queued' || this.inflight.has(first.id)) return 0;
    const queued = [first].slice(0, Math.max(1, Math.min(limit || 1, 1)));
    const message = queued[0];
    let payload;
    try {
      payload = JSON.stringify(this.protectControlForSocket(socket, this.toWire(message))) + '\n';
    } catch {
      return 0;
    }
    this.inflight.add(message.id);
    const acked = this.registerControlAck(socket, message.id);
    try {
      await new Promise((resolve, reject) => {
        socket.write(payload, err => err ? reject(err) : resolve());
      });
      if (!await acked) throw new Error('未收到应用 ACK');
      message.status = 'sent';
      message.lastError = '';
      message.attempts = (message.attempts || 0) + 1;
      message.lastAttempt = Date.now();
      this.emit('message', message);
      this.saveMessagesSoon();
      this.emitContact(ip);
      return 1;
    } catch (err) {
      message.lastError = err.message || '未收到应用 ACK';
      this.emit('message', message);
      this.emitContact(ip);
      return 0;
    } finally {
      this.inflight.delete(message.id);
    }
  }

  /* ----------------------------------------------------------- messaging */

  storeMessage(message, direction, status, contact) {
    const peer = contact || this.resolveContact(direction === 'outgoing'
      ? (message.to_ip || message.from_ip)
      : (message.fingerprint || message.from_id || message.from_ip || message.to_ip));
    const key = peer ? peer.deviceId : this.historyKey(direction === 'outgoing'
      ? (message.to_ip || message.from_ip)
      : (message.from_ip || message.to_ip));
    if (!key) return null;
    const stored = {
      id: message.id || newId(8),
      contactIP: peer ? peer.ip : String(key),
      deviceId: peer ? peer.deviceId : (cleanFingerprint(message.from_id) || ''),
      from_ip: message.from_ip,
      from_user: message.from_user,
      to_ip: message.to_ip,
      content: message.content,
      msgType: message.msgType || 'text',
      /* 传输笔记只由本机写入（recordTransferNote）：对端名片里带同名字段也不采信，
         避免伪造“已给你传了文件”的气泡。 */
      transfer: (message.msgType === 'transfer' && message.replaceExisting === true) ? cleanTransferNote(message.transfer) : null,
      timestamp: Number(message.timestamp) || stamp(),
      direction,
      status: status || (direction === 'incoming' ? 'received' : 'sent'),
      attempts: Number(message.attempts) || 0,
      lastAttempt: Number(message.lastAttempt) || 0,
      lastError: message.lastError ? String(message.lastError) : '',
      canceledAt: Number(message.canceledAt) || 0,
      groupId: /^[A-Za-z0-9_-]{1,128}$/.test(String(message.groupId || '')) ? String(message.groupId) : '',
      groupName: cleanGroupName(message.groupName),
      groupMembers: Array.isArray(message.groupMembers)
        ? [...new Set(message.groupMembers.map(cleanFingerprint).filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
        : []
    };
    if (!this.messages[key]) this.messages[key] = [];
    const list = this.messages[key];
    const existing = list.findIndex(item => item.id === stored.id);
    if (existing === -1) {
      list.push(stored);
      if (list.length > MAX_HISTORY) list.splice(0, list.length - MAX_HISTORY);
    } else if (message.replaceExisting) {
      /* 传输笔记按 transferId 唯一：重试、取消、再次完成后原地更新同一条，不在会话里堆叠。 */
      stored.timestamp = Number(list[existing].timestamp) || stored.timestamp;
      list[existing] = stored;
    } else {
      return list[existing];
    }
    this.saveMessagesSoon();
    return stored;
  }

  /* 传输进入终态后在会话里留一条本机记录。它不是网络消息：status 永远是 sent/received，
     flushQueue 只会发送 queued，所以这条记录不会被再次发给对端。 */
  recordTransferNote(card) {
    const transfer = cleanTransferNote(card);
    if (!transfer) return null;
    const contact = this.resolveContact(transfer.peerFingerprint || transfer.contactIP);
    if (!contact) return null;
    const outgoing = transfer.direction === 'send';
    const who = cleanRemark(contact.remark) || contact.username || contact.ip;
    const label = transfer.isFolder ? '文件夹' : '文件';
    const name = transfer.fileName || '未命名传输';
    const result = {
      complete: outgoing ? '发送完成' : '接收完成',
      cancelled: '已取消',
      expired: '等待超时',
      rejected: '对方已拒绝',
      failed: '传输失败'
    }[transfer.status] || '传输结束';
    const size = transfer.totalSize ? ' · ' + formatSize(transfer.totalSize) : '';
    const count = transfer.isFolder && transfer.fileCount ? ' · ' + transfer.fileCount + ' 个文件' : '';
    const stored = this.storeMessage({
      id: 'transfer:' + transfer.transferId,
      replaceExisting: true,
      msgType: 'transfer',
      transfer,
      content: (outgoing ? '已向 ' + who + ' 发送' : '已接收来自 ' + who + ' 的') + label + '「' + name + '」' + count + size + ' · ' + result,
      timestamp: transfer.updatedAt || stamp(),
      to_ip: contact.ip,
      from_ip: contact.ip,
      fingerprint: contact.fingerprint
    }, outgoing ? 'outgoing' : 'incoming', outgoing ? 'sent' : 'received', contact);
    if (stored) this.emit('message', stored);
    return stored;
  }

  toWire(message) {
    return {
      type: 'MSG',
      app: APP_NAMESPACE,
      id: message.id,
      from_ip: message.from_ip,
      from_id: this.identity.fingerprint,
      addresses: this.advertisedAddresses(),
      from_user: message.from_user,
      to_ip: message.to_ip,
      content: message.content,
      msgType: message.msgType,
      timestamp: message.timestamp,
      groupId: message.groupId || '',
      groupName: message.groupName || '',
      groupMembers: Array.isArray(message.groupMembers) ? message.groupMembers.slice() : [],
      controlPort: this.controlPort,
      dataPort: this.dataPort,
      port: this.getPort(),
      caps: CAP_REVERSE_QUEUE
    };
  }

  async sendMessage(toIP, content, type, options) {
    const contact = this.resolveContact(toIP);
    if (!contact) throw new Error('联系人不存在');
    const msgType = ['text', 'markdown', 'code', 'image', 'system'].includes(type) ? type : 'text';
    const text = content == null ? '' : String(content);
    if (!text.trim()) throw new Error('消息内容不能为空');
    if (msgType === 'image') {
      if (!/^data:image\//.test(text) && !/^https?:\/\//.test(text)) {
        throw new Error('图片必须是 data:image/... 或 http(s) 地址');
      }
      if (text.length > MAX_INLINE_IMAGE * 2) throw new Error('图片超过 4 MB 限制');
    } else if (text.length > MAX_TEXT) {
      throw new Error('消息内容过长');
    }

    const message = this.envelope('MSG', {
      id: newId(8),
      to_ip: contact.ip,
      content: text,
      msgType,
      groupId: options && options.groupId || '',
      groupName: options && options.groupName || '',
      groupMembers: options && Array.isArray(options.groupMembers) ? options.groupMembers.slice() : []
    });
    const stored = this.storeMessage(message, 'outgoing', 'queued', contact);
    this.emit('message', stored);
    const delivered = await this.flushQueue(contact.deviceId);
    if (!delivered.ok && this.requestPull(contact)) {
      /* 对端连得进来就走反向通道取队列，不用等下一轮心跳。 */
      setTimeout(() => { this.flushQueue(contact.deviceId).catch(() => { }); }, 800);
    }
    const current = (this.messages[contact.deviceId] || []).find(item => item.id === stored.id) || stored;
    return {
      ok: true,
      queued: current.status === 'queued',
      canceled: current.status === 'canceled',
      pending: this.pendingCount(contact.deviceId),
      error: current.status === 'queued' ? delivered.error : '',
      channel: delivered.channel || '',
      message: current
    };
  }

  pendingCount(ip) {
    ip = this.historyKey(ip);
    const lists = ip ? [this.messages[ip] || []] : Object.values(this.messages);
    let total = 0;
    for (const list of lists) {
      total += list.filter(item => item.direction === 'outgoing' && item.status === 'queued').length;
    }
    return total;
  }

  /**
   * @returns {{ok:boolean, sent:number, pending:number, error:string, channel:string}}
   */
  async flushQueue(ip) {
    ip = this.historyKey(ip);
    const contact = this.resolveContact(ip);
    const pending = () => this.pendingCount(ip);
    if (!contact) return { ok: false, sent: 0, pending: pending(), error: '联系人不存在', channel: '' };
    if (!this.hasQueued(ip)) return { ok: true, sent: 0, pending: 0, error: '', channel: '' };
    if (this.flushing.has(ip)) return { ok: false, sent: 0, pending: pending(), error: '正在发送中', channel: '' };
    if (contact.status !== 'online' && contact.reachable !== true) {
      return { ok: false, sent: 0, pending: pending(), error: '对方当前离线，消息将在上线后自动发送', channel: '' };
    }

    this.flushing.add(ip);
    let sent = 0;
    let failure = '';
    try {
      const history = this.messages[ip] || [];
      for (const message of history.slice()) {
        if (message.direction !== 'outgoing' || message.status !== 'queued') continue;
        if (this.inflight.has(message.id)) continue;
        this.inflight.add(message.id);
        let result;
        try {
          result = await this.exchangeControl(contact, this.toWire(message), CONTROL_TIMEOUT);
        } finally {
          this.inflight.delete(message.id);
        }
        message.attempts = (message.attempts || 0) + 1;
        message.lastAttempt = Date.now();
        if (!result.ok) {
          message.lastError = result.error || '控制通道不可达';
          failure = message.lastError;
          this.emit('message', message);
          this.emitContact(ip);
          break;
        }
        message.status = 'sent';
        message.lastError = '';
        sent += 1;
        this.emit('message', message);
      }
    } finally {
      this.flushing.delete(ip);
      this.saveMessagesSoon();
      this.emitContact(ip);
    }
    return { ok: !failure, sent, pending: pending(), error: failure, channel: failure ? '' : 'direct' };
  }

  async retryMessage(contactIP, messageId) {
    contactIP = this.historyKey(contactIP);
    const list = this.messages[contactIP] || [];
    const message = list.find(item => item.id === messageId && item.direction === 'outgoing');
    if (!message) return { ok: false, error: '消息不存在' };
    if (message.status === 'sent') return { ok: true, already: true, message };
    /* 正在控制通道上传输的消息不能重复触发，否则会绕过 inflight 去重。 */
    if (this.inflight.has(message.id)) return { ok: false, error: '消息正在发送中', message };
    message.status = 'queued';
    message.lastError = '';
    message.canceledAt = 0;
    this.emit('message', message);
    this.emitContact(contactIP);
    this.saveMessagesSoon();
    const result = await this.flushQueue(contactIP);
    if (!result.ok) {
      const contact = this.resolveContact(contactIP);
      if (contact) this.requestPull(contact);
    }
    return { ok: result.ok, queued: result.pending > 0, error: result.error, message };
  }

  async retryAllQueued(contactIP) {
    if (contactIP) contactIP = this.historyKey(contactIP);
    const targets = contactIP
      ? [contactIP]
      : this.contacts.filter(item => this.hasQueued(item.deviceId)).map(item => item.deviceId);
    let sent = 0;
    let error = '';
    for (const ip of targets) {
      const result = await this.flushQueue(ip);
      sent += result.sent;
      if (!result.ok) {
        error = error || result.error;
        const contact = this.resolveContact(ip);
        if (contact) this.requestPull(contact);
      }
    }
    return { ok: !error, sent, pending: this.pendingCount(contactIP || ''), error };
  }

  cancelMessage(contactIP, messageId) {
    contactIP = this.historyKey(contactIP);
    const list = this.messages[contactIP] || [];
    const message = list.find(item => item.id === messageId && item.direction === 'outgoing');
    if (!message) return { ok: false, error: '消息不存在' };
    if (message.status === 'sent') return { ok: false, error: '消息已发出，无法取消' };
    if (message.status === 'canceled') return { ok: true, already: true, message };
    /* 已交给控制通道的消息可能已经送达，此时取消只会造成“界面已取消、实际已收到”的假象。 */
    if (this.inflight.has(message.id)) return { ok: false, error: '消息正在发送中，请稍后再试', message };
    message.status = 'canceled';
    message.canceledAt = Date.now();
    message.lastError = '';
    this.emit('message', message);
    this.emitContact(contactIP);
    this.saveMessagesSoon();
    return { ok: true, message, pending: this.pendingCount(contactIP) };
  }

  cancelAllQueued(contactIP) {
    if (contactIP) contactIP = this.historyKey(contactIP);
    const targets = contactIP ? [contactIP] : Object.keys(this.messages);
    let canceled = 0;
    for (const ip of targets) {
      for (const message of this.messages[ip] || []) {
        if (message.direction !== 'outgoing' || message.status !== 'queued') continue;
        /* 正在传输的那条可能已经到达对端，不能标成已取消。 */
        if (this.inflight.has(message.id)) continue;
        message.status = 'canceled';
        message.canceledAt = Date.now();
        message.lastError = '';
        canceled += 1;
        this.emit('message', message);
      }
      if (canceled) this.emitContact(ip);
    }
    if (canceled) this.saveMessagesSoon();
    return { ok: true, canceled, pending: this.pendingCount(contactIP || '') };
  }

  async probeContact(ip) {
    ip = this.historyKey(ip);
    const contact = this.resolveContact(ip);
    if (!contact) return { ok: false, reachable: false, error: '联系人不存在' };
    const result = await this.exchangeControl(contact, this.envelope('HEARTBEAT'));
    this.setTransport(ip, result.ok, result.error);
    if (result.ok) {
      contact.lastSeen = Date.now();
      const flushed = await this.flushQueue(ip);
      return {
        ok: true, reachable: true, error: '',
        sent: flushed.sent, pending: flushed.pending,
        contact: this.publicContact(contact)
      };
    }
    return {
      ok: false, reachable: false, error: result.error,
      pending: this.pendingCount(ip),
      contact: this.publicContact(contact)
    };
  }

  rememberIncoming(ip, id, fingerprint) {
    const key = cleanFingerprint(fingerprint) || this.historyKey(ip);
    let set = this.recentIncoming.get(key);
    if (!set) {
      set = new Set();
      this.recentIncoming.set(key, set);
    }
    if (set.has(id)) return false;
    set.add(id);
    if (set.size > 400) {
      const first = set.values().next().value;
      set.delete(first);
    }
    return true;
  }

  receiveMessage(message) {
    if (!net.isIPv4(String(message.from_ip || ''))) return false;
    if (message.msgType === 'clipboard') return this.receiveClipboard(message);
    if (message.groupId) return this.receiveGroupMessage(message);
    const id = String(message.id || newId(8));
    if (!id || id.length > 128) return false;
    const contact = this.touch({
      ip: message.from_ip,
      addresses: message.addresses,
      username: message.from_user,
      peerAvatar: message.avatar,
      controlPort: message.controlPort,
      dataPort: message.dataPort,
      caps: message.caps,
      signPublicJwk: message.signPublicJwk,
      exchangePublicJwk: message.exchangePublicJwk,
      fingerprint: message.fingerprint,
      source: 'discovery',
      /* 控制连接上的交互已由调用方负责补发，这里只更新联系人。 */
      skipFlush: true
    });
    if (!contact) return false;
    if (!this.rememberIncoming(message.from_ip, id, message.fingerprint)) return false;
    const stored = this.storeMessage(Object.assign({}, message, { id }), 'incoming', 'received', contact);
    if (!stored) return false;
    if (contact && stored.msgType !== 'system') {
      contact.unread = (contact.unread || 0) + 1;
      this.emit('contact', { action: 'upsert', contact: this.publicContact(contact) });
    }
    this.emit('message', stored);
    return true;
  }

  getMessages(contactIP, markRead) {
    const key = this.historyKey(contactIP);
    const list = this.messages[key] || [];
    /* 后台预取不能顺手清零未读：只有界面真正展示该会话时才传 markRead。 */
    if (markRead !== false) {
      const contact = this.resolveContact(key);
      if (contact && contact.unread) {
        contact.unread = 0;
        this.emit('contact', { action: 'upsert', contact: this.publicContact(contact) });
      }
    }
    return list.filter(item => !item.groupId).slice();
  }

  clearMessages(contactIP) {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const previous = this.messages;
    const next = contactIP ? Object.assign({}, previous) : {};
    if (contactIP) {
      const contact = this.resolveContact(contactIP);
      const keys = contact ? [contact.deviceId] : [this.historyKey(contactIP)];
      for (const key of keys) delete next[key];
    }
    this.messages = next;
    if (!this.saveMessages()) {
      this.messages = previous;
      return { ok: false, error: '聊天记录保存失败，请检查数据目录权限' };
    }
    return { ok: true };
  }

  /* --------------------------------------------------------------- state */

  getState() {
    const transfers = this.transferManager.list();
    return {
      running: this.running,
      username: this.config.username,
      ip: primaryIPv4(this.config.bindIP),
      bindIP: this.config.bindIP || '',
      port: this.getPort(),
      controlPort: this.controlPort,
      dataPort: this.dataPort,
      securityFingerprint: this.identity.fingerprint,
      protocol: PROTOCOL_VERSION,
      deviceFingerprint: this.identity.fingerprint,
      contacts: this.contacts.length,
      online: this.contacts.filter(item => item.status === 'online').length,
      pending: this.pendingCount(),
      unreachable: this.contacts.filter(item => item.status === 'online' && item.reachable === false).length,
      groups: this.getGroups(),
      endpoints: this.getEndpoints(),
      recent: this.getRecent(30),
      clipboard: this.getClipboardState(),
      discovery: this.getDiscoveryDiagnostics(),
      transfers
    };
  }
  /* ------------------------------------------------------------- history */

  loadMessages() {
    let raw = null;
    try {
      raw = fs.readFileSync(this.messagesFile, 'utf8');
    } catch {
      return {};
    }
    if (!raw.trim()) return {};
    let text = this.unseal(raw);
    if (!text) {
      /* 兼容早期明文存档；如果也不是 JSON，说明这份密文已无法用当前密钥解开。 */
      text = raw;
    }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        this.lockHistory();
        return {};
      }
      const out = {};
      for (const key of Object.keys(data)) {
        if (!Array.isArray(data[key])) continue;
        out[key] = data[key]
          .filter(item => item && typeof item === 'object')
          .slice(-MAX_HISTORY)
          .map(item => {
            const deviceId = cleanFingerprint(item.deviceId);
            const contact = deviceId
              ? this.contacts.find(entry => entry.fingerprint === deviceId)
              : this.resolveContact(key);
            return {
              id: item.id || newId(8),
              contactIP: contact ? contact.ip : String(item.contactIP || key),
              deviceId: contact ? contact.deviceId : deviceId,
              from_ip: item.from_ip || '',
              from_user: item.from_user || '',
              to_ip: item.to_ip || key,
              content: item.content == null ? '' : String(item.content),
              msgType: item.msgType || 'text',
              transfer: (item.msgType === 'transfer') ? cleanTransferNote(item.transfer) : null,
              timestamp: Number(item.timestamp) || 0,
              direction: item.direction === 'outgoing' ? 'outgoing' : 'incoming',
              status: ['queued', 'sent', 'canceled'].includes(item.status)
                ? item.status
                : (item.direction === 'outgoing' ? 'sent' : 'received'),
              attempts: Number(item.attempts) || 0,
              lastAttempt: Number(item.lastAttempt) || 0,
              lastError: item.lastError ? String(item.lastError) : '',
              canceledAt: Number(item.canceledAt) || 0,
              groupId: /^[A-Za-z0-9_-]{1,128}$/.test(String(item.groupId || '')) ? String(item.groupId) : '',
              groupName: cleanGroupName(item.groupName),
              groupMembers: Array.isArray(item.groupMembers)
                ? [...new Set(item.groupMembers.map(cleanFingerprint).filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
                : []
            };
          });
      }
      return out;
    } catch {
      this.lockHistory();
      return {};
    }
  }

  lockHistory() {
    if (this.historyLocked) return;
    this.historyLocked = true;
    this.issue('聊天记录无法解密（会话密钥缺失或已更换），原文件会被保留备份，新消息仍可正常保存');
  }

  saveMessages() {
    try {
      if (this.historyLocked) {
        /* 先给旧密文留档再写新文件：绝不能让一次保存把用户唯一的历史副本覆盖掉。 */
        const backup = this.messagesFile + '.locked-' + Date.now();
        try {
          fs.renameSync(this.messagesFile, backup);
        } catch (err) {
          this.issue('旧的聊天记录无法解密，也无法备份：' + err.message + '；为避免覆盖，本次未写入新记录');
          return false;
        }
        this.historyLocked = false;
      }
      atomicWrite(this.messagesFile, this.seal(JSON.stringify(this.messages)));
      return true;
    } catch {
      return false;
    }
  }

  saveMessagesSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveMessages();
    }, 400);
  }

  loadCollaboration() {
    const empty = { groups: [], deletedGroupIds: [], endpoints: [], groupMessages: {}, clipboardEnabled: false };
    let raw;
    try { raw = fs.readFileSync(this.collaborationFile, 'utf8'); } catch { return empty; }
    const text = this.unseal(raw);
    if (!text) {
      this.issue('协同记录无法解密，原文件已保留；群聊与端点配置将使用空状态');
      return empty;
    }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('格式无效');
      const groups = Array.isArray(data.groups) ? data.groups.slice(0, MAX_GROUPS).map(group => ({
        id: /^[A-Za-z0-9_-]{1,128}$/.test(String(group && group.id)) ? String(group.id) : '',
        name: cleanGroupName(group && group.name),
        members: Array.isArray(group && group.members)
          ? [...new Set(group.members.map(cleanFingerprint).filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
          : [],
        createdAt: Number(group && group.createdAt) || 0,
        updatedAt: Number(group && group.updatedAt) || 0,
        unread: Math.max(0, Number(group && group.unread) || 0)
      })).filter(group => group.id && group.name && group.members.length >= 2) : [];
      const endpoints = Array.isArray(data.endpoints) ? data.endpoints.slice(0, MAX_ENDPOINTS).map(item => ({
        ip: net.isIPv4(String(item && item.ip)) ? String(item.ip) : '',
        port: Number(item && item.port) || 0,
        controlPort: Number(item && item.controlPort) || 0,
        dataPort: Number(item && item.dataPort) || 0,
        label: String(item && item.label || '').trim().slice(0, 40),
        fingerprint: cleanFingerprint(item && item.fingerprint),
        username: String(item && item.username || '').slice(0, 64),
        reachable: item && item.reachable === true ? true : (item && item.reachable === false ? false : null),
        error: String(item && item.error || '').slice(0, 300),
        lastChecked: Number(item && item.lastChecked) || 0
      })).filter(item => item.ip && item.controlPort >= 1024 && item.controlPort <= 65535) : [];
      const groupMessages = {};
      if (data.groupMessages && typeof data.groupMessages === 'object' && !Array.isArray(data.groupMessages)) {
        for (const [id, list] of Object.entries(data.groupMessages)) {
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !Array.isArray(list)) continue;
          groupMessages[id] = list.filter(item => item && typeof item === 'object').slice(-MAX_HISTORY).map(item => ({
            id: String(item.id || newId(8)),
            groupId: id,
            groupName: cleanGroupName(item.groupName),
            senderFingerprint: cleanFingerprint(item.senderFingerprint),
            from_ip: net.isIPv4(String(item.from_ip)) ? String(item.from_ip) : '',
            from_user: String(item.from_user || '').slice(0, 64),
            content: String(item.content || ''),
            msgType: ['text', 'markdown', 'code', 'image'].includes(item.msgType) ? item.msgType : 'text',
            timestamp: Number(item.timestamp) || 0,
            direction: item.direction === 'outgoing' ? 'outgoing' : 'incoming',
            status: ['queued', 'sent', 'canceled'].includes(item.status) ? item.status : 'received',
            recipientCount: Math.max(0, Number(item.recipientCount) || 0),
            deliveries: Array.isArray(item.deliveries) ? item.deliveries.slice(0, MAX_GROUP_MEMBERS).map(delivery => ({
              fingerprint: cleanFingerprint(delivery && delivery.fingerprint),
              messageId: String(delivery && delivery.messageId || '').slice(0, 128),
              status: ['queued', 'sent', 'canceled'].includes(delivery && delivery.status) ? delivery.status : 'queued',
              error: String(delivery && delivery.error || '').slice(0, 300)
            })).filter(delivery => delivery.fingerprint && delivery.messageId) : []
          }));
        }
      }
      const deletedGroupIds = Array.isArray(data.deletedGroupIds)
        ? [...new Set(data.deletedGroupIds.map(id => /^[A-Za-z0-9_-]{1,128}$/.test(String(id)) ? String(id) : '').filter(Boolean))]
          .slice(-MAX_GROUPS)
        : [];
      return { groups, deletedGroupIds, endpoints, groupMessages, clipboardEnabled: data.clipboardEnabled === true };
    } catch {
      this.issue('协同记录格式损坏，原文件已保留；群聊与端点配置将使用空状态');
      return empty;
    }
  }

  saveCollaboration() {
    try {
      atomicWrite(this.collaborationFile, this.seal(JSON.stringify(this.collaboration)), 0o600);
      return true;
    } catch {
      return false;
    }
  }

  publicGroup(group) {
    const members = (group.members || []).map(fingerprint => {
      const contact = this.contacts.find(item => item.fingerprint === fingerprint);
      return contact ? this.publicContact(contact) : { fingerprint, username: '未知设备', ip: '', status: 'offline' };
    });
    const list = this.collaboration.groupMessages[group.id] || [];
    return {
      id: group.id,
      name: group.name,
      members,
      memberCount: members.length,
      onlineCount: members.filter(item => item.status === 'online').length,
      unread: Number(group.unread) || 0,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt || (list.length ? list[list.length - 1].timestamp : 0)
    };
  }

  getGroups() {
    return this.collaboration.groups.map(group => this.publicGroup(group));
  }

  createGroup(name, members) {
    const groupName = cleanGroupName(name);
    if (!groupName) throw new Error('讨论组名称不能为空');
    if (this.collaboration.groups.length >= MAX_GROUPS) throw new Error('讨论组数量已达上限');
    const fingerprints = [...new Set((Array.isArray(members) ? members : [])
      .map(value => cleanFingerprint(typeof value === 'string' ? this.resolveContact(value)?.fingerprint || value : value))
      .filter(fingerprint => fingerprint && fingerprint !== this.identity.fingerprint))];
    if (fingerprints.length < 2) throw new Error('讨论组至少需要两名联系人');
    const now = Date.now();
    const group = {
      id: newId(12), name: groupName,
      members: [this.identity.fingerprint].concat(fingerprints.slice(0, MAX_GROUP_MEMBERS - 1)),
      createdAt: now, updatedAt: now, unread: 0
    };
    this.collaboration.groups.push(group);
    this.collaboration.groupMessages[group.id] = [];
    if (!this.saveCollaboration()) throw new Error('讨论组保存失败，请检查数据目录权限');
    this.emit('groups-changed', { action: 'upsert', group: this.publicGroup(group) });
    return { ok: true, group: this.publicGroup(group) };
  }

  deleteGroup(groupId) {
    const id = String(groupId || '');
    const before = this.collaboration.groups.length;
    this.collaboration.groups = this.collaboration.groups.filter(group => group.id !== id);
    delete this.collaboration.groupMessages[id];
    if (this.collaboration.groups.length === before) throw new Error('讨论组不存在');
    this.collaboration.deletedGroupIds = [...new Set((this.collaboration.deletedGroupIds || []).concat(id))].slice(-MAX_GROUPS);
    if (!this.saveCollaboration()) throw new Error('讨论组删除失败，请检查数据目录权限');
    for (const list of Object.values(this.messages)) {
      for (const message of list) {
        if (message.groupId === id && message.direction === 'outgoing' && message.status === 'queued') {
          message.status = 'canceled';
          message.canceledAt = Date.now();
        }
      }
    }
    this.saveMessages();
    this.emit('groups-changed', { action: 'remove', groupId: id });
    return { ok: true };
  }

  clearGroupMessages(groupId) {
    const group = this.collaboration.groups.find(item => item.id === String(groupId || ''));
    if (!group) throw new Error('讨论组不存在');
    this.collaboration.groupMessages[group.id] = [];
    group.unread = 0;
    group.updatedAt = Date.now();
    if (!this.saveCollaboration()) throw new Error('群聊记录清空失败，请检查数据目录权限');
    this.emit('groups-changed', { action: 'update', group: this.publicGroup(group) });
    return { ok: true };
  }

  getGroupMessages(groupId, markRead) {
    const group = this.collaboration.groups.find(item => item.id === String(groupId || ''));
    if (!group) throw new Error('讨论组不存在');
    if (markRead !== false && group.unread) {
      group.unread = 0;
      this.saveCollaboration();
      this.emit('groups-changed', { action: 'update', group: this.publicGroup(group) });
    }
    return (this.collaboration.groupMessages[group.id] || []).slice();
  }

  storeGroupMessage(group, message, direction, status) {
    const stored = {
      id: message.id || newId(8),
      groupId: group.id,
      groupName: group.name,
      senderFingerprint: cleanFingerprint(message.senderFingerprint),
      from_ip: message.from_ip || '',
      from_user: message.from_user || '',
      content: String(message.content || ''),
      msgType: ['text', 'markdown', 'code', 'image'].includes(message.msgType) ? message.msgType : 'text',
      timestamp: Number(message.timestamp) || Date.now(),
      direction,
      status: status || (direction === 'outgoing' ? 'sent' : 'received'),
      recipientCount: direction === 'outgoing' ? Math.max(0, Number(message.recipientCount) || 0) : 0,
      deliveries: direction === 'outgoing' && Array.isArray(message.deliveries)
        ? message.deliveries.slice(0, MAX_GROUP_MEMBERS).map(delivery => ({
          fingerprint: cleanFingerprint(delivery.fingerprint),
          messageId: String(delivery.messageId || '').slice(0, 128),
          status: ['queued', 'sent', 'canceled'].includes(delivery.status) ? delivery.status : 'queued',
          error: String(delivery.error || '').slice(0, 300)
        })).filter(delivery => delivery.fingerprint && delivery.messageId)
        : []
    };
    const list = this.collaboration.groupMessages[group.id] || (this.collaboration.groupMessages[group.id] = []);
    if (!list.some(item => item.id === stored.id)) list.push(stored);
    if (list.length > MAX_HISTORY) list.splice(0, list.length - MAX_HISTORY);
    group.updatedAt = stored.timestamp;
    this.saveCollaboration();
    return stored;
  }

  updateGroupDelivery(message) {
    if (!message || !message.groupId || !message.id) return;
    const list = this.collaboration.groupMessages[message.groupId] || [];
    const stored = list.find(item => (item.deliveries || []).some(delivery => delivery.messageId === message.id));
    if (!stored) return;
    let changed = false;
    for (const delivery of stored.deliveries) {
      if (delivery.messageId !== message.id) continue;
      const status = ['queued', 'sent', 'canceled'].includes(message.status) ? message.status : delivery.status;
      const error = String(message.lastError || '').slice(0, 300);
      if (delivery.status !== status || delivery.error !== error) {
        delivery.status = status;
        delivery.error = error;
        changed = true;
      }
    }
    if (!changed) return;
    stored.status = stored.deliveries.some(item => item.status === 'queued') ? 'queued'
      : (stored.deliveries.some(item => item.status === 'canceled') ? 'canceled' : 'sent');
    this.saveCollaboration();
    this.emit('group-message', stored);
    const group = this.collaboration.groups.find(item => item.id === stored.groupId);
    if (group) this.emit('groups-changed', { action: 'update', group: this.publicGroup(group) });
  }

  async sendGroupMessage(groupId, content, type) {
    const group = this.collaboration.groups.find(item => item.id === String(groupId || ''));
    if (!group) throw new Error('讨论组不存在');
    const msgType = ['text', 'markdown', 'code', 'image'].includes(type) ? type : 'text';
    const text = content == null ? '' : String(content);
    if (!text.trim()) throw new Error('消息内容不能为空');
    if (text.length > MAX_TEXT) throw new Error('消息内容过长');
    if (msgType === 'image' && text.length > MAX_INLINE_IMAGE * 2) throw new Error('图片超过 4 MB 限制');
    const message = this.envelope('MSG', {
      id: newId(8), content: text, msgType,
      groupId: group.id, groupName: group.name,
      groupMembers: group.members.slice(),
      senderFingerprint: this.identity.fingerprint
    });
    const deliveries = [];
    const results = [];
    for (const fingerprint of group.members) {
      if (fingerprint === this.identity.fingerprint) continue;
      const contact = this.contacts.find(item => item.fingerprint === fingerprint);
      if (!contact) {
        deliveries.push({ fingerprint, messageId: '', status: 'canceled', error: '联系人不存在' });
        results.push({ fingerprint, ok: false, error: '联系人不存在' });
        continue;
      }
      const result = await this.sendMessage(contact.deviceId, text, msgType, {
        groupId: group.id, groupName: group.name, groupMembers: group.members.slice()
      });
      deliveries.push({
        fingerprint,
        messageId: result.message.id,
        status: result.canceled ? 'canceled' : (result.queued ? 'queued' : 'sent'),
        error: result.error || ''
      });
      results.push({ fingerprint, ip: contact.ip, ok: !result.queued, queued: result.queued, error: result.error || '' });
    }
    message.recipientCount = deliveries.length;
    message.deliveries = deliveries;
    const stored = this.storeGroupMessage(group, message, 'outgoing',
      deliveries.some(item => item.status === 'queued') ? 'queued'
        : (deliveries.some(item => item.status === 'canceled') ? 'canceled' : 'sent'));
    this.emit('group-message', stored);
    return { ok: true, message: stored, results, pending: results.filter(item => item.queued || !item.ok).length };
  }

  receiveGroupMessage(message) {
    const groupId = String(message.groupId || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(groupId)) return false;
    if (!this.rememberIncoming(message.from_ip, message.id, message.fingerprint)) return false;
    const members = Array.isArray(message.groupMembers)
      ? [...new Set(message.groupMembers.map(cleanFingerprint).filter(Boolean))].slice(0, MAX_GROUP_MEMBERS)
      : [];
    const senderFingerprint = cleanFingerprint(message.fingerprint);
    if (members.length < 2 || !members.includes(senderFingerprint) || !members.includes(this.identity.fingerprint)) return false;
    const text = String(message.content || '');
    if (!text.trim() || text.length > MAX_TEXT) return false;
    if (!['text', 'markdown', 'code', 'image'].includes(message.msgType)) return false;
    const contact = this.touch({
      ip: message.from_ip, addresses: message.addresses, username: message.from_user,
      peerAvatar: message.avatar, controlPort: message.controlPort, dataPort: message.dataPort,
      caps: message.caps, signPublicJwk: message.signPublicJwk,
      exchangePublicJwk: message.exchangePublicJwk, fingerprint: message.fingerprint,
      source: 'discovery', skipFlush: true
    });
    if (!contact) return false;
    let group = this.collaboration.groups.find(item => item.id === groupId);
    if (!group) {
      if ((this.collaboration.deletedGroupIds || []).includes(groupId)) return false;
      if (this.collaboration.groups.length >= MAX_GROUPS) return false;
      group = {
        id: groupId, name: cleanGroupName(message.groupName) || '讨论组', members,
        createdAt: Date.now(), updatedAt: Date.now(), unread: 0
      };
      this.collaboration.groups.push(group);
      this.collaboration.groupMessages[groupId] = [];
    } else {
      if (!group.members.includes(senderFingerprint)) return false;
      if (!group.name && message.groupName) group.name = cleanGroupName(message.groupName);
    }
    const stored = this.storeGroupMessage(group, Object.assign({}, message, {
      senderFingerprint
    }), 'incoming', 'received');
    group.unread = (group.unread || 0) + 1;
    this.saveCollaboration();
    this.emit('groups-changed', { action: 'upsert', group: this.publicGroup(group) });
    this.emit('group-message', stored);
    return true;
  }

  probeDiscovery(ip, port, timeout) {
    return new Promise(resolve => {
      const socket = dgram.createSocket('udp4');
      const scanToken = crypto.randomBytes(16).toString('hex');
      let settled = false;
      let timer = null;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch { }
        resolve(value);
      };
      socket.once('error', () => finish({ ok: false, error: 'UDP 发现探测失败' }));
      socket.on('message', (raw, rinfo) => {
        if (rinfo.address !== ip) return;
        let data;
        try { data = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (!data || !['HELLO', 'NAMECARD', 'PONG'].includes(data.type) || data.scanToken !== scanToken) return;
        const opened = this.unprotectControl(data, rinfo.address);
        if (!opened) return;
        finish({ ok: true, reply: opened.message });
      });
      timer = setTimeout(() => finish({ ok: false, error: 'UDP 发现超时（检查发现端口、路由或防火墙）' }), timeout || 1500);
      socket.bind(0, this.config.bindIP || '0.0.0.0', () => {
        try {
          const message = this.envelope('PING', {
            scanToken,
            from_ip: this.localAddressForPeer(ip)
          });
          const payload = Buffer.from(JSON.stringify(this.protectControl(message)));
          socket.send(payload, port, ip, err => {
            if (err) finish({ ok: false, error: 'UDP 发送失败：' + err.message });
          });
        } catch {
          finish({ ok: false, error: 'UDP 发现报文生成失败' });
        }
      });
    });
  }

  async diagnoseEndpoint(ip, port, controlPort) {
    const discoveryPort = Number(port) || this.getPort();
    const tcpPort = Number(controlPort) || (discoveryPort + 1);
    const [udp, tcp] = await Promise.all([
      this.probeDiscovery(ip, discoveryPort),
      this.probeControl(ip, tcpPort)
    ]);
    const identityMismatch = !!(udp.ok && tcp.ok && udp.reply.fingerprint !== tcp.reply.fingerprint);
    const reply = identityMismatch ? null : (udp.reply && udp.ok) ? udp.reply : (tcp.reply && tcp.ok ? tcp.reply : null);
    const errors = [udp.ok ? '' : udp.error, tcp.ok ? '' : tcp.error].filter(Boolean).join('；');
    return {
      ok: !identityMismatch && !!(udp.ok || tcp.ok),
      identityMismatch,
      ip,
      port: discoveryPort,
      controlPort: tcpPort,
      dataPort: Number(reply && reply.dataPort) || (discoveryPort + 2),
      discovery: udp,
      control: tcp,
      error: identityMismatch ? 'UDP 与 TCP 返回的设备身份不一致' : errors,
      reply
    };
  }

  getEndpoints() {
    return this.collaboration.endpoints.map(item => Object.assign({}, item));
  }

  async saveEndpoint(input) {
    const opts = input || {};
    const ip = String(opts.ip || '').trim();
    if (!net.isIPv4(ip)) throw new Error('请输入有效的 IPv4 地址');
    const port = Number(opts.port) || this.getPort();
    if (!Number.isInteger(port) || port < 1024 || port > 64998) throw new Error('发现端口需在 1024-64998 之间');
    const controlPort = Number(opts.controlPort) || (port + 1);
    if (!Number.isInteger(controlPort) || controlPort < 1024 || controlPort > 65535) throw new Error('控制端口无效');
    const label = String(opts.label || '').trim().slice(0, 40);
    const result = await this.diagnoseEndpoint(ip, port, controlPort);
    if (result.identityMismatch) throw new Error(result.error);
    const reply = result.reply;
    if (reply) {
      if (!this.forgetDeletedPeer(reply)) throw new Error('联系人恢复失败，请检查数据目录权限');
      const contact = this.touch({
        ip,
        addresses: reply.addresses,
        username: reply.from_user || label || ip,
        peerAvatar: reply.avatar,
        controlPort: result.controlPort,
        dataPort: result.dataPort,
        port,
        caps: reply.caps,
        signPublicJwk: reply.signPublicJwk,
        exchangePublicJwk: reply.exchangePublicJwk,
        fingerprint: reply.fingerprint,
        lastSeen: Date.now(),
        source: 'manual'
      }, { allowSelf: true, allowDeleted: true });
      if (contact) this.setTransport(contact.deviceId, result.control.ok, result.control.error);
    }
    const endpoint = {
      ip, port, controlPort, dataPort: result.dataPort, label,
      fingerprint: cleanFingerprint(reply && reply.fingerprint),
      username: String(reply && reply.from_user || '').slice(0, 64),
      reachable: result.control.ok === true,
      error: result.error,
      lastChecked: Date.now()
    };
    const index = this.collaboration.endpoints.findIndex(item => item.ip === ip && item.controlPort === controlPort);
    if (index >= 0) this.collaboration.endpoints[index] = endpoint;
    else {
      if (this.collaboration.endpoints.length >= MAX_ENDPOINTS) throw new Error('手动端点数量已达上限');
      this.collaboration.endpoints.push(endpoint);
    }
    if (!this.saveCollaboration()) throw new Error('端点保存失败，请检查数据目录权限');
    this.emit('endpoints-changed', { endpoints: this.getEndpoints() });
    return { ok: true, endpoint: Object.assign({}, endpoint), diagnosis: result };
  }

  async checkEndpoint(ip, controlPort) {
    const endpoint = this.collaboration.endpoints.find(item => item.ip === String(ip || '') &&
      (!controlPort || item.controlPort === Number(controlPort)));
    if (!endpoint) throw new Error('端点不存在');
    return this.saveEndpoint(endpoint);
  }

  removeEndpoint(ip, controlPort) {
    const before = this.collaboration.endpoints.length;
    this.collaboration.endpoints = this.collaboration.endpoints.filter(item => !(item.ip === String(ip || '') &&
      (!controlPort || item.controlPort === Number(controlPort))));
    if (this.collaboration.endpoints.length === before) throw new Error('端点不存在');
    if (!this.saveCollaboration()) throw new Error('端点删除失败，请检查数据目录权限');
    this.emit('endpoints-changed', { endpoints: this.getEndpoints() });
    return { ok: true };
  }

  getDiscoveryDiagnostics() {
    const address = server => {
      try { return server && server.address ? server.address() : null; } catch { return null; }
    };
    return {
      running: this.running,
      stack: this.getStack(),
      port: this.getPort(),
      bindIP: this.config.bindIP || '',
      multicast: MULTICAST_GROUP,
      interfaces: localIPv4s(false),
      listeners: {
        discovery: address(this.discoverySocket),
        control: address(this.controlServer),
        data: address(this.dataServer)
      },
      contacts: this.contacts.length,
      online: this.contacts.filter(item => item.status === 'online').length,
      unreachable: this.contacts.filter(item => item.reachable === false).length,
      securityCounts: Object.assign({}, this.securityCounts)
    };
  }

  getRecent(limit) {
    const items = [];
    for (const contact of this.contacts) {
      const history = this.messages[contact.deviceId] || [];
      const timestamp = history.reduce((latest, message) => Math.max(latest, Number(message.timestamp) || 0), contact.lastSeen || 0);
      if (!timestamp) continue;
      items.push({
        kind: 'contact', id: contact.deviceId, fingerprint: contact.fingerprint,
        title: contact.username || contact.ip, subtitle: contact.ip,
        timestamp, unread: contact.unread || 0
      });
    }
    for (const group of this.collaboration.groups) {
      items.push({
        kind: 'group', id: group.id, title: group.name,
        subtitle: group.members.length + ' 位成员', timestamp: group.updatedAt || group.createdAt || 0,
        unread: group.unread || 0
      });
    }
    for (const transfer of this.transferManager.list()) {
      items.push({
        kind: 'file', id: transfer.transferId, transferId: transfer.transferId,
        title: transfer.fileName || transfer.rootName || '文件',
        subtitle: (transfer.direction === 'send' ? '发送给 ' : '接收自 ') + (transfer.peerName || transfer.peer || '未知设备'),
        timestamp: transfer.updatedAt || transfer.createdAt || 0,
        status: transfer.status, isFolder: transfer.isFolder,
        canOpenFile: transfer.canOpenFile, canOpenDirectory: transfer.canOpenDirectory
      });
    }
    return items.filter(item => item.timestamp > 0)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, Math.max(1, Math.min(Number(limit) || 30, 100)));
  }

  setClipboardEnabled(enabled) {
    const value = !!enabled;
    if (this.collaboration.clipboardEnabled !== value) {
      this.collaboration.clipboardEnabled = value;
      if (!value) this.pendingClipboard.clear();
      if (!this.saveCollaboration()) throw new Error('剪贴板设置保存失败，请检查数据目录权限');
    }
    this.emit('clipboard-state', this.getClipboardState());
    return this.getClipboardState();
  }

  async readSystemClipboard() {
    return String(typeof this.readClipboard === 'function' ? await this.readClipboard() : '');
  }

  getClipboardState() {
    const now = Date.now();
    for (const [id, item] of this.pendingClipboard) {
      if (item.expiresAt <= now) this.pendingClipboard.delete(id);
    }
    return {
      enabled: this.collaboration.clipboardEnabled === true,
      available: typeof this.writeClipboard === 'function',
      pending: Array.from(this.pendingClipboard.values()).map(item => ({
        id: item.id,
        from_ip: item.from_ip,
        from_user: item.from_user,
        senderFingerprint: item.senderFingerprint,
        length: item.content.length,
        preview: item.content.slice(0, 500),
        timestamp: item.timestamp,
        expiresAt: item.expiresAt
      }))
    };
  }

  async sendClipboard(toIP, content) {
    const contact = this.resolveContact(toIP);
    if (!contact) throw new Error('联系人不存在');
    const text = String(content == null ? '' : content);
    if (!text.trim()) throw new Error('剪贴板内容不能为空');
    if (text.length > MAX_TEXT) throw new Error('剪贴板内容超过 256 KB 限制');
    const message = this.envelope('MSG', {
      id: newId(12), to_ip: contact.ip, content: text, msgType: 'clipboard',
      clipboardId: newId(12)
    });
    const result = await this.exchangeControl(contact, message);
    return { ok: result.ok, queued: false, length: text.length, error: result.error || '' };
  }

  receiveClipboard(message) {
    if (this.collaboration.clipboardEnabled !== true) return false;
    const id = String(message.clipboardId || message.id || '');
    const text = String(message.content || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !text.trim() || text.length > MAX_TEXT) return false;
    if (this.pendingClipboard.has(id)) return true;
    const fingerprint = cleanFingerprint(message.fingerprint);
    const contact = this.resolveContact(fingerprint || message.from_ip);
    if (!contact || contact.fingerprint !== fingerprint) return false;
    const now = Date.now();
    if (this.pendingClipboard.size >= 16) {
      const oldest = this.pendingClipboard.keys().next().value;
      this.pendingClipboard.delete(oldest);
    }
    const item = {
      id, content: text, from_ip: message.from_ip,
      from_user: message.from_user || contact.username,
      senderFingerprint: fingerprint, timestamp: now, expiresAt: now + 300000
    };
    this.pendingClipboard.set(id, item);
    this.emit('clipboard-request', this.getClipboardState().pending.find(pending => pending.id === id));
    return true;
  }

  async acceptClipboard(id) {
    const key = String(id || '');
    const item = this.pendingClipboard.get(key);
    if (!item) throw new Error('剪贴板请求不存在或已过期');
    if (typeof this.writeClipboard !== 'function') throw new Error('当前环境无法写入系统剪贴板');
    await this.writeClipboard(item.content);
    this.pendingClipboard.delete(key);
    this.emit('clipboard-state', this.getClipboardState());
    return { ok: true, length: item.content.length };
  }

  rejectClipboard(id) {
    const key = String(id || '');
    if (!this.pendingClipboard.delete(key)) return { ok: true, already: true };
    this.emit('clipboard-state', this.getClipboardState());
    return { ok: true };
  }

  /* ------------------------------------------------------------ transfers */

  async sendFileToContact(contact, filePath) {
    if (!filePath) throw new Error('未选择文件');
    const prepared = await this.transferManager.createSend({ contact, filePath });
    const request = this.envelope('FILE_REQ_V2', Object.assign({}, prepared.offer, {
      senderFingerprint: this.identity.fingerprint,
      signPublicJwk: this.identity.signPublicJwk,
      exchangePublicJwk: this.identity.exchangePublicJwk
    }));
    const ok = await this.sendControl(contact, request);
    return Object.assign({}, prepared.summary, {
      ok,
      queued: !ok,
      error: ok ? '' : '发送请求未获确认，任务已保留，可在传输列表中重试'
    });
  }

  async sendFile(toIP, filePath) {
    const contact = this.resolveContact(toIP);
    if (!contact) throw new Error('联系人不存在');
    const result = await this.sendFileToContact(contact, filePath);
    if (!result.ok) throw new Error(result.error);
    return result;
  }

  async sendFiles(targets, filePaths) {
    const contacts = [...new Map((Array.isArray(targets) ? targets : [])
      .map(value => this.resolveContact(value))
      .filter(Boolean)
      .map(contact => [contact.fingerprint || contact.ip, contact])).values()];
    if (!contacts.length) throw new Error('请至少选择一名联系人');
    if (contacts.length > MAX_GROUP_MEMBERS) throw new Error('一次最多群发给 64 名联系人');
    const paths = [...new Set((Array.isArray(filePaths) ? filePaths : []).map(value => String(value || '')).filter(Boolean))];
    if (!paths.length) throw new Error('未选择文件');
    if (paths.length > 32) throw new Error('一次最多群发 32 个文件或文件夹');
    const results = [];
    for (const filePath of paths) {
      for (const contact of contacts) {
        try {
          const result = await this.sendFileToContact(contact, filePath);
          results.push(Object.assign({ fingerprint: contact.fingerprint, contactIP: contact.ip }, result));
        } catch (err) {
          results.push({ fingerprint: contact.fingerprint, contactIP: contact.ip, filePath, ok: false, queued: false, error: err.message });
        }
      }
    }
    return {
      ok: results.every(item => item.ok),
      total: results.length,
      sent: results.filter(item => item.ok).length,
      pending: results.filter(item => item.queued).length,
      results
    };
  }

  async acceptFile(transferId, savePath) {
    const transfer = this.transferManager.get(transferId);
    if (!transfer) throw new Error('传输不存在');
    const planned = await this.transferManager.acceptReceive(transferId, savePath);
    const peer = transfer.peer || {};
    const ok = await this.sendControl(
      { ip: peer.ip || transfer.fromIP, controlPort: peer.controlPort || this.controlPort },
      this.envelope('FILE_ACCEPT_V2', { transferId, dataPort: this.dataPort })
    );
    if (!ok) {
      this.transferManager.pause(transferId);
      throw new Error('无法通知发送方，接收任务已保留');
    }
    return planned;
  }

  sweepAskedTransfers() {
    return this.transferManager.sweepAskedTransfers();
  }

  rejectFile(transferId) {
    const transfer = this.transferManager.get(transferId);
    if (!transfer) throw new Error('传输不存在');
    const peer = transfer.peer || {};
    this.transferManager.cancel(transferId, { reason: 'rejected' });
    this.sendControl(
      { ip: peer.ip || transfer.fromIP, controlPort: peer.controlPort || this.controlPort },
      this.envelope('FILE_REJECT_V2', { transferId })
    ).catch(() => { });
    return { ok: true };
  }

  listTransfers() {
    return this.transferManager.list();
  }

  resolveTransferOpenPath(transferId, kind) {
    return this.transferManager.resolveOpenPath(transferId, kind);
  }

  pauseTransfer(transferId) {
    return this.transferManager.pause(transferId);
  }

  resumeTransfer(transferId) {
    return this.transferManager.resume(transferId);
  }

  async cancelTransfer(transferId) {
    const transfer = this.transferManager.get(transferId);
    if (!transfer) throw new Error('传输不存在');
    const peer = transfer.peer || {};
    const result = await this.transferManager.cancel(transferId);
    this.sendControl(
      { ip: peer.ip || transfer.fromIP, controlPort: peer.controlPort || this.controlPort },
      this.envelope('FILE_CANCEL_V2', { transferId })
    ).catch(() => { });
    return result;
  }

  async retryTransfer(transferId) {
    const transfer = this.transferManager.get(transferId);
    if (!transfer) throw new Error('传输不存在');
    if (transfer.direction === 'send' && transfer.status === 'asked') {
      const offer = await this.transferManager.retryOffer(transferId);
      const peer = transfer.peer || {};
      const request = this.envelope('FILE_REQ_V2', Object.assign({}, offer, {
        signPublicJwk: this.identity.signPublicJwk,
        exchangePublicJwk: this.identity.exchangePublicJwk
      }));
      const ok = await this.sendControl(peer, request);
      if (!ok) throw new Error('发送请求仍未获确认，可稍后重试');
      return { ok: true, transferId, status: 'asked' };
    }
    return this.transferManager.retry(transferId);
  }

}

module.exports = { LanIM };
