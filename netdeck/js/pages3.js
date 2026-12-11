/* NetDeck — terminal, services, packet builder, settings.
   Every value rendered here comes from `state`, which the desktop engine fills
   with the machine's real configuration. Nothing is hard-coded. */
(function () {
  const Pages = window.Pages;
  const M = window.MOCK;
  const icon = window.icon;
  const Charts = window.Charts;
  const H = Pages._helpers;
  const FRAME = window.IPOP_FRAME || null;
  const SENDCORE = window.IPOP_SENDCORE || {};
  const { esc, head, statCard, activeAdapter, adapterList, adapterOptions, empty, bytesText, lastSnapshotLabel } = H;

  /* ============================================================
     Terminal
     ============================================================ */
  const SESSION_TONE = { connected: 'ok', connecting: 'warn', error: 'bad', closed: 'off' };
  const SESSION_TEXT = { connected: '已连接', connecting: '连接中', error: '失败', closed: '已断开' };

  function sessionClock(session) {
    const total = Math.max(0, Math.floor((Date.now() - (Number(session && session.startedAt) || Date.now())) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  const ANSI_HEX = /^#[0-9a-fA-F]{6}$/;
  const PLAIN_TOKEN = /(\b\d{1,3}(?:\.\d{1,3}){3}\b|\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b)|(\b(?:error|failed|failure|denied|refused|unreachable|timeout|invalid|warning)\b|失败|错误|超时|拒绝|不可达|警告)|(\b(?:ok|success|succeeded|connected|established|ready|done)\b|成功|已连接|正常)/gi;

  /* Colour that came from the remote host is always preferred: it is exactly
     what MobaXterm / PuTTY would show. Lines without SGR get a restrained
     local highlight so plain `ls -l` output and log streams remain readable. */
  function renderSegment(seg) {
    const text = esc(seg.t || '');
    if (!text) return '';
    const cls = [];
    if (seg.b) cls.push('t-b');
    if (seg.d) cls.push('t-dim');
    if (seg.i) cls.push('t-i');
    if (seg.u) cls.push('t-u');
    const style = [];
    if (seg.fg && ANSI_HEX.test(seg.fg)) style.push('color:' + seg.fg);
    if (seg.bg && ANSI_HEX.test(seg.bg)) style.push('background-color:' + seg.bg);
    return '<span' + (cls.length ? ' class="' + cls.join(' ') + '"' : '') + (style.length ? ' style="' + style.join(';') + '"' : '') + '>' + text + '</span>';
  }

  function highlightPlainTokens(text) {
    let out = '';
    let last = 0;
    let match;
    PLAIN_TOKEN.lastIndex = 0;
    while ((match = PLAIN_TOKEN.exec(text))) {
      out += esc(text.slice(last, match.index));
      const cls = match[3] ? 't-ok' : match[2] ? 't-err' : match[1].indexOf(':') >= 0 || match[1].indexOf('-') >= 0 ? 't-mac' : 't-ip';
      out += '<span class="' + cls + '">' + esc(match[0]) + '</span>';
      last = match.index + match[0].length;
    }
    out += esc(text.slice(last));
    return out;
  }

  function highlightPlainLine(raw) {
    const text = String(raw == null ? '' : raw);
    if (!text) return '&nbsp;';
    let rest = text;
    let prefix = '';
    const prompt = rest.match(/^((?:[\w.-]+@)?[\w.-]+(?::[^\s#$]*)?[#$]|[A-Za-z]:\\[^>]*>)\s(.*)$/);
    if (prompt) {
      prefix = '<span class="t-prompt">' + esc(prompt[1]) + '</span> <span class="t-cmd">' + highlightPlainTokens(prompt[2]) + '</span>';
      return prefix;
    }
    const listing = rest.match(/^([dlbcps-][rwxStTs-]{9}[+@.]?\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+[\d:]+\s+)(.+)$/);
    if (listing) {
      const meta = listing[1];
      const name = listing[2];
      const perms = meta.slice(0, 10);
      const isDir = perms.charAt(0) === 'd' || /\/$/.test(name);
      const isLink = perms.charAt(0) === 'l';
      const executable = perms.charAt(0) === '-' && /[xst]/i.test(perms.slice(3, 10));
      const cls = isDir ? 't-dir' : isLink ? 't-link' : executable ? 't-exec' : '';
      return '<span class="t-perm">' + esc(meta) + '</span>' + (cls ? '<span class="' + cls + '">' + esc(name) + '</span>' : esc(name));
    }
    return highlightPlainTokens(rest);
  }

  Pages.terminalLines = function (session) {
    if (!session) return '';
    const lines = Array.isArray(session.lines) ? session.lines : [];
    return lines.map(l => {
      const tone = l.c || '';
      let body;
      if (Array.isArray(l.s) && l.s.length) {
        body = l.s.map(renderSegment).join('');
      } else {
        body = highlightPlainLine(l.t);
      }
      return '<div class="t-line ' + tone + '">' + body + '</div>';
    }).join('');
  };

  Pages.terminalLiveLine = function (session, draft) {
    if (!session) return '';
    const text = String(draft == null ? '' : draft);
    return '<div class="t-line t-live" id="term-live"' + (text ? '' : ' hidden') + '>' +
        '<span class="t-prompt">' + esc(session.prompt || '>') + '</span> ' +
        '<span class="t-live-text">' + esc(text) + '</span><span class="t-caret"></span>' +
      '</div>';
  };

  Pages.terminal = function (state) {
    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    const s = sessions.find(x => x.id === state.activeSession) || sessions[0];
    const connected = sessions.filter(x => x.status === 'connected').length;
    const quick = Array.isArray(state.quickCommands) ? state.quickCommands : [];
    const saved = Array.isArray(state.savedConnections) ? state.savedConnections : [];
    const noSession = !sessions.length;
    return '<section class="page">' +
      head(state, 'terminal',
        '<span class="chip"><span class="dot-status ' + (connected ? 'ok' : 'off') + '"></span>' + connected + ' / ' + sessions.length + ' 个会话已连接</span>' +
        '<button class="btn" data-action="session-settings">' + icon('sliders') + '会话设置</button>' +
        '<button class="btn primary" data-action="new-session">' + icon('plus') + '新建连接</button>'
      ) +
      '<div class="terminal-shell">' +
        '<aside class="session-panel">' +
          '<div class="session-head"><span class="session-head-title">连接列表</span><span class="badge plain">' + sessions.length + '</span></div>' +
          '<div class="session-list">' +
            (sessions.length ? sessions.map(x => '<button class="session-item ' + (s && x.id === s.id ? 'active' : '') + '" data-action="switch-session" data-id="' + esc(x.id) + '">' +
              '<span class="session-type-icon">' + esc(x.type) + '</span>' +
              '<span class="session-meta"><span class="session-name">' + esc(x.name) + '</span><span class="session-host">' + esc(bracketHost(x.host)) + (x.port ? ':' + esc(x.port) : '') + '</span></span>' +
              '<span class="session-status"><span class="dot-status ' + (SESSION_TONE[x.status] || 'off') + '" title="' + esc(SESSION_TEXT[x.status] || x.status || '') + '"></span></span>' +
            '</button>').join('')
              : '<div class="help-text" style="padding:16px 12px">' + (state.real ? '尚无会话。点击“新建连接”发起真实 SSH / Telnet / 串口连接。' : '尚无会话。') + '</div>') +
          '</div>' +
          '<div class="session-head saved-head"><span class="session-head-title">已保存连接</span><span class="badge plain">' + saved.length + '</span></div>' +
          (saved.length ? '<div class="saved-list">' + saved.map(c => '<div class="saved-item" data-id="' + esc(c.id) + '" title="' + esc(c.name + ' · ' + bracketHost(c.host) + ':' + c.port) + '">' +
              '<button class="saved-open" data-action="open-saved" data-id="' + esc(c.id) + '">' +
                '<span class="session-type-icon">' + esc(c.type) + '</span>' +
                '<span class="session-meta"><span class="session-name">' + esc(c.name) + '</span><span class="session-host">' + esc(bracketHost(c.host)) + ':' + esc(c.port) + (c.user ? ' · ' + esc(c.user) : '') + (c.hasPassword ? ' · 密码已保存' : '') + '</span></span>' +
              '</button>' +
              '<button class="icon-btn saved-del" data-action="delete-saved" data-id="' + esc(c.id) + '" title="删除已保存连接">' + icon('trash') + '</button>' +
            '</div>').join('') + '</div>'
            : '<div class="saved-list"><div class="help-text" style="padding:8px 10px">保存过的连接会显示在这里，主机与账号可一键填入；已保存的密码会加密存放并自动使用。</div></div>') +
          '<div class="session-add"><button class="btn block sm" data-action="new-session">' + icon('plus') + '新建会话</button></div>' +
        '</aside>' +

        '<div class="terminal-card">' +
          (sessions.length ? '<div class="terminal-tabs">' +
            sessions.map(x => '<button class="term-tab ' + (s && x.id === s.id ? 'active' : '') + '" data-action="switch-session" data-id="' + esc(x.id) + '"><span class="dot-status ' + (SESSION_TONE[x.status] || 'off') + '"></span>' + esc(x.name) + '<span class="term-tab-close" data-action="close-session" data-id="' + esc(x.id) + '" title="关闭会话">×</span></button>').join('') +
          '</div>' : '') +
          '<div class="terminal-toolbar">' +
            '<button class="term-tool" title="新建会话" data-action="new-session">' + icon('plus') + '</button>' +
            '<button class="term-tool" title="复制选中内容" data-action="copy-terminal">' + icon('copy') + '</button>' +
            '<button class="term-tool" title="清屏" data-action="clear-terminal">' + icon('refresh') + '</button>' +
            '<button class="term-tool" title="重新连接当前会话" data-action="reconnect-current"' +
              (!s || s.status === 'connected' || s.status === 'connecting' ? ' disabled' : '') + '>' + icon('refresh') + '重连</button>' +
            '<button class="term-tool" title="关闭当前会话" data-action="close-current"' + (s ? '' : ' disabled') + '>' + icon('close') + '关闭</button>' +
            '<span class="term-tool-sep"></span>' +
            '<button class="term-tool" title="保存会话日志" data-action="save-terminal">' + icon('save') + '保存日志</button>' +
            '<button class="term-tool" title="把当前连接保存到连接列表" data-action="save-session-connection">' + icon('server') + '保存连接</button>' +
            (sessions.some(x => x.status !== 'connected' && x.status !== 'connecting')
              ? '<button class="term-tool" title="关闭全部已断开 / 出错的会话" data-action="close-disconnected">' + icon('trash') + '清理断开</button>'
              : '') +
            '<button class="term-tool" title="会话设置" data-action="session-settings">' + icon('sliders') + '</button>' +
            '<span class="term-toolbar-status">' +
              (s ? '<span class="dot-status ' + (SESSION_TONE[s.status] || 'off') + '"></span>' + esc(s.type) + '<span style="color:#324a56">|</span>' + esc(SESSION_TEXT[s.status] || s.status || '') : '<span class="dot-status off"></span>未选择会话') +
              '<span style="color:#324a56">|</span>UTF-8' +
            '</span>' +
          '</div>' +
          (noSession
            ? '<div class="terminal-screen" id="term-screen" tabindex="0" role="region" aria-label="终端会话区，点击后可直接输入命令" title="单击终端后可直接输入命令"><div class="empty" style="padding:56px 20px"><div class="empty-icon">' + icon('terminal') + '</div><div class="empty-title">还没有连接</div><div class="empty-text">新建 SSH / Telnet / 串口会话后，远端输出会原样显示在这里；密码与私钥口令只保留在内存中。</div></div></div>'
            : '<div class="terminal-screen" id="term-screen" tabindex="0" role="region" aria-label="终端会话区，点击后可直接输入命令" title="单击终端后可直接输入命令">' + (s ? Pages.terminalLines(s) + Pages.terminalLiveLine(s, state.termDraft) : '') + '</div>') +
          (s && s.status === 'error' && s.error ? '<div class="term-error">' + icon('alert') + '<span>' + esc(s.error) + '</span></div>' : '') +
          '<div class="terminal-inputbar">' +
            '<span class="term-prompt">' + esc(s ? (s.prompt || (s.status === 'connected' ? '>' : '$')) : '$') + '</span>' +
            '<input class="term-input" id="term-input" autocomplete="off" spellcheck="false" aria-label="终端命令输入" placeholder="' + (s ? (s.status === 'connected' ? '输入命令，Enter 执行；↑↓ 历史，Ctrl+C 中断' : '会话尚未连接，输入不会发送') : '先新建一个会话') + '">' +
            '<span class="term-kbd-hint">Enter 发送</span>' +
            '<span class="xs" style="color:#405763;font-family:var(--mono)">' + esc(s ? s.type : '—') + '</span>' +
          '</div>' +
          '<div class="terminal-footer"><span>' + esc(s ? (bracketHost(s.host || '—') + (s.port ? ':' + s.port : '')) : '—') + '</span><span>' + esc(s ? (s.started || '') : '') + '</span><span class="spacer"></span>' +
            '<span class="term-counter">连接时间 <strong id="term-duration">' + (s ? sessionClock(s) : '00:00:00') + '</strong></span>' +
            '<span class="term-counter">发送 <strong id="term-tx">' + bytesText(s ? s.txBytes : 0) + '</strong></span>' +
            '<span class="term-counter">接收 <strong id="term-rx">' + bytesText(s ? s.rxBytes : 0) + '</strong></span>' +
            (s && s.saveLog ? '<span class="badge ok" title="' + esc(s.logPath || '') + '"><span class="dot"></span>日志记录中</span>' : '') +
            '<span>' + (state.real ? esc((state.system && state.system.user) || '本机用户') : '演示') + '</span><span>UTF-8</span></div>' +
        '</div>' +

        '<aside class="quick-panel">' +
          '<div class="session-head"><span class="session-head-title">快速发送</span><button class="icon-btn" style="width:24px;height:24px" data-action="add-quick" title="新增按钮">' + icon('plus') + '</button></div>' +
          '<div class="quick-list">' +
            (quick.length ? quick.map((q, i) => '<div class="quick-item">' +
              '<button class="quick-btn" data-action="quick-cmd" data-cmd="' + esc(q.label) + '" data-all="' + (q.all ? '1' : '0') + '" title="' + esc(q.label + (q.all ? ' · 发送到全部会话' : '')) + '">' +
                '<span class="quick-text"><b class="quick-name">' + esc(q.name || q.label) + '</b>' + (q.name && q.name !== q.label ? '<em class="quick-cmd">' + esc(q.label) + '</em>' : '') + '</span>' +
                (q.all ? '<em class="quick-all">ALL</em>' : '') + '<kbd>Ctrl+' + esc(q.key) + '</kbd></button>' +
              '<button class="icon-btn quick-del" data-action="del-quick" data-index="' + i + '" title="删除这条快速命令">' + icon('trash') + '</button>' +
            '</div>').join('')
              : '<div class="help-text" style="padding:12px">暂无快捷命令。</div>') +
          '</div>' +
          '<div class="quick-hint">' + icon('info') + ' 点击按钮发送到当前会话；Ctrl + 数字可直接发送；带 ALL 的按钮发送到全部已连接会话</div>' +
        '</aside>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     Services — forms bind to the engine's service config so the
     console always shows what the local runtime will actually use.
     ============================================================ */
  const ROLE_LABEL = { server: '服务端', client: '客户端', probe: '探测' };
  const FTP_RIGHTS = [['get', '下载'], ['put', '上传'], ['del', '删除'], ['rename', '重命名']];

  function draftOf(state, id) {
    if (!state.serviceDraft) state.serviceDraft = {};
    if (!state.serviceDraft[id]) state.serviceDraft[id] = {};
    return state.serviceDraft[id];
  }
  function cfg(state, s, field, fallback) {
    const d = draftOf(state, s.id);
    if (Object.prototype.hasOwnProperty.call(d, field)) return d[field];
    const c = s && s.config ? s.config : {};
    if (Object.prototype.hasOwnProperty.call(c, field)) return c[field];
    return fallback;
  }
  function cfgBool(state, s, field, fallback) {
    const v = cfg(state, s, field, fallback);
    return v === true || v === 'true' || v === 1;
  }
  function dirtyCount(state, s) {
    return Object.keys(draftOf(state, s.id)).length;
  }

  /* ---------------- 配置校验 ----------------
     边界与引擎 services.js 的 sanitize 一致：引擎会静默把越界值收敛到边界，
     界面必须先说清楚，否则用户保存后会看到自己没填过的数字。 */
  const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;
  const TIMEOUT_RANGE = { 'tftp-client': [400, 60000], 'smtp-client': [1000, 60000] };
  /* 与主进程 desktop/real/services.js 的 MIN_SEND_INTERVAL_MS 同口径。渲染层拿不到
     引擎常量，这里必须自己声明，否则 serviceIssues 直接 ReferenceError，
     整张客户端服务卡都渲染不出来（启动/停止按钮消失）。改动请两边同步。 */
  const MIN_SEND_INTERVAL_MS = 50;

  function isIpv4(value) {
    const m = IPV4_RE.exec(String(value == null ? '' : value).trim());
    return !!m && m.slice(1).every(part => Number(part) <= 255);
  }
  function isIpv6(value) {
    const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '').split('%')[0];
    if (text.indexOf(':') < 0) return false;
    /* 字符集+单个 :: 的旧口径会放行 1:2:3:4:5:6:7:8:9、12345::1、::ffff:999.1.1.1，
       界面预检通过但引擎保存拒绝。借 URL 的 IPv6 主机解析做严格校验。 */
    try { new URL('http://[' + text + ']/'); return true; } catch { return false; }
  }
  /* IPv6 地址拼 host:port 展示时必须加方括号，否则与地址自身的冒号混淆。 */
  function bracketHost(value) {
    const text = String(value == null ? '' : value);
    if (!text || text[0] === '[') return text;
    return text.indexOf(':') >= 0 ? '[' + text + ']' : text;
  }
  function isIpv4Mask(value) {
    if (!isIpv4(value)) return false;
    const bits = String(value).trim().split('.').map(n => Number(n).toString(2).padStart(8, '0')).join('');
    return /^1*0*$/.test(bits);
  }
  function isHostOrIp(value) {
    const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
    return isIpv4(text) || isIpv6(text) || HOST_RE.test(text);
  }

  /* 与引擎 parseAclRules 同口径的本地预校验：规则文本改一下就当场标红，
     不用等保存被 IPC 拒绝才发现。分隔符和 # 注释都要跟引擎一致，否则界面
     放行、引擎拒绝更让人摸不着头脑。 */
  function aclRuleInvalid(value) {
    const bad = [];
    String(value == null ? '' : value).split(/[\r\n,;]+/).forEach(line => {
      const item = line.trim();
      if (!item || item.charAt(0) === '#') return;
      const slash = item.indexOf('/');
      const host = slash < 0 ? item : item.slice(0, slash);
      const prefix = slash < 0 ? null : item.slice(slash + 1);
      const v6 = host.indexOf(':') >= 0;
      const okHost = v6 ? isIpv6(host) : isIpv4(host);
      const okPrefix = prefix === null || /^\d{1,3}$/.test(prefix) && Number(prefix) <= (v6 ? 128 : 32);
      if (!okHost || !okPrefix) bad.push(item);
    });
    return bad;
  }

  /* override 用于保存前校验：此时草稿已被 collectServiceConfig 取走，
     必须直接校验即将写回引擎的那份配置。 */
  function serviceIssues(state, s, override) {
    if (!s || !s.id || s.role === 'probe') return [];
    const has = field => override && Object.prototype.hasOwnProperty.call(override, field);
    const get = (field, def) => (has(field) ? override[field] : cfg(state, s, field, def));
    const text = (field, def) => String(get(field, def) == null ? '' : get(field, def)).trim();
    const bool = (field, def) => { const v = get(field, def); return v === true || v === 'true' || v === 1; };
    const out = [];
    const add = (field, level, msg) => out.push({ field: field, level: level, text: msg });
    const integer = (field, def, min, max, label, unit) => {
      const raw = text(field, def);
      if (raw === '') { add(field, 'error', label + '不能为空。'); return null; }
      const n = Number(raw);
      if (!Number.isFinite(n) || Math.floor(n) !== n) { add(field, 'error', label + '必须是整数。'); return null; }
      if (n < min || n > max) {
        /* 中文量词直接接“之间”，拉丁单位（ms / Bytes）保留空格。 */
        const tail = unit ? ' ' + unit + (/[\u4e00-\u9fa5]/.test(unit) ? '之间' : ' 之间') : ' 之间';
        add(field, 'error', label + '需在 ' + min + '–' + max + tail + '，超出范围会被引擎收敛到边界。');
        return null;
      }
      return n;
    };
    const isClient = s.role === 'client';
    const port = integer('port', s.port || 0, isClient ? 0 : 1, 65535, isClient ? '本地端口' : '监听端口');

    const bind = text('bind', '0.0.0.0');
    const stack = serviceStackMode(state);
    if (bind) {
      const v4 = isIpv4(bind);
      const v6 = bind === '::' || isIpv6(bind);
      if (!v4 && !v6) add('bind', 'error', '绑定地址必须是合法的 IPv4 或 IPv6 地址。');
      else if (s.id === 'dhcp' && !v4) add('bind', 'error', 'DHCP 只支持 IPv4，请改用 0.0.0.0 或某个 IPv4 网卡地址。');
      else if (stack === 'v4' && v6) add('bind', 'error', '当前协议栈为“仅 IPv4”，IPv6 绑定地址会被引擎拒绝。');
      else if (stack === 'v6' && v4) add('bind', 'error', '当前协议栈为“仅 IPv6”，IPv4 绑定地址会被引擎拒绝。');
      else if (bind !== '0.0.0.0' && bind !== '::' && !sourceChoices(state).some(c => c.ip === bind)) {
        add('bind', 'warn', '该地址当前不在本机网卡上，启动时可能绑定失败。');
      }
    }

    if (port !== null && !isClient) {
      if (port < 1024 && !(state.capabilities && state.capabilities.admin) && !state.demo) {
        add('port', 'warn', port + ' 是系统端口，需要管理员权限才能监听。');
      }
      const clash = (state.services || []).find(x => x.id !== s.id && x.status === 'running' && Number(x.port) === port);
      const busy = (state.localPorts || []).some(p => p.state === 'LISTENING' && Number(p.port) === port);
      if (clash) add('port', 'warn', '端口 ' + port + ' 已被运行中的“' + clash.name + '”占用。');
      else if (busy && s.status !== 'running') {
        add('port', 'warn', s.id === 'dhcp'
          ? '端口 ' + port + ' 已在监听中，DHCP 不会自动换端口，启动会失败。'
          : '端口 ' + port + ' 已在监听中，启动时会自动改用其他空闲端口。');
      }
    }

    if (isClient) {
      const target = text('target', '');
      if (!target) add('target', 'error', '目标地址不能为空。');
      else if (!isHostOrIp(target)) add('target', 'error', '目标地址必须是主机名、IPv4 或 IPv6 地址。');
      else if (stack === 'v4' && isIpv6(target)) add('target', 'error', '当前协议栈为“仅 IPv4”，无法连接 IPv6 目标。');
      else if (stack === 'v6' && isIpv4(target)) add('target', 'error', '当前协议栈为“仅 IPv6”，无法连接 IPv4 目标。');
      integer('targetPort', 0, 1, 65535, '目标端口');
      const range = TIMEOUT_RANGE[s.id] || [200, 60000];
      integer('timeout', range[0], range[0], range[1], s.id === 'tcp-client' ? '空闲超时' : '响应超时', 'ms');
      if (s.id !== 'tftp-client') {
        integer('sendInterval', 0, 0, 3600000, '定时发送间隔', 'ms');
        /* 引擎已把定时间隔收敛到 50ms 下限；界面同口径拦下，避免用户以为
           填了 10 就真在 10ms 发包（历史缺陷：每包一次的状态刷新让
           启动/停止按钮频闪、点不动）。 */
        const every = Number(text('sendInterval', '0'));
        if (Number.isFinite(every) && every > 0 && every < MIN_SEND_INTERVAL_MS) {
          add('sendInterval', 'error', '定时发送间隔不能小于 ' + MIN_SEND_INTERVAL_MS + 'ms（0 表示只用手动发送）。间隔过小时每发一包就刷新一次服务状态，配置页的按钮会闪烁并点不动。');
        }
      }
    }

    if (s.id === 'tftp-client') {
      integer('blockSize', 512, 8, 65464, '块大小', 'Bytes');
      integer('retries', 5, 1, 20, '重试次数');
      if (!text('remoteFile', '')) add('remoteFile', 'error', '远端文件不能为空，例如 firmware.bin。');
      if (text('direction', 'download') === 'upload' && !text('localFile', '')) {
        add('localFile', 'error', '上传必须填写本地文件的完整路径。');
      }
    }
    if (s.id === 'smtp-client') {
      ['from', 'to'].forEach(field => {
        const value = text(field, '');
        const label = field === 'from' ? '发件人' : '收件人';
        if (!value) add(field, 'error', label + '不能为空。');
        else if (value.split(',').some(addr => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(addr.trim()))) {
          add(field, 'error', label + '需要是邮箱地址，多个用逗号分隔。');
        }
      });
    }
    if (s.id === 'telnet') integer('maxClients', 16, 1, 256, '最大客户端');
    if (s.id === 'ftp') {
      integer('maxClients', 16, 1, 256, '最大客户端');
      const users = (has('users') ? override.users : ftpUsers(state, s)) || [];
      const named = users.filter(u => String(u.name || '').trim());
      if (!named.length && !bool('anonymous', false)) {
        add('users', 'error', '至少需要一个 FTP 账号，或开启匿名登录。');
      }
      const seen = new Set();
      named.forEach(u => {
        const name = String(u.name).trim().toLowerCase();
        if (seen.has(name)) add('users', 'error', '账号“' + String(u.name).trim() + '”重复，请改名或删除。');
        seen.add(name);
      });
      if (named.some(u => !String(u.password || '') && !u.hasPassword)) {
        add('users', 'warn', '有账号尚未设置密码，保存后该账号无法登录。');
      }
      if (users.some(u => !String(u.name || '').trim() && (String(u.password || '') || String(u.dir || '').trim()))) {
        add('users', 'error', '有账号行填了密码或目录却没有用户名，保存时会被直接忽略。');
      }
      if (bool('anonymous', false) && bool('allowWrite', true)) {
        add('anonymous', 'warn', '匿名登录叠加全局写入开关风险较高，建议只在本机验证时开启。');
      }
    }
    if (s.id === 'web') {
      const users = (has('users') ? override.users : shareUsers(state, s)) || [];
      const named = users.filter(u => String(u.name || '').trim());
      const guest = Object.assign({ get: true, put: false, del: false }, get('guestRights', {}) || {});
      const allowGuest = bool('allowGuest', true);
      const allowWrite = bool('allowWrite', true);
      const allowDelete = bool('allowDelete', false);
      integer('sessionMinutes', 30, 1, 525600, '会话时长', '分钟');
      if (!named.length && !allowGuest) {
        add('users', 'error', '未启用访客访问时至少要有一个共享账号，否则服务不会启动。');
      }
      const seen = new Set();
      named.forEach(u => {
        const key = String(u.name).trim().toLowerCase();
        if (seen.has(key)) add('users', 'error', '账号“' + String(u.name).trim() + '”重复，请改名或删除。');
        seen.add(key);
      });
      if (named.some(u => !String(u.password || '') && !u.hasPassword)) {
        add('users', 'warn', '有账号尚未设置密码，保存后该账号无法登录。');
      }
      if (users.some(u => !String(u.name || '').trim() && String(u.password || '').trim())) {
        add('users', 'error', '有账号行填了密码却没有用户名，保存时会被直接忽略。');
      }
      if (allowGuest && guest.del) add('allowGuest', 'warn', '访客可删除共享文件，建议只给已登录账号开放删除权限。');
      else if (allowGuest && guest.put) add('allowGuest', 'warn', '访客可上传：任何能连到该端口的人都能往共享目录写文件。');
      if (named.some(u => u.rights && u.rights.put) && !allowWrite) {
        add('allowWrite', 'warn', '有账号勾选了上传，但全局“允许上传”处于关闭状态，实际不会生效。');
      }
      if (named.some(u => u.rights && u.rights.del) && !allowDelete) {
        add('allowDelete', 'warn', '有账号勾选了删除，但全局“允许删除”处于关闭状态，实际不会生效。');
      }
      const mode = text('filterMode', 'off');
      const rules = text('filterRules', '');
      /* text() 已叠加草稿，引擎也不论模式都会解析规则，所以直接按当前输入的
         文本判定，改了规则立刻可见。 */
      const bad = aclRuleInvalid(rules);
      if (bad.length) {
        add('filterRules', 'error', '无法识别的地址：' + bad.slice(0, 3).join('、') + '；只支持 IP 或 CIDR，例如 192.168.1.0/24，一行一个。');
      }
      if (mode !== 'off' && !rules) {
        add('filterRules', mode === 'white' ? 'error' : 'warn', mode === 'white'
          ? '白名单为空会拒绝所有访问，请先填写允许的地址（含你本机地址）。'
          : '黑名单为空等同于不启用过滤。');
      }
      const cert = text('certFile', '');
      const key = text('keyFile', '');
      if (Boolean(cert) !== Boolean(key)) {
        add('certFile', 'error', 'HTTPS 需要同时填写证书与私钥路径，只填一项不会启用加密，保存会被拒绝。');
      }
    }
    if (s.id === 'dhcp') {
      const poolStart = text('poolStart', '');
      if (!poolStart) add('poolStart', 'error', '地址池起始地址不能为空，否则无法启动。');
      else if (!isIpv4(poolStart) || poolStart === '0.0.0.0') add('poolStart', 'error', '地址池起始地址必须是可用的 IPv4 地址。');
      integer('poolSize', 50, 1, 4096, '地址数量');
      integer('leaseMinutes', 1440, 1, 525600, '租期', '分钟');
      const mask = text('subnetMask', '255.255.255.0');
      if (!isIpv4Mask(mask)) add('subnetMask', 'error', '子网掩码必须是连续的 IPv4 掩码，例如 255.255.255.0。');
      const router = text('router', '');
      if (router && !isIpv4(router)) add('router', 'error', '默认网关必须是 IPv4 地址，或留空。');
      [['dns', 'DNS 服务器'], ['wins', 'WINS 服务器'], ['ntp', 'NTP 服务器'], ['sip', 'SIP 服务器']].forEach(pair => {
        const value = text(pair[0], '');
        if (value && value.split(',').some(addr => !isIpv4(addr.trim()))) {
          add(pair[0], 'error', pair[1] + '只能是 IPv4 地址，多个用逗号分隔。');
        }
      });
    }
    return out;
  }

  /* 渲染期的字段提示表：同一次渲染内 inputField / selectField 直接查表，
     避免把 issues 一路透传进每个字段函数。 */
  let FIELD_ISSUES = {};
  function issueOf(field) { return FIELD_ISSUES[field] || null; }
  function issueMarkup(issue) {
    if (!issue) return '';
    return '<div class="field-issue ' + issue.level + '" data-role="field-issue">' +
      icon(issue.level === 'error' ? 'alert' : 'info') + '<span>' + esc(issue.text) + '</span></div>';
  }
  function issueHtml(field) { return issueMarkup(issueOf(field)); }
  function fieldOpen(field, span) {
    return '<div class="field' + (span ? ' span-full' : '') + '" data-field-wrap="' + esc(field) + '">';
  }

  function serviceCheckHtml(state, s, issues) {
    const list = Array.isArray(issues) ? issues : serviceIssues(state, s);
    const errors = list.filter(x => x.level === 'error');
    const warns = list.filter(x => x.level === 'warn');
    const open = !!(state.serviceCheckOpen && state.serviceCheckOpen[s.id]);
    const isClient = s.role === 'client';
    const bind = String(cfg(state, s, 'bind', '0.0.0.0') || '').trim();
    const port = cfg(state, s, isClient ? 'targetPort' : 'port', s.port || 0);
    const target = String(cfg(state, s, 'target', '') || '').trim();
    const endpoint = isClient
      ? (target ? bracketHost(target) : '未填写目标') + ':' + port
      : bracketHost(bind || '0.0.0.0') + ':' + port;
    const tone = errors.length ? 'bad' : warns.length ? 'warn' : 'ok';
    const summary = errors.length
      ? errors.length + ' 项需要修正'
      : warns.length ? warns.length + ' 项提醒' : '配置检查通过';
    const shown = open ? list : list.slice(0, 4);
    return '<div class="svc-check ' + tone + (open ? ' open' : '') + '" data-role="svc-check">' +
      '<span class="svc-check-head">' + icon(errors.length ? 'alert' : warns.length ? 'info' : 'check') +
        '<span>' + esc(summary) + '</span></span>' +
      '<span class="svc-check-endpoint">' + (isClient ? '目标 ' : '监听 ') + '<code class="mono">' + esc(endpoint) + '</code></span>' +
      (shown.length
        ? '<ul class="svc-check-list">' + shown.map(x =>
            '<li class="' + x.level + '">' + esc(x.text) + '</li>').join('') +
          (!open && list.length > 4 ? '<li class="muted">另有 ' + (list.length - 4) + ' 项，点“检查配置”展开。</li>' : '') + '</ul>'
        : open ? '<ul class="svc-check-list"><li class="ok">所有检查项均通过，修改会自动保存。</li></ul>' : '') +
    '</div>';
  }
  Pages._serviceIssues = serviceIssues;
  Pages._serviceCheckHtml = serviceCheckHtml;
  Pages._issueHtml = issueMarkup;

  function inputField(state, s, field, label, o) {
    o = o || {};
    const v = cfg(state, s, field, o.def == null ? '' : o.def);
    const bad = issueOf(field);
    const attrs = ' class="input mono' + (bad && bad.level === 'error' ? ' invalid' : '') + '" data-role="svc-field" data-field="' + esc(field) + '" data-kind="' + (o.kind || 'text') + '"' +
      ' value="' + esc(String(v == null ? '' : v)) + '"' + (o.ph ? ' placeholder="' + esc(o.ph) + '"' : '') + (o.disabled ? ' disabled' : '');
    const input = o.suffix
      ? '<div class="input-suffix"><input' + attrs + '><span class="suffix">' + esc(o.suffix) + '</span></div>'
      : '<input' + attrs + '>';
    const control = o.picker
      ? '<div class="input-picker">' + input +
        '<button class="btn sm" type="button" data-action="choose-service-dir" data-id="' + esc(s.id) + '" data-field="' + esc(field) + '"' +
        (o.picker === 'file' ? ' data-pick="file"' : '') + '>' + icon('folder') + '选择</button></div>'
      : input;
    return fieldOpen(field, o.span) + '<label class="label">' + esc(label) + '</label>' + control +
      (o.help ? '<div class="help-text" style="margin-top:5px">' + esc(o.help) + '</div>' : '') + issueHtml(field) + '</div>';
  }
  function selectField(state, s, field, label, options, o) {
    o = o || {};
    const v = String(cfg(state, s, field, o.def));
    return fieldOpen(field, o.span) + '<label class="label">' + esc(label) + '</label><select class="select" data-role="svc-field" data-field="' + esc(field) + '" data-kind="text">' +
      options.map(op => '<option value="' + esc(String(op[0])) + '"' + (v === String(op[0]) ? ' selected' : '') + '>' + esc(op[1]) + '</option>').join('') +
      '</select>' + (o.help ? '<div class="help-text" style="margin-top:5px">' + esc(o.help) + '</div>' : '') + issueHtml(field) + '</div>';
  }
  function serviceStackMode(state) {
    const s = (state.settings || {}).ipStack;
    return s === 'v6' ? 'v6' : s === 'dual' ? 'dual' : 'v4';
  }
  function bindAddressChoices(state, ipv4Only) {
    const stack = ipv4Only ? 'v4' : serviceStackMode(state);
    const out = [];
    const seen = new Set();
    if (stack !== 'v4') {
      seen.add('::');
      out.push({ ip: '::', label: '全部 IPv6 接口 · ::' });
    }
    H.adapterList(state).forEach(a => {
      const rows = Array.isArray(a.ipv4) && a.ipv4.length
        ? a.ipv4
        : (a.ip && a.ip !== '—' ? [{ ip: a.ip }] : []);
      (stack === 'v6' ? [] : rows).forEach(row => {
        const ip = String((row && row.ip) || row || '').trim();
        if (!ip || ip === '—' || ip === '0.0.0.0' || seen.has(ip)) return;
        seen.add(ip);
        out.push({ ip: ip, label: (a.short || a.name || '接口') + ' · ' + ip });
      });
      (stack === 'v4' ? [] : (Array.isArray(a.ipv6List) ? a.ipv6List : [])).forEach(row => {
        const ip = String((row && row.ip) || row || '').trim();
        if (!ip || ip === '—' || seen.has(ip)) return;
        seen.add(ip);
        out.push({ ip: ip, label: (a.short || a.name || '接口') + ' · ' + ip + '（IPv6）' });
      });
    });
    return out;
  }

  /* 所有带监听地址的服务共用同一个绑定控件：全部网卡 / 指定网卡地址 /
     手动输入。选项按当前协议栈收口，避免列出会被引擎拒绝的地址。 */
  function bindField(state, s, o) {
    o = o || {};
    const ipv4Only = !!o.ipv4Only;
    const stack = ipv4Only ? 'v4' : serviceStackMode(state);
    const allIp = stack === 'v6' ? '::' : '0.0.0.0';
    const rawValue = String(cfg(state, s, 'bind', '0.0.0.0') == null ? '' : cfg(state, s, 'bind', '0.0.0.0')).trim();
    /* 作用域切到“仅 IPv6”后，旧的 0.0.0.0 默认值不再可用，按“全部接口”展示；
       IPv4-only 服务（DHCP）则把 :: 视为非法，回落到全部 IPv4 接口。 */
    const value = stack === 'v6' && (!rawValue || rawValue === '0.0.0.0') ? ''
      : ipv4Only && (!rawValue || rawValue === '::') ? ''
        : rawValue;
    const manual = !!(state.serviceBindMode && state.serviceBindMode[s.id] === 'manual');
    const choices = bindAddressChoices(state, ipv4Only);
    const all = !manual && (!value || value === '0.0.0.0' || value === '::');
    const known = choices.some(c => c.ip === value);
    const showManual = manual || (!all && !known);
    const selected = showManual ? 'manual' : all ? 'all' : value;
    return fieldOpen('bind', o.span) + '<label class="label">绑定地址</label>' +
      '<select class="select" data-role="svc-bind-select" data-id="' + esc(s.id) + '">' +
        '<option value="all"' + (selected === 'all' ? ' selected' : '') + '>全部接口 · ' + esc(allIp) + '</option>' +
        choices.map(c => '<option value="' + esc(c.ip) + '"' + (selected === c.ip ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
        '<option value="manual"' + (selected === 'manual' ? ' selected' : '') + '>手动输入' + (stack === 'dual' && !ipv4Only ? ' IPv4 / IPv6' : stack === 'v6' ? ' IPv6' : ' IPv4') + '…</option>' +
      '</select>' +
      (showManual
        ? '<input class="input mono' + (issueOf('bind') && issueOf('bind').level === 'error' ? ' invalid' : '') + '" style="margin-top:6px" data-role="svc-field" data-field="bind" data-kind="text" value="' + esc(value) + '" placeholder="' + (stack === 'v6' ? '例如 fe80::1' : '例如 192.168.1.20') + '" autocomplete="off" spellcheck="false">'
        : '') +
      '<div class="help-text" style="margin-top:5px">' + esc(o.help || (stack === 'dual'
        ? '0.0.0.0 监听所有 IPv4 网卡，:: 监听所有 IPv6 网卡；选择网卡后只在该地址上监听。'
        : stack === 'v6'
          ? '当前协议栈为“仅 IPv6”：:: 监听所有 IPv6 网卡；IPv4 地址会被拒绝。'
          : '当前协议栈为“仅 IPv4”：0.0.0.0 监听所有 IPv4 网卡；IPv6 地址会被拒绝。')) + '</div>' +
      issueHtml('bind') +
    '</div>';
  }

  function checkField(state, s, field, label, o) {
    o = o || {};
    const v = cfgBool(state, s, field, !!o.def);
    return '<label class="checkbox tight"><input type="checkbox" data-role="svc-field" data-field="' + esc(field) + '" data-kind="bool"' + (v ? ' checked' : '') + '>' + esc(label) + '</label>';
  }
  function autoField(state, s) {
    return '<div class="field"><label class="label">启动方式</label><div class="checks-stack">' + checkField(state, s, 'auto', '应用启动时自动运行', { def: !!s.auto }) + '</div></div>';
  }
  function payloadField(state, s) {
    const v = String(cfg(state, s, 'payload', ''));
    return '<div class="field span-full"><label class="label">发送内容</label>' +
      '<textarea class="textarea mono" rows="2" data-role="svc-field" data-field="payload" data-kind="text" placeholder="按上方编码发送">' + esc(v) + '</textarea>' +
      '<div class="help-text" style="margin-top:5px">HEX 模式下只接受十六进制字符，空格与换行会被忽略。</div></div>';
  }

  function ftpUsers(state, s) {
    const d = draftOf(state, s.id);
    if (Array.isArray(d.users)) return d.users;
    const list = s.config && Array.isArray(s.config.users) ? s.config.users : [];
    return list.map(u => Object.assign({}, u, { rights: Object.assign({ get: true, put: true, del: true, rename: true }, u.rights || {}) }));
  }
  function ftpUsersEditor(state, s) {
    const users = ftpUsers(state, s);
    const reveal = state.ftpReveal || {};
    return '<div class="divider"></div>' +
      '<div data-field-wrap="users">' +
      '<div class="row-between xs" style="margin-bottom:8px"><div class="fieldset-title" style="margin:0"><span class="num-tag">03</span>FTP 账号</div>' +
        '<button class="btn sm" data-action="ftp-user-add">' + icon('plus') + '添加账号</button></div>' +
      '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact">' +
        '<thead><tr><th>用户名</th><th>密码</th><th>个人目录</th><th>权限</th><th class="right" style="width:38px"></th></tr></thead><tbody>' +
        (users.length ? users.map((u, i) => '<tr>' +
          '<td><input class="input mono sm" data-role="ftp-user" data-index="' + i + '" data-ufield="name" value="' + esc(u.name || '') + '" placeholder="登录用户名"></td>' +
          '<td><div class="input-action"><input class="input mono sm" type="' + (reveal[i] ? 'text' : 'password') + '" data-role="ftp-user" data-index="' + i + '" data-ufield="password" value="' + esc(u.password || '') + '" placeholder="' + esc(u.hasPassword ? (u.masked || '••••••') + '（留空保持不变）' : '设置新密码') + '">' +
            '<button class="icon-btn' + (reveal[i] ? ' on' : '') + '" style="width:24px;height:24px" data-action="ftp-pass-toggle" data-index="' + i + '" title="' + (reveal[i] ? '隐藏密码' : '显示密码') + '" aria-label="' + (reveal[i] ? '隐藏密码' : '显示密码') + '">' + icon('eye') + '</button></div></td>' +
          '<td><input class="input mono sm" data-role="ftp-user" data-index="' + i + '" data-ufield="dir" value="' + esc(u.dir || '') + '" placeholder="如 fw，留空使用根目录"></td>' +
          '<td><div class="checks-row inline">' + FTP_RIGHTS.map(r => '<label class="checkbox tight"><input type="checkbox" data-role="ftp-right" data-index="' + i + '" data-right="' + r[0] + '"' + (u.rights[r[0]] !== false ? ' checked' : '') + '>' + r[1] + '</label>').join('') + '</div></td>' +
          '<td class="right"><button class="icon-btn" title="删除账号" data-action="ftp-user-remove" data-index="' + i + '">' + icon('trash') + '</button></td>' +
        '</tr>').join('')
          : '<tr><td colspan="5">' + empty('user', '还没有 FTP 账号', 'FTP 服务至少需要一个账号；匿名访问请在上方单独开启。') + '</td></tr>') +
      '</tbody></table></div>' +
      issueHtml('users') +
      '</div>' +
      (s.config && s.config.initialPassword
        ? '<div class="mini-note warn-note" style="margin-top:10px">' + icon('key') +
          '<span>首次启用已生成随机口令 <code class="mono">' + esc(s.config.initialPassword) + '</code>，且默认只监听 127.0.0.1。请在密码列改成自己的口令，保存后此提示消失。</span></div>'
        : '') +
      issueHtml('anonymous') +
      '<div class="mini-note" style="margin-top:10px">' + icon('shield') + '<span>账号密码保存在本机数据目录的配置文件中，仅用于本机 FTP 验证，不会上传。密码留空表示沿用已保存的值。</span></div>';
  }

  const SHARE_RIGHTS = [['get', '读取'], ['put', '上传'], ['del', '删除']];

  function shareUsers(state, s) {
    const d = draftOf(state, s.id);
    if (Array.isArray(d.users)) return d.users;
    const list = s.config && Array.isArray(s.config.users) ? s.config.users : [];
    return list.map(u => Object.assign({}, u, { rights: Object.assign({ get: true, put: false, del: false }, u.rights || {}) }));
  }
  function shareGuestRights(state, s) {
    const d = draftOf(state, s.id);
    if (d.guestRights && typeof d.guestRights === 'object') return d.guestRights;
    return Object.assign({ get: true, put: false, del: false }, (s.config || {}).guestRights || {});
  }

  function shareUsersEditor(state, s) {
    const users = shareUsers(state, s);
    const reveal = state.shareReveal || {};
    return '<div class="divider"></div>' +
      '<div data-field-wrap="users">' +
      '<div class="row-between xs" style="margin-bottom:8px"><div class="fieldset-title" style="margin:0"><span class="num-tag">03</span>共享账号</div>' +
        '<button class="btn sm" data-action="share-user-add">' + icon('plus') + '添加账号</button></div>' +
      '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact">' +
        '<thead><tr><th style="width:20%">用户名</th><th style="width:28%">密码</th><th>权限</th><th class="right" style="width:38px"></th></tr></thead><tbody>' +
        (users.length ? users.map((u, i) => '<tr>' +
          '<td><input class="input mono sm" data-role="share-user" data-index="' + i + '" data-ufield="name" value="' + esc(u.name || '') + '" placeholder="登录用户名" autocomplete="off" spellcheck="false"></td>' +
          '<td><div class="input-action"><input class="input mono sm" type="' + (reveal[i] ? 'text' : 'password') + '" data-role="share-user" data-index="' + i + '" data-ufield="password" value="' + esc(u.password || '') + '" placeholder="' + esc(u.hasPassword ? (u.masked || '••••••') + '（留空保持不变）' : '设置新密码') + '" autocomplete="new-password">' +
            '<button class="icon-btn' + (reveal[i] ? ' on' : '') + '" style="width:24px;height:24px" data-action="share-pass-toggle" data-index="' + i + '" title="' + (reveal[i] ? '隐藏密码' : '显示密码') + '" aria-label="' + (reveal[i] ? '隐藏密码' : '显示密码') + '">' + icon('eye') + '</button></div></td>' +
          '<td><div class="checks-row inline">' + SHARE_RIGHTS.map(r => '<label class="checkbox tight"><input type="checkbox" data-role="share-right" data-index="' + i + '" data-right="' + r[0] + '"' + (u.rights[r[0]] ? ' checked' : '') + '>' + r[1] + '</label>').join('') + '</div></td>' +
          '<td class="right"><button class="icon-btn" title="删除账号" data-action="share-user-remove" data-index="' + i + '">' + icon('trash') + '</button></td>' +
        '</tr>').join('')
          : '<tr><td colspan="4">' + empty('user', '还没有共享账号', '不建账号时只有访客能访问；需要上传或按人控制权限时再添加。') + '</td></tr>') +
      '</tbody></table></div>' +
      issueHtml('users') +
      '</div>';
  }

  /* 共享页默认图标预览：与引擎内联的软件图标同一份矢量图形，离线演示也能显示。 */
  const SHARE_DEFAULT_LOGO = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">' +
    '<defs>' +
    '<linearGradient id="t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d222b"/><stop offset=".55" stop-color="#0b1a21"/><stop offset="1" stop-color="#0a1318"/></linearGradient>' +
    '<linearGradient id="b" gradientUnits="userSpaceOnUse" x1="292" y1="262" x2="292" y2="762"><stop offset="0" stop-color="#34d399"/><stop offset=".6" stop-color="#22c4b0"/><stop offset="1" stop-color="#3b82f6"/></linearGradient>' +
    '<linearGradient id="m" gradientUnits="userSpaceOnUse" x1="292" y1="262" x2="706" y2="332"><stop offset="0" stop-color="#34d399"/><stop offset=".62" stop-color="#2dd4bf"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>' +
    '<linearGradient id="p" gradientUnits="userSpaceOnUse" x1="292" y1="618" x2="768" y2="286"><stop offset="0" stop-color="#2dd4bf"/><stop offset=".5" stop-color="#22b8e6"/><stop offset="1" stop-color="#3b82f6"/></linearGradient>' +
    '</defs>' +
    '<rect width="1024" height="1024" rx="230" fill="url(#t)"/>' +
    '<rect x="1.5" y="1.5" width="1021" height="1021" rx="228.5" fill="none" stroke="#38bdf8" stroke-opacity=".16" stroke-width="3"/>' +
    '<g fill="none" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M292 262V762" stroke="url(#b)" stroke-width="62"/>' +
    '<path d="M292 262L508 556L640 404" stroke="url(#m)" stroke-width="62"/>' +
    '<path d="M640 404L688 350" stroke="#22d3ee" stroke-width="20"/>' +
    '<path d="M292 618L380 512L508 672L742 398" stroke="url(#p)" stroke-width="62"/>' +
    '<circle cx="706" cy="332" r="24" stroke="#22d3ee" stroke-width="18"/>' +
    '<circle cx="768" cy="286" r="34" stroke="#38bdf8" stroke-width="22"/>' +
    '</g></svg>');

  function webShareConfig(state, s) {
    const guest = shareGuestRights(state, s);
    const running = s.status === 'running';
    const tls = cfgBool(state, s, 'tls', false);
    const logo = String(cfg(state, s, 'logo', '') || '');
    /* 明文 HTTP + 有口令才算风险；纯访客读目录不必每次都红字提醒。 */
    const risky = !tls && (shareUsers(state, s).length > 0 || guest.put === true || guest.del === true);
    const scheme = tls ? 'https' : 'http';
    const port = Number(cfg(state, s, 'port', 80)) || 80;
    const shareHosts = webShareAddresses(state, cfg(state, s, 'bind', '0.0.0.0'));
    return groupTitle('01', '共享目录与监听', 'HTTP 文件共享 · 浏览 / 上传 / 下载') +
      '<div class="form-grid">' +
        inputField(state, s, 'root', '共享目录', { def: '', span: true, picker: true, ph: '留空使用本机数据目录下的 service-data/web/www', help: '访客只能看到该目录内的内容，目录外的路径与符号链接一律拒绝' }) +
        inputField(state, s, 'port', '监听端口', { kind: 'num', def: 80 }) +
        bindField(state, s) +
        autoField(state, s) +
      '</div>' +
      '<div class="row-between" style="margin-top:12px">' +
        '<div class="info-row" style="flex:1;border:0"><span class="k">本次运行</span><span class="v sans">' +
          (s.conns || 0) + ' 个会话 · 接收 ' + esc(s.rx || '0 B') + ' / 发送 ' + esc(s.tx || '0 B') +
          ' · 上传 ' + (s.uploads || 0) + ' 次 · 删除 ' + (s.deletes || 0) + ' 次 · 拦截 ' + (s.denied || 0) + ' 次</span></div>' +
        '<button class="btn sm" data-action="open-folder" data-id="' + esc(s.id) + '">' + icon('folder') + '打开共享目录</button></div>' +
      '<div class="divider"></div>' +
      groupTitle('02', '账户控制', '访客 + 账号，权限逐级收口') +
      '<div class="form-grid">' +
        fieldOpen('allowGuest', true) + '<label class="label">访客（未登录访问）</label><div class="checks-row">' +
          checkField(state, s, 'allowGuest', '允许访客访问', { def: true }) +
          SHARE_RIGHTS.map(r => '<label class="checkbox tight"><input type="checkbox" data-role="share-guest-right" data-right="' + r[0] + '"' + (guest[r[0]] ? ' checked' : '') + '>' + r[1] + '</label>').join('') +
        '</div><div class="help-text" style="margin-top:5px">访客权限始终受下方全局开关约束：关闭“允许上传”后，任何账号都无法写入。</div>' + issueHtml('allowGuest') + '</div>' +
        '<div class="field span-full"><label class="label">全局开关</label><div class="checks-row">' +
          /* 复选框改动只走 DOM 刷新、不整页重渲染，提示必须挂在 data-field-wrap 上才会跟着更新。 */
          '<div data-field-wrap="allowWrite">' + checkField(state, s, 'allowWrite', '允许上传（全局）', { def: true }) + issueHtml('allowWrite') + '</div>' +
          '<div data-field-wrap="allowDelete">' + checkField(state, s, 'allowDelete', '允许删除（全局）') + issueHtml('allowDelete') + '</div>' +
        '</div></div>' +
        inputField(state, s, 'sessionMinutes', '会话时长', { kind: 'num', def: 30, suffix: '分钟', help: '登录后保持有效的时长，1–525600' }) +
      '</div>' +
      shareUsersEditor(state, s) +
      '<div class="divider"></div>' +
      groupTitle('04', '页面定制', '目录一律用内置列表渲染，不再支持首页文件') +
      '<div class="form-grid">' +
        inputField(state, s, 'title', '页面标题', { def: 'NetDeck 文件共享', help: '显示在浏览器标题与共享页顶部' }) +
        '<div class="field span-full"><label class="label">页面图标</label>' +
          '<div class="share-logo-row">' +
            '<img class="share-logo-preview" src="' + esc(logo || SHARE_DEFAULT_LOGO) + '" alt="共享页图标预览">' +
            '<div class="share-logo-ops">' +
              '<button class="btn sm" data-action="share-logo-upload">' + icon('upload') + '上传图标</button>' +
              '<button class="btn sm ghost" data-action="share-logo-reset"' + (logo ? '' : ' disabled') + '>' + icon('refresh') + '恢复默认</button>' +
              '<input type="file" data-role="share-logo-file" style="display:none" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/x-icon,image/vnd.microsoft.icon,image/svg+xml">' +
            '</div>' +
          '</div>' +
          '<div class="help-text" style="margin-top:5px">显示在共享页左上角与浏览器标签页，默认使用软件图标；上传的图片会缩放为 128×128 PNG 并随配置保存在本机。</div>' +
          issueHtml('logo') + '</div>' +
        '<div class="field span-full"><label class="label">公告栏</label>' +
          '<textarea class="textarea" rows="3" data-role="svc-field" data-field="notice" data-kind="text" placeholder="显示在共享页顶部，最多 2000 字">' + esc(cfg(state, s, 'notice', '')) + '</textarea>' +
          '<div class="help-text" style="margin-top:5px">纯文本展示，换行会保留；内容会做 HTML 转义，不会执行脚本。</div></div>' +
        checksField('浏览行为',
          checkField(state, s, 'listing', '显示目录列表', { def: true }) +
          checkField(state, s, 'thumbnails', '图片显示缩略图', { def: true }), true) +
      '</div>' +
      '<div class="divider"></div>' +
      groupTitle('05', '地址过滤', '按来源 IP 放行或拦截') +
      '<div class="form-grid">' +
        selectField(state, s, 'filterMode', '过滤模式', [['off', '不启用'], ['black', '黑名单：拦截下列地址'], ['white', '白名单：仅允许下列地址']], { def: 'off' }) +
        fieldOpen('filterRules', true) + '<label class="label">地址规则</label>' +
          '<textarea class="textarea mono" rows="3" data-role="svc-field" data-field="filterRules" data-kind="text" placeholder="每行一个，例如&#10;192.168.1.0/24&#10;10.3.1.7&#10;fe80::1/64">' + esc(cfg(state, s, 'filterRules', '')) + '</textarea>' +
          '<div class="help-text" style="margin-top:5px">支持 IPv4 / IPv6 的单地址或 CIDR 网段，一行一个；白名单请确认包含你本机地址，否则会把自己也拦在外面。</div>' +
          issueHtml('filterRules') + '</div>' +
      '</div>' +
      '<div class="divider"></div>' +
      groupTitle('06', '目录下载、删除与 HTTPS') +
      '<div class="form-grid">' +
        selectField(state, s, 'dirDownload', '目录打包下载', [['all', '不限制'], ['none', '禁止所有目录'], ['leaf', '仅无子目录的目录']], { def: 'all', help: '打包在内存中完成，单目录上限 512 MB / 2000 个文件' }) +
        selectField(state, s, 'deleteMode', '删除方式', [['trash', '移入本机回收目录'], ['hard', '真实删除（不可恢复）']], { def: 'trash' }) +
        fieldOpen('certFile', true) + '<label class="label">HTTPS（可选）</label><div class="form-grid" style="padding:0">' +
          inputField(state, s, 'certFile', '证书文件（PEM）', { def: '', span: true, ph: '例如 C:\\certs\\share.crt，与私钥同时填写才启用' }) +
          inputField(state, s, 'keyFile', '私钥文件（PEM）', { def: '', span: true, ph: '例如 C:\\certs\\share.key' }) +
        '</div>' + issueHtml('certFile') + '</div>' +
      '</div>' +
      '<div class="mini-note' + (risky ? ' warn-note' : '') + '" style="margin-top:12px">' + icon(tls ? 'shield' : 'info') +
        '<span>' + (tls
          ? '已启用 HTTPS，共享地址为 <code class="mono">' + esc(scheme + '://' + bracketHost(shareHosts[0] || '本机') + ':' + port + '/') + '</code>。自签名证书首次访问需要浏览器手动信任。'
          : '当前为明文 HTTP：账号口令与文件内容在链路上不加密，跨网段使用请填写证书与私钥改用 HTTPS。') + '</span></div>' +
      (cfg(state, s, 'deleteMode', 'trash') === 'trash'
        ? '<div class="help-text" style="margin-top:8px">删除的文件移入本机数据目录 <code class="mono">service-data/web/.trash/日期/</code>，不进入 Windows 回收站；需要彻底删除请改用“真实删除”。</div>'
        : '<div class="help-text" style="margin-top:8px">“真实删除”会直接从磁盘移除文件，不经过任何回收目录，误删无法恢复。</div>') +
      '<div data-svc-ops="1"><div class="divider"></div>' +
      '<div class="fieldset-title">' + icon('globe') + '访问地址 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· ' + esc(running ? '服务已启动' : '启动后可用') + '</span></div>' +
      '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px;max-height:300px;overflow:auto"><table class="data compact">' +
        '<thead><tr><th style="width:104px">用途</th><th>地址</th><th class="right" style="width:126px">操作</th></tr></thead><tbody>' +
        shareHosts.map(host => {
          const url = scheme + '://' + bracketHost(host) + ':' + port + '/';
          return '<tr><td class="primary-cell">网页 / DAV</td><td class="mono">' + esc(url) + '</td>' +
            '<td class="right"><a class="btn sm ghost" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">打开</a> ' +
            '<button class="icon-btn" title="复制地址" data-action="copy-value" data-value="' + esc(url) + '" data-label="共享地址已复制。">' + icon('copy') + '</button></td></tr>';
        }).join('') +
        '<tr><td colspan="3"><div class="help-text" style="padding:8px 10px">WebDAV 映射（Windows「映射网络驱动器」、macOS「连接服务器」）用同一地址，只读浏览。</div></td></tr>' +
        (running ? '' : '<tr><td colspan="3"><div class="help-text" style="padding:8px 10px">启动服务后，同一网段的设备可直接用浏览器或资源管理器访问上述地址。</div></td></tr>') +
      '</tbody></table></div></div>';
  }

  /* 共享页地址：绑定具体地址时只列它；绑定全部接口时按监听协议族列出本机所有单播
     地址（IPv4 + 非链路本地 IPv6）与主机名，不再截断到 6 条。链路本地地址要带网卡
     zone 才能访问，写进 URL 也没法直接用，所以不列。 */
  function webShareAddresses(state, bind) {
    const value = String(bind == null ? '' : bind).trim();
    if (value && value !== '0.0.0.0' && value !== '::') return [value];
    const v4 = value !== '::';
    const v6 = value !== '0.0.0.0';
    const out = [];
    const push = ip => { if (ip && ip !== '—' && out.indexOf(ip) < 0) out.push(ip); };
    if (v4) push('127.0.0.1');
    H.adapterList(state).forEach(a => {
      if (v4) {
        (Array.isArray(a.ipv4) ? a.ipv4 : []).forEach(row => push(String((row && row.ip) || row || '').trim()));
      }
      if (v6) {
        (Array.isArray(a.ipv6List) ? a.ipv6List : []).forEach(row => {
          const ip = String((row && row.ip) || '').trim().replace(/%.*$/, '');
          if (!ip || /^fe80:/i.test(ip)) return;
          push(ip);
        });
      }
    });
    if (v6) push('::1');
    const host = String((state.system && state.system.hostname) || '').trim();
    if (host) push(host);
    return out;
  }

  function smtpClientConfig(state, s) {
    const running = s.status === 'running';
    return groupTitle('01', 'SMTP 服务器', '每次发送新建连接') +
      '<div class="form-grid">' +
        inputField(state, s, 'target', '服务器地址', { def: '127.0.0.1', help: 'SMTP 服务器的主机名、IPv4 或 IPv6 地址' }) +
        inputField(state, s, 'targetPort', '服务器端口', { kind: 'num', def: 25 }) +
        inputField(state, s, 'clientName', 'EHLO 名称', { def: 'NetDeck' }) +
        inputField(state, s, 'timeout', '响应超时', { kind: 'num', def: 10000, suffix: 'ms' }) +
      '</div>' +
      '<div class="divider"></div>' +
      groupTitle('02', '邮件内容与节奏') +
      '<div class="form-grid">' +
        inputField(state, s, 'from', '发件人', { def: 'alert@netdeck.local' }) +
        inputField(state, s, 'to', '收件人', { def: 'admin@netdeck.local', help: '多个地址用逗号分隔' }) +
        inputField(state, s, 'subject', '邮件主题', { def: 'NetDeck SMTP test', span: true }) +
        '<div class="field span-full"><label class="label">邮件正文</label><textarea class="textarea mono" rows="4" data-role="svc-field" data-field="body" data-kind="text" placeholder="纯文本内容，UTF-8 编码">' + esc(cfg(state, s, 'body', '')) + '</textarea></div>' +
        inputField(state, s, 'sendInterval', '定时发送间隔', { kind: 'num', def: 0, suffix: 'ms', help: '0 表示只使用手动发送；填数值时最小 50ms' }) +
        '<div class="field"><label class="label">选项</label><div class="checks-stack">' + checkField(state, s, 'logPayload', '记录 SMTP 对话', { def: true }) + autoFieldInline(state, s) + '</div></div>' +
      '</div>' +
      '<div data-svc-ops="1"><div class="divider"></div>' +
      '<div class="fieldset-title">' + icon('mail') + '手动发送</div>' +
      '<div class="row" style="gap:10px;align-items:center">' +
        '<button class="btn primary" data-action="svc-smtp-send" data-id="' + esc(s.id) + '"' + (running ? '' : ' disabled') + '>' + icon('mail') + '发送测试邮件</button>' +
        '<span class="help-text">已投递 ' + (s.sent || 0) + ' 封' + (running ? '' : ' · 启动服务后可发送') + '</span>' +
      '</div>' +
      '<div class="help-text" style="margin-top:10px">每次发送都会建立真实 SMTP 连接并执行 EHLO / MAIL FROM / RCPT TO / DATA / QUIT。当前不使用 AUTH 与 STARTTLS，目标服务器必须允许匿名投递；若服务器要求认证，会原样显示服务器拒绝原因。</div>' +
      '</div>';
  }

  function tftpClientConfig(state, s) {
    const running = s.status === 'running';
    const direction = String(cfg(state, s, 'direction', 'download'));
    const upload = direction === 'upload';
    return groupTitle('01', 'TFTP 连接', 'RFC 1350 · RRQ / WRQ') +
      '<div class="form-grid">' +
        inputField(state, s, 'target', '服务器地址', { def: '127.0.0.1', help: 'TFTP 服务器的主机名、IPv4 或 IPv6 地址' }) +
        inputField(state, s, 'targetPort', '服务器端口', { kind: 'num', def: 69 }) +
        selectField(state, s, 'direction', '传输方向', [['download', '下载（RRQ）'], ['upload', '上传（WRQ）']], { def: 'download' }) +
        inputField(state, s, 'port', '本地端口', { kind: 'num', def: 0, help: '0 表示由系统分配' }) +
        bindField(state, s) +
        autoField(state, s) +
      '</div>' +
      '<div class="divider"></div>' +
      groupTitle('02', '传输参数') +
      '<div class="form-grid">' +
        inputField(state, s, 'remoteFile', '远端文件', { def: '', ph: '例如 firmware.bin 或 config/router.cfg', span: true }) +
        inputField(state, s, 'localFile', '本地文件', { def: '', span: true, ph: '下载留空则保存到本机数据目录；上传必须填写完整路径' }) +
        inputField(state, s, 'blockSize', '块大小', { kind: 'num', def: 512, suffix: 'Bytes', help: '8–65464；服务器可通过 OACK 协商' }) +
        inputField(state, s, 'timeout', '单块超时', { kind: 'num', def: 3000, suffix: 'ms' }) +
        inputField(state, s, 'retries', '重试次数', { kind: 'num', def: 5 }) +
      '</div>' +
      '<div data-svc-ops="1"><div class="divider"></div>' +
      '<div class="fieldset-title">' + icon(upload ? 'upload' : 'download') + '开始传输</div>' +
      '<div class="row" style="gap:10px;align-items:center">' +
        '<button class="btn primary" data-action="svc-tftp-transfer" data-id="' + esc(s.id) + '"' + (running ? '' : ' disabled') + '>' + icon(upload ? 'upload' : 'download') + '开始传输</button>' +
        '<button class="btn" data-action="open-folder" data-id="' + esc(s.id) + '">' + icon('folder') + '打开下载目录</button>' +
        '<span class="help-text">已完成 ' + (s.sent || 0) + ' 次传输' + (running ? '' : ' · 启动服务后可传输') + '</span>' +
      '</div>' +
      '<div class="help-text" style="margin-top:10px">点击“开始传输”时会自动保存并重载配置。下载完成后写入临时文件再改名，失败不会留下半成品；上传从本地文件逐块发送，服务器返回的 ERROR 会原样显示。</div>' +
      '</div>';
  }

  function clientConfig(state, s) {
    if (s.id === 'smtp-client') return smtpClientConfig(state, s);
    if (s.id === 'tftp-client') return tftpClientConfig(state, s);
    const isTcp = s.id === 'tcp-client';
    return groupTitle('01', '连接', isTcp ? 'net.connect' : 'dgram.createSocket') +
      '<div class="form-grid">' +
        inputField(state, s, 'target', '目标地址', { def: '127.0.0.1', help: '主机名、IPv4 或 IPv6 地址' }) +
        inputField(state, s, 'targetPort', '目标端口', { kind: 'num', def: isTcp ? 9000 : 9001 }) +
        inputField(state, s, 'port', '本地端口', { kind: 'num', def: 0, help: '0 表示由系统分配' }) +
        inputField(state, s, 'timeout', '空闲超时', { kind: 'num', def: 3000, suffix: 'ms' }) +
      '</div>' +
      '<div class="divider"></div>' +
      groupTitle('02', '发送与记录') +
      '<div class="form-grid">' +
        selectField(state, s, 'payloadMode', '内容编码', [['TEXT', 'TEXT / ASCII'], ['HEX', 'HEX 十六进制']], { def: 'TEXT' }) +
        inputField(state, s, 'sendInterval', '定时发送间隔', { kind: 'num', def: 0, suffix: 'ms', help: '0 表示只使用手动发送；填数值时最小 50ms' }) +
        checksField(isTcp ? '连接行为' : '发送行为',
          (isTcp
            ? checkField(state, s, 'connectOnStart', '启动时立即连接', { def: true }) + checkField(state, s, 'autoReconnect', '断开后自动重连', { def: true })
            : checkField(state, s, 'broadcast', '允许广播（255.255.255.255）')) +
          checkField(state, s, 'logPayload', '记录收发内容', { def: true }) +
          (!isTcp ? checkField(state, s, 'logHex', '同时输出十六进制', { def: true }) : '') +
          checkField(state, s, 'appendNewline', '发送时追加换行'), true) +
        payloadField(state, s) +
        autoField(state, s) +
      '</div>' +
      manualSendBox(state, s);
  }

  function manualSendBox(state, s) {
    const box = (state.serviceSend && state.serviceSend[s.id]) || {};
    const payload = box.payload != null ? box.payload : '';
    const mode = box.mode || 'TEXT';
    return '<div data-svc-ops="1"><div class="divider"></div>' +
      '<div class="fieldset-title">' + icon('send') + '手动发送</div>' +
      '<div class="field"><textarea class="textarea mono" rows="2" data-role="svc-send-payload" data-id="' + esc(s.id) + '" placeholder="输入要立刻发往 ' + esc(s.endpoint || '—') + ' 的内容">' + esc(payload) + '</textarea></div>' +
      '<div class="row" style="gap:9px;margin-top:9px;align-items:flex-end">' +
        '<div class="field" style="width:130px;margin:0"><label class="label">编码</label><select class="select sm" data-role="svc-send-mode" data-id="' + esc(s.id) + '"><option value="TEXT"' + (mode === 'TEXT' ? ' selected' : '') + '>TEXT</option><option value="HEX"' + (mode === 'HEX' ? ' selected' : '') + '>HEX</option></select></div>' +
        '<button class="btn primary" data-action="svc-send" data-id="' + esc(s.id) + '">' + icon('send') + '立即发送</button>' +
        '<span class="help-text" style="margin-left:auto">已发送 ' + (s.sent || 0) + ' 次 · 对端 ' + (s.conns || 0) + '</span>' +
      '</div>' +
      '<div class="help-text" style="margin-top:8px">' + (s.status === 'running'
        ? '服务运行中，点击“立即发送”按当前配置的目标与编码发送这条内容。'
        : '未启动时点击“立即发送”会自动按当前配置启动客户端再发送；定时发送在启动后按“定时发送间隔”自动进行（TCP 需已连上目标）。') + '</div>' +
      '</div>';
  }

  function leaseClock(ts) {
    const n = Number(ts) || 0;
    if (!n) return '—';
    const d = new Date(n);
    return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function dhcpConfig(state, s) {
    const leases = Array.isArray(s.leases) ? s.leases : [];
    const running = s.status === 'running';
    const poolStart = String(cfg(state, s, 'poolStart', '') || '');
    const poolSize = cfg(state, s, 'poolSize', 50);
    const extra = String(cfg(state, s, 'extraOptions', '') || '');
    return '<div class="fieldset-title"><span class="num-tag">01</span>DHCP 地址池 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· BOOTP/DHCP · UDP 67/68</span></div>' +
      '<div class="form-grid">' +
        inputField(state, s, 'poolStart', '地址池起始地址', { def: '', ph: '例如 192.168.82.28', help: 'IPv4 地址；启动前必须填写，留空无法启动' }) +
        inputField(state, s, 'poolSize', '地址数量', { kind: 'num', def: 50, help: '从起始地址连续分配' }) +
        inputField(state, s, 'leaseMinutes', '租期', { kind: 'num', def: 1440, suffix: '分钟' }) +
        inputField(state, s, 'subnetMask', '子网掩码', { def: '255.255.255.0', help: 'Option 1' }) +
        inputField(state, s, 'router', '默认网关', { def: '', ph: '可留空', help: 'Option 3（路由器）' }) +
        inputField(state, s, 'bootFile', '启动文件名', { def: '', ph: '可留空', help: 'Option 67 / BOOTP file' }) +
      '</div>' +
      '<div class="divider"></div>' +
      '<div class="fieldset-title"><span class="num-tag">02</span>DHCP 选项</div>' +
      '<div class="form-grid">' +
        inputField(state, s, 'dns', 'DNS 服务器', { def: '', ph: '例如 192.168.82.1, 8.8.8.8', span: true, help: 'Option 6，多个用逗号分隔' }) +
        inputField(state, s, 'wins', 'WINS 服务器', { def: '', ph: '可留空', help: 'Option 44' }) +
        inputField(state, s, 'ntp', 'NTP 服务器', { def: '', ph: '可留空', help: 'Option 42' }) +
        inputField(state, s, 'sip', 'SIP 服务器', { def: '', ph: '可留空', help: 'Option 120' }) +
        inputField(state, s, 'domain', '域名', { def: '', ph: '例如 lab.local', help: 'Option 15' }) +
        '<div class="field"><label class="label">附加选项</label><textarea class="textarea mono" rows="2" data-role="svc-field" data-field="extraOptions" data-kind="text" placeholder="每行一个：43=hex:01020304&#10;252=text:hello">' + esc(extra) + '</textarea><div class="help-text" style="margin-top:5px">格式 <code>code=值</code>；<code>hex:</code> 前缀按十六进制写入，其余按 UTF-8 文本。53/54/51/58/59/255 由服务端保留。</div></div>' +
      '</div>' +
      '<div class="divider"></div>' +
      '<div class="fieldset-title"><span class="num-tag">03</span>DHCP 设置</div>' +
      '<div class="form-grid">' +
        inputField(state, s, 'port', '服务端口', { kind: 'num', def: 67, help: '默认 67；必须固定使用，被占用时不会自动换端口' }) +
        bindField(state, s, { ipv4Only: true, help: 'DHCP 只支持 IPv4。0.0.0.0 监听所有 IPv4 网卡；选择网卡后只在该地址上应答。' }) +
        '<div class="field span-full"><label class="label">行为</label><div class="checks-row">' +
          checkField(state, s, 'pingBeforeAssign', '分配前 Ping 检测地址冲突', { def: true }) +
          checkField(state, s, 'persistentLeases', '持久化租约（重启后保留）', { def: true }) +
          checkField(state, s, 'doubleAnswerRelay', '中继场景双份应答') +
          checkField(state, s, 'allowPortShare', '允许与其他 DHCP 服务共存') +
          autoFieldInline(state, s) +
        '</div><div class="help-text" style="margin-top:6px">默认情况下，若本机已有其他程序监听 UDP 67（典型是 Windows 自带的 “DHCP 服务器” 服务），NetDeck 会拒绝启动 DHCP 以免两个服务在同一网段互相抢答；勾选本项表示确认处于隔离实验网、允许强行共存。</div></div>' +
      '</div>' +
      '<div data-svc-ops="1">' +
      '<div class="mini-note" style="margin-top:12px">' + icon('info') +
        '<span>服务器标识 <strong>' + esc(s.serverId || (running ? '—' : '启动后确定')) + '</strong> · 地址池 <strong>' + esc(poolStart || '未设置') + ' × ' + esc(poolSize) + '</strong> · 活动租约 <strong>' + leases.length + '</strong></span></div>' +
      '<div class="divider"></div>' +
      '<div class="row-between xs" style="margin-bottom:8px"><div class="fieldset-title" style="margin:0">' + icon('list') + '租约列表</div>' +
        '<button class="btn sm" data-action="open-folder" data-id="' + esc(s.id) + '">' + icon('folder') + '打开数据目录</button></div>' +
      '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact">' +
        '<thead><tr><th>IP 地址</th><th>MAC 地址</th><th>主机名</th><th>分配时间</th><th>到期时间</th><th>状态</th></tr></thead><tbody>' +
        (leases.length ? leases.map(l => '<tr>' +
          '<td class="primary-cell mono">' + esc(l.ip || '—') + '</td>' +
          '<td class="mono">' + esc(l.mac || '—') + '</td>' +
          '<td>' + esc(l.hostname || '—') + '</td>' +
          '<td class="muted">' + esc(leaseClock(l.allocatedAt)) + '</td>' +
          '<td>' + esc(leaseClock(l.expiresAt)) + '</td>' +
          '<td><span class="badge ok"><span class="dot"></span>已分配</span></td>' +
        '</tr>').join('')
          : '<tr><td colspan="6">' + empty('server', '暂无租约', '启动 DHCP 服务后，客户端成功获取地址会出现在这里。') + '</td></tr>') +
      '</tbody></table></div>' +
      (running ? '' : '<div class="help-text" style="margin-top:10px">客户端首次获取地址后，日志会记录 DISCOVER / REQUEST / ACK；地址到期或 RELEASE 后自动回收。Windows 防火墙需放行 UDP 67 入站。</div>') +
      '</div>';
  }

  function groupTitle(num, title, note) {
    return '<div class="fieldset-title"><span class="num-tag">' + num + '</span>' + esc(title) +
      (note ? ' <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· ' + esc(note) + '</span>' : '') + '</div>';
  }
  function checksField(label, inner, span) {
    return '<div class="field' + (span ? ' span-full' : '') + '"><label class="label">' + esc(label) + '</label><div class="checks-row">' + inner + '</div></div>';
  }

  function serverConfig(state, s) {
    switch (s.id) {
      case 'dhcp': return dhcpConfig(state, s);
      case 'tcp':
        return groupTitle('01', '监听', 'net.createServer + listen') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 9000 }) +
            bindField(state, s) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '数据与日志') +
          '<div class="form-grid">' +
            selectField(state, s, 'encoding', '日志编码', [['UTF-8', 'UTF-8'], ['GBK', 'GBK'], ['HEX', 'HEX（仅日志）']], { def: 'UTF-8' }) +
            checksField('行为', checkField(state, s, 'echo', '回显收到的数据', { def: true }) + checkField(state, s, 'logPayload', '记录收发内容', { def: true })) +
            autoField(state, s) +
          '</div>';
      case 'udp':
        return groupTitle('01', '监听', 'dgram bound socket') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 9001 }) +
            bindField(state, s) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '回显与日志') +
          '<div class="form-grid">' +
            selectField(state, s, 'echo', '回显模式', [['none', '关闭'], ['raw', '原样回显'], ['hex', '十六进制回显']], { def: 'raw' }) +
            selectField(state, s, 'encoding', '日志编码', [['UTF-8', 'UTF-8'], ['GBK', 'GBK']], { def: 'UTF-8' }) +
            checksField('记录选项', checkField(state, s, 'logPayload', '记录报文内容', { def: true }) + checkField(state, s, 'logHex', '同时输出十六进制', { def: true }), true) +
            autoField(state, s) +
          '</div>';
      case 'telnet':
        return groupTitle('01', '监听', 'RFC 854 · IAC 协商') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 23 }) +
            inputField(state, s, 'maxClients', '最大客户端', { kind: 'num', def: 16 }) +
            bindField(state, s, { span: true }) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '会话') +
          '<div class="form-grid">' +
            inputField(state, s, 'greeting', '欢迎语', { def: 'NetDeck Telnet Service ready.', span: true }) +
            autoField(state, s) +
          '</div>' +
          '<div class="help-text" style="margin-top:10px">服务会应答 Telnet 选项协商（IAC WILL / WONT），内置 <code>help / status / echo &lt;text&gt; / quit</code> 命令。</div>';
      case 'ftp':
        return groupTitle('01', '监听与目录') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 21 }) +
            inputField(state, s, 'maxClients', '最大客户端', { kind: 'num', def: 16 }) +
            bindField(state, s) +
            inputField(state, s, 'root', '根目录', { def: '', span: true, picker: true, ph: '留空则使用本机数据目录下的 service-data/ftp/root' }) +
            autoField(state, s) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '全局权限') +
          '<div class="form-grid">' +
            checksField('访问控制', checkField(state, s, 'listing', '允许目录浏览', { def: true }) +
              checkField(state, s, 'anonymous', '允许匿名登录（只读）') +
              checkField(state, s, 'perUserDir', '为每个账号分配独立目录', { def: true }) +
              checkField(state, s, 'allowWrite', '允许写入（全局开关）', { def: true }) +
              checkField(state, s, 'allowDelete', '允许删除与重命名', { def: true }), true) +
          '</div>' +
          ftpUsersEditor(state, s) +
          '<div data-svc-ops="1"><div class="divider"></div>' +
          '<div class="row-between"><div class="info-row" style="flex:1;border:0"><span class="k">当前会话</span><span class="v sans">' + (s.conns || 0) + ' 个客户端 · 接收 ' + esc(s.rx || '0 B') + ' / 发送 ' + esc(s.tx || '0 B') + '</span></div>' +
            '<button class="btn sm" data-action="open-folder" data-id="' + esc(s.id) + '">' + icon('folder') + '打开根目录</button></div></div>';
      case 'tftp':
        return groupTitle('01', '监听', 'RFC 1350 · UDP') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 69 }) +
            selectField(state, s, 'blockSize', '块大小', [[512, '512 Bytes'], [1024, '1024 Bytes'], [1468, '1468 Bytes']], { def: 512 }) +
            bindField(state, s, { span: true }) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '目录与行为') +
          '<div class="form-grid">' +
            inputField(state, s, 'root', '默认目录', { def: '', span: true, picker: true, ph: '留空使用本机数据目录' }) +
            checksField('行为', checkField(state, s, 'readOnly', '只读模式（拒绝 WRQ 写入与删除）') + autoFieldInline(state, s), true) +
          '</div>';
      case 'web': return webShareConfig(state, s);
      case 'syslog':
        return groupTitle('01', '监听', 'RFC 3164 / RFC 5424') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 514 }) +
            selectField(state, s, 'protocol', '传输协议', [['UDP', 'UDP（RFC 3164）'], ['TCP', 'TCP（RFC 5424）']], { def: 'UDP' }) +
            bindField(state, s, { span: true }) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '日志落盘') +
          '<div class="form-grid">' +
            inputField(state, s, 'logFile', '日志文件', { def: '', span: true, picker: 'file', ph: '留空写入本机数据目录下的 syslog.log' }) +
            checksField('行为', checkField(state, s, 'split', '按日期自动分割日志', { def: true }) + autoFieldInline(state, s), true) +
          '</div>';
      case 'smtp':
        return groupTitle('01', '监听', '仅本机验证，不做认证') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 25 }) +
            inputField(state, s, 'domain', '服务器域名', { def: 'netdeck.local' }) +
            bindField(state, s, { span: true }) +
          '</div>' +
          '<div class="divider"></div>' +
          groupTitle('02', '投递策略') +
          '<div class="form-grid">' +
            inputField(state, s, 'account', '默认收件账号', { def: 'alert@netdeck.local' }) +
            inputField(state, s, 'maxSizeMb', '单封邮件上限', { kind: 'num', def: 10, suffix: 'MB' }) +
            autoField(state, s) +
          '</div>' +
          '<div class="help-text" style="margin-top:10px">SMTP 服务不做认证，仅监听本机用于验证设备告警链路，收到的邮件写入本机数据目录。</div>';
      default:
        return groupTitle('01', '监听') +
          '<div class="form-grid">' +
            inputField(state, s, 'port', '监听端口', { kind: 'num', def: 9000 }) +
            bindField(state, s) +
            autoField(state, s) +
          '</div>';
    }
  }
  function autoFieldInline(state, s) {
    return checkField(state, s, 'auto', '开机自动运行', { def: !!s.auto });
  }

  function sourceFamily(ip) {
    const text = String(ip == null ? '' : ip).trim().replace(/^\[|\]$/g, '').split('%')[0];
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return 4;
    return text.indexOf(':') >= 0 ? 6 : 0;
  }
  function sourceChoices(state) {
    const out = [];
    const seen = new Set();
    const add = (ip, family, adapter, row) => {
      const value = String(ip == null ? '' : ip).trim();
      if (!value || value === '—' || seen.has(value.toLowerCase())) return;
      const kind = family || sourceFamily(value);
      if (!kind) return;
      seen.add(value.toLowerCase());
      out.push({
        ip: value,
        family: kind,
        adapter: (adapter && (adapter.short || adapter.name)) || '本机接口',
        kind: (row && row.kind) || '',
        scope: (row && row.scope) || '',
        primary: Boolean(row && row.primary)
      });
    };
    (Array.isArray(state.adapters) ? state.adapters : []).forEach(adapter => {
      (Array.isArray(adapter.ipv4) ? adapter.ipv4 : []).forEach(row => add(row.ip, 4, adapter, row));
      (Array.isArray(adapter.ipv6List) ? adapter.ipv6List : []).forEach(row => add(row.ip, 6, adapter, row));
      add(adapter.ip, sourceFamily(adapter.ip), adapter, { primary: true });
      add(adapter.ipv6, 6, adapter, {});
    });
    return out;
  }
  function sourceOption(role, ip, title, sub, selected) {
    return '<button type="button" class="source-option' + (selected ? ' selected' : '') + '" role="option" aria-selected="' + (selected ? 'true' : 'false') + '"' +
      ' data-action="source-pick" data-source-for="' + esc(role) + '" data-value="' + esc(ip) + '">' +
      '<span class="source-option-main"><span class="source-option-ip">' + esc(title) + '</span>' +
      (sub ? '<span class="source-option-sub">' + esc(sub) + '</span>' : '') + '</span>' +
      '<span class="source-option-check">' + icon('check') + '</span></button>';
  }
  function sourceEmpty(family, stack, hasAny) {
    const label = family === 6 ? 'IPv6' : 'IPv4';
    if (stack === 'v4' && family === 6) {
      return '<div class="source-empty">当前协议栈仅 IPv4，未列出本机 IPv6 地址。' +
        '<button type="button" class="source-link" data-action="enable-dual-stack">启用双栈</button></div>';
    }
    if (stack === 'v6' && family === 4) {
      return '<div class="source-empty">当前协议栈仅 IPv6，未列出本机 IPv4 地址。' +
        '<button type="button" class="source-link" data-action="enable-dual-stack">启用双栈</button></div>';
    }
    if (!hasAny) return '<div class="source-empty">本机未检测到 ' + label + ' 地址</div>';
    return '';
  }
  function sourceField(state, role, value) {
    const current = String(value || '').trim();
    const choices = sourceChoices(state);
    const stack = String((state.settings && state.settings.ipStack) || 'v4');
    const groups = [4, 6].map(family => {
      const rows = choices.filter(item => item.family === family);
      const label = family === 6 ? 'IPv6' : 'IPv4';
      let body = rows.map(item => {
        const meta = [item.adapter, item.kind];
        if (item.primary) meta.push('首选');
        if (item.scope && item.scope !== '全局') meta.push(item.scope);
        return sourceOption(role, item.ip, item.ip, meta.filter(Boolean).join(' · '), current === item.ip);
      }).join('');
      if (!body) body = sourceEmpty(family, stack, rows.length > 0);
      return '<div class="source-group">' + label + '<span>' + rows.length + '</span></div>' + body;
    }).join('');
    return '<div class="source-wrap" data-source-wrap="' + esc(role) + '">' +
      '<input class="input mono" data-role="' + esc(role) + '" value="' + esc(current) + '" placeholder="留空使用系统默认路由" autocomplete="off" spellcheck="false">' +
      '<button type="button" class="source-caret" data-action="source-menu" data-for="' + esc(role) + '" aria-label="选择本机地址" aria-haspopup="listbox" aria-expanded="false">' + icon('chevrons') + '</button>' +
      '<div class="source-menu" data-source-menu="' + esc(role) + '" role="listbox" hidden>' +
        sourceOption(role, '', '系统默认路由', '不指定源地址，由路由表选择出口', !current) +
        groups +
        '<div class="source-foot">也可以直接输入地址；链路本地 IPv6 会带 %接口 后缀。</div>' +
      '</div></div>';
  }

  /* 单次 Ping 的汇总口径与批量一致：后端直接给 stats；旧快照或演示模式
     则从逐条回显现算，保证界面不会被两种数据来源撕裂。 */
  function pingAggregate(rows, stats) {
    if (stats && typeof stats === 'object' && Number.isFinite(Number(stats.sent)) && Number(stats.sent) > 0) {
      return Object.assign({}, stats, { sent: Number(stats.sent), received: Number(stats.received) || 0, failed: Number(stats.failed) || 0 });
    }
    const out = {
      sent: 0, received: 0, failed: 0, loss: 0,
      consecutiveFails: 0, maxConsecutiveFails: 0, maxFailureMs: 0, failSince: 0,
      lastStatus: '—', address: '', lastOkAt: 0, lastFailAt: 0
    };
    rows.forEach(row => {
      const at = Number(row.at) || 0;
      out.sent += 1;
      if (row.address) out.address = row.address;
      if (row.ok) {
        out.received += 1;
        out.consecutiveFails = 0;
        out.lastOkAt = at || out.lastOkAt;
        if (out.failSince) {
          out.maxFailureMs = Math.max(out.maxFailureMs, at - out.failSince);
          out.failSince = 0;
        }
        out.lastStatus = '成功';
      } else {
        out.failed += 1;
        out.consecutiveFails += 1;
        out.maxConsecutiveFails = Math.max(out.maxConsecutiveFails, out.consecutiveFails);
        if (!out.failSince) out.failSince = at;
        out.maxFailureMs = Math.max(out.maxFailureMs, at - out.failSince);
        out.lastFailAt = at || out.lastFailAt;
        out.lastStatus = row.statusText || (row.ok === false ? '无响应' : '—');
      }
    });
    out.loss = out.sent ? Math.round(out.failed / out.sent * 1000) / 10 : 0;
    return out;
  }

  function pingStatRow(stats) {
    if (!stats || !stats.sent) {
      return '<tr><td colspan="11">' + empty('crosshair', '尚未发起探测', '填写目标地址后点击“发起探测”；支持 IPv4、IPv6 与主机名。') + '</td></tr>';
    }
    const status = String(stats.lastStatus || '—');
    const tone = /成功/.test(status) ? 'ok' : (status === '—' ? 'plain' : 'warn');
    return '<tr>' +
      '<td class="primary-cell mono">' + esc(stats.address || '—') + '</td>' +
      '<td class="right" style="color:var(--green)">' + esc(stats.received) + '</td>' +
      '<td class="right" style="color:' + (stats.failed ? 'var(--red)' : 'var(--text-2)') + '">' + esc(stats.failed) + '</td>' +
      '<td class="right">' + esc(stats.consecutiveFails) + '</td>' +
      '<td class="right">' + esc(stats.maxConsecutiveFails) + '</td>' +
      '<td class="right">' + shortDuration(stats.maxFailureMs) + '</td>' +
      '<td class="right" style="color:' + (stats.loss > 0 ? 'var(--amber)' : 'var(--text-2)') + '">' + esc(stats.loss) + '%</td>' +
      '<td class="right">' + esc(stats.sent) + '</td>' +
      '<td><span class="badge ' + tone + '"><span class="dot"></span>' + esc(status) + '</span></td>' +
      '<td class="right muted">' + shortClock(stats.lastOkAt) + '</td>' +
      '<td class="right muted">' + shortClock(stats.lastFailAt) + '</td>' +
    '</tr>';
  }

  /* ---------------- 探测结果分页（Ping / 批量 Ping / TCPing 共用） ---------------- */
  const PROBE_PAGE_SIZES = [10, 20, 50, 100, 200];

  function probePageSize(state) {
    return Pages._probePageSize(state.settings && state.settings.probePageSize);
  }

  /* 页码只存在内存里，且每次渲染都按当前总数收敛：清空结果或把每页条数
     调大之后，若仍停在第 3 页，表格会呈现成一片没有解释的空白。 */
  function probeWindow(state, key, total) {
    const size = probePageSize(state);
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(pages, Math.max(1, Number(state.probePage && state.probePage[key]) || 1));
    return { size, pages, page, from: total ? (page - 1) * size : 0, to: Math.min(total, page * size) };
  }

  function probePager(state, key, total) {
    const w = probeWindow(state, key, total);
    const options = PROBE_PAGE_SIZES.map(n =>
      '<option value="' + n + '"' + (n === w.size ? ' selected' : '') + '>' + n + '</option>').join('');
    return '<div class="pager" data-pager="' + key + '">' +
      '<span class="pager-info">第 <strong>' + w.page + '</strong> / ' + w.pages + ' 页 · 共 ' + total + ' 条' +
        (w.pages > 1 ? ' · 本页 ' + (w.from + 1) + '–' + w.to : '') + '</span>' +
      '<div class="pager-actions">' +
        '<button type="button" class="btn sm" data-action="probe-page" data-key="' + key + '" data-page="prev"' + (w.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<button type="button" class="btn sm" data-action="probe-page" data-key="' + key + '" data-page="next"' + (w.page >= w.pages ? ' disabled' : '') + '>下一页</button>' +
        '<label class="pager-size">每页<select class="select sm" data-role="probe-page-size">' + options + '</select>条</label>' +
      '</div></div>';
  }

  /* 同一个目标只留一条，取数组里最后一次回显（引擎按时间顺序追加）；
     行序按目标首次出现固定，探测进行中翻页不会跳行。 */
  function probeLatestByTarget(rows, keyOf) {
    const order = [];
    const map = Object.create(null);
    (Array.isArray(rows) ? rows : []).forEach((row, i) => {
      const key = keyOf(row, i);
      let slot = map[key];
      if (!slot) { slot = map[key] = { key: key, row: row, count: 0 }; order.push(key); }
      slot.row = row;
      slot.count += 1;
    });
    return order.map(k => map[k]);
  }

  function probeTargetKey(target, port) {
    const t = String(target == null ? '' : target).trim() || '—';
    return port == null || port === '' ? t : t + ':' + port;
  }

  function pingTargets(rows) {
    return probeLatestByTarget(rows, r => probeTargetKey(r.target || r.address, ''));
  }

  /* TCPing 引擎只保留最近 1000 行回显（Ping 保留全部），长时间“不限次数”
     探测若按数组长度显示，次数会永久停在保留上限；单目标时改用引擎统计的
     总探测数，数字与上方统计卡同源，翻页也就不会看到两个口径。 */
  function probeEchoTotal(hosts, rows, stats) {
    const total = Math.max(Number(stats && stats.sent) || 0, rows.length);
    if (hosts.length === 1) hosts[0].count = total;
    return total;
  }

  function tcpingTargets(rows) {
    return probeLatestByTarget(rows, r => probeTargetKey(r.target, r.port));
  }

  /* 翻页按钮在 app.js 里要把页码夹到合法区间，那里拿不到折叠后的行数。 */
  Pages._probeTotal = function (state, key) {
    if (key === 'batchping') {
      const rows = state.batchPing && Array.isArray(state.batchPing.rows) ? state.batchPing.rows : [];
      return rows.length;
    }
    if (key === 'tcping') return tcpingTargets(state.tcpingResults).length;
    return pingTargets(state.pingResults).length;
  };
  Pages._probePageSize = function (value) {
    const n = Number(value);
    return PROBE_PAGE_SIZES.indexOf(n) >= 0 ? n : 10;
  };

  function pingConfig(state) {
    const rows = Array.isArray(state.pingResults) ? state.pingResults : [];
    const okRows = rows.filter(r => r.ok);
    const stats = pingAggregate(rows, state.pingStats);
    const times = okRows.map(r => Number(r.time)).filter(n => Number.isFinite(n));
    const min = times.length ? Math.min.apply(null, times) : null;
    const max = times.length ? Math.max.apply(null, times) : null;
    const avg = times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
    return '<div class="form-grid">' +
        '<div class="field"><label class="label">目标地址</label><input class="input mono" data-role="ping-target" value="' + esc(state.pingTarget || '') + '" placeholder="IPv4 / IPv6 地址或主机名"></div>' +
        '<div class="field"><label class="label">源地址 <span class="muted">可选</span></label>' + sourceField(state, 'ping-source', state.pingSource) + '<div class="help-text">IPv4 或 IPv6 本机地址；指定后按源地址族解析主机名。</div></div>' +
        '<div class="field"><label class="label">探测次数</label><input class="input mono" data-role="ping-count" value="' + esc(state.pingCount) + '"' + (state.pingUnlimited ? ' disabled' : '') + '><label class="checkbox tight" style="margin-top:7px"><input type="checkbox" data-role="ping-unlimited"' + (state.pingUnlimited ? ' checked' : '') + (state.pinging ? ' disabled' : '') + '>无限制（直到手动停止）</label><div class="help-text">勾选后不计次数持续探测，需要手动点击“停止探测”。</div></div>' +
        '<div class="field"><label class="label">报文大小</label><div class="input-suffix"><input class="input mono" data-role="ping-size" value="' + esc(state.pingSize) + '"><span class="suffix">Bytes</span></div></div>' +
        '<div class="field"><label class="label">超时时间</label><div class="input-suffix"><input class="input mono" data-role="ping-timeout" value="' + esc(state.pingTimeout) + '"><span class="suffix">ms</span></div></div>' +
        '<div class="field"><label class="label">发包间隔</label><div class="input-suffix"><input class="input mono" data-role="ping-interval" value="' + esc(state.pingInterval) + '"><span class="suffix">ms</span></div></div>' +
        '<div class="field"><label class="label">数据来源</label><div class="input static">' + (state.real ? 'IcmpSendEcho / Ping6 · 指定源地址时走系统 ping' : '浏览器演示') + '</div></div>' +
      '</div>' +
      '<div class="btn-group" style="margin-top:14px">' +
        (state.pinging
          ? '<button class="btn danger" data-action="stop-ping"' + (state.pingStopping ? ' disabled' : '') + '>' + icon('stop') + (state.pingStopping ? '正在停止…' : '停止探测') + '</button>'
          : '<button class="btn primary" data-action="start-ping">' + icon('play') + '发起探测</button>') +
        '<button class="btn" data-action="clear-ping"' + (state.pinging ? ' disabled' : '') + '>' + icon('trash') + '清空结果</button>' +
        '<span class="ping-live' + (state.pinging ? ' on' : '') + '"><span class="dot"></span>' + (state.pinging ? (state.pingStopping ? '正在停止' : '逐条返回中') : '按需探测') + '</span>' +
        '<span class="help-text" style="margin-left:auto">目标 ' + esc(state.pingTarget || '—') + (state.pingSource ? ' · 源 ' + esc(state.pingSource) : '') + (state.pingUnlimited ? ' · 不限次数' : '') + ' · ' + rows.length + ' 条记录</span></div>' +
      '<div class="table-wrap" style="margin-top:13px;border:1px solid var(--line);border-radius:10px">' +
        '<table class="data compact"><thead><tr>' +
          '<th>响应IP地址</th><th class="right">成功次数</th><th class="right">失败次数</th>' +
          '<th class="right">连续失败次数</th><th class="right">最大连续失败次数</th><th class="right">最大连续失败时间</th>' +
          '<th class="right">失败率</th><th class="right">总计发送ping数</th><th>最后ping状态</th>' +
          '<th class="right">最后成功时间</th><th class="right">最后失败时间</th>' +
        '</tr></thead><tbody>' + pingStatRow(stats) + '</tbody></table>' +
      '</div>' +
      (rows.length ? (function () {
        const hosts = pingTargets(rows);
        const w = probeWindow(state, 'ping', hosts.length);
        const echoTotal = probeEchoTotal(hosts, rows, stats);
        const body = hosts.slice(w.from, w.to).map((slot, i) => {
          const r = slot.row;
          return '<tr><td class="muted">' + (w.from + i + 1) + '</td>' +
            '<td class="primary-cell mono">' + esc(r.target || r.address || '—') + '</td>' +
            '<td class="mono">' + esc(r.address || '—') + '</td>' +
            '<td class="muted">' + shortClock(r.at) + '</td>' +
            '<td class="right">' + esc(r.size == null ? '—' : r.size) + '</td>' +
            '<td class="right" style="color:var(--accent)">' + (r.ok ? esc(r.time) + ' ms' : '—') + '</td>' +
            '<td class="right">' + (r.ttl == null ? '—' : esc(r.ttl)) + '</td>' +
            '<td>' + (r.ok ? '<span class="badge ok"><span class="dot"></span>可达</span>' : '<span class="badge warn" title="' + esc(r.statusText || ('IP_STATUS ' + r.status)) + '"><span class="dot"></span>' + esc(r.statusText || ICMP_STATUS[Number(r.status)] || (r.status == null ? '无响应' : '状态 ' + r.status)) + '</span>') + '</td>' +
            '<td class="right">' + slot.count + '</td></tr>';
        }).join('');
        return '<div class="card-sub" style="margin-top:15px">按目标汇总 · ' + hosts.length + ' 个目标 · 只显示最新一次回显（共 ' + echoTotal + ' 次回显，统计按全部回显计算）</div>' +
          '<div class="table-wrap" style="margin-top:8px;border:1px solid var(--line);border-radius:10px">' +
          '<table class="data compact ping-result-row" id="ping-table"><thead><tr><th>#</th><th>目标</th><th>响应 IP</th><th>最新时间</th><th class="right">字节</th><th class="right">耗时</th><th class="right">TTL</th><th>结果</th><th class="right">回显次数</th></tr></thead><tbody>' +
          body + '</tbody></table></div>' + probePager(state, 'ping', hosts.length);
      })() : '') +
      (rows.length ? '<div class="form-grid g3" style="margin-top:13px">' +
        '<div class="mini-note">' + icon('check') + '<span>发送 <strong>' + stats.sent + '</strong> · 接收 <strong>' + stats.received + '</strong> · 丢包 <strong>' + stats.loss + '%</strong></span></div>' +
        '<div class="mini-note">' + icon('clock') + '<span>最小 <strong>' + (min == null ? '—' : min.toFixed(1) + ' ms') + '</strong> · 平均 <strong>' + (avg == null ? '—' : avg.toFixed(1) + ' ms') + '</strong> · 最大 <strong>' + (max == null ? '—' : max.toFixed(1) + ' ms') + '</strong></span></div>' +
        '<div class="mini-note">' + icon('info') + '<span>最后 TTL <strong>' + (okRows.length && okRows[okRows.length - 1].ttl != null ? esc(okRows[okRows.length - 1].ttl) : '—') + '</strong> · ' + (state.real ? '引擎直连' : '演示结果') + '</span></div>' +
      '</div>' : '');
  }

  /* ---------------- TCPing（端口握手探测） ---------------- */
  const TCPING_PORTS = [[22, 'SSH'], [23, 'Telnet'], [80, 'HTTP'], [443, 'HTTPS'], [445, 'SMB'], [1433, 'MSSQL'], [3306, 'MySQL'], [3389, 'RDP']];

  function tcpingMs(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(2) + ' ms' : '—';
  }

  /* 引擎直接给累计统计；演示模式或旧快照则从逐条回显现算，口径与 Ping 页一致。 */
  function tcpingAggregate(rows, stats) {
    const base = pingAggregate(rows, stats);
    if (base.min != null || base.max != null || base.avg != null) return base;
    const times = rows.filter(r => r.ok).map(r => Number(r.timeMs)).filter(n => Number.isFinite(n));
    base.min = times.length ? Math.min.apply(null, times) : null;
    base.max = times.length ? Math.max.apply(null, times) : null;
    base.avg = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length * 100) / 100 : null;
    return base;
  }

  function tcpingStatRow(stats, port) {
    if (!stats || !stats.sent) {
      return '<tr><td colspan="12">' + empty('ports', '尚未发起探测', '填写目标地址与端口后点击“发起探测”；只完成 TCP 握手，不发送任何应用层数据。') + '</td></tr>';
    }
    const status = String(stats.lastStatus || '—');
    const tone = /成功/.test(status) ? 'ok' : (status === '—' ? 'plain' : 'warn');
    return '<tr>' +
      '<td class="primary-cell mono">' + esc(stats.address || '—') + '</td>' +
      '<td class="mono">' + esc(port || '—') + '</td>' +
      '<td class="right" style="color:var(--green)">' + esc(stats.received) + '</td>' +
      '<td class="right" style="color:' + (stats.failed ? 'var(--red)' : 'var(--text-2)') + '">' + esc(stats.failed) + '</td>' +
      '<td class="right">' + esc(stats.consecutiveFails) + '</td>' +
      '<td class="right">' + esc(stats.maxConsecutiveFails) + '</td>' +
      '<td class="right">' + shortDuration(stats.maxFailureMs) + '</td>' +
      '<td class="right" style="color:' + (stats.loss > 0 ? 'var(--amber)' : 'var(--text-2)') + '">' + esc(stats.loss) + '%</td>' +
      '<td class="right">' + esc(stats.sent) + '</td>' +
      '<td><span class="badge ' + tone + '"><span class="dot"></span>' + esc(status) + '</span></td>' +
      '<td class="right muted">' + shortClock(stats.lastOkAt) + '</td>' +
      '<td class="right muted">' + shortClock(stats.lastFailAt) + '</td>' +
    '</tr>';
  }

  function tcpingConfig(state) {
    const rows = Array.isArray(state.tcpingResults) ? state.tcpingResults : [];
    const stats = tcpingAggregate(rows, state.tcpingStats);
    const port = String(state.tcpingPort || '').trim();
    const running = !!state.tcpinging;
    const targetList = String(state.tcpingTarget || '').split(/[\s,;]+/).filter(Boolean);
    const endpoint = (targetList.length > 1 ? targetList.length + ' 个目标' : bracketHost(state.tcpingTarget || '—')) + (port ? ':' + port : '');
    return '<div class="form-grid">' +
        '<div class="field"><label class="label">目标地址</label>' +
          '<input class="input mono" data-role="tcping-target" value="' + esc(state.tcpingTarget || '') + '" placeholder="IPv4 / IPv6 地址或域名，多个用逗号分隔">' +
          '<div class="help-text">支持多个目标，用逗号分隔，按顺序逐个探测。</div></div>' +
        '<div class="field"><label class="label">目标端口</label><div class="input-suffix"><input class="input mono" data-role="tcping-port" value="' + esc(port) + '" placeholder="1-65535"><span class="suffix">TCP</span></div>' +
          '<div class="row wrap" style="gap:5px;margin-top:7px">' + TCPING_PORTS.map(item =>
            '<button type="button" class="chip' + (port === String(item[0]) ? ' active' : '') + '" data-action="tcping-port-pick" data-port="' + item[0] + '" title="' + esc(item[1]) + '">' + item[0] + '</button>').join('') + '</div>' +
          '<div class="help-text">常用端口：' + TCPING_PORTS.map(item => item[0] + ' ' + item[1]).join(' · ') + '</div></div>' +
        '<div class="field"><label class="label">源地址 <span class="muted">可选</span></label>' + sourceField(state, 'tcping-source', state.tcpingSource) + '<div class="help-text">指定本机 IPv4/IPv6 地址作为出口；域名按源地址族解析。</div></div>' +
        '<div class="field"><label class="label">探测次数</label><input class="input mono" data-role="tcping-count" value="' + esc(state.tcpingCount) + '"' + (state.tcpingUnlimited ? ' disabled' : '') + '><label class="checkbox tight" style="margin-top:7px"><input type="checkbox" data-role="tcping-unlimited"' + (state.tcpingUnlimited ? ' checked' : '') + (running ? ' disabled' : '') + '>无限制（直到手动停止）</label><div class="help-text">勾选后持续探测端口，需要手动点击“停止探测”。</div></div>' +
        '<div class="field"><label class="label">超时时间</label><div class="input-suffix"><input class="input mono" data-role="tcping-timeout" value="' + esc(state.tcpingTimeout) + '"><span class="suffix">ms</span></div><div class="help-text">等待握手完成的时间，超时按失败计入。</div></div>' +
        '<div class="field"><label class="label">发包间隔</label><div class="input-suffix"><input class="input mono" data-role="tcping-interval" value="' + esc(state.tcpingInterval) + '"><span class="suffix">ms</span></div></div>' +
        '<div class="field"><label class="label">数据来源</label><div class="input static">' + (state.real ? '本机 TCP 握手（SYN → SYN/ACK）' : '浏览器演示') + '</div></div>' +
      '</div>' +
      '<div class="btn-group" style="margin-top:14px">' +
        (running
          ? '<button class="btn danger" data-action="stop-tcping"' + (state.tcpingStopping ? ' disabled' : '') + '>' + icon('stop') + (state.tcpingStopping ? '正在停止…' : '停止探测') + '</button>'
          : '<button class="btn primary" data-action="start-tcping">' + icon('play') + '发起探测</button>') +
        '<button class="btn" data-action="clear-tcping"' + (running ? ' disabled' : '') + '>' + icon('trash') + '清空结果</button>' +
        '<span class="ping-live' + (running ? ' on' : '') + '"><span class="dot"></span>' + (running ? (state.tcpingStopping ? '正在停止' : '逐条返回中') : '按需探测') + '</span>' +
        '<span class="help-text" style="margin-left:auto">目标 ' + esc(endpoint) + (state.tcpingSource ? ' · 源 ' + esc(state.tcpingSource) : '') + (state.tcpingUnlimited ? ' · 不限次数' : '') + ' · ' + rows.length + ' 条记录</span></div>' +
      '<div class="table-wrap" style="margin-top:13px;border:1px solid var(--line);border-radius:10px">' +
        '<table class="data compact" id="tcping-summary"><thead><tr>' +
          '<th>解析IP地址</th><th>端口</th><th class="right">成功次数</th><th class="right">失败次数</th>' +
          '<th class="right">连续失败次数</th><th class="right">最大连续失败次数</th><th class="right">最大连续失败时间</th>' +
          '<th class="right">失败率</th><th class="right">总计探测数</th><th>最后状态</th>' +
          '<th class="right">最后成功时间</th><th class="right">最后失败时间</th>' +
        '</tr></thead><tbody>' + tcpingStatRow(stats, port) + '</tbody></table>' +
      '</div>' +
      (rows.length ? (function () {
        const hosts = tcpingTargets(rows);
        const w = probeWindow(state, 'tcping', hosts.length);
        const echoTotal = probeEchoTotal(hosts, rows, stats);
        const body = hosts.slice(w.from, w.to).map((slot, i) => {
          const r = slot.row;
          return '<tr><td class="muted">' + (w.from + i + 1) + '</td>' +
            '<td class="primary-cell mono">' + esc(r.target || '—') + '</td>' +
            '<td class="right mono">' + esc(r.port == null ? '—' : r.port) + '</td>' +
            '<td class="mono">' + esc(r.address || '—') + '</td>' +
            '<td class="muted">' + shortClock(r.at) + '</td>' +
            '<td class="right" style="color:var(--accent)">' + (r.ok ? tcpingMs(r.timeMs) : '—') + '</td>' +
            '<td>' + (r.ok ? '<span class="badge ok"><span class="dot"></span>端口开放</span>' : '<span class="badge warn" title="' + esc(r.statusText || '') + '"><span class="dot"></span>' + esc(r.statusText || '探测失败') + '</span>') + '</td>' +
            '<td class="right">' + slot.count + '</td></tr>';
        }).join('');
        return '<div class="card-sub" style="margin-top:15px">按目标汇总 · ' + hosts.length + ' 个端点 · 只显示最新一次握手（共 ' + echoTotal + ' 次探测，统计按全部探测计算）</div>' +
          '<div class="table-wrap" style="margin-top:8px;border:1px solid var(--line);border-radius:10px">' +
          '<table class="data compact" id="tcping-table"><thead><tr><th>#</th><th>目标</th><th class="right">端口</th><th>解析 IP</th><th>最新时间</th><th class="right">握手时延</th><th>结果</th><th class="right">探测次数</th></tr></thead><tbody>' +
          body + '</tbody></table></div>' + probePager(state, 'tcping', hosts.length);
      })() : '') +
      (rows.length ? '<div class="form-grid g3" style="margin-top:13px">' +
        '<div class="mini-note">' + icon('check') + '<span>探测 <strong>' + stats.sent + '</strong> · 成功 <strong>' + stats.received + '</strong> · 失败率 <strong>' + stats.loss + '%</strong></span></div>' +
        '<div class="mini-note">' + icon('clock') + '<span>最小 <strong>' + tcpingMs(stats.min) + '</strong> · 平均 <strong>' + tcpingMs(stats.avg) + '</strong> · 最大 <strong>' + tcpingMs(stats.max) + '</strong></span></div>' +
        '<div class="mini-note">' + icon('info') + '<span>解析地址 <strong>' + esc(stats.address || '—') + '</strong> · ' + (state.real ? '握手即断开，不发数据' : '演示结果') + '</span></div>' +
      '</div>' : '');
  }

  function serviceConfig(s, state) {
    if (!s) return '';
    FIELD_ISSUES = {};
    serviceIssues(state, s).forEach(issue => {
      if (!FIELD_ISSUES[issue.field]) FIELD_ISSUES[issue.field] = issue;
    });
    if (s.id === 'ping') return pingConfig(state);
    if (s.id === 'tcping') return tcpingConfig(state);
    if (s.id === 'batchping') return batchPingConfig(s, state);
    if (s.role === 'client') return clientConfig(state, s);
    if (s.role === 'server' || s.config) {
      const body = serverConfig(state, s);
      const moved = s.status === 'running' && s.port && s.requestedPort &&
        String(s.port) !== String(s.requestedPort) && String(s.requestedPort) !== '0';
      return (moved
        ? '<div class="mini-note port-note">' + icon('alert') + '<span>配置端口 ' + esc(s.requestedPort) + ' 已被占用或是 Windows 保留端口，本次实际监听 <strong>' + esc(s.port) + '</strong>。停止后修改端口即可固定。</span></div>'
        : '') + body;
    }
    return serverConfig(state, s);
  }

  /* ---------------- 配置面板拆分：摘要 + 「配置」弹窗 ----------------
     首组字段与运行操作留在页面上，其余分组收进弹窗，避免右侧一列被十几组
     字段拉长。构建函数把始终可见的运行块包在 data-svc-ops 里并放在末尾。 */
  const SVC_OPS_MARK = '<div data-svc-ops="1">';
  const SVC_TITLE_MARK = '<div class="fieldset-title"';

  function fieldsetTitleAt(html, n) {
    let at = -1;
    for (let i = 0; i < n; i++) {
      at = html.indexOf(SVC_TITLE_MARK, at + 1);
      if (at < 0) return -1;
    }
    return at;
  }

  function fieldsetTitles(html) {
    const out = [];
    const re = /<div class="fieldset-title"[^>]*>(?:<span class="num-tag">(\d+)<\/span>)?([^<]*)/g;
    let m;
    while ((m = re.exec(html))) {
      const text = String(m[2] || '').trim();
      if (text) out.push((m[1] ? m[1] + ' ' : '') + text);
    }
    return out;
  }

  function serviceSplit(s, state) {
    const html = serviceConfig(s, state);
    let rest = html;
    let ops = '';
    const at = rest.indexOf(SVC_OPS_MARK);
    if (at >= 0) {
      const close = rest.lastIndexOf('</div>');
      ops = close > at ? rest.slice(at + SVC_OPS_MARK.length, close) : rest.slice(at + SVC_OPS_MARK.length);
      rest = close > at ? rest.slice(0, at) + rest.slice(close + 6) : rest.slice(0, at);
    }
    const first = fieldsetTitleAt(rest, 1);
    const second = fieldsetTitleAt(rest, 2);
    if (second < 0) return { core: rest + ops, more: '', groups: [] };
    const divider = rest.lastIndexOf('<div class="divider"></div>', second);
    const cut = divider > first ? divider : second;
    let more = rest.slice(cut);
    /* 切口上的分隔线属于面板侧的收尾，弹窗顶部再画一条就是多余的横线。 */
    if (more.indexOf('<div class="divider"></div>') === 0) more = more.slice('<div class="divider"></div>'.length);
    return { core: rest.slice(0, cut) + ops, more: more, groups: fieldsetTitles(more) };
  }

  const SUMMARY_OPTION = {
    echo: { none: '关闭', raw: '原样回显', hex: '十六进制回显' },
    protocol: { UDP: 'UDP（RFC 3164）', TCP: 'TCP（RFC 5424）' },
    filterMode: { off: '不启用', black: '黑名单', white: '白名单' },
    dirDownload: { all: '不限制', none: '禁止所有目录', leaf: '仅无子目录' },
    deleteMode: { trash: '移入回收目录', hard: '真实删除' },
    payloadMode: { TEXT: 'TEXT / ASCII', HEX: 'HEX 十六进制' },
    direction: { download: '下载（RRQ）', upload: '上传（WRQ）' },
    blockSize: { 512: '512 Bytes', 1024: '1024 Bytes', 1468: '1468 Bytes' }
  };

  /* 摘要只列被收进弹窗的关键项，页面上已能直接改的首组字段不再重复。 */
  const SUMMARY_ROWS = {
    tcp: [['encoding', '日志编码', 'text', 'UTF-8'], ['echo', '回显收到的数据', 'bool', true], ['logPayload', '记录收发内容', 'bool', true], ['auto', '应用启动时自动运行', 'bool']],
    udp: [['echo', '回显模式', 'text', 'raw'], ['encoding', '日志编码', 'text', 'UTF-8'], ['logPayload', '记录报文内容', 'bool', true], ['logHex', '十六进制日志', 'bool', true], ['auto', '应用启动时自动运行', 'bool']],
    telnet: [['greeting', '欢迎语'], ['auto', '应用启动时自动运行', 'bool']],
    ftp: [['listing', '允许目录浏览', 'bool', true], ['anonymous', '匿名登录（只读）', 'bool'], ['perUserDir', '每账号独立目录', 'bool', true], ['allowWrite', '允许写入', 'bool', true], ['allowDelete', '允许删除重命名', 'bool', true], ['users', 'FTP 账号', 'users']],
    tftp: [['root', '默认目录'], ['readOnly', '只读模式', 'bool'], ['auto', '应用启动时自动运行', 'bool']],
    web: [['allowGuest', '访客访问', 'guest'], ['users', '共享账号', 'users'], ['allowWrite', '允许上传', 'bool', true], ['allowDelete', '允许删除', 'bool'], ['sessionMinutes', '会话时长', 'text', 30, '分钟'], ['title', '页面标题', 'text', 'NetDeck 文件共享'], ['filterMode', '地址过滤', 'text', 'off'], ['dirDownload', '目录打包下载', 'text', 'all'], ['deleteMode', '删除方式', 'text', 'trash'], ['tls', 'HTTPS 加密', 'bool']],
    syslog: [['logFile', '日志文件'], ['split', '按日期分割日志', 'bool', true], ['auto', '应用启动时自动运行', 'bool']],
    smtp: [['account', '默认收件账号'], ['maxSizeMb', '单封邮件上限', 'text', 10, 'MB'], ['auto', '应用启动时自动运行', 'bool']],
    'tcp-client': [['payloadMode', '内容编码', 'text', 'TEXT'], ['sendInterval', '定时发送间隔', 'text', 0, 'ms'], ['connectOnStart', '启动时立即连接', 'bool', true], ['autoReconnect', '断开后自动重连', 'bool', true], ['logPayload', '记录收发内容', 'bool', true]],
    'udp-client': [['payloadMode', '内容编码', 'text', 'TEXT'], ['sendInterval', '定时发送间隔', 'text', 0, 'ms'], ['broadcast', '允许广播', 'bool'], ['logPayload', '记录收发内容', 'bool', true], ['logHex', '十六进制日志', 'bool', true]],
    'smtp-client': [['from', '发件人', 'text', 'alert@netdeck.local'], ['to', '收件人', 'text', 'admin@netdeck.local'], ['sendInterval', '定时发送间隔', 'text', 0, 'ms'], ['logPayload', '记录 SMTP 对话', 'bool', true]],
    'tftp-client': [['remoteFile', '远端文件'], ['localFile', '本地文件'], ['blockSize', '块大小', 'text', 512], ['timeout', '单块超时', 'text', 3000, 'ms'], ['retries', '重试次数', 'text', 5, '次']],
    dhcp: [['dns', 'DNS 服务器'], ['router', '默认网关'], ['domain', '域名'], ['port', '服务端口', 'text', 67], ['pingBeforeAssign', '分配前冲突检测', 'bool', true], ['persistentLeases', '持久化租约', 'bool', true]]
  };

  function summaryValue(state, s, row) {
    const field = row[0];
    const kind = row[2];
    const def = row[3];
    if (kind === 'users') {
      const list = (s.id === 'ftp' ? ftpUsers(state, s) : shareUsers(state, s))
        .filter(u => String(u.name == null ? '' : u.name).trim());
      return list.length ? '<strong>' + list.length + '</strong> 个账号' : '<span class="muted">未创建</span>';
    }
    if (kind === 'guest') {
      if (!cfgBool(state, s, 'allowGuest', true)) return '<span class="muted">访客不可访问</span>';
      const g = shareGuestRights(state, s);
      const on = [['get', '读取'], ['put', '上传'], ['del', '删除']].filter(pair => g[pair[0]]).map(pair => pair[1]);
      return on.length ? '可' + on.join(' / ') : '<span class="muted">仅浏览</span>';
    }
    if (kind === 'bool') return cfgBool(state, s, field, def === true) ? '是' : '否';
    const raw = cfg(state, s, field, def == null ? '' : def);
    if (raw === '' || raw == null) return '<span class="muted">未设置</span>';
    const map = SUMMARY_OPTION[field];
    const shown = String(map && map[String(raw)] ? map[String(raw)] : raw);
    return esc(shown.length > 46 ? shown.slice(0, 46) + '…' : shown) + (row[4] ? ' ' + esc(row[4]) : '');
  }

  function serviceSummary(state, s, split) {
    const spec = SUMMARY_ROWS[s.id] || [];
    const dirty = dirtyCount(state, s);
    return '<div class="row-between xs" style="margin-bottom:8px">' +
        '<div class="fieldset-title" style="margin:0">' + icon('sliders') + '配置摘要</div>' +
        '<button class="btn primary sm" data-action="open-service-config" data-id="' + esc(s.id) + '">' + icon('settings') + '配置' +
          '<span data-role="svc-more-dirty">' + (dirty ? ' · ' + dirty + ' 项待保存' : '') + '</span></button>' +
      '</div>' +
      (spec.length
        ? '<div class="info-list' + (spec.length > 4 ? ' info-grid' : '') + '">' + spec.map(row =>
            '<div class="info-row"><span class="k">' + esc(row[1]) + '</span><span class="v sans">' + summaryValue(state, s, row) + '</span></div>').join('') + '</div>'
        : '') +
      '<div class="help-text" style="margin-top:9px">' +
        '弹窗内可修改：' + esc(split.groups.join(' · ') || '更多配置') + '。</div>';
  }

  /* 面板正文：拆分得出弹窗内容时才收起来，探测类面板保持整页内联。 */
  function servicePanel(state, s) {
    if (s.lanIM) {
      return '<div class="info-list">' +
        '<div class="info-row"><span class="k">发现端口</span><span class="v sans">UDP ' + esc(s.port) + '</span></div>' +
        '<div class="info-row"><span class="k">消息 / 文件</span><span class="v sans">TCP ' + (Number(s.port) + 1) + ' / ' + (Number(s.port) + 2) + '</span></div>' +
        '<div class="info-row"><span class="k">打开软件时</span><span class="v">' + (s.auto ? '自动启动' : '保持停止') + '</span></div>' +
        '</div><div class="mini-note" style="margin-top:12px">' + icon('message') + '<span>停止后会记住选择，下次打开软件不会自动恢复；手动启动会重新开启自动启动。</span></div>' +
        '<div class="card-actions-row"><button class="btn primary" data-action="open-lanim">' + icon('message') + '进入局域网通讯</button></div>';
    }
    const split = serviceSplit(s, state);
    return split.more
      ? split.core + '<div class="divider"></div><div data-role="svc-summary">' + serviceSummary(state, s, split) + '</div>'
      : serviceConfig(s, state);
  }

  Pages._serviceSplit = serviceSplit;
  Pages._serviceSummary = serviceSummary;
  Pages._servicePanel = servicePanel;

  /* ---------------- Batch ping (PingInfoView layout) ---------------- */
  const BATCH_STATE = {
    pending: ['等待', 'plain'],
    running: ['探测中', 'warn'],
    ok: ['正常', 'ok'],
    partial: ['部分丢包', 'warn'],
    fail: ['无响应', 'bad'],
    stopped: ['已停止', 'plain'],
    disabled: ['已禁用', 'plain']
  };

  function shortClock(ts) {
    const n = Number(ts) || 0;
    if (!n) return '—';
    const d = new Date(n);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function shortDuration(ms) {
    const n = Math.max(0, Number(ms) || 0);
    if (!n) return '—';
    if (n < 1000) return n + ' ms';
    if (n < 60000) return (n / 1000).toFixed(1) + ' s';
    const m = Math.floor(n / 60000);
    return m + ' m ' + Math.round((n % 60000) / 1000) + ' s';
  }

  function batchNumber(value) {
    return value == null || value === '' ? '—' : String(value);
  }

  Pages.batchRowHtml = function (row) {
    const r = row || {};
    const stateText = r.disabled ? BATCH_STATE.disabled : (BATCH_STATE[r.state] || BATCH_STATE.pending);
    const live = !r.disabled && (r.state === 'running' || r.state === 'pending');
    const lastStatus = r.disabled ? '已禁用' : (r.lastStatus || (r.state === 'pending' ? '等待' : r.state === 'running' ? '探测中' : '—'));
    const statusTone = r.disabled ? 'plain' : (/成功/.test(lastStatus) ? 'ok' : (lastStatus === '—' || lastStatus === '等待' || lastStatus === '探测中' ? 'plain' : 'warn'));
    const latency = r.lastTime == null ? '—' : esc(Number(r.lastTime).toFixed(1)) +
      ' / ' + (r.min == null ? '—' : esc(Number(r.min).toFixed(1))) +
      ' / ' + (r.max == null ? '—' : esc(Number(r.max).toFixed(1))) +
      ' / ' + (r.avg == null ? '—' : esc(Number(r.avg).toFixed(1)));
    return '<tr data-batch-idx="' + esc(r.idx) + '" class="' + (live ? 'batch-live' : '') + (r.state === 'fail' ? ' batch-fail' : '') + (r.disabled ? ' batch-disabled' : '') + '">' +
      '<td><button class="btn sm ghost batch-toggle" data-action="toggle-batch-target" data-host="' + esc(r.host || '') + '" data-disabled="' + (r.disabled ? '1' : '0') + '" title="' + (r.disabled ? '重新启用该目标' : '禁用后不再探测该目标，不影响其他目标') + '">' + (r.disabled ? '启用' : '禁用') + '</button></td>' +
      '<td class="primary-cell mono" title="' + esc(r.host || '') + '">' + esc(r.host || '—') + '<span class="badge ' + stateText[1] + '" style="margin-left:7px"><span class="dot"></span>' + stateText[0] + '</span></td>' +
      '<td class="mono" title="' + esc(r.address || '') + '">' + esc(r.address || '—') + '</td>' +
      '<td class="right" style="color:var(--green)">' + esc(batchNumber(r.received)) + '</td>' +
      '<td class="right" style="color:' + (r.failed ? 'var(--red)' : 'var(--text-2)') + '">' + esc(batchNumber(r.failed)) + '</td>' +
      '<td class="right">' + esc(batchNumber(r.consecutiveFails)) + '</td>' +
      '<td class="right">' + esc(batchNumber(r.maxConsecutiveFails)) + '</td>' +
      '<td class="right" title="最长连续失败 ' + esc(r.maxConsecutiveFails || 0) + ' 次">' + shortDuration(r.maxFailureMs) + '</td>' +
      '<td class="right" style="color:' + (r.loss > 0 ? 'var(--amber)' : 'var(--text-2)') + '">' + (r.sent ? esc(r.loss) + '%' : '—') + '</td>' +
      '<td class="right">' + esc(batchNumber(r.sent)) + '</td>' +
      '<td><span class="badge ' + statusTone + '"><span class="dot"></span>' + esc(lastStatus) + '</span></td>' +
      '<td class="right muted">' + shortClock(r.lastOkAt) + '</td>' +
      '<td class="right muted">' + shortClock(r.lastFailAt) + '</td>' +
      '<td class="right" style="color:var(--accent)">' + latency + '</td>' +
      '<td class="batch-error" title="' + esc(r.lastError || '') + '">' + esc(r.lastError || '') + '</td>' +
    '</tr>';
  };

  function batchPingConfig(s, state) {
    const batch = state.batchPing || {};
    const rows = Array.isArray(batch.rows) ? batch.rows : [];
    const total = Number(batch.total) || rows.length;
    const done = Number(batch.done) || 0;
    const sent = Number(batch.sent) || 0;
    const received = Number(batch.received) || 0;
    const okHosts = rows.filter(r => r.received > 0).length;
    const disabledCount = rows.filter(r => r.disabled).length;
    const running = !!batch.running;
    const stopping = running && !!batch.stopped;
    const unlimited = running && Number(batch.count) === 0;
    const progress = total ? Math.round(done / total * 100) : 0;
    const progressText = unlimited ? '持续探测' : progress + '%';
    const page = probeWindow(state, 'batchping', rows.length);
    return '<div class="form-grid">' +
        '<div class="field batch-targets-field"><label class="label">目标列表 <span class="muted">每行一个，支持 IPv4 段、CIDR 与 IPv6 地址</span></label>' +
          '<textarea class="input mono batch-targets" data-role="batch-targets" rows="4" placeholder="192.168.1.10&#10;192.168.1.20-40&#10;10.10.10.0/24&#10;gateway.lab.local">' + esc(state.batchTargets || '') + '</textarea>' +
          '<div class="row" style="gap:8px;margin-top:8px;align-items:center">' +
            '<button class="btn sm" type="button" data-action="batchping-import-csv">' + icon('upload') + '导入 CSV</button>' +
            '<input type="file" accept=".csv,text/csv,text/plain" data-role="batchping-csv-file" style="display:none">' +
          '</div>' +
          '<div class="help-text">支持 192.168.1.20-40、192.168.1.20-192.168.1.40、10.0.0.0/24 与主机名；单次最多 1024 个目标。可导入 CSV：每行一个目标，取第一列，自动跳过表头并去重。</div>' +
        '</div>' +
        '<div class="field"><label class="label">每台次数</label><input class="input mono" data-role="batch-count" value="' + esc(state.batchCount) + '"' + (state.batchUnlimited ? ' disabled' : '') + '><label class="checkbox tight" style="margin-top:7px"><input type="checkbox" data-role="batch-unlimited"' + (state.batchUnlimited ? ' checked' : '') + (running ? ' disabled' : '') + '>无限制（直到手动停止）</label><div class="help-text">勾选后每台目标持续探测，直到点击“停止批量探测”。</div></div>' +
        '<div class="field"><label class="label">报文大小</label><div class="input-suffix"><input class="input mono" data-role="batch-size" value="' + esc(state.batchSize) + '"><span class="suffix">Bytes</span></div></div>' +
        '<div class="field"><label class="label">超时时间</label><div class="input-suffix"><input class="input mono" data-role="batch-timeout" value="' + esc(state.batchTimeout) + '"><span class="suffix">ms</span></div></div>' +
        '<div class="field"><label class="label">发包间隔</label><div class="input-suffix"><input class="input mono" data-role="batch-interval" value="' + esc(state.batchInterval) + '"><span class="suffix">ms</span></div></div>' +
        '<div class="field"><label class="label">并发主机</label><input class="input mono" data-role="batch-workers" value="' + esc(state.batchWorkers) + '"></div>' +
        '<div class="field"><label class="label">源地址 <span class="muted">可选</span></label>' + sourceField(state, 'batch-source', state.batchSource) + '<div class="help-text">指定 IPv4/IPv6 本机地址；异族目标会标记为地址族不一致。</div></div>' +
        '<div class="field"><label class="label">数据来源</label><div class="input static">' + (state.real ? '系统 ping 进程' : '浏览器演示') + '</div></div>' +
      '</div>' +
      '<div class="btn-group" style="margin-top:14px">' +
        (running
          ? '<button class="btn danger" data-action="stop-batch-ping"' + (stopping ? ' disabled' : '') + '>' + icon('stop') + (stopping ? '正在停止…' : '停止批量探测') + '</button>'
          : '<button class="btn primary" data-action="start-batch-ping">' + icon('play') + '开始批量探测</button>') +
        '<button class="btn" data-action="clear-batch-ping"' + (running ? ' disabled' : '') + '>' + icon('trash') + '清空结果</button>' +
        '<button class="btn" data-action="fill-batch-subnet"' + (running ? ' disabled' : '') + '>' + icon('globe') + '填入本机网段</button>' +
        '<span class="ping-live' + (running ? ' on' : '') + '"><span class="dot"></span>' + (running ? (stopping ? '正在停止' : '并行探测中') : '按需探测') + '</span>' +
        '<span class="help-text" style="margin-left:auto" id="batch-head-note">' + total + ' 台目标' + (disabledCount ? ' · 已禁用 ' + disabledCount : '') + ' · 已完成 ' + done + (unlimited ? ' · 不限次数，持续探测中' : '') + '</span>' +
      '</div>' +
      (state.batchNotice ? '<div class="mini-note" style="margin-top:12px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') + '<span>' + esc(state.batchNotice) + '</span></div>' : '') +
      '<div class="batch-progress"><div class="batch-progress-bar' + (unlimited ? ' indeterminate' : '') + '" id="batch-progress-bar" style="width:' + progress + '%"></div></div>' +
      '<div class="form-grid g3" style="margin-top:12px">' +
        '<div class="mini-note">' + icon('crosshair') + '<span>目标 <strong id="batch-total">' + total + '</strong>' + (disabledCount ? ' · 已禁用 <strong id="batch-disabled-count">' + disabledCount + '</strong>' : '') + ' · 有响应 <strong id="batch-ok-hosts">' + okHosts + '</strong> · 进度 <strong id="batch-progress-text">' + progressText + '</strong></span></div>' +
        '<div class="mini-note">' + icon('traffic') + '<span>发送 <strong id="batch-sent">' + sent + '</strong> · 接收 <strong id="batch-received">' + received + '</strong> · 丢包 <strong id="batch-loss">' + (sent ? Math.round((sent - received) / sent * 1000) / 10 + '%' : '—') + '</strong></span></div>' +
        '<div class="mini-note">' + icon('clock') + '<span id="batch-time-note">' + (running ? '开始于 ' + shortClock(batch.startedAt) : batch.finishedAt ? '结束于 ' + shortClock(batch.finishedAt) : '尚未开始') + (batch.stopped ? ' · 已停止' : '') + '</span></div>' +
      '</div>' +
      '<div class="table-wrap batch-table" id="batch-table" style="margin-top:13px;border:1px solid var(--line);border-radius:10px">' +
        '<table class="data compact"><thead><tr>' +
          '<th style="width:5%" title="操作">操作</th><th style="width:11%" title="目标">目标</th><th style="width:10%" title="响应IP地址">响应IP地址</th><th class="right" style="width:5%" title="成功次数">成功次数</th><th class="right" style="width:5%" title="失败次数">失败次数</th>' +
          '<th class="right" style="width:6%" title="当前连续失败次数">连续失败次数</th><th class="right" style="width:6%" title="历史最大连续失败次数">最大连续失败次数</th>' +
          '<th class="right" style="width:7%" title="最长连续失败持续时间">最大连续失败时间</th><th class="right" style="width:5%" title="失败率">失败率</th>' +
          '<th class="right" style="width:6%" title="总计发送ping数">总计发送ping数</th><th style="width:7%" title="最后ping状态">最后ping状态</th><th class="right" style="width:7%" title="最后成功时间">最后成功时间</th><th class="right" style="width:7%" title="最后失败时间">最后失败时间</th>' +
          '<th class="right" style="width:7%" title="最近 / 最小 / 最大 / 平均">时延(ms)</th><th style="width:6%" title="说明">说明</th>' +
        '</tr></thead><tbody>' +
        (rows.length ? rows.slice(page.from, page.to).map(Pages.batchRowHtml).join('')
          : '<tr><td colspan="15">' + empty('crosshair', '尚未开始批量探测', '填写目标列表后开始；每台主机按设定次数逐次探测，结果实时更新。') + '</td></tr>') +
        '</tbody></table>' +
      '</div>' + (rows.length ? probePager(state, 'batchping', rows.length) : '');
  }
  Pages._batchHelpers = { shortClock, shortDuration };

  Pages.services = function (state) {
    const list = Array.isArray(state.services) ? state.services : [];
    const catalog = list.filter(x => !x.lanIM);
    const s = catalog.find(x => x.id === state.selectedService) || catalog[0] || { id: '', name: '—', config: {}, role: 'server' };
    const logs = (state.serviceLogs && state.serviceLogs[s.id]) || [];
    const serverList = catalog.filter(x => (x.role || 'server') === 'server');
    const running = serverList.filter(x => x.status === 'running').length;
    const summary = state.serviceSummary || {};
    const totalRx = list.reduce((n, x) => n + (Number(x.rxBytes) || 0), 0) || Number(summary.rxBytes) || 0;
    const totalTx = list.reduce((n, x) => n + (Number(x.txBytes) || 0), 0) || Number(summary.txBytes) || 0;
    const conns = list.reduce((n, x) => n + (Number(x.conns) || 0), 0);
    const errors = list.filter(x => x.status === 'error' || x.error).length;
    return '<section class="page">' +
      head(state, 'services',
        '<span class="chip"><span class="dot-status ' + (running ? 'ok' : 'off') + '"></span>' + running + ' / ' + serverList.length + ' 个服务运行中</span>' +
        (state.real ? '<span class="chip">' + esc(state.capabilities && state.capabilities.admin ? '管理员权限' : '受限权限') + '</span>' : '<span class="chip">浏览器演示</span>') +
        '<button class="btn" data-action="stop-all-services">' + icon('stop') + '全部停止</button>'
      ) +
      '<div class="grid split-320">' +
        '<div class="stack">' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('server') + '服务目录</h3><div class="card-sub">服务端监听 · 客户端外发</div></div><span class="badge plain" data-role="services-total-count">' + serverList.length + '</span></div>' +
            '<div class="card-body" style="padding:10px">' +
              ['server', 'client', 'probe'].map(function (group) {
                const items = catalog.filter(x => (x.role || 'server') === group);
                if (!items.length) return '';
                return '<div class="service-group-label">' + ROLE_LABEL[group] + '</div><div class="service-grid">' +
                  items.map(x => '<button class="service-option ' + (x.id === s.id ? 'active' : '') + '" data-action="select-service" data-id="' + esc(x.id) + '">' +
                    '<span class="service-option-icon">' + icon(x.icon) + '</span>' +
                    '<span class="service-option-main"><span class="service-option-name">' + esc(x.name) + '</span><span class="service-option-port">' + esc(x.role === 'probe' ? '按需探测' : (x.endpoint || x.port || '—')) + '</span></span>' +
                    '<span class="dot-status ' + (x.status === 'running' ? 'ok' : x.status === 'ready' ? 'warn' : x.status === 'error' ? 'bad' : 'off') + '" title="' + esc(x.status === 'running' ? '运行中' : x.status === 'ready' ? '就绪' : x.status === 'starting' ? '启动中' : x.status === 'error' ? '上次启动失败' : '已停止') + '"></span>' +
                  '</button>').join('') + '</div>';
              }).join('') +
            '</div>' +
            '<div class="card-foot"><span>' + running + ' 运行中 · ' + (serverList.length - running) + ' 未运行</span></div>' +
          '</div>' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('gauge') + '运行概览</h3></div></div>' +
            '<div class="card-body" style="padding-top:9px"><div class="info-list">' +
              '<div class="info-row"><span class="k">运行服务</span><span class="v sans">' + running + ' / ' + serverList.length + ' 个</span></div>' +
              '<div class="info-row"><span class="k">活动连接</span><span class="v">' + conns + '</span></div>' +
              '<div class="info-row"><span class="k">接收 / 发送</span><span class="v">' + bytesText(totalRx) + ' / ' + bytesText(totalTx) + '</span></div>' +
              '<div class="info-row"><span class="k">异常事件</span><span class="v sans" style="color:' + (errors ? 'var(--amber)' : 'var(--green)') + '">' + errors + '</span></div>' +
            '</div>' +
            (s.error
              ? '<div class="mini-note" style="margin-top:12px;border-color:' + (s.errorCode === 'EADDRINUSE' ? 'var(--red)' : 'var(--amber-line)') + ';background:' + (s.errorCode === 'EADDRINUSE' ? 'var(--red-soft)' : 'var(--amber-soft)') + '">' + icon('alert') + '<span>' + esc(s.error) + '</span></div>'
              : '<div class="mini-note" style="margin-top:12px">' + icon('shield') + '<span>服务默认只绑定本机地址；远端设备访问需要在 Windows 防火墙放行对应端口。</span></div>') +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="stack">' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main row" style="gap:10px">' +
              '<span class="stat-icon" style="width:33px;height:33px;flex:0 0 33px">' + icon(s.icon || 'server') + '</span>' +
              '<div><h3 class="card-title">' + esc(s.name) + ' <span class="badge plain">' + (ROLE_LABEL[s.role] || '服务端') + '</span></h3><div class="card-sub">' + esc(s.desc || '') + '</div></div>' +
            '</div><div class="card-actions">' +
              (s.role === 'probe' ? '<span class="badge warn"><span class="dot"></span>' + (s.id === 'batchping' ? '批量探测' : '按需探测') + '</span>'
                : s.status === 'running' ? '<span class="badge ok"><span class="dot"></span>运行中</span><button class="btn sm danger" data-action="stop-service" data-id="' + esc(s.id) + '">' + icon('stop') + '停止</button>'
                : '<span class="badge"><span class="dot"></span>' + (s.status === 'starting' ? '启动中' : '已停止') + '</span><button class="btn sm success" data-action="start-service" data-id="' + esc(s.id) + '">' + icon('play') + '启动</button>') +
            '</div></div>' +
            '<div class="card-body">' + servicePanel(state, s) + '</div>' +
            (s.role === 'probe' || s.lanIM ? '' :
              '<div class="card-foot"><span>' + (s.role === 'client' ? '目标 ' : '监听 ') + esc(s.endpoint || s.port || '—') + ' · 自动启动 ' + (s.auto ? '是' : '否') + '</span><span class="mono">' + (s.status === 'running' ? '运行 ' + esc(s.uptime) : '未运行') + '</span></div>' +
              serviceCheckHtml(state, s) +
              '<div class="card-actions-row"><button class="btn" data-action="check-service-config" data-id="' + esc(s.id) + '">' + icon('shield') + (state.serviceCheckOpen && state.serviceCheckOpen[s.id] ? '收起检查' : '检查配置') + '</button>' +
                '<button class="btn primary" data-action="restart-service" data-id="' + esc(s.id) + '" style="display:none">' + icon('refresh') + '重启生效</button>' +
                '<span class="help-text svc-autosave" data-role="svc-autosave" data-id="' + esc(s.id) + '" style="margin-left:auto"></span></div>') +
          '</div>' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('terminal') + '服务日志</h3><div class="card-sub">' + esc(s.name) + ' · 最近 ' + logs.length + ' 条</div></div><div class="card-actions"><button class="btn sm ghost" data-action="clear-service-log" data-id="' + esc(s.id) + '">清空</button><button class="icon-btn" data-action="open-log-folder" data-id="' + esc(s.id) + '" title="打开日志目录">' + icon('folder') + '</button></div></div>' +
            '<div class="card-body" style="padding:12px"><div class="service-log" id="service-log">' +
              (logs.length ? logs.map(l => '<div><span class="log-time">' + esc(l.time) + '</span><span class="log-' + esc(l.level) + '">' + esc(l.text) + '</span></div>').join('') : '<div class="muted">暂无日志。启动服务后，事件会显示在这里。</div>') +
            '</div></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     Packet builder — the fields feed js/frame.js, which is the very
     same builder the desktop sender uses before pcap_sendpacket.
     ============================================================ */
  const TEMPLATE_LIST = (M && M.SEND_TEMPLATES) || [
    { id: 'arp', name: 'ARP', icon: 'mac', desc: '地址解析请求 / 应答' },
    { id: 'mac', name: 'MAC', icon: 'layers', desc: '二层以太网帧' },
    { id: 'ip', name: 'IP', icon: 'ip', desc: '自定义 IPv4 报文' },
    { id: 'icmp', name: 'ICMP', icon: 'crosshair', desc: '探测与差错报文' },
    { id: 'udp', name: 'UDP', icon: 'waveform', desc: '无连接数据报' },
    { id: 'tcp', name: 'TCP', icon: 'terminal', desc: '自定义 TCP 标志位' },
    { id: 'igmp', name: 'IGMP', icon: 'globe', desc: '组播成员报文' }
  ];
  const TCP_FLAGS = ['FIN', 'SYN', 'RST', 'PSH', 'ACK', 'URG'];
  const VARIATION_FIELDS = {
    arp: [['srcIp', '源 IP'], ['dstIp', '目的 IP'], ['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    mac: [['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    ip: [['srcIp', '源 IP'], ['dstIp', '目的 IP'], ['ipId', 'IP 标识'], ['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    icmp: [['srcIp', '源 IP'], ['dstIp', '目的 IP'], ['icmpSeq', 'ICMP 序号'], ['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    udp: [['srcIp', '源 IP'], ['dstIp', '目的 IP'], ['srcPort', '源端口'], ['dstPort', '目的端口'], ['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    tcp: [['srcIp', '源 IP'], ['dstIp', '目的 IP'], ['srcPort', '源端口'], ['dstPort', '目的端口'], ['seq', '序列号'], ['srcMac', '源 MAC'], ['dstMac', '目的 MAC']],
    igmp: [['srcIp', '源 IP'], ['groupIp', '组播地址'], ['srcMac', '源 MAC']]
  };
  const VARIATION_PRESETS = [
    ['source', '仅源地址'],
    ['endpoints', '源 + 目的'],
    ['all', '全部字段'],
    ['clear', '清空']
  ];
  /* 字段变化以 items 映射保存，只保留当前模板允许的字段；兼容旧版单字段配置。 */
  function variationOf(state, template) {
    const allowed = VARIATION_FIELDS[template] || [];
    if (SENDCORE.variationItems) return SENDCORE.variationItems(state.sendVariation || {}, allowed);
    return { enabled: false, items: [] };
  }
  function variationPresetFields(template, preset) {
    const allowed = VARIATION_FIELDS[template] || [];
    if (SENDCORE.variationPresetFields) return SENDCORE.variationPresetFields(allowed, preset);
    return [];
  }
  function bandwidthText(bits) {
    /* 发送页的带宽是 bit/s，交给全局流量单位统一换算：B 显示字节/秒，b 显示 bit/s。 */
    return H.flowRateText((Number(bits) || 0) / 1e6);
  }
  const SEND_STATUS = { idle: '待发送', starting: '启动中', sending: '发送中', stopped: '已结束', error: '发送出错' };
  const ICMP_STATUS = {
    11002: '目标网络不可达', 11003: '目标主机不可达', 11004: '协议不可达', 11005: '端口不可达',
    11006: '资源不足', 11007: '选项错误', 11008: '硬件错误', 11009: '报文过大', 11010: '请求超时',
    11011: '请求无效', 11012: '路由错误', 11013: '传输中 TTL 过期', 11014: '重组时 TTL 过期',
    11015: '参数错误', 11016: '源端抑制', 11017: '选项过大', 11018: '目标地址无效', 11050: '常规故障'
  };

  function sendAdapter(state) {
    return activeAdapter(state, state.sendAdapter || state.adapter);
  }
  /* 发送下拉框不列回环：原始二层帧无法从 NPF loopback 正常发出。
     未连接的网卡仍然列出并标注“（未连接）”并禁用选择，这样用户能确认
     接口确实被检测到，也能理解为什么不能选；引擎侧仍会再校验一次。 */
  function sendAdapterOptions(state, selected) {
    const list = adapterList(state);
    const shown = list.filter(a => !SENDCORE.isSendCandidate || SENDCORE.isSendCandidate(a));
    if (!shown.length) return '<option value="">' + (state.real ? '未检测到网络接口' : '暂无接口数据') + '</option>';
    return shown.map(a => {
      const down = SENDCORE.isAdapterDown && SENDCORE.isAdapterDown(a);
      return '<option value="' + esc(a.id) + '"' + (a.id === selected ? ' selected' : '') + (down ? ' disabled' : '') + '>' +
        esc(a.short + ' · ' + a.name) + (down ? '（未连接）' : '') + '</option>';
    }).join('');
  }
  function sendDeviceOf(state, adapter) {
    const devices = Array.isArray(state.sendDevices) ? state.sendDevices : [];
    if (!adapter) return null;
    return devices.find(d => String(d.adapterId) === String(adapter.id)) ||
      devices.find(d => d.guid && adapter.guid && String(d.guid).toUpperCase() === String(adapter.guid).toUpperCase()) || null;
  }
  function sendHint(issue, okText) {
    return '<div class="help-text" data-send-hint style="margin-top:5px;' + (issue ? 'color:var(--amber)' : '') + '">' + esc(issue || okText) + '</div>';
  }
  function defaultsFor(state, template) {
    if (!FRAME || !FRAME.defaults) return {};
    const map = FRAME.defaults(sendAdapter(state)) || {};
    return map[template] || {};
  }
  function fieldsOf(state, template) {
    const saved = state.sendFields && state.sendFields[template] ? state.sendFields[template] : {};
    if (SENDCORE.resolveFields) return SENDCORE.resolveFields(defaultsFor(state, template), saved, state.sendPayloadMode);
    return Object.assign({}, defaultsFor(state, template), { payloadMode: state.sendPayloadMode || 'ASCII' }, saved);
  }
  function fieldValue(state, template, field, fallback) {
    const v = fieldsOf(state, template)[field];
    return v == null || v === '' ? (fallback == null ? '' : fallback) : v;
  }
  function field(state, template, fld, label, o) {
    o = o || {};
    const v = fieldValue(state, template, fld, o.def);
    return '<div class="field' + (o.span ? ' span-full' : '') + '"><label class="label">' + esc(label) + '</label>' +
      '<input class="input mono" data-role="send-field" data-field="' + esc(fld) + '" data-template="' + esc(template) + '" value="' + esc(String(v)) + '"' + (o.ph ? ' placeholder="' + esc(o.ph) + '"' : '') + '>' +
      (o.help ? '<div class="help-text" style="margin-top:5px">' + esc(o.help) + '</div>' : '') + '</div>';
  }
  function choice(state, template, fld, label, options, o) {
    o = o || {};
    const v = String(fieldValue(state, template, fld, o.def));
    return '<div class="field' + (o.span ? ' span-full' : '') + '"><label class="label">' + esc(label) + '</label>' +
      '<select class="select" data-role="send-field" data-field="' + esc(fld) + '" data-template="' + esc(template) + '">' +
      options.map(op => '<option value="' + op[0] + '"' + (v === String(op[0]) ? ' selected' : '') + '>' + esc(op[1]) + '</option>').join('') + '</select></div>';
  }
  function staticField(label, text, span) {
    return '<div class="field' + (span ? ' span-full' : '') + '"><label class="label">' + esc(label) + '</label><div class="input static">' + esc(text) + '</div></div>';
  }

  function sendFields(template, state) {
    const a = sendAdapter(state);
    const macHint = '十六进制，例如 ' + (a.mac && a.mac !== '—' ? a.mac : 'A4-BB-6D-6D-3E-56');
    const gw = a.gateway && a.gateway !== '—' ? a.gateway : '';
    if (template === 'arp') {
      return '<div class="form-grid">' +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, ph: macHint }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF' }) +
        field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
        field(state, template, 'dstIp', '目的 IP', { def: gw }) +
        choice(state, template, 'op', '操作类型', [[1, 'ARP Request（请求）'], [2, 'ARP Reply（应答）']], { def: 1 }) +
        staticField('硬件 / 协议类型', '0x0001 Ethernet · 0x0800 IPv4') +
      '</div>';
    }
    if (template === 'mac') {
      return '<div class="form-grid">' +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, ph: macHint }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF' }) +
        choice(state, template, 'etherType', 'EtherType', [[2048, '0x0800 · IPv4'], [2054, '0x0806 · ARP'], [34507, '0x86DD · IPv6'], [35020, '0x88CC · LLDP']], { def: 2048 }) +
        staticField('帧填充', '不足 60 字节自动补零') +
      '</div>';
    }
    if (template === 'ip') {
      return '<div class="form-grid">' +
        field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
        field(state, template, 'dstIp', '目的 IP', { def: '8.8.8.8' }) +
        field(state, template, 'ttl', 'TTL', { def: 64 }) +
        choice(state, template, 'ipProto', '上层协议', [[6, '0x06 · TCP'], [17, '0x11 · UDP'], [1, '0x01 · ICMP'], [2, '0x02 · IGMP']], { def: 6 }) +
        field(state, template, 'tos', 'DSCP / TOS（十进制）', { def: 0 }) +
        field(state, template, 'ipId', '标识（十进制 0–65535）', { def: 6699 }) +
        choice(state, template, 'dontFragment', 'IPv4 标志位', [[0, '0 · 允许分片'], [1, '1 · 不分片（DF）']], { def: 0 }) +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, span: true, ph: macHint }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF', span: true }) +
      '</div>';
    }
    if (template === 'icmp') {
      return '<div class="form-grid">' +
        field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
        field(state, template, 'dstIp', '目的 IP', { def: gw }) +
        choice(state, template, 'icmpType', '类型', [[8, '8 · Echo Request'], [0, '0 · Echo Reply'], [3, '3 · Destination Unreachable'], [11, '11 · Time Exceeded']], { def: 8 }) +
        field(state, template, 'icmpCode', '代码', { def: 0 }) +
        field(state, template, 'icmpId', '标识（十进制）', { def: 18 }) +
        field(state, template, 'icmpSeq', '序列号', { def: 1 }) +
        choice(state, template, 'dontFragment', 'IPv4 标志位', [[0, '0 · 允许分片'], [1, '1 · 不分片（DF）']], { def: 0 }) +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, span: true, ph: macHint }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF', span: true, help: '经过网关时的二层目的地址' }) +
      '</div>';
    }
    if (template === 'udp') {
      return '<div class="form-grid">' +
        field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
        field(state, template, 'dstIp', '目的 IP', { def: gw }) +
        field(state, template, 'srcPort', '源端口', { def: 50000 }) +
        field(state, template, 'dstPort', '目的端口', { def: 5000 }) +
        field(state, template, 'ttl', 'TTL', { def: 64 }) +
        choice(state, template, 'dontFragment', 'IPv4 标志位', [[0, '0 · 允许分片'], [1, '1 · 不分片（DF）']], { def: 0 }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF' }) +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, ph: macHint }) +
      '</div>';
    }
    if (template === 'tcp') {
      const flags = [].concat(fieldValue(state, template, 'tcpFlags', ['SYN']));
      return '<div class="form-grid">' +
        field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
        field(state, template, 'dstIp', '目的 IP', { def: gw }) +
        field(state, template, 'srcPort', '源端口', { def: 50000 }) +
        field(state, template, 'dstPort', '目的端口', { def: 8080 }) +
        field(state, template, 'seq', '序列号', { def: 1 }) +
        field(state, template, 'ack', '确认号', { def: 0 }) +
        field(state, template, 'window', '窗口大小', { def: 64240 }) +
        field(state, template, 'ttl', 'TTL', { def: 64 }) +
        choice(state, template, 'dontFragment', 'IPv4 标志位', [[0, '0 · 允许分片'], [1, '1 · 不分片（DF）']], { def: 0 }) +
        '<div class="field span-full"><label class="label">TCP 标志位</label><div class="checks-row">' +
          TCP_FLAGS.map(f => '<label class="checkbox tight"><input type="checkbox" data-role="send-flag" data-flag="' + f + '" data-template="' + esc(template) + '"' + (flags.indexOf(f) >= 0 ? ' checked' : '') + '>' + f + '</label>').join('') +
        '</div></div>' +
        field(state, template, 'srcMac', '源 MAC', { def: a.mac, span: true, ph: macHint }) +
        field(state, template, 'dstMac', '目的 MAC', { def: 'FF-FF-FF-FF-FF-FF', span: true }) +
      '</div>';
    }
    const igmpGroup = String(fieldValue(state, template, 'groupIp', '239.255.255.250') || '239.255.255.250');
    const igmpDstMac = FRAME && FRAME.multicastMacText ? FRAME.multicastMacText(igmpGroup) : '01-00-5E-6F-FF-FA';
    return '<div class="form-grid">' +
      field(state, template, 'srcIp', '源 IP', { def: a.ip }) +
      field(state, template, 'groupIp', '组播地址', { def: '239.255.255.250' }) +
      choice(state, template, 'igmpType', 'IGMP 类型', [[22, '0x16 · Membership Report'], [17, '0x11 · Membership Query'], [23, '0x17 · Leave Group']], { def: 22 }) +
      staticField('版本', 'IGMPv2 · TTL 1') +
      field(state, template, 'srcMac', '源 MAC', { def: a.mac, span: true, ph: macHint }) +
      staticField('目的 MAC', igmpDstMac, true) +
      '<div class="help-text span-full" style="margin-top:-4px">二层组播地址由组地址推导（01-00-5E + 低 23 位），不可手填：MAC 不匹配的报文在交换机侧就被丢弃，对端永远收不到。</div>' +
    '</div>';
  }

  function buildFrame(state, template) {
    if (!FRAME) return new Uint8Array(0);
    try {
      return FRAME.build(template, fieldsOf(state, template), sendAdapter(state), state.sendPayload || '');
    } catch (err) {
      state.sendFrameError = err && err.message ? err.message : String(err);
      return new Uint8Array(0);
    }
  }
  function previewByteArray(template, state) {
    return Array.prototype.slice.call(buildFrame(state, template));
  }
  function hexPreview(template, state) {
    const bytes = previewByteArray(template, state);
    let rows = '';
    for (let i = 0; i < bytes.length; i += 16) {
      const chunk = bytes.slice(i, i + 16);
      const pad = chunk.concat(new Array(16 - chunk.length).fill(0));
      const hex = pad.map(x => x.toString(16).padStart(2, '0')).join(' ').replace(/(.. .. .. .. .. .. .. ..) (.. .. .. .. .. .. .. ..)/, '$1  $2');
      const ascii = chunk.map(n => (n >= 32 && n < 127 ? String.fromCharCode(n) : '.')).join('');
      rows += '<span class="hex-offset">' + i.toString(16).padStart(4, '0').toUpperCase() + '</span>  <span class="hex-byte">' + hex + '</span>  <span class="hex-ascii">' + esc(ascii) + '</span>\n';
    }
    return rows || '<span class="muted">报文构造失败：' + esc(state.sendFrameError || '字段格式无效') + '</span>';
  }

  Pages.send = function (state) {
    const t = state.sendTemplate || 'arp';
    const tpl = TEMPLATE_LIST.find(x => x.id === t) || TEMPLATE_LIST[0];
    const a = sendAdapter(state);
    const frame = buildFrame(state, t);
    const meta = state.sendMeta || {};
    const engineHex = String(meta.frameHex || '').replace(/\s/g, '').toUpperCase();
    const localHex = Array.prototype.map.call(frame, b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const canSend = !state.real || Boolean(state.capabilities && state.capabilities.send);
    const sending = !!state.sending;
    const done = Number(meta.sent) || Number(state.sendProgress) || 0;
    const total = Number(meta.count) || Number(state.sendCount) || 0;
    const failed = Number(meta.failed) || 0;
    const acked = Number(meta.acked) || 0;
    const interval = Number(state.sendInterval) || 1000;
    const rate = interval > 0 ? Math.round(1000 / interval) : 0;
    const variation = variationOf(state, t);
    const device = sendDeviceOf(state, a);
    const adapterDown = !!SENDCORE.isAdapterDown && SENDCORE.isAdapterDown(a);
    const vFields = VARIATION_FIELDS[t] || [];
    const variationMap = {};
    variation.items.forEach(item => { variationMap[item.field] = item; });
    const selectedNames = variation.items.map(item => item.field).sort().join(',');
    const presetActive = id => variationPresetFields(t, id).slice().sort().join(',') === selectedNames;
    const variationRows = vFields.map(f => {
      const item = variationMap[f[0]];
      const on = !!item;
      return '<div class="variation-row">' +
        '<label class="checkbox tight"><input type="checkbox" data-role="send-variation-item" data-field="' + esc(f[0]) + '"' + (on ? ' checked' : '') + '>' + esc(f[1]) + '</label>' +
        '<select class="select" data-role="send-variation-item-mode" data-field="' + esc(f[0]) + '"' + (on ? '' : ' disabled') + '>' +
          '<option value="inc"' + (!item || item.mode !== 'dec' ? ' selected' : '') + '>递增</option>' +
          '<option value="dec"' + (item && item.mode === 'dec' ? ' selected' : '') + '>递减</option>' +
        '</select>' +
        '<input class="input mono" data-role="send-variation-item-step" data-field="' + esc(f[0]) + '" value="' + esc(item ? item.step : '1') + '"' + (on ? '' : ' disabled') + '>' +
        '<div class="input-suffix"><input class="input mono" data-role="send-variation-item-every" data-field="' + esc(f[0]) + '" value="' + esc(item ? item.every : '1') + '"' + (on ? '' : ' disabled') + '><span class="suffix">个</span></div>' +
      '</div>';
    }).join('');
    const actualPps = Number(meta.pps) || 0;
    const bandwidth = Number(meta.bandwidth) || 0;
    const elapsedSec = Number(meta.elapsedMs) ? Number(meta.elapsedMs) / 1000 : 0;
    const bytesOut = Number(meta.bytesSent) || 0;
    return '<section class="page">' +
      head(state, 'send',
        '<span class="chip"><span class="dot-status ' + (canSend ? 'ok' : 'warn') + '"></span>' + (canSend ? (state.real ? 'Npcap 发送就绪' : '浏览器演示') : esc((state.capabilities && state.capabilities.captureReason) || '发送不可用')) + '</span>' +
        '<button class="btn" data-action="import-send-template">' + icon('upload') + '导入配置</button>' +
        '<button class="btn primary" data-action="' + (sending ? 'stop-send' : 'start-send') + '"' + (canSend ? '' : ' disabled') + '>' + icon(sending ? 'stop' : 'send') + (sending ? '停止发送' : '开始发送') + '</button>'
      ) +
      (!canSend && state.real ? '<div class="mini-note" style="margin-bottom:14px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') + '<span>原始报文发送需要 Windows + Npcap（建议勾选 WinPcap 兼容模式）。当前引擎未检测到可用发送接口，安装后重启应用即可，页面不会用模拟数据代替。</span></div>' : '') +
      '<div class="grid split-wide">' +
        '<div class="stack">' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('send') + '报文构造器</h3><div class="card-sub">字段直接交给发送引擎使用的同一个构造器</div></div><span class="badge accent">' + esc(tpl.name) + '</span></div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">协议模板</label><div class="row wrap" style="gap:6px">' +
              TEMPLATE_LIST.map(x => '<button class="chip ' + (x.id === t ? 'active' : '') + '" data-action="send-template" data-template="' + x.id + '">' + icon(x.icon) + x.name + '</button>').join('') +
            '</div></div>' +
            '<div class="divider" style="margin:10px 0"></div>' +
            '<div class="fieldset-title"><span class="num-tag">01</span>' + esc(tpl.name) + ' 字段 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· ' + esc(tpl.desc) + '</span></div>' +
            sendFields(t, state) +
            '<div class="divider" style="margin:10px 0"></div>' +
            '<div class="field"><div class="label-row"><label class="label">载荷内容</label><span class="xs muted">最多 1024 字节</span></div>' +
              '<textarea class="textarea mono compact" rows="2" data-role="send-payload" placeholder="ASCII 文本，或按 HEX 模式填写十六进制">' + esc(state.sendPayload) + '</textarea></div>' +
            '<div class="form-grid" style="margin-top:10px">' +
              '<div class="field"><div class="label-row"><label class="label">发送网卡</label><button class="btn sm" data-action="send-refresh-devices"' + (state.real ? '' : ' disabled') + '>' + icon('refresh') + '刷新网卡</button></div><select class="select" data-role="send-adapter">' + sendAdapterOptions(state, state.sendAdapter || state.adapter) + '</select>' +
                (adapterDown ? '<div class="help-text" style="margin-top:5px;color:var(--amber)">该网卡当前未连接，引擎会拒绝发送；请恢复链路后刷新网卡，或改选其他已连接网卡。</div>' : '') +
              '</div>' +
              '<div class="field"><label class="label">数据表示</label><select class="select" data-role="send-payload-mode"><option value="ASCII"' + (state.sendPayloadMode !== 'HEX' ? ' selected' : '') + '>ASCII</option><option value="HEX"' + (state.sendPayloadMode === 'HEX' ? ' selected' : '') + '>HEX</option></select></div>' +
              '<div class="field span-full"><label class="label">当前网卡</label><div class="info-list two-col">' +
                '<div class="info-row"><span class="k">接口</span><span class="v sans">' + esc(a.short) + ' · ' + esc(a.type) + '</span></div>' +
                '<div class="info-row"><span class="k">状态</span><span class="v sans"' + (adapterDown ? ' style="color:var(--amber)"' : '') + '>' + (adapterDown ? '未连接' : '已连接') + '</span></div>' +
                '<div class="info-row"><span class="k">IPv4 / MAC</span><span class="v">' + esc(a.ip) + ' · ' + esc(a.mac) + '</span></div>' +
                '<div class="info-row"><span class="k">网关</span><span class="v">' + esc(a.gateway) + '</span></div>' +
                '<div class="info-row span-full"><span class="k">Npcap 设备</span><span class="v mono" style="word-break:break-all">' + esc(device ? device.name : (state.sendDevicesLoading ? '正在枚举…' : (state.sendDevicesError || '未匹配到设备'))) + '</span></div>' +
                (device && device.description ? '<div class="info-row span-full"><span class="k">设备描述</span><span class="v sans">' + esc(device.description) + '</span></div>' : '') +
              '</div></div>' +
            '</div>' +
          '</div>' +
          '<div class="card-foot"><span>IPv4 / TCP / UDP / ICMP / IGMP 校验和由构造器计算</span><span class="mono">Ethernet II</span></div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('code') + '实时预览</h3><div class="card-sub" id="send-preview-meta">' + esc(tpl.name) + ' · ' + frame.length + ' bytes</div></div><div class="card-actions"><button class="icon-btn" data-action="copy-preview" title="复制 HEX">' + icon('copy') + '</button></div></div>' +
          '<div class="card-body" style="padding:12px"><div class="hex-view" id="send-preview-hex">' + hexPreview(t, state) + '</div></div>' +
          '<div class="card-foot"><span>网卡 ' + esc(a.short) + ' · 源 ' + esc(a.ip) + '</span><span class="mono" id="send-frame-source">' + (engineHex && engineHex === localHex ? '与引擎字节一致' : (engineHex ? '引擎字节不同，以发送为准' : '本地构造')) + '</span></div>' +
        '</div>' +
        '</div>' +

        '<div class="stack">' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('sliders') + '发送参数</h3></div></div>' +
            '<div class="card-body">' +
              '<div class="form-grid">' +
                '<div class="field"><label class="label">发送次数</label><div class="input-suffix"><input class="input mono" data-role="send-count" data-hint-target="send-count" value="' + esc(state.sendCount) + '"><span class="suffix">次</span></div>' + sendHint(SENDCORE.countIssue ? SENDCORE.countIssue(state.sendCount) : '', '1–100000 次') + '</div>' +
                '<div class="field"><label class="label">发送间隔</label><div class="input-suffix"><input class="input mono" data-role="send-interval" data-hint-target="send-interval" value="' + esc(state.sendInterval) + '"><span class="suffix">ms</span></div>' + sendHint(SENDCORE.intervalIssue ? SENDCORE.intervalIssue(state.sendInterval) : '', '50–60000 ms') + '</div>' +
              '</div>' +
              '<div class="fieldset-title" style="margin-top:12px"><span class="num-tag">02</span>字段变化 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· 勾选即启用，可多选</span></div>' +
              '<div class="row wrap" style="gap:6px;margin-top:8px">' +
                VARIATION_PRESETS.map(p => '<button class="chip' + (presetActive(p[0]) ? ' active' : '') + '" data-action="send-variation-preset" data-preset="' + p[0] + '"' + (vFields.length ? '' : ' disabled') + '>' + esc(p[1]) + '</button>').join('') +
              '</div>' +
              '<div class="variation-list" style="margin-top:8px">' +
                '<div class="variation-row variation-head"><span>变化字段</span><span>方式</span><span>步长</span><span>周期</span></div>' +
                variationRows +
              '</div>' +
              '<div class="help-text" style="margin-top:6px">各字段独立设置递增 / 递减、步长与周期，以首帧为基线按报文序号改写；地址与端口在有效范围内回绕，首帧预览显示基线报文。</div>' +
              '<div class="checks-stack" style="margin-top:10px">' +
                '<label class="checkbox"><input type="checkbox" data-role="send-log"' + (state.sendLog !== false ? ' checked' : '') + '>把每次发送结果写入本机活动记录</label>' +
              '</div>' +
              '<div style="margin-top:12px"><div class="row-between xs muted" style="margin-bottom:5px"><span>' + esc(SEND_STATUS[meta.status] || meta.status || '待发送') + (meta.target ? ' · ' + esc(meta.target) : '') + '</span><span class="mono" id="send-progress-label">' + done + ' / ' + total + '</span></div>' +
                '<div class="progress" data-progress="send"><span style="width:' + (total ? Math.min(100, Math.round(done / total * 100)) : 0) + '%"></span></div></div>' +
              '<div class="grid cols-3" style="gap:1px;margin-top:12px;background:var(--line-soft);border:1px solid var(--line-soft);border-radius:9px;overflow:hidden">' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">已发送</div><div class="mono strong" style="font-size:13px;margin-top:2px" id="send-sent">' + done + '</div></div>' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">设定速率</div><div class="mono strong" style="font-size:13px;margin-top:2px">' + rate + ' <span class="xs muted">pkt/s</span></div></div>' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">错误</div><div class="mono strong" style="font-size:13px;margin-top:2px;color:' + (failed ? 'var(--amber)' : 'var(--green)') + '" id="send-failed">' + failed + '</div></div>' +
              '</div>' +
              '<div class="grid cols-3" style="gap:1px;margin-top:1px;background:var(--line-soft);border:1px solid var(--line-soft);border-top:0;border-radius:0 0 9px 9px;overflow:hidden">' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">实际速率</div><div class="mono strong" style="font-size:13px;margin-top:2px" id="send-pps">' + esc(actualPps ? actualPps + ' pkt/s' : '—') + '</div></div>' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">带宽</div><div class="mono strong" style="font-size:13px;margin-top:2px" id="send-bw">' + esc(bandwidth ? bandwidthText(bandwidth) : '—') + '</div></div>' +
                '<div style="background:var(--panel);padding:7px 10px"><div class="xs muted">耗时 / 流量</div><div class="mono strong" style="font-size:13px;margin-top:2px" id="send-elapsed">' + esc(elapsedSec ? elapsedSec.toFixed(1) + ' s' : '—') + (bytesOut ? ' <span class="xs muted">' + esc(bytesText(bytesOut)) + '</span>' : '') + '</div></div>' +
              '</div>' +
              (meta.error ? '<div class="mini-note" style="margin-top:10px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') + '<span>' + esc(meta.error) + '</span></div>' : '') +
              (acked ? '<div class="mini-note" style="margin-top:10px">' + icon('check') + '<span>Npcap 回读确认 ' + acked + ' 个报文已离开网卡。</span></div>' : '') +
              '<button class="btn primary block" style="margin-top:12px" data-action="' + (sending ? 'stop-send' : 'start-send') + '"' + (canSend ? '' : ' disabled') + '>' + icon(sending ? 'stop' : 'play') + (sending ? '停止发送' : '立即发送') + '</button>' +
            '</div>' +
            '<div class="card-foot"><span>次数 1–100000 · 间隔 50–60000 ms</span><span>发送前校验 MAC / IP 并匹配 Npcap 设备</span></div>' +
          '</div>' +
          '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('clock') + '最近发送</h3><div class="card-sub">' + (state.real ? '来自本机发送历史' : '演示历史') + '</div></div></div>' +
            '<div class="table-wrap"><table class="data compact table-fit"><thead><tr><th style="width:22%">时间</th><th style="width:16%">模板</th><th style="width:34%">目标</th><th class="right" style="width:12%">次数</th><th style="width:16%">状态</th></tr></thead><tbody>' +
              ((Array.isArray(state.sendRecent) && state.sendRecent.length) ? (() => { const recent = state.sendRecent; const w = Pages.listWindow(state, 'sendrecent', recent.length, 15); return recent.slice(w.from, w.to).map(r => '<tr><td class="mono muted">' + esc(r.time) + '</td><td>' + esc(r.template) + '</td><td class="mono cell-clip" title="' + esc(r.target) + '">' + esc(r.target) + '</td><td class="right mono">' + esc(r.count) + '</td><td>' + (r.status === 'ok' ? '<span class="badge ok"><span class="dot"></span>完成</span>' : '<span class="badge warn"><span class="dot"></span>部分失败</span>') + '</td></tr>').join(''); })()
                : '<tr><td colspan="5">' + empty('clock', '暂无发送记录', '发送任务完成后，这里记录时间、模板、目标与结果。') + '</td></tr>') +
            '</tbody></table></div>' + Pages.listPager(state, 'sendrecent', (Array.isArray(state.sendRecent) ? state.sendRecent.length : 0), 15, '条') +
          '</div>' +
        '</div>' +
      '</div>' +
    '</section>';
  };

  /* ============================================================
     Speed test — 带宽测速（NetDeck 私有测速协议）
     ============================================================ */
  const SPEEDTEST_PRESETS = [10, 50, 100, 500, 1000];
  /* 与 desktop/real/speedtest.js 的 TICK_MS / MAX_POINTS 对齐：曲线说明里的
     “每点多少秒、最多几个点”必须和引擎真的推送节奏一致。 */
  const SPEEDTEST_TICK_MS = 500;
  const SPEEDTEST_MAX_POINTS = 320;
  const SPEEDTEST_HISTORY_LIMIT = 50;

  function speedtestRate(value, digits) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(digits == null ? 2 : digits);
  }

  function speedtestOptionalNumber(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function speedtestPps(value, digits) {
    return speedtestOptionalNumber(value) == null ? '—' : speedtestRate(value, digits);
  }

  function speedtestIsUdpPps(value) {
    return !!value && String(value.protocol || '').toLowerCase() === 'udp' && value.udpMode === 'pps';
  }

  function speedtestBudget(bitrate, parallel) {
    const per = Math.floor(Number(bitrate) * 1e6 / 8 / Math.max(1, Number(parallel) || 1) * 10 / 1000);
    return Math.max(1, per);
  }

  /* 引擎的 RTT 快照用毫秒小数；Date.now 只有 1ms 分辨率，环回测试常见 0.00，
     这里如实显示，不伪造一个“看起来像网络”的数值。 */
  function speedtestMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(2);
  }

  /* 服务端未选中单个客户端时，把在线会话的时延按样本数加权汇总，
     避免“多客户端在线但时延卡永远是 —”。 */
  function speedtestRttSummary(list) {
    const valid = (list || []).filter(r => r && r.samples > 0);
    if (!valid.length) return null;
    let samples = 0;
    let weighted = 0;
    for (const r of valid) { samples += r.samples; weighted += r.avg * r.samples; }
    return {
      samples,
      clients: valid.length,
      avg: weighted / samples,
      min: Math.min.apply(null, valid.map(r => r.min)),
      max: Math.max.apply(null, valid.map(r => r.max)),
      p95: Math.max.apply(null, valid.map(r => r.p95))
    };
  }

  function speedtestPctText(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    /* 正常达成率落在 80~120% 之间，一位小数够用；真跑出上千percent 说明口径本身
       出了问题（旧历史记录、对端版本不符），这时给整数，别写成「7319.4%」这种假精度。 */
    if (Math.abs(n) >= 1000) return String(Math.round(n));
    return n.toFixed(1);
  }

  function speedtestSigned(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const text = Math.abs(n) >= 1000 ? String(Math.round(n)) : n.toFixed(1);
    return (n > 0 ? '+' : '') + text;
  }

  /* 达成率口径：97~103% 视为达标，上沿留 3% 给 UDP 计量与 10 ms 取整误差。
     超出 103% 是超速发（限速没生效或对端版本过旧），低于 85% 说明本机或链路跑不到目标码率。 */
  function speedtestTone(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return 'plain';
    if (n >= 97 && n <= 103) return 'ok';
    if (n > 103) return n <= 110 ? 'warn' : 'danger';
    return n >= 85 ? 'warn' : 'danger';
  }

  function speedtestToneLabel(pct) {
    const n = Number(pct);
    const tone = speedtestTone(n);
    if (tone === 'plain') return '—';
    if (tone === 'ok') return '达标';
    if (Number.isFinite(n) && n > 103) return tone === 'warn' ? '略超' : '超速';
    return tone === 'warn' ? '略低' : '偏低';
  }

  /* KPI 卡的图标配色：达标保持默认强调色，欠发用琥珀，明显偏离（含超速）用红色。 */
  function speedtestIconTone(pct) {
    const tone = speedtestTone(pct);
    return tone === 'danger' ? 'red' : tone === 'warn' ? 'amber' : '';
  }

  function speedtestPpsTone(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return 'plain';
    if (n >= 97) return 'ok';
    return n >= 85 ? 'warn' : 'danger';
  }

  function speedtestPpsToneLabel(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return '—';
    return n >= 97 ? '接近目标' : n >= 85 ? '略低' : '偏低';
  }

  function speedtestBarWidth(value, max) {
    const n = Number(value);
    const m = Number(max);
    if (!Number.isFinite(n) || !Number.isFinite(m) || m <= 0) return 0;
    return Math.max(0, Math.min(100, n / m * 100));
  }

  /* 把一份测速报告整理成界面需要的统一口径：发送、接收、目标、达成率、收发比。
     报告既可能来自客户端（role=client），也可能来自服务端的会话收尾。 */
  function speedtestReportView(report) {
    const send = (report && report.client) || {};
    const recv = (report && report.server) || {};
    const reverse = !!report && report.reverse === true;
    const role = report && report.role === 'server' ? 'server' : 'client';
    const sender = reverse ? recv : send;
    const receiver = reverse ? send : recv;
    const receiverStatsAvailable = !!report && (report.receiverStatsAvailable != null
      ? report.receiverStatsAvailable === true
      : role === 'server' ? !reverse && !!recv : (reverse ? true : !!recv));
    const protocol = String(report && report.protocol || '').toLowerCase();
    const ppsMode = speedtestIsUdpPps(report);
    /* 目标码率只认真正 paced 的会话：TCP 定额限速与 UDP 码率模式。
       UDP pps 是开环压测，目标 pps 只是比较基准；即使报告里残留 targetMbps
       或 bitrate，也不能据此显示 Mbps 目标与码率达成率。 */
    const paced = !!report && !ppsMode && (report.mode === 'throttle' || protocol === 'udp');
    const target = paced && report ? (Number(report.targetMbps || report.bitrate) || null) : null;
    const targetPps = ppsMode && report ? (Number(report.targetPps) || null) : null;
    const sendMbps = Number(sender.avgMbps != null ? sender.avgMbps : sender.mbps) || 0;
    const recvMbps = receiverStatsAvailable
      ? Number(receiver.avgMbps != null ? receiver.avgMbps : receiver.mbps) || 0
      : null;
    const receivedBytes = receiverStatsAvailable
      ? Number(report && report.receivedBytes != null ? report.receivedBytes : receiver.bytes) || 0
      : null;
    const submittedBytes = Number(report && report.submittedBytes != null
      ? report.submittedBytes : (sender.submittedBytes != null ? sender.submittedBytes : sender.bytes)) || 0;
    const sentBytes = Number(report && report.sentBytes != null
      ? report.sentBytes : (sender.sentBytes != null ? sender.sentBytes : submittedBytes)) || 0;
    const avg = receiverStatsAvailable
      ? (reverse && report.measuredAvgMbps != null
        ? Number(report.measuredAvgMbps) || 0
        : (Number(receiver.avgMbps != null ? receiver.avgMbps : receiver.mbps) ||
          (Number(receivedBytes) > 0 && Number(report.seconds) > 0 ? Number(receivedBytes) * 8 / Number(report.seconds) / 1e6 : 0)))
      : null;
    const displayAvg = avg == null ? sendMbps : avg;
    const peak = receiverStatsAvailable ? Number(receiver.peakMbps) || 0 : null;
    const displayPeak = peak == null ? Number(sender.peakMbps) || 0 : peak;
    const pct = !ppsMode && receiverStatsAvailable && target
      ? (report && !reverse && report.serverAchievementPct != null
        ? Number(report.serverAchievementPct)
        : avg / target * 100)
      : null;
    const ratio = receiverStatsAvailable
      ? (report && report.receiveRatioPct != null
        ? Number(report.receiveRatioPct)
        : (submittedBytes > 0 ? Number(receivedBytes) / submittedBytes * 100 : null))
      : null;
    const submittedPps = ppsMode && report
      ? (speedtestOptionalNumber(report.submittedPps) != null
        ? speedtestOptionalNumber(report.submittedPps)
        : (Number(report.seconds) > 0 && speedtestOptionalNumber(report.submittedPackets) != null
          ? speedtestOptionalNumber(report.submittedPackets) / Number(report.seconds)
          : null))
      : null;
    const receiverSeconds = ppsMode && receiverStatsAvailable ? speedtestOptionalNumber(receiver.seconds) : null;
    const uniqueReceived = ppsMode && receiver.udp ? speedtestOptionalNumber(receiver.udp.uniqueReceived) : null;
    const receivedPps = uniqueReceived != null && receiverSeconds > 0
      ? uniqueReceived / receiverSeconds
      : null;
    const ppsAchievementPct = targetPps && receivedPps != null
      ? Number((receivedPps / targetPps * 100).toFixed(1))
      : null;
    const udpBurst = ppsMode && report ? speedtestOptionalNumber(report.udpBurst) : null;
    const udpWindow = ppsMode && report ? speedtestOptionalNumber(report.udpWindow) : null;
    const adaptive = ppsMode && report && report.adaptive != null ? report.adaptive !== false : null;
    const udpAdaptive = ppsMode && report && report.udpAdaptive ? report.udpAdaptive : null;
    const rtt = report && report.rtt
      ? (role === 'server' ? (report.rtt.server || report.rtt.client) : (report.rtt.client || report.rtt.server))
      : null;
    const localSide = role === 'server'
      ? (reverse ? '发送端 · 服务端' : '接收端 · 服务端')
      : (reverse ? '接收端 · 客户端' : '发送端 · 客户端');
    return { send, recv, sender, receiver, reverse, role, localSide, receiverStatsAvailable,
      protocol, ppsMode, target, paced: target != null, targetPps, submittedPps, receivedPps, ppsAchievementPct,
      udpBurst, udpWindow, adaptive, udpAdaptive, sendMbps, recvMbps, avg, displayAvg, peak, displayPeak,
      pct, ratio, rtt, submittedBytes, sentBytes, receivedBytes };
  }

  /* 结果摘要：页面结果卡和报告弹窗共用同一套结构与文案，避免两处口径打架。 */
  /* iperf3 风格的逐区间控制台表：每条流一行 + 合计 SUM 行，
     TCP 末列给重传 Retr（取不到显示 “-”），预热（-O）区间整行淡化并标注。 */
  function speedtestIntervalTable(report) {
    const rows = Array.isArray(report.intervals) ? report.intervals : [];
    if (!rows.length) return '';
    const isTcp = String(report.protocol || '').toLowerCase() === 'tcp';
    const windows = new Map();
    for (const r of rows) {
      const key = String(r.start);
      if (!windows.has(key)) windows.set(key, []);
      windows.get(key).push(r);
    }
    const body = [];
    for (const group of windows.values()) {
      group.sort((a, b) => (a.stream === 'SUM' ? 1 : 0) - (b.stream === 'SUM' ? 1 : 0) ||
        (Number(a.stream) || 0) - (Number(b.stream) || 0));
      for (const r of group) {
        const isSum = r.stream === 'SUM';
        const id = isSum ? 'SUM' : String(Number(r.stream) + 1);
        const interval = Number(r.start).toFixed(2) + '-' + Number(r.end).toFixed(2) + ' sec';
        const cls = 'speedtest-iv-row' + (isSum ? ' sum' : '') + (r.omitted ? ' omitted' : '');
        const retr = isTcp ? (r.retr == null ? '-' : esc(String(r.retr))) : '';
        body.push('<tr class="' + cls + '">' +
          '<td class="mono">[' + esc(id) + ']</td>' +
          '<td class="mono">' + esc(interval) + (r.omitted ? ' <em>预热</em>' : '') + '</td>' +
          '<td class="mono">' + esc(bytesText(Number(r.bytes) || 0)) + '</td>' +
          '<td class="mono">' + speedtestRate(r.mbps) + ' Mbps</td>' +
          (isTcp ? '<td class="mono">' + retr + '</td>' : '') +
          '</tr>');
      }
    }
    const head = '<tr><th>ID</th><th>Interval</th><th>Transfer</th><th>Bitrate</th>' +
      (isTcp ? '<th>Retr</th>' : '') + '</tr>';
    const omit = Number(report.omit) || 0;
    const caption = '逐区间统计' + (omit > 0 ? ' · 前 ' + omit + ' s 为预热（-O），不计入平均' : '') +
      (report.reverse ? ' · 反向（-R）' : '');
    return '<div class="speedtest-intervals">' +
      '<div class="speedtest-intervals-title">' + esc(caption) + '</div>' +
      '<div class="speedtest-intervals-scroll"><table class="speedtest-iv-table">' +
      '<thead>' + head + '</thead><tbody>' + body.join('') + '</tbody></table></div>' +
      '</div>';
  }

  function speedtestSummaryHtml(report) {
    if (!report) return '';
    const v = speedtestReportView(report);
    const paced = v.paced;
    const tone = speedtestTone(v.pct);
    const ppsTone = speedtestPpsTone(v.ppsAchievementPct);
    const maxValue = Math.max(v.sendMbps, v.recvMbps || 0, v.displayAvg, v.target || 0, 0.0001);
    const maxPps = Math.max(v.submittedPps || 0, v.receivedPps || 0, v.targetPps || 0, 1);
    const adaptiveWindow = v.udpAdaptive && v.udpAdaptive.finalWindow != null
      ? speedtestOptionalNumber(v.udpAdaptive.finalWindow)
      : v.udpWindow;
    const initialWindow = v.udpAdaptive ? speedtestOptionalNumber(v.udpAdaptive.initialWindow) : null;
    const adaptiveChanges = v.udpAdaptive && v.udpAdaptive.changes != null
      ? speedtestOptionalNumber(v.udpAdaptive.changes)
      : speedtestOptionalNumber(report.adaptiveChanges);
    const when = report.finishedAt ? new Date(report.finishedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
    /* 主读数优先取接收端；服务端反向报告没有客户端实收统计时只展示本机发送侧。 */
    const reverse = v.reverse;
    const peak = v.displayPeak;
    const side = v.receiverStatsAvailable
      ? (reverse ? '接收端 · 客户端' : '接收端 · 服务端')
      : '发送端 · 服务端';
    const sendLabel = reverse
      ? (v.role === 'server' ? '本机发送' : '对端发送')
      : (v.role === 'server' ? '对端发送' : '本机发送');
    const recvLabel = reverse
      ? (v.role === 'server' ? '对端接收' : '本机接收')
      : (v.role === 'server' ? '本机接收' : '对端接收');

    const tags = '<span class="badge">' + esc(String(report.protocol || '').toUpperCase()) + '</span>' +
      (reverse ? '<span class="badge accent">反向 -R</span>' : '') +
      (v.ppsMode
        ? '<span class="badge accent">pps 开环压测</span>'
        : (paced
          ? '<span class="badge accent">定额限速 ' + esc(speedtestRate(v.target)) + ' Mbps</span>'
          : '<span class="badge">极限压测</span>')) +
      (v.ppsMode
        ? (v.ppsAchievementPct != null
          ? '<span class="badge ' + ppsTone + '">' + speedtestPpsToneLabel(v.ppsAchievementPct) + ' · 达成 ' + speedtestPctText(v.ppsAchievementPct) + '%</span>'
          : '')
        : (v.pct != null ? '<span class="badge ' + tone + '">' + speedtestToneLabel(v.pct) + ' · 达成 ' + speedtestPctText(v.pct) + '%</span>' : ''));

    let compare = '';
    if (v.ppsMode) {
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">目标 pps · 比较基准</span>' +
        '<span class="speedtest-compare-track"><span class="target" style="width:' + speedtestBarWidth(v.targetPps, maxPps).toFixed(1) + '%"></span></span>' +
        '<span class="speedtest-compare-value mono">' + speedtestPps(v.targetPps) + ' <i>pps</i></span></div>';
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">提交 pps</span>' +
        '<span class="speedtest-compare-track"><span class="send" style="width:' + speedtestBarWidth(v.submittedPps, maxPps).toFixed(1) + '%"></span></span>' +
        '<span class="speedtest-compare-value mono">' + speedtestPps(v.submittedPps) + ' <i>pps</i></span></div>';
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">' + recvLabel + ' pps</span>' +
        '<span class="speedtest-compare-track"><span class="recv" style="width:' + speedtestBarWidth(v.receivedPps, maxPps).toFixed(1) + '%"></span></span>' +
        '<span class="speedtest-compare-value mono">' + speedtestPps(v.receivedPps) + ' <i>pps</i>' +
        (v.ppsAchievementPct != null ? '<em class="' + ppsTone + '">目标达成 ' + speedtestPctText(v.ppsAchievementPct) + '%</em>' : '') + '</span></div>';
    } else if (v.target) {
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">目标码率</span>' +
        '<span class="speedtest-compare-track"><span class="target" style="width:' + speedtestBarWidth(v.target, maxValue).toFixed(1) + '%"></span></span>' +
        '<span class="speedtest-compare-value mono">' + speedtestRate(v.target) + ' <i>Mbps</i></span></div>';
    }
    compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">' + sendLabel + '</span>' +
      '<span class="speedtest-compare-track"><span class="send" style="width:' + speedtestBarWidth(v.sendMbps, maxValue).toFixed(1) + '%"></span></span>' +
      '<span class="speedtest-compare-value mono">' + speedtestRate(v.sendMbps) + ' <i>Mbps</i></span></div>';
    if (v.receiverStatsAvailable) {
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">' + recvLabel + '</span>' +
        '<span class="speedtest-compare-track"><span class="recv" style="width:' + speedtestBarWidth(v.recvMbps, maxValue).toFixed(1) + '%"></span></span>' +
        '<span class="speedtest-compare-value mono">' + speedtestRate(v.recvMbps) + ' <i>Mbps</i>' +
        (v.pct != null ? '<em class="' + tone + '">' + speedtestSigned(v.pct - 100) + '%</em>' : '') +
        (v.ratio != null ? '<em class="' + (v.ratio >= 99 ? 'ok' : v.ratio >= 90 ? 'warn' : 'danger') + '">收 ' + speedtestPctText(v.ratio) + '%</em>' : '') + '</span></div>';
    } else {
      compare += '<div class="speedtest-compare-row"><span class="speedtest-compare-label">' + recvLabel + '</span>' +
        '<span class="speedtest-compare-value mono">统计不可用</span></div>';
    }

    const notes = [];
    if (report.error) notes.push({ tone: 'danger', text: report.error });
    if (!v.receiverStatsAvailable) {
      notes.push({ tone: 'warn', text: '该服务端反向报告只包含本机发送统计，没有客户端实收回报；当前读数不是接收吞吐，不能据此判断链路容量。' });
    } else if (v.ppsMode) {
      notes.push({
        tone: ppsTone === 'plain' ? 'info' : ppsTone,
        text: 'UDP pps 为开环极限压测，目标 ' + speedtestPps(v.targetPps) + ' pps 只是比较基准，不是严格限速上限；' +
          '接收端唯一实收 ' + speedtestPps(v.receivedPps) + ' pps，目标达成 ' +
          (v.ppsAchievementPct == null ? '—' : speedtestPctText(v.ppsAchievementPct) + '%') +
          '。Mbps 仅表示实收吞吐，不作为目标或码率达成率。'
      });
    } else if (v.target) {
      const dev = v.pct - 100;
      notes.push({
        tone,
        text: '目标 ' + speedtestRate(v.target) + ' Mbps，接收端实测平均 ' + speedtestRate(v.avg) + ' Mbps，偏差 ' +
          speedtestSigned(dev) + '%。' + (tone === 'ok' ? '接收吞吐贴近目标；提交量与实收量分别统计。' : '')
      });
      if (Number.isFinite(v.pct) && v.pct > 103) {
        notes.push({
          tone: 'danger',
          text: '实测明显高于目标，说明这次并没有真正按定额发包：要么启动时走的是极限压测，要么对端是旧版 NetDeck（旧版服务端不按限速口径回报）。' +
            '把两端升到同一版本、确认模式为定额限速后复测。'
        });
      } else if (tone === 'warn' || tone === 'danger') {
        notes.push({ tone: 'warn', text: '先降低目标码率复测；仍不达标时检查网卡协商速率、CPU 占用和其他占带宽的程序。' });
      }
    } else {
      notes.push({ tone: 'info', text: '极限压测未设目标码率，' + speedtestRate(v.avg) + ' Mbps 是接收端在当前条件下测到的吞吐。' });
    }
    if (v.ratio != null && v.submittedBytes > 0 && v.receivedBytes > 0) {
      notes.push({
        tone: v.ratio >= 99 ? 'ok' : v.ratio >= 90 ? 'warn' : 'danger',
        text: '发送端提交 ' + bytesText(v.submittedBytes) + '，接收端实收 ' + bytesText(v.receivedBytes) +
          '（' + speedtestPctText(v.ratio) + '%）。' +
          (v.ratio >= 99 ? '两端提交与实收基本一致。' : v.ratio >= 90 ? '差值来自链路丢包或统计误差。' : '大量数据未到达，请检查丢包与链路拥塞。')
      });
    }
    if (v.receiverStatsAvailable && v.receiver.udp) {
      const udp = v.receiver.udp;
      const loss = Number(udp.lossPct) || 0;
      const duplicates = Number(udp.duplicates) || 0;
      const reordered = Number(udp.reordered != null ? udp.reordered : udp.outOfOrder) || 0;
      notes.push({
        tone: loss <= 0.01 ? 'ok' : loss <= 1 ? 'warn' : 'danger',
        text: 'UDP 唯一接收 ' + (udp.uniqueReceived != null ? udp.uniqueReceived : udp.packets) +
          ' / ' + udp.expectedPackets + ' 包，丢包 ' + loss.toFixed(3) + '%（' + udp.lostPackets +
          ' 包），重复 ' + duplicates + ' 包（不计入吞吐或丢包），乱序 ' + reordered + ' 包，抖动 ' + udp.jitterMs + ' ms。'
      });
    }
    if (v.rtt && v.rtt.samples) {
      notes.push({
        tone: 'info',
        text: '应用层往返时延平均 ' + speedtestMs(v.rtt.avg) + ' ms（最小 ' + speedtestMs(v.rtt.min) +
          '，P95 ' + speedtestMs(v.rtt.p95) + '，' + v.rtt.samples + ' 次采样），不含数据流排队。'
      });
    }

    const facts = [
      ['本机角色', v.localSide],
      ['协议 / 模式', String(report.protocol || '').toUpperCase() + ' · ' +
        (v.ppsMode ? 'pps 开环压测' : (paced ? '定额限速' : '极限压测')) + (report.reverse ? ' · 反向 -R' : '')],
      ['测试时长', speedtestRate(report.seconds, 1) + ' s' + (report.requestedDuration ? ' · 计划 ' + report.requestedDuration + ' s' : '')],
      ['总数据量', v.receiverStatsAvailable ? bytesText(v.receivedBytes) + '（接收端实收）' : '接收端统计不可用'],
      ['应用层字节', '提交 ' + bytesText(v.submittedBytes) + ' · 回执 ' + bytesText(v.sentBytes) + ' · 实收 ' +
        (v.receiverStatsAvailable ? bytesText(v.receivedBytes) : '不可用')],
      ['峰值带宽', speedtestRate(peak) + ' Mbps' + (v.receiverStatsAvailable ? '（接收端）' : '（本机发送）')],
      ['时延 RTT', v.rtt && v.rtt.samples ? speedtestMs(v.rtt.avg) + ' ms · P95 ' + speedtestMs(v.rtt.p95) : '—']
    ];
    /* 链路摘要与抓包直接对得上：MTU 决定单个报文会不会被 IP 分片，时钟差解释
       “为什么 sentAt 与抓包时间轴整体平移”。两者都只在能算出来时才占一行。 */
    if (report.link && Number(report.link.mtu) > 0) {
      const link = report.link;
      const via = { route: '按路由表', subnet: '按同网段地址', local: '按活动网卡', none: '未判定' }[link.source] || '未判定';
      facts.push(['本机链路 · MTU', '出接口 ' + (link.iface || '—') + ' · MTU ' + link.mtu +
        ' · 推算 MSS ' + (link.mss == null ? '—' : link.mss) + ' · UDP 单包上限 ' +
        (link.udpPayloadMax == null ? '—' : link.udpPayloadMax) + ' 字节（' + via + '）']);
      const cap = Number(link.udpPayloadMax) > 0 ? Number(link.udpPayloadMax) : Number(link.mtu) - 28;
      if (String(report.protocol || '').toLowerCase() === 'udp' && Number(report.blockSize) > cap) {
        facts.push(['UDP 分片风险', '单块 ' + report.blockSize + ' 字节加 28 字节头部已超 MTU ' + link.mtu +
          '，会被 IP 分片；降到 ' + cap + ' 以下再测']);
      }
    }
    const clockOffset = v.rtt && v.rtt.clockOffset && v.rtt.clockOffset.samples ? v.rtt.clockOffset : null;
    if (clockOffset) {
      facts.push(['两端时钟差', (Number(clockOffset.median) > 0 ? '+' : '') + Math.round(Number(clockOffset.median)) +
        ' ms（对端减本机） · ' + clockOffset.samples + ' 样本 · 跨度 ' + speedtestMs(clockOffset.spread) + ' ms']);
      /* 抓包时最常见的误读：把两端时钟差当成“测速有 1.9 秒空转”。这里一次说清。 */
      notes.push({
        tone: Number(clockOffset.spread) > 200 ? 'warn' : 'info',
        text: '两端系统时钟相差约 ' + Math.round(Number(clockOffset.median)) + ' ms，是两台机器各自时钟的差值：' +
          '它不影响抖动（RFC 3550 取相邻间隔之差，常量偏移自动抵消）也不影响 RTT（只用单端时钟）。' +
          '抓包里看到“发送时间比本机时间轴早/晚同样一截”属正常，别当成发包空转。' +
          (Number(clockOffset.spread) > 200 ? ' 本次观测跨度偏大，多半是测速期间有 NTP 步进或控制通道排队。' : '')
      });
    }
    if (v.ppsMode) {
      facts.push(['目标 pps', speedtestPps(v.targetPps) + ' pps · 比较基准，非严格上限']);
      facts.push(['提交 / 接收 pps', speedtestPps(v.submittedPps) + ' / ' + speedtestPps(v.receivedPps) + ' pps']);
      facts.push(['pps 目标达成率', v.ppsAchievementPct == null ? '—' : speedtestPctText(v.ppsAchievementPct) + '%']);
      const windowText = initialWindow != null && adaptiveWindow != null
        ? initialWindow + ' → ' + adaptiveWindow
        : speedtestRate(adaptiveWindow);
      facts.push([v.adaptive === false ? 'UDP 发送窗口' : 'UDP 自适应窗口',
        windowText + ' 包 · 调整 ' + (adaptiveChanges == null ? '—' : adaptiveChanges) + ' 次' +
        (v.adaptive === false ? ' · 自适应关闭' : '') +
        (v.udpBurst != null ? ' · 突发 ' + v.udpBurst + ' 包' : '') +
        (v.udpAdaptive && v.udpAdaptive.lastReason ? ' · 最近原因 ' + v.udpAdaptive.lastReason : '')]);
    }
    if (Number(report.omit) > 0) facts.push(['预热 -O', '前 ' + report.omit + ' s 不计入本机测量段均值']);
    if (report.measuredAvgMbps != null) facts.push(['本机测量段均值', speedtestRate(report.measuredAvgMbps) + ' Mbps · ' + v.localSide]);
    if (String(report.protocol || '').toLowerCase() === 'tcp') {
      facts.push(['重传 Retr', report.retransmits == null ? '—（无平台计数器）' : String(report.retransmits) + ' 段']);
    }

    return '<div class="speedtest-summary">' +
      '<div class="speedtest-result-hero">' +
        '<div class="speedtest-result-main">' +
          '<div class="speedtest-result-label">' + (v.receiverStatsAvailable ? '平均带宽 · ' : '发送平均 · ') + side +
            (v.receiverStatsAvailable ? '' : ' · 接收统计不可用') + '</div>' +
          '<div class="speedtest-result-value">' + speedtestRate(v.displayAvg) + '<span>Mbps</span></div>' +
          '<div class="speedtest-result-tags">' + tags + '</div>' +
        '</div>' +
        '<div class="speedtest-result-side">' +
          '<div class="speedtest-result-time">' + esc(when) + '</div>' +
          '<div class="speedtest-result-meta">' + esc(String(report.protocol || '').toUpperCase()) + ' · ' +
            esc(report.parallel || 0) + ' 流 · 提交 ' + esc(bytesText(v.submittedBytes)) +
            ' · 回执 ' + esc(bytesText(v.sentBytes)) +
            ' · 实收 ' + esc(v.receiverStatsAvailable ? bytesText(v.receivedBytes) : '不可用') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="speedtest-compare">' + compare + '</div>' +
      (notes.length ? '<div class="speedtest-result-notes">' + notes.map(n =>
        '<div class="speedtest-note ' + n.tone + '"><span class="speedtest-note-dot"></span><span>' + esc(n.text) + '</span></div>').join('') + '</div>' : '') +
      '<div class="speedtest-facts">' + facts.map(f =>
        '<div class="speedtest-fact"><span>' + esc(f[0]) + '</span><b>' + esc(f[1]) + '</b></div>').join('') + '</div>' +
      speedtestIntervalTable(report) +
    '</div>';
  }

  /* ---------------- 带宽测试：本机链路上下文 ----------------
     测速报告里最常被追问的三件事——走哪个接口出去、这条链路 MTU 多大、单个报文是否
     顶到 MTU——只有本机路由表与网卡快照知道，测速引擎既拿不到也不该为它拉子进程。
     渲染层已经握着这两份缓存，就在这里算一次；算不出来的部分一律标“推算”。 */
  const SPEEDTEST_DEFAULT_PORT = 15201;
  const SPEEDTEST_LEGACY_DEFAULT_PORT = 5201;

  /* 界面显示端口只认这一个口径：配置里 0 或空表示“没填过”，落回默认端口。 */
  function speedtestPortValue(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : SPEEDTEST_DEFAULT_PORT;
  }

  function speedtestAddrFamily(value) {
    const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '').split('%')[0];
    if (isIpv4(text)) return 4;
    if (isIpv6(text)) return 6;
    return 0;
  }

  /* 用乘法而不是位运算：>>> 会把数当成 32 位有符号数，224.0.0.0 之类的地址会变负。 */
  function speedtestIpv4Value(value) {
    const m = IPV4_RE.exec(String(value == null ? '' : value).trim());
    if (!m) return null;
    return (Number(m[1]) * 256 + Number(m[2])) * 65536 + Number(m[3]) * 256 + Number(m[4]);
  }

  function speedtestPrefixLength(row) {
    const direct = Number(row && row.prefixLength);
    if (Number.isFinite(direct) && direct >= 0) return Math.min(128, Math.max(0, Math.round(direct)));
    const mask = String((row && row.mask) || '').trim();
    const slash = mask.match(/^\/(\d{1,3})$/);
    if (slash) return Math.min(128, Number(slash[1]));
    if (!isIpv4(mask)) return 0;
    return mask.split('.').reduce((bits, part) => bits + ((Number(part).toString(2).match(/1/g) || []).length), 0);
  }

  /* 路由行族别：family 字段最准，没有就按目标地址里有没有冒号判断（与主进程同口径）。 */
  function speedtestRouteFamily(row) {
    return Number(row && row.family) === 6 || String((row && row.dest) || '').indexOf(':') >= 0 ? 6 : 4;
  }

  /* IPv4 走最长前缀匹配；IPv6 只认默认路由——地址要按位比 128 位，用字符串前缀糊弄
     会把 fe80::/10 匹到别的链路上去，宁可少给一条链路提示也不给错的。 */
  function speedtestMatchRoute(routes, host) {
    const family = speedtestAddrFamily(host);
    const want = family === 6 ? 6 : 4;
    const target = want === 4 ? speedtestIpv4Value(host) : null;
    let best = null;
    let bestPrefix = -1;
    for (const row of routes) {
      if (!row || row.state === 'down' || speedtestRouteFamily(row) !== want) continue;
      const prefix = Math.min(want === 6 ? 128 : 32, speedtestPrefixLength(row));
      if (want === 6) {
        if (prefix !== 0) continue;
      } else if (target != null && prefix > 0) {
        const dest = speedtestIpv4Value(row.dest);
        if (dest == null) continue;
        const size = Math.pow(2, 32 - prefix);
        if (Math.floor(dest / size) !== Math.floor(target / size)) continue;
      } else if (target == null && prefix > 0) {
        continue;
      }
      const better = prefix > bestPrefix ||
        (prefix === bestPrefix && best && Number(row.metric) < Number(best.metric));
      if (better) { best = row; bestPrefix = prefix; }
    }
    return best;
  }

  /* 目标落在哪个网段，就认定从那块网卡出去：这是没有完整路由表时唯一可靠的判据。 */
  function speedtestMatchSubnet(adapters, host) {
    const target = speedtestIpv4Value(host);
    if (target == null) return null;
    for (const a of adapters) {
      if (!a || a.state === 'down') continue;
      const rows = Array.isArray(a.ipv4) ? a.ipv4 : [];
      for (const row of rows) {
        const local = speedtestIpv4Value(row && row.ip);
        const prefix = Math.min(32, speedtestPrefixLength(row));
        if (local == null || prefix <= 0 || prefix >= 32) continue;
        const size = Math.pow(2, 32 - prefix);
        if (Math.floor(local / size) === Math.floor(target / size)) return a;
      }
    }
    return null;
  }

  /* 返回 { iface, ifIndex, mtu, family, source, gateway, mss, udpPayloadMax,
     frameBytes, fragmentRisk }；source 为 none 时结论只能当猜测看。 */
  function speedtestLinkHint(state) {
    const cfg = ((state || {}).speedtest || {}).config || {};
    const target = String(cfg.host || '').trim();
    const stack = String(((state || {}).settings || {}).ipStack || 'v4');
    const targetFamily = speedtestAddrFamily(target);
    const family = targetFamily || (stack === 'v6' ? 6 : 4);
    const ipHeader = family === 6 ? 40 : 20;
    const routes = Array.isArray((state || {}).routes) ? state.routes : [];
    const adapters = Array.isArray((state || {}).adapters) ? state.adapters : [];
    const route = speedtestMatchRoute(routes, target);
    let adapter = null;
    let source = 'none';
    if (route) {
      adapter = adapters.find(a => a && Number(a.ifIndex) && Number(a.ifIndex) === Number(route.ifIndex)) ||
        adapters.find(a => a && a.short && a.short === route.iface) || null;
      if (adapter) source = 'route';
      else if (!adapters.length) source = 'route';
    }
    if (!adapter) {
      adapter = speedtestMatchSubnet(adapters, target);
      if (adapter) source = 'subnet';
    }
    if (!adapter) {
      adapter = adapters.find(a => a && a.state === 'up' && (speedtestAddrFamily(a.ip) || speedtestAddrFamily(a.ipv6)) > 0) || null;
      if (adapter) source = source === 'none' ? 'local' : source;
    }
    const mtu = Math.round(Number(adapter && adapter.mtu) || 0);
    const udpBlock = Math.round(Number(cfg.udpBlock) || 1472);
    return {
      iface: String((adapter && (adapter.short || adapter.name)) || (route && route.iface) || (target ? '' : '本机默认路由')).slice(0, 80),
      ifIndex: Number((adapter && adapter.ifIndex) || (route && route.ifIndex)) || 0,
      mtu: mtu > 0 ? mtu : 1500,
      mtuKnown: mtu > 0,
      family,
      source,
      gateway: String((route && route.gateway) || '').slice(0, 60),
      mss: (mtu > 0 ? mtu : 1500) - ipHeader - 20,
      udpPayloadMax: (mtu > 0 ? mtu : 1500) - ipHeader - 8,
      frameBytes: udpBlock + ipHeader + 8,
      fragmentRisk: family !== 6 && udpBlock + ipHeader + 8 > (mtu > 0 ? mtu : 1500)
    };
  }

  function speedtestLinkSummary(state) {
    const hint = speedtestLinkHint(state);
    const path = { route: '路由表最长前缀匹配', subnet: '同网段本机地址', local: '本机首个活动接口', none: '未判定（按默认 1500 估算）' }[hint.source];
    const text = '出接口 ' + (hint.iface || '—') + ' · MTU ' + hint.mtu +
      ' · 推算 MSS ' + hint.mss + ' · UDP 单包上限 ' + hint.udpPayloadMax + ' 字节（' + path + '）';
    return { hint, text, warn: hint.fragmentRisk };
  }

  window.NetDeckSpeedtestSummary = speedtestSummaryHtml;
  /* 回归测试与主进程都要按同一口径读链路提示，避免各写一份匹配逻辑。 */
  window.NetDeckSpeedtestLinkHint = speedtestLinkHint;
  window.NetDeckSpeedtestDefaultPort = SPEEDTEST_DEFAULT_PORT;

  /* 测速页与配置弹窗共用的一份配置口径：角色、协议、节奏、会话上限都从这里派生，
     避免页面摘要和弹窗里的字段读两份状态、说出互相矛盾的配置。 */
  function speedtestConfigContext(state) {
    const st = state.speedtest || {};
    const cfg = st.config || {};
    const srv = st.server || {};
    const role = cfg.role === 'client' ? 'client' : 'server';
    const protocol = cfg.protocol === 'udp' ? 'udp' : 'tcp';
    const mode = cfg.mode === 'throttle' ? 'throttle' : 'full';
    const udpMode = cfg.udpMode === 'pps' ? 'pps' : 'rate';
    const ppsMode = protocol === 'udp' && udpMode === 'pps';
    const parallel = Math.min(8, Math.max(1, Number(cfg.parallel) || 1));
    const bitrate = Math.max(1, Number(cfg.bitrate) || 100);
    const udpPps = Math.round(Math.min(20000000, Math.max(1, Number(cfg.udpPps) || 100000)));
    const udpBurst = Math.round(Math.min(256, Math.max(1, Number(cfg.udpBurst) || 32)));
    const udpWindow = Math.round(Math.min(256, Math.max(16, Number(cfg.udpWindow) || 256)));
    const adaptive = cfg.adaptive !== false;
    /* paced 与码率目标同口径：TCP 仅 throttle，UDP 仅 rate；pps 开环不设 Mbps 目标。 */
    const paced = role === 'client' &&
      ((protocol === 'udp' && udpMode === 'rate') || (protocol === 'tcp' && mode === 'throttle'));
    const peers = Array.isArray(srv.peers) ? srv.peers : [];
    /* 会话上限由配置决定，0 = 不限制：几十个客户端并发压测中间设备时不该被软件拦下。 */
    const sessionLimit = Math.max(0, Number(srv.maxSessions != null ? srv.maxSessions : cfg.maxSessions) || 0);
    const udpSummary = ' · 突发 ' + udpBurst + ' 包 · 窗口 ' + udpWindow + (adaptive ? '' : ' · 自适应关闭');
    const configSummary = role === 'server'
      ? '监听 ' + bracketHost(cfg.bind || '0.0.0.0') + ':' + speedtestPortValue(cfg.port) + ' · TCP + UDP · ' +
        (sessionLimit > 0 ? '最多 ' + sessionLimit + ' 路会话' : '会话数不限')
      : (cfg.host ? '目标 ' + bracketHost(cfg.host) + ':' + speedtestPortValue(cfg.port) : '未填写目标 IP') + ' · ' + protocol.toUpperCase() +
        ' · ' + (cfg.duration || 10) + ' s · ' + parallel + ' 流 · ' +
        (ppsMode
          ? 'pps 开环压测 · 目标 ' + udpPps + ' pps' + udpSummary
          : (paced ? '定额 ' + bitrate + ' Mbps' + (protocol === 'udp' ? ' · 码率 pacing' + udpSummary : '') : '极限压测'));
    /* 链路摘要单独给两个字段：配置摘要文案要保持稳定（历史断言与导出都靠它），
       界面另起一行显示 MTU 与分片风险。 */
    const linkInfo = speedtestLinkSummary(state);
    return { st, cfg, srv, role, protocol, mode, udpMode, ppsMode, parallel, bitrate, udpPps,
      udpBurst, udpWindow, adaptive, paced, peers, sessionLimit, configSummary,
      link: linkInfo.hint, linkText: linkInfo.text, linkWarn: linkInfo.warn };
  }

  /* 弹窗里随输入即时变化的派生文案：并发流数与限速预算。输入框本身沿用 data-role，
     由 app.js 的统一 change 处理写回配置，这里只负责把说明文字刷新到最新值。 */
  Pages.speedtestConfigHints = function (state) {
    const ctx = speedtestConfigContext(state);
    const parallelText = ctx.parallel + ' 流';
    const budgetText = ctx.protocol === 'udp'
      ? (ctx.ppsMode
        ? ('UDP pps 开环压测：目标 ' + ctx.udpPps + ' pps 仅作为接收端唯一实收 pps 的比较基准，不是严格上限；' +
          '以 ' + ctx.udpBurst + ' 包突发、初始 ' + ctx.udpWindow + ' 包在途窗口连续提交，不按 Mbps 配额配速。' +
          (ctx.adaptive ? '自适应窗口会按发送错误与接收丢包反馈调整。' : '自适应窗口已关闭，测试期间保持固定窗口。'))
        : ('UDP 码率 pacing：目标 ' + ctx.bitrate + ' Mbps = ' + Math.round(ctx.bitrate * 1e6 / 8).toLocaleString('en-US') +
          ' 字节/秒；按并发均分后每 10 ms 窗口每条流 ' + speedtestBudget(ctx.bitrate, ctx.parallel) +
          ' 字节，每次最多突发 ' + ctx.udpBurst + ' 包、在途窗口 ' + ctx.udpWindow + ' 包。最终以接收端实收吞吐为准。'))
      : (ctx.mode === 'throttle'
        ? ('目标 Bytes/s = 目标 Mbps × 10⁶ ÷ 8 = ' + Math.round(ctx.bitrate * 1e6 / 8).toLocaleString('en-US') +
          ' 字节/秒；按并发均分后每 10 ms 窗口每条流 ' + speedtestBudget(ctx.bitrate, ctx.parallel) + ' 字节，用完预算才让出事件循环。')
        : 'TCP 极限压测：连续写入直到内核发送缓冲区消化不过来才让路。可写队列高水位设为 4 MB，只有队列堆满才等一次 drain —— 发送管道里始终有多块数据在途，内核不会每隔几毫秒被抽干一次。');
    return { parallelText, budgetText };
  };

  /* 测速配置弹窗的全部字段。页面上的“测速配置”按钮打开它，所有改动沿用原有的
     data-role 选择器即时写回配置，不额外引入“保存”这一步。 */
  Pages.speedtestConfigModal = function (state) {
    const ctx = speedtestConfigContext(state);
    const cfg = ctx.cfg;
    const role = ctx.role;
    const protocol = ctx.protocol;
    const mode = ctx.mode;
    const udpMode = ctx.udpMode;
    const ppsMode = ctx.ppsMode;
    const parallel = ctx.parallel;
    const bitrate = ctx.bitrate;
    const udpPps = ctx.udpPps;
    const udpBurst = ctx.udpBurst;
    const udpWindow = ctx.udpWindow;
    const adaptive = ctx.adaptive;
    const paced = ctx.paced;
    const sessionLimit = ctx.sessionLimit;
    const linkText = ctx.linkText;
    const linkWarn = ctx.linkWarn;
    const hints = Pages.speedtestConfigHints(state);

    const roleSwitch = '<div class="segmented speedtest-seg">' +
      '<button class="' + (role === 'server' ? 'active' : '') + '" data-action="speedtest-role" data-value="server">' + icon('server') + '作为服务端 (Server)</button>' +
      '<button class="' + (role === 'client' ? 'active' : '') + '" data-action="speedtest-role" data-value="client">' + icon('upload') + '作为客户端 (Client)</button>' +
      '</div>';
    const protoSwitch = '<div class="segmented speedtest-seg">' +
      '<button class="' + (protocol === 'tcp' ? 'active' : '') + '" data-action="speedtest-protocol" data-value="tcp">TCP</button>' +
      '<button class="' + (protocol === 'udp' ? 'active' : '') + '" data-action="speedtest-protocol" data-value="udp">UDP</button>' +
      '</div>';
    const modeSwitch = '<div class="segmented speedtest-seg">' +
      '<button class="' + (mode === 'full' ? 'active' : '') + '" data-action="speedtest-mode" data-value="full">' + icon('zap') + '极限压测 (Full Speed)</button>' +
      '<button class="' + (mode === 'throttle' ? 'active' : '') + '" data-action="speedtest-mode" data-value="throttle">' + icon('sliders') + '定额限速 (Throttled)</button>' +
      '</div>';
    const udpModeSwitch = '<div class="segmented speedtest-seg">' +
      '<button class="' + (udpMode === 'rate' ? 'active' : '') + '" data-action="speedtest-udpmode" data-value="rate">' + icon('sliders') + '码率 pacing (Rate)</button>' +
      '<button class="' + (udpMode === 'pps' ? 'active' : '') + '" data-action="speedtest-udpmode" data-value="pps">' + icon('zap') + 'pps 开环压测</button>' +
      '</div>';
    const rateFields = '<div class="field span-full" style="margin-top:12px"><div class="label-row"><label class="label">目标码率</label>' +
      '<span class="xs muted">' + (mode === 'throttle' ? '快捷档位' : (protocol === 'udp' ? 'UDP 码率 pacing' : '当前为极限压测，档位不生效')) + '</span></div>' +
      '<div class="row wrap" style="gap:6px">' +
        SPEEDTEST_PRESETS.map(v => '<button class="chip ' + (Number(cfg.bitrate) === v && paced ? 'active' : '') + '" data-action="speedtest-preset" data-mbps="' + v + '"' +
          (paced ? '' : ' disabled') + '>' + v + ' Mbps</button>').join('') +
        '<span class="input-suffix" style="width:150px"><input class="input mono" data-role="speedtest-bitrate" value="' + esc(bitrate) + '"' +
          (paced ? '' : ' disabled') + '><span class="suffix">Mbps</span></span>' +
      '</div>' +
      '<div class="help-text" style="margin-top:6px" data-speedtest-budget>' + esc(hints.budgetText) + '</div>' +
    '</div>';
    const udpFields = '<div class="form-grid" style="margin-top:12px">' +
      (ppsMode
        ? '<div class="field span-full"><label class="label">目标 pps</label>' +
          '<div class="input-suffix"><input class="input mono" data-role="speedtest-udppps" min="1" max="20000000" step="1" value="' + esc(udpPps) + '" inputmode="numeric" autocomplete="off" spellcheck="false"><span class="suffix">pps</span></div>' +
          '<div class="help-text" style="margin-top:5px">1–20,000,000 pps。开环压测会持续提交数据报，目标 pps 只用于和接收端唯一实收 pps 比较，不是严格上限，也不设 Mbps 目标。</div></div>'
        : '') +
      '<div class="field"><label class="label">UDP 突发包数</label>' +
        '<div class="input-suffix"><input class="input mono" data-role="speedtest-udpburst" min="1" max="256" step="1" value="' + esc(udpBurst) + '" inputmode="numeric" autocomplete="off" spellcheck="false"><span class="suffix">包</span></div>' +
        '<div class="help-text" style="margin-top:5px">1–256 包。控制单个发送批次的大小，避免过高突发挤爆接收端缓冲区。</div></div>' +
      '<div class="field"><label class="label">UDP 在途窗口</label>' +
        '<div class="input-suffix"><input class="input mono" data-role="speedtest-udpwindow" min="16" max="256" step="1" value="' + esc(udpWindow) + '" inputmode="numeric" autocomplete="off" spellcheck="false"><span class="suffix">包</span></div>' +
        '<div class="help-text" style="margin-top:5px">16–256 包。限制尚未完成发送回调的数据报数量；开启自适应时作为初始窗口。</div></div>' +
      '<div class="field span-full"><label class="label">自适应窗口</label>' +
        '<button class="btn ' + (adaptive ? 'primary' : '') + ' block" style="margin-top:2px" data-action="speedtest-adaptive" role="switch" aria-checked="' + (adaptive ? 'true' : 'false') + '">' +
          (adaptive ? '已开启 · 自动调整在途窗口' : '已关闭 · 保持固定窗口') + '</button>' +
        '<div class="help-text" style="margin-top:5px">' + (adaptive
          ? '根据发送错误与接收端丢包反馈增减窗口，调整次数会写入测试报告。'
          : '关闭后整个测试过程保持设定的 UDP 在途窗口，不自动增减。') + '</div></div>' +
    '</div>';

    const bindChoices = bindAddressChoices(state);
    const bindValue = cfg.bind || '0.0.0.0';
    const bindOptions = ['<option value="0.0.0.0"' + (bindValue === '0.0.0.0' ? ' selected' : '') + '>全部 IPv4 接口 · 0.0.0.0</option>']
      .concat(bindChoices.map(c => '<option value="' + esc(c.ip) + '"' + (c.ip === bindValue ? ' selected' : '') + '>' + esc(c.label) + '</option>'))
      .join('');

    return '<div class="speedtest-config-modal" data-speedtest-config-modal>' +
      '<div class="fieldset-title"><span class="num-tag">01</span>角色与连接</div>' +
      '<div class="field" style="margin-top:10px">' + roleSwitch + '</div>' +
      '<div class="form-grid" style="margin-top:12px">' +
        (role === 'server'
          ? '<div class="field"><label class="label">监听地址</label><select class="select" data-role="speedtest-bind">' + bindOptions + '</select>' +
            '<div class="help-text" style="margin-top:5px">只在本机对应接口的地址上监听；跨网段测试请选“全部 IPv4 接口”。</div></div>'
          : '<div class="field"><label class="label">目标 IP</label>' +
            '<input class="input mono" data-role="speedtest-host" value="' + esc(cfg.host || '') + '" placeholder="例如 192.168.82.32 或 10.0.0.5">' +
            '<div class="help-text" style="margin-top:5px">对端需已启动 NetDeck 测速服务；支持 IPv4 与 IPv6 地址。</div></div>') +
        '<div class="field"><label class="label">' + (role === 'server' ? '监听端口' : '目标端口') + '</label>' +
          '<div class="input-suffix"><input class="input mono" data-role="speedtest-port" type="number" min="1" max="65535" inputmode="numeric" placeholder="' + SPEEDTEST_DEFAULT_PORT + '" value="' + esc(speedtestPortValue(cfg.port)) + '"><span class="suffix">TCP+UDP</span></div>' +
          (Number(cfg.port) === SPEEDTEST_LEGACY_DEFAULT_PORT
            ? '<div class="help-text" style="margin-top:5px">' + icon('alert') + '<span>当前仍是旧默认端口 ' + SPEEDTEST_LEGACY_DEFAULT_PORT +
              '：它是 iperf3 的公认端口，同机跑 iperf3 会抢端口，Wireshark 也会把这里的流量误标成 iPerf3 并报假丢包。' +
              '新装默认已改为 ' + SPEEDTEST_DEFAULT_PORT + '，两端填同一个端口即可。<button class="btn link" data-action="speedtest-default-port">改用 ' + SPEEDTEST_DEFAULT_PORT + '</button></span></div>'
            : '<div class="help-text" style="margin-top:5px">默认 ' + SPEEDTEST_DEFAULT_PORT +
              '（2.9.13 起；此前为 iperf3 占用的 ' + SPEEDTEST_LEGACY_DEFAULT_PORT + '），TCP 与 UDP 同端口分别监听；清空则回到默认。</div>') +
          '</div>' +
        '<div class="field span-full"><label class="label">本机链路</label>' +
          '<div class="mini-note">' + icon(linkWarn ? 'alert' : 'info') + '<span>' + esc(linkText) +
          (linkWarn ? ' · UDP 单块加头部已超过本机 MTU，会被 IP 分片（丢一个片等于丢整个报文），建议下调 UDP 块大小。' : '') +
          '</span></div></div>' +
        '<div class="field"><label class="label">协议</label>' + protoSwitch + '</div>' +
        '<div class="field"><label class="label">测试时长</label>' +
          '<div class="input-suffix"><input class="input mono" data-role="speedtest-duration" value="' + esc(cfg.duration || 10) + '"><span class="suffix">秒</span></div></div>' +
        '<div class="field span-full"><label class="label">并发流数</label>' +
          '<div class="speedtest-slider-row"><input type="range" class="speedtest-slider" min="1" max="8" step="1" value="' + parallel + '" data-role="speedtest-parallel">' +
          '<span class="speedtest-slider-value mono" data-speedtest-parallel-value>' + hints.parallelText + '</span></div>' +
          '<div class="help-text" style="margin-top:5px">每条流一个独立 Socket，用 Promise 并行推进；千兆链路一般需要 4 条以上才能压满。</div></div>' +
        '<div class="field"><label class="label">' + (protocol === 'udp' ? '数据报载荷' : '写入块大小') + '</label>' +
          '<div class="input-suffix"><input class="input mono" data-role="' + (protocol === 'udp' ? 'speedtest-udpblock' : 'speedtest-tcpblock') + '"' +
            ' value="' + (protocol === 'udp' ? esc(cfg.udpBlock || 1472) : Math.round((cfg.tcpBlock || 262144) / 1024)) + '"><span class="suffix">' + (protocol === 'udp' ? '字节' : 'KB') + '</span></div>' +
          '<div class="help-text" style="margin-top:5px">' + (protocol === 'udp'
            ? '预分配的全零缓冲，报文头固定占 22 字节；上限 65485 字节（单个数据报上限）。内容只写一次，发包循环复用同一块内存。'
            : '预分配的全零缓冲，启动时只分配一次并由所有流共享，避免发包循环里反复分配触发 GC 停顿。') + '</div></div>' +
      '</div>' +

      (role === 'client'
        ? '<div class="divider" style="margin:16px 0"></div>' +
          '<div class="fieldset-title"><span class="num-tag">02</span>' +
            (protocol === 'udp' ? 'UDP 发送模式 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· 码率 pacing 或 pps 开环压测</span>' : '发送节奏 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· 极限压测或按码率定额发包</span>') + '</div>' +
          '<div class="field" style="margin-top:10px">' + (protocol === 'udp' ? udpModeSwitch : modeSwitch) + '</div>' +
          (protocol === 'udp'
            ? (ppsMode ? '' : rateFields) + udpFields
            : rateFields) +
          '<div class="divider" style="margin:16px 0"></div>' +
          '<div class="fieldset-title"><span class="num-tag">03</span>iperf3 选项 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· 预热剔除与反向打流</span></div>' +
          '<div class="form-grid" style="margin-top:10px">' +
            '<div class="field"><label class="label">预热时长 (-O)</label>' +
              '<div class="input-suffix"><input class="input mono" data-role="speedtest-omit" value="' + esc(Number(cfg.omit) || 0) + '" inputmode="numeric" autocomplete="off" spellcheck="false"><span class="suffix">秒</span></div>' +
              '<div class="help-text" style="margin-top:5px">前 N 秒的区间标记为预热、不计入平均码率（对应 iperf3 -O）；填 0 表示不预热。</div></div>' +
            '<div class="field"><label class="label">反向测速 (-R)</label>' +
              '<button class="btn ' + (cfg.reverse === true ? 'primary' : '') + ' block" style="margin-top:2px" data-action="speedtest-reverse"' + (protocol === 'udp' ? ' disabled' : '') + '>' +
                (cfg.reverse === true ? '已开启 · 服务端发送' : '关闭 · 客户端发送') + '</button>' +
              '<div class="help-text" style="margin-top:5px">' + (protocol === 'udp'
                ? 'UDP 暂不支持反向，请切换到 TCP 后再开启。'
                : '开启后由服务端泵出数据、本机只接收计数，对应 iperf3 -R。') + '</div></div>' +
          '</div>'
        : '<div class="divider" style="margin:16px 0"></div>' +
          '<div class="fieldset-title"><span class="num-tag">02</span>会话容量 <span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">· 多客户端并发</span></div>' +
          '<div class="form-grid" style="margin-top:10px">' +
            '<div class="field"><label class="label">同时接纳会话上限</label>' +
              '<div class="input-suffix"><input class="input mono" data-role="speedtest-maxsessions"' +
                ' value="' + esc(cfg.maxSessions != null ? cfg.maxSessions : sessionLimit) + '" placeholder="0" inputmode="numeric" autocomplete="off" spellcheck="false">' +
                '<span class="suffix">路</span></div>' +
              '<div class="help-text" style="margin-top:5px">填 <b class="mono">0</b>（默认）表示不限制，几十上百台客户端可同时打流；填正数才作为闸门，超限的新客户端会被明确拒绝而不是静默排队。改动即时生效，无需重启服务。</div></div>' +
          '</div>' +
          '<div class="info-list" style="margin-top:10px">' +
            '<div class="info-row"><span class="k">本机主机名</span><span class="v mono">' + esc(ctx.srv.hostname || '—') + '</span></div>' +
            '<div class="info-row"><span class="k">当前在线会话</span><span class="v mono">' + (ctx.srv.sessions || 0) + (sessionLimit > 0 ? ' / ' + sessionLimit : ' 路 · 不限') + '</span></div>' +
            '<div class="info-row"><span class="k">累计接收</span><span class="v mono">' + esc(bytesText(ctx.srv.totalBytes || 0)) + '</span></div>' +
          '</div>' +
          '<div class="help-text" style="margin-top:7px">每个客户端按 “IP:端口” 独立记账，UDP 再按来源地址分流域；会话数不限时仍按路独立统计，只会在数量较多时自动收窄随事件推送的采样尾巴，避免 IPC 拖慢界面。</div>') +
    '</div>';
  };

  Pages.speedtest = function (state) {
    const ctx = speedtestConfigContext(state);
    const st = ctx.st;
    const cfg = ctx.cfg;
    const srv = ctx.srv;
    const cli = st.client && st.client.running ? st.client : null;
    const role = ctx.role;
    const protocol = ctx.protocol;
    const ppsMode = ctx.ppsMode;
    const parallel = ctx.parallel;
    const bitrate = ctx.bitrate;
    const udpPps = ctx.udpPps;
    const udpBurst = ctx.udpBurst;
    const udpWindow = ctx.udpWindow;
    const paced = ctx.paced;
    /* 本机出接口与 MTU：跑之前就能看到“UDP 单包会不会被分片”。 */
    const link = ctx.link;
    const linkWarn = ctx.linkWarn;
    const peers = ctx.peers;
    /* 引擎在会话很多时只把最活跃的前若干路放进列表，其余路只计入 peerTotal：
       几百路全量波形塞进一次 IPC 会直接拖死渲染。界面必须说清“列表是截断过的”。 */
    const peerTotal = Math.max(Number(srv.peerTotal) || 0, peers.length);
    const peerTruncated = peerTotal > peers.length;
    const selected = peers.filter(p => p && p.id === st.selectedPeer)[0] || null;
    const serverRunning = !!srv.running;
    const busy = role === 'server' ? serverRunning : !!cli;
    const report = st.lastReport || null;
    const history = Array.isArray(st.history) ? st.history.slice(0, SPEEDTEST_HISTORY_LIMIT) : [];
    const selectedCompare = (st && Array.isArray(st.compareIds) ? st.compareIds : [])
      .filter(id => history.some(item => item.id === id)).slice(0, 2);
    const startNote = (cli && cli.error) || st.startError || '';
    /* 会话上限由配置决定，0 = 不限制：几十个客户端并发压测中间设备时不该被软件拦下。 */
    const sessionLimit = ctx.sessionLimit;
    const sessionCapacity = sessionLimit > 0
      ? '<div class="speedtest-progress-head"><span>在线会话</span><b class="mono">' + peers.length + ' / ' + sessionLimit + '</b></div>' +
        '<div class="speedtest-timebar"><span style="width:' + Math.max(0, Math.min(100, peers.length / sessionLimit * 100)).toFixed(1) + '%"></span></div>'
      : '<div class="speedtest-progress-head"><span>在线会话</span><b class="mono">' + peers.length + ' 路 · 不限</b></div>' +
        '<div class="speedtest-timebar is-open"><span style="width:100%"></span></div>';
    /* 配置摘要常驻一行，具体字段收进“测速配置”弹窗，把首屏还给主读数、KPI 与曲线。 */
    const configSummary = ctx.configSummary;

    const view = role === 'server' ? (selected || srv) : (cli || {});
    const live = Number(view.mbps) || 0;
    const avg = Number(view.avgMbps) || 0;
    const peak = Number(view.peakMbps) || 0;
    const bytesDone = role === 'server' ? Number(view.totalBytes != null ? view.totalBytes : view.bytes) || 0 : Number(cli && cli.bytes) || 0;
    const secondsDone = role === 'server' ? Number(view.seconds) || 0 : Number(cli && cli.seconds) || 0;
    const udp = role === 'server' ? (selected ? selected.udp : null) : (cli ? cli.udp : null);
    /* 时延只测得到本机这一侧：客户端看自己测的，服务端看各会话各自测的。 */
    const rtt = role === 'server'
      ? (selected ? selected.rtt : speedtestRttSummary(peers.map(p => p.rtt)))
      : (cli && cli.rtt ? cli.rtt : null);
    /* Mbps 目标只认 paced 会话：TCP throttle 与 UDP rate。
       UDP pps 即使携带残留 targetMbps 也不能画目标线或计算码率达成率。 */
    const peerTarget = p => {
      if (!p) return 0;
      const peerProtocol = String(p.protocol || '').toLowerCase();
      if (peerProtocol === 'udp' ? p.udpMode === 'pps' : p.mode !== 'throttle') return 0;
      const given = Number(p.targetMbps);
      if (given > 0) return given;
      return peerProtocol === 'udp' || p.mode === 'throttle' ? Number(p.bitrate) || 0 : 0;
    };
    /* 报告摘要代表本机这次测试：优先展示本机自己测得的那一列时延。 */
    const reportRtt = report && report.rtt
      ? (report.role === 'server' ? (report.rtt.server || report.rtt.client) : (report.rtt.client || report.rtt.server))
      : null;
    /* 服务端视角的“目标码率”来自被选中那一路客户端上报的发送节奏，
       不能沿用本机（作为服务端时）的客户端配置，否则会把限速说成极限。
       未选中单路时，只有全部会话都是限速会话才把各自目标相加，混合模式不画目标线。 */
    const targetMbps = (() => {
      if (role === 'client') return paced ? bitrate : null;
      const list = selected ? [selected] : peers;
      if (!list.length) return null;
      /* 只要有一路是极限压测，合计目标就没有意义（分母不统一），这时不画目标线。 */
      const targets = list.map(peerTarget);
      if (!targets.every(t => t > 0)) return null;
      const sum = targets.reduce((a, t) => a + t, 0);
      return sum > 0 ? sum : null;
    })();
    const livePct = targetMbps ? live / targetMbps * 100 : null;

    /* 最近一份报告的同一组口径：空闲时仪表盘继续显示上次结果，避免整页归零。 */
    const reportView = report ? speedtestReportView(report) : null;
    const reportAvgMbps = reportView ? reportView.displayAvg : 0;
    const reportPeak = reportView ? reportView.displayPeak : 0;
    const reportBytes = reportView
      ? (reportView.receiverStatsAvailable ? Number(reportView.receivedBytes) || 0 : Number(reportView.sentBytes) || 0)
      : 0;
    const reportTarget = reportView ? reportView.target : null;
    const reportPct = reportView ? reportView.pct : null;
    const reportRatio = reportView ? reportView.ratio : null;

    const hasLive = role === 'client' ? !!cli : peers.length > 0;
    const serverReverse = peers.length > 0 && peers.every(p => p.reverse === true);
    const serverMixed = peers.some(p => p.reverse === true) && peers.some(p => p.reverse !== true);
    const serverDirection = serverMixed ? '收发混合' : (serverReverse ? '发送' : '接收');
    const dashAvg = hasLive ? avg : reportAvgMbps;
    const dashPeak = hasLive ? peak : reportPeak;
    const dashBytes = hasLive ? bytesDone : reportBytes;
    const dashSeconds = hasLive ? secondsDone : (report ? Number(report.seconds) || 0 : 0);
    const dashRtt = hasLive ? rtt : reportRtt;
    const dashUdp = hasLive ? udp : ((reportView && reportView.receiver.udp) || null);
    /* 空闲且还没有报告时，目标码率仍按当前配置显示；有报告才切到报告里的目标。 */
    const dashTarget = hasLive ? targetMbps : (report ? reportTarget : targetMbps);
    const dashPct = hasLive ? livePct : reportPct;
    const dashRatio = hasLive
      ? (role === 'client' && cli && Number(cli.bytes) > 0 && Number(cli.serverBytes) > 0
        ? (cli.reverse === true
          ? Number(cli.bytes) / Number(cli.serverBytes) * 100
          : Number(cli.serverBytes) / Number(cli.bytes) * 100)
        : reportRatio)
      : reportRatio;
    const metricProtocol = hasLive
      ? String((role === 'client' ? cli : view).protocol || protocol).toLowerCase()
      : (report ? String(report.protocol || '').toLowerCase() : protocol);
    const livePpsMode = hasLive && (role === 'client'
      ? speedtestIsUdpPps(cli)
      : (selected ? speedtestIsUdpPps(selected) : peers.length > 0 && peers.every(speedtestIsUdpPps)));
    const metricPpsMode = livePpsMode || (!hasLive && !!reportView && reportView.ppsMode);
    const dashPps = metricPpsMode ? (() => {
      let targetPps;
      let submittedPps;
      let receivedPps;
      let ppsAchievementPct;
      let udpWindow;
      let adaptiveChanges;
      if (!hasLive) {
        targetPps = reportView.targetPps;
        submittedPps = reportView.submittedPps;
        receivedPps = reportView.receivedPps;
        ppsAchievementPct = reportView.ppsAchievementPct;
        udpWindow = reportView.udpWindow;
        adaptiveChanges = reportView.udpAdaptive ? reportView.udpAdaptive.changes : null;
      } else if (role === 'client') {
        targetPps = speedtestOptionalNumber(cli.targetPps);
        submittedPps = speedtestOptionalNumber(cli.submittedPps);
        receivedPps = speedtestOptionalNumber(cli.receivedPps);
        ppsAchievementPct = speedtestOptionalNumber(cli.ppsAchievementPct);
        udpWindow = speedtestOptionalNumber(cli.udpWindow);
        adaptiveChanges = speedtestOptionalNumber(cli.adaptiveChanges);
      } else {
        const list = selected ? [selected] : peers;
        const targets = list.map(p => speedtestOptionalNumber(p.targetPps));
        const received = list.map(p => speedtestOptionalNumber(p.receivedPps));
        const windows = list.map(p => speedtestOptionalNumber(p.udpWindow));
        targetPps = targets.every(v => v != null) ? targets.reduce((a, v) => a + v, 0) : null;
        receivedPps = received.every(v => v != null) ? received.reduce((a, v) => a + v, 0) : null;
        udpWindow = windows.length && windows.every(v => v === windows[0]) ? windows[0] : null;
        adaptiveChanges = list.reduce((sum, p) => sum + (speedtestOptionalNumber(p.adaptiveChanges) || 0), 0);
      }
      if (ppsAchievementPct == null && targetPps > 0 && receivedPps != null) {
        ppsAchievementPct = Number((receivedPps / targetPps * 100).toFixed(1));
      }
      return { targetPps, submittedPps, receivedPps, ppsAchievementPct, udpWindow, adaptiveChanges };
    })() : null;

    const hero = (() => {
      if (role === 'client' && cli) {
        const reverse = cli.reverse === true;
        const clientPpsMode = speedtestIsUdpPps(cli);
        const pct = cli.achievementPct != null ? Number(cli.achievementPct) : (cli.targetMbps ? Number(cli.mbps) / Number(cli.targetMbps) * 100 : null);
        const tone = speedtestTone(pct);
        const targetPps = speedtestOptionalNumber(cli.targetPps);
        const submittedPps = speedtestOptionalNumber(cli.submittedPps);
        const receivedPps = speedtestOptionalNumber(cli.receivedPps);
        const ppsPct = speedtestOptionalNumber(cli.ppsAchievementPct) != null
          ? speedtestOptionalNumber(cli.ppsAchievementPct)
          : (targetPps > 0 && receivedPps != null ? Number((receivedPps / targetPps * 100).toFixed(1)) : null);
        const ppsTone = speedtestPpsTone(ppsPct);
        const duration = Number(cli.duration) || 0;
        const elapsed = Number(cli.elapsed) || 0;
        const progress = cli.progressPct != null ? Number(cli.progressPct) : (duration ? elapsed / duration * 100 : 0);
        const remaining = duration ? Math.max(0, duration - elapsed) : null;
        const peerKnown = Number(cli.serverBytes) > 0;
        const heroValue = clientPpsMode ? (receivedPps != null ? receivedPps : submittedPps) : cli.mbps;
        const heroPill = clientPpsMode
          ? (ppsPct != null
            ? '<span class="speedtest-pill ' + ppsTone + '">' + speedtestPpsToneLabel(ppsPct) + ' · 达成 ' + speedtestPctText(ppsPct) + '%</span>'
            : '<span class="speedtest-pill plain">等待接收统计</span>')
          : (cli.targetMbps
            ? '<span class="speedtest-pill ' + tone + '">达成 ' + (pct == null ? '—' : speedtestPctText(pct)) + '%</span>'
            : '<span class="speedtest-pill plain">极限压测</span>');
        const heroSub = clientPpsMode
          ? '<span>提交 <b class="mono">' + (submittedPps == null ? '—' : speedtestRate(submittedPps)) + '</b> pps</span><span class="speedtest-sep"></span>' +
            '<span>接收 <b class="mono">' + (receivedPps == null ? '—' : speedtestRate(receivedPps)) + '</b> pps</span><span class="speedtest-sep"></span>' +
            '<span>目标 <b class="mono">' + (targetPps == null ? '—' : speedtestRate(targetPps)) + '</b> pps（比较基准）</span><span class="speedtest-sep"></span>' +
            '<span>窗口 <b class="mono">' + (cli.udpWindow == null ? '—' : esc(cli.udpWindow)) + '</b> 包' +
            (cli.adaptiveChanges != null ? ' · 调整 ' + esc(cli.adaptiveChanges) + ' 次' : '') + '</span><span class="speedtest-sep"></span>' +
            '<span>实收吞吐 <b class="mono">' + (peerKnown ? speedtestRate(cli.serverMbps) : '—') + '</b> Mbps</span>'
          : ((cli.targetMbps ? '<span>目标 <b class="mono">' + esc(cli.targetMbps) + '</b> Mbps</span><span class="speedtest-sep"></span>' : '') +
            '<span>' + (reverse ? '对端发送' : '对端接收') + ' <b class="mono">' + (peerKnown ? speedtestRate(cli.serverMbps) : '—') + '</b>' + (peerKnown ? ' Mbps' : ' <span class="muted">等待回报</span>') + '</span>' +
            '<span class="speedtest-sep"></span><span>' + (reverse ? '本机已接收' : '本机已提交') + ' <b class="mono">' + esc(bytesText(cli.bytes || 0)) + '</b></span>');
        return '<div class="card speedtest-hero is-live">' +
          '<div class="speedtest-hero-main">' +
            '<div class="speedtest-hero-eyebrow"><span class="speedtest-live-dot"></span>正在测速 · ' +
              (clientPpsMode ? 'UDP pps 开环压测' : (reverse ? '接收端 · 反向 -R' : '发送端')) + '</div>' +
            '<div class="speedtest-hero-line"><span class="speedtest-hero-value">' + (heroValue == null ? '—' : speedtestRate(heroValue)) + '</span><span class="speedtest-hero-unit">' + (clientPpsMode ? 'pps' : 'Mbps') + '</span>' +
              heroPill +
            '</div>' +
            '<div class="speedtest-hero-sub">' + heroSub + '</div>' +
          '</div>' +
          '<div class="speedtest-hero-side">' +
            '<div class="speedtest-progress-head"><span>测试进度</span><b class="mono">' + speedtestRate(elapsed, 1) + ' / ' + speedtestRate(duration, 1) + ' s</b></div>' +
            '<div class="speedtest-timebar"><span style="width:' + Math.max(0, Math.min(100, progress)).toFixed(1) + '%"></span></div>' +
            '<div class="speedtest-progress-foot"><span>' + esc(String(cli.protocol || '').toUpperCase()) + (clientPpsMode ? ' · pps 开环' : '') + ' · ' + esc(cli.parallel || 1) + ' 流</span>' +
              '<span>' + (remaining == null ? '进行中' : '剩余 ' + speedtestRate(remaining, 1) + ' s') + '</span></div>' +
          '</div>' +
        '</div>';
      }
      if (role === 'server' && peers.length) {
        const pct = targetMbps ? live / targetMbps * 100 : null;
        const tone = speedtestTone(pct);
        const streams = selected ? Number(selected.streams) || 0 : peers.reduce((a, p) => a + (Number(p.streams) || 0), 0);
        const serverPps = livePpsMode ? dashPps : null;
        const serverPpsPct = serverPps ? serverPps.ppsAchievementPct : null;
        const heroValue = serverPps ? (serverPps.receivedPps != null ? serverPps.receivedPps : serverPps.submittedPps) : live;
        return '<div class="card speedtest-hero is-live">' +
          '<div class="speedtest-hero-main">' +
            '<div class="speedtest-hero-eyebrow"><span class="speedtest-live-dot"></span>正在' + esc(serverDirection) + ' · 服务端</div>' +
            '<div class="speedtest-hero-line"><span class="speedtest-hero-value">' + speedtestRate(heroValue) + '</span><span class="speedtest-hero-unit">' + (serverPps ? 'pps' : 'Mbps') + '</span>' +
              (serverPps
                ? (serverPpsPct != null
                  ? '<span class="speedtest-pill ' + speedtestPpsTone(serverPpsPct) + '">' + speedtestPpsToneLabel(serverPpsPct) + ' · 达成 ' + speedtestPctText(serverPpsPct) + '%</span>'
                  : '<span class="speedtest-pill plain">等待 pps 统计</span>')
                : (targetMbps
                  ? '<span class="speedtest-pill ' + tone + '">达成 ' + speedtestPctText(pct) + '%</span>'
                  : '<span class="speedtest-pill plain">极限压测</span>')) +
            '</div>' +
            '<div class="speedtest-hero-sub"><span>' + peers.length + ' 路客户端在线</span><span class="speedtest-sep"></span>' +
              (serverPps
                ? '<span>目标 <b class="mono">' + speedtestPps(serverPps.targetPps) + '</b> pps（比较基准）</span><span class="speedtest-sep"></span>' +
                  '<span>接收 <b class="mono">' + speedtestPps(serverPps.receivedPps) + '</b> pps</span><span class="speedtest-sep"></span>' +
                  '<span>窗口 <b class="mono">' + (serverPps.udpWindow == null ? '混合' : esc(serverPps.udpWindow)) + '</b> 包</span>'
                : (targetMbps ? '<span>合计目标 <b class="mono">' + esc(targetMbps) + '</b> Mbps</span><span class="speedtest-sep"></span>' : '')) +
              '<span>本机累计' + esc(serverDirection) + ' <b class="mono">' + esc(bytesText(srv.totalBytes || 0)) + '</b></span></div>' +
          '</div>' +
          '<div class="speedtest-hero-side">' +
            sessionCapacity +
            '<div class="speedtest-progress-foot"><span>' + esc(String(view.protocol || '').toUpperCase() || 'TCP') + ' · ' + streams + ' 条数据流</span>' +
              '<span>' + (selected ? '所选 ' + esc(selected.key || selected.ip) : '全部会话合计') + '</span></div>' +
          '</div>' +
        '</div>';
      }
      if (report) {
        const tone = speedtestTone(reportPct);
        const side = reportView.receiverStatsAvailable
          ? (reportView.reverse ? '接收端 · 客户端' : '接收端 · 服务端')
          : '发送端 · 服务端';
        const when = report.finishedAt ? new Date(report.finishedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
        return '<div class="card speedtest-hero">' +
          '<div class="speedtest-hero-main">' +
            '<div class="speedtest-hero-eyebrow">' + icon('archive') + '最近一次测速 · ' + side + '</div>' +
            '<div class="speedtest-hero-line"><span class="speedtest-hero-value">' + speedtestRate(reportAvgMbps) + '</span><span class="speedtest-hero-unit">Mbps</span>' +
              (reportPct != null
                ? '<span class="speedtest-pill ' + tone + '">' + speedtestToneLabel(reportPct) + ' · 达成 ' + speedtestPctText(reportPct) + '%</span>'
                : '<span class="speedtest-pill plain">' + (reportView.receiverStatsAvailable ? '极限压测' : '接收统计不可用') + '</span>') +
            '</div>' +
            '<div class="speedtest-hero-sub">' +
              (reportTarget ? '<span>目标 <b class="mono">' + esc(reportTarget) + '</b> Mbps</span><span class="speedtest-sep"></span>' : '') +
              '<span>发送 <b class="mono">' + speedtestRate(reportView.sendMbps) + '</b> Mbps</span><span class="speedtest-sep"></span>' +
              '<span>接收 <b class="mono">' + (reportView.receiverStatsAvailable ? speedtestRate(reportView.recvMbps) : '不可用') + '</b>' +
              (reportView.receiverStatsAvailable ? ' Mbps' : '') + '</span>' +
              (reportRatio != null ? '<span class="speedtest-sep"></span><span>收发达成 <b class="mono">' + speedtestPctText(reportRatio) + '%</b></span>' : '') +
            '</div>' +
          '</div>' +
          '<div class="speedtest-hero-side">' +
            '<div class="speedtest-progress-head"><span>本次耗时</span><b class="mono">' + speedtestRate(report.seconds, 1) + ' s</b></div>' +
            '<div class="speedtest-timebar done"><span style="width:100%"></span></div>' +
            '<div class="speedtest-progress-foot"><span>' + esc(String(report.protocol || '').toUpperCase()) + ' · ' + esc(report.parallel || 0) + ' 流 · ' +
              esc(bytesText(reportBytes)) + (reportView.receiverStatsAvailable ? ' 实收' : ' 回执') + '</span>' +
              '<span>完成于 ' + esc(when) + '</span></div>' +
          '</div>' +
        '</div>';
      }
      if (role === 'server') {
        const listening = serverRunning;
        return '<div class="card speedtest-hero' + (listening ? ' is-live' : '') + '">' +
          '<div class="speedtest-hero-main">' +
            '<div class="speedtest-hero-eyebrow"><span class="dot-status ' + (listening ? 'ok' : 'off') + '"></span>' +
              (listening ? '测速服务运行中 · 接收端' : '测速服务未启动') + '</div>' +
            '<div class="speedtest-hero-line"><span class="speedtest-hero-value is-text">' + (listening ? '监听中' : '未启动') + '</span></div>' +
            '<div class="speedtest-hero-sub"><span>' + (listening
              ? '在 ' + esc(bracketHost(cfg.bind || '0.0.0.0')) + ':' + esc(cfg.port) + ' 等待客户端连接'
              : '启动后本机将同时监听 TCP 与 UDP，接受其他 NetDeck 发起测速') + '</span></div>' +
          '</div>' +
          '<div class="speedtest-hero-side">' +
            '<div class="speedtest-progress-head"><span>在线会话</span><b class="mono">' + (sessionLimit > 0 ? '0 / ' + sessionLimit : '0 路 · 不限') + '</b></div>' +
            '<div class="speedtest-timebar' + (sessionLimit > 0 ? '' : ' is-open') + '"><span style="width:' + (sessionLimit > 0 ? '0' : '100') + '%"></span></div>' +
            '<div class="speedtest-progress-foot"><span>' + (listening ? '点击右上角可停止服务' : '点击右上角启动测速服务') + '</span><span>NDST1</span></div>' +
          '</div>' +
        '</div>';
      }
      return '<div class="card speedtest-hero">' +
        '<div class="speedtest-hero-main">' +
          '<div class="speedtest-hero-eyebrow"><span class="dot-status off"></span>等待开始 · 发送端</div>' +
          '<div class="speedtest-hero-line"><span class="speedtest-hero-value' + (paced || ppsMode ? '' : ' is-text') + '">' +
            (ppsMode ? esc(udpPps) : (paced ? esc(bitrate) : '未设定')) + '</span>' + (ppsMode ? '<span class="speedtest-hero-unit">pps</span>' : (paced ? '<span class="speedtest-hero-unit">Mbps</span>' : '')) + '</div>' +
          '<div class="speedtest-hero-sub"><span>目标 ' + (cfg.host ? esc(bracketHost(cfg.host)) + ':' + esc(speedtestPortValue(cfg.port)) : '未填写') + ' · ' +
            esc(protocol.toUpperCase()) + ' · ' + esc(cfg.duration || 10) + ' s · ' + parallel + ' 流</span>' +
            '<span class="speedtest-sep"></span><span' + (linkWarn ? ' class="speedtest-warn"' : '') + '>本机 MTU ' + esc(link.mtu) +
            (linkWarn ? ' · UDP 单包 ' + esc(link.frameBytes) + ' 字节会分片' : '') + '</span>' +
            (ppsMode
              ? '<span class="speedtest-sep"></span><span>pps 开环压测 · 突发 ' + udpBurst + ' 包 · 窗口 ' + udpWindow + ' 包</span>'
              : (paced ? '<span class="speedtest-sep"></span><span>定额限速</span>' : '')) + '</div>' +
        '</div>' +
        '<div class="speedtest-hero-side">' +
          '<div class="speedtest-progress-head"><span>本次配置</span><b class="mono">' +
            (ppsMode ? '目标 ' + esc(udpPps) + ' pps · 比较基准' : (paced ? '目标 ' + esc(bitrate) + ' Mbps' : '极限压测')) + '</b></div>' +
          '<div class="speedtest-timebar"><span style="width:0%"></span></div>' +
          '<div class="speedtest-progress-foot"><span>' +
            (ppsMode ? 'pps 开环发送 · 目标非严格上限' : (paced ? (protocol === 'udp' ? 'UDP 码率 pacing' : '按 10 ms 窗口精确配速') : '写满内核缓冲找上限')) +
            '</span><span>点击右上角开始</span></div>' +
        '</div>' +
      '</div>';
    })();

    const series = [];
    const chartLabels = [];
    const serverLiveWave = role === 'server' && ((selected || srv).points || []).length > 1;
    const clientLiveWave = role === 'client' && !!cli && (cli.points || []).length > 1;
    const reportWave = !!report && (
      (report.role === 'client' && ((report.client && report.client.points) || []).length > 1) ||
      (report.role === 'server' && ((report.server && report.server.points) || []).length > 1)
    );
    /* 测试结束后实时会话已清空，但曲线不该跟着蒸发：回落到最近一次报告的采样点。 */
    const chartFromReport = !serverLiveWave && !clientLiveWave && reportWave;
    if (serverLiveWave) {
      const src = selected || srv;
      const waveDirection = selected ? (selected.reverse === true ? '发送' : '接收') : serverDirection;
      series.push({ name: selected ? (waveDirection + ' · ' + (selected.key || selected.ip)) : (waveDirection + '合计'), color: 'var(--accent)', values: src.points || [], fill: .2 });
      chartLabels.push.apply(chartLabels, src.labels || []);
    } else if (clientLiveWave) {
      const reverse = cli.reverse === true;
      const local = cli.points || [];
      const peer = Array.isArray(cli.serverPoints) ? cli.serverPoints : [];
      if (reverse) {
        series.push({ name: '发送（对端）', color: 'var(--accent)', values: peer, fill: .18 });
        series.push({ name: '接收（本机）', color: 'var(--blue)', values: local, fill: 0, width: 1.6, endDot: false });
      } else {
        series.push({ name: '发送（本机）', color: 'var(--accent)', values: local, fill: .18 });
        if (peer.length) series.push({ name: '接收（对端）', color: 'var(--blue)', values: peer, fill: 0, width: 1.6, endDot: false });
      }
      chartLabels.push.apply(chartLabels, cli.labels || []);
    } else if (reportWave) {
      const reportSender = reportView.reverse ? report.server : report.client;
      const reportReceiver = reportView.reverse ? report.client : report.server;
      series.push({ name: '发送（最近一次）', color: 'var(--accent)', values: (reportSender && reportSender.points) || [], fill: .18 });
      if (reportView.receiverStatsAvailable && reportReceiver && Array.isArray(reportReceiver.points) && reportReceiver.points.length > 1) {
        series.push({ name: '接收（最近一次）', color: 'var(--blue)', values: reportReceiver.points, fill: 0, width: 1.6, endDot: false });
      }
      chartLabels.push.apply(chartLabels, ((reportSender && reportSender.labels) || (reportReceiver && reportReceiver.labels) || []));
    }
    const hasWave = series.some(s => (s.values || []).length > 1);
    const chartTarget = chartFromReport ? (reportTarget || null) : targetMbps;
    const chart = hasWave
      ? Charts.areaChart(series, {
        height: 236, labels: chartLabels, unit: 'Mbps', tooltipDecimals: 2,
        /* 限速测试常在个位数 Mbps：沿用默认的整数刻度会把 0.5/1.0/1.5 全画成 “1/1/2”。 */
        formatY: v => (v >= 10 ? Math.round(v).toString() : v.toFixed(1)),
        ref: chartTarget ? { value: chartTarget, label: '目标 ' + chartTarget + ' Mbps', color: 'var(--amber)' } : null
      })
      : '<div class="chart-placeholder"><div class="empty" style="padding:26px 10px"><div class="empty-icon">' + icon('gauge') +
        '</div><div class="empty-title">' + (busy ? '正在等待第一个 ' + (SPEEDTEST_TICK_MS / 1000) + ' 秒窗口' : '尚未开始测速') + '</div><div class="empty-text">' +
        (busy ? '窗口吞吐 = 窗口字节 × 8 ÷ 窗口秒 ÷ 10⁶，每 ' + (SPEEDTEST_TICK_MS / 1000) + ' 秒补一个采样点。' : '选择角色后点击“开始测速”，曲线会实时显示窗口吞吐量。') +
        '</div></div></div>';

    /* 角色切换留在页面上：它决定页面展示发送端还是接收端，属于“看一眼就知道”的状态，
       其余参数统一收进弹窗，免得把首屏撑成一张表单。 */
    const roleSwitch = '<div class="segmented speedtest-seg">' +
      '<button class="' + (role === 'server' ? 'active' : '') + '" data-action="speedtest-role" data-value="server">' + icon('server') + '作为服务端 (Server)</button>' +
      '<button class="' + (role === 'client' ? 'active' : '') + '" data-action="speedtest-role" data-value="client">' + icon('upload') + '作为客户端 (Client)</button>' +
      '</div>';

    const bindChoices = bindAddressChoices(state);
    const bindValue = cfg.bind || '0.0.0.0';
    /* 0.0.0.0 / :: 是监听范围，不是能让对端填写的地址；提示改用本机真实接口地址。 */
    const firstUnicast = bindChoices.filter(c => c.ip !== '::' && c.ip !== '0.0.0.0')[0];
    const peerHint = bindValue !== '0.0.0.0' && bindValue !== '::'
      ? bindValue
      : (firstUnicast ? firstUnicast.ip : '本机接口地址');

    return '<section class="page">' +
      head(state, 'speedtest',
        '<span class="chip"><span class="dot-status ' + (state.real ? (busy ? 'ok' : 'off') : 'warn') + '"></span>' +
          (state.real
            ? (role === 'client'
              ? (!cli ? (cfg.host ? '目标 ' + esc(bracketHost(cfg.host)) + ':' + esc(cfg.port) + ' · 未开始' : '未填写目标 IP') : (esc(String(cli.protocol).toUpperCase()) + ' 测试中 · ' + speedtestRate(cli.seconds, 1) + ' s'))
              : (serverRunning
                ? ('测速服务监听 ' + esc(bracketHost(cfg.bind || '0.0.0.0')) + ':' + esc(cfg.port) + ' · ' + peers.length + (sessionLimit > 0 ? ' / ' + sessionLimit : '') + ' 会话' + (sessionLimit > 0 ? '' : '（不限）'))
                : '本机引擎就绪 · 服务端未启动'))
            : '浏览器预览无本机引擎') + '</span>' +
        '<button class="btn" data-action="speedtest-refresh">' + icon('refresh') + '刷新状态</button>' +
        '<button class="btn ' + (busy ? '' : 'primary') + '" data-action="' + (busy ? 'speedtest-stop' : 'speedtest-start') + '"' +
          (state.real ? '' : ' disabled') + '>' + icon(busy ? 'stop' : 'play') +
          (busy ? (role === 'server' ? '停止测速服务' : '停止测试') : (role === 'server' ? '启动测速服务' : '开始测速')) + '</button>'
      ) +
      (!state.real
        ? '<div class="mini-note" style="margin-bottom:14px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') +
          '<span>带宽测速需要本机引擎：浏览器预览不会用模拟数据伪造速率，请启动桌面版 NetDeck。</span></div>'
        : '') +
      (role === 'server' && srv.error ? '<div class="mini-note" style="margin-bottom:14px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') +
        '<span>' + esc(srv.error) + '</span></div>' : '') +

      hero +
      '<div class="card speedtest-configbar">' +
        '<div class="speedtest-configbar-main">' +
          '<div class="speedtest-configbar-line">' +
            '<span class="speedtest-configbar-label">' + icon('sliders') + '当前配置</span>' +
            '<span class="speedtest-configbar-value mono">' + esc(configSummary) + '</span>' +
          '</div>' +
          '<div class="speedtest-configbar-hint">' + (role === 'server'
            ? 'TCP 与 UDP 使用同一端口号分别监听；监听地址、端口与会话容量都在“测速配置”里调整。'
            : '目标地址、协议、并发流、写入块与发送节奏都在“测速配置”里调整，改动即时保存。') + '</div>' +
        '</div>' +
        '<div class="speedtest-configbar-actions">' + roleSwitch +
          '<button class="btn primary" data-action="speedtest-config">' + icon('settings') + '测速配置</button>' +
        '</div>' +
      '</div>' +

      '<div class="grid cols-4" style="margin-top:14px">' +
        statCard({
          label: '平均带宽', icon: 'stats', tone: 'blue', title: '总字节 ÷ 总测试时长；运行中实时累计',
          valueClass: (hasLive ? 'speedtest-live on' : ''),
          value: speedtestRate(dashAvg, 2) + '<span class="unit">Mbps</span>',
          meta: (hasLive ? '本次测试' : (reportView && !reportView.receiverStatsAvailable ? '最近一次发送侧 · 接收统计不可用' : '最近一次接收端')) +
            (dashTarget ? ' · 目标 ' + esc(dashTarget) + ' Mbps' : (metricPpsMode ? ' · pps 开环压测' : ' · 极限压测')) +
            (dashBytes ? ' · ' + esc(bytesText(dashBytes)) + (hasLive ? '' : (reportView && reportView.receiverStatsAvailable ? ' 实收' : ' 回执')) : '')
        }) +
        (metricProtocol === 'udp'
          ? statCard({
            label: '丢包 / 抖动', icon: 'alert', tone: 'amber',
            value: dashUdp ? speedtestRate(dashUdp.lossPct, 3) + '<span class="unit">%</span>' : '—',
            meta: dashUdp
              ? ('唯一 ' + (dashUdp.uniqueReceived != null ? dashUdp.uniqueReceived : dashUdp.packets) + ' / ' + dashUdp.expectedPackets +
                ' 包 · 丢 ' + dashUdp.lostPackets + ' · 重复 ' + (dashUdp.duplicates || 0) +
                ' · 乱序 ' + (dashUdp.reordered != null ? dashUdp.reordered : dashUdp.outOfOrder) + ' · 抖动 ' + dashUdp.jitterMs + ' ms')
              : '等待服务端回报 UDP 统计'
          })
          : statCard({
            label: '峰值带宽', icon: 'traffic', tone: 'purple',
            value: speedtestRate(dashPeak, 2) + '<span class="unit">Mbps</span>',
            meta: (hasLive ? '本次' : '最近一次') + ' · ' + (SPEEDTEST_TICK_MS / 1000) + ' s 窗口最大值'
          })) +
        (metricPpsMode
          ? statCard({
            label: '接收 pps 达成率', icon: 'crosshair',
            tone: dashPps && speedtestPpsTone(dashPps.ppsAchievementPct) === 'danger' ? 'red' : (dashPps && speedtestPpsTone(dashPps.ppsAchievementPct) === 'warn' ? 'amber' : ''),
            title: '接收端唯一实收 pps ÷ 目标 pps；目标仅作比较基准，不是严格上限，达成率可以超过 100%',
            value: (!dashPps || dashPps.ppsAchievementPct == null ? '—' : speedtestPctText(dashPps.ppsAchievementPct)) + '<span class="unit">%</span>',
            meta: !dashPps || dashPps.ppsAchievementPct == null
              ? '等待接收端唯一实收统计' + (dashPps && dashPps.targetPps != null ? ' · 目标 ' + esc(dashPps.targetPps) + ' pps' : '')
              : '<span class="badge ' + speedtestPpsTone(dashPps.ppsAchievementPct) + '">' + speedtestPpsToneLabel(dashPps.ppsAchievementPct) + '</span>接收 ' +
                speedtestPps(dashPps.receivedPps) + ' / 目标 ' + speedtestPps(dashPps.targetPps) + ' pps · 窗口 ' +
                (dashPps.udpWindow == null ? '混合' : esc(dashPps.udpWindow)) + ' 包'
          })
          : (dashTarget
          ? statCard({
            label: '目标达成率', icon: 'crosshair', tone: speedtestIconTone(dashPct),
            title: '实测平均带宽 ÷ 目标码率：97~103% 达标；高于 103% 说明限速没有生效，低于 85% 说明本机或链路跑不到目标',
            value: (dashPct == null ? '—' : speedtestPctText(dashPct)) + '<span class="unit">%</span>',
            meta: dashPct == null
              ? ((!hasLive && reportView && !reportView.receiverStatsAvailable) ? '接收统计不可用 · 目标 ' + esc(dashTarget) + ' Mbps' : '尚未测速 · 目标 ' + esc(dashTarget) + ' Mbps')
              : '<span class="badge ' + speedtestTone(dashPct) + '">' + speedtestToneLabel(dashPct) + '</span>接收 ' + speedtestRate(dashAvg) + ' / 目标 ' + esc(dashTarget) + ' Mbps'
          })
          : statCard({
            label: '收发一致率', icon: 'shield', tone: 'blue', title: '接收端字节 ÷ 发送端提交字节',
            value: (dashRatio == null ? '—' : speedtestPctText(dashRatio)) + '<span class="unit">%</span>',
            meta: dashRatio == null
              ? ((!hasLive && reportView && !reportView.receiverStatsAvailable) ? '接收统计不可用，不能判断链路容量' : '极限压测不设目标；完成后比对提交与实收')
              : '实收 ' + esc(bytesText(reportView && reportView.receivedBytes)) + ' / 提交 ' + esc(bytesText(reportView && reportView.submittedBytes))
          }))) +
        statCard({
          label: '时延 RTT', icon: 'clock', tone: 'blue', title: '控制通道每 500 ms 一次 ping/pong 的应用层往返时间',
          value: dashRtt && dashRtt.samples ? speedtestMs(dashRtt.avg) + '<span class="unit">ms</span>' : '—',
          meta: dashRtt && dashRtt.samples
            ? ('P95 ' + speedtestMs(dashRtt.p95) + ' · 最小 ' + speedtestMs(dashRtt.min) + ' · 最大 ' + speedtestMs(dashRtt.max) + ' ms · ' + dashRtt.samples + ' 次' +
              (dashRtt.clients ? ' · ' + dashRtt.clients + ' 个客户端' : ''))
            : (busy ? '等待第一个控制通道回包' : '控制通道每 500 ms 探测一次')
        }) +
      '</div>' +

      '<div class="' + (role === 'server' ? 'grid speedtest-split' : 'stack') + '" style="margin-top:14px">' +
        (role === 'server'
          ? '<div class="card">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('users') + '在线客户端</h3><div class="card-sub">点击切换右侧波形与统计</div></div>' +
            '<div class="card-actions"><span class="badge" ' + (peerTruncated ? 'title="当前在线 ' + peerTotal + ' 路，列表按实时速率排序只显示前 ' + peers.length + ' 路"' : '') + '>' +
              (peerTruncated ? (peers.length + ' / ' + peerTotal) : peers.length) + '</span></div></div>' +
            '<div class="card-body speedtest-peer-list">' +
            (peers.length
              ? peers.map(p => '<button class="speedtest-peer ' + (selected && selected.id === p.id ? 'selected' : '') + '" data-action="speedtest-peer" data-peer="' + esc(p.id) + '">' +
                '<div class="speedtest-peer-top"><span class="mono strong">' + esc(p.key || p.ip) + '</span><span class="speedtest-peer-rate mono">' + speedtestRate(p.mbps) + ' <span class="xs muted">Mbps</span></span></div>' +
                '<div class="speedtest-peer-sub">' + (speedtestIsUdpPps(p) ? 'UDP · pps 开环' : esc(String(p.protocol || '').toUpperCase())) + ' · ' + (p.streams || 0) + ' 流 · ' + esc(bytesText(p.bytes || 0)) + ' · ' + speedtestRate(p.seconds, 1) + ' s' +
                (speedtestIsUdpPps(p)
                  ? ' · 目标 ' + (p.targetPps == null ? '—' : speedtestRate(p.targetPps)) + ' pps（比较基准） · 接收 ' +
                    (p.receivedPps == null ? '—' : speedtestRate(p.receivedPps)) + ' pps · 窗口 ' + (p.udpWindow == null ? '—' : esc(p.udpWindow)) + ' 包'
                  : (peerTarget(p) > 0 ? ' · 限速 ' + esc(peerTarget(p)) + ' Mbps' : ' · 极限')) +
                ' · ' + (p.reverse === true ? '本机发送' : '本机接收') + '</div>' +
                (p.rtt && p.rtt.samples ? '<div class="speedtest-peer-sub">时延 ' + speedtestMs(p.rtt.avg) + ' ms · 最小 ' + speedtestMs(p.rtt.min) +
                  ' · P95 ' + speedtestMs(p.rtt.p95) + ' · ' + p.rtt.samples + ' 次</div>' : '') +
                (p.udp ? '<div class="speedtest-peer-sub">丢包 ' + speedtestRate(p.udp.lossPct, 3) + '% · 抖动 ' + p.udp.jitterMs + ' ms · 错序 ' + p.udp.outOfOrder + '</div>' : '') +
                '<div class="speedtest-peer-spark">' + (p.wave !== false
                  ? Charts.sparkline((p.points || []).slice(-40), 'var(--accent)', { width: 260, height: 26 })
                  : '') + '</div>' +
                '</button>').join('')
              : '<div class="empty" style="padding:22px 10px"><div class="empty-icon">' + icon('users') + '</div><div class="empty-title">暂无客户端连接</div>' +
                '<div class="empty-text">在另一台机器的 NetDeck 里切到“作为客户端”，目标 IP 填 ' + esc(peerHint) + '，端口 ' + esc(cfg.port) + '，然后开始测试。</div></div>') +
            (peerTruncated
              ? '<div class="mini-note" style="margin-top:10px">' + icon('info') +
                '<span>当前在线 <b class="mono">' + peerTotal + '</b> 路：列表按实时速率排序，只展示前 <b class="mono">' + peers.length + '</b> 路；其余会话仍在服务端独立记账，合计已计入上方大盘。选中某一会后该路的波形会自动带上。</span></div>'
              : '') +
            '</div>' +
            '<div class="card-foot"><span>会话键 = 客户端 IP:临时端口</span><span class="mono">' + esc(srv.hostname || '—') + '</span></div>' +
            '</div>'
          : '') +
        '<div class="card">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('traffic') + '吞吐曲线</h3>' +
            '<div class="card-sub">' + (chartFromReport
              ? (report.role === 'server'
                ? '最近一次' + (reportView.reverse ? '发送' : '接收') + '波形 · ' + esc(report.host || '客户端')
                : '最近一次' + (reportView.reverse ? '反向' : '正向') + ' · ' + esc(bracketHost(report.host || '')) + ':' + esc(report.port || '') + ' · ' + esc(String(report.protocol || '').toUpperCase()) + ' · ' + esc(report.parallel || 0) + ' 流')
              : role === 'server'
                ? (selected ? ('客户端 ' + esc(selected.key || selected.ip) + ' 的' + (selected.reverse === true ? '发送' : '接收') + '波形') : '全部客户端合计' + serverDirection + '波形')
                : (cli ? ((cli.reverse === true ? '← 反向 · ' : '→ ') + esc(bracketHost(cli.host)) + ':' + esc(cli.port) + ' · ' + esc(String(cli.protocol).toUpperCase()) + ' · ' + cli.parallel + ' 流') : '发送与接收对照')) +
            '</div></div>' +
          '<div class="card-actions">' + (hasWave
            ? '<div class="legend">' + series.map(s => '<span class="legend-item"><span class="legend-swatch' + (s.color === 'var(--blue)' ? ' blue' : '') + '"></span>' + esc(s.name) + '</span>').join('') +
              (chartTarget ? '<span class="legend-item"><span class="legend-swatch amber"></span>目标限速线</span>' : '') + '</div>' +
              (chartFromReport ? '<span class="badge">最近一次</span>' : '<span class="chart-live-dot">LIVE</span>')
            : '') + '</div></div>' +
          '<div class="card-body" style="padding:8px 12px 10px">' + chart + '</div>' +
          '<div class="card-foot"><span>' + (hasWave
            ? (chartFromReport ? '最近一次报告采样 · 每点 ' : '每点 ') + (SPEEDTEST_TICK_MS / 1000) + ' s，最多保留 ' + SPEEDTEST_MAX_POINTS + ' 点'
            : '等待采样点') + '</span>' +
            '<span class="mono">' + (metricPpsMode
              ? ('pps 开环 · 目标 ' + (dashPps && dashPps.targetPps != null ? esc(dashPps.targetPps) : '—') + ' pps · 比较基准' +
                (dashPps && dashPps.udpWindow != null ? ' · 窗口 ' + esc(dashPps.udpWindow) + ' 包' : ''))
              : (paced ? ('目标 ' + bitrate + ' Mbps · 每窗口每流 ' + speedtestBudget(bitrate, parallel) + ' B') : (role === 'client' ? '极限压测：不设发送预算' : '服务端接收 ' + esc(bytesText(srv.totalBytes || 0))))) + '</span></div>' +
        '</div>' +
      '</div>' +

      (startNote ? '<div class="mini-note" style="margin-top:14px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') +
        '<span>' + esc(startNote) + '</span></div>' : '') +

      '<div class="card speedtest-result" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('archive') + '测试结果</h3>' +
          '<div class="card-sub">' + (report
            ? ((reportView.receiverStatsAvailable ? (reportView.reverse ? '接收端 · 客户端' : '接收端 · 服务端') : '发送端 · 服务端 · 接收统计不可用') + ' · ' +
              esc(String(report.protocol || '').toUpperCase()) + ' · ' +
              esc(report.finishedAt ? new Date(report.finishedAt).toLocaleString('zh-CN', { hour12: false }) : '—'))
            : '完成一次测试后自动生成目标 / 提交 / 回执 / 实收对照结论') + '</div></div>' +
          '<div class="card-actions">' + (report
            ? '<button class="btn" data-action="speedtest-report">' + icon('eye') + '查看报告</button>' +
              '<button class="btn" data-action="speedtest-export" data-format="md">' + icon('download') + '导出 Markdown</button>' +
              '<button class="btn" data-action="speedtest-export" data-format="json">' + icon('download') + '导出 JSON</button>'
            : '<button class="btn" disabled>' + icon('download') + '暂无报告</button>') + '</div></div>' +
        '<div class="card-body">' + (report ? speedtestSummaryHtml(report) :
          '<div class="empty" style="padding:26px 10px"><div class="empty-icon">' + icon('archive') + '</div>' +
            '<div class="empty-title">还没有测试结果</div>' +
            '<div class="empty-text">开始一次测速后，这里会用大号读数、目标 / 提交 / 回执 / 实收对照条和结论说明直接告诉你好不好，不用自己算。</div></div>') +
        '</div>' +
        '<div class="card-foot"><span>NetDeck 私有测速协议（NDST1），与 iperf3 不兼容、无法互通；默认端口 ' + SPEEDTEST_DEFAULT_PORT + '（2.9.13 起，此前沿用 iperf3 的 ' + SPEEDTEST_LEGACY_DEFAULT_PORT + '）</span>' +
          '<span class="mono">应用层字节，不含链路开销</span></div>' +
      '</div>' +

      '<div class="card speedtest-history" style="margin-top:14px">' +
        '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('clock') + '历史结果</h3>' +
          '<div class="card-sub">自动保留最近 ' + SPEEDTEST_HISTORY_LIMIT + ' 次测速，可查看报告、导出或单条删除</div></div>' +
          '<div class="card-actions">' +
            (selectedCompare.length === 2
              ? '<button class="btn sm primary" data-action="speedtest-history-compare">' + icon('layers') + '对比 A / B</button>'
              : '') +
            (history.length > 0
              ? '<button class="btn sm ghost" data-action="speedtest-history-clear">' + icon('trash') + '清空历史</button>'
              : '') +
          '</div></div>' +
        '<div class="card-body speedtest-history-list">' + (history.length > 0
          ? (() => { const w = Pages.listWindow(state, 'sthistory', history.length, 10); return history.slice(w.from, w.to).map(item => speedtestHistoryRow(item, selectedCompare)).join(''); })()
          : '<div class="empty" style="padding:22px 10px"><div class="empty-icon">' + icon('clock') + '</div>' +
            '<div class="empty-title">暂无历史结果</div>' +
            '<div class="empty-text">完成测速后结果会自动写入本机历史，重启应用也不会丢失。</div></div>') +
        '</div>' + Pages.listPager(state, 'sthistory', history.length, 10, '次') +
      '</div>' +
    '</section>';
  };

  /* 历史结果行：只放结论字段，完整曲线和 Markdown 留给“查看报告”。 */
  function speedtestHistoryRow(item, compareIds) {
    const selected = Array.isArray(compareIds) && compareIds.indexOf(item.id) >= 0;
    const reverse = item.reverse === true;
    const receiverAvailable = item.receiverStatsAvailable !== false;
    const roleText = item.role === 'server'
      ? (reverse ? '服务端 · 发送' : '服务端 · 接收')
      : (reverse ? '客户端 · 接收' : '客户端 · 发送');
    const avg = receiverAvailable ? item.recvMbps : item.sendMbps;
    const when = item.finishedAt ? new Date(item.finishedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
    const ppsMode = speedtestIsUdpPps(item);
    const targetPps = ppsMode ? speedtestOptionalNumber(item.targetPps) : null;
    const receivedPps = ppsMode ? speedtestOptionalNumber(item.receivedPps) : null;
    const pct = ppsMode
      ? (speedtestOptionalNumber(item.ppsAchievementPct) != null
        ? speedtestOptionalNumber(item.ppsAchievementPct)
        : (targetPps > 0 && receivedPps != null ? Number((receivedPps / targetPps * 100).toFixed(1)) : null))
      : speedtestOptionalNumber(item.achievementPct);
    const tone = pct == null ? '' : (ppsMode ? speedtestPpsTone(pct) : speedtestTone(pct));
    const target = !ppsMode && item.targetMbps ? Number(item.targetMbps) : null;
    return '<div class="speedtest-history-row">' +
      '<label class="checkbox tight" title="加入 A/B 对比"><input type="checkbox" data-role="speedtest-compare" data-id="' + esc(item.id) + '"' + (selected ? ' checked' : '') + '></label>' +
      '<div class="speedtest-history-main">' +
        '<div class="speedtest-history-title">' + esc(when) +
          '<span class="badge">' + esc(roleText) + '</span>' +
          (ppsMode ? '<span class="badge accent">UDP pps 开环</span>' : '') +
          (reverse ? '<span class="badge accent">反向 -R</span>' : '') +
          (pct != null ? '<span class="badge ' + tone + '">' + (ppsMode ? '接收 pps 达成 ' : '接收达成 ') + speedtestPctText(pct) + '%</span>' : '') +
          (item.error || !receiverAvailable ? '<span class="badge danger">' + (item.error ? '未完成' : '接收统计不可用') + '</span>' : '') +
        '</div>' +
        '<div class="speedtest-history-sub">' + (ppsMode ? 'UDP · pps 开环' : esc(String(item.protocol || '').toUpperCase())) + ' · ' +
          esc(bracketHost(item.host || '本机')) + (item.port ? ':' + esc(item.port) : '') +
          (ppsMode
            ? ' · 目标 ' + (targetPps == null ? '—' : speedtestRate(targetPps)) + ' pps（比较基准） · 接收 ' +
              (receivedPps == null ? '—' : speedtestRate(receivedPps)) + ' pps · 窗口 ' + (item.udpWindow == null ? '—' : esc(item.udpWindow)) + ' 包'
            : (target ? ' · 目标 ' + speedtestRate(target) + ' Mbps' : ' · 极限压测')) +
          (item.parallel ? ' · ' + esc(item.parallel) + ' 流' : '') +
          (item.blockSize ? ' · ' + esc(item.blockSize) + ' B' : '') +
          (item.requestedDuration ? ' · 计划 ' + esc(item.requestedDuration) + ' s' : '') +
          (item.seconds ? ' · 实测 ' + speedtestRate(item.seconds, 1) + ' s' : '') +
          (item.omit ? ' · 预热 ' + esc(item.omit) + ' s' : '') + '</div>' +
      '</div>' +
      '<div class="speedtest-history-metric"><b>' + speedtestRate(avg) + '</b><span>Mbps · ' + (receiverAvailable ? '接收' : '发送') + '</span></div>' +
      '<div class="speedtest-history-actions">' +
        '<button class="btn icon-only sm" data-action="speedtest-history-view" data-id="' + esc(item.id) + '" title="查看报告">' + icon('eye') + '</button>' +
        '<button class="btn icon-only sm" data-action="speedtest-history-export" data-id="' + esc(item.id) + '" data-format="md" title="导出 Markdown">' + icon('download') + '</button>' +
        '<button class="btn icon-only sm" data-action="speedtest-history-delete" data-id="' + esc(item.id) + '" title="删除这条历史">' + icon('trash') + '</button>' +
      '</div>' +
    '</div>';
  }

  /* ============================================================
     Settings
     ============================================================ */
  /* ============================================================
     Network calculators — pure IPv4 math, no engine calls
     ============================================================ */

  const CALC_TABS = [
    { id: 'subnet', label: '子网掩码计算器', icon: 'route' },
    { id: 'wildcard', label: '通配符掩码计算器', icon: 'filter' },
    { id: 'decimal', label: '十进制 IP 计算器', icon: 'code' }
  ];

  function calcParseIp(value) {
    const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const p = m.slice(1).map(Number);
    return p.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
      ? (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0)
      : null;
  }
  function calcIpText(value) {
    const n = Number(value) >>> 0;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  function calcMaskFromPrefix(prefix) {
    const p = Math.max(0, Math.min(32, Number(prefix) || 0));
    return p === 0 ? 0 : (0xffffffff << (32 - p)) >>> 0;
  }
  function calcPopcount(value) {
    let n = Number(value) >>> 0;
    let count = 0;
    while (n) { n &= n - 1; count += 1; }
    return count;
  }
  function calcPrefixFromMask(mask) {
    if (mask == null) return null;
    const inverse = (~mask) >>> 0;
    return (((inverse & (inverse + 1)) >>> 0) === 0) ? calcPopcount(mask) : null;
  }
  function calcParseDecimal(value) {
    const text = String(value == null ? '' : value).trim();
    if (!/^\d{1,10}$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
  }
  function calcFmtInt(value) {
    return Number(value).toLocaleString('en-US');
  }
  function calcClass(ipNum) {
    const first = (ipNum >>> 24) & 255;
    if (first < 128) return { label: 'A 类', prefix: 8 };
    if (first < 192) return { label: 'B 类', prefix: 16 };
    if (first < 224) return { label: 'C 类', prefix: 24 };
    if (first < 240) return { label: 'D 类（组播）', prefix: 24 };
    return { label: 'E 类（保留）', prefix: 24 };
  }
  function calcBinary(value, prefix) {
    const raw = (Number(value) >>> 0).toString(2).padStart(32, '0');
    let out = '';
    for (let i = 0; i < 32; i += 1) {
      if (i && i % 8 === 0) out += '.';
      out += '<span class="' + (prefix != null && i >= prefix ? 'calc-bit-host' : 'calc-bit-net') + '">' + raw.charAt(i) + '</span>';
    }
    return '<span class="calc-bin">' + out + '</span>';
  }
  function calcBinaryWild(value, wildcard) {
    const raw = (Number(value) >>> 0).toString(2).padStart(32, '0');
    let out = '';
    for (let i = 0; i < 32; i += 1) {
      if (i && i % 8 === 0) out += '.';
      /* raw 的第 0 位是最高位（bit 31），可变位判断必须用同一方向。 */
      const variable = (wildcard >>> (31 - i)) & 1;
      out += '<span class="' + (variable ? 'calc-bit-host' : 'calc-bit-net') + '">' + raw.charAt(i) + '</span>';
    }
    return '<span class="calc-bin">' + out + '</span>';
  }
  function calcBinRow(label, value, prefix) {
    return '<div class="calc-bin-row"><span class="calc-bin-label">' + esc(label) + '</span>' + calcBinary(value, prefix) + '</div>';
  }
  function calcBinWildRow(label, value, wildcard) {
    return '<div class="calc-bin-row"><span class="calc-bin-label">' + esc(label) + '</span>' + calcBinaryWild(value, wildcard) + '</div>';
  }
  function calcResultCard(label, value, sub, id, small, wide) {
    return '<div class="calc-result' + (wide ? ' calc-result-wide' : '') + '"><span class="calc-result-label">' + esc(label) + '</span>' +
      '<span class="calc-result-value' + (small ? ' calc-small' : '') + '"' + (id ? ' id="' + id + '"' : '') + '>' + value + '</span>' +
      (sub ? '<span class="calc-result-sub">' + sub + '</span>' : '') +
    '</div>';
  }

  function calcSubnetInfo(ipInput, maskInput) {
    const ipNum = calcParseIp(ipInput);
    if (ipNum == null) return { error: '请输入有效的 IPv4 地址，四段都应落在 0–255 之间。' };
    const maskNum = calcParseIp(maskInput);
    if (maskNum == null) return { error: '请输入有效的子网掩码，例如 255.255.255.0。' };
    const prefix = calcPrefixFromMask(maskNum);
    if (prefix == null) return { error: '子网掩码必须是连续的 1，例如 255.255.255.192；255.0.255.0 这类掩码无效。' };
    const hostBits = 32 - prefix;
    const size = Math.pow(2, hostBits);
    const network = (ipNum & maskNum) >>> 0;
    const broadcast = (network + size - 1) >>> 0;
    const firstHost = hostBits >= 2 ? network + 1 : network;
    const lastHost = hostBits >= 2 ? broadcast - 1 : broadcast;
    const hostCount = hostBits >= 2 ? size - 2 : size;
    const cls = calcClass(ipNum);
    const subnetBits = Math.max(0, prefix - cls.prefix);
    const subnetCount = Math.pow(2, subnetBits);
    const wildcard = (~maskNum) >>> 0;
    const subnets = [];
    for (let i = 0; i < 20; i += 1) {
      const net = network + i * size;
      const last = net + size - 1;
      if (net > 0xffffffff || last > 0xffffffff) break;
      subnets.push({ network: net, broadcast: last, first: size >= 4 ? net + 1 : net, last: size >= 4 ? last - 1 : last });
    }
    return {
      ipNum, maskNum, prefix, hostBits, size, network, broadcast, firstHost, lastHost, hostCount,
      cls, subnetBits, subnetCount, wildcard, subnets,
      prev: ipNum - size >= 0 ? ipNum - size : null,
      next: ipNum + size <= 0xffffffff ? ipNum + size : null
    };
  }

  function calcWildcardInfo(ipInput, wildInput) {
    const ipNum = calcParseIp(ipInput);
    if (ipNum == null) return { error: '请输入有效的 IPv4 地址，四段都应落在 0–255 之间。' };
    const wildcard = calcParseIp(wildInput);
    if (wildcard == null) return { error: '请输入有效的通配符掩码，例如 0.0.0.255。' };
    const base = (ipNum & (~wildcard >>> 0)) >>> 0;
    const max = (base | wildcard) >>> 0;
    const bits = calcPopcount(wildcard);
    const total = Math.pow(2, bits);
    const positions = [];
    for (let i = 0; i < 32; i += 1) if ((wildcard >>> i) & 1) positions.push(i);
    const limit = Math.min(total, 64);
    const list = [];
    for (let i = 0; i < limit; i += 1) {
      let addr = base;
      for (let b = 0; b < positions.length; b += 1) {
        if ((i >>> b) & 1) addr = (addr | ((1 << positions[b]) >>> 0)) >>> 0;
      }
      list.push(addr);
    }
    const inverse = (~wildcard) >>> 0;
    const maskPrefix = calcPrefixFromMask(inverse);
    return { ipNum, wildcard, base, max, bits, total, positions, list, inverse, maskPrefix, contiguous: maskPrefix != null };
  }

  function calcSubnetPanel(state) {
    const info = calcSubnetInfo(state.calcSubnetIp, state.calcSubnetMask);
    const prefixOptions = Array.from({ length: 33 }, (_, p) =>
      '<option value="' + p + '"' + (info.prefix === p ? ' selected' : '') + '>/' + p + '</option>').join('');
    let copyValue = '';
    if (!info.error) {
      copyValue = [
        '主机 IP: ' + calcIpText(info.ipNum),
        '子网掩码: ' + calcIpText(info.maskNum) + ' (/' + info.prefix + ')',
        '网络地址: ' + calcIpText(info.network),
        '广播地址: ' + calcIpText(info.broadcast),
        '可用范围: ' + calcIpText(info.firstHost) + ' - ' + calcIpText(info.lastHost),
        '可用主机: ' + calcFmtInt(info.hostCount),
        '子网位数: ' + info.subnetBits + ' / 主机位数: ' + info.hostBits,
        '子网数量: ' + calcFmtInt(info.subnetCount),
        '通配符掩码: ' + calcIpText(info.wildcard)
      ].join('\n');
    }
    const body = info.error
      ? '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(info.error) + '</span></div>'
      : '<div class="calc-summary">' +
          '<div class="calc-summary-head"><span class="calc-summary-label">当前子网 · 网络地址</span><div class="calc-summary-actions"><span class="calc-prefix-badge">/' + info.prefix + '</span><button class="btn sm ghost" data-action="copy-value" data-value="' + esc(copyValue) + '" data-label="子网计算结果已复制。" title="复制完整结果">' + icon('copy') + '复制结果</button></div></div>' +
          '<div class="calc-summary-value" id="calc-subnet-network">' + calcIpText(info.network) + '</div>' +
          '<div class="calc-summary-meta">' +
            '<span>子网掩码 <b class="mono">' + calcIpText(info.maskNum) + '</b></span>' +
            '<span>通配符 <b class="mono">' + calcIpText(info.wildcard) + '</b></span>' +
            '<span>地址类别 <b>' + esc(info.cls.label) + '</b></span>' +
          '</div>' +
        '</div>' +
        '<div class="calc-result-grid">' +
          calcResultCard('广播地址', '<span id="calc-subnet-broadcast">' + calcIpText(info.broadcast) + '</span>', '当前子网最后一个地址', '', false) +
          calcResultCard('可用主机', '<span id="calc-subnet-hosts">' + calcFmtInt(info.hostCount) + '</span> <small>台</small>', '已排除网络与广播地址', '', false) +
          calcResultCard('掩码 / 子网 / 主机', '<span id="calc-subnet-bits">/' + info.prefix + ' · ' + info.subnetBits + ' / ' + info.hostBits + '</span>', calcFmtInt(info.subnetCount) + ' 个子网', '', false) +
          calcResultCard('可用主机范围', '<span id="calc-subnet-range">' + calcIpText(info.firstHost) + ' — ' + calcIpText(info.lastHost) + '</span>', '首个可用地址 → 最后可用地址', '', false, true) +
        '</div>' +
        '<div class="calc-detail-grid">' +
          '<div class="card flat calc-subcard">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('code') + '二进制与地址结构</h3><div class="card-sub">主机位使用强调色标记</div></div></div>' +
            '<div class="card-body">' +
              calcBinRow('主机 IP', info.ipNum, info.prefix) +
              calcBinRow('子网掩码', info.maskNum, info.prefix) +
              calcBinRow('网络地址', info.network, info.prefix) +
              '<div class="divider"></div>' +
              '<div class="info-grid">' +
                '<div class="info-row"><span class="k">地址类别</span><span class="v sans">' + esc(info.cls.label) + ' · 默认 /' + info.cls.prefix + '</span></div>' +
                '<div class="info-row"><span class="k">掩码位数</span><span class="v">/' + info.prefix + '</span></div>' +
                '<div class="info-row"><span class="k">子网位数</span><span class="v">' + info.subnetBits + ' 位</span></div>' +
                '<div class="info-row"><span class="k">主机位数</span><span class="v">' + info.hostBits + ' 位</span></div>' +
                '<div class="info-row"><span class="k">子网数量</span><span class="v">' + calcFmtInt(info.subnetCount) + '</span></div>' +
                '<div class="info-row"><span class="k">每子网主机</span><span class="v">' + calcFmtInt(info.hostCount) + '</span></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="card flat calc-subcard">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('list') + '连续子网列表</h3><div class="card-sub">从当前子网开始，最多显示 20 个</div></div><span class="badge plain">/' + info.prefix + '</span></div>' +
            '<div class="table-wrap"><table class="data compact calc-subnet-table"><thead><tr><th class="center">#</th><th>网络地址</th><th>可用范围</th><th>广播地址</th></tr></thead><tbody>' +
              info.subnets.map((s, i) => '<tr' + (i === 0 ? ' class="selected"' : '') + '>' +
                '<td class="center mono">' + (i + 1) + '</td>' +
                '<td class="mono primary-cell">' + calcIpText(s.network) + '</td>' +
                '<td class="mono">' + calcIpText(s.first) + ' — ' + calcIpText(s.last) + '</td>' +
                '<td class="mono">' + calcIpText(s.broadcast) + '</td>' +
              '</tr>').join('') +
            '</tbody></table></div>' +
            '<div class="card-foot"><span>第一行为当前子网</span><span class="mono">' + info.subnets.length + ' 个</span></div>' +
          '</div>' +
        '</div>';
    return '<div class="calc-workspace">' +
        '<aside class="card flat calc-controls">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('route') + '计算参数</h3><div class="card-sub">修改后实时重算</div></div></div>' +
          '<div class="card-body">' +
            '<div class="form-grid">' +
              '<div class="field"><label class="label">主机 IP 地址</label><input class="input mono" data-role="calc-subnet-ip" value="' + esc(state.calcSubnetIp || '') + '" placeholder="192.168.1.10" autocomplete="off" spellcheck="false"></div>' +
              '<div class="field"><label class="label">子网掩码 / 前缀长度</label><div class="input-group calc-mask-input"><input class="input mono" data-role="calc-subnet-mask" value="' + esc(state.calcSubnetMask || '') + '" placeholder="255.255.255.0" autocomplete="off" spellcheck="false"><select class="select calc-prefix-select" data-role="calc-subnet-prefix" title="按前缀长度选择掩码">' + prefixOptions + '</select></div></div>' +
            '</div>' +
            '<div class="calc-toolbar">' +
              '<button class="btn sm" data-action="calc-subnet-shift" data-dir="-1"' + (info.error || info.prev == null ? ' disabled' : '') + '>' + icon('chevron-left') + '上一子网</button>' +
              '<button class="btn sm" data-action="calc-subnet-shift" data-dir="1"' + (info.error || info.next == null ? ' disabled' : '') + '>下一子网' + icon('chevron-right') + '</button>' +
            '</div>' +
            '<div class="calc-control-note">' + icon('info') + '<span>按当前掩码的地址块大小移动主机 IP，结果与右侧同步更新。</span></div>' +
          '</div>' +
        '</aside>' +
        '<div class="calc-results">' + body + '</div>' +
      '</div>';
  }

  function calcWildcardPanel(state) {
    const info = calcWildcardInfo(state.calcWildIp, state.calcWildMask);
    let copyValue = '';
    if (!info.error) {
      copyValue = [
        'IP 地址: ' + calcIpText(info.ipNum),
        '通配符掩码: ' + calcIpText(info.wildcard),
        '匹配地址数: ' + calcFmtInt(info.total),
        '首地址: ' + calcIpText(info.base),
        '末地址: ' + calcIpText(info.max),
        info.maskPrefix != null ? '对应子网掩码: ' + calcIpText(info.inverse) + ' (/' + info.maskPrefix + ')' : '对应子网掩码: 不可用（通配符位不连续）'
      ].concat(info.list.map(calcIpText)).join('\n');
    }
    const body = info.error
      ? '<div class="mini-note warn-note">' + icon('alert') + '<span>' + esc(info.error) + '</span></div>'
      : '<div class="calc-summary calc-summary-wild">' +
          '<div class="calc-summary-head"><span class="calc-summary-label">通配符匹配规模</span><div class="calc-summary-actions"><span class="calc-prefix-badge">' + info.bits + ' 位可变</span><button class="btn sm ghost" data-action="copy-value" data-value="' + esc(copyValue) + '" data-label="通配符匹配地址已复制。" title="复制匹配结果">' + icon('copy') + '复制结果</button></div></div>' +
          '<div class="calc-summary-value"><span id="calc-wild-total">' + calcFmtInt(info.total) + '</span> <small>个地址</small></div>' +
          '<div class="calc-summary-meta">' +
            '<span>固定位 <b>' + (32 - info.bits) + ' 位</b></span>' +
            '<span>计算式 <b class="mono">2^' + info.bits + '</b></span>' +
            '<span>结果类型 <b>' + (info.contiguous ? '连续网段' : '离散集合') + '</b></span>' +
          '</div>' +
        '</div>' +
        '<div class="calc-result-grid calc-result-grid-three">' +
          calcResultCard('首地址', '<span id="calc-wild-first">' + calcIpText(info.base) + '</span>', '固定位 + 可变位全 0', '', false) +
          calcResultCard('末地址', '<span id="calc-wild-last">' + calcIpText(info.max) + '</span>', '固定位 + 可变位全 1', '', false) +
          calcResultCard('对应子网掩码', info.maskPrefix != null ? calcIpText(info.inverse) + ' <small>/' + info.maskPrefix + '</small>' : '—', info.contiguous ? '连续网段' : '通配符位不连续', 'calc-wild-mask', true) +
        '</div>' +
        '<div class="mini-note" style="margin-top:12px">' + icon(info.contiguous ? 'info' : 'alert') + '<span>' +
          (info.contiguous
            ? '通配符 ' + esc(calcIpText(info.wildcard)) + ' 表示低 ' + info.bits + ' 位可变，等价于子网掩码 ' + esc(calcIpText(info.inverse)) + ' (/' + info.maskPrefix + ')。'
            : '通配符位不连续，匹配结果是一个离散地址集合；下面的列表按可变位展开，不能简单当作连续网段。') +
        '</span></div>' +
        '<div class="calc-detail-grid">' +
          '<div class="card flat calc-subcard">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('code') + '二进制与可变位</h3><div class="card-sub">通配符为 1 的位参与匹配变化</div></div></div>' +
            '<div class="card-body">' +
              calcBinWildRow('IP 地址', info.ipNum, info.wildcard) +
              calcBinWildRow('通配符', info.wildcard, info.wildcard) +
              calcBinRow('首地址', info.base, null) +
              calcBinRow('末地址', info.max, null) +
              '<div class="divider"></div>' +
              '<div class="info-grid">' +
                '<div class="info-row"><span class="k">可变位数</span><span class="v">' + info.bits + ' 位</span></div>' +
                '<div class="info-row"><span class="k">固定位数</span><span class="v">' + (32 - info.bits) + ' 位</span></div>' +
                '<div class="info-row"><span class="k">匹配地址</span><span class="v">' + calcFmtInt(info.total) + ' 个</span></div>' +
                '<div class="info-row"><span class="k">是否连续</span><span class="v sans">' + (info.contiguous ? '是 · 单一网段' : '否 · 离散集合') + '</span></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="card flat calc-subcard">' +
            '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('list') + '匹配地址</h3><div class="card-sub">最多展开前 64 个地址</div></div><div class="card-actions"><span class="badge plain">' + Math.min(info.total, 64) + ' / ' + calcFmtInt(info.total) + '</span></div></div>' +
            '<div class="card-body"><div class="calc-addr-grid">' +
              info.list.map(addr => '<span class="calc-addr">' + calcIpText(addr) + '</span>').join('') +
            '</div></div>' +
            '<div class="card-foot"><span>' + (info.total > 64 ? '仅展示前 64 个，复制可获取前 64 个地址及统计' : '已展示全部匹配地址') + '</span><span class="mono">' + esc(calcIpText(info.wildcard)) + '</span></div>' +
          '</div>' +
        '</div>';
    return '<div class="calc-workspace">' +
        '<aside class="card flat calc-controls">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('filter') + '计算参数</h3><div class="card-sub">修改后实时重算</div></div></div>' +
          '<div class="card-body">' +
            '<div class="form-grid">' +
              '<div class="field"><label class="label">IP 地址</label><input class="input mono" data-role="calc-wild-ip" value="' + esc(state.calcWildIp || '') + '" placeholder="192.168.1.1" autocomplete="off" spellcheck="false"></div>' +
              '<div class="field"><label class="label">通配符掩码</label><input class="input mono" data-role="calc-wild-mask" value="' + esc(state.calcWildMask || '') + '" placeholder="0.0.0.255" autocomplete="off" spellcheck="false"></div>' +
            '</div>' +
            '<div class="calc-control-note">' + icon('info') + '<span>通配符 0 表示该位必须匹配，1 表示该位可变化；与子网掩码按位取反。</span></div>' +
          '</div>' +
        '</aside>' +
        '<div class="calc-results">' + body + '</div>' +
      '</div>';
  }

  function calcDecimalPanel(state) {
    const ipText = state.calcDecimalIp || '';
    const numberText = state.calcDecimalNumber || '';
    const ipNum = calcParseIp(ipText);
    const decNum = calcParseDecimal(numberText);
    const ipOctets = ipNum == null ? null : [(ipNum >>> 24) & 255, (ipNum >>> 16) & 255, (ipNum >>> 8) & 255, ipNum & 255];
    const formula = ipOctets
      ? ipOctets[0] + ' × 16,777,216 + ' + ipOctets[1] + ' × 65,536 + ' + ipOctets[2] + ' × 256 + ' + ipOctets[3] + ' = ' + calcFmtInt(ipNum)
      : '';
    return '<div class="grid cols-2">' +
        '<div class="card flat calc-subcard">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('ip') + '点分 IP → 十进制</h3><div class="card-sub">把四段 IPv4 还原为 32 位无符号整数</div></div>' +
            (ipNum != null ? '<button class="btn sm ghost" data-action="copy-value" data-value="' + esc(String(ipNum)) + '" data-label="十进制地址已复制。">' + icon('copy') + '复制</button>' : '') + '</div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">IPv4 地址</label><input class="input mono" data-role="calc-decimal-ip" value="' + esc(ipText) + '" placeholder="203.0.113.14" autocomplete="off" spellcheck="false"></div>' +
            (ipNum == null
              ? '<div class="mini-note warn-note" style="margin-top:14px">' + icon('alert') + '<span>请输入四段都在 0–255 之间的 IPv4 地址。</span></div>'
              : '<div class="calc-convert"><div class="calc-convert-head"><span class="calc-convert-label">十进制整数</span><span class="calc-result-tag">32-bit</span></div><span class="calc-big-result" id="calc-decimal-from-ip">' + calcFmtInt(ipNum) + '</span><span class="calc-formula">' + formula + '</span></div>') +
          '</div>' +
        '</div>' +
        '<div class="card flat calc-subcard">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">' + icon('code') + '十进制 → 点分 IP</h3><div class="card-sub">接受 0 – 4,294,967,295 的整数</div></div>' +
            (decNum != null ? '<button class="btn sm ghost" data-action="copy-value" data-value="' + esc(calcIpText(decNum)) + '" data-label="点分地址已复制。">' + icon('copy') + '复制</button>' : '') + '</div>' +
          '<div class="card-body">' +
            '<div class="field"><label class="label">32 位无符号整数</label><input class="input mono" data-role="calc-decimal-number" value="' + esc(numberText) + '" placeholder="3405803790" autocomplete="off" spellcheck="false"></div>' +
            (decNum == null
              ? '<div class="mini-note warn-note" style="margin-top:14px">' + icon('alert') + '<span>请输入 0 – 4294967295 之间的整数。</span></div>'
              : '<div class="calc-convert"><div class="calc-convert-head"><span class="calc-convert-label">点分 IPv4</span><span class="calc-result-tag">IPv4</span></div><span class="calc-big-result" id="calc-decimal-to-ip">' + calcIpText(decNum) + '</span><span class="calc-formula">' + calcFmtInt(decNum) + ' = 0x' + (Number(decNum) >>> 0).toString(16).toUpperCase().padStart(8, '0') + '</span></div>') +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="mini-note" style="margin-top:14px">' + icon('info') + '<span><b>地址栏写法：</b><span class="inline-code">http://203.0.113.14</span> 与 <span class="inline-code">http://3405803790</span> 指向同一地址。纯数字不是域名，浏览器会把它当作 32 位整数再还原成 IPv4；部分防火墙规则和网络工具也接受这种写法。</span></div>';
  }

  Pages.tools = function (state) {
    const tab = CALC_TABS.some(x => x.id === state.toolsTab) ? state.toolsTab : 'subnet';
    const panel = tab === 'wildcard' ? calcWildcardPanel(state) : tab === 'decimal' ? calcDecimalPanel(state) : calcSubnetPanel(state);
    return '<section class="page">' +
      head(state, 'tools', '<span class="chip"><span class="dot-status ok"></span>本地计算 · 不写入系统</span>') +
      '<div class="card calc-shell">' +
        '<div class="tabs">' +
          CALC_TABS.map(x => '<button class="' + (tab === x.id ? 'active' : '') + '" data-action="tools-tab" data-tab="' + x.id + '">' + icon(x.icon) + x.label + '</button>').join('') +
        '</div>' +
        '<div class="card-body calc-panel" data-calc="' + tab + '">' + panel + '</div>' +
      '</div>' +
    '</section>';
  };

  Pages._calc = {
    parseIp: calcParseIp,
    ipText: calcIpText,
    maskFromPrefix: calcMaskFromPrefix,
    prefixFromMask: calcPrefixFromMask,
    subnet: calcSubnetInfo,
    wildcard: calcWildcardInfo,
    parseDecimal: calcParseDecimal
  };

  /* 本机数据占用始终按字节显示，不跟随“流量单位”切换：磁盘占用用 bit 表示没有意义。 */
  function dataBytesText(value) {
    let n = Math.max(0, Number(value) || 0);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let index = 0;
    while (n >= 1024 && index < units.length - 1) { n /= 1024; index++; }
    return (index === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[index];
  }

  function localDataPanel(state) {
    const info = state.localData || null;
    let items = info && Array.isArray(info.items) ? info.items : null;
    if (!items && !state.real) {
      items = [
        { id: 'activity', label: '操作与诊断记录', detail: '总览页最近的活动记录', count: (state.activity || []).length, bytes: 0 },
        { id: 'sendHistory', label: '报文发送历史', detail: '发送任务的最近摘要', count: 0, bytes: 0 },
        { id: 'logs', label: '终端与服务日志', detail: '数据目录 logs 下的日志文件', count: 0, bytes: 0 },
        { id: 'captures', label: '抓包文件', detail: '抓包目录中的 capture_*.pcap', count: 0, bytes: 0 },
        { id: 'messages', label: '局域网通讯记录', detail: '加密保存的聊天记录', count: 0, bytes: 0 },
        { id: 'speedtest', label: '带宽测试历史', detail: '测速结果摘要', count: 0, bytes: 0 }
      ];
    }
    let body;
    if (!items) {
      body = '<div class="mini-note' + (state.localDataError ? ' warn-note' : '') + '">' + icon(state.localDataError ? 'alert' : 'info') +
        '<span>' + (state.localDataError ? esc(state.localDataError) : '正在读取本机数据占用…') + '</span></div>';
    } else {
      body = '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact local-data-table"><thead><tr><th>数据</th><th class="right">记录</th><th class="right">占用</th><th class="right">操作</th></tr></thead><tbody>' +
        items.map(item => {
          const unit = item.id === 'logs' || item.id === 'captures' ? ' 个文件' : ' 条';
          const canClear = Number(item.count) > 0;
          return '<tr><td class="primary-cell">' + esc(item.label || '') +
            (item.detail ? '<div class="xs muted" style="margin-top:2px">' + esc(item.detail) + '</div>' : '') + '</td>' +
            '<td class="right mono">' + (Number(item.count) || 0) + unit + '</td>' +
            '<td class="right mono">' + dataBytesText(item.bytes) + '</td>' +
            '<td class="right"><button class="btn sm danger" data-action="local-data-clear" data-scope="' + esc(item.id) + '"' + (canClear ? '' : ' disabled') + '>清除</button></td></tr>';
        }).join('') +
        '</tbody></table></div>' +
        '<div class="row" style="justify-content:space-between;align-items:center;margin-top:12px;gap:10px;flex-wrap:wrap">' +
          '<span class="xs muted">合计 ' + dataBytesText(info && info.totalBytes) + (info && info.dataDir ? ' · ' + esc(info.dataDir) : '') + '</span>' +
          '<div class="btn-group"><button class="btn sm" data-action="local-data-refresh">' + icon('refresh') + '刷新占用</button>' +
          '<button class="btn sm danger" data-action="local-data-clear" data-scope="all"' + (items.some(item => Number(item.count) > 0) ? '' : ' disabled') + '>' + icon('trash') + '清除全部</button></div>' +
        '</div>';
    }
    return '<div class="settings-section">' +
      '<div class="settings-section-title">本机数据</div><div class="settings-section-sub">日志、抓包、聊天与测速记录都保存在本机数据目录，可在此查看占用并清除；绑定、路由、服务配置与保存的连接不受影响。</div>' +
      body +
      (!state.real ? '<div class="help-text" style="margin-top:9px">浏览器预览中的清除只作用于当前页面，桌面版会真正删除本机文件。</div>' : '') +
    '</div>';
  }

  Pages.settings = function (state) {
    const tab = state.settingsTab || 'appearance';
    const tabs = [
      { id: 'appearance', label: '外观', icon: 'theme' },
      { id: 'general', label: '常规', icon: 'settings' },
      { id: 'engine', label: '引擎', icon: 'gauge' },
      { id: 'shortcuts', label: '快捷键', icon: 'command' },
      { id: 'about', label: '关于', icon: 'info' }
    ];
    const st = state.settings || {};
    const caps = state.capabilities || {};
    const sys = state.system || {};
    const about = state.about || {};
    const eng = state.engine || {};
    let content = '';
    if (tab === 'appearance') {
      content = '<div class="settings-section">' +
        '<div class="settings-section-title">主题外观</div><div class="settings-section-sub">界面主题即时应用，并写入本机偏好。</div>' +
        '<div class="theme-preview">' +
          '<button class="theme-option ' + (state.theme === 'dark' ? 'active' : '') + '" data-action="set-theme" data-theme="dark"><div class="theme-thumb dark"></div><div class="theme-option-label"><span>深空引擎</span>' + (state.theme === 'dark' ? icon('check') : '') + '</div></button>' +
          '<button class="theme-option ' + (state.theme === 'light' ? 'active' : '') + '" data-action="set-theme" data-theme="light"><div class="theme-thumb light"></div><div class="theme-option-label"><span>浅色工作台</span>' + (state.theme === 'light' ? icon('check') : '') + '</div></button>' +
        '</div>' +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">动效与图表</div><div class="settings-section-sub">低性能设备可减少动画，实时数据仍会刷新。</div>' +
        '<div class="checks-stack">' +
          '<label class="checkbox"><input type="checkbox" data-role="setting-reduce-motion"' + (state.reduceMotion ? ' checked' : '') + '>减少动画</label>' +
          '<label class="checkbox"><input type="checkbox" data-role="setting-nav-collapsed"' + (state.navCollapsed ? ' checked' : '') + '>默认收起左侧导航</label>' +
        '</div>' +
      '</div>';
    } else if (tab === 'general') {
      const stack = st.ipStack === 'v6' || st.ipStack === 'dual' ? st.ipStack : 'v4';
      const stackV4 = stack !== 'v6';
      const stackV6 = stack !== 'v4';
      content = '<div class="settings-section">' +
        '<div class="settings-section-title">协议栈</div><div class="settings-section-sub">决定 NetDeck 显示并允许操作哪一族地址。默认仅 IPv4。</div>' +
        '<div class="segmented" style="width:100%;display:flex;margin-bottom:2px">' +
          '<button class="' + (stack === 'v4' ? 'active' : '') + '" style="flex:1" data-action="set-ip-stack" data-mode="v4">仅 IPv4</button>' +
          '<button class="' + (stack === 'v6' ? 'active' : '') + '" style="flex:1" data-action="set-ip-stack" data-mode="v6">仅 IPv6</button>' +
          '<button class="' + (stack === 'dual' ? 'active' : '') + '" style="flex:1" data-action="set-ip-stack" data-mode="dual">IPv4 + IPv6</button>' +
        '</div>' +
        '<div class="help-text" style="margin-top:9px">只裁剪本工具显示的地址列、绑定、路由、邻居、端口与协议统计，并约束本工具的写入与探测目标；<strong>不会启停系统网卡上的 IPv6 组件</strong>，也不影响其它程序。' + (state.real ? '' : '浏览器预览会按同一口径裁剪演示数据。') + '</div>' +
        (!stackV4 ? '<div class="help-text" style="margin-top:6px">当前为“仅 IPv6”：网段扫描、多地址绑定、DHCP 与报文发送只处理 IPv4，会被拒绝并说明原因。</div>' : '') +
        (!stackV6 ? '<div class="help-text" style="margin-top:6px">当前为“仅 IPv4”：IPv6 地址、路由与探测目标会被拒绝并说明原因。</div>' : '') +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">流量单位</div><div class="settings-section-sub">累计流量、接口速率与发送带宽的显示单位；默认 B（字节）。</div>' +
        '<div class="segmented" style="width:100%;display:flex;margin-bottom:2px">' +
          '<button class="' + ((st.flowUnit || 'B') !== 'b' ? 'active' : '') + '" style="flex:1" data-action="set-flow-unit" data-unit="B">B · 字节</button>' +
          '<button class="' + (st.flowUnit === 'b' ? 'active' : '') + '" style="flex:1" data-action="set-flow-unit" data-unit="b">b · 比特</button>' +
        '</div>' +
        '<div class="help-text" style="margin-top:9px">1 B = 8 b。切换后总览、流量、终端收发与接口明细立即按新单位显示；带宽测速的限速配置仍以 Mbps 表示。</div>' +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">启动与运行</div><div class="settings-section-sub">' + (state.real ? '当前以' + (sys.admin ? '管理员' : '普通用户') + '身份运行，写操作按权限开放。' : '桌面版以普通用户启动；需要管理员权限的功能会在权限不足时明确提示，不会伪造结果。') + '</div>' +
        '<div class="checks-stack">' +
          '<label class="checkbox"><input type="checkbox" data-role="setting-close-tray"' + (st.closeToTray !== false ? ' checked' : '') + (state.real ? '' : ' disabled') + '>关闭窗口时最小化到托盘</label>' +
          '<label class="checkbox"><input type="checkbox" data-role="setting-launch-login"' + (st.launchAtLogin ? ' checked' : '') + (state.real ? '' : ' disabled') + '>随系统启动（写入当前用户 Run 项）</label>' +
        '</div>' +
        (!state.real ? '<div class="help-text" style="margin-top:9px">浏览器预览无法修改系统设置，桌面版会写入本机配置文件。</div>' : '') +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">默认配置</div><div class="settings-section-sub">用于新建连接、捕获与发送的默认值。</div>' +
        '<div class="form-grid">' +
          '<div class="field"><label class="label">默认网卡</label><select class="select" data-role="settings-adapter">' + adapterOptions(state, 'settings-adapter', st.defaultAdapter || state.adapter) + '</select></div>' +
          '<div class="field"><label class="label">当前权限</label><div class="input static">' + (state.real ? (sys.admin ? '管理员' : '受限') : '演示') + '</div></div>' +
          '<div class="field span-full"><label class="label">捕获文件保存目录</label><div class="input-group"><input class="input mono" data-role="setting-capture-dir" value="' + esc(st.captureDir || about.captureDir || '') + '"' + (state.real ? '' : ' disabled') + '><button class="btn" data-action="choose-capture-dir"' + (state.real ? '' : ' disabled') + '>' + icon('folder') + '浏览</button></div>' +
            (about.dataDir ? '<div class="help-text" style="margin-top:5px">数据目录：' + esc(about.dataDir) + '</div>' : '') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">凭据与数据</div><div class="settings-section-sub">终端密码与 SSH 私钥口令只保存在内存中，退出即清除；服务账号与端口配置写入本机数据目录。</div>' +
        '<div class="checks-stack">' +
          '<label class="checkbox"><input type="checkbox" checked disabled>终端凭据不落盘（固定策略）</label>' +
          '<label class="checkbox"><input type="checkbox" checked disabled>报文与日志仅保存在本机</label>' +
          '<label class="checkbox"><input type="checkbox" checked disabled>首次连接的 SSH 主机密钥需人工确认指纹</label>' +
        '</div>' +
      '</div>' +
      (function knownHostsPanel() {
        const list = Array.isArray(state.knownHosts) ? state.knownHosts : [];
        const body = list.length
          ? '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact"><thead><tr><th>主机</th><th>指纹</th><th class="right">记录时间</th><th class="right">操作</th></tr></thead><tbody>' +
            list.map(item => '<tr><td class="primary-cell">' + esc(bracketHost(item.host || '')) + ':' + esc(String(item.port || 22)) + '</td>' +
              '<td class="mono xs" style="word-break:break-all">' + esc(item.fingerprint || '') + '</td>' +
              '<td class="right mono xs">' + (item.addedAt ? esc(new Date(item.addedAt).toLocaleDateString()) : '—') + '</td>' +
              '<td class="right"><button class="btn sm danger" data-action="forget-known-host" data-key-id="' + esc(item.keyId || '') + '">删除</button></td></tr>').join('') +
            '</tbody></table></div>'
          : '<div class="mini-note">' + icon('info') + '<span>还没有已记录的 SSH 主机。首次连接并确认指纹后会出现在这里。</span></div>';
        return '<div class="settings-section">' +
          '<div class="settings-section-title">SSH 主机密钥</div><div class="settings-section-sub">首次连接必须人工核对指纹；已记录主机的密钥一旦变化，连接会被直接阻止。删除记录后下次连接会重新请求确认。</div>' +
          body +
        '</div>';
      })() +
      localDataPanel(state);
    } else if (tab === 'engine') {
      const rows = [
        ['运行平台', state.real ? (eng.platform || caps.platform || '—') : '浏览器演示'],
        ['操作系统', state.real ? (sys.os || '—') : '—'],
        ['主机名', state.real ? (sys.hostname || '—') : '—'],
        ['当前用户', state.real ? (sys.user || '—') : '—'],
        ['权限等级', state.real ? (sys.admin ? '管理员（可写系统配置）' : '受限（只读）') : '—'],
        ['网络接口', adapterList(state).length + ' 个'],
        ['Npcap / WinPcap', state.real ? (caps.npcap ? '已安装 · ' + (about.npcapPath || '') : '未检测到，实时捕获与发送不可用') : '—'],
        ['引擎版本', state.real ? (eng.version || about.version || '—') : '—'],
        ['Electron / Node', state.real ? (eng.electron || about.electron || '—') + ' / v' + (eng.node || about.node || '—') : '—'],
        ['桥接往返', state.real ? (Number(eng.bridgeRequests) || 0) + ' 次请求 · 枚举缓存命中 ' + (Number(eng.bridgeCacheHits) || 0) + ' 次' : '—'],
        ['最近快照', lastSnapshotLabel(state)]
      ];
      const caps2 = [
        ['本机接口与配置', true, 'IP Helper GetAdaptersInfo / GetIpAddrTable'],
        ['端口与套接字', true, 'IP Helper GetTcpTable / GetUdpTable'],
        ['连通性探测', state.real, caps.windows ? 'IcmpSendEcho' : '浏览器演示'],
        ['服务与终端', true, 'Node net / dgram / ftp + ssh2'],
        ['IP 绑定与路由', caps.mutations, 'New-NetIPAddress / CreateIpForwardEntry'],
        ['MAC 修改', caps.macSpoof, '注册表 NetworkAddress 覆盖'],
        ['实时捕获', caps.capture, 'Npcap wpcap_open + 捕获线程'],
        ['原始报文发送', caps.send, 'Npcap pcap_sendpacket']
      ];
      content = '<div class="settings-section">' +
        '<div class="settings-section-title">本地引擎状态</div><div class="settings-section-sub">数据由本机 IP Helper、Npcap 与系统命令行读取，不来自任何内置样例。</div>' +
        '<div class="info-grid">' + rows.map(r => '<div class="info-row"><span class="k">' + esc(r[0]) + '</span><span class="v sans">' + esc(String(r[1] == null ? '—' : r[1])) + '</span></div>').join('') + '</div>' +
        '<div class="btn-group" style="margin-top:14px"><button class="btn primary" data-action="engine-refresh">' + icon('refresh') + '重新读取本机配置</button><button class="btn" data-action="engine-diagnostics">' + icon('file') + '生成诊断报告</button></div>' +
        (state.real && !caps.mutations ? '<div class="mini-note" style="margin-top:12px;border-color:var(--amber-line);background:var(--amber-soft)">' + icon('alert') + '<span>IP 绑定、路由写入与 MAC 修改需要管理员权限。请以管理员身份重新运行 NetDeck。</span></div>' : '') +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">功能可用性</div><div class="settings-section-sub">按检测到的系统能力开放；能力缺失时功能保持禁用，不会用模拟数据填充界面。</div>' +
        '<div class="capability-grid">' + caps2.map(x => '<div class="capability ' + (x[1] ? 'on' : 'off') + '"><span class="dot-status ' + (x[1] ? 'ok' : 'off') + '"></span><div><div class="capability-name">' + esc(x[0]) + '</div><div class="capability-src">' + esc(x[2]) + '</div></div></div>').join('') + '</div>' +
      '</div>';
    } else if (tab === 'shortcuts') {
      const rows = [
        ['打开命令面板', 'Ctrl', 'K'], ['收起 / 展开导航', 'Ctrl', 'B'], ['切换主题', 'Ctrl', 'Shift', 'L'],
        ['开始 / 停止捕获', 'F8'], ['新建终端会话', 'Ctrl', 'T'], ['终端快速命令', 'Ctrl', '1 … 9'], ['刷新当前视图', 'F5']
      ];
      content = '<div class="settings-section">' +
        '<div class="settings-section-title">键盘快捷键</div><div class="settings-section-sub">全局快捷键在任意模块生效。</div>' +
        '<div class="table-wrap" style="border:1px solid var(--line);border-radius:10px"><table class="data compact"><thead><tr><th>操作</th><th class="right">快捷键</th></tr></thead><tbody>' +
        rows.map(r => '<tr><td class="primary-cell">' + esc(r[0]) + '</td><td class="right">' + r.slice(1).filter(Boolean).map(k => '<kbd style="margin-left:3px">' + esc(k) + '</kbd>').join('') + '</td></tr>').join('') +
        '</tbody></table></div>' +
      '</div>';
    } else {
      /* GitHub 入口：地址取自 window.NETDECK_GITHUB_REPO（定义在 js/data.js，只此一处）。
         未配置时整段不渲染；这里只拼链接，不请求仓库 API，也不做在线版本检查。 */
      const repoRaw = String(window.NETDECK_GITHUB_REPO || '').trim().replace(/\/+$/, '');
      const repoUrl = repoRaw && !/^https?:\/\//i.test(repoRaw) ? 'https://' + repoRaw : repoRaw;
      const repoLabel = repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/$/, '');
      const versionText = about.version || window.NETDECK_VERSION || '—';
      const githubSection = repoUrl
        ? '<div class="settings-section">' +
          '<div class="settings-section-title">更新与源码</div>' +
          '<div class="settings-section-sub">NetDeck 已在 GitHub 开源。新版本安装包、便携包与 <b>SHA256SUMS.txt</b> 校验和统一发布在 Releases，更新请到 GitHub 获取最新版本，不要从其它站点下载。</div>' +
          '<div class="row" style="gap:6px;margin-top:10px">' +
            '<a class="btn" href="' + esc(repoUrl) + '" target="_blank" rel="noopener">' + icon('code') + 'GitHub 仓库</a>' +
            '<a class="btn" href="' + esc(repoUrl) + '/releases" target="_blank" rel="noopener">' + icon('download') + '前往 Releases 下载</a>' +
            '<span class="xs muted">当前版本 v' + esc(versionText) + (repoLabel ? ' · ' + esc(repoLabel) : '') + '</span>' +
          '</div>' +
          '<div class="mini-note">' + icon('info') + '<span>下载后建议先比对 SHA256SUMS.txt 再安装；本页面只提供跳转，不会联网检查版本。</span></div>' +
        '</div>'
        : '';
      content = '<div class="settings-section">' +
        '<div class="about-block"><div class="about-logo"><svg viewBox="0 0 40 40" fill="none"><defs><linearGradient id="nda-bar" gradientUnits="userSpaceOnUse" x1="11.4" y1="10.2" x2="11.4" y2="29.8"><stop offset="0" stop-color="#34d399"/><stop offset=".6" stop-color="#22c4b0"/><stop offset="1" stop-color="#3b82f6"/></linearGradient><linearGradient id="nda-mint" gradientUnits="userSpaceOnUse" x1="11.4" y1="10.2" x2="27.6" y2="13"><stop offset="0" stop-color="#34d399"/><stop offset=".62" stop-color="#2dd4bf"/><stop offset="1" stop-color="#22d3ee"/></linearGradient><linearGradient id="nda-pulse" gradientUnits="userSpaceOnUse" x1="11.4" y1="24.1" x2="30" y2="11.2"><stop offset="0" stop-color="#2dd4bf"/><stop offset=".5" stop-color="#22b8e6"/><stop offset="1" stop-color="#3b82f6"/></linearGradient></defs><g stroke-linecap="round" stroke-linejoin="round"><path d="M11.4 10.2V29.8" stroke="url(#nda-bar)" stroke-width="2.4"/><path d="M11.4 10.2L19.8 21.7L25 15.8" stroke="url(#nda-mint)" stroke-width="2.4"/><path d="M25 15.8L26.9 13.7" stroke="#22d3ee" stroke-width=".8"/><path d="M11.4 24.1L14.8 20L19.8 26.3L29 15.5" stroke="url(#nda-pulse)" stroke-width="2.4"/><circle cx="27.6" cy="13" r=".95" stroke="#22d3ee" stroke-width=".7"/><circle cx="30" cy="11.2" r="1.3" stroke="#38bdf8" stroke-width=".85"/></g></svg></div><div><div style="font-size:16px;font-weight:700;letter-spacing:.02em">NetDeck（网台）</div><div class="help-text" style="margin-top:2px">面向网络工程师、开发者与极客的轻量单兵工作台</div><div class="row" style="gap:6px;margin-top:6px"><span class="badge accent">v' + esc(about.version || window.NETDECK_VERSION || '—') + '</span><span class="badge plain">' + (state.real ? '本地引擎' : '浏览器演示') + '</span></div></div></div>' +
      '</div>' +
      '<div class="settings-section">' +
        '<div class="settings-section-title">软件作者</div><div class="settings-section-sub">由 Netglimmer 工作室出品，软件一切解释权归 Netglimmer 工作室所有。</div>' +
        '<div class="row" style="gap:6px;margin-top:10px"><a class="btn" href="https://www.netglimmer.cn" target="_blank" rel="noopener">' + icon('globe') + '访问工作室</a><span class="dot-status ok"></span><span class="xs muted">全部数据保存在本机 · 不上传报文、凭据或配置</span></div>' +
      '</div>' +
      githubSection +
      '<div class="settings-section">' +
        '<div class="settings-section-title">鸣谢</div><div class="settings-section-sub">向 IPOP、LocalSend 相关软件致谢。</div>' +
      '</div>';
    }
    const activeTab = tabs.find(x => x.id === tab) || tabs[0];
    return '<section class="page">' +
      head(state, 'settings', '<button class="btn" data-action="reset-settings">' + icon('refresh') + '恢复默认</button><button class="btn primary" data-action="save-settings">' + icon('check') + '保存设置</button>') +
      '<div class="grid split-320">' +
        '<div class="card"><div class="card-body" style="padding:10px"><div class="settings-nav">' +
          tabs.map(x => '<button class="' + (tab === x.id ? 'active' : '') + '" data-action="settings-tab" data-tab="' + x.id + '">' + icon(x.icon) + x.label + '</button>').join('') +
        '</div><div class="divider"></div><div class="mini-note">' + icon('info') + '<span>设置与配置保存在本机数据目录，不会同步到云端。</span></div></div></div>' +
        '<div class="card"><div class="card-head"><div class="card-head-main"><h3 class="card-title">' + esc(activeTab.label) + '</h3><div class="card-sub">NetDeck 偏好设置</div></div><span class="badge plain">' + (state.real ? '本机生效' : '仅演示') + '</span></div><div class="card-body">' + content + '</div></div>' +
      '</div>' +
    '</section>';
  };

  Pages._hexPreview = hexPreview;
  Pages._previewBytes = previewByteArray;
  Pages._sendFieldsOf = fieldsOf;
  Pages._buildFrame = buildFrame;
  Pages._svcDraftOf = draftOf;
  Pages._svcConfig = serviceConfig;
  Pages._ftpUsers = ftpUsers;
  Pages._shareUsers = shareUsers;
  Pages._shareGuestRights = shareGuestRights;
  Pages._templates = TEMPLATE_LIST;
  Pages._variationFields = VARIATION_FIELDS;
  Pages._variationOf = variationOf;
  Pages._variationPresetFields = variationPresetFields;

  /* ============================================================
     LAN IM — 局域网即时通讯与文件传输
     ============================================================ */
  function lanIM_contactKey(contact) {
    return contact && (contact.fingerprint || contact.ip) || '';
  }
  Pages.lanim = function (state) {
    const lanim = state.lanim || {};
    const contacts = Array.isArray(lanim.contacts) ? lanim.contacts : [];
    const discussionGroups = Array.isArray(lanim.groups) ? lanim.groups : [];
    const selectedGroup = discussionGroups.find(group => group.id === state.lanimSelectedGroup) || null;
    const selectedIP = selectedGroup ? '' : (state.lanimSelected || (contacts.length > 0 ? lanIM_contactKey(contacts[0]) : ''));
    const selectedContact = selectedGroup ? null : (contacts.find(c => lanIM_contactKey(c) === selectedIP) || null);
    /* 全局消息缓存带会话口径：切换联系人后旧消息不能挂在新会话窗口里。 */
    const messages = selectedGroup
      ? (Array.isArray(window.lanIM_groupMessages) && window.lanIM_groupMessagesFor === selectedGroup.id ? window.lanIM_groupMessages : [])
      : (Array.isArray(window.lanIM_messages) && window.lanIM_messagesFor === selectedIP ? window.lanIM_messages : []);
    const draftKey = selectedGroup ? 'group:' + selectedGroup.id : selectedIP;
    const draft = (state.lanimDrafts && draftKey && state.lanimDrafts[draftKey]) || '';
    const running = lanim.running === true;
    const username = lanim.username || '';
    const localIP = lanim.ip || '—';
    const online = contacts.filter(c => c.status === 'online').length;
    const transfers = Array.isArray(lanim.transfers) ? lanim.transfers : [];
    const active = transfers.filter(t => !['complete', 'cancelled', 'expired', 'failed', 'rejected', 'error'].includes(t.status));
    const groupFingerprints = selectedGroup ? new Set((selectedGroup.members || []).map(member => member.fingerprint).filter(Boolean)) : null;
    const chatTransfers = selectedGroup
      ? active.filter(transfer => groupFingerprints.has(transfer.peerFingerprint))
      : (selectedContact ? active.filter(t => lanIM_transferMatchesContact(t, selectedContact)) : []);
    const port = Number(lanim.port) || 2425;
    const portText = (lanim.controlPort || (port + 1)) + ' / ' + (lanim.dataPort || (port + 2));
    const securityFingerprint = lanim.securityFingerprint || '';
    const scan = lanim.scan || {};
    const scanning = scan.running === true;
    const scanTotal = Number(scan.total) || 0;
    const scanDone = Number(scan.done) || 0;
    const keyword = String(state.lanimSearch || '').trim().toLowerCase();
    /* 批量删除的选择状态放在 state 而不是 DOM：patch 渲染会复用节点，
       只靠 checkbox.checked 会在下一次刷新时被 HTML 属性覆盖回去。 */
    const selectMode = state.lanimSelectMode === true;
    const selectedKeys = selectMode ? new Set(Array.isArray(state.lanimSelection) ? state.lanimSelection : []) : null;
    const visibleContacts = keyword
      ? contacts.filter(c => lanIM_matchKeyword(c, keyword))
      : contacts;
    /* 计数按“当前可见”口径：搜索过滤时“全选 N”只可能选中筛出来的那几条。 */
    const selectableKeys = visibleContacts.map(lanIM_contactKey).filter(Boolean);
    const visibleGroups = keyword
      ? discussionGroups.filter(group => String(group.name || '').toLowerCase().includes(keyword) ||
        (group.members || []).some(member => String(member.username || '').toLowerCase().includes(keyword) || String(member.ip || '').includes(keyword)))
      : discussionGroups;
    const starred = visibleContacts.filter(c => c.starred);
    const groups = new Map();
    const ungrouped = [];
    for (const contact of visibleContacts) {
      if (contact.starred) continue;
      const group = contact.group || '';
      if (!group) {
        ungrouped.push(contact);
        continue;
      }
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(contact);
    }
    const collapsedGroups = state.lanimCollapsedGroups || {};
    const listParts = [];
    const section = (iconName, label, count, key, items) => {
      const collapsed = !keyword && collapsedGroups[key] === true;
      listParts.push(lanIM_sectionTitle(iconName, label, count, key, collapsed, !keyword));
      if (!collapsed) listParts.push(items.map(c => lanIM_contactItem(c, selectedIP, selectMode, selectedKeys && selectedKeys.has(lanIM_contactKey(c)))).join(''));
    };
    if (starred.length) section('star-fill', '星标联系人', starred.length, 'star', starred);
    for (const entry of groups) {
      section('folder', entry[0], entry[1].length, 'contact-group:' + entry[0], entry[1]);
    }
    if (ungrouped.length) section('users', '局域网联系人', ungrouped.length, 'ungrouped', ungrouped);
    if (visibleGroups.length) {
      listParts.push(lanIM_sectionTitle('message', '讨论组', visibleGroups.length, 'discussions', collapsedGroups.discussions === true, !keyword));
      if (!keyword && collapsedGroups.discussions === true) {
        /* folded */
      } else {
        listParts.push(visibleGroups.map(group => lanIM_groupItem(group, selectedGroup && selectedGroup.id === group.id)).join(''));
      }
    }
    const contactList = contacts.length === 0 && visibleGroups.length === 0
      ? '<div class="empty-state">' + icon('users') + '<div>暂无联系人或讨论组</div>' +
        '<div class="mini-note">' + (running ? '等待同一网段的设备广播，或点击 + 手动添加 IP' : '启动服务后可自动发现同一网段的设备') + '</div>' +
        (running ? '' : '<button class="btn sm" data-action="lanim-start">' + icon('play') + '启动服务</button>') +
        '</div>'
      : (visibleContacts.length === 0 && visibleGroups.length === 0
        ? '<div class="empty-state">' + icon('search') + '<div>没有匹配的联系人或讨论组</div>' +
          '<div class="mini-note">试试备注、用户名、IP 或分组关键词</div></div>'
        : listParts.join(''));
    const pendingTotal = Number(lanim.pending) || 0;
    const unreachable = Number(lanim.unreachable) || 0;
    const scanBar = '<div class="lanim-scan-bar">' +
      '<button class="btn sm block lanim-scan-open' + (scanning ? ' scanning' : '') + '" data-action="lanim-scan-open" title="' +
        esc(scanning ? '查看扫描进度或停止扫描' : '扫描指定 IP 或 IP 段') + '">' +
        icon('scan') + '<span>' + (scanning ? '扫描中 ' + scanDone + '/' + scanTotal + ' · 发现 ' + (Number(scan.found) || 0) : '局域网扫描') + '</span>' +
        (scanning ? '<span class="lanim-scan-dot"></span>' : '') +
      '</button>' +
    '</div>';

    const headExtra = '<div class="lanim-head">' +
      '<span class="chip"><span class="dot-status ' + (running ? 'ok' : 'off') + '"></span>' + (running ? '服务运行中' : '服务未启动') + '</span>' +
      '<span class="chip">' + icon('user') + ' ' + esc(username || '未设置用户名') + '</span>' +
      '<span class="chip mono">' + esc(localIP) + '</span>' +
      '<span class="chip">' + icon('lock') + ' 签名加密通讯</span>' +
      (running
        ? '<button class="btn sm" data-action="lanim-stop">' + icon('stop') + '停止服务</button>'
        : '<button class="btn primary small" data-action="lanim-start">' + icon('play') + '启动服务</button>') +
    '</div>';

    return '<section class="page lanim-page">' +
      head(state, 'lanim', headExtra) +
      '<div class="grid lanim-shell' + (state.lanimMobileChat ? ' chat-open' : '') + '">' +
        '<div class="card lanim-sidebar">' +
          '<div class="card-head"><div class="card-head-main"><h3 class="card-title">会话</h3>' +
            '<div class="card-sub">' + online + ' 在线 · ' + contacts.length + ' 个设备 · ' + discussionGroups.length + ' 个讨论组' +
              (pendingTotal > 0 ? ' · <span class="lanim-pending-text">' + pendingTotal + ' 条待发送</span>' : '') +
              (unreachable > 0 ? ' · <span class="lanim-warn-text">' + unreachable + ' 个控制通道异常</span>' : '') +
            '</div></div>' +
            '<div class="card-actions">' +
              '<button class="btn icon-only sm" data-action="lanim-refresh" title="刷新会话">' + icon('refresh') + '</button>' +
              '<button class="btn icon-only sm" data-action="lanim-create-group" title="创建讨论组">' + icon('users') + '</button>' +
              '<button class="btn icon-only sm" data-action="lanim-add-contact" title="添加设备">' + icon('plus') + '</button>' +
              /* 批量入口放在头部而不是工具条：工具条在窄窗口只有两行余量，多一个文字按钮
                 就会撑成三行，把联系人列表挤掉一条。头部图标本来就在做同类列表管理。 */
              (selectMode
                ? '<button class="btn icon-only sm" data-action="lanim-select-exit" title="退出批量管理">' + icon('close') + '</button>'
                : '<button class="btn icon-only sm" data-action="lanim-select-mode" title="批量管理联系人（勾选后批量删除）">' + icon('list') + '</button>') +
            '</div>' +
          '</div>' +
          '<div class="lanim-search-wrap">' +
            '<input class="input lanim-search" type="text" data-lanim-search value="' + esc(keyword ? state.lanimSearch || '' : '') + '" placeholder="搜索备注、用户名、IP 或讨论组">' +
          '</div>' +
          (selectMode
            ? '<div class="lanim-tools lanim-select-bar">' +
                '<span class="lanim-select-count">已选 ' + (selectedKeys ? selectedKeys.size : 0) + ' / ' + selectableKeys.length + '</span>' +
                '<button class="btn sm ghost" data-action="lanim-select-all">' + icon('check') + '全选</button>' +
                '<button class="btn sm ghost" data-action="lanim-select-none">' + icon('close') + '清空</button>' +
                '<button class="btn sm danger" data-action="lanim-delete-selected">' + icon('trash') + '删除所选</button>' +
                '<button class="btn sm ghost" data-action="lanim-select-exit">退出</button>' +
              '</div>'
            : '<div class="lanim-tools">' +
            '<button class="btn sm ghost" data-action="lanim-recent">' + icon('clock') + '最近</button>' +
            '<button class="btn sm ghost" data-action="lanim-batch-files">' + icon('send') + '文件群发</button>' +
            '<button class="btn sm ghost" data-action="lanim-clipboard">' + icon('copy') + '剪贴板' +
              (((lanim.clipboard && lanim.clipboard.pending) || []).length ? '<span class="lanim-tool-count">' + lanim.clipboard.pending.length + '</span>' : '') + '</button>' +
            '<button class="btn sm ghost" data-action="lanim-endpoints">' + icon('globe') + '跨网段</button>' +
          '</div>') +
          scanBar +
          '<div class="card-body lanim-contact-list">' + contactList + '</div>' +
          /* 原来这一整块“本机名片 / 发现端口 / 通讯加密”常驻侧栏，占掉近一半高度，
             联系人列表只剩三四行。现在收进“通讯设置”弹窗，侧栏只留一行状态摘要：
             这些信息是看一眼就够的，改它们是偶尔一次。 */
          '<div class="lanim-identity-bar">' +
            '<span class="lanim-identity-sum" title="本机名片：' + esc(username || '未设置用户名') +
              ' · 发现 UDP ' + port + ' / 控制 TCP ' + esc(portText) + ' · ' + (running ? '监听已开启' : '等待启动') +
              ' · 控制消息 Ed25519 签名，文件内容 AES-256-GCM 加密，设备指纹 ' + esc(securityFingerprint) + '">' +
              '<span class="lanim-identity-av">' + lanIM_avatarHtml(lanim.avatar, username || localIP) + '</span>' +
              '<b class="lanim-identity-name">' + esc(username || '未设置用户名') + '</b>' +
              '<span class="mono">UDP ' + port + '</span>' +
              '<span class="mono">TCP ' + esc(portText) + '</span>' +
              '<span class="lanim-tag group">' + icon('lock') + '加密</span>' +
            '</span>' +
            '<button class="btn sm" data-action="lanim-settings">' + icon('settings') + '通讯设置</button>' +
          '</div>' +
        '</div>' +
        '<div class="card lanim-chat" data-lanim-chat>' +
          (selectedGroup
            ? lanIM_groupChatPanel(selectedGroup, messages, lanim, chatTransfers, draft)
            : (selectedContact
              ? lanIM_chatPanel(selectedContact, messages, lanim, chatTransfers, draft, transfers)
              : '<div class="card-body"><div class="empty-state">' + icon('message') +
                '<div>选择联系人或讨论组开始聊天</div>' +
                '<div class="mini-note">同一网段会自动发现；跨网段请使用「跨网段」手动端点诊断。</div></div></div>')) +
        '</div>' +
      '</div>' +
    '</section>';
  };

  function lanIM_sectionTitle(iconName, label, count, groupKey, collapsed, collapsible) {
    const content = icon(iconName) + '<span>' + esc(label) + '</span><em>' + count + '</em>' +
      (collapsible ? '<span class="lanim-section-chevron">' + icon('chevron-right') + '</span>' : '');
    return collapsible
      ? '<button type="button" class="lanim-section' + (collapsed ? ' collapsed' : '') + '" data-action="lanim-toggle-group" data-group="' + esc(groupKey) + '" aria-expanded="' + (collapsed ? 'false' : 'true') + '">' + content + '</button>'
      : '<div class="lanim-section">' + content + '</div>';
  }

  /* 头像三态：上传图（data URL）> 内置样式（preset:N）> 名字首字生成色环。
     生成色取自八款内置样式同一组色相，保证整页头像色彩同源。 */
  const LANIM_AVATAR_PRESETS = [
    { name: '环流', hue: 210, svg: '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="12.5" fill="none" stroke="#6ab0ff" stroke-width="2.4"/><circle cx="20" cy="20" r="4.6" fill="#6ab0ff"/><circle cx="30.5" cy="13" r="2.6" fill="#bcd9ff"/></svg>' },
    { name: '闪电', hue: 28, svg: '<svg viewBox="0 0 40 40"><path d="M22.5 6 12 22h7l-2.5 12L28 17h-7l1.5-11z" fill="#ffb454"/></svg>' },
    { name: '波列', hue: 160, svg: '<svg viewBox="0 0 40 40"><path d="M8 14c4-4 8 4 12 0s8 4 12 0M8 21c4-4 8 4 12 0s8 4 12 0M8 28c4-4 8 4 12 0s8 4 12 0" fill="none" stroke="#5fd4a0" stroke-width="2.4" stroke-linecap="round"/></svg>' },
    { name: '峰线', hue: 340, svg: '<svg viewBox="0 0 40 40"><path d="M6 30 16 12l7 12 4-6 7 12z" fill="#ff7ab0"/><path d="M16 12l4 7-4 6-4-6z" fill="#ffd0e4"/></svg>' },
    { name: '轨道', hue: 265, svg: '<svg viewBox="0 0 40 40"><ellipse cx="20" cy="20" rx="14" ry="6" fill="none" stroke="#b78cff" stroke-width="2.2" transform="rotate(-24 20 20)"/><circle cx="20" cy="20" r="5" fill="#b78cff"/><circle cx="31" cy="14.5" r="2.4" fill="#e2d4ff"/></svg>' },
    { name: '矩阵', hue: 95, svg: '<svg viewBox="0 0 40 40"><rect x="9" y="9" width="9.5" height="9.5" rx="2.5" fill="#a3d977"/><rect x="21.5" y="9" width="9.5" height="9.5" rx="2.5" fill="#d3ecb4"/><rect x="9" y="21.5" width="9.5" height="9.5" rx="2.5" fill="#d3ecb4"/><rect x="21.5" y="21.5" width="9.5" height="9.5" rx="2.5" fill="#a3d977"/></svg>' },
    { name: '六棱', hue: 190, svg: '<svg viewBox="0 0 40 40"><path d="M20 7l11 6.5v13L20 33 9 26.5v-13z" fill="none" stroke="#59c8e6" stroke-width="2.4"/><circle cx="20" cy="20" r="4.2" fill="#59c8e6"/></svg>' },
    { name: '星芒', hue: 15, svg: '<svg viewBox="0 0 40 40"><path d="M20 6l3.4 10.6L34 20l-10.6 3.4L20 34l-3.4-10.6L6 20l10.6-3.4z" fill="#ff8f6b"/></svg>' }
  ];
  function lanIM_avatarHash(seed) {
    const text = String(seed || '');
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return hash;
  }
  function lanIM_avatarHtml(value, seed) {
    const text = String(value || '');
    if (/^data:image\//i.test(text)) return '<span class="lanim-avatar"><img src="' + esc(text) + '" alt=""></span>';
    const preset = /^preset:([0-7])$/.exec(text);
    if (preset) {
      const item = LANIM_AVATAR_PRESETS[Number(preset[1])];
      return '<span class="lanim-avatar preset" style="--av-h:' + item.hue + '">' + item.svg + '</span>';
    }
    const hue = LANIM_AVATAR_PRESETS[lanIM_avatarHash(seed) % LANIM_AVATAR_PRESETS.length].hue;
    const ch = (String(seed || '').trim().charAt(0) || '?').toUpperCase();
    return '<span class="lanim-avatar generated" style="--av-h:' + hue + '"><b>' + esc(ch) + '</b></span>';
  }
  Pages._lanIM_avatarHtml = lanIM_avatarHtml;
  Pages._lanIM_time = lanIM_time;
  Pages._lanIM_relative = lanIM_relative;
  Pages._lanIM_avatarPresets = LANIM_AVATAR_PRESETS;

  /* 搜索命中口径：备注、名片名、主地址、历史地址、分组。列表渲染和“全选”必须用同一套
     规则，否则会出现“看不见的联系人被删掉”。导出给 app.js 复用。 */
  function lanIM_matchKeyword(contact, keyword) {
    const text = String(keyword || '').trim().toLowerCase();
    if (!text) return true;
    return [lanIM_displayName(contact), contact.username, contact.ip, contact.group]
      .some(value => String(value || '').toLowerCase().includes(text)) ||
      (Array.isArray(contact.addresses) ? contact.addresses : [])
        .some(address => String(address).toLowerCase().includes(text));
  }
  Pages._lanIM_matchKeyword = lanIM_matchKeyword;

  /* 显示名统一口径：备注 > 名片用户名 > IP。联系人行、会话标题、搜索、通知都走这里，
     否则改了备注只会换掉列表里的名字，弹窗和提醒里还是旧名片名。 */
  function lanIM_displayName(contact) {
    if (!contact) return '';
    return String(contact.remark || contact.displayName || contact.username || contact.ip || 'Unknown');
  }

  /* 状态只显示“在线 / 离线”：过去这里还拼了“刚刚在线”“3 分钟前”，
     那是心跳刷新出来的噪音，只会让人误以为状态有很多种。真正的故障提示
     （控制通道异常）保留，因为它需要用户去处理。 */
  function lanIM_contactStatusText(contact) {
    const online = contact.status === 'online';
    if (online && contact.reachable === false) return '在线 · <span class="lanim-warn-text" title="' +
      esc(contact.transportError || '控制通道不可达') + '">控制通道异常</span>';
    return online ? '在线' : '离线';
  }

  function lanIM_contactMetaTitle(contact) {
    const parts = [];
    if (contact.status !== 'online' && contact.lastSeen) parts.push('最后在线 ' + lanIM_relative(contact.lastSeen));
    if (contact.previousIP && contact.previousIP !== contact.ip) parts.push('曾使用地址 ' + contact.previousIP);
    const addresses = (Array.isArray(contact.addresses) ? contact.addresses : []).filter(Boolean);
    if (addresses.length > 1) parts.push('已知地址 ' + addresses.join('、'));
    if (contact.transportError && contact.status === 'online' && contact.reachable !== false) parts.push(contact.transportError);
    return parts.join(' · ');
  }

  function lanIM_contactItem(contact, selectedIP, selectMode, checked) {
    const contactKey = lanIM_contactKey(contact);
    const isSelected = contactKey === selectedIP;
    const statusClass = contact.status === 'online' ? 'ok' : 'off';
    const statusText = lanIM_contactStatusText(contact);
    const unread = Number(contact.unread) || 0;
    const pending = Number(contact.pending) || 0;
    const blocked = contact.status === 'online' && contact.reachable === false;
    const sourceTag = contact.source === 'manual' ? '手动' : (contact.source === 'scan' ? '扫描' : '');
    const moved = contact.previousIP && contact.previousIP !== contact.ip;
    const box = selectMode
      ? '<label class="lanim-contact-check" data-lanim-check><input type="checkbox" data-lanim-contact-check value="' + esc(contactKey) + '"' +
        (checked ? ' checked' : '') + ' aria-label="选择联系人"></label>'
      : '';
    return '<div class="lanim-contact ' + (isSelected ? 'selected' : '') + (blocked ? ' warn' : '') + (selectMode ? ' selecting' : '') +
      '" data-action="lanim-select-contact" data-ip="' + esc(contactKey) + '" data-contact-ip="' + esc(contact.ip) + '" data-fingerprint="' + esc(contact.fingerprint || '') + '">' +
      box +
      '<div class="lanim-contact-main">' +
        '<div class="lanim-contact-avatar' + (contact.starred ? ' starred' : '') + '">' + lanIM_avatarHtml(contact.avatar || contact.peerAvatar, contact.username || contact.ip) + '</div>' +
        '<div class="lanim-contact-info">' +
          '<div class="lanim-contact-name">' + esc(lanIM_displayName(contact)) +
            (contact.remark && contact.remark !== contact.username ? '<span class="lanim-tag">备注</span>' : '') +
            (contact.starred ? '<span class="lanim-star-mark">' + icon('star-fill') + '</span>' : '') +
            (sourceTag ? '<span class="lanim-tag">' + sourceTag + '</span>' : '') +
            (contact.group ? '<span class="lanim-tag group">' + esc(contact.group) + '</span>' : '') + '</div>' +
          '<div class="lanim-contact-meta" title="' + esc(lanIM_contactMetaTitle(contact)) + '"><span class="dot-status ' + statusClass + '"></span>' +
            esc(contact.ip) + (moved ? '<span class="lanim-ip-moved" title="' + esc('该设备已从 ' + contact.previousIP + ' 更换为当前地址') + '">' + icon('refresh') + '</span>' : '') + ' · ' +
            statusText +
            (pending > 0 ? ' · <span class="lanim-pending-text">' + pending + ' 条待发送</span>' : '') + '</div>' +
        '</div>' +
        (unread > 0 ? '<span class="lanim-unread">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
        '<button type="button" class="btn icon-only sm lanim-contact-more" data-action="lanim-contact-menu" data-ip="' + esc(contactKey) + '" title="联系人操作" aria-label="联系人操作">' + icon('more') + '</button>' +
      '</div>' +
    '</div>';
  }
  Pages._lanIM_displayName = lanIM_displayName;
  Pages._lanIM_contactItem = lanIM_contactItem;

  function lanIM_groupItem(group, selected) {
    const unread = Number(group.unread) || 0;
    const count = Number(group.memberCount) || (Array.isArray(group.members) ? group.members.length : 0);
    const online = Number(group.onlineCount) || 0;
    return '<div class="lanim-contact lanim-group' + (selected ? ' selected' : '') + '" data-action="lanim-select-group" data-group-id="' + esc(group.id) + '">' +
      '<div class="lanim-contact-main">' +
        '<div class="lanim-contact-avatar group-avatar">' + icon('users') + '</div>' +
        '<div class="lanim-contact-info">' +
          '<div class="lanim-contact-name">' + esc(group.name || '讨论组') + '<span class="lanim-tag group">讨论组</span></div>' +
          '<div class="lanim-contact-meta"><span class="dot-status ' + (online > 0 ? 'ok' : 'off') + '"></span>' + count + ' 位成员 · ' + online + ' 在线' +
            (group.updatedAt ? ' · ' + lanIM_relative(group.updatedAt) : '') + '</div>' +
        '</div>' +
        (unread > 0 ? '<span class="lanim-unread">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
        '<button type="button" class="btn icon-only sm lanim-contact-more" data-action="lanim-group-menu" data-group-id="' + esc(group.id) + '" title="讨论组操作" aria-label="讨论组操作">' + icon('more') + '</button>' +
      '</div>' +
    '</div>';
  }

  function lanIM_groupChatPanel(group, messages, lanim, transfers, draft) {
    const members = Array.isArray(group.members) ? group.members : [];
    const count = Number(group.memberCount) || members.length;
    const online = Number(group.onlineCount) || members.filter(member => member.status === 'online').length;
    const running = lanim.running === true;
    const banner = !running
      ? '<div class="lanim-banner">' + icon('info') + '<span>服务未启动，无法发送或接收讨论组消息。</span></div>'
      : '';
    const list = messages.length === 0
      ? '<div class="empty-state">' + icon('message') + '<div>暂无群消息</div><div class="mini-note">消息会独立发送给每位成员；离线成员进入待发送队列。</div></div>'
      : messages.map(message => {
        const peer = members.find(member => member.fingerprint === message.senderFingerprint);
        return lanIM_messageBubble(message, peer ? peer.avatar : '', lanim.avatar, lanim.username, true);
      }).join('');
    return '<div class="card-head lanim-chat-head">' +
      '<div class="lanim-peer">' +
        '<div class="lanim-contact-avatar group-avatar">' + icon('users') + '</div>' +
        '<div><div class="card-title">' + esc(group.name || '讨论组') + '</div>' +
          '<div class="card-sub"><span class="dot-status ' + (online > 0 ? 'ok' : 'off') + '"></span>' + count + ' 位成员 · ' + online + ' 在线</div></div>' +
      '</div>' +
      '<div class="card-actions">' +
        '<button type="button" class="btn icon-only sm lanim-back" data-action="lanim-back-contacts" title="返回会话" aria-label="返回会话">' + icon('chevron-right') + '</button>' +
        '<button class="btn sm" data-action="lanim-group-members" data-group-id="' + esc(group.id) + '">' + icon('users') + '成员</button>' +
        '<button class="btn sm" data-action="lanim-batch-files" data-group-id="' + esc(group.id) + '">' + icon('send') + '群发文件</button>' +
        '<button class="btn sm ghost" data-action="lanim-clear-group-messages" data-group-id="' + esc(group.id) + '">' + icon('trash') + '清空记录</button>' +
        '<button class="btn icon-only sm" data-action="lanim-group-menu" data-group-id="' + esc(group.id) + '" title="讨论组操作">' + icon('more') + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="card-body lanim-messages" data-lanim-messages>' + banner + list + '</div>' +
    (transfers.length > 0 ? '<div class="lanim-transfers">' + transfers.map(transfer => lanIM_transferCard(transfer)).join('') + '</div>' : '') +
    '<div class="card-foot lanim-input-row">' +
      '<button class="btn icon-only" data-action="lanim-group-send-image" data-group-id="' + esc(group.id) + '" title="发送图片">' + icon('image') + '</button>' +
      '<textarea class="input lanim-input" data-lanim-input rows="1" placeholder="输入群消息；Enter 发送，Shift+Enter 换行">' + esc(draft) + '</textarea>' +
      '<button class="btn primary" data-action="lanim-send-group-message" data-group-id="' + esc(group.id) + '">' + icon('send') + '发送</button>' +
    '</div>';
  }

  function lanIM_chatPanel(contact, messages, lanim, transfers, draft, allTransfers) {
    const contactKey = lanIM_contactKey(contact);
    const statusClass = contact.status === 'online' ? 'ok' : 'off';
    const running = lanim.running === true;
    const pending = Number(contact.pending) || 0;
    const blocked = contact.status === 'online' && contact.reachable === false;
    const metaTitle = lanIM_contactMetaTitle(contact);
    let banner = running ? '' :
      '<div class="lanim-banner">' + icon('info') + '<span>服务未启动，无法收发消息。点击右上角“启动服务”后开始监听。</span></div>';
    if (running && blocked) {
      banner += '<div class="lanim-banner warn">' + icon('alert') + '<span>联系人显示在线（发现广播可达），但控制通道连不上，消息会进入待发送队列。' +
        esc(contact.transportError || '对端可能拦截了入站 TCP，或安全软件阻止连接。') +
        '<button class="btn sm" data-action="lanim-probe-contact" data-ip="' + esc(contactKey) + '">' + icon('refresh') + '重新连接</button></span></div>';
    }
    if (pending > 0) {
      banner += '<div class="lanim-banner pending">' + icon('clock') + '<span>有 ' + pending + ' 条消息待发送，服务每 20 秒自动重试。' +
        '<button class="btn sm" data-action="lanim-retry-all" data-ip="' + esc(contactKey) + '">' + icon('refresh') + '立即重发</button>' +
        '<button class="btn sm ghost" data-action="lanim-cancel-all" data-ip="' + esc(contactKey) + '">' + icon('close') + '全部取消</button></span></div>';
    }
    const taskIndex = new Map();
    for (const task of (Array.isArray(allTransfers) ? allTransfers : [])) {
      if (task && task.transferId) taskIndex.set(String(task.transferId), task);
    }
    const list = messages.length === 0
      ? '<div class="empty-state">' + icon('message') + '<div>暂无消息</div>' +
        '<div class="mini-note">直接输入文字即可发送；粘贴或拖入图片、文件会自动按类型发送。离线消息会在对方上线后补发。</div></div>'
      : messages.map(m => lanIM_messageBubble(m, contact.avatar || contact.peerAvatar, lanim.avatar, lanim.username, false, taskIndex)).join('');

    return '<div class="card-head lanim-chat-head">' +
      '<div class="lanim-peer">' +
        '<div class="lanim-contact-avatar">' + lanIM_avatarHtml(contact.avatar || contact.peerAvatar, contact.username || contact.ip) + '</div>' +
        '<div><div class="card-title">' + esc(lanIM_displayName(contact)) +
          (contact.remark && contact.username ? '<span class="lanim-name-origin" title="名片名">' + esc(contact.username) + '</span>' : '') + '</div>' +
          '<div class="card-sub"' + (metaTitle ? ' title="' + esc(metaTitle) + '"' : '') + '><span class="dot-status ' + statusClass + '"></span>' +
            esc(contact.ip) + ' · ' + (blocked ? '在线 · 控制通道异常' : (contact.status === 'online' ? '在线' : '离线')) +
          (contact.source === 'manual' ? ' · 手动添加' : (contact.source === 'scan' ? ' · 扫描发现' : ' · 自动发现')) +
          (contact.starred ? ' · 星标' : '') + (contact.group ? ' · ' + esc(contact.group) : '') + '</div></div>' +
      '</div>' +
      '<div class="card-actions">' +
        '<button type="button" class="btn icon-only sm lanim-back" data-action="lanim-back-contacts" title="返回联系人" aria-label="返回联系人">' + icon('chevron-right') + '</button>' +
        '<button class="btn icon-only sm" data-action="lanim-open-avatar" data-ip="' + esc(contactKey) + '" title="设置头像">' + icon('user') + '</button>' +
        '<button class="btn sm" data-action="lanim-send-file" data-ip="' + esc(contactKey) + '" title="发送文件">' + icon('file') + '发送文件</button>' +
        '<button class="btn sm" data-action="lanim-send-folder" data-ip="' + esc(contactKey) + '" title="发送文件夹">' + icon('folder') + '发送文件夹</button>' +
        '<button class="btn sm ghost" data-action="lanim-transfer-history" title="查看传输记录">' + icon('clock') + '传输记录</button>' +
        '<button class="btn sm ghost" data-action="lanim-clear-messages" data-ip="' + esc(contactKey) + '" data-contact-ip="' + esc(contact.ip) + '" title="清空聊天记录">' + icon('trash') + '清空记录</button>' +
      '</div>' +
    '</div>' +
    '<div class="card-body lanim-messages" data-lanim-messages>' + banner + list + '</div>' +
    (transfers.length > 0 ? '<div class="lanim-transfers">' + transfers.map(t => lanIM_transferCard(t)).join('') + '</div>' : '') +
    '<div class="card-foot lanim-input-row">' +
      '<button class="btn icon-only" data-action="lanim-send-image" data-ip="' + esc(contactKey) + '" title="发送图片（也可直接粘贴或拖入）">' + icon('image') + '</button>' +
      '<textarea class="input lanim-input" data-lanim-input rows="1" placeholder="输入消息；可直接粘贴或拖入图片、文件。Enter 发送，Shift+Enter 换行">' + esc(draft) + '</textarea>' +
      '<button class="btn primary" data-action="lanim-send-message" data-ip="' + esc(contactKey) + '">' + icon('send') + '发送</button>' +
    '</div>';
  }

  function lanIM_transferMatchesContact(transfer, contact) {
    if (!contact) return false;
    if (contact.fingerprint && transfer.peerFingerprint) return transfer.peerFingerprint === contact.fingerprint;
    return transfer.peer === contact.ip;
  }

  function lanIM_transferStatus(transfer) {
    const labels = {
      asked: transfer.direction === 'send' ? '等待对方接受' : '等待接受',
      accepted: '已接受，等待连接',
      transferring: '传输中',
      paused: transfer.pauseSource === 'peer' ? '对方已暂停' : '已暂停',
      interrupted: '连接中断，等待重试',
      failed: '传输失败',
      expired: '请求已超时',
      cancelled: '已取消',
      rejected: '已拒绝',
      complete: '已完成'
    };
    return labels[transfer.status] || transfer.status || '未知状态';
  }

  function lanIM_transferEta(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '';
    if (value < 60) return '剩余 ' + Math.max(1, Math.ceil(value)) + ' 秒';
    if (value < 3600) return '剩余 ' + Math.ceil(value / 60) + ' 分钟';
    return '剩余 ' + Math.ceil(value / 3600) + ' 小时';
  }

  function lanIM_transferCard(transfer) {
    const percent = Math.max(0, Math.min(100, Number(transfer.percent) || 0));
    const speed = Number(transfer.speed) || 0;
    const direction = transfer.direction === 'send' ? '发送' : '接收';
    const total = Number(transfer.total || transfer.totalSize || transfer.fileSize) || 0;
    const status = transfer.status || 'transferring';
    const id = esc(transfer.transferId || '');
    const actions = [];
    const action = (name, label, iconName, danger) => {
      actions.push('<button type="button" class="btn sm' + (danger ? ' danger' : ' ghost') + '" data-action="lanim-' + name + '-transfer" data-transfer-id="' + id + '">' + icon(iconName) + label + '</button>');
    };
    if (transfer.canPause) action('pause', '暂停', 'stop');
    if (transfer.canResume) action('resume', '继续', 'play');
    if (transfer.canRetry) action('retry', status === 'asked' ? '重发请求' : '重试', 'refresh');
    if (transfer.canCancel) action('cancel', '取消', 'close', true);
    if (transfer.canOpenFile) actions.push('<button type="button" class="btn sm ghost" data-action="lanim-open-transfer-file" data-transfer-id="' + id + '">' + icon('external') + '打开文件</button>');
    if (transfer.canOpenDirectory) actions.push('<button type="button" class="btn sm ghost" data-action="lanim-open-transfer-directory" data-transfer-id="' + id + '">' + icon('folder') + '打开目录</button>');
    const rate = speed > 0 ? lanIM_size(speed) + '/s' : (status === 'transferring' ? '0 B/s' : '');
    const eta = lanIM_transferEta(transfer.etaSeconds);
    const error = transfer.error && ['failed', 'interrupted', 'cancelled', 'expired', 'rejected', 'paused'].includes(status)
      ? '<div class="lanim-transfer-error" title="' + esc(transfer.error) + '">' + icon('alert') + '<span>' + esc(transfer.error) + '</span></div>'
      : '';
    return '<div class="lanim-transfer status-' + esc(status) + '" data-transfer-id="' + id + '">' +
      '<div class="lanim-transfer-head">' +
        '<span class="lanim-transfer-name" title="' + esc(transfer.savedPath || transfer.sourcePath || transfer.fileName || '') + '">' + icon(transfer.isFolder ? 'folder' : 'file') + esc(transfer.fileName || '文件') + '</span>' +
        '<span class="lanim-transfer-meta">' + direction + ' · ' + esc(lanIM_transferStatus(transfer)) + ' · ' + percent + '%' + (rate ? ' · ' + rate : '') + '</span>' +
      '</div>' +
      '<div class="lanim-progress"><span style="width:' + percent + '%"></span></div>' +
      '<div class="lanim-transfer-foot"><span>' + lanIM_size(transfer.transferred || 0) + ' / ' + lanIM_size(total) +
        (Number(transfer.fileCount) > 1 ? ' · ' + Number(transfer.fileCount) + ' 个文件' : '') + (eta ? ' · ' + eta : '') + '</span>' +
        '<span>' + esc(transfer.peerName || transfer.peer || '') + '</span></div>' +
      error +
      (actions.length ? '<div class="lanim-transfer-actions">' + actions.join('') + '</div>' : '') +
    '</div>';
  }
  Pages._lanIM_transferCard = lanIM_transferCard;

  /* 会话里的传输结果卡片：进度条属于传输面板，聊天气泡只需要回答
     “传了什么、成没成、文件现在在哪”。已完成的传输如果还能在任务表里找到，
     就给可点的打开按钮；任务已被清理时退回显示保存路径文本。 */
  function lanIM_transferBubble(message, task) {
    const note = message.transfer || {};
    const live = task || note;
    const status = live.status || note.status || 'complete';
    const done = status === 'complete';
    const outgoing = (live.direction || note.direction || 'send') === 'send';
    const name = note.fileName || live.fileName || '未命名文件';
    const isFolder = (typeof live.isFolder === 'boolean' ? live.isFolder : note.isFolder) === true;
    const size = Number(live.totalSize != null ? live.totalSize : note.totalSize) || 0;
    const count = Number(live.fileCount != null ? live.fileCount : note.fileCount) || 0;
    const meta = [];
    meta.push(outgoing ? '发送' : '接收');
    meta.push(isFolder ? '文件夹' : '文件');
    if (size) meta.push(lanIM_size(size));
    if (isFolder && count > 1) meta.push(count + ' 个文件');
    const actions = [];
    const transferId = esc(note.transferId || live.transferId || '');
    const openable = task && ['complete', 'failed', 'cancelled', 'expired'].includes(task.status);
    if (openable && task.canOpenFile) {
      actions.push('<button type="button" class="btn sm ghost" data-action="lanim-open-transfer-file" data-transfer-id="' + transferId + '">' +
        icon('external') + (outgoing ? '打开源文件' : '打开文件') + '</button>');
    }
    if (openable && task.canOpenDirectory) {
      actions.push('<button type="button" class="btn sm ghost" data-action="lanim-open-transfer-directory" data-transfer-id="' + transferId + '">' +
        icon('folder') + (outgoing ? '打开所在目录' : '保存到目录') + '</button>');
    }
    const pathText = !done ? '' : (outgoing ? (note.sourcePath || task && task.sourcePath || '') : (note.savedPath || (task && task.savedPath) || ''));
    const path = done && !actions.length && pathText
      ? '<div class="lanim-transfer-path mono" title="' + esc(pathText) + '">' + icon('folder') + '<span>' + esc(pathText) + '</span></div>'
      : '';
    const error = !done
      ? '<div class="lanim-transfer-error" title="' + esc(live.error || note.error || '') + '">' + icon('alert') +
        '<span>' + esc((live.error || note.error || lanIM_transferStatus({ status })) + '') + '</span></div>'
      : '';
    return '<div class="lanim-file-note status-' + esc(status) + (isFolder ? ' folder' : '') + '">' +
      '<span class="lanim-file-note-icon">' + icon(isFolder ? 'folder' : 'file') + '</span>' +
      '<span class="lanim-file-note-body">' +
        '<b class="lanim-file-note-name" title="' + esc(pathText || name) + '">' + esc(name) + '</b>' +
        '<span class="lanim-file-note-meta">' + esc(meta.join(' · ')) + ' · ' + esc(lanIM_transferStatus({ status })) + '</span>' +
        error + path +
      '</span>' +
      (actions.length ? '<span class="lanim-file-note-actions">' + actions.join('') + '</span>' : '') +
    '</div>';
  }

  function lanIM_messageBubble(message, peerAvatar, selfAvatar, selfName, groupMode, taskIndex) {
    const isIncoming = message.direction === 'incoming';
    const time = lanIM_time(message.timestamp);
    const content = String(message.content == null ? '' : message.content);

    if (message.msgType === 'system') {
      return '<div class="lanim-system">' + icon('info') + '<span>' + esc(content) + '</span>' +
        '<span class="lanim-bubble-time">' + time + '</span></div>';
    }

    let body;
    if (message.msgType === 'transfer' && message.transfer) {
      const taskId = String(message.transfer.transferId || '');
      body = lanIM_transferBubble(message, taskIndex && taskIndex.get ? taskIndex.get(taskId) : null);
    } else if (message.msgType === 'image') {
      if (/^data:image\//i.test(content) || /^https?:\/\//i.test(content)) {
        body = '<img src="' + esc(content) + '" class="lanim-image" alt="图片">';
      } else {
        body = '<div class="lanim-text">' + esc(content) + '</div>';
      }
    } else if (message.msgType === 'code') {
      body = '<pre class="lanim-code"><code>' + esc(content) + '</code></pre>';
    } else if (message.msgType === 'markdown') {
      body = '<div class="lanim-markdown">' + lanIM_markdown(content) + '</div>';
    } else {
      body = '<div class="lanim-text">' + esc(content).replace(/\n/g, '<br>') + '</div>';
    }

    let status = '';
    if (message.msgType === 'transfer' && message.transfer) {
      /* 传输笔记是本机记录，不走消息 ACK：不给“已发送/重发”，状态写在卡片里。 */
      status = '';
    } else if (!isIncoming && groupMode) {
      const deliveries = Array.isArray(message.deliveries) ? message.deliveries : [];
      const sent = deliveries.filter(item => item.status === 'sent').length;
      const queued = deliveries.filter(item => item.status === 'queued').length;
      const failed = deliveries.filter(item => item.status === 'canceled').length;
      status = '<span class="lanim-status' + (queued ? ' queued' : '') + '" title="' +
        esc([sent ? sent + ' 人已送达' : '', queued ? queued + ' 人待发送' : '', failed ? failed + ' 人失败' : ''].filter(Boolean).join(' · ')) +
        '">' + sent + '/' + deliveries.length + ' 已送达</span>';
    } else if (!isIncoming) {
      const ip = message.deviceId || message.to_ip || '';
      const id = esc(message.id || '');
      const retry = '<button class="lanim-msg-action" data-action="lanim-retry-message" data-ip="' + esc(ip) +
        '" data-id="' + id + '" title="重新发送">' + icon('refresh') + '</button>';
      if (message.status === 'queued') {
        const reason = message.lastError ? ' title="' + esc(message.lastError) + '"' : '';
        status = '<span class="lanim-status queued"' + reason + '>待发送</span>' + retry +
          '<button class="lanim-msg-action danger" data-action="lanim-cancel-message" data-ip="' + esc(ip) +
          '" data-id="' + id + '" title="取消发送">' + icon('close') + '</button>';
      } else if (message.status === 'canceled') {
        status = '<span class="lanim-status canceled">已取消</span>' + retry;
      } else {
        status = '<span class="lanim-status">已发送</span>';
      }
    }
    const note = (!isIncoming && message.status === 'queued' && message.lastError)
      ? '<div class="lanim-msg-error">' + icon('alert') + '<span>' + esc(message.lastError) + '</span></div>'
      : '';

    const bubble = '<div class="lanim-bubble ' + (isIncoming ? 'incoming' : 'outgoing') +
        (message.status === 'canceled' ? ' canceled' : '') +
        (message.msgType === 'transfer' && message.transfer ? ' has-file-note' : '') + '">' +
      '<div class="lanim-bubble-header">' +
        '<span class="lanim-bubble-user">' + esc(isIncoming ? (message.from_user || 'Unknown') : '我') + '</span>' +
        '<span class="lanim-bubble-time">' + time + status + '</span>' +
      '</div>' +
      body + note +
    '</div>';
    const avatar = isIncoming
      ? lanIM_avatarHtml(peerAvatar, message.from_user || message.from_ip)
      : lanIM_avatarHtml(selfAvatar, selfName || '我');
    return '<div class="lanim-bubble-row ' + (isIncoming ? 'incoming' : 'outgoing') + '">' +
      '<span class="lanim-bubble-av">' + avatar + '</span>' + bubble + '</div>';
  }

  function lanIM_size(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  function lanIM_time(ts) {
    const value = Number(ts) || 0;
    if (!value) return '';
    const date = new Date(value);
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    try {
      return date.toLocaleString('zh-CN', sameDay
        ? { hour: '2-digit', minute: '2-digit' }
        : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function lanIM_relative(ts) {
    const value = Number(ts) || 0;
    if (!value) return '未连接';
    const diff = Date.now() - value;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
    return Math.floor(diff / 86400000) + ' 天前';
  }

  function lanIM_mdInline(text) {
    return text
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code class="lanim-inline-code">$1</code>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  }

  function lanIM_markdown(text) {
    const lines = esc(String(text || '')).split('\n');
    const out = [];
    let inCode = false;
    let code = [];
    for (const raw of lines) {
      if (/^```/.test(raw.trim())) {
        if (inCode) {
          out.push('<pre class="lanim-code"><code>' + code.join('\n') + '</code></pre>');
          code = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        code.push(raw);
        continue;
      }
      const line = raw.trim();
      if (!line) {
        out.push('<div class="lanim-md-gap"></div>');
        continue;
      }
      if (/^#{1,3}\s+/.test(line)) {
        out.push('<div class="lanim-md-h">' + lanIM_mdInline(line.replace(/^#{1,3}\s+/, '')) + '</div>');
        continue;
      }
      if (/^[-*]\s+/.test(line)) {
        out.push('<div class="lanim-md-li">• ' + lanIM_mdInline(line.replace(/^[-*]\s+/, '')) + '</div>');
        continue;
      }
      out.push('<div>' + lanIM_mdInline(line) + '</div>');
    }
    if (inCode && code.length) out.push('<pre class="lanim-code"><code>' + code.join('\n') + '</code></pre>');
    return out.join('');
  }
})();
