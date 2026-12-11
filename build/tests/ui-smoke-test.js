'use strict';
/* Focused renderer smoke checks for the 2.7.17 hardening work. Runs against
   the real Electron app under Xvfb through CDP and asserts what the DOM
   actually renders — no engine mocks for the page structure itself.

   Gated by the runner: it is skipped when no Electron binary is available
   unless NETDECK_TEST_UI=1 is set explicitly. */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON_CANDIDATES = [
  process.env.IPOP_ELECTRON,
  '/tmp/el45/electron',
  '/tmp/el/electron',
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron')
].filter(Boolean);
const ELECTRON = ELECTRON_CANDIDATES.find(file => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
});
if (!ELECTRON) {
  if (process.env.NETDECK_TEST_UI === '1') {
    console.error('UI_SMOKE_FAILED: Electron not found (set IPOP_ELECTRON)');
    process.exit(1);
  }
  console.log('UI_SMOKE_SKIPPED: Electron not found');
  process.exit(0);
}

const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9396);
const PROFILE = process.env.IPOP_UI_PROFILE || path.join(os.tmpdir(), 'netdeck-ui-smoke-profile');
const OUT = process.env.IPOP_UI_OUT || path.join(os.tmpdir(), 'netdeck-ui-smoke.log');

const results = [];
const exceptions = [];
const consoleErrors = [];
let failCount = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function record(name, ok, detail) {
  if (!ok) failCount += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}

const UTIL = `
  window.__U = {
    wait: ms => new Promise(r => setTimeout(r, ms || 250)),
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
      await window.__U.wait(160);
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
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY
    ? args.slice(1)
    : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const detail = msg.params && msg.params.exceptionDetails;
        exceptions.push((detail && ((detail.exception && detail.exception.description) || detail.text)) || 'unknown');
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
    async function screenshot(name) {
      const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(process.env.IPOP_UI_SCREENSHOT_DIR || os.tmpdir(), name);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log('SCREENSHOT ' + file);
    }
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await evaluate('!!window.ipopReal && !!window.IPOP && !!document.querySelector("#view .page")');
      if (!ready) await sleep(400);
    }
    record('应用启动并暴露 UI 状态', ready);
    if (!ready) throw new Error('应用未就绪');
    /* 工具脚本必须等首屏文档提交之后再注入：在导航提交前 evaluate 会落到随后被丢弃的
       临时文档上，window.__U 随提交一起消失，第一次 __U.hash 就报
       “Cannot read properties of undefined (reading 'hash')”——完整回归里偶发、
       单跑不复现，正是首屏提交比 attach 慢一步造成的竞态，不是应用缺陷。 */
    await evaluate(UTIL);
    record('UI 工具脚本注入到已提交文档', await evaluate('typeof window.__U === "object" && typeof window.__U.hash === "function" && typeof window.__U.click === "function"'));

    /* --------------------------------------- overview non-loopback scope */
    await evaluate('window.__U.hash("#/overview")');
    const overviewScope = await evaluate(`(() => {
      const st = window.IPOP.state;
      const rows = (st.adapters || []).filter(a => a.type !== '回环' && String(a.id) !== 'lo');
      const select = document.querySelector('[data-role="overview-adapter"]');
      const options = select ? Array.from(select.options).map(o => ({ value: o.value, text: o.textContent.trim() })) : [];
      const ifaceRows = Array.from(document.querySelectorAll('.overview-interface-card .iface-row')).map(el => el.textContent);
      const chip = document.querySelector('#view .page-actions .chip');
      return {
        expected: rows.length,
        online: rows.filter(a => a.state === 'up').length,
        options,
        ifaceRows,
        chip: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : ''
      };
    })()`);
    record('工作台吞吐接口选择器排除回环并标明非回环聚合',
      overviewScope.options.length === overviewScope.expected + 1 && /全部非回环接口/.test(overviewScope.options[0].text) &&
        !overviewScope.options.some(o => o.value === 'lo' || (o.value !== 'all' && /回环|127\\.0\\.0\\.1/.test(o.text))),
      JSON.stringify(overviewScope.options));
    record('工作台接口计数与列表均排除回环',
      overviewScope.ifaceRows.length === overviewScope.expected &&
        !overviewScope.ifaceRows.some(text => /回环|127\\.0\\.0\\.1/.test(text)) &&
        overviewScope.chip.indexOf(overviewScope.online + ' / ' + overviewScope.expected + ' 个接口在线') !== -1,
      JSON.stringify({ chip: overviewScope.chip, rows: overviewScope.ifaceRows.length, expected: overviewScope.expected }));

    /* ------------------------------------------------ send page hardening */
    await evaluate('window.__U.hash("#/send")');
    await sleep(700);
    const sendPage = await evaluate(`(() => {
      const select = document.querySelector('[data-role="send-adapter"]');
      const options = select ? Array.from(select.options).map(o => ({ value: o.value, text: o.textContent })) : [];
      return {
        options,
        hasRefresh: !!document.querySelector('[data-action="send-refresh-devices"]'),
        deviceRow: Array.from(document.querySelectorAll('.info-row .k')).some(el => el.textContent.indexOf('Npcap 设备') >= 0),
        deviceText: (Array.from(document.querySelectorAll('.info-row')).find(row => {
          const k = row.querySelector('.k'); return k && k.textContent.indexOf('Npcap 设备') >= 0;
        }) || {}).textContent || '',
        hints: document.querySelectorAll('[data-send-hint]').length,
        countValue: (document.querySelector('[data-role="send-count"]') || {}).value
      };
    })()`);
    record('发送网卡下拉框不包含回环接口',
      sendPage.options.length > 0 && !sendPage.options.some(o => o.value === 'lo' || /回环/.test(o.text)),
      JSON.stringify(sendPage.options));
    record('发送页显示 Npcap 设备与刷新按钮', sendPage.hasRefresh && sendPage.deviceRow, sendPage.deviceText);
    record('次数与间隔各有一条即时校验提示', sendPage.hints === 2, 'hints=' + sendPage.hints);

    /* 未连接网卡不应从下拉框消失：保留条目、标注状态并禁用选择。 */
    const downAdapter = await evaluate(`(() => {
      const st = window.IPOP.state;
      const backup = (st.adapters || []).slice();
      const base = backup.find(a => a.type !== '回环' && a.id !== 'lo') || backup[0];
      if (!base) return { skipped: true };
      const fake = Object.assign({}, base, { id: 'down-test', name: '未连接测试网卡', short: 'down0', state: 'down' });
      st.adapters = backup.concat([fake]);
      st.sendAdapter = 'down-test';
      window.IPOP.render();
      const select = document.querySelector('[data-role="send-adapter"]');
      const opt = select ? Array.from(select.options).find(o => o.value === 'down-test') : null;
      const statusRow = Array.from(document.querySelectorAll('.info-row')).find(row => {
        const k = row.querySelector('.k'); return k && k.textContent === '状态';
      });
      const hint = Array.from(document.querySelectorAll('.help-text')).some(el => el.textContent.indexOf('当前未连接') >= 0);
      const out = {
        present: !!opt,
        disabled: !!(opt && opt.disabled),
        label: opt ? opt.textContent : '',
        hint,
        status: statusRow ? statusRow.textContent : ''
      };
      st.adapters = backup;
      const up = backup.find(a => a.state === 'up') || backup[0];
      st.sendAdapter = up ? up.id : '';
      window.IPOP.render();
      return out;
    })()`);
    record('发送网卡列出未连接接口并标注禁用',
      downAdapter.skipped || (downAdapter.present && downAdapter.disabled && /（未连接）/.test(downAdapter.label) &&
        downAdapter.hint && /未连接/.test(downAdapter.status)),
      JSON.stringify(downAdapter));

    const invalid = await evaluate(`(async () => {
      await window.__U.setVal('[data-role="send-count"]', '0');
      const hint = document.querySelector('[data-send-hint]');
      const hintText = hint ? hint.textContent : '';
      /* Linux 预览下发送按钮因能力缺失而禁用；这里只验证参数守卫，
         临时打开按钮可点击，startSend 仍会在调用引擎之前因次数非法返回。 */
      window.IPOP.state.capabilities.send = true;
      window.IPOP.render();
      await window.__U.wait(220);
      document.querySelector('[data-action="start-send"]').click();
      await window.__U.wait(320);
      const toasts = Array.from(document.querySelectorAll('.toast')).map(t => t.textContent);
      return { hintText, toasts };
    })()`);
    record('次数越界时提示范围并阻止发送',
      /1–100000/.test(invalid.hintText) && invalid.toasts.some(t => t.indexOf('发送参数无效') >= 0),
      JSON.stringify(invalid));

    /* ------------------------------------------------- known hosts settings */
    const known = await evaluate(`(async () => {
      await window.__U.hash('#/settings');
      window.IPOP.state.settingsTab = 'general';
      window.IPOP.state.knownHosts = [{
        keyId: '10.20.30.40:22', host: '10.20.30.40', port: 22,
        fingerprint: 'SHA256:testFingerprintForSmoke', addedAt: Date.now()
      }];
      window.IPOP.render();
      await window.__U.wait(280);
      return {
        section: !!Array.from(document.querySelectorAll('.settings-section-title')).find(el => el.textContent.indexOf('SSH 主机密钥') >= 0),
        row: !!document.querySelector('[data-action="forget-known-host"][data-key-id="10.20.30.40:22"]'),
        text: document.querySelector('#view') ? document.querySelector('#view').textContent : ''
      };
    })()`);
    record('设置页提供 SSH 主机密钥查看与删除', known.section && known.row &&
      known.text.indexOf('SHA256:testFingerprintForSmoke') >= 0, JSON.stringify({ section: known.section, row: known.row }));

    /* ---------------------------------------------------- speedtest A/B */
    const compare = await evaluate(`(async () => {
      const st = window.IPOP.state.speedtest || (window.IPOP.state.speedtest = {});
      const base = {
        protocol: 'tcp', mode: 'throttle', targetMbps: 1, port: 5201, host: '127.0.0.1',
        parallel: 4, requestedDuration: 10, seconds: 10, blockSize: 65536, omit: 0,
        reverse: false, role: 'client', receiverStatsAvailable: true,
        submittedBytes: 1200000, sentBytes: 1200000, receivedBytes: 1190000
      };
      await window.__U.hash('#/speedtest');
      await window.__U.wait(500);
      const live = window.IPOP.state.speedtest || (window.IPOP.state.speedtest = {});
      live.history = [
        Object.assign({}, base, { id: 'ab-a', finishedAt: Date.now() - 60000, sendMbps: 0.96, recvMbps: 0.95, achievementPct: 96, receivedBytes: 1190000 }),
        Object.assign({}, base, { id: 'ab-b', finishedAt: Date.now() - 30000, sendMbps: 0.99, recvMbps: 0.98, achievementPct: 99, receivedBytes: 1225000 })
      ];
      live.compareIds = ['ab-a', 'ab-b'];
      window.IPOP.render();
      await window.__U.wait(350);
      const boxes = document.querySelectorAll('[data-role="speedtest-compare"]').length;
      const button = document.querySelector('[data-action="speedtest-history-compare"]');
      if (button) button.click();
      await window.__U.wait(350);
      const modal = document.querySelector('.modal');
      return { boxes, button: !!button, title: modal ? modal.querySelector('h3').textContent : '', body: modal ? modal.textContent : '' };
    })()`);
    record('测速历史支持勾选两条记录', compare.boxes === 2, 'checkboxes=' + compare.boxes);
    record('A/B 对比弹窗展示差值', compare.button && compare.title.indexOf('A / B 对比') >= 0 &&
      compare.body.indexOf('B − A') >= 0 && compare.body.indexOf('0.99') >= 0, JSON.stringify({ title: compare.title }));

    /* ------------------------------------- path / SNMP / probe / analysis */
    const tools = await evaluate(`(async () => {
      await window.__U.hash('#/trace');
      await window.__U.wait(700);
      const trace = {
        title: document.title,
        start: !!document.querySelector('[data-action="trace-start"]'),
        target: !!document.querySelector('[data-role="trace-target"]'),
        stopmode: !!document.querySelector('[data-role="trace-stopmode"]'),
        stopDefault: (function () {
          const select = document.querySelector('[data-role="trace-stopmode"]');
          return select ? select.options[select.selectedIndex].value : '';
        })(),
        hops: !!document.querySelector('#trace-hops'),
        summary: !!document.querySelector('#trace-summary')
      };
      const beforeToasts = new Set(document.querySelectorAll('.toast'));
      const startButton = document.querySelector('[data-action="trace-start"]');
      if (startButton) startButton.click();
      await window.__U.wait(420);
      const traceToasts = Array.from(document.querySelectorAll('.toast'))
        .filter(t => !beforeToasts.has(t)).map(t => t.textContent);

      await window.__U.hash('#/snmp');
      await window.__U.wait(1000);
      const snmp = {
        presets: document.querySelectorAll('[data-action="snmp-preset"]').length,
        query: !!document.querySelector('[data-action="snmp-query"]'),
        host: !!document.querySelector('[data-role="snmp-host"]'),
        trapTab: !!document.querySelector('[data-action="snmp-tab"][data-tab="trap"]'),
        layout: !!document.querySelector('.snmp-layout') && !!document.querySelector('.snmp-side'),
        manualOid: !!document.querySelector('[data-role="snmp-oid"]'),
        tree: !!document.querySelector('.mib-tree'),
        treeNodes: document.querySelectorAll('[data-action="snmp-tree-select"]').length,
        search: !!document.querySelector('[data-role="snmp-search"]'),
        secNameBefore: !!document.querySelector('[data-role="snmp-sec-name"]'),
        communityBefore: !!document.querySelector('[data-role="snmp-community"]')
      };

      const caret = document.querySelector('[data-action="snmp-tree-toggle"]');
      if (caret) caret.click();
      await window.__U.wait(700);
      snmp.expanded = document.querySelectorAll('[data-action="snmp-tree-select"]').length > snmp.treeNodes;
      const nodeName = document.querySelector('[data-action="snmp-tree-select"]');
      if (nodeName) nodeName.click();
      await window.__U.wait(500);
      snmp.detailActions = document.querySelectorAll('.tree-detail [data-action="snmp-tree-run"]').length;
      snmp.inlineTreeActions = document.querySelectorAll('.mib-tree [data-action="snmp-tree-run"]').length;
      snmp.rowMetadata = document.querySelectorAll('.mib-tree .tree-arc, .mib-tree .tree-kind, .mib-tree .tree-count').length;
      const treeName = document.querySelector('.mib-tree .tree-name');
      snmp.nameUsesFullWidth = !!treeName && treeName.getBoundingClientRect().width > 160 && treeName.title.includes(treeName.getAttribute('data-oid'));

      await window.__U.setVal('[data-role="snmp-host"]', '');
      const runButton = document.querySelector('.tree-detail [data-action="snmp-tree-run"]');
      snmp.runButton = runButton ? {
        op: runButton.getAttribute('data-op'), oid: runButton.getAttribute('data-oid'), disabled: Boolean(runButton.disabled)
      } : null;
      if (runButton) runButton.click();
      await window.__U.wait(500);
      snmp.runToasts = Array.from(document.querySelectorAll('.toast')).map(t => t.textContent);
      snmp.runState = {
        host: window.IPOP.state.snmpUI.host,
        busy: window.IPOP.state.snmpUI.busy,
        oid: window.IPOP.state.snmpUI.oid,
        toasts: document.querySelectorAll('.toast').length
      };

      await window.__U.setVal('[data-role="snmp-search"]', 'ifdescr');
      const searchButton = document.querySelector('[data-action="snmp-search"]');
      if (searchButton) searchButton.click();
      await window.__U.wait(800);
      snmp.searchHits = document.querySelectorAll('.data tbody [data-action="snmp-tree-reveal"]').length;
      const searchName = document.querySelector('.data tbody .tree-name');
      snmp.searchNameUncapped = !!searchName && getComputedStyle(searchName).maxWidth === 'none';

      await window.__U.setVal('[data-role="snmp-version"]', '3');
      await window.__U.wait(300);
      await window.__U.setVal('[data-role="snmp-sec-level"]', 'authPriv');
      await window.__U.wait(300);
      snmp.v3 = {
        secName: !!document.querySelector('[data-role="snmp-sec-name"]'),
        secLevel: !!document.querySelector('[data-role="snmp-sec-level"]'),
        authProto: !!document.querySelector('[data-role="snmp-auth-proto"]'),
        authPass: !!document.querySelector('[data-role="snmp-auth-pass"]'),
        privPass: !!document.querySelector('[data-role="snmp-priv-pass"]'),
        community: !!document.querySelector('[data-role="snmp-community"]')
      };
      snmp.resultTable = window.Pages.snmpResult({
        snmpUI: {
          busy: false, error: '',
          result: {
            operation: 'get', host: '10.0.0.1', port: 161, version: 1, varbinds: [
              { name: 'sysDescr', oid: '1.3.6.1.2.1.1.1.0', syntax: 'OCTET STRING', value: { type: 'OctetString', text: 'mock-agent' }, hint: '系统描述' }
            ]
          }
        }
      });
      snmp.resultError = window.Pages.snmpResult({ snmpUI: { busy: false, error: '设备无响应', result: null } });
      /* 结果头：v3 身份/摘要状态要上界面，英文 errorStatus 名只能出现在中文里。 */
      snmp.resultV3 = window.Pages.snmpResult({
        snmpUI: {
          busy: false, error: '',
          result: {
            operation: 'get', version: 3, host: '10.0.0.1', port: 16105,
            securityLevel: 'authPriv', securityName: 'nd-user',
            engineId: '80001988060A0B0C0D', authState: 'ok',
            errorStatus: 0, errorText: 'noError', varbinds: [
              { oid: '1.3.6.1.2.1.1.1.0', name: 'sysDescr', value: { type: 'OctetString', text: 'v3-agent' } }
            ]
          }
        }
      });
      snmp.resultDenied = window.Pages.snmpResult({
        snmpUI: {
          busy: false, error: '',
          result: {
            operation: 'get', version: 3, host: '10.0.0.1', port: 16105, errorStatus: 16, errorText: 'authorizationError',
            varbinds: [{ oid: '1.3.6.1.2.1.1.1.0', name: 'sysDescr', value: { type: 'Null', text: 'NULL' } }]
          }
        }
      });
      snmp.resultNoSuch = window.Pages.snmpResult({
        snmpUI: {
          busy: false, error: '',
          result: {
            operation: 'get', version: 1, host: '10.0.0.1', port: 161, errorStatus: 2, errorText: 'noSuchName',
            varbinds: [{ oid: '1.3.6.1.2.1.99.0', name: 'unknown', value: { type: 'noSuchInstance', text: '' } }]
          }
        }
      });

      await window.__U.hash('#/probe');
      await window.__U.wait(500);
      const probe = {
        http: !!document.querySelector('[data-action="probe-http-run"]'),
        dns: !!document.querySelector('[data-action="probe-dns-run"]'),
        servers: !!document.querySelector('[data-role="probe-dns-servers"]')
      };

      await window.__U.hash('#/capture');
      await window.__U.wait(500);
      const capture = {
        panel: !!document.querySelector('#capture-analysis'),
        filter: !!document.querySelector('[data-role="capture-analysis-filter"]'),
        analyze: !!document.querySelector('[data-action="capture-analyze"]')
      };

      const packet = { src: '10.0.0.1', dst: '10.0.0.2', proto: 'TCP', protoClass: 'tcp', srcPort: 1234, dstPort: 443, len: 60, info: 'hello' };
      const filter = {
        port: window.Pages._packetMatches(packet, 'tcp port 443'),
        host: window.Pages._packetMatches(packet, 'host 10.0.0.2'),
        udp: window.Pages._packetMatches(packet, 'udp'),
        substring: window.Pages._packetMatches(packet, 'hello')
      };
      return { trace, traceToasts, snmp, probe, capture, filter };
    })()`);
    record('路径诊断页渲染参数与逐跳表',
      tools.trace.title.indexOf('路径诊断') >= 0 && tools.trace.start && tools.trace.target && tools.trace.hops && tools.trace.summary,
      JSON.stringify(tools.trace));
    record('路径诊断默认“到达目标后自动停止”，可切换持续探测',
      tools.trace.stopmode && tools.trace.stopDefault === 'reach', JSON.stringify(tools.trace));
    record('路径诊断空目标被前端拦截',
      tools.traceToasts.some(text => text.indexOf('缺少目标') >= 0), JSON.stringify(tools.traceToasts));
    record('SNMP 页加载预设并提供查询与 Trap 标签',
      tools.snmp.presets >= 6 && tools.snmp.query && tools.snmp.host && tools.snmp.trapTab, JSON.stringify(tools.snmp));
    record('SNMP 页为左树右表布局并保留手工 OID',
      tools.snmp.layout && tools.snmp.manualOid && tools.snmp.tree && tools.snmp.treeNodes > 0 &&
      tools.snmp.expanded && tools.snmp.detailActions > 0, JSON.stringify(tools.snmp));
    record('MIB 树精简行内信息并保留详情区操作',
      tools.snmp.detailActions > 0 && tools.snmp.inlineTreeActions === 0 && tools.snmp.rowMetadata === 0 &&
      tools.snmp.nameUsesFullWidth, JSON.stringify({ inline: tools.snmp.inlineTreeActions, metadata: tools.snmp.rowMetadata }));
    record('MIB 树搜索结果名称不再限制为 160px', tools.snmp.searchNameUncapped, String(tools.snmp.searchNameUncapped));
    record('MIB 树搜索可按名称定位节点', tools.snmp.search && tools.snmp.searchHits > 0,
      JSON.stringify({ search: tools.snmp.search, hits: tools.snmp.searchHits }));
    record('树上执行查询沿用目标校验',
      tools.snmp.runToasts.some(text => text.indexOf('缺少设备地址') >= 0),
      JSON.stringify({ button: tools.snmp.runButton, state: tools.snmp.runState, toasts: tools.snmp.runToasts }));
    record('SNMPv3 切换后出现安全名与口令字段并去掉团体名',
      !tools.snmp.secNameBefore && tools.snmp.communityBefore &&
      tools.snmp.v3.secName && tools.snmp.v3.secLevel && tools.snmp.v3.authProto &&
      tools.snmp.v3.authPass && tools.snmp.v3.privPass && !tools.snmp.v3.community,
      JSON.stringify(tools.snmp.v3));
    record('SNMP 结果以表格呈现 Varbind',
      /<table/.test(tools.snmp.resultTable) && tools.snmp.resultTable.indexOf('1.3.6.1.2.1.1.1.0') >= 0 &&
      tools.snmp.resultTable.indexOf('mock-agent') >= 0 && tools.snmp.resultTable.indexOf('系统描述') >= 0,
      JSON.stringify(String(tools.snmp.resultTable).slice(0, 80)));
    record('SNMP 查询失败提示优先于结果表格',
      tools.snmp.resultError.indexOf('设备无响应') >= 0 && !/<table/.test(tools.snmp.resultError),
      JSON.stringify(String(tools.snmp.resultError).slice(0, 80)));
    record('SNMPv3 结果头显示安全名、引擎 ID 与摘要校验',
      /摘要校验通过/.test(tools.snmp.resultV3) && tools.snmp.resultV3.indexOf('nd-user') >= 0 &&
      tools.snmp.resultV3.indexOf('authPriv') >= 0 && tools.snmp.resultV3.indexOf('80001988060A0B0C0D') >= 0 &&
      tools.snmp.resultV3.indexOf('16105') >= 0 &&
      !/noError/i.test(tools.snmp.resultV3) && tools.snmp.resultV3.indexOf('badge danger') < 0,
      JSON.stringify(String(tools.snmp.resultV3).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)));
    record('设备错误状态用中文且成功结果不挂红标',
      tools.snmp.resultDenied.indexOf('设备拒绝该安全级别的访问') >= 0 &&
      tools.snmp.resultDenied.indexOf('authorizationError') < 0 &&
      tools.snmp.resultDenied.indexOf('badge danger') >= 0 &&
      tools.snmp.resultNoSuch.indexOf('请求的 OID 不存在') >= 0 &&
      tools.snmp.resultNoSuch.indexOf('noSuchName') < 0,
      JSON.stringify({
        denied: String(tools.snmp.resultDenied).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 120),
        nosuch: String(tools.snmp.resultNoSuch).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 120)
      }));
    record('协议探测页提供 HTTP 与 DNS 入口',
      tools.probe.http && tools.probe.dns && tools.probe.servers, JSON.stringify(tools.probe));
    record('抓包页注入分析面板',
      tools.capture.panel && tools.capture.filter && tools.capture.analyze, JSON.stringify(tools.capture));
    record('显示过滤共用解析器并保留子串回退',
      tools.filter.port && tools.filter.host && !tools.filter.udp && tools.filter.substring, JSON.stringify(tools.filter));

    /* -------------------------------------------- network calculator layout */
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false
    });
    await evaluate('window.__U.hash("#/tools")');
    const calcLayout = await evaluate(`(async () => {
      await window.__U.setVal('[data-role="calc-subnet-ip"]', '192.168.1.10');
      await window.__U.setVal('[data-role="calc-subnet-mask"]', '255.255.255.0');
      const rect = el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
      };
      const measure = () => {
        const controls = document.querySelector('.calc-controls');
        const results = document.querySelector('.calc-results');
        const summary = document.querySelector('.calc-summary-value');
        const grid = document.querySelector('.calc-result-grid');
        const wide = document.querySelector('.calc-result-wide');
        const cr = controls ? rect(controls) : null;
        const rr = results ? rect(results) : null;
        const gr = grid ? rect(grid) : null;
        const wr = wide ? rect(wide) : null;
        return {
          sideBySide: !!(cr && rr && cr.right <= rr.left + 1 && Math.abs(cr.top - rr.top) < 2),
          summaryFont: summary ? parseFloat(getComputedStyle(summary).fontSize) : 0,
          wideSpans: !!(gr && wr && wr.left <= gr.left + 1 && wr.right >= gr.right - 1),
          bigFonts: Array.from(document.querySelectorAll('.calc-big-result')).map(el => parseFloat(getComputedStyle(el).fontSize)),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          network: (document.querySelector('#calc-subnet-network') || {}).textContent || '',
          wildTotal: (document.querySelector('#calc-wild-total') || {}).textContent || '',
          decimalFrom: (document.querySelector('#calc-decimal-from-ip') || {}).textContent || '',
          decimalTo: (document.querySelector('#calc-decimal-to-ip') || {}).textContent || ''
        };
      };
      const subnet = measure();
      document.querySelector('[data-action="tools-tab"][data-tab="wildcard"]').click();
      await window.__U.wait(320);
      const wildcard = measure();
      document.querySelector('[data-action="tools-tab"][data-tab="decimal"]').click();
      await window.__U.wait(320);
      const decimal = measure();
      return { subnet, wildcard, decimal };
    })()`);
    await evaluate('document.querySelector(\'[data-action="tools-tab"][data-tab="subnet"]\').click()');
    await evaluate('window.__U.wait(320)');
    await screenshot('netdeck-calc-subnet.png');
    await evaluate('document.querySelector(\'[data-action="tools-tab"][data-tab="wildcard"]\').click()');
    await evaluate('window.__U.wait(320)');
    await screenshot('netdeck-calc-wildcard.png');
    await evaluate('document.querySelector(\'[data-action="tools-tab"][data-tab="decimal"]\').click()');
    await evaluate('window.__U.wait(320)');
    await screenshot('netdeck-calc-decimal.png');
    record('子网计算器参数与结果分区，主结果和范围卡醒目',
      calcLayout.subnet.sideBySide && calcLayout.subnet.summaryFont >= 28 && calcLayout.subnet.wideSpans &&
      calcLayout.subnet.network === '192.168.1.0', JSON.stringify(calcLayout.subnet));
    record('通配符计算器突出匹配规模并保持地址明细',
      calcLayout.wildcard.sideBySide && calcLayout.wildcard.summaryFont >= 28 &&
      calcLayout.wildcard.wildTotal === '256', JSON.stringify(calcLayout.wildcard));
    record('十进制计算器双向结果使用大字号展示',
      calcLayout.decimal.bigFonts.length === 2 && calcLayout.decimal.bigFonts.every(size => size >= 28) &&
      calcLayout.decimal.decimalFrom === '3,405,803,790' && calcLayout.decimal.decimalTo === '203.0.113.14',
      JSON.stringify(calcLayout.decimal));
    record('三种计算器在桌面宽度下均无页面横向溢出',
      [calcLayout.subnet, calcLayout.wildcard, calcLayout.decimal].every(item => item.overflow <= 1),
      JSON.stringify([calcLayout.subnet.overflow, calcLayout.wildcard.overflow, calcLayout.decimal.overflow]));
    await client.send('Emulation.clearDeviceMetricsOverride');

    /* ---------------------------------- service catalog and server counters */
    const svcCount = await evaluate(`(async () => {
      await window.__U.hash('#/services');
      const st = window.IPOP.state;
      const backup = st.services;
      const backupSelected = st.selectedService;
      const backupLogs = st.serviceLogs;
      const backupQuick = st.quickActions;
      const source = id => backup.find(s => s.id === id);
      const server = source('tcp') || { id: 'tcp', name: 'TCP 服务', role: 'server', status: 'stopped', config: {} };
      const lanim = Object.assign({}, server, { id: 'lanim', name: '局域网通讯', lanIM: true, status: 'running' });
      const tcp = Object.assign({}, server, { id: 'tcp', status: 'running' });
      const udp = Object.assign({}, source('udp') || server, { id: 'udp', status: 'stopped' });
      const client = Object.assign({}, source('tcp-client') || server, { id: 'tcp-client', role: 'client', status: 'running' });
      const probe = Object.assign({}, source('ping') || server, { id: 'ping', role: 'probe', status: 'running' });
      st.services = [lanim, tcp, udp, client, probe];
      st.selectedService = 'lanim';
      st.serviceLogs = {};
      st.quickActions = window.MOCK.QUICK_ACTION_DEFAULTS.slice();
      window.IPOP.render();
      await window.__U.wait(250);
      const ids = Array.from(document.querySelectorAll('[data-action="select-service"]')).map(el => el.dataset.id);
      const active = document.querySelector('.service-option.active');
      const header = document.querySelector('#view .page-actions .chip');
      const footer = document.querySelector('#view .card-foot');
      const total = document.querySelector('[data-role="services-total-count"]');
      const overviewRow = Array.from(document.querySelectorAll('#view .info-row')).find(row => {
        const k = row.querySelector('.k'); return k && k.textContent.trim() === '运行服务';
      });
      const out = {
        ids,
        active: active ? active.dataset.id : '',
        header: header ? header.textContent.replace(/\\s+/g, ' ').trim() : '',
        footer: footer ? footer.textContent.replace(/\\s+/g, ' ').trim() : '',
        total: total ? total.textContent.trim() : '',
        overview: overviewRow ? overviewRow.querySelector('.v').textContent.trim() : ''
      };
      await window.__U.hash('#/overview');
      await window.__U.wait(250);
      const quickService = document.querySelector('.action-tile[data-nav="services"] .action-tile-sub');
      out.overviewQuick = quickService ? quickService.textContent.trim() : '';
      st.services = backup;
      st.selectedService = backupSelected;
      st.serviceLogs = backupLogs;
      st.quickActions = backupQuick;
      window.IPOP.render();
      return out;
    })()`);
    record('调试服务目录隐藏局域网通讯且选中项安全回退',
      svcCount.ids.join(',') === 'tcp,udp,tcp-client,ping' && svcCount.active === 'tcp', JSON.stringify(svcCount));
    record('调试服务运行计数仅统计可见服务端',
      svcCount.header === '1 / 2 个服务运行中' && svcCount.footer === '1 运行中 · 1 未运行' &&
        svcCount.total === '2' && svcCount.overview === '1 / 2 个', JSON.stringify(svcCount));
    record('工作台调试服务计数与调试页一致且排除客户端/探测/局域网通讯',
      svcCount.overviewQuick === '1 个服务运行中', JSON.stringify(svcCount));

    /* ------------------------------------------- debug service config page */
    const svcCfg = await evaluate(`(async () => {
      await window.__U.hash('#/services');
      const pick = async id => {
        document.querySelector('.service-option[data-id="' + id + '"]').click();
        await window.__U.wait(340);
      };
      const hintOf = field => {
        const el = document.querySelector('[data-field-wrap="' + field + '"] [data-role="field-issue"]');
        return el ? el.textContent.replace(/\\s+/g, ' ').trim() : '';
      };
      const strip = () => document.querySelector('[data-role="svc-check"]').textContent.replace(/\\s+/g, ' ').trim();
      const titles = scope => Array.from(document.querySelectorAll(scope + ' .fieldset-title'))
        .map(t => t.textContent.replace(/\\s+/g, ' ').trim());
      const openCfg = async id => {
        const btn = document.querySelector('[data-action="open-service-config"][data-id="' + id + '"]');
        if (!btn) return 'missing';
        btn.click();
        await window.__U.wait(340);
        return document.querySelector('[data-service-config-modal="' + id + '"]') ? 'open' : 'no-modal';
      };
      const closeCfg = async () => {
        const btn = document.querySelector('.modal-foot [data-action="close-modal"]');
        if (btn) { btn.click(); await window.__U.wait(300); }
      };
      const save = async () => {
        document.getElementById('toast-root').innerHTML = '';
        await window.__U.wait(1100);
        const node = document.querySelector('.card-actions-row [data-role="svc-autosave"]');
        return [node ? node.textContent.replace(/\\s+/g, ' ').trim() : ''];
      };

      await pick('tcp');
      const panelGroups = titles('#view');
      const tcpModal = await openCfg('tcp');
      const modalGroups = titles('[data-service-config-modal]');
      await closeCfg();
      const groups = panelGroups.concat(modalGroups);
      const okStrip = strip();
      const portInput = '[data-role="svc-field"][data-field="port"]';
      const portBefore = window.IPOP.state.services.find(s => s.id === 'tcp').port;
      await window.__U.setVal(portInput, '70000');
      const bad = {
        strip: strip(),
        hint: hintOf('port'),
        invalid: document.querySelector(portInput).classList.contains('invalid')
      };
      const rejectToasts = await save();
      const rejected = {
        kept: document.querySelector(portInput).value,
        enginePort: window.IPOP.state.services.find(s => s.id === 'tcp').port,
        hint: hintOf('port')
      };
      await window.__U.setVal(portInput, String(portBefore));
      const acceptToasts = await save();

      await pick('tcp-client');
      await window.__U.setVal('[data-role="svc-field"][data-field="target"]', 'not_a_host!!');
      const clientHint = hintOf('target');
      await window.__U.setVal('[data-role="svc-field"][data-field="target"]', '127.0.0.1');
      const stoppedBtn = document.querySelector('[data-action="svc-send"][data-id="tcp-client"]');
      const sendUi = {
        present: !!stoppedBtn,
        disabled: !!(stoppedBtn && stoppedBtn.disabled),
        status: (window.IPOP.state.services.find(s => s.id === 'tcp-client') || {}).status || '',
        hint: (Array.from(document.querySelectorAll('#view .help-text')).map(e => e.textContent).find(t => /立即发送/.test(t)) || '').replace(/\\s+/g, ' ').trim()
      };

      await pick('dhcp');
      const dhcpHint = hintOf('poolStart');

      await pick('ftp');
      const ftpModal = await openCfg('ftp');
      const pwd = '[data-role="ftp-user"][data-ufield="password"][data-index="0"]';
      const typeBefore = document.querySelector(pwd).type;
      document.querySelector('[data-action="ftp-pass-toggle"]').click();
      await window.__U.wait(320);
      const typeReveal = document.querySelector(pwd).type;
      const revealOn = !!document.querySelector('[data-action="ftp-pass-toggle"].on');
      document.querySelector('[data-action="ftp-pass-toggle"]').click();
      await window.__U.wait(320);
      const typeBack = document.querySelector(pwd).type;
      document.querySelector('[data-action="ftp-user-add"]').click();
      await window.__U.wait(320);
      await window.__U.setVal('[data-role="ftp-user"][data-ufield="password"][data-index="1"]', 'temp123');
      const anonRowHint = hintOf('users');
      document.querySelector('[data-action="ftp-user-remove"][data-index="1"]').click();
      await window.__U.wait(320);
      await closeCfg();

      return {
        groups, okStrip, portBefore, bad, rejectToasts, rejected, acceptToasts,
        clientHint, dhcpHint, typeBefore, typeReveal, typeBack, revealOn, anonRowHint,
        tcpModal, ftpModal, panelGroups, modalGroups, sendUi,
        enginePortAfter: window.IPOP.state.services.find(s => s.id === 'tcp').port
      };
    })()`);
    record('调试服务配置页按编号分组并给出体检结论',
      /监听 · net\.createServer/.test(svcCfg.groups.join('|')) && /数据与日志/.test(svcCfg.groups.join('|')) &&
      /配置检查通过/.test(svcCfg.okStrip),
      JSON.stringify({ groups: svcCfg.groups, strip: svcCfg.okStrip }));
    record('服务配置改为摘要 + 弹窗，其余分组收进弹窗',
      svcCfg.tcpModal === 'open' && svcCfg.ftpModal === 'open' &&
      svcCfg.panelGroups.some(t => /监听/.test(t)) && !svcCfg.panelGroups.some(t => /数据与日志/.test(t)) &&
      svcCfg.modalGroups.some(t => /数据与日志/.test(t)),
      JSON.stringify({ tcpModal: svcCfg.tcpModal, ftpModal: svcCfg.ftpModal, panel: svcCfg.panelGroups, modal: svcCfg.modalGroups }));
    record('端口越界即时标红并说明引擎边界',
      svcCfg.bad.invalid && /1–65535/.test(svcCfg.bad.hint) && /需要修正/.test(svcCfg.bad.strip),
      JSON.stringify(svcCfg.bad));
    record('越界配置被拦截且不写入引擎',
      svcCfg.rejectToasts.some(t => t.indexOf('未保存') >= 0) &&
      svcCfg.rejected.kept === '70000' && svcCfg.rejected.enginePort === svcCfg.portBefore &&
      /1–65535/.test(svcCfg.rejected.hint),
      JSON.stringify({ status: svcCfg.rejectToasts, rejected: svcCfg.rejected }));
    record('修正后的配置可以正常保存',
      svcCfg.enginePortAfter === svcCfg.portBefore &&
      !svcCfg.acceptToasts.some(t => t.indexOf('未保存') >= 0),
      JSON.stringify({ port: svcCfg.enginePortAfter, status: svcCfg.acceptToasts }));
    record('客户端目标地址非法时提示合法格式', /主机名/.test(svcCfg.clientHint), JSON.stringify(svcCfg.clientHint));
    record('客户端未启动时「立即发送」不再置灰且提示会自动启动后发送',
      svcCfg.sendUi.present && svcCfg.sendUi.status === 'stopped' && !svcCfg.sendUi.disabled &&
      /会自动按当前配置启动/.test(svcCfg.sendUi.hint),
      JSON.stringify(svcCfg.sendUi));
    record('DHCP 空地址池在字段上直接提示', /地址池起始地址/.test(svcCfg.dhcpHint), JSON.stringify(svcCfg.dhcpHint));
    record('FTP 账号密码可切换明文查看',
      svcCfg.typeBefore === 'password' && svcCfg.typeReveal === 'text' &&
      svcCfg.revealOn && svcCfg.typeBack === 'password',
      JSON.stringify({ before: svcCfg.typeBefore, reveal: svcCfg.typeReveal, back: svcCfg.typeBack }));
    record('缺用户名的 FTP 账号行提示会被忽略', /没有用户名/.test(svcCfg.anonRowHint), JSON.stringify(svcCfg.anonRowHint));

    /* --------------------------------- WEB 服务：HTTP 文件共享配置页 */
    const shareCfg = await evaluate(`(async () => {
      await window.__U.hash('#/services');
      document.querySelector('.service-option[data-id="web"]').click();
      await window.__U.wait(360);
      const hintOf = field => {
        const el = document.querySelector('[data-field-wrap="' + field + '"] [data-role="field-issue"]');
        return el ? el.textContent.replace(/\\s+/g, ' ').trim() : '';
      };
      const strip = () => document.querySelector('[data-role="svc-check"]').textContent.replace(/\\s+/g, ' ').trim();
      const titles = scope => Array.from(document.querySelectorAll(scope + ' .fieldset-title'))
        .map(t => t.textContent.replace(/\\s+/g, ' ').trim());
      const openCfg = async id => {
        const btn = document.querySelector('[data-action="open-service-config"][data-id="' + id + '"]');
        if (!btn) return 'missing';
        btn.click();
        await window.__U.wait(340);
        return document.querySelector('[data-service-config-modal="' + id + '"]') ? 'open' : 'no-modal';
      };
      const summaryRow = label => {
        const row = Array.from(document.querySelectorAll('[data-role="svc-summary"] .info-row'))
          .find(r => r.querySelector('.k') && r.querySelector('.k').textContent.trim() === label);
        return row ? row.querySelector('.v').textContent.replace(/\\s+/g, ' ').trim() : '';
      };
      const save = async () => {
        document.getElementById('toast-root').innerHTML = '';
        const btn = document.querySelector('.modal-foot [data-action="save-service-config"]');
        if (btn) btn.click();
        await window.__U.wait(900);
        const node = document.querySelector('.modal-foot [data-role="svc-autosave"]') ||
          document.querySelector('#view .card-actions-row [data-role="svc-autosave"]');
        return [node ? node.textContent.replace(/\\s+/g, ' ').trim() : ''];
      };
      /* 改一次草稿就整页重渲染，节点会被换掉，所以每次都重新查再点。 */
      const tick = async sel => {
        const el = document.querySelector(sel);
        if (!el) return 'missing:' + sel;
        el.click();
        await window.__U.wait(300);
        return 'ok';
      };
      const engine = () => window.IPOP.state.services.find(s => s.id === 'web');
      const fieldCount = f => document.querySelectorAll('[data-role="svc-field"][data-field="' + f + '"]').length;

      const panelGroups = titles('#view');
      const webModal = await openCfg('web');
      const modalGroups = titles('[data-service-config-modal]');
      const groups = panelGroups.concat(modalGroups);
      const summaryBefore = summaryRow('允许上传');
      const wanted = ['root', 'port', 'auto', 'sessionMinutes', 'allowGuest', 'allowWrite', 'allowDelete',
        'title', 'notice', 'listing', 'thumbnails', 'filterMode', 'filterRules', 'dirDownload', 'deleteMode', 'certFile', 'keyFile'];
      const missing = wanted.filter(f => fieldCount(f) !== 1);
      const indexField = fieldCount('index');
      const guestBoxes = document.querySelectorAll('[data-role="share-guest-right"]').length;
      const bindSelect = document.querySelectorAll('[data-role="svc-bind-select"][data-id="web"]').length;
      const addrCells = Array.from(document.querySelectorAll('#view table.data tbody td.mono')).map(td => td.textContent.trim());
      const shareBind = String((engine().config || {}).bind || '0.0.0.0').trim();
      const shareAll = !shareBind || shareBind === '0.0.0.0' || shareBind === '::';
      const wantV6 = shareBind === '::' || shareBind === '';
      const hostIps = [];
      if (!shareAll) hostIps.push(shareBind);
      (window.IPOP.state.adapters || []).forEach(a => {
        if (!shareAll || shareBind === '0.0.0.0') {
          (a.ipv4 || []).forEach(r => { const ip = String((r && r.ip) || r || '').trim(); if (ip && ip !== '—') hostIps.push(ip); });
        }
        if (shareAll && wantV6) {
          (a.ipv6List || []).forEach(r => { const ip = String((r && r.ip) || '').trim().replace(/%.*$/, ''); if (ip && !/^fe80:/i.test(ip)) hostIps.push(ip); });
        }
      });
      const shareHostname = String((window.IPOP.state.system || {}).hostname || '').trim();
      const openFolder = document.querySelectorAll('[data-action="open-folder"][data-id="web"]').length;
      const panelHasAccounts = !!document.querySelector('#view [data-role="share-user"]');

      await tick('[data-action="share-user-add"]');
      const nameBox = '[data-role="share-user"][data-ufield="name"][data-index="0"]';
      const passBox = '[data-role="share-user"][data-ufield="password"][data-index="0"]';
      await window.__U.setVal(passBox, 'smoke-pass-1');
      const noNameHint = hintOf('users');
      await window.__U.setVal(nameBox, 'smoke');
      const passMasked = document.querySelector(passBox).type;
      await tick('[data-action="share-pass-toggle"][data-index="0"]');
      const passShown = document.querySelector(passBox).type;
      await tick('[data-action="share-pass-toggle"][data-index="0"]');
      /* 账号勾了上传、全局开关却是关的：界面必须说明这条权限不会生效。 */
      await tick('[data-role="share-right"][data-index="0"][data-right="put"]');
      await tick('[data-role="svc-field"][data-field="allowWrite"]');
      const vetoHint = hintOf('allowWrite');
      const vetoSummary = summaryRow('允许上传');
      await tick('[data-role="svc-field"][data-field="allowWrite"]');
      const summaryAfter = summaryRow('允许上传');
      await tick('[data-role="share-right"][data-index="0"][data-right="put"]');
      await tick('[data-role="share-guest-right"][data-right="del"]');
      const guestRisk = hintOf('allowGuest');
      await tick('[data-role="share-guest-right"][data-right="del"]');

      await window.__U.setVal('[data-role="svc-field"][data-field="filterRules"]', 'not-an-ip');
      const aclHint = hintOf('filterRules');
      const aclInvalid = document.querySelector('[data-role="svc-field"][data-field="filterRules"]').classList.contains('invalid');
      const rulesBefore = engine().config.filterRules || '';
      const rejectToasts = await save();
      const rejectKeptModal = !!document.querySelector('[data-service-config-modal]');
      const rulesAfter = engine().config.filterRules || '';
      await window.__U.setVal('[data-role="svc-field"][data-field="filterRules"]', '192.168.1.0/24');
      const aclOk = hintOf('filterRules');
      /* 弹窗打开期间自动保存必须暂停：合法草稿等满一个防抖周期也不写引擎。 */
      await window.__U.wait(1200);
      const rulesHeld = engine().config.filterRules || '';
      const heldModal = !!document.querySelector('[data-service-config-modal]');
      await window.__U.setVal('[data-role="svc-field"][data-field="filterRules"]', '');
      await window.__U.setVal('[data-role="svc-field"][data-field="filterMode"]', 'white');
      const emptyWhite = hintOf('filterRules');
      await window.__U.setVal('[data-role="svc-field"][data-field="filterMode"]', 'off');

      await window.__U.setVal('[data-role="svc-field"][data-field="certFile"]', '/tmp/only-cert.pem');
      const tlsHint = hintOf('certFile');
      const tlsToasts = await save();
      await window.__U.setVal('[data-role="svc-field"][data-field="certFile"]', '');

      await tick('[data-action="share-user-remove"][data-index="0"]');
      const cleanToasts = await save();
      const cleanModalAfterSave = !!document.querySelector('[data-service-config-modal]');

      await openCfg('web');
      await tick('[data-action="share-user-add"]');
      const imeName = document.querySelector(nameBox);
      imeName.value = 'change-only';
      imeName.dispatchEvent(new Event('change', { bubbles: true }));
      const changeNameHint = hintOf('users');
      const imePass = document.querySelector(passBox);
      imePass.value = 'autofill-pass-1';
      const accountToasts = await save();
      const accountSaved = (engine().config.users || []).some(u => u.name === 'change-only' && u.hasPassword);
      const accountSavedModal = !!document.querySelector('[data-service-config-modal]');
      await openCfg('web');
      await tick('[data-action="share-user-remove"][data-index="0"]');
      const finalToasts = await save();
      const modalAfterSave = !!document.querySelector('[data-service-config-modal]');

      return {
        groups, missing, guestBoxes, bindSelect, addrCells, hostIps, shareHostname, openFolder, noNameHint,
        passMasked, passShown, guestRisk, vetoHint, aclHint, aclInvalid, aclOk,
        rulesBefore, rulesAfter, rulesHeld, heldModal, rejectToasts, emptyWhite, tlsHint, tlsToasts,
        indexField, cleanToasts, cleanModalAfterSave, changeNameHint, accountToasts, accountSaved,
        accountSavedModal, finalToasts, usersLeft: (engine().config.users || []).length, strip: strip(),
        webModal, panelGroups, modalGroups, panelHasAccounts, summaryBefore, vetoSummary,
        summaryAfter, rejectKeptModal, modalAfterSave
      };
    })()`);
    const groupTags = shareCfg.groups.map(t => (t.match(/^(\d+)/) || [])[1]).filter(Boolean).join(',');
    record('WEB 共享配置分为面板首组 + 弹窗其余分组',
      groupTags === '01,02,03,04,05,06' &&
      shareCfg.panelGroups.some(t => /共享目录与监听/.test(t)) && shareCfg.panelGroups.some(t => /访问地址/.test(t)) &&
      shareCfg.modalGroups.some(t => /账户控制/.test(t)) && shareCfg.modalGroups.some(t => /页面定制/.test(t)) &&
      shareCfg.modalGroups.some(t => /地址过滤/.test(t)),
      JSON.stringify({ groupTags, panel: shareCfg.panelGroups.map(g => g.slice(0, 24)), modal: shareCfg.modalGroups.map(g => g.slice(0, 24)) }));
    record('共享面板不再拉长：账号表与访问地址留在页面上',
      shareCfg.webModal === 'open' && !shareCfg.panelHasAccounts && shareCfg.openFolder === 1,
      JSON.stringify({ modal: shareCfg.webModal, panelAccounts: shareCfg.panelHasAccounts, openFolder: shareCfg.openFolder }));
    record('配置摘要跟随弹窗内的草稿实时变化',
      shareCfg.summaryBefore === '是' && shareCfg.vetoSummary === '否' && shareCfg.summaryAfter === '是',
      JSON.stringify({ before: shareCfg.summaryBefore, veto: shareCfg.vetoSummary, after: shareCfg.summaryAfter }));
    record('弹窗显式保存：校验失败保持打开，保存成功后关闭弹窗',
      shareCfg.rejectKeptModal && !shareCfg.modalAfterSave,
      JSON.stringify({ rejected: shareCfg.rejectKeptModal, afterSave: shareCfg.modalAfterSave }));
    record('弹窗打开期间暂停自动保存，合法草稿也不落盘',
      shareCfg.rulesHeld === shareCfg.rulesBefore && shareCfg.heldModal,
      JSON.stringify({ held: shareCfg.rulesHeld, before: shareCfg.rulesBefore, modal: shareCfg.heldModal }));
    record('共享配置字段、绑定地址与访客三权限全部渲染',
      shareCfg.missing.length === 0 && shareCfg.guestBoxes === 3 &&
      shareCfg.bindSelect === 1 && shareCfg.openFolder === 1,
      JSON.stringify({ missing: shareCfg.missing, guestBoxes: shareCfg.guestBoxes, bindSelect: shareCfg.bindSelect }));
    record('共享页列出本机全部访问地址（含主机名，无占位地址）',
      shareCfg.addrCells.some(v => /^https?:\/\/127\.0\.0\.1:\d+\/$/.test(v)) &&
      shareCfg.addrCells.every(v => v.indexOf('本机地址') < 0) &&
      shareCfg.hostIps.every(ip => shareCfg.addrCells.some(v => v.indexOf(ip) >= 0)) &&
      (!shareCfg.shareHostname || shareCfg.addrCells.some(v => v.indexOf(shareCfg.shareHostname) >= 0)),
      JSON.stringify({ cells: shareCfg.addrCells, hostIps: shareCfg.hostIps, hostname: shareCfg.shareHostname }));
    record('共享账号只填密码时提示会被忽略，口令默认掩码可切换明文',
      /忽略/.test(shareCfg.noNameHint) && shareCfg.passMasked === 'password' && shareCfg.passShown === 'text',
      JSON.stringify({ noName: shareCfg.noNameHint, masked: shareCfg.passMasked, shown: shareCfg.passShown }));
    record('全局开关一票否决与访客删除风险都在字段上标明',
      /全局/.test(shareCfg.vetoHint) && /不会生效/.test(shareCfg.vetoHint) && /访客可删除/.test(shareCfg.guestRisk),
      JSON.stringify({ veto: shareCfg.vetoHint, guest: shareCfg.guestRisk }));
    record('非法过滤规则即时标红且保存被拦截',
      /无法识别/.test(shareCfg.aclHint) && shareCfg.aclInvalid &&
      shareCfg.rejectToasts.some(t => t.indexOf('未保存') >= 0) &&
      shareCfg.rulesAfter === shareCfg.rulesBefore && !shareCfg.aclOk,
      JSON.stringify({ hint: shareCfg.aclHint, status: shareCfg.rejectToasts, before: shareCfg.rulesBefore, after: shareCfg.rulesAfter }));
    record('白名单为空与证书只填一半都当场提示并拒绝保存',
      /白名单为空/.test(shareCfg.emptyWhite) && /同时填写/.test(shareCfg.tlsHint) &&
      shareCfg.tlsToasts.some(t => t.indexOf('未保存') >= 0),
      JSON.stringify({ white: shareCfg.emptyWhite, tls: shareCfg.tlsHint, status: shareCfg.tlsToasts }));
    record('首页文件字段已移除，选好文件夹即用内置列表渲染',
      shareCfg.indexField === 0 && /内置列表/.test(shareCfg.groups.join('|')),
      JSON.stringify({ indexField: shareCfg.indexField }));
    record('共享账号补提交 change 且保存前同步自动填充值后可成功添加',
      !/没有用户名/.test(shareCfg.changeNameHint) && shareCfg.accountSaved && !shareCfg.accountSavedModal &&
      !shareCfg.accountToasts.some(t => t.indexOf('未保存') >= 0),
      JSON.stringify({ hint: shareCfg.changeNameHint, status: shareCfg.accountToasts, saved: shareCfg.accountSaved, modal: shareCfg.accountSavedModal }));
    record('共享页恢复干净配置后体检通过',
      !shareCfg.finalToasts.some(t => t.indexOf('未保存') >= 0) && shareCfg.usersLeft === 0 &&
      /配置检查通过/.test(shareCfg.strip),
      JSON.stringify({ status: shareCfg.finalToasts, users: shareCfg.usersLeft, strip: shareCfg.strip }));

    /* --------------------------------------- 2.9.7 字号与防横滚全页巡检 */
    const SWEEP_PAGES = ['overview', 'ip-binding', 'routes', 'mac', 'portmap', 'events', 'sessions', 'stats', 'traffic', 'ports', 'capture', 'trace', 'snmp', 'probe', 'tools', 'send', 'speedtest', 'terminal', 'services', 'lanim', 'settings'];
    const WIDTHS = [1280, 1440, 1024];
    const overflowReport = [];
    const fontReport = [];
    for (const width of WIDTHS) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      for (const page of SWEEP_PAGES) {
        await evaluate('window.__U.hash("#/' + page + '")');
        await evaluate('window.__U.wait(240)');
        const m = await evaluate(`(() => {
          const doc = document.documentElement;
          const view = document.querySelector('#view');
          const pageOverflow = doc.scrollWidth - window.innerWidth;
          const viewOverflow = view ? view.scrollWidth - view.clientWidth : 0;
          let minFont = 99;
          const walker = document.createTreeWalker(view || document.body, NodeFilter.SHOW_ELEMENT);
          let node;
          while ((node = walker.nextNode())) {
            const el = node;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') continue;
            let hasText = false;
            for (const child of el.childNodes) { if (child.nodeType === 3 && child.textContent.trim()) { hasText = true; break; } }
            if (!hasText) continue;
            const fs = parseFloat(cs.fontSize);
            if (fs > 0 && fs < minFont) minFont = fs;
          }
          return { pageOverflow, viewOverflow, minFont: minFont === 99 ? null : minFont };
        })()`);
        overflowReport.push({ width, page, pageOverflow: m.pageOverflow, viewOverflow: m.viewOverflow });
        if (width === 1440 && m.minFont != null) fontReport.push({ page, minFont: m.minFont });
      }
    }
    await client.send('Emulation.clearDeviceMetricsOverride');
    const overflowBad = overflowReport.filter(r => r.pageOverflow > 1 || r.viewOverflow > 1);
    record('全部页面在 1280/1440/1024 宽度下无横向溢出', overflowBad.length === 0, JSON.stringify(overflowBad.slice(0, 10)));
    const fontBad = fontReport.filter(r => r.minFont < 11);
    record('全部页面正文最小字号不低于 11px', fontBad.length === 0, JSON.stringify(fontBad.slice(0, 10)));

    /* --------------------------------------- 通用长列表分页 */
    await evaluate(`(() => {
      const st = window.IPOP.state;
      const base = (st.routes && st.routes[0]) ? st.routes[0] : { dest: '10.0.0.0', mask: '255.255.255.0', gateway: '10.0.0.1', iface: '以太网', metric: 25, type: '静态', state: 'up' };
      const rows = [];
      for (let i = 0; i < 60; i++) rows.push(Object.assign({}, base, { id: 'pg-' + i, dest: '10.' + Math.floor(i / 256) + '.' + (i % 256) + '.0', gateway: '10.0.0.' + (i % 250 + 1) }));
      st.routes = rows;
      st.listPage = st.listPage || {}; st.listPage.routes = 1;
      st.settings = st.settings || {}; st.settings.listPageSize = st.settings.listPageSize || {}; delete st.settings.listPageSize.routes;
      window.IPOP.navigate('routes');
      return true;
    })()`);
    await evaluate('window.__U.wait(320)');
    const pg1 = await evaluate(`(() => {
      const pager = document.querySelector('.pager[data-pager="routes"]');
      const rows = document.querySelectorAll('#view table.data tbody tr').length;
      return { hasPager: !!pager, rows, page: window.IPOP.state.listPage.routes, info: pager ? pager.querySelector('.pager-info').textContent : '' };
    })()`);
    record('长路由列表渲染分页器并默认每页 25 条', pg1.hasPager && pg1.rows === 25 && pg1.page === 1, JSON.stringify(pg1));
    await evaluate('document.querySelector(\'.pager[data-pager="routes"] [data-action="list-page"][data-page="next"]\').click()');
    await evaluate('window.__U.wait(260)');
    const pg2 = await evaluate(`(() => {
      const pager = document.querySelector('.pager[data-pager="routes"]');
      return { page: window.IPOP.state.listPage.routes, info: pager ? pager.querySelector('.pager-info').textContent : '' };
    })()`);
    record('分页器下一页推进到第 2 页', pg2.page === 2 && /第 2/.test(pg2.info), JSON.stringify(pg2));
    await evaluate(`(() => { const sel = document.querySelector('.pager[data-pager="routes"] select[data-role="list-page-size"]'); sel.value = '50'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await evaluate('window.__U.wait(260)');
    const pg3 = await evaluate(`(() => {
      const rows = document.querySelectorAll('#view table.data tbody tr').length;
      let stored = {}; try { stored = JSON.parse(localStorage.getItem('ipop-list-page-size') || '{}'); } catch (e) {}
      return { rows, size: window.IPOP.state.settings.listPageSize.routes, page: window.IPOP.state.listPage.routes, stored: stored.routes };
    })()`);
    record('切换每页 50 条即时生效并持久化、页码归 1', pg3.rows === 50 && pg3.size === 50 && pg3.page === 1 && pg3.stored === 50, JSON.stringify(pg3));

    /* ---------------------------------- 关于页的 GitHub 更新入口 */
    const gh = await evaluate(`(async () => {
      const st = window.IPOP.state;
      const backupRepo = window.NETDECK_GITHUB_REPO;
      await window.__U.hash('#/settings');
      st.settingsTab = 'about';
      window.IPOP.render();
      await window.__U.wait(220);
      const read = () => {
        const titles = Array.from(document.querySelectorAll('#view .settings-section-title')).map(el => el.textContent.trim());
        const links = Array.from(document.querySelectorAll('#view .settings-section a[href]')).map(a => ({
          href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'),
          text: a.textContent.trim()
        }));
        const section = Array.from(document.querySelectorAll('#view .settings-section')).filter(sec => {
          const t = sec.querySelector('.settings-section-title');
          return t && t.textContent.indexOf('更新与源码') >= 0;
        })[0];
        return {
          titles: titles,
          links: links,
          sub: section && section.querySelector('.settings-section-sub') ? section.querySelector('.settings-section-sub').textContent.trim() : '',
          note: section && section.querySelector('.mini-note') ? section.querySelector('.mini-note').textContent.trim() : '',
          version: section ? ((section.textContent.match(/当前版本 v[^ ·]+/) || [''])[0]) : '',
          external: links.filter(a => /^https:\\/\\//.test(a.href)).map(a => a.target + '|' + a.rel)
        };
      };
      const show = async repo => {
        window.NETDECK_GITHUB_REPO = repo;
        window.IPOP.render();
        await window.__U.wait(200);
        return read();
      };
      const unset = await show('');
      const sloppy = await show('github.com/example-org/NetDeck/');
      const plain = await show('https://github.com/example-org/netdeck');
      window.NETDECK_GITHUB_REPO = backupRepo;
      window.IPOP.render();
      await window.__U.wait(200);
      const restored = read();
      await window.__U.hash('#/overview');
      return { shipped: String(backupRepo || '').trim(), unset: unset, sloppy: sloppy, plain: plain, restored: restored };
    })()`);
    const ghLinks = href => gh[href].links;
    const linkTo = (href, sub) => ghLinks(sub).find(a => a.href === href);
    const ghOnly = sub => ghLinks(sub).map(a => a.href).filter(href => href.indexOf('github.com') >= 0);
    record('未配置仓库地址时关于页不渲染 GitHub 入口（不留死链）',
      !gh.unset.titles.includes('更新与源码') &&
      gh.unset.titles.includes('软件作者') && gh.unset.titles.includes('鸣谢'),
      JSON.stringify(gh.unset.titles));
    record('关于页默认入口指向已公布仓库，且仓库与 Releases 两个链接都在',
      gh.shipped === 'https://github.com/netglimmer/NetDeck' &&
      !!linkTo('https://github.com/netglimmer/NetDeck', 'restored') &&
      !!linkTo('https://github.com/netglimmer/NetDeck/releases', 'restored'),
      JSON.stringify({ shipped: gh.shipped, restored: ghLinks('restored').map(a => a.href) }));
    record('配置仓库后关于页给出仓库与 Releases 两个入口',
      gh.sloppy.titles.includes('更新与源码') &&
      !!linkTo('https://github.com/example-org/NetDeck', 'sloppy') &&
      !!linkTo('https://github.com/example-org/NetDeck/releases', 'sloppy'),
      JSON.stringify(ghLinks('sloppy').map(a => a.href)));
    record('仓库地址写法被归一化（补 https、去尾斜杠、大小写按填写）',
      ghOnly('sloppy').length === 2 &&
      ghOnly('sloppy').every(href => /^https:\/\/github\.com\/example-org\/NetDeck(\/releases)?$/.test(href)) &&
      ghOnly('plain').indexOf('https://github.com/example-org/netdeck/releases') >= 0,
      JSON.stringify({ sloppy: ghOnly('sloppy'), plain: ghOnly('plain') }));
    record('GitHub 入口说明更新请到 GitHub 获取最新版本并核对校验和',
      /GitHub/.test(gh.sloppy.sub) && /最新版本/.test(gh.sloppy.sub) && /SHA256SUMS/.test(gh.sloppy.sub) &&
      /SHA256SUMS/.test(gh.sloppy.note) && !/检查更新|当前已是最新/.test(gh.sloppy.sub + gh.sloppy.note),
      JSON.stringify({ sub: gh.sloppy.sub.slice(0, 120), note: gh.sloppy.note.slice(0, 90) }));
    record('关于页外链一律新窗口 + noopener',
      gh.sloppy.external.length === gh.sloppy.links.filter(a => /^https:\/\//.test(a.href)).length &&
      gh.sloppy.external.every(pair => pair === '_blank|noopener'),
      JSON.stringify(gh.sloppy.external));
    record('GitHub 区块显示当前版本号且不含任何测试环境地址',
      /^当前版本 v/.test(gh.plain.version) &&
      !/172\.16\.|192\.168\.|10\.\d+\.\d+\.\d+/.test(gh.plain.sub + gh.plain.note + JSON.stringify(gh.plain.links)),
      JSON.stringify(gh.plain.version));

    record('渲染过程无 JS 异常', exceptions.length === 0, exceptions.join(' | '));
    record('控制台无错误输出', consoleErrors.length === 0, consoleErrors.join(' | '));
  } finally {
    killApp();
    await sleep(400);
  }
  console.log('\nUI_SMOKE_RESULTS total=' + results.length + ' failed=' + failCount);
  process.exitCode = failCount ? 1 : 0;
}

main().catch(err => {
  console.error('UI_SMOKE_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
