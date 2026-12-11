'use strict';

/* Real TCP/UDP port forwarding. Rules are persisted in the same JSON store
   used by the rest of NetDeck; traffic is forwarded by ordinary Node
   sockets, so a failure (address in use, unreachable target) is reported as
   a failure instead of being simulated. */

const net = require('node:net');
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { bytes, clock } = require('./format');

const DEFAULT_CONNECT_TIMEOUT = 5000;
/* 一端关闭后留给另一端排空写缓冲的时间；超过它就硬关，避免半开连接一直占着计数。 */
const DEFAULT_DRAIN_TIMEOUT = 15000;
const UDP_IDLE_MS = 60000;

function integer(value, label, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(label + '必须是 ' + min + '–' + max + ' 之间的整数');
  return n;
}
function address(value, label, fallback) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text && fallback) return fallback;
  const family = net.isIP(text);
  if (family !== 4 && family !== 6) throw new Error(label + '必须是 IPv4 或 IPv6 地址');
  return text;
}
function socketType(ip) {
  return ip === '::' || net.isIP(ip) === 6 ? 'udp6' : 'udp4';
}
function text(value, fallback, max) {
  const s = String(value == null ? '' : value).trim();
  const result = s || fallback || '';
  return result.slice(0, max || 80);
}
function endpoint(ip, port) {
  const host = String(ip).includes(':') ? '[' + ip + ']' : ip;
  return host + ':' + port;
}
function newId() {
  return 'm' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
}

class MappingManager extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.runtimes = new Map();
    this.closed = false;
    this.loadRules();
  }

  loadRules() {
    const stored = this.store.get('mappings', []);
    this.rules = (Array.isArray(stored) ? stored : []).map(item => this.normalize(item, true)).filter(Boolean);
  }

  normalize(input, lenient) {
    try {
      if (!input || typeof input !== 'object') throw new Error('映射规则格式无效');
      const proto = String(input.proto || 'TCP').toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
      const localIp = address(input.localIp, '本机地址', '0.0.0.0');
      const targetIp = address(input.targetIp, '目标地址');
      const localPort = integer(input.localPort == null ? '' : input.localPort, '本机端口', 1, 65535);
      const targetPort = integer(input.targetPort == null ? '' : input.targetPort, '目标端口', 1, 65535);
      return {
        id: String(input.id || newId()),
        name: text(input.name, proto + ' ' + localPort + ' → ' + targetPort, 64),
        localIp,
        localPort,
        targetIp,
        targetPort,
        proto,
        enabled: input.enabled !== false,
        createdAt: input.createdAt || new Date().toISOString()
      };
    } catch (err) {
      if (lenient) {
        this.emit('log', { level: 'warn', mappingId: null, text: '忽略无效的已保存映射：' + err.message + '（' + clock() + '）' });
        return null;
      }
      throw err;
    }
  }

  conflict(rule) {
    return this.rules.find(other => other.id !== rule.id && other.proto === rule.proto &&
      other.localIp === rule.localIp && other.localPort === rule.localPort);
  }

  persist() {
    this.store.set('mappings', this.rules.map(rule => ({ ...rule })));
  }

  rule(id) {
    const found = this.rules.find(item => String(item.id) === String(id));
    if (!found) throw new Error('映射规则不存在');
    return found;
  }

  runtime(id) {
    let rt = this.runtimes.get(String(id));
    if (!rt) {
      rt = {
        status: 'stopped', error: '', hits: 0, connections: 0,
        rxBytes: 0, txBytes: 0, startedAt: 0,
        server: null, socket: null, sockets: new Set(), udpClients: new Map()
      };
      this.runtimes.set(String(id), rt);
    }
    return rt;
  }

  log(id, level, message) {
    const entry = { time: clock(), level, mappingId: id, text: message };
    if (this.logger) this.logger(entry);
    this.emit('log', entry);
  }

  getPublic() {
    return this.rules.map(rule => {
      const rt = this.runtime(rule.id);
      return {
        id: rule.id,
        name: rule.name,
        localIp: rule.localIp,
        localPort: rule.localPort,
        targetIp: rule.targetIp,
        targetPort: rule.targetPort,
        proto: rule.proto,
        enabled: rule.enabled,
        status: rt.status,
        error: rt.error || '',
        hits: rt.hits.toLocaleString('zh-CN'),
        hitCount: rt.hits,
        connections: rt.connections,
        rx: bytes(rt.rxBytes),
        tx: bytes(rt.txBytes),
        rxBytes: rt.rxBytes,
        txBytes: rt.txBytes,
        startedAt: rt.startedAt || null
      };
    });
  }

  emitState() {
    this.emit('state', this.getPublic());
  }

  async create(input) {
    const rule = this.normalize(input, false);
    if (this.rules.some(item => item.id === rule.id)) rule.id = newId();
    const duplicate = this.conflict(rule);
    if (duplicate) throw new Error('本机 ' + rule.proto + ' ' + endpoint(rule.localIp, rule.localPort) + ' 已被映射“' + duplicate.name + '”占用');
    this.rules.push(rule);
    this.persist();
    this.log(rule.id, 'ok', '创建映射 ' + rule.proto + ' ' + endpoint(rule.localIp, rule.localPort) + ' → ' + endpoint(rule.targetIp, rule.targetPort));
    this.emitState();
    if (rule.enabled) {
      try {
        await this.start(rule.id, { silent: true });
      } catch (err) {
        this.log(rule.id, 'error', '映射已保存但启动失败：' + err.message);
        throw new Error('映射已保存，但启动失败：' + err.message);
      }
    }
    return this.getPublic().find(item => item.id === rule.id);
  }

  async update(id, input) {
    const current = this.rule(id);
    const wasRunning = this.runtime(current.id).status === 'running';
    /* 先完成校验再停止运行中的规则：非法配置不能把正在转发的映射弄停。 */
    const next = this.normalize({ ...current, ...input, id: current.id, createdAt: current.createdAt }, false);
    const duplicate = this.conflict(next);
    if (duplicate) {
      throw new Error('本机 ' + next.proto + ' ' + endpoint(next.localIp, next.localPort) + ' 已被映射“' + duplicate.name + '”占用');
    }
    const previous = { ...current };
    if (wasRunning) await this.stop(current.id, { silent: true });
    Object.assign(current, next);
    this.persist();
    this.log(current.id, 'ok', '更新映射 ' + current.proto + ' ' + endpoint(current.localIp, current.localPort) + ' → ' + endpoint(current.targetIp, current.targetPort));
    this.emitState();
    if (current.enabled) {
      try {
        await this.start(current.id, { silent: true });
      } catch (err) {
        /* 新配置启动失败时恢复旧规则，避免原映射被永久停掉。 */
        if (wasRunning) {
          Object.assign(current, previous);
          this.persist();
          await this.start(current.id, { silent: true }).catch(() => { });
          this.emitState();
        }
        this.log(current.id, 'error', '映射已保存但启动失败：' + err.message);
        throw new Error('映射已保存，但启动失败：' + err.message);
      }
    }
    return this.getPublic().find(item => item.id === current.id);
  }

  async remove(id) {
    const current = this.rule(id);
    await this.stop(current.id, { silent: true });
    this.rules = this.rules.filter(item => item.id !== current.id);
    this.runtimes.delete(String(current.id));
    this.persist();
    this.log(current.id, 'info', '删除映射“' + current.name + '”');
    this.emitState();
    return { id: current.id };
  }

  async setEnabled(id, enabled) {
    const current = this.rule(id);
    current.enabled = Boolean(enabled);
    this.persist();
    if (current.enabled) {
      await this.start(current.id, { silent: true });
      this.log(current.id, 'ok', '启用映射“' + current.name + '”');
    } else {
      await this.stop(current.id, { silent: true });
      this.log(current.id, 'info', '停用映射“' + current.name + '”');
    }
    this.emitState();
    return this.getPublic().find(item => item.id === current.id);
  }

  async start(id, options) {
    const rule = this.rule(id);
    const rt = this.runtime(rule.id);
    if (rt.status === 'running' || rt.status === 'starting') return this.getPublic().find(item => item.id === rule.id);
    rt.status = 'starting';
    rt.error = '';
    this.emitState();
    try {
      if (rule.proto === 'TCP') await this.startTcp(rule, rt);
      else await this.startUdp(rule, rt);
      rt.status = 'running';
      rt.startedAt = Date.now();
      this.log(rule.id, 'ok', '映射运行中 · ' + rule.proto + ' ' + endpoint(rule.localIp, rule.localPort) + ' → ' + endpoint(rule.targetIp, rule.targetPort));
      this.emitState();
      return this.getPublic().find(item => item.id === rule.id);
    } catch (err) {
      const message = err && err.code === 'EADDRINUSE'
        ? '本机 ' + rule.proto + ' 端口 ' + rule.localPort + ' 已被其他程序占用'
        : (err.code === 'EACCES' ? '权限不足，无法监听端口 ' + rule.localPort : (err.message || String(err)));
      rt.status = 'error';
      rt.error = message;
      await this.teardown(rt);
      if (!options || !options.silent) this.log(rule.id, 'error', '启动映射失败：' + message);
      this.emitState();
      throw new Error(message);
    }
  }

  startTcp(rule, rt) {
    return new Promise((resolve, reject) => {
      /* allowHalfOpen 必须为 true：转发器要允许一端先 FIN（HTTP/1.0、nc -N、
         FTP 数据通道都有这种用法），另一端还得把剩下的数据发完。设为 false 时
         Node 收到 FIN 立刻销毁 socket，响应尾巴直接被吃掉。 */
      const server = net.createServer({ allowHalfOpen: true });
      rt.server = server;
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      server.on('error', err => {
        if (!settled) fail(err);
        else {
          rt.error = err.message;
          rt.status = 'error';
          this.log(rule.id, 'error', '监听异常：' + err.message);
          this.emitState();
        }
      });
      server.on('connection', client => this.handleTcpClient(rule, rt, client));
      server.listen(rule.localPort, rule.localIp, () => {
        settled = true;
        resolve();
      });
    });
  }

  handleTcpClient(rule, rt, client) {
    if (this.closed) { client.destroy(); return; }
    rt.hits += 1;
    rt.connections += 1;
    rt.sockets.add(client);
    const peer = (client.remoteAddress || '?') + ':' + (client.remotePort || 0);
    this.log(rule.id, 'info', 'TCP 客户端 ' + peer + ' 接入');
    let upstream = null;
    let finished = false;
    let connectTimer = null;
    let drainTimer = null;
    let clientClosed = false;
    let upstreamClosed = false;

    const teardown = (reason, hard) => {
      if (finished) return;
      finished = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      if (hard) {
        try { client.destroy(); } catch { }
        if (upstream) { try { upstream.destroy(); } catch { } }
      }
      rt.sockets.delete(client);
      if (upstream) rt.sockets.delete(upstream);
      rt.connections = Math.max(0, rt.connections - 1);
      if (reason) this.log(rule.id, 'warn', 'TCP ' + peer + ' 断开：' + reason);
      this.emitState();
    };

    const endQuiet = socket => {
      try { if (socket && !socket.destroyed && !socket.writableEnded) socket.end(); } catch { }
    };

    /* 一端彻底 close 之后，只把另一端的写方向结束（发出 EOF），等它把剩余的
       响应数据发完并自行 close 才记账。以前第一个 close 就 destroy 两侧，
       缓冲区里最后一段数据（HTTP 正文尾巴、FTP 应答）会被直接丢弃。 */
    const onClose = which => {
      if (finished) return;
      if (which === 'client') clientClosed = true; else upstreamClosed = true;
      if (clientClosed && upstreamClosed) { teardown('', false); return; }
      endQuiet(which === 'client' ? upstream : client);
      if (drainTimer === null) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          teardown('对端未在 ' + (DEFAULT_DRAIN_TIMEOUT / 1000) + ' 秒内关闭', true);
        }, DEFAULT_DRAIN_TIMEOUT);
        if (drainTimer.unref) drainTimer.unref();
      }
    };

    client.on('error', err => teardown(err.message, true));
    client.on('close', () => onClose('client'));
    client.pause();
    upstream = net.createConnection({ host: rule.targetIp, port: rule.targetPort });
    rt.sockets.add(upstream);
    upstream.setNoDelay(true);
    connectTimer = setTimeout(() => teardown('连接目标超时', true), DEFAULT_CONNECT_TIMEOUT);
    upstream.once('connect', () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (finished) return;
      this.log(rule.id, 'ok', 'TCP 已连接目标 ' + endpoint(rule.targetIp, rule.targetPort));
      client.resume();
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('data', chunk => { rt.rxBytes += chunk.length; });
    client.on('data', chunk => { rt.txBytes += chunk.length; });
    upstream.on('error', err => teardown('目标连接失败：' + err.message, true));
    upstream.on('close', () => onClose('upstream'));
  }

  startUdp(rule, rt) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket(socketType(rule.localIp));
      rt.socket = socket;
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        try { socket.close(); } catch { }
        reject(err);
      };
      socket.on('error', err => {
        if (!settled) fail(err);
        else {
          rt.error = err.message;
          rt.status = 'error';
          this.log(rule.id, 'error', 'UDP 监听异常：' + err.message);
          this.emitState();
        }
      });
      socket.on('message', (message, rinfo) => this.handleUdpDatagram(rule, rt, message, rinfo));
      socket.bind(rule.localPort, rule.localIp, () => {
        settled = true;
        resolve();
      });
    });
  }

  handleUdpDatagram(rule, rt, message, rinfo) {
    if (this.closed) return;
    const key = rinfo.address + ':' + rinfo.port;
    rt.hits += 1;
    rt.txBytes += message.length;
    let client = rt.udpClients.get(key);
    if (client) {
      client.last = Date.now();
      try { client.socket.send(message); } catch (err) { this.log(rule.id, 'warn', 'UDP 转发失败：' + err.message); }
      return;
    }
    const upstream = dgram.createSocket(socketType(rule.targetIp));
    const entry = { socket: upstream, peer: rinfo, last: Date.now(), timer: null };
    rt.udpClients.set(key, entry);
    rt.connections += 1;
    upstream.connect(rule.targetPort, rule.targetIp, () => {
      try { upstream.send(message); } catch (err) { this.log(rule.id, 'warn', 'UDP 转发失败：' + err.message); }
    });
    upstream.on('message', reply => {
      entry.last = Date.now();
      rt.rxBytes += reply.length;
      try { rt.socket.send(reply, entry.peer.port, entry.peer.address); } catch { }
    });
    upstream.on('error', err => {
      this.log(rule.id, 'warn', 'UDP 目标 ' + endpoint(rule.targetIp, rule.targetPort) + ' 错误：' + err.message);
      this.closeUdpClient(rt, key);
    });
    entry.timer = setInterval(() => {
      if (Date.now() - entry.last > UDP_IDLE_MS) this.closeUdpClient(rt, key);
    }, 15000);
    if (entry.timer.unref) entry.timer.unref();
    this.log(rule.id, 'info', 'UDP 客户端 ' + key + ' 接入');
    this.emitState();
  }

  closeUdpClient(rt, key) {
    const entry = rt.udpClients.get(key);
    if (!entry) return;
    rt.udpClients.delete(key);
    if (entry.timer) clearInterval(entry.timer);
    try { entry.socket.close(); } catch { }
    rt.connections = Math.max(0, rt.connections - 1);
    this.emitState();
  }

  async teardown(rt) {
    for (const key of Array.from(rt.udpClients.keys())) this.closeUdpClient(rt, key);
    for (const socket of Array.from(rt.sockets)) { try { socket.destroy(); } catch { } }
    rt.sockets.clear();
    rt.connections = 0;
    if (rt.server) {
      const server = rt.server;
      rt.server = null;
      await new Promise(resolve => {
        try { server.close(() => resolve()); } catch { resolve(); }
        setTimeout(resolve, 1200).unref();
      });
    }
    if (rt.socket) {
      const socket = rt.socket;
      rt.socket = null;
      await new Promise(resolve => {
        try { socket.close(() => resolve()); } catch { resolve(); }
        setTimeout(resolve, 800).unref();
      });
    }
  }

  async stop(id, options) {
    const rule = this.rule(id);
    const rt = this.runtime(rule.id);
    if (rt.status === 'stopped') return this.getPublic().find(item => item.id === rule.id);
    await this.teardown(rt);
    rt.status = 'stopped';
    rt.error = '';
    rt.startedAt = 0;
    if (!options || !options.silent) this.log(rule.id, 'info', '停止映射“' + rule.name + '”');
    this.emitState();
    return this.getPublic().find(item => item.id === rule.id);
  }

  async startEnabled() {
    const failures = [];
    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      try { await this.start(rule.id, { silent: true }); }
      catch (err) { failures.push({ id: rule.id, name: rule.name, message: err.message }); }
    }
    this.emitState();
    return failures;
  }

  async stopAll() {
    for (const rule of this.rules) {
      if (this.runtime(rule.id).status !== 'stopped') {
        await this.stop(rule.id, { silent: true }).catch(() => { });
      }
    }
    this.emitState();
  }

  async close() {
    this.closed = true;
    await this.stopAll();
    this.removeAllListeners();
  }

  /* 退出兜底：同步关闭转发监听与连接。 */
  forceClose() {
    this.closed = true;
    for (const rule of this.rules) {
      const rt = this.runtime(rule.id);
      for (const key of Array.from(rt.udpClients.keys())) { try { this.closeUdpClient(rt, key); } catch { } }
      for (const socket of Array.from(rt.sockets)) { try { socket.destroy(); } catch { } }
      rt.sockets.clear();
      rt.connections = 0;
      if (rt.server) { try { rt.server.close(); } catch { } rt.server = null; }
      if (rt.socket) { try { rt.socket.close(); } catch { } rt.socket = null; }
      rt.status = 'stopped';
    }
  }
}

module.exports = { MappingManager };
