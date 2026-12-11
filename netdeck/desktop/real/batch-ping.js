'use strict';

/* PingInfoView-style batch pinger.

   Every host is probed by an actual OS ping process (ping.exe on Windows) so
   the result is identical to what the operator sees in a console, including
   ARP resolution and routing. Processes are spawned directly from Node rather
   than through the serialized PowerShell bridge: a 16-way batch must never
   block interface/route polling. Output is parsed with locale-tolerant
   regular expressions and decoded with the console code page that matches
   the system locale (see decodeConsole below). */

const { spawn } = require('node:child_process');
const net = require('node:net');

const IS_WINDOWS = process.platform === 'win32';

/* ping.exe 按控制台 OEM 代码页输出：中文 Windows 是 CP936（GBK），俄语是 CP866，
   启用“使用 UTF-8 语言包”的机器则直接是 UTF-8。之前一律按 latin1 解码，ASCII 的
   ttl=/时间数字还能解析，但“请求超时/找不到主机/无法访问”这类本地化提示变成乱码，
   界面上的失败原因只能显示笼统的“无响应”。
   因此按语言环境选择解码：系统语言是中文才用 GBK（TextDecoder 不支持时退回
   latin1，ttl / 时间仍在），其余用 UTF-8——非法字节只产生替换字符，不会破坏
   ttl / 时间字段。 */
let gbkDecoder = null;
let gbkProbed = false;
const CONSOLE_IS_GBK = (() => {
  if (!IS_WINDOWS) return false;
  try { return /^zh\b/i.test(String(Intl.DateTimeFormat().resolvedOptions().locale || '')); } catch { return false; }
})();
function decodeConsole(buffer, codec) {
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer));
  const wantGbk = codec ? String(codec).toLowerCase() === 'gbk' : CONSOLE_IS_GBK;
  if (!wantGbk) return raw.toString('utf8');
  if (!gbkProbed) {
    gbkProbed = true;
    try { gbkDecoder = new TextDecoder('gbk'); } catch { gbkDecoder = null; }
  }
  if (!gbkDecoder) return raw.toString('latin1');
  try { return gbkDecoder.decode(raw); } catch { return raw.toString('latin1'); }
}

function normalizeSource(source) {
  return String(source == null ? '' : source).trim().replace(/^\[|\]$/g, '');
}

/* Zone suffixes (fe80::1%12) are legal for Windows ping but not for net.isIP. */
function addressFamily(value) {
  const text = normalizeSource(value).replace(/%.*$/, '');
  return net.isIP(text);
}

/* 目标不能带着 ping 的选项字符：批量列表是纯文本框，一行以 “-” 开头
   （“-t”“-w”“--version”）会被系统 ping 当成参数，探测行为直接被改写——
   “-t” 会让那一路协程永远打下去，界面却只会显示“正在探测”。 */
const TARGET_RE = /^[A-Za-z0-9\u4e00-\u9fa5._:\-%[\]]{1,253}$/;
function validTarget(target) {
  const text = String(target == null ? '' : target).trim();
  if (!text || text.startsWith('-') || /\s/.test(text)) return false;
  return TARGET_RE.test(text);
}

function buildArgs(target, size, timeout, source) {
  const host = String(target == null ? '' : target).replace(/^\[|\]$/g, '');
  const v6 = addressFamily(host) === 6;
  const src = normalizeSource(source);
  const srcFamily = addressFamily(src);
  if (IS_WINDOWS) {
    const args = ['-n', '1', '-l', String(Math.max(0, Math.min(65500, size))), '-w', String(Math.max(100, timeout))];
    /* -4/-6 同时决定主机名解析族：指定源地址后必须按源地址的族解析，
       否则 IPv4 源会被拿去发 IPv6 主机名的 AAAA 记录。 */
    if (srcFamily === 4) args.push('-4');
    else if (srcFamily === 6 || v6) args.push('-6');
    if (src) args.push('-S', src);
    args.push(host);
    return args;
  }
  const args = ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeout / 1000))), '-s', String(Math.max(8, Math.min(65500, size)))];
  /* 与 Windows 同口径：-4/-6 同时决定主机名解析族，指定源地址后按源地址族解析，
     否则 IPv6 源配主机名时 iputils 默认走 A 记录，探测直接失败。 */
  if (srcFamily === 4) args.push('-4');
  else if (srcFamily === 6 || v6) args.push('-6');
  if (src) args.push('-I', src);
  args.push(host);
  return args;
}

function parseReply(text) {
  const output = String(text || '');
  /* 逐行识别“回复行”，不能对整段输出搜 ms：Linux 失败时统计行
     "1 packets transmitted, 0 received, 100% packet loss, time 0ms"
     同样带 ms，按全文匹配会把丢包误判成成功。
     Windows 回复行含“来自 … 的回复/Reply from”，Unix 含"N bytes from"；
     中文版 iputils 可能写作“来自 … 字节”。TTL 过期/目标不可达行没有
     RTT，仍然判为失败。 */
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const ttlMatch = line.match(/ttl[=:]\s*(\d+)/i);
    /* TTL 只出现在真实回包行；非中文系统把 GBK 回包按 ASCII 解码后中文标记
       会变成替换字符，但 "=14ms TTL=128" 仍是完好的 ASCII，需要靠它识别。 */
    const isReply = /reply from|来自.+的回复|的回复[:：]/i.test(line) ||
      /\b\d+\s+bytes from\b/i.test(line) ||
      /来自.+?(?:字节|bytes)/i.test(line) ||
      (ttlMatch && /[:：]/.test(line));
    if (!isReply) continue;
    const timeMatch = line.match(/(?:time|时间)\s*[=<]?\s*(\d+(?:\.\d+)?)\s*(?:ms|毫秒)/i) ||
      line.match(/[=<]\s*(\d+(?:\.\d+)?)\s*ms\b/i);
    if (!timeMatch) continue;
    const fromMatch = line.match(/(?:from|来自)\s+([0-9a-fA-F.:%]+)/i) ||
      line.match(/^([0-9a-fA-F.:%]+)\s/i) ||
      line.match(/\b((?:\d{1,3}\.){3}\d{1,3})\b/);
    return {
      ok: true,
      timeMs: Number(timeMatch[1]),
      ttl: ttlMatch ? Number(ttlMatch[1]) : null,
      address: fromMatch ? fromMatch[1].replace(/[.:]+$/, '') : ''
    };
  }
  return { ok: false };
}

function describeFailure(text, code) {
  const output = String(text || '');
  /* “找不到主机”比“不可达”更具体：解析失败时某些语言版本会同时带上后续提示行，
     先判定它才能给出操作员真正需要的原因。 */
  if (/could not find host|找不到主机|unknown host|Ping 请求找不到主机/i.test(output)) return '解析不到主机';
  if (/unreachable|无法访问|不可达/i.test(output)) return '目标不可达';
  if (/timed out|超时/i.test(output)) return '请求超时';
  if (/100% packet loss|100%\s*丢包/i.test(output)) return '无响应';
  return code === 0 ? '无有效响应' : '探测失败（退出码 ' + code + '）';
}

class BatchPingRunner {
  constructor(options) {
    const opts = options || {};
    this.targets = Array.isArray(opts.targets) ? opts.targets.slice() : [];
    this.count = Number(opts.count) === 0 ? 0 : Math.max(1, Math.min(10000, Number(opts.count) || 4));
    this.size = Math.max(0, Math.min(1400, Number(opts.size) || 32));
    this.timeout = Math.max(100, Math.min(10000, Number(opts.timeout) || 1000));
    this.interval = Math.max(100, Math.min(10000, Number(opts.interval) || 1000));
    this.workers = Math.max(1, Math.min(64, Number(opts.workers) || 16));
    this.source = normalizeSource(opts.source);
    const disabled = new Set((Array.isArray(opts.disabled) ? opts.disabled : [])
      .map(value => String(value == null ? '' : value).trim().toLowerCase())
      .filter(Boolean));
    this.onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    this.onDone = typeof opts.onDone === 'function' ? opts.onDone : null;
    this.cancelled = false;
    this.finished = false;
    this.startedAt = Date.now();
    this.finishedAt = 0;
    this.sent = 0;
    this.received = 0;
    this.active = new Set();
    this.waits = new Set();
    this.queue = [];
    this.rows = this.targets.map((host, idx) => {
      const off = disabled.has(String(host).trim().toLowerCase());
      return {
        idx,
        host,
        address: '',
        disabled: off,
        busy: false,
        state: off ? 'disabled' : 'pending',
        sent: 0,
        received: 0,
        failed: 0,
        loss: 0,
        consecutiveFails: 0,
        maxConsecutiveFails: 0,
        maxFailureMs: 0,
        failSince: 0,
        lastTime: null,
        lastStatus: '',
        min: null,
        max: null,
        avg: null,
        totalTime: 0,
        ttl: null,
        lastAt: 0,
        lastOkAt: 0,
        lastFailAt: 0,
        lastError: ''
      };
    });
  }

  summary() {
    const disabled = this.rows.filter(row => row.disabled).length;
    return {
      running: !this.finished,
      finished: this.finished,
      stopped: this.cancelled,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      total: this.rows.length,
      enabled: this.rows.length - disabled,
      disabled,
      done: this.rows.filter(row => row.state === 'ok' || row.state === 'fail' || row.state === 'partial' || row.state === 'stopped' || row.state === 'disabled').length,
      sent: this.sent,
      received: this.received,
      count: this.count,
      workers: this.workers,
      source: this.source
    };
  }

  wait(ms) {
    if (this.cancelled || ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.waits.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.waits.add(finish);
    });
  }

  payload() {
    return Object.assign(this.summary(), {
      targets: this.targets,
      rows: this.rows
    });
  }

  notify(changed) {
    if (!this.onUpdate) return;
    try { this.onUpdate(this.summary(), changed || null); } catch { }
  }

  applies(row, reply) {
    const now = Date.now();
    row.sent += 1;
    this.sent += 1;
    row.lastAt = now;
    if (reply.ok) {
      const time = Number.isFinite(reply.timeMs) ? reply.timeMs : 0;
      row.received += 1;
      this.received += 1;
      row.lastTime = time;
      row.lastOkAt = now;
      row.ttl = reply.ttl == null ? row.ttl : reply.ttl;
      if (reply.address) row.address = reply.address;
      row.totalTime += time;
      row.min = row.min == null ? time : Math.min(row.min, time);
      row.max = row.max == null ? time : Math.max(row.max, time);
      if (row.failSince) {
        row.maxFailureMs = Math.max(row.maxFailureMs, now - row.failSince);
        row.failSince = 0;
      }
      row.consecutiveFails = 0;
      row.lastError = '';
      row.lastStatus = '成功';
    } else {
      row.failed += 1;
      row.lastFailAt = now;
      row.consecutiveFails += 1;
      row.maxConsecutiveFails = Math.max(row.maxConsecutiveFails, row.consecutiveFails);
      if (!row.failSince) row.failSince = now;
      row.maxFailureMs = Math.max(row.maxFailureMs, now - row.failSince);
      if (reply.address) row.address = reply.address;
      row.lastError = reply.error || '无响应';
      row.lastStatus = reply.statusText || row.lastError;
    }
    row.loss = row.sent ? Math.round(row.failed / row.sent * 1000) / 10 : 0;
    row.avg = row.received ? Math.round(row.totalTime / row.received * 10) / 10 : null;
  }

  echo(target) {
    return new Promise(resolve => {
      let done = false;
      let timer = null;
      let proc;
      const finish = result => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (proc) this.active.delete(proc);
        resolve(result);
      };
      const srcFamily = addressFamily(this.source);
      const hostFamily = addressFamily(target);
      if (!validTarget(target)) {
        finish({ ok: false, error: '目标地址无效' });
        return;
      }
      if (this.source && srcFamily && hostFamily && srcFamily !== hostFamily) {
        finish({ ok: false, error: '源地址与目标地址族不一致' });
        return;
      }
      try {
        proc = spawn('ping', buildArgs(target, this.size, this.timeout, this.source), { windowsHide: true });
      } catch (err) {
        finish({ ok: false, error: (err && err.message) || String(err) });
        return;
      }
      this.active.add(proc);
      const chunks = [];
      proc.stdout.on('data', chunk => { if (chunks.length < 64) chunks.push(chunk); });
      proc.stderr.on('data', chunk => { if (chunks.length < 64) chunks.push(chunk); });
      proc.on('error', err => finish({ ok: false, error: (err && err.message) || String(err) }));
      proc.on('close', code => {
        const text = decodeConsole(Buffer.concat(chunks));
        const parsed = parseReply(text);
        if (!parsed.ok) parsed.error = describeFailure(text, code);
        finish(parsed);
      });
      /* ping.exe honours -w, but a stuck process must never hold a worker. */
      timer = setTimeout(() => {
        try { proc.kill(); } catch { }
        finish({ ok: false, error: '请求超时' });
      }, this.timeout + 4000);
      if (timer.unref) timer.unref();
    });
  }

  async runTarget(row) {
    if (row.disabled) {
      row.state = 'disabled';
      this.notify(row);
      return;
    }
    /* busy 标记代表“这一行正被某个协程占用”。运行中把某目标停用再启用时，
       旧协程要等当前 echo 返回才会看到 disabled 翻转；若此时把同一行再入队，
       第二个协程会和它并发探测，sent/received 双计，丢包率与均值全部失真。 */
    row.state = 'running';
    row.busy = true;
    this.notify(row);
    try {
      await this.runTargetLoop(row);
    } finally {
      row.busy = false;
      /* 停用→快速再启用可能落在协程退出途中：setDisabled 见 busy 为真没有入队，
         而本协程已经 break 不会再探测。这里补入队，否则该行停在 pending，
         allSettled 永假、worker 空转、run 永不收敛。 */
      if (!this.cancelled && !this.finished && !row.disabled && row.state === 'pending' && !this.queue.includes(row)) {
        this.queue.push(row);
      }
    }
  }

  async runTargetLoop(row) {
    /* 0 = 不限次数：每台目标持续探测，直到取消或该目标被禁用。 */
    const unlimited = this.count === 0;
    /* 目标可能在运行中被禁用后再次启用；只补发尚未发送的次数，不能从头重跑。 */
    const remaining = unlimited ? Infinity : Math.max(0, this.count - row.sent);
    for (let i = 0; i < remaining; i += 1) {
      if (this.cancelled || row.disabled) break;
      const started = Date.now();
      const reply = await this.echo(row.host);
      if (this.cancelled) {
        row.state = 'stopped';
        break;
      }
      if (row.disabled) break;
      this.applies(row, reply);
      this.notify(row);
      /* 有限次数在最后一次后不必再等；无限制模式每轮都要按间隔节流。 */
      if (unlimited || i + 1 < remaining) {
        await this.wait(this.interval - (Date.now() - started));
        if (this.cancelled) { row.state = 'stopped'; break; }
      }
    }
    if (row.disabled) row.state = 'disabled';
    else if (row.state !== 'stopped') {
      row.state = row.received === 0 ? 'fail' : (row.failed ? 'partial' : 'ok');
    }
    this.notify(row);
  }

  allSettled() {
    return this.queue.length === 0 && this.rows.every(row =>
      row.disabled || row.state === 'ok' || row.state === 'fail' || row.state === 'partial' ||
      row.state === 'stopped' || row.state === 'disabled');
  }

  async run() {
    this.queue = this.rows.filter(row => !row.disabled);
    const worker = async () => {
      while (!this.cancelled) {
        const row = this.queue.shift();
        if (row) { await this.runTarget(row); continue; }
        /* 空闲线程稍等：运行中重新启用某个目标会把它重新放进队列。 */
        if (this.allSettled()) return;
        await this.wait(40);
      }
    };
    const workers = Math.max(1, Math.min(this.workers, this.queue.length || 1));
    try {
      await Promise.all(Array.from({ length: workers }, worker));
    } finally {
      for (const row of this.rows) {
        if (row.state === 'pending' || row.state === 'running') row.state = this.cancelled ? 'stopped' : (row.disabled ? 'disabled' : 'fail');
      }
      this.finished = true;
      this.finishedAt = Date.now();
      this.notify();
      if (this.onDone) {
        try { this.onDone(this.payload()); } catch { }
      }
    }
    return this.payload();
  }

  setDisabled(target, disabled) {
    const key = String(target == null ? '' : target).trim().toLowerCase();
    const row = this.rows.find(item => String(item.host).trim().toLowerCase() === key);
    if (!row) return null;
    const off = !!disabled;
    if (row.disabled === off) return row;
    row.disabled = off;
    if (off) {
      if (row.state === 'pending' || row.state === 'running') row.state = 'disabled';
    } else if (row.state === 'disabled') {
      row.state = 'pending';
      /* 还在跑的协程会在下一次循环顶部看到这一行被重新启用并继续探测；
         这时再入队等于两个协程同时打同一个目标（双计）。busy 为空行时入队。 */
      if (!this.finished && !row.busy && !this.queue.includes(row)) this.queue.push(row);
    }
    this.notify(row);
    return row;
  }

  stop() {
    if (this.finished) return false;
    this.cancelled = true;
    for (const proc of this.active) {
      try { proc.kill(); } catch { }
    }
    return true;
  }
}

/* 单次 echo 复用同一套 ping.exe 参数与解析，供单目标 Ping 在指定源地址时使用。 */
function pingOnce(options) {
  const opts = options || {};
  const runner = new BatchPingRunner({
    targets: [opts.target],
    count: 1,
    size: opts.size,
    timeout: opts.timeout,
    source: opts.source
  });
  return runner.echo(String(opts.target == null ? '' : opts.target));
}

module.exports = {
  BatchPingRunner, pingOnce, parseReply, describeFailure, buildArgs, decodeConsole,
  normalizeSource, addressFamily, validTarget
};
