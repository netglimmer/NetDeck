'use strict';
/* Tests the streaming ping job in the real backend: one ICMP echo per bridge
   call, an event after every reply, stop between echoes, and stale-job
   isolation when a second run starts while the first is still in flight. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
      if (Date.now() - start > (timeout || 4000)) return reject(new Error('等待超时'));
      setTimeout(tick, 15);
    };
    tick();
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-ping-test-'));
  const backend = new Backend({ userData: dir, version: 'test' });
  const events = [];
  backend.on('event', evt => { if (evt.type === 'ping.state') events.push(evt.data); });

  let calls = 0;
  let delay = 40;
  let nextFail = false;
  /* Windows PowerShell unwraps a one-element array on return; exercise all
     three shapes the bridge may produce so a single echo is never read as
     packet loss again. */
  let shape = 'array';
  backend.system = {
    request: async (method, params) => {
      if (method !== 'ping') throw new Error('unexpected bridge call ' + method);
      calls += 1;
      assert.strictEqual(params.count, 1, '每一次桥接调用只应发送一个 echo');
      await sleep(delay);
      const row = nextFail
        ? { ok: false, status: 11010, timeMs: null, ttl: null, size: 32 }
        : { ok: true, status: 0, timeMs: 3.5, ttl: 64, size: 32, address: params.target };
      nextFail = false;
      if (shape === 'object') return row;
      if (shape === 'wrapped') return { rows: [row] };
      return [row];
    },
    close() {}
  };

  await check('逐条回包：每收到一行立刻推事件', async () => {
    events.length = 0;
    calls = 0;
    delay = 40;
    const run = await backend.invoke('ping.run', { target: '127.0.0.1', count: 3, interval: 100, timeout: 500, size: 32 });
    assert.strictEqual(run.ok, true);
    assert.strictEqual(run.data.started, true);
    assert.strictEqual(events.length, 1, '启动后应立即推送初始状态');
    assert.strictEqual(events[0].running, true);
    await waitFor(() => events.some(e => !e.running));
    const rows = backend.pingResults;
    assert.strictEqual(rows.length, 3);
    assert.deepStrictEqual(rows.map(r => r.seq), [1, 2, 3]);
    assert.strictEqual(calls, 3);
    const growth = events.filter(e => e.pingResults.length > 0).map(e => e.pingResults.length);
    assert.deepStrictEqual(growth.slice(0, 3), [1, 2, 3], '界面应按 1、2、3 行逐步增长');
    assert.strictEqual(events[events.length - 1].running, false);
    assert.strictEqual(events[events.length - 1].stopped, false);
    assert.strictEqual(events[events.length - 1].sent, 3);
    assert.strictEqual(events[events.length - 1].received, 3);
    const stats = events[events.length - 1].stats;
    assert.strictEqual(stats.sent, 3);
    assert.strictEqual(stats.received, 3);
    assert.strictEqual(stats.failed, 0);
    assert.strictEqual(stats.loss, 0);
    assert.strictEqual(stats.lastStatus, '成功');
    assert.strictEqual(stats.address, '127.0.0.1');
    assert.ok(stats.lastOkAt > 0);
  });

  await check('失败行按 IP_STATUS 保留，不丢失后续行', async () => {
    events.length = 0;
    nextFail = true;
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 2, interval: 100, timeout: 500, size: 32 });
    await waitFor(() => events.some(e => !e.running));
    assert.strictEqual(backend.pingResults.length, 2);
    assert.strictEqual(backend.pingResults[0].ok, false);
    assert.strictEqual(backend.pingResults[0].status, 11010);
    assert.strictEqual(backend.pingResults[1].ok, true);
    assert.strictEqual(events[events.length - 1].received, 1);
    const stats = backend.pingState.stats;
    assert.strictEqual(stats.failed, 1);
    assert.strictEqual(stats.consecutiveFails, 0);
    assert.strictEqual(stats.maxConsecutiveFails, 1);
    assert.ok(stats.lastFailAt > 0);
    assert.strictEqual(stats.lastStatus, '成功');
  });

  await check('停止探测：在途回包结束后标记 stopped', async () => {
    events.length = 0;
    delay = 180;
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 10, interval: 100, timeout: 500, size: 32 });
    await waitFor(() => backend.pingResults.length >= 1, 2000);
    const stop = await backend.invoke('ping.stop', {});
    assert.strictEqual(stop.data.stopped, true);
    await waitFor(() => events.some(e => e.running === false), 3000);
    const final = events[events.length - 1];
    assert.strictEqual(final.stopped, true);
    assert.ok(backend.pingResults.length < 10, '停止后不应继续发满次数');
    delay = 40;
  });

  await check('清空在探测期间被拒绝，结束后可清空', async () => {
    events.length = 0;
    delay = 120;
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 2, interval: 100, timeout: 500, size: 32 });
    await sleep(20);
    const blocked = await backend.invoke('ping.clear', {});
    assert.strictEqual(blocked.data.running, true, '运行期间清空必须被拒绝');
    await waitFor(() => events.some(e => !e.running), 3000);
    const cleared = await backend.invoke('ping.clear', {});
    assert.deepStrictEqual(cleared.data.pingResults, []);
    assert.strictEqual(cleared.data.running, false);
    delay = 40;
  });

  await check('新任务替换旧任务时，旧回包不能覆盖新结果', async () => {
    events.length = 0;
    delay = 250;
    await backend.invoke('ping.run', { target: '10.255.255.1', count: 4, interval: 1000, timeout: 800, size: 32 });
    await sleep(30);
    delay = 25;
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 2, interval: 100, timeout: 500, size: 32 });
    await waitFor(() => events.some(e => !e.running && e.target === '127.0.0.1'), 4000);
    await sleep(300);
    assert.ok(backend.pingResults.length <= 2, '旧任务的迟到回包不应追加');
    backend.pingResults.forEach(row => assert.strictEqual(row.target, '127.0.0.1'));
    delay = 40;
  });

  await check('桥接把单条回包解包成对象时仍算成功', async () => {
    events.length = 0;
    shape = 'object';
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 2, interval: 100, timeout: 500, size: 32 });
    await waitFor(() => events.some(e => !e.running));
    assert.strictEqual(backend.pingResults.length, 2);
    assert.ok(backend.pingResults.every(row => row.ok), '对象形态的回包不能被当成无响应');
    assert.strictEqual(events[events.length - 1].received, 2);
    shape = 'array';
  });

  await check('桥接返回 rows 包装时仍算成功', async () => {
    events.length = 0;
    shape = 'wrapped';
    await backend.invoke('ping.run', { target: '127.0.0.1', count: 2, interval: 100, timeout: 500, size: 32 });
    await waitFor(() => events.some(e => !e.running));
    assert.strictEqual(backend.pingResults.length, 2);
    assert.ok(backend.pingResults.every(row => row.ok));
    assert.strictEqual(events[events.length - 1].received, 2);
    shape = 'array';
  });

  await check('指定源地址时走系统 ping 并累计统计', async () => {
    events.length = 0;
    const seen = [];
    backend.pingEcho = async job => {
      seen.push({ target: job.address, source: job.source });
      return { ok: true, timeMs: 2, ttl: 64, address: job.address };
    };
    const run = await backend.invoke('ping.run', { target: '127.0.0.1', source: '127.0.0.2', count: 2, interval: 100, timeout: 500, size: 32 });
    assert.strictEqual(run.ok, true);
    assert.strictEqual(run.data.source, '127.0.0.2');
    await waitFor(() => events.some(e => !e.running));
    assert.deepStrictEqual(seen, [
      { target: '127.0.0.1', source: '127.0.0.2' },
      { target: '127.0.0.1', source: '127.0.0.2' }
    ]);
    const stats = backend.pingState.stats;
    assert.strictEqual(stats.sent, 2);
    assert.strictEqual(stats.received, 2);
    assert.strictEqual(stats.lastStatus, '成功');
    assert.strictEqual(stats.address, '127.0.0.1');
  });

  await check('源地址与目标地址族不一致时拒绝启动', async () => {
    const run = await backend.invoke('ping.run', { target: '::1', source: '127.0.0.2', count: 1, interval: 100, timeout: 500, size: 32 });
    assert.strictEqual(run.ok, false);
    assert.ok(/地址族/.test(run.error || ''), '应给出地址族不一致的原因：' + run.error);
  });

  await check('探测次数上限为 10000，75 次不再被截断为 20', async () => {
    const run = await backend.invoke('ping.run', { target: '127.0.0.1', count: 75, interval: 100, timeout: 500, size: 32 });
    assert.strictEqual(run.ok, true);
    assert.strictEqual(run.data.count, 75, '后端应保留 75 次而不是截到 20');
    assert.strictEqual(backend.pingState.count, 75);
    await backend.invoke('ping.stop', {});
    await waitFor(() => !backend.pingState.running);
  });

  await check('次数为 0 时持续探测，直到手动停止', async () => {
    events.length = 0;
    calls = 0;
    delay = 40;
    const run = await backend.invoke('ping.run', { target: '127.0.0.1', count: 0, interval: 100, timeout: 500, size: 32 });
    assert.strictEqual(run.ok, true);
    assert.strictEqual(run.data.count, 0, '0 应表示不限次数而不是默认 4 次');
    assert.strictEqual(backend.pingState.count, 0);
    await waitFor(() => backend.pingResults.length >= 4, 3000);
    assert.strictEqual(backend.pingState.running, true, '无限制模式应在多次回包后仍在运行');
    const stop = await backend.invoke('ping.stop', {});
    assert.strictEqual(stop.data.stopped, true);
    await waitFor(() => events.some(e => e.running === false), 3000);
    const final = events[events.length - 1];
    assert.strictEqual(final.stopped, true);
    assert.strictEqual(final.count, 0);
    assert.ok(final.sent >= 4);
  });

  await check('没有任务时停止是安全的', async () => {
    const out = await backend.invoke('ping.stop', {});
    assert.deepStrictEqual(out.data, { stopped: false, running: false });
  });

  try { await backend.dispose(); } catch { }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  console.log('PING_STREAM_RESULTS failed=' + failed);
  process.exitCode = failed ? 1 : 0;
}

main();
