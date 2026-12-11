/* NetDeck — monitoring pages */
(function () {
  const Pages = window.Pages;
  const icon = window.icon;
  const Charts = window.Charts;
  const PORTSW = window.IPOP_PORTSW;
  const H = Pages._helpers;
  const { esc, head, statCard, activeAdapter, statusBadge, protoIcon, empty } = H;

  function waitBox(iconName, title, text) {
    return '<div class="chart-placeholder"><div class="empty" style="padding:24px 10px"><div class="empty-icon">' + icon(iconName) + '</div><div class="empty-title">' + esc(title) + '</div><div class="empty-text">' + esc(text) + '</div></div></div>';
  }
  function counterRow(state, name) {
    return (Array.isArray(state.counters) ? state.counters : []).find(c => c.name === name) || null;
  }
  function counterNum(c) {
    if (!c) return null;
    if (typeof c.value === 'number' && isFinite(c.value)) return c.value;
    const s = String(c.current == null ? '' : c.current).replace(/,/g, '');
    if (s === '' || /[a-z]/i.test(s)) return null;
    const n = Number(s);
    return isFinite(n) ? n : null;
  }
  function counterBytes(c) {
    if (!c) return null;
    if (typeof c.value === 'number' && isFinite(c.value)) return c.value;
    const m = String(c.current == null ? '' : c.current).replace(/,/g, '').match(/^([\d.]+)\s*(B|KB|MB|GB|TB)$/i);
    if (!m) return null;
    const units = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 };
    return Number(m[1]) * Math.pow(1024, units[m[2].toUpperCase()]);
  }
  /* 万/亿比 K/M 更符合中文读数习惯，也避免把 987,431 写成 987.4K。 */
  function fmtCount(c) {
    const n = counterNum(c);
    if (n == null) return c ? esc(String(c.current == null ? '—' : c.current)) : '—';
    if (n >= 1e8) return (n / 1e8).toFixed(2) + '<span class="unit">亿</span>';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + '<span class="unit">万</span>';
    return Math.round(n).toLocaleString('en-US');
  }
  function counterDeltaNum(c) {
    if (!c) return null;
    if (typeof c.deltaValue === 'number' && isFinite(c.deltaValue)) return c.deltaValue;
    const m = String(c.delta == null ? '' : c.delta).replace(/,/g, '').match(/^\+?(\d+)$/);
    return m ? Number(m[1]) : null;
  }
  /* 引擎按两次采样的真实间隔折算速率，并把窗口长度放在 counter.seconds 里；
     界面不再写死“1.5 秒”，测不准的帧直接说明是“上一个采样窗口”。 */
  function windowText(c) {
    const s = c ? Number(c.seconds) : 0;
    if (!(s > 0)) return '最近一个采样窗口';
    return '最近 ' + (s < 10 ? s.toFixed(1).replace(/\.0$/, '') : s.toFixed(0)) + ' 秒';
  }
  function counterMeta(c, kind) {
    if (!c) return '等待引擎计数器';
    const win = windowText(c);
    const delta = counterDeltaNum(c);
    const rate = c.rate == null ? '0/s' : String(c.rate);
    if (kind === 'error') {
      if (delta === 0) return '<span class="dot-status ok"></span>' + esc(win) + '无新增';
      if (delta == null) return '累计值 · 增量未知';
      return '<span class="dot-status warn"></span>' + esc(win) + ' +' + esc(Number(delta).toLocaleString('en-US')) + ' · ' + esc(rate);
    }
    if (delta == null) return '实时 ' + esc(rate);
    return esc(win) + ' +' + esc(Number(delta).toLocaleString('en-US')) + ' · ' + esc(rate);
  }
  const COUNTER_DESC = {
    '接收报文': 'IPv4 + IPv6 层收到的报文',
    '发送报文': 'IPv4 + IPv6 层请求发送的报文',
    '接收字节': '非回环接口累计接收',
    '发送字节': '非回环接口累计发送',
    '报头错误': 'IP 头字段或校验和异常',
    '丢弃报文': 'IP 入站/出站队列丢弃',
    'UDP 接收错误': 'UDP 缓冲不足或校验失败',
    'TCP 重置': '本机发出的 RST 报文',
    '地址错误': '无法投递的目标地址'
  };
  function counterStateBadge(c) {
    if (!['报头错误', '丢弃报文', 'UDP 接收错误', 'TCP 重置', '地址错误'].includes(c.name)) {
      return '<span class="badge plain"><span class="dot"></span>计数中</span>';
    }
    const delta = counterDeltaNum(c);
    return delta > 0
      ? '<span class="badge warn"><span class="dot"></span>有新增</span>'
      : '<span class="badge ok"><span class="dot"></span>无新增</span>';
  }

  /* 显示过滤与分析视图共用 pcap-filter：解析失败时退回原来的子串匹配，
     既保留用户习惯的输入方式，又让表格与统计结果对同一表达式给出一致答案。 */
  let displayFilterCache = { expression: null, compiled: null };
  function compileDisplayFilter(filter) {
    if (!filter) return null;
    if (displayFilterCache.expression === filter) return displayFilterCache.compiled;
    let compiled = null;
    try {
      const engine = window.PcapFilter;
      if (engine && typeof engine.compile === 'function') compiled = engine.compile(filter);
    } catch { compiled = null; }
    displayFilterCache = { expression: filter, compiled };
    return compiled;
  }
  function packetMatches(p, filter) {
    if (!filter) return true;
    const compiled = compileDisplayFilter(filter);
    if (compiled && typeof compiled.test === 'function') {
      try { return compiled.test(p); } catch { /* 单条记录异常时继续用子串兜底 */ }
    }
    const q = filter.toLowerCase();
    return (p.src + ' ' + p.dst + ' ' + p.proto + ' ' + p.info).toLowerCase().includes(q);
  }
  function filteredPackets(state) {
    return state.capturePackets.filter(p => packetMatches(p, state.captureFilter));
  }
  /* Wireshark 式行着色：引擎给出 colorKey；演示数据与旧记录按协议名/摘要兜底。 */
  function packetRowClass(p) {
    let key = p.colorKey;
    if (!key) {
      const proto = String(p.proto || '').toUpperCase();
      const info = String(p.info || '');
      if (/\[RST/.test(info)) key = 'rst';
      else if (/\[(SYN|FIN)/.test(info)) key = 'synfin';
      else if (proto === 'HTTP') key = 'http';
      else if (proto.indexOf('TLS') === 0) key = 'tls';
      else if (proto === 'DNS' || proto === 'MDNS' || proto === 'LLMNR' || proto === 'NBNS') key = 'dns';
      else if (proto === 'DHCP') key = 'dhcp';
      else if (proto === 'ICMP' || proto === 'ICMPV6') key = 'icmp';
      else if (proto === 'ARP' || proto === 'IGMP') key = 'arp';
      else if (String(p.protoClass || '').toLowerCase() === 'udp') key = 'udp';
    }
    return key ? ' pkt-' + key : '';
  }
  Pages.captureRows = function (state) {
    const rows = filteredPackets(state);
    if (!rows.length) return '<tr><td colspan="7">' + empty('capture', '暂无报文', state.capture ? '正在等待流量进入捕获缓冲区…' : '点击“开始捕获”后，报文会实时出现在这里。') + '</td></tr>';
    /* 序号用捕获内的真实包号（引擎的 id，单调递增、缓冲区裁掉旧包也不变）：
       增量追加路径每次只把新一批交给本函数渲染，若用 i+1 则每批都从 1 重新开始，
       表里会出现成片的重复 #，也无法和“已捕获 N 个报文”对上。 */
    return rows.map((p, i) => '<tr class="clickable' + packetRowClass(p) + '" data-action="open-packet" data-id="' + esc(p.id) + '">' +
      '<td class="muted">' + esc(p.id == null ? i + 1 : p.id) + '</td>' +
      '<td class="muted">' + esc(p.time) + '</td>' +
      '<td class="primary-cell" title="' + esc(p.src) + '">' + esc(p.src) + '</td>' +
      '<td title="' + esc(p.dst) + '">' + esc(p.dst) + '</td>' +
      '<td>' + protoIcon(p.proto, p.protoClass) + '</td>' +
      '<td class="right">' + p.len + '</td>' +
      '<td><span class="packet-summary packet-info" title="' + esc(p.info) + '">' + esc(p.info) + '</span></td>' +
    '</tr>').join('');
  };

  Pages.stats = function (state) {
    const t = state.protoTraffic || { labels: [], tcp: [], udp: [], icmp: [] };
    const hasChart = Array.isArray(t.tcp) && t.tcp.length > 1;
    const chart = hasChart ? Charts.areaChart([
      { name: 'TCP', color: 'var(--blue)', values: t.tcp },
      { name: 'UDP', color: 'var(--purple)', values: t.udp },
      { name: 'ICMP', color: 'var(--amber)', values: t.icmp, fill: .08 }
    ], { height: 220, labels: t.labels, formatY: v => v.toFixed(0) + ' pkt/s', unit: 'pkt/s', tooltipDecimals: 1, ticks: 4 })
      : waitBox('waveform', '正在采集协议速率', state.real ? '引擎采样满两个点后自动绘制曲线。' : '演示数据尚未载入。');
    const cRx = counterRow(state, '接收报文');
    const cTx = counterRow(state, '发送报文');
    const cErr = counterRow(state, '报头错误');
    const cDrop = counterRow(state, '丢弃报文');
    const rxSpark = hasChart ? H.sumArr(H.sumArr(t.tcp, t.udp), t.icmp).slice(-10) : [];
    const ps = Array.isArray(state.protocolStats) ? state.protocolStats : [];
    const tcpP = ps.find(p => p.name === 'TCP');
    const tcpPct = tcpP && isFinite(Number(tcpP.pct)) ? Number(tcpP.pct) : null;
    const rxBytes = counterBytes(counterRow(state, '接收字节'));
    const rxPkts = counterNum(cRx);
    const avgLen = rxBytes != null && rxPkts != null && rxPkts > 0 ? Math.round(rxBytes / rxPkts) + ' B' : '—';
    /* 协议计数器的起算口径由引擎单独给出（counterSinceAt / counterManualAt），
       清零某块网卡不会改写这里的起点。 */
    const since = H.sinceInfo({
      sinceAt: (state.totals && state.totals.counterSinceAt) || null,
      manualAt: (state.totals && state.totals.counterManualAt) || null,
      counterResets: (state.totals && state.totals.counterCarries) || 0
    }, state.totals, state.engine);
    const resetLabel = since.text
      ? since.text + '（' + (since.manual ? '手动重置' : '本次系统开机') + '）'
      : '起算时间未知';
    const counters = Array.isArray(state.counters) ? state.counters : [];
    const counterWin = Pages.listWindow(state, 'counters', counters.length, 30);
    const counterShown = counters.slice(counterWin.from, counterWin.to);
    return '<section class="page">' +
      head(state, 'stats',
        '<div class="segmented"><button class="' + (state.statsRange === '60s' ? 'active' : '') + '" data-action="stats-range" data-range="60s">60 秒</button><button class="' + (state.statsRange === '5m' ? 'active' : '') + '" data-action="stats-range" data-range="5m">5 分钟</button><button class="' + (state.statsRange === '1h' ? 'active' : '') + '" data-action="stats-range" data-range="1h">1 小时</button></div>' +
        '<button class="btn" data-action="reset-counters" title="把协议计数器与网卡字节累计的起点一起挪到当前时刻；系统底层计数器继续运行，增量与速率不受影响">' + icon('refresh') + '重置计数器</button>'
      ) +
      '<div class="mini-note" style="margin-bottom:14px" title="' + esc(since.title) + '">' + icon('info') +
        '<span><b>累计</b> 自 ' + esc(resetLabel) + ' 起算，取自系统 IP / TCP / UDP / ICMP 计数器，与引擎何时启动无关；系统重启后引擎会自动识别新的开机会话并重新起算。<b>增量</b> 是上一个实测采样窗口的新增，<b>实时速率</b> 是增量 ÷ 实测间隔。计数按本机所有非回环接口汇总，IPv4 与 IPv6 计数器合并显示。</span>' +
      '</div>' +
      '<div class="grid cols-4">' +
        statCard({ label: '接收 IP 报文', icon: 'arrow-down', value: fmtCount(cRx), meta: counterMeta(cRx, 'packet'), title: 'IPv4 + IPv6 层累计收到的报文（InReceives），包含所有非回环接口。', spark: rxSpark.length > 1 ? Charts.sparkline(rxSpark, 'var(--accent)') : '' }) +
        statCard({ label: '发送 IP 报文', icon: 'arrow-up', tone: 'blue', value: fmtCount(cTx), meta: counterMeta(cTx, 'packet'), title: 'IPv4 + IPv6 层累计请求发送的报文（OutRequests）。' }) +
        statCard({ label: '报头错误', icon: 'alert', tone: 'amber', value: fmtCount(cErr), meta: counterMeta(cErr, 'error'), title: 'IPv4 + IPv6 报文头部错误（InHdrErrors）：版本、长度或校验和等字段异常。历史累计值不代表当前链路仍有故障。' }) +
        statCard({ label: '丢弃报文', icon: 'filter', tone: 'purple', value: fmtCount(cDrop), meta: counterMeta(cDrop, 'error'), title: 'IPv4 + IPv6 入站/出站队列丢弃（InDiscards + OutDiscards），通常是缓冲区或队列不足。UDP 缓冲错误单独列在下方。' }) +
      '</div>' +
      '<div class="grid split-wide" style="margin-top:14px">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('waveform') + '协议速率</h3><div class="card-sub">每秒接收报文 · ' + (hasChart ? t.labels.length + ' 个采样点' : '等待采样数据') + '</div></div>' + (hasChart ? '<div class="legend"><span class="legend-item"><span class="legend-swatch blue"></span>TCP</span><span class="legend-item"><span class="legend-swatch" style="background:var(--purple)"></span>UDP</span><span class="legend-item"><span class="legend-swatch amber"></span>ICMP</span></div>' : '') + '</div>' +
          '<div class="card-body" style="padding-top:8px">' + chart + '</div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('layers') + '协议分布</h3><div class="card-sub">按接收量统计 · IPv4 + IPv6 合并</div></div><span class="badge accent">双栈</span></div>' +
          '<div class="card-body">' +
            (ps.length ? ps.map(p => Charts.barRow('<span class="dot-status" style="background:' + esc(p.color || 'var(--accent)') + '"></span>' + esc(p.name), p.pct, Number(p.rx).toLocaleString(), p.color)).join('')
              : '<div class="help-text" style="padding:6px 0 12px">引擎尚未返回协议统计数据。</div>') +
            '<div class="divider"></div>' +
            '<div class="row-between"><span class="help-text">TCP 占比</span><span class="mono accent strong">' + (tcpPct == null ? '—' : tcpPct.toFixed(1) + '%') + '</span></div>' +
            '<div class="row-between" style="margin-top:7px"><span class="help-text">平均包长</span><span class="mono text-2">' + esc(avgLen) + '</span></div>' +
            '<div class="row-between" style="margin-top:7px"><span class="help-text">采样点数</span><span class="mono text-2">' + (Array.isArray(t.labels) && t.labels.length ? t.labels.length : '—') + '</span></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="card" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('gauge') + '网络计数器</h3><div class="card-sub">累计值自 ' + esc(resetLabel) + ' 起算' + (since.resets ? ' · 已结转 ' + since.resets + ' 次计数器复位' : '') + '</div></div><div class="card-actions">' + (Array.isArray(state.counters) && state.counters.length ? '<span class="chart-live-dot">LIVE</span>' : '') + '</div></div>' +
        '<div class="table-wrap"><table class="data table-fit"><thead><tr><th style="width:46%">计数器</th><th class="right" style="width:16%">当前值</th><th class="right" style="width:14%">增量</th><th class="right" style="width:16%">实时速率</th><th style="width:8%">状态</th></tr></thead><tbody>' +
          (counters.length ? counterShown.map(c => '<tr><td class="primary-cell cell-wrap"><span class="counter-label">' + esc(c.name) + '</span>' + (COUNTER_DESC[c.name] ? '<span class="counter-desc">' + esc(COUNTER_DESC[c.name]) + '</span>' : '') + '</td><td class="right mono">' + esc(c.current) + '</td><td class="right mono" style="color:var(--green)">' + esc(c.delta) + '</td><td class="right mono">' + esc(c.rate) + '</td><td>' + counterStateBadge(c) + '</td></tr>').join('')
            : '<tr><td colspan="5">' + empty('gauge', '暂无计数器数据', '本地引擎读取网卡计数器后，此处将显示累计值。') + '</td></tr>') +
        '</tbody></table></div>' + Pages.listPager(state, 'counters', counters.length, 30, '项') +
        '<div class="card-foot"><span>数据来源：' + (state.real ? 'IP Helper API + 网卡驱动计数器' : '演示计数器数据') + '</span><span class="mono">采样 ' + esc(H.lastSnapshotLabel(state)) + '</span></div>' +
      '</div>' +
    '</section>';
  };

  /* 本地端点形如 "192.168.1.2:445" 或 "[fe80::1%12]:546"。分组和排序都只按
     本地地址进行，端口按数值升序，和 netstat 的阅读顺序一致。 */
  function endpointOf(local) {
    const text = String(local == null ? '' : local);
    const v6 = text.match(/^\[([^\]]+)\]:(\d+)$/);
    if (v6) return { ip: v6[1], port: Number(v6[2]) || 0, family: 6 };
    const at = text.lastIndexOf(':');
    if (at > 0) return { ip: text.slice(0, at), port: Number(text.slice(at + 1)) || 0, family: 4 };
    return { ip: text, port: 0, family: 0 };
  }
  function ipv4Value(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4) return Number.MAX_SAFE_INTEGER;
    let value = 0;
    for (const part of parts) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 0 || n > 255) return Number.MAX_SAFE_INTEGER;
      value = value * 256 + n;
    }
    return value;
  }
  /* 排序键：IPv4 取 32 位数值，IPv6 取补全后的 128 位十六进制串，两族都按地址数值比较。
     这样 0.0.0.0 与 :: 这两个通配地址自然排在本族最前；纯字符串比较会把
     14::2 排到 :: 之前（':' 的码位高于数字），读起来像乱序。 */
  function ipv6Key(ip) {
    const halves = String(ip).split('%')[0].split('::');
    if (halves.length > 2) return null;
    const expand = group => {
      const v4 = group.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (v4) {
        const octets = v4.slice(1).map(Number);
        if (octets.some(n => n > 255)) return null;
        return [((octets[0] * 256) + octets[1]).toString(16), ((octets[2] * 256) + octets[3]).toString(16)];
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      return [group.toLowerCase()];
    };
    const run = part => {
      if (!part) return [];
      const list = [];
      for (const group of part.split(':')) {
        const expanded = expand(group);
        if (!expanded) return null;
        for (const item of expanded) list.push(item);
      }
      return list;
    };
    const head = run(halves[0]);
    if (head === null) return null;
    let groups = head;
    if (halves.length === 2) {
      const tail = run(halves[1]);
      if (tail === null) return null;
      const fill = 8 - head.length - tail.length;
      if (fill < 1) return null;
      groups = head.concat(new Array(fill).fill('0'), tail);
    } else if (groups.length !== 8) {
      return null;
    }
    let key = '';
    for (const group of groups) {
      const value = parseInt(group, 16);
      if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
      key += value.toString(16).padStart(4, '0');
    }
    return key;
  }
  function localAddressRank(ip) {
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      const value = ipv4Value(ip);
      return { family: 4, value, key: value.toString(16).padStart(8, '0'), text: String(ip) };
    }
    return { family: 6, value: 0, key: ipv6Key(ip), text: String(ip) };
  }
  function compareLocalAddress(a, b) {
    const ra = localAddressRank(a);
    const rb = localAddressRank(b);
    if (ra.family !== rb.family) return ra.family - rb.family;
    if (ra.family === 4 && ra.value !== rb.value) return ra.value - rb.value;
    /* 解析不出数值的占位地址（例如 '—'）沉到本族末尾，不参与数值比较。 */
    if (ra.key === null || rb.key === null) {
      if (ra.key === rb.key) return ra.text < rb.text ? -1 : ra.text > rb.text ? 1 : 0;
      return ra.key === null ? 1 : -1;
    }
    if (ra.key !== rb.key) return ra.key < rb.key ? -1 : 1;
    return ra.text < rb.text ? -1 : ra.text > rb.text ? 1 : 0;
  }
  function compareLocalEndpoints(a, b) {
    const byAddress = compareLocalAddress(a.ip, b.ip);
    if (byAddress) return byAddress;
    if (a.port !== b.port) return a.port - b.port;
    return String(a.row.proto || '').localeCompare(String(b.row.proto || ''));
  }
  function portGroups(rows) {
    const map = new Map();
    for (const row of rows) {
      const endpoint = endpointOf(row.local);
      const key = endpoint.ip || '—';
      if (!map.has(key)) map.set(key, { ip: key, family: endpoint.family, rows: [] });
      map.get(key).rows.push({ ip: endpoint.ip, port: endpoint.port, family: endpoint.family, row });
    }
    const groups = Array.from(map.values());
    for (const group of groups) group.rows.sort(compareLocalEndpoints);
    groups.sort((a, b) => compareLocalAddress(a.ip, b.ip));
    return groups;
  }

  function portRow(p) {
    return '<tr><td>' + protoIcon(p.proto) + '</td><td class="mono primary-cell" title="' + esc(p.local) + '">' + esc(p.local) + '</td><td class="mono" title="' + esc(p.remote) + '">' + esc(p.remote) + '</td><td><span class="badge ' + (p.state === 'LISTENING' ? 'info' : p.state === 'ESTABLISHED' ? 'ok' : 'plain') + '">' + esc(p.state) + '</span></td><td class="right mono">' + p.pid + '</td><td class="cell-clip" title="' + esc(p.process) + '"><span class="primary-cell">' + esc(p.process) + '</span></td><td><div class="td-actions"><button class="icon-btn" data-action="copy-port" data-value="' + esc(p.local) + '" title="复制地址">' + icon('copy') + '</button></div></td></tr>';
  }
  /* 本机套接字动辄上千行，全部进 DOM 会造出几百毫秒的长任务并常驻几百 MB 节点，
     因此每帧只渲染一个窗口；不足一页时不显示分页条。 */
  function portsPager(win) {
    if (win.pages <= 1) return '';
    const options = PORTSW.PAGE_SIZES.map(n =>
      '<option value="' + n + '"' + (n === win.size ? ' selected' : '') + '>' + n + '</option>').join('');
    return '<div class="pager" data-pager="ports">' +
      '<span class="pager-info">第 <strong>' + win.page + '</strong> / ' + win.pages + ' 页 · 共 ' + win.total + ' 个套接字' +
        ' · 本页 ' + (win.from + 1) + '–' + win.to + '</span>' +
      '<div class="pager-actions">' +
        '<button type="button" class="btn sm" data-action="ports-page" data-page="prev"' + (win.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<button type="button" class="btn sm" data-action="ports-page" data-page="next"' + (win.page >= win.pages ? ' disabled' : '') + '>下一页</button>' +
        '<label class="pager-size">每页<select class="select sm" data-role="ports-page-size">' + options + '</select>条</label>' +
      '</div></div>';
  }

  Pages.ports = function (state) {
    const items = PORTSW.flatten(portGroups(PORTSW.filter(state.localPorts, state.portSearch, state.portProto)));
    const win = PORTSW.window(items.length, state.portsPageSize, state.probePage && state.probePage.ports);
    const shown = PORTSW.slice(items, win);
    const summary = PORTSW.summarize(state.localPorts);
    const isLocal = state.portsTab !== 'remote';
    return '<section class="page">' +
      head(state, 'ports',
        '<button class="btn" data-action="ports-refresh">' + icon('refresh') + '刷新端口</button>' +
        '<button class="btn primary" data-action="remote-scan-open">' + icon('scan') + '远程端口扫描</button>'
      ) +
      '<div class="card">' +
        '<div class="card-head" style="padding-bottom:0;border-bottom:0"><div class="card-head-main"><h3 class="card-title">' + icon('ports') + '端口与套接字</h3><div class="card-sub">TCP / UDP 监听状态与活动连接</div></div><div class="card-actions"><span class="badge plain">进程 ' + summary.processes + '</span></div></div>' +
        '<div class="tabs">' +
          '<button class="' + (isLocal ? 'active' : '') + '" data-action="ports-tab" data-tab="local">本机端口 <span class="tab-count">' + state.localPorts.length + '</span></button>' +
          '<button class="' + (!isLocal ? 'active' : '') + '" data-action="ports-tab" data-tab="remote">远程扫描 ' + (state.remoteResults.length ? '<span class="tab-count">' + state.remoteResults.length + '</span>' : '') + '</button>' +
        '</div>' +
        (isLocal ?
          '<div><div class="table-toolbar"><div class="table-toolbar-left"><div class="search-field"><span class="search-icon">' + icon('search') + '</span><input class="input" data-role="port-search" placeholder="搜索端口、进程或地址" value="' + esc(state.portSearch || '') + '"></div><select class="select sm" style="width:110px" data-role="port-proto"><option value="all"' + (!state.portProto || state.portProto === 'all' ? ' selected' : '') + '>全部协议</option><option value="TCP"' + (state.portProto === 'TCP' ? ' selected' : '') + '>TCP</option><option value="UDP"' + (state.portProto === 'UDP' ? ' selected' : '') + '>UDP</option></select></div><div class="table-toolbar-right"><button class="btn sm" data-action="copy-ports">' + icon('copy') + '复制列表</button></div></div>' +
          '<div class="table-wrap"><table class="data table-fit"><thead><tr><th style="width:7%">协议</th><th style="width:24%">本地地址</th><th style="width:24%">远程地址</th><th style="width:13%">状态</th><th class="right" style="width:8%">PID</th><th style="width:17%">进程</th><th class="right" style="width:7%">操作</th></tr></thead><tbody>' +
            (items.length ? shown.map(cell =>
              (cell.first ? '<tr class="port-group-row"><td colspan="7"><span class="port-group-ip mono">' + esc(PORTSW.groupLabel(cell.head)) + '</span><span class="port-group-count">' + cell.head.size + ' 个套接字</span></td></tr>' : '') +
              portRow(cell.entry.row)
            ).join('') : '<tr><td colspan="7">' + empty('search', '没有匹配的端口', '尝试更换搜索关键字或协议筛选。') + '</td></tr>') +
          '</tbody></table></div>' + portsPager(win) +
          '<div class="card-foot"><span>系统快照 · 监听 ' + summary.listening + ' 个 · 已建立 ' + summary.established + ' 个</span><span class="mono">更新于 ' + esc(H.lastSnapshotLabel(state)) + '</span></div></div>' :
          '<div><div class="card-body" style="border-bottom:1px solid var(--line-soft)">' +
            '<div class="form-grid g3">' +
              '<div class="field"><label class="label">目标主机</label><input class="input mono" data-role="remote-host" value="' + esc(state.remoteHost) + '" placeholder="IPv4 / IPv6 或主机名"></div>' +
              '<div class="field"><label class="label">端口范围</label><input class="input mono" data-role="remote-range" value="' + esc(state.remoteRange) + '" placeholder="1-65535"><div class="xs muted" style="margin-top:4px">端口只能是 1 - 65535；支持 1-1024、80,443,8000-8100</div></div>' +
              '<div class="field"><label class="label">扫描方式</label><input class="input" value="TCP Connect（真实握手）" disabled title="当前仅实现 TCP 全连接扫描，不提供模拟 SYN / UDP 模式"></div>' +
            '</div>' +
            (state.remoteScanning ? '<div style="margin-top:13px"><div class="row-between xs muted" style="margin-bottom:6px"><span>扫描 ' + esc(state.remoteHost) + ' · ' + esc(state.remoteRange) + '</span><span class="mono accent">' + state.remoteProgress + '%</span></div><div class="progress"><span style="width:' + state.remoteProgress + '%"></span></div><div style="margin-top:9px"><button class="btn sm" data-action="remote-scan-cancel">' + icon('stop') + '停止扫描</button></div></div>' :
              '<div class="row-between" style="margin-top:12px"><span class="help-text">开放端口会显示服务指纹与握手延时。</span><button class="btn sm primary" data-action="remote-scan">' + icon('play') + '开始扫描</button></div>') +
          '</div>' +
          '<div class="table-wrap"><table class="data"><thead><tr><th>端口</th><th>协议</th><th>服务</th><th>状态</th><th class="right">握手延时</th><th class="right">操作</th></tr></thead><tbody>' +
            (state.remoteResults.length ? state.remoteResults.map(r => '<tr><td class="mono primary-cell">' + r.port + '</td><td>' + protoIcon(r.proto) + '</td><td>' + esc(r.service) + '</td><td>' + (r.state === '开放' ? '<span class="badge ok"><span class="dot"></span>开放</span>' : '<span class="badge"><span class="dot"></span>关闭</span>') + '</td><td class="right mono">' + esc(r.latency) + '</td><td><div class="td-actions"><button class="icon-btn" data-action="copy-port" data-value="' + esc(state.remoteHost + ':' + r.port) + '">' + icon('copy') + '</button></div></td></tr>').join('') : '<tr><td colspan="6">' + empty('scan', '尚无扫描结果', '输入目标主机和端口范围后开始扫描。') + '</td></tr>') +
          '</tbody></table></div>' +
          '<div class="card-foot"><span>' + (state.remoteResults.length ? '发现 ' + state.remoteResults.filter(x => x.state === '开放').length + ' 个开放端口' : '等待扫描') + '</span><span class="mono">' + esc(state.remoteHost) + '</span></div></div>') +
      '</div>' +
    '</section>';
  };

  Pages.portmap = function (state) {
    return '<section class="page">' +
      head(state, 'portmap',
        '<button class="btn" data-action="refresh-mappings">' + icon('refresh') + '刷新</button>' +
        '<button class="btn primary" data-action="add-mapping">' + icon('plus') + '新建映射</button>'
      ) +
      '<div class="card glow" style="margin-bottom:14px">' +
        '<div class="card-body" style="display:flex;align-items:center;gap:14px;padding:14px 18px">' +
          '<div class="stat-icon" style="width:34px;height:34px;flex:0 0 34px">' + icon('map') + '</div>' +
          '<div style="flex:1"><div class="strong" style="font-size:12px">流量转发规则</div><div class="help-text" style="margin-top:2px">将本机监听端口的流量透明转发到内网或回环目标，适用于设备调试与协议验证。</div></div>' +
          '<span class="badge accent"><span class="dot"></span>' + state.mappings.filter(m => m.enabled).length + ' 条启用中</span>' +
        '</div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('map') + '端口映射规则</h3><div class="card-sub">TCP / UDP 双向转发</div></div><div class="card-actions"><span class="badge plain">共 ' + state.mappings.length + ' 条</span></div></div>' +
        '<div class="table-wrap"><table class="data">' +
          '<thead><tr><th>规则名称</th><th>协议</th><th>本机地址</th><th></th><th>目标地址</th><th class="right">命中次数</th><th>状态</th><th class="right">操作</th></tr></thead><tbody>' +
          (state.mappings.length ? state.mappings.map(m => '<tr>' +
            '<td><span class="primary-cell">' + esc(m.name) + '</span><span class="sub-cell">NetDeck forwarder</span></td>' +
            '<td>' + protoIcon(m.proto) + '</td>' +
            '<td class="mono">' + esc(m.localIp) + ':' + m.localPort + '</td>' +
            '<td class="muted" style="width:26px">' + icon('arrow-right') + '</td>' +
            '<td class="mono primary-cell">' + esc(m.targetIp) + ':' + m.targetPort + '</td>' +
            '<td class="right mono">' + esc(m.hits) + '</td>' +
            '<td><label class="switch"><input type="checkbox" ' + (m.enabled ? 'checked' : '') + ' data-action="toggle-mapping" data-id="' + m.id + '"><span class="' + (m.enabled ? '' : 'muted') + '">' + (m.enabled ? '启用' : '停用') + '</span></label></td>' +
            '<td><div class="td-actions"><button class="icon-btn" title="编辑" data-action="edit-mapping" data-id="' + m.id + '">' + icon('edit') + '</button><button class="icon-btn" title="删除" data-action="delete-mapping" data-id="' + m.id + '">' + icon('trash') + '</button></div></td>' +
          '</tr>').join('') : '<tr><td colspan="8">' + empty('map', '还没有端口映射', '创建规则后，本机端口即可转发到指定目标。') + '</td></tr>') +
        '</tbody></table></div>' +
        '<div class="card-foot"><span>规则变更即时生效，已建立的会话会保持原路径。</span><span>支持 IPv4 · 本机回环</span></div>' +
      '</div>' +
    '</section>';
  };

  function linkUtilization(a, curRx) {
    if (!a || a.state !== 'up') return '—';
    const s = String(a.speed || '');
    const n = parseFloat(s);
    if (!isFinite(n) || n <= 0 || curRx == null) return '—';
    const cap = /gbps/i.test(s) ? n * 1000 : /mbps/i.test(s) ? n : null;
    if (!cap) return '—';
    return Math.min(100, Number(curRx) / cap * 100).toFixed(1) + '%';
  }

  Pages.traffic = function (state) {
    const a = activeAdapter(state, state.trafficAdapter);
    const glob = state.traffic || { labels: [], rx: [], tx: [], labels2: [], rx2: [], tx2: [] };
    const byId = a && a.id && state.trafficByAdapter ? state.trafficByAdapter[a.id] : null;
    const t = byId || glob;
    const hasChart = Array.isArray(t.rx) && t.rx.length > 1;
    const chart = hasChart ? Charts.areaChart([
      { name: '下行', color: 'var(--accent)', values: t.rx },
      { name: '上行', color: 'var(--blue)', values: t.tx }
    ], { height: 260, labels: t.labels, formatY: H.flowRateText, rateUnit: true, tooltipDecimals: 2, ticks: 5 })
      : waitBox('traffic', '正在采集接口吞吐', state.real ? '引擎每 1 秒读取一次接口计数器，速率按实测间隔折算；采样满两个点后自动绘制曲线。' : '演示数据尚未载入。');
    const hasChart2 = Array.isArray(glob.rx2) && glob.rx2.length > 1;
    const chart2 = hasChart2 ? Charts.areaChart([
      { name: '下行', color: 'var(--accent)', values: glob.rx2, fill: .1 },
      { name: '上行', color: 'var(--blue)', values: glob.tx2, fill: .1 }
    ], { height: 150, labels: glob.labels2, formatY: H.flowRateText, rateUnit: true, tooltipDecimals: 2, ticks: 3 })
      : waitBox('stats', '正在聚合长周期趋势', '累计两个聚合点后自动绘制。');
    const curRx = H.lastVal(t.rx), curTx = H.lastVal(t.tx);
    const peakRx = hasChart ? Math.max.apply(null, t.rx) : null;
    const peakTx = hasChart ? Math.max.apply(null, t.tx) : null;
    const adapters = H.adapterList(state);
    /* 每块网卡有自己的起算时间：清零一块不会改写其它块的起点。 */
    const since = H.sinceInfo(a, state.totals, state.engine);
    const resetLabel = since.text
      ? since.text + '（' + (since.manual ? '本网卡手动清零' : '本次系统开机') + '）'
      : '起算时间未知';
    const rateValid = a.rateValid !== false;
    const sampleNote = '速率 = 计数器字节差 ÷ 实测采样间隔' +
      (Number(a.sampleSeconds) > 0 ? '（本帧 ' + Number(a.sampleSeconds).toFixed(2) + ' 秒）' : '') +
      (rateValid ? '' : '；本帧被判定无效（链路变化或计数器复位），速率按 0 显示') + '。';
    return '<section class="page">' +
      head(state, 'traffic',
        '<select class="select" style="width:275px" data-role="traffic-adapter">' + H.adapterOptions(state, 'traffic-adapter', state.trafficAdapter) + '</select>' +
        '<button class="btn" data-action="reset-traffic" data-id="' + esc(a.id) + '" title="清零 ' + esc(a.short) + ' 的累计接收/发送：起算时间改为当前时刻，其它网卡与实时速率不受影响">' + icon('refresh') + '清零累计</button>' +
        '<button class="btn" data-action="traffic-refresh">' + icon('refresh') + '刷新</button>'
      ) +
      '<div class="grid cols-4">' +
        statCard({ label: '当前下行', icon: 'arrow-down', title: sampleNote, value: curRx == null ? '—' : (() => { const p = H.flowRateParts(curRx); return p.value + '<span class="unit">' + p.unit + '</span>'; })(), meta: '峰值 ' + (peakRx == null ? '—' : H.flowRateText(peakRx)) + ' · 本曲线', spark: hasChart ? Charts.sparkline(t.rx.slice(-10), 'var(--accent)') : '' }) +
        statCard({ label: '当前上行', icon: 'arrow-up', tone: 'blue', title: sampleNote, value: curTx == null ? '—' : (() => { const p = H.flowRateParts(curTx); return p.value + '<span class="unit">' + p.unit + '</span>'; })(), meta: '峰值 ' + (peakTx == null ? '—' : H.flowRateText(peakTx)) + ' · 本曲线', spark: hasChart ? Charts.sparkline(t.tx.slice(-10), 'var(--blue)') : '' }) +
        statCard({ label: '累计接收', icon: 'download', tone: 'purple', title: since.title, value: esc(H.bytesText(a.rxSince || 0)), meta: '自 ' + esc(resetLabel) + ' 起算' + (since.resets ? ' · 结转 ' + since.resets + ' 次' : '') }) +
        statCard({ label: '累计发送', icon: 'upload', tone: 'amber', title: since.title, value: esc(H.bytesText(a.txSince || 0)), meta: esc(a.type || a.short) + ' · 原始计数器 ' + esc(H.bytesText(a.txRawTotal || 0)) }) +
      '</div>' +
      '<div class="card" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('traffic') + esc(a.short) + ' · 实时吞吐</h3><div class="card-sub">' + esc(a.name) + ' · ' + esc(a.ip) + (byId ? '' : ' · 全局聚合') + '</div></div><div class="card-actions">' + (hasChart ? '<div class="legend"><span class="legend-item"><span class="legend-swatch"></span>下行 RX</span><span class="legend-item"><span class="legend-swatch blue"></span>上行 TX</span></div><span class="chart-live-dot">LIVE</span>' : '') + '</div></div>' +
        '<div class="card-body" style="padding:8px 12px 10px">' + chart + '</div>' +
        '<div class="card-foot"><span>' + (hasChart ? '当前曲线含 ' + t.labels.length + ' 个采样点' : '等待采样数据') + '</span><span class="mono">链路利用率 ' + linkUtilization(a, curRx) + '</span></div>' +
      '</div>' +
      '<div class="grid cols-2" style="margin-top:14px">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('stats') + '长周期趋势</h3><div class="card-sub">全接口聚合序列</div></div></div>' +
          '<div class="card-body" style="padding:8px 12px">' + chart2 + '</div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('layers') + '接口流量明细</h3><div class="card-sub">全部网卡实时速率 · ' + esc(H.flowRateUnit()) + '</div></div></div>' +
          '<div class="table-wrap"><table class="data compact"><thead><tr><th>接口</th><th>状态</th><th class="right">下行</th><th class="right">上行</th><th class="right">累计接收</th></tr></thead><tbody>' +
            (adapters.length ? adapters.map(x => '<tr><td><span class="primary-cell">' + esc(x.short) + '</span><span class="sub-cell">' + esc(x.ip) + '</span></td><td>' + statusBadge(x.state) + '</td><td class="right mono" style="color:var(--accent)"' + (x.rateValid === false ? ' title="本帧采样无效（链路变化或计数器复位）"' : '') + '>' + (x.state === 'up' ? H.flowRateText(x.rxMbps) : '—') + '</td><td class="right mono" style="color:var(--blue)">' + (x.state === 'up' ? H.flowRateText(x.txMbps) : '—') + '</td><td class="right mono" title="' + esc(H.sinceInfo(x, state.totals, state.engine).title) + '">' + esc(H.bytesText(x.rxSince || 0)) + '</td></tr>').join('')
              : '<tr><td colspan="5">' + empty('ethernet', '暂无接口数据', '等待本地引擎返回网卡速率。') + '</td></tr>') +
          '</tbody></table></div>' +
          '<div class="card-foot"><span>系统接口计数器 · 每秒采样</span><span class="mono">' + adapters.length + ' 个接口</span></div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  Pages.capture = function (state) {
    const rows = filteredPackets(state);
    const adapters = H.adapterList(state);
    const ifaceLabel = H.captureIfaceLabel(state);
    const bufferedBytes = state.capturePackets.reduce((n, p) => n + (Number(p.len) || 0), 0);
    const meta = state.captureMeta;
    let startedText = '—';
    if (state.capture) {
      if (meta && meta.startedAt) {
        const d = new Date(Number(meta.startedAt));
        if (!isNaN(d.getTime())) startedText = d.toTimeString().slice(0, 8);
      } else if (state.capturePackets.length) {
        startedText = String(state.capturePackets[0].time || '').slice(0, 8) || '—';
      }
    }
    return '<section class="page">' +
      head(state, 'capture',
        '<button class="btn" data-action="open-capture-file">' + icon('folder') + '打开抓包文件</button>' +
        '<button class="btn primary" data-action="' + (state.capture ? 'stop-capture' : 'start-capture') + '">' + icon(state.capture ? 'stop' : 'play') + (state.capture ? '停止捕获' : '开始捕获') + '</button>'
      ) +
      '<div class="card" style="overflow:hidden">' +
        '<div class="capture-toolbar">' +
          '<div class="field" style="width:190px"><label class="label">捕获接口</label><select class="select sm" data-role="capture-iface"><option value="all"' + (state.captureIface === 'all' ? ' selected' : '') + '>全部接口</option>' + adapters.filter(a => a.state === 'up').map(a => '<option value="' + a.id + '"' + (state.captureIface === a.id ? ' selected' : '') + '>' + esc(a.short + ' · ' + a.ip) + '</option>').join('') + '</select></div>' +
          '<div class="field" style="width:170px"><label class="label">显示过滤 <span class="xs muted" style="font-weight:400">界面</span></label><input class="input mono" data-role="capture-filter" placeholder="例：192.168.1.10 / tcp" value="' + esc(state.captureFilter) + '"></div>' +
          '<div class="field grow"><label class="label">捕获过滤器 <span class="xs muted" style="font-weight:400">BPF · 开始捕获时生效</span></label><input class="input mono" data-role="capture-bpf" placeholder="例：tcp port 443" value="' + esc(state.captureBpf) + '"></div>' +
          '<div class="btn-group" style="padding-bottom:1px"><button class="btn sm ' + (state.capture ? 'danger' : 'success') + '" data-action="' + (state.capture ? 'stop-capture' : 'start-capture') + '">' + icon(state.capture ? 'stop' : 'play') + (state.capture ? '停止' : '开始') + '</button><button class="btn sm" data-action="clear-capture">' + icon('trash') + '清空</button><button class="btn sm" data-action="export-capture">' + icon('save') + '导出 pcap</button></div>' +
        '</div>' +
        '<div class="capture-status-strip">' +
          (state.capture ? '<span class="capture-live">捕获中</span>' : '<span class="badge"><span class="dot"></span>已停止</span>') +
          '<span class="stat-pair">接口 <strong>' + esc(ifaceLabel) + '</strong></span>' +
          '<span class="stat-pair">捕获过滤器 <strong>' + esc((state.captureMeta && state.captureMeta.filter) || state.captureBpf || '未设置') + '</strong></span>' +
          '<span class="stat-pair">报文 <strong id="capture-count">' + state.capturePackets.length + '</strong></span>' +
          '<span class="stat-pair">显示 <strong id="capture-visible">' + rows.length + '</strong></span>' +
          '<span class="stat-pair">缓冲占用 <strong>' + esc(H.bytesText(bufferedBytes)) + '</strong></span>' +
          '<span class="stat-pair" style="margin-left:auto">开始时间 <strong>' + esc(startedText) + '</strong></span>' +
        '</div>' +
        '<div class="table-wrap scroll-y" style="max-height:440px"><table class="data packet-table"><thead><tr><th class="center" style="width:46px">#</th><th style="width:96px">时间</th><th style="width:132px">源地址</th><th style="width:132px">目的地址</th><th style="width:82px">协议</th><th class="right" style="width:58px">长度</th><th>报文摘要 <span class="xs muted" style="font-weight:400">Info</span></th></tr></thead><tbody id="capture-rows">' + Pages.captureRows(state) + '</tbody></table></div>' +
        '<div class="card-foot"><span>点击任意报文查看协议树与十六进制内容</span><span class="row" style="gap:14px"><span>自动跟随最新报文</span><span class="mono">界面保留最近 1,000 条</span></span></div>' +
      '</div>' +
      Pages.captureAnalysisPanel(state) +
    '</section>';
  };

  Pages._filteredPackets = filteredPackets;
  Pages._packetMatches = packetMatches;
})();
