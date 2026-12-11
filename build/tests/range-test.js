'use strict';
/* Unit tests for the IPv4 range expansion used by multi-address binding.
   Pure functions, no Electron or Windows required. */
const assert = require('assert');
const { ipv4ToInt, intToIpv4, expandRange } = require('../../netdeck/desktop/real/range.js');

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

check('IPv4 与整数互转（含边界值）', () => {
  assert.strictEqual(ipv4ToInt('0.0.0.0'), 0);
  assert.strictEqual(ipv4ToInt('255.255.255.255'), 4294967295);
  assert.strictEqual(ipv4ToInt('192.168.82.37'), ((192 << 24) | (168 << 16) | (82 << 8) | 37) >>> 0);
  assert.strictEqual(intToIpv4(0), '0.0.0.0');
  assert.strictEqual(intToIpv4(4294967295), '255.255.255.255');
  assert.strictEqual(intToIpv4(ipv4ToInt('10.20.30.40')), '10.20.30.40');
});

check('无效 IPv4 返回 null', () => {
  ['', '1.2.3', '1.2.3.256', '1.2.3.-1', 'a.b.c.d', null, undefined].forEach(value => {
    assert.strictEqual(ipv4ToInt(value), null, String(value));
  });
});

check('按步长 1 展开完整范围', () => {
  const out = expandRange('192.168.82.1', '192.168.82.10', 1, 256);
  assert.ifError(out.error);
  assert.strictEqual(out.count, 10);
  assert.strictEqual(out.step, 1);
  assert.strictEqual(out.ips[0], '192.168.82.1');
  assert.strictEqual(out.ips[9], '192.168.82.10');
  assert.deepStrictEqual(out.ips.slice(0, 3), ['192.168.82.1', '192.168.82.2', '192.168.82.3']);
});

check('按步长 3 展开并落在终止地址之前', () => {
  const out = expandRange('10.0.0.10', '10.0.0.20', 3, 256);
  assert.ifError(out.error);
  assert.deepStrictEqual(out.ips, ['10.0.0.10', '10.0.0.13', '10.0.0.16', '10.0.0.19']);
});

check('单地址范围返回一个地址', () => {
  const out = expandRange('172.16.5.5', '172.16.5.5', 1, 256);
  assert.ifError(out.error);
  assert.deepStrictEqual(out.ips, ['172.16.5.5']);
});

check('步长被限制在 1-255', () => {
  assert.strictEqual(expandRange('10.0.0.1', '10.0.0.10', 0, 256).step, 1);
  assert.strictEqual(expandRange('10.0.0.1', '10.0.0.10', -5, 256).step, 1);
  assert.strictEqual(expandRange('10.0.0.1', '10.0.0.10', 'abc', 256).step, 1);
  assert.strictEqual(expandRange('10.0.0.1', '10.0.0.10', 999, 256).step, 255);
});

check('终止地址小于起始地址会报错', () => {
  const out = expandRange('10.0.0.20', '10.0.0.1', 1, 256);
  assert.ok(out.error && /终止/.test(out.error), out.error);
});

check('无效地址会给出中文错误', () => {
  assert.ok(/起始/.test(expandRange('bad', '10.0.0.2', 1, 256).error));
  assert.ok(/终止/.test(expandRange('10.0.0.1', 'bad', 1, 256).error));
});

check('超过上限时拒绝而不是截断', () => {
  const out = expandRange('10.0.0.1', '10.0.1.20', 1, 256);
  assert.ok(out.error && /256/.test(out.error), out.error);
  const exact = expandRange('10.0.0.1', '10.0.0.255', 1, 255);
  assert.ifError(exact.error);
  assert.strictEqual(exact.count, 255);
});

check('跨网段范围仍按整数连续展开', () => {
  const out = expandRange('192.168.0.254', '192.168.1.1', 1, 256);
  assert.ifError(out.error);
  assert.deepStrictEqual(out.ips, ['192.168.0.254', '192.168.0.255', '192.168.1.0', '192.168.1.1']);
});

console.log(failed ? 'RANGE_RESULTS failed=' + failed : 'RANGE_RESULTS failed=0');
process.exit(failed ? 1 : 0);
