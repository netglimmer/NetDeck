'use strict';
/* 端口信息页分片渲染的界面门禁（修复②）。
   真实本机套接字动辄上千行，旧版一次性全量渲染在 Windows 实机上是 835ms 的长任务，
   并把渲染进程常驻内存推到 330MB。这里向运行中的应用注入 2600 个套接字，
   验证页面每帧只渲染一个窗口、翻页不丢行不重行、组标题在窗口中间补齐、
   搜索后收敛到第 1 页，并且单次渲染远快于旧版整表。
   每一步都在一次同步 evaluate 内完成（改数据 → 触发处理 → 读 DOM），
   避免引擎快照在 await 期间把注入的数据换回真实套接字。
   Usage: node build/tests/ports-window-ui-test.js */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('child_process');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9412);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-ports-window-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-ports-window.log';
const COUNT = 2600;

const results = [];
const exceptions = [];
let failCount = 0;
function record(name, ok, detail) {
  if (!ok) failCount += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 240)));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* 注入的合成套接字 + 一段可在页面里复用的取样工具。 */
const SETUP = `(() => {
  const ips = ['0.0.0.0', '192.168.100.23', '127.0.0.1', '[::]', '[fe80::1]'];
  const states = ['LISTENING', 'ESTABLISHED', '—'];
  const rows = [];
  for (let i = 0; i < ${COUNT}; i++) {
    const ip = ips[i % ips.length];
    rows.push({
      id: i + 1, proto: i % 7 === 0 ? 'UDP' : 'TCP',
      local: ip + ':' + (20000 + i), remote: i % 3 === 0 ? '192.0.2.7:443' : '*:*',
      state: states[i % states.length], pid: 4000 + (i % 60), process: 'svc' + (i % 9) + '.exe'
    });
  }
  window.__T = { rows: rows };
  window.__T.read = () => {
    const trs = Array.from(document.querySelectorAll('#view .data tbody tr'));
    const sockets = trs.filter(tr => !tr.classList.contains('port-group-row'));
    return {
      rows: sockets.length,
      heads: trs.length - sockets.length,
      firstIsHead: !!trs[0] && trs[0].classList.contains('port-group-row'),
      locals: sockets.map(tr => (tr.querySelector('td:nth-child(2)') || {}).textContent || ''),
      processes: sockets.map(tr => (tr.querySelector('td:nth-child(6)') || {}).textContent || ''),
      info: (document.querySelector('[data-pager="ports"] .pager-info') || {}).textContent || 'no-pager',
      prevDisabled: !!(document.querySelector('[data-action="ports-page"][data-page="prev"]') || { disabled: true }).disabled,
      nextDisabled: !!(document.querySelector('[data-action="ports-page"][data-page="next"]') || { disabled: true }).disabled,
      page: window.IPOP.state.probePage.ports
    };
  };
  window.__T.prepare = patch => {
    const s = window.IPOP.state;
    s.page = 'ports';
    s.portsTab = 'local';
    s.portSearch = '';
    s.portProto = 'all';
    s.localPorts = window.__T.rows;
    Object.keys(patch || {}).forEach(k => { s[k] = patch[k]; });
  };
  return rows.length;
})()`;

/* 逐页遍历：页数取自分页条本身，翻到真实页数为止。 */
const WALK = `(() => {
  window.__T.prepare({ portsPageSize: '100', probePage: { ping: 1, tcping: 1, batchping: 1, ports: 1 } });
  window.IPOP.render();
  const info = window.__T.read().info;
  const pages = Number((info.match(/\\/\\s*(\\d+)\\s*页/) || [])[1] || 0);
  const seen = [];
  let renderMs = 0;
  let worst = 0;
  for (let p = 1; p <= pages; p++) {
    window.IPOP.state.probePage.ports = p;
    const t0 = performance.now();
    window.IPOP.render();
    renderMs = Math.max(renderMs, performance.now() - t0);
    const snap = window.__T.read();
    worst = Math.max(worst, snap.rows);
    seen.push({ page: p, rows: snap.rows, heads: snap.heads, firstIsHead: snap.firstIsHead, info: snap.info, locals: snap.locals });
  }
  return {
    pages: pages, worst: worst, renderMs: Math.round(renderMs), seen: seen,
    tab: (document.querySelector('#view .tabs .tab-count') || {}).textContent || '',
    badge: (document.querySelector('#view .card-actions .badge') || {}).textContent || '',
    foot: (document.querySelector('#view .card-foot span') || {}).textContent || '',
    nextDisabled: (document.querySelector('[data-action="ports-page"][data-page="next"]') || { disabled: false }).disabled,
    lastInfo: seen[seen.length - 1].info
  };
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
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1440x900x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } } };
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

    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await ev(`!!window.IPOP && typeof window.IPOP_PORTSW === 'object' && !!document.querySelector('#view .page')`);
      if (!ready) await sleep(400);
    }
    record('应用启动并加载分片渲染模块', ready, 'module=' + await ev(`typeof window.IPOP_PORTSW`));
    if (!ready) throw new Error('应用未就绪');

    await ev(`(() => { location.hash = '#/ports'; return 1; })()`);
    await sleep(700);
    const injected = await ev(SETUP);
    record('注入 ' + COUNT + ' 个合成套接字', injected === COUNT, 'rows=' + injected);

    const walk = await ev(WALK);
    const expectPages = Math.ceil(COUNT / 100);
    const all = walk.seen.reduce((acc, p) => acc.concat(p.locals), []);
    record('默认每页 100 条：每帧只渲染一个窗口', walk.pages === expectPages && walk.worst <= 100 && walk.seen[0].rows === 100,
      'pages=' + walk.pages + ' page1=' + walk.seen[0].rows + ' worst=' + walk.worst);
    record('分页条与页签按全表口径', /共\s*2600\s*个套接字/.test(walk.seen[0].info) && Number(walk.tab) === COUNT,
      walk.seen[0].info + ' tab=' + walk.tab);
    record('卡片统计按全表去重（9 个进程）', /进程\s*9/.test(walk.badge) && /监听\s*867\s*个/.test(walk.foot),
      walk.badge + ' | ' + walk.foot);
    record('翻页覆盖全部套接字且不丢行', new Set(all).size === COUNT, 'distinct=' + new Set(all).size);
    record('翻页不重行', all.length === COUNT && walk.seen.every((p, i) => p.page === i + 1), 'rows=' + all.length);
    record('末页到底且下一页置灰', walk.seen[expectPages - 1].rows === 100 && walk.nextDisabled && /本页\s*2501–2600/.test(walk.lastInfo),
      walk.lastInfo);
    record('窗口从组中间开始时补齐组标题', walk.seen.slice(1).every(p => p.firstIsHead && p.heads >= 1),
      'page2Heads=' + walk.seen[1].heads);
    record('2600 行套接字的单次渲染远快于旧版长任务', walk.renderMs < 260, 'renderMs=' + walk.renderMs);

    /* 每页条数走真实交互：select 的 change 事件 → 写盘 + 窗口变宽。 */
    const size500 = await ev(`(() => {
      window.__T.prepare({ portsPageSize: '100', probePage: { ping: 1, tcping: 1, batchping: 1, ports: 9 } });
      window.IPOP.render();
      const sel = document.querySelector('[data-role="ports-page-size"]');
      if (!sel) return 'missing';
      sel.value = '500';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const snap = window.__T.read();
      return { rows: snap.rows, info: snap.info, page: snap.page, stored: localStorage.getItem('ipop-ports-page-size') };
    })()`);
    record('每页 500 条时窗口同步变宽', size500 !== 'missing' && size500.rows === 500 && /第\s*1\s*\/\s*6\s*页/.test(size500.info),
      JSON.stringify(size500));
    record('改每页条数一律回到第 1 页', size500 !== 'missing' && size500.page === 1, 'page=' + (size500 && size500.page));
    record('每页条数写入本地存储', size500 !== 'missing' && size500.stored === '500', 'stored=' + (size500 && size500.stored));

    const clicked = await ev(`(() => {
      window.__T.prepare({ portsPageSize: '500', probePage: { ping: 1, tcping: 1, batchping: 1, ports: 1 } });
      window.IPOP.render();
      const before = window.__T.read();
      const btn = document.querySelector('[data-action="ports-page"][data-page="next"]');
      if (!btn) return 'missing';
      btn.click();
      const after = window.__T.read();
      return {
        before: before.locals[0], after: after.locals[0], page: after.page, rows: after.rows,
        overlap: after.locals.filter(v => before.locals.indexOf(v) >= 0).length,
        prevDisabled: after.prevDisabled, info: after.info
      };
    })()`);
    record('下一页按钮切到下一个窗口', clicked !== 'missing' && clicked.page === 2 && clicked.rows === 500 &&
      clicked.overlap === 0 && !!clicked.before && !!clicked.after && !clicked.prevDisabled,
      JSON.stringify(clicked));

    const searched = await ev(`(() => {
      window.__T.prepare({ portsPageSize: '100', probePage: { ping: 1, tcping: 1, batchping: 1, ports: 20 } });
      window.IPOP.render();
      const input = document.querySelector('[data-role="port-search"]');
      if (!input) return 'missing';
      input.value = 'svc3.exe';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const snap = window.__T.read();
      return { page: snap.page, rows: snap.rows, info: snap.info, processes: Array.from(new Set(snap.processes)) };
    })()`);
    record('搜索后回到第 1 页并按筛选分页', searched !== 'missing' && searched.page === 1 &&
      /共\s*289\s*个套接字/.test(searched.info) && searched.rows === 100 &&
      searched.processes.length === 1 && searched.processes[0] === 'svc3.exe',
      JSON.stringify(searched));

    const clamped = await ev(`(() => {
      window.__T.prepare({ portsPageSize: '100', probePage: { ping: 1, tcping: 1, batchping: 1, ports: 24 } });
      window.IPOP.state.portSearch = 'svc1.exe';
      window.IPOP.render();
      const snap = window.__T.read();
      return { page: snap.page, info: snap.info, rows: snap.rows };
    })()`);
    record('筛选后条数变少时页码自动收敛不空白', /第\s*3\s*\/\s*3\s*页/.test(clamped.info) && clamped.rows === 89,
      JSON.stringify(clamped));

    const noPager = await ev(`(() => {
      window.__T.prepare({ portsPageSize: '500' });
      window.IPOP.state.localPorts = window.__T.rows.slice(0, 400);
      window.IPOP.render();
      const snap = window.__T.read();
      return { pager: document.querySelectorAll('[data-pager="ports"]').length, rows: snap.rows, tab: (document.querySelector('#view .tabs .tab-count') || {}).textContent };
    })()`);
    record('不足一页时不显示分页条', noPager.pager === 0 && noPager.rows === 400 && Number(noPager.tab) === 400,
      JSON.stringify(noPager));

    /* 收尾：清掉注入数据与本地记忆，别把 2600 行假套接字留给后面的门禁。 */
    await ev(`(() => {
      const s = window.IPOP.state;
      s.portSearch = '';
      s.portProto = 'all';
      s.portsPageSize = window.IPOP_PORTSW.DEFAULT_SIZE;
      s.probePage.ports = 1;
      localStorage.removeItem('ipop-ports-page-size');
      window.IPOP.render();
      return 1;
    })()`);

    record('页面无未捕获异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
  } finally {
    if (client) { try { client.close(); } catch { /* ignore */ } }
    killApp();
  }

  console.log('\n' + (failCount ? 'FAILED' : 'OK') + ' ' + (results.length - failCount) + '/' + results.length + ' ports-window ui checks');
  process.exit(failCount ? 1 : 0);
}

main().catch(err => {
  console.error('ports-window-ui-test crashed: ' + (err && err.stack || err));
  process.exit(1);
});
