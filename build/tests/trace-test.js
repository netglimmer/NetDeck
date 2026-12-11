'use strict';
/* Path diagnostics: pure option/target handling, per-hop statistics folding
   and the probeRound injection point used by the Windows/Linux transports. */

const path = require('node:path');
const TRACE = require(path.resolve(__dirname, '../../netdeck/desktop/real/trace.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
}
function throws(fn, pattern) {
  try { fn(); return false; } catch (err) { return !pattern || pattern.test(err.message); }
}

/* ------------------------------------------------------------- targets */

record('目标地址去除空白与方括号', TRACE.normalizeTarget('  [2001:db8::1]  ') === '2001:db8::1');
record('IPv6 zone 保留', TRACE.normalizeTarget('fe80::1%12') === 'fe80::1%12');
record('域名允许连字符与点', TRACE.normalizeTarget('edge-1.example.com') === 'edge-1.example.com');
record('空目标被拒绝', throws(() => TRACE.normalizeTarget('  '), /请输入目标/));
record('含空白的目标被拒绝', throws(() => TRACE.normalizeTarget('1.2.3.4 x'), /空白/));
record('非法字符被拒绝', throws(() => TRACE.normalizeTarget('host_name!'), /格式无效/));

/* ------------------------------------------------------------- options */

const defaults = TRACE.normalizeOptions({ target: '127.0.0.1' });
record('默认参数：30 跳 / 3 探测 / 1000ms / 2000ms',
  defaults.maxHops === 30 && defaults.probes === 3 && defaults.timeout === 1000 && defaults.interval === 2000,
  JSON.stringify(defaults));
record('最大跳数钳制 1–64', TRACE.normalizeOptions({ target: 'x', maxHops: 0 }).maxHops === 1 &&
  TRACE.normalizeOptions({ target: 'x', maxHops: 999 }).maxHops === 64);
record('每跳探测钳制 1–10', TRACE.normalizeOptions({ target: 'x', probes: 0 }).probes === 1 &&
  TRACE.normalizeOptions({ target: 'x', probes: 99 }).probes === 10);
record('超时钳制 200–5000', TRACE.normalizeOptions({ target: 'x', timeout: 10 }).timeout === 200 &&
  TRACE.normalizeOptions({ target: 'x', timeout: 999999 }).timeout === 5000);
record('间隔钳制最小 250', TRACE.normalizeOptions({ target: 'x', interval: 1 }).interval === 250);
record('地址族仅接受 4/6，其它回落 0', TRACE.normalizeOptions({ target: 'x', family: 5 }).family === 0 &&
  TRACE.normalizeOptions({ target: 'x', family: 6 }).family === 6);
record('默认开启反向解析，可显式关闭', defaults.resolveNames === true &&
  TRACE.normalizeOptions({ target: 'x', resolveNames: false }).resolveNames === false);
record('默认到达目标即停止，可显式改为持续探测', defaults.stopOnReach === true &&
  TRACE.normalizeOptions({ target: 'x', stopOnReach: false }).stopOnReach === false &&
  TRACE.normalizeOptions({ target: 'x' }).stopOnReach === true);

/* ------------------------------------------------------------- folding */

let hop = TRACE.emptyHop(1);
TRACE.applyProbe(hop, { address: '10.0.0.1', rtt: 10 });
TRACE.applyProbe(hop, { address: '10.0.0.1', rtt: 20 });
TRACE.applyProbe(hop, { address: '', rtt: null });
record('收发计数与丢包率', hop.sent === 3 && hop.recv === 2 && hop.lossPct === 33.33,
  JSON.stringify({ sent: hop.sent, recv: hop.recv, loss: hop.lossPct }));
record('最小/最大/平均时延', hop.minMs === 10 && hop.maxMs === 20 && hop.avgMs === 15,
  JSON.stringify({ min: hop.minMs, max: hop.maxMs, avg: hop.avgMs }));
record('抖动为相邻样本绝对差均值', hop.jitterMs === 10, String(hop.jitterMs));
record('超时后状态标记 timeout', hop.status === 'timeout' && hop.address === '10.0.0.1');

const targetHop = TRACE.applyProbe(TRACE.emptyHop(2), { address: '192.0.2.1', rtt: 4 }, '192.0.2.1');
record('到达目标时状态为 target', targetHop.status === 'target' && targetHop.lastMs === 4);
const ttlHop = TRACE.applyProbe(TRACE.emptyHop(3), { address: '198.51.100.1', status: 'ttl', rtt: 9 }, '192.0.2.1');
record('TTL 过期保留响应地址', ttlHop.status === 'ttl' && ttlHop.address === '198.51.100.1');

/* ---------------------------------------------------------- ping parse */

const normal = TRACE.parsePingOutput('64 bytes from 192.0.2.1: icmp_seq=1 ttl=64 time=12.4 ms', '192.0.2.1');
record('解析正常回显', normal.address === '192.0.2.1' && normal.rtt === 12.4, JSON.stringify(normal));
const ttlLine = TRACE.parsePingOutput('From 198.51.100.1 icmp_seq=1 Time to live exceeded', '192.0.2.1');
record('解析 TTL 过期', ttlLine.status === 'ttl' && ttlLine.address === '198.51.100.1', JSON.stringify(ttlLine));
const lost = TRACE.parsePingOutput('--- x ping statistics ---\n3 packets transmitted, 0 received, 100% packet loss', '192.0.2.1');
record('解析全丢包', lost.status === 'timeout' && lost.address === '', JSON.stringify(lost));

/* -------------------------------------------------------- runner round */

async function runnerChecks() {
  const idle = new TRACE.TraceRunner({ isWindows: false, resolveNames: false });
  const idleState = idle.publicState();
  record('未启动时不预设目标地址', idleState.target === '' && idleState.options.target === '' &&
    idleState.running === false, JSON.stringify({ target: idleState.target, options: idleState.options }));
  idle.dispose();

  const runner = new TRACE.TraceRunner({
    isWindows: false,
    resolveNames: false,
    probeRound: async ({ onHop }) => {
      onHop({ hop: 1, probes: [
        { address: '10.0.0.1', rtt: 3 },
        { address: '10.0.0.1', rtt: 5 },
        { address: '', rtt: null }
      ] });
      onHop({ hop: 2, probes: [{ address: '127.0.0.1', rtt: 1 }], reached: true });
    }
  });
  runner.reset({ target: '127.0.0.1', maxHops: 5, probes: 3, timeout: 500, interval: 30000, resolveNames: false });
  runner.resolved = '127.0.0.1';
  runner.family = 4;
  runner.running = true;
  await runner.runRound();
  const state = runner.publicState();
  record('注入探测轮生成两跳', state.hops.length === 2, 'hops=' + state.hops.length);
  record('第一跳统计与丢包', state.hops[0].sent === 3 && state.hops[0].recv === 2 && state.hops[0].lossPct === 33.33,
    JSON.stringify(state.hops[0]));
  record('第二跳标记到达目标并记录目标地址', state.hops[1].status === 'target' && state.targetReached === true &&
    state.resolved === '127.0.0.1', JSON.stringify({ status: state.hops[1].status, reached: state.targetReached }));
  record('公开状态包含历史样本', Array.isArray(state.hops[0].history) && state.hops[0].history.length === 2);
  runner.running = false;
  await runner.stop();
  runner.dispose();
  record('停止后状态收敛', runner.publicState().running === false);

  /* ------------------------------------------------------ auto stop */

  const reachRound = async ({ onHop }) => {
    onHop({ hop: 1, probes: [{ address: '192.0.2.1', rtt: 4, status: 'success' }], reached: true });
  };

  const auto = new TRACE.TraceRunner({ isWindows: false, resolveNames: false, probeRound: reachRound });
  await auto.start({ target: '192.0.2.1', interval: 250, probes: 1, resolveNames: false });
  await new Promise(resolve => setTimeout(resolve, 500));
  const autoState = auto.publicState();
  record('默认命中目标后自动结束，不再进入下一轮',
    autoState.running === false && autoState.rounds === 1 && autoState.stopReason === 'reached' &&
      autoState.hops.length === 1,
    JSON.stringify({ running: autoState.running, rounds: autoState.rounds, reason: autoState.stopReason }));
  auto.dispose();

  let ticks = 0;
  const counted = async ({ onHop }) => {
    ticks += 1;
    onHop({ hop: 1, probes: [{ address: '192.0.2.1', rtt: 4, status: 'success' }], reached: true });
  };
  const always = new TRACE.TraceRunner({ isWindows: false, resolveNames: false, probeRound: counted });
  await always.start({ target: '127.0.0.1', interval: 250, probes: 1, resolveNames: false, stopOnReach: false });
  await new Promise(resolve => setTimeout(resolve, 700));
  const runningState = always.publicState();
  record('持续探测模式命中后仍继续多轮',
    runningState.running === true && runningState.rounds >= 2 && ticks >= 2,
    JSON.stringify({ running: runningState.running, rounds: runningState.rounds, ticks }));
  await always.stop();
  const stoppedState = always.publicState();
  record('持续探测手动停止记为 manual',
    stoppedState.running === false && stoppedState.stopReason === 'manual' &&
      stoppedState.targetReached === true,
    JSON.stringify({ reason: stoppedState.stopReason, reached: stoppedState.targetReached }));
  always.dispose();
}

/* ------------------------------------------------ spawn output draining */

async function windowsRoundRace() {
  const os = require('node:os');
  const fs = require('node:fs');
  const fixture = path.join(os.tmpdir(), 'nd-trace-fake-ps-' + process.pid + '.sh');
  fs.writeFileSync(fixture, [
    '#!/bin/sh',
    'printf \'%s\\n\' \'{"type":"resolved","address":"192.0.2.1","family":4,"host":"fixture"}\'',
    'printf \'%s\\n\' \'{"type":"hop","hop":1,"probes":[{"status":"ttl","address":"198.51.100.1","rtt":2.5}],"reached":false}\'',
    'printf \'%s\\n\' \'{"type":"hop","hop":2,"probes":[{"status":"success","address":"192.0.2.1","rtt":3.5}],"reached":true}\'',
    /* no done line: the round may only settle from buffered stdout, which is
       exactly what a child that exits immediately can lose. */
    'exit 0'
  ].join('\n'), { mode: 0o755 });
  const runner = new TRACE.TraceRunner({ isWindows: true, resolveNames: false });
  runner.powershellPath = () => fixture;
  runner.scriptPath = () => fixture;
  runner.options = TRACE.normalizeOptions({ target: '192.0.2.1', maxHops: 2, probes: 1, timeout: 500 });
  runner.resolved = '192.0.2.1';
  runner.running = true;
  let err = null;
  try { await runner.runWindowsRound(); } catch (e) { err = e; }
  const hops = runner.publicState().hops;
  record('子进程立即退出时仍读完管道输出（close 而非 exit）',
    !err && hops.length === 2 && hops[1].status === 'target' && runner.targetReached === true,
    (err && err.message ? err.message : '') + ' hops=' + hops.length);
  runner.running = false;
  runner.dispose();
  try { fs.unlinkSync(fixture); } catch { }
}

runnerChecks().then(windowsRoundRace).then(() => {
  console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} trace checks`);
  process.exit(failed ? 1 : 0);
}).catch(err => {
  console.error('TRACE_TEST_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
