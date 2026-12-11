'use strict';
/* Backend mutation payloads: what each UI action sends and how many bridge
   round trips it costs. The write path is now one single-transaction
   applyConfig call that also returns the affected interface, so every
   assertion here pairs the payload with the number of calls it took.
   The Windows-only capability gate is stubbed and the bridge is a small live
   model, so this checks our orchestration, not iphlpapi behaviour. */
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

const adapter = (id, ifIndex, ip, mask) => ({
  id, guid: '{' + id + '}', ifIndex, short: id, name: id + ' NIC', type: '以太网',
  ip, mask, gateway: '10.0.0.1', dns: '—', mac: 'AA-BB-CC-DD-EE-' + ifIndex.toString().padStart(2, '0'),
  originalMac: 'AA-BB-CC-DD-EE-' + ifIndex.toString().padStart(2, '0'), ipv6: '—', dhcp: false,
  speed: '1 Gbps', mtu: 1500, state: 'up',
  ipv4: [{ ip, mask, prefixLength: 24, kind: '静态', primary: true }]
});

const ETH1 = adapter('eth1', 9, '10.0.1.37', '255.255.255.0');
ETH1.ipv4.push({ ip: '10.0.1.38', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: false });
ETH1.dnsServers = ['10.0.0.53'];
ETH1.gateways = [{ gateway: '10.0.1.1', metric: 25 }];

const RAW = {
  time: new Date().toISOString(),
  adapters: [adapter('eth0', 7, '10.0.0.37', '255.255.255.0'), ETH1],
  bindings: [{
    id: 'eth1', ip: '10.0.1.37', mask: '255.255.255.0', prefixLength: 24,
    adapterId: 'eth1', ifIndex: 9, adapter: 'eth1 NIC', adapterShort: 'eth1',
    kind: '静态', active: true, primary: true
  }, {
    id: 'eth1', ip: '10.0.1.38', mask: '255.255.255.0', prefixLength: 24,
    adapterId: 'eth1', ifIndex: 9, adapter: 'eth1 NIC', adapterShort: 'eth1',
    kind: '静态', active: true, primary: false
  }],
  routes: [{ id: 'r-default', dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, gateway: '10.0.0.1', iface: 'eth0', ifIndex: 7, metric: 25, type: '默认', state: 'up' }],
  neighbors: [], ports: [], counters: null,
  system: { hostname: 'm', user: 'u', os: 'Windows 11', platform: 'win32', admin: true, npcap: true }
};

const clone = value => JSON.parse(JSON.stringify(value));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-mut-'));
  const backend = new Backend({ userData: dir, psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.base = backend.normalizeSnapshot(RAW);
  backend.assertWindowsCapability = () => { };

  /* 快照拿不到开机时刻时，首帧采样会改用采样时刻兜底；同一进程早先登记的
     运行期地址仍必须被认作本次开机，否则一次后台核对后它们会集体失效。 */
  const markerBefore = backend.bootMarker();
  backend.syncBootIdentity({}, Date.now());
  const markerAfter = backend.bootMarker();
  record('缺少系统开机时刻时已登记绑定身份仍然有效',
    backend.bootMarkersMatch({ boot: markerBefore }) && backend.bootMarkersMatch({ boot: markerAfter }),
    JSON.stringify({ before: markerBefore, after: markerAfter }));

  /* A live model rather than a canned reply: writes mutate the row the bridge
     hands back, so an incremental read after a write must show the change. */
  const LIVE = clone(RAW);
  const liveAdapter = ifIndex => LIVE.adapters.find(item => Number(item.ifIndex) === Number(ifIndex));
  const PORT_ROWS = [
    { id: '1', proto: 'TCP', local: '0.0.0.0:445', remote: '*:*', state: 'Listen', pid: 4, process: 'System' },
    { id: '2', proto: 'TCP', local: '10.0.1.37:53128', remote: '10.0.0.1:443', state: 'Established', pid: 900, process: 'browser.exe' }
  ];

  const calls = [];
  let totalCalls = 0;
  const methods = () => calls.map(c => c.method).join(',');
  const of = method => calls.filter(c => c.method === method);
  const writeCalls = [];
  backend.system = {
    request: async (method, params) => {
      calls.push({ method, params });
      totalCalls += 1;
      if (method === 'addBindings') {
        const items = Array.isArray(params.entries)
          ? params.entries
          : params.ips.map(ip => ({ ip, mask: params.mask }));
        const row = liveAdapter(params.ifIndex);
        if (row) {
          for (const item of items) {
            row.ipv4.push({ ip: item.ip, mask: item.mask, prefixLength: 24, kind: '静态', primary: false });
          }
        }
        /* 持久写入没有 NTE 句柄，桥接现在一律回报 context 0。 */
        return { added: items.map(item => ({ ip: item.ip, mask: item.mask, context: 0 })), failed: [] };
      }
      if (method === 'addRoute' || method === 'deleteRoute') return { ok: true, removed: true };
      if (method === 'removeBinding') {
        const row = liveAdapter(params.ifIndex);
        if (row) row.ipv4 = row.ipv4.filter(entry => entry.ip !== params.ip);
        return { ok: true, removed: true };
      }
      if (method === 'ports') return clone(PORT_ROWS);
      /* 单串口时 PowerShell 5.1 会把数组解包成对象，这里就按解包后的形态返回。 */
      if (method === 'serial.list') return { name: 'COM3', description: 'USB-SERIAL CH340' };
      if (method === 'interface') {
        const row = liveAdapter(params.ifIndex);
        return row ? clone(row) : null;
      }
      if (method === 'applyConfig') {
        const row = liveAdapter(params.ifIndex);
        if (!row) throw new Error('找不到网卡索引 ' + params.ifIndex);
        writeCalls.push(clone(params));
        const results2 = params.ops.map(op => {
          switch (op.kind) {
            case 'static':
              row.ipv4 = op.entries.map((entry, i) => ({
                ip: entry.ip, mask: entry.mask, prefixLength: 24, kind: '静态', primary: i === 0
              }));
              row.ip = row.ipv4[0].ip;
              row.mask = row.ipv4[0].mask;
              row.gateways = clone(op.gateways || []);
              row.dhcp = false;
              return { kind: 'static', ok: true, data: { changed: true, code: 0, gatewayCode: 0, rebootRequired: false } };
            case 'dhcp':
              row.dhcp = true;
              return { kind: 'dhcp', ok: true, data: { mode: 'dhcp', code: 0, rebootRequired: false } };
            case 'dns':
              row.dnsAuto = op.auto;
              row.dnsServers = op.auto ? [] : clone(op.servers);
              row.dns = row.dnsServers.join(', ') || '—';
              return { kind: 'dns', ok: true, data: { auto: op.auto, servers: clone(row.dnsServers) } };
            case 'wins':
              row.winsServers = [op.primary, op.secondary].filter(Boolean);
              return { kind: 'wins', ok: true, data: { primary: op.primary, secondary: op.secondary } };
            case 'metric':
              row.metric = op.metric;
              return { kind: 'metric', ok: true, data: { metric: op.metric } };
            case 'netbios':
              row.netbiosValue = op.mode;
              return { kind: 'netbios', ok: true, data: { mode: op.mode } };
            case 'suffix':
              row.dnsSuffix = op.suffix;
              return { kind: 'suffix', ok: true, data: { suffix: op.suffix } };
            case 'restore': {
              const existing = new Set((row.ipv4 || []).map(entry => entry.ip));
              const added = [];
              const skipped = [];
              op.entries.forEach((entry, i) => {
                if (existing.has(entry.ip)) { skipped.push(entry.ip); return; }
                added.push({ ip: entry.ip, mask: entry.mask, context: 710 + i });
              });
              return { kind: 'restore', ok: true, data: { added, failed: [], skipped } };
            }
            default:
              throw new Error('unexpected op kind ' + op.kind);
          }
        });
        /* 守卫字段的口径与桥接一致：只有会重绑接口的写入才登记受保护地址，
           补回后一律是持久配置，没有 NTE 句柄，行号回 0。 */
        const guarded = params.ops.some(op => op &&
          (op.kind === 'static' || op.kind === 'dhcp' || op.kind === 'restore'));
        const restoreOp = params.ops.find(op => op && op.kind === 'restore');
        const managed = restoreOp ? restoreOp.entries : [];
        return {
          results: results2,
          adapter: clone(row),
          restoredBindings: guarded ? managed.map(entry => entry.ip) : [],
          reboundContexts: guarded ? managed.map(entry => ({ ip: entry.ip, context: 0 })) : [],
          /* 10.0.9.99 是给“补不回来”这条分支保留的触发值，真实桥接在没有句柄可补时
             会带上同样的说明文字，界面要能把它显示出来。 */
          bindingNote: guarded && row.ipv4.some(entry => entry.ip === '10.0.9.99')
            ? '有 1 个运行期绑定地址在接口重绑后未能自动补回，请重新绑定' : ''
        };
      }
      if (method === 'snapshot') return clone(LIVE);
      throw new Error('unexpected ' + method);
    },
    close() { }
  };

  const range = await backend.bindingAddRange({
    adapterId: 'eth1', start: '10.0.1.10', end: '10.0.1.16', step: 2, mask: '255.255.255.0'
  });
  const addBindings = calls.find(c => c.method === 'addBindings');
  record('多地址绑定按步长展开并跳过已存在地址',
    range.total === 4 && range.added.length === 4 && range.skipped.length === 0,
    JSON.stringify({ total: range.total, added: range.added, skipped: range.skipped }));
  record('多地址绑定写入所选网卡与掩码',
    addBindings && addBindings.params.ifIndex === 9 && addBindings.params.mask === '255.255.255.0' &&
    addBindings.params.ips.join(',') === '10.0.1.10,10.0.1.12,10.0.1.14,10.0.1.16',
    JSON.stringify(addBindings && addBindings.params));

  calls.length = 0;
  const route = await backend.routeAdd({
    dest: '172.16.0.0', mask: '255.255.0.0', gateway: '10.0.1.1', adapterId: 'eth1', type: '静态', metric: 12
  });
  const addRoute = calls.find(c => c.method === 'addRoute');
  record('添加路由使用弹窗选择的接口',
    addRoute && addRoute.params.ifIndex === 9 && route.adapterId === 'eth1' && route.ifIndex === 9,
    JSON.stringify(addRoute && addRoute.params));
  record('添加路由保留网关与度量', addRoute && addRoute.params.gateway === '10.0.1.1' && addRoute.params.metric === 12,
    JSON.stringify(addRoute && addRoute.params));
  record('路由写入后仍回读整份路由表', of('snapshot').length === 1 && of('applyConfig').length === 0, methods());

  calls.length = 0;
  await backend.routeAdd({ dest: '192.168.50.0', mask: '255.255.255.0', gateway: '203.0.113.1', adapterId: 'eth1', type: '直连' });
  const direct = calls.find(c => c.method === 'addRoute');
  record('直连路由网关统一为在链路上', direct && direct.params.gateway === '在链路上', JSON.stringify(direct && direct.params));

  calls.length = 0;
  const noForce = await backend.routeRemove({ id: 'r-default' }).then(() => null, err => err.message);
  record('删除默认路由必须显式确认', /force|断开|默认路由/.test(String(noForce)), String(noForce));
  calls.length = 0;
  const removed = await backend.routeRemove({ id: 'r-default', force: true });
  const del = calls.find(c => c.method === 'deleteRoute');
  record('确认后按原接口删除默认路由', removed.id === 'r-default' && del && del.params.ifIndex === 7,
    JSON.stringify(del && del.params));

  calls.length = 0;
  const applied = await backend.bindingApply({
    adapterId: 'eth1',
    add: [
      { ip: '10.0.1.40', mask: '255.255.255.0' },
      { ip: '10.0.1.41', mask: '255.255.255.128' }
    ],
    remove: [{ ip: '10.0.1.38' }]
  });
  const addEntries = calls.find(c => c.method === 'addBindings');
  record('地址面板按逐条掩码提交新增',
    addEntries && addEntries.params.ifIndex === 9 && addEntries.params.entries.length === 2 &&
    addEntries.params.entries[1].mask === '255.255.255.128',
    JSON.stringify(addEntries && addEntries.params));
  const removeCall = calls.find(c => c.method === 'removeBinding');
  record('地址面板按所选网卡删除非主地址',
    applied.removed.includes('10.0.1.38') && applied.added.length === 2 && applied.changed === 3 &&
    removeCall && removeCall.params.ifIndex === 9 && removeCall.params.ip === '10.0.1.38',
    JSON.stringify({ result: applied, remove: removeCall && removeCall.params }));
  record('增删地址只回读受影响接口，不再付整份快照',
    of('snapshot').length === 0 && of('interface').length === 1 && of('interface')[0].params.ifIndex === 9,
    methods());
  const contexts = backend.store.get('bindingContexts', {});
  record('新增地址登记为持久配置',
    contexts['eth1|10.0.1.40'] && contexts['eth1|10.0.1.40'].persistent === true &&
    contexts['eth1|10.0.1.41'] && contexts['eth1|10.0.1.41'].persistent === true,
    JSON.stringify(contexts));
  record('持久登记不依赖本次开机身份',
    backend.bindingContextActive({ persistent: true, boot: 'stale-boot' }) === true &&
    backend.bindingContextActive({ boot: 'stale-boot' }) === false,
    '');

  const partial = await backend.bindingApply({
    adapterId: 'eth1',
    add: [{ ip: '10.0.1.37', mask: '255.255.255.0' }, { ip: '10.0.1.42', mask: '255.255.0.0' }],
    remove: [{ ip: '10.0.1.37' }]
  });
  record('重复新增与删除主地址按项返回失败',
    partial.failed.length === 1 && partial.removeFailed.length === 1 && partial.added.length === 1,
    JSON.stringify(partial));

  /* 旧版本 AddIPAddress 写入的运行期地址没有 persistent 标记，只认本次开机身份；
     改主地址/切 DHCP 时它们仍要走 restore 项补回（补回后转为持久配置）。 */
  const legacyContexts = backend.store.get('bindingContexts', {});
  legacyContexts['eth1|10.0.1.60'] = {
    context: 500, boot: backend.bootMarker(), ifIndex: 9, adapterId: 'eth1',
    guid: '{eth1}', ip: '10.0.1.60', mask: '255.255.255.0', at: new Date().toISOString()
  };
  backend.store.set('bindingContexts', legacyContexts);
  liveAdapter(9).ipv4.push({ ip: '10.0.1.60', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: false });

  /* --- 接口配置写入：一次事务、一次往返、零快照 --- */

  calls.length = 0;
  const manualDns = await backend.adapterSetDns({ adapterId: 'eth1', auto: false, servers: ['1.1.1.1', '8.8.8.8'] });
  const dnsWrite = of('applyConfig')[0];
  record('手动 DNS 一次事务提交所选网卡',
    calls.length === 1 && manualDns.servers.length === 2 && dnsWrite.params.ifIndex === 9 &&
    dnsWrite.params.ops.length === 1 && dnsWrite.params.ops[0].kind === 'dns' &&
    dnsWrite.params.ops[0].auto === false && dnsWrite.params.ops[0].servers.join(',') === '1.1.1.1,8.8.8.8',
    JSON.stringify({ methods: methods(), ops: dnsWrite && dnsWrite.params.ops }));
  calls.length = 0;
  await backend.adapterSetDns({ adapterId: 'eth1', auto: true, servers: [] });
  const autoDns = of('applyConfig')[0].params.ops[0];
  record('自动 DNS 走重置路径', autoDns.auto === true && autoDns.servers.length === 0, JSON.stringify(autoDns));
  calls.length = 0;
  const badDns = await backend.adapterSetDns({ adapterId: 'eth1', auto: false, servers: ['999.1.1.1'] })
    .then(() => null, err => err.message);
  record('非法 DNS 在写入前被拒绝且不产生往返', /无效/.test(String(badDns)) && calls.length === 0,
    String(badDns) + ' calls=' + methods());

  calls.length = 0;
  await backend.adapterSetWins({ adapterId: 'eth1', primary: '10.0.0.2', secondary: '10.0.0.3' });
  const winsOp = of('applyConfig')[0].params.ops[0];
  record('WINS 主备服务器一次往返写入',
    calls.length === 1 && of('snapshot').length === 0 && winsOp.ifIndex === undefined &&
    winsOp.kind === 'wins' && winsOp.primary === '10.0.0.2' && winsOp.secondary === '10.0.0.3' &&
    of('applyConfig')[0].params.ifIndex === 9,
    JSON.stringify({ methods: methods(), op: winsOp }));
  const winsBad = await backend.adapterSetWins({ adapterId: 'eth1', primary: '', secondary: '10.0.0.3' })
    .then(() => null, err => err.message);
  record('备用 WINS 需先填主服务器', /主 WINS/.test(String(winsBad)), String(winsBad));

  calls.length = 0;
  await backend.adapterSetMetric({ adapterId: 'eth1', metric: 7 });
  const metricOp = of('applyConfig')[0].params.ops[0];
  record('接口跃点一次往返写入所选网卡',
    calls.length === 1 && metricOp.kind === 'metric' && metricOp.metric === 7,
    JSON.stringify({ methods: methods(), op: metricOp }));
  const metricBad = await backend.adapterSetMetric({ adapterId: 'eth1', metric: 0 })
    .then(() => null, err => err.message);
  record('接口跃点拒绝越界值', /1 到 9999/.test(String(metricBad)), String(metricBad));

  calls.length = 0;
  await backend.adapterSetNetbios({ adapterId: 'eth1', mode: 2 });
  const netbiosOp = of('applyConfig')[0].params.ops[0];
  record('NetBIOS 模式传递 0/1/2 且只一次往返',
    calls.length === 1 && netbiosOp.kind === 'netbios' && netbiosOp.mode === 2,
    JSON.stringify({ methods: methods(), op: netbiosOp }));

  calls.length = 0;
  await backend.adapterSetSuffix({ adapterId: 'eth1', suffix: 'corp.example.com' });
  const suffixOp = of('applyConfig')[0].params.ops[0];
  record('DNS 后缀写入连接特定后缀',
    calls.length === 1 && suffixOp.kind === 'suffix' && suffixOp.suffix === 'corp.example.com',
    JSON.stringify({ methods: methods(), op: suffixOp }));
  const suffixBad = await backend.adapterSetSuffix({ adapterId: 'eth1', suffix: 'bad suffix!' })
    .then(() => null, err => err.message);
  record('非法 DNS 后缀被拒绝', /只能包含/.test(String(suffixBad)), String(suffixBad));

  /* 写入响应里带回来的那一条接口视图必须原位替换缓存，界面立刻反映真实配置。 */
  const eth1View = () => backend.base.adapters.find(item => item.short === 'eth1');
  record('写入响应原位替换缓存视图',
    eth1View().dnsServers.join(',') === '' && eth1View().metric === 7 &&
    eth1View().netbiosValue === 2 && eth1View().dnsSuffix === 'corp.example.com' &&
    eth1View().winsServers.join(',') === '10.0.0.2,10.0.0.3',
    JSON.stringify({ dns: eth1View().dnsServers, metric: eth1View().metric, netbios: eth1View().netbiosValue, suffix: eth1View().dnsSuffix, wins: eth1View().winsServers }));

  calls.length = 0;
  const primary = await backend.adapterSetPrimary({ adapterId: 'eth1', ip: '10.0.1.50', mask: '255.255.255.0' });
  const primaryWrite = of('applyConfig')[0];
  const primaryOps = primaryWrite ? primaryWrite.params.ops : [];
  record('主地址修改一次往返提交全部改动',
    calls.length === 1 && of('snapshot').length === 0 && primaryOps.length === 2,
    JSON.stringify({ methods: methods(), ops: primaryOps.map(op => op.kind) }));
  record('主地址修改提交完整静态列表并保留网关',
    primaryWrite && primaryWrite.params.ifIndex === 9 && primaryOps[0].kind === 'static' &&
    primaryOps[0].entries.map(item => item.ip).join(',') === '10.0.1.50,10.0.1.10,10.0.1.12,10.0.1.14,10.0.1.16,10.0.1.40,10.0.1.41,10.0.1.42' &&
    primaryOps[0].gateways.length === 1 && primaryOps[0].gateways[0].gateway === '10.0.1.1',
    JSON.stringify(primaryOps[0] && primaryOps[0].entries));
  record('持久地址留在静态列表，旧版运行期地址随同一事务补回',
    primary.addresses === 8 && primaryOps[1].kind === 'restore' &&
    primaryOps[1].entries.map(item => item.ip).join(',') === '10.0.1.60' &&
    primary.restored.join(',') === '10.0.1.60' && primary.restoreFailed.length === 0,
    JSON.stringify({ restored: primary.restored, failed: primary.restoreFailed }));
  const rebounded = backend.store.get('bindingContexts', {});
  record('补回后的旧版地址转为持久配置',
    rebounded['eth1|10.0.1.60'] && rebounded['eth1|10.0.1.60'].persistent === true &&
    primary.bindingNote === '',
    JSON.stringify({ legacy: rebounded['eth1|10.0.1.60'], note: primary.bindingNote }));
  record('主地址写入后缓存视图显示新主地址',
    eth1View().ipv4.map(row => row.ip).join(',') === '10.0.1.50,10.0.1.10,10.0.1.12,10.0.1.14,10.0.1.16,10.0.1.40,10.0.1.41,10.0.1.42' &&
    backend.base.bindings.filter(row => row.adapterShort === 'eth1').map(row => row.ip).sort().join(',') ===
    '10.0.1.10,10.0.1.12,10.0.1.14,10.0.1.16,10.0.1.40,10.0.1.41,10.0.1.42,10.0.1.50',
    JSON.stringify({ ipv4: eth1View().ipv4, bindings: backend.base.bindings.filter(row => row.adapterShort === 'eth1').map(row => row.ip) }));

  calls.length = 0;
  const dhcp = await backend.adapterSetDhcp({ adapterId: 'eth1' });
  const dhcpOps = of('applyConfig')[0].params.ops;
  record('DHCP 切换与持久地址恢复合并在一次往返',
    calls.length === 1 && dhcpOps.length === 2 && dhcpOps[0].kind === 'dhcp' && dhcpOps[1].kind === 'restore' &&
    of('applyConfig')[0].params.ifIndex === 9 && dhcp.mode === 'dhcp' &&
    dhcpOps[1].entries.length === 8 && dhcp.restored.includes('10.0.1.40') && dhcp.restored.includes('10.0.1.60'),
    JSON.stringify({ methods: methods(), ops: dhcpOps.map(op => op.kind), result: dhcp }));

  calls.length = 0;
  const primaryNoForce = await backend.bindingRemove({ ip: '10.0.1.50', adapterId: 'eth1' })
    .then(() => null, err => err.message);
  record('删除主地址必须显式确认', /主地址/.test(String(primaryNoForce)), String(primaryNoForce));
  calls.length = 0;
  const primaryRemoved = await backend.bindingRemove({ ip: '10.0.1.50', adapterId: 'eth1', force: true });
  const primaryRemoveCall = calls.find(c => c.method === 'removeBinding');
  record('确认后主地址走系统删除',
    primaryRemoved.removed === true && primaryRemoveCall && primaryRemoveCall.params.ip === '10.0.1.50',
    JSON.stringify(primaryRemoveCall && primaryRemoveCall.params));

  /* --- 常驻缓存：重复枚举不再问桥接 --- */

  calls.length = 0;
  const portsA = await backend.portsRefresh();
  const portsB = await backend.portsRefresh();
  record('端口表二次读取命中常驻缓存',
    of('ports').length === 1 && portsA.length === 2 && portsB.length === 2 &&
    portsB[1].local === '10.0.1.37:53128',
    JSON.stringify({ methods: methods(), ports: portsB.length }));
  const forcedPorts = await backend.portsRefresh({ force: true });
  record('强制刷新穿透缓存重新读取端口表',
    of('ports').length === 2 && forcedPorts.length === 2, methods());
  const concurrent = await Promise.all([backend.portsRefresh(), backend.portsRefresh({ force: true }), backend.portsRefresh({ force: true })]);
  record('并发的强制刷新合并为同一次在途读取',
    of('ports').length === 3 && concurrent[1].length === 2 &&
    JSON.stringify(concurrent[1]) === JSON.stringify(concurrent[2]),
    JSON.stringify({ methods: methods(), rows: concurrent[1].length }));

  /* 串口枚举走引擎侧 TTL + 桥接侧描述缓存两层；界面“刷新串口”带 force 穿透。 */
  const serialA = await backend.serialPortsList();
  const serialB = await backend.serialPortsList();
  record('串口枚举二次读取命中常驻缓存',
    of('serial.list').length === 1 && serialA.ports.length === 1 &&
    JSON.stringify(serialA) === JSON.stringify(serialB),
    JSON.stringify({ methods: methods(), ports: serialA.ports }));
  const serialForced = await backend.serialPortsList({ force: true });
  record('刷新串口穿透缓存重新枚举',
    of('serial.list').length === 2 && serialForced.ports[0].name === 'COM3', methods());
  record('兼容 PowerShell 解包后的单端口与空返回形态',
    backend.serialPortsRows({ name: 'COM1', description: '' }).length === 1 &&
    backend.serialPortsRows({ ports: [{ name: 'COM2' }] }).length === 1 &&
    backend.serialPortsRows([{ name: 'COM1' }, { name: 'COM2' }]).length === 2 &&
    backend.serialPortsRows(null).length === 0,
    JSON.stringify([backend.serialPortsRows({ name: 'COM1' }), backend.serialPortsRows(null)]));

  /* --- 可观测性：桥接计时与缓存命中 --- */

  const stats = backend.bridgeStatsPublic();
  const applyStat = stats.methods.find(item => item.method === 'applyConfig');
  record('桥接计时统计每次写入往返',
    applyStat && applyStat.count === writeCalls.length && applyStat.errors === 0 &&
    applyStat.p50Ms >= 0 && applyStat.maxMs >= applyStat.p50Ms,
    JSON.stringify(applyStat));
  record('缓存命中计入可观测性口径',
    stats.cacheHits >= 3 && stats.caches.some(item => item.key === 'ports' && item.reads === 3 && item.hits >= 2) &&
    stats.caches.some(item => item.key === 'serial' && item.reads === 2 && item.hits === 1),
    JSON.stringify({ cacheHits: stats.cacheHits, caches: stats.caches }));
  record('请求总数覆盖全部桥接往返', stats.requests === totalCalls,
    JSON.stringify({ requests: stats.requests, totalCalls }));

  /* 写入返回后按钮就结束了；剩下的段落在一个短窗口后由一次全量快照核对，
     这样缓存不会因为走增量而偏离现实。 */
  calls.length = 0;
  await backend.adapterSetDns({ adapterId: 'eth1', auto: false, servers: ['9.9.9.9'] });
  await backend.adapterSetMetric({ adapterId: 'eth1', metric: 30 });
  record('连续写入期间不产生全量快照', of('snapshot').length === 0 && of('applyConfig').length === 2, methods());
  await new Promise(resolve => setTimeout(resolve, 1600));
  record('连续写入只在后台合并一次全量核对', of('snapshot').length === 1, methods());
  record('核对后的缓存视图与真实配置一致',
    eth1View().dnsServers.join(',') === '9.9.9.9' && eth1View().metric === 30,
    JSON.stringify({ dns: eth1View().dnsServers, metric: eth1View().metric }));

  /* 桥接没能补回时必须把原因交给界面，用户才不会以为绑定还在。放在最后做，
     它会把主地址改走，不影响前面按主地址口径成立的断言。触发这条分支需要一条
     旧版运行期登记（持久地址不走 restore，也就没有补回失败一说）。 */
  const lostContexts = backend.store.get('bindingContexts', {});
  lostContexts['eth1|10.0.1.70'] = {
    context: 600, boot: backend.bootMarker(), ifIndex: 9, adapterId: 'eth1',
    guid: '{eth1}', ip: '10.0.1.70', mask: '255.255.255.0', at: new Date().toISOString()
  };
  backend.store.set('bindingContexts', lostContexts);
  liveAdapter(9).ipv4.push({ ip: '10.0.1.70', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: false });
  calls.length = 0;
  const lostPrimary = await backend.adapterSetPrimary({ adapterId: 'eth1', ip: '10.0.9.99', mask: '255.255.255.0' });
  const lostEntry = backend.store.get('activity', [])[0] || {};
  record('补回失败说明随结果回到界面',
    lostPrimary.bindingNote.includes('未能自动补回') && lostPrimary.mode === 'static',
    JSON.stringify({ note: lostPrimary.bindingNote }));
  record('补回失败写入告警级活动记录',
    lostEntry.tone === 'warn' && lostEntry.icon === 'ip' && /未能自动补回/.test(String(lostEntry.text)),
    JSON.stringify(lostEntry));

  await backend.dispose();
  record('关闭后清空待执行的核对定时器', backend.reconcileTimer === null, String(backend.reconcileTimer));

  fs.rmSync(dir, { recursive: true, force: true });

  const failed = results.filter(r => !r.ok).length;
  console.log(failed ? 'MUTATION_RESULTS failed=' + failed : 'MUTATION_RESULTS failed=0');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('MUTATION_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
