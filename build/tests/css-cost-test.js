'use strict';
/* 修复①（软件渲染降本）的静态门禁：常驻表面不得再承担 backdrop-filter 模糊，
   常驻闪烁动画只允许改透明度。blur 与逐帧阴影/滤镜重算是 RDP 软件光栅下
   gpu-process 空转 CPU 的主要来源，因此这里锁死，防止后续改 UI 时回潮。 */
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.resolve(__dirname, '../../netdeck/styles.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch (err) {
    failed += 1;
    console.log('FAIL ' + name + '  → ' + (err && err.message));
  }
}

const TRANSIENT = ['.context-menu', 'source-pop', '.overlay', '.drawer-overlay', '.palette'];
function blurSelectors() {
  const hits = [];
  for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/backdrop-filter:\s*blur\(/.test(m[2])) continue;
    m[1].split(',').forEach(sel => {
      const s = sel.trim();
      if (s && !/^@/.test(s)) hits.push(s);
    });
  }
  return hits;
}

check('只有瞬态浮层保留背景模糊', () => {
  const bad = blurSelectors().filter(sel => !TRANSIENT.some(t => sel.includes(t)));
  assert.deepStrictEqual(bad, [], '常驻表面仍带 blur: ' + bad.join(', '));
});

check('背景模糊点位不超过 5 处', () => {
  const sites = [...CSS.matchAll(/(?<!-webkit-)backdrop-filter:\s*blur\(/g)].length;
  assert.ok(sites > 0 && sites <= 5, 'blur 点位=' + sites + ' 期望 1-5');
});

check('玻璃拟态不透明度补偿仍在（深色 0.14+ / 浅色 0.60+）', () => {
  const alpha = (block, token) => {
    const m = new RegExp(token + ':\\s*rgba\\([^)]*,\\s*([.\\d]+)\\s*\\)').exec(block);
    assert.ok(m, token + ' 未定义');
    return Number(m[1]);
  };
  const dark = /html\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(CSS);
  const light = /html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(CSS);
  assert.ok(dark && light, '主题变量块未找到');
  assert.ok(alpha(dark[1], '--glass-card') >= 0.14, 'dark --glass-card ' + alpha(dark[1], '--glass-card'));
  assert.ok(alpha(dark[1], '--glass-panel') >= 0.19, 'dark --glass-panel ' + alpha(dark[1], '--glass-panel'));
  assert.ok(alpha(light[1], '--glass-card') >= 0.60, 'light --glass-card ' + alpha(light[1], '--glass-card'));
  assert.ok(alpha(light[1], '--glass-panel') >= 0.74, 'light --glass-panel ' + alpha(light[1], '--glass-panel'));
});

function keyframes(name) {
  const m = new RegExp('@keyframes\\s+' + name + '\\s*\\{([\\s\\S]*?)\\n\\}').exec(CSS);
  assert.ok(m, '@keyframes ' + name + ' 未找到');
  return m[1];
}

check('常驻闪烁动画只改透明度（无逐帧阴影/滤镜/变换重算）', () => {
  ['blink', 'termCaret', 'pingLive', 'lanimBadgeFlash', 'lanimNavFlash'].forEach(name => {
    const body = keyframes(name);
    const heavy = ['box-shadow', 'text-shadow', 'drop-shadow', 'filter:', 'transform:', 'background-position']
      .filter(p => body.includes(p));
    assert.deepStrictEqual(heavy, [], name + ' 逐帧重算属性: ' + heavy.join(','));
    assert.ok(/opacity/.test(body), name + ' 未使用 opacity');
  });
});

check('背景模糊变量仍定义（瞬态层复用）', () => {
  assert.ok(/--glass-blur-veil:/.test(CSS), '--glass-blur-veil 缺失');
});

/* 深色模式下拉框发白：展开的 option 列表由浏览器自绘，控件背景是半透明玻璃时
   Chromium 退回系统 field 色（白），而 option 文字仍继承浅色 --text，读不出来。
   这里锁死「两套主题都有实色 --field-solid，且 select/option 规则只引用它」，
   并额外锁住聚焦态——下拉框正是被点开（获得焦点）的那一刻才会发白。 */
check('下拉控件与选项列表使用实色底（深色模式不再发白）', () => {
  const dark = /html\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(CSS);
  const light = /html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(CSS);
  assert.ok(dark && light, '主题变量块未找到');
  const solid = (block) => {
    const m = /--field-solid:\s*([^;]+);/.exec(block);
    assert.ok(m, '--field-solid 未定义');
    assert.ok(/^#[0-9a-f]{3,8}$/i.test(m[1].trim()), '--field-solid 必须是实色，取值=' + m[1].trim());
    return m[1].trim();
  };
  const darkValue = solid(dark[1]);
  const lightValue = solid(light[1]);
  assert.notStrictEqual(darkValue, lightValue, '两套主题的 --field-solid 取值相同');

  /* 从"钉实色底"那条规则本身取选择器列表，而不是写死一条长串——这样改排版不会误报，
     少写一个选择器会真的失败。聚焦态那一组是关键：.select:focus 的权重 (0,2,0) 压过
     select.select (0,1,1)，而下拉框恰恰是在被点开（获得焦点）的那一刻退回系统 field 色，
     只有 select.select:focus (0,2,1) 能把它按回实色。 */
  const flat = CSS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
  const rules = [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ sel: m[1].trim(), body: m[2] }));
  const control = rules.find((r) => /(^|,)\s*select\s*(,|$)/.test(r.sel)
    && /background-color:\s*var\(--field-solid\)/.test(r.body));
  assert.ok(control, 'select 控件未钉实色底');
  const selectors = control.sel.split(',').map((s) => s.trim());
  for (const need of ['select', 'select.input', 'select.select',
    'select:focus', 'select.input:focus', 'select.select:focus']) {
    assert.ok(selectors.includes(need), '实色规则缺少选择器 ' + need + '（聚焦态会被 .select:focus 盖掉）');
  }
  const options = rules.find((r) => r.sel === 'select option, select optgroup');
  assert.ok(options, 'option 规则缺失');
  assert.ok(/background:\s*var\(--field-solid\)/.test(options.body), 'option 未钉实色底');
  assert.ok(/color:\s*var\(--text\)/.test(options.body), 'option 未跟随主题文字色');
  assert.ok(!/rgba\(/.test(control.body + options.body), '下拉底色规则仍出现半透明色');
  /* 输入框的玻璃质感是设计意图，聚焦时仍然抬亮；实色只钉在 select 上。 */
  const raised = rules.find((r) => /(^|,)\s*\.input:focus\s*(,|$)/.test(r.sel));
  assert.ok(raised && /background:\s*var\(--panel-raised\)/.test(raised.body), '输入框聚焦抬亮被误删');
});

/* 同一处缺陷的第二个现场：HTTP 共享页的样式写在 http-share.js 的 SHARE_CSS 里，
   控件背景同样是半透明玻璃。这里静态锁住它的实色下拉底，避免改共享页 UI 时回潮。 */
check('共享页样式同样给下拉框实色底', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../netdeck/desktop/real/http-share.js'), 'utf8');
  const defs = [...src.matchAll(/--field-solid:\s*(#[0-9a-f]{3,8})/gi)].map(m => m[1]);
  assert.strictEqual(defs.length, 2, '--field-solid 定义数=' + defs.length + ' 期望 2（浅色 + 深色）');
  assert.notStrictEqual(defs[0].toLowerCase(), defs[1].toLowerCase(), '两套主题的 --field-solid 取值相同');
  assert.ok(/select\{background-color:var\(--field-solid\)\}/.test(src), 'select 控件未钉实色底');
  assert.ok(/select option,select optgroup\{background:var\(--field-solid\)/.test(src), 'option 未钉实色底');
});

console.log(failed ? 'CSS_COST_RESULTS failed=' + failed : 'CSS_COST_RESULTS failed=0');
process.exit(failed ? 1 : 0);
