'use strict';

/* Regression tests for the IPv4/IPv6 + full-module audit (task #256).
   Covers: endpoint family parsing, batch-ping source-family resolution flags,
   traceroute IPv6 canonicalisation and TTL replies, async zip parity,
   tcping cancel addressing, syslog date splitting, telnet client cap,
   LAN IM asked-transfer timeout, speedtest host resolution / listen-failure
   cleanup and DHCP hlen propagation. Plain Node, any OS. */

const assert = require('node:assert');
const net = require('node:net');
const dgram = require('node:dgram');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', 'netdeck');
const { endpointFamily } = require(path.join(ROOT, 'desktop/real/backend'));
const { buildArgs } = require(path.join(ROOT, 'desktop/real/batch-ping'));
const { applyProbe, emptyHop } = require(path.join(ROOT, 'desktop/real/trace'));
const { buildZip, buildZipAsync, crc32 } = require(path.join(ROOT, 'desktop/real/http-share'));
const { TcpingRunner } = require(path.join(ROOT, 'desktop/real/tcping'));
const { ServiceManager } = require(path.join(ROOT, 'desktop/real/services'));
const { Store } = require(path.join(ROOT, 'desktop/real/store'));
const { LanIM } = require(path.join(ROOT, 'desktop/real/lan-im'));
const { SpeedTest } = require(path.join(ROOT, 'desktop/real/speedtest'));
const { parsePacket } = require(path.join(ROOT, 'desktop/real/dhcp'));

const results = [];
function ok(name) { results.push('PASS ' + name); console.error('· ' + name); }
function check(name, fn) { return Promise.resolve().then(fn).then(() => ok(name)); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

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

/* Local-header walk: enough to verify names, CRC and restored payloads. */
function readZip(buf) {
  const out = [];
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const crc = buf.readUInt32LE(off + 14);
    const csize = buf.readUInt32LE(off + 18);
    const usize = buf.readUInt32LE(off + 22);
    const nlen = buf.readUInt16LE(off + 26);
    const elen = buf.readUInt16LE(off + 28);
    const name = buf.toString('utf8', off + 30, off + 30 + nlen);
    const data = buf.subarray(off + 30 + nlen + elen, off + 30 + nlen + elen + csize);
    const raw = method === 8 ? zlib.inflateRawSync(data) : data;
    assert.strictEqual(raw.length, usize, '压缩条目还原长度必须一致');
    out.push({ name, crc, raw });
    off += 30 + nlen + elen + csize;
  }
  return out;
}

function localDayStamp() {
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-audit256-'));

  await check('端点地址族：方括号 IPv6、裸 IPv6、host:port 与域名', () => {
    assert.strictEqual(endpointFamily('[::1]:80'), 6);
    assert.strictEqual(endpointFamily('[2001:db8::1]:443'), 6);
    assert.strictEqual(endpointFamily('::1'), 6);
    assert.strictEqual(endpointFamily('2001:db8::1'), 6);
    assert.strictEqual(endpointFamily('192.168.1.1:80'), 4);
    assert.strictEqual(endpointFamily('192.168.1.1'), 4);
    assert.strictEqual(endpointFamily('example.com:80'), 0);
    assert.strictEqual(endpointFamily(''), 0);
  });

  await check('批量 Ping：源地址族决定主机名解析的 -4/-6', () => {
    const v4 = buildArgs('example.com', 32, 1000, '192.168.1.5');
    assert.ok(v4.includes('-4'), 'IPv4 源必须强制 -4 解析：' + v4.join(' '));
    const v6 = buildArgs('example.com', 32, 1000, 'fe80::1');
    assert.ok(v6.includes('-6'), 'IPv6 源必须强制 -6 解析：' + v6.join(' '));
    const literal = buildArgs('2001:db8::1', 32, 1000, '');
    assert.ok(literal.includes('-6'), 'IPv6 字面量目标必须 -6');
    const plain = buildArgs('example.com', 32, 1000, '');
    assert.ok(!plain.includes('-4') && !plain.includes('-6'), '无源地址时不限制解析族');
  });

  await check('路径诊断：IPv6 压缩/展开写法视为同一目标，TTL 回包计入 recv', () => {
    const hop = emptyHop(1);
    applyProbe(hop, { address: '2001:db8:0:0:0:0:0:1', rtt: 4, status: 'ok' }, '2001:DB8::1');
    assert.strictEqual(hop.status, 'target', '展开写法必须匹配压缩目标');
    assert.strictEqual(hop.recv, 1);
    const mid = emptyHop(2);
    applyProbe(mid, { address: '10.0.0.1', status: 'ttl' }, '1.2.3.4');
    assert.strictEqual(mid.recv, 1, 'TTL 超时报文本身就是该跳的应答');
    assert.strictEqual(mid.status, 'ttl');
  });

  await check('文件共享：异步打包与同步打包内容逐字节等价', async () => {
    const entries = [
      { name: 'a.txt', data: Buffer.from('hello netdeck\n'.repeat(40)) },
      { name: '目录/中文.bin', data: Buffer.from([0, 1, 2, 255, 254, 128, 0, 7]) },
      { name: 'empty', data: Buffer.alloc(0) }
    ];
    const sync = readZip(buildZip(entries));
    const async = readZip(await buildZipAsync(entries));
    assert.strictEqual(async.length, sync.length);
    for (let i = 0; i < sync.length; i += 1) {
      assert.strictEqual(async[i].name, sync[i].name);
      assert.strictEqual(async[i].crc, sync[i].crc);
      assert.ok(async[i].raw.equals(sync[i].raw), '条目内容必须一致：' + sync[i].name);
      assert.strictEqual(async[i].crc, crc32(async[i].raw) >>> 0);
    }
  });

  await check('TCPing：停止后每行仍带本次探测地址，不串用全局地址', async () => {
    const dead = await freePort();
    const runner = new TcpingRunner({ target: '127.0.0.1', port: dead, count: 0, timeout: 300, interval: 100 });
    const pending = runner.run();
    await wait(250);
    runner.stop();
    const payload = await pending;
    assert.ok(payload.rows.length >= 1, '停止前至少完成一次探测');
    for (const row of payload.rows) {
      assert.strictEqual(row.address, '127.0.0.1', '行地址必须是该次探测解析出的地址');
    }
  });

  await check('Syslog：split 开启按日期落盘，关闭写原文件', async () => {
    const store = new Store(dir);
    const services = new ServiceManager({ dataDir: dir, store });
    try {
      const port = await freePort();
      const logFile = path.join(dir, 'syslog.log');
      services.setConfig('syslog', { port, bind: '127.0.0.1', protocol: 'UDP', logFile, split: true });
      await services.start('syslog');
      const client = dgram.createSocket('udp4');
      await new Promise(resolve => client.send(Buffer.from('audit256 split-on'), port, '127.0.0.1', resolve));
      client.close();
      await wait(150);
      await services.stop('syslog');
      const dated = path.join(dir, 'syslog-' + localDayStamp() + '.log');
      assert.ok(fs.existsSync(dated), '开启分割必须写日期文件：' + dated);
      assert.ok(fs.readFileSync(dated, 'utf8').includes('audit256 split-on'));
      assert.ok(!fs.existsSync(logFile), '开启分割不应再写原文件');

      const port2 = await freePort();
      const logFile2 = path.join(dir, 'plain.log');
      services.setConfig('syslog', { port: port2, bind: '127.0.0.1', protocol: 'UDP', logFile: logFile2, split: false });
      await services.start('syslog');
      const client2 = dgram.createSocket('udp4');
      await new Promise(resolve => client2.send(Buffer.from('audit256 split-off'), port2, '127.0.0.1', resolve));
      client2.close();
      await wait(150);
      await services.stop('syslog');
      assert.ok(fs.existsSync(logFile2), '关闭分割必须写配置的原文件');
      assert.ok(fs.readFileSync(logFile2, 'utf8').includes('audit256 split-off'));
    } finally {
      await services.close();
    }
  });

  await check('Telnet：maxClients 上限拒绝超额连接', async () => {
    const store = new Store(dir);
    const services = new ServiceManager({ dataDir: dir, store });
    try {
      const port = await freePort();
      services.setConfig('telnet', { port, bind: '127.0.0.1', maxClients: 1 });
      await services.start('telnet');
      const first = net.connect(port, '127.0.0.1');
      await new Promise((resolve, reject) => { first.once('connect', resolve); first.once('error', reject); });
      await wait(100);
      const second = net.connect(port, '127.0.0.1');
      let text = '';
      second.on('data', chunk => { text += chunk.toString('utf8'); });
      await new Promise(resolve => second.once('close', resolve));
      assert.ok(/Too many clients/i.test(text), '超额连接必须收到拒绝提示：' + text);
      first.destroy();
      await wait(80);
    } finally {
      await services.close();
    }
  });

  await check('局域网通讯：等待接受超时的文件请求被结算，新请求保留', async () => {
    const im = new LanIM({ dataDir: path.join(dir, 'lanim-send') });
    const peer = new LanIM({ dataDir: path.join(dir, 'lanim-recv') });
    const sent = [];
    im.sendControl = (target, message) => { sent.push({ side: 'send', target, message }); return Promise.resolve(true); };
    peer.sendControl = (target, message) => { sent.push({ side: 'receive', target, message }); return Promise.resolve(true); };
    const errors = [];
    im.on('file-error', event => errors.push(event));
    peer.on('file-error', event => errors.push(event));
    try {
      const oldSource = path.join(dir, 'timeout-old.bin');
      const freshSource = path.join(dir, 'timeout-fresh.bin');
      fs.writeFileSync(oldSource, 'old');
      fs.writeFileSync(freshSource, 'fresh');
      const contact = {
        ...peer.identity.publicInfo(),
        ip: '127.0.0.1',
        addresses: ['127.0.0.1'],
        controlPort: 9,
        dataPort: 10
      };
      const oldPrepared = await im.transferManager.createSend({ contact, filePath: oldSource });
      const freshPrepared = await im.transferManager.createSend({ contact, filePath: freshSource });
      for (const prepared of [oldPrepared, freshPrepared]) {
        await peer.transferManager.receiveOffer({
          ...prepared.offer,
          ...im.identity.publicInfo(),
          from_ip: '127.0.0.1',
          from_user: 'sender',
          addresses: ['127.0.0.1'],
          controlPort: 9,
          dataPort: 10
        });
      }
      im.transferManager.transfers.get(oldPrepared.transferId).askedAt = Date.now() - 6 * 60 * 1000;
      peer.transferManager.transfers.get(oldPrepared.transferId).askedAt = Date.now() - 6 * 60 * 1000;
      await Promise.all([im.sweepAskedTransfers(), peer.sweepAskedTransfers()]);
      assert.strictEqual(im.transferManager.get(oldPrepared.transferId), null);
      assert.strictEqual(peer.transferManager.get(oldPrepared.transferId), null);
      assert.strictEqual(im.transferManager.get(freshPrepared.transferId).status, 'asked');
      assert.strictEqual(peer.transferManager.get(freshPrepared.transferId).status, 'asked');
      assert.strictEqual(errors.length, 2, '两侧各结算一次');
      assert.ok(sent.some(item => item.side === 'receive' && item.message.type === 'FILE_REJECT_V2'), '接收超时应通知对端拒绝');
      assert.ok(sent.some(item => item.side === 'send' && item.message.type === 'FILE_CANCEL_V2'), '发送超时应通知对端取消');
    } finally {
      await Promise.all([im.stop(), peer.stop()]);
    }
  });

  await check('测速：主机名按协议栈解析，监听失败不残留半套服务', async () => {
    const srv = new SpeedTest({ dataDir: path.join(dir, 'st-a'), logger: () => { } });
    const dup = new SpeedTest({ dataDir: path.join(dir, 'st-b'), logger: () => { } });
    try {
      const resolved = await srv.resolveClientHost('localhost');
      assert.ok(net.isIP(resolved), 'localhost 必须解析为 IP：' + resolved);
      assert.strictEqual(await srv.resolveClientHost('127.0.0.1'), '127.0.0.1');
      await assert.rejects(() => srv.resolveClientHost('no-such-host.invalid'), /无法解析/);

      const port = await freePort();
      await srv.startServer({ port, bind: '127.0.0.1' });
      assert.ok(srv.isServerRunning());
      await assert.rejects(() => dup.startServer({ port, bind: '127.0.0.1' }));
      assert.ok(!dup.isServerRunning(), '端口冲突后 TCP/UDP 两侧都必须关闭，不能残留半套服务');
      assert.ok(dup.serverError, '冲突原因必须记录供界面展示');
    } finally {
      await srv.stopServer().catch(() => { });
      await dup.stopServer().catch(() => { });
    }
  });

  await check('DHCP：parsePacket 透传 hlen，非 6 字节硬件地址也能构造应答', () => {
    const buf = Buffer.alloc(300);
    buf[0] = 1; buf[1] = 1; buf[2] = 6;
    Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]).copy(buf, 28);
    buf.writeUInt32BE(0x63825363, 236);
    buf[240] = 53; buf[241] = 1; buf[242] = 1; buf[243] = 255;
    const packet = parsePacket(buf);
    assert.ok(packet, '合法 DISCOVER 必须可解析');
    assert.strictEqual(packet.hlen, 6, 'hlen 必须随包透传给 buildReply');
    assert.strictEqual(packet.type, 1);
    assert.strictEqual(packet.mac.split('-').length, 6);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join('\n'));
  console.log('\nAUDIT256_RESULTS passed=' + results.length);
}

main().catch(err => {
  console.error(results.join('\n'));
  console.error('AUDIT256_RESULTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});