'use strict';

/* Regression tests for the defects found in the full-code audit.
   Covers: locale-tolerant ping.exe output, IPv6 wildcard binds, TCP client
   idle behaviour, FTP active-mode bounce protection, service start
   cancellation, IGMP Router Alert, top-level payloadMode, chart escaping and
   the demo-mode traffic totals. Runs on any OS with plain Node. */

const assert = require('node:assert');
const net = require('node:net');
const dgram = require('node:dgram');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const ROOT = path.resolve(__dirname, '..', '..', 'netdeck');
const { WindowsSystem } = require(path.join(ROOT, 'desktop/real/system-win'));
const { parseReply, describeFailure, buildArgs, decodeConsole } = require(path.join(ROOT, 'desktop/real/batch-ping'));
const FRAME = require(path.join(ROOT, 'js/frame.js'));
const { ServiceManager } = require(path.join(ROOT, 'desktop/real/services'));
const { Store } = require(path.join(ROOT, 'desktop/real/store'));

const results = [];
function ok(name) { results.push('PASS ' + name); console.error('· ' + name); }
function check(name, fn) { return Promise.resolve().then(fn).then(() => ok(name)); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort(v6) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, v6 ? '::1' : '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

/* GBK bytes exactly as a Chinese ping.exe writes them (Node cannot encode
   GBK, so the test carries the raw bytes). */
const GBK = {
  timeout: Buffer.from([199, 235, 199, 243, 179, 172, 202, 177, 161, 163]),
  reply: Buffer.from([192, 180, 215, 212, 32, 49, 57, 50, 46, 48, 46, 50, 46, 55, 32, 181, 196, 187, 216, 184, 180, 58, 32,
    215, 214, 189, 218, 61, 51, 50, 32, 202, 177, 188, 228, 61, 49, 52, 109, 115, 32, 84, 84, 76, 61, 49, 50, 56]),
  noHost: Buffer.from([80, 105, 110, 103, 32, 199, 235, 199, 243, 213, 210, 178, 187, 181, 189, 214, 247, 187, 250, 32,
    110, 111, 110, 101, 120, 105, 115, 116, 101, 110, 116, 46, 105, 110, 118, 97, 108, 105, 100, 161, 163, 199, 235,
    188, 236, 178, 233, 184, 195, 195, 251, 179, 198, 163, 172, 200, 187, 186, 243, 214, 216, 202, 212, 161, 163]),
  unreachable: Buffer.from([206, 222, 183, 168, 183, 195, 206, 202, 196, 191, 177, 234, 214, 247, 187, 250, 161, 163])
};

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-audit-'));

  /* -------------------------------------------------- ping.exe 输出解码 */
  await check('中文 ping.exe 输出必须按 GBK 解码后再解析', () => {
    const reply = decodeConsole(GBK.reply, 'gbk');
    assert.ok(reply.includes('来自 192.0.2.7'), 'GBK 解码应还原中文：' + reply);
    const parsed = parseReply(reply);
    assert.strictEqual(parsed.ok, true, '中文回复行必须解析为有效响应');
    assert.strictEqual(parsed.ttl, 128, 'TTL 解析正确');
    assert.strictEqual(parsed.timeMs, 14, '时间解析正确');
    assert.strictEqual(parsed.address, '192.0.2.7', '来源地址解析正确');

    const timeout = decodeConsole(GBK.timeout, 'gbk');
    assert.strictEqual(timeout, '请求超时。');
    assert.strictEqual(parseReply(timeout).ok, false, '超时行不得当成响应');
    assert.strictEqual(describeFailure(timeout, 0), '请求超时', '中文超时必须给出具体原因');

    const noHost = decodeConsole(GBK.noHost, 'gbk');
    assert.strictEqual(describeFailure(noHost, 1), '解析不到主机', '中文“找不到主机”必须识别');
    assert.strictEqual(describeFailure(decodeConsole(GBK.unreachable, 'gbk'), 1), '目标不可达', '中文“无法访问目标主机”必须识别');

    /* latin1 老路径：数字还在，但中文原因彻底丢失。 */
    assert.strictEqual(describeFailure(GBK.timeout.toString('latin1'), 0), '无有效响应', 'latin1 无法给出中文原因');
    assert.strictEqual(describeFailure('Request timed out.', 0), '请求超时');
    assert.strictEqual(describeFailure('', 1), '探测失败（退出码 1）', '未知失败不得谎报为超时');

    /* 非中文语言环境默认不走 GBK：即使字节流是 GBK，ASCII 的 ttl= / 时间字段
       也必须照常解析出来，不能被替换字符破坏。 */
    const asUtf8 = decodeConsole(GBK.reply);
    assert.ok(!asUtf8.includes('来自'), '默认解码不应假设 GBK');
    const stillParses = parseReply(asUtf8);
    assert.strictEqual(stillParses.ok, true, '默认解码下仍应识别有效响应');
    assert.strictEqual(stillParses.ttl, 128, '默认解码下 TTL 仍可读');
    assert.strictEqual(stillParses.timeMs, 14, '默认解码下往返时间仍可读');
    assert.strictEqual(decodeConsole(GBK.timeout, 'UTF-8').includes('请求超时'), false, '显式 utf-8 不走 GBK');
  });

  await check('IPv6 目标的 ping 参数剥离方括号并带上地址族开关', () => {
    const args = buildArgs('[fe80::1]', 32, 1000);
    assert.ok(args.includes('fe80::1'), '方括号必须剥离');
    assert.ok(args.includes('-6'), 'IPv6 目标必须带 -6');
    assert.ok(!args.includes('-4'), '不应同时带 -4');
    assert.ok(buildArgs('192.0.2.1', 32, 1000).indexOf('-6') < 0, 'IPv4 目标不带 -6');
  });

  /* ------------------------------------------------------------ 服务层 */
  const services = new ServiceManager({ dataDir: dir, store: new Store(dir) });

  await check('TCP 客户端连接后空闲超时不得掐断长连接', async () => {
    const port = await freePort();
    let serverSawClose = false;
    const server = net.createServer(socket => {
      socket.on('close', () => { serverSawClose = true; });
      socket.on('data', () => { });
    });
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    services.setConfig('tcp-client', { target: '127.0.0.1', targetPort: port, connectOnStart: true, autoReconnect: false, timeout: 200 });
    await services.start('tcp-client');
    for (let i = 0; i < 60 && services.getPublic().find(s => s.id === 'tcp-client').link !== '已连接'; i++) await wait(50);
    await wait(1500);
    const row = services.getPublic().find(s => s.id === 'tcp-client');
    assert.strictEqual(row.link, '已连接', '空闲 1.5s（远超 timeout=200）后必须仍然连接：' + row.link);
    assert.strictEqual(serverSawClose, false, '服务端不应看到连接被应用自己关掉');
    await services.send('tcp-client', { payload: 'still-alive' });
    await wait(120);
    assert.ok(services.getPublic().find(s => s.id === 'tcp-client').rxBytes >= 0, '空闲后仍可发送');
    await services.stop('tcp-client');
    await new Promise(resolve => server.close(resolve));
  });

  await check('UDP 客户端绑定通配地址时跟随目标地址族（IPv6 不再 EINVAL）', async () => {
    const v6ready = await new Promise(resolve => {
      const probe = dgram.createSocket('udp6');
      probe.once('error', () => resolve(false));
      probe.bind(0, '::1', () => { probe.close(() => resolve(true)); });
    });
    if (!v6ready) { console.error('  (跳过：本机不支持 IPv6)'); return; }
    const port = await new Promise(resolve => {
      const echo = dgram.createSocket('udp6');
      echo.bind(0, '::1', () => {
        const p = echo.address().port;
        echo.on('message', (msg, rinfo) => echo.send(msg, rinfo.port, rinfo.address));
        setTimeout(() => echo.close(() => { }), 4000);
        resolve(p);
      });
    });
    services.setConfig('udp-client', { bind: '0.0.0.0', target: '::1', targetPort: port, port: 0 });
    await services.start('udp-client');
    const row = services.getPublic().find(s => s.id === 'udp-client');
    assert.strictEqual(row.link, '就绪', 'IPv6 目标不得因为绑定 0.0.0.0 而失败：' + (row.lastError || row.link));
    const sent = await services.send('udp-client', { payload: 'v6-roundtrip' });
    assert.ok(sent.bytes > 0, '应真实发出报文');
    for (let i = 0; i < 40 && !(services.getPublic().find(s => s.id === 'udp-client').rxBytes > 0); i++) await wait(50);
    assert.ok(services.getPublic().find(s => s.id === 'udp-client').rxBytes >= 'v6-roundtrip'.length, 'IPv6 回程应被收到');
    await services.stop('udp-client');
  });

  await check('FTP 主动模式只接受控制连接对端地址（防 bounce）', async () => {
    const port = await freePort();
    services.setConfig('ftp', {
      port, anonymous: false, perUserDir: false, allowWrite: true,
      users: [{ id: 'u-audit', name: 'audit', password: 'audit123', rights: { get: true, put: true, del: true, rename: true } }]
    });
    await services.start('ftp');

    /* 极简 FTP 控制连接读取器：按行缓冲，只在收到 “NNN ” 终结行时 resolve。 */
    const ctrl = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    let buffer = '';
    let pending = null;
    const take = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending = null; reject(new Error('FTP 响应超时 · ' + buffer)); }, 3000);
      pending = { resolve: value => { clearTimeout(timer); resolve(value); } };
      if (buffer) consume();
    });
    const consume = () => {
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '').trim();
        buffer = buffer.slice(idx + 1);
        if (pending && /^\d{3} /.test(line)) { const done = pending; pending = null; done.resolve(line); return; }
      }
    };
    ctrl.on('data', chunk => { buffer += chunk.toString('utf8'); consume(); });
    const ask = text => { ctrl.write(text + '\r\n'); return take(); };

    await take();
    await ask('USER audit');
    await ask('PASS audit123');
    const bounce = await ask('PORT 192,0,2,99,44,44');
    assert.ok(bounce.startsWith('501 '), '指向第三方的 PORT 必须拒绝：' + bounce);
    const eprt = await ask('EPRT |1|192.0.2.98|4445|');
    assert.ok(eprt.startsWith('501 '), 'EPRT 同样受限于控制连接对端：' + eprt);
    const accepted = await ask('PORT 127,0,0,1,44,44');
    assert.ok(accepted.startsWith('200 '), '指向对端自身的 PORT 必须接受：' + accepted);
    ctrl.destroy();
    await services.stop('ftp');
  });

  await check('服务在启动过程中被停止不会留下幽灵运行时', async () => {
    const port = await freePort();
    services.setConfig('udp', { port, echo: 'raw' });
    const starting = services.start('udp');
    const stopping = services.stop('udp');
    const outcome = await starting.then(value => ({ value }), err => ({ err }));
    assert.ok(outcome.err, '启动应被取消并抛出错误');
    assert.match(String(outcome.err.message), /取消/, '错误信息应说明是取消：' + outcome.err.message);
    await stopping;
    const row = services.getPublic().find(s => s.id === 'udp');
    assert.notStrictEqual(row.status, 'running', '取消后不得显示为运行中');
    /* 刚建好的监听句柄必须被关掉：同一端口还能重新绑定即说明没有泄漏。 */
    const probe = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.bind(port, '127.0.0.1', resolve);
    });
    await new Promise(resolve => probe.close(resolve));
    assert.notStrictEqual(services.getPublic().find(s => s.id === 'udp').status, 'running', '探测绑定不影响注册状态');
  });

  /* ------------------------------------------------------------ 帧构造 */
  await check('IGMP 报文携带 RFC 2113 Router Alert 且头字段自洽', () => {
    const adapter = { mac: 'AA-BB-CC-DD-EE-FF', ip: '192.0.2.10' };
    const frame = Array.from(FRAME.build('igmp', { srcIp: '192.0.2.10', groupIp: '239.255.255.250' }, adapter, ''));
    const ip = 14;
    const ihl = (frame[ip] & 0x0f) * 4;
    assert.strictEqual(frame[ip] >> 4, 4, '版本必须为 4');
    assert.strictEqual(ihl, 24, '带 4 字节选项时 IHL 必须为 6，实际 ' + ihl);
    const total = (frame[ip + 2] << 8) | frame[ip + 3];
    assert.strictEqual(total, ihl + 8, 'IPv4 总长必须覆盖头部与 IGMP：' + total);
    assert.deepStrictEqual(frame.slice(ip + 20, ip + 24), [0x94, 0x04, 0x00, 0x00], 'Router Alert 选项');
    assert.strictEqual(frame[ip + 8], 1, '组播报告 TTL 必须为 1');
    assert.strictEqual(frame[ip + 9], 2, '协议号必须为 IGMP');
    assert.deepStrictEqual(frame.slice(ip + 16, ip + 20), [239, 255, 255, 250], '目的地址即组播组');
    assert.deepStrictEqual(frame.slice(ip + 28, ip + 32), [239, 255, 255, 250], 'IGMP 组地址字段');
    assert.strictEqual(frame[ip + 24], 0x16, '默认应为 IGMPv2 Report');
    assert.strictEqual(frame[ip + 25], 0, 'IGMP 保留字节必须为 0');
    let sum = 0;
    for (let i = 0; i < ihl; i += 2) sum += (frame[ip + i] << 8) | frame[ip + i + 1];
    while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
    assert.strictEqual(sum & 0xffff, 0xffff, 'IPv4 头校验和必须验证通过');
    let igmpSum = 0;
    for (let i = ip + 24; i < ip + 32; i += 2) igmpSum += (frame[i] << 8) | frame[i + 1];
    while (igmpSum >> 16) igmpSum = (igmpSum & 0xffff) + (igmpSum >> 16);
    assert.strictEqual(igmpSum & 0xffff, 0xffff, 'IGMP 校验和必须验证通过');
  });

  await check('IPv4 头在无选项时仍为 20 字节且总长随载荷变化', () => {
    const adapter = { mac: 'AA-BB-CC-DD-EE-FF', ip: '192.0.2.10' };
    const short = Array.from(FRAME.build('udp', { srcIp: '192.0.2.10', dstIp: '192.0.2.1', srcPort: 4000, dstPort: 4001 }, adapter, 'a'));
    const long = Array.from(FRAME.build('udp', { srcIp: '192.0.2.10', dstIp: '192.0.2.1', srcPort: 4000, dstPort: 4001 }, adapter, new Array(60).fill('x').join('')));
    assert.strictEqual((short[14] & 0x0f) * 4, 20, '无选项时 IHL 为 5');
    assert.strictEqual((short[16] << 8) | short[17], 20 + 8 + 1, '总长 = 头 + UDP 头 + 载荷');
    assert.strictEqual((long[16] << 8) | long[17], 20 + 8 + 60, '总长随载荷增长');
    assert.ok(long.length >= 60, '以太网最小帧必须填充到 60 字节');
  });

  await check('顶层 payloadMode 参与载荷编码（HEX 不再当成文本）', () => {
    const adapter = { mac: 'AA-BB-CC-DD-EE-FF', ip: '192.0.2.10' };
    const fields = { srcIp: '192.0.2.10', dstIp: '192.0.2.1', srcPort: 4000, dstPort: 4001 };
    const hexFrame = Array.from(FRAME.build('udp', Object.assign({ payloadMode: 'HEX' }, fields), adapter, '414243'));
    const asciiFrame = Array.from(FRAME.build('udp', fields, adapter, '414243'));
    assert.strictEqual((hexFrame[16] << 8) | hexFrame[17], 20 + 8 + 3, 'HEX 三个字节');
    assert.strictEqual((asciiFrame[16] << 8) | asciiFrame[17], 20 + 8 + 6, 'ASCII 六个字符');
    /* 以太网最小帧会补零到 60 字节，载荷固定在 14+20+8=42 处。 */
    assert.deepStrictEqual(hexFrame.slice(42, 45), [0x41, 0x42, 0x43], 'HEX 必须解码为 ABC');
    assert.deepStrictEqual(asciiFrame.slice(42, 48), [0x34, 0x31, 0x34, 0x32, 0x34, 0x33], 'ASCII 保留六个字符');
  });

  await check('Sender.buildPreview 采纳顶层 payloadMode', () => {
    const { Sender } = require(path.join(ROOT, 'desktop/real/sender'));
    const store = new Store(dir);
    const sender = new Sender({
      store,
      psDir: path.join(ROOT, 'desktop/ps'),
      captureManager: {},
      getSnapshot: () => ({ adapters: [{ id: 'eth-x', mac: 'AA-BB-CC-DD-EE-FF', ip: '192.0.2.10', state: 'up', type: '以太网' }] })
    });
    const base = { template: 'udp', adapterId: 'eth-x', payload: '414243', fields: { srcIp: '192.0.2.10', dstIp: '192.0.2.1', srcPort: 4000, dstPort: 4001 } };
    const hex = sender.buildPreview(Object.assign({ payloadMode: 'HEX' }, base));
    const ascii = sender.buildPreview(base);
    const bytes = out => out.hex.split(' ');
    const totalLen = out => {
      const b = bytes(out);
      return (parseInt(b[16], 16) << 8) | parseInt(b[17], 16);
    };
    assert.strictEqual(totalLen(hex), 20 + 8 + 3, 'HEX 模式 IPv4 总长应只含三个字节');
    assert.strictEqual(totalLen(ascii), 20 + 8 + 6, 'ASCII 模式六个字符');
    assert.deepStrictEqual(bytes(hex).slice(42, 45), ['41', '42', '43'], '预览字节应为 ABC');
    assert.strictEqual(hex.size, ascii.size, '两者都被以太网最小帧填充到同一长度');
    assert.notStrictEqual(hex.hex, ascii.hex, '两种模式必须产生不同帧');
    assert.strictEqual(hex.adapterId, 'eth-x', '预览使用指定网卡');
  });

  /* -------------------------------------------------------- 图表安全 */
  await check('图表转义标签与颜色，并夹紧异常数值', () => {
    const src = fs.readFileSync(path.join(ROOT, 'js/charts.js'), 'utf8');
    const sandbox = { window: {} };
    sandbox.self = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: 'charts.js' });
    const Charts = sandbox.window.Charts;
    assert.ok(Charts, 'charts.js 应挂载 Charts');
    const evil = '<img src=x onerror=alert(1)>';
    const html = Charts.areaChart([{ name: 'rx', color: 'red"><script>alert(1)</script>', values: [1, 2, 3] }], { labels: [evil, 'b', 'c'] });
    assert.ok(html.includes('&lt;img'), 'X 轴标签必须转义');
    assert.ok(!html.includes('<script>'), '颜色字段不得注入脚本标签');
    assert.ok(!html.includes('NaN'), 'SVG 中不得出现 NaN');
    const broken = Charts.areaChart([{ name: 'rx', color: 'red', values: [NaN, -5, undefined, 4] }], {});
    assert.ok(!broken.includes('NaN'), '非数值必须被夹紧');
    assert.ok(Charts.areaChart([{ name: 'rx', color: 'red', values: [] }], {}).includes('<svg'), '空序列不得抛错');
    assert.strictEqual(Charts.sparkline([1], 'red'), '', '单点迷你图返回空，避免退化路径');
    assert.ok(Charts.sparkline([1, 2, 3], 'red').includes('<path'), '三点应绘制折线');
    assert.ok(Charts.sparkline([NaN, 1, 2], 'red').includes('<path'), '含 NaN 的迷你图仍可用');
    assert.ok(Charts.barRow('a', 140, '1', 'red').includes('width:100'), '百分比必须夹紧');
    assert.ok(Charts.barRow('a', -20, '1', 'red').includes('width:0'), '负百分比夹紧为 0');
    const injected = Charts.barRow('<i>标签</i>', 50, '1', 'red" onmouseover="alert(1)');
    assert.ok(!injected.includes('onmouseover="'), '颜色字段不得逃逸出 style 属性');
    assert.ok(injected.includes('style="width:50%'), '百分比写入内联样式');
  });

  /* -------------------------------------------------- 桌面壳 IPC 信任边界 */
  await check('主进程每个 IPC 入口都校验调用来源', () => {
    const src = fs.readFileSync(path.join(ROOT, 'desktop/main.js'), 'utf8').split('\n');
    const handlers = [];
    src.forEach((line, i) => {
      if (!/ipcMain\.(on|handle)\(/.test(line)) return;
      const window = src.slice(i, i + 5).join('\n');
      handlers.push({ name: (line.match(/'([^']+)'/) || [])[1], guarded: /trustedSender\(/.test(window) });
    });
    assert.ok(handlers.length >= 6, '应覆盖全部 IPC 通道，实际 ' + handlers.length);
    const open = handlers.filter(h => !h.guarded);
    assert.deepStrictEqual(open, [], '存在未校验来源的 IPC 通道：' + open.map(h => h.name).join(', '));
    assert.ok(/isTrustedAppUrl/.test(src.join('\n')), '信任判定必须回到 index.html 的 file URL');
  });

  await check('SecretVault 损坏密钥先备份再重建，不静默覆盖', () => {
    const vaultDir = path.join(dir, 'vault-corrupt');
    fs.mkdirSync(vaultDir, { recursive: true });
    const keyFile = path.join(vaultDir, 'ipop-secret.key');
    fs.writeFileSync(keyFile, Buffer.from('broken'));
    const { SecretVault } = require(path.join(ROOT, 'desktop/real/secret-vault.js'));
    const vault = new SecretVault({ dir: vaultDir });
    const blob = vault.encrypt('secret-pass');
    assert.ok(blob.startsWith('local:'), '应退回本机 AES 加密：' + blob);
    assert.ok(/损坏/.test(vault.lastError), '应提示旧密钥已损坏：' + vault.lastError);
    const backups = fs.readdirSync(vaultDir).filter(name => /^ipop-secret\.key\.corrupt-\d+$/.test(name));
    assert.strictEqual(backups.length, 1, '损坏密钥必须保留备份');
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, backups[0]), 'utf8'), 'broken');
    const again = new SecretVault({ dir: vaultDir });
    assert.strictEqual(again.decrypt(blob), 'secret-pass', '重建后的密钥应可解密新密码');
  });

  await check('服务配置落盘限制为 0600，覆盖旧宽松权限', () => {
    const { Store } = require(path.join(ROOT, 'desktop/real/store'));
    const storeDir = path.join(dir, 'private-store');
    fs.mkdirSync(storeDir, { recursive: true });
    const store = new Store(storeDir);
    store.set('serviceConfigs', { ftp: { users: [{ username: 'alice', password: 'service-secret' }] } });
    if (process.platform !== 'win32') {
      fs.chmodSync(store.file, 0o644);
      store.set('settings', { defaultAdapter: 'eth1' });
      assert.strictEqual(fs.statSync(store.file).mode & 0o777, 0o600);
      assert.ok(!fs.readdirSync(storeDir).some(name => name.endsWith('.tmp')), '保存后不得遗留临时文件');
    }
  });

  /* ------------------------------------------------ 发布与诊断隐私 */
  await check('发布脚本大小写安全转义脚本，并重建干净的 runtime staging', () => {
    const script = `
import importlib.util, subprocess, tempfile, zipfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('build_release', r'${path.join(__dirname, '../build_release.py')}')
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)
source = 'const a = "</ScRiPt>"; const b = "</SCRIPT>"; const c = "</script>";'
escaped = build.inline_script_source(source)
assert escaped.count('<\\\\/') == 3, escaped
assert '</ScRiPt>' not in escaped and '</SCRIPT>' not in escaped and '</script>' not in escaped
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    dist = root / 'stage'
    dist.mkdir()
    (dist / 'NetDeck.exe').write_bytes(b'old-brand')
    (dist / 'stale-runtime.dll').write_bytes(b'stale')
    archive = root / 'electron.zip'
    with zipfile.ZipFile(archive, 'w') as z:
        z.writestr('electron.exe', b'fresh-runtime')
        z.writestr('version', b'45.0.0\\n')
    build.DIST = dist
    build.ELECTRON_ZIP = archive
    build.verify_electron_archive = lambda path: None
    build.ensure_runtime()
    assert (dist / 'electron.exe').read_bytes() == b'fresh-runtime'
    assert build.ELECTRON_VERSION == '45.0.0'
    assert not (dist / 'NetDeck.exe').exists()
    assert not (dist / 'stale-runtime.dll').exists()
    ignored = build.ignore_app_dependencies('', ['LICENSE.md', 'COPYING', 'NOTICE.txt', 'README.md'])
    assert ignored == {'README.md'}, ignored
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        stub = root / 'setup.exe'
        payload = root / 'payload.zip'
        stub.write_bytes(b'NSIS-STUB')
        with zipfile.ZipFile(payload, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr('NetDeck.exe', b'executable')
            z.writestr('resources/app.asar', b'archive')
        build.append_installer_payload(stub, payload)
        assert stub.read_bytes().startswith(b'NSIS-STUB')
        with zipfile.ZipFile(stub) as z:
            assert z.testzip() is None
            assert z.read('NetDeck.exe') == b'executable'
            assert z.read('resources/app.asar') == b'archive'
        hidden_app = root / '.hidden-build' / 'app'
        (hidden_app / 'desktop/ps').mkdir(parents=True)
        (hidden_app / 'assets').mkdir()
        (hidden_app / 'native').mkdir()
        (hidden_app / 'desktop/ps/system.ps1').write_bytes(b'bridge')
        (hidden_app / 'assets/icon.png').write_bytes(b'icon')
        (hidden_app / 'native/addon.node').write_bytes(b'native')
        archive_path = root / 'hidden.asar'
        subprocess.run([str(build.NODE), str(build.ASAR_ENTRY), 'pack', str(hidden_app), str(archive_path),
                        '--unpack', build.asar_unpack_glob(hidden_app)], check=True)
        unpacked = archive_path.with_name(archive_path.name + '.unpacked')
        assert (unpacked / 'desktop/ps/system.ps1').read_bytes() == b'bridge'
        assert (unpacked / 'assets/icon.png').read_bytes() == b'icon'
        assert (unpacked / 'native/addon.node').read_bytes() == b'native'
`;
    const result = spawnSync('python3', ['-c', script], {
      cwd: path.join(__dirname, '../..'), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  });

  await check('发布元数据版本一致，安装器暂存升级且按清单卸载', () => {
    const root = path.join(__dirname, '../..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'netdeck/package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'netdeck/package-lock.json'), 'utf8'));
    assert.strictEqual(lock.version, manifest.version);
    assert.strictEqual(lock.packages[''].version, manifest.version);
    const installer = fs.readFileSync(path.join(root, 'build/installer.nsi'), 'utf8');
    const extractAt = installer.indexOf('extract_payload.ps1');
    const swapAt = installer.indexOf('Rename "$InstallStage" "$INSTDIR"');
    assert.ok(extractAt > 0 && swapAt > extractAt, 'ZIP 载荷必须完整解压到暂存目录后才替换安装目录');
    assert.ok(installer.includes('-Source "$EXEPATH" -Destination "$InstallStage"'),
      '安装载荷必须从当前安装器自身解压到隔离暂存目录');
    const extractor = fs.readFileSync(path.join(root, 'build/extract_payload.ps1'), 'utf8');
    assert.ok(extractor.includes('[Parameter(Mandatory = $true)][string]$Source') &&
      extractor.includes('[Parameter(Mandatory = $true)][string]$Destination') &&
      extractor.includes('[IO.File]::OpenRead($Source)') && extractor.includes('0x06054b50'),
      '安装载荷必须从当前安装器自身的 ZIP overlay 读取');
    assert.ok(installer.includes('File "extract_payload.ps1"') &&
      installer.includes('-Destination "$InstallStage"') && extractor.includes('[IO.Directory]::CreateDirectory($Destination)'),
      'ZIP 必须解压到隔离暂存目录');
    assert.ok(!installer.includes('File /r') && !installer.includes('APP_EXE_GZ_'),
      '大型运行时不得再作为 NSIS File 数据块压缩');
    const expandFailedAt = installer.indexOf('expand_failed:\nSetErrorLevel 1');
    const expandCleanupAt = installer.indexOf('RMDir /r "$InstallStage"', expandFailedAt);
    const expandAbortAt = installer.indexOf('Abort', expandCleanupAt);
    assert.ok(installer.includes('StrCmp $0 "0" 0 expand_failed') &&
      expandFailedAt > 0 && expandCleanupAt > expandFailedAt && expandAbortAt > expandCleanupAt,
      'ZIP 解压失败必须清理暂存目录并中止');
    assert.ok(installer.includes('Rename "$INSTDIR" "$InstallBackup"'), '升级必须保留旧目录用于回滚');
    assert.ok(installer.includes('Call PreserveUnknownFiles'), '共享目录中的无关文件必须保留');
    assert.ok(installer.includes('Call IsOwnedInstallFile') && installer.includes('StrCmp $OwnedFileResult 1'),
      '升级不得把旧安装清单中已废弃的文件重新保留');
    assert.ok(installer.includes('IfFileExists "$InstallBackup\\${INSTALL_MANIFEST}" 0 owned_open_failed'),
      '旧安装没有清单时不得关闭未打开的句柄或泄漏错误标志');
    assert.ok(installer.includes('StrLen $R5 "$InstallBackup"'),
      '嵌套旧文件必须按安装根目录计算清单路径');
    assert.ok(installer.includes('IfErrors preserve_operation_failed') &&
      installer.includes('StrCpy $PreserveFailed 0') && installer.includes('StrCmp $PreserveFailed 1 preserve_failed'),
      '共享文件复制失败必须独立记录并触发升级回滚');
    assert.ok(installer.includes('IntOp $0 $0 - 2') && installer.includes('StrCpy $3 $3 $0'),
      '卸载清单路径必须先移除 CRLF');
    const stopScript = fs.readFileSync(path.join(root, 'build/stop_installed_app.ps1'), 'utf8');
    assert.ok(installer.includes('File "stop_installed_app.ps1"') &&
      installer.includes('-TargetExe "$INSTDIR\\${APP_EXE}"'),
      '安装器必须通过目标可执行文件完整路径调用独立的进程停止脚本');
    assert.ok(stopScript.includes('Get-CimInstance Win32_Process') &&
      stopScript.includes('(Get-EquivalentExePath $_.ExecutablePath) -ieq $targetPath'),
      '进程停止必须跨位数读取完整路径，并只匹配当前安装目录');
    assert.ok(stopScript.includes("Join-Path $env:SystemRoot 'System32\\taskkill.exe'") &&
      stopScript.includes('& $taskkill /F /T /PID $processId'),
      'taskkill 路径与 PID 必须由 PowerShell 安全传参');
    assert.ok(installer.includes('${INSTALL_MANIFEST}') && installer.includes('RMDir "$INSTDIR\\$3"'),
      '卸载只能删除清单中的目录');
    const uninstall = installer.slice(installer.indexOf('Section "Uninstall"'));
    assert.ok(!uninstall.includes('RMDir /r "$INSTDIR"'), '卸载不得递归删除整个安装目录');
    assert.match(installer, /RequestExecutionLevel user/, '每用户安装不得请求管理员权限');
    assert.ok(!stopScript.includes('/IM ') && !stopScript.includes('/IM"'),
      '不得按进程名关闭其他安装实例');
    const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ci, /name: Linux tests[\s\S]{0,180}IPOP_PWSH:\s*pwsh/, 'Linux CI 应显式使用 PATH 中的 pwsh');
  });

  await check('退出清理同步终止发送与串口子进程', () => {
    const { Sender } = require(path.join(ROOT, 'desktop/real/sender'));
    const { TerminalManager } = require(path.join(ROOT, 'desktop/real/terminal'));
    let senderKills = 0;
    let serialKills = 0;
    const sender = new Sender({ store: {}, psDir: '/tmp' });
    sender.proc = { stdin: { write() {} }, kill() { senderKills += 1; } };
    sender.dispose();
    assert.strictEqual(senderKills, 1);
    assert.strictEqual(sender.proc, null);
    const terminal = new TerminalManager({ store: { get() {} }, dataDir: dir, psDir: '/tmp' });
    const session = { id: 'serial-test', type: 'Serial', gen: 1 };
    session.proc = { stdin: { write() {} }, kill() { serialKills += 1; } };
    terminal.sessions.set(session.id, session);
    terminal.close(session.id);
    assert.strictEqual(serialKills, 1);
    assert.strictEqual(session.proc, null);
  });

  await check('诊断包默认排除终端记录，仅显式选择时包含并脱敏', async () => {
    const { Backend } = require(path.join(ROOT, 'desktop/real/backend'));
    const diagnosticDir = path.join(dir, 'diagnostics');
    const logDir = path.join(diagnosticDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'service.log'), 'service-marker password=service-secret\n');
    fs.writeFileSync(path.join(logDir, 'terminal-lab.log'),
      'transcript-marker password=label-secret echo=active-secret passphrase=key-secret\n' +
      '-----BEGIN PRIVATE KEY-----\nprivate-key-body\n-----END PRIVATE KEY-----\n');
    const backend = new Backend({ userData: diagnosticDir, version: 'test', electronVersion: 'test' });
    backend.terminal.sessions.set('diagnostic-session', {
      id: 'diagnostic-session', password: 'active-secret', passphrase: 'key-secret'
    });
    const outputs = [];
    backend.dialogs.saveFile = async () => {
      const file = path.join(diagnosticDir, 'diagnostic-' + outputs.length + '.txt');
      outputs.push(file);
      return file;
    };
    try {
      const defaultResult = await backend.invoke('diagnostics.export', {});
      assert.ok(defaultResult.ok, defaultResult.error);
      const defaultText = fs.readFileSync(defaultResult.data.file, 'utf8');
      assert.ok(defaultText.includes('service-marker'), '普通服务日志仍应保留');
      assert.ok(!defaultText.includes('transcript-marker') && !defaultText.includes('terminal-lab.log'),
        '默认诊断包不得包含终端 transcript');
      const optedIn = await backend.invoke('diagnostics.export', { includeTerminal: true });
      assert.ok(optedIn.ok, optedIn.error);
      const text = fs.readFileSync(optedIn.data.file, 'utf8');
      assert.ok(text.includes('transcript-marker'), '明确选择后应包含终端记录');
      for (const secret of ['label-secret', 'active-secret', 'key-secret', 'private-key-body']) {
        assert.ok(!text.includes(secret), '终端诊断内容不得泄露：' + secret);
      }
      assert.ok(text.includes('[REDACTED]'), '凭据应被脱敏');
    } finally {
      await backend.dispose();
    }
    const renderer = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
    assert.match(renderer, /data-role="diagnostics-include-terminal"[^>]*>/,
      '诊断导出应提供明确的终端内容选项');
    assert.ok(!/data-role="diagnostics-include-terminal"[^>]*checked/.test(renderer),
      '终端内容选项不得默认勾选');
    assert.match(renderer, /includeTerminal:\s*fieldVal\('diagnostics-include-terminal'\)/,
      '渲染层应把明确选择传给后端');
  });

  /* ------------------------------------------------ Windows 写入与桥接边界 */
  await check('桥接超时回收整代请求，旧进程输出和退出不能污染新进程', async () => {
    const processes = [];
    const written = [];
    const system = new WindowsSystem({
      spawn: () => {
        const proc = new EventEmitter();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.stdin = new PassThrough();
        proc.stdin.on('data', chunk => written.push(String(chunk)));
        proc.kill = () => { proc.killed = true; };
        processes.push(proc);
        return proc;
      }
    });
    system.powershellPath = () => 'powershell-test';
    try {
      const first = system.request('snapshot', {}, { timeout: 15 }).then(() => null, err => err);
      const second = system.request('ports', {}, { timeout: 15 }).then(() => null, err => err);
      await wait(50);
      assert.strictEqual(processes.length, 1);
      assert.strictEqual(processes[0].killed, true);
      assert.strictEqual((await first).code, 'TIMEOUT');
      assert.strictEqual((await second).code, 'TIMEOUT');
      assert.strictEqual(system.pending.size, 0);

      const current = system.request('snapshot');
      await wait(10);
      assert.strictEqual(processes.length, 2);
      const currentId = JSON.parse(written[written.length - 1]).id;
      let settled = false;
      current.then(() => { settled = true; });
      processes[0].stdout.write(JSON.stringify({ id: currentId, ok: true, data: { stale: true } }) + '\n');
      processes[0].emit('exit', 1, null);
      await wait(10);
      assert.strictEqual(settled, false, '旧进程的同号响应不得提前结算新请求');
      assert.strictEqual(system.proc, processes[1], '旧进程退出不得清掉新进程');
      processes[1].stdout.write(JSON.stringify({ id: currentId, ok: true, data: { fresh: true } }) + '\n');
      assert.deepStrictEqual(await current, { fresh: true });
    } finally {
      system.close();
    }
  });

  await check('静态地址与网关失败时按写入前快照回滚，回滚失败明确上报', () => {
    const scriptPath = path.join(ROOT, 'desktop/ps/system.ps1');
    const psLines = [
      "$ErrorActionPreference = 'Stop'",
      "$PSStyle.OutputRendering = 'PlainText'",
      ". '" + scriptPath.replace(/'/g, "''") + "'",
      "$script:calls = New-Object System.Collections.ArrayList",
      "$script:mode = ''",
      'function Invoke-CimMethod {',
      '  [CmdletBinding()] param($InputObject, $MethodName, $Arguments)',
      '  [void]$script:calls.Add([ordered]@{ method = $MethodName })',
      "  if ($script:mode -in @('gateway', 'rollback') -and $MethodName -eq 'SetGateways' -and $script:calls.Count -eq 2) { throw 'gateway write failed' }",
      "  if ($script:mode -eq 'rollback' -and $script:calls.Count -eq 3) { throw 'rollback write failed' }",
      "  if ($script:mode -eq 'static' -and $script:calls.Count -eq 1) { throw 'static write failed' }",
      '  [pscustomobject]@{ ReturnValue = 0 }',
      '}',
      'function Get-NetworkConfig($state, $ifIndex) {',
      '  [pscustomobject]@{ IPAddress = @("192.0.2.1"); IPSubnet = @("255.255.255.0"); DefaultIPGateway = @("192.0.2.254"); GatewayCostMetric = @(10); InterfaceIndex = 9; DHCPEnabled = $false }',
      '}',
      "$op = [ordered]@{ kind = 'static'; entries = @([ordered]@{ ip = '192.0.2.2'; mask = '255.255.255.0' }); gateways = @([ordered]@{ gateway = '192.0.2.253'; metric = 11 }) }",
      "$script:mode = 'gateway'; $script:calls.Clear()",
      'try { Invoke-ConfigOp $op @{} 9; $gatewayError = "" } catch { $gatewayError = $_.Exception.Message }',
      '$gatewayCalls = @($script:calls | ForEach-Object { $_.method })',
      "$script:mode = 'rollback'; $script:calls.Clear()",
      'try { Invoke-ConfigOp $op @{} 9; $rollbackError = "" } catch { $rollbackError = $_.Exception.Message }',
      '$rollbackCalls = @($script:calls | ForEach-Object { $_.method })',
      "$script:mode = 'static'; $script:calls.Clear()",
      'try { Invoke-ConfigOp $op @{} 9; $staticError = "" } catch { $staticError = $_.Exception.Message }',
      '$staticCalls = @($script:calls | ForEach-Object { $_.method })',
      '$script:prefixRows = @()',
      'function New-NetIPAddress { param([int]$InterfaceIndex, [string]$IPAddress, [int]$PrefixLength) $script:prefixRows += $PrefixLength }',
      "$script:prefixErrors = @()",
      "foreach ($mask in @('255.255.255.254', '255.255.255.255')) { Add-PersistentIpv4 9 '192.0.2.10' $mask }",
      "try { Add-PersistentIpv4 9 '192.0.2.10' '255.0.255.0' } catch { $script:prefixErrors += $_.Exception.Message }",
      "$script:routeRows = @(Get-RouteSnapshot @() @() @([pscustomobject]@{ DestinationPrefix = '2001:db8::/64'; NextHop = 'fe80::1'; ifIndex = 9; RouteMetric = 5; Protocol = 'Dhcp' }))",
      "$script:hadMac = $true; $script:registryValue = '00-11-22-33-44-55'; $script:removeCalls = 0",
      "function Get-NetAdapter { [pscustomobject]@{ InterfaceGuid = '{test-guid}'; ifIndex = 9; Name = 'Ethernet' } }",
      "function Get-ChildItem { [pscustomobject]@{ PSPath = 'HKLM:\\test-adapter' } }",
      "function Get-ItemProperty { param($Path) $row = [pscustomobject]@{ NetCfgInstanceId = 'test-guid' }; if ($script:hadMac) { Add-Member -InputObject $row -NotePropertyName NetworkAddress -NotePropertyValue $script:registryValue }; $row }",
      'function Set-ItemProperty { param($Path, $Name, $Value, $Type) $script:registryValue = $Value }',
      'function Remove-ItemProperty { param($Path, $Name) $script:registryValue = $null; $script:removeCalls++ }',
      'function Get-VolatileIpv4List { @() }',
      "function Start-AdapterRebindChild { throw 'child spawn failed' }",
      "$script:macError = ''; try { Set-AdapterMac '{test-guid}' 'AA-BB-CC-DD-EE-FF' } catch { $script:macError = $_.Exception.Message }",
      "$script:rolledBackMac = $script:registryValue; $script:hadMac = $false; $script:registryValue = $null",
      "try { Set-AdapterMac '{test-guid}' 'AA-BB-CC-DD-EE-FF' } catch { }",
      "$script:removedAfterFailure = ($null -eq $script:registryValue)",
      '[Console]::Out.Write(([ordered]@{ gatewayError = $gatewayError; gatewayCalls = $gatewayCalls; rollbackError = $rollbackError; rollbackCalls = $rollbackCalls; staticError = $staticError; staticCalls = $staticCalls; prefixes = @($script:prefixRows); prefixErrors = @($script:prefixErrors); routes = @($script:routeRows | ForEach-Object { [ordered]@{ family = $_.family; mask = $_.mask; prefixLength = $_.prefixLength } }); macError = $script:macError; rolledBackMac = $script:rolledBackMac; removeCalls = $script:removeCalls; removedAfterFailure = $script:removedAfterFailure } | ConvertTo-Json -Depth 5 -Compress))'
    ];
    const wrapper = path.join(dir, 'windows-write-safety.ps1');
    fs.writeFileSync(wrapper, psLines.join('\n'), 'utf8');
    const run = spawnSync(process.env.IPOP_PWSH || '/tmp/pwsh/pwsh',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', wrapper],
      { encoding: 'utf8', timeout: 120000 });
    assert.strictEqual(run.status, 0, run.stderr || run.stdout || run.error && run.error.message);
    let data;
    try { data = JSON.parse(String(run.stdout).trim()); } catch (err) {
      throw new Error('PowerShell 安全回归输出无效：' + String(run.stdout) + '\n' + String(run.stderr));
    }
    assert.deepStrictEqual(data.gatewayCalls, ['EnableStatic', 'SetGateways', 'EnableStatic', 'SetGateways']);
    assert.match(data.gatewayError, /已恢复写入前的地址和网关/);
    assert.deepStrictEqual(data.rollbackCalls, ['EnableStatic', 'SetGateways', 'EnableStatic', 'SetGateways']);
    assert.match(data.rollbackError, /回滚失败/);
    assert.deepStrictEqual(data.staticCalls, ['EnableStatic', 'EnableStatic']);
    assert.match(data.staticError, /已恢复写入前的地址和网关/);
    assert.deepStrictEqual(data.prefixes, [31, 32]);
    assert.strictEqual(data.prefixErrors.length, 1, '非连续掩码必须拒绝');
    assert.deepStrictEqual(data.routes, [{ family: 6, mask: '/64', prefixLength: 64 }],
      'IPv6 路由必须保留 0-128 位前缀，不得经过 IPv4 掩码校验');
    assert.match(data.macError, /child spawn failed/);
    assert.strictEqual(data.rolledBackMac, '00-11-22-33-44-55', '子引擎启动失败必须恢复原 MAC 注册表值');
    assert.strictEqual(data.removeCalls, 1);
    assert.strictEqual(data.removedAfterFailure, true, '原本没有覆盖值时必须删除失败写入');
  });

  await check('端口空结果覆盖旧缓存，持久化失败不会被吞掉', async () => {
    const { Backend } = require(path.join(ROOT, 'desktop/real/backend'));
    const backend = new Backend({ userData: path.join(dir, 'ports-persistence'), version: 'test' });
    const events = [];
    backend.on('event', event => { if (event.type === 'ports.state') events.push(event.data); });
    backend.base = { ports: [{ id: 'old', local: '127.0.0.1:80' }] };
    backend.cachedRequest = async () => [];
    try {
      assert.deepStrictEqual(await backend.portsRefresh(), []);
      assert.deepStrictEqual(backend.base.ports, []);
      assert.strictEqual(events.length, 1);
      assert.deepStrictEqual(events[0].ports, []);
    } finally {
      await backend.dispose();
    }

    const blocked = path.join(dir, 'blocked-store');
    fs.writeFileSync(blocked, 'not a directory');
    const store = new Store(blocked);
    assert.throws(() => store.set('settings', { changed: true }));
    assert.ok(store.lastError, '写盘失败必须保留可诊断原因');
  });

  await check('Ping 与 TCPing 在域名解析期间停止后不会偷偷启动任务', async () => {
    const { Backend } = require(path.join(ROOT, 'desktop/real/backend'));
    const backend = new Backend({ userData: path.join(dir, 'dns-cancel'), version: 'test' });
    try {
      let releasePing;
      backend.resolvePingTarget = () => new Promise(resolve => { releasePing = () => resolve('192.0.2.1'); });
      const ping = backend.pingRun({ target: 'pending.invalid', count: 1 });
      backend.pingStop();
      releasePing();
      await assert.rejects(ping, /取消/);
      assert.strictEqual(backend.pingJob, null);

      let releaseTcping;
      backend.resolvePingTarget = () => new Promise(resolve => { releaseTcping = () => resolve('192.0.2.1'); });
      const tcping = backend.tcpingStart({ target: 'pending.invalid', port: 80, count: 1 });
      backend.tcpingStop();
      releaseTcping();
      await assert.rejects(tcping, /取消/);
      assert.strictEqual(backend.tcpingJob, null);
    } finally {
      await backend.dispose();
    }
  });

  await services.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(results.join('\n'));
  console.log('\nAUDIT_RESULTS passed=' + results.length);
}

main().catch(err => {
  console.error(results.join('\n'));
  console.error('AUDIT_RESULTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
