'use strict';
/* Verifies the transparent listen-port fallback used to survive Windows
   reserved-port blocks / another process owning the configured port. */
const assert = require('assert');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceManager } = require('../../netdeck/desktop/real/services');
const { Store } = require('../../netdeck/desktop/real/store');

/* 服务自己的绑定方式：普通 bind（不带 SO_EXCLUSIVEADDRUSE）。用来和探测结果比对。 */
function plainUdpBind(port, address) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const done = result => {
      try { socket.close(() => resolve(result)); } catch { resolve(result); }
    };
    socket.once('error', err => done({ ok: false, code: err && err.code }));
    try { socket.bind({ port, address }, () => done({ ok: true })); } catch (err) { done({ ok: false, code: err && err.code }); }
  });
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.end());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function bindUdp(port, address) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(port, address, () => resolve(socket));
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

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-port-'));
  const store = new Store(dir);
  const services = new ServiceManager({ dataDir: dir, store });
  const results = [];
  const ok = name => { results.push('PASS ' + name); console.log('PASS ' + name); };

  const blockedPort = await freePort();
  const blocker = await listen(blockedPort);

  services.setConfig('tcp', { port: blockedPort, bind: '127.0.0.1', echo: true });
  services.portLookup = async port => (port === blockedPort ? { pid: process.pid, name: 'port-blocker' } : null);
  let conflict = null;
  try { await services.start('tcp'); } catch (err) { conflict = err; }
  assert.ok(conflict, '有进程占用端口时启动必须失败');
  assert.strictEqual(conflict.code, 'EADDRINUSE');
  assert.ok(conflict.message.includes('port-blocker') && conflict.message.includes(String(process.pid)),
    '报错必须带占用进程名与 PID：' + conflict.message);
  const errRow = services.getPublic().find(s => s.id === 'tcp');
  assert.strictEqual(errRow.errorCode, 'EADDRINUSE');
  assert.ok(errRow.error && errRow.error.includes('占用'));
  ok('进程占用端口时报错含进程名与 PID 且不悄悄改端口');

  /* 查不到占用主人 = Windows 保留端口块：保留透明换端口行为。 */
  services.portLookup = async () => null;
  const started = await services.start('tcp');
  assert.strictEqual(started.status, 'running');
  assert.notStrictEqual(started.port, blockedPort, '端口被占用时必须改用其他端口');
  assert.strictEqual(started.requestedPort, blockedPort);
  ok('配置端口被占用时自动改用下一个空闲端口（' + blockedPort + ' → ' + started.port + '）');

  const row = services.getPublic().find(s => s.id === 'tcp');
  assert.strictEqual(row.status, 'running');
  assert.strictEqual(String(row.port), String(started.port));
  assert.strictEqual(String(row.requestedPort), String(blockedPort));
  assert.ok(row.endpoint.endsWith(':' + started.port), 'endpoint 必须报告实际监听端口：' + row.endpoint);
  ok('界面报告实际监听端口与原始请求端口');

  const socket = await new Promise((resolve, reject) => {
    const client = net.connect(started.port, '127.0.0.1', () => resolve(client));
    client.once('error', reject);
  });
  socket.destroy();
  ok('服务确实在回退后的端口上接受连接');

  blocker.close();
  await new Promise(resolve => blocker.once('close', resolve));
  await services.stop('tcp');

  const free = await freePort();
  services.setConfig('tcp', { port: free, bind: '127.0.0.1', echo: true });
  const again = await services.start('tcp');
  assert.strictEqual(again.port, free, '端口空闲时应保持配置值');
  assert.strictEqual(again.requestedPort, free);
  ok('端口空闲时不改变配置端口');
  await services.stop('tcp');

  /* ---- Bug 3 回归：绑定地址不在本机时，绝不能伪装成“端口被占用” ----
     现象：启动 DHCP/TFTP/Syslog 等 UDP 服务时“任何端口都提示被占用”，但
     Windows 资源监视器里查不到占用进程。根因：配置里的绑定地址已不在本机
     网卡上（改过 IP / 网卡掉线），bind 抛的是 EADDRNOTAVAIL，旧代码把它和
     EADDRINUSE 一律当成端口不可用，于是每个端口都报“占用”。 */
  const BOGUS = '192.0.2.1'; // TEST-NET-1，永不分配到本机网卡 → bind 必然 EADDRNOTAVAIL
  const anyFree = await freePort();

  assert.strictEqual(await services.portAvailable(anyFree, '127.0.0.1', true), true, '回环空闲 UDP 端口应为可用');
  assert.strictEqual(await services.portAvailable(anyFree, BOGUS, true), false, '失效地址的端口探测仍返回布尔 false');

  const badProbe = await services.probeListen(anyFree, BOGUS, true);
  assert.strictEqual(badProbe.ok, false);
  assert.strictEqual(badProbe.code, 'EADDRNOTAVAIL', '失效地址必须是 EADDRNOTAVAIL，不能当成占用：' + JSON.stringify(badProbe));

  const held = await freePort();
  const heldSrv = await listen(held);
  const inuse = await services.probeListen(held, '127.0.0.1', false);
  heldSrv.close();
  assert.strictEqual(inuse.ok, false);
  assert.strictEqual(inuse.code, 'EADDRINUSE', '端口真冲突才报 EADDRINUSE：' + JSON.stringify(inuse));

  services.portLookup = async () => null;
  services.setConfig('udp', { port: anyFree, bind: BOGUS });
  let addrErr = null;
  try { await services.start('udp'); } catch (err) { addrErr = err; }
  assert.ok(addrErr, '绑定失效地址时 UDP 服务必须启动失败');
  assert.strictEqual(addrErr.code, 'EADDRNOTAVAIL');
  assert.strictEqual(addrErr.isPortConflict, false, '地址失效不属于端口冲突');
  assert.ok(!/已被进程|（PID/.test(addrErr.message), '不得伪装成进程占用：' + addrErr.message);
  assert.ok(addrErr.message.includes('不在本机网卡') && addrErr.message.includes('地址失效'),
    '必须说明是地址失效并给出可操作提示：' + addrErr.message);
  assert.strictEqual(services.getPublic().find(s => s.id === 'udp').errorCode, 'EADDRNOTAVAIL');

  services.setConfig('dhcp', { port: anyFree, bind: BOGUS });
  let dhcpErr = null;
  try { await services.start('dhcp'); } catch (err) { dhcpErr = err; }
  assert.ok(dhcpErr, '绑定失效地址时 DHCP 服务必须启动失败');
  assert.strictEqual(dhcpErr.code, 'EADDRNOTAVAIL', 'DHCP 也必须报地址失效而非占用：' + dhcpErr.message);
  assert.ok(dhcpErr.message.includes('不在本机网卡'), dhcpErr.message);

  ok('绑定地址不在本机时报 EADDRNOTAVAIL 可操作提示，不再误报端口被占用（含 DHCP 固定端口分支）');

  /* ---- Bug 3 追加回归 1：探测语义必须与服务真实绑定一致 ----
     Windows 上 exclusive:true 附加 SO_EXCLUSIVEADDRUSE，比服务自己的普通 bind 严格。
     实机测得：svchost（Windows 自带 DHCP Server）只占具体地址 203.0.113.10:67，
     普通 bind 0.0.0.0:67 => 成功，exclusive bind 0.0.0.0:67 => WSAEADDRINUSE(10048)，
     于是探测阶段就报“端口被占用”，而资源监视器里根本没有 0.0.0.0:67 的主人。 */
  const probeSrc = fs.readFileSync(path.join(__dirname, '../../netdeck/desktop/real/services.js'), 'utf8');
  const probeBody = probeSrc.slice(probeSrc.indexOf('async probeListen('), probeSrc.indexOf('async portAvailable('));
  assert.ok(probeBody.length > 200, '必须能定位到 probeListen 实现');
  /* 只看真实代码：注释里出现 “exclusive” 是在解释为什么不能用它。 */
  const probeCode = probeBody.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/exclusive/i.test(probeCode), '端口探测不得使用 exclusive 绑定，否则比服务的普通 bind 更严格：' + probeCode);

  const sharePort = await freePort();
  const holder = await bindUdp(sharePort, '127.0.0.1');
  const probeShared = await services.probeListen(sharePort, '0.0.0.0', true);
  const realShared = await plainUdpBind(sharePort, '0.0.0.0');
  assert.strictEqual(probeShared.ok, realShared.ok,
    '探测结论必须与普通 bind 的真实结果一致：probe=' + JSON.stringify(probeShared) + ' real=' + JSON.stringify(realShared));
  assert.strictEqual(probeShared.code, realShared.code, '探测必须保留真实 errno：' + JSON.stringify([probeShared, realShared]));
  holder.close();
  ok('探测与真实绑定语义一致（他人持有同端口具体地址时不再误报占用）');

  /* ---- Bug 3 追加回归 2：本机已有别的 DHCP 服务在监听 67 时必须拦停 ----
     实机测得：Windows 上 svchost（自带 DHCP 服务器）只占了具体地址 203.0.113.10:67，
     普通 bind 0.0.0.0:67 依然能成功——探测“通过”并不等于安全。真让它起来就是同一台
     机器跑两个 DHCP 服务，在网段里互相抢答。必须点名占用进程并给出共存开关。 */
  const dhcpPort = await freePort();
  services.portLookup = async port => (port === dhcpPort ? { pid: 3184, name: 'svchost.exe' } : null);
  services.setConfig('dhcp', { port: dhcpPort, bind: '0.0.0.0', poolStart: '192.0.2.100' });
  let shareErr = null;
  try { await services.start('dhcp'); } catch (err) { shareErr = err; }
  assert.ok(shareErr, '已有其他进程监听该 DHCP 端口时必须拒绝启动：' + shareErr);
  assert.strictEqual(shareErr.code, 'DHCP_PORT_SHARED', '这是共存风险而不是端口占用：' + shareErr.code);
  assert.strictEqual(shareErr.isPortConflict, false, '不能伪装成端口冲突：' + shareErr.isPortConflict);
  assert.ok(shareErr.message.includes('svchost.exe') && shareErr.message.includes('PID 3184'),
    '必须点名占用进程：' + shareErr.message);
  assert.ok(shareErr.message.includes('互相抢答') && shareErr.message.includes('允许与其他 DHCP 服务共存'),
    '必须说明抢答风险并给出共存开关：' + shareErr.message);
  assert.ok(/DHCPServer|DHCP 服务器/.test(shareErr.message) && shareErr.message.includes('Get-Service'), shareErr.message);
  const shareRow = services.getPublic().find(s => s.id === 'dhcp');
  assert.strictEqual(shareRow.errorCode, 'DHCP_PORT_SHARED');
  assert.ok(shareRow.status !== 'running', 'DHCP 绝不能处于运行态：' + shareRow.status);
  ok('本机已有其他程序监听 DHCP 端口时拒绝共存并点名占用者');

  /* 勾选共存后必须放行（用替身 startDhcp，避免测试机真的对外提供 DHCP）。 */
  const originDhcp = services.startDhcp;
  let dhcpReached = false;
  services.startDhcp = async () => { dhcpReached = true; return services.runtimeSkeleton({ status: 'running' }); };
  services.setConfig('dhcp', { port: dhcpPort, bind: '0.0.0.0', poolStart: '192.0.2.100', allowPortShare: true });
  const shared = await services.start('dhcp');
  assert.strictEqual(shared.status, 'running');
  assert.ok(dhcpReached, '勾选共存后必须真正进入 DHCP 启动流程');
  const sharedConfig = services.getConfig('dhcp');
  assert.strictEqual(sharedConfig.allowPortShare, true, '共存开关必须持久化到配置');
  await services.stop('dhcp');
  ok('勾选“允许与其他 DHCP 服务共存”后按隔离实验网放行');

  /* ---- Bug 3 追加回归 3：残余的原始 errno 不得直接进 toast / 状态卡 ----
     探测通过、真实 bind 才失败（被抢占 / 内核态占用）时，旧代码把 Node 原文
     “bind EADDRINUSE 0.0.0.0:67”原样抛出，用户既看不懂也不知道该做什么。 */
  services.portLookup = async () => null;
  /* 本块要测的是「探测通过、真实 bind 才失败」时的文案翻译，跟端口权限无关。
     而 probeListen 会真去 bind UDP/67：在非 root 环境（CI runner）里那一步直接
     EACCES，错误在探测阶段就抛了，压根走不到下面被 stub 的真实启动。所以这里把
     探测固定为通过，让唯一的失败来源就是真实 bind。 */
  const originProbe = services.probeListen;
  services.probeListen = async () => ({ ok: true });
  services.startDhcp = async () => {
    const e = new Error('bind EADDRINUSE 0.0.0.0:67');
    e.code = 'EADDRINUSE';
    e.errno = -4091;
    e.syscall = 'bind';
    throw e;
  };
  services.setConfig('dhcp', { port: 67, bind: '0.0.0.0', poolStart: '192.0.2.100' });
  let rawLeak = null;
  try { await services.start('dhcp'); } catch (err) { rawLeak = err; }
  services.startDhcp = originDhcp;
  services.probeListen = originProbe;
  assert.ok(rawLeak, 'DHCP 真实 bind 失败时启动必须报错');
  assert.ok(!/bind EADDRINUSE/.test(rawLeak.message), '原始 errno 文案不得泄漏给用户：' + rawLeak.message);
  assert.strictEqual(rawLeak.code, 'EADDRINUSE', 'errno 仍要保留给界面配色与排查：' + rawLeak.code);
  assert.ok(rawLeak.isPortConflict === true, '真实 bind 冲突应标记为端口冲突：' + rawLeak.isPortConflict);
  assert.ok(rawLeak.message.includes('无法监听 UDP 0.0.0.0:67'), rawLeak.message);
  assert.ok(/DHCPServer|DHCP 服务器/.test(rawLeak.message) && rawLeak.message.includes('Get-NetUDPEndpoint'),
    'DHCP 端口被占时必须给出系统 DHCP 服务与排查命令提示：' + rawLeak.message);
  assert.ok(rawLeak.message.includes('不会自动改用其他端口'), '要说明 DHCP 不能换端口：' + rawLeak.message);
  const dhcpRow = services.getPublic().find(s => s.id === 'dhcp');
  assert.strictEqual(dhcpRow.errorCode, 'EADDRINUSE');
  assert.ok(dhcpRow.error && !/bind EADDRINUSE/.test(dhcpRow.error), '状态卡同样不得出现原始 errno：' + dhcpRow.error);
  ok('真实 bind 失败的原始 errno 被翻译为可操作的排查提示（DHCP）');

  services.portLookup = async () => null;
  const originUdp = services.startUdp;
  services.startUdp = async () => {
    const e = new Error('bind EACCES 0.0.0.0:80');
    e.code = 'EACCES';
    throw e;
  };
  services.setConfig('udp', { port: await freePort(), bind: '0.0.0.0' });
  let udpRaw = null;
  try { await services.start('udp'); } catch (err) { udpRaw = err; }
  services.startUdp = originUdp;
  assert.ok(udpRaw, 'UDP 真实 bind 失败时启动必须报错');
  assert.ok(!/bind EACCES/.test(udpRaw.message), '原始 errno 文案不得泄漏：' + udpRaw.message);
  assert.ok(udpRaw.message.includes('没有权限监听') && udpRaw.message.includes('excludedportrange'),
    '权限/保留端口类失败要给出管理员与保留区间提示：' + udpRaw.message);
  assert.strictEqual(udpRaw.code, 'EACCES');
  assert.strictEqual(udpRaw.isPortConflict, false, '权限不足不是端口冲突');
  ok('权限/保留端口类残余失败翻译为管理员与 excludedportrange 提示');

  /* 有的封装只留下文案、丢了 err.code，仍要从 "bind EADDRINUSE …" 里补出来再翻译。 */
  const originTelnet = services.startTelnet;
  services.startTelnet = async () => { throw new Error('listen EADDRINUSE :::23'); };
  services.setConfig('telnet', { port: await freePort(), bind: '0.0.0.0' });
  let lostCode = null;
  try { await services.start('telnet'); } catch (err) { lostCode = err; }
  services.startTelnet = originTelnet;
  assert.ok(lostCode, 'Telnet 真实 listen 失败时启动必须报错');
  assert.strictEqual(lostCode.code, 'EADDRINUSE', 'errno 必须从原始文案补回：' + lostCode.code);
  assert.ok(!/listen EADDRINUSE/.test(lostCode.message), '原始 errno 文案不得泄漏：' + lostCode.message);
  assert.ok(lostCode.message.includes('无法监听 TCP 0.0.0.0:'), lostCode.message);
  ok('丢失 err.code 的原始 bind/listen 文案也能补出 errno 并翻译');

  await services.close();

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\nSERVICE_PORT_TESTS_PASSED ' + results.length);
}

main().catch(err => {
  console.error('SERVICE_PORT_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
