'use strict';
/* Pure rules shared by the packet-builder page and the desktop sender.
   Runs the exact module the renderer loads (js/send-core.js); no DOM, no
   PowerShell, no Npcap. */

const path = require('node:path');
const CORE = require(path.resolve(__dirname, '../../netdeck/js/send-core.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
}

/* ---------------- count / interval ---------------- */
record('次数下界 1 有效', CORE.countIssue('1') === '');
record('次数上界 100000 有效', CORE.countIssue('100000') === '');
record('次数 0 被拒绝', /1–100000/.test(CORE.countIssue('0')));
record('次数 100001 被拒绝', /1–100000/.test(CORE.countIssue('100001')));
record('次数小数被拒绝', /整数/.test(CORE.countIssue('3.5')));
record('次数非数字被拒绝', /整数/.test(CORE.countIssue('abc')));
record('次数空值提示输入', /请输入/.test(CORE.countIssue('')));
record('次数钳制输入非法回落 1', CORE.countValue('abc') === 1);
record('次数钳制超界回落上界', CORE.countValue('999999') === 100000);
record('间隔下界 50 有效', CORE.intervalIssue('50') === '');
record('间隔上界 60000 有效', CORE.intervalIssue('60000') === '');
record('间隔 49 被拒绝', /50–60000/.test(CORE.intervalIssue('49')));
record('间隔 60001 被拒绝', /50–60000/.test(CORE.intervalIssue('60001')));
record('间隔钳制超界回落上界', CORE.intervalValue('999999') === 60000);
record('间隔非法回落 1000', CORE.intervalValue('') === 1000);

/* ---------------- variation state ---------------- */
record('数组字段归一化', (() => {
  const v = CORE.variationStateFrom({ fields: [{ field: 'dstIp', mode: 'dec', step: 5, every: 2 }, 'srcPort'] });
  return v.enabled && v.items.dstIp.mode === 'dec' && v.items.dstIp.step === '5' &&
    v.items.dstIp.every === '2' && v.items.srcPort.step === '1';
})());
record('对象映射归一化', (() => {
  const v = CORE.variationStateFrom({ fields: { srcIp: { step: 3 }, dstMac: { mode: 'dec' } } });
  return v.enabled && Object.keys(v.items).length === 2 && v.items.srcIp.step === '3' && v.items.dstMac.mode === 'dec';
})());
record('旧版单字段归一化', (() => {
  const v = CORE.variationStateFrom({ field: 'dstPort', mode: 'dec', step: '7', every: '2' });
  return v.items.dstPort.mode === 'dec' && v.items.dstPort.step === '7' && v.items.dstPort.every === '2';
})());
record('空变化状态不启用', CORE.variationStateFrom({}).enabled === false);
record('变化项按模板过滤', (() => {
  const v = CORE.variationItems({ items: { dstIp: {}, dstPort: {} } }, [['dstIp', '目的 IP'], ['srcIp', '源 IP']]);
  return v.enabled && v.items.length === 1 && v.items[0].field === 'dstIp' && v.items[0].label === '目的 IP';
})());
record('旧版单字段按模板过滤', (() => {
  const v = CORE.variationItems({ field: 'srcPort', mode: 'inc', step: 2, every: 1 }, [['srcPort', '源端口']]);
  return v.items.length === 1 && v.items[0].step === '2';
})());
record('变化字段交给引擎时钳制步长', (() => {
  const out = CORE.variationFields([{ field: 'dstIp', mode: 'dec', step: '0', every: '999999999' }]);
  return out[0].step === 1 && out[0].every === 100000 && out[0].mode === 'dec';
})());
record('变化字段非数字回落 1', CORE.variationFields([{ field: 'x', step: 'abc', every: '' }])[0].every === 1);

/* ---------------- presets ---------------- */
record('预设仅源地址', JSON.stringify(CORE.variationPresetFields([['srcIp'], ['dstIp'], ['srcMac']], 'source')) === '["srcIp"]');
record('预设源 + 目的', JSON.stringify(CORE.variationPresetFields([['srcIp'], ['dstIp'], ['srcPort']], 'endpoints')) === '["srcIp","dstIp"]');
record('预设全部', CORE.variationPresetFields([['srcMac'], ['dstMac']], 'all').length === 2);
record('预设清空', CORE.variationPresetFields([['srcMac']], 'clear').length === 0);
record('ARP 没有端口也能选源 + 目的', JSON.stringify(CORE.variationPresetFields([['srcIp'], ['dstIp'], ['srcMac'], ['dstMac']], 'endpoints')) === '["srcIp","dstIp"]');
record('IGMP 源 + 组播', JSON.stringify(CORE.variationPresetFields([['srcIp'], ['groupIp']], 'endpoints')) === '["srcIp","groupIp"]');

/* ---------------- fields ---------------- */
record('字段覆盖值最后生效', (() => {
  const out = CORE.resolveFields({ srcIp: '10.0.0.1', dstIp: '10.0.0.2' }, { dstIp: '10.0.0.9' }, 'HEX');
  return out.srcIp === '10.0.0.1' && out.dstIp === '10.0.0.9' && out.payloadMode === 'HEX';
})());
record('换卡清掉源地址/MAC 覆盖', (() => {
  const fields = { arp: { srcIp: '1.1.1.1', srcMac: 'AA', dstIp: '2.2.2.2' } };
  CORE.clearSourceOverrides(fields);
  return !('srcIp' in fields.arp) && !('srcMac' in fields.arp) && fields.arp.dstIp === '2.2.2.2';
})());

/* ---------------- adapter selection ---------------- */
record('回环不可发送', CORE.isSendableAdapter({ id: 'lo', type: '回环', state: 'up' }) === false);
record('Linux lo 标识不可发送', CORE.isSendableAdapter({ id: 'lo', type: '以太网', state: 'up' }) === false);
record('已连接物理网卡可发送', CORE.isSendableAdapter({ id: 'eth1', type: '以太网', state: 'up' }) === true);
record('断开网卡不可发送', CORE.isSendableAdapter({ id: 'eth1', type: '以太网', state: 'down' }) === false);
record('未连接网卡仍是发送候选', CORE.isSendCandidate({ id: 'eth1', type: '以太网', state: 'down' }) === true);
record('回环不是发送候选', CORE.isSendCandidate({ id: 'lo', type: '回环', state: 'up' }) === false);
record('空网卡不是发送候选', CORE.isSendCandidate(null) === false);
record('未连接状态可识别', CORE.isAdapterDown({ id: 'eth1', state: 'down' }) === true);
record('已连接状态不算断开', CORE.isAdapterDown({ id: 'eth1', state: 'up' }) === false);
record('状态未知不标记为断开', CORE.isAdapterDown({ id: 'eth1' }) === false);
record('空闲任务不回写表单网卡', CORE.adoptSendAdapter({ adapter: { id: 'eth1' } }, false) === '');
record('发送中的任务回写网卡', CORE.adoptSendAdapter({ adapter: { id: 'eth1' } }, true) === 'eth1');
record('无网卡任务返回空', CORE.adoptSendAdapter({ adapter: null }, true) === '');

/* ---------------- frame validation ---------------- */
record('合法 IPv4/MAC/端口/HEX 通过', CORE.frameIssue({ srcIp: '192.168.1.10', dstIp: '192.168.1.20', srcMac: '6C-1F-F7-64-33-9F', dstMac: 'FF:FF:FF:FF:FF:FF', dstPort: 5000 }, 'A592', 'HEX') === '');
record('越界 IPv4 段被拒绝', /IPv4/.test(CORE.frameIssue({ dstIp: '192.168.1.256' }, '', 'ASCII')));
record('非法 MAC 被拒绝', /MAC/.test(CORE.frameIssue({ srcMac: 'not-a-mac' }, '', 'ASCII')));
record('端口 0 被拒绝', /srcPort/.test(CORE.frameIssue({ srcPort: 0 }, '', 'ASCII')));
record('端口 65536 被拒绝', /dstPort/.test(CORE.frameIssue({ dstPort: 65536 }, '', 'ASCII')));
record('奇数 HEX 被拒绝', /HEX/.test(CORE.frameIssue({}, 'ABC', 'HEX')));
record('HEX 非法字符被拒绝', /HEX/.test(CORE.frameIssue({}, 'GG', 'HEX')));
record('超长载荷被拒绝', /1024/.test(CORE.frameIssue({}, 'AA'.repeat(1025), 'HEX')));
record('合法字段无载荷可通过', CORE.frameIssue({}, '', 'ASCII') === '');

console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} send-core checks`);
if (failed) process.exit(1);
