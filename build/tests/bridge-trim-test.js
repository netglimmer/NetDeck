'use strict';
/* 修复④的引擎侧契约：常驻 PowerShell 桥的工作集回收只在“确实没人等桥接”时发生，
   并且永远不许影响任何一次数据读取。
   成本是实机量出来的（Windows 空闲 121MB，一次完整快照后可漂到 279MB 并停在
   176MB —— .NET 回收对象但不把物理页交还系统），所以这里守的是三件事：
     · 时机：窗口隐藏/最小化（遥测暂停）与每 8 次成功快照之后，其余时候不打扰桥接；
     · 延后：快照刚结束时桥接多半还在应答排在它后面的遥测请求，那一刻动手只会被
       守卫挡下，所以回收要推迟一个窗口再做，被挡下的欠账必须留着重试；
     · 沉默：桥接不支持、拒绝或报错时，只少了一次优化，界面不许出现任何错误。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  Backend, BRIDGE_TRIM_DELAY_MS, BRIDGE_TRIM_RETRY_MS, BRIDGE_TRIM_MAX_TRIES
} = require('../../netdeck/desktop/real/backend.js');

let failed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('PASS ' + name),
    err => { failed += 1; console.log('FAIL ' + name + '  → ' + (err && err.stack ? err.stack.split('\n').slice(0, 2).join(' | ') : err)); }
  );
}

/* 回收走的是一串微任务，用 setImmediate 等一拍比 sleep 猜可靠：宏任务一定排在
   所有已排队的微任务之后，因此断言不会踩到“还没跑完”的假失败。 */
const settle = () => new Promise(resolve => setImmediate(resolve));
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));
/* 延后与重试都按 backend.js 里的真实窗口来等，外加一点余量：测试要证明的是
   “生产代码里那个定时器真的会响”，而不是把窗口改成毫秒级自娱自乐。 */
const sleepDefer = () => waitMs(BRIDGE_TRIM_DELAY_MS + 400);
const sleepRetry = () => waitMs(BRIDGE_TRIM_RETRY_MS + 400);

function rawAdapter(seq) {
  return {
    id: 'eth-guid', ifIndex: 8, short: '以太网 2', name: 'ASIX USB to Gigabit Ethernet',
    type: '以太网', ip: '192.168.82.37', state: 'up', mac: '00-11-22-33-44-55',
    rxBytes: 1000 + seq, txBytes: 500 + seq, ipv4: [{ ip: '192.168.82.37', mask: '255.255.255.0', prefixLength: 24 }],
    dns: '192.168.82.1', gateway: '192.168.82.1', mask: '255.255.255.0', speed: '1.0 Gbps', mtu: 1500,
    guid: '{11111111-2222-3333-4444-555555555555}', originalMac: '', dhcp: false, dhcpServer: '', ipv6: '::1'
  };
}

function rawSnapshot(seq) {
  return {
    time: new Date().toISOString(),
    adapters: [rawAdapter(seq)],
    bindings: [], routes: [], neighbors: [], ports: [],
    counters: { ip: { inReceives: seq, outRequests: seq }, tcp: {}, udp: {}, icmp: {} },
    system: { lastBoot: new Date(1700000000000).toISOString(), bootSource: 'cim', tickMs: 60000 }
  };
}

const MB = 1048576;
const TRIM_REPLY = { ok: true, beforeBytes: 176 * MB, afterBytes: 40 * MB };

function makeBackend(behavior) {
  const opts = behavior || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-bridge-trim-'));
  const calls = { trim: 0, request: 0, snapshots: 0, telemetry: 0 };
  const backend = new Backend({ userData: dir, version: 'test' });
  const system = {
    request: async (method) => {
      calls.request += 1;
      if (method === 'snapshot') {
        calls.snapshots += 1;
        if (opts.snapshotFails) throw new Error('Windows 系统桥接进程已退出');
        return rawSnapshot(calls.snapshots);
      }
      if (method === 'telemetry') {
        calls.telemetry += 1;
        return { source: 'iphlpapi', adapters: [{ ifIndex: 8, rxBytes: 2000 + calls.telemetry * 1000, txBytes: 1000 + calls.telemetry * 500, operStatus: 1, speed: 1e9 }] };
      }
      return null;
    },
    describe: () => ({ powershell: 'powershell.exe', script: 'system.ps1', running: true }),
    close() { }
  };
  if (!opts.noTrimMethod) {
    system.trim = async () => {
      calls.trim += 1;
      if (opts.trimThrows) throw new Error('Windows 操作超时（idle-trim）');
      return opts.trimReply === undefined ? TRIM_REPLY : opts.trimReply;
    };
  }
  backend.system = system;
  backend.emitEvent = () => { };
  return { backend, dir, calls };
}

function cleanup(ctx) {
  try { ctx.backend.dispose(); } catch { }
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

async function main() {
  /* ------------------------------------------------------------ 触发时机 */
  await check('窗口隐藏/最小化（遥测暂停）时回收一次，恢复采样时不回收', async () => {
    const ctx = makeBackend();
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '暂停应当触发回收');
    ctx.backend.setTelemetryPaused(false);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '恢复时桥接正要被读，不该去裁它');
    cleanup(ctx);
  });

  await check('重复暂停不重复回收（状态没变就没有新的空闲）', async () => {
    const ctx = makeBackend();
    ctx.backend.setTelemetryPaused(true);
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1);
    cleanup(ctx);
  });

  await check('同一拍里的两个触发点只裁一刀（同步闩，pending 还看不见彼此）', async () => {
    const ctx = makeBackend();
    ctx.backend.trimBridgeWhenIdle();
    ctx.backend.trimBridgeWhenIdle();
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '实际发起：' + ctx.calls.trim);
    cleanup(ctx);
  });

  await check('每 8 次成功快照回收一次，前 7 次一次都不打扰桥接', async () => {
    const ctx = makeBackend();
    for (let i = 0; i < 7; i += 1) await ctx.backend.refreshSnapshot();
    await settle();
    assert.strictEqual(ctx.calls.snapshots, 7);
    assert.strictEqual(ctx.calls.trim, 0, '漂移还不足以付一次重新缺页的代价');
    await ctx.backend.refreshSnapshot();
    await settle();
    assert.strictEqual(ctx.calls.trim, 0, '快照刚结束时桥接多半还在应答排队的遥测请求，当场动手只会撞守卫');
    assert.ok(ctx.backend.trimTimer, '第 8 次要排上延后定时器');
    await sleepDefer();
    assert.strictEqual(ctx.calls.trim, 1, '延后一个窗口之后才回收：' + ctx.calls.trim);
    for (let i = 0; i < 7; i += 1) await ctx.backend.refreshSnapshot();
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '计数要重新起算：' + ctx.calls.trim);
    await ctx.backend.refreshSnapshot();
    await sleepDefer();
    assert.strictEqual(ctx.calls.trim, 2);
    cleanup(ctx);
  });

  await check('被守卫挡下时欠账不清零，重试到桥接真正空闲为止', async () => {
    const ctx = makeBackend({ trimReply: null });
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '暂停当场就发了一次：' + ctx.calls.trim);
    assert.strictEqual(ctx.backend.bridgeTrims, 0, '挡下不算回收成功');
    await sleepRetry();
    assert.strictEqual(ctx.calls.trim, 2, '挡下的那一次必须留下欠账：' + ctx.calls.trim);
    await sleepRetry();
    assert.strictEqual(ctx.calls.trim, 3, '还挡着就继续等下一个空闲窗口：' + ctx.calls.trim);
    cleanup(ctx);
  });

  await check('重试预算用完后不再排定时器，新触发点重新起算', async () => {
    const ctx = makeBackend({ trimThrows: true });
    ctx.backend.trimTries = BRIDGE_TRIM_MAX_TRIES;
    ctx.backend.scheduleBridgeTrim(50);
    assert.strictEqual(ctx.backend.trimTimer, null, '预算用完就不该再排：' + ctx.backend.trimTimer);
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '最小化这类新触发点要重新开始尝试：' + ctx.calls.trim);
    assert.strictEqual(ctx.backend.trimTries, 1, '触发时复位预算，再为这次失败花掉一格：' + ctx.backend.trimTries);
    await sleepRetry();
    assert.strictEqual(ctx.calls.trim, 2, '重试要真的发生：' + ctx.calls.trim);
    assert.strictEqual(ctx.backend.trimTries, 2, '一次重试只花掉一格：' + ctx.backend.trimTries);
    cleanup(ctx);
  });

  await check('快照失败不进入回收节流（读不到数据时桥接并不空闲）', async () => {
    const ctx = makeBackend({ snapshotFails: true });
    for (let i = 0; i < 9; i += 1) {
      await ctx.backend.refreshSnapshot().then(() => { throw new Error('失败的快照不该 resolve'); }, () => null);
    }
    await settle();
    assert.strictEqual(ctx.calls.snapshots, 9);
    assert.strictEqual(ctx.backend.snapshotsSinceTrim, 0, '失败不许推进节流计数');
    assert.strictEqual(ctx.calls.trim, 0);
    cleanup(ctx);
  });

  await check('回收不改变快照与遥测的内容：数据口径优先于省内存', async () => {
    const ctx = makeBackend();
    const snap = await ctx.backend.refreshSnapshot();
    const eth = snap.adapters.find(row => row.id === 'eth-guid');
    assert.strictEqual(eth.rxBytes, 1001, '快照内容仍来自桥接返回：' + eth.rxBytes);
    await ctx.backend.tickTelemetry();
    assert.ok(ctx.calls.telemetry >= 1, '遥测节拍不受回收影响');
    const after = ctx.backend.decoratedAdapters().find(row => row.id === 'eth-guid');
    assert.ok(after.rxSince >= 1001, '遥测继续在快照之上累加：' + after.rxSince);
    await settle();
    assert.strictEqual(ctx.calls.trim, 0, '一次快照不足以触发回收');
    const total = ctx.backend.publicTotals();
    assert.ok(total.rxBytes >= 1001, '聚合累计仍在：' + total.rxBytes);
    cleanup(ctx);
  });

  /* ------------------------------------------------------------ 失败沉默 */
  await check('Linux 没有 trim 能力时静默跳过，不抛错', async () => {
    const ctx = makeBackend({ noTrimMethod: true });
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.backend.bridgeTrims, 0);
    assert.strictEqual(ctx.backend.baseError, '', '缺能力不能被判定成引擎离线');
    cleanup(ctx);
  });

  await check('桥接报错或 ok=false 只算少了一次优化，不进任何错误字段', async () => {
    const failing = makeBackend({ trimThrows: true });
    failing.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(failing.calls.trim, 1);
    assert.strictEqual(failing.backend.bridgeTrims, 0, '失败不该记成回收成功');
    assert.strictEqual(failing.backend.telemetryError, '');
    assert.strictEqual(failing.backend.baseError, '');
    cleanup(failing);

    const refused = makeBackend({ trimReply: { ok: false, beforeBytes: 121 * MB, afterBytes: 121 * MB } });
    refused.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(refused.backend.bridgeTrims, 0);
    assert.strictEqual(refused.backend.lastTrimMB, 0, '没裁动就不该报出回收量');
    cleanup(refused);
  });

  await check('一次回收失败后闩会释放，后续空闲仍能继续回收', async () => {
    const ctx = makeBackend({ trimThrows: true });
    ctx.backend.setTelemetryPaused(true);
    await settle();
    assert.strictEqual(ctx.calls.trim, 1, '第一次应当已经发出：' + ctx.calls.trim);
    assert.strictEqual(ctx.backend.trimPending, false, '失败必须把闩放下：' + ctx.backend.trimPending);
    ctx.backend.system.trim = async () => { ctx.calls.trim += 1; return { ok: true, beforeBytes: 200 * MB, afterBytes: 60 * MB }; };
    ctx.backend.setTelemetryPaused(false);
    ctx.backend.setTelemetryPaused(true);
    await settle();
    await settle();
    assert.strictEqual(ctx.calls.trim, 2, '上次失败不能让回收从此停摆：' + ctx.calls.trim);
    assert.strictEqual(ctx.backend.bridgeTrims, 1);
    cleanup(ctx);
  });

  await check('引擎关闭后不再发起回收', async () => {
    const ctx = makeBackend();
    ctx.backend.dispose();
    ctx.backend.trimBridgeWhenIdle();
    await settle();
    assert.strictEqual(ctx.calls.trim, 0);
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ 可观测性 */
  await check('回收量与次数进诊断，实机据此核对而不是靠感觉', async () => {
    const ctx = makeBackend();
    ctx.backend.setTelemetryPaused(true);
    await settle();
    const stats = ctx.backend.bridgeStatsPublic();
    assert.strictEqual(stats.trims, 1);
    assert.strictEqual(stats.lastTrimMB, 136, '176MB → 40MB：' + stats.lastTrimMB);
    cleanup(ctx);
  });

  await check('回收不混进桥接计时：界面看到的请求延迟里不许有一次裁页', async () => {
    const ctx = makeBackend();
    await ctx.backend.refreshSnapshot();
    const before = ctx.backend.bridgeRequests;
    ctx.backend.setTelemetryPaused(true);
    await settle();
    const stats = ctx.backend.bridgeStatsPublic();
    assert.strictEqual(stats.requests, before, 'idle-trim 不是一次用户可见的桥接往返');
    assert.ok(!stats.methods.some(row => row.method === 'idle-trim'),
      '计时表里不该出现 idle-trim：' + stats.methods.map(row => row.method).join(','));
    cleanup(ctx);
  });

  console.log('BRIDGE_TRIM_RESULTS failed=' + failed);
  process.exitCode = failed ? 1 : 0;
}

main();
