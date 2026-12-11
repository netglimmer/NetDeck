'use strict';
/* 冷启动重复测量：同一份产物连续启动 3 次（首两次清缓存=真实冷启动，
   第三次沿用缓存=日常二次启动），记录窗口可见与首屏真实数据各自的耗时。 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function runOnce(profile, port, label) {
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const t0 = Date.now();
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + port, '--user-data-dir=' + profile, APP_DIR];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1280x800x24'].concat(args), {
    env: Object.assign({}, process.env, { HOME: profile }), stdio: ['ignore', 'pipe', 'pipe'], detached: true
  });
  const logPath = profile + '/app.log';
  const sink = fs.createWriteStream(logPath, { flags: 'w' });
  child.stdout.pipe(sink); child.stderr.pipe(sink);
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { } };
  return cdp.attachPage(port, 'index.html').then(async target => {
    const tPage = Date.now() - t0;
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    const ev = async expr => {
      const r = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      return r.exceptionDetails ? null : r.result && r.result.value;
    };
    let tShell = 0, tData = 0, tRows = 0, info = null;
    for (let i = 0; i < 400; i++) {
      const state = await ev(`({
        shell: document.readyState !== 'loading' && !!document.querySelector('#view'),
        title: (document.querySelector('#view .page-title') || {}).textContent || '',
        rows: document.querySelectorAll('#view .iface-row, #view table.data tbody tr').length,
        body: (document.body || {}).textContent || ''
      })`);
      if (state && state.shell && !tShell) tShell = Date.now() - t0;
      if (state && /真实引擎|引擎离线/.test(state.body) && /网卡|接口/.test(state.body) && !tData) tData = Date.now() - t0;
      if (state && state.rows > 2 && !tRows) tRows = Date.now() - t0;
      if (tRows) break;
      await sleep(50);
    }
    info = await ev(`(async () => {
      const r = await window.ipopReal.invoke('snapshot', {});
      const d = r && r.data ? r.data : {};
      return { cached: d.cached, snapshotAt: d.snapshotAt || 0, startedAt: d.startedAt || 0, adapters: (d.adapters || []).length };
    })()`);
    const engineLog = (fs.existsSync(profile + '/IPOP Studio/logs/engine.log'))
      ? fs.readFileSync(profile + '/IPOP Studio/logs/engine.log', 'utf8').split('\n').filter(l => /ms|start|snapshot|bridge/i.test(l)).slice(0, 12)
      : [];
    kill();
    await sleep(600);
    return { label, pageTargetMs: tPage, shellMs: tShell, dataMs: tData, rowsMs: tRows,
      bridgeToSnapshotMs: info && info.startedAt && info.snapshotAt ? info.snapshotAt - info.startedAt : null, info, engineLog };
  });
}

(async () => {
  const out = [];
  out.push(await runOnce('/tmp/ipop-cold-a', 9421, 'cold #1（无缓存）'));
  await sleep(1200);
  out.push(await runOnce('/tmp/ipop-cold-b', 9422, 'cold #2（无缓存）'));
  await sleep(1200);
  out.push(await runOnce('/tmp/ipop-cold-b', 9423, 'warm（沿用缓存）'));
  console.log(JSON.stringify(out, null, 2));
})().catch(e => { console.error('COLD_PROBE_FAILED ' + (e && e.stack || e)); process.exitCode = 1; });
