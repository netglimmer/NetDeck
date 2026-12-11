'use strict';
/* 客户端“定时发送”不能把状态推送打成洪水。
   用户反馈：TCP/UDP 客户端配置持续发送后，调试服务页的启动/停止按钮一直闪烁，
   点不动。链路是：引擎每发一包就 emitState() → 渲染层每收到一次 services.state
   就整页重建 → 按钮节点在 mousedown 与 mouseup 之间被替换，click 永远不触发。

   这里守住引擎侧的两条下限：
     1) sendInterval 有 50ms 下限（0 仍是纯手动），界面同样口径校验；
     2) 每包一次的状态更新必须按 250ms 合并，而不是每包推一份全量清单。 */

const assert = require('node:assert');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceManager } = require('../../netdeck/desktop/real/services');
const { Store } = require('../../netdeck/desktop/real/store');

const results = [];
function ok(name) { results.push(name); console.error('· ' + name); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const probe = dgram.createSocket('udp4');
    probe.once('error', reject);
    probe.bind(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-loop-'));
  const services = new ServiceManager({ dataDir: dir, store: new Store(dir) });
  let udpPort = 0;
  let stateEvents = 0;
  services.on('state', () => { stateEvents += 1; });

  try {
    /* ---- 1. 定时间隔下限：过小的值必须被收敛，不能原样进 setInterval ---- */
    ['udp-client', 'tcp-client', 'smtp-client'].forEach(id => {
      services.setConfig(id, { sendInterval: 10 });
      const clamped = services.getConfig(id).sendInterval;
      assert.ok(clamped === 0 || clamped >= 50, id + ' 允许 10ms 定时间隔：' + clamped);
      assert.ok(clamped >= 50, id + ' 10ms 应收敛到 50ms 下限，实际 ' + clamped);
    });
    ok('客户端 sendInterval 有 50ms 下限');

    services.setConfig('udp-client', { sendInterval: 0 });
    assert.strictEqual(services.getConfig('udp-client').sendInterval, 0, '0 必须保持“仅手动发送”');
    services.setConfig('udp-client', { sendInterval: 250 });
    assert.strictEqual(services.getConfig('udp-client').sendInterval, 250, '合法值不得被改动');
    ok('sendInterval 的 0 与合法值原样保留');

    /* ---- 2. 高频发送期间状态推送必须合并 ---- */
    udpPort = await freeUdpPort();
    services.setConfig('udp', { bind: '127.0.0.1', port: udpPort, echo: 'raw', logPayload: true });
    await services.start('udp');
    services.setConfig('udp-client', {
      bind: '127.0.0.1', target: '127.0.0.1', targetPort: udpPort,
      sendInterval: 50, payload: 'NetDeck loop probe', payloadMode: 'TEXT', logPayload: true
    });
    await services.start('udp-client');

    stateEvents = 0;
    const started = Date.now();
    await wait(1200);
    const elapsed = Date.now() - started;
    const client = services.getPublic().find(item => item.id === 'udp-client');
    const sent = client ? client.sent : 0;
    assert.ok(sent >= 8, '定时发送没有真的发出去：' + elapsed + 'ms 内仅 ' + sent + ' 包');
    /* 50ms 间隔 → 约 24 包；每包一次推送会是 ~48 次（TX + 服务端 RX），
       合并后必须接近 1000/250 ≈ 4~6 次。留足抖动上限 16 次。 */
    assert.ok(stateEvents <= 16, '状态推送未合并：' + elapsed + 'ms 内推送 ' + stateEvents + ' 次（发送 ' + sent + ' 包）');
    ok('高频发送期间状态推送按 250ms 合并（' + stateEvents + ' 次 / ' + sent + ' 包）');

    /* ---- 3. 洪水期间停止必须立刻生效，且收尾状态一定推送出去 ---- */
    stateEvents = 0;
    await services.stop('udp-client');
    const afterStop = services.getPublic().find(item => item.id === 'udp-client');
    assert.strictEqual(afterStop.status, 'stopped', '停止后状态仍为 ' + afterStop.status);
    const frozen = afterStop.sent;
    await wait(400);
    const stillStopped = services.getPublic().find(item => item.id === 'udp-client');
    assert.strictEqual(stillStopped.sent, frozen, '停止后定时器仍在发包（' + frozen + ' → ' + stillStopped.sent + '）');
    assert.ok(stateEvents >= 1, '停止后没有推送最终状态，界面会停在“运行中”');
    ok('定时发送中可以立即停止，且收尾状态已推送');
  } finally {
    try { await services.stopAll(); } catch { }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('CLIENT_LOOP_PASSED ' + results.length);
})().catch(error => {
  console.error('CLIENT_LOOP_FAILED ' + (error && (error.stack || error.message)));
  process.exit(1);
});
