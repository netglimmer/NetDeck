'use strict';
/* 焦点身份回归。2.9.14 及以前的 captureFocus 只记 data-role，而服务页每个配置框都是
   data-role="svc-field"，于是任何一次 preserveFocus 重绘都会把焦点还原到第一个同 role 的控件——
   用户看到的就是「点监听端口，光标自己跳到共享目录，端口改不动」，其它服务同理。
   本测试把 22 个页面、17 个服务的内联配置区、以及服务配置弹窗里的每个
   input/select/textarea 都点一遍，逐个数焦点有没有被抢走或丢掉，一个都不许漏。 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
let failures = 0;
function record(name, ok, detail) {
  if (!ok) failures += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail ? '  → ' + String(detail).slice(0, 420) : ''));
}

/* 静态闸门：CI 上没有 Electron，运行时扫描会被跳过，所以先把「只按 data-role 还原焦点」
   这个塌缩写法本身钉死——谁改回一行 role 查询，这里就红。 */
(function staticGate() {
  const src = fs.readFileSync(path.join(APP_DIR, 'js/app.js'), 'utf8');
  const grab = (name) => {
    const at = src.indexOf('function ' + name + '(');
    if (at < 0) return '';
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') { depth -= 1; if (!depth) return src.slice(at, i + 1); }
    }
    return '';
  };
  const capture = grab('captureFocus');
  const resolve = grab('resolveFocus');
  const restore = grab('restoreFocus');
  record('captureFocus 记录了多属性焦点身份', /FOCUS_ATTR_KEYS/.test(capture) && /attrSel/.test(capture) && /rank/.test(capture),
    capture.slice(0, 120));
  record('身份键覆盖 data-field/data-index 等区分位',
    /'data-field'/.test(src.match(/const FOCUS_ATTR_KEYS = \[[^\]]*\]/) ? src.match(/const FOCUS_ATTR_KEYS = \[[^\]]*\]/)[0] : '') &&
    /'data-index'/.test(src.match(/const FOCUS_ATTR_KEYS = \[[^\]]*\]/) ? src.match(/const FOCUS_ATTR_KEYS = \[[^\]]*\]/)[0] : ''),
    (src.match(/const FOCUS_ATTR_KEYS = \[[^\]]*\]/) || [''])[0]);
  record('restoreFocus 不再用单一 data-role 查询', !/querySelector\('\[data-role="'/.test(restore + resolve),
    (restore + resolve).slice(0, 160));
  record('无身份的裸控件按字段序号兜底', /FOCUS_FIELDS/.test(capture) && /ordinal/.test(resolve), resolve.slice(0, 160));
  record('服务配置弹窗还原同样带列号', /keep\.rank/.test(grab('restoreModalField')), grab('restoreModalField').slice(0, 120));
  if (failures) {
    console.log('FOCUS_IDENTITY_UI_FAILED ' + failures + ' static check(s)');
    process.exit(1);
  }
})();

const ELECTRON = [process.env.IPOP_ELECTRON, '/tmp/el45/electron', '/tmp/el/electron']
  .filter(Boolean).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
if (!ELECTRON) {
  if (process.env.NETDECK_TEST_UI === '1') { console.error('FOCUS_IDENTITY_UI_FAILED: Electron not found'); process.exit(1); }
  console.log('FOCUS_IDENTITY_UI_SKIPPED: Electron not found');
  process.exit(0);
}

const PORT = Number(process.env.IPOP_FOCUS_CDP_PORT || 9357);
const PROFILE = path.join(os.tmpdir(), 'netdeck-focus-identity-profile');
const wait = ms => new Promise(done => setTimeout(done, ms));

/* 控件身份 = data-role/data-field/data-index + 标签 + 在同身份控件里的第几个。
   同身份还要分先后，是因为「发包变量」这类模板会重复成排，塌到第一行同样是这个 bug。 */
const PRELUDE = String.raw`
  const FIELDS = 'input:not([type=hidden]), select, textarea';
  const desc = (el) => {
    const d = el.dataset || {};
    return (d.role || '(no-role)') + '/' + (d.field || (d.index != null ? 'i' + d.index : (d.ufield || (el.id || '-')))) + '[' + el.tagName + ']';
  };
  const ident = (el, root) => {
    if (!el || !root.contains || !root.contains(el)) return 'NONE';
    const want = desc(el);
    let mine = -1, seen = 0;
    for (const n of root.querySelectorAll(FIELDS)) {
      if (desc(n) !== want) continue;
      if (n === el) mine = seen;
      seen += 1;
    }
    return want + '@' + (mine < 0 ? seen : mine);
  };
  const pathOf = (el, root) => {
    const steps = [];
    let n = el;
    while (n && n !== root) {
      const parent = n.parentElement;
      if (!parent) return null;
      steps.unshift(Array.prototype.indexOf.call(parent.children, n));
      n = parent;
    }
    return steps.join('>');
  };
  const stepInto = (root, p) => {
    let n = root;
    for (const raw of p.split('>').filter(x => x !== '')) {
      n = n && n.children ? n.children[Number(raw)] : null;
      if (!n) return null;
    }
    return n;
  };
  const sweep = (root, redraw) => {
    const out = { fields: 0, moved: [], lost: [], skipped: 0 };
    const paths = [];
    for (const n of Array.from(root.querySelectorAll(FIELDS))) {
      if (n.disabled) { out.skipped += 1; continue; }
      const p = pathOf(n, root);
      if (p !== null) paths.push(p);
    }
    out.fields = paths.length;
    for (const p of paths) {
      const target = stepInto(root, p);
      if (!target || target.disabled) { out.lost.push('gone ' + p); continue; }
      const want = ident(target, root);
      target.focus();
      if (document.activeElement !== target) { out.skipped += 1; continue; }
      redraw(target);
      const now = document.activeElement;
      if (!now || !root.contains(now)) { out.lost.push(want + ' 焦点被丢弃'); continue; }
      const got = ident(now, root);
      if (got !== want) out.moved.push(want + ' → ' + got);
    }
    return out;
  };
  const view = document.querySelector('#view');
`;

/* 整页重建（patch 失败那条路）与增量 morph（patch 成功那条路）各扫一次。 */
const PAGE_SWEEP = '(() => {' + PRELUDE + String.raw`
  const full = sweep(view, () => window.IPOP.render({ preserveFocus: true }));
  const live = sweep(view, () => window.IPOP.render({ preserveFocus: true, patch: true, live: true }));
  return {
    fields: Math.max(full.fields, live.fields),
    moved: full.moved.concat(live.moved.map(x => 'morph ' + x)),
    lost: full.lost.concat(live.lost.map(x => 'morph ' + x))
  };
})()`;

/* 弹窗：改值 -> input/change -> 脏检查 -> refreshServiceConfigModal 重建弹窗内容。 */
const MODAL_SWEEP = '(async () => {' + PRELUDE + String.raw`
  let host = document.querySelector('[data-service-config-modal]');
  if (!host) return null;
  const edit = (el) => {
    if (el.tagName === 'SELECT') { if (el.options.length > 1) el.selectedIndex = (el.selectedIndex + 1) % el.options.length; }
    else if (el.type === 'checkbox' || el.type === 'radio') el.checked = !el.checked;
    else el.value = (el.value || '') + '1';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const paths = [];
  for (const n of Array.from(host.querySelectorAll(FIELDS))) {
    if (n.disabled) continue;
    const p = pathOf(n, host);
    if (p !== null) paths.push(p);
  }
  const out = { fields: paths.length, moved: [], lost: [], skipped: 0 };
  for (const p of paths) {
    host = document.querySelector('[data-service-config-modal]');
    const target = host ? stepInto(host, p) : null;
    if (!target) { out.lost.push('gone ' + p); continue; }
    const want = ident(target, host);
    target.focus();
    if (document.activeElement !== target) { out.skipped += 1; continue; }
    edit(target);
    await new Promise(r => setTimeout(r, 240));
    host = document.querySelector('[data-service-config-modal]');
    const now = document.activeElement;
    if (!host || !now || !host.contains(now)) { out.lost.push(want + ' 焦点被丢弃'); continue; }
    const got = ident(now, host);
    if (got !== want) out.moved.push(want + ' → ' + got);
  }
  return out;
})()`;

/* 用户报的那一下：按住鼠标 -> 点端口框 -> 松手，松手会触发 scheduleRealRender 重绘。 */
const GESTURE = '(async () => {' + PRELUDE + String.raw`
  const port = view.querySelector('[data-role="svc-field"][data-field="port"]');
  if (!port) return { err: '端口框不存在' };
  const fire = (type, down) => document.body.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, buttons: down ? 1 : 0, pointerId: 1, pointerType: 'mouse'
  }));
  fire('pointerdown', true);
  port.focus();
  port.value = '8080';
  port.dispatchEvent(new Event('input', { bubbles: true }));
  fire('pointerup', false);
  await new Promise(r => setTimeout(r, 420));
  const now = document.activeElement;
  return {
    ended: now && ident(port, view) === ident(now, view) ? desc(now) : 'STOLEN',
    active: now && view.contains(now) ? desc(now) : 'NONE',
    value: port.value, connected: port.isConnected
  };
})()`;

/* 事件驱动的整页重绘：这些下拉框/勾选框的 change 处理器调 render({preserveFocus:true})
   （非 patch，走 innerHTML 重建），是「焦点身份塌缩」的另一现场。
   只派发 change、不改值，所以每个处理器看到的都是当前状态，不会真的切网卡或切协议栈。
   刻意排除 settings-adapter / setting-*（会 saveSettingPatch 写盘、动启动项）与 svc-*
   （内联改值走 800ms 自动保存 → service.configure → 引擎重启监听）。 */
const SAFE_CHANGE_ROLES = [
  'route-filter', 'route-family', 'mac-adapter', 'port-proto', 'traffic-adapter',
  'capture-iface', 'overview-adapter', 'calc-subnet-prefix', 'send-variation-item'
];

const changeSweep = pages => '(async () => {' + PRELUDE + String.raw`
  const pages = PAGES_LIST;
  const safe = ROLES_LIST;
  const out = { hit: [], moved: [], lost: [] };
  for (const page of pages) {
    window.IPOP.navigate(page);
    await new Promise(r => setTimeout(r, 300));
    for (const role of safe) {
      const el = view.querySelector('[data-role="' + role + '"]');
      if (!el || !el.matches(FIELDS) || el.disabled) continue;
      const want = page + ' ' + ident(el, view);
      el.focus();
      if (document.activeElement !== el) continue;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 420));
      const now = document.activeElement;
      if (!now || !view.contains(now)) out.lost.push(want + ' 焦点被丢弃');
      else if (ident(now, view) !== want.slice(page.length + 1)) out.moved.push(want + ' → ' + ident(now, view));
      else out.hit.push(want);
    }
  }
  return out;
})()`
  .replace('PAGES_LIST', JSON.stringify(pages))
  .replace('ROLES_LIST', JSON.stringify(SAFE_CHANGE_ROLES));

async function main() {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, APP_DIR];
  const command = process.env.DISPLAY ? args[0] : 'xvfb-run';
  const argv = process.env.DISPLAY ? args.slice(1) : ['-a', '-s', '-screen 0 1440x900x24'].concat(args);
  const child = spawn(command, argv, { env: { ...process.env, HOME: PROFILE }, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  let client;
  try {
    let target = null;
    for (let i = 0; i < 120 && !target; i++) {
      await wait(500);
      try { target = await cdp.attachPage(PORT, 'index.html'); } catch { target = null; }
    }
    if (!target) throw new Error('no CDP target');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    const evaluate = async expression => {
      const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(((result.exceptionDetails.exception || {}).description) || result.exceptionDetails.text);
      }
      return result.result && result.result.value;
    };
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await evaluate('!!window.ipopReal && !!window.IPOP && !!document.querySelector("#view .page")');
      if (!ready) await wait(400);
    }
    if (!ready) throw new Error('app never became ready');

    const pages = await evaluate('Object.keys(window.IPOP_PAGES || {})');
    record('遍历了全部页面', pages.length >= 20, pages.length + ' pages');
    let pageFields = 0;
    const pageOffenders = [];
    for (const page of pages) {
      await evaluate('(() => { window.IPOP.navigate(' + JSON.stringify(page) + '); return true; })()');
      await wait(300);
      const r = await evaluate(PAGE_SWEEP);
      if (!r || typeof r.fields !== 'number') { pageOffenders.push(page + ':无法扫描'); continue; }
      pageFields += r.fields;
      if (r.moved.length || r.lost.length) {
        pageOffenders.push(page + ' ' + JSON.stringify({ moved: r.moved.slice(0, 4), lost: r.lost.slice(0, 4) }));
      }
    }
    record('22 个页面的输入框/下拉框重绘后焦点不跳走', pageOffenders.length === 0, pageOffenders.join(' | '));
    record('页面侧扫到的控件够多（>=80）', pageFields >= 80, 'fields=' + pageFields);

    await evaluate("(() => { window.IPOP.navigate('services'); return true; })()");
    await wait(300);
    const services = await evaluate('(window.IPOP.state.services || []).map(s => s.id)');
    record('服务列表非空', services.length >= 15, services.length + ' services');
    const svcOffenders = [];
    let modalFields = 0;
    let modalServices = 0;
    for (const id of services) {
      await evaluate('(() => { window.IPOP.state.selectedService = ' + JSON.stringify(id) +
        '; window.IPOP.render({ preserveFocus: false }); return true; })()');
      await wait(240);
      const inline = await evaluate(PAGE_SWEEP);
      if (inline && (inline.moved.length || inline.lost.length)) {
        svcOffenders.push(id + ' 内联 ' + JSON.stringify({ moved: inline.moved.slice(0, 3), lost: inline.lost.slice(0, 3) }));
      }
      await evaluate('(() => { const b = document.querySelector(' +
        JSON.stringify('[data-action="open-service-config"][data-id="' + id + '"]') + '); if (b) b.click(); return !!b; })()');
      await wait(340);
      const modal = await evaluate(MODAL_SWEEP);
      if (modal) {
        modalFields += modal.fields;
        modalServices += 1;
        if (modal.moved.length || modal.lost.length) {
          svcOffenders.push(id + ' 弹窗 ' + JSON.stringify({ moved: modal.moved.slice(0, 3), lost: modal.lost.slice(0, 3) }));
        }
      }
      await evaluate('(() => { const b = document.querySelector("[data-action=\\"close-modal\\"]"); if (b) b.click(); return true; })()');
      await wait(220);
    }
    record('17 个服务的配置区与配置弹窗焦点不跳走', svcOffenders.length === 0, svcOffenders.join(' | '));
    record('弹窗侧扫到的控件够多（>=60 且覆盖 >=10 个服务）',
      modalFields >= 60 && modalServices >= 10, 'modalFields=' + modalFields + ' modalServices=' + modalServices);

    await evaluate("(() => { window.IPOP.state.selectedService = 'web'; window.IPOP.render({ preserveFocus: false }); return true; })()");
    await wait(260);
    const gesture = await evaluate(GESTURE);
    record('鼠标点按「监听端口」后焦点仍留在端口框',
      !gesture.err && gesture.ended.indexOf('svc-field/port[') === 0 && gesture.value === '8080' && gesture.connected,
      JSON.stringify(gesture));

    const changed = await evaluate(changeSweep(pages));
    record('下拉框/勾选框 change 触发的整页重绘也不抢焦点',
      changed && changed.moved.length === 0 && changed.lost.length === 0,
      JSON.stringify(changed));
    record('change 路径扫到足够多的下拉框（>=5）',
      changed && changed.hit.length >= 5,
      'hit=' + (changed ? changed.hit.length : 0) + ' ' + JSON.stringify((changed || {}).hit || []));
    console.log('change 路径覆盖 ' + changed.hit.length + ' 个下拉框：' +
      changed.hit.map(x => x.split(' ')[1]).join(', '));
  } finally {
    if (client) { try { client.close(); } catch { } }
    kill();
  }
  if (failures) {
    console.log('FOCUS_IDENTITY_UI_FAILED ' + failures + ' check(s)');
    process.exit(1);
  }
  console.log('FOCUS_IDENTITY_UI_PASSED');
  process.exit(0);
}

main().then(() => process.exit(0), error => {
  console.log('FOCUS_IDENTITY_UI_FAILED ' + error.message);
  console.log(error.stack);
  process.exit(1);
});
