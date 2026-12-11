'use strict';

/* Real terminal sessions: SSH (ssh2), Telnet, FTP and Windows COM ports.
   Passwords and private-key passphrases live only in memory for the lifetime
   of a session; they are never written to disk or included in snapshots. */

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { Client: SshClient } = require('ssh2');
const { clock, uptime } = require('./format');
const { AnsiStyle, parseAnsiLine, hasOpenEscape } = require('./ansi');

const MAX_LINES = 1500;
const MAX_SESSIONS = 16;
const PARTIAL_FLUSH_MS = 120;
/* 终端 FTP 走内存缓冲，超过上限就中止而不是继续吃内存（旧值 200 MB 足以让主进程 OOM）。 */
const FTP_DATA_MEMORY_LIMIT = 64 * 1024 * 1024;

const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function cleanText(value) {
  let text = String(value == null ? '' : value).replace(ANSI_RE, '');
  text = text.replace(/\u0000/g, '');
  let out = '';
  for (const ch of text) {
    if (ch === '\b') { out = out.slice(0, -1); continue; }
    if (ch === '\t') { out += '    '; continue; }
    if (ch === '\r') { out += '\n'; continue; }
    const code = ch.codePointAt(0);
    if (code < 32 && ch !== '\n') continue;
    if (code === 127) continue;
    out += ch;
  }
  return out;
}

class LineFeeder {
  constructor(onLine, onPartial) {
    this.onLine = onLine;
    this.onPartial = onPartial;
    this.buffer = '';
    this.timer = null;
    /* SGR attributes persist between lines until reset, exactly like a
       terminal. Cursor-movement sequences are not applied. */
    this.style = new AnsiStyle();
  }

  parse(text) {
    return parseAnsiLine(text, this.style);
  }

  push(text) {
    if (!text) return;
    this.buffer += text;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this.onLine(this.parse(line));
    }
    if (this.buffer.length > 8192) {
      this.onLine(this.parse(this.buffer));
      this.buffer = '';
    }
    this.schedulePartial();
  }

  schedulePartial() {
    if (!this.buffer) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.buffer) return;
      /* Wait for the rest of a colour escape instead of rendering it as text
         and losing the attribute. */
      if (hasOpenEscape(this.buffer)) {
        this.schedulePartial();
        return;
      }
      const line = this.parse(this.buffer);
      this.buffer = '';
      if (line.text) (this.onPartial || this.onLine)(line);
    }, PARTIAL_FLUSH_MS);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const rest = this.buffer;
    this.buffer = '';
    if (rest) this.onLine(this.parse(rest));
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.buffer = '';
  }
}

function newId() {
  return 'sess-' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
}
function fingerprint(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}
/* known_hosts 条目兼容两种形态：旧版直接存指纹字符串，新版带记录时间。 */
function knownFingerprint(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry;
  return String(entry.fingerprint || '');
}
function knownHostId(host, port) {
  return String(host) + ':' + String(port);
}
function safeDownloadName(name) {
  const base = path.basename(String(name || 'download.bin').replace(/\\/g, '/')).replace(/[^\w.\- ()\u4e00-\u9fa5]/g, '_');
  return base.slice(0, 120) || 'download.bin';
}
function normalizeType(value) {
  const t = String(value || '').trim().toUpperCase();
  if (t === 'TELNET') return 'TELNET';
  if (t === 'FTP') return 'FTP';
  if (t === 'COM' || t === 'SERIAL') return 'COM';
  return 'SSH';
}

class TerminalManager extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.psDir = options.psDir || path.join(__dirname, '..', 'ps');
    this.knownHosts = this.store.get('knownHosts', {});
    if (!this.knownHosts || typeof this.knownHosts !== 'object') this.knownHosts = {};
    this.sessions = new Map();
    this.disposed = false;
  }

  powershellPath() {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const direct = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(direct) ? direct : 'powershell.exe';
  }

  log(session, level, message) {
    const line = { c: level === 'error' ? 't-red' : level === 'warn' ? 't-amber' : level === 'ok' ? 't-green' : 't-dim', t: message };
    this.pushLine(session, line);
    this.emit('log', { sessionId: session.id, level, text: message, time: clock() });
  }

  pushLine(session, line) {
    const limit = session.bufferLines || MAX_LINES;
    const entry = (session.timestamps && line && line.t) ? { ...line, t: clock() + '  ' + line.t } : line;
    session.lines.push(entry);
    if (session.lines.length > limit) session.lines.splice(0, session.lines.length - limit);
    /* 远端提示输入口令后，用户在界面上敲的那一行是明文口令：记日志前要遮住。 */
    session.awaitSecret = /pass\s?word|passphrase|密码|口令/i.test(String(entry && entry.t || ''));
    this.writeLog(session, '[RX] ' + String(entry && entry.t || ''));
    this.emit('line', { sessionId: session.id, line: entry, rxBytes: session.rxBytes, txBytes: session.txBytes });
  }

  accountRx(session, bytes) {
    const n = Number(bytes) || 0;
    if (n > 0) session.rxBytes += n;
  }

  accountTx(session, bytes) {
    const n = Number(bytes) || 0;
    if (n > 0) session.txBytes += n;
  }

  writeLog(session, text) {
    if (!session || !session.logStream) return;
    try {
      session.logStream.write('[' + new Date().toISOString().slice(0, 19).replace('T', ' ') + '] ' + text + '\n');
    } catch {
      try { session.logStream.end(); } catch { }
      session.logStream = null;
    }
  }

  openLogFile(session) {
    if (!session.saveLog || session.logStream) return;
    try {
      const dir = path.join(this.dataDir, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(session.name || session.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 48);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      session.logPath = path.join(dir, 'terminal-' + safe + '-' + stamp + '.log');
      session.logStream = fs.createWriteStream(session.logPath, { flags: 'a' });
      session.logStream.on('error', () => { session.logStream = null; });
      this.writeLog(session, '[SESSION] ' + session.type + ' ' + session.host + ':' + session.port + (session.user ? ' · ' + session.user : ''));
    } catch {
      session.logStream = null;
    }
  }

  pushFeederLine(session, parsed) {
    if (!parsed) return;
    const text = parsed.text == null ? '' : parsed.text;
    this.pushLine(session, { c: '', t: text, s: parsed.segs || undefined });
  }

  createFeeder(session, target) {
    const feeder = new LineFeeder(parsed => this.pushFeederLine(session, parsed));
    target.feeder = feeder;
    return feeder;
  }

  updateStatus(session, status, extra) {
    session.status = status;
    if (extra && extra.error) session.error = extra.error;
    this.emit('state', this.publicSession(session, false));
  }

  publicSession(session, includeLines) {
    const result = {
      id: session.id,
      type: session.type,
      name: session.name,
      host: session.host,
      port: session.port,
      user: session.user || '—',
      status: session.status,
      error: session.error || '',
      prompt: session.prompt,
      startedAt: session.startedAt,
      rxBytes: session.rxBytes || 0,
      txBytes: session.txBytes || 0,
      durationSec: Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000)),
      logPath: session.logPath || '',
      saveLog: Boolean(session.saveLog),
      awaitingHostKey: Boolean(session.pendingHostKey),
      started: session.status === 'connected' ? '已连接 ' + uptime((Date.now() - session.startedAt) / 1000) : (session.status === 'connecting' ? '正在连接…' : session.error || '已断开'),
      dataBits: session.serial ? session.serial.dataBits : undefined,
      parity: session.serial ? session.serial.parity : undefined,
      stopBits: session.serial ? session.serial.stopBits : undefined,
      lines: includeLines ? session.lines.slice(-600) : undefined
    };
    return result;
  }

  getPublic() {
    return Array.from(this.sessions.values()).map(session => this.publicSession(session, true));
  }

  get(id) {
    const session = this.sessions.get(String(id));
    if (!session) throw new Error('终端会话不存在');
    return this.publicSession(session, true);
  }

  /* Backend-only: used when the user asks to remember the live session's
     password. Never included in publicSession(). */
  sessionSecret(id) {
    const session = this.sessions.get(String(id));
    return session && session.password ? String(session.password) : '';
  }

  /* Backend-only: mask live credentials in an explicitly requested diagnostic
     transcript. Public sessions and ordinary terminal logs are unchanged. */
  diagnosticRedact(text) {
    const secrets = Array.from(new Set(Array.from(this.sessions.values())
      .flatMap(session => [session.password, session.passphrase])
      .map(secret => String(secret || ''))
      .filter(Boolean))).sort((a, b) => b.length - a.length);
    return secrets.reduce((out, secret) => out.split(secret).join('********'), String(text == null ? '' : text));
  }

  async create(input) {
    if (this.disposed) throw new Error('终端模块已关闭');
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('最多同时打开 ' + MAX_SESSIONS + ' 个终端会话');
    const type = normalizeType(input && input.type);
    const host = String((input && input.host) || '').trim().replace(/^\[|\]$/g, '');
    if (!host) throw new Error(type === 'COM' ? '串口名称不能为空（例如 COM4）' : '主机地址不能为空');
    if (type !== 'COM' && host.includes(':') && net.isIP(host) !== 6) throw new Error('IPv6 地址格式无效：' + host);
    if (type !== 'COM' && host.includes('%')) throw new Error('连接地址不支持 IPv6 区域索引（%接口）');
    const defaults = { SSH: 22, TELNET: 23, FTP: 21, COM: 115200 };
    const portNumber = Number((input && input.port) || defaults[type]);
    const port = type === 'COM' ? (Number(input && input.baud) || portNumber || 115200) : portNumber;
    if (type !== 'COM' && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('端口必须是 1–65535 之间的整数');
    if (type === 'COM' && (!Number.isInteger(port) || port < 300 || port > 921600)) throw new Error('波特率无效');
    const id = newId();
    const session = {
      id,
      type,
      name: String((input && input.name) || '').trim().slice(0, 64) || (type + ' ' + host),
      host,
      port: type === 'COM' ? String(port) : String(port),
      user: String((input && input.user) || '').trim(),
      password: input && input.password ? String(input.password) : '',
      privateKeyPath: input && input.privateKeyPath ? String(input.privateKeyPath) : '',
      passphrase: input && input.passphrase ? String(input.passphrase) : '',
      useAgent: Boolean(input && input.useAgent),
      autoLogin: input && input.autoLogin !== undefined ? Boolean(input.autoLogin) : Boolean(input && (input.user || input.password)),
      saveLog: Boolean(input && input.saveLog),
      timestamps: input && input.timestamps !== undefined ? Boolean(input.timestamps) : false,
      bufferLines: Math.min(20000, Math.max(500, Number(input && input.bufferLines) || MAX_LINES)),
      rxBytes: 0,
      txBytes: 0,
      logPath: '',
      logStream: null,
      status: 'connecting',
      error: '',
      prompt: type === 'FTP' ? 'ftp>' : '',
      startedAt: Date.now(),
      lines: [],
      socket: null,
      conn: null,
      proc: null,
      stream: null,
      feeder: null,
      /* 每次连接/重连递增；旧 socket 的 close/error 回调必须据此退出，
         否则重连成功后旧连接的 close 会把新会话标成 closed。 */
      gen: 1,
      decoder: new StringDecoder('utf8'),
      ftp: null,
      closing: false,
      serial: type === 'COM' ? {
        dataBits: Number(input && input.dataBits) || 8,
        parity: String((input && input.parity) || 'None'),
        stopBits: String((input && input.stopBits) || 'One')
      } : null
    };
    this.sessions.set(id, session);
    this.openLogFile(session);
    this.log(session, 'info', type === 'COM'
      ? '正在打开串口 ' + host + ' · ' + port + ' ' + session.serial.dataBits + '-' + session.serial.parity.charAt(0).toUpperCase() + '-' + (session.serial.stopBits === 'Two' ? '2' : '1')
      : '正在连接 ' + host + ':' + port + ' · ' + type + ' …');
    this.emit('state', this.publicSession(session, false));
    try {
      if (type === 'SSH') this.startSsh(session);
      else if (type === 'TELNET') this.startTelnet(session);
      else if (type === 'FTP') this.startFtp(session);
      else this.startSerial(session);
    } catch (err) {
      this.fail(session, err.message || String(err));
    }
    return this.publicSession(session, true);
  }

  /* Re-opens a closed/failed session with the credentials that are still in
     memory. Used by the connection-list context menu. */
  async reconnect(id) {
    const session = this.sessions.get(String(id));
    if (!session) throw new Error('终端会话不存在');
    if (session.status === 'connected') throw new Error('会话仍然连接，无需重新连接。');
    if (session.status === 'connecting') throw new Error('会话正在连接，请稍候。');
    this.teardown(session);
    session.gen = (session.gen || 0) + 1;
    session.status = 'connecting';
    session.error = '';
    session.startedAt = Date.now();
    session.rxBytes = 0;
    session.txBytes = 0;
    session.decoder = new StringDecoder('utf8');
    this.log(session, 'info', '正在重新连接 ' + session.host + ':' + session.port + ' …');
    this.emit('state', this.publicSession(session, false));
    try {
      if (session.type === 'SSH') this.startSsh(session);
      else if (session.type === 'TELNET') this.startTelnet(session);
      else if (session.type === 'FTP') this.startFtp(session);
      else this.startSerial(session);
    } catch (err) {
      this.fail(session, err.message || String(err));
    }
    return this.publicSession(session, true);
  }

  teardown(session) {
    /* Cancel a pending fingerprint prompt before dropping the connection:
       otherwise the dialog's verify callback would outlive its session. */
    this.clearPendingHostKey(session, true);
    if (session.feeder) {
      try { session.feeder.flush(); } catch { }
      try { session.feeder.dispose(); } catch { }
      session.feeder = null;
    }
    if (session.ftp) {
      if (session.ftp.cancelPending) session.ftp.cancelPending();
      const current = session.ftp.currentData;
      if (current) {
        if (current.dataTimer) clearTimeout(current.dataTimer);
        if (current.transferTimer) clearTimeout(current.transferTimer);
      }
      if (session.ftp.dataSocket) { try { session.ftp.dataSocket.destroy(); } catch { } }
      session.ftp.currentData = null;
      session.ftp.dataSocket = null;
      session.ftp.dataChunks = [];
      session.ftp.dataBytes = 0;
      session.ftp.dataTimer = null;
    }
    if (session.type === 'SSH' && session.conn) { try { session.conn.end(); } catch { } }
    if (session.socket) { try { session.socket.destroy(); } catch { } }
    if (session.proc) {
      try { session.proc.stdin.write('QUIT\n'); } catch { }
      const proc = session.proc;
      setTimeout(() => { try { proc.kill(); } catch { } }, 400).unref();
    }
    session.socket = null;
    session.conn = null;
    session.proc = null;
    session.stream = null;
    session.ftp = null;
  }

  fail(session, message) {
    session.error = message;
    session.status = 'error';
    this.log(session, 'error', message);
    this.emit('state', this.publicSession(session, false));
  }

  /* ---------------------------------------------------------------- SSH */
  startSsh(session) {
    const gen = session.gen;
    const options = {
      host: session.host,
      port: Number(session.port),
      username: session.user || undefined,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      tryKeyboard: true,
      hostVerifier: (key, verify) => {
        let actual;
        try { actual = fingerprint(key); }
        catch { if (typeof verify === 'function') verify(false); return false; }
        const keyId = knownHostId(session.host, session.port);
        const known = knownFingerprint(this.knownHosts[keyId]);
        /* 已记录的密钥必须逐字节一致：变化即视为中间人攻击，直接阻止，
           不提供“仍然继续”的选项。 */
        if (known && known !== actual) {
          this.log(session, 'error', '主机密钥与已记录值不一致，连接已阻止。已记录 ' + known + '，当前 ' + actual);
          if (typeof verify === 'function') verify(false);
          return false;
        }
        if (!known) {
          /* 首次连接不静默信任：把指纹交给界面，由用户确认后再放行。
             返回 undefined 让 ssh2 等待异步 verify 回调。 */
          this.requestHostDecision(session, keyId, actual, verify);
          return undefined;
        }
        if (typeof verify === 'function') verify(true);
        return true;
      }
    };
    if (session.password) options.password = session.password;
    if (session.privateKeyPath) {
      try { options.privateKey = fs.readFileSync(session.privateKeyPath); }
      catch (err) { throw new Error('无法读取私钥文件：' + err.message); }
      if (session.passphrase) options.passphrase = session.passphrase;
    }
    if (session.useAgent) {
      const agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '');
      if (agent) options.agent = agent;
      else throw new Error('未找到可用的 SSH Agent（SSH_AUTH_SOCK / OpenSSH Authentication Agent）');
    }
    if (!session.password && !session.privateKeyPath && !session.useAgent) {
      const agent = process.env.SSH_AUTH_SOCK;
      if (agent) options.agent = agent;
    }
    const conn = new SshClient();
    session.conn = conn;
    let closed = false;
    conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      if (!prompts || !prompts.length) return finish([]);
      if (!session.password) return finish([]);
      finish(prompts.map(() => session.password));
    });
    conn.on('banner', banner => {
      String(banner || '').split(/\r?\n/).forEach(line => { if (line.trim()) this.pushLine(session, { c: 't-dim', t: line }); });
    });
    conn.on('ready', () => {
      if (closed || session.gen !== gen) return;
      conn.shell({ term: 'xterm-256color', cols: 132, rows: 42, width: 132, height: 42 }, (err, stream) => {
        if (err) { this.fail(session, '无法打开远程 Shell：' + err.message); return; }
        if (session.gen !== gen) { try { stream.close(); } catch { } try { conn.end(); } catch { } return; }
        session.stream = stream;
        const decoder = new StringDecoder('utf8');
        const feeder = new LineFeeder(parsed => this.pushFeederLine(session, parsed));
        session.feeder = feeder;
        this.updateStatus(session, 'connected');
        stream.on('data', chunk => {
          this.accountRx(session, chunk.length);
          feeder.push(decoder.write(chunk));
        });
        stream.stderr && stream.stderr.on('data', chunk => {
          this.accountRx(session, chunk.length);
          feeder.push(decoder.write(chunk));
        });
        stream.on('close', () => {
          if (session.gen !== gen) return;
          feeder.flush(); feeder.dispose();
          if (session.feeder === feeder) session.feeder = null;
          try { conn.end(); } catch { }
          if (!session.closing) {
            session.status = 'closed';
            this.log(session, 'warn', '远程会话已关闭。');
            this.emit('state', this.publicSession(session, false));
          }
        });
        stream.on('error', streamErr => {
          if (session.gen !== gen) return;
          this.log(session, 'error', '终端流错误：' + streamErr.message);
        });
      });
    });
    conn.on('error', err => {
      if (closed || session.gen !== gen) return;
      this.fail(session, this.sshError(err));
    });
    conn.on('close', () => {
      closed = true;
      /* 旧连接（重连前）的 close 事件晚到时，绝不能去拆新会话的 feeder：
         那会让重连成功的终端收不到任何输出。 */
      if (session.gen !== gen) return;
      if (session.feeder) { session.feeder.flush(); session.feeder.dispose(); session.feeder = null; }
      if (!session.closing && session.status !== 'error' && session.status !== 'closed') {
        session.status = 'closed';
        this.log(session, 'warn', 'SSH 连接已断开。');
        this.emit('state', this.publicSession(session, false));
      }
    });
    conn.connect(options);
  }

  requestHostDecision(session, keyId, fingerprintText, verify) {
    this.clearPendingHostKey(session, false);
    const pending = { keyId, fingerprint: fingerprintText, verify, gen: session.gen };
    pending.timer = setTimeout(() => {
      if (session.pendingHostKey !== pending) return;
      session.pendingHostKey = null;
      this.log(session, 'error', '等待主机密钥确认超时，连接已取消。');
      try { verify(false); } catch { }
    }, 60000);
    if (pending.timer.unref) pending.timer.unref();
    session.pendingHostKey = pending;
    this.log(session, 'warn', '首次连接：等待确认主机密钥 ' + fingerprintText);
    this.emit('hostkey', {
      sessionId: session.id,
      host: session.host,
      port: session.port,
      keyId,
      fingerprint: fingerprintText,
      known: false
    });
  }

  clearPendingHostKey(session, reject) {
    const pending = session && session.pendingHostKey;
    if (!pending) return;
    session.pendingHostKey = null;
    if (pending.timer) clearTimeout(pending.timer);
    if (reject) { try { pending.verify(false); } catch { } }
  }

  /* User decision for a first-time host key. Only the exact fingerprint that
     was shown in the dialog can be accepted; a stale session or changed key
     can never be persisted by mistake. */
  decideHostKey(id, accept) {
    const session = this.sessions.get(String(id));
    if (!session) throw new Error('终端会话不存在或已关闭');
    const pending = session.pendingHostKey;
    if (!pending || pending.gen !== session.gen) throw new Error('没有待确认的主机密钥');
    if (!accept) {
      session.pendingHostKey = null;
      if (pending.timer) clearTimeout(pending.timer);
      this.log(session, 'warn', '已拒绝主机密钥 ' + pending.fingerprint + '，连接取消。');
      try { pending.verify(false); } catch { }
      return { accepted: false, fingerprint: pending.fingerprint };
    }
    const knownHosts = {
      ...this.knownHosts,
      [pending.keyId]: { fingerprint: pending.fingerprint, addedAt: Date.now() }
    };
    try {
      this.store.set('knownHosts', knownHosts);
    } catch (err) {
      this.log(session, 'error', '主机密钥保存失败，可重试：' + ((err && err.message) || String(err)));
      throw new Error('主机密钥保存失败，请检查本地配置写入权限后重试');
    }
    this.knownHosts = knownHosts;
    session.pendingHostKey = null;
    if (pending.timer) clearTimeout(pending.timer);
    this.log(session, 'ok', '已信任主机密钥 ' + pending.fingerprint);
    try { pending.verify(true); } catch { }
    return { accepted: true, fingerprint: pending.fingerprint, knownHosts: this.knownHostsList() };
  }

  knownHostsList() {
    return Object.keys(this.knownHosts || {}).map(keyId => {
      const entry = this.knownHosts[keyId];
      const split = keyId.lastIndexOf(':');
      return {
        keyId,
        host: split > 0 ? keyId.slice(0, split) : keyId,
        port: split > 0 ? Number(keyId.slice(split + 1)) || 22 : 22,
        fingerprint: knownFingerprint(entry),
        addedAt: entry && typeof entry === 'object' ? Number(entry.addedAt) || 0 : 0
      };
    }).sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);
  }

  forgetKnownHost(keyId) {
    const id = String(keyId || '');
    if (!Object.prototype.hasOwnProperty.call(this.knownHosts, id)) {
      return { ok: false, removed: 0, total: this.knownHostsList().length };
    }
    const knownHosts = { ...this.knownHosts };
    delete knownHosts[id];
    this.store.set('knownHosts', knownHosts);
    this.knownHosts = knownHosts;
    return { ok: true, removed: 1, total: this.knownHostsList().length };
  }

  sshError(err) {
    const message = String(err && err.message || err);
    if (/authentication|All configured authentication/i.test(message)) return 'SSH 认证失败：请检查用户名、密码、私钥或 SSH Agent。';
    if (/timed out|ETIMEDOUT/i.test(message)) return 'SSH 连接超时：目标不可达或端口未开放。';
    if (/ECONNREFUSED/i.test(message)) return 'SSH 连接被拒绝：请确认目标端口正在监听。';
    if (/No host key|host key/i.test(message)) return 'SSH 主机密钥校验失败：' + message;
    if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return '无法解析主机名：' + sessionSafeHost(err);
    return 'SSH 连接失败：' + message;
  }

  /* ------------------------------------------------------------- Telnet */
  startTelnet(session) {
    const gen = session.gen;
    const socket = net.createConnection({ host: session.host, port: Number(session.port) });
    session.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    const decoder = new StringDecoder('utf8');
    const feeder = new LineFeeder(parsed => this.pushFeederLine(session, parsed));
    session.feeder = feeder;
    let state = 0;
    let optionCommand = 0;
    socket.on('connect', () => {
      if (session.gen !== gen) return;
      this.updateStatus(session, 'connected');
      this.log(session, 'ok', 'Telnet 已连接 ' + session.host + ':' + session.port);
      if (session.autoLogin && session.user) {
        const sendLogin = (text, delay, secret) => {
          const timer = setTimeout(() => {
            if (session.closing || !session.socket || session.socket.destroyed) return;
            try {
              session.socket.write(text + '\r\n');
              this.accountTx(session, Buffer.byteLength(text, 'utf8') + 2);
              this.writeLog(session, '[TX] ' + (secret ? '********' : text));
              this.log(session, 'info', '自动登录 · 发送' + (secret ? '口令' : '用户名'));
            } catch { }
          }, delay);
          if (timer.unref) timer.unref();
        };
        sendLogin(session.user, 600, false);
        if (session.password) sendLogin(session.password, 1400, true);
      }
    });
    socket.on('data', chunk => {
      if (session.gen !== gen) return;
      this.accountRx(session, chunk.length);
      const output = [];
      for (const byte of chunk) {
        if (state === 0) {
          if (byte === 255) state = 1;
          else if (byte !== 0) output.push(byte);
        } else if (state === 1) {
          if (byte === 255) { output.push(255); state = 0; }
          else if (byte >= 251 && byte <= 254) { optionCommand = byte; state = 2; }
          else if (byte === 250) state = 3;
          else state = 0;
        } else if (state === 2) {
          try {
            if (optionCommand === 253) socket.write(Buffer.from([255, 252, byte]));
            else if (optionCommand === 251) socket.write(Buffer.from([255, 254, byte]));
          } catch { }
          state = 0;
        } else if (state === 3) {
          if (byte === 255) state = 4;
        } else if (state === 4) {
          state = byte === 240 ? 0 : 3;
        }
      }
      if (output.length) feeder.push(decoder.write(Buffer.from(output)));
    });
    socket.on('error', err => {
      if (session.gen !== gen) return;
      this.fail(session, 'Telnet 连接失败：' + err.message);
    });
    socket.on('close', () => {
      if (session.gen !== gen) return;
      feeder.flush(); feeder.dispose();
      if (session.feeder === feeder) session.feeder = null;
      if (!session.closing && session.status !== 'error') {
        session.status = 'closed';
        this.emit('state', this.publicSession(session, false));
        this.log(session, 'warn', 'Telnet 连接已关闭。');
      }
    });
  }

  /* ---------------------------------------------------------------- FTP */
  startFtp(session) {
    const gen = session.gen;
    const socket = net.createConnection({ host: session.host, port: Number(session.port) });
    session.socket = socket;
    socket.setNoDelay(true);
    const ftp = session.ftp = {
      buffer: '',
      multiline: false,
      endpoint: null,
      dataSocket: null,
      dataChunks: [],
      dataBytes: 0,
      pending: null,
      autoLogin: Boolean(session.user || session.password),
      dataTimer: null,
      ipv6: net.isIP(session.host) === 6,
      controlAddress: session.host
    };
    ftp.cancelPending = task => {
      const pending = task || ftp.pending;
      if (!pending) return;
      if (pending.pendingTimer) clearTimeout(pending.pendingTimer);
      pending.pendingTimer = null;
      if (ftp.pending === pending) ftp.pending = null;
    };
    const feeder = new LineFeeder(parsed => this.pushFeederLine(session, parsed));
    session.feeder = feeder;
    let sentUser = false;
    const password = session.password;
    const sendControl = line => {
      try {
        socket.write(line + '\r\n');
        this.accountTx(session, Buffer.byteLength(line, 'utf8') + 2);
        this.writeLog(session, '[TX] ' + (/^PASS\b/i.test(line) ? 'PASS ********' : line));
      } catch { }
    };
    const emitFtp = (level, message) => this.log(session, level, message);
    /* 口令会随会话写进本地日志文件，服务端的任何回显（欢迎语、错误文本、目录列表）
       都先过一遍打码，避免“恰好把口令当文件名/主机名回显”时明文落盘。 */
    const maskSecret = text => {
      const raw = String(text == null ? '' : text);
      const secret = String(password || '');
      if (secret.length < 3 || raw.indexOf(secret) < 0) return raw;
      return raw.split(secret).join('********');
    };
    const clearData = task => {
      if (!task) return;
      const timer = task.dataTimer;
      const dataSocket = task.dataSocket;
      if (timer) clearTimeout(timer);
      if (task.transferTimer) clearTimeout(task.transferTimer);
      if (dataSocket) { try { dataSocket.destroy(); } catch { } }
      task.dataTimer = null;
      task.transferTimer = null;
      task.dataSocket = null;
      if (ftp.currentData === task) ftp.currentData = null;
      if (ftp.dataSocket === dataSocket) ftp.dataSocket = null;
      if (ftp.dataTimer === timer) ftp.dataTimer = null;
      ftp.dataChunks = [];
      ftp.dataBytes = 0;
    };
    const failData = (task, message) => {
      if (!ftp || ftp.currentData !== task) return;
      clearData(task);
      if (message) emitFtp('error', message);
    };
    const finishData = task => {
      if (session.gen !== gen) return;
      const ftp = session.ftp;
      if (!ftp || ftp.currentData !== task || !task.dataClosed || !task.replyDone) return;
      const payload = Buffer.concat(ftp.dataChunks);
      clearData(task);
      ftp.dataChunks = [];
      ftp.dataBytes = 0;
      if (task.kind === 'list') {
        const text = payload.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        text.split('\n').forEach(line => { if (line.length) this.pushLine(session, { c: 't-dim', t: maskSecret(line) }); });
        if (!text.trim()) this.pushLine(session, { c: 't-dim', t: '（目录为空）' });
      } else if (task.kind === 'retr') {
        try {
          const dir = path.join(this.dataDir, 'terminal-downloads');
          fs.mkdirSync(dir, { recursive: true });
          const name = safeDownloadName(task.name);
          const file = path.join(dir, Date.now().toString(36) + '-' + name);
          fs.writeFileSync(file, payload);
          emitFtp('ok', '下载完成 · ' + name + ' · ' + payload.length + ' 字节');
          emitFtp('info', '已保存到 ' + file);
        } catch (err) {
          emitFtp('error', '保存下载文件失败：' + err.message);
        }
      }
    };
    const openData = task => {
      const ftp = session.ftp;
      if (!ftp || !ftp.endpoint) { emitFtp('error', '服务器未返回可用的被动模式地址'); ftp && ftp.cancelPending(); return; }
      const endpoint = ftp.endpoint;
      ftp.endpoint = null;
      ftp.currentData = task;
      ftp.dataChunks = [];
      ftp.dataBytes = 0;
      task.started = false;
      task.dataClosed = false;
      task.replyDone = false;
      const dataSocket = net.createConnection({ host: endpoint.host, port: endpoint.port });
      task.dataSocket = dataSocket;
      ftp.dataSocket = dataSocket;
      task.dataTimer = setTimeout(() => failData(task, '数据连接超时'), 10000);
      ftp.dataTimer = task.dataTimer;
      if (ftp.dataTimer.unref) ftp.dataTimer.unref();
      dataSocket.on('connect', () => {
        if (session.gen !== gen || ftp.currentData !== task || ftp.dataSocket !== dataSocket) return;
        task.started = true;
        if (task.dataTimer) { clearTimeout(task.dataTimer); task.dataTimer = null; ftp.dataTimer = null; }
        task.transferTimer = setTimeout(() => failData(task, '数据传输超时'), 10 * 60 * 1000);
        sendControl(task.command);
      });
      dataSocket.on('data', chunk => {
        if (session.gen !== gen || ftp.currentData !== task || ftp.dataSocket !== dataSocket) return;
        this.accountRx(session, chunk.length);
        ftp.dataBytes += chunk.length;
        if (ftp.dataBytes > FTP_DATA_MEMORY_LIMIT) {
          failData(task, '数据超过 ' + Math.round(FTP_DATA_MEMORY_LIMIT / 1024 / 1024) + ' MB，已中止传输');
          return;
        }
        ftp.dataChunks.push(chunk);
      });
      dataSocket.on('error', err => {
        if (session.gen !== gen || ftp.currentData !== task || ftp.dataSocket !== dataSocket) return;
        failData(task, 'FTP 数据连接失败：' + err.message);
      });
      dataSocket.on('close', () => {
        if (session.gen !== gen || ftp.currentData !== task || ftp.dataSocket !== dataSocket) return;
        if (!task.started) { failData(task, 'FTP 数据连接在发送命令前关闭'); return; }
        task.dataClosed = true;
        task.dataSocket = null;
        ftp.dataSocket = null;
        if (task.replyDone) { finishData(task); return; }
        task.dataTimer = setTimeout(() => failData(task, '等待 FTP 完成应答超时'), 10000);
        ftp.dataTimer = task.dataTimer;
        if (task.dataTimer.unref) task.dataTimer.unref();
      });
    };
    const handleReply = rawLine => {
      const ftp = session.ftp;
      if (!ftp) return;
      /* 口令只在 TX 侧做过掩码；服务端把输入回显（或多行应答里带上）时，
         RX 与自动日志仍会写明文，这里统一遮蔽。 */
      const line = maskSecret(rawLine);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) { if (line.trim()) feeder.push(line + '\n'); return; }
      if (!ftp.multiline && match[2] === '-') ftp.multiline = true;
      if (ftp.multiline) {
        this.pushLine(session, { c: 't-dim', t: line });
        if (match[2] === ' ') ftp.multiline = false;
      } else {
        this.pushLine(session, { c: 't-dim', t: line });
      }
      const code = Number(match[1]);
      if (code === 226 && match[2] === ' ' && ftp.currentData) {
        const task = ftp.currentData;
        if (task.aborted) failData(task, '传输已中止');
        else {
          task.replyDone = true;
          finishData(task);
        }
      } else if (code === 225 && match[2] === ' ' && ftp.currentData && ftp.currentData.aborted) {
        failData(ftp.currentData, '传输已中止');
      } else if (code === 220 && ftp.autoLogin && !sentUser) {
        sentUser = true;
        if (session.user) sendControl('USER ' + session.user);
      } else if (code === 331 && password && ftp.autoLogin) {
        sendControl('PASS ' + password);
        ftp.autoLogin = false;
      } else if (code === 230) {
        ftp.autoLogin = false;
        if (session.status !== 'connected') this.updateStatus(session, 'connected');
        emitFtp('ok', 'FTP 登录成功');
      } else if (code === 530) {
        ftp.autoLogin = false;
        emitFtp('error', 'FTP 认证失败，请检查用户名与密码。');
      } else if (code === 227 && match[2] === ' ') {
        const parts = line.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
        if (parts) {
          const octets = [parts[1], parts[2], parts[3], parts[4]].map(Number);
          const port = Number(parts[5]) * 256 + Number(parts[6]);
          /* PASV/EPSV 的地址来自对端，完全不可信：八位组越界或端口不在 1–65535 时
             net.createConnection 会同步抛 RangeError，直接打断主进程。 */
          if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255) || !Number.isInteger(port) || port < 1 || port > 65535) {
            emitFtp('error', 'PASV 应答中的地址或端口非法（' + code + '）');
            ftp.cancelPending();
          } else {
            const host = octets.join('.');
            const controlHost = String(ftp.controlAddress || session.host).replace(/^::ffff:/i, '');
            if (host !== controlHost) {
              emitFtp('error', 'PASV 应答地址与控制连接不一致，已拒绝第三方数据地址');
              if (ftp.pending && !ftp.triedEpsv) {
                ftp.triedEpsv = true;
                ftp.pendingMode = 'EPSV';
                sendControl('EPSV');
              } else {
                ftp.cancelPending();
              }
            } else {
              ftp.endpoint = { host, port };
              if (ftp.pending) {
                const task = ftp.pending;
                ftp.cancelPending();
                openData(task);
              }
            }
          }
        } else {
          emitFtp('error', '无法解析 PASV 应答');
          ftp.cancelPending();
        }
      } else if (code === 229 && match[2] === ' ') {
        /* EPSV only carries a port; the data connection must go back to the
           address the control connection was opened to. */
        const parts = line.match(/\((.)\1\1(\d+)\1\)/);
        if (parts) {
          const host = String(ftp.controlAddress || session.host).replace(/^::ffff:/i, '');
          const port = Number(parts[2]);
          const family = net.isIP(host);
          if (!family || !Number.isInteger(port) || port < 1 || port > 65535) {
            emitFtp('error', 'EPSV 应答端口非法');
            if (ftp.pending) { ftp.cancelPending(); }
          } else {
            ftp.endpoint = { host, port };
            if (ftp.pending) {
              const task = ftp.pending;
              ftp.cancelPending();
              openData(task);
            }
          }
        } else {
          emitFtp('error', '无法解析 EPSV 应答');
          ftp.cancelPending();
        }
      } else if (code === 522 && ftp.pending) {
        /* 522 = 不支持所请求的被动模式。以前见到就发 EPSV：服务器同样回 522 时
           形成 PASV→522→EPSV→522 的死循环，界面卡住且不断刷日志。现在各试一次。 */
        if (ftp.pendingMode === 'EPSV' && !ftp.triedPasv) {
          ftp.triedPasv = true;
          ftp.pendingMode = 'PASV';
          sendControl('PASV');
        } else if (ftp.pendingMode !== 'EPSV' && !ftp.triedEpsv) {
          ftp.triedEpsv = true;
          ftp.pendingMode = 'EPSV';
          sendControl('EPSV');
        } else {
          emitFtp('error', '服务器不支持被动模式数据连接（522）');
          ftp.cancelPending();
          ftp.pendingMode = '';
        }
      } else if (code === 425 || code === 426 || code === 550 || code === 451) {
        if (ftp.pending) {
          emitFtp('error', '服务器拒绝数据连接（' + code + '）');
          ftp.cancelPending();
        }
        if (ftp.currentData) failData(ftp.currentData, '服务器拒绝数据连接（' + code + '）');
      }
    };
    socket.on('connect', () => {
      if (session.gen !== gen) return;
      const ftp = session.ftp;
      if (ftp) {
        ftp.ipv6 = net.isIP(socket.remoteAddress || '') === 6 || ftp.ipv6;
        ftp.controlAddress = socket.remoteAddress || session.host;
      }
      this.updateStatus(session, 'connected');
      this.log(session, 'ok', 'FTP 已连接 ' + session.host + ':' + session.port);
    });
    socket.on('data', chunk => {
      if (session.gen !== gen) return;
      this.accountRx(session, chunk.length);
      const ftp = session.ftp;
      if (!ftp) return;
      ftp.buffer += chunk.toString('utf8');
      let idx;
      while ((idx = ftp.buffer.indexOf('\n')) >= 0) {
        const line = ftp.buffer.slice(0, idx).replace(/\r$/, '');
        ftp.buffer = ftp.buffer.slice(idx + 1);
        handleReply(line);
      }
      if (ftp.buffer.length > 65536) { ftp.buffer = ''; }
    });
    socket.on('error', err => {
      if (session.gen !== gen) return;
      this.fail(session, 'FTP 连接失败：' + err.message);
    });
    socket.on('close', () => {
      if (session.gen !== gen) return;
      const ftp = session.ftp;
      if (ftp) {
        if (ftp.currentData) {
          if (ftp.currentData.dataTimer) clearTimeout(ftp.currentData.dataTimer);
          if (ftp.currentData.transferTimer) clearTimeout(ftp.currentData.transferTimer);
        }
        if (ftp.dataSocket) { try { ftp.dataSocket.destroy(); } catch { } }
        ftp.cancelPending();
        ftp.currentData = null;
        ftp.dataSocket = null;
        ftp.dataChunks = [];
        ftp.dataBytes = 0;
        ftp.dataTimer = null;
      }
      feeder.flush(); feeder.dispose();
      if (session.feeder === feeder) session.feeder = null;
      if (!session.closing && session.status !== 'error') {
        session.status = 'closed';
        this.pushLine(session, { c: 't-amber', t: 'FTP 连接已关闭。' });
        this.emit('state', this.publicSession(session, false));
      }
    });
    session.ftp.sendLine = line => {
      const ftp = session.ftp;
      if (!ftp) return;
      const clean = String(line || '').trim();
      if (!clean) { sendControl('NOOP'); return; }
      const keyword = clean.split(/\s+/)[0].toUpperCase();
      const visible = keyword === 'PASS' || keyword === 'ACCT' ? clean.slice(0, clean.indexOf(' ') < 0 ? clean.length : clean.indexOf(' ')) + ' ********' : clean;
      this.pushLine(session, { c: 't-prompt', t: 'ftp> ' + visible });
      if (keyword === 'STOR' || keyword === 'APPE' || keyword === 'STOU') {
        this.pushLine(session, { c: 't-amber', t: '当前终端不支持上传本地文件，请使用“服务 → FTP 服务”或外部 FTP 客户端。' });
        return;
      }
      if (keyword === 'ABOR' && ftp.currentData) {
        const task = ftp.currentData;
        task.aborted = true;
        if (task.dataTimer) clearTimeout(task.dataTimer);
        task.dataTimer = setTimeout(() => failData(task, '等待 FTP 中止应答超时'), 10000);
        ftp.dataTimer = task.dataTimer;
        if (task.dataTimer.unref) task.dataTimer.unref();
        sendControl('ABOR');
        this.pushLine(session, { c: 't-amber', t: '已请求中止当前传输，等待服务器确认。' });
        return;
      }
      if (keyword === 'ABOR' && ftp.pending) {
        ftp.cancelPending();
        sendControl('ABOR');
        this.pushLine(session, { c: 't-amber', t: '已取消等待中的数据传输。' });
        return;
      }
      const dataKinds = { LIST: 'list', NLST: 'list', MLSD: 'list', RETR: 'retr' };
      if (dataKinds[keyword]) {
        if (ftp.currentData || ftp.pending) {
          this.pushLine(session, { c: 't-amber', t: '当前已有数据传输，请等待完成或失败后再试。' });
          return;
        }
        const arg = clean.slice(keyword.length).trim();
        if (keyword === 'RETR' && !arg) { this.pushLine(session, { c: 't-amber', t: '用法：RETR <远程文件名>' }); return; }
        const task = { command: clean, kind: dataKinds[keyword], name: arg ? path.basename(arg.replace(/\\/g, '/')) : 'listing.txt' };
        if (ftp.endpoint) openData(task);
        else {
          ftp.pending = task;
          task.pendingTimer = setTimeout(() => {
            if (ftp.pending !== task) return;
            ftp.cancelPending(task);
            this.fail(session, '等待被动模式应答超时');
            try { socket.destroy(); } catch { }
          }, 10000);
          if (task.pendingTimer.unref) task.pendingTimer.unref();
          /* 每次新的数据请求都要重新给被动模式一次回退机会，否则上一次会话里
             试过 EPSV 失败后，这次连 PASV 都不会发。 */
          ftp.triedEpsv = false;
          ftp.triedPasv = false;
          ftp.pendingMode = ftp.ipv6 ? 'EPSV' : 'PASV';
          sendControl(ftp.ipv6 ? 'EPSV' : 'PASV');
        }
        return;
      }
      sendControl(clean);
    };
  }

  /* --------------------------------------------------------------- Serial */
  startSerial(session) {
    if (process.platform !== 'win32') throw new Error('串口会话仅在 Windows 桌面版可用。');
    const gen = session.gen;
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.psDir, 'serial.ps1'), '-Port', session.host, '-Baud', String(session.port), '-Parity', session.serial.parity, '-DataBits', String(session.serial.dataBits), '-StopBits', session.serial.stopBits];
    const proc = spawn(this.powershellPath(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    session.proc = proc;
    const feeder = new LineFeeder(parsed => this.pushFeederLine(session, parsed));
    session.feeder = feeder;
    let buffer = '';
    let ready = false;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      if (session.gen !== gen) return;
      buffer += chunk;
      /* 桥接进程如果吐出没有换行的长行（二进制/配置错误），buffer 会无限增长；
         FTP 控制通道早就有 64 KB 上限，这里保持一致。 */
      if (buffer.length > 65536) buffer = '';
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { feeder.push(line + '\n'); continue; }
        if (msg.type === 'ready') {
          ready = true;
          this.updateStatus(session, 'connected');
          this.log(session, 'ok', '串口 ' + session.host + ' 已打开 · ' + session.port + ' ' + session.serial.dataBits + '-' + session.serial.parity.charAt(0).toUpperCase() + '-' + (session.serial.stopBits === 'Two' ? '2' : '1'));
        } else if (msg.type === 'data' && msg.data) {
          this.accountRx(session, Buffer.from(msg.data, 'base64').length);
          feeder.push(session.decoder.write(Buffer.from(msg.data, 'base64')));
        } else if (msg.type === 'error') {
          this.log(session, 'error', '串口错误：' + msg.message);
        }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => {
      if (session.gen !== gen) return;
      const text = String(chunk).trim();
      if (text) this.log(session, 'warn', text.slice(0, 500));
    });
    proc.on('error', err => {
      if (session.gen !== gen) return;
      this.fail(session, '无法启动串口桥接：' + err.message);
    });
    proc.on('exit', code => {
      if (session.gen !== gen) return;
      if (session.closing) return;
      if (!ready) this.fail(session, '串口打开失败（桥接进程退出码 ' + code + '）');
      else {
        session.status = 'closed';
        this.log(session, 'warn', '串口连接已关闭。');
        this.emit('state', this.publicSession(session, false));
      }
    });
  }

  /* ---------------------------------------------------------------- write */
  write(id, data) {
    const session = this.sessions.get(String(id));
    if (!session) throw new Error('终端会话不存在');
    if (session.status !== 'connected' && session.status !== 'connecting') throw new Error('会话未连接，无法发送数据');
    const text = String(data == null ? '' : data);
    if (!text) return { ok: true };
    const outbound = text.replace(/\r?\n/g, '\r');
    let visible = /^\s*PASS\b/i.test(text) ? text.replace(/^(PASS\s+).*/i, '$1********') : text;
    if (session.awaitSecret) {
      session.awaitSecret = false;
      if (!/^\s*(USER|PASS|LOGIN)\b/i.test(text)) visible = '********';
    }
    if (session.type === 'SSH') {
      if (!session.stream) throw new Error('SSH 会话尚未就绪');
      this.accountTx(session, Buffer.byteLength(outbound, 'utf8'));
      this.writeLog(session, '[TX] ' + visible.replace(/\r/g, ''));
      session.stream.write(outbound);
    } else if (session.type === 'TELNET') {
      if (!session.socket || session.socket.destroyed) throw new Error('Telnet 会话尚未就绪');
      this.accountTx(session, Buffer.byteLength(outbound, 'utf8'));
      this.writeLog(session, '[TX] ' + visible.replace(/\r/g, ''));
      session.socket.write(Buffer.from(outbound, 'utf8'));
    } else if (session.type === 'FTP') {
      if (!session.socket || session.socket.destroyed) throw new Error('FTP 会话尚未就绪');
      const lines = text.split(/\r?\n/).filter(line => line.length);
      if (!lines.length) return { ok: true };
      for (const line of lines) session.ftp.sendLine(line);
    } else if (session.type === 'COM') {
      if (!session.proc || !session.proc.stdin.writable) throw new Error('串口会话尚未就绪');
      this.accountTx(session, Buffer.byteLength(outbound, 'utf8'));
      this.writeLog(session, '[TX] ' + visible.replace(/\r/g, ''));
      session.proc.stdin.write(Buffer.from(outbound, 'utf8').toString('base64') + '\n');
    }
    return { ok: true };
  }

  async close(id) {
    const session = this.sessions.get(String(id));
    if (!session) return { ok: true };
    session.closing = true;
    this.sessions.delete(String(id));
    if (session.ftp) {
      if (session.ftp.cancelPending) session.ftp.cancelPending();
      const current = session.ftp.currentData;
      if (current) {
        if (current.dataTimer) clearTimeout(current.dataTimer);
        if (current.transferTimer) clearTimeout(current.transferTimer);
      }
      if (session.ftp.dataSocket) { try { session.ftp.dataSocket.destroy(); } catch { } }
      session.ftp.currentData = null;
      session.ftp.dataSocket = null;
      session.ftp.dataChunks = [];
      session.ftp.dataBytes = 0;
      session.ftp.dataTimer = null;
    }
    if (session.feeder) { try { session.feeder.flush(); } catch { } session.feeder.dispose(); }
    if (session.type === 'SSH' && session.conn) { try { session.conn.end(); } catch { } }
    if (session.socket) { try { session.socket.destroy(); } catch { } }
    if (session.proc) {
      try { session.proc.stdin.write('QUIT\n'); } catch { }
      try { session.proc.kill(); } catch { }
      session.proc = null;
    }
    if (session.logStream) {
      try { session.logStream.end(); } catch { }
      session.logStream = null;
    }
    session.password = '';
    session.passphrase = '';
    this.emit('state', null);
    return { ok: true };
  }

  async closeAll() {
    for (const id of Array.from(this.sessions.keys())) await this.close(id);
  }

  /* 退出兜底：同步销毁 socket 并直接结束串口子进程。 */
  killNow() {
    this.disposed = true;
    for (const id of Array.from(this.sessions.keys())) {
      const session = this.sessions.get(String(id));
      if (!session) continue;
      try { this.teardown(session); } catch { }
      if (session.proc) { try { session.proc.kill(); } catch { } }
      if (session.logStream) { try { session.logStream.end(); } catch { } session.logStream = null; }
      session.password = '';
      session.passphrase = '';
      this.sessions.delete(String(id));
    }
  }

  async dispose() {
    this.disposed = true;
    await this.closeAll();
    this.removeAllListeners();
  }
}

function sessionSafeHost(err) {
  const text = String(err && err.hostname || '');
  return text || '目标主机';
}

module.exports = { TerminalManager };
