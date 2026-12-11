'use strict';
/* IPv6 end-to-end coverage across the real engine:
   · batch-ping target parsing and ping.exe / ping -6 arguments
   · service bind/target configuration and a real ::1 TCP listener
   · port-forward rules forwarding TCP and UDP over ::1
   · backend IPv6 address/route/DNS mutations
   · IPv6 counters merged into telemetry rows and the protocol split

   Address and route writes are exercised through a fake bridge (the Windows
   capability gate is stubbed); socket paths run against the local IPv6 stack. */
const assert = require('assert');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = require('node:path').resolve(__dirname, '../../netdeck');
const { expandTargets } = require(ROOT + '/desktop/real/targets.js');
const { buildArgs } = require(ROOT + '/desktop/real/batch-ping.js');
const { ServiceManager } = require(ROOT + '/desktop/real/services.js');
const { MappingManager } = require(ROOT + '/desktop/real/mappings.js');
const { TerminalManager } = require(ROOT + '/desktop/real/terminal.js');
const { Store } = require(ROOT + '/desktop/real/store.js');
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

function freeTcp6() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '::1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function bindUdp6(port) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp6');
    socket.once('error', reject);
    socket.bind(port || 0, '::1', () => resolve(socket));
  });
}
async function freeUdp6() {
  const socket = await bindUdp6(0);
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
async function waitFor(fn, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('等待超时');
}

(async () => {
  const dirs = [];
  const tempDir = prefix => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  await check('批量 Ping 接受 IPv6 字面量与方括号写法', () => {
    const out = expandTargets('2001:db8::1\n[fe80::1]\n2001:db8::/64\n::1');
    assert.deepStrictEqual(out.targets, ['2001:db8::1', 'fe80::1', '::1']);
    assert.deepStrictEqual(out.invalid, ['2001:db8::/64']);
    assert.ok(out.notes.some(note => note.includes('IPv6 网段不逐地址展开')), JSON.stringify(out.notes));
  });

  await check('批量 Ping 对 IPv6 目标追加 -6 并去掉方括号', () => {
    const args = buildArgs('[2001:db8::10]', 32, 1500);
    assert.ok(args.includes('-6'), args.join(' '));
    assert.strictEqual(args[args.length - 1], '2001:db8::10');
    const v4 = buildArgs('192.0.2.10', 32, 1500);
    assert.ok(!v4.includes('-6'), v4.join(' '));
  });

  await check('链路本地 IPv6 作用域后缀在参数与判族中保留', () => {
    const args = buildArgs('fe80::1%12', 32, 1500, '[fe80::2%12]');
    assert.ok(args.includes('-6'), args.join(' '));
    /* Windows 用 -S，类 Unix 用 -I，两者都必须原样携带作用域后缀。 */
    assert.ok(args.includes('-S') || args.includes('-I'), args.join(' '));
    assert.ok(args.includes('fe80::2%12'), args.join(' '));
    assert.strictEqual(require(ROOT + '/desktop/real/batch-ping.js').addressFamily('fe80::2%12'), 6);
  });

  const store = new Store(tempDir('ipop-v6-store-'));
  const services = new ServiceManager({ dataDir: tempDir('ipop-v6-svc-'), store, logDir: tempDir('ipop-v6-log-') });

  await check('服务绑定与目标地址接受 IPv6', () => {
    const tcp = services.setConfig('tcp', { bind: '::' });
    assert.strictEqual(tcp.bind, '::');
    const client = services.setConfig('udp-client', { bind: '::1', target: '2001:db8::10' });
    assert.strictEqual(client.bind, '::1');
    assert.strictEqual(client.target, '2001:db8::10');
  });

  await check('非法 IPv6 绑定地址被拒绝而不是退化为 0.0.0.0', () => {
    assert.throws(() => services.setConfig('tcp', { bind: '2001:zz::1' }), /绑定地址必须是合法的 IPv4 或 IPv6 地址/);
    assert.throws(() => services.setConfig('tcp-client', { target: 'bad host!' }), /目标地址只能是主机名、IPv4 或 IPv6 地址/);
  });

  await check('TCP 服务端可在 ::1 监听并回显', async () => {
    const port = await freeTcp6();
    services.setConfig('tcp', { bind: '::1', port, echo: true });
    await services.start('tcp');
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '::1', port }, () => socket.write('ipv6-echo'));
      let buffered = '';
      socket.setTimeout(3000);
      socket.on('data', chunk => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('ipv6-echo')) { socket.destroy(); resolve(buffered); }
      });
      socket.on('timeout', () => { socket.destroy(); reject(new Error('IPv6 回显超时')); });
      socket.on('error', reject);
    });
    assert.ok(reply.includes('ipv6-echo'), reply);
    await services.stop('tcp');
  });

  const mappings = new MappingManager({ store });
  const terminals = new TerminalManager({ store, dataDir: tempDir('ipop-v6-term-'), psDir: '/tmp' });

  await check('端口映射接受 IPv6 本机/目标地址', () => {
    const rule = mappings.normalize({ proto: 'TCP', localIp: '::1', localPort: 18080, targetIp: '2001:db8::20', targetPort: 8080 }, false);
    assert.strictEqual(rule.localIp, '::1');
    assert.strictEqual(rule.targetIp, '2001:db8::20');
    assert.deepStrictEqual(mappings.normalize({ proto: 'TCP', localIp: '::1', localPort: 18081, targetIp: '[::1]', targetPort: 8080 }, false).targetIp, '::1');
    assert.throws(() => mappings.normalize({ proto: 'TCP', localPort: 1, targetIp: 'nope!' }, false), /IPv4 或 IPv6/);
  });

  await check('TCP 映射通过 ::1 端到端转发', async () => {
    const targetPort = await freeTcp6();
    const target = net.createServer(socket => {
      socket.on('data', chunk => socket.write(chunk));
    });
    await new Promise((resolve, reject) => {
      target.once('error', reject);
      target.listen(targetPort, '::1', resolve);
    });
    const localPort = await freeTcp6();
    const rule = await mappings.create({
      name: 'v6 tcp', proto: 'TCP', localIp: '::1', localPort, targetIp: '::1', targetPort
    });
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '::1', port: localPort }, () => socket.write('mapped-v6'));
      let buffered = '';
      socket.setTimeout(4000);
      socket.on('data', chunk => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('mapped-v6')) { socket.destroy(); resolve(buffered); }
      });
      socket.on('timeout', () => { socket.destroy(); reject(new Error('IPv6 映射回显超时')); });
      socket.on('error', reject);
    });
    assert.ok(reply.includes('mapped-v6'), reply);
    assert.ok(rule.status === 'running', JSON.stringify(rule));
    await mappings.remove(rule.id);
    await new Promise(resolve => target.close(resolve));
  });

  await check('UDP 映射通过 ::1 端到端转发', async () => {
    const echo = await bindUdp6(0);
    const targetPort = echo.address().port;
    echo.on('message', (message, rinfo) => echo.send(message, rinfo.port, rinfo.address));
    const localPort = await freeUdp6();
    const rule = await mappings.create({
      name: 'v6 udp', proto: 'UDP', localIp: '::1', localPort, targetIp: '::1', targetPort
    });
    const client = dgram.createSocket('udp6');
    await new Promise((resolve, reject) => {
      client.once('message', message => {
        try {
          assert.strictEqual(message.toString('utf8'), 'udp-v6');
          resolve();
        } catch (err) { reject(err); }
      });
      client.once('error', reject);
      client.send(Buffer.from('udp-v6'), localPort, '::1');
      setTimeout(() => reject(new Error('IPv6 UDP 映射超时')), 4000).unref();
    });
    client.close();
    await mappings.remove(rule.id);
    echo.close();
  });

  await check('终端 FTP 会话在 IPv6 上使用 EPSV 下载文件', async () => {
    const ftpRoot = tempDir('ipop-v6-ftp-');
    fs.writeFileSync(path.join(ftpRoot, 'hello-ipv6.txt'), 'ipv6-ftp-data');
    const port = await freeTcp6();
    services.setConfig('ftp', {
      bind: '::1', port, root: ftpRoot, anonymous: false, perUserDir: false,
      users: [{ id: 'ftp-v6', name: 'v6user', password: 'v6pass', dir: '', rights: { get: true, put: false, del: false, rename: false } }]
    });
    await services.start('ftp');
    let sessionId = '';
    try {
      const created = await terminals.create({
        type: 'FTP', host: '::1', port, user: 'v6user', password: 'v6pass', autoLogin: true
      });
      sessionId = created.id;
      const linesOf = () => terminals.get(sessionId).lines.map(line => String(line && line.t || ''));
      await waitFor(() => linesOf().find(text => text.includes('FTP 登录成功')), 6000);
      terminals.write(sessionId, 'RETR hello-ipv6.txt');
      const done = await waitFor(() => linesOf().find(text => text.includes('下载完成')), 6000);
      assert.ok(/hello-ipv6\.txt/.test(done), done);
    } finally {
      if (sessionId) await terminals.close(sessionId).catch(() => { });
      await services.stop('ftp');
    }
  });

  await check('映射按 IPv6 地址判重', async () => {
    const first = await mappings.create({ proto: 'TCP', localIp: '::1', localPort: 18081, targetIp: '2001:db8::30', targetPort: 3000, enabled: false });
    const duplicate = await mappings.create({ proto: 'TCP', localIp: '::1', localPort: 18081, targetIp: '2001:db8::31', targetPort: 3001, enabled: false })
      .then(() => null, err => err.message);
    assert.ok(/已被映射/.test(String(duplicate)), String(duplicate));
    await mappings.remove(first.id);
  });

  /* ------------------------------------------------------------ backend */
  const adapter = {
    id: 'eth-v6', guid: '{ETH-V6}', ifIndex: 12, short: 'eth-v6', name: 'IPv6 NIC', type: '以太网',
    ip: '10.0.6.37', mask: '255.255.255.0', gateway: '10.0.6.1', gateways: [{ gateway: '10.0.6.1', metric: 25 }],
    dns: '10.0.0.53, 2001:4860:4860::8888', dnsServers: ['10.0.0.53', '2001:4860:4860::8888'], mac: 'AA-BB-CC-DD-00-0C',
    ipv6: '2001:db8::37',
    ipv6List: [
      { ip: '2001:db8::37', mask: '/64', prefixLength: 64, kind: '静态', scope: '全局', primary: true },
      { ip: 'fe80::37', mask: '/64', prefixLength: 64, kind: '系统', scope: '链路本地', primary: false },
      { ip: 'fe80::37%12', mask: '/64', prefixLength: 64, kind: '系统', scope: '链路本地', primary: false }
    ],
    ipv6Gateway: 'fe80::1', ipv6Gateways: [{ gateway: 'fe80::1', metric: 0 }],
    speed: '1 Gbps', mtu: 1500, state: 'up', dhcp: false,
    ipv4: [{ ip: '10.0.6.37', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: true }],
    rxBytes: 1000, txBytes: 2000
  };
  const RAW = {
    time: new Date().toISOString(),
    adapters: [adapter],
    bindings: [
      { id: 'eth-v6', ip: '10.0.6.37', mask: '255.255.255.0', prefixLength: 24, family: 4, adapterId: 'eth-v6', ifIndex: 12, kind: '静态', primary: true, active: true },
      { id: 'eth-v6', ip: '2001:db8::37', mask: '/64', prefixLength: 64, family: 6, adapterId: 'eth-v6', ifIndex: 12, kind: '静态', primary: true, active: true },
      { id: 'eth-v6', ip: 'fe80::37', mask: '/64', prefixLength: 64, family: 6, adapterId: 'eth-v6', ifIndex: 12, kind: '系统', primary: false, active: true }
    ],
    routes: [
      { id: 'r4-default', dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, family: 4, gateway: '10.0.6.1', iface: 'eth-v6', ifIndex: 12, metric: 25, type: '默认', state: 'up' },
      { id: 'r6-default', dest: '::', mask: '::', prefixLength: 0, family: 6, gateway: 'fe80::1', iface: 'eth-v6', ifIndex: 12, metric: 0, type: '默认', state: 'up' }
    ],
    neighbors: [{ ip: 'fe80::2', mac: 'AA-BB-CC-DD-00-02', family: 6, type: '动态', iface: 'eth-v6', ifIndex: 12 }],
    ports: [],
    counters: null,
    system: { hostname: 'v6', user: 'u', os: 'Windows 11', platform: 'win32', admin: true, npcap: false }
  };

  const backendDir = tempDir('ipop-v6-backend-');
  const backend = new Backend({ userData: backendDir, psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.base = backend.normalizeSnapshot(RAW);
  backend.assertWindowsCapability = () => { };
  /* 界面默认作用域是“仅 IPv4”，本套件专测 IPv6 路径，先把作用域放到双栈。 */
  backend.store.set('settings', { ...(backend.store.get('settings', {}) || {}), ipStack: 'dual' });
  const calls = [];
  backend.system = {
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'addBinding') return { context: 4242 };
      if (method === 'addRoute' || method === 'deleteRoute' || method === 'removeBinding') return { ok: true };
      if (method === 'applyConfig') {
        return {
          results: params.ops.map(op => ({ kind: op.kind, ok: true, data: { auto: op.auto, servers: op.servers || [] } })),
          adapter: JSON.parse(JSON.stringify(adapter))
        };
      }
      if (method === 'interface') return JSON.parse(JSON.stringify(adapter));
      if (method === 'snapshot') return JSON.parse(JSON.stringify(RAW));
      throw new Error('unexpected ' + method);
    },
    close() { }
  };

  await check('快照保留 IPv6 地址、网关、路由与邻居', () => {
    const a = backend.base.adapters[0];
    assert.strictEqual(a.ipv6List[0].ip, '2001:db8::37');
    assert.strictEqual(a.ipv6Gateways[0].gateway, 'fe80::1');
    assert.ok(a.dnsServers.includes('2001:4860:4860::8888'));
    assert.ok(backend.base.routes.some(r => r.family === 6 && r.dest === '::'));
    assert.strictEqual(backend.base.neighbors[0].family, 6);
    assert.ok(a.ipv6List.some(row => row.ip === 'fe80::37%12'),
      '链路本地作用域地址不应被过滤：' + JSON.stringify(a.ipv6List));
  });

  await check('IPv6 地址绑定携带前缀长度', async () => {
    calls.length = 0;
    const added = await backend.bindingAdd({ adapterId: 'eth-v6', ip: '2001:db8::40', prefixLength: 64 });
    const call = calls.find(c => c.method === 'addBinding');
    assert.ok(call && call.params.ifIndex === 12 && call.params.ip === '2001:db8::40' && call.params.prefixLength === 64, JSON.stringify(call && call.params));
    assert.strictEqual(added.family, 6);
    assert.strictEqual(added.prefixLength, 64);
    assert.strictEqual(added.context, 4242);
  });

  await check('重复 IPv6 地址与非法地址被拒绝', async () => {
    const duplicate = await backend.bindingAdd({ adapterId: 'eth-v6', ip: '2001:db8::37' }).then(() => null, err => err.message);
    const bad = await backend.bindingAdd({ adapterId: 'eth-v6', ip: '2001:db8::zz' }).then(() => null, err => err.message);
    assert.ok(/已存在/.test(String(duplicate)), String(duplicate));
    assert.ok(/地址格式无效/.test(String(bad)), String(bad));
  });

  await check('删除链路本地 IPv6 地址不需要主地址确认', async () => {
    calls.length = 0;
    const removed = await backend.bindingRemove({ adapterId: 'eth-v6', ip: 'fe80::37' });
    const call = calls.find(c => c.method === 'removeBinding');
    assert.ok(call && call.params.ifIndex === 12 && call.params.ip === 'fe80::37', JSON.stringify(call && call.params));
    assert.strictEqual(removed.ok, true);
    assert.ok(calls.filter(c => c.method === 'snapshot').length === 0, calls.map(c => c.method).join(','));
  });

  await check('IPv6 主地址删除按桥接口径要求显式确认', async () => {
    const refused = await backend.bindingRemove({ adapterId: 'eth-v6', ip: '2001:db8::37' })
      .then(() => null, err => err.message);
    assert.ok(/主地址/.test(String(refused)), String(refused));
    calls.length = 0;
    const forced = await backend.bindingRemove({ adapterId: 'eth-v6', ip: '2001:db8::37', force: true });
    const call = calls.find(c => c.method === 'removeBinding');
    assert.strictEqual(forced.ok, true);
    assert.ok(call && call.params.ip === '2001:db8::37', JSON.stringify(call && call.params));
  });

  await check('IPv6 路由写入前缀与网关', async () => {
    calls.length = 0;
    const route = await backend.routeAdd({
      dest: '2001:db8:2::', prefixLength: 64, gateway: 'fe80::1', adapterId: 'eth-v6', type: '静态', metric: 12
    });
    const call = calls.find(c => c.method === 'addRoute');
    assert.ok(call && call.params.family === 6 && call.params.prefixLength === 64 &&
      call.params.gateway === 'fe80::1' && call.params.ifIndex === 12 && call.params.metric === 12, JSON.stringify(call && call.params));
    assert.strictEqual(route.family, 6);
  });

  await check('IPv6 路由拒绝越界前缀与 IPv4 网关', async () => {
    const badPrefix = await backend.routeAdd({ dest: '2001:db8::', prefixLength: 200, gateway: 'fe80::1', adapterId: 'eth-v6' })
      .then(() => null, err => err.message);
    const badGateway = await backend.routeAdd({ dest: '2001:db8::', prefixLength: 64, gateway: '10.0.6.1', adapterId: 'eth-v6' })
      .then(() => null, err => err.message);
    assert.ok(/0-128/.test(String(badPrefix)), String(badPrefix));
    assert.ok(/IPv6 网关/.test(String(badGateway)), String(badGateway));
  });

  await check('删除 IPv6 默认路由需确认并传递 family', async () => {
    const noForce = await backend.routeRemove({ id: 'r6-default' }).then(() => null, err => err.message);
    assert.ok(/force/.test(String(noForce)), String(noForce));
    calls.length = 0;
    await backend.routeRemove({ id: 'r6-default', force: true });
    const call = calls.find(c => c.method === 'deleteRoute');
    assert.ok(call && call.params.family === 6 && call.params.prefixLength === 0 && call.params.gateway === 'fe80::1',
      JSON.stringify(call && call.params));
  });

  await check('DNS 支持 IPv4 与 IPv6 混合并拒绝非法值', async () => {
    calls.length = 0;
    const result = await backend.adapterSetDns({
      adapterId: 'eth-v6', auto: false, servers: ['2001:4860:4860::8888', '1.1.1.1']
    });
    const call = calls.find(c => c.method === 'applyConfig');
    assert.deepStrictEqual(result.servers, ['2001:4860:4860::8888', '1.1.1.1']);
    assert.ok(call && call.params.ops[0].servers.includes('2001:4860:4860::8888'), JSON.stringify(call && call.params));
    assert.ok(calls.length === 1 && !calls.some(c => c.method === 'snapshot'),
      'IPv6 DNS 写入应只有一次往返：' + calls.map(c => c.method).join(','));
    const bad = await backend.adapterSetDns({ adapterId: 'eth-v6', auto: false, servers: ['2001:db8::zz'] })
      .then(() => null, err => err.message);
    assert.ok(/无效/.test(String(bad)), String(bad));
  });

  await check('IPv6 计数器合并进统计行与协议占比', () => {
    const counters = {
      ip: { inReceives: 100, outRequests: 80, inHdrErrors: 1, inDiscards: 2, outDiscards: 0, inAddrErrors: 0 },
      ip6: { inReceives: 40, outRequests: 30, inHdrErrors: 2, inDiscards: 1, outDiscards: 1, inAddrErrors: 0 },
      tcp: { inSegs: 50, outSegs: 40, outRsts: 1 },
      tcp6: { inSegs: 10, outSegs: 8, outRsts: 1 },
      udp: { inDatagrams: 20, outDatagrams: 10, inErrors: 0 },
      udp6: { inDatagrams: 5, outDatagrams: 4, inErrors: 0 },
      icmp: { inMsgs: 2, outMsgs: 2 },
      icmp6: { inMsgs: 3, outMsgs: 3 }
    };
    backend.recomputeCounters(false, counters, Date.now());
    const rx = backend.counterRows.find(row => row.name === '接收报文');
    const tx = backend.counterRows.find(row => row.name === '发送报文');
    assert.strictEqual(rx.value, 140);
    assert.strictEqual(tx.value, 110);
    const v6 = backend.protocolStats.find(row => row.name === 'IPv6');
    assert.ok(v6, JSON.stringify(backend.protocolStats.map(row => row.name)));
    assert.strictEqual(v6.rx, 40);
    assert.strictEqual(v6.tx, 30);
    const tcp = backend.protocolStats.find(row => row.name === 'TCP');
    assert.strictEqual(tcp.rx, 60);
    /* IPv6 各协议族要各自成流：清零或复位不能跨地址族串账。 */
    const streams = backend.ledger.streams;
    ['c:ip6:inReceives', 'c:ip6:outRequests', 'c:tcp6:inSegs', 'c:udp6:inDatagrams', 'c:icmp6:inMsgs']
      .forEach(key => assert.ok(streams[key], '缺少计数器流 ' + key));
    assert.strictEqual(streams['c:ip6:inReceives'].last, 40);
    backend.persistLedger();
    const saved = backend.store.get('trafficLedger', {});
    assert.ok(saved.streams && saved.streams['c:ip6:inReceives'], JSON.stringify(saved.streams && Object.keys(saved.streams)));
  });

  await check('清理 IPv6 邻居地址族标记', () => {
    const neighbor = backend.base.neighbors.find(item => item.ip === 'fe80::2');
    assert.ok(neighbor && neighbor.family === 6);
  });

  await backend.dispose();
  await services.stopAll();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter(r => !r.ok).length;
  console.log(failed ? 'IPV6_RESULTS failed=' + failed : 'IPV6_RESULTS failed=0');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('IPV6_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
