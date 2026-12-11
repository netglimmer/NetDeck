'use strict';
/* Unit tests for the ANSI SGR parser used by the terminal renderer. */
const assert = require('assert');
const { AnsiStyle, parseAnsiLine, hasOpenEscape, color256 } = require('../../netdeck/desktop/real/ansi.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch (err) {
    failed += 1;
    console.log('FAIL ' + name + '  → ' + (err && err.stack ? err.stack.split('\n')[0] : err));
  }
}

check('基础 16 色与重置', () => {
  const line = parseAnsiLine('\u001b[31mred\u001b[0m plain');
  assert.strictEqual(line.text, 'red plain');
  assert.strictEqual(line.segs.length, 2);
  assert.strictEqual(line.segs[0].fg, '#ec8080');
  assert.strictEqual(line.segs[1].fg, undefined);
});

check('样式跨行保持（shell 只设置一次颜色）', () => {
  const state = new AnsiStyle();
  const first = parseAnsiLine('\u001b[1;32mgreen bold', state);
  assert.strictEqual(first.segs[0].fg, '#65d99b');
  assert.strictEqual(first.segs[0].b, 1);
  const second = parseAnsiLine('still green', state);
  assert.strictEqual(second.segs[0].fg, '#65d99b');
  assert.strictEqual(second.segs[0].b, 1);
});

check('256 色与真彩色', () => {
  assert.strictEqual(parseAnsiLine('\u001b[38;5;196mx').segs[0].fg, color256(196));
  const rgb = parseAnsiLine('\u001b[38;2;18;52;86mx').segs[0];
  assert.strictEqual(rgb.fg, '#123456');
  const bg = parseAnsiLine('\u001b[48;2;1;2;3mx').segs[0];
  assert.strictEqual(bg.bg, '#010203');
});

check('斜体、下划线、反显', () => {
  const seg = parseAnsiLine('\u001b[3;4;7mreversed').segs[0];
  assert.strictEqual(seg.i, 1);
  assert.strictEqual(seg.u, 1);
  assert.strictEqual(seg.fg, '#060b0f');
  assert.strictEqual(seg.bg, '#c4d4dd');
});

check('光标控制序列被丢弃，文本不受影响', () => {
  const line = parseAnsiLine('a\u001b[2Kb\u001b[?25lc');
  assert.strictEqual(line.text, 'abc');
  assert.strictEqual(line.segs, null);
});

check('退格删除前一个字符', () => {
  assert.strictEqual(parseAnsiLine('lss\u0008').text, 'ls');
  assert.strictEqual(parseAnsiLine('\u001b[31mab\u0008').text, 'a');
});

check('无样式时不产生 segs（走本地高亮）', () => {
  const line = parseAnsiLine('plain output');
  assert.strictEqual(line.segs, null);
  assert.strictEqual(line.text, 'plain output');
});

check('OSC 标题序列被忽略', () => {
  const line = parseAnsiLine('\u001b]0;root@host: ~\u0007whoami');
  assert.strictEqual(line.text, 'whoami');
});

check('未完成的转义序列能被识别（用于延迟半行）', () => {
  assert.strictEqual(hasOpenEscape('abc\u001b['), true);
  assert.strictEqual(hasOpenEscape('abc\u001b[31'), true);
  assert.strictEqual(hasOpenEscape('abc\u001b[31m'), false);
  assert.strictEqual(hasOpenEscape('abc'), false);
  assert.strictEqual(hasOpenEscape('\u001b]0;title'), true);
});

check('超长行截断到 12000 字符', () => {
  const line = parseAnsiLine('x'.repeat(13000));
  assert.strictEqual(line.text.length, 12000);
});

console.log('ANSI_RESULTS failed=' + failed);
process.exitCode = failed ? 1 : 0;
