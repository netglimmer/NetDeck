'use strict';
/* 事件中心下钻与批量处理的真实渲染器测试。
   覆盖 stats 卡直点、搜索/时间/来源/排序/目标筛选、详情展开、最近记录回查、
   批量确认与规则命中统计——这些都依赖真实 DOM 与事件委托，纯 Node 测不出来。 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron']
  .filter(Boolean).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
if (!ELECTRON) {
  if (process.env.NETDECK_TEST_UI === '1') { console.error('EVENTS_UI_FAILED: Electron not found'); process.exit(1); }
  console.log('EVENTS_UI_SKIPPED: Electron not found');
  process.exit(0);
}

const PORT = Number(process.env.IPOP_EVENTS_CDP_PORT || 9431);
const PROFILE = path.join(os.tmpdir(), 'netdeck-events-ui-profile');
const HARNESS = path.join(os.tmpdir(), 'netdeck-events-ui-app');
const results = [];
const errors = [];
let failures = 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function record(name, ok, detail) {
  if (!ok) failures += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}

/* 12 类事件 + 已确认 / 已静默 / 已解决的混合样本，与引擎的 fingerprint 结构一致。 */
const MOCK = String.raw`
(() => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const stamp = () => new Date().toISOString();
  const ago = ms => new Date(Date.now() - ms).toISOString();
  const ahead = ms => new Date(Date.now() + ms).toISOString();
  const HOUR = 3600000, DAY = 86400000;
  const rules = {
    'ping.state': { threshold: 3, severity: 'warning', condition: 'failure', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'ping.failed': { threshold: 1, severity: 'warning', condition: 'failure', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'host.down': { threshold: 1, severity: 'critical', condition: 'failure', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'service.down': { threshold: 1, severity: 'critical', condition: 'failure', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'snmp.trap': { threshold: 1, severity: 'warning', condition: 'always', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'lanim.security': { threshold: 1, severity: 'critical', condition: 'always', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'capture.analysis': { threshold: 1, severity: 'warning', condition: 'warning', cooldownMs: 60000, silenceMs: 0, enabled: true },
    'terminal.hostkey': { threshold: 1, severity: 'warning', condition: 'always', cooldownMs: 60000, silenceMs: 0, enabled: false }
  };
  const mk = item => Object.assign({ status: 'open', sourceAddr: '', adapterId: 'adapter-a', count: 1, sessionId: '', code: '', fingerprint: '' }, item);
  const events = [
    mk({ id: 'evt-host', type: 'host.down', title: '核心交换机不可达', summary: 'ICMP 连续 4 次超时', severity: 'critical', source: 'ping',
      target: '192.0.2.1', code: 'ICMP_TIMEOUT', fingerprint: 'ping|host.down|192.0.2.1|ICMP_TIMEOUT', count: 4, firstSeen: ago(2 * DAY), lastSeen: ago(3 * 60000) }),
    mk({ id: 'evt-svc', type: 'service.down', title: 'Syslog 服务异常', summary: '监听端口无响应', severity: 'critical', source: 'services',
      target: '127.0.0.1:5514', count: 2, firstSeen: ago(5 * HOUR), lastSeen: ago(20 * 60000) }),
    mk({ id: 'evt-ap', type: 'ping.failed', title: 'AP-3 丢包升高', summary: '丢包率 35%', severity: 'warning', source: 'ping',
      target: '192.0.2.30', count: 7, firstSeen: ago(6 * HOUR), lastSeen: ago(90 * 60000) }),
    mk({ id: 'evt-snmp', type: 'snmp.trap', title: 'SNMP Trap 链路抖动', summary: '接口 up/down 抖动', severity: 'warning', source: 'snmp',
      target: '192.0.2.1', count: 5, status: 'pending', silenceUntil: ahead(30 * 60000), firstSeen: ago(30 * 60000), lastSeen: ago(10 * 60000) }),
    mk({ id: 'evt-lanim', type: 'lanim.security', title: '对端指纹变更', summary: '主机密钥与已保存记录不一致', severity: 'info', source: 'lanim',
      target: '192.0.2.40', count: 1, status: 'acknowledged', ackAt: ago(7 * HOUR), firstSeen: ago(9 * DAY), lastSeen: ago(8 * DAY) }),
    mk({ id: 'evt-print', type: 'ping.failed', title: '打印机离线', summary: '已恢复', severity: 'warning', source: 'ping', target: '192.0.2.50',
      count: 3, status: 'resolved', firstSeen: ago(3 * DAY), lastSeen: ago(2 * DAY), resolvedAt: ago(2 * DAY) })
  ];
  const sessions = [{ id: 'ses-events', title: '核心交换机排障', target: '192.0.2.1', status: 'active', diagnosisPort: 443, notes: '', createdAt: ago(DAY), updatedAt: ago(HOUR) }];
  const snapshot = { engine: { status: 'online' }, capabilities: { mutations: true }, system: { hostname: 'events-ui', os: 'Isolated test', admin: true, user: 'tester' },
    about: {}, adapters: [{ id: 'adapter-a', ifIndex: 3, short: 'Ethernet', name: '主以太网', state: 'up', ip: '192.0.2.10',
      ipv4: [{ ip: '192.0.2.10', primary: true }], ipv6: '—', gateways: [{ gateway: '192.0.2.1', metric: 1 }] }],
    bindings: [], routes: [], neighbors: [], ports: [], settings: {}, savedConnections: [], knownHosts: [], counterRows: [], protocolStats: [],
    services: [], serviceLogs: {}, mappings: [], sessions: [], sendRecent: [], macResults: [], activity: [] };
  window.__eventsMock = { events, sessions, rules, calls: [],
    publish: fn => listeners.forEach(listener => { try { listener(fn); } catch (_) {} }),
    mutate(id, patch) { const item = events.find(row => row.id === id); Object.assign(item, patch); return clone(item); } };
  const listeners = new Set();
  window.ipopReal = {
    isReal: true,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    invoke(method, params) {
      const input = params || {};
      window.__eventsMock.calls.push({ method, params: clone(input) });
      let data;
      switch (method) {
        case 'bootstrap': case 'snapshot': case 'refresh': data = clone(snapshot); break;
        case 'storage.info': case 'settings.set': data = {}; break;
        case 'event.list': data = clone(events); break;
        case 'event.rules':
          if (input.rules) { Object.keys(rules).forEach(key => { if (!input.rules[key]) delete rules[key]; }); Object.assign(rules, input.rules); }
          data = clone(rules); break;
        case 'event.ack': { const item = events.find(row => row.id === input.id); if (!item) return Promise.resolve({ ok: false, error: '事件不存在' });
          item.ackAt = stamp(); item.status = 'acknowledged'; data = clone(item); break; }
        case 'event.silence': { const item = events.find(row => row.id === input.id); item.silenceUntil = new Date(input.until).toISOString(); data = clone(item); break; }
        case 'event.resolve': { const item = events.find(row => row.id === input.id); item.resolvedAt = stamp(); item.status = 'resolved'; data = clone(item); break; }
        case 'session.list': data = clone(sessions); break;
        case 'session.get': data = clone(sessions[0]); break;
        case 'event.export': data = { fileName: 'events.json', text: '{}' }; break;
        default: data = {};
      }
      return Promise.resolve({ ok: true, data });
    }
  };
})();
true;
`;

(async () => {
  fs.rmSync(HARNESS, { recursive: true, force: true });
  fs.mkdirSync(HARNESS, { recursive: true });
  for (const name of fs.readdirSync(APP_DIR)) {
    if (name === 'package.json' || name === 'preload.js' || name === 'main.js') continue;
    fs.symlinkSync(path.join(APP_DIR, name), path.join(HARNESS, name));
  }
  fs.writeFileSync(path.join(HARNESS, 'package.json'), JSON.stringify({ name: 'netdeck-events-ui-harness', version: '1.0.0', main: 'main.js' }));
  fs.writeFileSync(path.join(HARNESS, 'preload.js'), MOCK);
  fs.writeFileSync(path.join(HARNESS, 'main.js'), `const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1440, height: 900, webPreferences: { nodeIntegration: false, contextIsolation: false, preload: path.join(__dirname, 'preload.js') } });
  win.loadFile('index.html');
});
`);
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, HARNESS];
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY ? args.slice(1) : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, { env: { ...process.env, HOME: PROFILE }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log = fs.createWriteStream(path.join(os.tmpdir(), 'netdeck-events-ui.log'), { flags: 'w' });
  child.stdout.pipe(log); child.stderr.pipe(log);
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        errors.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
    });
    const evaluate = async expression => {
      const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error((result.exceptionDetails.exception || {}).description || result.exceptionDetails.text);
      return result.result && result.result.value;
    };
    const pause = ms => evaluate('new Promise(resolve => setTimeout(resolve, ' + ms + '))');
    const click = async selector => evaluate('(async () => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return "missing"; el.click(); await new Promise(r => setTimeout(r, 420)); return "ok"; })()');
    const setValue = async (selector, value) => evaluate('(async () => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return "missing"; el.value = ' + JSON.stringify(String(value)) + '; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); await new Promise(r => setTimeout(r, 220)); return "ok"; })()');
    const text = selector => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); return el ? el.textContent.trim() : null; })()');
    const shot = async name => {
      const result = await client.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(process.env.IPOP_UI_SCREENSHOT_DIR || os.tmpdir(), name);
      fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
      console.log('SCREENSHOT ' + file);
    };

    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await evaluate('!!window.IPOP && window.IPOP.state.realBooted === true && !!document.querySelector("#view .page")');
      if (!ready) await pause(300);
    }
    record('隔离引擎启动真实渲染器', ready, ready ? '' : JSON.stringify(await evaluate('({ title: document.title, ipop: !!window.IPOP, errors: (window.__opsErrors || []).length })')));
    if (!ready) throw new Error('renderer not ready');
    await evaluate('location.hash = "#/events"; true');
    await pause(900);
    record('事件页加载完成并显示样本事件', (await text('#ops-event-list')).includes('核心交换机不可达'));
    await shot('events-center-default.png');

    /* ---- 统计卡直点 ---- */
    const cards = await evaluate('(() => { const list = Array.from(document.querySelectorAll(".event-overview .stat-click")); return { count: list.length, filters: list.map(el => [el.dataset.filter, el.dataset.range, el.getAttribute("aria-pressed")]) }; })()');
    record('四张统计卡均可点击并声明筛选目标', cards.count === 4 && cards.filters.some(f => f[0] === 'critical') && cards.filters.some(f => f[0] === 'unacknowledged') && cards.filters.some(f => f[1] === '24h'), JSON.stringify(cards.filters));
    await click('[data-action="ops-event-quick-filter"][data-filter="critical"]');
    const critical = await evaluate('(() => { const state = window.IPOP.state; const rows = Array.from(document.querySelectorAll("#ops-event-list .event-item .event-title")).map(el => el.textContent); return { filter: state.opsEventFilter, rows, pressed: document.querySelector("[data-filter=\\"critical\\"]").getAttribute("aria-pressed") }; })()');
    record('点击严重异常卡只显示严重事件', critical.filter === 'critical' && critical.rows.length === 2 && critical.rows.join('|').includes('核心交换机') && !critical.rows.join('|').includes('AP-3') && critical.pressed === 'true', JSON.stringify(critical));
    await click('[data-action="ops-event-quick-filter"][data-filter="critical"]');
    const toggled = await evaluate('({ filter: window.IPOP.state.opsEventFilter, rows: document.querySelectorAll("#ops-event-list .event-item").length })');
    record('再次点击同一卡回到当前异常视图', toggled.filter === 'active' && toggled.rows === 5, JSON.stringify(toggled));
    await click('[data-action="ops-event-quick-filter"][data-filter="unacknowledged"]');
    const pending = await evaluate('Array.from(document.querySelectorAll("#ops-event-list .event-item .event-title")).map(el => el.textContent).join("|")');
    record('待确认卡排除已确认与已解决记录', pending.includes('核心交换机') && pending.includes('AP-3') && !pending.includes('对端指纹') && !pending.includes('打印机'));

    /* ---- 搜索 / 时间 / 来源 / 排序 / 目标 ---- */
    await click('[data-action="ops-event-reset-filters"]');
    await setValue('[data-role="ops-event-query"]', '交换机');
    const searched = await evaluate('(() => { const rows = Array.from(document.querySelectorAll("#ops-event-list .event-item")); return { rows: rows.length, title: rows[0] && rows[0].querySelector(".event-title").textContent, sub: document.querySelector(".card-sub").textContent, state: window.IPOP.state.opsEventQuery }; })()');
    record('搜索框按标题即时过滤并回显匹配数', searched.rows === 1 && searched.title.includes('核心交换机') && searched.sub.includes('匹配 1 条') && searched.state === '交换机', JSON.stringify(searched));
    await setValue('[data-role="ops-event-query"]', 'ICMP_TIMEOUT');
    record('搜索覆盖代码与去重指纹字段', await evaluate('document.querySelectorAll("#ops-event-list .event-item").length === 1 && window.IPOP.state.opsEventQuery === "ICMP_TIMEOUT"'));
    await setValue('[data-role="ops-event-query"]', 'zzz-无此事件');
    const noMatch = await evaluate('(() => { const box = document.querySelector("#ops-event-list"); return { text: box.textContent.slice(0, 80), history: box.querySelectorAll(".event-history-row").length, reset: !!document.querySelector("[data-action=\\"ops-event-clear-filter\\"]") }; })()');
    record('筛选无结果时保留最近记录与恢复入口', noMatch.text.includes('没有匹配的事件') && noMatch.history > 0 && noMatch.reset, JSON.stringify(noMatch));
    await click('.event-history-row');
    const shown = await evaluate('(() => { const state = window.IPOP.state; return { query: state.opsEventQuery, filter: state.opsEventFilter, expanded: Object.keys(state.opsEventExpanded).length, detail: !!document.querySelector(".event-detail") }; })()');
    record('最近记录行一键回查并展开该事件', shown.query === '' && shown.filter === 'all' && shown.expanded === 1 && shown.detail, JSON.stringify(shown));
    await click('[data-action="ops-event-reset-filters"]');
    await setValue('[data-role="ops-event-range"]', '1h');
    const ranged = await evaluate('Array.from(document.querySelectorAll("#ops-event-list .event-item .event-title")).map(el => el.textContent).join("|")');
    record('时间范围按最近发生时间收敛记录', ranged.includes('SNMP Trap') && !ranged.includes('对端指纹') && !ranged.includes('打印机'), ranged);
    await setValue('[data-role="ops-event-range"]', 'all');
    await setValue('[data-role="ops-event-source"]', 'services');
    const sourced = await evaluate('(() => { const options = Array.from(document.querySelectorAll("[data-role=\\"ops-event-source\\"] option")).map(el => el.value); return { rows: document.querySelectorAll("#ops-event-list .event-item").length, has: options.includes(' + JSON.stringify('ping') + ') && options.includes(' + JSON.stringify('snmp') + ') }; })()');
    record('来源下拉列出真实来源并可筛选', sourced.rows === 1 && sourced.has, JSON.stringify(sourced));
    await setValue('[data-role="ops-event-source"]', 'all');
    await setValue('[data-role="ops-event-sort"]', 'count');
    const sorted = await evaluate('(() => { const first = document.querySelector("#ops-event-list .event-item .event-title"); const selects = Array.from(document.querySelectorAll("[data-role=\\"ops-event-sort\\"] option")).map(el => el.value); return { first: first && first.textContent, selects }; })()');
    record('排序下拉切换后按发生次数置顶', sorted.first.includes('AP-3') && sorted.selects.length === 4, JSON.stringify(sorted));
    await setValue('[data-role="ops-event-sort"]', 'severity');
    await click('[data-action="ops-event-target"][data-target="192.0.2.1"]');
    const targeted = await evaluate('(() => { const rows = Array.from(document.querySelectorAll("#ops-event-list .event-item .event-title")).map(el => el.textContent); const chip = document.querySelector("[data-target=\\"192.0.2.1\\"]"); return { rows, active: chip.classList.contains("active"), state: window.IPOP.state.opsEventTarget }; })()');
    record('目标标签聚合同一目标的多个来源', targeted.rows.length === 2 && targeted.active && targeted.state === '192.0.2.1', JSON.stringify(targeted));
    await click('[data-action="ops-event-target"][data-target="192.0.2.1"]');
    record('再次点击目标标签取消筛选', await evaluate('window.IPOP.state.opsEventTarget === "" && document.querySelectorAll("#ops-event-list .event-item").length === 6'));

    /* ---- 详情与静默倒计时 ---- */
    await evaluate(`(() => { const open = document.querySelector('[data-action="ops-event-detail"][aria-expanded="true"]'); if (open) open.click(); return true; })()`);
    await pause(300);
    record('事件详情默认收起只保留一行摘要', await evaluate('!document.querySelector(".event-detail") && Object.keys(window.IPOP.state.opsEventExpanded).length === 0'));
    await click('[data-action="ops-event-detail"][data-id="evt-host"]');
    const detail = await evaluate(`(() => { const el = document.querySelector('.event-detail'); const btn = document.querySelector('[data-id="evt-host"] [data-action="ops-event-detail"]'); return { text: el ? el.textContent : null, expanded: btn ? btn.getAttribute('aria-expanded') : null, mono: el ? el.querySelectorAll('.event-detail-item').length : 0, rows: document.querySelectorAll('#ops-event-list .event-item').length }; })()`);
    record('展开详情给出原始时间与指纹', detail.rows === 6 && detail.text.includes('去重指纹') && detail.text.includes('ping|host.down|192.0.2.1|ICMP_TIMEOUT') && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(detail.text) && detail.expanded === 'true' && detail.mono === 8, JSON.stringify({ len: detail.text.length, expanded: detail.expanded, mono: detail.mono }));
    await shot('events-center-detail.png');
    record('收起前按钮文案提示可收起', await evaluate(`(() => { const btn = document.querySelector('[data-id="evt-host"] [data-action="ops-event-detail"]'); return !!btn && btn.textContent.includes('收起详情'); })()`));
    record('详情展开时同屏事件行不再被过滤', await evaluate(`document.querySelectorAll('#ops-event-list .event-item').length === window.__eventsMock.events.length`));
    await click('[data-action="ops-event-detail"][data-id="evt-host"]');
    record('详情可再次收起并清理状态', await evaluate(`!document.querySelector('.event-detail') && Object.keys(window.IPOP.state.opsEventExpanded).length === 0`));
    const silenced = await evaluate(`(() => { const row = document.querySelector('[data-id="evt-snmp"]'); return row ? row.textContent : null; })()`);
    record('静默中的事件显示剩余时间与状态', silenced.includes('静默剩余') && silenced.includes('已静默'), silenced.slice(0, 120));

    /* ---- 批量确认 ---- */
    const pendingIds = await evaluate('JSON.stringify(window.__eventsMock.events.filter(item => !item.ackAt && !item.resolvedAt).map(item => item.id))');
    const ackLabel = await text('[data-action="ops-event-ack-all"]');
    record('全部确认按钮显示作用域条数', ackLabel.includes(String(JSON.parse(pendingIds).length)), ackLabel);
    await click('[data-action="ops-event-ack-all"]');
    const confirmText = (await text('.modal')) || '';
    record('批量确认前说明只停止提醒不关闭事件', confirmText.includes('将确认') && confirmText.includes('不会把事件标记为已解决'), confirmText.slice(0, 120));
    await click('[data-action="confirm-yes"]');
    await pause(1200);
    const afterAck = await evaluate('(() => { const events = window.__eventsMock.events; const calls = window.__eventsMock.calls.filter(call => call.method === "event.ack").map(call => call.params.id); return { unacked: events.filter(item => !item.ackAt && !item.resolvedAt).length, calls, button: !!document.querySelector("[data-action=\\"ops-event-ack-all\\"]"), row: !!document.querySelector("[data-id=\\"evt-host\\"]") }; })()');
    record('批量确认逐条下发并覆盖全部待确认事件', afterAck.unacked === 0 && afterAck.calls.length === JSON.parse(pendingIds).length &&
      JSON.parse(pendingIds).every(id => afterAck.calls.includes(id)), JSON.stringify(afterAck.calls));
    record('批量确认后列表保留记录且按钮消失', !afterAck.button && afterAck.row, JSON.stringify(afterAck));
    await click('[data-action="ops-event-reset-filters"]');
    await setValue('[data-role="ops-event-filter"]', 'resolved');
    record('已解决事件仍可追溯', (await text('#ops-event-list')).includes('打印机离线'));
    await click('[data-action="ops-event-reset-filters"]');

    /* ---- 规则命中 ---- */
    const rulesView = await evaluate(`(() => { const rows = document.querySelectorAll('#ops-event-rules .rule-row'); const hits = Array.from(document.querySelectorAll('#ops-event-rules .rule-hit')).map(el => el.dataset.rule + '=' + el.textContent.trim()); const quiet = document.querySelectorAll('#ops-event-rules .rule-quiet').length; return { rows: rows.length, hits, quiet, sub: document.querySelector('#ops-event-rules .card-sub').textContent }; })()`);
    record('规则卡列出全部规则与近 7 天命中数', rulesView.rows === 8 && rulesView.hits.length === 4 && rulesView.quiet === 4 && rulesView.hits.some(item => item.includes('4 次')) && rulesView.sub.includes('8 条'), JSON.stringify(rulesView));
    await click('[data-action="ops-event-rule-focus"][data-rule="host.down"]');
    const focused = await evaluate('(() => { const state = window.IPOP.state; return { query: state.opsEventQuery, range: state.opsEventRange, filter: state.opsEventFilter, rows: document.querySelectorAll("#ops-event-list .event-item").length }; })()');
    record('点击规则命中数下钻到该类事件', focused.query === 'host.down' && focused.range === '7d' && focused.filter === 'all' && focused.rows === 1, JSON.stringify(focused));
    await click('[data-action="ops-event-reset-filters"]');
    const hitOnly = await evaluate('(() => { const btn = document.querySelector("[data-action=\\"ops-event-rules-hit-only\\"]"); btn.click(); return { rows: document.querySelectorAll("#ops-event-rules .rule-row").length, active: btn.classList.contains("is-active") }; })()');
    await shot('events-center-hits.png');
    record('仅看已触发只保留有命中的规则', hitOnly.rows === 4 && hitOnly.active, JSON.stringify(hitOnly));
    await click('[data-action="ops-event-rules-hit-only"]');
    record('切回全部规则并清除激活态', await evaluate('document.querySelectorAll("#ops-event-rules .rule-row").length === 8 && !document.querySelector("[data-action=\\"ops-event-rules-hit-only\\"]").classList.contains("is-active")'));

    /* ---- 实时事件与布局 ---- */
    await evaluate('window.__eventsMock.publish({ type: "ops.event", data: { id: "evt-live", type: "capture.analysis", title: ' + JSON.stringify('异常流量峰值') + ', summary: ' + JSON.stringify('Top Talker 占比 62%') + ', severity: "warning", source: "capture", target: "192.0.2.70", count: 1, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), status: "open" } }); true');
    await pause(500);
    record('引擎推送的新事件即时进入列表', await evaluate('(() => { const state = window.IPOP.state; const row = document.querySelector("[data-id=\\"evt-live\\"]"); return state.opsEvents.some(item => item.id === "evt-live") && !!row && row.textContent.includes(' + JSON.stringify('异常流量峰值') + '); })()'));
    const wide = await evaluate('(() => { const page = document.querySelector(".event-page"); const cards = document.querySelector(".event-overview"); return { page: page.scrollWidth <= page.clientWidth, four: getComputedStyle(cards).gridTemplateColumns.split(" ").length, guide: !!document.querySelector(".event-steps") }; })()');
    record('宽屏统计卡为四列且无横向溢出', wide.page && wide.four === 4 && wide.guide, JSON.stringify(wide));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false });
    await click('[data-action="ops-event-detail"][data-id="evt-host"]');
    await pause(400);
    const narrow = await evaluate('(() => { const page = document.querySelector(".event-page"); const detail = document.querySelector(".event-detail"); const toolbar = document.querySelector(".event-page .table-toolbar"); return { page: page.scrollWidth <= page.clientWidth, detail: !detail || detail.scrollWidth <= detail.clientWidth, toolbar: toolbar.scrollWidth <= toolbar.clientWidth, items: Array.from(document.querySelectorAll(".event-item")).every(item => item.scrollWidth <= item.clientWidth), chips: Array.from(document.querySelectorAll(".event-chips .chip")).every(chip => chip.scrollWidth <= chip.clientWidth + 1) }; })()');
    record('窄窗口筛选栏、目标标签与详情无横向溢出', narrow.page && narrow.detail && narrow.toolbar && narrow.items && narrow.chips, JSON.stringify(narrow));
    await shot('events-center-narrow.png');
    await client.send('Emulation.clearDeviceMetricsOverride');
    await pause(300);
    await click('[data-action="ops-event-detail"][data-id="evt-host"]');
    await pause(250);

    /* ---- 相对时间心跳 ---- */
    await evaluate('window.__loopRenders = 0; true');
    const patched = await evaluate('(() => { const before = document.querySelector("[data-id=\\"evt-snmp\\"] .event-times span"); window.IPOP.render({ preserveFocus: true, patch: true, live: true }); const after = document.querySelector("[data-id=\\"evt-snmp\\"] .event-times span"); return before === after && /首次|最近/.test(after.textContent); })()');
    record('打补丁刷新保留事件时间节点并显示相对时间', patched, String(patched));
    record('页面无未捕获脚本异常', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    kill();
    log.end();
  }
  console.log('\nEVENTS_UI_RESULTS total=' + results.length + ' failed=' + failures);
  process.exit(failures ? 1 : 0);
})().catch(error => {
  console.error('EVENTS_UI_CRASHED ' + (error && (error.stack || error.message)));
  process.exit(1);
});
