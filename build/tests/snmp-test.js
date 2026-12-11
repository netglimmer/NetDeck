'use strict';
/* SNMP: BER codec, message round-trip, table assembly and the dgram client /
   trap receiver against local mock agents. Everything runs on loopback. */

const dgram = require('node:dgram');
const path = require('node:path');
const SNMP = require(path.resolve(__dirname, '../../netdeck/desktop/real/snmp.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}
function hex(buffer) { return Buffer.from(buffer).toString('hex').toUpperCase(); }
function throws(fn, pattern) {
  try { fn(); return false; } catch (err) { return !pattern || pattern.test(err.message); }
}

/* --------------------------------------------------------------- codec */

record('OID 编解码往返', (() => {
  const oid = '1.3.6.1.4.1.9999.1.2';
  return SNMP.decodeOid(SNMP.encodeOid(oid)) === oid;
})());
record('长 OID 子标识使用多字节 base-128', (() => {
  const oid = '1.3.6.1.4.1.311.21.20.1.1.1.1.1';
  return SNMP.decodeOid(SNMP.encodeOid(oid)) === oid;
})());
record('非法 OID 被拒绝', throws(() => SNMP.encodeOid('1'), /OID 格式无效/) &&
  throws(() => SNMP.encodeOid('1.99.1'), /起始弧无效/));
record('BER 短长度', hex(SNMP.encodeLength(127)) === '7F');
record('BER 长长度 128 / 300', hex(SNMP.encodeLength(128)) === '8180' &&
  hex(SNMP.encodeLength(300)) === '82012C');
record('整数 -1 与 128 的符号扩展', hex(SNMP.encodeSignedInteger(-1)) === '0201FF' &&
  hex(SNMP.encodeSignedInteger(128)) === '02020080');
record('TimeTicks 文本', SNMP.ticksText(0) === '00:00:00.00' &&
  SNMP.ticksText(8640000 + 372300 + 45) === '1 天 01:02:03.45', SNMP.ticksText(8640000 + 372300 + 45));

/* ------------------------------------------------------- message round-trip */

const message = SNMP.buildMessage({
  version: 1, community: 'public', pdu: 'get', requestId: 424242,
  oids: ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.5.0']
});
const parsed = SNMP.parseMessage(message.buffer);
record('GET 报文往返保留版本/团体/请求号', parsed.version === 1 && parsed.community === 'public' &&
  parsed.requestId === 424242 && parsed.pdu === SNMP.PDU.get, JSON.stringify({ id: parsed.requestId, pdu: parsed.pduLabel }));
record('GET 报文携带两个 OID', parsed.varbinds.length === 2 &&
  parsed.varbinds[1].oid === '1.3.6.1.2.1.1.5.0' && parsed.varbinds[0].value.type === 'Null',
  JSON.stringify(parsed.varbinds));

const typed = SNMP.buildMessage({
  version: 1, community: 'public', pdu: 'response', requestId: 7,
  varbinds: [
    { oid: '1.3.6.1.2.1.1.3.0', value: { tag: 0x43, value: 12345 } },
    { oid: '1.3.6.1.2.1.1.5.0', value: 'router-1' },
    { oid: '1.3.6.1.2.1.4.20.1.1', value: { tag: 0x40, value: '192.0.2.1' } },
    { oid: '1.3.6.1.2.1.2.2.1.10.1', value: { tag: 0x41, value: 4000000000 } },
    { oid: '1.3.6.1.2.1.31.1.1.1.6.1', value: { tag: 0x46, value: '18446744073709551615' } },
    { oid: '1.3.6.1.2.1.1.2.0', value: { tag: 0x06, value: '1.3.6.1.4.1.8072.3.2.10' } },
    { oid: '1.3.6.1.2.1.1.4.0', value: { tag: 0x04, hex: '00 01 FF' } }
  ]
});
const typedReply = SNMP.parseMessage(typed.buffer);
const valueOf = oid => typedReply.varbinds.find(row => row.oid === oid).value;
record('TimeTicks 解码', valueOf('1.3.6.1.2.1.1.3.0').value === 12345 &&
  /00:02:03.45/.test(valueOf('1.3.6.1.2.1.1.3.0').text), valueOf('1.3.6.1.2.1.1.3.0').text);
record('OctetString 可打印文本', valueOf('1.3.6.1.2.1.1.5.0').value === 'router-1' &&
  valueOf('1.3.6.1.2.1.1.5.0').printable === true);
record('IpAddress 解码', valueOf('1.3.6.1.2.1.4.20.1.1').value === '192.0.2.1');
record('Counter32 解码', valueOf('1.3.6.1.2.1.2.2.1.10.1').value === 4000000000);
record('Counter64 保留 64 位精度', String(valueOf('1.3.6.1.2.1.31.1.1.1.6.1').value) === '18446744073709551615',
  String(valueOf('1.3.6.1.2.1.31.1.1.1.6.1').value));
record('ObjectID 解码', valueOf('1.3.6.1.2.1.1.2.0').value === '1.3.6.1.4.1.8072.3.2.10');
record('二进制 OctetString 标记不可打印', valueOf('1.3.6.1.2.1.1.4.0').printable === false &&
  /0x0001FF/i.test(valueOf('1.3.6.1.2.1.1.4.0').value), JSON.stringify(valueOf('1.3.6.1.2.1.1.4.0')));

/* --------------------------------------------------------------- presets */

const presets = SNMP.presetInfo();
record('内置六个 OID 预设', presets.length === 6 &&
  presets.find(p => p.id === 'system').mode === 'get' &&
  presets.find(p => p.id === 'interfaces').columns.length === 10, JSON.stringify(presets.map(p => p.id)));

const merged = SNMP.mergeTable(
  [
    { key: 'descr', label: '接口', oid: '1.3.6.1.2.1.2.2.1.2' },
    { key: 'oper', label: '状态', oid: '1.3.6.1.2.1.2.2.1.8' }
  ],
  {
    descr: [
      { oid: '1.3.6.1.2.1.2.2.1.2.10', value: { type: 'OctetString', value: 'ten', text: 'ten' } },
      { oid: '1.3.6.1.2.1.2.2.1.2.2', value: { type: 'OctetString', value: 'two', text: 'two' } }
    ],
    oper: [
      { oid: '1.3.6.1.2.1.2.2.1.8.2', value: { type: 'Integer', value: 1, text: '1' } }
    ]
  }
);
record('表格按数字索引排序并合并列', merged.rows.length === 2 &&
  merged.rows[0].index === '2' && merged.rows[0].values.descr.text === 'two' &&
  merged.rows[0].values.oper.value === 1 && merged.rows[1].index === '10',
  JSON.stringify(merged.rows));
record('运行状态附带语义提示', SNMP.enrichRow({ value: { type: 'Integer', value: 1, text: '1' } }, 'oper').hint === 'up' &&
  SNMP.enrichRow({ value: { type: 'Integer', value: 2, text: '2' } }, 'admin').hint === 'down');
record('物理地址格式化为 MAC', SNMP.enrichRow({ value: { type: 'OctetString', printable: true, hex: '00 11 22 AA BB CC', value: 'x' } }, 'phys').hint === '00:11:22:AA:BB:CC');
record('OID 规范化去掉前导点', SNMP.normalizeOid('.1.3.6.1.2.1') === '1.3.6.1.2.1');
record('无专用规则的列沿用 MIB 枚举提示',
  SNMP.enrichRow({ value: { type: 'Integer', value: 2, text: '2', hint: 'down(2)' } }, 'type').hint === 'down(2)');

/* ------------------------------------------------------------- SNMPv3 USM */

const v3Creds = {
  securityName: 'nd-user', securityLevel: 'authPriv',
  authProtocol: 'sha256', authPassphrase: 'auth-pass-123',
  privProtocol: 'aes256', privPassphrase: 'priv-pass-123'
};
const v3Usm = SNMP.resolveV3(v3Creds);
record('v3 参数解析出安全级别与算法', v3Usm.level === 'authPriv' &&
  v3Usm.auth.hash === 'sha256' && v3Usm.priv.cipher === 'aes-256-cfb',
  JSON.stringify({ level: v3Usm.level, auth: v3Usm.auth.label, priv: v3Usm.priv.label }));
record('认证口令过短被拒绝', throws(() => SNMP.resolveV3({
  securityName: 'u', securityLevel: 'authNoPriv', authProtocol: 'sha', authPassphrase: 'short'
}), /至少 8/));
record('authPriv 缺加密口令被拒绝', throws(() => SNMP.resolveV3({
  securityName: 'u', securityLevel: 'authPriv', authProtocol: 'sha', authPassphrase: 'good-pass', privProtocol: 'aes'
}), /加密口令/));
record('未声明级别时按口令推导', SNMP.resolveV3({ securityName: 'u', authProtocol: 'md5', authPassphrase: 'good-pass' }).level === 'authNoPriv' &&
  SNMP.resolveV3({ securityName: 'u' }).level === 'noAuthNoPriv' &&
  SNMP.resolveV3({ securityName: 'u', authProtocol: 'sha', authPassphrase: 'good-pass', privProtocol: 'aes', privPassphrase: 'good-priv' }).level === 'authPriv');
record('用户名长度受 32 字节限制', throws(() => SNMP.resolveV3({ securityName: 'x'.repeat(33) }), /过长/));

const v3EngineId = Buffer.from('8000154c000d0e0a0b0c', 'hex');
const v3AuthKey = SNMP.localizeKey(v3Creds.authPassphrase, v3EngineId, 'sha256', 32);
const v3PrivKey = SNMP.localizeKey(v3Creds.privPassphrase, v3EngineId, 'sha256', 32);
/* 基准值来自 1,048,576 字节循环填充 + H(Ku‖engineID‖Ku) 的口径，MD5/SHA 已与
   net-snmp 5.9.4 实机互验证；钉住结果以防算法被无意改动。 */
record('局部化密钥基准与长度', SNMP.localizeKey('maplesyrup', Buffer.from('00000000000000000000000002', 'hex'), 'md5', 16).toString('hex') ===
  'df8ec9a8e78ed890d2baeb0e45250192' &&
  SNMP.localizeKey('maplesyrup', Buffer.from('00000000000000000000000002', 'hex'), 'sha1', 20).toString('hex') ===
  'be2212d11ddd9aa02c780f7bcbb958d70de1a38e' &&
  v3AuthKey.length === 32 && v3PrivKey.length === 32);
record('AES-192/256 密钥按 K‖H(K) 扩展到位',
  SNMP.localizeKey('priv-pass-123', v3EngineId, 'sha1', 24).length === 24 &&
  SNMP.localizeKey('priv-pass-123', v3EngineId, 'sha1', 32).length === 32);
record('换一个引擎 ID 得到不同密钥',
  SNMP.localizeKey('auth-pass-123', Buffer.from('8000154c000d0e0a0b0d', 'hex'), 'sha256', 32).toString('hex') !==
  v3AuthKey.toString('hex'));

const v3Get = SNMP.buildV3Message({
  usm: v3Usm, engineId: v3EngineId, boots: 3, ticks: 1200, requestId: 777,
  pdu: 'get', oids: ['1.3.6.1.2.1.1.1.0']
});
const v3Envelope = SNMP.parseV3Envelope(v3Get.buffer);
record('v3 msgFlags 标记认证与加密', (v3Envelope.flags & 3) === 3 && v3Envelope.securityModel === 3 &&
  v3Envelope.security.user === 'nd-user' && v3Envelope.security.boots === 3 && v3Envelope.security.ticks === 1200,
  JSON.stringify({ flags: v3Envelope.flags, user: v3Envelope.security.user }));
const v3Back = SNMP.decodeV3Message(v3Get.buffer, v3Usm, { auth: v3AuthKey, priv: v3PrivKey });
record('v3 加密报文解密后验签通过', v3Back.authState === 'ok' && v3Back.pduLabel === 'GetRequest' &&
  v3Back.requestId === 777 && v3Back.varbinds[0].oid === '1.3.6.1.2.1.1.1.0' &&
  v3Back.engineIdHex === v3EngineId.toString('hex'),
  JSON.stringify({ auth: v3Back.authState, pdu: v3Back.pduLabel, oid: v3Back.varbinds[0].oid }));
const v3Broken = Buffer.from(v3Get.buffer);
v3Broken.fill(0xaa, v3Get.authOffset, v3Get.authOffset + v3Usm.auth.digest);
record('摘要被替换后判定为不匹配',
  SNMP.decodeV3Message(v3Broken, v3Usm, { auth: v3AuthKey, priv: v3PrivKey }).authState === 'bad');
const v3Plain = SNMP.buildV3Message({
  usm: { ...v3Usm, level: 'noAuthNoPriv' }, engineId: v3EngineId, boots: 1, ticks: 2,
  requestId: 5, pdu: 'get', oids: ['1.3.6.1.2.1.1.3.0']
});
const v3PlainBack = SNMP.decodeV3Message(v3Plain.buffer, v3Usm, {});
record('未认证报文的 msgData 按内联 SEQUENCE 解析', v3PlainBack.authState === 'none' &&
  v3PlainBack.pduLabel === 'GetRequest' && v3PlainBack.varbinds[0].oid === '1.3.6.1.2.1.1.3.0',
  JSON.stringify({ auth: v3PlainBack.authState, pdu: v3PlainBack.pduLabel }));
const v3Report = SNMP.decodeV3Message(SNMP.buildV3Message({
  usm: { ...v3Usm, level: 'noAuthNoPriv', auth: SNMP.AUTH_PROTOCOLS.none, priv: SNMP.PRIV_PROTOCOLS.none },
  engineId: v3EngineId, boots: 9, ticks: 10, requestId: 6, pdu: 'report',
  varbinds: [{ oid: '1.3.6.1.6.3.15.1.1.3.0', value: { tag: 0x41, value: 4 } }]
}).buffer, v3Usm, {});
record('Report 的 usmStats 去掉 .0 实例后映射为中文', v3Report.report.length === 1 &&
  v3Report.report[0].base === '1.3.6.1.6.3.15.1.1.3' && v3Report.report[0].count === 4 &&
  v3Report.errorText.indexOf('未知用户名') >= 0, JSON.stringify(v3Report.report));
record('引擎 ID 非法时给出可读错误', throws(() => SNMP.parseEngineId('zz'), /十六进制/) &&
  throws(() => SNMP.parseEngineId('0011'), /5-32 字节/));
record('协议表按界面需要暴露', (() => {
  const info = SNMP.usmProtocolInfo();
  return info.levels.length === 3 && info.auth.some(item => item.id === 'sha256') &&
    info.priv.some(item => item.id === 'aes256');
})());

/* ---------------------------------------------------------------- MIB 树 */

const MIB = require(path.resolve(__dirname, '../../netdeck/desktop/real/mib.js'));
record('符号名解析为数值 OID', MIB.resolveOid('sysDescr') === '1.3.6.1.2.1.1.1' &&
  MIB.resolveOid('.ifDescr.3') === '1.3.6.1.2.1.2.2.1.2.3' &&
  MIB.resolveOid('1.3.6.1.2.1.1.1.0') === '1.3.6.1.2.1.1.1.0' && MIB.resolveOid('nope') === null,
  MIB.resolveOid('.ifDescr.3'));
record('数值 OID 反查带实例号的名称', MIB.displayName('1.3.6.1.2.1.1.1.0') === 'sysDescr.0' &&
  MIB.displayName('1.3.6.1.2.1.2.2.1.2.7') === 'ifDescr.7');
record('子节点带类型与对象计数', (() => {
  const kids = MIB.childrenOf('1.3.6.1.2.1');
  const system = kids.find(item => item.name === 'system');
  return kids.length > 5 && system.kind === 'node' && system.hasChildren === true && system.objectCount >= 7;
})(), JSON.stringify(MIB.childrenOf('1.3.6.1.2.1').length));
record('节点信息给出建议操作与查询 OID', (() => {
  const scalar = MIB.nodeInfo('sysDescr');
  const table = MIB.nodeInfo('ifTable');
  return scalar.suggest === 'get' && scalar.queryOid === '1.3.6.1.2.1.1.1.0' &&
    table.kind === 'table' && table.suggest === 'walk';
})(), JSON.stringify(MIB.nodeInfo('ifTable').kind));
record('路径自 internet 起逐级有名', (() => {
  const steps = MIB.pathOf('1.3.6.1.2.1.2.2.1.2');
  return steps[0].name === 'internet' && steps.some(item => item.name === 'mib-2') &&
    steps[steps.length - 1].name === 'ifDescr';
})(), JSON.stringify(MIB.pathOf('1.3.6.1.2.1.2.2.1.2').map(item => item.name)));
record('搜索优先前缀命中', (() => {
  const hits = MIB.search('ifdescr');
  return hits.length > 0 && hits[0].name === 'ifDescr';
})(), JSON.stringify(MIB.search('ifdescr').slice(0, 3).map(item => item.name)));
record('Varbind 标注补名称与枚举含义', (() => {
  const row = MIB.annotateVarbind({ oid: '1.3.6.1.2.1.2.2.1.8.1', value: { type: 'Integer', value: 1, text: '1' } });
  return row.name === 'ifOperStatus.1' && row.value.hint === 'up(1)', JSON.stringify(row);
})());
record('离线 MIB 覆盖 RFC 常用群组', (() => {
  const stats = MIB.stats();
  return stats.nodes > 1000 && stats.objects > 500 &&
    ['SNMPv2-MIB', 'IF-MIB'].every(name => stats.modules.indexOf(name) >= 0);
})(), JSON.stringify(MIB.stats()));

/* ------------------------------------------------------------ walk agent */

function bindUdp(socket, host) {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, host, () => { socket.removeListener('error', reject); resolve(socket.address().port); });
  });
}
function closeUdp(socket) {
  return new Promise(resolve => { try { socket.close(() => resolve()); } catch { resolve(); } });
}
function nextTrap(receiver, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { receiver.removeListener('trap', handler); reject(new Error('Trap 等待超时')); }, ms || 2000);
    function handler(entry) { clearTimeout(timer); resolve(entry); }
    receiver.once('trap', handler);
  });
}
function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content || []);
  return Buffer.concat([Buffer.from([tag & 0xff]), SNMP.encodeLength(body.length), body]);
}
function v1TrapBuffer() {
  const pdu = tlv(0xa4, Buffer.concat([
    tlv(0x06, SNMP.encodeOid('1.3.6.1.4.1.9999')),
    tlv(0x40, Buffer.from([192, 0, 2, 9])),
    SNMP.encodeSignedInteger(6),
    SNMP.encodeSignedInteger(7),
    SNMP.encodeUnsigned(0x43, 1234),
    tlv(0x30, Buffer.alloc(0))
  ]));
  return tlv(0x30, Buffer.concat([
    SNMP.encodeSignedInteger(0),
    tlv(0x04, Buffer.from('public', 'utf8')),
    pdu
  ]));
}

/* ---------------------------------------------------- SNMPv3 回环设备 */

const AGENT_ENGINE = Buffer.from('80001988060a0b0c0d', 'hex');
const PLAIN_USM = { level: 'noAuthNoPriv', user: '', context: '', auth: SNMP.AUTH_PROTOCOLS.none, priv: SNMP.PRIV_PROTOCOLS.none };
const V3_CREDS = {
  securityName: 'nd-user', securityLevel: 'authPriv',
  authProtocol: 'SHA-256', authPassphrase: 'auth-pass-123',
  privProtocol: 'AES-256', privPassphrase: 'priv-pass-456'
};

/* 回环侧的 USM 账号：与引擎同一套口令推导出本地化密钥。 */
function agentUsm(creds) {
  const v3 = SNMP.resolveV3(creds);
  return {
    v3,
    keys: {
      auth: v3.level === 'noAuthNoPriv' ? null : SNMP.localizeKey(v3.authPass, AGENT_ENGINE, v3.auth.hash, v3.auth.keyLen),
      priv: v3.level === 'authPriv' ? SNMP.localizeKey(v3.privPass, AGENT_ENGINE, v3.auth.hash, v3.priv.keyLen) : null
    }
  };
}

function sendV3Report(socket, remote, env, varbindOid, count) {
  const reply = SNMP.buildV3Message({
    usm: { ...PLAIN_USM, user: env.security.user }, engineId: AGENT_ENGINE, boots: 0, ticks: 909,
    pdu: 'report', requestId: env.requestId,
    varbinds: [{ oid: varbindOid, value: { tag: 0x41, value: count } }]
  });
  socket.send(reply.buffer, remote.port, remote.address);
}

/* 界面取值口径：有 text 用 text，否则回退到原始值。 */
function valueText(row) {
  const value = (row && row.value) || {};
  return String(value.text == null ? (value.value == null ? '' : value.value) : value.text);
}

async function snmpV3Checks() {
  /* 引擎发现 → 认证 + 加密 GET，逐段记录设备侧真正收到的报文属性。 */
  const seen = [];
  const usm = agentUsm(V3_CREDS);
  const agent = dgram.createSocket('udp4');
  agent.on('message', (raw, remote) => {
    let env;
    try { env = SNMP.parseV3Envelope(raw); } catch { return; }
    if (!env.security.engineId.equals(AGENT_ENGINE)) {
      seen.push({ stage: 'discover', flags: env.flags, engineId: env.security.engineId.toString('hex') });
      sendV3Report(agent, remote, env, '1.3.6.1.6.3.15.1.1.4.0', 2);
      return;
    }
    const decoded = SNMP.decodeV3Message(raw, usm.v3, usm.keys);
    const oid = decoded.varbinds[0] && decoded.varbinds[0].oid;
    /* getNext 必须往前走一格，否则回环 WALK 会停在同一个 OID 上。 */
    const answered = decoded.pduLabel === 'GetNextRequest' ? oid + '.1' : oid;
    seen.push({ stage: decoded.pduLabel === 'GetNextRequest' ? 'walk' : 'get', flags: env.flags, auth: decoded.authState, pdu: decoded.pduLabel, oid });
    if (decoded.authState !== 'ok') {
      sendV3Report(agent, remote, env, '1.3.6.1.6.3.15.1.1.5.0', 7);
      return;
    }
    const reply = SNMP.buildV3Message({
      usm: usm.v3, engineId: AGENT_ENGINE, boots: 0, ticks: 909,
      pdu: 'response', requestId: env.requestId,
      varbinds: [{ oid: answered, value: 'mock-v3-sysdescr' }]
    });
    agent.send(reply.buffer, remote.port, remote.address);
  });
  const port = await bindUdp(agent, '127.0.0.1');
  try {
    const result = await new SNMP.SnmpClient().request(Object.assign({
      host: '127.0.0.1', port, version: 3, operation: 'get', oids: ['1.3.6.1.2.1.1.1.0'],
      timeout: 1200, retries: 0
    }, V3_CREDS));
    record('v3 回环完成引擎发现与认证加密 GET', result.version === 3 && result.securityLevel === 'authPriv' &&
      result.securityName === 'nd-user' && result.engineId === AGENT_ENGINE.toString('hex') &&
      result.authState === 'ok' && result.pduLabel === 'GetResponse' &&
      valueText(result.varbinds[0]) === 'mock-v3-sysdescr',
      JSON.stringify({ engine: result.engineId, auth: result.authState, seen }));
    record('v3 设备侧先收到空引擎 ID 的发现报文', seen[0] && seen[0].stage === 'discover' &&
      seen[0].flags === 4 && seen[0].engineId === '', JSON.stringify(seen[0]));
    record('v3 设备侧验签通过的 GetRequest 带正确 OID', seen[1] && seen[1].stage === 'get' &&
      seen[1].flags === 7 && seen[1].auth === 'ok' && seen[1].oid === '1.3.6.1.2.1.1.1.0',
      JSON.stringify(seen[1]));
    record('v3 结果沿用 MIB 名称标注', result.varbinds[0].name === 'sysDescr' ||
      String(result.varbinds[0].name).indexOf('sysDescr') >= 0, String(result.varbinds[0].name));

    /* 认证口令写错：设备按 usmStatsWrongDigests 回 Report，界面把它翻成中文提示。 */
    const wrong = await new SNMP.SnmpClient().request(Object.assign({
      host: '127.0.0.1', port, version: 3, operation: 'get', oids: ['1.3.6.1.2.1.1.1.0'],
      timeout: 1200, retries: 0
    }, V3_CREDS, { authPassphrase: 'wrong-pass-999' }));
    record('v3 认证口令不匹配时给出摘要错误', wrong.report && wrong.report[0].base === '1.3.6.1.6.3.15.1.1.5' &&
      wrong.report[0].count === 7 && wrong.varbinds[0].oid === '1.3.6.1.6.3.15.1.1.5.0' &&
      /认证摘要错误/.test(String(wrong.varbinds[0].hint)) && /摘要错误/.test(String(wrong.errorText)),
      JSON.stringify({ report: wrong.report, errorText: wrong.errorText }));
    const lastGet = seen.filter(item => item.stage === 'get').pop();
    record('v3 设备侧确实判定摘要不匹配', lastGet && lastGet.auth === 'bad', JSON.stringify(lastGet));

    /* WALK 走的是另一条返回路径，也要带认证状态，界面靠它挂“摘要校验通过”。 */
    const walked = await new SNMP.SnmpClient().request(Object.assign({
      host: '127.0.0.1', port, version: 3, operation: 'walk', oid: '1.3.6.1.2.1.1',
      maxRows: 3, timeout: 1200, retries: 0
    }, V3_CREDS));
    record('v3 WALK 返回认证状态与身份字段', walked.operation === 'walk' && walked.authState === 'ok' &&
      walked.version === 3 && walked.securityName === 'nd-user' && walked.securityLevel === 'authPriv' &&
      walked.engineId === AGENT_ENGINE.toString('hex') && walked.truncated === true &&
      walked.varbinds.length === 3 &&
      walked.varbinds.every(row => String(row.oid).indexOf('1.3.6.1.2.1.1') === 0),
      JSON.stringify({ auth: walked.authState, level: walked.securityLevel, rows: walked.varbinds.map(row => row.oid) }));
  } finally {
    await closeUdp(agent);
  }
}

/* ----------------------------------------- 响应认证缺陷的最小确定性复现 */

function readTestTlv(buffer, offset) {
  if (offset + 2 > buffer.length) throw new Error('truncated');
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let head = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + buffer[offset + 2 + i];
    head += count;
  }
  const start = offset + head;
  return { tag, length, start, end: start + length, content: buffer.subarray(start, start + length), next: start + length };
}

/* 定位明文 authNoPriv 报文中的 msg ID、PDU request-id 和 security model。 */
function v3PatchOffsets(buffer) {
  const outer = readTestTlv(buffer, 0);
  const version = readTestTlv(buffer, outer.start);
  const global = readTestTlv(buffer, version.next);
  const msgId = readTestTlv(buffer, global.start);
  const maxSize = readTestTlv(buffer, msgId.next);
  const flags = readTestTlv(buffer, maxSize.next);
  const model = readTestTlv(buffer, flags.next);
  const securityParams = readTestTlv(buffer, global.next);
  const msgData = readTestTlv(buffer, securityParams.next);
  const contextEngine = readTestTlv(buffer, msgData.start);
  const contextName = readTestTlv(buffer, contextEngine.next);
  const pdu = readTestTlv(buffer, contextName.next);
  const requestId = readTestTlv(buffer, pdu.start);
  return { msgId, model, requestId };
}

function resignV3(buffer, authOffset, digestLength, usm, key) {
  const scratch = Buffer.from(buffer);
  scratch.fill(0, authOffset, authOffset + digestLength);
  require('node:crypto').createHmac(usm.auth.hash, key).update(scratch).digest()
    .subarray(0, digestLength).copy(buffer, authOffset);
}

async function snmpAuthenticationChecks() {
  const oid = '1.3.6.1.2.1.1.1.0';
  let v2Mode = 'community';
  const v2Agent = dgram.createSocket('udp4');
  v2Agent.on('message', (raw, remote) => {
    const query = SNMP.parseMessage(raw);
    const options = {
      version: query.version, community: 'public', pdu: 'response',
      requestId: query.requestId, varbinds: [{ oid, value: 'mock-v2' }]
    };
    if (v2Mode === 'community') options.community = 'forged-community';
    if (v2Mode === 'requestId') options.requestId += 1;
    if (v2Mode === 'version') options.version = query.version === 0 ? 1 : 0;
    if (v2Mode === 'pdu') options.pdu = 'get';
    v2Agent.send(SNMP.buildMessage(options).buffer, remote.port, remote.address);
  });
  const v2Port = await bindUdp(v2Agent, '127.0.0.1');
  try {
    for (const version of [0, 1]) {
      v2Mode = 'valid';
      const result = await new SNMP.SnmpClient().request({
        host: '127.0.0.1', port: v2Port, version, community: 'public',
        operation: 'get', oid, timeout: 600, retries: 0
      });
      record('v' + (version === 0 ? '1' : '2c') + ' 正常回环响应保持兼容', valueText(result.varbinds[0]) === 'mock-v2');
    }
    for (const [mode, pattern] of [
      ['community', /团体名/], ['requestId', /request-id/], ['version', /版本/], ['pdu', /PDU/]
    ]) {
      v2Mode = mode;
      try {
        const result = await new SNMP.SnmpClient().request({
          host: '127.0.0.1', port: v2Port, version: 1, community: 'public',
          operation: 'get', oid, timeout: 600, retries: 0
        });
        record('v2c 伪造 ' + mode + ' 响应被拒绝', false, '伪造值被接受：' + valueText(result.varbinds[0]));
      } catch (err) {
        record('v2c 伪造 ' + mode + ' 响应被拒绝', pattern.test(err.message), err.message);
      }
    }
  } finally {
    await closeUdp(v2Agent);
  }

  const usm = agentUsm(V3_CREDS);
  let replyUsm = usm.v3;
  let replyKeys = usm.keys;
  let replyOptions = {};
  const v3Agent = dgram.createSocket('udp4');
  v3Agent.on('message', (raw, remote) => {
    const query = SNMP.parseV3Envelope(raw);
    const reply = SNMP.buildV3Message(Object.assign({
      usm: replyUsm, engineId: AGENT_ENGINE, boots: 0, ticks: 909,
      authKey: replyKeys.auth, privKey: replyKeys.priv,
      pdu: 'response', requestId: query.requestId, varbinds: [{ oid, value: 'mock-v3' }]
    }, replyOptions));
    v3Agent.send(reply.buffer, remote.port, remote.address);
  });
  const v3Port = await bindUdp(v3Agent, '127.0.0.1');
  try {
    async function checkV3(name, mode, pattern, pass = false, creds = V3_CREDS) {
      replyUsm = usm.v3;
      replyKeys = usm.keys;
      replyOptions = {};
      if (mode === 'plain') replyUsm = { ...PLAIN_USM, user: V3_CREDS.securityName };
      if (mode === 'securityName') replyUsm = { ...usm.v3, user: 'other-user' };
      if (mode === 'level') replyUsm = { ...usm.v3, level: 'authNoPriv', priv: SNMP.PRIV_PROTOCOLS.none };
      if (mode === 'authProtocol' || mode === 'authPassword' || mode === 'privProtocol' || mode === 'privPassword') {
        const changed = Object.assign({}, V3_CREDS);
        if (mode === 'authProtocol') changed.authProtocol = 'md5';
        if (mode === 'authPassword') changed.authPassphrase = 'wrong-auth-pass';
        if (mode === 'privProtocol') changed.privProtocol = 'aes';
        if (mode === 'privPassword') changed.privPassphrase = 'wrong-priv-pass';
        const account = agentUsm(changed);
        replyUsm = account.v3;
        replyKeys = account.keys;
      }
      if (mode === 'boots') replyOptions.boots = 1;
      if (mode === 'ticks') replyOptions.ticks = 1060;
      if (mode === 'engineId') replyOptions.engineId = Buffer.from('80001988060a0b0c0e', 'hex');
      if (mode === 'pdu') replyOptions.pdu = 'get';
      if (mode === 'validNoauth') replyUsm = { ...PLAIN_USM, user: creds.securityName };
      if (mode === 'validAuth') {
        const account = agentUsm(Object.assign({}, creds, { securityLevel: 'authNoPriv' }));
        replyUsm = account.v3;
        replyKeys = account.keys;
      }
      try {
        const result = await new SNMP.SnmpClient().request({
          host: '127.0.0.1', port: v3Port, version: 3, engineId: AGENT_ENGINE.toString('hex'),
          engineBoots: 0, engineTicks: 909, operation: 'get', oid,
          timeout: 600, retries: 0, ...creds
        });
        record(name, pass && valueText(result.varbinds[0]) === 'mock-v3', JSON.stringify({ auth: result.authState, value: valueText(result.varbinds[0]) }));
      } catch (err) {
        record(name, !pass && pattern.test(err.message), err.message);
      }
    }

    await checkV3('v3 authPriv 正常回环响应保持兼容', 'valid', null, true);
    await checkV3('v3 noAuthNoPriv 正常回环响应保持兼容', 'validNoauth', null, true,
      { securityName: 'nd-user', securityLevel: 'noAuthNoPriv' });
    await checkV3('v3 authNoPriv 正常回环响应保持兼容', 'validAuth', null, true,
      { ...V3_CREDS, securityLevel: 'authNoPriv' });
    for (const [mode, pattern] of [
      ['plain', /安全级别/], ['securityName', /securityName/], ['level', /安全级别/],
      ['authProtocol', /认证协议/], ['authPassword', /认证失败/],
      ['privProtocol', /加密协议/], ['privPassword', /解密失败/],
      ['boots', /启动时间/], ['ticks', /时间窗/], ['engineId', /引擎 ID/], ['pdu', /PDU/]
    ]) {
      await checkV3('v3 伪造 ' + mode + ' 响应被拒绝', mode, pattern);
    }

    /* 明文 authNoPriv 便于精确改写 msg ID、PDU request-id、security model；
       改写后重新认证，确保失败来自关联校验而不是摘要损坏。 */
    const authCreds = { ...V3_CREDS, securityLevel: 'authNoPriv' };
    const authAccount = agentUsm(authCreds);
    for (const [mode, pattern] of [['msgId', /msg ID/], ['pduRequestId', /request-id/], ['securityModel', /security model/]]) {
      replyUsm = authAccount.v3;
      replyKeys = authAccount.keys;
      v3Agent.removeAllListeners('message');
      v3Agent.on('message', (raw, remote) => {
        const query = SNMP.parseV3Envelope(raw);
        const reply = SNMP.buildV3Message({
          usm: authAccount.v3, engineId: AGENT_ENGINE, boots: 0, ticks: 909,
          authKey: authAccount.keys.auth, pdu: 'response', requestId: query.requestId,
          varbinds: [{ oid, value: 'forged-v3' }]
        });
        if (mode !== 'valid') {
          const offsets = v3PatchOffsets(reply.buffer);
          const field = mode === 'msgId' ? offsets.msgId : mode === 'pduRequestId' ? offsets.requestId : offsets.model;
          const value = mode === 'securityModel' ? 2 : query.requestId + 1;
          const encoded = SNMP.encodeSignedInteger(value);
          if (encoded.length !== field.length + 2) throw new Error('测试请求号跨越 BER 长度边界');
          encoded.copy(reply.buffer, field.start - 2);
          resignV3(reply.buffer, reply.authOffset, authAccount.v3.auth.digest, authAccount.v3, authAccount.keys.auth);
        }
        v3Agent.send(reply.buffer, remote.port, remote.address);
      });
      await checkV3('v3 伪造 ' + mode + ' 响应被拒绝', mode, pattern, false, authCreds);
    }
  } finally {
    await closeUdp(v3Agent);
  }
}

/* ----------------------------------------- GET 自修复（无此实例 / 容器节点） */

async function snmpRepairChecks() {
  const scalar = '1.3.6.1.2.1.1.1';
  const column = '1.3.6.1.2.1.2.2.1.2';
  const readOnly = '1.3.6.1.2.1.1.7';
  const refused = '1.3.6.1.2.1.1.5';
  const dead = '1.3.6.1.2.1.99';
  const asked = [];
  const agent = dgram.createSocket('udp4');
  agent.on('message', (buffer, remote) => {
    let query;
    try { query = SNMP.parseMessage(buffer); } catch { return; }
    const requested = query.varbinds[0].oid;
    const kind = query.pdu === SNMP.PDU.getNext ? 'getNext' : 'get';
    asked.push({ kind, oid: requested });
    const missing = { tag: 0x81, value: null };
    let value = missing;
    let oid = requested;
    let errorStatus = 0;
    if (kind === 'get' && requested === scalar + '.0') value = 'mock-sysdescr';
    else if (kind === 'getNext' && requested === column) { oid = column + '.1'; value = 'mgmt0'; }
    /* v1 设备对不存在的标量直接回 noSuchName，修复后不能再挂着这个错误。 */
    else if (kind === 'get' && requested === readOnly) errorStatus = 2;
    else if (kind === 'get' && requested === readOnly + '.0') errorStatus = 2;
    else if (kind === 'getNext' && requested === readOnly) { oid = readOnly + '.0'; value = { tag: 0x42, value: 6 }; }
    /* 安全级别不够时设备回 authorizationError(16)，不能被自修复逻辑吞掉。 */
    else if (kind === 'get' && requested === refused) { errorStatus = 16; value = { tag: 0x05, value: null }; }
    /* 完全读不到的节点：noSuchName 必须留在结果里。 */
    else if (kind === 'get' && requested.indexOf(dead) === 0) errorStatus = 2;
    else if (kind === 'getNext' && requested === dead) oid = '1.3.6.1.2.1.100.0';
    const reply = SNMP.buildMessage({
      version: query.version, community: 'public', pdu: 'response', requestId: query.requestId,
      errorStatus, errorIndex: errorStatus ? 1 : 0,
      varbinds: [{ oid, value }]
    });
    agent.send(reply.buffer, remote.port, remote.address);
  });
  const port = await bindUdp(agent, '127.0.0.1');
  try {
    const client = new SNMP.SnmpClient();
    const base = { host: '127.0.0.1', port, community: 'public', version: 1, operation: 'get', timeout: 800, retries: 0 };
    const gotScalar = await client.request(Object.assign({}, base, { oids: [scalar] }));
    record('GET 标量容器自动改用 .0 实例', gotScalar.varbinds[0].requested === scalar &&
      gotScalar.varbinds[0].oid === scalar + '.0' && valueText(gotScalar.varbinds[0]) === 'mock-sysdescr' &&
      /已按 .*\.0 读取/.test(String(gotScalar.varbinds[0].hint)),
      JSON.stringify({ oid: gotScalar.varbinds[0].oid, hint: gotScalar.varbinds[0].hint }));

    const gotColumn = await client.request(Object.assign({}, base, { oids: [column] }));
    record('GET 表列自动取该列首个实例', gotColumn.varbinds[0].requested === column &&
      gotColumn.varbinds[0].oid === column + '.1' && valueText(gotColumn.varbinds[0]) === 'mgmt0' &&
      /首个可读节点/.test(String(gotColumn.varbinds[0].hint)),
      JSON.stringify({ oid: gotColumn.varbinds[0].oid, hint: gotColumn.varbinds[0].hint }));

    /* 设备用 noSuchName 拒绝标量时，修复成功就要把错误一并清掉，
       否则界面上会挂着一条红色的“请求的 OID 不存在”。 */
    const gotNoSuch = await client.request(Object.assign({}, base, { oids: [readOnly] }));
    record('修复成功后不再保留 noSuchName 错误', gotNoSuch.errorStatus === 0 && gotNoSuch.errorText === '' &&
      gotNoSuch.varbinds[0].requested === readOnly && gotNoSuch.varbinds[0].oid === readOnly + '.0' &&
      String(gotNoSuch.varbinds[0].hint).indexOf('首个可读节点') >= 0 &&
      gotNoSuch.varbinds[0].value.value === 6,
      JSON.stringify({ status: gotNoSuch.errorStatus, text: gotNoSuch.errorText, oid: gotNoSuch.varbinds[0].oid }));

    const gotDead = await client.request(Object.assign({}, base, { oids: [dead] }));
    record('确实读不到时保留设备错误状态', gotDead.errorStatus === 2 &&
      String(gotDead.errorText) === 'noSuchName' && gotDead.varbinds[0].value.type === 'noSuchInstance',
      JSON.stringify({ status: gotDead.errorStatus, text: gotDead.errorText, type: gotDead.varbinds[0].value.type }));

    /* authorizationError 是设备明确的拒绝，不是“节点没写实例号”，
       自修复只能原样保留错误，也不能再多发一个报文。 */
    const gotRefused = await client.request(Object.assign({}, base, { oids: [refused] }));
    record('设备拒绝访问时保留 authorizationError', gotRefused.errorStatus === 16 &&
      String(gotRefused.errorText) === 'authorizationError' && gotRefused.varbinds[0].value.type === 'Null' &&
      !gotRefused.varbinds[0].requested,
      JSON.stringify({ status: gotRefused.errorStatus, text: gotRefused.errorText, type: gotRefused.varbinds[0].value.type }));

    const nextPackets = asked.filter(item => item.kind === 'getNext').length;
    const getPackets = asked.filter(item => item.kind === 'get').length;
    record('自修复按需要补发报文', nextPackets === 3 && getPackets === 9, JSON.stringify({ asked }));
  } finally {
    await closeUdp(agent);
  }
}

/* 预设与表格结果不转发引擎报文，界面顶部的身份/认证信息由后端补回。 */
function backendIdentityChecks() {
  const { Backend } = require(path.resolve(__dirname, '../../netdeck/desktop/real/backend.js'));
  const identity = Backend.prototype.snmpIdentity;
  const v3base = { host: '10.0.0.1', port: 16105, version: 3, securityLevel: 'authPriv', securityName: 'nd-user' };
  const one = identity.call({}, v3base, { engineId: '80001988060a0b0c0d', authState: 'ok' });
  record('v3 预设结果补回身份与认证状态', one.version === 3 && one.host === '10.0.0.1' && one.port === 16105 &&
    one.securityLevel === 'authPriv' && one.securityName === 'nd-user' &&
    one.engineId === '80001988060a0b0c0d' && one.authState === 'ok', JSON.stringify(one));
  const many = identity.call({}, v3base, [{ engineId: 'aabb', authState: 'ok' }, { engineId: 'ccdd', authState: 'bad' }]);
  record('逐列 WALK 只要有一列验签失败就报失败', many.authState === 'bad' && many.engineId === 'ccdd', JSON.stringify(many));
  const v2 = identity.call({}, { host: '10.0.0.2', port: 161, version: 1, community: 'public' },
    { engineId: 'aabb', authState: 'ok' });
  record('v2c 结果不携带 v3 身份字段', v2.version === 1 && v2.authState === '' &&
    v2.securityName === '' && v2.engineId === '', JSON.stringify(v2));
}

async function integrationChecks() {
  /* --- WALK --- */
  const root = '1.3.6.1.2.1.2.2.1.2';
  const agent = dgram.createSocket('udp4');
  agent.on('message', (buffer, remote) => {
    let query;
    try { query = SNMP.parseMessage(buffer); } catch { return; }
    const requested = query.varbinds[0] && query.varbinds[0].oid;
    const next = requested === root ? root + '.1'
      : requested === root + '.1' ? root + '.2'
        : '1.3.6.1.2.1.2.2.1.3';
    const reply = SNMP.buildMessage({
      version: query.version, community: 'public', pdu: 'response', requestId: query.requestId,
      varbinds: [{ oid: next, value: 'if-' + next.split('.').pop() }]
    });
    agent.send(reply.buffer, remote.port, remote.address);
  });
  const agentPort = await bindUdp(agent, '127.0.0.1');
  try {
    const client = new SNMP.SnmpClient();
    const walk = await client.request({
      host: '127.0.0.1', port: agentPort, community: 'public',
      operation: 'walk', oid: root, timeout: 800, retries: 0
    });
    record('WALK 迭代到子树结束后停止', walk.operation === 'walk' && walk.varbinds.length === 2 &&
      walk.varbinds[0].oid === root + '.1' && walk.varbinds[1].oid === root + '.2',
      JSON.stringify(walk.varbinds.map(row => row.oid)));
    record('WALK 返回值与请求参数', walk.root === root && walk.port === agentPort && walk.version === 1 &&
      walk.authState === '', JSON.stringify({ root: walk.root, port: walk.port, auth: walk.authState }));
  } finally {
    await closeUdp(agent);
  }

  /* --- Trap receiver (v2c + v1) --- */
  const selector = dgram.createSocket('udp4');
  const trapPort = await bindUdp(selector, '127.0.0.1');
  await closeUdp(selector);
  const receiver = new SNMP.TrapReceiver();
  await receiver.start({ host: '127.0.0.1', port: trapPort });
  const sender = dgram.createSocket('udp4');
  try {
    const expected = nextTrap(receiver);
    const trapV2 = SNMP.buildMessage({
      version: 1, community: 'public', pdu: 'trapV2', requestId: 1,
      varbinds: [
        { oid: '1.3.6.1.6.3.1.1.4.1.0', value: { tag: 0x06, value: '1.3.6.1.6.3.1.1.5.3' } },
        { oid: '1.3.6.1.2.1.2.2.1.1.2', value: { tag: 0x02, value: 2 } }
      ]
    });
    sender.send(trapV2.buffer, trapPort, '127.0.0.1');
    const v2 = await expected;
    record('接收 v2c Trap 并识别类型', v2.pdu === 'v2c' && v2.summary === 'linkDown' &&
      v2.trapOid === '1.3.6.1.6.3.1.1.5.3' && v2.varbinds.length === 2,
      JSON.stringify({ summary: v2.summary, pdu: v2.pdu }));
    record('Trap 记录来源地址且不泄露团体名', /^127\.0\.0\.1:\d+$/.test(v2.source) &&
      !('community' in v2) && JSON.stringify(receiver.state()).indexOf('"community"') < 0,
      v2.source);

    const expectedV1 = nextTrap(receiver);
    sender.send(v1TrapBuffer(), trapPort, '127.0.0.1');
    const v1 = await expectedV1;
    record('接收 v1 Trap 并解析 enterprise/specific', v1.pdu === 'v1' &&
      /enterpriseSpecific \/ 7/.test(v1.summary), JSON.stringify({ summary: v1.summary, oid: v1.trapOid }));

    const state = receiver.state();
    record('Trap 统计与清空', state.received === 2 && state.entries.length === 2);
    receiver.clear();
    record('清空后 Trap 列表为空', receiver.state().received === 0 && receiver.state().entries.length === 0);
  } finally {
    await closeUdp(sender);
    await receiver.stop();
  }

  await snmpV3Checks();
  await snmpAuthenticationChecks();
  await snmpRepairChecks();
  backendIdentityChecks();
}

integrationChecks().then(() => {
  console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} SNMP checks`);
  process.exit(failed ? 1 : 0);
}).catch(err => {
  console.error('SNMP_TEST_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
