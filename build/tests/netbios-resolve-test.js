/* NetBIOS 节点状态查询的协议级回归。本机没有 Windows 的 nbt 服务，所以用 Node
   起一个 RFC 1002 应答器（每个回环地址一个 socket，对应一种响应布局），既校验桥接
   发出的查询报文，也校验真实响应的名字表解析。解析器一旦偏移算错，这里就会红。 */
'use strict';

const dgram = require('dgram');
const { WindowsSystem } = require('../../netdeck/desktop/real/system-win');

let failed = 0;
const record = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
  if (!ok) failed += 1;
};

/* ---------------------------------------------------- 报文构造（RFC 1002） */
const rawName = (text, suffix) => {
  const buf = Buffer.alloc(16, 0x20);
  buf.write(text.slice(0, 15), 'ascii');
  buf[15] = suffix;
  return buf;
};
const encodedName = buf => {
  let out = '';
  for (const byte of buf) out += String.fromCharCode(65 + (byte >> 4)) + String.fromCharCode(65 + (byte & 15));
  return Buffer.concat([Buffer.from([0x20]), Buffer.from(out, 'ascii'), Buffer.from([0x00])]);
};
const nameEntry = (text, suffix, group, permanent) => {
  const flags = Buffer.alloc(2);
  flags[0] = (group ? 0x80 : 0) | 0x04 | (permanent ? 0x02 : 0);   // G + ACT + PRM
  return Buffer.concat([rawName(text, suffix), flags]);
};

const TABLE = Buffer.concat([
  Buffer.from([5]),
  nameEntry('TESTHOST', 0x00, false, true),           // 计算机名（永久）—— 必须被采用
  nameEntry('SECONDHOST', 0x00, false, false),        // 第二个 <00> UNIQUE，不得覆盖第一个
  nameEntry('TESTDOM', 0x00, true, false),            // 工作组 / 域
  nameEntry('TESTHOST', 0x20, false, true),           // 文件服务，界面不展示
  nameEntry('testuser', 0x03, false, false)           // 交互式登录用户
]);
/* 名字表之后是 6 字节 UNIT_ID + 4 字节地址 + 统计段；解析只能靠 RDLENGTH 定位。 */
const RDATA = Buffer.concat([TABLE, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]),
  Buffer.from([127, 0, 0, 1]), Buffer.alloc(4)]);

function reply(tx, mode, question) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(tx, 0);
  head.writeUInt16BE(0x8400, 2);                       // QR=1, opcode 0, 响应标志
  const rr = Buffer.concat([
    mode === 'echo' ? Buffer.from([0xC0, 0x0C]) : encodedName(rawName('*', 0x00)),
    Buffer.from([0x00, 0x21, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]),
    Buffer.from([(RDATA.length >> 8) & 0xFF, RDATA.length & 0xFF]), RDATA]);
  if (mode === 'echo') { head.writeUInt16BE(1, 4); head.writeUInt16BE(1, 6); return Buffer.concat([head, question, rr]); }
  head.writeUInt16BE(1, 6);                             // QDCOUNT=0 / ANCOUNT=1
  return Buffer.concat([head, rr]);
}

function startResponder(address, mode) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const queries = [];
    socket.on('message', (msg, rinfo) => {
      queries.push(msg);
      const question = msg.subarray(12);
      const tx = mode === 'badfirst' ? (msg.readUInt16BE(0) ^ 0x55AA) : msg.readUInt16BE(0);
      socket.send(reply(tx, mode === 'badfirst' ? 'rfc' : mode, question), rinfo.port, rinfo.address, () => {
        if (mode === 'badfirst') {
          socket.send(reply(msg.readUInt16BE(0), 'rfc', question), rinfo.port, rinfo.address);
        }
      });
    });
    socket.on('error', reject);
    socket.bind(137, address, () => resolve({ socket, queries }));
  });
}

(async () => {
  const responders = [];
  const bind = async (address, mode) => { const r = await startResponder(address, mode); responders.push(r); return r; };
  let strict, echoed, silent, mismatched;
  try {
    strict = await bind('127.0.0.1', 'rfc');
    echoed = await bind('127.0.0.2', 'echo');
    await bind('127.0.0.3', 'rfc');                        // 稍后关掉，模拟禁用 NetBIOS 的对端
    silent = responders.pop();
    await new Promise(res => silent.socket.close(res));
    mismatched = await bind('127.0.0.4', 'badfirst');
  } catch (err) {
    record('能够占用 UDP/137 起应答器', false, err.message);
    process.exit(1);
  }

  const sys = new WindowsSystem({ log: message => console.log('[bridge] ' + message) });
  sys.powershellPath = () => process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';
  if (process.env.IPOP_PS1) sys.script = process.env.IPOP_PS1;
  console.log('script: ' + sys.script);

  const ips = ['127.0.0.1', '127.0.0.2', '127.0.0.3', '127.0.0.4'];
  const rows = await sys.request('resolveHosts', { ips, netbios: true, budgetMs: 1500 }, { timeout: 20000 });
  const list = rows === null ? [] : (Array.isArray(rows) ? rows : [rows]);
  const row = ip => list.find(entry => entry.ip === ip) || {};

  /* -------------------------------------------------------- 查询报文 */
  const query = strict.queries[0];
  record('节点状态查询为 50 字节且问题名以空标签结束',
    query && query.length === 50 && query[12] === 0x20 && query[45] === 0x00,
    query && (query.length + 'B head=' + query.subarray(12, 15).toString('hex')));
  const decoded = [];
  for (let i = 0; i < 32; i += 2) decoded.push(((query[13 + i] - 65) << 4) | (query[14 + i] - 65));
  record('问题名为 *<00> 通配（RFC 1001 半字节编码，类型字节在最后）',
    decoded[0] === 0x2A && decoded.slice(1, 15).every(byte => byte === 0x20) && decoded[15] === 0x00,
    decoded.map(byte => byte.toString(16)).join(' '));
  record('查询声明一条 NBSTAT/IN 问题且无回答段',
    query && query.readUInt16BE(4) === 1 && query.readUInt16BE(6) === 0 &&
    query.readUInt16BE(46) === 0x0021 && query.readUInt16BE(48) === 0x0001,
    query && JSON.stringify({ qd: query.readUInt16BE(4), an: query.readUInt16BE(6), type: query.readUInt16BE(46) }));

  /* ---------------------------------------------------- 响应名字表解析 */
  const shapes = [['无问题段（QDCOUNT=0，RR 紧接头部的 RFC 布局）', strict, '127.0.0.1'],
    ['回显问题段并用压缩指针指向问题名', echoed, '127.0.0.2']];
  for (const [label, responder, ip] of shapes) {
    const got = row(ip);
    record(label + '：取到 <00> UNIQUE 计算机名', got.host === 'TESTHOST', JSON.stringify(got));
    record(label + '：取到 <00> GROUP 工作组 / 域', got.group === 'TESTDOM', String(got.group));
    record(label + '：取到 <03> UNIQUE 登录用户', got.user === 'testuser', String(got.user));
  }
  record('对端不回应时该行留空而不是报错',
    row('127.0.0.3').group === '' && row('127.0.0.3').user === '', JSON.stringify(row('127.0.0.3')));
  record('事务 ID 不匹配的应答被丢弃，后续正确应答仍生效',
    row('127.0.0.4').host === 'TESTHOST' && mismatched.queries.length >= 1,
    JSON.stringify(row('127.0.0.4')));

  /* 关闭 NetBIOS：只走反向解析，不能误报成 NetBIOS 名称。 */
  const noNetbios = await sys.request('resolveHosts', { ips: ['127.0.0.1'], netbios: false, budgetMs: 600 }, { timeout: 20000 });
  const closed = noNetbios === null ? [] : (Array.isArray(noNetbios) ? noNetbios : [noNetbios]);
  record('关闭 NetBIOS 时不再发查询',
    strict.queries.length === 1 && closed.length === 1 && closed[0].user === '',
    'queries=' + strict.queries.length + ' ' + JSON.stringify(closed[0]));

  sys.close();
  for (const responder of responders) responder.socket.close();

  console.log((failed ? 'NETBIOS_RESULTS failed=' + failed : 'NETBIOS_RESULTS failed=0'));
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('netbios test crashed:', err && err.stack || err);
  process.exit(1);
});
