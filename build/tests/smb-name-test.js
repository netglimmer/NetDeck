/* SMB2 + NTLMSSP 计算机名探测的协议级回归。不需要 Windows：本机起一个假
   SMB2 服务器，验证 NEGOTIATE / SESSION_SETUP 报文、Type 2 TargetInfo 解析、
   以及 MAC 扫描里三条名称来源的合并规则。 */
'use strict';

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Backend } = require('../../netdeck/desktop/real/backend.js');
const smb = require('../../netdeck/desktop/real/smb-name.js');

let failed = 0;
const record = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
  if (!ok) failed += 1;
};

/* ------------------------------------------------------------ 报文构造 */
function avPair(id, text) {
  const value = Buffer.from(text, 'utf16le');
  const head = Buffer.alloc(4);
  head.writeUInt16LE(id, 0);
  head.writeUInt16LE(value.length, 2);
  return Buffer.concat([head, value]);
}
function type2(target, pairs) {
  const targetBuf = Buffer.from(target, 'utf16le');
  const info = Buffer.concat(pairs.concat([avPair(0, '')]));
  const blob = Buffer.alloc(48 + targetBuf.length + info.length);
  blob.write('NTLMSSP\0', 0, 'ascii');
  blob.writeUInt32LE(2, 8);
  blob.writeUInt16LE(targetBuf.length, 12);
  blob.writeUInt16LE(targetBuf.length, 14);
  blob.writeUInt32LE(48, 16);
  blob.writeUInt32LE(0x00088205, 20);
  blob.writeUInt32LE(0x11223344, 24);
  blob.writeUInt32LE(0x55667788, 28);
  blob.writeUInt16LE(info.length, 40);
  blob.writeUInt16LE(info.length, 42);
  blob.writeUInt32LE(48 + targetBuf.length, 44);
  targetBuf.copy(blob, 48);
  info.copy(blob, 48 + targetBuf.length);
  return blob;
}
function nbss(payload) {
  const head = Buffer.alloc(4);
  head[0] = 0;
  head.writeUIntBE(payload.length, 1, 3);
  return Buffer.concat([head, payload]);
}
function smbPacket(command, status, body) {
  const head = Buffer.alloc(64);
  head.writeUInt32LE(0x424D53FE, 0);
  head.writeUInt16LE(64, 4);
  head.writeUInt32LE(status, 8);
  head.writeUInt16LE(command, 12);
  return Buffer.concat([head, body || Buffer.alloc(8)]);
}
function sessionReply(blob) {
  const body = Buffer.alloc(8 + blob.length);
  body.writeUInt16LE(9, 0);
  body.writeUInt16LE(0, 2);
  body.writeUInt16LE(72, 4);
  body.writeUInt16LE(blob.length, 6);
  blob.copy(body, 8);
  return smbPacket(1, 0xC0000016, body);
}

/* ------------------------------------------------------- 纯函数解析 */
const sample = type2('LAB-PC', [
  avPair(1, 'LAB-PC'),
  avPair(2, 'CORP'),
  avPair(3, 'lab-pc.corp.example'),
  avPair(4, 'corp.example'),
  avPair(5, 'example')
]);
const parsed = smb.parseType2(sample);
record('Type 2：读取 NetBIOS 计算机名', parsed && parsed.av1 === 'LAB-PC', JSON.stringify(parsed));
record('Type 2：读取 NetBIOS 域 / 工作组', parsed && parsed.av2 === 'CORP', parsed && parsed.av2);
record('Type 2：读取 DNS 名与域名', parsed && parsed.av3 === 'lab-pc.corp.example' && parsed.av4 === 'corp.example',
  parsed && (parsed.av3 + ' / ' + parsed.av4));
record('Type 2：截断报文返回 null 而不是抛异常', smb.parseType2(Buffer.from('NTLMSSP\0')) === null);
record('Type 2：非 NTLMSSP 报文返回 null', smb.parseType2(Buffer.alloc(128, 0x41)) === null);

const local = smb.pickNames(smb.parseType2(type2('ALEX-PC', [avPair(1, 'ALEX-PC'), avPair(2, 'ALEX-PC'), avPair(4, 'alex-pc')])));
record('本地账号的 NTLM “域”等于计算机名时不冒充工作组', local.host === 'ALEX-PC' && local.group === '',
  JSON.stringify(local));
const domain = smb.pickNames(smb.parseType2(type2('WS01', [avPair(1, 'WS01'), avPair(2, 'CORP')])));
record('域成员采用与主机名不同的域作为工作组', domain.host === 'WS01' && domain.group === 'CORP', JSON.stringify(domain));

/* ------------------------------------------------------------ 报文形状 */
const negotiate = smb.buildNegotiatePacket();
record('NEGOTIATE：NBSS 头 + SMB2 协议 + 4 个方言',
  negotiate[0] === 0 && negotiate.readUInt32LE(4) === 0x424D53FE &&
  negotiate.readUInt16LE(4 + 12) === 0 && negotiate.readUInt16LE(4 + 64 + 2) === 4,
  negotiate.subarray(0, 8).toString('hex'));
const setup = smb.buildSessionSetupPacket();
const setupBlob = setup.indexOf('NTLMSSP\0', 0, 'ascii');
record('SESSION_SETUP：裸 NTLMSSP Type 1，SecurityBufferOffset=88',
  setup.readUInt16LE(4 + 12) === 1 && setupBlob === 92 &&
  setup.readUInt16LE(4 + 64 + 12) === 88 && setup.readUInt32LE(setupBlob + 8) === 1,
  'blob@' + setupBlob + ' offset=' + setup.readUInt16LE(4 + 64 + 12));

/* ---------------------------------------------------- 假 SMB2 服务器 */
function startFakeSmb(bindAddress, target, pairs) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      let buffer = Buffer.alloc(0);
      let stage = 0;
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const length = buffer.readUIntBE(1, 3);
          if (buffer.length < 4 + length) break;
          buffer = buffer.subarray(4 + length);
          if (stage === 0) {
            stage = 1;
            socket.write(nbss(smbPacket(0, 0, Buffer.alloc(64))));
          } else if (stage === 1) {
            stage = 2;
            socket.write(nbss(sessionReply(type2(target, pairs))));
          }
        }
      });
      socket.on('error', () => { });
    });
    server.on('error', reject);
    server.listen(0, bindAddress, () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  const first = await startFakeSmb('127.0.0.1', 'LAB-PC', [avPair(1, 'LAB-PC'), avPair(2, 'CORP')]);
  const one = await smb.probe('127.0.0.1', { port: first.port, timeoutMs: 1200 });
  record('实探：假服务器返回主机名 / 域', one.host === 'LAB-PC' && one.group === 'CORP', JSON.stringify(one));

  const seen = [];
  const many = await smb.resolveMany(['127.0.0.1', 'not-an-ip', '127.0.0.1'], {
    port: first.port,
    timeoutMs: 1200,
    concurrency: 2,
    onResult: item => seen.push(item.ip)
  });
  record('批量入口：去重并过滤非法地址，onResult 逐台回调',
    many.length === 1 && seen.length === 1 && many[0].host === 'LAB-PC',
    JSON.stringify(many));

  /* 超时：连上但永不回包。 */
  const silent = net.createServer(() => { });
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  const timedOut = await smb.probe('127.0.0.1', { port: silent.address().port, timeoutMs: 300 });
  record('对端不回包时按超时结束而不是挂起', timedOut.error === 'timeout', JSON.stringify(timedOut));

  /* ------------------------------------------------ 后端合并规则 */
  const RAW = {
    time: new Date().toISOString(),
    adapters: [{
      id: 'eth0', guid: '{11111111-2222-3333-4444-555555555555}', ifIndex: 7,
      short: 'eth0', name: 'Lab NIC', type: '以太网',
      ip: '192.168.82.37', mask: '255.255.255.128', gateway: '192.168.82.126',
      dns: '—', mac: 'AA-BB-CC-DD-EE-01', originalMac: 'AA-BB-CC-DD-EE-01',
      ipv6: '—', dhcp: false, speed: '1 Gbps', mtu: 1500, state: 'up',
      ipv4: [{ ip: '192.168.82.37', mask: '255.255.255.128', prefixLength: 25, kind: '静态', primary: true }]
    }],
    bindings: [], routes: [],
    neighbors: [
      { ip: '192.168.82.10', mac: 'AA:BB:CC:00:00:10', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Reachable', age: '2s' },
      { ip: '192.168.82.11', mac: 'AA:BB:CC:00:00:11', type: '动态', iface: 'eth0', ifIndex: 7, state: 'Reachable', age: '2s' }
    ],
    ports: [], counters: null,
    system: { hostname: 'lab', user: 'tester', os: 'Windows 11', platform: 'win32', admin: true, npcap: true }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-smb-'));
  const backend = new Backend({ userData: dir, psDir: '/tmp', version: 'test', electronVersion: 'test' });
  backend.base = backend.normalizeSnapshot(RAW);
  backend.liveSnapshotAt = Date.now();
  backend.isWindows = true;
  backend.smbResolver = async (ips, options) => {
    await new Promise(resolve => setTimeout(resolve, 80));
    const item = { ip: '192.168.82.11', host: 'SMB-PC', group: 'SMB-GROUP' };
    options.onResult(item);
    return [item];
  };
  backend.system = {
    request: async method => {
      if (method === 'scanSubnet') return [
        { ip: '192.168.82.10', mac: 'AA:BB:CC:00:00:10' },
        { ip: '192.168.82.11', mac: 'AA:BB:CC:00:00:11' }
      ];
      if (method === 'resolveHosts') return [
        { ip: '192.168.82.10', host: 'NB-PC', group: 'NB-GROUP', user: 'nbuser' }
      ];
      throw new Error('unexpected method ' + method);
    },
    hostInfo: async () => {
      await new Promise(resolve => setTimeout(resolve, 140));
      return [
        { ip: '192.168.82.10', host: 'WRONG-NAME', group: 'WRONG-GROUP', user: 'alice' },
        { ip: '192.168.82.11', host: 'WRONG-NAME-2', group: 'NETAPI-GROUP', user: 'bob' }
      ];
    },
    close() { }
  };

  const out = await backend.macScanRun({
    start: '192.168.82.1', end: '192.168.82.126', strategy: 'arp-icmp', adapterId: 'eth0'
  });
  const row = ip => out.results.find(entry => entry.ip === ip) || {};
  record('合并：NetBIOS 先到的名称不会被 SMB / NetAPI 覆盖',
    row('192.168.82.10').host === 'NB-PC' && row('192.168.82.10').group === 'NB-GROUP',
    JSON.stringify(row('192.168.82.10')));
  record('合并：NetBIOS 缺失的主机名由 SMB 补齐',
    row('192.168.82.11').host === 'SMB-PC', JSON.stringify(row('192.168.82.11')));
  record('合并：NetAPI 只补空字段，用户与工作组保留先到值',
    row('192.168.82.10').user === 'nbuser' && row('192.168.82.11').user === 'bob' &&
    row('192.168.82.11').group === 'SMB-GROUP' && row('192.168.82.10').group === 'NB-GROUP',
    JSON.stringify(out.results));
  record('合并：扫描完成且主机名计数正确', out.found === 2 && out.hosts === 2 && backend.macScan.progress === 100,
    JSON.stringify({ found: out.found, hosts: out.hosts, progress: backend.macScan.progress }));

  first.server.close();
  silent.close();
  await backend.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
})().catch(err => {
  console.error(err);
  process.exit(1);
}).finally(() => {
  setTimeout(() => process.exit(failed ? 1 : 0), 50);
});
