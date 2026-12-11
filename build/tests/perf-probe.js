'use strict';
/* 性能探针（Linux 开发机侧）：量化冷启动、常驻内存、遥测 tick 的 DOM 改写量
   与引擎调用往返耗时，用来判断“感觉比原版慢”究竟慢在哪里。
   只读测量，不改变应用行为。 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el/electron';
const PORT = Number(process.env.IPOP_PERF_PORT || 9411);
const PROFILE = process.env.IPOP_PERF_PROFILE || '/tmp/ipop-perf-profile';
const OUT = '/tmp/ipop-perf-app.log';
const OBSERVE_MS = Number(process.env.IPOP_PERF_OBSERVE || 12000);

const sleep = ms => new Promise(r => setTimeout(r, ms));

function ps() {
  return new Promise(resolve => execFile('ps', ['-eo', 'pid,ppid,rss,pcpu,args', '--no-headers'],
    (err, stdout) => resolve(err ? [] : stdout.split('\n'))));
}

/* ps 的 pcpu 是进程全生命周期的平均值，用来看瞬时开销会一路“下降”。
   这里直接取 /proc/<pid>/stat 的 utime+stime 做秒间差，换算成单核百分比。 */
const CLK = 100;
function cpuTicks(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(rest[11]) || 0) + (Number(rest[12]) || 0);
  } catch (e) { return 0; }
}
function label(cmd) {
  if (/--type=renderer/.test(cmd)) return 'renderer';
  if (/--type=utility/.test(cmd)) return 'utility';
  if (/--type=gpu-process/.test(cmd)) return 'gpu';
  if (/--type=zygote/.test(cmd)) return 'zygote';
  if (/xvfb-run|Xvfb/.test(cmd)) return 'xvfb';
  if (/electron/.test(cmd)) return 'main';
  return 'other';
}

(async () => {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(PROFILE, { recursive: true });
  const t0 = Date.now();
  const args = [ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, APP_DIR];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1400x900x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'], detached: true
  });
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log); child.stderr.pipe(log);
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { } };
  process.on('SIGINT', () => { kill(); process.exit(130); });

  /* 1) 冷启动：spawn → 页面壳提交 → 首屏真实内容（网卡行出现） */
  const target = await cdp.attachPage(PORT, 'index.html');
  const tPage = Date.now() - t0;
  const client = await cdp.connect(target.webSocketDebuggerUrl);
  await client.send('Runtime.enable');
  const ev = async expr => {
    const r = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return 'EVAL ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  let shellAt = -1, firstRealAt = -1;
  for (let i = 0; i < 200 && firstRealAt < 0; i++) {
    const state = await ev(`({
      shell: document.readyState !== 'loading' && !!document.querySelector('#view'),
      rows: document.querySelectorAll('#view .iface-row, #view table.data tbody tr').length,
      hasState: !!(window.appState || window.__APP_STATE__)
    })`);
    if (state && state.shell && shellAt < 0) shellAt = Date.now() - t0;
    if (state && state.rows > 0) firstRealAt = Date.now() - t0;
    if (firstRealAt < 0) await sleep(100);
  }
  const boot = await ev(`(async () => {
    const s = await window.ipopReal.invoke('snapshot', {});
    const t = s && s.data ? s.data : null;
    return { startedAt: t ? t.startedAt : null, engine: t && t.engine ? t.engine.status : null,
      adapters: t && t.adapters ? t.adapters.length : 0, cached: t ? t.cached : null,
      snapshotAt: t ? t.snapshotAt : 0, now: Date.now() };
  })()`);

  /* 2) 遥测 tick 的渲染成本：MutationObserver 统计每秒改写节点数 */
  await ev(`(() => {
    window.__P = { mut: 0, chars: 0, added: 0, ticks: 0 };
    const view = document.querySelector('#view');
    window.__P.obs = new MutationObserver(muts => {
      for (const m of muts) {
        window.__P.mut++;
        if (m.type === 'characterData') window.__P.chars++;
        window.__P.added += m.addedNodes.length;
      }
    });
    window.__P.obs.observe(view, { subtree: true, childList: true, characterData: true, attributes: true });
    window.__P.mo = new MutationObserver(() => { window.__P.replaced = (window.__P.replaced || 0) + 1; });
    window.__P.mo.observe(document.querySelector('#view'), { childList: true });
    return 'ok';
  })()`);

  /* 3) 引擎调用往返耗时（连续 5 次取中位数） */
  const calls = {};
  for (const method of ['snapshot', 'diagnostics', 'system.info']) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const a = Date.now();
      await ev(`window.ipopReal.invoke(${JSON.stringify(method)}, {})`);
      times.push(Date.now() - a);
      await sleep(60);
    }
    times.sort((x, y) => x - y);
    calls[method] = { median: times[2], min: times[0], max: times[4] };
  }

  /* 4) 页面切换：hash → 下一帧内容就绪 */
  const nav = {};
  for (const route of ['#/stats', '#/traffic', '#/capture', '#/services', '#/overview']) {
    const a = Date.now();
    await ev(`(async () => {
      location.hash = ${JSON.stringify(route)};
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);
    nav[route] = Date.now() - a;
    await sleep(150);
  }

  /* 5) 进程内存与 CPU：观察窗口内按秒采样，CPU 用 /proc 计时差 */
  const samples = [];
  let perKind = {};
  const prevTicks = new Map();
  let prevAt = Date.now();
  let tableDump = [];
  const observeUntil = Date.now() + OBSERVE_MS;
  while (Date.now() < observeUntil) {
    const lines = await ps();
    /* 只统计本次拉起的进程树，避免把上一次测试残留的 Electron 计进来。 */
    const parentOf = new Map();
    const argsOf = new Map();
    const rssOf = new Map();
    for (const l of lines) {
      const p = l.trim().split(/\s+/);
      const pid = Number(p[0]) || 0;
      if (!pid) continue;
      parentOf.set(pid, Number(p[1]) || 0);
      rssOf.set(pid, Number(p[2]) || 0);
      argsOf.set(pid, p.slice(4).join(' '));
    }
    const tree = [child.pid];
    const mine = [];
    while (tree.length) {
      const pid = tree.shift();
      for (const [p, pp] of parentOf) if (pp === pid) tree.push(p);
      const cmd = argsOf.get(pid);
      if (cmd) mine.push({ pid, rss: rssOf.get(pid) || 0, cmd });
    }
    const byPid = new Map();
    const thisSample = {};
    for (const entry of mine) {
      const kind = label(entry.cmd);
      if (kind === 'other') continue;
      byPid.set(entry.pid, kind);
      const bucket = thisSample[kind] || (thisSample[kind] = { rss: 0, cpuPerSec: 0, count: 0 });
      bucket.rss += entry.rss;
      bucket.count++;
      const ticks = cpuTicks(entry.pid);
      const prev = prevTicks.get(entry.pid);
      if (prev != null) bucket.cpuPerSec += (ticks - prev) / CLK * 1000 / Math.max(1, Date.now() - prevAt);
      prevTicks.set(entry.pid, ticks);
    }
    perKind = thisSample;
    for (const pid of Array.from(prevTicks.keys())) if (!byPid.has(pid)) prevTicks.delete(pid);
    const dom = await ev(`(() => {
      const p = window.__P || {};
      return { mut: p.mut || 0, chars: p.chars || 0, added: p.added || 0, replaced: p.replaced || 0,
        nodes: document.querySelectorAll('*').length,
        rows: document.querySelectorAll('#view table.data tbody tr').length };
    })()`);
    if (samples.length === 1) tableDump = mine.slice();
    const kinds = Object.keys(perKind);
    samples.push({
      at: Date.now() - t0,
      totalRss: kinds.reduce((a, k) => a + perKind[k].rss, 0),
      appRss: kinds.reduce((a, k) => a + (k === 'xvfb' ? 0 : perKind[k].rss), 0),
      appCpu: kinds.reduce((a, k) => a + (k === 'xvfb' ? 0 : perKind[k].cpuPerSec), 0),
      procs: Object.keys(thisSample).reduce((a, k) => a + thisSample[k].count, 0), dom
    });
    for (const k of kinds) perKind[k].cpuPerSec = 0;
    prevAt = Date.now();
    await sleep(1000);
  }

  /* 6) 堆使用 */
  const heap = await ev(`(async () => {
    const m = performance.memory ? { used: Math.round(performance.memory.usedJSHeapSize / 1048576),
      total: Math.round(performance.memory.totalJSHeapSize / 1048576) } : null;
    return m;
  })()`);

  kill();
  await sleep(500);

  const tail = samples.slice(-4);
  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const mutSeries = samples.map(s => s.dom ? s.dom.mut : 0).map((v, i, a) => i ? v - a[i - 1] : v).slice(1);
  const replaceSeries = samples.map(s => s.dom ? s.dom.replaced : 0).map((v, i, a) => i ? v - a[i - 1] : v).slice(1);
  const kinds = Object.keys(perKind);
  console.log(JSON.stringify({
    startup: { pageTargetMs: tPage, shellMs: shellAt, firstRealContentMs: firstRealAt, boot },
    engineCallMs: calls,
    navigationMs: nav,
    memoryByKindMb: kinds.reduce((o, k) => (o[k] = Math.round(perKind[k].rss / 1024), o), {}),
    memory: {
      steadyAppTotalMb: Math.round(avg(tail.map(s => s.appRss)) / 1024),
      peakAppTotalMb: Math.round(Math.max.apply(null, samples.map(s => s.appRss)) / 1024),
      processes: Math.max.apply(null, samples.map(s => s.procs)),
      jsHeapMb: heap ? heap.used : null
    },
    processTable: tableDump.map(m => ({ mb: Math.round(m.rss / 1024), kind: label(m.cmd), cmd: m.cmd.slice(0, 90) })),
    idleCpuPctPerCore: {
      steady: Math.round(avg(tail.map(s => s.appCpu)) * 10) / 10,
      peak: Math.round(Math.max.apply(null, samples.map(s => s.appCpu)) * 10) / 10,
      series: samples.map(s => Math.round(s.appCpu * 10) / 10)
    },
    render: {
      domNodes: samples.length ? samples[samples.length - 1].dom.nodes : null,
      mutationsPerSecond: mutSeries, fullPageReplacesPerSecond: replaceSeries,
      charsChanged: samples.length ? samples[samples.length - 1].dom.chars : null
    }
  }, null, 2));
  process.exitCode = 0;
})().catch(err => { console.error('PERF_PROBE_FAILED ' + (err && err.stack || err)); process.exitCode = 1; });
