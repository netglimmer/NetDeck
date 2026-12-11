'use strict';
/* Browser-level regression for the renderer-side fixes in 2.4.6, run against
   the built offline preview (same JS bundle as the desktop renderer):
     - typing into a bind draft enables "应用地址变更" without a re-render
     - 仅 IPv6 route modal defaults the prefix field to 64
     - dual-stack route modal swaps mask/prefix as the target family changes
     - route family filter only exists under IPv4+IPv6
     - service bind helper text follows the protocol stack
   Usage: node defects-246-ui-test.js [path-to-offline.html] */
const { spawn } = require('child_process');
const fs = require('fs');
const cdp = require('./cdp-client.js');

const VERSION = require('../../netdeck/package.json').version;
const FILE = process.argv[2] || require('node:path').resolve(__dirname, '../../release/NetDeck-' + VERSION + '-offline.html');
const PORT = Number(process.argv[3] || 9394);
const results = [];
const errors = [];

function record(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 200)));
}

(async () => {
  if (!fs.existsSync(FILE)) throw new Error('missing file ' + FILE);
  const chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=/tmp/defects-246-chrome',
    '--allow-file-access-from-files',
    'file://' + FILE
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  chrome.stdout.resume();
  chrome.stderr.resume();
  process.on('SIGINT', () => { try { chrome.kill('SIGKILL'); } catch (e) { /* ignore */ } });

  const target = await cdp.attachPage(PORT, 'offline');
  const client = await cdp.connect(target.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  client.on(msg => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
    }
  });
  const ev = async expr => {
    const r = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return 'EVAL ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  const wait = ms => ev('new Promise(r => setTimeout(r, ' + ms + '))');
  const hash = async h => { await ev('location.hash = ' + JSON.stringify(h)); await wait(450); };
  const click = async sel => ev('(async () => { const el = document.querySelector(' + JSON.stringify(sel) + '); if (!el) return "missing"; el.click(); await new Promise(r => setTimeout(r, 350)); return "ok"; })()');
  const setVal = async (sel, value, all) => ev('(async () => { const list = Array.from(document.querySelectorAll(' + JSON.stringify(sel) + ')); const el = ' + (all ? 'list[list.length - 1]' : 'list[0]') + '; if (!el) return "missing"; el.value = ' + JSON.stringify(String(value)) + '; el.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 150)); return "ok"; })()');
  const text = sel => ev('(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.textContent.trim() : null; })()');
  const value = sel => ev('(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.value : null; })()');
  const setStack = async mode => {
    await hash('#/settings');
    await click('[data-action="settings-tab"][data-tab="general"]');
    return click('[data-action="set-ip-stack"][data-mode="' + mode + '"]');
  };

  await wait(1200);

  /* ---- defect 3: draft input enables apply button ---- */
  await hash('#/ip-binding');
  const maskDefaults = await ev(`(async () => {
    const state = window.IPOP.state;
    const adapter = state.adapters.find(item => item.id === state.bindAdapter);
    if (!adapter) return { error: 'no-adapter' };
    const originalMask = adapter.mask;
    adapter.mask = '255.255.255.128';
    document.querySelector('[data-role="bind-adapter"]').dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const result = {
      primary: document.querySelector('[data-role="bind-primary-mask"]').value,
      batch: document.querySelector('[data-role="bind-mask"]').value
    };
    document.querySelector('[data-action="bind-add-draft"]').click();
    await new Promise(r => setTimeout(r, 200));
    result.draft = document.querySelector('[data-role="bind-draft-mask"]').value;
    adapter.mask = originalMask;
    return result;
  })()`);
  record('IP 绑定掩码默认 /24 且不继承网卡 /25',
    maskDefaults && maskDefaults.primary === '255.255.255.0' &&
      maskDefaults.batch === '255.255.255.0' && maskDefaults.draft === '255.255.255.0',
    JSON.stringify(maskDefaults));
  const added = await click('[data-action="bind-add-draft"]');
  record('IP 绑定页可添加草稿地址', added === 'ok', added);
  const typed = await setVal('[data-role="bind-draft-ip"]', '192.168.77.10', true);
  record('草稿地址可输入', typed === 'ok', typed);
  const applyState = await ev('(() => { const b = document.querySelector(\'[data-action="bind-apply"]\'); return b ? { disabled: b.disabled, text: b.textContent.trim() } : null; })()');
  record('输入地址后“应用地址变更”立即可用',
    Boolean(applyState) && applyState.disabled === false && /1 项/.test(applyState.text), JSON.stringify(applyState));
  await setVal('[data-role="bind-draft-ip"]', '', true);
  const applyState2 = await ev('(() => { const b = document.querySelector(\'[data-action="bind-apply"]\'); return b ? { disabled: b.disabled, text: b.textContent.trim() } : null; })()');
  record('清空地址后按钮重新禁用',
    Boolean(applyState2) && applyState2.disabled === true && !/项/.test(applyState2.text), JSON.stringify(applyState2));

  /* ---- defect 6 + 7: IPv6-only route modal + family filter ---- */
  const toV6 = await setStack('v6');
  record('设置页可切到仅 IPv6', toV6 === 'ok', toV6);
  await hash('#/routes');
  const familyV6 = await ev('document.querySelectorAll(\'[data-role="route-family"]\').length');
  record('仅 IPv6 下不显示地址族筛选', familyV6 === 0, String(familyV6));
  const opened = await click('[data-action="add-route"]');
  record('仅 IPv6 下可打开添加路由', opened === 'ok', opened);
  const maskV6 = await value('[data-role="route-mask"]');
  record('仅 IPv6 下前缀字段默认 64', maskV6 === '64', String(maskV6));
  await click('[data-action="close-modal"]');

  /* ---- dual stack: filter visible + dest-driven mask swap ---- */
  await setStack('dual');
  await hash('#/routes');
  const familyOptions = await ev('Array.from(document.querySelectorAll(\'[data-role="route-family"] option\')).map(o => o.textContent.trim())');
  record('双栈下地址族筛选提供三项',
    Array.isArray(familyOptions) && familyOptions.join('|') === 'IPv4+IPv6|仅 IPv4|仅 IPv6', (familyOptions || []).join('|'));
  await click('[data-action="add-route"]');
  await setVal('[data-role="route-dest"]', '2001:db8::');
  const dualMaskV6 = await value('[data-role="route-mask"]');
  await setVal('[data-role="route-dest"]', '10.20.0.0');
  const dualMaskV4 = await value('[data-role="route-mask"]');
  record('双栈下输入 IPv6 目标自动换成前缀 64', dualMaskV6 === '64', String(dualMaskV6));
  record('双栈下改回 IPv4 目标恢复子网掩码', dualMaskV4 === '255.255.255.0', String(dualMaskV4));
  await click('[data-action="close-modal"]');

  /* ---- defect 8: service bind helper text follows the stack ---- */
  await setStack('v6');
  await hash('#/services');
  await click('[data-action="select-service"][data-id="tcp"]');
  const helpV6 = await ev('(() => { const el = Array.from(document.querySelectorAll(".help-text")).find(n => /监听所有/.test(n.textContent)); return el ? el.textContent.trim() : null; })()');
  record('仅 IPv6 下服务绑定帮助文案说明 IPv6',
    typeof helpV6 === 'string' && /仅 IPv6/.test(helpV6) && /:: 监听所有 IPv6 网卡/.test(helpV6), helpV6);
  await setStack('v4');
  await hash('#/services');
  await click('[data-action="select-service"][data-id="tcp"]');
  const helpV4 = await ev('(() => { const el = Array.from(document.querySelectorAll(".help-text")).find(n => /监听所有/.test(n.textContent)); return el ? el.textContent.trim() : null; })()');
  record('仅 IPv4 下服务绑定帮助文案说明 IPv4',
    typeof helpV4 === 'string' && /仅 IPv4/.test(helpV4) && /0\.0\.0\.0 监听所有 IPv4 网卡/.test(helpV4), helpV4);

  record('页面无脚本异常', errors.length === 0, errors.slice(0, 3).join(' | '));

  try { chrome.kill('SIGKILL'); } catch (e) { /* ignore */ }
  const failed = results.filter(r => !r.ok).length;
  console.log('\nDEFECTS_246_UI_RESULTS total=' + results.length + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('UI test crashed:', err && (err.stack || err.message));
  process.exit(1);
});
