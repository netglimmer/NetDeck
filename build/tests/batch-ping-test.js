'use strict';
/* Unit tests for the PingInfoView-style batch runner: output parsing,
   per-host statistics, concurrent workers and cancellation. No network and no
   real ping process (echo() is replaced). */
const assert = require('assert');
const { BatchPingRunner, parseReply, describeFailure, buildArgs } = require('../../netdeck/desktop/real/batch-ping.js');

let failed = 0;
function check(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.then(
        () => console.log('PASS ' + name),
        err => { failed += 1; console.log('FAIL ' + name + '  → ' + (err && err.message)); }
      );
    }
    console.log('PASS ' + name);
  } catch (err) {
    failed += 1;
    console.log('FAIL ' + name + '  → ' + (err && err.message));
  }
}

async function main() {
await check('中文 Windows 成功输出解析 RTT/TTL/地址', () => {
  const out = parseReply('来自 223.5.5.5 的回复: 字节=32 时间=7ms TTL=116');
  assert.deepStrictEqual(out, { ok: true, timeMs: 7, ttl: 116, address: '223.5.5.5' });
});

await check('英文输出与 <1ms 解析', () => {
  const out = parseReply('Reply from 1.1.1.1: bytes=32 time<1ms TTL=57');
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.timeMs, 1);
  assert.strictEqual(out.ttl, 57);
  assert.strictEqual(out.address, '1.1.1.1');
});

await check('无 TTL 的 IPv6 回复按 RTT 判定成功', () => {
  const zh = parseReply('来自 ::1 的回复: 时间<1ms');
  assert.deepStrictEqual(zh, { ok: true, timeMs: 1, ttl: null, address: '::1' });
  const en = parseReply('Reply from 2001:db8::1: time=2ms');
  assert.strictEqual(en.ok, true);
  assert.strictEqual(en.ttl, null);
  assert.strictEqual(en.address, '2001:db8::1');
});

await check('TTL 过期但没有 RTT 不算成功', () => {
  const out = parseReply('Reply from 10.0.0.1: TTL expired in transit.');
  assert.strictEqual(out.ok, false);
});

await check('Linux 失败统计行的 time 0ms 不再被当作回复', () => {
  const lost = [
    'PING 192.0.2.1 (192.0.2.1) 56(84) bytes of data.',
    '',
    '--- 192.0.2.1 ping statistics ---',
    '1 packets transmitted, 0 received, 100% packet loss, time 0ms'
  ].join('\n');
  assert.strictEqual(parseReply(lost).ok, false, '100% 丢包必须判为失败');
  assert.strictEqual(parseReply('1 packets transmitted, 1 received, 0% packet loss, time 0ms').ok, false,
    '统计行没有回复正文，不能单独作为成功依据');
  const unreachable = [
    'From 192.168.1.1 icmp_seq=1 Destination Host Unreachable',
    '1 packets transmitted, 0 received, +1 errors, 100% packet loss, time 0ms'
  ].join('\n');
  assert.strictEqual(parseReply(unreachable).ok, false);
});

await check('Linux IPv4/IPv6 回复行解析 RTT/TTL/地址', () => {
  const v4 = parseReply([
    'PING 127.0.0.1 (127.0.0.1) 56(84) bytes of data.',
    '64 bytes from 127.0.0.1: icmp_seq=1 ttl=64 time=0.045 ms',
    '',
    '--- 127.0.0.1 ping statistics ---',
    '1 packets transmitted, 1 received, 0% packet loss, time 0ms'
  ].join('\n'));
  assert.deepStrictEqual(v4, { ok: true, timeMs: 0.045, ttl: 64, address: '127.0.0.1' });
  const v6 = parseReply('64 bytes from ::1: icmp_seq=1 ttl=64 time=0.041 ms');
  assert.strictEqual(v6.ok, true);
  assert.strictEqual(v6.address, '::1');
  assert.strictEqual(v6.timeMs, 0.041);
});

await check('超时与不可达给出可读原因', () => {
  assert.strictEqual(describeFailure('请求超时。', 1), '请求超时');
  assert.strictEqual(describeFailure('无法访问目标主机。', 1), '目标不可达');
  assert.strictEqual(describeFailure('Request timed out.', 1), '请求超时');
  assert.strictEqual(describeFailure('Ping 请求找不到主机 nope.', 1), '解析不到主机');
  assert.strictEqual(describeFailure('1 packets transmitted, 0 received, 100% packet loss, time 0ms', 1), '无响应');
});

await check('ping 参数按平台生成', () => {
  const args = buildArgs('10.1.1.1', 32, 1500);
  if (process.platform === 'win32') assert.deepStrictEqual(args, ['-n', '1', '-l', '32', '-w', '1500', '10.1.1.1']);
  else assert.deepStrictEqual(args, ['-c', '1', '-W', '2', '-s', '32', '10.1.1.1']);
});

await check('指定 IPv4/IPv6 源地址时按平台生成 -S / -I', () => {
  const v4 = buildArgs('10.1.1.1', 32, 1500, '10.1.1.9');
  const v6 = buildArgs('2001:db8::1', 32, 1500, '2001:db8::9');
  if (process.platform === 'win32') {
    assert.deepStrictEqual(v4, ['-n', '1', '-l', '32', '-w', '1500', '-4', '-S', '10.1.1.9', '10.1.1.1']);
    assert.deepStrictEqual(v6, ['-n', '1', '-l', '32', '-w', '1500', '-6', '-S', '2001:db8::9', '2001:db8::1']);
  } else {
    assert.deepStrictEqual(v4, ['-c', '1', '-W', '2', '-s', '32', '-4', '-I', '10.1.1.9', '10.1.1.1']);
    assert.deepStrictEqual(v6, ['-c', '1', '-W', '2', '-s', '32', '-6', '-I', '2001:db8::9', '2001:db8::1']);
  }
});

await check('禁用的目标不发起探测，仍计入完成数', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 2, interval: 100, workers: 2, disabled: ['10.0.0.2'] });
  const calls = [];
  runner.echo = async target => { calls.push(target); return { ok: true, timeMs: 1, ttl: 64, address: target }; };
  const payload = await runner.run();
  assert.deepStrictEqual(calls, ['10.0.0.1', '10.0.0.1']);
  assert.strictEqual(payload.rows[1].state, 'disabled');
  assert.strictEqual(payload.rows[1].sent, 0);
  assert.strictEqual(payload.disabled, 1);
  assert.strictEqual(payload.enabled, 1);
  assert.strictEqual(payload.done, 2);
});

await check('运行中禁用只终止该目标，其余目标不受影响', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 5, interval: 100, workers: 1 });
  runner.echo = async target => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: true, timeMs: 2, ttl: 64, address: target };
  };
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 30));
  runner.setDisabled('10.0.0.1', true);
  const payload = await running;
  assert.strictEqual(payload.rows[0].disabled, true);
  assert.strictEqual(payload.rows[0].state, 'disabled');
  assert.ok(payload.rows[0].sent < 5, '被禁用目标不应继续探测');
  assert.strictEqual(payload.rows[1].received, 5, '其他目标应完整探测');
});

await check('运行中重新启用会补发剩余次数', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 2, interval: 100, workers: 1, disabled: ['10.0.0.1'] });
  runner.echo = async target => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: true, timeMs: 2, ttl: 64, address: target };
  };
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 30));
  runner.setDisabled('10.0.0.1', false);
  const payload = await running;
  assert.strictEqual(payload.rows[0].disabled, false);
  assert.strictEqual(payload.rows[0].received, 2, '重新启用后应补齐剩余探测');
});

await check('逐次回包统计、连败与最长故障', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 4, interval: 100, workers: 2 });
  const seq = [0, 1, 1, 0];
  let cursor = 0;
  runner.echo = async target => {
    if (target === '10.0.0.2') return { ok: false, error: '请求超时' };
    const ok = seq[cursor++] === 0;
    return ok ? { ok: true, timeMs: 5 + cursor, ttl: 64, address: target } : { ok: false, error: '请求超时' };
  };
  const payload = await runner.run();
  const [a, b] = payload.rows;
  assert.strictEqual(payload.finished, true);
  assert.strictEqual(payload.sent, 8);
  assert.strictEqual(payload.received, 2);
  assert.strictEqual(a.state, 'partial');
  assert.strictEqual(a.received, 2);
  assert.strictEqual(a.failed, 2);
  assert.strictEqual(a.loss, 50);
  assert.strictEqual(a.maxConsecutiveFails, 2);
  assert.ok(a.maxFailureMs >= 80, '连续失败应累计时间：' + a.maxFailureMs);
  assert.ok(a.min != null && a.max != null && a.avg != null);
  assert.strictEqual(b.state, 'fail');
  assert.strictEqual(b.received, 0);
  assert.strictEqual(b.consecutiveFails, 4);
  assert.strictEqual(b.loss, 100);
  assert.strictEqual(a.lastStatus, '成功');
  assert.strictEqual(b.lastStatus, '请求超时');
  assert.ok(b.maxFailureMs >= 180, '整机离线应记录最长故障：' + b.maxFailureMs);
});

await check('停止会结束工作线程并把未完成行标记为已停止', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2', '10.0.0.3'], count: 5, interval: 400, workers: 1 });
  runner.echo = () => new Promise(resolve => setTimeout(() => resolve({ ok: true, timeMs: 1, ttl: 64, address: '10.0.0.1' }), 80));
  const running = runner.run();
  setTimeout(() => runner.stop(), 20);
  const payload = await running;
  assert.strictEqual(payload.stopped, true);
  assert.strictEqual(payload.running, false);
  assert.strictEqual(payload.done, 3);
  payload.rows.forEach(row => assert.strictEqual(row.state, 'stopped'));
});

await check('批量次数上限放开：200 次保留，超过 10000 才截断', () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1'], count: 200 });
  assert.strictEqual(runner.count, 200, '200 次不应被截到 50');
  assert.strictEqual(new BatchPingRunner({ targets: ['10.0.0.1'], count: 50000 }).count, 10000);
});

await check('次数为 0 时每台目标持续探测，直到停止', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 0, interval: 100, workers: 2 });
  assert.strictEqual(runner.count, 0, '0 应表示不限次数');
  runner.echo = async target => ({ ok: true, timeMs: 1, ttl: 64, address: target });
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.strictEqual(runner.finished, false, '未停止时批量任务应保持运行');
  assert.ok(runner.sent >= 4, '无限制模式应持续发送：' + runner.sent);
  assert.ok(runner.rows.every(row => row.state === 'running'), '目标应处于探测中');
  runner.stop();
  const payload = await running;
  assert.strictEqual(payload.stopped, true);
  assert.strictEqual(payload.running, false);
  assert.strictEqual(payload.count, 0);
  payload.rows.forEach(row => assert.strictEqual(row.state, 'stopped'));
  assert.ok(payload.sent >= 4);
});

await check('无限模式中禁用某个目标只停止该目标', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1', '10.0.0.2'], count: 0, interval: 100, workers: 2 });
  runner.echo = async target => ({ ok: true, timeMs: 1, ttl: 64, address: target });
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 150));
  runner.setDisabled('10.0.0.1', true);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.strictEqual(runner.rows[0].state, 'disabled');
  assert.strictEqual(runner.rows[0].disabled, true);
  assert.strictEqual(runner.finished, false, '其余目标应继续探测');
  runner.stop();
  const payload = await running;
  assert.strictEqual(payload.rows[0].state, 'disabled');
  assert.strictEqual(payload.rows[1].state, 'stopped');
});

await check('run 返回后不再接受停止请求', async () => {
  const runner = new BatchPingRunner({ targets: ['10.0.0.1'], count: 1, interval: 100, workers: 1 });
  runner.echo = async () => ({ ok: true, timeMs: 2, ttl: 64, address: '10.0.0.1' });
  await runner.run();
  assert.strictEqual(runner.stop(), false);
});

console.log('BATCH_PING_RESULTS failed=' + failed);
process.exitCode = failed ? 1 : 0;
}

main();
