/* NetDeck — application runtime: state, routing, interactions */
(function () {
  'use strict';

  const M = window.MOCK;
  const PAGES = window.IPOP_PAGES;
  const NAV = window.IPOP_NAV;
  const Pages = window.Pages;
  const icon = window.icon;
  const FRAME = window.IPOP_FRAME || null;
  /* 发送页的纯规则（次数/间隔范围、变化字段、网卡选择）与页面共用同一份实现，
     这样 Node 单测覆盖的就是界面真正执行的逻辑。 */
  const SENDCORE = window.IPOP_SENDCORE || {};
  /* 端口表的分片渲染口径（每页条数、窗口、组标题补齐）与页面共用同一份纯规则。 */
  const PORTSW = window.IPOP_PORTSW || {};
  /* 侧栏导航的渲染口径（结构计划、选中态、角标）同样是纯规则，可单测。 */
  const NAVS = window.IPOP_NAVSHELL;
  const realBridge = window.ipopReal && window.ipopReal.isReal ? window.ipopReal : null;
  const isReal = !!realBridge;

  /* 未捕获异常只写入本机日志（由桌面外壳落盘），不上传、不包含业务数据。 */
  (function installErrorLog() {
    const desktop = window.ipopDesktop;
    if (!desktop || typeof desktop.logError !== 'function') return;
    const report = (kind, message, detail) => {
      try {
        desktop.logError({
          kind,
          message: String(message == null ? '' : message),
          detail: String(detail == null ? '' : detail),
          url: location.href
        });
      } catch {
        /* 日志失败不能影响界面 */
      }
    };
    window.addEventListener('error', event => {
      if (!event) return;
      const target = event.target;
      const where = event.filename ? event.filename + ':' + event.lineno + ':' + event.colno : '';
      const message = event.message || (target && (target.src || target.href)) || 'resource load failed';
      report('error', message, where + (event.error && event.error.stack ? '\n' + event.error.stack : ''));
    });
    window.addEventListener('unhandledrejection', event => {
      const reason = event && event.reason;
      report('unhandledrejection', reason && reason.message ? reason.message : reason,
        reason && reason.stack ? reason.stack : '');
    });
  })();
  /* 没有本机引擎时（浏览器调试 / 单文件离线预览），窗口标题始终带预览标注，
     切页时不会被覆盖成与桌面版无法区分的样子。 */
  const TITLE_TAG = isReal ? '' : '（离线预览）';

  const view = document.getElementById('view');
  const navRoot = document.getElementById('nav');
  const shell = document.querySelector('.app-shell');
  const crumb = document.getElementById('crumb');
  const modalRoot = document.getElementById('modal-root');
  const toastRoot = document.getElementById('toast-root');
  const paletteRoot = document.getElementById('palette-root');

  const clone = o => JSON.parse(JSON.stringify(o));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad2 = n => String(n).padStart(2, '0');
  let chartTipEl = null;
  let chartTipPos = null;
  let chartTipWrap = null;

  function readStore(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeStore(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }
  function readListPageSizes() {
    const raw = readStore('ipop-list-page-size');
    if (raw == null) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) { return {}; }
  }

  function navCatalogItems() {
    return NAVS.plan(NAV, { demo: !isReal }).items;
  }

  function normalizeNavFavorites(list) {
    const source = Array.isArray(list) ? list : NAVS.DEFAULT_FAVORITES;
    return NAVS.normalizeFavorites(source, navCatalogItems(), NAVS.FAVORITE_LIMIT);
  }

  function readNavFavorites() {
    const raw = readStore(NAVS.FAVORITES_STORAGE_KEY);
    if (raw == null) return normalizeNavFavorites(NAVS.DEFAULT_FAVORITES);
    try {
      const parsed = JSON.parse(raw);
      return normalizeNavFavorites(parsed);
    } catch (e) {
      return normalizeNavFavorites(NAVS.DEFAULT_FAVORITES);
    }
  }

  function persistNavFavorites() {
    writeStore(NAVS.FAVORITES_STORAGE_KEY, JSON.stringify(state.navFavorites));
  }

  /* 协议栈作用域（渲染层副本）。它只决定本工具显示并允许操作哪一族地址，
     不会启停系统网卡上的 IPv6 组件；浏览器预览按同一口径裁剪演示数据，
     让这个开关在演示模式下也有真实可见的效果。 */
  const IP_STACK_MODES = ['v4', 'v6', 'dual'];
  const IP_STACK_LABELS = { v4: '仅 IPv4', v6: '仅 IPv6', dual: 'IPv4 + IPv6' };
  function readIpStack() {
    const saved = readStore('ipop-ip-stack');
    return IP_STACK_MODES.indexOf(saved) >= 0 ? saved : 'v4';
  }
  function ipStackFamilies(stack) {
    return stack === 'v6' ? [6] : stack === 'dual' ? [4, 6] : [4];
  }
  function stackFamilyOf(value) {
    const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
    const host = text.split('%')[0];
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return 4;
    if (host.indexOf(':') >= 0) return 6;
    return 0;
  }
  /* IPv6 地址拼 host:port 展示时必须加方括号，否则与地址自身的冒号混淆。 */
  function bracketHost(value) {
    const text = String(value == null ? '' : value);
    if (!text || text[0] === '[') return text;
    return text.indexOf(':') >= 0 ? '[' + text + ']' : text;
  }
  function stackEndpointFamily(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return 0;
    if (text[0] === '[') return stackFamilyOf(text.slice(0, text.indexOf(']') + 1));
    const cut = text.lastIndexOf(':');
    if (cut <= 0) return stackFamilyOf(text);
    const head = stackFamilyOf(text.slice(0, cut));
    if (head) return head;
    const tail = text.slice(cut + 1);
    return tail === '*' || /^\d+$/.test(tail) ? 0 : stackFamilyOf(text);
  }
  function stackAllows(family) {
    return ipStackFamilies(state.settings.ipStack).indexOf(family) >= 0;
  }
  function scopeRows(rows, familyOf) {
    return (rows || []).filter(row => {
      const family = familyOf(row);
      return !family || stackAllows(family);
    });
  }
  function scopeDemoAdapter(adapter) {
    const stack = state.settings.ipStack;
    if (stack === 'dual') return adapter;
    const next = clone(adapter);
    /* 与引擎 stackAdapter 同一口径：DNS 列表也按地址族裁剪，避免演示数据
       在“仅 IPv4”下仍列出 IPv6 解析服务器。 */
    const dnsServers = (next.dnsServers || []).filter(v => stackAllows(stackFamilyOf(v)));
    next.dnsServers = dnsServers;
    next.dns = dnsServers.length ? dnsServers.join(', ') : '—';
    if (stack === 'v6') {
      next.ip = '—';
      next.mask = '—';
      next.gateway = '—';
      next.gateways = [];
      next.winsServers = [];
      next.dhcpServer = '—';
    } else {
      next.ipv6 = '—';
      next.ipv6List = [];
      next.ipv6Primary = '—';
      next.ipv6Gateway = '—';
      next.ipv6Gateways = [];
      next.ipv6Dns = [];
    }
    return next;
  }
  function applyDemoScope() {
    if (isReal) return;
    const stack = state.settings.ipStack;
    state.adapters = clone(M.ADAPTERS).map(scopeDemoAdapter);
    state.bindings = scopeRows(clone(M.BINDINGS), row => row.family || stackFamilyOf(row.ip));
    state.routes = scopeRows(clone(M.ROUTES), row => row.family || stackFamilyOf(row.dest));
    state.neighbors = scopeRows(clone(M.ARP_ENTRIES), row => row.family || stackFamilyOf(row.ip));
    state.localPorts = scopeRows(clone(M.LOCAL_PORTS),
      row => stackEndpointFamily(row.local) || stackEndpointFamily(row.remote));
    const demoNow = Date.now();
    state.lanim = {
      running: false,
      username: '演示用户',
      avatar: 'preset:2',
      ip: '192.168.100.23',
      port: 2425,
      controlPort: 2426,
      dataPort: 2427,
      securityFingerprint: '',
      contacts: [
        { ip: '192.168.100.31', username: '研发-王工', avatar: 'preset:0', status: 'online', source: 'discovery', lastSeen: demoNow - 30000, unread: 2, starred: true, group: '', fingerprint: 'demo-research-peer' },
        { ip: '192.168.100.42', username: '测试机-02', avatar: 'preset:5', status: 'offline', source: 'manual', lastSeen: demoNow - 3600000, unread: 0, starred: false, group: '测试组' },
        { ip: '10.46.250.18', username: '文件服务器', avatar: 'preset:6', status: 'online', source: 'scan', lastSeen: demoNow - 12000, unread: 0, starred: false, group: '', fingerprint: 'demo-file-server' }
      ],
      transfers: [
        { transferId: 'demo-transfer', direction: 'receive', fileName: '驱动包.zip', isFolder: false,
          peer: '192.168.100.31', peerName: '研发-王工', peerFingerprint: 'demo-research-peer', transferred: 5.2 * 1024 * 1024,
          total: 12 * 1024 * 1024, percent: 43, speed: 2.4 * 1024 * 1024, etaSeconds: 3, status: 'transferring',
          canPause: true, canCancel: true }
      ],
      groups: [
        { id: 'demo-group', name: '研发协作组', memberCount: 3, onlineCount: 2, unread: 1,
          members: [
            { fingerprint: 'demo-research-peer', username: '研发-王工', ip: '192.168.100.31', status: 'online' },
            { fingerprint: 'demo-file-server', username: '文件服务器', ip: '10.46.250.18', status: 'online' }
          ] }
      ],
      endpoints: [],
      clipboard: { enabled: false, available: false, pending: [] },
      recent: [
        { kind: 'contact', id: '192.168.100.31', title: '研发-王工', subtitle: '192.168.100.31', timestamp: demoNow - 30000, unread: 2 },
        { kind: 'file', id: 'demo-transfer', transferId: 'demo-transfer', title: '驱动包.zip', subtitle: '接收自 研发-王工', timestamp: demoNow - 60000, status: 'transferring' }
      ],
      discovery: { running: false, listeners: {}, interfaces: [], contacts: 3 }
    };
    state.lanimSelected = 'demo-research-peer';
    state.lanimSelectedFingerprint = 'demo-research-peer';
    window.lanIM_messages = [
      { id: 'demo-m1', direction: 'incoming', from_ip: '192.168.100.31', from_user: '研发-王工', msgType: 'text',
        content: 'NetDeck 的局域网通讯可以自动发现同网段设备。', timestamp: demoNow - 300000, status: 'received' },
      { id: 'demo-m2', direction: 'outgoing', from_ip: '192.168.100.23', from_user: '演示用户', msgType: 'text',
        content: '收到，跨网段也可以手动添加 IP 吗？', timestamp: demoNow - 240000, status: 'sent' },
      { id: 'demo-m3', direction: 'incoming', from_ip: '192.168.100.31', from_user: '研发-王工', msgType: 'markdown',
        content: '**可以**。在“+ 添加设备”里输入 IP，会通过 `PING` 探测对方名片，并写入本地联系人。',
        timestamp: demoNow - 180000, status: 'received' },
      { id: 'demo-m4', direction: 'outgoing', from_ip: '192.168.100.23', from_user: '演示用户', msgType: 'code',
        content: '{"type":"HELLO","from_ip":"192.168.100.23","from_user":"演示用户"}',
        timestamp: demoNow - 120000, status: 'sent' },
      { id: 'demo-m5', direction: 'incoming', from_ip: '192.168.100.31', from_user: '研发-王工', msgType: 'system',
        content: '演示数据：文件传输会显示实时速度与 SHA-256 校验结果。', timestamp: demoNow - 60000, status: 'received' }
    ];
    window.lanIM_messagesFor = state.lanimSelectedFingerprint;
    state.lanimFlash = true;
    state.lanimNotifyItems = [
      { ip: '192.168.100.31', name: '研发-王工', text: '可以。在“+ 添加设备”里输入 IP，会先探测对方名片。', time: demoNow - 180000 },
      { ip: '192.168.100.31', name: '研发-王工', text: '驱动包放到共享目录了，记得取。', time: demoNow - 300000 }
    ];
    state.protocolStats = clone(M.PROTOCOL_STATS).filter(row => {
      if (row.name === 'IPv4') return stackAllows(4);
      if (row.name === 'IPv6') return stackAllows(6);
      return true;
    });
  }
  const settingSaveGeneration = {};
  function saveSettingPatch(key, value, previous, opts) {
    const generation = (settingSaveGeneration[key] || 0) + 1;
    settingSaveGeneration[key] = generation;
    return callReal('settings.set', { patch: { [key]: value } }, { errorTitle: (opts && opts.errorTitle) || '设置保存失败' }).then(result => {
      if (settingSaveGeneration[key] !== generation) return false;
      if (result.ok) {
        const saved = result.data && result.data.settings;
        state.settings[key] = saved && saved[key] != null ? saved[key] : value;
        if (opts && opts.onSuccess) opts.onSuccess();
      } else {
        state.settings[key] = previous;
      }
      render({ preserveFocus: true });
      return !!result.ok;
    });
  }

  function setIpStack(mode) {
    if (IP_STACK_MODES.indexOf(mode) < 0 || state.settings.ipStack === mode) return;
    const previous = state.settings.ipStack;
    state.settings.ipStack = mode;
    applyDemoScope();
    render({ preserveFocus: true });
    if (!isReal) {
      writeStore('ipop-ip-stack', mode);
      toast('协议栈已切换为 ' + IP_STACK_LABELS[mode], '演示数据已按新作用域裁剪；桌面版会写入本机配置。', 'ok');
      return;
    }
    saveSettingPatch('ipStack', mode, previous, {
      errorTitle: '协议栈设置保存失败',
      onSuccess: () => {
        toast('协议栈已切换为 ' + IP_STACK_LABELS[mode],
          '只影响本工具显示与允许操作的地址族，不改动系统网卡配置。', 'ok');
        refreshReal({ render: false });
      }
    });
  }
  function setFlowUnit(unit) {
    const next = unit === 'b' ? 'b' : 'B';
    if ((state.settings.flowUnit || 'B') === next) return;
    state.settings.flowUnit = next;
    render({ preserveFocus: true });
    if (!isReal) {
      writeStore('ipop-flow-unit', next);
      toast('流量单位已切换为 ' + (next === 'b' ? 'b（比特）' : 'B（字节）'), '仅影响本机显示，不改变任何采集数据。', 'ok');
      return;
    }
    saveSettingPatch('flowUnit', next, next === 'b' ? 'B' : 'b', {
      errorTitle: '流量单位保存失败',
      onSuccess: () => toast('流量单位已切换为 ' + (next === 'b' ? 'b（比特）' : 'B（字节）'), '总览、流量与接口明细已按新单位显示。', 'ok')
    });
  }
  /* 每页条数是纯显示口径，Ping / 批量 Ping / TCPing 三张结果表共用一个值，
     改完一律回到第 1 页：停在第 5 页把每页从 10 条调到 100 条只会看到空白。 */
  function resetProbePages() {
    Object.keys(state.probePage).forEach(key => { state.probePage[key] = 1; });
  }
  function setProbePageSize(value) {
    const next = Pages._probePageSize(value);
    const previous = Pages._probePageSize(state.settings.probePageSize);
    if (previous === next) { state.settings.probePageSize = next; return; }
    state.settings.probePageSize = next;
    resetProbePages();
    render();
    if (!isReal) {
      writeStore('ipop-probe-page-size', String(next));
      toast('每页显示已改为 ' + next + ' 条', '仅影响结果表格分页，不改变任何探测数据。', 'ok');
      return;
    }
    saveSettingPatch('probePageSize', next, previous, {
      errorTitle: '每页条数保存失败',
      onSuccess: () => toast('每页显示已改为 ' + next + ' 条', '重启后仍按这个条数分页。', 'ok')
    });
  }
  const LOCAL_DATA_LABELS = {
    all: '全部本机数据',
    activity: '操作与诊断记录',
    sendHistory: '报文发送历史',
    logs: '终端与服务日志',
    captures: '抓包文件',
    messages: '局域网通讯记录',
    speedtest: '带宽测试历史'
  };
  function refreshLocalData(force) {
    if (!isReal) return;
    if (state.localDataLoading) return;
    if (!force && (state.localData || state.localDataError)) return;
    state.localDataLoading = true;
    state.localDataError = '';
    callReal('storage.info', {}, { silent: true }).then(result => {
      state.localDataLoading = false;
      if (result.ok) state.localData = result.data;
      else state.localDataError = result.error || '读取失败';
      if (state.page === 'settings') render({ preserveFocus: true });
    });
  }
  function clearLocalData(scope) {
    const id = LOCAL_DATA_LABELS[scope] ? scope : 'all';
    const label = LOCAL_DATA_LABELS[id];
    if (!isReal) {
      if (id === 'all' || id === 'activity') state.activity = [];
      if (id === 'all' || id === 'sendHistory') state.sendHistory = [];
      state.localData = null;
      state.localDataError = '';
      render({ preserveFocus: true });
      toast('演示模式已清空', '演示数据只存在于当前页面，不会写入磁盘。', 'ok');
      return;
    }
    openConfirm({
      title: '清除' + label + '？',
      text: '将删除本机数据目录中对应的日志、抓包或记录，删除后无法恢复；绑定、路由、服务配置与保存的连接不受影响。',
      confirmText: '清除',
      danger: true,
      onConfirm: () => {
        callReal('storage.clear', { scope: id }, { errorTitle: '清除本机数据失败' }).then(result => {
          if (!result.ok) { toast('清除失败', result.error || '未知错误', 'danger'); return; }
          const data = result.data || {};
          if (data.info) state.localData = data.info;
          const failed = (data.results || []).reduce((sum, item) => sum + ((item.errors || []).length ? 1 : 0), 0);
          if (failed) toast('部分文件未能删除', '可能有文件正被其它程序占用，请结束相关服务后重试。', 'warn');
          else toast('已清除' + label, '本机数据占用已更新。', 'ok');
          render({ preserveFocus: true });
        });
      }
    });
  }
  function hhmmss(d) {
    d = d || new Date();
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function packetTime(d) {
    d = d || new Date();
    return hhmmss(d) + '.' + String(d.getMilliseconds()).padStart(3, '0') + String(Math.floor(Math.random() * 900) + 100);
  }
  function stamp() {
    const d = new Date();
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }
  function parseIP(value) {
    const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const parts = m.slice(1).map(Number);
    return parts.every(n => n >= 0 && n <= 255) ? parts : null;
  }
  function adapterLabel(a) {
    return String(a.name || a.short || '—').replace(/\(R\)/g, '').replace(/\(TM\)/g, '').replace(/\s+(Family\s+)?Controller/gi, '').replace(/\s+Connection\s+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }
  function emptyAdapter() {
    return {
      id: '', short: '未检测到接口', name: '未检测到网络接口', type: '以太网', ip: '—', mask: '—',
      gateway: '—', gateways: [], dns: '—', dnsServers: [], mac: '—', originalMac: '—', ipv6: '—',
      ipv6List: [], ipv6Primary: '—', ipv6Gateway: '—', ipv6Gateways: [], ipv6Dns: [], dhcp: false, dhcpServer: '—',
      speed: '—', mtu: 1500, state: 'down', rxRate: '0 B/s', txRate: '0 B/s', rxTotal: '0 B', txTotal: '0 B',
      rxBps: 0, txBps: 0, rxMbps: 0, txMbps: 0, ipv4: []
    };
  }
  function adapterList() {
    return Array.isArray(state.adapters) ? state.adapters : [];
  }
  function activeAdapter(id) {
    const list = adapterList();
    return list.find(a => a.id === (id || state.adapter)) || list[0] || emptyAdapter();
  }
  function emptyTraffic() {
    return { labels: [], rx: [], tx: [], labels2: [], rx2: [], tx2: [] };
  }
  function emptyProtoTraffic() {
    return { labels: [], tcp: [], udp: [], icmp: [] };
  }

  /* ---------------- Generated chart data ---------------- */

  function makeTraffic() {
    const n = 40;
    const now = Date.now();
    const labels = [], rx = [], tx = [];
    for (let i = 0; i < n; i++) {
      labels.push(hhmmss(new Date(now - (n - 1 - i) * 1500)));
      const wave = Math.sin(i / 4.2) * 0.52 + Math.sin(i / 1.9) * 0.2;
      let v = 32 + wave * 17 + (i === 30 ? 26 : 0) + (Math.random() * 4 - 1);
      rx.push(Math.max(2, Number(v.toFixed(1))));
      tx.push(Math.max(1, Number((6 + Math.sin(i / 3.4) * 2.6 + Math.random() * 1.8).toFixed(1))));
    }
    const n2 = 24, labels2 = [], rx2 = [], tx2 = [];
    for (let i = 0; i < n2; i++) {
      labels2.push(hhmmss(new Date(now - (n2 - 1 - i) * 25000)));
      rx2.push(Number((22 + Math.sin(i / 3) * 9 + Math.random() * 4).toFixed(1)));
      tx2.push(Number((5 + Math.sin(i / 4) * 2 + Math.random() * 1.5).toFixed(1)));
    }
    return { labels, rx, tx, labels2, rx2, tx2 };
  }

  function makeProtoTraffic() {
    const n = 26, labels = [], tcp = [], udp = [], icmp = [];
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      labels.push(hhmmss(new Date(now - (n - 1 - i) * 1500)));
      tcp.push(Math.round(3600 + Math.sin(i / 3.2) * 900 + Math.random() * 700));
      udp.push(Math.round(1200 + Math.sin(i / 2.5 + 1) * 420 + Math.random() * 300));
      icmp.push(Math.round(18 + Math.random() * 34));
    }
    return { labels, tcp, udp, icmp };
  }

  /* ---------------- State ---------------- */

  const state = {
    real: isReal,
    demo: !isReal,
    engine: { status: isReal ? 'connecting' : 'demo', error: '', real: isReal, version: '', platform: '' },
    capabilities: {},
    system: null,
    about: null,
    realBooted: false,
    adapters: isReal ? [] : clone(M.ADAPTERS),
    neighbors: isReal ? [] : clone(M.ARP_ENTRIES),
    activity: isReal ? [] : clone(M.ACTIVITIES),
    protocolStats: isReal ? [] : clone(M.PROTOCOL_STATS),
    totals: { rxBytes: 0, txBytes: 0, rxRate: 0, txRate: 0 },
    trafficByAdapter: {},
    serviceSummary: { running: 0, conns: 0, rxBytes: 0, txBytes: 0 },
    captureMeta: null,
    sendMeta: null,
    speedtest: null,
    sendFields: {},
    sendAdapter: '',
    sendDevices: [],
    sendDevicesLoaded: false,
    sendDevicesLoading: false,
    sendDevicesError: '',
    sendPayloadMode: 'ASCII',
    knownHosts: [],
    hostKeyPromptId: '',
    sendBusy: false,
    macScan: { active: false, progress: 0, start: '', end: '', error: '', found: 0, total: 0 },
    scan: { active: false, host: '', range: '', progress: 0, error: '', results: [], scanned: 0, total: 0, open: 0 },
    settings: { closeToTray: true, launchAtLogin: false, defaultAdapter: null, captureDir: '', ipStack: isReal ? 'v4' : readIpStack(), flowUnit: readStore('ipop-flow-unit') === 'b' ? 'b' : 'B', probePageSize: Number(readStore('ipop-probe-page-size')) || 10, listPageSize: readListPageSizes() },
    probePage: { ping: 1, tcping: 1, batchping: 1, ports: 1 },
    listPage: {},
    portsPageSize: readStore('ipop-ports-page-size'),
    localData: null,
    localDataLoading: false,
    localDataError: '',
    termDraft: '',
    serialPorts: [],
    serialPortsLoading: false,
    serialPortsError: '',
    serviceDraft: {},
    serviceSend: {},
    sendLog: true,
    sendError: '',
    sendFrameError: '',
    enginePreview: null,
    pinging: false,
    pingStopping: false,
    pingState: null,
    batchTargets: isReal ? '' : '192.168.100.1-8',
    batchSource: '',
    batchCount: '4',
    batchUnlimited: false,
    batchSize: '32',
    batchTimeout: '1000',
    batchInterval: '1000',
    batchWorkers: '16',
    batchDisabled: [],
    batchPing: { running: false, rows: [], total: 0, done: 0, sent: 0, received: 0 },
    batchNotice: '',
    batchSeeded: false,
    reduceMotion: readStore('ipop-reduce-motion') === '1',
    lanimCollapsedGroups: {},
    lanimMobileChat: false,
    lanimSelectedGroup: '',
    lanimBatchFiles: [],
    lanimBatchTargets: [],
    opsEvents: [],
    opsSessions: [],
    opsEventRules: [],
    opsLastCheckedAt: '',
    opsActiveSessionId: '',
    opsEventFilter: 'active',
    /* 事件中心的下钻条件：文本、时间窗、来源、目标与排序都留在前端，
       切换时不再向引擎要数据，输入即筛选。 */
    opsEventQuery: '',
    opsEventRange: 'all',
    opsEventSource: 'all',
    opsEventTarget: '',
    opsEventSort: 'severity',
    opsEventExpanded: {},
    opsRulesHitOnly: false,
    opsSessionDraft: { title: '', target: '', sourceIp: '', adapterId: '' },
    opsSessionEventId: '',
    opsSessionEventTitle: '',
    opsEditingSessionTarget: false,
    opsTargetDraft: '',
    opsEditingSessionSource: false,
    opsSourceDraft: { sourceIp: '', adapterId: '' },
    opsNotes: '',
    opsDiagnosis: { sessionId: '', port: '443', running: false, report: null, error: '' },
    opsLoading: false,

    page: 'overview',
    theme: 'dark',
    adapter: isReal ? '' : 'eth0',
    navCollapsed: readStore('ipop-nav') === '1',
    traffic: isReal ? emptyTraffic() : makeTraffic(),
    protoTraffic: isReal ? emptyProtoTraffic() : makeProtoTraffic(),
    statsRange: '60s',
    counters: isReal ? [] : clone(M.COUNTERS),

    capture: false,
    capturePackets: isReal ? [] : clone(M.CAPTURE_PACKETS),
    captureIface: isReal ? '' : 'all',
    captureFilter: '',
    captureBpf: '',

    bindings: isReal ? [] : clone(M.BINDINGS),
    bindingSearch: '',
    bindingShowAll: true,
    bindAdapter: isReal ? '' : 'eth0',
    bindMode: 'single',
    bindIp: isReal ? '' : M.ADAPTERS[0].ip,
    bindMask: '255.255.255.0',
    bindStart: '',
    bindEnd: '',
    bindStep: '1',
    bindReboot: false,
    bindKeep: true,
    bindTab: 'address',
    bindDraft: [],
    bindDraftSeq: 1,
    bindConfigAdapter: '',
    bindPrimaryIp: '',
    bindPrimaryMask: '255.255.255.0',
    bindV6Ip: '',
    bindV6Prefix: '64',
    bindDnsAuto: false,
    bindDnsServers: [''],
    bindWinsPrimary: '',
    bindWinsSecondary: '',
    bindMetric: '',
    bindNetbios: '0',
    bindSuffix: '',
    bindGatewayIp: '',
    bindGatewayMetric: '25',
    bindGateway6Ip: '',
    bindGateway6Metric: '1024',

    routes: isReal ? [] : clone(M.ROUTES),
    routeSearch: '',
    routeFilter: 'all',
    routeFamily: 'all',
    defaultAdapter: '',

    macAdapter: isReal ? '' : 'eth0',
    macSearch: '',
    macInput: '',
    macImmediate: true,
    macScanning: false,
    macScanProgress: 0,
    macScanError: '',
    macHosts: 0,
    macHostError: '',
    macResults: isReal ? [] : clone(M.MAC_RESULTS),
    scanStart: isReal ? '' : '192.168.100.1',
    scanEnd: isReal ? '' : '192.168.100.254',
    scanStrategy: 'arp-icmp',

    portSearch: '',
    portProto: 'all',
    portsTab: 'local',
    localPorts: isReal ? [] : clone(M.LOCAL_PORTS),
    remoteResults: isReal ? [] : clone(M.REMOTE_SCAN),
    remoteHost: isReal ? '' : '192.168.100.66',
    remoteRange: '1-1024',
    remoteScanning: false,
    remoteProgress: 0,

    mappings: isReal ? [] : clone(M.MAPPINGS),
    trafficAdapter: isReal ? '' : 'eth0',
    throughputAdapter: 'all',
    quickActions: clone(M.QUICK_ACTION_DEFAULTS),
    navFavorites: readNavFavorites(),

    sessions: isReal ? [] : clone(M.TERMINAL_SESSIONS),
    savedConnections: [],
    activeSession: isReal ? '' : 'ssh-core',
    quickCommands: isReal ? [] : clone(M.QUICK_COMMANDS),
    focusTerminal: false,

    services: isReal ? [] : clone(M.SERVICES),
    selectedService: 'ping',
    serviceLogs: {},
    pingTarget: isReal ? '' : '192.168.100.1',
    pingSource: '',
    pingCount: '4',
    pingUnlimited: false,
    pingSize: '32',
    pingTimeout: '1000',
    pingInterval: '1000',
    pingResults: [],
    pingStats: null,
    tcpinging: false,
    tcpingStopping: false,
    tcpingState: null,
    tcpingTarget: isReal ? '' : '192.168.100.1',
    tcpingPort: '80',
    tcpingSource: '',
    tcpingCount: '4',
    tcpingUnlimited: false,
    tcpingTimeout: '1000',
    tcpingInterval: '1000',
    tcpingResults: [],
    tcpingStats: null,
    tcpingSeeded: false,

    sendTemplate: 'arp',
    sending: false,
    sendProgress: 0,
    sendCount: '10',
    sendInterval: '1000',
    sendPayload: 'NetDeck',
    sendVariation: { enabled: false, items: {} },
    sendRecent: isReal ? [] : clone(M.SEND_RECENT),

    settingsTab: 'appearance',
    toolsTab: 'subnet',
    calcSubnetIp: '192.168.1.10',
    calcSubnetMask: '255.255.255.0',
    calcWildIp: '192.168.1.1',
    calcWildMask: '0.0.0.255',
    calcDecimalIp: '203.0.113.14',
    calcDecimalNumber: '3405803790',
    paletteQuery: '',
    paletteIndex: 0
  };

  if (!isReal) {
    M.SERVICES.forEach(s => {
      state.serviceLogs[s.id] = clone(M.SERVICE_LOGS[s.id] || []);
    });
    const demoTraffic = state.traffic;
    const weights = { eth0: 0.82, eth1: 0.004, wlan0: 0, lo: 0.0015 };
    M.ADAPTERS.forEach(a => {
      const w = weights[a.id] || 0;
      state.trafficByAdapter[a.id] = {
        labels: demoTraffic.labels.slice(),
        rx: demoTraffic.rx.map((v, i) => Number((v * w + (a.state === 'up' && w ? (i % 3) * 0.1 : 0)).toFixed(1))),
        tx: demoTraffic.tx.map((v, i) => Number((v * w + (a.state === 'up' && w ? (i % 2) * 0.1 : 0)).toFixed(1)))
      };
    });
    /* 演示模式也要和真实引擎同一套口径：累计值按“非回环接口求和”，并给出
       rxSince/txSince，否则工作台的累计卡片永远显示 0。
       速率一律是 Mbps 数值（不是字节/秒），起算时间模拟“本次开机”，
       这样离线预览里的文案与真实引擎完全一致，不会出现单位错乱。 */
    const demoBoot = new Date(Date.now() - (3 * 3600 + 17 * 60) * 1000).toISOString();
    state.adapters.forEach(a => {
      a.rxSince = a.type === '回环' ? 0 : (Number(a.rxBytes) || 0);
      a.txSince = a.type === '回环' ? 0 : (Number(a.txBytes) || 0);
      a.sinceAt = demoBoot;
      a.counterResets = 0;
      a.rateValid = true;
      a.sampleSeconds = 1;
    });
    const demoRxMbps = Number(state.traffic.rx.at(-1)) || 0;
    const demoTxMbps = Number(state.traffic.tx.at(-1)) || 0;
    state.totals = {
      rxBytes: state.adapters.reduce((s, a) => s + (a.rxSince || 0), 0),
      txBytes: state.adapters.reduce((s, a) => s + (a.txSince || 0), 0),
      rxBps: demoRxMbps * 1e6 / 8,
      txBps: demoTxMbps * 1e6 / 8,
      rxRate: demoRxMbps,
      txRate: demoTxMbps,
      rateValid: true,
      sampleSeconds: 1,
      bootAt: demoBoot,
      sinceAt: demoBoot,
      bootSource: 'demo',
      scope: 'boot',
      clearedAdapters: 0,
      counterResets: 0,
      resetAt: demoBoot
    };
  }

  try {
    const savedCollapsedGroups = JSON.parse(readStore('ipop-lanim-collapsed-groups') || '{}');
    if (savedCollapsedGroups && typeof savedCollapsedGroups === 'object' && !Array.isArray(savedCollapsedGroups)) {
      state.lanimCollapsedGroups = savedCollapsedGroups;
    }
  } catch { }

  const originalMacs = {};
  if (!isReal) M.ADAPTERS.forEach(a => { originalMacs[a.id] = a.mac; });

  state.theme = (readStore('netdeck-theme') || readStore('ipop-theme')) === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', state.theme);
  if (state.navCollapsed) shell.classList.add('nav-collapsed');
  document.documentElement.classList.toggle('reduce-motion', !!state.reduceMotion);

  const timers = { capture: null, ping: null, batch: null, batchSave: null, tcping: null, tcpingSave: null, macScan: null, remoteScan: null, send: null, terminal: null, ops: null };
  const termHistory = [];
  let termHistoryIndex = 0;
  let confirmCallback = null;
  let paletteOpen = false;
  let paletteFiltered = [];
  let paletteCommandsList = [];
  let lastRenderedPage = null;
  let realRenderTimer = null;
  let lastTaskFlags = '';
  let engineUnsubscribe = null;
  let liveEngineAnnounced = false;

  /* ---------------- Real engine bridge ---------------- */

  function callReal(method, params, options) {
    if (!realBridge) return Promise.resolve({ ok: false, error: '真实引擎不可用（浏览器演示模式）' });
    const opts = options || {};
    return realBridge.invoke(method, params || {}).then(result => {
      if (!result || !result.ok) {
        const message = (result && result.error) || '操作未完成';
        if (!opts.silent) toast(opts.errorTitle || '操作未完成', message, 'danger');
        return result || { ok: false, error: message };
      }
      if (opts.success) toast(opts.success, opts.successText || '', 'ok');
      return result;
    }).catch(err => {
      const message = (err && err.message) ? err.message : String(err);
      if (!opts.silent) toast(opts.errorTitle || '引擎调用失败', message, 'danger');
      return { ok: false, error: message };
    });
  }

  let modePillShown = {};

  function updateModePill() {
    const el = document.getElementById('mode-pill');
    if (!el) return;
    let text = '浏览器演示';
    let tone = 'demo';
    let title = '当前为静态演示数据，未连接本地网络引擎。请使用 Windows 桌面版运行真实功能。';
    if (isReal) {
      const engine = state.engine || {};
      if (!state.realBooted && (engine.status === 'connecting' || engine.status === 'starting')) {
        text = state.cachedSnapshotAt ? '正在刷新本机数据' : '正在连接引擎';
        tone = 'pending';
        title = state.cachedSnapshotAt
          ? '已显示上次真实快照（' + new Date(state.cachedSnapshotAt).toLocaleString() + '），正在读取本机最新状态…'
          : '正在读取本机网络接口与系统状态…';
      } else if (engine.error || engine.status === 'offline') {
        text = '引擎离线'; tone = 'bad';
        title = engine.error || '系统桥接不可用';
      } else {
        const admin = !!(state.system && state.system.admin);
        text = '真实引擎 · ' + (admin ? '管理员' : '受限');
        tone = admin ? 'ok' : 'limited';
        const sys = state.system || {};
        title = [
          sys.hostname ? sys.hostname : '',
          sys.os || '',
          state.about && state.about.npcap ? 'Npcap 已安装' : 'Npcap 未检测到',
          admin ? '已提升权限' : '未提升权限，系统写操作不可用'
        ].filter(Boolean).join(' · ');
      }
    }
    /* 状态胶囊挂在遥测重绘里（最快 90ms 一次），文案绝大多数时候没变；
       每次重写 innerHTML 会把同一个点与文字反复拆建，这里比对后才写。 */
    if (modePillShown.text !== text || modePillShown.tone !== tone || modePillShown.title !== title) {
      modePillShown = { tone, text, title };
      el.className = 'mode-pill mode-' + tone;
      el.innerHTML = '<span class="dot"></span>' + esc(text);
      el.title = title;
    }
    const userName = document.querySelector('.user-name');
    const userRole = document.querySelector('.user-role');
    if (userName && isReal) {
      const name = (state.system && state.system.user) || '本地用户';
      if (userName.textContent !== name) userName.textContent = name;
    }
    if (userRole && isReal) {
      const role = state.system && state.system.admin ? 'Administrator' : 'Restricted';
      if (userRole.textContent !== role) userRole.textContent = role;
    }
  }

  function ensureAdapterSelections() {
    const list = adapterList();
    if (!list.length) return;
    const ids = list.map(a => a.id);
    const preferred = state.settings && state.settings.defaultAdapter;
    /* 选默认网卡的次序：已连接 · 非回环 · 有真实 IPv4 · 有网关 · 物理网卡优先。
       本机接口顺序不固定（回环常在首位），因此按质量打分而不是取第一个。 */
    const isUsableIp = ip => !!ip && ip !== '—' && !/^127\./.test(ip) && !/^169\.254\./.test(ip);
    const score = a => {
      const loop = a.type === '回环' || a.id === 'lo' || /^Loopback/i.test(String(a.name || ''));
      if (loop) return -100;
      let s = 0;
      if (a.state === 'up') s += 40;
      if (isUsableIp(a.ip)) s += 30;
      if (a.gateway && a.gateway !== '—') s += 20;
      if (a.type === '虚拟' || /^veth|docker|br-|^tun|^tap|^wg/i.test(String(a.id || ''))) s -= 15;
      if (a.type === '以太网' || a.type === '无线') s += 10;
      return s;
    };
    const best = list.slice().sort((x, y) => score(y) - score(x))[0];
    const pick = () => (preferred && ids.includes(preferred))
      ? preferred
      : (best && score(best) > 0 ? best.id : list[0].id);
    if (!ids.includes(state.adapter)) state.adapter = pick();
    if (!ids.includes(state.bindAdapter)) {
      const previous = state.bindAdapter;
      state.bindAdapter = state.adapter;
      if (!previous) syncBindFieldsFromAdapter();
    }
    syncBindConfigFromAdapter(false);
    if (!ids.includes(state.macAdapter)) state.macAdapter = state.adapter;
    if (isReal && !state.scanStart) syncScanFieldsFromAdapter();
    if (!ids.includes(state.trafficAdapter)) state.trafficAdapter = state.adapter;
    if (state.throughputAdapter !== 'all' && !ids.includes(state.throughputAdapter)) state.throughputAdapter = 'all';
    /* 发送默认网卡：上次成功发送用过的网卡优先，其次当前网卡；回环永远不作为发送候选。
       优先选已连接网卡，只有全部未连接时才回落到未连接网卡（仍不允许回环）。 */
    const candidates = list.filter(a => !SENDCORE.isSendCandidate || SENDCORE.isSendCandidate(a));
    const sendable = candidates.filter(a => !SENDCORE.isSendableAdapter || SENDCORE.isSendableAdapter(a));
    const sendIds = (sendable.length ? sendable : candidates).map(a => a.id);
    const lastSend = state.settings && state.settings.lastSendAdapter;
    if (!sendIds.includes(state.sendAdapter)) {
      state.sendAdapter = lastSend && sendIds.includes(lastSend) ? lastSend : (sendIds.includes(state.adapter) ? state.adapter : sendIds[0]);
    }
    /* “全部接口”是合法的捕获选择，不能当成失效网卡 ID 重置成默认网卡。 */
    const current = state.captureIface === 'all' || list.find(a => a.id === state.captureIface);
    if (!current) state.captureIface = state.adapter;
    const defaultId = state.settings && state.settings.defaultAdapter;
    state.defaultAdapter = defaultId && ids.includes(defaultId) ? defaultId : state.adapter;
  }

  function ipNumber(parts) {
    return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
  }
  function ipText(value) {
    const n = Number(value) >>> 0;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  /* 从当前网卡地址推断可绑定范围：网络号 +1 起，最多 40 个；扫描则最多
     256 个。仅用于预填，用户仍可任意修改。 */
  function subnetRange(adapter, span) {
    const ip = parseIP(adapter.ip);
    const mask = parseIP(adapter.mask);
    if (!ip || !mask) return null;
    const network = (ipNumber(ip) & ipNumber(mask)) >>> 0;
    const broadcast = (network | ((~ipNumber(mask)) >>> 0)) >>> 0;
    if (broadcast <= network + 1) return null;
    const first = network + 1;
    const last = Math.min(broadcast - 1, first + Math.max(1, span) - 1);
    return { start: ipText(first), end: ipText(last), count: last - first + 1 };
  }
  function syncBindFieldsFromAdapter() {
    const adapter = activeAdapter(state.bindAdapter);
    state.bindIp = adapter.ip && adapter.ip !== '—' ? adapter.ip : '';
    state.bindMask = '255.255.255.0';
    const range = subnetRange(adapter, 40);
    state.bindStart = range ? range.start : state.bindIp;
    state.bindEnd = range ? range.end : state.bindIp;
    state.bindStep = '1';
  }
  function syncBindConfigFromAdapter(force) {
    const adapter = activeAdapter(state.bindAdapter);
    const id = adapter.id || '';
    if (!force && state.bindConfigAdapter === id) return;
    state.bindConfigAdapter = id;
    state.bindDraft = [];
    state.bindGatewayIp = '';
    state.bindGatewayMetric = '25';
    state.bindGateway6Ip = '';
    state.bindGateway6Metric = '1024';
    if (!id) {
      state.bindPrimaryIp = '';
      state.bindPrimaryMask = '255.255.255.0';
      state.bindDnsAuto = true;
      state.bindDnsServers = [''];
      state.bindWinsPrimary = '';
      state.bindWinsSecondary = '';
      state.bindMetric = '';
      state.bindNetbios = '0';
      state.bindSuffix = '';
      return;
    }
    state.bindPrimaryIp = adapter.ip && adapter.ip !== '—' ? adapter.ip : '';
    state.bindPrimaryMask = '255.255.255.0';
    const servers = Array.isArray(adapter.dnsServers) && adapter.dnsServers.length
      ? adapter.dnsServers.slice(0, 8)
      : String(adapter.dns || '').split(/[,\s]+/).filter(value => parseIP(value));
    state.bindDnsAuto = adapter.dnsAuto == null ? servers.length === 0 : Boolean(adapter.dnsAuto);
    state.bindDnsServers = servers.length ? servers : [''];
    const wins = Array.isArray(adapter.winsServers) ? adapter.winsServers : [];
    state.bindWinsPrimary = wins[0] || '';
    state.bindWinsSecondary = wins[1] || '';
    state.bindMetric = adapter.metric ? String(adapter.metric) : '';
    state.bindNetbios = String(adapter.netbiosValue == null ? 0 : adapter.netbiosValue);
    state.bindSuffix = adapter.dnsSuffix || '';
  }
  function syncScanFieldsFromAdapter(adapter) {
    const target = adapter || activeAdapter(state.macAdapter);
    const range = subnetRange(target, 256);
    state.scanStart = range ? range.start : (target.ip && target.ip !== '—' ? target.ip : '');
    state.scanEnd = range ? range.end : state.scanStart;
  }
  function updateBindRangeNote() {
    const note = document.getElementById('bind-range-note');
    if (!note) return;
    const first = parseIP(state.bindStart);
    const last = parseIP(state.bindEnd);
    const raw = parseInt(state.bindStep, 10);
    const step = Number.isFinite(raw) ? Math.max(1, Math.min(255, raw)) : 1;
    const valid = !!first && !!last && ipNumber(last) >= ipNumber(first);
    const count = valid ? Math.floor((ipNumber(last) - ipNumber(first)) / step) + 1 : 0;
    const invalid = !valid || count > 256;
    note.classList.toggle('warn-note', invalid);
    const text = note.querySelector('span');
    if (text) {
      text.textContent = valid
        ? '将按步长 ' + step + ' 生成 ' + count + ' 个地址' + (count > 256 ? '，超过单次 256 个上限' : '') + '。已存在的地址会自动跳过。'
        : '请填写有效的起始与终止地址，终止地址不能小于起始地址。';
    }
    const button = document.querySelector('[data-action="bind-generate"]');
    if (button) {
      button.disabled = invalid;
      Array.from(button.childNodes).forEach(node => {
        if (node.nodeType === 3) button.removeChild(node);
      });
      button.appendChild(document.createTextNode(valid ? '加入 ' + count + ' 个地址' : '加入待应用列表'));
    }
  }

  /* 草稿输入框在输入过程中不整页重绘（否则会丢焦点），但“应用地址变更”
     必须跟着草稿里有效地址数即时启用/禁用，口径与 pages.js 的渲染一致。 */
  function updateBindApplyButton() {
    const button = document.querySelector('[data-action="bind-apply"]');
    if (!button) return;
    const count = state.bindDraft.filter(item => String(item.ip || '').trim()).length;
    button.disabled = !count;
    button.innerHTML = icon('check') + '应用地址变更' + (count ? ' · ' + count + ' 项' : '');
  }

  function applyRealSnapshot(snap, full) {
    if (!snap || typeof snap !== 'object') return;
    if (snap.engine) state.engine = snap.engine;
    if (snap.capabilities) state.capabilities = snap.capabilities;
    if (snap.system) state.system = snap.system;
    if (snap.about) state.about = snap.about;
    if (Array.isArray(snap.adapters)) state.adapters = snap.adapters;
    if (Array.isArray(snap.bindings)) state.bindings = snap.bindings;
    if (Array.isArray(snap.routes)) state.routes = snap.routes;
    if (Array.isArray(snap.neighbors)) state.neighbors = snap.neighbors;
    if (Array.isArray(snap.ports)) state.localPorts = snap.ports;
    if (snap.settings && typeof snap.settings === 'object') state.settings = Object.assign({}, state.settings, snap.settings);
    if (isReal && state.settings && Array.isArray(state.settings.quickCommands)) {
      /* 真实模式下即使设置里没有配置，也必须清空演示命令，不能让内置示例混进终端。 */
      state.quickCommands = state.settings.quickCommands;
    }
    if (isReal && state.settings) state.quickActions = normalizeQuickActions(state.settings.quickActions);
    if (Array.isArray(snap.savedConnections)) state.savedConnections = snap.savedConnections;
    if (Array.isArray(snap.knownHosts)) state.knownHosts = snap.knownHosts;
    ensureAdapterSelections();
    if (Array.isArray(snap.counterRows) && (snap.counterRows.length || full)) state.counters = snap.counterRows;
    if (Array.isArray(snap.protocolStats)) state.protocolStats = snap.protocolStats;
    if (snap.protoTraffic && typeof snap.protoTraffic === 'object') state.protoTraffic = snap.protoTraffic;
    if (snap.traffic && typeof snap.traffic === 'object') state.traffic = snap.traffic;
    if (snap.trafficByAdapter && typeof snap.trafficByAdapter === 'object') state.trafficByAdapter = snap.trafficByAdapter;
    if (snap.totals) state.totals = snap.totals;
    if (Array.isArray(snap.services)) state.services = snap.services;
    if (snap.serviceLogs && typeof snap.serviceLogs === 'object') state.serviceLogs = snap.serviceLogs;
    if (snap.serviceSummary) state.serviceSummary = snap.serviceSummary;
    if (Array.isArray(snap.mappings)) state.mappings = snap.mappings;
    if (Array.isArray(snap.sessions)) {
      state.sessions = snap.sessions.map(session => mergeSession(session)).filter(Boolean);
      if (!state.sessions.some(s => s.id === state.activeSession)) state.activeSession = state.sessions[0] ? state.sessions[0].id : '';
    }
    if (snap.capture) applyCaptureState(snap.capture);
    if (snap.send) applySendState(snap.send, true);
    if (Array.isArray(snap.sendRecent)) state.sendRecent = snap.sendRecent;
    if (Array.isArray(snap.macResults)) state.macResults = snap.macResults;
    if (snap.macScan) applyMacScan(snap.macScan);
    if (snap.scan) applyScan(snap.scan);
    if (Array.isArray(snap.pingResults)) state.pingResults = snap.pingResults;
    if (snap.pingState) {
      state.pingState = snap.pingState;
      state.pinging = !!snap.pingState.running;
      state.pingStopping = !!snap.pingState.stopping;
      if (snap.pingState.stats) state.pingStats = snap.pingState.stats;
      if (snap.pingState.running && typeof snap.pingState.count === 'number') {
        /* 必须双向同步：一次不限次数探测结束后引擎里仍留着 count=0，只置 true
           会让“探测次数”输入框永久灰掉，用户改回 4 也发不出去。 */
        state.pingUnlimited = snap.pingState.count === 0;
      }
      if (typeof snap.pingState.source === 'string' && !isEditing('ping-source')) state.pingSource = snap.pingState.source;
    }
    if (snap.batchPing && typeof snap.batchPing === 'object') {
      const rows = mergeBatchRows(snap.batchPing.rows, state.batchPing && state.batchPing.rows);
      state.batchPing = Object.assign({}, snap.batchPing, { rows });
    }
    if (!state.batchSeeded && Array.isArray(snap.services)) {
      const cfg = snap.services.find(x => x.id === 'batchping');
      if (cfg && cfg.config) {
        if (typeof cfg.config.targets === 'string') state.batchTargets = cfg.config.targets;
        if (typeof cfg.config.source === 'string') state.batchSource = cfg.config.source;
        if (Number(cfg.config.count) === 0) state.batchUnlimited = true;
        else if (cfg.config.count) { state.batchUnlimited = false; state.batchCount = String(cfg.config.count); }
        if (cfg.config.size) state.batchSize = String(cfg.config.size);
        if (cfg.config.timeout) state.batchTimeout = String(cfg.config.timeout);
        if (cfg.config.interval) state.batchInterval = String(cfg.config.interval);
        if (cfg.config.workers) state.batchWorkers = String(cfg.config.workers);
        if (Array.isArray(cfg.config.disabled)) state.batchDisabled = cfg.config.disabled.map(String);
      }
      state.batchSeeded = true;
    }
    if (snap.tcping) applyTcpingState(snap.tcping);
    if (!state.tcpingSeeded && Array.isArray(snap.services)) {
      const cfg = snap.services.find(x => x.id === 'tcping');
      if (cfg && cfg.config) {
        if (typeof cfg.config.target === 'string' && cfg.config.target) state.tcpingTarget = cfg.config.target;
        if (typeof cfg.config.source === 'string') state.tcpingSource = cfg.config.source;
        if (cfg.config.targetPort) state.tcpingPort = String(cfg.config.targetPort);
        if (Number(cfg.config.count) === 0) state.tcpingUnlimited = true;
        else if (cfg.config.count) { state.tcpingUnlimited = false; state.tcpingCount = String(cfg.config.count); }
        if (cfg.config.timeout) state.tcpingTimeout = String(cfg.config.timeout);
        if (cfg.config.interval) state.tcpingInterval = String(cfg.config.interval);
      }
      state.tcpingSeeded = true;
    }
    if (Array.isArray(snap.activity)) state.activity = snap.activity;
    state.cachedSnapshotAt = snap.cached ? Number(snap.snapshotAt) || Date.now() : 0;
    if (full) state.realBooted = true;
    updateModePill();
    /* 任务按钮的“开始/停止”形态是直接写进 DOM 的：快照把 running 翻成 false 时，
       遥测只重绘 overview/stats/traffic，服务页的探测工具条会继续显示“停止探测”，
       等于界面在谎报任务状态。任务标志发生变化就把当前页排进重绘。 */
    const flags = taskFlags();
    if (flags !== lastTaskFlags) {
      lastTaskFlags = flags;
      scheduleRealRender([state.page]);
    }
  }

  function taskFlags() {
    return [
      state.pinging, state.pingStopping, state.sending, state.capture,
      state.macScanning, state.remoteScanning,
      state.tcpinging, state.tcpingStopping,
      state.batchPing && state.batchPing.running
    ].map(x => (x ? '1' : '0')).join('');
  }

  function applyTelemetry(t) {
    if (!t || typeof t !== 'object') return;
    if (Array.isArray(t.adapters)) state.adapters = t.adapters;
    if (t.totals) state.totals = t.totals;
    if (Array.isArray(t.counterRows)) state.counters = t.counterRows;
    if (Array.isArray(t.protocolStats)) state.protocolStats = t.protocolStats;
    if (t.protoTraffic) state.protoTraffic = t.protoTraffic;
    if (t.traffic) state.traffic = t.traffic;
    if (t.trafficByAdapter) state.trafficByAdapter = t.trafficByAdapter;
    if (t.system) state.system = t.system;
    if (t.engine) state.engine = t.engine;
    if (t.capabilities) state.capabilities = t.capabilities;
    ensureAdapterSelections();
    updateSidebar();
    updateModePill();
    scheduleRealRender(['overview', 'stats', 'traffic']);
  }

  /* 清空缓冲区后，旧的分析快照与跟随流都已失去依据，必须一并丢弃，
     否则界面会出现“0 个报文”却仍展示上一次统计的自相矛盾状态。 */
  function resetCaptureAnalysis() {
    if (!state.captureUI) return;
    state.captureUI.analysis = null;
    state.captureUI.stream = null;
    state.captureUI.object = null;
    state.captureUI.error = '';
  }

  /* 清空缓冲区后，旧的分析快照不再对应任何报文，必须一并撤下，
     否则面板会同时显示“报文 0”和上一次的匹配统计。 */
  function applyCaptureState(capture) {
    if (!capture || typeof capture !== 'object') return;
    state.captureMeta = capture;
    state.capture = !!capture.active;
    if (typeof capture.filter === 'string') state.captureBpf = capture.filter;
    if (capture.adapter && capture.adapter.id && adapterList().some(a => a.id === capture.adapter.id)) state.captureIface = capture.adapter.id;
    if (Array.isArray(capture.packets)) state.capturePackets = capture.packets.slice(-1000);
    updateCaptureBadge();
  }

  /* 用户正在输入框里编辑时，不要用引擎回执覆盖 state。
     探测期间 ping.state 推得很密（每回一个包就发一次），刚敲的两个字符会被
     上一轮的目标/源地址原样打回去，表现为“输入框吞字/跳回旧值”。 */
  function isEditing(role) {
    const el = document.activeElement;
    if (!el || !view || !view.contains(el)) return false;
    if (el.dataset.role !== role) return false;
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA';
  }

  /* ping.state events and the ping.clear reply share one shape. */
  function applyPingState(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.pingResults)) {
      state.pingResults = data.pingResults;
      if (!data.pingResults.length) state.probePage.ping = 1;
    }
    /* 引擎回执不能盖掉正在输入的草稿：探测期间 ping.state 推得很密，
       刚敲的两个字符会被上一轮的目标/源地址打回去。 */
    if (data.target && !isEditing('ping-target')) state.pingTarget = data.target;
    if (typeof data.source === 'string' && !isEditing('ping-source')) state.pingSource = data.source;
    if (data.stats) state.pingStats = data.stats;
    state.pinging = !!data.running;
    state.pingStopping = !!data.stopping;
    state.pingState = data;
  }

  /* tcping.state events, the tcping.start reply and tcping.clear share one shape. */
  function applyTcpingState(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.tcpingResults)) {
      state.tcpingResults = data.tcpingResults;
      if (!data.tcpingResults.length) state.probePage.tcping = 1;
    }
    if (data.target && !isEditing('tcping-target')) state.tcpingTarget = data.target;
    if (data.port && !isEditing('tcping-port')) state.tcpingPort = String(data.port);
    if (typeof data.source === 'string' && !isEditing('tcping-source')) state.tcpingSource = data.source;
    if (data.stats) state.tcpingStats = data.stats;
    if (data.running && typeof data.count === 'number') state.tcpingUnlimited = data.count === 0;
    state.tcpinging = !!data.running;
    state.tcpingStopping = !!data.stopping;
    state.tcpingState = data;
  }

  function applySendState(send, replaceHistory) {
    if (!send || typeof send !== 'object') return;
    const previous = state.sending;
    state.sendMeta = Object.assign({}, state.sendMeta || {}, send);
    if (send.variation && typeof send.variation === 'object') {
      const variation = variationStateFrom(send.variation);
      if (!Object.keys(variation.items).length) variation.enabled = false;
      state.sendVariation = variation;
    }
    if (send.status) {
      state.sending = send.active === true || send.status === 'sending' || send.status === 'starting';
      state.sendStatus = send.status;
    }
    if (Number.isFinite(Number(send.sent))) state.sendProgress = Number(send.sent);
    if (send.template) state.sendTemplate = String(send.template).toLowerCase();
    /* 任务状态里的 adapter 是“当前/上次发送”用的网卡，不代表用户此刻在表单里
       的选择。空闲时回写会让刚切换的网卡在下次快照刷新时被悄悄改回去。 */
    const runningAdapter = SENDCORE.adoptSendAdapter ? SENDCORE.adoptSendAdapter(send, state.sending) : '';
    if (runningAdapter) state.sendAdapter = runningAdapter;
    if ((state.sending || replaceHistory) && send.count) state.sendCount = String(send.count);
    if ((state.sending || replaceHistory) && send.interval) state.sendInterval = String(send.interval);
    if (send.history && (replaceHistory || !state.sendRecent.length)) state.sendRecent = send.history;
    if (send.error && !state.sending) state.sendError = send.error;
    /* 任务结束的这一绘必须保留光标：用户常在发送中改字段，整页重建会把输入框
       换成新节点，光标与未提交的选区一起丢失。 */
    if (previous && !state.sending && state.page === 'send') render({ preserveFocus: true, patch: true });
  }

  function applyMacScan(scan) {
    if (!scan || typeof scan !== 'object') return;
    const wasActive = state.macScanning;
    state.macScan = scan;
    state.macScanning = !!scan.active;
    state.macScanProgress = Number(scan.progress) || 0;
    state.macScanError = scan.error || '';
    state.macHosts = Number(scan.hosts) || 0;
    state.macHostError = scan.hostError || '';
    if (scan.strategy) state.scanStrategy = scan.strategy;
    if (scan.start) state.scanStart = scan.start;
    if (scan.end) state.scanEnd = scan.end;
    if (wasActive && !scan.active && state.page === 'mac') {
      if (scan.error) toast('扫描失败', scan.error, 'danger');
      else if (state.macResults.length) toast('网段扫描完成', '发现 ' + state.macResults.length + ' 台响应主机 · 解析到 ' + state.macHosts + ' 个主机名。' + (state.macHostError ? ' ' + state.macHostError : ''), state.macHostError ? 'warn' : 'ok');
      else toast('网段扫描完成', '范围内没有主机响应。请确认已选择正确的网卡与扫描策略。', 'warn');
      render();
    }
  }

  function applyScan(scan) {
    if (!scan || typeof scan !== 'object') return;
    const wasActive = state.remoteScanning;
    state.scan = scan;
    state.remoteScanning = !!scan.active;
    state.remoteProgress = Number(scan.progress) || 0;
    if (scan.host) state.remoteHost = scan.host;
    if (scan.range) state.remoteRange = scan.range;
    state.remoteResults = (scan.results || []).map(row => ({
      port: row.port,
      proto: row.proto || 'TCP',
      service: row.service || 'unknown',
      state: row.state || (row.open ? '开放' : '关闭'),
      latency: row.latency || '—',
      open: !!row.open
    }));
    if (wasActive && !scan.active) {
      if (scan.error) toast('端口扫描失败', scan.error, 'danger');
      /* 结果表里“关闭”的行同样保留，直接拿 length 当开放数会把扫到的每个端口
         都报成开放的（列表页与卡片都只数 state==='开放'）。 */
      else toast('远程扫描完成', '发现 ' + state.remoteResults.filter(r => r.open || r.state === '开放').length + ' 个开放端口。', 'ok');
      if (state.page === 'ports') render();
    }
  }

  function mergeSession(remote) {
    if (!remote || !remote.id) return null;
    let session = state.sessions.find(s => s.id === remote.id);
    if (!session) {
      session = Object.assign({ lines: [], prompt: '' }, remote);
      if (!Array.isArray(session.lines)) session.lines = [];
      if (typeof session.prompt !== 'string') session.prompt = '';
      state.sessions.push(session);
      if (!state.activeSession) state.activeSession = session.id;
    } else {
      const next = Object.assign({}, remote);
      if (!Array.isArray(next.lines)) delete next.lines;
      if (typeof next.prompt !== 'string') delete next.prompt;
      Object.assign(session, next);
    }
    return session;
  }

  /* 指针按住期间不做实时绘制。持续发包、抓包这类高频状态推送会在 mousedown 与
     mouseup 之间换掉按钮节点，浏览器因此根本不会派发 click——用户看到的就是
     “启动按钮一直闪，点停止没反应”。按住超过 2.5 秒（长按/拖拽）后恢复刷新，
     松手时再补一次，确保被推迟的数据最终仍然上屏。 */
  let livePointerHeld = false;
  let livePointerHeldAt = 0;

  function liveRenderBlocked() {
    return livePointerHeld && Date.now() - livePointerHeldAt < 2500;
  }

  function releaseLiveRenderHold() {
    if (!livePointerHeld) return;
    livePointerHeld = false;
    scheduleRealRender([]);
  }

  function scheduleRealRender(pages) {
    if (Array.isArray(pages) && pages.length && pages.indexOf(state.page) === -1) return;
    if (document.hidden) return;
    if (realRenderTimer) return;
    realRenderTimer = setTimeout(() => {
      realRenderTimer = null;
      if (document.hidden) return;
      if (liveRenderBlocked()) { scheduleRealRender([]); return; }
      if (!document.querySelector('.overlay, .drawer-overlay, .palette-overlay')) render({ preserveFocus: true, patch: true, live: true });
    }, 90);
  }

  function formatByteCount(value) {
    const n = Number(value) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function durationText(startedAt) {
    const total = Math.max(0, Math.floor((Date.now() - (Number(startedAt) || Date.now())) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function updateTerminalCounters(session) {
    const s = session || currentSession();
    if (!s) return;
    const rx = document.getElementById('term-rx');
    const tx = document.getElementById('term-tx');
    const dur = document.getElementById('term-duration');
    if (rx) rx.textContent = formatByteCount(s.rxBytes);
    if (tx) tx.textContent = formatByteCount(s.txBytes);
    if (dur) dur.textContent = durationText(s.startedAt);
  }

  function syncTerminalTimer() {
    const active = state.page === 'terminal';
    if (active && !timers.terminal) {
      timers.terminal = setInterval(() => updateTerminalCounters(), 1000);
    } else if (!active && timers.terminal) {
      clearInterval(timers.terminal);
      timers.terminal = null;
    }
  }

  /* 事件页的“3 分钟前”“静默剩余 20 分钟”是相对时间，没有引擎推送时也要自己走字。
     输入框有焦点或弹层打开时跳过这一拍，避免打断正在筛选的手。 */
  function syncOpsTimer() {
    const active = state.page === 'events';
    if (!active) {
      if (timers.ops) { clearInterval(timers.ops); timers.ops = null; }
      return;
    }
    if (timers.ops) return;
    timers.ops = setInterval(() => {
      if (document.hidden) return;
      const tag = document.activeElement ? document.activeElement.tagName : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (document.querySelector('.overlay, .drawer-overlay, .palette-overlay')) return;
      render({ preserveFocus: true, patch: true, live: true });
    }, 30000);
    if (timers.ops.unref) timers.ops.unref();
  }

  function appendTerminalLine(payload) {
    if (!payload || !payload.sessionId || !payload.line) return;
    const session = state.sessions.find(s => s.id === payload.sessionId);
    if (!session) return;
    session.lines.push(payload.line);
    if (payload.rxBytes != null) session.rxBytes = payload.rxBytes;
    if (payload.txBytes != null) session.txBytes = payload.txBytes;
    if (session.lines.length > 600) session.lines = session.lines.slice(-600);
    if (state.page === 'terminal' && state.activeSession === payload.sessionId) {
      const screen = document.getElementById('term-screen');
      if (screen) {
        const html = Pages.terminalLines({ lines: [payload.line] });
        const live = document.getElementById('term-live');
        if (live) live.insertAdjacentHTML('beforebegin', html);
        else screen.insertAdjacentHTML('beforeend', html);
        screen.scrollTop = screen.scrollHeight;
      }
      updateTerminalCounters(session);
    }
  }

  /* The live input line at the bottom of the screen mirrors what the user is
     typing, so the console feels like MobaXterm rather than a form field. */
  function updateTerminalLive() {
    const live = document.getElementById('term-live');
    if (!live) return;
    const text = String(state.termDraft || '');
    const body = live.querySelector('.t-live-text');
    const session = currentSession();
    const prompt = live.querySelector('.t-prompt');
    const screen = document.getElementById('term-screen');
    const input = document.getElementById('term-input');
    const screenFocused = !!(screen && document.activeElement === screen);
    const inputFocused = !!(input && document.activeElement === input);
    if (prompt && session) prompt.textContent = session.prompt || '>';
    if (body) body.textContent = text;
    /* 输入栏聚焦时文字由输入框自身显示；会话区聚焦时在屏内显示提示行与光标。 */
    live.hidden = inputFocused || (!text && !screenFocused);
    if (screen && (text || screenFocused)) screen.scrollTop = screen.scrollHeight;
  }

  function focusTermInput() {
    const input = document.getElementById('term-input');
    if (!input) return;
    try { input.focus({ preventScroll: true }); } catch { input.focus(); }
  }

  function focusTermScreen() {
    const screen = document.getElementById('term-screen');
    if (!screen) return;
    try { screen.focus({ preventScroll: true }); } catch { screen.focus(); }
    updateTerminalLive();
  }

  function setTermDraft(value) {
    const next = String(value == null ? '' : value);
    state.termDraft = next;
    const input = document.getElementById('term-input');
    if (input && input.value !== next) input.value = next;
    updateTerminalLive();
  }

  function stepTermHistory(direction) {
    if (direction < 0) {
      if (termHistoryIndex <= 0) return;
      termHistoryIndex -= 1;
    } else if (termHistoryIndex < termHistory.length - 1) {
      termHistoryIndex += 1;
    } else {
      termHistoryIndex = termHistory.length;
      setTermDraft('');
      return;
    }
    setTermDraft(termHistory[termHistoryIndex] || '');
  }

  /* Direct typing in the session pane: the focused screen owns the same draft
     as the input bar, so both surfaces stay in sync. */
  function handleTerminalScreenKey(e) {
    const screen = document.getElementById('term-screen');
    if (!screen || !(e.target === screen || screen.contains(e.target))) return false;
    const session = currentSession();
    if (!session) return false;
    const key = e.key;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && key.toLowerCase() === 'c') {
      /* 有选中文本时交给浏览器复制。 */
      if (window.getSelection().toString()) return false;
      e.preventDefault();
      if (session.status === 'connected') {
        if (isReal) callReal('terminal.write', { id: session.id, data: '\u0003' }, { errorTitle: '中断信号发送失败' });
        setTermDraft('');
      }
      return true;
    }
    if (mod && !e.altKey && key.toLowerCase() === 'l') {
      e.preventDefault();
      session.lines = [{ c: 't-prompt', t: session.prompt }];
      render({ preserveFocus: true });
      focusTermScreen();
      return true;
    }
    if (mod) return false;
    if (key === 'Enter') {
      e.preventDefault();
      const value = String(state.termDraft || '');
      setTermDraft('');
      runTerminalCommand(value);
      if (document.getElementById('term-screen')) focusTermScreen();
      return true;
    }
    if (key === 'Backspace') {
      e.preventDefault();
      const text = String(state.termDraft || '');
      setTermDraft(text ? text.slice(0, -1) : '');
      return true;
    }
    if (key === 'ArrowUp') {
      e.preventDefault();
      stepTermHistory(-1);
      return true;
    }
    if (key === 'ArrowDown') {
      e.preventDefault();
      stepTermHistory(1);
      return true;
    }
    if (key.length === 1) {
      e.preventDefault();
      setTermDraft(String(state.termDraft || '') + key);
      return true;
    }
    return false;
  }

  function sendBitsText(value) {
    const n = Number(value) || 0;
    if (n < 1000) return n + ' bps';
    if (n < 1e6) return (n / 1000).toFixed(1) + ' Kbps';
    if (n < 1e9) return (n / 1e6).toFixed(1) + ' Mbps';
    return (n / 1e9).toFixed(2) + ' Gbps';
  }

  function updateSendProgressDom() {
    if (state.page !== 'send') return;
    const meta = state.sendMeta || {};
    const sentValue = Number(meta.sent);
    const done = Number.isFinite(sentValue) && sentValue > 0 ? sentValue : (Number(state.sendProgress) || 0);
    const total = Number(meta.count) || Number(state.sendCount) || 1;
    const bar = document.querySelector('[data-progress="send"] span');
    if (bar) bar.style.width = Math.min(100, Math.round(done / Math.max(1, total) * 100)) + '%';
    const sent = document.getElementById('send-sent');
    if (sent) sent.textContent = String(done);
    const label = document.getElementById('send-progress-label');
    if (label) label.textContent = done + ' / ' + total;
    const live = document.getElementById('send-failed');
    if (live) {
      const errors = Number(meta.failed) || 0;
      live.textContent = String(errors);
      live.style.color = errors ? 'var(--amber)' : 'var(--green)';
    }
    const pps = document.getElementById('send-pps');
    if (pps) pps.textContent = Number(meta.pps) ? meta.pps + ' pkt/s' : '—';
    const bw = document.getElementById('send-bw');
    if (bw) bw.textContent = Number(meta.bandwidth) ? sendBitsText(meta.bandwidth) : '—';
    const elapsed = document.getElementById('send-elapsed');
    if (elapsed) {
      const seconds = Number(meta.elapsedMs) ? Number(meta.elapsedMs) / 1000 : 0;
      const bytes = Number(meta.bytesSent) || 0;
      elapsed.innerHTML = seconds
        ? esc(seconds.toFixed(1) + ' s') + (bytes ? ' <span class="xs muted">' + esc(bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : (bytes / 1024).toFixed(1) + ' KB') + '</span>' : '')
        : '—';
    }
  }

  function updateCaptureCountersDom() {
    if (state.page !== 'capture') return;
    const count = document.getElementById('capture-count');
    if (count) count.textContent = state.capturePackets.length;
    const visible = document.getElementById('capture-visible');
    if (visible) visible.textContent = Pages._filteredPackets(state).length;
    const stateLabel = document.getElementById('capture-state-label');
    if (stateLabel) stateLabel.innerHTML = state.capture
      ? '<span class="capture-live">捕获中</span>'
      : '<span class="badge"><span class="dot"></span>' + esc(state.captureMeta && state.captureMeta.status === 'loaded' ? '已载入文件' : state.captureMeta && state.captureMeta.status === 'error' ? '错误' : '已停止') + '</span>';
  }

  function appendCapturePackets(batch) {
    if (!Array.isArray(batch) || !batch.length) return;
    state.capturePackets = state.capturePackets.concat(batch).slice(-1000);
    updateCaptureBadge();
    updateCaptureCountersDom();
    if (state.page !== 'capture') return;
    const tbody = document.getElementById('capture-rows');
    if (!tbody) return;
    const rows = batch.filter(p => Pages._packetMatches(p, state.captureFilter));
    if (!rows.length) return;
    const wrap = tbody.closest('.table-wrap');
    const atBottom = !wrap || wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 40;
    if (tbody.querySelector('.empty')) tbody.innerHTML = '';
    tbody.insertAdjacentHTML('beforeend', Pages.captureRows({ capture: true, capturePackets: rows, captureFilter: '' }));
    while (tbody.children.length > 1000) tbody.firstElementChild.remove();
    if (atBottom && wrap) wrap.scrollTop = wrap.scrollHeight;
  }

  /* 首次连接 SSH 主机时由用户确认指纹；拒绝即断开，不做静默 TOFU。 */
  function openHostKeyPrompt(data) {
    const id = String(data.sessionId || '');
    const fp = String(data.fingerprint || '');
    if (!id || !fp) return;
    const target = bracketHost(data.host || '') + ':' + String(data.port || 22);
    openModal({
      title: '确认 SSH 主机密钥',
      sub: '首次连接 ' + target,
      narrow: true,
      body: '<div class="stack" style="gap:12px">' +
        '<div class="mini-note" style="border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') + '<span>这台主机尚未被记录。请通过带外方式核对下方指纹，确认无误后再继续。</span></div>' +
        '<div class="info-list">' +
          '<div class="info-row"><span class="k">主机</span><span class="v mono">' + esc(target) + '</span></div>' +
          '<div class="info-row"><span class="k">指纹</span><span class="v mono" style="word-break:break-all">' + esc(fp) + '</span></div>' +
        '</div>' +
        '<div class="help-text">接受后指纹会保存在本机 known_hosts 记录中；之后若密钥变化，连接将被自动阻止且不再提供继续选项。</div>' +
      '</div>',
      footer: '<button class="btn" data-action="hostkey-reject" data-id="' + esc(id) + '">拒绝连接</button>' +
        '<button class="btn primary" data-action="hostkey-accept" data-id="' + esc(id) + '">指纹正确，信任并继续</button>',
      onClose: () => {
        /* 点关闭/背景等同于拒绝：不能让一次未确认的连接继续握手。 */
        if (state.hostKeyPromptId !== id) return;
        state.hostKeyPromptId = '';
        callReal('terminal.hostDecision', { id, accept: false }, { silent: true });
      }
    });
    state.hostKeyPromptId = id;
  }

  function decideHostKey(id, accept) {
    const current = state.hostKeyPromptId;
    state.hostKeyPromptId = '';
    if (current === id) closeModal();
    callReal('terminal.hostDecision', { id, accept: !!accept }, { errorTitle: accept ? '主机密钥确认失败' : '取消连接失败' }).then(result => {
      if (!result.ok) return;
      if (accept) toast('已信任主机密钥', '后续连接将按该指纹校验，密钥变化会自动阻止。', 'ok');
      else toast('已取消连接', '主机密钥未记录。', 'warn');
    });
  }

  function handleRealEvent(event) {
    if (!event || typeof event !== 'object') return;
    const type = event.type;
    const data = event.data || {};
    switch (type) {
      case 'snapshot':
        applyRealSnapshot(data, true);
        scheduleRealRender(['overview', 'ip-binding', 'routes', 'mac', 'traffic', 'ports', 'capture', 'portmap']);
        announceLiveEngine();
        break;
      case 'telemetry':
        applyTelemetry(data);
        break;
      case 'engine.state':
        if (data.engine) state.engine = data.engine;
        if (state.engine.error) toast('系统桥接中断', state.engine.error, 'danger');
        updateModePill();
        break;
      case 'capture.state':
        if (data.capture) {
          applyCaptureState(data.capture);
          if (state.page === 'capture') render({ preserveFocus: true });
          else if (state.page === 'overview') scheduleRealRender(['overview']);
          updateCaptureCountersDom();
        }
        break;
      case 'capture.packets':
        appendCapturePackets(data.packets || []);
        break;
      case 'capture.log':
        if (data.level === 'error' && data.text) toast('抓包引擎', data.text, 'danger');
        break;
      case 'services.state':
        if (Array.isArray(data.services)) state.services = data.services;
        if (data.summary) state.serviceSummary = data.summary;
        /* 走合并 + 打补丁的实时通道：整页 innerHTML 重建会让按钮频闪并吞掉点击。 */
        scheduleRealRender(['services', 'overview']);
        break;
      case 'service.log': {
        const id = data.serviceId;
        if (!id) break;
        if (!state.serviceLogs[id]) state.serviceLogs[id] = [];
        state.serviceLogs[id].push({ time: data.time || hhmmss(), level: data.level || 'info', text: data.text || '' });
        if (state.serviceLogs[id].length > 200) state.serviceLogs[id].splice(0, state.serviceLogs[id].length - 200);
        if (state.page === 'services' && state.selectedService === id) {
          const box = document.getElementById('service-log');
          if (box) {
            if (box.querySelector('.muted')) box.innerHTML = '';
            box.insertAdjacentHTML('beforeend', '<div><span class="log-time">' + esc(data.time || hhmmss()) + '</span><span class="log-' + esc(data.level || 'info') + '">' + esc(data.text || '') + '</span></div>');
            box.scrollTop = box.scrollHeight;
          }
        }
        break;
      }
      case 'mapping.state':
        if (Array.isArray(data.mappings)) state.mappings = data.mappings;
        if (state.page === 'portmap') scheduleRealRender(['portmap']);
        break;
      case 'mapping.log':
        if (data.level === 'error' && data.text) toast('端口映射', data.text, 'danger');
        break;
      case 'terminal.state':
        if (data.session) {
          mergeSession(data.session);
          if (state.page === 'terminal') scheduleRealRender(['terminal']);
        }
        break;
      case 'terminal.hostkey':
        openHostKeyPrompt(data || {});
        break;
      case 'terminal.line':
        appendTerminalLine(data);
        break;
      case 'terminal.log':
        break;
      case 'terminal.saved':
        if (Array.isArray(data.savedConnections)) {
          state.savedConnections = data.savedConnections;
          if (state.page === 'terminal') scheduleRealRender(['terminal']);
        }
        break;
      case 'send.state':
        applySendState(data.send || {}, true);
        if (state.page === 'send') {
          updateSendProgressDom();
          if (!state.sending) render({ preserveFocus: true });
        }
        break;
      case 'send.progress':
        applySendState(data.send || {});
        updateSendProgressDom();
        break;
      case 'send.log':
        if (data.level === 'error' && data.text) toast('报文发送', data.text, 'danger');
        break;
      case 'scan.state':
        applyScan(data.scan);
        if (state.page === 'ports') scheduleRealRender(['ports']);
        break;
      case 'scan.progress':
      case 'scan.open':
        if (data.scan) applyScan(data.scan);
        if (state.page === 'ports') scheduleRealRender(['ports']);
        break;
      case 'mac.state':
        if (Array.isArray(data.macResults)) state.macResults = data.macResults;
        if (data.macScan) applyMacScan(data.macScan);
        if (state.page === 'mac') scheduleRealRender(['mac']);
        break;
      case 'mac.progress':
        if (data.macScan) { applyMacScan(data.macScan); if (state.page === 'mac') scheduleRealRender(['mac']); }
        break;
      case 'ping.state': {
        const wasRunning = state.pinging;
        applyPingState(data);
        if (state.page === 'services' && state.selectedService === 'ping') scheduleRealRender(['services']);
        if (wasRunning && !data.running) {
          const sent = Number(data.sent) || 0;
          const received = Number(data.received) || 0;
          const loss = sent ? Math.round((sent - received) / sent * 1000) / 10 : 0;
          if (data.error) {
            toast('探测失败', data.error, 'danger');
          } else {
            toast(data.stopped ? '探测已停止' : '探测完成',
              sent ? '发送 ' + sent + ' · 接收 ' + received + ' · 丢包 ' + loss + '%' : '尚未发送任何报文',
              received ? 'ok' : 'warn');
          }
        }
        break;
      }
      case 'tcping.state': {
        const wasRunning = state.tcpinging;
        applyTcpingState(data);
        if (state.page === 'services' && state.selectedService === 'tcping') scheduleRealRender(['services']);
        if (wasRunning && !data.running) {
          const sent = Number(data.sent) || 0;
          const received = Number(data.received) || 0;
          const loss = sent ? Math.round((sent - received) / sent * 1000) / 10 : 0;
          if (data.error) toast('端口探测失败', data.error, 'danger');
          else {
            toast(data.stopped ? '端口探测已停止' : '端口探测完成',
              sent ? '探测 ' + sent + ' · 握手成功 ' + received + ' · 失败率 ' + loss + '%' : '尚未发起任何握手',
              received ? 'ok' : 'warn');
          }
        }
        break;
      }
      case 'batch.row': {
        if (!data.row || data.row.idx == null) break;
        if (!state.batchPing) state.batchPing = { rows: [] };
        const rows = Array.isArray(state.batchPing.rows) ? state.batchPing.rows.slice() : [];
        rows[data.row.idx] = data.row;
        state.batchPing = Object.assign({}, state.batchPing, data.batch || {}, { rows });
        updateBatchRowDom(data.row);
        break;
      }
      case 'batch.state': {
        const batch = data.batch || {};
        const rows = Array.isArray(batch.rows) ? batch.rows : (state.batchPing && state.batchPing.rows) || [];
        state.batchPing = Object.assign({}, state.batchPing || {}, batch, { rows });
        if (state.page === 'services' && state.selectedService === 'batchping') scheduleRealRender(['services']);
        break;
      }
      case 'batch.done': {
        const batch = data.batch || {};
        const rows = Array.isArray(batch.rows) ? batch.rows : [];
        state.batchPing = Object.assign({}, state.batchPing || {}, batch, { rows });
        if (state.page === 'services' && state.selectedService === 'batchping') scheduleRealRender(['services']);
        if (rows.length) {
          const okHosts = rows.filter(r => r.received > 0).length;
          toast(batch.stopped ? '批量探测已停止' : '批量探测完成',
            rows.length + ' 台目标 · ' + okHosts + ' 台有响应 · 发送 ' + (batch.sent || 0) + ' 次',
            okHosts ? 'ok' : 'warn');
        }
        break;
      }
      case 'ports.state':
        if (Array.isArray(data.ports)) state.localPorts = data.ports;
        if (state.page === 'ports') scheduleRealRender(['ports']);
        break;
      case 'activity.changed':
        if (Array.isArray(data.activity)) state.activity = data.activity;
        if (state.page === 'overview') scheduleRealRender(['overview']);
        break;
      case 'settings.state':
        if (data.settings) state.settings = Object.assign({}, state.settings, data.settings);
        if (state.settings && Array.isArray(state.settings.quickCommands)) state.quickCommands = state.settings.quickCommands;
        if (state.settings) state.quickActions = normalizeQuickActions(state.settings.quickActions);
        ensureAdapterSelections();
        if (state.page === 'settings' || state.page === 'terminal' || state.page === 'overview') scheduleRealRender([state.page]);
        break;
      case 'ops.event':
        upsertOpsEvent(data.event || data);
        break;
      case 'ops.session':
        if (state.page === 'sessions') refreshOpsLists();
        break;
      case 'storage.changed':
        if (data && Array.isArray(data.items)) state.localData = data;
        if (state.page === 'settings') scheduleRealRender(['settings']);
        break;
      case 'lanim.state':
        mergeLanimSnapshot(data);
        if (state.page === 'lanim') {
          scheduleRealRender(['lanim']);
          requestAnimationFrame(scrollLanimToBottom);
        }
        break;
      case 'lanim.contact':
        refreshLanimState();
        break;
      case 'lanim.message': {
        if (data.groupId) break;
        /* 传输结果是本机写的会话记录，不是对端发来的消息：file-complete 已经弹过提示，
           这里再 noteLanimIncoming 会出现“收到 1 条新消息”说我自己刚传完的文件。 */
        if (data.direction === 'incoming' && data.msgType !== 'system' && data.msgType !== 'transfer') {
          noteLanimIncoming(data);
          const incomingContact = lanimMessageKey(data);
          if (!document.hidden && document.hasFocus() && state.page === 'lanim' && state.lanimSelected === incomingContact) {
            acknowledgeLanimAttention({ kind: 'message', contactIP: data.contactIP || data.from_ip,
              contactFingerprint: data.deviceId || data.contactFingerprint || '', messageId: data.id });
          }
        }
        const messageContact = lanimMessageKey(data);
        if (state.lanimSelected === messageContact) {
          refreshLanimMessages(state.lanimSelected);
        } else if (state.page === 'lanim') {
          refreshLanimState();
        }
        if (data.msgType === 'system' && state.page !== 'lanim') {
          toast('局域网通讯', data.content || '收到系统通知', 'info');
        }
        break;
      }
      case 'lanim.group-message': {
        if (data.direction === 'incoming') {
          noteLanimIncoming(Object.assign({}, data, {
            msgType: data.msgType || 'text',
            groupId: data.groupId,
            groupName: data.groupName || '讨论组'
          }));
          if (!document.hidden && document.hasFocus() && state.page === 'lanim' && state.lanimSelectedGroup === data.groupId) {
            acknowledgeLanimAttention({ kind: 'group-message', groupId: data.groupId, messageId: data.id });
          }
        }
        if (state.page === 'lanim' && state.lanimSelectedGroup === data.groupId) {
          refreshLanimGroupMessages(data.groupId, false, true);
        } else {
          refreshLanimState();
        }
        break;
      }
      case 'lanim.groups-changed': {
        if (!state.lanim) state.lanim = {};
        if (!Array.isArray(state.lanim.groups)) state.lanim.groups = [];
        if (data.action === 'remove') {
          state.lanim.groups = state.lanim.groups.filter(group => group.id !== data.groupId);
          if (state.lanimSelectedGroup === data.groupId) state.lanimSelectedGroup = '';
        } else if (data.group) {
          const index = state.lanim.groups.findIndex(group => group.id === data.group.id);
          if (index >= 0) state.lanim.groups[index] = data.group;
          else state.lanim.groups.push(data.group);
        }
        renderNav();
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        break;
      }
      case 'lanim.endpoints-changed':
        if (!state.lanim) state.lanim = {};
        if (Array.isArray(data.endpoints)) state.lanim.endpoints = data.endpoints;
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        updateLanimEndpointModal();
        break;
      case 'lanim.clipboard-state':
        if (!state.lanim) state.lanim = {};
        state.lanim.clipboard = data || { enabled: false, pending: [] };
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        updateLanimClipboardModal();
        break;
      case 'lanim.clipboard-request':
        if (data && data.id) {
          if (!state.lanim) state.lanim = {};
          if (!state.lanim.clipboard) state.lanim.clipboard = { enabled: true, pending: [] };
          const pending = Array.isArray(state.lanim.clipboard.pending) ? state.lanim.clipboard.pending : [];
          if (!pending.some(item => item.id === data.id)) pending.unshift(data);
          state.lanim.clipboard.pending = pending.slice(0, 16);
          toast('收到剪贴板请求', (data.from_user || data.from_ip || '未知设备') + ' 请求写入 ' + (data.length || 0) + ' 个字符，需你确认', 'info');
          renderNav();
          if (state.page === 'lanim') scheduleRealRender(['lanim']);
          updateLanimClipboardModal();
        }
        break;
      case 'lanim.messagesChanged': {
        const contactKey = data.contactFingerprint || data.deviceId || data.contactIP || '';
        if (!contactKey) {
          window.lanIM_messages = [];
          window.lanIM_messagesFor = state.lanimSelected || '';
        }
        if (state.page === 'lanim' && state.lanimSelected && (!contactKey || contactKey === state.lanimSelected)) {
          refreshLanimMessages(state.lanimSelected, false, true);
        }
        break;
      }
      case 'lanim.file-request':
        noteLanimIncoming(Object.assign({}, data, { msgType: 'file' }));
        handleFileRequest(data);
        if (!document.hidden && document.hasFocus()) {
          acknowledgeLanimAttention({ kind: 'file', transferId: data.transferId });
        }
        break;
      case 'lanim.transfer-state':
        upsertLanimTransfer(data);
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        break;
      case 'lanim.file-progress':
        handleFileProgress(data);
        break;
      case 'lanim.file-complete':
        handleFileComplete(data);
        break;
      case 'lanim.file-error':
        handleFileError(data);
        break;
      case 'lanim.file-rejected':
        toast('文件被拒绝', '对方拒绝了文件传输请求', 'warn');
        refreshLanimState();
        break;
      case 'lanim.config':
        if (!state.lanim) state.lanim = {};
        Object.assign(state.lanim, data);
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        break;
      case 'lanim.notice':
        if (data && data.text) toast('局域网通讯', data.text, 'warn');
        break;
      case 'lanim.security':
        if (data && data.kind) {
          const reason = {
            'plaintext-rejected': '收到未签名或旧协议消息，已拒绝',
            'replay': '检测到重放消息，已丢弃',
            'bad-identity': '设备身份或公钥无效，已丢弃',
            'bad-signature': '设备签名验证失败，已丢弃',
            'bad-source': '报文声明地址与连接来源不一致，已丢弃',
            'stale-packet': '消息时间戳超出窗口，已丢弃'
          }[data.kind] || '安全校验未通过';
          toast('局域网通讯安全事件', reason + (data.ip ? '（' + data.ip + '）' : ''), 'warn');
          break;
        }
        if (!state.lanim) state.lanim = {};
        state.lanim.securityFingerprint = (data && data.fingerprint) || '';
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        break;
      case 'lanim.scan':
        if (!state.lanim) state.lanim = {};
        state.lanim.scan = data || {};
        if (data && !data.running && data.startedAt) {
          if (data.cancelled) {
            toast('扫描已停止', '已扫描 ' + (data.done || 0) + '/' + (data.total || 0) + ' 个地址', 'warn');
          } else {
            toast('扫描完成', '共 ' + (data.total || 0) + ' 个地址 · 发现 ' + (data.found || 0) + ' 台设备', data.found ? 'ok' : 'info');
          }
        }
        if (state.page === 'lanim') scheduleRealRender(['lanim']);
        updateScanModal();
        break;
      case 'speedtest.state':
        applySpeedtestState(data);
        break;
      case 'speedtest.config':
        if (!state.speedtest) state.speedtest = {};
        state.speedtest.config = Object.assign({}, state.speedtest.config || {}, data || {});
        break;
      case 'speedtest.tick':
        applySpeedtestTick(data);
        break;
      case 'speedtest.done':
        applySpeedtestDone(data);
        break;
      case 'speedtest.peer-report':
        applySpeedtestPeerReport(data);
        break;
      default:
        break;
    }
    if (/^(scan|mac|services|mapping|terminal|capture|send|ping|batch)\./.test(String(type || ''))) updateModePill();
  }

  function announceLiveEngine() {
    if (liveEngineAnnounced) return;
    const engine = state.engine || {};
    if (engine.status === 'offline' || engine.error) return;
    liveEngineAnnounced = true;
    const admin = !!(state.system && state.system.admin);
    toast('真实引擎已连接',
      (state.system && state.system.os ? state.system.os + ' · ' : '') + (admin ? '管理员权限' : '受限权限，写操作需要管理员身份'),
      admin ? 'ok' : 'warn');
  }

  async function bootRealEngine() {
    if (!realBridge) {
      document.documentElement.classList.add('demo-mode');
      updateModePill();
      return;
    }
    document.documentElement.classList.add('real-mode');
    state.engine.status = 'connecting';
    updateModePill();
    if (typeof realBridge.onEvent === 'function') {
      engineUnsubscribe = realBridge.onEvent(handleRealEvent);
    }
    const result = await callReal('bootstrap', {}, { silent: true, errorTitle: '真实引擎启动失败' });
    if (!result.ok) {
      state.engine = { status: 'offline', error: result.error || '无法连接本地引擎', real: true };
      state.realBooted = true;
      updateModePill();
      render({ resetScroll: true });
      toast('真实引擎不可用', result.error || '无法连接本地引擎', 'danger');
      return;
    }
    const cached = !!result.data.cached;
    applyRealSnapshot(result.data, !cached);
    if (['events', 'sessions'].includes(state.page)) refreshOpsLists({ render: false });
    const engine = state.engine || {};
    render({ resetScroll: true });
    if (engine.error || engine.status === 'offline') {
      toast('系统桥接不可用', engine.error || '未能读取本机网络接口', 'danger');
    } else if (cached) {
      /* 上次真实快照已显示；后台刷新完成后 announceLiveEngine() 会提示一次。 */
      updateModePill();
    } else {
      announceLiveEngine();
      if (state.adapters.length && !state.sendAdapter) state.sendAdapter = state.adapter;
    }
  }

  function realAvailable(kind) {
    if (!isReal) return true;
    const caps = state.capabilities || {};
    if (kind === 'mutation') return !!caps.mutations;
    if (kind === 'capture') return !!caps.capture;
    if (kind === 'send') return !!caps.send;
    return true;
  }

  function explainUnavailable(kind) {
    if (kind === 'capture') return '实时抓包需要 Windows 桌面版、Npcap 与管理权限。可使用“打开抓包文件”离线分析。';
    if (kind === 'send') return '报文发送需要 Windows 桌面版与 Npcap，发送前请以管理员身份运行。';
    if (kind === 'mutation') return '系统地址与路由写入需要 Windows 桌面版并以管理员身份运行。';
    return '当前环境不支持该操作。';
  }

  /* Re-read the engine snapshot after a mutation so the UI shows the system's
     actual state rather than what we asked for. */
  function refreshReal(options) {
    const opts = options || {};
    return callReal('snapshot', {}, { silent: true }).then(result => {
      if (result.ok) applyRealSnapshot(result.data, false);
      if (opts.render !== false) render({ preserveFocus: true });
      return result;
    });
  }

  function requireReal(kind) {
    if (!isReal) return true;
    if (realAvailable(kind)) return true;
    toast('操作需要更高权限', explainUnavailable(kind), 'warn');
    return false;
  }

  /* ---------------- P0 operations ---------------- */

  function opsEventRuleRows(rules) {
    const source = rules && typeof rules === 'object' && !Array.isArray(rules) ? rules : {};
    return Object.keys(source).map(id => ({ id, name: id, enabled: source[id] && source[id].enabled !== false,
      threshold: source[id] && source[id].threshold, severity: source[id] && source[id].severity, condition: source[id] && source[id].condition,
      cooldownMs: source[id] && source[id].cooldownMs, silenceMs: source[id] && source[id].silenceMs }));
  }

  function upsertOpsEvent(event) {
    if (!mergeOpsEvent(event)) return;
    renderNav();
    if (state.page === 'events') render({ preserveFocus: true, patch: true });
  }

  /* 只合并数据、不触发绘制：批量操作要等整批结束再刷新一次界面。 */
  function mergeOpsEvent(event) {
    if (!event || !event.id) return false;
    const rows = Array.isArray(state.opsEvents) ? state.opsEvents.slice() : [];
    const index = rows.findIndex(item => item.id === event.id);
    if (index >= 0) rows[index] = { ...rows[index], ...event };
    else rows.unshift(event);
    state.opsEvents = rows;
    return true;
  }

  let opsAckRunning = false;
  /* 批量确认按当前筛选结果逐条下发：引擎对同一事件幂等更新，中途失败也只影响剩余几条。 */
  async function ackAllOpsEvents(rows) {
    if (opsAckRunning) return;
    opsAckRunning = true;
    let done = 0;
    let failed = 0;
    try {
      for (const event of rows) {
        const result = await callReal('event.ack', { id: event.id }, { silent: true });
        if (result.ok) {
          done += 1;
          mergeOpsEvent(result.data || { id: event.id, ackAt: new Date().toISOString(), status: 'acknowledged' });
        } else failed += 1;
      }
    } finally {
      opsAckRunning = false;
    }
    renderNav();
    if (state.page === 'events') render({ preserveFocus: true, patch: true });
    if (done && !failed) toast('已确认 ' + done + ' 条事件', '确认只停止重复提醒，事件仍保持未解决。', 'ok');
    else if (done) toast('部分事件确认失败', '已确认 ' + done + ' 条，' + failed + ' 条未成功。', 'warn');
    else toast('批量确认失败', '引擎拒绝了全部请求，请刷新后重试。', 'error');
  }

  function resetOpsEventFilters(nextFilter) {
    state.opsEventFilter = nextFilter || 'all';
    state.opsEventQuery = '';
    state.opsEventRange = 'all';
    state.opsEventSource = 'all';
    state.opsEventTarget = '';
    state.listPage.events = 1;
    render({ preserveFocus: true, patch: true });
  }

  function focusOpsEvent(id, expand) {
    if (!id) return;
    state.opsEventFilter = 'all';
    state.opsEventQuery = '';
    state.opsEventRange = 'all';
    state.opsEventSource = 'all';
    state.opsEventTarget = '';
    state.listPage.events = 1;
    /* 记录可能在第 2 页之后：先清筛选，再把该事件所在的页码定位过去。 */
    const rows = Pages._ops && Pages._ops.filterEvents ? Pages._ops.filterEvents(state).rows : [];
    const index = rows.findIndex(item => String(item && item.id) === String(id));
    const size = Pages.listWindow(state, 'events', Math.max(1, rows.length), 20).size;
    if (index >= 0) state.listPage.events = Math.floor(index / size) + 1;
    if (expand) {
      state.opsEventExpanded = { ...state.opsEventExpanded };
      state.opsEventExpanded[id] = true;
    }
    render({ preserveFocus: true, patch: true });
  }

  function openOpsRulesModal() {
    const cards = state.opsEventRules.map(function (rule) {
      const id = esc(rule.id);
      const select = (field, value, options) => '<select class="select" id="ops-rule-' + id + '-' + field + '" data-rule-id="' + id + '" data-rule-field="' + field + '">' +
        options.map(option => '<option value="' + option[0] + '"' + (String(value) === option[0] ? ' selected' : '') + '>' + option[1] + '</option>').join('') + '</select>';
      return '<section class="rule-editor"><div class="row-between wrap"><div><h4 class="fieldset-title">' + id + '</h4><div class="help-text">仅影响该类事件的识别与提醒频率</div></div>' +
        '<label class="switch"><input type="checkbox" data-rule-id="' + id + '" data-rule-field="enabled"' + (rule.enabled === false ? '' : ' checked') + '><span>启用规则</span></label></div>' +
        '<div class="form-grid g3">' +
        '<div class="field"><label class="label" for="ops-rule-' + id + '-threshold">触发阈值（次）</label><input class="input" type="number" min="1" max="9999" id="ops-rule-' + id + '-threshold" data-rule-id="' + id + '" data-rule-field="threshold" value="' + esc(rule.threshold || 1) + '"></div>' +
        '<div class="field"><label class="label" for="ops-rule-' + id + '-severity">事件级别</label>' + select('severity', rule.severity || 'warning', [['info', '提示'], ['warning', '警告'], ['critical', '严重']]) + '</div>' +
        '<div class="field"><label class="label" for="ops-rule-' + id + '-condition">触发条件</label>' + select('condition', rule.condition || 'failure', [['failure', '失败 / 不可用'], ['degraded', '性能下降 / 状态异常'], ['warning', '警告及以上'], ['always', '始终触发']]) + '</div>' +
        '<div class="field"><label class="label" for="ops-rule-' + id + '-cooldown">冷却时间（秒）</label><input class="input" type="number" min="0" max="86400" id="ops-rule-' + id + '-cooldown" data-rule-id="' + id + '" data-rule-field="cooldownMs" value="' + esc(Math.round(Number(rule.cooldownMs == null ? 60000 : rule.cooldownMs) / 1000)) + '"></div>' +
        '<div class="field"><label class="label" for="ops-rule-' + id + '-silence">触发后静默（秒）</label><input class="input" type="number" min="0" max="86400" id="ops-rule-' + id + '-silence" data-rule-id="' + id + '" data-rule-field="silenceMs" value="' + esc(Math.round(Number(rule.silenceMs || 0) / 1000)) + '"></div>' +
        '</div></section>';
    }).join('');
    openModal({ title: '事件规则', sub: '逐条设置阈值、级别与提醒频率；停用后不再产生该类事件', narrow: false,
      body: '<div class="stack">' + (cards || '<div class="empty"><div class="empty-title">暂无规则</div><div class="empty-text">当前工作区没有事件规则配置。</div></div>') + '</div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="ops-event-save-rules">保存全部规则</button>' });
  }

  let opsSessionRequestSeq = 0;
  let opsDiagnosisPortRequest = 0;
  let opsDiagnosisPortRevision = 0;
  const opsDiagnosisPortPending = new Set();
  async function refreshOpsLists(options) {
    if (!isReal || !state.realBooted) return;
    const opts = options || {};
    const selectionRequest = opsSessionRequestSeq;
    const selectedId = state.opsActiveSessionId;
    const diagnosisPortRevision = opsDiagnosisPortRevision;
    const diagnosisPortPending = opsDiagnosisPortPending.has(selectedId);
    state.opsLoading = true;
    try {
      const results = await Promise.all([
        callReal('event.list', { limit: 1000 }, { silent: true }),
        callReal('session.list', { limit: 500 }, { silent: true }),
        callReal('event.rules', {}, { silent: true })
      ]);
      if (results[0].ok && Array.isArray(results[0].data)) {
        state.opsEvents = results[0].data;
        state.opsLastCheckedAt = new Date().toISOString();
      }
      if (results[2].ok) state.opsEventRules = opsEventRuleRows(results[2].data);
      if (results[1].ok && Array.isArray(results[1].data) && selectionRequest === opsSessionRequestSeq) {
        state.opsSessions = results[1].data;
        const active = state.opsSessions.find(item => item.id === selectedId) || (!selectedId && state.opsSessions[0]);
        state.opsActiveSessionId = active ? active.id : '';
        const activeId = state.opsActiveSessionId;
        if (activeId) {
          const detail = await callReal('session.get', { id: activeId }, { silent: true });
          if (selectionRequest === opsSessionRequestSeq && detail.ok && detail.data) {
            state.opsSessions = state.opsSessions.map(item => item.id === activeId ? { ...item, ...detail.data } : item);
            if (diagnosisPortRevision === opsDiagnosisPortRevision && !diagnosisPortPending && !opsDiagnosisPortPending.has(activeId)) syncOpsDiagnosis(detail.data);
          }
        }
      }
      renderNav();
      if (opts.render !== false && ['events', 'sessions'].includes(state.page)) render({ preserveFocus: true, patch: true });
    } finally {
      state.opsLoading = false;
    }
  }

  function selectedOpsSession() {
    return (state.opsSessions || []).find(item => item.id === state.opsActiveSessionId) || (state.opsSessions || [])[0] || null;
  }

  function syncOpsDiagnosis(session) {
    if (!session || !session.id) return;
    const changed = state.opsDiagnosis.sessionId !== session.id;
    state.opsDiagnosis.sessionId = session.id;
    state.opsDiagnosis.port = String(session.diagnosisPort || 443);
    if (changed) {
      state.opsDiagnosis.running = false;
      state.opsDiagnosis.report = null;
      state.opsDiagnosis.error = '';
    }
  }

  async function openOpsSession(id) {
    if (!id) return;
    const request = ++opsSessionRequestSeq;
    const result = await callReal('session.get', { id }, { errorTitle: '无法打开排障会话' });
    if (request !== opsSessionRequestSeq || !result.ok || !result.data) return;
    state.opsActiveSessionId = id;
    state.opsNotes = result.data.notes || '';
    syncOpsDiagnosis(result.data);
    resetOpsTargetEditor();
    resetOpsSourceEditor();
    state.opsSessions = (state.opsSessions || []).map(item => item.id === id ? { ...item, ...result.data } : item);
    if (state.page === 'sessions') render({ preserveFocus: true });
  }

  function resetOpsTargetEditor() {
    state.opsEditingSessionTarget = false;
    state.opsTargetDraft = '';
  }

  function resetOpsSourceEditor() {
    state.opsEditingSessionSource = false;
    state.opsSourceDraft = { sourceIp: '', adapterId: '' };
  }

  function applyOpsAdapterSelection(draft, adapterId) {
    draft.adapterId = String(adapterId || '');
    if (!draft.adapterId) draft.sourceIp = '';
    else {
      const adapter = Pages._ops.findAdapter(state, draft.adapterId);
      const sourceIp = String(draft.sourceIp || '').trim();
      const known = adapter && Pages._ops.adapterSources(adapter).some(row => String(row.ip).toLowerCase() === sourceIp.toLowerCase());
      if (!known) draft.sourceIp = Pages._ops.preferredSource(adapter, draft.target || '');
    }
    return Pages._ops.normalizeSourceDraft(state, draft);
  }

  function validateOpsSourceDraft(draft) {
    const adapterId = String(draft.adapterId || '').trim();
    const sourceIp = String(draft.sourceIp || '').trim();
    if (!adapterId) return sourceIp ? '诊断源 IP 无法匹配当前网卡，请选择对应网卡或改为自动。' : '';
    const adapter = Pages._ops.findAdapter(state, adapterId);
    if (!adapter) return '所选网卡当前不可用，请重新选择或恢复自动。';
    const sources = Pages._ops.adapterSources(adapter);
    if (!sources.length) return '所选网卡没有可用源地址，请改选其他网卡或恢复自动。';
    if (!sourceIp) return '请选择该网卡的诊断源 IP，或恢复自动选路。';
    if (!sources.some(row => String(row.ip).toLowerCase() === sourceIp.toLowerCase())) return '诊断源 IP 不属于所选网卡，请重新选择。';
    return '';
  }

  function refreshOpsSourceControls(prefix) {
    if (prefix === 'ops-session-') {
      const body = document.querySelector('.modal .modal-body');
      if (!body) return;
      body.innerHTML = Pages._ops.sessionFormHtml(state.opsSessionDraft, { eventTitle: state.opsSessionEventTitle || '', adapters: state.adapters });
      requestAnimationFrame(() => document.querySelector('[data-role="ops-session-source-ip"]')?.focus());
      return;
    }
    if (state.page === 'sessions') render({ preserveFocus: true, patch: true });
    requestAnimationFrame(() => document.querySelector('[data-role="ops-source-source-ip"]')?.focus());
  }

  function openOpsSessionCreateModal(prefill) {
    const input = prefill || {};
    state.opsSessionDraft = Pages._ops.normalizeSourceDraft(state, {
      title: String(input.title || ''), target: String(input.target || ''),
      sourceIp: String(input.sourceIp || ''), adapterId: String(input.adapterId || '')
    });
    state.opsSessionEventId = String(input.eventId || '');
    state.opsSessionEventTitle = String(input.eventTitle || '');
    openModal({
      title: '新建排障会话',
      sub: '先明确排障目标，再选择网卡与诊断源 IP，最后执行只读诊断',
      narrow: false,
      body: Pages._ops.sessionFormHtml(state.opsSessionDraft, { eventTitle: state.opsSessionEventTitle, adapters: state.adapters }),
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="ops-session-create">创建会话</button>'
    });
  }

  async function attachOpsEventToSession(eventId, sessionId) {
    const event = (state.opsEvents || []).find(item => item.id === eventId);
    if (!event) return false;
    const attached = await callReal('session.attach', {
      id: sessionId,
      evidence: {
        kind: 'event', ref: eventId,
        summary: [event.title || event.name || event.type || '事件', event.summary || event.message || '',
          event.target || event.sourceAddr || event.host || event.ip ? '目标：' + String(event.target || event.sourceAddr || event.host || event.ip) : '',
          '来源：' + String(event.source || event.type || '—')].filter(Boolean).join(' · '),
        metrics: { occurrences: Number(event.count || event.occurrences || event.occurrenceCount) || 1 }
      }
    }, { errorTitle: '关联事件证据失败' });
    if (attached.ok) {
      const linked = await callReal('event.linkSession', { id: eventId, sessionId }, { silent: true });
      if (linked.ok && linked.data) upsertOpsEvent(linked.data);
    }
    return attached.ok;
  }

  function openOpsSessionFromEvent(eventId) {
    const event = (state.opsEvents || []).find(item => item.id === eventId);
    if (!event) { toast('事件不存在', '请刷新事件列表后重试。', 'warn'); return; }
    const target = String(event.target || event.host || event.ip || '').trim();
    openOpsSessionCreateModal({
      eventId,
      eventTitle: event.title || event.name || event.type || '未命名事件',
      title: '排障：' + String(event.title || event.name || event.type || target || '未命名事件'),
      target,
      sourceIp: event.sourceAddr || event.sourceIp || event.sourceIpAddress || '',
      adapterId: event.adapterId || ''
    });
  }

  async function createOpsSession() {
    const draft = state.opsSessionDraft || {};
    const target = String(draft.target || '').trim();
    if (!target) { toast('缺少排障目标', '请先填写 IP、域名或主机名。', 'warn'); return; }
    const normalized = Pages._ops.normalizeSourceDraft(state, draft);
    const sourceError = validateOpsSourceDraft(normalized);
    if (sourceError) { toast('诊断源无效', sourceError, 'warn'); return; }
    const eventId = state.opsSessionEventId || '';
    const payload = { ...normalized, target, title: String(draft.title || '').trim() || '排障：' + target };
    const result = await callReal('session.create', payload, { errorTitle: '创建排障会话失败' });
    if (!result.ok || !result.data) return;
    const sessionId = result.data.id;
    opsSessionRequestSeq += 1;
    state.opsActiveSessionId = sessionId;
    state.opsNotes = result.data.notes || '';
    state.opsSessionDraft = { title: '', target: '', sourceIp: '', adapterId: '' };
    state.opsSessionEventId = '';
    state.opsSessionEventTitle = '';
    resetOpsTargetEditor();
    resetOpsSourceEditor();
    closeModal();
    navigate('sessions');
    await refreshOpsLists();
    await openOpsSession(sessionId);
    const attached = eventId ? await attachOpsEventToSession(eventId, sessionId) : false;
    if (eventId && attached) await openOpsSession(sessionId);
    toast(eventId ? (attached ? '已创建排障会话并关联事件' : '会话已创建，但事件证据关联失败') : '排障会话已创建',
      result.data.title, eventId && !attached ? 'warn' : 'ok');
  }

  function editOpsSessionTarget(id) {
    const session = (state.opsSessions || []).find(item => item.id === id);
    if (!session) return;
    state.opsTargetDraft = String(session.target || session.host || '').trim();
    state.opsEditingSessionTarget = true;
    if (state.page === 'sessions') render({ preserveFocus: true });
  }

  async function saveOpsSessionTarget(id) {
    const target = String(state.opsTargetDraft || '').trim();
    if (!target) { toast('缺少排障目标', '请先填写 IP、域名或主机名。', 'warn'); return; }
    const result = await callReal('session.update', { id, patch: { target } }, { errorTitle: '保存排障目标失败' });
    if (!result.ok) return;
    resetOpsTargetEditor();
    await openOpsSession(id);
    toast('排障目标已保存', target, 'ok');
  }

  function editOpsSessionSource(id) {
    const session = (state.opsSessions || []).find(item => item.id === id);
    if (!session) return;
    state.opsSourceDraft = Pages._ops.normalizeSourceDraft(state, session);
    state.opsEditingSessionSource = true;
    if (state.page === 'sessions') render({ preserveFocus: true, patch: true });
  }

  async function saveOpsSessionSource(id) {
    const draft = Pages._ops.normalizeSourceDraft(state, state.opsSourceDraft);
    const sourceError = validateOpsSourceDraft(draft);
    if (sourceError) { toast('诊断源无效', sourceError, 'warn'); return; }
    const result = await callReal('session.update', { id, patch: { sourceIp: draft.sourceIp, adapterId: draft.adapterId } }, { errorTitle: '保存诊断源失败' });
    if (!result.ok) return;
    resetOpsSourceEditor();
    await openOpsSession(id);
    toast('诊断源已保存', draft.sourceIp ? draft.sourceIp : '按目标自动选路', 'ok');
  }

  function updateOpsDiagnosisPort(value) {
    const session = selectedOpsSession();
    if (!session) return;
    state.opsDiagnosis.sessionId = session.id;
    state.opsDiagnosis.port = String(value);
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const previous = session.diagnosisPort || 443;
    session.diagnosisPort = String(port);
    opsDiagnosisPortRevision += 1;
    opsDiagnosisPortPending.add(session.id);
    const request = ++opsDiagnosisPortRequest;
    callReal('session.update', { id: session.id, patch: { diagnosisPort: port } }, { errorTitle: '保存 TCPing 端口失败' }).then(result => {
      if (request !== opsDiagnosisPortRequest) return;
      opsDiagnosisPortPending.delete(session.id);
      const current = (state.opsSessions || []).find(item => item.id === session.id);
      if (result.ok) {
        if (current) current.diagnosisPort = String(port);
        if (state.opsActiveSessionId === session.id) state.opsDiagnosis.port = String(port);
        return;
      }
      if (current) current.diagnosisPort = String(previous);
      if (state.opsActiveSessionId === session.id) {
        state.opsDiagnosis.port = String(previous);
        if (state.page === 'sessions') render({ preserveFocus: true });
      }
    });
  }

  async function runOpsDiagnosis(id) {
    const session = (state.opsSessions || []).find(item => item.id === id);
    const port = Number(state.opsDiagnosis.port);
    if (!session || !String(session.target || session.host || '').trim()) { toast('缺少排障目标', '请先为会话设置 IP、域名或主机名。', 'warn'); return; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) { toast('端口无效', 'TCPing 端口必须为 1–65535。', 'warn'); return; }
    state.opsDiagnosis = { sessionId: id, port: String(port), running: true, report: null, error: '' };
    if (state.page === 'sessions') render({ preserveFocus: true });
    const result = await callReal('session.diagnose', {
      sessionId: id, port
    }, { errorTitle: '自动诊断失败' });
    if (state.opsDiagnosis.sessionId !== id) return;
    state.opsDiagnosis.running = false;
    if (!result.ok) {
      state.opsDiagnosis.error = '诊断未完成，请检查目标、权限或引擎状态后重试。';
      if (state.page === 'sessions') render({ preserveFocus: true });
      return;
    }
    state.opsDiagnosis.report = result.data;
    await openOpsSession(id);
    toast(result.data && result.data.cancelled ? '诊断已取消' : '只读诊断完成', result.data && result.data.target, result.data && result.data.cancelled ? 'info' : 'ok');
  }

  async function deleteOpsSession(id) {
    const session = (state.opsSessions || []).find(item => item.id === id);
    if (!session) return;
    const result = await callReal('session.get', { id }, { errorTitle: '读取排障会话失败' });
    if (!result.ok || !result.data) return;
    const latest = result.data;
    const evidenceCount = Array.isArray(latest.evidence) ? latest.evidence.length : 0;
    openConfirm({
      title: '删除排障会话？',
      text: '将永久删除“' + String(latest.title || latest.target || id) + '”及其 ' + evidenceCount + ' 条证据；若诊断正在运行也会停止。此操作无法撤销。',
      confirmText: '删除会话',
      danger: true,
      onConfirm: async () => {
        const result = await callReal('session.delete', { id }, { errorTitle: '删除排障会话失败' });
        if (!result.ok || !result.data) return;
        const removedActive = state.opsActiveSessionId === id;
        if (removedActive) {
          opsSessionRequestSeq += 1;
          state.opsActiveSessionId = '';
          state.opsNotes = '';
          state.opsDiagnosis = { sessionId: '', port: '443', running: false, report: null, error: '' };
          resetOpsTargetEditor();
          resetOpsSourceEditor();
        }
        state.opsSessions = (state.opsSessions || []).filter(item => item.id !== id);
        await refreshOpsLists();
        toast('排障会话已删除', String(result.data.removed || 1) + ' 条记录已移除', 'ok');
      }
    });
  }

  function openOpsEvidenceModal(id) {
    if (!id) return;
    openModal({ title: '添加排障证据', sub: '记录诊断结果、日志摘要或事件引用', narrow: false,
      body: '<div class="stack"><div class="field"><label class="label" for="ops-evidence-kind">证据类型</label><input class="input" id="ops-evidence-kind" data-role="ops-evidence-kind" value="note" placeholder="ping / trace / log / event"></div>' +
        '<div class="field"><label class="label" for="ops-evidence-summary">摘要</label><textarea class="textarea" id="ops-evidence-summary" data-role="ops-evidence-summary" rows="5" placeholder="描述观察到的现象与判断"></textarea></div>' +
        '<div class="field"><label class="label" for="ops-evidence-ref">引用（可选）</label><input class="input mono" id="ops-evidence-ref" data-role="ops-evidence-ref" placeholder="事件 ID、文件路径或诊断引用"></div></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="ops-session-save-evidence" data-id="' + esc(id) + '">保存证据</button>' });
  }

  async function exportOps(kind, id) {
    const method = kind === 'session' ? 'session.export' : kind + '.export';
    const result = await callReal(method, id ? { id } : {}, { errorTitle: '导出失败' });
    if (!result.ok || !result.data || !result.data.text) return;
    downloadText(result.data.fileName || ('netdeck-' + kind + '.json'), result.data.text, kind === 'session' ? 'text/markdown' : 'application/json');
  }

  /* ---------------- Shell ---------------- */

  function hydrateShellIcons() {
    document.querySelectorAll('[data-icon]').forEach(el => {
      if (!el.querySelector('svg')) el.innerHTML = icon(el.dataset.icon);
    });
  }

  function updateSidebar() {
    updateModePill();
  }

  function navBadgeValue(id) {
    if (id === 'capture') return state.capture ? String(state.capturePackets.length) : '';
    if (id === 'lanim') {
      const unread = lanimUnreadTotal();
      return unread > 0 ? String(unread > 99 ? '99+' : unread) : '';
    }
    if (id === 'events') {
      const count = (state.opsEvents || []).filter(item => !item.resolvedAt && item.status !== 'resolved' && !item.ackAt && item.status !== 'acknowledged').length;
      return count > 0 ? String(count > 99 ? '99+' : count) : '';
    }
    return '';
  }

  function lanimUnreadTotal() {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const groups = (state.lanim && state.lanim.groups) || [];
    return contacts.reduce((sum, item) => sum + (Number(item.unread) || 0), 0) +
      groups.reduce((sum, item) => sum + (Number(item.unread) || 0), 0);
  }
  function lanimNotifyItems() {
    return Array.isArray(state.lanimNotifyItems) ? state.lanimNotifyItems : [];
  }
  function lanimContactKey(contact) {
    return contact && (contact.fingerprint || contact.ip) || '';
  }
  /* 勾选框的最终口径：一次点击里浏览器自己也会翻 checkedness（真鼠标在 mouseup 预览、
     合成点击在派发末尾），顺序不同就可能把 patch 写入的值盖回去。这里在本次任务结束后
     再按 state 强制对齐一次，保证「已选 N」与勾选框显示永远同源。 */
  function syncLanimCheckboxes() {
    setTimeout(() => {
      const picked = Array.isArray(state.lanimSelection) ? state.lanimSelection : [];
      for (const item of document.querySelectorAll('input[data-lanim-contact-check]')) {
        const want = picked.indexOf(String(item.value || '')) !== -1;
        if (item.checked !== want) item.checked = want;
        if (item.hasAttribute('checked') !== want) {
          if (want) item.setAttribute('checked', ''); else item.removeAttribute('checked');
        }
      }
    }, 0);
  }
  function lanimMessageKey(data) {
    return data && (data.deviceId || data.contactFingerprint || data.contactIP ||
      (data.direction === 'outgoing' ? data.to_ip : data.from_ip)) || '';
  }
  function applyLanimAlertTarget(alert) {
    if (!alert) return;
    if (alert.groupId) {
      state.lanimSelectedGroup = alert.groupId;
      state.lanimSelected = '';
      state.lanimSelectedFingerprint = '';
    } else if (alert.contactFingerprint || alert.deviceId || alert.fingerprint || alert.contactIP || alert.ip) {
      const fingerprint = alert.contactFingerprint || alert.deviceId || alert.fingerprint || '';
      const contactIP = alert.contactIP || alert.ip || '';
      const matched = fingerprint ? null : ((state.lanim && state.lanim.contacts) || []).find(contact => contact.ip === contactIP);
      state.lanimSelected = fingerprint || (matched && matched.fingerprint) || contactIP;
      state.lanimSelectedFingerprint = fingerprint || (matched && matched.fingerprint) || '';
      state.lanimSelectedGroup = '';
    }
    state.lanimMobileChat = true;
  }
  /* 不在通讯页（或窗口在后台）时收到消息才闪：人已经在会话里时，
     联系人行的未读角标足够提示，侧栏再闪就是噪音。 */
  function noteLanimIncoming(data) {
    const items = lanimNotifyItems();
    const text = data.msgType === 'image' ? '[图片]'
      : data.msgType === 'file' ? '[文件] ' + (data.fileName || '')
      : data.msgType === 'code' ? '[代码] ' + String(data.content || '').replace(/\s+/g, ' ').slice(0, 48)
      : String(data.content || '').replace(/\s+/g, ' ').slice(0, 60);
    const contactIP = data.contactIP || data.from_ip || '';
    const fingerprint = data.contactFingerprint || data.deviceId || data.senderFingerprint || data.peerFingerprint || '';
    items.unshift({
      kind: data.msgType === 'file' ? 'file' : 'message',
      id: fingerprint || contactIP,
      ip: contactIP,
      fingerprint: fingerprint,
      contactIP: contactIP,
      transferId: data.transferId || '',
      groupId: data.groupId || '',
      groupName: data.groupName || '',
      name: data.groupName || data.from_user || contactIP || '未知设备',
      text: text || '[消息]',
      time: Number(data.timestamp) || Date.now()
    });
    state.lanimNotifyItems = items.slice(0, 6);
    if (state.page !== 'lanim' || document.hidden) state.lanimFlash = true;
    renderNav();
  }
  function acknowledgeLanimAttention(detail) {
    try {
      if (window.ipopDesktop && typeof window.ipopDesktop.clearLanimTrayAlert === 'function') {
        window.ipopDesktop.clearLanimTrayAlert(detail || {});
      }
    } catch { }
  }
  function ignoreLanimNotify() {
    clearLanimNotify();
    acknowledgeLanimAttention();
  }
  function routeLanimTrayAlert(alert) {
    if (!alert || (!alert.contactIP && !alert.contactFingerprint && !alert.deviceId && !alert.groupId && !alert.clipboardId)) return;
    if (alert.kind === 'clipboard') {
      navigateThen('lanim', () => { openLanimClipboardModal(); acknowledgeLanimAttention({ kind: 'clipboard', clipboardId: alert.clipboardId }); });
      return;
    }
    applyLanimAlertTarget(alert);
    if (alert.kind === 'file') {
      navigateThen('lanim', () => {
        refreshLanimState();
        handleFileRequest(alert);
        acknowledgeLanimAttention({ kind: 'file', transferId: alert.transferId });
      });
      return;
    }
    navigateThen('lanim', () => {
      if (alert.groupId) refreshLanimGroupMessages(alert.groupId, false, true);
      else refreshLanimMessages(alert.contactFingerprint || alert.deviceId || alert.contactIP, false, true);
      render();
    });
  }
  function clearLanimNotify() {
    if (!state.lanimFlash && lanimNotifyItems().length === 0) return;
    state.lanimFlash = false;
    state.lanimNotifyItems = [];
    hideLanimNavTip();
    renderNav();
  }

  /* 产品介绍只在离线 HTML 预览里出现，桌面版不展示入口。 */
  function visibleNavItems(items) {
    return isReal ? items.filter(item => !item.demoOnly) : items;
  }

  /* 侧栏结构是静态注册表，切页与未读提醒真正变的只有选中类和个别角标。
     首次（或结构真的变了）整块建一次，之后原地改 class / 增删角标：
     滚动位置、焦点和 .flashing 动画都留在同一个节点上，不再每切一页就
     重建 20 多个按钮和它们的内联 SVG。 */
  const navShown = { signature: null, states: [], nodes: [] };

  function navBadgeNode(btn, badge) {
    const existing = btn.querySelector('.' + NAVS.BADGE_CLASS);
    if (!badge) {
      if (existing) existing.remove();
      return;
    }
    if (existing) { existing.textContent = badge; return; }
    const span = document.createElement('span');
    span.className = NAVS.BADGE_CLASS;
    span.textContent = badge;
    btn.appendChild(span);
  }

  function renderNav() {
    if (!navRoot) return;
    const plan = NAVS.plan(NAV, {
      demo: !isReal,
      favorites: state.navFavorites,
      favoriteLimit: NAVS.FAVORITE_LIMIT
    });
    const states = NAVS.desired(plan.items, {
      page: state.page,
      flash: !!state.lanimFlash,
      badgeOf: navBadgeValue
    });
    const reusable = navShown.nodes.length > 0
      && navShown.signature === plan.signature
      && navShown.nodes.length === plan.items.length
      && navShown.nodes[0].isConnected;
    if (reusable) {
      for (let i = 0; i < states.length; i += 1) {
        if (NAVS.same(navShown.states[i], states[i])) continue;
        const btn = navShown.nodes[i];
        if (navShown.states[i].cls !== states[i].cls) btn.className = states[i].cls;
        if (navShown.states[i].badge !== states[i].badge) navBadgeNode(btn, states[i].badge);
      }
    } else {
      const scrollTop = navRoot.scrollTop;
      navRoot.innerHTML = NAVS.markup(plan, states, icon);
      navRoot.scrollTop = scrollTop;
      navShown.signature = plan.signature;
      navShown.nodes = Array.prototype.slice.call(navRoot.querySelectorAll('.' + NAVS.ITEM_CLASS));
    }
    navShown.states = states;
    updateLanimNavTip();
  }

  let navFavoriteDraft = [];

  function navFavoriteModalBody() {
    const picked = NAVS.normalizeFavorites(navFavoriteDraft, navCatalogItems(), NAVS.FAVORITE_LIMIT);
    const rows = picked.length ? picked.map((id, index) => {
      const item = navCatalogItems().find(entry => entry.id === id);
      if (!item) return '';
      return '<div class="nav-favorite-row" data-role="nav-favorite-row" data-id="' + esc(id) + '">' +
        '<span class="nav-favorite-index">' + (index + 1) + '</span>' +
        '<span class="nav-icon">' + icon(item.icon) + '</span>' +
        '<span class="nav-favorite-name">' + esc(item.label) + '</span>' +
        '<span class="nav-favorite-actions">' +
          '<button type="button" class="icon-btn sm" data-action="nav-favorite-move" data-id="' + esc(id) + '" data-dir="-1" title="上移"' + (index === 0 ? ' disabled' : '') + '>' + icon('arrow-up') + '</button>' +
          '<button type="button" class="icon-btn sm" data-action="nav-favorite-move" data-id="' + esc(id) + '" data-dir="1" title="下移"' + (index === picked.length - 1 ? ' disabled' : '') + '>' + icon('arrow-down') + '</button>' +
          '<button type="button" class="icon-btn sm danger" data-action="nav-favorite-remove" data-id="' + esc(id) + '" title="移除">' + icon('close') + '</button>' +
        '</span></div>';
    }).join('') : '<div class="nav-favorites-empty">尚未添加常用入口</div>';
    const options = navCatalogItems().map(item => {
      const on = picked.indexOf(item.id) >= 0;
      const group = PAGES[item.id] && PAGES[item.id].group ? PAGES[item.id].group : '';
      return '<button type="button" class="nav-favorite-option' + (on ? ' on' : '') + '" data-action="nav-favorite-add" data-id="' + esc(item.id) + '"' + (on ? ' disabled' : '') + '>' +
        '<span class="quick-pick-icon">' + icon(item.icon) + '</span>' +
        '<span class="quick-pick-text"><span class="quick-pick-title">' + esc(item.label) + '</span><span class="quick-pick-sub">' + esc(group) + '</span></span>' +
        '<span class="nav-favorite-option-state">' + (on ? '已添加' : '添加') + '</span></button>';
    }).join('');
    return '<div class="row-between nav-favorite-summary"><span class="help-text">已选 <b data-role="nav-favorite-count">' + picked.length + '</b> / ' + NAVS.FAVORITE_LIMIT + ' 项</span>' +
        '<button type="button" class="btn sm ghost" data-action="nav-favorites-reset">' + icon('refresh') + '恢复默认</button></div>' +
      '<div class="nav-favorite-editor"><section class="nav-favorite-column"><div class="nav-favorite-column-title">显示顺序</div>' +
        '<div class="nav-favorite-list">' + rows + '</div></section>' +
      '<section class="nav-favorite-column"><div class="nav-favorite-column-title">可添加入口</div>' +
        '<div class="nav-favorite-options">' + options + '</div></section></div>';
  }

  function refreshNavFavoriteModal() {
    const body = modalRoot && modalRoot.querySelector('.modal-body');
    if (body) body.innerHTML = navFavoriteModalBody();
  }

  function openNavFavoritesModal() {
    navFavoriteDraft = normalizeNavFavorites(state.navFavorites).slice();
    openModal({
      title: '管理常用入口',
      sub: '常用项会置顶显示；取消收藏后仍可从原分组进入。最多添加 ' + NAVS.FAVORITE_LIMIT + ' 项。',
      wide: true,
      body: navFavoriteModalBody(),
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="nav-favorites-save">保存常用入口</button>'
    });
  }

  function addNavFavorite(id) {
    const picked = normalizeNavFavorites(navFavoriteDraft);
    if (picked.indexOf(id) >= 0) return;
    if (picked.length >= NAVS.FAVORITE_LIMIT) {
      toast('常用入口已满', '最多添加 ' + NAVS.FAVORITE_LIMIT + ' 项，请先移除一项。', 'warn');
      return;
    }
    navFavoriteDraft = normalizeNavFavorites(picked.concat(id));
    refreshNavFavoriteModal();
  }

  function moveNavFavorite(id, direction) {
    const picked = normalizeNavFavorites(navFavoriteDraft);
    const from = picked.indexOf(id);
    const to = from + (Number(direction) < 0 ? -1 : 1);
    if (from < 0 || to < 0 || to >= picked.length) return;
    picked.splice(to, 0, picked.splice(from, 1)[0]);
    navFavoriteDraft = picked;
    refreshNavFavoriteModal();
  }

  function removeNavFavorite(id) {
    navFavoriteDraft = normalizeNavFavorites(navFavoriteDraft).filter(item => item !== id);
    refreshNavFavoriteModal();
  }

  function resetNavFavorites() {
    navFavoriteDraft = normalizeNavFavorites(NAVS.DEFAULT_FAVORITES);
    refreshNavFavoriteModal();
  }

  function saveNavFavorites() {
    state.navFavorites = normalizeNavFavorites(navFavoriteDraft);
    persistNavFavorites();
    navFavoriteDraft = [];
    closeModal();
    renderNav();
    toast('常用入口已更新', state.navFavorites.length
      ? '已按当前顺序保存 ' + state.navFavorites.length + ' 个常用入口。'
      : '常用入口已清空，可从“管理常用”重新添加。', 'ok');
  }

  /* ---- 侧栏局域网通讯：悬停预览浮层 ---- */
  let lanimNavTipEl = null;
  function lanimNavTipAnchor() {
    return navRoot ? navRoot.querySelector('[data-page="lanim"]') : null;
  }
  function hideLanimNavTip() {
    if (lanimNavTipEl) { lanimNavTipEl.remove(); lanimNavTipEl = null; }
  }
  function lanimTipTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    const pad = n => String(n).padStart(2, '0');
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return hm;
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
  }
  function lanimNavTipHtml() {
    const unread = lanimUnreadTotal();
    const items = lanimNotifyItems();
    const rows = items.slice(0, 3).map(item =>
      '<div class="lanim-nav-tip-item">' +
        '<span class="lanim-nav-tip-av">' + Pages._lanIM_avatarHtml('', item.name || item.ip) + '</span>' +
        '<div class="lanim-nav-tip-body">' +
          '<div class="lanim-nav-tip-head"><b>' + esc(item.name || item.ip) + '</b><span>' + lanimTipTime(item.time) + '</span></div>' +
          '<p>' + esc(item.text) + '</p>' +
        '</div>' +
      '</div>').join('');
    const fallback = (!rows && unread > 0)
      ? '<div class="lanim-nav-tip-item"><div class="lanim-nav-tip-body"><p>' + unread + ' 条未读消息等待查看</p></div></div>'
      : '';
    const more = items.length > 3 ? '<div class="lanim-nav-tip-more">另有 ' + (items.length - 3) + ' 条最近消息</div>' : '';
    return '<div class="lanim-nav-tip-title">' + icon('message') + '<b>局域网通讯</b><span>' + (unread > 0 ? unread + ' 条未读' : '最近消息') + '</span></div>' +
      '<div class="lanim-nav-tip-list">' + (rows || fallback) + '</div>' + more +
      '<div class="lanim-nav-tip-foot"><span>点击图标进入局域网通讯</span>' +
        '<button type="button" data-action="lanim-ignore-alert">忽略提醒</button></div>';
  }
  function positionLanimNavTip() {
    const anchor = lanimNavTipAnchor();
    if (!lanimNavTipEl || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const tip = lanimNavTipEl;
    tip.style.left = '0px';
    tip.style.top = '0px';
    const size = tip.getBoundingClientRect();
    let left = rect.right + 10;
    if (left + size.width > window.innerWidth - 8) left = Math.max(8, rect.left - size.width - 10);
    let top = rect.top - 8;
    if (top + size.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - size.height);
    if (top < 8) top = 8;
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }
  function showLanimNavTip() {
    if (lanimUnreadTotal() <= 0 && lanimNotifyItems().length === 0) { hideLanimNavTip(); return; }
    if (!lanimNavTipEl) {
      lanimNavTipEl = document.createElement('div');
      lanimNavTipEl.className = 'lanim-nav-tip';
      lanimNavTipEl.addEventListener('click', event => {
        const button = event.target.closest ? event.target.closest('[data-action="lanim-ignore-alert"]') : null;
        if (button) ignoreLanimNotify();
      });
      document.body.appendChild(lanimNavTipEl);
    }
    lanimNavTipEl.innerHTML = lanimNavTipHtml();
    positionLanimNavTip();
  }
  /* renderNav 会重建锚点节点：浮层开着时就地刷新内容与位置，而不是关掉它 */
  function updateLanimNavTip() {
    if (!lanimNavTipEl) return;
    if (!lanimNavTipAnchor() || (lanimUnreadTotal() <= 0 && lanimNotifyItems().length === 0)) { hideLanimNavTip(); return; }
    lanimNavTipEl.innerHTML = lanimNavTipHtml();
    positionLanimNavTip();
  }
  if (navRoot) {
    navRoot.addEventListener('mouseover', event => {
      const item = event.target.closest ? event.target.closest('[data-page="lanim"]') : null;
      if (item) showLanimNavTip();
    });
    navRoot.addEventListener('mouseout', event => {
      const item = event.target.closest ? event.target.closest('[data-page="lanim"]') : null;
      if (!item) return;
      const to = event.relatedTarget;
      if (to && item.contains(to)) return;
      hideLanimNavTip();
    });
    navRoot.addEventListener('click', () => hideLanimNavTip());
  }
  window.addEventListener('resize', () => { if (lanimNavTipEl) positionLanimNavTip(); });
  window.addEventListener('scroll', () => { if (lanimNavTipEl) positionLanimNavTip(); }, true);

  function updateCaptureBadge() {
    const badge = navRoot.querySelector('[data-page="capture"] .nav-item-badge');
    if (badge) badge.textContent = state.capturePackets.length;
    else if (state.capture) renderNav();
  }

  /* 焦点身份要唯一，否则重绘就会抢焦点：服务页每个配置控件都是 data-role="svc-field"，
     只按 role 找回必然塌到第一个（共享目录），于是「监听端口」一遇到重绘就被跳走。
     这里按 id → data 属性组合 → 同属性组合内的序号 → 字段序列号四级兜底定位；
     实在认不出的控件宁可放弃还原，也绝不 focus 到别的框上。 */
  const FOCUS_ATTR_KEYS = ['data-role', 'data-field', 'data-id', 'data-index', 'data-ufield',
    'data-kind', 'data-key', 'data-right', 'data-action'];
  const FOCUS_FIELDS = 'input:not([type=hidden]), select, textarea';

  function focusQuote(value) {
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function captureFocus() {
    const el = document.activeElement;
    if (!el || !view.contains(el)) return null;
    const attrs = [];
    for (const key of FOCUS_ATTR_KEYS) {
      const value = el.getAttribute(key);
      if (value !== null) attrs.push('[' + key + '="' + focusQuote(value) + '"]');
    }
    const info = {
      id: el.id || '',
      attrSel: attrs.join(''),
      rank: 0,
      ordinal: -1,
      tag: el.tagName,
      type: String(el.type || '').toLowerCase(),
      start: null,
      end: null
    };
    if (!info.id && !info.attrSel) {
      /* 裸控件（既没 id 也没 data 身份位）：按整页字段序列里的位次还原。 */
      info.ordinal = Array.prototype.indexOf.call(view.querySelectorAll(FOCUS_FIELDS), el);
      if (info.ordinal < 0) return null;
    } else if (info.attrSel) {
      const twins = view.querySelectorAll(info.attrSel);
      if (twins.length > 1) info.rank = Array.prototype.indexOf.call(twins, el);
    }
    try { info.start = el.selectionStart; info.end = el.selectionEnd; } catch (e) {}
    return info;
  }

  function resolveFocus(info) {
    let el = null;
    if (info.id) {
      const byId = document.getElementById(info.id);
      if (byId && view.contains(byId)) el = byId;
    }
    if (!el && info.attrSel) {
      let twins = [];
      try { twins = Array.prototype.slice.call(view.querySelectorAll(info.attrSel)); } catch (e) { twins = []; }
      el = twins.length === 1 ? twins[0] : twins[info.rank] || null;
    }
    if (!el && info.ordinal >= 0) {
      const fields = view.querySelectorAll(FOCUS_FIELDS);
      const guess = fields[info.ordinal];
      /* 结构变了位次就会飘：标签和类型都对得上才认，否则宁可不还。 */
      if (guess && guess.tagName === info.tag && String(guess.type || '').toLowerCase() === info.type) el = guess;
    }
    return el;
  }

  function restoreFocus(info) {
    if (!info) return;
    const el = resolveFocus(info);
    if (!el || !view.contains(el) || el === document.activeElement) return;
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    if (info.start != null && el.setSelectionRange) {
      try { el.setSelectionRange(info.start, info.end); } catch (e) {}
    }
  }

  function afterRender() {
    syncTerminalTimer();
    syncOpsTimer();
    if (state.page === 'terminal') {
      const screen = document.getElementById('term-screen');
      if (screen) screen.scrollTop = screen.scrollHeight;
      syncTerminalTimer();
      updateTerminalCounters();
      const input = document.getElementById('term-input');
      if (input) {
        const draft = state.termDraft || '';
        if (input.value !== draft) input.value = draft;
        /* morph 跳过 INPUT，占位符必须由这里跟随会话状态更新。 */
        const session = currentSession();
        const placeholder = session
          ? (session.status === 'connected' ? '输入命令，Enter 执行；↑↓ 历史，Ctrl+C 中断；也可点击上方会话区直接输入' : '会话尚未连接，输入不会发送')
          : '先新建一个会话';
        if (input.placeholder !== placeholder) input.placeholder = placeholder;
      }
      updateTerminalLive();
      if (state.focusTerminal) {
        if (input) {
          try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
        }
        state.focusTerminal = false;
      }
    }
    if (state.page === 'send') {
      if (isReal) scheduleSendPreview();
    }
    if (state.page === 'services') refreshServiceDirty();
    if (state.page === 'settings' && state.settingsTab === 'general') refreshLocalData(false);
    updateDesktopInfo();
  }

  /* 遥测刷新频率高，整页 innerHTML 重建会持续制造垃圾并在任务管理器中
     表现为“程序很重”。这里按节点复用已有 DOM，只更新变化的文本/属性，
     图表路径也只是改 d 属性，滚动位置与焦点都不会丢。 */
  /* 下拉框由用户持有选中项，但适配器热插拔时选项本身必须跟随实时数据刷新。
     选项变化时重建列表并保留仍然有效的选中值；正在操作的下拉先跳过，
     避免把已展开的菜单关掉。 */
  function morphSelect(current, next) {
    if (document.activeElement === current) return;
    const signature = el => Array.from(el.options || []).map(o =>
      o.value + '\u0000' + o.textContent + (o.disabled ? '\u0001' : '')).join('\u0002');
    if (signature(current) !== signature(next)) {
      const wanted = current.value;
      current.textContent = '';
      for (const option of Array.from(next.options)) current.appendChild(option.cloneNode(true));
      current.value = (wanted && Array.from(current.options).some(o => o.value === wanted))
        ? wanted
        : next.value;
    }
    for (let i = current.attributes.length - 1; i >= 0; i -= 1) {
      const name = current.attributes[i].name;
      if (!next.hasAttribute(name)) current.removeAttribute(name);
    }
    for (const attr of Array.from(next.attributes)) {
      if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    }
  }

  function morphNode(current, next) {
    if (!current || !next) return;
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
      if (current.parentNode) current.parentNode.replaceChild(next.cloneNode(true), current);
      return;
    }
    if (current.nodeType === 3) {
      if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
      return;
    }
    if (current.nodeType !== 1) return;
    const tag = current.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const focused = document.activeElement === current;
      for (let i = current.attributes.length - 1; i >= 0; i -= 1) {
        const name = current.attributes[i].name;
        if ((name === 'value' && focused) || (tag === 'INPUT' && current.type === 'file' && name === 'value')) continue;
        if (!next.hasAttribute(name)) current.removeAttribute(name);
      }
      for (const attr of Array.from(next.attributes)) {
        const name = attr.name;
        if ((name === 'value' && focused) || (tag === 'INPUT' && current.type === 'file' && name === 'value')) continue;
        if (current.getAttribute(name) !== attr.value) current.setAttribute(name, attr.value);
      }
      if (tag === 'INPUT' && (current.type === 'checkbox' || current.type === 'radio')) current.checked = next.checked;
      else if (!focused && !(tag === 'INPUT' && current.type === 'file')) current.value = next.value;
      return;
    }
    if (tag === 'SELECT') { morphSelect(current, next); return; }
    if (current.namespaceURI !== next.namespaceURI) {
      if (current.parentNode) current.parentNode.replaceChild(next.cloneNode(true), current);
      return;
    }
    for (let i = current.attributes.length - 1; i >= 0; i -= 1) {
      const name = current.attributes[i].name;
      if (!next.hasAttribute(name)) current.removeAttribute(name);
    }
    for (const attr of Array.from(next.attributes)) {
      if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    }
    const oldKids = current.childNodes;
    const newKids = next.childNodes;
    for (let i = 0; i < newKids.length; i += 1) {
      if (!oldKids[i]) current.appendChild(newKids[i].cloneNode(true));
      else morphNode(oldKids[i], newKids[i]);
    }
    while (oldKids.length > newKids.length) current.removeChild(current.lastChild);
  }

  function patchPage(html) {
    const current = view.firstElementChild;
    if (!current || !current.classList.contains('page')) return false;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const next = tpl.content.firstElementChild;
    if (!next) return false;
    morphNode(current, next);
    return true;
  }

  function render(options) {
    options = options || {};
    /* 重绘会替换触发按钮节点，菜单在 render 末尾按 role 重新锚定（找不到就收起），
       这里不能先关：探测进行中遥测每 90ms 重绘，先关等于源地址列表永远点不开。 */
    const page = PAGES[state.page] ? state.page : 'overview';
    state.page = page;
    if (page === 'send' && isReal && !state.sendDevicesLoaded && !state.sendDevicesLoading) loadSendDevices(false);
    /* 流量单位是展示层设置：页面每次绘制前同步，切换后无需重启。 */
    window.NETDECK_FLOW_UNIT = (state.settings && state.settings.flowUnit) === 'b' ? 'b' : 'B';
    const entering = page !== lastRenderedPage;
    lastRenderedPage = page;
    if (entering && ['events', 'sessions'].includes(page)) refreshOpsLists({ render: false });
    const focusInfo = options.preserveFocus ? captureFocus() : null;
    if (options.resetScroll) view.scrollTop = 0;
    const html = Pages[page](state);
    const patched = options.patch && !entering && patchPage(html);
    if (!patched) view.innerHTML = html;
    const pageNode = view.querySelector('.page');
    if (pageNode && !entering) pageNode.classList.add('no-enter');
    if (!options.live) {
      if (crumb) crumb.textContent = PAGES[page].title;
      document.title = PAGES[page].title + ' · NetDeck' + TITLE_TAG;
      renderNav();
    }
    updateSidebar();
    if (focusInfo) restoreFocus(focusInfo);
    reanchorSourceMenu();
    /* 遥测刷新会重建 SVG 子节点；若指针仍停在曲线上，按最后位置重新
       画十字线，避免提示框还在而准星消失。 */
    if (chartTipWrap && chartTipPos) {
      if (!chartTipWrap.isConnected) hideChartTip();
      else if (!chartTipWrap.querySelector('.chart-hover') || chartTipWrap.querySelector('.chart-hover').style.display === 'none') {
        updateChartTip(chartTipWrap, chartTipPos);
      }
    }
    afterRender();
  }

  function parseHash() {
    const m = (location.hash || '').match(/^#\/([a-z0-9-]+)/i);
    if (!m || !PAGES[m[1]]) return 'overview';
    if (isReal && m[1] === 'intro') return 'overview';
    return m[1];
  }

  function closeOverlays() {
    closeModal();
    closeDrawer();
    closePalette();
  }

  function navigate(page) {
    if (!PAGES[page] || (isReal && page === 'intro')) page = 'overview';
    if (['events', 'sessions'].includes(page)) refreshOpsLists({ render: false });
    /* 进入通讯页时优先打开产生提醒的联系人，而不是列表首项。 */
    if (page === 'lanim') {
      const alert = lanimNotifyItems()[0];
      if (alert) applyLanimAlertTarget(alert);
    }
    closeModal();
    closeDrawer();
    closePalette();
    if (page === 'terminal') state.focusTerminal = true;
    if (location.hash === '#/' + page) {
      if (state.page !== page) {
        state.page = page;
        render({ resetScroll: true });
      } else if (page === 'terminal') {
        const input = document.getElementById('term-input');
        if (input) input.focus();
      } else if (page === 'lanim') {
        clearLanimNotify();
        if (state.lanimSelectedGroup) refreshLanimGroupMessages(state.lanimSelectedGroup, true, true);
        else if (state.lanimSelected) refreshLanimMessages(state.lanimSelected, true);
      }
    } else {
      location.hash = '#/' + page;
    }
    if (window.innerWidth <= 900) shell.classList.remove('nav-open');
  }

  function navigateThen(page, fn) {
    navigate(page);
    const deadline = Date.now() + 2000;
    const run = () => {
      if (state.page === page) {
        fn();
        return;
      }
      if (Date.now() < deadline) setTimeout(run, 50);
    };
    setTimeout(run, 50);
  }

  function refreshCurrent() {
    if (isReal) {
      callReal('refresh', {}, { silent: true }).then(result => {
        if (!result.ok) { toast('刷新失败', result.error, 'danger'); return; }
        applyRealSnapshot(result.data, true);
        render({ preserveFocus: true });
        toast('已刷新', '系统快照已重新读取。', 'ok');
      });
      return;
    }
    if (state.page === 'overview' || state.page === 'traffic') state.traffic = makeTraffic();
    if (state.page === 'stats') state.protoTraffic = makeProtoTraffic();
    render();
    toast('已刷新', '当前视图数据已更新。', 'ok');
  }

  /* ---------------- Chart hover tooltip ---------------- */

  function chartTipNode() {
    if (chartTipEl) return chartTipEl;
    chartTipEl = document.createElement('div');
    chartTipEl.className = 'chart-tip';
    chartTipEl.setAttribute('role', 'status');
    document.body.appendChild(chartTipEl);
    return chartTipEl;
  }

  function hideChartTip() {
    if (chartTipEl) chartTipEl.classList.remove('show');
    if (chartTipWrap && chartTipWrap.isConnected) {
      const hover = chartTipWrap.querySelector('.chart-hover');
      if (hover) hover.style.display = 'none';
    }
    chartTipWrap = null;
    chartTipPos = null;
  }

  function tipNumber(value, decimals, unit, rateUnit) {
    const helpers = window.Pages && window.Pages._helpers;
    if (rateUnit && helpers && helpers.flowRateText) return helpers.flowRateText(value);
    const n = Number(value) || 0;
    let text = n.toFixed(decimals);
    if (text.indexOf('.') >= 0) text = text.replace(/0+$/, '').replace(/\.$/, '');
    return text + (unit ? ' ' + unit : '');
  }

  function updateChartTip(wrap, event) {
    let meta = null;
    try { meta = JSON.parse(wrap.getAttribute('data-chart') || 'null'); } catch (e) { meta = null; }
    if (!meta || !Array.isArray(meta.series) || !meta.series.length) return;
    const svg = wrap.querySelector('svg');
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    /* 索引空间必须与 charts.js 画线时一致：axis = 横轴采样点数，off = 序列右对齐偏移。
       直接用各序列自身长度取整，会让短序列的读数落到错位的横坐标上。 */
    const lengths = meta.series.map(s => (Array.isArray(s.values) ? s.values.length : 0));
    const n = Math.max(1, Number(meta.axis) || 0, ...lengths);
    const innerW = meta.w - meta.pl - meta.pr;
    const svgX = (event.clientX - rect.left) / rect.width * meta.w;
    if (svgX < meta.pl - 20 || svgX > meta.w - meta.pr + 20) { hideChartTip(); return; }
    const ratio = innerW <= 0 ? 0 : (svgX - meta.pl) / innerW;
    const idx = Math.max(0, Math.min(n - 1, Math.round(ratio * (n - 1))));
    const x = meta.pl + innerW * (n <= 1 ? 0 : idx / (n - 1));
    const innerH = meta.h - meta.pt - meta.pb;
    chartTipWrap = wrap;
    chartTipPos = { clientX: event.clientX, clientY: event.clientY };
    const valueAt = (s) => {
      const vals = Array.isArray(s.values) ? s.values : [];
      const at = idx - (Number(s.off) || 0);
      if (at < 0 || at >= vals.length) return null;
      const v = Number(vals[at]);
      return Number.isFinite(v) ? v : null;
    };
    const hover = wrap.querySelector('.chart-hover');
    if (hover) {
      hover.style.display = '';
      const line = hover.querySelector('.chart-hover-line');
      if (line) { line.setAttribute('x1', x); line.setAttribute('x2', x); }
      hover.querySelectorAll('.chart-hover-dot').forEach(dot => {
        const s = meta.series[Number(dot.getAttribute('data-si'))];
        if (!s) return;
        const v = valueAt(s);
        if (v == null) { dot.setAttribute('cx', -10); dot.setAttribute('cy', -10); return; }
        dot.setAttribute('cx', x);
        dot.setAttribute('cy', meta.pt + innerH - (v / (meta.max || 1)) * innerH);
      });
    }
    /* 采样点越接近右侧越新：提示面板固定显示该时刻的时间戳与各序列数值。 */
    const decimals = Number.isFinite(Number(meta.decimals)) ? Math.max(0, Math.min(4, Number(meta.decimals))) : 2;
    const label = meta.labels && meta.labels[idx] != null && meta.labels[idx] !== '' ? meta.labels[idx] : '采样 ' + (idx + 1);
    const tip = chartTipNode();
    tip.innerHTML = '<div class="chart-tip-head"><span>' + esc(label) + '</span><span class="chart-tip-idx">' + (idx + 1) + ' / ' + n + '</span></div>' +
      meta.series.map(s => '<div class="chart-tip-row"><span class="chart-tip-swatch" style="background:' + esc(s.color) + '"></span>' +
        '<span class="chart-tip-name">' + esc(s.name) + '</span>' +
        '<span class="chart-tip-val">' + esc(valueAt(s) == null ? '—' : tipNumber(valueAt(s), decimals, meta.unit, meta.rateUnit)) + '</span></div>').join('');
    tip.classList.add('show');
    const gap = 14;
    let left = event.clientX + gap;
    let top = event.clientY + gap;
    const box = tip.getBoundingClientRect();
    if (left + box.width > window.innerWidth - 8) left = event.clientX - box.width - gap;
    if (top + box.height > window.innerHeight - 8) top = event.clientY - box.height - gap;
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  }

  /* ---------------- Toast ---------------- */

  function toast(title, text, type) {
    if (!toastRoot) return;
    type = type || 'info';
    const iconName = type === 'ok' ? 'check' : type === 'warn' || type === 'danger' ? 'alert' : 'info';
    const el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.innerHTML = '<div class="toast-icon ' + type + '">' + icon(iconName) + '</div>' +
      '<div class="toast-body"><div class="toast-title">' + esc(title) + '</div>' +
      (text ? '<div class="toast-text">' + esc(text) + '</div>' : '') + '</div>';
    toastRoot.appendChild(el);
    while (toastRoot.children.length > 4) toastRoot.firstElementChild.remove();
    /* 报错正文现在带“谁占了端口、下一步怎么做”的可操作说明，3.4 秒根本读不完。
       错误类提示按长度延长停留时间，鼠标悬停时暂停、移开后补一段，点一下即可关闭。 */
    const dismiss = () => {
      if (el.dataset.leaving) return;
      el.dataset.leaving = '1';
      clearTimeout(timer);
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 240);
    };
    const baseTtl = type === 'danger' || type === 'warn'
      ? Math.min(18000, 5200 + String(text || '').length * 55)
      : 3400;
    let timer = setTimeout(dismiss, baseTtl);
    let extra = null;
    el.addEventListener('mouseenter', () => { clearTimeout(timer); if (extra) clearTimeout(extra); });
    el.addEventListener('mouseleave', () => { extra = setTimeout(dismiss, Math.min(baseTtl, 6000)); });
    el.addEventListener('click', dismiss);
  }

  /* ---------------- Modal / drawer ---------------- */

  let modalCloseHandler = null;
  let packetDrawerGeneration = 0;
  let packetDrawerId = '';
  function openModal(opts) {
    closeModal();
    closeDrawer();
    hideLanimNavTip();
    modalCloseHandler = typeof opts.onClose === 'function' ? opts.onClose : null;
    modalRoot.innerHTML = '<div class="overlay">' +
      '<div class="modal ' + (opts.wide ? 'wide' : '') + ' ' + (opts.narrow ? 'narrow' : '') + '">' +
        '<div class="modal-head"><div><h3>' + esc(opts.title) + '</h3>' +
          (opts.sub ? '<p class="modal-sub">' + esc(opts.sub) + '</p>' : '') +
        '</div><button class="icon-btn" data-action="close-modal" title="关闭">' + icon('close') + '</button></div>' +
        '<div class="modal-body">' + opts.body + '</div>' +
        (opts.footer ? '<div class="modal-foot">' + opts.footer + '</div>' : '') +
      '</div></div>';
    const first = modalRoot.querySelector('.modal-body input:not([type=checkbox]):not([type=file]), .modal-body select, .modal-body textarea');
    if (first) setTimeout(() => { try { first.focus({ preventScroll: true }); } catch (e) {} }, 60);
  }

  function closeModal() {
    if (modalRoot) modalRoot.innerHTML = '';
    confirmCallback = null;
    const onClose = modalCloseHandler;
    modalCloseHandler = null;
    if (onClose) { try { onClose(); } catch { } }
    /* 弹窗打开期间实时事件只改状态不重绘，关掉后要补一次绘制，否则背后页面停在打开弹窗那一刻。 */
    if (isReal) scheduleRealRender([]);
  }

  function openDrawer(opts) {
    closeModal();
    hideLanimNavTip();
    modalRoot.innerHTML = '<div class="drawer-overlay"></div>' +
      '<aside class="drawer">' +
        '<div class="drawer-head"><div><h3 style="margin:0;font-size:15px;letter-spacing:-.015em">' + opts.title + '</h3>' +
        (opts.sub ? '<p class="modal-sub">' + opts.sub + '</p>' : '') + '</div>' +
        '<button class="icon-btn" data-action="close-drawer" title="关闭">' + icon('close') + '</button></div>' +
        '<div class="drawer-body">' + opts.body + '</div>' +
        (opts.footer ? '<div class="drawer-foot">' + opts.footer + '</div>' : '') +
      '</aside>';
  }

  function closeDrawer() {
    packetDrawerGeneration++;
    packetDrawerId = '';
    if (!modalRoot || !modalRoot.querySelector('.drawer')) return;
    modalRoot.innerHTML = '';
    /* 和 closeModal 一样：抽屉打开期间实时事件被压住，关掉后补一次绘制。 */
    if (isReal) scheduleRealRender([]);
  }

  function openConfirm(opts) {
    openModal({
      title: opts.title || '请确认操作',
      sub: opts.sub || '',
      narrow: true,
      body: '<div class="mini-note">' + icon(opts.danger ? 'alert' : 'info') + '<span>' + (opts.html != null ? opts.html : esc(opts.text || '')) + '</span></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button>' +
        '<button class="btn ' + (opts.danger ? 'danger' : 'primary') + '" data-action="confirm-yes">' + esc(opts.confirmText || '确认') + '</button>'
    });
    confirmCallback = opts.onConfirm || null;
  }

  function fieldVal(name, root) {
    const el = (root || modalRoot).querySelector('[data-role="' + name + '"]');
    if (!el) return '';
    return el.type === 'checkbox' ? el.checked : el.value;
  }

  /* ---------------- Clipboard / download ---------------- */

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    ta.remove();
  }

  function copyText(text, label) {
    if (!text) return;
    const done = () => toast('已复制', label || '内容已复制到剪贴板。', 'ok');
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(String(text)).then(done).catch(() => { fallbackCopy(String(text)); done(); });
    } else {
      fallbackCopy(String(text));
      done();
    }
  }

  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  function downloadText(filename, text, type) {
    downloadBlob(filename, new Blob([text], { type: type || 'text/plain;charset=utf-8' }));
  }

  /* ---------------- Command palette ---------------- */

  function buildPaletteCommands() {
    const cmds = [];
    NAV.forEach(group => {
      visibleNavItems(group.items).forEach(item => {
        cmds.push({
          group: '跳转模块',
          title: PAGES[item.id].title,
          path: group.label + ' / ' + item.label,
          icon: item.icon,
          run: () => navigate(item.id)
        });
      });
    });
    cmds.push({ group: '跳转模块', title: '设置', path: '系统 / 偏好设置', icon: 'settings', run: () => navigate('settings') });
    cmds.push({
      group: '快捷操作',
      title: state.capture ? '停止报文捕获' : '开始报文捕获',
      path: '抓取实时流量并写入缓冲区',
      icon: 'capture',
      kbd: 'F8',
      run: () => setCapture(!state.capture)
    });
    cmds.push({ group: '快捷操作', title: '新建终端会话', path: 'SSH / Telnet / COM', icon: 'terminal', kbd: 'Ctrl T', run: openNewSessionModal });
    cmds.push({ group: '快捷操作', title: '新建端口映射', path: '本机端口转发到目标地址', icon: 'map', run: () => navigateThen('portmap', openMappingModal) });
    cmds.push({ group: '快捷操作', title: '添加静态路由', path: '编辑本机 IPv4 路由表', icon: 'route', run: () => navigateThen('routes', openRouteModal) });
    cmds.push({ group: '快捷操作', title: '导出捕获报文', path: '生成演示 pcap 文件', icon: 'download', run: exportCapture });
    cmds.push({ group: '快捷操作', title: '刷新当前视图', path: '重新采样当前模块数据', icon: 'refresh', kbd: 'F5', run: refreshCurrent });
    cmds.push({ group: '外观与帮助', title: '切换深浅主题', path: '当前：' + (state.theme === 'dark' ? '深空引擎' : '浅色工作台'), icon: 'theme', kbd: 'Ctrl ⇧ L', run: toggleTheme });
    return cmds;
  }

  function renderPaletteResults() {
    const box = document.getElementById('palette-results');
    if (!box) return;
    let html = '';
    let group = '';
    paletteFiltered.forEach((c, i) => {
      if (c.group !== group) {
        group = c.group;
        html += '<div class="palette-group-label">' + esc(group) + '</div>';
      }
      html += '<button class="palette-item ' + (i === state.paletteIndex ? 'selected' : '') + '" data-action="palette-run" data-index="' + i + '">' +
        '<span class="p-icon">' + icon(c.icon || 'search') + '</span>' +
        '<span class="p-main"><span class="p-title">' + esc(c.title) + '</span><span class="p-path">' + esc(c.path || '') + '</span></span>' +
        (c.kbd ? '<kbd>' + esc(c.kbd) + '</kbd>' : '') +
      '</button>';
    });
    if (!paletteFiltered.length) {
      html = '<div class="empty" style="padding:28px 20px"><div class="empty-title">没有匹配的命令</div><div class="empty-text">试试搜索模块名、IP 或操作关键词。</div></div>';
    }
    box.innerHTML = html;
    const selected = box.querySelector('.palette-item.selected');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
  }

  function filterPalette() {
    const q = (state.paletteQuery || '').trim().toLowerCase();
    paletteFiltered = paletteCommandsList.filter(c => (c.title + ' ' + c.path + ' ' + c.group).toLowerCase().includes(q));
    if (state.paletteIndex >= paletteFiltered.length) state.paletteIndex = Math.max(0, paletteFiltered.length - 1);
    renderPaletteResults();
  }

  function openPalette() {
    paletteOpen = true;
    state.paletteQuery = '';
    state.paletteIndex = 0;
    paletteCommandsList = buildPaletteCommands();
    paletteFiltered = paletteCommandsList.slice();
    paletteRoot.innerHTML = '<div class="palette-overlay"><div class="palette">' +
      '<div class="palette-search">' + icon('search') + '<input id="palette-input" placeholder="搜索模块、操作或设置…" autocomplete="off" spellcheck="false"><kbd>ESC</kbd></div>' +
      '<div class="palette-results" id="palette-results"></div>' +
      '<div class="palette-foot"><span><kbd>↑↓</kbd> 选择</span><span><kbd>↵</kbd> 打开</span><span style="margin-left:auto">NetDeck 命令面板</span></div>' +
    '</div></div>';
    renderPaletteResults();
    const input = document.getElementById('palette-input');
    if (!input) return;
    input.addEventListener('input', () => {
      state.paletteQuery = input.value;
      state.paletteIndex = 0;
      filterPalette();
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (paletteFiltered.length) {
          state.paletteIndex = (state.paletteIndex + 1) % paletteFiltered.length;
          renderPaletteResults();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (paletteFiltered.length) {
          state.paletteIndex = (state.paletteIndex - 1 + paletteFiltered.length) % paletteFiltered.length;
          renderPaletteResults();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runPaletteIndex(state.paletteIndex);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePalette();
      }
    });
    input.focus();
  }

  function closePalette() {
    if (!paletteOpen) return;
    paletteOpen = false;
    if (paletteRoot) paletteRoot.innerHTML = '';
    if (isReal) scheduleRealRender([]);
  }

  function runPaletteIndex(i) {
    const cmd = paletteFiltered[i];
    if (!cmd) return;
    closePalette();
    setTimeout(() => { try { cmd.run(); } catch (e) { toast('操作失败', String(e.message || e), 'danger'); } }, 20);
  }

  /* ---------------- Capture ---------------- */

  const packetTemplates = [
    () => ({ src: '10.46.250.20', dst: '192.168.100.23', proto: 'TLSv1.3', protoClass: 'tcp', colorKey: 'tls', len: 1434, info: 'Application Data', srcPort: 443, dstPort: 50022, ttl: 61 }),
    () => ({ src: '192.168.100.23', dst: '10.46.250.20', proto: 'TCP', protoClass: 'tcp', colorKey: '', len: 66, info: (50022 + Math.floor(Math.random() * 200)) + ' → 443 [ACK] Seq=1 Ack=1 Win=2052 Len=0', srcPort: 50221, dstPort: 443, ttl: 128 }),
    () => ({ src: '192.168.100.23', dst: '8.8.8.8', proto: 'DNS', protoClass: 'udp', colorKey: 'dns', len: 80, info: 'Standard query 0x' + Math.floor(Math.random() * 65535).toString(16).padStart(4, '0') + ' A api.example.com', srcPort: 52344, dstPort: 53, ttl: 128 }),
    () => ({ src: '8.8.8.8', dst: '192.168.100.23', proto: 'DNS', protoClass: 'udp', colorKey: 'dns', len: 96, info: 'Standard query response 0x5a21 A api.example.com A 93.184.216.34', srcPort: 53, dstPort: 52344, ttl: 118 }),
    () => ({ src: '192.168.100.1', dst: '192.168.100.23', proto: 'ICMP', protoClass: 'icmp', colorKey: 'icmp', len: 98, info: 'Echo (ping) reply  id=0x0012, seq=' + (1 + Math.floor(Math.random() * 32)) + '/' + (256 + Math.floor(Math.random() * 32)) + ', ttl=64', srcPort: null, dstPort: null, ttl: 64 }),
    () => ({ src: '192.168.100.23', dst: '224.0.0.251', proto: 'MDNS', protoClass: 'udp', colorKey: 'dns', len: 74, info: 'Standard query 0x0000 PTR _ipp._tcp.local', srcPort: 5353, dstPort: 5353, ttl: 255 }),
    () => ({ src: '192.168.100.20', dst: '192.168.100.23', proto: 'SMB2', protoClass: 'tcp', colorKey: '', len: 254, info: 'Negotiate Protocol Response', srcPort: 445, dstPort: 50210, ttl: 128 }),
    () => ({ src: '192.168.100.23', dst: '239.255.255.250', proto: 'SSDP', protoClass: 'udp', colorKey: 'udp', len: 181, info: 'M-SEARCH * HTTP/1.1', srcPort: 52348, dstPort: 1900, ttl: 2 }),
    () => ({ src: '93.184.216.34', dst: '192.168.100.23', proto: 'TCP', protoClass: 'tcp', colorKey: '', len: 1434, info: '80 → 52346 [ACK] Seq=1 Ack=285 Win=65535 Len=1380', srcPort: 80, dstPort: 52346, ttl: 118 }),
    () => ({ src: '192.168.100.23', dst: '10.46.250.30', proto: 'ISAKMP', protoClass: 'udp', colorKey: 'udp', len: 296, info: 'Identity Protection (Main Mode)', srcPort: 500, dstPort: 500, ttl: 64 }),
    () => ({ src: '10.46.250.30', dst: '192.168.100.23', proto: 'ISAKMP', protoClass: 'udp', colorKey: 'udp', len: 188, info: 'Quick Mode', srcPort: 500, dstPort: 500, ttl: 64 }),
    () => ({ src: '192.168.100.23', dst: '10.46.250.1', proto: 'NTP', protoClass: 'udp', colorKey: 'udp', len: 90, info: 'NTPv4 client', srcPort: 123, dstPort: 123, ttl: 64 }),
    () => ({ src: '192.168.100.1', dst: '192.168.100.23', proto: 'NTP', protoClass: 'udp', colorKey: 'udp', len: 90, info: 'NTPv4 server, stratum 2', srcPort: 123, dstPort: 123, ttl: 64 }),
    () => ({ src: '0.0.0.0', dst: '255.255.255.255', proto: 'DHCP', protoClass: 'udp', colorKey: 'dhcp', len: 342, info: 'DHCP Discover - Transaction ID 0x' + Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0'), srcPort: 68, dstPort: 67, ttl: 128 }),
    () => ({ src: '192.168.100.23', dst: '10.46.250.20', proto: 'TLSv1.3', protoClass: 'tcp', colorKey: 'tls', len: 583, info: 'Client Hello · SNI=api.example.com', srcPort: 50128, dstPort: 443, ttl: 128 }),
    () => ({ src: '192.168.100.23', dst: '142.250.71.14', proto: 'QUIC', protoClass: 'udp', colorKey: 'udp', len: 1292, info: 'Initial', srcPort: 54211, dstPort: 443, ttl: 128 }),
    () => ({ src: '10.46.250.20', dst: '192.168.100.23', proto: 'TCP', protoClass: 'tcp', colorKey: 'rst', len: 54, info: '443 → 50128 [RST, ACK] Seq=1 Ack=1 Win=0 Len=0', srcPort: 443, dstPort: 50128, ttl: 61 }),
    () => ({ src: '192.168.100.23', dst: '93.184.216.34', proto: 'HTTP', protoClass: 'tcp', colorKey: 'http', len: 372, info: 'GET / HTTP/1.1', srcPort: 52346, dstPort: 80, ttl: 128 })
  ];

  function nextPacketId() {
    return state.capturePackets.reduce((n, p) => Math.max(n, Number(p.id) || 0), 0) + 1;
  }

  function pushCapturePacket() {
    const factory = packetTemplates[Math.floor(Math.random() * packetTemplates.length)];
    const p = factory();
    p.id = nextPacketId();
    p.time = packetTime();
    state.capturePackets.push(p);
    if (state.capturePackets.length > 400) state.capturePackets.shift();
    updateCaptureBadge();
    if (state.page === 'capture') {
      const tbody = document.getElementById('capture-rows');
      if (tbody) tbody.innerHTML = Pages.captureRows(state);
      const count = document.getElementById('capture-count');
      if (count) count.textContent = state.capturePackets.length;
      const visible = document.getElementById('capture-visible');
      if (visible) visible.textContent = Pages._filteredPackets(state).length;
      const wrap = tbody ? tbody.closest('.table-wrap') : null;
      if (wrap) wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function setCapture(on) {
    if (on === state.capture) {
      if (on) toast('捕获已在运行', '新的报文会持续追加到缓冲区。', 'info');
      return;
    }
    if (isReal) {
      if (on && !realAvailable('capture')) {
        toast('实时抓包不可用', explainUnavailable('capture'), 'warn');
        return;
      }
      if (on && !state.captureIface) {
        toast('请先选择网卡', '实时捕获必须绑定一个具体接口。', 'warn');
        return;
      }
      const method = on ? 'capture.start' : 'capture.stop';
      const params = on ? { adapterId: state.captureIface, filter: state.captureBpf } : {};
      callReal(method, params, {
        success: on ? '开始捕获' : '捕获已停止',
        successText: on ? '已在所选接口启动 Npcap 捕获。' : '缓冲区中的报文仍可导出与回放。'
      }).then(result => {
        if (!result.ok || !result.data) return;
        applyCaptureState(result.data);
        render({ preserveFocus: true });
      });
      return;
    }
    if (on) {
      state.capture = true;
      if (timers.capture) clearInterval(timers.capture);
      timers.capture = setInterval(pushCapturePacket, 900);
      renderNav();
      toast('开始捕获', '正在监听流量，报文会实时写入缓冲区。', 'ok');
    } else {
      state.capture = false;
      if (timers.capture) clearInterval(timers.capture);
      timers.capture = null;
      renderNav();
      toast('捕获已停止', '缓冲区中共 ' + state.capturePackets.length + ' 个报文。', 'warn');
    }
    if (state.page === 'capture' || state.page === 'overview') render();
  }

  function refreshCaptureRowsOnly() {
    if (state.page !== 'capture') return;
    const tbody = document.getElementById('capture-rows');
    if (tbody) tbody.innerHTML = Pages.captureRows(state);
    const visible = document.getElementById('capture-visible');
    if (visible) visible.textContent = Pages._filteredPackets(state).length;
  }

  function packetBytes(p) {
    const total = Math.min(Number(p.len) || 64, 160);
    const bytes = [];
    for (let i = 0; i < total; i++) {
      bytes.push((Number(p.id) * 37 + i * 17 + String(p.src || 'x').charCodeAt(0)) % 256);
    }
    return bytes;
  }

  function hexDump(bytes) {
    let html = '';
    for (let i = 0; i < bytes.length; i += 16) {
      const chunk = bytes.slice(i, i + 16);
      const hex = chunk.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ').replace(/^(.{23}) (.{23})/, '$1  $2');
      const ascii = chunk.map(b => b >= 32 && b < 127 ? String.fromCharCode(b) : '.').join('');
      html += '<span class="hex-offset">' + i.toString(16).padStart(4, '0').toUpperCase() + '</span>  <span class="hex-byte">' + hex + '</span>  <span class="hex-ascii">' + esc(ascii) + '</span>\n';
    }
    return html;
  }

  function bytesFromHex(hex) {
    const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
    const out = [];
    for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.substr(i, 2), 16));
    return out;
  }

  /* The protocol tree only shows fields the engine actually parsed — no
     invented offsets. */
  function protocolTree(p) {
    const lines = [];
    lines.push('Frame ' + p.id + ' · ' + (p.wireLen || p.len || 0) + ' bytes on wire · ' + (p.time || '—'));
    lines.push('Link  Ethernet II');
    const network = [];
    network.push('Src  ' + (p.src || '—'));
    network.push('Dst  ' + (p.dst || '—'));
    if (p.ttl != null) network.push('TTL  ' + p.ttl);
    lines.push('Net   ' + (p.protoClass || p.proto || 'IPv4'));
    network.forEach((line, i) => lines.push('      ' + (i === 0 ? '' : '· ') + line));
    if (p.srcPort != null || p.dstPort != null) {
      lines.push('Trans ' + (p.proto || '—') + '  ' + (p.srcPort != null ? p.srcPort : '?') + ' → ' + (p.dstPort != null ? p.dstPort : '?'));
    }
    lines.push('Info  ' + (p.info || '—'));
    return lines.join('\n');
  }

  function renderPacketDrawer(p, real, missingReason) {
    if (!p) return;
    const bytes = real && !missingReason ? bytesFromHex(p.bytesHex) : (real ? [] : packetBytes(p));
    const note = missingReason
      ? '<div class="mini-note" style="margin-top:12px">' + icon('alert') + '<span>' + esc(missingReason) + '</span></div>'
      : (real ? '' : '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>浏览器演示模式：报文内容由本地生成，Windows 桌面版显示 Npcap 实际捕获的字节。</span></div>');
    openDrawer({
      title: esc(p.proto || '报文') + ' · ' + esc(String(p.info || '').slice(0, 42)),
      sub: 'Packet #' + p.id + ' · ' + esc(p.time || '—') + ' · ' + (p.wireLen || p.len || bytes.length) + ' bytes',
      body: '<div class="row-between" style="margin-bottom:12px"><span class="batchrow-badges"><span class="badge accent">' + esc(p.proto || '—') + '</span><span class="badge plain">' + esc(p.src || '—') + '</span><span class="muted">→</span><span class="badge plain">' + esc(p.dst || '—') + '</span></span><span class="mono xs muted">' + (p.len || bytes.length) + ' B</span></div>' +
        '<div class="info-grid">' +
          '<div class="info-row"><span class="k">源地址</span><span class="v">' + esc(p.src || '—') + '</span></div>' +
          '<div class="info-row"><span class="k">目的地址</span><span class="v">' + esc(p.dst || '—') + '</span></div>' +
          '<div class="info-row"><span class="k">协议</span><span class="v">' + esc(p.proto || '—') + '</span></div>' +
          '<div class="info-row"><span class="k">端口</span><span class="v">' + (p.srcPort != null ? p.srcPort + ' → ' + p.dstPort : '—') + '</span></div>' +
          '<div class="info-row"><span class="k">TTL</span><span class="v">' + (p.ttl == null ? '—' : p.ttl) + '</span></div>' +
          '<div class="info-row"><span class="k">捕获时间</span><span class="v">' + esc(p.time || '—') + '</span></div>' +
        '</div>' +
        '<div class="fieldset-title" style="margin-top:17px">协议树</div>' +
        '<pre class="packet-tree">' + esc(protocolTree(p)) + '</pre>' +
        '<div class="fieldset-title" style="margin-top:17px">十六进制</div>' +
        '<div class="hex-view" style="max-height:260px;overflow:auto">' + (bytes.length ? hexDump(bytes) : '<span class="muted">无内容</span>') + '</div>' +
        note,
      footer: '<button class="btn" data-action="copy-packet-hex" data-id="' + esc(p.id) + '">' + icon('copy') + '复制 HEX</button>' +
        '<button class="btn primary" data-action="close-drawer">关闭</button>'
    });
  }

  function openPacketDrawer(id) {
    const generation = ++packetDrawerGeneration;
    packetDrawerId = String(id);
    if (isReal) {
      const row = state.capturePackets.find(x => String(x.id) === String(id));
      callReal('capture.packet', { id }, { silent: true, errorTitle: '无法读取报文内容' }).then(result => {
        if (generation !== packetDrawerGeneration || packetDrawerId !== String(id) || state.page !== 'capture' ||
            !modalRoot.querySelector('.drawer') || !state.capturePackets.some(x => String(x.id) === String(id))) return;
        if (!result.ok || !result.data) {
          if (row) renderPacketDrawer(row, true, '无法读取该报文的字节内容：' + (result.error || '报文可能已被缓冲区淘汰，仅显示已解析的头部信息。'));
          return;
        }
        renderPacketDrawer(Object.assign({}, row, result.data), true);
      });
      return;
    }
    renderPacketDrawer(state.capturePackets.find(x => String(x.id) === String(id)), false);
  }

  function buildFrame(p) {
    const frame = [];
    const macToBytes = mac => {
      const parts = String(mac || '').split(/[-:]/).filter(Boolean).slice(0, 6);
      while (parts.length < 6) parts.push('00');
      return parts.map(v => parseInt(v, 16) & 255);
    };
    const srcMac = macToBytes((M.ADAPTERS[0] || {}).mac);
    const dstMac = p.proto === 'ARP' ? [255, 255, 255, 255, 255, 255] : [255, 255, 255, 255, 255, 255];
    frame.push.apply(frame, dstMac);
    frame.push.apply(frame, srcMac);
    const isArp = p.proto === 'ARP';
    frame.push(isArp ? 0x08 : 0x08, isArp ? 0x06 : 0x00);
    const srcIP = parseIP(p.src) || [192, 168, 100, 23];
    const dstIP = parseIP(p.dst) || [192, 168, 100, 1];
    if (isArp) {
      frame.push(0, 1, 8, 0, 6, 4, 0, 1);
      frame.push.apply(frame, srcMac);
      frame.push.apply(frame, srcIP);
      frame.push(0, 0, 0, 0, 0, 0);
      frame.push.apply(frame, dstIP);
    } else {
      const proto = p.proto === 'IGMP' ? 2 : String(p.protoClass || '').toLowerCase() === 'tcp' ? 6 : String(p.protoClass || '').toLowerCase() === 'icmp' ? (p.proto === 'ICMPv6' ? 58 : 1) : 17;
      const payloadLen = 16;
      frame.push(0x45, 0, 0, 20 + payloadLen, 0x1a, 0x2b, 0x40, 0, 64, proto, 0, 0);
      frame.push.apply(frame, srcIP);
      frame.push.apply(frame, dstIP);
      for (let i = 0; i < payloadLen; i++) frame.push((i * 23 + 7) & 255);
    }
    while (frame.length < 60) frame.push(0);
    return frame;
  }

  function exportCapture() {
    if (isReal) {
      if (!state.capturePackets.length) {
        toast('没有可导出的报文', '请先开始捕获或打开一个抓包文件。', 'warn');
        return;
      }
      callReal('capture.export', {}, {}).then(result => {
        if (!result.ok || !result.data || result.data.cancelled) return;
        toast('pcap 已导出', result.data.packets + ' 个报文 · ' + result.data.file, 'ok');
      });
      return;
    }
    if (!state.capturePackets.length) {
      toast('没有可导出的报文', '请先开始捕获或载入演示数据。', 'warn');
      return;
    }
    const packets = state.capturePackets.slice(-200);
    const frames = packets.map(buildFrame);
    const total = 24 + frames.reduce((n, f) => n + 16 + f.length, 0);
    const buffer = new ArrayBuffer(total);
    const dv = new DataView(buffer);
    let off = 0;
    const u32 = v => { dv.setUint32(off, v, true); off += 4; };
    const u16 = v => { dv.setUint16(off, v, true); off += 2; };
    u32(0xa1b2c3d4); u16(2); u16(4); u32(0); u32(0); u32(65535); u32(1);
    const baseTs = Math.floor(Date.now() / 1000);
    packets.forEach((p, i) => {
      const frame = frames[i];
      u32(baseTs - packets.length + i);
      u32((i * 137000) % 1000000);
      u32(frame.length);
      u32(frame.length);
      new Uint8Array(buffer, off, frame.length).set(frame);
      off += frame.length;
    });
    downloadBlob('ipop-capture-' + stamp() + '.pcap', new Blob([buffer], { type: 'application/vnd.tcpdump.pcap' }));
    toast('pcap 已导出', packets.length + ' 个报文 · 演示帧数据。', 'ok');
  }

  /* ---------------- Bindings / routes / MAC ---------------- */

  /* 多地址绑定：与后端 range.js 保持相同的步长/上限规则（1-255，最多 256
     个）。仅用于界面校验与演示模式；真实写入由 New-NetIPAddress 批量执行。 */
  function bindRangeList() {
    const first = parseIP(state.bindStart);
    const last = parseIP(state.bindEnd);
    const raw = parseInt(state.bindStep, 10);
    const step = Number.isFinite(raw) ? Math.max(1, Math.min(255, raw)) : 1;
    if (!first || !last) return { error: '请填写有效的起始与终止 IP 地址。' };
    const start = ipNumber(first);
    const end = ipNumber(last);
    if (end < start) return { error: '终止地址不能小于起始地址。' };
    const count = Math.floor((end - start) / step) + 1;
    if (count > 256) return { error: '单次最多绑定 256 个地址（当前 ' + count + ' 个）。' };
    const ips = [];
    for (let n = start; n <= end; n += step) ips.push(ipText(n));
    return { ips, step, count };
  }

  function applyBindingRange() {
    const mask = String(state.bindMask || '').trim();
    const range = bindRangeList();
    if (range.error) {
      toast('地址范围无效', range.error, 'warn');
      return;
    }
    if (!parseIP(mask)) {
      toast('子网掩码无效', '请输入合法的 IPv4 子网掩码，例如 255.255.255.0。', 'warn');
      return;
    }
    if (!state.bindAdapter) {
      toast('请选择网卡', '绑定地址必须指定一个具体接口。', 'warn');
      return;
    }
    if (isReal) {
      if (!realAvailable('mutation')) {
        toast('无法写入系统地址', explainUnavailable('mutation'), 'warn');
        return;
      }
      callReal('binding.addRange', {
        adapterId: state.bindAdapter,
        start: state.bindStart.trim(),
        end: state.bindEnd.trim(),
        step: range.step,
        mask
      }, { silent: true, errorTitle: '批量绑定失败' }).then(result => {
        if (!result.ok) {
          toast('批量绑定失败', result.error || '未写入任何地址。', 'danger');
          refreshReal();
          return;
        }
        const data = result.data || {};
        const added = Array.isArray(data.added) ? data.added.length : 0;
        const failed = Array.isArray(data.failed) ? data.failed.length : 0;
        const skipped = Array.isArray(data.skipped) ? data.skipped.length : 0;
        toast(added ? '批量绑定完成' : '没有新增地址',
          '成功 ' + added + ' · 失败 ' + failed + ' · 已存在跳过 ' + skipped + '（共 ' + (data.total || range.count) + ' 个）',
          failed ? 'warn' : 'ok');
        refreshReal();
      });
      return;
    }
    const adapter = adapterList().find(a => a.id === state.bindAdapter);
    const adapterName = adapter ? adapter.name : '自定义网卡';
    let added = 0;
    range.ips.forEach(ip => {
      if (state.bindings.some(b => b.ip === ip && b.adapter === adapterName)) return;
      state.bindings.unshift({ ip, mask, adapter: adapterName, kind: '静态', active: true });
      added += 1;
    });
    render();
    toast(added ? '批量绑定已应用' : '没有新增地址',
      added + ' 个地址 → ' + (adapter ? adapter.short : '目标网卡') + '，其余已存在。', added ? 'ok' : 'warn');
  }

  function applyBinding() {
    if (state.bindMode === 'multi') { applyBindingRange(); return; }
    const ip = String(state.bindIp || '').trim();
    const mask = String(state.bindMask || '').trim();
    if (!parseIP(ip) || !parseIP(mask)) {
      toast('地址格式无效', '请填写合法的 IPv4 地址与子网掩码。', 'warn');
      return;
    }
    if (isReal) {
      if (!realAvailable('mutation')) {
        toast('无法写入系统地址', explainUnavailable('mutation'), 'warn');
        return;
      }
      if (!state.bindAdapter) {
        toast('请选择网卡', '绑定地址必须指定一个具体接口。', 'warn');
        return;
      }
      callReal('binding.add', { adapterId: state.bindAdapter, ip, mask }, {
        success: 'IP 已绑定到系统',
        successText: '',
        errorTitle: 'IP 绑定失败'
      }).then(result => {
        if (!result.ok) return;
        refreshReal();
      });
      return;
    }
    const adapter = adapterList().find(a => a.id === state.bindAdapter);
    const adapterName = adapter ? adapter.name : '自定义网卡';
    let existing = state.bindings.find(b => b.ip === ip && b.adapter === adapterName);
    state.bindings.forEach(b => { if (b.adapter === adapterName) b.active = false; });
    if (existing) existing.active = true;
    else state.bindings.unshift({ ip, mask, adapter: adapterName, kind: '静态', active: true });
    if (adapter) {
      adapter.ip = ip;
      adapter.mask = mask;
      adapter.dhcp = false;
    }
    render();
    toast('IP 绑定已应用', ip + ' → ' + (adapter ? adapter.short : '目标网卡'), 'ok');
  }

  function adapterCurrentAddresses(adapter) {
    if (Array.isArray(adapter.ipv4) && adapter.ipv4.length) return adapter.ipv4;
    if (adapter.ip && adapter.ip !== '—') {
      return [{ ip: adapter.ip, mask: adapter.mask, kind: adapter.dhcp ? 'DHCP' : '静态', primary: true }];
    }
    return [];
  }

  function maskIsContiguous(mask) {
    const parts = parseIP(mask);
    if (!parts) return false;
    const calc = Pages._calc;
    return !!(calc && calc.prefixFromMask && calc.prefixFromMask(ipNumber(parts)) != null);
  }

  function addBindDraftRow() {
    if (!state.bindAdapter) {
      toast('请选择网卡', '添加地址前需要指定目标接口。', 'warn');
      return;
    }
    state.bindDraft.push({
      id: 'd' + state.bindDraftSeq++,
      ip: '',
      mask: '255.255.255.0'
    });
    render();
    const inputs = document.querySelectorAll('[data-role="bind-draft-ip"]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }

  function generateBindDraft() {
    const mask = String(state.bindMask || '').trim();
    const range = bindRangeList();
    if (range.error) {
      toast('地址范围无效', range.error, 'warn');
      return;
    }
    if (!maskIsContiguous(mask)) {
      toast('子网掩码无效', '请输入连续的 IPv4 子网掩码，例如 255.255.255.0。', 'warn');
      return;
    }
    const adapter = activeAdapter(state.bindAdapter);
    const existing = new Set(adapterCurrentAddresses(adapter).map(item => item.ip));
    const draftSet = new Set(state.bindDraft.map(item => item.ip).filter(Boolean));
    let added = 0;
    range.ips.forEach(ip => {
      if (existing.has(ip) || draftSet.has(ip)) return;
      state.bindDraft.push({ id: 'd' + state.bindDraftSeq++, ip, mask });
      draftSet.add(ip);
      added += 1;
    });
    render();
    toast(added ? '已加入待应用列表' : '没有新增地址',
      added ? added + ' 个地址 · 点击“应用地址变更”写入系统' : '范围内地址都已在列表或本机地址表中。',
      added ? 'ok' : 'warn');
  }

  function applyBindDraft() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可写入的本机接口。', 'warn');
      return;
    }
    if (!stackAllows(4)) {
      toast('当前协议栈不含 IPv4', '“仅 IPv6”下不能添加 IPv4 地址，请先在 设置 → 常规 → 协议栈 中切换。', 'warn');
      return;
    }
    const entries = [];
    const seen = new Set(adapterCurrentAddresses(adapter).map(item => item.ip));
    for (const item of state.bindDraft) {
      const ip = String(item.ip || '').trim();
      const mask = String(item.mask || '').trim();
      if (!ip) continue;
      if (!parseIP(ip)) {
        toast('地址格式无效', (ip || '（空）') + ' 不是合法的 IPv4 地址。', 'warn');
        return;
      }
      if (!maskIsContiguous(mask)) {
        toast('子网掩码无效', ip + ' 的掩码必须连续，例如 255.255.255.0。', 'warn');
        return;
      }
      if (seen.has(ip)) {
        toast('地址重复', ip + ' 已存在于本机或待应用列表中。', 'warn');
        return;
      }
      seen.add(ip);
      entries.push({ ip, mask });
    }
    if (!entries.length) {
      toast('没有待应用的地址', '请先添加地址，或使用“批量生成”加入列表。', 'warn');
      return;
    }
    if (!isReal) {
      entries.forEach(entry => {
        if (!Array.isArray(adapter.ipv4)) adapter.ipv4 = [];
        adapter.ipv4.push({ ip: entry.ip, mask: entry.mask, kind: '静态', primary: false });
        state.bindings.unshift({ ip: entry.ip, mask: entry.mask, adapter: adapter.name, adapterId: adapter.id, kind: '静态', active: true, managed: true });
      });
      state.bindDraft = [];
      render();
      toast('地址已加入', entries.length + ' 个地址 → ' + adapter.short + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法写入系统地址', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('binding.apply', { adapterId: adapter.id, add: entries }, { silent: true, errorTitle: '应用地址失败' }).then(result => {
      if (!result.ok) {
        toast('应用地址失败', result.error || '未写入系统。', 'danger');
        return;
      }
      const data = result.data || {};
      const added = Array.isArray(data.added) ? data.added.length : 0;
      const failed = Array.isArray(data.failed) ? data.failed.length : 0;
      syncBindConfigFromAdapter(true);
      if (failed) {
        const failedIps = new Set((data.failed || []).map(item => String(item.ip || '')));
        state.bindDraft = entries
          .filter(entry => failedIps.has(entry.ip))
          .map(entry => ({ id: 'd' + state.bindDraftSeq++, ip: entry.ip, mask: entry.mask }));
      }
      render();
      refreshReal();
      toast(added ? '地址已应用' : '没有新增地址',
        '成功 ' + added + ' · 失败 ' + failed + (failed ? '；失败项已保留在待应用列表' : ''),
        failed ? 'warn' : 'ok');
    });
  }

  function bindPrimarySummary(data) {
    const parts = [];
    if (data && Array.isArray(data.restored) && data.restored.length) parts.push('已恢复 ' + data.restored.length + ' 个绑定地址');
    if (data && Array.isArray(data.restoreFailed) && data.restoreFailed.length) parts.push(data.restoreFailed.length + ' 个绑定地址未恢复');
    if (data && data.bindingNote) parts.push(String(data.bindingNote).replace(/。$/, ''));
    if (data && data.rebootRequired) parts.push('需要重启后生效');
    return parts.length ? ' · ' + parts.join(' · ') : '';
  }

  function applyBindPrimary() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const ip = String(state.bindPrimaryIp || '').trim();
    const mask = String(state.bindPrimaryMask || '').trim();
    if (!parseIP(ip)) {
      toast('主地址无效', '请输入合法的 IPv4 地址。', 'warn');
      return;
    }
    if (!maskIsContiguous(mask)) {
      toast('子网掩码无效', '子网掩码必须是连续的 1，例如 255.255.255.0。', 'warn');
      return;
    }
    const others = adapterCurrentAddresses(adapter).filter(row => !row.primary);
    if (others.some(row => row.ip === ip)) {
      toast('地址重复', ip + ' 已是该接口的辅助地址，不能同时作为主地址。', 'warn');
      return;
    }
    const switching = Boolean(adapter.dhcp);
    const currentIp = adapter.ip && adapter.ip !== '—' ? adapter.ip : '';
    const currentMask = adapter.mask && adapter.mask !== '—' ? adapter.mask : '';
    if (!switching && ip === currentIp && mask === currentMask) {
      toast('主地址未变化', ip + ' / ' + mask, 'warn');
      return;
    }
    const apply = () => {
      if (!isReal) {
        adapter.dhcp = false;
        adapter.ip = ip;
        adapter.mask = mask;
        if (!Array.isArray(adapter.ipv4)) adapter.ipv4 = [];
        const primary = adapter.ipv4.find(row => row.primary) || adapter.ipv4[0];
        if (primary) {
          primary.ip = ip;
          primary.mask = mask;
          primary.kind = '静态';
          primary.primary = true;
        } else {
          adapter.ipv4.push({ ip, mask, kind: '静态', primary: true });
        }
        const binding = state.bindings.find(item => item.adapterId === adapter.id && item.primary);
        if (binding) {
          binding.ip = ip;
          binding.mask = mask;
          binding.kind = '静态';
        }
        render();
        toast('主地址已更新', ip + ' / ' + mask + ' → ' + adapter.short + '（演示模式）', 'ok');
        return;
      }
      if (!realAvailable('mutation')) {
        toast('无法修改主地址', explainUnavailable('mutation'), 'warn');
        return;
      }
      callReal('adapter.primary', { adapterId: adapter.id, ip, mask }, { silent: true, errorTitle: '设置主地址失败' }).then(result => {
        if (!result.ok) {
          toast('设置主地址失败', result.error || '未写入系统。', 'danger');
          return;
        }
        const data = result.data || {};
        syncBindConfigFromAdapter(true);
        render();
        refreshReal();
        toast(data.rebootRequired ? '主地址已写入，需重启生效' : '主地址已更新',
          adapter.short + ' · ' + ip + ' / ' + mask + bindPrimarySummary(data),
          (data.restoreFailed && data.restoreFailed.length) || data.rebootRequired || data.bindingNote ? 'warn' : 'ok');
      });
    };
    openConfirm({
      title: switching ? '切换为静态地址？' : '修改主地址？',
      text: switching
        ? '当前 DHCP 地址会被替换为 ' + esc(ip) + ' / ' + esc(mask) + '，接口会切换为静态配置，网络会短暂中断。'
        : '将以 ' + esc(ip) + ' / ' + esc(mask) + ' 重建该接口的静态地址列表，其他辅助地址与默认网关会保留，网络可能短暂中断。',
      confirmText: switching ? '切换为静态' : '应用主地址',
      danger: true,
      onConfirm: () => {
        closeModal();
        apply();
      }
    });
  }

  function applyBindV6() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    if (!stackAllows(6)) {
      toast('当前协议栈不含 IPv6', '“仅 IPv4”下不能添加 IPv6 地址，请先在 设置 → 常规 → 协议栈 中切换。', 'warn');
      return;
    }
    const ip = String(state.bindV6Ip || '').trim().replace(/^\[|\]$/g, '');
    const prefixText = String(state.bindV6Prefix == null ? '' : state.bindV6Prefix).trim();
    const prefix = Number(prefixText);
    if (!isIPv6Text(ip)) {
      toast('IPv6 地址无效', '请填写完整的 IPv6 地址，例如 2001:db8::10。', 'warn');
      return;
    }
    /* Number('') === 0，空栏位不能当成 ::/0 前缀写进系统。 */
    if (!prefixText || !/^\d{1,3}$/.test(prefixText) || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
      toast('前缀长度无效', '前缀长度必须在 0 - 128 之间，常用 64。', 'warn');
      return;
    }
    if (Array.isArray(adapter.ipv6List) && adapter.ipv6List.some(item => String(item.ip).toLowerCase() === ip.toLowerCase())) {
      toast('地址已存在', adapter.short + ' 已拥有 ' + ip + '。', 'warn');
      return;
    }
    if (!isReal) {
      if (!Array.isArray(adapter.ipv6List)) adapter.ipv6List = [];
      adapter.ipv6List.push({ ip, mask: '/' + prefix, prefixLength: prefix, kind: '静态', primary: false, scope: 'global', temporary: false });
      adapter.ipv6 = adapter.ipv6 && adapter.ipv6 !== '—' ? adapter.ipv6 : ip;
      state.bindV6Ip = '';
      render();
      toast('IPv6 地址已添加（演示）', ip + '/' + prefix + ' → ' + adapter.short, 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法添加 IPv6 地址', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('binding.add', { adapterId: adapter.id, ip, prefixLength: prefix }, { success: 'IPv6 地址已写入系统', successText: ip + '/' + prefix, errorTitle: '添加 IPv6 地址失败' }).then(result => {
      if (!result.ok) return;
      state.bindV6Ip = '';
      refreshReal();
    });
  }

  function switchBindDhcp() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    if (adapter.dhcp) {
      toast('已是 DHCP 自动获取', adapter.short + ' 当前由 DHCP 管理。', 'warn');
      return;
    }
    openConfirm({
      title: '切换为 DHCP 自动获取？',
      text: '当前静态地址会被移除，由 DHCP 重新分配地址与网关；NetDeck 添加的地址会尽量恢复。网络会短暂中断。',
      confirmText: '切换为 DHCP',
      danger: true,
      onConfirm: () => {
        closeModal();
        if (!isReal) {
          adapter.dhcp = true;
          if (Array.isArray(adapter.ipv4)) {
            adapter.ipv4.forEach(row => { if (row.primary) row.kind = 'DHCP'; });
          }
          render();
          toast('已切换为 DHCP 自动获取', adapter.short + '（演示模式；实际地址由 DHCP 分配）', 'ok');
          return;
        }
        if (!realAvailable('mutation')) {
          toast('无法切换 DHCP', explainUnavailable('mutation'), 'warn');
          return;
        }
        callReal('adapter.dhcp', { adapterId: adapter.id }, { silent: true, errorTitle: '切换 DHCP 失败' }).then(result => {
          if (!result.ok) {
            toast('切换 DHCP 失败', result.error || '未写入系统。', 'danger');
            return;
          }
          const data = result.data || {};
          syncBindConfigFromAdapter(true);
          render();
          refreshReal();
          toast(data.rebootRequired ? '已切换为 DHCP，需重启生效' : '已切换为 DHCP 自动获取',
            adapter.short + ' · 地址与网关由 DHCP 下发' + bindPrimarySummary(data),
            (data.restoreFailed && data.restoreFailed.length) || data.rebootRequired || data.bindingNote ? 'warn' : 'ok');
        });
      }
    });
  }

  function applyBindDns() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const auto = !!state.bindDnsAuto;
    const servers = [];
    if (!auto) {
      for (const value of state.bindDnsServers) {
        const server = String(value || '').trim();
        if (!server) continue;
        if (!parseIP(server) && !isIPv6Text(server)) {
          toast('DNS 地址无效', server + ' 不是合法的 IPv4 / IPv6 地址。', 'warn');
          return;
        }
        if (!servers.includes(server)) servers.push(server);
      }
      if (!servers.length) {
        toast('需要 DNS 服务器', '手动模式至少填写一个 DNS 服务器，或切换为自动获取。', 'warn');
        return;
      }
      if (servers.length > 8) {
        toast('DNS 服务器过多', '最多配置 8 个 DNS 服务器。', 'warn');
        return;
      }
    }
    if (!isReal) {
      adapter.dnsAuto = auto;
      adapter.dnsServers = servers;
      adapter.dns = auto ? '自动获取（DHCP）' : servers.join(', ');
      render();
      toast('DNS 配置已更新', adapter.short + ' · ' + (auto ? '自动获取（DHCP）' : servers.join(', ')) + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法修改 DNS', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('adapter.dns', { adapterId: adapter.id, auto, servers }, { silent: true, errorTitle: 'DNS 配置失败' }).then(result => {
      if (!result.ok) {
        toast('DNS 配置失败', result.error || '未写入系统。', 'danger');
        return;
      }
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('DNS 配置已应用', adapter.short + ' · ' + (auto ? '自动获取（DHCP）' : servers.join(', ')), 'ok');
    });
  }

  function applyBindWins() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const primary = String(state.bindWinsPrimary || '').trim();
    const secondary = String(state.bindWinsSecondary || '').trim();
    if (primary && !parseIP(primary)) {
      toast('WINS 地址无效', '主 WINS 服务器必须是合法 IPv4 地址。', 'warn');
      return;
    }
    if (secondary && !parseIP(secondary)) {
      toast('WINS 地址无效', '备用 WINS 服务器必须是合法 IPv4 地址。', 'warn');
      return;
    }
    if (secondary && !primary) {
      toast('缺少主 WINS', '填写备用 WINS 前请先填写主 WINS。', 'warn');
      return;
    }
    if (!isReal) {
      adapter.winsServers = [primary, secondary].filter(Boolean);
      render();
      toast('WINS 配置已更新', adapter.short + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法修改 WINS', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('adapter.wins', { adapterId: adapter.id, primary, secondary }, { silent: true, errorTitle: 'WINS 配置失败' }).then(result => {
      if (!result.ok) {
        toast('WINS 配置失败', result.error || '未写入系统。', 'danger');
        return;
      }
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('WINS 配置已应用', primary ? [primary, secondary].filter(Boolean).join(', ') : adapter.short + ' · 已清空', 'ok');
    });
  }

  function applyBindMetric() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const metric = Number.parseInt(state.bindMetric, 10);
    if (!Number.isInteger(metric) || metric < 1 || metric > 9999) {
      toast('跃点无效', '接口跃点必须是 1 到 9999 之间的整数。', 'warn');
      return;
    }
    if (!isReal) {
      adapter.metric = metric;
      render();
      toast('接口跃点已更新', adapter.short + ' · ' + metric + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法修改跃点', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('adapter.metric', { adapterId: adapter.id, metric }, { silent: true, errorTitle: '跃点设置失败' }).then(result => {
      if (!result.ok) {
        toast('跃点设置失败', result.error || '未写入系统。', 'danger');
        return;
      }
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('接口跃点已应用', adapter.short + ' · ' + metric, 'ok');
    });
  }

  function applyBindNetbios() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const mode = Number(state.bindNetbios);
    if (![0, 1, 2].includes(mode)) {
      toast('NetBIOS 模式无效', '请选择默认、启用或禁用。', 'warn');
      return;
    }
    if (!isReal) {
      adapter.netbiosValue = mode;
      adapter.netbios = mode === 1 ? '已启用' : mode === 2 ? '已禁用' : '默认（跟随 DHCP）';
      render();
      toast('NetBIOS 配置已更新', adapter.short + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法修改 NetBIOS', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('adapter.netbios', { adapterId: adapter.id, mode }, { silent: true, errorTitle: 'NetBIOS 设置失败' }).then(result => {
      if (!result.ok) {
        toast('NetBIOS 设置失败', result.error || '未写入系统。', 'danger');
        return;
      }
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('NetBIOS 配置已应用', adapter.short + ' · ' + (mode === 1 ? '已启用' : mode === 2 ? '已禁用' : '默认（跟随 DHCP）'), 'ok');
    });
  }

  function applyBindSuffix() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const suffix = String(state.bindSuffix || '').trim();
    if (suffix && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(suffix)) {
      toast('DNS 后缀无效', '只能包含字母、数字、点和连字符。', 'warn');
      return;
    }
    if (!isReal) {
      adapter.dnsSuffix = suffix;
      render();
      toast('DNS 后缀已更新', adapter.short + (suffix ? ' · ' + suffix : ' · 已清空') + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法修改 DNS 后缀', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('adapter.suffix', { adapterId: adapter.id, suffix }, { silent: true, errorTitle: 'DNS 后缀设置失败' }).then(result => {
      if (!result.ok) {
        toast('DNS 后缀设置失败', result.error || '未写入系统。', 'danger');
        return;
      }
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('DNS 后缀已应用', adapter.short + (suffix ? ' · ' + suffix : ' · 已清空'), 'ok');
    });
  }

  function addBindGateway() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const gateway = String(state.bindGatewayIp || '').trim();
    const metric = Number.parseInt(state.bindGatewayMetric, 10);
    if (!parseIP(gateway)) {
      toast('网关地址无效', '请输入合法的 IPv4 网关地址。', 'warn');
      return;
    }
    if (!Number.isInteger(metric) || metric < 1 || metric > 9999) {
      toast('跃点无效', '网关跃点必须是 1 到 9999 之间的整数。', 'warn');
      return;
    }
    if (!isReal) {
      if (!Array.isArray(adapter.gateways)) adapter.gateways = [];
      adapter.gateways.push({ gateway, metric });
      adapter.gateway = adapter.gateways[0].gateway;
      state.routes.unshift({ id: 'demo-gw-' + gateway, dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, gateway, iface: adapter.short, ifIndex: adapter.ifIndex, metric, type: '默认', state: 'up' });
      state.bindGatewayIp = '';
      render();
      toast('默认网关已添加', gateway + ' · ' + adapter.short + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法添加网关', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('route.add', {
      dest: '0.0.0.0',
      mask: '0.0.0.0',
      prefixLength: 0,
      gateway,
      adapterId: adapter.id,
      type: '默认',
      metric
    }, { silent: true, errorTitle: '添加默认网关失败' }).then(result => {
      if (!result.ok) {
        toast('添加默认网关失败', result.error || '未写入系统。', 'danger');
        return;
      }
      state.bindGatewayIp = '';
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('默认网关已添加', gateway + ' · 跃点 ' + metric, 'ok');
    });
  }

  function addBindGateway6() {
    const adapter = activeAdapter(state.bindAdapter);
    if (!adapter.id) {
      toast('请选择网卡', '没有可配置的本机接口。', 'warn');
      return;
    }
    const gateway = String(state.bindGateway6Ip || '').trim().replace(/^\[|\]$/g, '');
    const metric = Number.parseInt(state.bindGateway6Metric, 10);
    if (!isIPv6Text(gateway)) {
      toast('网关地址无效', '请输入合法的 IPv6 网关地址，例如 fe80::1 或 2001:db8::1。', 'warn');
      return;
    }
    if (!Number.isInteger(metric) || metric < 1 || metric > 9999) {
      toast('跃点无效', '网关跃点必须是 1 到 9999 之间的整数。', 'warn');
      return;
    }
    if (!isReal) {
      if (!Array.isArray(adapter.ipv6Gateways)) adapter.ipv6Gateways = [];
      adapter.ipv6Gateways.push({ gateway, metric });
      adapter.ipv6Gateway = adapter.ipv6Gateways[0].gateway;
      state.routes.unshift({ id: 'demo-gw6-' + gateway, dest: '::', mask: '/0', prefixLength: 0, family: 6, gateway, iface: adapter.short, ifIndex: adapter.ifIndex, metric, type: '默认', state: 'up' });
      state.bindGateway6Ip = '';
      render();
      toast('IPv6 默认网关已添加', gateway + ' · ' + adapter.short + '（演示模式）', 'ok');
      return;
    }
    if (!realAvailable('mutation')) {
      toast('无法添加网关', explainUnavailable('mutation'), 'warn');
      return;
    }
    callReal('route.add', {
      dest: '::',
      prefixLength: 0,
      gateway,
      adapterId: adapter.id,
      type: '默认',
      metric
    }, { silent: true, errorTitle: '添加 IPv6 默认网关失败' }).then(result => {
      if (!result.ok) {
        toast('添加 IPv6 默认网关失败', result.error || '未写入系统。', 'danger');
        return;
      }
      state.bindGateway6Ip = '';
      syncBindConfigFromAdapter(true);
      refreshReal();
      toast('IPv6 默认网关已添加', gateway + ' · ' + adapter.short, 'ok');
    });
  }

  function removeBindGateway(routeId, gateway, family) {
    const adapter = activeAdapter(state.bindAdapter);
    const isV6 = Number(family) === 6 || String(gateway || '').includes(':');
    openConfirm({
      title: '删除默认网关？',
      html: '将删除 <strong>' + esc(gateway) + '</strong> 的' + (isV6 ? ' IPv6 ' : ' ') + '默认路由。如果这是当前唯一可用的出口，网络会立即中断。',
      confirmText: '删除网关',
      danger: true,
      onConfirm: () => {
        if (!isReal) {
          state.routes = state.routes.filter(r => String(r.id) !== String(routeId));
          if (isV6) {
            if (Array.isArray(adapter.ipv6Gateways)) {
              adapter.ipv6Gateways = adapter.ipv6Gateways.filter(item => item.gateway !== gateway);
              adapter.ipv6Gateway = adapter.ipv6Gateways[0] ? adapter.ipv6Gateways[0].gateway : '—';
            }
          } else if (Array.isArray(adapter.gateways)) {
            adapter.gateways = adapter.gateways.filter(item => item.gateway !== gateway);
            adapter.gateway = adapter.gateways[0] ? adapter.gateways[0].gateway : '—';
          }
          closeModal();
          render();
          toast('默认网关已删除', gateway + '（演示模式）', 'warn');
          return;
        }
        if (!realAvailable('mutation')) {
          closeModal();
          toast('无法删除网关', explainUnavailable('mutation'), 'warn');
          return;
        }
        callReal('route.remove', { id: routeId, force: true }, { silent: true, errorTitle: '删除默认网关失败' }).then(result => {
          closeModal();
          if (!result.ok) {
            toast('删除默认网关失败', result.error || '未写入系统。', 'danger');
            return;
          }
          syncBindConfigFromAdapter(true);
          refreshReal();
          toast('默认网关已删除', gateway, 'warn');
        });
      }
    });
  }

  function exportRoutes() {
    const header = '目标网络,子网掩码,网关,接口,度量,类型,状态';
    const rows = state.routes.map(r => [r.dest, r.mask, r.gateway, r.iface, r.metric, r.type, r.state === 'up' ? '启用' : '停用'].join(','));
    downloadText('ipop-routes-' + stamp() + '.csv', '\ufeff' + [header].concat(rows).join('\r\n'), 'text/csv;charset=utf-8');
    toast('路由表已导出', state.routes.length + ' 条记录 · CSV', 'ok');
  }

  function openRouteModal(route) {
    const adapters = adapterList();
    const stack = (state.settings || {}).ipStack === 'v6' ? 'v6' : (state.settings || {}).ipStack === 'dual' ? 'dual' : 'v4';
    const stackLabel = IP_STACK_LABELS[stack];
    const stackV4 = stack !== 'v6';
    const stackV6 = stack !== 'v4';
    const fallbackAdapter = adapters.find(a => a.id === (state.bindAdapter || state.adapter)) || adapters[0] || { id: '', short: '本机接口', gateway: '', ip: '—', state: 'down' };
    const selected = (route && (adapters.find(a => a.ifIndex === route.ifIndex) || adapters.find(a => a.short === route.iface) || adapters.find(a => a.id === route.adapterId))) || fallbackAdapter;
    const r = route || { dest: '', mask: stack === 'v6' ? '64' : '255.255.255.0', gateway: fallbackAdapter.gateway || '', iface: fallbackAdapter.short || '本机接口', metric: 25, type: '静态', state: 'up' };
    const typeOpts = ['静态', '默认', '直连', '组播', '广播'].map(t => '<option' + (r.type === t ? ' selected' : '') + '>' + t + '</option>').join('');
    const ifaceOpts = adapters.length
      ? adapters.map(a => '<option value="' + esc(a.id) + '"' + (a.id === selected.id ? ' selected' : '') + '>' + esc(a.short + ' · ' + a.ip + (a.state === 'up' ? '' : '（未连接）')) + '</option>').join('')
      : '<option value="">未检测到接口</option>';
    openModal({
      title: route ? '路由条目' : '添加路由',
      sub: '写入本机 ' + stackLabel + ' 路由表。错误的网关可能导致网络中断。',
      body: '<div class="form-grid">' +
        '<div class="field"><label class="label">目标网络</label><input class="input mono" data-role="route-dest" value="' + esc(r.dest) + '" placeholder="' + (stackV6 ? '2001:db8::' : '10.20.0.0') + '"></div>' +
        '<div class="field"><label class="label">子网掩码 / 前缀</label><input class="input mono" data-role="route-mask" value="' + esc(r.mask) + '" placeholder="' + (stack === 'v6' ? '64' : '255.255.255.0') + '"></div>' +
        '<div class="field"><label class="label">网关</label><input class="input mono" data-role="route-gateway" value="' + esc(r.gateway) + '" placeholder="' + (stack === 'v6' ? 'fe80::1' : '192.168.100.1') + '"></div>' +
        '<div class="field"><label class="label">接口</label><select class="select" data-role="route-iface">' + ifaceOpts + '</select></div>' +
        '<div class="field"><label class="label">度量值</label><div class="input-suffix"><input class="input mono" data-role="route-metric" value="' + esc(r.metric) + '"><span class="suffix">跃点</span></div></div>' +
        '<div class="field"><label class="label">类型</label><select class="select" data-role="route-type">' + typeOpts + '</select></div>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:14px">' + icon(isReal ? 'alert' : 'info') + '<span>' +
        (isReal ? '路由通过 Windows IP Helper / New-NetRoute 写入本机路由表，立即生效；接口使用此处选中的网卡。' : '浏览器演示模式：仅更新界面数据，不会写入系统路由表。') +
        (stack === 'dual' ? '' : '当前协议栈为“' + stackLabel + '”，其它地址族的目标与网关会被拒绝。') +
      '</span></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-route" data-id="' + (route ? route.id : '') + '">' + (route ? '关闭' : '添加路由') + '</button>'
    });
  }

  function saveRoute(id) {
    const dest = String(fieldVal('route-dest')).trim().replace(/^\[|\]$/g, '');
    const mask = String(fieldVal('route-mask')).trim();
    const gateway = String(fieldVal('route-gateway')).trim().replace(/^\[|\]$/g, '');
    const adapterId = String(fieldVal('route-iface') || '').trim();
    const adapter = adapterList().find(a => a.id === adapterId) || adapterList().find(a => a.id === (state.bindAdapter || state.adapter)) || null;
    const type = String(fieldVal('route-type') || '静态');
    /* 作用域先于格式/平台检查：演示模式同样要能被这条守卫拦住。 */
    const outside = [dest, gateway].find(value => {
      const family = stackFamilyOf(value);
      return family && !stackAllows(family);
    });
    if (outside) {
      toast('地址超出协议栈作用域',
        outside + ' 是 ' + (stackFamilyOf(outside) === 6 ? 'IPv6' : 'IPv4') + ' 地址，当前协议栈为“' +
        (IP_STACK_LABELS[(state.settings || {}).ipStack] || '仅 IPv4') + '”。请在 设置 → 常规 → 协议栈 中切换。', 'warn');
      return;
    }
    if (isIPv6Text(dest)) {
      const prefixText = mask.replace(/^\//, '');
      const prefix = Number(prefixText);
      /* Number('') === 0：留空不能默认成 ::/0 默认路由。 */
      if (!prefixText || !/^\d{1,3}$/.test(prefixText) || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
        toast('前缀长度无效', 'IPv6 路由请在前缀栏填写 0 - 128 的数字，例如 64。', 'warn');
        return;
      }
      if (gateway && gateway !== '在链路上' && !isIPv6Text(gateway)) {
        toast('网关格式无效', '请填写合法 IPv6 地址，或输入“在链路上”。', 'warn');
        return;
      }
      if (isReal) {
        if (id) { closeModal(); return; }
        if (!realAvailable('mutation')) {
          toast('无法写入路由表', explainUnavailable('mutation'), 'warn');
          return;
        }
        callReal('route.add', {
          dest,
          prefixLength: prefix,
          gateway: gateway || '在链路上',
          adapterId: adapterId || (adapter ? adapter.id : ''),
          type,
          metric: Math.max(1, parseInt(fieldVal('route-metric'), 10) || 25)
        }, { success: 'IPv6 路由已写入系统', errorTitle: '路由添加失败' }).then(result => {
          if (!result.ok) return;
          closeModal();
          refreshReal();
        });
        return;
      }
      if (id) { closeModal(); return; }
      state.routes.unshift({
        id: 'demo-v6-' + dest + '-' + prefix,
        dest,
        mask: '/' + prefix,
        prefixLength: prefix,
        family: 6,
        gateway: gateway || '在链路上',
        iface: adapter ? adapter.short : '本机接口',
        metric: Math.max(1, parseInt(fieldVal('route-metric'), 10) || 25),
        type,
        state: 'up'
      });
      closeModal();
      render();
      toast('IPv6 路由已添加（演示）', dest + '/' + prefix, 'ok');
      return;
    }
    if (!parseIP(dest) || !parseIP(mask)) {
      toast('地址格式无效', '目标网络与子网掩码必须是合法 IPv4 地址，或填写 IPv6 目标与前缀。', 'warn');
      return;
    }
    if (gateway && gateway !== '在链路上' && !parseIP(gateway)) {
      toast('网关格式无效', '请填写合法IPv4 地址，或输入“在链路上”。', 'warn');
      return;
    }
    if (isReal) {
      if (id) {
        closeModal();
        return;
      }
      if (!realAvailable('mutation')) {
        toast('无法写入路由表', explainUnavailable('mutation'), 'warn');
        return;
      }
      callReal('route.add', {
        dest,
        mask,
        gateway: gateway || '在链路上',
        adapterId: adapterId || (adapter ? adapter.id : ''),
        type,
        metric: Math.max(1, parseInt(fieldVal('route-metric'), 10) || 25)
      }, { success: '路由已写入系统', errorTitle: '路由添加失败' }).then(result => {
        if (!result.ok) return;
        closeModal();
        refreshReal();
      });
      return;
    }
    const data = {
      dest, mask,
      gateway: gateway || '在链路上',
      iface: adapter ? adapter.short : (String(fieldVal('route-iface')).trim() || (adapterList()[0] ? adapterList()[0].short : '本机接口')),
      metric: Math.max(1, parseInt(fieldVal('route-metric'), 10) || 25),
      type,
      state: 'up'
    };
    if (id) {
      const route = state.routes.find(r => String(r.id) === String(id));
      if (route) Object.assign(route, data);
      toast('路由已更新', dest + ' / ' + mask, 'ok');
    } else {
      const next = state.routes.reduce((n, r) => Math.max(n, Number(r.id) || 0), 0) + 1;
      state.routes.push(Object.assign({ id: next }, data));
      toast('路由已添加', dest + ' via ' + data.gateway, 'ok');
    }
    closeModal();
    render();
  }

  function openMappingModal(mapping) {
    const m = mapping || {
      name: '', localIp: activeAdapter().ip === '—' ? '127.0.0.1' : activeAdapter().ip,
      localPort: 8080, targetIp: '127.0.0.1', targetPort: 80, proto: 'TCP', enabled: true
    };
    openModal({
      title: mapping ? '编辑端口映射' : '新建端口映射',
      sub: '将本机监听端口转发到内网或回环目标。',
      body: '<div class="form-grid">' +
        '<div class="field span-full"><label class="label">规则名称</label><input class="input" data-role="map-name" value="' + esc(m.name) + '" placeholder="例如：设备调试代理"></div>' +
        '<div class="field"><label class="label">协议</label><select class="select" data-role="map-proto">' +
          ['TCP', 'UDP'].map(p => '<option' + (m.proto === p ? ' selected' : '') + '>' + p + '</option>').join('') +
        '</select></div>' +
        '<div class="field"><label class="label">本机地址</label><input class="input mono" data-role="map-local-ip" value="' + esc(m.localIp) + '" placeholder="0.0.0.0 或 ::"></div>' +
        '<div class="field"><label class="label">本机端口</label><input class="input mono" data-role="map-local-port" value="' + esc(m.localPort) + '"></div>' +
        '<div class="field"><label class="label">目标地址</label><input class="input mono" data-role="map-target-ip" value="' + esc(m.targetIp) + '" placeholder="IPv4 或 IPv6"></div>' +
        '<div class="field"><label class="label">目标端口</label><input class="input mono" data-role="map-target-port" value="' + esc(m.targetPort) + '"></div>' +
        '<div class="field span-full"><label class="checkbox"><input type="checkbox" data-role="map-enabled" ' + (m.enabled ? 'checked' : '') + '>创建后立即启用规则</label></div>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:14px">' + icon('info') + '<span>标为“在链路上”的流量的回程路径由本机转发器维护，关闭规则会中断现有连接。</span></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-mapping" data-id="' + (mapping ? mapping.id : '') + '">' + (mapping ? '保存修改' : '创建规则') + '</button>'
    });
  }

  function saveMapping(id) {
    const submitBtn = modalRoot && modalRoot.querySelector('[data-action="save-mapping"]');
    if (submitBtn && submitBtn.disabled) return;
    const name = String(fieldVal('map-name')).trim();
    const proto = fieldVal('map-proto');
    const localIp = String(fieldVal('map-local-ip')).trim().replace(/^\[|\]$/g, '');
    const targetIp = String(fieldVal('map-target-ip')).trim().replace(/^\[|\]$/g, '');
    const localPort = parseInt(fieldVal('map-local-port'), 10);
    const targetPort = parseInt(fieldVal('map-target-port'), 10);
    if (!name) { toast('请填写规则名称', '规则名称用于在映射列表中识别该条目。', 'warn'); return; }
    if ((!parseIP(localIp) && !isIPv6Text(localIp)) || (!parseIP(targetIp) && !isIPv6Text(targetIp))) { toast('地址格式无效', '本机地址与目标地址必须是合法 IPv4 或 IPv6 地址。', 'warn'); return; }
    if (!(localPort > 0 && localPort < 65536) || !(targetPort > 0 && targetPort < 65536)) { toast('端口无效', '端口范围应为 1 - 65535。', 'warn'); return; }
    const data = { name, proto, localIp, localPort, targetIp, targetPort, enabled: !!fieldVal('map-enabled') };
    if (isReal) {
      const method = id ? 'mapping.update' : 'mapping.create';
      const params = id ? Object.assign({ id }, data) : data;
      const btn = modalRoot && modalRoot.querySelector('[data-action="save-mapping"]');
      if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
      callReal(method, params, { success: id ? '映射规则已更新' : '映射规则已创建', successText: bracketHost(localIp) + ':' + localPort + ' → ' + bracketHost(targetIp) + ':' + targetPort }).then(result => {
        if (!result.ok) {
          if (btn) { btn.disabled = false; btn.textContent = id ? '保存修改' : '创建规则'; }
          return;
        }
        closeModal();
        refreshReal();
      });
      return;
    }
    if (id) {
      const m = state.mappings.find(x => String(x.id) === String(id));
      if (m) Object.assign(m, data);
      toast('映射规则已更新', name, 'ok');
    } else {
      const next = state.mappings.reduce((n, m) => Math.max(n, Number(m.id) || 0), 0) + 1;
      state.mappings.unshift(Object.assign({ id: next, hits: '0' }, data));
      toast('映射规则已创建', bracketHost(localIp) + ':' + localPort + ' → ' + bracketHost(targetIp) + ':' + targetPort, 'ok');
    }
    closeModal();
    render();
  }

  function applyMac() {
    const mac = String(state.macInput || '').trim().toUpperCase().replace(/[:.]/g, '-');
    if (!/^([0-9A-F]{2}-){5}[0-9A-F]{2}$/.test(mac)) {
      toast('MAC 格式无效', '示例格式：00-0C-29-AB-CD-EF。', 'warn');
      return;
    }
    if (isReal) {
      if (!realAvailable('mutation')) {
        toast('无法修改物理地址', explainUnavailable('mutation'), 'warn');
        return;
      }
      callReal('mac.apply', { adapterId: state.macAdapter, mac }, { success: 'MAC 地址已写入注册表', errorTitle: 'MAC 修改失败' }).then(result => {
        if (!result.ok) return;
        toast('MAC 已修改', (result.data && result.data.note) || '部分网卡需要禁用再启用才会生效。', 'warn');
        refreshReal();
      });
      return;
    }
    const a = adapterList().find(x => x.id === state.macAdapter);
    if (!a) return;
    a.mac = mac;
    render();
    toast('MAC 地址已更新', a.short + ' → ' + mac, 'ok');
  }

  function restoreMac() {
    if (isReal) {
      callReal('mac.restore', { adapterId: state.macAdapter }, { success: '已清除 MAC 覆盖', errorTitle: '恢复失败' }).then(result => {
        if (!result.ok) return;
        toast('恢复原始 MAC', (result.data && result.data.note) || '禁用再启用网卡后完全生效。', 'warn');
        refreshReal();
      });
      return;
    }
    const a = adapterList().find(x => x.id === state.macAdapter);
    if (!a) return;
    a.mac = originalMacs[a.id] || a.mac;
    render();
    toast('已恢复原始 MAC', a.short + ' · ' + a.mac, 'ok');
  }

  function startMacScan() {
    if (state.macScanning) return;
    if (!parseIP(state.scanStart) || !parseIP(state.scanEnd)) {
      toast('扫描范围无效', '起始与终止地址必须是合法 IPv4 地址。', 'warn');
      return;
    }
    if (isReal) {
      state.macScanning = true;
      state.macScanProgress = 2;
      state.macScanError = '';
      state.macHosts = 0;
      state.macHostError = '';
      render({ preserveFocus: true });
      callReal('mac.scan', {
        start: state.scanStart,
        end: state.scanEnd,
        strategy: state.scanStrategy,
        adapterId: state.macAdapter
      }, { silent: true, errorTitle: '网段扫描失败' }).then(result => {
        if (!result.ok) {
          state.macScanning = false;
          state.macScanProgress = 0;
          state.macScanError = state.macScanError || result.error || '网段扫描失败';
          render({ preserveFocus: true });
          return;
        }
        if (result.data) {
          state.macResults = result.data.results || state.macResults;
          state.macScanProgress = 100;
        }
        /* 完成提示由 mac.state 事件统一触发，避免重复 toast。 */
        render({ preserveFocus: true });
      });
      return;
    }
    state.macScanning = true;
    state.macScanProgress = 0;
    render();
    if (timers.macScan) clearInterval(timers.macScan);
    timers.macScan = setInterval(() => {
      state.macScanProgress = Math.min(100, state.macScanProgress + Math.round(8 + Math.random() * 12));
      if (state.page === 'mac') render();
      if (state.macScanProgress >= 100) {
        clearInterval(timers.macScan);
        timers.macScan = null;
        state.macScanning = false;
        if (!state.macResults.some(x => x.ip === '192.168.100.77')) {
          state.macResults.push({ ip: '192.168.100.77', mac: '00:1A:2B:3C:4D:77', host: 'LAB-SW-02', group: 'LAB', user: '—', status: 'up' });
        }
        if (state.page === 'mac') render();
        toast('网段扫描完成', '发现 ' + state.macResults.filter(x => x.status === 'up').length + ' 台在线主机。', 'ok');
      }
    }, 220);
  }

  /* ---------------- Ports ---------------- */

  /* 与引擎 parseRange 保持同一套边界：端口只能是 1-65535。 */
  function parsePortRangeInput(text) {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return { error: '请输入端口范围', count: 0 };
    let count = 0;
    for (const chunk of raw.split(',')) {
      const part = chunk.trim();
      if (!part) continue;
      const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        if (lo < 1 || hi > 65535) return { error: '端口范围应为 1 - 65535', count: 0 };
        count += hi - lo + 1;
      } else {
        if (!/^\d+$/.test(part)) return { error: '端口格式无效：' + part, count: 0 };
        const port = Number(part);
        if (port < 1 || port > 65535) return { error: '端口范围应为 1 - 65535', count: 0 };
        count += 1;
      }
    }
    if (!count) return { error: '请输入端口范围', count: 0 };
    return { error: '', count: Math.min(65535, count) };
  }

  function startRemoteScan() {
    if (state.remoteScanning) return;
    const host = String(state.remoteHost || '').trim().replace(/^\[|\]$/g, '');
    if (!host || (!parseIP(host) && !isIPv6Text(host) && !/^[\w.-]+$/.test(host))) {
      toast('目标地址无效', '请输入合法的 IPv4 / IPv6 地址或主机名。', 'warn');
      return;
    }
    state.remoteHost = host;
    const rangeInfo = parsePortRangeInput(state.remoteRange);
    if (rangeInfo.error) {
      toast('端口范围无效', rangeInfo.error, 'warn');
      return;
    }
    state.remoteScanning = true;
    state.remoteProgress = 0;
    state.remoteResults = [];
    if (state.page === 'ports') render();
    if (rangeInfo.count > 8192) {
      toast('开始扫描 ' + rangeInfo.count + ' 个端口', '全端口扫描耗时较长，可点击进度条下方的“停止扫描”。', 'info');
    }
    if (isReal) {
      callReal('scan.start', { host: state.remoteHost, range: state.remoteRange }, { errorTitle: '端口扫描启动失败' }).then(result => {
        if (result.ok) return;
        state.remoteScanning = false;
        state.remoteProgress = 0;
        if (state.page === 'ports') render({ preserveFocus: true });
      });
      return;
    }
    if (timers.remoteScan) clearInterval(timers.remoteScan);
    timers.remoteScan = setInterval(() => {
      state.remoteProgress = Math.min(100, state.remoteProgress + Math.round(9 + Math.random() * 9));
      if (state.page === 'ports' && state.portsTab === 'remote') render();
      if (state.remoteProgress >= 100) {
        clearInterval(timers.remoteScan);
        timers.remoteScan = null;
        state.remoteScanning = false;
        state.remoteResults = clone(M.REMOTE_SCAN);
        if (state.page === 'ports') render();
        toast('远程扫描完成', '发现 ' + state.remoteResults.filter(r => r.state === '开放').length + ' 个开放端口。', 'ok');
      }
    }, 190);
  }

  function cancelRemoteScan() {
    if (!state.remoteScanning) return;
    if (isReal) {
      callReal('scan.cancel', {}, { success: '扫描已取消' }).then(() => refreshReal());
      return;
    }
    if (timers.remoteScan) clearInterval(timers.remoteScan);
    timers.remoteScan = null;
    state.remoteScanning = false;
    render();
    toast('扫描已取消', '已停止探测，已发现的开放端口仍保留在列表中。', 'warn');
  }

  /* ---------------- Services / ping ---------------- */

  const NUMERIC_SVC_FIELDS = ['port', 'targetPort', 'maxClients', 'maxConnections', 'blockSize', 'timeout',
    'sendInterval', 'interval', 'pageSize', 'maxSizeMb', 'ttl', 'keepalive'];

  function numericField(name, value) {
    const raw = String(value == null ? '' : value).trim();
    if (raw === '') return '';
    if (!/^-?\d+(\.\d+)?$/.test(raw)) return value;
    const n = Number(raw);
    return Number.isFinite(n) ? n : value;
  }

  function serviceDraftFor(id) {
    if (!state.serviceDraft[id]) state.serviceDraft[id] = {};
    return state.serviceDraft[id];
  }

  function selectedService() {
    return state.services.find(s => s.id === state.selectedService) || null;
  }

  function serviceBindChoices() {
    const stack = (state.settings || {}).ipStack === 'v6' ? 'v6' : (state.settings || {}).ipStack === 'dual' ? 'dual' : 'v4';
    const out = [];
    const seen = new Set();
    adapterList().forEach(a => {
      const rows = Array.isArray(a.ipv4) && a.ipv4.length
        ? a.ipv4
        : (a.ip && a.ip !== '—' ? [{ ip: a.ip }] : []);
      (stack === 'v6' ? [] : rows).forEach(row => {
        const ip = String((row && row.ip) || row || '').trim();
        if (!ip || ip === '—' || ip === '0.0.0.0' || seen.has(ip)) return;
        seen.add(ip);
        out.push(ip);
      });
      (stack === 'v4' ? [] : (Array.isArray(a.ipv6List) ? a.ipv6List : [])).forEach(row => {
        const ip = String((row && row.ip) || row || '').trim();
        if (!ip || ip === '—' || seen.has(ip)) return;
        seen.add(ip);
        out.push(ip);
      });
    });
    return out;
  }

  function isIPv6Text(value) {
    const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
    if (text.indexOf(':') < 0) return false;
    const bare = text.replace(/%.*$/, '');
    try { return !!new URL('http://[' + bare + ']/'); } catch { return false; }
  }

  function validateServiceBind(patch) {
    if (!patch || !Object.prototype.hasOwnProperty.call(patch, 'bind')) return '';
    const text = String(patch.bind == null ? '' : patch.bind).trim();
    if (!text) return '请选择绑定地址，或手动填写合法的 IPv4 / IPv6 地址。';
    if (text === '::' || isIPv6Text(text)) return '';
    if (!parseIP(text)) return '绑定地址必须是合法的 IPv4 或 IPv6 地址。';
    return '';
  }

  function setServiceDraftField(field, value) {
    const svc = selectedService();
    if (!svc || !field) return;
    serviceDraftFor(svc.id)[field] = value;
    refreshServiceDirty();
  }

  /* FTP account rows live in the draft so the table can be edited before the
     configuration is written back to the engine. */
  function ftpDraftUsers(id) {
    const svc = state.services.find(s => s.id === id) || { id, config: {} };
    const draft = serviceDraftFor(id);
    if (!Array.isArray(draft.users)) {
      draft.users = Pages._ftpUsers(state, svc).map(u => Object.assign({}, u, {
        rights: Object.assign({ get: true, put: true, del: true, rename: true }, u.rights || {})
      }));
    }
    return draft.users;
  }

  function setFtpUserField(index, key, value) {
    const svc = selectedService();
    if (!svc || svc.id !== 'ftp') return;
    const users = ftpDraftUsers(svc.id);
    if (!users[index]) return;
    users[index][key] = value;
    refreshServiceDirty();
  }

  function setFtpUserRight(index, right, checked) {
    const svc = selectedService();
    if (!svc || svc.id !== 'ftp') return;
    const users = ftpDraftUsers(svc.id);
    if (!users[index]) return;
    users[index].rights = Object.assign({}, users[index].rights || {});
    users[index].rights[right] = !!checked;
    refreshServiceDirty();
  }

  /* 共享账号与访客权限同样先在草稿里编辑，保存时才写回引擎。 */
  function shareDraftUsers(id) {
    const svc = state.services.find(s => s.id === id) || { id, config: {} };
    const draft = serviceDraftFor(id);
    if (!Array.isArray(draft.users)) {
      draft.users = Pages._shareUsers(state, svc).map(u => Object.assign({}, u, {
        rights: Object.assign({ get: true, put: false, del: false }, u.rights || {})
      }));
    }
    return draft.users;
  }

  function setShareUserField(index, key, value) {
    const svc = selectedService();
    if (!svc || svc.id !== 'web') return;
    const users = shareDraftUsers(svc.id);
    if (!users[index]) return;
    users[index][key] = value;
    refreshServiceDirty();
  }

  function setShareUserRight(index, right, checked) {
    const svc = selectedService();
    if (!svc || svc.id !== 'web' || !right) return;
    const users = shareDraftUsers(svc.id);
    if (!users[index]) return;
    users[index].rights = Object.assign({}, users[index].rights || {});
    users[index].rights[right] = !!checked;
    refreshServiceDirty();
  }

  function setShareGuestRight(right, checked) {
    const svc = selectedService();
    if (!svc || svc.id !== 'web' || !right) return;
    const draft = serviceDraftFor(svc.id);
    const base = Pages._shareGuestRights ? Pages._shareGuestRights(state, svc) : {};
    draft.guestRights = Object.assign({}, base);
    draft.guestRights[right] = !!checked;
    refreshServiceDirty();
  }

  function syncShareUserInputs(id) {
    const draft = state.serviceDraft[id];
    const modal = document.querySelector('[data-service-config-modal="' + id + '"]');
    if (!draft || !Array.isArray(draft.users) || !modal) return;
    modal.querySelectorAll('[data-role="share-user"]').forEach(el => {
      const index = Number(el.dataset.index);
      const field = el.dataset.ufield || 'name';
      if (Number.isFinite(index) && draft.users[index] && (field === 'name' || field === 'password')) {
        draft.users[index][field] = el.value;
      }
    });
  }

  /* Build the payload we send to the engine from what is on screen right now,
     merged over the stored config so untouched keys survive. */
  function collectServiceConfig(id) {
    const svc = state.services.find(s => s.id === id) || { id, config: {} };
    const draft = state.serviceDraft[id] || {};
    const config = Object.assign({}, svc.config || {}, draft);
    document.querySelectorAll('[data-role="svc-field"][data-field]').forEach(el => {
      if (el.dataset.id && el.dataset.id !== id) return;
      const field = el.dataset.field;
      let value;
      if (el.type === 'checkbox') value = el.checked;
      else value = el.value;
      const kind = el.dataset.kind || (el.type === 'checkbox' ? 'bool' : 'text');
      if (kind === 'num' || NUMERIC_SVC_FIELDS.indexOf(field) >= 0) value = numericField(field, value);
      config[field] = value;
      delete draft[field];
    });
    if (svc.id === 'web') {
      syncShareUserInputs('web');
      config.users = shareDraftUsers('web').map(u => ({
        id: u.id,
        name: String(u.name == null ? '' : u.name).trim(),
        password: String(u.password == null ? '' : u.password),
        rights: Object.assign({ get: true, put: false, del: false }, u.rights || {})
      }));
      const guest = config.guestRights || {};
      config.guestRights = { get: guest.get !== false, put: guest.put === true, del: guest.del === true };
    }
    if (svc.id === 'ftp') {
      config.users = ftpDraftUsers('ftp').map(u => ({
        id: u.id,
        name: String(u.name == null ? '' : u.name).trim(),
        password: String(u.password == null ? '' : u.password),
        dir: String(u.dir == null ? '' : u.dir).trim(),
        rights: Object.assign({ get: true, put: true, del: true, rename: true }, u.rights || {})
      })).filter(u => u.name);
    }
    Object.keys(config).forEach(key => { if (config[key] === undefined) delete config[key]; });
    return config;
  }

  /* B 方案：编辑停笔 ~800ms 后整份校验，通过才落盘；落盘不重启，重启交给显式按钮。
     计时器与状态按服务隔离，切换服务不会把上一份草稿误存到别的服务上。 */
  const serviceAutosaveTimers = {};
  const serviceAutosaveState = {};
  const serviceAutosaveSig = {};
  const serviceSaveGeneration = {};

  /* 弹窗打开期间不自动保存：状态条只提示草稿与校验结果，落盘交给「保存配置」按钮。 */
  function modalSaveInfo(id) {
    const st = serviceAutosaveState[id];
    if (st && st.status === 'failed') return { tone: 'bad', text: '保存失败 · ' + st.text };
    if (st && st.status === 'invalid') return { tone: 'bad', text: '未保存 · ' + st.text };
    const draft = state.serviceDraft[id] || {};
    const dirty = Object.keys(draft).length + ((id === 'ftp' || id === 'web') && Array.isArray(draft.users) ? 1 : 0);
    if (!dirty) return { tone: 'ok', text: isReal ? '修改后点击「保存配置」写入本机' : '演示模式仅更新界面 · 修改后点击「保存配置」' };
    const svc = state.services.find(s => s.id === id);
    const bindError = validateServiceBind(draft);
    const errors = bindError
      ? [bindError]
      : (Pages._serviceIssues && svc ? Pages._serviceIssues(state, svc).filter(it => it.level === 'error').map(it => it.text) : []);
    if (errors.length) return { tone: 'bad', text: '未保存 · ' + errors[0] + (errors.length > 1 ? '（还有 ' + (errors.length - 1) + ' 项）' : '') };
    return { tone: 'warn', text: '未保存 · 点击「保存配置」生效' + (isReal ? '' : '（演示模式）') };
  }

  function autosaveInfo(id) {
    if (serviceConfigModalId() === id) return modalSaveInfo(id);
    const st = serviceAutosaveState[id];
    if (st && st.status === 'pending') return { tone: 'warn', text: '编辑中 · 停止输入后自动保存' };
    if (st && st.status === 'invalid') return { tone: 'bad', text: '未保存 · ' + st.text };
    if (st && st.status === 'failed') return { tone: 'bad', text: '保存失败 · ' + st.text };
    if (st && st.status === 'saved') {
      const base = state.servicePendingRestart && state.servicePendingRestart[id] ? '已自动保存 · 重启服务后生效' : '已自动保存';
      return { tone: 'ok', text: base + (isReal ? '' : ' · 演示模式仅更新界面') };
    }
    return { tone: 'ok', text: isReal ? '修改后自动保存到本机' : '演示模式仅更新界面数据' };
  }

  function refreshServiceAutosaveDom(svc) {
    const info = autosaveInfo(svc.id);
    document.querySelectorAll('[data-role="svc-autosave"]').forEach(node => {
      if (node.dataset.id && node.dataset.id !== svc.id) return;
      node.className = node.className.replace(/\s*as-\w+/g, '') + ' as-' + info.tone;
      node.innerHTML = icon(info.tone === 'bad' ? 'alert' : info.tone === 'warn' ? 'info' : 'check') + '<span>' + esc(info.text) + '</span>';
    });
    document.querySelectorAll('[data-action="restart-service"]').forEach(btn => {
      const on = !!(state.servicePendingRestart && state.servicePendingRestart[btn.dataset.id || svc.id]);
      btn.style.display = on ? '' : 'none';
    });
  }

  function scheduleServiceAutosave(id) {
    if (serviceAutosaveTimers[id]) clearTimeout(serviceAutosaveTimers[id]);
    serviceAutosaveTimers[id] = setTimeout(() => {
      delete serviceAutosaveTimers[id];
      runServiceAutosave(id);
    }, 800);
  }

  function cancelServiceAutosave(id) {
    if (serviceAutosaveTimers[id]) clearTimeout(serviceAutosaveTimers[id]);
    delete serviceAutosaveTimers[id];
  }

  function runServiceAutosave(id) {
    const svc = state.services.find(s => s.id === id);
    if (!svc || svc.role === 'probe') return;
    /* 弹窗打开时配置必须走显式保存，计时器即便抢跑也不落盘。 */
    if (serviceConfigModalId() === id) return;
    const draft = state.serviceDraft[id] || {};
    const dirty = Object.keys(draft).length + ((id === 'ftp' || id === 'web') && Array.isArray(draft.users) ? 1 : 0);
    if (!dirty) return;
    const snapshot = clone(draft);
    const patch = collectServiceConfig(id);
    const bindError = validateServiceBind(patch);
    const errors = bindError
      ? [{ field: 'bind', level: 'error', text: bindError }]
      : (Pages._serviceIssues ? Pages._serviceIssues(state, svc, patch).filter(it => it.level === 'error') : []);
    if (errors.length) {
      /* 校验不通过不落盘：把改动放回草稿，状态条如实说明原因。 */
      state.serviceDraft[id] = snapshot;
      serviceAutosaveSig[id] = JSON.stringify(snapshot);
      if (bindError) {
        if (!state.serviceBindMode) state.serviceBindMode = {};
        state.serviceBindMode[id] = 'manual';
      }
      serviceAutosaveState[id] = { status: 'invalid', text: errors[0].text + (errors.length > 1 ? '（还有 ' + (errors.length - 1) + ' 项）' : '') };
      refreshServiceAutosaveDom(svc);
      refreshServiceIssuesDom(svc);
      return;
    }
    if (state.serviceBindMode) delete state.serviceBindMode[id];
    /* 落盘期间用户可能继续编辑：记下取走时的草稿指纹，回来时只清掉没再动过的草稿。 */
    const baseline = JSON.stringify(state.serviceDraft[id] || {});
    saveServiceConfig(id, patch, { silent: true, baseline: baseline }).then(ok => {
      if (ok) {
        serviceAutosaveState[id] = { status: 'saved' };
        if (svc.status === 'running') {
          if (!state.servicePendingRestart) state.servicePendingRestart = {};
          state.servicePendingRestart[id] = true;
        }
      } else {
        serviceAutosaveState[id] = { status: 'failed', text: '引擎未接受该配置，修改仍保留在界面上' };
      }
      refreshServiceAutosaveDom(svc);
      refreshServiceConfigModal();
    });
  }

  function refreshServiceDirty() {
    if (state.page !== 'services') return;
    const svc = selectedService();
    if (!svc || svc.id === 'ping') return;
    const draft = state.serviceDraft[svc.id] || {};
    /* 账号表整体算一项：行内改动不会新增草稿键，但确实需要保存。 */
    const dirty = Object.keys(draft).length +
      ((svc.id === 'ftp' || svc.id === 'web') && Array.isArray(draft.users) ? 1 : 0);
    if (svc.role !== 'probe') {
      const sig = JSON.stringify(draft);
      if (serviceConfigModalId() === svc.id) {
        /* 弹窗内暂停自动保存：编辑只进草稿，校验提示实时刷新，落盘等「保存配置」。 */
        cancelServiceAutosave(svc.id);
        if (serviceAutosaveSig[svc.id] !== sig) {
          serviceAutosaveSig[svc.id] = sig;
          delete serviceAutosaveState[svc.id];
        }
      } else if (dirty) {
        /* 遥测每秒也会走到这里：只有草稿真正变化才重置防抖，否则自动保存永远等不到停笔。 */
        if (serviceAutosaveSig[svc.id] !== sig) {
          serviceAutosaveSig[svc.id] = sig;
          serviceAutosaveState[svc.id] = { status: 'pending' };
          scheduleServiceAutosave(svc.id);
        }
      } else {
        delete serviceAutosaveSig[svc.id];
        if (serviceAutosaveState[svc.id] && serviceAutosaveState[svc.id].status === 'pending') delete serviceAutosaveState[svc.id];
      }
    }
    document.querySelectorAll('[data-action="reset-service-config"]').forEach(reset => {
      reset.disabled = !dirty;
    });
    refreshServiceAutosaveDom(svc);
    refreshServiceSummaryDom(svc);
    refreshServiceIssuesDom(svc);
  }

  /* 编辑时同步校验：引擎会静默收敛越界参数，这里把结果提前摊在字段上，
     免得用户点了保存才发现配置被改写。 */
  function refreshServiceIssuesDom(svc) {
    const issues = Pages._serviceIssues ? Pages._serviceIssues(state, svc) : [];
    const byField = {};
    issues.forEach(it => { if (!byField[it.field]) byField[it.field] = it; });
    const check = document.querySelector('[data-role="svc-check"]');
    if (check && Pages._serviceCheckHtml) {
      const holder = document.createElement('div');
      holder.innerHTML = Pages._serviceCheckHtml(state, svc, issues);
      if (holder.firstElementChild) check.replaceWith(holder.firstElementChild);
    }
    document.querySelectorAll('[data-field-wrap]').forEach(wrap => {
      const issue = byField[wrap.dataset.fieldWrap] || null;
      const hint = wrap.querySelector('[data-role="field-issue"]');
      if (issue && Pages._issueHtml) {
        const box = document.createElement('div');
        box.innerHTML = Pages._issueHtml(issue);
        if (box.firstElementChild) {
          if (hint) hint.replaceWith(box.firstElementChild);
          else wrap.appendChild(box.firstElementChild);
        }
      } else if (hint) hint.remove();
      const input = wrap.querySelector('.input, .textarea');
      if (input) input.classList.toggle('invalid', !!issue && issue.level === 'error');
    });
  }

  function discardServiceDraft(id) {
    delete state.serviceDraft[id];
    if (state.page === 'services') render();
  }

  function pushServiceLog(id, level, text) {
    if (isReal) {
      if (!state.serviceLogs[id]) state.serviceLogs[id] = [];
      state.serviceLogs[id].push({ time: hhmmss(new Date()), level, text });
      if (state.serviceLogs[id].length > 60) state.serviceLogs[id].shift();
      return;
    }
    if (!state.serviceLogs[id]) state.serviceLogs[id] = [];
    state.serviceLogs[id].push({ time: hhmmss(), level, text });
    if (state.serviceLogs[id].length > 60) state.serviceLogs[id].shift();
  }

  /* Batch rows arrive one echo at a time. Re-rendering a 1024-row table for
     every packet would make the console crawl, so only the changed row and
     the small summary strip are touched. */
  function mergeBatchRows(remote, current) {
    const next = Array.isArray(remote) ? remote.slice() : [];
    if (!Array.isArray(current)) return next;
    next.forEach((row, idx) => {
      const cur = current[idx];
      if (cur && (Number(cur.sent) || 0) > (Number(row.sent) || 0)) next[idx] = cur;
    });
    return next;
  }

  function updateBatchRowDom(row) {
    if (!row || row.idx == null || state.page !== 'services' || state.selectedService !== 'batchping') return;
    const tr = document.querySelector('#batch-table tr[data-batch-idx="' + row.idx + '"]');
    if (!tr) return;
    const holder = document.createElement('tbody');
    holder.innerHTML = Pages.batchRowHtml(row);
    const next = holder.firstElementChild;
    if (next) tr.replaceWith(next);
    updateBatchSummaryDom();
  }

  function updateBatchSummaryDom() {
    if (state.page !== 'services' || state.selectedService !== 'batchping') return;
    const b = state.batchPing || {};
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const total = Number(b.total) || rows.length;
    const disabled = rows.filter(r => r.disabled).length;
    const done = Number(b.done) || rows.filter(r => r.state === 'ok' || r.state === 'fail' || r.state === 'partial' || r.state === 'stopped' || r.state === 'disabled').length;
    const sent = Number(b.sent) || 0;
    const received = Number(b.received) || 0;
    const okHosts = rows.filter(r => r.received > 0).length;
    const progress = total ? Math.round(done / total * 100) : 0;
    const unlimited = !!b.running && Number(b.count) === 0;
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('batch-total', total);
    set('batch-ok-hosts', okHosts);
    set('batch-progress-text', unlimited ? '持续探测' : progress + '%');
    set('batch-sent', sent);
    set('batch-received', received);
    set('batch-loss', sent ? (Math.round((sent - received) / sent * 1000) / 10) + '%' : '—');
    set('batch-head-note', total + ' 台目标 · 已完成 ' + done + (unlimited ? ' · 不限次数，持续探测中' : '') + (disabled ? ' · 已禁用 ' + disabled : ''));
    set('batch-disabled-count', disabled);
    const bar = document.getElementById('batch-progress-bar');
    if (bar) {
      bar.classList.toggle('indeterminate', unlimited);
      bar.style.width = progress + '%';
    }
    const note = document.getElementById('batch-time-note');
    const help = Pages._batchHelpers || {};
    if (note) {
      note.textContent = b.running
        ? '开始于 ' + (help.shortClock ? help.shortClock(b.startedAt) : '—')
        : (b.finishedAt ? '结束于 ' + (help.shortClock ? help.shortClock(b.finishedAt) : '—') : '尚未开始') + (b.stopped ? ' · 已停止' : '');
    }
  }

  function startService(id) {
    const svc = state.services.find(s => s.id === id);
    if (!svc) return;
    if (isReal) {
      if (svc.status === 'running' || svc.status === 'starting') return;
      callReal('service.start', { id }, { errorTitle: svc.name + ' 启动失败' }).then(result => {
        if (result.ok) {
          if (state.servicePendingRestart) delete state.servicePendingRestart[id];
          toast('服务已启动', svc.name + ' · ' + (result.data && result.data.endpoint ? result.data.endpoint : '端口 ' + svc.port), 'ok');
        }
        refreshReal();
      });
      return;
    }
    if (svc.status === 'running') return;
    /* 引擎按协议栈拒绝越界服务地址；演示模式用同一口径，避免“预览能启动、桌面版报错”。 */
    const svcCfg = svc.config || {};
    const outside = [svcCfg.bind, svcCfg.target].find(value => {
      const family = stackFamilyOf(value);
      return family && !stackAllows(family);
    });
    if (outside) {
      toast('服务地址超出协议栈作用域',
        outside + ' 是 ' + (stackFamilyOf(outside) === 6 ? 'IPv6' : 'IPv4') + ' 地址，当前协议栈为“' +
        (IP_STACK_LABELS[(state.settings || {}).ipStack] || '仅 IPv4') + '”。请在 设置 → 常规 → 协议栈 中切换。', 'warn');
      return;
    }
    svc.status = 'running';
    svc.uptime = '00:00:01';
    svc.conns = svc.conns || 0;
    if (state.servicePendingRestart) delete state.servicePendingRestart[id];
    pushServiceLog(id, 'ok', svc.name + ' listening on ' + bracketHost(svcCfg.bind || '0.0.0.0') + ':' + svc.port);
    render();
    toast('服务已启动', svc.name + ' · 监听端口 ' + svc.port, 'ok');
  }

  function stopService(id) {
    const svc = state.services.find(s => s.id === id);
    if (!svc) return;
    if (isReal) {
      callReal('service.stop', { id }, { errorTitle: svc.name + ' 停止失败' }).then(result => {
        if (result.ok) toast('服务已停止', svc.name, 'warn');
        refreshReal();
      });
      return;
    }
    if (svc.status !== 'running') return;
    svc.status = 'stopped';
    svc.uptime = '—';
    svc.conns = 0;
    pushServiceLog(id, 'warn', svc.name + ' stopped.');
    render();
    toast('服务已停止', svc.name + ' · 端口 ' + svc.port, 'warn');
  }

  /* Persist a service configuration patch. B 方案下只落盘不重启：运行中的服务
     继续用旧配置监听，界面上用“重启生效”按钮把生效时机交给用户。 */
  function saveServiceConfig(id, patch, opts) {
    const silent = !!(opts && opts.silent);
    const svc = state.services.find(s => s.id === id);
    const clearDraft = () => {
      const cur = state.serviceDraft[id];
      if (opts && opts.baseline != null && cur && JSON.stringify(cur) !== opts.baseline) {
        /* 保存期间又有新编辑：保留新草稿并让下一轮自动保存重新接手。 */
        delete serviceAutosaveSig[id];
        return;
      }
      delete state.serviceDraft[id];
    };
    if (isReal) {
      const generation = (serviceSaveGeneration[id] || 0) + 1;
      serviceSaveGeneration[id] = generation;
      return callReal('service.config', { id, config: patch }, { silent: true, errorTitle: (svc ? svc.name : id) + ' 配置保存失败' }).then(result => {
        if (serviceSaveGeneration[id] !== generation) return false;
        if (!result.ok) {
          /* 引擎拒绝配置时把改动放回草稿，用户的编辑不会因为重新渲染而丢失。 */
          const draft = serviceDraftFor(id);
          Object.keys(patch).forEach(key => { if (!(key in draft)) draft[key] = patch[key]; });
          serviceAutosaveSig[id] = JSON.stringify(draft);
          if (!silent) toast((svc ? svc.name : id) + ' 配置保存失败', (result.error || '引擎未接受该配置') + ' · 修改仍保留在界面上。', 'danger');
          refreshServiceDirty();
          return false;
        }
        const fresh = result.data && result.data.service;
        if (fresh) {
          const index = state.services.findIndex(x => x.id === id);
          if (index >= 0) state.services[index] = Object.assign({}, state.services[index], fresh);
        }
        clearDraft();
        if (!silent) toast('配置已保存', (svc ? svc.name : id) + ' · 参数已写入本机配置文件' + (svc && svc.status === 'running' ? '，重启服务后生效。' : '。'), 'ok');
        return Promise.resolve(true).then(ok => {
          refreshReal();
          return ok;
        });
      });
    }
    const draftOutside = [patch.bind, patch.target].find(value => {
      const family = stackFamilyOf(value);
      return family && !stackAllows(family);
    });
    if (draftOutside) {
      const draft = serviceDraftFor(id);
      Object.keys(patch).forEach(key => { draft[key] = patch[key]; });
      serviceAutosaveSig[id] = JSON.stringify(draft);
      if (!silent) toast((svc ? svc.name : id) + ' 配置未保存',
        draftOutside + ' 是 ' + (stackFamilyOf(draftOutside) === 6 ? 'IPv6' : 'IPv4') + ' 地址，当前协议栈为“' +
        (IP_STACK_LABELS[(state.settings || {}).ipStack] || '仅 IPv4') + '”。请在 设置 → 常规 → 协议栈 中切换。', 'warn');
      refreshServiceDirty();
      return Promise.resolve(false);
    }
    if (svc) svc.config = Object.assign({}, svc.config || {}, patch);
    clearDraft();
    if (!silent) toast('配置已保存', (svc ? svc.name : id) + ' · 演示模式仅更新界面数据。', 'ok');
    render();
    return Promise.resolve(true);
  }

  /* 显式重启：自动保存只落盘，运行中的服务要靠这里按新配置重新监听。 */
  function restartService(id) {
    const svc = state.services.find(s => s.id === id);
    if (!svc) return Promise.resolve(false);
    if (!isReal) {
      toast('服务已重启', (svc.name || id) + ' · 演示模式仅更新界面状态。', 'ok');
      if (state.servicePendingRestart) delete state.servicePendingRestart[id];
      render();
      return Promise.resolve(true);
    }
    return callReal('service.stop', { id }, { silent: true }).then(() =>
      callReal('service.start', { id }, { silent: true }).then(started => {
        if (state.servicePendingRestart) delete state.servicePendingRestart[id];
        if (started.ok) toast('服务已重启', (svc.name || id) + ' 已按新配置重新监听。', 'ok');
        else if (started.error) toast('服务重启失败', started.error, 'danger');
        refreshReal();
        return !!started.ok;
      }));
  }

  /* 服务配置弹窗：面板只留首组字段与运行操作，其余分组收在这里。弹窗打开期间
     引擎事件不重绘页面，账号表一类的结构性改动必须由这些函数显式补一次绘制。 */
  function serviceConfigModalId() {
    const host = document.querySelector('[data-service-config-modal]');
    return host ? String(host.getAttribute('data-service-config-modal') || '') : '';
  }

  function closeServiceConfigModal() {
    if (serviceConfigModalId()) closeModal();
  }

  function openServiceConfigModal(id) {
    const svc = (state.services || []).find(s => s.id === id) || selectedService();
    if (!svc) return;
    const split = Pages._serviceSplit ? Pages._serviceSplit(svc, state) : { more: '' };
    if (!split.more) {
      toast('该服务没有额外配置', (svc.name || id) + ' 的参数已全部显示在面板上。', 'info');
      return;
    }
    /* 打开弹窗即接管该服务的草稿：面板上没来得及自动保存的改动也一并收进来，
       之后只有「保存配置」会落盘，直接关闭则全部放弃。 */
    cancelServiceAutosave(svc.id);
    delete serviceAutosaveSig[svc.id];
    delete serviceAutosaveState[svc.id];
    openModal({
      wide: true,
      title: svc.name + ' 配置',
      sub: split.groups.join(' · '),
      body: '<div data-service-config-modal="' + esc(svc.id) + '">' + split.more + '</div>',
      footer: '<span class="svc-autosave" data-role="svc-autosave" data-id="' + esc(svc.id) + '"></span>' +
        '<button class="btn" data-action="close-modal">关闭</button>' +
        '<button class="btn" data-action="reset-service-config" data-id="' + esc(svc.id) + '">' + icon('refresh') + '恢复已保存</button>' +
        '<button class="btn primary" data-action="save-service-config" data-id="' + esc(svc.id) + '">' + icon('check') + '保存配置</button>',
      onClose: () => {
        cancelServiceAutosave(svc.id);
        delete serviceAutosaveSig[svc.id];
        delete serviceAutosaveState[svc.id];
        discardServiceDraft(svc.id);
        if (!isReal && state.page === 'services') render();
      }
    });
    refreshServiceAutosaveDom(svc);
    refreshServiceIssuesDom(svc);
  }

  /* 记住弹窗里正在编辑的控件，重建后原样放回焦点与选区。
     和 captureFocus 同理：属性组合仍撞车的（同一角色重复成排的账号框）要记下列号。 */
  function focusedModalField(host) {
    const el = document.activeElement;
    if (!el || !el.getAttribute || !host.contains(el)) return null;
    const keys = ['data-role', 'data-field', 'data-id', 'data-index', 'data-ufield', 'data-right', 'data-action', 'data-kind', 'data-key'];
    if (!el.getAttribute('data-role') && !el.getAttribute('data-action')) return null;
    const sel = keys.filter(key => el.getAttribute(key) != null)
      .map(key => '[' + key + '="' + focusQuote(el.getAttribute(key)) + '"]').join('');
    if (!sel) return null;
    const twins = host.querySelectorAll(sel);
    return {
      sel,
      rank: twins.length > 1 ? Array.prototype.indexOf.call(twins, el) : 0,
      start: typeof el.selectionStart === 'number' ? el.selectionStart : null,
      end: typeof el.selectionEnd === 'number' ? el.selectionEnd : null
    };
  }

  function restoreModalField(host, keep) {
    if (!keep) return;
    let twins = [];
    try { twins = Array.prototype.slice.call(host.querySelectorAll(keep.sel)); } catch (e) { twins = []; }
    const next = twins.length === 1 ? twins[0] : twins[keep.rank] || null;
    if (!next) return;
    if (next !== document.activeElement) {
      try { next.focus({ preventScroll: true }); } catch (e) { next.focus(); }
    }
    if (keep.start != null && next.setSelectionRange) {
      try { next.setSelectionRange(keep.start, keep.end); } catch (e) {}
    }
  }

  function refreshServiceConfigModal() {
    if (state.page !== 'services') return;
    const host = document.querySelector('[data-service-config-modal]');
    if (!host || !Pages._serviceSplit) return;
    const svc = (state.services || []).find(s => s.id === host.getAttribute('data-service-config-modal'));
    if (!svc) return;
    const keep = focusedModalField(host);
    host.innerHTML = Pages._serviceSplit(svc, state).more;
    restoreModalField(host, keep);
    refreshServiceIssuesDom(svc);
  }

  /* 面板顶部的摘要跟随草稿变化，否则勾完复选框摘要还停在旧值上。 */
  function refreshServiceSummaryDom(svc) {
    if (!svc || !Pages._serviceSummary || !Pages._serviceSplit) return;
    document.querySelectorAll('[data-role="svc-summary"]').forEach(box => {
      const split = Pages._serviceSplit(svc, state);
      if (split.more) box.innerHTML = Pages._serviceSummary(state, svc, split);
    });
  }

  /* SMTP 客户端使用服务配置里的发件人/收件人/主题/正文投递一封真实邮件；
     不做 AUTH / STARTTLS，失败原因直接来自 SMTP 服务器的应答。 */
  function sendSmtpTestMail(id) {
    const svc = state.services.find(s => s.id === id);
    if (!isReal) {
      pushServiceLog(id, 'info', '演示模式未连接 SMTP 服务器，未投递邮件');
      render({ preserveFocus: true });
      toast('演示模式', '浏览器预览不会建立 SMTP 连接，请在 Windows 桌面版中使用。', 'warn');
      return;
    }
    if (!svc || svc.status !== 'running') {
      toast('SMTP 客户端未启动', '先点击“启动”，再发送测试邮件。', 'warn');
      return;
    }
    toast('正在投递测试邮件', (svc.name || id) + ' 正在连接 ' + (svc.endpoint || 'SMTP 服务器') + '…', 'info');
    callReal('service.send', { id }, { errorTitle: 'SMTP 邮件投递失败' }).then(result => {
      if (!result.ok) return;
      const data = result.data || {};
      toast('测试邮件已投递', data.summary || ((data.bytes || 0) + ' 字节'), 'ok');
      refreshReal();
    });
  }

  /* TFTP 客户端按当前配置发起一次真实 RRQ/WRQ；界面有未保存的改动时先保存，
     避免用户改完路径直接点传输却仍在用旧配置。 */
  function startTftpTransfer(id) {
    const svc = state.services.find(s => s.id === id);
    if (!isReal) {
      pushServiceLog(id, 'info', '演示模式未建立 TFTP 传输');
      render({ preserveFocus: true });
      toast('演示模式', '浏览器预览不会建立 TFTP 连接，请在 Windows 桌面版中使用。', 'warn');
      return;
    }
    if (!svc || svc.status !== 'running') {
      toast('TFTP 客户端未启动', '先点击“启动”，再开始传输。', 'warn');
      return;
    }
    const draftRemote = state.serviceDraft[id] && state.serviceDraft[id].remoteFile;
    const remoteFile = String(draftRemote != null ? draftRemote : (svc.config && svc.config.remoteFile) || '').trim();
    if (!remoteFile) {
      toast('未填写远端文件', '请在“远端文件”中填写文件名后再传输。', 'warn');
      return;
    }
    const proceed = () => {
      const latest = state.services.find(s => s.id === id) || svc;
      const current = latest.config || {};
      const direction = current.direction === 'upload' ? '上传' : '下载';
      toast('正在传输', direction + ' ' + (current.remoteFile || '') + ' · ' + (latest.endpoint || 'TFTP 服务器'), 'info');
      callReal('service.send', { id }, { errorTitle: 'TFTP 传输失败' }).then(result => {
        if (!result.ok) return;
        const data = result.data || {};
        toast('TFTP 传输完成', data.summary || ((data.bytes || 0) + ' 字节'), 'ok');
        refreshReal();
      });
    };
    const dirty = Object.keys(state.serviceDraft[id] || {}).length;
    if (!dirty) { proceed(); return; }
    const patch = collectServiceConfig(id);
    const bindError = validateServiceBind(patch);
    if (bindError) {
      toast('绑定地址无效', bindError, 'warn');
      return;
    }
    saveServiceConfig(id, patch).then(ok => { if (ok) proceed(); });
  }

  /* Manual send for TCP/UDP services (server pushes to peers, clients push to
     their configured target). */
  function sendServicePayload(id, payload, mode) {
    const text = String(payload == null ? '' : payload);
    if (!text.trim()) {
      toast('内容为空', '请先在“手动发送”输入框中填写要发送的内容。', 'warn');
      return;
    }
    if (!isReal) {
      pushServiceLog(id, 'info', 'TX ' + text.length + ' B · 演示模式未真正发送');
      render({ preserveFocus: true });
      toast('演示模式', '浏览器预览不会写入网络，请在 Windows 桌面版中使用。', 'warn');
      return;
    }
    /* “立即发送”不再要求服务先手动启动：客户端未运行时，先按已保存的配置
       启动，再发送这一条内容。引擎 send() 仍保持“未启动即报错”的语义，
       自动启动只发生在渲染层，避免破坏服务引擎既有契约。 */
    const svc = state.services.find(s => s.id === id);
    const doSend = () => callReal('service.send', { id, payload: text, mode: mode || 'TEXT' }, { errorTitle: '发送失败' }).then(result => {
      if (result.ok) toast('已发送', result.data.bytes + ' 字节 → ' + (result.data.target || '已连接客户端'), 'ok');
      refreshReal();
    });
    if (!svc || svc.status === 'running') { doSend(); return; }
    toast('正在启动 ' + (svc.name || id), '立即发送会先按当前配置启动客户端，再发送这条内容。', 'info');
    callReal('service.start', { id }, { errorTitle: (svc.name || id) + ' 启动失败' }).then(result => {
      if (!result.ok) { refreshReal(); return; }
      if (state.servicePendingRestart) delete state.servicePendingRestart[id];
      doSend();
    });
  }

  function stopAllServices() {
    const running = state.services.filter(s => s.status === 'running');
    if (!running.length) {
      toast('没有运行中的服务', '所有服务均已停止。', 'info');
      return;
    }
    if (isReal) {
      callReal('service.stopAll', {}, { errorTitle: '停止服务失败' }).then(result => {
        if (result.ok) toast('全部服务已停止', running.length + ' 个服务已安全关闭。', 'warn');
        refreshReal();
      });
      return;
    }
    running.forEach(svc => {
      svc.status = 'stopped';
      svc.uptime = '—';
      svc.conns = 0;
      pushServiceLog(svc.id, 'warn', svc.name + ' stopped by administrator.');
    });
    render();
    toast('全部服务已停止', running.length + ' 个服务已安全关闭。', 'warn');
  }

  function startPing() {
    if (state.pinging) return;
    if (timers.ping) clearInterval(timers.ping);
    const target = String(state.pingTarget || '').trim();
    const bareTarget = target.replace(/^\[|\]$/g, '');
    const hostLike = /^[a-zA-Z0-9一-龥.-]+$/.test(target) && /\./.test(target);
    if (!target || (!parseIP(bareTarget) && !isIPv6Text(bareTarget) && !hostLike)) {
      toast('目标地址无效', '请填写合法的 IPv4 / IPv6 地址或主机名。', 'warn');
      return;
    }
    const source = String(state.pingSource || '').trim().replace(/^\[|\]$/g, '');
    const sourceFamily = source ? stackFamilyOf(source) : 0;
    if (source && !sourceFamily) {
      toast('源地址无效', '源地址必须是本机合法的 IPv4 或 IPv6 地址。', 'warn');
      return;
    }
    const targetFamily = stackFamilyOf(bareTarget);
    if (sourceFamily && targetFamily && targetFamily !== sourceFamily) {
      toast('源地址与目标地址族不一致', '源地址是 ' + (sourceFamily === 6 ? 'IPv6' : 'IPv4') + ' 地址，目标却是 ' + (targetFamily === 6 ? 'IPv6' : 'IPv4') + ' 地址。', 'warn');
      return;
    }
    const count = state.pingUnlimited ? 0 : Math.max(1, Math.min(10000, parseInt(state.pingCount, 10) || 4));
    state.pingStopping = false;
    if (isReal) {
      const size = Math.max(0, Math.min(1400, parseInt(state.pingSize, 10) || 32));
      const timeout = Math.max(100, Math.min(5000, parseInt(state.pingTimeout, 10) || 1000));
      const interval = Math.max(100, Math.min(5000, parseInt(state.pingInterval, 10) || 1000));
      state.pinging = true;
      state.pingResults = [];
      state.probePage.ping = 1;
      state.pingStats = null;
      state.pingState = { running: true, target, count, source, sent: 0, received: 0 };
      if (state.page === 'services') render({ preserveFocus: true });
      /* The job returns immediately; rows arrive as ping.state events, one
         echo at a time, and the same event stream clears `pinging` when the
         job finishes or is stopped. */
      callReal('ping.run', { target, source, count, size, timeout, interval }, { silent: true, errorTitle: 'Ping 失败' }).then(result => {
        if (result.ok) {
          pushServiceLog('ping', 'info', 'PING ' + target + (source ? ' · 源 ' + source : '') + ' · 每 ' + interval + ' ms 一个，' + (count === 0 ? '不限次数，需手动停止' : '共 ' + count + ' 个'));
          return;
        }
        state.pinging = false;
        state.pingStopping = false;
        toast('Ping 失败', result.error || '无法开始探测。', 'danger');
        if (state.page === 'services') render({ preserveFocus: true });
      });
      return;
    }
    state.pinging = true;
    state.pingResults = [];
    state.probePage.ping = 1;
    pushServiceLog('ping', 'info', 'PING ' + target + ' with 32 bytes of data…');
    if (state.page === 'services') render();
    let sent = 0;
    timers.ping = setInterval(() => {
      sent++;
      const time = (1 + Math.random() * 2.1).toFixed(0);
      state.pingResults.push({ seq: sent, target, address: target, size: 32, ok: true, status: 0, time: Number(time), ttl: 64 });
      pushServiceLog('ping', 'ok', 'Reply from ' + target + ': bytes=32 time=' + time + 'ms TTL=64');
      if (state.page === 'services') render();
      if (count > 0 && sent >= count) {
        clearInterval(timers.ping);
        timers.ping = null;
        state.pinging = false;
        toast('探测完成', '发送 ' + count + ' · 接收 ' + count + ' · 丢包 0%（演示数据）', 'ok');
      }
    }, 380);
  }

  function stopPing() {
    if (!state.pinging) return;
    if (isReal) {
      state.pingStopping = true;
      if (state.page === 'services') render({ preserveFocus: true });
      callReal('ping.stop', {}, { errorTitle: '停止失败' }).then(result => {
        if (result.ok) pushServiceLog('ping', 'warn', 'PING ' + (state.pingTarget || '') + ' 已请求停止');
        else {
          state.pingStopping = false;
          if (state.page === 'services') render({ preserveFocus: true });
        }
      });
      return;
    }
    if (timers.ping) clearInterval(timers.ping);
    timers.ping = null;
    state.pinging = false;
    state.pingStopping = false;
    if (state.page === 'services') render();
    toast('探测已停止', '已保留 ' + state.pingResults.length + ' 条结果（演示数据）', 'warn');
  }

  /* ---------------- TCPing（TCP 端口握手探测） ---------------- */

  function tcpingParams() {
    return {
      target: String(state.tcpingTarget || '').trim().replace(/^\[|\]$/g, ''),
      port: parseInt(state.tcpingPort, 10) || 0,
      count: state.tcpingUnlimited ? 0 : Math.max(1, Math.min(10000, parseInt(state.tcpingCount, 10) || 4)),
      timeout: Math.max(100, Math.min(10000, parseInt(state.tcpingTimeout, 10) || 1000)),
      interval: Math.max(100, Math.min(10000, parseInt(state.tcpingInterval, 10) || 1000)),
      source: String(state.tcpingSource || '').trim().replace(/^\[|\]$/g, '')
    };
  }

  function persistTcpingConfigSoon() {
    if (!isReal) return;
    if (timers.tcpingSave) clearTimeout(timers.tcpingSave);
    timers.tcpingSave = setTimeout(() => {
      timers.tcpingSave = null;
      const p = tcpingParams();
      const config = { target: p.target, targetPort: p.port, count: p.count, timeout: p.timeout, interval: p.interval, source: p.source };
      callReal('service.config', { id: 'tcping', config }, { silent: true }).then(result => {
        if (!result.ok) return;
        const fresh = result.data && result.data.service;
        if (!fresh) return;
        const index = state.services.findIndex(x => x.id === 'tcping');
        if (index >= 0) state.services[index] = Object.assign({}, state.services[index], fresh);
      });
    }, 600);
  }

  function tcpingTargetList() {
    const seen = new Set();
    const out = [];
    String(state.tcpingTarget || '').split(/[\s,;]+/).forEach(part => {
      const text = part.trim().replace(/^\[|\]$/g, '');
      if (!text) return;
      const key = text.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(text);
    });
    return out;
  }

  function tcpingTargetValid(value) {
    const hostLike = /^[a-zA-Z0-9一-龥.-]+$/.test(value) && (/\./.test(value) || value.toLowerCase() === 'localhost');
    return !!(parseIP(value) || isIPv6Text(value) || hostLike);
  }

  function startTcping() {
    if (state.tcpinging) return;
    if (timers.tcping) clearInterval(timers.tcping);
    if (timers.tcpingSave) { clearTimeout(timers.tcpingSave); timers.tcpingSave = null; }
    const params = tcpingParams();
    const list = tcpingTargetList();
    const bad = list.filter(item => !tcpingTargetValid(item));
    if (!list.length || bad.length) {
      toast('目标地址无效', bad.length ? '以下目标不是合法的 IPv4 / IPv6 地址或域名：' + bad.slice(0, 3).join('、') + (bad.length > 3 ? ' 等 ' + bad.length + ' 个' : '') : '请填写合法的 IPv4 / IPv6 地址或域名。', 'warn');
      return;
    }
    if (params.port < 1 || params.port > 65535) {
      toast('端口无效', '目标端口必须是 1-65535 的整数。', 'warn');
      return;
    }
    const sourceFamily = params.source ? stackFamilyOf(params.source) : 0;
    if (params.source && !sourceFamily) {
      toast('源地址无效', '源地址必须是本机合法的 IPv4 或 IPv6 地址。', 'warn');
      return;
    }
    for (const item of list) {
      const targetFamily = stackFamilyOf(item);
      if (sourceFamily && targetFamily && targetFamily !== sourceFamily) {
        toast('源地址与目标地址族不一致', '源地址是 ' + (sourceFamily === 6 ? 'IPv6' : 'IPv4') + ' 地址，目标 ' + item + ' 却是 ' + (targetFamily === 6 ? 'IPv6' : 'IPv4') + ' 地址。', 'warn');
        return;
      }
    }
    const endpoint = (list.length > 1 ? list.length + ' 个目标' : bracketHost(params.target)) + ':' + params.port;
    const plan = '每 ' + params.interval + ' ms 一次，' + (params.count === 0 ? '不限次数，需手动停止' : '每个目标共 ' + params.count + ' 次');
    state.tcpingStopping = false;
    state.tcpingResults = [];
    state.probePage.tcping = 1;
    state.tcpingStats = null;
    if (isReal) {
      state.tcpinging = true;
      state.tcpingState = { running: true, target: params.target, port: params.port, count: params.count, source: params.source, sent: 0, received: 0 };
      if (state.page === 'services') render({ preserveFocus: true });
      /* 与 Ping 一样立即返回：每次握手一条 tcping.state，任务结束由同一条事件流收尾。 */
      callReal('tcping.start', params, { silent: true, errorTitle: 'TCPing 失败' }).then(result => {
        if (result.ok) {
          if (result.data && result.data.tcping) applyTcpingState(result.data.tcping);
          pushServiceLog('tcping', 'info', 'TCPING ' + endpoint + (params.source ? ' · 源 ' + params.source : '') + ' · ' + plan);
          return;
        }
        state.tcpinging = false;
        state.tcpingStopping = false;
        toast('TCPing 失败', result.error || '无法开始端口探测。', 'danger');
        if (state.page === 'services') render({ preserveFocus: true });
      });
      return;
    }
    state.tcpinging = true;
    pushServiceLog('tcping', 'info', 'TCPING ' + endpoint + ' · ' + plan + '（演示数据）');
    if (state.page === 'services') render();
    let sent = 0;
    const total = params.count ? params.count * list.length : 0;
    timers.tcping = setInterval(() => {
      const target = list[sent % list.length];
      sent += 1;
      const refused = sent % 5 === 4;
      const ms = Math.round((0.4 + Math.random() * 3) * 100) / 100;
      state.tcpingResults.push({
        seq: sent, at: Date.now(), target, address: target, port: params.port,
        ok: !refused, timeMs: refused ? null : ms, statusText: refused ? '端口拒绝连接' : '成功', error: refused ? '端口拒绝连接' : ''
      });
      pushServiceLog('tcping', refused ? 'warn' : 'ok', refused ? bracketHost(target) + ':' + params.port + ' 握手失败：端口拒绝连接' : bracketHost(target) + ':' + params.port + ' 握手成功 · ' + ms + ' ms');
      if (state.page === 'services') render({ preserveFocus: true });
      if (total && sent >= total) {
        clearInterval(timers.tcping);
        timers.tcping = null;
        state.tcpinging = false;
        const ok = state.tcpingResults.filter(r => r.ok).length;
        if (state.page === 'services') render();
        toast('端口探测完成', '探测 ' + sent + ' · 握手成功 ' + ok + '（演示数据）', ok ? 'ok' : 'warn');
      }
    }, 420);
  }

  function stopTcping() {
    if (!state.tcpinging) return;
    if (isReal) {
      state.tcpingStopping = true;
      if (state.page === 'services') render({ preserveFocus: true });
      callReal('tcping.stop', {}, { errorTitle: '停止失败' }).then(result => {
        if (result.ok) pushServiceLog('tcping', 'warn', 'TCPING ' + bracketHost(state.tcpingTarget || '') + ':' + (state.tcpingPort || '') + ' 已请求停止');
        else {
          state.tcpingStopping = false;
          if (state.page === 'services') render({ preserveFocus: true });
        }
      });
      return;
    }
    if (timers.tcping) clearInterval(timers.tcping);
    timers.tcping = null;
    state.tcpinging = false;
    state.tcpingStopping = false;
    if (state.page === 'services') render();
    toast('端口探测已停止', '已保留 ' + state.tcpingResults.length + ' 条结果（演示数据）', 'warn');
  }

  function clearTcping() {
    if (isReal) {
      callReal('tcping.clear', {}, { errorTitle: '清空探测结果失败' }).then(result => {
        if (result.ok && result.data) applyTcpingState(result.data);
        render();
        if (result.ok) toast('端口探测结果已清空', '', 'ok');
      });
      return;
    }
    if (timers.tcping) clearInterval(timers.tcping);
    timers.tcping = null;
    state.tcpingResults = [];
    state.tcpingStats = null;
    state.probePage.tcping = 1;
    state.tcpinging = false;
    state.tcpingStopping = false;
    render();
    toast('端口探测结果已清空', '', 'ok');
  }

  /* ---------------- 批量 Ping CSV 导入 ---------------- */

  /* 与引擎 expandTargets 同口径：一行一个目标，支持 IPv4、IPv4 段、CIDR、
     IPv6 与主机名；取第一列、跳过表头、去重保序，异常行带行号列出。 */
  const BATCH_HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])(\.([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]))*$/;
  function batchTargetLineValid(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text || text.startsWith('-')) return false;
    const range = text.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*[-~]\s*(\d{1,3}(?:\.\d{1,3}){3}|\d{1,3})$/);
    if (range) {
      const first = parseIP(range[1]);
      if (!first) return false;
      const toInt = p => ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
      if (range[2].indexOf('.') >= 0) {
        const last = parseIP(range[2]);
        return !!last && toInt(last) >= toInt(first);
      }
      const tail = Number(range[2]);
      return tail >= first[3] && tail <= 255;
    }
    const cidr = text.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
    if (cidr) return !!parseIP(cidr[1]) && Number(cidr[2]) <= 32;
    if (/\s/.test(text)) return false;
    const bare = text.replace(/^\[|\]$/g, '');
    return !!parseIP(bare) || isIPv6Text(bare) || BATCH_HOST_RE.test(bare);
  }

  function parseBatchCsv(text) {
    const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/);
    const targets = [];
    const invalid = [];
    const seen = new Set();
    let dupes = 0;
    let headerSkipped = false;
    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      const first = line.split(/[,;\t]/)[0].trim().replace(/^"|"$/g, '');
      // 表头词本身可能是合法主机名（如 target），故精确匹配优先于“前缀+非法”判断。
      if (!headerSkipped && !targets.length && !invalid.length &&
          (/^(target|host|hostname|address|ip|range|cidr|目标|地址|主机|网段|目标地址|主机名)$/i.test(first) ||
            (/^(target|host|address|ip|range|cidr|目标|地址|主机|网段)/i.test(first) && !batchTargetLineValid(first)))) {
        headerSkipped = true;
        return;
      }
      const value = first.replace(/^\[|\]$/g, '');
      if (!value || !batchTargetLineValid(value)) {
        invalid.push({ line: i + 1, text: line.length > 120 ? line.slice(0, 120) + '…' : line, reason: !value ? '目标为空' : '不是合法的 IP / IP 段 / CIDR / 主机名' });
        return;
      }
      const key = value.toLowerCase();
      if (seen.has(key)) { dupes += 1; return; }
      seen.add(key);
      targets.push(value);
    });
    return { targets, invalid, dupes };
  }

  function importBatchCsv(file) {
    if (file.size > 2 * 1024 * 1024) {
      toast('文件过大', 'CSV 请控制在 2 MB 以内，避免一次性读入超大文件。', 'warn');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const report = parseBatchCsv(reader.result);
      if (report.targets.length) {
        state.batchTargets = report.targets.join('\n');
        persistBatchConfigSoon();
      }
      /* 异常行可能成千上万，弹窗只展示前 200 行，其余提示回原文件查看。 */
      const shown = report.invalid.slice(0, 200);
      const rows = shown.map(item =>
        '<tr><td class="muted">' + item.line + '</td><td class="mono">' + esc(item.text) + '</td><td>' + esc(item.reason) + '</td></tr>').join('');
      openModal({
        title: '批量 Ping 目标导入',
        sub: esc(file.name || 'targets.csv'),
        body: '<div class="mini-note' + (report.targets.length ? '' : ' warn-note') + '">' + icon(report.targets.length ? 'check' : 'alert') +
            '<span>成功导入 <strong>' + report.targets.length + '</strong> 个目标 · 异常 <strong>' + report.invalid.length + '</strong> 行' +
            (report.dupes ? ' · 重复跳过 <strong>' + report.dupes + '</strong> 行' : '') + '</span></div>' +
          (report.invalid.length
            ? '<div class="card-sub" style="margin-top:12px">异常目标行（行号对应 CSV 原文件）</div>' +
              '<div class="table-wrap" style="margin-top:8px;border:1px solid var(--line);border-radius:10px;max-height:300px;overflow:auto">' +
              '<table class="data compact"><thead><tr><th>行号</th><th>内容</th><th>原因</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
              (report.invalid.length > shown.length ? '<div class="help-text" style="margin-top:6px">仅显示前 ' + shown.length + ' 行异常，其余 ' + (report.invalid.length - shown.length) + ' 行请回原文件查看。</div>' : '')
            : '<div class="help-text" style="margin-top:10px">全部行有效，已写入目标列表；点击「开始批量探测」按列表逐台探测。</div>'),
        footer: '<button class="btn primary" data-action="close-modal">' + icon('check') + '知道了</button>'
      });
      if (state.page === 'services') render({ preserveFocus: true });
    };
    reader.onerror = () => toast('导入失败', '无法读取该 CSV 文件。', 'danger');
    reader.readAsText(file);
  }

  /* ---------------- Batch ping (PingInfoView style) ---------------- */

  function batchParams() {
    return {
      targets: String(state.batchTargets || ''),
      count: state.batchUnlimited ? 0 : Math.max(1, Math.min(10000, parseInt(state.batchCount, 10) || 4)),
      size: Math.max(0, Math.min(1400, parseInt(state.batchSize, 10) || 32)),
      timeout: Math.max(100, Math.min(10000, parseInt(state.batchTimeout, 10) || 1000)),
      interval: Math.max(100, Math.min(10000, parseInt(state.batchInterval, 10) || 1000)),
      workers: Math.max(1, Math.min(64, parseInt(state.batchWorkers, 10) || 16)),
      source: String(state.batchSource || '').trim().replace(/^\[|\]$/g, ''),
      disabled: Array.isArray(state.batchDisabled) ? state.batchDisabled.slice() : []
    };
  }

  /* 目标列表、参数与禁用状态在输入后延迟落盘，重新打开页面即可回填；
     开始探测时引擎还会再写一次，两者口径一致。 */
  function persistBatchConfigSoon() {
    if (!isReal) return;
    if (timers.batchSave) clearTimeout(timers.batchSave);
    timers.batchSave = setTimeout(() => {
      timers.batchSave = null;
      callReal('service.config', { id: 'batchping', config: batchParams() }, { silent: true }).then(result => {
        if (!result.ok) return;
        const fresh = result.data && result.data.service;
        if (!fresh) return;
        const index = state.services.findIndex(x => x.id === 'batchping');
        if (index >= 0) state.services[index] = Object.assign({}, state.services[index], fresh);
      });
    }, 600);
  }

  function startBatchPing() {
    if (state.batchPing && state.batchPing.running) return;
    if (timers.batchSave) { clearTimeout(timers.batchSave); timers.batchSave = null; }
    const params = batchParams();
    if (!params.targets.trim()) {
      toast('目标列表为空', '每行填写一个 IP、IP 段或 CIDR，例如 192.168.1.20-40。', 'warn');
      return;
    }
    const sourceFamily = params.source ? stackFamilyOf(params.source) : 0;
    if (params.source && !sourceFamily) {
      toast('源地址无效', '源地址必须是本机合法的 IPv4 或 IPv6 地址。', 'warn');
      return;
    }
    state.batchNotice = '';
    state.probePage.batchping = 1;
    if (isReal) {
      state.batchPing = { running: true, rows: [], total: 0, done: 0, sent: 0, received: 0, startedAt: Date.now(), stopped: false, source: params.source };
      if (state.page === 'services') render({ preserveFocus: true });
      callReal('batch.pingStart', params, { silent: true, errorTitle: '批量 Ping 启动失败' }).then(result => {
        if (!result.ok) {
          state.batchPing = Object.assign({}, state.batchPing, { running: false, error: result.error });
          state.batchNotice = result.error || '批量 Ping 启动失败';
          if (state.page === 'services') render({ preserveFocus: true });
          return;
        }
        const data = result.data || {};
        if (data.batch) {
          const rows = mergeBatchRows(data.batch.rows, state.batchPing && state.batchPing.rows);
          state.batchPing = Object.assign({}, data.batch, { rows });
        }
        if (Array.isArray(data.disabled)) state.batchDisabled = data.disabled.map(String);
        const invalid = Array.isArray(data.invalid) ? data.invalid : [];
        const notes = Array.isArray(data.notes) ? data.notes : [];
        if (invalid.length) {
          state.batchNotice = '已忽略 ' + invalid.length + ' 项无法解析的目标：' + invalid.slice(0, 6).join('、') + (invalid.length > 6 ? '…' : '') + (notes.length ? '（' + notes[0] + '）' : '');
        } else if (data.truncated) {
          state.batchNotice = '目标超过 1024 个，仅探测前 1024 个。';
        }
        pushServiceLog('batchping', 'ok', '批量 Ping 开始 · ' + (data.targets ? data.targets.length : state.batchPing.total) + ' 台目标 · 并发 ' + params.workers + (params.source ? ' · 源 ' + params.source : ''));
        if (state.page === 'services') render({ preserveFocus: true });
      });
      return;
    }
    /* Browser preview: clearly demo-labelled, kept simple. */
    const targets = demoTargets(params.targets);
    if (!targets.length) {
      toast('没有可探测的目标', '演示模式支持单个 IP 与 a.b.c.1-20 形式。', 'warn');
      return;
    }
    const rows = targets.map((host, idx) => ({ idx, host, address: '', disabled: state.batchDisabled.indexOf(host) >= 0, state: 'pending', sent: 0, received: 0, failed: 0, loss: 0, consecutiveFails: 0, maxConsecutiveFails: 0, maxFailureMs: 0, lastTime: null, min: null, max: null, avg: null, totalTime: 0, ttl: null, lastAt: 0, lastOkAt: 0, lastFailAt: 0, lastError: '', lastStatus: '' }));
    state.batchPing = { running: true, rows, total: rows.length, done: 0, sent: 0, received: 0, count: params.count, startedAt: Date.now(), stopped: false, source: params.source };
    if (state.page === 'services') render();
    const started = Date.now();
    const demoCount = params.count === 0 ? 100000 : params.count;
    let cursor = 0;
    timers.batch = setInterval(() => {
      const row = rows[cursor];
      if (row && row.disabled) {
        row.state = 'disabled';
        state.batchPing.done = rows.filter(r => ['ok', 'fail', 'partial', 'stopped', 'disabled'].indexOf(r.state) >= 0).length;
        cursor += 1;
        if (state.page === 'services') render({ preserveFocus: true });
        return;
      }
      if (!row) {
        clearInterval(timers.batch);
        timers.batch = null;
        state.batchPing.running = false;
        state.batchPing.finishedAt = Date.now();
        state.batchPing.done = rows.length;
        if (state.page === 'services') render();
        toast('批量探测完成', rows.length + ' 台目标（演示数据）', 'ok');
        return;
      }
      row.sent += 1;
      state.batchPing.sent += 1;
      const offline = cursor % 7 === 3;
      if (!offline) {
        const ms = Math.round((1 + Math.random() * 8) * 10) / 10;
        row.received += 1;
        state.batchPing.received += 1;
        row.lastTime = ms;
        row.lastOkAt = Date.now();
        row.totalTime += ms;
        row.min = row.min == null ? ms : Math.min(row.min, ms);
        row.max = row.max == null ? ms : Math.max(row.max, ms);
        row.avg = Math.round(row.totalTime / row.received * 10) / 10;
        row.ttl = 64;
        row.consecutiveFails = 0;
        row.lastStatus = '成功';
        row.address = row.host;
      } else {
        row.failed += 1;
        row.consecutiveFails += 1;
        row.maxConsecutiveFails = row.consecutiveFails;
        row.lastFailAt = Date.now();
        row.lastError = '请求超时';
        row.lastStatus = '请求超时';
      }
      row.loss = Math.round(row.failed / row.sent * 1000) / 10;
      row.state = 'running';
      state.batchPing.done = rows.filter(r => r.state !== 'pending').length;
      if (state.page === 'services') render({ preserveFocus: true });
      if (row.sent >= demoCount) {
        row.state = row.received ? (row.failed ? 'partial' : 'ok') : 'fail';
        state.batchPing.done = rows.filter(r => r.state === 'ok' || r.state === 'fail' || r.state === 'partial' || r.state === 'disabled').length;
        cursor += 1;
      }
      if (Date.now() - started > 120000) {
        clearInterval(timers.batch);
        timers.batch = null;
        state.batchPing.running = false;
        state.batchPing.finishedAt = Date.now();
        if (state.page === 'services') render();
      }
    }, 140);
  }

  function toggleBatchTarget(host, disabled) {
    const target = String(host || '').trim();
    if (!target) return;
    if (isReal) {
      callReal('batch.pingToggle', { target, disabled }, { errorTitle: '更新目标状态失败' }).then(result => {
        if (!result.ok) return;
        const data = result.data || {};
        const base = state.batchPing || {};
        const rows = Array.isArray(data.batch && data.batch.rows) ? data.batch.rows
          : Array.isArray(base.rows) ? base.rows.slice() : [];
        state.batchPing = Object.assign({}, base, data.batch || {}, { rows });
        state.batchDisabled = rows.filter(row => row.disabled).map(row => row.host);
        if (state.page === 'services') render({ preserveFocus: true });
      });
      return;
    }
    const rows = (state.batchPing && Array.isArray(state.batchPing.rows)) ? state.batchPing.rows : [];
    rows.forEach(row => {
      if (String(row.host).trim().toLowerCase() !== target.toLowerCase()) return;
      row.disabled = disabled;
      if (disabled) {
        if (row.state === 'pending' || row.state === 'running') row.state = 'disabled';
      } else if (row.state === 'disabled') {
        row.state = 'pending';
      }
    });
    state.batchDisabled = rows.filter(row => row.disabled).map(row => row.host);
    if (state.batchPing) {
      state.batchPing.done = rows.filter(r => ['ok', 'fail', 'partial', 'stopped', 'disabled'].indexOf(r.state) >= 0).length;
      state.batchPing.disabled = state.batchDisabled.length;
    }
    if (state.page === 'services') render({ preserveFocus: true });
  }

  function stopBatchPing() {
    if (!state.batchPing || !state.batchPing.running) return;
    if (isReal) {
      state.batchPing = Object.assign({}, state.batchPing, { stopped: true });
      if (state.page === 'services') render({ preserveFocus: true });
      callReal('batch.pingStop', {}, { errorTitle: '停止失败' }).then(result => {
        if (result.ok) pushServiceLog('batchping', 'warn', '批量 Ping 已请求停止');
        else {
          state.batchPing = Object.assign({}, state.batchPing, { stopped: false });
          if (state.page === 'services') render({ preserveFocus: true });
        }
      });
      return;
    }
    if (timers.batch) clearInterval(timers.batch);
    timers.batch = null;
    state.batchPing.running = false;
    state.batchPing.stopped = true;
    state.batchPing.finishedAt = Date.now();
    state.batchPing.rows.forEach(row => { if (row.state === 'pending' || row.state === 'running') row.state = 'stopped'; });
    if (state.page === 'services') render();
    toast('批量探测已停止', '已保留当前结果（演示数据）', 'warn');
  }

  function clearBatchPing() {
    if (state.batchPing && state.batchPing.running) return;
    if (timers.batch) clearInterval(timers.batch);
    timers.batch = null;
    state.batchNotice = '';
    state.probePage.batchping = 1;
    if (isReal) {
      callReal('batch.pingClear', {}, { errorTitle: '清空批量结果失败' }).then(result => {
        state.batchPing = (result.ok && result.data) || { running: false, rows: [], total: 0, done: 0, sent: 0, received: 0 };
        if (state.page === 'services') render();
      });
      return;
    }
    state.batchPing = { running: false, rows: [], total: 0, done: 0, sent: 0, received: 0 };
    if (state.page === 'services') render();
    toast('批量探测结果已清空', '', 'ok');
  }

  function fillBatchSubnet() {
    const adapter = activeAdapter(state.adapter);
    const range = subnetRange(adapter, 254);
    if (!range) {
      toast('无法推断网段', '当前网卡没有可用的 IPv4 地址与掩码。', 'warn');
      return;
    }
    state.batchTargets = range.start + '-' + range.end;
    state.batchNotice = '';
    if (state.page === 'services') render({ preserveFocus: true });
    toast('已填入当前网段', range.start + ' — ' + range.end + ' · ' + range.count + ' 个地址', 'ok');
  }

  function demoTargets(raw) {
    const list = [];
    String(raw || '').replace(/#[^\n\r]*/g, ' ').split(/[\s,;]+/).forEach(token => {
      if (!token) return;
      const range = token.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.)(\d{1,3})-(\d{1,3})$/);
      if (range) {
        const first = Number(range[2]);
        const last = Math.min(Number(range[3]), first + 31);
        for (let n = first; n <= last; n += 1) list.push(range[1] + n);
        return;
      }
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(token) || /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(token)) list.push(token);
    });
    return list.slice(0, 128);
  }

  /* ---------------- Send ---------------- */

  /* The builder used on screen is the very same module the sender loads
     (js/frame.js), so the preview bytes are the transmitted bytes. */
  /* Npcap 设备列表按需加载：只有打开发送页或点“刷新网卡”时才枚举，
     避免启动时因未装 Npcap 而在其它页面弹错。 */
  function loadSendDevices(force) {
    if (!isReal) return Promise.resolve(null);
    if (state.sendDevicesLoading) return Promise.resolve(null);
    state.sendDevicesLoading = true;
    if (force) state.sendDevicesError = '';
    return callReal('capture.devices', {}, { silent: true }).then(result => {
      state.sendDevicesLoading = false;
      state.sendDevicesLoaded = true;
      if (result && result.ok) {
        state.sendDevices = Array.isArray(result.data) ? result.data : [];
        state.sendDevicesError = '';
      } else {
        state.sendDevicesError = (result && result.error) || 'Npcap 设备枚举失败';
      }
      if (state.page === 'send') render({ preserveFocus: true });
      return result;
    });
  }

  /* 次数/间隔的即时校验提示：输入时只改提示文本，不重绘输入框，避免打断输入。 */
  function updateSendHint(el) {
    if (!el || !el.closest) return;
    const field = el.closest('.field');
    const hint = field && field.querySelector('[data-send-hint]');
    if (!hint) return;
    const role = el.dataset ? el.dataset.role : '';
    let issue = '';
    if (role === 'send-count' && SENDCORE.countIssue) issue = SENDCORE.countIssue(el.value);
    if (role === 'send-interval' && SENDCORE.intervalIssue) issue = SENDCORE.intervalIssue(el.value);
    const okText = role === 'send-count' ? '1–100000 次' : '50–60000 ms';
    hint.textContent = issue || okText;
    hint.style.color = issue ? 'var(--amber)' : '';
  }

  /* 发送引擎回传的 fields 数组、导入 JSON 的对象映射和旧版 field 单字段
     统一转换成界面使用的 items 映射。 */
  function variationStateFrom(raw) {
    return SENDCORE.variationStateFrom ? SENDCORE.variationStateFrom(raw) : { enabled: false, items: {} };
  }

  /* 发送网卡的源 MAC / 源 IP 属于网卡派生字段。换卡后清掉此前保存的覆盖值，
     让新网卡的默认地址生效；目的地址、端口、TTL 等与网卡无关的设置保留。 */
  function clearSendSourceOverrides() {
    if (SENDCORE.clearSourceOverrides) SENDCORE.clearSourceOverrides(state.sendFields || {});
    else {
      const fields = state.sendFields || {};
      Object.keys(fields).forEach(key => {
        const item = fields[key];
        if (!item || typeof item !== 'object') return;
        delete item.srcMac;
        delete item.srcIp;
      });
    }
  }

  function sendInputParams(extra) {
    const template = state.sendTemplate || 'arp';
    const fields = Pages._sendFieldsOf(state, template);
    const variationState = Pages._variationOf ? Pages._variationOf(state, template) : { enabled: false, items: [] };
    const variationFields = SENDCORE.variationFields
      ? SENDCORE.variationFields(variationState.items)
      : variationState.items.map(item => ({
        field: item.field,
        mode: item.mode === 'dec' ? 'dec' : 'inc',
        step: Math.max(1, Math.min(1000000, parseInt(item.step, 10) || 1)),
        every: Math.max(1, Math.min(100000, parseInt(item.every, 10) || 1))
      }));
    const variationEnabled = variationFields.length > 0;
    return Object.assign({
      adapterId: state.sendAdapter || state.adapter,
      template,
      fields,
      payload: state.sendPayload || '',
      payloadMode: state.sendPayloadMode || 'ASCII',
      count: SENDCORE.countValue ? SENDCORE.countValue(state.sendCount) : Math.max(1, Math.min(100000, parseInt(state.sendCount, 10) || 1)),
      interval: SENDCORE.intervalValue ? SENDCORE.intervalValue(state.sendInterval) : Math.max(50, Math.min(60000, parseInt(state.sendInterval, 10) || 1000)),
      variation: {
        enabled: variationEnabled,
        fields: variationFields
      },
      log: state.sendLog !== false
    }, extra || {});
  }

  function templateName(template) {
    const list = Pages._templates || [];
    const tpl = list.find(t => t.id === template);
    return tpl ? tpl.name : String(template || '').toUpperCase();
  }

  function startSend() {
    if (state.sending) return;
    const countIssue = SENDCORE.countIssue ? SENDCORE.countIssue(state.sendCount) : '';
    const intervalIssue = SENDCORE.intervalIssue ? SENDCORE.intervalIssue(state.sendInterval) : '';
    if (countIssue || intervalIssue) {
      /* 不再静默钳制：用户填了 0 或 200000 时明确告诉他哪里不对，而不是
         悄悄按 1 / 100000 发出去。 */
      toast('发送参数无效', countIssue || intervalIssue, 'warn');
      if (state.page === 'send') render();
      return;
    }
    const params = sendInputParams();
    const frameError = SENDCORE.frameIssue ? SENDCORE.frameIssue(params.fields, params.payload, params.payloadMode) : '';
    if (frameError) {
      toast('报文参数无效', frameError, 'warn');
      state.sendError = frameError;
      if (state.page === 'send') render({ preserveFocus: true });
      return;
    }
    if (isReal) {
      if (!requireReal('send')) return;
      state.sendError = '';
      state.sending = true;
      state.sendProgress = 0;
      if (state.page === 'send') render();
      callReal('send.start', params, { silent: true, errorTitle: '发送启动失败' }).then(result => {
        if (!result.ok) {
          state.sending = false;
          state.sendError = result.error || '';
          refreshReal({ render: false });
          if (state.page === 'send') render();
          return;
        }
        applySendState(result.data, true);
        if (state.page === 'send') render({ preserveFocus: true });
        toast('发送任务已启动', params.count + ' 个 ' + templateName(params.template) + ' 报文 · 经由 Npcap 发出', 'ok');
      });
      return;
    }
    state.sending = true;
    state.sendProgress = 0;
    state.sendError = '';
    if (state.page === 'send') render();
    toast('开始发送报文', params.count + ' 个 · 间隔 ' + params.interval + ' ms（演示模式不会写入网络）', 'info');
    if (timers.send) clearInterval(timers.send);
    const intervalMs = Math.max(1, Number(params.interval) || 1000);
    const every = Math.max(10, Math.min(intervalMs, 200));
    let elapsed = 0;
    timers.send = setInterval(() => {
      if (!state.sending) return;
      elapsed += every;
      const done = Math.min(params.count, Math.floor(elapsed / intervalMs));
      if (done <= state.sendProgress) return;
      state.sendProgress = done;
      if (state.page === 'send') render({ preserveFocus: true });
      if (state.sendProgress >= params.count) finishSend(true);
    }, every);
  }

  function stopSend() {
    if (!state.sending) return;
    if (isReal) {
      callReal('send.stop', {}, { silent: true, errorTitle: '停止发送失败' }).then(result => {
        if (!result.ok) {
          /* 引擎没答应停止就还在发包，界面不能先装作已停，否则按钮变回“开始”
             而网络上仍有报文出去，用户会以为链路有问题。 */
          render();
          toast('停止发送失败', result.error || '报文可能仍在发送，请再点一次停止。', 'danger');
          return;
        }
        applySendState(result.data, true);
        state.sending = false;
        if (state.page === 'send') render();
        const sent = result.data && Number.isFinite(Number(result.data.sent)) ? Number(result.data.sent) : state.sendProgress;
        toast('发送已停止', '已发送 ' + sent + ' 个报文。', 'warn');
      });
      return;
    }
    finishSend(false);
  }

  function finishSend(completed) {
    if (timers.send) clearInterval(timers.send);
    timers.send = null;
    const sent = state.sendProgress;
    state.sending = false;
    if (completed) {
      state.sendRecent.unshift({
        time: hhmmss(),
        template: templateName(state.sendTemplate),
        target: '(演示) ' + (state.sendPayloadMode === 'HEX' ? 'HEX' : 'ASCII') + ' 载荷',
        count: sent,
        size: (Pages._previewBytes(state.sendTemplate, state).length || 0) + ' B',
        status: 'ok'
      });
      if (state.sendRecent.length > 6) state.sendRecent.pop();
    }
    if (state.page === 'send') render();
    if (completed) toast('发送完成', sent + ' 个报文（演示模式，未写入网卡）。', 'ok');
    else toast('发送已停止', '已发送 ' + sent + ' 个报文。', 'warn');
  }

  let sendPreviewTimer = null;
  let sendPreviewGeneration = 0;
  function scheduleSendPreview() {
    if (state.page !== 'send') return;
    if (sendPreviewTimer) clearTimeout(sendPreviewTimer);
    sendPreviewTimer = setTimeout(() => {
      sendPreviewTimer = null;
      refreshSendPreview();
    }, 220);
  }

  function paintPreviewHex(hex, size, label) {
    const node = document.getElementById('send-preview-hex');
    if (node) node.innerHTML = hexDump(bytesFromHex(hex));
    const meta = document.getElementById('send-preview-meta');
    if (meta) meta.textContent = label + ' · ' + size + ' bytes';
  }

  function refreshSendPreview() {
    if (state.page !== 'send') return;
    const bytes = Pages._previewBytes(state.sendTemplate, state);
    const node = document.getElementById('send-preview-hex');
    if (node) node.innerHTML = Pages._hexPreview(state.sendTemplate, state);
    const meta = document.getElementById('send-preview-meta');
    if (meta) meta.textContent = templateName(state.sendTemplate) + ' · ' + bytes.length + ' bytes';
    if (!isReal) return;
    const params = sendInputParams();
    const generation = ++sendPreviewGeneration;
    callReal('send.preview', params, { silent: true }).then(result => {
      if (generation !== sendPreviewGeneration || state.page !== 'send') return;
      if (!result.ok) {
        state.sendFrameError = result.error || '引擎无法构造该报文';
        if (node) node.innerHTML = Pages._hexPreview(state.sendTemplate, state);
        return;
      }
      const data = result.data || {};
      state.enginePreview = data;
      if (!state.sending && state.sendMeta) {
        state.sendMeta = Object.assign({}, state.sendMeta, { frameHex: data.hex, frameSize: data.size });
      } else if (!state.sending) {
        state.sendMeta = { frameHex: data.hex, frameSize: data.size };
      }
      paintPreviewHex(data.hex, data.size, templateName(params.template) + ' · 引擎字节');
      /* 必须按 id 定位预览卡自己的页脚：发送页第一张卡（报文构造器）也有 .card-foot .mono，
         以前 querySelector 拿到的是那里的 “Ethernet II”，指示器永远不会更新。 */
      const foot = document.getElementById('send-frame-source');
      if (foot) {
        const localHex = bytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
        const engineHex = String(data.hex || '').replace(/\s/g, '').toUpperCase();
        foot.textContent = engineHex && engineHex === localHex ? '与引擎字节一致' : '引擎字节不同，以发送为准';
      }
    });
  }

  function sendConfigObject() {
    const params = sendInputParams();
    return {
      template: params.template,
      adapterId: params.adapterId,
      payloadMode: params.payloadMode,
      payload: params.payload,
      count: params.count,
      interval: params.interval,
      variation: params.variation,
      fields: params.fields
    };
  }

  function openImportTemplateModal() {
    const sample = sendConfigObject();
    openModal({
      title: '导入 / 导出发送配置',
      sub: 'JSON 描述报文模板、字段与发送节奏，可保存到本机后复用。',
      body: '<div class="field"><label class="label">配置内容</label><textarea class="textarea mono" id="import-json" style="min-height:220px">' + esc(JSON.stringify(sample, null, 2)) + '</textarea></div>' +
        '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>识别字段：template、payloadMode（ASCII / HEX）、payload、count、interval、adapterId、variation（enabled 与 fields 数组，每项含 field / mode / step / every；旧版单字段 field 配置仍可导入）、fields。未填写的字段保持当前值。</span></div>',
      footer: '<button class="btn" data-action="export-send-template">' + icon('save') + '导出 JSON</button><button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="apply-import-template">' + icon('upload') + '导入配置</button>'
    });
  }

  /* ---------------- Terminal ---------------- */

  /* 已保存连接的口令只存在于当前进程内存中，关闭软件即失效。 */
  const savedSecrets = {};
  let pendingSaved = null;
  let pendingEdit = false;
  let contextMenuEl = null;

  function currentSession() {
    return state.sessions.find(s => s.id === state.activeSession) || state.sessions[0];
  }

  function terminalOutput(command) {
    const s = currentSession();
    if (!s) return [];
    const lower = command.toLowerCase();
    const prompt = s.prompt;
    if (lower === 'help' || lower === '?') {
      return [
        { c: 't-dim', t: '可用命令：' },
        { c: '', t: '  display version              查看设备版本' },
        { c: '', t: '  display ip interface brief   查看接口地址' },
        { c: '', t: '  display interface brief      查看接口状态' },
        { c: '', t: '  display arp all              查看 ARP 表' },
        { c: '', t: '  ping <ip>                    连通性测试' },
        { c: '', t: '  save                         保存配置' },
        { c: '', t: '  clear                        清屏' }
      ];
    }
    if (lower === 'display version') {
      if (s.type === 'COM') {
        return [
          { c: '', t: 'Cisco IOS XE Software, Version 17.06.04' },
          { c: '', t: 'Cisco IOS Software [Bengaluru], ISR Software (X86_64_LINUX_IOSD-UNIVERSALK9-M)' },
          { c: '', t: 'System image file is "bootflash:isr4300-universalk9.17.06.04.SPA.bin"' },
          { c: '', t: 'Router uptime is 3 weeks, 2 days, 4 hours, 12 minutes' }
        ];
      }
      return [
        { c: '', t: 'Huawei Versatile Routing Platform Software' },
        { c: '', t: 'VRP (R) software, Version 5.170 (S5735 V200R019C10SPC800)' },
        { c: '', t: 'Copyright (C) 2000-2024 Huawei Technologies Co., Ltd.' },
        { c: 't-dim', t: 'Uptime is 42 days, 6 hours, 12 minutes' }
      ];
    }
    if (lower === 'display ip interface brief') {
      return [
        { c: 't-dim', t: 'Interface                    PHY   Protocol IP Address         Description' },
        { c: '', t: 'Vlanif1                  up    up       192.168.1.10/24' },
        { c: '', t: 'Vlanif10                 up    up       10.10.10.1/24' },
        { c: '', t: 'GE0/0/1                  up    up       unassigned         Uplink-Core' },
        { c: '', t: 'GE0/0/24                 down  down     unassigned         Access-PC' }
      ];
    }
    if (lower === 'display interface brief') {
      return [
        { c: 't-dim', t: 'PHY: Physical, *down: administratively down, #down: link down' },
        { c: '', t: 'Interface            PHY  Protocol InUti OutUti  InErrors OutErrors' },
        { c: '', t: 'GE0/0/1              up   up          2%     1%         0         0' },
        { c: '', t: 'GE0/0/2              up   up          0%     0%         0         0' },
        { c: '', t: 'GE0/0/24             down down        0%     0%         0         0' }
      ];
    }
    if (lower === 'display arp all') {
      return [{ c: 't-dim', t: 'IP ADDRESS      MAC ADDRESS        EXPIRE(M) TYPE INTERFACE      VPN-INSTANCE' }]
        .concat(M.ARP_ENTRIES.map(x => ({ c: '', t: x.ip.padEnd(16) + x.mac.padEnd(19) + '18        D    ' + (x.iface || 'GE0/0/1') })));
    }
    if (lower === 'save') {
      return [
        { c: '', t: 'The current configuration is saved successfully.' },
        { c: 't-dim', t: 'Configuration file: flash:/vrpcfg.zip' }
      ];
    }
    if (lower.indexOf('ping ') === 0) {
      const target = command.slice(5).trim();
      if (!parseIP(target) && !isIPv6Text(target)) return [{ c: 't-red', t: 'Error: invalid target address.' }];
      const lines = [{ c: 't-dim', t: 'PING ' + target + ': 56  data bytes, press CTRL_C to break' }];
      for (let i = 1; i <= 4; i++) {
        const ms = 1 + Math.floor(Math.random() * 3);
        lines.push({ c: '', t: '    Reply from ' + target + ': bytes=56 Sequence=' + i + ' ttl=64 time=' + ms + ' ms' });
      }
      lines.push({ c: 't-dim', t: '  --- ' + target + ' ping statistics ---' });
      lines.push({ c: '', t: '    4 packet(s) transmitted, 4 packet(s) received, 0.00% packet loss' });
      return lines;
    }
    if (lower.indexOf('tracert ') === 0 || lower.indexOf('traceroute ') === 0) {
      return [
        { c: 't-dim', t: 'traceroute to ' + command.split(/\s+/)[1] + ', 30 hops max, 40 byte packets' },
        { c: '', t: ' 1  192.168.100.1  1.2 ms  0.9 ms  1.1 ms' },
        { c: '', t: ' 2  10.46.250.1    2.8 ms  3.1 ms  2.6 ms' },
        { c: '', t: ' 3  * * *' },
        { c: 't-dim', t: 'Trace complete.' }
      ];
    }
    if (lower === 'exit' || lower === 'quit' || lower === 'logout') {
      return [{ c: 't-amber', t: 'Connection closed by foreign host.' }];
    }
    if (lower === 'display clock') {
      return [{ c: '', t: new Date().toString() }];
    }
    return [{ c: 't-red', t: "Error: Unrecognized command found at '^' position." }];
  }

  function runTerminalCommand(command, sendAll) {
    const s = currentSession();
    if (!s) return;
    const raw = String(command == null ? '' : command).trim();
    if (raw) {
      termHistory.push(raw);
      if (termHistory.length > 80) termHistory.shift();
      termHistoryIndex = termHistory.length;
    }
    if (raw.toLowerCase() === 'clear' || raw.toLowerCase() === 'cls') {
      s.lines = [{ c: 't-dim', t: isReal ? '（本地清屏，远端会话仍在继续）' : s.prompt }];
      state.focusTerminal = true;
      render();
      return;
    }
    if (isReal) {
      if (!raw) return;
      const targets = sendAll ? state.sessions.filter(x => x.status === 'connected') : [s];
      if (!targets.length) {
        toast('没有已连接会话', '请先建立至少一个连接。', 'warn');
        return;
      }
      if (!sendAll && s.status !== 'connected') {
        toast('会话未连接', s.error || (s.status === 'connecting' ? '正在连接，请稍候。' : '该会话当前不可用，请重新连接。'), 'warn');
        return;
      }
      const writes = targets.map(target => callReal('terminal.write', { id: target.id, data: raw + '\n' }, { silent: true, errorTitle: '命令发送失败' }).then(result => {
        if (result.ok) return true;
        target.lines.push({ c: 't-red', t: '写入失败：' + result.error });
        if (state.page === 'terminal' && state.activeSession === target.id) render({ preserveFocus: true });
        return false;
      }));
      if (!sendAll) return;
      /* 失败计数必须等所有写入返回后再统计：同步读取永远是 0。 */
      Promise.all(writes).then(oks => {
        const failed = oks.filter(ok => !ok).length;
        toast(failed ? '部分会话发送失败' : '已发送到全部会话',
          raw + ' · 成功 ' + (targets.length - failed) + ' / ' + targets.length + (failed ? ' · 失败 ' + failed : ''),
          failed ? 'warn' : 'ok');
      });
      return;
    }
    const targets = sendAll ? state.sessions.filter(x => x.status === 'connected') : [s];
    targets.forEach(target => {
      target.lines.push({ c: 't-prompt', t: target.prompt + (raw ? ' ' + raw : '') });
      if (raw) {
        const output = terminalOutput(raw);
        output.forEach(line => target.lines.push(line));
        if (raw.toLowerCase() === 'reset counters interface') state.counters = state.counters.map(c => ({ name: c.name, current: '0', delta: '0', rate: '0/s' }));
      }
      target.lines.push({ c: 't-prompt', t: target.prompt });
      if (target.lines.length > 500) target.lines = target.lines.slice(-500);
    });
    state.focusTerminal = true;
    render();
  }

  const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
  const PARITY_CHOICES = [['None', '无 (None)'], ['Odd', '奇 (Odd)'], ['Even', '偶 (Even)'], ['Mark', '标记 (Mark)'], ['Space', '空格 (Space)']];
  const STOP_CHOICES = [['One', '1'], ['OnePointFive', '1.5'], ['Two', '2']];

  function optionList(values, selected) {
    return values.map(item => {
      const value = Array.isArray(item) ? item[0] : item;
      const label = Array.isArray(item) ? item[1] : item;
      return '<option value="' + esc(value) + '"' + (String(value) === String(selected) ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
  }

  function syncComDescription() {
    const select = document.getElementById('session-com-port');
    const desc = document.getElementById('serial-desc');
    if (!select || !desc) return;
    const item = (state.serialPorts || []).find(p => String(p.name).toUpperCase() === String(select.value).toUpperCase());
    desc.textContent = item && item.description ? item.description : (select.value ? '未提供设备描述' : '');
  }

  function fillComPortOptions(preselect) {
    const select = document.getElementById('session-com-port');
    if (!select) return;
    const ports = Array.isArray(state.serialPorts) ? state.serialPorts : [];
    const want = String(preselect || select.value || '').toUpperCase();
    const has = ports.some(p => String(p.name).toUpperCase() === want);
    const options = ports.map(p => '<option value="' + esc(p.name) + '"' + (String(p.name).toUpperCase() === want ? ' selected' : '') + '>' +
      esc(p.name) + (p.description ? ' · ' + esc(p.description) : '') + '</option>');
    if (want && !has) options.unshift('<option value="' + esc(want) + '" selected>' + esc(want) + '（当前未检测到）</option>');
    if (!options.length) options.push('<option value="">未检测到串口设备</option>');
    select.innerHTML = options.join('');
    const hint = document.getElementById('serial-hint');
    if (hint) {
      if (state.serialPortsLoading) hint.textContent = '正在向系统查询串口…';
      else if (state.serialPortsError) hint.textContent = '读取失败：' + state.serialPortsError;
      else if (!ports.length) hint.textContent = '系统未返回串口。请连接 USB 转串口设备后点击“刷新串口”。';
      else hint.textContent = '已检测到 ' + ports.length + ' 个串口，可直接选择。';
    }
    syncComDescription();
  }

  function loadSerialPorts(preselect, force) {
    if (!isReal) {
      state.serialPorts = [
        { name: 'COM1', description: '演示串口 · Communications Port' },
        { name: 'COM3', description: '演示串口 · USB-SERIAL CH340' }
      ];
      state.serialPortsLoading = false;
      state.serialPortsError = '';
      fillComPortOptions(preselect);
      return;
    }
    if (state.serialPortsLoading) return;
    state.serialPortsLoading = true;
    state.serialPortsError = '';
    const select = document.getElementById('session-com-port');
    if (select) select.innerHTML = '<option value="">正在读取串口…</option>';
    const hint = document.getElementById('serial-hint');
    if (hint) hint.textContent = '正在向系统查询串口…';
    callReal('terminal.serialPorts', { force: Boolean(force) }, { silent: true }).then(result => {
      state.serialPortsLoading = false;
      if (!result.ok) {
        state.serialPortsError = result.error || '无法读取串口';
        state.serialPorts = [];
      } else {
        const data = result.data || {};
        state.serialPorts = Array.isArray(data.ports) ? data.ports : [];
        state.serialPortsError = data.error || '';
      }
      fillComPortOptions(preselect);
    });
  }

  function updateSessionTypeFields(type) {
    const value = String(type || '').toUpperCase();
    const serial = value === 'COM';
    document.querySelectorAll('[data-net-field]').forEach(el => { el.style.display = serial ? 'none' : ''; });
    const box = document.getElementById('serial-config');
    if (box) box.style.display = serial ? '' : 'none';
    if (serial) {
      const auto = document.querySelector('[data-role="session-auto"]');
      if (auto) auto.checked = false;
      if (!state.serialPorts.length && !state.serialPortsLoading) loadSerialPorts(fieldVal('session-com-port'));
    }
  }

  function openNewSessionModal(prefill) {
    const preset = prefill || {};
    pendingEdit = !!preset.edit;
    pendingSaved = preset.id ? preset : null;
    const type = String(preset.type || 'SSH').toUpperCase();
    const defaultPort = type === 'TELNET' ? '23' : type === 'FTP' ? '21' : type === 'COM' ? '115200' : '22';
    const secret = pendingSaved ? savedSecrets[pendingSaved.id] : '';
    const hasSavedPassword = !!(pendingSaved && pendingSaved.hasPassword);
    const passwordPlaceholder = hasSavedPassword ? '已加密保存，留空直接使用' : secret ? '使用本次运行中记住的口令' : '••••••••';
    const saveOption = pendingEdit
      ? '<label class="checkbox"><input type="checkbox" data-role="session-save-pass"' + (hasSavedPassword ? ' checked' : '') + '>保存密码（系统加密存储，取消则清除）</label>'
      : pendingSaved
        ? '<label class="checkbox"><input type="checkbox" data-role="session-save-pass"' + (hasSavedPassword ? ' checked' : '') + '>更新保存的密码（系统加密）</label>'
        : '<label class="checkbox"><input type="checkbox" data-role="session-save-conn" checked>保存到连接列表（含密码，系统加密保存）</label>';
    const typeOptions = ['SSH', 'TELNET', 'COM'];
    /* 旧版本保存过 FTP 连接时仍允许编辑，但新建下拉不再提供 FTP。 */
    if (typeOptions.indexOf(type) < 0) typeOptions.push(type);
    const options = typeOptions.map(t => '<option' + (t === type ? ' selected' : '') + '>' + t + '</option>').join('');
    const baudValue = type === 'COM' ? (preset.port || 115200) : defaultPort;
    openModal({
      title: pendingEdit ? '编辑已保存连接' : pendingSaved ? '连接已保存会话' : '新建终端连接',
      sub: pendingEdit ? '只更新保存记录，不会立即发起连接。' : pendingSaved ? (pendingSaved.name + (hasSavedPassword ? ' · 密码已加密保存' : ' · 未保存密码')) : '建立 SSH、Telnet 或串口会话。',
      wide: true,
      body: '<div class="form-grid g3">' +
        '<div class="field"><label class="label">连接类型</label><select class="select" data-role="session-type">' + options + '</select></div>' +
        '<div class="field"><label class="label">会话名称</label><input class="input" data-role="session-name" value="' + esc(preset.name || '') + '" placeholder="实验室核心交换机"></div>' +
        '<div class="field" data-net-field><label class="label">主机地址</label><input class="input mono" data-role="session-host" value="' + esc(preset.host || '') + '" placeholder="192.168.1.10 / 2001:db8::10"></div>' +
        '<div class="field" data-net-field><label class="label">端口</label><input class="input mono" data-role="session-port" value="' + esc(type === 'COM' ? '' : (preset.port || defaultPort)) + '" placeholder="' + defaultPort + '"></div>' +
        '<div class="field" data-net-field><label class="label">用户名</label><input class="input" data-role="session-user" value="' + esc(preset.user || '') + '" placeholder="admin"></div>' +
        '<div class="field" data-net-field><label class="label">密码</label><input class="input" type="password" data-role="session-password" placeholder="' + passwordPlaceholder + '"></div>' +
      '</div>' +
      '<div class="serial-config" id="serial-config" style="display:' + (type === 'COM' ? '' : 'none') + '">' +
        '<div class="serial-head"><span class="serial-title">' + icon('ethernet') + '串口参数</span>' +
          '<button class="btn sm" data-action="refresh-serial">' + icon('refresh') + '刷新串口</button></div>' +
        '<div class="form-grid g3">' +
          '<div class="field span-full"><label class="label">串口设备</label><select class="select mono" id="session-com-port" data-role="session-com-port"></select>' +
            '<div class="help-text" id="serial-hint">正在读取系统串口…</div><div class="help-text mono" id="serial-desc"></div></div>' +
          '<div class="field"><label class="label">波特率</label><select class="select mono" data-role="session-baud">' + optionList(BAUD_RATES, baudValue) + '</select></div>' +
          '<div class="field"><label class="label">数据位</label><select class="select mono" data-role="session-data-bits">' + optionList([5, 6, 7, 8], preset.dataBits || 8) + '</select></div>' +
          '<div class="field"><label class="label">校验位</label><select class="select mono" data-role="session-parity">' + optionList(PARITY_CHOICES, preset.parity || 'None') + '</select></div>' +
          '<div class="field"><label class="label">停止位</label><select class="select mono" data-role="session-stop-bits">' + optionList(STOP_CHOICES, preset.stopBits || 'One') + '</select></div>' +
        '</div>' +
        '<div class="help-text">串口列表来自当前 Windows 的串口设备；如果使用 USB 转串口，请先安装驱动并连接设备。</div>' +
      '</div>' +
      '<div class="checks-stack" style="margin-top:14px">' +
        '<label class="checkbox"><input type="checkbox" data-role="session-auto"' + (preset.autoLogin === false ? '' : ' checked') + '>自动登录（Telnet 自动发送用户名与口令）</label>' +
        saveOption +
        '<label class="checkbox"><input type="checkbox" data-role="session-save-log"' + (preset.saveLog ? ' checked' : '') + '>本次会话写入日志文件</label>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:14px">' + icon('shield') + '<span>' + (isReal
        ? '密码使用系统加密保存在本机，不会上传；SSH 私钥口令仍只在本次运行中使用。首次连接的 SSH 主机密钥需要人工确认后才会记住。'
        : '浏览器演示不会建立真实连接。') + '</span></div>',
      footer: pendingEdit
        ? '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="update-saved">' + icon('save') + '保存修改</button>'
        : '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="create-session">' + icon('terminal') + '建立连接</button>'
    });
    if (type === 'COM') {
      loadSerialPorts(preset.host || '');
      updateSessionTypeFields('COM');
    }
  }

  function openSavedEditor(id) {
    const conn = state.savedConnections.find(c => c.id === id);
    if (!conn) return;
    openNewSessionModal(Object.assign({}, conn, { edit: true }));
  }

  function updateSavedConnection() {
    const type = String(fieldVal('session-type') || 'SSH').toUpperCase();
    const name = String(fieldVal('session-name')).trim();
    const serial = type === 'COM';
    const host = serial ? String(fieldVal('session-com-port')).trim() : String(fieldVal('session-host')).trim().replace(/^\[|\]$/g, '');
    const port = serial ? String(fieldVal('session-baud')).trim() : String(fieldVal('session-port')).trim();
    if (!host) {
      toast('信息不完整', serial ? '请选择串口设备。' : '主机地址不能为空。', 'warn');
      return;
    }
    const item = {
      id: pendingSaved ? pendingSaved.id : '',
      type,
      name: name || (type + ' ' + host),
      host,
      port,
      user: serial ? '' : String(fieldVal('session-user')).trim(),
      autoLogin: serial ? false : Boolean(fieldVal('session-auto')),
      saveLog: Boolean(fieldVal('session-save-log')),
      password: serial ? '' : String(fieldVal('session-password')),
      savePassword: serial ? false : Boolean(fieldVal('session-save-pass')),
      dataBits: serial ? Number(fieldVal('session-data-bits')) || 8 : undefined,
      parity: serial ? String(fieldVal('session-parity') || 'None') : undefined,
      stopBits: serial ? String(fieldVal('session-stop-bits') || 'One') : undefined
    };
    if (isReal) {
      /* 这里不能用 silent:true：引擎在“密码加密失败/存储写入失败”时会明确报错，
         静默会让更新按钮看起来成功了，实际什么都没写进去。 */
      callReal('terminal.saveConnection', item, { errorTitle: '保存失败' }).then(result => {
        if (!result.ok) return;
        state.savedConnections = (result.data && result.data.connections) || state.savedConnections;
        const saved = result.data && result.data.connection;
        const warning = result.data && result.data.warning;
        closeModal();
        render({ preserveFocus: true });
        if (warning) toast('保存连接已更新，但密码未落盘', warning, 'warn');
        else toast('保存连接已更新', item.name + (saved && saved.hasPassword ? ' · 密码已加密保存' : ' · 未保存密码'), 'ok');
      });
      return;
    }
    const index = state.savedConnections.findIndex(c => c.id === item.id);
    if (index >= 0) state.savedConnections[index] = Object.assign({}, state.savedConnections[index], item);
    else state.savedConnections.unshift(item);
    closeModal();
    render({ preserveFocus: true });
    toast('保存连接已更新', item.name + '（演示模式）', 'ok');
  }

  function rememberConnection(row) {
    if (!row || !row.host) return;
    const existing = state.savedConnections.find(c => c.type === row.type && c.host === row.host && String(c.port) === String(row.port));
    const item = {
      id: row.id || (pendingSaved && pendingSaved.id) || (existing && existing.id) || ('conn-' + Date.now().toString(36)),
      type: row.type,
      name: row.name || (row.type + ' ' + row.host),
      host: row.host,
      port: row.port,
      user: row.user || '',
      autoLogin: row.autoLogin !== false,
      saveLog: Boolean(row.saveLog),
      password: row.password || '',
      savePassword: row.savePassword !== false,
      sessionId: row.sessionId || '',
      dataBits: row.dataBits,
      parity: row.parity,
      stopBits: row.stopBits
    };
    if (isReal) {
      callReal('terminal.saveConnection', item, { errorTitle: '保存连接失败' }).then(result => {
        if (!result.ok) return;
        if (result.data) state.savedConnections = result.data.connections || [];
        const saved = result.data && result.data.connection;
        const warning = result.data && result.data.warning;
        if (warning) toast('连接已保存，但密码未落盘', warning, 'warn');
        else toast('连接已保存', item.name + (saved && saved.hasPassword ? ' · 密码已加密保存' : ' · 未保存密码'), 'ok');
      });
    } else {
      const { password, savePassword, sessionId, ...visible } = item;
      const index = state.savedConnections.findIndex(c => c.id === visible.id);
      if (index >= 0) state.savedConnections[index] = visible;
      else state.savedConnections.unshift(visible);
      toast('连接已保存', visible.name + '（演示模式仅保存在当前页面）', 'ok');
    }
  }

  function openSavedConnection(id) {
    const conn = state.savedConnections.find(c => c.id === id);
    if (!conn) return;
    openNewSessionModal(conn);
  }

  function deleteSavedConnection(id) {
    const conn = state.savedConnections.find(c => c.id === id);
    if (!conn) return;
    openConfirm({
      title: '删除已保存连接',
      text: '将删除“' + esc(conn.name) + '”的保存记录，不会影响当前已建立的会话。',
      danger: true,
      confirmText: '删除',
      onConfirm: () => {
        closeModal();
        if (isReal) {
          callReal('terminal.deleteConnection', { id }, { errorTitle: '删除保存连接失败' }).then(result => {
            if (result.ok) {
              if (result.data) state.savedConnections = result.data.connections || [];
              toast('已删除保存连接', conn.name, 'ok');
            }
            render({ preserveFocus: true });
          });
        } else {
          state.savedConnections = state.savedConnections.filter(c => c.id !== id);
          render({ preserveFocus: true });
          toast('已删除保存连接', conn.name, 'ok');
        }
      }
    });
  }

  function saveCurrentConnection(id) {
    const s = id ? state.sessions.find(x => x.id === id) : currentSession();
    if (!s) {
      toast('没有可保存的会话', '先建立连接，再保存到连接列表。', 'warn');
      return;
    }
    rememberConnection({
      id: '',
      type: s.type,
      name: s.name,
      host: s.host,
      port: s.port,
      user: s.user === '—' ? '' : s.user,
      autoLogin: true,
      saveLog: Boolean(s.saveLog),
      sessionId: s.id,
      savePassword: true,
      dataBits: s.dataBits,
      parity: s.parity,
      stopBits: s.stopBits
    });
  }

  function createSession() {
    const type = String(fieldVal('session-type') || 'SSH').toUpperCase();
    const serial = type === 'COM';
    const name = String(fieldVal('session-name')).trim();
    const host = serial ? String(fieldVal('session-com-port')).trim() : String(fieldVal('session-host')).trim().replace(/^\[|\]$/g, '');
    const port = serial ? String(fieldVal('session-baud') || '115200').trim() : String(fieldVal('session-port')).trim();
    const user = String(fieldVal('session-user')).trim();
    let password = String(fieldVal('session-password'));
    if (!password && pendingSaved && savedSecrets[pendingSaved.id]) password = savedSecrets[pendingSaved.id];
    const autoLogin = serial ? false : Boolean(fieldVal('session-auto'));
    const saveConn = Boolean(fieldVal('session-save-conn'));
    const savePass = Boolean(fieldVal('session-save-pass'));
    const saveLog = Boolean(fieldVal('session-save-log'));
    const serialOptions = serial ? {
      dataBits: Number(fieldVal('session-data-bits')) || 8,
      parity: String(fieldVal('session-parity') || 'None'),
      stopBits: String(fieldVal('session-stop-bits') || 'One')
    } : {};
    if (!host) {
      toast('信息不完整', (serial ? '请选择串口设备。' : '主机地址不能为空。'), 'warn');
      return;
    }
    const connection = Object.assign({ type, name, host, port, user, autoLogin, saveLog }, serialOptions);
    if (isReal) {
      closeModal();
      const params = Object.assign({ type, name: name || (type + ' ' + host), host, port, user, password, autoLogin, saveLog, savedId: pendingSaved ? pendingSaved.id : '' }, serialOptions);
      callReal('terminal.create', params, { silent: true, errorTitle: type + ' 连接失败' }).then(result => {
        if (!result.ok) {
          toast('连接未建立', result.error, 'danger');
          if (state.page !== 'terminal') navigate('terminal');
          else render({ preserveFocus: true });
          return;
        }
        const session = mergeSession(result.data);
        if (session) state.activeSession = session.id;
        if (password && pendingSaved) savedSecrets[pendingSaved.id] = password;
        if (saveConn) {
          rememberConnection(Object.assign({}, connection, { password, savePassword: true, sessionId: session ? session.id : '' }));
        } else if (savePass && pendingSaved && password) {
          callReal('terminal.saveConnection', Object.assign({}, pendingSaved, { id: pendingSaved.id, password, savePassword: true }), { silent: true, errorTitle: '保存密码失败' }).then(saved => {
            if (saved.ok && saved.data) state.savedConnections = saved.data.connections || state.savedConnections;
          });
        }
        pendingSaved = null;
        pendingEdit = false;
        state.termDraft = '';
        state.focusTerminal = true;
        if (state.page !== 'terminal') navigate('terminal');
        else render({ preserveFocus: true });
        toast('会话已连接', session ? (session.type + ' · ' + session.host + (serial ? ' · ' + session.port + ' baud' : ':' + session.port)) : type, 'ok');
      });
      return;
    }
    const id = 'sess-' + Date.now();
    const base = (name || host).replace(/\s+/g, '-').toUpperCase().slice(0, 18);
    const prompt = type === 'FTP' ? 'ftp>' : '<' + base + '>';
    state.sessions.push({
      id, type, name: name || (type + ' ' + host), host, port, user: user || 'admin',
      status: 'connected', prompt, started: '刚刚连接', startedAt: Date.now(), rxBytes: 0, txBytes: 0, saveLog,
      lines: [
        { c: 't-dim', t: 'Connecting to ' + host + (port ? (serial ? ' · ' + port + ' baud' : ':' + port) : '') + ' …' },
        { c: 't-green', t: 'Login authentication succeeded.' },
        { c: '', t: '' },
        { c: 't-cyan', t: serial ? 'Serial console ready. ' + port + ' ' + (serialOptions.dataBits || 8) + '-' + String(serialOptions.parity || 'None').charAt(0) + '-' + (serialOptions.stopBits === 'Two' ? '2' : '1') : 'NetDeck virtual terminal ready.' },
        { c: '', t: '' },
        { c: 't-prompt', t: prompt }
      ]
    });
    state.activeSession = id;
    if (saveConn) rememberConnection(connection);
    pendingSaved = null;
    pendingEdit = false;
    state.termDraft = '';
    closeModal();
    state.focusTerminal = true;
    navigate('terminal');
    toast('会话已建立', type + ' · ' + (name || host) + '（演示数据，未真正连接）', 'warn');
  }

  function closeSession(id) {
    const s = state.sessions.find(x => x.id === id);
    const drop = () => {
      state.sessions = state.sessions.filter(x => x.id !== id);
      if (state.activeSession === id) state.activeSession = state.sessions.length ? state.sessions[0].id : '';
      state.focusTerminal = true;
      render();
      toast('会话已关闭', s ? s.name : '', 'warn');
    };
    if (isReal) {
      callReal('terminal.close', { id }, { errorTitle: '关闭会话失败' }).then(result => {
        /* 引擎没有确认关闭时不能把会话从列表里抹掉，否则底层连接仍在运行却无从管理。 */
        if (!result.ok) { refreshReal({ render: true }); return; }
        drop();
      });
      return;
    }
    drop();
  }

  function switchSession(id) {
    if (!state.sessions.some(x => x.id === id)) return;
    state.activeSession = id;
    state.termDraft = '';
    state.focusTerminal = true;
    render();
  }

  function closeDisconnectedSessions() {
    const targets = state.sessions.filter(x => x.status !== 'connected' && x.status !== 'connecting');
    if (!targets.length) {
      toast('没有需要清理的会话', '所有会话都处于连接中或已连接。', 'info');
      return;
    }
    const ids = targets.map(x => x.id);
    const drop = () => {
      state.sessions = state.sessions.filter(x => !ids.includes(x.id));
      if (!state.sessions.some(x => x.id === state.activeSession)) {
        state.activeSession = state.sessions.length ? state.sessions[0].id : '';
      }
      state.focusTerminal = true;
      render();
      toast('已清理断开会话', ids.length + ' 个会话已从列表移除', 'warn');
    };
    if (isReal) {
      Promise.all(ids.map(id => callReal('terminal.close', { id }, { silent: true }))).then(() => drop());
      return;
    }
    drop();
  }

  function reconnectSession(id) {
    const s = state.sessions.find(x => x.id === id);
    if (!s) return;
    if (s.status === 'connected') {
      toast('无需重新连接', s.name + ' 仍处于连接状态。', 'warn');
      return;
    }
    if (s.status === 'connecting') {
      toast('正在连接', s.name + ' 尚未完成连接，请稍候。', 'warn');
      return;
    }
    state.activeSession = id;
    state.termDraft = '';
    if (isReal) {
      callReal('terminal.reconnect', { id }, { errorTitle: '重新连接失败' }).then(result => {
        if (result.ok && result.data) mergeSession(result.data);
        render({ preserveFocus: true });
        if (result.ok) toast('正在重新连接', s.name + ' · ' + s.host + (s.port ? ':' + s.port : ''), 'ok');
      });
      return;
    }
    s.status = 'connected';
    s.error = '';
    s.startedAt = Date.now();
    s.lines = (s.lines || []).concat([
      { c: 't-dim', t: '--- ' + new Date().toLocaleTimeString() + ' 重新连接（演示） ---' },
      { c: 't-prompt', t: s.prompt }
    ]);
    state.focusTerminal = true;
    render();
    toast('已重新连接', s.name + '（演示模式）', 'ok');
  }

  function editSessionConnection(id) {
    const s = state.sessions.find(x => x.id === id);
    if (!s) return;
    const saved = state.savedConnections.find(c => c.type === s.type && c.host === s.host && String(c.port) === String(s.port));
    if (saved) {
      openSavedEditor(saved.id);
      return;
    }
    openNewSessionModal({
      type: s.type,
      name: s.name,
      host: s.host,
      port: s.port,
      user: s.user === '—' ? '' : s.user,
      autoLogin: true,
      saveLog: Boolean(s.saveLog),
      dataBits: s.dataBits,
      parity: s.parity,
      stopBits: s.stopBits
    });
  }

  /* 源地址选择器：原生 datalist 的弹层由系统绘制，窗口滚动/移动后会留在原地，
     Windows 上尤其明显。这里改为把页面内的候选列表克隆到 body，用 fixed 定位
     锚在输入框下方，滚动时直接关闭，彻底避免“跑偏”。 */
  let sourceMenuEl = null;
  let sourceMenuAnchor = null;

  function closeSourceMenu() {
    if (sourceMenuEl) {
      sourceMenuEl.remove();
      sourceMenuEl = null;
    }
    if (sourceMenuAnchor) {
      sourceMenuAnchor.setAttribute('aria-expanded', 'false');
      sourceMenuAnchor = null;
    }
  }

  function placeSourceMenu() {
    if (!sourceMenuEl || !sourceMenuAnchor) return;
    const anchor = sourceMenuAnchor.closest('.source-wrap') || sourceMenuAnchor;
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(rect.width, 300);
    const gap = 6;
    const margin = 8;
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const height = sourceMenuEl.offsetHeight;
    let top = rect.bottom + gap;
    if (top + height > window.innerHeight - margin && rect.top - gap - height >= margin) {
      top = rect.top - gap - height;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
    sourceMenuEl.style.left = Math.round(left) + 'px';
    sourceMenuEl.style.top = Math.round(top) + 'px';
    sourceMenuEl.style.width = Math.round(Math.min(width, window.innerWidth - margin * 2)) + 'px';
  }

  function focusSourceOption(menu, next) {
    if (!menu) return;
    const options = Array.from(menu.querySelectorAll('.source-option'));
    if (!options.length) return;
    const index = options.indexOf(document.activeElement);
    const target = next
      ? options[(index + 1 + options.length) % options.length]
      : options[(index - 1 + options.length) % options.length];
    if (target) target.focus();
  }

  /* 弹层内容来自页面里的隐藏模板：重绘后本机地址可能已经变化，按新模板刷新，
     并在焦点原本落在某个候选项上时把焦点放回同一条，避免遥测重绘打断键盘选择。 */
  function fillSourceMenu(menu, templateHtml) {
    const active = document.activeElement;
    const keep = menu.contains(active) ? active.dataset.value : null;
    if (menu.innerHTML === templateHtml) return;
    menu.innerHTML = templateHtml;
    menu.classList.toggle('scrollable', menu.scrollHeight > menu.clientHeight);
    if (keep == null) return;
    const target = Array.from(menu.querySelectorAll('.source-option')).find(o => o.dataset.value === keep);
    if (target) {
      target.classList.add('focus');
      target.focus({ preventScroll: true });
    }
  }

  function reanchorSourceMenu() {
    if (!sourceMenuEl) return;
    const role = sourceMenuEl.dataset.sourceFor;
    const wrap = view.querySelector('[data-source-wrap="' + role + '"]');
    const trigger = wrap ? wrap.querySelector('[data-action="source-menu"]') : null;
    const template = wrap ? wrap.querySelector('[data-source-menu]') : null;
    /* 控件已不在当前页（切页、变成禁用态重绘）才收起，仍在就按新节点重新锚定。 */
    if (!trigger || !template) {
      closeSourceMenu();
      return;
    }
    if (sourceMenuAnchor && sourceMenuAnchor !== trigger) sourceMenuAnchor.setAttribute('aria-expanded', 'false');
    sourceMenuAnchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    fillSourceMenu(sourceMenuEl, template.innerHTML);
    placeSourceMenu();
  }

  function openSourceMenu(trigger) {
    if (!trigger) return;
    const role = trigger.dataset.for;
    const wrap = trigger.closest('.source-wrap');
    if (!role || !wrap) return;
    if (sourceMenuEl && sourceMenuEl.dataset.sourceFor === role) {
      closeSourceMenu();
      return;
    }
    closeSourceMenu();
    const template = wrap.querySelector('[data-source-menu]');
    if (!template) return;
    const menu = document.createElement('div');
    menu.className = 'source-menu source-pop';
    menu.dataset.sourceFor = role;
    menu.setAttribute('role', 'listbox');
    menu.innerHTML = template.innerHTML;
    document.body.appendChild(menu);
    sourceMenuEl = menu;
    sourceMenuAnchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    placeSourceMenu();
    if (menu.scrollHeight > menu.clientHeight) menu.classList.add('scrollable');
    const selected = menu.querySelector('.source-option.selected') || menu.querySelector('.source-option');
    if (selected) {
      selected.classList.add('focus');
      selected.scrollIntoView({ block: 'nearest' });
      selected.focus({ preventScroll: true });
    }
    menu.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const anchor = sourceMenuAnchor;
        closeSourceMenu();
        if (anchor) anchor.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        focusSourceOption(menu, e.key === 'ArrowDown');
        return;
      }
      /* 菜单里的“启用双栈”是普通按钮，允许用键盘触发。 */
      if (e.key === 'Enter' || e.key === ' ') {
        const btn = e.target.closest('button');
        if (btn) {
          e.preventDefault();
          btn.click();
        }
      }
    });
  }

  function closeContextMenu() {
    if (!contextMenuEl) return;
    contextMenuEl.remove();
    contextMenuEl = null;
  }

  function showContextMenuAt(x, y, items) {
    closeContextMenu();
    const el = document.createElement('div');
    el.className = 'context-menu';
    el.setAttribute('role', 'menu');
    el.innerHTML = items.map(item => item.sep
      ? '<div class="context-sep" role="separator"></div>'
      : '<button type="button" class="context-item' + (item.danger ? ' danger' : '') + '" role="menuitem"' +
        (item.disabled ? ' disabled' : '') + ' data-menu-id="' + esc(item.id) + '">' +
        icon(item.icon || 'chevron-right') + '<span class="context-label">' + esc(item.label) + '</span>' +
        (item.hint ? '<span class="context-hint">' + esc(item.hint) + '</span>' : '') +
        '</button>').join('');
    document.body.appendChild(el);
    contextMenuEl = el;
    const rect = el.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
    el.addEventListener('click', e => {
      const btn = e.target.closest('[data-menu-id]');
      if (!btn || btn.disabled) return;
      const item = items.find(i => i.id === btn.dataset.menuId);
      closeContextMenu();
      if (item && typeof item.run === 'function') item.run();
    });
    el.addEventListener('keydown', e => {
      const buttons = Array.from(el.querySelectorAll('.context-item:not([disabled])'));
      const index = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); closeContextMenu(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(index + 1 + buttons.length) % buttons.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(index - 1 + buttons.length) % buttons.length].focus(); }
    });
    const first = el.querySelector('.context-item:not([disabled])');
    if (first) first.focus();
  }

  function openTerminalContextMenu(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const savedEl = target.closest('.saved-item');
    if (savedEl) {
      const conn = state.savedConnections.find(c => c.id === savedEl.dataset.id);
      if (!conn) return;
      event.preventDefault();
      const live = state.sessions.find(x => x.type === conn.type && x.host === conn.host && String(x.port) === String(conn.port));
      const liveConnected = live && live.status === 'connected';
      const liveConnecting = live && live.status === 'connecting';
      const items = live
        ? [
          { id: 'switch', label: '切换到此会话', icon: 'terminal', disabled: live.id === state.activeSession, run: () => switchSession(live.id) },
          { id: 'reconnect', label: liveConnecting ? '正在连接…' : liveConnected ? '重新连接（已连接）' : '重新连接', icon: 'refresh', disabled: liveConnected || liveConnecting, run: () => reconnectSession(live.id) }
        ]
        : [{ id: 'open', label: '连接', icon: 'play', run: () => openSavedConnection(conn.id) }];
      showContextMenuAt(event.clientX, event.clientY, items.concat([
        { id: 'edit', label: '编辑连接…', icon: 'edit', run: () => openSavedEditor(conn.id) },
        { id: 'copy', label: '复制地址', icon: 'copy', run: () => copyText(conn.host + (conn.port ? ':' + conn.port : ''), '地址已复制。') },
        { sep: true },
        { id: 'delete', label: '删除', icon: 'trash', danger: true, run: () => deleteSavedConnection(conn.id) }
      ]));
      return;
    }
    const sessionEl = target.closest('.session-item, .term-tab');
    if (sessionEl) {
      const s = state.sessions.find(x => x.id === sessionEl.dataset.id);
      if (!s) return;
      event.preventDefault();
      const connected = s.status === 'connected';
      const connecting = s.status === 'connecting';
      showContextMenuAt(event.clientX, event.clientY, [
        { id: 'switch', label: '切换到此会话', icon: 'terminal', disabled: s.id === state.activeSession, run: () => switchSession(s.id) },
        { id: 'reconnect', label: connecting ? '正在连接…' : connected ? '重新连接（已连接）' : '重新连接', icon: 'refresh', disabled: connected || connecting, run: () => reconnectSession(s.id) },
        { id: 'edit', label: '编辑连接…', icon: 'edit', run: () => editSessionConnection(s.id) },
        { sep: true },
        { id: 'copy', label: '复制终端内容', icon: 'copy', run: () => copyText(terminalText(s), '终端内容已复制。') },
        { id: 'log', label: '保存会话日志…', icon: 'save', run: () => saveTerminalLog(s.id) },
        { id: 'remember', label: '保存到连接列表', icon: 'server', run: () => saveCurrentConnection(s.id) },
        { sep: true },
        { id: 'close', label: '关闭会话', icon: 'close', danger: true, run: () => closeSession(s.id) }
      ]);
    }
  }

  function terminalText(session) {
    const s = session || currentSession();
    if (!s) return '';
    return (s.lines || []).map(l => l.t || '').join('\n');
  }

  function saveTerminalLog(id) {
    const s = id ? state.sessions.find(x => x.id === id) : currentSession();
    if (!s) return;
    if (isReal) {
      callReal('terminal.saveLog', { id: s.id }, { errorTitle: '日志保存失败' }).then(result => {
        if (!result.ok || !result.data || result.data.cancelled) return;
        toast('会话日志已保存', result.data.file + ' · ' + result.data.bytes + ' 字节', 'ok');
      });
      return;
    }
    const fileName = 'ipop-' + s.id + '-' + stamp() + '.log';
    downloadText(fileName, terminalText(), 'text/plain;charset=utf-8');
    toast('会话日志已下载', fileName + ' · 浏览器预览通过下载保存，Windows 桌面版写入日志目录。', 'ok');
  }

  function openSessionSettings() {
    const term = (state.settings && state.settings.terminal) || {};
    openModal({
      title: '会话设置',
      sub: '作用于之后新建的终端会话；已打开的会话保持原设置。',
      body: '<div class="form-grid">' +
        '<div class="field"><label class="label">回滚缓冲区</label><div class="input-suffix"><input class="input mono" data-role="term-buffer" value="' + esc(term.bufferLines || 1500) + '"><span class="suffix">行</span></div></div>' +
      '</div>' +
      '<div class="checks-stack" style="margin-top:14px">' +
        '<label class="checkbox"><input type="checkbox"' + (term.autoLog ? ' checked' : '') + ' data-role="term-autolog">自动把会话写入日志文件</label>' +
        '<label class="checkbox"><input type="checkbox"' + (term.timestamps ? ' checked' : '') + ' data-role="term-timestamps">每行输出显示时间戳</label>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>回滚缓冲区控制引擎侧会话日志的行数；终端画面固定渲染最近 600 行以保证流畅。</span></div>' +
      '<div class="mini-note" style="margin-top:8px">' + icon('folder') + '<span>日志保存在本机用户数据目录的 logs 文件夹；密码与私钥口令不会写入日志。</span></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-session-settings">保存设置</button>'
    });
  }

  function saveSessionSettings() {
    const terminal = {
      autoLog: Boolean(fieldVal('term-autolog')),
      timestamps: Boolean(fieldVal('term-timestamps')),
      bufferLines: Math.max(500, Math.min(20000, Number(fieldVal('term-buffer')) || 1500))
    };
    state.settings = Object.assign({}, state.settings, { terminal });
    closeModal();
    if (isReal) {
      callReal('settings.set', { patch: { terminal } }, { errorTitle: '会话设置保存失败' }).then(result => {
        if (result.ok) toast('会话设置已保存', '新设置将在下一次连接时应用。', 'ok');
        else refreshReal({ render: false });
      });
    } else {
      toast('会话设置已保存', '新设置将在下一次连接时应用。', 'ok');
    }
    render({ preserveFocus: true });
  }

  function openQuickCommandModal() {
    openModal({
      title: '新增快速命令',
      sub: '命令按钮会固定显示在终端右侧，并按顺序保存到本机。',
      narrow: true,
      body: '<div class="field"><label class="label">按钮名称（可选）</label><input class="input" data-role="quick-name" placeholder="查看版本"></div>' +
        '<div class="field"><label class="label">发送内容</label><input class="input mono" data-role="quick-label" placeholder="display current-configuration"></div>' +
        '<div class="field"><label class="label">数字快捷键（Ctrl + 数字）</label><select class="select" data-role="quick-key"><option>1</option><option>2</option><option>3</option><option>4</option><option>5</option><option>6</option><option>7</option><option>8</option><option>9</option></select></div>' +
        '<label class="checkbox" style="margin-top:6px"><input type="checkbox" data-role="quick-all">发送到全部已连接会话</label>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-quick">添加命令</button>'
    });
  }

  function persistQuickCommands() {
    if (!isReal) return;
    callReal('settings.set', { patch: { quickCommands: state.quickCommands } }, { errorTitle: '快速命令保存失败' }).then(result => {
      if (!result.ok) refreshReal({ render: false });
    });
  }

  function saveQuickCommand() {
    const name = String(fieldVal('quick-name')).trim();
    const label = String(fieldVal('quick-label')).trim();
    if (!label) { toast('命令不能为空', '请输入要发送到终端的命令。', 'warn'); return; }
    const key = String(fieldVal('quick-key') || '');
    const all = Boolean(fieldVal('quick-all'));
    state.quickCommands.push({ name, label, key, all });
    persistQuickCommands();
    closeModal();
    render();
    toast('快速命令已添加', (name || label) + (all ? ' · 发送到全部会话' : ''), 'ok');
  }

  /* ---------------- Workbench quick actions ---------------- */

  function normalizeQuickActions(list) {
    const known = M.QUICK_ACTIONS.map(a => a.id);
    const source = Array.isArray(list) ? list : M.QUICK_ACTION_DEFAULTS;
    const out = [];
    source.forEach(raw => {
      const id = String(raw == null ? '' : raw).trim();
      if (known.indexOf(id) < 0 || out.indexOf(id) >= 0 || out.length >= M.QUICK_ACTION_LIMIT) return;
      out.push(id);
    });
    return out;
  }

  function persistQuickActions() {
    if (!isReal) return;
    callReal('settings.set', { patch: { quickActions: state.quickActions } }, { errorTitle: '快捷操作保存失败' }).then(result => {
      if (!result.ok) refreshReal({ render: false });
    });
  }

  function quickActionPicked() {
    if (!modalRoot) return [];
    return Array.from(modalRoot.querySelectorAll('[data-role="quick-action-pick"]'))
      .filter(el => el.checked)
      .map(el => String(el.dataset.id || ''));
  }

  function refreshQuickActionPicker() {
    if (!modalRoot) return;
    const picked = quickActionPicked();
    const full = picked.length >= M.QUICK_ACTION_LIMIT;
    const count = modalRoot.querySelector('[data-role="quick-action-count"]');
    if (count) count.textContent = String(picked.length);
    modalRoot.querySelectorAll('[data-role="quick-action-pick"]').forEach(el => {
      const locked = full && !el.checked;
      el.disabled = locked;
      const row = el.closest('.quick-pick');
      if (row) {
        row.classList.toggle('on', el.checked);
        row.classList.toggle('off', locked);
      }
    });
  }

  function openQuickActionModal() {
    const picked = normalizeQuickActions(state.quickActions);
    openModal({
      title: '管理快捷操作',
      sub: '勾选要固定在工作台的任务；已选项保持现有顺序，新勾选的排在后面。',
      wide: true,
      body: '<div class="row-between" style="margin-bottom:9px"><span class="help-text">已选 <b data-role="quick-action-count">' + picked.length + '</b> / ' + M.QUICK_ACTION_LIMIT + ' 项</span>' +
          '<button class="btn sm ghost" data-action="quick-action-reset">' + icon('refresh') + '恢复默认</button></div>' +
        '<div class="quick-pick-grid">' + M.QUICK_ACTIONS.map(a => {
          const on = picked.indexOf(a.id) >= 0;
          return '<label class="checkbox quick-pick' + (on ? ' on' : '') + '">' +
            '<input type="checkbox" data-role="quick-action-pick" data-id="' + esc(a.id) + '"' + (on ? ' checked' : '') + '>' +
            '<span class="quick-pick-icon">' + icon(a.icon) + '</span>' +
            '<span class="quick-pick-text"><span class="quick-pick-title">' + esc(a.title) + '</span><span class="quick-pick-sub">' + esc(a.sub) + '</span></span>' +
          '</label>';
        }).join('') + '</div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="quick-action-save">保存快捷操作</button>'
    });
    refreshQuickActionPicker();
  }

  function resetQuickActionPicker() {
    if (!modalRoot) return;
    modalRoot.querySelectorAll('[data-role="quick-action-pick"]').forEach(el => {
      el.checked = M.QUICK_ACTION_DEFAULTS.indexOf(String(el.dataset.id || '')) >= 0;
    });
    refreshQuickActionPicker();
  }

  function saveQuickActions() {
    const picked = quickActionPicked();
    const order = normalizeQuickActions(state.quickActions).filter(id => picked.indexOf(id) >= 0);
    picked.forEach(id => { if (order.indexOf(id) < 0) order.push(id); });
    state.quickActions = normalizeQuickActions(order);
    persistQuickActions();
    closeModal();
    render();
    toast('快捷操作已更新', state.quickActions.length ? '工作台现在显示 ' + state.quickActions.length + ' 个任务。' : '工作台快捷操作已清空。', 'ok');
  }

  function removeQuickAction(id) {
    const item = M.QUICK_ACTIONS.find(a => a.id === id);
    if (!item) return;
    state.quickActions = normalizeQuickActions(state.quickActions).filter(x => x !== id);
    persistQuickActions();
    render();
    toast('已移除快捷任务', '“' + item.title + '”不再显示在工作台，可在“添加任务”里重新勾选。', 'ok');
  }

  /* ---------------- Settings / docs ---------------- */

  function setTheme(theme, notify) {
    if (theme !== 'light' && theme !== 'dark') return;
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    writeStore('netdeck-theme', theme);
    if (state.page === 'settings') render();
    if (notify) toast(theme === 'dark' ? '深空引擎已启用' : '浅色工作台已启用', '主题偏好已保存到本机。', 'ok');
  }

  function toggleTheme() {
    setTheme(state.theme === 'dark' ? 'light' : 'dark', true);
  }

  function openActivityModal() {
    const list = Array.isArray(state.activity) ? state.activity : [];
    openModal({
      title: '审计与运行事件',
      sub: isReal ? '来自本机引擎记录 · 仅保存在本机数据目录' : '演示数据',
      wide: true,
      body: '<div class="row-between" style="margin-bottom:8px"><span class="help-text">共 ' + list.length + ' 条事件' + (isReal ? '（最多保留 12 条）' : '') + '</span><span class="badge ' + (isReal ? 'ok' : 'warn') + '"><span class="dot"></span>' + (isReal ? '本机记录' : '演示记录') + '</span></div>' +
        '<div class="activity-list">' +
          (list.length ? list.map(x => '<div class="activity-item"><div class="activity-icon ' + esc(x.tone || 'info') + '">' + icon(x.icon || 'info') + '</div><div class="activity-main"><div class="activity-text">' + esc(x.text) + '</div><div class="help-text" style="margin-top:2px">' + (isReal ? '本地引擎 · ' + esc(x.time || '') : '演示数据') + '</div></div><div class="activity-time">' + esc(x.time || '—') + '</div></div>').join('')
            : '<div class="empty"><div class="empty-icon">' + icon('clock') + '</div><div class="empty-title">还没有事件记录</div><div class="empty-text">执行绑定、启动服务、发起探测或连接终端后，这里会记录本机发生的行为。</div></div>') +
        '</div>' +
        '<div class="mini-note" style="margin-top:14px">' + icon('lock') + '<span>事件记录不包含报文载荷与终端凭据；清空或退出后不再保留额外副本。</span></div>',
      footer: '<button class="btn" data-action="close-modal">关闭</button>'
    });
  }

  function openDiagnosticsModal(data) {
    const checks = Array.isArray(data.checks) ? data.checks : [];
    const paths = data.paths || {};
    const about = data.about || {};
    const caps = data.capabilities || {};
    const bridge = data.bridge || {};
    const methods = Array.isArray(bridge.methods) ? bridge.methods : [];
    const report = [
      'NetDeck 诊断报告',
      '生成时间：' + new Date().toLocaleString(),
      '引擎版本：' + (about.version || '—') + ' · Electron ' + (about.electron || '—') + ' · Node ' + (about.node || '—'),
      '',
      '[检查项]'
    ].concat(checks.map(c => (c.ok ? '  [+] ' : '  [ ] ') + c.name + '：' + (c.detail || ''))).concat([
      '',
      '[桥接往返]',
      '  本次运行共 ' + (bridge.requests || 0) + ' 次请求，枚举缓存命中 ' + (bridge.cacheHits || 0) + ' 次'
    ]).concat(methods.map(m => '  ' + m.method + '：' + m.count + ' 次 · 中位 ' + m.p50Ms +
      'ms · 95 分位 ' + m.p95Ms + 'ms · 峰值 ' + m.maxMs + 'ms' +
      (m.errors ? ' · 失败 ' + m.errors : ''))).concat([
      '',
      '[能力]',
      '  平台：' + (caps.platform || '—'),
      '  管理员：' + (caps.admin ? '是' : '否'),
      '  系统写操作：' + (caps.mutations ? '开放' : '受限'),
      '  捕获 / 发送：' + (caps.capture ? '开放' : '不可用') + ' / ' + (caps.send ? '开放' : '不可用'),
      (caps.captureReason ? '  原因：' + caps.captureReason : ''),
      '',
      '[路径]',
      '  数据目录：' + (paths.userData || '—'),
      '  抓包目录：' + (paths.capture || '—'),
      '  日志目录：' + (paths.logs || '—'),
      '  原生桥接脚本：' + (paths.psDir || '—')
    ]).join('\n');
    openModal({
      title: '本机引擎诊断',
      sub: '检查项直接反映当前系统的实际能力，不含模拟结果',
      wide: true,
      body: '<div class="activity-list">' +
        checks.map(c => '<div class="activity-item"><div class="activity-icon ' + (c.ok ? 'ok' : 'warn') + '">' + icon(c.ok ? 'check' : 'alert') + '</div>' +
          '<div class="activity-main"><div class="activity-text">' + esc(c.name) + '</div><div class="help-text" style="margin-top:2px">' + esc(c.detail || '') + '</div></div>' +
          '<div class="activity-time">' + (c.ok ? '正常' : '受限') + '</div></div>').join('') +
        '</div>' +
        '<div class="divider" style="margin:14px 0"></div>' +
        '<pre class="code-block" style="max-height:220px;overflow:auto">' + esc(report) + '</pre>',
      footer: '<label class="checkbox xs" style="margin-right:auto"><input type="checkbox" data-role="diagnostics-include-terminal">包含已脱敏终端记录（可能含敏感命令与输出）</label>' +
        '<button class="btn" data-action="export-diagnostics">' + icon('download') + '导出诊断包</button>' +
        '<button class="btn" data-action="copy-diagnostics">' + icon('copy') + '复制报告</button>' +
        '<button class="btn primary" data-action="close-modal">关闭</button>'
    });
    state.diagnosticsReport = report;
  }

  function openIpOptionsModal() {
    const managed = (state.bindings || []).filter(b => b.managed).length;
    openModal({
      title: '地址绑定行为',
      sub: '当前本机引擎实际执行的保护措施',
      body: '<div class="checks-stack">' +
        '<label class="checkbox"><input type="checkbox" checked disabled>绑定前检查该地址是否已存在于所选接口（重复地址直接拒绝）</label>' +
        '<label class="checkbox"><input type="checkbox" checked disabled>删除网卡主地址前要求二次确认（避免立即断网）</label>' +
        '<label class="checkbox"><input type="checkbox" checked disabled>NetDeck 添加的地址写入持久配置，重启后保留，可随时撤销</label>' +
        '<label class="checkbox"><input type="checkbox" checked disabled>写操作仅在 Windows 且以管理员身份运行时开放</label>' +
      '</div>' +
      '<div class="info-grid" style="margin-top:14px">' +
        '<div class="info-row"><span class="k">调用方式</span><span class="v sans">' + (isReal ? 'New-NetIPAddress / Remove-NetIPAddress（持久配置）' : '演示模式') + '</span></div>' +
        '<div class="info-row"><span class="k">由本机管理</span><span class="v">' + managed + ' 条绑定记录</span></div>' +
        '<div class="info-row"><span class="k">重启后保留</span><span class="v sans">是 · 新增地址与主地址修改都写入持久配置</span></div>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>“清除本机添加的记录”会逐个删除由 NetDeck 添加的地址；由 DHCP 或系统设置分配的地址不会被删除。</span></div>',
      footer: '<button class="btn" data-action="close-modal">关闭</button>' + (isReal ? '<button class="btn danger" data-action="clear-managed-bindings">' + icon('trash') + '清除本机添加的记录</button>' : '')
    });
  }

  function openCaptureFileModal() {
    if (isReal) {
      callReal('capture.open', {}, { silent: true, errorTitle: '打开抓包文件失败' }).then(result => {
        if (!result.ok || !result.data || result.data.cancelled) return;
        applyCaptureState(result.data);
        if (state.page !== 'capture') navigate('capture');
        else render({ preserveFocus: true });
        toast('抓包文件已载入', (result.data.file || '') + ' · ' + (result.data.total || 0) + ' 个报文', 'ok');
      });
      return;
    }
    openModal({
      title: '打开抓包文件',
      sub: '支持 pcap / pcapng 离线分析',
      body: '<div class="field"><label class="label">选择文件</label><input class="input" type="file" id="pcap-file" accept=".pcap,.pcapng,.cap"></div>' +
        '<div class="mini-note" style="margin-top:12px">' + icon('info') + '<span>本原型不会解析真实 pcap 文件。可载入演示 trace 验证捕获列表和报文详情交互。</span></div>' +
        '<div class="divider" style="margin:15px 0"></div>' +
        '<div class="fieldset-title" style="margin-bottom:8px">最近会话</div>' +
        '<div class="info-list">' +
          '<div class="info-row"><span class="k">capture_1124.pcap</span><span class="v">128 个报文 · 1.4 MB</span></div>' +
          '<div class="info-row"><span class="k">arp-lab.pcapng</span><span class="v">42 个报文 · 64 KB</span></div>' +
        '</div>',
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="load-demo-capture">' + icon('folder') + '载入演示 trace</button>'
    });
    const file = document.getElementById('pcap-file');
    if (file) file.addEventListener('change', () => {
      if (file.files && file.files.length) toast('文件已选择', file.files[0].name + ' · 当前原型不解析真实抓包，请载入演示 trace。', 'warn');
    });
  }

  /* ---------------- Action handling ---------------- */

  function saveSettings() {
    if (!isReal) {
      toast('演示模式', '浏览器预览不写入本机配置，设置仅在当前预览会话内生效。', 'warn');
      return;
    }
    const btn = document.querySelector('[data-action="save-settings"]');
    if (btn && btn.disabled) return;
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    const patch = {
      closeToTray: !!state.settings.closeToTray,
      launchAtLogin: !!state.settings.launchAtLogin,
      defaultAdapter: state.settings.defaultAdapter || null,
      flowUnit: state.settings.flowUnit === 'b' ? 'b' : 'B'
    };
    if (state.settings.captureDir) patch.captureDir = state.settings.captureDir;
    callReal('settings.set', { patch }, { errorTitle: '设置保存失败' }).then(result => {
      if (result.ok) {
        if (result.data && result.data.settings) state.settings = Object.assign({}, state.settings, result.data.settings);
        toast('设置已保存', '偏好写入本机数据目录，立即生效。', 'ok');
      }
      render({ preserveFocus: true });
    });
  }

  function handleAction(action, el, event) {
    switch (action) {
      case 'toggle-sidebar':
        if (window.innerWidth <= 900) shell.classList.toggle('nav-open');
        else {
          const collapsed = shell.classList.toggle('nav-collapsed');
          state.navCollapsed = collapsed;
          writeStore('ipop-nav', collapsed ? '1' : '0');
        }
        break;
      case 'toggle-theme': toggleTheme(); break;
      case 'set-theme': setTheme(el.dataset.theme, false); break;
      case 'palette': openPalette(); break;
      case 'palette-run': runPaletteIndex(Number(el.dataset.index)); break;
      case 'win-min': if (window.ipopDesktop) { window.ipopDesktop.minimize(); break; } toast('窗口已最小化', '在桌面外壳中会收起至任务栏。当前运行于浏览器预览。', 'info'); break;
      case 'win-max': if (window.ipopDesktop) { window.ipopDesktop.toggleMaximize(); break; } toast('窗口控制', '最大化将由桌面外壳的窗口管理器处理。浏览器预览不支持。', 'info'); break;
      case 'win-close': if (window.ipopDesktop) { window.ipopDesktop.close(); break; } openModal({ title: '关闭 NetDeck？', sub: '窗口行为由桌面外壳控制', narrow: true, body: '<div class="mini-note">' + icon('info') + '<span>在桌面版中，关闭窗口默认会最小化到系统托盘，服务与捕获任务继续运行。浏览器预览不会退出。</span></div>', footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="close-modal">继续使用</button>' }); break;
      case 'close-modal': closeModal(); break;
      case 'close-drawer': closeDrawer(); break;
      case 'close-palette': closePalette(); break;
      case 'confirm-yes': {
        const cb = confirmCallback;
        closeModal();
        if (cb) cb();
        break;
      }
      case 'refresh-overview': refreshCurrent(); break;
      case 'refresh-current': refreshCurrent(); break;
      case 'quick-terminal': state.focusTerminal = true; navigate('terminal'); break;
      case 'quick-action-manage': openQuickActionModal(); break;
      case 'quick-action-remove': removeQuickAction(String(el.dataset.id || '')); break;
      case 'quick-action-save': saveQuickActions(); break;
      case 'quick-action-reset': resetQuickActionPicker(); break;
      case 'nav-favorites-manage': openNavFavoritesModal(); break;
      case 'nav-favorite-add': addNavFavorite(String(el.dataset.id || '')); break;
      case 'nav-favorite-move': moveNavFavorite(String(el.dataset.id || ''), el.dataset.dir); break;
      case 'nav-favorite-remove': removeNavFavorite(String(el.dataset.id || '')); break;
      case 'nav-favorites-reset': resetNavFavorites(); break;
      case 'nav-favorites-save': saveNavFavorites(); break;
      case 'ops-event-refresh': refreshOpsLists(); toast('事件记录已刷新', '', 'info'); break;
      case 'ops-event-clear-filter': resetOpsEventFilters('all'); break;
      case 'ops-event-reset-filters': resetOpsEventFilters('all'); break;
      case 'ops-event-quick-filter': {
        /* 统计卡即筛选器：点卡片等于把列表切到那一类，再点一次回到默认视图。 */
        const next = String(el.dataset.filter || 'all');
        const nextRange = String(el.dataset.range || 'all');
        if (state.opsEventFilter === next && state.opsEventRange === nextRange) resetOpsEventFilters('active');
        else { resetOpsEventFilters(next); state.opsEventRange = nextRange; render({ preserveFocus: true, patch: true }); }
        break;
      }
      case 'ops-event-target': {
        const target = String(el.dataset.target || '');
        state.opsEventTarget = state.opsEventTarget === target ? '' : target;
        state.listPage.events = 1;
        render({ preserveFocus: true, patch: true });
        break;
      }
      case 'ops-event-detail': {
        const id = String(el.dataset.id || '');
        if (!id) break;
        state.opsEventExpanded = { ...state.opsEventExpanded };
        if (state.opsEventExpanded[id]) delete state.opsEventExpanded[id];
        else state.opsEventExpanded[id] = true;
        render({ preserveFocus: true, patch: true });
        break;
      }
      case 'ops-event-show': focusOpsEvent(String(el.dataset.id || ''), true); break;
      case 'ops-event-rule-focus': {
        const rule = String(el.dataset.rule || '');
        if (!rule) break;
        state.opsEventFilter = 'all';
        state.opsEventQuery = rule;
        state.opsEventRange = '7d';
        state.opsEventSource = 'all';
        state.opsEventTarget = '';
        state.listPage.events = 1;
        render({ preserveFocus: true, patch: true });
        break;
      }
      case 'ops-event-rules-hit-only':
        state.opsRulesHitOnly = !state.opsRulesHitOnly;
        render({ preserveFocus: true, patch: true });
        break;
      case 'ops-event-ack-all': {
        if (opsAckRunning) { toast('正在确认事件', '请等待上一批完成。', 'info'); break; }
        const model = Pages._ops && Pages._ops.filterEvents ? Pages._ops.filterEvents(state) : null;
        const rows = (model ? model.pending : []).filter(event => event && event.id).slice(0, 200);
        if (!rows.length) { toast('没有待确认事件', '当前筛选结果都已确认或已解决。', 'info'); break; }
        openConfirm({
          title: '批量确认事件',
          sub: '仅处理当前筛选结果',
          html: '将确认 <strong>' + rows.length + '</strong> 条事件' + (rows.length >= 200 ? '（单次上限 200 条）' : '') +
            '。确认只停止重复提醒，不会把事件标记为已解决。',
          confirmText: '确认 ' + rows.length + ' 条',
          onConfirm: () => { ackAllOpsEvents(rows); }
        });
        break;
      }
      case 'ops-event-create-session': openOpsSessionFromEvent(String(el.dataset.id || '')); break;
      case 'ops-event-ack':
      case 'ops-event-silence':
      case 'ops-event-resolve': {
        const id = String(el.dataset.id || '');
        const suffix = action.slice('ops-event-'.length);
        callReal('event.' + suffix, suffix === 'silence' ? { id, until: Date.now() + 3600000 } : { id }, { errorTitle: '事件状态更新失败' }).then(async result => {
          if (!result.ok) return;
          if (result.data) upsertOpsEvent(result.data);
          else await refreshOpsLists();
          toast('事件状态已更新', '', 'ok');
        });
        break;
      }
      case 'ops-event-export': exportOps('event'); break;
      case 'ops-event-rules': openOpsRulesModal(); break;
      case 'ops-event-save-rules': {
        const fields = modalRoot ? Array.from(modalRoot.querySelectorAll('[data-rule-field]')) : [];
        const rules = {};
        for (const rule of state.opsEventRules) {
          const value = field => {
            const input = fields.find(item => item.dataset.ruleId === rule.id && item.dataset.ruleField === field);
            return input ? input.value : '';
          };
          const threshold = Number(value('threshold'));
          const cooldownMs = Math.round(Number(value('cooldownMs')) * 1000);
          const silenceMs = Math.round(Number(value('silenceMs')) * 1000);
          if (!Number.isInteger(threshold) || threshold < 1 || threshold > 9999 ||
              !Number.isFinite(cooldownMs) || cooldownMs < 0 || cooldownMs > 86400000 ||
              !Number.isFinite(silenceMs) || silenceMs < 0 || silenceMs > 86400000) {
            toast('规则数值无效', '阈值为 1–9999，冷却与静默为 0–86400 秒。', 'warn'); break;
          }
          rules[rule.id] = {
            enabled: fields.some(item => item.dataset.ruleId === rule.id && item.dataset.ruleField === 'enabled' && item.checked),
            threshold, severity: value('severity'), condition: value('condition'), cooldownMs, silenceMs
          };
        }
        if (Object.keys(rules).length !== state.opsEventRules.length) break;
        callReal('event.rules', { rules }, { errorTitle: '事件规则保存失败' }).then(result => {
          if (!result.ok) return;
          state.opsEventRules = opsEventRuleRows(result.data);
          closeModal();
          toast('事件规则已保存', '', 'ok');
          if (state.page === 'events') render();
        });
        break;
      }
      case 'ops-session-new': openOpsSessionCreateModal(); break;
      case 'ops-session-create': createOpsSession(); break;
      case 'ops-session-edit-target': editOpsSessionTarget(String(el.dataset.id || '')); break;
      case 'ops-session-edit-target-cancel': resetOpsTargetEditor(); render({ preserveFocus: true }); break;
      case 'ops-session-save-target': saveOpsSessionTarget(String(el.dataset.id || '')); break;
      case 'ops-session-edit-source': editOpsSessionSource(String(el.dataset.id || '')); break;
      case 'ops-session-edit-source-cancel': resetOpsSourceEditor(); render({ preserveFocus: true }); break;
      case 'ops-session-save-source': saveOpsSessionSource(String(el.dataset.id || '')); break;
      case 'ops-session-open': openOpsSession(String(el.dataset.id || '')); break;
      case 'ops-session-delete': deleteOpsSession(String(el.dataset.id || '')); break;
      case 'ops-session-diagnose': runOpsDiagnosis(String(el.dataset.id || '')); break;
      case 'ops-session-diagnose-cancel': {
        const id = String(el.dataset.id || '');
        callReal('session.diagnose.cancel', { sessionId: id }, { errorTitle: '取消诊断失败' });
        break;
      }
      case 'ops-session-close': {
        const id = String(el.dataset.id || '');
        openConfirm({ title: '关闭排障会话？', text: '关闭后将停止自动关联新的诊断证据；仍可手动重新诊断、编辑资料与导出。', confirmText: '关闭会话', onConfirm: async () => {
          const result = await callReal('session.close', { id }, { errorTitle: '关闭排障会话失败' });
          if (!result.ok) return;
          await refreshOpsLists();
          toast('排障会话已关闭', '', 'info');
        } });
        break;
      }
      case 'ops-session-attach': openOpsEvidenceModal(String(el.dataset.id || '')); break;
      case 'ops-session-save-evidence': {
        const id = String(el.dataset.id || '');
        callReal('session.attach', { id, evidence: { kind: fieldVal('ops-evidence-kind'), summary: fieldVal('ops-evidence-summary'), ref: fieldVal('ops-evidence-ref') } }, { errorTitle: '添加证据失败' }).then(async result => {
          if (!result.ok) return;
          closeModal();
          await openOpsSession(id);
          toast('证据已添加', '', 'ok');
        });
        break;
      }
      case 'ops-session-remove-evidence': {
        const id = selectedOpsSession() && selectedOpsSession().id;
        callReal('session.removeEvidence', { id, evidenceId: el.dataset.id }, { errorTitle: '移除证据失败' }).then(async result => {
          if (!result.ok) return;
          await openOpsSession(id);
        });
        break;
      }
      case 'ops-session-save-notes': {
        const session = selectedOpsSession();
        if (!session) break;
        callReal('session.update', { id: session.id, patch: { notes: state.opsNotes || '' } }, { errorTitle: '备注保存失败' }).then(async result => {
          if (!result.ok) return;
          await openOpsSession(session.id);
          toast('排障备注已保存', '', 'ok');
        });
        break;
      }
      case 'ops-session-export': exportOps('session', String(el.dataset.id || state.opsActiveSessionId || '')); break;
      case 'quick-service': {
        const id = String(el.dataset.id || '');
        const svc = (state.services || []).find(s => s.id === id);
        state.selectedService = id;
        navigate('services');
        if (svc) toast('已选择 ' + svc.name, '在右侧确认参数后点击开始即可。', 'info');
        break;
      }
      case 'start-capture': setCapture(true); break;
      case 'stop-capture': setCapture(false); break;
      case 'clear-capture':
        if (isReal) {
          callReal('capture.clear', {}, { success: '缓冲区已清空', successText: '捕获任务仍将按当前状态继续。' }).then(result => {
            if (!result.ok || !result.data) return;
            resetCaptureAnalysis();
            applyCaptureState(result.data);
            renderNav();
            if (state.page === 'capture') render();
          });
          break;
        }
        state.capturePackets = [];
        resetCaptureAnalysis();
        renderNav();
        if (state.page === 'capture') render();
        toast('缓冲区已清空', '捕获任务仍将按当前状态继续。', 'ok');
        break;
      case 'export-capture': exportCapture(); break;
      case 'open-capture-file': openCaptureFileModal(); break;
      case 'load-demo-capture':
        if (timers.capture) clearInterval(timers.capture);
        timers.capture = null;
        state.capture = false;
        state.capturePackets = clone(M.CAPTURE_PACKETS);
        closeModal();
        renderNav();
        if (state.page === 'capture') render({ resetScroll: false });
        else render();
        toast('演示 trace 已载入', state.capturePackets.length + ' 个报文。', 'ok');
        break;
      case 'open-packet': openPacketDrawer(el.dataset.id); break;
      case 'copy-packet-hex': {
        const id = el.dataset.id;
        const p = state.capturePackets.find(x => String(x.id) === String(id));
        if (!p) break;
        if (isReal) {
          callReal('capture.packet', { id }, { errorTitle: '无法复制报文内容' }).then(result => {
            if (!result.ok || !result.data || !result.data.bytesHex) return;
            copyText(String(result.data.bytesHex).toUpperCase(), '报文 #' + id + ' 的 HEX 已复制。');
          });
          break;
        }
        copyText(packetBytes(p).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' '), '报文 #' + p.id + ' 的 HEX 已复制。');
        break;
      }
      case 'view-all-activity': openActivityModal(); break;
      case 'refresh-bindings':
        if (isReal) { refreshReal({ render: true }); toast('绑定记录已刷新', '已重新读取本机地址表。', 'ok'); }
        else render();
        break;
      case 'ip-options': openIpOptionsModal(); break;
      case 'clear-managed-bindings':
        openConfirm({
          title: '清除本机添加的地址？', text: '将逐个调用 DeleteIPAddress 撤销由 NetDeck 添加的临时地址。系统或 DHCP 分配的地址不受影响。', confirmText: '开始清除', danger: true,
          onConfirm: () => {
            callReal('binding.clearManaged', {}, { errorTitle: '清除失败' }).then(result => {
              closeModal();
              if (result.ok) toast('已清除', (result.data && result.data.removed) + ' 条本机添加的绑定。', 'warn');
              refreshReal();
            });
          }
        });
        break;
      case 'bind-mode': {
        state.bindMode = el.dataset.mode === 'multi' ? 'multi' : 'single';
        if (state.bindMode === 'multi' && !(parseIP(state.bindStart) && parseIP(state.bindEnd))) {
          const adapter = activeAdapter(state.bindAdapter);
          const range = subnetRange(adapter, 40);
          state.bindStart = range ? range.start : (parseIP(state.bindIp) ? state.bindIp : '');
          state.bindEnd = range ? range.end : state.bindStart;
          if (!state.bindStep) state.bindStep = '1';
          if (!parseIP(state.bindMask)) {
            state.bindMask = '255.255.255.0';
          }
        }
        render();
        break;
      }
      case 'bind-tab':
        state.bindTab = ['address', 'gateway', 'dns', 'advanced'].includes(el.dataset.tab) ? el.dataset.tab : 'address';
        render();
        break;
      case 'bind-add-draft': addBindDraftRow(); break;
      case 'bind-primary-apply': applyBindPrimary(); break;
      case 'bind-v6-add': applyBindV6(); break;
      case 'bind-dhcp': switchBindDhcp(); break;
      case 'bind-primary-edit': {
        const adapter = activeAdapter(state.bindAdapter);
        const ip = String(el.dataset.ip || adapter.ip || '').trim();
        const mask = String(el.dataset.mask || adapter.mask || '').trim();
        state.bindPrimaryIp = ip && ip !== '—' ? ip : '';
        state.bindPrimaryMask = mask && mask !== '—' ? mask : '255.255.255.0';
        render();
        const input = document.querySelector('[data-role="bind-primary-ip"]');
        if (input) {
          input.focus();
          input.select();
          if (input.scrollIntoView) input.scrollIntoView({ block: 'center' });
        }
        break;
      }
      case 'bind-remove-draft': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        state.bindDraft.splice(index, 1);
        render();
        break;
      }
      case 'bind-generate': generateBindDraft(); break;
      case 'bind-apply': applyBindDraft(); break;
      case 'bind-gateway-add': addBindGateway(); break;
      case 'bind-gateway6-add': addBindGateway6(); break;
      case 'bind-gateway-remove': removeBindGateway(el.dataset.id, el.dataset.gateway, el.dataset.family); break;
      case 'bind-dns-mode':
        state.bindDnsAuto = el.dataset.mode === 'auto';
        if (!state.bindDnsAuto && !state.bindDnsServers.length) state.bindDnsServers = [''];
        render();
        break;
      case 'bind-dns-add':
        if (state.bindDnsServers.length < 8) state.bindDnsServers.push('');
        render();
        break;
      case 'bind-dns-remove': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        state.bindDnsServers.splice(index, 1);
        if (!state.bindDnsServers.length) state.bindDnsServers.push('');
        render();
        break;
      }
      case 'bind-dns-apply': applyBindDns(); break;
      case 'bind-wins-apply': applyBindWins(); break;
      case 'bind-metric-apply': applyBindMetric(); break;
      case 'bind-netbios-apply': applyBindNetbios(); break;
      case 'bind-suffix-apply': applyBindSuffix(); break;
      case 'bind-ip': applyBinding(); break;
      case 'remove-binding': {
        const ip = el.dataset.ip;
        const adapterId = el.dataset.adapter || '';
        const binding = (state.bindings || []).find(b => b.ip === ip && (!adapterId || b.adapterId === adapterId));
        const isPrimary = Boolean((binding && binding.primary) || el.dataset.primary === '1');
        const doRemove = () => {
          if (isReal) {
            if (!realAvailable('mutation')) {
              toast('无法删除地址', explainUnavailable('mutation'), 'warn');
              return;
            }
            callReal('binding.remove', { ip, adapterId, force: isPrimary }, { success: '地址已从系统移除', successText: ip, errorTitle: '删除绑定失败' }).then(result => {
              if (result.ok) refreshReal();
            });
            return;
          }
          state.bindings = state.bindings.filter(b => b.ip !== ip);
          const adapter = (state.adapters || []).find(item => item.id === adapterId || (binding && item.name === binding.adapter));
          if (adapter && ip.includes(':')) {
            adapter.ipv6List = (Array.isArray(adapter.ipv6List) ? adapter.ipv6List : []).filter(row => row.ip !== ip);
            if (adapter.ipv6 === ip) adapter.ipv6 = adapter.ipv6List[0] ? adapter.ipv6List[0].ip : '—';
          } else if (adapter) {
            if (Array.isArray(adapter.ipv4)) adapter.ipv4 = adapter.ipv4.filter(row => row.ip !== ip);
            const next = adapter.ipv4 && adapter.ipv4[0];
            if (next) {
              adapter.ipv4.forEach((row, index) => { row.primary = index === 0; });
              adapter.ip = next.ip;
              adapter.mask = next.mask;
            } else {
              adapter.ip = '—';
              adapter.mask = '—';
            }
          }
          render();
          toast(isPrimary ? '主地址已删除' : '绑定记录已删除', isPrimary ? ip + ' · 接口可能已无该协议地址' : ip, 'warn');
        };
        if (isReal && (isPrimary || (binding && !binding.managed))) {
          openConfirm({
            title: isPrimary ? '删除主地址？' : '删除系统地址？',
            text: isPrimary
              ? esc(ip) + ' 是该接口的主地址。删除后若没有其他 IPv4 地址，网络会立即中断；DHCP 地址可能在租约更新后重新出现。'
              : esc(ip) + ' 不是本工具写入的地址，删除后可能影响该接口的现有通信。',
            confirmText: '删除地址',
            danger: true,
            onConfirm: () => {
              closeModal();
              doRemove();
            }
          });
        } else {
          doRemove();
        }
        break;
      }
      case 'clear-bindings':
        openConfirm({
          title: isReal ? '清除 NetDeck 添加的地址？' : '删除全部绑定记录？',
          text: isReal
            ? '将逐个删除由 NetDeck 添加的地址（含写入持久配置的地址）；系统或 DHCP 分配的地址保持不变。'
            : '这会移除列表中所有静态地址配置。网卡当前地址不会被清除。',
          confirmText: isReal ? '清除管理地址' : '全部删除', danger: true,
          onConfirm: () => {
            if (isReal) {
              callReal('binding.clearManaged', {}, { errorTitle: '清除管理地址失败' }).then(result => {
                if (result.ok) {
                  const d = result.data || {};
                  const failed = Array.isArray(d.failed) ? d.failed.length : 0;
                  toast('清除完成', (d.removed || 0) + ' 条地址已撤销' + (failed ? '，' + failed + ' 条失败' : '') + '。', failed ? 'warn' : 'ok');
                }
                refreshReal();
              });
              return;
            }
            state.bindings = [];
            render();
            toast('绑定记录已清空', '当前网卡地址保持不变。', 'warn');
          }
        });
        break;
      case 'refresh-routes':
        if (isReal) { refreshReal({ render: true }); toast('路由表已刷新', '正在重新读取 GetIpForwardTable。', 'ok'); }
        else { render(); toast('路由表已刷新', state.routes.length + ' 条有效条目。', 'ok'); }
        break;
      case 'add-route': openRouteModal(); break;
      case 'edit-route': openRouteModal(state.routes.find(r => String(r.id) === String(el.dataset.id))); break;
      case 'save-route': saveRoute(el.dataset.id); break;
      case 'delete-route': {
        const route = state.routes.find(r => String(r.id) === String(el.dataset.id));
        const isDefault = !!route && route.type === '默认';
        openConfirm({
          title: '删除这条路由？',
          html: '目标网络 <strong>' + esc(route ? route.dest : '') + '</strong> 的出口配置将被移除。' +
            (isReal && isDefault ? ' 这是默认路由，删除后本机可能立即断网。' : ''),
          confirmText: '删除路由', danger: true,
          onConfirm: () => {
            if (isReal) {
              if (!realAvailable('mutation')) {
                toast('无法修改路由表', explainUnavailable('mutation'), 'warn');
                return;
              }
              callReal('route.remove', { id: el.dataset.id, force: isDefault }, { errorTitle: '删除路由失败' }).then(result => {
                if (result.ok) toast('路由已删除', route ? route.dest : '', 'warn');
                refreshReal();
              });
              return;
            }
            state.routes = state.routes.filter(r => String(r.id) !== String(el.dataset.id));
            render();
            toast('路由已删除', route ? route.dest : '', 'warn');
          }
        });
        break;
      }
      case 'export-routes': exportRoutes(); break;
      case 'refresh-arp':
        if (isReal) { refreshReal({ render: true }); toast('邻居表已刷新', '已重新读取系统 ARP 缓存。', 'ok'); }
        else toast('邻居表已刷新', 'ARP 缓存已重新读取。', 'ok');
        break;
      case 'mac-scan': startMacScan(); break;
      case 'apply-mac': applyMac(); break;
      case 'restore-mac': restoreMac(); break;
      case 'copy-mac': case 'copy-port': copyText(el.dataset.value, el.dataset.value + ' 已复制。'); break;
      case 'copy-ports': copyText(state.localPorts.map(p => [p.proto, p.local, p.remote, p.state, p.pid, p.process].join('\t')).join('\n'), '端口列表已复制。'); break;
      case 'stats-range': state.statsRange = el.dataset.range; if (!isReal) state.protoTraffic = makeProtoTraffic(); render(); break;
      case 'set-ip-stack': setIpStack(el.dataset.mode); break;
      case 'set-flow-unit': setFlowUnit(el.dataset.unit); break;
      case 'local-data-refresh': refreshLocalData(true); break;
      case 'local-data-clear': clearLocalData(el.dataset.scope); break;
      case 'reset-counters': {
        state.counters = state.counters.map(c => ({ name: c.name, current: '0', delta: '0', rate: '0/s', value: 0, deltaValue: 0 }));
        render();
        if (!isReal) {
          toast('计数器已重置', '演示计数器已清零。', 'ok');
          break;
        }
        callReal('counters.reset', {}, { silent: true }).then(result => {
          if (result.ok) {
            toast('计数器已重置', '累计值与网卡累计流量已从当前时刻重新计数；实时速率仍按网卡原始计数器计算。', 'ok');
            render({ preserveFocus: true });
          } else {
            toast('重置未完成', result.error || '引擎未返回计数器', 'warn');
          }
        });
        break;
      }
      case 'reset-traffic': {
        const target = el.dataset.id || 'all';
        if (!isReal) {
          const at = new Date().toISOString();
          state.adapters.forEach(a => {
            if (target === 'all' || a.id === target) {
              a.rxBytes = 0; a.txBytes = 0; a.rxSince = 0; a.txSince = 0;
              a.rxTotal = '0 B'; a.txTotal = '0 B';
              a.sinceAt = at; a.manualAt = at;
            }
          });
          if (target === 'all' && state.totals) {
            state.totals.rxBytes = 0; state.totals.txBytes = 0;
            state.totals.lastClearAt = at; state.totals.scope = 'mixed';
          }
          render();
          toast('累计流量已清零', '演示数据从当前时刻重新计数，起算时间已改为清零时刻。', 'ok');
          break;
        }
        callReal('traffic.reset', { ifIndex: target }, { silent: true, errorTitle: '清零累计流量失败' }).then(result => {
          if (result.ok) {
            const when = result.data && result.data.resetAt;
            toast('累计流量已清零',
              '接收/发送累计从 ' + (when ? String(when).replace('T', ' ').slice(0, 19) : '当前时刻') + ' 重新计数（仅影响所选范围），实时速率与原始计数器不受影响。',
              'ok');
            render({ preserveFocus: true });
          } else {
            toast('清零未完成', result.error || '引擎未返回重置结果', 'warn');
          }
        });
        break;
      }
      case 'ports-refresh':
        if (isReal) {
          callReal('ports.refresh', { force: true }, { errorTitle: '端口表刷新失败' }).then(result => {
            if (result.ok && Array.isArray(result.data)) state.localPorts = result.data;
            if (result.ok) toast('端口快照已刷新', state.localPorts.length + ' 个本机套接字（GetTcpTable / GetUdpTable）。', 'ok');
            render({ preserveFocus: true });
          });
        } else { render(); toast('端口快照已刷新', '本机套接字列表已更新。', 'ok'); }
        break;
      case 'traffic-refresh':
        if (isReal) refreshReal({ render: true });
        else { state.traffic = makeTraffic(); render(); }
        toast('流量数据已刷新', isReal ? '已重新读取接口计数器。' : '采样窗口已重新计算（演示数据）。', 'ok');
        break;
      case 'ports-tab': state.portsTab = el.dataset.tab; render(); break;
      case 'remote-scan-open': state.portsTab = 'remote'; render(); break;
      case 'remote-scan': startRemoteScan(); break;
      case 'remote-scan-cancel': cancelRemoteScan(); break;
      case 'refresh-mappings': toast('映射规则已刷新', state.mappings.filter(m => m.enabled).length + ' 条启用中。', 'ok'); break;
      case 'add-mapping': openMappingModal(); break;
      case 'edit-mapping': openMappingModal(state.mappings.find(m => String(m.id) === String(el.dataset.id))); break;
      case 'save-mapping': saveMapping(el.dataset.id); break;
      case 'delete-mapping': {
        const mappingId = String(el.dataset.id);
        const mapping = state.mappings.find(m => String(m.id) === mappingId);
        openConfirm({
          title: '删除映射规则？', html: '规则 <strong>' + esc(mapping ? mapping.name : '') + '</strong> 将被移除，相关会话会中断。', confirmText: '删除规则', danger: true,
          onConfirm: () => {
            if (isReal) {
              callReal('mapping.remove', { id: mappingId }, { success: '映射规则已删除', successText: mapping ? mapping.name : '' }).then(result => {
                if (result.ok) refreshReal();
              });
              return;
            }
            state.mappings = state.mappings.filter(m => String(m.id) !== mappingId);
            render(); toast('映射规则已删除', mapping ? mapping.name : '', 'warn');
          }
        });
        break;
      }
      case 'session-settings': openSessionSettings(); break;
      case 'save-session-settings': saveSessionSettings(); break;
      case 'new-session': openNewSessionModal(); break;
      case 'open-saved': openSavedConnection(el.dataset.id); break;
      case 'delete-saved': deleteSavedConnection(el.dataset.id); break;
      case 'save-session-connection': saveCurrentConnection(); break;
      case 'create-session': createSession(); break;
      case 'switch-session': switchSession(el.dataset.id); break;
      case 'close-session': closeSession(el.dataset.id); break;
      case 'reconnect-session': reconnectSession(el.dataset.id); break;
      case 'reconnect-current': {
        const s = currentSession();
        if (s) reconnectSession(s.id);
        break;
      }
      case 'close-current': {
        const s = currentSession();
        if (s) closeSession(s.id);
        break;
      }
      case 'close-disconnected': closeDisconnectedSessions(); break;
      case 'edit-saved': openSavedEditor(el.dataset.id); break;
      case 'update-saved': updateSavedConnection(); break;
      case 'refresh-serial':
        loadSerialPorts(fieldVal('session-com-port'), true);
        break;
      case 'copy-terminal': copyText(terminalText(), '终端内容已复制。'); break;
      case 'clear-terminal': {
        const s = currentSession();
        if (s) s.lines = [{ c: 't-dim', t: isReal ? '（本地清屏，远端会话仍在继续）' : s.prompt }];
        state.focusTerminal = true;
        render();
        break;
      }
      case 'save-terminal': saveTerminalLog(); break;
      case 'add-quick': openQuickCommandModal(); break;
      case 'save-quick': saveQuickCommand(); break;
      case 'quick-cmd': runTerminalCommand(el.dataset.cmd, el.dataset.all === '1'); break;
      case 'del-quick': {
        const index = Number(el.dataset.index);
        const list = Array.isArray(state.quickCommands) ? state.quickCommands : [];
        if (!Number.isInteger(index) || index < 0 || index >= list.length) break;
        const item = list[index];
        openConfirm({
          title: '删除快速命令？',
          text: '将删除“' + (item.name || item.label) + '”，此操作不可恢复。',
          confirmText: '删除',
          danger: true,
          onConfirm: () => {
            state.quickCommands.splice(index, 1);
            persistQuickCommands();
            closeModal();
            render();
            toast('快速命令已删除', item.name || item.label, 'warn');
          }
        });
        break;
      }
      case 'source-menu': openSourceMenu(el); break;
      case 'source-pick': {
        const role = el.dataset.sourceFor;
        const value = String(el.dataset.value || '');
        if (role !== 'ping-source' && role !== 'batch-source' && role !== 'tcping-source') break;
        closeSourceMenu();
        if (role === 'ping-source') state.pingSource = value;
        else if (role === 'tcping-source') {
          state.tcpingSource = value;
          persistTcpingConfigSoon();
        } else {
          state.batchSource = value;
          persistBatchConfigSoon();
        }
        /* 源地址会出现在结果栏/帮助文案里，重绘一次让全页口径一致。
           重绘后焦点回到同一个输入框，避免用户刚点完就丢失键盘焦点。 */
        render();
        const input = document.querySelector('[data-source-wrap="' + role + '"] [data-role="' + role + '"]');
        if (input) input.focus();
        break;
      }
      case 'enable-dual-stack':
        closeSourceMenu();
        setIpStack('dual');
        break;
      case 'probe-page': {
        const key = String(el.dataset.key || '');
        if (!Object.prototype.hasOwnProperty.call(state.probePage, key)) break;
        const size = Pages._probePageSize(state.settings.probePageSize);
        const pages = Math.max(1, Math.ceil(Pages._probeTotal(state, key) / size));
        const current = Math.min(pages, Math.max(1, Number(state.probePage[key]) || 1));
        const wanted = el.dataset.page === 'prev' ? current - 1 : el.dataset.page === 'next' ? current + 1 : current;
        const next = Math.min(pages, Math.max(1, wanted));
        if (next === current) break;
        state.probePage[key] = next;
        render();
        break;
      }
      case 'ports-page': {
        const total = PORTSW.filter(state.localPorts, state.portSearch, state.portProto).length;
        const win = PORTSW.window(total, state.portsPageSize, state.probePage.ports);
        const next = Math.min(win.pages, Math.max(1, el.dataset.page === 'prev' ? win.page - 1 : win.page + 1));
        if (next === win.page) break;
        state.probePage.ports = next;
        /* 翻页后回到页面顶部：分页条贴在表尾，留在原滚动位置会看不到新窗口开头的行。 */
        render({ resetScroll: true });
        break;
      }
      case 'list-page': {
        const key = String(el.dataset.key || '');
        if (!key) break;
        const pager = el.closest('.pager');
        const total = Number(pager && pager.dataset.total) || 0;
        const fallback = Number(pager && pager.dataset.default) || 25;
        const size = Pages._listPageSize((state.settings.listPageSize || {})[key], fallback);
        const pages = Math.max(1, Math.ceil(total / size));
        const current = Math.min(pages, Math.max(1, Number(state.listPage[key]) || 1));
        const wanted = el.dataset.page === 'prev' ? current - 1 : el.dataset.page === 'next' ? current + 1 : Number(el.dataset.page) || current;
        const next = Math.min(pages, Math.max(1, wanted));
        if (next === current) break;
        state.listPage[key] = next;
        render({ resetScroll: true });
        break;
      }
      case 'start-ping': startPing(); break;
      case 'stop-ping': stopPing(); break;
      case 'clear-ping':
        if (isReal) {
          /* 引擎在任务运行中拒绝清空，先请求停止再清；本地状态一律以引擎
             返回的 payload 为准，避免“界面清空了但探测还在跑”。 */
          const applyClear = result => {
            if (result.ok && result.data) applyPingState(result.data);
            render();
            if (result.ok) toast('探测结果已清空', '', 'ok');
          };
          const clearNow = () => callReal('ping.clear', {}, { errorTitle: '清空探测结果失败' }).then(applyClear);
          if (state.pinging) callReal('ping.stop', {}, { silent: true }).then(clearNow);
          else clearNow();
          break;
        }
        if (timers.ping) clearInterval(timers.ping);
        timers.ping = null;
        state.pingResults = [];
        state.probePage.ping = 1;
        state.pinging = false;
        state.pingStopping = false;
        render();
        toast('探测结果已清空', '', 'ok');
        break;
      case 'start-tcping': startTcping(); break;
      case 'stop-tcping': stopTcping(); break;
      case 'clear-tcping': clearTcping(); break;
      case 'batchping-import-csv': {
        const file = document.querySelector('[data-role="batchping-csv-file"]');
        if (file) { file.value = ''; file.click(); }
        break;
      }
      case 'tcping-port-pick':
        state.tcpingPort = String(el.dataset.port || '');
        persistTcpingConfigSoon();
        render({ preserveFocus: true });
        break;
      case 'start-batch-ping': startBatchPing(); break;
      case 'stop-batch-ping': stopBatchPing(); break;
      case 'toggle-batch-target': toggleBatchTarget(el.dataset.host, el.dataset.disabled !== '1'); break;
      case 'clear-batch-ping': clearBatchPing(); break;
      case 'fill-batch-subnet': fillBatchSubnet(); break;
      case 'select-service':
        state.selectedService = el.dataset.id;
        closeServiceConfigModal();
        if (isReal) refreshReal({ render: true });
        else render();
        break;
      case 'open-service-config':
        openServiceConfigModal(el.dataset.id || state.selectedService);
        break;
      case 'check-service-config': {
        const id = el.dataset.id || state.selectedService;
        if (!state.serviceCheckOpen) state.serviceCheckOpen = {};
        state.serviceCheckOpen[id] = !state.serviceCheckOpen[id];
        render({ preserveFocus: true });
        break;
      }
      case 'restart-service':
        restartService(el.dataset.id || state.selectedService);
        break;
      case 'reset-service-config': {
        const id = el.dataset.id || state.selectedService;
        cancelServiceAutosave(id);
        delete serviceAutosaveSig[id];
        delete serviceAutosaveState[id];
        discardServiceDraft(id);
        refreshServiceConfigModal();
        break;
      }
      case 'save-service-config': {
        const id = el.dataset.id || serviceConfigModalId() || state.selectedService;
        const svc = state.services.find(s => s.id === id);
        if (!svc) break;
        cancelServiceAutosave(id);
        const snapshot = clone(state.serviceDraft[id] || {});
        const patch = collectServiceConfig(id);
        const bindError = validateServiceBind(patch);
        const errors = bindError
          ? [{ field: 'bind', level: 'error', text: bindError }]
          : (Pages._serviceIssues ? Pages._serviceIssues(state, svc, patch).filter(it => it.level === 'error') : []);
        if (errors.length) {
          /* 整份校验不通过：弹窗保持打开，改动放回草稿，问题摊在字段与状态条上。 */
          state.serviceDraft[id] = snapshot;
          serviceAutosaveSig[id] = JSON.stringify(snapshot);
          if (bindError) {
            if (!state.serviceBindMode) state.serviceBindMode = {};
            state.serviceBindMode[id] = 'manual';
          }
          serviceAutosaveState[id] = { status: 'invalid', text: errors[0].text + (errors.length > 1 ? '（还有 ' + (errors.length - 1) + ' 项）' : '') };
          refreshServiceAutosaveDom(svc);
          refreshServiceIssuesDom(svc);
          break;
        }
        if (state.serviceBindMode) delete state.serviceBindMode[id];
        saveServiceConfig(id, patch, { baseline: JSON.stringify(state.serviceDraft[id] || {}) }).then(ok => {
          if (ok) {
            if (svc.status === 'running') {
              if (!state.servicePendingRestart) state.servicePendingRestart = {};
              state.servicePendingRestart[id] = true;
            }
            delete serviceAutosaveSig[id];
            delete serviceAutosaveState[id];
            closeServiceConfigModal();
          } else {
            serviceAutosaveState[id] = { status: 'failed', text: '引擎未接受该配置，修改仍保留在弹窗中' };
            refreshServiceAutosaveDom(svc);
            refreshServiceConfigModal();
          }
        });
        break;
      }
      case 'ftp-user-add': {
        const users = ftpDraftUsers('ftp');
        users.push({ id: 'ftp-' + Date.now().toString(36), name: '', password: '', hasPassword: false, masked: '', dir: '', rights: { get: true, put: true, del: true, rename: true } });
        refreshServiceDirty();
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'ftp-user-remove': {
        const users = ftpDraftUsers('ftp');
        const index = Number(el.dataset.index);
        if (Number.isFinite(index) && users[index]) users.splice(index, 1);
        refreshServiceDirty();
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'ftp-pass-toggle': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        if (!state.ftpReveal) state.ftpReveal = {};
        state.ftpReveal[index] = !state.ftpReveal[index];
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'share-user-add': {
        syncShareUserInputs('web');
        const users = shareDraftUsers('web');
        users.push({ id: 'share-' + Date.now().toString(36), name: '', password: '', hasPassword: false, masked: '', rights: { get: true, put: false, del: false } });
        refreshServiceDirty();
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'share-user-remove': {
        syncShareUserInputs('web');
        const users = shareDraftUsers('web');
        const index = Number(el.dataset.index);
        if (Number.isFinite(index) && users[index]) users.splice(index, 1);
        refreshServiceDirty();
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'share-pass-toggle': {
        syncShareUserInputs('web');
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        if (!state.shareReveal) state.shareReveal = {};
        state.shareReveal[index] = !state.shareReveal[index];
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        break;
      }
      case 'share-logo-upload': {
        const input = document.querySelector('[data-role="share-logo-file"]');
        if (input) input.click();
        break;
      }
      case 'share-logo-reset': {
        setServiceDraftField('logo', '');
        refreshServiceConfigModal();
        toast('已恢复默认图标', '点击「保存配置」后共享页生效', 'ok');
        break;
      }
      case 'svc-send': {
        const id = el.dataset.id || state.selectedService;
        const box = state.serviceSend[id] || {};
        sendServicePayload(id, box.payload || '', box.mode || 'TEXT');
        break;
      }
      case 'svc-smtp-send': sendSmtpTestMail(el.dataset.id || state.selectedService); break;
      case 'svc-tftp-transfer': startTftpTransfer(el.dataset.id || state.selectedService); break;
      case 'start-service': startService(el.dataset.id); break;
      case 'stop-service': stopService(el.dataset.id); break;
      case 'open-lanim': navigate('lanim'); break;
      case 'stop-all-services':
        openConfirm({
          title: '停止全部服务？', text: '正在监听的调试服务会立即关闭，已建立的客户端连接将断开。', confirmText: '全部停止', danger: true,
          onConfirm: stopAllServices
        });
        break;
      case 'clear-service-log': {
        const id = el.dataset.id;
        if (isReal) {
          callReal('service.clearLog', { id }, { errorTitle: '清空服务日志失败' }).then(result => {
            if (!result.ok) { render(); return; }
            state.serviceLogs[id] = Array.isArray(result.data && result.data[id]) ? result.data[id] : [];
            render();
            toast('服务日志已清空', '', 'ok');
          });
        } else {
          state.serviceLogs[id] = [];
          render();
          toast('服务日志已清空', '', 'ok');
        }
        break;
      }
      case 'open-folder': case 'open-log-folder': {
        if (!isReal) { toast('目录未打开', '浏览器预览无法调用资源管理器，请在 Windows 桌面版中使用。', 'warn'); break; }
        const id = el.dataset.id || state.selectedService;
        const params = action === 'open-log-folder' ? { id, kind: 'log' } : { id };
        callReal('service.openFolder', params, { silent: true, errorTitle: '无法打开目录' }).then(result => {
          if (!result.ok) return;
          toast('已打开目录', (result.data && result.data.path) || '', 'ok');
        });
        break;
      }
      case 'choose-service-dir': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎，无法选择文件夹。', 'warn'); break; }
        const wrap = el.closest('.input-picker');
        const input = wrap && wrap.querySelector('input');
        if (!input) break;
        const pick = el.getAttribute('data-pick');
        const field = el.getAttribute('data-field') || input.getAttribute('data-field') || '';
        callReal('dialog.chooseDir', {}, { errorTitle: '选择文件夹失败' }).then(result => {
          if (!result.ok || !result.data || !result.data.path) return;
          /* 系统对话框打开期间面板可能已重绘，旧输入节点脱离文档后写值不会生效：
             按字段名重新取当前文档里的输入框。 */
          const live = input.isConnected ? input
            : (field ? document.querySelector('[data-role="svc-field"][data-field="' + field + '"]') : null);
          if (!live) { toast('目录未应用', '配置面板已关闭，请重新打开后再选择文件夹。', 'warn'); return; }
          const dir = String(result.data.path).replace(/[\\/]+$/, '');
          let next = dir;
          if (pick === 'file') {
            /* 日志文件字段选的是目录：保留原文件名，只替换目录部分。 */
            const cur = live.value.trim();
            const base = cur ? cur.split(/[\\/]/).pop() : 'syslog.log';
            next = dir + (dir.indexOf('\\') >= 0 ? '\\' : '/') + base;
          }
          live.value = next;
          live.dispatchEvent(new Event('input', { bubbles: true }));
        });
        break;
      }
      case 'open-capture-folder':
        if (!isReal) { toast('目录未打开', '浏览器预览不支持。', 'warn'); break; }
        callReal('capture.reveal', {}, { errorTitle: '无法打开抓包目录' });
        break;
      case 'import-send-template': openImportTemplateModal(); break;
      case 'apply-import-template': {
        const text = document.getElementById('import-json') ? document.getElementById('import-json').value : '';
        let data = null;
        try { data = JSON.parse(text); } catch (e) {
          toast('JSON 解析失败', '请检查花括号、引号与逗号。', 'warn');
          return;
        }
        const ids = (Pages._templates || []).map(t => t.id);
        if (data.template && ids.indexOf(data.template) >= 0) state.sendTemplate = data.template;
        if (typeof data.payload === 'string') state.sendPayload = data.payload;
        if (data.payloadMode) state.sendPayloadMode = String(data.payloadMode).toUpperCase() === 'HEX' ? 'HEX' : 'ASCII';
        if (data.count) state.sendCount = String(data.count);
        if (data.interval) state.sendInterval = String(data.interval);
        if (data.adapterId && adapterList().some(a => a.id === data.adapterId)) state.sendAdapter = data.adapterId;
        if (data.variation && typeof data.variation === 'object') {
          const variation = variationStateFrom(data.variation);
          /* 兼容旧版导出：显式 enabled=false 时不恢复任何字段。 */
          if (data.variation.enabled === false) variation.items = {};
          variation.enabled = Object.keys(variation.items).length > 0;
          state.sendVariation = variation;
        }
        if (data.fields && typeof data.fields === 'object') {
          const template = state.sendTemplate;
          state.sendFields[template] = Object.assign({}, state.sendFields[template] || {}, data.fields);
        }
        closeModal();
        render();
        toast('发送配置已导入', templateName(state.sendTemplate) + ' · 载荷 ' + String(state.sendPayload || '').length + ' 字符', 'ok');
        break;
      }
      case 'export-send-template': {
        const json = JSON.stringify(sendConfigObject(), null, 2);
        if (isReal) {
          copyText(json, '发送配置 JSON 已复制到剪贴板，可粘贴保存到本机文件。');
          break;
        }
        downloadText('ipop-send-' + state.sendTemplate + '-' + stamp() + '.json', json, 'application/json');
        toast('配置已导出', 'JSON 文件已保存到下载目录。', 'ok');
        break;
      }
      case 'start-send': startSend(); break;
      case 'stop-send': stopSend(); break;
      case 'send-variation-preset': {
        const template = state.sendTemplate || 'arp';
        const allowed = (Pages._variationFields || {})[template] || [];
        if (!state.sendVariation) state.sendVariation = { enabled: false, items: {} };
        if (!state.sendVariation.items) state.sendVariation.items = {};
        const previous = Object.assign({}, state.sendVariation.items);
        const picked = Pages._variationPresetFields ? Pages._variationPresetFields(template, el.dataset.preset || '') : [];
        allowed.forEach(f => { delete state.sendVariation.items[f[0]]; });
        picked.forEach(field => {
          state.sendVariation.items[field] = previous[field] || { mode: 'inc', step: '1', every: '1' };
        });
        state.sendVariation.enabled = picked.length > 0;
        render();
        break;
      }
      case 'send-template':
        state.sendTemplate = el.dataset.template;
        render();
        scheduleSendPreview();
        break;
      case 'send-refresh-devices':
        if (!isReal) { toast('演示模式', '浏览器预览没有 Npcap 设备。', 'warn'); break; }
        loadSendDevices(true).then(result => {
          if (!result || !result.ok) return;
          const list = Array.isArray(result.data) ? result.data : [];
          const matched = list.filter(d => d.adapterId).length;
          toast('Npcap 设备已刷新', '枚举到 ' + list.length + ' 个设备，其中 ' + matched + ' 个已匹配网卡。', 'ok');
        });
        break;
      case 'copy-preview': {
        const node = document.querySelector('.hex-view');
        copyText(node ? node.innerText : '', 'HEX 预览已复制。');
        break;
      }
      case 'copy-value': copyText(el.dataset.value || '', el.dataset.label || '已复制。'); break;
      case 'hostkey-accept': decideHostKey(el.dataset.id, true); break;
      case 'hostkey-reject': decideHostKey(el.dataset.id, false); break;
      case 'forget-known-host':
        if (!isReal) { toast('演示模式', '浏览器预览没有 known_hosts 记录。', 'warn'); break; }
        callReal('terminal.forgetHost', { keyId: el.dataset.keyId || '' }, { errorTitle: '删除失败' }).then(result => {
          if (!result.ok) return;
          callReal('terminal.knownHosts', {}, { silent: true }).then(list => {
            if (list.ok && list.data && Array.isArray(list.data.knownHosts)) state.knownHosts = list.data.knownHosts;
            render({ preserveFocus: true });
          });
          toast('已删除主机记录', '下次连接该主机时会重新请求确认。', 'ok');
        });
        break;
      case 'tools-tab': {
        const tab = el.dataset.tab;
        state.toolsTab = ['subnet', 'wildcard', 'decimal'].includes(tab) ? tab : 'subnet';
        render();
        break;
      }
      case 'calc-subnet-shift': {
        const info = Pages._calc.subnet(state.calcSubnetIp, state.calcSubnetMask);
        if (info.error) break;
        const target = Number(el.dataset.dir) < 0 ? info.prev : info.next;
        if (target == null) break;
        state.calcSubnetIp = Pages._calc.ipText(target);
        render({ preserveFocus: true });
        break;
      }
      case 'settings-tab': state.settingsTab = el.dataset.tab; render(); break;
      case 'lanim-start':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        callReal('lanim.start', {}, { errorTitle: '启动失败' }).then(result => {
          if (result.ok) {
            toast('服务已启动', '局域网通讯服务开始监听端口 ' + (state.lanim.port || 2425), 'ok');
            refreshLanimState();
          }
        });
        break;
      case 'lanim-stop':
        if (!isReal) break;
        callReal('lanim.stop', {}, { errorTitle: '停止失败' }).then(result => {
          if (result.ok) {
            toast('服务已停止', '局域网通讯服务已关闭', 'warn');
            refreshLanimState();
          }
        });
        break;
      case 'lanim-add-contact':
        openAddContactModal();
        break;
      case 'lanim-toggle-group': {
        const group = el.dataset.group;
        if (!group) break;
        if (!state.lanimCollapsedGroups) state.lanimCollapsedGroups = {};
        state.lanimCollapsedGroups[group] = !state.lanimCollapsedGroups[group];
        writeStore('ipop-lanim-collapsed-groups', JSON.stringify(state.lanimCollapsedGroups));
        render({ preserveFocus: true, patch: true });
        break;
      }
      case 'lanim-back-contacts':
        state.lanimMobileChat = false;
        render({ preserveFocus: true, patch: true });
        break;
      case 'lanim-contact-menu': {
        const ip = el.dataset.ip;
        if (!ip) break;
        const rect = el.getBoundingClientRect();
        openLanimContactMenu(ip, rect.right - 208, rect.bottom + 4);
        break;
      }
      case 'lanim-remove-contact': {
        const ip = el.dataset.ip;
        if (ip) removeLanimContact(ip);
        break;
      }
      case 'lanim-contact-remark': {
        const ip = el.dataset.ip;
        if (ip) openContactRemarkModal(ip);
        break;
      }
      case 'lanim-save-remark': {
        const ip = el.dataset.ip;
        const input = document.getElementById('lanim-remark-input');
        if (!ip || !input) break;
        callReal('lanim.setContactRemark', { ip, remark: input.value }, { errorTitle: '备注保存失败' }).then(result => {
          closeModal();
          if (result.ok) {
            const remark = String(input.value || '').trim();
            toast(remark ? '备注已更新' : '备注已清除', remark || (result.data && result.data.contact && result.data.contact.username) || ip, 'ok');
          }
          refreshLanimState();
        });
        break;
      }
      case 'lanim-select-mode': {
        const ip = el.dataset.ip;
        state.lanimSelectMode = true;
        /* 从某个联系人的右键菜单进入时，把它作为默认选中项：批量删除最常见的一步
           就是“把这个刚看到的重复联系人删掉”。 */
        state.lanimSelection = ip ? [ip] : [];
        render();
        break;
      }
      case 'lanim-select-exit': {
        state.lanimSelectMode = false;
        state.lanimSelection = [];
        render();
        break;
      }
      case 'lanim-select-all': {
        const contacts = (state.lanim && state.lanim.contacts) || [];
        const keyword = String(state.lanimSearch || '').trim();
        /* “全选”只全选当前搜索可见的联系人，避免一次删掉列表里看不见的人。 */
        const match = typeof Pages !== 'undefined' && Pages._lanIM_matchKeyword
          ? Pages._lanIM_matchKeyword
          : () => true;
        state.lanimSelection = contacts.filter(item => match(item, keyword)).map(lanimContactKey).filter(Boolean);
        render({ patch: true });
        syncLanimCheckboxes();
        break;
      }
      case 'lanim-select-none': {
        state.lanimSelection = [];
        render({ patch: true });
        syncLanimCheckboxes();
        break;
      }
      case 'lanim-delete-selected': {
        deleteLanimSelectedContacts();
        break;
      }
      case 'lanim-select-contact': {
        const ip = el.dataset.ip;
        if (!ip) break;
        if (state.lanimSelectMode) {
          /* 批量模式下“选不选”只有一个改动方：这里。点在勾选框、label 热区还是行空白处
             都会冒泡到行，所以一次点击恰好一次切换；change 事件里只回写 DOM（见 handleChange）。 */
          const picked = Array.isArray(state.lanimSelection) ? state.lanimSelection.slice() : [];
          const at = picked.indexOf(ip);
          if (at === -1) picked.push(ip); else picked.splice(at, 1);
          state.lanimSelection = picked;
          render({ patch: true });
          syncLanimCheckboxes();
          break;
        }
        state.lanimSelected = ip;
        state.lanimSelectedFingerprint = el.dataset.fingerprint || '';
        state.lanimSelectedGroup = '';
        state.lanimMobileChat = true;
        refreshLanimMessages(ip);
        render();
        break;
      }
      case 'lanim-send-message': {
        const toIP = el.dataset.ip;
        if (!toIP) break;
        const input = document.querySelector('[data-lanim-input]');
        if (!input) break;
        const content = input.value.trim();
        if (!content) break;
        submitLanimText(toIP, content, input.value, input, () => sendLanimMessage(toIP, content, 'text'));
        break;
      }
      case 'lanim-send-file': {
        const toIP = el.dataset.ip;
        if (!toIP) break;
        if (!isReal) { toast('演示模式', '浏览器预览不支持文件发送。', 'warn'); break; }
        callReal('lanim.chooseFile', {}, { errorTitle: '选择文件失败' }).then(result => {
          if (result.ok && result.data && result.data.file) sendLanimPath(toIP, result.data.file);
        });
        break;
      }
      case 'lanim-send-folder': {
        const toIP = el.dataset.ip;
        if (!toIP) break;
        if (!isReal) { toast('演示模式', '浏览器预览不支持文件发送。', 'warn'); break; }
        callReal('lanim.chooseFolder', {}, { errorTitle: '选择文件夹失败' }).then(result => {
          if (result.ok && result.data && result.data.folder) sendLanimPath(toIP, result.data.folder);
        });
        break;
      }
      case 'lanim-send-image': {
        const toIP = el.dataset.ip;
        if (!toIP) break;
        if (!isReal) { toast('演示模式', '浏览器预览不支持图片发送。', 'warn'); break; }
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.accept = 'image/*';
        picker.multiple = true;
        picker.onchange = () => {
          const files = Array.from(picker.files || []);
          if (files.length) sendLanimFiles(toIP, files);
        };
        picker.click();
        break;
      }
      case 'lanim-refresh':
        refreshLanimState();
        if (state.lanimSelected) refreshLanimMessages(state.lanimSelected);
        break;
      case 'lanim-retry-message': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const ip = el.dataset.ip;
        const messageId = el.dataset.id;
        if (!ip || !messageId) break;
        callReal('lanim.retryMessage', { contactIP: ip, messageId }, { errorTitle: '重发失败' }).then(async result => {
          const data = (result && result.data) || null;
          if (result.ok && data && data.ok) {
            if (data.queued) toast('仍未送达', (data.error || '对端控制通道不可达') + '，消息继续保留在待发送队列。', 'warn');
            else toast('已重新发送', ip, 'ok');
          } else if (data && data.error) {
            toast('重发失败', data.error, 'warn');
          } else if (!result.ok) {
            toast('重发失败', result.error || '对端不可达', 'warn');
          }
          await refreshLanimMessages(ip);
          refreshLanimState();
        });
        break;
      }
      case 'lanim-cancel-message': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const ip = el.dataset.ip;
        const messageId = el.dataset.id;
        if (!ip || !messageId) break;
        callReal('lanim.cancelMessage', { contactIP: ip, messageId }, { errorTitle: '取消失败' }).then(async result => {
          const data = (result && result.data) || null;
          if (result.ok && data && data.ok) toast('已取消发送', '消息不会再自动重试。', 'warn');
          else if (data && data.error) toast('取消失败', data.error, 'warn');
          await refreshLanimMessages(ip);
          refreshLanimState();
        });
        break;
      }
      case 'lanim-retry-all': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const ip = el.dataset.ip || state.lanimSelected || '';
        callReal('lanim.retryAllQueued', { contactIP: ip }, { errorTitle: '批量重发失败' }).then(async result => {
          if (result.ok && result.data) {
            const data = result.data;
            if (data.sent > 0) toast('已重新发送', data.sent + ' 条消息已送达' + (data.pending ? '，仍有 ' + data.pending + ' 条待发送' : ''), 'ok');
            if (data.pending > 0) toast('仍有待发送', (data.error || '对端控制通道不可达') + '，可稍后重试或在对端放行入站 TCP。', 'warn');
          }
          await refreshLanimMessages(ip);
          refreshLanimState();
        });
        break;
      }
      case 'lanim-cancel-all': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const ip = el.dataset.ip || state.lanimSelected || '';
        callReal('lanim.cancelAllQueued', { contactIP: ip }, { errorTitle: '批量取消失败' }).then(async result => {
          if (result.ok && result.data) toast('已取消待发送', result.data.canceled + ' 条消息已取消', 'warn');
          await refreshLanimMessages(ip);
          refreshLanimState();
        });
        break;
      }
      case 'lanim-probe-contact': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const ip = el.dataset.ip || state.lanimSelected || '';
        toast('正在重新连接', ip + ' · 探测控制通道', 'info');
        callReal('lanim.probeContact', { ip }, { errorTitle: '连接探测失败' }).then(async result => {
          if (result.ok && result.data) {
            const data = result.data;
            if (data.reachable) toast('控制通道正常', '已重新连接 ' + ip + (data.sent ? '，补发 ' + data.sent + ' 条消息' : ''), 'ok');
            else toast('仍然不可达', data.error || '对端可能拦截了入站 TCP', 'warn');
          } else if (result.ok === false) {
            toast('仍然不可达', result.error || '对端不可达', 'warn');
          }
          await refreshLanimMessages(ip);
          refreshLanimState();
        });
        break;
      }
      case 'lanim-clear-messages': {
        const ip = el.dataset.ip;
        if (!ip) break;
        openConfirm({
          title: '清空聊天记录？',
          text: '将删除与 ' + (el.dataset.contactIp || ip) + ' 的所有聊天记录，此操作不可恢复。',
          confirmText: '清空',
          danger: true,
          onConfirm: () => {
            callReal('lanim.clearMessages', { contactIP: ip }, { errorTitle: '清空失败' }).then(result => {
              closeModal();
              if (result.ok) {
                toast('记录已清空', el.dataset.contactIp || ip, 'warn');
                refreshLanimMessages(ip, false, true);
              }
            });
          }
        });
        break;
      }
      case 'lanim-save-username': {
        const input = document.querySelector('[data-lanim-username]');
        if (!input) break;
        const username = input.value.trim();
        if (!username) { toast('用户名不能为空', '', 'warn'); break; }
        callReal('lanim.updateConfig', { username }, { errorTitle: '保存失败' }).then(result => {
          if (result.ok) {
            toast('用户名已更新', username, 'ok');
            refreshLanimState();
          }
        });
        break;
      }
      case 'lanim-save-port': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const input = document.querySelector('[data-lanim-port]');
        const port = Number(input && input.value);
        if (!Number.isInteger(port) || port < 1024 || port > 64998) {
          toast('端口不合法', '基址端口需在 1024-64998 之间（控制/数据端口 +1/+2）', 'warn');
          break;
        }
        callReal('lanim.updateConfig', { port }, { errorTitle: '端口切换失败' }).then(result => {
          if (result.ok) {
            toast('端口已更新', 'UDP ' + port + ' · TCP ' + (port + 1) + ' / ' + (port + 2), 'ok');
            refreshLanimState();
          }
        });
        break;
      }
      case 'lanim-save-bind-ip': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const input = document.querySelector('[data-lanim-bind-ip]');
        if (!input) break;
        const bindIP = input.value.trim();
        callReal('lanim.updateConfig', { bindIP }, { errorTitle: '网卡切换失败' }).then(result => {
          if (result.ok) {
            toast('网卡已更新', bindIP || '自动选择（跟随系统路由）', 'ok');
            refreshLanimState();
          }
        });
        break;
      }
      case 'lanim-choose-receive-dir': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        callReal('lanim.chooseSaveDir', {}, { errorTitle: '选择文件夹失败' }).then(result => {
          if (!result.ok || !result.data || !result.data.path) return;
          const input = document.querySelector('[data-lanim-receive-dir]');
          if (input) input.value = result.data.path;
        });
        break;
      }
      case 'lanim-save-receive-dir': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const input = document.querySelector('[data-lanim-receive-dir]');
        if (!input) break;
        const receiveDir = input.value.trim();
        callReal('lanim.updateConfig', { receiveDir }, { errorTitle: '保存失败' }).then(result => {
          if (result.ok) {
            const saved = (result.data && result.data.receiveDir) || '';
            input.value = saved;
            toast('存储路径已更新', saved || '使用内置接收目录', 'ok');
            refreshLanimState();
          }
        });
        break;
      }
      case 'lanim-scan-open':
        openScanModal();
        break;
      case 'lanim-settings':
        openLanimSettingsModal();
        break;
      case 'lanim-open-avatar':
        openLanimAvatarModal(String(el.dataset.ip || ''), el.dataset.fromSettings === '1');
        break;
      case 'lanim-avatar-preset':
        saveLanimAvatar(String(el.dataset.ip || ''), 'preset:' + el.dataset.preset);
        break;
      case 'lanim-avatar-clear':
        saveLanimAvatar(String(el.dataset.ip || ''), '');
        break;
      case 'lanim-scan-submit': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const scan = (state.lanim && state.lanim.scan) || {};
        if (scan.running) {
          callReal('lanim.scanStop', {}, { silent: true }).then(result => {
            if (!result.ok) { setScanModalError(result.error || '停止扫描失败'); return; }
            refreshLanimState();
            updateScanModal();
          });
          break;
        }
        const targetEl = document.getElementById('lanim-scan-target');
        const portsEl = document.getElementById('lanim-scan-ports');
        const target = targetEl ? targetEl.value.trim() : '';
        const ports = portsEl ? portsEl.value.trim() : '';
        if (!target) { setScanModalError('请输入要扫描的 IP 或 IP 段'); break; }
        state.lanimScanTarget = target;
        state.lanimScanPorts = ports;
        const status = document.getElementById('lanim-scan-status');
        if (status) {
          delete status.dataset.locked;
          status.textContent = '正在启动扫描…';
          status.className = 'lanim-add-status pending';
        }
        callReal('lanim.scanStart', { target, ports }, { silent: true }).then(result => {
          if (result.ok) {
            const data = result.data || {};
            toast('开始扫描', (data.total || 0) + ' 个地址 · 端口 ' + (data.ports || []).join(' / '), 'info');
            refreshLanimState().then(updateScanModal);
          } else {
            setScanModalError((result && result.error) || '扫描启动失败');
          }
        });
        break;
      }
      case 'lanim-toggle-star': {
        const ip = el.dataset.ip;
        if (!ip) break;
        setLanimContactStar(ip, el.dataset.starred !== '1');
        break;
      }
      case 'lanim-toggle-trusted': {
        const ip = el.dataset.ip;
        if (ip) toggleLanimContactTrusted(ip);
        break;
      }
      case 'lanim-contact-group': {
        const ip = el.dataset.ip;
        if (ip) openContactGroupModal(ip);
        break;
      }
      case 'lanim-confirm-group': {
        const ip = el.dataset.ip;
        if (!ip) break;
        const input = document.getElementById('lanim-group-input');
        const group = input ? input.value.trim() : '';
        callReal('lanim.setContactGroup', { ip, group }, { errorTitle: '分组失败' }).then(result => {
          if (result.ok) {
            closeModal();
            toast(group ? '已移动到分组' : '已移出分组', group ? group + ' · ' + ip : ip, 'ok');
            refreshLanimState();
          }
        });
        break;
      }
      case 'lanim-confirm-add':
        confirmAddContact();
        break;
      case 'lanim-accept-file': {
        const transferId = el.dataset.transferId;
        const fileName = el.dataset.fileName;
        const isFolder = el.dataset.isFolder === '1';
        if (transferId && fileName) handleAcceptFile(transferId, fileName, isFolder);
        break;
      }
      case 'lanim-ignore-file': {
        const transferId = el.dataset.transferId;
        if (transferId) handleIgnoreFile(transferId);
        break;
      }
      case 'lanim-reject-file': {
        const transferId = el.dataset.transferId;
        if (transferId) handleRejectFile(transferId);
        break;
      }
      case 'lanim-pause-transfer':
      case 'lanim-resume-transfer':
      case 'lanim-cancel-transfer':
      case 'lanim-retry-transfer':
      case 'lanim-open-transfer-file':
      case 'lanim-open-transfer-directory':
      case 'lanim-transfer-history': {
        const action = el.dataset.action;
        const transferId = el.dataset.transferId;
        if (action === 'lanim-transfer-history') {
          openLanimTransferHistory();
        } else if (action === 'lanim-cancel-transfer' && transferId) {
          const transfer = ((state.lanim && state.lanim.transfers) || []).find(item => item.transferId === transferId);
          openConfirm({
            title: '取消文件传输',
            text: '确定取消“' + (transfer && transfer.fileName || '该文件') + '”吗？未完成的临时文件会被清理。',
            confirmText: '取消传输',
            danger: true,
            onConfirm: () => handleTransferAction('cancel', transferId)
          });
        } else if (transferId) {
          const operation = {
            'lanim-pause-transfer': 'pause',
            'lanim-resume-transfer': 'resume',
            'lanim-retry-transfer': 'retry',
            'lanim-open-transfer-file': 'open-file',
            'lanim-open-transfer-directory': 'open-directory'
          }[action];
          if (operation) handleTransferAction(operation, transferId);
        }
        break;
      }
      case 'lanim-select-group': {
        const groupId = el.dataset.groupId;
        if (!lanimGroupById(groupId)) break;
        state.lanimSelectedGroup = groupId;
        state.lanimSelected = '';
        state.lanimSelectedFingerprint = '';
        state.lanimMobileChat = true;
        refreshLanimGroupMessages(groupId);
        render();
        break;
      }
      case 'lanim-create-group':
        openLanimCreateGroupModal();
        break;
      case 'lanim-create-group-confirm': {
        if (!isReal) break;
        const input = document.getElementById('lanim-group-name');
        const name = input ? input.value.trim() : '';
        if (!name) { toast('请输入讨论组名称', '', 'warn'); break; }
        const members = Array.from(document.querySelectorAll('[data-lanim-create-modal] input[type=checkbox]:checked')).map(item => item.value);
        callReal('lanim.createGroup', { name, members }, { errorTitle: '创建讨论组失败' }).then(result => {
          if (result.ok && result.data) {
            state.lanimSelectedGroup = result.data.group.id;
            state.lanimSelected = '';
            state.lanimMobileChat = true;
            closeModal();
            refreshLanimState();
            toast('讨论组已创建', result.data.group.name, 'ok');
          }
        });
        break;
      }
      case 'lanim-group-menu': {
        const groupId = el.dataset.groupId;
        if (!groupId) break;
        const rect = el.getBoundingClientRect();
        openLanimGroupMenu(groupId, rect.right - 208, rect.bottom + 4);
        break;
      }
      case 'lanim-group-members':
        openLanimGroupMembersModal(el.dataset.groupId);
        break;
      case 'lanim-clear-group-messages':
        confirmClearLanimGroup(el.dataset.groupId);
        break;
      case 'lanim-delete-group':
        confirmDeleteLanimGroup(el.dataset.groupId);
        break;
      case 'lanim-send-group-message': {
        const groupId = el.dataset.groupId;
        const input = document.querySelector('[data-lanim-input]');
        if (!groupId || !input) break;
        const content = input.value.trim();
        if (!content) break;
        const key = 'group:' + groupId;
        submitLanimText(key, content, input.value, input, () => sendLanimGroupMessage(groupId, content, 'text'));
        break;
      }
      case 'lanim-group-send-image': {
        const groupId = el.dataset.groupId;
        if (!isReal || !groupId) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.accept = 'image/*';
        picker.onchange = () => {
          const file = picker.files && picker.files[0];
          if (!file) return;
          if (file.size > 2 * 1024 * 1024) { toast('图片过大', '群聊图片不能超过 2 MB', 'warn'); return; }
          const reader = new FileReader();
          reader.onload = () => sendLanimGroupMessage(groupId, String(reader.result || ''), 'image');
          reader.onerror = () => toast('图片读取失败', '', 'warn');
          reader.readAsDataURL(file);
        };
        picker.click();
        break;
      }
      case 'lanim-recent':
        openLanimRecentModal();
        break;
      case 'lanim-open-recent': {
        closeModal();
        if (el.dataset.transferId) {
          handleTransferAction(el.dataset.kind === 'directory' ? 'open-directory' : 'open-file', el.dataset.transferId);
        } else if (el.dataset.groupId) {
          applyLanimAlertTarget({ groupId: el.dataset.groupId });
          navigateThen('lanim', () => { refreshLanimGroupMessages(el.dataset.groupId, false, true); render(); });
        } else if (el.dataset.ip) {
          applyLanimAlertTarget({ contactIP: el.dataset.ip, contactFingerprint: el.dataset.fingerprint });
          state.lanimSelectedFingerprint = el.dataset.fingerprint || '';
          navigateThen('lanim', () => { refreshLanimMessages(el.dataset.fingerprint || el.dataset.ip, false, true); render(); });
        }
        break;
      }
      case 'lanim-batch-files':
        openLanimBatchModal(el.dataset.groupId || '');
        break;
      case 'lanim-batch-add-files':
        callReal('lanim.chooseFiles', {}, { errorTitle: '选择文件失败' }).then(result => {
          if (result.ok && result.data) addLanimBatchFiles(result.data.files);
        });
        break;
      case 'lanim-batch-add-folder':
        callReal('lanim.chooseFolder', {}, { errorTitle: '选择文件夹失败' }).then(result => {
          if (result.ok && result.data && result.data.folder) addLanimBatchFiles([result.data.folder]);
        });
        break;
      case 'lanim-batch-remove-file':
        if (state.lanimBatchFiles) state.lanimBatchFiles.splice(Number(el.dataset.index), 1);
        updateLanimBatchModal();
        break;
      case 'lanim-batch-send': {
        const targets = Array.from(document.querySelectorAll('[data-lanim-batch-target]:checked')).map(item => item.value);
        if (!targets.length) { toast('请选择接收人', '', 'warn'); break; }
        if (!(state.lanimBatchFiles || []).length) { toast('请选择文件或文件夹', '', 'warn'); break; }
        const files = state.lanimBatchFiles.slice();
        const groupId = state.lanimBatchGroupId;
        el.disabled = true;
        callReal('lanim.sendFiles', { targets, filePaths: files }, { errorTitle: '文件群发失败' }).then(result => {
          if (result.ok && result.data) {
            const data = result.data;
            closeModal();
            state.lanimBatchFiles = [];
            state.lanimBatchTargets = [];
            refreshLanimState();
            toast('文件群发已创建', data.sent + '/' + data.total + ' 个传输已启动' + (data.pending ? '，' + data.pending + ' 个等待确认' : ''), data.sent ? 'ok' : 'warn');
            if (groupId && state.lanimSelectedGroup === groupId) refreshLanimGroupMessages(groupId, true, true);
          } else if (el) el.disabled = false;
        });
        break;
      }
      case 'lanim-endpoints':
        openLanimEndpointModal();
        break;
      case 'lanim-save-endpoint':
      case 'lanim-check-endpoint': {
        const checking = el.dataset.action === 'lanim-check-endpoint';
        state.lanimEndpointBusy = true;
        state.lanimEndpointIP = checking ? el.dataset.ip : (document.getElementById('lanim-endpoint-ip') || {}).value || '';
        state.lanimEndpointPort = Number((document.getElementById('lanim-endpoint-port') || {}).value) || undefined;
        state.lanimEndpointControl = Number((document.getElementById('lanim-endpoint-control') || {}).value) || undefined;
        updateLanimEndpointModal();
        const params = checking
          ? { ip: el.dataset.ip, controlPort: Number(el.dataset.port) }
          : { ip: state.lanimEndpointIP, port: state.lanimEndpointPort, controlPort: state.lanimEndpointControl };
        callReal(checking ? 'lanim.checkEndpoint' : 'lanim.saveEndpoint', params, { errorTitle: '端点诊断失败' }).then(result => {
          state.lanimEndpointBusy = false;
          if (result.ok) {
            const data = result.data || {};
            toast(data.endpoint && data.endpoint.reachable ? '端点可达' : '端点已保存', (data.diagnosis && data.diagnosis.error) || (data.endpoint ? data.endpoint.ip : ''), data.endpoint && data.endpoint.reachable ? 'ok' : 'warn');
            refreshLanimState();
          }
          updateLanimEndpointModal();
        });
        break;
      }
      case 'lanim-remove-endpoint':
        callReal('lanim.removeEndpoint', { ip: el.dataset.ip, controlPort: Number(el.dataset.port) }, { errorTitle: '删除端点失败' }).then(result => {
          if (result.ok) { toast('端点已删除', el.dataset.ip, 'warn'); refreshLanimState(); updateLanimEndpointModal(); }
        });
        break;
      case 'lanim-clipboard':
        openLanimClipboardModal();
        break;
      case 'lanim-clipboard-read':
        callReal('lanim.readClipboard', {}, { errorTitle: '读取剪贴板失败' }).then(result => {
          if (result.ok && result.data) {
            const text = document.getElementById('lanim-clipboard-text');
            if (text) { text.value = result.data.text || ''; text.focus(); }
          }
        });
        break;
      case 'lanim-clipboard-send': {
        const target = (document.getElementById('lanim-clipboard-target') || {}).value || '';
        const text = (document.getElementById('lanim-clipboard-text') || {}).value || '';
        if (!target) { toast('请选择联系人', '', 'warn'); break; }
        if (!text.trim()) { toast('请输入文本', '', 'warn'); break; }
        callReal('lanim.sendClipboard', { toIP: target, content: text }, { errorTitle: '剪贴板发送失败' }).then(result => {
          if (result.ok && result.data) toast(result.data.ok ? '剪贴板文本已发送' : '发送失败', result.data.error || '', result.data.ok ? 'ok' : 'warn');
        });
        break;
      }
      case 'lanim-clipboard-accept':
      case 'lanim-clipboard-reject': {
        const method = el.dataset.action === 'lanim-clipboard-accept' ? 'lanim.acceptClipboard' : 'lanim.rejectClipboard';
        callReal(method, { id: el.dataset.id }, { errorTitle: '处理剪贴板请求失败' }).then(result => {
          if (result.ok) {
            acknowledgeLanimAttention({ kind: 'clipboard', clipboardId: el.dataset.id });
            toast(method.endsWith('acceptClipboard') ? '已写入本机剪贴板' : '已拒绝剪贴板内容', '', method.endsWith('acceptClipboard') ? 'ok' : 'warn');
            refreshLanimState();
          }
        });
        break;
      }
      case 'save-settings':
        saveSettings();
        break;
      case 'engine-refresh':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        callReal('refresh', {}, { silent: true, errorTitle: '本机配置读取失败' }).then(result => {
          if (!result.ok) return;
          applyRealSnapshot(result.data, true);
          render({ preserveFocus: true });
          toast('本机配置已重新读取', adapterList().length + ' 个接口 · ' + state.routes.length + ' 条路由 · ' + state.localPorts.length + ' 个套接字', 'ok');
        });
        break;
      case 'engine-diagnostics':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        callReal('diagnostics', {}, { silent: true, errorTitle: '诊断失败' }).then(result => {
          if (!result.ok) return;
          openDiagnosticsModal(result.data || {});
        });
        break;
      case 'copy-diagnostics':
        copyText(state.diagnosticsReport || '', '诊断报告已复制到剪贴板。');
        break;
      case 'export-diagnostics':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎诊断数据。', 'warn'); break; }
        callReal('diagnostics.export', { includeTerminal: fieldVal('diagnostics-include-terminal') }, { silent: true, errorTitle: '诊断包导出失败' }).then(result => {
          if (!result.ok || !result.data || result.data.cancelled) return;
          toast('诊断包已导出', result.data.file + ' · ' + Math.round(Number(result.data.bytes || 0) / 1024) + ' KB（已剔除凭据与私钥' + (result.data.includeTerminal ? '，包含用户选择的终端记录' : '，不含终端记录') + '）', 'ok');
        });
        break;
      case 'choose-capture-dir':
        if (!isReal) { toast('演示模式', '浏览器预览无法选择本机目录。', 'warn'); break; }
        callReal('capture.chooseDir', {}, { silent: true, errorTitle: '目录选择失败' }).then(result => {
          if (!result.ok || !result.data || result.data.cancelled) return;
          state.settings.captureDir = result.data.dir;
          render({ preserveFocus: true });
          toast('抓包目录已设置', result.data.dir, 'ok');
        });
        break;
      case 'reset-settings':
        openConfirm({
          title: '恢复默认设置？', text: '主题、动画与启动行为将恢复为默认值。此操作不会影响绑定、路由与本机引擎配置。', confirmText: '恢复默认',
          onConfirm: () => {
            state.settingsTab = 'appearance';
            state.reduceMotion = false;
            writeStore('ipop-reduce-motion', '0');
            document.documentElement.classList.remove('reduce-motion');
            setTheme('dark', false);
            render();
            toast('已恢复默认设置', '深空引擎 · 完整动画', 'ok');
          }
        });
        break;
      case 'speedtest-config':
        openSpeedtestConfigModal();
        break;
      case 'speedtest-role':
        speedtestPatchConfig({ role: el.dataset.value === 'client' ? 'client' : 'server' });
        render({ preserveFocus: true });
        /* 角色切换会换掉整组连接字段（监听地址 ↔ 目标 IP），弹窗开着时同步重建。 */
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-protocol':
        speedtestPatchConfig({ protocol: el.dataset.value === 'udp' ? 'udp' : 'tcp' });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-mode':
        speedtestPatchConfig({ mode: el.dataset.value === 'throttle' ? 'throttle' : 'full' });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-udpmode':
        speedtestPatchConfig({ udpMode: el.dataset.value === 'pps' ? 'pps' : 'rate' });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-adaptive':
        speedtestPatchConfig({ adaptive: !((speedtestScope().config || {}).adaptive !== false) });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-reverse':
        speedtestPatchConfig({ reverse: !((speedtestScope().config || {}).reverse === true) });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-preset':
        /* 点档位即视为要用定额限速：直接把模式一起切过去，避免“点了没反应”的错觉。 */
        speedtestPatchConfig({ mode: 'throttle', bitrate: Number(el.dataset.mbps) || 100 });
        render({ preserveFocus: true });
        refreshSpeedtestConfigModal();
        break;
      case 'speedtest-peer': {
        const st = speedtestScope();
        st.selectedPeer = st.selectedPeer === el.dataset.peer ? '' : String(el.dataset.peer || '');
        /* 会话上百路时引擎只随最活跃的几路附带波形点：告诉它界面正在看哪一路，
           否则点开一个低速客户端会看到一条空曲线。取消选择时一并复位，避免白占 IPC。 */
        if (isReal) callReal('speedtest.setFocusPeer', { id: st.selectedPeer }, { silent: true });
        render({ preserveFocus: true });
        break;
      }
      case 'speedtest-start':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎，无法执行真实测速。', 'warn'); break; }
        speedtestStart();
        break;
      case 'speedtest-stop':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        speedtestStop();
        break;
      case 'speedtest-report':
        openSpeedtestReportModal();
        break;
      case 'speedtest-copy-report': {
        const id = el.dataset.id || '';
        callReal('speedtest.reportText', id ? { format: 'md', id } : { format: 'md' }, { errorTitle: '报告生成失败' }).then(result => {
          if (result.ok) copyText(String((result.data && result.data.text) || ''), '测速报告已复制到剪贴板');
        });
        break;
      }
      case 'speedtest-export':
        speedtestExport(el.dataset.format, el.dataset.id);
        break;
      case 'speedtest-history-view':
        if (el.dataset.id) openSpeedtestReportModal(el.dataset.id);
        break;
      case 'speedtest-history-compare':
        compareSpeedtestHistory();
        break;
      case 'speedtest-history-export':
        speedtestExport(el.dataset.format || 'md', el.dataset.id);
        break;
      case 'speedtest-history-delete': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        const id = el.dataset.id;
        if (!id) break;
        openConfirm({
          title: '删除这条历史结果？',
          text: '只删除本机保存的这次测速记录，不影响正在进行的测试。',
          confirmText: '删除',
          danger: true,
          onConfirm: () => {
            callReal('speedtest.deleteHistory', { id }, { errorTitle: '删除失败' }).then(result => {
              closeModal();
              if (result.ok) {
                toast('历史结果已删除', '', 'warn');
                refreshSpeedtestHistory();
              }
            });
          }
        });
        break;
      }
      case 'speedtest-history-clear': {
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        openConfirm({
          title: '清空全部历史结果？',
          text: '将删除本机保存的所有测速历史，此操作不可恢复。',
          confirmText: '清空',
          danger: true,
          onConfirm: () => {
            callReal('speedtest.clearHistory', {}, { errorTitle: '清空失败' }).then(result => {
              closeModal();
              if (result.ok) {
                toast('历史结果已清空', '', 'warn');
                refreshSpeedtestHistory();
              }
            });
          }
        });
        break;
      }
      case 'speedtest-refresh':
        if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); break; }
        refreshSpeedtestState();
        refreshSpeedtestHistory();
        toast('状态已刷新', '重新读取本机测速引擎状态与历史结果。', 'ok');
        break;
      default:
        break;
    }
  }

  /* ---------------- Event listeners ---------------- */

  function handleInput(e) {
    /* 输入法组词期间不刷新：整页重绘会销毁正在组词的输入框，拼音直接丢失。 */
    if (e.isComposing) return;
    const el = e.target;
    if (el.id === 'term-input') { state.termDraft = el.value; updateTerminalLive(); return; }
    /* 消息草稿按联系人暂存：实时渲染重建页面时不会把正在输入的内容吞掉。 */
    if (el.hasAttribute && el.hasAttribute('data-lanim-input')) {
      if (!state.lanimDrafts) state.lanimDrafts = {};
      const key = state.lanimSelectedGroup ? 'group:' + state.lanimSelectedGroup : state.lanimSelected || '';
      state.lanimDrafts[key] = el.value;
      return;
    }
    if (el.hasAttribute && el.hasAttribute('data-lanim-search')) {
      state.lanimSearch = el.value;
      render({ preserveFocus: true, patch: true });
      return;
    }
    const role = el.dataset ? el.dataset.role : null;
    if (!role) return;
    if (role === 'ops-notes') { state.opsNotes = el.value; return; }
    if (role === 'ops-target-draft') { state.opsTargetDraft = el.value; return; }
    if (role === 'ops-diagnosis-port') { updateOpsDiagnosisPort(el.value); return; }
    if (role === 'ops-evidence-kind' || role === 'ops-evidence-summary' || role === 'ops-evidence-ref') return;
    if (role === 'ops-session-title' || role === 'ops-session-target' || role === 'ops-session-source-ip' || role === 'ops-session-adapter-id') {
      const key = role === 'ops-session-title' ? 'title' : role === 'ops-session-target' ? 'target' : role === 'ops-session-source-ip' ? 'sourceIp' : 'adapterId';
      state.opsSessionDraft[key] = el.value;
      if (key === 'adapterId') {
        state.opsSessionDraft = applyOpsAdapterSelection(state.opsSessionDraft, el.value);
        refreshOpsSourceControls('ops-session-');
      }
      return;
    }
    if (role === 'ops-source-adapter-id' || role === 'ops-source-source-ip') {
      if (role === 'ops-source-adapter-id') {
        state.opsSourceDraft = applyOpsAdapterSelection(state.opsSourceDraft, el.value);
        refreshOpsSourceControls('ops-source-');
      } else state.opsSourceDraft.sourceIp = el.value;
      return;
    }
    if (role === 'ops-event-filter') {
      state.opsEventFilter = el.value;
      state.listPage.events = 1;
      render({ preserveFocus: true, patch: true });
      return;
    }
    if (role === 'ops-event-query') {
      state.opsEventQuery = el.value;
      state.listPage.events = 1;
      render({ preserveFocus: true, patch: true });
      return;
    }
    if (role === 'ops-event-range' || role === 'ops-event-source' || role === 'ops-event-sort') {
      const key = role === 'ops-event-range' ? 'opsEventRange' : role === 'ops-event-source' ? 'opsEventSource' : 'opsEventSort';
      /* 排序只改变阅读顺序，不值得翻回第一页；其余条件都会让结果集变小。 */
      state[key] = el.value;
      if (key !== 'opsEventSort') state.listPage.events = 1;
      render({ preserveFocus: true, patch: true });
      return;
    }
    let value = el.value;
    switch (role) {
      case 'binding-search':
        state.bindingSearch = value;
        render({ preserveFocus: true, patch: true });
        break;
      case 'route-search':
        state.routeSearch = value;
        state.listPage.routes = 1;
        render({ preserveFocus: true, patch: true });
        break;
      /* 掩码栏同时承载 IPv4 掩码与 IPv6 前缀。双栈下按目标地址即时换默认值，
         避免 IPv6 目标配着 255.255.255.0 被校验拦下。 */
      case 'route-dest': {
        const dest = String(value || '').trim().replace(/^\[|\]$/g, '');
        const maskEl = document.querySelector('[data-role="route-mask"]');
        if (!maskEl) break;
        const current = String(maskEl.value || '').trim();
        if (dest.includes(':')) {
          if (!current || current === '255.255.255.0' || current === '/64') maskEl.value = '64';
        } else if (/^\/?64$/.test(current)) {
          maskEl.value = '255.255.255.0';
        }
        break;
      }
      case 'mac-search':
        state.macSearch = value;
        state.listPage.arp = 1;
        render({ preserveFocus: true, patch: true });
        break;
      case 'port-search':
        state.portSearch = value;
        /* 筛选后条数变少，留在第 N 页会被窗口收敛到一个看不明白的位置。 */
        state.probePage.ports = 1;
        render({ preserveFocus: true, patch: true });
        break;
      case 'capture-filter':
        state.captureFilter = value;
        refreshCaptureRowsOnly();
        break;
      case 'capture-bpf':
        state.captureBpf = value;
        break;
      case 'send-payload':
        state.sendPayload = value;
        scheduleSendPreview();
        break;
      case 'send-field': {
        const template = el.dataset.template || state.sendTemplate;
        const field = el.dataset.field;
        if (!field) break;
        /* MAC 输入统一大写；粘贴或输满 12 位十六进制后立即格式化，
           例如 6C1FF764339F → 6C-1F-F7-64-33-9F。 */
        if ((field === 'srcMac' || field === 'dstMac') && typeof value === 'string') {
          value = value.toUpperCase();
          if (FRAME && FRAME.normalizeMac) {
            const mac = FRAME.normalizeMac(value);
            if (mac) value = mac;
          }
          if (el.value !== value) el.value = value;
        }
        if (!state.sendFields[template]) state.sendFields[template] = {};
        state.sendFields[template][field] = el.type === 'checkbox' ? el.checked : value;
        if (el.type === 'checkbox') { refreshSendPreview(); }
        else scheduleSendPreview();
        break;
      }
      case 'send-flag': {
        const template = el.dataset.template || state.sendTemplate;
        if (!state.sendFields[template]) state.sendFields[template] = {};
        const current = [].concat(state.sendFields[template].tcpFlags || fieldsOfForSend(template, 'tcpFlags'));
        const flag = el.dataset.flag;
        const next = el.checked ? current.concat([flag]) : current.filter(f => f !== flag);
        state.sendFields[template].tcpFlags = next;
        refreshSendPreview();
        break;
      }
      case 'svc-field': {
        const svc = selectedService();
        if (!svc || !el.dataset.field) break;
        setServiceDraftField(el.dataset.field, el.type === 'checkbox' ? el.checked : value);
        break;
      }
      case 'ftp-user': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        setFtpUserField(index, el.dataset.ufield || 'name', value);
        break;
      }
      case 'ftp-right': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        setFtpUserRight(index, el.dataset.right, el.checked);
        break;
      }
      case 'share-user': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        setShareUserField(index, el.dataset.ufield || 'name', value);
        break;
      }
      case 'share-right': {
        const index = Number(el.dataset.index);
        if (!Number.isFinite(index)) break;
        setShareUserRight(index, el.dataset.right, el.checked);
        break;
      }
      case 'share-guest-right': {
        setShareGuestRight(el.dataset.right, el.checked);
        break;
      }
      case 'svc-send-payload': {
        const id = el.dataset.id || state.selectedService;
        if (!state.serviceSend[id]) state.serviceSend[id] = { payload: '', mode: 'TEXT' };
        state.serviceSend[id].payload = value;
        break;
      }
      case 'svc-send-mode': {
        const id = el.dataset.id || state.selectedService;
        if (!state.serviceSend[id]) state.serviceSend[id] = { payload: '', mode: 'TEXT' };
        state.serviceSend[id].mode = value;
        break;
      }
      case 'bind-ip': state.bindIp = value; break;
      case 'bind-mask': state.bindMask = value; break;
      case 'bind-start': state.bindStart = value; updateBindRangeNote(); break;
      case 'bind-end': state.bindEnd = value; updateBindRangeNote(); break;
      case 'bind-step': state.bindStep = value; updateBindRangeNote(); break;
      case 'bind-primary-ip': state.bindPrimaryIp = value; break;
      case 'bind-primary-mask': state.bindPrimaryMask = value; break;
      case 'bind-v6-ip': state.bindV6Ip = value; break;
      case 'bind-v6-prefix': state.bindV6Prefix = value; break;
      case 'bind-draft-ip': {
        const index = Number(el.dataset.index);
        if (state.bindDraft[index]) state.bindDraft[index].ip = value;
        updateBindApplyButton();
        break;
      }
      case 'bind-draft-mask': {
        const index = Number(el.dataset.index);
        if (state.bindDraft[index]) state.bindDraft[index].mask = value;
        break;
      }
      case 'bind-dns-server': {
        const index = Number(el.dataset.index);
        state.bindDnsServers[index] = value;
        break;
      }
      case 'bind-wins-primary': state.bindWinsPrimary = value; break;
      case 'bind-wins-secondary': state.bindWinsSecondary = value; break;
      case 'bind-metric': state.bindMetric = value; break;
      case 'bind-suffix': state.bindSuffix = value; break;
      case 'bind-gateway-ip': state.bindGatewayIp = value; break;
      case 'bind-gateway-metric': state.bindGatewayMetric = value; break;
      case 'bind-gateway6-ip': state.bindGateway6Ip = value; break;
      case 'bind-gateway6-metric': state.bindGateway6Metric = value; break;
      case 'mac-input': state.macInput = value; break;
      case 'remote-host': state.remoteHost = value; break;
      case 'remote-range': state.remoteRange = value; break;
      case 'scan-start': state.scanStart = value; break;
      case 'scan-end': state.scanEnd = value; break;
      case 'ping-target': state.pingTarget = value; break;
      case 'ping-source': state.pingSource = value; break;
      case 'ping-count': state.pingCount = value; break;
      case 'ping-size': state.pingSize = value; break;
      case 'ping-timeout': state.pingTimeout = value; break;
      case 'ping-interval': state.pingInterval = value; break;
      case 'tcping-target': state.tcpingTarget = value; persistTcpingConfigSoon(); break;
      case 'tcping-port': state.tcpingPort = value; persistTcpingConfigSoon(); break;
      case 'tcping-source': state.tcpingSource = value; persistTcpingConfigSoon(); break;
      case 'tcping-count': state.tcpingCount = value; persistTcpingConfigSoon(); break;
      case 'tcping-timeout': state.tcpingTimeout = value; persistTcpingConfigSoon(); break;
      case 'tcping-interval': state.tcpingInterval = value; persistTcpingConfigSoon(); break;
      case 'batch-targets': state.batchTargets = value; persistBatchConfigSoon(); break;
      case 'batch-source': state.batchSource = value; persistBatchConfigSoon(); break;
      case 'batch-count': state.batchCount = value; persistBatchConfigSoon(); break;
      case 'batch-size': state.batchSize = value; persistBatchConfigSoon(); break;
      case 'batch-timeout': state.batchTimeout = value; persistBatchConfigSoon(); break;
      case 'batch-interval': state.batchInterval = value; persistBatchConfigSoon(); break;
      case 'batch-workers': state.batchWorkers = value; persistBatchConfigSoon(); break;
      case 'send-count': state.sendCount = value; updateSendHint(el); scheduleSendPreview(); break;
      case 'send-interval': state.sendInterval = value; updateSendHint(el); break;
      case 'send-variation-item-step':
      case 'send-variation-item-every': {
        const field = el.dataset.field;
        if (!field) break;
        if (!state.sendVariation) state.sendVariation = { enabled: false, items: {} };
        if (!state.sendVariation.items) state.sendVariation.items = {};
        const item = state.sendVariation.items[field];
        if (!item) break;
        if (role === 'send-variation-item-step') item.step = value;
        else item.every = value;
        break;
      }
      case 'setting-capture-dir': state.settings.captureDir = value; break;
      case 'calc-subnet-ip': state.calcSubnetIp = value; render({ preserveFocus: true }); break;
      case 'calc-subnet-mask': state.calcSubnetMask = value; render({ preserveFocus: true }); break;
      case 'calc-wild-ip': state.calcWildIp = value; render({ preserveFocus: true }); break;
      case 'calc-wild-mask': state.calcWildMask = value; render({ preserveFocus: true }); break;
      case 'calc-decimal-ip': state.calcDecimalIp = value; render({ preserveFocus: true }); break;
      case 'calc-decimal-number': state.calcDecimalNumber = value; render({ preserveFocus: true }); break;
      case 'speedtest-host':
      case 'speedtest-port':
      case 'speedtest-duration':
      case 'speedtest-tcpblock':
      case 'speedtest-udpblock':
      case 'speedtest-omit':
      case 'speedtest-maxsessions': {
        const patch = speedtestFieldPatch(role, value);
        if (patch) speedtestPatchConfig(patch);
        break;
      }
      case 'speedtest-parallel':
        /* 滑块位置与“每窗口字节”说明都要跟着变，但只在拖动时更新说明文字，避免每次 input 都重建曲线。 */
        speedtestPatchConfig({ parallel: Number(value) || 1 });
        speedtestRefreshConfigHints();
        render({ preserveFocus: true, patch: true });
        break;
      case 'speedtest-bitrate':
        speedtestPatchConfig({ bitrate: Number(value) || 0 });
        speedtestRefreshConfigHints();
        render({ preserveFocus: true, patch: true });
        break;
      default: break;
    }
  }

  function fieldsOfForSend(template, key) {
    const fields = Pages._sendFieldsOf(state, template);
    return Array.isArray(fields[key]) ? fields[key] : [];
  }

  function handleChange(e) {
    const el = e.target;
    if (el.hasAttribute && el.hasAttribute('data-lanim-contact-check')) {
      /* 勾选状态只有一份真相：state.lanimSelection，由行上的 click 负责切换。
         浏览器在 change 之前已经把 el.checked 自己翻过一次，这里若再切一次就会和 click
         互相抵消——真实鼠标点下去“已选 N”跟着变、勾选框却弹回去（或反过来）。
         所以 change 只做一件事：把 DOM 拉回 state，让勾选框始终等于真实选择。 */
      const key = String(el.value || '');
      if (!key) return;
      const picked = Array.isArray(state.lanimSelection) ? state.lanimSelection.slice() : [];
      el.checked = picked.indexOf(key) !== -1;
      return;
    }
    if (el.hasAttribute && el.hasAttribute('data-lanim-batch-target')) {
      state.lanimBatchTargets = Array.from(document.querySelectorAll('[data-lanim-batch-target]:checked')).map(item => item.value);
      return;
    }
    if (el.hasAttribute && el.hasAttribute('data-lanim-clipboard-enabled')) {
      callReal('lanim.setClipboardEnabled', { enabled: !!el.checked }, { errorTitle: '剪贴板设置失败' }).then(result => {
        if (!result.ok) el.checked = !el.checked;
        else toast(el.checked ? '已启用剪贴板接收' : '已关闭剪贴板接收', el.checked ? '新内容仍需逐条确认' : '待确认队列已清空', el.checked ? 'ok' : 'warn');
        refreshLanimState();
      });
      return;
    }
    if (el.dataset && el.dataset.action === 'toggle-mapping') {
      const id = String(el.dataset.id);
      const m = state.mappings.find(x => String(x.id) === id);
      if (!m) return;
      if (isReal) {
        const enabled = !!el.checked;
        callReal('mapping.toggle', { id, enabled }, { silent: true, errorTitle: enabled ? '启用映射失败' : '停用映射失败' }).then(result => {
          if (!result.ok) { el.checked = !enabled; render(); return; }
          toast(enabled ? '映射已启用' : '映射已停用', m.name, enabled ? 'ok' : 'warn');
          refreshReal();
        });
        return;
      }
      m.enabled = el.checked;
      toast(m.enabled ? '映射已启用' : '映射已停用', m.name, m.enabled ? 'ok' : 'warn');
      render();
      return;
    }
    const role = el.dataset ? el.dataset.role : null;
    if (!role) return;
    switch (role) {
      case 'lanim-avatar-file': {
        const file = el.files && el.files[0];
        readLanimAvatarFile(file, String(el.dataset.ip || ''));
        el.value = '';
        break;
      }
      case 'share-logo-file': {
        const file = el.files && el.files[0];
        readShareLogoFile(file);
        el.value = '';
        break;
      }
      case 'batchping-csv-file': {
        const file = el.files && el.files[0];
        if (file) importBatchCsv(file);
        break;
      }
      case 'probe-page-size':
        setProbePageSize(el.value);
        break;
      case 'ports-page-size': {
        const next = PORTSW.pageSize(el.value);
        state.portsPageSize = next;
        state.probePage.ports = 1;
        writeStore('ipop-ports-page-size', String(next));
        render();
        break;
      }
      case 'list-page-size': {
        const key = String(el.dataset.key || '');
        if (!key) break;
        const fallback = Number(el.dataset.default) || 25;
        const next = Pages._listPageSize(el.value, fallback);
        state.settings.listPageSize = state.settings.listPageSize || {};
        state.settings.listPageSize[key] = next;
        state.listPage[key] = 1;
        writeStore('ipop-list-page-size', JSON.stringify(state.settings.listPageSize));
        render();
        break;
      }
      case 'ping-unlimited':
        state.pingUnlimited = !!el.checked;
        render({ preserveFocus: true });
        break;
      case 'speedtest-compare': {
        const st = speedtestScope();
        if (!Array.isArray(st.compareIds)) st.compareIds = [];
        const id = String(el.dataset.id || '');
        st.compareIds = st.compareIds.filter(x => x !== id);
        if (el.checked) {
          if (st.compareIds.length >= 2) {
            el.checked = false;
            toast('最多选择 2 条', 'A/B 对比只接受两条同协议、同模式、同目标的记录。', 'warn');
            break;
          }
          st.compareIds.push(id);
        }
        render({ preserveFocus: true });
        break;
      }
      case 'batch-unlimited':
        state.batchUnlimited = !!el.checked;
        persistBatchConfigSoon();
        render({ preserveFocus: true });
        break;
      case 'tcping-unlimited':
        state.tcpingUnlimited = !!el.checked;
        persistTcpingConfigSoon();
        render({ preserveFocus: true });
        break;
      case 'quick-action-pick': refreshQuickActionPicker(); break;
      /* 中文输入法组词期间 input 会被 isComposing 挡掉，失焦提交的 change 必须补一次，
         否则测速参数只停在输入框里，点开始时读到的还是旧配置。 */
      case 'speedtest-host':
      case 'speedtest-port':
      case 'speedtest-duration':
      case 'speedtest-bitrate':
      case 'speedtest-udppps':
      case 'speedtest-udpburst':
      case 'speedtest-udpwindow':
      case 'speedtest-tcpblock':
      case 'speedtest-udpblock':
      case 'speedtest-omit':
      case 'speedtest-maxsessions': {
        const patch = speedtestFieldPatch(role, el.value);
        if (patch) speedtestPatchConfig(patch, { immediate: true });
        break;
      }
      case 'session-type':
        updateSessionTypeFields(el.value);
        break;
      case 'session-com-port':
        syncComDescription();
        break;
      case 'bind-adapter': {
        state.bindAdapter = el.value;
        syncBindFieldsFromAdapter();
        syncBindConfigFromAdapter(true);
        render();
        break;
      }
      case 'speedtest-bind': {
        const st = state.speedtest || {};
        const running = Boolean(st.server && st.server.running);
        speedtestPatchConfig({ bind: el.value }, { immediate: true });
        /* 监听地址只在绑定 socket 那一刻生效，运行中的服务端不能背地里换地址重开，
           那样会把已连接的客户端踢掉，所以只保存配置并如实告诉用户何时生效。 */
        if (running) toast('监听地址已更新', '当前服务端仍在旧地址上监听，停止后重新开始生效', 'warn');
        render({ preserveFocus: true, patch: true });
        break;
      }
      case 'svc-bind-select': {
        const svc = selectedService();
        if (!svc) break;
        if (!state.serviceBindMode) state.serviceBindMode = {};
        const draft = serviceDraftFor(svc.id);
        const current = String(Object.prototype.hasOwnProperty.call(draft, 'bind')
          ? draft.bind
          : (svc.config && svc.config.bind != null ? svc.config.bind : '0.0.0.0')).trim();
        if (el.value === 'manual') {
          state.serviceBindMode[svc.id] = 'manual';
          if (!current || current === '0.0.0.0' || current === '::' || serviceBindChoices().indexOf(current) >= 0) draft.bind = '';
        } else {
          delete state.serviceBindMode[svc.id];
          draft.bind = el.value === 'all'
            ? ((state.settings || {}).ipStack === 'v6' ? '::' : '0.0.0.0')
            : el.value;
        }
        refreshServiceDirty();
        render({ preserveFocus: true });
        refreshServiceConfigModal();
        if (el.value === 'manual') {
          const input = document.querySelector('[data-role="svc-field"][data-field="bind"]');
          if (input) { input.focus(); input.select(); }
        }
        break;
      }
      case 'svc-field':
      case 'ftp-user':
      case 'share-user':
      case 'ftp-right':
      case 'share-right':
      case 'share-guest-right':
      case 'send-field':
      case 'send-flag':
        handleInput(e);
        break;
      case 'send-adapter':
        if (el.value !== state.sendAdapter) {
          /* 源 MAC / 源 IP 是随网卡派生的字段：换卡后必须丢掉旧卡的覆盖值，
             否则界面和实际发出的帧仍带着上一块网卡的地址。 */
          clearSendSourceOverrides();
          state.sendAdapter = el.value;
        }
        /* 只重画预览不会更新表单里的源地址和“当前网卡”卡片，用户会以为
           换卡没生效；整页重绘让三处显示保持一致。 */
        render({ preserveFocus: true });
        break;
      case 'send-payload-mode':
        state.sendPayloadMode = el.value;
        render({ preserveFocus: true });
        refreshSendPreview();
        break;
      case 'send-log':
        state.sendLog = el.checked;
        break;
      case 'send-variation-item': {
        const field = el.dataset.field;
        if (!field) break;
        if (!state.sendVariation) state.sendVariation = { enabled: false, items: {} };
        if (!state.sendVariation.items) state.sendVariation.items = {};
        if (el.checked) {
          if (!state.sendVariation.items[field]) state.sendVariation.items[field] = { mode: 'inc', step: '1', every: '1' };
        } else {
          delete state.sendVariation.items[field];
        }
        state.sendVariation.enabled = Object.keys(state.sendVariation.items).length > 0;
        render({ preserveFocus: true });
        break;
      }
      case 'send-variation-item-mode': {
        const field = el.dataset.field;
        if (!field) break;
        if (!state.sendVariation) state.sendVariation = { enabled: false, items: {} };
        if (!state.sendVariation.items) state.sendVariation.items = {};
        const item = state.sendVariation.items[field];
        if (item) item.mode = el.value === 'dec' ? 'dec' : 'inc';
        break;
      }
      case 'svc-send-mode':
        handleInput(e);
        break;
      case 'settings-adapter': {
        const previous = state.settings.defaultAdapter;
        state.settings.defaultAdapter = el.value;
        if (isReal) {
          saveSettingPatch('defaultAdapter', el.value, previous, {
            errorTitle: '默认网卡保存失败',
            onSuccess: () => toast('默认网卡已设置', adapterLabel(activeAdapter(el.value)), 'ok')
          });
        } else { render({ preserveFocus: true }); toast('默认网卡已设置', adapterLabel(activeAdapter(el.value)), 'ok'); }
        break;
      }
      case 'setting-close-tray':
      case 'setting-launch-login': {
        const key = role === 'setting-close-tray' ? 'closeToTray' : 'launchAtLogin';
        const previous = state.settings[key];
        state.settings[key] = el.checked;
        if (isReal) {
          const label = key === 'launchAtLogin'
            ? (el.checked ? '已写入开机启动' : '已取消开机启动')
            : (el.checked ? '关闭窗口将最小化到托盘' : '关闭窗口将直接退出');
          saveSettingPatch(key, el.checked, previous, {
            errorTitle: '设置保存失败',
            onSuccess: () => toast(label, '设置保存在本机数据目录。', 'ok')
          });
        } else {
          toast('演示模式', '浏览器预览不能修改系统启动项。', 'warn');
        }
        break;
      }
      case 'setting-capture-dir': {
        const previous = state.settings.captureDir;
        state.settings.captureDir = el.value;
        if (isReal && el.value) saveSettingPatch('captureDir', el.value, previous, { errorTitle: '抓包目录无效' });
        break;
      }
      case 'setting-reduce-motion':
        state.reduceMotion = el.checked;
        writeStore('ipop-reduce-motion', el.checked ? '1' : '0');
        document.documentElement.classList.toggle('reduce-motion', el.checked);
        toast(el.checked ? '动画已减少' : '动画已恢复', '实时数据仍会正常刷新。', 'ok');
        break;
      case 'setting-nav-collapsed': {
        state.navCollapsed = el.checked;
        shell.classList.toggle('nav-collapsed', el.checked);
        writeStore('ipop-nav', el.checked ? '1' : '0');
        renderNav();
        break;
      }
      case 'binding-all': state.bindingShowAll = el.checked; render({ preserveFocus: true }); break;
      case 'bind-netbios': state.bindNetbios = el.value; break;
      case 'route-filter': state.routeFilter = el.value; state.listPage.routes = 1; render({ preserveFocus: true }); break;
      case 'route-family': state.routeFamily = el.value; state.listPage.routes = 1; render({ preserveFocus: true }); break;
      case 'mac-adapter':
        state.macAdapter = el.value;
        state.macInput = '';
        syncScanFieldsFromAdapter();
        render({ preserveFocus: true });
        break;
      case 'scan-strategy':
        state.scanStrategy = ['arp-icmp', 'arp', 'icmp'].includes(el.value) ? el.value : 'arp-icmp';
        break;
      case 'mac-immediate': state.macImmediate = el.checked; break;
      case 'bind-reboot': state.bindReboot = el.checked; break;
      case 'bind-keep': state.bindKeep = el.checked; break;
      case 'port-proto': state.portProto = el.value; state.probePage.ports = 1; render({ preserveFocus: true }); break;
      case 'overview-adapter': {
        const value = el.value;
        state.throughputAdapter = value === 'all' || adapterList().some(a => a.id === value) ? value : 'all';
        render({ preserveFocus: true });
        break;
      }
      case 'calc-subnet-prefix': {
        const prefix = Math.max(0, Math.min(32, Number(el.value) || 0));
        state.calcSubnetMask = Pages._calc.ipText(Pages._calc.maskFromPrefix(prefix));
        render({ preserveFocus: true });
        break;
      }
      case 'traffic-adapter': state.trafficAdapter = el.value; render({ preserveFocus: true }); break;
      case 'capture-iface': state.captureIface = el.value; render({ preserveFocus: true }); break;
      case 'route-search': break;
      default: break;
    }
  }

  /* 实时绘制要在按住鼠标时让路（见 scheduleRealRender）。 */
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    livePointerHeld = true;
    livePointerHeldAt = Date.now();
  }, true);
  document.addEventListener('pointerup', releaseLiveRenderHold, true);
  document.addEventListener('pointercancel', releaseLiveRenderHold, true);
  window.addEventListener('blur', releaseLiveRenderHold);

  document.addEventListener('click', e => {
    if (contextMenuEl && !e.target.closest('.context-menu')) closeContextMenu();
    if (sourceMenuEl && !e.target.closest('.source-menu') && !e.target.closest('[data-action="source-menu"]')) closeSourceMenu();
    const navTarget = e.target.closest('[data-nav]');
    if (navTarget) {
      e.preventDefault();
      navigate(navTarget.dataset.nav);
      return;
    }
    /* 点输入框本身也展开候选，行为与系统下拉框一致；已有菜单时保持不动。 */
    const sourceInput = e.target.closest('[data-source-wrap] input[data-role]');
    if (sourceInput && !sourceMenuEl) {
      const wrap = sourceInput.closest('.source-wrap');
      openSourceMenu(wrap && wrap.querySelector('.source-caret'));
    }
    const opsRow = e.target.closest('[data-role="ops-session-row"]');
    if (opsRow && !e.target.closest('[data-action]')) {
      openOpsSession(String(opsRow.dataset.id || ''));
      return;
    }
    const actionTarget = e.target.closest('[data-action]');
    if (actionTarget) {
      if (actionTarget.tagName === 'INPUT') return;
      /* 事件源本身是表单控件时不能 preventDefault：Blink 在 click 被取消的那一刻
         会把勾选框的 checkedness 回滚成按下之前，而我们的补丁渲染又按 state 写属性，
         两边打架的结果就是「已选 1 / 1」而勾选框看着没勾上。 */
      const nativeControl = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement;
      if (!nativeControl) e.preventDefault();
      handleAction(actionTarget.dataset.action, actionTarget, e);
      return;
    }
    if (e.target.classList.contains('palette-overlay')) { closePalette(); return; }
    if (e.target.classList.contains('drawer-overlay')) { closeDrawer(); return; }
    if (e.target.classList.contains('overlay')) { closeModal(); return; }
    if (e.target.closest('#term-screen') && !window.getSelection().toString()) focusTermScreen();
  });

  document.addEventListener('contextmenu', e => {
    if (e.target instanceof Element) {
      if (e.target.closest('.context-menu')) {
        e.preventDefault();
        return;
      }
      if (openLanimContactContextMenu(e)) return;
      if (e.target.closest('.saved-item, .session-item, .term-tab')) {
        openTerminalContextMenu(e);
        return;
      }
    }
    closeContextMenu();
  });
  document.addEventListener('scroll', e => {
    /* 菜单自身滚动（地址很多时）不应该关闭自己。 */
    if (sourceMenuEl && e.target instanceof Node && sourceMenuEl.contains(e.target)) return;
    closeSourceMenu();
    closeContextMenu();
    hideChartTip();
  }, true);
  window.addEventListener('resize', () => { closeSourceMenu(); closeContextMenu(); hideChartTip(); });
  window.addEventListener('blur', () => { closeSourceMenu(); closeContextMenu(); hideChartTip(); hideLanimNavTip(); });
  document.addEventListener('pointermove', e => {
    if (!(e.target instanceof Element)) return;
    const wrap = e.target.closest('.chart-wrap');
    if (!wrap) { if (chartTipWrap) hideChartTip(); return; }
    updateChartTip(wrap, e);
  });
  document.addEventListener('pointerout', e => {
    if (!(e.target instanceof Element)) return;
    const wrap = e.target.closest('.chart-wrap');
    if (!wrap || wrap !== chartTipWrap) return;
    if (e.relatedTarget instanceof Element && wrap.contains(e.relatedTarget)) return;
    hideChartTip();
  });

  document.addEventListener('input', handleInput);
  document.addEventListener('change', handleChange);

  /* The terminal pane and the command input share one draft; keep the on-screen
     prompt visible only while the pane itself owns the focus. */
  document.addEventListener('focusin', e => {
    if (state.page === 'terminal' && (e.target.id === 'term-screen' || e.target.id === 'term-input')) updateTerminalLive();
  });
  document.addEventListener('focusout', e => {
    if (state.page === 'terminal' && (e.target.id === 'term-screen' || e.target.id === 'term-input')) {
      setTimeout(updateTerminalLive, 0);
    }
  });
  document.addEventListener('paste', e => {
    if (state.page === 'lanim') {
      const input = e.target && e.target.closest && e.target.closest('[data-lanim-input]');
      if (!input) return;
      const files = lanimFileList(e.clipboardData);
      if (!files.length) return;
      /* 剪贴板里是图片/文件时不能把文件名当文本塞进输入框，直接按类型发送。 */
      e.preventDefault();
      if (state.lanimSelected) sendLanimFiles(state.lanimSelected, files);
      return;
    }
    if (state.page !== 'terminal') return;
    const screen = document.getElementById('term-screen');
    if (!screen || document.activeElement !== screen) return;
    const text = e.clipboardData && e.clipboardData.getData('text');
    if (!text) return;
    e.preventDefault();
    const clean = String(text).replace(/\r/g, '').replace(/\n+/g, ' ').trim();
    if (clean) setTermDraft(String(state.termDraft || '') + clean);
  });

  document.addEventListener('dragover', e => {
    if (state.page !== 'lanim') return;
    const zone = e.target && e.target.closest && e.target.closest('[data-lanim-chat]');
    if (!zone) return;
    if (!lanimDragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    zone.classList.add('lanim-drop-active');
  });

  document.addEventListener('dragleave', e => {
    const zone = e.target && e.target.closest && e.target.closest('[data-lanim-chat]');
    if (!zone) return;
    if (e.relatedTarget && zone.contains(e.relatedTarget)) return;
    zone.classList.remove('lanim-drop-active');
  });

  document.addEventListener('drop', e => {
    const zone = e.target && e.target.closest && e.target.closest('[data-lanim-chat]');
    if (!zone) {
      /* 任何页面落下文件都要拦住 Electron 的 file:// 默认导航，但保留文本拖放的默认行为。 */
      if (lanimDragHasFiles(e.dataTransfer)) e.preventDefault();
      return;
    }
    zone.classList.remove('lanim-drop-active');
    const files = lanimFileList(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    if (state.lanimSelected) sendLanimFiles(state.lanimSelected, files);
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && sourceMenuEl) {
      e.preventDefault();
      e.stopPropagation();
      const anchor = sourceMenuAnchor;
      closeSourceMenu();
      if (anchor) anchor.focus();
      return;
    }
    if (e.key === 'Escape' && contextMenuEl) {
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
      return;
    }
    if (e.target && e.target.matches && e.target.matches('[data-lanim-input]') &&
        e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      /* 输入法组词时的 Enter 是“确认候选”，不能把未上屏的拼音当成消息发出去。 */
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const toIP = state.lanimSelectedGroup ? '' : state.lanimSelected;
      const groupId = state.lanimSelectedGroup || '';
      const key = groupId ? 'group:' + groupId : toIP;
      if (!key) return;
      const content = e.target.value.trim();
      if (!content) return;
      submitLanimText(key, content, e.target.value, e.target, () => groupId
        ? sendLanimGroupMessage(groupId, content, 'text')
        : sendLanimMessage(toIP, content, 'text'));
      return;
    }
    if (state.page === 'terminal' && !document.querySelector('.overlay, .drawer-overlay, .palette-overlay') &&
        handleTerminalScreenKey(e)) {
      return;
    }
    if (e.target && e.target.id === 'term-input') {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'c' && !window.getSelection().toString()) {
        const session = currentSession();
        if (session && session.status === 'connected') {
          e.preventDefault();
          if (isReal) callReal('terminal.write', { id: session.id, data: '\u0003' }, { errorTitle: '中断信号发送失败' });
          state.termDraft = '';
          e.target.value = '';
          updateTerminalLive();
        }
        return;
      }
      if (e.key === 'Enter') {
        /* 终端输入同样要避开输入法组词的 Enter。 */
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        const value = e.target.value;
        e.target.value = '';
        state.termDraft = '';
        updateTerminalLive();
        runTerminalCommand(value);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (termHistoryIndex > 0) {
          termHistoryIndex--;
          e.target.value = termHistory[termHistoryIndex] || '';
          state.termDraft = e.target.value;
          updateTerminalLive();
          const v = e.target.value; e.target.setSelectionRange(v.length, v.length);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (termHistoryIndex < termHistory.length - 1) {
          termHistoryIndex++;
          e.target.value = termHistory[termHistoryIndex] || '';
        } else {
          termHistoryIndex = termHistory.length;
          e.target.value = '';
        }
        state.termDraft = e.target.value;
        updateTerminalLive();
        return;
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        const s = currentSession();
        if (s) s.lines = [{ c: 't-prompt', t: s.prompt }];
        state.focusTerminal = true;
        render();
        return;
      }
      return;
    }

    /* Typing while the terminal pane has focus (and no command input focus)
       should go straight to the session, like a native terminal. */
    if (state.page === 'terminal' && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const target = e.target;
      const tag = target && target.tagName ? target.tagName : '';
      const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable);
      /* 焦点在按钮/链接上时，空格和回车属于键盘激活，不能被“打字即发送”抢走。 */
      const activatable = Boolean(target && target.closest && target.closest('button,a,[role="menuitem"]'));
      if (!editable && !activatable && !document.querySelector('.overlay, .drawer-overlay, .palette-overlay')) {
        const input = document.getElementById('term-input');
        if (input) {
          e.preventDefault();
          input.value += e.key;
          state.termDraft = input.value;
          focusTermInput();
          updateTerminalLive();
          return;
        }
      }
    }

    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && state.page === 'terminal' && /^[1-9]$/.test(e.key) &&
        !document.querySelector('.overlay, .drawer-overlay, .palette-overlay')) {
      const quick = (state.quickCommands || []).find(q => String(q.key) === e.key);
      if (quick) {
        e.preventDefault();
        runTerminalCommand(quick.label, !!quick.all);
        return;
      }
    }
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (paletteOpen) closePalette();
      else openPalette();
      return;
    }
    if (e.key === 'Escape') {
      if (paletteOpen) { closePalette(); return; }
      if (modalRoot.querySelector('.drawer')) { closeDrawer(); return; }
      if (modalRoot.firstElementChild) { closeModal(); return; }
      return;
    }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      if (window.innerWidth <= 900) shell.classList.toggle('nav-open');
      else {
        const collapsed = shell.classList.toggle('nav-collapsed');
        state.navCollapsed = collapsed;
        writeStore('ipop-nav', collapsed ? '1' : '0');
      }
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      toggleTheme();
      return;
    }
    if (mod && e.key.toLowerCase() === 't') {
      e.preventDefault();
      openNewSessionModal();
      return;
    }
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!isReal) { toast('演示模式', '浏览器预览不写入磁盘，Ctrl+S 不会保存任何内容。', 'warn'); return; }
      if (state.page === 'settings') { saveSettings(); return; }
      toast('无需手动保存', '绑定、路由、服务等配置在点击应用时立即写入本机；只有设置页需要单独保存。', 'info');
      return;
    }
    if (e.key === 'F8') {
      e.preventDefault();
      setCapture(!state.capture);
      return;
    }
    if (e.key === 'F5') {
      e.preventDefault();
      refreshCurrent();
      return;
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    /* 后台期间只积累状态不重绘；回到前台补一次轻量同步。 */
    if (state.page === 'lanim') {
      clearLanimNotify();
      if (isReal && state.lanimSelected) refreshLanimMessages(state.lanimSelected, true);
    }
    if (isReal) render({ preserveFocus: true, patch: true, live: true });
  });
  window.addEventListener('focus', () => {
    if (state.page === 'lanim' && !document.hidden) {
      clearLanimNotify();
      if (isReal && state.lanimSelected) refreshLanimMessages(state.lanimSelected, true);
    }
  });

  window.addEventListener('hashchange', () => {
    const page = parseHash();
    closeModal();
    closeDrawer();
    closePalette();
    state.page = page;
    if (page === 'terminal') state.focusTerminal = true;
    if (page === 'lanim') {
      const alert = lanimNotifyItems()[0];
      if (alert) applyLanimAlertTarget(alert);
    }
    render({ resetScroll: true });
    if (page === 'lanim') {
      clearLanimNotify();
      refreshLanimState();
      if (state.lanimSelectedGroup) refreshLanimGroupMessages(state.lanimSelectedGroup, true, true);
      else if (state.lanimSelected) refreshLanimMessages(state.lanimSelected, true);
    }
    /* 测速页一进来先取一次引擎状态：曲线是事件推来的，迟到的首轮 tick 会让界面空白几秒。 */
    if (page === 'speedtest' && isReal) { refreshSpeedtestState(); refreshSpeedtestHistory(); }
  });

  /* ---------------- Desktop shell ---------------- */

  const desktopBridge = window.ipopDesktop && window.ipopDesktop.isDesktop ? window.ipopDesktop : null;
  let desktopInfo = null;

  function updateDesktopInfo() {
    if (!desktopInfo) return;
    const el = document.getElementById('about-runtime');
    if (!el) return;
    const platform = desktopInfo.platform === 'win32' ? 'Windows x64' : desktopInfo.platform;
    const text = 'Electron ' + desktopInfo.electron + ' · ' + platform;
    if (el.textContent !== text) el.textContent = text;
  }

  function syncMaximized(value) {
    const maximized = !!value;
    document.documentElement.classList.toggle('is-maximized', maximized);
    const button = document.querySelector('[data-action="win-max"]');
    if (button) {
      const label = maximized ? '还原' : '最大化';
      button.title = label;
      button.setAttribute('aria-label', label);
    }
  }

  if (desktopBridge) {
    document.documentElement.classList.add('desktop-app');
    document.documentElement.dataset.shell = 'electron';
    if (typeof desktopBridge.isMaximized === 'function') {
      desktopBridge.isMaximized().then(syncMaximized).catch(() => {});
    }
    if (typeof desktopBridge.onMaximized === 'function') desktopBridge.onMaximized(syncMaximized);
    if (typeof desktopBridge.onLanimTrayAlert === 'function') desktopBridge.onLanimTrayAlert(routeLanimTrayAlert);
    if (typeof desktopBridge.getInfo === 'function') {
      desktopBridge.getInfo().then(info => {
        desktopInfo = info;
        updateDesktopInfo();
      }).catch(() => {});
    }
  }

  /* ---------------- LAN IM helpers ---------------- */

  /* ---------------------------------------------------- 带宽测速 */

  function speedtestScope() {
    if (!state.speedtest) state.speedtest = {};
    return state.speedtest;
  }

  function applySpeedtestState(data) {
    const st = speedtestScope();
    const input = data || {};
    if (input.config) st.config = input.config;
    if (input.server) st.server = Object.assign({}, st.server, input.server);
    if (input.client) st.client = input.client;
    if (input.lastReport !== undefined) st.lastReport = input.lastReport;
    speedtestDropStalePeer();
    if (state.page === 'speedtest') scheduleRealRender(['speedtest']);
  }

  function speedtestDropStalePeer() {
    const st = state.speedtest || {};
    const peers = st.server && Array.isArray(st.server.peers) ? st.server.peers : [];
    if (!st.selectedPeer) return;
    if (!peers.some(p => p && p.id === st.selectedPeer)) st.selectedPeer = '';
  }

  function applySpeedtestTick(tick) {
    const st = speedtestScope();
    const rest = Object.assign({}, tick);
    delete rest.role;
    if (tick.role === 'server') {
      st.server = Object.assign({}, st.server || { running: true }, rest);
      speedtestDropStalePeer();
    } else if (tick.role === 'client') {
      st.client = Object.assign({ running: true }, st.client || {}, rest, { running: true });
    }
    if (state.page === 'speedtest') scheduleRealRender(['speedtest']);
  }

  function applySpeedtestDone(report) {
    const st = speedtestScope();
    st.lastReport = report || null;
    st.client = { running: false };
    st.startError = (report && report.error) ? String(report.error) : '';
    refreshSpeedtestHistory();
    const send = (report && report.client) || {};
    const recv = (report && report.server) || {};
    const reverse = report && report.reverse === true;
    const sender = reverse ? recv : send;
    const receiver = reverse ? send : recv;
    const receiverAvailable = !!report && (report.receiverStatsAvailable != null
      ? report.receiverStatsAvailable === true
      : report.role === 'server' ? !reverse && !!recv : (reverse ? true : !!recv));
    const avg = report && !report.error && receiverAvailable
      ? Number(report.measuredAvgMbps != null && reverse
        ? report.measuredAvgMbps : (receiver.avgMbps != null ? receiver.avgMbps : receiver.mbps)) || 0
      : null;
    const displayAvg = avg == null ? Number(sender.avgMbps != null ? sender.avgMbps : sender.mbps) || 0 : avg;
    const peak = Number((receiverAvailable ? receiver : sender).peakMbps || 0);
    const receivedBytes = report && !report.error && receiverAvailable
      ? Number(report.receivedBytes != null ? report.receivedBytes : receiver.bytes) || 0
      : null;
    const rtt = report && report.rtt
      ? ((report.role === 'server' ? report.rtt.server : report.rtt.client) || report.rtt.client || report.rtt.server)
      : null;
    if (report && report.error) {
      toast('测速未完成', report.error, 'danger');
    } else if (report) {
      toast('测速完成',
        String(report.protocol || 'tcp').toUpperCase() + ' · ' + (receiverAvailable ? '接收平均 ' : '发送平均 ') + displayAvg.toFixed(2) + ' Mbps · 峰值 ' +
        peak.toFixed(2) + ' Mbps · 实收 ' + (receivedBytes == null ? '不可用' : formatByteCount(receivedBytes)) +
        (rtt && rtt.samples ? ' · RTT ' + Number(rtt.avg).toFixed(2) + ' ms' : ''),
        receiverAvailable ? 'ok' : 'warn');
    }
    /* 结果弹窗只在测速页自动弹出：在别的页面干活时被打断体验更差，改用提示条引导。 */
    if (report && !report.error && state.page === 'speedtest') openSpeedtestReportModal();
    if (state.page === 'speedtest') scheduleRealRender(['speedtest']);
  }

  function applySpeedtestPeerReport(report) {
    const st = speedtestScope();
    if (report) {
      const peer = String((report.peer && report.peer.key) || report.key || (report.client && report.client.host) || '客户端');
      const avg = Number(report.mbps || (report.server && report.server.avgMbps)) || 0;
      const reverse = report.reverse === true;
      toast('客户端测试结束', peer + ' · 本机' + (reverse ? '发送' : '收到') + '平均 ' + avg.toFixed(2) + ' Mbps' +
        (report.rtt && report.rtt.samples ? ' · 时延 ' + Number(report.rtt.avg).toFixed(2) + ' ms' : ''), 'info');
    }
    callReal('speedtest.getState', {}, { silent: true }).then(result => {
      if (result.ok) applySpeedtestState(result.data);
    });
  }

  async function refreshSpeedtestState() {
    if (!isReal) return;
    const result = await callReal('speedtest.getState', {}, { silent: true, errorTitle: '读取测速状态失败' });
    if (result.ok) applySpeedtestState(result.data);
  }

  async function refreshSpeedtestHistory() {
    if (!isReal) return;
    const result = await callReal('speedtest.getHistory', {}, { silent: true, errorTitle: '读取测速历史失败' });
    if (result.ok && Array.isArray(result.data)) {
      const st = speedtestScope();
      st.history = result.data;
      if (Array.isArray(st.compareIds)) {
        st.compareIds = st.compareIds.filter(id => result.data.some(item => item.id === id)).slice(0, 2);
      }
      if (state.page === 'speedtest') scheduleRealRender(['speedtest']);
    }
  }

  /* 启动时把界面上的参数原样交给引擎：配置落盘有 400ms 去抖，
     只靠持久化配置会出现“刚改完就点开始，生效的是旧值”的竞态。 */
  /* 开始失败时必须把原因留在页面上：引擎是 await 连接结果的，失败后没有 job、
     也没有 done 事件，只弹一条会被划走的 toast 等于什么都没发生。 */
  function speedtestStartError(message) {
    const st = speedtestScope();
    st.startError = String(message || '');
    if (state.page === 'speedtest') scheduleRealRender(['speedtest']);
  }

  /* 本机出接口与 MTU 由渲染层的路由/网卡缓存算出（Pages.speedtestLinkHint），随任务
     交给引擎写进报告与导出文本。拿不到缓存就不带该字段——链路提示是补充信息，
     绝不能因为它算不出来而挡住测速启动。 */
  function speedtestLinkPayload() {
    try {
      const hint = typeof window.NetDeckSpeedtestLinkHint === 'function'
        ? window.NetDeckSpeedtestLinkHint(state) : null;
      if (!hint || !(Number(hint.mtu) > 0)) return null;
      return {
        iface: String(hint.iface || ''), mtu: Number(hint.mtu) || 0, family: Number(hint.family) === 6 ? 6 : 4,
        mss: Number(hint.mss) || 0, udpPayloadMax: Number(hint.udpPayloadMax) || 0, source: String(hint.source || 'none')
      };
    } catch { return null; }
  }

  /* 连点“开始”会并发启动/重启服务，先返回的失败请求不能覆盖后一次成功的结果，
     否则界面会在服务已经监听时仍挂着“端口被占用”的旧错误。 */
  let speedtestStartSeq = 0;
  async function speedtestStart() {
    const seq = ++speedtestStartSeq;
    const cfg = (state.speedtest || {}).config || {};
    speedtestStartError('');
    if (cfg.role === 'client') {
      const host = String(cfg.host || '').trim();
      if (!host) {
        toast('缺少目标地址', '请填写对端 NetDeck 测速服务的 IP 地址后再开始。', 'warn');
        return;
      }
      const result = await callReal('speedtest.startClient', {
        host, port: cfg.port, protocol: cfg.protocol, duration: cfg.duration, parallel: cfg.parallel,
        tcpBlock: cfg.tcpBlock, udpBlock: cfg.udpBlock, mode: cfg.mode, bitrate: cfg.bitrate,
        udpMode: cfg.udpMode, udpPps: cfg.udpPps, udpBurst: cfg.udpBurst,
        udpWindow: cfg.udpWindow, adaptive: cfg.adaptive,
        omit: cfg.omit, reverse: cfg.reverse === true,
        link: speedtestLinkPayload()
      }, { errorTitle: '开始测速失败' });
      if (!result.ok) { if (seq === speedtestStartSeq) speedtestStartError(result.error || '开始测速失败'); return; }
      toast('测速已开始', String(cfg.protocol || 'tcp').toUpperCase() + ' → ' + bracketHost(host) + ':' + cfg.port +
        ' · ' + cfg.parallel + ' 流 · ' + cfg.duration + ' s · ' +
        (cfg.protocol === 'udp' && cfg.udpMode === 'pps'
          ? '目标 ' + cfg.udpPps + ' pps 开环压测'
          : (cfg.mode === 'throttle' ? '限速 ' + cfg.bitrate + ' Mbps' : '极限压测')), 'ok');
      refreshSpeedtestState();
      return;
    }
    const result = await callReal('speedtest.startServer', { port: cfg.port, bind: cfg.bind, link: speedtestLinkPayload() },
      { errorTitle: '启动测速服务失败' });
    if (!result.ok) { if (seq === speedtestStartSeq) speedtestStartError(result.error || '启动测速服务失败'); return; }
    toast('测速服务已启动', '监听 ' + bracketHost(result.data.bind) + ':' + result.data.port + ' · TCP 与 UDP 同端口分别监听', 'ok');
    refreshSpeedtestState();
  }

  async function speedtestStop() {
    const cfg = (state.speedtest || {}).config || {};
    if (cfg.role === 'client') {
      /* 收尾要等对端回统计，结果由 speedtest.done 事件统一提示，这里不再补 toast。 */
      await callReal('speedtest.stopClient', {}, { errorTitle: '停止测试失败' });
    } else {
      const result = await callReal('speedtest.stopServer', {}, { errorTitle: '停止测速服务失败' });
      if (result.ok) toast('测速服务已停止', '本机不再接受新的测速连接，进行中的客户端会被断开。', 'warn');
    }
    refreshSpeedtestState();
  }

  async function speedtestExport(format, id) {
    if (!isReal) { toast('演示模式', '浏览器预览没有可导出的真实测速结果。', 'warn'); return; }
    const fmt = format === 'json' ? 'json' : 'md';
    const result = await callReal('speedtest.exportReport', { format: fmt, id: id || '' }, { silent: true, errorTitle: '导出报告失败' });
    if (!result.ok || (result.data && result.data.cancelled)) return;
    toast('报告已导出', String((result.data && result.data.file) || ''), 'ok');
  }

  /* 配置改动同时更新界面与本机配置文件：端口/绑定在下次启动服务时生效，
     时长、并发、码率在下一次开始测速时生效，所以落盘要快、提示要准。 */
  let speedtestConfigTimer = null;
  let speedtestConfigPending = null;
  function speedtestFieldPatch(role, rawValue) {
    switch (role) {
      case 'speedtest-host': return { host: String(rawValue || '').trim() };
      case 'speedtest-port': return { port: Number(rawValue) || 0 };
      case 'speedtest-duration': return { duration: Number(rawValue) || 0 };
      case 'speedtest-bitrate': return { bitrate: Number(rawValue) || 0 };
      case 'speedtest-udppps': return { udpPps: Math.round(Number(rawValue) || 0) };
      case 'speedtest-udpburst': return { udpBurst: Math.round(Number(rawValue) || 0) };
      case 'speedtest-udpwindow': return { udpWindow: Math.round(Number(rawValue) || 0) };
      case 'speedtest-tcpblock': return { tcpBlock: Math.round((Number(rawValue) || 0) * 1024) };
      case 'speedtest-udpblock': return { udpBlock: Number(rawValue) || 0 };
      case 'speedtest-omit': return { omit: Math.max(0, Math.round(Number(rawValue) || 0)) };
      /* 0 / 空 = 不限制会话数；填正数才作为闸门。 */
      case 'speedtest-maxsessions': return { maxSessions: Math.max(0, Math.round(Number(rawValue) || 0)) };
      default: return null;
    }
  }
  function speedtestPatchConfig(patch, options) {
    const st = speedtestScope();
    st.config = Object.assign({}, st.config || {}, patch);
    if (!isReal) return;
    /* 防抖窗口里连续改多项（填完 IP 马上切限速、改时长）时，必须把整批
       pending 一起发出去：只发最后一条会让前面的输入被引擎回读的全量配置冲掉。 */
    speedtestConfigPending = Object.assign(speedtestConfigPending || {}, patch);
    if (speedtestConfigTimer) clearTimeout(speedtestConfigTimer);
    speedtestConfigTimer = setTimeout(() => {
      speedtestConfigTimer = null;
      const payload = speedtestConfigPending || {};
      speedtestConfigPending = null;
      callReal('speedtest.updateConfig', payload, { silent: true, errorTitle: '保存测速配置失败' }).then(async result => {
        /* 引擎会按上下限夹紧（端口 1-65535、时长 1-300 等），回写真实值免得界面显示没生效的输入。 */
        if (result.ok && result.data) st.config = Object.assign({}, result.data, speedtestConfigPending || {});
        if (state.page !== 'speedtest') return;
        /* “在线会话 N / 上限”读的是引擎状态快照而不是本地配置：改完会话容量、
           监听地址这类服务端参数后必须回读一次，否则要离开页面再回来才更新。 */
        await refreshSpeedtestState();
        scheduleRealRender(['speedtest']);
      });
    }, options && options.immediate ? 0 : 400);
  }

  /* 测速配置收进弹窗：页面上只留一行“当前配置”摘要，字段都沿用 data-role，
     由统一的 change/input 处理即时写回，不需要“保存”按钮。 */
  function openSpeedtestConfigModal() {
    if (typeof Pages.speedtestConfigModal !== 'function') return;
    openModal({
      wide: true,
      title: '测速配置',
      sub: '角色、端口与发送节奏 · 改动即时保存，下一次开始测速时生效',
      body: Pages.speedtestConfigModal(state),
      footer: '<button class="btn primary" data-action="close-modal">完成</button>'
    });
  }

  /* 切换角色/协议/节奏会换掉整组字段，弹窗开着时就地重建；并发流与码率只更新派生说明，
     避免拖动滑块时整块 DOM 被替换、拖到一半失去焦点。 */
  function refreshSpeedtestConfigModal() {
    const root = document.querySelector('[data-speedtest-config-modal]');
    if (!root || !root.parentElement || typeof Pages.speedtestConfigModal !== 'function') return;
    const body = root.parentElement;
    body.innerHTML = Pages.speedtestConfigModal(state);
  }

  function speedtestRefreshConfigHints() {
    const root = document.querySelector('[data-speedtest-config-modal]');
    if (!root || typeof Pages.speedtestConfigHints !== 'function') return;
    const hints = Pages.speedtestConfigHints(state);
    const parallel = root.querySelector('[data-speedtest-parallel-value]');
    if (parallel) parallel.textContent = hints.parallelText;
    const budget = root.querySelector('[data-speedtest-budget]');
    if (budget) budget.textContent = hints.budgetText;
  }

  function compareSpeedtestHistory() {
    const st = speedtestScope();
    const ids = Array.isArray(st.compareIds) ? st.compareIds : [];
    const rows = ids.map(id => (Array.isArray(st.history) ? st.history : []).find(item => item.id === id)).filter(Boolean);
    if (rows.length !== 2) {
      toast('请选择两条记录', '在历史结果左侧勾选两条同条件的测速记录。', 'warn');
      return;
    }
    const [a, b] = rows;
    const protocolA = String(a.protocol || '').toLowerCase();
    const ppsMode = protocolA === 'udp' && a.udpMode === 'pps';
    const complete = item => !item.error && item.receiverStatsAvailable === true &&
      Number(item.seconds) > 0 && Number(item.submittedBytes) > 0 && Number(item.receivedBytes) > 0;
    const metadataComplete = item => Number(item.requestedDuration) > 0 && Number(item.parallel) > 0 &&
      Number(item.blockSize) > 0 && Number(item.port) > 0 && String(item.host || '').trim() &&
      ['tcp', 'udp'].includes(String(item.protocol || '').toLowerCase()) &&
      ['client', 'server'].includes(item.role) && ['full', 'throttle'].includes(item.mode);
    if (!complete(a) || !complete(b)) {
      toast('记录不完整，不能对比', '请选择无错误、接收端统计完整且已有实际收发数据的两次结果。', 'warn');
      return;
    }
    if (!metadataComplete(a) || !metadataComplete(b)) {
      toast('历史条件不完整', '这条记录缺少协议、角色、模式、时长、并发、块大小或端点信息，请用当前版本重新测速后再对比。', 'warn');
      return;
    }
    const endpoint = item => String(item.host || '').trim().replace(/^\[|\]$/g, '').toLowerCase() + ':' + Number(item.port);
    const mismatches = [];
    const same = (label, x, y) => { if (x !== y) mismatches.push(label); };
    same('协议', String(a.protocol || '').toLowerCase(), String(b.protocol || '').toLowerCase());
    same('本机角色', a.role, b.role);
    same('模式', String(a.mode || 'full'), String(b.mode || 'full'));
    same('UDP 模式', String(a.udpMode || 'rate'), String(b.udpMode || 'rate'));
    same('目标 pps', Number(a.targetPps || 0), Number(b.targetPps || 0));
    same('UDP 突发批量', Number(a.udpBurst || 0), Number(b.udpBurst || 0));
    same('UDP 发送窗口', Number(a.udpWindow || 0), Number(b.udpWindow || 0));
    same('UDP 自适应', a.adaptive !== false, b.adaptive !== false);
    if (!ppsMode) same('目标码率', Number(a.targetMbps || 0), Number(b.targetMbps || 0));
    same('计划时长', Number(a.requestedDuration), Number(b.requestedDuration));
    same('并发流数', Number(a.parallel), Number(b.parallel));
    same('块大小', Number(a.blockSize), Number(b.blockSize));
    same('预热时长', Number(a.omit || 0), Number(b.omit || 0));
    same('方向', a.reverse === true, b.reverse === true);
    same('端点', endpoint(a), endpoint(b));
    if (Math.abs(Number(a.seconds) - Number(b.seconds)) > 0.5) mismatches.push('实际时长');
    if (mismatches.length) {
      toast('两条记录条件不同', '不一致项：' + mismatches.join('、') + '。请选择测试条件一致的结果再对比。', 'warn');
      return;
    }
    const rate = value => {
      const n = Number(value) || 0;
      return n >= 100 ? n.toFixed(0) : n.toFixed(2);
    };
    const pct = value => value == null || !Number.isFinite(Number(value)) ? '—' : Number(value).toFixed(1) + '%';
    const when = item => item.finishedAt ? new Date(item.finishedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
    const delta = (x, y, unit, digits) => {
      const nx = Number(x) || 0;
      const ny = Number(y) || 0;
      const d = ny - nx;
      const text = (digits == null ? rate(Math.abs(d)) : Math.abs(d).toFixed(digits)) + (unit || '');
      return (d >= 0 ? '+' : '−') + text;
    };
    const metricRows = [
      ['接收端平均', rate(a.recvMbps) + ' Mbps', rate(b.recvMbps) + ' Mbps', delta(a.recvMbps, b.recvMbps, ' Mbps')],
      ['发送端平均', rate(a.sendMbps) + ' Mbps', rate(b.sendMbps) + ' Mbps', delta(a.sendMbps, b.sendMbps, ' Mbps')]
    ];
    if (!ppsMode) {
      metricRows.push(['接收端达成率', pct(a.achievementPct), pct(b.achievementPct),
        a.achievementPct == null || b.achievementPct == null ? '—' : delta(a.achievementPct, b.achievementPct, ' 个百分点', 1)]);
    }
    metricRows.push(
      ['发送端提交量', formatPairBytes(a.submittedBytes), formatPairBytes(b.submittedBytes), delta(a.submittedBytes, b.submittedBytes, ' B', 0)],
      ['回执确认量', formatPairBytes(a.sentBytes), formatPairBytes(b.sentBytes), delta(a.sentBytes, b.sentBytes, ' B', 0)],
      ['接收端实收量', formatPairBytes(a.receivedBytes), formatPairBytes(b.receivedBytes), delta(a.receivedBytes, b.receivedBytes, ' B', 0)],
      ['计划时长', rate(a.requestedDuration) + ' s', rate(b.requestedDuration) + ' s', '—'],
      ['实际时长', rate(a.seconds) + ' s', rate(b.seconds) + ' s', delta(a.seconds, b.seconds, ' s')]
    );
    if (ppsMode) {
      metricRows.splice(3, 0,
        ['提交 pps', rate(a.submittedPps) + ' pps', rate(b.submittedPps) + ' pps', delta(a.submittedPps, b.submittedPps, ' pps')],
        ['接收 pps', rate(a.receivedPps) + ' pps', rate(b.receivedPps) + ' pps', delta(a.receivedPps, b.receivedPps, ' pps')],
        ['接收 pps 目标达成率', pct(a.ppsAchievementPct), pct(b.ppsAchievementPct),
          a.ppsAchievementPct == null || b.ppsAchievementPct == null ? '—' : delta(a.ppsAchievementPct, b.ppsAchievementPct, ' 个百分点', 1)]);
    }
    const modeText = String(a.mode || 'full') === 'throttle' ? '定额限速' : '极限压测';
    const udpModeText = protocolA === 'udp' ? (a.udpMode === 'pps' ? ' · pps 开环' : ' · 码率模式') : '';
    openModal({
      wide: true,
      title: '测速历史 A / B 对比',
      sub: protocolA.toUpperCase() + ' · ' + modeText + udpModeText + (!ppsMode && Number(a.targetMbps) ? ' · 目标 ' + rate(a.targetMbps) + ' Mbps' : '') +
        (Number(a.targetPps) ? ' · 目标 ' + rate(a.targetPps) + ' pps' : '') +
        (a.reverse === true ? ' · 反向 -R' : '') + ' · ' + a.parallel + ' 流 · ' + a.blockSize + ' B · 计划 ' + a.requestedDuration + ' s',
      body: '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px">' +
        '<table class="data compact"><thead><tr><th>指标</th><th class="right">A · ' + esc(when(a)) + '</th><th class="right">B · ' + esc(when(b)) + '</th><th class="right">B − A</th></tr></thead><tbody>' +
        metricRows.map(row => '<tr><td class="primary-cell">' + esc(row[0]) + '</td>' +
          '<td class="right mono">' + esc(row[1]) + '</td><td class="right mono">' + esc(row[2]) + '</td>' +
          '<td class="right mono">' + esc(row[3]) + '</td></tr>').join('') +
        '</tbody></table></div>' +
        '<div class="help-text" style="margin-top:10px">仅比较协议、角色、模式、UDP 模式、目标码率/pps、突发批量、发送窗口、自适应、计划/实际时长、并发、块大小、预热、方向与端点均一致，且接收统计完整的记录。' +
          (ppsMode ? 'pps 目标只是接收端唯一实收 pps 的比较基准，不是严格上限，达成率可以超过 100%。' : '') +
          'B − A 为正表示第二次更高；版本、链路和后台负载仍会影响结果。</div>',
      footer: '<button class="btn" data-action="close-modal">关闭</button>'
    });
  }

  function formatPairBytes(value) {
    const n = Number(value) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  async function openSpeedtestReportModal(historyId) {
    const st = state.speedtest || {};
    let report = st.lastReport;
    let id = '';
    if (historyId) {
      if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); return; }
      const loaded = await callReal('speedtest.getHistoryReport', { id: historyId }, { silent: true, errorTitle: '读取历史结果失败' });
      if (!loaded.ok || !loaded.data) { toast('历史结果不存在', '它可能已被删除。', 'warn'); refreshSpeedtestHistory(); return; }
      report = loaded.data;
      id = historyId;
    } else if (!report) {
      toast('暂无报告', '完成一次测速后才能查看或导出报告。', 'warn');
      return;
    } else if (!isReal) {
      toast('演示模式', '浏览器预览没有本机引擎，无法生成真实测速报告。', 'warn');
      return;
    }
    if (!report) {
      toast('暂无报告', '完成一次测速后才能查看或导出报告。', 'warn');
      return;
    }
    const result = await callReal('speedtest.reportText', id ? { format: 'md', id } : { format: 'md' }, { errorTitle: '报告生成失败' });
    if (!result.ok) return;
    const text = String((result.data && result.data.text) || '');
    /* 先给结论和对照，原始 Markdown 折叠在下方：弹窗打开第一眼就能判断快不快、准不准。 */
    const summary = typeof window.NetDeckSpeedtestSummary === 'function'
      ? window.NetDeckSpeedtestSummary(report)
      : '';
    const idAttr = id ? ' data-id="' + esc(id) + '"' : '';
    openModal({
      wide: true,
      title: id ? '历史测速报告' : '测速报告',
      sub: 'NetDeck 私有测速协议 · 应用层字节，不含链路与协议头开销',
      body: '<div class="speedtest-report">' + summary +
        '<details class="speedtest-report-raw"><summary>完整报告（Markdown）</summary><pre>' + esc(text) + '</pre></details>' +
        '</div>',
      footer: '<button class="btn" data-action="speedtest-export" data-format="md"' + idAttr + '>' + '导出 Markdown</button>' +
        '<button class="btn" data-action="speedtest-export" data-format="json"' + idAttr + '>导出 JSON</button>' +
        '<button class="btn" data-action="speedtest-copy-report"' + idAttr + '>复制全文</button>' +
        '<button class="btn primary" data-action="close-modal">关闭</button>'
    });
  }

  function mergeLanimSnapshot(data) {
    if (!state.lanim) state.lanim = {};
    const patch = Object.assign({}, data || {});
    /* getState 的 contacts 是数量口径，渲染层存的是联系人数组，二者不能互相覆盖。 */
    if (!Array.isArray(patch.contacts)) delete patch.contacts;
    Object.assign(state.lanim, patch);
  }

  let lanimStateSeq = 0;
  async function refreshLanimState() {
    if (!isReal) return;
    /* 并发刷新时旧快照可能晚到：用序号保证只有最新一次刷新能写回状态。 */
    const seq = ++lanimStateSeq;
    try {
      const stateResult = await callReal('lanim.getState', {}, { silent: true });
      if (seq !== lanimStateSeq) return;
      if (stateResult.ok && stateResult.data) {
        mergeLanimSnapshot(stateResult.data);
      }
      const contactsResult = await callReal('lanim.getContacts', {}, { silent: true });
      if (seq !== lanimStateSeq) return;
      if (contactsResult.ok && Array.isArray(contactsResult.data)) {
        if (!state.lanim) state.lanim = {};
        state.lanim.contacts = contactsResult.data;
        /* 刷新后可能有人已经不在列表里（本机删除或对端消失）：把勾选项收敛到现存联系人，
           否则“删除所选”会带着已经不存在的键去打 RPC。 */
        if (state.lanimSelectMode && Array.isArray(state.lanimSelection) && state.lanimSelection.length) {
          const alive = new Set(contactsResult.data.map(lanimContactKey).filter(Boolean));
          const kept = state.lanimSelection.filter(key => alive.has(key));
          if (kept.length !== state.lanimSelection.length) state.lanimSelection = kept;
          if (!kept.length) state.lanimSelectMode = false;
        }
      }
      const configResult = await callReal('lanim.getConfig', {}, { silent: true });
      if (seq !== lanimStateSeq) return;
      if (configResult.ok && configResult.data) {
        if (!state.lanim) state.lanim = {};
        Object.assign(state.lanim, configResult.data);
      }
      const scanResult = await callReal('lanim.getScanState', {}, { silent: true });
      if (seq !== lanimStateSeq) return;
      if (scanResult.ok && scanResult.data) {
        if (!state.lanim) state.lanim = {};
        state.lanim.scan = scanResult.data;
      }
      const contacts = (state.lanim && state.lanim.contacts) || [];
      const selectedGroup = ((state.lanim && state.lanim.groups) || []).find(group => group.id === state.lanimSelectedGroup);
      if (selectedGroup) {
        state.lanimSelected = '';
        state.lanimSelectedFingerprint = '';
        if (!window.lanIM_groupMessages || window.lanIM_groupMessagesFor !== selectedGroup.id) {
          await refreshLanimGroupMessages(selectedGroup.id, true);
          if (seq !== lanimStateSeq) return;
        }
      } else {
        state.lanimSelectedGroup = '';
        const selected = contacts.find(item => item.fingerprint === state.lanimSelected)
          || contacts.find(item => item.fingerprint && item.fingerprint === state.lanimSelectedFingerprint)
          || contacts.find(item => item.ip === state.lanimSelected)
          || contacts[0] || null;
        state.lanimSelected = lanimContactKey(selected);
        state.lanimSelectedFingerprint = selected ? selected.fingerprint || '' : '';
        if (state.lanimSelected && (!window.lanIM_messages || state.lanimSelected !== window.lanIM_messagesFor)) {
          await refreshLanimMessages(state.lanimSelected, true);
          if (seq !== lanimStateSeq) return;
        }
      }
      renderNav();
      if (state.page === 'lanim') {
        const stick = lanimMessagesAtBottom();
        render({ preserveFocus: true, patch: true, live: true });
        /* morph 会跳过 INPUT 以保留输入；配置晚到时显式回填名片与端口。 */
        const usernameInput = document.querySelector('[data-lanim-username]');
        if (usernameInput && document.activeElement !== usernameInput) {
          usernameInput.value = (state.lanim && state.lanim.username) || '';
        }
        const portField = document.querySelector('[data-lanim-port]');
        if (portField && document.activeElement !== portField) {
          portField.value = String((state.lanim && state.lanim.port) || 2425);
        }
        const bindField = document.querySelector('[data-lanim-bind-ip]');
        if (bindField && document.activeElement !== bindField) {
          bindField.value = (state.lanim && state.lanim.bindIP) || '';
        }
        /* 只有本来就在底部时才跟随新消息；用户翻看历史时不能被每 20 秒的刷新拽回底部。 */
        if (stick) requestAnimationFrame(scrollLanimToBottom);
      }
    } catch (err) {
      console.error('refreshLanimState failed:', err);
    }
  }

  const lanimMessageRequests = new Map();
  async function refreshLanimMessages(contactIP, silent, force) {
    if (!isReal || !contactIP) return;
    const request = (lanimMessageRequests.get(contactIP) || 0) + 1;
    lanimMessageRequests.set(contactIP, request);
    try {
      /* 只有真正停留在该会话（通讯页 + 选中 + 前台）才算“已读”；
         后台预取与消息推送只更新缓存，不能清掉未读角标。 */
      const markRead = state.page === 'lanim' && state.lanimSelected === contactIP && !document.hidden;
      const result = await callReal('lanim.getMessages', { contactIP, markRead }, { silent: true });
      if (lanimMessageRequests.get(contactIP) !== request) return;
      const selected = state.page === 'lanim' && state.lanimSelected === contactIP;
      if (!selected) return;
      const viewing = selected && !document.hidden;
      if (result.ok && Array.isArray(result.data)) {
        const switched = window.lanIM_messagesFor !== contactIP;
        /* 新联系人和主动发送需要滚到底；普通新消息只在用户本来就在底部时跟随。 */
        const stick = force === true || switched || lanimMessagesAtBottom();
        window.lanIM_messages = result.data;
        window.lanIM_messagesFor = contactIP;
        if (viewing) {
          const readContact = ((state.lanim && state.lanim.contacts) || []).find(item => lanimContactKey(item) === contactIP);
          acknowledgeLanimAttention({ kind: 'message', contactIP: readContact ? readContact.ip : contactIP,
            contactFingerprint: readContact && readContact.fingerprint || '' });
          /* 引擎侧已清零未读；本地同步清零，避免旧联系人快照让角标残留。 */
          if (readContact && readContact.unread) {
            readContact.unread = 0;
            renderNav();
          }
        }
        if (state.page === 'lanim' && state.lanimSelected === contactIP) {
          /* 用 morph 渲染：INPUT/TEXTAREA 节点保留，正在输入的草稿与光标不会被重建。 */
          if (!silent) render({ preserveFocus: true, patch: true });
          if (stick) requestAnimationFrame(scrollLanimToBottom);
        }
      }
    } catch (err) {
      console.error('refreshLanimMessages failed:', err);
    }
  }

  function lanimMessagesAtBottom() {
    const el = document.querySelector('[data-lanim-messages]');
    return !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 48;
  }

  function scrollLanimToBottom() {
    const el = document.querySelector('[data-lanim-messages]');
    if (el) el.scrollTop = el.scrollHeight;
  }

  const lanimGroupMessageRequests = new Map();
  async function refreshLanimGroupMessages(groupId, silent, force) {
    if (!isReal || !groupId) return;
    const request = (lanimGroupMessageRequests.get(groupId) || 0) + 1;
    lanimGroupMessageRequests.set(groupId, request);
    try {
      const markRead = state.page === 'lanim' && state.lanimSelectedGroup === groupId && !document.hidden;
      const result = await callReal('lanim.getGroupMessages', { groupId, markRead }, { silent: true });
      if (lanimGroupMessageRequests.get(groupId) !== request) return;
      const selected = state.page === 'lanim' && state.lanimSelectedGroup === groupId;
      if (!selected || !result.ok || !Array.isArray(result.data)) return;
      const switched = window.lanIM_groupMessagesFor !== groupId;
      const stick = force === true || switched || lanimMessagesAtBottom();
      window.lanIM_groupMessages = result.data;
      window.lanIM_groupMessagesFor = groupId;
      if (!document.hidden) acknowledgeLanimAttention({ kind: 'group-message', groupId });
      const group = ((state.lanim && state.lanim.groups) || []).find(item => item.id === groupId);
      if (group && group.unread) {
        group.unread = 0;
        renderNav();
      }
      if (!silent) render({ preserveFocus: true, patch: true });
      if (stick) requestAnimationFrame(scrollLanimToBottom);
    } catch (err) {
      console.error('refreshLanimGroupMessages failed:', err);
    }
  }

  const lanimTextSends = new Set();
  async function submitLanimText(key, content, raw, sourceInput, send) {
    if (lanimTextSends.has(key)) return;
    lanimTextSends.add(key);
    try {
      const ok = await send();
      const sameConversation = state.lanimSelectedGroup
        ? key === 'group:' + state.lanimSelectedGroup
        : !state.lanimSelectedGroup && key === state.lanimSelected;
      const input = sameConversation
        ? (document.querySelector('[data-lanim-input]') || (sourceInput && sourceInput.isConnected ? sourceInput : null))
        : null;
      const draft = state.lanimDrafts && state.lanimDrafts[key] || '';
      if (ok) {
        /* 只移除已发送的前缀；等待期间用户追加或改写的内容必须保留。 */
        if (input) {
          if (input.value === raw) input.value = '';
          else if (input.value.startsWith(raw)) input.value = input.value.slice(raw.length);
        }
        const next = input ? input.value : (draft === raw ? '' : draft);
        if (next) {
          if (!state.lanimDrafts) state.lanimDrafts = {};
          state.lanimDrafts[key] = next;
        } else if (state.lanimDrafts) delete state.lanimDrafts[key];
      } else if (input) {
        /* 输入未被清空；即使用户清空过，失败时也恢复原稿，但不覆盖新输入。 */
        if (!input.value) input.value = raw;
        if (!state.lanimDrafts) state.lanimDrafts = {};
        state.lanimDrafts[key] = input.value;
      } else if (!draft) {
        if (!state.lanimDrafts) state.lanimDrafts = {};
        state.lanimDrafts[key] = raw;
      }
    } finally {
      lanimTextSends.delete(key);
    }
  }

  async function sendLanimGroupMessage(groupId, content, type) {
    if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); return false; }
    try {
      const result = await callReal('lanim.sendGroupMessage', { groupId, content, type }, { errorTitle: '群消息发送失败' });
      if (result.ok && result.data) {
        if (result.data.pending > 0) toast('部分成员待发送', result.data.pending + ' 位成员暂时离线，消息已保留', 'warn');
        refreshLanimGroupMessages(groupId, false, true);
        refreshLanimState();
      }
      return !!(result && result.ok && result.data && result.data.ok !== false);
    } catch (err) {
      console.error('sendGroupMessage failed:', err);
      return false;
    }
  }

  async function sendLanimMessage(toIP, content, type) {
    if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); return false; }
    try {
      const result = await callReal('lanim.sendMessage', { toIP, content, type }, { errorTitle: '发送失败' });
      if (result.ok && result.data) {
        if (result.data.queued) {
          const reason = result.data.error || '对方当前离线';
          toast('消息待发送', reason + '。已保留在队列中，可稍后点消息旁的按钮重发或取消。', 'warn');
        }
        refreshLanimMessages(toIP, false, true);
        refreshLanimState();
      }
      return !!(result && result.ok && result.data && result.data.ok !== false);
    } catch (err) {
      console.error('sendMessage failed:', err);
      return false;
    }
  }

  async function sendLanimPath(toIP, filePath, silent) {
    try {
      const result = await callReal('lanim.sendFile', { toIP, filePath }, { errorTitle: '发送失败' });
      if (result.ok && result.data) {
        const data = result.data;
        if (!silent) {
          const size = Number(data.fileSize) || 0;
          const sizeText = size >= 1024 * 1024 ? (size / 1024 / 1024).toFixed(2) + ' MB' : (size / 1024).toFixed(1) + ' KB';
          toast(data.isFolder ? '文件夹传输请求已发送' : '文件传输请求已发送',
            (data.fileName || '') + ' · ' + sizeText + ' · 等待对方确认', 'ok');
        }
        refreshLanimState();
      }
      return !!(result && result.ok);
    } catch (err) {
      console.error('sendFile failed:', err);
      return false;
    }
  }

  function lanimDragHasFiles(data) {
    if (!data) return false;
    if (data.types && Array.from(data.types).includes('Files')) return true;
    return !!(data.files && data.files.length);
  }

  /* 剪贴板与拖放给到的是一组 File；图片走内联消息，其他文件用本地路径走文件传输。 */
  function lanimFileList(data) {
    const out = [];
    if (!data) return out;
    if (data.files && data.files.length) {
      for (const file of data.files) out.push(file);
      return out;
    }
    if (data.items) {
      for (const item of data.items) {
        if (item && item.kind === 'file') {
          const file = item.getAsFile();
          if (file) out.push(file);
        }
      }
    }
    return out;
  }

  function lanimLocalPath(file) {
    try {
      if (window.ipopDesktop && typeof window.ipopDesktop.getPathForFile === 'function') {
        const value = window.ipopDesktop.getPathForFile(file);
        if (value) return String(value);
      }
    } catch (err) {
      console.error('getPathForFile failed:', err);
    }
    /* 旧版 Electron 仍直接暴露 File.path，浏览器预览则没有路径。 */
    return file && typeof file.path === 'string' ? file.path : '';
  }

  function lanimReadDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取失败'));
      reader.readAsDataURL(file);
    });
  }

  async function sendLanimFiles(toIP, files) {
    if (!isReal) { toast('演示模式', '浏览器预览不支持粘贴或拖入图片、文件。', 'warn'); return; }
    const list = Array.from(files || []).filter(Boolean);
    if (!toIP || !list.length) return;
    const MAX_INLINE_IMAGE = 4 * 1024 * 1024;
    let images = 0;
    let transfers = 0;
    let skipped = 0;
    for (const file of list) {
      const isImage = /^image\//i.test(file.type || '');
      if (isImage && file.size <= MAX_INLINE_IMAGE) {
        try {
          const dataUrl = await lanimReadDataURL(file);
          if (await sendLanimMessage(toIP, dataUrl, 'image')) images++;
          else skipped++;
        } catch {
          skipped++;
        }
        continue;
      }
      const filePath = lanimLocalPath(file);
      if (filePath) {
        if (await sendLanimPath(toIP, filePath, true)) transfers++;
        else skipped++;
      } else {
        skipped++;
      }
    }
    if (transfers > 0) {
      toast(transfers > 1 ? '已发送 ' + transfers + ' 个传输请求' : '文件传输请求已发送',
        '等待对方确认后开始传输。', 'ok');
    }
    if (skipped > 0) {
      const why = list.length === 1 && /^image\//i.test(list[0].type || '')
        ? '图片超过 4 MB 且无法获取本地路径，请改用“发送文件”。'
        : '部分内容无法读取本地路径（例如网页里复制的图片），请改用“发送文件”选择本地文件。';
      toast(skipped > 1 ? '有 ' + skipped + ' 项未发送' : '内容未发送', why, 'warn');
    }
  }

  function scanHitRows(foundList) {
    const list = Array.isArray(foundList) ? foundList.slice(-8) : [];
    return list.map(hit =>
      '<span class="lanim-scan-hit">' + icon('check') +
        '<span class="lanim-scan-hit-name">' + esc(hit.username || hit.ip) + '</span>' +
        '<span class="mono">' + esc(bracketHost(hit.ip)) + ':' + esc(String(hit.discoveryPort || '')) + '</span>' +
      '</span>').join('');
  }

  function setScanModalError(message) {
    const status = document.getElementById('lanim-scan-status');
    if (status) {
      status.dataset.locked = '1';
      status.textContent = message || '扫描失败';
      status.className = 'lanim-add-status error';
    }
  }

  /* 扫描弹窗在扫描期间保持打开：进度、命中列表与“开始/停止”按钮随推送更新。 */
  function updateScanModal() {
    const box = document.querySelector('[data-lanim-scan-modal]');
    if (!box) return;
    const scan = (state.lanim && state.lanim.scan) || {};
    const running = scan.running === true;
    const total = Number(scan.total) || 0;
    const done = Number(scan.done) || 0;
    const found = Number(scan.found) || 0;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const targetEl = document.getElementById('lanim-scan-target');
    const portsEl = document.getElementById('lanim-scan-ports');
    if (targetEl) targetEl.disabled = running;
    if (portsEl) portsEl.disabled = running;
    const status = document.getElementById('lanim-scan-status');
    if (status && !status.dataset.locked) {
      let text = '尚未开始扫描';
      let cls = '';
      if (running) {
        text = '扫描中 ' + done + '/' + total + ' · 已发现 ' + found + ' 台设备';
        cls = 'pending';
      } else if (scan.finishedAt) {
        text = (scan.cancelled ? '已手动停止' : '扫描完成') + ' · 已扫描 ' + done + '/' + total + ' · 发现 ' + found + ' 台设备';
        cls = found ? 'ok' : '';
      }
      status.textContent = text;
      status.className = 'lanim-add-status ' + cls;
    }
    const bar = document.getElementById('lanim-scan-progress');
    if (bar) {
      bar.hidden = !scan.startedAt;
      const fill = bar.querySelector('span');
      if (fill) fill.style.width = percent + '%';
    }
    const foundBox = document.getElementById('lanim-scan-found');
    if (foundBox) {
      const rows = scanHitRows(scan.foundList);
      foundBox.innerHTML = rows;
      foundBox.hidden = !rows;
    }
    const button = document.querySelector('[data-action="lanim-scan-submit"]');
    if (button) {
      button.innerHTML = icon(running ? 'stop' : 'scan') + (running ? '停止扫描' : '开始扫描');
      button.classList.toggle('danger', running);
      button.classList.toggle('primary', !running);
    }
  }

  function openScanModal() {
    if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎，无法扫描局域网。', 'warn'); return; }
    const scan = (state.lanim && state.lanim.scan) || {};
    const target = scan.target || state.lanimScanTarget || '';
    const ports = Array.isArray(scan.ports) && scan.ports.length
      ? scan.ports.join(',')
      : (state.lanimScanPorts || '');
    const basePort = Number(state.lanim && state.lanim.port) || 2425;
    openModal({
      title: '局域网扫描',
      sub: '输入要探测的 IP 或 IP 段，扫描可随时停止',
      narrow: true,
      body: '<div class="lanim-scan-modal" data-lanim-scan-modal>' +
        '<div class="field"><label class="field-label">IP 或 IP 段</label>' +
          '<input class="input" type="text" id="lanim-scan-target" value="' + esc(target) + '" placeholder="如 192.168.1.10-192.168.1.30" autofocus>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') + '<span>支持单个 IP、多个 IP（空格/逗号分隔）或起止 IP 段；本机地址会自动排除。</span></div>' +
        '</div>' +
        '<div class="field" style="margin-top:10px"><label class="field-label">扫描端口</label>' +
          '<input class="input" type="text" id="lanim-scan-ports" value="' + esc(ports) + '" placeholder="留空自动：' + basePort + ' 与 2425">' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') + '<span>对端改了端口时填写其发现端口；UDP 无响应会回退控制端口 PING 探测。</span></div>' +
        '</div>' +
        '<div class="lanim-progress" id="lanim-scan-progress" hidden><span style="width:0%"></span></div>' +
        '<div class="lanim-add-status" id="lanim-scan-status"></div>' +
        '<div class="lanim-scan-found" id="lanim-scan-found" hidden></div>' +
      '</div>',
      footer: '<button class="btn" data-action="close-modal">关闭</button>' +
        '<button class="btn primary" data-action="lanim-scan-submit">' + icon('scan') + '开始扫描</button>'
    });
    updateScanModal();
    setTimeout(() => {
      const startOnEnter = e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const btn = document.querySelector('[data-action="lanim-scan-submit"]');
        if (btn && !btn.classList.contains('danger')) btn.click();
      };
      const targetEl = document.getElementById('lanim-scan-target');
      const portsEl = document.getElementById('lanim-scan-ports');
      if (targetEl) targetEl.addEventListener('keydown', startOnEnter);
      if (portsEl) portsEl.addEventListener('keydown', startOnEnter);
    }, 100);
  }

  function lanimGroupById(id) {
    return ((state.lanim && state.lanim.groups) || []).find(group => group.id === id) || null;
  }

  function openLanimCreateGroupModal() {
    if (!isReal) { toast('演示模式', '浏览器预览没有本机引擎。', 'warn'); return; }
    const contacts = (state.lanim && state.lanim.contacts) || [];
    if (contacts.length < 2) {
      toast('联系人不足', '创建讨论组至少需要两名其他联系人', 'warn');
      return;
    }
    openModal({
      title: '创建讨论组',
      sub: '至少选择两名联系人；消息会逐台直发，离线成员保留待发送',
      narrow: true,
      body: '<div data-lanim-create-modal><div class="field"><label class="field-label">讨论组名称</label>' +
        '<input class="input" id="lanim-group-name" maxlength="40" placeholder="例如：网络项目组"></div>' +
        '<div class="field" style="margin-top:14px"><label class="field-label">选择成员</label>' +
        '<div class="lanim-choice-list">' + contacts.map(contact =>
          '<label class="lanim-choice"><input type="checkbox" value="' + esc(contact.fingerprint || contact.ip) + '">' +
            Pages._lanIM_avatarHtml(contact.avatar, contact.username || contact.ip) +
            '<span><b>' + esc(contact.username || contact.ip) + '</b><small>' + esc(contact.ip) + '</small></span></label>').join('') +
        '</div></div></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button>' +
        '<button class="btn primary" data-action="lanim-create-group-confirm">' + icon('users') + '创建讨论组</button>'
    });
    setTimeout(() => { const input = document.getElementById('lanim-group-name'); if (input) input.focus(); }, 60);
  }

  function openLanimGroupMembersModal(groupId) {
    const group = lanimGroupById(groupId);
    if (!group) return;
    const members = group.members || [];
    openModal({
      title: group.name || '讨论组成员',
      sub: members.length + ' 位成员 · 身份按设备指纹绑定',
      narrow: true,
      body: '<div class="lanim-choice-list">' + members.map(member =>
        '<div class="lanim-choice"><span class="lanim-bubble-av">' + Pages._lanIM_avatarHtml(member.avatar, member.username || member.ip) + '</span>' +
        '<span><b>' + esc(member.username || '未知设备') + '</b><small class="mono">' + esc(member.ip || member.fingerprint) + '</small></span>' +
        '<span class="lanim-tag ' + (member.status === 'online' ? 'online' : '') + '">' + (member.status === 'online' ? '在线' : '离线') + '</span></div>').join('') +
        '</div>',
      footer: '<button class="btn" data-action="close-modal">完成</button>'
    });
  }

  function openLanimGroupMenu(groupId, x, y) {
    const group = lanimGroupById(groupId);
    if (!group) return;
    showContextMenuAt(x, y, [
      { id: 'members', label: '查看成员', icon: 'users', hint: (group.memberCount || 0) + ' 人', run: () => openLanimGroupMembersModal(groupId) },
      { id: 'clear', label: '清空群消息', icon: 'trash', disabled: !isReal, run: () => confirmClearLanimGroup(groupId) },
      { sep: true },
      { id: 'delete', label: '删除讨论组', icon: 'trash', danger: true, disabled: !isReal, run: () => confirmDeleteLanimGroup(groupId) }
    ]);
  }

  function confirmClearLanimGroup(groupId) {
    const group = lanimGroupById(groupId);
    if (!group) return;
    openConfirm({
      title: '清空群消息？', text: '将删除“' + group.name + '”的全部群聊记录，此操作不可恢复。',
      confirmText: '清空记录', danger: true,
      onConfirm: () => callReal('lanim.clearGroupMessages', { groupId }, { errorTitle: '清空失败' }).then(result => {
        if (result.ok) {
          window.lanIM_groupMessages = [];
          closeModal();
          refreshLanimState();
          toast('群消息已清空', group.name, 'warn');
        }
      })
    });
  }

  function confirmDeleteLanimGroup(groupId) {
    const group = lanimGroupById(groupId);
    if (!group) return;
    openConfirm({
      title: '删除讨论组？', text: '将删除“' + group.name + '”及其群消息；各成员收到的本机历史记录不会被远程删除。',
      confirmText: '删除讨论组', danger: true,
      onConfirm: () => callReal('lanim.deleteGroup', { groupId }, { errorTitle: '删除失败' }).then(result => {
        if (result.ok) {
          closeModal();
          if (state.lanimSelectedGroup === groupId) state.lanimSelectedGroup = '';
          refreshLanimState();
          toast('讨论组已删除', group.name, 'warn');
        }
      })
    });
  }

  function lanimRecentBody() {
    const recent = (state.lanim && state.lanim.recent) || [];
    if (!recent.length) return '<div class="empty-state">' + icon('clock') + '<div>暂无最近记录</div><div class="mini-note">联系人、讨论组与文件传输会按时间出现在这里。</div></div>';
    return '<div class="lanim-recent-list">' + recent.map(item => {
      const iconName = item.kind === 'file' ? (item.isFolder ? 'folder' : 'file') : item.kind === 'group' ? 'users' : 'user';
      let action = '';
      if (item.kind === 'file') {
        if (item.canOpenDirectory) action = '<button class="btn sm ghost" data-action="lanim-open-recent" data-transfer-id="' + esc(item.transferId) + '" data-kind="directory">打开目录</button>';
        else if (item.canOpenFile) action = '<button class="btn sm ghost" data-action="lanim-open-recent" data-transfer-id="' + esc(item.transferId) + '" data-kind="file">打开文件</button>';
      } else if (item.kind === 'group') {
        action = '<button class="btn sm ghost" data-action="lanim-open-recent" data-group-id="' + esc(item.id) + '">进入群聊</button>';
      } else {
        action = '<button class="btn sm ghost" data-action="lanim-open-recent" data-ip="' + esc(item.id) + '" data-fingerprint="' + esc(item.fingerprint || '') + '">进入会话</button>';
      }
      return '<div class="lanim-recent-item"><span class="lanim-recent-icon">' + icon(iconName) + '</span>' +
        '<div class="lanim-recent-main"><b>' + esc(item.title || '未命名') + '</b><small>' + esc(item.subtitle || '') +
        (item.status ? ' · ' + esc(item.status) : '') + (item.unread ? ' · ' + item.unread + ' 条未读' : '') + '</small></div>' +
        '<time>' + Pages._lanIM_time(item.timestamp) + '</time>' + action + '</div>';
    }).join('') + '</div>';
  }

  function openLanimRecentModal() {
    openModal({ title: '最近联系人与文件', sub: '最近 30 条 · 文件仅允许从已完成传输记录打开', wide: true, body: lanimRecentBody(), footer: '<button class="btn" data-action="close-modal">完成</button>' });
  }

  function lanimBatchScope(groupId) {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    if (!groupId) return contacts;
    const group = lanimGroupById(groupId);
    if (!group) return [];
    const fps = new Set((group.members || []).map(member => member.fingerprint));
    return contacts.filter(contact => fps.has(contact.fingerprint));
  }

  function lanimBatchBody() {
    const groupId = state.lanimBatchGroupId || '';
    const contacts = lanimBatchScope(groupId);
    const targets = new Set(state.lanimBatchTargets || []);
    const files = state.lanimBatchFiles || [];
    return '<div data-lanim-batch-modal data-group-id="' + esc(groupId) + '">' +
      '<div class="mini-note" style="margin-bottom:12px">' + icon('info') +
      '<span>每个文件 × 每位联系人都会建立独立加密传输；单次最多 32 个文件或文件夹、64 位联系人。</span></div>' +
      '<div class="field"><label class="field-label">接收人（已选 ' + targets.size + '）</label>' +
        '<div class="lanim-choice-list batch-targets">' + (contacts.length ? contacts.map(contact =>
          '<label class="lanim-choice"><input type="checkbox" data-lanim-batch-target value="' + esc(contact.fingerprint || contact.ip) + '"' + (targets.has(contact.fingerprint || contact.ip) ? ' checked' : '') + '>' +
          Pages._lanIM_avatarHtml(contact.avatar, contact.username || contact.ip) +
          '<span><b>' + esc(contact.username || contact.ip) + '</b><small>' + esc(contact.ip) + '</small></span></label>').join('') : '<div class="mini-note">没有可选联系人。</div>') +
        '</div></div>' +
      '<div class="field" style="margin-top:14px"><label class="field-label">文件与文件夹（已选 ' + files.length + '）</label>' +
        '<div class="lanim-batch-actions"><button class="btn sm" data-action="lanim-batch-add-files">' + icon('file') + '添加文件</button>' +
        '<button class="btn sm" data-action="lanim-batch-add-folder">' + icon('folder') + '添加文件夹</button></div>' +
        '<div class="lanim-batch-files">' + (files.length ? files.map((file, index) =>
          '<div class="lanim-batch-file"><span>' + icon('file') + esc(file) + '</span><button class="btn icon-only sm danger" data-action="lanim-batch-remove-file" data-index="' + index + '">' + icon('close') + '</button></div>').join('') : '<div class="mini-note">尚未选择文件或文件夹。</div>') +
        '</div></div></div>';
  }

  function openLanimBatchModal(groupId) {
    if (!isReal) { toast('演示模式', '浏览器预览不支持本机文件选择。', 'warn'); return; }
    state.lanimBatchGroupId = groupId || '';
    state.lanimBatchFiles = [];
    const contacts = lanimBatchScope(state.lanimBatchGroupId);
    state.lanimBatchTargets = (contacts.length === 1 ? [contacts[0].fingerprint || contacts[0].ip] : []);
    openModal({
      title: groupId ? '群发文件到讨论组' : '文件群发',
      sub: groupId ? (lanimGroupById(groupId) || {}).name || '' : '选择文件与接收人',
      wide: true,
      body: lanimBatchBody(),
      footer: '<button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="lanim-batch-send">' + icon('send') + '开始群发</button>'
    });
  }

  function updateLanimBatchModal() {
    const wrap = document.querySelector('[data-lanim-batch-modal]');
    if (wrap) wrap.outerHTML = lanimBatchBody();
  }

  function addLanimBatchFiles(paths) {
    if (!paths || !paths.length) return;
    if (!state.lanimBatchFiles) state.lanimBatchFiles = [];
    for (const item of paths) {
      if (!state.lanimBatchFiles.includes(item)) state.lanimBatchFiles.push(item);
    }
    state.lanimBatchFiles = state.lanimBatchFiles.slice(0, 32);
    updateLanimBatchModal();
  }

  function lanimEndpointBody() {
    const l = state.lanim || {};
    const d = l.discovery || {};
    const endpoints = l.endpoints || [];
    const busy = !!state.lanimEndpointBusy;
    const listener = name => {
      const value = d.listeners && d.listeners[name];
      return value ? value.address + ':' + value.port : '未监听';
    };
    return '<div data-lanim-endpoint-modal>' +
      '<div class="lanim-diagnosis-grid">' +
        '<div><small>发现 UDP</small><b class="mono">' + esc(listener('discovery')) + '</b></div>' +
        '<div><small>控制 TCP</small><b class="mono">' + esc(listener('control')) + '</b></div>' +
        '<div><small>数据 TCP</small><b class="mono">' + esc(listener('data')) + '</b></div>' +
        '<div><small>组播地址</small><b class="mono">' + esc(d.multicast || '—') + '</b></div>' +
      '</div><div class="mini-note" style="margin:8px 0 14px">' + icon('info') +
      '<span>本机地址：' + esc((d.interfaces || []).join('、') || '—') + ' · ' + (d.online || 0) + ' 在线 · ' + (d.unreachable || 0) + ' 控制通道不可达</span></div>' +
      '<div class="lanim-endpoint-form"><input class="input" id="lanim-endpoint-ip" placeholder="对端 IPv4 地址" value="' + esc(state.lanimEndpointIP || '') + '">' +
      '<input class="input" id="lanim-endpoint-port" type="number" min="1024" max="64998" value="' + (Number(state.lanimEndpointPort) || (l.port || 2425)) + '" title="发现端口">' +
      '<input class="input" id="lanim-endpoint-control" type="number" min="1024" max="65535" value="' + (Number(state.lanimEndpointControl) || ((l.controlPort) || (Number(l.port || 2425) + 1))) + '" title="控制端口">' +
      '<button class="btn primary" data-action="lanim-save-endpoint"' + (busy ? ' disabled' : '') + '>' + icon(busy ? 'refresh' : 'check') + (busy ? '诊断中' : '检测并保存') + '</button></div>' +
      '<div class="field-label" style="margin:16px 0 8px">已保存端点</div>' +
      '<div class="lanim-endpoint-list">' + (endpoints.length ? endpoints.map(endpoint =>
        '<div class="lanim-endpoint-item"><span class="dot-status ' + (endpoint.reachable ? 'ok' : 'off') + '"></span>' +
        '<div><b>' + esc(endpoint.label || endpoint.username || endpoint.ip) + '</b><small class="mono">' + esc(endpoint.ip) + ' · UDP ' + endpoint.port + ' · TCP ' + endpoint.controlPort + '</small>' +
        '<small>' + (endpoint.reachable ? '控制通道可达' : esc(endpoint.error || '控制通道不可达')) + (endpoint.lastChecked ? ' · ' + Pages._lanIM_relative(endpoint.lastChecked) : '') + '</small></div>' +
        '<button class="btn sm ghost" data-action="lanim-check-endpoint" data-ip="' + esc(endpoint.ip) + '" data-port="' + endpoint.controlPort + '"' + (busy ? ' disabled' : '') + '>重新检测</button>' +
        '<button class="btn icon-only sm danger" data-action="lanim-remove-endpoint" data-ip="' + esc(endpoint.ip) + '" data-port="' + endpoint.controlPort + '">' + icon('trash') + '</button></div>').join('') : '<div class="mini-note">尚未保存手动端点。</div>') +
      '</div></div>';
  }

  function openLanimEndpointModal() {
    openModal({ title: '跨网段连接与发现诊断', sub: 'UDP 发现与 TCP 控制并行探测；无需修改本机网络配置', wide: true, body: lanimEndpointBody(), footer: '<button class="btn" data-action="close-modal">完成</button>' });
  }

  function updateLanimEndpointModal() {
    const wrap = document.querySelector('[data-lanim-endpoint-modal]');
    if (wrap) wrap.outerHTML = lanimEndpointBody();
  }

  function lanimClipboardBody() {
    const l = state.lanim || {};
    const c = l.clipboard || { enabled: false, pending: [] };
    const contacts = l.contacts || [];
    return '<div data-lanim-clipboard-modal>' +
      '<label class="lanim-switch-row"><span><b>接收局域网剪贴板</b><small>默认关闭；收到的内容只进入待确认队列，不自动写入系统剪贴板。</small></span>' +
      '<input type="checkbox" data-lanim-clipboard-enabled' + (c.enabled ? ' checked' : '') + (c.available === false ? ' disabled' : '') + '></label>' +
      '<div class="field" style="margin-top:16px"><label class="field-label">发送本机文本</label>' +
      '<div class="lanim-clipboard-send"><select class="input" id="lanim-clipboard-target"><option value="">选择联系人</option>' + contacts.map(contact => '<option value="' + esc(contact.fingerprint || contact.ip) + '">' + esc(contact.username || contact.ip) + ' · ' + esc(contact.ip) + '</option>').join('') + '</select>' +
      '<button class="btn sm" data-action="lanim-clipboard-read">' + icon('clipboard') + '读取本机剪贴板</button></div>' +
      '<textarea class="input lanim-clipboard-text" id="lanim-clipboard-text" maxlength="262144" rows="4" placeholder="输入或读取要发送的文本"></textarea>' +
      '<div style="text-align:right;margin-top:8px"><button class="btn sm primary" data-action="lanim-clipboard-send">' + icon('send') + '发送文本</button></div></div>' +
      '<div class="field-label" style="margin:16px 0 8px">待确认接收（' + (c.pending || []).length + '）</div>' +
      '<div class="lanim-clipboard-pending">' + ((c.pending || []).length ? c.pending.map(item =>
        '<div class="lanim-clipboard-item"><div class="lanim-recent-main"><b>' + esc(item.from_user || item.from_ip || '未知设备') + '</b>' +
        '<small>' + item.length + ' 个字符 · ' + Pages._lanIM_time(item.timestamp) + ' · ' + Math.max(1, Math.ceil(((Number(item.expiresAt) || 0) - Date.now()) / 60000)) + ' 分钟内过期</small></div>' +
        '<pre>' + esc(item.preview || '') + '</pre><div><button class="btn sm ghost" data-action="lanim-clipboard-reject" data-id="' + esc(item.id) + '">拒绝</button>' +
        '<button class="btn sm primary" data-action="lanim-clipboard-accept" data-id="' + esc(item.id) + '">写入本机剪贴板</button></div></div>').join('') : '<div class="mini-note">暂无待确认内容。</div>') +
      '</div></div>';
  }

  function openLanimClipboardModal() {
    openModal({ title: '超级剪贴板', sub: '局域网文本互传 · 接收内容必须由你确认', narrow: true, body: lanimClipboardBody(), footer: '<button class="btn" data-action="close-modal">完成</button>' });
  }

  function updateLanimClipboardModal() {
    const wrap = document.querySelector('[data-lanim-clipboard-modal]');
    if (wrap) wrap.outerHTML = lanimClipboardBody();
  }

  /* 本机名片 / 发现端口 / 设备身份：从侧栏收进弹窗，把高度还给联系人列表。
     输入沿用 data-lanim-* 选择器和 lanim-save-* 动作，弹窗与侧栏摘要读同一份 state.lanim。 */
  function openLanimSettingsModal() {
    const l = state.lanim || {};
    const running = l.running === true;
    const username = l.username || '';
    const port = Number(l.port) || 2425;
    const portText = (l.controlPort || (port + 1)) + ' / ' + (l.dataPort || (port + 2));
    const bindIP = l.bindIP || '';
    const interfaces = (l.interfaces || (l.discovery && l.discovery.interfaces) || []);
    const bindOptions = ['<option value="">自动选择（跟随系统路由）</option>'].concat(
      interfaces.filter(item => item && item.address).map(item =>
        '<option value="' + esc(item.address) + '">' + esc(item.name || '网卡') + ' · ' + esc(item.address) + '</option>')
    );
    if (bindIP && !interfaces.some(item => item && item.address === bindIP)) {
      bindOptions.push('<option value="' + esc(bindIP) + '">' + esc(bindIP) + '（当前不可用）</option>');
    }
    const fingerprint = l.securityFingerprint || '';
    openModal({
      title: '通讯设置',
      sub: '本机名片、发现端口与通讯加密 · 改动立即对局域网生效',
      narrow: true,
      body: '<div class="lanim-set-modal" data-lanim-settings-modal>' +
        '<div class="field"><label class="field-label">我的头像</label>' +
          '<div class="lanim-identity-row">' +
            '<span class="lanim-avatar-preview sm" data-lanim-self-avatar>' + Pages._lanIM_avatarHtml(l.avatar, username || '我') + '</span>' +
            '<button class="btn sm" data-action="lanim-open-avatar" data-ip="" data-from-settings="1">' + icon('user') + '选择头像</button>' +
          '</div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>头像随名片广播给局域网内的设备；不设置时按名字自动生成字母头像。</span></div>' +
        '</div>' +
        '<div class="field" style="margin-top:14px"><label class="field-label">本机名片（用户名）</label>' +
          '<div class="lanim-identity-row">' +
            '<input class="input" type="text" maxlength="32" data-lanim-username value="' + esc(username) + '" placeholder="输入用户名">' +
            '<button class="btn sm primary" data-action="lanim-save-username">' + icon('check') + '保存</button>' +
          '</div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>修改后立即向局域网与已知设备广播更新名片；对端列表里显示的就是这个名字。</span></div>' +
        '</div>' +
        '<div class="field" style="margin-top:14px"><label class="field-label">发现端口基址</label>' +
          '<div class="lanim-identity-row">' +
            '<input class="input mono" type="number" min="1024" max="64998" data-lanim-port value="' + port + '">' +
            '<button class="btn sm" data-action="lanim-save-port">' + icon('check') + '应用</button>' +
          '</div>' +
          '<div class="lanim-identity-meta" style="margin-top:8px">' +
            '<span class="mono">UDP ' + port + '</span><span class="mono">TCP ' + esc(portText) + '</span>' +
            '<span>' + (running ? '监听已开启' : '服务未启动') + '</span></div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>基址端口；控制端口 +1、数据端口 +2。修改会重启监听并重新广播，对端需要在本机地址旁确认端口一致。</span></div>' +
        '</div>' +
        '<div class="field" style="margin-top:14px"><label class="field-label">本机网卡 / IPv4</label>' +
          '<div class="lanim-identity-row">' +
            '<select class="input" data-lanim-bind-ip>' + bindOptions.join('') + '</select>' +
            '<button class="btn sm primary" data-action="lanim-save-bind-ip">' + icon('check') + '应用</button>' +
          '</div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>固定后，发现、控制、数据和文件传输统一使用该地址；切换会重启局域网监听。多网卡建议固定与目标设备互通的地址。</span></div>' +
        '</div>' +
        '<div class="field" style="margin-top:14px"><label class="field-label">接收文件存储路径</label>' +
          '<div class="lanim-identity-row">' +
            '<input class="input mono" type="text" data-lanim-receive-dir value="' + esc(l.receiveDir || '') + '" placeholder="' + esc(l.inboxDir || '默认接收目录') + '">' +
            '<button class="btn sm" data-action="lanim-choose-receive-dir">' + icon('folder') + '选择</button>' +
            '<button class="btn sm primary" data-action="lanim-save-receive-dir">' + icon('check') + '保存</button>' +
          '</div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>接收的文件默认存到该文件夹；留空使用内置接收目录 ' + esc(l.inboxDir || '') + '。可直接输入路径，也可点击「选择」挑选文件夹。</span></div>' +
        '</div>' +
        '<div class="divider" style="margin:16px 0"></div>' +
        '<div class="field"><label class="field-label">设备身份与加密' +
          '<span class="lanim-tag group" style="margin-left:6px">始终启用</span></label>' +
          '<div class="lanim-identity-meta"><span>设备指纹 <code class="mono">' + esc(fingerprint || '—') + '</code></span></div>' +
          '<div class="mini-note" style="margin-top:6px">' + icon('info') +
            '<span>发现与控制消息使用 Ed25519 签名；文件内容使用每次传输独立的 AES-256-GCM 密钥加密。无需共享口令。</span></div>' +
        '</div>' +
      '</div>',
      footer: '<button class="btn" data-action="close-modal">完成</button>'
    });
    const bindField = document.querySelector('[data-lanim-bind-ip]');
    if (bindField) bindField.value = bindIP;
  }

  /* ---- 头像选择：8 款内置样式 + 本地图片（压缩为 96×96 data URL） ---- */
  function lanimAvatarScope(ip) {
    const l = state.lanim || {};
    if (!ip) return { name: l.username || '我', avatar: l.avatar || '', self: true };
    const contact = (l.contacts || []).find(item => lanimContactKey(item) === ip);
    if (!contact) return null;
    return { name: contact.username || contact.ip, avatar: contact.avatar || '', self: false, contact };
  }
  function lanimAvatarModalBody(ip) {
    const scope = lanimAvatarScope(ip);
    const presets = Pages._lanIM_avatarPresets || [];
    const grid = presets.map((item, index) =>
      '<button class="lanim-avatar-pick' + (scope.avatar === 'preset:' + index ? ' selected' : '') + '" data-action="lanim-avatar-preset" data-preset="' + index + '" data-ip="' + esc(ip) + '" title="' + esc(item.name) + '">' +
        '<span class="lanim-avatar preset" style="--av-h:' + item.hue + '">' + item.svg + '</span>' +
        '<span class="lanim-avatar-pick-name">' + esc(item.name) + '</span>' +
      '</button>').join('');
    return '<div class="lanim-avatar-modal" data-lanim-avatar-modal data-ip="' + esc(ip) + '">' +
      '<div class="lanim-avatar-current">' +
        '<span class="lanim-avatar-preview" data-lanim-avatar-preview>' + Pages._lanIM_avatarHtml(scope.avatar, scope.name) + '</span>' +
        '<div><b>' + esc(scope.name) + '</b>' +
          '<p class="mini-note" style="margin:4px 0 0">' + (scope.self ? '本机名片头像，会广播给所有设备' : '仅为该联系人设置本机显示的头像') + '</p></div>' +
      '</div>' +
      '<div class="lanim-avatar-grid">' + grid + '</div>' +
      '<div class="lanim-avatar-actions">' +
        '<label class="btn sm">' + icon('image') + '上传图片' +
          '<input type="file" accept="image/png,image/jpeg,image/webp" data-role="lanim-avatar-file" data-ip="' + esc(ip) + '" hidden></label>' +
        '<button class="btn sm ghost" data-action="lanim-avatar-clear" data-ip="' + esc(ip) + '">' + icon('refresh') + '恢复默认</button>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:10px">' + icon('info') +
        '<span>支持 PNG / JPEG / WebP，自动裁剪压缩为 96×96；不设置时按名字生成字母头像。</span></div>' +
    '</div>';
  }
  function openLanimAvatarModal(ip, fromSettings) {
    const scope = lanimAvatarScope(ip);
    if (!scope) { toast('联系人不存在', '该设备已不在联系人列表中', 'warn'); return; }
    openModal({
      title: scope.self ? '设置我的头像' : '设置联系人头像',
      sub: scope.name + (scope.self ? '' : ' · ' + scope.contact.ip),
      narrow: true,
      body: lanimAvatarModalBody(ip),
      footer: '<button class="btn" data-action="close-modal">完成</button>',
      onClose: fromSettings ? () => openLanimSettingsModal() : null
    });
  }
  function updateLanimAvatarModal(ip) {
    const wrap = document.querySelector('[data-lanim-avatar-modal]');
    if (!wrap || wrap.dataset.ip !== ip) return;
    const scope = lanimAvatarScope(ip);
    if (!scope) return;
    const preview = wrap.querySelector('[data-lanim-avatar-preview]');
    if (preview) preview.innerHTML = Pages._lanIM_avatarHtml(scope.avatar, scope.name);
    wrap.querySelectorAll('[data-action="lanim-avatar-preset"]').forEach(btn => {
      btn.classList.toggle('selected', scope.avatar === 'preset:' + btn.dataset.preset);
    });
    const selfPreview = document.querySelector('[data-lanim-self-avatar]');
    if (selfPreview && !ip) selfPreview.innerHTML = Pages._lanIM_avatarHtml(scope.avatar, scope.name);
  }
  const lanimAvatarRequests = new Map();
  function saveLanimAvatar(ip, value) {
    const scope = lanimAvatarScope(ip);
    if (!scope) return;
    const key = ip || 'self';
    const request = (lanimAvatarRequests.get(key) || 0) + 1;
    lanimAvatarRequests.set(key, request);
    if (scope.self) state.lanim.avatar = value;
    else scope.contact.avatar = value;
    updateLanimAvatarModal(ip);
    if (state.page === 'lanim') render({ preserveFocus: true, patch: true, live: true });
    if (!isReal) { toast('头像已更新', '演示模式仅在当前预览会话内生效', 'ok'); return; }
    const call = scope.self
      ? callReal('lanim.updateConfig', { avatar: value }, { silent: true })
      : callReal('lanim.setContactAvatar', { ip, avatar: value }, { silent: true });
    call.then(result => {
      if (request !== lanimAvatarRequests.get(key)) return;
      if (result && result.ok) {
        toast('头像已更新', scope.self ? '新头像已随名片广播' : '联系人头像已保存', 'ok');
      } else {
        updateLanimAvatarModal(ip);
        if (state.page === 'lanim') render({ preserveFocus: true, patch: true, live: true });
        toast('头像保存失败', (result && result.error) || '引擎未响应', 'error');
      }
      /* 失败不恢复旧快照；重新读取服务端，避免较新的成功结果被旧回滚覆盖。 */
      refreshLanimState();
    });
  }
  function readLanimAvatarFile(file, ip) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('图片格式不支持', '请选择 PNG / JPEG / WebP 图片', 'warn'); return; }
    if (file.size > 8 * 1024 * 1024) { toast('图片过大', '请选择 8MB 以内的图片', 'warn'); return; }
    const reader = new FileReader();
    reader.onerror = () => toast('图片读取失败', '请换一张图片重试', 'error');
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => toast('图片解析失败', '文件可能已损坏', 'error');
      img.onload = () => {
        try {
          const size = 96;
          const canvas = document.createElement('canvas');
          canvas.width = size; canvas.height = size;
          const ctx = canvas.getContext('2d');
          const scale = Math.max(size / img.width, size / img.height);
          const w = img.width * scale, h = img.height * scale;
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          let url = canvas.toDataURL('image/png');
          if (url.length > 120000) url = canvas.toDataURL('image/jpeg', 0.82);
          if (url.length > 120000) url = canvas.toDataURL('image/jpeg', 0.6);
          if (url.length > 120000) { toast('图片仍然过大', '请换一张更简单的图片', 'warn'); return; }
          saveLanimAvatar(ip, url);
        } catch (err) {
          toast('图片处理失败', (err && err.message) || String(err), 'error');
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  }

  /* 共享页图标：整图缩进 128×128 透明画布（contain，不裁切 logo），
     结果作为 data URL 进配置草稿，随「保存配置」落盘。 */
  function readShareLogoFile(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(file.type || '')) {
      toast('图片格式不支持', '请选择 PNG / JPG / WebP / GIF / BMP / ICO / SVG 图片', 'warn');
      return;
    }
    if (file.size > 4 * 1024 * 1024) { toast('图片过大', '请选择 4MB 以内的图片', 'warn'); return; }
    const reader = new FileReader();
    reader.onerror = () => toast('图片读取失败', '请换一张图片重试', 'error');
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => toast('图片解析失败', '文件可能已损坏或格式不受支持', 'error');
      img.onload = () => {
        try {
          const size = 128;
          const canvas = document.createElement('canvas');
          canvas.width = size; canvas.height = size;
          const ctx = canvas.getContext('2d');
          const scale = Math.min(size / (img.width || size), size / (img.height || size));
          const w = Math.max(1, Math.round((img.width || size) * scale));
          const h = Math.max(1, Math.round((img.height || size) * scale));
          ctx.drawImage(img, Math.round((size - w) / 2), Math.round((size - h) / 2), w, h);
          const url = canvas.toDataURL('image/png');
          setServiceDraftField('logo', url);
          refreshServiceConfigModal();
          toast('页面图标已更新', '点击「保存配置」后共享页生效', 'ok');
        } catch (err) {
          toast('图片处理失败', (err && err.message) || String(err), 'error');
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  }

  function openAddContactModal() {
    const port = Number(state.lanim && state.lanim.port) || 2425;
    openModal({
      title: '添加联系人',
      sub: '先探测对方控制端口，探测成功后才会写入联系人',
      narrow: true,
      body: '<div class="field"><label class="field-label">IP 地址</label>' +
        '<input class="input" type="text" id="lanim-add-ip" placeholder="192.168.1.100" autofocus></div>' +
        '<div class="field" style="margin-top:10px"><label class="field-label">对方发现端口</label>' +
        '<input class="input" type="number" min="1024" max="64998" id="lanim-add-port" value="' + port + '">' +
        '<div class="mini-note" style="margin-top:6px">' + icon('info') + '<span>控制端口为该端口 +1；对方改过端口时请填写其发现端口</span></div></div>' +
        '<div class="lanim-add-status" id="lanim-add-status"></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button>' +
        '<button class="btn primary" data-action="lanim-confirm-add">' + icon('plus') + '探测并添加</button>'
    });
    setTimeout(() => {
      const input = document.getElementById('lanim-add-ip');
      if (input) {
        input.focus();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            confirmAddContact();
          }
        });
      }
    }, 100);
  }

  async function confirmAddContact() {
    const input = document.getElementById('lanim-add-ip');
    const portInput = document.getElementById('lanim-add-port');
    const status = document.getElementById('lanim-add-status');
    const button = document.querySelector('[data-action="lanim-confirm-add"]');
    if (!input) return;
    const ip = input.value.trim();
    if (!ip) {
      if (status) { status.textContent = '请输入 IP 地址'; status.className = 'lanim-add-status error'; }
      return;
    }
    const port = Number(portInput && portInput.value);
    if (portInput && portInput.value !== '' && (!Number.isInteger(port) || port < 1024 || port > 64998)) {
      if (status) { status.textContent = '端口需在 1024-64998 之间'; status.className = 'lanim-add-status error'; }
      return;
    }
    if (!isReal) {
      if (status) { status.textContent = '浏览器预览没有本机引擎，无法探测；请在桌面版中添加。'; status.className = 'lanim-add-status error'; }
      return;
    }
    if (status) { status.textContent = '正在探测 ' + bracketHost(ip) + ':' + (port ? port + 1 : '') + ' …'; status.className = 'lanim-add-status pending'; }
    if (button) button.disabled = true;
    try {
      const params = port ? { ip, port } : { ip };
      const result = await callReal('lanim.addContact', params, { silent: true });
      if (result.ok && result.data && result.data.contact) {
        closeModal();
        toast('联系人已添加', ip + ' · ' + (result.data.contact.username || 'Unknown'), 'ok');
        await refreshLanimState();
      } else {
        const message = (result && result.error) || '对方未响应';
        if (status) { status.textContent = '探测失败：' + message + '，未写入联系人。'; status.className = 'lanim-add-status error'; }
        if (button) button.disabled = false;
      }
    } catch (err) {
      if (status) { status.textContent = '探测失败：' + (err && err.message || String(err)); status.className = 'lanim-add-status error'; }
      if (button) button.disabled = false;
    }
  }

  function setLanimContactStar(ip, starred) {
    if (!isReal) return;
    callReal('lanim.setContactStar', { ip, starred }, { errorTitle: '星标操作失败' }).then(result => {
      if (result.ok) {
        toast(starred ? '已加入星标' : '已取消星标', ip, starred ? 'ok' : 'warn');
        refreshLanimState();
      }
    });
  }

  function toggleLanimContactTrusted(ip) {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const contact = contacts.find(item => lanimContactKey(item) === ip);
    if (!contact) return;
    const trusted = !contact.trusted;
    const apply = () => {
      callReal('lanim.setContactTrusted', { ip, trusted }, { errorTitle: '信任设置失败' }).then(result => {
        if (result.ok) {
          closeModal();
          toast(trusted ? '已信任此设备' : '已取消信任', contact.ip, trusted ? 'ok' : 'warn');
          refreshLanimState();
        }
      });
    };
    if (!trusted) { apply(); return; }
    openConfirm({
      title: '信任此设备并自动接收文件？',
      text: '将按设备指纹信任 ' + (contact.username || contact.ip) + '（' + contact.ip + '）。此后该设备的文件和文件夹会直接保存到默认接收目录，不再弹出确认；文件仍会经过签名、加密和完整性校验。',
      confirmText: '信任并自动接收',
      onConfirm: apply
    });
  }

  function removeLanimContact(ip) {
    openConfirm({
      title: '删除联系人？',
      text: '将删除 ' + ip + ' 及其所有聊天记录。',
      confirmText: '删除',
      danger: true,
      onConfirm: () => {
        callReal('lanim.removeContact', { ip }, { errorTitle: '删除失败' }).then(result => {
          closeModal();
          if (result.ok) {
            toast('联系人已删除', ip, 'warn');
            if (state.lanimSelected === ip) {
              state.lanimSelected = '';
              state.lanimMobileChat = false;
            }
          }
          refreshLanimState();
        });
      }
    });
  }

  function openLanimContactMenu(ip, x, y) {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const contact = contacts.find(item => lanimContactKey(item) === ip);
    if (!contact) return;
    showContextMenuAt(x, y, [
      {
        id: 'lanim-star', label: contact.starred ? '取消星标' : '设为星标',
        icon: contact.starred ? 'star-fill' : 'star', hint: contact.username || contact.ip,
        disabled: !isReal, run: () => setLanimContactStar(ip, !contact.starred)
      },
      {
        id: 'lanim-group', label: '分组 / 移动', icon: 'folder', hint: contact.group || '',
        run: () => openContactGroupModal(ip)
      },
      {
        id: 'lanim-remark', label: contact.remark ? '修改备注' : '添加备注', icon: 'edit',
        hint: contact.remark || '仅本机可见',
        run: () => openContactRemarkModal(ip)
      },
      {
        id: 'lanim-trusted', label: contact.trusted ? '取消信任 / 自动接收' : '信任并自动接收文件',
        icon: 'shield', hint: contact.trusted ? '已按设备指纹信任' : '需再次确认',
        disabled: !isReal, run: () => toggleLanimContactTrusted(ip)
      },
      { sep: true },
      {
        id: 'lanim-batch-remove', label: '批量删除联系人', icon: 'users', hint: '进入勾选模式',
        run: () => { state.lanimSelectMode = true; state.lanimSelection = [ip]; render(); }
      },
      { id: 'lanim-delete', label: '删除联系人', icon: 'trash', danger: true, run: () => removeLanimContact(ip) }
    ]);
  }

  function openLanimContactContextMenu(event) {
    const row = event.target instanceof Element ? event.target.closest('.lanim-contact') : null;
    if (!row) return false;
    event.preventDefault();
    if (row.dataset.groupId) openLanimGroupMenu(row.dataset.groupId, event.clientX, event.clientY);
    else if (row.dataset.ip) openLanimContactMenu(row.dataset.ip, event.clientX, event.clientY);
    else return false;
    return true;
  }

  function openContactGroupModal(ip) {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const contact = contacts.find(item => lanimContactKey(item) === ip);
    if (!contact) return;
    const groups = Array.from(new Set(contacts.map(item => item.group).filter(Boolean)));
    openModal({
      title: '联系人分组',
      sub: contact.username + ' · ' + contact.ip,
      narrow: true,
      body: '<div class="field"><label class="field-label">分组名称</label>' +
        '<input class="input" type="text" maxlength="24" id="lanim-group-input" value="' + esc(contact.group || '') + '" placeholder="留空表示不分组" list="lanim-group-list">' +
        '<datalist id="lanim-group-list">' + groups.map(group => '<option value="' + esc(group) + '"></option>').join('') + '</datalist>' +
        '<div class="mini-note" style="margin-top:6px">' + icon('info') + '<span>星标联系人固定在“星标联系人”分组；这里用于普通联系人分组与移动。</span></div></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button>' +
        '<button class="btn primary" data-action="lanim-confirm-group" data-ip="' + esc(ip) + '">' + icon('check') + '保存分组</button>'
    });
    setTimeout(() => {
      const input = document.getElementById('lanim-group-input');
      if (input) {
        input.focus();
        input.select();
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const button = document.querySelector('[data-action="lanim-confirm-group"]');
            if (button) button.click();
          }
        });
      }
    }, 100);
  }

  /* 备注只写本机：名片用户名是对端自己起的，重命名只能改本地的显示口径。 */
  function openContactRemarkModal(ip) {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const contact = contacts.find(item => lanimContactKey(item) === ip);
    if (!contact) return;
    const name = typeof Pages !== 'undefined' && Pages._lanIM_displayName ? Pages._lanIM_displayName(contact) : (contact.username || contact.ip);
    openModal({
      title: '联系人备注',
      sub: name + ' · ' + contact.ip,
      narrow: true,
      body: '<div class="field"><label class="field-label">备注名</label>' +
        '<input class="input" type="text" maxlength="24" id="lanim-remark-input" value="' + esc(contact.remark || '') + '" placeholder="例如：机房跳板机 / 张工的工作台">' +
        '<div class="mini-note" style="margin-top:6px">' + icon('info') +
        '<span>备注只保存在本机，会话列表、聊天标题和提醒都会优先显示它；对方改名或换 IP 都不会覆盖。留空即恢复显示名片名 ' +
        esc(contact.username || contact.ip) + '。</span></div></div>',
      footer: '<button class="btn" data-action="close-modal">取消</button>' +
        (contact.remark ? '<button class="btn ghost" data-action="lanim-save-remark" data-ip="' + esc(ip) + '" id="lanim-remark-clear">清除备注</button>' : '') +
        '<button class="btn primary" data-action="lanim-save-remark" data-ip="' + esc(ip) + '">' + icon('check') + '保存备注</button>'
    });
    setTimeout(() => {
      const input = document.getElementById('lanim-remark-input');
      if (!input) return;
      input.focus();
      input.select();
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const buttons = document.querySelectorAll('[data-action="lanim-save-remark"]');
          const save = buttons[buttons.length - 1];
          if (save) save.click();
        }
      });
    }, 100);
  }

  function deleteLanimSelectedContacts() {
    const keys = Array.isArray(state.lanimSelection) ? state.lanimSelection.filter(Boolean) : [];
    if (!keys.length) {
      toast('先勾选联系人', '在会话列表里选中要删除的设备，再点“删除所选”。', 'warn');
      return;
    }
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const picked = contacts.filter(item => keys.indexOf(lanimContactKey(item)) !== -1);
    const names = picked.slice(0, 4).map(item => {
      const display = typeof Pages !== 'undefined' && Pages._lanIM_displayName ? Pages._lanIM_displayName(item) : (item.username || item.ip);
      return display + '（' + item.ip + '）';
    });
    openConfirm({
      title: '批量删除 ' + keys.length + ' 个联系人？',
      text: names.join('、') + (picked.length > 4 ? ' 等 ' + picked.length + ' 个设备' : '') +
        '。聊天记录与待发送队列会一并删除；删除按设备指纹记账，对方换 IP 或重新广播也不会自动回来，需要时在“添加设备”里重新添加。',
      confirmText: '删除 ' + keys.length + ' 个',
      danger: true,
      onConfirm: () => {
        callReal('lanim.removeContacts', { targets: keys }, { errorTitle: '批量删除失败' }).then(result => {
          closeModal();
          if (!result.ok) { refreshLanimState(); return; }
          const data = result.data || {};
          const removed = Array.isArray(data.removed) ? data.removed : [];
          const failed = Array.isArray(data.failed) ? data.failed : [];
          state.lanimSelection = [];
          state.lanimSelectMode = false;
          const selected = state.lanimSelected;
          if (selected && removed.some(item => item.ip === selected || item.deviceId === selected || keys.indexOf(selected) !== -1)) {
            state.lanimSelected = '';
            state.lanimMobileChat = false;
          }
          toast(removed.length + ' 个联系人已删除',
            failed.length ? failed.length + ' 个未找到（可能已下线或被删除）' : '聊天记录与待发送队列已一并清理',
            failed.length ? 'warn' : 'ok');
          refreshLanimState();
        });
      }
    });
  }

  function handleFileRequest(data) {
    const bytes = Number(data.fileSize) || 0;
    const sizeText = bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(2) + ' MB' : (bytes / 1024).toFixed(1) + ' KB';
    const count = Number(data.fileCount) || 1;
    const kind = data.isFolder ? '文件夹' : '文件';
    const rows = '<div class="card" style="padding:16px;background:var(--surface-2)">' +
      '<div style="font-size:13px;font-weight:600;margin-bottom:8px">' + icon(data.isFolder ? 'folder' : 'file') + ' ' + esc(data.fileName) + '</div>' +
      '<div class="mini-note">类型：' + kind + (count > 1 ? ' · ' + count + ' 个文件' : '') + '</div>' +
      '<div class="mini-note">大小：' + sizeText + '</div>' +
      (count === 1 && data.files && data.files[0] && data.files[0].sha256
        ? '<div class="mini-note mono">SHA-256：' + esc(data.files[0].sha256) + '</div>'
        : (data.fileHash ? '<div class="mini-note mono">清单 SHA-256：' + esc(data.fileHash) + '</div>' : '')) +
      '</div>';
    openModal({
      title: '接收' + kind,
      sub: '来自 ' + (data.from_user || '未知设备') + ' (' + data.from_ip + ')',
      narrow: true,
      body: '<div class="field">' + rows + '</div>',
      footer: '<button class="btn" data-action="lanim-ignore-file" data-transfer-id="' + esc(data.transferId) + '">忽略</button>' +
        '<button class="btn" data-action="lanim-reject-file" data-transfer-id="' + esc(data.transferId) + '">拒绝</button>' +
        '<button class="btn primary" data-action="lanim-accept-file" data-transfer-id="' + esc(data.transferId) +
          '" data-file-name="' + esc(data.fileName) + '" data-is-folder="' + (data.isFolder ? '1' : '0') + '">' + icon('download') + '接收</button>'
    });
  }

  async function handleAcceptFile(transferId, fileName, isFolder) {
    closeModal();
    acknowledgeLanimAttention({ kind: 'file', transferId });
    if (!isReal) {
      toast('演示模式', '浏览器预览不支持文件接收', 'warn');
      return;
    }
    try {
      const pathResult = isFolder
        ? await callReal('lanim.chooseSaveDir', {}, { errorTitle: '选择保存位置失败' })
        : await callReal('lanim.chooseSavePath', { fileName }, { errorTitle: '选择保存路径失败' });
      if (pathResult.ok && pathResult.data && pathResult.data.path) {
        const result = await callReal('lanim.acceptFile', { transferId, savePath: pathResult.data.path }, { errorTitle: '接收文件失败' });
        if (result.ok) {
          toast('开始接收' + (isFolder ? '文件夹' : '文件'), fileName, 'ok');
          refreshLanimState();
        }
      }
    } catch (err) {
      console.error('acceptFile failed:', err);
    }
  }

  async function handleRejectFile(transferId) {
    closeModal();
    acknowledgeLanimAttention({ kind: 'file', transferId });
    if (!isReal) return;
    try {
      await callReal('lanim.rejectFile', { transferId }, { errorTitle: '拒绝文件失败' });
      toast('已拒绝文件传输', '', 'warn');
      refreshLanimState();
    } catch (err) {
      console.error('rejectFile failed:', err);
    }
  }

  function handleIgnoreFile(transferId) {
    void handleRejectFile(transferId);
  }

  const lanimTransferActions = new Set();
  async function handleTransferAction(action, transferId) {
    if (!isReal) { toast('演示模式', '浏览器预览不支持传输管理。', 'warn'); return; }
    if (!transferId || lanimTransferActions.has(transferId)) return;
    lanimTransferActions.add(transferId);
    const fromHistory = !!document.querySelector('[data-lanim-transfer-history-list]');
    try {
      let method;
      let params = { transferId };
      let message;
      if (action === 'pause') { method = 'lanim.pauseTransfer'; message = '传输已暂停'; }
      else if (action === 'resume') { method = 'lanim.resumeTransfer'; message = '正在继续传输'; }
      else if (action === 'cancel') { method = 'lanim.cancelTransfer'; message = '传输已取消'; }
      else if (action === 'retry') { method = 'lanim.retryTransfer'; message = '已重新发起传输'; }
      else if (action === 'open-file' || action === 'open-directory') {
        method = 'lanim.openTransfer';
        params.kind = action === 'open-file' ? 'file' : 'directory';
        message = action === 'open-file' ? '已打开文件' : '已打开目录';
      } else return;
      const result = await callReal(method, params, { errorTitle: '传输操作失败' });
      if (!result.ok) return;
      if (fromHistory) closeModal();
      toast('局域网传输', message, 'ok');
      refreshLanimState();
    } finally {
      lanimTransferActions.delete(transferId);
    }
  }

  function openLanimTransferHistory() {
    const contacts = (state.lanim && state.lanim.contacts) || [];
    const contact = contacts.find(item => lanimContactKey(item) === state.lanimSelected) || null;
    const transfers = ((state.lanim && state.lanim.transfers) || []).filter(item => {
      if (!contact) return true;
      if (contact.fingerprint && item.peerFingerprint) return item.peerFingerprint === contact.fingerprint;
      return item.peer === contact.ip;
    });
    if (transfers.length === 0) {
      toast('传输记录', '当前联系人还没有传输记录', 'info');
      return;
    }
    const renderCard = Pages._lanIM_transferCard;
    openModal({
      title: '传输记录',
      sub: (contact ? contact.username || contact.ip : '全部联系人') + ' · ' + transfers.length + ' 个任务',
      body: '<div class="lanim-transfer-history" data-lanim-transfer-history-list>' +
        transfers.map(item => renderCard ? renderCard(item) : '<div class="mini-note">' + esc(item.fileName || '文件') + '</div>').join('') + '</div>',
      footer: '<button class="btn" data-action="close-modal">关闭</button>'
    });
  }

  function upsertLanimTransfer(data) {
    if (!state.lanim) state.lanim = {};
    if (!Array.isArray(state.lanim.transfers)) state.lanim.transfers = [];
    const list = state.lanim.transfers;
    const index = list.findIndex(item => item.transferId === data.transferId);
    const base = index >= 0 ? list[index] : {};
    const transferred = data.transferred != null ? data.transferred
      : (data.received != null ? data.received : (data.sent != null ? data.sent : (base.transferred || 0)));
    const merged = Object.assign({}, base, {
      transferId: data.transferId,
      direction: data.direction || data.type || base.direction,
      fileName: data.fileName || base.fileName,
      isFolder: data.isFolder != null ? data.isFolder : base.isFolder,
      fileCount: data.fileCount != null ? data.fileCount : base.fileCount,
      peer: data.contactIP || data.peer || base.peer || state.lanimSelected,
      peerName: data.peerName || base.peerName,
      peerFingerprint: data.peerFingerprint || data.senderFingerprint || base.peerFingerprint || '',
      totalSize: data.totalSize != null ? data.totalSize : base.totalSize,
      transferred,
      total: data.total != null ? data.total : (data.totalSize != null ? data.totalSize : (base.total || 0)),
      percent: data.percent != null ? data.percent : base.percent,
      speed: data.speed != null ? data.speed : base.speed,
      etaSeconds: data.etaSeconds !== undefined ? data.etaSeconds : base.etaSeconds,
      error: data.error || base.error || '',
      pauseSource: data.pauseSource || base.pauseSource || '',
      recoverable: data.recoverable != null ? data.recoverable : base.recoverable,
      canPause: data.canPause != null ? data.canPause : base.canPause,
      canResume: data.canResume != null ? data.canResume : base.canResume,
      canCancel: data.canCancel != null ? data.canCancel : base.canCancel,
      canRetry: data.canRetry != null ? data.canRetry : base.canRetry,
      canOpen: data.canOpen != null ? data.canOpen : base.canOpen,
      canOpenFile: data.canOpenFile != null ? data.canOpenFile : base.canOpenFile,
      canOpenDirectory: data.canOpenDirectory != null ? data.canOpenDirectory : base.canOpenDirectory,
      sourcePath: data.sourcePath || base.sourcePath || '',
      savedPath: data.savedPath || base.savedPath || '',
      updatedAt: data.updatedAt || base.updatedAt,
      status: data.status || base.status || 'transferring'
    });
    if (index >= 0) list[index] = merged;
    else list.push(merged);
  }

  function handleFileProgress(data) {
    upsertLanimTransfer(data);
    if (state.page === 'lanim') {
      scheduleRealRender(['lanim']);
    }
  }

  function handleFileComplete(data) {
    upsertLanimTransfer(Object.assign({}, data, { status: 'complete', percent: 100 }));
    const direction = data.direction === 'receive' ? '接收' : '发送';
    const name = data.fileName || '文件';
    const savedPath = data.savedPath ? ' · ' + data.savedPath : '';
    const verified = data.verified === false ? ' · SHA-256 校验不一致' : '';
    toast('文件' + direction + '完成', name + savedPath + verified, data.verified === false ? 'warn' : 'ok');
    /* 引擎同时写了会话记录并推 lanim.message；这里再按指纹兜底刷新一次，
       避免事件先后顺序导致气泡晚一帧出现。 */
    const key = String(data.peerFingerprint || data.contactIP || '');
    const selected = ((state.lanim && state.lanim.contacts) || []).find(item => lanimContactKey(item) === state.lanimSelected);
    const selectedKeys = selected ? [lanimContactKey(selected), selected.fingerprint, selected.deviceId, selected.ip]
      .concat(selected.addresses || []) : [];
    if (state.page === 'lanim' && key && selectedKeys.indexOf(key) !== -1) {
      refreshLanimMessages(state.lanimSelected, true, true);
    }
    refreshLanimState();
  }

  function handleFileError(data) {
    const status = ['interrupted', 'paused', 'failed', 'cancelled', 'expired', 'rejected'].includes(data.status)
      ? data.status
      : (data.recoverable ? 'interrupted' : 'failed');
    upsertLanimTransfer(Object.assign({}, data, { status }));
    acknowledgeLanimAttention({ kind: 'file', transferId: data.transferId });
    toast('文件传输错误', data.error || '未知错误', 'danger');
    refreshLanimState();
  }

  /* ---------------- Boot ---------------- */

  const initial = parseHash();
  state.page = initial;
  if (location.hash !== '#/' + initial) {
    try { history.replaceState(null, '', '#/' + initial); } catch (e) { location.hash = '#/' + initial; }
  }
  hydrateShellIcons();
  if (!isReal) applyDemoScope();
  syncBindConfigFromAdapter(true);
  render({ resetScroll: true });
  /* Real builds must read this machine first: adapters, routes, sockets and
     services all come from the local engine, never from the demo catalogue. */
  bootRealEngine();
  if (isReal) {
    /* 预热名片与端口，避免首次进入局域网通讯页时表单先渲染为空。 */
    setTimeout(() => { refreshLanimState(); }, 600);
    if (initial === 'speedtest') { refreshSpeedtestState(); refreshSpeedtestHistory(); }
  }

  window.IPOP = { state, render, navigate, toast, setCapture };
})();
