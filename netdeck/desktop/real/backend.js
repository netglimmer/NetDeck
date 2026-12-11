'use strict';

/* Real backend orchestrator. Every network value exposed to the renderer is
   read from the operating system or produced by an actual socket / capture
   handle. There is deliberately no simulated fallback: when a Windows-only
   mechanism is unavailable the caller receives a precise error and the UI can
   show an honest offline/limited state. */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const { Store } = require('./store');
const { WindowsSystem } = require('./system-win');
const { LinuxSystem } = require('./system-linux');
const { ServiceManager } = require('./services');
const { MappingManager } = require('./mappings');
const { TerminalManager } = require('./terminal');
const { CaptureManager } = require('./capture-manager');
const { Sender } = require('./sender');
const { PortScanner } = require('./ports');
const { expandRange, ipv4ToInt } = require('./range');
const { expandTargets } = require('./targets');
const { BatchPingRunner, pingOnce, normalizeSource } = require('./batch-ping');
const { TcpingRunner, emptyStats: emptyTcpingStats, normalizePort: normalizeTcpingPort, validTarget: validTcpingTarget, parseTargets: parseTcpingTargets } = require('./tcping');
const { vendorForMac, ouiInfo } = require('./oui');
const { bytes, rate, bitRate, relativeTime, clock, formatMac } = require('./format');
const { LanIM } = require('./lan-im');
const { SpeedTestWorkerClient } = require('./speedtest-worker-client');
const { SecretVault } = require('./secret-vault');
const { resolveMany: resolveSmbNames } = require('./smb-name');
const { TraceRunner } = require('./trace');
const { SnmpClient, TrapReceiver, PRESETS, presetInfo, mergeTable, enrichRow, usmProtocolInfo } = require('./snmp');
const mib = require('./mib');
const { probeHttp, probeDns } = require('./netprobe');
const pcapAnalysis = require('./pcap-analysis');
const { OpsStore, EventCenter, SessionService } = require('./ops');
const { DiagnosisRunner } = require('./diagnosis');

const IS_WINDOWS = process.platform === 'win32';
const TRAFFIC_POINTS = 60;
const SLOW_POINTS = 60;
const PROTO_POINTS = 60;

/* ------------------------------------------------------------ 流量采样口径
   参照 TrafficMonitor（zhongyang219/TrafficMonitor）的实现：
   网卡的 InOctets/OutOctets 本身就是“自开机以来”的累计计数器，所以
     累计流量 = 原始计数器（复位时结转）
     速率     = 相邻两帧之差 ÷ 实测间隔
   下面两个边界是速率可信度的前提：间隔过短说明是同一帧被重复消费，
   间隔过长（切后台、唤醒、桥接卡顿）会把几分钟的流量当成一秒的速率，
   这两种帧一律作废，只更新计数器锚点，不产出速率。 */
const MIN_SAMPLE_INTERVAL = 0.25;
const MAX_SAMPLE_INTERVAL = 10;
/* 开机时刻两次观测相差多少仍算同一次开机。CIM 的 LastBootUpTime 精确到秒，
   留 10 秒只是为容忍读取抖动，绝不能再像旧版那样按 5 分钟分桶。 */
const BOOT_TOLERANCE_MS = 10000;
/* GetTickCount64 在一次开机内严格递增，回退即意味着系统重启过。留 2 秒余量。 */
const TICK_REGRESSION_MS = 2000;
/* 网卡热插拔会让计数器行短暂消失；保留其账本 30 分钟，避免短暂消失后
   “手动清零”的偏移被当作新接口丢掉。超过则回收，防止账本无限增长。 */
const STREAM_TTL_MS = 30 * 60000;
const LEDGER_STORE_KEY = 'trafficLedger';
const COUNTER_GROUPS = ['ip', 'tcp', 'udp', 'ip6', 'tcp6', 'udp6', 'icmp', 'icmp6'];
/* 枚举类请求的常驻缓存。端口表与 COM 口都是“看一眼就够、变了才值得再问”的数据：
   写操作会作废相关缓存，界面的手动刷新带 force 直接穿透缓存。 */
const PORTS_CACHE_MS = 2000;
const SERIAL_CACHE_MS = 15000;
/* 写入之后在后台合并一次全量快照的防抖窗口。按钮不再等它，但路由、绑定、邻居
   这些没直接问过的段落仍要向系统核对，避免缓存长期偏离现实。 */
const RECONCILE_DELAY_MS = 1200;
/* 桥接空闲裁剪的延后窗口。桥接是 FIFO 的：一次约 1 秒的快照期间排进来的遥测请求，
   要等快照回复之后才被应答，所以“快照刚结束”恰恰是 pending 几乎必然非空的时刻，
   当场动手只会被守卫挡掉。等过一个遥测周期再裁，没裁成也按这个间隔续期。 */
const BRIDGE_TRIM_DELAY_MS = 1500;
const BRIDGE_TRIM_RETRY_MS = 3000;
const BRIDGE_TRIM_MAX_TRIES = 5;

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}
/* 0 表示不限次数（用户手动停止）；其余仍按 1..10000 截断。 */
function normalizePingCount(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n === 0) return 0;
  return Math.max(1, Math.min(10000, n));
}
const IP_STATUS_TEXT = {
  0: '成功', 11001: '缓冲区不足', 11002: '目标网络不可达', 11003: '目标主机不可达',
  11004: '协议不可达', 11005: '端口不可达', 11006: '资源不足', 11007: '选项错误',
  11008: '硬件错误', 11009: '报文过大', 11010: '请求超时', 11011: '请求无效',
  11012: '路由错误', 11013: '传输中 TTL 过期', 11014: '重组时 TTL 过期',
  11015: '参数错误', 11016: '源端抑制', 11017: '选项过大', 11018: '目标地址无效',
  11050: '常规故障'
};
/* .NET Ping（IPv6）返回的是 IPStatus 枚举值，数值与 IcmpSendEcho 的
   IP_STATUS 并不完全一致，单独映射，避免把 TimedOut(11043) 当成“硬件错误”。 */
const IP_STATUS6_TEXT = {
  '-1': '未知错误', 0: '成功',
  11002: '目标网络不可达', 11003: '目标主机不可达', 11004: '协议不可达', 11005: '端口不可达',
  11006: '需要分片', 11007: '源路由失败', 11008: '目标网络未知', 11009: '目标主机未知',
  11010: '源主机隔离', 11011: '网络不可达', 11012: '主机不可达', 11013: '源路由隔离',
  11014: 'TTL 过期', 11015: 'TTL 重组超时', 11016: '参数错误', 11017: '源端抑制',
  11018: '目标地址无效', 11039: '目标不可达', 11040: '超时', 11041: '请求无效',
  11042: '路由错误', 11043: '请求超时'
};
function emptyPingStats() {
  return {
    sent: 0, received: 0, failed: 0, loss: 0,
    consecutiveFails: 0, maxConsecutiveFails: 0, maxFailureMs: 0, failSince: 0,
    lastStatus: '—', address: '', lastOkAt: 0, lastFailAt: 0
  };
}
function pingStatusText(family, status, ok) {
  if (ok) return '成功';
  const text = family === 6 ? IP_STATUS6_TEXT : IP_STATUS_TEXT;
  const key = Number(status);
  return text[key] || (Number.isFinite(key) && key > 0 ? '状态 ' + key : '无响应');
}
function ipv4(value) {
  const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every(n => n >= 0 && n <= 255) ? parts : null;
}
/* Windows 会为链路本地地址带上作用域后缀（fe80::1%12），net.isIP 不认这种
   写法。以前这里直接过滤，导致“仅链路本地 IPv6”的机器在源地址里一个 v6
   候选都没有。保留 %zone 原样返回，ping.exe -S 能直接使用。 */
function splitIpv6Zone(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text) return null;
  const cut = text.indexOf('%');
  if (cut < 0) return { base: text, zone: '' };
  const zone = text.slice(cut);
  if (!/^%\d{1,10}$/.test(zone)) return null;
  return { base: text.slice(0, cut), zone };
}
function ipv6(value) {
  const parts = splitIpv6Zone(value);
  if (!parts) return null;
  return net.isIP(parts.base) === 6 ? parts.base + parts.zone : null;
}
function ipFamily(value) {
  const parts = splitIpv6Zone(value);
  if (!parts) return 0;
  if (ipv4(parts.base)) return 4;
  const family = net.isIP(parts.base);
  return family === 4 || family === 6 ? family : 0;
}
function endpointText(host, port) {
  const text = String(host == null ? '' : host).trim();
  return (ipFamily(text) === 6 ? '[' + text + ']' : text) + ':' + port;
}
/* 协议栈作用域：只决定本工具显示与允许操作哪一族地址，不会去启停系统网卡上的
   IPv6 协议组件（那是需要管理员权限的系统写入，且会影响本机其它程序）。 */
const IP_STACKS = ['v4', 'v6', 'dual'];
/* 探测结果表格的每页条数，必须与渲染层 pages3.js 的同名常量一致，
   否则界面选中的档位会在保存后被引擎判成非法值。 */
const PROBE_PAGE_SIZES = [10, 20, 50, 100, 200];
const STACK_LABELS = { v4: '仅 IPv4', v6: '仅 IPv6', dual: 'IPv4+IPv6' };
function stackFamilies(stack) {
  return stack === 'v6' ? [6] : stack === 'dual' ? [4, 6] : [4];
}
function cleanStack(value) {
  const text = String(value == null ? '' : value).trim();
  return IP_STACKS.includes(text) ? text : 'v4';
}
function addressFamilyOf(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  const host = text.split('%')[0];
  if (ipv4(host)) return 4;
  if (net.isIP(host) === 6) return 6;
  return 0;
}
/* 端点写法可能是 "1.2.3.4:80"、"[::]:80"、"*:*" 或裸地址，取地址部分再判族。 */
function endpointFamily(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return 0;
  if (text[0] === '[') return addressFamilyOf(text.slice(0, text.indexOf(']') + 1));
  /* 先整串判族：裸 IPv6（如 2001:db8::1、::1）末段也是数字，按 lastIndexOf(':')
     拆端口会把尾段当端口而误判为 0 族，绕过协议栈守卫。 */
  const whole = addressFamilyOf(text);
  if (whole) return whole;
  const cut = text.lastIndexOf(':');
  if (cut <= 0) return 0;
  return addressFamilyOf(text.slice(0, cut));
}
function maskToPrefix(mask) {
  const parts = ipv4(mask);
  if (!parts) throw new Error('子网掩码格式无效');
  const value = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const inverted = (~value) >>> 0;
  if ((inverted & (inverted + 1)) !== 0) throw new Error('子网掩码必须是连续的 1');
  let prefix = 0;
  let n = value;
  while (n) { prefix += n & 1; n >>>= 1; }
  return prefix;
}
function prefixToMask(prefix) {
  const n = Number(prefix);
  if (!Number.isInteger(n) || n < 0 || n > 32) {
    throw new Error('IPv4 前缀长度必须是 0 到 32 之间的整数');
  }
  const value = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}
function packetRate(value) {
  let n = Number(value) || 0;
  if (n < 1000) return (Math.round(n * 10) / 10) + '/s';
  n /= 1000;
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' K/s';
}
/* 字节/秒 → Mbps（十进制），引擎内部唯一的单位换算入口。界面只格式化一次，
   引擎不再提前把速率量化成 0.1 Mbps，否则曲线高度与读数会对不上。 */
function mbps(bps) {
  const n = Number(bps);
  return Number.isFinite(n) && n > 0 ? n * 8 / 1e6 : 0;
}
function deltaText(value, isBytes) {
  const n = Math.max(0, Number(value) || 0);
  return (isBytes ? bytes(n) : n.toLocaleString('en-US'));
}
function pad2(n) { return String(n).padStart(2, '0'); }
function stamp(ms) {
  const d = new Date(ms || Date.now());
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function dateStamp(ms) {
  const d = new Date(ms || Date.now());
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}
/* 界面与活动日志里的绝对时间，按本地时区格式化；
   渲染层显示“起算时间”用的是同一口径，避免两边读数不一致。 */
function dateTimeText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '未知';
  const d = new Date(n);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function normalizeMac(value) {
  const clean = String(value == null ? '' : value).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return clean.length === 12 ? clean.match(/../g).join('-') : '';
}
function scanMac(value) { return String(value == null ? '' : value).replace(/-/g, ':').toUpperCase(); }
function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\0/g, '').trim().slice(0, max);
}
/* 接口快照行的唯一规范化入口。整份快照与“写入后只回读受影响接口”的增量视图共用
   这段逻辑，两条路径的字段口径不可能分叉。 */
function normalizeAdapterRow(a, index) {
  const id = cleanText(a.id || a.guid || ('adapter-' + index), 80);
  const ipv4Rows = (Array.isArray(a.ipv4) ? a.ipv4 : []).map(entry => ({
    ip: cleanText(entry.ip, 40),
    mask: cleanText(entry.mask, 40),
    prefixLength: clamp(entry.prefixLength, 0, 32),
    kind: cleanText(entry.kind || '静态', 16),
    primary: Boolean(entry.primary),
    skipAsSource: Boolean(entry.skipAsSource)
  }));
  /* 引擎没标主地址时才退回第一行；不能无条件把第 0 行算作主地址，
     否则运行时新增的地址（会被 GetAdaptersInfo 排在最前）会被误标。 */
  if (ipv4Rows.length && !ipv4Rows.some(row => row.primary)) ipv4Rows[0].primary = true;
  const ipv6Rows = (Array.isArray(a.ipv6List) ? a.ipv6List : []).map(entry => ({
    ip: cleanText(entry.ip, 60),
    mask: cleanText(entry.mask || ('/' + clamp(entry.prefixLength, 0, 128)), 60),
    prefixLength: clamp(entry.prefixLength, 0, 128),
    kind: cleanText(entry.kind || '静态', 16),
    primary: Boolean(entry.primary),
    scope: cleanText(entry.scope || '', 20),
    temporary: Boolean(entry.temporary),
    skipAsSource: Boolean(entry.skipAsSource)
  })).filter(entry => ipv6(entry.ip));
  if (ipv6Rows.length && !ipv6Rows.some(row => row.primary)) ipv6Rows[0].primary = true;
  const dnsFallback = String(a.dns || '').split(/[,\s]+/).filter(v => ipFamily(v));
  const dnsServers = (Array.isArray(a.dnsServers) ? a.dnsServers : dnsFallback)
    .map(v => cleanText(v, 60)).filter(v => ipFamily(v));
  const winsServers = (Array.isArray(a.winsServers) ? a.winsServers : [])
    .map(v => cleanText(v, 40)).filter(v => ipv4(v)).slice(0, 2);
  const gateways = (Array.isArray(a.gateways) ? a.gateways : [])
    .map(g => ({
      gateway: cleanText(g && g.gateway, 40),
      metric: clamp(g && g.metric, 0, 9999)
    }))
    .filter(g => ipv4(g.gateway));
  if (!gateways.length && ipv4(a.gateway)) gateways.push({ gateway: String(a.gateway).trim(), metric: 0 });
  const ipv6Gateways = (Array.isArray(a.ipv6Gateways) ? a.ipv6Gateways : [])
    .map(g => ({
      gateway: cleanText(g && g.gateway, 60),
      metric: clamp(g && g.metric, 0, 9999)
    }))
    .filter(g => ipv6(g.gateway));
  const ipv6Dns = dnsServers.filter(v => ipv6(v));
  return {
    id,
    guid: String(a.guid || '').replace(/[{}]/g, '').toUpperCase(),
    ifIndex: Number(a.ifIndex) || 0,
    short: cleanText(a.short || a.name || id, 80),
    name: cleanText(a.name || a.short || id, 160),
    type: cleanText(a.type || '以太网', 24),
    ip: cleanText(a.ip || '—', 40),
    mask: cleanText(a.mask || '—', 40),
    gateway: cleanText(a.gateway || '—', 40),
    gateways,
    dns: cleanText(a.dns || '—', 160),
    dnsServers,
    dnsAuto: a.dnsAuto == null ? dnsServers.length === 0 : Boolean(a.dnsAuto),
    winsServers,
    winsAuto: Boolean(a.winsAuto),
    netbios: cleanText(a.netbios || '默认（跟随 DHCP）', 24),
    netbiosValue: clamp(a.netbiosValue, 0, 2),
    dnsSuffix: cleanText(a.dnsSuffix, 120),
    metric: clamp(a.metric, 0, 9999),
    mac: normalizeMac(a.mac) || String(a.mac || '—'),
    originalMac: normalizeMac(a.originalMac) || normalizeMac(a.mac) || String(a.originalMac || '—'),
    ipv6: cleanText(a.ipv6 || (ipv6Rows[0] && ipv6Rows[0].ip) || '—', 80),
    ipv6List: ipv6Rows,
    ipv6Primary: (ipv6Rows.find(row => row.primary) || ipv6Rows[0] || {}).ip || '—',
    ipv6Gateway: cleanText(a.ipv6Gateway || (ipv6Gateways[0] && ipv6Gateways[0].gateway) || '—', 80),
    ipv6Gateways,
    ipv6Dns,
    ipv6DnsAuto: a.ipv6DnsAuto == null ? ipv6Dns.length === 0 : Boolean(a.ipv6DnsAuto),
    dhcp: Boolean(a.dhcp),
    dhcpServer: cleanText(a.dhcpServer || '—', 40),
    speed: cleanText(a.speed || '—', 40),
    mtu: Number(a.mtu) || 1500,
    state: a.state === 'up' ? 'up' : 'down',
    rxBytes: Number(a.rxBytes) || 0,
    txBytes: Number(a.txBytes) || 0,
    ipv4: ipv4Rows
  };
}

/* 桥接耗时的分位数：样本按升序取第 frac 位的观测值（取样法，不插值）。
   诊断页要的是“平时多慢、最差多慢”，平均值会被少数极慢请求稀释掉。 */
function percentile(values, frac) {
  if (!values.length) return 0;
  const index = Math.min(values.length - 1, Math.max(0, Math.ceil(frac * values.length) - 1));
  return values[index];
}

/* 桥接的绑定表本来就是从各接口地址行推出来的，所以写入后拿到单个接口的新视图时，
   用同一规则重算该接口的绑定，界面地址列表才不会停在旧值上。主地址也必须按桥接
   的口径重选（IPv4 取第一个不作 SkipAsSource 的地址，IPv6 取第一个非链路本地、
   非临时、非回环的地址），界面视图里“第一行也算主地址”的补标不能直接搬进绑定表，
   否则链路本地地址会被当成删除需要确认的主地址。 */
function bindingRowsFor(adapter) {
  const rows = [];
  const push = (entry, family, primary) => rows.push({
    id: String(adapter.id),
    ip: entry.ip,
    mask: entry.mask,
    prefixLength: entry.prefixLength,
    family,
    adapterId: String(adapter.id),
    ifIndex: adapter.ifIndex,
    kind: entry.kind,
    active: true,
    primary
  });
  const v4 = Array.isArray(adapter.ipv4) ? adapter.ipv4 : [];
  const primary4 = v4.find(entry => entry.primary && !entry.skipAsSource) || v4.find(entry => entry.primary) || v4[0] || null;
  for (const entry of v4) push(entry, 4, Boolean(primary4) && entry.ip === primary4.ip);
  const v6 = Array.isArray(adapter.ipv6List) ? adapter.ipv6List : [];
  const global6 = row => !/^fe80:/i.test(row.ip) && !row.temporary && row.ip !== '::1';
  const primary6 = v6.find(row => row.primary && global6(row)) || v6.find(row => row.primary) || v6[0] || null;
  for (const entry of v6) push(entry, 6, Boolean(primary6) && entry.ip === primary6.ip);
  return rows;
}

class Backend extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.userData = opts.userData || path.join(os.homedir(), '.netdeck');
    this.psDir = opts.psDir || path.join(__dirname, '..', 'ps');
    this.dialogs = opts.dialogs || {};
    this.version = opts.version || '2.1.0';
    this.electronVersion = opts.electronVersion || '';
    this.onSettingsChanged = typeof opts.onSettingsChanged === 'function' ? opts.onSettingsChanged : null;
    this.logger = typeof opts.logger === 'function' ? opts.logger : null;

    fs.mkdirSync(this.userData, { recursive: true });
    if (IS_WINDOWS && !fs.existsSync(this.psDir)) {
      this.logger && this.logger('Missing PowerShell bridge directory: ' + this.psDir);
    }

    this.store = new Store(this.userData, {
      onError: message => {
        this.logger && this.logger('[store] ' + message);
        const ok = message.indexOf('正常') >= 0;
        this.recordActivityOnce(ok ? 'check' : 'alert', ok ? 'ok' : 'warn',
          ok ? message : '配置持久化异常：' + message + '（本机设置可能无法保留）');
      }
    });
    this.vault = new SecretVault({ dir: this.userData, safeStorage: opts.safeStorage || null });
    this.system = IS_WINDOWS ? new WindowsSystem({ psDir: this.psDir, log: this.logger || undefined }) : new LinuxSystem();

    const opsError = message => this.logger && this.logger('[ops] ' + message);
    this.opsEvents = new OpsStore(this.userData, 'ops-events.json', { maxItems: 2000, maxAgeMs: 90 * 86400000, onError: opsError });
    this.opsSessions = new OpsStore(this.userData, 'ops-sessions.json', { maxItems: 500, onError: opsError });
    this.opsEventRules = new OpsStore(this.userData, 'ops-event-rules.json', { maxItems: 1, onError: opsError });
    this.eventCenter = new EventCenter({
      store: this.opsEvents,
      rulesStore: this.opsEventRules,
      emit: event => this.emitEvent('ops.event', { event })
    });
    this.sessionService = new SessionService({ store: this.opsSessions });
    this.diagnosisRuns = new Map();

    this.services = new ServiceManager({
      dataDir: this.userData,
      store: this.store,
      logDir: path.join(this.userData, 'logs'),
      portLookup: (port, bind, udp) => this.lookupPortOwner(port, bind, udp)
    });
    this.mappings = new MappingManager({
      store: this.store,
      logger: entry => this.logger && this.logger('[mapping] ' + entry.text)
    });
    this.terminal = new TerminalManager({
      store: this.store,
      dataDir: this.userData,
      psDir: this.psDir
    });
    this.capture = new CaptureManager({
      store: this.store,
      dataDir: this.userData,
      psDir: this.psDir,
      getSnapshot: () => this.captureSnapshot(),
      logger: (level, message) => this.logger && this.logger('[capture/' + level + '] ' + message)
    });
    this.sender = new Sender({
      store: this.store,
      psDir: this.psDir,
      captureManager: this.capture,
      getSnapshot: () => this.captureSnapshot(),
      logger: (level, message) => this.logger && this.logger('[send/' + level + '] ' + message)
    });
    this.scanner = new PortScanner();
    /* SMB/NTLM 名称探测只在真实 Windows 引擎上启用；测试里可以置空以保持
       离线确定性。 */
    this.smbResolver = IS_WINDOWS ? resolveSmbNames : null;
    this.lanIM = new LanIM({
      dataDir: this.userData,
      getStack: () => this.ipStack(),
      readClipboard: () => {
        const { clipboard } = require('electron');
        return clipboard.readText();
      },
      writeClipboard: async text => {
        const { clipboard } = require('electron');
        await clipboard.writeText(String(text || ''));
      }
    });
    this.speedTest = new SpeedTestWorkerClient({
      dataDir: this.userData,
      getStack: () => this.ipStack(),
      /* iperf3 式 Retr 列：取系统级 TCP 重传计数（RetransSegs）的窗口增量。
         复用遥测已缓存的计数器，避免每个统计节拍在 Windows 上额外拉起 PowerShell；
         取不到时返回 null，界面显示 “-”。 */
      getRetransSegs: () => {
        const c = this.lastCounters || (this.base && this.base.counters);
        const tcp = c && c.tcp;
        return tcp && Number.isFinite(tcp.retransSegs) ? tcp.retransSegs : null;
      },
      logger: message => this.logger && this.logger('[speedtest] ' + message)
    });
    /* 路径诊断与 SNMP 都是按需创建的轻量对象：未打开对应页面时不产生任何
       定时器、套接字或子进程。 */
    this.trace = new TraceRunner({
      psDir: this.psDir,
      isWindows: IS_WINDOWS,
      logger: message => this.logger && this.logger(message)
    });
    this.snmp = new SnmpClient({ logger: message => this.logger && this.logger(message) });
    this.traps = new TrapReceiver();

    this.base = null;
    this.baseError = '';
    this.lastRefreshAt = 0;
    this.startedAt = Date.now();
    this.telemetryError = '';
    this.telemetrySource = '';
    this.isWindows = IS_WINDOWS;
    this.ticker = null;
    this.telemetryBusy = false;
    /* 窗口最小化或收进托盘时暂停采样：桌面工具不应在后台持续轮询网卡计数器。 */
    this.telemetryPaused = false;
    this.lastTelemetry = null;
    this.rateByIf = new Map();
    this.lastCounters = null;
    /* 累计流量账本（见文件头的采样口径说明）。bootAt 是本次开机的起算时刻，
       tickMs 是桥接给出的“开机以来毫秒数”，用于识别系统重启。 */
    this.bootAt = 0;
    this.bootSource = '';
    this.ledger = this.loadLedger();
    this.ledgerDirty = false;
    /* 时钟步进只记一次说明，避免每次采样都刷日志。 */
    this.clockStepLogged = false;
    this.bootAt = this.ledger.bootAt || 0;
    this.bootSource = this.ledger.bootSource || '';
    this.lastSampleSeconds = 0;
    this.aggregateRate = { rxBps: 0, txBps: 0, valid: false };
    /* 统计页速率的实测锚点：上一次真正记账（emitRates）的时刻与那时的累计值。 */
    this.counterSampleAt = 0;
    this.prevTotals = null;
    this.lastLedgerWrite = 0;
    this.counterRows = [];
    this.protocolStats = [];
    this.protoTraffic = { labels: [], tcp: [], udp: [], icmp: [] };
    this.traffic = { labels: [], rx: [], tx: [], labels2: [], rx2: [], tx2: [] };
    this.slowTraffic = { labels: [], rx: [], tx: [] };
    this.trafficByAdapter = new Map();
    this.macResults = [];
    this.macScan = { active: false, start: '', end: '', progress: 0, error: '', startedAt: 0, total: 0, found: 0 };
    this.pingResults = [];
    this.pingJob = null;
    this.pingGeneration = 0;
    this.pingResolving = false;
    this.pingState = { running: false, stopping: false, stopped: false, target: '', source: '', error: '', startedAt: 0, finishedAt: 0, sent: 0, received: 0, count: 0, stats: emptyPingStats() };
    this.batchJob = null;
    this.batchState = { running: false, stopping: false, stopped: false, error: '', startedAt: 0, finishedAt: 0, total: 0, done: 0, sent: 0, received: 0, count: 0 };
    this.batchRows = [];
    this.tcpingJob = null;
    this.tcpingRows = [];
    this.tcpingGeneration = 0;
    this.tcpingResolving = false;
    this.tcpingState = { running: false, stopping: false, stopped: false, target: '', port: 0, source: '', error: '', startedAt: 0, finishedAt: 0, sent: 0, received: 0, failed: 0, loss: 0, count: 0, stats: emptyTcpingStats() };
    this.scan = { active: false, host: '', range: '', progress: 0, error: '', scanned: 0, total: 0, open: 0, results: [], startedAt: 0, finishedAt: 0 };
    this.disposed = false;
    this.telemetryClock = null;
    this.snapshotInFlight = null;
    /* 桥接空闲工作集回收（修复④）：触发节流与已回收量，见 trimBridgeWhenIdle。 */
    this.snapshotsSinceTrim = 0;
    this.bridgeTrims = 0;
    this.lastTrimMB = 0;
    this.trimPending = false;
    this.trimTimer = null;
    this.trimTries = 0;
    this.startTask = null;
    this.liveSnapshotAt = 0;
    this.cachedAt = 0;
    /* 桥接计时与枚举缓存计数：诊断页据此回答“慢在桥接还是慢在界面”，
       也让“同样的枚举第二次没有再问桥接”这类结论可以被核对，而不是靠感觉。 */
    this.bridgeTimings = new Map();
    this.bridgeRequests = 0;
    this.cacheEntries = new Map();
    this.cacheHits = 0;
    this.reconcileTimer = null;
    this.cacheFile = path.join(this.userData, 'snapshot-cache.json');
    this.loadSnapshotCache();

    this.wireEvents();
  }

  /* The previous real read is kept on disk so the window can paint actual
     interface/route data immediately after launch. It is never presented as a
     live sample: publicSnapshot() marks it cached and the engine stays in the
     "starting" state until the first fresh snapshot arrives. */
  loadSnapshotCache() {
    try {
      const cached = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!cached || cached.version !== 1 || !cached.raw) return;
      if (cached.runtime !== (IS_WINDOWS ? 'win32' : 'linux')) return;
      const at = Number(cached.at) || 0;
      if (!at || at > Date.now() + 60000 || Date.now() - at > 30 * 86400000) return;
      const base = this.normalizeSnapshot(cached.raw);
      if (!base.adapters.length) return;
      this.base = base;
      this.cachedAt = at;
      this.logger && this.logger('[bridge] loaded snapshot cache from ' + new Date(at).toISOString());
    } catch {
      // A missing or corrupt cache only costs startup time, never correctness.
    }
  }

  saveSnapshotCache(raw) {
    try {
      const payload = {
        version: 1,
        runtime: IS_WINDOWS ? 'win32' : 'linux',
        at: Date.now(),
        raw: {
          time: raw.time,
          adapters: raw.adapters || [],
          bindings: raw.bindings || [],
          routes: raw.routes || [],
          neighbors: raw.neighbors || [],
          ports: (raw.ports || []).slice(0, 2000),
          counters: raw.counters || null,
          system: raw.system || null
        }
      };
      const tmp = this.cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch {
      // Best effort only.
    }
  }

  /* ---------------------------------------------------------- lifecycle */
  async start() {
    if (this.startTask) return this.startTask;
    /* 只把首次真实快照放进 startTask；服务与端口映射的自启在快照完成后
       后台执行，不能拖住窗口首屏或 bootstrap。 */
    this.startTask = (async () => {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await this.refreshSnapshot();
          this.baseError = '';
          break;
        } catch (err) {
          if (attempt < 2 && IS_WINDOWS) {
            this.logger && this.logger('[bridge] snapshot attempt 1 failed: ' + (err && err.message));
            await new Promise(resolve => setTimeout(resolve, 900));
            continue;
          }
          this.baseError = err.message || String(err);
          this.recordActivity('alert', 'warn', '系统桥接不可用：' + this.baseError);
          this.emitEvent('engine.state', { engine: this.engineInfo() });
        }
      }
      /* 1 秒采样：与 TrafficMonitor 默认刷新周期一致，速率读数更贴近瞬时值，
         同时仍在桥接单次读取（原生 GetIfTable2 + iphlpapi 统计）的开销预算内。 */
      this.ticker = setInterval(() => this.tickTelemetry(), 1000);
      if (this.ticker.unref) this.ticker.unref();
      this.tickTelemetry().catch(() => { });
      return this.publicSnapshot();
    })();
    this.startTask.then(() => this.startAuto()).catch(() => this.startAuto());
    return this.startTask;
  }

  /* First render: cached data (if any) is returned immediately and a fresh
     snapshot is requested in the background. Without a cache the first real
     read is awaited once, so the window never shows invented values. */
  async bootstrap() {
    if (!this.base) {
      if (this.startTask) {
        await this.startTask.catch(() => { });
      } else {
        await this.refreshSnapshot().catch(err => {
          this.baseError = err.message || String(err);
          this.emitEvent('engine.state', { engine: this.engineInfo() });
        });
      }
    } else {
      this.refreshSnapshot().catch(err => {
        this.baseError = err.message || String(err);
        this.emitEvent('engine.state', { engine: this.engineInfo() });
      });
    }
    return this.publicSnapshot();
  }

  /* Services and mappings are independent of the UI; start them in the
     background once the machine snapshot is available. */
  startAuto() {
    if (this.autoTasksStarted) return;
    this.autoTasksStarted = true;
    if (this.lanIM.getConfig().autoStart !== false) {
      this.lanIM.start(false).then(result => {
        if (!result.ok) this.logger && this.logger('[lanim] auto start failed: ' + result.error);
      }).catch(err => {
        this.logger && this.logger('[lanim] auto start failed: ' + err.message);
      });
    }
    this.services.startAuto().catch(err => {
      this.logger && this.logger('[services] auto start failed: ' + err.message);
    });
    this.mappings.startEnabled().then(failures => {
      for (const failure of failures || []) {
        this.recordActivity('alert', 'warn', '端口映射“' + failure.name + '”启动失败：' + failure.message);
      }
    }).catch(err => {
      this.logger && this.logger('[mappings] auto start failed: ' + err.message);
    });
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = null; }
    if (this.trimTimer) { clearTimeout(this.trimTimer); this.trimTimer = null; }
    this.scanner.cancel();
    this.pingGeneration++;
    this.tcpingGeneration++;
    this.pingResolving = false;
    this.tcpingResolving = false;
    if (this.pingJob) { this.pingJob.cancelled = true; if (this.pingJob.cancelWait) this.pingJob.cancelWait(); this.pingJob = null; }
    if (this.batchJob) { this.batchJob.stop(); this.batchJob = null; }
    if (this.tcpingJob) { this.tcpingJob.stop(); this.tcpingJob = null; }
    for (const runner of this.diagnosisRuns.values()) runner.stop();
    this.diagnosisRuns.clear();
    await this.capture.dispose().catch(() => { });
    this.sender.dispose();
    await this.terminal.closeAll().catch(() => { });
    await this.services.close().catch(() => { });
    await this.mappings.close().catch(() => { });
    await this.lanIM.stop(false).catch(() => { });
    await this.speedTest.dispose().catch(() => { });
    try { this.trace.dispose(); } catch { }
    try { this.traps.forceClose(); } catch { }
    try { this.system.close(); } catch { }
    /* 账本里有未落盘的偏移/结转就先写出去：退出前没落盘的话，重启应用后
       “手动清零”和复位结转会丢，累计值会莫名变大。 */
    let persistenceError = null;
    try { if (this.ledgerDirty) this.persistLedger(); } catch (err) { persistenceError = err; }
    try { this.store.save(); } catch (err) { persistenceError = persistenceError || err; }
    if (persistenceError) throw persistenceError;
  }

  /* 退出兜底：dispose 超时或进程即将强制结束时调用，所有子资源同步关闭。 */
  forceClose() {
    try { this.scanner.cancel(); } catch { }
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = null; }
    if (this.trimTimer) { clearTimeout(this.trimTimer); this.trimTimer = null; }
    try { if (this.capture && this.capture.killNow) this.capture.killNow(); } catch { }
    try { if (this.sender) this.sender.dispose(); } catch { }
    try { if (this.terminal && this.terminal.killNow) this.terminal.killNow(); } catch { }
    try { if (this.services && this.services.forceClose) this.services.forceClose(); } catch { }
    try { if (this.mappings && this.mappings.forceClose) this.mappings.forceClose(); } catch { }
    try { if (this.lanIM) this.lanIM.stop(false); } catch { }
    try { if (this.speedTest) this.speedTest.forceClose(); } catch { }
    try { if (this.trace) this.trace.dispose(); } catch { }
    try { if (this.traps) this.traps.forceClose(); } catch { }
    try { for (const runner of this.diagnosisRuns.values()) runner.stop(); this.diagnosisRuns.clear(); } catch { }
    try { if (this.system) this.system.close(); } catch { }
    try { if (this.ledgerDirty) this.persistLedger(); } catch { }
    try { this.store.save(); } catch { }
  }

  wireEvents() {
    this.services.on('state', services => {
      this.emitEvent('services.state', { services: this.servicesPublic(), summary: this.servicesSummary() });
    });
    this.services.on('log', entry => this.emitEvent('service.log', entry));

    this.mappings.on('state', mappings => this.emitEvent('mapping.state', { mappings }));
    this.mappings.on('log', entry => this.emitEvent('mapping.log', entry));

    this.terminal.on('state', session => this.emitEvent('terminal.state', { session }));
    this.terminal.on('hostkey', payload => this.emitEvent('terminal.hostkey', payload));
    this.terminal.on('line', payload => this.emitEvent('terminal.line', payload));
    this.terminal.on('log', entry => this.emitEvent('terminal.log', entry));

    this.capture.on('state', state => this.emitEvent('capture.state', { capture: state }));
    this.capture.on('packets', data => this.emitEvent('capture.packets', data));
    this.capture.on('log', entry => this.emitEvent('capture.log', entry));

    this.sender.on('state', state => this.emitEvent('send.state', { send: state }));
    this.sender.on('progress', data => this.emitEvent('send.progress', { send: data }));
    this.sender.on('log', entry => this.emitEvent('send.log', entry));

    this.services.on('log', entry => {
      if (entry.level === 'err') return;
      if (entry.level !== 'ok' && entry.level !== 'warn') return;
      if (/启动|停止|已启动|已停止/.test(entry.text)) {
        this.emitEvent('activity.changed', { activity: this.activityPublic() });
      }
    });

    this.scanner.on('started', data => {
      this.scan.active = true;
      this.scan.host = data.host;
      this.scan.range = this.scan.range || '';
      this.scan.progress = 0;
      this.scan.total = data.total;
      this.scan.scanned = 0;
      this.scan.open = 0;
      this.scan.results = [];
      this.scan.error = '';
      this.scan.startedAt = Date.now();
      this.scan.finishedAt = 0;
      this.emitEvent('scan.state', { scan: this.publicScan() });
    });
    this.scanner.on('progress', data => {
      this.scan.progress = data.progress;
      this.scan.scanned = data.scanned;
      this.scan.open = data.open;
      this.emitEvent('scan.progress', { scan: this.publicScan() });
    });
    this.scanner.on('open', row => {
      this.scan.results.push(row);
      this.scan.open = this.scan.results.length;
      this.emitEvent('scan.open', { scan: this.publicScan(), row });
    });
    this.scanner.on('finished', data => {
      this.scan.active = false;
      this.scan.progress = 100;
      this.scan.scanned = data.total;
      this.scan.open = data.open;
      this.scan.finishedAt = Date.now();
      this.scan.cancelled = Boolean(data.cancelled);
      this.emitEvent('scan.state', { scan: this.publicScan() });
    });

    this.lanIM.on('state', state => {
      this.emitEvent('lanim.state', state);
      this.emitEvent('services.state', { services: this.servicesPublic(), summary: this.servicesSummary() });
    });
    this.lanIM.on('contact', data => this.emitEvent('lanim.contact', data));
    this.lanIM.on('message', msg => this.emitEvent('lanim.message', msg));
    this.lanIM.on('groups-changed', data => this.emitEvent('lanim.groups-changed', data));
    this.lanIM.on('group-message', msg => this.emitEvent('lanim.group-message', msg));
    this.lanIM.on('endpoints-changed', data => this.emitEvent('lanim.endpoints-changed', data));
    this.lanIM.on('clipboard-state', data => this.emitEvent('lanim.clipboard-state', data));
    this.lanIM.on('clipboard-request', data => this.emitEvent('lanim.clipboard-request', data));
    this.lanIM.on('file-request', req => this.emitEvent('lanim.file-request', req));
    this.lanIM.on('file-progress', prog => this.emitEvent('lanim.file-progress', prog));
    this.lanIM.on('file-complete', info => this.emitEvent('lanim.file-complete', info));
    this.lanIM.on('file-error', err => this.emitEvent('lanim.file-error', err));
    this.lanIM.on('file-rejected', info => this.emitEvent('lanim.file-rejected', info));
    this.lanIM.on('transfer-state', info => this.emitEvent('lanim.transfer-state', info));
    this.lanIM.on('config', cfg => this.emitEvent('lanim.config', cfg));
    this.lanIM.on('scan', scan => this.emitEvent('lanim.scan', scan));
    this.lanIM.on('security', info => this.emitEvent('lanim.security', info));
    this.lanIM.on('notice', info => this.emitEvent('lanim.notice', info));

    this.speedTest.on('state', state => this.emitEvent('speedtest.state', state));
    this.speedTest.on('config', config => this.emitEvent('speedtest.config', config));
    this.speedTest.on('tick', tick => this.emitEvent('speedtest.tick', tick));
    this.speedTest.on('done', report => this.emitEvent('speedtest.done', report));
    this.speedTest.on('peer-report', report => this.emitEvent('speedtest.peer-report', report));

    this.trace.on('state', state => this.emitEvent('trace.state', { trace: state }));
    this.traps.on('state', state => this.emitEvent('snmp.trapState', { traps: state }));
    this.traps.on('trap', entry => this.emitEvent('snmp.trap', { trap: entry }));
    this.traps.on('log', entry => this.emitEvent('snmp.log', entry));
  }

  emitEvent(type, data) {
    const payload = data || {};
    const time = new Date().toISOString();
    this.emit('event', { type, data: payload, time });
    if (this.eventCenter && type !== 'ops.event' && type !== 'ops.session') {
      try { this.eventCenter.observe(type, payload, time); } catch { }
    }
  }

  /* ------------------------------------------------------- 协议栈作用域 */
  ipStack() {
    return cleanStack((this.store.get('settings', {}) || {}).ipStack);
  }
  familyAllowed(family) {
    return stackFamilies(this.ipStack()).includes(family);
  }
  /* 无法判族的内容（主机名、*、空）不由这里拦截：它们要么由系统解析，要么
     根本不绑定具体地址族。 */
  addressAllowed(value) {
    const family = addressFamilyOf(value);
    return !family || this.familyAllowed(family);
  }
  requireStack(values, what) {
    const bad = [].concat(values === undefined ? [] : values)
      .find(value => !this.addressAllowed(value));
    if (bad === undefined) return;
    throw new Error(what + '使用了 ' + (addressFamilyOf(bad) === 6 ? 'IPv6' : 'IPv4') + ' 地址 ' + bad +
      '，当前协议栈为' + STACK_LABELS[this.ipStack()] + '。如需该地址族，请在 设置 → 常规 → 协议栈 中修改。');
  }
  requireEndpointStack(values, what) {
    const bad = [].concat(values === undefined ? [] : values)
      .find(value => { const family = endpointFamily(value); return family && !this.familyAllowed(family); });
    if (bad === undefined) return;
    throw new Error(what + '涉及 ' + (endpointFamily(bad) === 6 ? 'IPv6' : 'IPv4') + ' 端点 ' + bad +
      '，当前协议栈为' + STACK_LABELS[this.ipStack()] + '。如需该地址族，请在 设置 → 常规 → 协议栈 中修改。');
  }

  /* 只隐藏"这一族的数据"，不删行：网卡本身与它的速率/状态与地址族无关，
     仅 IPv4 时把 IPv6 字段收成空，仅 IPv6 时反之。 */
  stackAdapter(adapter) {
    const stack = this.ipStack();
    if (stack === 'dual') return adapter;
    const v6 = stack === 'v6';
    const dnsServers = (adapter.dnsServers || []).filter(value => this.familyAllowed(addressFamilyOf(value)));
    const next = {
      ...adapter,
      dnsServers,
      dns: dnsServers.length ? dnsServers.join(', ') : '—',
      dnsAuto: adapter.dnsAuto === null || adapter.dnsAuto === undefined ? dnsServers.length === 0 : adapter.dnsAuto
    };
    if (v6) {
      next.ip = '—';
      next.mask = '—';
      next.gateway = '—';
      next.gateways = [];
      next.ipv4 = [];
      next.winsServers = [];
      next.winsAuto = false;
      next.dhcpServer = '—';
    } else {
      next.ipv6 = '—';
      next.ipv6List = [];
      next.ipv6Primary = '—';
      next.ipv6Gateway = '—';
      next.ipv6Gateways = [];
      next.ipv6Dns = [];
      next.ipv6DnsAuto = false;
    }
    return next;
  }
  /* 有的功能天生只处理一族地址（网段扫描用 ARP/ICMPv4，报文发送构造 IPv4 帧）：
     作用域不含该族时明确拒绝，而不是让用户以为功能坏了。 */
  requireFamily(family, what, why) {
    if (this.familyAllowed(family)) return;
    throw new Error(what + '只支持 ' + (family === 4 ? 'IPv4' : 'IPv6') + '（' + why + '），当前协议栈为' +
      STACK_LABELS[this.ipStack()] + '。请在 设置 → 常规 → 协议栈 中选择包含该族的方式。');
  }
  requireServiceStack(id) {
    const config = this.services.getConfig(id) || {};
    this.requireStack([config.bind, config.target], '服务地址');
  }
  stackRows(rows, familyOf) {
    if (this.ipStack() === 'dual') return rows;
    return (rows || []).filter(row => {
      const family = familyOf(row);
      return !family || this.familyAllowed(family);
    });
  }
  counterGroupAllowed(name) {
    return this.familyAllowed(/6$/.test(String(name)) ? 6 : 4);
  }

  /* 扫描/Ping/批量探测的结果列表不按作用域裁剪：它们是"上一次真实运行"的记录，
     裁剪会让行数与"发现 N 台""共 M 个目标"这类汇总自相矛盾。作用域在发起新运行
     时通过 requireStack / requireFamily 拒绝另一族的目标，历史结果原样保留。 */

  /* ------------------------------------------------------------- system */
  capabilities() {
    const base = this.base || {};
    const sys = base.system || {};
    const admin = Boolean(sys.admin);
    const npcap = Boolean(sys.npcap);
    const npcapError = String(sys.npcapError || '');
    return {
      platform: process.platform,
      windows: IS_WINDOWS,
      linuxDev: !IS_WINDOWS,
      admin,
      npcap,
      mutations: IS_WINDOWS && admin,
      routing: IS_WINDOWS && admin,
      macSpoof: IS_WINDOWS && admin,
      capture: IS_WINDOWS && npcap,
      captureReason: !IS_WINDOWS ? '实时抓包需要 Windows + Npcap。'
        : !npcap ? (npcapError || '未检测到 Npcap/WinPcap。')
        : !admin ? '抓包通常需要管理员权限。' : '',
      send: IS_WINDOWS && npcap,
      serial: IS_WINDOWS,
      fileCapture: true,
      forwarding: true,
      services: true,
      ssh: true,
      telnet: true,
      ftp: true,
      /* 协议栈作用域：渲染层据此判断哪一族的输入框、列表行与工具可用，并把不可用
         的原因写出来，而不是静默隐藏控件。 */
      ipStack: this.ipStack(),
      ipStackLabel: STACK_LABELS[this.ipStack()],
      ipStackV4: this.familyAllowed(4),
      ipStackV6: this.familyAllowed(6)
    };
  }

  engineInfo() {
    const status = this.baseError ? 'offline' : (this.liveSnapshotAt ? 'online' : 'starting');
    return {
      ok: !this.baseError,
      status,
      cached: status === 'starting' && !!this.cachedAt,
      error: this.baseError,
      platform: process.platform,
      isWindows: IS_WINDOWS,
      real: true,
      version: this.version,
      electron: this.electronVersion,
      node: process.versions.node,
      startedAt: this.startedAt,
      lastRefresh: this.lastRefreshAt || null,
      lastTelemetryError: this.telemetryError || null,
      telemetrySource: this.telemetrySource || null,
      /* 远程排障用：起算时刻与它的来源、以及最近一次被接受的采样窗口。 */
      bootAt: this.bootAt ? new Date(this.bootAt).toISOString() : null,
      bootSource: this.bootSource || null,
      sampleSeconds: Number(this.aggregateRate && this.aggregateRate.seconds) || 0,
      counterStreams: Object.keys(this.ledger.streams || {}).length,
      bridgeRequests: this.bridgeRequests,
      bridgeCacheHits: this.cacheHits,
      /* 协议栈作用域也上诊断：界面与排障时能确认"看不到 IPv6"是作用域设置，不是采集失败。 */
      ipStack: this.ipStack(),
      ipStackLabel: STACK_LABELS[this.ipStack()],
      /* 厂商表随包离线分发；条目数为 0 说明 oui-data.txt 没被一起拷过来，
         界面会整列显示“未收录”，这个字段让排障时能一眼看出是文件缺失。 */
      oui: ouiInfo()
    };
  }

  captureSnapshot() {
    return { adapters: this.decoratedAdapters() };
  }

  /* 发给渲染层的快照事件：所有地址类列表都走"公开视图"，协议栈作用域在这一层生效，
     桥接读到的原始数据始终完整保留在 this.base 里。 */
  snapshotEventPayload() {
    return {
      adapters: this.decoratedAdapters(),
      bindings: this.bindingsPublic(),
      routes: this.routesPublic(),
      neighbors: this.neighborsPublic(),
      ports: this.portsPublic(),
      system: this.base ? this.base.system : null,
      engine: this.engineInfo(),
      capabilities: this.capabilities()
    };
  }

  /* 唯一的桥接出口：任何跨进程请求都记一次耗时与失败，按方法聚合。
     没有这层计时，"提速"只能靠主观感受验收。 */
  bridgeRequest(method, params, options) {
    this.bridgeRequests += 1;
    const started = Date.now();
    const settle = (ok) => {
      const ms = Date.now() - started;
      let stat = this.bridgeTimings.get(method);
      if (!stat) {
        stat = { method, count: 0, errors: 0, totalMs: 0, lastMs: 0, maxMs: 0, samples: [] };
        this.bridgeTimings.set(method, stat);
      }
      stat.count += 1;
      if (!ok) stat.errors += 1;
      stat.totalMs += ms;
      stat.lastMs = ms;
      if (ms > stat.maxMs) stat.maxMs = ms;
      stat.samples.push(ms);
      if (stat.samples.length > 60) stat.samples.shift();
      if (!ok || ms > 1000) this.logger && this.logger('[bridge] ' + method + ' ' + (ok ? 'slow' : 'error') + ' in ' + ms + 'ms');
    };
    const call = Promise.resolve().then(() => this.system.request(method, params, options));
    return call.then(value => { settle(true); return value; }, err => { settle(false); throw err; });
  }

  /* 昂贵枚举的常驻缓存：命中窗口内不再问桥接，未命中时同一 key 的并发请求共用
     一次往返（单飞，按下 force 也一样合并在途的那次真实读取，因为它读的就是
     当前状态）。缓存的是桥接原始返回，各调用方自己映射成界面行，
     因此不存在“界面改写缓存导致下次拿到脏数据”的问题。 */
  cachedRequest(key, method, params, options, ttlMs) {
    const force = Boolean(params && params.force);
    const now = Date.now();
    const entry = this.cacheEntries.get(key);
    if (!force && entry && now - entry.at < entry.ttl) {
      entry.hits += 1;
      this.cacheHits += 1;
      return Promise.resolve(entry.value);
    }
    if (entry && entry.pending) return entry.pending;
    const record = entry || { key, ttl: ttlMs, at: 0, value: null, hits: 0, pending: null, requests: 0 };
    record.ttl = ttlMs;
    record.pending = this.bridgeRequest(method, params, options).then(value => {
      record.value = value;
      record.at = Date.now();
      record.requests += 1;
      record.pending = null;
      return value;
    }, err => {
      record.pending = null;
      throw err;
    });
    this.cacheEntries.set(key, record);
    return record.pending;
  }

  invalidateCache(...keys) {
    for (const key of keys) this.cacheEntries.delete(key);
  }

  /* 诊断页与回归测试的口径：每个桥接方法问了多少次、平时多慢、最差多慢、
     缓存挡掉了多少次重复枚举。 */
  bridgeStatsPublic() {
    const methods = [];
    for (const stat of this.bridgeTimings.values()) {
      const sorted = stat.samples.slice().sort((a, b) => a - b);
      methods.push({
        method: stat.method,
        count: stat.count,
        errors: stat.errors,
        avgMs: stat.count ? Math.round(stat.totalMs / stat.count) : 0,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        maxMs: stat.maxMs,
        lastMs: stat.lastMs,
        totalMs: stat.totalMs
      });
    }
    methods.sort((a, b) => b.totalMs - a.totalMs || b.count - a.count);
    const caches = [];
    for (const record of this.cacheEntries.values()) {
      caches.push({ key: record.key, ttlMs: record.ttl, hits: record.hits, reads: record.requests, ageMs: record.at ? Date.now() - record.at : null });
    }
    return { requests: this.bridgeRequests, cacheHits: this.cacheHits, trims: this.bridgeTrims, lastTrimMB: this.lastTrimMB, caches, methods };
  }

  /* 修复④：常驻 PowerShell 桥的空闲物理页回收。桥接自身 121MB 里有 ~63MB 是
     PowerShell 语言核与 NetTCPIP 模块的常驻税，一次完整快照还能把可用工作集推到
     279MB 并长期停在 176MB —— .NET 回收对象却不把页交还系统。这里只在桥完全空闲
     时请它 EmptyWorkingSet：窗口隐藏/最小化后没人再读桥，正是时机。
     同步立闩是必要的：system.trim() 里先 await start()，两个触发点若落在同一拍，
     对方的 pending 还看不见，会白裁一次。
     桥接是 FIFO 的：快照期间排进来的遥测请求要等快照回复之后才被应答，所以“快照刚
     结束”正是 pending 几乎必然非空的时刻，那条路径必须先延后一拍再试；暂停路径当场
     试（那时桥接多半已经空了）。两边都把重试预算复位。 */
  trimBridgeWhenIdle() {
    if (this.disposed || this.trimPending) return;
    const system = this.system;
    if (!system || typeof system.trim !== 'function') return;
    this.trimPending = true;
    let landed = false;
    Promise.resolve()
      .then(() => system.trim())
      .then(res => {
        if (!res || !res.ok) return;
        landed = true;
        this.bridgeTrims += 1;
        const freed = (Number(res.beforeBytes) || 0) - (Number(res.afterBytes) || 0);
        this.lastTrimMB = Math.round(freed / 1048576 * 10) / 10;
      })
      .catch(() => { })
      .finally(() => {
        this.trimPending = false;
        /* 没裁成（守卫挡住或桥接报错）就留着这笔欠账，稍后再试一次：桥接忙不过来的
           时刻，空闲窗口一定在后面，而不是像过去那样直接把欠账清零、等 8 次快照之后
           再撞进同一个忙窗口。 */
        if (!landed) this.scheduleBridgeTrim(BRIDGE_TRIM_RETRY_MS);
      });
  }

  scheduleBridgeTrim(delay) {
    if (this.disposed || this.trimTimer || this.trimTries >= BRIDGE_TRIM_MAX_TRIES) return;
    this.trimTries += 1;
    this.trimTimer = setTimeout(() => {
      this.trimTimer = null;
      this.trimBridgeWhenIdle();
    }, delay === undefined ? BRIDGE_TRIM_DELAY_MS : delay);
    if (this.trimTimer.unref) this.trimTimer.unref();
  }

  /* 缓存快照里的接口视图被写操作改写时，用桥接刚返回的那一条原位替换：
     界面立刻反映真实结果，同时保住账本里的速率与累计值不被清零。 */
  patchAdapter(rawRow) {
    if (!rawRow || !this.base) return null;
    const id = cleanText(rawRow.id || rawRow.guid || '', 80).replace(/[{}]/g, '').toLowerCase();
    const index = this.base.adapters.findIndex(item =>
      (id && String(item.id) === String(id)) ||
      (rawRow.ifIndex && Number(item.ifIndex) === Number(rawRow.ifIndex)));
    if (index < 0) return null;
    const fresh = normalizeAdapterRow(rawRow, index);
    this.base.adapters[index] = fresh;
    this.base.bindings = this.base.bindings.filter(row => String(row.adapterId) !== String(fresh.id));
    for (const row of bindingRowsFor(fresh)) {
      this.base.bindings.push({ ...row, adapter: fresh.name, adapterShort: fresh.short });
    }
    this.logger && this.logger('[bridge] patched adapter ' + fresh.short + ' from write response');
    this.emitEvent('snapshot', this.snapshotEventPayload());
    return fresh;
  }

  /* 写入返回后按钮已经可以结束：其余段落（路由/绑定/邻居/端口）在这个短窗口后
     由一次全量快照核对。多次连续写入只会触发一次。 */
  scheduleReconcile() {
    if (this.disposed || this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (this.disposed) return;
      this.refreshSnapshot().catch(() => { });
    }, RECONCILE_DELAY_MS);
    if (this.reconcileTimer.unref) this.reconcileTimer.unref();
  }

  async refreshSnapshot() {
    if (this.disposed) throw new Error('引擎已关闭');
    if (this.snapshotInFlight) return this.snapshotInFlight;
    this.snapshotInFlight = this.doRefreshSnapshot().finally(() => {
      this.snapshotInFlight = null;
    });
    return this.snapshotInFlight;
  }

  async doRefreshSnapshot() {
    const raw = await this.bridgeRequest('snapshot');
    if (!raw || typeof raw !== 'object') throw new Error('系统桥接返回了空快照');
    this.base = this.normalizeSnapshot(raw);
    /* 快照里带着开机时刻：先把起算身份对齐，界面首屏就能显示真实的“自何时起算”，
       不用等第一次遥测。 */
    this.syncBootIdentity(null, Date.now());
    this.stampBindingContexts();
    /* 快照里的 rxBytes/txBytes 就是开机至今的原始读数，但第一次遥测要等一个采样
       周期才建立账本锚点；界面首屏不能因此显示 0，这里只登记锚点、不产生速率。 */
    this.seedAdapterStreams(Date.now());
    this.baseError = '';
    this.lastRefreshAt = Date.now();
    this.liveSnapshotAt = this.lastRefreshAt;
    this.saveSnapshotCache(raw);
    /* 快照本身不产生新的采样窗口，因此沿用上一次被接受的速率与增量，
       避免手动刷新时统计页的速率行集体跳成 0。 */
    this.recomputeCounters(true, this.base.counters, Date.now());
    this.emitEvent('snapshot', this.snapshotEventPayload());
    /* 快照是桥接唯一的重活：每 8 次成功后回收一次，漂移还来不及成型。更频繁只是
       把重新缺页的成本摊到用户手上，更稀疏则工作集已经停在高位。 */
    this.snapshotsSinceTrim += 1;
    if (this.snapshotsSinceTrim >= 8) {
      this.snapshotsSinceTrim = 0;
      this.trimTries = 0;
      this.scheduleBridgeTrim(BRIDGE_TRIM_DELAY_MS);
    }
    return this.base;
  }

  normalizeSnapshot(raw) {
    const adapters = (Array.isArray(raw.adapters) ? raw.adapters : []).map(normalizeAdapterRow);
    const bindings = (Array.isArray(raw.bindings) ? raw.bindings : []).map((b, i) => {
      const adapter = adapters.find(a => a.id === String(b.adapterId)) ||
        adapters.find(a => a.ifIndex === Number(b.ifIndex)) || null;
      return {
        id: String(b.adapterId || (adapter && adapter.id) || b.ifIndex || i),
        ip: cleanText(b.ip, 60),
        mask: cleanText(b.mask, 60),
        prefixLength: Number(b.prefixLength) || 0,
        family: Number(b.family) === 6 || ipv6(b.ip) ? 6 : 4,
        adapterId: adapter ? adapter.id : String(b.adapterId || ''),
        ifIndex: Number(b.ifIndex) || (adapter ? adapter.ifIndex : 0),
        adapter: adapter ? adapter.name : cleanText(b.adapter || '—', 160),
        adapterShort: adapter ? adapter.short : cleanText(b.adapterShort || '', 80),
        kind: cleanText(b.kind || '静态', 16),
        active: b.active !== false,
        primary: Boolean(b.primary)
      };
    });
    const routes = (Array.isArray(raw.routes) ? raw.routes : []).map((r, i) => ({
      id: String(r.id || (r.dest + '/' + r.prefixLength + '-if' + r.ifIndex + '-' + r.gateway + '-' + i)),
      dest: cleanText(r.dest || '0.0.0.0', 60),
      mask: cleanText(r.mask || '0.0.0.0', 60),
      prefixLength: Number(r.prefixLength) || 0,
      family: Number(r.family) === 6 || ipv6(r.dest) ? 6 : 4,
      gateway: cleanText(r.gateway || '在链路上', 60),
      iface: cleanText(r.iface || '—', 80),
      ifIndex: Number(r.ifIndex) || 0,
      metric: Number(r.metric) || 0,
      type: cleanText(r.type || '静态', 16),
      state: r.state === 'down' ? 'down' : 'up',
      protocol: cleanText(r.protocol || '', 40),
      rawNextHop: cleanText(r.rawNextHop || '', 60)
    }));
    const neighbors = (Array.isArray(raw.neighbors) ? raw.neighbors : []).map(n => ({
      ip: cleanText(n.ip, 60),
      mac: normalizeMac(n.mac) || String(n.mac || '—'),
      family: Number(n.family) === 6 || ipv6(n.ip) ? 6 : 4,
      type: cleanText(n.type || '动态', 16),
      iface: cleanText(n.iface || '—', 80),
      ifIndex: Number(n.ifIndex) || 0,
      state: cleanText(n.state || '', 24),
      age: cleanText(n.age || '—', 24)
    }));
    const ports = (Array.isArray(raw.ports) ? raw.ports : []).map((p, i) => ({
      id: String(p.id || i + 1),
      proto: p.proto === 'UDP' ? 'UDP' : 'TCP',
      local: cleanText(p.local || '', 80),
      remote: cleanText(p.remote || '*:*', 80),
      state: cleanText(p.state || '—', 32),
      pid: Number(p.pid) || 0,
      process: cleanText(p.process || '—', 80)
    }));
    const system = raw.system && typeof raw.system === 'object' ? {
      hostname: cleanText(raw.system.hostname || os.hostname(), 120),
      user: cleanText(raw.system.user || (os.userInfo() || {}).username || '', 120),
      os: cleanText(raw.system.os || (os.type() + ' ' + os.release()), 160),
      osVersion: cleanText(raw.system.osVersion || os.release(), 80),
      platform: cleanText(raw.system.platform || process.platform, 20),
      admin: Boolean(raw.system.admin),
      npcap: Boolean(raw.system.npcap),
      npcapPath: raw.system.npcapPath || null,
      npcapError: cleanText(raw.system.npcapError || '', 200),
      powerShell: cleanText(raw.system.powerShell || '', 160),
      lastBoot: raw.system.lastBoot || null,
      bootSource: cleanText(raw.system.bootSource || '', 24),
      tickMs: Number(raw.system.tickMs) || 0,
      nicCount: Number(raw.system.nicCount) || adapters.length,
      dev: Boolean(raw.system.dev)
    } : {
      hostname: os.hostname(),
      user: (os.userInfo() || {}).username || '',
      os: os.type() + ' ' + os.release(),
      osVersion: os.release(),
      platform: process.platform,
      admin: false,
      npcap: false,
      npcapPath: null,
      npcapError: '',
      powerShell: '',
      lastBoot: null,
      bootSource: '',
      tickMs: 0,
      nicCount: adapters.length,
      dev: !IS_WINDOWS
    };
    return {
      time: raw.time || new Date().toISOString(),
      adapters,
      bindings,
      routes,
      neighbors,
      ports,
      counters: raw.counters && typeof raw.counters === 'object' ? raw.counters : null,
      system
    };
  }

  decoratedAdapters() {
    if (!this.base) return [];
    return this.base.adapters.map(adapter => {
      const speed = this.rateByIf.get(String(adapter.ifIndex)) || { rxBps: 0, txBps: 0, valid: false };
      const since = this.adapterSince(adapter);
      const sinceAt = since.sinceAt || this.bootAt || 0;
      const decorated = {
        ...adapter,
        rxRate: rate(speed.rxBps),
        txRate: rate(speed.txBps),
        rxTotal: bytes(since.rx),
        txTotal: bytes(since.tx),
        rxSince: since.rx,
        txSince: since.tx,
        rxRawTotal: bytes(since.rawRx),
        txRawTotal: bytes(since.rawTx),
        rxBytes: since.rawRx,
        txBytes: since.rawTx,
        /* 起算时间按网卡各自计算：清零一块网卡不应改写其它网卡的起点。
           resetAt 是旧字段名，与 sinceAt 同值，保留是为了兼容既有界面。 */
        sinceAt: sinceAt ? new Date(sinceAt).toISOString() : null,
        sinceLabel: since.manualAt ? 'manual' : 'boot',
        manualAt: since.manualAt ? new Date(since.manualAt).toISOString() : null,
        counterResets: since.resets,
        lastCounterReset: since.lastResetAt ? new Date(since.lastResetAt).toISOString() : null,
        resetAt: sinceAt ? new Date(sinceAt).toISOString() : null,
        rateValid: speed.valid !== false,
        sampleSeconds: speed.seconds || 0,
        rxBps: Math.round(speed.rxBps),
        txBps: Math.round(speed.txBps),
        /* 不再按 0.1 Mbps 量化：数值原样交给界面格式化，避免曲线与读数互相矛盾。 */
        rxMbps: mbps(speed.rxBps),
        txMbps: mbps(speed.txBps),
        vendor: vendorForMac(adapter.mac)
      };
      /* 网卡行本身保留（速率/状态与地址族无关），只裁掉当前协议栈不显示的那一族地址。 */
      return this.stackAdapter(decorated);
    });
  }

  /* AddIPAddress 的 context 只在本次开机内有效；重启后地址消失，context
     数字可能被系统复用。旧版本保存的记录没有 boot 字段，只有在地址仍
     存在于当前快照时才补盖本次开机标记。 */
  stampBindingContexts() {
    const contexts = this.store.get('bindingContexts', {});
    if (!contexts || typeof contexts !== 'object') return;
    const bindings = (this.base && this.base.bindings) || [];
    const boot = this.bootMarker();
    let changed = false;
    for (const item of Object.values(contexts)) {
      if (!item || item.boot) continue;
      const exists = bindings.some(binding =>
        String(binding.adapterId) === String(item.adapterId) &&
        String(binding.ip).toLowerCase() === String(item.ip).toLowerCase());
      if (exists) { item.boot = boot; changed = true; }
    }
    if (changed) this.store.set('bindingContexts', contexts);
  }

  bindingContextActive(item) {
    if (item && item.persistent) return true;
    return Boolean(item && item.boot && this.bootMarkersMatch(item));
  }

  neighborsPublic() {
    if (!this.base) return [];
    return this.stackRows(this.base.neighbors, row => row.family);
  }

  /* Addresses that IPOP itself created through AddIPAddress are tagged so the UI
     can offer "delete" only for entries it actually owns. */
  bindingsPublic() {
    if (!this.base) return [];
    const contexts = this.store.get('bindingContexts', {}) || {};
    return this.stackRows(this.base.bindings.map(binding => ({
      ...binding,
      managed: this.bindingContextActive(contexts[binding.adapterId + '|' + binding.ip]) ||
        this.bindingContextActive(contexts[binding.id + '|' + binding.ip])
    })), row => row.family);
  }

  routesPublic() {
    if (!this.base) return [];
    return this.stackRows(this.base.routes, row => row.family);
  }

  /* 端口行没有 family 字段，只能从本地/远端端点字符串判族；"*:*" 这类通配
     监听不绑定具体地址族，因此任何协议栈下都保留。 */
  portsPublic() {
    if (!this.base) return [];
    return this.stackRows(this.base.ports, row => endpointFamily(row.local) || endpointFamily(row.remote));
  }

  /* 端口冲突时找占用进程：强制穿透缓存读一次端口表（只在启动失败路径调用），
     直接读 base.ports 而不走 stackRows，避免协议栈开关把占用者滤掉。 */
  async lookupPortOwner(port, bind, udp) {
    await this.portsRefresh({ force: true });
    const rows = (this.base && this.base.ports) || [];
    const want = udp ? 'UDP' : 'TCP';
    const hits = rows.filter(r => {
      if (r.proto !== want || !(r.pid > 0)) return false;
      const local = String(r.local || '');
      const at = local.lastIndexOf(':');
      if (at < 0 || Number(local.slice(at + 1)) !== port) return false;
      return udp || r.state === 'LISTENING';
    });
    if (!hits.length) return null;
    const specific = String(bind || '');
    const pick = (specific && specific !== '0.0.0.0' && specific !== '::' &&
      hits.find(r => String(r.local).startsWith(specific + ':'))) || hits[0];
    return { pid: pick.pid, name: pick.process };
  }

  systemPublic() {
    return this.base ? this.base.system : null;
  }

  /* ---------------------------------------------------------- telemetry */
  setTelemetryPaused(paused) {
    const next = Boolean(paused);
    if (this.telemetryPaused === next) return;
    this.telemetryPaused = next;
    /* 窗口隐藏/最小化后没人再读桥接，是交还物理页的唯一无损时机（实测空闲工作集
       121MB，一次快照后可漂到 279MB）。必须在下面的 return 之前。 */
    if (next) { this.trimTries = 0; this.trimBridgeWhenIdle(); }
    if (next || this.disposed) return;
    /* 恢复采样的第一帧没有可信的上一帧：清掉锚点并把速率归零，避免把暂停
       期间的字节折算成 1 秒的速率（TrafficMonitor 在连接变化时同样作废当前帧）。 */
    this.lastTelemetry = null;
    for (const key of this.rateByIf.keys()) {
      this.rateByIf.set(key, { rxBps: 0, txBps: 0, valid: false, seconds: 0 });
    }
    this.aggregateRate = { rxBps: 0, txBps: 0, valid: false, seconds: 0 };
    this.tickTelemetry().catch(() => { });
  }

  async tickTelemetry() {
    if (this.disposed || this.telemetryBusy || this.telemetryPaused) return;
    this.telemetryBusy = true;
    try {
      if (!this.base) await this.refreshSnapshot();
      const raw = await this.bridgeRequest('telemetry');
      if (!raw || typeof raw !== 'object') throw new Error('遥测返回空数据');
      this.applyTelemetry(raw, Date.now());
      this.telemetryError = '';
      /* 桥接重启后遥测会先恢复；此时必须撤销之前由遥测故障判定的离线状态，
         否则界面会永远停在“引擎离线”，即便数据已经在正常刷新。 */
      if (this.baseError) {
        this.baseError = '';
        this.emitEvent('engine.state', { engine: this.engineInfo() });
      }
    } catch (err) {
      this.telemetryError = err.message || String(err);
      if (!this.baseError && /退出|关闭|无法连接|ENOENT|spawn/.test(this.telemetryError)) {
        this.baseError = this.telemetryError;
        this.emitEvent('engine.state', { engine: this.engineInfo() });
      }
    } finally {
      this.telemetryBusy = false;
    }
  }

  applyTelemetry(raw, now) {
    const previous = this.lastTelemetry;
    /* 分母用两次采样的真实时间差（TrafficMonitor 同做法），并给上界：
       切后台、唤醒、桥接卡顿之后的“超大间隔”不能折算成 1 秒的速率。 */
    const elapsedMs = previous ? now - previous.at : 0;
    const seconds = elapsedMs > 0 ? elapsedMs / 1000 : 0;
    const measured = seconds > MIN_SAMPLE_INTERVAL && seconds <= MAX_SAMPLE_INTERVAL;
    this.lastSampleSeconds = measured ? seconds : 0;
    const source = raw.source ? String(raw.source) : '';
    const sourceChanged = Boolean(source) && source !== this.telemetrySource;
    if (source && sourceChanged) {
      this.telemetrySource = source;
      if (this.logger) this.logger('[telemetry] counter source: ' + source);
    }
    /* 开机身份必须在记账之前对齐：换了开机就要整本作废账本，
       否则旧开机的结转量会混进新开机的累计里。 */
    const newBoot = this.syncBootIdentity(raw, now);
    const entry = { at: now, adapters: new Map(), counters: raw.counters || null, source };
    /* 原始计数器要写回 base 行，界面与账本都从这里取值；否则网卡累计
       永远停在首次快照读到的数字上。 */
    const baseByIndex = new Map((this.base ? this.base.adapters : []).map(a => [String(a.ifIndex), a]));
    /* Windows PowerShell unwraps a one-element array returned by a function.
       Accept the object form as well so a machine with a single interface
       still reports counters instead of silently reading zero. */
    const rawRows = Array.isArray(raw.adapters) ? raw.adapters
      : raw.adapters && typeof raw.adapters === 'object' ? [raw.adapters] : [];
    let totalRxRate = 0;
    let totalTxRate = 0;
    const perAdapter = [];
    const aliveKeys = new Set();
    for (const row of rawRows) {
      const key = String(row.ifIndex);
      const currentRx = Number(row.rxBytes) || 0;
      const currentTx = Number(row.txBytes) || 0;
      const linkState = Number(row.operStatus) || 0;
      const linkSpeed = Number(row.speed) || 0;
      entry.adapters.set(key, { rxBytes: currentRx, txBytes: currentTx, linkState, linkSpeed });
      const rxSeen = this.observeStream('if:' + key + ':rx', currentRx, now);
      const txSeen = this.observeStream('if:' + key + ':tx', currentTx, now);
      aliveKeys.add('if:' + key + ':rx');
      aliveKeys.add('if:' + key + ':tx');
      const old = previous && previous.adapters.get(key);
      /* TrafficMonitor 的“无效帧”判定，逐条对应：没有上一帧（含网卡刚出现）、
         采样窗口不可信、计数来源切换、开机会话变化、计数器回退、链路状态或
         协商速率翻动、以及当前/上一帧收发同时为 0（驱动刚重建，读数还没意义）。
         无效帧只更新锚点，速率记 0，不写曲线，下一个采样点自然恢复。 */
      const invalid = !old || !measured || sourceChanged || newBoot ||
        rxSeen.isNew || txSeen.isNew || rxSeen.regressed || txSeen.regressed ||
        (currentRx === 0 && currentTx === 0) ||
        (old.rxBytes === 0 && old.txBytes === 0) ||
        (linkState > 0 && (old.linkState || 0) !== linkState) ||
        (linkSpeed > 0 && (old.linkSpeed || 0) !== linkSpeed);
      let rxBps = 0;
      let txBps = 0;
      if (!invalid) {
        rxBps = Math.max(0, currentRx - old.rxBytes) / seconds;
        txBps = Math.max(0, currentTx - old.txBytes) / seconds;
      }
      this.rateByIf.set(key, { rxBps, txBps, valid: !invalid, seconds: invalid ? 0 : seconds });
      const baseAdapter = baseByIndex.get(key);
      if (baseAdapter) {
        baseAdapter.rxBytes = currentRx;
        baseAdapter.txBytes = currentTx;
        if (baseAdapter.type !== '回环' && baseAdapter.id !== 'lo') {
          totalRxRate += rxBps;
          totalTxRate += txBps;
        }
        perAdapter.push({
          id: baseAdapter.id,
          ifIndex: baseAdapter.ifIndex,
          short: baseAdapter.short,
          ip: baseAdapter.ip,
          state: baseAdapter.state,
          type: baseAdapter.type,
          rxBps,
          txBps,
          rxMbps: rxBps * 8 / 1e6,
          txMbps: txBps * 8 / 1e6,
          valid: !invalid,
          seconds: invalid ? 0 : seconds
        });
      }
    }
    /* 采样里消失的网卡（拔出/禁用）速率归零，累计保留最后一次读数。 */
    for (const adapter of (this.base ? this.base.adapters : [])) {
      const key = String(adapter.ifIndex);
      if (!entry.adapters.has(key)) {
        this.rateByIf.set(key, { rxBps: 0, txBps: 0, valid: false, seconds: 0 });
      }
    }
    if (!this.telemetryPaused) this.pruneStreams(now, aliveKeys);
    this.lastTelemetry = entry;
    const frameValid = Boolean(previous) && measured && !sourceChanged && !newBoot;
    this.aggregateRate = { rxBps: totalRxRate, txBps: totalTxRate, valid: frameValid, seconds: this.lastSampleSeconds };

    if (frameValid) {
      this.pushTraffic(now, totalRxRate, totalTxRate);
      this.pushAdapterTraffic(now, perAdapter);
      this.pushProtoTraffic(now, raw.counters, seconds);
    } else {
      this.initAdapterTraffic(perAdapter || []);
    }
    this.recomputeCounters(true, raw.counters, now);
    if (this.ledgerDirty && now - (this.lastLedgerWrite || 0) > 30000) this.persistLedger();

    this.emitEvent('telemetry', {
      time: new Date(now).toISOString(),
      adapters: this.decoratedAdapters(),
      rates: perAdapter,
      totals: this.publicTotals(),
      counters: this.base ? this.base.counters : null,
      counterRows: this.counterRows,
      protocolStats: this.protocolStats,
      protoTraffic: this.protoTraffic,
      traffic: this.traffic,
      trafficByAdapter: this.trafficByAdapterObject(),
      system: this.systemPublic(),
      engine: this.engineInfo(),
      capabilities: this.capabilities()
    });
  }

  /* 曲线缓冲存的是 Mbps 数值，但不再按 0.1 量化：量化读数交给界面做一次，
     否则会出现“曲线高度与悬浮读数不一致、小数位不同的两处读数互相矛盾”。 */
  pushTraffic(now, rxBps, txBps) {
    const label = stamp(now);
    const rx = mbps(rxBps);
    const tx = mbps(txBps);
    this.traffic.labels.push(label);
    this.traffic.rx.push(rx);
    this.traffic.tx.push(tx);
    if (this.traffic.labels.length > TRAFFIC_POINTS) {
      this.traffic.labels.splice(0, this.traffic.labels.length - TRAFFIC_POINTS);
      this.traffic.rx.splice(0, this.traffic.rx.length - TRAFFIC_POINTS);
      this.traffic.tx.splice(0, this.traffic.tx.length - TRAFFIC_POINTS);
    }
    if (!this.slowTraffic.lastAt || now - this.slowTraffic.lastAt >= 10000) {
      this.slowTraffic.lastAt = now;
      this.slowTraffic.labels.push(label);
      this.slowTraffic.rx.push(rx);
      this.slowTraffic.tx.push(tx);
      if (this.slowTraffic.labels.length > SLOW_POINTS) {
        this.slowTraffic.labels.splice(0, this.slowTraffic.labels.length - SLOW_POINTS);
        this.slowTraffic.rx.splice(0, this.slowTraffic.rx.length - SLOW_POINTS);
        this.slowTraffic.tx.splice(0, this.slowTraffic.tx.length - SLOW_POINTS);
      }
    }
    this.traffic.labels2 = this.slowTraffic.labels.slice();
    this.traffic.rx2 = this.slowTraffic.rx.slice();
    this.traffic.tx2 = this.slowTraffic.tx.slice();
  }

  initAdapterTraffic(rows) {
    for (const row of rows) {
      if (!this.trafficByAdapter.has(row.id)) {
        this.trafficByAdapter.set(row.id, { labels: [], rx: [], tx: [] });
      }
    }
  }

  pushAdapterTraffic(now, rows) {
    const label = stamp(now);
    /* 网卡会热插拔（USB / VPN / Docker veth），已消失接口的历史必须回收，
       否则长时间运行后 Map 会随接口更替无限增长。 */
    if (rows.length) {
      const alive = new Set(rows.map(row => row.id));
      for (const id of this.trafficByAdapter.keys()) {
        if (!alive.has(id)) this.trafficByAdapter.delete(id);
      }
    }
    for (const row of rows) {
      let history = this.trafficByAdapter.get(row.id);
      if (!history) {
        history = { labels: [], rx: [], tx: [] };
        this.trafficByAdapter.set(row.id, history);
      }
      history.labels.push(label);
      history.rx.push(mbps(row.rxBps));
      history.tx.push(mbps(row.txBps));
      if (history.labels.length > TRAFFIC_POINTS) {
        history.labels.splice(0, history.labels.length - TRAFFIC_POINTS);
        history.rx.splice(0, history.rx.length - TRAFFIC_POINTS);
        history.tx.splice(0, history.tx.length - TRAFFIC_POINTS);
      }
    }
  }

  trafficByAdapterObject() {
    const out = {};
    for (const [id, history] of this.trafficByAdapter) out[id] = history;
    return out;
  }

  /* 协议计数器增量。Windows 侧这些是 32 位 DWORD，理论上会在某一帧绕回；
     这里刻意把“读数变小”记作 0 而不是补一个 2^32 结转：rawPair 已把 IPv4 与
     IPv6 两族先相加再取差，单族绕回时总量并不是干净的 2^32 边界，而且 Linux
     /proc/net/snmp 在 64 位内核上根本不会绕回。误判成绕回会凭空造出 43 亿的
     增量，比这一帧少报一个窗口要糟得多。累计值不受影响（账本按流单独结转）。 */
  counterDelta(current, previous) {
    if (!previous) return 0;
    return current >= previous ? current - previous : 0;
  }

  /* ------------------------------------------------------ 开机身份与账本 */
  /* 开机时刻来自桥接层：Windows 侧优先 Win32_OperatingSystem.LastBootUpTime
     （真实启动时刻，睡眠/休眠后依然正确），拿不到时退回 kernel32!GetTickCount64
     反推；Linux 侧用 /proc/uptime。bootSource 说明来源，界面据此标注可信度。
     判断“是否换了一次开机”用两条互相独立的证据：
       ① tickMs 在一次开机内严格递增，出现回退必然是系统重启；
       ② 开机时刻本身位移超过 BOOT_TOLERANCE_MS。
     旧实现把开机时间按 5 分钟分桶并粘住首个估计值，显示的既不是真实启动时刻，
     也让“重启后累计没清零”这类问题无法暴露。 */
  bootCandidate(raw) {
    const sys = (this.base && this.base.system) || {};
    const text = (raw && raw.lastBoot) || sys.lastBoot || null;
    const parsed = text ? Date.parse(text) : NaN;
    const tick = Number((raw && raw.tickMs) || (sys && sys.tickMs));
    const tickMs = Number.isFinite(tick) && tick > 0 ? tick : 0;
    let ms = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    let source = String((raw && raw.bootSource) || sys.bootSource || (ms ? 'snapshot' : 'none'));
    if (!ms && tickMs) {
      ms = Date.now() - tickMs;
      if (source === 'none') source = 'tick';
    }
    return { ms, tickMs, source };
  }

  /* 返回 true 表示进入了一次新的开机会话：账本整本作废（原始计数器同样归零）。
     tick 是“本次开机以来的毫秒数”，单调递增；两次采样都拿得到 tick 且没有回退，
     就证明中间没有重启。此时“开机时刻”位移只可能是时钟被步进（NTP 校正、
     手工改时间、时区/夏令时变更），不能据此作废整本账——旧实现把两条证据做成
     “或”关系，一次对时就把用户几 GB 的累计流量清零并提示“检测到系统重启”。 */
  syncBootIdentity(raw, now) {
    const info = this.bootCandidate(raw);
    const ledger = this.ledger;
    const hasTickPair = info.tickMs > 0 && ledger.tickMs > 0;
    const rebootByTick = hasTickPair && info.tickMs + TICK_REGRESSION_MS < ledger.tickMs;
    const bootStillSame = hasTickPair && !rebootByTick;
    const clockMoved = info.ms > 0 && ledger.bootAt > 0 &&
      Math.abs(info.ms - ledger.bootAt) > BOOT_TOLERANCE_MS;
    const rebootByClock = clockMoved && !bootStillSame;
    if (rebootByTick || rebootByClock) {
      const was = ledger.bootAt;
      this.resetLedger(info.ms || now, info.source);
      this.logger && this.logger('[traffic] new boot session at ' + new Date(this.bootAt).toISOString() +
        ' (previous ' + (was ? new Date(was).toISOString() : 'unknown') + '; ' +
        (rebootByTick ? 'uptime regressed' : 'boot time moved') + ')');
      this.recordActivity('refresh', 'info', '检测到系统重启，累计流量自 ' +
        dateTimeText(this.bootAt) + ' 起重新计数');
      return true;
    }
    if (clockMoved && bootStillSame && !this.clockStepLogged) {
      /* 时钟步进：只记一次说明，账本与开机锚点都保持不动。改动 bootAt 会让
         bootMarker 变化，同一次开机里“删除本机绑定的运行期地址”会因此失效。 */
      this.clockStepLogged = true;
      this.logger && this.logger('[traffic] system clock stepped by ' +
        Math.round((info.ms - ledger.bootAt) / 1000) + 's (boot time shown from ' +
        dateTimeText(ledger.bootAt) + '; uptime still growing, ledger kept)');
    }
    if (!ledger.bootAt) {
      /* 拿不到系统开机时刻时只能用首帧采样时刻兜底。此时 bootMarker 会从
         进程启动时刻切到该时刻，早先登记的绑定 context 由 bootMarkersMatch
         在“无真实开机时刻”的前提下承认启动时刻标记，避免误判为换开机。 */
      ledger.bootAt = info.ms || now;
      ledger.bootSource = info.source;
      this.ledgerDirty = true;
    } else if (info.ms && info.source === 'cim' && ledger.bootSource !== 'cim') {
      /* 开机后首次 CIM 查询失败、之后成功：只是把起点校准得更准，
         仍是同一次开机，不能因此清掉账本。 */
      ledger.bootAt = info.ms;
      ledger.bootSource = 'cim';
      this.ledgerDirty = true;
    }
    if (info.tickMs) ledger.tickMs = info.tickMs;
    this.bootAt = ledger.bootAt || 0;
    this.bootSource = ledger.bootSource || '';
    return false;
  }

  resetLedger(bootAt, source) {
    this.clockStepLogged = false;
    this.ledger = {
      version: 1,
      bootAt: Number(bootAt) || Date.now(),
      bootSource: source || 'none',
      tickMs: 0,
      streams: {}
    };
    this.bootAt = this.ledger.bootAt;
    this.bootSource = this.ledger.bootSource;
    this.ledgerDirty = true;
    this.persistLedger();
    return this.ledger;
  }

  /* 账本必须跨应用重启保留：机器没重启时，累计流量与手动清零都要延续；
     机器重启后由 syncBootIdentity 整本作废。 */
  loadLedger() {
    const saved = this.store.get(LEDGER_STORE_KEY, null);
    const empty = { version: 1, bootAt: 0, bootSource: 'none', tickMs: 0, streams: {} };
    if (!saved || typeof saved !== 'object' || saved.version !== 1 ||
      !saved.streams || typeof saved.streams !== 'object') return empty;
    const streams = {};
    for (const [key, value] of Object.entries(saved.streams)) {
      if (!value || typeof value !== 'object') continue;
      const last = Number(value.last);
      if (!Number.isFinite(last) || last < 0) continue;
      streams[key] = {
        last,
        carried: Math.max(0, Number(value.carried) || 0),
        manual: Math.max(0, Number(value.manual) || 0),
        manualAt: Math.max(0, Number(value.manualAt) || 0),
        resets: Math.max(0, Number(value.resets) || 0),
        lastResetAt: Math.max(0, Number(value.lastResetAt) || 0),
        seenAt: Math.max(0, Number(value.seenAt) || 0)
      };
    }
    empty.bootAt = Math.max(0, Number(saved.bootAt) || 0);
    empty.bootSource = String(saved.bootSource || 'restored');
    empty.tickMs = Math.max(0, Number(saved.tickMs) || 0);
    empty.streams = streams;
    return empty;
  }

  persistLedger() {
    try {
      this.store.set(LEDGER_STORE_KEY, this.ledger);
      this.ledgerDirty = false;
      this.lastLedgerWrite = Date.now();
    } catch (err) {
      /* 保留 dirty，下一帧/退出时重试；手动清零等用户操作必须看到失败。 */
      this.ledgerDirty = true;
      this.logger && this.logger('[traffic] ledger persist failed: ' + (err && err.message));
      throw err;
    }
  }

  /* 观测一个单调递增计数器：返回 { stream, regressed, isNew }。
     回退（驱动复位或 32 位溢出）时把回退前的读数结转，累计值因此单调不减，
     同时记下复位时间，界面上注明“含 N 次计数器结转”。 */
  observeStream(key, raw, now) {
    const streams = this.ledger.streams;
    const value = Number(raw);
    const n = Number.isFinite(value) && value >= 0 ? value : 0;
    const at = Number(now) || Date.now();
    let stream = streams[key];
    if (!stream) {
      streams[key] = { last: n, carried: 0, manual: 0, manualAt: 0, resets: 0, lastResetAt: 0, seenAt: at };
      this.ledgerDirty = true;
      return { stream: streams[key], regressed: false, isNew: true };
    }
    let regressed = false;
    if (n < stream.last) {
      stream.carried += stream.last;
      stream.last = n;
      stream.resets += 1;
      stream.lastResetAt = at;
      regressed = true;
      this.ledgerDirty = true;
    } else if (n > stream.last) {
      stream.last = n;
    }
    stream.seenAt = at;
    return { stream, regressed, isNew: false };
  }

  /* 显示值 = 结转量 + 当前读数 - 手动清零偏移。 */
  streamShown(stream) {
    if (!stream) return 0;
    return Math.max(0, (Number(stream.carried) || 0) + (Number(stream.last) || 0) - (Number(stream.manual) || 0));
  }

  streamValue(key, raw, now) {
    return this.streamShown(this.observeStream(key, raw, now).stream);
  }

  /* 手动清零：把当前累计值记成该流的偏移，显示立刻归零，起点变成清零时刻。
     只影响这一条流——清零一块网卡不会改写其它网卡的起算时间。 */
  clearStream(key, raw, now) {
    const stream = this.observeStream(key, raw, now).stream;
    stream.manual = (Number(stream.carried) || 0) + (Number(stream.last) || 0);
    stream.manualAt = Number(now) || Date.now();
    this.ledgerDirty = true;
    return stream;
  }

  /* 网卡会热插拔（USB / VPN / Docker veth），长期缺席的流要回收；仍在采样中
     出现的由 seenAt 续期。采样暂停期间不回收，避免唤醒后误删。 */
  pruneStreams(now, aliveKeys) {
    const streams = this.ledger.streams;
    for (const key of Object.keys(streams)) {
      if (aliveKeys && aliveKeys.has(key)) continue;
      const stream = streams[key];
      const seen = Number(stream && stream.seenAt) || 0;
      if (!seen || now - seen > STREAM_TTL_MS) {
        delete streams[key];
        this.ledgerDirty = true;
      }
    }
  }

  /* 绑定地址的 context 只在本次开机内有效。开机身份改用秒级标记后，仍要认得
     2.4.1 及更早版本写入的 5 分钟分桶标记，否则同一次开机内“删除绑定”会失效。 */
  bootMarker() {
    return String(Math.round(this.currentBootAt() / 1000));
  }

  currentBootAt() {
    return this.bootAt || (this.ledger && this.ledger.bootAt) || this.startedAt || Date.now();
  }

  bootMarkersMatch(item) {
    const value = item && item.boot != null ? String(item.boot) : '';
    if (!value) return false;
    const boot = this.currentBootAt();
    if (value === this.bootMarker() || value === String(Math.floor(boot / 300000))) return true;
    /* 系统开机时刻缺席时，首帧采样前登记的 context 用进程启动时刻算标记，
       syncBootIdentity 之后 ledger.bootAt 变成首帧时刻，两者仍是同一次开机。
       只有确实没有真实开机来源时才承认旧标记，避免掩盖真正的重启。 */
    if (!this.bootSource || this.bootSource === 'none') {
      return value === String(Math.round(this.startedAt / 1000)) ||
        value === String(Math.floor(this.startedAt / 300000));
    }
    return false;
  }

  /* 只登记锚点，不计算速率：让界面首屏显示的就是开机至今的原始累计值。
     速率仍由 applyTelemetry 的两帧差值给出，这里不会产生任何虚假增量。 */
  seedAdapterStreams(now) {
    if (!this.base) return;
    const at = Number(now) || Date.now();
    for (const adapter of this.base.adapters) {
      const key = String(adapter.ifIndex);
      this.observeStream('if:' + key + ':rx', Number(adapter.rxBytes) || 0, at);
      this.observeStream('if:' + key + ':tx', Number(adapter.txBytes) || 0, at);
    }
  }

  /* 单网卡累计：原始 64 位计数器 + 复位结转 - 手动清零偏移。
     起算时间优先取手动清零时刻，否则就是本次开机的时刻。 */
  adapterSince(adapter) {
    const key = String(adapter.ifIndex);
    const rx = this.ledger.streams['if:' + key + ':rx'];
    const tx = this.ledger.streams['if:' + key + ':tx'];
    const rawRx = Number(adapter.rxBytes) || 0;
    const rawTx = Number(adapter.txBytes) || 0;
    const manualAt = Math.max((rx && rx.manualAt) || 0, (tx && tx.manualAt) || 0);
    return {
      rx: this.streamShown(rx),
      tx: this.streamShown(tx),
      rawRx,
      rawTx,
      sinceAt: manualAt || this.bootAt || 0,
      manualAt,
      resets: ((rx && rx.resets) || 0) + ((tx && tx.resets) || 0),
      lastResetAt: Math.max((rx && rx.lastResetAt) || 0, (tx && tx.lastResetAt) || 0)
    };
  }

  /* 聚合累计：仍按网卡求和，另外统计有几块网卡被单独清零过，
     这样“全部接口”的起算时间才能诚实标注。 */
  sinceTotals() {
    let rxBytes = 0;
    let txBytes = 0;
    let cleared = 0;
    let latestClear = 0;
    let resets = 0;
    let lastReset = 0;
    for (const adapter of (this.base ? this.base.adapters : [])) {
      if (adapter.type === '回环' || adapter.id === 'lo') continue;
      const since = this.adapterSince(adapter);
      rxBytes += since.rx;
      txBytes += since.tx;
      if (since.manualAt) { cleared += 1; latestClear = Math.max(latestClear, since.manualAt); }
      resets += since.resets;
      lastReset = Math.max(lastReset, since.lastResetAt);
    }
    return { rxBytes, txBytes, cleared, latestClear, resets, lastReset };
  }

  /* 协议计数器（c: 开头的流）的起算口径与网卡累计彼此独立：
     “清零某块网卡”不该改写网络统计页的起点，反之亦然。 */
  protocolSince() {
    let manualAt = 0;
    let carries = 0;
    let lastReset = 0;
    const streams = (this.ledger && this.ledger.streams) || {};
    for (const [key, stream] of Object.entries(streams)) {
      if (key.indexOf('c:') !== 0) continue;
      manualAt = Math.max(manualAt, Number(stream.manualAt) || 0);
      carries += Number(stream.resets) || 0;
      lastReset = Math.max(lastReset, Number(stream.lastResetAt) || 0);
    }
    return { manualAt, carries, lastReset };
  }

  /* 清零：把当前累计值整体挪成偏移。网络统计页的这个按钮同时清协议计数器与
     全部网卡字节累计；系统底层计数器仍在继续，下一帧的增量与速率照旧准确。 */
  resetCounters() {
    if (!this.base) return { ok: false, error: '尚未读取到网络接口，请等待首次采样后再试' };
    const now = Date.now();
    this.clearAdapterStreams(this.base.adapters, now);
    this.clearProtocolStreams(now);
    this.persistLedger();
    this.recomputeCounters(false, this.lastCounters, now);
    this.emitTelemetryUpdate();
    return {
      ok: true,
      resetAt: new Date(now).toISOString(),
      bootAt: this.bootAt ? new Date(this.bootAt).toISOString() : null,
      scope: 'all'
    };
  }

  /* Clear only the adapter byte totals shown on the overview / traffic page.
     Omitting ifIndex (or passing "all") clears every interface. */
  resetTraffic(ifIndex) {
    if (!this.base) return { ok: false, error: '尚未读取到网络接口，请等待首次采样后再试' };
    const key = ifIndex == null || ifIndex === '' || ifIndex === 'all' ? null : String(ifIndex);
    const targets = key ? this.base.adapters.filter(a => String(a.ifIndex) === key || String(a.id) === key) : this.base.adapters;
    if (!targets.length) return { ok: false, error: '未找到指定的网络接口' };
    const now = Date.now();
    this.clearAdapterStreams(targets, now);
    if (!key) this.clearProtocolStreams(now);
    this.persistLedger();
    this.recomputeCounters(false, this.lastCounters, now);
    this.emitTelemetryUpdate();
    return {
      ok: true,
      resetAt: new Date(now).toISOString(),
      bootAt: this.bootAt ? new Date(this.bootAt).toISOString() : null,
      scope: key || 'all',
      cleared: targets.length
    };
  }

  /* 只挪动被点名的网卡：清零一块网卡绝不会改写其它网卡的起算时间。 */
  clearAdapterStreams(adapters, now) {
    for (const adapter of adapters) {
      const key = String(adapter.ifIndex);
      this.clearStream('if:' + key + ':rx', Number(adapter.rxBytes) || 0, now);
      this.clearStream('if:' + key + ':tx', Number(adapter.txBytes) || 0, now);
    }
  }

  clearProtocolStreams(now) {
    const c = this.lastCounters || (this.base && this.base.counters) || {};
    for (const group of COUNTER_GROUPS) {
      const values = c[group];
      if (!values || typeof values !== 'object') continue;
      for (const [field, value] of Object.entries(values)) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) continue;
        this.clearStream('c:' + group + ':' + field, n, now);
      }
    }
  }

  emitTelemetryUpdate() {
    this.emitEvent('telemetry', {
      time: new Date().toISOString(),
      adapters: this.decoratedAdapters(),
      rates: [],
      totals: this.publicTotals(),
      counters: this.base ? this.base.counters : null,
      counterRows: this.counterRows,
      protocolStats: this.protocolStats,
      protoTraffic: this.protoTraffic,
      traffic: this.traffic,
      trafficByAdapter: this.trafficByAdapterObject(),
      system: this.systemPublic(),
      engine: this.engineInfo(),
      capabilities: this.capabilities()
    });
  }

  recomputeCounters(emitRates, counters, now) {
    const c = counters || (this.base && this.base.counters) || null;
    const prev = this.lastCounters;
    const at = Number(now) || Date.now();
    /* 速率的分母是“距上一次真正记账的间隔”，由本地时钟实测：遥测每秒调用一次就是
       一秒，手动快照刷新隔了几秒就是几秒。间隔落在可信窗口之外（同一瞬间被重复
       调用、暂停后的巨大空档）一律记 0，绝不像旧实现那样写死 secs = 1 造出增量。 */
    const gap = this.counterSampleAt ? (at - this.counterSampleAt) / 1000 : 0;
    const measured = gap > MIN_SAMPLE_INTERVAL && gap <= MAX_SAMPLE_INTERVAL;
    const secs = emitRates && measured ? gap : 0;
    const perSec = value => secs > 0 ? value / secs : 0;

    const row = (name, current, delta, rateText) => ({
      name,
      current: typeof current === 'number' ? current.toLocaleString('en-US') : String(current),
      delta: delta > 0 ? '+' + (typeof delta === 'number' ? delta.toLocaleString('en-US') : delta) : '0',
      rate: rateText || '0/s',
      value: current,
      deltaValue: delta,
      /* 增量/速率对应的实测窗口长度（秒）；0 表示这一帧没有可信窗口。
         界面据此写“最近 N 秒”，不再硬编码采样间隔。 */
      seconds: secs
    });

    /* “重置计数器”只是把账本里该流的偏移挪到当前累计值；Windows 的网卡与协议
       计数器本身无法被应用清零，增量与速率仍按原始值计算。 */
    const groupOf = name => {
      const value = c && c[name];
      return value && typeof value === 'object' ? value : null;
    };
    const prevOf = name => {
      const value = prev && prev[name];
      return value && typeof value === 'object' ? value : null;
    };
    /* 累计值走账本：原始读数 + 复位结转 - 手动清零偏移。IPv4 与 IPv6 分别记账
       再相加，所以协议栈整体口径一致，两族的清零/复位也互不牵连。 */
    const shown = (groupName, field) => {
      const source = groupOf(groupName);
      const raw = source ? Number(source[field]) : NaN;
      if (!Number.isFinite(raw) || raw < 0) return 0;
      return this.streamValue('c:' + groupName + ':' + field, raw, at);
    };
    const shownPair = (field, families) => families
      .filter(name => this.counterGroupAllowed(name))
      .reduce((total, name) => total + shown(name, field), 0);
    /* 增量仍然按原始计数器差值计算；读不到上一帧（刚启动/来源切换）时记 0。 */
    const rawPair = (source, field, families) => {
      let total = 0;
      let known = false;
      for (const name of families) {
        if (!this.counterGroupAllowed(name)) continue;
        const group = source(name);
        if (!group) continue;
        const value = Number(group[field]);
        if (!Number.isFinite(value) || value < 0) continue;
        total += value;
        known = true;
      }
      return known ? total : NaN;
    };
    const deltaPair = (field, families) => {
      const current = rawPair(groupOf, field, families);
      const old = rawPair(prevOf, field, families);
      if (!Number.isFinite(current) || !Number.isFinite(old)) return 0;
      return this.counterDelta(current, old);
    };
    const rxPacketDelta = deltaPair('inReceives', ['ip', 'ip6']);
    const txPacketDelta = deltaPair('outRequests', ['ip', 'ip6']);
    const headerErrorDelta = deltaPair('inHdrErrors', ['ip', 'ip6']);
    const dropDelta = deltaPair('inDiscards', ['ip', 'ip6']) + deltaPair('outDiscards', ['ip', 'ip6']);
    const udpErrorDelta = deltaPair('inErrors', ['udp', 'udp6']);
    const tcpResetDelta = deltaPair('outRsts', ['tcp', 'tcp6']);
    const addrErrorDelta = deltaPair('inAddrErrors', ['ip', 'ip6']);
    const sinceBytes = this.sinceTotals();
    const rxBytesValue = sinceBytes.rxBytes;
    const txBytesValue = sinceBytes.txBytes;
    /* 字节行与网卡明细、曲线同源：增量取账本累计在实测间隔内的真实变化，
       作废帧（secs = 0）就记 0，不伪造“每秒增量”。 */
    const prevSince = this.prevTotals || sinceBytes;
    const rxDelta = secs > 0 ? Math.max(0, rxBytesValue - (Number(prevSince.rxBytes) || 0)) : 0;
    const txDelta = secs > 0 ? Math.max(0, txBytesValue - (Number(prevSince.txBytes) || 0)) : 0;
    const rxBpsTotal = secs > 0 ? rxDelta / secs : 0;
    const txBpsTotal = secs > 0 ? txDelta / secs : 0;

    this.counterRows = [
      row('接收报文', shownPair('inReceives', ['ip', 'ip6']), rxPacketDelta, packetRate(perSec(rxPacketDelta))),
      row('发送报文', shownPair('outRequests', ['ip', 'ip6']), txPacketDelta, packetRate(perSec(txPacketDelta))),
      {
        name: '接收字节',
        current: bytes(rxBytesValue),
        delta: rxDelta > 0 ? '+' + bytes(rxDelta) : '0',
        rate: rate(rxBpsTotal),
        value: rxBytesValue,
        deltaValue: rxDelta,
        seconds: secs
      },
      {
        name: '发送字节',
        current: bytes(txBytesValue),
        delta: txDelta > 0 ? '+' + bytes(txDelta) : '0',
        rate: rate(txBpsTotal),
        value: txBytesValue,
        deltaValue: txDelta,
        seconds: secs
      },
      row('报头错误', shownPair('inHdrErrors', ['ip', 'ip6']), headerErrorDelta, packetRate(perSec(headerErrorDelta))),
      row('丢弃报文', shownPair('inDiscards', ['ip', 'ip6']) + shownPair('outDiscards', ['ip', 'ip6']),
        dropDelta, packetRate(perSec(dropDelta))),
      row('UDP 接收错误', shownPair('inErrors', ['udp', 'udp6']), udpErrorDelta, packetRate(perSec(udpErrorDelta))),
      row('TCP 重置', shownPair('outRsts', ['tcp', 'tcp6']), tcpResetDelta, packetRate(perSec(tcpResetDelta))),
      row('地址错误', shownPair('inAddrErrors', ['ip', 'ip6']), addrErrorDelta, packetRate(perSec(addrErrorDelta)))
    ];

    const stats = [];
    const rx4 = shown('ip', 'inReceives');
    const rx6 = shown('ip6', 'inReceives');
    /* 协议栈作用域内才列出该族的行；TCP/UDP/ICMP 已在 shownPair 里按族过滤。 */
    if (this.familyAllowed(4)) stats.push({ name: 'IPv4', rx: rx4, tx: shown('ip', 'outRequests'), color: 'var(--accent)' });
    if (this.familyAllowed(6)) stats.push({ name: 'IPv6', rx: rx6, tx: shown('ip6', 'outRequests'), color: 'var(--green)' });
    stats.push(
      { name: 'TCP', rx: shownPair('inSegs', ['tcp', 'tcp6']), tx: shownPair('outSegs', ['tcp', 'tcp6']), color: 'var(--blue)' },
      { name: 'UDP', rx: shownPair('inDatagrams', ['udp', 'udp6']), tx: shownPair('outDatagrams', ['udp', 'udp6']), color: 'var(--purple)' },
      { name: 'ICMP', rx: shownPair('inMsgs', ['icmp', 'icmp6']), tx: shownPair('outMsgs', ['icmp', 'icmp6']), color: 'var(--amber)' }
    );
    /* 条形长度按全部列出协议里的最大接收数归一：以前在 push TCP/UDP/ICMP 之前就算
       maxRx，回显服务这类 TCP 报文多于 IPv4 行的场景下比例整个失真。 */
    const maxRx = Math.max(1, ...stats.map(item => item.rx));
    this.protocolStats = stats.map(item => ({ ...item, pct: Math.min(100, Math.round(item.rx / maxRx * 100)) }));

    if (counters) this.lastCounters = counters;
    /* 记账锚点只在真正产生采样的路径上推进；清零路径要把累计基线重新对齐，
       否则下一次采样会把“清零前的量”再算一遍增量。 */
    this.prevTotals = sinceBytes;
    if (emitRates) this.counterSampleAt = at;
  }

  pushProtoTraffic(now, counters, seconds) {
    if (!counters) return;
    const tcp = (counters.tcp || {}).inSegs || 0;
    const tcp6 = (counters.tcp6 || {}).inSegs || 0;
    const udp = (counters.udp || {}).inDatagrams || 0;
    const udp6 = (counters.udp6 || {}).inDatagrams || 0;
    const icmp = (counters.icmp || {}).inMsgs || 0;
    const icmp6 = (counters.icmp6 || {}).inMsgs || 0;
    const current = { tcp: tcp + tcp6, udp: udp + udp6, icmp: icmp + icmp6 };
    const previous = this.protoTrafficPrev;
    this.protoTrafficPrev = current;
    if (!previous) return;
    /* 分母必须是本次采样的真实间隔，且只接受可信窗口；旧实现用
       Math.max(0.2, seconds) 兜底，暂停恢复时会把几分钟的段数折成一秒。 */
    const span = Number(seconds);
    if (!(span > MIN_SAMPLE_INTERVAL && span <= MAX_SAMPLE_INTERVAL)) return;
    const perSec = (cur, old) => Math.max(0, Math.round((cur - old) / span));
    this.protoTraffic.labels.push(stamp(now));
    this.protoTraffic.tcp.push(perSec(current.tcp, previous.tcp));
    this.protoTraffic.udp.push(perSec(current.udp, previous.udp));
    this.protoTraffic.icmp.push(perSec(current.icmp, previous.icmp));
    for (const key of ['labels', 'tcp', 'udp', 'icmp']) {
      if (this.protoTraffic[key].length > PROTO_POINTS) {
        this.protoTraffic[key].splice(0, this.protoTraffic[key].length - PROTO_POINTS);
      }
    }
  }

  /* 原始计数器之和（不含结转、不扣清零），用于“系统层面实际读数”。
     速率来自本次采样被接受的聚合值，而不是曲线最后一点——曲线点在作废帧上
     会留白，最后一点未必等于当前速率。rxRate/txRate 一律是 Mbps 数值。 */
  rawTotals() {
    const adapters = this.base ? this.base.adapters : [];
    let rxBytes = 0;
    let txBytes = 0;
    for (const adapter of adapters) {
      if (adapter.type === '回环' || adapter.id === 'lo') continue;
      rxBytes += adapter.rxBytes || 0;
      txBytes += adapter.txBytes || 0;
    }
    const aggregate = this.aggregateRate || { rxBps: 0, txBps: 0 };
    return {
      rxBytes,
      txBytes,
      rxBps: aggregate.rxBps || 0,
      txBps: aggregate.txBps || 0,
      rxRate: mbps(aggregate.rxBps),
      txRate: mbps(aggregate.txBps)
    };
  }

  /* 界面读取的累计与速率：
     rxBytes/txBytes  = 账本口径（原始计数器 + 复位结转 - 手动清零）；
     rxRawBytes       = 系统原始读数；
     rxRate/txRate    = Mbps 数值（不量化），rxBps/txBps = 字节/秒；
     sinceAt/bootAt   = 起算时间，即本次开机的真实时刻；
     clearedAdapters  = 有几块网卡被单独清零（聚合值因此是混合口径）。 */
  publicTotals() {
    const raw = this.rawTotals();
    const since = this.sinceTotals();
    const protocol = this.protocolSince();
    const bootAt = this.bootAt || 0;
    const iso = ms => ms ? new Date(ms).toISOString() : null;
    return {
      rxBytes: since.rxBytes,
      txBytes: since.txBytes,
      rxRawBytes: raw.rxBytes,
      txRawBytes: raw.txBytes,
      rxBps: raw.rxBps,
      txBps: raw.txBps,
      rxRate: raw.rxRate,
      txRate: raw.txRate,
      rateValid: Boolean(this.aggregateRate && this.aggregateRate.valid),
      sampleSeconds: Number(this.aggregateRate && this.aggregateRate.seconds) || 0,
      bootAt: iso(bootAt),
      bootSource: this.bootSource || '',
      sinceAt: iso(bootAt),
      scope: since.cleared ? 'mixed' : 'boot',
      clearedAdapters: since.cleared,
      lastClearAt: iso(since.latestClear),
      counterResets: since.resets,
      lastCounterReset: iso(since.lastReset),
      /* 网络统计页（协议计数器）自己的起算口径，与网卡累计互不牵连。 */
      counterSinceAt: iso(protocol.manualAt || bootAt),
      counterManualAt: iso(protocol.manualAt),
      counterCarries: protocol.carries,
      /* 兼容旧字段名：现在表示“聚合累计的起算时间”，即开机时刻。 */
      resetAt: iso(bootAt)
    };
  }

  /* ----------------------------------------------------------- snapshot */
  activityPublic() {
    const list = this.store.get('activity', []);
    return (Array.isArray(list) ? list : []).slice(0, 12).map((item, i) => ({
      id: item.id || String(i + 1),
      icon: item.icon || 'info',
      tone: item.tone || 'info',
      text: cleanText(item.text, 300),
      at: item.at || null,
      time: item.at ? relativeTime(new Date(item.at).toISOString()) : cleanText(item.time || '', 30)
    }));
  }

  recordActivity(icon, tone, text) {
    if (this.disposed) return;
    const entry = {
      id: 'act-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      icon, tone, text: cleanText(text, 300), at: Date.now()
    };
    this.store.activity(entry);
    this.emitEvent('activity.changed', { activity: this.activityPublic() });
    return entry;
  }

  /* 持久化/引擎类错误会先写活动账本，而账本本身也靠同一个 store。写盘失败时
     如果不加约束就是「记录失败 → 再记一条 → 再失败」的递归，所以这里：
     1) 用 writingActivity 门卫挡住重入；
     2) 同一句话只提示一次，界面和日志都能看到，但不刷屏。 */
  recordActivityOnce(icon, tone, text) {
    if (this.disposed || this.writingActivity) return;
    this.activityOnce = this.activityOnce || new Set();
    const key = String(text || '');
    if (this.activityOnce.has(key)) return;
    this.activityOnce.add(key);
    this.writingActivity = true;
    try { this.recordActivity(icon, tone, text); } finally { this.writingActivity = false; }
  }

  publicScan() {
    return {
      ...this.scan,
      results: this.scan.results.map(row => ({ ...row })),
      cancelled: Boolean(this.scan.cancelled)
    };
  }

  about() {
    const sys = this.systemPublic() || {};
    return {
      name: 'NetDeck',
      version: this.version,
      electron: this.electronVersion,
      node: process.versions.node,
      platform: process.platform,
      os: sys.os || (os.type() + ' ' + os.release()),
      hostname: sys.hostname || os.hostname(),
      npcap: Boolean(sys.npcap),
      npcapPath: sys.npcapPath || null,
      admin: Boolean(sys.admin),
      dataDir: this.userData,
      captureDir: this.capture.captureDir(),
      engine: this.engineInfo()
    };
  }

  lanIMService() {
    const config = this.lanIM.getConfig();
    const running = this.lanIM.getState().running;
    const port = Number(config.port) || 2425;
    return {
      id: 'lanim', name: '局域网通讯', short: 'LAN·IM', icon: 'message', tone: 'accent', role: 'server',
      desc: '自动发现同网段设备，提供加密消息、离线补发与点对点文件传输。',
      port: String(port), endpoint: 'UDP ' + port + ' · TCP ' + (port + 1) + '/' + (port + 2),
      requestedPort: String(port), listening: running ? String(port) : '—',
      status: running ? 'running' : 'stopped', link: running ? '监听中' : '—',
      auto: config.autoStart !== false, uptime: '—', conns: 0, sent: 0, rx: '—', tx: '—', rxBytes: 0, txBytes: 0,
      config: { port }, lanIM: true
    };
  }

  servicesPublic() {
    return [this.lanIMService()].concat(this.services.getPublic());
  }

  servicesSummary() {
    const summary = this.services.getSummary();
    const service = this.lanIMService();
    return {
      running: summary.running + (service.status === 'running' ? 1 : 0),
      conns: summary.conns,
      rxBytes: summary.rxBytes,
      txBytes: summary.txBytes
    };
  }

  publicSnapshot() {
    const base = this.base;
    const services = this.servicesPublic();
    const settings = this.store.get('settings', {});
    return {
      real: true,
      version: this.version,
      time: new Date().toISOString(),
      startedAt: this.startedAt,
      cached: !this.liveSnapshotAt && !!this.cachedAt,
      snapshotAt: this.liveSnapshotAt || this.cachedAt || 0,
      engine: this.engineInfo(),
      capabilities: this.capabilities(),
      system: this.systemPublic(),
      adapters: this.decoratedAdapters(),
      bindings: this.bindingsPublic(),
      routes: this.routesPublic(),
      neighbors: this.neighborsPublic(),
      ports: this.portsPublic(),
      counters: base ? base.counters : null,
      counterRows: this.counterRows,
      protocolStats: this.protocolStats,
      protoTraffic: this.protoTraffic,
      traffic: this.traffic,
      trafficByAdapter: this.trafficByAdapterObject(),
      totals: this.publicTotals(),
      services,
      serviceLogs: this.services.getLogs(),
      serviceSummary: this.servicesSummary(),
      mappings: this.mappings.getPublic(),
      sessions: this.terminal.getPublic(),
      savedConnections: this.terminalSaved(),
      knownHosts: this.terminal.knownHostsList(),
      capture: this.capture.publicState(),
      send: this.sender.publicState(),
      sendRecent: this.sender.history(),
      macResults: this.macResults,
      macScan: { ...this.macScan },
      scan: this.publicScan(),
      pingResults: this.pingResults,
      pingRunning: !!this.pingJob,
      pingState: { ...this.pingState },
      batchPing: this.batchPingPayload(),
      tcping: this.tcpingPayload(),
      activity: this.activityPublic(),
      settings,
      about: this.about()
    };
  }

  /* ---------------------------------------------------------- mutations */
  assertWindowsCapability(kind) {
    if (kind === 'mutation' && !IS_WINDOWS) {
      throw new Error('该操作系统操作仅在 Windows 桌面版可用（当前为 Linux 开发预览）。');
    }
    if (kind === 'mutation' && this.base && !this.base.system.admin) {
      throw new Error('该操作需要管理员权限。请以管理员身份重新启动 NetDeck。');
    }
  }

  async bindingAdd(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && (params.adapterId || params.ifIndex));
    const ip = String((params && params.ip) || '').trim().replace(/^\[|\]$/g, '');
    const family = net.isIP(ip);
    if (family !== 4 && family !== 6) throw new Error('IPv4 / IPv6 地址格式无效');
    this.requireStack([ip], '地址绑定');
    if (family === 6) {
      let prefix = Number(params && params.prefixLength);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) prefix = 64;
      if ((adapter.ipv6List || []).some(entry => entry.ip.toLowerCase() === ip.toLowerCase())) {
        throw new Error('该地址已存在于 ' + adapter.short + '，无需重复绑定。');
      }
      const result = await this.bridgeRequest('addBinding', { ip, ifIndex: adapter.ifIndex, prefixLength: prefix });
      const contexts = this.store.get('bindingContexts', {});
      contexts[adapter.id + '|' + ip] = {
        context: 0,
        boot: this.bootMarker(),
        ifIndex: adapter.ifIndex,
        adapterId: adapter.id,
        guid: adapter.guid,
        ip,
        prefixLength: prefix,
        family: 6,
        persistent: true,
        at: new Date().toISOString()
      };
      this.store.set('bindingContexts', contexts);
      this.recordActivity('ip', 'ok', 'IPv6 地址 ' + ip + '/' + prefix + ' 已应用到 ' + adapter.short);
      await this.refreshInterface(adapter.ifIndex).catch(() => { });
      this.scheduleReconcile();
      return { ip, prefixLength: prefix, family: 6, adapterId: adapter.id, context: Number(result.context) || 0 };
    }
    let mask = String((params && params.mask) || '').trim();
    if (!mask && Number.isFinite(Number(params && params.prefixLength))) {
      mask = prefixToMask(Number(params.prefixLength));
    }
    maskToPrefix(mask);
    if (adapter.ipv4 && adapter.ipv4.some(entry => entry.ip === ip)) {
      throw new Error('该地址已存在于 ' + adapter.short + '，无需重复绑定。');
    }
    const result = await this.bridgeRequest('addBinding', { ip, mask, ifIndex: adapter.ifIndex });
    const contexts = this.store.get('bindingContexts', {});
    contexts[adapter.id + '|' + ip] = {
      context: Number(result.context) || 0,
      boot: this.bootMarker(),
      ifIndex: adapter.ifIndex,
      adapterId: adapter.id,
      guid: adapter.guid,
      ip,
      mask,
      persistent: true,
      at: new Date().toISOString()
    };
    this.store.set('bindingContexts', contexts);
    this.recordActivity('ip', 'ok', 'IP 绑定 ' + ip + '/' + maskToPrefix(mask) + ' 已应用到 ' + adapter.short);
    await this.refreshInterface(adapter.ifIndex).catch(() => { });
    this.scheduleReconcile();
    return { ip, mask, adapterId: adapter.id, context: Number(result.context) || 0 };
  }

  /* 多地址绑定：按起始/终止/递增展开，逐条写入持久配置；单条失败不会
     回滚已成功的地址，但会把失败地址和错误码一并返回，由界面明确展示。 */
  async bindingAddRange(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && (params.adapterId || params.ifIndex));
    let mask = String((params && params.mask) || '').trim();
    if (!mask && Number.isFinite(Number(params && params.prefixLength))) {
      mask = prefixToMask(Number(params.prefixLength));
    }
    maskToPrefix(mask);
    const expanded = expandRange(params && params.start, params && params.end, params && params.step, 256);
    if (expanded.error) throw new Error(expanded.error);
    this.requireFamily(4, '多地址绑定', '起始/终止/递增按 IPv4 地址展开');
    const existing = new Set((adapter.ipv4 || []).map(entry => entry.ip));
    const skipped = expanded.ips.filter(ip => existing.has(ip));
    const targets = expanded.ips.filter(ip => !existing.has(ip));
    if (!targets.length) {
      throw new Error('所选范围内的地址已全部存在于 ' + adapter.short + '，无需重复绑定。');
    }
    const result = await this.bridgeRequest('addBindings', {
      ips: targets,
      mask,
      ifIndex: adapter.ifIndex
    }, { timeout: 15000 + targets.length * 600 });
    const contexts = this.store.get('bindingContexts', {});
    const added = Array.isArray(result && result.added) ? result.added : [];
    const failed = Array.isArray(result && result.failed) ? result.failed : [];
    for (const item of added) {
      const ip = String(item.ip || '');
      if (!ipv4(ip)) continue;
      contexts[adapter.id + '|' + ip] = {
        context: Number(item.context) || 0,
        boot: this.bootMarker(),
        ifIndex: adapter.ifIndex,
        adapterId: adapter.id,
        guid: adapter.guid,
        ip,
        mask,
        persistent: true,
        at: new Date().toISOString()
      };
    }
    this.store.set('bindingContexts', contexts);
    if (!added.length && failed.length) {
      const first = failed[0];
      throw new Error('全部地址绑定失败：' + (first.error || ('错误码 ' + first.code)));
    }
    this.recordActivity('ip', failed.length ? 'warn' : 'ok',
      '多地址绑定 · ' + adapter.short + ' · 成功 ' + added.length + ' · 失败 ' + failed.length + ' · 已存在跳过 ' + skipped.length);
    await this.refreshInterface(adapter.ifIndex).catch(() => { });
    this.scheduleReconcile();
    return {
      adapterId: adapter.id,
      mask,
      prefix: maskToPrefix(mask),
      step: expanded.step,
      total: expanded.ips.length,
      added: added.map(item => item.ip),
      failed,
      skipped
    };
  }

  async bindingRemove(params) {
    this.assertWindowsCapability('mutation');
    const ip = String((params && params.ip) || '').trim().replace(/^\[|\]$/g, '');
    const family = net.isIP(ip);
    if (family !== 4 && family !== 6) throw new Error('IPv4 / IPv6 地址格式无效');
    this.requireStack([ip], '删除绑定');
    const same = item => family === 6
      ? item.ip.toLowerCase() === ip.toLowerCase()
      : item.ip === ip;
    const binding = (this.base ? this.base.bindings : []).find(item =>
      same(item) && (!params.adapterId || String(item.adapterId) === String(params.adapterId)));
    if (!binding) throw new Error('找不到该地址绑定记录');
    if (binding.primary && !(params && params.force)) {
      throw new Error('这是网卡的主地址，删除可能立即中断网络。请传入 force 确认，或在系统网络设置中修改。');
    }
    const adapter = this.requireAdapter(binding.adapterId || binding.ifIndex);
    const contexts = this.store.get('bindingContexts', {});
    const key = adapter.id + '|' + binding.ip;
    const record = contexts[key] || contexts[adapter.id + '|' + ip];
    /* 只信任本次开机写入的 NTE context；重启后旧 context 可能已被系统
       分配给别的地址，盲调 DeleteIPAddress 会误删他人地址。 */
    const context = this.bindingContextActive(record) ? Number(record.context) || 0 : 0;
    const result = await this.bridgeRequest('removeBinding', {
      guid: adapter.guid,
      ifIndex: adapter.ifIndex,
      ip: binding.ip,
      context
    });
    delete contexts[key];
    if (contexts[adapter.id + '|' + ip]) delete contexts[adapter.id + '|' + ip];
    this.store.set('bindingContexts', contexts);
    this.recordActivity('ip', 'warn', '已删除 ' + adapter.short + ' 上的地址 ' + binding.ip + '（' + (result.method || 'system') + '）');
    await this.refreshInterface(adapter.ifIndex).catch(() => { });
    this.scheduleReconcile();
    return result;
  }

  async bindingClearManaged() {
    this.assertWindowsCapability('mutation');
    const contexts = this.store.get('bindingContexts', {});
    const keys = Object.keys(contexts);
    if (!keys.length) return { removed: 0, failed: [] };
    const removed = [];
    const failed = [];
    const touched = new Set();
    for (const key of keys) {
      const item = contexts[key];
      if (!this.bindingContextActive(item)) {
        delete contexts[key];
        continue;
      }
      try {
        const adapter = this.base && this.base.adapters.find(a => a.id === item.adapterId);
        await this.bridgeRequest('removeBinding', {
          guid: (adapter && adapter.guid) || item.guid,
          ifIndex: item.ifIndex,
          ip: item.ip,
          context: item.context
        });
        delete contexts[key];
        removed.push(item.ip);
        if (item.ifIndex) touched.add(Number(item.ifIndex));
      } catch (err) {
        failed.push({ ip: item.ip, error: err.message });
      }
    }
    this.store.set('bindingContexts', contexts);
    this.recordActivity('ip', failed.length ? 'warn' : 'ok',
      '清除 NetDeck 管理的地址 · 成功 ' + removed.length + ' · 失败 ' + failed.length);
    /* 清除通常只涉及一两个接口：逐个回读受影响的接口，比重新读整份快照便宜。 */
    for (const ifIndex of touched) await this.refreshInterface(ifIndex).catch(() => { });
    this.scheduleReconcile();
    return { removed: removed.length, failed };
  }

  /* 地址面板一次提交新增/删除。新增地址使用逐条掩码，删除只允许非主地址；
     部分成功时把每一项的结果原样返回，避免界面误报“全部完成”。 */
  async bindingApply(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const addRaw = Array.isArray(params && params.add) ? params.add : [];
    const removeRaw = Array.isArray(params && params.remove) ? params.remove : [];
    if (!addRaw.length && !removeRaw.length) throw new Error('没有待应用的地址变更');
    this.requireStack([].concat(addRaw, removeRaw).map(item => item && item.ip), '批量绑定');
    const current = new Set((adapter.ipv4 || []).map(entry => entry.ip));
    const seen = new Set(current);
    const add = [];
    const failed = [];
    for (const item of addRaw) {
      const ip = String((item && item.ip) || '').trim();
      let mask = String((item && item.mask) || '').trim();
      if (!mask && Number.isFinite(Number(item && item.prefixLength))) mask = prefixToMask(Number(item.prefixLength));
      if (!ipv4(ip)) { failed.push({ ip, error: 'IPv4 地址格式无效' }); continue; }
      try { maskToPrefix(mask); } catch (err) { failed.push({ ip, error: err.message }); continue; }
      if (seen.has(ip)) { failed.push({ ip, error: '地址已存在或重复提交' }); continue; }
      seen.add(ip);
      add.push({ ip, mask });
    }
    const remove = [];
    const removeFailed = [];
    for (const item of removeRaw) {
      const ip = String((item && item.ip) || '').trim();
      if (!ipv4(ip)) { removeFailed.push({ ip, error: 'IPv4 地址格式无效' }); continue; }
      const binding = (this.base ? this.base.bindings : []).find(row =>
        row.ip === ip && String(row.adapterId) === String(adapter.id));
      if (!binding) { removeFailed.push({ ip, error: '当前网卡上找不到该地址' }); continue; }
      if (binding.primary) { removeFailed.push({ ip, error: '主地址不能在应用内删除' }); continue; }
      remove.push(binding);
    }
    let addResult = { added: [], failed: [] };
    if (add.length) {
      addResult = await this.bridgeRequest('addBindings', {
        entries: add,
        ifIndex: adapter.ifIndex
      }, { timeout: 15000 + add.length * 600 });
    }
    const added = Array.isArray(addResult.added) ? addResult.added : [];
    const addFailed = (Array.isArray(addResult.failed) ? addResult.failed : []).concat(failed);
    const contexts = this.store.get('bindingContexts', {});
    for (const item of added) {
      const ip = String(item.ip || '');
      if (!ipv4(ip)) continue;
      const mask = String(item.mask || (add.find(entry => entry.ip === ip) || {}).mask || '');
      contexts[adapter.id + '|' + ip] = {
        context: Number(item.context) || 0,
        boot: this.bootMarker(),
        ifIndex: adapter.ifIndex,
        adapterId: adapter.id,
        guid: adapter.guid,
        ip,
        mask,
        persistent: true,
        at: new Date().toISOString()
      };
    }
    this.store.set('bindingContexts', contexts);
    const removed = [];
    for (const binding of remove) {
      const key = adapter.id + '|' + binding.ip;
      /* 与 bindingRemove 同一口径：只有本次开机写入且仍匹配的 context 才能用，
         否则重启后旧行号可能已指向别的地址。 */
      const record = contexts[key];
      const context = this.bindingContextActive(record) ? Number(record.context) || 0 : 0;
      try {
        await this.bridgeRequest('removeBinding', {
          guid: adapter.guid,
          ifIndex: adapter.ifIndex,
          ip: binding.ip,
          context
        });
        delete contexts[key];
        removed.push(binding.ip);
      } catch (err) {
        removeFailed.push({ ip: binding.ip, error: err.message });
      }
    }
    this.store.set('bindingContexts', contexts);
    const changeCount = added.length + removed.length;
    this.recordActivity('ip', (addFailed.length || removeFailed.length) ? 'warn' : 'ok',
      '应用接口地址 · ' + adapter.short + ' · 新增 ' + added.length + ' · 删除 ' + removed.length +
      ' · 失败 ' + (addFailed.length + removeFailed.length));
    await this.refreshInterface(adapter.ifIndex).catch(() => { });
    this.scheduleReconcile();
    return {
      adapterId: adapter.id,
      added: added.map(item => item.ip),
      failed: addFailed,
      removed,
      removeFailed,
      changed: changeCount
    };
  }

  /* 接口配置写入的唯一出口。一次往返提交本次要求的全部改动（桥接内部共享同一个
     CIM 配置对象，逐项执行并回报逐项结果），同时让桥接只回读受影响的那一个接口，
     引擎据此原位替换缓存视图；地址、路由、邻居等没直接问过的段落随后在后台合并
     一次全量快照核对，所以界面不会因为走缓存而偏离现实。 */
  async applyConfig(adapter, ops, options) {
    if (!adapter || !adapter.ifIndex) throw new Error('网卡索引无效');
    let response;
    try {
      response = await this.bridgeRequest('applyConfig',
        { ifIndex: adapter.ifIndex, ops: ops || [] },
        { timeout: (options && options.timeout) || 30000 });
    } catch (err) {
      /* 桥接会在异常中说明是否已回滚。这里不能 patch 缓存或记录成功；旧快照也
         不可信，交给后台全量核对，同时把操作上下文交给 invoke 的错误响应。 */
      this.invalidateCache('ports');
      this.scheduleReconcile();
      if (err && typeof err === 'object') {
        err.code = err.code || 'APPLY_CONFIG_FAILED';
        err.operation = 'applyConfig';
        err.ifIndex = adapter.ifIndex;
      }
      throw err;
    }
    const results = Array.isArray(response && response.results) ? response.results : [];
    const failed = results.find(item => item && item.ok === false && item.required !== false);
    if (failed) {
      const error = new Error(failed.error || ('配置操作失败：' + failed.kind));
      error.code = 'APPLY_CONFIG_PARTIAL';
      error.operation = 'applyConfig';
      error.ifIndex = adapter.ifIndex;
      error.results = results;
      throw error;
    }
    const fresh = this.patchAdapter(response && response.adapter) || adapter;
    this.invalidateCache('ports');
    this.scheduleReconcile();
    return {
      fresh,
      results,
      note: String((response && response.bindingNote) || ''),
      rebound: Array.isArray(response && response.reboundContexts) ? response.reboundContexts : []
    };
  }

  /* 桥接补回来的运行期地址是新建的行，行号和登记在册的旧值不同；不跟着更新的话，
     之后删除这条地址只能退回 netsh 兜底。桥接的守卫跑在 restore 项之后，它最后确认
     的行号才是当前有效的，所以调用方要在 applyRestoreResults 之后再套用一次。 */
  applyReboundContexts(adapter, rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!adapter || !list.length) return;
    const contexts = this.store.get('bindingContexts', {}) || {};
    let touched = false;
    for (const item of list) {
      const key = adapter.id + '|' + String((item && item.ip) || '');
      if (!contexts[key]) continue;
      const context = Number(item && item.context) || 0;
      contexts[key].persistent = true;
      contexts[key].at = new Date().toISOString();
      touched = true;
      if (!context || contexts[key].context === context) continue;
      contexts[key].context = context;
    }
    if (touched) this.store.set('bindingContexts', contexts);
  }

  configResult(results, kind) {
    const row = (results || []).find(item => item && item.kind === kind);
    return row || null;
  }

  /* 只回读受影响的那一个接口。整份快照要遍历路由、邻居、端口和全部网卡，而增删
     一条地址只落在一个接口上，不值得为它付整份快照的代价。 */
  async refreshInterface(ifIndex) {
    if (!ifIndex) return null;
    const raw = await this.bridgeRequest('interface', { ifIndex }, { timeout: 20000 });
    return this.patchAdapter(raw);
  }

  /* 旧版本用 AddIPAddress 建立的运行时地址不持久：改静态地址或切 DHCP 都会把它们
     抹掉。登记在册的这类地址随同本次写入一起提交，由桥接在同一事务里补回。
     新版本写入的地址已是持久配置，不走 restore，而是留在静态地址列表里。 */
  managedEntriesFor(adapter) {
    const contexts = this.store.get('bindingContexts', {}) || {};
    return Object.values(contexts)
      .filter(item => item && !item.persistent && this.bindingContextActive(item) &&
        String(item.adapterId) === String(adapter.id) && ipv4(item.ip))
      .map(item => ({ ip: item.ip, mask: item.mask }));
  }

  /* 持久地址在切 DHCP 时同样会被清掉，需要随切换动作一起补回。 */
  persistentEntriesFor(adapter) {
    const contexts = this.store.get('bindingContexts', {}) || {};
    return Object.values(contexts)
      .filter(item => item && item.persistent &&
        String(item.adapterId) === String(adapter.id) && ipv4(item.ip))
      .map(item => ({ ip: item.ip, mask: item.mask }));
  }

  applyRestoreResults(adapter, row) {
    if (!row) return { added: [], failed: [] };
    if (!row.ok) return { added: [], failed: [{ ip: '', error: row.error || '运行时地址恢复失败' }] };
    const data = row.data || {};
    const added = Array.isArray(data.added) ? data.added : [];
    const skipped = Array.isArray(data.skipped) ? data.skipped : [];
    const failed = Array.isArray(data.failed) ? data.failed : [];
    if (added.length) {
      const contexts = this.store.get('bindingContexts', {}) || {};
      for (const item of added) {
        const key = adapter.id + '|' + item.ip;
        if (!contexts[key]) continue;
        contexts[key].context = Number(item.context) || 0;
        contexts[key].persistent = true;
        contexts[key].at = new Date().toISOString();
      }
      this.store.set('bindingContexts', contexts);
    }
    /* added 是重新建立的，skipped 是写入后仍在原位的——两者都是“这个运行时地址
       现在还生效”，界面按同一个口径统计。 */
    return { added: added.map(item => item.ip).concat(skipped), failed };
  }

  async adapterSetDns(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    if (!adapter.ifIndex) throw new Error('网卡索引无效');
    const auto = Boolean(params && params.auto);
    let servers = [];
    if (!auto) {
      const raw = Array.isArray(params && params.servers) ? params.servers : [];
      servers = Array.from(new Set(raw.map(value => String(value || '').trim().replace(/^\[|\]$/g, '')).filter(Boolean)));
      if (!servers.length) throw new Error('手动模式至少需要一个 DNS 服务器');
      if (servers.length > 8) throw new Error('最多配置 8 个 DNS 服务器');
      const bad = servers.find(value => !ipFamily(value));
      if (bad) throw new Error('DNS 服务器地址无效：' + bad);
      this.requireStack(servers, 'DNS 服务器');
    }
    await this.applyConfig(adapter, [{ kind: 'dns', auto, servers, required: true }]);
    this.recordActivity('ip', 'ok',
      'DNS 配置 · ' + adapter.short + ' · ' + (auto ? '自动获取（DHCP）' : servers.join(', ')));
    return { adapterId: adapter.id, auto, servers };
  }

  async adapterSetWins(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    if (!adapter.ifIndex) throw new Error('网卡索引无效');
    const primary = String((params && params.primary) || '').trim();
    const secondary = String((params && params.secondary) || '').trim();
    for (const [label, value] of [['主 WINS', primary], ['备用 WINS', secondary]]) {
      if (value && !ipv4(value)) throw new Error(label + '服务器地址无效');
    }
    if (secondary && !primary) throw new Error('填写备用 WINS 前请先填写主 WINS');
    this.requireStack([primary, secondary], 'WINS 服务器');
    await this.applyConfig(adapter, [{ kind: 'wins', primary, secondary, required: true }]);
    this.recordActivity('ip', 'ok',
      'WINS 配置 · ' + adapter.short + ' · ' + (primary ? [primary, secondary].filter(Boolean).join(', ') : '已清空'));
    return { adapterId: adapter.id, primary, secondary };
  }

  async adapterSetMetric(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const metric = Number(params && params.metric);
    if (!Number.isInteger(metric) || metric < 1 || metric > 9999) throw new Error('接口跃点必须是 1 到 9999 之间的整数');
    await this.applyConfig(adapter, [{ kind: 'metric', metric, required: true }]);
    this.recordActivity('ip', 'ok', '接口跃点 · ' + adapter.short + ' · ' + metric);
    return { adapterId: adapter.id, metric };
  }

  async adapterSetNetbios(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const mode = Number(params && params.mode);
    if (![0, 1, 2].includes(mode)) throw new Error('NetBIOS 模式必须是默认、启用或禁用');
    await this.applyConfig(adapter, [{ kind: 'netbios', mode, required: true }]);
    const label = mode === 1 ? '已启用' : mode === 2 ? '已禁用' : '默认（跟随 DHCP）';
    this.recordActivity('ip', 'ok', 'NetBIOS · ' + adapter.short + ' · ' + label);
    return { adapterId: adapter.id, mode };
  }

  async adapterSetSuffix(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const suffix = String((params && params.suffix) || '').trim();
    if (suffix.length > 253) throw new Error('DNS 后缀不能超过 253 个字符');
    if (suffix && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(suffix)) throw new Error('DNS 后缀只能包含字母、数字、点和连字符');
    await this.applyConfig(adapter, [{ kind: 'suffix', suffix, required: true }]);
    this.recordActivity('ip', 'ok', 'DNS 后缀 · ' + adapter.short + ' · ' + (suffix || '已清空'));
    return { adapterId: adapter.id, suffix };
  }
  /* 主地址修改要重建该接口的持久静态地址列表，因此把其他持久地址一并提交，
     避免像 netsh set address 那样清掉辅助地址；旧版本遗留的运行时地址登记在册，
     随同本次写入在同一个事务里补回（补回后同样转为持久配置）。整条链路只有一次桥接往返。 */
  async adapterSetPrimary(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    if (!adapter.ifIndex) throw new Error('网卡索引无效');
    const ip = String((params && params.ip) || '').trim();
    let mask = String((params && params.mask) || '').trim();
    if (!mask && Number.isFinite(Number(params && params.prefixLength))) {
      mask = prefixToMask(Number(params.prefixLength));
    }
    if (!ipv4(ip)) throw new Error('IPv4 地址格式无效');
    maskToPrefix(mask);
    this.requireStack([ip], '主地址');
    const addresses = Array.isArray(adapter.ipv4) ? adapter.ipv4 : [];
    const oldPrimary = addresses.find(row => row.primary) || addresses[0] || null;
    if (addresses.some(row => row.ip === ip && (!oldPrimary || row.ip !== oldPrimary.ip))) {
      throw new Error('该地址已存在于 ' + adapter.short + '，不能重复作为主地址');
    }
    const managed = this.managedEntriesFor(adapter);
    const managedIps = new Set(managed.map(item => item.ip));
    const entries = [{ ip, mask }];
    for (const row of addresses) {
      if (!row || !ipv4(row.ip)) continue;
      if (row.ip === ip) continue;
      if (oldPrimary && row.ip === oldPrimary.ip) continue;
      if (managedIps.has(row.ip)) continue;
      entries.push({ ip: row.ip, mask: row.mask });
    }
    const gateways = (Array.isArray(adapter.gateways) ? adapter.gateways : [])
      .filter(item => item && ipv4(item.gateway))
      .map(item => ({ gateway: item.gateway, metric: Number(item.metric) || 0 }));
    const ops = [{ kind: 'static', entries, gateways, required: true }];
    if (managed.length) ops.push({ kind: 'restore', entries: managed });
    const { fresh, results, note, rebound } = await this.applyConfig(adapter, ops,
      { timeout: 30000 + managed.length * 600 });
    const written = this.configResult(results, 'static');
    const restored = this.applyRestoreResults(fresh, this.configResult(results, 'restore'));
    this.applyReboundContexts(fresh, rebound);
    const reboot = Boolean(written && written.data && written.data.rebootRequired);
    this.recordActivity('ip', (reboot || note) ? 'warn' : 'ok',
      '主地址 · ' + adapter.short + ' · ' + ip + '/' + maskToPrefix(mask) + (reboot ? ' · 需重启生效' : '') + (note ? ' · ' + note : ''));
    return {
      adapterId: adapter.id,
      ip,
      mask,
      mode: 'static',
      addresses: entries.length,
      rebootRequired: reboot,
      restored: restored.added,
      restoreFailed: restored.failed,
      bindingNote: note
    };
  }

  /* 切 DHCP 会抹掉静态与运行时地址，所以恢复项与切换动作合并在一次事务里提交：
     旧版运行时地址和新版持久地址都要补回，补回后一律是持久配置。 */
  async adapterSetDhcp(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    if (!adapter.ifIndex) throw new Error('网卡索引无效');
    this.requireFamily(4, 'IPv4 自动获取（DHCP）', '它把网卡的 IPv4 配置交给 DHCP 服务器');
    const managed = this.managedEntriesFor(adapter).concat(this.persistentEntriesFor(adapter));
    const ops = [{ kind: 'dhcp', required: true }];
    if (managed.length) ops.push({ kind: 'restore', entries: managed });
    const { fresh, results, note, rebound } = await this.applyConfig(adapter, ops,
      { timeout: 30000 + managed.length * 600 });
    const written = this.configResult(results, 'dhcp');
    const restored = this.applyRestoreResults(fresh, this.configResult(results, 'restore'));
    this.applyReboundContexts(fresh, rebound);
    const reboot = Boolean(written && written.data && written.data.rebootRequired);
    this.recordActivity('ip', (reboot || note) ? 'warn' : 'ok',
      '切换 DHCP · ' + adapter.short + (reboot ? ' · 需重启生效' : '') + (note ? ' · ' + note : ''));
    return {
      adapterId: adapter.id,
      mode: 'dhcp',
      rebootRequired: reboot,
      restored: restored.added,
      restoreFailed: restored.failed,
      bindingNote: note
    };
  }


  requireAdapter(value) {
    if (!this.base) throw new Error('尚未读取到网卡列表，请刷新后重试。');
    const adapters = this.base.adapters;
    const found = adapters.find(a => String(a.id) === String(value)) ||
      adapters.find(a => String(a.ifIndex) === String(value)) ||
      adapters.find(a => String(a.short) === String(value));
    if (!found) throw new Error('找不到所选网卡');
    return found;
  }

  async routeAdd(params) {
    this.assertWindowsCapability('mutation');
    const destination = String((params && (params.dest || params.destination)) || '').trim().replace(/^\[|\]$/g, '');
    const family = net.isIP(destination);
    if (family !== 4 && family !== 6) throw new Error('目标网络格式无效');
    const adapter = this.requireAdapter((params && params.adapterId) || (params && params.ifIndex));
    const type = String((params && params.type) || '静态');
    let gateway = String((params && params.gateway) || '在链路上').trim().replace(/^\[|\]$/g, '');
    if (type === '直连' || !gateway) gateway = '在链路上';
    this.requireStack([destination, gateway], '路由');
    const metric = clamp(params.metric == null ? 25 : params.metric, 1, 9999);
    if (family === 6) {
      let prefix = Number(params && params.prefixLength);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) throw new Error('IPv6 路由必须提供 0-128 的前缀长度');
      if (gateway !== '在链路上' && net.isIP(gateway) !== 6) throw new Error('IPv6 网关地址格式无效');
      await this.bridgeRequest('addRoute', {
        dest: destination,
        prefixLength: prefix,
        gateway,
        ifIndex: adapter.ifIndex,
        metric,
        family: 6
      });
      this.recordActivity('route', 'ok', '添加 IPv6 路由 ' + destination + '/' + prefix + ' → ' + gateway + ' · ' + adapter.short);
      await this.refreshSnapshot().catch(() => { });
      return { dest: destination, prefix, metric, family: 6, ifIndex: adapter.ifIndex, adapterId: adapter.id };
    }
    let prefix = Number(params && params.prefixLength);
    let mask = String((params && params.mask) || '').trim();
    if (!mask) {
      if (!Number.isFinite(prefix)) throw new Error('请提供子网掩码或前缀长度');
      mask = prefixToMask(prefix);
    }
    prefix = maskToPrefix(mask);
    if (gateway !== '在链路上' && !ipv4(gateway)) throw new Error('网关地址格式无效');
    await this.bridgeRequest('addRoute', {
      dest: destination,
      mask,
      gateway,
      ifIndex: adapter.ifIndex,
      metric
    });
    this.recordActivity('route', 'ok', '添加路由 ' + destination + '/' + prefix + ' → ' + gateway + ' · ' + adapter.short);
    await this.refreshSnapshot().catch(() => { });
    return { dest: destination, mask, prefix, metric, ifIndex: adapter.ifIndex, adapterId: adapter.id };
  }

  async routeRemove(params) {
    this.assertWindowsCapability('mutation');
    const routes = this.base ? this.base.routes : [];
    let route = null;
    if (params && params.id) route = routes.find(r => String(r.id) === String(params.id));
    if (!route && params) {
      route = routes.find(r => r.dest === params.dest && r.ifIndex === Number(params.ifIndex) &&
        (params.metric == null || Number(r.metric) === Number(params.metric)) &&
        (r.gateway === params.gateway || (!params.gateway && r.gateway === '在链路上')));
    }
    if (!route) throw new Error('找不到要删除的路由，请刷新路由表后重试。');
    const metric = Number(route.metric);
    if (!Number.isInteger(metric) || metric < 0 || metric > 0xffffffff) {
      throw new Error('路由度量无效，请刷新路由表后重试。');
    }
    this.requireStack([route.dest, route.gateway], '删除路由');
    if (route.type === '默认' && !(params && params.force)) {
      throw new Error('删除默认路由会立即断开网络。请传入 force 确认。');
    }
    await this.bridgeRequest('deleteRoute', {
      dest: route.dest,
      mask: route.mask,
      prefixLength: route.prefixLength,
      gateway: route.gateway,
      ifIndex: route.ifIndex,
      metric,
      family: route.family
    });
    this.recordActivity('route', 'warn', '删除路由 ' + route.dest + '/' + route.prefixLength + ' → ' + route.gateway + ' · ' + route.iface);
    await this.refreshSnapshot().catch(() => { });
    return { id: route.id };
  }

  async macApply(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const mac = normalizeMac(params && params.mac);
    if (!mac) throw new Error('MAC 地址必须包含 12 位十六进制字符');
    if (/^00-00-00-00-00-00$/.test(mac) || /^FF-FF-FF-FF-FF-FF$/.test(mac)) throw new Error('不能使用全零或广播 MAC 地址');
    const result = await this.bridgeRequest('setMac', { guid: adapter.guid, mac }, { timeout: 90000 });
    this.recordActivity('mac', 'warn', adapter.short + ' 的 MAC 已改为 ' + (result.mac || mac) + (result.note ? ' · ' + result.note : ''));
    return result;
  }

  async macRestore(params) {
    this.assertWindowsCapability('mutation');
    const adapter = this.requireAdapter(params && params.adapterId);
    const result = await this.bridgeRequest('restoreMac', { guid: adapter.guid }, { timeout: 90000 });
    this.recordActivity('mac', 'ok', adapter.short + ' 的 MAC 已恢复为 ' + (result.mac || adapter.originalMac || '—') + (result.note ? ' · ' + result.note : ''));
    return result;
  }

  async macScanRun(params) {
    if (this.macScan.active) throw new Error('已有网段扫描正在进行');
    const start = String((params && params.start) || '').trim();
    const end = String((params && params.end) || '').trim();
    if (!ipv4(start) || !ipv4(end)) throw new Error('扫描起止地址必须是有效的 IPv4 地址');
    this.requireFamily(4, '网段扫描', '它用 ARP 请求和 ICMPv4 回显探测同网段主机');
    const toNumber = value => ((ipv4(value)[0] << 24) | (ipv4(value)[1] << 16) | (ipv4(value)[2] << 8) | ipv4(value)[3]) >>> 0;
    const total = toNumber(end) - toNumber(start) + 1;
    if (total <= 0) throw new Error('终止地址必须大于或等于起始地址');
    if (total > 4096) throw new Error('单次最多扫描 4096 个地址');
    const strategy = ['arp-icmp', 'arp', 'icmp'].includes(params && params.strategy) ? params.strategy : 'arp-icmp';
    let adapter = null;
    try {
      if (params && params.adapterId) adapter = this.requireAdapter(params.adapterId);
    } catch {
      adapter = null;
    }
    const sourceIp = adapter && adapter.ip && adapter.ip !== '—' ? adapter.ip : '';
    this.macScan = { active: true, start, end, strategy, progress: 3, error: '', startedAt: Date.now(), found: 0, total, hosts: 0, hostError: '' };
    this.emitEvent('mac.state', { macScan: { ...this.macScan } });
    const estimate = Math.max(4000, Math.ceil(total / 32) * 2600 + 4000);
    const progressTimer = setInterval(() => {
      if (!this.macScan.active) return;
      const elapsed = Date.now() - this.macScan.startedAt;
      const next = Math.min(94, Math.max(3, Math.round((elapsed / estimate) * 100)));
      /* 名称解析阶段已经把进度推到 96 以上，计时器不能把它倒着拉回去。 */
      if (next > this.macScan.progress) this.macScan.progress = next;
      this.emitEvent('mac.progress', { macScan: { ...this.macScan } });
    }, 800);
    if (progressTimer.unref) progressTimer.unref();
    try {
      const raw = await this.bridgeRequest('scanSubnet', { start, end, strategy, sourceIp }, { timeout: Math.min(300000, estimate + 45000) });
      /* PowerShell 5.1 会把单元素数组解包成标量；只有一台主机的网段
         不能因此被判成“0 台”。 */
      const rows = raw == null ? [] : (Array.isArray(raw) ? raw : [raw]);
      const neighbors = this.base ? this.base.neighbors : [];
      const byIp = new Map(neighbors.map(item => [item.ip, item]));
      const results = rows.map(item => {
        let ip = '';
        let mac = '';
        if (typeof item === 'string') {
          const parts = item.split('|');
          ip = parts[0];
          mac = parts[1] || '';
        } else if (item && typeof item === 'object') {
          ip = item.ip || '';
          mac = item.mac || '';
        }
        const neighbor = byIp.get(ip);
        const finalMac = mac && mac !== '—' ? scanMac(mac) : (neighbor ? scanMac(neighbor.mac) : '—');
        return {
          ip,
          mac: finalMac,
          vendor: vendorForMac(finalMac),
          host: neighbor && neighbor.host ? neighbor.host : '—',
          group: '—',
          user: '—',
          status: 'up',
          iface: neighbor ? neighbor.iface : '—'
        };
      }).filter(row => row.ip);
      /* 系统 ARP 缓存里已有、但本次 ARP 探测超时的同网段主机也纳入结果。
         只接受有效 MAC 且状态不是 Unreachable/Incomplete 的条目。 */
      const seenIp = new Set(results.map(row => row.ip));
      const firstInt = toNumber(start);
      const lastInt = toNumber(end);
      for (const neighbor of neighbors) {
        const n = ipv4ToInt(neighbor.ip);
        if (n == null || n < firstInt || n > lastInt || seenIp.has(neighbor.ip)) continue;
        if (/Unreachable|Incomplete/i.test(String(neighbor.state || ''))) continue;
        const mac = scanMac(neighbor.mac);
        if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) continue;
        seenIp.add(neighbor.ip);
        results.push({
          ip: neighbor.ip,
          mac,
          vendor: vendorForMac(mac),
          host: '—',
          group: '—',
          user: '—',
          status: 'up',
          iface: neighbor.iface || '—'
        });
      }
      results.sort((a, b) => toNumber(a.ip) - toNumber(b.ip));
      /* 先把响应主机推给界面：名称解析是另一件事，慢也不能压住已经发现的主机。 */
      this.macResults = results.slice();
      this.macScan.progress = 96;
      this.emitEvent('mac.state', { macResults: this.macResults, macScan: { ...this.macScan } });
      this.macScan.hosts = await this.resolveScanHosts(results);
      this.macResults = results;
      this.macScan.active = false;
      this.macScan.progress = 100;
      this.macScan.found = this.macResults.length;
      this.macScan.error = '';
      this.emitEvent('mac.state', { macResults: this.macResults, macScan: { ...this.macScan } });
      this.recordActivity('scan', 'ok', '网段扫描完成 · ' + start + ' — ' + end + ' · 发现 ' + this.macResults.length + ' 台主机');
      return { start, end, total, strategy, sourceIp, found: this.macResults.length, hosts: this.macScan.hosts, results: this.macResults };
    } catch (err) {
      this.macScan.active = false;
      this.macScan.progress = 0;
      this.macScan.error = err.message || String(err);
      this.emitEvent('mac.state', { macResults: this.macResults, macScan: { ...this.macScan } });
      throw err;
    } finally {
      clearInterval(progressTimer);
    }
  }

  /* 主机名 / 工作组 / 登录用户，三条互相独立的来源同时进行：
     1. 桥接 NetBIOS 节点状态 + 反向 DNS（一次 64 台，硬截止）；
     2. 无凭据 SMB2 + NTLMSSP 挑战里的计算机名（对端关闭 NetBIOS 时仍有效）；
     3. NetAPI NetWkstaGetInfo / NetWkstaUserEnum（工作组和登录用户，需要
        对端管理员凭据，和原版 IPOP 的行为一致）。
     三条路径都只填空值，谁先回来都不会覆盖别人；每完成一批就刷新界面。单项
     失败只丢那一项的名称，不影响已经显示的主机。 */
  async resolveScanHosts(results) {
    const CHUNK = 64;
    const targets = results.slice(0, 128);
    const byIp = new Map(targets.map(row => [row.ip, row]));
    let bridgeError = '';
    let lastLive = 0;
    const countHosts = () => targets.reduce((sum, row) => sum + (row.host && row.host !== '—' ? 1 : 0), 0);
    const missing = value => !value || value === '—';
    const mergeFound = (row, found) => {
      let gained = false;
      if (found.host && missing(row.host)) {
        row.host = String(found.host).slice(0, 200);
        gained = true;
      }
      if (found.group && missing(row.group)) row.group = String(found.group).slice(0, 64);
      if (found.user && missing(row.user)) row.user = String(found.user).slice(0, 64);
      return gained;
    };
    const refresh = progress => {
      this.macScan.hosts = countHosts();
      if (progress) this.macScan.progress = Math.max(this.macScan.progress, progress);
      if (!this.macScan.active || this.disposed) return;
      this.emitEvent('mac.state', { macResults: this.macResults, macScan: { ...this.macScan } });
    };
    const liveRefresh = () => {
      /* 128 台主机逐台刷新会把渲染层打满；250ms 合并一次足够。 */
      const now = Date.now();
      if (now - lastLive < 250) return;
      lastLive = now;
      refresh(97);
    };

    /* 先启动 SMB 探测：它不经过 PowerShell，和桥接的 NetBIOS 查询并行。 */
    const smbTask = this.smbResolver
      ? this.smbResolver(targets.map(row => row.ip), {
        concurrency: 24,
        timeoutMs: 1200,
        deadlineMs: 4500,
        onResult: item => {
          if (!item || !item.host || this.disposed) return;
          const row = byIp.get(item.ip);
          if (!row) return;
          if (mergeFound(row, item)) liveRefresh();
        }
      }).catch(err => {
        this.logger && this.logger('[mac] smb name probe failed: ' + ((err && err.message) || err));
        return [];
      })
      : Promise.resolve([]);

    /* NetAPI 也放在独立进程里并行执行；对端没有 445/139 时脚本会直接跳过。 */
    const hostInfoTask = (this.isWindows && this.system && typeof this.system.hostInfo === 'function')
      ? this.system.hostInfo(targets.map(row => row.ip), {
        /* 对端没有管理员权限时 NetAPI 往往要等到 2–3 秒才返回拒绝；
           单台预算压到 1 秒并提高并发，126 台网段的补充查询也能在
           几秒内收尾，不会把已经解析完的扫描拖住。 */
        budgetMs: 1000,
        concurrency: 32,
        timeout: 12000
      }).then(info => {
        const rows = info == null ? [] : (Array.isArray(info) ? info : [info]);
        rows.forEach(found => {
          const row = found && found.ip ? byIp.get(found.ip) : null;
          if (!row) return;
          mergeFound(row, found);
        });
        refresh(98);
      }).catch(err => {
        this.logger && this.logger('[mac] hostinfo batch failed: ' + ((err && err.message) || err));
      })
      : Promise.resolve();

    for (let offset = 0; offset < targets.length; offset += CHUNK) {
      if (this.disposed) break;
      const rows = targets.slice(offset, offset + CHUNK);
      try {
        const info = await this.bridgeRequest('resolveHosts',
          { ips: rows.map(row => row.ip), netbios: true, budgetMs: 2500 }, { timeout: 9000 });
        const infoRows = info == null ? [] : (Array.isArray(info) ? info : [info]);
        const lookup = new Map(infoRows.map(entry => [entry.ip, entry]));
        rows.forEach(row => {
          const found = lookup.get(row.ip);
          if (found) mergeFound(row, found);
        });
      } catch (err) {
        bridgeError = (err && err.message) || String(err);
        this.logger && this.logger('[mac] host resolution batch failed: ' + bridgeError);
      }
      if (!this.macScan.active) break;
      const done = Math.min(targets.length, offset + CHUNK);
      refresh(96 + Math.round((done / targets.length) * 2));
    }

    await smbTask;
    await hostInfoTask;
    if (!this.disposed) {
      refresh(99);
      const resolved = countHosts();
      this.macScan.hostError = bridgeError && !resolved ? bridgeError : '';
      return resolved;
    }
    return countHosts();
  }

  async scanStart(params) {
    if (this.scan.active) throw new Error('已有端口扫描正在运行');
    const host = String((params && params.host) || '').trim().replace(/^\[|\]$/g, '');
    if (!host) throw new Error('请输入目标主机');
    this.requireStack([host], '端口扫描');
    const range = String((params && params.range) || '').trim();
    const ports = this.scanner.parseRange(range);
    this.scan = {
      active: true, host, range, progress: 0, error: '', scanned: 0, total: ports.length,
      open: 0, results: [], startedAt: Date.now(), finishedAt: 0, cancelled: false
    };
    this.emitEvent('scan.state', { scan: this.publicScan() });
    const options = {
      timeout: clamp(params.timeout == null ? 650 : params.timeout, 150, 5000),
      /* 全端口扫描用更高并发压缩总耗时；仍限制在 128 个并发连接以内。 */
      concurrency: clamp(params.concurrency == null ? (ports.length > 8192 ? 128 : 64) : params.concurrency, 1, 128)
    };
    const job = this.scanner.scan(host, range, options).then(result => {
      this.scan.results = result.open;
      this.scan.open = result.open.length;
      this.scan.cancelled = result.cancelled;
      this.scan.active = false;
      this.scan.progress = 100;
      this.emitEvent('scan.state', { scan: this.publicScan() });
      if (!result.cancelled) {
        this.recordActivity('scan', 'ok', '端口扫描 ' + host + ' · ' + range + ' · 开放 ' + result.open.length + ' / ' + result.total);
      }
      return this.publicScan();
    }).catch(err => {
      this.scan.active = false;
      this.scan.error = err.message || String(err);
      this.emitEvent('scan.state', { scan: this.publicScan() });
      throw err;
    });
    job.catch(() => { });
    return { started: true, host, range };
  }

  scanCancel() {
    const cancelled = this.scanner.cancel();
    return { cancelled };
  }

  /* 端口表走常驻缓存：整表枚举要遍历 TCP/UDP 端点并映射进程名，是桥接里较贵的
     一类。连点“刷新”或在途请求未回时的重复请求都复用同一次系统读取；带 force
     一定穿透缓存重新读，界面不会因此看到假数据。 */
  async portsRefresh(params) {
    const raw = await this.cachedRequest('ports', 'ports',
      { force: Boolean(params && params.force) }, { timeout: 30000 }, PORTS_CACHE_MS);
    const rows = raw == null ? [] : (Array.isArray(raw) ? raw : [raw]);
    /* 首帧快照还没落地（或失败）时 this.base 为 null：以前直接写 this.base.ports，
       点“刷新”就抛 TypeError。空结果也是真实结果，必须覆盖旧行并推送事件。 */
    if (this.base) {
      this.base.ports = rows.map((p, i) => ({
        id: String(p.id || i + 1),
        proto: p.proto === 'UDP' ? 'UDP' : 'TCP',
        local: cleanText(p.local, 80),
        remote: cleanText(p.remote || '*:*', 80),
        state: cleanText(p.state || '—', 32),
        pid: Number(p.pid) || 0,
        process: cleanText(p.process || '—', 80)
      }));
      this.emitEvent('ports.state', { ports: this.portsPublic() });
    }
    return this.portsPublic();
  }

  /* Ping 逐条返回：每一轮只向桥接层要一个 ICMP echo，拿到结果立刻推事件，
     因此界面不会等整批结束才出现行。桥接调用被 ping 的 timeout 占用，但
     与原来的整批调用是同一代价，且用户随时可以停止。 */
  pingPayload() {
    return {
      pingResults: this.pingResults,
      target: this.pingState.target,
      source: this.pingState.source,
      running: this.pingState.running,
      stopping: this.pingState.stopping,
      stopped: this.pingState.stopped,
      error: this.pingState.error,
      sent: this.pingState.sent,
      received: this.pingState.received,
      count: this.pingState.count,
      stats: this.pingState.stats,
      startedAt: this.pingState.startedAt,
      finishedAt: this.pingState.finishedAt
    };
  }

  /* IcmpSendEcho takes a numeric IPv4 address, while the target field also
     accepts host names and IPv6 literals. Resolve host names with the
     operating system's own resolver (the same one ping.exe uses). When a
     source address is pinned, resolve only the address family that source can
     actually reach, so an IPv6 source does not silently pick the A record. */
  resolvePingTarget(target, family, cancelled) {
    const text = String(target == null ? '' : target).trim().replace(/^\[|\]$/g, '');
    const isCancelled = () => Boolean(cancelled && cancelled());
    const literal = net.isIP(text);
    if (literal === 4 || literal === 6) return Promise.resolve(text);
    if (!IS_WINDOWS) return Promise.resolve(text);
    const wanted = family === 4 || family === 6 ? family : 0;
    return new Promise((resolve, reject) => {
      dns.lookup(text, { family: wanted }, (err, address, resolvedFamily) => {
        /* dns.lookup has no cancellation API. Discard late callbacks at the
           application boundary so an old startup can never launch a new ping. */
        if (isCancelled()) {
          const error = new Error('主机解析已取消');
          error.code = 'CANCELLED';
          reject(error);
          return;
        }
        if (err || (resolvedFamily !== 4 && resolvedFamily !== 6)) {
          const reason = err && (err.code === 'ENOTFOUND' ? '找不到该主机' : err.code || err.message);
          reject(new Error('无法解析主机 ' + text + (reason ? '（' + reason + '）' : '')));
          return;
        }
        resolve(address);
      });
    });
  }

  async pingRun(params) {
    const target = String((params && params.target) || '').trim();
    if (!target) throw new Error('请输入探测目标');
    const generation = ++this.pingGeneration;
    if (this.pingJob) {
      this.pingJob.cancelled = true;
      if (this.pingJob.cancelWait) this.pingJob.cancelWait();
      this.pingJob = null;
    }
    const source = normalizeSource(params && params.source);
    if (source && !addressFamilyOf(source)) throw new Error('源地址必须是合法的 IPv4 或 IPv6 地址');
    if (source) this.requireStack([source], 'Ping 源地址');
    let address;
    this.pingResolving = true;
    try {
      address = await this.resolvePingTarget(target, source ? addressFamilyOf(source) : 0,
        () => generation !== this.pingGeneration);
      if (generation !== this.pingGeneration) throw new Error('Ping 启动已取消');
    } finally {
      if (generation === this.pingGeneration) this.pingResolving = false;
    }
    this.requireStack([address], 'Ping 目标');
    const targetFamily = addressFamilyOf(address);
    if (source && targetFamily && targetFamily !== addressFamilyOf(source)) {
      throw new Error('源地址 ' + source + ' 与目标 ' + address + ' 不是同一地址族');
    }
    const count = normalizePingCount(params && params.count, 4);
    const size = clamp(params.size == null ? 32 : params.size, 0, 1400);
    const timeout = clamp(params.timeout == null ? 1000 : params.timeout, 100, 5000);
    const interval = clamp(params.interval == null ? 1000 : params.interval, 100, 5000);
    const stats = emptyPingStats();
    const job = { target, address, source, count, size, timeout, interval, cancelled: false, cancelWait: null, rows: [], stats, startedAt: Date.now() };
    this.pingJob = job;
    this.pingResults = [];
    this.pingState = {
      running: true,
      stopping: false,
      stopped: false,
      target,
      source,
      error: '',
      startedAt: job.startedAt,
      finishedAt: 0,
      sent: 0,
      received: 0,
      count,
      stats
    };
    this.emitEvent('ping.state', this.pingPayload());
    this.runPingJob(job).catch(err => {
      if (this.pingJob === job) this.pingJob = null;
      this.pingState.running = false;
      this.pingState.stopping = false;
      this.pingState.error = (err && err.message) || String(err);
      this.pingState.finishedAt = Date.now();
      this.emitEvent('ping.state', this.pingPayload());
    });
    return { started: true, target, address, source, count, interval, timeout };
  }

  /* 指定源地址时走系统 ping（-S），它同时支持 IPv4/IPv6 与作用域地址；
     未指定源地址时仍走 IcmpSendEcho/Ping6 桥接，保留状态码精度。 */
  pingEcho(job) {
    return pingOnce({ target: job.address, size: job.size, timeout: job.timeout, source: job.source });
  }

  applyPingStats(stats, row) {
    const at = row.at || Date.now();
    stats.sent += 1;
    if (row.address) stats.address = row.address;
    if (row.ok) {
      stats.received += 1;
      stats.consecutiveFails = 0;
      stats.lastOkAt = at;
      if (stats.failSince) {
        stats.maxFailureMs = Math.max(stats.maxFailureMs, at - stats.failSince);
        stats.failSince = 0;
      }
      stats.lastStatus = '成功';
    } else {
      stats.failed += 1;
      stats.consecutiveFails += 1;
      stats.maxConsecutiveFails = Math.max(stats.maxConsecutiveFails, stats.consecutiveFails);
      if (!stats.failSince) stats.failSince = at;
      stats.maxFailureMs = Math.max(stats.maxFailureMs, at - stats.failSince);
      stats.lastFailAt = at;
      stats.lastStatus = row.statusText || '无响应';
    }
    stats.loss = stats.sent ? Math.round(stats.failed / stats.sent * 1000) / 10 : 0;
  }

  async runPingJob(job) {
    for (let seq = 1; job.count === 0 || seq <= job.count; seq += 1) {
      if (job.cancelled) break;
      if (seq > 1 && job.interval > 0) {
        const wait = job.interval - (Date.now() - (job.lastAt || 0));
        if (wait > 0) {
          await new Promise(resolve => {
            const timer = setTimeout(() => { job.cancelWait = null; resolve(); }, wait);
            job.cancelWait = () => { clearTimeout(timer); job.cancelWait = null; resolve(); };
          });
        }
        if (job.cancelled) break;
      }
      let row;
      try {
        if (job.source) {
          const reply = await this.pingEcho(job);
          const ok = Boolean(reply && reply.ok);
          row = {
            seq,
            target: job.target,
            size: job.size,
            ok,
            status: Number(reply && reply.status) || (ok ? 0 : -1),
            time: ok ? Number(reply && reply.timeMs) : null,
            timeMs: ok ? Number(reply && reply.timeMs) : null,
            ttl: ok && reply && reply.ttl != null ? Number(reply.ttl) : null,
            address: (reply && reply.address) || job.address,
            statusText: ok ? '成功' : ((reply && reply.error) || '无响应'),
            error: ok ? '' : ((reply && reply.error) || '无响应')
          };
        } else {
          const raw = await this.bridgeRequest('ping', { target: job.address, count: 1, size: job.size, timeout: job.timeout, interval: 0 }, { timeout: job.timeout + 8000 });
          /* A count=1 echo is a one-element array on the wire. Windows
             PowerShell unwraps that to a single JSON object when the bridge
             returns it, so accept the array, the { rows: [...] } envelope and
             the bare object. Treating the object as "no reply" made every
             streamed ping look like packet loss. */
          const rows = Array.isArray(raw) ? raw
            : raw && Array.isArray(raw.rows) ? raw.rows
              : raw && typeof raw === 'object' ? [raw] : [];
          const first = rows[0] || null;
          const ok = Boolean(first && first.ok);
          const family = addressFamilyOf(job.address);
          row = {
            seq,
            target: job.target,
            size: Number(first && first.size) || job.size,
            ok,
            status: Number(first && first.status) || (ok ? 0 : -1),
            time: ok ? Number(first && first.timeMs) : null,
            timeMs: ok ? Number(first && first.timeMs) : null,
            ttl: ok && first && first.ttl != null ? Number(first.ttl) : null,
            address: (first && first.address) || job.address,
            statusText: pingStatusText(family, first && first.status, ok),
            error: ok ? '' : (first && first.error) || ''
          };
        }
      } catch (err) {
        row = {
          seq,
          target: job.target,
          size: job.size,
          ok: false,
          status: -1,
          time: null,
          timeMs: null,
          ttl: null,
          address: job.address,
          statusText: (err && err.message) || String(err),
          error: (err && err.message) || String(err)
        };
      }
      /* A newer run (or an explicit clear) may have replaced this job while
         the echo was in flight. Never let the stale result overwrite it. */
      if (job.cancelled || this.pingJob !== job) break;
      row.at = Date.now();
      job.lastAt = row.at;
      this.applyPingStats(job.stats, row);
      job.rows.push(row);
      this.pingResults = job.rows.slice();
      this.pingState.stats = job.stats;
      this.pingState.sent = job.rows.length;
      this.pingState.received = job.stats.received;
      if (job.cancelled) break;
      this.emitEvent('ping.state', this.pingPayload());
    }
    if (this.pingJob !== job) return { target: job.target, sent: job.rows.length, received: 0, stopped: true };
    const stopped = job.cancelled || (job.count > 0 && job.rows.length < job.count);
    if (this.pingJob === job) this.pingJob = null;
    this.pingState.running = false;
    this.pingState.stopping = false;
    this.pingState.stopped = stopped;
    this.pingState.sent = job.rows.length;
    this.pingState.received = job.stats.received;
    this.pingState.stats = job.stats;
    this.pingState.finishedAt = Date.now();
    this.emitEvent('ping.state', this.pingPayload());
    if (this.pingState.received) {
      this.recordActivity('crosshair', 'ok', 'Ping ' + job.target + ' · ' + this.pingState.received + ' / ' + job.rows.length + ' 响应' + (stopped ? '（已停止）' : ''));
    } else if (job.rows.length) {
      this.recordActivity('crosshair', 'warn', 'Ping ' + job.target + ' 无响应' + (stopped ? '（已停止）' : ''));
    }
    return { target: job.target, sent: job.rows.length, received: this.pingState.received, stopped };
  }

  pingStop() {
    this.pingGeneration++;
    this.pingResolving = false;
    const job = this.pingJob;
    if (!job) return { stopped: false, running: false };
    job.cancelled = true;
    if (job.cancelWait) job.cancelWait();
    this.pingState.stopping = true;
    this.emitEvent('ping.state', this.pingPayload());
    return { stopped: true, running: true };
  }

  pingClear() {
    this.pingGeneration++;
    this.pingResolving = false;
    const job = this.pingJob;
    /* 运行中不允许清空；但已请求停止的任务可以立刻摘除，否则清空按钮在
       “停止 → 清空”这个最常见的手势里会静默失效（在途回显最长可达数秒）。 */
    if (job && !job.cancelled) return this.pingPayload();
    if (job) this.pingJob = null;
    this.pingResults = [];
    this.pingState = { running: false, stopping: false, stopped: false, target: '', source: '', error: '', startedAt: 0, finishedAt: 0, sent: 0, received: 0, count: 0, stats: emptyPingStats() };
    return this.pingPayload();
  }

  /* ------------------------------------------------------ batch ping */
  batchPingPayload() {
    return Object.assign({}, this.batchState, { rows: this.batchRows });
  }

  persistBatchConfig(patch) {
    try {
      this.services.setConfig('batchping', patch || {});
    } catch (err) {
      this.logger && this.logger('[batchping] 保存配置失败: ' + (err && err.message));
    }
  }

  batchPingStart(params) {
    if (this.batchJob) {
      this.batchJob.stop();
      this.batchJob = null;
    }
    const expanded = expandTargets(params && params.targets, 1024);
    if (!expanded.targets.length) {
      const detail = expanded.invalid.length ? '（无法解析：' + expanded.invalid.slice(0, 4).join('、') + '）' : '';
      throw new Error('没有可探测的目标，请填写 IP、IP 段（192.168.1.10-30）、CIDR 或主机名' + detail);
    }
    this.requireStack(expanded.targets, '批量 Ping 目标');
    const source = normalizeSource(params && params.source);
    if (source && !addressFamilyOf(source)) throw new Error('源地址必须是合法的 IPv4 或 IPv6 地址');
    if (source) this.requireStack([source], '批量 Ping 源地址');
    const disabled = Array.from(new Set((Array.isArray(params && params.disabled) ? params.disabled : [])
      .map(value => String(value == null ? '' : value).trim())
      .filter(Boolean)));
    const count = normalizePingCount(params && params.count, 4);
    const size = clamp(params && params.size == null ? 32 : params.size, 0, 1400);
    const timeout = clamp(params && params.timeout == null ? 1000 : params.timeout, 100, 10000);
    const interval = clamp(params && params.interval == null ? 1000 : params.interval, 100, 10000);
    const workers = clamp(params && params.workers == null ? 16 : params.workers, 1, 64);
    /* 目标列表、参数与禁用状态在每次开始时落盘，重启后由界面直接回填。 */
    this.persistBatchConfig({
      targets: String((params && params.targets) || ''),
      count, size, timeout, interval, workers, source, disabled
    });
    const runner = new BatchPingRunner({
      targets: expanded.targets,
      count,
      size,
      timeout,
      interval,
      workers,
      source,
      disabled,
      onUpdate: (state, row) => {
        if (this.batchJob !== runner) return;
        this.batchState = state;
        if (row) {
          this.batchRows[row.idx] = row;
          this.emitEvent('batch.row', { row, batch: state });
        } else {
          this.emitEvent('batch.state', { batch: Object.assign({}, state, { rows: this.batchRows }) });
        }
      },
      onDone: payload => {
        if (this.batchJob !== runner) return;
        this.batchJob = null;
        this.batchState = payload;
        this.batchRows = payload.rows;
        this.emitEvent('batch.done', { batch: this.batchPingPayload() });
        const received = payload.rows.filter(row => row.received).length;
        this.recordActivity('crosshair', received ? 'ok' : 'warn', '批量 Ping · ' + payload.total + ' 台目标 · ' + received + ' 台有响应' + (payload.stopped ? '（已停止）' : ''));
      }
    });
    this.batchJob = runner;
    this.batchRows = runner.rows;
    this.batchState = runner.summary();
    this.emitEvent('batch.state', { batch: this.batchPingPayload() });
    runner.run().catch(() => { });
    return {
      started: true,
      batch: this.batchPingPayload(),
      targets: expanded.targets,
      invalid: expanded.invalid,
      notes: expanded.notes,
      truncated: expanded.truncated,
      source,
      disabled
    };
  }

  batchPingToggle(params) {
    const target = String((params && params.target) || '').trim();
    if (!target) throw new Error('缺少要禁用的目标');
    const disabled = !!(params && params.disabled);
    let row = null;
    if (this.batchJob) row = this.batchJob.setDisabled(target, disabled);
    if (!row) {
      row = this.batchRows.find(item => String(item.host).trim().toLowerCase() === target.toLowerCase()) || null;
      if (row) {
        row.disabled = disabled;
        if (disabled) {
          if (row.state === 'pending' || row.state === 'running') row.state = 'disabled';
        } else if (row.state === 'disabled') {
          row.state = 'pending';
        }
        this.batchState = Object.assign({}, this.batchState, {
          disabled: this.batchRows.filter(item => item.disabled).length,
          done: this.batchRows.filter(item => ['ok', 'fail', 'partial', 'stopped', 'disabled'].includes(item.state)).length
        });
      }
    }
    this.persistBatchConfig({
      disabled: this.batchRows.filter(item => item.disabled).map(item => item.host)
    });
    this.emitEvent('batch.state', { batch: this.batchPingPayload() });
    return { row, batch: this.batchPingPayload() };
  }

  batchPingStop() {
    const runner = this.batchJob;
    if (!runner) return { stopped: false, batch: this.batchPingPayload() };
    runner.stop();
    this.batchState = Object.assign({}, runner.summary(), { stopping: true });
    this.emitEvent('batch.state', { batch: this.batchPingPayload() });
    return { stopped: true, running: true };
  }

  batchPingClear() {
    if (this.batchJob) return this.batchPingPayload();
    this.batchState = { running: false, stopping: false, stopped: false, error: '', startedAt: 0, finishedAt: 0, total: 0, done: 0, sent: 0, received: 0, count: 0 };
    this.batchRows = [];
    return this.batchPingPayload();
  }

  /* ----------------------------------------------------------- tcping */
  tcpingPayload() {
    return {
      tcpingResults: this.tcpingRows,
      target: this.tcpingState.target,
      port: this.tcpingState.port,
      source: this.tcpingState.source,
      running: this.tcpingState.running,
      stopping: this.tcpingState.stopping,
      stopped: this.tcpingState.stopped,
      error: this.tcpingState.error,
      sent: this.tcpingState.sent,
      received: this.tcpingState.received,
      failed: this.tcpingState.failed,
      loss: this.tcpingState.loss,
      count: this.tcpingState.count,
      stats: this.tcpingState.stats,
      startedAt: this.tcpingState.startedAt,
      finishedAt: this.tcpingState.finishedAt
    };
  }

  persistTcpingConfig(patch) {
    try {
      this.services.setConfig('tcping', patch || {});
    } catch (err) {
      this.logger && this.logger('[tcping] 保存配置失败: ' + (err && err.message));
    }
  }

  async tcpingStart(params) {
    const generation = ++this.tcpingGeneration;
    if (this.tcpingJob) {
      this.tcpingJob.stop();
      this.tcpingJob = null;
    }
    const targets = parseTcpingTargets(params && params.target);
    if (!targets.length) throw new Error('请输入探测目标（IP 地址或域名）');
    for (const item of targets) {
      if (!validTcpingTarget(item)) throw new Error('目标地址只能是 IPv4 / IPv6 地址或域名：' + item);
    }
    const target = targets.join(', ');
    const port = normalizeTcpingPort(params && params.port, 0);
    if (!port) throw new Error('端口必须是 1-65535 的整数');
    const source = normalizeSource(params && params.source);
    if (source && !addressFamilyOf(source)) throw new Error('源地址必须是合法的 IPv4 或 IPv6 地址');
    if (source) this.requireStack([source], 'TCPing 源地址');
    /* 字面量地址逐个做协议栈/地址族守卫；域名只在单目标时预解析，
       多目标列表交给 runner 每轮解析，避免导入几百个域名时卡在启动阶段。 */
    let address = '';
    for (const item of targets) {
      const family = addressFamilyOf(item);
      if (family) {
        this.requireStack([item], 'TCPing 目标');
        if (source && family !== addressFamilyOf(source)) {
          throw new Error('源地址 ' + source + ' 与目标 ' + item + ' 不是同一地址族');
        }
        if (!address) address = item;
      } else if (targets.length === 1) {
        this.tcpingResolving = true;
        try {
          address = await this.resolvePingTarget(item, source ? addressFamilyOf(source) : 0,
            () => generation !== this.tcpingGeneration);
          if (generation !== this.tcpingGeneration) throw new Error('TCPing 启动已取消');
        } finally {
          if (generation === this.tcpingGeneration) this.tcpingResolving = false;
        }
        this.requireStack([address], 'TCPing 目标');
        if (source && addressFamilyOf(address) !== addressFamilyOf(source)) {
          throw new Error('源地址 ' + source + ' 与目标 ' + address + ' 不是同一地址族');
        }
      }
    }
    const count = normalizePingCount(params && params.count, 4);
    const timeout = clamp(params && params.timeout == null ? 1000 : params.timeout, 100, 10000);
    const interval = clamp(params && params.interval == null ? 1000 : params.interval, 100, 10000);
    /* 目标、端口与参数在每次开始时落盘，重启后由界面直接回填。 */
    this.persistTcpingConfig({ target, targetPort: port, count, timeout, interval, source });
    const runner = new TcpingRunner({
      target,
      port,
      count,
      timeout,
      interval,
      source,
      onUpdate: summary => {
        if (this.tcpingJob !== runner) return;
        this.tcpingState = Object.assign({}, summary, { stopping: summary.running && runner.cancelled });
        this.tcpingRows = runner.rows;
        this.emitEvent('tcping.state', this.tcpingPayload());
      },
      onDone: payload => {
        if (this.tcpingJob !== runner) return;
        this.tcpingJob = null;
        this.tcpingState = Object.assign({}, payload, { running: false, stopping: false });
        this.tcpingRows = payload.rows;
        this.emitEvent('tcping.state', this.tcpingPayload());
        this.recordActivity('ports', payload.received ? 'ok' : 'warn',
          'TCPing ' + (targets.length > 1 ? targets.length + ' 个目标' : target) + ':' + port + ' · ' + payload.received + ' / ' + payload.sent + ' 次握手成功' + (payload.stopped ? '（已停止）' : ''));
      }
    });
    this.tcpingJob = runner;
    this.tcpingRows = [];
    this.tcpingState = Object.assign({}, runner.summary(), { stopping: false });
    this.emitEvent('tcping.state', this.tcpingPayload());
    runner.run().catch(() => { });
    return { started: true, target, address, port, source, count, timeout, interval, tcping: this.tcpingPayload() };
  }

  tcpingStop() {
    this.tcpingGeneration++;
    this.tcpingResolving = false;
    const runner = this.tcpingJob;
    if (!runner) return { stopped: false, running: false };
    runner.stop();
    this.tcpingState = Object.assign({}, this.tcpingState, { stopping: true });
    this.emitEvent('tcping.state', this.tcpingPayload());
    return { stopped: true, running: true };
  }

  tcpingClear() {
    this.tcpingGeneration++;
    this.tcpingResolving = false;
    const runner = this.tcpingJob;
    /* 与 Ping 一致：运行中拒绝清空，但已请求停止的任务可以立刻摘除。 */
    if (runner && !runner.cancelled) return this.tcpingPayload();
    if (runner) this.tcpingJob = null;
    this.tcpingRows = [];
    this.tcpingState = { running: false, stopping: false, stopped: false, target: '', port: 0, source: '', error: '', startedAt: 0, finishedAt: 0, sent: 0, received: 0, failed: 0, loss: 0, count: 0, stats: emptyTcpingStats() };
    return this.tcpingPayload();
  }

  /* ----------------------------------------------------------- forward */
  async mappingCreate(params) {
    this.requireStack([params && params.localIp, params && params.targetIp], '端口映射');
    const rule = await this.mappings.create(params || {});
    this.recordActivity('map', 'ok', '创建端口映射“' + rule.name + '” · ' + rule.proto + ' ' + rule.localIp + ':' + rule.localPort);
    return rule;
  }
  async mappingUpdate(params) {
    this.requireStack([params && params.localIp, params && params.targetIp], '端口映射');
    const rule = await this.mappings.update(params && params.id, params || {});
    this.recordActivity('map', 'ok', '更新端口映射“' + rule.name + '”');
    return rule;
  }
  async mappingRemove(params) {
    const result = await this.mappings.remove(params && params.id);
    this.recordActivity('map', 'warn', '删除端口映射规则');
    return result;
  }
  async mappingToggle(params) {
    const rule = await this.mappings.setEnabled(params && params.id, params && params.enabled);
    this.recordActivity('map', 'info', (params && params.enabled ? '启用' : '停用') + '端口映射“' + rule.name + '”');
    return rule;
  }

  /* ---------------------------------------------------------- services */
  async serviceStart(params) {
    const id = String((params && params.id) || '');
    if (id === 'lanim') {
      const result = await this.lanIM.start();
      if (result.ok) this.recordActivity('server', 'ok', '局域网通讯已启动 · 端口 ' + this.lanIM.getConfig().port);
      return result;
    }
    this.requireServiceStack(id);
    if (id === 'dhcp') this.requireFamily(4, 'DHCP 服务', 'BOOTP/DHCP 报文基于 IPv4');
    const result = await this.services.start(id);
    const service = this.services.getPublic().find(s => s.id === id);
    if (service) this.recordActivity('server', 'ok', service.name + ' 已启动' + (service.port !== '—' ? ' · 端口 ' + service.port : ''));
    return result;
  }
  async serviceStop(params) {
    const id = String((params && params.id) || '');
    if (id === 'lanim') {
      const result = await this.lanIM.stop(true);
      if (result.ok) this.recordActivity('server', 'warn', '局域网通讯已停止，并记住启动偏好');
      return { stopped: result.ok };
    }
    const stopped = await this.services.stop(id);
    const service = this.services.getPublic().find(s => s.id === id);
    if (stopped && service) this.recordActivity('server', 'warn', service.name + ' 已停止');
    return { stopped };
  }
  async serviceStopAll() {
    let count = await this.services.stopAll();
    const running = this.lanIM.getState().running;
    if (running || this.lanIM.getConfig().autoStart !== false) {
      const result = await this.lanIM.stop(true);
      if (result.ok && running) count += 1;
    }
    if (count) this.recordActivity('server', 'warn', '全部服务已停止（' + count + ' 个）');
    return { stopped: count };
  }
  async serviceConfig(params) {
    const id = String((params && params.id) || '');
    const input = (params && params.config) || {};
    this.requireStack([input.bind, input.target], '服务监听地址');
    this.services.setConfig(id, input);
    const services = this.servicesPublic();
    const service = services.find(s => s.id === id);
    this.emitEvent('services.state', { services, summary: this.servicesSummary() });
    if (service) this.recordActivity('server', 'info', service.name + ' 配置已保存');
    return { config: service ? service.config : null, service };
  }
  async serviceSend(params) {
    const id = String((params && params.id) || '');
    this.requireServiceStack(id);
    const result = await this.services.send(id, { payload: params && params.payload, mode: params && params.mode });
    this.emitEvent('services.state', { services: this.servicesPublic(), summary: this.servicesSummary() });
    this.recordActivity('server', 'info', result.summary || (id + ' 已发送 ' + result.bytes + ' 字节'));
    return { serviceId: id, ...result };
  }
  serviceClearLog(params) {
    this.services.clearLogs(params && params.id);
    return this.services.getLogs();
  }
  async serviceOpenFolder(params) {
    const id = String((params && params.id) || '');
    const config = this.services.getConfig(id);
    let target = config.root || config.logFile || '';
    if (params && params.kind === 'log') {
      /* 日志目录统一落在 logs 基目录（syslog 落盘文件也在其中），而不是服务的工作目录。 */
      target = this.services.logBase || path.join(this.userData, 'logs');
    } else {
      if (id === 'syslog') target = path.dirname(config.logFile || '');
      if (id === 'smtp') target = path.join(this.userData, 'service-data', 'smtp');
      if (id === 'ping') target = this.userData;
      if (id === 'tftp-client') target = path.join(this.userData, 'service-data', 'tftp-client');
      if (id === 'dhcp') target = path.join(this.userData, 'service-data', 'dhcp');
    }
    if (!target) target = path.join(this.userData, 'service-data', id);
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
    const opened = await this.openPath(target);
    return { path: target, opened };
  }

  async openPath(target) {
    if (typeof this.dialogs.openPath === 'function') {
      return this.dialogs.openPath(target);
    }
    return false;
  }

  /* ---------------------------------------------------------- terminal */
  async terminalCreate(params) {
    const input = { ...(params || {}) };
    this.requireStack([input.host], '终端目标');
    if (!input.password && input.savedId) {
      const secret = this.terminalSavedPassword(input.savedId);
      if (secret) input.password = secret;
    }
    delete input.savedId;
    const terminalSettings = this.store.get('terminalSettings', {}) || {};
    const settingsTerminal = (this.store.get('settings', {}) || {}).terminal || {};
    if (input.saveLog === undefined) input.saveLog = Boolean(settingsTerminal.autoLog || terminalSettings.autoLog);
    if (input.timestamps === undefined) input.timestamps = Boolean(settingsTerminal.timestamps || terminalSettings.timestamps);
    if (input.bufferLines === undefined) input.bufferLines = Number(settingsTerminal.bufferLines || terminalSettings.bufferLines) || 1500;
    const session = await this.terminal.create(input);
    this.recordActivity('terminal', 'info', '打开终端会话 ' + session.name);
    return session;
  }
  terminalWrite(params) {
    return this.terminal.write(params && params.id, params && params.data);
  }
  async terminalReconnect(params) {
    const session = await this.terminal.reconnect(params && params.id);
    this.recordActivity('terminal', 'ok', '重新连接 ' + session.name);
    return session;
  }
  async terminalSerialPorts(params) {
    if (!IS_WINDOWS) return { ports: [], error: '串口列表仅在 Windows 桌面版可读取。' };
    return this.serialPortsList(params);
  }

  async serialPortsList(params) {
    try {
      /* 串口列表在桥接侧也有一层描述缓存，这里再加一层引擎侧 TTL：打开新建会话
         弹窗不该每次都为枚举 COM 口付一次往返。“刷新串口”带 force 穿透两层。 */
      const rows = await this.cachedRequest('serial', 'serial.list',
        { force: Boolean(params && params.force) }, { timeout: 12000 }, SERIAL_CACHE_MS);
      return { ports: this.serialPortsRows(rows) };
    } catch (err) {
      return { ports: [], error: (err && err.message) || String(err) };
    }
  }

  /* PowerShell 5.1 unwraps a single-element array when it is the whole response.
     Accept that shape (and { ports: [...] }) so one COM port is still listed
     instead of showing an empty picker. */
  serialPortsRows(rows) {
    return Array.isArray(rows) ? rows
      : rows && Array.isArray(rows.ports) ? rows.ports
        : rows && rows.name ? [rows] : [];
  }

  async terminalClose(params) {
    await this.terminal.close(params && params.id);
    return true;
  }
  terminalSaveLog(params) {
    const session = this.terminal.get(params && params.id);
    const text = session.lines.map(line => String(line.t || '')).join('\n');
    return this.saveTextFile(session.name.replace(/[\\/:*?"<>|]/g, '_') + '-' + dateStamp() + '.log', text);
  }

  /* 保存连接时可按用户选择一并保存密码；密码经 safeStorage（Windows DPAPI）
     或本机 AES 密钥加密后才写入 JSON，渲染层只能看到 hasPassword。 */
  savedConnectionRows() {
    const list = this.store.get('savedConnections', []);
    return Array.isArray(list) ? list : [];
  }

  publicSavedConnection(row) {
    const item = { ...row };
    delete item.passwordCipher;
    item.hasPassword = Boolean(row && row.passwordCipher);
    return item;
  }

  terminalSaved() {
    return this.savedConnectionRows().map(row => this.publicSavedConnection(row));
  }

  terminalSavedPassword(id) {
    const row = this.savedConnectionRows().find(item => item.id === String(id || ''));
    if (!row || !row.passwordCipher) return '';
    const secret = this.vault.decrypt(row.passwordCipher);
    if (!secret) {
      /* 解不开不等于“没保存过密码”：界面只会退回“请输入密码”，
         所以原因必须留在日志和活动里，否则用户以为是自己的密码记错了。 */
      const reason = this.vault.lastError || '解密返回空';
      this.logger && this.logger('[vault] 无法解密保存的密码（' + (row.name || row.id) + '）：' + reason);
      this.recordActivityOnce('alert', 'warn', '保存的密码无法解密（' + reason + '），请手动输入一次');
    }
    return secret;
  }

  terminalSaveConnection(params) {
    const input = params || {};
    const type = String(input.type || 'SSH').toUpperCase();
    if (!['SSH', 'TELNET', 'FTP', 'COM'].includes(type)) throw new Error('不支持的连接类型');
    const host = String(input.host || '').trim();
    if (!host) throw new Error('主机地址不能为空');
    const list = this.savedConnectionRows().slice();
    const id = String(input.id || '') || ('conn-' + Date.now().toString(36));
    const index = list.findIndex(item => item.id === id);
    const previous = index >= 0 ? list[index] : null;
    const savePassword = input.savePassword !== false;
    let cipher = previous && previous.passwordCipher ? previous.passwordCipher : '';
    let triedEncrypt = false;
    if (!savePassword) {
      cipher = '';
    } else if (input.password) {
      triedEncrypt = true;
      cipher = this.vault.encrypt(String(input.password));
    } else if (input.sessionId && this.terminal && typeof this.terminal.sessionSecret === 'function') {
      const live = this.terminal.sessionSecret(input.sessionId);
      if (live) {
        triedEncrypt = true;
        cipher = this.vault.encrypt(live);
      }
    }
    /* 加密失败以前被折算成“没有密码”：界面提示“密码已加密保存”，实际密文为空，
       下次自动登录一直报认证错误。现在直接拒绝保存，让用户知道该改哪里。 */
    if (triedEncrypt && !cipher) {
      throw new Error('密码加密失败，连接未保存：' + (this.vault.lastError || '系统加密与本机密钥都不可用') +
        '。可以取消“保存密码”后重试，或下次连接时手动输入。');
    }
    /* 本机密钥没能落盘时，密文只在这次运行有效：留着只会让“密码已保存”变成假象，
       所以干脆不写密文，并把原因作为警告返回给界面。 */
    let saveWarning = '';
    if (cipher && !this.vault.safeAvailable() && this.vault.keyPersisted === false) {
      cipher = '';
      saveWarning = '加密密钥无法写入用户目录，本次没有保存密码：' + (this.vault.lastError || '目录不可写');
    }
    const row = {
      id,
      type,
      name: String(input.name || (type + ' ' + host)).trim().slice(0, 64),
      host: host.slice(0, 255),
      port: String(input.port || (type === 'SSH' ? 22 : type === 'TELNET' ? 23 : type === 'FTP' ? 21 : 115200)),
      user: String(input.user || '').slice(0, 128),
      autoLogin: input.autoLogin !== false,
      saveLog: Boolean(input.saveLog),
      privateKeyPath: String(input.privateKeyPath || ''),
      dataBits: Number(input.dataBits) || 8,
      parity: String(input.parity || 'None'),
      stopBits: String(input.stopBits || 'One'),
      hasPassword: Boolean(cipher),
      updatedAt: Date.now()
    };
    if (cipher) row.passwordCipher = cipher;
    let saved = row;
    if (index >= 0) {
      saved = { ...previous, ...row };
      if (cipher) saved.passwordCipher = cipher;
      else delete saved.passwordCipher;
      saved.hasPassword = Boolean(cipher);
      list[index] = saved;
    } else {
      list.unshift(row);
    }
    const capped = list.slice(0, 60);
    const persisted = this.store.set('savedConnections', capped);
    if (!persisted) saveWarning = (saveWarning ? saveWarning + '；' : '') + '连接列表写入本地存储失败，重启后可能丢失：' + this.store.lastError;
    const publicList = capped.map(item => this.publicSavedConnection(item));
    this.emitEvent('terminal.saved', { savedConnections: publicList });
    return { connections: publicList, connection: this.publicSavedConnection(saved), warning: saveWarning };
  }

  terminalDeleteConnection(params) {
    const id = String((params && params.id) || '');
    /* 必须过滤原始行：terminalSaved() 返回的是剥掉 passwordCipher 的公开视图，
       直接回写会把其余所有保存连接的密码密文一起清空（删一个丢一片）。 */
    const list = this.savedConnectionRows().filter(item => item.id !== id);
    this.store.set('savedConnections', list);
    const publicList = list.map(item => this.publicSavedConnection(item));
    this.emitEvent('terminal.saved', { savedConnections: publicList });
    return { connections: publicList };
  }
  /* ------------------------------------------------------------ speedtest */
  async speedtestStartServer(params) {
    const state = await this.speedTest.startServer(params);
    this.recordActivity('gauge', 'info', '测速服务已启动，监听 ' + state.bind + ':' + state.port + '（TCP + UDP）');
    return state;
  }
  async speedtestStopServer() {
    const state = await this.speedTest.stopServer();
    if (state.stopped) this.recordActivity('gauge', 'info', '测速服务已停止');
    return state;
  }
  async speedtestStartClient(params) {
    const job = await this.speedTest.startClient(params);
    this.recordActivity('gauge', 'info', '开始测速 ' + job.protocol.toUpperCase() + ' → ' + job.host + ':' + job.port +
      ' · ' + job.parallel + ' 流 · ' + job.duration + 's · ' +
      (job.mode === 'throttle' ? '限速 ' + job.bitrate + ' Mbps' : '极限压测'));
    return job;
  }
  async speedtestStopClient() {
    const state = await this.speedTest.stopClient();
    if (state.stopped) this.recordActivity('gauge', 'warn', '已手动停止测速任务');
    return state;
  }
  async speedtestExport(params) {
    const format = params && params.format === 'json' ? 'json' : 'md';
    const text = await this.speedTest.reportText(format, params && params.id);
    if (!this.dialogs.saveFile) throw new Error('保存对话框不可用');
    const file = await this.dialogs.saveFile({
      title: '导出测速报告',
      defaultPath: 'netdeck-speedtest-' + dateStamp() + (format === 'json' ? '.json' : '.md'),
      filters: format === 'json'
        ? [{ name: 'JSON 文件', extensions: ['json'] }]
        : [{ name: 'Markdown 文件', extensions: ['md', 'txt'] }]
    });
    if (!file) return { cancelled: true };
    fs.writeFileSync(file, text, 'utf8');
    return { file, bytes: Buffer.byteLength(text), format };
  }

  async saveTextFile(name, text) {
    if (!this.dialogs.saveFile) throw new Error('保存对话框不可用');
    const file = await this.dialogs.saveFile({ title: '保存会话日志', defaultPath: name, filters: [{ name: '日志', extensions: ['log', 'txt'] }] });
    if (!file) return { cancelled: true };
    fs.writeFileSync(file, text, 'utf8');
    return { file, bytes: Buffer.byteLength(text) };
  }
  async chooseKeyFile() {
    if (!this.dialogs.openFile) throw new Error('文件选择对话框不可用');
    const file = await this.dialogs.openFile({ title: '选择 SSH 私钥', properties: ['openFile'] });
    return { file: file || null };
  }

  async chooseFileForSend() {
    if (!this.dialogs.openFile) throw new Error('文件选择对话框不可用');
    const file = await this.dialogs.openFile({ title: '选择要发送的文件', properties: ['openFile'] });
    return { file: file || null };
  }

  async chooseFilesForSend() {
    if (!this.dialogs.openFile) throw new Error('文件选择对话框不可用');
    const files = await this.dialogs.openFile({ title: '选择要发送的文件', properties: ['openFile', 'multiSelections'], multiple: true });
    return { files: Array.isArray(files) ? files : [] };
  }

  async chooseSavePathForFile(fileName) {
    if (!this.dialogs.saveFile) throw new Error('文件保存对话框不可用');
    const path = await this.dialogs.saveFile({
      title: '保存文件',
      defaultPath: fileName || 'download'
    });
    return { path: path || null };
  }

  async chooseFolderForSend() {
    if (!this.dialogs.openDirectory) throw new Error('文件夹选择对话框不可用');
    const folder = await this.dialogs.openDirectory('选择要发送的文件夹');
    return { folder: folder || null };
  }

  async chooseSaveDir(params) {
    if (!this.dialogs.openDirectory) throw new Error('文件夹选择对话框不可用');
    const title = (params && params.title) || '选择保存位置';
    const folder = await this.dialogs.openDirectory(title);
    return { path: folder || null };
  }

  /* ----------------------------------------------------------- capture */
  async captureStart(params) {
    if (!IS_WINDOWS) {
      throw new Error('实时抓包仅在 Windows 桌面版可用（需要 Npcap/WinPcap）。可以使用“打开抓包文件”查看已有 pcap。');
    }
    const state = await this.capture.start({
      adapterId: params && params.adapterId,
      filter: params && params.filter,
      file: params && params.file
    });
    this.recordActivity('capture', 'info', '开始捕获 · ' + (state.adapter ? state.adapter.short : '—') + (state.filter ? ' · ' + state.filter : ''));
    return state;
  }
  async captureStop() {
    const state = await this.capture.stop();
    this.recordActivity('capture', 'info', '停止捕获 · ' + state.total + ' 个报文');
    return state;
  }
  captureClear() {
    const state = this.capture.clear();
    this.emitEvent('capture.state', { capture: state });
    return state;
  }
  async captureOpen(params) {
    let file = params && params.file;
    if (!file) {
      if (!this.dialogs.openFile) throw new Error('文件选择对话框不可用');
      file = await this.dialogs.openFile({
        title: '打开抓包文件',
        properties: ['openFile'],
        filters: [{ name: '抓包文件', extensions: ['pcap', 'pcapng', 'cap'] }]
      });
    }
    if (!file) return { cancelled: true };
    const state = this.capture.open(file);
    this.recordActivity('capture', 'info', '载入抓包文件 ' + path.basename(file) + ' · ' + state.total + ' 个报文');
    return state;
  }
  async captureExport(params) {
    if (!this.capture.packets.length) throw new Error('当前缓冲区没有可导出的报文');
    let target = params && params.file;
    if (!target) {
      if (!this.dialogs.saveFile) throw new Error('保存对话框不可用');
      target = await this.dialogs.saveFile({
        title: '导出 pcap',
        defaultPath: path.join(this.capture.captureDir(), 'capture_' + dateStamp() + '.pcap'),
        filters: [{ name: 'pcap', extensions: ['pcap'] }]
      });
    }
    if (!target) return { cancelled: true };
    const result = this.capture.exportTo(target);
    this.recordActivity('capture', 'ok', '导出 ' + result.packets + ' 个报文 · ' + path.basename(result.file));
    return result;
  }
  capturePacket(params) {
    return this.capture.packet(params && params.id);
  }
  async captureDevices() {
    return this.capture.listDevices(true);
  }
  async captureChooseDir() {
    if (!this.dialogs.openDirectory) throw new Error('目录选择对话框不可用');
    const dir = await this.dialogs.openDirectory('选择抓包文件保存目录');
    if (!dir) return { cancelled: true };
    const settings = this.store.get('settings', {});
    settings.captureDir = dir;
    this.store.set('settings', settings);
    this.emitEvent('settings.state', { settings });
    return { dir };
  }

  /* --------------------------------------------------- capture analysis */
  captureItems() {
    const items = this.capture.analysisItems();
    if (!items.length) throw new Error('当前缓冲区没有可分析的报文');
    return items;
  }
  captureAnalyze(params) {
    const opts = params || {};
    const result = pcapAnalysis.analyze(this.captureItems(), {
      filter: opts.filter,
      top: opts.top,
      endpoints: opts.endpoints,
      objects: opts.objects !== false
    });
    this.emitEvent('capture.analysis', { analysis: {
      matched: result.matched, total: result.total, bytes: result.bytes,
      filterParsed: result.filterParsed, filterError: result.filterError
    } });
    return result;
  }
  captureStream(params) {
    const key = params && (params.key || params.streamKey);
    if (!key) throw new Error('请选择要跟随的 TCP 流');
    return pcapAnalysis.follow(this.captureItems(), key);
  }
  captureObject(params) {
    const id = params && params.id;
    if (!id) throw new Error('缺少导出对象编号');
    return pcapAnalysis.objectData(this.captureItems(), id);
  }
  async captureExportObject(params) {
    const object = this.captureObject(params);
    let target = params && params.file;
    if (!target) {
      if (!this.dialogs.saveFile) throw new Error('保存对话框不可用');
      target = await this.dialogs.saveFile({
        title: '导出对象',
        defaultPath: path.join(this.capture.captureDir(), pcapAnalysis.safeFilename(object.filename, 'object.bin')),
        filters: [{ name: '所有文件', extensions: ['*'] }]
      });
    }
    if (!target) return { cancelled: true };
    const buffer = Buffer.from(object.base64 || '', 'base64');
    fs.writeFileSync(target, buffer);
    this.recordActivity('capture', 'ok', '导出对象 ' + path.basename(target) + ' · ' + buffer.length + ' 字节');
    return { file: target, bytes: buffer.length, filename: object.filename };
  }

  /* ------------------------------------------------------ trace / SNMP */
  async traceStart(params) {
    const opts = params || {};
    const stack = this.ipStack();
    if (Number(opts.family) === 6 && stack === 'v4') {
      throw new Error('路径探测目标为 IPv6，但当前协议栈为仅 IPv4。请在 设置 → 常规 → 协议栈 中修改。');
    }
    if (Number(opts.family) === 4 && stack === 'v6') {
      throw new Error('路径探测目标为 IPv4，但当前协议栈为仅 IPv6。请在 设置 → 常规 → 协议栈 中修改。');
    }
    this.requireStack([opts.target], '路径探测目标');
    this.recordActivity('trace', 'info', '开始路径诊断 · ' + String(opts.target || ''));
    return this.trace.start(opts);
  }
  async traceStop() {
    return this.trace.stop();
  }
  traceState() {
    return this.trace.publicState();
  }

  async snmpQuery(params) {
    const opts = params || {};
    this.requireEndpointStack([opts.host], 'SNMP 设备');
    const result = await this.snmp.request(opts);
    this.recordActivity('snmp', 'info', 'SNMP ' + String(opts.operation || 'get').toUpperCase() + ' · ' + String(opts.host || '') + ' · ' + (result.varbinds || []).length + ' 个 OID');
    return result;
  }
  snmpPresets() {
    return { presets: presetInfo() };
  }
  /* 预设与表格展开只需要目标与凭据，v3 参数必须一起透传，否则后台会当成缺团体名。 */
  snmpTarget(opts) {
    return {
      host: opts.host, port: opts.port, version: opts.version, community: opts.community,
      timeout: opts.timeout, retries: opts.retries,
      securityLevel: opts.securityLevel, securityName: opts.securityName,
      authProtocol: opts.authProtocol, authPassphrase: opts.authPassphrase,
      privProtocol: opts.privProtocol, privPassphrase: opts.privPassphrase,
      contextName: opts.contextName, engineId: opts.engineId
    };
  }
  snmpMeta() {
    return { presets: presetInfo(), protocols: usmProtocolInfo(), mib: mib.stats(), tree: mib.rootInfo() };
  }
  /* 预设与表格结果不直接透传引擎报文，这里把身份/认证信息补回结果头部展示用的字段。 */
  snmpIdentity(base, results) {
    const list = (Array.isArray(results) ? results : [results]).filter(Boolean);
    const version = Number(base.version) === 3 ? 3 : (Number(base.version) === 0 ? 0 : 1);
    let engineId = '';
    let authState = '';
    for (const item of list) {
      if (item.engineId) engineId = item.engineId;
      if (item.authState === 'bad') authState = 'bad';
      else if (!authState && item.authState) authState = item.authState;
    }
    return {
      version,
      host: String(base.host || ''),
      port: Number(base.port) || 161,
      securityLevel: version === 3 ? String(base.securityLevel || '') : '',
      securityName: version === 3 ? String(base.securityName || '') : '',
      engineId: version === 3 ? engineId : '',
      authState: version === 3 ? authState : ''
    };
  }
  snmpTree(params) {
    const opts = params || {};
    const raw = String(opts.oid == null ? '' : opts.oid).trim();
    const oid = raw ? (mib.resolveOid(raw) || raw.replace(/^\.+/, '')) : mib.ROOT_OID;
    return { oid, node: mib.nodeInfo(oid), path: mib.pathOf(oid), children: mib.childrenOf(oid) };
  }
  /* mergeTable 的 values 转成渲染层按列取用的 cells，预设与树上展开共用。 */
  snmpCells(columns, rows) {
    return (rows || []).map(row => {
      const cells = {};
      for (const column of columns) {
        const value = row.values[column.key];
        cells[column.key] = value ? enrichRow({ value }, column.key) : null;
      }
      return { index: row.index, cells };
    });
  }
  snmpSearch(params) {
    const opts = params || {};
    return { items: mib.search(opts.term, opts.limit) };
  }
  async snmpPreset(params) {
    const opts = params || {};
    const preset = PRESETS[opts.preset];
    if (!preset) throw new Error('未知的 SNMP 预设：' + opts.preset);
    this.requireEndpointStack([opts.host], 'SNMP 设备');
    const base = this.snmpTarget(opts);
    const startedAt = Date.now();
    if (preset.mode === 'get') {
      const result = await this.snmp.request({ ...base, operation: 'get', oids: preset.oids });
      return {
        ...this.snmpIdentity(base, result),
        preset: opts.preset, label: preset.label, mode: 'get', columns: [], rows: [],
        varbinds: result.varbinds, errorStatus: result.errorStatus || 0, errorText: result.errorText || '',
        elapsedMs: Date.now() - startedAt
      };
    }
    const walks = {};
    const done = [];
    for (const column of preset.columns) {
      const result = await this.snmp.request({ ...base, operation: 'walk', oid: column.oid, maxRows: opts.maxRows || 1000 });
      walks[column.key] = result.varbinds;
      done.push(result);
    }
    const merged = mergeTable(preset.columns, walks);
    return {
      ...this.snmpIdentity(base, done),
      preset: opts.preset, label: preset.label, mode: 'table',
      columns: merged.columns, rows: this.snmpCells(merged.columns, merged.rows), elapsedMs: Date.now() - startedAt
    };
  }
  /* 树上选中表/条目节点时，按 MIB 里的列 OID 逐列 WALK 再拼成表格。 */
  async snmpTable(params) {
    const opts = params || {};
    this.requireEndpointStack([opts.host], 'SNMP 设备');
    const base = this.snmpTarget(opts);
    const raw = String(opts.oid == null ? '' : opts.oid).trim();
    const node = mib.nodeInfo(raw);
    if (!node) throw new Error('离线 MIB 树中没有该节点，请改用 WALK：' + raw);
    const columns = [];
    const queue = [{ oid: node.oid, depth: 0 }];
    while (queue.length && columns.length < 16) {
      const item = queue.shift();
      if (item.depth > 4) continue;
      for (const child of mib.childrenOf(item.oid)) {
        if (child.kind === 'column') {
          columns.push({ key: child.name || child.arc, label: child.name || String(child.arc), oid: child.oid, syntax: child.syntax });
        } else if (child.hasChildren) {
          queue.push({ oid: child.oid, depth: item.depth + 1 });
        }
        if (columns.length >= 16) break;
      }
    }
    if (!columns.length) throw new Error('该节点下没有找到可展开的表列，请直接对它执行 WALK');
    const startedAt = Date.now();
    const walks = {};
    const done = [];
    for (const column of columns) {
      const result = await this.snmp.request({ ...base, operation: 'walk', oid: column.oid, maxRows: opts.maxRows || 500 });
      walks[column.key] = result.varbinds;
      done.push(result);
    }
    const merged = mergeTable(columns, walks);
    const rows = this.snmpCells(merged.columns, merged.rows);
    return {
      ...this.snmpIdentity(base, done),
      mode: 'table', label: node.name, root: node.oid, columns: merged.columns, rows,
      truncated: merged.rows.length >= (opts.maxRows || 500), elapsedMs: Date.now() - startedAt
    };
  }
  async snmpTrapStart(params) {
    const opts = params || {};
    this.requireEndpointStack([opts.host], 'Trap 监听地址');
    return this.traps.start(opts);
  }
  async snmpTrapStop() {
    return this.traps.stop();
  }
  snmpTrapClear() {
    return this.traps.clear();
  }
  snmpTrapState() {
    return this.traps.state();
  }

  /* ------------------------------------------------------ HTTP/DNS probe */
  async probeHttp(params) {
    const opts = params || {};
    /* 探测目标也要受协议栈约束：仅 IPv4 时不许探测 http://[2001:db8::1]/，反之亦然。
       URL 无效时 host 为空，交给 probeHttp 报格式错。 */
    let host = '';
    try { host = new URL(String(opts.url || ''), opts.scheme === 'https' ? 'https' : 'http').hostname; } catch { host = ''; }
    if (host) this.requireEndpointStack([host], 'HTTP/TLS 探测目标');
    return probeHttp(opts);
  }
  async probeDns(params) {
    const opts = params || {};
    /* servers 可能是 "8.8.8.8,2001:db8::1" 这类整串：必须先拆成逐项再判族，
       否则整串判族为 0 会放行混合列表，绕过作用域。 */
    const list = Array.isArray(opts.servers) ? opts.servers
      : String(opts.servers == null ? '' : opts.servers).split(/[\s,;]+/);
    this.requireStack(list.filter(Boolean), 'DNS 服务器');
    return probeDns(opts);
  }

  /* -------------------------------------------------------------- send */
  async sendStart(params) {
    const fields = (params && params.fields) || {};
    /* 作用域检查放在平台检查之前：Linux 开发预览同样要能验证这条守卫，
       而且"协议栈不允许"比"本平台不支持"更接近用户刚刚改动的设置。 */
    this.requireFamily(4, '报文发送', '发送模板构造的是 ARP/IPv4 帧');
    this.requireStack([fields.srcIp, fields.dstIp, fields.groupIp], '报文地址');
    if (!IS_WINDOWS) throw new Error('报文发送仅在 Windows 桌面版可用（需要 Npcap/WinPcap）。');
    const state = await this.sender.start(params || {});
    /* 记住上次真正开始发送的网卡，下次打开页面默认选中它；
       只在发送成功后写入，避免失败的尝试覆盖用户原来的选择。 */
    try {
      const adapterId = state && state.adapter && state.adapter.id;
      if (adapterId) {
        const settings = this.store.get('settings', {});
        if (settings.lastSendAdapter !== adapterId) {
          settings.lastSendAdapter = adapterId;
          this.store.set('settings', settings);
        }
      }
    } catch (err) { this.logger && this.logger('remember send adapter: ' + err.message); }
    this.recordActivity('send', 'info', '发送 ' + state.template.toUpperCase() + ' · ' + state.count + ' 个 → ' + state.target);
    return state;
  }
  async sendStop() {
    const state = await this.sender.stop();
    return state;
  }
  sendPreview(params) {
    return this.sender.buildPreview(params || {});
  }

  /* ---------------------------------------------------------- settings */
  async settingsSet(params) {
    const patch = (params && params.patch) || params || {};
    const settings = this.store.get('settings', {});
    const next = { ...settings };
    if (patch.defaultAdapter !== undefined) {
      if (patch.defaultAdapter !== null) {
        const adapter = this.requireAdapter(patch.defaultAdapter);
        next.defaultAdapter = adapter.id;
      } else {
        next.defaultAdapter = null;
      }
    }
    if (patch.lastSendAdapter !== undefined) {
      if (patch.lastSendAdapter === null || patch.lastSendAdapter === '') {
        delete next.lastSendAdapter;
      } else {
        const adapter = this.requireAdapter(patch.lastSendAdapter);
        next.lastSendAdapter = adapter.id;
      }
    }
    if (patch.ipStack !== undefined) {
      const text = String(patch.ipStack == null ? '' : patch.ipStack).trim();
      if (!IP_STACKS.includes(text)) throw new Error('协议栈只能是“仅 IPv4”“仅 IPv6”或“IPv4+IPv6”。');
      next.ipStack = text;
    }
    if (patch.flowUnit !== undefined) {
      const unit = String(patch.flowUnit == null ? '' : patch.flowUnit).trim();
      if (unit !== 'B' && unit !== 'b') throw new Error('流量单位只能是 B 或 b。');
      next.flowUnit = unit;
    }
    if (patch.probePageSize !== undefined) {
      const size = Number(patch.probePageSize);
      if (PROBE_PAGE_SIZES.indexOf(size) < 0) throw new Error('每页条数只能是 ' + PROBE_PAGE_SIZES.join(' / ') + ' 条。');
      next.probePageSize = size;
    }
    if (patch.captureDir !== undefined) {
      if (patch.captureDir && !fs.existsSync(String(patch.captureDir))) {
        throw new Error('抓包目录不存在：' + patch.captureDir);
      }
      next.captureDir = patch.captureDir ? String(patch.captureDir) : null;
    }
    if (patch.closeToTray !== undefined) next.closeToTray = Boolean(patch.closeToTray);
    if (patch.launchAtLogin !== undefined) next.launchAtLogin = Boolean(patch.launchAtLogin);
    if (patch.terminal && typeof patch.terminal === 'object') {
      const current = next.terminal && typeof next.terminal === 'object' ? next.terminal : {};
      next.terminal = {
        autoLog: patch.terminal.autoLog !== undefined ? Boolean(patch.terminal.autoLog) : Boolean(current.autoLog),
        timestamps: patch.terminal.timestamps !== undefined ? Boolean(patch.terminal.timestamps) : Boolean(current.timestamps),
        bufferLines: Number(patch.terminal.bufferLines) > 0 ? Math.min(20000, Math.max(500, Math.round(Number(patch.terminal.bufferLines)))) : (current.bufferLines || 1500)
      };
    }
    if (Array.isArray(patch.quickCommands)) {
      next.quickCommands = patch.quickCommands.slice(0, 30).map((item, index) => ({
        label: String(item && item.label || '').slice(0, 160),
        key: String(item && item.key || String(index + 1)).slice(0, 4),
        all: Boolean(item && item.all)
      })).filter(item => item.label);
    }
    if (Array.isArray(patch.quickActions)) {
      const seen = new Set();
      const ids = [];
      patch.quickActions.forEach(raw => {
        const id = String(raw == null ? '' : raw).trim();
        if (!/^[a-z0-9-]{1,32}$/.test(id) || seen.has(id) || ids.length >= 12) return;
        seen.add(id);
        ids.push(id);
      });
      next.quickActions = ids;
    }
    this.store.set('settings', next);
    if (this.onSettingsChanged) {
      try { await this.onSettingsChanged(next); } catch (err) { this.logger && this.logger('settings apply: ' + err.message); }
    }
    this.emitEvent('settings.state', { settings: next });
    /* 作用域改变的是“界面能看到并操作哪些地址”，所以立刻按新口径重发一次快照，
       不等下一个遥测周期。 */
    if (patch.ipStack !== undefined && patch.ipStack !== (settings || {}).ipStack) {
      this.emitEvent('snapshot', this.snapshotEventPayload());
    }
    return next;
  }

  /* ------------------------------------------------ local data cleanup */
  /* 存储占用按“与用户感知一致”的条目统计：操作记录、发送历史、日志、
     抓包、聊天记录与测速历史。这里只读，不创建任何目录。 */
  dirFileStats(dir, filter) {
    const out = { count: 0, bytes: 0, files: [] };
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return out; }
    for (const name of names) {
      if (filter && !filter(name)) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        out.count++;
        out.bytes += stat.size;
        out.files.push({ path: full, size: stat.size });
      } catch { /* 单个文件被占用或正在消失，忽略即可 */ }
    }
    return out;
  }

  captureFileStats() {
    const dir = this.capture.captureDir();
    const stats = this.dirFileStats(dir, name => /^capture_.*\.(pcap|pcapng|cap)$/i.test(name));
    return { dir, ...stats };
  }

  lanIMFileStats() {
    const dir = path.join(this.userData, 'lan-im');
    let count = 0;
    try {
      for (const list of Object.values(this.lanIM.messages || {})) {
        if (Array.isArray(list)) count += list.length;
      }
    } catch { }
    const stats = this.dirFileStats(dir, name => name === 'messages.dat' || name.indexOf('messages.dat.locked-') === 0);
    return { count, ...stats };
  }

  async speedtestFileStats() {
    const dir = path.join(this.userData, 'speedtest');
    const stats = this.dirFileStats(dir, name => name === 'history.json');
    const history = await this.speedTest.getHistory();
    return { count: history.length, ...stats };
  }

  async localDataInfo() {
    const activity = Array.isArray(this.store.get('activity', [])) ? this.store.get('activity', []) : [];
    const sendHistory = Array.isArray(this.store.get('sendHistory', [])) ? this.store.get('sendHistory', []) : [];
    const logs = this.dirFileStats(path.join(this.userData, 'logs'));
    const captures = this.captureFileStats();
    const messages = this.lanIMFileStats();
    const speedtest = await this.speedtestFileStats();
    const byteLength = value => Buffer.byteLength(JSON.stringify(value || []), 'utf8');
    const items = [
      { id: 'activity', label: '操作与诊断记录', detail: '总览页最近的活动记录', count: activity.length, bytes: byteLength(activity) },
      { id: 'sendHistory', label: '报文发送历史', detail: '发送任务的最近摘要', count: sendHistory.length, bytes: byteLength(sendHistory) },
      { id: 'logs', label: '终端与服务日志', detail: '数据目录 logs 下的日志文件', count: logs.count, bytes: logs.bytes, path: path.join(this.userData, 'logs') },
      { id: 'captures', label: '抓包文件', detail: '抓包目录中的 capture_*.pcap', count: captures.count, bytes: captures.bytes, path: captures.dir },
      { id: 'messages', label: '局域网通讯记录', detail: '加密保存的聊天记录', count: messages.count, bytes: messages.bytes, path: path.join(this.userData, 'lan-im') },
      { id: 'speedtest', label: '带宽测试历史', detail: '测速结果摘要', count: speedtest.count, bytes: speedtest.bytes, path: path.join(this.userData, 'speedtest') }
    ];
    return {
      dataDir: this.userData,
      items,
      totalBytes: items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
    };
  }

  async localDataClear(params) {
    const scope = String((params && params.scope) || 'all');
    const known = ['activity', 'sendHistory', 'logs', 'captures', 'messages', 'speedtest'];
    if (scope !== 'all' && known.indexOf(scope) < 0) throw new Error('未知的本机数据分类：' + scope);
    const results = [];
    const run = async (id, action) => {
      const before = (await this.localDataInfo()).items.find(item => item.id === id) || { count: 0, bytes: 0 };
      const errors = [];
      try { await action(errors); } catch (err) { errors.push((err && err.message) || String(err)); }
      results.push({ id, removed: before.count, bytes: before.bytes, errors });
    };
    const removeFiles = (files, errors) => {
      for (const file of files) {
        try { fs.unlinkSync(file.path); } catch (err) {
          errors.push(path.basename(file.path) + '：' + ((err && err.message) || err));
        }
      }
    };
    const scopes = scope === 'all' ? known : [scope];
    for (const id of scopes) {
      if (id === 'activity') {
        await run(id, () => {
          this.store.set('activity', []);
          this.emitEvent('activity.changed', { activity: [] });
        });
      } else if (id === 'sendHistory') {
        await run(id, () => { this.store.set('sendHistory', []); });
      } else if (id === 'logs') {
        await run(id, errors => {
          this.services.clearLogs();
          const stats = this.dirFileStats(path.join(this.userData, 'logs'));
          removeFiles(stats.files, errors);
        });
      } else if (id === 'captures') {
        await run(id, errors => {
          if (this.capture.status === 'capturing') throw new Error('抓包正在进行，请先停止抓包再清除文件。');
          const stats = this.captureFileStats();
          const open = this.capture.file ? path.resolve(this.capture.file) : '';
          removeFiles(stats.files.filter(file => path.resolve(file.path) !== open), errors);
        });
      } else if (id === 'messages') {
        await run(id, errors => {
          const cleared = this.lanIM.clearMessages();
          if (!cleared.ok) throw new Error(cleared.error);
          const stats = this.lanIMFileStats();
          removeFiles(stats.files.filter(file => path.basename(file.path).indexOf('messages.dat.locked-') === 0), errors);
          this.emitEvent('lanim.messagesChanged', { contactIP: '' });
        });
      } else if (id === 'speedtest') {
        await run(id, () => this.speedTest.clearHistory());
      }
    }
    const info = await this.localDataInfo();
    this.emitEvent('storage.changed', info);
    return { scope, results, info };
  }

  async chooseCaptureDir() {
    return this.captureChooseDir();
  }

  async diagnostics() {
    const checks = [];
    const push = (name, ok, detail) => checks.push({ name, ok, detail });
    push('系统桥接', !this.baseError, this.baseError || '已连接 · ' + (this.base ? this.base.system.platform : process.platform));
    const bridge = this.system && typeof this.system.describe === 'function' ? this.system.describe() : null;
    if (bridge) {
      push('PowerShell 桥接', bridge.running && !this.baseError,
        bridge.powershell + (bridge.lastExit ? ' · 最近退出 code=' + bridge.lastExit.code : ''));
      if (bridge.stderr) push('桥接最近错误', false, bridge.stderr.slice(-600));
    }
    push('管理员权限', Boolean(this.base && this.base.system.admin), (this.base && this.base.system.admin) ? '已提升' : '未提升，部分系统写操作不可用');
    push('Npcap / WinPcap', Boolean(this.base && this.base.system.npcap), (() => {
      const sys = (this.base && this.base.system) || {};
      if (sys.npcap) return sys.npcapPath || '已安装';
      if (sys.npcapError) return sys.npcapError;
      return sys.npcapPath ? '已安装但不可用，实时抓包不可用' : '未安装，实时抓包不可用';
    })());
    push('网络接口', Boolean(this.base && this.base.adapters.length), this.base ? this.base.adapters.length + ' 个接口' : '未读取');
    push('协议栈作用域', true, STACK_LABELS[this.ipStack()] +
      ' · 只裁剪本工具显示与允许操作的地址族，不启停系统网卡上的 IPv6 组件');
    const oui = ouiInfo();
    push('厂商表', !oui.error && oui.entries > 30000,
      oui.error ? '读取失败：' + oui.error : oui.source + ' · ' + oui.entries + ' 个前缀（MA-M / MA-S 号段不在此表内）');
    push('SSH 组件', true, 'ssh2 1.17.0（纯 JS）');
    push('数据目录', fs.existsSync(this.userData), this.userData);
    const timings = this.bridgeStatsPublic();
    const slowest = timings.methods.slice(0, 3).map(row =>
      row.method + ' ×' + row.count + ' · 中位 ' + row.p50Ms + 'ms · 95 分位 ' + row.p95Ms + 'ms');
    push('桥接耗时', timings.requests > 0,
      '本次运行共 ' + timings.requests + ' 次往返，枚举缓存命中 ' + timings.cacheHits + ' 次。' +
      (timings.trims ? '空闲回收桥接工作集 ' + timings.trims + ' 次，最近一次交还 ' + timings.lastTrimMB + ' MB。' : '') +
      (slowest.length ? ' 最慢：' + slowest.join('；') : ' 尚无桥接调用'));
    return {
      engine: this.engineInfo(),
      capabilities: this.capabilities(),
      checks,
      bridge: timings,
      about: this.about(),
      paths: {
        userData: this.userData,
        capture: this.capture.captureDir(),
        logs: path.join(this.userData, 'logs'),
        psDir: this.psDir
      }
    };
  }

  /* Redacted diagnostics bundle: enough to diagnose adapters, Npcap device
     mapping and version drift, without ever including credentials, private
     keys or chat/test payload contents. Terminal transcripts are opt-in because
     commands and output may contain sensitive network data even after masking
     known credentials. */
  async diagnosticsExport(params) {
    const includeTerminal = Boolean(params && params.includeTerminal === true);
    const about = this.about();
    const sys = (this.base && this.base.system) || {};
    const adapters = Array.isArray(this.base && this.base.adapters) ? this.base.adapters : [];
    const caps = this.capabilities();
    const redact = value => String(value == null ? '' : value)
      .replace(/(password|passwd|pwd|passphrase|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
      .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[REDACTED PRIVATE KEY]');
    const lines = [
      'NetDeck 诊断包',
      '生成时间：' + new Date().toLocaleString('zh-CN', { hour12: false }),
      '版本：' + (about.version || '—') + ' · Electron ' + (about.electron || '—') + ' · Node ' + (about.node || '—'),
      '平台：' + process.platform + ' · ' + (sys.os || '—') + ' · ' + (sys.arch || '—'),
      '主机：' + (sys.hostname || '—') + ' · 用户：' + (sys.user || '—') + ' · 管理员：' + (sys.admin ? '是' : '否'),
      '',
      '[接口]'
    ];
    adapters.forEach((a, index) => {
      lines.push('  ' + (index + 1) + '. ' + (a.short || a.id) + ' | ' + (a.name || '') +
        ' | ' + (a.type || '') + ' | ' + (a.state || '') +
        ' | IP ' + (a.ip || '—') + ' | MAC ' + (a.mac || '—') + ' | GUID ' + (a.guid || '—'));
    });
    if (!adapters.length) lines.push('  （未读取到接口）');
    lines.push('', '[Npcap / 发送设备]');
    if (!caps.capture && !caps.send) {
      lines.push('  Npcap 不可用：' + (sys.npcapError || caps.captureReason || '未检测到'));
    } else {
      try {
        const devices = await this.capture.listDevices(true);
        devices.forEach(device => {
          lines.push('  ' + device.name + ' | ' + (device.adapterShort || '未匹配网卡') +
            ' | ' + (device.description || '') + ' | 回环 ' + (device.loopback ? '是' : '否'));
        });
        if (!devices.length) lines.push('  （没有枚举到设备）');
      } catch (err) {
        lines.push('  设备枚举失败：' + redact(err.message));
      }
    }
    lines.push('', '[能力]',
      '  系统写操作：' + (caps.mutations ? '开放' : '受限') + ' · 捕获：' + (caps.capture ? '开放' : '不可用') +
      ' · 发送：' + (caps.send ? '开放' : '不可用'),
      '  协议栈作用域：' + STACK_LABELS[this.ipStack()],
      '', '[路径]',
      '  数据目录：' + this.userData,
      '  抓包目录：' + this.capture.captureDir(),
      '  日志目录：' + path.join(this.userData, 'logs'),
      '', '[最近日志]');
    const logDir = path.join(this.userData, 'logs');
    let logNames = [];
    try { logNames = fs.readdirSync(logDir).filter(name => /\.(log|txt)$/i.test(name) && (includeTerminal || !/^terminal-/i.test(name))).slice(-5); } catch { }
    if (!logNames.length) lines.push('  （没有日志文件）');
    for (const name of logNames) {
      lines.push('', '--- ' + name + ' ---');
      try {
        const raw = fs.readFileSync(path.join(logDir, name), 'utf8');
        const excerpt = redact(raw.split(/\r?\n/).slice(-200).join('\n'));
        lines.push(includeTerminal && /^terminal-/i.test(name) ? this.terminal.diagnosticRedact(excerpt) : excerpt);
      } catch (err) {
        lines.push('读取失败：' + redact(err.message));
      }
    }
    const text = redact(lines.join('\n'));
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    if (!this.dialogs.saveFile) throw new Error('保存对话框不可用');
    const file = await this.dialogs.saveFile({
      title: '导出诊断包',
      defaultPath: 'NetDeck-diagnostics-' + stamp + '.txt',
      filters: [{ name: '诊断包', extensions: ['txt', 'log'] }]
    });
    if (!file) return { cancelled: true };
    fs.writeFileSync(file, text, 'utf8');
    return { file, bytes: Buffer.byteLength(text), includeTerminal };
  }

  /* ---------------------------------------------------------- P0 operations */
  async diagnoseSession(input) {
    const session = this.sessionService.get(input.sessionId);
    if (!session) throw new Error('排障会话不存在');
    if (!String(session.target || session.host || '').trim()) throw new Error('请先设置排障目标');
    if (this.diagnosisRuns.has(session.id)) throw new Error('该会话已有诊断正在运行');
    const requestedPort = input.port === undefined ? (session.diagnosisPort === undefined ? 443 : session.diagnosisPort) : input.port;
    const port = normalizeTcpingPort(requestedPort, 0);
    if (!port) throw new Error('TCPing 端口必须为 1–65535');
    if (input.port !== undefined && port !== session.diagnosisPort) this.sessionService.update(session.id, { diagnosisPort: port });
    const runner = new DiagnosisRunner({
      session, port,
      snapshot: async () => this.base,
      attach: async evidence => {
        const saved = this.sessionService.attach(session.id, evidence);
        this.emitEvent('ops.session', { sessionId: session.id });
        return saved;
      },
      onStep: item => this.emitEvent('ops.diagnosis', { sessionId: session.id, step: item })
    });
    this.diagnosisRuns.set(session.id, runner);
    try {
      return await runner.run();
    } finally {
      if (this.diagnosisRuns.get(session.id) === runner) this.diagnosisRuns.delete(session.id);
    }
  }

  cancelSessionDiagnosis(sessionId) {
    const runner = this.diagnosisRuns.get(sessionId);
    return runner ? { cancelled: runner.stop() } : { cancelled: false };
  }

  deleteSession(input) {
    const id = String((input && input.id) || '');
    if (!this.sessionService.get(id)) throw new Error('排障会话不存在');
    this.cancelSessionDiagnosis(id);
    const result = this.sessionService.delete(id);
    this.eventCenter.unlinkSession(id);
    this.emitEvent('ops.session', { sessionId: id });
    return result;
  }

  opsInvoke(method, params) {
    const input = params || {};
    switch (method) {
      case 'event.list': return this.eventCenter.list(input);
      case 'event.get': {
        const event = this.eventCenter.get(input.id);
        if (!event) throw new Error('事件不存在');
        return event;
      }
      case 'event.ack': return this.eventCenter.ack(input.id, input.time);
      case 'event.silence': return this.eventCenter.silence(input.id, input.until, input.time);
      case 'event.resolve': return this.eventCenter.resolve(input.id, input.time);
      case 'event.linkSession': {
        const event = this.eventCenter.linkSession(input.id, input.sessionId);
        if (!event) throw new Error('事件不存在');
        return event;
      }
      case 'event.rules': return this.eventCenter.rules(input.rules);
      case 'event.export': return { text: this.eventCenter.export(), fileName: 'netdeck-events.json' };
      case 'session.create': return this.sessionService.create(input);
      case 'session.list': return this.sessionService.list(input);
      case 'session.get': {
        const session = this.sessionService.get(input.id);
        if (!session) throw new Error('排障会话不存在');
        return { ...session, evidence: this.opsSessions.all().filter(item => item._record === 'evidence' && item.sessionId === session.id) };
      }
      case 'session.update': return this.sessionService.update(input.id, input.patch || input);
      case 'session.close': {
        this.cancelSessionDiagnosis(input.id);
        return this.sessionService.close(input.id, input.time);
      }
      case 'session.diagnose': return this.diagnoseSession(input);
      case 'session.diagnose.cancel': return this.cancelSessionDiagnosis(input.sessionId);
      case 'session.delete': return this.deleteSession(input);
      case 'session.attach': return this.sessionService.attach(input.id, input.evidence || {});
      case 'session.removeEvidence': return { removed: this.sessionService.removeEvidence(input.id, input.evidenceId) };
      case 'session.export': return { text: this.sessionService.export(input.id), fileName: 'netdeck-session-' + (input.id || 'all') + '.md' };
      case 'session.capture': return this.sessionService.capture(input.id, input.kind, input.params || {}, input.result || {});
      default: throw new Error('未知的运维操作：' + method);
    }
  }

  captureSessionEvidence(method, params, data) {
    const kinds = {
      'ping.run': 'ping', 'tcping.start': 'tcping', 'trace.start': 'trace', 'snmp.query': 'snmp',
      'probe.http': 'http-probe', 'probe.dns': 'dns-probe', 'capture.analyze': 'capture-analysis'
    };
    const kind = kinds[method];
    if (!kind || !data || typeof data !== 'object') return;
    const input = params || {};
    const target = input.target || input.host || input.name || input.url || (data.target || data.host || '');
    const session = target ? this.sessionService.matchTarget(target) : null;
    if (!session) return;
    this.sessionService.capture(session.id, kind, input, data);
    this.emitEvent('ops.session', { sessionId: session.id });
  }

  /* ---------------------------------------------------------- dispatch */
  async invoke(method, params) {
    if (this.disposed) return { ok: false, error: '引擎已关闭' };
    try {
      if (/^(?:event|session)\./.test(method)) return { ok: true, data: await this.opsInvoke(method, params) };
      let data;
      switch (method) {
        case 'snapshot': data = this.publicSnapshot(); break;
        case 'refresh': await this.refreshSnapshot(); data = this.publicSnapshot(); break;
        case 'bootstrap':
        case 'start': data = await this.bootstrap(); break;
        case 'diagnostics': data = await this.diagnostics(); break;
        case 'diagnostics.export': data = await this.diagnosticsExport(params); break;
        case 'ports.refresh': data = await this.portsRefresh(params); break;
        case 'counters.reset': data = this.resetCounters(); break;
        case 'traffic.reset': data = this.resetTraffic(params && params.ifIndex); break;
        case 'binding.add': data = await this.bindingAdd(params); break;
        case 'binding.addRange': data = await this.bindingAddRange(params); break;
        case 'binding.apply': data = await this.bindingApply(params); break;
        case 'binding.remove': data = await this.bindingRemove(params); break;
        case 'binding.clearManaged': data = await this.bindingClearManaged(); break;
        case 'adapter.dns': data = await this.adapterSetDns(params); break;
        case 'adapter.wins': data = await this.adapterSetWins(params); break;
        case 'adapter.metric': data = await this.adapterSetMetric(params); break;
        case 'adapter.netbios': data = await this.adapterSetNetbios(params); break;
        case 'adapter.suffix': data = await this.adapterSetSuffix(params); break;
        case 'adapter.primary': data = await this.adapterSetPrimary(params); break;
        case 'adapter.dhcp': data = await this.adapterSetDhcp(params); break;
        case 'route.add': data = await this.routeAdd(params); break;
        case 'route.remove': data = await this.routeRemove(params); break;
        case 'mac.apply': data = await this.macApply(params); break;
        case 'mac.restore': data = await this.macRestore(params); break;
        case 'mac.scan': data = await this.macScanRun(params); break;
        case 'scan.start': data = await this.scanStart(params); break;
        case 'scan.cancel': data = this.scanCancel(); break;
        case 'ping.run': data = await this.pingRun(params); break;
        case 'ping.stop': data = this.pingStop(); break;
        case 'ping.clear': data = this.pingClear(); break;
        case 'batch.pingStart': data = this.batchPingStart(params); break;
        case 'batch.pingStop': data = this.batchPingStop(); break;
        case 'batch.pingToggle': data = this.batchPingToggle(params); break;
        case 'batch.pingClear': data = this.batchPingClear(); break;
        case 'tcping.start': data = await this.tcpingStart(params); break;
        case 'tcping.stop': data = this.tcpingStop(); break;
        case 'tcping.clear': data = this.tcpingClear(); break;
        case 'mapping.create': data = await this.mappingCreate(params); break;
        case 'mapping.update': data = await this.mappingUpdate(params); break;
        case 'mapping.remove': data = await this.mappingRemove(params); break;
        case 'mapping.toggle': data = await this.mappingToggle(params); break;
        case 'service.start': data = await this.serviceStart(params); break;
        case 'service.stop': data = await this.serviceStop(params); break;
        case 'service.stopAll': data = await this.serviceStopAll(); break;
        case 'service.config': data = await this.serviceConfig(params); break;
        case 'service.send': data = await this.serviceSend(params); break;
        case 'service.clearLog': data = this.serviceClearLog(params); break;
        case 'service.openFolder': data = await this.serviceOpenFolder(params); break;
        case 'terminal.create': data = await this.terminalCreate(params); break;
        case 'terminal.write': data = this.terminalWrite(params); break;
        case 'terminal.reconnect': data = await this.terminalReconnect(params); break;
        case 'terminal.serialPorts': data = await this.terminalSerialPorts(params); break;
        case 'terminal.close': data = await this.terminalClose(params); break;
        case 'terminal.saveLog': data = await this.terminalSaveLog(params); break;
        case 'terminal.saved': data = { connections: this.terminalSaved() }; break;
        case 'terminal.saveConnection': data = this.terminalSaveConnection(params); break;
        case 'terminal.deleteConnection': data = this.terminalDeleteConnection(params); break;
        case 'terminal.chooseKey': data = await this.chooseKeyFile(); break;
        case 'terminal.hostDecision': data = this.terminal.decideHostKey(params && params.id, Boolean(params && params.accept)); break;
        case 'terminal.knownHosts': data = { knownHosts: this.terminal.knownHostsList() }; break;
        case 'terminal.forgetHost': data = this.terminal.forgetKnownHost(params && params.keyId); break;
        case 'capture.start': data = await this.captureStart(params); break;
        case 'capture.stop': data = await this.captureStop(); break;
        case 'capture.clear': data = this.captureClear(); break;
        case 'capture.open': data = await this.captureOpen(params); break;
        case 'capture.export': data = await this.captureExport(params); break;
        case 'capture.packet': data = this.capturePacket(params); break;
        case 'capture.devices': data = await this.captureDevices(); break;
        case 'capture.chooseDir': data = await this.captureChooseDir(); break;
        case 'send.start': data = await this.sendStart(params); break;
        case 'send.stop': data = await this.sendStop(); break;
        case 'send.preview': data = this.sendPreview(params); break;
        case 'settings.set': data = await this.settingsSet(params); break;
        case 'storage.info': data = await this.localDataInfo(); break;
        case 'storage.clear': data = await this.localDataClear(params); break;
        case 'capture.reveal': {
          const target = this.capture.captureDir();
          await this.openPath(target);
          data = { path: target };
          break;
        }
        case 'path.open': {
          const target = String((params && params.path) || '');
          if (!target) throw new Error('缺少路径');
          const root = path.resolve(this.userData);
          const full = path.resolve(target);
          /* 只允许打开配置目录内的文件，避免渲染层任意拉起本机程序。 */
          if (full !== root && !full.startsWith(root + path.sep)) throw new Error('只能打开配置目录内的路径');
          const opened = await this.openPath(full);
          data = { path: full, opened };
          break;
        }
        case 'lanim.start': data = await this.lanIM.start(); break;
        case 'lanim.stop': data = await this.lanIM.stop(true); break;
        case 'lanim.getState': data = this.lanIM.getState(); break;
        case 'lanim.getConfig': data = this.lanIM.getConfig(); break;
        case 'lanim.updateConfig': data = await this.lanIM.updateConfig(params); break;
        case 'lanim.getContacts': data = this.lanIM.getContacts(); break;
        case 'lanim.addContact': data = await this.lanIM.addContactByIP(params.ip, { port: params.port, controlPort: params.controlPort }); break;
        case 'lanim.removeContact': data = this.lanIM.removeContact(params.ip); break;
        case 'lanim.removeContacts': data = this.lanIM.removeContacts(params.targets || params.ip); break;
        case 'lanim.setContactRemark': data = this.lanIM.setContactRemark(params.ip, params.remark); break;
        case 'lanim.setContactStar': data = this.lanIM.setContactStar(params.ip, params.starred); break;
        case 'lanim.setContactTrusted': data = this.lanIM.setContactTrusted(params.ip, params.trusted); break;
        case 'lanim.setContactGroup': data = this.lanIM.setContactGroup(params.ip, params.group); break;
        case 'lanim.setContactAvatar': data = this.lanIM.setContactAvatar(params.ip, params.avatar); break;
        case 'lanim.scanStart': data = await this.lanIM.startScan(params); break;
        case 'lanim.scanStop': data = this.lanIM.stopScan(); break;
        case 'lanim.getScanState': data = this.lanIM.getScanState(); break;
        case 'lanim.sendMessage': data = await this.lanIM.sendMessage(params.toIP, params.content, params.type); break;
        case 'lanim.retryMessage': data = await this.lanIM.retryMessage(params.contactIP, params.messageId); break;
        case 'lanim.retryAllQueued': data = await this.lanIM.retryAllQueued(params.contactIP); break;
        case 'lanim.cancelMessage': data = this.lanIM.cancelMessage(params.contactIP, params.messageId); break;
        case 'lanim.cancelAllQueued': data = this.lanIM.cancelAllQueued(params.contactIP); break;
        case 'lanim.probeContact': data = await this.lanIM.probeContact(params.ip); break;
        case 'lanim.getMessages': data = this.lanIM.getMessages(params.contactIP, params.markRead); break;
        case 'lanim.getGroups': data = this.lanIM.getGroups(); break;
        case 'lanim.createGroup': data = this.lanIM.createGroup(params.name, params.members); break;
        case 'lanim.deleteGroup': data = this.lanIM.deleteGroup(params.groupId); break;
        case 'lanim.getGroupMessages': data = this.lanIM.getGroupMessages(params.groupId, params.markRead); break;
        case 'lanim.clearGroupMessages': data = this.lanIM.clearGroupMessages(params.groupId); break;
        case 'lanim.sendGroupMessage': data = await this.lanIM.sendGroupMessage(params.groupId, params.content, params.type); break;
        case 'lanim.getEndpoints': data = this.lanIM.getEndpoints(); break;
        case 'lanim.saveEndpoint': data = await this.lanIM.saveEndpoint(params); break;
        case 'lanim.checkEndpoint': data = await this.lanIM.checkEndpoint(params.ip, params.controlPort); break;
        case 'lanim.removeEndpoint': data = this.lanIM.removeEndpoint(params.ip, params.controlPort); break;
        case 'lanim.getDiscoveryDiagnostics': data = this.lanIM.getDiscoveryDiagnostics(); break;
        case 'lanim.getRecent': data = this.lanIM.getRecent(params.limit); break;
        case 'lanim.getClipboardState': data = this.lanIM.getClipboardState(); break;
        case 'lanim.setClipboardEnabled': data = this.lanIM.setClipboardEnabled(params.enabled); break;
        case 'lanim.sendClipboard': data = await this.lanIM.sendClipboard(params.toIP, params.content); break;
        case 'lanim.acceptClipboard': data = await this.lanIM.acceptClipboard(params.id); break;
        case 'lanim.rejectClipboard': data = this.lanIM.rejectClipboard(params.id); break;
        case 'lanim.clearMessages': {
          data = this.lanIM.clearMessages(params.contactIP);
          const contact = this.lanIM.resolveContact(params.contactIP);
          if (data.ok) this.emitEvent('lanim.messagesChanged', {
            contactIP: contact ? contact.deviceId : '',
            contactFingerprint: contact ? contact.fingerprint : ''
          });
          break;
        }
        case 'lanim.sendFile': data = await this.lanIM.sendFile(params.toIP, params.filePath); break;
        case 'lanim.sendFiles': data = await this.lanIM.sendFiles(params.targets, params.filePaths); break;
        case 'lanim.acceptFile': data = await this.lanIM.acceptFile(params.transferId, params.savePath); break;
        case 'lanim.rejectFile': data = this.lanIM.rejectFile(params.transferId); break;
        case 'lanim.listTransfers': data = this.lanIM.listTransfers(); break;
        case 'lanim.pauseTransfer': data = this.lanIM.pauseTransfer(params.transferId); break;
        case 'lanim.resumeTransfer': data = this.lanIM.resumeTransfer(params.transferId); break;
        case 'lanim.cancelTransfer': data = await this.lanIM.cancelTransfer(params.transferId); break;
        case 'lanim.retryTransfer': data = await this.lanIM.retryTransfer(params.transferId); break;
        case 'lanim.openTransfer': {
          const target = this.lanIM.resolveTransferOpenPath(params.transferId, params.kind);
          const opened = await this.openPath(target);
          if (!opened) throw new Error('系统未能打开该路径');
          data = { path: target, opened: true };
          break;
        }
        case 'lanim.chooseFile': data = await this.chooseFileForSend(); break;
        case 'lanim.chooseFiles': data = await this.chooseFilesForSend(); break;
        case 'lanim.readClipboard': data = { text: await this.lanIM.readSystemClipboard() }; break;
        case 'lanim.chooseFolder': data = await this.chooseFolderForSend(); break;
        case 'lanim.chooseSavePath': data = await this.chooseSavePathForFile(params.fileName); break;
        case 'lanim.chooseSaveDir': data = await this.chooseSaveDir(); break;
        case 'dialog.chooseDir': data = await this.chooseSaveDir({ title: '选择文件夹' }); break;
        case 'speedtest.getState': data = await this.speedTest.getState(); break;
        /* 服务端会话上百路时波形点只随最活跃的几路下发；界面选中哪一路就额外把
           那一路的波形带上，否则点开低速客户端会看到一条空曲线。 */
        case 'speedtest.setFocusPeer': data = await this.speedTest.setFocusPeer(params && params.id); break;
        case 'speedtest.getConfig': data = await this.speedTest.getConfig(); break;
        case 'speedtest.updateConfig': data = await this.speedTest.updateConfig(params); break;
        case 'speedtest.startServer': data = await this.speedtestStartServer(params); break;
        case 'speedtest.stopServer': data = await this.speedtestStopServer(); break;
        case 'speedtest.startClient': data = await this.speedtestStartClient(params); break;
        case 'speedtest.stopClient': data = await this.speedtestStopClient(); break;
        case 'speedtest.exportReport': data = await this.speedtestExport(params); break;
        case 'speedtest.reportText': data = { text: await this.speedTest.reportText(params && params.format, params && params.id) }; break;
        case 'speedtest.getHistory': data = await this.speedTest.getHistory(); break;
        case 'speedtest.getHistoryReport': data = await this.speedTest.getHistoryReport(params && params.id); break;
        case 'speedtest.deleteHistory': data = await this.speedTest.deleteHistory(params && params.id); break;
        case 'speedtest.clearHistory': data = await this.speedTest.clearHistory(); break;
        case 'trace.start': data = await this.traceStart(params); break;
        case 'trace.stop': data = await this.traceStop(); break;
        case 'trace.state': data = this.traceState(); break;
        case 'snmp.query': data = await this.snmpQuery(params); break;
        case 'snmp.presets': data = this.snmpPresets(); break;
        case 'snmp.meta': data = this.snmpMeta(); break;
        case 'snmp.tree': data = this.snmpTree(params); break;
        case 'snmp.search': data = this.snmpSearch(params); break;
        case 'snmp.preset': data = await this.snmpPreset(params); break;
        case 'snmp.table': data = await this.snmpTable(params); break;
        case 'snmp.trapStart': data = await this.snmpTrapStart(params); break;
        case 'snmp.trapStop': data = await this.snmpTrapStop(); break;
        case 'snmp.trapClear': data = this.snmpTrapClear(); break;
        case 'snmp.trapState': data = this.snmpTrapState(); break;
        case 'probe.http': data = await this.probeHttp(params); break;
        case 'probe.dns': data = await this.probeDns(params); break;
        case 'capture.analyze': data = this.captureAnalyze(params); break;
        case 'capture.stream': data = this.captureStream(params); break;
        case 'capture.object': data = this.captureObject(params); break;
        case 'capture.exportObject': data = await this.captureExportObject(params); break;
        default:
          throw new Error('未知的真实引擎操作：' + method);
      }
      this.captureSessionEvidence(method, params, data);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err), code: err && err.code };
    }
  }
}

module.exports = { Backend, endpointFamily, addressFamilyOf, prefixToMask,
  BRIDGE_TRIM_DELAY_MS, BRIDGE_TRIM_RETRY_MS, BRIDGE_TRIM_MAX_TRIES };
