'use strict';
/* 路由表几何回归。转发表在 Windows 版本之间并不按 sizeof(MIB_IPFORWARDROW) 打包
   （Server 2019 把 52 字节结构按 56 字节行距排），所以删除只能逐个 4 字节偏移解出
   前五个字段，并把表自己返回的行指针交给 DeleteIpForwardEntry，绝不猜行尾布局。
   纯 PowerShell 的前缀换算用真实 pwsh 跑；依赖 iphlpapi 的分支在本机无法执行，
   这里钉住实现口径，字节级行为由 Windows 主机轮（app-verify.ps1 的路由段）验证。
   Usage: node route-geometry-test.js [path-to-system.ps1] */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = process.argv[2] || require('node:path').resolve(__dirname, '../../netdeck/desktop/ps/system.ps1');
const PWSH = process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 220)));
}

function between(text, startMarker, endMarker) {
  const from = text.indexOf(startMarker);
  if (from < 0) return '';
  const to = endMarker ? text.indexOf(endMarker, from) : -1;
  return text.slice(from, to > from ? to : text.length);
}

(async () => {
  if (!fs.existsSync(SCRIPT)) throw new Error('missing script ' + SCRIPT);
  const psText = fs.readFileSync(SCRIPT, 'utf8');

  /* 掩码→前缀换算是无网关直连路由回退链的输入，写错就会把 /24 加成 /0。 */
  const wanted = [
    ['0.0.0.0', 0], ['255.0.0.0', 8], ['255.255.0.0', 16], ['255.255.255.0', 24],
    ['255.255.255.128', 25], ['255.255.255.252', 30], ['255.255.255.255', 32]
  ];
  const bad = ['255.255.255', '256.0.0.0', '255.255.255.-1', 'not-a-mask', ''];
  const wrapper = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-geo-')), 'prefix.ps1');
  fs.writeFileSync(wrapper, [
    '$ErrorActionPreference = \'Stop\'',
    '. ' + JSON.stringify(SCRIPT),
    '$rows = @()',
    'foreach ($m in @(' + wanted.map(w => JSON.stringify(w[0])).concat(bad.map(b => JSON.stringify(b))).join(',') + ')) {',
    '  $rows += [ordered]@{ mask = $m; prefix = (Get-PrefixFromMask $m) }',
    '}',
    '[Console]::Out.Write(\'PREFIX_JSON=\' + ($rows | ConvertTo-Json -Compress))',
    ''
  ].join('\n'), 'utf8');
  const run = spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-File', wrapper],
    { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 180000 });
  const outText = String(run.stdout || '');
  const marker = 'PREFIX_JSON=';
  const jsonStart = outText.indexOf(marker);
  let rows = null;
  try { rows = JSON.parse(outText.slice(jsonStart + marker.length)); } catch (e) { /* 报告原始输出 */ }
  const rowList = rows === null ? [] : (Array.isArray(rows) ? rows : [rows]);
  const byMask = {};
  rowList.forEach(row => { byMask[String(row.mask)] = row.prefix; });
  record('引擎在纯 PowerShell 会话里可直接调用前缀换算',
    run.status === 0 && rowList.length === wanted.length + bad.length,
    'status=' + run.status + ' rows=' + rowList.length + ' out=' + outText.slice(0, 100).replace(/\s+/g, ' '));
  const prefixFails = wanted.filter(w => Number(byMask[w[0]]) !== w[1])
    .map(w => w[0] + '→' + byMask[w[0]]);
  record('常用掩码换算成正确的主前缀长度', prefixFails.length === 0, prefixFails.join(', ') || JSON.stringify(byMask));
  const badFails = bad.filter(m => Number(byMask[m]) !== 0).map(m => JSON.stringify(m) + '→' + byMask[m]);
  record('非法掩码换算返回 0 而不是抛异常', badFails.length === 0, badFails.join(', ') || 'all zero');

  /* 删除路径的几何口径。 */
  const deleteBody = between(psText, 'public static object DeleteRoute(', 'public static object[] Ping(');
  record('删除声明了接收表内行指针的 DeleteIpForwardEntry 重载',
    psText.includes('public static extern uint DeleteIpForwardEntry(IntPtr row)'),
    'IntPtr overload present');
  record('删除按 4 字节步进取表内行指针而非假定行距',
    deleteBody.includes('for (int off = 4; off + 40 <= filled; off += 4)') &&
    deleteBody.includes('DeleteIpForwardEntry(best)'),
    'scan + table-owned pointer');
  record('删除不再用结构体大小推行距',
    !/Marshal\.SizeOf/.test(deleteBody) && !/4 \+ i \*/.test(deleteBody),
    ['Marshal.SizeOf', '4 + i *'].filter(marker => deleteBody.includes(marker)).join(',') || 'none');
  record('删除比对目标、掩码、下一跳、接口和度量',
    deleteBody.includes('Marshal.ReadInt32(p, 4)') && deleteBody.includes('Marshal.ReadInt32(p, 12)') &&
    deleteBody.includes('Marshal.ReadInt32(p, 16)') && deleteBody.includes('Marshal.ReadInt32(p, 36)') &&
    deleteBody.includes('Marshal.ReadInt32(p, 36) != metric'),
    'dest/mask/nextHop/ifIndex/metric');
  record('链路上直连行按 type=3 认定，界面标签行也能删掉',
    deleteBody.includes('(uint)Marshal.ReadInt32(p, 20) == 3u') && psText.includes('在链路上'),
    'direct-route score present');
  record('通配网关在 ParseIp 之前判定',
    deleteBody.includes('string.IsNullOrEmpty(gateway) || gateway == "*"') &&
    deleteBody.includes('anyGateway ? 0u : ParseIp(gateway)'),
    'wildcard short-circuits parse');
  record('表读取失败或没有匹配行时如实回报',
    deleteBody.includes('{ "found", false }') &&
    /if \(-not \$result\.found\) \{ throw '未在系统路由表中找到匹配条目' \}/.test(psText),
    'found flag + honest error');

  /* 桥接入参的形状守卫：界面标签、乱码标签、空网关都不许进 ParseIp。 */
  const addBody = between(psText, "'addRoute' {", "'deleteRoute' {");
  const delHandler = between(psText, "'deleteRoute' {", "'scanSubnet' {");
  record('IPv4 网关只认点分四段，其余一律视为链路路由',
    addBody.includes("if ($gateway -notmatch '^\\d{1,3}(\\.\\d{1,3}){3}$') { $gateway = '0.0.0.0' }") &&
    delHandler.includes("if ($gateway -ne '*' -and $gateway -notmatch '^\\d{1,3}(\\.\\d{1,3}){3}$') { $gateway = '0.0.0.0' }"),
    'shape gate in both handlers');
  record('IPv6 下一跳只认带冒号的地址',
    (addBody.match(/if \(\$nextHop -notmatch ':'\) \{ \$nextHop = '::' \}/g) || []).length === 1 &&
    (delHandler.match(/if \(\$nextHop -notmatch ':'\) \{ \$nextHop = '::' \}/g) || []).length === 1,
    'one gate per handler');

  /* CreateIpForwardEntry 从 Win8 起对直连路由返回 160、对下一跳不可达的网关路由返回
     87，两条路径都要回退到 NetTCPIP/netsh；权限与重复则如实报错不回退。 */
  record('原生失败依次回退 New-NetRoute 与 netsh（网关与直连同样回退）',
    addBody.includes("-PolicyStore ActiveStore") && addBody.includes("via = 'New-NetRoute'") &&
    addBody.includes('netsh.exe interface ipv4 add route') && addBody.includes("via = 'netsh'"),
    'fallback chain present');
  record('权限/重复直接报错，其余原生失败无条件回退并沿用真实下一跳',
    addBody.includes("if ($rc -eq 5) {") && addBody.includes("if ($rc -eq 5010) {") &&
    !addBody.includes("-and $rc -ne 5)") && addBody.includes('-NextHop $gateway') &&
    addBody.includes("('nexthop=' + $gateway)"),
    'rc 5/5010 early-exit + gateway-agnostic fallback');
  record('全部机制失败时带上各自原因与可操作建议',
    addBody.includes('请改为填写网关') && addBody.includes('同一子网') &&
    /\$fallback \+= \('New-NetRoute: '/.test(addBody) && /\$fallback \+= \('netsh: '/.test(addBody),
    'reasons surfaced');
  record('添加成功回报实际使用的机制',
    addBody.includes("via = 'CreateIpForwardEntry'"),
    'via field reported to renderer');

  console.log('\nROUTE_GEOMETRY_RESULTS total=' + results.length + ' failed=' + results.filter(r => !r.ok).length);
  process.exit(results.some(r => !r.ok) ? 1 : 0);
})().catch(err => {
  console.error('route geometry test crashed:', err && (err.stack || err.message));
  process.exit(2);
});
