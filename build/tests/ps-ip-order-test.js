'use strict';
/* Verifies the IPv4 byte-order helpers in system.ps1 against a real .NET
   runtime. Win32 IPAddr APIs (IcmpSendEcho, SendARP, AddIPAddress, route rows)
   use network byte order; a reversed value silently sends probes to the wrong
   host and produced the "100% loss while cmd ping works" bug. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const PWSH = process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';
const source = fs.readFileSync(path.join(ROOT, 'desktop/ps/system.ps1'), 'utf8');
const start = source.indexOf("@'\n") + 3;
const end = source.indexOf("\n'@", start);
if (start < 3 || end < 0) throw new Error('cannot extract C# block from system.ps1');
const cs = source.slice(start, end);

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}

const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${cs}
'@
$ip = '192.168.82.126'
[ordered]@{
  native = [IpopNative]::ParseIp($ip)
  nativeFormat = [IpopNative]::FormatIp([IpopNative]::ParseIp($ip))
  host = [IpopNative]::ParseIpHost($ip)
  hostFormat = [IpopNative]::FormatIpHost([IpopNative]::ParseIpHost($ip))
  next = [IpopNative]::FormatIpHost([IpopNative]::ParseIpHost($ip) + 1)
  nextMask = [IpopNative]::FormatIp([IpopNative]::ParseIp('255.255.255.0'))
  low = [IpopNative]::ParseIp('0.0.0.1')
} | ConvertTo-Json -Compress
`;
const file = path.join(os.tmpdir(), 'ipop-ip-order-' + process.pid + '.ps1');
fs.writeFileSync(file, '\ufeff' + script, 'utf8');
let raw = '';
try {
  raw = execFileSync(PWSH, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 120000 });
} catch (err) {
  console.error('PowerShell failed:', err.stderr || err.message);
  process.exit(1);
}
let data = null;
try { data = JSON.parse(String(raw).trim()); } catch (err) { console.error('bad JSON:', raw); process.exit(1); }

record('Win32 IPAddr 采用网络字节序', Number(data.native) === parseInt('7E52A8C0', 16), String(data.native));
record('网络序格式化可还原地址', data.nativeFormat === '192.168.82.126', data.nativeFormat);
record('主机序算术单独保留', Number(data.host) === parseInt('C0A8527E', 16), String(data.host));
record('主机序格式化可还原地址', data.hostFormat === '192.168.82.126', data.hostFormat);
record('网段算术从 .126 正确进到 .127', data.next === '192.168.82.127', data.next);
record('子网掩码字节序往返正确', data.nextMask === '255.255.255.0', String(data.nextMask));
record('低地址不被反转', Number(data.low) === 16777216, String(data.low));

try { fs.unlinkSync(file); } catch (e) {}
console.log('\nIP_ORDER_RESULTS total=' + total + ' failed=' + failed);
process.exit(failed ? 1 : 0);
