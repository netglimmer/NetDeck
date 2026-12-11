'use strict';

const net = require('node:net');
const { EventEmitter } = require('node:events');

/* TCP connect scanner. This is the same mechanism a portable network toolkit
   can rely on without raw-socket privileges; closed and filtered ports are
   reported as closed/filtered instead of being simulated. */

const SERVICE_NAMES = {
  20: 'ftp-data', 21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp', 53: 'dns',
  67: 'dhcp', 68: 'dhcp', 69: 'tftp', 80: 'http', 110: 'pop3', 111: 'rpcbind',
  123: 'ntp', 135: 'msrpc', 137: 'netbios-ns', 138: 'netbios-dgm', 139: 'netbios-ssn',
  143: 'imap', 161: 'snmp', 162: 'snmptrap', 179: 'bgp', 389: 'ldap', 443: 'https',
  445: 'microsoft-ds', 465: 'smtps', 500: 'isakmp', 514: 'syslog', 587: 'submission',
  636: 'ldaps', 873: 'rsync', 993: 'imaps', 995: 'pop3s', 1080: 'socks',
  1433: 'ms-sql-s', 1521: 'oracle', 1723: 'pptp', 1883: 'mqtt', 2049: 'nfs',
  2375: 'docker', 2376: 'docker-tls', 3000: 'http-alt', 3306: 'mysql', 3389: 'ms-wbt-server',
  5432: 'postgresql', 5672: 'amqp', 5900: 'vnc', 5985: 'wsman', 5986: 'wsmans',
  6379: 'redis', 8080: 'http-proxy', 8443: 'https-alt', 9000: 'cslistener', 9090: 'zeus-admin'
};

class PortScanner extends EventEmitter {
  constructor() {
    super();
    this.job = null;
  }

  parseRange(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) throw new Error('请输入端口范围');
    const ports = new Set();
    for (const chunk of raw.split(',')) {
      const part = chunk.trim();
      if (!part) continue;
      const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        let start = Number(range[1]);
        let end = Number(range[2]);
        if (start > end) { const tmp = start; start = end; end = tmp; }
        if (start < 1 || end > 65535) throw new Error('端口范围应为 1 - 65535');
        for (let p = start; p <= end; p++) ports.add(p);
      } else {
        const port = Number(part);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口格式无效：' + part);
        ports.add(port);
      }
    }
    if (!ports.size) throw new Error('请输入端口范围');
    return Array.from(ports).sort((a, b) => a - b);
  }

  probe(host, port, timeoutMs, signal) {
    return new Promise(resolve => {
      const started = process.hrtime.bigint();
      let settled = false;
      const socket = new net.Socket();
      const finish = (open, state, error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
        resolve({
          port,
          proto: 'TCP',
          service: SERVICE_NAMES[port] || 'unknown',
          state,
          open,
          error: error || null,
          latency: open ? (Math.round(elapsed * 10) / 10) + ' ms' : '—'
        });
      };
      socket.setTimeout(timeoutMs, () => finish(false, '过滤', 'timeout'));
      socket.once('connect', () => finish(true, '开放'));
      socket.once('error', err => finish(false, '关闭', err.code || err.message));
      if (signal) {
        const onAbort = () => finish(false, '已取消', 'aborted');
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        socket.once('close', () => signal.removeEventListener('abort', onAbort));
      }
      try { socket.connect(port, host); } catch (err) { finish(false, '关闭', err.message); }
    });
  }

  async scan(host, rangeText, options) {
    if (this.job) throw new Error('已有扫描任务正在运行');
    const target = String(host || '').trim();
    if (!/^[a-zA-Z0-9._:-]+$/.test(target)) throw new Error('目标主机格式无效');
    const ports = this.parseRange(rangeText);
    const timeoutMs = Math.max(150, Math.min(5000, Number(options && options.timeout) || 650));
    const concurrency = Math.max(1, Math.min(128, Number(options && options.concurrency) || 64));
    const controller = new AbortController();
    this.job = { controller, host: target, total: ports.length, done: 0, startedAt: Date.now() };
    const results = [];
    let cursor = 0;
    const total = ports.length;
    let lastEmit = 0;
    const emitProgress = force => {
      const now = Date.now();
      if (!force && now - lastEmit < 120) return;
      lastEmit = now;
      this.emit('progress', {
        host: target, progress: Math.round((this.job.done / total) * 100),
        scanned: this.job.done, total, open: results.filter(r => r.open).length
      });
    };
    this.emit('started', { host: target, total, timeout: timeoutMs });
    try {
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (cursor < ports.length) {
          if (controller.signal.aborted) return;
          const port = ports[cursor++];
          const row = await this.probe(target, port, timeoutMs, controller.signal);
          results.push(row);
          this.job.done++;
          if (row.open) this.emit('open', { ...row, host: target });
          emitProgress(false);
        }
      }));
      emitProgress(true);
      const open = results.filter(r => r.open).sort((a, b) => a.port - b.port);
      return {
        host: target,
        total,
        scanned: this.job.done,
        cancelled: controller.signal.aborted,
        results: results.sort((a, b) => a.port - b.port),
        open
      };
    } finally {
      const wasCancelled = controller.signal.aborted;
      this.job = null;
      this.emit('finished', { host: target, total, cancelled: wasCancelled, open: results.filter(r => r.open).length });
    }
  }

  cancel() {
    if (!this.job) return false;
    this.job.controller.abort();
    return true;
  }
}

module.exports = { PortScanner, SERVICE_NAMES };
