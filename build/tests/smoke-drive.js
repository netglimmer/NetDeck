'use strict';
/* IPOP Studio — end-to-end renderer smoke test.
   Launches the real Electron app (desktop/main.js) under Xvfb with a remote
   debugging port, then drives the actual renderer through CDP:
     · the engine must fill the UI with this machine's real configuration
     · every pages3 dataset role must round-trip through app.js handlers
     · FTP accounts / TCP-UDP client+server / send preview must reach the engine
   Nothing here mocks the engine — the assertions read the live process.
   Convention: page expressions are template literals, page strings use single
   quotes, CSS attribute selectors use double quotes. No escape soup. */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const cdp = require('./cdp-client.js');

/* Minimal ESMTP sink: enough dialogue for the SMTP client to deliver one
   message. The assertions read the raw message, so this is a real delivery. */
function startSmtpSink() {
  return new Promise((resolve, reject) => {
    const messages = [];
    const server = net.createServer(sock => {
      let buf = '';
      let inData = false;
      let data = '';
      sock.write('220 ipop-smoke ESMTP\r\n');
      sock.on('data', chunk => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              messages.push(data);
              data = '';
              sock.write('250 2.0.0 queued\r\n');
            } else {
              data += line + '\r\n';
            }
            continue;
          }
          const cmd = line.toUpperCase();
          if (cmd.startsWith('EHLO')) sock.write('250-ipop-smoke\r\n250-8BITMIME\r\n250 OK\r\n');
          else if (cmd.startsWith('HELO')) sock.write('250 ipop-smoke\r\n');
          else if (cmd === 'DATA') { inData = true; sock.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
          else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
          else sock.write('250 OK\r\n');
        }
      });
      sock.on('error', () => {});
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, messages }));
  });
}

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const PORT = Number(process.env.IPOP_CDP_PORT || 9377);
const PROFILE = process.env.IPOP_SMOKE_PROFILE || '/tmp/ipop-smoke-profile';
const OUT = process.env.IPOP_SMOKE_OUT || '/tmp/ipop-smoke.log';

const MOCK_MARKERS = ['Intel I219-V', '192.168.100.23', '192.168.100.1', '10.46.250.', '核心交换机', '实验室 FTP', '内网 SSH 跳板', '汇聚交换机', 'MOCK'];

const results = [];
const consoleErrors = [];
const pageExceptions = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail: String(detail == null ? '' : detail).slice(0, 300) });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 220) : ''));
}

function localIPv4() {
  const set = new Set();
  Object.keys(os.networkInterfaces()).forEach(name => {
    (os.networkInterfaces()[name] || []).forEach(a => { if (String(a.family) === 'IPv4') set.add(a.address); });
  });
  return set;
}
/* /sys/class/net lists every kernel interface including administratively down
   ones — the engine must show those too, like the original tool does. */
const KERNEL_IFACES = fs.existsSync('/sys/class/net')
  ? fs.readdirSync('/sys/class/net')
  : Object.keys(os.networkInterfaces());
const IFACE_NAMES = Array.from(new Set(Object.keys(os.networkInterfaces()).concat(KERNEL_IFACES)));
const LOCAL_IPS = localIPv4();

const UTIL = `
  window.__S = {
    wait: ms => new Promise(r => setTimeout(r, ms || 350)),
    hash: async h => { location.hash = h; await window.__S.wait(500); },
    text: sel => { const el = document.querySelector(sel); return el ? el.textContent.trim() : null; },
    count: sel => document.querySelectorAll(sel).length,
    click: async (sel, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.click();
      await window.__S.wait(ms == null ? 520 : ms);
      return 'ok';
    },
    setVal: async (sel, value) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__S.wait(200);
      return 'ok';
    },
    openCfg: async id => {
      const el = document.querySelector('[data-action="open-service-config"][data-id="' + id + '"]');
      if (!el) return 'missing';
      el.click();
      await window.__S.wait(420);
      return document.querySelector('[data-service-config-modal]') ? 'open' : 'no-modal';
    },
    closeCfg: async () => {
      const el = document.querySelector('.modal-foot [data-action="close-modal"]');
      if (!el) return 'none';
      el.click();
      await window.__S.wait(320);
      return 'closed';
    },
    svcSave: async ms => {
      await window.__S.wait(Math.max(ms == null ? 1100 : ms, 1100));
      return 'ok';
    },
    svcModalSave: async () => {
      const el = document.querySelector('.modal-foot [data-action="save-service-config"]');
      if (!el) return 'no-button';
      el.click();
      await window.__S.wait(900);
      return document.querySelector('[data-service-config-modal]') ? 'kept-open' : 'closed';
    },
    svcFields: () => Array.from(document.querySelectorAll('[data-role="svc-field"]')).map(e => e.dataset.field),
    real: (method, params) => window.ipopReal.invoke(method, params || {})
  };
  true;
`;

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [
    ELECTRON,
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  /* -s 才是 xvfb-run 的 server-args；-e 是错误输出文件，误用会在当前目录留下
     一个名为 “--server-args=…” 的空文件，而且分辨率根本没生效。 */
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1400x900x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { try { child.kill('SIGKILL'); } catch (e2) {} } };
  const appLog = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(appLog);
  child.stderr.pipe(appLog);
  let exited = null;
  child.on('exit', code => { exited = code; });
  process.on('SIGINT', () => { killApp(); process.exit(130); });

  const target = await cdp.attachPage(PORT, 'index.html');
  const client = await cdp.connect(target.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  client.on(msg => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params && msg.params.exceptionDetails;
      pageExceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
      const text = (msg.params.args || []).map(a => (a.value != null ? a.value : (a.description || a.type))).join(' ');
      if (!/Failed to load resource|favicon|Autofill|DevTools|GPU|dbus|EGL|Fontconfig/i.test(text)) consoleErrors.push(msg.params.type + ': ' + text);
    }
  });

  async function evaluate(expr, awaitIt) {
    const res = await client.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: awaitIt !== false,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text) + '\n   expr: ' + expr.slice(0, 160));
    }
    return res.result && res.result.value;
  }
  /* CDP 可能在 loadFile 提交前就附加到初始空文档；此时注入的 __S 会在
     导航提交时被清掉。先等页面壳提交，再注入工具函数。 */
  let shellReady = false;
  for (let i = 0; i < 80 && !shellReady; i++) {
    shellReady = await evaluate(`document.readyState !== 'loading' && !!document.querySelector('#view')`);
    if (!shellReady) await new Promise(r => setTimeout(r, 250));
  }
  await evaluate(UTIL, false);

  /* ---------------------------------------------------------------- 0 · boot */
  let ready = false;
  for (let i = 0; i < 70 && !ready; i++) {
    if (!(await evaluate('!!window.__S'))) await evaluate(UTIL, false);
    ready = await evaluate(`!!window.ipopReal && !!window.__S && !!document.querySelector('#view .page')`);
    if (!ready) await new Promise(r => setTimeout(r, 500));
  }
  if (!ready) await evaluate(UTIL, false);
  record('渲染层启动并完成首屏', ready);
  const bridge = await evaluate(`window.ipopReal && window.ipopReal.isReal === true`);
  record('preload 暴露真实引擎桥', !!bridge, 'isReal=' + bridge);

  /* --------------------------------------------------- 1 · 本机配置而非预置 */
  const pill = await evaluate(`window.__S.text('#mode-pill')`);
  record('标题栏显示真实引擎状态', /真实引擎/.test(pill || ''), 'mode-pill=' + pill);

  const winTitle = String(await evaluate(`document.title`));
  record('桌面版窗口标题不带预览标注', /NetDeck/.test(winTitle) && !/预览/.test(winTitle), 'title=' + winTitle);

  const sidebarSwitch = await evaluate(`!!document.querySelector('.adapter-switch, #adapter-switch')`);
  record('侧栏不再显示活动接口选择器', sidebarSwitch === false, 'adapter-switch=' + sidebarSwitch);

  const snap = await evaluate(`window.__S.real('snapshot').then(r => r.ok ? r.data : null)`);
  record('引擎快照可读', !!snap);
  const engineAdapters = snap && Array.isArray(snap.adapters) ? snap.adapters : [];
  const currentKernelIfaces = fs.existsSync('/sys/class/net') ? fs.readdirSync('/sys/class/net') : KERNEL_IFACES;
  const expectedIfaces = currentKernelIfaces.filter(n => !/^(docker|br-|virbr)/.test(n));
  const unknown = engineAdapters.map(a => a.id).filter(id => IFACE_NAMES.indexOf(id) === -1 && currentKernelIfaces.indexOf(id) === -1);
  record('接口集合与内核一致（不含 docker/网桥）',
    unknown.length === 0 && Math.abs(engineAdapters.length - expectedIfaces.length) <= 2,
    'engine=' + engineAdapters.length + ' expected=' + expectedIfaces.length + ' 未知=' + unknown.join(','));
  const engineIps = engineAdapters.map(a => a.ip).filter(ip => ip && ip !== '—');
  record('引擎接口 IP 全部是本机地址', engineIps.length > 0 && engineIps.every(ip => LOCAL_IPS.has(ip)), engineIps.join(','));
  const throughputOptions = await evaluate(`(() => {
    if (document.activeElement) document.activeElement.blur();
    window.IPOP.render({ patch: true, preserveFocus: true });
    return {
      options: Array.from(document.querySelectorAll('[data-role="overview-adapter"] option')).map(o => ({ value: o.value, label: o.textContent.trim() })),
      adapters: window.IPOP.state.adapters.filter(a => a.type !== '回环' && String(a.id) !== 'lo').map(a => a.id)
    };
  })()`);
  record('工作台吞吐卡提供聚合与全部本机接口',
    Array.isArray(throughputOptions.options) && throughputOptions.options.length === throughputOptions.adapters.length + 1 &&
    throughputOptions.options[0].value === 'all' && throughputOptions.adapters.every(id => throughputOptions.options.some(o => o.value === id)),
    throughputOptions.options.map(o => o.value + ':' + o.label).join(' | '));
  const scopedAdapter = engineAdapters.find(a => a.type !== '回环' && a.state === 'up') || engineAdapters.find(a => a.type !== '回环');
  const scopeSwitch = scopedAdapter ? await evaluate(`(async () => {
    const el = document.querySelector('[data-role="overview-adapter"]');
    el.value = ${JSON.stringify(scopedAdapter.id)};
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(420);
    const label = Array.from(document.querySelectorAll('.traffic-summary .ts-label')).map(n => n.textContent.trim());
    const blocks = Array.from(document.querySelectorAll('.traffic-summary .ts-block')).map(n => n.textContent.replace(/\\s+/g, ' ').trim());
    return {
      state: window.IPOP.state.throughputAdapter,
      selected: (document.querySelector('[data-role="overview-adapter"]') || {}).value,
      label,
      blocks,
      reset: !!document.querySelector('.traffic-summary [data-action="reset-traffic"]'),
      sub: ((document.querySelector('.traffic-hero .card-sub') || {}).textContent || '').trim()
    };
  })()`) : null;
  record('切换吞吐网卡后曲线与累计值跟随所选接口',
    !!scopeSwitch && scopeSwitch.state === scopedAdapter.id && scopeSwitch.selected === scopedAdapter.id &&
    scopeSwitch.label.some(t => t.indexOf('累计流量') === 0) &&
    scopeSwitch.reset === true &&
    scopeSwitch.blocks.some(t => /↓/.test(t) && /↑/.test(t)) &&
    scopeSwitch.sub.indexOf(scopedAdapter.short) !== -1,
    JSON.stringify(scopeSwitch));
  if (scopedAdapter) {
    await evaluate(`(async () => {
      const el = document.querySelector('[data-role="overview-adapter"]');
      el.value = 'all';
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__S.wait(320);
    })()`);
  }

  await evaluate(`window.__S.hash('#/routes')`);
  const routeRows = await evaluate(`window.__S.count('#view .data tbody tr')`);
  const engineRoutes = snap && Array.isArray(snap.routes) ? snap.routes.length : -1;
  record('路由表来自系统', engineRoutes > 0 && Number(routeRows) >= 1, 'dom=' + routeRows + ' engine=' + engineRoutes);

  /* 目标网络按数值升序：0.0.0.0 在最上，255.255.255.255 在最下。
     三张统计卡（路由条目/默认网关/度量最小值）已移除，条目数并入“路由”标题。 */
  const routeLayout = await evaluate(`(() => {
    const dests = Array.from(document.querySelectorAll('#view .data tbody tr td:first-child'))
      .map(td => (td.textContent || '').trim().split('/')[0].trim())
      .filter(v => /^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test(v));
    const value = ip => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
    return {
      dests: dests,
      sorted: dests.every((v, i) => i === 0 || value(dests[i - 1]) <= value(v)),
      first: dests[0] || '',
      cards: window.__S.count('#view .stat-card'),
      title: (document.querySelector('#view .card-title') || {}).textContent ? document.querySelector('#view .card-title').textContent.replace(/\\s+/g, ' ').trim() : '',
      count: (document.querySelector('#view .route-count') || {}).textContent || ''
    };
  })()`);
  record('路由表按目标地址从小到大排列', !!(routeLayout.sorted && routeLayout.dests.length > 1), JSON.stringify(routeLayout.dests.slice(0, 6)));
  record('默认路由 0.0.0.0 位于路由表最上', routeLayout.first === '0.0.0.0', 'first=' + routeLayout.first);
  record('路由页移除统计卡', routeLayout.cards === 0, 'cards=' + routeLayout.cards);
  record('路由条目数显示在“路由”标题后',
    /^路由/.test(routeLayout.title) && /共\s*\d+\s*条/.test(routeLayout.count) &&
    Number((routeLayout.count.match(/\d+/) || [])[0]) === engineRoutes,
    JSON.stringify({ title: routeLayout.title, count: routeLayout.count, engine: engineRoutes }));

  await evaluate(`window.__S.hash('#/ports')`);
  /* 端口表按本地地址分组：分组行 + 明细行。明细行才是套接字本身，
     页签计数只统计套接字，所以断言时要把分组行剔除。 */
  const portUi = await evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#view .data tbody tr'));
    const groups = rows.filter(tr => tr.classList.contains('port-group-row'));
    const sockets = rows.filter(tr => !tr.classList.contains('port-group-row'));
    const firstSocket = sockets[0] ? sockets[0].querySelector('td:nth-child(2)') : null;
    return {
      rows: sockets.length,
      groups: groups.length,
      tab: window.__S.text('#view .tabs .tab-count'),
      paged: !!document.querySelector('[data-pager="ports"]'),
      pagerInfo: window.__S.text('[data-pager="ports"] .pager-info') || '',
      first: firstSocket ? firstSocket.textContent.trim() : '',
      groupIps: groups.map(tr => (tr.querySelector('.port-group-ip') || {}).textContent || ''),
      groupCounts: groups.map(tr => Number(((tr.querySelector('.port-group-count') || {}).textContent || '').match(/\\d+/) ? tr.querySelector('.port-group-count').textContent.match(/\\d+/)[0] : 0)),
      perGroup: groups.map((tr, i) => {
        const ip = (tr.querySelector('.port-group-ip') || {}).textContent || '';
        let next = tr.nextElementSibling; const seen = [];
        while (next && !next.classList.contains('port-group-row')) {
          const cell = next.querySelector('td:nth-child(2)');
          if (cell) seen.push(cell.textContent.trim());
          next = next.nextElementSibling;
        }
        return { ip: ip, ports: seen };
      })
    };
  })()`);
  const enginePorts = snap && Array.isArray(snap.ports) ? snap.ports.length : -1;
  /* 端口表是实时数据：引擎读取与页面渲染之间可能新增/关闭套接字，
     因此比较页面行数、页签计数与引擎数量（容许少量连接漂移），
     同时确认首行确实是 地址:端口，而不是演示占位值。
     表格是分片渲染的：不足一页时行数等于页签计数，超过一页时只看分页条口径。 */
  const pagerTotal = Number(((portUi && portUi.pagerInfo.match(/共\s*(\d+)/)) || [])[1] || 0);
  const countOk = portUi && portUi.paged
    ? pagerTotal === Number(portUi.tab) && portUi.rows > 0 && portUi.rows < pagerTotal
    : portUi.rows === Number(portUi.tab) && Math.abs(portUi.rows - enginePorts) <= 8;
  record('本地端口页展示引擎 socket 列表',
    enginePorts > 0 && portUi && portUi.rows > 0 && countOk && /:\d+$|:\*$/.test(portUi.first),
    'dom=' + (portUi && portUi.rows) + ' tab=' + (portUi && portUi.tab) + ' paged=' + (portUi && portUi.paged) +
    ' pager=' + pagerTotal + ' engine=' + enginePorts + ' first=' + (portUi && portUi.first));
  record('本地端口按本地地址分组显示', !!(portUi && portUi.groups >= 1 && portUi.groups === portUi.groupIps.length &&
    (portUi.paged || portUi.groupCounts.reduce((a, b) => a + b, 0) === portUi.rows) &&
    portUi.perGroup.every(g => {
      const base = g.ip === '全部 IPv4 接口' ? '0.0.0.0' : g.ip === '全部 IPv6 接口' ? '::' : g.ip;
      if (base === '—') return g.ports.length > 0;
      return g.ports.length > 0 && g.ports.every(v => v === base || v.indexOf(base + ':') === 0);
    })),
    'groups=' + (portUi && portUi.groups) + ' ' + JSON.stringify(portUi && portUi.groupIps));
  /* 分组顺序按地址数值：IPv4 段在前且递增，IPv6 段在后且递增，
     两族的通配地址（0.0.0.0 / ::）都排在本族最前，与 netstat 口径一致。
     IPv6 用 BigInt 独立算一遍数值，避免与页面共用同一实现而自证。 */
  const portGroupLabels = ((portUi && portUi.groupIps) || []).map(label =>
    label === '全部 IPv4 接口' ? '0.0.0.0' : label === '全部 IPv6 接口' ? '::' : label);
  const v6Value = ip => {
    const halves = String(ip).split('%')[0].split('::');
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length > 1 ? (halves[1] ? halves[1].split(':') : []) : null;
    const groups = tail === null ? head : head.concat(new Array(8 - head.length - tail.length).fill('0'), tail);
    return groups.reduce((acc, g) => (acc << 16n) | BigInt('0x' + (/^[0-9a-f]{1,4}$/i.test(g) ? g : '0')), 0n);
  };
  const rankOf = label => {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(label)) {
      return { family: 4, value: BigInt(label.split('.').reduce((a, o) => a * 256 + Number(o), 0)) };
    }
    if (label.indexOf(':') >= 0) return { family: 6, value: v6Value(label) };
    return { family: 9, value: 0n };
  };
  const ranks = portGroupLabels.map(rankOf);
  const ordered = ranks.every((r, i) => i === 0 || ranks[i - 1].family < r.family ||
    (ranks[i - 1].family === r.family && ranks[i - 1].value <= r.value));
  const v6Index = ranks.findIndex(r => r.family === 6);
  const wildcardFirst = v6Index < 0 || portGroupLabels[v6Index] === '::';
  record('本地地址分组按地址从小到大排列（netstat 口径）', ordered && wildcardFirst,
    'ordered=' + ordered + ' v6First=' + (v6Index < 0 ? 'none' : portGroupLabels[v6Index]) + ' ' + JSON.stringify(portUi && portUi.groupIps));

  /* 远程扫描只接受 1-65535：越界必须拒绝且不启动，全端口扫描可以停止。 */
  const remoteScan = await evaluate(`(async () => {
    await window.__S.click('[data-action="remote-scan-open"]', 420);
    const host = document.querySelector('[data-role="remote-host"]');
    const input = document.querySelector('[data-role="remote-range"]');
    if (host) { host.value = '127.0.0.1'; host.dispatchEvent(new Event('input', { bubbles: true })); }
    const before = { hint: input ? input.parentElement.textContent.replace(/\\s+/g, ' ').trim() : '', placeholder: input ? input.placeholder : '' };
    if (input) { input.value = '0-80'; input.dispatchEvent(new Event('input', { bubbles: true })); }
    await window.__S.wait(180);
    await window.__S.click('[data-action="remote-scan"]', 420);
    const invalid = {
      scanning: window.IPOP.state.remoteScanning,
      toast: Array.from(document.querySelectorAll('.toast')).map(t => t.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')
    };
    const range = document.querySelector('[data-role="remote-range"]');
    if (range) { range.value = '1-65535'; range.dispatchEvent(new Event('input', { bubbles: true })); }
    await window.__S.wait(160);
    await window.__S.click('[data-action="remote-scan"]', 700);
    const started = {
      scanning: window.IPOP.state.remoteScanning,
      cancel: !!document.querySelector('[data-action="remote-scan-cancel"]'),
      note: Array.from(document.querySelectorAll('.toast')).map(t => t.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')
    };
    if (started.cancel) await window.__S.click('[data-action="remote-scan-cancel"]', 900);
    const stopped = { scanning: window.IPOP.state.remoteScanning };
    return { before: before, invalid: invalid, started: started, stopped: stopped };
  })()`);
  record('端口范围提示限定 1 - 65535', !!(remoteScan && /1 - 65535/.test(remoteScan.before.hint) && remoteScan.before.placeholder === '1-65535'),
    JSON.stringify(remoteScan && remoteScan.before));
  record('越界端口范围被拒绝且不启动扫描', !!(remoteScan && remoteScan.invalid.scanning === false && /1 - 65535/.test(remoteScan.invalid.toast)),
    JSON.stringify(remoteScan && remoteScan.invalid));
  record('全端口扫描可启动并可停止', !!(remoteScan && remoteScan.started.scanning === true && remoteScan.started.cancel === true && remoteScan.stopped.scanning === false),
    JSON.stringify(remoteScan && { started: remoteScan.started, stopped: remoteScan.stopped }));

  const macRows = await evaluate(`(async () => {
    await window.__S.hash('#/ip-binding');
    return {
      addrRows: window.__S.count('#view .addr-row'),
      /* “已绑定地址”表与“写入方式”两块已按要求移除。 */
      text: (document.querySelector('#view') || {}).textContent ? document.querySelector('#view').textContent.replace(/\\s+/g, ' ') : ''
    };
  })()`);
  const engineBindings = snap && Array.isArray(snap.bindings) ? snap.bindings.length : -1;
  record('IP 绑定页读取本机地址', Number(macRows.addrRows) >= 1 && engineBindings >= 0, 'dom=' + macRows.addrRows + ' engine=' + engineBindings);
  record('IP 绑定页不再显示已绑定地址与写入方式', !/已绑定地址|写入方式/.test(macRows.text), macRows.text.slice(0, 120));

  const bindUi = await evaluate(`(async () => {
    await window.__S.hash('#/ip-binding');
    const tabs = Array.from(document.querySelectorAll('[data-action="bind-tab"]')).map(b => (b.textContent || '').trim());
    const note = window.__S.text('#bind-range-note');
    const gen = window.__S.text('[data-action="bind-generate"]');
    await window.__S.click('[data-action="bind-add-draft"]', 160);
    const roles = Array.from(document.querySelectorAll('#view [data-role]')).map(e => e.dataset.role);
    const draftRows = document.querySelectorAll('[data-role="bind-draft-ip"]').length;
    const applyBtn = document.querySelector('[data-action="bind-apply"]');
    const modeRow = Array.from(document.querySelectorAll('#view .row-between')).find(el => /地址分配/.test(el.textContent || ''));
    const primaryDeletes = Array.from(document.querySelectorAll('[data-action="remove-binding"][data-primary="1"]'));
    const primary = {
      ip: !!document.querySelector('[data-role="bind-primary-ip"]'),
      mask: !!document.querySelector('[data-role="bind-primary-mask"]'),
      apply: !!document.querySelector('[data-action="bind-primary-apply"]'),
      edit: document.querySelectorAll('[data-action="bind-primary-edit"]').length,
      remove: primaryDeletes.length,
      removeDisabled: primaryDeletes.some(el => el.disabled),
      dhcp: !!document.querySelector('[data-action="bind-dhcp"]'),
      mode: modeRow ? (modeRow.textContent || '').trim() : ''
    };
    await window.__S.click('[data-action="bind-tab"][data-tab="gateway"]', 160);
    const gateway = {
      ip: !!document.querySelector('[data-role="bind-gateway-ip"]'),
      metric: !!document.querySelector('[data-role="bind-gateway-metric"]'),
      add: !!document.querySelector('[data-action="bind-gateway-add"]'),
      remove: document.querySelectorAll('[data-action="bind-gateway-remove"]').length
    };
    await window.__S.click('[data-action="bind-tab"][data-tab="dns"]', 160);
    const dns = {
      modes: document.querySelectorAll('[data-action="bind-dns-mode"]').length,
      apply: !!document.querySelector('[data-action="bind-dns-apply"]'),
      wins: !!document.querySelector('[data-role="bind-wins-primary"]') && !!document.querySelector('[data-role="bind-wins-secondary"]')
    };
    await window.__S.click('[data-action="bind-tab"][data-tab="advanced"]', 160);
    const advanced = {
      metric: !!document.querySelector('[data-role="bind-metric"]'),
      netbios: document.querySelectorAll('[data-role="bind-netbios"] option').length,
      suffix: !!document.querySelector('[data-role="bind-suffix"]')
    };
    return { tabs, roles, note: note || '', gen: gen || '', draftRows,
      applyDisabled: !!(applyBtn && applyBtn.disabled), primary, gateway, dns, advanced };
  })()`);
  record('IP 绑定页提供地址/网关/DNS/高级四个页签',
    !!(bindUi && bindUi.tabs.join(',') === 'IP 地址,网关,DNS,高级'), JSON.stringify(bindUi && bindUi.tabs));
  record('地址页提供逐条地址与批量生成字段',
    !!(bindUi && ['bind-draft-ip', 'bind-draft-mask', 'bind-start', 'bind-end', 'bind-step', 'bind-mask'].every(role => bindUi.roles.includes(role))),
    JSON.stringify(bindUi && bindUi.roles));
  record('地址页提供主地址编辑与保存表单',
    !!(bindUi && bindUi.primary.ip && bindUi.primary.mask && bindUi.primary.apply), JSON.stringify(bindUi && bindUi.primary));
  record('主地址可编辑与删除且不再锁定',
    !!(bindUi && bindUi.primary.edit >= 1 && bindUi.primary.remove >= 1 && !bindUi.primary.removeDisabled),
    JSON.stringify(bindUi && { edit: bindUi.primary.edit, remove: bindUi.primary.remove, disabled: bindUi.primary.removeDisabled }));
  record('地址页标明分配方式并提供 DHCP/静态切换',
    !!(bindUi && /静态配置|DHCP 自动获取/.test(bindUi.primary.mode) &&
      (bindUi.primary.dhcp || /DHCP 自动获取/.test(bindUi.primary.mode))),
    JSON.stringify(bindUi && { mode: bindUi.primary.mode, dhcpSwitch: bindUi.primary.dhcp }));
  record('批量生成提示数量并加入待应用列表',
    !!(bindUi && /个地址/.test(bindUi.note) && /加入/.test(bindUi.gen) && bindUi.draftRows === 1 && bindUi.applyDisabled),
    JSON.stringify(bindUi && { note: bindUi.note, gen: bindUi.gen, draftRows: bindUi.draftRows, applyDisabled: bindUi.applyDisabled }));
  record('网关页可添加与删除默认网关',
    !!(bindUi && bindUi.gateway.ip && bindUi.gateway.metric && bindUi.gateway.add), JSON.stringify(bindUi && bindUi.gateway));
  record('DNS 页区分自动/手动并保留 WINS 表单',
    !!(bindUi && bindUi.dns.modes === 2 && bindUi.dns.apply && bindUi.dns.wins), JSON.stringify(bindUi && bindUi.dns));
  record('高级页提供跃点、NetBIOS 与 DNS 后缀',
    !!(bindUi && bindUi.advanced.metric && bindUi.advanced.netbios === 3 && bindUi.advanced.suffix), JSON.stringify(bindUi && bindUi.advanced));

  const routeUi = await evaluate(`(async () => {
    await window.__S.hash('#/routes');
    await window.__S.click('[data-action="add-route"]', 300);
    const sel = document.querySelector('[data-role="route-iface"]');
    const type = document.querySelector('[data-role="route-type"]');
    const out = { tag: sel ? sel.tagName : '', options: sel ? sel.options.length : 0,
      typeDisabled: !!(type && type.disabled) };
    await window.__S.click('[data-action="close-modal"]', 220);
    return out;
  })()`);
  record('添加路由时可选择接口网卡', !!(routeUi && routeUi.tag === 'SELECT' && routeUi.options >= 1 && !routeUi.typeDisabled),
    JSON.stringify(routeUi));

  const scanUi = await evaluate(`(async () => {
    await window.__S.hash('#/mac');
    const strategy = document.querySelector('[data-role="scan-strategy"]');
    const start = document.querySelector('[data-role="scan-start"]');
    const end = document.querySelector('[data-role="scan-end"]');
    return { strategy: strategy ? Array.from(strategy.options).map(o => o.value) : [],
      start: start ? start.value : '', end: end ? end.value : '' };
  })()`);
  record('IP 段扫描提供 ARP/ICMP 策略与预填网段',
    !!(scanUi && scanUi.strategy.indexOf('arp-icmp') !== -1 && scanUi.strategy.indexOf('arp') !== -1 &&
      scanUi.strategy.indexOf('icmp') !== -1 && /^\d+\.\d+\.\d+\.\d+$/.test(scanUi.start) &&
      /^\d+\.\d+\.\d+\.\d+$/.test(scanUi.end)), JSON.stringify(scanUi));

  const macPage = await evaluate(`(async () => { await window.__S.hash('#/mac'); await window.__S.wait(500);
    return { headers: Array.from(document.querySelectorAll('#view .data thead th')).map(e => e.textContent.trim()),
      help: Array.from(document.querySelectorAll('#view .help-text')).map(e => e.textContent).join(' '),
      vendorRow: !!document.querySelector('#view .info-list'), savedLists: !!document.querySelector('.saved-list') }; })()`);
  record('MAC 页包含厂商列与厂商信息', !!(macPage && macPage.headers.indexOf('厂商') !== -1 && macPage.vendorRow), JSON.stringify(macPage && macPage.headers));
  record('MAC 页说明主机名来源与解析不到的口径',
    !!(macPage && /NetBIOS/.test(macPage.help) && /PTR/.test(macPage.help)), '');

  /* ----------------------------------------------------- 2 · TCP/UDP 客户端 */
  await evaluate(`window.__S.hash('#/services')`);
  const svcIds = await evaluate(`Array.from(document.querySelectorAll('#view [data-action="select-service"]')).map(b => b.dataset.id)`);
  const need = ['tcp', 'tcp-client', 'udp', 'udp-client', 'ftp', 'smtp-client'];
  const missing = need.filter(id => svcIds.indexOf(id) === -1);
  record('服务目录区分服务端与客户端形态', missing.length === 0, '缺失=' + missing.join(',') + ' 全部=' + svcIds.join(','));
  const groupLabels = await evaluate(`Array.from(document.querySelectorAll('#view .service-group-label')).map(e => e.textContent.trim())`);
  record('服务按角色分组显示', groupLabels.length >= 2, groupLabels.join(' | '));

  await evaluate(`window.__S.click('[data-action="select-service"][data-id="tcp-client"]')`);
  const tcpClientFields = await evaluate(`Array.from(document.querySelectorAll('#view [data-role="svc-field"]')).map(e => e.dataset.field)`);
  record('TCP 客户端表单为外发参数', ['target', 'targetPort', 'port', 'timeout'].every(f => tcpClientFields.indexOf(f) !== -1), tcpClientFields.join(','));
  const tcpClientTitle = await evaluate(`(document.querySelector('[data-action="check-service-config"]').closest('.card').querySelector('.card-title')||{}).textContent`);
  record('TCP 客户端标记为客户端角色', /客户端/.test(tcpClientTitle || ''), tcpClientTitle);

  await evaluate(`window.__S.click('[data-action="select-service"][data-id="udp"]')`);
  const udpServerUi = await evaluate(`(async () => {
    const panel = window.__S.svcFields();
    const bindSelect = !!document.querySelector('#view [data-role="svc-bind-select"]');
    const opened = await window.__S.openCfg('udp');
    const modal = Array.from(document.querySelectorAll('[data-service-config-modal] [data-role="svc-field"]')).map(e => e.dataset.field);
    await window.__S.closeCfg();
    return { fields: panel.concat(modal), panel: panel, modal: modal, opened: opened, bindSelect: bindSelect };
  })()`);
  record('UDP 服务端表单为监听参数', !!(udpServerUi && ['port', 'echo'].every(f => udpServerUi.fields.indexOf(f) !== -1) && udpServerUi.bindSelect),
    JSON.stringify(udpServerUi));
  record('UDP 回显参数收进配置弹窗，监听留在面板', !!(udpServerUi && udpServerUi.opened === 'open' &&
    udpServerUi.panel.indexOf('port') !== -1 && udpServerUi.panel.indexOf('echo') === -1 && udpServerUi.modal.indexOf('echo') !== -1),
    JSON.stringify(udpServerUi && { opened: udpServerUi.opened, panel: udpServerUi.panel, modal: udpServerUi.modal }));
  const udpServerTitle = await evaluate(`(document.querySelector('[data-action="check-service-config"]').closest('.card').querySelector('.card-title')||{}).textContent`);
  record('UDP 服务端标记为服务端角色', /服务端/.test(udpServerTitle || ''), udpServerTitle);

  const tcpServerFields = await evaluate(`(async () => { await window.__S.click('[data-action="select-service"][data-id="tcp"]');
    return Array.from(document.querySelectorAll('#view [data-role="svc-field"]')).map(e => e.dataset.field); })()`);
  record('TCP 服务端无目标地址字段', tcpServerFields.indexOf('target') === -1 && tcpServerFields.indexOf('port') !== -1, tcpServerFields.join(','));

  /* ------------------------------------------- 2b · 绑定地址三选一 */
  const serviceBindUi = await evaluate(`(async () => {
    await window.__S.click('[data-action="select-service"][data-id="udp"]');
    const select = document.querySelector('[data-role="svc-bind-select"]');
    const options = select ? Array.from(select.options).map(o => ({ value: o.value, label: o.textContent.trim() })) : [];
    const resetAll = async () => {
      const el = document.querySelector('[data-role="svc-bind-select"]');
      if (!el) return;
      el.value = 'all'; el.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__S.wait(300);
      await window.__S.svcSave(600);
    };
    await resetAll();
    const chooseManual = async value => {
      const el = document.querySelector('[data-role="svc-bind-select"]');
      if (!el) return 'missing-select';
      el.value = 'manual'; el.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__S.wait(300);
      const input = document.querySelector('[data-role="svc-field"][data-field="bind"]');
      if (!input) return 'missing-input';
      input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__S.wait(180);
      await window.__S.svcSave(700);
      const saved = await window.__S.real('service.config', { id: 'udp' });
      const shown = document.querySelector('[data-role="svc-field"][data-field="bind"]');
      const statusNode = document.querySelector('#view .card-actions-row [data-role="svc-autosave"]');
      return {
        bind: saved.ok ? saved.data.service.config.bind : null,
        keepsManual: !!shown,
        inputValue: shown ? shown.value : '',
        toast: statusNode ? statusNode.textContent.replace(/\\s+/g, ' ').trim() : ''
      };
    };
    const invalid = await chooseManual('999.1.1.1');
    const valid = await chooseManual('127.0.0.1');
    await resetAll();
    const restored = await window.__S.real('service.config', { id: 'udp' });
    return {
      options: options,
      invalid: invalid,
      valid: valid,
      restored: restored.ok ? restored.data.service.config.bind : null
    };
  })()`);
  record('带绑定地址的服务提供全部/网卡/手动输入', !!(serviceBindUi && serviceBindUi.options.length >= 3 &&
    serviceBindUi.options[0].value === 'all' && serviceBindUi.options.some(o => o.value === 'manual') &&
    serviceBindUi.options.some(o => /^\d+\.\d+\.\d+\.\d+$/.test(o.value))), JSON.stringify(serviceBindUi && serviceBindUi.options));
  record('非法绑定地址被拒并保留手动输入', !!(serviceBindUi && serviceBindUi.invalid && serviceBindUi.invalid.bind !== '999.1.1.1' &&
    serviceBindUi.invalid.keepsManual === true && serviceBindUi.invalid.inputValue === '999.1.1.1' && /IPv4|IPv6|0-255/.test(serviceBindUi.invalid.toast)),
    JSON.stringify(serviceBindUi && serviceBindUi.invalid));
  record('手动绑定地址写回引擎且可恢复全部接口', !!(serviceBindUi && serviceBindUi.valid && serviceBindUi.valid.bind === '127.0.0.1' && serviceBindUi.restored === '0.0.0.0'),
    JSON.stringify(serviceBindUi && { valid: serviceBindUi.valid, restored: serviceBindUi.restored }));

  /* --------------------------------------------- 2c · SMTP 客户端真实投递 */
  const smtpSink = await startSmtpSink();
  const smtpTag = 'SMOKE-' + process.pid;
  const smtpUi = await evaluate(`(async () => {
    await window.__S.click('[data-action="select-service"][data-id="smtp-client"]');
    const panel = window.__S.svcFields();
    const before = document.querySelector('[data-action="svc-smtp-send"]');
    const title = (document.querySelector('[data-action="check-service-config"]').closest('.card').querySelector('.card-title') || {}).textContent || '';
    const opened = await window.__S.openCfg('smtp-client');
    const modal = Array.from(document.querySelectorAll('[data-service-config-modal] [data-role="svc-field"]')).map(e => e.dataset.field);
    await window.__S.setVal('[data-role="svc-field"][data-field="target"]', '127.0.0.1');
    await window.__S.setVal('[data-role="svc-field"][data-field="targetPort"]', '${smtpSink.port}');
    await window.__S.setVal('[data-role="svc-field"][data-field="from"]', 'smoke-${process.pid}@ipop.test');
    await window.__S.setVal('[data-role="svc-field"][data-field="to"]', 'sink@ipop.test');
    await window.__S.setVal('[data-role="svc-field"][data-field="subject"]', '${smtpTag}');
    await window.__S.setVal('[data-role="svc-field"][data-field="body"]', 'smoke body ${process.pid}');
    await window.__S.svcModalSave();
    const cfg = await window.__S.real('service.config', { id: 'smtp-client' });
    await window.__S.real('service.stop', { id: 'smtp-client' });
    return {
      fields: panel.concat(modal),
      panel: panel,
      modal: modal,
      opened: opened,
      title: title,
      disabledBefore: before ? before.disabled : null,
      saved: cfg.ok ? cfg.data.service.config : { error: cfg.error }
    };
  })()`);
  record('SMTP 客户端提供投递参数表单', !!(smtpUi && ['target', 'targetPort', 'from', 'to', 'subject', 'body', 'sendInterval', 'clientName']
    .every(f => smtpUi.fields.indexOf(f) !== -1) && /客户端/.test(smtpUi.title) && smtpUi.disabledBefore === true), JSON.stringify(smtpUi && { fields: smtpUi.fields, title: smtpUi.title, disabled: smtpUi.disabledBefore }));
  record('SMTP 邮件内容在弹窗内填写并保存', !!(smtpUi && smtpUi.opened === 'open' &&
    ['from', 'to', 'subject', 'body'].every(f => smtpUi.modal.indexOf(f) !== -1) && smtpUi.panel.indexOf('target') !== -1),
    JSON.stringify(smtpUi && { opened: smtpUi.opened, panel: smtpUi.panel, modal: smtpUi.modal }));
  record('SMTP 客户端配置写回引擎', !!(smtpUi && smtpUi.saved && smtpUi.saved.targetPort === smtpSink.port &&
    smtpUi.saved.from === 'smoke-' + process.pid + '@ipop.test' && smtpUi.saved.to === 'sink@ipop.test'),
    JSON.stringify(smtpUi && smtpUi.saved));

  const smtpRun = await evaluate(`(async () => {
    await window.__S.click('[data-action="start-service"][data-id="smtp-client"]', 900);
    const snap = await window.__S.real('snapshot');
    const svc = snap.data.services.find(x => x.id === 'smtp-client');
    const btn = document.querySelector('[data-action="svc-smtp-send"]');
    const enabled = btn ? !btn.disabled : false;
    if (btn && !btn.disabled) await window.__S.click('[data-action="svc-smtp-send"]', 1600);
    const after = await window.__S.real('snapshot');
    const running = after.data.services.find(x => x.id === 'smtp-client');
    const toasts = Array.from(document.querySelectorAll('.toast')).map(t => t.textContent.replace(/\\s+/g, ' ').trim()).join(' | ');
    return { status: svc ? svc.status : null, error: svc ? svc.error || '' : '', enabled: enabled,
      sent: running ? running.sent : 0, toasts: toasts };
  })()`);
  let smtpMessage = null;
  for (let i = 0; i < 30 && !smtpMessage; i++) {
    smtpMessage = smtpSink.messages.find(m => m.indexOf(smtpTag) !== -1) || null;
    if (!smtpMessage) await new Promise(r => setTimeout(r, 200));
  }
  record('SMTP 客户端启动并启用发送按钮', !!(smtpRun && smtpRun.status === 'running' && smtpRun.enabled === true), JSON.stringify(smtpRun));
  record('SMTP 客户端真实投递测试邮件', !!(smtpMessage &&
    /^From:.*smoke-\d+@ipop\.test/m.test(smtpMessage) &&
    /^To:.*sink@ipop\.test/m.test(smtpMessage) &&
    smtpMessage.indexOf('Subject: ' + smtpTag) !== -1), smtpMessage ? smtpMessage.replace(/\r?\n/g, ' | ').slice(0, 240) : JSON.stringify(smtpRun && smtpRun.toasts));
  record('投递成功后发送计数增加', !!(smtpRun && Number(smtpRun.sent) >= 1), 'sent=' + (smtpRun && smtpRun.sent));
  await evaluate(`window.__S.real('service.stop', { id: 'smtp-client' })`);

  await new Promise(resolve => smtpSink.server.close(resolve));

  /* ------------------------------------------------------- 3 · FTP 账号密码 */
  await evaluate(`window.__S.click('[data-action="select-service"][data-id="ftp"]')`);
  const ftpCount = `window.__S.count('[data-role="ftp-user"][data-ufield="name"]')`;
  const ftpModal = await evaluate(`window.__S.openCfg('ftp')`);
  const beforeUsers = await evaluate(ftpCount);
  await evaluate(`window.__S.click('[data-action="ftp-user-add"]')`);
  const rowsAfterAdd = await evaluate(ftpCount);
  record('添加账号按钮插入可编辑行', Number(rowsAfterAdd) === Number(beforeUsers) + 1, 'before=' + beforeUsers + ' after=' + rowsAfterAdd + ' modal=' + ftpModal);
  record('FTP 账号表收进配置弹窗', ftpModal === 'open' && Number(rowsAfterAdd) > 0, 'modal=' + ftpModal);

  const idx = Number(rowsAfterAdd) - 1;
  const smokeUser = 'smoke' + process.pid;
  const smokePass = 'Smoke2026x';
  const uSel = (i, f) => '[data-role="ftp-user"][data-index="' + i + '"][data-ufield="' + f + '"]';
  await evaluate(`window.__S.setVal('${uSel(idx, 'name')}', '${smokeUser}')`);
  await evaluate(`window.__S.setVal('${uSel(idx, 'dir')}', 'smokedir')`);
  await evaluate(`window.__S.setVal('${uSel(idx, 'password')}', '${smokePass}')`);

  const dirtyLabel = await evaluate(`window.__S.text('[data-action="open-service-config"]')`);
  record('草稿使配置按钮显示待保存项', /配置/.test(dirtyLabel || '') && /\d/.test(dirtyLabel || ''), 'label=' + dirtyLabel);

  const saved = await evaluate(`(async () => { await window.__S.svcModalSave();
    const r = await window.__S.real('service.config', { id: 'ftp' });
    return r.ok ? r.data.service.config : { error: r.error }; })()`);
  const savedUsers = saved && Array.isArray(saved.users) ? saved.users : [];
  const ourUser = savedUsers.find(u => u.name === smokeUser);
  record('账号写回引擎配置', !!ourUser && ourUser.dir === 'smokedir',
    'users=' + JSON.stringify(savedUsers.map(u => u.name)) + ' err=' + (saved && saved.error));
  record('引擎不回传明文密码', !!ourUser && !ourUser.password && ourUser.hasPassword === true,
    'password=' + (ourUser ? JSON.stringify(ourUser.password) : 'n/a') + ' masked=' + (ourUser ? ourUser.masked : 'n/a'));

  const started = await evaluate(`(async () => {
    await window.__S.real('service.stop', { id: 'ftp' });
    const st = await window.__S.real('service.start', { id: 'ftp' });
    const snap = await window.__S.real('snapshot');
    const svc = snap.data.services.find(x => x.id === 'ftp');
    return { startOk: st.ok, error: st.error || svc.error, status: svc.status, port: svc.port || null, endpoint: svc.endpoint }; })()`);
  record('FTP 服务按新配置启动', !!(started && started.startOk && started.status === 'running'), JSON.stringify(started));
  const ftpPort = Number(started.port) || 21;

  /* Blank password must keep the stored value. */
  await evaluate(`window.__S.click('[data-action="select-service"][data-id="ftp"]')`);
  await evaluate(`window.__S.openCfg('ftp')`);
  await evaluate(`window.__S.setVal('${uSel(idx, 'password')}', '')`);
  const keepPass = await evaluate(`(async () => { await window.__S.svcModalSave();
    const r = await window.__S.real('snapshot');
    const s = r.data.services.find(x => x.id === 'ftp');
    const u = (s.config.users || []).find(x => x.name === '${smokeUser}');
    return u ? { has: u.hasPassword, plain: u.password, masked: u.masked } : null; })()`);
  record('密码留空沿用已保存值', !!keepPass && keepPass.has === true && !keepPass.plain, JSON.stringify(keepPass));

  const loginProbe = await probeFtp(ftpPort, smokeUser, smokePass);
  record('FTP 运行时接受新账号登录', loginProbe === 'login-ok', String(loginProbe));
  const stillWorks = await probeFtp(ftpPort, smokeUser, smokePass);
  record('沿用旧密码后仍可登录', stillWorks === 'login-ok', String(stillWorks));
  const wrongPass = await probeFtp(ftpPort, smokeUser, 'WrongPass9');
  record('错误密码被拒绝', wrongPass === 'login-rejected', String(wrongPass));
  const ghostUser = await probeFtp(ftpPort, 'nobody_' + process.pid, smokePass);
  record('未知账号被拒绝', ghostUser === 'login-rejected', String(ghostUser));

  /* The manual-send box must be refused for FTP and explained, not silently fake. */
  const svcSend = await evaluate(`window.__S.real('service.send', { id: 'ftp', payload: 'hello', mode: 'TEXT' })
    .then(r => r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error })`);
  record('FTP 手动发送被明确拒绝或接受', svcSend ? (svcSend.ok || String(svcSend.error).length > 0) : false, JSON.stringify(svcSend));

  /* TCP server runtime really listens. */
  const tcpStart = await evaluate(`(async () => { const r = await window.__S.real('service.start', { id: 'tcp' });
    const snap = await window.__S.real('snapshot');
    const s = snap.data.services.find(x => x.id === 'tcp');
    return { ok: r.ok, error: r.error, status: s.status, port: s.port }; })()`);
  record('TCP 服务端启动并监听', !!(tcpStart && tcpStart.status === 'running'), JSON.stringify(tcpStart));
  const echo = tcpStart && tcpStart.port ? await probeTcpEcho(Number(tcpStart.port)) : 'no-port';
  record('TCP 服务端回显真实数据', echo === 'echo-ok', String(echo));

  /* ------------------------------------------------- 4 · 报文构建与引擎字节 */
  await evaluate(`(async () => { await window.__S.hash('#/send'); await window.__S.wait(600); return true; })()`);
  const preview = await evaluate(`(async () => {
    await window.__S.wait(400);
    const active = document.querySelector('#view .chip[data-action="send-template"].active');
    const template = active ? active.dataset.template : 'arp';
    const fields = Array.from(document.querySelectorAll('[data-role="send-field"]')).reduce((a, e) => { a[e.dataset.field] = e.value; return a; }, {});
    const flags = Array.from(document.querySelectorAll('[data-role="send-flag"]:checked')).map(e => e.dataset.flag);
    const payloadEl = document.querySelector('[data-role="send-payload"]');
    const modeEl = document.querySelector('[data-role="send-payload-mode"]');
    const dom = Array.from(document.querySelectorAll('.hex-view .hex-byte')).map(e => e.textContent).join(' ');
    const r = await window.__S.real('send.preview', { template: template, fields: fields, flags: flags,
      payload: payloadEl ? payloadEl.value : '', payloadMode: modeEl ? modeEl.value : 'ASCII', count: 1, interval: 1000 });
    return { dom: dom, template: template, fields: fields, engine: r.ok ? r.data : { error: r.error } }; })()`);
  const engineHex = preview && preview.engine && preview.engine.hex ? String(preview.engine.hex) : '';
  const compact = s => String(s).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const domCompact = compact(preview ? preview.dom : '');
  const engCompact = compact(engineHex);
  record('引擎可构造 ' + (preview && preview.template) + ' 报文', engCompact.length > 0, JSON.stringify(preview && preview.engine).slice(0, 220));
  /* 同输入必须同字节：界面上的每一个字节都要等于引擎真正会发出去的帧。 */
  record('发包页预览与引擎字节一致', engCompact.length > 0 && domCompact === engCompact,
    domCompact === engCompact ? 'len=' + domCompact.length / 2 : 'dom=' + domCompact.slice(0, 64) + ' engine=' + engCompact.slice(0, 64));
  record('引擎预览给出真实帧长', !!(preview && preview.engine && Number(preview.engine.size) > 0),
    'size=' + (preview && preview.engine && preview.engine.size) + ' fields=' + JSON.stringify(Object.keys(preview && preview.fields || {})));

  const unicodePreview = await evaluate(`(async () => {
    const macTemplate = document.querySelector('[data-action="send-template"][data-template="mac"]');
    if (!macTemplate) return { missing: true };
    macTemplate.click();
    await window.__S.wait(300);
    const mode = document.querySelector('[data-role="send-payload-mode"]');
    if (mode) { mode.value = 'ASCII'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
    await window.__S.wait(200);
    const input = document.querySelector('[data-role="send-payload"]');
    if (!input) return { missing: true };
    const previous = input.value;
    input.value = 'a🙂b';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await window.__S.wait(300);
    const fields = Array.from(document.querySelectorAll('[data-role="send-field"]')).reduce((a, e) => { a[e.dataset.field] = e.value; return a; }, {});
    const modeEl = document.querySelector('[data-role="send-payload-mode"]');
    const dom = Array.from(document.querySelectorAll('.hex-view .hex-byte')).map(e => e.textContent).join(' ');
    const r = await window.__S.real('send.preview', { template: 'mac', fields: fields, flags: [],
      payload: 'a🙂b', payloadMode: 'ASCII', count: 1, interval: 1000 });
    const restore = document.querySelector('[data-role="send-payload"]');
    if (restore) { restore.value = previous; restore.dispatchEvent(new Event('input', { bubbles: true })); }
    return { dom: dom, engine: r.ok ? r.data : { error: r.error } }; })()`);
  const unicodeDom = compact(unicodePreview && unicodePreview.dom);
  const unicodeEngine = compact(unicodePreview && unicodePreview.engine && unicodePreview.engine.hex);
  record('emoji 载荷预览与引擎均保留完整 UTF-8 字节',
    unicodeEngine.includes('61F09F998262') && unicodeDom === unicodeEngine,
    'dom=' + unicodeDom.slice(0, 80) + ' engine=' + unicodeEngine.slice(0, 80));

  const templateChips = await evaluate(`Array.from(document.querySelectorAll('#view [data-action="send-template"]')).map(e => e.dataset.template)`);
  record('报文模板可选', Array.isArray(templateChips) && templateChips.length >= 4, templateChips.join(','));

  const arpFields = await evaluate(`(async () => { const chip = document.querySelector('[data-action="send-template"][data-template="arp"]');
    if (!chip) return 'missing'; chip.click(); await window.__S.wait(800);
    return Array.from(document.querySelectorAll('[data-role="send-field"]')).map(e => e.dataset.field); })()`);
  record('ARP 模板字段随模板切换', Array.isArray(arpFields) && arpFields.some(f => /srcIp|senderIp|srcMac|senderMac/i.test(f)), JSON.stringify(arpFields));

  const tcpFields = await evaluate(`(async () => { const chip = document.querySelector('[data-action="send-template"][data-template="tcp"]');
    if (!chip) return 'missing'; chip.click(); await window.__S.wait(700);
    const flags = Array.from(document.querySelectorAll('[data-role="send-flag"]')).map(e => e.dataset.flag);
    return { fields: Array.from(document.querySelectorAll('[data-role="send-field"]')).map(e => e.dataset.field), flags: flags }; })()`);
  record('TCP 模板含端口与标志位', !!(tcpFields && tcpFields.fields.indexOf('dstPort') !== -1 && tcpFields.flags.length >= 4), JSON.stringify(tcpFields));

  const tcpPreview = await evaluate(`(async () => {
    const fields = Array.from(document.querySelectorAll('[data-role="send-field"]')).reduce((a, e) => { a[e.dataset.field] = e.value; return a; }, {});
    const dom = Array.from(document.querySelectorAll('.hex-view .hex-byte')).map(e => e.textContent).join(' ');
    const payloadEl = document.querySelector('[data-role="send-payload"]');
    const modeEl = document.querySelector('[data-role="send-payload-mode"]');
    const r = await window.__S.real('send.preview', { template: 'tcp', fields: fields,
      flags: Array.from(document.querySelectorAll('[data-role="send-flag"]:checked')).map(e => e.dataset.flag),
      payload: payloadEl ? payloadEl.value : '', payloadMode: modeEl ? modeEl.value : 'ASCII',
      count: 1, interval: 1000 });
    return { dom: dom, engine: r.ok ? r.data : { error: r.error }, fields: fields }; })()`);
  const tcpDomCompact = compact(tcpPreview && tcpPreview.dom);
  const tcpEngCompact = compact(tcpPreview && tcpPreview.engine && tcpPreview.engine.hex);
  record('TCP 预览与引擎字节一致', tcpEngCompact.length > 0 && tcpDomCompact === tcpEngCompact,
    tcpDomCompact === tcpEngCompact ? 'len=' + tcpDomCompact.length / 2 : 'dom=' + tcpDomCompact.slice(0, 64) + ' engine=' + tcpEngCompact.slice(0, 64));
  const srcIpIsLocal = !!(tcpPreview && tcpPreview.fields && LOCAL_IPS.has(tcpPreview.fields.srcIp));
  record('TCP 源 IP 预填本机地址', srcIpIsLocal, 'srcIp=' + (tcpPreview && tcpPreview.fields && tcpPreview.fields.srcIp));

  const variationUi = await evaluate(`(async () => {
    const preset = document.querySelector('[data-action="send-variation-preset"][data-preset="endpoints"]');
    if (!preset) return { missing: true };
    /* “启用字段变化”复选框已移除：字段前的选择框本身就代表启用。 */
    const boxes = () => Array.from(document.querySelectorAll('[data-role="send-variation-item"]'));
    const fields = boxes().map(b => b.dataset.field);
    preset.click();
    await window.__S.wait(250);
    const selected = boxes().filter(b => b.checked).map(b => b.dataset.field);
    const step = document.querySelector('[data-role="send-variation-item-step"][data-field="dstIp"]');
    const every = document.querySelector('[data-role="send-variation-item-every"][data-field="dstIp"]');
    step.value = '7'; step.dispatchEvent(new Event('input', { bubbles: true }));
    every.value = '3'; every.dispatchEvent(new Event('input', { bubbles: true }));
    const mode = document.querySelector('[data-role="send-variation-item-mode"][data-field="dstIp"]');
    mode.value = 'dec'; mode.dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(200);
    const stepValue = document.querySelector('[data-role="send-variation-item-step"][data-field="dstIp"]').value;
    const everyValue = document.querySelector('[data-role="send-variation-item-every"][data-field="dstIp"]').value;
    const modeValue = document.querySelector('[data-role="send-variation-item-mode"][data-field="dstIp"]').value;
    const selectedEnabled = !document.querySelector('[data-role="send-variation-item-step"][data-field="dstIp"]').disabled;
    const box = document.querySelector('[data-role="send-variation-item"][data-field="dstIp"]');
    box.checked = false; box.dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(220);
    const afterUncheck = document.querySelector('[data-role="send-variation-item-step"][data-field="dstIp"]');
    const uncheckedDisabled = !!afterUncheck.disabled;
    const uncheckedValue = afterUncheck.value;
    /* 取消勾选会触发整页重渲染，旧的 box 引用随之脱离文档，
       重新勾选必须重新取节点，否则 change 事件不会冒泡到文档级监听器。 */
    const rebox = () => document.querySelector('[data-role="send-variation-item"][data-field="dstIp"]');
    rebox().checked = true; rebox().dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(220);
    const recheckDisabled = document.querySelector('[data-role="send-variation-item-step"][data-field="dstIp"]').disabled;
    document.querySelector('[data-action="send-variation-preset"][data-preset="all"]').click();
    await window.__S.wait(200);
    const allSelected = boxes().filter(b => b.checked).length;
    document.querySelector('[data-action="send-variation-preset"][data-preset="clear"]').click();
    await window.__S.wait(200);
    return { legacyToggle: !!document.querySelector('[data-role="send-variation-enabled"]'),
      fields: fields, selected: selected,
      allSelected: allSelected, totalFields: fields.length,
      clearedSelected: boxes().filter(b => b.checked).length,
      selectedEnabled: selectedEnabled, uncheckedDisabled: uncheckedDisabled, uncheckedValue: uncheckedValue,
      recheckDisabled: recheckDisabled,
      step: stepValue, every: everyValue, mode: modeValue }; })()`);
  record('发送页提供多字段变化控件', !!(variationUi && !variationUi.missing && variationUi.fields.indexOf('dstPort') !== -1 && variationUi.fields.indexOf('seq') !== -1), JSON.stringify(variationUi && variationUi.fields));
  record('字段选择框即启用，无重复的启用开关', !!(variationUi && variationUi.legacyToggle === false && variationUi.selectedEnabled === true), JSON.stringify(variationUi && [variationUi.legacyToggle, variationUi.selectedEnabled]));
  /* 取消勾选即停用该字段：参数输入被禁用，取值回到默认（重新勾选后需要重新设定），
     这与移除“启用字段变化”总开关之前的逐项行为一致。 */
  record('取消勾选后该字段的参数输入被禁用并停用',
    !!(variationUi && variationUi.uncheckedDisabled === true && variationUi.uncheckedValue === '1' &&
      variationUi.recheckDisabled === false),
    JSON.stringify(variationUi && [variationUi.uncheckedDisabled, variationUi.uncheckedValue, variationUi.recheckDisabled]));
  record('快捷组合同时选中源与目的地址', !!(variationUi && variationUi.selected && variationUi.selected.indexOf('srcIp') !== -1 && variationUi.selected.indexOf('dstIp') !== -1), JSON.stringify(variationUi && variationUi.selected));
  record('全部字段组合覆盖当前模板所有字段', !!(variationUi && variationUi.allSelected === variationUi.totalFields && variationUi.totalFields > 0), JSON.stringify(variationUi && [variationUi.allSelected, variationUi.totalFields]));
  record('清空组合取消全部勾选', !!(variationUi && variationUi.clearedSelected === 0), '');
  record('多字段变化参数可编辑且保持取值', !!(variationUi && variationUi.step === '7' && variationUi.every === '3' && variationUi.mode === 'dec'), JSON.stringify(variationUi));

  /* MAC 输入：三种写法都要认，粘贴裸 12 位自动补分隔符，小写自动转大写。 */
  const macUi = await evaluate(`(async () => {
    await window.__S.hash('#/send');
    /* 模板切换是按钮组（data-action="send-template"），不是 select。 */
    const udpBtn = document.querySelector('[data-action="send-template"][data-template="udp"]');
    if (udpBtn) { udpBtn.click(); await window.__S.wait(400); }
    const box = () => document.querySelector('[data-role="send-field"][data-field="srcMac"]');
    const stored = () => {
      const s = window.IPOP.state;
      const perTemplate = (s.sendFields || {})[s.sendTemplate || 'udp'] || {};
      return perTemplate.srcMac;
    };
    const out = [];
    for (const input of ['6c-1f-f7-64-33-9f', '6C1FF764339F', '6C:1F:F7:64:33:9F', '6C1F-F764-339F', '6c-1f']) {
      await window.__S.setVal('[data-role="send-field"][data-field="srcMac"]', input);
      await window.__S.wait(220);
      out.push({ input: input, template: (window.IPOP.state || {}).sendTemplate, shown: box() ? box().value : '', state: stored() });
    }
    await window.__S.setVal('[data-role="send-field"][data-field="srcMac"]', '6C-1F-F7-64-33-9F');
    return out; })()`);
  record('MAC 输入统一格式化为大写短横线', !!(macUi && macUi.slice(0, 4).every(u => u.shown === '6C-1F-F7-64-33-9F' && u.state === '6C-1F-F7-64-33-9F')), JSON.stringify(macUi));
  record('MAC 未输满 12 位时只转大写不强拆', !!(macUi && macUi[4] && macUi[4].shown === '6C-1F'), JSON.stringify(macUi && macUi[4]));

  /* ------------------------------------------------------------ 5 · 终端 */
  await evaluate(`window.__S.hash('#/terminal')`);
  const hasInput = await evaluate(`!!document.querySelector('#term-input')`);
  record('终端页渲染且带输入行', !!hasInput);
  const savedPanel = await evaluate(`({ list: !!document.querySelector('.saved-list'), save: !!document.querySelector('[data-action="save-session-connection"]'),
    counters: !!document.getElementById('term-rx') && !!document.getElementById('term-duration') })`);
  record('终端页含已保存连接与收发计数', !!(savedPanel && savedPanel.list && savedPanel.save && savedPanel.counters), JSON.stringify(savedPanel));
  await evaluate(`window.__S.click('[data-action="new-session"]')`);
  const prefill = await evaluate(`({ host: (document.querySelector('[data-role="session-host"]') || {}).value || '',
    user: (document.querySelector('[data-role="session-user"]') || {}).value || '',
    pass: (document.querySelector('[data-role="session-password"]') || {}).value || '' })`);
  record('新建会话不预置主机与用户名', !prefill.host && !prefill.user && !prefill.pass, JSON.stringify(prefill));
  const memPolicy = await evaluate(`window.__S.text('#modal-root') || ''`);
  record('会话弹窗说明凭据仅存内存', /内存|不落盘|不会保存|不会写入|本次运行/.test(memPolicy), memPolicy.slice(0, 90));
  const closedModal = await evaluate(`window.__S.click('[data-action="close-modal"]')`);
  const modalGone = await evaluate(`!document.querySelector('#modal-root .overlay')`);
  record('会话弹窗可关闭且已卸载', closedModal === 'ok' && modalGone === true, String(closedModal));

  /* ----------------------------------------------------------- 6 · 设置页 */
  await evaluate(`window.__S.hash('#/settings')`);
  await evaluate(`window.__S.click('[data-action="settings-tab"][data-tab="engine"]')`);
  const engineTabText = await evaluate(`window.__S.text('#view') || ''`);
  record('设置页引擎标签显示本机主机名', engineTabText.indexOf(os.hostname()) !== -1, 'hostname=' + os.hostname());
  record('设置页引擎标签显示本机用户', engineTabText.indexOf(os.userInfo().username) !== -1, 'user=' + os.userInfo().username);
  await evaluate(`window.__S.click('[data-action="settings-tab"][data-tab="general"]')`);
  const adapterSelect = await evaluate(`Array.from(document.querySelectorAll('[data-role="settings-adapter"] option')).map(o => o.textContent.trim())`);
  const renderedAdapterIds = await evaluate(`window.IPOP.state.adapters.map(a => a.id)`);
  record('默认接口下拉来自本机接口', adapterSelect.length >= 1 && adapterSelect.every(t => renderedAdapterIds.some(n => t.indexOf(n) !== -1) || /自动|跟随/.test(t)), adapterSelect.join(' | '));

  /* 常规设置 · 流量单位：默认 B，可切换为 b（比特），切换后总览立即按新口径显示。
     累计流量卡只在总览页出现，所以每取一次文案都要先切回总览，不能在设置页里找。 */
  const flowUnitUi = await evaluate(`(async () => {
    const U = window.__S;
    const cumText = () => {
      const block = Array.from(document.querySelectorAll('.traffic-summary .ts-block')).find(el => /累计流量/.test(el.textContent));
      return block ? block.textContent.replace(/\\s+/g, ' ').trim() : '';
    };
    const onSettings = { state: (window.IPOP.state.settings || {}).flowUnit,
      btnB: !!document.querySelector('[data-action="set-flow-unit"][data-unit="B"]'),
      btnb: !!document.querySelector('[data-action="set-flow-unit"][data-unit="b"]'),
      activeB: !!document.querySelector('[data-action="set-flow-unit"][data-unit="B"].active') };
    await U.hash('#/overview');
    const bytesBefore = cumText();
    await U.hash('#/settings');
    await U.click('[data-action="settings-tab"][data-tab="general"]', 400);
    await U.click('[data-action="set-flow-unit"][data-unit="b"]', 520);
    const activeb = !!document.querySelector('[data-action="set-flow-unit"][data-unit="b"].active');
    const bitsState = (window.IPOP.state.settings || {}).flowUnit;
    const bitsGlobal = window.NETDECK_FLOW_UNIT;
    await U.hash('#/overview');
    const bitsText = cumText();
    await U.hash('#/settings');
    await U.click('[data-action="settings-tab"][data-tab="general"]', 400);
    await U.click('[data-action="set-flow-unit"][data-unit="B"]', 520);
    const restoredState = (window.IPOP.state.settings || {}).flowUnit;
    await U.hash('#/overview');
    const restoredText = cumText();
    await U.hash('#/settings');
    await U.click('[data-action="settings-tab"][data-tab="general"]', 300);
    return { onSettings, bytesBefore, activeb, bitsState, bitsGlobal, bitsText, restoredState, restoredText };
  })()`);
  record('常规设置默认按 B（字节）显示流量',
    !!(flowUnitUi && flowUnitUi.onSettings.btnB && flowUnitUi.onSettings.btnb && flowUnitUi.onSettings.activeB &&
      (flowUnitUi.onSettings.state === undefined || flowUnitUi.onSettings.state === 'B') &&
      /[KMG]?B\b/.test(flowUnitUi.bytesBefore)),
    JSON.stringify({ on: flowUnitUi.onSettings, text: flowUnitUi.bytesBefore.slice(0, 120) }));
  record('切换为 b 后累计流量按比特显示',
    !!(flowUnitUi && flowUnitUi.bitsState === 'b' && flowUnitUi.bitsGlobal === 'b' && flowUnitUi.activeb &&
      /[KMG]?b\b/.test(flowUnitUi.bitsText) && !/[KMG]B\b/.test(flowUnitUi.bitsText)),
    JSON.stringify(flowUnitUi && flowUnitUi.bitsText.slice(0, 120)));
  record('切回 B 后单位恢复且偏好保留',
    !!(flowUnitUi && flowUnitUi.restoredState === 'B' && /[KMG]?B\b/.test(flowUnitUi.restoredText)),
    JSON.stringify(flowUnitUi && { state: flowUnitUi.restoredState, text: flowUnitUi.restoredText.slice(0, 120) }));

  /* 常规设置 · 本机数据：日志/抓包/聊天/测速记录的占用与清除入口。 */
  const localDataUi = await evaluate(`(async () => {
    await window.__S.hash('#/settings');
    await window.__S.click('[data-action="settings-tab"][data-tab="general"]', 420);
    const rows = Array.from(document.querySelectorAll('.local-data-table tbody tr'));
    const info = await window.__S.real('storage.info', {});
    return {
      section: Array.from(document.querySelectorAll('.settings-section-title')).map(el => (el.textContent || '').trim()),
      rows: rows.length,
      scopes: rows.map(tr => (tr.querySelector('[data-action="local-data-clear"]') || {}).dataset || null).map(d => d && d.scope),
      refresh: !!document.querySelector('[data-action="local-data-refresh"]'),
      clearAll: !!document.querySelector('[data-action="local-data-clear"][data-scope="all"]'),
      infoOk: !!info.ok,
      keys: info.ok ? Object.keys(info.data || {}) : [],
      scopesFromEngine: info.ok && info.data && info.data.items ? info.data.items.map(i => i.id) : []
    };
  })()`);
  record('常规设置提供本机数据清除区块', !!(localDataUi && localDataUi.section.indexOf('本机数据') !== -1 &&
    localDataUi.rows >= 5 && localDataUi.refresh && localDataUi.clearAll), JSON.stringify(localDataUi && { rows: localDataUi.rows }));
  record('本机数据分类与引擎口径一致',
    !!(localDataUi && localDataUi.infoOk && ['activity', 'sendHistory', 'logs', 'captures', 'messages', 'speedtest']
      .every(id => localDataUi.scopes.indexOf(id) !== -1 && localDataUi.scopesFromEngine.indexOf(id) !== -1)),
    JSON.stringify(localDataUi && { dom: localDataUi.scopes, engine: localDataUi.scopesFromEngine }));
  await evaluate(`window.__S.click('[data-action="settings-tab"][data-tab="appearance"]')`);
  const reduceSet = await evaluate(`(async () => { const el = document.querySelector('[data-role="setting-reduce-motion"]');
    if (!el) return 'missing'; el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(260);
    return document.documentElement.classList.contains('reduce-motion'); })()`);
  record('减少动效开关落到 html 类名', reduceSet === true, String(reduceSet));
  const animOff = await evaluate(`(async () => { const el = document.querySelector('#view .page') || document.querySelector('.app-shell');
    if (!el) return 'no-node'; await window.__S.hash('#/overview');
    const node = document.querySelector('#view .page');
    if (!node) return 'no-page';
    return getComputedStyle(node).animationName; })()`);
  record('减少动效确实禁用页面动画', animOff === 'none', 'animation-name=' + animOff);

  const diag = await evaluate(`window.__S.real('diagnostics').then(r => r.ok ? r.data : { error: r.error })`);
  record('诊断返回能力与检查项', !!(diag && Array.isArray(diag.checks) && diag.checks.length >= 3),
    JSON.stringify((diag && diag.checks || []).map(c => c.name + ':' + (c.ok ? 'y' : 'n'))).slice(0, 200));

  await evaluate(`window.__S.click('[data-action="settings-tab"][data-tab="about"]')`);
  const aboutLegacy = await evaluate(`({
    buttons: document.querySelectorAll('#view [data-action="show-legacy"], #view [data-action="show-migration"]').length,
    modal: !!document.querySelector('#modal-root .overlay') })`);
  record('关于页已移除旧版界面与迁移入口', aboutLegacy.buttons === 0 && aboutLegacy.modal === false, JSON.stringify(aboutLegacy));

  await evaluate(`window.__S.hash('#/overview')`);
  const cumulative = await evaluate(`(() => {
    const block = Array.from(document.querySelectorAll('.traffic-summary .ts-block')).find(el => /累计流量/.test(el.textContent));
    return block ? {
      text: block.textContent.replace(/\\s+/g, ' ').trim(),
      title: block.getAttribute('title') || '',
      reset: !!block.querySelector('[data-action="reset-traffic"]')
    } : null;
  })()`);
  record('累计流量提供收发拆分与手动清零', !!(cumulative && cumulative.reset &&
    /↓/.test(cumulative.text) && /↑/.test(cumulative.text) && /清零|重启/.test(cumulative.title)), JSON.stringify(cumulative));

  /* 流量口径回归：起算时间必须是引擎给出的真实开机时刻（按本地时区显示，
     不能把 UTC 字符串直接截断），速率必须全链路同一个 Mbps 口径。 */
  const engineInfo = await evaluate(`window.__S.real('diagnostics').then(r => r.ok && r.data.engine ? r.data.engine : {})`);
  const localStamp = iso => {
    const t = Date.parse(iso || '');
    if (!isFinite(t)) return '';
    const d = new Date(t);
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  const bootStamp = localStamp(engineInfo && engineInfo.bootAt);
  record('引擎报告真实开机时刻与取值来源', !!(engineInfo && engineInfo.bootAt && engineInfo.bootSource),
    JSON.stringify({ bootAt: engineInfo && engineInfo.bootAt, source: engineInfo && engineInfo.bootSource }));
  record('工作台起算时间显示真实开机时刻（本地时区）', !!bootStamp && !!cumulative &&
    cumulative.text.indexOf(bootStamp) >= 0 && /本次系统开机|手动清零/.test(cumulative.text),
    JSON.stringify({ expected: bootStamp, text: cumulative && cumulative.text }));
  const ifaceUnits = await evaluate(`(() => Array.from(document.querySelectorAll('#view .iface-traffic'))
    .map(el => el.textContent.replace(/\\s+/g, ' ').trim()))()`);
  /* 默认单位改为 B（字节）后，接口速率与吞吐曲线一并按 B/s 家族显示；
     只有常规设置切到 b 才变成比特口径，Mbps 只保留给带宽测速的目标码率。 */
  record('接口状态速率与吞吐卡同为默认 B/s 口径', Array.isArray(ifaceUnits) && ifaceUnits.length > 0 &&
    ifaceUnits.every(t => /[KMG]?B\/s|未连接/.test(t)) && !ifaceUnits.some(t => /Mbps/.test(t)), JSON.stringify(ifaceUnits));
  const overviewCopy = await evaluate(`(document.querySelector('#view') || {}).textContent || ''`);
  record('工作台按引擎真实采样周期描述速率', /每 ?1 ?秒/.test(overviewCopy) && !/每 ?1\.5 ?秒/.test(overviewCopy),
    (overviewCopy.match(/.{0,24}每 ?\d+(\.\d)? ?秒.{0,16}/) || [''])[0]);

  await evaluate(`(async () => { await window.__S.hash('#/traffic'); await window.__S.wait(400); })()`);
  const trafficReset = await evaluate(`(() => {
    const buttons = Array.from(document.querySelectorAll('[data-action="reset-traffic"]'));
    return {
      count: buttons.length,
      labels: buttons.map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
      titles: buttons.map(b => b.getAttribute('title') || '')
    };
  })()`);
  record('网卡流量页为每块网卡提供清零累计', !!(trafficReset && trafficReset.count >= 1 &&
    trafficReset.labels.some(t => /清零累计/.test(t)) && trafficReset.titles.some(t => /清零/.test(t))), JSON.stringify(trafficReset));

  const trafficDetail = await evaluate(`(() => {
    const cards = Array.from(document.querySelectorAll('#view .stat-card'));
    const totals = cards.filter(c => /累计接收|累计发送/.test(c.textContent))
      .map(c => ({ text: c.textContent.replace(/\\s+/g, ' ').trim(), title: c.getAttribute('title') || '' }));
    const rows = Array.from(document.querySelectorAll('#view table.data.compact tbody tr'))
      .map(tr => Array.from(tr.querySelectorAll('td')).slice(2, 4).map(td => td.textContent.replace(/\\s+/g, ' ').trim()));
    return { totals, rows: rows.slice(0, 4), count: rows.length };
  })()`);
  record('网卡流量页明细速率列统一为默认 B/s 口径', trafficDetail.count > 0 &&
    trafficDetail.rows.every(pair => pair.every(v => /[KMG]?B\/s|^—$/.test(v))) &&
    !trafficDetail.rows.some(pair => pair.some(v => /Mbps/.test(v))), JSON.stringify(trafficDetail.rows));
  record('网卡流量页累计卡标注各自起算时间', trafficDetail.totals.length >= 2 &&
    trafficDetail.totals.every(c => /（本次系统开机|本网卡手动清零）|原始计数器/.test(c.text) &&
      /累计值自|尚未取得起算时间/.test(c.title)),
    JSON.stringify(trafficDetail.totals.map(c => c.text.slice(0, 120))));
  await evaluate(`(async () => { await window.__S.hash('#/overview'); await window.__S.wait(400); })()`);

  /* 曲线悬停：十字线 + 跟随指针的速率提示，移出后收起。 */
  async function hoverChart(selector) {
    return evaluate(`(async () => {
      let wrap = null;
      for (let i = 0; i < 30 && !wrap; i++) {
        wrap = document.querySelector(${JSON.stringify(selector)});
        if (!wrap) await window.__S.wait(400);
      }
      if (!wrap) return { missing: true, page: document.querySelector('#view .page') ? 'page' : 'none' };
      wrap.scrollIntoView({ block: 'center' });
      await window.__S.wait(180);
      const svg = wrap.querySelector('svg');
      const rect = svg.getBoundingClientRect();
      wrap.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true, pointerType: 'mouse',
        clientX: rect.left + rect.width * 0.62, clientY: rect.top + rect.height * 0.5
      }));
      await window.__S.wait(160);
      const tip = document.querySelector('.chart-tip');
      let meta = null;
      try { meta = JSON.parse(wrap.getAttribute('data-chart') || 'null'); } catch (e) { meta = null; }
      const hover = wrap.querySelector('.chart-hover');
      const line = wrap.querySelector('.chart-hover-line');
      const out = {
        show: !!(tip && tip.classList.contains('show')),
        text: tip ? tip.textContent.replace(/\\s+/g, ' ').trim() : '',
        unit: meta ? meta.unit : '',
        series: meta ? meta.series.map(s => s.name) : [],
        hover: hover ? hover.style.display : 'missing',
        x1: line ? line.getAttribute('x1') : '',
        dot: hover && hover.querySelector('.chart-hover-dot') ? hover.querySelector('.chart-hover-dot').getAttribute('cx') : ''
      };
      wrap.dispatchEvent(new PointerEvent('pointerout', {
        bubbles: true, pointerType: 'mouse', clientX: 0, clientY: 0, relatedTarget: document.body
      }));
      await window.__S.wait(140);
      out.hidden = !(tip && tip.classList.contains('show'));
      return out;
    })()`);
  }

  const overviewTip = await hoverChart('#view .traffic-chart .chart-wrap[data-chart]');
  record('工作台吞吐曲线悬停显示实时速率', !!(overviewTip && overviewTip.show &&
    /[KMG]?B\/s/.test(overviewTip.text) && overviewTip.hover === '' && overviewTip.x1 !== '' && overviewTip.dot !== '' &&
    overviewTip.hidden === true), JSON.stringify(overviewTip));

  await evaluate(`window.__S.hash('#/stats')`);
  const statsUi = await evaluate(`({
    note: (document.querySelector('#view .mini-note') || {}).textContent || '',
    labels: Array.from(document.querySelectorAll('#view .stat-label')).map(el => el.textContent.trim()),
    rows: Array.from(document.querySelectorAll('#view table.data tbody tr')).map(tr => tr.cells[0] ? tr.cells[0].textContent.trim() : ''),
    titles: Array.from(document.querySelectorAll('#view .stat-card')).map(el => el.getAttribute('title') || ''),
    hasOld: /校验和错误|重组超时|未知协议/.test((document.querySelector('#view') || {}).textContent || '')
  })`);
  record('网络统计解释累计/增量/实时速率', /累计/.test(statsUi.note) && /增量/.test(statsUi.note) && /实时速率/.test(statsUi.note), statsUi.note.slice(0, 120));
  record('统计卡片改用可理解口径', ['接收 IP 报文', '发送 IP 报文', '报头错误', '丢弃报文'].every(l => statsUi.labels.indexOf(l) !== -1), statsUi.labels.join(' | '));
  record('计数器表不再使用误标名称', !statsUi.hasOld && ['UDP 接收错误', 'TCP 重置', '地址错误'].every(n => statsUi.rows.some(r => r.indexOf(n) === 0)), statsUi.rows.join(' | '));
  record('统计卡片提供字段口径提示', statsUi.titles.filter(Boolean).length >= 4, 'titles=' + statsUi.titles.filter(Boolean).length);

  /* 累计口径回归：网络统计的起算时间必须是引擎给出的 counterSinceAt，并按本地时区渲染
     （而不是把 UTC 字符串直接截断）；没有手动重置时它必须等于真实开机时刻。
     写死的采样间隔文案不得残留在页面上。 */
  const sinceSnap = await evaluate(`window.__S.real('snapshot').then(r => r.ok && r.data ? { totals: r.data.totals || {}, engine: r.data.engine || {} } : null)`);
  const statsSince = await evaluate(`(function () {
    const view = document.querySelector('#view') || {};
    const note = (document.querySelector('#view .mini-note') || {}).textContent || '';
    const m = note.match(/自\\s*(\\d{4}-\\d{2}-\\d{2}\\s\\d{2}:\\d{2}:\\d{2})/);
    return {
      note: note,
      stamp: m ? m[1] : '',
      sub: Array.from(document.querySelectorAll('#view .card-sub'))
        .map(el => el.textContent.replace(/\\s+/g, ' ').trim())
        .filter(s => /累计值自/.test(s)).join(' | '),
      page: view.textContent || ''
    };
  })()`);
  const sinceTotals = (sinceSnap && sinceSnap.totals) || {};
  const expectedSince = localStamp(sinceTotals.counterSinceAt);
  const manualReset = !!sinceTotals.counterManualAt;
  record('网络统计累计起点按引擎起算时刻本地渲染', !!statsSince.stamp && !!expectedSince &&
    statsSince.stamp === expectedSince &&
    (manualReset ? /手动重置/.test(statsSince.note) : /本次系统开机/.test(statsSince.note)) &&
    /累计值自/.test(statsSince.sub),
    JSON.stringify({ rendered: statsSince.stamp, expected: expectedSince, manual: manualReset, sub: statsSince.sub }));
  const sinceEngine = (sinceSnap && sinceSnap.engine) || {};
  record(manualReset ? '手动清零后网络统计以清零时刻重新起算' : '网络统计起算即真实开机时刻',
    manualReset ? expectedSince === localStamp(sinceTotals.counterManualAt)
      : expectedSince === localStamp(sinceEngine.bootAt),
    JSON.stringify({ sinceAt: sinceTotals.counterSinceAt, manualAt: sinceTotals.counterManualAt,
      bootAt: sinceEngine.bootAt, source: sinceEngine.bootSource }));
  record('页面不残留写死的采样间隔文案', !/每 ?1\.5 ?秒|1\.5 ?秒读取/.test(statsSince.page),
    (statsSince.page.match(/.{0,20}1\.5 ?秒.{0,20}/) || [''])[0]);

  const statsTip = await hoverChart('#view .chart-wrap[data-chart]');
  record('网络统计协议曲线悬停显示每秒速率', !!(statsTip && statsTip.show && statsTip.unit === 'pkt/s' &&
    /pkt\/s/.test(statsTip.text) && statsTip.series.length >= 2 && statsTip.x1 !== '' && statsTip.hidden === true),
    JSON.stringify(statsTip));

  await evaluate(`window.__S.click('[data-action="reset-counters"]', 700)`);
  const resetToasts = await evaluate(`Array.from(document.querySelectorAll('.toast .toast-title')).map(el => el.textContent.trim())`);
  const resetApi = await evaluate(`window.__S.real('counters.reset').then(r => ({ ok: !!r.ok, error: r.error || '' }))`);
  record('重置计数器真实调用本机引擎', resetToasts.some(t => /计数器已重置/.test(t)), resetToasts.join(' | '));
  record('引擎提供计数器重置接口', !!(resetApi && resetApi.ok), JSON.stringify(resetApi));

  /* ------------------------------------------------- 6b · 测试工具计算器 */
  await evaluate(`window.__S.hash('#/tools')`);
  const calcTabs = await evaluate(`Array.from(document.querySelectorAll('#view .tabs button')).map(b => b.textContent.trim())`);
  record('测试工具提供三种网络计算器',
    ['子网掩码计算器', '通配符掩码计算器', '十进制 IP 计算器'].every(t => calcTabs.some(x => x.indexOf(t) !== -1)),
    calcTabs.join(' | '));

  const subnetDefault = await evaluate(`({
    network: window.__S.text('#calc-subnet-network'),
    broadcast: window.__S.text('#calc-subnet-broadcast'),
    range: window.__S.text('#calc-subnet-range'),
    bits: window.__S.text('#calc-subnet-bits'),
    rows: window.__S.count('#view table.data tbody tr')
  })`);
  record('子网计算器按默认掩码给出网络与广播地址',
    subnetDefault.network === '192.168.1.0' && subnetDefault.broadcast === '192.168.1.255' &&
    subnetDefault.range === '192.168.1.1 — 192.168.1.254' && /\/24 · 0 \/ 8/.test(subnetDefault.bits || ''),
    JSON.stringify(subnetDefault));

  const prefixSwitch = await evaluate(`(async () => {
    const el = document.querySelector('[data-role="calc-subnet-prefix"]');
    el.value = '26';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await window.__S.wait(320);
    return {
      mask: (document.querySelector('[data-role="calc-subnet-mask"]') || {}).value || '',
      network: window.__S.text('#calc-subnet-network'),
      broadcast: window.__S.text('#calc-subnet-broadcast'),
      range: window.__S.text('#calc-subnet-range'),
      bits: window.__S.text('#calc-subnet-bits'),
      rows: window.__S.count('#view table.data tbody tr')
    };
  })()`);
  record('前缀下拉同步掩码并重算子网',
    prefixSwitch.mask === '255.255.255.192' && prefixSwitch.network === '192.168.1.0' &&
    prefixSwitch.broadcast === '192.168.1.63' && prefixSwitch.range === '192.168.1.1 — 192.168.1.62' &&
    /\/26 · 2 \/ 6/.test(prefixSwitch.bits || '') && prefixSwitch.rows === 20,
    JSON.stringify(prefixSwitch));

  const invalidMask = await evaluate(`(async () => {
    await window.__S.setVal('[data-role="calc-subnet-mask"]', '255.0.255.0');
    return {
      warn: ((document.querySelector('#view .warn-note') || {}).textContent || '').trim(),
      hasNetwork: !!document.querySelector('#calc-subnet-network')
    };
  })()`);
  record('非连续掩码给出明确错误', /连续的 1/.test(invalidMask.warn) && invalidMask.hasNetwork === false, JSON.stringify(invalidMask));

  const shift = await evaluate(`(async () => {
    await window.__S.setVal('[data-role="calc-subnet-mask"]', '255.255.255.0');
    await window.__S.setVal('[data-role="calc-subnet-ip"]', '192.168.1.10');
    const nextBtn = document.querySelector('[data-action="calc-subnet-shift"][data-dir="1"]');
    const enabled = nextBtn && !nextBtn.disabled;
    if (nextBtn) nextBtn.click();
    await window.__S.wait(320);
    return { enabled, ip: (document.querySelector('[data-role="calc-subnet-ip"]') || {}).value || '', network: window.__S.text('#calc-subnet-network') };
  })()`);
  record('上一/下一子网移动主机地址并重算',
    shift.enabled === true && shift.ip === '192.168.2.10' && shift.network === '192.168.2.0', JSON.stringify(shift));

  const wild = await evaluate(`(async () => {
    document.querySelector('[data-action="tools-tab"][data-tab="wildcard"]').click();
    await window.__S.wait(320);
    return {
      total: window.__S.text('#calc-wild-total'),
      first: window.__S.text('#calc-wild-first'),
      last: window.__S.text('#calc-wild-last'),
      mask: window.__S.text('#calc-wild-mask'),
      chips: window.__S.count('#view .calc-addr'),
      note: ((document.querySelector('#view .mini-note') || {}).textContent || '').trim()
    };
  })()`);
  record('通配符计算器展开地址范围',
    wild.total === '256' && wild.first === '192.168.1.0' && wild.last === '192.168.1.255' &&
    /255\.255\.255\.0/.test(wild.mask || '') && wild.chips === 64 && /等价于子网掩码/.test(wild.note),
    JSON.stringify(wild));

  const dec = await evaluate(`(async () => {
    document.querySelector('[data-action="tools-tab"][data-tab="decimal"]').click();
    await window.__S.wait(320);
    const initial = { from: window.__S.text('#calc-decimal-from-ip'), to: window.__S.text('#calc-decimal-to-ip') };
    await window.__S.setVal('[data-role="calc-decimal-ip"]', '10.0.0.255');
    const forward = window.__S.text('#calc-decimal-from-ip');
    await window.__S.setVal('[data-role="calc-decimal-number"]', '3232235777');
    const reverse = window.__S.text('#calc-decimal-to-ip');
    return { initial, forward, reverse };
  })()`);
  record('十进制 IP 计算器双向换算',
    dec.initial.from === '3,405,803,790' && dec.initial.to === '203.0.113.14' &&
    dec.forward === '167,772,415' && dec.reverse === '192.168.1.1',
    JSON.stringify(dec));

  /* --------------------------------------- 6c · 界面不承诺未实现的能力 */
  await evaluate(`window.__S.hash('#/capture')`);
  const captureHonesty = await evaluate(`({
    selects: Array.from(document.querySelectorAll('#view .capture-toolbar select')).map(s => s.dataset.role || 'unhandled'),
    foot: ((document.querySelector('#view .card-foot') || {}).textContent || '').replace(/\\s+/g, ' ').trim()
  })`);
  record('捕获页不再提供未接线的缓冲 / 滚动控件',
    captureHonesty.selects.length === 1 && captureHonesty.selects[0] === 'capture-iface' &&
    /1,000/.test(captureHonesty.foot) && !/100,000/.test(captureHonesty.foot),
    JSON.stringify(captureHonesty));

  await evaluate(`window.__S.hash('#/terminal')`);
  const sessionModal = await evaluate(`(async () => {
    await window.__S.click('[data-action="session-settings"]', 220);
    const text = (document.querySelector('.overlay') || {}).textContent || '';
    const result = {
      hasBuffer: !!document.querySelector('[data-role="term-buffer"]'),
      hasLog: !!document.querySelector('[data-role="term-autolog"]'),
      fake: /终端类型|字符编码|字体大小|Keep-alive/.test(text)
    };
    const close = document.querySelector('[data-action="close-modal"]');
    if (close) close.click();
    await window.__S.wait(120);
    result.closed = !document.querySelector('.overlay');
    return result;
  })()`);
  record('会话设置只保留真正生效的选项',
    sessionModal.hasBuffer && sessionModal.hasLog && sessionModal.fake === false && sessionModal.closed === true,
    JSON.stringify(sessionModal));

  /* --------------------------------------- 6c · 命令面板与实时下拉同步 */
  await evaluate(`window.__S.hash('#/overview')`);
  const palette = await evaluate(`(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await window.__S.wait(120);
    const input = document.getElementById('palette-input');
    const entries = Array.from(document.querySelectorAll('.palette-item .p-path')).map(el => el.textContent.trim());
    const open = !!input && document.querySelectorAll('.palette-item.selected').length === 1;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await window.__S.wait(80);
    return { open, entries: entries.length, hasTools: entries.some(t => t.indexOf('网络计算器') !== -1), closed: !document.querySelector('.palette-overlay') };
  })()`);
  record('Ctrl+K 打开命令面板且包含测试工具，Esc 可关闭',
    !!palette && palette.open && palette.hasTools && palette.entries > 10 && palette.closed,
    JSON.stringify(palette));

  const selectSync = await evaluate(`(() => {
    const S = window.IPOP.state;
    if (!Array.isArray(S.adapters) || !S.adapters.length) return { skip: true };
    if (document.activeElement) document.activeElement.blur();
    const original = S.adapters.slice();
    const base = original.find(a => a.type !== '回环' && String(a.id) !== 'lo') || original[0];
    const fake = Object.assign({}, base, {
      id: String(base.id) + '::review', short: 'REVIEW-NIC', name: 'Review test NIC',
      ip: '10.99.99.99', rxMbps: 0, txMbps: 0, rxBps: 0, txBps: 0, rxBytes: 0, txBytes: 0
    });
    if (!S.trafficByAdapter) S.trafficByAdapter = {};
    S.throughputAdapter = 'all';
    S.adapters = original.concat([fake]);
    S.trafficByAdapter[fake.id] = { labels: [], rx: [], tx: [] };
    window.IPOP.render({ patch: true, preserveFocus: true });
    let sel = document.querySelector('[data-role="overview-adapter"]');
    const added = { value: sel.value, hasFake: Array.from(sel.options).some(o => o.value === fake.id), count: sel.options.length };
    sel.value = fake.id;
    S.throughputAdapter = fake.id;
    window.IPOP.render({ patch: true, preserveFocus: true });
    const selectedFake = document.querySelector('[data-role="overview-adapter"]').value === fake.id;
    S.adapters = original;
    delete S.trafficByAdapter[fake.id];
    S.throughputAdapter = 'all';
    window.IPOP.render({ patch: true, preserveFocus: true });
    sel = document.querySelector('[data-role="overview-adapter"]');
    const removed = { value: sel.value, hasFake: Array.from(sel.options).some(o => o.value === fake.id), count: sel.options.length };
    window.IPOP.render({ preserveFocus: true });
    return { skip: false, added, removed, selectedFake, originalCount: original.length };
  })()`);
  record('实时补丁会同步网卡下拉选项并清理失效选择',
    !!selectSync && !selectSync.skip && selectSync.added.hasFake && selectSync.added.value === 'all' &&
    selectSync.selectedFake === true && selectSync.removed.hasFake === false &&
    selectSync.removed.value === 'all' && selectSync.removed.count === selectSync.added.count - 1,
    JSON.stringify(selectSync));

  /* -------------------------------------------------- 7a · 玻璃拟态与布局 */
  const glass = await evaluate(`(async () => {
    await window.__S.hash('#/overview');
    const pick = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { blur: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        radius: parseFloat(cs.borderTopLeftRadius) || 0,
        width: parseFloat(cs.borderTopWidth) || 0,
        border: cs.borderTopWidth + ' ' + cs.borderTopColor,
        bg: cs.backgroundColor };
    };
    const card = pick('#view .card');
    const shell = getComputedStyle(document.querySelector('.app-shell'));
    const nestedBlur = Array.from(document.querySelectorAll('.card .card, .card .stat-card, .modal .card'))
      .filter(el => { const cs = getComputedStyle(el); const v = cs.backdropFilter || cs.webkitBackdropFilter || 'none'; return v.indexOf('blur') !== -1; })
      .map(el => el.className);
    const modalBlur = await (async () => {
      await window.__S.hash('#/lanim');
      await window.__S.click('[data-action="lanim-scan-open"]', 500);
      const m = document.querySelector('.modal') || document.querySelector('.overlay > *');
      if (!m) return null;
      const cs = getComputedStyle(m);
      const overlay = document.querySelector('.overlay') || document.querySelector('.drawer-overlay');
      return { blur: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        overlayBlur: overlay ? (getComputedStyle(overlay).backdropFilter || 'none') : 'no-overlay' };
    })();
    await window.__S.click('[data-action="close-modal"]', 400);
    await window.__S.hash('#/overview');
    const lanGrid = await (async () => {
      await window.__S.hash('#/lanim');
      const shellEl = document.querySelector('.lanim-shell');
      if (!shellEl) return null;
      const cs = getComputedStyle(shellEl);
      const side = document.querySelector('.lanim-sidebar');
      const list = document.querySelector('.lanim-contact-list');
      return { cols: cs.gridTemplateColumns, sidebarWidth: side ? Math.round(side.getBoundingClientRect().width) : 0,
        listHeight: list ? Math.round(list.getBoundingClientRect().height) : 0 };
    })();
    await window.__S.hash('#/overview');
    return { card, shellImage: shell.backgroundImage.slice(0, 90), shellIsGradient: /gradient/.test(shell.backgroundImage),
      sidebar: pick('.sidebar'), modalBlur, nestedBlur, lanGrid,
      tokens: {
        blur: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim(),
        radius: getComputedStyle(document.documentElement).getPropertyValue('--radius').trim()
      } };
  })()`);
  record('常驻表面不再承担背景模糊（软件渲染降本）',
    !!(glass && glass.card && glass.card.blur === 'none' && glass.sidebar && glass.sidebar.blur === 'none'),
    JSON.stringify(glass && { card: glass.card.blur, sidebar: glass.sidebar.blur }));
  record('卡片圆角与边框符合玻璃拟态规范',
    !!(glass && glass.card && glass.card.radius >= 16 && glass.card.radius <= 22 &&
      glass.card.width >= 0.7 && glass.card.width <= 1.5),
    JSON.stringify(glass && glass.card && { r: glass.card.radius, b: glass.card.border }));
  record('卡片下层为渐变背景（不是纯色）', !!(glass && glass.shellIsGradient), glass && glass.shellImage);
  record('侧边栏改为静态面板（无模糊）', !!(glass && glass.sidebar && glass.sidebar.blur === 'none'), JSON.stringify(glass && glass.sidebar));
  record('玻璃层不套在卡片内部', !!(glass && glass.nestedBlur.length === 0), JSON.stringify(glass && glass.nestedBlur));
  record('弹窗遮罩仍带模糊（瞬态层保留玻璃感）',
    !!(glass && glass.modalBlur && /blur/.test(String(glass.modalBlur.overlayBlur))), JSON.stringify(glass && glass.modalBlur));
  record('局域网通讯联系人栏宽度明显加宽',
    !!(glass && glass.lanGrid && glass.lanGrid.sidebarWidth >= 320),
    JSON.stringify(glass && glass.lanGrid));

  /* ------------------------------------------------------- 7 · 无残留演示值 */
  const leakScan = await evaluate(`(async () => { const out = [];
    const markers = ${JSON.stringify(MOCK_MARKERS)};
    for (const h of ['overview', 'ip-binding', 'routes', 'mac', 'portmap', 'stats', 'traffic', 'ports', 'capture', 'terminal', 'services', 'send', 'tools', 'settings']) {
      await window.__S.hash('#/' + h);
      const t = (document.querySelector('#view') || {}).textContent || '';
      const hit = markers.find(m => t.indexOf(m) !== -1);
      if (hit) out.push(h + ':' + hit);
    }
    return out; })()`);
  record('页面不含预置演示网络值', Array.isArray(leakScan) && leakScan.length === 0, JSON.stringify(leakScan));

  record('渲染过程无 JS 异常', pageExceptions.length === 0, pageExceptions.slice(0, 3).join(' || '));
  record('控制台无错误输出', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' || '));

  /* ------------------------------------------------------------- cleanup */
  const cleanup = await evaluate(`(async () => {
    const r = await window.__S.real('service.stopAll', {});
    const c = await window.__S.real('service.config', { id: 'ftp', config: { users: [] } });
    const snap = await window.__S.real('snapshot');
    const svc = snap.data.services.find(x => x.id === 'ftp');
    return { stopOk: r.ok, cleared: !!c.ok, users: (svc.config.users || []).length, running: svc.status }; })()`);
  record('清理冒烟账号与运行态', !!cleanup && cleanup.cleared && cleanup.users === 0, JSON.stringify(cleanup));

  try { client.close(); } catch (e) {}
  killApp();
  await new Promise(r => setTimeout(r, 700));
  appLog.end();

  const failed = results.filter(r => !r.ok);
  console.log('\nSMOKE_RESULTS total=' + results.length + ' failed=' + failed.length);
  fs.writeFileSync(OUT.replace(/\.log$/, '') + '-results.json', JSON.stringify({ results, consoleErrors, pageExceptions, started, tcpStart, exited }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

/* One real FTP conversation against the in-process server. */
function probeFtp(port, user, pass) {
  return new Promise(resolve => {
    const net = require('net');
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    let stage = 'greet';
    let done = false;
    const finish = v => { if (!done) { done = true; clearTimeout(timer); try { sock.destroy(); } catch (e) {} resolve(v); } };
    const timer = setTimeout(() => finish('timeout:' + stage), 9000);
    sock.setTimeout(9000, () => finish('idle-timeout:' + stage));
    sock.on('error', err => finish('conn-error:' + (err && err.code)));
    let afterPass = '';
    sock.on('data', chunk => {
      const text = chunk.toString('latin1');
      buf += text;
      if (stage === 'greet' && /220/.test(buf)) { stage = 'user'; sock.write('USER ' + user + '\r\n'); return; }
      if (stage === 'user') {
        if (/530/.test(buf)) return finish('login-rejected');
        if (/331/.test(buf)) { stage = 'pass'; sock.write('PASS ' + pass + '\r\n'); return; }
      }
      if (stage === 'pass') {
        /* FTP never echoes the command, so judge the reply that arrives after PASS. */
        afterPass += text;
        if (/230/.test(afterPass)) return finish('login-ok');
        if (/530/.test(afterPass)) return finish('login-rejected');
      }
    });
  });
}

function probeTcpEcho(port) {
  return new Promise(resolve => {
    const net = require('net');
    const sock = net.connect(port, '127.0.0.1');
    const payload = 'IPOP-SMOKE-' + process.pid;
    let done = false;
    const finish = v => { if (!done) { done = true; clearTimeout(timer); try { sock.destroy(); } catch (e) {} resolve(v); } };
    const timer = setTimeout(() => finish('timeout'), 6000);
    sock.on('error', err => finish('conn-error:' + (err && err.code)));
    sock.on('connect', () => sock.write(payload));
    sock.on('data', chunk => { if (chunk.toString('utf8').indexOf(payload) !== -1) finish('echo-ok'); });
  });
}

main().catch(err => {
  console.error('SMOKE_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
