'use strict';
/* Browser-level regression for the 2.4.8 renderer fix: an untouched draft row
   keeps the adapter's mask, so "no IP typed" used to be judged as a malformed
   address and blocked 应用地址变更 for the rows the user did fill in. Blank
   rows must now be skipped silently, in any position.
   Usage: node defects-248-ui-test.js [path-to-offline.html] */
const { spawn } = require('child_process');
const fs = require('fs');
const cdp = require('./cdp-client.js');

const VERSION = require('../../netdeck/package.json').version;
const FILE = process.argv[2] || require('node:path').resolve(__dirname, '../../release/NetDeck-' + VERSION + '-offline.html');
const PORT = Number(process.argv[3] || 9398);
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
    '--user-data-dir=/tmp/defects-248-chrome',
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
  const click = async sel => ev('(async () => { const el = document.querySelector(' + JSON.stringify(sel) + '); if (!el) return "missing"; el.click(); await new Promise(r => setTimeout(r, 400)); return "ok"; })()');
  const setVal = async (sel, value) => ev('(async () => { const el = document.querySelector(' + JSON.stringify(sel) + '); if (!el) return "missing"; el.value = ' + JSON.stringify(String(value)) + '; el.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 150)); return "ok"; })()');

  await wait(1200);
  await hash('#/ip-binding');

  const draftCount = () => ev('document.querySelectorAll(\'[data-role="bind-draft-ip"]\').length');
  const applyButton = () => ev('(document.querySelector(\'[data-action="bind-apply"]\') || {}).textContent');
  const systemIps = () => ev('(() => { const out = []; document.querySelectorAll(\'.addr-row\').forEach(row => { const n = row.querySelector(\'input[readonly]\'); if (n) out.push(n.value); }); return out; })()');
  const clearToasts = () => ev('document.querySelectorAll(\'.toast\').forEach(n => n.remove()); "ok"');
  const toastTitles = () => ev('Array.from(document.querySelectorAll(\'.toast .toast-title\')).map(n => n.textContent.trim())');

  const before = await systemIps();
  record('IP 绑定页在离线预览中已列出本机地址', Array.isArray(before) && before.length > 0, JSON.stringify(before));

  /* ---- 空白草稿行夹在已填行中间 ---- */
  await click('[data-action="bind-add-draft"]');
  await setVal('[data-role="bind-draft-ip"][data-index="0"]', '192.168.77.10');
  await click('[data-action="bind-add-draft"]');
  await setVal('[data-role="bind-draft-ip"][data-index="1"]', '192.168.77.11');
  await click('[data-action="bind-add-draft"]');
  const rows = await draftCount();
  const label = await applyButton();
  record('第三行留空时应用按钮只统计已填地址',
    rows === 3 && typeof label === 'string' && /2 项/.test(label), JSON.stringify({ rows, label }));
  const maskKept = await ev('(() => { const n = document.querySelector(\'[data-role="bind-draft-mask"][data-index="2"]\'); return n ? n.value : null; })()');
  record('空白草稿行仍带着预填掩码（正是旧版卡住的原因）',
    typeof maskKept === 'string' && /^\d/.test(maskKept), String(maskKept));

  await clearToasts();
  await click('[data-action="bind-apply"]');
  const titles = await toastTitles();
  record('留空草稿行不再让已填地址应用失败',
    Array.isArray(titles) && titles.includes('地址已加入') && !titles.some(t => /格式无效|掩码无效|地址重复/.test(t)),
    JSON.stringify(titles));
  const afterRows = await draftCount();
  const after = await systemIps();
  const added = Array.isArray(after) && Array.isArray(before) ? after.filter(ip => !before.includes(ip)) : [];
  record('应用后只写入用户填写的两个地址',
    afterRows === 0 && added.length === 2 && added.includes('192.168.77.10') && added.includes('192.168.77.11'),
    JSON.stringify({ drafts: afterRows, added }));
  const blankIps = await ev('Array.from(document.querySelectorAll(\'.addr-row input[readonly]\')).filter(n => !String(n.value).trim()).length');
  record('空白草稿行没有被写成空地址条目', blankIps === 0, String(blankIps));

  /* ---- 空白行在最前面：跳过与顺序无关 ---- */
  await click('[data-action="bind-add-draft"]');
  await click('[data-action="bind-add-draft"]');
  await setVal('[data-role="bind-draft-ip"][data-index="1"]', '192.168.77.12');
  await clearToasts();
  await click('[data-action="bind-apply"]');
  const titles2 = await toastTitles();
  const after2 = await systemIps();
  const added2 = Array.isArray(after2) ? after2.filter(ip => !after.includes(ip)) : [];
  record('空白行排在前面时同样被跳过',
    Array.isArray(titles2) && titles2.includes('地址已加入') && added2.length === 1 && added2[0] === '192.168.77.12',
    JSON.stringify({ titles: titles2, added: added2 }));

  /* ---- 全空草稿：仍然是明确的“没有待应用”，不是格式报错 ---- */
  await click('[data-action="bind-add-draft"]');
  const emptyButton = await ev('(document.querySelector(\'[data-action="bind-apply"]\') || {}).disabled');
  await clearToasts();
  await click('[data-action="bind-apply"]');
  const titles3 = await toastTitles();
  record('只有空白草稿时按钮禁用且不产生地址',
    emptyButton === true && Array.isArray(titles3) && !titles3.some(t => /格式无效/.test(t)),
    JSON.stringify({ disabled: emptyButton, titles: titles3 }));

  record('页面无脚本异常', errors.length === 0, errors.slice(0, 3).join(' | '));

  try { chrome.kill('SIGKILL'); } catch (e) { /* ignore */ }
  const failed = results.filter(r => !r.ok).length;
  console.log('\nDEFECTS_248_UI_RESULTS total=' + results.length + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('248 ui test crashed:', err && (err.stack || err.message));
  process.exit(1);
});
