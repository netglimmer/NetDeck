'use strict';
/* 协议栈作用域（设置 → 常规 → 协议栈）回归：
   · 默认仅 IPv4；设置持久化、非法值拒绝、切换时重发快照
   · 公开快照按作用域裁剪地址族：网卡地址字段、DNS、绑定、路由、邻居、端口
   · 计数器与协议统计按作用域合并；扫描/Ping 历史结果不裁剪
   · 越界操作被明确拒绝且消息可操作：仅 IPv6 拒绝 IPv4-only 功能，
     仅 IPv4 拒绝 IPv6 地址；无法判族的主机名/通配不被误拦
   · capabilities / engineInfo / diagnostics 暴露当前作用域 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = require('node:path').resolve(__dirname, '../../netdeck');
const { Backend } = require(ROOT + '/desktop/real/backend.js');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}
async function check(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err && err.message);
  }
}
/* 期望 Promise 被拒绝，且错误消息匹配正则；返回消息本身便于打印。 */
async function rejects(fn, pattern) {
  const message = await Promise.resolve().then(fn).then(() => null, err => err && err.message);
  assert.ok(message, '操作未被拒绝');
  assert.ok(pattern.test(String(message)), '拒绝消息不符：' + message);
  return String(message);
}

const adapter = {
  id: 'eth-stack', guid: '{ETH-STACK}', ifIndex: 33, short: 'eth-stack', name: 'Stack NIC', type: '以太网',
  ip: '10.0.33.37', mask: '255.255.255.0', gateway: '10.0.33.1', gateways: [{ gateway: '10.0.33.1', metric: 25 }],
  dns: '10.0.0.53, 2001:4860:4860::8888', dnsServers: ['10.0.0.53', '2001:4860:4860::8888'],
  mac: 'AA-BB-CC-DD-00-33', ipv6: '2001:db8:33::37',
  ipv6List: [
    { ip: '2001:db8:33::37', mask: '/64', prefixLength: 64, kind: '静态', scope: '全局', primary: true },
    { ip: 'fe80::33', mask: '/64', prefixLength: 64, kind: '系统', scope: '链路本地', primary: false }
  ],
  ipv6Gateway: 'fe80::1', ipv6Gateways: [{ gateway: 'fe80::1', metric: 0 }],
  ipv6Dns: ['2001:4860:4860::8888'], ipv6DnsAuto: false,
  winsServers: [], winsAuto: false, dhcpServer: '10.0.33.1',
  speed: '1 Gbps', mtu: 1500, state: 'up', dhcp: false,
  ipv4: [{ ip: '10.0.33.37', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: true }],
  rxBytes: 1000, txBytes: 2000
};
const RAW = {
  time: new Date().toISOString(),
  adapters: [adapter],
  bindings: [
    { id: 'eth-stack', ip: '10.0.33.37', mask: '255.255.255.0', prefixLength: 24, family: 4, adapterId: 'eth-stack', ifIndex: 33, kind: '静态', primary: true, active: true },
    { id: 'eth-stack', ip: '2001:db8:33::37', mask: '/64', prefixLength: 64, family: 6, adapterId: 'eth-stack', ifIndex: 33, kind: '静态', primary: true, active: true },
    { id: 'eth-stack', ip: 'fe80::33', mask: '/64', prefixLength: 64, family: 6, adapterId: 'eth-stack', ifIndex: 33, kind: '系统', primary: false, active: true }
  ],
  routes: [
    { id: 'r4-default', dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, family: 4, gateway: '10.0.33.1', iface: 'eth-stack', ifIndex: 33, metric: 25, type: '默认', state: 'up' },
    { id: 'r6-default', dest: '::', mask: '::', prefixLength: 0, family: 6, gateway: 'fe80::1', iface: 'eth-stack', ifIndex: 33, metric: 0, type: '默认', state: 'up' }
  ],
  neighbors: [
    { ip: '10.0.33.9', mac: 'AA-BB-CC-DD-00-09', family: 4, type: '动态', iface: 'eth-stack', ifIndex: 33 },
    { ip: 'fe80::9', mac: 'AA-BB-CC-DD-00-19', family: 6, type: '动态', iface: 'eth-stack', ifIndex: 33 }
  ],
  ports: [
    { proto: 'TCP', local: '0.0.0.0:9000', remote: '*:*', state: 'LISTEN', pid: 100 },
    { proto: 'TCP', local: '[::]:8000', remote: '[::]:*', state: 'LISTEN', pid: 101 },
    { proto: 'TCP', local: '*:*', remote: '*:*', state: 'LISTEN', pid: 102 }
  ],
  counters: null,
  system: { hostname: 'stack', user: 'u', os: 'Windows 11', platform: 'win32', admin: true, npcap: false }
};
const COUNTERS = {
  ip: { inReceives: 100, outRequests: 80, inHdrErrors: 1, inDiscards: 2, outDiscards: 0, inAddrErrors: 0 },
  ip6: { inReceives: 40, outRequests: 30, inHdrErrors: 2, inDiscards: 1, outDiscards: 1, inAddrErrors: 3 },
  tcp: { inSegs: 60, outSegs: 30, outRsts: 1 },
  tcp6: { inSegs: 10, outSegs: 5, outRsts: 2 },
  udp: { inDatagrams: 20, outDatagrams: 10, inErrors: 0 },
  udp6: { inDatagrams: 8, outDatagrams: 4, inErrors: 1 },
  icmp: { inMsgs: 5, outMsgs: 4 },
  icmp6: { inMsgs: 7, outMsgs: 6 }
};

(async () => {
  const dirs = [];
  const tempDir = prefix => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  const backend = new Backend({ userData: tempDir('ipop-stack-backend-'), psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.assertWindowsCapability = () => { };
  backend.base = backend.normalizeSnapshot(RAW);
  const events = [];
  backend.on('event', event => events.push(event));

  await check('新配置默认协议栈为仅 IPv4', () => {
    assert.strictEqual((backend.store.get('settings', {}) || {}).ipStack, 'v4');
    assert.strictEqual(backend.ipStack(), 'v4');
    assert.strictEqual(backend.store.get('settings', {}).ipStack, 'v4');
  });

  await check('设置页写入三种协议栈并持久化', async () => {
    const saved = await backend.settingsSet({ patch: { ipStack: 'v6' } });
    assert.strictEqual(saved.ipStack, 'v6');
    assert.strictEqual(backend.store.get('settings', {}).ipStack, 'v6');
    await backend.settingsSet({ patch: { ipStack: 'dual' } });
    assert.strictEqual(backend.ipStack(), 'dual');
    await backend.settingsSet({ patch: { ipStack: 'v4' } });
    assert.strictEqual(backend.ipStack(), 'v4');
  });

  await check('非法协议栈取值被拒绝且不影响已保存值', async () => {
    const message = await rejects(() => backend.settingsSet({ patch: { ipStack: 'ipv6-only' } }), /协议栈只能是/);
    assert.ok(message.includes('仅 IPv4'), message);
    assert.strictEqual(backend.store.get('settings', {}).ipStack, 'v4');
  });

  await check('切换协议栈后立即重发一份按新口径裁剪的快照', async () => {
    events.length = 0;
    await backend.settingsSet({ patch: { ipStack: 'dual' } });
    const snapshots = events.filter(e => e.type === 'snapshot');
    assert.strictEqual(snapshots.length, 1, events.map(e => e.type).join(','));
    const snap = snapshots[0].data;
    assert.strictEqual(snap.capabilities.ipStack, 'dual');
    assert.ok(Array.isArray(snap.adapters) && Array.isArray(snap.routes) && snap.engine, Object.keys(snap).join(','));
    events.length = 0;
    await backend.settingsSet({ patch: { ipStack: 'dual' } });
    assert.strictEqual(events.filter(e => e.type === 'snapshot').length, 0, '同值设置不应重发快照');
    assert.ok(events.some(e => e.type === 'settings.state'), events.map(e => e.type).join(','));
    assert.strictEqual(events.filter(e => e.type === 'settings.state').length, 1);
  });

  /* ---------------------------------------------------------- 仅 IPv4 快照 */
  await backend.settingsSet({ patch: { ipStack: 'v4' } });
  await check('仅 IPv4 时公开快照只含 IPv4 绑定、路由与邻居', () => {
    const snap = backend.publicSnapshot();
    assert.deepStrictEqual(snap.bindings.map(row => row.ip), ['10.0.33.37']);
    assert.deepStrictEqual(snap.routes.map(row => row.dest), ['0.0.0.0']);
    assert.deepStrictEqual(snap.neighbors.map(row => row.ip), ['10.0.33.9']);
  });

  await check('仅 IPv4 时端口表只保留 IPv4 与无法判族的监听', () => {
    const locals = backend.publicSnapshot().ports.map(row => row.local).sort();
    assert.deepStrictEqual(locals, ['*:*', '0.0.0.0:9000']);
  });

  await check('仅 IPv4 时网卡隐藏 IPv6 字段并按族裁剪 DNS', () => {
    const row = backend.publicSnapshot().adapters[0];
    assert.strictEqual(row.ipv6, '—');
    assert.deepStrictEqual(row.ipv6List, []);
    assert.strictEqual(row.ipv6Primary, '—');
    assert.strictEqual(row.ipv6Gateway, '—');
    assert.deepStrictEqual(row.ipv6Gateways, []);
    assert.deepStrictEqual(row.dnsServers, ['10.0.0.53']);
    assert.strictEqual(row.dns, '10.0.0.53');
    assert.strictEqual(row.ip, '10.0.33.37');
  });

  await backend.recomputeCounters(false, COUNTERS, Date.now());
  await check('仅 IPv4 时计数器与协议统计只计 IPv4 组', () => {
    const rows = backend.counterRows;
    assert.strictEqual(rows.find(row => row.name === '接收报文').value, 100);
    assert.strictEqual(rows.find(row => row.name === '发送报文').value, 80);
    assert.strictEqual(rows.find(row => row.name === '报头错误').value, 1);
    assert.strictEqual(rows.find(row => row.name === 'UDP 接收错误').value, 0);
    assert.strictEqual(rows.find(row => row.name === 'TCP 重置').value, 1);
    const names = backend.protocolStats.map(row => row.name);
    assert.deepStrictEqual(names, ['IPv4', 'TCP', 'UDP', 'ICMP']);
    assert.strictEqual(backend.protocolStats.find(row => row.name === 'TCP').rx, 60);
    assert.strictEqual(backend.protocolStats.find(row => row.name === 'ICMP').rx, 5);
  });

  /* ------------------------------------------------------------ 双栈快照 */
  await backend.settingsSet({ patch: { ipStack: 'dual' } });
  await check('双栈恢复两族数据与网卡字段', () => {
    const snap = backend.publicSnapshot();
    assert.strictEqual(snap.bindings.length, 3);
    assert.deepStrictEqual(snap.routes.map(row => row.dest), ['0.0.0.0', '::']);
    assert.strictEqual(snap.neighbors.length, 2);
    assert.strictEqual(snap.ports.length, 3);
    assert.strictEqual(snap.adapters[0].ipv6, '2001:db8:33::37');
    assert.deepStrictEqual(snap.adapters[0].ipv6Gateways, [{ gateway: 'fe80::1', metric: 0 }]);
    assert.deepStrictEqual(snap.adapters[0].dnsServers, ['10.0.0.53', '2001:4860:4860::8888']);
  });

  await backend.recomputeCounters(false, COUNTERS, Date.now());
  await check('双栈计数器把两族相加', () => {
    const rows = backend.counterRows;
    assert.strictEqual(rows.find(row => row.name === '接收报文').value, 140);
    assert.strictEqual(rows.find(row => row.name === '发送报文').value, 110);
    assert.strictEqual(rows.find(row => row.name === 'TCP 重置').value, 3);
    const stats = backend.protocolStats;
    assert.deepStrictEqual(stats.map(row => row.name), ['IPv4', 'IPv6', 'TCP', 'UDP', 'ICMP']);
    assert.strictEqual(stats.find(row => row.name === 'IPv6').rx, 40);
    assert.strictEqual(stats.find(row => row.name === 'TCP').rx, 70);
  });

  /* ---------------------------------------------------------- 仅 IPv6 快照 */
  await backend.settingsSet({ patch: { ipStack: 'v6' } });
  await check('仅 IPv6 时公开快照只含 IPv6 行', () => {
    const snap = backend.publicSnapshot();
    assert.deepStrictEqual(snap.bindings.map(row => row.ip).sort(), ['2001:db8:33::37', 'fe80::33']);
    assert.deepStrictEqual(snap.routes.map(row => row.dest), ['::']);
    assert.deepStrictEqual(snap.neighbors.map(row => row.ip), ['fe80::9']);
    assert.deepStrictEqual(snap.ports.map(row => row.local).sort(), ['*:*', '[::]:8000']);
  });

  await check('仅 IPv6 时网卡隐藏 IPv4 字段并只保留 IPv6 DNS', () => {
    const row = backend.publicSnapshot().adapters[0];
    assert.strictEqual(row.ip, '—');
    assert.strictEqual(row.gateway, '—');
    assert.deepStrictEqual(row.gateways, []);
    assert.deepStrictEqual(row.ipv4, []);
    assert.deepStrictEqual(row.winsServers, []);
    assert.strictEqual(row.ipv6, '2001:db8:33::37');
    assert.deepStrictEqual(row.dnsServers, ['2001:4860:4860::8888']);
  });

  await backend.recomputeCounters(false, COUNTERS, Date.now());
  await check('仅 IPv6 时计数器与协议统计只计 IPv6 组', () => {
    const rows = backend.counterRows;
    assert.strictEqual(rows.find(row => row.name === '接收报文').value, 40);
    assert.strictEqual(rows.find(row => row.name === '发送报文').value, 30);
    assert.strictEqual(rows.find(row => row.name === '地址错误').value, 3);
    const stats = backend.protocolStats;
    assert.deepStrictEqual(stats.map(row => row.name), ['IPv6', 'TCP', 'UDP', 'ICMP']);
    assert.strictEqual(stats.find(row => row.name === 'TCP').rx, 10);
    assert.strictEqual(stats.find(row => row.name === 'ICMP').rx, 7);
  });

  await check('扫描与 Ping 的历史结果不按作用域裁剪', () => {
    backend.pingResults = [{ index: 1, target: '10.0.33.9', ip: '10.0.33.9', ok: true }];
    const snap = backend.publicSnapshot();
    assert.strictEqual(snap.pingResults.length, 1);
    assert.strictEqual(snap.pingResults[0].ip, '10.0.33.9');
    backend.pingResults = [];
  });

  await check('无法判族的目标与通配监听不被作用域拦截', () => {
    assert.strictEqual(backend.addressAllowed('fileserver.local'), true);
    assert.strictEqual(backend.addressAllowed('*'), true);
    assert.strictEqual(backend.addressAllowed(''), true);
    assert.strictEqual(backend.addressAllowed('10.0.33.37'), false);
    assert.strictEqual(backend.addressAllowed('2001:db8:33::37'), true);
    assert.ok(backend.publicSnapshot().ports.some(row => row.local === '*:*'));
  });

  await check('仅 IPv6 下 capabilities / engineInfo / 诊断暴露当前作用域', async () => {
    const caps = backend.capabilities();
    assert.strictEqual(caps.ipStack, 'v6');
    assert.strictEqual(caps.ipStackLabel, '仅 IPv6');
    assert.strictEqual(caps.ipStackV4, false);
    assert.strictEqual(caps.ipStackV6, true);
    const engine = backend.engineInfo();
    assert.strictEqual(engine.ipStack, 'v6');
    assert.strictEqual(engine.ipStackLabel, '仅 IPv6');
    const diag = await backend.diagnostics();
    const row = diag.checks.find(item => item.name === '协议栈作用域');
    assert.ok(row, '诊断缺少协议栈作用域检查项');
    assert.strictEqual(row.ok, true);
    assert.ok(row.detail.includes('仅 IPv6') && row.detail.includes('不启停系统网卡上的 IPv6 组件'), row.detail);
  });

  /* ------------------------------------------------- 仅 IPv6 下的越界拒绝 */
  await check('仅 IPv6 拒绝 IPv4 地址绑定与批量绑定', async () => {
    const single = await rejects(() => backend.bindingAdd({ adapterId: 'eth-stack', ip: '10.0.33.50' }), /地址绑定使用了 IPv4/);
    assert.ok(single.includes('仅 IPv6'), single);
    await rejects(() => backend.bindingAddRange({ adapterId: 'eth-stack', start: '10.0.33.60', end: '10.0.33.62', step: 1, mask: '255.255.255.0' }),
      /多地址绑定只支持 IPv4/);
    await rejects(() => backend.bindingRemove({ adapterId: 'eth-stack', ip: '10.0.33.37' }), /删除绑定使用了 IPv4/);
    await rejects(() => backend.bindingApply({ adapterId: 'eth-stack', add: [{ ip: '10.0.33.70', mask: '255.255.255.0' }], remove: [] }),
      /批量绑定使用了 IPv4/);
  });

  await check('仅 IPv6 拒绝 IPv4-only 配置与探测（DHCP / 网段扫描 / 报文发送）', async () => {
    await rejects(() => backend.adapterSetDhcp({ adapterId: 'eth-stack' }), /IPv4 自动获取（DHCP）只支持 IPv4/);
    await rejects(() => backend.macScanRun({ start: '10.0.33.1', end: '10.0.33.3' }), /网段扫描只支持 IPv4/);
    await rejects(() => backend.sendStart({ fields: { srcIp: '10.0.33.37', dstIp: '10.0.33.9' } }), /报文发送只支持 IPv4/);
    assert.strictEqual(backend.macScan.active, false);
  });

  await check('仅 IPv6 拒绝 IPv4 主地址、DNS 与 WINS', async () => {
    await rejects(() => backend.adapterSetPrimary({ adapterId: 'eth-stack', ip: '10.0.99.37', mask: '255.255.255.0' }), /主地址使用了 IPv4/);
    await rejects(() => backend.adapterSetDns({ adapterId: 'eth-stack', auto: false, servers: ['10.0.0.53'] }), /DNS 服务器使用了 IPv4/);
    await rejects(() => backend.adapterSetWins({ adapterId: 'eth-stack', primary: '10.0.0.10' }), /WINS 服务器使用了 IPv4/);
  });

  await check('仅 IPv6 拒绝 IPv4 路由、Ping、端口扫描与终端目标', async () => {
    await rejects(() => backend.routeAdd({ dest: '10.20.0.0', mask: '255.255.0.0', gateway: '10.0.33.1', adapterId: 'eth-stack' }), /路由使用了 IPv4/);
    await rejects(() => backend.pingRun({ target: '10.0.33.1' }), /Ping 目标使用了 IPv4/);
    await rejects(() => backend.batchPingStart({ targets: '10.0.33.1\n10.0.33.2' }), /批量 Ping 目标使用了 IPv4/);
    await rejects(() => backend.scanStart({ host: '10.0.33.1', range: '80' }), /端口扫描使用了 IPv4/);
    await rejects(() => backend.terminalCreate({ host: '10.0.33.1' }), /终端目标使用了 IPv4/);
  });

  await check('仅 IPv6 拒绝 IPv4 端口映射与服务地址', async () => {
    await rejects(() => backend.mappingCreate({ proto: 'TCP', localIp: '10.0.33.37', localPort: 18080, targetIp: '10.0.33.9', targetPort: 8080 }), /端口映射使用了 IPv4/);
    await rejects(() => backend.serviceConfig({ id: 'tcp', config: { bind: '0.0.0.0' } }), /服务监听地址使用了 IPv4/);
    backend.services.setConfig('tcp', { bind: '0.0.0.0' });
    await rejects(() => backend.serviceStart({ id: 'tcp' }), /服务地址使用了 IPv4/);
  });

  /* ------------------------------------------------- 仅 IPv4 下的越界拒绝 */
  await backend.settingsSet({ patch: { ipStack: 'v4' } });
  await check('仅 IPv4 拒绝 IPv6 地址绑定与 DNS', async () => {
    const single = await rejects(() => backend.bindingAdd({ adapterId: 'eth-stack', ip: '2001:db8:33::99' }), /地址绑定使用了 IPv6/);
    assert.ok(single.includes('仅 IPv4'), single);
    await rejects(() => backend.adapterSetDns({ adapterId: 'eth-stack', auto: false, servers: ['2001:4860:4860::8888'] }),
      /DNS 服务器使用了 IPv6/);
  });

  await check('仅 IPv4 拒绝 IPv6 路由（含删除历史 IPv6 路由）', async () => {
    await rejects(() => backend.routeAdd({ dest: '2001:db8:99::', prefixLength: 64, gateway: 'fe80::1', adapterId: 'eth-stack' }),
      /路由使用了 IPv6/);
    /* 历史路由仍留在 base 里，删除时同样受作用域约束。 */
    await rejects(() => backend.routeRemove({ id: 'r6-default', force: true }), /删除路由使用了 IPv6/);
  });

  await check('仅 IPv4 拒绝 IPv6 Ping、端口扫描与终端目标', async () => {
    await rejects(() => backend.pingRun({ target: '2001:db8:33::1' }), /Ping 目标使用了 IPv6/);
    await rejects(() => backend.scanStart({ host: '[2001:db8:33::1]', range: '80' }), /端口扫描使用了 IPv6/);
    await rejects(() => backend.terminalCreate({ host: '2001:db8:33::10' }), /终端目标使用了 IPv6/);
    await rejects(() => backend.batchPingStart({ targets: '[2001:db8:33::1]' }), /批量 Ping 目标使用了 IPv6/);
  });

  await check('仅 IPv4 拒绝 IPv6 服务地址（保存与启动两条路径）', async () => {
    await rejects(() => backend.serviceConfig({ id: 'tcp', config: { bind: '::' } }), /服务监听地址使用了 IPv6/);
    backend.services.setConfig('udp-client', { target: '::1' });
    await rejects(() => backend.serviceStart({ id: 'udp-client' }), /服务地址使用了 IPv6/);
    await rejects(() => backend.mappingCreate({ proto: 'TCP', localIp: '::1', localPort: 18082, targetIp: '::1', targetPort: 8080 }), /端口映射使用了 IPv6/);
  });

  await check('仅 IPv4 下报文地址拒绝对应的 IPv6 目标', async () => {
    await rejects(() => backend.sendStart({ fields: { srcIp: '2001:db8:33::37', dstIp: '2001:db8:33::9' } }), /报文地址使用了 IPv6/);
  });

  await check('错误消息给出恢复路径', async () => {
    const message = await rejects(() => backend.bindingAdd({ adapterId: 'eth-stack', ip: '2001:db8:33::98' }), /使用了 IPv6/);
    assert.ok(message.includes('设置 → 常规 → 协议栈'), message);
  });

  await backend.dispose();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter(item => !item.ok).length;
  console.log(failed ? 'IP_STACK_RESULTS failed=' + failed : 'IP_STACK_RESULTS failed=0');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('IP_STACK_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
