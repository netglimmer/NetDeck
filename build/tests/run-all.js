'use strict';
/* Cross-platform regression runner. Every test here runs with plain Node and
   no Windows-only dependency, so it can gate pull requests on any OS.

   Usage:
     node build/tests/run-all.js            # run everything below
     node build/tests/run-all.js services   # run tests whose name matches
     NETDECK_TEST_WINDOWS=1 node ...        # also run PowerShell/.NET tests */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const TESTS = [
  'ansi-test.js',
  'audit-fixes-test.js',
  'audit-256-test.js',
  'batch-ping-test.js',
  'bootstrap-cache-test.js',
  'bridge-trim-test.js',
  'client-loop-test.js',
  'css-cost-test.js',
  'defects-246-test.js',
  'dhcp-tftp-test.js',
  'http-share-test.js',
  'installer-test.js',
  'ip-stack-test.js',
  'ipv6-test.js',
  'lanim-services-test.js',
  'lanim-test.js',
  'lan-v2-foundation-test.js',
  'lan-v2-transfer-test.js',
  'mutation-routing-test.js',
  'nav-shell-test.js',
  'netbios-resolve-test.js',
  'netprobe-test.js',
  'ops-test.js',
  'pcap-analysis-test.js',
  'pcap-dissect-test.js',
  'ping-stream-test.js',
  'ports-window-test.js',
  'ps-counter-layout-test.js',
  'ps-wins-source-test.js',
  'range-test.js',
  'route-geometry-test.js',
  'scan-merge-test.js',
  'send-core-test.js',
  'send-variation-test.js',
  'smb-name-test.js',
  'snmp-test.js',
  'service-port-test.js',
  'services-test.js',
  'speedtest-ndst1-wire-test.js',
  'speedtest-test.js',
  'speedtest-worker-test.js',
  'targets-test.js',
  'tray-attention-test.js',
  'tcping-test.js',
  'telemetry-test.js',
  'terminal-hostkey-test.js',
  'terminal-ftp-test.js',
  'trace-test.js'
];
const WINDOWS_TESTS = ['ps-bridge-test.js', 'ps-ip-order-test.js'];
/* Renderer smoke needs a real Electron binary. It joins the default run when
   one is present; NETDECK_TEST_UI=1 forces it (and fails if Electron is
   missing), NETDECK_TEST_UI=0 skips it. */
const UI_TESTS = ['ui-smoke-test.js', 'client-loop-ui-test.js', 'http-share-ui-test.js', 'lanim-notify-ui-test.js', 'lanim-contacts-ui-test.js', 'lanim-collab-ui-test.js', 'ports-window-ui-test.js', 'nav-shell-ui-test.js', 'ops-ui-test.js', 'events-ui-test.js', 'speedtest-ui-test.js', 'focus-identity-ui-test.js'];
const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron']
  .filter(Boolean)
  .find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
const RUN_UI = process.env.NETDECK_TEST_UI === '1' || (process.env.NETDECK_TEST_UI !== '0' && !!ELECTRON);

/* NetBIOS 名称解析要占用 UDP/137 起应答器，而 1024 以下的端口在受限环境里
   （CI runner、非 root 用户）bind 直接 EACCES。这是环境权限问题，不是产品行为，
   跑不了就显式跳过并在日志里说明，别让回归假失败掩盖真正的问题。 */
const PRIVILEGED_TESTS = ['netbios-resolve-test.js'];
const CAN_BIND_PRIVILEGED = typeof process.getuid !== 'function' || process.getuid() === 0;

const filters = process.argv.slice(2).filter(Boolean);
const selected = (process.env.NETDECK_TEST_WINDOWS === '1' ? TESTS.concat(WINDOWS_TESTS) : TESTS)
  .concat(RUN_UI ? UI_TESTS : [])
  .filter(file => CAN_BIND_PRIVILEGED || !PRIVILEGED_TESTS.includes(file))
  .filter(file => !filters.length || filters.some(name => file.includes(name)));
if (!RUN_UI && !filters.some(name => name.includes('ui'))) {
  console.log('[skip] ui-smoke-test: no Electron binary (set NETDECK_TEST_UI=1 + IPOP_ELECTRON to require it)');
}
if (!CAN_BIND_PRIVILEGED) {
  console.log('[skip] netbios-resolve-test: UDP/137 需要特权端口（非 root 环境 bind 会 EACCES）');
}

if (!selected.length) {
  console.error('no tests matched: ' + filters.join(', '));
  process.exit(2);
}

let failed = 0;
const started = Date.now();
for (const file of selected) {
  const label = path.basename(file, '.js');
  process.stdout.write(`\n[test] ${label}\n`);
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env
  });
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (result.error) {
    failed++;
    console.error(`[fail] ${label}: ${result.error.message}`);
  } else if (result.status !== 0) {
    failed++;
    console.error(`[fail] ${label}: exit ${result.status} (${elapsed}s)`);
  } else {
    console.log(`[ok] ${label} (${elapsed}s)`);
  }
}

const elapsed = ((Date.now() - started) / 1000).toFixed(1);
if (failed) {
  console.error(`\nTEST_SUITE_FAILED ${failed}/${selected.length} in ${elapsed}s`);
  process.exit(1);
}
console.log(`\nTEST_SUITE_PASSED ${selected.length} tests in ${elapsed}s`);
