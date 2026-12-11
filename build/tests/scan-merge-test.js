'use strict';
/* MAC subnet scan orchestration: strategy/source-IP plumbing, ARP+ICMP result
   parsing, and merging the system neighbour cache without accepting stale or
   incomplete entries. Uses a stubbed bridge so it runs off-Windows. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Backend } = require('../../netdeck/desktop/real/backend.js');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}

const RAW = {
  time: new Date().toISOString(),
  adapters: [{
    id: 'eth0', guid: '{11111111-2222-3333-4444-555555555555}', ifIndex: 7,
    short: 'eth0', name: 'Lab NIC', type: '以太网',
    ip: '192.168.82.37', mask: '255.255.255.128', gateway: '192.168.82.126',
    dns: '—', mac: 'AA-BB-CC-DD-EE-01', originalMac: 'AA-BB-CC-DD-EE-01',
    ipv6: '—', dhcp: false, speed: '1 Gbps', mtu: 1500, state: 'up',
    ipv4: [{ ip: '192.168.82.37', mask: '255.255.255.128', prefixLength: 25, kind: '静态', primary: true }]
  }],
  bindings: [],
  routes: [],
  neighbors: [
    { ip: '192.168.82.5', mac: 'AA:BB:CC:00:00:05', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Reachable', age: '2s' },
    { ip: '192.168.82.6', mac: 'AA:BB:CC:00:00:06', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Unreachable', age: '9s' },
    { ip: '192.168.82.7', mac: '—', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Stale', age: '20s' },
    { ip: '192.168.82.200', mac: 'AA:BB:CC:00:00:C8', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Reachable', age: '1s' }
  ],
  ports: [],
  counters: null,
  system: { hostname: 'lab', user: 'tester', os: 'Windows 11', platform: 'win32', admin: true, npcap: true }
};

function makeBackend(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-scan-'));
  const backend = new Backend({ userData: dir, psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.base = backend.normalizeSnapshot(RAW);
  backend.liveSnapshotAt = Date.now();
  const calls = [];
  backend.system = {
    request: async (method, params, options) => {
      calls.push({ method, params, options });
      if (script && script[method]) return script[method](params, calls.filter(c => c.method === method).length - 1, options);
      if (method === 'scanSubnet') {
        return [
          '192.168.82.10|AA:BB:CC:00:00:10',
          { ip: '192.168.82.11', mac: 'AA:BB:CC:00:00:11' },
          '192.168.82.12|'
        ];
      }
      if (method === 'resolveHosts') {
        return [{ ip: '192.168.82.10', host: 'lab-switch-10', group: 'LAB', user: 'admin' }];
      }
      if (method === 'snapshot') return JSON.parse(JSON.stringify(RAW));
      throw new Error('unexpected method ' + method);
    },
    close() { }
  };
  backend.tmpDir = dir;
  return { backend, calls };
}

(async () => {
  const { backend, calls } = makeBackend();

  const out = await backend.macScanRun({
    start: '192.168.82.1',
    end: '192.168.82.126',
    strategy: 'arp-icmp',
    adapterId: 'eth0'
  });
  const scan = calls.find(c => c.method === 'scanSubnet') || {};
  record('扫描把所选网卡地址作为 ARP 源地址', scan.params && scan.params.sourceIp === '192.168.82.37',
    JSON.stringify(scan.params));
  record('扫描策略传递到系统桥接', scan.params && scan.params.strategy === 'arp-icmp', String(scan.params && scan.params.strategy));
  record('扫描结果为去重后的主机列表', out && out.found === 4 && out.results.length === 4,
    'found=' + (out && out.found) + ' rows=' + (out && out.results.length));
  record('结果按 IPv4 数值顺序排列',
    out.results.map(r => r.ip).join(',') === '192.168.82.5,192.168.82.10,192.168.82.11,192.168.82.12',
    out.results.map(r => r.ip).join(','));
  record('ARP 探测主机解析出主机名与工作组',
    out.results.find(r => r.ip === '192.168.82.10').host === 'lab-switch-10' &&
    out.results.find(r => r.ip === '192.168.82.10').group === 'LAB',
    JSON.stringify(out.results.find(r => r.ip === '192.168.82.10')));
  record('邻居表补充同网段有效主机', out.results.some(r => r.ip === '192.168.82.5' && /^AA:BB/.test(r.mac)),
    JSON.stringify(out.results.find(r => r.ip === '192.168.82.5')));
  record('跳过 Unreachable / 无效 MAC / 范围外邻居',
    !out.results.some(r => ['192.168.82.6', '192.168.82.7', '192.168.82.200'].indexOf(r.ip) !== -1),
    out.results.map(r => r.ip).join(','));
  record('MAC 统一为冒号大写格式（ICMP 主机可为 —）',
    out.results.every(r => r.mac === '—' || /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(r.mac)),
    out.results.map(r => r.mac).join(','));
  record('ICMP 响应但无 MAC 的主机仍被保留',
    out.results.some(r => r.ip === '192.168.82.12' && r.mac === '—'),
    JSON.stringify(out.results.find(r => r.ip === '192.168.82.12')));

  const arpOnly = await backend.macScanRun({ start: '192.168.82.1', end: '192.168.82.4', strategy: 'arp', adapterId: 'eth0' });
  record('仅 ARP 策略仍可执行并返回结果', arpOnly && Array.isArray(arpOnly.results), 'found=' + (arpOnly && arpOnly.found));

  await backend.dispose();
  fs.rmSync(backend.tmpDir, { recursive: true, force: true });

  /* ------------------------------------------------- 厂商列（IEEE 全量表） */
  const oui = require('../../netdeck/desktop/real/oui');
  record('厂商表为 IEEE OUI/MA-L 全量注册表', oui.ouiInfo().entries > 30000 && !oui.ouiInfo().error,
    JSON.stringify(oui.ouiInfo()));
  const { backend: vendorBackend } = makeBackend({
    scanSubnet: () => [
      '192.168.82.20|D0:17:C2:97:D3:02',
      '192.168.82.21|00:0C:29:0C:E3:00',
      '192.168.82.22|02:00:00:00:00:01',
      '192.168.82.23|01:00:5E:00:00:01',
      '192.168.82.24|A0:BB:CC:00:00:01'
    ],
    resolveHosts: () => []
  });
  const vendorOut = await vendorBackend.macScanRun({ start: '192.168.82.1', end: '192.168.82.126', strategy: 'arp', adapterId: 'eth0' });
  const vendorRow = ip => (vendorOut.results.find(row => row.ip === ip) || {}).vendor;
  record('扫描结果按 IEEE 注册前缀显示厂商',
    vendorRow('192.168.82.20') === 'ASUSTek COMPUTER INC.' && vendorRow('192.168.82.21') === 'VMware, Inc.',
    vendorRow('192.168.82.20') + ' / ' + vendorRow('192.168.82.21'));
  record('本机自填 MAC 标为本地管理地址而不是猜厂商',
    vendorRow('192.168.82.22') === '本地管理地址', vendorRow('192.168.82.22'));
  record('组播地址不查厂商表', vendorRow('192.168.82.23') === '组播 / 广播', vendorRow('192.168.82.23'));
  record('全球唯一但未注册的前缀显示未收录', vendorRow('192.168.82.24') === '未收录', vendorRow('192.168.82.24'));
  await vendorBackend.dispose();

  /* --------------------------------------------- 名称解析：分批与故障隔离 */
  const manyHosts = Array.from({ length: 70 }, (_, i) => '192.168.82.' + (i + 10) + '|AA:BB:CC:00:00:0' + ((i % 9) + 1));
  const resolveCalls = [];
  const { backend: chunkBackend } = makeBackend({
    scanSubnet: () => manyHosts,
    resolveHosts: (params, index, options) => {
      resolveCalls.push({ params, options });
      if (index === 1) throw new Error('系统操作超时（resolveHosts）');
      return params.ips.map(ip => ({ ip, host: 'host-' + ip.split('.')[3], group: 'LAB', user: '' }));
    }
  });
  const progressSeen = [];
  const emit = chunkBackend.emitEvent.bind(chunkBackend);
  chunkBackend.emitEvent = (name, payload) => {
    if (payload && payload.macScan) progressSeen.push(payload.macScan.progress);
    emit(name, payload);
  };
  const chunkOut = await chunkBackend.macScanRun({ start: '192.168.82.1', end: '192.168.82.126', strategy: 'arp', adapterId: 'eth0' });
  record('名称解析按 64 台一批分次请求桥接',
    resolveCalls.length === 2 && resolveCalls[0].params.ips.length === 64 && resolveCalls[1].params.ips.length === 7,
    resolveCalls.map(call => call.params.ips.length).join('+'));
  record('每批解析自带桥接超时与收包预算',
    resolveCalls.every(call => Number(call.options.timeout) === 9000 && Number(call.params.budgetMs) > 0 &&
      Number(call.params.budgetMs) < Number(call.options.timeout)),
    JSON.stringify(resolveCalls.map(call => ({ timeout: call.options.timeout, budget: call.params.budgetMs }))));
  record('一批解析失败不影响另一批已解析的主机名',
    (chunkOut.results.find(row => row.ip === '192.168.82.10') || {}).host === 'host-10' &&
    (chunkOut.results.find(row => row.ip === '192.168.82.79') || {}).host === '—',
    JSON.stringify([(chunkOut.results.find(row => row.ip === '192.168.82.10') || {}).host,
      (chunkOut.results.find(row => row.ip === '192.168.82.79') || {}).host]));
  record('部分成功时界面不报解析错误但如实计数',
    chunkBackend.macScan.hosts === 64 && chunkBackend.macScan.hostError === '',
    'hosts=' + chunkBackend.macScan.hosts + ' error=' + chunkBackend.macScan.hostError);
  record('扫描进度只前进不倒退',
    progressSeen.every((value, i) => i === 0 || value >= progressSeen[i - 1]) &&
    progressSeen[progressSeen.length - 1] === 100,
    progressSeen.join(','));
  await chunkBackend.dispose();

  const { backend: deadBackend } = makeBackend({
    scanSubnet: () => manyHosts.slice(0, 8),
    resolveHosts: () => { throw new Error('系统桥接进程已退出'); }
  });
  const deadOut = await deadBackend.macScanRun({ start: '192.168.82.1', end: '192.168.82.126', strategy: 'arp', adapterId: 'eth0' });
  record('名称解析整体失败时仍返回主机并说明原因',
    deadOut.found > 0 && deadBackend.macScan.hosts === 0 && /桥接/.test(deadBackend.macScan.hostError),
    'found=' + deadOut.found + ' error=' + deadBackend.macScan.hostError);
  await deadBackend.dispose();

  const failed = results.filter(r => !r.ok).length;
  console.log(failed ? 'SCAN_RESULTS failed=' + failed : 'SCAN_RESULTS failed=0');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('SCAN_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
