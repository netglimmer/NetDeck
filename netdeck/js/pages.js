/* NetDeck — page templates */
(function () {
  const PAGES = window.IPOP_PAGES;
  const icon = window.icon;
  const Charts = window.Charts;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function adapterList(state) {
    return Array.isArray(state.adapters) ? state.adapters : [];
  }
  function activeAdapter(state, id) {
    const list = adapterList(state);
    return list.find(a => a.id === (id || state.adapter)) || list[0] || {
      id: '', short: '未检测到接口', name: '未检测到网络接口', type: '以太网', ip: '—', mask: '—', gateway: '—',
      dns: '—', mac: '—', originalMac: '—', ipv6: '—', dhcp: false, speed: '—', mtu: 1500, state: 'down',
      rxRate: '0 B/s', txRate: '0 B/s', rxTotal: '0 B', txTotal: '0 B', rxMbps: 0, txMbps: 0
    };
  }
  function head(state, id, actions) {
    const p = PAGES[id];
    return '<header class="page-head">' +
      '<div class="page-head-main">' +
        '<div class="eyebrow">' + esc(p.eyebrow) + '</div>' +
        '<h1 class="page-title">' + esc(p.title) + '</h1>' +
        '<p class="page-desc">' + esc(p.desc) + '</p>' +
      '</div>' +
      '<div class="page-actions">' + (actions || '') + '</div>' +
    '</header>';
  }
  function statCard(o) {
    return '<div class="stat-card"' + (o.title ? ' title="' + esc(o.title) + '"' : '') + '>' +
      '<div class="stat-top"><div class="stat-label">' + o.label + '</div><div class="stat-icon ' + (o.tone || '') + '">' + icon(o.icon || 'activity') + '</div></div>' +
      '<div><div class="stat-value ' + (o.valueClass || '') + '">' + o.value + (o.unit ? '<span class="unit">' + o.unit + '</span>' : '') + '</div>' +
      '<div class="stat-meta">' + (o.meta || '') + '</div></div>' +
      (o.spark ? '<div class="stat-spark">' + o.spark + '</div>' : '') +
    '</div>';
  }
  function adapterOptions(state, attr, selected) {
    const list = adapterList(state);
    if (!list.length) return '<option value="">' + (state.real ? '未检测到网络接口' : '暂无接口数据') + '</option>';
    return list.map(a => '<option value="' + esc(a.id) + '"' + (a.id === selected ? ' selected' : '') + '>' + esc(a.short + ' · ' + a.name) + '</option>').join('');
  }
  function ipToNumber(value) {
    const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const parts = m.slice(1).map(Number);
    if (!parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
    return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
  }
  function bindRangeInfo(state) {
    const first = ipToNumber(state.bindStart);
    const last = ipToNumber(state.bindEnd);
    const raw = parseInt(state.bindStep, 10);
    const step = Number.isFinite(raw) ? Math.max(1, Math.min(255, raw)) : 1;
    if (first == null || last == null || last < first) return { valid: false, step, count: 0 };
    return { valid: true, step, count: Math.floor((last - first) / step) + 1 };
  }
  /* 路由表显示顺序按目标地址排列：0.0.0.0（默认路由）在最上，
     255.255.255.255（广播）在最下；IPv4 先于 IPv6，同一目标再按掩码、
     网关与跃点排序，方便逐行比对整张表。 */
  function routeFamilyOf(row) {
    return Number(row && row.family) === 6 || String((row && row.dest) || '').includes(':') ? 6 : 4;
  }
  function routeDestValue(row) {
    if (routeFamilyOf(row) === 4) {
      const value = ipToNumber(row.dest);
      return value == null ? Number.MAX_SAFE_INTEGER : value;
    }
    return 0;
  }
  function routeMaskValue(row) {
    const prefix = maskPrefix(row.mask);
    if (prefix != null) return prefix;
    const m = String(row.mask == null ? '' : row.mask).match(/^\/(\d{1,3})$/);
    if (m) return Number(m[1]);
    return 0;
  }
  function sortRoutes(rows) {
    return rows.slice().sort((a, b) => {
      const fa = routeFamilyOf(a);
      const fb = routeFamilyOf(b);
      if (fa !== fb) return fa - fb;
      if (fa === 4) {
        const da = routeDestValue(a);
        const db = routeDestValue(b);
        if (da !== db) return da - db;
      } else {
        const sa = String(a.dest || '');
        const sb = String(b.dest || '');
        if (sa !== sb) return sa < sb ? -1 : 1;
      }
      const ma = routeMaskValue(a);
      const mb = routeMaskValue(b);
      if (ma !== mb) return ma - mb;
      const ga = String(a.gateway || '');
      const gb = String(b.gateway || '');
      if (ga !== gb) return ga < gb ? -1 : 1;
      return (Number(a.metric) || 0) - (Number(b.metric) || 0);
    });
  }
  /* 全局流量显示单位：默认 B（字节），常规设置可切换为 b（比特）。
     只影响展示，状态、接口与测速引擎仍然按字节 / Mbps 传输。 */
  function flowBits() {
    return window.NETDECK_FLOW_UNIT === 'b';
  }
  function trimZero(text) {
    return String(text).replace(/\.0+$|(\.\d*?)0+$/, '$1');
  }
  function scaleText(value, units, base) {
    const n = Number(value) || 0;
    base = base || 1024;
    if (n < base) return trimZero(n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[0];
    let idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(base)));
    let v = n / Math.pow(base, idx);
    /* 1023.95 MB 会四舍五入成 “1024.0 MB”，越级显示才不会出现 1024 GB 这类结果。 */
    if (Number(v.toFixed(1)) >= base && idx < units.length - 1) {
      idx += 1;
      v = n / Math.pow(base, idx);
    }
    return trimZero(v.toFixed(idx >= 3 ? 2 : 1)) + ' ' + units[idx];
  }
  function bytesText(value) {
    return scaleText(flowBits() ? (Number(value) || 0) * 8 : (Number(value) || 0),
      flowBits() ? ['b', 'Kb', 'Mb', 'Gb', 'Tb'] : ['B', 'KB', 'MB', 'GB', 'TB'], 1024);
  }
  function mbpsText(value) {
    const n = Number(value) || 0;
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1));
  }
  function flowRateText(mbps) {
    const n = Number(mbps) || 0;
    if (flowBits()) return scaleText(n * 1e6, ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'], 1000);
    return scaleText(n * 125000, ['B/s', 'KB/s', 'MB/s', 'GB/s'], 1024);
  }
  function flowRateParts(mbps) {
    const text = flowRateText(mbps);
    const at = text.lastIndexOf(' ');
    return { value: text.slice(0, at), unit: text.slice(at + 1) };
  }
  function flowRateUnit() {
    return flowBits() ? 'Mbps' : 'MB/s';
  }
  /* 引擎返回的是 ISO 字符串：Windows 带本地时区偏移，Linux 与 JS 默认是 UTC。
     直接截断字符串会把 UTC 当本地时间显示，起算时间会整整差一个时区，
     所以必须解析成时间戳后按本地时区重新格式化。 */
  function stampText(value) {
    const raw = value == null ? '' : String(value);
    if (!raw) return '';
    const t = Date.parse(raw);
    if (!isFinite(t)) return raw.slice(0, 19).replace('T', ' ');
    const d = new Date(t);
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  const BOOT_SOURCES = {
    cim: '取自系统记录（Win32_OperatingSystem.LastBootUpTime）',
    tick: '由系统运行时长反推，未能读取系统开机记录',
    procfs: '由系统运行时长反推',
    snapshot: '取自本机快照',
    restored: '沿用上次的记录',
    none: '未能取得'
  };
  /* 累计流量的“起算时间”统一口径：网卡各自决定，聚合视图用开机时刻。 */
  function sinceInfo(adapter, totals, engine) {
    const t = totals || {};
    const src = engine || {};
    const bootAt = t.bootAt || t.sinceAt || src.bootAt || null;
    const manualAt = (adapter && adapter.manualAt) || null;
    const at = (adapter && (adapter.sinceAt || adapter.resetAt)) || t.sinceAt || t.resetAt || bootAt || null;
    const resets = Number(adapter ? adapter.counterResets : t.counterResets) || 0;
    const text = stampText(at);
    const cleared = Number(t.clearedAdapters) || 0;
    const notes = [];
    notes.push(text
      ? '累计值自 ' + text + '（' + (manualAt ? '手动清零' : '本次系统开机') + '）起算'
      : '引擎尚未取得起算时间');
    const sourceKey = String(src.bootSource || t.bootSource || '');
    if (sourceKey === 'cim' && bootAt) notes.push('开机时刻' + (BOOT_SOURCES.cim) + ' ' + stampText(bootAt));
    else if (BOOT_SOURCES[sourceKey]) notes.push('开机时刻' + BOOT_SOURCES[sourceKey] + (bootAt ? '：' + stampText(bootAt) : ''));
    if (resets) notes.push('已结转 ' + resets + ' 次计数器复位（驱动重置或 32 位计数器回绕）');
    if (!adapter && cleared) notes.push('其中 ' + cleared + ' 个网卡单独清零过，聚合值按各自起点相加');
    return {
      text,
      bootText: stampText(bootAt),
      manual: Boolean(manualAt),
      resets,
      label: text ? (manualAt ? '清零于 ' + text : '自 ' + text) : '起算时间未知',
      title: notes.join('；') + '。'
    };
  }
  function uptimeText(startedAt) {
    const ms = startedAt ? Date.now() - Number(startedAt) : 0;
    if (!ms || ms < 0) return '—';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function statusBadge(status) {
    if (status === 'up' || status === 'running' || status === 'connected' || status === '开放' || status === 'ok')
      return '<span class="badge ok"><span class="dot"></span>' + (status === '开放' ? '开放' : status === 'connected' ? '已连接' : status === 'ok' ? '成功' : '在线') + '</span>';
    if (status === 'warn') return '<span class="badge warn"><span class="dot"></span>注意</span>';
    return '<span class="badge"><span class="dot"></span>' + esc(status === 'stopped' ? '已停止' : status === 'down' ? '未连接' : status) + '</span>';
  }
  function protoIcon(proto, cls) {
    const label = String(proto || '—');
    const p = label.toLowerCase();
    const family = String(cls || '').toLowerCase();
    let c = 'proto-icon';
    if (p === 'raw' || p === 'ipv4' || p === 'ipv6' || p === 'ethernet') c += '';
    else if (p === 'http') c += ' http';
    else if (p.indexOf('tls') === 0 || p === 'sslv3') c += ' tls';
    else if (p === 'dns' || p === 'mdns' || p === 'llmnr' || p === 'nbns') c += ' dns';
    else if (family === 'icmp' || p === 'icmp' || p === 'icmpv6') c += ' icmp';
    else if (family === 'arp' || p === 'arp' || p === 'igmp') c += ' arp';
    else if (family === 'tcp' || p === 'tcp' || p === 'smb2' || p === 'smb' || p === 'ssh' || p === 'ftp' || p === 'ftp-data' || p === 'telnet' || p === 'smtp' || p === 'pop' || p === 'imap' || p === 'rdp') c += ' tcp';
    else c += ' udp';
    return '<span class="' + c + '" title="' + esc(label) + '">' + esc(label.toUpperCase()) + '</span>';
  }
  function empty(iconName, title, text) {
    return '<div class="empty"><div class="empty-icon">' + icon(iconName) + '</div><div class="empty-title">' + esc(title) + '</div><div class="empty-text">' + esc(text) + '</div></div>';
  }
  function ifaceIcon(a) {
    return a.type === '无线' ? 'wifi' : a.type === '回环' ? 'refresh' : 'ethernet';
  }
  function miniBars(level) {
    let out = '';
    for (let i = 0; i < 5; i++) out += '<i class="' + (i < level ? (i < level - 1 ? 'on' : 'mid') : '') + '"></i>';
    return '<span class="iface-bars">' + out + '</span>';
  }
  /* 引擎在 Windows 上返回中文作用域名，Linux 桥接返回英文，两者都要认。 */
  function isLinkScope(scope) {
    const text = String(scope == null ? '' : scope).toLowerCase();
    return text === 'link' || text === 'link-local' || text.indexOf('链路') >= 0;
  }
  function bindingSearchRows(state) {

    const q = (state.bindingSearch || '').toLowerCase();
    const pool = state.bindingShowAll === false ? state.bindings.filter(b => b.active) : state.bindings;
    return pool.filter(b => !q || (b.ip + ' ' + b.adapter + ' ' + b.kind).toLowerCase().includes(q));
  }
  function adapterIpv4Rows(a) {
    if (Array.isArray(a.ipv4) && a.ipv4.length) return a.ipv4;
    if (a.ip && a.ip !== '—') {
      return [{ ip: a.ip, mask: a.mask, kind: a.dhcp ? 'DHCP' : '静态', primary: true }];
    }
    return [];
  }
  function adapterGatewayRows(a) {
    const rows = Array.isArray(a.gateways) ? a.gateways.filter(item => item && item.gateway && ipToNumber(item.gateway) != null) : [];
    if (rows.length) return rows;
    if (a.gateway && a.gateway !== '—' && ipToNumber(a.gateway) != null) return [{ gateway: a.gateway, metric: 0 }];
    return [];
  }
  function adapterDnsServers(a) {
    if (Array.isArray(a.dnsServers) && a.dnsServers.length) return a.dnsServers;
    return String(a.dns || '').split(/[,\s]+/).filter(value => ipToNumber(value) != null || String(value).indexOf(':') >= 0);
  }
  function adapterWinsServers(a) {
    return Array.isArray(a.winsServers) ? a.winsServers.filter(value => ipToNumber(value) != null) : [];
  }
  function maskPrefix(mask) {
    const value = ipToNumber(mask);
    if (value == null) return null;
    const inverse = (~value) >>> 0;
    if (((inverse & (inverse + 1)) >>> 0) !== 0) return null;
    let count = 0;
    let n = value >>> 0;
    while (n) { count += n & 1; n >>>= 1; }
    return count;
  }
  function captureIfaceLabel(state) {
    if (state.captureIface === 'all') return '全部接口';
    const found = adapterList(state).find(x => x.id === state.captureIface);
    return found ? found.short : '未选择接口';
  }
  function clockText(value) {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(typeof value === 'number' || /^\d{13}$/.test(String(value)) ? Number(value) : value);
    if (isNaN(d.getTime())) return String(value);
    const p = n => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function lastSnapshotLabel(state) {
    const eng = state.engine || {};
    const at = Number(eng.lastRefresh) || 0;
    if (at) {
      const d = new Date(at);
      if (!isNaN(d.getTime())) return d.toTimeString().slice(0, 8);
    }
    const labels = (state.traffic && state.traffic.labels) || [];
    return labels.length ? String(labels[labels.length - 1]) : '—';
  }
  function lastVal(v) {
    const l = Array.isArray(v) ? v : [];
    return l.length ? l[l.length - 1] : null;
  }
  function sumArr(a, b) {
    const la = Array.isArray(a) ? a : [];
    const lb = Array.isArray(b) ? b : [];
    return la.map((v, i) => (Number(v) || 0) + (Number(lb[i]) || 0));
  }
  function pctChange(series) {
    const l = Array.isArray(series) ? series : [];
    if (l.length < 2) return '';
    const prev = Number(l[l.length - 2]), cur = Number(l[l.length - 1]);
    if (!isFinite(prev) || !isFinite(cur) || prev === 0) return '';
    const d = (cur - prev) / prev * 100;
    return (d >= 0 ? '↑ ' : '↓ ') + Math.abs(d).toFixed(1) + '% 较上次采样';
  }
  function mbpsBlock(v) {
    return v == null || !isFinite(Number(v)) ? '—' : flowRateText(v);
  }
  function rateChartOptions(value) {
    return { formatY: flowRateText, rateUnit: true, tooltipDecimals: 2 };
  }

  const Pages = {};

  /* ============================================================
     Overview
     ============================================================ */
  Pages.overview = function (state) {
    const adapters = adapterList(state).filter(x => x.type !== '回环' && String(x.id) !== 'lo');
    const scopeId = state.throughputAdapter || 'all';
    /* 明确按 id 查找，避免网卡被拔出后悄然回退到列表中的第一块网卡。 */
    const scopeAdapter = scopeId === 'all' ? null : (adapters.find(a => a.id === scopeId) || null);
    const aggregate = state.traffic || { labels: [], rx: [], tx: [] };
    const scoped = scopeAdapter && state.trafficByAdapter ? state.trafficByAdapter[scopeAdapter.id] : null;
    const t = scopeAdapter ? (scoped && Array.isArray(scoped.rx) ? scoped : { labels: [], rx: [], tx: [] }) : aggregate;
    const hasChart = Array.isArray(t.rx) && t.rx.length > 1;
    const chart = hasChart ? Charts.areaChart([
      { name: '下行', color: 'var(--accent)', values: t.rx },
      { name: '上行', color: 'var(--blue)', values: t.tx }
    ], Object.assign({ height: 212, labels: t.labels, ticks: 4 }, rateChartOptions()))
      : '<div class="chart-placeholder"><div class="empty" style="padding:24px 10px"><div class="empty-icon">' + icon('activity') + '</div><div class="empty-title">正在采集' + (scopeAdapter ? esc(scopeAdapter.short) : '本机') + '吞吐</div><div class="empty-text">' + (state.real ? '引擎每 1 秒读取一次接口计数器，速率按两次采样的真实间隔折算；采样满两个点后自动绘制曲线。' : '演示数据尚未载入。') + '</div></div></div>';
    const packets = state.capturePackets.length;
    const capturing = state.capture;
    const online = adapters.filter(x => x.state === 'up');
    const totals = state.totals || { rxBytes: 0, txBytes: 0, rxRate: 0, txRate: 0 };
    const runningServices = (state.services || []).filter(s =>
      !s.lanIM && (s.role || 'server') === 'server' && s.status === 'running').length;
    const QUICK_LIMIT = window.MOCK.QUICK_ACTION_LIMIT;
    /* 只按 id 还原任务：清单里删掉的条目自然消失，不会让持久化的设置变成崩溃点。 */
    const quickTiles = (Array.isArray(state.quickActions) ? state.quickActions : [])
      .map(id => window.MOCK.QUICK_ACTIONS.find(a => a.id === id))
      .filter(Boolean)
      .map(a => {
        if (a.id === 'capture' && capturing) return Object.assign({}, a, { title: '停止捕获', sub: '正在写入缓冲区', icon: 'stop', action: 'stop-capture' });
        if (a.id === 'services' && runningServices) return Object.assign({}, a, { sub: runningServices + ' 个服务运行中' });
        return a.service ? Object.assign({}, a, { action: 'quick-service' }) : a;
      });
    const serviceConns = (state.services || []).reduce((n, x) => n + (Number(x.conns) || 0), 0);
    const established = (state.localPorts || []).filter(p => p.state === 'ESTABLISHED').length;
    const listening = (state.localPorts || []).filter(p => p.state === 'LISTENING').length;
    const sys = state.system || {};
    const engine = state.engine || {};
    const peakRx = hasChart ? Math.max.apply(null, t.rx) : 0;
    const rxNow = scopeAdapter
      ? (Number(scopeAdapter.rxMbps) || 0)
      : (Number(totals.rxRate) || (hasChart ? (lastVal(t.rx) || 0) : 0));
    const txNow = scopeAdapter
      ? (Number(scopeAdapter.txMbps) || 0)
      : (Number(totals.txRate) || (hasChart ? (lastVal(t.tx) || 0) : 0));
    const rateKnown = scopeAdapter
      ? hasChart || Number(scopeAdapter.rxBps) + Number(scopeAdapter.txBps) > 0
      : hasChart || Number(totals.rxBps) + Number(totals.txBps) > 0;
    /* 引擎会把唤醒、切后台、链路翻动、计数器复位这些“测不准”的帧标成 invalid，
       此时速率是 0 而不是真实流量，界面必须显式说明，不能让用户误读为断流。 */
    const rateValid = scopeAdapter ? scopeAdapter.rateValid !== false : totals.rateValid !== false;
    const sampleSeconds = Number(scopeAdapter ? scopeAdapter.sampleSeconds : totals.sampleSeconds) || 0;
    const sampleNote = '速率 = 两次采样之间的字节差 ÷ 实测间隔' +
      (sampleSeconds ? '（本帧 ' + sampleSeconds.toFixed(2) + ' 秒）' : '') +
      (rateValid ? '' : '；本帧被判定为无效（链路变化或计数器复位），速率按 0 显示') + '。';
    const rxTotal = scopeAdapter ? (Number(scopeAdapter.rxSince) || 0) : (Number(totals.rxBytes) || 0);
    const txTotal = scopeAdapter ? (Number(scopeAdapter.txSince) || 0) : (Number(totals.txBytes) || 0);
    const bytesTotal = rxTotal + txTotal;
    const since = sinceInfo(scopeAdapter, totals, engine);
    const sincePhrase = since.text
      ? since.text + '（' + (since.manual ? '本范围手动清零' : '本次系统开机') + '）'
      : '引擎尚未取得起算时间';
    const sparkRx = hasChart ? t.rx.slice(-12) : [];
    const sparkTx = hasChart ? t.tx.slice(-12) : [];
    const sparkTotal = sparkRx.map((v, i) => (Number(v) || 0) + (Number(sparkTx[i]) || 0));
    const aggregateRxSpark = Array.isArray(aggregate.rx) ? aggregate.rx.slice(-12) : [];
    const scopeLabel = scopeAdapter ? scopeAdapter.short + ' · ' + (scopeAdapter.ip === '—' ? '未连接' : scopeAdapter.ip) : '全部非回环接口 · 聚合';
    const scopeNote = (scopeAdapter ? '所选网卡' : '所有非回环网卡（含虚拟网卡）') +
      '的累计流量 = 自 ' + sincePhrase + ' 起的接收 + 发送字节之和，' +
      '读数直接来自系统接口计数器，与引擎何时启动无关。' +
      '手动清零只影响当前范围；驱动复位或 32 位计数器回绕时，之前的字节会结转到新起点，不会凭空消失。' +
      (since.resets ? '（本范围已结转 ' + since.resets + ' 次计数器复位）' : '');
    const adapterSelect = '<select class="select sm throughput-scope" data-role="overview-adapter" title="切换后，吞吐曲线、实时速率与累计值只统计所选网卡">' +
      '<option value="all"' + (!scopeAdapter ? ' selected' : '') + '>全部非回环接口 · 聚合</option>' +
      (adapters.length ? adapters.map(x => '<option value="' + esc(x.id) + '"' + (scopeAdapter && x.id === scopeAdapter.id ? ' selected' : '') + '>' + esc(x.short + ' · ' + (x.ip === '—' ? '未连接' : x.ip)) + '</option>').join('')
        : '<option value="" disabled>' + (state.real ? '未检测到网络接口' : '暂无接口数据') + '</option>') +
    '</select>';
    return '<section class="page">' +
      head(state, 'overview',
        '<span class="chip"><span class="dot-status ' + (online.length ? 'ok' : 'off') + '"></span>' + online.length + ' / ' + adapters.length + ' 个接口在线</span>' +
        '<button class="btn" data-action="refresh-overview">' + icon('refresh') + '刷新态势</button>' +
        '<button class="btn primary" data-action="quick-terminal">' + icon('terminal') + '打开终端</button>'
      ) +
      '<div class="grid cols-4">' +
        statCard({
          label: '在线接口', icon: 'ethernet',
          value: String(online.length) + '<span class="unit">/ ' + adapters.length + '</span>',
          meta: '<span class="dot-status ' + (online.length ? 'ok' : 'off') + '"></span>全部非回环接口',
          spark: aggregateRxSpark.length ? Charts.sparkline(aggregateRxSpark, 'var(--accent)') : ''
        }) +
        statCard({
          label: '实时吞吐', icon: 'waveform', tone: 'blue',
          title: '当前统计范围：' + scopeLabel + '。' + sampleNote,
          value: (() => { const p = flowRateParts(rxNow + txNow); return p.value + '<span class="unit">' + p.unit + '</span>'; })(),
          meta: (scopeAdapter ? esc(scopeAdapter.short) + ' · ' : '聚合 · ') + '↓ ' + flowRateText(rxNow) + ' · ↑ ' + flowRateText(txNow) + (rateValid ? '' : ' · 本帧无效'),
          spark: sparkTotal.length ? Charts.sparkline(sparkTotal, 'var(--blue)') : ''
        }) +
        statCard({
          label: '活动连接', icon: 'server', tone: 'purple',
          value: String(established) + '<span class="unit">条</span>', meta: '监听 ' + listening + ' · 服务连接 ' + serviceConns
        }) +
        statCard({
          label: '报文捕获', icon: 'capture', tone: 'amber',
          value: capturing ? String(packets) + '<span class="unit">个</span>' : '已停止',
          meta: capturing ? '<span class="dot-status live"></span>正在抓取 ' + esc(captureIfaceLabel(state)) : packets ? '最近会话 · ' + packets + ' 个报文' : '尚未开始捕获',
          spark: ''
        }) +
      '</div>' +

      '<div class="grid hero-grid" style="margin-top:14px">' +
        '<div class="card traffic-hero">' +
          '<div class="card-head">' +
            '<div class="card-head-main"><h3 class="card-title">' + icon('activity') + '实时吞吐</h3><div class="card-sub">' + (hasChart
              ? (scopeAdapter ? esc(scopeAdapter.short) + ' · ' + esc(scopeAdapter.ip) + ' · ' + t.labels.length + ' 个采样点 · 每 1 秒' : '非回环接口聚合 · ' + t.labels.length + ' 个采样点 · 每 1 秒')
              : (scopeAdapter ? esc(scopeAdapter.short) + ' · 等待采样' : '非回环接口聚合 · 等待采样')) + '</div></div>' +
            '<div class="card-actions">' + adapterSelect + (hasChart ? '<span class="chart-live-dot">LIVE</span>' : '') + '<div class="legend" style="margin-left:2px"><span class="legend-item"><span class="legend-swatch"></span>下行</span><span class="legend-item"><span class="legend-swatch blue"></span>上行</span></div></div>' +
          '</div>' +
          '<div class="traffic-summary">' +
            '<div class="ts-block" title="' + esc(sampleNote) + '"><span class="ts-label">当前下行</span><span class="ts-value rx">' + (rateKnown ? flowRateText(rxNow) : '—') + '</span></div>' +
            '<div class="ts-block" title="' + esc(sampleNote) + '"><span class="ts-label">当前上行</span><span class="ts-value tx">' + (rateKnown ? flowRateText(txNow) : '—') + '</span></div>' +
            '<div class="ts-block" title="采样窗口内出现过的最大下行速率（本条曲线口径）"><span class="ts-label">采样峰值</span><span class="ts-value">' + (hasChart ? flowRateText(peakRx) : '—') + '</span></div>' +
            '<div class="ts-block ts-totals" title="' + esc(scopeNote) + '">' +
              '<span class="ts-label">累计流量 · 收+发 <button class="icon-btn" style="width:20px;height:20px" data-action="reset-traffic" data-id="' + (scopeAdapter ? esc(scopeAdapter.id) : 'all') + '" title="清零当前范围的累计流量，起算时间改为清零时刻（' + esc(sincePhrase) + '）">' + icon('refresh') + '</button></span>' +
              '<span class="ts-value">' + (bytesTotal > 0 ? esc(bytesText(bytesTotal)) : '—') + '</span>' +
              /* 收/发与“起算时间”分两行：原来挤在同一行时，长起算文案（含日期与来源说明）
                 会把整块挤到换行，把右侧角标顶进曲线区。现在各自截断，完整内容看 title。 */
              '<span class="ts-sub"><span class="rx">↓ ' + esc(bytesText(rxTotal)) + '</span><span class="tx">↑ ' + esc(bytesText(txTotal)) + '</span></span>' +
              '<span class="ts-since" title="起算时间：' + esc(sincePhrase) + '（' + esc(since.title) + '）">自 ' + esc(sincePhrase) + '</span>' +
            '</div>' +
            '<div class="ts-block ts-flag" title="' + esc(scopeLabel + '：' + since.title) + '"><span class="ts-delta">' + esc(state.capture ? '捕获进行中' : (rateValid ? '接口计数器直读' : '本帧速率无效')) + '</span></div>' +
          '</div>' +
          '<div class="traffic-chart">' + chart + '</div>' +
        '</div>' +
        '<div class="stack">' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('zap') + '快捷操作</h3></div>' +
              '<div class="card-actions"><span class="xs muted">' + quickTiles.length + ' / ' + QUICK_LIMIT + ' 项</span>' +
                '<button class="btn sm ghost" data-action="quick-action-manage">' + icon('plus') + '添加任务</button></div></div>' +
            '<div class="card-body" style="padding-top:13px">' +
              (quickTiles.length
                ? '<div class="quick-actions">' + quickTiles.map(tile =>
                    '<div class="action-tile-wrap">' +
                      '<button class="action-tile" ' + (tile.nav ? 'data-nav="' + esc(tile.nav) + '"' : 'data-action="' + esc(tile.action) + '"' + (tile.service ? ' data-id="' + esc(tile.service) + '"' : '')) + '>' +
                        '<span class="action-tile-icon">' + icon(tile.icon) + '</span>' +
                        '<span><span class="action-tile-title">' + esc(tile.title) + '</span><span class="action-tile-sub">' + esc(tile.sub) + '</span></span>' +
                      '</button>' +
                      '<button class="action-tile-remove" data-action="quick-action-remove" data-id="' + esc(tile.id) + '" title="移除“' + esc(tile.title) + '”" aria-label="移除 ' + esc(tile.title) + '">' + icon('close') + '</button>' +
                    '</div>').join('') + '</div>'
                : '<div class="mini-note">' + icon('info') + '<span>还没有快捷任务。点击右上角“添加任务”，把常用操作放到工作台，最多 ' + QUICK_LIMIT + ' 项。</span></div>') +
            '</div>' +
            '<div class="card-body" style="padding-top:0">' +
              '<div class="system-status"><div class="system-status-icon">' + icon(state.demo || sys.admin ? 'shield' : 'alert') + '</div><div><div class="system-status-title">' + esc(state.demo ? '系统运行正常' : sys.admin ? '管理员权限已获取' : '当前为受限权限') + '</div><div class="system-status-sub">' + esc(state.demo ? '浏览器演示模式 · 内置示例数据' : (sys.os || '未读取系统信息') + ' · 引擎 ' + (engine.version || '—') + ' · 已运行 ' + uptimeText(engine.startedAt) + (state.real && since.bootText ? ' · 开机 ' + since.bootText : '')) + '</div></div>' +
              (state.real
                ? (engine.error ? '<span class="badge warn" style="margin-left:auto"><span class="dot"></span>桥接异常</span>' : '<span class="badge ok" style="margin-left:auto"><span class="dot"></span>本机数据</span>')
                : '<span class="badge plain" style="margin-left:auto"><span class="dot"></span>演示</span>') +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="grid split-wide" style="margin-top:14px">' +
        '<div class="card overview-interface-card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('layers') + '接口状态</h3><div class="card-sub">' + online.length + ' 个接口在线 · ' + (state.real ? 'IP Helper 直读' : '演示数据') + '</div></div><div class="card-actions"><button class="btn sm ghost" data-nav="ip-binding">管理接口' + icon('chevron-right') + '</button></div></div>' +
          '<div class="card-body" style="padding-top:7px;padding-bottom:9px">' +
            (adapters.length ? adapters.map(x => '<div class="iface-row">' +
              '<span class="iface-icon">' + icon(ifaceIcon(x)) + '</span>' +
              '<div class="iface-row-main"><div class="iface-name">' + esc(x.short + ' · ' + x.name) + '</div><div class="iface-ip">' + esc(x.ip) + (x.gateway && x.gateway !== '—' ? ' <span class="muted">→ ' + esc(x.gateway) + '</span>' : '') + '</div></div>' +
              (x.state === 'up' ? miniBars(x.type === '回环' ? 2 : x.linkBars || 4) : '') +
              '<div class="iface-traffic" title="' + esc(x.state === 'up' ? (x.rateValid === false ? '本帧采样无效（链路变化或计数器复位）' : '速率按最近一次实测采样间隔折算') : '接口未连接') + '">' + (x.state === 'up' ? '<span class="up">↓ ' + flowRateText(x.rxMbps) + '</span><br><span class="down">↑ ' + flowRateText(x.txMbps) + '</span>' : '<span class="muted">未连接</span>') + '</div>' +
              '<span style="margin-left:8px">' + statusBadge(x.state) + '</span>' +
            '</div>').join('') : '<div class="empty" style="padding:22px 10px"><div class="empty-icon">' + icon('ethernet') + '</div><div class="empty-title">未检测到网络接口</div><div class="empty-text">' + (state.real ? '系统桥接尚未返回接口列表，请检查 PowerShell 桥接是否可用。' : '演示数据尚未载入。') + '</div></div>') +
          '</div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('clock') + '最近活动</h3><div class="card-sub">审计与运行事件</div></div><button class="icon-btn" data-action="view-all-activity" title="查看全部">' + icon('more') + '</button></div>' +
          '<div class="card-body" style="padding-top:8px;padding-bottom:10px"><div class="activity-list">' +
            ((state.activity || []).length ? state.activity.map(x => '<div class="activity-item"><div class="activity-icon ' + esc(x.tone || '') + '">' + icon(x.icon || 'info') + '</div><div class="activity-main"><div class="activity-text">' + esc(x.text) + '</div></div><div class="activity-time">' + esc(x.time) + '</div></div>').join('')
              : '<div class="empty" style="padding:22px 10px"><div class="empty-icon">' + icon('clock') + '</div><div class="empty-title">暂无活动记录</div><div class="empty-text">绑定地址、启停服务或捕获报文后，事件会写入本机审计日志。</div></div>') +
          '</div></div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     IP binding
     ============================================================ */
  Pages['ip-binding'] = function (state) {
    const a = activeAdapter(state, state.bindAdapter);
    const stack = (state.settings || {}).ipStack === 'v6' ? 'v6' : (state.settings || {}).ipStack === 'dual' ? 'dual' : 'v4';
    const stackLabel = stack === 'v6' ? '仅 IPv6' : stack === 'dual' ? 'IPv4 + IPv6' : '仅 IPv4';
    const stackV4 = stack !== 'v6';
    const stackV6 = stack !== 'v4';
    const dnsPlaceholder = stack === 'dual' ? 'IPv4 / IPv6 服务器' : (stackV6 ? 'IPv6 服务器' : 'IPv4 服务器');
    const range = bindRangeInfo(state);
    const rangeInvalid = !range.valid || range.count < 1 || range.count > 256;
    const addresses = adapterIpv4Rows(a);
    const v6Rows = Array.isArray(a.ipv6List) && a.ipv6List.length
      ? a.ipv6List
      : (a.ipv6 && a.ipv6 !== '—' ? [{ ip: a.ipv6, mask: '/64', prefixLength: 64, scope: 'link', kind: '链路本地', primary: false }] : []);
    const gateways = adapterGatewayRows(a);
    const v6Gateways = Array.isArray(a.ipv6Gateways) && a.ipv6Gateways.length
      ? a.ipv6Gateways
      : (a.ipv6Gateway && a.ipv6Gateway !== '—' ? [{ gateway: a.ipv6Gateway, metric: 0 }] : []);
    const dnsServers = adapterDnsServers(a);
    const wins = adapterWinsServers(a);
    const draft = Array.isArray(state.bindDraft) ? state.bindDraft : [];
    const tab = ['address', 'gateway', 'dns', 'advanced'].includes(state.bindTab) ? state.bindTab : 'address';
    const dnsList = Array.isArray(state.bindDnsServers) && state.bindDnsServers.length ? state.bindDnsServers : [''];
    const adminBadge = state.real
      ? (state.system && state.system.admin ? '<span class="badge ok"><span class="dot"></span>管理员</span>' : '<span class="badge warn"><span class="dot"></span>需管理员</span>')
      : '<span class="badge plain"><span class="dot"></span>演示</span>';
    const addressRows = addresses.map(addr => {
      const primary = Boolean(addr.primary);
      return '<div class="addr-row' + (primary ? ' primary-row' : '') + '">' +
        '<input class="input mono" value="' + esc(addr.ip) + '" readonly title="系统地址，使用主地址表单修改">' +
        '<input class="input mono" value="' + esc(addr.mask) + '" readonly title="子网掩码 /' + (maskPrefix(addr.mask) == null ? '—' : maskPrefix(addr.mask)) + '">' +
        '<span class="addr-tag' + (primary ? ' primary' : '') + '">' + (primary ? (a.dhcp ? '主地址 · DHCP' : '主地址') : esc(addr.kind || '静态')) + '</span>' +
        (primary
          ? '<div class="addr-actions">' +
              '<button class="icon-btn" title="编辑主地址" data-action="bind-primary-edit" data-ip="' + esc(addr.ip) + '" data-mask="' + esc(addr.mask) + '">' + icon('edit') + '</button>' +
              '<button class="icon-btn" title="删除主地址（会中断网络）" data-action="remove-binding" data-ip="' + esc(addr.ip) + '" data-adapter="' + esc(a.id) + '" data-primary="1">' + icon('trash') + '</button>' +
            '</div>'
          : '<button class="icon-btn" title="删除该地址" data-action="remove-binding" data-ip="' + esc(addr.ip) + '" data-adapter="' + esc(a.id) + '">' + icon('trash') + '</button>') +
      '</div>';
    }).join('') + draft.map((item, index) =>
      '<div class="addr-row">' +
        '<input class="input mono" data-role="bind-draft-ip" data-index="' + index + '" value="' + esc(item.ip || '') + '" placeholder="192.168.1.10">' +
        '<input class="input mono" data-role="bind-draft-mask" data-index="' + index + '" value="' + esc(item.mask || '') + '" placeholder="255.255.255.0">' +
        '<span class="addr-tag pending">待添加</span>' +
        '<button class="icon-btn" title="移出待应用列表" data-action="bind-remove-draft" data-index="' + index + '">' + icon('close') + '</button>' +
      '</div>').join('');
    const draftCount = draft.filter(item => String(item.ip || '').trim()).length;
    /* 跃点 0 在 Windows 上是合法值，不能和“未知”混成同一个显示。 */
    const metricText = item => (item && item.metric != null && !isNaN(Number(item.metric)) ? String(Number(item.metric)) : '—');
    /* 路由 ↔ 网卡的归属判定。ifIndex 是最可靠的键，但两侧都可能缺省为 0
       （部分 Windows 路由行没有接口索引，Linux 桥接也不输出）。此前直接
       Number(r.ifIndex) === Number(a.ifIndex)，两边同为 0 时也成立，于是
       “删除该默认网关”按钮会挂到别的网卡的路由上——点下去删掉的是别人的默认路由。
       索引可用就只认索引；不可用时退回接口名，宁可不显示按钮也不挂错。 */
    const routeOnAdapter = (r, a) => {
      if (!r || !a) return false;
      const ri = Number(r.ifIndex) || 0;
      const ai = Number(a.ifIndex) || 0;
      if (ri > 0 && ai > 0) return ri === ai;
      const iface = String(r.iface || '').trim().toLowerCase();
      if (!iface || iface === '—') return false;
      if (/^\d+$/.test(iface)) {
        const asIndex = Number(iface);
        return ri > 0 ? ri === asIndex : ai > 0 && ai === asIndex;
      }
      const keys = [a.name, a.short, a.id, a.guid].map(value => String(value || '').trim().toLowerCase())
        .filter(value => value.length > 1);
      return keys.some(value => value === iface);
    };
    const gatewayRows = gateways.map((item, index) => {
      const route = (state.routes || []).find(r => r.type === '默认' && routeOnAdapter(r, a) && r.gateway === item.gateway);
      return '<div class="gw-row">' +
        '<div class="gw-main"><span class="mono strong">' + esc(item.gateway) + '</span><span class="xs muted">跃点 ' + metricText(item) + '</span></div>' +
        (index === 0 ? '<span class="badge ok">当前</span>' : '<span class="badge plain">备用</span>') +
        (route ? '<button class="icon-btn" title="删除该默认网关" data-action="bind-gateway-remove" data-id="' + esc(route.id) + '" data-gateway="' + esc(item.gateway) + '" data-family="4">' + icon('trash') + '</button>' : '') +
      '</div>';
    }).join('');
    const v6GatewayRows = v6Gateways.map((item, index) => {
      const route = (state.routes || []).find(r => (Number(r.family) === 6 || String(r.dest || '').includes(':')) && r.dest === '::' && routeOnAdapter(r, a) && r.gateway === item.gateway);
      return '<div class="gw-row">' +
        '<div class="gw-main"><span class="mono strong">' + esc(item.gateway) + '</span><span class="xs muted">跃点 ' + metricText(item) + ' · IPv6</span></div>' +
        (index === 0 ? '<span class="badge ok">当前</span>' : '<span class="badge plain">备用</span>') +
        (route ? '<button class="icon-btn" title="删除该 IPv6 默认网关" data-action="bind-gateway-remove" data-id="' + esc(route.id) + '" data-gateway="' + esc(item.gateway) + '" data-family="6">' + icon('trash') + '</button>' : '') +
      '</div>';
    }).join('');
    /* 宽屏两列：以前整页挤在 720px 单列里，卡片右侧留白一大片，配置项又被拉得很长。
       左列放"这台接口现在是什么、怎么改主地址/网关/DNS"，右列放"批量与另一协议族、
       附加参数"，两列各自成组，窄屏由 CSS 自动并回单列。所有 data-role / data-action
       字段名保持原样，app.js 的 handler 不需要跟着改。 */
    const bindColumns = '<div class="binding-cols">' +
      '<div class="binding-col">' +
        (tab === 'address'
          ? (stackV4
              ? '<div class="row-between" style="margin-bottom:7px"><span class="fieldset-title" style="margin:0">地址分配</span><span class="badge ' + (a.dhcp ? 'accent' : 'plain') + '">' + (a.dhcp ? 'DHCP 自动获取' : '静态配置') + '</span></div>' +
                (!a.dhcp
                  ? '<button class="btn sm" style="width:100%" data-action="bind-dhcp">' + icon('refresh') + '切换为 DHCP 自动获取</button>'
                  : '<div class="mini-note">' + icon('info') + '<span>当前由 DHCP 下发地址与网关。填写下方主地址并保存即可切换为静态配置。</span></div>') +
                '<div class="fieldset-title" style="margin:13px 0 8px">主地址（静态）</div>' +
                '<div class="form-grid g2">' +
                  '<div class="field"><label class="label">IPv4 地址</label><input class="input mono" data-role="bind-primary-ip" value="' + esc(state.bindPrimaryIp) + '" placeholder="192.168.1.10"></div>' +
                  '<div class="field"><label class="label">子网掩码</label><input class="input mono" data-role="bind-primary-mask" value="' + esc(state.bindPrimaryMask) + '" placeholder="255.255.255.0"></div>' +
                '</div>' +
                '<button class="btn sm primary" style="margin-top:9px" data-action="bind-primary-apply">' + icon('check') + (a.dhcp ? '保存并切换为静态' : '保存主地址') + '</button>' +
                '<div class="mini-note" style="margin-top:8px">' + icon('alert') + '<span>保存会重建该接口的静态地址列表：其他辅助地址与默认网关保留，网络可能短暂中断；DHCP 地址会被静态地址替换。</span></div>' +
                '<div class="divider" style="margin:13px 0"></div>' +
                '<div class="row-between" style="margin-bottom:7px"><span class="fieldset-title" style="margin:0">IPv4 地址列表</span><span class="xs muted">' + addresses.length + ' 个系统地址</span></div>' +
                '<div class="addr-list">' + (addressRows || '<div class="mini-note">' + icon('info') + '<span>该接口当前没有 IPv4 地址。</span></div>') + '</div>' +
                '<div class="row" style="margin-top:8px;gap:8px"><button class="btn sm" data-action="bind-add-draft">' + icon('plus') + '添加地址</button><span class="help-text">逐条设置地址与掩码后一起应用</span></div>'
              : '<div class="mini-note">' + icon('info') + '<span>当前协议栈为“' + stackLabel + '”，IPv4 地址配置（地址分配、主地址、IPv4 列表、批量生成）已隐藏。可在 设置 → 常规 → 协议栈 中切换到包含 IPv4 的方式。</span></div>')
          : '') +
        (tab === 'gateway'
          ? '<div class="fieldset-title" style="margin-bottom:8px">当前默认网关</div>' +
            (stackV4
              ? (gatewayRows || '<div class="mini-note">' + icon('info') + '<span>该接口没有默认网关，可能由 DHCP 未下发或使用独立路由。</span></div>')
              : '<div class="mini-note">' + icon('info') + '<span>当前协议栈为“' + stackLabel + '”，IPv4 默认网关已隐藏。可在 设置 → 常规 → 协议栈 中切换到包含 IPv4 的方式。</span></div>') +
            (stackV6
              ? '<div class="divider" style="margin:13px 0"></div>' +
                '<div class="xs muted" style="margin-bottom:7px">IPv6 默认网关</div>' +
                (v6GatewayRows || '<div class="mini-note">' + icon('info') + '<span>该接口没有 IPv6 默认网关，可能仅使用链路本地通信。</span></div>')
              : '')
          : '') +
        (tab === 'dns'
          ? '<div class="row-between" style="margin-bottom:8px"><span class="fieldset-title" style="margin:0">DNS 服务器</span><span class="badge ' + (state.bindDnsAuto ? 'plain' : 'accent') + '">' + (state.bindDnsAuto ? '自动获取' : '手动配置') + '</span></div>' +
            '<div class="segmented" style="width:100%;display:flex;margin-bottom:10px">' +
              '<button class="' + (state.bindDnsAuto ? 'active' : '') + '" style="flex:1" data-action="bind-dns-mode" data-mode="auto">自动获取</button>' +
              '<button class="' + (!state.bindDnsAuto ? 'active' : '') + '" style="flex:1" data-action="bind-dns-mode" data-mode="manual">手动配置</button>' +
            '</div>' +
            '<div class="addr-list">' + dnsList.map((server, index) =>
              '<div class="addr-row dns-row">' +
                '<input class="input mono" data-role="bind-dns-server" data-index="' + index + '" value="' + esc(server) + '" placeholder="' + esc(dnsPlaceholder) + '"' + (state.bindDnsAuto ? ' disabled' : '') + '>' +
                '<span class="addr-tag">DNS ' + (index + 1) + '</span>' +
                (state.bindDnsAuto ? '<span class="addr-lock">' + icon('lock') + '</span>' : '<button class="icon-btn" title="移除该 DNS" data-action="bind-dns-remove" data-index="' + index + '">' + icon('close') + '</button>') +
              '</div>').join('') + '</div>' +
            (!state.bindDnsAuto ? '<button class="btn sm" style="margin-top:8px" data-action="bind-dns-add"' + (dnsList.length >= 8 ? ' disabled' : '') + '>' + icon('plus') + '添加服务器</button>' : '') +
            '<button class="btn primary" style="width:100%;margin-top:10px" data-action="bind-dns-apply">' + icon('check') + '应用 DNS</button>'
          : '') +
        (tab === 'advanced'
          ? '<div class="info-grid">' +
              '<div class="info-row"><span class="k">DHCP</span><span class="v sans">' + (a.dhcp ? '已启用 · 自动获取' : '已禁用 · 静态') + '</span></div>' +
              (stackV6 ? '<div class="info-row"><span class="k">IPv6</span><span class="v">' + esc(a.ipv6 || '—') + '</span></div>' : '') +
              '<div class="info-row"><span class="k">MTU</span><span class="v">' + esc(a.mtu || '—') + '</span></div>' +
              '<div class="info-row"><span class="k">NetBIOS</span><span class="v sans">' + esc(a.netbios || '默认（跟随 DHCP）') + '</span></div>' +
            '</div>' +
            '<div class="field" style="margin-top:13px"><label class="label">接口跃点</label><div class="input-suffix"><input class="input mono" data-role="bind-metric" value="' + esc(state.bindMetric) + '" placeholder="25"><span class="suffix">metric</span></div></div>' +
            '<button class="btn sm" style="margin-top:8px" data-action="bind-metric-apply">' + icon('check') + '保存跃点</button>'
          : '') +
      '</div>' +
      '<div class="binding-col">' +
        (tab === 'address'
          ? (stackV4
              ? '<div class="fieldset-title" style="margin-bottom:8px">批量生成</div>' +
                '<div class="form-grid g2">' +
                  '<div class="field"><label class="label">起始 IP</label><input class="input mono" data-role="bind-start" value="' + esc(state.bindStart) + '" placeholder="192.168.0.1"></div>' +
                  '<div class="field"><label class="label">终止 IP</label><input class="input mono" data-role="bind-end" value="' + esc(state.bindEnd) + '" placeholder="192.168.0.40"></div>' +
                  '<div class="field"><label class="label">递增步长</label><input class="input mono" data-role="bind-step" value="' + esc(state.bindStep) + '" placeholder="1"></div>' +
                  '<div class="field"><label class="label">子网掩码</label><input class="input mono" data-role="bind-mask" value="' + esc(state.bindMask) + '" placeholder="255.255.255.0"></div>' +
                '</div>' +
                '<div class="mini-note' + (rangeInvalid ? ' warn-note' : '') + '" id="bind-range-note" style="margin-top:2px">' + icon(rangeInvalid ? 'alert' : 'info') + '<span>' +
                  (range.valid
                    ? '将按步长 ' + range.step + ' 生成 ' + range.count + ' 个地址' + (range.count > 256 ? '，超过单次 256 个上限' : '') + '。已存在的地址会自动跳过。'
                    : '请填写有效的起始与终止地址，终止地址不能小于起始地址。') +
                '</span></div>' +
                '<button class="btn sm" style="margin-top:9px" data-action="bind-generate"' + (rangeInvalid ? ' disabled' : '') + '>' + icon('plus') + (rangeInvalid ? '加入待应用列表' : '加入 ' + range.count + ' 个地址') + '</button>' +
                '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>' + (state.real
                  ? '列表中的新增地址通过 New-NetIPAddress 写入网卡持久配置：网卡重置或重启后仍然保留。主地址与 DHCP 切换使用左列表单，同样写入持久配置。'
                  : '演示模式只更新界面数据，不会写入系统。') + '</span></div>' +
                '<button class="btn primary" style="width:100%;margin-top:12px" data-action="bind-apply"' + (draftCount ? '' : ' disabled') + '>' + icon('check') + '应用地址变更' + (draftCount ? ' · ' + draftCount + ' 项' : '') + '</button>' +
                '<div class="divider" style="margin:13px 0"></div>'
              : '') +
            (stackV6
              ? '<div class="row-between" style="margin-bottom:7px"><span class="fieldset-title" style="margin:0">IPv6 地址列表</span><span class="xs muted">' + v6Rows.length + ' 个系统地址</span></div>' +
                '<div class="addr-list">' + (v6Rows.length
                  ? v6Rows.map(row => '<div class="addr-row' + (row.primary ? ' primary-row' : '') + '">' +
                      '<input class="input mono" value="' + esc(row.ip) + '" readonly title="系统 IPv6 地址">' +
                      '<input class="input mono" value="' + esc(row.mask || ('/' + row.prefixLength)) + '" readonly title="前缀长度">' +
                      '<span class="addr-tag' + (row.primary ? ' primary' : '') + '">' + (row.primary ? '主地址 · IPv6' : esc(isLinkScope(row.scope) ? '链路本地' : (row.kind || '静态'))) + '</span>' +
                      '<button class="icon-btn" title="删除该 IPv6 地址" data-action="remove-binding" data-ip="' + esc(row.ip) + '" data-adapter="' + esc(a.id) + '"' + (row.primary ? ' data-primary="1"' : '') + '>' + icon('trash') + '</button>' +
                    '</div>').join('')
                  : '<div class="mini-note">' + icon('info') + '<span>该接口当前没有 IPv6 地址。</span></div>') + '</div>' +
                '<div class="form-grid g2" style="margin-top:8px">' +
                  '<div class="field"><label class="label">IPv6 地址</label><input class="input mono" data-role="bind-v6-ip" value="' + esc(state.bindV6Ip || '') + '" placeholder="2001:db8::10"></div>' +
                  '<div class="field"><label class="label">前缀长度</label><input class="input mono" data-role="bind-v6-prefix" value="' + esc(state.bindV6Prefix || '64') + '" placeholder="64"></div>' +
                '</div>' +
                '<button class="btn sm" style="margin-top:8px" data-action="bind-v6-add">' + icon('plus') + '添加 IPv6 地址</button>' +
                '<div class="mini-note" style="margin-top:8px">' + icon('alert') + '<span>通过 New-NetIPAddress 写入系统，需要管理员权限。链路本地地址由系统自动生成，建议添加全局单播地址。</span></div>'
              : '<div class="mini-note">' + icon('info') + '<span>当前协议栈为“' + stackLabel + '”，IPv6 地址列表与添加表单已隐藏。可在 设置 → 常规 → 协议栈 中切换到包含 IPv6 的方式。</span></div>')
          : '') +
        (tab === 'gateway'
          ? (stackV4
              ? '<div class="fieldset-title" style="margin-bottom:8px">添加 IPv4 默认网关</div>' +
                '<div class="form-grid g2">' +
                  '<div class="field"><label class="label">网关地址</label><input class="input mono" data-role="bind-gateway-ip" value="' + esc(state.bindGatewayIp) + '" placeholder="192.168.1.1"></div>' +
                  '<div class="field"><label class="label">跃点</label><input class="input mono" data-role="bind-gateway-metric" value="' + esc(state.bindGatewayMetric) + '" placeholder="25"></div>' +
                '</div>' +
                '<button class="btn sm primary" style="margin-top:10px" data-action="bind-gateway-add">' + icon('plus') + '添加默认网关</button>' +
                '<div class="mini-note" style="margin-top:12px">' + icon('alert') + '<span>默认网关写入 0.0.0.0/0 路由；删除唯一出口会立即断网。多网关按跃点选择优先级。</span></div>'
              : '') +
            (stackV6
              ? '<div class="fieldset-title" style="margin:' + (stackV4 ? '13px 0 8px' : '0 0 8px') + '">添加 IPv6 默认网关</div>' +
                '<div class="form-grid g2">' +
                  '<div class="field"><label class="label">IPv6 网关</label><input class="input mono" data-role="bind-gateway6-ip" value="' + esc(state.bindGateway6Ip || '') + '" placeholder="fe80::1"></div>' +
                  '<div class="field"><label class="label">跃点</label><input class="input mono" data-role="bind-gateway6-metric" value="' + esc(state.bindGateway6Metric || '1024') + '" placeholder="1024"></div>' +
                '</div>' +
                '<button class="btn sm" style="margin-top:10px" data-action="bind-gateway6-add">' + icon('plus') + '添加 IPv6 默认网关</button>' +
                '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>通过 New-NetRoute 写入 ::/0 路由，需要管理员权限；链路本地网关请确认地址属于该接口。</span></div>'
              : '<div class="mini-note' + (stackV4 ? '" style="margin-top:12px' : '') + '">' + icon('info') + '<span>当前协议栈为“' + stackLabel + '”，IPv6 默认网关已隐藏。可在 设置 → 常规 → 协议栈 中切换到包含 IPv6 的方式。</span></div>')
          : '') +
        (tab === 'dns'
          ? '<div class="mini-note">' + icon('info') + '<span>自动获取会清除手动 DNS，改用 DHCP 下发。当前系统 DNS：' + esc(dnsServers.join(', ') || '—') + (stack === 'dual' ? '' : '；当前协议栈为“' + stackLabel + '”，其他地址族的服务器会被拒绝。') + '</span></div>' +
            '<div class="divider" style="margin:13px 0"></div>' +
            (stackV4
              ? '<div class="row-between" style="margin-bottom:8px"><span class="fieldset-title" style="margin:0">WINS 服务器</span>' + (a.winsAuto ? '<span class="badge plain">DHCP 下发</span>' : '') + '</div>' +
                '<div class="form-grid g2">' +
                  '<div class="field"><label class="label">主 WINS</label><input class="input mono" data-role="bind-wins-primary" value="' + esc(wins[0] || '') + '" placeholder="可选"></div>' +
                  '<div class="field"><label class="label">备用 WINS</label><input class="input mono" data-role="bind-wins-secondary" value="' + esc(wins[1] || '') + '" placeholder="可选"></div>' +
                '</div>' +
                '<button class="btn sm" style="margin-top:10px" data-action="bind-wins-apply">' + icon('check') + '保存 WINS</button>' +
                '<div class="mini-note" style="margin-top:10px">' + icon('info') + '<span>WINS 仅用于旧版 NetBIOS 名称解析；留空表示不使用。</span></div>'
              : '<div class="mini-note">' + icon('info') + '<span>当前协议栈为“' + stackLabel + '”，WINS 服务器配置已隐藏（WINS 只解析 IPv4/NetBIOS 名称）。</span></div>')
          : '') +
        (tab === 'advanced'
          ? '<div class="field" style="margin-top:13px"><label class="label">NetBIOS 设置</label><select class="select" data-role="bind-netbios">' +
              '<option value="0"' + (state.bindNetbios === '0' ? ' selected' : '') + '>默认（跟随 DHCP）</option>' +
              '<option value="1"' + (state.bindNetbios === '1' ? ' selected' : '') + '>启用 NetBIOS</option>' +
              '<option value="2"' + (state.bindNetbios === '2' ? ' selected' : '') + '>禁用 NetBIOS</option>' +
            '</select></div>' +
            '<button class="btn sm" style="margin-top:8px" data-action="bind-netbios-apply">' + icon('check') + '保存 NetBIOS</button>' +
            '<div class="field" style="margin-top:13px"><label class="label">此连接的 DNS 后缀</label><input class="input mono" data-role="bind-suffix" value="' + esc(state.bindSuffix) + '" placeholder="corp.example.com"></div>' +
            '<button class="btn sm" style="margin-top:8px" data-action="bind-suffix-apply">' + icon('check') + '保存后缀</button>' +
            '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>DHCP 切换与主地址修改会重建接口配置；IPv6 地址与默认网关在“IP 地址 / 网关”页通过 New-NetIPAddress、New-NetRoute 单独写入，需要管理员权限。' + (stack === 'dual' ? '' : '当前协议栈为“' + stackLabel + '”，其它地址族的配置项已隐藏。') + '</span></div>'
          : '') +
      '</div>' +
    '</div>';
    return '<section class="page">' +
      head(state, 'ip-binding',
        '<button class="btn" data-action="refresh-bindings">' + icon('refresh') + '刷新</button>' +
        '<button class="btn" data-action="ip-options">' + icon('sliders') + '系统选项</button>'
      ) +
      '<div class="binding-layout">' +
        '<div class="card binding-config-card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('ip') + '接口配置</h3><div class="card-sub">' + esc(a.short) + ' · 地址与解析参数</div></div>' + adminBadge + '</div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">目标网卡</label><select class="select" data-role="bind-adapter">' + adapterOptions(state, 'bind-adapter', state.bindAdapter) + '</select></div>' +
            '<div class="info-list" style="margin-top:10px">' +
              (stackV4
                ? '<div class="info-row"><span class="k">当前 IP</span><span class="v" style="color:var(--accent)">' + esc(a.ip) + '</span></div>' +
                  '<div class="info-row"><span class="k">默认网关</span><span class="v">' + esc(a.gateway || '—') + '</span></div>'
                : '<div class="info-row"><span class="k">当前 IPv6</span><span class="v" style="color:var(--accent)">' + esc(a.ipv6 || '—') + '</span></div>' +
                  '<div class="info-row"><span class="k">IPv6 默认网关</span><span class="v">' + esc(a.ipv6Gateway || '—') + '</span></div>') +
              '<div class="info-row"><span class="k">MAC 地址</span><span class="v">' + esc(a.mac) + '</span></div>' +
              '<div class="info-row"><span class="k">地址来源</span><span class="v sans">' + (a.dhcp ? 'DHCP 自动获取' : '静态绑定') + '</span></div>' +
            '</div>' +
            '<div class="tabs boxed" style="margin:13px 0;width:100%;display:flex">' +
              '<button class="' + (tab === 'address' ? 'active' : '') + '" style="flex:1" data-action="bind-tab" data-tab="address">IP 地址</button>' +
              '<button class="' + (tab === 'gateway' ? 'active' : '') + '" style="flex:1" data-action="bind-tab" data-tab="gateway">网关</button>' +
              '<button class="' + (tab === 'dns' ? 'active' : '') + '" style="flex:1" data-action="bind-tab" data-tab="dns">DNS</button>' +
              '<button class="' + (tab === 'advanced' ? 'active' : '') + '" style="flex:1" data-action="bind-tab" data-tab="advanced">高级</button>' +
            '</div>' +

            bindColumns +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     Routes
     ============================================================ */
  Pages.routes = function (state) {
    const q = (state.routeSearch || '').toLowerCase();
    const stack = (state.settings || {}).ipStack === 'v6' ? 'v6' : (state.settings || {}).ipStack === 'dual' ? 'dual' : 'v4';
    const stackLabel = stack === 'v6' ? '仅 IPv6' : stack === 'dual' ? 'IPv4 + IPv6' : '仅 IPv4';
    /* 非双栈时全表只有一族地址，再摆“IPv4+IPv6”筛选只会误导；此时强制不筛选。 */
    const familyFilter = stack === 'dual' ? state.routeFamily : 'all';
    const rows = sortRoutes(state.routes.filter(r => {
      const hay = (r.dest + ' ' + r.mask + ' ' + r.gateway + ' ' + r.iface + ' ' + r.type).toLowerCase();
      const matchQ = !q || hay.includes(q);
      const matchT = !state.routeFilter || state.routeFilter === 'all' || r.type === state.routeFilter;
      const family = Number(r.family) === 6 || String(r.dest || '').includes(':') ? 6 : 4;
      const matchF = !familyFilter || familyFilter === 'all' || String(family) === String(familyFilter);
      return matchQ && matchT && matchF;
    }));
    const win = Pages.listWindow(state, 'routes', rows.length, 25);
    const shown = rows.slice(win.from, win.to);
    return '<section class="page">' +
      head(state, 'routes',
        '<button class="btn" data-action="refresh-routes">' + icon('refresh') + '刷新路由表</button>' +
        '<button class="btn primary" data-action="add-route">' + icon('plus') + '添加路由</button>'
      ) +
      '<div class="card">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('route') + '路由<span class="route-count">共 ' + state.routes.length + ' 条 · ' + esc(stackLabel) + '</span></h3><div class="card-sub">实时读取系统路由与 NetDeck 自定义条目，按目标地址从小到大排列，并按当前协议栈裁剪</div></div><div class="card-actions"><span class="badge accent"><span class="dot"></span>已同步</span></div></div>' +
        '<div class="table-toolbar">' +
          '<div class="table-toolbar-left"><div class="search-field"><span class="search-icon">' + icon('search') + '</span><input class="input" data-role="route-search" placeholder="搜索目标、网关或接口" value="' + esc(state.routeSearch || '') + '"></div>' +
          (stack === 'dual'
            ? '<select class="select sm" style="width:110px" data-role="route-family">' +
                '<option value="all"' + (state.routeFamily === 'all' || !state.routeFamily ? ' selected' : '') + '>IPv4+IPv6</option>' +
                '<option value="4"' + (state.routeFamily === '4' ? ' selected' : '') + '>仅 IPv4</option>' +
                '<option value="6"' + (state.routeFamily === '6' ? ' selected' : '') + '>仅 IPv6</option>' +
              '</select>'
            : '') +
          '<select class="select sm" style="width:120px" data-role="route-filter"><option value="all"' + (state.routeFilter === 'all' || !state.routeFilter ? ' selected' : '') + '>全部类型</option><option value="默认"' + (state.routeFilter === '默认' ? ' selected' : '') + '>默认路由</option><option value="静态"' + (state.routeFilter === '静态' ? ' selected' : '') + '>静态路由</option><option value="直连"' + (state.routeFilter === '直连' ? ' selected' : '') + '>直连路由</option><option value="组播"' + (state.routeFilter === '组播' ? ' selected' : '') + '>组播路由</option></select></div>' +
          '<div class="table-toolbar-right"><button class="btn sm" data-action="export-routes">' + icon('download') + '导出</button></div>' +
        '</div>' +
        '<div class="table-wrap"><table class="data table-fit">' +
          '<thead><tr><th style="width:16%">目标网络</th><th style="width:6%">协议</th><th style="width:14%">子网掩码 / 前缀</th><th style="width:14%">网关</th><th style="width:16%">接口</th><th class="right" style="width:7%">度量</th><th style="width:9%">类型</th><th style="width:9%">状态</th><th class="right" style="width:9%">操作</th></tr></thead><tbody>' +
          (rows.length ? shown.map(r => {
            const v6 = Number(r.family) === 6 || String(r.dest || '').includes(':');
            return '<tr>' +
            '<td class="mono primary-cell" title="' + esc(r.dest) + '">' + esc(r.dest) + '</td>' +
            '<td><span class="badge ' + (v6 ? 'purple' : 'plain') + '">' + (v6 ? 'v6' : 'v4') + '</span></td>' +
            '<td class="mono" title="' + esc(r.mask) + '">' + esc(r.mask) + '</td>' +
            '<td class="mono" title="' + esc(r.gateway) + '">' + esc(r.gateway) + '</td>' +
            '<td class="cell-clip" title="' + esc(r.iface) + '">' + esc(r.iface) + '</td>' +
            '<td class="right mono">' + r.metric + '</td>' +
            '<td><span class="badge ' + (r.type === '默认' ? 'accent' : r.type === '静态' ? 'info' : r.type === '组播' ? 'purple' : 'plain') + '">' + esc(r.type) + '</span></td>' +
            '<td>' + (r.state === 'up' ? '<span class="badge ok"><span class="dot"></span>启用</span>' : '<span class="badge"><span class="dot"></span>停用</span>') + '</td>' +
            '<td><div class="td-actions"><button class="icon-btn" title="编辑" data-action="edit-route" data-id="' + esc(r.id) + '">' + icon('edit') + '</button><button class="icon-btn" title="删除" data-action="delete-route" data-id="' + esc(r.id) + '">' + icon('trash') + '</button></div></td>' +
          '</tr>';
          }).join('') : '<tr><td colspan="9">' + empty('route', state.routes.length ? '没有符合条件的路由' : '路由表为空', state.routes.length ? '尝试清空筛选条件。' : '等待本地引擎读取系统路由表。') + '</td></tr>') +
          '</tbody></table></div>' + Pages.listPager(state, 'routes', rows.length, 25, '条') +
        '<div class="card-foot"><span>修改路由会立即影响本机流量出口，请谨慎操作。</span><span class="mono">显示 ' + rows.length + ' / ' + state.routes.length + '</span></div>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     MAC / discovery
     ============================================================ */
  Pages.mac = function (state) {
    const a = activeAdapter(state, state.macAdapter);
    const q = (state.macSearch || '').toLowerCase();
    const neighbors = Array.isArray(state.neighbors) ? state.neighbors : [];
    const arp = neighbors.filter(x => !q || (x.ip + ' ' + x.mac + ' ' + x.iface).toLowerCase().includes(q));
    const macRows = Array.isArray(state.macResults) ? state.macResults : [];
    const scanWin = Pages.listWindow(state, 'macscan', macRows.length, 25);
    const scanShown = macRows.slice(scanWin.from, scanWin.to);
    const arpWin = Pages.listWindow(state, 'arp', arp.length, 25);
    const arpShown = arp.slice(arpWin.from, arpWin.to);
    return '<section class="page">' +
      head(state, 'mac',
        '<button class="btn" data-action="refresh-arp">' + icon('refresh') + '刷新邻居表</button>' +
        '<button class="btn primary" data-action="mac-scan">' + icon('scan') + '扫描网段</button>'
      ) +
      '<div class="grid split-380">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('mac') + '网卡 MAC</h3><div class="card-sub">查看并修改当前网卡物理地址</div></div></div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">网卡接口</label><select class="select" data-role="mac-adapter">' + adapterOptions(state, 'mac-adapter', state.macAdapter) + '</select></div>' +
            '<div style="margin:16px 0 6px"><div class="label">当前 MAC 地址</div><div class="mac-display"><span class="mono">' + esc(a.mac) + '</span><button class="icon-btn" data-action="copy-mac" data-value="' + esc(a.mac) + '" title="复制">' + icon('copy') + '</button></div></div>' +
            '<div class="info-list">' +
              '<div class="info-row"><span class="k">厂商前缀</span><span class="v">' + esc((a.mac || '—').split('-').slice(0, 3).join('-')) + '</span></div>' +
              '<div class="info-row"><span class="k">厂商</span><span class="v sans" title="' + esc(a.vendor && a.vendor !== '未收录' ? 'IEEE OUI/MA-L 注册名称' : 'IEEE OUI/MA-L 未收录该前缀') + '">' + esc(a.vendor || '—') + '</span></div>' +
              '<div class="info-row"><span class="k">接口类型</span><span class="v sans">' + esc(a.type) + '</span></div>' +
              '<div class="info-row"><span class="k">连接状态</span><span class="v sans">' + (a.state === 'up' ? '已连接 · ' + a.speed : '未连接') + '</span></div>' +
            '</div>' +
            '<div class="divider"></div>' +
            '<div class="field"><label class="label">修改为新的 MAC 地址</label><input class="input mono" data-role="mac-input" value="' + esc(state.macInput) + '" placeholder="00-0C-29-AB-CD-EF"></div>' +
            '<label class="checkbox" style="margin:11px 0 14px"><input type="checkbox" data-role="mac-immediate" ' + (state.macImmediate ? 'checked' : '') + '>修改后立即生效（可能短暂断网）</label>' +
            '<div class="btn-group"><button class="btn primary grow" data-action="apply-mac">' + icon('check') + '应用新 MAC</button><button class="btn" data-action="restore-mac">' + icon('refresh') + '恢复原始</button></div>' +
            '<div class="mini-note" style="margin-top:13px">' + icon('alert') + '<span>修改 MAC 会重启网卡，正在进行的会话可能中断。原地址已记录，可随时恢复。</span></div>' +
          '</div>' +
        '</div>' +

        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('scan') + 'IP 段扫描</h3><div class="card-sub">发现局域网中的主机、MAC 与工作组</div></div><span class="badge ' + (state.macScanning ? 'warn' : 'plain') + '">' + (state.macScanning ? '扫描中' : '就绪') + '</span></div>' +
          '<div class="card-body" style="padding-bottom:10px">' +
            '<div class="form-grid g3">' +
              '<div class="field"><label class="label">起始 IP 地址</label><input class="input mono" data-role="scan-start" value="' + esc(state.scanStart) + '"></div>' +
              '<div class="field"><label class="label">终止 IP 地址</label><input class="input mono" data-role="scan-end" value="' + esc(state.scanEnd) + '"></div>' +
              '<div class="field"><label class="label">扫描策略</label><select class="select" data-role="scan-strategy">' +
                '<option value="arp-icmp"' + ((state.scanStrategy || 'arp-icmp') === 'arp-icmp' ? ' selected' : '') + '>ARP 请求 + ICMP</option>' +
                '<option value="arp"' + (state.scanStrategy === 'arp' ? ' selected' : '') + '>仅 ARP 请求</option>' +
                '<option value="icmp"' + (state.scanStrategy === 'icmp' ? ' selected' : '') + '>仅 ICMP 探测</option>' +
              '</select></div>' +
            '</div>' +
            (state.macScanning ? '<div style="margin-top:15px"><div class="row-between" style="margin-bottom:6px"><span class="xs muted">正在探测 ' + esc(state.scanStart) + ' — ' + esc(state.scanEnd) + ' · ' + esc(a.short) + '</span><span class="mono xs accent">' + state.macScanProgress + '%</span></div><div class="progress"><span style="width:' + state.macScanProgress + '%"></span></div></div>' :
              '<div class="row-between" style="margin-top:13px"><span class="help-text">32 线程并发探测所选网卡；ICMP 作为 ARP 无响应时的补充。主机名依次尝试 NetBIOS 节点状态、反向 DNS（PTR）和无凭据 SMB/NTLM 挑战；工作组与登录用户再由 NetAPI 补充，需要对方开放 445/139 且当前账号在对方拥有管理员权限，否则保持 —。<b>IP 段扫描仅支持 IPv4</b>；IPv6 邻居从系统 NDP 缓存读取。</span><button class="btn sm" data-action="mac-scan">' + icon('play') + '开始扫描</button></div>') +
            (state.macScanError ? '<div class="mini-note warn-note" style="margin-top:10px">' + icon('alert') + '<span>' + esc(state.macScanError) + '</span></div>' : '') +
          '</div>' +
          '<div class="table-wrap scroll-y" style="max-height:300px"><table class="data compact table-fit"><thead><tr><th style="width:16%">IP 地址</th><th style="width:18%">MAC 地址</th><th style="width:18%">厂商</th><th style="width:16%">主机名</th><th style="width:12%">工作组</th><th style="width:12%">用户</th><th style="width:8%">状态</th></tr></thead><tbody>' +
            (macRows.length ? scanShown.map(x => '<tr><td class="mono primary-cell" title="' + esc(x.ip) + '">' + esc(x.ip) + '</td><td class="mono" title="' + esc(x.mac) + '">' + esc(x.mac) + '</td><td class="cell-clip"><span class="badge plain oui" title="' + esc(x.vendor && x.vendor !== '未收录' ? 'IEEE 注册名称：' + x.vendor : 'IEEE OUI/MA-L 注册表未收录该 24 位前缀（可能是 MA-M / MA-S 号段或本机自填地址）') + '">' + esc(x.vendor || '—') + '</span></td><td class="cell-clip" title="' + esc(x.host) + '">' + esc(x.host) + '</td><td class="cell-clip" title="' + esc(x.group) + '">' + esc(x.group) + '</td><td class="cell-clip" title="' + esc(x.user) + '">' + esc(x.user) + '</td><td>' + (x.status === 'up' ? '<span class="badge ok"><span class="dot"></span>在线</span>' : '<span class="badge"><span class="dot"></span>离线</span>') + '</td></tr>').join('') : '<tr><td colspan="7">' + empty('scan', '尚未发现主机', '设置起止地址后点击"开始扫描"。') + '</td></tr>') +
          '</tbody></table></div>' + Pages.listPager(state, 'macscan', macRows.length, 25, '台') +
          '<div class="card-foot"><span>已发现 ' + macRows.length + ' 台主机' + (state.real && macRows.length ? ' · 主机名 ' + (state.macHosts || 0) + ' 个' : '') + '</span>' + (state.real && state.macHostError ? '<span class="warn-text">' + esc(state.macHostError) + '</span>' : '<span class="mono">' + esc(state.scanStart) + ' — ' + esc(state.scanEnd) + '</span>') + '</div>' +
        '</div>' +
      '</div>' +

      '<div class="card" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('layers') + 'ARP / NDP 邻居表</h3><div class="card-sub">系统缓存与 NetDeck 探测结果（IPv4 + IPv6）</div></div><div class="card-actions"><div class="search-field"><span class="search-icon">' + icon('search') + '</span><input class="input" data-role="mac-search" placeholder="筛选地址" value="' + esc(state.macSearch || '') + '"></div><button class="btn sm" data-action="refresh-arp">' + icon('refresh') + '</button></div></div>' +
        '<div class="table-wrap"><table class="data table-fit"><thead><tr><th style="width:20%">IP 地址</th><th style="width:8%">协议</th><th style="width:18%">MAC 地址</th><th style="width:10%">类型</th><th style="width:20%">接口</th><th style="width:14%">缓存时间</th><th class="right" style="width:10%">操作</th></tr></thead><tbody>' +
          (arp.length ? arpShown.map(x => {
            const family = Number(x.family) === 6 || String(x.ip || '').includes(':') ? 6 : 4;
            return '<tr><td class="mono primary-cell" title="' + esc(x.ip) + '">' + esc(x.ip) + '</td><td><span class="badge ' + (family === 6 ? 'info' : 'plain') + '">IPv' + family + '</span></td><td class="mono" title="' + esc(x.mac) + '">' + esc(x.mac) + '</td><td><span class="badge ' + (x.type === '静态' ? 'info' : 'plain') + '">' + esc(x.type) + '</span></td><td class="cell-clip" title="' + esc(x.iface) + '">' + esc(x.iface) + '</td><td class="mono">' + esc(x.age) + '</td><td><div class="td-actions"><button class="icon-btn" data-action="copy-mac" data-value="' + esc(x.mac) + '" title="复制 MAC">' + icon('copy') + '</button></div></td></tr>';
          }).join('') : '<tr><td colspan="7">' + empty('search', neighbors.length ? '没有匹配的邻居' : '邻居表为空', neighbors.length ? '清空搜索条件后重试。' : '刷新或扫描后，系统 ARP / NDP 缓存条目会显示在这里。') + '</td></tr>') +
        '</tbody></table></div>' + Pages.listPager(state, 'arp', arp.length, 25, '条') +
        '<div class="card-foot"><span>邻居表共 ' + arp.length + ' 条记录</span><span>IPv4 来自 ARP，IPv6 来自 NDP 缓存</span></div>' +
      '</div>' +
    '</section>';
  };

  Pages.intro = function (state) {
    const card = (iconName, title, text) =>
      '<div class="card intro-card"><div class="intro-card-icon">' + icon(iconName) + '</div>' +
        '<h3>' + esc(title) + '</h3><p>' + esc(text) + '</p></div>';
    const moduleCard = (num, iconName, title, sub, items) =>
      '<article class="card intro-module">' +
        '<div class="intro-module-head"><span class="intro-module-num">' + num + '</span>' +
          '<div><h3>' + esc(title) + '</h3><p>' + esc(sub) + '</p></div>' +
          '<span class="intro-module-icon">' + icon(iconName) + '</span></div>' +
        '<ul>' + items.map(t => '<li>' + t + '</li>').join('') + '</ul>' +
      '</article>';
    return '<section class="page intro-page">' +
      '<header class="intro-hero">' +
        '<div class="intro-hero-main">' +
          '<div class="eyebrow">Product Overview · 产品介绍</div>' +
          '<h1 class="intro-title">NetDeck <span>网台</span></h1>' +
          '<p class="intro-tagline">现代化网络工程与局域网协同套件</p>' +
          '<p class="intro-lead">面向网络工程师、开发者与极客用户的“全能型轻量网络工作台”。告别传统网络工具繁杂、丑陋、界面分散的痛点，把路由、抓包、终端、多网段协同等系统级网络操作，整合进一个高颜值的单兵桌面客户端。</p>' +
          '<div class="intro-cta">' +
            '<button class="btn primary" data-nav="overview">' + icon('dashboard') + '进入工作台</button>' +
            '<button class="btn" data-nav="lanim">' + icon('message') + '打开局域网通讯</button>' +
            '<a class="btn" href="https://www.netglimmer.cn" target="_blank" rel="noopener">' + icon('globe') + '访问工作室</a>' +
            '<span class="intro-meta">Windows 10 / 11 · x64 · 本地引擎</span>' +
          '</div>' +
        '</div>' +
        '<div class="intro-hero-side">' +
          '<div class="intro-badge-card"><span class="k">运行方式</span><span class="v">本地引擎</span><span class="s">真实调用 Windows 网络栈，读取失败如实报错</span></div>' +
          '<div class="intro-badge-card"><span class="k">数据边界</span><span class="v">只在本机</span><span class="s">不采集、不上传报文、凭据或配置</span></div>' +
          '<div class="intro-badge-card"><span class="k">交付形态</span><span class="v">便携单文件</span><span class="s">解压即用，免安装、免联网</span></div>' +
        '</div>' +
      '</header>' +

      '<div class="intro-section-head"><h2>定位与核心理念</h2><p>一套工具覆盖日常网络工程与局域网协同</p></div>' +
      '<div class="intro-grid three">' +
        card('user', '面向谁', '网络工程师、开发者与极客用户；需要随身携带一套完整网络工具箱，又不愿在多款软件之间来回切换的人。') +
        card('zap', '解决什么', '摒弃繁杂、丑陋、界面分散的传统工具；把地址、路由、抓包、终端与多网段协同收进同一个工作流。') +
        card('shield', '坚持什么', '真实读取、真实写入、错误如实呈现；数据留在本机，不做静默模拟，也不采集上传。') +
      '</div>' +

      '<div class="intro-section-head"><h2>核心功能模块</h2><p>从单机排障到跨网段协同，覆盖网络工程的完整链路</p></div>' +
      '<div class="intro-modules">' +
        moduleCard('01', 'dashboard', '实时网络工作台', 'Dashboard', [
          '<b>接口状态监控</b>：实时展示物理网卡与 VMware、OpenVPN、Docker 等虚拟接口的在线状态、IP 地址与上下行速率。',
          '<b>全景吞吐量与连接数</b>：聚合实时流量、活动 TCP / UDP 连接与核心安全指标。',
          '<b>快捷操作中心</b>：一键开启报文捕获、新建终端会话、调试服务或快速绑定指定网卡 IP。'
        ]) +
        moduleCard('02', 'route', '地址与路由管理', 'Address & Routing', [
          '<b>IP 绑定与修改</b>：把指定 IP 快捷绑定到对应网卡，解决多 IP 测试难题。',
          '<b>路由表可视化</b>：实时查看与管理转发规则，特别适合 192.168.1.0/24 与 192.168.2.0/24 等多网段调试。',
          '<b>端口映射与 MAC 管理</b>：轻量端口转发配置，MAC 地址查看、修改与还原。'
        ]) +
        moduleCard('03', 'capture', '报文捕获与流量分析', 'Packet Capture & Analysis', [
          '<b>内置轻量抓包</b>：无需打开庞大的 Wireshark，在 NetDeck 中即可对指定接口开始 / 停止捕获，查看协议树与十六进制。',
          '<b>流量统计与排行</b>：按网卡与 IP 分析进出流量，快速排查内网异常流量或瓶颈。',
          '<b>过滤与留存</b>：按接口与过滤表达式捕获，保存为 pcap 供后续分析。'
        ]) +
        moduleCard('04', 'terminal', '多合一终端与调试工具', 'Terminal & Debug', [
          '<b>集成终端</b>：SSH、Telnet、串口（COM）多标签会话，支持会话区直接输入、命令历史与密码加密保存。',
          '<b>调试服务</b>：TCP / UDP 服务端与客户端，以及 FTP、TFTP、HTTP、Syslog、SMTP 等真实端口服务。',
          '<b>报文构造与发送</b>：ARP、IPv4、ICMP、UDP、TCP、IGMP 模板发送，支持字段递增与实时速率统计。'
        ]) +
        moduleCard('05', 'message', '跨网段局域网协同与快传', 'NetDeck Share · 现代飞秋', [
          '<b>自定义用户名</b>：随时设置自己的显示昵称，例如“运维-张三”。',
          '<b>双模发现</b>：同网段 UDP 广播自动上线；多网段可手动输入 IP 添加，穿透 192.168.1.x 与 192.168.2.x 的子网隔离。',
          '<b>点对点快传</b>：TCP 流式传输大文件与文件夹，也可发送剪贴板文本、Markdown 笔记；聊天记录在本机加密保存。'
        ]) +
      '</div>' +

      '<div class="intro-section-head"><h2>兼容与实现</h2><p>真实机制、本地数据与长期可用的工程取舍</p></div>' +
      '<div class="card intro-foot">' +
        '<div class="intro-foot-row"><span class="intro-foot-label">兼容平台</span><span>Windows 10 / 11 · x64，并兼容 Windows Server 与后续版本</span></div>' +
        '<div class="intro-foot-row"><span class="intro-foot-label">核心机制</span><span>IP Helper · CIM / NetIP · Npcap · ssh2 · Electron</span></div>' +
        '<div class="intro-foot-row"><span class="intro-foot-label">数据位置</span><span>配置、日志、抓包与聊天记录全部保存在本机数据目录</span></div>' +
        '<div class="intro-foot-row"><span class="intro-foot-label">当前状态</span><span>' + (state.real ? '真实引擎运行中' : '浏览器演示模式（仅界面预览）') + ' · 版本信息见“设置 → 关于”</span></div>' +
      '</div>' +
    '</section>';
  };

  /* ---------------- 通用长列表分页（事件 / MAC / 路由 / SNMP / 捕获 / 发送 / 统计 / 日志等共用） ----------------
     页码只存在内存 state.listPage[key]，每页条数持久化在 settings.listPageSize[key]。
     分页条把当前总数与默认条数写进 data-* ，翻页处理函数据此收敛页码，无需中央总数表。 */
  const LIST_PAGE_SIZES = [10, 15, 20, 25, 30, 50, 100];
  Pages._listPageSize = function (value, fallback) {
    const n = Number(value);
    if (LIST_PAGE_SIZES.indexOf(n) >= 0) return n;
    const f = Number(fallback);
    return LIST_PAGE_SIZES.indexOf(f) >= 0 ? f : 25;
  };
  Pages.listWindow = function (state, key, total, fallback) {
    const sizes = (state.settings && state.settings.listPageSize) || {};
    const size = Pages._listPageSize(sizes[key], fallback);
    const count = Math.max(0, Number(total) || 0);
    const pages = Math.max(1, Math.ceil(count / size));
    const pageMap = state.listPage || {};
    const page = Math.min(pages, Math.max(1, Number(pageMap[key]) || 1));
    return { size, pages, page, total: count, from: count ? (page - 1) * size : 0, to: Math.min(count, page * size) };
  };
  Pages.listPager = function (state, key, total, fallback, unit) {
    const w = Pages.listWindow(state, key, total, fallback);
    if (w.pages <= 1) return '';
    const options = LIST_PAGE_SIZES.map(n =>
      '<option value="' + n + '"' + (n === w.size ? ' selected' : '') + '>' + n + '</option>').join('');
    const noun = unit || '条';
    return '<div class="pager" data-pager="' + key + '" data-total="' + w.total + '" data-default="' + Pages._listPageSize(null, fallback) + '">' +
      '<span class="pager-info">第 <strong>' + w.page + '</strong> / ' + w.pages + ' 页 · 共 ' + w.total + ' ' + noun +
        ' · 本页 ' + (w.from + 1) + '–' + w.to + '</span>' +
      '<div class="pager-actions">' +
        '<button type="button" class="btn sm" data-action="list-page" data-key="' + key + '" data-page="prev"' + (w.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<button type="button" class="btn sm" data-action="list-page" data-key="' + key + '" data-page="next"' + (w.page >= w.pages ? ' disabled' : '') + '>下一页</button>' +
        '<label class="pager-size">每页<select class="select sm" data-role="list-page-size" data-key="' + key + '" data-default="' + Pages._listPageSize(null, fallback) + '">' + options + '</select>' + noun + '</label>' +
      '</div></div>';
  };

  window.Pages = Pages;
  Pages._helpers = {
    esc, head, statCard, activeAdapter, statusBadge, protoIcon, empty, adapterOptions, miniBars, bindingSearchRows,
    adapterList, bytesText, mbpsText, flowRateText, flowRateParts, flowRateUnit, flowBits, uptimeText, captureIfaceLabel, lastSnapshotLabel, lastVal, sumArr, pctChange, mbpsBlock,
    stampText, sinceInfo
  };
})();
