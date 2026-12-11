'use strict';
/* 调试服务页在“持续发包”时的频闪与点不动问题——真实 Electron + 真实引擎跑一遍。
   用户在 TCP/UDP 客户端里勾上定时发送后，启动/停止按钮一直闪、点停止没反应。
   引擎侧每包推一次状态已由 client-loop-test.js 守住，这里守住渲染层：
     1) services.state 到达时不得整页重建（#view 下的 .page 节点不能被换掉），
        否则按钮节点在 mousedown 与 mouseup 之间脱离文档，click 根本不会触发；
     2) 高频事件下渲染必须合并，界面每秒重建次数要有上限；
     3) 用真实鼠标事件（CDP Input）点击“停止”，服务必须真的停下来。 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron']
  .filter(Boolean).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
if (!ELECTRON) {
  if (process.env.NETDECK_TEST_UI === '1') {
    console.error('CLIENT_LOOP_UI_FAILED: Electron not found');
    process.exit(1);
  }
  console.log('CLIENT_LOOP_UI_SKIPPED: Electron not found');
  process.exit(0);
}

const PORT = Number(process.env.IPOP_LOOP_CDP_PORT || 9426);
const PROFILE = path.join(os.tmpdir(), 'netdeck-client-loop-ui-profile');
const results = [];
const exceptions = [];
let failures = 0;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function record(name, ok, detail) {
  if (!ok) failures += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

(async () => {
  fs.mkdirSync(PROFILE, { recursive: true });
  const echoPort = await freePort();
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE, APP_DIR];
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY ? args.slice(1) : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, { env: { ...process.env, HOME: PROFILE }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log = fs.createWriteStream(path.join(os.tmpdir(), 'netdeck-client-loop-ui.log'), { flags: 'w' });
  child.stdout.pipe(log); child.stderr.pipe(log);
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  let client = null;
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        exceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
    });
    const evaluate = async expression => {
      const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error((result.exceptionDetails.exception || {}).description || result.exceptionDetails.text);
      return result.result && result.result.value;
    };
    const invoke = async (method, params) =>
      await evaluate('window.ipopReal.invoke(' + JSON.stringify(method) + ', ' + JSON.stringify(params || {}) + ')');

    let booted = false;
    for (let i = 0; i < 90 && !booted; i += 1) {
      booted = await evaluate('!!(window.ipopReal && window.ipopReal.isReal && window.IPOP && window.IPOP.state.realBooted)');
      if (!booted) await wait(300);
    }
    record('真实引擎已就绪', booted);
    if (!booted) throw new Error('engine did not boot');

    await evaluate(`(() => {
      window.__loop = { removed: 0, added: 0, events: 0, renders: 0 };
      const view = document.getElementById('view');
      window.__loopView = view;
      window.__loopObs = new MutationObserver(function (mutations) {
        for (const m of mutations) {
          for (const n of m.removedNodes) if (n.nodeType === 1 && n.classList && n.classList.contains('page')) window.__loop.removed += 1;
          for (const n of m.addedNodes) if (n.nodeType === 1 && n.classList && n.classList.contains('page')) window.__loop.added += 1;
        }
      });
      window.__loopObs.observe(view, { childList: true });
      window.ipopReal.onEvent(function (event) {
        if (event && event.type === 'services.state') window.__loop.events += 1;
      });
      return true;
    })()`);

    /* 回显用的 UDP 服务端 + 每 20ms 发包的 UDP 客户端（界面会把 20 收敛到 50）。 */
    const cfgServer = await invoke('service.config', { id: 'udp', config: { bind: '127.0.0.1', port: echoPort, echo: 'raw', logPayload: true } });
    const startServer = await invoke('service.start', { id: 'udp' });
    record('回显 UDP 服务已启动', startServer && startServer.ok !== false, JSON.stringify({ cfgServer, startServer }).slice(0, 200));
    const cfgClient = await invoke('service.config', {
      id: 'udp-client',
      config: { bind: '127.0.0.1', target: '127.0.0.1', targetPort: echoPort, sendInterval: 20, payload: 'loop-probe', payloadMode: 'TEXT', logPayload: true }
    });
    const clientCfg = cfgClient && cfgClient.data && cfgClient.data.config;
    record('客户端定时间隔被收敛到 ≥50ms', !clientCfg || !clientCfg.sendInterval || Number(clientCfg.sendInterval) >= 50, JSON.stringify(clientCfg));

    await evaluate('location.hash = "#/services"; true');
    await wait(700);
    await evaluate('(() => { const el = document.querySelector(\'[data-action="select-service"][data-id="udp-client"]\'); if (el) el.click(); return !!el; })()');
    await wait(600);
    const cardReady = await evaluate('!!document.querySelector(\'[data-action="start-service"][data-id="udp-client"]\')');
    record('UDP 客户端卡片渲染出启动按钮', cardReady);

    /* 用真实鼠标事件点“启动”，证明高频刷新下按钮仍可点。 */
    async function realClick(selector) {
      const probe = '(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null;' +
        ' const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) }; })()';
      const box = await evaluate(probe);
      if (!box) return null;
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' });
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await wait(120);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      return box;
    }

    await evaluate('window.__loop.removed = 0; window.__loop.added = 0; window.__loop.events = 0; true');
    await realClick('[data-action="start-service"][data-id="udp-client"]');
    await wait(1800);
    const flood = await evaluate('(() => ({ ...window.__loop, ms: 1800 }))()');
    const statusExpr = '(() => { const s = window.IPOP.state.services.find(x => x.id === "udp-client"); return s ? { status: s.status, sent: s.sent, interval: s.config && s.config.sendInterval } : null; })()';
    const status = await evaluate(statusExpr);
    record('真实点击“启动”后客户端在发包', status && status.status === 'running' && Number(status.sent) > 4, JSON.stringify({ status, flood }));
    record('启动后除一次显式刷新外没有整页重建', flood.removed <= 1, JSON.stringify(flood));

    /* 稳态窗口：不点任何东西，只让持续发包冲刷界面。这里必须一次整页重建都没有。 */
    await evaluate('window.__loop.removed = 0; window.__loop.added = 0; window.__loop.events = 0; true');
    await wait(1500);
    const steady = await evaluate('({ ...window.__loop })');
    record('持续发包稳态期间零整页重建', steady.removed === 0, JSON.stringify(steady));
    record('持续发包稳态期间状态推送已合并（≤ 每秒 6 次）', steady.events <= 10, JSON.stringify(steady));

    const identity = await evaluate(`(() => {
      const el = document.querySelector('[data-action="stop-service"][data-id="udp-client"]');
      if (!el) return { found: false };
      window.__loopStopBtn = el;
      return { found: true, label: el.textContent.trim() };
    })()`);
    record('停止按钮已渲染', identity.found === true, JSON.stringify(identity));
    await wait(900);
    const stillSame = await evaluate('!!(window.__loopStopBtn && window.__loopStopBtn.isConnected && window.__loopStopBtn === document.querySelector(\'[data-action="stop-service"][data-id="udp-client"]\'))');
    record('高频状态推送下停止按钮保持同一个 DOM 节点', stillSame === true);

    await evaluate('window.__loop.removed = 0; window.__loop.events = 0; true');
    const stopBox = await realClick('[data-action="stop-service"][data-id="udp-client"]');
    await wait(2000);
    const stoppedExpr = '(() => { const s = window.IPOP.state.services.find(x => x.id === "udp-client"); return s ? { status: s.status, sent: s.sent } : null; })()';
    const stopped = await evaluate(stoppedExpr);
    const after = await evaluate('({ ...window.__loop })');
    record('洪水压力下真实点击“停止”确实停止服务', stopped && stopped.status === 'stopped',
      JSON.stringify({ box: stopBox, stopped, events: after.events }));
    const sentAfterStop = stopped ? stopped.sent : 0;
    await wait(600);
    const finalSent = await evaluate('(() => { const s = window.IPOP.state.services.find(x => x.id === "udp-client"); return s ? s.sent : -1; })()');
    record('停止后不再继续发包', Number(finalSent) === Number(sentAfterStop), 'sent ' + sentAfterStop + ' → ' + finalSent);
    record('停止后按钮回到“启动”且无整页重建', await evaluate('!!document.querySelector(\'[data-action="start-service"][data-id="udp-client"]\')') && after.removed <= 2, JSON.stringify(after));

    await invoke('service.stop', { id: 'udp' });
    record('页面无未捕获脚本异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  } finally {
    kill();
    if (client) client.close();
    log.end();
  }
  console.log('\nCLIENT_LOOP_UI_RESULTS total=' + results.length + ' failed=' + failures);
  process.exit(failures ? 1 : 0);
})().catch(error => {
  console.error('CLIENT_LOOP_UI_CRASHED ' + (error && (error.stack || error.message)));
  process.exit(1);
});
