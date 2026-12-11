'use strict';
/* 2.9.7 全页 UI 优化视觉验收：深浅两主题下截取关键页面，确认字号、留白与防横滚效果。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron'].find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9421);
const PROFILE = process.env.IPOP_UI_PROFILE || path.join(os.tmpdir(), 'netdeck-ui-shots-profile');
const OUTDIR = process.env.SHOT_DIR || path.resolve(__dirname, 'shots-2.9.7');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES = ['overview', 'ip-binding', 'routes', 'mac', 'portmap', 'events', 'sessions', 'stats', 'traffic', 'ports', 'capture', 'trace', 'snmp', 'probe', 'tools', 'send', 'speedtest', 'terminal', 'services', 'lanim', 'settings'];

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(OUTDIR, { recursive: true });
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, APP_DIR];
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY ? args.slice(1) : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, { env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
  const log = fs.createWriteStream(path.join(OUTDIR, 'app.log'), { flags: 'w' });
  child.stdout.pipe(log); child.stderr.pipe(log);
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    const evaluate = async expr => {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      return res.result && res.result.value;
    };
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) { ready = await evaluate('!!window.IPOP && !!document.querySelector("#view .page")'); if (!ready) await sleep(250); }
    if (!ready) throw new Error('app not ready');
    await evaluate(`window.__U={wait:ms=>new Promise(r=>setTimeout(r,ms||250)),hash:async h=>{location.hash=h;await window.__U.wait(420);}};true`);
    for (const theme of ['dark', 'light']) {
      await evaluate(`document.documentElement.setAttribute('data-theme','${theme}');try{localStorage.setItem('netdeck-theme','${theme}')}catch(e){};true`);
      await sleep(200);
      for (const page of PAGES) {
        await evaluate('window.__U.hash("#/' + page + '")');
        await sleep(120);
        const overflow = await evaluate('document.documentElement.scrollWidth - window.innerWidth');
        const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(OUTDIR, theme + '-' + page + '.png');
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        console.log((overflow > 1 ? 'OVERFLOW ' : 'ok ') + theme + '/' + page + ' overflow=' + overflow);
      }
    }
    await client.send('Emulation.clearDeviceMetricsOverride');
    console.log('SHOTS_DONE ' + OUTDIR);
  } finally {
    killApp();
    await sleep(400);
  }
}
main().catch(err => { console.error('SHOTS_FATAL', err && err.stack ? err.stack : err); process.exit(2); });