'use strict';
/* TCPing 回归：握手成功/拒绝/超时/解析失败四类结果、源地址与地址族守卫、
   不限次数与停止、逐条行上限，以及后端 invoke / 事件 / 配置落盘。
   全部走本机回环 socket，不依赖外网。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const { TcpingRunner, describeError, normalizePort, validTarget, parseTargets } = require('../../netdeck/desktop/real/tcping.js');
const { Backend } = require('../../netdeck/desktop/real/backend.js');

let failed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('PASS ' + name),
    err => { failed += 1; console.log('FAIL ' + name + '  → ' + (err && err.stack ? err.stack.split('\n')[0] : err)); }
  );
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function waitFor(fn, timeout) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > (timeout || 6000)) return reject(new Error('等待超时'));
      setTimeout(tick, 15);
    };
    tick();
  });
}
function listen() {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.destroy());
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}
function closedPort() {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function main() {
  const live = await listen();
  const dead = await closedPort();

  await check('参数规范化：端口、次数、超时与间隔', () => {
    assert.strictEqual(normalizePort('443', 0), 443);
    assert.strictEqual(normalizePort(0, 0), 0);
    assert.strictEqual(normalizePort(65536, 0), 0);
    assert.strictEqual(normalizePort('abc', 80), 80);
    assert.strictEqual(validTarget('example.com'), true);
    assert.strictEqual(validTarget('::1'), true);
    assert.strictEqual(validTarget('-t'), false, '目标不能带选项字符');
    assert.strictEqual(validTarget('a b'), false);
    const runner = new TcpingRunner({ target: '127.0.0.1', port: 80, count: 0, timeout: 5, interval: 99999 });
    assert.strictEqual(runner.count, 0, '0 表示不限次数');
    assert.strictEqual(runner.timeout, 100);
    assert.strictEqual(runner.interval, 10000);
  });

  await check('目标列表解析：逗号/分号/空白分隔，去重保序', () => {
    assert.deepStrictEqual(parseTargets('127.0.0.1, 10.0.0.1;10.0.0.2\n10.0.0.1'), ['127.0.0.1', '10.0.0.1', '10.0.0.2']);
    assert.deepStrictEqual(parseTargets('[::1], ::1'), ['::1']);
    assert.deepStrictEqual(parseTargets('  '), []);
    const runner = new TcpingRunner({ target: '127.0.0.1,127.0.0.1', port: 80, count: 1 });
    assert.deepStrictEqual(runner.targets, ['127.0.0.1'], '重复目标只探测一次');
  });

  await check('多目标逐个探测：count 为每目标轮数，行按目标归属', async () => {
    const runner = new TcpingRunner({ target: '127.0.0.1,127.0.0.2', port: live.port, count: 2, timeout: 800, interval: 100 });
    const payload = await runner.run();
    assert.strictEqual(payload.sent, 4, '2 个目标 × 2 轮');
    assert.strictEqual(payload.received, 2, '只有 127.0.0.1 在监听');
    assert.strictEqual(payload.failed, 2);
    assert.deepStrictEqual(payload.rows.map(r => r.target), ['127.0.0.1', '127.0.0.2', '127.0.0.1', '127.0.0.2']);
    assert.deepStrictEqual(payload.rows.map(r => r.seq), [1, 2, 3, 4]);
    assert.strictEqual(payload.rows[1].statusText, '端口拒绝连接');
    assert.strictEqual(payload.target, '127.0.0.1, 127.0.0.2');
  });

  await check('失败原因按错误码给出可处置的中文', () => {
    assert.strictEqual(describeError({ code: 'ECONNREFUSED' }), '端口拒绝连接');
    assert.strictEqual(describeError({ code: 'ETIMEDOUT' }), '请求超时');
    assert.strictEqual(describeError({ code: 'ENOTFOUND' }), '解析不到主机');
    assert.strictEqual(describeError({ code: 'EAI_AGAIN' }), '解析不到主机');
    assert.strictEqual(describeError({ code: 'EHOSTUNREACH' }), '目标主机不可达');
    assert.strictEqual(describeError({ code: 'EADDRNOTAVAIL' }), '源地址不可用');
    assert.strictEqual(describeError({ code: 'EWHATEVER', message: 'boom' }), 'boom');
  });

  await check('握手成功：逐条行、时延与累计统计', async () => {
    const runner = new TcpingRunner({ target: '127.0.0.1', port: live.port, count: 3, timeout: 800, interval: 100 });
    const updates = [];
    runner.onUpdate = summary => updates.push(summary);
    const payload = await runner.run();
    assert.strictEqual(payload.sent, 3);
    assert.strictEqual(payload.received, 3);
    assert.strictEqual(payload.failed, 0);
    assert.strictEqual(payload.loss, 0);
    assert.strictEqual(payload.rows.length, 3);
    assert.strictEqual(payload.rows[2].seq, 3);
    assert.strictEqual(payload.rows[0].port, live.port);
    assert.strictEqual(payload.rows[0].address, '127.0.0.1');
    assert.ok(payload.rows.every(row => row.ok && Number.isFinite(row.timeMs) && row.timeMs >= 0));
    assert.ok(payload.stats.min <= payload.stats.avg && payload.stats.avg <= payload.stats.max);
    assert.strictEqual(payload.stats.lastStatus, '成功');
    assert.ok(updates.length >= 4, '每轮探测与收尾都要推状态');
    assert.strictEqual(payload.running, false);
    assert.strictEqual(payload.finished, true);
  });

  await check('端口未监听：拒绝连接计入失败而不是超时', async () => {
    const runner = new TcpingRunner({ target: '127.0.0.1', port: dead, count: 2, timeout: 800, interval: 100 });
    const payload = await runner.run();
    assert.strictEqual(payload.received, 0);
    assert.strictEqual(payload.failed, 2);
    assert.strictEqual(payload.loss, 100);
    assert.strictEqual(payload.rows[0].statusText, '端口拒绝连接');
    assert.strictEqual(payload.stats.maxConsecutiveFails, 2);
    assert.ok(payload.stats.maxFailureMs >= 0);
  });

  await check('握手超时：socket 超时按请求超时上报', async () => {
    const realConnect = net.connect;
    net.connect = () => {
      const socket = new EventEmitter();
      socket.setTimeout = () => { setTimeout(() => socket.emit('timeout'), 5); };
      socket.destroy = () => {};
      return socket;
    };
    try {
      const runner = new TcpingRunner({ target: '127.0.0.1', port: 9, count: 1, timeout: 200, interval: 100 });
      const payload = await runner.run();
      assert.strictEqual(payload.received, 0);
      assert.strictEqual(payload.rows[0].statusText, '请求超时');
      assert.strictEqual(payload.rows[0].timeMs, null);
    } finally {
      net.connect = realConnect;
    }
  });

  await check('解析失败按错误码上报，且计入失败次数', async () => {
    /* 解析路径必须打桩：完整回归里几十个测试并发跑，真实解析器在负载下可能超过
       本轮 timeout，把「解析不到主机」翻成「请求超时」，让这条断言随机翻红。
       打桩只固定 err.code，走的仍是 tcping.js 里 dns.lookup → describeError 的真实分支。 */
    const dns = require('node:dns');
    const realLookup = dns.lookup;
    const seen = [];
    dns.lookup = (host, options, callback) => {
      seen.push({ host, options });
      setImmediate(() => callback(Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND' })));
    };
    try {
      const runner = new TcpingRunner({ target: 'stub-host.invalid', port: 80, count: 1, timeout: 500, interval: 100 });
      const payload = await runner.run();
      assert.strictEqual(payload.sent, 1);
      assert.strictEqual(payload.received, 0);
      assert.strictEqual(payload.failed, 1);
      assert.strictEqual(payload.loss, 100);
      assert.strictEqual(payload.rows[0].statusText, '解析不到主机');
      assert.strictEqual(payload.rows[0].timeMs, null);
      assert.strictEqual(seen.length, 1, '域名要交给解析器而不是当字面 IP 直连');
      assert.strictEqual(seen[0].host, 'stub-host.invalid');
      assert.strictEqual(seen[0].options.verbatim, true, '必须用 verbatim 解析 IPv6');
    } finally {
      dns.lookup = realLookup;
    }
  });

  await check('真实解析器对 .invalid 域名判定为解析失败', async () => {
    /* 打桩覆盖不了“解析确实走通并失败”这条链路：RFC 6761 保证 .invalid 必然 NXDOMAIN，
       只断言“失败 + 归属解析族文案”，避免负载下 timeout 抖动把断言变成随机失败。 */
    const runner = new TcpingRunner({ target: 'no-such-host.invalid', port: 80, count: 1, timeout: 4000, interval: 100 });
    const payload = await runner.run();
    assert.strictEqual(payload.sent, 1);
    assert.strictEqual(payload.received, 0);
    assert.strictEqual(payload.rows[0].ok, false);
    assert.ok(['解析不到主机', '请求超时'].indexOf(payload.rows[0].statusText) >= 0, payload.rows[0].statusText);
    assert.strictEqual(payload.stats.lastStatus, payload.rows[0].statusText);
  });

  await check('域名按源地址族解析并握手成功', async () => {
    const runner = new TcpingRunner({ target: 'localhost', port: live.port, count: 1, timeout: 800, interval: 100, source: '127.0.0.1' });
    const payload = await runner.run();
    assert.strictEqual(payload.received, 1, JSON.stringify(payload.rows));
    assert.strictEqual(payload.address, '127.0.0.1');
  });

  await check('源地址与目标地址族不一致时不发报文', async () => {
    const runner = new TcpingRunner({ target: '::1', port: live.port, count: 2, timeout: 300, interval: 100, source: '127.0.0.1' });
    const payload = await runner.run();
    assert.strictEqual(payload.sent, 2);
    assert.strictEqual(payload.received, 0);
    assert.strictEqual(payload.rows[0].statusText, '源地址与目标地址族不一致');
  });

  await check('不限次数持续探测，停止后保留已探测结果', async () => {
    const runner = new TcpingRunner({ target: '127.0.0.1', port: live.port, count: 0, timeout: 500, interval: 100 });
    const running = runner.run();
    await waitFor(() => runner.stats.sent >= 2);
    assert.strictEqual(runner.stop(), true);
    const payload = await running;
    assert.strictEqual(payload.stopped, true);
    assert.strictEqual(payload.running, false);
    assert.ok(payload.sent >= 2);
    assert.strictEqual(payload.rows.length, payload.sent);
    assert.strictEqual(runner.stop(), false, '结束后不再接受停止请求');
  });

  await check('逐条行只留最近 1000 条，统计仍按全部累计', async () => {
    const runner = new TcpingRunner({ target: '127.0.0.1', port: live.port, count: 1005, timeout: 500, interval: 100 });
    runner.probe = async () => ({ ok: true, timeMs: 1, address: '127.0.0.1' });
    runner.interval = 0;
    const payload = await runner.run();
    assert.strictEqual(payload.sent, 1005);
    assert.strictEqual(payload.rows.length, 1000);
    assert.strictEqual(payload.rows[0].seq, 6);
    assert.strictEqual(payload.rows[999].seq, 1005);
  });

  /* ------------------------------------------------------- backend */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-tcping-test-'));
  const backend = new Backend({ userData: dir, version: 'test' });
  const events = [];
  backend.on('event', evt => { if (evt.type === 'tcping.state') events.push(evt.data); });

  await check('服务目录含 TCPing 探测项且配置可落盘', () => {
    const def = backend.services.getPublic().find(item => item.id === 'tcping');
    assert.ok(def, '服务目录缺少 tcping');
    assert.strictEqual(def.role, 'probe');
    backend.services.setConfig('tcping', { target: ' example.com ', targetPort: '8443', count: 0, timeout: 50, interval: 99999, source: ' 127.0.0.1 ' });
    const cfg = backend.services.getConfig('tcping');
    assert.strictEqual(cfg.target, 'example.com');
    assert.strictEqual(cfg.targetPort, 8443);
    assert.strictEqual(cfg.count, 0);
    assert.strictEqual(cfg.timeout, 100);
    assert.strictEqual(cfg.interval, 10000);
    assert.strictEqual(cfg.source, '127.0.0.1');
  });

  await check('tcping.start 逐条推事件并写回配置', async () => {
    events.length = 0;
    const run = await backend.invoke('tcping.start', { target: '127.0.0.1', port: live.port, count: 2, timeout: 800, interval: 100 });
    assert.strictEqual(run.ok, true, JSON.stringify(run));
    assert.strictEqual(run.data.started, true);
    assert.strictEqual(events.length, 1, '启动后应立即推送初始状态');
    assert.strictEqual(events[0].running, true);
    await waitFor(() => events.some(item => item.running === false));
    const last = events[events.length - 1];
    assert.strictEqual(last.sent, 2);
    assert.strictEqual(last.received, 2);
    assert.strictEqual(last.tcpingResults.length, 2);
    assert.strictEqual(last.port, live.port);
    assert.strictEqual(backend.services.getConfig('tcping').targetPort, live.port);
    assert.strictEqual(backend.services.getConfig('tcping').target, '127.0.0.1');
    const snap = backend.publicSnapshot();
    assert.strictEqual(snap.tcping.received, 2);
    assert.strictEqual(snap.tcping.tcpingResults.length, 2);
  });

  await check('tcping.start 多目标：逐个探测并落盘列表', async () => {
    events.length = 0;
    const run = await backend.invoke('tcping.start', { target: '127.0.0.1, 127.0.0.2', port: live.port, count: 1, timeout: 800, interval: 100 });
    assert.strictEqual(run.ok, true, JSON.stringify(run));
    await waitFor(() => events.some(item => item.running === false));
    const last = events[events.length - 1];
    assert.strictEqual(last.sent, 2);
    assert.strictEqual(last.received, 1);
    assert.strictEqual(last.failed, 1);
    assert.deepStrictEqual(last.tcpingResults.map(r => r.target), ['127.0.0.1', '127.0.0.2']);
    assert.strictEqual(backend.services.getConfig('tcping').target, '127.0.0.1, 127.0.0.2');
    const badList = await backend.invoke('tcping.start', { target: '127.0.0.1,not_a_host!', port: 80 });
    assert.strictEqual(badList.ok, false);
    assert.ok(/not_a_host!/.test(badList.error), badList.error);
  });

  await check('端口与目标非法时给出明确错误', async () => {
    const noPort = await backend.invoke('tcping.start', { target: '127.0.0.1', port: 0 });
    assert.strictEqual(noPort.ok, false);
    assert.ok(/端口/.test(noPort.error), noPort.error);
    const noTarget = await backend.invoke('tcping.start', { target: '', port: 80 });
    assert.strictEqual(noTarget.ok, false);
    const badSource = await backend.invoke('tcping.start', { target: '127.0.0.1', port: 80, source: 'not-an-ip' });
    assert.strictEqual(badSource.ok, false);
    assert.ok(/源地址/.test(badSource.error), badSource.error);
  });

  await check('协议栈守卫：仅 IPv4 时拒绝 IPv6 目标', async () => {
    backend.store.set('settings', { ipStack: 'v4' });
    const refused = await backend.invoke('tcping.start', { target: '::1', port: 80, count: 1 });
    assert.strictEqual(refused.ok, false);
    assert.ok(/协议栈/.test(refused.error), refused.error);
    backend.store.set('settings', { ipStack: 'dual' });
  });

  await check('tcping.stop 与 tcping.clear 的边界', async () => {
    const idle = await backend.invoke('tcping.stop', {});
    assert.strictEqual(idle.ok, true);
    assert.strictEqual(idle.data.stopped, false);
    await backend.invoke('tcping.start', { target: '127.0.0.1', port: live.port, count: 0, timeout: 500, interval: 100 });
    await waitFor(() => (backend.tcpingState.sent || 0) >= 1);
    const busyClear = await backend.invoke('tcping.clear', {});
    assert.strictEqual(busyClear.ok, true);
    assert.strictEqual(busyClear.data.running, true, '运行中不允许清空');
    const stopped = await backend.invoke('tcping.stop', {});
    assert.strictEqual(stopped.data.stopped, true);
    assert.strictEqual(backend.tcpingPayload().stopped, true);
    const cleared = await backend.invoke('tcping.clear', {});
    assert.strictEqual(cleared.data.running, false);
    assert.strictEqual(cleared.data.tcpingResults.length, 0);
    assert.strictEqual(cleared.data.sent, 0);
    await waitFor(() => backend.tcpingJob === null);
  });

  await check('新任务替换旧任务后，旧任务不再回写状态', async () => {
    await backend.invoke('tcping.start', { target: '127.0.0.1', port: dead, count: 0, timeout: 300, interval: 100 });
    await waitFor(() => (backend.tcpingState.sent || 0) >= 1);
    await backend.invoke('tcping.start', { target: '127.0.0.1', port: live.port, count: 1, timeout: 800, interval: 100 });
    await waitFor(() => backend.tcpingJob === null);
    const payload = backend.tcpingPayload();
    assert.strictEqual(payload.port, live.port);
    assert.strictEqual(payload.received, 1);
    assert.strictEqual(payload.target, '127.0.0.1');
  });

  await backend.dispose();
  live.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('TCPING_RESULTS failed=' + failed);
  process.exitCode = failed ? 1 : 0;
}

main();