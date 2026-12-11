'use strict';
/* 带宽测速引擎与桥接接线测试：回环 TCP/UDP、多客户端并发、定额限速、错误路径、报告导出。
   回环发包以 1 Mbps 或更低为主，另保留 TCP 3 Mbps 非整数分片回归；绝不运行满速压测。
   UDP 同时覆盖 rate 与开环 pps 模式，PPS 用例带安全发包上限，防止回归时打满回环。 */
const assert = require('node:assert');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { SpeedTest, UDP_HEADER, DEFAULT_PORT, LEGACY_DEFAULT_PORT } = require('../../netdeck/desktop/real/speedtest');
const { Backend } = require('../../netdeck/desktop/real/backend');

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
function hasIPv6Loopback() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => probe.close(() => resolve(true)));
  });
}
function collect(emitter, types) {
  const got = {};
  for (const type of types) {
    got[type] = [];
    emitter.on(type, data => got[type].push(data));
  }
  return got;
}
function controlLine(message) {
  return JSON.stringify({ v: 'NDST1', ...message }) + '\n';
}
function monoNow() {
  return Number(process.hrtime.bigint()) / 1e6;
}
function udpPacket(token, stream, flags, seq, size = 100) {
  const packet = Buffer.alloc(Math.max(UDP_HEADER, size));
  packet.write('NDU1', 0, 4, 'ascii');
  packet.writeUInt32BE(token, 4);
  packet[8] = stream;
  packet[9] = flags;
  packet.writeUInt32BE(seq, 10);
  packet.writeDoubleBE(Date.now(), 14);
  return packet;
}
function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}
async function until(condition, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(10);
  }
  throw new Error('condition timeout');
}
/* 1 Mbps 是本用例唯一的发送节奏：任何明显偏离 1 的均值都说明节奏控制或计量口径坏了。 */
function assertOneMbps(value, name) {
  assert.ok(value > 0.6 && value < 1.6, name + ' 应贴近 1 Mbps，实测 ' + value);
}
/* 完成报告的均值按 ±3% 收紧：限速模式下“发多少就是多少”是引擎的核心承诺。 */
function assertRate(value, target, tolPct, name) {
  const diff = Math.abs(Number(value) - target) / target * 100;
  assert.ok(Number.isFinite(diff) && diff <= tolPct,
    name + ' 应贴近 ' + target + ' Mbps（±' + tolPct + '%），实测 ' + value + '（偏差 ' + diff.toFixed(2) + '%）');
}
/* 低 PPS 回归也必须防住“pacing 失效后瞬间打满回环”。只包住客户端的 dgram.send：
   超过安全配额就取消任务并让回执报错，marker 始终放行，以便正常收尾。 */
function guardUdpPacketCount(client, maxPackets) {
  const originalCreate = dgram.createSocket;
  let submitted = 0;
  dgram.createSocket = function (...args) {
    const socket = originalCreate.apply(this, args);
    const originalSend = socket.send;
    socket.send = function (packet, ...rest) {
      if (!(packet[9] & 0x02)) {
        if (submitted >= maxPackets) {
          const err = new Error('UDP PPS 测试超过安全发包上限 ' + maxPackets);
          err.code = 'TEST_UDP_PACING_GUARD';
          if (client.job) {
            client.job.cancelled = true;
            if (!client.job.error) client.job.error = err.message;
          }
          const callback = rest[rest.length - 1];
          if (typeof callback === 'function') setImmediate(() => callback(err));
          return;
        }
        submitted += 1;
      }
      return originalSend.call(this, packet, ...rest);
    };
    return socket;
  };
  return {
    restore() { dgram.createSocket = originalCreate; },
    get count() { return submitted; }
  };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-speedtest-'));
  const port = await freePort();

  const srv = new SpeedTest({ dataDir: path.join(dir, 'srv'), logger: () => { } });
  const cli = new SpeedTest({ dataDir: path.join(dir, 'cli'), logger: () => { } });
  const cliB = new SpeedTest({ dataDir: path.join(dir, 'cli-b'), logger: () => { } });

  /* ---------- 0) P0 可信度：UDP 尾部、marker、去重、乱序、回调超时与长测累计 ---------- */
  const trust = new SpeedTest({ dataDir: path.join(dir, 'trust'), logger: () => { } });
  const trustEvents = collect(trust, ['peer-report']);
  let trustToken = 10000;
  const fakeControl = () => ({
    destroyed: false,
    setTimeout() { },
    write() { },
    end() { this.destroyed = true; },
    destroy() { this.destroyed = true; }
  });
  const unitSession = id => trust.createServerSession({
    id, token: ++trustToken, protocol: 'udp', parallel: 1, duration: 1000,
    blockSize: 100, mode: 'throttle', bitrate: 1, omit: 0
  }, fakeControl(), { address: '127.0.0.1', port: 41000 });
  const inject = (session, seq, flags = 0, size = 100) => {
    trust.handleUdpPacket(null, udpPacket(session.token, 0, flags, seq, size),
      { address: '127.0.0.1', port: 41000 });
  };
  const trustReport = id => trustEvents['peer-report'].find(report => report.id === id);

  const tail = unitSession('trust-tail');
  inject(tail, 0);
  inject(tail, 1);
  trust.finishServerSession(tail, { udpPackets: 3, udpBytes: 300 });
  await sleep(100);
  assert.strictEqual(trust.serverSessions.has(tail.id), true, 'done 后尾部包尚在宽限期，会话不能提前快照');
  inject(tail, 2);
  inject(tail, 2, 0x02, UDP_HEADER);
  await until(() => !!trustReport(tail.id));
  const tailReport = trustReport(tail.id);
  assert.strictEqual(tailReport.bytes, 300, '宽限期内的尾部正文必须计入实收');
  assert.strictEqual(tailReport.udp.uniqueReceived, 3);
  assert.strictEqual(tailReport.udp.lostPackets, 0);
  assert.strictEqual(tailReport.udp.settledAfterGrace, false);
  ok('UDP done 后等待每流 marker，宽限期内的尾部正文不再丢失');

  const duplicate = unitSession('trust-duplicate');
  inject(duplicate, 0);
  inject(duplicate, 2);
  inject(duplicate, 2);
  inject(duplicate, 1);
  inject(duplicate, 4, 0x02, UDP_HEADER);
  trust.finishServerSession(duplicate, { udpPackets: 5, udpBytes: 500 });
  await until(() => !!trustReport(duplicate.id));
  const duplicateReport = trustReport(duplicate.id);
  assert.strictEqual(duplicateReport.udp.uniqueReceived, 3);
  assert.strictEqual(duplicateReport.udp.duplicates, 1);
  assert.strictEqual(duplicateReport.udp.rawPackets, 4);
  assert.strictEqual(duplicateReport.udp.reordered, 1, '重复包不能同时算乱序');
  assert.strictEqual(duplicateReport.udp.expectedPackets, 5);
  assert.strictEqual(duplicateReport.udp.lostPackets, 2, '重复包不得掩盖真实丢包');
  assert.strictEqual(duplicateReport.bytes, 300, '重复正文不能重复计入实收吞吐');
  ok('UDP 有界序号去重，unique/duplicate/reordered/lost 分别计量');

  const ring = unitSession('trust-ring-wrap');
  for (let seq = 0; seq < 8192; seq += 1) inject(ring, seq);
  inject(ring, 17);
  inject(ring, 8192);
  inject(ring, 8192);
  /* 0 的槽位已被 8192 覆盖：极端乱序的旧序号按新包计入并标记乱序，
     不能为此把环形窗口撑成 Map 或无限数组。 */
  inject(ring, 0);
  const ringStat = trust.serverSessions.get(ring.id).udpStreams.get(0);
  assert.strictEqual(ringStat.seenSeq.length, 8192);
  assert.strictEqual(ringStat.seenFlags.length, 8192);
  assert.strictEqual(ringStat.uniqueReceived, 8194);
  assert.strictEqual(ringStat.duplicates, 2);
  assert.strictEqual(ringStat.reordered, 1);
  assert.strictEqual(ringStat.seenSeq[0], 0, '环绕后的旧序号仍只占固定环形槽位');
  ok('UDP 去重窗口环绕超过 8192 后仍有界，旧序号不撑大存储');

  const batch = unitSession('trust-stamp-batch');
  const batchPackets = Array.from({ length: 130 }, (_, seq) => udpPacket(batch.token, 0, 0, seq, 100));
  const originalNow = Date.now;
  let clockReads = 0;
  Date.now = () => ++clockReads;
  try {
    for (const packet of batchPackets) trust.handleUdpPacket(null, packet, { address: '127.0.0.1', port: 41000 });
  } finally {
    Date.now = originalNow;
  }
  assert.strictEqual(clockReads, 3, '服务端每 64 个数据报只批量读取一次到达时间');
  assert.strictEqual(batch.chunks, 130);
  ok('UDP 服务端到达时间按 64 包批量刷新，不逐包读取系统时钟');

  const peerPps = trust.createServerSession({
    id: 'trust-peer-pps', token: ++trustToken, protocol: 'udp', udpMode: 'pps', udpPps: 100,
    parallel: 1, duration: 1000, blockSize: 100, mode: 'full', bitrate: 1,
    udpWindow: 32, adaptive: false
  }, fakeControl(), { address: '127.0.0.1', port: 41000 });
  for (let seq = 0; seq < 20; seq += 1) inject(peerPps, seq);
  peerPps.meter.resetClock(monoNow() - 1000);
  const peerRow = trust.serverPeerRows().find(row => row.id === peerPps.id);
  assert.strictEqual(peerRow.udpMode, 'pps');
  assert.strictEqual(peerRow.targetMbps, null);
  assert.strictEqual(peerRow.targetPps, 100);
  assert.ok(peerRow.receivedPps >= 19 && peerRow.receivedPps <= 21,
    '服务端实时 peer 必须从 UDP 汇总取唯一实收 pps：' + peerRow.receivedPps);
  assert.ok(peerRow.ppsAchievementPct >= 19 && peerRow.ppsAchievementPct <= 21);
  assert.strictEqual(peerRow.adaptiveChanges, null,
    '服务端未收到客户端窗口调整回报时必须保持未知，不能伪造为 0');
  ok('服务端实时 peer 正确返回 UDP pps 目标、唯一实收速率与窗口调整次数');

  const missing = unitSession('trust-missing-marker');
  inject(missing, 0);
  const missingAt = monoNow();
  trust.finishServerSession(missing, { udpPackets: 2, udpBytes: 200 });
  await until(() => !!trustReport(missing.id), 3000);
  const missingElapsed = monoNow() - missingAt;
  const missingReport = trustReport(missing.id);
  assert.ok(missingElapsed >= 1000 && missingElapsed < 2500, '丢 marker 必须按有界宽限期收口：' + missingElapsed);
  assert.strictEqual(missingReport.udp.settledAfterGrace, true);
  assert.deepStrictEqual(missingReport.udp.missingMarkerStreams, [0]);
  assert.strictEqual(missingReport.udp.expectedPackets, 2);
  assert.strictEqual(missingReport.udp.lostPackets, 1);
  ok('UDP 丢 marker 时等待宽限期，再用提交总量正确收口');

  const stalledJob = {
    protocol: 'udp', cancelled: false, finished: false,
    dataStartMono: monoNow() - 25, deadlineMono: monoNow() + 25,
    port: 1, host: '127.0.0.1', error: null,
    duration: 1, parallel: 1, blockSize: UDP_HEADER + 16,
    mode: 'throttle', bitrate: 1, paced: true,
    udpMode: 'rate', udpPps: null, targetPps: null, udpBurst: 32, udpWindow: 256, adaptive: true,
    udpAdaptive: { window: 256, lastChangeMono: 0, changes: 0, lastReason: '', lastSendErrors: 0 },
    udpStampWall: Date.now(), udpLastTickPackets: 0, udpLastTickMono: 0, udpSubmittedPps: 0,
    meter: { bytes: 0, add(n) { this.bytes += n; } }, streamBytes: [0],
    udpSubmittedPackets: 0, udpSubmittedBytes: 0, udpSentPackets: 0, udpSentBytes: 0,
    udpSendErrors: 0, udpMarkerTimeouts: 0, udpMarkerConfirmed: 0, udpDrainTimeouts: [0],
    udpStreamDone: new Map()
  };
  let streamDone = false;
  stalledJob.udpStreamDone.set(0, () => { streamDone = true; });
  let markerCalls = 0;
  const stalledSocket = {
    send(packet, offset, length, port, host, callback) {
      if (packet[9] & 0x02) { markerCalls += 1; return; }
      callback(null);
    }
  };
  const stalledAt = monoNow();
  await trust.pumpUdpStream(stalledJob, stalledSocket, Buffer.alloc(UDP_HEADER + 16), 0, 4, 10);
  const stalledElapsed = monoNow() - stalledAt;
  assert.strictEqual(markerCalls, 1);
  assert.strictEqual(streamDone, true, 'marker 回调挂住也必须释放每流收尾等待');
  assert.strictEqual(stalledJob.udpMarkerTimeouts, 1);
  assert.ok(stalledElapsed >= 1000 && stalledElapsed < 2500, 'marker callback 必须有超时：' + stalledElapsed);
  ok('UDP 最后 marker 的 socket.send callback 挂住时有界超时');

  const adaptiveJob = (window, lossPct = 0) => ({
    protocol: 'udp', adaptive: true, dataStartMono: monoNow() - 2500,
    udpWindow: 128, udpSendErrors: 0,
    udpAdaptive: { window, lastChangeMono: 0, changes: 0, lastReason: '', lastSendErrors: 0 },
    serverTick: { udp: { expectedPackets: 100, lossPct } }
  });
  const sendErrorJob = adaptiveJob(17);
  sendErrorJob.udpSendErrors = 2;
  trust.adaptUdpWindow(sendErrorJob);
  assert.strictEqual(sendErrorJob.udpAdaptive.window, 16, '发送错误减半后不得低于 16');
  assert.strictEqual(sendErrorJob.udpAdaptive.changes, 1);
  assert.strictEqual(sendErrorJob.udpAdaptive.lastReason, 'send-error');
  assert.strictEqual(sendErrorJob.udpAdaptive.lastSendErrors, 2);
  sendErrorJob.udpAdaptive.lastChangeMono = monoNow() - 1100;
  sendErrorJob.udpSendErrors += 1;
  trust.adaptUdpWindow(sendErrorJob);
  assert.strictEqual(sendErrorJob.udpAdaptive.window, 16, '窗口已到下限时继续报错也不能越界');

  const lossJob = adaptiveJob(64, 2);
  trust.adaptUdpWindow(lossJob);
  assert.strictEqual(lossJob.udpAdaptive.window, 32);
  assert.strictEqual(lossJob.udpAdaptive.lastReason, 'packet-loss');
  assert.strictEqual(lossJob.udpAdaptive.changes, 1);
  lossJob.udpAdaptive.lastChangeMono = monoNow() - 999;
  lossJob.serverTick.udp.lossPct = 20;
  trust.adaptUdpWindow(lossJob);
  assert.strictEqual(lossJob.udpAdaptive.window, 32, '距上次调整不足 1 秒不得连续缩窗');
  assert.strictEqual(lossJob.udpAdaptive.changes, 1);
  lossJob.udpAdaptive.lastChangeMono = monoNow() - 1100;
  lossJob.serverTick.udp.lossPct = 0;
  trust.adaptUdpWindow(lossJob);
  assert.strictEqual(lossJob.udpAdaptive.window, 64, '稳定时应按 32 包步长增长');
  assert.strictEqual(lossJob.udpAdaptive.lastReason, 'stable');
  assert.strictEqual(lossJob.udpAdaptive.changes, 2);

  const cappedGrowth = adaptiveJob(100);
  cappedGrowth.udpWindow = 110;
  trust.adaptUdpWindow(cappedGrowth);
  assert.strictEqual(cappedGrowth.udpAdaptive.window, 110, '增长不能超过配置的最大窗口');
  cappedGrowth.adaptive = false;
  cappedGrowth.udpAdaptive.lastChangeMono = monoNow() - 1100;
  trust.adaptUdpWindow(cappedGrowth);
  assert.strictEqual(cappedGrowth.udpAdaptive.window, 110, '关闭自适应后不得再调整');
  ok('UDP 自适应窗口：发送错误/丢包缩窗、最低 16、稳定增长且至少间隔 1 秒');

  const incrementalLoss = adaptiveJob(64, 50);
  incrementalLoss.serverTick.udp.expectedPackets = 100;
  incrementalLoss.serverTick.udp.lostPackets = 50;
  trust.adaptUdpWindow(incrementalLoss);
  assert.strictEqual(incrementalLoss.udpAdaptive.window, 32);
  incrementalLoss.udpAdaptive.lastChangeMono = monoNow() - 1100;
  incrementalLoss.serverTick.udp.expectedPackets = 200;
  incrementalLoss.serverTick.udp.lostPackets = 50;
  trust.adaptUdpWindow(incrementalLoss);
  assert.strictEqual(incrementalLoss.udpAdaptive.window, 64,
    '后续区间零新增丢包时，累计历史丢包不得继续压制窗口');
  assert.strictEqual(incrementalLoss.udpAdaptive.lastReason, 'stable');
  ok('UDP 自适应窗口按区间增量丢包调整，早期瞬时丢包后可恢复');

  const longStart = monoNow();
  const longMeter = {
    bytes: 0, endedAt: 0,
    close(end) { this.endedAt = end; },
    get seconds() { return Math.max(0.001, ((this.endedAt || monoNow()) - longStart) / 1000); },
    snapshot() {
      return { bytes: this.bytes, seconds: this.seconds, mbps: 0, avgMbps: 0, peakMbps: 0, points: [], labels: [] };
    }
  };
  const longJob = {
    id: 'trust-long', protocol: 'tcp', host: '127.0.0.1', port: 1, parallel: 1,
    blockSize: 1024, mode: 'throttle', bitrate: 1, paced: true, duration: 65,
    omit: 0, reverse: false, startedAt: Date.now(), startedMono: longStart,
    dataStartMono: longStart, deadlineMono: longStart + 65000, finishTimer: null,
    meter: longMeter, streamBytes: [0], intervals: [], intervalStartMono: 0,
    lastIntervalBytes: 0, lastStreamBytes: [0], retransLast: null, retransTotal: 0,
    rtt: { snapshot: () => ({ samples: 0, last: null, min: null, avg: null, max: null, p95: null }) },
    control: { destroyed: true }, sockets: [], udpSockets: [], cancelled: false,
    finished: false, serverTick: null, report: null
  };
  trust.beginIntervals(longJob);
  for (let i = 1; i <= 130; i += 1) {
    longMeter.bytes += 1250;
    longJob.streamBytes[0] += 1250;
    await trust.recordInterval(longJob, longStart + i * 500);
  }
  assert.strictEqual(longJob.intervals.length, 240, '显示行仍只保留最近 120 个窗口');
  assert.strictEqual(longJob.measuredBytes, 162500);
  assert.ok(Math.abs(longJob.measuredSeconds - 65) < 0.001);
  const longReport = await trust.runFinish(longJob);
  assert.strictEqual(longReport.measuredAvgMbps, 0.02, '长测均值必须来自完整测量段而不是尾部 120 行');
  assert.strictEqual(longReport.intervalsTruncated, true);
  ok('长测区间行裁剪后，measuredAvgMbps 仍按全程累计计算');
  await trust.dispose();

  await srv.startServer({ port, bind: '127.0.0.1' });
  assert.strictEqual(srv.isServerRunning(), true);
  ok('服务端在 TCP+UDP 同一端口号上启动');

  const control = await connect(port);
  let controlText = '';
  control.on('data', chunk => { controlText += chunk.toString('utf8'); });
  control.write(controlLine({ t: 'start', id: 'audit-control', token: 1, protocol: 'tcp', parallel: 1, duration: 10, blockSize: 1024 }));
  await until(() => controlText.includes('audit-control'));
  control.write(controlLine({ t: 'start', id: 'audit-duplicate', token: 2, protocol: 'tcp', parallel: 1, duration: 10, blockSize: 1024 }));
  await until(() => controlText.includes('同一控制连接只能创建一个测速会话'));
  control.destroy();
  await until(() => srv.serverSessions.size === 0 && srv.serverPeers.size === 0);
  ok('同一控制连接重复 start 被拒绝且断开后不泄漏会话');

  const streamControl = await connect(port);
  let streamText = '';
  streamControl.on('data', chunk => { streamText += chunk.toString('utf8'); });
  streamControl.write(controlLine({ t: 'start', id: 'audit-streams', token: 3, protocol: 'tcp', parallel: 1, duration: 10, blockSize: 1024 }));
  await until(() => streamText.includes('audit-streams'));
  let validStream;
  for (const index of [0, 1, 2, 999999]) {
    const stream = await connect(port);
    let text = '';
    let closed = false;
    stream.on('data', chunk => { text += chunk.toString('utf8'); });
    stream.on('close', () => { closed = true; });
    stream.write(controlLine({ t: 'data', id: 'audit-streams', stream: index }));
    if (index === 0) {
      validStream = stream;
      await until(() => text.includes('ready'));
      assert.strictEqual(JSON.parse(text.trim()).stream, 0);
    } else {
      await until(() => text.includes('error') || closed);
      assert.ok(text.includes('error') || closed, '越界数据流序号必须被拒绝');
      stream.destroy();
    }
  }
  assert.strictEqual(srv.serverSessions.get('audit-streams').dataStreams.size, 1);
  validStream.destroy();
  streamControl.destroy();
  await until(() => srv.serverSessions.size === 0);
  ok('数据流序号严格限制在 parallel 范围内');

  const pendingPort = await freePort();
  const pendingServer = new SpeedTest({ dataDir: path.join(dir, 'pending-server'), logger: () => { } });
  const pendingStart = pendingServer.startServer({ port: pendingPort, bind: '127.0.0.1' });
  const pendingStop = await pendingServer.stopServer();
  await assert.rejects(pendingStart, /取消/);
  assert.strictEqual(pendingStop.stopped, true);
  assert.strictEqual(pendingServer.isServerRunning(), false);
  const pendingReuse = await new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(pendingPort, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
  assert.strictEqual(pendingReuse, true, '取消启动后端口必须释放');
  ok('启动过程中停止测速服务不会留下幽灵监听');

  const dnsClient = new SpeedTest({ dataDir: path.join(dir, 'dns-client'), logger: () => { } });
  let releaseDns;
  dnsClient.resolveClientHost = () => new Promise(resolve => { releaseDns = resolve; });
  const dnsStart = dnsClient.startClient({ host: 'delayed.invalid', port, protocol: 'tcp', duration: 1, parallel: 1, mode: 'throttle', bitrate: 1 });
  await sleep(20);
  const dnsStop = await dnsClient.stopClient();
  releaseDns('127.0.0.1');
  await assert.rejects(dnsStart, /取消/);
  assert.strictEqual(dnsStop.stopped, true);
  assert.strictEqual(dnsClient.job, null);
  await dnsClient.dispose();
  ok('DNS 解析期间停止客户端不会在解析后偷偷启动任务');

  /* ---------- 1) 限速 TCP：2 流 1 Mbps ---------- */
  const srvEvents = collect(srv, ['tick', 'peer-report']);
  const cliEvents = collect(cli, ['tick', 'done']);
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 2, mode: 'throttle', bitrate: 1, tcpBlock: 65536 });
  await sleep(1600);
  const midA = cli.getState().client;
  await sleep(300);
  const midB = cli.getState().client;
  /* 窗口刚结算完就读到 0.00 曾经让界面在稳速跑满时显示零带宽。 */
  assertOneMbps(midA.mbps, 'getState 首个采样');
  assertOneMbps(midB.mbps, 'getState 次个采样');
  assert.ok(midB.rtt && midB.rtt.samples >= 1, '运行中的状态要带实时 RTT 采样：' + JSON.stringify(midB.rtt));
  ok('查询状态读到的实时带宽是最近一个完整窗口，不会掉到 0');

  await sleep(3200);
  const tcp = cliEvents.done[0];
  assert.ok(tcp && tcp.server, '客户端应收到含服务端统计的 done：' + (tcp ? tcp.error : '无'));
  assert.strictEqual(tcp.protocol, 'tcp');
  assert.strictEqual(tcp.mode, 'throttle');
  assert.strictEqual(tcp.bitrate, 1);
  assertOneMbps(tcp.client.avgMbps, '发送端均值');
  assertRate(tcp.client.avgMbps, 1, 3, '发送端完成均值');
  assert.strictEqual(tcp.targetMbps, 1, '报告要带目标码率');
  assertRate(tcp.achievementPct, 100, 3, '发送端达成率');
  assert.ok(Math.abs(tcp.server.bytes - tcp.client.bytes) / tcp.client.bytes < 0.02,
    '两端字节应一致（±2%）：' + tcp.client.bytes + ' vs ' + tcp.server.bytes);
  assertRate(tcp.receiveRatioPct, 100, 3, '接收一致率');
  assert.ok(tcp.client.points.length >= 5, '曲线点数应覆盖 3 s：' + tcp.client.points.length);
  assert.ok(cliEvents.tick.length >= 5, '每 500 ms 推送一次 tick：' + cliEvents.tick.length);
  assert.ok(cliEvents.tick.every(t => t.bitrate === 1), 'tick 必须带目标码率供界面画限速线');
  assert.ok(srv.lastReport && srv.lastReport.role === 'server', '服务端也应留下自己的报告');
  /* 时延：两端各自在控制通道上 ping/pong，各测各的方向，都要有样本。 */
  assert.ok(tcp.rtt && tcp.rtt.client && tcp.rtt.client.samples >= 3, '客户端报告应带自己测得的 RTT：' + JSON.stringify(tcp.rtt));
  assert.ok(tcp.rtt.server && tcp.rtt.server.samples >= 2, '客户端报告应带回服务端测得的 RTT：' + JSON.stringify(tcp.rtt));
  assert.ok(tcp.rtt.client.avg >= tcp.rtt.client.min && tcp.rtt.client.avg <= tcp.rtt.client.max, 'RTT 汇总应满足 min ≤ avg ≤ max');
  assert.ok(tcp.rtt.client.p95 >= tcp.rtt.client.avg, 'P95 不应小于均值');
  assert.ok(tcp.server.rtt && tcp.server.rtt.samples >= 2, '服务端 report 消息里要带 RTT 快照');
  assert.ok(srv.lastReport.rtt && srv.lastReport.rtt.server && srv.lastReport.rtt.server.samples >= 2, '服务端 lastReport 要保留 RTT');
  assert.ok(JSON.parse(cli.reportText('json')).rtt.client.samples >= 3, 'JSON 导出要包含 RTT');
  assert.ok(/平均时延 RTT/.test(cli.reportText('md')), 'Markdown 导出要包含 RTT 行');
  ok('限速 TCP 两端计量一致且节奏与曲线口径完整（含双向 RTT）');

  /* ---------- 1b) 1 秒测试：服务端不得把 1000 ms 误当成 1000 秒 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 1, parallel: 1, mode: 'throttle', bitrate: 1, tcpBlock: 65536 });
  await sleep(2400);
  const short = cliEvents.done[0];
  assert.ok(short, '1 秒测试应正常完成');
  assert.strictEqual(short.requestedDuration, 1);
  assert.strictEqual(srv.lastReport.requestedDuration, 1, '服务端请求时长应为 1 秒，实测 ' + srv.lastReport.requestedDuration);
  assert.ok(short.rtt.client.samples >= 1, '1 秒短测也要至少采到一个 RTT 样本');
  ok('1 秒时长按毫秒解析，不再被夹成 300 秒');

  /* ---------- 1c) 3 Mbps 非整数千字节码率：分片配速不能取整丢精度 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 3, mode: 'throttle', bitrate: 3, tcpBlock: 65536 });
  await sleep(4600);
  const fractional = cliEvents.done[0];
  assert.ok(fractional && fractional.server, '3 Mbps 测试应完成：' + (fractional ? fractional.error : '无'));
  assertRate(fractional.client.avgMbps, 3, 3, '3 Mbps 发送均值');
  assertRate(fractional.achievementPct, 100, 3, '3 Mbps 发送达成率');
  assertRate(fractional.server.mbps, 3, 3, '3 Mbps 接收均值');
  ok('3 Mbps ÷ 3 流（每 10 ms 每流 1250 字节）无取整丢精度');

  /* ---------- 1d) iperf3 逐区间控制台表 + -O 预热剔除 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 2, mode: 'throttle', bitrate: 1, tcpBlock: 65536, omit: 1 });
  await sleep(4600);
  const iv = cliEvents.done[0];
  assert.ok(iv && Array.isArray(iv.intervals) && iv.intervals.length > 0, 'done 应带逐区间控制台表：' + (iv ? iv.error : '无'));
  assert.strictEqual(iv.omit, 1, '报告应记录预热秒数');
  const sumRows = iv.intervals.filter(r => r.stream === 'SUM');
  assert.ok(sumRows.length >= 4, '3 s / 500 ms 至少应有数行 SUM：' + sumRows.length);
  /* 同一窗口内 SUM 字节必须等于各流字节之和（整数精确相等）。 */
  const byStart = new Map();
  for (const r of iv.intervals) {
    if (!byStart.has(r.start)) byStart.set(r.start, []);
    byStart.get(r.start).push(r);
  }
  for (const rows of byStart.values()) {
    const sum = rows.find(r => r.stream === 'SUM');
    const parts = rows.filter(r => r.stream !== 'SUM');
    if (!sum || parts.length !== 2) continue;
    assert.strictEqual(sum.bytes, parts.reduce((a, r) => a + r.bytes, 0),
      'SUM 字节应等于各流之和（窗口 ' + sum.start + '）');
  }
  assert.ok(iv.intervals.some(r => r.omitted), '预热段（end ≤ 1 s）应标记 omitted');
  assert.ok(sumRows.some(r => !r.omitted), '预热结束后应有计入测量的 SUM 行');
  assert.ok(sumRows.every(r => r.retr === null), '无平台重传计数器时 Retr 应为 null');
  assertRate(iv.measuredAvgMbps, 1, 6, '测量段平均码率（剔除预热）');
  ok('iperf3 逐区间表：SUM≈各流之和、-O 预热标记、测量段均值剔除预热');

  /* ---------- 1e) TCP Retr：注入系统重传计数器，验证窗口增量 ---------- */
  let fakeRetrans = 1000;
  const cliR = new SpeedTest({
    dataDir: path.join(dir, 'cli-r'), logger: () => { },
    getRetransSegs: () => { fakeRetrans += 3; return fakeRetrans; }
  });
  const doneR = collect(cliR, ['done']);
  await cliR.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 2, parallel: 1, mode: 'throttle', bitrate: 1, tcpBlock: 65536 });
  await sleep(3400);
  const rr = doneR.done[0];
  assert.ok(rr && typeof rr.retransmits === 'number' && rr.retransmits > 0,
    '注入计数器后 TCP 重传总量应为正增量：' + (rr ? rr.retransmits : '无报告'));
  assert.ok(rr.intervals.filter(r => r.stream === 'SUM').some(r => typeof r.retr === 'number' && r.retr > 0),
    'SUM 行应带本窗口 Retr 增量');
  await cliR.dispose();
  ok('TCP Retr 列取系统重传计数的窗口增量（注入计数器验证）');

  /* ---------- 1f) 反向测速 -R：服务端泵出、客户端接收 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 2, mode: 'throttle', bitrate: 1, tcpBlock: 65536, reverse: true });
  const liveReversePeer = srv.serverPeerRows()[0];
  assert.ok(liveReversePeer && liveReversePeer.reverse === true, '服务端在线会话必须携带反向方向，不能固定标成本机接收');
  await sleep(4600);
  const rev = cliEvents.done[0];
  assert.ok(rev && rev.reverse === true, '反向测试应完成并标记 reverse：' + (rev ? rev.error : '无'));
  assertOneMbps(rev.client.avgMbps, '反向客户端接收均值');
  assertRate(rev.client.avgMbps, 1, 6, '反向接收完成均值');
  assert.ok(rev.server && rev.server.bytes > 0, '反向时服务端是发送端，应有发送字节');
  assert.ok(Math.abs(rev.server.bytes - rev.client.bytes) / rev.client.bytes < 0.05,
    '反向两端字节应接近：' + rev.client.bytes + ' vs ' + rev.server.bytes);
  assert.ok(Array.isArray(rev.intervals) && rev.intervals.length > 0, '反向也应有逐区间表');
  const reverseMd = cli.reportText('md');
  assert.ok(/服务端 → 客户端/.test(reverseMd), '反向报告必须标明真实数据方向');
  assert.ok(/客户端（接收端）/.test(reverseMd), '反向客户端是接收端，不能固定写成压测端');
  assert.ok(reverseMd.includes('发送端（服务端）') && reverseMd.includes('接收端（客户端）'), '反向表第一列必须是服务端发送端');
  assert.strictEqual(rev.submittedBytes, rev.server.bytes, '反向 submitted 应取服务端写入量');
  assert.strictEqual(rev.receivedBytes, rev.client.bytes, '反向 received 应取客户端实收量');
  assert.strictEqual(rev.byteAccounting.received, '本机实际接收量', '反向客户端字节口径必须标明实收来自本机');

  /* 历史列表不能沿用正向的 client=sender 假设：反向发送端是 server，接收端是 client。 */
  const reverseHistory = cli.getHistory().find(item => item.id === rev.id);
  assert.ok(reverseHistory, '实际反向报告应已写入客户端历史');
  assert.strictEqual(reverseHistory.sendMbps, rev.server.avgMbps, '反向历史 sendMbps 必须取服务端发送均值');
  assert.strictEqual(reverseHistory.recvMbps, rev.client.avgMbps, '反向历史 recvMbps 必须取客户端接收均值');
  assert.strictEqual(reverseHistory.achievementPct,
    Number((rev.client.avgMbps / rev.targetMbps * 100).toFixed(1)), '反向历史达成率必须基于接收端');
  assert.strictEqual(reverseHistory.sendAchievementPct,
    Number((rev.server.avgMbps / rev.targetMbps * 100).toFixed(1)), '发送达成率仍独立保留');
  assert.strictEqual(reverseHistory.receiverStatsAvailable, true);
  assert.strictEqual(reverseHistory.requestedDuration, rev.requestedDuration);
  assert.strictEqual(reverseHistory.blockSize, rev.blockSize);
  assert.strictEqual(reverseHistory.parallel, rev.parallel);
  assert.strictEqual(reverseHistory.omit, rev.omit, '即使 omit 为 0 也必须保留该元数据');
  assert.strictEqual(reverseHistory.reverse, true);
  assert.strictEqual(reverseHistory.submittedBytes, rev.submittedBytes);
  assert.strictEqual(reverseHistory.sentBytes, rev.sentBytes);
  assert.strictEqual(reverseHistory.receivedBytes, rev.receivedBytes);
  assert.strictEqual(reverseHistory.totalBytes, rev.client.bytes);

  /* 服务端反向历史只知道本端发送量，不能把发送字节冒充接收实收。 */
  await until(() => srv.getHistory().some(item => item.reverse &&
    item.requestedDuration === rev.requestedDuration && item.omit === rev.omit));
  const serverReverseHistory = srv.getHistory().find(item => item.reverse &&
    item.requestedDuration === rev.requestedDuration && item.omit === rev.omit);
  assert.ok(serverReverseHistory, '实际反向报告也应写入服务端历史');
  assert.strictEqual(serverReverseHistory.receiverStatsAvailable, false);
  assert.strictEqual(serverReverseHistory.recvMbps, null);
  assert.strictEqual(serverReverseHistory.receivedBytes, null);
  assert.strictEqual(serverReverseHistory.totalBytes, null);
  assert.strictEqual(serverReverseHistory.achievementPct, null);
  assert.strictEqual(serverReverseHistory.udp, null);
  assert.ok(serverReverseHistory.sendMbps > 0, '缺少接收统计不能抹掉服务端发送均值');
  assert.strictEqual(serverReverseHistory.sendAchievementPct,
    Number((serverReverseHistory.sendMbps / rev.targetMbps * 100).toFixed(1)));
  assert.ok(Object.hasOwn(serverReverseHistory, 'omit'), '服务端历史必须保留 omit 字段');
  assert.strictEqual(serverReverseHistory.omit, rev.omit);

  const serverReverseMd = srv.reportText('md', serverReverseHistory.id);
  const mdReceiverCell = label => {
    const row = serverReverseMd.split('\n').find(line => line.startsWith('| ' + label + ' |'));
    assert.ok(row, '服务端反向 Markdown 应包含' + label + '行');
    const cells = row.split('|').map(cell => cell.trim());
    assert.strictEqual(cells.length, 5, label + '行应只有指标、发送端、接收端三列');
    return cells[3];
  };
  assert.strictEqual(mdReceiverCell('总传输数据量'), '—');
  assert.strictEqual(mdReceiverCell('应用层字节口径'), '实收 —');
  assert.strictEqual(mdReceiverCell('平均带宽'), '—');
  assert.strictEqual(mdReceiverCell('峰值带宽'), '—');
  assert.strictEqual(mdReceiverCell('目标达成率'), '—');
  assert.strictEqual(mdReceiverCell('运行耗时'), '— s');
  assert.match(serverReverseMd, /容量结论：缺少接收端实收统计，不能仅凭发送端 socket 提交量判断链路容量/);
  ok('反向测速（-R）：服务端泵出、客户端接收，Markdown 方向与字节口径正确');
  ok('反向历史按发送/接收方向归一，服务端缺少接收统计时字段与 Markdown 均为空');

  /* 隔离实例合成正向 UDP：发送与接收 deliberately 不同，避免同速时掩盖达成率方向错误。 */
  const udpHistoryTrust = new SpeedTest({ dataDir: path.join(dir, 'udp-history-trust'), logger: () => { } });
  const syntheticUdp = udpHistoryTrust.addHistory({
    id: 'synthetic-forward-udp', role: 'client', protocol: 'udp', reverse: false,
    host: '127.0.0.1', port, parallel: 1, blockSize: 1400,
    mode: 'throttle', bitrate: 1, targetMbps: 1, requestedDuration: 4, omit: 1,
    seconds: 4, finishedAt: Date.now(), receiverStatsAvailable: true,
    /* 报告顶层 achievementPct 是发送端口径，历史必须重新按接收端计算。 */
    achievementPct: 80,
    submittedBytes: 500000, sentBytes: 480000, receivedBytes: 300000,
    client: { bytes: 400000, avgMbps: 0.8, mbps: 0.8, peakMbps: 0.9, points: [], labels: [] },
    server: {
      bytes: 300000, avgMbps: 0.6, mbps: 0.6, peakMbps: 0.7, seconds: 4, points: [], labels: [],
      udp: {
        packets: 8, uniqueReceived: 8, expectedPackets: 12, lostPackets: 4, lossPct: 33.33,
        duplicates: 2, rawPackets: 10, reordered: 1, outOfOrder: 1, jitterMs: 0.5
      }
    }
  });
  const syntheticUdpHistory = udpHistoryTrust.getHistory().find(item => item.id === syntheticUdp.id);
  assert.ok(syntheticUdpHistory, '合成 UDP 报告应进入历史');
  assert.strictEqual(syntheticUdpHistory.reverse, false);
  assert.strictEqual(syntheticUdpHistory.receiverStatsAvailable, true);
  assert.strictEqual(syntheticUdpHistory.requestedDuration, 4);
  assert.strictEqual(syntheticUdpHistory.blockSize, 1400);
  assert.strictEqual(syntheticUdpHistory.omit, 1, '非零 omit 必须保留');
  assert.strictEqual(syntheticUdpHistory.sendMbps, 0.8);
  assert.strictEqual(syntheticUdpHistory.recvMbps, 0.6);
  assert.strictEqual(syntheticUdpHistory.achievementPct, 60, 'UDP 历史达成率必须按接收端 0.6 Mbps 计算');
  assert.strictEqual(syntheticUdpHistory.sendAchievementPct, 80);
  assert.strictEqual(syntheticUdpHistory.submittedBytes, 500000);
  assert.strictEqual(syntheticUdpHistory.sentBytes, 480000);
  assert.strictEqual(syntheticUdpHistory.receivedBytes, 300000);
  assert.strictEqual(syntheticUdpHistory.totalBytes, 300000);
  assert.deepStrictEqual(syntheticUdpHistory.udp, syntheticUdp.server.udp,
    '历史必须保留接收端 UDP unique/duplicate/reordered/lost 统计');
  await udpHistoryTrust.dispose();
  ok('合成正向 UDP 历史保留 UDP 与字节明细，达成率采用接收端且 omit 不丢失');

  /* ---------- 1g) UDP 反向被明确拒绝 ---------- */
  let udpRevErr = null;
  try {
    await cli.startClient({ host: '127.0.0.1', port, protocol: 'udp', duration: 1, reverse: true });
  } catch (err) { udpRevErr = err; }
  assert.ok(udpRevErr && /反向/.test(udpRevErr.message), 'UDP 反向应明确拒绝并提示改用正向：' + (udpRevErr && udpRevErr.message));
  ok('UDP 反向测速被明确拒绝并提示改用正向打流');

  /* ---------- 2) 低速率多流：8 流合计 1 Mbps 必须靠切片写入 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 8, mode: 'throttle', bitrate: 1, tcpBlock: 65536 });
  await sleep(4600);
  const sliced = cliEvents.done[0];
  assert.ok(sliced, '8 流限速测试应完成');
  assertOneMbps(sliced.client.avgMbps, '8 流合计均值');
  assertRate(sliced.client.avgMbps, 1, 3, '8 流合计完成均值');
  assert.strictEqual(sliced.parallel, 8);
  ok('1 Mbps ÷ 8 流（每 10 ms 每流约 156 字节）靠块切片压住节奏');

  /* ---------- 3) UDP rate：极限压测开关下也按 1 Mbps 发包 ---------- */
  cliEvents.done.length = 0;
  await cli.startClient({
    host: '127.0.0.1', port, protocol: 'udp', duration: 3, parallel: 2,
    mode: 'full', bitrate: 1, udpMode: 'rate', udpPps: null,
    udpBlock: 1400, udpBurst: 32, udpWindow: 256, adaptive: true
  });
  await sleep(4600);
  const udp = cliEvents.done[0];
  assert.ok(udp && udp.server, 'UDP 测试应完成并拿到服务端统计：' + (udp ? udp.error : '无'));
  assert.strictEqual(udp.protocol, 'udp');
  assert.strictEqual(udp.udpMode, 'rate');
  assert.strictEqual(udp.targetPps, null);
  assert.strictEqual(udp.bitrate, 1, 'rate 模式按配置码率发包');
  assert.strictEqual(udp.targetMbps, 1);
  assertOneMbps(udp.client.avgMbps, 'UDP rate 均值');
  assertRate(udp.client.avgMbps, 1, 3, 'UDP rate 完成均值');
  assert.deepStrictEqual(udp.udpAdaptive, {
    initialWindow: 256, finalWindow: 256, changes: 0, lastReason: ''
  }, '1 Mbps 低负载不应触发自适应窗口调整');
  const stat = udp.server.udp;
  assert.ok(stat && typeof stat.lossPct === 'number', 'UDP 报告应带丢包/抖动结构');
  assert.ok(stat.packets > 0 && stat.expectedPackets >= stat.packets, '结束标记应补齐计划发包总数');
  assert.ok(stat.jitterMs >= 0, '抖动应被计算：' + stat.jitterMs);
  assert.ok(typeof stat.outOfOrder === 'number', '错序报文单独计数');
  assert.strictEqual(stat.uniqueReceived, stat.packets, '兼容 packets 字段必须等于唯一接收数');
  assert.strictEqual(stat.lostPackets, Math.max(0, stat.expectedPackets - stat.uniqueReceived), '丢包不能被重复包抵消');
  assert.ok(udp.submittedBytes > 0 && udp.receivedBytes === udp.server.bytes, '报告必须区分提交量与接收端实收量');
  assert.ok(udp.udpSend && udp.udpSend.sentPackets <= udp.udpSend.submittedPackets, 'UDP 回执确认包数不能超过提交包数');
  ok('UDP 按唯一序号统计丢包/乱序/抖动，并区分提交与实收字节');

  /* ---------- 3a) UDP PPS：开环突发，不按配置 Mbps pacing ----------
     targetPps 只是比较基准，不是发送节奏上限。用高目标确保不会误走 1 Mbps pacing，
     安全上限在 64 包处主动取消；正常开环压测会显著超过这个上限。 */
  cliEvents.done.length = 0;
  const ppsTarget = 32;
  const ppsBurst = 2;
  const ppsGuardLimit = 64;
  const udpGuard = guardUdpPacketCount(cli, ppsGuardLimit);
  let ppsStarted;
  let udpPps;
  try {
    ppsStarted = await cli.startClient({
      host: '127.0.0.1', port, protocol: 'udp', duration: 1, parallel: 1,
      mode: 'full', bitrate: 1, udpMode: 'pps', udpPps: ppsTarget,
      udpBlock: 1400, udpBurst: ppsBurst, udpWindow: 32, adaptive: false
    });
    await until(() => !!cliEvents.done[0], 8000);
    udpPps = cliEvents.done[0];
  } finally {
    udpGuard.restore();
  }
  const guardedPackets = udpGuard.count;
  assert.ok(udpPps && udpPps.server, 'PPS 安全取消后应拿到服务端统计：' + (udpPps ? udpPps.error : '无报告'));
  assert.strictEqual(ppsStarted.udpMode, 'pps');
  assert.strictEqual(ppsStarted.targetPps, ppsTarget);
  assert.strictEqual(ppsStarted.bitrate, 1, 'pps 模式保留用户输入的 Mbps 配置但不用于 pacing');
  assert.strictEqual(udpPps.udpMode, 'pps');
  assert.strictEqual(udpPps.targetPps, ppsTarget);
  assert.strictEqual(udpPps.udpBurst, ppsBurst);
  assert.strictEqual(udpPps.targetMbps, null, 'PPS 模式不能把配置 Mbps 当成目标');
  assert.strictEqual(udpPps.bitrate, null);
  for (const field of ['udpMode', 'targetPps', 'submittedPps', 'receivedPps', 'ppsAchievementPct', 'udpAdaptive']) {
    assert.ok(Object.hasOwn(udpPps, field), 'PPS done 报告必须包含 ' + field);
  }
  assert.deepStrictEqual(udpPps.udpAdaptive, {
    initialWindow: 32, finalWindow: 32, changes: 0, lastReason: ''
  });
  const ppsObserved = {
    guardedPackets, submittedPps: udpPps.submittedPps, receivedPps: udpPps.receivedPps,
    ppsAchievementPct: udpPps.ppsAchievementPct, avgMbps: udpPps.client.avgMbps,
    seconds: udpPps.seconds, error: udpPps.error
  };
  assert.strictEqual(guardedPackets, ppsGuardLimit,
    '开环模式必须快速突发并由安全上限主动停止：' + JSON.stringify(ppsObserved));
  assert.match(udpPps.error, /超过安全发包上限/);
  assert.ok(udpPps.submittedPps > ppsTarget,
    '开环提交 pps 可以超过比较基准：' + JSON.stringify(ppsObserved));
  assert.ok(udpPps.ppsAchievementPct > 100,
    '开环接收 pps 可以超过比较基准，达成率允许超过 100%：' + JSON.stringify(ppsObserved));
  ok('UDP PPS 开环突发不按 Mbps pacing，目标、提交、接收与达成率口径完整');

  /* ---------- 3b) IPv6：UDP 客户端必须按协议族选通配地址 ---------- */
  if (await hasIPv6Loopback()) {
    const srv6 = new SpeedTest({ dataDir: path.join(dir, 'srv6'), logger: () => { } });
    const cli6 = new SpeedTest({ dataDir: path.join(dir, 'cli6'), logger: () => { } });
    const done6 = collect(cli6, ['done']);
    const port6 = await freePort();
    await srv6.startServer({ port: port6, bind: '::1' });
    await cli6.startClient({ host: '::1', port: port6, protocol: 'udp', duration: 2, parallel: 1, mode: 'throttle', bitrate: 1, udpBlock: 1200 });
    await sleep(3400);
    const v6 = done6.done[0];
    assert.ok(v6 && v6.server && v6.client.bytes > 0, 'IPv6 UDP 测试应完成：' + (v6 ? v6.error : '无报告'));
    assert.ok(v6.rtt && v6.rtt.client && v6.rtt.client.samples >= 1, 'IPv6 下也要有时延样本：' + JSON.stringify(v6.rtt));
    await cli6.dispose();
    await srv6.dispose();
    ok('IPv6 下 UDP 客户端绑定 :: 通配地址，测试与 RTT 正常');
  } else {
    console.log('SKIP 本机无 IPv6 回环，跳过 IPv6 UDP 用例');
  }

  /* ---------- 4) 多客户端并发：两路各自记账，互不串扰 ---------- */
  const bEvents = collect(cliB, ['done']);
  srvEvents.tick.length = 0;
  await cli.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 1, mode: 'throttle', bitrate: 1 });
  await cliB.startClient({ host: '127.0.0.1', port, protocol: 'tcp', duration: 3, parallel: 3, mode: 'throttle', bitrate: 1 });
  await sleep(2400);
  const two = srvEvents.tick.filter(t => Array.isArray(t.peers) && t.peers.length === 2).pop();
  assert.ok(two, '服务端应同时看到两路客户端会话');
  assert.strictEqual(new Set(two.peers.map(p => p.key)).size, 2, '会话键必须是各自的 IP:端口');
  const streams = two.peers.map(p => p.streams).sort((a, b) => a - b);
  assert.deepStrictEqual(streams, [1, 3], '每路会话的流数独立统计：' + JSON.stringify(streams));
  for (const peer of two.peers) {
    assertOneMbps(peer.mbps, '会话 ' + peer.key + ' 速率');
    assert.ok(peer.bytes > 0 && peer.bitrate === 1, '会话行要带自己的字节与限速口径');
    assert.ok(peer.rtt && peer.rtt.samples >= 1, '会话行要带该客户端测得的时延：' + JSON.stringify(peer.rtt));
  }
  assertOneMbps(two.peers.reduce((a, p) => a + p.mbps, 0) / 2, '两路合计均值');
  await sleep(2600);
  assert.ok(cliEvents.done.length >= 1 && bEvents.done.length >= 1, '两路客户端都要收到自己的 done');
  assert.strictEqual(srv.getState().server.sessions, 0, '会话结束后服务端计数清零');
  ok('多客户端并发按 IP:端口隔离统计，速率与流数互不污染');

  /* ---------- 4b) 未握手的控制连接不能拖住停止服务 ---------- */
  const idle = net.connect({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => { idle.once('connect', resolve); idle.once('error', reject); });
  const stopAt = Date.now();
  await srv.stopServer();
  const stopMs = Date.now() - stopAt;
  await sleep(120);
  assert.ok(idle.destroyed || idle.readableEnded, '停止服务要断开未握手的控制连接');
  assert.ok(stopMs < 3000, '存在闲置控制连接时 stopServer 也必须及时返回：' + stopMs + ' ms');
  assert.strictEqual(srv.getState().server.totalBytes, 0, '停止服务后累计接收应归零');
  ok('闲置/半开连接会被断开，停止服务及时返回且累计值归零');

  /* ---------- 4c) 会话上限：默认不限制，几十路客户端可同时接入 ---------- */
  {
    const capPort = port + 5;
    const cap = new SpeedTest({ dataDir: path.join(dir, 'cap'), logger: () => { } });
    const keep = [];
    const openSession = id => new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: capPort });
      keep.push(sock);
      let pending = '';
      let settled = false;
      const finish = msg => { if (!settled) { settled = true; resolve(msg); } };
      sock.setTimeout(4000, () => finish({ t: 'timeout' }));
      sock.once('error', e => { if (!settled) { settled = true; reject(e); } });
      sock.once('connect', () => {
        try {
          sock.write(JSON.stringify({ v: 'NDST1', t: 'start', id, protocol: 'tcp', duration: 30000, parallel: 1, token: 1, hostname: 'cap' }) + '\n');
        } catch (e) { if (!settled) { settled = true; reject(e); } }
      });
      sock.on('data', raw => {
        pending += raw.toString('utf8');
        const nl = pending.indexOf('\n');
        if (nl < 0) return;
        let msg = null;
        try { msg = JSON.parse(pending.slice(0, nl)); } catch { return; }
        finish(msg);
      });
    });

    assert.strictEqual(cap.getConfig().maxSessions, 0, '新装配置的会话上限默认应是不限制（0）');
    await cap.startServer({ port: capPort, bind: '127.0.0.1' });
    for (let i = 0; i < 40; i += 1) {
      const ack = await openSession('cap-' + i);
      assert.strictEqual(ack.t, 'ack', '第 ' + (i + 1) + ' 路客户端应被接纳：' + JSON.stringify(ack));
    }
    assert.strictEqual(cap.getState().server.sessions, 40, '40 路会话同时在线不应被 16 的旧上限拦下');
    assert.strictEqual(cap.getState().server.maxSessions, 0, '未设上限时状态报 0，界面据此显示“不限”');

    /* 自填上限仍然生效：填 40 后第 41 路被明确拒绝，改回 0 立刻放行且无需重启服务。 */
    cap.updateConfig({ maxSessions: 40 });
    assert.strictEqual(cap.getState().server.maxSessions, 40, '状态里的上限要跟配置一致');
    const overflow = await openSession('cap-overflow');
    assert.strictEqual(overflow.t, 'error', '超过自填上限必须拒绝：' + JSON.stringify(overflow));
    assert.ok(/已满/.test(overflow.error || ''), '拒绝原因要说清是会话已满：' + overflow.error);
    cap.updateConfig({ maxSessions: 0 });
    assert.strictEqual((await openSession('cap-reopen')).t, 'ack', '上限改回不限后立即生效');

    /* 夹紧口径：0 与负数都归到不限，超填只夹到硬顶。 */
    assert.strictEqual(cap.updateConfig({ maxSessions: -5 }).maxSessions, 0);
    assert.strictEqual(cap.updateConfig({ maxSessions: 999999 }).maxSessions, 4096);
    assert.strictEqual(cap.updateConfig({ maxSessions: '' }).maxSessions, 0);
    cap.updateConfig({ maxSessions: 64 });
    assert.strictEqual(new SpeedTest({ dataDir: path.join(dir, 'cap'), logger: () => { } }).getConfig().maxSessions, 64,
      '会话上限要随配置持久化，重启软件后保持');

    for (const sock of keep) { try { sock.destroy(); } catch { } }
    await cap.stopServer();
    assert.strictEqual(cap.getState().server.sessions, 0, '停止服务后遗留会话要一并清掉');
    await cap.dispose();
    ok('带宽测试默认不限会话数，上限可配置、即时生效并持久化');
  }

  /* ---------- 5) 错误路径全部说人话 ---------- */
  let err = '';
  try { await cli.startClient({ host: '127.0.0.1', port: port + 1, protocol: 'tcp', duration: 2 }); } catch (e) { err = e.message; }
  assert.ok(/拒绝连接|启动测速服务|无法连接/.test(err), '未监听端口应报可读错误：' + err);
  ok('连不上服务端时给出可读错误而不是静默失败');

  const busy = net.createServer();
  await new Promise(resolve => busy.listen(port + 2, '127.0.0.1', resolve));
  err = '';
  try { await srv.startServer({ port: port + 2, bind: '127.0.0.1' }); } catch (e) { err = e.message; }
  busy.close();
  assert.ok(/占用|保留/.test(err), '端口占用应翻译成人话：' + err);
  ok('端口被占用时说明原因而不是抛原始 errno');

  const fake = net.createServer(socket => socket.on('data', () => socket.end('hello')));
  await new Promise(resolve => fake.listen(port + 3, '127.0.0.1', resolve));
  err = '';
  try { await cli.startClient({ host: '127.0.0.1', port: port + 3, protocol: 'tcp', duration: 2 }); } catch (e) { err = e.message; }
  await sleep(600);
  fake.close();
  assert.ok(/NetDeck|应答格式|断开/.test(err), '非 NetDeck 对端应被拒绝：' + err);
  ok('对端不是 NetDeck 测速服务时明确拒绝（协议不互通）');

  /* ---------- 5b) 服务端明确拒绝时客户端快速失败 ---------- */
  const rejecting = net.createServer(socket => {
    socket.once('data', () => {
      try { socket.end(JSON.stringify({ v: 'NDST1', t: 'error', error: '本机测速服务已满（测试）' }) + '\n'); } catch { }
    });
  });
  await new Promise(resolve => rejecting.listen(port + 4, '127.0.0.1', resolve));
  const rejectAt = Date.now();
  err = '';
  try { await cli.startClient({ host: '127.0.0.1', port: port + 4, protocol: 'udp', duration: 10, mode: 'throttle', bitrate: 1 }); } catch (e) { err = e.message; }
  const rejectMs = Date.now() - rejectAt;
  rejecting.close();
  assert.ok(/已满/.test(err), '服务端拒绝原因要原样上抛：' + err);
  assert.ok(rejectMs < 4000, '会话被拒绝应在数秒内失败，而不是空转到时长：' + rejectMs + ' ms');
  assert.strictEqual(cli.getState().client.running, false, '被拒绝后不能停在“测试中”');
  ok('服务端拒绝会话时客户端立即报错，不再假装已开始');

  /* ---------- 5c) 停止 30 秒 UDP 测试：收尾不能被 udpDone 挂住 ---------- */
  await srv.startServer({ port, bind: '127.0.0.1' });
  cliEvents.done.length = 0;
  await cli.startClient({ host: '127.0.0.1', port: port, protocol: 'udp', duration: 30, parallel: 2, mode: 'throttle', bitrate: 1, udpBlock: 1400 });
  await sleep(500);
  const stopSentAt = Date.now();
  const stopped = await cli.stopClient();
  const stopElapsed = Date.now() - stopSentAt;
  assert.ok(stopped.stopped && stopped.cancelled, '停止应在运行中返回 cancelled');
  assert.ok(stopElapsed < 5000, '停止测速要在 5 秒内收尾：' + stopElapsed + ' ms');
  assert.ok(cliEvents.done.length >= 1, '被停止的 UDP 测试也要出报告');
  assert.strictEqual(cli.getState().client.running, false);
  ok('中途停止 UDP 测试可靠收尾（发包循环无悬挂等待）');

  /* ---------- 6) 报告导出口径 ---------- */
  const md = cli.reportText('md');
  const json = JSON.parse(cli.reportText('json'));
  assert.ok(/平均带宽/.test(md) && /定额限速 1 Mbps/.test(md), 'Markdown 报告要有两端对照与限速说明');
  assert.ok(/NDST1/.test(md) && /iperf3/.test(md), '报告必须写明私有协议、不与 iperf3 互通');
  assert.ok(/应用层字节/.test(md), '报告要说明统计口径不含链路开销');
  assert.ok(/submitted/.test(md) && /received/.test(md) && /容量结论/.test(md), 'Markdown 要明确提交/实收口径与容量结论边界');
  assert.strictEqual(json.role, 'client');
  assert.ok(json.client.bytes > 0 && json.tool.indexOf('NetDeck') === 0, 'JSON 报告结构完整');
  assert.ok(json.submittedBytes > 0 && json.receivedBytes === json.server.bytes, 'JSON 要保留 submitted/sent/received 字节字段');
  ok('Markdown / JSON 报告口径一致且写明协议、字节与统计边界');

  /* ---------- 6b) 历史结果：自动入库、回看/导出、删除、持久化 ---------- */
  await sleep(300);
  const history = cli.getHistory();
  assert.ok(history.length >= 1, '完成的测试应自动写入历史');
  const histEntry = history[0];
  assert.ok(histEntry.id && histEntry.role === 'client', '历史条目要带 id 与角色');
  assert.strictEqual(histEntry.protocol, 'udp');
  assert.strictEqual(cli.getState().historyCount, history.length);
  const histReport = cli.getHistoryReport(histEntry.id);
  assert.ok(histReport && histReport.client && histReport.client.bytes > 0, '历史详情要保留完整报告');
  const histJson = JSON.parse(cli.reportText('json', histEntry.id));
  assert.strictEqual(histJson.role, 'client');
  assert.ok(/NetDeck 带宽测速报告/.test(cli.reportText('md', histEntry.id)));
  assert.throws(() => cli.reportText('md', 'missing-history-id'), /不存在/);
  assert.ok(srv.getHistory().length >= 1, '服务端也应为每路会话保留历史');
  const reloadedHistory = new SpeedTest({ dataDir: path.join(dir, 'cli'), logger: () => { } });
  assert.ok(reloadedHistory.getHistory().some(item => item.id === histEntry.id), '历史应持久化到磁盘');
  const removed = cli.deleteHistory(histEntry.id);
  assert.strictEqual(removed.ok, true);
  assert.strictEqual(removed.removed, 1);
  assert.strictEqual(cli.getHistoryReport(histEntry.id), null);
  const beforeClear = cli.getHistory().length;
  const cleared = cli.clearHistory();
  assert.strictEqual(cleared.removed, beforeClear);
  assert.strictEqual(cli.getHistory().length, 0);
  assert.ok(cli.getHistoryReport(histEntry.id) === null);
  ok('历史结果自动入库、持久化、可查看/导出/删除/清空');

  cli.lastReport = {
    role: 'client', protocol: 'tcp', host: '127.0.0.1', port, parallel: 1, blockSize: 131072,
    /* 旧版缺陷：极限压测也把配置里的 10 Mbps 写进 bitrate，界面便算出 7319.4% 的“达成率”。
       现在 full 模式的 targetMbps 必须为空，报告不得出现目标或达成率。 */
    mode: 'full', bitrate: 10, targetMbps: null, requestedDuration: 1, seconds: 1, finishedAt: Date.now(),
    client: { bytes: 1048576, avgMbps: 8, peakMbps: 9, points: [8], labels: ['1.0s'] },
    server: { bytes: 1048576, mbps: 8, peakMbps: 9, seconds: 1, points: [8], labels: ['1.0s'], udp: null },
    rtt: {
      client: { samples: 6, last: 0.4, min: 0.3, avg: 0.4, max: 0.6, p95: 0.6 },
      server: { samples: 5, last: 0.5, min: 0.4, avg: 0.5, max: 0.7, p95: 0.7 }
    },
    error: ''
  };
  const fullMd = cli.reportText('md');
  assert.ok(/极限压测（不限速）/.test(fullMd) && !/限速执行率/.test(fullMd), '极限压测报告不得谎称限速');
  assert.ok(!/目标 10 Mbps/.test(fullMd) && !/7319/.test(fullMd), '极限压测不得把配置码率当作目标（旧版曾显示达成 7319.4%）');
  assert.ok(/平均时延 RTT/.test(fullMd) && /0\.40 ms/.test(fullMd), '极限压测报告也要带两端 RTT');
  ok('极限压测报告按“不限速”口径书写（该模式的实测带宽不在本用例覆盖内）');

  /* ---------- 7) 配置夹紧与持久化 ---------- */
  cli.updateConfig({ mode: 'throttle', bitrate: 1, parallel: 5, protocol: 'udp', host: '10.0.0.1', duration: 9999, port: 70000 });
  const clamped = cli.getConfig();
  assert.strictEqual(clamped.duration, 300, '时长应被夹到上限');
  assert.strictEqual(clamped.port, 65535, '端口应被夹到上限');
  const reloaded = new SpeedTest({ dataDir: path.join(dir, 'cli') });
  assert.strictEqual(reloaded.config.mode, 'throttle');
  assert.strictEqual(reloaded.config.bitrate, 1);
  assert.strictEqual(reloaded.config.host, '10.0.0.1');
  ok('配置越界被夹紧，落盘后重启可恢复');

  /* ---------- 8) 引擎接线：IPC 方法、事件推送与活动日志 ---------- */
  const wireDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-speedtest-wire-'));
  const backend = new Backend({ userData: wireDir, psDir: dir, version: 'test', electronVersion: 'test' });
  const events = [];
  backend.on('event', e => events.push(e));
  const wirePort = await freePort();

  let r = await backend.invoke('speedtest.getState', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.server.running, false);
  r = await backend.invoke('speedtest.updateConfig', { port: wirePort, mode: 'throttle', bitrate: 1, parallel: 2, protocol: 'tcp', duration: 2 });
  assert.strictEqual(r.data.bitrate, 1);
  r = await backend.invoke('speedtest.startServer', {});
  assert.strictEqual(r.ok && r.data.running, true);
  assert.strictEqual(r.data.endpoints.length, 2, 'TCP 与 UDP 分别监听，两个端点都要报出来');
  r = await backend.invoke('speedtest.startClient', { host: '127.0.0.1', port: wirePort, mode: 'throttle', bitrate: 1, parallel: 2, protocol: 'tcp', duration: 2 });
  assert.strictEqual(r.ok && r.data.mode, 'throttle');
  assert.strictEqual(r.data.bitrate, 1);

  const report = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待 speedtest.done 超时')), 12000);
    const onEvent = e => {
      if (e.type !== 'speedtest.done') return;
      clearTimeout(timer);
      backend.removeListener('event', onEvent);
      resolve(e.data);
    };
    backend.on('event', onEvent);
  });
  assertOneMbps(report.client.avgMbps, '桥接侧均值');
  assertRate(report.client.avgMbps, 1, 3, '桥接侧完成均值');
  assert.ok(events.filter(e => e.type === 'speedtest.tick').length >= 3, 'tick 必须经统一的 real:event 通道推送');
  const serverTick = events.filter(e => e.type === 'speedtest.tick' && Array.isArray(e.data.peers)).pop();
  assert.ok(serverTick && serverTick.data.peers.length >= 1, '服务端 tick 要带客户端列表');
  assert.ok(serverTick.data.peers.some(p => /\d+:/.test(String(p.key)) && p.bitrate === 1), '会话行按 ip:port 独立记账');
  assert.ok(events.some(e => e.type === 'speedtest.peer-report'), '服务端要为每路客户端发出 peer-report');
  ok('引擎事件经统一通道推送：tick / done / peer-report 全部到位');

  r = await backend.invoke('speedtest.getState', {});
  assert.strictEqual(r.data.client.running, false);
  assert.ok(r.data.lastReport, 'getState 要汇总最近报告');
  assert.ok(r.data.historyCount >= 1, 'getState 要报告历史条数：' + r.data.historyCount);
  r = await backend.invoke('speedtest.getHistory', {});
  assert.strictEqual(r.ok, true);
  assert.ok(Array.isArray(r.data) && r.data.length >= 1, '桥接应能列出历史结果');
  const wireHistoryId = r.data[0].id;
  r = await backend.invoke('speedtest.getHistoryReport', { id: wireHistoryId });
  assert.strictEqual(r.ok, true);
  assert.ok(r.data && r.data.id === wireHistoryId, '桥接应能取回历史详情');
  r = await backend.invoke('speedtest.reportText', { format: 'md', id: wireHistoryId });
  assert.strictEqual(r.ok, true);
  assert.ok(/NetDeck 带宽测速报告/.test(r.data.text), '历史报告也要能导出');
  r = await backend.invoke('speedtest.deleteHistory', { id: wireHistoryId });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.ok, true);
  r = await backend.invoke('speedtest.getHistoryReport', { id: wireHistoryId });
  assert.ok(!r.data, '删除后不应再返回该历史');
  r = await backend.invoke('speedtest.clearHistory', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.total, 0);
  r = await backend.invoke('speedtest.exportReport', { format: 'md' });
  assert.strictEqual(r.ok, false);
  assert.ok(/对话框/.test(r.error), '没有保存对话框时诚实报错：' + r.error);
  r = await backend.invoke('speedtest.unknownMethod', {});
  assert.strictEqual(r.ok, false);
  assert.ok(/未知/.test(r.error), '未知方法仍要报错');
  ok('桥接方法表完整，失败路径不伪造成功');

  const snapshot = await backend.invoke('snapshot', {});
  const activity = JSON.stringify((snapshot.data && snapshot.data.activity) || []);
  assert.ok(activity.indexOf('测速') >= 0, '活动日志要记录测速事件');
  ok('测速启停进入活动日志');

  /* ---------- 默认端口迁移口径 + 链路提示 + 时钟差（2.9.13） ----------
     口径：只改新装默认，不动已存配置。已经存过 5201 的用户保持 5201，靠界面提示引导，
     绝不做静默迁移——用户的脚本/防火墙规则里可能写死了端口号。 */
  const portDir = path.join(dir, 'port-link');
  fs.mkdirSync(path.join(portDir, 'speedtest'), { recursive: true });
  fs.writeFileSync(path.join(portDir, 'speedtest', 'config.json'), JSON.stringify({ port: LEGACY_DEFAULT_PORT }), 'utf8');
  const legacyCfg = new SpeedTest({ dataDir: portDir, logger: () => { } });
  assert.strictEqual(legacyCfg.getConfig().port, LEGACY_DEFAULT_PORT, '已存配置的 5201 不能被静默改写');
  const freshCfg = new SpeedTest({ dataDir: path.join(dir, 'port-fresh'), logger: () => { } });
  assert.strictEqual(freshCfg.getConfig().port, DEFAULT_PORT, '新装默认端口必须是 15201');
  assert.strictEqual(DEFAULT_PORT, 15201, '默认端口常量与发布说明一致');
  assert.strictEqual(LEGACY_DEFAULT_PORT, 5201, '旧默认端口保留用于提示文案');
  freshCfg.updateConfig({ port: '' });
  assert.strictEqual(freshCfg.getConfig().port, DEFAULT_PORT, '清空端口输入框必须回落默认值，而不是写成 1');
  freshCfg.updateConfig({ port: 0 });
  assert.strictEqual(freshCfg.getConfig().port, DEFAULT_PORT, '0 端口回落默认值');
  freshCfg.updateConfig({ port: 70000 });
  assert.strictEqual(freshCfg.getConfig().port, 65535, '越界端口夹到上限');
  freshCfg.updateConfig({ port: '25201' });
  assert.strictEqual(freshCfg.getConfig().port, 25201, '字符串端口要按数值解析');
  freshCfg.updateConfig({ port: null });
  assert.strictEqual(freshCfg.getConfig().port, 25201, '未提供端口字段时保持原值');
  await legacyCfg.dispose();
  await freshCfg.dispose();
  ok('端口默认值迁移：新装 15201、已存 5201 不动、空值回落默认');

  const linkSrv = new SpeedTest({ dataDir: path.join(dir, 'link-srv'), logger: () => { } });
  const linkCli = new SpeedTest({ dataDir: path.join(dir, 'link-cli'), logger: () => { } });
  const linkPort = await freePort();
  await linkSrv.startServer({ port: linkPort, bind: '127.0.0.1', link: { iface: 'Ethernet', mtu: 1400, family: 4, source: 'route' } });
  assert.ok(linkSrv.serverLink && linkSrv.serverLink.mtu === 1400, '服务端要留下链路快照：' + JSON.stringify(linkSrv.serverLink));
  assert.strictEqual(linkSrv.serverLink.mss, 1360, 'IPv4 推算 MSS = MTU - 40');
  assert.strictEqual(linkSrv.serverLink.udpPayloadMax, 1372, 'IPv4 UDP 单包上限 = MTU - 28');
  await linkCli.updateConfig({ host: '127.0.0.1', port: linkPort, protocol: 'udp', duration: 2, parallel: 1, mode: 'throttle', bitrate: 1, udpBlock: 1472 });
  const linkEvents = collect(linkCli, ['done']);
  await linkCli.startClient({
    host: '127.0.0.1', port: linkPort, protocol: 'udp', duration: 2, parallel: 1,
    mode: 'throttle', bitrate: 1, udpBlock: 1472,
    link: { iface: 'Ethernet', mtu: 1400, family: 4, source: 'route' }
  });
  await until(() => linkEvents.done.length > 0, 12000);
  const linkReport = linkEvents.done[0];
  assert.ok(linkReport.link && linkReport.link.mtu === 1400,
    '客户端完成报告顶层必须回显链路提示：' + JSON.stringify(linkReport.link));
  assert.strictEqual(linkReport.link.mss, 1360, '客户端链路的推算 MSS');
  /* 客户端 done 里的 server 是裁剪视图（只带统计字段），链路快照属于各端自己的报告：
     服务端侧必须能从它自己的 lastReport 与导出里看到同样的 MTU 口径。 */
  const linkServerReport = linkSrv.lastReport || {};
  assert.ok(linkServerReport.link && linkServerReport.link.mtu === 1400,
    '服务端本机报告要带它启动时的链路快照：' + JSON.stringify(linkServerReport.link));
  assert.ok(/本机链路：出接口 Ethernet · MTU 1400 · 推算 MSS 1360/.test(linkSrv.reportText('md')),
    '服务端导出报告同样写明本机链路');
  const linkMarkdown = linkCli.reportText('md');
  assert.ok(/本机链路：出接口 Ethernet · MTU 1400 · 推算 MSS 1360 字节 · UDP 单包上限 1372 字节/.test(linkMarkdown),
    '导出报告要写明本机链路（推算 MSS 与 UDP 上限）');
  assert.ok(/已超出本机出接口 MTU 1400/.test(linkMarkdown), 'MTU 1400 配 1472 块必须报分片警告');
  assert.ok(/默认端口 15201/.test(linkMarkdown) && /5201/.test(linkMarkdown), '导出报告要交代默认端口变更');
  await linkCli.stopClient().catch(() => { });
  await linkSrv.stopServer();

  const edgeSrv = new SpeedTest({ dataDir: path.join(dir, 'link-edge'), logger: () => { } });
  await edgeSrv.startServer({ port: await freePort(), bind: '127.0.0.1', link: { iface: 'x', mtu: 'abc' } });
  assert.strictEqual(edgeSrv.serverLink, null, '非数值 MTU 的链路提示整体作废，不能造出假 MSS');
  await edgeSrv.startServer({ port: await freePort(), bind: '127.0.0.1', link: { iface: 'tiny', mtu: 10 } });
  assert.strictEqual(edgeSrv.serverLink.mtu, 68, '链路 MTU 夹到 IPv4 最小值 68');
  await edgeSrv.stopServer();
  await edgeSrv.dispose();
  await linkCli.dispose();
  await linkSrv.dispose();
  ok('链路提示透传：MTU/MSS/UDP 上限、分片警告、越界与非法值处理');

  /* 时钟差：回环两端同机，样本中位数必须贴近 0；这条同时守住“抓包时间轴平移不是
     启动空档”的结论——界面与导出都要能把偏差摆出来，用户才不会误读 sentAt。 */
  const clockSend = linkReport.rtt && linkReport.rtt.client && linkReport.rtt.client.clockOffset;
  const clockRecv = linkReport.rtt && linkReport.rtt.server && linkReport.rtt.server.clockOffset;
  assert.ok(clockSend && clockRecv, '两端 RTT 都必须带 clockOffset 节点（形状对称，界面不用兜底）');
  assert.ok(clockSend.samples >= 1 || clockRecv.samples >= 1,
    '回环跑 2 秒至少要有时钟差样本：' + JSON.stringify([clockSend, clockRecv]));
  for (const clock of [clockSend, clockRecv]) {
    if (!clock.samples) continue;
    assert.ok(Math.abs(Number(clock.median)) < 50, '同机回环的时钟差中位数必须贴近 0：' + JSON.stringify(clock));
    assert.ok(Number(clock.spread) >= 0, 'spread 是观测跨度，不能为负：' + JSON.stringify(clock));
    assert.ok(clock.samples <= 240, '时钟差采样必须被环形缓冲封顶：' + clock.samples);
  }
  const clockMarkdown = linkCli.reportText('md');
  if (clockSend.samples || clockRecv.samples) {
    assert.ok(/两端系统时钟差约/.test(clockMarkdown), '有时钟样本就必须导出时钟差说明');
  }
  ok('两端时钟差估计进入 RTT 快照与导出报告');

  await backend.dispose();
  await cli.dispose();
  await cliB.dispose();
  await srv.dispose();
  assert.strictEqual(srv.isServerRunning(), false);
  const reuse = await new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(wirePort, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
  assert.strictEqual(reuse, true, 'dispose 后监听端口必须已释放');
  /* 已 close 但尚未回收的句柄不算残留，只查仍在监听/仍打开的连接。 */
  const live = process._getActiveHandles().filter(h => h && h.constructor &&
    /Socket|Server/.test(String(h.constructor.name)) &&
    (String(h.constructor.name).indexOf('Server') >= 0 ? !!h.listening : h.readyState === 'open'));
  assert.strictEqual(live.length, 0, '不应有残留监听或活动连接：' + live.map(h => h.constructor.name).join(','));
  ok('退出清理彻底：端口释放、无残留句柄');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(wireDir, { recursive: true, force: true });
  console.log('ALL PASS · ' + passed + ' checks');
}

main().catch(err => {
  console.error('SPEEDTEST_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
