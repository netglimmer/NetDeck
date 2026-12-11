'use strict';
/* Node-side checks for the traffic pipeline that feeds 网卡流量 / 实时吞吐 / 网络统计.
   The model follows TrafficMonitor (zhongyang219):
     · 累计值 = 系统接口计数器的原始读数（开机至今）+ 复位结转 - 手动清零偏移；
     · 速率 = 字节差 ÷ 两次采样的实测间隔，测不准的帧整帧作废（记 0、不进曲线）；
     · 起算时间来自真实开机时刻，换了一次开机就整本账本作废。
   The Windows bridge owns counter acquisition (GetIfTable2); this test owns the
   accounting, the boot identity, the per-NIC reset and the unit contract. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Backend } = require('../../netdeck/desktop/real/backend.js');

let failed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('PASS ' + name),
    err => { failed += 1; console.log('FAIL ' + name + '  → ' + (err && err.stack ? err.stack.split('\n').slice(0, 2).join(' | ') : err)); }
  );
}

function adapter(extra) {
  return {
    id: 'eth-guid', ifIndex: 8, short: '以太网 2', name: 'ASIX USB to Gigabit Ethernet',
    type: '以太网', ip: '192.168.82.37', state: 'up', mac: '00-11-22-33-44-55',
    rxBytes: 0, txBytes: 0, ipv4: [], dns: '', gateway: '192.168.82.1',
    mask: '255.255.255.0', speed: '1.0 Gbps', mtu: 1500, guid: '', originalMac: '',
    dhcp: false, dhcpServer: '', ipv6: '—', ...extra
  };
}

const LOOPBACK = {
  id: 'lo', ifIndex: 1, short: '回环', name: 'Software Loopback Interface 1',
  type: '回环', ip: '127.0.0.1', state: 'up', mac: '—', speed: '—',
  rxBytes: 0, txBytes: 0, ipv4: [], dns: '', gateway: '', mask: '', mtu: 0,
  guid: '', originalMac: '', dhcp: false, dhcpServer: '', ipv6: '::1'
};

function makeBackend(rows, system) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-telemetry-test-'));
  const backend = new Backend({ userData: dir, version: 'test' });
  backend.base = {
    adapters: (rows || [adapter({}), { ...LOOPBACK }]).map(row => ({ ...adapter({}), ...row })),
    bindings: [], routes: [], neighbors: [], ports: [], counters: null,
    system: { lastBoot: null, bootSource: '', tickMs: 0, ...system }
  };
  return { backend, dir };
}

/* 采样帧：网卡行默认带上可信的链路状态与协商速率，避免它们干扰其它断言。 */
function frame(adapters, extra) {
  return { source: 'iphlpapi', adapters, ...extra };
}
function row(ifIndex, rxBytes, txBytes, extra) {
  return { ifIndex, rxBytes, txBytes, operStatus: 1, speed: 1e9, ...extra };
}

async function main() {
  /* ------------------------------------------------------------ 累计口径 */
  await check('首屏累计即开机至今的原始读数，不再扣除“应用启动基线”', () => {
    const { backend, dir } = makeBackend();
    backend.base.adapters[0].rxBytes = 12345678;
    backend.base.adapters[0].txBytes = 8765432;
    backend.syncBootIdentity(null, 1000);
    backend.seedAdapterStreams(1000);
    const eth = backend.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(eth.rxSince, 12345678, '累计接收应为原始计数器读数');
    assert.strictEqual(eth.txSince, 8765432, '累计发送应为原始计数器读数');
    assert.strictEqual(eth.rxBytes, 12345678);
    const totals = backend.publicTotals();
    assert.strictEqual(totals.rxBytes, 12345678, '聚合累计不应包含回环');
    assert.strictEqual(totals.txBytes, 8765432);
    assert.strictEqual(totals.scope, 'boot', '未手动清零时起算口径就是开机');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 速率与单位 */
  await check('速率按两次采样的实测间隔折算，并保留窗口长度', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500), row(1, 200, 100)]), 1000);
    const first = backend.rateByIf.get('8');
    assert.strictEqual(first.valid, false, '没有上一帧时不能凭空给出速率');
    assert.strictEqual(first.rxBps, 0);

    backend.applyTelemetry(frame([row(8, 2001000, 250500), row(1, 10200, 10100)]), 3000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 1000000, txBps: 125000, valid: true, seconds: 2 });
    assert.deepStrictEqual(backend.rateByIf.get('1'), { rxBps: 5000, txBps: 5000, valid: true, seconds: 2 });

    const eth = backend.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(eth.rxBps, 1000000);
    assert.strictEqual(eth.rxMbps, 8, 'Mbps 必须是未量化的换算值：' + eth.rxMbps);
    assert.strictEqual(eth.txMbps, 1);
    assert.strictEqual(eth.rxBytes, 2001000, '实时采样要刷新累计字节');
    assert.strictEqual(eth.sinceAt, new Date(1000).toISOString(), '起算时间就是本次开机时刻');
    assert.strictEqual(eth.counterResets, 0);
    assert.ok(/MB/.test(eth.rxTotal), '累计应随采样增长：' + eth.rxTotal);

    /* 单位契约：引擎只给数值，界面格式化一次；同一条数据在不同字段必须同源。 */
    assert.strictEqual(eth.rxMbps * 1e6 / 8, eth.rxBps, 'Mbps 与 bytes/s 必须互为换算');
    const totals = backend.publicTotals();
    assert.strictEqual(totals.rxRate, 8);
    assert.strictEqual(totals.rxBps, 1000000);
    assert.strictEqual(totals.rxRate * 1e6 / 8, totals.rxBps, '聚合速率同样要自洽');
    assert.strictEqual(totals.rateValid, true);
    assert.strictEqual(totals.sampleSeconds, 2);

    const history = backend.trafficByAdapter.get('eth-guid');
    assert.deepStrictEqual(history.rx, [8]);
    assert.deepStrictEqual(history.tx, [1]);
    const loop = backend.trafficByAdapter.get('lo');
    assert.deepStrictEqual(loop.rx, [0.04], '40 kbps 不再被量化成 0.0');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('聚合吞吐排除回环，单卡明细保留回环', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500), row(1, 200, 100)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500), row(1, 10200, 10100)]), 3000);
    assert.strictEqual(backend.traffic.rx.at(-1), 8);
    assert.strictEqual(backend.traffic.tx.at(-1), 1);
    assert.strictEqual(backend.publicTotals().rxBytes, 2001000, '聚合累计不得混入回环流量');
    assert.ok(backend.trafficByAdapter.has('lo'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 无效帧 */
  await check('计数器回退：本帧作废且旧量结转，累计不倒退', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500), row(1, 200, 100)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500), row(1, 10200, 10100)]), 3000);
    const before = backend.decoratedAdapters().find(a => a.id === 'eth-guid').rxSince;
    backend.applyTelemetry(frame([row(8, 10, 5), row(1, 1, 1)]), 5000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 0, txBps: 0, valid: false, seconds: 0 });
    const after = backend.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(after.rxSince, before + 10, '驱动复位前的字节要结转，而不是凭空消失');
    assert.strictEqual(after.counterResets, 2, '收/发各计一次复位：' + after.counterResets);
    assert.ok(after.lastCounterReset, '应记录复位时间供界面标注');
    /* 聚合曲线仍可写这一帧：复位的那块网卡按“未知”贡献 0，其它网卡的真实增量
       不至于被一起丢掉；单卡读数则标记为无效。 */
    assert.strictEqual(backend.traffic.rx.length, 2);
    assert.strictEqual(backend.traffic.rx.at(-1), 0, '作废的网卡不能折算成速率');
    assert.strictEqual(after.rateValid, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('采样间隔超出可信窗口时整帧作废，不折算成 1 秒', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500)]), 3000);
    /* 切后台 / 唤醒：55 秒后才有一帧，绝不能把 2 MB 摊成 2 MB/s。 */
    backend.applyTelemetry(frame([row(8, 3001000, 350500)]), 58000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 0, txBps: 0, valid: false, seconds: 0 });
    assert.strictEqual(backend.publicTotals().rxRate, 0);
    assert.strictEqual(backend.traffic.rx.length, 1, '过长间隔不写曲线');
    assert.strictEqual(backend.decoratedAdapters().find(a => a.id === 'eth-guid').rxSince, 3001000,
      '累计仍然按原始计数器继续，只是这一帧不给速率');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('链路状态或协商速率翻动时该帧作废', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500)]), 3000);
    assert.strictEqual(backend.rateByIf.get('8').valid, true);
    backend.applyTelemetry(frame([row(8, 2601000, 300500, { operStatus: 2 })]), 5000);
    assert.strictEqual(backend.rateByIf.get('8').valid, false, '链路 down 的帧不能算成流量');
    backend.applyTelemetry(frame([row(8, 3001000, 350500, { operStatus: 1, speed: 1e8 })]), 7000);
    assert.strictEqual(backend.rateByIf.get('8').valid, false, '协商速率变化同样作废');
    backend.applyTelemetry(frame([row(8, 3401000, 390500, { operStatus: 1, speed: 1e8 })]), 9000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 200000, txBps: 20000, valid: true, seconds: 2 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('采样计数器切换来源时作废一帧（iphlpapi → netadapter）', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500)]), 3000);
    backend.applyTelemetry({ source: 'netadapter', adapters: [row(8, 3001000, 350500)] }, 5000);
    assert.strictEqual(backend.rateByIf.get('8').valid, false, '不同来源的计数器不可比');
    assert.strictEqual(backend.engineInfo().telemetrySource, 'netadapter');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 清零隔离 */
  await check('清零一块网卡只改它的起算时间，其它网卡不受影响', () => {
    const { backend, dir } = makeBackend([
      adapter({}),
      adapter({ id: 'eth-2', ifIndex: 9, short: '以太网 3', ip: '192.168.82.38' }),
      { ...LOOPBACK }
    ]);
    backend.applyTelemetry(frame([row(8, 1000, 500), row(9, 4000, 2000), row(1, 200, 100)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500), row(9, 6004000, 4002000), row(1, 10200, 10100)]), 3000);
    const rows = backend.decoratedAdapters();
    assert.strictEqual(rows.find(a => a.id === 'eth-2').rxSince, 6004000);
    backend.resetTraffic('8');
    const after = backend.decoratedAdapters();
    const eth = after.find(a => a.id === 'eth-guid');
    const other = after.find(a => a.id === 'eth-2');
    assert.strictEqual(eth.rxSince, 0, '被清零的网卡立即归零');
    assert.strictEqual(other.rxSince, 6004000, '另一块网卡的累计不受牵连');
    assert.strictEqual(other.sinceAt, new Date(1000).toISOString(), '另一块网卡仍按开机时刻起算');
    assert.ok(eth.manualAt, '清零网卡应给出清零时刻');
    assert.strictEqual(eth.sinceLabel, 'manual');
    const totals = backend.publicTotals();
    assert.strictEqual(totals.scope, 'mixed');
    assert.strictEqual(totals.clearedAdapters, 1);
    assert.strictEqual(totals.rxBytes, 6004000, '聚合值按各自起点相加');
    /* 清零后继续增长：增量从 0 起算，不能把清零前的量再算一遍。 */
    backend.applyTelemetry(frame([row(8, 2201000, 270500), row(9, 6006000, 4004000), row(1, 10200, 10100)]), 5000);
    const grown = backend.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(grown.rxSince, 200000, '清零后累计从 0 起算：' + grown.rxSince);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 开机身份 */
  await check('开机时刻取自桥接层，重启判定作废整本账本', () => {
    const boot = 1700000000000;
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 5000000, 2000000)], {
      lastBoot: new Date(boot).toISOString(), bootSource: 'cim', tickMs: 60000
    }), boot + 60000);
    assert.strictEqual(backend.engineInfo().bootAt, new Date(boot).toISOString());
    assert.strictEqual(backend.engineInfo().bootSource, 'cim');
    assert.strictEqual(backend.publicTotals().sinceAt, new Date(boot).toISOString(), '起算时间就是真实开机时刻');

    backend.applyTelemetry(frame([row(8, 7000000, 3000000)], {
      lastBoot: new Date(boot).toISOString(), bootSource: 'cim', tickMs: 61000
    }), boot + 61000);
    assert.strictEqual(backend.decoratedAdapters()[0].rxSince, 7000000);

    /* 重启：开机时刻位移，账本整本作废，读数按新一轮开机继续。 */
    const boot2 = boot + 3600000;
    backend.applyTelemetry(frame([row(8, 300000, 100000)], {
      lastBoot: new Date(boot2).toISOString(), bootSource: 'cim', tickMs: 5000
    }), boot2 + 5000);
    assert.strictEqual(backend.engineInfo().bootAt, new Date(boot2).toISOString());
    assert.strictEqual(backend.decoratedAdapters()[0].rxSince, 300000, '重启后不能把上一轮开机的量带进来');
    assert.strictEqual(backend.engineInfo().bootSource, 'cim');

    backend.applyTelemetry(frame([row(8, 350000, 110000)], {
      lastBoot: new Date(boot2).toISOString(), bootSource: 'cim', tickMs: 6000
    }), boot2 + 6000);
    assert.strictEqual(backend.decoratedAdapters()[0].rxSince, 350000);

    /* 开机记录没变、只有 uptime 回退这一条证据时，同样要认出重启。 */
    backend.applyTelemetry(frame([row(8, 400000, 120000)], {
      lastBoot: new Date(boot2).toISOString(), bootSource: 'cim', tickMs: 1200
    }), boot2 + 400000);
    assert.strictEqual(backend.engineInfo().bootAt, new Date(boot2).toISOString());
    assert.strictEqual(backend.decoratedAdapters()[0].rxSince, 400000, 'uptime 回退同样要作废旧账本');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('桥接读不到开机记录时用 uptime 反推并标注来源', () => {
    const { backend, dir } = makeBackend();
    const now = Date.now();
    backend.applyTelemetry(frame([row(8, 1000, 500)], { tickMs: 30000 }), now);
    assert.strictEqual(backend.engineInfo().bootSource, 'tick');
    const boot = Date.parse(backend.engineInfo().bootAt);
    assert.ok(Math.abs(boot - (now - 30000)) < 5000, '反推的开机时刻应接近 now - uptime');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 协议计数器 */
  await check('重置计数器后协议累计从零起算，增量仍按原始计数器', () => {
    const { backend, dir } = makeBackend();
    const counters = {
      ip: { inReceives: 1000, outRequests: 500, inHdrErrors: 7, inDiscards: 3, outDiscards: 1, inAddrErrors: 2 },
      tcp: { outRsts: 4 }, udp: { inErrors: 9 }, icmp: {}
    };
    backend.applyTelemetry(frame([row(8, 5000, 3000)], { counters }), 20000);
    const first = backend.counterRows.find(r => r.name === '接收报文');
    assert.strictEqual(first.value, 1000, '协议累计取自原始计数器读数');
    assert.strictEqual(first.seconds, 0, '第一帧没有可信窗口');
    assert.strictEqual(backend.counterRows.find(r => r.name === '接收字节').value, 5000);

    const result = backend.resetCounters();
    assert.ok(result.ok, result.error);
    const next = { ...counters, ip: { ...counters.ip, inReceives: 1100, inHdrErrors: 8 } };
    backend.applyTelemetry(frame([row(8, 7000, 4000)], { counters: next }), 22000);
    const rx = backend.counterRows.find(r => r.name === '接收报文');
    assert.strictEqual(rx.value, 100, '接收报文应从重置点起算');
    assert.strictEqual(rx.deltaValue, 100, '增量仍按原始计数器差值');
    assert.strictEqual(rx.seconds, 2, '窗口长度要交给界面标注');
    assert.strictEqual(rx.rate, '50/s', '速率 = 增量 ÷ 实测间隔：' + rx.rate);
    assert.strictEqual(backend.counterRows.find(r => r.name === '报头错误').value, 1);
    assert.strictEqual(backend.counterRows.find(r => r.name === '接收字节').value, 2000, '字节累计同样从重置点起算');
    const totals = backend.publicTotals();
    assert.ok(totals.counterManualAt, '协议计数器应有自己的起算时刻');
    assert.strictEqual(totals.counterSinceAt, totals.counterManualAt);
    assert.ok(!backend.counterRows.some(r => r.name === '校验和错误'), '不应再把 InHdrErrors 误标为校验和错误');
    assert.ok(backend.counterRows.some(r => r.name === 'UDP 接收错误'), 'UDP 缓冲错误应单独成行');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 边界路径 */
  await check('桥接把单网卡采样解包成对象时仍计入速率', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame({ ifIndex: 8, rxBytes: 100, txBytes: 50 }), 11000);
    backend.applyTelemetry(frame({ ifIndex: 8, rxBytes: 2100, txBytes: 150 }), 13000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 1000, txBps: 50, valid: true, seconds: 2 });
    assert.strictEqual(backend.decoratedAdapters().find(a => a.id === 'eth-guid').rxBytes, 2100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('采样中消失的网卡速率归零，累计保留最后一次读数', () => {
    const { backend, dir } = makeBackend();
    backend.applyTelemetry(frame([row(8, 1000, 500)]), 1000);
    backend.applyTelemetry(frame([row(8, 2001000, 250500)]), 3000);
    backend.applyTelemetry(frame([]), 5000);
    assert.deepStrictEqual(backend.rateByIf.get('8'), { rxBps: 0, txBps: 0, valid: false, seconds: 0 });
    const eth = backend.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(eth.rxBps, 0);
    assert.strictEqual(eth.rxSince, 2001000, '网卡被拔掉时累计保留最后一次读数');
    assert.strictEqual(eth.rateValid, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('账本跨应用重启保留：同一次开机内累计与清零都延续', () => {
    const { backend, dir } = makeBackend();
    const boot = Date.now() - 600000;
    backend.applyTelemetry(frame([row(8, 5000000, 3000000)], {
      lastBoot: new Date(boot).toISOString(), bootSource: 'cim', tickMs: 600000
    }), boot + 600000);
    backend.resetTraffic('8');
    backend.persistLedger();
    const revived = new Backend({ userData: dir, version: 'test' });
    revived.base = backend.base;
    assert.strictEqual(revived.engineInfo().bootAt, new Date(boot).toISOString(), '开机身份要延续');
    revived.applyTelemetry(frame([row(8, 6000000, 3500000)], {
      lastBoot: new Date(boot).toISOString(), bootSource: 'cim', tickMs: 605000
    }), boot + 605000);
    const eth = revived.decoratedAdapters().find(a => a.id === 'eth-guid');
    assert.strictEqual(eth.rxSince, 1000000, '重启应用后仍从上次清零点继续累加：' + eth.rxSince);
    assert.ok(eth.manualAt, '手动清零时刻同样恢复');
    try { revived.dispose(); } catch { }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('桥接恢复后必须撤销“引擎离线”，不能永远停在离线状态', async () => {
    const { backend, dir } = makeBackend();
    const events = [];
    const realEmit = backend.emitEvent.bind(backend);
    backend.emitEvent = (name) => { events.push(name); };
    backend.baseError = '';
    backend.telemetryError = '';
    backend.telemetryPaused = false;
    backend.liveSnapshotAt = 12345;
    const sample = frame({ ifIndex: 8, rxBytes: 9000, txBytes: 5000 }, { counters: { ip: {}, tcp: {}, udp: {}, icmp: {} } });
    const original = backend.system;
    backend.system = { request: async () => { throw new Error('遥测桥接进程已退出'); } };
    await backend.tickTelemetry();
    assert.strictEqual(backend.engineInfo().status, 'offline', '桥接退出应判定离线：' + backend.engineInfo().status);
    assert.ok(backend.baseError, '离线原因应保留');
    backend.system = { request: async () => sample };
    await backend.tickTelemetry();
    backend.emitEvent = realEmit;
    assert.strictEqual(backend.engineInfo().status, 'online', '遥测恢复后必须重新判定为在线');
    assert.strictEqual(backend.baseError, '', '离线原因应清空');
    assert.strictEqual(backend.telemetryError, '', '遥测错误应清空');
    assert.ok(events.includes('engine.state'), '状态变化应通知渲染层：' + events.join(','));
    backend.system = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log('TELEMETRY_RESULTS failed=' + failed);
  process.exitCode = failed ? 1 : 0;
}

main();
