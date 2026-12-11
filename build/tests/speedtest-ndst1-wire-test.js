'use strict';
/* NDST1 线上格式三方对账：
   引擎实发字节 ↔ 测试内的规范表 ↔ build/tools/wireshark/ndst1.lua 的解析偏移。

   为什么要三方：2.9.12 之前 Wireshark 把我们的流量按 iperf3 解，抓包看起来像“每包
   丢包 + 序列号 +65536”。修好端口默认值只解决新抓包，旧抓包和别人的工具链要靠这个
   dissector。dissector 一旦和引擎写出顺序失配，就会安静地产出错误字段——比不解析更
   糟。所以这里既做静态偏移对账，也把真实跑出来的字节喂进 Lua 桩里解一遍，和 Node
   自己的解码逐项比对。

   回环节奏：TCP 1 Mbps / UDP 1 Mbps，两个 2 秒任务，绝不跑满速。没有 Lua 解释器时
   只跳过“真跑 dissector”一段，静态对账仍然执行。 */

const assert = require('node:assert');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  SpeedTest, DEFAULT_PORT, LEGACY_DEFAULT_PORT, PROTOCOL_TAG, UDP_MAGIC, UDP_HEADER, STAMP_CHUNKS
} = require('../../netdeck/desktop/real/speedtest');

const ROOT = path.resolve(__dirname, '../..');
const LUA_SCRIPT = path.join(ROOT, 'build/tools/wireshark/ndst1.lua');
const LUA_STUB = path.join(__dirname, 'wireshark-ndst1-stub.lua');
const ENGINE_SOURCE = path.join(ROOT, 'netdeck/desktop/real/speedtest.js');

/* 权威偏移表：谁改了引擎的写出顺序，就必须同时改这里和 .lua，否则本测试直接失败。 */
const SPEC = [
  { name: 'magic', offset: 0, len: 4, field: 'ndst1.magic' },
  { name: 'token', offset: 4, len: 4, field: 'ndst1.token' },
  { name: 'stream', offset: 8, len: 1, field: 'ndst1.stream' },
  { name: 'flags', offset: 9, len: 1, field: 'ndst1.flags' },
  { name: 'seq', offset: 10, len: 4, field: 'ndst1.seq' },
  { name: 'sentAt', offset: 14, len: 8, field: 'ndst1.sentat' }
];
const UDP_FLAG_END = 0x02;
const CONTROL_TYPES = ['start', 'ack', 'data', 'ready', 'tick', 'ping', 'pong', 'done', 'report', 'error', 'bye'];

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
function collect(emitter, types) {
  const got = {};
  for (const type of types) {
    got[type] = [];
    emitter.on(type, data => got[type].push(data));
  }
  return got;
}
async function until(condition, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(10);
  }
  throw new Error('condition timeout');
}
function findLua() {
  for (const candidate of [process.env.NETDECK_LUA, 'lua5.4', 'lua5.3', 'lua', 'luajit']) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ['-v'], { encoding: 'utf8' });
    const usable = probe.status === 0 || (probe.stderr || '').includes('Lua');
    if (!probe.error && usable) return candidate;
  }
  return null;
}
function decodeDatagram(msg) {
  if (msg.length < UDP_HEADER || msg.toString('ascii', 0, 4) !== UDP_MAGIC) return null;
  return {
    magic: msg.toString('ascii', 0, 4),
    token: msg.readUInt32BE(4),
    stream: msg[8],
    flags: msg[9],
    seq: msg.readUInt32BE(10),
    sentAt: msg.readDoubleBE(14),
    length: msg.length,
    payloadZeros: msg.subarray(UDP_HEADER).every(byte => byte === 0)
  };
}

/* dgram 补丁：在真实服务端/客户端套接字上挂一个旁路记录器，拿到原样数据报。
   必须在 startServer 之前安装，因为服务端在 _startServer 里才 createSocket。 */
function tapUdp(sink) {
  const originalCreate = dgram.createSocket;
  dgram.createSocket = function (...args) {
    const socket = originalCreate.apply(this, args);
    const originalOn = socket.on.bind(socket);
    socket.on = function (event, handler) {
      if (event === 'message' && typeof handler === 'function') {
        return originalOn(event, (msg, rinfo) => {
          try { sink(Buffer.from(msg), rinfo); } catch { /* 记录器不能影响协议 */ }
          return handler(msg, rinfo);
        });
      }
      return originalOn(event, handler);
    };
    return socket;
  };
  return function restore() { dgram.createSocket = originalCreate; };
}

/* TCP 旁路代理：客户端连代理，代理转发到真实服务端，双向原样留档每个 chunk。
   这样拿到的是真正落到 socket 上的字节，而不是引擎内部的计数。 */
function startTeeProxy(targetPort) {
  const flows = [];
  const proxy = net.createServer(socket => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    const flow = { toServer: [], toClient: [] };
    flows.push(flow);
    socket.setNoDelay(true);
    upstream.setNoDelay(true);
    socket.on('data', chunk => { flow.toServer.push(Buffer.from(chunk)); upstream.write(chunk); });
    upstream.on('data', chunk => { flow.toClient.push(Buffer.from(chunk)); socket.write(chunk); });
    const forwardClose = () => { if (!upstream.destroyed) upstream.destroy(); };
    const backwardClose = () => { if (!socket.destroyed) socket.destroy(); };
    socket.on('close', forwardClose);
    socket.on('error', forwardClose);
    upstream.on('close', backwardClose);
    upstream.on('error', backwardClose);
  });
  return new Promise(resolve => {
    proxy.listen(0, '127.0.0.1', () => resolve({
      port: proxy.address().port,
      flows,
      close: () => new Promise(done => { proxy.close(() => done()); })
    }));
  });
}

function flowHandshake(flow) {
  const text = Buffer.concat(flow.toServer).toString('utf8');
  const newline = text.indexOf('\n');
  if (newline <= 0) return null;
  try { return JSON.parse(text.slice(0, newline)); } catch { return null; }
}
function jsonLines(text) {
  const rows = [];
  const parts = text.split('\n');
  for (const part of parts.slice(0, -1)) {
    if (!part.trim()) continue;
    rows.push(JSON.parse(part));
  }
  return { rows, tail: parts[parts.length - 1] };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-ndst1-'));
  const engineSource = fs.readFileSync(ENGINE_SOURCE, 'utf8');
  const luaSource = fs.readFileSync(LUA_SCRIPT, 'utf8');

  /* ---------- 1. 引擎侧写出顺序（源码契约） ---------- */
  assert.strictEqual(DEFAULT_PORT, 15201, '引擎默认端口必须是 15201');
  assert.strictEqual(LEGACY_DEFAULT_PORT, 5201, '必须保留 5201 作为旧默认端口常量');
  assert.strictEqual(UDP_MAGIC, 'NDU1');
  assert.strictEqual(PROTOCOL_TAG, 'NDST1');
  assert.strictEqual(UDP_HEADER, 22);
  assert.strictEqual(STAMP_CHUNKS, 64);
  const engineWrites = [
    ["own.write(UDP_MAGIC, 0, 4, 'ascii')", 'magic 写在偏移 0'],
    ['own.writeUInt32BE(job.token, 4)', 'token 写在偏移 4'],
    ['own[8] = i & 0xff', 'stream 写在偏移 8'],
    ['block[9] = 0x02', '结束标记 flags 写在偏移 9'],
    ['packet.writeUInt32BE(seq, 10)', 'seq 写在偏移 10'],
    ['packet.writeDoubleBE(job.udpStampWall, 14)', 'sentAt 写在偏移 14'],
    ['block.copy(packet, 0, 0, 14)', '序号前的头 14 字节按流预填'],
    ['socket.send(block, 0, UDP_HEADER', '结束标记只发 22 字节头'],
    ['if (seq % STAMP_CHUNKS === 0) job.udpStampWall = Date.now()', '时间戳每 ' + STAMP_CHUNKS + ' 包刷新一次']
  ];
  for (const [needle, label] of engineWrites) {
    assert.ok(engineSource.includes(needle), '引擎线上格式已变，dissector 需要同步：' + label + '（找不到 ' + needle + '）');
  }
  ok('引擎 UDP 头写出偏移与规范表一致（' + engineWrites.length + ' 处锚点）');

  /* ---------- 2. dissector 侧偏移（源码契约） ---------- */
  const udpStart = luaSource.indexOf('local function dissect_udp');
  const udpEnd = luaSource.indexOf('UDP 裸 JSON 节拍');
  assert.ok(udpStart > 0 && udpEnd > udpStart, 'ndst1.lua 里必须能定位到 dissect_udp 与它的边界注释');
  const udpBody = luaSource.slice(udpStart, udpEnd);
  assert.ok(udpBody.length > 100, 'ndst1.lua 的 dissect_udp 函数体过短');
  const luaOffsets = new Set();
  for (const match of udpBody.matchAll(/buffer\((\d+),\s*(\d+)\)/g)) {
    luaOffsets.add(match[1] + ':' + match[2]);
  }
  for (const spec of SPEC) {
    assert.ok(luaOffsets.has(spec.offset + ':' + spec.len),
      'ndst1.lua 的 UDP 解析缺少字段 ' + spec.name + '（需要 buffer(' + spec.offset + ', ' + spec.len + ')）');
  }
  assert.ok(luaOffsets.has(UDP_HEADER + ':len - UDP_HEADER') || udpBody.includes('buffer(UDP_HEADER'),
    'ndst1.lua 必须把 UDP_HEADER 之后的字节作为载荷');
  assert.ok(udpBody.includes('len == UDP_HEADER'), 'ndst1.lua 需要“标记包恰好 22 字节”的判定');
  assert.ok(udpBody.includes('0x02'), 'ndst1.lua 需要 flags 0x02 判定');
  assert.ok(luaSource.includes('STAMP_CHUNKS = 64') || luaSource.includes('64 包'),
    'ndst1.lua 的说明里必须保留 64 包时间戳台阶，避免使用者误判丢包');
  assert.ok(luaSource.includes('local UDP_MAGIC = "NDU1"'), 'ndst1.lua 的 magic 常量必须与引擎一致');
  assert.ok(luaSource.includes('local UDP_HEADER = 22'), 'ndst1.lua 的头长度常量必须与引擎一致');
  assert.ok(luaSource.includes('15201'), 'ndst1.lua 默认端口必须跟随新默认值');
  assert.ok(luaSource.includes('5201'), 'ndst1.lua 仍要能解旧抓包的 5201');
  assert.ok(!/pinfo\.protocol/.test(luaSource), 'ndst1.lua 不能用 pinfo.protocol（Lua API 里它不是字符串）');
  assert.ok(!/add_expert_info/.test(luaSource), 'ndst1.lua 不用 add_expert_info，避免版本间签名差异');
  ok('ndst1.lua 的 UDP 偏移与规范表一致，且未使用不稳定的 Lua API');

  /* ---------- 3. 真实 TCP 字节 ---------- */
  const srv = new SpeedTest({ dataDir: path.join(dir, 'srv'), logger: () => { } });
  const cli = new SpeedTest({ dataDir: path.join(dir, 'cli'), logger: () => { } });
  const srvPort = await freePort();
  /* 旁路记录器必须在 startServer 之前装好：服务端的 UDP 套接字是在启动时才创建的。 */
  const seen = [];
  const restore = tapUdp((msg, rinfo) => seen.push({ msg, rinfo }));
  await srv.startServer({ port: srvPort, bind: '127.0.0.1' });
  const proxy = await startTeeProxy(srvPort);

  const tcpEvents = collect(cli, ['done']);
  await cli.startClient({
    host: '127.0.0.1', port: proxy.port, protocol: 'tcp', duration: 2,
    mode: 'throttle', bitrate: 1, parallel: 2, tcpBlock: 4096, omit: 0
  });
  await until(() => tcpEvents.done.length > 0, 12000);
  const tcpDone = tcpEvents.done[0];
  assert.ok(!tcpDone.error, 'TCP 任务不应报错：' + tcpDone.error);
  assert.ok(Number(tcpDone.client.avgMbps) > 0.2, 'TCP 回环任务应当有产出，实测 ' + JSON.stringify(tcpDone.client && tcpDone.client.avgMbps));
  await until(() => proxy.flows.length >= 3, 2000).catch(() => { });
  await cli.stopClient().catch(() => { });

  const controlFlows = proxy.flows.filter(flow => (flowHandshake(flow) || {}).t === 'start');
  const dataFlows = proxy.flows.filter(flow => (flowHandshake(flow) || {}).t === 'data');
  assert.strictEqual(controlFlows.length, 1, '一次任务应只建立一条控制连接');
  assert.strictEqual(dataFlows.length, 2, 'parallel=2 应建立两条数据连接');
  let serverLines = 0;
  for (const flow of controlFlows) {
    const text = Buffer.concat(flow.toClient).toString('utf8');
    assert.ok(text.endsWith('\n'), '服务端控制输出必须以换行收尾');
    const { rows, tail } = jsonLines(text);
    assert.strictEqual(tail, '', '服务端控制行不能被截断');
    assert.ok(rows.length >= 2, '控制连接至少要有 ack 与收尾消息');
    for (const row of rows) {
      assert.strictEqual(row.v, PROTOCOL_TAG, '每条控制行都必须带 v=NDST1（dissector 用它认协议）');
      assert.ok(CONTROL_TYPES.includes(row.t), '未知控制消息类型：' + row.t);
      serverLines += 1;
    }
    const first = flow.toServer[0];
    assert.ok(first && first[0] === 0x7b, '客户端首发必须是 JSON 行（dissector 按首字节分支）');
  }
  assert.ok(dataFlows.length >= 1, '必须出现“JSON 行之后是裸字节块”的数据连接');
  for (const flow of dataFlows) {
    const head = Buffer.concat(flow.toServer.slice(0, 2));
    const newline = head.indexOf(0x0a);
    assert.ok(newline > 0, '数据连接第一行必须是 JSON');
    const handshake = JSON.parse(head.subarray(0, newline).toString('utf8'));
    assert.strictEqual(handshake.v, PROTOCOL_TAG);
    assert.strictEqual(handshake.t, 'data');
    assert.ok(Number.isInteger(handshake.stream) && handshake.stream >= 0, 'data 行必须带 stream 序号');
    const raw = head.subarray(newline + 1);
    assert.ok(raw.length > 0 && raw[0] !== 0x7b, '握手之后的字节不能以 { 开头');
    assert.strictEqual(raw.toString('ascii', 0, 4), UDP_MAGIC,
      'TCP 数据块复用 UDP 模板缓冲，前 4 字节也是 NDU1（dissector 靠 sentAt 合理性区分方向）');
    assert.ok(raw.subarray(4).every(byte => byte === 0), 'TCP 数据块 magic 之后必须是全零填充');
  }
  ok('TCP 控制行 / 数据块的实际字节符合 dissector 的分支假设（' + serverLines + ' 行控制消息）');

  /* ---------- 4. 真实 UDP 字节 ---------- */
  const cliUdp = new SpeedTest({ dataDir: path.join(dir, 'cli-udp'), logger: () => { } });
  const udpBlock = 512;
  const udpEvents = collect(cliUdp, ['done']);
  await cliUdp.startClient({
    host: '127.0.0.1', port: srvPort, protocol: 'udp', duration: 2,
    udpMode: 'rate', bitrate: 1, parallel: 2, udpBlock, omit: 0
  });
  await until(() => udpEvents.done.length > 0, 12000);
  assert.ok(!udpEvents.done[0].error, 'UDP 任务不应报错：' + udpEvents.done[0].error);
  await until(() => {
    const markers = seen.filter(row => decodeDatagram(row.msg) && (decodeDatagram(row.msg).flags & UDP_FLAG_END));
    return markers.length >= 2;
  }, 3000).catch(() => { });
  await sleep(200);
  restore();

  const datagrams = seen.map(row => decodeDatagram(row.msg)).filter(Boolean);
  assert.ok(datagrams.length > 100, 'UDP 任务至少要观测到上百个数据报，实测 ' + datagrams.length);
  const tokens = new Set(datagrams.map(row => row.token));
  assert.strictEqual(tokens.size, 1, '同一会话内 token 必须恒定');
  const token = [...tokens][0];
  assert.ok(token > 0, 'token 不能为 0（0 会让 iPerf3 风格的 0/0 时间戳看起来像异常）');
  const markers = datagrams.filter(row => (row.flags & UDP_FLAG_END) !== 0);
  const datas = datagrams.filter(row => (row.flags & UDP_FLAG_END) === 0);
  assert.ok(markers.length >= 2, '两条并发流都应发出结束标记');
  for (const marker of markers) {
    assert.strictEqual(marker.length, UDP_HEADER, '结束标记必须只含 ' + UDP_HEADER + ' 字节头');
  }
  for (const row of datas) {
    assert.strictEqual(row.length, udpBlock, 'blockSize 含 22 字节头：线上数据报长度应等于 udpBlock');
    assert.ok(row.payloadZeros, '载荷必须是全零填充');
    assert.ok(row.stream < 2, 'stream 必须落在 parallel 范围内');
    assert.ok(Math.abs(row.sentAt - Date.now()) < 120000, 'sentAt 必须是发送端毫秒墙上时间');
  }
  const perStream = new Map();
  for (const row of datas) {
    if (!perStream.has(row.stream)) perStream.set(row.stream, []);
    perStream.get(row.stream).push(row);
  }
  assert.ok(perStream.size >= 2, '必须观测到两条流');
  let stampRuns = 0;
  let maxRun = 0;
  for (const [stream, rows] of perStream) {
    for (let i = 1; i < rows.length; i += 1) {
      assert.strictEqual(rows[i].seq, rows[i - 1].seq + 1,
        '流 ' + stream + ' 的 seq 必须连续（回环无丢包），断点在 ' + rows[i - 1].seq + '→' + rows[i].seq);
    }
    assert.strictEqual(rows[0].seq, 0, '流 ' + stream + ' 首包 seq 必须是 0');
    const marker = markers.find(row => row.stream === stream);
    if (marker) {
      assert.strictEqual(marker.seq, rows[rows.length - 1].seq,
        '结束标记的 seq 必须复用最后一个数据包的序号（不是 +1）');
    }
    /* 时间戳按 64 包刷新：连续相同 sentAt 的长度就是台阶宽度。 */
    let run = 1;
    for (let i = 1; i < rows.length; i += 1) {
      if (rows[i].sentAt === rows[i - 1].sentAt) {
        run += 1;
      } else {
        stampRuns += 1;
        maxRun = Math.max(maxRun, run);
        run = 1;
      }
    }
    maxRun = Math.max(maxRun, run);
  }
  assert.ok(maxRun <= STAMP_CHUNKS, 'sentAt 台阶宽度不能超过 STAMP_CHUNKS=' + STAMP_CHUNKS + '，实测 ' + maxRun);
  assert.ok(stampRuns >= 1, '至少应观测到一次时间戳刷新');
  const ticks = seen
    .map(row => (row.msg[0] === 0x7b ? row.msg.toString('utf8') : null))
    .filter(text => text && text.includes('"v":"' + PROTOCOL_TAG + '"'))
    .map(text => JSON.parse(text));
  assert.ok(ticks.length >= 1, '服务端应通过 UDP 单播裸 JSON 节拍（dissector 的第二条启发式）');
  assert.ok(ticks.every(row => row.t === 'tick'), 'UDP 上的裸 JSON 只应是 tick');
  ok('UDP 实发字节：seq 连续、marker 22 字节、sentAt 台阶 ≤ ' + STAMP_CHUNKS + '（最宽 ' + maxRun + '）、tick 走裸 JSON');

  await cliUdp.stopClient().catch(() => { });
  await srv.stopServer().catch(() => { });
  await proxy.close();
  await cli.dispose().catch(() => { });
  await cliUdp.dispose().catch(() => { });
  await srv.dispose().catch(() => { });

  /* ---------- 5. 把真实字节喂进 dissector ---------- */
  const lua = findLua();
  if (!lua) {
    console.log('[skip] lua dissector run: 未找到 lua5.4/lua 解释器（静态偏移对账已完成）');
  } else {
    const fixture = [];
    const expected = [];
    const picked = new Map();
    for (const row of seen) {
      const decoded = decodeDatagram(row.msg);
      if (!decoded) continue;
      const key = decoded.stream + (decoded.flags & UDP_FLAG_END ? '/m' : '/d');
      const count = picked.get(key) || 0;
      if (decoded.flags & UDP_FLAG_END || count < 12) {
        picked.set(key, count + 1);
        fixture.push('U ' + row.msg.toString('hex'));
        expected.push({ kind: 'U', decoded });
      }
    }
    for (const flow of proxy.flows) {
      for (const chunk of flow.toClient.slice(0, 3)) {
        fixture.push('S ' + chunk.subarray(0, 4096).toString('hex'));
        expected.push({ kind: 'S', text: chunk.subarray(0, 4096).toString('utf8') });
      }
      const head = Buffer.concat(flow.toServer.slice(0, 2)).subarray(0, 3000);
      if (head.length) {
        fixture.push('C ' + head.toString('hex'));
        expected.push({ kind: 'C', text: head.toString('utf8') });
      }
    }
    assert.ok(fixture.length > 10, 'fixture 不能为空');
    const fixturePath = path.join(dir, 'ndst1-fixture.txt');
    fs.writeFileSync(fixturePath, fixture.join('\n') + '\n');
    const run = spawnSync(lua, [LUA_STUB, LUA_SCRIPT, fixturePath], { encoding: 'utf8', cwd: dir });
    assert.strictEqual(run.status, 0, 'dissector 在桩下必须无错退出：' + (run.stderr || '').slice(0, 800));
    const records = new Map();
    const ports = [];
    const prefs = {};
    for (const line of run.stdout.split('\n')) {
      const rec = line.match(/^R (\d+) (\S+) (\d+) (\S+) (.*)$/);
      if (rec) {
        records.set(Number(rec[1]), { kind: rec[2], len: Number(rec[3]), ret: Number(rec[4]), info: rec[5], fields: {} });
        continue;
      }
      const field = line.match(/^F (\d+) (\S+) (\S*) ?(.*)$/);
      if (field) {
        const row = records.get(Number(field[1]));
        if (row) {
          row.fields[field[2]] = field[3].replace(/_/g, ' ');
          if (field[4]) row.raws = Object.assign({}, row.raws, { [field[2]]: field[4] });
        }
        continue;
      }
      const port = line.match(/^P (\S+) (\S+) (\S+)$/);
      if (port) { ports.push(port[1] + '/' + port[2]); continue; }
      const pref = line.match(/^Q (\S+) (.*)$/);
      if (pref) prefs[pref[1]] = pref[2];
    }
    assert.ok(records.size === fixture.length, 'dissector 每条记录都要有输出，期望 ' + fixture.length + ' 实际 ' + records.size);
    let index = 0;
    let udpChecked = 0;
    for (const [recNo, record] of [...records.entries()].sort((a, b) => a[0] - b[0])) {
      const want = expected[index];
      index += 1;
      if (!want) continue;
      if (want.kind === 'U') {
        const decoded = want.decoded;
        assert.strictEqual(record.kind, 'U', '记录 ' + recNo + ' 方向不符');
        assert.strictEqual(record.ret, 1, 'UDP 启发式必须命中记录 ' + recNo);
        assert.strictEqual(record.len, decoded.length, '记录 ' + recNo + ' 长度不符');
        assert.strictEqual(record.fields['ndst1.magic'], 'NDU1', '记录 ' + recNo + ' magic');
        assert.strictEqual(record.fields['ndst1.token'], String(decoded.token), '记录 ' + recNo + ' token');
        assert.strictEqual(record.fields['ndst1.stream'], String(decoded.stream), '记录 ' + recNo + ' stream');
        assert.ok((record.fields['ndst1.seq'] || '').startsWith(String(decoded.seq)),
          '记录 ' + recNo + ' seq：' + record.fields['ndst1.seq'] + ' ≠ ' + decoded.seq);
        assert.ok((record.fields['ndst1.sentat'] || '').startsWith(decoded.sentAt.toFixed(3)),
          '记录 ' + recNo + ' sentAt：' + record.fields['ndst1.sentat'] + ' ≠ ' + decoded.sentAt);
        if (decoded.flags & UDP_FLAG_END) {
          assert.ok(/end-of-stream/.test(record.fields['ndst1.flags'] || ''), '记录 ' + recNo + ' 标记位未识别');
          assert.ok(/marker/.test(record.info), '记录 ' + recNo + ' info 列应标出 marker');
        } else {
          assert.strictEqual(record.fields['ndst1.payload'], 'bytes:' + (decoded.length - UDP_HEADER),
            '记录 ' + recNo + ' 载荷长度');
        }
        udpChecked += 1;
        continue;
      }
      assert.ok(record.ret === record.len || record.ret === 0, 'TCP 记录 ' + recNo + ' 返回值必须是长度');
      const types = Object.keys(record.fields).filter(abbrev => abbrev === 'ndst1.type').length;
      assert.ok(types >= 1, 'TCP 控制记录 ' + recNo + ' 必须解出消息类型');
      assert.ok(CONTROL_TYPES.includes(record.fields['ndst1.type']), '记录 ' + recNo + ' 类型未知：' + record.fields['ndst1.type']);
      assert.ok((record.fields['ndst1.json'] || '').startsWith('{'), '记录 ' + recNo + ' JSON 原文缺失');
    }
    assert.ok(udpChecked > 20, 'UDP 记录交叉验证数量过少：' + udpChecked);
    assert.ok(ports.includes('tcp.port/15201'), 'dissector 必须登记新默认端口，实际 ' + ports.join(','));
    assert.ok(ports.includes('tcp.port/5201'), 'dissector 必须兼容旧默认端口，实际 ' + ports.join(','));
    assert.strictEqual(prefs.port, String(DEFAULT_PORT), 'ndst1.port 偏好默认值必须跟随引擎默认端口');
    ok('dissector 用真实字节解出 ' + udpChecked + ' 个 UDP 记录 + ' + (records.size - udpChecked) + ' 个 TCP 记录，字段与 Node 解码一致');
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('ALL PASS · ' + passed + ' checks');
}

main().catch(err => {
  console.error('FAIL ' + (err && err.stack || err));
  process.exit(1);
});
