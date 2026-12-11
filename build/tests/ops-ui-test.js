'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron']
  .filter(Boolean).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
if (!ELECTRON) {
  if (process.env.NETDECK_TEST_UI === '1') {
    console.error('OPS_UI_FAILED: Electron not found');
    process.exit(1);
  }
  console.log('OPS_UI_SKIPPED: Electron not found');
  process.exit(0);
}

const PORT = Number(process.env.IPOP_OPS_CDP_PORT || 9421);
const PROFILE = path.join(os.tmpdir(), 'netdeck-ops-ui-profile');
const HARNESS = path.join(os.tmpdir(), 'netdeck-ops-ui-app');
const results = [];
const errors = [];
let failures = 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function record(name, ok, detail) {
  if (!ok) failures += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 240) : ''));
}

const MOCK = String.raw`
(() => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const stamp = () => new Date().toISOString();
  let seq = 0;
  const id = prefix => prefix + '-' + (++seq);
  const rules = { 'ping.failed': { threshold: 1, severity: 'warning', condition: 'failure' } };
  const events = [{ id: 'evt-existing', type: 'ping.failed', title: '目标不可达', summary: 'timeout', severity: 'warning',
    source: 'ping', target: '192.0.2.1', sourceAddr: '192.0.2.20', adapterId: 'adapter-b', status: 'open', createdAt: stamp(), firstSeen: stamp(), lastSeen: stamp() }];
  const sessions = [{ id: 'ses-existing', title: '无目标排障会话', status: 'active', diagnosisPort: 443, notes: '', createdAt: stamp(), updatedAt: stamp() },
    { id: 'ses-a', title: '会话 A', target: '192.0.2.10', status: 'active', diagnosisPort: 443, notes: 'A 备注', createdAt: stamp(), updatedAt: stamp() },
    { id: 'ses-b', title: '会话 B', target: '192.0.2.20', status: 'active', diagnosisPort: 8443, notes: 'B 备注', createdAt: stamp(), updatedAt: stamp() }];
  const lanim = { running: true, username: 'UI Tester', avatar: 'preset:0', ip: '127.0.0.1', port: 2425,
    securityFingerprint: 'ui-fingerprint', groups: [{ id: 'grp-a', name: '测试讨论组', memberCount: 1, onlineCount: 1, unread: 0,
      members: [{ fingerprint: 'peer-a', ip: '192.0.2.10', username: 'Peer A', status: 'online' }] }],
    contacts: [{ fingerprint: 'peer-a', ip: '192.0.2.10', username: 'Peer A', avatar: 'preset:1', status: 'online', unread: 0 }] };
  const heldCalls = new Map();
  const evidence = [];
  const diagnosisRuns = new Map();
  const snapshot = { engine: { status: 'online' }, capabilities: { mutations: true }, system: { hostname: 'ops-ui', os: 'Isolated test', admin: true, user: 'tester' },
    about: {}, adapters: [
      { id: 'adapter-a', ifIndex: 3, short: 'Ethernet', name: '主以太网', state: 'up', ip: '192.0.2.10',
        ipv4: [{ ip: '192.0.2.10', primary: true }, { ip: '192.0.2.11' }, { ip: '192.0.2.12', skipAsSource: true }],
        ipv6: '—', gateways: [{ gateway: '192.0.2.1', metric: 1 }] },
      { id: 'adapter-b', ifIndex: 4, short: 'Wi-Fi', name: '无线网卡', state: 'up', ip: '192.0.2.20',
        ipv4: [{ ip: '192.0.2.20', primary: true }], ipv6: '—', gateways: [{ gateway: '192.0.2.1', metric: 2 }] }
    ], bindings: [], routes: [], neighbors: [], ports: [], settings: {}, savedConnections: [], knownHosts: [],
    counterRows: [], protocolStats: [], services: [], serviceLogs: {}, mappings: [], sessions: [], sendRecent: [], macResults: [], activity: [] };
  const listeners = new Set();
  const publish = event => listeners.forEach(listener => { try { listener(event); } catch (_) {} });
  const match = (rows, input) => rows.find(item => item.id === input.id) || null;
  window.__opsMock = { events, sessions, evidence, calls: [], publish, lanim,
    hold(method, match) {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      heldCalls.set(method, { match, promise, release });
    },
    release(method, result) {
      const held = heldCalls.get(method);
      if (!held) throw new Error('no held call: ' + method);
      heldCalls.delete(method);
      held.release(result);
    }
  };
  window.ipopReal = {
    isReal: true,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    invoke(method, params) {
      const input = params || {};
      window.__opsMock.calls.push({ method, params: clone(input) });
      const held = heldCalls.get(method);
      if (held && !held.used && (!held.match || held.match(input))) {
        held.used = true;
        return held.promise;
      }
      let data;
      switch (method) {
        case 'bootstrap': data = { ...clone(snapshot), cached: false }; break;
        case 'snapshot': case 'refresh': data = clone(snapshot); break;
        case 'storage.info': data = {}; break;
        case 'settings.set': data = {}; break;
        case 'event.list': data = clone(events); break;
        case 'event.rules': if (input.rules) Object.keys(rules).forEach(key => delete rules[key]); if (input.rules) Object.assign(rules, input.rules); data = clone(rules); break;
        case 'event.ack': case 'event.silence': case 'event.resolve': {
          const item = match(events, input);
          if (input.until) item.silenceUntil = new Date(input.until).toISOString();
          if (method === 'event.ack') { item.ackAt = stamp(); item.status = 'acknowledged'; }
          if (method === 'event.resolve') { item.resolvedAt = stamp(); item.status = 'resolved'; }
          data = clone(item); break;
        }
        case 'event.linkSession': { const item = match(events, input); if (!item.sessionId) item.sessionId = input.sessionId; data = clone(item); break; }
        case 'session.list': data = clone(sessions); break;
        case 'session.get': data = { ...clone(match(sessions, input)), evidence: clone(evidence.filter(item => item.sessionId === input.id)) }; break;
        case 'session.create': {
          const item = { id: id('ses'), title: input.title, target: input.target || '', sourceIp: input.sourceIp || '', adapterId: input.adapterId || '',
            diagnosisPort: input.diagnosisPort || 443, status: 'active', notes: '', createdAt: stamp(), updatedAt: stamp() };
          sessions.unshift(item); data = clone(item); break;
        }
        case 'session.update': { const item = match(sessions, input); Object.assign(item, input.patch); data = clone(item); break; }
        case 'session.close': { const item = match(sessions, input); item.status = 'closed'; data = clone(item); break; }
        case 'session.delete': {
          const index = sessions.findIndex(item => item.id === input.id);
          if (index < 0) return Promise.resolve({ ok: false, error: '排障会话不存在' });
          sessions.splice(index, 1);
          let removed = 1;
          for (let i = evidence.length - 1; i >= 0; i -= 1) if (evidence[i].sessionId === input.id) { evidence.splice(i, 1); removed += 1; }
          events.forEach(item => { if (item.sessionId === input.id) item.sessionId = ''; });
          data = { id: input.id, removed }; break;
        }
        case 'session.attach': {
          const item = { id: id('evi'), sessionId: input.id, kind: input.evidence.kind, summary: input.evidence.summary,
            ref: input.evidence.ref, title: input.evidence.kind, details: input.evidence.details || null, createdAt: stamp() };
          evidence.push(item); data = clone(item); break;
        }
        case 'session.diagnose': {
          const session = match(sessions, { id: input.sessionId });
          session.diagnosisPort = input.port;
          const report = { id: 'diag-ui', sessionId: session.id, target: session.target, address: session.target,
            port: input.port, sourceIp: session.sourceIp || '', adapterId: session.adapterId || '', startedAt: stamp(), finishedAt: stamp(), cancelled: false, readOnly: true, level: 'warning',
            summary: '目标网络可达，但指定 TCP 端口没有完成握手。',
            conclusions: [{ level: 'warning', summary: '目标网络可达，但指定 TCP 端口没有完成握手。' }],
            recommendations: ['确认目标服务已启动、监听地址与端口正确，并检查本机防火墙。'],
            steps: [
              { name: 'dns', status: 'ok', summary: '目标是 IP 字面量，无需 DNS 解析' },
              { name: 'adapter', status: 'ok', summary: '已确定出站适配器' },
              { name: 'route', status: 'ok', summary: '已匹配最长前缀路由' },
              { name: 'target-ping', status: 'ok', summary: 'ICMP 回包成功' },
              { name: 'gateway-ping', status: 'ok', summary: '网关 ICMP 回包成功' },
              { name: 'tcping', status: 'failed', summary: 'TCP 握手未完成' }
            ] };
          const item = { id: 'evi-diagnosis', sessionId: session.id, kind: 'diagnosis', ref: report.id,
            summary: report.summary, metrics: { level: 'warning' }, details: report, createdAt: stamp() };
          evidence.push(item);
          diagnosisRuns.set(session.id, { stop: () => { report.cancelled = true; report.summary = '诊断已取消'; } });
          return new Promise(resolve => setTimeout(() => { diagnosisRuns.delete(session.id); resolve({ ok: true, data: report }); }, session.target === '192.0.2.99' ? 900 : 30));
        }
        case 'session.diagnose.cancel': {
          const run = diagnosisRuns.get(input.sessionId);
          if (run) run.stop();
          data = { cancelled: !!run };
          break;
        }
        case 'session.removeEvidence': { const index = evidence.findIndex(item => item.id === input.evidenceId); if (index >= 0) evidence.splice(index, 1); data = { removed: index >= 0 }; break; }
        case 'session.export': data = { fileName: 'session.md', text: '# 排障报告\n\npassword=[REDACTED]' }; break;
        case 'event.export': data = { fileName: 'events.json', text: '{}' }; break;
        case 'lanim.getState': { data = clone(lanim); delete data.contacts; break; }
        case 'lanim.getContacts': data = clone(lanim.contacts); break;
        case 'lanim.getConfig': data = { username: lanim.username, avatar: lanim.avatar }; break;
        case 'lanim.getScanState': data = { running: false }; break;
        case 'lanim.getMessages': case 'lanim.getGroupMessages': data = []; break;
        case 'lanim.sendMessage': data = { queued: false }; break;
        case 'lanim.sendGroupMessage': data = { pending: 0 }; break;
        case 'lanim.setContactAvatar': {
          const contact = lanim.contacts.find(item => item.ip === input.ip || item.fingerprint === input.ip);
          contact.avatar = input.avatar;
          data = clone(contact);
          break;
        }
        case 'lanim.updateConfig': lanim.avatar = input.avatar; data = { avatar: input.avatar }; break;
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
    if (name === 'package.json') continue;
    fs.symlinkSync(path.join(APP_DIR, name), path.join(HARNESS, name));
  }
  fs.writeFileSync(path.join(HARNESS, 'package.json'), JSON.stringify({ name: 'netdeck-ops-ui-harness', version: '1.0.0', main: 'main.js' }));
  fs.writeFileSync(path.join(HARNESS, 'preload.js'), MOCK);
  fs.writeFileSync(path.join(HARNESS, 'main.js'), `const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1440, height: 900, webPreferences: { nodeIntegration: false, contextIsolation: false, preload: path.join(__dirname, 'preload.js') } });
  win.loadFile('index.html');
});
`);
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, HARNESS];
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY ? args.slice(1) : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, { env: { ...process.env, HOME: PROFILE }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log = fs.createWriteStream(path.join(os.tmpdir(), 'netdeck-ops-ui.log'), { flags: 'w' });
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
    const hash = async value => { await evaluate('location.hash = ' + JSON.stringify(value)); await pause(550); };
    const click = async selector => evaluate('(async () => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return "missing"; el.click(); await new Promise(r => setTimeout(r, 450)); return "ok"; })()');
    const setValue = async (selector, value) => evaluate('(async () => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return "missing"; el.value = ' + JSON.stringify(String(value)) + '; el.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 180)); return "ok"; })()');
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
    record('隔离引擎启动真实渲染器', ready, ready ? '' : JSON.stringify(await evaluate('({ url: location.href, title: document.title, body: document.body && document.body.innerText.slice(0, 500), ipop: !!window.IPOP, mock: !!window.__opsMock, errors: window.__opsErrors })')));
    if (!ready) throw new Error('renderer not ready');

    record('变更中心导航与页面已移除', await evaluate('!Array.from(document.querySelectorAll("#nav [data-page]")).some(el => el.dataset.page === "changes") && !window.Pages.changes && !window.IPOP_PAGES.changes'));

    await hash('#/events');
    record('事件中心显示当前异常与目标信息', (await text('#ops-event-list')).includes('目标不可达') && (await text('#ops-event-list')).includes('192.0.2.1'));
    record('事件提供处理建议与诊断入口', (await text('#ops-event-list')).includes('建议动作') && await evaluate('!!document.querySelector("#ops-event-list [data-nav=\\"ping\\"]")'));
    record('事件展示首次、最近时间与发生次数', (await text('#ops-event-list')).includes('首次') && (await text('#ops-event-list')).includes('最近') && (await text('#ops-event-list')).includes('发生'));
    await shot('ops-events-active.png');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(250);
    record('窄窗口事件卡片无横向溢出', await evaluate('(() => { const page = document.querySelector(".event-page"); return !!page && page.scrollWidth <= page.clientWidth && Array.from(document.querySelectorAll(".event-item")).every(item => item.scrollWidth <= item.clientWidth); })()'));
    await shot('ops-events-narrow.png');
    await client.send('Emulation.clearDeviceMetricsOverride');
    await pause(250);
    await click('[data-action="ops-event-ack"][data-id="evt-existing"]');
    record('确认事件后状态即时更新', await evaluate('window.__opsMock.events[0].status === "acknowledged"') && (await text('#ops-event-list')).includes('已确认'));
    await click('[data-action="ops-event-silence"][data-id="evt-existing"]');
    record('静默事件保留记录并更新状态', await evaluate('!!window.__opsMock.events[0].silenceUntil') && (await text('#ops-event-list')).includes('已静默'));
    await click('[data-action="ops-event-resolve"][data-id="evt-existing"]');
    record('解决事件后从当前异常列表移除', await evaluate('window.__opsMock.events[0].status === "resolved" && !document.querySelector(\'#ops-event-list .event-item[data-id="evt-existing"]\')'));
    record('已解决事件仍可从最近记录追溯', await evaluate('(() => { const row = document.querySelector("#ops-event-list .event-history-row"); return !!row && row.textContent.includes("目标不可达"); })()'));
    record('无活动异常显示检查时间与事件来源说明', (await text('#ops-event-list')).includes('当前未发现活动异常') && (await text('#ops-event-list')).includes('最近检查') && (await text('#ops-event-list')).includes('Ping'));
    await shot('ops-events-empty.png');
    await setValue('[data-role="ops-event-filter"]', 'info');
    record('筛选无结果提供恢复入口', (await text('#ops-event-list')).includes('没有匹配的事件') && await evaluate('!!document.querySelector(\'[data-action="ops-event-clear-filter"]\')'));
    await click('[data-action="ops-event-clear-filter"]');
    record('清除筛选后恢复全部记录', await evaluate('window.IPOP.state.opsEventFilter === "all"') && (await text('#ops-event-list')).includes('目标不可达'));
    await setValue('[data-role="ops-event-filter"]', 'resolved');
    record('已解决筛选可追溯事件', (await text('#ops-event-list')).includes('目标不可达') && (await text('#ops-event-list')).includes('已解决'));
    await setValue('[data-role="ops-event-filter"]', 'active');
    await click('[data-action="ops-event-rules"]');
    record('规则编辑器使用可视化表单', await evaluate('!!document.querySelector(\'[data-rule-id="ping.failed"][data-rule-field="threshold"]\') && !document.querySelector(\'[data-role="ops-event-rules-json"]\')'));
    await setValue('[data-rule-id="ping.failed"][data-rule-field="threshold"]', '2');
    await setValue('[data-rule-id="ping.failed"][data-rule-field="severity"]', 'critical');
    await setValue('[data-rule-id="ping.failed"][data-rule-field="cooldownMs"]', '90');
    await setValue('[data-rule-id="ping.failed"][data-rule-field="silenceMs"]', '120');
    await click('[data-action="ops-event-save-rules"]');
    record('阈值规则保存并回写', await evaluate('window.__opsMock.calls.some(call => call.method === "event.rules" && call.params.rules && call.params.rules["ping.failed"].threshold === 2)'));
    record('级别冷却静默与启用状态保存', await evaluate('(() => { const rule = window.__opsMock.calls.filter(call => call.method === "event.rules").pop().params.rules["ping.failed"]; return rule.severity === "critical" && rule.cooldownMs === 90000 && rule.silenceMs === 120000 && rule.enabled === true; })()'), await evaluate('JSON.stringify(window.__opsMock.calls.filter(call => call.method === "event.rules").pop())'));
    await shot('ops-events.png');

    await hash('#/sessions');
    record('无目标会话不继承新建草稿目标', await evaluate('(() => { const row = document.querySelector(\'[data-role="ops-session-row"][data-id="ses-existing"]\'); return row && row.children[1].textContent.trim() === "—"; })()'));
    record('无目标工作台直接显示目标输入并禁用诊断', await evaluate('(() => { const input = document.querySelector(".ops-target-hero [data-role=\\"ops-target-draft\\"]"); return !!input && input.placeholder.includes("IP、域名或主机名") && document.querySelector(\'[data-action="ops-session-diagnose"]\').disabled; })()'));
    await setValue('[data-role="ops-target-draft"]', '192.0.2.66');
    await click('[data-action="ops-session-save-target"][data-id="ses-existing"]');
    record('旧空白会话可就地修复目标并启用诊断', await evaluate('window.__opsMock.sessions.find(item => item.id === "ses-existing").target === "192.0.2.66" && window.__opsMock.calls.some(call => call.method === "session.update" && call.params.id === "ses-existing" && call.params.patch.target === "192.0.2.66") && document.querySelector(".ops-target-hero").textContent.includes("192.0.2.66") && !document.querySelector(\'[data-action="ops-session-diagnose"]\').disabled'));
    await click('[data-action="ops-session-edit-target"][data-id="ses-existing"]');
    await setValue('[data-role="ops-target-draft"]', '192.0.2.67');
    await click('[data-action="ops-session-edit-target-cancel"]');
    record('编辑已有目标支持取消且不写回', await evaluate('window.__opsMock.sessions.find(item => item.id === "ses-existing").target === "192.0.2.66" && !document.querySelector(\'[data-role="ops-target-draft"]\') && document.querySelector(".ops-target-hero").textContent.includes("192.0.2.66")'));
    await click('[data-page="sessions"] [data-action="ops-session-new"]');
    record('新建会话使用弹窗且目标字段优先获得焦点', await evaluate('(() => { const fields = Array.from(document.querySelectorAll(".modal [data-role]")); return fields[0].dataset.role === "ops-session-target" && fields[1].dataset.role === "ops-session-title" && document.activeElement === fields[0] && !document.querySelector("#ops-session-new"); })()'));
    record('新建会话提供真实网卡与诊断源 IP 候选', await evaluate('(() => { const adapters = Array.from(document.querySelectorAll(".modal [data-role=\\"ops-session-adapter-id\\"] option")).map(item => item.value); const source = document.querySelector(".modal [data-role=\\"ops-session-source-ip\\"]"); return adapters.includes("adapter-a") && adapters.includes("adapter-b") && adapters[0] === "" && !!source; })()'));
    record('未填写目标不会创建会话', await evaluate('(() => { const before = window.__opsMock.sessions.length; document.querySelector(\'.modal [data-action="ops-session-create"]\').click(); return window.__opsMock.sessions.length === before && !!document.querySelector(".modal"); })()'));
    await setValue('.modal [data-role="ops-session-target"]', '192.0.2.1');
    await setValue('.modal [data-role="ops-session-title"]', '分支网络排障');
    await setValue('.modal [data-role="ops-session-adapter-id"]', 'adapter-a');
    record('选择网卡自动带出主地址并过滤不可作为源的地址', await evaluate('(() => { const source = document.querySelector(".modal [data-role=\\"ops-session-source-ip\\"]"); return source.value === "192.0.2.10" && Array.from(source.options).some(item => item.value === "192.0.2.11") && !Array.from(source.options).some(item => item.value === "192.0.2.12"); })()'));
    await setValue('.modal [data-role="ops-session-source-ip"]', '192.0.2.11');
    await click('.modal [data-action="ops-session-create"]');
    record('确认弹窗后创建排障会话并持久化诊断源', await evaluate('window.__opsMock.sessions.some(item => item.title === "分支网络排障" && item.adapterId === "adapter-a" && item.sourceIp === "192.0.2.11" && item.diagnosisPort === 443)'));
    const sessionId = await evaluate('window.__opsMock.sessions.find(item => item.title === "分支网络排障").id');
    record('目标工作台突出显示当前目标', await evaluate('document.querySelector(".ops-target-hero").textContent.includes("192.0.2.1") && !!document.querySelector(\'[data-action="ops-session-diagnose"]\')'));
    await client.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(250);
    record('窄窗口目标工作台无横向溢出', await evaluate('(() => { const page = document.querySelector(\'[data-page="sessions"]\'); const hero = document.querySelector(".ops-target-hero"); return page.scrollWidth <= page.clientWidth && hero.scrollWidth <= hero.clientWidth; })()'));
    await client.send('Emulation.clearDeviceMetricsOverride');
    await pause(250);
    await setValue('[data-role="ops-diagnosis-port"]', '8443');
    record('TCPing 端口可编辑并按会话持久化', await evaluate('(() => { const session = window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId); return session.diagnosisPort === 8443 && window.__opsMock.calls.some(call => call.method === "session.update" && call.params.id === session.id && call.params.patch.diagnosisPort === 8443) && !document.querySelector(\'[data-role="ops-diagnosis-port"]\').disabled; })()'));
    record('诊断运行中显示运行状态与取消入口', await evaluate('(() => { window.__opsMock.hold("session.get"); document.querySelector(\'[data-action="ops-session-diagnose"]\').click(); return document.querySelector("#ops-session-diagnosis").dataset.state === "running" && !!document.querySelector(\'[data-action="ops-session-diagnose-cancel"]\'); })()'));
    await pause(80);
    await evaluate('(() => { const session = window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId); window.__opsMock.release("session.get", { ok: true, data: { ...session, evidence: window.__opsMock.evidence.filter(item => item.sessionId === session.id) } }); })()');
    await pause(800);
    record('诊断完成后显示停止状态', await evaluate('document.querySelector("#ops-session-diagnosis").dataset.state === "stopped" && document.querySelector("#ops-session-diagnosis .card-head").textContent.includes("已停止") && !!document.querySelector(\'[data-action="ops-session-diagnose"]\')'));
    record('诊断步骤默认收起且可展开', await evaluate('(() => { const details = document.querySelector(".ops-diagnosis-steps"); if (!details || details.open || details.querySelectorAll(".ops-diagnosis-step").length !== 6) return false; details.open = true; return details.querySelectorAll(".ops-diagnosis-step").length === 6; })()'));
    record('一键诊断使用已持久化会话并提交端口', await evaluate('(() => { const call = window.__opsMock.calls.find(item => item.method === "session.diagnose"); const session = window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId); return call && call.params.sessionId === session.id && call.params.port === 8443 && call.params.sourceIp === undefined && session.sourceIp === "192.0.2.11" && session.adapterId === "adapter-a"; })()'));
    record('诊断报告回显实际诊断源与 TCPing 端口', await evaluate('(() => { const text = document.querySelector("#ops-session-diagnosis").textContent; return text.includes("诊断源") && text.includes("192.0.2.11") && text.includes("8443") && !text.includes("诊断来源"); })()'));
    record('诊断生成结论步骤与处理建议', await evaluate('(() => { const text = document.querySelector("#ops-session-diagnosis").textContent; return text.includes("目标网络可达") && text.includes("ICMP 回包成功") && text.includes("TCP 握手未完成") && text.includes("确认目标服务已启动"); })()'));
    record('结构化诊断结论进入证据时间线', await evaluate('(() => { const item = window.__opsMock.evidence.find(entry => entry.kind === "diagnosis"); return item && item.details.conclusions.length === 1 && document.querySelector("#ops-session-evidence").textContent.includes(item.summary); })()'));
    await shot('ops-sessions-diagnosis.png');
    await click('[data-action="ops-session-attach"]');
    await setValue('[data-role="ops-evidence-kind"]', 'ping');
    await setValue('[data-role="ops-evidence-summary"]', '3 次超时');
    await click('[data-action="ops-session-save-evidence"]');
    record('诊断证据附加到当前会话', await evaluate('window.__opsMock.evidence.some(item => item.sessionId === window.IPOP.state.opsActiveSessionId && item.summary === "3 次超时")'));
    await click('[data-action="ops-session-attach"]');
    await setValue('[data-role="ops-evidence-kind"]', 'diagnosis-step');
    await setValue('[data-role="ops-evidence-summary"]', 'ICMP 回包成功');
    await click('[data-action="ops-session-save-evidence"]');
    await click('[data-action="ops-session-attach"]');
    await setValue('[data-role="ops-evidence-kind"]', 'diagnosis-step');
    await setValue('[data-role="ops-evidence-summary"]', '最长前缀路由匹配成功');
    await click('[data-action="ops-session-save-evidence"]');
    await pause(180);
    record('诊断步骤证据合并为默认收起组', await evaluate('(() => { const group = document.querySelector(".ops-evidence-group"); return !!group && !group.open && group.querySelectorAll("[data-role=ops-evidence-row]").length === 2 && group.textContent.includes("2 条") && document.querySelectorAll("#ops-session-evidence > [data-role=ops-evidence-row]").length === 2; })()'));
    record('会话详情紧凑布局且无横向溢出', await evaluate('document.querySelector("[data-role=ops-notes]").rows === 3 && getComputedStyle(document.querySelector("#ops-session-detail .stack")).gap === "10px" && document.querySelector("#ops-session-detail").scrollWidth <= document.querySelector("#ops-session-detail").clientWidth'));
    await setValue('[data-role="ops-notes"]', '已检查核心交换机');
    await click('[data-action="ops-session-save-notes"]');
    record('会话备注持久化', await evaluate('window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId).notes === "已检查核心交换机"'));
    await shot('ops-sessions.png');
    record('新建会话 ID 有效', typeof sessionId === 'string' && sessionId.length > 0, sessionId);
    await click('#ops-session-detail [data-action="ops-session-export"]');
    record('会话报告调用后端脱敏导出', await evaluate('window.__opsMock.calls.some(call => call.method === "session.export" && call.params.id === window.IPOP.state.opsActiveSessionId)'));
    await click('#ops-session-detail [data-action="ops-session-close"]');
    await click('[data-action="confirm-yes"]');
    await pause(700);
    record('关闭会话停止自动关联但保留手动诊断与导出', await evaluate('(() => { const button = document.querySelector(\'#ops-session-detail [data-action="ops-session-diagnose"]\'); return window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId).status === "closed" && !!button && !button.disabled && !!document.querySelector(\'#ops-session-detail [data-action="ops-session-export"]\') && !!document.querySelector(\'[data-action="ops-session-edit-target"]\'); })()'));
    await click('[data-action="ops-session-edit-source"]');
    await setValue('[data-role="ops-source-adapter-id"]', 'adapter-b');
    await click('[data-action="ops-session-edit-source-cancel"]');
    record('已关闭会话的诊断源编辑支持取消且不写回', await evaluate('window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId).sourceIp === "192.0.2.11" && !document.querySelector(\'[data-role="ops-source-adapter-id"]\')'));
    await click('[data-action="ops-session-edit-source"]');
    await setValue('[data-role="ops-source-adapter-id"]', 'adapter-b');
    record('切换网卡联动诊断源地址', await evaluate('document.querySelector(\'[data-role="ops-source-source-ip"]\').value === "192.0.2.20"'));
    await click('[data-action="ops-session-save-source"]');
    record('已关闭会话可修正并持久化网卡与诊断源 IP', await evaluate('(() => { const session = window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId); return session.status === "closed" && session.adapterId === "adapter-b" && session.sourceIp === "192.0.2.20" && !document.querySelector(\'[data-action="ops-session-diagnose"]\').disabled; })()'));
    await pause(180);
    await evaluate(`window.__opsMock.hold('session.get', input => input.id === ${JSON.stringify(sessionId)})`);
    await evaluate(`window.__opsMock.publish({ type: 'ops.session', data: {} })`);
    await pause(80);
    await setValue('[data-role="ops-diagnosis-port"]', '9443');
    await evaluate(`window.__opsMock.release('session.get', { ok: true, data: { ...window.__opsMock.sessions.find(item => item.id === ${JSON.stringify(sessionId)}), diagnosisPort: 8443, evidence: [] } })`);
    await pause(180);
    record('旧会话刷新不能覆盖新编辑的 TCPing 端口', await evaluate(`window.IPOP.state.opsDiagnosis.port === '9443' && document.querySelector('[data-role="ops-diagnosis-port"]').value === '9443' && window.__opsMock.sessions.find(item => item.id === ${JSON.stringify(sessionId)}).diagnosisPort === 9443`));
    await click('[data-action="ops-session-diagnose"]');
    await pause(700);
    record('已关闭会话可显式重新诊断且保持关闭状态', await evaluate('(() => { const session = window.__opsMock.sessions.find(item => item.id === window.IPOP.state.opsActiveSessionId); const call = window.__opsMock.calls.filter(item => item.method === "session.diagnose").pop(); return session.status === "closed" && session.diagnosisPort === 9443 && call.params.sessionId === session.id && call.params.port === 9443 && document.querySelector("#ops-session-diagnosis").textContent.includes("9443"); })()'));
    await evaluate(`window.IPOP.state.opsDiagnosis.report = null; window.IPOP.render({ preserveFocus: true }); true`);
    record('会话报告回退时展示最新一次诊断', await evaluate('document.querySelector("#ops-session-diagnosis").textContent.includes("9443") && !document.querySelector("#ops-session-diagnosis").textContent.includes("8443")'));
    const deletedSessionId = await evaluate('window.IPOP.state.opsActiveSessionId');
    await evaluate('window.__opsMock.events.find(item => item.id === "evt-existing").sessionId = window.IPOP.state.opsActiveSessionId');
    await evaluate('window.ipopReal.invoke("session.attach", { id: "ses-b", evidence: { kind: "validation", summary: "非当前会话证据" } })');
    await click('[data-action="ops-session-delete"][data-id="ses-b"]');
    record('删除非当前会话时读取真实证据数量', (await text('.modal')).includes('1 条证据') && await evaluate('window.__opsMock.calls.some(call => call.method === "session.get" && call.params.id === "ses-b")'));
    await click('[data-action="close-modal"]');
    await click('[data-action="ops-session-delete"][data-id="' + deletedSessionId + '"]');
    await click('[data-action="close-modal"]');
    record('取消删除确认不会移除会话', await evaluate('window.__opsMock.sessions.some(item => item.id === window.IPOP.state.opsActiveSessionId)'));
    await click('[data-action="ops-session-delete"][data-id="' + deletedSessionId + '"]');
    record('删除确认明确提示证据级联且不可撤销', (await text('.modal')).includes('无法撤销') && (await text('.modal')).includes('证据'));
    await click('[data-action="confirm-yes"]');
    await pause(700);
    record('删除会话级联证据并清理事件关联', await evaluate('(id => !window.__opsMock.sessions.some(item => item.id === id) && !window.__opsMock.evidence.some(item => item.sessionId === id) && window.__opsMock.events.find(item => item.id === "evt-existing").sessionId === "" && window.__opsMock.calls.some(call => call.method === "session.delete" && call.params.id === id))(' + JSON.stringify(deletedSessionId) + ')'));

    await click('[data-page="sessions"] [data-action="ops-session-new"]');
    await setValue('.modal [data-role="ops-session-target"]', '192.0.2.99');
    await click('.modal [data-action="ops-session-create"]');
    record('仅填写目标时自动生成会话标题', await evaluate('window.__opsMock.sessions.some(item => item.target === "192.0.2.99" && item.title === "排障：192.0.2.99")'));
    await evaluate('(async () => { document.querySelector(\'[data-action="ops-session-diagnose"]\').click(); await new Promise(r => setTimeout(r, 80)); return !!document.querySelector(\'[data-action="ops-session-diagnose-cancel"]\'); })()').then(ok => record('诊断运行中显示取消入口', ok));
    await click('[data-action="ops-session-diagnose-cancel"]');
    await pause(1100);
    record('取消诊断回传取消状态并保留记录', await evaluate('window.__opsMock.calls.some(call => call.method === "session.diagnose.cancel" && call.params.sessionId === window.IPOP.state.opsActiveSessionId) && document.querySelector("#ops-session-diagnosis").textContent.includes("已取消")'));
    await hash('#/events');
    await setValue('[data-role="ops-event-filter"]', 'all');
    await evaluate('window.__opsMock.events.find(item => item.id === "evt-existing").target = ""');
    await click('[data-action="ops-event-refresh"]');
    await setValue('[data-role="ops-event-filter"]', 'all');
    const beforeEventSession = await evaluate('window.__opsMock.sessions.length');
    await click('[data-action="ops-event-create-session"][data-id="evt-existing"]');
    record('无目标事件打开待确认弹窗且不静默创建会话', await evaluate('window.__opsMock.sessions.length === ' + beforeEventSession + ' && !!document.querySelector(".modal") && document.querySelector(\'.modal [data-role="ops-session-target"]\').value === ""'));
    record('事件来源地址与网卡正确预填到排障会话', await evaluate('document.querySelector(\'.modal [data-role="ops-session-source-ip"]\').value === "192.0.2.20" && document.querySelector(\'.modal [data-role="ops-session-adapter-id"]\').value === "adapter-b"'));
    await setValue('.modal [data-role="ops-session-target"]', '192.0.2.1');
    await click('.modal [data-action="ops-session-create"]');
    record('事件确认目标后创建会话并附加证据', await evaluate('(() => { const event = window.__opsMock.events.find(item => item.id === "evt-existing"); const item = window.__opsMock.evidence.find(entry => entry.ref === event.id); return !!event.sessionId && item && item.sessionId === event.sessionId && item.kind === "event"; })()'));
    record('事件建会话后直达目标工作台', await evaluate('location.hash === "#/sessions" && window.IPOP.state.opsActiveSessionId === window.__opsMock.events.find(item => item.id === "evt-existing").sessionId'));

    await evaluate("window.__opsMock.hold('session.get', input => input.id === 'ses-a')");
    await click('[data-action="ops-session-open"][data-id="ses-a"]');
    await click('[data-action="ops-session-open"][data-id="ses-b"]');
    await evaluate("window.__opsMock.release('session.get', { ok: true, data: { id: 'ses-a', title: '会话 A', notes: '过期 A 备注', evidence: [] } })");
    await pause(180);
    record('快速切换会话时旧请求不能抢回活动会话或备注', await evaluate('window.IPOP.state.opsActiveSessionId === "ses-b" && window.IPOP.state.opsNotes === "B 备注"'));
    record('切换会话恢复各自 TCPing 端口', await evaluate('window.IPOP.state.opsDiagnosis.sessionId === "ses-b" && window.IPOP.state.opsDiagnosis.port === "8443" && document.querySelector(\'[data-role="ops-diagnosis-port"]\').value === "8443"'));

    await hash('#/events');
    await evaluate("window.__opsMock.hold('session.list')");
    await click('[data-action="ops-event-refresh"]');
    await hash('#/sessions');
    await click('[data-action="ops-session-open"][data-id="ses-a"]');
    await evaluate("window.__opsMock.release('session.list', { ok: true, data: [window.__opsMock.sessions.find(item => item.id === 'ses-existing')] })");
    await pause(180);
    record('列表刷新不能覆盖等待期间的最新用户选择', await evaluate('window.IPOP.state.opsActiveSessionId === "ses-a" && window.IPOP.state.opsNotes === "A 备注" && document.querySelector("#ops-session-detail .ops-target-hero").textContent.includes("192.0.2.10") && document.querySelector(\'[data-role="ops-session-row"][data-id="ses-a"]\').classList.contains("selected")'));

    await hash('#/lanim');
    const singleFailure = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      const input = document.querySelector('[data-lanim-input]');
      input.value = '待发送'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendMessage');
      document.querySelector('[data-action="lanim-send-message"]').click();
      const pending = input.value;
      input.value = '待发送 + 新输入'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.release('lanim.sendMessage', { ok: false, error: 'offline' });
      await new Promise(resolve => setTimeout(resolve, 180));
      const current = document.querySelector('[data-lanim-input]');
      return { pending, value: current.value, draft: state.lanimDrafts['peer-a'] };
    })()`);
    record('单聊发送失败保留原稿且不覆盖等待期间的新输入', singleFailure.pending === '待发送' && singleFailure.value === '待发送 + 新输入' && singleFailure.draft === singleFailure.value, JSON.stringify(singleFailure));

    const singleSuccess = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      let input = document.querySelector('[data-lanim-input]');
      input.value = '成功消息'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendMessage');
      document.querySelector('[data-action="lanim-send-message"]').click();
      input.value = '成功消息 + 后续'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.release('lanim.sendMessage', { ok: true, data: { queued: false } });
      await new Promise(resolve => setTimeout(resolve, 220));
      const withSuffix = document.querySelector('[data-lanim-input]').value;
      const suffixDraft = state.lanimDrafts['peer-a'];
      input = document.querySelector('[data-lanim-input]');
      input.value = '仅成功'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendMessage');
      document.querySelector('[data-action="lanim-send-message"]').click();
      mock.release('lanim.sendMessage', { ok: true, data: { queued: false } });
      await new Promise(resolve => setTimeout(resolve, 220));
      return { withSuffix, suffixDraft, empty: document.querySelector('[data-lanim-input]').value,
        cleared: !Object.prototype.hasOwnProperty.call(state.lanimDrafts, 'peer-a') };
    })()`);
    record('单聊成功后只清理已发送内容并保留追加草稿', singleSuccess.withSuffix === ' + 后续' && singleSuccess.suffixDraft === ' + 后续' && singleSuccess.empty === '' && singleSuccess.cleared, JSON.stringify(singleSuccess));

    await click('[data-action="lanim-select-group"][data-group-id="grp-a"]');
    const groupFailure = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      const input = document.querySelector('[data-lanim-input]');
      input.value = '群待发送'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendGroupMessage');
      document.querySelector('[data-action="lanim-send-group-message"]').click();
      const pending = input.value;
      input.value = '群待发送 + 新输入'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.release('lanim.sendGroupMessage', { ok: false, error: 'offline' });
      await new Promise(resolve => setTimeout(resolve, 180));
      const current = document.querySelector('[data-lanim-input]');
      return { pending, value: current.value, draft: state.lanimDrafts['group:grp-a'] };
    })()`);
    record('群聊发送失败保留原稿且不覆盖等待期间的新输入', groupFailure.pending === '群待发送' && groupFailure.value === '群待发送 + 新输入' && groupFailure.draft === groupFailure.value, JSON.stringify(groupFailure));

    const groupSuccess = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      let input = document.querySelector('[data-lanim-input]');
      input.value = '群成功消息'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendGroupMessage');
      document.querySelector('[data-action="lanim-send-group-message"]').click();
      input.value = '群成功消息 + 后续'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.release('lanim.sendGroupMessage', { ok: true, data: { pending: 0 } });
      await new Promise(resolve => setTimeout(resolve, 220));
      const withSuffix = document.querySelector('[data-lanim-input]').value;
      const suffixDraft = state.lanimDrafts['group:grp-a'];
      input = document.querySelector('[data-lanim-input]');
      input.value = '群仅成功'; input.dispatchEvent(new Event('input', { bubbles: true }));
      mock.hold('lanim.sendGroupMessage');
      document.querySelector('[data-action="lanim-send-group-message"]').click();
      mock.release('lanim.sendGroupMessage', { ok: true, data: { pending: 0 } });
      await new Promise(resolve => setTimeout(resolve, 220));
      return { withSuffix, suffixDraft, empty: document.querySelector('[data-lanim-input]').value,
        cleared: !Object.prototype.hasOwnProperty.call(state.lanimDrafts, 'group:grp-a') };
    })()`);
    record('群聊成功后只清理已发送内容并保留追加草稿', groupSuccess.withSuffix === ' + 后续' && groupSuccess.suffixDraft === ' + 后续' && groupSuccess.empty === '' && groupSuccess.cleared, JSON.stringify(groupSuccess));

    await click('[data-action="lanim-select-contact"][data-ip="peer-a"]');
    await click('[data-action="lanim-open-avatar"][data-ip="peer-a"]');
    const avatarRace = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      mock.hold('lanim.setContactAvatar');
      document.querySelector('[data-action="lanim-avatar-preset"][data-preset="2"]').click();
      document.querySelector('[data-action="lanim-avatar-preset"][data-preset="3"]').click();
      await new Promise(resolve => setTimeout(resolve, 180));
      mock.release('lanim.setContactAvatar', { ok: false, error: 'stale failure' });
      await new Promise(resolve => setTimeout(resolve, 280));
      return { local: state.lanim.contacts.find(item => item.fingerprint === 'peer-a').avatar,
        server: mock.lanim.contacts.find(item => item.fingerprint === 'peer-a').avatar };
    })()`);
    record('旧头像请求失败不能回滚较新的成功头像', avatarRace.local === 'preset:3' && avatarRace.server === 'preset:3', JSON.stringify(avatarRace));

    const avatarLatestFailure = await evaluate(`(async () => {
      const mock = window.__opsMock, state = window.IPOP.state;
      mock.lanim.contacts.find(item => item.fingerprint === 'peer-a').avatar = 'preset:4';
      mock.hold('lanim.setContactAvatar');
      document.querySelector('[data-action="lanim-avatar-preset"][data-preset="2"]').click();
      mock.release('lanim.setContactAvatar', { ok: false, error: 'save failed' });
      await new Promise(resolve => setTimeout(resolve, 320));
      return state.lanim.contacts.find(item => item.fingerprint === 'peer-a').avatar;
    })()`);
    record('最新头像请求失败刷新服务端状态而非恢复旧值', avatarLatestFailure === 'preset:4', avatarLatestFailure);

    record('页面无未捕获脚本异常', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    kill();
    log.end();
  }
  console.log('\nOPS_UI_RESULTS total=' + results.length + ' failed=' + failures);
  process.exit(failures ? 1 : 0);
})().catch(error => {
  console.error('OPS_UI_CRASHED ' + (error && (error.stack || error.message)));
  process.exit(1);
});
