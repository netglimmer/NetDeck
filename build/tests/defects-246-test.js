'use strict';
/* Regression coverage for the eight defects found during the 2.4.5 live
   verification on Windows Server 2019:
     1. MIB_TCP_STATE mapping (LISTEN shown as SYN_SENT)
     2. NTE context > 2^31 overflow ([int] cast)
     3. bind draft input not enabling "应用地址变更"
     4. runtime-added address mislabelled as primary
     5. Npcap reported OK although wpcap.dll fails to load
     6. IPv6 route prefix defaults to 255.255.255.0
     7. route family filter shows "IPv4+IPv6" under a single-family stack
     8. service bind helper text must follow the protocol stack
   The PowerShell part runs the real C# block from system.ps1 so the enum
   mapping is asserted against executing code, not a copy. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const PWSH = process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';
const psSource = fs.readFileSync(path.join(ROOT, 'desktop/ps/system.ps1'), 'utf8');
const appSource = fs.readFileSync(path.join(ROOT, 'js/app.js'), 'utf8');
const pagesSource = fs.readFileSync(path.join(ROOT, 'js/pages.js'), 'utf8');
const pages3Source = fs.readFileSync(path.join(ROOT, 'js/pages3.js'), 'utf8');
const backendPath = path.join(ROOT, 'desktop/real/backend.js');

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}

/* ---------------------------------------------------------------- PowerShell */
const start = psSource.indexOf("@'\n") + 3;
const end = psSource.indexOf("\n'@", start);
if (start < 3 || end < 0) throw new Error('cannot extract C# block from system.ps1');
const cs = psSource.slice(start, end);

const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${cs}
'@
$method = [IpopNative].GetMethod('TcpStateText', [System.Reflection.BindingFlags]'NonPublic,Static')
$states = @(1..12 | ForEach-Object { [string]$method.Invoke($null, @([uint32]$_)) })
$ctx = '{' + '"context": 3489660928' + '}' | ConvertFrom-Json
$wrap = [ordered]@{
  states = $states
  ctxRoundTrip = ([uint32]$ctx.context) -eq [uint32]3489660928
  ctxString = [string]([uint32]$ctx.context)
} | ConvertTo-Json -Compress
$wrap
`;
const psFile = path.join(os.tmpdir(), 'ipop-defects-' + process.pid + '.ps1');
fs.writeFileSync(psFile, '\ufeff' + psScript, 'utf8');
let psRaw = '';
try {
  psRaw = execFileSync(PWSH, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile], { encoding: 'utf8', timeout: 120000 });
} catch (err) {
  console.error('PowerShell failed:', err.stderr || err.message);
  process.exit(1);
}
let psData = null;
try { psData = JSON.parse(String(psRaw).trim()); } catch (err) { console.error('bad JSON:', psRaw); process.exit(1); }
try { fs.unlinkSync(psFile); } catch (e) { /* temp file */ }

const expectedStates = ['CLOSED', 'LISTENING', 'SYN_SENT', 'SYN_RCVD', 'ESTABLISHED',
  'FIN_WAIT1', 'FIN_WAIT2', 'CLOSE_WAIT', 'CLOSING', 'LAST_ACK', 'TIME_WAIT', 'DELETE_TCB'];
const states = Array.isArray(psData.states) ? psData.states : [];
record('TCP 状态按 MIB_TCP_STATE 映射（1..12）',
  states.join(',') === expectedStates.join(','), states.join(','));
record('LISTEN(2) 显示为 LISTENING 而不是 SYN_SENT', states[1] === 'LISTENING', states[1]);
record('ESTABLISHED 对应状态 5', states[4] === 'ESTABLISHED', states[4]);
record('TIME_WAIT 对应状态 11', states[10] === 'TIME_WAIT', states[10]);
record('大于 2^31 的 NTE context 经 JSON 往返不失真',
  psData.ctxRoundTrip === true && psData.ctxString === '3489660928', psData.ctxString);

/* ---------------------------------------------------------------- source guard */
record('Remove-Binding 以 uint32 接收 NTE 上下文',
  /function Remove-Binding\(\[string\]\$guid, \[int\]\$ifIndex, \[string\]\$ip, \[uint32\]\$context\)/.test(psSource));
record('removeBinding 路由不再把上下文收窄成 [int]',
  /Remove-Binding \$p\.guid \(\[int\]\$p\.ifIndex\) \$p\.ip \(\[uint32\]\$p\.context\)/.test(psSource));
record('新增地址走持久写入（New-NetIPAddress），不再用 AddIPAddress 临时地址',
  /function Add-PersistentIpv4/.test(psSource) &&
  /New-NetIPAddress -InterfaceIndex \$ifIndex -IPAddress \$ip -PrefixLength \$prefix/.test(psSource) &&
  /Add-PersistentIpv4 \(\[int\]\$p\.ifIndex\) \(\[string\]\$p\.ip\) \(\[string\]\$p\.mask\)/.test(psSource) &&
  /Add-PersistentIpv4 \(\[int\]\$ifIndex\) \$address \$mask/.test(psSource) &&
  !/\[IpopNative\]::AddAddress\(/.test(psSource));
record('主地址以注册表静态/DHCP 地址为准',
  /\$regPrimary/.test(psSource) && /EnableDHCP/.test(psSource) && /DhcpIPAddress/.test(psSource));
record('Npcap 检测基于真实加载（LoadLibraryExW）',
  /LoadLibraryExW\(path, IntPtr\.Zero, 0x8\)/.test(psSource) && /ProbeDll/.test(psSource));
record('系统快照输出 npcapError 说明加载失败原因',
  /npcapError = \$npcapError/.test(psSource) && /wpcap\.dll 已安装但加载失败/.test(psSource));
record('删除地址失败时按真实错误码描述，不再一律归因于权限',
  /\$deleteCode -eq 5\) \{\s*throw \('删除地址失败（需要管理员权限）/.test(psSource) &&
  /throw \('删除地址失败（DeleteIPAddress 错误码 ' \+ \$deleteCode \+ '）：' \+ \$text\)/.test(psSource) &&
  /throw \('删除地址失败：' \+ \$text\)/.test(psSource));

/* ---------------------------------------------------------------- backend */
const { Backend } = require(backendPath);
const backend = new Backend({ userData: path.join(os.tmpdir(), 'ipop-defect-backend'), psDir: path.join(ROOT, 'desktop/ps'), version: 'test' });
const snap = backend.normalizeSnapshot({
  adapters: [{
    id: 'eth1', guid: '{0000}', ifIndex: 13, short: 'Ethernet1', name: 'Ethernet1',
    ip: '20.20.20.5', mask: '255.255.255.0',
    ipv4: [
      { ip: '10.9.9.9', mask: '255.255.255.0', primary: false },
      { ip: '20.20.20.5', mask: '255.255.255.0', primary: true }
    ],
    ipv6List: [
      { ip: 'fe80::1', prefixLength: 64, primary: false },
      { ip: '14::2', prefixLength: 64, primary: true }
    ]
  }],
  bindings: [{
    ip: '10.9.9.9', mask: '255.255.255.0', prefixLength: 24, family: 4,
    adapterId: 'eth1', ifIndex: 13, primary: false
  }],
  routes: []
});
const row = snap.adapters[0];
record('运行时新增地址不再被标成主地址',
  row.ipv4.find(entry => entry.ip === '10.9.9.9').primary === false &&
  row.ipv4.find(entry => entry.ip === '20.20.20.5').primary === true,
  JSON.stringify(row.ipv4.map(entry => [entry.ip, entry.primary])));
record('IPv6 主地址取引擎标记而不是第一行',
  row.ipv6Primary === '14::2', row.ipv6Primary);
record('绑定行的主地址标记原样透传',
  snap.bindings[0].primary === false, String(snap.bindings[0].primary));

const fallback = backend.normalizeSnapshot({
  adapters: [{ id: 'eth2', ifIndex: 3, short: 'x', ipv4: [{ ip: '1.1.1.1', mask: '255.0.0.0' }, { ip: '2.2.2.2', mask: '255.0.0.0' }] }],
  bindings: [], routes: []
}).adapters[0];
record('引擎未标主地址时才回退到第一行',
  fallback.ipv4[0].primary === true && fallback.ipv4[1].primary === false,
  JSON.stringify(fallback.ipv4.map(entry => [entry.ip, entry.primary])));

record('能力位在 Npcap 加载失败时给出原因',
  /npcapError \|\| '未检测到 Npcap\/WinPcap/.test(fs.readFileSync(backendPath, 'utf8')));

/* ---------------------------------------------------------------- renderer */
record('草稿输入会即时刷新“应用地址变更”按钮',
  /function updateBindApplyButton\(\)/.test(appSource) &&
  /case 'bind-draft-ip':[\s\S]{0,220}updateBindApplyButton\(\);/.test(appSource));
record('仅 IPv6 时新增路由的前缀默认 64',
  /mask: stack === 'v6' \? '64' : '255\.255\.255\.0'/.test(appSource));
record('双栈下按目标地址自动切换掩码/前缀',
  /case 'route-dest':/.test(appSource) && /maskEl\.value = '64'/.test(appSource));
record('非双栈时不渲染路由地址族筛选',
  /stack === 'dual'[\s\S]{0,120}data-role="route-family"/.test(pagesSource) &&
  !/\(stack !== 'v6' \? '<option value="all"/.test(pagesSource));
record('单一协议栈下强制不按地址族过滤',
  /const familyFilter = stack === 'dual' \? state\.routeFamily : 'all';/.test(pagesSource) &&
  /matchF = !familyFilter/.test(pagesSource));
record('服务绑定帮助文案随协议栈变化',
  /仅 IPv6”：:: 监听所有 IPv6 网卡；IPv4 地址会被拒绝/.test(pages3Source) &&
  /仅 IPv4”：0\.0\.0\.0 监听所有 IPv4 网卡；IPv6 地址会被拒绝/.test(pages3Source) &&
  /0\.0\.0\.0 监听所有 IPv4 网卡，:: 监听所有 IPv6 网卡/.test(pages3Source));

console.log('\nDEFECTS_246_RESULTS total=' + total + ' failed=' + failed);
process.exit(failed ? 1 : 0);
