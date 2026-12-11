'use strict';

/* TCPing：对 IP / 域名的指定 TCP 端口做连通性与时延探测（tcping 风格）。

   与 tcping.exe 口径一致：只完成三次握手就立刻断开，不发送任何应用层数据，
   因此对被测服务没有副作用；时延取 SYN → SYN/ACK 的握手耗时，而不是 ICMP RTT。
   端口拒绝连接（RST）与超时是两种不同的失败，必须分开报，否则操作员无法判断
   “服务没起”还是“链路不通”。域名每轮都重新解析，解析失败同样计入失败次数。 */

const net = require('node:net');
const dns = require('node:dns');
const { performance } = require('node:perf_hooks');

/* 逐条回显只保留最近这些行；统计仍按全部探测累计，与 Ping 页口径一致。 */
const MAX_ROWS = 1000;

function stripBrackets(value) {
  return String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
}

function normalizeSource(source) {
  return stripBrackets(source);
}

/* 作用域后缀（fe80::1%12）对 net.isIP 非法，判族前先摘掉。 */
function addressFamily(value) {
  return net.isIP(stripBrackets(value).replace(/%.*$/, ''));
}

const TARGET_RE = /^[A-Za-z0-9一-龥._:\-%[\]]{1,253}$/;
function validTarget(target) {
  const text = stripBrackets(target);
  if (!text || text.startsWith('-') || /\s/.test(text)) return false;
  return TARGET_RE.test(text);
}

/* 目标可以是逗号/分号/空白分隔的列表（CSV 导入后由界面拼成逗号串）。
   去重保序，避免同一端点被重复探测刷统计。 */
function parseTargets(value) {
  const out = [];
  const seen = new Set();
  String(value == null ? '' : value).split(/[\s,;]+/).forEach(part => {
    const text = stripBrackets(part);
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  });
  return out;
}

function normalizePort(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 65535) return fallback == null ? 0 : fallback;
  return n;
}

function emptyStats() {
  return {
    sent: 0, received: 0, failed: 0, loss: 0,
    min: null, max: null, avg: null, totalTime: 0,
    consecutiveFails: 0, maxConsecutiveFails: 0, maxFailureMs: 0, failSince: 0,
    lastStatus: '—', address: '', lastOkAt: 0, lastFailAt: 0
  };
}

/* 失败原因用操作员能直接处置的中文：拒绝连接说明端口没监听，
   超时说明链路或防火墙丢包，两者的排查方向完全不同。 */
function describeError(err) {
  const code = String((err && err.code) || '');
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'EAI_NONAME':
    case 'EAI_FAIL': return '解析不到主机';
    case 'ECONNREFUSED': return '端口拒绝连接';
    case 'ETIMEDOUT': return '请求超时';
    case 'EHOSTUNREACH': return '目标主机不可达';
    case 'ENETUNREACH': return '网络不可达';
    case 'EADDRNOTAVAIL': return '源地址不可用';
    case 'EAFNOSUPPORT':
    case 'EINVAL': return '源地址与目标地址族不一致';
    case 'ECONNRESET': return '连接被重置';
    case 'EPIPE': return '连接被对端关闭';
    case 'EACCES':
    case 'EPERM': return '本机拒绝发起连接';
    default: break;
  }
  const message = String((err && err.message) || err || '');
  return message || '探测失败';
}

class TcpingRunner {
  constructor(options) {
    const opts = options || {};
    this.targets = parseTargets(opts.target);
    if (!this.targets.length) this.targets = [stripBrackets(opts.target)];
    this.target = this.targets.join(', ');
    this.port = normalizePort(opts.port, 80);
    this.count = Number(opts.count) === 0 ? 0 : Math.max(1, Math.min(10000, Number(opts.count) || 4));
    this.timeout = Math.max(100, Math.min(10000, Number(opts.timeout) || 1000));
    this.interval = Math.max(100, Math.min(10000, Number(opts.interval) || 1000));
    this.source = normalizeSource(opts.source);
    this.onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    this.onDone = typeof opts.onDone === 'function' ? opts.onDone : null;
    this.cancelled = false;
    this.finished = false;
    this.startedAt = Date.now();
    this.finishedAt = 0;
    this.address = '';
    this.lastError = '';
    this.rows = [];
    this.stats = emptyStats();
    this.sockets = new Set();
    this.cancelPending = new Set();
    this.cancelWait = null;
  }

  wait(ms) {
    if (this.cancelled || ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        if (this.cancelWait === finish) this.cancelWait = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.cancelWait = finish;
    });
  }

  summary() {
    return {
      running: !this.finished,
      finished: this.finished,
      stopped: this.cancelled,
      target: this.target,
      port: this.port,
      source: this.source,
      count: this.count,
      timeout: this.timeout,
      interval: this.interval,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      sent: this.stats.sent,
      received: this.stats.received,
      failed: this.stats.failed,
      loss: this.stats.loss,
      address: this.address,
      error: this.lastError,
      stats: this.stats
    };
  }

  payload() {
    return Object.assign(this.summary(), { rows: this.rows });
  }

  notify() {
    if (!this.onUpdate) return;
    try { this.onUpdate(this.summary()); } catch { }
  }

  apply(row) {
    const stats = this.stats;
    const at = row.at || Date.now();
    stats.sent += 1;
    if (row.address) {
      stats.address = row.address;
      this.address = row.address;
    }
    if (row.ok) {
      const time = Number.isFinite(row.timeMs) ? row.timeMs : 0;
      stats.received += 1;
      stats.totalTime += time;
      stats.min = stats.min == null ? time : Math.min(stats.min, time);
      stats.max = stats.max == null ? time : Math.max(stats.max, time);
      stats.avg = Math.round(stats.totalTime / stats.received * 100) / 100;
      stats.consecutiveFails = 0;
      stats.lastOkAt = at;
      if (stats.failSince) {
        stats.maxFailureMs = Math.max(stats.maxFailureMs, at - stats.failSince);
        stats.failSince = 0;
      }
      stats.lastStatus = '成功';
      this.lastError = '';
    } else {
      stats.failed += 1;
      stats.consecutiveFails += 1;
      stats.maxConsecutiveFails = Math.max(stats.maxConsecutiveFails, stats.consecutiveFails);
      if (!stats.failSince) stats.failSince = at;
      stats.maxFailureMs = Math.max(stats.maxFailureMs, at - stats.failSince);
      stats.lastFailAt = at;
      stats.lastStatus = row.statusText || '探测失败';
      this.lastError = row.error || stats.lastStatus;
    }
    stats.loss = stats.sent ? Math.round(stats.failed / stats.sent * 1000) / 10 : 0;
  }

  /* 一次探测 = 解析（域名）+ 握手。握手成功立刻 destroy，不读写任何数据。 */
  probe(target) {
    target = target == null ? this.target : target;
    return new Promise(resolve => {
      let done = false;
      let socket = null;
      let guard = null;
      let cancelLookup = null;
      /* 地址随本次探测局部保存：多目标共用 this.address 会让 DNS 失败/硬超时行
         回退到上一个目标的地址，造成行与统计混族错配。 */
      let resolved = '';
      const finish = result => {
        if (done) return;
        done = true;
        if (cancelLookup) {
          this.cancelPending.delete(cancelLookup);
          cancelLookup = null;
        }
        if (guard) clearTimeout(guard);
        if (socket) {
          this.sockets.delete(socket);
          try { socket.destroy(); } catch { }
        }
        resolve(result);
      };
      const srcFamily = addressFamily(this.source);
      const literalFamily = addressFamily(target);
      if (!validTarget(target)) {
        finish({ ok: false, error: '目标地址无效' });
        return;
      }
      if (!this.port) {
        finish({ ok: false, error: '端口无效' });
        return;
      }
      if (this.source && srcFamily && literalFamily && srcFamily !== literalFamily) {
        finish({ ok: false, error: '源地址与目标地址族不一致' });
        return;
      }
      /* 解析与握手都可能卡住（DNS 服务器不响应、SYN 被静默丢弃），
         socket.setTimeout 只管握手阶段，整体再兜一层硬超时。 */
      guard = setTimeout(() => finish({ ok: false, error: '请求超时', address: resolved }), this.timeout + 3000);
      if (guard.unref) guard.unref();

      const connect = address => {
        if (done) return;
        resolved = address;
        this.address = address;
        const family = addressFamily(address);
        const options = { host: address, port: this.port };
        if (family) options.family = family;
        if (this.source) options.localAddress = this.source;
        const started = performance.now();
        try {
          socket = net.connect(options);
        } catch (err) {
          finish({ ok: false, error: describeError(err), address });
          return;
        }
        this.sockets.add(socket);
        socket.setTimeout(this.timeout);
        socket.once('connect', () => finish({ ok: true, timeMs: Math.round((performance.now() - started) * 100) / 100, address }));
        socket.once('timeout', () => finish({ ok: false, error: '请求超时', address }));
        socket.once('error', err => finish({ ok: false, error: describeError(err), address }));
        /* stop() 直接 destroy 套接字只触发 close 不触发 error：补一个 close 收敛，
           否则停止后要等硬超时（timeout+3s）才结束。 */
        socket.once('close', () => finish({ ok: false, error: '探测已取消', address: resolved }));
      };

      if (literalFamily) {
        connect(stripBrackets(target));
        return;
      }
      /* 指定源地址后只解析该源能到达的地址族，避免 IPv4 源拿到 AAAA 记录。
         Node DNS 查询本身不可取消，但 stop() 可以先结算 Promise；迟到回调因
         done=true 不会 connect，也不会把旧任务拖到硬超时才结束。 */
      cancelLookup = () => finish({ ok: false, error: '探测已取消' });
      this.cancelPending.add(cancelLookup);
      dns.lookup(stripBrackets(target), { family: srcFamily || 0, verbatim: true }, (err, address) => {
        if (done) return;
        if (err || !address) {
          finish({ ok: false, error: err ? describeError(err) : '解析不到主机' });
          return;
        }
        connect(address);
      });
    });
  }

  async run() {
    const unlimited = this.count === 0;
    const total = this.targets.length;
    let seq = 0;
    try {
      /* count 是“每个目标的轮数”：每轮按列表顺序逐个探测，间隔节流口径不变。 */
      for (let round = 1; unlimited || round <= this.count; round += 1) {
        for (let ti = 0; ti < total; ti += 1) {
          if (this.cancelled) break;
          seq += 1;
          const target = this.targets[ti];
          const started = Date.now();
          const reply = await this.probe(target);
          if (this.cancelled) break;
          const statusText = reply.ok ? '成功' : (reply.error || '探测失败');
          const row = {
            seq,
            at: Date.now(),
            target,
            address: reply.address || '',
            port: this.port,
            ok: !!reply.ok,
            timeMs: reply.ok ? reply.timeMs : null,
            statusText,
            error: reply.ok ? '' : statusText
          };
          this.rows.push(row);
          if (this.rows.length > MAX_ROWS) this.rows.splice(0, this.rows.length - MAX_ROWS);
          this.apply(row);
          this.notify();
          const last = !unlimited && round === this.count && ti === total - 1;
          if (!last) {
            await this.wait(this.interval - (Date.now() - started));
            if (this.cancelled) break;
          }
        }
        if (this.cancelled) break;
      }
    } finally {
      if (this.cancelWait) this.cancelWait();
      for (const cancel of Array.from(this.cancelPending)) cancel();
      this.cancelPending.clear();
      for (const socket of this.sockets) {
        try { socket.destroy(); } catch { }
      }
      this.sockets.clear();
      this.finished = true;
      this.finishedAt = Date.now();
      this.notify();
      if (this.onDone) {
        try { this.onDone(this.payload()); } catch { }
      }
    }
    return this.payload();
  }

  stop() {
    if (this.finished) return false;
    this.cancelled = true;
    if (this.cancelWait) this.cancelWait();
    for (const cancel of Array.from(this.cancelPending)) cancel();
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch { }
    }
    return true;
  }
}

module.exports = {
  TcpingRunner, emptyStats, describeError,
  normalizeSource, normalizePort, addressFamily, validTarget, parseTargets
};