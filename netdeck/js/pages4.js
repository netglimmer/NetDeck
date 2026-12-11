/* NetDeck — path diagnostics, SNMP and HTTP/TLS/DNS probe pages */
(function () {
  const Pages = window.Pages;
  const icon = window.icon;
  const H = Pages._helpers;
  const esc = H.esc;
  const head = H.head;
  const empty = H.empty;

  function num(value, digits) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(digits == null ? 2 : digits);
  }
  function msText(value) {
    return value == null ? '—' : num(value, 2) + ' ms';
  }
  function durationText(ms) {
    const value = Math.max(0, Number(ms) || 0);
    if (value < 1000) return Math.round(value) + ' ms';
    const seconds = value / 1000;
    if (seconds < 60) return seconds.toFixed(1) + ' 秒';
    const minutes = Math.floor(seconds / 60);
    return minutes + ' 分 ' + Math.round(seconds % 60) + ' 秒';
  }
  function timeText(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    return isNaN(date.getTime()) ? esc(iso) : date.toTimeString().slice(0, 8);
  }

  /* ------------------------------------------------------------- trace */

  function traceState(state) {
    return state.traceUI && state.traceUI.trace ? state.traceUI.trace : null;
  }
  function traceOptions(state) {
    const ui = state.traceUI || {};
    return {
      target: ui.target || '', maxHops: ui.maxHops || 30, probes: ui.probes || 3,
      interval: ui.interval || 2000, timeout: ui.timeout || 1000,
      family: ui.family == null ? 0 : Number(ui.family), resolveNames: ui.resolveNames !== false,
      stopOnReach: ui.stopOnReach !== false
    };
  }
  function traceBadge(trace) {
    if (!trace) return '<span class="badge plain"><span class="dot"></span>待开始</span>';
    if (trace.error) return '<span class="badge danger"><span class="dot"></span>失败</span>';
    if (trace.running) return '<span class="badge warn"><span class="dot"></span>探测中 · 第 ' + trace.rounds + ' 轮</span>';
    if (trace.stopReason === 'reached') return '<span class="badge ok"><span class="dot"></span>已到达目标 · ' + trace.rounds + ' 轮</span>';
    if (trace.rounds) return '<span class="badge plain"><span class="dot"></span>已停止 · ' + trace.rounds + ' 轮</span>';
    return '<span class="badge plain"><span class="dot"></span>待开始</span>';
  }
  function lossBadge(loss, sent) {
    if (!sent) return '<span class="muted">—</span>';
    const value = Number(loss) || 0;
    const tone = value === 0 ? 'ok' : value < 34 ? 'warn' : 'danger';
    return '<span class="badge ' + tone + ' plain">' + num(value, value === 0 ? 0 : 1) + '%</span>';
  }
  function traceSpark(history) {
    if (!Array.isArray(history) || !history.length) return '<span class="muted">—</span>';
    const values = history.slice(-28);
    const max = Math.max.apply(null, values);
    const min = Math.min.apply(null, values);
    const span = Math.max(1, max - min);
    return '<span class="trace-spark">' + values.map(value => {
      const height = 3 + Math.round(15 * (value - min) / span);
      return '<i style="height:' + height + 'px" title="' + esc(num(value, 2) + ' ms') + '"></i>';
    }).join('') + '</span>';
  }
  Pages.traceRows = function (state) {
    const trace = traceState(state);
    if (!trace || !trace.hops.length) {
      return '<tr><td colspan="9">' + empty('route', trace ? '等待第一轮探测' : '尚未开始路径探测', trace ? '结果会按跳数逐行出现，持续探测会累积丢包与抖动。' : '输入目标地址后点击“开始探测”，默认持续探测直到手动停止。') + '</td></tr>';
    }
    return trace.hops.map(hop => {
      const target = hop.status === 'target' ? ' style="background:var(--accent-soft)"' : '';
      return '<tr' + target + '>' +
        '<td class="muted">' + hop.hop + '</td>' +
        '<td class="primary-cell mono">' + esc(hop.address || '—') + (hop.name ? '<div class="xs muted">' + esc(hop.name) + '</div>' : '') + '</td>' +
        '<td>' + lossBadge(hop.lossPct, hop.sent) + '</td>' +
        '<td class="mono">' + hop.recv + ' / ' + hop.sent + '</td>' +
        '<td class="mono">' + msText(hop.lastMs) + '</td>' +
        '<td class="mono">' + msText(hop.avgMs) + '</td>' +
        '<td class="mono xs">' + (hop.minMs == null ? '—' : num(hop.minMs, 2) + ' / ' + num(hop.maxMs, 2)) + '</td>' +
        '<td class="mono">' + msText(hop.jitterMs) + '</td>' +
        '<td>' + traceSpark(hop.history) + '</td>' +
      '</tr>';
    }).join('');
  };
  Pages.traceSummary = function (state) {
    const trace = traceState(state);
    const stopOnReach = trace && trace.options ? trace.options.stopOnReach !== false : traceOptions(state).stopOnReach !== false;
    const error = trace && trace.error ? '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(trace.error) + '</span></div>' : '';
    return '<div class="row row-between wrap" id="trace-statusline">' +
        traceBadge(trace) +
        '<span class="stat-pair">目标 <strong class="mono">' + esc(trace && trace.target ? trace.target : traceOptions(state).target || '—') + '</strong></span>' +
        '<span class="stat-pair">解析 <strong class="mono">' + esc(trace && trace.resolved ? trace.resolved : '—') + '</strong></span>' +
        '<span class="stat-pair">协议 <strong>' + (trace && trace.family === 6 ? 'IPv6' : trace && trace.family === 4 ? 'IPv4' : '—') + '</strong></span>' +
        '<span class="stat-pair">轮次 <strong>' + (trace ? trace.rounds : 0) + '</strong></span>' +
        '<span class="stat-pair">结束方式 <strong>' + (stopOnReach ? '到达即停' : '持续探测') + '</strong></span>' +
        '<span class="stat-pair">用时 <strong>' + (trace ? durationText(trace.elapsedMs) : '—') + '</strong></span>' +
      '</div>' + error;
  };

  Pages.trace = function (state) {
    const trace = traceState(state);
    const options = trace && trace.running ? trace.options : traceOptions(state);
    const running = Boolean(trace && trace.running);
    const family = Number(options.family) || 0;
    const disabled = running ? ' disabled' : '';
    return '<section class="page">' +
      head(state, 'trace',
        '<button class="btn ' + (running ? 'danger' : 'primary') + '" data-action="' + (running ? 'trace-stop' : 'trace-start') + '">' +
          icon(running ? 'stop' : 'play') + (running ? '停止探测' : '开始探测') + '</button>') +
      '<div class="grid split-wide">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('route') + '探测参数</h3></div><span class="section-hint">ICMP Echo · 按 TTL 逐跳</span></div>' +
          '<div class="card-body">' +
            '<div class="form-grid g3">' +
              '<div class="field span-full"><label class="label">目标地址 / 域名</label><input class="input mono" data-role="trace-target" placeholder="例如 192.168.82.32 或 www.example.com" value="' + esc(options.target) + '"' + disabled + '></div>' +
              '<div class="field"><label class="label">最大跳数</label><input class="input mono" type="number" min="1" max="64" data-role="trace-hops" value="' + esc(options.maxHops) + '"' + disabled + '></div>' +
              '<div class="field"><label class="label">每跳探测</label><input class="input mono" type="number" min="1" max="10" data-role="trace-probes" value="' + esc(options.probes) + '"' + disabled + '></div>' +
              '<div class="field"><label class="label">轮询间隔 (ms)</label><input class="input mono" type="number" min="250" max="30000" step="250" data-role="trace-interval" value="' + esc(options.interval) + '"' + disabled + '></div>' +
              '<div class="field"><label class="label">单次超时 (ms)</label><input class="input mono" type="number" min="200" max="5000" step="100" data-role="trace-timeout" value="' + esc(options.timeout) + '"' + disabled + '></div>' +
              '<div class="field"><label class="label">地址族</label><select class="select" data-role="trace-family"' + disabled + '>' +
                '<option value="0"' + (family === 0 ? ' selected' : '') + '>跟随目标</option>' +
                '<option value="4"' + (family === 4 ? ' selected' : '') + '>仅 IPv4</option>' +
                '<option value="6"' + (family === 6 ? ' selected' : '') + '>仅 IPv6</option>' +
              '</select></div>' +
              '<div class="field"><label class="label">反向解析</label><label class="switch" style="margin-top:7px"><input type="checkbox" data-role="trace-names"' + (options.resolveNames ? ' checked' : '') + disabled + '><span>显示主机名</span></label></div>' +
              '<div class="field"><label class="label">结束方式</label><select class="select" data-role="trace-stopmode"' + disabled + '>' +
                '<option value="reach"' + (options.stopOnReach !== false ? ' selected' : '') + '>到达目标后自动停止</option>' +
                '<option value="always"' + (options.stopOnReach === false ? ' selected' : '') + '>持续探测（MTR 模式）</option>' +
              '</select></div>' +
            '</div>' +
            '<div class="help-text" style="margin-top:12px">每次探测使用系统 ICMP 回显并按 TTL 递增，连续多轮累积每跳的丢包率、最小/平均/最大时延与抖动。默认在某一轮命中目标后自动结束；改为持续探测则按轮询间隔一直采集，直到手动停止。Windows 桌面版无需管理员权限；不做 UDP/TCP 探测，也不伪造未返回的跳。</div>' +
          '</div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('stats') + '实时状态</h3></div>' + traceBadge(trace) + '</div>' +
          '<div class="card-body" id="trace-summary">' + Pages.traceSummary(state) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="card" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('route') + '逐跳统计</h3></div><span class="section-hint">' + (trace ? trace.hops.length : 0) + ' 跳</span></div>' +
        '<div class="table-wrap scroll-y" style="max-height:480px"><table class="data"><thead><tr><th style="width:46px">#</th><th>地址 / 名称</th><th>丢包</th><th>收 / 发</th><th>最近</th><th>平均</th><th>最小 / 最大</th><th>抖动</th><th style="width:170px">最近样本</th></tr></thead><tbody id="trace-hops">' + Pages.traceRows(state) + '</tbody></table></div>' +
      '</div>' +
    '</section>';
  };

  /* -------------------------------------------------------------- SNMP */

  function snmpUi(state) {
    return state.snmpUI || {};
  }
  function snmpValueText(value) {
    if (!value) return '—';
    if (value.type === 'OctetString' && value.printable === false) return '0x' + String(value.hex || '').replace(/ /g, '');
    return String(value.text == null ? (value.value == null ? '—' : value.value) : value.text);
  }
  const TREE_KIND = { node: '层级', scalar: '标量', table: '表', entry: '条目', column: '列', notification: '通知' };
  function versionText(version) {
    return Number(version) === 3 ? 'v3' : (Number(version) === 0 ? 'v1' : 'v2c');
  }
  function varbindRows(varbinds) {
    if (!Array.isArray(varbinds) || !varbinds.length) {
      return '<tr><td colspan="5">' + empty('ports', '没有返回 Varbind', '请检查 OID、团体名与设备 ACL。') + '</td></tr>';
    }
    return varbinds.map(row => {
      const value = row.value || {};
      const hint = String(row.hint || value.hint || '');
      const syntax = row.syntax && row.syntax !== value.type ? row.syntax : '';
      return '<tr>' +
        '<td class="cell-clip" title="' + esc(row.name || '') + '"><span class="primary-cell">' + esc(row.name || '—') + '</span>' +
          (syntax ? '<div class="xs muted">' + esc(syntax) + '</div>' : '') + '</td>' +
        '<td class="mono xs cell-clip" title="' + esc(row.oid || '') + '">' + esc(row.oid || '—') + '</td>' +
        '<td><span class="badge plain">' + esc(value.type || '—') + '</span></td>' +
        '<td class="mono cell-clip" title="' + esc(snmpValueText(value)) + '">' + esc(snmpValueText(value)) + '</td>' +
        '<td class="muted xs cell-clip" title="' + esc(hint) + '">' + esc(hint) + '</td>' +
      '</tr>';
    }).join('');
  }
  function varbindTable(varbinds) {
    return '<div class="table-wrap scroll-y" style="max-height:460px"><table class="data compact table-fit"><thead><tr>' +
      '<th style="width:20%">名称</th><th style="width:21%">OID</th><th style="width:11%">类型</th><th>值</th><th style="width:17%">说明</th>' +
      '</tr></thead><tbody>' + varbindRows(varbinds) + '</tbody></table></div>';
  }
  function presetTable(result) {
    const columns = result.columns || [];
    const rows = result.rows || [];
    if (!rows.length) return empty('ports', '表格没有数据', '设备可能未实现该 MIB，或该表为空。');
    return '<div class="table-wrap scroll-y" style="max-height:460px"><table class="data compact table-fit"><thead><tr><th style="width:90px">索引</th>' +
      columns.map(column => '<th><span class="primary-cell">' + esc(column.label || column.key) + '</span>' +
        (column.oid ? '<div class="xs muted mono">' + esc(column.oid) + '</div>' : '') + '</th>').join('') +
      '</tr></thead><tbody>' +
      rows.map(row => '<tr><td class="mono xs">' + esc(row.index) + '</td>' +
        columns.map(column => {
          const cell = (row.cells && row.cells[column.key]) || {};
          const cellText = cell.text == null ? '—' : cell.text;
          return '<td class="mono cell-clip" title="' + esc(cellText) + '">' + esc(cellText) +
            (cell.hint ? '<div class="xs muted">' + esc(cell.hint) + '</div>' : '') + '</td>';
        }).join('') + '</tr>').join('') +
      '</tbody></table></div>';
  }
  /* 设备用 errorStatus 说明失败原因，报文里只有 SMIv2 的英文状态号，
     这里按 SNMPv2-TC ErrorStatus（含 16~18 扩展值）逐条翻译。 */
  const SNMP_ERROR_STATUS = {
    1: '响应报文过大，被设备截断',
    2: '请求的 OID 不存在',
    3: '设备不接受该值',
    4: '该对象只读，无法写入',
    5: '设备内部错误',
    6: '访问被设备 ACL 拒绝',
    7: '值的类型与对象定义不符',
    8: '值的长度与对象定义不符',
    9: '值的编码格式有误',
    10: '值与对象定义不匹配',
    11: '设备无法创建该实例',
    12: '该值与当前状态冲突',
    13: '设备资源不足',
    14: 'Set 提交失败，已回滚',
    15: 'Set 回滚失败',
    16: '设备拒绝该安全级别的访问',
    17: '该对象不可写',
    18: '无法在该位置创建实例'
  };
  function resultMeta(result) {
    const v3 = Number(result.version) === 3;
    const status = Number(result.errorStatus || 0);
    const errorName = String(result.errorText || '');
    const errorLabel = SNMP_ERROR_STATUS[status] || errorName || ('错误状态 ' + status);
    const bits = ['<span class="badge info plain">' + esc(String(result.operation || '').toUpperCase()) + '</span>'];
    if (result.label) bits.push('<span class="badge plain">' + esc(result.label) + '</span>');
    bits.push('<span class="badge plain">' + esc(versionText(result.version)) + '</span>');
    bits.push('<span>设备 <strong class="mono">' + esc(result.host || '—') + (result.port ? ':' + esc(result.port) : '') + '</strong></span>');
    if (v3 && result.securityName) {
      bits.push('<span>安全名 <strong class="mono">' + esc(result.securityName) + '</strong></span>');
      bits.push('<span>级别 <strong>' + esc(result.securityLevel || '—') + '</strong></span>');
    }
    if (v3 && result.engineId) {
      bits.push('<span title="' + esc(result.engineId) + '">引擎 ID <strong class="mono">' + esc(String(result.engineId).slice(0, 24)) +
        (String(result.engineId).length > 24 ? '…' : '') + '</strong></span>');
    }
    bits.push('<span>耗时 <strong>' + (result.elapsedMs == null ? '—' : result.elapsedMs + ' ms') + '</strong></span>');
    if (result.authState === 'ok') bits.push('<span class="badge ok plain"><span class="dot"></span>摘要校验通过</span>');
    else if (result.authState === 'bad') bits.push('<span class="badge danger plain"><span class="dot"></span>摘要不匹配</span>');
    if (result.truncated) bits.push('<span class="badge warn">结果已截断</span>');
    if (status > 0) bits.push('<span class="badge danger">' + esc(errorLabel) + '</span>');
    return '<div class="snmp-meta">' + bits.join('') + '</div>';
  }
  Pages.snmpResult = function (state) {
    const ui = snmpUi(state);
    if (ui.error) return '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(ui.error) + '</span></div>';
    const result = ui.result;
    if (!result) return empty('ports', '等待查询', '在左侧 MIB 树上选节点执行 GET / WALK，或直接填写 OID。');
    if (result.mode === 'table') return resultMeta(result) + presetTable(result);
    return resultMeta(result) + varbindTable(result.varbinds || []);
  };
  function trapRows(state) {
    const ui = snmpUi(state);
    const entries = ui.traps && Array.isArray(ui.traps.entries) ? ui.traps.entries : [];
    if (!entries.length) return '<tr><td colspan="5">' + empty('info', '尚未收到 Trap', '启动监听后，设备发往本机 162/UDP 的 v1/v2c Trap 会实时出现在这里。') + '</td></tr>';
    return entries.slice(0, 200).map(entry => '<tr>' +
      '<td class="muted mono xs">' + esc(timeText(entry.at)) + '</td>' +
      '<td class="mono xs">' + esc(entry.source) + '</td>' +
      '<td><span class="badge ' + (entry.pdu === 'v2c' ? 'info' : 'plain') + ' plain">' + esc(entry.pdu) + '</span></td>' +
      '<td class="primary-cell">' + esc(entry.summary) + '<div class="xs muted mono">' + esc(entry.trapOid || '') + '</div></td>' +
      '<td class="xs muted">' + esc((entry.varbinds || []).slice(0, 4).map(row => row.oid + '=' + snmpValueText(row.value)).join(' · ') || '—') + '</td>' +
    '</tr>').join('');
  }
  Pages.trapRows = trapRows;

  /* ------------------------------------------------------- MIB 树渲染 */

  function treeActions(node, busy) {
    if (node.kind === 'notification') return '';
    const oid = esc(node.oid);
    const lock = busy ? ' disabled' : '';
    const buttons = [];
    if (node.kind === 'scalar' || node.kind === 'column') {
      buttons.push('<button class="btn sm" data-action="snmp-tree-run" data-oid="' + oid + '" data-op="get"' + lock + '>GET</button>');
    }
    if (node.kind !== 'column') {
      buttons.push('<button class="btn sm" data-action="snmp-tree-run" data-oid="' + oid + '" data-op="walk"' + lock + '>WALK</button>');
    }
    if (node.kind === 'table' || node.kind === 'entry') {
      buttons.push('<button class="btn sm" data-action="snmp-tree-run" data-oid="' + oid + '" data-op="table"' + lock + '>表格</button>');
    }
    return '<span class="tree-actions">' + buttons.join('') + '</span>';
  }
  function treeLines(oid, depth, ui, out) {
    const kids = ui.tree.children[oid];
    if (!Array.isArray(kids)) return;
    kids.forEach(child => {
      const expanded = Boolean(ui.tree.expanded[child.oid]);
      const selected = ui.tree.selected === child.oid;
      const caret = child.hasChildren
        ? '<button class="tree-caret' + (expanded ? ' open' : '') + '" data-action="snmp-tree-toggle" data-oid="' + esc(child.oid) + '">' + icon('chevrons') + '</button>'
        : '<span class="tree-caret ghost"></span>';
      const hint = '.' + esc(child.arc) + ' · ' + esc(TREE_KIND[child.kind] || child.kind) + (child.objectCount ? ' · ' + child.objectCount + ' 对象' : '');
      out.push('<div class="tree-line' + (selected ? ' active' : '') + '" style="padding-left:' + (depth * 11) + 'px">' +
        caret +
        '<button class="tree-name" data-action="snmp-tree-select" data-oid="' + esc(child.oid) + '" title="' + esc(child.oid) + hint + '">' + esc(child.name) + '</button>' +
      '</div>');
      if (expanded) treeLines(child.oid, depth + 1, ui, out);
    });
  }
  function treeMatches(ui) {
    const items = Array.isArray(ui.tree.matches) ? ui.tree.matches : [];
    if (!items.length) return '';
    return '<div class="section-head" style="margin:10px 0 6px"><div class="section-title">搜索结果</div><span class="section-hint">' + items.length + ' 项</span></div>' +
      '<div class="table-wrap scroll-y" style="max-height:190px"><table class="data compact"><tbody>' +
      items.map(item => '<tr><td><button class="tree-name" data-action="snmp-tree-reveal" data-oid="' + esc(item.oid) + '">' + esc(item.name) + '</button>' +
        '<div class="xs muted mono">' + esc(item.oid) + '</div></td>' +
        '<td class="xs muted" style="width:88px">' + esc((TREE_KIND[item.kind] || item.kind) + (item.module ? ' · ' + item.module : '')) + '</td></tr>').join('') +
      '</tbody></table></div>';
  }
  function treeDetail(ui) {
    const node = ui.tree.node;
    if (!node) {
      return '<div class="mini-note">' + icon('info') + '<span>点击节点名选中，点击箭头展开下一层；选中后可直接 GET / WALK / 展开成表格。树只用于浏览 OID，查询仍按手工填写的地址与凭据执行。</span></div>';
    }
    const crumbs = (ui.tree.path || []).map(item =>
      '<button class="tree-crumb" data-action="snmp-tree-reveal" data-oid="' + esc(item.oid) + '">' + esc(item.name) + '</button>').join('<span class="tree-crumb-sep">/</span>');
    const enums = node.enums ? Object.keys(node.enums).slice(0, 12).map(key => key + '=' + node.enums[key]).join(' · ') : '';
    return '<div class="tree-detail">' +
      '<div class="tree-crumbs">' + crumbs + '</div>' +
      '<div class="row wrap" style="gap:6px;margin:7px 0 5px"><span class="badge info plain">' + esc(TREE_KIND[node.kind] || node.kind) + '</span>' +
        (node.syntax ? '<span class="badge plain">' + esc(node.syntax) + '</span>' : '') +
        (node.access ? '<span class="badge plain">' + esc(node.access) + '</span>' : '') +
        (node.module ? '<span class="badge plain">' + esc(node.module) + '</span>' : '') +
        (node.childCount ? '<span class="badge plain">' + node.childCount + ' 子节点</span>' : '') +
        (node.objectCount ? '<span class="badge plain">' + node.objectCount + ' 对象</span>' : '') +
      '</div>' +
      '<div class="mono xs">' + esc(node.oid) + (node.suffix ? ' +' + esc(node.suffix) : '') + '</div>' +
      (node.desc ? '<div class="tree-desc">' + esc(node.desc) + '</div>' : '') +
      (enums ? '<div class="tree-desc muted">' + esc(enums) + '</div>' : '') +
      treeActions(node, ui.busy) +
    '</div>';
  }
  function mibTree(state) {
    const ui = snmpUi(state);
    const tree = ui.tree || {};
    const out = [];
    if (tree.root) treeLines(tree.root, 0, ui, out);
    return '<div class="card">' +
      '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('layers') + '标准 MIB 树</h3></div>' +
        '<span class="section-hint">' + (ui.mib ? ui.mib.objects + ' 对象 / ' + ui.mib.nodes + ' 节点' : '离线数据') + '</span></div>' +
      '<div class="card-body">' +
        '<div class="row" style="gap:6px">' +
          '<input class="input mono" data-role="snmp-search" placeholder="按名称搜索，如 ifDescr" value="' + esc(tree.term || '') + '">' +
          '<button class="btn sm primary" data-action="snmp-search">' + icon('search') + '搜索</button>' +
          (Array.isArray(tree.matches) && tree.matches.length ? '<button class="btn sm" data-action="snmp-tree-clear">' + icon('close') + '</button>' : '') +
        '</div>' +
        treeMatches(ui) +
        (tree.error ? '<div class="mini-note warn-note" style="margin-top:8px">' + icon('alert') + '<span>' + esc(tree.error) + '</span></div>' : '') +
        '<div class="mib-tree scroll-y">' + (out.join('') || '<div class="xs muted">MIB 数据尚未载入。</div>') + '</div>' +
        treeDetail(ui) +
      '</div>' +
    '</div>';
  }

  Pages.snmp = function (state) {
    const ui = snmpUi(state);
    const tab = ui.tab === 'trap' ? 'trap' : 'query';
    const presets = Array.isArray(ui.presets) ? ui.presets : [];
    const busy = Boolean(ui.busy);
    const traps = ui.traps || {};
    const trapRunning = Boolean(traps.running);
    const isV3 = Number(ui.version) === 3;
    const level = ui.secLevel || 'authNoPriv';
    const needAuth = isV3 && level !== 'noAuthNoPriv';
    const needPriv = isV3 && level === 'authPriv';
    const protocols = ui.protocols || {};
    const levels = Array.isArray(protocols.levels) ? protocols.levels : ['noAuthNoPriv', 'authNoPriv', 'authPriv'];
    const pick = (list, key) => (Array.isArray(list) ? list : []).filter(item => item && item[key] !== 'none');
    const authProtos = pick(protocols.auth, 'id');
    const privProtos = pick(protocols.priv, 'id');
    const varbindCount = ui.result && Array.isArray(ui.result.varbinds) ? ui.result.varbinds.length : 0;
    const rowCount = ui.result && Array.isArray(ui.result.rows) ? ui.result.rows.length : 0;
    const resultHint = varbindCount ? varbindCount + ' 个 Varbind' : (rowCount ? rowCount + ' 行' : '');
    const queryPanel = '' +
      '<div class="grid snmp-layout">' +
        mibTree(state) +
        '<div class="grid snmp-side">' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('server') + '查询目标</h3></div>' +
              '<span class="section-hint">' + (isV3 ? 'SNMPv3 USM · 口令不落盘' : 'UDP 161 · 无外部依赖') + '</span></div>' +
            '<div class="card-body">' +
              '<div class="form-grid g3">' +
                '<div class="field"><label class="label">设备地址</label><input class="input mono" data-role="snmp-host" placeholder="192.168.1.1" value="' + esc(ui.host || '') + '"></div>' +
                '<div class="field"><label class="label">端口</label><input class="input mono" type="number" min="1" max="65535" data-role="snmp-port" value="' + esc(ui.port || 161) + '"></div>' +
                '<div class="field"><label class="label">版本</label><select class="select" data-role="snmp-version">' +
                  '<option value="1"' + (!isV3 && Number(ui.version) !== 0 ? ' selected' : '') + '>v2c</option>' +
                  '<option value="0"' + (!isV3 && Number(ui.version) === 0 ? ' selected' : '') + '>v1</option>' +
                  '<option value="3"' + (isV3 ? ' selected' : '') + '>v3</option>' +
                '</select></div>' +
                (isV3 ? '' : '<div class="field"><label class="label">团体名</label><input class="input mono" type="password" autocomplete="off" data-role="snmp-community" value="' + esc(ui.community == null ? 'public' : ui.community) + '"></div>') +
                '<div class="field"><label class="label">操作</label><select class="select" data-role="snmp-operation">' +
                  ['get', 'getNext', 'walk'].map(op => '<option value="' + op + '"' + ((ui.operation || 'get') === op ? ' selected' : '') + '>' + (op === 'get' ? 'GET' : op === 'getNext' ? 'GETNEXT' : 'WALK') + '</option>').join('') +
                '</select></div>' +
                '<div class="field"><label class="label">超时 / 重试</label><div class="row"><input class="input mono" type="number" min="200" max="10000" step="100" data-role="snmp-timeout" value="' + esc(ui.timeout || 1500) + '"><input class="input mono" type="number" min="0" max="5" data-role="snmp-retries" value="' + esc(ui.retries == null ? 1 : ui.retries) + '"></div></div>' +
                (isV3 ? '<div class="field"><label class="label">安全级别</label><select class="select" data-role="snmp-sec-level">' +
                  levels.map(item => '<option value="' + esc(item) + '"' + (level === item ? ' selected' : '') + '>' + esc(item) + '</option>').join('') +
                '</select></div>' +
                '<div class="field"><label class="label">用户名</label><input class="input mono" autocomplete="off" data-role="snmp-sec-name" value="' + esc(ui.secName || '') + '"></div>' +
                (needAuth ? '<div class="field"><label class="label">认证算法</label><select class="select" data-role="snmp-auth-proto">' +
                  authProtos.map(item => '<option value="' + esc(item.id) + '"' + ((ui.authProto || 'sha') === item.id ? ' selected' : '') + '>' + esc(item.label) + '</option>').join('') +
                '</select></div>' +
                '<div class="field"><label class="label">认证口令</label><input class="input mono" type="password" autocomplete="off" data-role="snmp-auth-pass" value="' + esc(ui.authPass || '') + '"></div>' : '') +
                (needPriv ? '<div class="field"><label class="label">加密算法</label><select class="select" data-role="snmp-priv-proto">' +
                  privProtos.map(item => '<option value="' + esc(item.id) + '"' + ((ui.privProto || 'aes') === item.id ? ' selected' : '') + '>' + esc(item.label) + '</option>').join('') +
                '</select></div>' +
                '<div class="field"><label class="label">加密口令</label><input class="input mono" type="password" autocomplete="off" data-role="snmp-priv-pass" value="' + esc(ui.privPass || '') + '"></div>' : '') +
                '<div class="field"><label class="label">上下文</label><input class="input mono" data-role="snmp-context" placeholder="可留空" value="' + esc(ui.context || '') + '"></div>' : '') +
                '<div class="field span-full"><label class="label">OID（多个用逗号或换行分隔；WALK 使用根 OID，支持 sysDescr 这类符号名）</label>' +
                  '<textarea class="input mono" rows="2" data-role="snmp-oid">' + esc(ui.oid || '1.3.6.1.2.1.1') + '</textarea></div>' +
                '<div class="field span-full"><div class="row wrap"><button class="btn primary" data-action="snmp-query"' + (busy ? ' disabled' : '') + '>' + icon('search') + (busy ? '查询中…' : '执行查询') + '</button>' +
                  '<span class="help-text">引擎 ID 自动发现并在 unknownEngineID 后重试；GET 读到层级节点时会自动取第一个可用实例。</span></div></div>' +
              '</div>' +
              '<div class="section-head" style="margin:12px 0 8px"><div class="section-title">OID 预设</div><span class="section-hint">表格预设会逐列 WALK 后按索引合并</span></div>' +
              '<div class="row wrap" style="gap:6px">' + presets.map(preset => '<button class="btn sm" data-action="snmp-preset" data-preset="' + esc(preset.id) + '"' + (busy ? ' disabled' : '') + '>' + esc(preset.label) + '</button>').join('') + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="card"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('ports') + '查询结果</h3></div>' +
            '<span class="section-hint">' + esc(resultHint) + '</span></div>' +
            '<div class="card-body" id="snmp-result">' + Pages.snmpResult(state) + '</div></div>' +
        '</div>' +
      '</div>';
    const trapPanel = '' +
      '<div class="card">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('capture') + 'Trap 接收器</h3></div>' + (trapRunning ? '<span class="badge ok"><span class="dot"></span>监听中</span>' : '<span class="badge plain"><span class="dot"></span>未启动</span>') + '</div>' +
        '<div class="card-body">' +
          '<div class="row wrap" style="gap:10px;align-items:flex-end">' +
            '<div class="field" style="width:200px"><label class="label">监听地址</label><input class="input mono" data-role="snmp-trap-host" value="' + esc(traps.host || '0.0.0.0') + '"' + (trapRunning ? ' disabled' : '') + '></div>' +
            '<div class="field" style="width:120px"><label class="label">端口</label><input class="input mono" type="number" min="1" max="65535" data-role="snmp-trap-port" value="' + esc(traps.port || 162) + '"' + (trapRunning ? ' disabled' : '') + '></div>' +
            '<button class="btn ' + (trapRunning ? 'danger' : 'success') + '" data-action="' + (trapRunning ? 'snmp-trap-stop' : 'snmp-trap-start') + '">' + icon(trapRunning ? 'stop' : 'play') + (trapRunning ? '停止监听' : '启动监听') + '</button>' +
            '<button class="btn" data-action="snmp-trap-clear">' + icon('trash') + '清空</button>' +
            '<span class="help-text">' + (traps.error ? esc(traps.error) : '已接收 ' + (traps.received || 0) + ' 条 · 162/UDP 需要相应权限，若被占用请改用其他端口。') + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="table-wrap scroll-y" style="max-height:460px"><table class="data"><thead><tr><th style="width:80px">时间</th><th>来源</th><th style="width:60px">版本</th><th>摘要 / Trap OID</th><th>Varbind</th></tr></thead><tbody id="snmp-traps">' + trapRows(state) + '</tbody></table></div>' +
      '</div>';
    return '<section class="page">' +
      head(state, 'snmp', '<span class="chip"><span class="dot-status ok"></span>只读查询 · 口令与团体名不落盘</span>') +
      '<div class="card calc-shell">' +
        '<div class="tabs">' +
          '<button class="' + (tab === 'query' ? 'active' : '') + '" data-action="snmp-tab" data-tab="query">' + icon('search') + 'GET / WALK</button>' +
          '<button class="' + (tab === 'trap' ? 'active' : '') + '" data-action="snmp-tab" data-tab="trap">' + icon('capture') + 'Trap 接收</button>' +
        '</div>' +
        '<div class="card-body">' + (tab === 'trap' ? trapPanel : queryPanel) + '</div>' +
      '</div>' +
    '</section>';
  };

  /* -------------------------------------------------------------- probe */

  function probeUi(state) {
    return state.probeUI || {};
  }
  function timingRow(label, value) {
    return '<div class="metric-block"><div class="metric-label">' + esc(label) + '</div><div class="mono" style="font-size:15px">' + (value == null ? '—' : num(value, 0) + ' ms') + '</div></div>';
  }
  function certificatePanel(tls) {
    if (!tls) return '';
    const tone = tls.authorized ? 'ok' : 'danger';
    return '<div class="settings-section" style="margin-top:14px">' +
      '<div class="settings-section-title">TLS 证书 <span class="badge ' + tone + '">' + (tls.authorized ? '已通过校验' : '未通过校验') + '</span></div>' +
      '<div class="settings-section-sub mono">' + esc(tls.protocol || '') + ' · ' + esc(tls.cipher || '') + (tls.alpn ? ' · ALPN ' + esc(tls.alpn) : '') + '</div>' +
      '<div class="table-wrap"><table class="data compact"><tbody>' +
        '<tr><td class="muted">主题</td><td class="mono">' + esc(tls.subjectText || '—') + '</td></tr>' +
        '<tr><td class="muted">颁发者</td><td class="mono">' + esc(tls.issuerText || '—') + '</td></tr>' +
        '<tr><td class="muted">有效期</td><td class="mono">' + esc(tls.validFrom || '—') + ' → ' + esc(tls.validTo || '—') + (tls.daysRemaining == null ? '' : ' <span class="badge ' + (tls.daysRemaining < 14 ? 'warn' : 'plain') + ' plain">剩余 ' + num(tls.daysRemaining, 1) + ' 天</span>') + '</td></tr>' +
        '<tr><td class="muted">SAN</td><td class="mono xs">' + esc(tls.san || '—') + '</td></tr>' +
        '<tr><td class="muted">链 / 指纹</td><td class="mono xs">' + esc(tls.chainLength || '—') + ' 级 · ' + esc(tls.fingerprint256 || '—') + '</td></tr>' +
        (tls.authorizationError ? '<tr><td class="muted">校验错误</td><td class="mono xs" style="color:var(--red)">' + esc(tls.authorizationError) + '</td></tr>' : '') +
      '</tbody></table></div>' +
    '</div>';
  }
  Pages.probeHttpResult = function (state) {
    const http = probeUi(state).http || {};
    if (http.error) return '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(http.error) + '</span></div>';
    const result = http.result;
    if (!result) return empty('globe', '等待 HTTP / TLS 探测', '输入 URL 后执行，结果包含状态码、重定向链、TLS 证书与各阶段耗时。');
    const statusTone = result.status >= 200 && result.status < 400 ? 'ok' : result.status >= 400 ? 'danger' : 'warn';
    return '<div class="row wrap" style="gap:12px;margin-bottom:12px">' +
      '<span class="badge ' + statusTone + '">' + esc(result.status + ' ' + (result.statusText || '')) + '</span>' +
      '<span class="mono xs muted">' + esc(result.finalUrl || result.url) + '</span>' +
      (result.insecureFallback ? '<span class="badge warn">证书未校验</span>' : '') +
      '<span class="stat-pair">HTTP <strong>' + esc(result.httpVersion || '—') + '</strong></span>' +
      '</div>' +
      '<div class="grid cols-4" style="gap:0;border:1px solid var(--line);border-radius:9px;overflow:hidden">' +
        timingRow('DNS', result.timings && result.timings.dnsMs) +
        timingRow('连接', result.timings && result.timings.connectMs) +
        timingRow('TLS 握手', result.timings && result.timings.tlsMs) +
        timingRow('首字节 / 总计', result.timings && result.timings.totalMs) +
      '</div>' +
      ((result.redirects || []).length ? '<div class="section-head"><div class="section-title">重定向链</div><span class="section-hint">' + result.redirects.length + ' 跳</span></div>' +
        '<div class="table-wrap"><table class="data compact"><thead><tr><th>状态</th><th>URL</th><th>下一跳</th></tr></thead><tbody>' +
          result.redirects.map(hop => '<tr><td class="mono">' + esc(hop.status) + '</td><td class="mono xs">' + esc(hop.url) + '</td><td class="mono xs">' + esc(hop.location || '—') + '</td></tr>').join('') +
        '</tbody></table></div>' : '') +
      certificatePanel(result.tls) +
      '<div class="section-head"><div class="section-title">响应头</div><span class="section-hint">' + (result.headers || []).length + ' 项</span></div>' +
      '<div class="table-wrap" style="max-height:260px"><table class="data compact"><tbody>' +
        (result.headers || []).map(header => '<tr><td class="muted mono" style="width:180px">' + esc(header.name) + '</td><td class="mono xs">' + esc(header.value) + '</td></tr>').join('') +
      '</tbody></table></div>' +
      (result.bodyPreview ? '<div class="section-head"><div class="section-title">响应正文预览</div><span class="section-hint">' + H.bytesText(result.bodyBytes) + (result.bodyTruncated ? ' · 已截断' : '') + '</span></div><pre class="code-block" style="max-height:260px">' + esc(result.bodyPreview) + '</pre>' : '');
  };
  Pages.probeDnsResult = function (state) {
    const dnsUi = probeUi(state).dns || {};
    if (dnsUi.error) return '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(dnsUi.error) + '</span></div>';
    const result = dnsUi.result;
    if (!result) return empty('globe', '等待 DNS 查询', '可同时向多个解析服务器发起同一查询，比较解析结果与耗时。');
    return '<div class="row wrap" style="gap:12px;margin-bottom:10px"><span class="badge info">' + esc(result.type) + '</span><span class="mono">' + esc(result.name) + '</span><span class="xs muted">' + esc(result.servers.length) + ' 个解析器 · ' + esc(timeText(result.at)) + '</span></div>' +
      '<div class="table-wrap"><table class="data compact"><thead><tr><th>解析服务器</th><th class="right">耗时</th><th>结果 / 错误</th></tr></thead><tbody>' +
        result.servers.map(item => '<tr>' +
          '<td class="mono">' + esc(item.server) + '</td>' +
          '<td class="right mono ' + (item.ok ? '' : 'muted') + '">' + (item.ok ? item.ms + ' ms' : '—') + '</td>' +
          '<td class="mono xs">' + (item.ok
            ? (item.records.length ? item.records.map(record => esc(record.value) + (record.ttl != null ? ' <span class="muted">TTL ' + record.ttl + '</span>' : '')).join('<br>') : '<span class="muted">无记录</span>')
            : '<span style="color:var(--red)">' + esc(item.error || item.code || '查询失败') + '</span>') + '</td>' +
        '</tr>').join('') +
      '</tbody></table></div>';
  };

  Pages.probe = function (state) {
    const ui = probeUi(state);
    const http = ui.http || {};
    const dns = ui.dns || {};
    const types = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'PTR', 'SRV'];
    return '<section class="page">' +
      head(state, 'probe', '<span class="chip"><span class="dot-status ok"></span>结果仅保存在本页内存</span>') +
      '<div class="grid cols-2" style="align-items:start">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('globe') + 'HTTP / TLS 探测</h3></div><span class="section-hint">状态 · 重定向 · 证书</span></div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">URL 或主机名</label><input class="input mono" data-role="probe-url" placeholder="https://www.example.com 或 example.com" value="' + esc(http.url || '') + '"></div>' +
            '<div class="form-grid g3" style="margin-top:10px">' +
              '<div class="field"><label class="label">方法</label><select class="select" data-role="probe-method"><option value="GET"' + ((http.method || 'GET') === 'GET' ? ' selected' : '') + '>GET</option><option value="HEAD"' + (http.method === 'HEAD' ? ' selected' : '') + '>HEAD</option></select></div>' +
              '<div class="field"><label class="label">超时 (ms)</label><input class="input mono" type="number" min="500" max="30000" step="500" data-role="probe-timeout" value="' + esc(http.timeout || 8000) + '"></div>' +
              '<div class="field"><label class="label">选项</label><label class="switch" style="margin-top:7px"><input type="checkbox" data-role="probe-insecure"' + (http.allowInsecure ? ' checked' : '') + '><span>允许不受信证书</span></label></div>' +
            '</div>' +
            '<div class="row" style="margin-top:12px"><button class="btn primary" data-action="probe-http-run"' + (http.busy ? ' disabled' : '') + '>' + icon('search') + (http.busy ? '探测中…' : '开始探测') + '</button><span class="help-text">默认严格校验证书；证书异常时只做一次显式降级并标记“未通过校验”。</span></div>' +
            '<div id="probe-http-result" style="margin-top:14px">' + Pages.probeHttpResult(state) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('search') + 'DNS 诊断</h3></div><span class="section-hint">多解析器对比</span></div>' +
          '<div class="card-body">' +
            '<div class="form-grid g3">' +
              '<div class="field span-full"><label class="label">域名 / IP（PTR）</label><input class="input mono" data-role="probe-dns-name" placeholder="www.example.com" value="' + esc(dns.name || '') + '"></div>' +
              '<div class="field"><label class="label">记录类型</label><select class="select" data-role="probe-dns-type">' + types.map(type => '<option value="' + type + '"' + ((dns.type || 'A') === type ? ' selected' : '') + '>' + type + '</option>').join('') + '</select></div>' +
              '<div class="field"><label class="label">超时 (ms)</label><input class="input mono" type="number" min="300" max="10000" step="100" data-role="probe-dns-timeout" value="' + esc(dns.timeout || 3000) + '"></div>' +
              '<div class="field"><label class="label">解析服务器</label><input class="input mono" data-role="probe-dns-servers" placeholder="留空=系统默认，最多 6 个" value="' + esc(dns.servers || '') + '"></div>' +
            '</div>' +
            '<div class="row" style="margin-top:12px"><button class="btn primary" data-action="probe-dns-run"' + (dns.busy ? ' disabled' : '') + '>' + icon('search') + (dns.busy ? '查询中…' : '执行查询') + '</button><span class="help-text">多个服务器用逗号、空格或换行分隔。</span></div>' +
            '<div id="probe-dns-result" style="margin-top:14px">' + Pages.probeDnsResult(state) + '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  /* --------------------------------------------------- capture analysis */

  function captureUi(state) {
    if (!state.captureUI) state.captureUI = { tab: 'analysis', filter: '', analysis: null, stream: null, object: null, error: '', busy: false };
    return state.captureUI;
  }
  function hierarchyRows(analysis) {
    const rows = analysis.hierarchy || [];
    if (!rows.length) return '<tr><td colspan="4" class="muted">没有匹配的报文</td></tr>';
    return rows.map(row => '<tr><td style="padding-left:' + (8 + row.depth * 14) + 'px" class="primary-cell">' + esc(row.protocol) + '</td>' +
      '<td class="right mono">' + row.packets + '</td><td class="right mono">' + H.bytesText(row.bytes) + '</td><td class="right mono">' + num(row.share, 1) + '%</td></tr>').join('');
  }
  function talkerRows(analysis) {
    const rows = analysis.talkers || [];
    if (!rows.length) return '<tr><td colspan="4" class="muted">没有会话</td></tr>';
    return rows.slice(0, 20).map(row => '<tr><td class="mono xs">' + esc(row.a.addr) + (row.a.port == null ? '' : ':' + row.a.port) + ' ↔ ' + esc(row.b.addr) + (row.b.port == null ? '' : ':' + row.b.port) + '</td>' +
      '<td class="right mono">' + row.packets + '</td><td class="right mono">' + H.bytesText(row.bytes) + '</td><td class="right"><span class="badge plain">' + esc(String(row.proto || '').toUpperCase()) + '</span></td></tr>').join('');
  }
  function streamRows(state, analysis) {
    const rows = analysis.streams || [];
    if (!rows.length) return '<tr><td colspan="6" class="muted">没有 TCP 流</td></tr>';
    return rows.slice(0, 100).map(row => {
      const client = row.client.addr + ':' + (row.client.port == null ? '' : row.client.port);
      const server = row.server.addr + ':' + (row.server.port == null ? '' : row.server.port);
      return '<tr><td class="mono xs">' + esc(client) + '</td><td class="mono xs">' + esc(server) + '</td>' +
        '<td class="right mono">' + row.packets + '</td><td class="right mono">' + H.bytesText(row.bytes) + '</td>' +
        '<td>' + (row.http ? '<span class="badge info plain">HTTP</span> ' : '') + (row.tls ? '<span class="badge purple plain">TLS</span>' : '') + '</td>' +
        '<td class="right"><button class="btn sm" data-action="capture-follow" data-key="' + esc(row.key) + '">跟随流</button></td></tr>';
    }).join('');
  }
  function objectRows(analysis) {
    const rows = analysis.objects || [];
    if (rows.length) {
      return '<div class="table-wrap scroll-y" style="max-height:260px"><table class="data compact"><thead><tr><th>方法</th><th>主机 / 路径</th><th>状态</th><th>类型</th><th class="right">大小</th><th class="right">操作</th></tr></thead><tbody>' +
        rows.map(object => '<tr><td><span class="badge plain">' + esc(object.method) + '</span></td>' +
          '<td class="mono xs">' + esc(object.host || object.server.addr) + '<div class="muted">' + esc(object.path) + '</div></td>' +
          '<td class="mono">' + esc(object.status) + '</td><td class="mono xs">' + esc(object.contentType || '—') + '</td>' +
          '<td class="right mono">' + H.bytesText(object.length) + (object.truncated ? ' <span class="badge warn plain">截断</span>' : '') + '</td>' +
          '<td class="right"><div class="btn-group"><button class="btn sm" data-action="capture-object-preview" data-id="' + esc(object.id) + '">预览</button><button class="btn sm" data-action="capture-object-export" data-id="' + esc(object.id) + '">导出</button></div></td></tr>').join('') +
        '</tbody></table></div>';
    }
    if (analysis.objectError) return '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(analysis.objectError) + '</span></div>';
    return empty('download', '没有可导出的 HTTP 对象', '当前缓冲区中没有完整的 HTTP 请求/响应，或正文为空。');
  }
  function streamPanel(stream) {
    if (!stream) return '';
    const client = stream.client.addr + ':' + (stream.client.port == null ? '' : stream.client.port);
    const server = stream.server.addr + ':' + (stream.server.port == null ? '' : stream.server.port);
    return '<div class="card" style="margin-bottom:14px;border-color:var(--accent-line)">' +
      '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('route') + 'TCP 流 · ' + esc(client) + ' → ' + esc(server) + '</h3></div>' +
        '<div class="row"><span class="section-hint">' + stream.packets + ' 个报文 · 客户端 ' + H.bytesText(stream.clientBytes) + ' · 服务端 ' + H.bytesText(stream.serverBytes) + '</span><button class="btn sm" data-action="capture-follow-close">' + icon('close') + '关闭</button></div></div>' +
      '<div class="card-body">' +
        (stream.truncated ? '<div class="mini-note warn-note" style="margin-bottom:10px">' + icon('alert') + '<span>流内容超过 4 MB，仅重组了前 4 MB。</span></div>' : '') +
        '<div class="grid cols-2" style="gap:12px">' +
          '<div><div class="section-title" style="margin-bottom:6px">客户端 → 服务端 ' + (stream.clientBinary ? '<span class="badge warn plain">二进制</span>' : '') + '</div><pre class="code-block" style="max-height:360px">' + esc(stream.clientText || '—') + '</pre></div>' +
          '<div><div class="section-title" style="margin-bottom:6px">服务端 → 客户端 ' + (stream.serverBinary ? '<span class="badge warn plain">二进制</span>' : '') + '</div><pre class="code-block" style="max-height:360px">' + esc(stream.serverText || '—') + '</pre></div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  function objectPreviewPanel(object) {
    if (!object) return '';
    let text = '';
    let binary = false;
    try {
      const raw = atob(String(object.base64 || ''));
      const limit = Math.min(raw.length, 256 * 1024);
      let printable = 0;
      for (let i = 0; i < Math.min(limit, 4096); i += 1) {
        const code = raw.charCodeAt(i);
        if (code === 9 || code === 10 || code === 13 || (code >= 32 && code < 127) || code >= 0xc0) printable += 1;
      }
      binary = printable / Math.max(1, Math.min(limit, 4096)) < 0.82;
      text = raw.slice(0, limit);
    } catch { binary = true; }
    return '<div class="card" style="margin-bottom:14px;border-color:var(--accent-line)">' +
      '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('download') + '对象预览 · ' + esc(object.filename) + '</h3></div>' +
        '<div class="row"><span class="section-hint">' + esc(object.contentType || '') + ' · ' + H.bytesText(object.length) + (object.truncated ? ' · 已截断' : '') + '</span><button class="btn sm" data-action="capture-object-close">' + icon('close') + '关闭</button></div></div>' +
      '<div class="card-body">' + (binary ? '<div class="mini-note">' + icon('info') + '<span>二进制内容不在此处展开，可直接导出后查看。</span></div>' : '<pre class="code-block" style="max-height:360px">' + esc(text) + '</pre>') + '</div>' +
    '</div>';
  }
  Pages.captureAnalysisPanel = function (state) {
    const ui = captureUi(state);
    const analysis = ui.analysis;
    const tabs = analysis ? '<div class="row wrap" style="gap:14px;margin-bottom:12px">' +
      '<span class="badge ' + (analysis.filterParsed ? 'ok' : 'warn') + ' plain">匹配 ' + analysis.matched + ' / ' + analysis.total + '</span>' +
      '<span class="stat-pair">字节 <strong>' + H.bytesText(analysis.bytes) + '</strong></span>' +
      '<span class="stat-pair">时长 <strong>' + durationText(analysis.durationMs) + '</strong></span>' +
      '<span class="stat-pair">分析于 <strong>' + timeText(analysis.at) + '</strong></span>' +
      '<span class="stat-pair">TCP 流 <strong>' + analysis.streams.length + '</strong></span>' +
      '<span class="stat-pair">HTTP 对象 <strong>' + analysis.objects.length + '</strong></span>' +
      (analysis.filterError ? '<span class="badge warn plain">过滤语法回退为子串：' + esc(analysis.filterError) + '</span>' : '') +
      '</div>' : '';
    const body = analysis ? '' +
      streamPanel(ui.stream) + objectPreviewPanel(ui.object) +
      tabs +
      '<div class="grid cols-2" style="align-items:start">' +
        '<div><div class="section-title">协议分层</div><div class="table-wrap" style="max-height:300px"><table class="data compact"><thead><tr><th>协议</th><th class="right">报文</th><th class="right">字节</th><th class="right">占比</th></tr></thead><tbody>' + hierarchyRows(analysis) + '</tbody></table></div></div>' +
        '<div><div class="section-title">Top Talkers</div><div class="table-wrap" style="max-height:300px"><table class="data compact"><thead><tr><th>会话</th><th class="right">报文</th><th class="right">字节</th><th class="right">协议</th></tr></thead><tbody>' + talkerRows(analysis) + '</tbody></table></div></div>' +
      '</div>' +
      '<div class="section-head"><div class="section-title">TCP 流 <span class="count">' + analysis.streams.length + '</span></div><span class="section-hint">重组按序列号排序，缺口以“.”补齐</span></div>' +
      '<div class="table-wrap scroll-y" style="max-height:280px"><table class="data compact"><thead><tr><th>客户端</th><th>服务端</th><th class="right">报文</th><th class="right">字节</th><th>协议</th><th class="right">操作</th></tr></thead><tbody>' + streamRows(state, analysis) + '</tbody></table></div>' +
      '<div class="section-head"><div class="section-title">导出对象 <span class="count">' + analysis.objects.length + '</span></div><span class="section-hint">仅提取完整的 HTTP 响应正文</span></div>' +
      objectRows(analysis)
      : empty('filter', '尚未分析缓冲区', '载入或捕获报文后，点击右上角“分析缓冲区”；显示过滤表达式会同时作用于统计结果。');
    return '<div class="card" style="margin-top:14px" id="capture-analysis">' +
      '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('filter') + '抓包分析</h3></div>' +
        '<div class="row wrap" style="gap:6px"><input class="input mono sm" style="width:240px" data-role="capture-analysis-filter" placeholder="显示过滤：tcp port 443" value="' + esc(ui.filter || '') + '">' +
        '<button class="btn sm primary" data-action="capture-analyze"' + (ui.busy ? ' disabled' : '') + '>' + icon(ui.busy ? 'refresh' : 'search') + (ui.busy ? '分析中…' : '分析缓冲区') + '</button></div>' +
      '</div>' +
      '<div class="card-body" id="capture-analysis-body">' + (ui.error ? '<div class="mini-note warn-note" style="margin-bottom:12px">' + icon('alert') + '<span>' + esc(ui.error) + '</span></div>' : '') + body + '</div>' +
    '</div>';
  };
})();
