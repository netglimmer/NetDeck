'use strict';
/* Unit tests for batch-ping target expansion (IP, shorthand range, CIDR,
   hostnames, dedupe, limits). Pure functions; no network. */
const assert = require('assert');
const { expandTargets, MAX_TARGETS } = require('../../netdeck/desktop/real/targets.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch (err) {
    failed += 1;
    console.log('FAIL ' + name + '  → ' + (err && err.message));
  }
}

check('单个 IP 与主机名', () => {
  const out = expandTargets('192.168.1.10\ngateway.lab.local');
  assert.deepStrictEqual(out.targets, ['192.168.1.10', 'gateway.lab.local']);
  assert.deepStrictEqual(out.invalid, []);
});

check('简写 IP 段', () => {
  const out = expandTargets('192.168.1.20-23');
  assert.deepStrictEqual(out.targets, ['192.168.1.20', '192.168.1.21', '192.168.1.22', '192.168.1.23']);
});

check('完整 IP 段与 ~ 分隔', () => {
  const out = expandTargets('10.0.0.1~10.0.0.3');
  assert.deepStrictEqual(out.targets, ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
});

check('CIDR 排除网络与广播地址', () => {
  const out = expandTargets('192.168.8.0/30');
  assert.deepStrictEqual(out.targets, ['192.168.8.1', '192.168.8.2']);
});

check('/31 与 /32 不做排除', () => {
  assert.deepStrictEqual(expandTargets('10.1.1.0/31').targets, ['10.1.1.0', '10.1.1.1']);
  assert.deepStrictEqual(expandTargets('10.1.1.7/32').targets, ['10.1.1.7']);
});

check('逗号、分号、空格与注释都能解析', () => {
  const out = expandTargets('10.0.0.1, 10.0.0.2; # comment\n10.0.0.3\n\n10.0.0.4');
  assert.deepStrictEqual(out.targets, ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4']);
});

check('主机名中的连字符不会被误判成 IP 段', () => {
  const out = expandTargets('lab-switch-01.corp.local');
  assert.deepStrictEqual(out.targets, ['lab-switch-01.corp.local']);
  assert.deepStrictEqual(out.invalid, []);
});

check('重复目标（大小写不敏感）只保留一次', () => {
  const out = expandTargets('Host.Lab.local\nhost.lab.local\n10.0.0.1\n10.0.0.1');
  assert.deepStrictEqual(out.targets, ['Host.Lab.local', '10.0.0.1']);
});

check('反向范围给出清晰错误', () => {
  const out = expandTargets('192.168.1.30-20');
  assert.strictEqual(out.targets.length, 0);
  assert.strictEqual(out.invalid[0], '192.168.1.30-20');
  assert.ok(out.notes[0].includes('终止地址'));
});

check('无效 CIDR 与越界值进入 invalid', () => {
  const out = expandTargets('192.168.1.0/33\n999.1.1.1\nbad host!');
  assert.deepStrictEqual(out.targets, ['bad']);
  assert.deepStrictEqual(out.invalid, ['192.168.1.0/33', '999.1.1.1', 'host!']);
  assert.ok(out.notes[0].includes('CIDR 格式无效'));
});

check('超过 1024 个目标时截断并标记', () => {
  const out = expandTargets('10.0.0.0/20', MAX_TARGETS);
  assert.strictEqual(out.targets.length, 1024);
  assert.strictEqual(out.truncated, true);
});

check('自定义上限被限制在 1–1024', () => {
  const out = expandTargets('10.0.0.1-10', 3);
  assert.strictEqual(out.targets.length, 3);
  assert.strictEqual(out.truncated, true);
});

check('连接符两侧带空格的区间仍能展开', () => {
  const out = expandTargets('192.168.1.1 - 192.168.1.4\n10.0.0.10 ~ 13');
  assert.deepStrictEqual(out.targets, [
    '192.168.1.1', '192.168.1.2', '192.168.1.3', '192.168.1.4',
    '10.0.0.10', '10.0.0.11', '10.0.0.12', '10.0.0.13'
  ]);
  assert.deepStrictEqual(out.invalid, []);
});

console.log('TARGETS_RESULTS failed=' + failed);
process.exitCode = failed ? 1 : 0;
