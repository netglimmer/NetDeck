'use strict';
/* 带宽测速服务端并发接入压力测试。
   用户场景：PC1 开服务端，PC2/PC3 同时开客户端向 PC1 发包时出现“连接失败”，
   并且希望支撑几百个客户端同时打流。本用例只在本机回环上跑，不碰任何真实网段，
   并且一律按 1 Mbps 限速（遵守“验证期间不允许满速”的约定）：这里考核的是
   接入与握手的健壮性，不是极限带宽。

   两个阶段：
   A) 协议级并发握手：一次同时拉起 N 路“控制连接 + 数据连接”，只用 NDST1 握手，
      几乎不产生流量，专门看 accept / 握手 / 会话登记的失败率与失败原因。
   B) 真实客户端并发：M 个 SpeedTest 客户端实例同时 startClient（1 Mbps），
      看是否全部跑完、服务端是否按会话独立记账。 */
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { SpeedTest } = require('../../netdeck/desktop/real/speedtest');

const BURST = Number(process.env.ND_STRESS_BURST || 200);
const LIVE = Number(process.env.ND_STRESS_LIVE || 24);

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('PASS ' + name);
}
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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

/* 一路完整的客户端握手：控制连接发 start 等 ack，再开一条数据连接发 data 等 ready。
   与真实客户端一样分两条 TCP 连接，这样 accept 队列压力也一并考核。
   trafficMs 内数据连接持续写入（默认 0，几乎不产生流量），用来模拟“同时在发包”。 */
function handshake(port, index, options) {
  const opts = options || {};
  const keepMs = Number(opts.keepMs || 0);
  const timeoutMs = Number(opts.timeoutMs || 8000);
  const result = { index, stage: 'connect', ack: null, ready: null, error: '', control: null, data: null };
  return new Promise(resolve => {
    const settle = () => resolve(result);
    let done = false;
    const finish = () => { if (!done) { done = true; settle(); } };
    const timer = setTimeout(() => { result.error = result.error || ('超时于 ' + result.stage); finish(); }, timeoutMs);
    const control = net.connect({ host: '127.0.0.1', port });
    result.control = control;
    let pending = '';
    const parse = raw => {
      pending += raw.toString('utf8');
      const nl = pending.indexOf('\n');
      if (nl < 0) return null;
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      try { return JSON.parse(line); } catch { return null; }
    };
    control.once('error', err => { result.error = '控制连接错误 ' + ((err && err.code) || err.message); });
    control.once('close', () => {
      if (!result.ack) { result.error = result.error || '控制连接在 ack 之前被关闭'; clearTimeout(timer); finish(); }
    });
    control.once('connect', () => {
      result.stage = 'start';
      control.setNoDelay(true);
      control.write(JSON.stringify({
        v: 'NDST1', t: 'start', id: 'stress-' + index + '-' + Math.random().toString(36).slice(2, 10),
        protocol: 'tcp', duration: 30000, parallel: 1, token: 1000 + index, hostname: 'stress-' + index
      }) + '\n');
    });
    control.on('data', raw => {
      const msg = parse(raw);
      if (!msg) return;
      if (msg.t === 'ack' && !result.ack) {
        result.ack = msg;
        result.stage = 'data';
        const data = net.connect({ host: '127.0.0.1', port });
        result.data = data;
        let dpending = '';
        data.once('error', err => { result.error = '数据连接错误 ' + ((err && err.code) || err.message); });
        data.once('connect', () => {
          data.setNoDelay(true);
          data.write(JSON.stringify({ v: 'NDST1', t: 'data', id: msg.id, stream: 0 }) + '\n');
          if (keepMs > 0) {
            /* 1 Mbps 的持续写入：128 字节每 1ms，保持整段测试都在限速口径内。 */
            const block = Buffer.alloc(128);
            const stop = Date.now() + keepMs;
            const pump = () => {
              if (Date.now() > stop || data.destroyed) return;
              try { data.write(block); } catch { }
              setTimeout(pump, 1);
            };
            pump();
          }
        });
        data.on('data', raw2 => {
          dpending += raw2.toString('utf8');
          const nl = dpending.indexOf('\n');
          if (nl < 0) return;
          let dm = null;
          try { dm = JSON.parse(dpending.slice(0, nl)); } catch { return; }
          if (dm && dm.t === 'ready') {
            result.ready = dm;
            result.stage = 'ready';
            clearTimeout(timer);
            finish();
          } else if (dm && dm.t === 'error') {
            result.error = dm.error || '数据通道被拒绝';
            clearTimeout(timer);
            finish();
          }
        });
      } else if (msg.t === 'error') {
        result.error = msg.error || '服务端拒绝';
        clearTimeout(timer);
        finish();
      }
    });
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-speedtest-stress-'));
  const port = await freePort();
  const srv = new SpeedTest({ dataDir: path.join(dir, 'srv'), logger: () => { } });
  await srv.startServer({ port, bind: '127.0.0.1' });

  /* ---------- A) 协议级并发握手 ---------- */
  const startedAt = Date.now();
  const burst = await Promise.all(new Array(BURST).fill(0).map((_, i) => handshake(port, i, { keepMs: 0 })));
  const burstMs = Date.now() - startedAt;
  const failed = burst.filter(r => !r.ready);
  console.log('握手阶段：' + BURST + ' 路，成功 ' + (BURST - failed.length) + '，耗时 ' + burstMs + ' ms');
  if (failed.length) {
    const reasons = {};
    for (const f of failed) reasons[f.error || f.stage] = (reasons[f.error || f.stage] || 0) + 1;
    console.log('失败原因分布：' + JSON.stringify(reasons));
    console.log('失败样本：' + JSON.stringify(failed.slice(0, 5).map(f => ({ i: f.index, stage: f.stage, error: f.error }))));
  }
  assert.strictEqual(failed.length, 0, BURST + ' 路同时接入不应有任何一路失败，失败 ' + failed.length + ' 路');
  assert.strictEqual(srv.getState().server.sessions, BURST, '服务端会话数应与成功握手的客户端数一致');
  ok(BURST + ' 路客户端同时握手全部接入（无超时、无拒绝）');

  /* ---------- A2) 握手后再补一路：会话登记不能互相覆盖 ---------- */
  const extra = await handshake(port, BURST + 1, { keepMs: 0 });
  assert.ok(extra.ready, '会话表满负荷后新客户端仍要能接入：' + extra.error);
  ok('满载会话下新客户端仍能接入');

  /* 清掉这批“哑客户端”连接，让 B 阶段在干净的服务端上跑。 */
  for (const r of burst.concat([extra])) {
    if (r.data) { try { r.data.destroy(); } catch { } }
    if (r.control) { try { r.control.destroy(); } catch { } }
  }
  await sleep(600);
  for (const r of burst.concat([extra])) {
    if (r.control) { try { r.control.destroy(); } catch { } }
  }
  await sleep(1200);
  assert.strictEqual(srv.getState().server.sessions, 0, '断开后服务端会话要清零，实测 ' + srv.getState().server.sessions);
  ok(BURST + ' 路连接断开后服务端会话表干净回收');

  /* ---------- B) 真实客户端并发（1 Mbps 限速） ---------- */
  const clients = [];
  const doneEvents = [];
  for (let i = 0; i < LIVE; i += 1) {
    const c = new SpeedTest({ dataDir: path.join(dir, 'cli' + i), logger: () => { } });
    c.on('done', report => doneEvents.push(report));
    clients.push(c);
  }
  const startErrors = [];
  await Promise.all(clients.map((c, i) => c.startClient({
    host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 2, mode: 'throttle', bitrate: 1
  }).catch(err => { startErrors.push('客户端 ' + i + '：' + err.message); })));
  assert.strictEqual(startErrors.length, 0, LIVE + ' 路真实客户端同时启动不应有失败：' + startErrors.join(' | '));
  assert.strictEqual(srv.getState().server.sessions, LIVE, '服务端应看到 ' + LIVE + ' 路会话');
  await sleep(5200);
  assert.ok(doneEvents.length >= LIVE, '每路客户端都要收到自己的完成报告，实测 ' + doneEvents.length);
  const badReport = doneEvents.find(r => r.error || !(r.client && r.client.bytes > 0));
  assert.ok(!badReport, '并发下的完成报告必须完整：' + JSON.stringify(badReport && { error: badReport.error, host: badReport.host }));
  const totals = doneEvents.map(r => r.client.avgMbps);
  assert.ok(totals.every(v => v > 0.6 && v < 1.6), '每路限速仍要贴近 1 Mbps：' + totals.map(v => v.toFixed(2)).join(','));
  ok(LIVE + ' 路真实客户端并发跑完，各自限速 1 Mbps 且报告完整');

  await srv.stopServer();
  await srv.dispose();
  for (const c of clients) await c.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('SPEEDTEST_STRESS_PASSED ' + passed);
}

main().catch(err => {
  console.log('SPEEDTEST_STRESS_FAILED ' + (err && err.message));
  process.exitCode = 1;
});
