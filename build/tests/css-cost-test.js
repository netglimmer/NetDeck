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

console.log(failed ? 'CSS_COST_RESULTS failed=' + failed : 'CSS_COST_RESULTS failed=0');
process.exit(failed ? 1 : 0);
