'use strict';
/* SpeedTest Worker 代理回归：懒启动、方法白名单、配置 IPC、回环 1 Mbps 事件、
   getRetransSegs 回调桥接、dispose 重建与 Worker 终止。所有调用均有界超时。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SpeedTestWorkerClient } = require('../../netdeck/desktop/real/speedtest-worker-client');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, timeout, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' 超时（' + timeout + ' ms）')), timeout);
    Promise.resolve(promise).then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}

function nextEvent(emitter, type, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(type, onEvent);
      reject(new Error('等待 ' + type + ' 事件超时（' + timeout + ' ms）'));
    }, timeout);
    function onEvent(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    emitter.once(type, onEvent);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-speedtest-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function trackedClient(t, dir, options = {}) {
  const client = new SpeedTestWorkerClient({ dataDir: dir, ...options });
  t.after(async () => {
    try {
      await withTimeout(client.dispose(), 6000, '测试清理 dispose');
    } catch (err) {
      client.forceClose();
      throw err;
    }
  });
  return client;
}

function resourceSignature() {
  const handles = process._getActiveHandles().map(handle => String(handle.constructor && handle.constructor.name));
  const requests = process._getActiveRequests().map(request => String(request.constructor && request.constructor.name));
  return { handles: handles.sort(), requests: requests.sort() };
}

test('Worker 懒启动，未使用及 dispose 不 spawn；白名单拒绝原型属性', { timeout: 8000 }, async t => {
  const before = resourceSignature();
  const client = trackedClient(t, tempDir(t));
  assert.equal(client.session, null, '构造代理不得创建 Worker');
  assert.equal(client.pending.size, 0);
  assert.equal(client.retransRequests.size, 0);

  for (const method of ['constructor', 'prototype', '__proto__', 'toString', 'unknownMethod']) {
    await assert.rejects(
      withTimeout(client.invoke(method, []), 2000, '白名单拒绝 ' + method),
      err => err.code === 'SPEEDTEST_METHOD_NOT_ALLOWED' && err.retryable === false,
      method + ' 必须在白名单检查处被拒绝'
    );
    assert.equal(client.session, null, '被拒绝的方法不得触发懒启动');
  }

  await withTimeout(client.dispose(), 2000, '未使用代理 dispose');
  assert.equal(client.session, null, '未使用代理 dispose 不得创建 Worker');
  assert.deepEqual(resourceSignature(), before, '构造、拒绝调用和未使用 dispose 不新增活动资源');
});

test('Worker getConfig/updateConfig、TCP 1 Mbps 回环及 state/tick/done/Retr 桥接', { timeout: 20000 }, async t => {
  const dir = tempDir(t);
  const port = await freePort();
  let retransCalls = 0;
  const client = trackedClient(t, dir, {
    getStack: () => 'v4',
    getRetransSegs: async () => {
      retransCalls += 1;
      await sleep(1);
      return 1000 + retransCalls * 2;
    }
  });
  const events = { state: [], config: [], tick: [], done: [], 'peer-report': [] };
  for (const type of Object.keys(events)) client.on(type, payload => events[type].push(payload));

  const configured = await withTimeout(client.updateConfig({
    port, bind: '127.0.0.1', host: '127.0.0.1', protocol: 'tcp',
    duration: 1, parallel: 1, mode: 'throttle', bitrate: 1, tcpBlock: 65536,
    udpMode: 'rate', udpPps: 4, udpBurst: 2, udpWindow: 32, adaptive: false
  }), 6000, 'updateConfig');
  assert.equal(configured.port, port);
  assert.equal(configured.bitrate, 1);
  assert.equal(configured.udpMode, 'rate');
  assert.equal(configured.udpPps, 4);
  assert.equal(configured.udpBurst, 2);
  assert.equal(configured.udpWindow, 32);
  assert.equal(configured.adaptive, false);
  assert.ok(events.config.some(item => item.port === port && item.bitrate === 1), 'config 事件应经 Worker 转发');

  const config = await withTimeout(client.getConfig(), 6000, 'getConfig');
  assert.equal(config.protocol, 'tcp');
  assert.equal(config.duration, 1);
  assert.equal(config.parallel, 1);
  assert.equal(config.udpPps, 4);
  const initialState = await withTimeout(client.getState(), 6000, 'getState');
  assert.equal(initialState.server.running, false);
  assert.equal(initialState.client.running, false);

  const startedServer = await withTimeout(client.startServer({ port, bind: '127.0.0.1' }), 6000, 'startServer');
  assert.equal(startedServer.running, true);
  assert.deepEqual(startedServer.endpoints, [
    { protocol: 'tcp', port }, { protocol: 'udp', port }
  ]);
  assert.ok(events.state.some(item => item.server.running === true), 'startServer 的 state 事件必须转发');

  const donePromise = nextEvent(client, 'done', 10000);
  const startedClient = await withTimeout(client.startClient({
    host: '127.0.0.1', port, protocol: 'tcp', duration: 1, parallel: 1,
    mode: 'throttle', bitrate: 1, tcpBlock: 65536
  }), 6000, 'startClient');
  assert.equal(startedClient.started, true);
  assert.equal(startedClient.bitrate, 1);
  const report = await donePromise;
  assert.equal(report.protocol, 'tcp');
  assert.equal(report.targetMbps, 1);
  assert.ok(report.client.avgMbps >= 0.75 && report.client.avgMbps <= 1.25,
    'Worker 回环 TCP 应保持 1 Mbps pacing，实测 ' + report.client.avgMbps);
  assert.ok(report.server && report.server.bytes > 0, 'done 必须带回服务端实收统计');
  assert.ok(events.state.some(item => item.client.running === true), '运行中的 client state 必须转发');
  const clientTicks = events.tick.filter(item => item.role === 'client' && item.protocol === 'tcp');
  assert.ok(clientTicks.length >= 1, '至少转发一个客户端 tick');
  assert.ok(clientTicks.every(item => item.bitrate === 1 && item.targetMbps === 1), 'tick 必须保留 1 Mbps 目标');
  assert.ok(events.tick.some(item => item.role === 'server' && Array.isArray(item.peers)), '服务端 tick 必须转发');
  assert.ok(events['peer-report'].some(item => item.protocol === 'tcp'), 'peer-report 必须转发');

  assert.ok(retransCalls >= 2, 'getRetransSegs 必须由 Worker 请求跨线程回调：' + retransCalls);
  assert.ok(report.retransmits > 0, '回调值应进入 done 的 retransmits');
  assert.ok(report.intervals.filter(row => row.stream === 'SUM').some(row => row.retr > 0),
    '回调增量应进入 SUM 区间 Retr 列');
  const finalState = await withTimeout(client.getState(), 6000, '完成后 getState');
  assert.equal(finalState.client.running, false);
  assert.equal(finalState.lastReport.id, report.id);

  const oldSession = client.getSession();
  await withTimeout(client.dispose(), 6000, 'dispose');
  assert.equal(client.session, null, 'dispose 后必须释放会话');
  assert.equal(client.pending.size, 0);
  assert.equal(client.retransRequests.size, 0);
  assert.equal(oldSession.ready, true);

  const rebuiltConfig = await withTimeout(client.getConfig(), 6000, 'dispose 后重建');
  assert.notEqual(client.getSession(), oldSession, 'dispose 后的新调用必须创建新 Worker');
  assert.equal(client.getSession().ready, true);
  assert.equal(rebuiltConfig.bitrate, 1, '重建后配置仍可读取');
  assert.equal(rebuiltConfig.running, false, 'dispose 已停止旧 Worker 的服务');
});

test('Worker 异常终止会拒绝在途调用，随后可再次重建', { timeout: 15000 }, async t => {
  const client = trackedClient(t, tempDir(t), { getStack: () => 'v4' });
  await withTimeout(client.getState(), 6000, '首次 getState');
  const oldSession = client.getSession();
  assert.ok(oldSession && oldSession.ready);

  const pending = client.getState();
  const termination = oldSession.worker.terminate();
  await assert.rejects(withTimeout(pending, 6000, '终止中的 getState'), err =>
    err.code === 'SPEEDTEST_WORKER_EXIT' || err.code === 'SPEEDTEST_WORKER_ERROR');
  await termination;
  assert.equal(client.session, null, 'Worker exit 必须清理代理会话');
  assert.equal(client.pending.size, 0, '异常终止不得留下在途调用');
  assert.equal(client.retransRequests.size, 0, '异常终止不得留下回调请求');

  const config = await withTimeout(client.getConfig(), 6000, '异常终止后重建');
  assert.notEqual(client.getSession(), oldSession);
  assert.equal(client.getSession().ready, true);
  assert.ok(config && typeof config.bitrate === 'number', '终止后的新调用应正常返回配置');
});
