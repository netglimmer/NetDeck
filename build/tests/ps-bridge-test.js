/* Verifies the Node <-> PowerShell bridge protocol against a real PowerShell
   process (pwsh on this Linux host; the same script is loaded by
   powershell.exe on Windows). Catches syntax errors, Add-Type failures,
   JSON framing and UTF-8 round trips — none of which node --check can see. */
'use strict';

const fs = require('fs');
const { WindowsSystem } = require('../../netdeck/desktop/real/system-win');

let failed = 0;
const record = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
  if (!ok) failed += 1;
};

(async () => {
  const sys = new WindowsSystem({ log: message => console.log('[bridge] ' + message) });
  sys.powershellPath = () => process.env.IPOP_PWSH || '/tmp/pwsh/pwsh';
  if (process.env.IPOP_PS1) sys.script = process.env.IPOP_PS1;
  console.log('script: ' + sys.script);

  /* Windows-only writes cannot execute on this Linux host. At least pin the
     bridge surface so a renamed/missing handler is caught before packaging. */
  const psText = fs.readFileSync(sys.script, 'utf8');
  const handlers = ['applyConfig', 'interface', 'serial.list', 'addBindings', 'removeBinding', 'addRoute', 'deleteRoute', 'idle-trim'];
  record('PS 桥接声明单事务写入与增量读取方法',
    handlers.every(name => psText.includes("'" + name + "'")),
    handlers.filter(name => !psText.includes("'" + name + "'")).join(',') || 'all');
  const configKinds = ['static', 'dhcp', 'dns', 'wins', 'metric', 'netbios', 'suffix', 'restore'];
  const configBody = psText.slice(psText.indexOf('function Invoke-ConfigOp'), psText.indexOf("'applyConfig' {"));
  record('单事务覆盖全部接口配置项',
    configBody.length > 0 && configKinds.every(kind => configBody.includes("'" + kind + "' {")),
    configKinds.filter(kind => !configBody.includes("'" + kind + "' {")).join(',') || 'all');
  record('接口配置写入不再有逐项方法',
    !/'setStaticAddresses'|'setDhcp'|'setWins'|'setNetbios'|'setDns'|'setMetric'|'setDnsSuffix'/.test(psText),
    ['setStaticAddresses', 'setDhcp', 'setWins', 'setNetbios', 'setDns', 'setMetric', 'setDnsSuffix']
      .filter(name => psText.includes("'" + name + "'")).join(',') || 'none');
  record('COM 枚举常驻描述缓存',
    psText.includes('$script:serialDesc') && psText.includes('$script:serialSignature') && psText.includes('$script:serialRetrySeconds'),
    'serial cache present');
  const snapshotFields = ['gateways', 'dnsServers', 'dnsAuto', 'winsServers', 'netbiosValue', 'dnsSuffix', 'metric'];
  record('PS 快照返回网关/解析/高级字段',
    snapshotFields.every(name => psText.includes(name + ' =') || psText.includes(name + '=')),
    snapshotFields.filter(name => !(psText.includes(name + ' =') || psText.includes(name + '='))).join(',') || 'all');

  try {
    const snap = await sys.request('snapshot');
    record('snapshot 请求得到 JSON 应答', !!snap && typeof snap === 'object', 'keys=' + Object.keys(snap || {}).join(','));
    record('snapshot 含适配器数组', Array.isArray(snap.adapters), 'adapters=' + (snap.adapters || []).length);
    record('snapshot 含 system 段', !!(snap.system && typeof snap.system === 'object'), JSON.stringify(snap.system));
    record('system.platform 为 win32 协议值', snap.system && snap.system.platform === 'win32', String(snap.system && snap.system.platform));
    record('PowerShell 版本可读', !!(snap.system && /^\d+\.\d+/.test(String(snap.system.powerShell))), String(snap.system && snap.system.powerShell));
  } catch (err) {
    record('snapshot 请求得到 JSON 应答', false, err.message);
  }

  /* 单事务写入与增量读取的协议面。真实的 CIM/NetIP 调用只在 Windows 上发生，
     这里能验证的是：一次请求返回逐项结果、必需项失败才整体报错、
     未知项类型不会静默被忽略。 */
  const bogusRequired = await sys.request('applyConfig',
    { ifIndex: 1, ops: [{ kind: 'bogus', required: true }] }).then(() => null, err => err.message);
  record('单事务必需项失败时按原始中文错误上报',
    /未知配置操作/.test(String(bogusRequired)), String(bogusRequired));

  const partial = await sys.request('applyConfig',
    { ifIndex: 1, ops: [{ kind: 'bogus' }] });
  record('单事务非必需项失败仍逐项回报',
    Array.isArray(partial && partial.results) && partial.results.length === 1 &&
    partial.results[0].ok === false && /未知配置操作/.test(String(partial.results[0].error)),
    JSON.stringify(partial));
  record('单事务随写回只回读受影响接口',
    partial && ('adapter' in partial) && (partial.adapter === null || !!partial.adapter.ifIndex),
    JSON.stringify(partial && partial.adapter));
  /* 静态写入会让系统重绑接口并冲掉 AddIPAddress 绑上去的运行期地址，界面只有拿到
     这三个字段才能既补回登记、又如实告诉用户哪条没补回来。 */
  record('单事务回报运行期地址守卫字段',
    partial && ('restoredBindings' in partial) && ('reboundContexts' in partial) && ('bindingNote' in partial),
    'restored=' + JSON.stringify(partial && partial.restoredBindings) +
    ' rebound=' + JSON.stringify(partial && partial.reboundContexts) +
    ' note=' + JSON.stringify(partial && partial.bindingNote));
  record('运行期地址守卫只认手工绑定的地址',
    /SuffixOrigin -eq 'Dhcp'/.test(psText) && /Protect-RuntimeBindings/.test(psText),
    'dhcp origin filtered + guarded restore present');
  record('主地址在绑定新地址后不跟着换人',
    /PrimaryHint/.test(psText),
    'sticky primary address per interface guid');
  record('查询本机地址时回落到本机身份',
    /Get-LocalIpSet/.test(psText) && /Get-LocalHostIdentity/.test(psText),
    'local address short-circuits empty netbios answer');
  record('静态写入合并重复地址后再提交',
    /\$seen\.ContainsKey\(\$ip\)/.test(psText) && /duplicates = \$duplicates/.test(psText) &&
    /\$masks \+= \(\[string\]\$entry\.mask\)\.Trim\(\)/.test(psText),
    'EnableStatic pairs ip/mask by position, so dedup skips both arrays');

  const single = await sys.request('interface', { ifIndex: 99999 });
  record('增量读取不存在的接口返回空值而非报错', single === null, JSON.stringify(single));

  const serialFirst = await sys.request('serial.list', { force: false });
  const serialSecond = await sys.request('serial.list', { force: false });
  const serialForced = await sys.request('serial.list', { force: true });
  /* 空集合在 PowerShell 里序列化成 null（0 个输出元素），界面按空列表处理。 */
  const serialRows = value => (Array.isArray(value) ? value : value === null ? [] : [value]);
  record('COM 枚举应答为列表且实时来源可用',
    serialFirst === null || Array.isArray(serialFirst) || !!serialForced.name,
    JSON.stringify({ first: serialFirst, forced: serialForced }));
  record('COM 枚举每一行都有端口名',
    serialRows(serialForced).every(row => typeof row.name === 'string' && 'description' in row),
    JSON.stringify(serialRows(serialForced)));
  record('COM 枚举在 PnP 不可用时仍稳定应答',
    JSON.stringify(serialFirst) === JSON.stringify(serialSecond) &&
    JSON.stringify(serialSecond) === JSON.stringify(serialForced),
    JSON.stringify({ first: serialFirst, second: serialSecond, forced: serialForced }));

  /* 主机名解析：一次批量 NetBIOS 节点状态查询 + 有界反向 DNS。真实局网上能否
     命中取决于对端是否启用 NetBIOS，这里能验证的是协议面：一行一地址、重复地址
     各自成行、总耗时由预算封顶而不是随地址数线性增长。报文字节级的正确性由
     netbios-resolve-test.js 用真实的 RFC 1002 应答器守住。 */
  record('主机名解析不再有逐台子进程',
    psText.includes('[IpopNative]::ResolveHosts') && psText.includes('NodeStatusQuery') &&
    !/&\s*nbtstat|nbtstat\s+-A/.test(psText),
    'batch resolver present');
  record('名字表按 RDLENGTH 定位并按事务 ID 收包',
    psText.includes('FindNodeTable') && psText.includes('0x0021') &&
    psText.includes('issued.TryGetValue') && psText.includes('SIO_UDP_CONNRESET'),
    'RDLENGTH anchor + tx filter');

  const probeIps = ['127.0.0.1', '192.0.2.1', '192.0.2.2', '127.0.0.1'];
  const probeStart = Date.now();
  const probeRows = await sys.request('resolveHosts', { ips: probeIps, netbios: true, budgetMs: 600 }, { timeout: 20000 });
  const probeElapsed = Date.now() - probeStart;
  const probeList = probeRows === null ? [] : (Array.isArray(probeRows) ? probeRows : [probeRows]);
  record('名称解析按请求顺序逐行回报',
    probeList.length === probeIps.length && probeList.every((row, i) => row.ip === probeIps[i] &&
      typeof row.host === 'string' && 'group' in row && 'user' in row),
    JSON.stringify(probeList));
  record('名称解析总耗时由预算封顶而非按台数累加',
    probeElapsed < 8000, probeElapsed + 'ms / 4 台');
  record('重复地址每一行都拿到同一份解析结果',
    probeList.length === 4 && probeList[0].host === probeList[3].host,
    JSON.stringify([probeList[0] && probeList[0].host, probeList[3] && probeList[3].host]));
  const emptyHosts = await sys.request('resolveHosts', { ips: [], budgetMs: 200 });
  record('空地址列表不报错（PowerShell 空集合序列化为 null）',
    emptyHosts === null || (Array.isArray(emptyHosts) && emptyHosts.length === 0), JSON.stringify(emptyHosts));
  const notIp = await sys.request('resolveHosts', { ips: ['not-an-ip', 'fe80::1'], budgetMs: 200 });
  const notIpRows = notIp === null ? [] : (Array.isArray(notIp) ? notIp : [notIp]);
  record('非法与非 IPv4 地址返回空名称而不是异常',
    notIpRows.length === 2 && notIpRows.every(row => row.host === ''), JSON.stringify(notIpRows));

  /* 修复④：空闲工作集回收。Windows 上 SetProcessWorkingSetSize 真会裁页；在
     Linux/pwsh 上 kernel32 的 P/Invoke 只可能抛 DllNotFoundException，所以这里能
     锁住的契约是“命令在、永不抛错、永远回报裁剪前后的字节数”——桥接绝不能因为
     一次省内存的尝试而失联。真正的“物理页确实还回去了”由 Windows 实机复验核对。 */
  const guard = new WindowsSystem({ log: () => { } });
  record('桥接未启动时空闲回收是空操作', (await guard.trim()) === null, 'no proc → null');
  const written = [];
  guard.proc = { pid: 4, stdin: { writable: true, write: line => written.push(line) } };
  guard.pending.set(1, { resolve: () => { }, reject: () => { }, timer: null });
  record('有在途请求时空闲回收让路，一条命令都不发',
    (await guard.trim()) === null && written.length === 0, JSON.stringify(written));
  guard.pending.clear();
  guard.disposed = true;
  record('桥接已关闭时空闲回收让路，一条命令都不发',
    (await guard.trim()) === null && written.length === 0, JSON.stringify(written));

  const trimReply = await sys.request('idle-trim');
  record('空闲回收回报裁剪前后工作集而不是异常',
    !!trimReply && typeof trimReply.ok === 'boolean' &&
    Number(trimReply.beforeBytes) > 0 && Number(trimReply.afterBytes) >= 0,
    JSON.stringify(trimReply));

  const unknown = await sys.request('no-such-method').then(() => null, err => err.message);
  record('未知命令返回中文错误而非崩溃', /未知命令/.test(String(unknown)), String(unknown));

  const preflight = sys.describe();
  record('describe() 暴露桥接诊断', !!(preflight.powershell && preflight.script), JSON.stringify({ ps: preflight.powershell, running: preflight.running }));

  sys.close();
  const after = await sys.request('snapshot').then(() => null, err => err.message);
  record('关闭后拒绝新请求', /已关闭/.test(String(after)), String(after));

  console.log((failed ? 'BRIDGE_RESULTS failed=' + failed : 'BRIDGE_RESULTS failed=0'));
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('bridge test crashed:', err && err.stack || err);
  process.exit(1);
});
