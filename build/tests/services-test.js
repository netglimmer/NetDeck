'use strict';

/* Functional tests for the real service layer: FTP accounts and rights, TCP
   server/client and UDP server/client split, manual send, and the masked
   config that crosses the IPC boundary. Runs on any OS (no Windows APIs). */

const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceManager } = require('../../netdeck/desktop/real/services');
const { PortScanner } = require('../../netdeck/desktop/real/ports');
const { Store } = require('../../netdeck/desktop/real/store');

const results = [];
function ok(name) { results.push('PASS ' + name); console.error('· ' + name); }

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
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/* A deliberately small FTP client so the tests exercise the real protocol. */
class FtpClient {
  constructor(port) {
    this.port = port;
    this.buffer = '';
    this.pending = null;   // { lines: [], resolve }
  }
  async connect() {
    this.socket = await new Promise((resolve, reject) => {
      const s = net.connect(this.port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    this.socket.on('data', chunk => this.consume(chunk));
    return this.readReply();
  }
  consume(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.search(/\r?\n/)) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (!this.pending) this.pending = { lines: [], resolve: () => { } };
      this.pending.lines.push(line);
      if (/^\d{3} /.test(line)) {
        const done = this.pending;
        this.pending = null;
        done.resolve({ code: Number(line.slice(0, 3)), text: done.lines.join('\n') });
      }
    }
  }
  readReply() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error('FTP 响应超时 · 缓冲区：' + this.buffer));
      }, 3000);
      const previous = this.pending ? this.pending.resolve : null;
      if (previous) previous.call(this.pending, { code: -1, text: '' });
      this.pending = { lines: [], resolve: value => { clearTimeout(timer); resolve(value); } };
    });
  }
  async cmd(line) {
    const promise = this.readReply();
    this.socket.write(line + '\r\n');
    const reply = await promise;
    if (reply.code === -1) return this.cmd(line);
    return reply;
  }
  async pasv() {
    const reply = await this.cmd('PASV');
    const nums = reply.text.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
    assert.ok(nums, 'PASV 必须返回六个数字');
    return { host: nums.slice(1, 5).join('.'), port: Number(nums[5]) * 256 + Number(nums[6]) };
  }
  data(endpoint) {
    return new Promise((resolve, reject) => {
      const s = net.connect(endpoint.port, endpoint.host, () => resolve(s));
      s.once('error', reject);
      setTimeout(() => reject(new Error('数据连接超时')), 3000);
    });
  }
  async stor(name, content) {
    const endpoint = await this.pasv();
    const data = await this.data(endpoint);
    const opened = await this.cmd('STOR ' + name);
    assert.strictEqual(opened.code, 150, 'STOR 应先返回 150');
    data.end(Buffer.from(content, 'utf8'));
    const done = await this.readReply();
    assert.strictEqual(done.code, 226, 'STOR 必须以 226 结束，实际 ' + done.code + ' · ' + done.text);
    return done.code;
  }
  async retr(name) {
    const endpoint = await this.pasv();
    const data = await this.data(endpoint);
    const opened = await this.cmd('RETR ' + name);
    assert.strictEqual(opened.code, 150, 'RETR 应先返回 150');
    const chunks = [];
    await new Promise(resolve => {
      data.on('data', c => chunks.push(c));
      data.on('end', resolve);
      data.on('close', resolve);
    });
    const done = await this.readReply();
    assert.strictEqual(done.code, 226, 'RETR 必须以 226 结束');
    return Buffer.concat(chunks).toString('utf8');
  }
  close() { this.buffer = ''; try { this.socket.destroy(); } catch { } }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-services-'));
  const store = new Store(dir);
  const services = new ServiceManager({ dataDir: dir, store });

  /* 首次启用 FTP：随机口令 + 默认只绑回环，且公开配置不泄露密码字段。 */
  const ftpSeed = services.getConfig('ftp');
  assert.strictEqual(ftpSeed.bind, '127.0.0.1', 'FTP 默认只监听 127.0.0.1');
  assert.strictEqual(ftpSeed.users.length, 1, '首次启用应生成一个初始账号');
  assert.notStrictEqual(ftpSeed.users[0].password, 'netdeck123', '不得继续使用旧版默认口令');
  assert.ok(ftpSeed.users[0].password.length >= 12, '随机口令长度应不少于 12');
  assert.strictEqual(ftpSeed.initialPasswordGenerated, true, '应标记为自动生成口令');
  const ftpSeedPublic = services.publicConfig('ftp', ftpSeed);
  assert.strictEqual(ftpSeedPublic.users[0].password, '', '公开配置不得包含明文口令字段');
  assert.strictEqual(ftpSeedPublic.initialPassword, ftpSeed.users[0].password, '初始随机口令只在本机设置页回显');
  assert.strictEqual(services.getConfig('ftp').users[0].password, ftpSeed.users[0].password, '初始口令必须持久化且稳定');
  services.setConfig('ftp', {
    users: [{ id: 'ftp-netdeck', name: 'netdeck', password: 'changed-pass-123', rights: { get: true, put: true, del: true, rename: true } }]
  });
  const ftpChanged = services.getConfig('ftp');
  assert.strictEqual(ftpChanged.initialPasswordGenerated, false, '用户改过口令后不再标记为自动生成');
  assert.strictEqual(services.publicConfig('ftp', ftpChanged).initialPassword, undefined, '改过口令后不再回显初始口令');
  ok('FTP 安全默认：随机口令、回环绑定与公开配置脱敏');

  /* 迁移旧版默认账号：只替换 netdeck/netdeck123，保留显式绑定地址。 */
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-services-legacy-'));
  fs.writeFileSync(path.join(legacyDir, 'ipop-real-store.json'), JSON.stringify({
    serviceConfigs: {
      ftp: {
        port: 21, bind: '0.0.0.0', users: [{
          id: 'ftp-netdeck', name: 'netdeck', password: 'netdeck123', dir: '',
          rights: { get: true, put: true, del: true, rename: true }
        }]
      }
    }
  }), 'utf8');
  const legacyServices = new ServiceManager({ dataDir: legacyDir, store: new Store(legacyDir) });
  const migratedFtp = legacyServices.getConfig('ftp');
  assert.notStrictEqual(migratedFtp.users[0].password, 'netdeck123', '旧版默认口令必须自动轮换');
  assert.strictEqual(migratedFtp.bind, '0.0.0.0', '迁移不得悄悄改变用户显式设置的绑定地址');
  await legacyServices.close();
  fs.rmSync(legacyDir, { recursive: true, force: true });
  ok('FTP 旧版默认口令自动迁移');

  /* 批量 Ping 的记忆项：目标列表、源地址与禁用主机必须原样往返。 */
  services.setConfig('batchping', {
    targets: '192.168.82.32-37\nfe80::1',
    source: ' [192.168.82.5] ',
    count: 200,
    disabled: ['192.168.82.33', '  ', 'fe80::1']
  });
  const batchCfg = services.getConfig('batchping');
  assert.strictEqual(batchCfg.targets, '192.168.82.32-37\nfe80::1', '目标列表应原样保存');
  assert.strictEqual(batchCfg.source, '192.168.82.5', '源地址应去掉方括号与空白');
  assert.strictEqual(batchCfg.count, 200, '200 次不应在配置规范化时被截到 50');
  services.setConfig('batchping', { count: 0 });
  assert.strictEqual(services.getConfig('batchping').count, 0, '0 表示不限次数，规范化时不应回退为默认值');
  assert.deepStrictEqual(batchCfg.disabled, ['192.168.82.33', 'fe80::1'], '禁用列表应保留有效主机');
  ok('批量 Ping 记忆：目标、源地址与禁用列表');

  const ftpPort = await freePort();
  const tcpPort = await freePort();
  const udpPort = await freePort();

  /* ------------------------------------------------- FTP accounts + rights */
  services.setConfig('ftp', {
    port: ftpPort,
    anonymous: false,
    perUserDir: true,
    users: [
      { id: 'u-admin', name: 'ipop', password: 'secret1', rights: { get: true, put: true, del: true, rename: true } },
      { id: 'u-read', name: 'viewer', password: 'read123', rights: { get: true, put: false, del: false, rename: false } },
      { id: 'u-escape', name: 'escape', password: 'escape123', dir: '../../outside', rights: { get: true, put: true, del: true, rename: true } }
    ]
  });
  const ftpPublic = services.getPublic().find(s => s.id === 'ftp');
  assert.deepStrictEqual(ftpPublic.config.users.map(u => u.name), ['ipop', 'viewer', 'escape'], '公开配置应列出账号');
  assert.strictEqual(ftpPublic.config.users[0].password, '', '公开配置不得包含明文密码');
  assert.strictEqual(ftpPublic.config.users[0].hasPassword, true, '公开配置应标记该账号已设密码');
  assert.strictEqual(services.getConfig('ftp').users[0].password, 'secret1', '内部配置保留真实密码');

  // Blank password in a later patch must not wipe the stored secret.
  services.setConfig('ftp', { users: [{ id: 'u-admin', name: 'ipop', password: '', rights: { get: true, put: true, del: true, rename: true } }] });
  assert.strictEqual(services.getConfig('ftp').users[0].password, 'secret1', '留空表示不修改密码');
  services.setConfig('ftp', { users: [
    { id: 'u-admin', name: 'ipop', password: 'secret1', rights: { get: true, put: true, del: true, rename: true } },
    { id: 'u-read', name: 'viewer', password: 'read123', rights: { get: true, put: false, del: false, rename: false } },
    { id: 'u-escape', name: 'escape', password: 'escape123', dir: '../../outside', rights: { get: true, put: true, del: true, rename: true } }
  ] });
  ok('FTP 配置：账号列表、密码掩码与留空保持');

  await services.start('ftp');
  assert.strictEqual(services.getPublic().find(s => s.id === 'ftp').status, 'running', 'FTP 应处于运行状态');

  const anon = new FtpClient(ftpPort);
  const banner = await anon.connect();
  assert.strictEqual(banner.code, 220, '连接后必须先收到 220 欢迎');
  assert.strictEqual((await anon.cmd('USER anonymous')).code, 530, '匿名登录关闭时必须拒绝');
  assert.strictEqual((await anon.cmd('USER nobody')).code, 530, '未配置的账号必须拒绝');
  anon.close();

  const bad = new FtpClient(ftpPort);
  await bad.connect();
  assert.strictEqual((await bad.cmd('USER viewer')).code, 331);
  assert.strictEqual((await bad.cmd('PASS wrongpass')).code, 530, '密码错误必须拒绝');
  assert.strictEqual((await bad.cmd('PWD')).code, 530, '未登录不得执行 PWD');
  bad.close();
  ok('FTP 认证：未知账号 / 密码错误 / 未登录拦截');

  const admin = new FtpClient(ftpPort);
  await admin.connect();
  assert.strictEqual((await admin.cmd('USER ipop')).code, 331);
  const login = await admin.cmd('PASS secret1');
  assert.strictEqual(login.code, 230, '正确账号密码必须登录成功 · ' + login.text);
  const pwd = await admin.cmd('PWD');
  assert.strictEqual(pwd.code, 257, '登录后 PWD 应返回该账号的根目录');
  await admin.stor('note.txt', 'written-by-ipop');
  const readBack = await admin.retr('note.txt');
  assert.strictEqual(readBack, 'written-by-ipop', 'RETR 必须取回 STOR 写入的字节');
  assert.strictEqual(fs.existsSync(path.join(dir, 'service-data', 'ftp', 'root', 'ipop', 'note.txt')), true, '管理员写入必须落在 ipop 目录');
  admin.close();

  const guest = new FtpClient(ftpPort);
  await guest.connect();
  assert.strictEqual((await guest.cmd('USER viewer')).code, 331);
  assert.strictEqual((await guest.cmd('PASS read123')).code, 230, '只读账号应能登录');
  const denied = await guest.cmd('STOR hack.txt');
  assert.strictEqual(denied.code, 550, '只读账号的 STOR 必须被拒绝，实际 ' + denied.code + ' · ' + denied.text);
  assert.strictEqual(fs.existsSync(path.join(dir, 'service-data', 'ftp', 'root', 'viewer', 'hack.txt')), false, '权限拒绝后不得落盘');
  const list = await guest.cmd('LIST');
  assert.ok([150, 226, 425].includes(list.code), '只读账号可以列目录，实际 ' + list.code);
  guest.close();
  ok('FTP 权限：per-user 目录、读写与拒绝');

  const escape = new FtpClient(ftpPort);
  await escape.connect();
  assert.strictEqual((await escape.cmd('USER escape')).code, 331);
  assert.strictEqual((await escape.cmd('PASS escape123')).code, 230, '越界目录账号仍可登录');
  await escape.stor('escape-note.txt', 'must-stay-inside');
  const escapeRoot = path.join(dir, 'service-data', 'ftp', 'root');
  assert.strictEqual(fs.existsSync(path.join(escapeRoot, 'escape-note.txt')), true, '越界个人目录必须回退到服务根目录');
  assert.strictEqual(fs.existsSync(path.join(dir, 'service-data', 'ftp', 'outside', 'escape-note.txt')), false, '任何写入都不得跳出服务根目录');
  escape.close();
  ok('FTP 个人目录不能跳出服务根目录');

  await services.stop('ftp');
  const symlinkRoot = path.join(dir, 'ftp-symlink-root');
  fs.mkdirSync(symlinkRoot, { recursive: true });
  const outsideSecret = path.join(dir, 'ftp-outside-secret');
  fs.writeFileSync(outsideSecret, 'FTP_OUTSIDE_SECRET');
  let canSymlink = true;
  try { fs.symlinkSync(outsideSecret, path.join(symlinkRoot, 'escape')); } catch { canSymlink = false; }
  if (canSymlink) {
    services.setConfig('ftp', { root: symlinkRoot, anonymous: true, allowWrite: false });
    await services.start('ftp');
    const ftp = new FtpClient(services.getPublic().find(s => s.id === 'ftp').port);
    await ftp.connect();
    await ftp.cmd('USER anonymous');
    await ftp.cmd('PASS x');
    const denied = await ftp.cmd('RETR escape');
    assert.ok([451, 550].includes(denied.code), '符号链接文件必须拒绝下载，实际 ' + denied.code + ' ' + denied.text);
    ftp.close();
    await services.stop('ftp');
    ok('FTP 下载拒绝符号链接逃逸');
  } else {
    results.push('SKIP FTP 符号链接（当前平台无创建权限）');
  }

  const listed = fs.readdirSync(path.join(dir, 'service-data', 'ftp', 'root'));
  assert.ok(listed.includes('ipop') && listed.includes('viewer'), '每账号独立目录：' + listed.join(','));

  /* ----------------------------------------- TCP server + TCP client */
  services.setConfig('tcp', { port: tcpPort, echo: true, logPayload: true });
  services.setConfig('tcp-client', { target: '127.0.0.1', targetPort: tcpPort, connectOnStart: true, autoReconnect: true, timeout: 2000 });
  await services.start('tcp');
  await services.start('tcp-client');
  for (let i = 0; i < 40 && services.getPublic().find(s => s.id === 'tcp-client').link !== '已连接'; i++) await wait(50);
  assert.strictEqual(services.getPublic().find(s => s.id === 'tcp-client').link, '已连接', 'TCP 客户端必须真正建立连接');

  await services.send('tcp-client', { payload: 'ping-from-client' });
  await wait(150);
  const tcpClient = services.getPublic().find(s => s.id === 'tcp-client');
  const tcpServer = services.getPublic().find(s => s.id === 'tcp');
  assert.ok(tcpServer.rxBytes >= 'ping-from-client'.length, 'TCP 服务端应收到客户端字节：' + tcpServer.rxBytes);
  assert.ok(tcpClient.rxBytes >= 'ping-from-client'.length, 'TCP 客户端应收到回显字节：' + tcpClient.rxBytes);
  await services.send('tcp', { payload: 'push-from-server' });
  await wait(150);
  assert.ok(services.getPublic().find(s => s.id === 'tcp-client').rxBytes >= 'ping-from-client'.length + 'push-from-server'.length, '服务端主动推送应到达客户端');
  ok('TCP 客户端/服务端：连接、回显、双向手动发送');

  // Stopping the server must drive the client into reconnect, not a crash.
  await services.stop('tcp');
  await wait(200);
  const link = services.getPublic().find(s => s.id === 'tcp-client').link;
  assert.ok(['已断开', '重连中', '连接中', '已连接'].includes(link), '断开后客户端状态应可恢复：' + link);
  await services.start('tcp');
  for (let i = 0; i < 80 && services.getPublic().find(s => s.id === 'tcp-client').link !== '已连接'; i++) await wait(100);
  assert.strictEqual(services.getPublic().find(s => s.id === 'tcp-client').link, '已连接', '目标恢复后客户端应自动重连');

  /* ------------------------------------------ UDP server + UDP client */
  services.setConfig('udp', { port: udpPort, echo: 'raw', logPayload: true });
  services.setConfig('udp-client', { target: '127.0.0.1', targetPort: udpPort, port: 0 });
  await services.start('udp');
  await services.start('udp-client');
  const udpPublic = services.getPublic().find(s => s.id === 'udp-client');
  assert.strictEqual(udpPublic.link, '就绪', 'UDP 客户端应绑定本地端口');
  assert.ok(Number(udpPublic.listening) > 0, 'UDP 客户端本地端口应为真实值：' + udpPublic.listening);
  await services.send('udp-client', { payload: 'udp-from-client' });
  await wait(200);
  assert.ok(services.getPublic().find(s => s.id === 'udp').rxBytes >= 'udp-from-client'.length, 'UDP 服务端应收到报文');
  assert.ok(services.getPublic().find(s => s.id === 'udp-client').rxBytes >= 'udp-from-client'.length, 'UDP 服务端回显应到达客户端');
  await services.send('udp', { payload: 'udp-reply' });
  await wait(200);
  assert.ok(services.getPublic().find(s => s.id === 'udp-client').rxBytes >= 'udp-from-client'.length + 'udp-reply'.length, '服务端回复应到达最后通信方');
  assert.strictEqual(services.getPublic().find(s => s.id === 'udp').conns, 1, 'UDP 服务端应统计到 1 个远端');
  ok('UDP 客户端/服务端：收发、回显、按最后来源回复');

  /* ---------------------------------------------- HEX payloads + errors */
  const hex = await services.send('udp-client', { payload: '48 65 6c 6c 6f', mode: 'HEX' });
  assert.strictEqual(hex.bytes, 5, 'HEX 内容应按字节解析');
  await assert.rejects(() => services.send('udp-client', { payload: '486', mode: 'HEX' }), /偶数/, '奇数 HEX 应报错');
  await assert.rejects(() => services.send('ping', { payload: 'x' }), /未启动/, 'Ping 没有发送通道');
  await services.stop('udp-client');
  await assert.rejects(() => services.send('udp-client', { payload: 'x' }), /未启动/, '未启动时发送应报错');
  await services.stop('udp');
  await services.start('udp');
  await assert.rejects(() => services.send('udp', { payload: 'no-peer' }), /尚未收到任何远端报文/, '服务端无远端时不得盲发');
  ok('发送校验：HEX 解析、能力限制、未启动/无对端拦截');

  /* ------------------------------------------- scheduled client sending */
  services.setConfig('udp-client', { target: '127.0.0.1', targetPort: udpPort, sendInterval: 120, payload: 'tick' });
  await services.start('udp-client');
  await wait(520);
  const sentCount = services.getPublic().find(s => s.id === 'udp-client').sent;
  assert.ok(sentCount >= 2, '定时发送应实际触发，计数 ' + sentCount);
  assert.strictEqual(services.getPublic().find(s => s.id === 'udp').conns, 1, '定时发送仍只对应一个远端');
  ok('UDP 客户端定时发送');

  /* --------------------------------------------- bind + port range checks */
  assert.throws(() => services.setConfig('tcp', { bind: '999.1.1.1' }), /绑定地址/, '越界 IPv4 必须拒绝');
  assert.strictEqual(services.getConfig('tcp').bind, '0.0.0.0', '非法绑定地址不得写入配置');
  services.setConfig('tcp', { bind: '127.0.0.1' });
  assert.strictEqual(services.getConfig('tcp').bind, '127.0.0.1', '合法绑定地址应保存');
  services.setConfig('tcp', { bind: '0.0.0.0' });

  const scanner = new PortScanner();
  assert.strictEqual(scanner.parseRange('1-65535').length, 65535, '1-65535 必须完整展开');
  assert.deepStrictEqual(scanner.parseRange('9,1-3,3'), [1, 2, 3, 9], '列表与区间应去重排序');
  assert.throws(() => scanner.parseRange('0-80'), /1 - 65535/, '端口 0 必须拒绝');
  assert.throws(() => scanner.parseRange('1-65536'), /1 - 65535/, '超过 65535 必须拒绝');
  assert.throws(() => scanner.parseRange('70000'), /端口格式无效/, '单个越界端口必须拒绝');
  ok('绑定地址校验与 1-65535 端口范围');

  /* ------------------------------------------------------ SMTP client */
  const smtpPort = await freePort();
  services.setConfig('smtp', { port: smtpPort, domain: 'ipop.test', account: 'alert@ipop.test', maxSizeMb: 5 });
  await services.start('smtp');
  services.setConfig('smtp-client', {
    target: '127.0.0.1', targetPort: smtpPort, timeout: 3000,
    from: 'ipop@ipop.test', to: 'admin@ipop.test', subject: 'IPOP-TEST', body: 'hello-smtp'
  });
  await services.start('smtp-client');
  const mail = await services.send('smtp-client');
  assert.ok(mail.bytes > 0, 'SMTP 投递应返回邮件字节数');
  assert.match(mail.summary || '', /admin@ipop\.test/, '投递结果应包含收件人');
  const mailDir = path.join(dir, 'service-data', 'smtp', 'messages');
  const mailFiles = fs.readdirSync(mailDir).filter(name => name.endsWith('.eml'));
  assert.strictEqual(mailFiles.length, 1, 'SMTP 服务端应写入 1 封邮件，实际 ' + mailFiles.length);
  const mailRaw = fs.readFileSync(path.join(mailDir, mailFiles[0]), 'utf8');
  assert.match(mailRaw, /Subject: IPOP-TEST/, '邮件主题应写入 .eml');
  assert.ok(mailRaw.includes(Buffer.from('hello-smtp', 'utf8').toString('base64')), '正文应以 Base64 写入');
  assert.strictEqual(services.getPublic().find(s => s.id === 'smtp-client').sent, 1, 'SMTP 客户端应统计投递次数');

  // 与其他服务一致：运行中修改配置需重启后生效。
  services.setConfig('smtp-client', { from: 'not-an-address' });
  await services.stop('smtp-client');
  await services.start('smtp-client');
  await assert.rejects(() => services.send('smtp-client'), /邮件地址无效/, '非法发件人必须拒绝');
  services.setConfig('smtp-client', { from: 'ipop@ipop.test' });
  await services.stop('smtp-client');
  await services.start('smtp-client');
  await services.stop('smtp');
  await assert.rejects(() => services.send('smtp-client'), /ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/, '服务器不可达时必须如实报错');
  ok('SMTP 客户端：真实投递、邮件落盘与失败上报');

  await services.stopAll();
  assert.strictEqual(services.getSummary().running, 0, 'stopAll 后不应有运行中的服务');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'ipop-real-store.json'), 'utf8'));
  assert.strictEqual(persisted.serviceConfigs['tcp-client'].targetPort, tcpPort, '客户端目标端口应持久化');
  assert.strictEqual(persisted.serviceConfigs.ftp.users[0].password, 'secret1', '服务账号密码写入本机 store');
  ok('配置持久化与停止全部服务');

  const pendingStore = { get: () => ({ serviceConfigs: { tcp: { port: 0, bind: '127.0.0.1', echo: true } } }), update: () => { } };
  const pendingServices = new ServiceManager({ dataDir: path.join(dir, 'pending-services'), store: pendingStore });
  const pickListenPort = pendingServices.pickListenPort.bind(pendingServices);
  pendingServices.pickListenPort = async (...args) => { await wait(100); return pickListenPort(...args); };
  const pendingStart = pendingServices.start('tcp');
  await wait(10);
  const stoppedCount = await pendingServices.stopAll();
  await assert.rejects(pendingStart, /取消/);
  assert.strictEqual(stoppedCount, 1, 'stopAll 必须计入正在启动的服务');
  assert.strictEqual(pendingServices.runtimes.has('tcp'), false, '取消启动后不得注册运行时');
  await pendingServices.close();
  ok('stopAll 覆盖启动中的服务并阻止幽灵运行时');

  await services.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join('\n'));
  console.log('\nSERVICES_TESTS_PASSED ' + results.length);
}

main().catch(err => {
  console.error(results.join('\n'));
  console.error('SERVICES_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
