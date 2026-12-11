'use strict';
/* 侧栏导航增量渲染的纯规则单测（修复③）：跑的就是渲染层真正加载的那份
   js/nav-shell.js，不碰 DOM、不调引擎。重点是三条不变量：
   1) 计划的项目顺序 == 整块标记里按钮的 DOM 顺序（app.js 按下标复用节点）；
   2) markup 写的 class / 角标和 desired 算出来的一字不差（否则每帧都被判成"变了"）；
   3) 真实 NAV 注册表的结构稳定、且每个入口都有对应页面。
   Usage: node build/tests/nav-shell-test.js */

const fs = require('node:fs');
const path = require('node:path');
const W = require(path.resolve(__dirname, '../../netdeck/js/nav-shell.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 200)));
}

const NAV = [
  { label: '概览', items: [
    { id: 'overview', label: '工作台', icon: 'dashboard', badge: 'live' },
    { id: 'intro', label: '产品介绍', icon: 'globe', demoOnly: true }
  ]},
  { label: '调试工具', items: [
    { id: 'terminal', label: '终端工具', icon: 'terminal' },
    { id: 'services', label: '调试服务', icon: 'server' }
  ]},
  { label: '空组', items: [{ id: 'ghost', label: '仅演示', icon: 'globe', demoOnly: true }]},
  { label: '服务', items: [{ id: 'lanim', label: '局域网通讯', icon: 'message' }] }
];
const iconFn = name => '<svg data-i="' + name + '"></svg>';

/* ---------------- 结构计划 ---------------- */
const real = W.plan(NAV, { demo: false });
const demo = W.plan(NAV, { demo: true });
record('桌面版过滤 demoOnly 入口', real.items.map(i => i.id).join(',') === 'overview,terminal,services,lanim',
  real.items.map(i => i.id).join(','));
record('离线预览保留 demoOnly', demo.items.map(i => i.id).join(',').includes('intro'), demo.items.map(i => i.id).join(','));
record('整组只剩演示项时连组标题一起消失', real.groups.length === 3 && demo.groups.length === 4,
  'real=' + real.groups.length + ' demo=' + demo.groups.length);
record('无参数调用按桌面版口径', W.plan(NAV).items.length === real.items.length);
record('分组标签与顺序原样保留', real.groups.map(g => g.label).join('|') === '概览|调试工具|服务', real.groups.map(g => g.label).join('|'));
record('计划顺序就是组内顺序', real.groups.every(g => g.items.every(i => real.items.indexOf(i) >= 0)) &&
  real.items.slice(0, 2).map(i => i.id).join(',') === 'overview,terminal');
record('脏输入安全', W.plan(null).items.length === 0 && W.plan([null, {}, { label: 'x', items: [null, { id: '' }] }]).items.length === 0);
record('结构签名稳定', W.plan(NAV, { demo: false }).signature === real.signature);
record('签名与演示口径区分', demo.signature !== real.signature);
record('标签变化改签名', W.plan([{ label: '概览', items: [{ id: 'overview', label: '别的名字', icon: 'dashboard' }] }]).signature !==
  W.plan([{ label: '概览', items: [{ id: 'overview', label: '工作台', icon: 'dashboard' }] }]).signature);
record('图标变化改签名', W.plan([{ label: 'g', items: [{ id: 'a', label: 'A', icon: 'x' }] }]).signature !==
  W.plan([{ label: 'g', items: [{ id: 'a', label: 'A', icon: 'y' }] }]).signature);
record('组标题不参与签名（只影响标记文本）', W.plan([{ label: '甲', items: [{ id: 'a', label: 'A', icon: 'x' }] }]).signature ===
  W.plan([{ label: '乙', items: [{ id: 'a', label: 'A', icon: 'x' }] }]).signature);

/* ---------------- 常用入口 ---------------- */
record('默认常用入口为工作台、局域网通讯、网络统计、报文捕获',
  W.DEFAULT_FAVORITES.join(',') === 'overview,lanim,stats,capture' && W.FAVORITE_LIMIT === 8,
  W.DEFAULT_FAVORITES.join(','));
record('常用项过滤未知、去重并限制数量',
  W.normalizeFavorites(['services', 'overview', 'services', 'missing', 'terminal'], real.items, 3).join(',') === 'services,overview,terminal',
  W.normalizeFavorites(['services', 'overview', 'services', 'missing', 'terminal'], real.items, 3).join(','));
const favoritesPlan = W.plan(NAV, { demo: false, favorites: ['services', 'overview', 'services', 'missing', 'terminal'], favoriteLimit: 3 });
record('收藏项移到常用组且保持自定义顺序', favoritesPlan.groups[0].label === '常用' &&
  favoritesPlan.groups[0].items.map(i => i.id).join(',') === 'services,overview,terminal',
  favoritesPlan.groups[0].items.map(i => i.id).join(','));
record('收藏后每个入口仍只出现一次', new Set(favoritesPlan.items.map(i => i.id)).size === favoritesPlan.items.length &&
  favoritesPlan.items.length === real.items.length, favoritesPlan.items.map(i => i.id).join(','));
record('取消收藏后入口回到原分组', favoritesPlan.groups.slice(1).some(g => g.items.some(i => i.id === 'lanim')) &&
  !favoritesPlan.groups[0].items.some(i => i.id === 'lanim'));
record('常用项顺序变化会改变结构签名', favoritesPlan.signature !==
  W.plan(NAV, { demo: false, favorites: ['overview', 'services', 'terminal'] }).signature);
const emptyFavorites = W.plan(NAV, { demo: false, favorites: [] });
record('清空常用后保留管理入口且原分组完整', emptyFavorites.groups[0].common && emptyFavorites.groups[0].items.length === 0 &&
  emptyFavorites.items.length === real.items.length && emptyFavorites.groups.length === real.groups.length + 1,
  emptyFavorites.groups.map(g => g.label).join('|'));
const favoriteMarkup = W.markup(favoritesPlan, W.desired(favoritesPlan.items, { page: 'services' }), iconFn);
record('常用组包含管理按钮', favoriteMarkup.includes('data-action="nav-favorites-manage"') &&
  favoriteMarkup.includes('aria-label="管理常用"'));
record('空常用组显示添加提示', W.markup(emptyFavorites, [], iconFn).includes('尚未添加常用入口'));

/* ---------------- 每项状态 ---------------- */
const st = W.desired(real.items, { page: 'terminal', flash: false, badgeOf: id => (id === 'terminal' ? '2' : '') });
record('只有当前页是 active', st.filter(s => s.cls.includes('active')).map(s => s.id).join(',') === 'terminal',
  st.map(s => s.cls).join('|'));
record('未选中项没有 active 也没有 flashing', st[0].cls === 'nav-item', st[0].cls);
record('角标按入口计算', st[3].badge === '' && st[1].badge === '2');
record('闪动只作用在局域网通讯入口', W.desired(real.items, { page: 'overview', flash: true, badgeOf: () => '' })
  .filter(s => s.cls.includes('flashing')).map(s => s.id).join(',') === 'lanim');
record('页面不在侧栏时没有 active', W.desired(real.items, { page: 'settings', badgeOf: () => '' })
  .every(s => !s.cls.includes('active')));
record('角标数字与 null 归一', W.desired(real.items, { page: 'overview', badgeOf: id => (id === 'overview' ? 0 : null) })
  .map(s => s.badge).join('|') === '0|||', W.desired(real.items, { page: 'overview', badgeOf: id => (id === 'overview' ? 0 : null) })
  .map(s => s.badge).join('|'));
record('没有角标回调时全部为空', W.desired(real.items, { page: 'overview' }).every(s => s.badge === ''));
record('状态数与计划数一致', W.desired(real.items, {}).length === real.items.length);
record('空计划返回空状态', W.desired(null, {}).length === 0);

/* ---------------- 比较器 ---------------- */
record('same 认定同 class 同角标', W.same({ cls: 'nav-item active', badge: '3' }, { cls: 'nav-item active', badge: '3' }));
record('class 变化不为 same', !W.same({ cls: 'nav-item', badge: '' }, { cls: 'nav-item active', badge: '' }));
record('角标变化不为 same', !W.same({ cls: 'nav-item', badge: '' }, { cls: 'nav-item', badge: '1' }));
record('角标 0 与空串不同', !W.same({ cls: 'nav-item', badge: '0' }, { cls: 'nav-item', badge: '' }));
record('缺项不为 same', !W.same(null, { cls: 'nav-item', badge: '' }));

/* ---------------- 整块标记 ---------------- */
const html = W.markup(real, st, iconFn);
record('每个非空组一个 nav-group', (html.match(/<div class="nav-group">/g) || []).length === real.groups.length,
  'groups=' + real.groups.length);
record('按钮数与计划一致', (html.match(/<button /g) || []).length === real.items.length);
record('DOM 顺序与计划顺序一致', (() => {
  const ids = [];
  html.replace(/data-page="([^"]*)"/g, (m, v) => { ids.push(v); return m; });
  return ids.join(',') === real.items.map(i => i.id).join(',');
})(), real.items.map(i => i.id).join(','));
record('data-nav 与 data-page 同步', (html.match(/data-nav="terminal" data-page="terminal"/g) || []).length === 1);
record('图标按入口注入', (html.match(/<svg data-i="terminal"><\/svg>/g) || []).length === 1 &&
  (html.match(/<svg data-i="dashboard"/g) || []).length === 1);
record('title 使用入口标签', html.includes('title="终端工具"'));
record('组标题转义', W.markup(W.plan([{ label: '<b>&', items: [{ id: 'a', label: 'A', icon: 'x' }] }], {}),
  [{ id: 'a', cls: 'nav-item', badge: '' }], iconFn).includes('&lt;b&gt;&amp;'));
record('标签与角标转义', W.markup(W.plan([{ label: 'g', items: [{ id: 'a', label: '<i>"x"</i>', icon: 'q' }] }], {}),
  [{ id: 'a', cls: 'nav-item', badge: '<b>' }], iconFn).includes('title="&lt;i&gt;&quot;x&quot;&lt;/i&gt;"'));
record('空角标不建节点', !W.markup(real, W.desired(real.items, { page: 'overview', badgeOf: () => '' }), iconFn)
  .includes('nav-item-badge'));
record('角标 0 仍然显示', W.markup(real, W.desired(real.items, { page: 'overview', badgeOf: id => (id === 'overview' ? 0 : '') }), iconFn)
  .includes('<span class="nav-item-badge">0</span>'));
record('没有图标回调时不报错', W.markup(real, st).includes('<span class="nav-icon"></span>'));
record('空计划标记为空', W.markup(W.plan([], {}), [], iconFn) === '');

/* class / 角标必须与 desired 完全一致，否则原地补丁每帧都会误判成变化。 */
record('标记里的 class 就是算出来的 class', (() => {
  const classes = (html.match(/<button class="([^"]*)"/g) || []).map(s => s.slice(15, -1));
  return classes.length === st.length && classes.every((c, i) => c === st[i].cls);
})(), (html.match(/<button class="([^"]*)"/g) || []).join('|'));
record('标记里的角标文本就是算出来的角标', (() => {
  const badges = (html.match(/<span class="nav-item-badge">([^<]*)<\/span>/g) || []).map(s =>
    s.slice('<span class="nav-item-badge">'.length, -'</span>'.length));
  return badges.join(',') === '2';
})());

/* ---------------- 真实注册表 ---------------- */
const vm = require('node:vm');
const registryShell = { window: {} };
vm.createContext(registryShell);
vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../netdeck/js/data.js'), 'utf8'), registryShell, { filename: 'data.js' });
const registry = W.plan(registryShell.window.IPOP_NAV, { demo: false });
const registryDemo = W.plan(registryShell.window.IPOP_NAV, { demo: true });
record('真实侧栏入口齐备（桌面版 20 个，含演示入口 21 个）', registry.items.length === 20 && registryDemo.items.length === 21,
  'real=' + registry.items.length + ' demo=' + registryDemo.items.length);
record('真实基础分组 5 个', registry.groups.length === 5, registry.groups.map(g => g.label).join('|'));
const registryFavorites = W.plan(registryShell.window.IPOP_NAV, { demo: false, favorites: W.DEFAULT_FAVORITES });
record('方案 B 默认常用组置顶且保留全部入口', registryFavorites.groups[0].label === '常用' &&
  registryFavorites.groups[0].items.map(i => i.id).join(',') === 'overview,lanim,stats,capture' &&
  registryFavorites.items.length === 20 && new Set(registryFavorites.items.map(i => i.id)).size === 20,
  registryFavorites.groups.map(g => g.label).join('|'));
record('方案 B 桌面分组顺序正确', registryFavorites.groups.map(g => g.label).join('|') ===
  '常用|网络配置|监控与诊断|工具箱|服务', registryFavorites.groups.map(g => g.label).join('|'));
record('入口 id 不重复', new Set(registry.items.map(i => i.id)).size === registry.items.length);
record('每个入口都有页面', registry.items.every(i => !!registryShell.window.IPOP_PAGES[i.id]),
  registry.items.filter(i => !registryShell.window.IPOP_PAGES[i.id]).map(i => i.id).join(','));
record('每个入口都有图标', registry.items.every(i => !!i.icon));
record('局域网通讯入口存在（闪动目标）', registry.items.some(i => i.id === W.FLASH_ID));
record('带角标的入口都在真实注册表里', ['overview', 'capture', 'terminal', 'services', 'lanim']
  .every(id => registry.items.some(i => i.id === id)));
record('真实标记可整块生成', (() => {
  const out = W.markup(registry, W.desired(registry.items, { page: 'ports', flash: true, badgeOf: id => (id === 'ports' ? '1' : '') }), iconFn);
  return out.includes('data-page="ports"') && out.includes('nav-item active" data-nav="ports"') &&
    out.includes('nav-item flashing" data-nav="lanim"') && !out.includes('data-page="intro"');
})());

console.log('\n' + (failed ? 'FAILED' : 'OK') + ' ' + (total - failed) + '/' + total + ' nav-shell checks');
process.exit(failed ? 1 : 0);
