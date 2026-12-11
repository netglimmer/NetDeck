'use strict';

/* Traceroute / MTR style path diagnostics.

   Windows probes use the system ICMP stack through .NET Ping with an explicit
   TTL (trace.ps1). A round is one traceroute; consecutive rounds feed the same
   per-hop counters so loss, min/avg/max RTT and jitter stay meaningful over
   time. Linux development previews use the iputils ping binary with -t; the
   module reports a precise error when no supported probe mechanism exists.

   By default a run ends on the round that reaches the destination (the
   traceroute habit); stopOnReach=false keeps rounding until the operator
   presses stop, which is the MTR habit.

   No packet is ever fabricated: a hop without a reply stays a timeout. */

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const net = require('node:net');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const MAX_RTT_SAMPLES = 240;
const NAME_CACHE_LIMIT = 256;

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeTarget(value) {
  const target = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!target) throw new Error('请输入目标地址或域名');
  if (target.length > 255) throw new Error('目标地址过长');
  if (/\s/.test(target)) throw new Error('目标地址不能包含空白字符');
  const zoneMatch = target.match(/^([0-9a-f:.]+)(%\d{1,10})$/i);
  if (net.isIP(zoneMatch ? zoneMatch[1] : target)) {
    return zoneMatch ? zoneMatch[1] + zoneMatch[2] : target;
  }
  if (!/^[a-z0-9._-]+$/i.test(target)) throw new Error('目标地址格式无效');
  return target;
}

function normalizeOptions(params) {
  const opts = params || {};
  return {
    target: normalizeTarget(opts.target),
    maxHops: clamp(opts.maxHops, 1, 64, 30),
    probes: clamp(opts.probes, 1, 10, 3),
    timeout: clamp(opts.timeout, 200, 5000, 1000),
    interval: clamp(opts.interval, 250, 30000, 2000),
    resolveNames: opts.resolveNames !== false,
    stopOnReach: opts.stopOnReach !== false,
    family: Number(opts.family) === 6 ? 6 : Number(opts.family) === 4 ? 4 : 0
  };
}

function emptyHop(hop) {
  return {
    hop,
    address: '',
    name: '',
    sent: 0,
    recv: 0,
    lastMs: null,
    minMs: null,
    maxMs: null,
    avgMs: null,
    jitterMs: null,
    lossPct: 0,
    status: 'waiting',
    history: []
  };
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

/* 到达判定要规范化地址：zone 后缀、IPv6 压缩/展开形式、大小写都会让字符串全等
   失效。IPv6 借 URL 主机名归一化成规范压缩形，IPv4/主机名转小写。 */
function addrKey(value) {
  const host = String(value == null ? '' : value).split('%')[0].trim();
  if (!host) return '';
  if (net.isIP(host) === 6) {
    try { return new URL('http://[' + host + ']').hostname.replace(/^\[|\]$/g, ''); } catch { return host.toLowerCase(); }
  }
  return host.toLowerCase();
}

/* Fold one probe into a hop's running counters. Kept pure so unit tests can
   verify loss, averages and jitter without touching the network. */
function applyProbe(stats, probe, targetAddress) {
  const hop = stats || emptyHop(0);
  const rawRtt = probe ? probe.rtt : null;
  const rtt = rawRtt != null && rawRtt !== '' && Number.isFinite(Number(rawRtt)) ? Number(rawRtt) : null;
  hop.sent += 1;
  if (rtt != null) {
    hop.recv += 1;
    hop.history.push(rtt);
    while (hop.history.length > MAX_RTT_SAMPLES) hop.history.shift();
    hop.lastMs = round2(rtt);
    hop.minMs = hop.minMs == null ? round2(rtt) : Math.min(hop.minMs, round2(rtt));
    hop.maxMs = hop.maxMs == null ? round2(rtt) : Math.max(hop.maxMs, round2(rtt));
    const sum = hop.history.reduce((a, b) => a + b, 0);
    hop.avgMs = round2(sum / hop.history.length);
    let jitter = 0;
    if (hop.history.length > 1) {
      for (let i = 1; i < hop.history.length; i += 1) jitter += Math.abs(hop.history[i] - hop.history[i - 1]);
      jitter /= hop.history.length - 1;
    }
    hop.jitterMs = round2(jitter);
    if (probe.address) hop.address = probe.address;
    hop.status = targetAddress && addrKey(probe.address) === addrKey(targetAddress) ? 'target'
      : probe.status === 'ttl' ? 'ttl'
        : 'ok';
  } else {
    if (probe && probe.address && !hop.address) hop.address = probe.address;
    if (probe && probe.status === 'ttl' && probe.address) {
      /* 中间跳回 TTL 超时报文本身就是该跳的应答：计入 recv，否则恒 100% 丢包。
         iputils 的 TTL 行不带 time 字段，没有 RTT 样本可记。 */
      hop.recv += 1;
      hop.status = 'ttl';
    } else if (probe && probe.status === 'error' && probe.error) hop.status = 'error';
    else hop.status = 'timeout';
  }
  hop.lossPct = hop.sent ? round2((hop.sent - hop.recv) / hop.sent * 100) : 0;
  return hop;
}

/* iputils output: normal reply, TTL expiry and unreachable all carry the
   responding router address on the same line. */
function parsePingOutput(text, targetAddress) {
  const raw = String(text || '');
  const reply = raw.match(/(\d+) bytes from ([0-9a-f:.%]+):[^\n]*?time[=<]([\d.]+)\s*ms/i);
  if (reply) {
    const address = reply[2].split('%')[0];
    return {
      status: targetAddress && address === targetAddress ? 'success' : 'success',
      address,
      rtt: Number(reply[3])
    };
  }
  const from = raw.match(/From\s+([0-9a-f:.%]+)[^\n]*?(Time to live exceeded|TTL expired|Destination (?:Host|Net|Port) Unreachable|Destination unreachable)/i);
  if (from) {
    return { status: 'ttl', address: from[1].split('%')[0], rtt: null, error: from[2] };
  }
  if (/100%\s*packet loss/i.test(raw) || /0 received/i.test(raw)) {
    return { status: 'timeout', address: '', rtt: null };
  }
  return { status: 'timeout', address: '', rtt: null };
}

function parseTraceLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

class TraceRunner extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.psDir = opts.psDir || path.join(__dirname, '..', 'ps');
    this.logger = typeof opts.logger === 'function' ? opts.logger : null;
    this.isWindows = opts.isWindows == null ? process.platform === 'win32' : Boolean(opts.isWindows);
    this.resolveNames = opts.resolveNames !== false;
    this.probeRound = typeof opts.probeRound === 'function' ? opts.probeRound : null;
    this.stats = new Map();
    this.addresses = new Map();
    this.nameCache = new Map();
    this.namePending = new Set();
    this.proc = null;
    this.timer = null;
    this.timerResolve = null;
    this.running = false;
    this.stopping = false;
    this.target = '';
    this.resolved = '';
    this.family = 0;
    this.error = '';
    this.options = {
      target: '', maxHops: 30, probes: 3, timeout: 1000, interval: 2000,
      resolveNames: true, stopOnReach: true, family: 0
    };
    this.startedAt = 0;
    this.stoppedAt = 0;
    this.rounds = 0;
    this.targetReached = false;
    this.stopReason = '';
    this.lastRoundAt = 0;
  }

  powershellPath() {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(direct) ? direct : 'powershell.exe';
  }

  scriptPath() {
    return path.join(this.psDir, 'trace.ps1');
  }

  publicState() {
    const hops = Array.from(this.stats.values())
      .sort((a, b) => a.hop - b.hop)
      .map(hop => ({
        hop: hop.hop,
        address: hop.address || '',
        name: hop.name || this.nameCache.get(hop.address) || '',
        sent: hop.sent,
        recv: hop.recv,
        lossPct: hop.lossPct,
        lastMs: hop.lastMs,
        minMs: hop.minMs,
        maxMs: hop.maxMs,
        avgMs: hop.avgMs,
        jitterMs: hop.jitterMs,
        status: hop.status,
        history: hop.history.slice(-40)
      }));
    return {
      running: this.running,
      stopping: this.stopping,
      target: this.target,
      resolved: this.resolved,
      family: this.family,
      error: this.error,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      rounds: this.rounds,
      targetReached: this.targetReached,
      stopReason: this.stopReason,
      lastRoundAt: this.lastRoundAt,
      elapsedMs: this.startedAt ? (this.stoppedAt || Date.now()) - this.startedAt : 0,
      options: { ...this.options },
      hops
    };
  }

  reset(options) {
    this.options = normalizeOptions(options);
    this.target = this.options.target;
    this.resolved = '';
    this.family = 0;
    this.error = '';
    this.startedAt = Date.now();
    this.stoppedAt = 0;
    this.rounds = 0;
    this.targetReached = false;
    this.stopReason = '';
    this.lastRoundAt = 0;
    this.stats.clear();
    this.addresses.clear();
  }

  async start(params) {
    if (this.running) throw new Error('路径探测已在运行，请先停止');
    this.reset(params || {});
    this.stopping = false;
    this.running = true;
    this.emitState();
    try {
      const target = await this.resolveTarget(this.options.target);
      this.resolved = target.address;
      this.family = target.family;
      this.emitState();
      this.runLoop().catch(err => this.fail(err));
      return this.publicState();
    } catch (err) {
      this.running = false;
      this.error = err.message || String(err);
      this.emitState();
      throw err;
    }
  }

  resolveTarget(target) {
    const clean = target.split('%')[0];
    if (net.isIP(clean)) return Promise.resolve({ address: target, family: net.isIP(clean) });
    /* 选定族后只解析该族的记录：仅 IPv6 时拿 A 记录会连不上，反之亦然。 */
    const want = this.options.family === 4 || this.options.family === 6 ? this.options.family : 0;
    return new Promise((resolve, reject) => {
      dns.lookup(clean, want ? { family: want, verbatim: true } : { verbatim: true }, (err, address, family) => {
        if (err) reject(new Error('无法解析目标地址：' + err.message));
        else resolve({ address, family });
      });
    });
  }

  async runLoop() {
    while (this.running && !this.stopping) {
      const started = Date.now();
      this.lastRoundAt = started;
      try {
        await this.runRound();
      } catch (err) {
        if (!this.stopping) this.fail(err);
        break;
      }
      this.rounds += 1;
      this.emitState();
      if (!this.running || this.stopping) break;
      if (this.options.stopOnReach && this.targetReached) {
        this.stopReason = 'reached';
        break;
      }
      const wait = Math.max(0, this.options.interval - (Date.now() - started));
      await new Promise(resolve => {
        this.timerResolve = resolve;
        this.timer = setTimeout(() => { this.timerResolve = null; resolve(); }, wait);
        if (this.timer.unref) this.timer.unref();
      });
      this.timer = null;
      this.timerResolve = null;
    }
    this.running = false;
    this.stopping = false;
    this.stoppedAt = Date.now();
    this.proc = null;
    this.emitState();
  }

  async runRound() {
    if (this.probeRound) {
      const result = await this.probeRound({
        target: this.resolved || this.options.target,
        resolved: this.resolved,
        family: this.family,
        options: { ...this.options },
        onHop: hop => this.acceptHop(hop)
      });
      if (result && Array.isArray(result.hops)) {
        for (const hop of result.hops) this.acceptHop(hop);
      }
      return;
    }
    if (this.isWindows) {
      await this.runWindowsRound();
      return;
    }
    if (process.platform === 'linux') {
      await this.runPingRound();
      return;
    }
    throw new Error('当前平台不支持路径探测（桌面版支持 Windows，开发预览支持 Linux ping）。');
  }

  acceptHop(hop) {
    if (!hop || !hop.hop) return;
    const index = Number(hop.hop);
    if (!Number.isFinite(index) || index < 1) return;
    let stats = this.stats.get(index);
    if (!stats) { stats = emptyHop(index); this.stats.set(index, stats); }
    for (const probe of hop.probes || []) {
      applyProbe(stats, probe, this.resolved);
      if (probe.address) this.addresses.set(index, probe.address);
    }
    if (hop.reached) this.targetReached = true;
    if (stats.address && this.resolveNames) this.lookupName(stats.address);
    this.emitState();
  }

  lookupName(address) {
    if (!address || !this.resolveNames) return;
    if (this.nameCache.has(address) || this.namePending.has(address)) return;
    this.namePending.add(address);
    const timer = setTimeout(() => {
      this.namePending.delete(address);
    }, 1200);
    if (timer.unref) timer.unref();
    dns.reverse(address, (err, names) => {
      clearTimeout(timer);
      this.namePending.delete(address);
      if (!this.stopping && !err && names && names.length) {
        this.nameCache.set(address, names[0]);
        while (this.nameCache.size > NAME_CACHE_LIMIT) {
          const first = this.nameCache.keys().next().value;
          this.nameCache.delete(first);
        }
        for (const stats of this.stats.values()) {
          if (stats.address === address) stats.name = names[0];
        }
        this.emitState();
      }
    });
  }

  runWindowsRound() {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(this.scriptPath())) {
        reject(new Error('缺少路径探测桥接脚本 trace.ps1'));
        return;
      }
      const args = [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', this.scriptPath(),
        '-Target', this.options.target,
        '-MaxHops', String(this.options.maxHops),
        '-Probes', String(this.options.probes),
        '-TimeoutMs', String(this.options.timeout),
        '-Family', this.options.family === 6 ? '6' : this.options.family === 4 ? '4' : 'any'
      ];
      const proc = spawn(this.powershellPath(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      let stderr = '';
      let settled = false;
      let sawResult = false;
      const budget = Math.max(15000, this.options.maxHops * this.options.probes * (this.options.timeout + 80) + 8000);
      const killTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { proc.kill(); } catch { }
        this.proc = null;
        reject(new Error('路径探测超时（' + Math.round(budget / 1000) + ' 秒）'));
      }, budget);
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        try { if (this.proc === proc) this.proc = null; } catch { }
        if (err) reject(err); else resolve();
      };
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', line => {
        const msg = parseTraceLine(line);
        if (!msg) {
          if (String(line || '').trim()) this.logger && this.logger('[trace] ' + String(line).trim().slice(0, 240));
          return;
        }
        if (msg.type === 'resolved') {
          sawResult = true;
          if (msg.address) {
            this.resolved = String(msg.address);
            this.family = Number(msg.family) === 6 ? 6 : 4;
            this.emitState();
          }
        } else if (msg.type === 'hop') {
          sawResult = true;
          this.acceptHop(msg);
        } else if (msg.type === 'error') {
          done(new Error(String(msg.message || '路径探测失败')));
        } else if (msg.type === 'done') {
          sawResult = true;
          done();
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => { stderr += String(chunk); });
      proc.on('error', err => done(new Error('无法启动路径探测：' + err.message)));
      /* 'close', not 'exit': exit fires while buffered stdout is still in
         flight, which would report a finished round as "no result". */
      proc.on('close', code => {
        if (settled) return;
        if (this.stopping) { done(); return; }
        if (!sawResult) {
          done(new Error('路径探测未返回结果（code ' + code + '）' + (stderr.trim() ? '：' + stderr.trim().slice(0, 240) : '')));
        } else {
          done();
        }
      });
    });
  }

  async runPingRound() {
    const target = this.resolved || this.options.target;
    for (let ttl = 1; ttl <= this.options.maxHops; ttl += 1) {
      if (!this.running || this.stopping) return;
      const probes = await Promise.all(Array.from({ length: this.options.probes }, () => this.pingProbe(target, ttl)));
      let reached = false;
      for (const probe of probes) {
        if (probe.rtt != null && addrKey(probe.address) === addrKey(target)) reached = true;
      }
      this.acceptHop({ hop: ttl, probes, reached });
      if (reached) break;
    }
  }

  pingProbe(target, ttl) {
    return new Promise(resolve => {
      const args = ['-n', '-c', '1', '-W', String(Math.max(1, Math.ceil(this.options.timeout / 1000)))];
      if (net.isIP(target.split('%')[0]) === 6) args.push('-6');
      args.push('-t', String(ttl), target);
      let out = '';
      let settled = false;
      const proc = spawn('ping', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const finish = result => {
        if (settled) return;
        settled = true;
        try { proc.kill(); } catch { }
        resolve(result);
      };
      const timer = setTimeout(() => finish({ status: 'timeout', address: '', rtt: null }), this.options.timeout + 400);
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', chunk => { out += chunk; });
      proc.stderr.on('data', chunk => { out += chunk; });
      proc.on('error', err => {
        clearTimeout(timer);
        finish({ status: 'error', address: '', rtt: null, error: err.message });
      });
      proc.on('close', () => {
        clearTimeout(timer);
        finish(parsePingOutput(out, target));
      });
    });
  }

  cancelWait() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    /* 轮间隔等待的 Promise 必须被 resolve：只 clearTimeout 会让 runLoop 永远
       悬在 await 上，stopping 恒真、状态不收敛。 */
    if (this.timerResolve) { const r = this.timerResolve; this.timerResolve = null; r(); }
  }

  fail(err) {
    this.error = (err && err.message) || String(err || '路径探测失败');
    this.running = false;
    this.stopping = false;
    this.stoppedAt = Date.now();
    this.cancelWait();
    this.emitState();
  }

  async stop() {
    if (!this.running && !this.stopping) return this.publicState();
    this.stopping = true;
    this.running = false;
    this.stopReason = 'manual';
    this.cancelWait();
    if (this.proc) {
      try { this.proc.kill(); } catch { }
      this.proc = null;
    }
    this.stoppedAt = Date.now();
    this.emitState();
    return this.publicState();
  }

  emitState() {
    this.emit('state', this.publicState());
  }

  dispose() {
    this.cancelWait();
    if (this.proc) { try { this.proc.kill(); } catch { } this.proc = null; }
    this.running = false;
    this.stopping = false;
    this.removeAllListeners();
  }
}

module.exports = {
  TraceRunner,
  normalizeTarget,
  normalizeOptions,
  parsePingOutput,
  applyProbe,
  emptyHop
};
