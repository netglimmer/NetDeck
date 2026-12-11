'use strict';

/* Live packet capture and pcap import/export. Live traffic uses the original
   IPOP mechanism: wpcap.dll through capture.ps1 (Npcap/WinPcap). On systems
   without Npcap the UI receives a precise error; packets are never invented. */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { dissectEthernet, parseFile, writePcap } = require('./pcap');
const { clock } = require('./format');

const MAX_BUFFER = 2000;
const UI_FLUSH_MS = 250;
const UI_BATCH = 200;

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
function publicPacket(packet) {
  return {
    id: packet.id,
    time: packet.time,
    tsMillis: packet.tsMillis,
    src: packet.src,
    dst: packet.dst,
    proto: packet.proto,
    protoClass: packet.protoClass,
    len: packet.len,
    wireLen: packet.wireLen || packet.len,
    info: packet.info,
    srcPort: packet.srcPort,
    dstPort: packet.dstPort,
    ttl: packet.ttl,
    colorKey: packet.colorKey || ''
  };
}
function parseDeviceGuid(name) {
  const match = String(name || '').match(/\{([0-9a-fA-F-]{36})\}/);
  return match ? match[1].toUpperCase() : '';
}

class CaptureManager extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.psDir = options.psDir || path.join(__dirname, '..', 'ps');
    this.getSnapshot = options.getSnapshot || (() => null);
    this.logger = typeof options.logger === 'function' ? options.logger : null;
    this.proc = null;
    this.rl = null;
    this.status = 'idle';
    this.error = '';
    this.file = '';
    this.filter = '';
    this.adapter = null;
    this.device = '';
    this.startedAt = 0;
    this.stoppedAt = 0;
    this.packets = [];
    this.frames = new Map();
    this.nextId = 1;
    this.total = 0;
    this.dropped = 0;
    this.overflows = 0;
    this.pending = [];
    this.flushTimer = null;
    this.stopPromise = null;
    this.stopWait = null;
    this.stopTimer = null;
    this.startPromise = null;
    this.starting = false;
    this.deviceCache = null;
    this.dissectCtx = { tls: new Map() };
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

  captureDir() {
    const stored = this.store.get('settings', {}).captureDir;
    const dir = stored || path.join(this.dataDir, 'captures');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { }
    return dir;
  }

  stats() {
    return {
      total: this.total,
      buffered: this.packets.length,
      dropped: this.dropped,
      overflows: this.overflows
    };
  }

  publicState() {
    return {
      status: this.status,
      active: this.status === 'capturing' || this.status === 'starting' || this.status === 'stopping',
      error: this.error || '',
      file: this.file,
      filter: this.filter,
      adapter: this.adapter ? { id: this.adapter.id, short: this.adapter.short, name: this.adapter.name, ip: this.adapter.ip } : null,
      device: this.device,
      startedAt: this.startedAt || 0,
      stoppedAt: this.stoppedAt || 0,
      packets: this.packets.slice(-1000),
      ...this.stats(),
      platform: process.platform
    };
  }

  addPacket(packet, frame) {
    this.total += 1;
    this.frames.set(packet.id, frame);
    this.packets.push(packet);
    while (this.packets.length > MAX_BUFFER) {
      const removed = this.packets.shift();
      this.frames.delete(removed.id);
      this.overflows += 1;
    }
    this.pending.push(packet);
    if (this.pending.length > 1000) {
      const overflow = this.pending.length - 1000;
      this.pending.splice(0, overflow);
      this.dropped += overflow;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushUi(), UI_FLUSH_MS);
      if (this.flushTimer.unref) this.flushTimer.unref();
    }
  }

  flushUi() {
    this.flushTimer = null;
    if (!this.pending.length) return;
    const batch = this.pending.slice(-UI_BATCH).map(publicPacket);
    const droppedFromBatch = Math.max(0, this.pending.length - batch.length);
    this.pending = [];
    this.dropped += droppedFromBatch;
    this.emit('packets', { packets: batch, stats: this.stats(), omitted: droppedFromBatch });  }

  async listDevices(force) {
    if (process.platform !== 'win32') {
      throw new Error('实时抓包仅在 Windows 桌面版可用（需要 Npcap/WinPcap）。');
    }
    if (this.deviceCache && !force) return this.deviceCache;
    const result = await this.runOnce(['-Mode', 'list']);
    const devices = Array.isArray(result) ? result : (result && Array.isArray(result.devices) ? result.devices : []);
    const snapshot = this.getSnapshot() || {};
    const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
    const enriched = devices.map(device => {
      const guid = parseDeviceGuid(device.name);
      const adapter = adapters.find(a => String(a.guid || '').toUpperCase() === guid) ||
        adapters.find(a => device.description && String(a.name || '').toLowerCase() === String(device.description).toLowerCase());
      return {
        name: device.name,
        description: device.description || '',
        loopback: Boolean(device.loopback),
        adapterId: adapter ? adapter.id : null,
        adapterShort: adapter ? adapter.short : '未匹配网卡',
        adapterName: adapter ? adapter.name : '',
        guid,
        ip: adapter ? adapter.ip : '—',
        mac: adapter ? adapter.mac : '—'
      };
    });
    this.deviceCache = enriched;
    return enriched;
  }

  runOnce(args) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(this.scriptPath())) { reject(new Error('缺少抓包桥接脚本 capture.ps1')); return; }
      const proc = spawn(this.powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath()].concat(args), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { proc.kill(); } catch { }
        reject(new Error('抓包桥接启动超时'));
      }, 15000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', chunk => { stdout += chunk; });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => { stderr += chunk; });
      proc.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('无法启动抓包桥接：' + err.message));
      });
      proc.on('exit', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lines = stdout.split(/\r?\n/).filter(Boolean);
        let payload = null;
        let error = '';
        for (const line of lines) {
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'devices') payload = msg.devices;
            else if (msg.type === 'error') error = msg.message;
          } catch { }
        }
        if (error) reject(new Error(error));
        else if (code !== 0) reject(new Error('抓包桥接退出（code ' + code + '）' + (stderr.trim() ? '：' + stderr.trim().slice(0, 300) : '')));
        else if (!payload) reject(new Error('抓包桥接未返回设备列表' + (stderr.trim() ? '：' + stderr.trim().slice(0, 300) : '')));
        else resolve(payload);
      });
    });
  }

  resolveAdapter(adapterId) {
    const snapshot = this.getSnapshot() || {};
    const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
    if (!adapterId || adapterId === 'all') {
      throw new Error('实时抓包一次只能绑定一块网卡，请选择具体接口（不支持“全部接口”）。');
    }
    const adapter = adapters.find(a => String(a.id) === String(adapterId));
    if (!adapter) throw new Error('找不到所选网卡，请刷新网卡列表后重试。');
    if (adapter.state !== 'up') throw new Error('网卡 ' + adapter.short + ' 当前未连接（' + adapter.state + '）。');
    return adapter;
  }

  async start(options) {
    /* listDevices 在首次调用时要等 PowerShell 枚举设备，期间状态还是 idle；
       只用 status 做守卫会让连点两次都通过并各起一个抓包进程。 */
    if (this.starting) throw new Error('正在启动抓包，请稍候。');
    if (this.status === 'capturing' || this.status === 'starting' || this.status === 'stopping') throw new Error('已在捕获中，请先停止当前会话。');
    if (process.platform !== 'win32') throw new Error('实时抓包仅在 Windows 桌面版可用（需要 Npcap/WinPcap）。请使用“打开抓包文件”查看已有 pcap。');
    this.starting = true;
    let adapter;
    let filter;
    let file;
    let device;
    try {
      adapter = this.resolveAdapter(options && options.adapterId);
      filter = String((options && options.filter) || '').trim();
      file = options && options.file ? String(options.file) : '';
      if (!file) {
        file = path.join(this.captureDir(), 'capture_' + stamp() + '_' + Math.floor(Math.random() * 899 + 100) + '.pcap');
      } else {
        const dir = path.dirname(file);
        try { fs.mkdirSync(dir, { recursive: true }); } catch { }
      }
      if (!fs.existsSync(this.scriptPath())) throw new Error('缺少抓包桥接脚本 capture.ps1');
      const devices = await this.listDevices(false);
      device = devices.find(item => String(item.adapterId) === String(adapter.id)) ||
        devices.find(item => item.guid && adapter.guid && item.guid === String(adapter.guid).toUpperCase());
      if (!device) {
        throw new Error('Npcap 未提供与 ' + adapter.short + ' 对应的捕获接口。请确认已安装 Npcap（勾选 WinPcap 兼容模式）并使用管理员身份运行。');
      }
    } catch (err) {
      this.starting = false;
      throw err;
    }
    this.error = '';
    this.file = file;
    this.filter = filter;
    this.adapter = adapter;
    this.device = device.name;
    this.status = 'starting';
    this.error = '';
    this.startedAt = Date.now();
    this.stoppedAt = 0;
    this.emit('state', this.publicState());
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath(), '-Mode', 'capture', '-Device', device.name, '-Out', file];
    if (filter) args.push('-Filter', filter);
    const proc = spawn(this.powershellPath(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let ready = false;
    let settleStart;
    this.startPromise = new Promise((resolve, reject) => {
      settleStart = {
        resolve: value => { this.starting = false; resolve(value); },
        reject: err => { this.starting = false; reject(err); }
      };
    });
    const startTimer = setTimeout(() => {
      if (ready) return;
      ready = true;
      this.status = 'error';
      this.error = '抓包启动超时（Npcap 未响应）';
      this.emit('state', this.publicState());
      if (settleStart) settleStart.reject(new Error(this.error));
      try { proc.kill(); } catch { }
    }, 15000);
    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;
    rl.on('line', line => {
      if (this.proc !== proc) return;
      const text = String(line || '').trim();
      if (!text) return;
      let msg;
      try { msg = JSON.parse(text); } catch { this.log('warn', '抓包桥接输出：' + text.slice(0, 300)); return; }
      if (msg.type === 'ready') {
        ready = true;
        clearTimeout(startTimer);
        this.packets = [];
        this.frames.clear();
        this.pending = [];
        this.total = 0;
        this.dropped = 0;
        this.overflows = 0;
        this.nextId = 1;
        this.dissectCtx = { tls: new Map() };
        this.status = 'capturing';
        if (msg.file) this.file = msg.file;
        this.log('ok', '开始捕获 · ' + adapter.short + ' · ' + (filter || '无 BPF 过滤') + ' · ' + this.file);
        this.emit('state', this.publicState());
        if (settleStart) settleStart.resolve(this.publicState());
      } else if (msg.type === 'packet' && msg.data) {
        try {
          const frame = Buffer.from(msg.data, 'base64');
          const tsMillis = Number(msg.sec) * 1000 + Math.floor(Number(msg.usec) / 1000);
          const packet = dissectEthernet(frame, tsMillis, this.nextId++, this.dissectCtx);
          packet.wireLen = Number(msg.len) || frame.length;
          packet.len = Number(msg.len) || frame.length;
          this.addPacket(packet, frame);
        } catch (err) {
          this.log('warn', '无法解析捕获报文：' + err.message);
        }
      } else if (msg.type === 'stopped') {
        this.finishCapture('stopped', Number(msg.count) || this.total);
      } else if (msg.type === 'error') {
        const message = String(msg.message || '抓包失败');
        if (!ready) {
          ready = true;
          clearTimeout(startTimer);
          this.status = 'error';
          this.error = message;
          if (settleStart) settleStart.reject(new Error(message));
          this.emit('state', this.publicState());
        } else {
          this.error = message;
          this.log('error', '捕获异常：' + message);
          try { proc.kill(); } catch { }
          this.finishCapture('error', this.total);
        }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => {
      const text = String(chunk).trim();
      if (text) this.log('warn', 'capture.ps1 stderr: ' + text.slice(0, 400));
    });
    proc.on('error', err => {
      clearTimeout(startTimer);
      if (this.proc !== proc) return;
      this.status = 'error';
      this.error = '无法启动抓包桥接：' + err.message;
      this.proc = null;
      if (!ready && settleStart) settleStart.reject(new Error(this.error));
      this.emit('state', this.publicState());
    });
    proc.on('exit', code => {
      clearTimeout(startTimer);
      /* 只收尾自己启动的进程：旧会话的退出不能把后来已开始的捕获一并结束。 */
      if (this.proc !== proc) return;
      this.proc = null;
      if (!ready) {
        /* 进程在 ready 之前退出（非法 BPF、Npcap 装载失败等）：必须把状态
           从 starting/stopping 收敛到 error，否则后续 start/stop 全被挡住。 */
        this.status = 'error';
        this.error = '抓包桥接启动失败（退出码 ' + code + '）';
        if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
        if (settleStart) settleStart.reject(new Error(this.error));
        this.emit('state', this.publicState());
        if (this.stopPromise) { const done = this.stopPromise; this.stopPromise = null; done(); }
        return;
      }
      if (this.status === 'capturing' || this.status === 'starting' || this.status === 'stopping') {
        this.finishCapture('exit', this.total, code);
      }
    });
    return this.startPromise;
  }

  finishCapture(reason, count, code) {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    this.flushUi();
    const wasActive = this.status !== 'idle' && this.status !== 'loaded';
    this.status = reason === 'error' ? 'error' : (this.packets.length ? 'loaded' : 'idle');
    if (reason === 'exit' && code && !this.error) {
      this.status = this.total ? 'loaded' : 'error';
      this.error = '抓包桥接意外退出（code ' + code + '）';
    }
    this.stoppedAt = Date.now();
    this.proc = null;
    if (this.rl) { try { this.rl.close(); } catch { } this.rl = null; }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (wasActive) this.log(reason === 'error' ? 'error' : 'info', '捕获结束 · 共 ' + count + ' 个报文' + (this.file ? ' · ' + this.file : ''));
    this.emit('state', this.publicState());
    if (this.stopPromise) { const done = this.stopPromise; this.stopPromise = null; done(); }
  }

  async stop() {
    /* 重复点“停止”必须复用同一个收尾 Promise：旧实现会覆盖 stopPromise，
       第一个调用方的 Promise 永远不 resolve，界面一直卡在“停止中”。 */
    if (this.stopWait) return this.stopWait;
    if (!this.proc || this.status === 'idle' || this.status === 'loaded') {
      if (this.status === 'error') throw new Error(this.error || '上次捕获失败');
      return this.publicState();
    }
    this.status = 'stopping';
    this.emit('state', this.publicState());
    const proc = this.proc;
    const wait = new Promise(resolve => {
      this.stopPromise = () => {
        this.stopWait = null;
        resolve(this.publicState());
      };
    });
    this.stopWait = wait;
    try { proc.stdin.write('STOP\n'); } catch { }
    this.stopTimer = setTimeout(() => {
      this.log('warn', '抓包进程未在超时内停止，正在结束进程。');
      try { proc.kill(); } catch { }
      setTimeout(() => {
        if (this.stopPromise) {
          this.finishCapture('stopped', this.total);
        }
      }, 600);
    }, 6000);
    return wait;
  }

  open(filePath) {
    if (!filePath) throw new Error('缺少抓包文件路径');
    if (this.status === 'capturing' || this.status === 'starting' || this.status === 'stopping') {
      throw new Error('请先停止当前捕获，再打开抓包文件。');
    }
    const packets = parseFile(filePath);
    this.packets = [];
    this.frames.clear();
    this.nextId = 1;
    for (const p of packets) {
      const frame = Buffer.from(String(p.bytesHex || '').replace(/[^0-9a-f]/gi, ''), 'hex');
      const packet = { ...p, id: this.nextId++ };
      packet.wireLen = packet.wireLen || frame.length;
      this.frames.set(packet.id, frame);
      this.packets.push(packet);
    }
    while (this.packets.length > MAX_BUFFER) {
      const removed = this.packets.shift();
      this.frames.delete(removed.id);
      this.overflows += 1;
    }
    this.total = packets.length;
    this.dropped = 0;
    this.file = filePath;
    this.filter = '';
    this.adapter = null;
    this.device = '';
    this.error = '';
    this.startedAt = 0;
    this.stoppedAt = Date.now();
    this.status = packets.length ? 'loaded' : 'idle';
    this.log('ok', '已载入抓包文件 · ' + packets.length + ' 个报文 · ' + path.basename(filePath));
    this.emit('state', this.publicState());
    return this.publicState();
  }

  packet(id) {
    const packet = this.packets.find(p => String(p.id) === String(id));
    if (!packet) throw new Error('报文不存在（可能已被缓冲区淘汰）');
    const frame = this.frames.get(packet.id);
    if (!frame) throw new Error('报文内容已释放');
    return {
      ...publicPacket(packet),
      bytesHex: frame.toString('hex').toUpperCase(),
      length: frame.length
    };
  }

  /* 分析模块需要的原始帧与时间戳。返回副本引用即可：帧缓冲在缓冲区淘汰前
     不会改变，分析在调用线程内同步完成。 */
  analysisItems() {
    return this.packets
      .map(packet => ({
        id: packet.id,
        tsMillis: packet.tsMillis,
        wireLen: packet.wireLen || packet.len,
        frame: this.frames.get(packet.id)
      }))
      .filter(item => Buffer.isBuffer(item.frame));
  }

  exportTo(target) {
    if (!this.packets.length) throw new Error('没有可导出的报文');
    const targetPath = target || path.join(this.captureDir(), 'capture_' + stamp() + '.pcap');
    try { fs.mkdirSync(path.dirname(targetPath), { recursive: true }); } catch { }
    if (this.file && fs.existsSync(this.file) && this.status !== 'capturing' && this.file.toLowerCase().endsWith('.pcap')) {
      try {
        fs.copyFileSync(this.file, targetPath);
        return { file: targetPath, packets: this.total, copied: true };
      } catch { }
    }
    const frames = this.packets.map(p => ({
      bytesHex: (this.frames.get(p.id) || Buffer.alloc(0)).toString('hex'),
      tsMillis: p.tsMillis,
      wireLen: p.wireLen
    })).filter(p => p.bytesHex);
    const buffer = writePcap(frames);
    fs.writeFileSync(targetPath, buffer);
    return { file: targetPath, packets: frames.length, copied: false };
  }

  clear() {
    if (this.status === 'capturing' || this.status === 'starting' || this.status === 'stopping') {
      throw new Error('请先停止捕获，再清空缓冲区。');
    }
    this.packets = [];
    this.frames.clear();
    this.total = 0;
    this.dropped = 0;
    this.overflows = 0;
    this.file = '';
    this.status = 'idle';
    this.emit('state', this.publicState());
    return this.publicState();
  }

  /* 退出兜底：不等抓包进程优雅收尾，直接结束，避免残留 PowerShell / Npcap。 */
  killNow() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.proc) {
      try { this.proc.stdin.write('STOP\n'); } catch { }
      try { this.proc.kill(); } catch { }
      this.proc = null;
    }
  }

  async dispose() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.proc) {
      try { this.proc.stdin.write('STOP\n'); } catch { }
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { this.proc && this.proc.kill(); } catch { }
          resolve();
        }, 1500);
        const proc = this.proc;
        if (!proc) { clearTimeout(timer); resolve(); return; }
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    this.proc = null;
    this.removeAllListeners();
  }
}

module.exports = { CaptureManager };
