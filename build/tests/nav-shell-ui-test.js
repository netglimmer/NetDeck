'use strict';
/* 侧栏导航增量渲染的界面门禁（修复③）。
   旧版每次切页都把整棵侧栏（18 个入口 + 内联 SVG ≈ 150 个节点）重新 innerHTML
   一遍，Windows 实机 nav-burst 场景渲染进程因此跑到 37.9% CPU。这里用
   MutationObserver 直接数切页期间侧栏新增了多少节点，并用节点上的探针证明
   按钮还是同一批对象：既验证"不再整块重建"，也验证选中态、角标、未读闪动、
   焦点、外壳图标和结构回退重建全都照常工作。
   Usage: node build/tests/nav-shell-ui-test.js */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('child_process');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9413);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-nav-shell-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-nav-shell.log';
const DISPLAY = ':' + (700 + Math.floor(Math.random() * 200));
const ROUNDS = 2;

const results = [];
const exceptions = [];
let failCount = 0;
function record(name, ok, detail) {
  if (!ok) failCount += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 240)));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* 探针 + 子节点计数器：贴在侧栏节点上，重建过一次就会消失或归零。 */
const ARM = `(() => {
  const nav = document.getElementById('nav');
  if (!nav) return 'missing';
  window.__N = { added: 0, removed: 0, structuralAdded: 0, structuralRemoved: 0 };
  const structuralNodes = nodes => Array.from(nodes).filter(node =>
    !(node.nodeType === 1 && node.classList.contains('nav-item-badge'))).length;
  const mo = new MutationObserver(muts => muts.forEach(m => {
    window.__N.added += m.addedNodes.length;
    window.__N.removed += m.removedNodes.length;
    window.__N.structuralAdded += structuralNodes(m.addedNodes);
    window.__N.structuralRemoved += structuralNodes(m.removedNodes);
  }));
  mo.observe(nav, { childList: true, subtree: true });
  window.__N.items = () => Array.from(nav.querySelectorAll('.nav-item'));
  window.__N.read = () => {
    const items = window.__N.items();
    const active = items.filter(b => b.classList.contains('active'));
    return {
      count: items.length,
      probes: items.map(b => b.dataset.probe).join(','),
      active: active.length === 1 ? active[0].dataset.page : 'x' + active.length,
      flashing: items.filter(b => b.classList.contains('flashing')).map(b => b.dataset.page).join(','),
      badges: items.map(b => (b.querySelector('.nav-item-badge') || {}).textContent || '-').join(','),
      icons: items.filter(b => b.querySelector('.nav-icon svg')).length,
      scrollTop: nav.scrollTop
    };
  };
  window.__N.arm = () => {
    window.__N.items().forEach((b, i) => { b.dataset.probe = String(i); });
    window.__N.added = 0; window.__N.removed = 0;
    window.__N.structuralAdded = 0; window.__N.structuralRemoved = 0;
    return window.__N.items().length;
  };
  window.__N.pages = () => window.__N.items().map(b => b.dataset.page);
  const pill = document.getElementById('mode-pill');
  if (pill) {
    pill.dataset.probe = 'pill';
    window.__N.pillAdded = 0;
    new MutationObserver(muts => muts.forEach(m => { window.__N.pillAdded += m.addedNodes.length; })).observe(pill, { childList: true });
  }
  window.__N.pill = () => {
    const el = document.getElementById('mode-pill');
    return el ? { probe: el.dataset.probe || '', text: el.textContent.trim(), cls: el.className } : null;
  };
  return window.__N.arm();
})()`;

async function main() {
  if (!fs.existsSync(ELECTRON)) throw new Error('missing electron binary at ' + ELECTRON);
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], {
    env: process.env, stdio: 'ignore', detached: true
  });
  await sleep(500);
  const appEnv = Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE, DISPLAY });
  const child = spawn(ELECTRON, args.slice(1), {
    env: appEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    try { process.kill(-xvfb.pid, 'SIGKILL'); } catch { try { xvfb.kill('SIGKILL'); } catch { /* ignore */ } }
  };
  const xdo = command => spawnSync('xdotool', command, { env: appEnv, encoding: 'utf8' });
  const canResizeWindow = xdo(['--version']).status === 0;
  const findNativeWindow = () => {
    const find = command => String(xdo(command).stdout || '').trim().split(/\s+/).filter(Boolean);
    return find(['search', '--name', 'NetDeck']).pop() ||
      find(['search', '--class', 'electron']).pop() ||
      find(['search', '--class', 'chromium']).pop() || '';
  };
  const geometryValue = (source, key) => {
    const m = String(source).match(new RegExp('(?:^|\\n)' + key + '=(-?\\d+)'));
    return m ? Number(m[1]) : 0;
  };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  let client = null;
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        exceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
    });
    const ev = async expr => {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    };
    const waitFor = async (expr, tries) => {
      for (let i = 0; i < (tries || 80); i++) {
        if (await ev(`!!(${expr})`)) return true;
        await sleep(400);
      }
      return false;
    };

    const ready = await waitFor(`window.IPOP && typeof window.IPOP_NAVSHELL === 'object' && document.querySelectorAll('#nav .nav-item').length > 0`);
    record('应用启动并加载侧栏纯规则模块', ready, 'module=' + await ev(`typeof window.IPOP_NAVSHELL`));
    if (!ready) throw new Error('应用未就绪');
    await ev(`(() => {
      const key = window.IPOP_NAVSHELL.FAVORITES_STORAGE_KEY;
      window.__NAV_FAVORITE_BACKUP__ = localStorage.getItem(key);
      localStorage.removeItem(key);
      window.IPOP.state.navFavorites = window.IPOP_NAVSHELL.DEFAULT_FAVORITES.slice();
      window.IPOP.render();
      return 1;
    })()`);

    if (canResizeWindow) {
      await sleep(250);
      const startupWindowId = findNativeWindow();
      if (!startupWindowId) throw new Error('未找到 NetDeck 原生窗口');
      const startupGeometry = xdo(['getwindowgeometry', '--shell', startupWindowId]).stdout;
      const startupWidth = geometryValue(startupGeometry, 'WIDTH');
      const startupHeight = geometryValue(startupGeometry, 'HEIGHT');
      const startupViewport = await ev(`({ width: innerWidth, height: innerHeight })`);
      const startupZoom = Math.max(0.75, Math.min(1.15, Math.min(startupWidth / 1500, startupHeight / 940)));
      record('首次加载完成后即应用窗口自适应缩放',
        Math.abs(startupViewport.width - startupWidth / startupZoom) <= 2 &&
        Math.abs(startupViewport.height - startupHeight / startupZoom) <= 2,
        JSON.stringify({ width: startupWidth, height: startupHeight, viewport: startupViewport, zoom: startupZoom }));
    }

    const armed = await ev(ARM);
    const pages = await ev(`window.__N.pages()`);
    const start = await ev(`window.__N.read()`);
    record('侧栏已构建且探针就位', armed === pages.length && armed > 0 && start.count === armed && start.icons === armed,
      'items=' + armed + ' icons=' + start.icons);
    record('桌面版侧栏不含仅演示入口', !pages.includes('intro') && pages.length === 20, pages.join(','));
    const defaultGroups = await ev(`(() => ({
      groups: Array.from(document.querySelectorAll('#nav .nav-group')).map(g => (g.querySelector('.nav-group-label') || {}).textContent || ''),
      common: Array.from(document.querySelectorAll('#nav .nav-group-common .nav-item')).map(b => b.dataset.page),
      total: document.querySelectorAll('#nav .nav-item').length
    }))()`);
    record('方案 B 常用入口置顶且分组顺序正确', defaultGroups.common.join(',') === 'overview,lanim,stats,capture' &&
      defaultGroups.groups.join('|') === '常用|网络配置|监控与诊断|工具箱|服务' && defaultGroups.total === 20,
      JSON.stringify(defaultGroups));

    /* ---- 导航连切：整轮遍历两遍，全程数侧栏子节点变化 ---- */
    await ev(`(() => { window.__N.arm(); return 1; })()`);
    const steps = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const page of pages) {
        await ev(`(() => { location.hash = '#/${page}'; return 1; })()`);
        await sleep(70);
        steps.push(await ev(`({ hash: location.hash.slice(2), nav: window.__N.read() })`));
      }
    }
    await sleep(120);
    const churn = await ev(`({
      added: window.__N.added, removed: window.__N.removed,
      structuralAdded: window.__N.structuralAdded, structuralRemoved: window.__N.structuralRemoved
    })`);
    const switches = steps.length;
    record(switches + ' 次切页期间侧栏零结构节点变化（不再整块重建）',
      churn.structuralAdded === 0 && churn.structuralRemoved === 0, JSON.stringify(churn));
    record('切页后按钮仍是同一批节点', steps.every(s => s.nav.probes === start.probes),
      steps.map(s => s.nav.probes).find(p => p !== start.probes) || 'all-equal');
    record('选中态每一步都跟到当前页', steps.every(s => s.nav.active === s.hash),
      JSON.stringify((steps.find(s => s.nav.active !== s.hash) || { nav: 'none' }).nav));
    record('每轮遍历都覆盖全部入口', new Set(steps.map(s => s.hash)).size === pages.length,
      'seen=' + new Set(steps.map(s => s.hash)).size + ' pages=' + pages.length);
    record('图标节点未被重建（每项都还带着 SVG）', steps[switches - 1].nav.icons === armed,
      'icons=' + steps[switches - 1].nav.icons);
    const shape = snap => String(snap).split(',').map(v => (v === '-' ? '-' : 'v')).join(',');
    record('角标的位置与数量在切页中不变', shape(steps[switches - 1].nav.badges) === shape(start.badges),
      shape(start.badges) + ' | ' + shape(steps[switches - 1].nav.badges));

    /* ---- 焦点：切页不再把键盘焦点从侧栏入口上打掉 ---- */
    const focusKept = await ev(`(() => {
      const items = window.__N.items();
      items[0].focus();
      const before = document.activeElement === items[0];
      location.hash = '#/' + items[2].dataset.page;
      return { before, after: document.activeElement === items[0] };
    })()`);
    await sleep(120);
    const focusAfter = await ev(`(() => {
      const items = window.__N.items();
      return { same: document.activeElement === items[0], probe: items[0].dataset.probe, active: items.filter(b => b.classList.contains('active')).length };
    })()`);
    record('切页后焦点仍留在原侧栏入口上', focusKept.before && focusAfter.same && focusAfter.probe === '0' && focusAfter.active === 1,
      JSON.stringify(focusKept) + ' | ' + JSON.stringify(focusAfter));

    /* ---- 角标增删：未读从 0 变成有值要长出一个节点，清零要摘掉 ---- */
    await ev(`(() => { location.hash = '#/overview'; return 1; })()`);
    await sleep(120);
    const badgeProbe = await ev(`(() => {
      const s = window.IPOP.state;
      window.__N.saved = {
        lanim: s.lanim, flash: s.lanimFlash, page: s.page,
        adapters: s.adapters, sessions: s.sessions, services: s.services
      };
      s.adapters = [{ state: 'up' }, { state: 'up' }];
      s.sessions = [{}, {}];
      s.services = [{ status: 'running' }];
      s.lanim = { contacts: [{ ip: '192.0.2.9', unread: 4 }, { ip: '192.0.2.8', unread: 2 }]};
      s.lanimFlash = false;
      window.__N.arm();
      window.IPOP.render();
      const withBadge = window.__N.read();
      s.lanim = { contacts: [{ ip: '192.0.2.9', unread: 0 }] };
      window.IPOP.render();
      const cleared = window.__N.read();
      s.lanim = { contacts: [{ ip: '192.0.2.9', unread: 7 }] };
      window.IPOP.render();
      const again = window.__N.read();
      return { withBadge, cleared, again };
    })()`);
    /* MutationObserver 回调是微任务，计数必须在下一个 evaluate 里读。 */
    await sleep(120);
    const badgeChurn = await ev(`({ added: window.__N.added, removed: window.__N.removed })`);
    const badgeOf = snap => {
      const parts = String(snap.badges).split(',');
      const idx = pages.indexOf('lanim');
      return parts[idx] === undefined ? '?' : parts[idx];
    };
    const hiddenBadgeOf = id => String(badgeProbe.withBadge.badges).split(',')[pages.indexOf(id)];
    record('工作台、终端工具和调试服务不再显示数字角标',
      ['overview', 'terminal', 'services'].every(id => hiddenBadgeOf(id) === '-'),
      ['overview', 'terminal', 'services'].map(id => id + '=' + hiddenBadgeOf(id)).join(' '));
    record('未读角标从无到有：就地长出一个角标节点', badgeOf(badgeProbe.withBadge) === '6',
      'badge=' + badgeOf(badgeProbe.withBadge));
    record('角标增删各一次，全程不碰按钮本身', badgeChurn.added === 2 && badgeChurn.removed === 1
      && badgeProbe.again.probes === badgeProbe.withBadge.probes, JSON.stringify(badgeChurn));
    record('未读清零：角标摘掉且按钮不换节点', badgeOf(badgeProbe.cleared) === '-' && badgeProbe.cleared.probes === badgeProbe.withBadge.probes,
      badgeOf(badgeProbe.cleared));
    record('角标再次出现时只改文本不重建按钮', badgeOf(badgeProbe.again) === '7' && badgeProbe.again.probes === badgeProbe.withBadge.probes,
      badgeOf(badgeProbe.again));

    /* ---- 未读闪动：同一个节点上开/关，动画不被打断 ---- */
    const flashProbe = await ev(`(() => {
      const s = window.IPOP.state;
      s.lanimFlash = true;
      window.IPOP.render();
      const on = window.__N.read();
      s.lanimFlash = false;
      window.IPOP.render();
      const off = window.__N.read();
      return { on, off };
    })()`);
    record('未读闪动类名按状态开/关', flashProbe.on.flashing === 'lanim' && flashProbe.off.flashing === '',
      'on=' + flashProbe.on.flashing + ' off="' + flashProbe.off.flashing + '"');
    record('闪动开关不换节点', flashProbe.on.probes === start.probes && flashProbe.off.probes === start.probes);
    record('闪动只在局域网通讯入口上', !String(flashProbe.on.flashing).split(',').some(id => id && id !== 'lanim'), flashProbe.on.flashing);

    /* ---- 状态胶囊：内容没变就不该被反复拆建 ---- */
    const pillProbe = await ev(`(() => {
      const text = window.__N.pill().text;
      window.__N.pillAdded = 0;
      for (let i = 0; i < 40; i++) window.IPOP.render({ preserveFocus: true, patch: true, live: true });
      return { p: window.__N.pill(), sameText: window.__N.pill().text === text };
    })()`);
    await sleep(120);
    const pillChurn = await ev(`({ added: window.__N.pillAdded, nodes: window.__N.pill() && window.__N.pill().probe === 'pill' })`);
    record('40 次遥测重绘没有重写状态胶囊内容', pillChurn.added === 0 && pillProbe.sameText,
      'pillAdded=' + pillChurn.added + ' sameText=' + pillProbe.sameText);
    record('状态胶囊仍是同一节点且文案随引擎状态显示', pillChurn.nodes === true && !!pillProbe.p && pillProbe.p.text.length > 0
      && /mode-/.test(pillProbe.p.cls), JSON.stringify(pillProbe.p));

    /* ---- 外壳图标：不再每次渲染全文档扫描，启动水合的结果要留得住 ---- */
    const icons = await ev(`(() => {
      const all = Array.from(document.querySelectorAll('[data-icon]'));
      return { total: all.length, empty: all.filter(el => !el.querySelector('svg')).map(el => el.dataset.icon) };
    })()`);
    record('切页与重绘后外壳图标仍然齐备', icons.total > 0 && icons.empty.length === 0,
      'total=' + icons.total + ' empty=' + icons.empty.join(','));

    /* ---- 结构回退：侧栏被外部清空/换掉时必须能整块重建 ---- */
    const fallback = await ev(`(() => {
      const nav = document.getElementById('nav');
      nav.innerHTML = '<div class="nav-group"><i class="junk">x</i></div>';
      window.IPOP.state.lanimFlash = false;
      window.IPOP.render();
      return window.__N.read();
    })()`);
    const blank = pages.map(() => '').join(',');
    record('侧栏被外部改写后自动整块重建', fallback.count === armed && fallback.icons === armed && fallback.probes === blank,
      'count=' + fallback.count + ' icons=' + fallback.icons + ' probes=' + JSON.stringify(fallback.probes));
    const fallbackStable = await ev(`(() => {
      window.__N.arm();
      location.hash = '#/services';
      return 1;
    })()`);
    await sleep(150);
    const afterFallback = await ev(`(() => {
      window.IPOP.render();
      return { read: window.__N.read(), added: window.__N.structuralAdded };
    })()`);
    record('重建之后重新回到增量更新（无新增结构节点）', afterFallback.added === 0 && afterFallback.read.count === armed,
      'added=' + afterFallback.added + ' count=' + afterFallback.read.count);
    void fallbackStable;

    /* ---- 侧栏滚动位置：增量更新不该动它 ---- */
    const scrollKept = await ev(`(() => {
      const nav = document.getElementById('nav');
      nav.scrollTop = 24;
      const set = nav.scrollTop;
      window.IPOP.render();
      window.IPOP.render({ preserveFocus: true, patch: true, live: true });
      return { scrollable: nav.scrollHeight > nav.clientHeight, set, after: nav.scrollTop };
    })()`);
    record('侧栏滚动位置在重绘中保持', !scrollKept.scrollable || (scrollKept.set > 0 && scrollKept.after === scrollKept.set),
      JSON.stringify(scrollKept));

    /* ---- 恢复现场，别把假联系人留给后面的门禁 ---- */
    await ev(`(() => {
      const saved = window.__N.saved || {};
      window.IPOP.state.lanim = saved.lanim;
      window.IPOP.state.lanimFlash = !!saved.flash;
      if (saved.adapters) window.IPOP.state.adapters = saved.adapters;
      if (saved.sessions) window.IPOP.state.sessions = saved.sessions;
      if (saved.services) window.IPOP.state.services = saved.services;
      window.IPOP.render();
      return 1;
    })()`);

    /* ---- 常用入口：取消不落盘，保存后排序并跨重载记忆 ---- */
    await ev(`document.querySelector('[data-action="nav-favorites-manage"]').click()`);
    await sleep(60);
    const managerOpened = await ev(`(() => ({
      title: (document.querySelector('.modal-head h3') || {}).textContent || '',
      count: (document.querySelector('[data-role="nav-favorite-count"]') || {}).textContent || '',
      options: document.querySelectorAll('[data-action="nav-favorite-add"]').length
    }))()`);
    record('常用管理弹窗包含全部可添加入口', managerOpened.title === '管理常用入口' &&
      managerOpened.count === '4' && managerOpened.options === 20, JSON.stringify(managerOpened));
    await ev(`document.querySelector('[data-action="nav-favorite-add"][data-id="routes"]').click()`);
    await ev(`document.querySelector('.modal-head [data-action="close-modal"]').click()`);
    const canceled = await ev(`(() => ({
      state: window.IPOP.state.navFavorites.join(','),
      common: Array.from(document.querySelectorAll('#nav .nav-group-common .nav-item')).map(b => b.dataset.page).join(',')
    }))()`);
    record('取消编辑不修改当前常用入口', canceled.state === 'overview,lanim,stats,capture' &&
      canceled.common === canceled.state, JSON.stringify(canceled));

    await ev(`document.querySelector('[data-action="nav-favorites-manage"]').click()`);
    await sleep(50);
    await ev(`document.querySelector('[data-action="nav-favorite-add"][data-id="routes"]').click()`);
    await ev(`document.querySelector('[data-action="nav-favorite-move"][data-id="routes"][data-dir="-1"]').click()`);
    await ev(`document.querySelector('[data-action="nav-favorite-remove"][data-id="lanim"]').click()`);
    const draftOrder = await ev(`Array.from(document.querySelectorAll('[data-role="nav-favorite-row"]')).map(row => row.dataset.id).join(',')`);
    record('常用项支持添加、上移和移除', draftOrder === 'overview,stats,routes,capture', draftOrder);
    await ev(`document.querySelector('[data-action="nav-favorites-save"]').click()`);
    await sleep(100);
    const customized = await ev(`(() => {
      const common = Array.from(document.querySelectorAll('#nav .nav-group-common .nav-item')).map(b => b.dataset.page);
      const all = Array.from(document.querySelectorAll('#nav .nav-item')).map(b => b.dataset.page);
      const lanim = document.querySelector('#nav [data-page="lanim"]');
      const group = lanim && lanim.closest('.nav-group');
      return {
        common: common.join(','), total: all.length, unique: new Set(all).size,
        lanimGroup: group && (group.querySelector('.nav-group-label') || {}).textContent,
        stored: JSON.parse(localStorage.getItem(window.IPOP_NAVSHELL.FAVORITES_STORAGE_KEY) || 'null')
      };
    })()`);
    record('保存后常用顺序生效且取消收藏项回到原分组', customized.common === 'overview,stats,routes,capture' &&
      customized.total === 20 && customized.unique === 20 && customized.lanimGroup === '服务' &&
      customized.stored.join(',') === customized.common, JSON.stringify(customized));

    await ev(`location.reload()`);
    const reloaded = await waitFor(`window.IPOP && document.querySelectorAll('#nav .nav-item').length === 20`);
    const persisted = await ev(`(() => ({
      ready: !!window.IPOP,
      common: Array.from(document.querySelectorAll('#nav .nav-group-common .nav-item')).map(b => b.dataset.page).join(','),
      total: document.querySelectorAll('#nav .nav-item').length
    }))()`);
    record('常用入口重载后保持顺序', reloaded && persisted.common === 'overview,stats,routes,capture' && persisted.total === 20,
      JSON.stringify(persisted));

    await ev(`document.querySelector('[data-action="nav-favorites-manage"]').click()`);
    await sleep(50);
    await ev(`document.querySelector('[data-action="nav-favorites-reset"]').click()`);
    await ev(`document.querySelector('[data-action="nav-favorites-save"]').click()`);
    await sleep(80);
    const emptyFavorite = await ev(`(() => {
      window.IPOP.state.navFavorites = [];
      window.IPOP.render();
      return {
        common: document.querySelectorAll('#nav .nav-group-common .nav-item').length,
        manage: !!document.querySelector('#nav [data-action="nav-favorites-manage"]'),
        hint: !!document.querySelector('#nav .nav-group-common .nav-favorites-empty'),
        total: document.querySelectorAll('#nav .nav-item').length
      };
    })()`);
    record('清空常用后仍可管理且全部入口可达', emptyFavorite.common === 0 && emptyFavorite.manage &&
      emptyFavorite.hint && emptyFavorite.total === 20, JSON.stringify(emptyFavorite));
    await ev(`(() => {
      localStorage.removeItem(window.IPOP_NAVSHELL.FAVORITES_STORAGE_KEY);
      window.IPOP.state.navFavorites = window.IPOP_NAVSHELL.DEFAULT_FAVORITES.slice();
      window.IPOP.render();
      return 1;
    })()`);

    /* ---- 窗口自适应：真实改变 BrowserWindow 尺寸，CSS 视口按设计基准缩放 ---- */
    if (canResizeWindow) {
      const windowId = findNativeWindow();
      if (!windowId) {
        const probe = xdo(['search', '--onlyvisible', '--name', '.*']);
        throw new Error('未找到 NetDeck 原生窗口 ' + JSON.stringify({ display: appEnv.DISPLAY, status: probe.status, stdout: probe.stdout, stderr: probe.stderr }));
      }
      const geometry = xdo(['getwindowgeometry', '--shell', windowId]);
      const originalWidth = geometryValue(geometry.stdout, 'WIDTH');
      const originalHeight = geometryValue(geometry.stdout, 'HEIGHT');
      const originalX = geometryValue(geometry.stdout, 'X');
      const originalY = geometryValue(geometry.stdout, 'Y');
      const resizeWindow = (width, height) => {
        const r = xdo(['windowsize', windowId, String(width), String(height)]);
        if (r.status !== 0) throw new Error(r.stderr || 'xdotool windowsize failed');
      };
      resizeWindow(1200, 680);
      await sleep(400);
      const shortViewport = await ev(`({ width: innerWidth, height: innerHeight })`);
      const shortSize = xdo(['getwindowgeometry', '--shell', windowId]).stdout;
      const shortWidth = geometryValue(shortSize, 'WIDTH');
      const shortHeight = geometryValue(shortSize, 'HEIGHT');
      const shortZoom = Math.max(0.75, Math.min(1.15, Math.min(shortWidth / 1500, shortHeight / 940)));
      record('矮窗口按高度缩放且不低于 75%',
        Math.abs(shortViewport.height - shortHeight / shortZoom) <= 2 &&
        Math.abs(shortViewport.width - shortWidth / shortZoom) <= 2,
        JSON.stringify({ width: shortWidth, height: shortHeight, viewport: shortViewport, zoom: shortZoom, raw: shortSize }));
      resizeWindow(1100, 900);
      await sleep(400);
      const narrowViewport = await ev(`({ width: innerWidth, height: innerHeight })`);
      const narrowSize = xdo(['getwindowgeometry', '--shell', windowId]).stdout;
      const narrowWidth = geometryValue(narrowSize, 'WIDTH');
      const narrowHeight = geometryValue(narrowSize, 'HEIGHT');
      const narrowZoom = Math.max(0.75, Math.min(1.15, Math.min(narrowWidth / 1500, narrowHeight / 940)));
      record('窄高窗口按宽度缩放并保持完整可用视口',
        Math.abs(narrowViewport.width - narrowWidth / narrowZoom) <= 2 &&
        Math.abs(narrowViewport.height - narrowHeight / narrowZoom) <= 2 &&
        narrowViewport.width < shortViewport.width && narrowViewport.height > shortViewport.height,
        JSON.stringify({ width: narrowWidth, height: narrowHeight, viewport: narrowViewport, zoom: narrowZoom }));
      resizeWindow(originalWidth, originalHeight);
      xdo(['windowmove', windowId, String(originalX), String(originalY)]);
    } else {
      console.log('SKIP window adaptive zoom checks: xdotool unavailable');
    }

    record('页面无未捕获异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  } finally {
    if (client) { try { client.close(); } catch { /* ignore */ } }
    killApp();
  }

  console.log('\n' + (failCount ? 'FAILED' : 'OK') + ' ' + (results.length - failCount) + '/' + results.length + ' nav-shell ui checks');
  process.exit(failCount ? 1 : 0);
}

main().catch(err => {
  console.error('nav-shell-ui-test crashed: ' + (err && err.stack || err));
  process.exit(1);
});
