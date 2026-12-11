'use strict';
/* 玻璃拟态主题的实机截图取样：把深/浅两套主题的主要页面与浮层各截一张，
   供人工核对“卡片悬浮在渐变背景之上、模糊的是背后的背景而不是盒子自己”。
   这个脚本只做取样与少量硬性检查（blur 是否真的生效），不参与 CI 断言。

   用法：
     IPOP_ELECTRON=/path/to/electron node build/tests/glass-shot.js
     IPOP_SHOT_DIR=/tmp/glass-shots IPOP_SHOT_PAGES=overview,ports node ...
*/
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9395);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-glass-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-glass.log';
const SHOT_DIR = process.env.IPOP_SHOT_DIR || '/tmp/ipop-glass-shots';
const PAGES = (process.env.IPOP_SHOT_PAGES || '').split(',').filter(Boolean);

const DEFAULT_SHOTS = [
  ['dark', 'overview', '#/overview'],
  ['dark', 'ports', '#/ports'],
  ['dark', 'routes', '#/routes'],
  ['dark', 'ip-binding', '#/ip-binding'],
  ['dark', 'send', '#/send'],
  ['dark', 'settings', '#/settings'],
  ['dark', 'speedtest', '#/speedtest'],
  ['dark', 'lanim', '#/lanim'],
  ['light', 'overview', '#/overview'],
  ['light', 'ports', '#/ports'],
  ['light', 'routes', '#/routes'],
  ['light', 'ip-binding', '#/ip-binding'],
  ['light', 'send', '#/send'],
  ['light', 'settings', '#/settings'],
  ['light', 'speedtest', '#/speedtest'],
  ['light', 'lanim', '#/lanim']
];

const UTIL = `
  window.__G = {
    wait: ms => new Promise(r => setTimeout(r, ms || 300)),
    hash: async h => { location.hash = h; await window.__G.wait(700); },
    theme: async t => {
      /* 走真实入口：设置页 → 外观 → 主题按钮，顺带验证偏好写入。 */
      location.hash = '#/settings';
      await window.__G.wait(500);
      const tab = document.querySelector('[data-action="settings-tab"][data-tab="appearance"]');
      if (tab) { tab.click(); await window.__G.wait(400); }
      const btn = document.querySelector('[data-action="set-theme"][data-theme="' + t + '"]');
      if (btn) { btn.click(); await window.__G.wait(600); }
      return (document.documentElement.getAttribute('data-theme') || '') + '|' +
        (getComputedStyle(document.querySelector('.card')).backdropFilter || 'none');
    },
    click: async (sel, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.click();
      await window.__G.wait(ms == null ? 500 : ms);
      return 'ok';
    },
    /* 硬性检查：卡片/侧栏/弹窗必须真的带背景模糊，圆角与边框符合规范。 */
    audit: () => {
      const nodes = { card: '#view .card', sidebar: '.sidebar', titlebar: '.titlebar' };
      const out = {};
      Object.keys(nodes).forEach(key => {
        const el = document.querySelector(nodes[key]);
        if (!el) { out[key] = null; return; }
        const cs = getComputedStyle(el);
        out[key] = {
          blur: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
          radius: cs.borderTopLeftRadius,
          border: cs.borderTopWidth + ' ' + cs.borderTopColor,
          bg: cs.backgroundColor
        };
      });
      out.shellGradient = /gradient/.test(getComputedStyle(document.querySelector('.app-shell')).backgroundImage);
      out.innerBlur = Array.from(document.querySelectorAll('#view .card .card'))
        .filter(el => { const v = getComputedStyle(el).backdropFilter || 'none'; return v.indexOf('blur') !== -1; }).length;
      return out;
    }
  };
  true;
`;

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  process.on('SIGINT', () => { killApp(); process.exit(130); });

  let client = null;
  const problems = [];
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    async function evaluate(expr) {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    }
    async function shot(file) {
      const png = await client.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOT_DIR, file), Buffer.from(png.data, 'base64'));
      console.log('SHOT ' + file + ' (' + Math.round(fs.statSync(path.join(SHOT_DIR, file)).size / 1024) + ' KB)');
    }
    let ready = false;
    for (let i = 0; i < 90 && !ready; i++) {
      ready = await evaluate(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`);
      if (!ready) await new Promise(r => setTimeout(r, 400));
    }
    if (!ready) throw new Error('应用未就绪，见 ' + OUT);
    await evaluate(UTIL);

    const wanted = DEFAULT_SHOTS.filter(row => !PAGES.length || PAGES.indexOf(row[2].replace('#/', '')) !== -1 || PAGES.indexOf(row[1]) !== -1);
    let lastTheme = null;
    for (const row of wanted) {
      const theme = row[0], name = row[1], hash = row[2];
      if (theme !== lastTheme) {
        const blur = await evaluate(`window.__G.theme(${JSON.stringify(theme)})`);
        console.log('THEME ' + theme + ' card backdrop-filter=' + blur);
        lastTheme = theme;
      }
      await evaluate(`window.__G.hash(${JSON.stringify(hash)})`);
      /* 设置页要停在“常规”标签才能看到流量单位与本机数据两块。 */
      if (name === 'settings') await evaluate(`window.__G.click('[data-action="settings-tab"][data-tab="general"]', 700)`);
      const audit = await evaluate(`window.__G.audit()`);
      if (!audit.card) problems.push(name + '/' + theme + ': 页面没有 .card');
      else if (/blur\(\s*\d/.test(audit.card.blur)) problems.push(name + '/' + theme + ': 常驻卡片仍带背景模糊（应已降本） → ' + audit.card.blur);
      if (audit.sidebar && /blur\(\s*\d/.test(audit.sidebar.blur)) problems.push(name + '/' + theme + ': 侧栏仍带背景模糊（应已降本） → ' + audit.sidebar.blur);
      if (!audit.shellGradient) problems.push(name + '/' + theme + ': 背景不是渐变');
      if (audit.innerBlur > 0) problems.push(name + '/' + theme + ': 卡片内部还套了一层模糊 (' + audit.innerBlur + ')');
      await shot(theme + '-' + name + '.png');
    }

    /* 浮层取样：局域网扫描弹窗、命令面板、主地址编辑弹窗，验证遮罩与弹窗层次。 */
    await evaluate(`window.__G.theme('dark')`);
    await evaluate(`window.__G.hash('#/lanim')`);
    await evaluate(`window.__G.click('[data-action="lanim-scan-open"]', 800)`);
    await shot('dark-modal-lanim.png');
    await evaluate(`window.__G.click('[data-action="close-modal"]', 400)`);
    await evaluate(`window.__G.hash('#/overview')`);
    await evaluate(`(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      await window.__G.wait(700);
    })()`);
    await shot('dark-palette.png');
    await evaluate(`(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await window.__G.wait(300);
    })()`);
    await evaluate(`window.__G.hash('#/ip-binding')`);
    await evaluate(`window.__G.click('[data-action="bind-primary-edit"]', 700)`);
    await shot('dark-editor.png');
  } finally {
    if (client) client.close();
    killApp();
  }
  await new Promise(r => setTimeout(r, 400));
  console.log('\nSHOTS_DIR ' + SHOT_DIR);
  if (problems.length) {
    problems.forEach(p => console.log('PROBLEM ' + p));
    console.error('GLASS_SHOTS_FAILED ' + problems.length);
    process.exit(1);
  }
  console.log('GLASS_SHOTS_OK');
}

main().catch(err => {
  console.error('GLASS_SHOTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
