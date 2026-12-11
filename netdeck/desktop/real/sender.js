'use strict';

/* Real frame sender. Frames are built by the shared js/frame.js builder and
   handed to wpcap.dll through capture.ps1 (pcap_sendpacket), matching the
   bytes shown in the UI preview. No packets are generated locally. */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const FRAME = require('../../js/frame.js');
const { clock, bytes } = require('./format');

const TEMPLATES = new Set(['arp', 'mac', 'ip', 'icmp', 'udp', 'tcp', 'igmp']);

function integer(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
function targetOf(template, fields) {
  if (!fields) return '—';
  if (template === 'mac') return fields.dstMac || '—';
  if (template === 'igmp') return fields.groupIp || '239.255.255.250';
  return fields.dstIp || '—';
}
function validateFields(template, fields) {
  const checks = [];
  if (['arp', 'mac', 'ip', 'icmp', 'udp', 'tcp', 'igmp'].includes(template)) {
    if (fields.srcMac) checks.push(['源 MAC', fields.srcMac, /^([0-9A-Fa-f]{2}[-:]){5}[0-9A-Fa-f]{2}$/]);
    if (fields.dstMac) checks.push(['目的 MAC', fields.dstMac, /^([0-9A-Fa-f]{2}[-:]){5}[0-9A-Fa-f]{2}$/]);
  }
  if (['arp', 'ip', 'icmp', 'udp', 'tcp', 'igmp'].includes(template) && fields.srcIp) {
    checks.push(['源 IP', fields.srcIp, /^(\d{1,3}\.){3}\d{1,3}$/]);
  }
  if (['arp', 'ip', 'icmp', 'udp', 'tcp'].includes(template) && fields.dstIp) {
    checks.push(['目的 IP', fields.dstIp, /^(\d{1,3}\.){3}\d{1,3}$/]);
  }
  if (template === 'igmp' && fields.groupIp) checks.push(['组播组', fields.groupIp, /^(\d{1,3}\.){3}\d{1,3}$/]);
  for (const [label, value, pattern] of checks) {
    if (!pattern.test(String(value).trim())) throw new Error(label + '格式无效：' + value);
  }
  if (['arp', 'ip', 'icmp', 'udp', 'tcp', 'igmp'].includes(template)) {
    for (const [label, value] of [['源 IP', fields.srcIp], ['目的 IP', fields.dstIp]]) {
      if (!value) continue;
      if (!FRAME.parseIp(value)) throw new Error(label + '不是有效的 IPv4 地址：' + value);
    }
    if (template === 'igmp' && fields.groupIp && !FRAME.parseIp(fields.groupIp)) throw new Error('组播组不是有效的 IPv4 地址：' + fields.groupIp);
  }
}

/* 字段变化：与原版“发送时字段递增/递减”一致，按报文序号推进指定字段。
   IPv4 / MAC 按地址整体做模运算进位，端口与序号在自身取值范围内回绕。 */
const VARIATION_FIELDS = {
  arp: ['srcIp', 'dstIp', 'srcMac', 'dstMac'],
  mac: ['srcMac', 'dstMac'],
  ip: ['srcIp', 'dstIp', 'ipId', 'srcMac', 'dstMac'],
  icmp: ['srcIp', 'dstIp', 'icmpSeq', 'srcMac', 'dstMac'],
  udp: ['srcIp', 'dstIp', 'srcPort', 'dstPort', 'srcMac', 'dstMac'],
  tcp: ['srcIp', 'dstIp', 'srcPort', 'dstPort', 'seq', 'srcMac', 'dstMac'],
  igmp: ['srcIp', 'groupIp', 'srcMac']
};
const NUMERIC_RANGE = {
  srcPort: [1, 65535],
  dstPort: [1, 65535],
  ipId: [0, 65535],
  icmpSeq: [0, 65535],
  seq: [0, 0xffffffff]
};
function parseMac(value) {
  const text = FRAME.normalizeMac(value);
  if (!text) return null;
  return text.split('-').map(x => parseInt(x, 16) & 255);
}
/* 兼容多种 MAC 写法：引擎在构建报文前统一成大写短横线格式。 */
function normalizeMacFields(fields) {
  if (!fields) return fields;
  ['srcMac', 'dstMac'].forEach(key => {
    if (!fields[key]) return;
    const mac = FRAME.normalizeMac(fields[key]);
    if (mac) fields[key] = mac;
  });
  return fields;
}
function macNumber(bytes) {
  let n = 0;
  for (const b of bytes) n = n * 256 + b;
  return n;
}
function numberMac(n) {
  const out = [];
  let value = n;
  for (let i = 0; i < 6; i++) { out.unshift(value % 256); value = Math.floor(value / 256); }
  return out.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('-');
}
function ipNumber(text) {
  const p = FRAME.parseIp(text);
  if (!p) return null;
  return ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3];
}
function numberIp(n) {
  const value = ((n % 4294967296) + 4294967296) % 4294967296;
  return [Math.floor(value / 16777216), Math.floor(value / 65536) % 256, Math.floor(value / 256) % 256, value % 256].join('.');
}
function advanceValue(field, current, variation, changes, template) {
  const step = variation.step * changes;
  if (variation.mode === 'dec') {
    if (field === 'srcIp' || field === 'dstIp' || field === 'groupIp') {
      const base = ipNumber(current);
      if (base == null) return current;
      return numberIp(base - step);
    }
    if (field === 'srcMac' || field === 'dstMac') {
      const base = parseMac(current);
      if (!base) return current;
      const mod = 281474976710656;
      return numberMac(((macNumber(base) - step) % mod + mod) % mod);
    }
    const range = NUMERIC_RANGE[field];
    if (!range) return current;
    const base = integer(current, range[0], range[0], range[1]);
    const span = range[1] - range[0] + 1;
    return String(((base - range[0] - step) % span + span) % span + range[0]);
  }
  if (field === 'srcIp' || field === 'dstIp' || field === 'groupIp') {
    const base = ipNumber(current);
    if (base == null) return current;
    return numberIp(base + step);
  }
  if (field === 'srcMac' || field === 'dstMac') {
    const base = parseMac(current);
    if (!base) return current;
    return numberMac((macNumber(base) + step) % 281474976710656);
  }
  const range = NUMERIC_RANGE[field];
  if (!range) return current;
  const base = integer(current, range[0], range[0], range[1]);
  const span = range[1] - range[0] + 1;
  return String(((base - range[0] + step) % span) + range[0]);
}
/* 多个字段可以同时变化：fields 支持数组、对象映射，也保留旧版单字段
   { field, mode, step, every } 的读法，导入的历史配置仍可直接发送。 */
function normalizeVariation(raw, template) {
  if (!raw || raw.enabled === false || raw.enabled === 'false') return null;
  const allowed = VARIATION_FIELDS[template] || [];
  let list = [];
  if (Array.isArray(raw.fields)) {
    list = raw.fields;
  } else if (raw.fields && typeof raw.fields === 'object') {
    list = Object.keys(raw.fields).map(field => Object.assign({ field }, raw.fields[field] || {}));
  } else if (raw.field) {
    list = [{ field: raw.field, mode: raw.mode, step: raw.step, every: raw.every }];
  }
  const seen = new Set();
  const fields = [];
  for (const entry of list) {
    const item = typeof entry === 'string' ? { field: entry } : (entry || {});
    const field = String(item.field || '');
    if (!field || seen.has(field)) continue;
    if (!allowed.includes(field)) throw new Error('模板 ' + template.toUpperCase() + ' 不支持字段变化：' + field);
    seen.add(field);
    fields.push({
      field,
      mode: item.mode === 'dec' ? 'dec' : 'inc',
      step: integer(item.step, 1, 1, 1000000),
      every: integer(item.every, 1, 1, 100000)
    });
  }
  if (!fields.length) return null;
  return { fields };
}

class Sender extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.psDir = options.psDir || path.join(__dirname, '..', 'ps');
    this.captureManager = options.captureManager;
    this.getSnapshot = options.getSnapshot || (() => null);
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.proc = null;
    this.rl = null;
    this.timer = null;
    this.watchdog = null;
    this.progressTimer = null;
    this.status = 'idle';
    this.error = '';
    this.adapter = null;
    this.device = '';
    this.template = 'arp';
    this.fields = {};
    this.payload = '';
    this.frame = null;
    this.frameHex = '';
    this.count = 1;
    this.interval = 1000;
    this.sent = 0;
    this.acked = 0;
    this.failed = 0;
    this.bytesSent = 0;
    this.variation = null;
    this.startedAt = 0;
    this.finishedAt = 0;
    this.stopRequested = false;
    this.startPromise = null;
    this.starting = false;
    this.generation = 0;
  }

  powershellPath() {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(direct) ? direct : 'powershell.exe';
  }

  scriptPath() {
    return path.join(this.psDir, 'capture.ps1');
  }

  log(level, message) {
    const entry = { time: clock(), level, text: message };
    if (this.logger) this.logger(entry);
    this.emit('log', entry);
  }

  history() {
    const list = this.store.get('sendHistory', []);
    return Array.isArray(list) ? list.slice(0, 20) : [];
  }

  stats() {
    const elapsedMs = this.startedAt ? Math.max(0, (this.finishedAt || Date.now()) - this.startedAt) : 0;
    const seconds = elapsedMs / 1000;
    return {
      bytesSent: this.bytesSent,
      elapsedMs,
      pps: seconds > 0 ? Math.round((this.sent / seconds) * 10) / 10 : 0,
      bandwidth: seconds > 0 ? Math.round((this.bytesSent * 8) / seconds) : 0
    };
  }

  publicState() {
    const metrics = this.stats();
    const broadcast = this.failed === 0 && this.acked > 0 && this.status !== 'sending' ? 'ok' : (this.status === 'sending' ? 'sending' : this.status === 'error' ? 'error' : 'idle');
    return {
      status: this.status,
      active: this.status === 'sending' || this.status === 'starting',
      error: this.error || '',
      adapter: this.adapter ? { id: this.adapter.id, short: this.adapter.short, name: this.adapter.name, ip: this.adapter.ip, mac: this.adapter.mac } : null,
      device: this.device,
      template: this.template,
      target: targetOf(this.template, this.fields),
      count: this.count,
      interval: this.interval,
      sent: this.sent,
      acked: this.acked,
      failed: this.failed,
      bytesSent: metrics.bytesSent,
      elapsedMs: metrics.elapsedMs,
      pps: metrics.pps,
      bandwidth: metrics.bandwidth,
      variation: this.variation ? { fields: this.variation.fields.map(f => ({ ...f })) } : null,
      progress: this.count ? Math.min(100, Math.round((this.sent / this.count) * 100)) : 0,
      frameSize: this.frame ? this.frame.length : 0,
      frameHex: this.frameHex,
      startedAt: this.startedAt || 0,
      finishedAt: this.finishedAt || 0,
      result: broadcast,
      history: this.history(),
      platform: process.platform
    };
  }

  emitProgress(force) {
    if (this.progressTimer && !force) return;
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      const metrics = this.stats();
      this.emit('progress', {
        status: this.status,
        active: this.status === 'sending' || this.status === 'starting',
        sent: this.sent,
        acked: this.acked,
        failed: this.failed,
        count: this.count,
        bytesSent: metrics.bytesSent,
        elapsedMs: metrics.elapsedMs,
        pps: metrics.pps,
        bandwidth: metrics.bandwidth,
        progress: this.count ? Math.min(100, Math.round((this.sent / this.count) * 100)) : 0
      });
    }, 120);
    if (this.progressTimer.unref) this.progressTimer.unref();
  }

  buildPreview(input) {
    const template = String(input && input.template || 'arp').toLowerCase();
    if (!TEMPLATES.has(template)) throw new Error('不支持的报文模板：' + template);
    const snapshot = this.getSnapshot() || {};
    const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
    /* 预览必须按“真正会发出去的网卡”构造：回环口发不了原始帧，
       因此未指定网卡时跳过回环，与后端其它默认选择保持一致。 */
    const sendable = a => a && a.state === 'up' && a.type !== '回环' && String(a.id) !== 'lo';
    const adapter = adapters.find(a => String(a.id) === String(input && input.adapterId))
      || (this.adapter || adapters.find(sendable) || adapters.find(a => a.state === 'up') || adapters[0] || {});
    const fields = normalizeMacFields(Object.assign({}, input && input.fields || {}));
    const payload = String(input && input.payload == null ? '' : input.payload);
    if (fields.payloadMode === undefined && input && input.payloadMode) fields.payloadMode = input.payloadMode;
    validateFields(template, fields);
    const frame = FRAME.build(template, fields, adapter, payload);
    return { hex: Array.from(frame).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' '), size: frame.length, adapterId: adapter.id || null };
  }

  async resolveDevice(adapterId) {
    if (process.platform !== 'win32') throw new Error('报文发送仅在 Windows 桌面版可用（需要 Npcap/WinPcap）。');
    const snapshot = this.getSnapshot() || {};
    const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
    if (!adapterId || adapterId === 'all') throw new Error('发送报文必须选择一块具体网卡。');
    const adapter = adapters.find(a => String(a.id) === String(adapterId));
    if (!adapter) throw new Error('找不到所选网卡，请刷新后重试。');
    if (adapter.type === '回环' || String(adapter.id) === 'lo') throw new Error('回环接口不支持原始报文发送，请选择物理网卡。');
    if (adapter.state !== 'up') throw new Error('网卡 ' + adapter.short + ' 当前未连接，无法发送。');
    const match = devices => devices.find(item => String(item.adapterId) === String(adapter.id)) ||
      devices.find(item => item.guid && adapter.guid && item.guid === String(adapter.guid).toUpperCase());
    /* Npcap 设备列表带缓存：网卡刚启用、重新插拔或驱动重装后缓存会过期。
       首次未命中时强制重新枚举一次，避免“选了网卡却永远报找不到设备”。 */
    let devices = await this.captureManager.listDevices(false);
    let device = match(devices);
    if (!device) {
      devices = await this.captureManager.listDevices(true);
      device = match(devices);
    }
    if (!device) {
      const known = devices.length ? '已枚举到 ' + devices.length + ' 个 Npcap 设备，但没有与 ' + adapter.short + ' 匹配的项。' : '当前没有枚举到任何 Npcap 设备。';
      throw new Error('Npcap 未提供与 ' + adapter.short + ' 对应的发送接口。' + known + '请点击“刷新网卡”后重试，并确认已安装 Npcap（WinPcap 兼容模式）且以管理员身份运行。');
    }
    return { adapter, device };
  }

  async start(input) {
    /* resolveDevice 会等 Npcap 设备枚举；期间 status 仍是 idle/上次终态，
       只用 status 守卫会让并发两次 start 各起一个 PowerShell 发送进程。 */
    if (this.starting) throw new Error('正在启动发送，请稍候。');
    if (this.status === 'sending' || this.status === 'starting') throw new Error('正在发送，请先停止当前任务。');
    if (!input || !input.adapterId) throw new Error('请选择发送网卡');
    this.starting = true;
    let template;
    let count;
    let interval;
    let fields;
    let payload;
    let variation;
    let resolved;
    let frame;
    try {
      template = String(input.template || '').toLowerCase();
      if (!TEMPLATES.has(template)) throw new Error('不支持的报文模板：' + (input.template || '—'));
      count = integer(input.count, 1, 1, 100000);
      interval = integer(input.interval, 1000, 50, 60000);
      fields = normalizeMacFields(Object.assign({}, input.fields || {}));
      payload = String(input.payload == null ? '' : input.payload);
      if (payload.length > 4096) throw new Error('载荷过长（最多 4096 字符）');
      if (fields.payloadMode === undefined && input.payloadMode) fields.payloadMode = input.payloadMode;
      validateFields(template, fields);
      variation = normalizeVariation(input.variation, template);
      if (!fs.existsSync(this.scriptPath())) throw new Error('缺少抓包桥接脚本 capture.ps1');
      resolved = await this.resolveDevice(input.adapterId);
      frame = FRAME.build(template, fields, resolved.adapter, payload);
      if (!frame.length || frame.length > 65535) throw new Error('报文长度无效');
    } catch (err) {
      this.starting = false;
      throw err;
    }
    this.error = '';
    this.adapter = resolved.adapter;
    this.device = resolved.device.name;
    this.template = template;
    this.fields = fields;
    this.payload = payload;
    this.variation = variation;
    this.frame = Buffer.from(frame);
    this.frameHex = Array.from(this.frame).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    this.count = count;
    this.interval = interval;
    this.sent = 0;
    this.acked = 0;
    this.failed = 0;
    this.bytesSent = 0;
    this.startedAt = Date.now();
    this.finishedAt = 0;
    this.stopRequested = false;
    this.status = 'starting';
    this.generation += 1;
    const generation = this.generation;
    this.emit('state', this.publicState());

    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath(), '-Mode', 'send', '-Device', resolved.device.name];
    const proc = spawn(this.powershellPath(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let ready = false;
    let settle;
    this.startPromise = new Promise((resolve, reject) => {
      settle = {
        resolve: value => { this.starting = false; resolve(value); },
        reject: err => { this.starting = false; reject(err); }
      };
    });
    const startTimer = setTimeout(() => {
      if (ready || generation !== this.generation) return;
      ready = true;
      this.status = 'error';
      this.error = '发送桥接启动超时（Npcap 未响应）';
      try { proc.kill(); } catch { }
      if (settle) settle.reject(new Error(this.error));
      this.emit('state', this.publicState());
    }, 15000);
    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;
    rl.on('line', line => {
      if (generation !== this.generation) return;
      const text = String(line || '').trim();
      if (!text) return;
      let msg;
      try { msg = JSON.parse(text); } catch { this.log('warn', '发送桥接输出：' + text.slice(0, 300)); return; }
      if (msg.type === 'ready') {
        clearTimeout(startTimer);
        if (ready) return;
        /* 用户在“启动中”点了停止：迟到的 ready 不能把发送计时器重新拉起来，
           但这次发起的 Promise 必须结算、进程必须收掉——否则 start() 里的 await
           永不返回，starting 标志也永远不清，之后每次发送都会被“正在启动发送”
           挡回来，只能重启应用才能恢复。 */
        if (this.status !== 'starting') {
          ready = true;
          if (settle) settle.reject(new Error(this.error || '发送已取消'));
          if (this.proc === proc) this.proc = null;
          try { proc.kill(); } catch { }
          if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
          this.emit('state', this.publicState());
          return;
        }
        ready = true;
        this.status = 'sending';
        this.log('ok', '开始发送 · ' + resolved.adapter.short + ' · ' + template.toUpperCase() + ' · ' + count + ' 个 · ' + interval + ' ms');
        this.emit('state', this.publicState());
        if (settle) settle.resolve(this.publicState());
        this.beginTimer();
      } else if (msg.type === 'result') {
        if (msg.ok) this.acked += 1;
        else {
          this.failed += 1;
          if (!this.error) this.error = String(msg.error || '发送失败');
          this.log('error', '发送失败：' + (msg.error || 'pcap_sendpacket 返回错误'));
        }
        this.emitProgress();
        this.checkComplete();
      } else if (msg.type === 'error') {
        this.error = String(msg.message || '发送失败');
        if (!ready) {
          ready = true;
          clearTimeout(startTimer);
          this.status = 'error';
          if (settle) settle.reject(new Error(this.error));
        }
        this.log('error', this.error);
        this.emitProgress(true);
        this.emit('state', this.publicState());
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => {
      if (generation !== this.generation) return;
      const text = String(chunk).trim();
      if (text) this.log('warn', 'capture.ps1 stderr: ' + text.slice(0, 400));
    });
    proc.on('error', err => {
      if (generation !== this.generation) return;
      this.error = '无法启动发送桥接：' + err.message;
      this.status = 'error';
      clearTimeout(startTimer);
      this.proc = null;
      if (!ready && settle) { ready = true; settle.reject(new Error(this.error)); }
      this.emit('state', this.publicState());
    });
    proc.on('exit', code => {
      if (generation !== this.generation) return;
      clearTimeout(startTimer);
      if (this.proc === proc) this.proc = null;
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      if (!ready) {
        const cancelled = this.status === 'stopped';
        ready = true;
        if (!cancelled) {
          this.error = this.error || ('发送桥接启动失败（退出码 ' + code + '）');
          this.status = 'error';
        }
        if (settle) settle.reject(new Error(cancelled ? '发送已取消' : this.error));
      } else if (this.status === 'sending') {
        this.failed = Math.max(this.failed, this.sent - this.acked);
        this.status = this.failed ? 'error' : 'stopped';
        if (!this.error) this.error = '发送桥接意外退出（code ' + code + '）';
        this.finishSummary();
      }
      if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
      this.emit('state', this.publicState());
    });
    return this.startPromise;
  }

  frameAt(index) {
    const variation = this.variation;
    if (!variation || !variation.fields.length) return this.frame;
    const defaults = (FRAME.defaults(this.adapter || {}) || {})[this.template] || {};
    const base = Object.assign({}, defaults, this.fields);
    let changed = false;
    for (const item of variation.fields) {
      const changes = Math.floor(index / item.every);
      if (changes <= 0) continue;
      const current = base[item.field] != null ? base[item.field] : defaults[item.field];
      if (current == null) continue;
      base[item.field] = advanceValue(item.field, current, item, changes, this.template);
      changed = true;
    }
    if (!changed) return this.frame;
    return Buffer.from(FRAME.build(this.template, base, this.adapter, this.payload));
  }

  beginTimer() {
    const generation = this.generation;
    const tick = () => {
      if (generation !== this.generation) return;
      if (this.status !== 'sending' || !this.proc) return;
      if (this.stopRequested || this.sent >= this.count) {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        this.armWatchdog();
        return;
      }
      try {
        const frame = this.frameAt(this.sent);
        this.proc.stdin.write(frame.toString('base64') + '\n');
        this.sent += 1;
        this.bytesSent += frame.length;
        this.emitProgress();
      } catch (err) {
        this.error = '写入发送桥接失败：' + err.message;
        this.status = 'error';
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        this.finishSummary();
        this.emit('state', this.publicState());
        return;
      }
      if (this.sent >= this.count) this.armWatchdog();
    };
    tick();
    if (this.sent < this.count && this.status === 'sending') {
      this.timer = setInterval(tick, this.interval);
      if (this.timer.unref) this.timer.unref();
    }
  }

  armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    const generation = this.generation;
    const deadline = Math.max(3000, Math.min(10000, this.interval * 2 + 3000));
    this.watchdog = setTimeout(() => {
      if (generation !== this.generation) return;
      this.watchdog = null;
      if (this.status !== 'sending') return;
      /* 未收到结果的报文都要计入失败：旧公式 max(failed, sent-acked-failed)
         会漏掉一部分未确认报文，导致有丢包却显示“已停止且无错误”。 */
      this.failed = Math.max(this.failed, this.sent - this.acked);
      this.status = this.failed ? 'error' : 'stopped';
      if (this.failed && !this.error) this.error = '部分报文未收到发送确认';
      this.finishSummary();
      this.emit('state', this.publicState());
    }, deadline);
    if (this.watchdog.unref) this.watchdog.unref();
    this.checkComplete();
  }

  checkComplete() {
    if (this.status !== 'sending') return;
    if (this.sent >= this.count && this.acked + this.failed >= this.count) {
      if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
      this.status = this.failed ? 'error' : 'stopped';
      if (this.failed && !this.error) this.error = '部分报文发送失败';
      this.finishSummary();
      this.emit('state', this.publicState());
    }
  }

  finishSummary() {
    this.finishedAt = Date.now();
    this.stopRequested = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    this.emitProgress(true);
    if (this.proc) {
      try { this.proc.stdin.write('QUIT\n'); } catch { }
      const proc = this.proc;
      setTimeout(() => { try { proc.kill(); } catch { } }, 700).unref();
    }
    const entry = {
      time: clock(),
      template: this.template.toUpperCase(),
      target: targetOf(this.template, this.fields),
      adapter: this.adapter ? this.adapter.short : '—',
      count: this.acked,
      size: this.frame ? bytes(this.frame.length) : '—',
      status: this.failed ? 'partial' : 'ok'
    };
    const list = [entry].concat(this.history()).slice(0, 20);
    this.store.set('sendHistory', list);
    this.log(this.failed ? 'warn' : 'ok', '发送结束 · 成功 ' + this.acked + ' · 失败 ' + this.failed + ' · ' + entry.size);
    this.emit('state', this.publicState());
  }

  async stop() {
    if (this.status !== 'sending' && this.status !== 'starting') {
      return this.publicState();
    }
    const wasStarting = this.status === 'starting';
    this.stopRequested = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    /* 先结算未确认报文再定状态：否则中途停止时 failed 已大于 0，
       状态却仍是“已停止”，界面会把丢包当成正常结束。 */
    this.failed = Math.max(this.failed, this.sent - this.acked);
    this.status = this.failed ? 'error' : 'stopped';
    this.finishSummary();
    this.emit('state', this.publicState());
    if (wasStarting && this.proc) {
      /* “启动中”被停止时发送进程还卡在设备打开阶段：不杀掉它就永远等不到 exit，
         发起调用的 Promise 也就一直悬着（同时白占一个 Npcap 句柄）。
         杀掉之后 exit 分支会按“发送已取消”结算。 */
      const proc = this.proc;
      this.proc = null;
      try { proc.kill(); } catch { }
      if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
    }
    return this.publicState();
  }

  dispose() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    if (this.proc) {
      try { this.proc.stdin.write('QUIT\n'); } catch { }
      const proc = this.proc;
      try { proc.kill(); } catch { }
      this.proc = null;
    }
    if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
    this.removeAllListeners();
  }
}

module.exports = { Sender, _variants: { advanceValue, normalizeVariation, VARIATION_FIELDS } };
