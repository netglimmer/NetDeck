'use strict';

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');

/* Long-lived Windows PowerShell bridge. Add-Type is compiled once, then each
   request is one JSON line. Requests are serialized by the PS loop.

   A timeout retires the whole process generation. Merely deleting a pending
   Promise is unsafe: system.ps1 may still be inside a network write and the next
   stdin line would queue behind it. Retirement rejects every request in that
   generation, closes/kills its process and forces the next request onto a new
   process. Late output/exit/error from the old process cannot clear the new one. */
class WindowsSystem {
  constructor(options) {
    const opts = options || {};
    this.psDir = opts.psDir || path.join(__dirname, '..', 'ps');
    this.script = path.join(this.psDir, 'system.ps1');
    /* 主机信息（NetAPI）单独一个进程：NetAPI 在不可达主机上可能阻塞十几秒，
       不能让它拖住 Ping / 快照 / 扫描这些主桥接请求。 */
    this.hostScript = path.join(this.psDir, 'hostinfo.ps1');
    this.log = opts.log || (() => {});
    this.spawn = opts.spawn || spawn;
    this.proc = null;
    this.procGeneration = 0;
    this.generation = 0;
    this.pending = new Map();
    this.nextId = 1;
    this.disposed = false;
    this.startPromise = null;
    this.lastStderr = '';
    this.lastExit = null;
    this.spawnedAt = 0;
    this.quickFailures = 0;
    this.blockedUntil = 0;
    this.hostProc = null;
    this.hostProcGeneration = 0;
    this.hostGeneration = 0;
    this.hostPending = new Map();
    this.hostNextId = 1;
    this.hostStartPromise = null;
    this.hostLastStderr = '';
    this.hostLastExit = null;
    this.hostSpawnedAt = 0;
    this.hostQuickFailures = 0;
    this.hostBlockedUntil = 0;
  }

  /* powershell.exe is present on every supported Windows; pwsh.exe is only a
     fallback for hosts where Windows PowerShell was removed by policy. */
  powershellPath() {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(direct)) return direct;
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const pwsh = path.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
    if (fs.existsSync(pwsh)) return pwsh;
    return 'powershell.exe';
  }

  /* Diagnostics surfaced in the UI and in the engine log. */
  describe() {
    return {
      powershell: this.powershellPath(),
      script: this.script,
      running: !!(this.proc && !this.proc.killed),
      lastExit: this.lastExit,
      stderr: this.lastStderr.slice(-1200),
      hostScript: this.hostScript,
      hostRunning: !!(this.hostProc && !this.hostProc.killed),
      hostLastExit: this.hostLastExit,
      hostStderr: this.hostLastStderr.slice(-600)
    };
  }

  async start() {
    if (this.proc) return;
    if (this.startPromise) return this.startPromise;
    if (this.blockedUntil && Date.now() < this.blockedUntil) {
      const wait = Math.ceil((this.blockedUntil - Date.now()) / 1000);
      throw new Error('系统桥接连续启动失败，' + wait + ' 秒后自动重试。' + (this.lastStderr ? ' ' + this.lastStderr.slice(-300) : ''));
    }
    const generation = ++this.generation;
    let spawned;
    const promise = new Promise((resolve, reject) => {
      const ps = this.powershellPath();
      spawned = this.spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const proc = spawned;
      this.proc = proc;
      this.procGeneration = generation;
      this.spawnedAt = Date.now();
      this.lastStderr = '';
      this.log('system bridge start: ' + ps + ' -File ' + this.script);
      proc.stdout.setEncoding('utf8');
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', line => this.onLine(line, generation));
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => {
        if (generation !== this.generation) return;
        const text = String(chunk).trim();
        if (!text) return;
        this.lastStderr = (this.lastStderr + '\n' + text).slice(-4000);
        this.log('system.ps1 stderr: ' + text);
      });
      proc.stdin.on('error', err => {
        if (generation !== this.generation) return;
        /* 异步写管道错误必须有监听器，否则会变成 uncaught exception。 */
        this.log('system bridge stdin error: ' + err.message);
        this.retire(new Error('Windows 系统桥接输入通道已断开：' + err.message));
      });
      proc.on('error', err => {
        if (generation !== this.generation) return;
        this.log('system bridge spawn error: ' + err.message);
        this.proc = null;
        this.procGeneration = 0;
        this.startPromise = null;
        this.generation++;
        this.failAll(err);
        reject(err);
      });
      proc.on('exit', (code, signal) => {
        if (generation !== this.generation) return;
        const lifetime = Date.now() - this.spawnedAt;
        this.lastExit = { code, signal, lifetime, at: new Date().toISOString() };
        this.log(`system bridge exited (code=${code}, signal=${signal}, lifetime=${lifetime}ms)`);
        this.proc = null;
        this.procGeneration = 0;
        this.startPromise = null;
        this.generation++;
        this.quickFailures = lifetime < 10000 ? this.quickFailures + 1 : 0;
        if (this.quickFailures >= 2) {
          this.blockedUntil = Date.now() + 15000;
          this.quickFailures = 0;
        }
        const detail = this.lastStderr ? ' ' + this.lastStderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 400) : '';
        this.failAll(new Error('Windows 系统桥接进程已退出（code=' + code + '）。' + detail));
      });
      // The PS script reads stdin after compiling Add-Type. The pipe buffers it.
      resolve();
    });
    this.startPromise = promise.finally(() => {
      if (this.proc === spawned) this.startPromise = null;
    });
    return this.startPromise;
  }

  onLine(line, generation = this.generation) {
    if (generation !== this.generation) return;
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch {
      this.log('system.ps1 non-JSON output: ' + text.slice(0, 500));
      return;
    }
    if (msg.id == null) return;
    const item = this.pending.get(msg.id);
    if (!item || item.generation !== generation) return;
    this.pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.ok) item.resolve(msg.data);
    else {
      const error = new Error(msg.error || 'Windows 操作失败');
      error.code = msg.code;
      item.reject(error);
    }
  }

  failAll(error) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  /* Detach first so no new request can reach the old FIFO, then reject its whole
     generation and terminate it. Old event handlers only see a stale generation. */
  retire(error) {
    const proc = this.proc;
    if (proc) {
      this.proc = null;
      this.procGeneration = 0;
      this.startPromise = null;
      this.generation++;
      try { proc.stdin.end(); } catch { }
      try { proc.kill(); } catch { }
    }
    this.failAll(error || new Error('Windows 系统桥接已回收'));
    return proc;
  }

  async request(method, params, options) {
    if (this.disposed) throw new Error('系统桥接已关闭');
    await this.start();
    const proc = this.proc;
    const generation = this.procGeneration;
    if (!proc || !proc.stdin.writable) throw new Error('无法连接 Windows 系统桥接');
    const id = this.nextId++;
    const timeout = (options && options.timeout) || (method === 'snapshot' ? 45000 : 30000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('系统操作超时（' + method + '），已回收旧桥接进程');
        error.code = 'TIMEOUT';
        if (generation === this.procGeneration) this.retire(error);
        else reject(error);
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, generation });
      try {
        proc.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (generation === this.procGeneration) this.retire(err);
        reject(err);
      }
    });
  }

  /* 空闲时把桥接占用的物理页交还系统（对应 system.ps1 的 idle-trim）。守卫缺一不可：
     还在启动（startPromise）时发过去等于插在 Add-Type 编译中间；有 pending 时发过去
     会把用户的请求排到一次几百毫秒的裁剪之后；没进程可裁就是空转。
     这纯粹是省内存，任何失败都不允许冒泡成界面错误。 */
  async trim() {
    if (this.disposed || this.startPromise || !this.proc || this.pending.size !== 0) return null;
    try {
      return await this.request('idle-trim', {}, { timeout: 6000 });
    } catch (err) {
      this.log('idle-trim failed: ' + (err && err.message ? err.message : String(err)));
      return null;
    }
  }

  /* NetAPI 主机信息桥接。按行收发 JSON，与主桥接同构；懒启动，失败只影响
     名称补全，不影响扫描本身。 */
  async startHostInfo() {
    if (this.hostProc) return;
    if (this.hostStartPromise) return this.hostStartPromise;
    if (this.hostBlockedUntil && Date.now() < this.hostBlockedUntil) {
      const wait = Math.ceil((this.hostBlockedUntil - Date.now()) / 1000);
      throw new Error('主机信息桥接连续启动失败，' + wait + ' 秒后自动重试。' + (this.hostLastStderr ? ' ' + this.hostLastStderr.slice(-200) : ''));
    }
    const generation = ++this.hostGeneration;
    let spawned;
    const promise = new Promise((resolve, reject) => {
      const ps = this.powershellPath();
      spawned = this.spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.hostScript], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      const proc = spawned;
      this.hostProc = proc;
      this.hostProcGeneration = generation;
      this.hostSpawnedAt = Date.now();
      this.hostLastStderr = '';
      this.log('host info bridge start: ' + ps + ' -File ' + this.hostScript);
      proc.stdout.setEncoding('utf8');
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', line => this.onHostLine(line, generation));
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => {
        if (generation !== this.hostGeneration) return;
        const text = String(chunk).trim();
        if (!text) return;
        this.hostLastStderr = (this.hostLastStderr + '\n' + text).slice(-3000);
        this.log('hostinfo.ps1 stderr: ' + text);
      });
      proc.stdin.on('error', err => {
        if (generation !== this.hostGeneration) return;
        this.log('host info bridge stdin error: ' + err.message);
        this.retireHost(new Error('主机信息桥接输入通道已断开：' + err.message));
      });
      proc.on('error', err => {
        if (generation !== this.hostGeneration) return;
        this.log('host info bridge spawn error: ' + err.message);
        this.hostProc = null;
        this.hostProcGeneration = 0;
        this.hostStartPromise = null;
        this.hostGeneration++;
        this.failAllHost(err);
        reject(err);
      });
      proc.on('exit', (code, signal) => {
        if (generation !== this.hostGeneration) return;
        const lifetime = Date.now() - this.hostSpawnedAt;
        this.hostLastExit = { code, signal, lifetime, at: new Date().toISOString() };
        this.log(`host info bridge exited (code=${code}, signal=${signal}, lifetime=${lifetime}ms)`);
        this.hostProc = null;
        this.hostProcGeneration = 0;
        this.hostStartPromise = null;
        this.hostGeneration++;
        this.hostQuickFailures = lifetime < 10000 ? this.hostQuickFailures + 1 : 0;
        if (this.hostQuickFailures >= 2) {
          this.hostBlockedUntil = Date.now() + 15000;
          this.hostQuickFailures = 0;
        }
        const detail = this.hostLastStderr ? ' ' + this.hostLastStderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 300) : '';
        this.failAllHost(new Error('主机信息桥接进程已退出（code=' + code + '）。' + detail));
      });
      resolve();
    });
    this.hostStartPromise = promise.finally(() => {
      if (this.hostProc === spawned) this.hostStartPromise = null;
    });
    return this.hostStartPromise;
  }

  onHostLine(line, generation = this.hostGeneration) {
    if (generation !== this.hostGeneration) return;
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch {
      this.log('hostinfo.ps1 non-JSON output: ' + text.slice(0, 400));
      return;
    }
    if (msg.id == null) return;
    const item = this.hostPending.get(msg.id);
    if (!item || item.generation !== generation) return;
    this.hostPending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.ok) item.resolve(msg.data);
    else {
      const error = new Error(msg.error || '主机信息查询失败');
      error.code = msg.code;
      item.reject(error);
    }
  }

  failAllHost(error) {
    for (const item of this.hostPending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.hostPending.clear();
  }

  retireHost(error) {
    const proc = this.hostProc;
    if (proc) {
      this.hostProc = null;
      this.hostProcGeneration = 0;
      this.hostStartPromise = null;
      this.hostGeneration++;
      try { proc.stdin.end(); } catch { }
      try { proc.kill(); } catch { }
    }
    this.failAllHost(error || new Error('主机信息桥接已回收'));
    return proc;
  }

  /* 批量查询远端主机名 / 工作组 / 登录用户。ips 最多 128 个；budget 是单台
     NetAPI 的等待上限，不是整批总时长。 */
  async hostInfo(ips, options) {
    if (this.disposed) throw new Error('系统桥接已关闭');
    const list = Array.isArray(ips) ? ips : [];
    if (!list.length) return [];
    await this.startHostInfo();
    const proc = this.hostProc;
    const generation = this.hostProcGeneration;
    if (!proc || !proc.stdin.writable) throw new Error('无法连接主机信息桥接');
    const id = this.hostNextId++;
    const budget = (options && options.budgetMs) || 1000;
    const timeout = (options && options.timeout) || (budget + 11000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('主机信息查询超时，已回收旧桥接进程');
        error.code = 'TIMEOUT';
        if (generation === this.hostProcGeneration) this.retireHost(error);
        else reject(error);
      }, timeout);
      this.hostPending.set(id, { resolve, reject, timer, generation });
      try {
        proc.stdin.write(JSON.stringify({
          id,
          ips: list.slice(0, 128),
          budgetMs: budget,
          concurrency: (options && options.concurrency) || 32
        }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.hostPending.delete(id);
        if (generation === this.hostProcGeneration) this.retireHost(err);
        reject(err);
      }
    });
  }

  close() {
    this.disposed = true;
    this.retire(new Error('系统桥接已关闭'));
    this.retireHost(new Error('主机信息桥接已关闭'));
  }
}

module.exports = { WindowsSystem };
