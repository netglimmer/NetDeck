/* NetDeck — controllers for path diagnostics, SNMP, protocol probe and the
   capture analysis panel. Runs after app.js: the core shell owns navigation and
   the telemetry loop, this file only reacts to actions/events on its own pages
   and never mutates unrelated state. */
(function () {
  'use strict';

  const IPOP = window.IPOP;
  if (!IPOP) return;
  const state = IPOP.state;
  const bridge = window.ipopReal;

  const TRACE_ROLES = new Set([
    'trace-target', 'trace-hops', 'trace-probes', 'trace-interval',
    'trace-timeout', 'trace-family', 'trace-names', 'trace-stopmode'
  ]);
  const SNMP_ROLES = new Set([
    'snmp-host', 'snmp-port', 'snmp-version', 'snmp-community', 'snmp-operation',
    'snmp-timeout', 'snmp-retries', 'snmp-oid', 'snmp-trap-host', 'snmp-trap-port',
    'snmp-sec-level', 'snmp-sec-name', 'snmp-auth-proto', 'snmp-auth-pass',
    'snmp-priv-proto', 'snmp-priv-pass', 'snmp-context', 'snmp-search'
  ]);
  const PROBE_ROLES = new Set([
    'probe-url', 'probe-method', 'probe-timeout', 'probe-insecure',
    'probe-dns-name', 'probe-dns-type', 'probe-dns-timeout', 'probe-dns-servers'
  ]);

  let metaLoading = false;
  let traceTimer = null;
  let trapTimer = null;

  /* ------------------------------------------------------------- helpers */

  function ensureTrace() {
    if (!state.traceUI) {
      state.traceUI = {
        target: '', maxHops: 30, probes: 3, interval: 2000, timeout: 1000,
        family: 0, resolveNames: true, stopOnReach: true, trace: null
      };
    }
    return state.traceUI;
  }
  function ensureSnmp() {
    if (!state.snmpUI) {
      state.snmpUI = {
        tab: 'query', host: '', port: 161, version: 1, community: 'public',
        operation: 'get', timeout: 1500, retries: 1, oid: '1.3.6.1.2.1.1',
        secLevel: 'authNoPriv', secName: '', authProto: 'sha', authPass: '',
        privProto: 'aes', privPass: '', context: '',
        presets: [], protocols: null, mib: null, result: null, error: '', busy: false, traps: null,
        tree: { root: '', expanded: {}, children: {}, selected: '', node: null, path: [], matches: [], term: '', error: '' }
      };
    } else {
      const ui = state.snmpUI;
      if (!Array.isArray(ui.presets)) ui.presets = [];
      if (!ui.tree) ui.tree = { root: '', expanded: {}, children: {}, selected: '', node: null, path: [], matches: [], term: '', error: '' };
      if (!ui.tree.expanded) ui.tree.expanded = {};
      if (!ui.tree.children) ui.tree.children = {};
      if (!Array.isArray(ui.tree.path)) ui.tree.path = [];
      if (!Array.isArray(ui.tree.matches)) ui.tree.matches = [];
    }
    return state.snmpUI;
  }
  function ensureProbe() {
    if (!state.probeUI) state.probeUI = {};
    const ui = state.probeUI;
    if (!ui.http) ui.http = { url: '', method: 'GET', timeout: 8000, allowInsecure: false, result: null, error: '', busy: false };
    if (!ui.dns) ui.dns = { name: '', type: 'A', timeout: 3000, servers: '', result: null, error: '', busy: false };
    return ui;
  }
  function ensureCapture() {
    if (!state.captureUI) {
      state.captureUI = { tab: 'analysis', filter: '', analysis: null, stream: null, object: null, error: '', busy: false };
    }
    return state.captureUI;
  }

  function invoke(method, params) {
    if (!bridge || typeof bridge.invoke !== 'function') {
      return Promise.resolve({ ok: false, error: '真实引擎不可用（浏览器演示模式）' });
    }
    return bridge.invoke(method, params || {}).catch(err => ({
      ok: false, error: (err && err.message) ? err.message : String(err)
    }));
  }

  function paint() {
    if (!IPOP.render || ['trace', 'snmp', 'probe', 'capture'].indexOf(state.page) < 0) return;
    IPOP.render({ patch: true, preserveFocus: true, live: true });
  }

  function scheduleTracePaint() {
    if (state.page !== 'trace' || traceTimer) return;
    traceTimer = setTimeout(() => {
      traceTimer = null;
      if (state.page === 'trace') paint();
    }, 140);
  }
  function scheduleTrapPaint() {
    if (state.page !== 'snmp' || trapTimer) return;
    trapTimer = setTimeout(() => {
      trapTimer = null;
      if (state.page === 'snmp') paint();
    }, 220);
  }

  function fieldValue(role, fallback) {
    const el = document.querySelector('[data-role="' + role + '"]');
    if (!el) return fallback;
    return el.type === 'checkbox' ? Boolean(el.checked) : el.value;
  }
  function numberValue(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function syncTraceOptions(trace) {
    if (!trace || !trace.options) return;
    const ui = ensureTrace();
    const opts = trace.options;
    if (opts.target != null) ui.target = String(opts.target);
    if (opts.maxHops != null) ui.maxHops = Number(opts.maxHops);
    if (opts.probes != null) ui.probes = Number(opts.probes);
    if (opts.interval != null) ui.interval = Number(opts.interval);
    if (opts.timeout != null) ui.timeout = Number(opts.timeout);
    if (opts.family != null) ui.family = Number(opts.family) === 6 ? 6 : Number(opts.family) === 4 ? 4 : 0;
    if (opts.resolveNames != null) ui.resolveNames = opts.resolveNames !== false;
    if (opts.stopOnReach != null) ui.stopOnReach = opts.stopOnReach !== false;
  }

  function failedTrace(message, params) {
    return {
      running: false, stopping: false, error: message || '路径探测失败',
      target: (params && params.target) || '', resolved: '', family: 0,
      startedAt: 0, stoppedAt: Date.now(), rounds: 0, targetReached: false,
      stopReason: '', elapsedMs: 0, options: params || {}, hops: []
    };
  }

  function failTrace(message, params) {
    const ui = ensureTrace();
    ui.trace = failedTrace(message, params);
    IPOP.toast('路径探测失败', message || '未知错误', 'danger');
    paint();
  }

  /* -------------------------------------------------------------- actions */

  async function traceStart() {
    const ui = ensureTrace();
    const target = String(fieldValue('trace-target', ui.target) || '').trim();
    if (!target) {
      IPOP.toast('缺少目标', '请输入目标地址或域名，例如 192.168.82.32。', 'warn');
      return;
    }
    const params = {
      target,
      maxHops: numberValue(fieldValue('trace-hops', ui.maxHops), 30),
      probes: numberValue(fieldValue('trace-probes', ui.probes), 3),
      interval: numberValue(fieldValue('trace-interval', ui.interval), 2000),
      timeout: numberValue(fieldValue('trace-timeout', ui.timeout), 1000),
      family: numberValue(fieldValue('trace-family', ui.family), 0),
      resolveNames: Boolean(fieldValue('trace-names', ui.resolveNames !== false)),
      stopOnReach: String(fieldValue('trace-stopmode', ui.stopOnReach === false ? 'always' : 'reach')) !== 'always'
    };
    ui.target = target;
    const result = await invoke('trace.start', params);
    if (result && result.ok) {
      ui.trace = result.data;
      syncTraceOptions(result.data);
      paint();
    } else {
      failTrace(result && result.error, params);
    }
  }

  async function traceStop() {
    const result = await invoke('trace.stop');
    if (result && result.ok) {
      ensureTrace().trace = result.data;
      syncTraceOptions(result.data);
      paint();
    } else {
      IPOP.toast('停止失败', (result && result.error) || '无法停止路径探测', 'danger');
    }
  }

  function refreshTrace() {
    invoke('trace.state').then(result => {
      if (!result || !result.ok || !result.data) return;
      const ui = ensureTrace();
      ui.trace = result.data;
      if (!result.data.running) syncTraceOptions(result.data);
      if (state.page === 'trace') paint();
    });
  }

  function readSnmpTarget() {
    const ui = ensureSnmp();
    const rawVersion = numberValue(fieldValue('snmp-version', ui.version), 1);
    const version = rawVersion === 3 ? 3 : (rawVersion === 0 ? 0 : 1);
    const form = {
      host: String(fieldValue('snmp-host', ui.host) || '').trim(),
      port: numberValue(fieldValue('snmp-port', ui.port), 161),
      version,
      community: String(fieldValue('snmp-community', ui.community == null ? 'public' : ui.community) || ''),
      timeout: numberValue(fieldValue('snmp-timeout', ui.timeout), 1500),
      retries: numberValue(fieldValue('snmp-retries', ui.retries == null ? 1 : ui.retries), 1)
    };
    if (version !== 3) return form;
    form.securityLevel = String(fieldValue('snmp-sec-level', ui.secLevel) || 'authNoPriv');
    form.securityName = String(fieldValue('snmp-sec-name', ui.secName) || '').trim();
    form.contextName = String(fieldValue('snmp-context', ui.context) || '').trim();
    if (form.securityLevel !== 'noAuthNoPriv') {
      form.authProtocol = String(fieldValue('snmp-auth-proto', ui.authProto) || 'sha');
      form.authPassphrase = String(fieldValue('snmp-auth-pass', ui.authPass) || '');
    }
    if (form.securityLevel === 'authPriv') {
      form.privProtocol = String(fieldValue('snmp-priv-proto', ui.privProto) || 'aes');
      form.privPassphrase = String(fieldValue('snmp-priv-pass', ui.privPass) || '');
    }
    return form;
  }

  /* 提示里用界面上看到的算法全名，别把 SHA-256 写成 sha256。 */
  function snmpProtoLabel(kind, id) {
    const list = ((ensureSnmp().protocols || {})[kind]) || [];
    const hit = list.find(item => item && item.id === id);
    return hit ? hit.label : String(id || '');
  }

  /* 必填项由版本与安全级别决定：v3 不再要求团体名，v1/v2c 不需要用户名。 */
  function snmpTargetProblem(form) {
    if (!form.host) return ['缺少设备地址', '请输入 SNMP 设备的主机名或 IP。'];
    if (form.version !== 3) {
      if (!form.community) return ['缺少团体名', '请输入只读团体名（默认 public）。'];
      return null;
    }
    if (!form.securityName) return ['缺少 SNMPv3 用户名', 'authNoPriv / authPriv 需要设备上 createUser 定义的用户名。'];
    if (form.securityLevel !== 'noAuthNoPriv' && !form.authPassphrase) {
      return ['缺少认证口令', snmpProtoLabel('auth', form.authProtocol) + ' 需要至少 8 个字符的认证口令。'];
    }
    if (form.securityLevel === 'authPriv' && !form.privPassphrase) {
      return ['缺少加密口令', snmpProtoLabel('priv', form.privProtocol) + ' 需要至少 8 个字符的加密口令。'];
    }
    return null;
  }

  function parseOidList(raw) {
    return String(raw == null ? '' : raw)
      .split(/[\s,;]+/)
      .map(item => item.trim())
      .filter(Boolean);
  }

  function finishSnmp(result, form) {
    const ui = ensureSnmp();
    ui.busy = false;
    if (!result || !result.ok) {
      ui.error = (result && result.error) || 'SNMP 查询失败';
      ui.result = null;
      IPOP.toast('SNMP 查询失败', ui.error, 'danger');
      paint();
      return;
    }
    ui.error = '';
    ui.result = result.data || null;
    if (ui.result) {
      ui.result.host = ui.result.host || form.host;
      ui.result.mode = ui.result.mode === 'table' ? 'table' : (ui.result.operation === 'walk' ? 'walk' : 'get');
    }
    paint();
  }

  async function snmpQuery(overrides) {
    const ui = ensureSnmp();
    if (ui.busy) return;
    const forced = overrides || {};
    const form = readSnmpTarget();
    const operation = String(forced.operation || fieldValue('snmp-operation', ui.operation) || 'get');
    const oids = parseOidList(forced.oid == null ? fieldValue('snmp-oid', ui.oid) : forced.oid);
    const problem = snmpTargetProblem(form);
    if (problem) {
      IPOP.toast(problem[0], problem[1], 'warn');
      return;
    }
    if (operation === 'walk' && !oids.length) {
      IPOP.toast('缺少根 OID', 'WALK 需要一个根 OID，例如 1.3.6.1.2.1.2.2。', 'warn');
      return;
    }
    ui.busy = true;
    ui.error = '';
    paint();
    const params = Object.assign({}, form, { operation });
    if (operation === 'walk') params.oid = oids[0] || '1.3.6.1.2.1.1';
    else params.oids = oids.length ? oids : ['1.3.6.1.2.1.1.1.0'];
    const result = await invoke('snmp.query', params);
    finishSnmp(result, form);
  }

  async function snmpPreset(preset) {
    const ui = ensureSnmp();
    if (ui.busy || !preset) return;
    const form = readSnmpTarget();
    const problem = snmpTargetProblem(form);
    if (problem) {
      IPOP.toast(problem[0], problem[1], 'warn');
      return;
    }
    ui.busy = true;
    ui.error = '';
    paint();
    const result = await invoke('snmp.preset', Object.assign({}, form, { preset, maxRows: 1000 }));
    finishSnmp(result, form);
  }

  /* 树上选中表/条目节点时按列展开成表格，参数与预设走同一套目标字段。 */
  async function snmpTableRun(oid) {
    const ui = ensureSnmp();
    if (ui.busy || !oid) return;
    const form = readSnmpTarget();
    const problem = snmpTargetProblem(form);
    if (problem) {
      IPOP.toast(problem[0], problem[1], 'warn');
      return;
    }
    ui.busy = true;
    ui.error = '';
    paint();
    const result = await invoke('snmp.table', Object.assign({}, form, { oid, maxRows: 500 }));
    finishSnmp(result, form);
  }

  function loadMeta() {
    const ui = ensureSnmp();
    if (metaLoading) return;
    metaLoading = true;
    invoke('snmp.meta').then(result => {
      metaLoading = false;
      if (!result || !result.ok || !result.data) return;
      const data = result.data;
      if (Array.isArray(data.presets)) ui.presets = data.presets;
      ui.protocols = data.protocols || ui.protocols;
      ui.mib = data.mib || ui.mib;
      const tree = ui.tree;
      if (data.tree && data.tree.oid) {
        tree.root = data.tree.oid;
        tree.children[tree.root] = Array.isArray(data.tree.children) ? data.tree.children : [];
        tree.expanded[tree.root] = true;
        if (!tree.children[tree.root].length) tree.error = '离线 MIB 数据不可用';
      }
      if (state.page === 'snmp') paint();
    }).catch(() => { metaLoading = false; });
  }

  function treeState() {
    const ui = ensureSnmp();
    if (!ui.tree.root && ui.mib && ui.mib.root) ui.tree.root = ui.mib.root;
    return ui.tree;
  }

  async function treeLoad(oid, options) {
    const tree = treeState();
    const target = String(oid || tree.root || '');
    const result = await invoke('snmp.tree', { oid: target });
    if (!result || !result.ok || !result.data) {
      tree.error = (result && result.error) || 'MIB 树读取失败';
      paint();
      return null;
    }
    tree.error = '';
    const data = result.data;
    tree.children[data.oid] = Array.isArray(data.children) ? data.children : [];
    if (!options || options.select !== false) {
      tree.selected = data.oid;
      tree.node = data.node || null;
      tree.path = Array.isArray(data.path) ? data.path : [];
    }
    paint();
    return data;
  }

  async function treeToggle(oid) {
    const tree = treeState();
    if (tree.expanded[oid]) {
      delete tree.expanded[oid];
      paint();
      return;
    }
    tree.expanded[oid] = true;
    if (!Array.isArray(tree.children[oid])) await treeLoad(oid, { select: false });
    else paint();
  }

  /* 搜索结果可能位于未展开的深层，先沿路径把祖先逐个展开再选中。 */
  async function treeReveal(oid) {
    const tree = treeState();
    const arcs = String(oid || '').split('.').filter(Boolean);
    for (let len = 1; len < arcs.length; len += 1) {
      const ancestor = arcs.slice(0, len).join('.');
      tree.expanded[ancestor] = true;
      if (!Array.isArray(tree.children[ancestor])) await treeLoad(ancestor, { select: false });
    }
    await treeLoad(oid);
  }

  async function treeRun(oid, operation) {
    const ui = ensureSnmp();
    if (!oid) return;
    if (operation === 'table') {
      await snmpTableRun(oid);
      return;
    }
    ui.oid = oid;
    ui.operation = operation === 'walk' ? 'walk' : 'get';
    await snmpQuery({ oid, operation: ui.operation });
  }

  async function snmpSearchRun() {
    const tree = treeState();
    const term = String(fieldValue('snmp-search', tree.term) || '').trim();
    tree.term = term;
    if (term.length < 2) {
      tree.matches = [];
      paint();
      return;
    }
    const result = await invoke('snmp.search', { term, limit: 40 });
    if (result && result.ok && result.data) tree.matches = result.data.items || [];
    paint();
  }

  function refreshTraps() {
    invoke('snmp.trapState').then(result => {
      if (!result || !result.ok || !result.data) return;
      ensureSnmp().traps = result.data;
      if (state.page === 'snmp') paint();
    });
  }

  async function trapStart() {
    const ui = ensureSnmp();
    const host = String(fieldValue('snmp-trap-host', (ui.traps && ui.traps.host) || '0.0.0.0') || '0.0.0.0');
    const port = numberValue(fieldValue('snmp-trap-port', (ui.traps && ui.traps.port) || 162), 162);
    const result = await invoke('snmp.trapStart', { host, port });
    if (result && result.ok) {
      ui.traps = result.data;
      paint();
    } else {
      ui.traps = Object.assign({}, ui.traps || {}, { error: (result && result.error) || 'Trap 监听启动失败', running: false });
      IPOP.toast('Trap 监听启动失败', (result && result.error) || '未知错误', 'danger');
      paint();
    }
  }

  async function trapStop() {
    const result = await invoke('snmp.trapStop');
    if (result && result.ok) {
      ensureSnmp().traps = result.data;
      paint();
    } else {
      IPOP.toast('停止失败', (result && result.error) || '无法停止 Trap 监听', 'danger');
    }
  }

  async function trapClear() {
    const result = await invoke('snmp.trapClear');
    if (result && result.ok) {
      ensureSnmp().traps = result.data;
      paint();
    } else {
      IPOP.toast('清空失败', (result && result.error) || '无法清空 Trap 列表', 'danger');
    }
  }

  async function probeHttpRun() {
    const ui = ensureProbe();
    if (ui.http.busy) return;
    const url = String(fieldValue('probe-url', ui.http.url) || '').trim();
    if (!url) {
      IPOP.toast('缺少 URL', '请输入 http(s) URL 或主机名。', 'warn');
      return;
    }
    ui.http.url = url;
    ui.http.method = String(fieldValue('probe-method', ui.http.method) || 'GET');
    ui.http.timeout = numberValue(fieldValue('probe-timeout', ui.http.timeout), 8000);
    ui.http.allowInsecure = Boolean(fieldValue('probe-insecure', ui.http.allowInsecure));
    ui.http.busy = true;
    ui.http.error = '';
    paint();
    const result = await invoke('probe.http', {
      url, method: ui.http.method, timeout: ui.http.timeout, allowInsecure: ui.http.allowInsecure
    });
    ui.http.busy = false;
    if (result && result.ok) {
      ui.http.result = result.data || null;
      ui.http.error = '';
    } else {
      ui.http.error = (result && result.error) || 'HTTP 探测失败';
      IPOP.toast('HTTP 探测失败', ui.http.error, 'danger');
    }
    paint();
  }

  async function probeDnsRun() {
    const ui = ensureProbe();
    if (ui.dns.busy) return;
    const name = String(fieldValue('probe-dns-name', ui.dns.name) || '').trim();
    if (!name) {
      IPOP.toast('缺少域名', '请输入要查询的域名或用于 PTR 的 IP。', 'warn');
      return;
    }
    ui.dns.name = name;
    ui.dns.type = String(fieldValue('probe-dns-type', ui.dns.type) || 'A');
    ui.dns.timeout = numberValue(fieldValue('probe-dns-timeout', ui.dns.timeout), 3000);
    ui.dns.servers = String(fieldValue('probe-dns-servers', ui.dns.servers) || '');
    ui.dns.busy = true;
    ui.dns.error = '';
    paint();
    const result = await invoke('probe.dns', {
      name, type: ui.dns.type, timeout: ui.dns.timeout, servers: ui.dns.servers
    });
    ui.dns.busy = false;
    if (result && result.ok) {
      ui.dns.result = result.data || null;
      ui.dns.error = '';
    } else {
      ui.dns.error = (result && result.error) || 'DNS 查询失败';
      IPOP.toast('DNS 查询失败', ui.dns.error, 'danger');
    }
    paint();
  }

  async function captureAnalyze() {
    const ui = ensureCapture();
    if (ui.busy) return;
    ui.filter = String(fieldValue('capture-analysis-filter', ui.filter) || '');
    ui.busy = true;
    ui.error = '';
    paint();
    const result = await invoke('capture.analyze', { filter: ui.filter, top: 20, objects: true });
    ui.busy = false;
    if (result && result.ok) {
      ui.analysis = result.data || null;
      ui.stream = null;
      ui.object = null;
      ui.error = '';
    } else {
      ui.error = (result && result.error) || '分析失败';
      IPOP.toast('抓包分析失败', ui.error, 'danger');
    }
    paint();
  }

  async function captureFollow(key) {
    const ui = ensureCapture();
    if (!key) return;
    const result = await invoke('capture.stream', { key });
    if (result && result.ok) {
      ui.stream = result.data || null;
      paint();
    } else {
      IPOP.toast('跟随流失败', (result && result.error) || '无法重组该 TCP 流', 'danger');
    }
  }

  async function captureObjectPreview(id) {
    const ui = ensureCapture();
    if (!id) return;
    const result = await invoke('capture.object', { id });
    if (result && result.ok) {
      ui.object = result.data || null;
      paint();
    } else {
      IPOP.toast('对象预览失败', (result && result.error) || '无法提取该对象', 'danger');
    }
  }

  async function captureObjectExport(id) {
    if (!id) return;
    const result = await invoke('capture.exportObject', { id });
    if (result && result.ok) {
      if (result.data && result.data.cancelled) return;
      IPOP.toast('对象已导出', (result.data && result.data.file) || '', 'ok');
    } else {
      IPOP.toast('导出失败', (result && result.error) || '无法导出对象', 'danger');
    }
  }

  /* --------------------------------------------------------------- events */

  document.addEventListener('click', event => {
    const el = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!el) return;
    const action = el.getAttribute('data-action');
    const preset = el.getAttribute('data-preset');
    const id = el.getAttribute('data-id');
    const key = el.getAttribute('data-key');
    switch (action) {
      case 'trace-start': event.preventDefault(); traceStart(); break;
      case 'trace-stop': event.preventDefault(); traceStop(); break;
      case 'snmp-tab':
        event.preventDefault();
        ensureSnmp().tab = el.getAttribute('data-tab') === 'trap' ? 'trap' : 'query';
        if (state.snmpUI.tab === 'trap') refreshTraps();
        paint();
        break;
      case 'snmp-query': event.preventDefault(); snmpQuery(); break;
      case 'snmp-preset': event.preventDefault(); snmpPreset(preset); break;
      case 'snmp-search': event.preventDefault(); snmpSearchRun(); break;
      case 'snmp-tree-clear': {
        event.preventDefault();
        const tree = treeState();
        tree.matches = [];
        tree.term = '';
        paint();
        break;
      }
      case 'snmp-tree-toggle': event.preventDefault(); treeToggle(el.getAttribute('data-oid')); break;
      case 'snmp-tree-select': event.preventDefault(); treeLoad(el.getAttribute('data-oid')); break;
      case 'snmp-tree-reveal': event.preventDefault(); treeReveal(el.getAttribute('data-oid')); break;
      case 'snmp-tree-run':
        event.preventDefault();
        treeRun(el.getAttribute('data-oid'), el.getAttribute('data-op'));
        break;
      case 'snmp-trap-start': event.preventDefault(); trapStart(); break;
      case 'snmp-trap-stop': event.preventDefault(); trapStop(); break;
      case 'snmp-trap-clear': event.preventDefault(); trapClear(); break;
      case 'probe-http-run': event.preventDefault(); probeHttpRun(); break;
      case 'probe-dns-run': event.preventDefault(); probeDnsRun(); break;
      case 'capture-analyze': event.preventDefault(); captureAnalyze(); break;
      case 'capture-follow': event.preventDefault(); captureFollow(key); break;
      case 'capture-follow-close':
        event.preventDefault();
        ensureCapture().stream = null;
        paint();
        break;
      case 'capture-object-preview': event.preventDefault(); captureObjectPreview(id); break;
      case 'capture-object-export': event.preventDefault(); captureObjectExport(id); break;
      case 'capture-object-close':
        event.preventDefault();
        ensureCapture().object = null;
        paint();
        break;
      default: break;
    }
  });

  function onField(event) {
    const el = event.target;
    if (!el || !el.getAttribute) return;
    const role = el.getAttribute('data-role');
    if (!role) return;
    const value = el.type === 'checkbox' ? Boolean(el.checked) : el.value;
    if (TRACE_ROLES.has(role)) {
      const ui = ensureTrace();
      if (role === 'trace-target') ui.target = String(value);
      else if (role === 'trace-hops') ui.maxHops = numberValue(value, ui.maxHops);
      else if (role === 'trace-probes') ui.probes = numberValue(value, ui.probes);
      else if (role === 'trace-interval') ui.interval = numberValue(value, ui.interval);
      else if (role === 'trace-timeout') ui.timeout = numberValue(value, ui.timeout);
      else if (role === 'trace-family') ui.family = numberValue(value, 0);
      else if (role === 'trace-names') ui.resolveNames = value !== false;
      else if (role === 'trace-stopmode') ui.stopOnReach = String(value) !== 'always';
      return;
    }
    if (SNMP_ROLES.has(role)) {
      const ui = ensureSnmp();
      /* 版本与安全级别决定表单里出现哪些凭据字段，只有真的换了才重画。 */
      const switcher = role === 'snmp-version' ? 'version' : (role === 'snmp-sec-level' ? 'secLevel' : '');
      const before = switcher ? String(ui[switcher]) : '';
      if (role === 'snmp-host') ui.host = String(value);
      else if (role === 'snmp-port') ui.port = numberValue(value, ui.port);
      else if (role === 'snmp-version') ui.version = numberValue(value, 1);
      else if (role === 'snmp-community') ui.community = String(value);
      else if (role === 'snmp-operation') ui.operation = String(value);
      else if (role === 'snmp-timeout') ui.timeout = numberValue(value, ui.timeout);
      else if (role === 'snmp-retries') ui.retries = numberValue(value, ui.retries);
      else if (role === 'snmp-oid') ui.oid = String(value);
      else if (role === 'snmp-sec-level') ui.secLevel = String(value);
      else if (role === 'snmp-sec-name') ui.secName = String(value);
      else if (role === 'snmp-auth-proto') ui.authProto = String(value);
      else if (role === 'snmp-auth-pass') ui.authPass = String(value);
      else if (role === 'snmp-priv-proto') ui.privProto = String(value);
      else if (role === 'snmp-priv-pass') ui.privPass = String(value);
      else if (role === 'snmp-context') ui.context = String(value);
      else if (role === 'snmp-search') ui.tree.term = String(value);
      else if (role === 'snmp-trap-host' || role === 'snmp-trap-port') {
        if (!ui.traps) ui.traps = { host: '0.0.0.0', port: 162, running: false, entries: [], received: 0 };
        if (role === 'snmp-trap-host') ui.traps.host = String(value);
        else ui.traps.port = numberValue(value, ui.traps.port);
      }
      if (switcher && String(ui[switcher]) !== before) paint();
      return;
    }
    if (PROBE_ROLES.has(role)) {
      const ui = ensureProbe();
      if (role === 'probe-url') ui.http.url = String(value);
      else if (role === 'probe-method') ui.http.method = String(value);
      else if (role === 'probe-timeout') ui.http.timeout = numberValue(value, ui.http.timeout);
      else if (role === 'probe-insecure') ui.http.allowInsecure = value !== false;
      else if (role === 'probe-dns-name') ui.dns.name = String(value);
      else if (role === 'probe-dns-type') ui.dns.type = String(value);
      else if (role === 'probe-dns-timeout') ui.dns.timeout = numberValue(value, ui.dns.timeout);
      else if (role === 'probe-dns-servers') ui.dns.servers = String(value);
      return;
    }
    if (role === 'capture-analysis-filter') {
      ensureCapture().filter = String(value);
    }
  }
  document.addEventListener('input', onField);
  document.addEventListener('change', onField);

  function onPageEnter() {
    if (state.page === 'trace') refreshTrace();
    else if (state.page === 'snmp') { loadMeta(); refreshTraps(); }
    else if (state.page === 'probe') ensureProbe();
    else if (state.page === 'capture') ensureCapture();
  }
  window.addEventListener('hashchange', () => { setTimeout(onPageEnter, 0); });

  if (bridge && typeof bridge.onEvent === 'function') {
    bridge.onEvent(event => {
      if (!event || !event.type) return;
      if (event.type === 'trace.state') {
        const trace = event.data && event.data.trace;
        if (!trace) return;
        ensureTrace().trace = trace;
        if (!trace.running) syncTraceOptions(trace);
        scheduleTracePaint();
      } else if (event.type === 'snmp.trapState') {
        const traps = event.data && event.data.traps;
        if (!traps) return;
        ensureSnmp().traps = traps;
        scheduleTrapPaint();
      }
    });
  }

  ensureTrace();
  ensureSnmp();
  ensureProbe();
  ensureCapture();
  onPageEnter();
})();
