'use strict';

/* 开机自启必须以隐藏窗口方式启动：main.js 在 ready-to-show 里读取 --hidden，
   读错就会每次登录都弹一个完整界面。
   窗口标题在 2.6.0 改名后是「网络工作台 · NetDeck」，xdotool 按子串匹配 NetDeck。这里用真实的 X 服务器验证“窗口是否被映射”，
   同时确认进程仍然活着（只是不显示），而不是崩溃或被托盘逻辑直接退出。 */

const { spawn } = require('child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';

let failed = 0;
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-hidden-'));
function ok(name, detail) { console.log('PASS ' + name + (detail ? '  → ' + detail : '')); }
function bad(name, detail) { failed++; console.log('FAIL ' + name + '  → ' + detail); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function runProbe(tag, extraArgs) {
  const dir = path.join(BASE, tag);
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  return new Promise(resolve => {
    /* 在同一个 xvfb 会话里同时跑应用和 xdotool：xdotool 只能看到本 DISPLAY 上的窗口。 */
    const script = [
      'HOME="' + dir + '/home" ' + JSON.stringify(ELECTRON) +
      ' --no-sandbox --disable-gpu --user-data-dir="' + dir + '/profile" ' +
      JSON.stringify(APP_DIR) + ' ' + extraArgs + ' >/dev/null 2>&1 &',
      'APP_PID=$!',
      'i=0',
      'while [ $i -lt 30 ]; do',
      '  sleep 0.5',
      '  n=$(xdotool search --onlyvisible --name "NetDeck" 2>/dev/null | grep -c .)',
      '  if [ "$n" -gt 0 ]; then break; fi',
      '  if ! kill -0 $APP_PID 2>/dev/null; then break; fi',
      '  i=$((i+1))',
      'done',
      'sleep 4',
      'VIS=$(xdotool search --onlyvisible --name "NetDeck" 2>/dev/null | grep -c .)',
      'ALL=$(xdotool search --name "NetDeck" 2>/dev/null | grep -c .)',
      'ALIVE=0',
      'kill -0 $APP_PID 2>/dev/null && ALIVE=1',
      'kill $APP_PID 2>/dev/null',
      'sleep 1',
      'kill -9 $APP_PID 2>/dev/null',
      'echo "RESULT visible=$VIS mapped=$ALL alive=$ALIVE"'
    ].join('\n');
    const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1200x900x24', 'sh', '-c', script], {
      env: Object.assign({}, process.env, { HOME: path.join(dir, 'home') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('exit', () => resolve({ out, err }));
  });
}

function parse(out) {
  const line = (out.match(/RESULT visible=(\d+) mapped=(\d+) alive=(\d+)/) || []);
  if (!line.length) return null;
  return { visible: Number(line[1]), mapped: Number(line[2]), alive: Number(line[3]) };
}

async function main() {
  const shown = parse((await runProbe('shown', '')).out);
  if (!shown) bad('正常启动应显示主窗口', '未取到窗口计数');
  else if (shown.visible >= 1 && shown.alive === 1) ok('正常启动显示主窗口', JSON.stringify(shown));
  else bad('正常启动显示主窗口', JSON.stringify(shown));

  const hidden = parse((await runProbe('hidden', '--hidden')).out);
  if (!hidden) bad('--hidden 启动不弹出界面', '未取到窗口计数');
  else if (hidden.alive === 1 && hidden.visible === 0) ok('--hidden 启动保持隐藏且进程存活', JSON.stringify(hidden));
  else bad('--hidden 启动不弹出界面', JSON.stringify(hidden));

  fs.rmSync(BASE, { recursive: true, force: true });
  console.log('\nHIDDEN_LAUNCH_RESULTS failed=' + failed);
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.log('HIDDEN_LAUNCH_RESULTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
