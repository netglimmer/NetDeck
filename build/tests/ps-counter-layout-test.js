'use strict';
/* Verifies the Windows-native interface counter plumbing without a Windows
   host: the C# structure must match the Windows SDK byte-for-byte, and both
   the snapshot and the telemetry path must prefer the IP Helper counters over
   the (sometimes empty) NetAdapter cmdlets. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PS1 = process.env.IPOP_PS1 || require('node:path').resolve(__dirname, '../../netdeck/desktop/ps/system.ps1');
const PWSH = process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';

let failed = 0;
function check(name, fn) {
  try { fn(); console.log('PASS ' + name); }
  catch (err) { failed += 1; console.log('FAIL ' + name + '  → ' + (err && err.message)); }
}

const source = fs.readFileSync(PS1, 'utf8');
const begin = source.indexOf("Add-Type -TypeDefinition @'");
const end = source.indexOf("\n'@", begin);
assert.ok(begin >= 0 && end > begin, '找不到 Add-Type C# 代码块');
const cs = source.slice(begin + "Add-Type -TypeDefinition @'".length, end);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-layout-'));
const csFile = path.join(temp, 'native.cs');
fs.writeFileSync(csFile, cs, 'utf8');

const probe = spawnSync(PWSH, ['-NoProfile', '-Command', `
  Add-Type -Path '${csFile}'
  $t = [IpopNative+MIB_IF_ROW2]
  $size = [System.Runtime.InteropServices.Marshal].GetMethod('SizeOf', [Type[]]@([Type]))
  @{
    size = [int]$size.Invoke($null, @($t))
    inOctets = [int][System.Runtime.InteropServices.Marshal]::OffsetOf($t, 'InOctets')
    outOctets = [int][System.Runtime.InteropServices.Marshal]::OffsetOf($t, 'OutOctets')
    method = [bool]([IpopNative].GetMethod('GetInterfaceCounters'))
  } | ConvertTo-Json -Compress
`], { encoding: 'utf8', timeout: 120000 });
fs.rmSync(temp, { recursive: true, force: true });

check('C# 计数器结构可被 PowerShell Add-Type 编译', () => {
  assert.strictEqual(probe.status, 0, (probe.stderr || probe.stdout || '').slice(0, 400));
  const info = JSON.parse(probe.stdout.trim());
  assert.strictEqual(info.size, 1352, 'MIB_IF_ROW2 应为 1352 字节');
  assert.strictEqual(info.inOctets, 1208, 'InOctets 偏移');
  assert.strictEqual(info.outOctets, 1280, 'OutOctets 偏移');
  assert.strictEqual(info.method, true, '缺少 GetInterfaceCounters');
});

check('快照与遥测都优先使用原生计数器', () => {
  const snapshot = source.slice(source.indexOf('function Get-AdapterSnapshot'), source.indexOf('function Get-BindingSnapshot'));
  assert.ok(snapshot.includes('$counterByIf = Get-InterfaceCounters'), '快照未接入原生计数器');
  assert.ok(/\$counterByIf\.ContainsKey\(\$counterKey\)/.test(snapshot), '快照未按 ifIndex 合并原生计数器');
  const telemetry = source.slice(source.indexOf('function Get-TelemetrySnapshot'), source.indexOf('function Set-AdapterMac'));
  assert.ok(telemetry.includes('$counterByIf = Get-InterfaceCounters'), '遥测未接入原生计数器');
  assert.ok(telemetry.includes("$source = 'iphlpapi'"), '遥测未标注计数器来源');
  assert.ok(telemetry.includes('Get-NetAdapterStatistics -ErrorAction Stop'), '缺少 NetAdapter 回退');
  assert.ok(/try \{[\s\S]*?Get-NetAdapterStatistics -ErrorAction Stop[\s\S]*?\} catch \{ \}/.test(telemetry), '回退应按网卡容错');
  assert.ok(!/Get-NetAdapterStatistics -ErrorAction (Stop|SilentlyContinue) \|/.test(telemetry), '回退不应整条管道一起失败');
});

check('原生计数器来自 GetIfTable2 且释放 MibTable', () => {
  assert.ok(/GetIfTable2\(out IntPtr table\)/.test(cs), '未声明 GetIfTable2');
  assert.ok(/FreeMibTable\(IntPtr table\)/.test(cs), '未声明 FreeMibTable');
  assert.ok(/finally[\s\S]*?FreeMibTable\(table\)/.test(cs), '未在 finally 中释放表');
  assert.ok(/item\["rxBytes"\] = row\.InOctets/.test(cs), '未读取 InOctets');
  assert.ok(/item\["txBytes"\] = row\.OutOctets/.test(cs), '未读取 OutOctets');
});

console.log('PS_COUNTER_LAYOUT_RESULTS failed=' + failed);
process.exitCode = failed ? 1 : 0;
