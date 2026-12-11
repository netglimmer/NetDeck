/* NetDeck — event and troubleshooting session renderers */
(function () {
  const Pages = window.Pages;
  if (!Pages) return;
  const H = Pages._helpers || {};
  const ops = Pages._ops || (Pages._ops = {});

  function localEsc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }
  function esc(value) {
    return typeof H.esc === 'function' ? H.esc(value) : localEsc(value);
  }
  function localIcon(name) {
    return '<span class="icon" data-icon="' + localEsc(name || 'info') + '" aria-hidden="true"></span>';
  }
  function icon(name) {
    if (typeof H.icon === 'function') return H.icon(name);
    /* Pages._helpers 并不导出 icon，之前只会落到 <span data-icon> 占位符：
       hydrateShellIcons() 只在启动时跑一次，事件页每次重绘后图标都是空方块。 */
    if (typeof window !== 'undefined' && typeof window.icon === 'function') return window.icon(name);
    return localIcon(name);
  }
  function list(value) {
    return Array.isArray(value) ? value : [];
  }
  function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
  function first() {
    for (let i = 0; i < arguments.length; i += 1) {
      const value = arguments[i];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return '';
  }
  function text(value) {
    return String(first(value));
  }
  function idOf(item) {
    return text(first(item && item.id, item && item.eventId, item && item.sessionId));
  }
  function label(value, fallback) {
    return text(value) || fallback || '—';
  }
  function localStamp(value) {
    if (value == null || value === '') return '—';
    const raw = String(value);
    const time = Date.parse(raw);
    if (!Number.isFinite(time)) return raw.slice(0, 19).replace('T', ' ');
    const date = new Date(time);
    const pad = function (number) { return String(number).padStart(2, '0'); };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  }
  function stamp(value) {
    if (typeof H.stampText === 'function') return H.stampText(value);
    if (typeof H.formatTime === 'function') return H.formatTime(value);
    return localStamp(value);
  }
  function localHead(title, eyebrow, description, actions) {
    return '<header class="page-head"><div class="page-head-main">' +
      '<div class="eyebrow">' + esc(eyebrow) + '</div><h1 class="page-title">' + esc(title) + '</h1>' +
      '<p class="page-desc">' + esc(description) + '</p></div><div class="page-actions">' + (actions || '') + '</div></header>';
  }
  function head(state, page, title, eyebrow, description, actions) {
    if (typeof H.head === 'function') {
      try { return H.head(state, page, actions || ''); } catch (error) { /* use the standalone header below */ }
    }
    return localHead(title, eyebrow, description, actions);
  }
  function localEmpty(iconName, title, description) {
    return '<div class="empty"><div class="empty-icon">' + icon(iconName) + '</div><div class="empty-title">' +
      esc(title) + '</div><div class="empty-text">' + esc(description) + '</div></div>';
  }
  function empty(iconName, title, description) {
    if (typeof H.empty === 'function') {
      try { return H.empty(iconName, title, description); } catch (error) { /* use the standalone empty state below */ }
    }
    return localEmpty(iconName, title, description);
  }
  function button(action, caption, iconName, className, id, disabled) {
    return '<button type="button" class="btn ' + (className || '') + '" data-action="' + esc(action) + '"' +
      (id ? ' data-id="' + esc(id) + '"' : '') + (disabled ? ' disabled' : '') + '>' +
      icon(iconName || '') + esc(caption) + '</button>';
  }
  function badge(caption, tone) {
    return '<span class="badge ' + (tone || '') + '"><span class="dot"></span>' + esc(caption) + '</span>';
  }
  function infoRow(key, value, mono) {
    return '<div class="info-row"><span class="k">' + esc(key) + '</span><span class="v' + (mono === false ? ' sans' : '') + '">' +
      esc(value == null || value === '' ? '—' : value) + '</span></div>';
  }
  function selectFilter(role, selected, options) {
    return '<select class="select sm" data-role="' + esc(role) + '" aria-label="' + esc(role) + '">' + options.map(function (option) {
      return '<option value="' + esc(option[0]) + '"' + (text(option[0]) === text(selected) ? ' selected' : '') + '>' + esc(option[1]) + '</option>';
    }).join('') + '</select>';
  }
  function itemStatus(item) {
    return text(first(item && item.status, item && item.state)).toLowerCase().replace(/[\s-]+/g, '_');
  }
  function eventSeverity(event) {
    return text(first(event && event.severity, event && event.level, event && event.priority)).toLowerCase();
  }
  function eventAcked(event) {
    return Boolean(event && (event.acknowledged === true || event.acked === true || event.ackAt || event.acknowledged_at));
  }
  function eventResolved(event) {
    return Boolean(event && (event.resolved === true || event.resolvedAt || event.resolved_at));
  }
  function eventSilenced(event) {
    const until = event && (event.silenceUntil || event.silence_until);
    return Boolean(event && (event.silenced === true || (until && Date.parse(until) > Date.now())));
  }
  function severityBadge(event) {
    const severity = eventSeverity(event);
    if (severity === 'critical' || severity === 'fatal' || severity === 'error' || severity === 'high') return badge('严重', 'danger');
    if (severity === 'warning' || severity === 'warn' || severity === 'medium') return badge('警告', 'warn');
    if (severity === 'info' || severity === 'information' || severity === 'low') return badge('提示', 'info');
    return badge(label(event && (event.severity || event.level), '未知'), '');
  }
  function eventMatches(event, filter) {
    if (filter === 'all') return true;
    if (filter === 'active') return !eventResolved(event);
    if (filter === 'unacknowledged') return !eventAcked(event) && !eventResolved(event);
    if (filter === 'acknowledged') return eventAcked(event);
    if (filter === 'resolved') return eventResolved(event);
    if (filter === 'silenced') return eventSilenced(event);
    if (filter === 'critical') return ['critical', 'fatal', 'error', 'high'].indexOf(eventSeverity(event)) >= 0;
    if (filter === 'warning') return ['warning', 'warn', 'medium'].indexOf(eventSeverity(event)) >= 0;
    if (filter === 'info') return ['info', 'information', 'low'].indexOf(eventSeverity(event)) >= 0;
    return true;
  }
  function eventRules(state) {
    const rules = list(first(state.opsEventRules, state.opsRules));
    return rules.filter(function (rule) { return rule && typeof rule === 'object'; });
  }
  function eventStatus(event) {
    if (eventResolved(event)) return { label: '已解决', tone: 'ok' };
    if (eventSilenced(event)) return { label: eventAcked(event) ? '已确认 · 已静默' : '已静默', tone: 'purple' };
    if (eventAcked(event)) return { label: '已确认', tone: '' };
    if (itemStatus(event) === 'pending') return { label: '累计阈值中', tone: 'info' };
    return { label: '待处理', tone: 'warn' };
  }
  function eventRecommendation(event) {
    const type = text(first(event && event.type, event && event.category, event && event.source)).toLowerCase();
    if (type.indexOf('ping') >= 0 || type.indexOf('batch') >= 0 || type.indexOf('host.down') >= 0) {
      return { page: 'ping', action: '打开 Ping', text: '先确认目标供电与链路，再检查网关、VLAN 和路由；用 Ping 与路径诊断定位中断位置。' };
    }
    if (type.indexOf('network') >= 0 || type.indexOf('adapter') >= 0) {
      return { page: 'routes', action: '检查路由', text: '核对网卡地址、网关和默认路由，确认故障未影响正在使用的管理连接。' };
    }
    if (type.indexOf('service') >= 0) {
      return { page: 'services', action: '检查服务', text: '查看服务运行状态、监听地址和端口占用，核对依赖项后重新启动受影响服务。' };
    }
    if (type.indexOf('snmp') >= 0) {
      return { page: 'snmp', action: '打开 SNMP', text: '确认设备可达性、SNMP 版本与凭据，检查社区或用户权限及 Trap 接收配置。' };
    }
    if (type.indexOf('capture') >= 0) {
      return { page: 'capture', action: '分析抓包', text: '定位异常会话与 Top Talkers，检查重传、连接失败及异常流量来源。' };
    }
    if (type.indexOf('lanim') >= 0) {
      return { page: 'lanim', action: '检查通讯', text: '核对对端身份、网卡与端口配置，确认加密兼容性后再恢复通讯。' };
    }
    if (type.indexOf('terminal') >= 0) {
      return { page: 'terminal', action: '检查终端', text: '核对主机指纹是否来自可信变更；未确认前不要覆盖已保存的主机密钥。' };
    }
    return { page: '', action: '', text: '复核事件摘要与发生时间，检查相关目标和最近配置，确认影响后处理并保留证据。' };
  }
  function navButton(page, caption, iconName) {
    return '<button type="button" class="btn outline sm" data-nav="' + esc(page) + '">' + icon(iconName) + esc(caption) + '</button>';
  }
  /* ---------- 事件中心：派生数据与轻量格式化 ----------
     时间一律按“距今多久”显示，因为值班工程师判断的是新鲜度，不是秒针；
     绝对时间保留在展开的详情里备查。 */
  const SEVERITY_ORDER = { critical: 0, fatal: 0, error: 0, high: 0, warning: 1, warn: 1, medium: 1, info: 2, information: 2, low: 2 };
  function severityRankOf(event) {
    const rank = SEVERITY_ORDER[eventSeverity(event)];
    return rank === undefined ? 3 : rank;
  }
  function severityClass(event) {
    const rank = severityRankOf(event);
    return rank === 0 ? 'critical' : rank === 1 ? 'warning' : 'info';
  }
  function eventTimeMs(event) {
    const parsed = Date.parse(first(event && event.lastSeen, event && event.updatedAt, event && event.createdAt, event && event.firstSeen));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function eventTimes(event) {
    const parsed = Date.parse(first(event && event.firstSeen, event && event.createdAt));
    return Number.isFinite(parsed) ? parsed : eventTimeMs(event);
  }
  function eventCount(event) {
    const raw = Number(first(event && event.count, event && event.occurrences, event && event.occurrenceCount, 1));
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 1;
  }
  function relativeTime(value) {
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return '—';
    const diff = Date.now() - at;
    if (diff < -45000) return stamp(value);
    if (diff < 45000) return '刚刚';
    if (diff < 3600000) return Math.round(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.round(diff / 3600000) + ' 小时前';
    if (diff < 7 * 86400000) return Math.round(diff / 86400000) + ' 天前';
    return stamp(value);
  }
  function compactDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 60) return total + ' 秒';
    if (total < 3600) return Math.round(total / 60) + ' 分钟';
    if (total < 86400) return Math.round(total / 3600) + ' 小时';
    return Math.round(total / 86400) + ' 天';
  }
  function silenceRemaining(event) {
    const parsed = Date.parse(first(event && event.silenceUntil, event && event.silence_until));
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(0, parsed - Date.now());
  }
  function eventSourceOf(event) {
    return text(first(event && event.source, event && event.type, event && event.category)) || '未标注';
  }
  function eventTargetOf(event) {
    return text(first(event && event.target, event && event.sourceAddr, event && event.host, event && event.ip));
  }
  function eventHaystack(event) {
    return [event.title, event.name, event.summary, event.message, event.description, event.target, event.sourceAddr,
      event.source, event.type, event.code, event.fingerprint, event.adapterId].map(text).join(' ').toLowerCase();
  }
  /* 统计卡可点击：一张卡就是一次常用筛选，省掉“先选下拉再找列表”的来回。 */
  function statButton(options) {
    return '<button type="button" class="stat-card stat-click' + (options.active ? ' is-active' : '') + '"' +
      ' data-action="ops-event-quick-filter" data-filter="' + esc(options.filter || 'all') + '"' +
      (options.range ? ' data-range="' + esc(options.range) + '"' : '') +
      ' aria-pressed="' + (options.active ? 'true' : 'false') + '"' +
      (options.title ? ' title="' + esc(options.title) + '"' : '') + '>' +
      '<span class="stat-top"><span class="stat-label">' + esc(options.label) + '</span>' +
      '<span class="stat-icon ' + esc(options.tone || '') + '">' + icon(options.icon || 'activity') + '</span></span>' +
      '<span class="stat-body"><span class="stat-value">' + esc(options.value) + '</span>' +
      '<span class="stat-meta">' + esc(options.meta || '') + '</span></span></button>';
  }
  function textFilter(role, value, placeholder, label, title) {
    return '<span class="search-field"><span class="search-icon">' + icon('search') + '</span>' +
      '<input class="input" data-role="' + esc(role) + '" placeholder="' + esc(placeholder) + '" aria-label="' + esc(label) + '"' +
      (title ? ' title="' + esc(title) + '"' : '') +
      ' value="' + esc(value || '') + '"></span>';
  }
  function labelledSelect(role, selected, options, caption) {
    return '<label class="filter-select"><span>' + esc(caption) + '</span>' + selectFilter(role, selected, options) + '</label>';
  }

  /* filterEvents 是事件页唯一的筛选入口：渲染层与 app.js 的批量操作共用它，
     避免“看到的”和“被确认的”两批事件不一致。 */
  ops.filterEvents = function (state) {
    state = object(state);
    const all = list(state.opsEvents).filter(function (item) { return item && typeof item === 'object'; });
    const filter = text(first(state.opsEventFilter, 'active')).toLowerCase();
    const query = text(state.opsEventQuery).trim().toLowerCase();
    const range = text(first(state.opsEventRange, 'all')).toLowerCase();
    const source = text(first(state.opsEventSource, 'all'));
    const target = text(state.opsEventTarget);
    const sort = text(first(state.opsEventSort, 'severity')).toLowerCase();
    const windowMs = range === '1h' ? 3600000 : range === '24h' ? 86400000 : range === '7d' ? 7 * 86400000 : 0;
    const cutoff = windowMs ? Date.now() - windowMs : 0;
    const rows = all.filter(function (event) {
      if (!eventMatches(event, filter)) return false;
      /* 没有可解析时间的事件保留：宁可多显示，也不要让记录凭空消失。 */
      if (cutoff) { const at = eventTimeMs(event); if (at && at < cutoff) return false; }
      if (source !== 'all' && eventSourceOf(event) !== source) return false;
      if (target && eventTargetOf(event) !== target) return false;
      if (query && eventHaystack(event).indexOf(query) < 0) return false;
      return true;
    });
    rows.sort(function (a, b) {
      if (sort === 'recent') return eventTimeMs(b) - eventTimeMs(a);
      if (sort === 'oldest') return eventTimes(a) - eventTimes(b);
      if (sort === 'count') {
        const diff = eventCount(b) - eventCount(a);
        if (diff) return diff;
        return eventTimeMs(b) - eventTimeMs(a);
      }
      const rank = severityRankOf(a) - severityRankOf(b);
      if (rank) return rank;
      return eventTimeMs(b) - eventTimeMs(a);
    });
    const active = all.filter(function (event) { return !eventResolved(event); });
    const countBy = function (listValue, key) {
      const map = new Map();
      listValue.forEach(function (event) {
        const value = key(event);
        if (!value) return;
        const hit = map.get(value) || { name: value, events: 0, times: 0 };
        hit.events += 1;
        hit.times += eventCount(event);
        map.set(value, hit);
      });
      return Array.from(map.values()).sort(function (a, b) {
        if (b.events !== a.events) return b.events - a.events;
        return a.name.localeCompare(b.name);
      });
    };
    const recent = all.filter(function (event) {
      const at = eventTimeMs(event);
      return !at || at >= Date.now() - 7 * 86400000;
    });
    return {
      all: all, rows: rows, filter: filter, query: query, range: range, source: source, target: target, sort: sort,
      active: active,
      unacknowledged: active.filter(function (event) { return !eventAcked(event); }),
      /* pending 只在当前筛选结果内统计：批量确认的作用域必须与屏幕上看到的一致。 */
      pending: rows.filter(function (event) { return !eventAcked(event) && !eventResolved(event); }),
      critical: active.filter(function (event) { return severityRankOf(event) === 0; }),
      silenced: active.filter(eventSilenced),
      targets: countBy(active, eventTargetOf),
      sources: countBy(all, eventSourceOf),
      recent7: recent,
      resolved7: recent.filter(eventResolved).length,
      lastSeen: active.reduce(function (max, event) { return Math.max(max, eventTimeMs(event)); }, 0),
      hasFilters: Boolean(query || target || source !== 'all' || range !== 'all' || filter !== 'active')
    };
  };

  function eventRow(state, event, expanded) {
    const id = idOf(event);
    const status = eventStatus(event);
    const recommendation = eventRecommendation(event);
    const remaining = silenceRemaining(event);
    const target = label(eventTargetOf(event));
    const linkedSession = text(event.sessionId);
    const detailFields = [
      ['事件类型', label(first(event.type, event.category), '未标注'), true],
      ['来源 / 代码', [eventSourceOf(event), label(event.code, '')].filter(Boolean).join(' · '), true],
      ['首次发生', stamp(event.firstSeen || event.createdAt) + ' · ' + relativeTime(event.firstSeen || event.createdAt), false],
      ['最近发生', stamp(event.lastSeen || event.updatedAt) + ' · ' + relativeTime(event.lastSeen || event.updatedAt), false],
      ['累计次数', eventCount(event) + ' 次', true],
      ['网卡 / 会话', [label(event.adapterId, ''), linkedSession ? '会话 ' + linkedSession.slice(0, 8) : '未关联'].filter(Boolean).join(' · '), true],
      ['去重指纹', label(event.fingerprint || event.code, '未记录'), true],
      ['事件标识', label(id, '—'), true]
    ];
    const detail = detailFields.map(function (field) {
      return '<span class="event-detail-item"><b>' + esc(field[0]) + '</b><i class="' + (field[2] ? 'mono' : '') + '">' + esc(field[1]) + '</i></span>';
    }).join('');
    return '<article class="event-item severity-' + esc(severityClass(event)) + (expanded ? ' is-expanded' : '') + '"' +
      ' data-role="ops-event-row" data-id="' + esc(id) + '">' +
      '<div class="event-main"><div class="event-title-row">' + severityBadge(event) + badge(status.label, status.tone) +
        (remaining ? badge('静默剩余 ' + compactDuration(remaining), 'purple') : '') +
        '<h4 class="event-title">' + esc(label(event.title || event.name || event.message, '未命名事件')) + '</h4></div>' +
        '<p class="event-summary">' + esc(label(event.summary || event.message || event.description, '暂无异常摘要')) + '</p>' +
        '<div class="event-targets"><span class="event-field"><span>目标</span><strong class="mono">' + esc(target) + '</strong></span>' +
          '<span class="event-field"><span>来源</span><strong class="mono">' + esc(label(eventSourceOf(event))) + '</strong></span>' +
          '<span class="event-field"><span>发生</span><strong>' + esc(eventCount(event)) + ' 次</strong></span></div>' +
        '<div class="event-times"><span title="' + esc(stamp(event.firstSeen || event.createdAt)) + '">首次 ' + esc(relativeTime(event.firstSeen || event.createdAt)) + '</span>' +
          '<span title="' + esc(stamp(event.lastSeen || event.updatedAt || event.createdAt)) + '">最近 ' + esc(relativeTime(event.lastSeen || event.updatedAt || event.createdAt)) + '</span>' +
          '<button type="button" class="btn ghost sm" data-action="ops-event-detail" data-id="' + esc(id) + '"' +
          ' aria-expanded="' + (expanded ? 'true' : 'false') + '">' + icon('chevron-right') +
          esc(expanded ? '收起详情' : '详情 / 原始时间') + '</button></div></div>' +
      '<div class="event-response"><div class="event-recommend"><span class="event-recommend-label">建议动作</span><p>' + esc(recommendation.text) + '</p>' +
        (recommendation.page ? navButton(recommendation.page, recommendation.action, recommendation.page === 'services' ? 'server' : recommendation.page === 'routes' ? 'route' : 'activity') : '') + '</div>' +
        '<div class="event-buttons">' + button('ops-event-create-session', '创建排障会话', 'terminal', 'ghost sm', id) +
          (linkedSession ? button('ops-session-open', '打开会话', 'layers', 'ghost sm', linkedSession) : '') +
          button('ops-event-ack', '确认', 'check', 'ghost sm', id, eventAcked(event)) +
          button('ops-event-silence', '静默 1 小时', 'bell', 'ghost sm', id, eventSilenced(event)) +
          button('ops-event-resolve', '标记已解决', 'check', 'ghost sm', id, eventResolved(event)) + '</div></div>' +
      (expanded ? '<div class="event-detail">' + detail + '</div>' : '') + '</article>';
  }
  ops.eventRowHtml = eventRow;

  function historyStrip(state, model) {
    const rows = model.rows.length ? [] : model.recent7.slice().sort(function (a, b) { return eventTimeMs(b) - eventTimeMs(a); }).slice(0, 5);
    if (!rows.length) return '';
    const items = rows.map(function (event) {
      const status = eventStatus(event);
      return '<button type="button" class="event-history-row" data-action="ops-event-show" data-id="' + esc(idOf(event)) + '">' +
        severityBadge(event) + '<span class="event-history-title">' + esc(label(event.title || event.message, '未命名事件')) + '</span>' +
        '<span class="event-history-meta">' + esc(label(eventTargetOf(event), '无目标')) + ' · ' + esc(status.label) + ' · ' + esc(relativeTime(event.lastSeen || event.createdAt)) + '</span>' +
        icon('chevron-right') + '</button>';
    }).join('');
    return '<div class="event-history"><div class="event-history-head">最近 7 天记录 · ' + model.recent7.length + ' 条</div>' + items + '</div>';
  }
  function eventEmptyState(state, model) {
    if (state.opsLoading) return empty('refresh', '正在读取事件', '正在从本机运维引擎同步事件记录与规则。');
    if (!model.rows.length && model.hasFilters) {
      return '<div class="event-empty-state">' + empty('filter', '没有匹配的事件', '当前筛选条件下没有记录；下方仍是最近 7 天的原始记录，可直接查看。') +
        '<div class="event-empty-actions">' + button('ops-event-clear-filter', '清空筛选', 'refresh', 'outline') + '</div>' +
        historyStrip(state, model) + '</div>';
    }
    if (!model.rows.length) {
      return '<div class="event-empty-state">' + empty('check', '当前未发现活动异常', '监控引擎持续汇总 Ping、服务、路由、SNMP、抓包与局域网通讯事件；达到规则阈值后会自动生成异常记录。') +
        '<div class="event-check-meta"><span>最近检查：' + esc(state.opsLastCheckedAt ? stamp(state.opsLastCheckedAt) : '等待首次同步') + '</span>' +
          '<span>近 7 天：' + model.recent7.length + ' 条</span><span>已解决：' + model.resolved7 + ' 条</span><span>静默中：' + model.silenced.length + ' 条</span></div>' +
        '<div class="event-empty-actions">' + button('ops-event-refresh', '立即检查', 'refresh', 'outline') +
          button('ops-event-rules', '查看监控规则', 'sliders', 'outline') + button('ops-session-new', '新建排障会话', 'terminal', 'ghost') + '</div>' +
        historyStrip(state, model) + '</div>';
    }
    return '';
  }
  ops.eventHtml = function (state) {
    state = object(state);
    const model = ops.filterEvents(state);
    const events = model.all;
    const expanded = object(state.opsEventExpanded);
    const eventWin = Pages.listWindow(state, 'events', model.rows.length, 20);
    const dayWindow = Date.now() - 86400000;
    const last24Rows = events.filter(function (event) { return eventTimeMs(event) >= dayWindow; });
    /* 统计卡取值必须是数字，直接把数组塞进去会渲染成 [object Object]。 */
    const last24 = last24Rows.length;
    const last24Active = last24Rows.filter(function (event) { return !eventResolved(event); }).length;
    const rows = model.rows.slice(eventWin.from, eventWin.to).map(function (event) {
      return eventRow(state, event, expanded[idOf(event)] === true);
    }).join('');
    const rules = eventRules(state);
    /* 规则命中数按事件类型统计（引擎里 rule.id === event.type），
       这样“哪条规则真的在工作、哪条从未触发”一眼可见，也不用额外查引擎。 */
    const ruleHits = (function () {
      const map = Object.create(null);
      const cutoff = Date.now() - 7 * 86400000;
      events.forEach(function (event) {
        const key = text(first(event.type, event.category));
        if (!key) return;
        const at = eventTimeMs(event);
        if (at && at < cutoff) return;
        const hit = map[key] || { events: 0, times: 0, active: 0 };
        hit.events += 1;
        hit.times += eventCount(event);
        if (!eventResolved(event)) hit.active += 1;
        map[key] = hit;
      });
      return map;
    })();
    const triggered = rules.filter(function (rule) { return (ruleHits[rule.id] || {}).events; }).length;
    const shownRules = state.opsRulesHitOnly ? rules.filter(function (rule) { return (ruleHits[rule.id] || {}).events; }) : rules;
    const severityNames = { info: '提示', warning: '警告', critical: '严重' };
    const ruleRows = shownRules.map(function (rule) {
      const hit = ruleHits[rule.id] || { events: 0, times: 0, active: 0 };
      const enabled = rule.enabled !== false;
      /* 规则行改成两列网格：第一行“规则名 + 命中数 + 开关”，第二行整宽放阈值说明。
         三个元素挤在一行时“冷却 60 秒”会被拆成两行，读起来像坏了。 */
      return '<div class="rule-row' + (hit.events ? ' has-hit' : '') + (enabled ? '' : ' is-off') + '">' +
        '<span class="rule-name" title="' + esc(rule.id) + '">' + esc(label(rule.name || rule.title || rule.type || rule.id, '未命名规则')) + '</span>' +
        '<span class="rule-side">' + (hit.events
          ? '<button type="button" class="rule-hit" data-action="ops-event-rule-focus" data-rule="' + esc(rule.id) + '"' +
            ' title="近 7 天触发 ' + hit.events + ' 条事件、累计 ' + hit.times + ' 次' + (hit.active ? '，其中 ' + hit.active + ' 条未解决' : '') + '，点击查看">' + hit.events + ' 条 / ' + hit.times + ' 次</button>'
          : '<span class="rule-quiet">近 7 天未触发</span>') +
        /* 徽章只说开关状态，命中情况交给左侧的数字，避免“启用 · 3”这种半截信息。 */
        badge(enabled ? '已启用' : '已停用', enabled ? (hit.active ? 'warn' : 'ok') : '') + '</span>' +
        '<span class="rule-meta">阈值 ' + esc(label(rule.threshold, 1)) + ' 次 · ' + esc(severityNames[text(rule.severity)] || label(rule.severity, '警告')) +
        ' · 冷却 ' + esc(Math.round(Number(rule.cooldownMs == null ? 60000 : rule.cooldownMs) / 1000)) + ' 秒</span></div>';
    }).join('');
    const targetChips = model.targets.slice(0, 8).map(function (item) {
      const on = model.target === item.name;
      return '<button type="button" class="chip' + (on ? ' active' : '') + '" data-action="ops-event-target" data-target="' + esc(item.name) + '"' +
        ' title="' + esc(item.name) + '：' + item.events + ' 条事件 / ' + item.times + ' 次">' + esc(item.name) + '<strong>' + item.events + '</strong></button>';
    }).join('');
    const pendingAck = model.unacknowledged.length;
    const actions = button('ops-event-refresh', '刷新', 'refresh', 'outline') + button('ops-event-rules', '告警规则', 'sliders', 'outline') + button('ops-event-export', '导出事件', 'download', 'outline');
    return '<section class="page event-page" data-page="events">' +
      head(state, 'events', '事件中心', 'Event Center', '先处理当前异常，再确认、静默或关闭；卡片与筛选栏可直接下钻到目标、时间与来源。', actions) +
      '<div class="grid cols-4 event-overview">' +
        statButton({ label: '当前异常', value: model.active.length, meta: model.active.length ? '未解决的活动事件' : '没有未解决事件', icon: 'activity', tone: 'blue', filter: 'active', active: model.filter === 'active' && model.range === 'all', title: '只看当前异常' }) +
        statButton({ label: '严重异常', value: model.critical.length, meta: model.critical.length ? '优先检查业务影响' : '暂无严重级别记录', icon: 'alert', tone: 'red', filter: 'critical', active: model.filter === 'critical', title: '只看严重级别事件' }) +
        statButton({ label: '待确认', value: pendingAck, meta: pendingAck ? '可一键批量确认' : '活动事件均已确认', icon: 'bell', tone: 'amber', filter: 'unacknowledged', active: model.filter === 'unacknowledged', title: '只看待确认事件' }) +
        statButton({ label: '近 24 小时', value: last24, meta: last24Active ? last24Active + ' 条仍未解决' : '新增异常都已闭环', icon: 'clock', tone: 'purple', filter: 'all', range: '24h', active: model.range === '24h', title: '查看全部事件的近 24 小时记录' }) +
      '</div>' +
      '<div class="grid split-wide event-layout"><div class="card"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('alert') +
        (model.filter === 'active' ? '当前异常' : '事件列表') + '</h3><div class="card-sub">' +
        esc(model.rows.length ? '匹配 ' + model.rows.length + ' 条 / 全部 ' + events.length + ' 条 · 最近一条 ' + (model.lastSeen ? relativeTime(new Date(model.lastSeen).toISOString()) : '无记录') : '按规则自动汇总，确认不等于解决') + '</div></div>' +
        '<div class="card-actions">' + selectFilter('ops-event-filter', model.filter, [['active', '当前异常'], ['unacknowledged', '待确认'], ['critical', '严重'], ['warning', '警告'], ['info', '提示'], ['acknowledged', '已确认'], ['silenced', '已静默'], ['resolved', '已解决'], ['all', '全部事件']]) + '</div></div>' +
        '<div class="table-toolbar"><div class="table-toolbar-left">' +
          textFilter('ops-event-query', state.opsEventQuery, '搜索标题 / 目标 / 代码', '搜索事件', '支持标题、摘要、目标、来源、代码与去重指纹') +
          labelledSelect('ops-event-range', model.range, [['all', '不限时间'], ['1h', '近 1 小时'], ['24h', '近 24 小时'], ['7d', '近 7 天']], '时间') +
          labelledSelect('ops-event-source', model.source, [['all', '全部来源']].concat(model.sources.slice(0, 16).map(function (item) { return [item.name, item.name + ' (' + item.events + ')']; })), '来源') +
          labelledSelect('ops-event-sort', model.sort, [['severity', '按严重程度'], ['recent', '按最近发生'], ['count', '按发生次数'], ['oldest', '按首次发生']], '排序') +
        '</div><div class="table-toolbar-right">' +
          (model.pending.length ? '<button type="button" class="btn outline sm" data-action="ops-event-ack-all" title="确认当前筛选结果中的 ' + model.pending.length + ' 条事件；确认不会关闭事件">' +
            icon('check') + '全部确认 ' + model.pending.length + '</button>' : '') +
          (model.hasFilters ? button('ops-event-reset-filters', '清空筛选', 'refresh', 'ghost sm') : '') +
        '</div></div>' +
        (model.targets.length ? '<div class="event-chips"><span class="event-chips-label">受影响目标</span>' +
          (model.target ? '<button type="button" class="chip active" data-action="ops-event-target" data-target="">全部目标</button>' : '') +
          targetChips + '<span class="section-hint">' + model.targets.length + ' 个目标' + (model.targets.length > 8 ? '（显示前 8 个）' : '') + '</span></div>' : '') +
        '<div class="event-list" id="ops-event-list">' + (rows || eventEmptyState(state, model)) + '</div>' + Pages.listPager(state, 'events', model.rows.length, 20, '条') +
        '<div class="card-foot"><span>静默仅抑制提醒，不会删除事件证据</span><span class="mono">' + model.rows.length + ' / ' + events.length + '</span></div></div>' +
      '<div class="stack"><div class="card event-guide"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('check') + '处理顺序</h3>' +
        '<div class="card-sub">' + (pendingAck ? pendingAck + ' 条事件等待确认' : '活动事件都已确认，恢复后记得标记解决') + '</div></div></div><div class="card-body">' +
        '<ol class="event-steps"><li><strong>确认影响</strong><span>核对目标、来源与最近发生时间。</span></li><li><strong>执行建议</strong><span>从对应诊断工具或服务页继续检查。</span></li><li><strong>更新状态</strong><span>确认已知晓，恢复后标记为已解决。</span></li></ol></div></div>' +
        '<div class="card" id="ops-event-rules"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('sliders') + '监控规则</h3>' +
        '<div class="card-sub">共 ' + rules.length + ' 条，近 7 天 ' + triggered + ' 条有触发</div></div>' +
        '<div class="card-actions">' +
          '<button type="button" class="btn ghost sm' + (state.opsRulesHitOnly ? ' is-active' : '') + '" data-action="ops-event-rules-hit-only"' +
          ' aria-pressed="' + (state.opsRulesHitOnly ? 'true' : 'false') + '">' + icon('filter') + '仅看已触发</button></div></div>' +
        '<div class="card-body rule-list">' + (ruleRows || empty('filter', '没有触发的规则', '近 7 天内没有任何规则产生事件，可切换回全部规则。')) + '</div>' +
        '<div class="card-foot"><span>阈值、级别与提醒频率保存后立即生效</span>' + button('ops-event-rules', '管理', 'sliders', 'ghost sm') + '</div></div></div></div></section>';
  };
  Pages.events = ops.eventHtml;

  function activeSession(state, sessions) {
    return sessions.find(function (item) { return idOf(item) === text(state.opsActiveSessionId); }) || sessions[0] || null;
  }
  function sessionEvidence(session) {
    return list(first(session && session.evidence, session && session.timeline, session && session.attachments));
  }
  function evidenceRows(session) {
    const evidence = sessionEvidence(session);
    if (!evidence.length) return empty('paperclip', '暂无证据', '运行一次只读诊断，或附加日志片段与事件引用，形成可追溯的排障时间线。');
    const stepEvidence = [];
    const otherEvidence = [];
    evidence.forEach(function (entry) {
      const item = object(entry);
      if (first(item.kind, item.type) === 'diagnosis-step') stepEvidence.push(entry);
      else otherEvidence.push(entry);
    });
    const renderRow = function (entry, index) {
      const item = object(entry);
      const id = text(first(item.id, item.evidenceId, entry));
      const content = first(item.content, item.detail, item.description, item.text, item.value, item.path, item.summary, item.kind);
      const kind = label(first(item.kind, item.type), '证据');
      const metrics = item.metrics && typeof item.metrics === 'object' ? Object.entries(item.metrics).slice(0, 6).map(function (pair) {
        return pair[0] + '=' + (typeof pair[1] === 'object' ? JSON.stringify(pair[1]) : pair[1]);
      }).join(' · ') : '';
      return '<div class="info-row" data-role="ops-evidence-row" data-id="' + esc(id) + '"><span class="k">' +
        esc(stamp(first(item.createdAt, item.timestamp, item.time, session && session.createdAt)) || '—') + '<span class="sub-cell">' + (index + 1) + '. ' + esc(kind) + '</span></span>' +
        '<span class="v sans">' + esc(label(item.title || item.name, kind)) +
        (content ? '<span class="sub-cell">' + esc(typeof content === 'object' ? JSON.stringify(content) : content) + '</span>' : '') +
        (metrics ? '<span class="sub-cell mono">' + esc(metrics) + '</span>' : '') +
        (id ? '<span class="td-actions">' + button('ops-session-remove-evidence', '移除', 'trash', 'ghost sm', id) + '</span>' : '') +
        '</span></div>';
    };
    const rows = otherEvidence.map(renderRow).join('');
    if (!stepEvidence.length) return rows;
    return '<details class="ops-evidence-group"' + (otherEvidence.length ? '' : ' open') + '><summary>' + icon('list') + '诊断步骤<span>' + stepEvidence.length + ' 条</span></summary><div class="info-list">' +
      stepEvidence.map(function (entry, index) { return renderRow(entry, otherEvidence.length + index + 1); }).join('') + '</div></details>' + rows;
  }
  function latestDiagnosis(state, session) {
    const current = state.opsDiagnosis || {};
    if (current.sessionId === idOf(session) && current.report) return current.report;
    const timestamp = entry => {
      const item = object(entry);
      const value = Date.parse(String(first(item.startedAt, item.finishedAt, item.createdAt) || ''));
      return Number.isFinite(value) ? value : 0;
    };
    const entries = sessionEvidence(session).slice().sort((left, right) => timestamp(right) - timestamp(left));
    for (const entry of entries) {
      const item = object(entry);
      if (first(item.kind, item.type) === 'diagnosis' && item.details && typeof item.details === 'object') return item.details;
    }
    return null;
  }
  function diagnosisHtml(state, session, closed) {
    const current = state.opsDiagnosis || {};
    const running = current.sessionId === idOf(session) && current.running;
    const missingTarget = !String(first(session && session.target, session && session.host) || '').trim();
    const port = current.sessionId === idOf(session) ? current.port : (session.diagnosisPort || '443');
    const report = latestDiagnosis(state, session);
    const stopped = report || (current.sessionId === idOf(session) && current.running === false && current.error);
    const statusBadge = badge(running ? '运行中' : stopped ? '已停止' : '未运行', running ? 'warn' : stopped ? '' : 'info');
    const actions = running
      ? button('ops-session-diagnose-cancel', '取消诊断', 'close', 'outline', idOf(session))
      : button('ops-session-diagnose', report ? '重新只读诊断' : '一键只读诊断', 'activity', 'primary', idOf(session), missingTarget);
    let result = missingTarget
      ? '<div class="ops-diagnosis-idle"><strong>请先设置排障目标</strong><span>填写 IP、域名或主机名后，才能执行 DNS、路由与连通性检查。</span></div>'
      : closed
        ? '<div class="ops-diagnosis-idle"><strong>当前会话已关闭</strong><span>已停止自动关联普通工具结果；可修正目标、诊断源与端口，手动重新诊断或导出。</span></div>'
        : '<div class="ops-diagnosis-idle"><strong>尚未运行自动诊断</strong><span>系统默认按目标自动选路。需要固定出口时，在上方“诊断源”选择网卡或地址，然后点击“一键只读诊断”。</span></div>';
    if (running) result = '<div class="ops-diagnosis-idle"><strong>正在执行只读诊断…</strong><span>正在采集网络证据并生成结论，请勿重复启动。</span></div>';
    if (current.sessionId === idOf(session) && current.error) result = '<div class="ops-diagnosis-idle error"><strong>诊断未完成</strong><span>' + esc(current.error) + '</span></div>';
    if (report) {
      const conclusions = list(report.conclusions).filter(Boolean);
      const primary = object(conclusions[0]);
      const level = text(primary.level || report.level || 'info');
      const tone = level === 'critical' || level === 'error' ? 'danger' : level === 'warning' ? 'warn' : level === 'ok' ? 'ok' : 'info';
      const steps = list(report.steps).map(function (step, index) {
        const item = object(step);
        const status = text(item.status || 'unknown');
        const stepTone = status === 'ok' ? 'ok' : status === 'failed' ? 'danger' : status === 'skipped' ? '' : 'warn';
        const labels = { ok: '通过', failed: '异常', unknown: '未知', skipped: '跳过' };
        return '<div class="ops-diagnosis-step"><span>' + esc(label(item.name, '步骤 ' + (index + 1))) + '</span>' + badge(labels[status] || status, stepTone) + '<small>' + esc(label(item.summary, '无摘要')) + '</small></div>';
      }).join('');
      const recommendations = list(report.recommendations).filter(Boolean).map(function (item) { return '<li>' + esc(typeof item === 'string' ? item : item.text || item.summary) + '</li>'; }).join('');
      result = '<div class="ops-diagnosis-result"><div class="row-between wrap"><div><div class="fieldset-title">诊断结论</div><h4>' + esc(label(primary.summary || report.summary, '诊断已完成')) + '</h4></div>' + badge(report.cancelled ? '已取消' : level === 'ok' ? '正常' : level === 'critical' ? '严重' : '需关注', tone) + '</div>' +
        '<div class="ops-diagnosis-meta"><span>目标 <strong class="mono">' + esc(label(report.address || report.target)) + '</strong></span><span>诊断源 <strong class="mono">' + esc(label(report.sourceIp, '自动')) + '</strong></span><span>TCPing 端口 <strong class="mono">' + esc(report.port || port) + '</strong></span><span>完成于 ' + esc(stamp(report.finishedAt)) + '</span></div>' +
        (steps ? '<details class="ops-diagnosis-steps"><summary>' + icon('list') + '诊断步骤<span>' + list(report.steps).length + ' 项</span></summary><div class="ops-diagnosis-step-list">' + steps + '</div></details>' : '') +
        (recommendations ? '<div class="ops-diagnosis-advice"><div class="fieldset-title">处理建议</div><ul>' + recommendations + '</ul></div>' : '') + '</div>';
    }
    return '<section class="card ops-diagnosis-card" id="ops-session-diagnosis" data-state="' + (running ? 'running' : stopped ? 'stopped' : 'idle') + '"><div class="card-head"><div class="card-head-main"><div class="row-between wrap"><h3 class="card-title">' + icon('activity') + '目标诊断</h3>' + statusBadge + '</div><div class="card-sub">严格只读：仅发送 ICMP、DNS 查询与 TCP 握手</div></div></div><div class="card-body">' + result +
      '<div class="ops-diagnosis-controls"><div class="field"><label class="label" for="ops-diagnosis-port">TCPing 端口</label><input class="input mono" id="ops-diagnosis-port" type="number" min="1" max="65535" data-role="ops-diagnosis-port" value="' + esc(port || '443') + '"' + (running ? ' disabled' : '') + '><div class="help-text">按会话保存，默认 443。</div></div>' + actions + '</div></div></section>';
  }
  function sessionDraftField(key, caption, value, placeholder) {
    return '<div class="field"><label class="label" for="ops-session-' + esc(key) + '">' + esc(caption) + '</label>' +
      '<input class="input mono" id="ops-session-' + esc(key) + '" data-role="ops-session-' + esc(key) + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || '') + '"></div>';
  }
  function normalizeAddress(value) {
    return String(value || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  }
  function addressFamily(value) {
    const address = normalizeAddress(value);
    const parts = address.split('.');
    if (parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return 4;
    return address.includes(':') ? 6 : 0;
  }
  function findAdapter(state, value) {
    const wanted = String(value || '').trim();
    if (!wanted) return null;
    return list(state && state.adapters).find(function (adapter) {
      return [adapter.id, adapter.ifIndex, adapter.guid, adapter.name, adapter.short].some(item => String(item || '') === wanted);
    }) || null;
  }
  function adapterSources(adapter) {
    if (!adapter) return [];
    const rows = list(adapter.ipv4).concat(list(adapter.ipv6List));
    if (!rows.length) {
      if (adapter.ip) rows.push({ ip: adapter.ip, primary: true });
      if (adapter.ipv6) rows.push({ ip: adapter.ipv6, primary: true });
    }
    const seen = new Set();
    return rows.filter(row => row && row.skipAsSource !== true).map(function (row) {
      const ip = String(row.ip || row.address || '').trim();
      const family = addressFamily(ip);
      return { ip: ip, family: family, primary: row.primary === true, temporary: row.temporary === true, scope: String(row.scope || '') };
    }).filter(function (row) {
      const address = normalizeAddress(row.ip);
      if (!row.family || row.ip === '0.0.0.0' || address === '::' || address === '0:0:0:0:0:0:0:0' || row.scope === 'skipAsSource' || seen.has(address)) return false;
      seen.add(address);
      return true;
    }).sort(function (left, right) {
      if (left.primary !== right.primary) return left.primary ? -1 : 1;
      if (left.family !== right.family) return left.family - right.family;
      return left.ip.localeCompare(right.ip, undefined, { numeric: true });
    });
  }
  function preferredSource(adapter, target) {
    const family = addressFamily(target) || 4;
    const sources = adapterSources(adapter).filter(row => row.family === family);
    return ((sources.find(row => row.primary) || sources[0] || adapterSources(adapter).find(row => row.primary) || adapterSources(adapter)[0] || {}).ip || '');
  }
  function normalizeSourceDraft(state, draft) {
    const next = Object.assign({ sourceIp: '', adapterId: '' }, object(draft));
    next.sourceIp = String(next.sourceIp || '').trim();
    next.adapterId = String(next.adapterId || '').trim();
    if (!next.adapterId && next.sourceIp) {
      const address = normalizeAddress(next.sourceIp);
      const adapter = list(state && state.adapters).find(item => adapterSources(item).some(row => normalizeAddress(row.ip) === address));
      if (adapter) next.adapterId = String(adapter.id || '');
    }
    return next;
  }
  function adapterLabel(adapter, value) {
    if (adapter) return String(adapter.short || adapter.name || adapter.id || '网络适配器') + (adapter.name && adapter.name !== adapter.short ? ' · ' + adapter.name : '');
    return String(value || '自动选择');
  }
  function sourceDescription(row) {
    const tags = ['IPv' + row.family];
    if (row.primary) tags.push('主地址');
    if (row.temporary) tags.push('临时地址');
    if (addressFamily(row.ip) === 6 && normalizeAddress(row.ip).startsWith('fe80:')) tags.push('链路本地');
    return row.ip + ' · ' + tags.join(' / ');
  }
  function sessionSourceFields(state, draft, prefix) {
    const adapters = list(state && state.adapters);
    const selectedAdapter = String(draft.adapterId || '');
    const selectedSource = String(draft.sourceIp || '');
    const adapter = findAdapter(state, selectedAdapter);
    const adapterOptions = (selectedAdapter && !adapter ? ['<option value="' + esc(selectedAdapter) + '" selected>已保存：' + esc(selectedAdapter) + '（当前不可用）</option>'] : []).concat(['<option value="">自动选择（按目标路由选网卡）</option>'], adapters.map(function (item) {
      const addresses = adapterSources(item);
      const unavailable = !addresses.length;
      const status = item.state && item.state !== 'up' ? ' · ' + item.state : '';
      const address = addresses[0] ? ' · ' + addresses[0].ip : ' · 无可用源地址';
      return '<option value="' + esc(item.id || item.ifIndex) + '"' + (String(item.id || item.ifIndex) === selectedAdapter ? ' selected' : '') + (unavailable ? ' disabled' : '') + '>' + esc(adapterLabel(item) + status + address) + '</option>';
    })).join('');
    const sources = adapterSources(adapter);
    const sourceOptions = (selectedSource && !sources.some(row => normalizeAddress(row.ip) === normalizeAddress(selectedSource)) ? ['<option value="' + esc(selectedSource) + '" selected>已保存：' + esc(selectedSource) + '</option>'] : []).concat(['<option value="">自动选择（网卡主地址或系统路由）</option>'], sources.map(function (row) {
      return '<option value="' + esc(row.ip) + '"' + (normalizeAddress(row.ip) === normalizeAddress(selectedSource) ? ' selected' : '') + '>' + esc(sourceDescription(row)) + '</option>';
    })).join('');
    const unknownSource = selectedSource && !sources.some(row => normalizeAddress(row.ip) === normalizeAddress(selectedSource));
    const sourceSelect = '<select class="input mono" id="' + esc(prefix) + 'source-ip" data-role="' + esc(prefix) + 'source-ip"' + (!adapter && !selectedSource ? ' disabled' : '') + '>' + sourceOptions + '</select>';
    let help = '默认按目标自动选路；选择网卡后会自动填入主地址，Ping 与 TCPing 都使用该诊断源 IP。';
    if (unknownSource) help = '已保存的诊断源 IP 不属于当前网卡快照，请重新选择或改为自动。';
    else if (selectedAdapter && !sources.length) help = '当前网卡没有可用源地址，请改选其他网卡或恢复自动选择。';
    return '<div class="form-grid g2"><div class="field"><label class="label" for="' + esc(prefix) + 'adapter">网卡</label><select class="input mono" id="' + esc(prefix) + 'adapter" data-role="' + esc(prefix) + 'adapter-id">' + adapterOptions + '</select></div>' +
      '<div class="field"><label class="label" for="' + esc(prefix) + 'source-ip">诊断源 IP</label>' + sourceSelect + '</div></div><div class="help-text">' + esc(help) + '</div>';
  }
  ops.findAdapter = findAdapter;
  ops.addressFamily = addressFamily;
  ops.adapterSources = adapterSources;
  ops.preferredSource = preferredSource;
  ops.normalizeSourceDraft = normalizeSourceDraft;
  ops.adapterLabel = adapterLabel;
  ops.sessionSourceFields = sessionSourceFields;
  ops.sessionFormHtml = function (draft, options) {
    draft = normalizeSourceDraft({ adapters: options && options.adapters }, draft);
    const opts = options || {};
    return (opts.eventTitle ? '<div class="mini-note">' + icon('info') + '<span>正在为事件“' + esc(opts.eventTitle) + '”创建会话，确认目标后自动关联该事件证据。</span></div>' : '') +
      '<div class="help-text ops-form-guide">1. 填写目标　2. 按需固定网卡与诊断源 IP　3. 创建后执行一键只读诊断</div>' +
      '<div class="form-grid g2">' + sessionDraftField('target', '目标地址 / 主机', draft.target, 'IP、域名或主机名') +
        sessionDraftField('title', '会话标题（可选）', draft.title, '留空则按目标自动命名') + '</div>' +
      sessionSourceFields({ adapters: opts.adapters }, draft, 'ops-session-');
  };
  function sessionTargetHero(state, active) {
    const target = text(first(active.target, active.host)).trim();
    const editing = state.opsEditingSessionTarget === true;
    const sourceEditing = state.opsEditingSessionSource === true;
    const closed = itemStatus(active) === 'closed' || active.closed === true;
    const editor = '<div class="ops-target-editor"><label class="label" for="ops-target-draft">排障目标</label>' +
      '<div class="ops-target-input-row"><input class="input mono" id="ops-target-draft" data-role="ops-target-draft" value="' + esc(editing ? state.opsTargetDraft : target) + '" placeholder="输入 IP、域名或主机名">' +
      button('ops-session-save-target', '保存目标', 'check', 'primary', idOf(active)) + '</div>' +
      '<div class="help-text">保存后即可执行只读诊断；已有证据与备注不会改变。</div>' +
      (target ? '<div class="card-actions-row">' + button('ops-session-edit-target-cancel', '取消', 'close', 'ghost sm') + '</div>' : '') + '</div>';
    const display = '<div class="row-between wrap ops-target-display"><h2 class="mono">' + esc(target || '未设置目标') + '</h2>' +
      button('ops-session-edit-target', target ? '编辑目标' : '设置目标', 'edit', target ? 'ghost sm' : 'primary', idOf(active)) + '</div>';
    const sourceDraft = normalizeSourceDraft(state, sourceEditing ? state.opsSourceDraft : active);
    const adapter = findAdapter(state, active.adapterId || active.adapter);
    const sourceEditor = '<div class="ops-source-editor">' + sessionSourceFields(state, sourceDraft, 'ops-source-') +
      '<div class="card-actions-row">' + button('ops-session-save-source', '保存诊断源', 'check', 'primary', idOf(active)) + button('ops-session-edit-source-cancel', '取消', 'close', 'ghost sm') + '</div></div>';
    const sourceSummary = '<div class="ops-target-meta">' + infoRow('诊断源 IP', active.sourceIp || '自动选择', true) + infoRow('网卡', adapterLabel(adapter, active.adapterId || active.adapter), false) + '</div>';
    return '<div class="ops-target-hero"><span class="fieldset-title">排障目标</span>' + (editing || !target ? editor : display) +
      '<p>' + esc(label(active.title || active.name, '未命名会话')) + '</p>' +
      '<div class="ops-source-section"><div class="row-between wrap"><div><span class="fieldset-title">诊断源</span><p class="help-text">固定网卡可控制 Ping、TCPing 与路由分析的出口上下文；不选择时按目标系统路由自动判断。</p></div>' +
      button('ops-session-edit-source', sourceEditing ? '编辑中' : '编辑诊断源', 'edit', 'ghost sm', idOf(active), sourceEditing) + '</div>' +
      (sourceEditing ? sourceEditor : sourceSummary) + '</div>' +
      '<div class="ops-target-meta">' + infoRow('创建时间', stamp(active.createdAt)) + (closed ? infoRow('状态', '已关闭 · 可修正资料与导出') : '') + '</div></div>';
  }
  ops.sessionHtml = function (state) {
    state = object(state);
    const sessions = list(state.opsSessions).filter(function (item) { return item && typeof item === 'object'; });
    const active = activeSession(state, sessions);
    const notes = state.opsNotes == null ? (active && active.notes) || '' : state.opsNotes;
    const sessionRows = sessions.map(function (session) {
      const id = idOf(session);
      const closed = itemStatus(session) === 'closed' || session.closed === true;
      return '<tr class="clickable' + (active && id === idOf(active) ? ' selected' : '') + '" data-role="ops-session-row" data-id="' + esc(id) + '">' +
        '<td><span class="primary-cell">' + esc(label(session.title || session.name, '未命名会话')) + '</span><span class="sub-cell mono">' + esc(id || '—') + '</span></td>' +
        '<td class="mono">' + esc(label(first(session.target, session.host))) + '</td>' +
        '<td>' + badge(closed ? '已关闭' : '进行中', closed ? '' : 'ok') + '</td>' +
        '<td class="muted">' + esc(stamp(first(session.updatedAt, session.createdAt))) + '</td>' +
        '<td class="right"><span class="td-actions">' + button('ops-session-open', '打开', 'external', 'ghost sm', id) + button('ops-session-delete', '删除', 'trash', 'ghost sm', id) + '</span></td></tr>';
    }).join('');
    const activeClosed = Boolean(active && (itemStatus(active) === 'closed' || active.closed === true));
    const current = active ? '<div class="stack">' +
      sessionTargetHero(state, active) +
      diagnosisHtml(state, active, activeClosed || !first(active.target, active.host)) +
      '<div class="btn-group">' + button('ops-session-close', '关闭会话', 'close', 'outline', idOf(active), activeClosed) +
        button('ops-session-attach', '添加证据', 'paperclip', 'outline', idOf(active), activeClosed) +
        button('ops-session-export', '导出会话', 'download', 'primary', idOf(active)) + '</div>' +
      '<div class="divider"></div><div class="fieldset-title">证据时间线</div><div class="info-list" id="ops-session-evidence">' + evidenceRows(active) + '</div>' +
      '<div class="divider"></div><div class="field"><label class="label" for="ops-session-notes">排障备注</label><textarea class="textarea" id="ops-session-notes" data-role="ops-notes" rows="3" placeholder="记录现象、判断与处理结果">' + esc(notes) + '</textarea><div class="card-actions-row"><div class="help-text">备注与证据仅用于当前排障会话；导出前请检查敏感信息。</div>' + button('ops-session-save-notes', '保存备注', 'check', 'outline', idOf(active), activeClosed) + '</div></div>' +
      '</div>' : empty('terminal', '从一个排障目标开始', '新建或打开会话后，可对目标执行只读诊断，并保存证据、结论与处理备注。');
    const actions = button('ops-session-new', '新建会话', 'plus', 'primary') + button('ops-session-export', '导出', 'download', 'outline', active ? idOf(active) : '');
    return '<section class="page" data-page="sessions">' +
      head(state, 'sessions', '排障会话', 'Troubleshooting Session', '关联诊断结果与事件证据，生成脱敏排障报告。', actions) +
      '<div class="grid split-380">' +
      '<div class="card"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('terminal') + '会话列表</h3></div>' + button('ops-session-new', '新建', 'plus', 'ghost sm') + '</div>' +
        '<div class="table-wrap scroll-y"><table class="data compact"><thead><tr><th>会话</th><th>目标</th><th>状态</th><th>更新时间</th><th></th></tr></thead><tbody id="ops-session-list">' +
        (sessionRows || '<tr><td colspan="5">' + empty('terminal', '暂无排障会话', '点击“新建会话”开始记录；不会生成演示会话。') + '</td></tr>') +
        '</tbody></table></div></div>' +
      '<div class="card" id="ops-session-detail"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('file') + '当前会话</h3></div>' + (active ? button('ops-session-export', '导出', 'download', 'ghost sm', idOf(active)) : '') + '</div>' +
        '<div class="card-body">' + current + '</div></div>' +
      '</div></section>';
  };
  Pages.sessions = ops.sessionHtml;
})();
