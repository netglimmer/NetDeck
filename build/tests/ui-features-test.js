'use strict';
/* End-to-end checks for the 2.3.0 UI features against the live Electron app:
   ANSI colour rendering, in-screen command input, connection-list context
   menu, COM form + serial enumeration, streamed ping + stop, batch ping, and
   the occupied-port fallback. */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const net = require('net');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9388);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-ui-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-ui.log';

const results = [];
const exceptions = [];
const consoleErrors = [];
let failCount = 0;

function record(name, ok, detail) {
  if (!ok) failCount += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 240) : ''));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort(host) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, host || '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function occupy(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.end());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/* “修改后支持记忆”必须落到引擎的持久化配置里（main.js 启动时读的就是这个
   文件），所以直接从盘上取值，而不是只信内存 state。 */
function storedSetting(key) {
  const stack = [PROFILE];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = dir + '/' + entry.name;
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (entry.name !== 'ipop-real-store.json') continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        return ((parsed.settings || {})[key]);
      } catch { return 'unreadable'; }
    }
  }
  return 'missing';
}

const UTIL = `
  window.__U = {
    wait: ms => new Promise(r => setTimeout(r, ms || 250)),
    real: (method, params) => window.ipopReal.invoke(method, params || {}),
    hash: async h => { location.hash = h; await window.__U.wait(450); },
    text: sel => { const el = document.querySelector(sel); return el ? el.textContent.trim() : null; },
    count: sel => document.querySelectorAll(sel).length,
    click: async (sel, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.click();
      await window.__U.wait(ms == null ? 300 : ms);
      return 'ok';
    },
    setVal: async (sel, value) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (el.tagName === 'SELECT') el.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__U.wait(120);
      return 'ok';
    },
    menu: () => Array.from(document.querySelectorAll('.context-menu .context-item')).map(b => ({
      text: b.textContent.trim(), disabled: b.disabled
    })),
    menuClick: label => {
      const btn = Array.from(document.querySelectorAll('.context-menu .context-item')).find(b => b.textContent.indexOf(label) !== -1);
      if (!btn) return 'missing';
      btn.click();
      return 'ok';
    }
  };
  true;
`;

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1440x900x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  let blocker = null;
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        exceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = (msg.params.args || []).map(a => (a.value != null ? a.value : (a.description || a.type))).join(' ');
        if (!/Failed to load resource|favicon|GPU|dbus|EGL|Fontconfig/i.test(text)) consoleErrors.push(text);
      }
    });
    async function evaluate(expr) {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    }
    await evaluate(UTIL);
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await evaluate(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`);
      if (!ready) await sleep(400);
    }
    record('应用启动并暴露 UI 状态', ready);
    if (!ready) throw new Error('应用未就绪');

    /* ---------------------------------------------------- terminal colour */
    await evaluate(`(async () => {
      await window.__U.hash('#/terminal');
      const s = {
        id: 'sess-ui-test', type: 'SSH', name: 'colour demo', host: '10.20.30.40', port: '22', user: 'root',
        status: 'connected', prompt: 'root@demo:~#', started: '已连接 00:00:12',
        startedAt: Date.now() - 12000, rxBytes: 2048, txBytes: 512, saveLog: false,
        lines: [
          { c: '', t: 'total 12' },
          { c: '', t: 'drwxr-xr-x 2 root root 4096 Oct 26 10:00 conf' },
          { c: '', t: '-rwxr-xr-x 1 root root 512 Oct 26 10:00 run.sh' },
          { c: '', t: '-rw-r--r-- 1 root root 120 Oct 26 10:00 error.log' },
          { c: '', t: 'connect to 10.20.30.40 failed', s: [{ t: 'failed', fg: '#ec8080', b: 1 }, { t: ' at 10.20.30.40' }] }
        ]
      };
      window.IPOP.state.sessions = [s];
      window.IPOP.state.activeSession = s.id;
      window.IPOP.state.termDraft = '';
      window.IPOP.render();
      await window.__U.wait(300);
    })()`);

    const ansi = await evaluate(`(() => {
      const screen = document.getElementById('term-screen');
      return {
        dir: !!screen.querySelector('.t-dir'),
        exec: !!screen.querySelector('.t-exec'),
        perm: !!screen.querySelector('.t-perm'),
        bold: !!screen.querySelector('.t-b'),
        col: (screen.querySelector('.t-b') || {}).style ? screen.querySelector('.t-b').style.color : '',
        live: !!document.getElementById('term-live'),
        input: !!document.getElementById('term-input')
      };
    })()`);
    record('终端 ls -l 目录/可执行文件着色', ansi.dir && ansi.exec && ansi.perm, JSON.stringify(ansi));
    record('远端 ANSI 颜色与粗体保留', ansi.bold && ansi.col === 'rgb(236, 128, 128)', JSON.stringify(ansi));
    record('终端包含屏内输入行与 live 行', ansi.input && ansi.live);

    const typed = await evaluate(`(async () => {
      const input = document.getElementById('term-input');
      input.focus();
      input.value = 'show version';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__U.wait(120);
      const draft = window.IPOP.state.termDraft;
      window.IPOP.state.sessions[0].status = 'closed';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await window.__U.wait(200);
      return { draft, after: input.value, stateDraft: window.IPOP.state.termDraft };
    })()`);
    record('屏内输入同步 draft 且 Enter 清空并提交', typed.draft === 'show version' && typed.after === '' && typed.stateDraft === '', JSON.stringify(typed));

    /* ------------------------------------------------- context menu */
    const sessionMenu = await evaluate(`(async () => {
      const item = document.querySelector('.session-item');
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 140, clientY: 260 }));
      await window.__U.wait(120);
      const menu = window.__U.menu();
      const has = t => menu.some(x => x.text.indexOf(t) !== -1);
      const reconnect = menu.find(x => x.text.indexOf('重新连接') !== -1);
      window.__U.menuClick('关闭会话');
      await window.__U.wait(500);
      return { menu, ok: has('重新连接') && has('编辑连接') && has('关闭会话') && has('复制终端内容'),
        reconnectEnabled: reconnect && !reconnect.disabled,
        closed: window.IPOP.state.sessions.length === 0 };
    })()`);
    record('会话右键含重新连接/编辑/关闭', sessionMenu.ok, JSON.stringify(sessionMenu.menu));
    record('右键“关闭会话”真正移除会话', sessionMenu.closed, JSON.stringify(sessionMenu.menu));
    record('断开状态允许重新连接', sessionMenu.reconnectEnabled, JSON.stringify(sessionMenu.menu));

    /* saved connection + edit modal + COM enumeration */
    const savedMenu = await evaluate(`(async () => {
      window.IPOP.state.sessions = [];
      window.IPOP.state.savedConnections = [{
        id: 'conn-com-test', type: 'COM', name: 'Console', host: 'COM3', port: '115200',
        user: '', dataBits: 7, parity: 'Even', stopBits: 'Two'
      }];
      window.IPOP.render();
      await window.__U.wait(200);
      const row = document.querySelector('.saved-item');
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 150, clientY: 320 }));
      await window.__U.wait(120);
      const menu = window.__U.menu();
      const has = t => menu.some(x => x.text.indexOf(t) !== -1);
      window.__U.menuClick('编辑连接');
      await window.__U.wait(600);
      const title = (document.querySelector('.modal-head h3') || {}).textContent || '';
      const serialVisible = (() => { const el = document.getElementById('serial-config'); return el && el.style.display !== 'none'; })();
      const baud = (document.querySelector('[data-role="session-baud"]') || {}).value;
      const bits = (document.querySelector('[data-role="session-data-bits"]') || {}).value;
      const parity = (document.querySelector('[data-role="session-parity"]') || {}).value;
      const stop = (document.querySelector('[data-role="session-stop-bits"]') || {}).value;
      const portOptions = document.querySelectorAll('#session-com-port option').length;
      document.querySelector('[data-action="close-modal"]').click();
      await window.__U.wait(200);
      return { menu, ok: has('连接') && has('编辑连接') && has('删除'), title,
        serialVisible, baud, bits, parity, stop, portOptions };
    })()`);
    record('保存连接右键含连接/编辑/删除', savedMenu.ok, JSON.stringify(savedMenu.menu));
    record('编辑 COM 连接回填串口参数与自动枚举控件',
      savedMenu.title === '编辑已保存连接' && savedMenu.serialVisible && savedMenu.baud === '115200' &&
      savedMenu.bits === '7' && savedMenu.parity === 'Even' && savedMenu.stop === 'Two' && savedMenu.portOptions >= 1,
      JSON.stringify(savedMenu));

    const comForm = await evaluate(`(async () => {
      document.querySelector('[data-action="new-session"]').click();
      await window.__U.wait(300);
      const type = document.querySelector('[data-role="session-type"]');
      type.value = 'COM';
      type.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__U.wait(900);
      const hint = (document.getElementById('serial-hint') || {}).textContent || '';
      const out = {
        serialVisible: (document.getElementById('serial-config') || {}).style.display !== 'none',
        netHidden: Array.from(document.querySelectorAll('[data-net-field]')).every(el => el.style.display === 'none'),
        ports: document.querySelectorAll('#session-com-port option').length,
        hint
      };
      document.querySelector('[data-action="close-modal"]').click();
      await window.__U.wait(200);
      return out;
    })()`);
    record('选择 COM 显示串口列表并自动读取',
      comForm.serialVisible && comForm.netHidden && comForm.ports >= 1 &&
      /已检测到|未检测到|读取失败|正在向系统查询/.test(comForm.hint || ''),
      JSON.stringify(comForm));

    /* ---------------------------------------------------- ping streaming */
    await evaluate(`window.__U.hash('#/services')`);
    const pingStart = await evaluate(`(async () => {
      document.querySelector('.service-option[data-id="ping"]').click();
      await window.__U.wait(900);
      await window.__U.setVal('[data-role="ping-target"]', '127.0.0.1');
      await window.__U.setVal('[data-role="ping-count"]', '4');
      await window.__U.setVal('[data-role="ping-interval"]', '1000');
      await window.__U.setVal('[data-role="ping-timeout"]', '1000');
      document.querySelector('[data-action="start-ping"]').click();
      await window.__U.wait(450);
      return {
        running: window.IPOP.state.pinging,
        rows: window.IPOP.state.pingResults.length,
        stop: !!document.querySelector('[data-action="stop-ping"]')
      };
    })()`);
    record('Ping 发起后逐条出现且显示停止按钮',
      pingStart.running && pingStart.rows >= 1 && pingStart.rows < 4 && pingStart.stop,
      JSON.stringify(pingStart));

    const pingStop = await evaluate(`(async () => {
      document.querySelector('[data-action="stop-ping"]').click();
      const start = Date.now();
      while (Date.now() - start < 5000 && window.IPOP.state.pinging) await window.__U.wait(120);
      return {
        running: window.IPOP.state.pinging,
        stopped: !!(window.IPOP.state.pingState && window.IPOP.state.pingState.stopped),
        rows: window.IPOP.state.pingResults.length
      };
    })()`);
    record('Ping 可在探测中停止并保留已有结果',
      !pingStop.running && pingStop.stopped && pingStop.rows >= 1 && pingStop.rows < 4,
      JSON.stringify(pingStop));

    /* ---------------------------------------------- source address picker */
    /* 停止探测后引擎还会推一次终态并重绘，等它落定再操作，否则弹层会被
       重绘立即收起（真实用户也会遇到输入中重绘，render 只关闭悬空弹层）。 */
    await evaluate(`(async () => { await window.__U.wait(600); })()`);
    const picker = await evaluate(`(async () => {
      const waitFor = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < (ms || 1500)) { if (fn()) return true; await window.__U.wait(100); } return false; };
      let caret = document.querySelector('[data-source-wrap="ping-source"] [data-action="source-menu"]');
      if (!caret) return { error: 'missing caret' };
      const input = document.querySelector('[data-role="ping-source"]');
      const rect = input.getBoundingClientRect();
      caret.click();
      let opened = await waitFor(() => !!document.querySelector('body > .source-menu.source-pop'));
      if (!opened) {
        caret = document.querySelector('[data-source-wrap="ping-source"] [data-action="source-menu"]');
        if (caret) caret.click();
        opened = await waitFor(() => !!document.querySelector('body > .source-menu.source-pop'));
      }
      await window.__U.wait(180);
      const menu = document.querySelector('body > .source-menu.source-pop');
      const mrect = menu ? menu.getBoundingClientRect() : null;
      const groups = menu ? Array.from(menu.querySelectorAll('.source-group')).map(g => g.textContent.trim()) : [];
      const options = menu ? Array.from(menu.querySelectorAll('.source-option')) : [];
      const ipv4 = options.filter(b => b.dataset.value && /^\\d+\\./.test(b.dataset.value));
      const ipv6 = options.filter(b => b.dataset.value && b.dataset.value.indexOf(':') >= 0);
      const initial = {
        open: !!menu && !menu.hidden,
        anchored: !!mrect && Math.abs(mrect.left - rect.left) < 40 &&
          mrect.top >= rect.bottom - 2 && mrect.top <= rect.bottom + 24,
        width: mrect ? Math.round(mrect.width) : 0,
        groups,
        ipv4: ipv4.length,
        ipv6: ipv6.length,
        dual: !!menu && !!menu.querySelector('[data-action="enable-dual-stack"]'),
        stack: window.IPOP.state.settings.ipStack
      };
      /* 鼠标点选项必须回填 state 与输入框，并收起弹层。 */
      let picked = null;
      if (ipv4.length) {
        ipv4[0].click();
        await window.__U.wait(380);
        picked = {
          value: window.IPOP.state.pingSource,
          input: (document.querySelector('[data-role="ping-source"]') || {}).value,
          closed: !document.querySelector('body > .source-menu.source-pop')
        };
      }
      /* 页面滚动时弹层应立刻收起，不能锚在旧坐标。 */
      const caret2 = document.querySelector('[data-source-wrap="ping-source"] [data-action="source-menu"]');
      caret2.click();
      await window.__U.wait(180);
      const openBefore = !!document.querySelector('body > .source-menu.source-pop');
      document.querySelector('.view').dispatchEvent(new Event('scroll'));
      await window.__U.wait(180);
      return { initial, picked, scroll: { openBefore, openAfter: !!document.querySelector('body > .source-menu.source-pop') } };
    })()`);
    record('Ping 源地址弹层锚定输入框且含 IPv4/IPv6 分组',
      !picker.error && picker.initial.open && picker.initial.anchored && picker.initial.width >= 300 &&
      picker.initial.groups.some(t => t.indexOf('IPv4') === 0) &&
      picker.initial.groups.some(t => t.indexOf('IPv6') === 0) &&
      (picker.initial.ipv6 > 0 || picker.initial.dual === true || picker.initial.stack === 'dual'),
      JSON.stringify(picker.initial));
    record('Ping 源地址点选后回填并收起弹层',
      !!(picker.picked && picker.picked.value && picker.picked.value === picker.picked.input && picker.picked.closed),
      JSON.stringify(picker.picked));
    record('源地址弹层随页面滚动关闭（不再跑偏）',
      picker.scroll.openBefore === true && picker.scroll.openAfter === false,
      JSON.stringify(picker.scroll));

    /* ------------------------------------------- ping per-target collapse */
    /* 同一个目标跑 4 次，表里必须只剩 1 行（只显示最新一次回显），
       统计与“回显次数”仍按全部 4 次计算——这是本次改动的核心口径。 */
    const pingAgg = await evaluate(`(async () => {
      const waitFor = async fn => { const t = Date.now(); while (Date.now() - t < 18000 && !fn()) await window.__U.wait(150); };
      await window.__U.setVal('[data-role="ping-target"]', '127.0.0.1');
      await window.__U.setVal('[data-role="ping-count"]', '4');
      await window.__U.setVal('[data-role="ping-interval"]', '1000');
      document.querySelector('[data-action="start-ping"]').click();
      await waitFor(() => !window.IPOP.state.pinging && window.IPOP.state.pingResults.length >= 4);
      await window.__U.wait(600);
      const table = document.querySelector('#ping-table');
      const wrap = table && table.closest('.table-wrap');
      return {
        raw: window.IPOP.state.pingResults.length,
        rows: document.querySelectorAll('#ping-table tbody tr').length,
        echoCount: (document.querySelector('#ping-table tbody tr td:last-child') || {}).textContent,
        badges: document.querySelectorAll('#ping-table .badge.ok').length,
        latency: (document.querySelector('#ping-table tbody tr td:nth-child(6)') || {}).textContent,
        index: (document.querySelector('#ping-table tbody tr td:nth-child(1)') || {}).textContent,
        caption: wrap && wrap.previousElementSibling ? wrap.previousElementSibling.textContent : '',
        pager: (document.querySelector('[data-pager="ping"] .pager-info') || {}).textContent,
        nextDisabled: (document.querySelector('[data-pager="ping"] [data-page="next"]') || {}).disabled
      };
    })()`);
    record('Ping 同一目标多次回显折叠成一条且只显示最新一次',
      pingAgg.raw >= 4 && pingAgg.rows === 1 && Number(pingAgg.echoCount) === pingAgg.raw &&
      pingAgg.badges === 1 && Number(pingAgg.index) === 1 && /ms$/.test(pingAgg.latency || '') &&
      /共 \d+ 次回显/.test(pingAgg.caption || '') &&
      /第 1 \/ 1 页 · 共 1 条/.test(pingAgg.pager || '') && pingAgg.nextDisabled === true,
      JSON.stringify(pingAgg));

    /* ---------------------------------------------------------- tcping */
    const openPort = await freePort();
    const tcpServer = await occupy(openPort);
    const shutPort = await freePort();
    const tcping = await evaluate(`(async () => {
      const waitFor = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < (ms || 9000) && !fn()) await window.__U.wait(120); };
      const settle = async () => { await waitFor(() => !window.IPOP.state.tcpinging); await window.__U.wait(350); };
      const fill = async (port, count) => {
        await window.__U.setVal('[data-role="tcping-target"]', '127.0.0.1');
        await window.__U.setVal('[data-role="tcping-port"]', String(port));
        await window.__U.setVal('[data-role="tcping-count"]', String(count));
        await window.__U.setVal('[data-role="tcping-interval"]', '200');
        await window.__U.setVal('[data-role="tcping-timeout"]', '800');
      };
      const start = () => document.querySelector('[data-action="start-tcping"]').click();
      document.querySelector('.service-option[data-id="tcping"]').click();
      await window.__U.wait(900);
      /* “不限次数”会跨运行持久化；复用配置目录时先取消，否则本轮探测不会自行结束。 */
      const unlimitedBox = document.querySelector('[data-role="tcping-unlimited"]');
      if (unlimitedBox.checked) { unlimitedBox.click(); await window.__U.wait(300); }
      const chips = document.querySelectorAll('[data-action="tcping-port-pick"]').length;
      await fill(${openPort}, 3);
      /* 输入后延迟落盘（开始探测会取消这次延迟保存，所以先验证记忆再发起）。 */
      await window.__U.wait(900);
      const saved = (window.IPOP.state.services.find(x => x.id === 'tcping') || {}).config || {};
      start();
      await window.__U.wait(250);
      const mid = { running: window.IPOP.state.tcpinging, rows: window.IPOP.state.tcpingResults.length, stop: !!document.querySelector('[data-action="stop-tcping"]') };
      await settle();
      const stats = window.IPOP.state.tcpingStats || {};
      const open = {
        rows: window.IPOP.state.tcpingResults.length,
        sent: stats.sent, received: stats.received, loss: stats.loss,
        min: stats.min, avg: stats.avg, max: stats.max,
        address: stats.address, lastStatus: stats.lastStatus,
        domRows: document.querySelectorAll('#tcping-table tbody tr').length,
        summaryCols: document.querySelectorAll('#tcping-summary thead th').length,
        openBadge: document.querySelectorAll('#tcping-table .badge.ok').length,
        latency: (document.querySelector('#tcping-table tbody tr td:nth-child(6)') || {}).textContent,
        /* 同一个端点的 3 次握手必须折叠成 1 行，并在“探测次数”里给出真实次数。 */
        probeCount: (document.querySelector('#tcping-table tbody tr td:last-child') || {}).textContent,
        caption: (() => { const w = document.querySelector('#tcping-table'); const sub = w && w.closest('.table-wrap') && w.closest('.table-wrap').previousElementSibling; return sub ? sub.textContent : ''; })(),
        pager: (document.querySelector('[data-pager="tcping"] .pager-info') || {}).textContent,
        prevDisabled: (document.querySelector('[data-pager="tcping"] [data-page="prev"]') || {}).disabled,
        pageSize: (document.querySelector('[data-pager="tcping"] [data-role="probe-page-size"]') || {}).value
      };
      await fill(${shutPort}, 2);
      start();
      await settle();
      const shutStats = window.IPOP.state.tcpingStats || {};
      const shut = {
        sent: shutStats.sent, received: shutStats.received, loss: shutStats.loss,
        fails: shutStats.maxConsecutiveFails,
        text: (document.querySelector('#tcping-table tbody tr .badge.warn') || {}).textContent
      };
      const chip = document.querySelector('[data-action="tcping-port-pick"][data-port="443"]');
      chip.click();
      await window.__U.wait(250);
      const picked = {
        port: window.IPOP.state.tcpingPort,
        input: (document.querySelector('[data-role="tcping-port"]') || {}).value,
        active: !!document.querySelector('[data-action="tcping-port-pick"][data-port="443"].active')
      };
      const unlimited = document.querySelector('[data-role="tcping-unlimited"]');
      unlimited.click();
      await window.__U.wait(250);
      const disabled = (document.querySelector('[data-role="tcping-count"]') || {}).disabled;
      await window.__U.setVal('[data-role="tcping-port"]', '${openPort}');
      start();
      await waitFor(() => window.IPOP.state.tcpingResults.length >= 2);
      document.querySelector('[data-action="stop-tcping"]').click();
      await settle();
      const stopped = {
        running: window.IPOP.state.tcpinging,
        flag: !!(window.IPOP.state.tcpingState && window.IPOP.state.tcpingState.stopped),
        rows: window.IPOP.state.tcpingResults.length
      };
      document.querySelector('[data-action="clear-tcping"]').click();
      await window.__U.wait(500);
      const cleared = { rows: window.IPOP.state.tcpingResults.length, dom: document.querySelectorAll('#tcping-table tbody tr').length };
      return { chips, mid, open, saved: { target: saved.target, targetPort: saved.targetPort, count: saved.count }, shut, picked, disabled, stopped, cleared };
    })()`);
    tcpServer.close();
    record('TCPing 服务项提供常用端口快选', tcping.chips === 8, 'chips=' + tcping.chips);
    record('TCPing 发起后逐条握手并显示停止按钮',
      tcping.mid.running && tcping.mid.rows >= 1 && tcping.mid.rows < 3 && tcping.mid.stop,
      JSON.stringify(tcping.mid));
    record('TCPing 开放端口统计成功次数与时延',
      tcping.open.rows === 3 && tcping.open.sent === 3 && tcping.open.received === 3 && tcping.open.loss === 0 &&
      tcping.open.min != null && tcping.open.avg != null && tcping.open.max != null &&
      tcping.open.address === '127.0.0.1' && tcping.open.lastStatus === '成功' &&
      tcping.open.summaryCols === 12 &&
      /ms$/.test(tcping.open.latency || ''),
      JSON.stringify(tcping.open));
    /* 3 次握手同一端点 → 表里只有 1 行，且统计口径不变（仍是 3 次探测）。 */
    record('TCPing 同一端点的多次握手折叠成一条并保留探测次数',
      tcping.open.rows === 3 && tcping.open.domRows === 1 && tcping.open.openBadge === 1 &&
      Number(tcping.open.probeCount) === 3 && /共 3 次探测/.test(tcping.open.caption || ''),
      JSON.stringify({ rows: tcping.open.rows, domRows: tcping.open.domRows, probeCount: tcping.open.probeCount, caption: tcping.open.caption }));
    record('TCPing 结果表带分页器且默认每页 10 条',
      /第 1 \/ 1 页 · 共 1 条/.test(tcping.open.pager || '') &&
      tcping.open.prevDisabled === true && String(tcping.open.pageSize) === '10',
      JSON.stringify({ pager: tcping.open.pager, prevDisabled: tcping.open.prevDisabled, pageSize: tcping.open.pageSize }));
    record('TCPing 参数延迟落盘到服务配置',
      tcping.saved.target === '127.0.0.1' && Number(tcping.saved.targetPort) === openPort && Number(tcping.saved.count) === 3,
      JSON.stringify(tcping.saved));
    record('TCPing 关闭端口判为“端口拒绝连接”且失败率 100%',
      tcping.shut.sent === 2 && tcping.shut.received === 0 && tcping.shut.loss === 100 &&
      tcping.shut.fails === 2 && /端口拒绝连接/.test(tcping.shut.text || ''),
      JSON.stringify(tcping.shut));
    record('TCPing 端口快选回填输入框并高亮',
      tcping.picked.port === '443' && tcping.picked.input === '443' && tcping.picked.active,
      JSON.stringify(tcping.picked));
    record('TCPing 不限次数可中途停止并保留结果',
      tcping.disabled === true && !tcping.stopped.running && tcping.stopped.flag && tcping.stopped.rows >= 2,
      JSON.stringify({ disabled: tcping.disabled, stopped: tcping.stopped }));
    record('TCPing 结果可清空', tcping.cleared.rows === 0 && tcping.cleared.dom === 0, JSON.stringify(tcping.cleared));

    /* ------------------------------------------------------ batch ping */
    const batch = await evaluate(`(async () => {
      document.querySelector('.service-option[data-id="batchping"]').click();
      await window.__U.wait(900);
      await window.__U.setVal('[data-role="batch-targets"]', '127.0.0.1\\n192.0.2.1');
      await window.__U.setVal('[data-role="batch-count"]', '2');
      await window.__U.setVal('[data-role="batch-timeout"]', '500');
      await window.__U.setVal('[data-role="batch-interval"]', '100');
      await window.__U.setVal('[data-role="batch-workers"]', '2');
      /* 禁用状态会跨运行持久化；测试配置目录复用时先清空，避免上一轮
         遗留的禁用项影响本次统计（这正是“记忆”功能的预期行为）。 */
      window.IPOP.state.batchDisabled = [];
      document.querySelector('[data-action="start-batch-ping"]').click();
      const waitFor = async fn => { const t = Date.now(); while (Date.now() - t < 9000 && !fn()) await window.__U.wait(150); };
      await waitFor(() => window.IPOP.state.batchPing && window.IPOP.state.batchPing.rows.length === 2);
      await window.__U.wait(250);
      const mid = { running: !!window.IPOP.state.batchPing.running, rows: window.IPOP.state.batchPing.rows.length };
      await waitFor(() => !window.IPOP.state.batchPing.running);
      await window.__U.wait(350);
      const rows = window.IPOP.state.batchPing.rows;
      return {
        mid,
        running: window.IPOP.state.batchPing.running,
        total: window.IPOP.state.batchPing.total,
        done: window.IPOP.state.batchPing.done,
        sent: window.IPOP.state.batchPing.sent,
        received: window.IPOP.state.batchPing.received,
        rows: rows.map(r => ({ host: r.host, state: r.state, sent: r.sent, received: r.received, loss: r.loss, fail: r.maxConsecutiveFails, maxMs: r.maxFailureMs })),
        domRows: document.querySelectorAll('#batch-table tbody tr').length,
        progress: (document.getElementById('batch-progress-text') || {}).textContent,
        first: rows[0]
      };
    })()`);
    record('批量 Ping 先建行、再逐行更新（不是整批憋住）',
      batch.mid && batch.mid.running && batch.mid.rows === 2, JSON.stringify(batch.mid));
    record('批量 Ping 完成并统计成功/失败',
      !batch.running && batch.total === 2 && batch.done === 2 && batch.sent === 4 &&
      batch.rows.length === 2 && batch.rows[0].received > 0 && batch.rows[1].sent === 2 &&
      batch.rows[1].state !== 'ok' && batch.progress === '100%',
      JSON.stringify({ total: batch.total, done: batch.done, sent: batch.sent, received: batch.received, rows: batch.rows, progress: batch.progress }));
    record('批量结果表渲染 2 行（含 15 列）', batch.domRows === 2 &&
      (await evaluate(`document.querySelectorAll('#batch-table thead th').length`)) === 15,
      'domRows=' + batch.domRows);

    const batchMeta = await evaluate(`(async () => {
      const headers = Array.from(document.querySelectorAll('#batch-table thead th')).map(th => th.textContent.trim());
      const groups = Array.from(document.querySelectorAll('[data-source-wrap="batch-source"] .source-group')).map(g => g.textContent.trim());
      return {
        headers,
        hasSource: !!document.querySelector('[data-role="batch-source"]'),
        sourceGroups: groups,
        sourceCaret: !!document.querySelector('[data-source-wrap="batch-source"] [data-action="source-menu"]')
      };
    })()`);
    record('批量结果列顺序符合要求', batchMeta.headers.slice(2, 13).join('|') ===
      '响应IP地址|成功次数|失败次数|连续失败次数|最大连续失败次数|最大连续失败时间|失败率|总计发送ping数|最后ping状态|最后成功时间|最后失败时间',
      JSON.stringify(batchMeta.headers));
    record('批量 Ping 提供源地址输入', batchMeta.hasSource === true, JSON.stringify(batchMeta));
    record('批量 Ping 源地址同样提供 IPv4/IPv6 分组与选择按钮',
      batchMeta.sourceCaret === true &&
      batchMeta.sourceGroups.some(t => t.indexOf('IPv4') === 0) &&
      batchMeta.sourceGroups.some(t => t.indexOf('IPv6') === 0),
      JSON.stringify(batchMeta.sourceGroups));

    const batchDisabled = await evaluate(`(async () => {
      const btn = document.querySelector('#batch-table tbody tr [data-action="toggle-batch-target"]');
      if (!btn) return { error: 'missing toggle' };
      btn.click();
      await window.__U.wait(500);
      const rows = window.IPOP.state.batchPing.rows;
      const toggle = document.querySelector('#batch-table tbody tr [data-action="toggle-batch-target"]');
      return {
        disabled: !!rows[0].disabled,
        saved: Array.isArray(window.IPOP.state.batchDisabled) && window.IPOP.state.batchDisabled.indexOf(rows[0].host) >= 0,
        label: toggle ? toggle.textContent.trim() : ''
      };
    })()`);
    record('批量目标可禁用并记住状态', batchDisabled.disabled === true && batchDisabled.saved === true && batchDisabled.label === '启用',
      JSON.stringify(batchDisabled));

    const batchClear = await evaluate(`(async () => {
      document.querySelector('[data-action="clear-batch-ping"]').click();
      await window.__U.wait(500);
      return { rows: window.IPOP.state.batchPing.rows.length, dom: document.querySelectorAll('#batch-table tbody tr').length };
    })()`);
    record('批量结果可清空', batchClear.rows === 0 && batchClear.dom <= 1, JSON.stringify(batchClear));

    /* ---------------------------------------- probe result pagination */
    /* 12 个目标 > 默认每页 10 条：必须翻页，页内行号仍按全局顺序，
       每页条数改完立刻生效、回到第 1 页，并写进持久化配置。 */
    const paging = await evaluate(`(async () => {
      document.querySelector('.service-option[data-id="batchping"]').click();
      await window.__U.wait(900);
      const targets = [];
      for (let i = 1; i <= 12; i++) targets.push('127.0.0.' + i);
      await window.__U.setVal('[data-role="batch-targets"]', targets.join('\\n'));
      await window.__U.setVal('[data-role="batch-count"]', '1');
      await window.__U.setVal('[data-role="batch-timeout"]', '400');
      await window.__U.setVal('[data-role="batch-interval"]', '0');
      await window.__U.setVal('[data-role="batch-workers"]', '6');
      window.IPOP.state.batchDisabled = [];
      document.querySelector('[data-action="start-batch-ping"]').click();
      const waitFor = async fn => { const t = Date.now(); while (Date.now() - t < 20000 && !fn()) await window.__U.wait(150); };
      await waitFor(() => window.IPOP.state.batchPing.rows.length === 12 && !window.IPOP.state.batchPing.running);
      await window.__U.wait(500);
      /* 每页条数会跨运行记忆；先把起点固定回默认档，否则这里的行数断言
         取决于上一轮测试留在盘上的值。 */
      await window.__U.setVal('[data-role="probe-page-size"]', '10');
      await window.__U.wait(400);
      const read = () => {
        const tr = document.querySelector('#batch-table tbody tr');
        return {
          rows: document.querySelectorAll('#batch-table tbody tr').length,
          firstIdx: tr ? tr.dataset.batchIdx : null,
          hosts: Array.from(document.querySelectorAll('#batch-table tbody tr td:nth-child(2)')).map(td => (td.firstChild ? td.firstChild.textContent : '').trim()),
          info: (document.querySelector('[data-pager="batchping"] .pager-info') || {}).textContent,
          prev: (document.querySelector('[data-pager="batchping"] [data-page="prev"]') || {}).disabled,
          next: (document.querySelector('[data-pager="batchping"] [data-page="next"]') || {}).disabled,
          page: window.IPOP.state.probePage.batchping,
          size: window.IPOP.state.settings.probePageSize
        };
      };
      const page1 = read();
      await window.__U.click('[data-pager="batchping"] [data-page="next"]');
      const page2 = read();
      await window.__U.click('[data-pager="batchping"] [data-page="prev"]');
      const back = read();
      await window.__U.click('[data-pager="batchping"] [data-page="next"]');
      await window.__U.click('[data-pager="batchping"] [data-page="next"]');
      const clamped = read();
      await window.__U.setVal('[data-role="probe-page-size"]', '20');
      await window.__U.wait(500);
      const widened = read();
      const snap = await window.__U.real('snapshot', {});
      const persisted = {
        state: window.IPOP.state.settings.probePageSize,
        engine: ((snap.data || {}).settings || {}).probePageSize
      };
      /* 档位必须渲染层与引擎一致：缺省回落 10，非法值不能写进配置。 */
      const bad = await window.__U.real('settings.set', { patch: { probePageSize: 7 } });
      const guard = {
        undef: window.Pages._probePageSize(undefined),
        garbage: window.Pages._probePageSize('abc'),
        offList: window.Pages._probePageSize(7),
        rejected: !bad.ok,
        error: (bad.error && (bad.error.message || bad.error)) || '',
        after: ((await window.__U.real('snapshot', {})).data || {}).settings || {}
      };
      return { page1, page2, back, clamped, widened, persisted, guard };
    })()`);
    const persistedOnDisk = storedSetting('probePageSize');
    const narrowed = await evaluate(`(async () => {
      await window.__U.setVal('[data-role="probe-page-size"]', '10');
      await window.__U.wait(500);
      return {
        rows: document.querySelectorAll('#batch-table tbody tr').length,
        page: window.IPOP.state.probePage.batchping,
        size: window.IPOP.state.settings.probePageSize,
        info: (document.querySelector('[data-pager="batchping"] .pager-info') || {}).textContent
      };
    })()`);
    const diskAfterNarrow = storedSetting('probePageSize');
    record('批量 Ping 超过一页时分页、每页 10 条并显示页码信息',
      paging.page1.rows === 10 && paging.page1.firstIdx === '0' && paging.page1.page === 1 &&
      Number(paging.page1.size) === 10 && /第 1 \/ 2 页 · 共 12 条 · 本页 1–10/.test(paging.page1.info || '') &&
      paging.page1.prev === true && paging.page1.next === false,
      JSON.stringify(paging.page1));
    record('下一页只显示剩余 2 条且行号接着全局顺序',
      paging.page2.rows === 2 && paging.page2.firstIdx === '10' && paging.page2.page === 2 &&
      paging.page2.hosts.join(',') === '127.0.0.11,127.0.0.12' &&
      /第 2 \/ 2 页 · 共 12 条 · 本页 11–12/.test(paging.page2.info || '') &&
      paging.page2.prev === false && paging.page2.next === true,
      JSON.stringify(paging.page2));
    record('上一页可回到首屏并在末页时被夹住',
      paging.back.rows === 10 && paging.back.page === 1 &&
      paging.clamped.page === 2 && /第 2 \/ 2 页/.test(paging.clamped.info || ''),
      JSON.stringify({ back: paging.back.page, backRows: paging.back.rows, clamped: paging.clamped.page }));
    record('改每页条数立即生效并回到第 1 页',
      paging.widened.rows === 12 && paging.widened.page === 1 && paging.widened.size === 20 &&
      /第 1 \/ 1 页 · 共 12 条/.test(paging.widened.info || ''),
      JSON.stringify(paging.widened));
    record('每页条数写入引擎持久化配置（重启后仍记住）',
      Number(paging.persisted.state) === 20 && Number(paging.persisted.engine) === 20 &&
      Number(persistedOnDisk) === 20,
      JSON.stringify({ persisted: paging.persisted, disk: persistedOnDisk }));
    record('每页默认 10 条，档位外与非法值不会写进配置',
      Number(paging.guard.undef) === 10 && Number(paging.guard.garbage) === 10 &&
      Number(paging.guard.offList) === 10 && paging.guard.rejected === true &&
      /10 \/ 20/.test(String(paging.guard.error)) && Number(paging.guard.after.probePageSize) === 20,
      JSON.stringify(paging.guard));
    record('调回每页 10 条后重新分页并同样落盘',
      narrowed.rows === 10 && narrowed.page === 1 && Number(narrowed.size) === 10 &&
      /第 1 \/ 2 页 · 共 12 条 · 本页 1–10/.test(narrowed.info || '') &&
      Number(diskAfterNarrow) === 10,
      JSON.stringify({ narrowed, disk: diskAfterNarrow }));

    /* --------------------------------- Workbench quick actions */
    await evaluate(`window.__U.hash('#/overview')`);
    const quick = await evaluate(`(async () => {
      const S = () => window.IPOP.state;
      const tiles = () => Array.from(document.querySelectorAll('.quick-actions .action-tile'));
      const ids = () => Array.from(document.querySelectorAll('.quick-actions [data-action="quick-action-remove"]')).map(b => b.dataset.id);
      const boxes = () => Array.from(document.querySelectorAll('[data-role="quick-action-pick"]'));
      const stored = async () => {
        const snap = await window.__U.real('snapshot', {});
        return ((snap.data || {}).settings || {}).quickActions || null;
      };
      const manage = async () => {
        document.querySelector('[data-action="quick-action-manage"]').click();
        await window.__U.wait(320);
      };
      const save = async () => {
        document.querySelector('[data-action="quick-action-save"]').click();
        await window.__U.wait(600);
      };
      const pick = async id => {
        const box = document.querySelector('[data-role="quick-action-pick"][data-id="' + id + '"]');
        if (!box) return 'missing:' + id;
        box.click();
        await window.__U.wait(120);
        return 'ok';
      };

      /* 上一轮测试会把选择持久化到同一个 profile，先记录启动时的还原结果再恢复默认。 */
      const initial = { state: S().quickActions.slice(), stored: await stored(), defaults: window.MOCK.QUICK_ACTION_DEFAULTS.slice() };
      await manage();
      const catalog = boxes().length;
      document.querySelector('[data-action="quick-action-reset"]').click();
      await window.__U.wait(200);
      const resetChecked = boxes().filter(b => b.checked).length;
      await save();
      const defaults = { ids: ids(), state: S().quickActions.slice(), tiles: tiles().length };

      await manage();
      await pick('tcping');
      await pick('snmp');
      const countText = document.querySelector('[data-role="quick-action-count"]').textContent;
      await save();
      const added = { ids: ids(), state: S().quickActions.slice(), stored: await stored(), countText, tiles: tiles().length };

      const tile = tiles().find(b => b.textContent.indexOf('TCPing') !== -1);
      if (tile) tile.click();
      await window.__U.wait(600);
      const jumped = {
        page: S().page, service: S().selectedService,
        active: !!document.querySelector('.service-option[data-id="tcping"].active')
      };

      await window.__U.hash('#/overview');
      const removeBtn = document.querySelector('.quick-actions [data-action="quick-action-remove"][data-id="snmp"]');
      if (removeBtn) removeBtn.click();
      await window.__U.wait(600);
      const removed = { ids: ids(), state: S().quickActions.slice(), stored: await stored() };

      await manage();
      for (const box of boxes()) {
        if (!box.checked && !box.disabled) { box.click(); await window.__U.wait(50); }
      }
      const capped = {
        checked: boxes().filter(b => b.checked).length,
        disabled: boxes().filter(b => b.disabled).length,
        countText: document.querySelector('[data-role="quick-action-count"]').textContent
      };
      await save();
      capped.tiles = tiles().length;
      capped.stored = (await stored() || []).length;

      await manage();
      for (const box of boxes()) {
        if (box.checked) { box.click(); await window.__U.wait(50); }
      }
      await save();
      const cleared = {
        tiles: tiles().length, state: S().quickActions.length,
        stored: await stored(),
        note: document.body.textContent.indexOf('还没有快捷任务') !== -1
      };

      await manage();
      document.querySelector('[data-action="quick-action-reset"]').click();
      await window.__U.wait(200);
      await save();
      const restored = { ids: ids(), stored: await stored() };
      return { initial, catalog, resetChecked, defaults, added, jumped, removed, capped, cleared, restored };
    })()`);
    const quickDefaults = ['capture', 'terminal', 'services', 'ip-binding'];
    record('工作台按持久化设置还原快捷任务',
      Array.isArray(quick.initial.state) &&
      quick.initial.state.join() === (quick.initial.stored || quick.initial.defaults).join(),
      JSON.stringify(quick.initial));
    record('管理弹窗列出全部可选任务并可恢复默认',
      quick.catalog === 21 && quick.resetChecked === 4 && quick.defaults.ids.join() === quickDefaults.join() &&
      quick.defaults.tiles === 4,
      JSON.stringify({ catalog: quick.catalog, resetChecked: quick.resetChecked, defaults: quick.defaults }));
    record('勾选新任务后追加到末尾并落盘',
      quick.added.ids.join() === quickDefaults.concat(['tcping', 'snmp']).join() &&
      quick.added.state.join() === quick.added.ids.join() &&
      (quick.added.stored || []).join() === quick.added.ids.join() &&
      quick.added.countText === '6' && quick.added.tiles === 6,
      JSON.stringify(quick.added));
    record('快捷任务磁贴直达对应调试服务',
      quick.jumped.page === 'services' && quick.jumped.service === 'tcping' && quick.jumped.active,
      JSON.stringify(quick.jumped));
    record('单个任务可移除并同步落盘',
      quick.removed.ids.join() === quickDefaults.concat(['tcping']).join() &&
      (quick.removed.stored || []).join() === quick.removed.ids.join(),
      JSON.stringify(quick.removed));
    record('快捷任务上限 12 项且超出后禁选',
      quick.capped.checked === 12 && quick.capped.disabled === 9 && quick.capped.countText === '12' &&
      quick.capped.tiles === 12 && quick.capped.stored === 12,
      JSON.stringify(quick.capped));
    record('全部取消后显示空态引导',
      quick.cleared.tiles === 0 && quick.cleared.state === 0 &&
      Array.isArray(quick.cleared.stored) && quick.cleared.stored.length === 0 && quick.cleared.note,
      JSON.stringify(quick.cleared));
    record('恢复默认后重新落盘',
      quick.restored.ids.join() === quickDefaults.join() && (quick.restored.stored || []).join() === quickDefaults.join(),
      JSON.stringify(quick.restored));

    /* --------------------------------- TCP server occupied port: explicit error */
    const blockedPort = await freePort('127.0.0.1');
    blocker = await occupy(blockedPort);
    const team = await evaluate(`(async () => {
      await window.__U.real('service.stopAll', {});
      await window.__U.real('service.config', { id: 'tcp', config: { port: ${blockedPort}, bind: '127.0.0.1', auto: false } });
      const started = await window.__U.real('service.start', { id: 'tcp' });
      const snap = await window.__U.real('snapshot', {});
      const publicRow = (snap.data.services || []).find(s => s.id === 'tcp') || null;
      await window.__U.real('service.stop', { id: 'tcp' });
      return { ok: started.ok, error: started.error, loaded: started.ok ? started.data : null,
        status: publicRow && publicRow.status, errorCode: publicRow && publicRow.errorCode,
        rowError: publicRow && publicRow.error, requested: publicRow && publicRow.requestedPort };
    })()`);
    record('TCP 服务端口被占用时明确报错且不悄悄改端口',
      team.ok === false && String(team.error || '').includes('占用') && /\d/.test(String(team.error || '')) &&
      team.errorCode === 'EADDRINUSE' && String(team.rowError || '').includes('占用') &&
      String(team.requested) === String(blockedPort) && team.status !== 'running',
      JSON.stringify({ blockedPort, team }));

    record('渲染过程无 JS 异常', exceptions.length === 0, exceptions.join(' | '));
    record('控制台无错误输出', consoleErrors.length === 0, consoleErrors.join(' | '));
  } finally {
    if (blocker) { try { blocker.close(); } catch { } }
    killApp();
    await sleep(500);
  }
  console.log('\nUI_FEATURES_RESULTS total=' + results.length + ' failed=' + failCount);
  process.exitCode = failCount ? 1 : 0;
}

main().catch(err => {
  console.error('UI_FEATURES_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
