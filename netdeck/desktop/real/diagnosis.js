'use strict';

const dns = require('node:dns');
const { pingOnce } = require('./batch-ping');
const { TcpingRunner, validTarget, normalizePort } = require('./tcping');
const { redactText } = require('./ops');

function ipNumber(value, family) {
  const text = String(value || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (family === 4) {
    const parts = text.split('.');
    if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    return parts.reduce((value, part) => value * 256 + Number(part), 0);
  }
  if (family === 6 || text.includes(':')) {
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if ((halves.length === 1 && head.length !== 8) || missing < 0) return null;
    const groups = head.concat(Array(missing).fill('0'), tail);
    if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
    return groups.reduce((value, group) => (value << 16n) + BigInt('0x' + group), 0n);
  }
  return null;
}

function ipFamily(value) {
  const text = String(value || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (ipNumber(text, 4) !== null) return 4;
  if (ipNumber(text, 6) !== null) return 6;
  return 0;
}

function sameAddress(left, right) {
  const a = String(left || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  const b = String(right || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  if (a === b) return true;
  const family = ipFamily(a);
  return !!family && family === ipFamily(b) && ipNumber(a, family) === ipNumber(b, family);
}

function prefixOf(route, family) {
  const value = Number(route && route.prefixLength);
  if (Number.isFinite(value) && value >= 0) return Math.min(family === 6 ? 128 : 32, Math.floor(value));
  if (family === 4) {
    const number = ipNumber(route && route.mask, 4);
    if (number === null) return 0;
    let bits = 0;
    for (let bit = 31; bit >= 0; bit -= 1) {
      if (!(number & (2 ** bit))) break;
      bits += 1;
    }
    return bits;
  }
  return 0;
}

function selectRoute(routes, address, adapterId) {
  const family = ipFamily(address);
  if (!family) return null;
  const target = ipNumber(address, family);
  return (Array.isArray(routes) ? routes : []).filter(route => {
    if ((Number(route.family) || ipFamily(route.dest)) !== family || route.state === 'down') return false;
    if (adapterId && route.ifIndex && String(route.ifIndex) !== String(adapterId)) return false;
    const prefix = prefixOf(route, family);
    const bits = family === 4 ? 32 : 128;
    const mask = ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
    const dest = ipNumber(route.dest, family);
    return dest !== null && (BigInt(target) & mask) === (BigInt(dest) & mask);
  }).sort((a, b) => prefixOf(b, family) - prefixOf(a, family) ||
    (Number(a.metric) || 0) - (Number(b.metric) || 0))[0] || null;
}

function adapterById(snapshot, adapterId) {
  const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
  return adapters.find(adapter => String(adapter.id) === String(adapterId)) ||
    adapters.find(adapter => String(adapter.ifIndex) === String(adapterId)) ||
    adapters.find(adapter => String(adapter.name) === String(adapterId) || String(adapter.short) === String(adapterId)) || null;
}

function adapterSources(adapter, family) {
  if (!adapter) return [];
  let rows = (Array.isArray(adapter.ipv4) ? adapter.ipv4 : []).concat(Array.isArray(adapter.ipv6List) ? adapter.ipv6List : []);
  if (!rows.length) {
    if (adapter.ip) rows.push({ ip: adapter.ip, primary: true });
    if (adapter.ipv6) rows.push({ ip: adapter.ipv6, primary: true });
  }
  return rows.filter(row => row && row.skipAsSource !== true && String(row.ip || '').trim() &&
    (!family || ipFamily(row.ip) === family));
}

function preferredAdapterSource(adapter, family) {
  const rows = adapterSources(adapter, family);
  return String((rows.find(row => row.primary === true) || rows[0] || {}).ip || '');
}

function adapterHasSource(adapter, sourceIp) {
  return adapterSources(adapter).some(row => sameAddress(row.ip, sourceIp));
}

function selectAdapter(snapshot, address, sourceIp, adapterId) {
  const adapters = Array.isArray(snapshot.adapters) ? snapshot.adapters : [];
  const family = ipFamily(address) || ipFamily(sourceIp);
  if (adapterId) return adapterById(snapshot, adapterId);
  if (sourceIp) return adapters.find(adapter => adapterHasSource(adapter, sourceIp)) || null;
  const route = selectRoute(snapshot.routes, address, '');
  if (route) return adapterById(snapshot, route.ifIndex) ||
    adapters.find(adapter => adapter.name === route.iface || adapter.short === route.iface) || null;
  return adapters.find(adapter => family === 6 ? ipFamily(adapter.ipv6) === 6 : ipFamily(adapter.ip) === 4) || null;
}

function gatewayFor(adapter, family) {
  if (!adapter) return '';
  const list = family === 6 ? adapter.ipv6Gateways : adapter.gateways;
  if (Array.isArray(list) && list.length) {
    const sorted = list.slice().sort((a, b) => (Number(a.metric) || 0) - (Number(b.metric) || 0));
    return sorted.map(row => row.gateway).find(value => ipFamily(value) === family) || '';
  }
  const value = family === 6 ? adapter.ipv6Gateway : adapter.gateway;
  return ipFamily(value) === family ? value : '';
}

function step(name, status, summary, details) {
  return { name, status, summary, details: details || {}, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
}

function lookup(target, family) {
  return new Promise(resolve => {
    let done = false;
    const finish = result => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => finish({ ok: false, error: 'DNS 查询超时' }), 2500);
    dns.lookup(target, { family: family || 0, verbatim: true }, (err, address) => {
      if (err) finish({ ok: false, error: err.code === 'ENOTFOUND' ? '解析不到主机' : 'DNS 查询失败' });
      else finish({ ok: true, address });
    });
  });
}

function buildConclusions(steps, cancelled) {
  const byName = Object.fromEntries(steps.map(item => [item.name, item]));
  const conclusions = [];
  const recommendations = [];
  const add = (level, summary, advice) => {
    conclusions.push({ level, summary });
    if (advice) recommendations.push(advice);
  };
  if (cancelled) {
    add('warning', '诊断已取消，仅保留取消前已经完成的证据。', '确认目标与权限后重新执行诊断。');
    return { conclusions, recommendations, level: 'warning' };
  }
  if (byName.dns && byName.dns.status === 'failed') {
    add('critical', '目标域名无法解析，后续连通性检查不能作为有效结论。', '检查 DNS 服务器、搜索后缀和目标域名拼写。');
    return { conclusions, recommendations, level: 'critical' };
  }
  if (byName.adapter && byName.adapter.status === 'failed') {
    add('critical', '未找到可用的来源适配器，或诊断源 IP 不属于该适配器。', '核对诊断源 IP、适配器选择以及 IPv4/IPv6 地址族。');
    return { conclusions, recommendations, level: 'critical' };
  }
  const ping = byName['target-ping'];
  const tcp = byName.tcping;
  if (ping && ping.status === 'ok' && tcp && tcp.status === 'ok') {
    add('ok', '目标网络可达，ICMP 与指定 TCP 端口握手均成功。', '若业务仍异常，继续检查应用日志、认证与协议内容。');
  } else if (ping && ping.status === 'ok' && tcp && tcp.status === 'failed') {
    add('warning', '目标网络可达，但指定 TCP 端口没有完成握手。', tcp.details.error === '端口拒绝连接'
      ? '确认目标服务已启动、监听地址与端口正确，并检查本机防火墙。'
      : '检查沿途防火墙、ACL、服务监听与端口配置。');
  } else if (ping && ping.status === 'failed' && tcp && tcp.status === 'ok') {
    add('warning', 'TCP 端口可达，但 ICMP 未响应；目标本身可能禁止 Ping。', '以 TCP 握手结果为准，检查 ICMP 策略或应用层状态。');
  } else if (ping && ping.status === 'failed') {
    add('critical', '目标与网关方向均未确认可达，优先排查链路与路由。', '检查网卡状态、默认网关、路由、VLAN 与沿途 ACL。');
  } else {
    add('warning', '部分诊断步骤未知或跳过，当前证据不足以确认目标健康。', '补齐系统快照权限与目标地址后重新执行诊断。');
  }
  if (byName.route && byName.route.status === 'unknown') {
    add('warning', '系统未返回可用于判断的路由记录。', '核对路由表读取权限，并确认目标地址族与来源地址族一致。');
    recommendations.push('在路由页确认最长前缀匹配、接口 Metric 与网关状态。');
  }
  if (byName['gateway-ping'] && byName['gateway-ping'].status === 'failed' && ping && ping.status === 'failed') {
    recommendations.push('网关也不响应，先检查物理链路、交换机端口与本地 IP/掩码/网关配置。');
  }
  return { conclusions, recommendations, level: conclusions.some(item => item.level === 'critical') ? 'critical' : conclusions.some(item => item.level === 'warning') ? 'warning' : 'ok' };
}

class DiagnosisRunner {
  constructor(options) {
    this.options = options || {};
    this.ping = this.options.ping || pingOnce;
    this.tcpingFactory = this.options.tcpingFactory || TcpingRunner;
    this.session = this.options.session;
    this.port = normalizePort(this.options.port, 443);
    this.target = String(this.session.target || this.session.host || '').trim();
    this.sourceIp = String(this.session.sourceIp || '').trim();
    this.adapterId = String(this.session.adapterId || '').trim();
    this.cancelled = false;
    this.finished = false;
    this.runner = null;
    this.steps = [];
    this.address = '';
    this.id = this.options.id || ('diag-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    this.startedAt = new Date().toISOString();
  }

  stop() {
    if (this.finished) return false;
    this.cancelled = true;
    if (this.runner && this.runner.stop) this.runner.stop();
    return true;
  }

  async record(item, skip) {
    if (skip) item = step(item.name, 'skipped', '诊断已取消');
    this.steps.push(item);
    if (this.options.attach) {
      await this.options.attach({
        id: 'ev-' + this.id + '-' + this.steps.length, kind: 'diagnosis-step', ref: this.id,
        startedAt: item.startedAt, endedAt: item.endedAt, summary: item.name + ': ' + item.summary,
        metrics: { status: item.status }, details: { ...item, runId: this.id }
      });
    }
    if (this.options.onStep) this.options.onStep(item);
  }

  async probe(name, operation) {
    if (this.cancelled) { await this.record(step(name, 'skipped', '诊断已取消'), true); return null; }
    try {
      const reply = await operation();
      const item = reply && reply.ok
        ? step(name, 'ok', reply.summary || '检查通过', reply.details)
        : step(name, 'failed', reply && reply.error || '检查失败', reply && reply.details);
      await this.record(item);
      return item;
    } catch (err) {
      const item = step(name, 'failed', err && err.message || String(err));
      await this.record(item);
      return item;
    }
  }

  async run() {
    if (!validTarget(this.target) || !this.port) throw new Error('目标地址或 TCP 端口无效');
    let snapshot = { adapters: [], bindings: [], routes: [] };
    try {
      snapshot = await this.options.snapshot() || snapshot;
      await this.record(step('snapshot', snapshot.adapters && snapshot.adapters.length ? 'ok' : 'unknown', snapshot.adapters && snapshot.adapters.length ? '已读取本机接口与路由快照' : '系统快照没有可用接口', { capturedAt: new Date().toISOString() }));
    } catch (err) {
      await this.record(step('snapshot', 'unknown', '系统快照读取失败：' + (err && err.message || String(err))));
    }
    if (this.cancelled) return this.finish(snapshot);
    const literalFamily = ipFamily(this.target);
    let family = literalFamily || ipFamily(this.sourceIp);
    if (literalFamily) {
      this.address = this.target.replace(/^\[|\]$/g, '');
      await this.record(step('dns', 'ok', '目标是 IP 字面量，无需 DNS 解析', { address: this.address, family }));
    } else {
      const resolved = await lookup(this.target, family);
      if (this.cancelled) await this.record(step('dns', 'skipped', '诊断已取消'), true);
      else if (!resolved.ok) await this.record(step('dns', 'failed', resolved.error));
      else {
        this.address = resolved.address;
        family = ipFamily(resolved.address);
        await this.record(step('dns', 'ok', '域名解析成功', { address: this.address, family }));
      }
    }
    if (this.cancelled) return this.finish(snapshot);
    if (!this.address) {
      for (const name of ['adapter', 'route', 'target-ping', 'gateway-ping', 'tcping']) {
        await this.record(step(name, 'skipped', '目标地址未知，无法执行'));
      }
      return this.finish(snapshot);
    }
    const adapter = selectAdapter(snapshot, this.address, this.sourceIp, this.adapterId);
    if (this.adapterId && adapter && !this.sourceIp) this.sourceIp = preferredAdapterSource(adapter, family);
    if (this.sourceIp && family && ipFamily(this.sourceIp) && ipFamily(this.sourceIp) !== family) {
      await this.record(step('adapter', 'failed', '源地址与目标地址族不一致'));
      for (const name of ['route', 'target-ping', 'gateway-ping', 'tcping']) await this.record(step(name, 'skipped', '来源地址族不匹配'));
      return this.finish(snapshot);
    }

    const adapterOk = !!adapter && adapter.state !== 'down' && (!this.adapterId || !!this.sourceIp) &&
      (!this.sourceIp || adapterHasSource(adapter, this.sourceIp));
    await this.record(step('adapter', adapterOk ? 'ok' : 'failed', adapter
      ? (adapterOk ? '已确定出站适配器' : this.adapterId && !this.sourceIp ? '所选适配器没有可用同族源地址' : '诊断源 IP 不属于所选适配器')
      : (this.adapterId || this.sourceIp ? '指定的适配器或诊断源 IP 不存在' : '未找到可用适配器'), {
      id: adapter && adapter.id, name: adapter && adapter.name, ifIndex: adapter && adapter.ifIndex,
      sourceIp: this.sourceIp, address: adapter && (family === 6 ? adapter.ipv6 : adapter.ip)
    }));
    if (!adapterOk) {
      for (const name of ['route', 'target-ping', 'gateway-ping', 'tcping']) await this.record(step(name, 'skipped', '没有可用出站适配器'));
      return this.finish(snapshot);
    }

    const route = selectRoute(snapshot.routes, this.address, adapter && adapter.ifIndex);
    await this.record(step('route', route ? 'ok' : 'unknown', route
      ? '已匹配最长前缀路由' : '快照中没有可用路由记录', route ? {
        destination: route.dest, prefixLength: prefixOf(route, family), gateway: route.gateway,
        iface: route.iface, ifIndex: route.ifIndex, metric: route.metric
      } : {}));

    const pingOptions = { target: this.address, size: 32, timeout: 1200, source: this.sourceIp };
    const ping = await this.probe('target-ping', async () => {
      const reply = await this.ping(pingOptions);
      return reply.ok ? { ok: true, summary: 'ICMP 回包成功', details: { timeMs: reply.timeMs, ttl: reply.ttl, address: reply.address || this.address } }
        : { ok: false, error: reply.error || 'ICMP 无响应', details: { address: this.address } };
    });
    if (this.cancelled) return this.finish(snapshot);
    const gateway = gatewayFor(adapter, family);
    if (gateway && ipFamily(gateway) === family) {
      await this.probe('gateway-ping', async () => {
        const reply = await this.ping({ ...pingOptions, target: gateway });
        return reply.ok ? { ok: true, summary: '网关 ICMP 回包成功', details: { gateway, timeMs: reply.timeMs } }
          : { ok: false, error: reply.error || '网关 ICMP 无响应', details: { gateway } };
      });
    } else {
      await this.record(step('gateway-ping', 'skipped', gateway ? '网关地址族与目标不一致' : '当前适配器没有同族网关'));
    }
    if (this.cancelled) return this.finish(snapshot);
    await this.probe('tcping', async () => {
      this.runner = new this.tcpingFactory({ target: this.address, port: this.port, count: 1, timeout: 1200, interval: 100, source: this.sourceIp });
      const result = await this.runner.run();
      this.runner = null;
      const ok = result.received > 0;
      return { ok, summary: ok ? 'TCP 三次握手成功' : 'TCP 握手未完成', error: result.error || result.rows[0] && result.rows[0].statusText || '请求超时', details: { port: this.port, address: this.address, timeMs: result.stats.min, error: ok ? '' : result.error } };
    });
    return this.finish(snapshot, ping);
  }

  async finish(snapshot) {
    if (this.finished) return this.report();
    this.finished = true;
    if (this.runner) { this.runner.stop(); this.runner = null; }
    const assessment = buildConclusions(this.steps, this.cancelled);
    this.reportValue = {
      id: this.id, sessionId: this.session.id, target: this.target, address: this.address, port: this.port,
      sourceIp: this.sourceIp, adapterId: this.adapterId, startedAt: this.startedAt,
      finishedAt: new Date().toISOString(), cancelled: this.cancelled,
      readOnly: true, snapshotAt: snapshot.time || '', level: assessment.level,
      summary: assessment.conclusions[0] && assessment.conclusions[0].summary || '诊断已完成',
      conclusions: assessment.conclusions, recommendations: assessment.recommendations, steps: this.steps
    };
    if (this.options.attach) await this.options.attach({
      id: 'ev-' + this.id + '-report', kind: 'diagnosis', ref: this.id,
      startedAt: this.startedAt, endedAt: this.reportValue.finishedAt,
      summary: redactText(this.reportValue.summary, 1000), metrics: { level: this.reportValue.level, cancelled: this.cancelled ? 1 : 0 },
      details: this.reportValue
    });
    return this.report();
  }

  report() { return this.reportValue || { id: this.id, sessionId: this.session.id, target: this.target, running: true, readOnly: true }; }
}

module.exports = { DiagnosisRunner, ipFamily, ipNumber, sameAddress, prefixOf, selectRoute, selectAdapter, gatewayFor, buildConclusions };
