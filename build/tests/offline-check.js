'use strict';
/* Offline single-file preview check: load the built HTML in headless Chromium,
   assert it renders every page, stays clearly labelled as a browser preview,
   and throws no JS errors. */
const { spawn } = require('child_process');
const fs = require('fs');
const cdp = require('./cdp-client.js');

const VERSION = require('../../netdeck/package.json').version;
const FILE = process.argv[2] || require('node:path').resolve(__dirname, '../../release/NetDeck-' + VERSION + '-offline.html');
const PORT = Number(process.argv[3] || 9391);
const results = [];
const errors = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 180) : ''));
}

(async () => {
  if (!fs.existsSync(FILE)) throw new Error('missing file ' + FILE);
  const chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=/tmp/offline-chrome-profile',
    '--allow-file-access-from-files',
    'file://' + FILE
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const logFile = fs.createWriteStream('/tmp/offline-chrome.log', { flags: 'w' });
  chrome.stdout.pipe(logFile); chrome.stderr.pipe(logFile);
  process.on('exit', () => { try { chrome.kill('SIGKILL'); } catch (e) {} });

  const target = await cdp.attachPage(PORT, 'offline');
  const client = await cdp.connect(target.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  client.on(msg => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('console: ' + (msg.params.args || []).map(a => a.value || a.description || '').join(' '));
    }
  });
  const ev = async expr => {
    const r = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return 'EVAL ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };

  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    try { ready = await ev(`document.readyState === 'complete' && !!window.IPOP && !!document.querySelector('#view .page')`) === true; } catch (e) {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!ready) throw new Error('offline preview did not become ready');
  await ev(`new Promise(r => setTimeout(r, 900))`);
  const title = await ev(`document.title`);
  record('离线预览标题标注预览', /离线预览/.test(String(title)), title);
  record('无 ipopReal 桥（浏览器模式）', await ev(`window.ipopReal === undefined`) === true);
  const pill = await ev(`(document.querySelector('#mode-pill')||{}).textContent`);
  record('标题栏显示浏览器演示', /浏览器演示/.test(String(pill)), pill);
  const adapter = await ev(`Array.from(document.querySelectorAll('[data-role="overview-adapter"] option')).map(o => o.textContent.trim())`);
  record('演示数据在吞吐卡提供样例接口且被标注',
    Array.isArray(adapter) && adapter.length >= 2 && /全部非回环接口/.test(String(adapter[0])) && adapter.some(t => /I219-V|以太网/.test(t)),
    (adapter || []).join(' | '));

  const pages = await ev(`(async () => {
    const ids = ['overview','ip-binding','routes','mac','portmap','stats','traffic','ports','capture','terminal','services','send','tools','settings'];
    const bad = [];
    for (const id of ids) {
      location.hash = '#/' + id;
      await new Promise(r => setTimeout(r, 260));
      const view = document.querySelector('#view');
      if (!view || view.children.length === 0) bad.push(id + ':empty');
      else if (view.textContent.length < 60) bad.push(id + ':short');
    }
    return bad; })()`);
  record('全部 14 个页面在预览中可渲染', Array.isArray(pages) && pages.length === 0, JSON.stringify(pages));

  const svc = await ev(`(async () => { location.hash = '#/services'; await new Promise(r => setTimeout(r, 320));
    const ids = Array.from(document.querySelectorAll('[data-action="select-service"]')).map(b => b.dataset.id);
    const ftp = ids.indexOf('ftp') !== -1;
    document.querySelector('[data-action="select-service"][data-id="ftp"]').click();
    await new Promise(r => setTimeout(r, 260));
    const cfgBtn = document.querySelector('[data-action="open-service-config"][data-id="ftp"]');
    const summary = !!document.querySelector('[data-role="svc-summary"]');
    if (cfgBtn) { cfgBtn.click(); await new Promise(r => setTimeout(r, 420)); }
    const hasUsers = !!document.querySelector('[data-service-config-modal] [data-role="ftp-user"]');
    const hasAdd = !!document.querySelector('[data-service-config-modal] [data-action="ftp-user-add"]');
    const close = document.querySelector('.modal-foot [data-action="close-modal"]');
    if (close) { close.click(); await new Promise(r => setTimeout(r, 320)); }
    return { ids: ids, ftpUsers: hasUsers, ftpAdd: hasAdd, cfgButton: !!cfgBtn, summary: summary,
      clientSplit: ids.indexOf('tcp-client') !== -1 && ids.indexOf('udp-client') !== -1 }; })()`);
  record('预览同样展示 FTP 账号与 TCP/UDP 客户端形态',
    !!(svc && svc.ftpUsers && svc.ftpAdd && svc.clientSplit), JSON.stringify(svc && svc.ids));
  record('预览中服务配置同样收进按钮弹窗',
    !!(svc && svc.cfgButton && svc.summary && svc.ftpUsers && svc.ftpAdd),
    JSON.stringify(svc && { btn: svc.cfgButton, summary: svc.summary, users: svc.ftpUsers, add: svc.ftpAdd }));

  const modalSave = await ev(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const rootSel = '[data-service-config-modal] [data-role="svc-field"][data-field="root"]';
    const sel = document.querySelector('[data-action="select-service"][data-id="tftp"]');
    if (sel) { sel.click(); await wait(300); }
    const openModal = async () => {
      const btn = document.querySelector('[data-action="open-service-config"][data-id="tftp"]');
      if (!btn) return false;
      btn.click(); await wait(420); return true;
    };
    if (!(await openModal())) return { err: 'no-open' };
    const out = { saveBtn: !!document.querySelector('.modal-foot [data-action="save-service-config"]') };
    const setRoot = async value => {
      const el = document.querySelector(rootSel);
      if (!el) return false;
      el.value = value; el.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(260); return true;
    };
    const rootValue = () => { const el = document.querySelector(rootSel); return el ? el.value : null; };
    out.before = rootValue();
    await setRoot('/tmp/nd-preview-A');
    await wait(1200);
    out.heldStatus = (document.querySelector('.modal-foot [data-role="svc-autosave"]') || {}).textContent || '';
    const saveBtn = document.querySelector('.modal-foot [data-action="save-service-config"]');
    if (saveBtn) saveBtn.click();
    await wait(600);
    out.closedAfterSave = !document.querySelector('[data-service-config-modal]');
    out.toast = (document.querySelector('#toast-root .toast') || {}).textContent || '';
    await openModal();
    out.savedShown = rootValue();
    await setRoot('/tmp/nd-preview-B');
    const close = document.querySelector('.modal-foot [data-action="close-modal"]');
    if (close) close.click();
    await wait(420);
    await openModal();
    out.discardedShown = rootValue();
    await setRoot(out.before || '');
    const save2 = document.querySelector('.modal-foot [data-action="save-service-config"]');
    if (save2) save2.click();
    await wait(500);
    return out; })()`);
  record('预览弹窗显式保存：草稿不落盘、保存生效、关闭丢弃',
    !!(modalSave && modalSave.saveBtn && /未保存/.test(modalSave.heldStatus) &&
      modalSave.closedAfterSave && /演示|已保存/.test(modalSave.toast) &&
      modalSave.savedShown === '/tmp/nd-preview-A' && modalSave.discardedShown === '/tmp/nd-preview-A'),
    JSON.stringify(modalSave));

  const pickers = await ev(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const out = {};
    for (const id of ['ftp', 'tftp', 'web', 'syslog']) {
      const sel = document.querySelector('[data-action="select-service"][data-id="' + id + '"]');
      if (sel) { sel.click(); await wait(300); }
      /* FTP/WEB 的目录字段在首组，留在面板内联；TFTP/Syslog 的收进配置弹窗。 */
      const inModal = id === 'tftp' || id === 'syslog';
      if (inModal) {
        const btn = document.querySelector('[data-action="open-service-config"][data-id="' + id + '"]');
        if (!btn) { out[id] = { err: 'no-open' }; continue; }
        btn.click(); await wait(450);
      }
      const field = id === 'syslog' ? 'logFile' : 'root';
      const scope = inModal ? '[data-service-config-modal] ' : '#view ';
      const pick = document.querySelector(scope + '[data-action="choose-service-dir"][data-id="' + id + '"][data-field="' + field + '"]');
      const input = document.querySelector(scope + '[data-role="svc-field"][data-field="' + field + '"]');
      const entry = { btn: !!pick, input: !!input, pickMode: pick ? (pick.getAttribute('data-pick') || 'dir') : '' };
      if (pick && input) {
        const before = input.value;
        const root = document.querySelector('#toast-root'); if (root) root.innerHTML = '';
        pick.click(); await wait(260);
        entry.toast = (document.querySelector('#toast-root .toast') || {}).textContent || '';
        entry.unchanged = input.value === before;
      }
      out[id] = entry;
      if (inModal) {
        const close = document.querySelector('.modal-foot [data-action="close-modal"]');
        if (close) { close.click(); await wait(350); }
      }
    }
    return out; })()`);
  const pickerOk = pickers && ['ftp', 'tftp', 'web', 'syslog'].every(id => {
    const p = pickers[id];
    return p && p.btn && p.input && p.unchanged && /演示/.test(String(p.toast)) &&
      p.pickMode === (id === 'syslog' ? 'file' : 'dir');
  });
  record('FTP/TFTP/WEB/Syslog 路径字段带选择文件夹按钮（预览给演示提示）',
    !!pickerOk, JSON.stringify(pickers));

  const csvImport = await ev(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    location.hash = '#/services'; await wait(320);
    const tp = document.querySelector('[data-action="select-service"][data-id="tcping"]');
    if (!tp) return { err: 'no-tcping' };
    tp.click(); await wait(320);
    const out = { tcpingBtn: !!document.querySelector('[data-action="tcping-import-csv"]') };
    const sel = document.querySelector('[data-action="select-service"][data-id="batchping"]');
    if (!sel) return Object.assign(out, { err: 'no-batchping' });
    sel.click(); await wait(320);
    out.btn = !!document.querySelector('[data-action="batchping-import-csv"]');
    const fileInput = document.querySelector('[data-role="batchping-csv-file"]');
    if (!fileInput) return Object.assign(out, { err: 'no-file-input' });
    const csv = 'target,备注\\n192.168.1.1,ok\\nbad target,x\\n10.0.0.1\\n192.168.1.1,重复\\n192.168.1.20-40,段\\n10.10.10.0/24,网段\\nfe80::1,IPv6\\ngateway.lab.local,主机\\n10.0.0.0/33,坏CIDR\\n';
    const dt = new DataTransfer();
    dt.items.add(new File([csv], 'targets.csv', { type: 'text/csv' }));
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(800);
    const body = document.querySelector('.modal-body');
    out.report = body ? body.textContent.replace(/\\s+/g, ' ') : '';
    out.badRow = body ? Array.from(body.querySelectorAll('tbody tr')).map(tr => Array.from(tr.cells).map(c => c.textContent.trim()).join(' ')).join(' | ') : '';
    const target = document.querySelector('[data-role="batch-targets"]');
    out.target = target ? target.value : null;
    const close = document.querySelector('.modal-foot [data-action="close-modal"]');
    if (close) { close.click(); await wait(350); }
    out.closed = !document.querySelector('.modal-body');
    /* 回到带 port 字段的服务，后面的自动保存演示检查依赖它。 */
    const back = document.querySelector('[data-action="select-service"][data-id="tcp"]');
    if (back) { back.click(); await wait(300); }
    return out; })()`);
  record('批量 Ping 导入 CSV：报告导入/异常/重复，TCPing 不再有导入入口',
    !!(csvImport && csvImport.btn && csvImport.tcpingBtn === false &&
      /成功导入 6 个目标/.test(csvImport.report) &&
      /异常 2 行/.test(csvImport.report) && /重复跳过 1 行/.test(csvImport.report) &&
      /3 bad target,x/.test(csvImport.badRow) && /10 10\.0\.0\.0\/33/.test(csvImport.badRow) &&
      csvImport.target === '192.168.1.1\n10.0.0.1\n192.168.1.20-40\n10.10.10.0/24\nfe80::1\ngateway.lab.local' && csvImport.closed),
    JSON.stringify(csvImport));

  const saveAttempt = await ev(`(async () => { const input = document.querySelector('[data-role="svc-field"][data-field="port"]');
    if (!input) return 'no-field';
    input.value = String(Number(input.value || 0) + 1);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 1200));
    const node = document.querySelector('[data-role="svc-autosave"]');
    return node ? node.textContent : 'no-status'; })()`);
  record('预览中的写操作给出演示说明而非静默成功',
    /演示|仅|不会写入|预览/.test(String(saveAttempt)), String(saveAttempt));

  const lanim = await ev(`(async () => { location.hash = '#/lanim'; await new Promise(r => setTimeout(r, 600));
    const q = s => document.querySelector(s);
    const box = { hash: location.hash,
      selected: window.IPOP && window.IPOP.state && window.IPOP.state.lanimSelected,
      selectedFingerprint: window.IPOP && window.IPOP.state && window.IPOP.state.lanimSelectedFingerprint,
      messagesFor: window.lanIM_messagesFor,
      cachedMessages: Array.isArray(window.lanIM_messages) ? window.lanIM_messages.length : -1,
      contacts: document.querySelectorAll('[data-action="lanim-select-contact"]').length,
      transfers: document.querySelectorAll('.lanim-transfer').length,
      bubbles: document.querySelectorAll('.lanim-bubble').length,
      /* 2.7.14 起「本机名片 / 发现端口 / 共享口令」收进「通讯设置」弹窗：
         用户名要点开弹窗才读得到，顺便确认旧的内联设置块已经不在了。 */
      settingsButton: !!q('[data-action="lanim-settings"]'),
      legacyBar: !!q('.lanim-identity') };
    if (box.settingsButton) { q('[data-action="lanim-settings"]').click(); await new Promise(r => setTimeout(r, 500)); }
    box.modal = !!q('.lanim-set-modal');
    box.username = (q('[data-lanim-username]') || {}).value || '';
    box.receiveDirInput = !!q('[data-lanim-receive-dir]');
    box.receiveDirBtns = !!q('[data-action="lanim-choose-receive-dir"]') && !!q('[data-action="lanim-save-receive-dir"]');
    if (box.modal) { const close = q('[data-action="close-modal"]'); if (close) close.click(); await new Promise(r => setTimeout(r, 300)); }
    box.typeSelect = !!q('[data-lanim-type]');
    box.placeholder = (q('[data-lanim-input]') || {}).placeholder || '';
    box.controls = !!q('[data-action="lanim-send-message"]') && !!q('[data-action="lanim-send-folder"]');
    box.text = (q('#view') || {}).textContent || '';
    const input = q('[data-lanim-input]');
    const root = q('#toast-root');
    if (root) root.innerHTML = '';
    if (input) { input.value = '离线预览测试'; q('[data-action="lanim-send-message"]').click(); }
    await new Promise(r => setTimeout(r, 300));
    const toast = root ? root.querySelector('.toast') : null;
    box.toast = toast ? toast.textContent : '';
    return box; })()`);
  record('局域网通讯页演示数据与控件齐备',
    !!(lanim && lanim.hash === '#/lanim' && lanim.contacts === 3 && lanim.transfers === 1 &&
      lanim.bubbles >= 4 && lanim.settingsButton && lanim.modal && !lanim.legacyBar &&
      lanim.username && lanim.receiveDirInput && lanim.receiveDirBtns && !lanim.typeSelect && lanim.controls &&
      /粘贴/.test(lanim.placeholder) && /拖入/.test(lanim.placeholder)),
    lanim && JSON.stringify({ c: lanim.contacts, t: lanim.transfers, m: lanim.bubbles, u: lanim.username, btn: lanim.settingsButton, modal: lanim.modal, legacy: lanim.legacyBar, selected: lanim.selected, selectedFingerprint: lanim.selectedFingerprint, messagesFor: lanim.messagesFor, cachedMessages: lanim.cachedMessages }));
  record('局域网通讯预览发送给出演示提示',
    /演示|未连接|未启动/.test(String(lanim && lanim.toast)), lanim && lanim.toast);

  const hashReset = await ev(`(async () => { location.hash = '#/nope'; await new Promise(r => setTimeout(r, 300));
    return (document.querySelector('#crumb')||{}).textContent; })()`);
  record('未知路由回落到工作台', /工作台/.test(String(hashReset)), hashReset);

  record('预览加载无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' || '));

  try { client.close(); } catch (e) {}
  try { chrome.kill('SIGKILL'); } catch (e) {}
  logFile.end();
  const failed = results.filter(r => !r.ok);
  console.log('\nOFFLINE_RESULTS total=' + results.length + ' failed=' + failed.length);
  fs.writeFileSync('/tmp/offline-results.json', JSON.stringify({ results, errors }, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch(err => { console.error('OFFLINE_FATAL', err && err.stack ? err.stack : err); process.exit(2); });
