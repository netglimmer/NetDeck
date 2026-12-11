'use strict';
/* Field-variation arithmetic check for the real sender. Runs the same module
   the desktop engine loads; no PowerShell or Npcap needed. */

const path = require('path');
const ROOT = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const { Sender, _variants: V } = require(path.join(ROOT, 'desktop/real/sender.js'));
const FRAME = require(path.join(ROOT, 'js/frame.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
}
const inc = { field: 'dstIp', mode: 'inc', step: 1, every: 1 };
const dec = { field: 'dstIp', mode: 'dec', step: 1, every: 1 };

record('IPv4 递增', V.advanceValue('dstIp', '192.168.1.254', inc, 1) === '192.168.1.255');
record('IPv4 递减', V.advanceValue('dstIp', '192.168.1.10', dec, 1) === '192.168.1.9');
record('IPv4 回绕', V.advanceValue('dstIp', '255.255.255.255', inc, 1) === '0.0.0.0');
record('端口上界回绕', V.advanceValue('srcPort', '65535', inc, 1) === '1');
record('端口下界回绕', V.advanceValue('dstPort', '1', dec, 1) === '65535');
record('ICMP 序号回绕', V.advanceValue('icmpSeq', '65535', inc, 1) === '0');
record('MAC 递增', V.advanceValue('srcMac', '00-11-22-33-44-FE', inc, 1) === '00-11-22-33-44-FF');
record('MAC 回绕', V.advanceValue('srcMac', 'FF-FF-FF-FF-FF-FF', inc, 1) === '00-00-00-00-00-00');

record('旧版单字段配置仍可归一化', (() => {
  const v = V.normalizeVariation({ enabled: true, field: 'dstPort', mode: 'dec', step: '5', every: '3' }, 'udp');
  const item = v && v.fields && v.fields[0];
  return !!item && item.field === 'dstPort' && item.step === 5 && item.every === 3 && item.mode === 'dec';
})());
record('多字段数组按字段独立归一化', (() => {
  const v = V.normalizeVariation({ enabled: true, fields: [
    { field: 'dstIp', mode: 'inc', step: '10', every: '2' },
    { field: 'srcPort', mode: 'dec', step: '2', every: '1' },
    { field: 'dstIp', mode: 'inc', step: '99' }
  ] }, 'udp');
  return !!v && v.fields.length === 2 && v.fields[0].field === 'dstIp' && v.fields[0].step === 10 &&
    v.fields[0].every === 2 && v.fields[1].field === 'srcPort' && v.fields[1].mode === 'dec' && v.fields[1].step === 2;
})());
record('多字段对象映射可归一化', (() => {
  const v = V.normalizeVariation({ enabled: true, fields: {
    srcIp: { step: '3', every: '4' },
    dstMac: { mode: 'dec', step: '2' }
  } }, 'udp');
  return !!v && v.fields.length === 2 && v.fields[0].field === 'srcIp' && v.fields[0].step === 3 &&
    v.fields[0].every === 4 && v.fields[1].field === 'dstMac' && v.fields[1].mode === 'dec';
})());
record('字符串字段条目可归一化', (() => {
  const v = V.normalizeVariation({ enabled: true, fields: ['dstIp', 'srcPort'] }, 'udp');
  return !!v && v.fields.length === 2 && v.fields[0].step === 1 && v.fields[1].every === 1;
})());
record('未启用时不生效', V.normalizeVariation({ enabled: false, field: 'dstIp' }, 'arp') === null);
record('空字段列表不启用', V.normalizeVariation({ enabled: true, fields: [] }, 'arp') === null);
record('模板不支持的字段被拒绝', (() => {
  try { V.normalizeVariation({ enabled: true, fields: ['dstIp', 'dstPort'] }, 'arp'); return false; } catch (err) { return /不支持字段变化/.test(err.message); }
})());
record('MAC 模板支持 MAC 字段变化', (() => {
  const v = V.normalizeVariation({ enabled: true, field: 'dstMac', mode: 'inc', step: '1', every: '1' }, 'mac');
  return !!(v && v.fields[0] && v.fields[0].field === 'dstMac');
})());
record('UDP 模板全部字段可选', (() => {
  const v = V.normalizeVariation({ enabled: true, fields: V.VARIATION_FIELDS.udp.map(field => ({ field })) }, 'udp');
  return !!v && v.fields.length === V.VARIATION_FIELDS.udp.length;
})());

const adapter = { mac: '00-11-22-33-44-55', ip: '192.168.1.5', gateway: '192.168.1.1' };
const baseFields = {
  srcIp: '192.168.1.5', dstIp: '192.168.1.10', srcPort: 50000, dstPort: 5000,
  srcMac: '00-11-22-33-44-55', dstMac: '00-11-22-33-44-66', payloadMode: 'ASCII'
};
function makeSender(variation) {
  const sender = new Sender({ store: { get: () => [] } });
  sender.template = 'udp';
  sender.adapter = adapter;
  sender.fields = Object.assign({}, baseFields);
  sender.payload = 'IPOP';
  sender.variation = variation;
  sender.frame = Buffer.from(FRAME.build('udp', sender.fields, adapter, sender.payload));
  return sender;
}
function expectedFrame(fields) {
  return Buffer.from(FRAME.build('udp', Object.assign({}, baseFields, fields), adapter, 'IPOP'));
}

const legacy = makeSender(V.normalizeVariation({ enabled: true, field: 'dstIp', mode: 'inc', step: 10, every: 2 }, 'udp'));
record('旧版单字段：按周期应用步长', legacy.frameAt(2).equals(expectedFrame({ dstIp: '192.168.1.20' })));
record('旧版单字段：同一周期内帧保持稳定', legacy.frameAt(3).equals(expectedFrame({ dstIp: '192.168.1.20' })));
record('首帧保持基线字段', legacy.frameAt(0).equals(expectedFrame({})));

const srcOnly = makeSender(V.normalizeVariation({
  enabled: true,
  fields: [{ field: 'srcIp', mode: 'inc', step: 1, every: 1 }]
}, 'udp'));
record('情况1：仅源地址变化', srcOnly.frameAt(3).equals(expectedFrame({ srcIp: '192.168.1.8' })),
  'srcIp 应为 192.168.1.8');

const endpoints = makeSender(V.normalizeVariation({
  enabled: true,
  fields: [
    { field: 'srcIp', mode: 'inc', step: 1, every: 1 },
    { field: 'dstIp', mode: 'inc', step: 2, every: 1 }
  ]
}, 'udp'));
record('情况2：源与目的地址同时变化', endpoints.frameAt(2).equals(expectedFrame({ srcIp: '192.168.1.7', dstIp: '192.168.1.14' })),
  'srcIp 应为 192.168.1.7，dstIp 应为 192.168.1.14');

const all = makeSender(V.normalizeVariation({
  enabled: true,
  fields: [
    { field: 'srcIp', mode: 'inc', step: 1, every: 1 },
    { field: 'dstIp', mode: 'inc', step: 1, every: 1 },
    { field: 'srcPort', mode: 'inc', step: 1, every: 1 },
    { field: 'dstPort', mode: 'dec', step: 1, every: 1 },
    { field: 'srcMac', mode: 'inc', step: 1, every: 1 },
    { field: 'dstMac', mode: 'inc', step: 1, every: 1 }
  ]
}, 'udp'));
record('情况3：所有参数同时变化', all.frameAt(1).equals(expectedFrame({
  srcIp: '192.168.1.6', dstIp: '192.168.1.11', srcPort: 50001, dstPort: 4999,
  srcMac: '00-11-22-33-44-56', dstMac: '00-11-22-33-44-67'
})), 'IP / 端口 / MAC 应同时按各自方向变化');

const mixed = makeSender(V.normalizeVariation({
  enabled: true,
  fields: [
    { field: 'srcIp', mode: 'inc', step: 10, every: 3 },
    { field: 'dstPort', mode: 'inc', step: 2, every: 1 }
  ]
}, 'udp'));
record('字段可按各自周期独立推进', mixed.frameAt(5).equals(expectedFrame({ srcIp: '192.168.1.15', dstPort: 5010 })),
  'index=5：srcIp 变化 1 次，dstPort 变化 5 次');
record('未到周期的字段保持基线值', mixed.frameAt(1).equals(expectedFrame({ dstPort: 5002 })));

const roundTrip = new Sender({ store: { get: () => [] } });
roundTrip.variation = V.normalizeVariation({ enabled: true, fields: ['dstIp', 'srcPort'] }, 'udp');
record('引擎状态回传多字段配置', (() => {
  const view = roundTrip.publicState();
  return !!(view.variation && view.variation.fields.length === 2 && view.variation.fields[0].field === 'dstIp');
})());

const stats = new Sender({ store: { get: () => [] } });
stats.startedAt = Date.now() - 2000;
stats.sent = 100;
stats.bytesSent = 100 * 74;
const view = stats.stats();
record('速率与带宽统计', view.pps > 40 && view.pps < 60 && view.bandwidth > 20000, JSON.stringify(view));

/* ---- MAC 输入格式：用户可写 6C-1F-F7-64-33-9F / 6C1F-F764-339F /
        6C:1F:F7:64:33:9F，粘贴裸 12 位十六进制也要自动格式化，小写转大写。 ---- */
const MAC_OUT = '6C-1F-F7-64-33-9F';
record('MAC：短横线格式原样保留', FRAME.normalizeMac(MAC_OUT) === MAC_OUT);
record('MAC：冒号格式可识别', FRAME.normalizeMac('6C:1F:F7:64:33:9F') === MAC_OUT);
record('MAC：两组四位写法可识别', FRAME.normalizeMac('6C1F-F764-339F') === MAC_OUT);
record('MAC：粘贴裸 12 位自动格式化', FRAME.normalizeMac('6C1FF764339F') === MAC_OUT);
record('MAC：小写自动转大写', FRAME.normalizeMac('6c1ff764339f') === MAC_OUT);
record('MAC：空格与大小写混排可识别', FRAME.normalizeMac(' 6c 1f-f7 64:33-9f') === MAC_OUT);
record('MAC：不合法输入返回空串（不改动原值）',
  FRAME.normalizeMac('6C1FF764339') === '' && FRAME.normalizeMac('6C-1F-F7-64-33-GG') === '' &&
  FRAME.normalizeMac('') === '' && FRAME.normalizeMac(null) === '');

const CANONICAL = Buffer.from(FRAME.build('udp', Object.assign({}, baseFields, { dstMac: MAC_OUT }), adapter, 'IPOP'));
['6C:1F:F7:64:33:9F', '6C1F-F764-339F', '6C1FF764339F', '6c-1f-f7-64-33-9f'].forEach(spelling => {
  const frame = Buffer.from(FRAME.build('udp', Object.assign({}, baseFields, { dstMac: spelling }), adapter, 'IPOP'));
  record('MAC：写法 ' + spelling + ' 构出的报文与标准写法一致', frame.equals(CANONICAL));
});
record('MAC：不合法写法回落广播地址而非报错', (() => {
  const frame = Buffer.from(FRAME.build('udp', Object.assign({}, baseFields, { dstMac: 'not-a-mac' }), adapter, 'IPOP'));
  const dst = Array.from(frame.slice(0, 6)).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('-');
  return dst === 'FF-FF-FF-FF-FF-FF';
})(), '目的 MAC 应为广播，而不是把原始字符串按 16 进制硬解');

function rawPayload(payload) {
  return Buffer.from(FRAME.build('mac', {
    srcMac: '00-11-22-33-44-55', dstMac: '00-11-22-33-44-66', payloadMode: 'ASCII'
  }, adapter, payload)).subarray(14);
}
record('ASCII：emoji 按完整 UTF-8 编码而非拆开代理项', (() => {
  const bytes = rawPayload('a🙂b');
  return bytes.subarray(0, 6).equals(Buffer.from([0x61, 0xf0, 0x9f, 0x99, 0x82, 0x62]));
})());
record('ASCII：孤立代理项替换为 U+FFFD 且不抛错', (() => {
  const bytes = rawPayload('\ud800');
  return bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbf, 0xbd]));
})());

record('UDP：计算校验和为零时编码为 0xFFFF', (() => {
  const fields = { srcIp: '192.168.1.10', dstIp: '192.168.1.20', srcPort: 50000, dstPort: 5000, payloadMode: 'HEX' };
  const frame = Buffer.from(FRAME.build('udp', fields, adapter, 'A592'));
  const ihl = (frame[14] & 0x0f) * 4;
  return frame.readUInt16BE(14 + ihl + 6) === 0xffff;
})());

console.log('\nSEND_VARIATION_RESULTS total=' + total + ' failed=' + failed);
process.exit(failed ? 1 : 0);
