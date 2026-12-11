'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const cdp = require('./cdp-client.js');
const { Store } = require('../../netdeck/desktop/real/store');
const { ServiceManager } = require('../../netdeck/desktop/real/services');

const CHROME = process.env.NETDECK_CHROMIUM || 'chromium';
const results = [];
const errors = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 220) : ''));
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
  if (process.env.NETDECK_TEST_CHROMIUM === '0') {
    console.log('SKIP http-share-ui-test: NETDECK_TEST_CHROMIUM=0');
    return;
  }
  const probe = spawnSync(CHROME, ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    if (process.env.NETDECK_TEST_CHROMIUM === '1') throw probe.error || new Error('Chromium is required');
    console.log('SKIP http-share-ui-test: Chromium not available');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-ui-'));
  const root = path.join(dir, 'shared');
  const profile = path.join(dir, 'chrome-profile');
  fs.mkdirSync(root);
  for (let i = 1; i <= 55; i++) {
    fs.writeFileSync(path.join(root, 'file-' + String(i).padStart(3, '0') + '.txt'), 'item ' + i);
  }
  const store = new Store(dir);
  const services = new ServiceManager({ dataDir: dir, store });
  const port = await freePort();
  services.setConfig('web', { root, port, bind: '127.0.0.1', allowGuest: true, title: '共享分页回归' });
  await services.start('web');
  const debugPort = await freePort();
  const url = 'http://127.0.0.1:' + port + '/';
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + profile,
    '--window-size=1440,900', url
  ], { stdio: 'ignore' });
  let client;
  try {
    const target = await cdp.attachPage(debugPort, '127.0.0.1:' + port);
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        errors.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        errors.push('console: ' + (msg.params.args || []).map(a => a.value || a.description || '').join(' '));
      }
    });
    const ev = async expression => {
      const r = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
      return r.result && r.result.value;
    };
    const state = () => ev(`(() => {
      const rows = Array.from(document.querySelectorAll('#files tbody tr[data-n]'));
      const visible = rows.filter(tr => !tr.classList.contains('hide'));
      return {
        visible: visible.map(tr => tr.getAttribute('data-n')),
        info: (document.getElementById('share-page-info') || {}).textContent || '',
        size: (document.getElementById('share-page-size') || {}).value || '',
        stored: localStorage.getItem('nd.share.pageSize'),
        pagerHidden: !!(document.getElementById('share-pager') || {}).hidden,
        prevDisabled: !!(document.getElementById('share-prev') || {}).disabled,
        nextDisabled: !!(document.getElementById('share-next') || {}).disabled,
        topCount: document.querySelectorAll('#share-top,.back-top').length,
        searchInHead: !!document.querySelector('.head-tools #q'),
        searchInToolbar: !!document.querySelector('.file-tools #q'),
        scrollY: window.scrollY,
        hint: (document.getElementById('q-hint') || {}).textContent || ''
      };
    })()`);
    /* 满屏 55 行 + 玻璃样式在机器负载高时会渲染得比固定延时慢；以前这里写死 wait(500)，
       整套回归并发跑时就出现过“列表还没出来就点下一页”的假失败。改成等真实节点出现。 */
    const poll = async (expression, timeout) => {
      const deadline = Date.now() + (timeout || 20000);
      while (Date.now() < deadline) {
        if (await ev(expression)) return true;
        await wait(150);
      }
      return false;
    };
    const ready = async (count, timeout) => await poll(
      'document.querySelectorAll(\'#files tbody tr[data-n]:not(.hide)\').length >= ' + (count || 1), timeout || 20000);
    const reload = async () => {
      await client.send('Page.navigate', { url });
      await ready(1);
    };

    await ready(20);
    const initial = await state();
    record('共享目录默认每页 20 项并显示分页状态',
      initial.visible.length === 20 && initial.size === '20' && initial.stored === '20' &&
      !initial.pagerHidden && initial.prevDisabled && !initial.nextDisabled && /1 \/ 3/.test(initial.info),
      JSON.stringify(initial));

    await ev(`document.getElementById('share-next').click()`);
    const second = await state();
    record('下一页显示第 21–40 项且边界按钮正确',
      second.visible.length === 20 && second.visible[0] === 'file-021.txt' &&
      second.visible[19] === 'file-040.txt' && !second.prevDisabled && !second.nextDisabled && /21–40/.test(second.info),
      JSON.stringify(second));

    await ev(`(() => { const el = document.getElementById('share-page-size'); el.value = '10'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const ten = await state();
    record('每页数量可切换为 10 并写入浏览器记忆',
      ten.visible.length === 10 && ten.size === '10' && ten.stored === '10' && ten.visible[0] === 'file-001.txt',
      JSON.stringify(ten));

    await reload();
    const remembered = await state();
    record('刷新目录后仍记住每页 10 项',
      remembered.visible.length === 10 && remembered.size === '10' && remembered.stored === '10',
      JSON.stringify(remembered));

    await ev(`(() => { const el = document.getElementById('q'); el.value = 'file-05'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const searched = await state();
    record('搜索从第一页重新分页并在无需翻页时隐藏分页条',
      searched.visible.length === 6 && searched.pagerHidden && searched.visible[0] === 'file-050.txt' &&
      searched.visible[5] === 'file-055.txt' && /6 \/ 55/.test(searched.hint),
      JSON.stringify(searched));

    await ev(`(() => { const el = document.getElementById('q'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 600, deviceScaleFactor: 1, mobile: false });
    await wait(250);
    const desktop = await ev(`(() => {
      const card = document.querySelector('.card');
      const pager = document.getElementById('share-pager');
      const cs = getComputedStyle(card);
      return {
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '',
        background: cs.backgroundImage,
        bodyBackground: getComputedStyle(document.body).backgroundImage,
        glass: cs.getPropertyValue('--glass').trim(),
        tableBackdrop: getComputedStyle(document.querySelector('.table')).backdropFilter || getComputedStyle(document.querySelector('.table')).webkitBackdropFilter || '',
        pagerBackdrop: getComputedStyle(pager).backdropFilter || getComputedStyle(pager).webkitBackdropFilter || '',
        radius: cs.borderRadius,
        searchInHead: !!document.querySelector('.head-tools #q'),
        searchInToolbar: !!document.querySelector('.file-tools #q'),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        visible: Array.from(document.querySelectorAll('#files tbody tr[data-n]')).filter(tr => !tr.classList.contains('hide')).length
      };
    })()`);
    record('桌面端云朵玻璃清晰可见且搜索位于文件工具栏',
      /blur\(26px\)/.test(desktop.backdrop) && /blur\(18px\)/.test(desktop.tableBackdrop) &&
      /255,255,255,\s*\.48\)/.test(desktop.glass) && /radial-gradient/.test(desktop.bodyBackground) &&
      /blur/.test(desktop.pagerBackdrop) && parseFloat(desktop.radius) >= 20 && !desktop.searchInHead && desktop.searchInToolbar &&
      desktop.overflow <= 1 && desktop.visible === 10,
      JSON.stringify(desktop));
    const desktopShot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(os.tmpdir(), 'netdeck-share-desktop.png'), Buffer.from(desktopShot.data, 'base64'));

    await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    const dark = await ev(`(() => { const cs = getComputedStyle(document.querySelector('.card')); return { glass: cs.getPropertyValue('--glass').replace(/\\s/g, ''), color: cs.color, backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '' }; })()`);
    record('深色主题保留独立玻璃底色与对比度', /255,255,255,.09/.test(dark.glass) && /blur/.test(dark.backdrop), JSON.stringify(dark));
    await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

    await ev(`window.scrollTo(0, document.body.scrollHeight)`);
    await wait(300);
    const scrolled = await ev(`(() => ({
      topCount: document.querySelectorAll('#share-top,.back-top').length,
      scrollY: window.scrollY
    }))()`);
    record('桌面端滚动后不渲染返回顶部悬浮按钮',
      scrolled.topCount === 0 && scrolled.scrollY > 0,
      JSON.stringify(scrolled));

    await client.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await wait(300);
    const mobile = await ev(`(() => {
      const row = document.querySelector('#files tbody tr[data-n]');
      const pager = document.getElementById('share-pager').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        rowDisplay: getComputedStyle(row).display,
        pagerLeft: pager.left,
        pagerRight: pager.right,
        viewport: window.innerWidth,
        searchInHead: !!document.querySelector('.head-tools #q'),
        searchInToolbar: !!document.querySelector('.file-tools #q'),
        sortDisplay: getComputedStyle(document.querySelector('.sort-controls')).display,
        visible: Array.from(document.querySelectorAll('#files tbody tr[data-n]')).filter(tr => !tr.classList.contains('hide')).length
      };
    })()`);
    record('移动端分页与卡片列表不溢出且仍显示 10 项',
      mobile.overflow <= 1 && mobile.rowDisplay === 'flex' && mobile.pagerLeft >= 0 && mobile.pagerRight <= mobile.viewport + 1 &&
      !mobile.searchInHead && mobile.searchInToolbar && mobile.sortDisplay === 'flex' && mobile.visible === 10,
      JSON.stringify(mobile));
    await ev(`window.scrollTo(0, 0)`);
    await wait(150);
    const mobileTopShot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(os.tmpdir(), 'netdeck-share-mobile-top.png'), Buffer.from(mobileTopShot.data, 'base64'));

    await ev(`window.scrollTo(0, document.body.scrollHeight)`);
    await wait(300);
    const mobileBottom = await ev(`(() => {
      const pager = document.getElementById('share-pager');
      const pr = pager.getBoundingClientRect();
      const rows = Array.from(document.querySelectorAll('#files tbody tr[data-n]')).filter(tr => !tr.classList.contains('hide'));
      const actions = rows.flatMap(tr => Array.from(tr.querySelectorAll('td.act .btn')));
      return {
        topCount: document.querySelectorAll('#share-top,.back-top').length,
        actionCount: actions.length,
        minActionHeight: Math.min(...actions.map(btn => btn.getBoundingClientRect().height)),
        actionsInside: actions.every(btn => {
          const r = btn.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth + 1;
        }),
        pagerInside: pr.left >= 0 && pr.right <= innerWidth + 1
      };
    })()`);
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(os.tmpdir(), 'netdeck-share-mobile.png'), Buffer.from(shot.data, 'base64'));
    record('移动端无返回顶部按钮且分页与文件操作可点击、不溢出',
      mobileBottom.topCount === 0 && mobileBottom.actionCount > 0 && mobileBottom.minActionHeight >= 36 &&
      mobileBottom.actionsInside && mobileBottom.pagerInside,
      JSON.stringify(mobileBottom));

    record('共享页运行期间无 JS 异常或控制台错误', errors.length === 0, errors.join(' | '));
  } finally {
    if (client) client.close();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { chrome.kill('SIGKILL'); } catch (e) {}
        }, 2000);
        chrome.once('exit', () => { clearTimeout(timer); resolve(); });
        try { chrome.kill('SIGTERM'); } catch (e) {}
      });
    }
    try { await services.stop('web'); } catch (e) {}
    await wait(250);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (err) {
      console.log('WARN temporary profile cleanup failed: ' + (err && err.message || err));
    }
  }
  const failed = results.filter(item => !item.ok).length;
  console.log('\nHTTP_SHARE_UI_RESULTS total=' + results.length + ' failed=' + failed);
  process.exitCode = failed ? 1 : 0;
})().catch(err => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
});
