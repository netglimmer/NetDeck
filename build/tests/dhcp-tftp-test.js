'use strict';

/* Real-protocol tests for the DHCPv4 server and the TFTP client.
   DHCP uses actual BOOTP datagrams over UDP; TFTP transfers run against the
   NetDeck TFTP server implementation, including blksize/tsize negotiation. */

const assert = require('node:assert');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceManager } = require('../../netdeck/desktop/real/services');
const { Store } = require('../../netdeck/desktop/real/store');
const { parseOptions, intToIp, poolIndexes } = require('../../netdeck/desktop/real/dhcp');
const { DhcpServer } = require('../../netdeck/desktop/real/dhcp');

const results = [];
function ok(name) { results.push('PASS ' + name); console.error('· ' + name); }
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const probe = dgram.createSocket('udp4');
    probe.once('error', reject);
    probe.bind(0, '0.0.0.0', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function macBytes(mac) {
  return Buffer.from(mac.split(/[:-]/).map(part => parseInt(part, 16)));
}
function ipBytes(ip) {
  return Buffer.from(String(ip).split('.').map(Number));
}

function buildDhcp(type, mac, options) {
  const opts = options || {};
  const buf = Buffer.alloc(300);
  buf[0] = 1;
  buf[1] = 1;
  buf[2] = 6;
  buf[3] = 0;
  buf.writeUInt32BE(opts.xid || (Date.now() >>> 0), 4);
  buf.writeUInt16BE(opts.broadcast === false ? 0 : 0x8000, 10);
  if (opts.ciaddr) {
    const parts = String(opts.ciaddr).split('.').map(Number);
    buf.writeUInt32BE(parts.reduce((n, part) => ((n << 8) | part) >>> 0, 0) >>> 0, 12);
  }
  macBytes(mac).copy(buf, 28);
  buf.writeUInt32BE(0x63825363, 236);
  const parts = [];
  const option = (code, payload) => {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    parts.push(Buffer.from([code, data.length]), data);
  };
  option(53, Buffer.from([type]));
  if (opts.hostname) option(12, Buffer.from(opts.hostname, 'utf8'));
  if (opts.requested) option(50, ipBytes(opts.requested));
  if (opts.serverId) option(54, ipBytes(opts.serverId));
  parts.push(Buffer.from([255]));
  Buffer.concat(parts).copy(buf, 240);
  return buf;
}

function parseReply(buf) {
  const out = {
    op: buf[0],
    yiaddr: intToIp(buf.readUInt32BE(16)),
    options: parseOptions(buf, 240)
  };
  const type = out.options.get(53);
  out.type = type && type.length ? type[0] : 0;
  return out;
}

function optionIp(buf, code) {
  const value = buf.options.get(code);
  return value && value.length === 4 ? intToIp(value.readUInt32BE(0)) : '';
}

function recv(socket, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      socket.off('message', onMessage);
      resolve(null);
    }, timeoutMs);
    const onMessage = message => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(message);
    };
    socket.on('message', onMessage);
  });
}

function send(socket, buffer, port) {
  return new Promise(resolve => socket.send(buffer, port, '127.0.0.1', err => resolve(err || null)));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-dhcp-tftp-'));
  const services = new ServiceManager({ dataDir: dir, store: new Store(dir) });
  const dhcpPort = await freeUdpPort();
  const replyPort = await freeUdpPort();
  const client = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    client.once('error', reject);
    client.bind(replyPort, '0.0.0.0', resolve);
  });

  services.setConfig('dhcp', {
    port: dhcpPort,
    bind: '0.0.0.0',
    poolStart: '192.168.82.28',
    poolSize: 2,
    leaseMinutes: 60,
    subnetMask: '255.255.255.128',
    router: '192.168.82.126',
    dns: '8.8.8.8, 1.1.1.1',
    domain: 'lab.local',
    bootFile: 'pxelinux.0',
    replyPort,
    pingBeforeAssign: false,
    persistentLeases: true
  });
  await services.start('dhcp');
  const running = services.getPublic().find(s => s.id === 'dhcp');
  assert.strictEqual(running.status, 'running', 'DHCP 应进入运行状态');
  assert.strictEqual(Number(running.port), dhcpPort, 'DHCP 应固定使用配置端口，不做自动漂移');
  assert.ok(running.serverId, 'DHCP 应确定服务器标识');
  const serverId = running.serverId;
  ok('DHCP 服务启动并固定监听端口');

  const MAC1 = 'AA-BB-CC-00-00-01';
  const MAC2 = 'AA-BB-CC-00-00-02';
  const MAC3 = 'AA-BB-CC-00-00-03';

  assert.strictEqual(await send(client, buildDhcp(1, MAC1, { hostname: 'host-one' }), dhcpPort), null);
  let msg = await recv(client, 3000);
  assert.ok(msg, 'DISCOVER 应收到 OFFER');
  assert.ok(msg.length >= 300, 'DHCP 应答至少填充到 300 字节，实际 ' + msg.length);
  let reply = parseReply(msg);
  assert.strictEqual(reply.op, 2, 'DHCP 应答 op 应为 BOOTREPLY');
  assert.strictEqual(reply.type, 2, '第一个应答应是 DHCPOFFER');
  assert.strictEqual(reply.yiaddr, '192.168.82.28', '应从地址池起始地址开始分配');
  assert.strictEqual(optionIp(reply, 54), serverId, 'Option 54 应为服务器标识');
  assert.strictEqual(optionIp(reply, 1), '255.255.255.128', 'Option 1 应下发配置的子网掩码');
  assert.strictEqual(optionIp(reply, 3), '192.168.82.126', 'Option 3 应下发给定的网关');
  assert.strictEqual(reply.options.get(6).length, 8, 'Option 6 应携带两个 DNS 地址');
  assert.strictEqual(reply.options.get(15).toString('utf8'), 'lab.local', 'Option 15 应下发域名');
  assert.strictEqual(reply.options.get(67).toString('utf8'), 'pxelinux.0', 'Option 67 应下发启动文件名');
  assert.strictEqual(reply.options.get(51).readUInt32BE(0), 3600, 'Option 51 租期应为 3600 秒');
  ok('DHCP DISCOVER → OFFER 与选项下发');

  assert.strictEqual(await send(client, buildDhcp(3, MAC1, { requested: '192.168.82.28', serverId, hostname: 'host-one' }), dhcpPort), null);
  msg = await recv(client, 3000);
  assert.ok(msg, 'REQUEST 应收到 ACK');
  reply = parseReply(msg);
  assert.strictEqual(reply.type, 5, '应答应为 DHCPACK');
  assert.strictEqual(reply.yiaddr, '192.168.82.28', 'ACK 的 yiaddr 应与请求一致');
  let leases = services.getPublic().find(s => s.id === 'dhcp').leases;
  assert.strictEqual(leases.length, 1, 'ACK 后应记录 1 条租约');
  assert.strictEqual(leases[0].mac, MAC1, '租约应以 MAC 为键');
  assert.strictEqual(leases[0].hostname, 'host-one', '租约应记录客户端主机名');
  ok('DHCP REQUEST → ACK 并生成租约');

  assert.strictEqual(await send(client, buildDhcp(1, MAC2, { hostname: 'host-two' }), dhcpPort), null);
  msg = await recv(client, 3000);
  assert.ok(msg, '第二台客户端应收到 OFFER');
  reply = parseReply(msg);
  assert.strictEqual(reply.yiaddr, '192.168.82.29', '第二个地址应按顺序分配');
  assert.strictEqual(await send(client, buildDhcp(3, MAC2, { requested: '192.168.82.29', serverId }), dhcpPort), null);
  msg = await recv(client, 3000);
  assert.ok(msg, '第二台客户端应收到 ACK');
  leases = services.getPublic().find(s => s.id === 'dhcp').leases;
  assert.strictEqual(leases.length, 2, '两台客户端应各有 1 条租约');

  assert.strictEqual(await send(client, buildDhcp(1, MAC3, { hostname: 'host-three' }), dhcpPort), null);
  assert.strictEqual(await recv(client, 800), null, '地址池耗尽时不应再分配地址');
  assert.strictEqual(await send(client, buildDhcp(3, MAC3, { requested: '192.168.82.30', serverId }), dhcpPort), null);
  msg = await recv(client, 2000);
  assert.ok(msg, '池外地址请求应收到 NAK');
  reply = parseReply(msg);
  assert.strictEqual(reply.type, 6, '池外地址请求应回 DHCPNAK');
  ok('DHCP 地址池耗尽与 NAK');

  await services.stop('dhcp');
  await services.start('dhcp');
  leases = services.getPublic().find(s => s.id === 'dhcp').leases;
  assert.strictEqual(leases.length, 2, '持久化租约在服务重启后应保留');
  ok('DHCP 租约持久化');

  assert.strictEqual(await send(client, Buffer.concat([buildDhcp(7, MAC1, { ciaddr: '192.168.82.28' }).subarray(0, 300)]), dhcpPort), null);
  await wait(250);
  leases = services.getPublic().find(s => s.id === 'dhcp').leases;
  assert.strictEqual(leases.length, 1, 'RELEASE 后应释放对应租约');
  ok('DHCP RELEASE 释放租约');

  assert.strictEqual(await send(client, buildDhcp(1, MAC1, { requested: '192.168.82.28' }), dhcpPort), null);
  msg = await recv(client, 3000);
  assert.ok(msg, '释放后的地址应可再次 OFFER');
  assert.strictEqual(parseReply(msg).yiaddr, '192.168.82.28', '释放后的地址应被优先重新分配');
  await services.stop('dhcp');
  client.close();

  const savedLeases = [];
  let releasePing;
  const closingDhcp = new DhcpServer({
    config: { bind: '127.0.0.1', poolStart: '127.0.0.10', poolSize: 2, subnetMask: '255.255.255.0', leaseMinutes: 60, pingBeforeAssign: true, persistentLeases: true, replyPort: 68 },
    loadLeases: () => ({}), saveLeases: rows => savedLeases.push(rows), log: () => { }
  });
  closingDhcp.pingBusy = () => new Promise(resolve => { releasePing = resolve; });
  const closingHandle = closingDhcp.handle({
    type: 3, mac: 'AA-BB-CC-DD-EE-99', requestedIp: '127.0.0.10', ciaddr: '0.0.0.0',
    serverId: '', hostname: '', giaddr: '', flags: 0, chaddr: Buffer.alloc(16), options: new Map()
  }, { address: '127.0.0.1', port: 68 });
  for (let i = 0; i < 100 && !releasePing; i++) await wait(10);
  assert.ok(releasePing, 'DHCP 应进入占用检测等待');
  await closingDhcp.close();
  releasePing(false);
  await closingHandle;
  assert.strictEqual(closingDhcp.leases.size, 0, '关闭后不得提交租约');
  assert.strictEqual(savedLeases.length, 0, '关闭后不得持久化租约');
  ok('DHCP 关闭后不再提交或持久化排队请求');

  /* 地址池越过子网边界时，跨网段地址必须丢弃，否则客户端拿到的是不可达地址。 */
  assert.deepStrictEqual(
    poolIndexes('192.168.1.253', 5, '255.255.255.0'),
    ['192.168.1.253', '192.168.1.254'],
    '地址池不应分配 .255 广播与下一子网地址'
  );
  assert.deepStrictEqual(
    poolIndexes('10.0.0.0', 3, '255.255.255.0'),
    ['10.0.0.1', '10.0.0.2'],
    '地址池应跳过网络号'
  );
  ok('DHCP 地址池跳过网络/广播且不跨子网');

  /* ------------------------------------------------------------- TFTP */
  const tftpPort = await freeUdpPort();
  const root = path.join(dir, 'tftproot');
  fs.mkdirSync(root, { recursive: true });
  const payload = Buffer.alloc(1500);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  fs.writeFileSync(path.join(root, 'fw.bin'), payload);

  services.setConfig('tftp', { port: tftpPort, bind: '127.0.0.1', root, readOnly: false, blockSize: 512 });
  await services.start('tftp');

  const tftpProbe = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    tftpProbe.once('error', reject);
    tftpProbe.bind(0, '0.0.0.0', resolve);
  });
  const outsideTftp = path.join(dir, 'tftp-outside-secret');
  fs.writeFileSync(outsideTftp, 'TFTP_OUTSIDE_SECRET');
  let tftpSymlink = true;
  try { fs.symlinkSync(outsideTftp, path.join(root, 'escape')); } catch { tftpSymlink = false; }
  if (tftpSymlink) {
    const rrq = Buffer.from([0, 1, ...Buffer.from('escape\0octet\0')]);
    assert.strictEqual(await send(tftpProbe, rrq, tftpPort), null);
    const denied = await recv(tftpProbe, 2000);
    assert.ok(denied, '符号链接 RRQ 必须收到错误');
    assert.strictEqual(denied.readUInt16BE(0), 5, '符号链接 RRQ 不得返回 DATA');
    assert.ok(!denied.subarray(4).toString().includes('TFTP_OUTSIDE_SECRET'));
    ok('TFTP 下载拒绝符号链接逃逸');
  } else {
    results.push('SKIP TFTP 符号链接（当前平台无创建权限）');
  }
  await new Promise(resolve => tftpProbe.close(resolve));

  const downloadPath = path.join(dir, 'downloads', 'fw.bin');
  services.setConfig('tftp-client', {
    target: '127.0.0.1',
    targetPort: tftpPort,
    direction: 'download',
    remoteFile: 'fw.bin',
    localFile: downloadPath,
    blockSize: 1024,
    timeout: 1500,
    retries: 3
  });
  await services.start('tftp-client');
  const download = await services.send('tftp-client');
  assert.strictEqual(download.direction, 'download', '应返回下载方向');
  assert.strictEqual(download.bytes, payload.length, '下载字节数应与源文件一致');
  assert.strictEqual(download.blockSize, 1024, '应通过 OACK 协商 1024 字节块');
  assert.ok(fs.existsSync(downloadPath), '下载文件应写入本地路径');
  assert.ok(fs.readFileSync(downloadPath).equals(payload), '下载内容应与源文件逐字节一致');
  const leftovers = fs.readdirSync(path.dirname(downloadPath)).filter(name => name.includes('.part-'));
  assert.strictEqual(leftovers.length, 0, '成功下载后不应残留临时文件');
  assert.strictEqual(services.getPublic().find(s => s.id === 'tftp-client').sent, 1, '客户端应统计传输次数');
  ok('TFTP 客户端下载（OACK 块大小协商、落盘完整）');

  const uploadData = Buffer.alloc(2048);
  for (let i = 0; i < uploadData.length; i++) uploadData[i] = (i * 7) % 256;
  const uploadPath = path.join(dir, 'uploads', 'up.bin');
  fs.mkdirSync(path.dirname(uploadPath), { recursive: true });
  fs.writeFileSync(uploadPath, uploadData);
  await services.stop('tftp-client');
  services.setConfig('tftp-client', {
    direction: 'upload',
    remoteFile: 'up.bin',
    localFile: uploadPath,
    blockSize: 512,
    timeout: 1500,
    retries: 3
  });
  await services.start('tftp-client');
  const upload = await services.send('tftp-client');
  assert.strictEqual(upload.direction, 'upload', '应返回上传方向');
  assert.strictEqual(upload.bytes, uploadData.length, '上传字节数应与本地文件一致');
  assert.ok(fs.existsSync(path.join(root, 'up.bin')), '服务器根目录应出现上传文件');
  assert.ok(fs.readFileSync(path.join(root, 'up.bin')).equals(uploadData), '上传内容应逐字节一致（含整块结束处理）');
  ok('TFTP 客户端上传（整块边界与零长度结束块）');

  await services.stop('tftp-client');
  services.setConfig('tftp-client', { remoteFile: 'missing.bin', direction: 'download', timeout: 700, retries: 1 });
  await services.start('tftp-client');
  const missingStarted = Date.now();
  await assert.rejects(() => services.send('tftp-client'), /超时|错误|not found/, '文件不存在时必须如实报超时/错误');
  assert.ok(Date.now() - missingStarted < 1500, '服务端应回 ERROR 1 而不是让客户端反复超时');
  const partial = fs.readdirSync(path.dirname(downloadPath)).filter(name => name.includes('.part-'));
  assert.strictEqual(partial.length, 0, '失败下载不应留下临时文件');
  ok('TFTP 客户端失败上报与临时文件清理');

  await services.stop('tftp');
  services.setConfig('tftp', { readOnly: true });
  await services.start('tftp');
  services.setConfig('tftp-client', { direction: 'upload', remoteFile: 'denied.bin', localFile: uploadPath, timeout: 700, retries: 1 });
  await services.stop('tftp-client');
  await services.start('tftp-client');
  await assert.rejects(() => services.send('tftp-client'), /只读|read-only/, '只读服务端应回 ERROR 2 拒绝上传');
  assert.ok(!fs.existsSync(path.join(root, 'denied.bin')), '被拒绝的上传不应落盘');
  ok('TFTP 只读服务端返回 ERROR 2');

  await services.stop('tftp');
  services.setConfig('tftp', { readOnly: false });
  await services.start('tftp');
  const staleClient = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    staleClient.once('error', reject);
    staleClient.bind(0, '0.0.0.0', resolve);
  });
  const staleAck = new Promise((resolve, reject) => {
    staleClient.once('message', resolve);
    staleClient.once('error', reject);
  });
  const wrq = Buffer.from([0, 2, ...Buffer.from('generation.bin\0octet\0')]);
  assert.strictEqual(await send(staleClient, wrq, tftpPort), null);
  const staleReply = await staleAck;
  assert.strictEqual(staleReply.readUInt16BE(0), 4, 'WRQ 应返回 ACK，实际 ' + staleReply.subarray(4).toString());
  await services.stop('tftp');
  const generationFile = path.join(root, 'generation.bin');
  fs.writeFileSync(generationFile, 'NEW_GENERATION_DATA');
  await wait(5300);
  assert.strictEqual(fs.readFileSync(generationFile, 'utf8'), 'NEW_GENERATION_DATA', '旧 WRQ 超时不得删除新一代文件');
  assert.strictEqual(fs.readdirSync(root).some(name => name.includes('.part-')), false, '停止后不得残留临时文件');
  staleClient.close();
  ok('旧 TFTP WRQ 超时不会删除或覆盖新一代文件');

  await services.stopAll();
  await services.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join('\n'));
  console.log('\nDHCP_TFTP_TESTS_PASSED ' + results.length);
}

main().catch(err => {
  console.error(results.join('\n'));
  console.error('DHCP_TFTP_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
