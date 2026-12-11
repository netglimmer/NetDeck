'use strict';
/* 测速仪表盘与结果页的实机 UI 回归：空闲 -> 1 Mbps 限速实时仪表 -> 自动弹出结果
   -> 关闭弹窗后的结果卡，并覆盖方向、字节口径、UDP 去重与历史 A/B 可信度。
   所有发包用例固定 1 Mbps，遵守“测试不允许满速”的约束。 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9391);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-speedtest-ui-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-speedtest-ui.log';

let failed = 0;
function record(name, ok, detail) {
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function rateOf(text) {
  const m = String(text || '').match(/([\d.]+)/);
  return m ? Number(m[1]) : NaN;
}
function nearOne(text) {
  const n = rateOf(text);
  return n > 0.6 && n < 1.6;
}

const UTIL = `
  window.__U = {
    wait: ms => new Promise(r => setTimeout(r, ms || 250)),
    real: (method, params) => window.ipopReal.invoke(method, params || {}),
    hash: async h => { location.hash = h; await window.__U.wait(600); },
    text: sel => { const el = document.querySelector(sel); return el ? el.textContent.replace(/\\s+/g, ' ').trim() : null; },
    count: sel => document.querySelectorAll(sel).length,
    setVal: async (sel, value, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__U.wait(ms == null ? 250 : ms);
      return 'ok';
    },
    click: async (sel, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.click();
      await window.__U.wait(ms == null ? 350 : ms);
      return 'ok';
    }
  };
  true;
`;

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1440x1000x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  let client = null;
  const exceptions = [];
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        exceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
    });
    async function evaluate(expr) {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    }
    async function shot(file) {
      try {
        const png = await client.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(png.data, 'base64'));
      } catch (err) {
        console.log('WARN screenshot failed: ' + err.message);
      }
    }
    await evaluate(UTIL);
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      ready = await evaluate(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`);
      if (!ready) await sleep(400);
    }
    record('应用启动并暴露真实引擎', ready);
    if (!ready) throw new Error('应用未就绪');
    /* 与 ui-smoke 同一竞态：首屏导航提交前注入的 window.__U 会被提交动作丢掉，
       之后第一次 __U.* 就是 undefined。就绪后确认工具脚本仍在，必要时补注入。 */
    if (!(await evaluate('!!(window.__U && window.__U.hash)'))) await evaluate(UTIL);

    const port = await freePort();
    const prepared = await evaluate(`(async () => {
      const U = window.__U;
      const srvCfg = await U.real('speedtest.updateConfig', ${JSON.stringify({
        role: 'server', port, bind: '127.0.0.1', duration: 3, parallel: 2, protocol: 'tcp', mode: 'throttle', bitrate: 1
      })});
      if (!srvCfg.ok) return 'config:' + srvCfg.error;
      const srv = await U.real('speedtest.startServer', {});
      if (!srv.ok) return 'server:' + srv.error;
      const cfg = await U.real('speedtest.updateConfig', ${JSON.stringify({
        role: 'client', host: '127.0.0.1', port, duration: 3, parallel: 2, protocol: 'tcp',
        mode: 'throttle', bitrate: 1, tcpBlock: 65536, omit: 0, reverse: false
      })});
      if (!cfg.ok) return 'config:' + cfg.error;
      await U.hash('#/speedtest');
      return 'ok';
    })()`);
    record('服务端与客户端配置就绪', prepared === 'ok', prepared);

    let idle = null;
    for (let i = 0; i < 20; i++) {
      idle = await evaluate(`(() => {
        const hero = document.querySelector('.speedtest-hero');
        return hero ? {
          text: hero.textContent.replace(/\\s+/g, ' ').trim(),
          value: (document.querySelector('.speedtest-hero-value') || {}).textContent,
          cards: document.querySelectorAll('.stat-card').length,
          labels: Array.from(document.querySelectorAll('.stat-card .stat-label')).map(e => e.textContent.trim()),
          configBar: !!document.querySelector('.speedtest-configbar'),
          configText: (document.querySelector('.speedtest-configbar') || {}).textContent
        } : null;
      })()`);
      if (idle) break;
      await sleep(300);
    }
    record('空闲时仪表盘给出目标与配置',
      !!idle && /等待开始/.test(idle.text) && /127\.0\.0\.1/.test(idle.text) && /定额限速/.test(idle.text),
      idle && idle.text);
    record('首次进入时页面以配置摘要条代替内联配置卡', !!idle && idle.configBar && /127\.0\.0\.1/.test(String(idle.configText)), idle && idle.configText);
    record('空闲读数显示目标码率 1 Mbps',
      !!idle && rateOf(idle.value) === 1,
      idle && idle.value);
    record('KPI 四卡为平均/峰值/达成率/时延',
      !!idle && idle.cards === 4 &&
        ['平均带宽', '峰值带宽', '目标达成率', '时延 RTT'].every(l => idle.labels.indexOf(l) >= 0),
      idle && idle.labels.join(' | '));

    /* 测速配置收进按钮弹窗：页面只留摘要，字段全部在弹窗里。 */
    const configModal = await evaluate(`(async () => {
      const U = window.__U;
      const btn = document.querySelector('[data-action="speedtest-config"]');
      if (!btn) return { step: 'missing-button' };
      btn.click();
      await U.wait(400);
      const out = {
        open: !!document.querySelector('[data-speedtest-config-modal]'),
        fields: ['speedtest-host', 'speedtest-port', 'speedtest-duration', 'speedtest-parallel', 'speedtest-tcpblock', 'speedtest-bitrate']
          .filter(r => !!document.querySelector('[data-role="' + r + '"]')).length,
        roleSwitch: !!document.querySelector('.overlay [data-action="speedtest-role"]'),
        protocolSwitch: !!document.querySelector('.overlay [data-action="speedtest-protocol"]')
      };
      const close = document.querySelector('.overlay [data-action="close-modal"]');
      if (close) close.click();
      await U.wait(300);
      out.closed = !document.querySelector('[data-speedtest-config-modal]');
      return out;
    })()`);
    record('测速配置按钮打开弹窗且包含全部字段',
      !!configModal && configModal.open && configModal.fields === 6 && configModal.roleSwitch && configModal.protocolSwitch && configModal.closed,
      JSON.stringify(configModal));

    /* 复现用户截图里的旧口径：full 模式跑满千兆，配置里却留着 10 Mbps。
       摘要必须写“极限压测”，不能出现“目标 10 Mbps / 达成 7319%”。
       同时用发送/接收明显不同的合成报告钉住方向与字节口径，不产生真实发包。 */
    const summaryGuard = await evaluate(`(() => {
      const originalSummary = window.NetDeckSpeedtestSummary;
      let summaryDefect = '';
      /* 产品缺陷必须单独记 FAIL；仅在已确认 totalBytes 未定义时注入测试窗口全局值，
         以便继续验证同一摘要的其余真实逻辑，不修改产品文件，也不把缺陷算作通过。 */
      function renderSummary(report) {
        try {
          return originalSummary(report);
        } catch (err) {
          const message = String((err && err.message) || err);
          if (!summaryDefect && /totalBytes is not defined/.test(message)) {
            summaryDefect = message;
            window.totalBytes = Number(report && report.receivedBytes) || 0;
            window.NetDeckSpeedtestSummary = function (next) {
              window.totalBytes = Number(next && next.receivedBytes) || 0;
              return originalSummary(next);
            };
            return window.NetDeckSpeedtestSummary(report);
          }
          throw err;
        }
      }
      function probe(report, check) {
        try {
          const root = document.createElement('div');
          root.innerHTML = renderSummary(report);
          const text = root.textContent.replace(/\\s+/g, ' ').trim();
          const value = (root.querySelector('.speedtest-result-value') || {}).textContent || '';
          const label = (root.querySelector('.speedtest-result-label') || {}).textContent || '';
          const rows = Array.from(root.querySelectorAll('.speedtest-compare-row')).map(row =>
            (row.querySelector('.speedtest-compare-label') || {}).textContent + '=' + (row.querySelector('.speedtest-compare-value') || {}).textContent);
          return { ok: !!check({ root, text, value, label, rows }), value, label, rows,
            detail: text.slice(0, 220) };
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      }
      const rtt = { samples: 4, min: 0.1, avg: 0.2, max: 0.4, p95: 0.3 };
      const full = probe({
        role: 'server', protocol: 'tcp', mode: 'full', bitrate: 10, targetMbps: null,
        parallel: 8, seconds: 20, requestedDuration: 20, finishedAt: Date.now(),
        receiverStatsAvailable: true,
        client: { bytes: 919900000, avgMbps: 746.89, peakMbps: 780, points: [700, 750] },
        server: { bytes: 915000000, mbps: 731.94, avgMbps: 731.94, peakMbps: 770, points: [700, 740] },
        rtt, error: ''
      }, x => /极限压测/.test(x.text) && !/目标 10 Mbps|7319|speedtest-compare-label">目标码率/.test(x.root.innerHTML));
      const reverseClient = probe({
        role: 'client', protocol: 'tcp', mode: 'throttle', bitrate: 1, targetMbps: 1,
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 65536, omit: 0,
        reverse: true, receiverStatsAvailable: true, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 375000, sentBytes: 374000, receivedBytes: 360000,
        measuredAvgMbps: 0.84,
        client: { bytes: 360000, avgMbps: 0.84, peakMbps: 0.9, points: [0.8, 0.88] },
        server: { bytes: 375000, avgMbps: 1, peakMbps: 1.02, points: [1, 1] }, rtt, error: ''
      }, x => /0\\.84/.test(x.value) && /接收端 · 客户端/.test(x.label) &&
        x.rows.some(r => /对端发送=1\\.00/.test(r)) && x.rows.some(r => /本机接收=0\\.84/.test(r)) &&
        /提交 .*回执 .*实收/.test(x.text));
      const serverReverse = probe({
        role: 'server', protocol: 'tcp', mode: 'throttle', bitrate: 1, targetMbps: 1,
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 65536, omit: 0,
        reverse: true, receiverStatsAvailable: false, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 375000, sentBytes: 374000, receivedBytes: null,
        client: { bytes: 0, avgMbps: 0, peakMbps: 0, points: [] },
        server: { bytes: 375000, avgMbps: 0.98, peakMbps: 1, points: [1, 0.96] }, rtt, error: ''
      }, x => /0\\.98/.test(x.value) && /发送端 · 服务端/.test(x.label) &&
        /接收统计不可用/.test(x.text) && /实收 不可用/.test(x.text) &&
        /当前读数不是接收吞吐，不能据此判断链路容量/.test(x.text) &&
        !/达成|贴近目标|容量达标|链路容量充足/.test(x.text) &&
        x.rows.some(r => /对端接收=统计不可用/.test(r)));
      const udp = probe({
        role: 'client', protocol: 'udp', mode: 'full', udpMode: 'rate', bitrate: 1, targetMbps: 1,
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 1400, omit: 0,
        reverse: false, receiverStatsAvailable: true, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 375000, sentBytes: 373000, receivedBytes: 360000,
        client: { bytes: 375000, avgMbps: 0.99, peakMbps: 1, points: [1, 0.98] },
        server: { bytes: 360000, avgMbps: 0.91, peakMbps: 0.96, points: [0.9, 0.92],
          udp: { uniqueReceived: 97, packets: 97, expectedPackets: 100, lostPackets: 3,
            duplicates: 3, reordered: 2, outOfOrder: 2, lossPct: 3, jitterMs: 0.4 } }, rtt, error: ''
      }, x => /0\\.91/.test(x.value) && /接收端 · 服务端/.test(x.label) &&
        /UDP 唯一接收 97 \\/ 100 包，丢包 3\\.000%（3 包），重复 3 包（不计入吞吐或丢包），乱序 2 包/.test(x.text));
      const pps = probe({
        role: 'client', protocol: 'udp', mode: 'full', udpMode: 'pps', bitrate: 1, targetMbps: 1,
        targetPps: 1000, submittedPackets: 2500, submittedPps: 833.3,
        receivedPps: 800, ppsAchievementPct: 80, udpBurst: 32, udpWindow: 256, adaptive: true,
        udpAdaptive: { initialWindow: 256, finalWindow: 128, changes: 2, lastReason: 'packet-loss' },
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 1400, omit: 0,
        reverse: false, receiverStatsAvailable: true, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 3500000, sentBytes: 3490000, receivedBytes: 3360000,
        client: { bytes: 3500000, avgMbps: 0.93, peakMbps: 1, points: [0.9, 0.96] },
        server: { bytes: 3360000, avgMbps: 0.89, peakMbps: 0.96, seconds: 3, points: [0.9, 0.92],
          udp: { uniqueReceived: 2400, packets: 2400, expectedPackets: 2500, lostPackets: 100,
            duplicates: 0, reordered: 0, outOfOrder: 0, lossPct: 4, jitterMs: 0.4 } }, rtt, error: ''
      }, x => /pps 开环/.test(x.text) && /目标 pps/.test(x.text) && /提交 pps/.test(x.text) &&
        /接收 pps/.test(x.text) && /80\\.0%/.test(x.text) && /不是严格限速上限/.test(x.text) &&
        /256 → 128/.test(x.text) && !/speedtest-compare-label">目标码率/.test(x.root.innerHTML));
      const clockRtt = {
        samples: 6, min: 0.1, avg: 0.2, max: 0.5, p95: 0.3,
        clockOffset: { samples: 5, median: 1900, min: 1880, max: 1905, spread: 25 }
      };
      const emptyClock = {
        samples: 0, min: null, avg: null, max: null, p95: null,
        clockOffset: { samples: 0, median: null, min: null, max: null, spread: null }
      };
      const linkBase = {
        role: 'client', protocol: 'udp', mode: 'throttle', udpMode: 'rate', bitrate: 1, targetMbps: 1,
        parallel: 1, seconds: 2, requestedDuration: 2, blockSize: 1472, omit: 0,
        reverse: false, receiverStatsAvailable: true, host: '10.0.0.5', port: 15201,
        finishedAt: Date.now(), submittedBytes: 250000, sentBytes: 249000, receivedBytes: 248000,
        client: { bytes: 250000, avgMbps: 1, peakMbps: 1.02, points: [1] },
        server: { bytes: 248000, avgMbps: 0.99, peakMbps: 1, points: [1] }
      };
      const linkTight = probe(Object.assign({}, linkBase, {
        link: { iface: 'ETH', mtu: 1400, mss: 1360, udpPayloadMax: 1372, source: 'route' },
        rtt: { client: clockRtt, server: clockRtt }, error: ''
      }), x => /本机链路 · MTU/.test(x.text) && /MTU 1400/.test(x.text) && /推算 MSS 1360/.test(x.text) &&
        /UDP 单包上限 1372/.test(x.text) && /UDP 分片风险/.test(x.text) && /降到 1372 以下/.test(x.text) &&
        /两端时钟差/.test(x.text) && /\\+1900 ms/.test(x.text) && /RFC 3550/.test(x.text));
      const linkJumbo = probe(Object.assign({}, linkBase, {
        link: { iface: 'ETH', mtu: 9000, mss: 8960, udpPayloadMax: 8972, source: 'subnet' },
        rtt: { client: emptyClock, server: emptyClock }, error: ''
      }), x => /MTU 9000/.test(x.text) && /同网段/.test(x.text) &&
        !/UDP 分片风险/.test(x.text) && !/两端时钟差/.test(x.text));
      const linkNone = probe(Object.assign({}, linkBase, {
        rtt: { client: { samples: 4, min: 0.1, avg: 0.2, max: 0.4, p95: 0.3 } }, error: ''
      }), x => !/本机链路/.test(x.text) && !/两端时钟差/.test(x.text) && /时延 RTT/.test(x.text));
      return { full, reverseClient, serverReverse, udp, pps, linkTight, linkJumbo, linkNone, summaryDefect };
    })()`);
    record('极限压测摘要不把配置码率当目标',
      !!summaryGuard && summaryGuard.full.ok,
      summaryGuard && (summaryGuard.full.error || summaryGuard.full.detail));
    record('摘要事实行不引用未定义变量（产品缺陷）',
      !!summaryGuard && !summaryGuard.summaryDefect,
      summaryGuard && summaryGuard.summaryDefect);
    record('反向客户端摘要主读数取客户端接收平均',
      !!summaryGuard && summaryGuard.reverseClient.ok,
      summaryGuard && (summaryGuard.reverseClient.error || summaryGuard.reverseClient.detail));
    record('摘要带本机链路 MTU 与 UDP 分片风险、两端时钟差说明',
      !!summaryGuard && summaryGuard.linkTight.ok,
      summaryGuard && (summaryGuard.linkTight.error || summaryGuard.linkTight.detail));
    record('大 MTU 与无时钟样本时不凭空生成分片警告与时钟差行',
      !!summaryGuard && summaryGuard.linkJumbo.ok,
      summaryGuard && (summaryGuard.linkJumbo.error || summaryGuard.linkJumbo.detail));
    record('缺少链路与时钟数据时宁可空着也不伪造 MTU/时钟差',
      !!summaryGuard && summaryGuard.linkNone.ok,
      summaryGuard && (summaryGuard.linkNone.error || summaryGuard.linkNone.detail));
    record('服务端反向摘要标记接收不可用且不伪造达成率',
      !!summaryGuard && summaryGuard.serverReverse.ok,
      summaryGuard && (summaryGuard.serverReverse.error || summaryGuard.serverReverse.detail));
    record('UDP 摘要区分唯一接收、重复、乱序与丢包',
      !!summaryGuard && summaryGuard.udp.ok,
      summaryGuard && (summaryGuard.udp.error || summaryGuard.udp.detail));
    record('UDP pps 摘要展示提交/接收 pps、目标口径和自适应窗口',
      !!summaryGuard && summaryGuard.pps.ok,
      summaryGuard && (summaryGuard.pps.error || summaryGuard.pps.detail));

    const directionViews = await evaluate(`(() => {
      const realState = window.IPOP.state;
      const base = {
        role: 'client', protocol: 'tcp', mode: 'throttle', bitrate: 1, targetMbps: 1,
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 65536, omit: 0,
        reverse: true, receiverStatsAvailable: false, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 375000, sentBytes: 374000, receivedBytes: null,
        sendMbps: 0.98, recvMbps: null, achievementPct: null, error: '',
        client: { bytes: 0, avgMbps: 0, peakMbps: 0, points: [] },
        server: { bytes: 375000, avgMbps: 0.98, peakMbps: 1, points: [1, 0.96] }
      };
      function page(speedtest) {
        const root = document.createElement('div');
        root.innerHTML = window.Pages.speedtest(Object.assign({}, realState, { real: true, speedtest }));
        return root;
      }
      const live = page({
        config: { role: 'client', protocol: 'tcp', mode: 'throttle', bitrate: 1, parallel: 2,
          duration: 3, host: '127.0.0.1', port: 5201, tcpBlock: 65536, omit: 0, reverse: true },
        client: { running: true, reverse: true, protocol: 'tcp', parallel: 2, duration: 3,
          elapsed: 1.5, progressPct: 50, mbps: 0.84, avgMbps: 0.84, peakMbps: 0.9,
          bytes: 315000, serverBytes: 375000, serverMbps: 1, targetMbps: 1, achievementPct: 84,
          points: [0.8, 0.88], serverPoints: [1, 1], labels: ['1.0', '1.5'] },
        server: { running: true, peers: [] }, lastReport: null, history: [], compareIds: []
      });
      const liveText = live.textContent.replace(/\\s+/g, ' ').trim();
      const legends = Array.from(live.querySelectorAll('.legend-item')).map(e => e.textContent.trim());
      const serverReverse = Object.assign({}, base, { role: 'server' });
      const server = page({
        config: { role: 'server', protocol: 'tcp', bind: '127.0.0.1', port: 5201, maxSessions: 0 },
        client: { running: false }, server: { running: false, peers: [] },
        lastReport: serverReverse, history: [serverReverse], compareIds: []
      });
      const row = server.querySelector('.speedtest-history-row');
      const rowText = row ? row.textContent.replace(/\\s+/g, ' ').trim() : '';
      const metric = row ? (row.querySelector('.speedtest-history-metric') || {}).textContent.replace(/\\s+/g, ' ').trim() : '';
      const hero = server.querySelector('.speedtest-hero');
      const heroText = hero ? hero.textContent.replace(/\\s+/g, ' ').trim() : '';
      const heroValue = hero ? (hero.querySelector('.speedtest-hero-value') || {}).textContent : '';
      const pill = hero ? (hero.querySelector('.speedtest-pill') || {}).textContent : '';
      return {
        live: { ok: /正在测速 · 接收端 · 反向 -R/.test(liveText) && /对端发送/.test(liveText) &&
          /本机已接收/.test(liveText) && !/本机已提交/.test(liveText) &&
          legends.indexOf('发送（对端）') >= 0 && legends.indexOf('接收（本机）') >= 0,
          text: liveText.slice(0, 220), legends },
        history: { ok: /服务端 · 发送/.test(rowText) && /反向 -R/.test(rowText) &&
          /接收统计不可用/.test(rowText) && /Mbps · 发送/.test(metric) && !/接收达成/.test(rowText),
          text: rowText.slice(0, 220), metric },
        dashboard: { ok: /发送端 · 服务端/.test(heroText) && /接收统计不可用/.test(heroText) &&
          /0\\.98/.test(heroValue) && /接收统计不可用/.test(pill) && !/达成 \\d/.test(heroText),
          text: heroText.slice(0, 220), value: heroValue }
      };
    })()`);
    record('反向实时仪表区分对端发送与本机已接收',
      !!directionViews && directionViews.live.ok,
      directionViews && (directionViews.live.text + ' | ' + directionViews.live.legends.join('|')));
    record('服务端反向历史行标注发送及接收不可用徽标',
      !!directionViews && directionViews.history.ok,
      directionViews && (directionViews.history.text + ' | ' + directionViews.history.metric));
    record('服务端反向仪表盘保留发送读数且不显示达成率',
      !!directionViews && directionViews.dashboard.ok,
      directionViews && (directionViews.dashboard.text + ' | ' + directionViews.dashboard.value));

    const ppsViews = await evaluate(`(() => {
      const realState = window.IPOP.state;
      const config = {
        role: 'client', protocol: 'udp', udpMode: 'pps', mode: 'full', bitrate: 1,
        udpPps: 1000, udpBurst: 32, udpWindow: 128, adaptive: true,
        parallel: 2, duration: 3, host: '127.0.0.1', port: 5201,
        tcpBlock: 65536, udpBlock: 1400, omit: 0, reverse: false
      };
      const udp = { uniqueReceived: 950, packets: 950, expectedPackets: 1000, lostPackets: 50,
        duplicates: 0, reordered: 0, outOfOrder: 0, lossPct: 5, jitterMs: 0.4 };
      const rtt = { samples: 4, min: 0.1, avg: 0.2, max: 0.4, p95: 0.3 };
      const report = {
        id: 'pps-report', role: 'client', protocol: 'udp', udpMode: 'pps', mode: 'full',
        bitrate: 1, targetMbps: 1, targetPps: 1000, submittedPps: 1200, receivedPps: 950,
        ppsAchievementPct: 95, submittedPackets: 3000, udpBurst: 32, udpWindow: 128, adaptive: true,
        udpAdaptive: { initialWindow: 128, finalWindow: 128, changes: 0, lastReason: '' },
        parallel: 2, seconds: 3, requestedDuration: 3, blockSize: 1400, omit: 0,
        reverse: false, receiverStatsAvailable: true, host: '127.0.0.1', port: 5201,
        finishedAt: Date.now(), submittedBytes: 4200000, sentBytes: 4190000, receivedBytes: 3990000,
        sendMbps: 11.2, recvMbps: 10.64, achievementPct: 1064,
        client: { bytes: 4200000, avgMbps: 11.2, peakMbps: 12, points: [11, 12] },
        server: { bytes: 3990000, avgMbps: 10.64, peakMbps: 11.4, points: [10.5, 10.8], udp }, rtt, error: ''
      };
      function page(speedtest) {
        const root = document.createElement('div');
        root.innerHTML = window.Pages.speedtest(Object.assign({}, realState, { real: true, speedtest }));
        return root;
      }
      function inspect(root) {
        const hero = root.querySelector('.speedtest-hero');
        return {
          root,
          text: root.textContent.replace(/\\s+/g, ' ').trim(),
          heroText: hero ? hero.textContent.replace(/\\s+/g, ' ').trim() : '',
          heroValue: hero ? (hero.querySelector('.speedtest-hero-value') || {}).textContent : '',
          heroUnit: hero ? (hero.querySelector('.speedtest-hero-unit') || {}).textContent : '',
          labels: Array.from(root.querySelectorAll('.stat-card .stat-label')).map(e => e.textContent.trim())
        };
      }
      const client = page({
        config,
        client: { running: true, protocol: 'udp', udpMode: 'pps', parallel: 2, duration: 3,
          elapsed: 1.5, progressPct: 50, mbps: 12, avgMbps: 11.2, peakMbps: 12,
          bytes: 4200000, serverBytes: 3990000, serverMbps: 10.64,
          targetMbps: 1, targetPps: 1000, submittedPps: 1200, receivedPps: 950,
          ppsAchievementPct: 95, udpWindow: 128, adaptiveChanges: 2, udp,
          points: [11, 12], serverPoints: [10.5, 10.8], labels: ['1.0', '1.5'], rtt },
        server: { running: true, peers: [] }, lastReport: null, history: [], compareIds: []
      });
      const clientView = inspect(client);
      const peer = {
        id: 'pps-peer', key: '127.0.0.1:41000', ip: '127.0.0.1', protocol: 'udp', udpMode: 'pps',
        mode: 'full', bitrate: 1, targetMbps: 1, targetPps: 1000, receivedPps: 950,
        ppsAchievementPct: 95, udpWindow: 128, adaptiveChanges: null, streams: 2,
        mbps: 12, avgMbps: 10.64, peakMbps: 12, bytes: 3990000, seconds: 3, udp, rtt,
        points: [10.5, 10.8], labels: ['1.0', '1.5'], wave: true
      };
      const server = page({
        config: Object.assign({}, config, { role: 'server', bind: '127.0.0.1' }),
        client: { running: false }, server: { running: true, mbps: 12, totalBytes: 3990000, peers: [peer] },
        lastReport: null, history: [], compareIds: []
      });
      const serverView = inspect(server);
      const peerText = (server.querySelector('.speedtest-peer') || {}).textContent || '';
      const idle = inspect(page({
        config, client: { running: false }, server: { running: false, peers: [] },
        lastReport: null, history: [], compareIds: []
      }));
      const history = inspect(page({
        config, client: { running: false }, server: { running: false, peers: [] },
        lastReport: null, history: [report], compareIds: []
      }));
      const historyRow = history.root.querySelector('.speedtest-history-row');
      function modal(udpMode) {
        const root = document.createElement('div');
        root.innerHTML = window.Pages.speedtestConfigModal(Object.assign({}, realState, {
          real: true, speedtest: { config: Object.assign({}, config, { udpMode }) }
        }));
        return root;
      }
      const ppsModal = modal('pps');
      const rateModal = modal('rate');
      const ppsField = ppsModal.querySelector('[data-role="speedtest-udppps"]');
      const burstField = ppsModal.querySelector('[data-role="speedtest-udpburst"]');
      const windowField = ppsModal.querySelector('[data-role="speedtest-udpwindow"]');
      return {
        client: { ok: Number(clientView.heroValue) === 950 && clientView.heroUnit === 'pps' &&
          /提交 1200(?:\\.00)? pps/.test(clientView.heroText) && /接收 950(?:\\.00)? pps/.test(clientView.heroText) &&
          /目标 1000(?:\\.00)? pps（比较基准）/.test(clientView.heroText) && /窗口 128 包 · 调整 2 次/.test(clientView.heroText) &&
          /接收 pps 达成率/.test(clientView.labels.join('|')) && !/目标 1 Mbps|目标达成率/.test(clientView.text) &&
          !clientView.root.querySelector('.chart-ref-line'), text: clientView.heroText },
        server: { ok: Number(serverView.heroValue) === 950 && serverView.heroUnit === 'pps' &&
          /目标 1000(?:\\.00)? pps（比较基准）/.test(serverView.heroText) && /接收 950(?:\\.00)? pps/.test(serverView.heroText) &&
          /接收 pps 达成率/.test(serverView.labels.join('|')) && !/合计目标|目标 1 Mbps/.test(serverView.text) &&
          /目标 1000(?:\\.00)? pps（比较基准） · 接收 950(?:\\.00)? pps · 窗口 128 包/.test(peerText.replace(/\\s+/g, ' ')),
          text: serverView.heroText + ' | ' + peerText.replace(/\\s+/g, ' ').trim() },
        idle: { ok: idle.heroValue === '1000' && idle.heroUnit === 'pps' &&
          /pps 开环压测/.test(idle.heroText) && /目标非严格上限/.test(idle.heroText) &&
          /突发 32 包 · 窗口 128 包/.test(idle.heroText), text: idle.heroText },
        history: { ok: !!historyRow && /pps 开环/.test(historyRow.textContent) &&
          /目标 1000(?:\\.00)? pps/.test(historyRow.textContent) && /接收 950(?:\\.00)? pps/.test(historyRow.textContent) &&
          /95\\.0%/.test(historyRow.textContent) && !/目标 1 Mbps|接收达成/.test(historyRow.textContent),
          text: historyRow ? historyRow.textContent.replace(/\\s+/g, ' ').trim() : '' },
        config: { ok: !!ppsField && ppsField.min === '1' && ppsField.max === '20000000' && ppsField.value === '1000' &&
          !!burstField && burstField.min === '1' && burstField.max === '256' &&
          !!windowField && windowField.min === '16' && windowField.max === '256' &&
          !ppsModal.querySelector('[data-role="speedtest-bitrate"]') &&
          !!ppsModal.querySelector('[data-action="speedtest-udpmode"][data-value="rate"]') &&
          !!ppsModal.querySelector('[data-action="speedtest-udpmode"][data-value="pps"]') &&
          !!ppsModal.querySelector('[data-action="speedtest-adaptive"]') &&
          /不是严格上限/.test(ppsModal.textContent) &&
          !!rateModal.querySelector('[data-role="speedtest-bitrate"]') &&
          !rateModal.querySelector('[data-role="speedtest-udppps"]'),
          text: ppsModal.textContent.replace(/\\s+/g, ' ').trim().slice(0, 260) }
      };
    })()`);
    record('客户端实时 pps hero 展示提交/接收/目标、窗口与调整次数',
      !!ppsViews && ppsViews.client.ok, ppsViews && ppsViews.client.text);
    record('服务端实时 pps hero 与 peer 使用唯一实收 pps 且不显示 Mbps 目标',
      !!ppsViews && ppsViews.server.ok, ppsViews && ppsViews.server.text);
    record('空闲 pps 配置明确目标为比较基准而非严格上限',
      !!ppsViews && ppsViews.idle.ok, ppsViews && ppsViews.idle.text);
    record('历史 pps 行展示模式、目标、接收与达成率',
      !!ppsViews && ppsViews.history.ok, ppsViews && ppsViews.history.text);
    record('UDP 配置弹窗区分 rate/pps 并限制 pps、突发、窗口范围',
      !!ppsViews && ppsViews.config.ok, ppsViews && ppsViews.config.text);

    /* 会话上限已解除：默认不限制，页面必须显示“不限”而不是 / 16。
       “会话容量”只在服务端角色的配置弹窗里渲染，取完要切回 client。
       配置改动一律走界面真实输入路径（直接 callReal 不会刷新渲染层缓存的配置）。 */
    const capacity = await evaluate(`(async () => {
      const U = window.__U;
      const btn = document.querySelector('[data-action="speedtest-role"][data-value="server"]');
      if (btn) { btn.click(); await U.wait(500); }
      const openBtn = document.querySelector('[data-action="speedtest-config"]');
      if (openBtn) { openBtn.click(); await U.wait(400); }
      const input = document.querySelector('[data-role="speedtest-maxsessions"]');
      const out = {
        role: (btn || {}).className,
        modal: !!document.querySelector('[data-speedtest-config-modal]'),
        value: input ? input.value : 'missing',
        text: (document.querySelector('#view') || {}).textContent.replace(/\\s+/g, ' '),
        openBar: document.querySelectorAll('.speedtest-timebar.is-open').length,
        solidFull: Array.prototype.filter.call(document.querySelectorAll('.speedtest-timebar > span'),
          s => s.parentElement.className.indexOf('is-open') === -1 && /width:\\s*100%/.test(s.getAttribute('style') || '')).length
      };
      return out;
    })()`);
    const capacityState = await evaluate(`window.__U.real('speedtest.getState', {}).then(r => r.ok ? { max: r.data.server.maxSessions } : { error: r.error })`);
    record('会话容量输入框默认为 0（不限制）', capacity.modal && capacity.value === '0' && capacityState && capacityState.max === 0,
      JSON.stringify({ value: capacity.value, state: capacityState }));
    record('服务端视图不再出现 16 路上限文案', /不限/.test(capacity.text) && !/\d+ \/ 16/.test(capacity.text),
      (capacity.text.match(/.{0,40}不限.{0,20}/) || [''])[0]);
    record('不限时用开放式容量条而非满格进度', capacity.openBar >= 1 && capacity.solidFull === 0,
      JSON.stringify({ openBar: capacity.openBar, solidFull: capacity.solidFull }));
    const capped = await evaluate(`(async () => {
      const U = window.__U;
      /* 弹窗打开期间后台页面暂停重绘，读数前先关掉弹窗，看到才是最新配置。 */
      const openPanel = async () => {
        const b = document.querySelector('[data-action="speedtest-config"]');
        if (b) { b.click(); await U.wait(400); }
      };
      const closePanel = async () => {
        const c = document.querySelector('.overlay [data-action="close-modal"]');
        if (c) { c.click(); await U.wait(400); }
      };
      await U.setVal('[data-role="speedtest-maxsessions"]', '32');
      await U.wait(900);
      const input = document.querySelector('[data-role="speedtest-maxsessions"]');
      const limitedValue = input ? input.value : 'missing';
      await closePanel();
      const text = (document.querySelector('#view') || {}).textContent.replace(/\\s+/g, ' ');
      const openBar = document.querySelectorAll('.speedtest-timebar.is-open').length;
      await openPanel();
      await U.setVal('[data-role="speedtest-maxsessions"]', '0');
      await U.wait(900);
      const back = (document.querySelector('[data-role="speedtest-maxsessions"]') || {}).value;
      await closePanel();
      const restText = (document.querySelector('#view') || {}).textContent.replace(/\\s+/g, ' ');
      const openBarBack = document.querySelectorAll('.speedtest-timebar.is-open').length;
      const client = document.querySelector('[data-action="speedtest-role"][data-value="client"]');
      if (client) { client.click(); await U.wait(400); }
      return { restored: back, unlimitedText: restText, openBar: openBarBack,
        state: { value: limitedValue, openBar: openBar, text: text } };
    })()`);
    record('填入正数即作为上限生效并写回引擎', capped.state.value === '32' && /最多 32 路会话/.test(capped.state.text),
      (String(capped.state.text).match(/.{0,24}32 路会话.{0,14}/) || ['missing'])[0]);
    record('设上限后不再显示开放式容量条', capped.state.openBar === 0, 'openBar=' + capped.state.openBar);
    record('改回 0 后重新变为不限制', capped.restored === '0' && /会话数不限/.test(capped.unlimitedText) && capped.openBar >= 1,
      JSON.stringify({ value: capped.restored, openBar: capped.openBar }));

    /* 中文输入法组词时 input 会被 isComposing 拦下，失焦的 change 是最后一道提交机会。
       时长字段在配置弹窗里，先打开弹窗再触发。 */
    const committed = await evaluate(`(async () => {
      const U = window.__U;
      const openBtn = document.querySelector('[data-action="speedtest-config"]');
      if (openBtn) { openBtn.click(); await U.wait(400); }
      const el = document.querySelector('[data-role="speedtest-duration"]');
      if (!el) return 'missing-field';
      el.focus();
      el.value = '2';
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 900));
      const st = await window.ipopReal.invoke('speedtest.getState', {});
      const close = document.querySelector('.overlay [data-action="close-modal"]');
      if (close) { close.click(); await U.wait(300); }
      return st.ok ? String(st.data.config.duration) : 'err:' + st.error;
    })()`);
    record('失焦提交的测速参数写回引擎', committed === '2', committed);
    await evaluate(`window.ipopReal.invoke('speedtest.updateConfig', { duration: 3 })`);

    /* 只在实际点击开始的一小段窗口包装桥接，记录渲染层真正交给引擎的 payload。
       omit/reverse 必须是 own-property，不能靠引擎默认值或原型继承蒙混过关。
       contextBridge 冻结 invoke 时，用同一真实调用的 CDP 调用帧读取 params 作为兜底。 */
    let payloadBreakpoint = '';
    try {
      /* 动态定位 callReal 内真实 invoke 调用行，避免硬编码行号随 app.js 增删而失效。 */
      const appLines = fs.readFileSync(require('node:path').join(APP_DIR, 'js', 'app.js'), 'utf8').split('\n');
      let invokeLine = appLines.findIndex(l => l.includes('realBridge.invoke(method, params'));
      if (invokeLine < 0) invokeLine = appLines.findIndex(l => l.includes('function callReal(method, params'));
      await client.send('Debugger.enable');
      const bp = await client.send('Debugger.setBreakpointByUrl', {
        urlRegex: '.*/js/app\\.js$', lineNumber: invokeLine,
        /* 条件为假不会暂停渲染进程；借条件表达式的副作用读取真实调用帧参数。 */
        condition: "method === 'speedtest.startClient' ? (window.__startClientPayloadProbe = { omit: params.omit, reverse: params.reverse, ownOmit: Object.prototype.hasOwnProperty.call(params, 'omit'), ownReverse: Object.prototype.hasOwnProperty.call(params, 'reverse') }, false) : false"
      });
      payloadBreakpoint = bp.breakpointId;
    } catch (err) {
      console.log('WARN startClient CDP payload breakpoint unavailable: ' + err.message);
    }
    const started = await evaluate(`(async () => {
      const bridge = window.ipopReal;
      const original = bridge && bridge.invoke;
      let payload = null;
      let error = '';
      let clicked = false;
      const wrapper = function (method, params) {
        if (method === 'speedtest.startClient') payload = Object.assign({}, params || {});
        return original.apply(this, arguments);
      };
      /* contextBridge 暴露的对象通常被冻结；Reflect.set 失败时不能把“不可包装”
         误判成产品没有传参，按题目要求跳过该断言，真实开始测速照常执行。 */
      const canWrap = typeof original === 'function' && Reflect.set(bridge, 'invoke', wrapper) === true;
      try {
        const button = document.querySelector('[data-action="speedtest-start"]');
        if (!button) throw new Error('missing start button');
        button.click();
        clicked = true;
        await window.__U.wait(80);
      } catch (err) {
        error = String((err && err.message) || err);
      } finally {
        if (canWrap) bridge.invoke = original;
      }
      return { canWrap, payload, error, clicked, restored: !canWrap || bridge.invoke === original };
    })()`);
    const debugPayload = await evaluate(`window.__startClientPayloadProbe || null`);
    const capturedPayload = (started && started.payload) || debugPayload;
    if (payloadBreakpoint) {
      try { await client.send('Debugger.removeBreakpoint', { breakpointId: payloadBreakpoint }); } catch { }
    }
    try { await client.send('Debugger.disable'); } catch { }
    record('开始测速按钮可用', !!started && started.clicked && !started.error, started && (started.error || 'clicked'));
    const p = capturedPayload || {};
    const ownOmit = p.ownOmit === true || Object.prototype.hasOwnProperty.call(p, 'omit');
    const ownReverse = p.ownReverse === true || Object.prototype.hasOwnProperty.call(p, 'reverse');
    record('startClient 显式携带 omit/reverse own-property',
      !!p && !p.error && ownOmit && ownReverse && p.omit === 0 && p.reverse === false,
      JSON.stringify({ source: started && started.payload ? 'invoke wrapper' : 'CDP call frame',
        ownOmit, ownReverse, omit: p.omit, reverse: p.reverse, error: p.error }));
    record('startClient 调用后 invoke 包装已恢复', !!started && started.restored);
    await sleep(500);
    await shot('/tmp/speedtest-dashboard-live.png');

    let live = null;
    for (let i = 0; i < 10; i++) {
      live = await evaluate(`(() => {
        const hero = document.querySelector('.speedtest-hero');
        const pills = Array.from(document.querySelectorAll('.speedtest-pill')).map(e => e.textContent.trim());
        return {
          live: !!(hero && hero.classList.contains('is-live')),
          value: (document.querySelector('.speedtest-hero-value') || {}).textContent,
          pills,
          progress: (document.querySelector('.speedtest-progress-head') || {}).textContent,
          chart: !!document.querySelector('.chart-wrap svg'),
          targetLine: !!document.querySelector('.chart-ref-line'),
          kpi: (document.querySelector('.stat-card') || {}).textContent,
          configBar: !!document.querySelector('.speedtest-configbar'),
          configText: (document.querySelector('.speedtest-configbar') || {}).textContent
        };
      })()`);
      if (live && live.live && live.chart && live.targetLine) break;
      await sleep(200);
    }
    record('运行中主读数进入实时状态', live.live && nearOne(live.value), live.value);
    record('开始后配置摘要仍带目标地址',
      live.configBar && /127\.0\.0\.1/.test(String(live.configText)), live.configText);
    record('实时达成率药丸显示', live.pills.some(p => /达成 \d/.test(p)), live.pills.join(' | '));
    record('进度条显示已运行 / 总时长', /\/ 3\.0 s/.test(String(live.progress)), live.progress);
    record('曲线与目标限速线同时绘制', live.chart && live.targetLine);
    record('运行中平均带宽不再是 0', nearOne(live.kpi), live.kpi);

    /* 等 done 事件自动弹出结果报告。 */
    let modalReady = false;
    for (let i = 0; i < 48 && !modalReady; i++) {
      modalReady = await evaluate(`!!document.querySelector('.overlay .speedtest-summary')`);
      if (!modalReady) await sleep(250);
    }
    record('测速完成后自动弹出结果摘要', modalReady);
    const modal = await evaluate(`(async () => {
      const U = window.__U;
      const engine = await U.real('speedtest.getState', {});
      const history = await U.real('speedtest.getHistory', {});
      const report = engine.ok ? engine.data.lastReport : null;
      const historyItem = report && history.ok && Array.isArray(history.data)
        ? history.data.find(item => item.id === report.id) : null;
      const summary = document.querySelector('.overlay .speedtest-summary');
      return {
        value: (document.querySelector('.overlay .speedtest-result-value') || {}).textContent,
        label: (document.querySelector('.overlay .speedtest-result-label') || {}).textContent,
        rows: document.querySelectorAll('.overlay .speedtest-compare-row').length,
        compareLabels: Array.from(document.querySelectorAll('.overlay .speedtest-compare-label')).map(e => e.textContent.trim()),
        notes: document.querySelectorAll('.overlay .speedtest-note').length,
        noteText: (document.querySelector('.overlay .speedtest-result-notes') || {}).textContent,
        summaryText: summary ? summary.textContent.replace(/\\s+/g, ' ').trim() : '',
        facts: document.querySelectorAll('.overlay .speedtest-fact').length,
        raw: !!document.querySelector('.overlay details.speedtest-report-raw'),
        rawText: (document.querySelector('.overlay .speedtest-report-raw') || {}).textContent,
        report, historyItem
      };
    })()`);
    record('弹窗顶部大号读数贴近 1 Mbps', nearOne(modal.value), modal.value);
    record('弹窗给出目标 / 发送 / 接收三行对照', modal.rows >= 3, modal.rows);
    record('弹窗自动写出结论（偏差与两端一致）',
      modal.notes >= 2 && /偏差/.test(String(modal.noteText)) && /基本一致|统计一致|链路丢包|未到达/.test(String(modal.noteText)),
      modal.noteText);
    record('弹窗保留至少六项细节与可展开 Markdown', modal.facts >= 6 && modal.raw && /完整报告/.test(String(modal.rawText)), modal.facts);
    const realReport = modal.report || {};
    const realReceiverAvg = Number(realReport.server && (realReport.server.avgMbps != null ? realReport.server.avgMbps : realReport.server.mbps)) || 0;
    const realHistory = modal.historyItem || {};
    record('真实完成摘要明确区分提交、回执与实收',
      !!realReport.id && realReport.receiverStatsAvailable === true && !realReport.error &&
        Number(realReport.submittedBytes) > 0 && Number(realReport.sentBytes) > 0 && Number(realReport.receivedBytes) > 0 &&
        realReport.receivedBytes === Number(realReport.server && realReport.server.bytes) &&
        /提交/.test(String(modal.summaryText)) && /回执/.test(String(modal.summaryText)) && /实收/.test(String(modal.summaryText)) &&
        !/实收 不可用/.test(String(modal.summaryText)),
      JSON.stringify({ submitted: realReport.submittedBytes, sent: realReport.sentBytes, received: realReport.receivedBytes }));
    record('真实完成摘要与历史主读数采用接收端平均',
      /接收端 · 服务端/.test(String(modal.label)) && nearOne(modal.value) &&
        Math.abs(rateOf(modal.value) - realReceiverAvg) <= 0.02 &&
        realHistory.receiverStatsAvailable === true && Math.abs(Number(realHistory.recvMbps) - realReceiverAvg) <= 0.02 &&
        modal.compareLabels.indexOf('本机发送') >= 0 && modal.compareLabels.indexOf('对端接收') >= 0,
      JSON.stringify({ label: modal.label, value: modal.value, receiverAvg: realReceiverAvg, historyAvg: realHistory.recvMbps }));
    await shot('/tmp/speedtest-dashboard-modal.png');

    await evaluate(`window.__U.click('.overlay [data-action="close-modal"]', 500)`);
    const result = await evaluate(`(() => {
      const chartCard = Array.from(document.querySelectorAll('.card')).find(c => c.querySelector('.chart-wrap'));
      return {
        modal: !!document.querySelector('.overlay'),
        hero: (document.querySelector('.speedtest-hero') || {}).textContent,
        value: (document.querySelector('.speedtest-result-value') || {}).textContent,
        tags: (document.querySelector('.speedtest-result-tags') || {}).textContent,
        rows: document.querySelectorAll('.speedtest-result .speedtest-compare-row').length,
        notes: document.querySelectorAll('.speedtest-result .speedtest-note').length,
        facts: document.querySelectorAll('.speedtest-result .speedtest-fact').length,
        chart: !!(chartCard && chartCard.querySelector('.chart-wrap svg')),
        chartPlaceholder: !!document.querySelector('.chart-placeholder'),
        chartSub: chartCard ? (chartCard.querySelector('.card-sub') || {}).textContent : '',
        chartBadge: chartCard ? (chartCard.querySelector('.badge') || {}).textContent : '',
        chartFoot: chartCard ? (chartCard.querySelector('.card-foot') || {}).textContent : ''
      };
    })()`);
    record('关闭弹窗后页面结果卡完整保留', !result.modal && nearOne(result.value), result.value);
    record('结果卡显示结论徽标与三行对照',
      /达标|略低|略超|偏高|接近/.test(String(result.tags)) && /达成/.test(String(result.tags)) &&
        result.rows >= 3 && result.notes >= 2 && result.facts >= 6,
      result.tags + ' rows=' + result.rows + ' notes=' + result.notes + ' facts=' + result.facts);
    record('空闲后主读数切换为最近一次结果', /最近一次测速/.test(String(result.hero)), result.hero);
    record('结束后曲线回落为最近一次采样而非空状态',
      result.chart && !result.chartPlaceholder && /最近一次/.test(String(result.chartSub)) &&
        /最近一次/.test(String(result.chartBadge)) && /最近一次报告采样/.test(String(result.chartFoot)),
      result.chartSub + ' | ' + result.chartBadge + ' | ' + result.chartFoot);
    const toggle = await evaluate(`(async () => {
      const U = window.__U;
      const btn = document.querySelector('[data-action="speedtest-config"]');
      if (!btn) return { step: 'missing' };
      btn.click();
      await U.wait(400);
      const opened = !!document.querySelector('[data-speedtest-config-modal]');
      const host = !!document.querySelector('[data-role="speedtest-host"]');
      const close = document.querySelector('.overlay [data-action="close-modal"]');
      if (close) close.click();
      await U.wait(400);
      return {
        opened,
        host,
        closed: !document.querySelector('[data-speedtest-config-modal]'),
        summary: (document.querySelector('.speedtest-configbar') || {}).textContent
      };
    })()`);
    record('配置弹窗可随时重新打开，关闭后摘要保留当前配置',
      toggle.opened && toggle.host && toggle.closed && /127\.0\.0\.1/.test(String(toggle.summary)), JSON.stringify(toggle));

    const ppsConfig = await evaluate(`(async () => {
      const U = window.__U;
      const before = await U.real('speedtest.getState', {});
      const saved = before.ok ? before.data.config : null;
      const open = document.querySelector('[data-action="speedtest-config"]');
      if (!open) return { step: 'missing-open' };
      open.click();
      await U.wait(300);
      const udp = document.querySelector('.overlay [data-action="speedtest-protocol"][data-value="udp"]');
      if (!udp) return { step: 'missing-udp' };
      udp.click();
      await U.wait(300);
      const rateHasBitrate = !!document.querySelector('[data-role="speedtest-bitrate"]');
      const rateHasPps = !!document.querySelector('[data-role="speedtest-udppps"]');
      const pps = document.querySelector('[data-action="speedtest-udpmode"][data-value="pps"]');
      if (!pps) return { step: 'missing-pps-switch' };
      pps.click();
      await U.wait(300);
      const fields = ['speedtest-udppps', 'speedtest-udpburst', 'speedtest-udpwindow']
        .filter(name => !!document.querySelector('[data-role="' + name + '"]'));
      const ppsHasBitrate = !!document.querySelector('[data-role="speedtest-bitrate"]');
      const adaptive = document.querySelector('[data-action="speedtest-adaptive"]');
      if (!adaptive) return { step: 'missing-adaptive' };
      adaptive.click();
      await U.wait(900);
      const switched = await U.real('speedtest.getState', {});
      const close = document.querySelector('.overlay [data-action="close-modal"]');
      if (close) close.click();
      await U.wait(300);
      const configBar = document.querySelector('.speedtest-configbar');
      const configText = configBar ? configBar.textContent.replace(/\\s+/g, ' ').trim() : '';
      if (saved) await U.real('speedtest.updateConfig', saved);
      const refresh = document.querySelector('[data-action="speedtest-refresh"]');
      if (refresh) refresh.click();
      await U.wait(500);
      const restored = await U.real('speedtest.getState', {});
      return { rateHasBitrate, rateHasPps, fields, ppsHasBitrate, configText,
        mode: switched.ok ? switched.data.config.udpMode : null,
        adaptive: switched.ok ? switched.data.config.adaptive : null,
        restored: restored.ok ? restored.data.config.protocol : null };
    })()`);
    record('配置弹窗可真实切换 UDP rate/pps 与自适应并恢复原配置',
      !!ppsConfig && ppsConfig.rateHasBitrate && !ppsConfig.rateHasPps && ppsConfig.fields.length === 3 &&
        !ppsConfig.ppsHasBitrate && ppsConfig.mode === 'pps' && ppsConfig.adaptive === false &&
        /pps 开环/.test(String(ppsConfig.configText)) && ppsConfig.restored === 'tcp',
      JSON.stringify(ppsConfig));

    /* 链路提示与端口默认值：这一组既核对纯函数（最长前缀匹配、IPv6 保守策略），
       也核对真实弹窗——旧默认端口 5201 必须被点名，并且能一键改到 15201。 */
    const linkHint = await evaluate(`(() => {
      const fn = window.NetDeckSpeedtestLinkHint;
      if (!fn) return { missing: true };
      const state = {
        speedtest: { config: { host: '10.20.30.40', udpBlock: 1472 } },
        settings: { ipStack: 'v4' },
        routes: [
          { dest: '0.0.0.0', mask: '0.0.0.0', prefixLength: 0, family: 4, gateway: '10.20.30.1', iface: 'WLAN', ifIndex: 11, metric: 25, state: 'up' },
          { dest: '10.20.0.0', mask: '255.255.0.0', prefixLength: 16, family: 4, gateway: '10.20.0.1', iface: 'WLAN', ifIndex: 11, metric: 30, state: 'up' },
          { dest: '10.20.30.0', mask: '255.255.255.0', prefixLength: 24, family: 4, gateway: '10.20.30.1', iface: 'ETH', ifIndex: 12, metric: 20, state: 'up' }
        ],
        adapters: [
          { short: 'WLAN', ifIndex: 11, mtu: 1500, state: 'up', ip: '10.20.30.9', ipv4: [{ ip: '10.20.30.9', prefixLength: 24 }] },
          { short: 'ETH', ifIndex: 12, mtu: 9000, state: 'up', ip: '10.20.30.8', ipv4: [{ ip: '10.20.30.8', prefixLength: 24 }] }
        ]
      };
      const route = fn(state);
      const tight = Object.assign({}, state, {
        routes: [],
        adapters: [Object.assign({}, state.adapters[1], { mtu: 1400 })]
      });
      const blind = { speedtest: { config: { host: '10.20.30.40', udpBlock: 1472 } }, settings: {}, routes: [], adapters: [] };
      const six = {
        speedtest: { config: { host: '2001:db8::5', udpBlock: 1400 } },
        settings: { ipStack: 'both' },
        routes: [
          { dest: '2001:db8::', prefixLength: 64, family: 6, iface: 'ETH', ifIndex: 12, state: 'up' },
          { dest: '::', prefixLength: 0, family: 6, gateway: 'fe80::1', iface: 'ETH', ifIndex: 12, state: 'up' }
        ],
        adapters: [{ short: 'ETH', ifIndex: 12, mtu: 1280, state: 'up', ipv6: ['2001:db8::1'] }]
      };
      return {
        route,
        tight: fn(tight),
        blind: fn(blind),
        six: fn(six),
        defaultPort: window.NetDeckSpeedtestDefaultPort
      };
    })()`);
    record('链路提示按最长前缀匹配选路（/24 胜过 /16 与默认路由）',
      !!linkHint && !linkHint.missing && linkHint.route.ifIndex === 12 && linkHint.route.iface === 'ETH' &&
        linkHint.route.mtu === 9000 && linkHint.route.source === 'route' &&
        linkHint.route.mss === 8960 && linkHint.route.udpPayloadMax === 8972 &&
        linkHint.route.fragmentRisk === false && linkHint.route.frameBytes === 1500,
      JSON.stringify(linkHint && linkHint.route));
    record('MTU 1400 配 1472 数据块必须报分片风险',
      !!linkHint && linkHint.tight.mtu === 1400 && linkHint.tight.source === 'subnet' &&
        linkHint.tight.fragmentRisk === true && linkHint.tight.udpPayloadMax === 1372,
      JSON.stringify(linkHint && linkHint.tight));
    record('无路由无网卡时回退 1500 并标注未判定',
      !!linkHint && linkHint.blind.mtu === 1500 && linkHint.blind.mtuKnown === false &&
        linkHint.blind.source === 'none' && linkHint.blind.fragmentRisk === false,
      JSON.stringify(linkHint && linkHint.blind));
    record('IPv6 只认默认路由且按 MTU-60 推算 MSS',
      !!linkHint && linkHint.six.family === 6 && linkHint.six.mtu === 1280 &&
        linkHint.six.mss === 1220 && linkHint.six.udpPayloadMax === 1232 &&
        linkHint.six.fragmentRisk === false,
      JSON.stringify(linkHint && linkHint.six));
    record('界面默认端口常量与引擎一致（15201）',
      !!linkHint && Number(linkHint.defaultPort) === 15201,
      linkHint && String(linkHint.defaultPort));

    const legacyPort = await evaluate(`(async () => {
      const U = window.__U;
      const before = await U.real('speedtest.getState', {});
      const saved = before.ok ? before.data.config : null;
      const staged = await U.real('speedtest.updateConfig', { port: 5201 });
      if (!staged.ok) return { step: 'config:' + staged.error };
      await U.real('speedtest.refresh', {});
      const open = document.querySelector('[data-action="speedtest-config"]');
      if (!open) return { step: 'missing-open' };
      open.click();
      await U.wait(400);
      const modal = document.querySelector('[data-speedtest-config-modal]');
      const portInput = modal && modal.querySelector('[data-role="speedtest-port"]');
      const warn = modal ? modal.textContent.replace(/\\s+/g, ' ') : '';
      const fix = modal && modal.querySelector('[data-action="speedtest-default-port"]');
      if (fix) fix.click();
      await U.wait(600);
      const after = await U.real('speedtest.getState', {});
      const reopened = document.querySelector('[data-speedtest-config-modal]');
      const afterText = reopened ? reopened.textContent.replace(/\\s+/g, ' ') : '';
      const close = document.querySelector('.overlay [data-action="close-modal"]');
      if (close) close.click();
      await U.wait(300);
      if (saved) await U.real('speedtest.updateConfig', saved);
      return {
        portValue: portInput ? portInput.value : null,
        type: portInput ? portInput.getAttribute('type') : null,
        legacyWarn: /旧默认端口 5201/.test(warn) && /iperf3/.test(warn),
        hadFix: !!fix,
        afterPort: after.ok ? after.data.config.port : null,
        fixNote: /默认 15201/.test(afterText),
        linkNote: /本机链路/.test(warn) && /MTU \\d+/.test(warn)
      };
    })()`);
    record('端口停留在旧默认 5201 时弹窗点名 iperf3 冲突并可一键改回 15201',
      !!legacyPort && legacyPort.portValue === '5201' && legacyPort.type === 'number' &&
        legacyPort.legacyWarn && legacyPort.hadFix && legacyPort.afterPort === 15201 &&
        legacyPort.fixNote,
      JSON.stringify(legacyPort));
    record('配置弹窗展示本机出接口 MTU 与推算 MSS',
      !!legacyPort && legacyPort.linkNote,
      JSON.stringify(legacyPort));
    await shot('/tmp/speedtest-dashboard-result.png');

    /* A/B 不走抽出的比较函数：每轮都写 IPOP.state、真实 render，再点击两个 checkbox
       与“对比 A / B”按钮，用 toast / modal 验证拒绝原因和合法对比的首个主指标。 */
    const compareCases = await evaluate(`(async () => {
      const U = window.__U;
      const IPOP = window.IPOP;
      const st = IPOP.state.speedtest || (IPOP.state.speedtest = {});
      const saved = { history: st.history, compareIds: st.compareIds, lastReport: st.lastReport };
      const base = {
        protocol: 'tcp', role: 'client', mode: 'throttle', targetMbps: 1,
        requestedDuration: 3, seconds: 3, parallel: 2, blockSize: 65536,
        omit: 0, reverse: false, host: '127.0.0.1', port: 5201,
        receiverStatsAvailable: true, submittedBytes: 375000, sentBytes: 374000, receivedBytes: 373000,
        sendMbps: 0.99, recvMbps: 0.92, achievementPct: 92, error: ''
      };
      const a = Object.assign({}, base, { id: 'ab-a', finishedAt: Date.now() - 60000 });
      const b = Object.assign({}, base, { id: 'ab-b', finishedAt: Date.now() - 30000,
        sendMbps: 1.01, recvMbps: 0.96, achievementPct: 96, receivedBytes: 378000 });
      const cases = [
        { name: '协议', patch: { protocol: 'udp' }, mismatch: '协议' },
        { name: '角色', patch: { role: 'server' }, mismatch: '本机角色' },
        { name: '模式', patch: { mode: 'full' }, mismatch: '模式' },
        { name: '目标码率', patch: { targetMbps: 2 }, mismatch: '目标码率' },
        { name: '计划时长', patch: { requestedDuration: 4 }, mismatch: '计划时长' },
        { name: '并发', patch: { parallel: 4 }, mismatch: '并发流数' },
        { name: '块大小', patch: { blockSize: 131072 }, mismatch: '块大小' },
        { name: '预热 omit', patch: { omit: 1 }, mismatch: '预热时长' },
        { name: '方向 reverse', patch: { reverse: true }, mismatch: '方向' },
        { name: '主机 host', patch: { host: '127.0.0.2' }, mismatch: '端点' },
        { name: '端口 port', patch: { port: 5202 }, mismatch: '端点' },
        { name: '实际时长差 0.6s', patch: { seconds: 3.6 }, mismatch: '实际时长' },
        { name: '失败记录', patch: { error: 'timeout' }, reject: '记录不完整，不能对比' },
        { name: '接收统计不可用', patch: { receiverStatsAvailable: false }, reject: '记录不完整，不能对比' },
        { name: '实收为 0', patch: { receivedBytes: 0 }, reject: '记录不完整，不能对比' },
        { name: '元数据缺失', patch: { requestedDuration: 0 }, reject: '历史条件不完整' },
        { name: '同条件合法对比（时长差 0.5s 边界）', patch: { seconds: 3.5 }, legal: true }
      ];
      async function closeOpenModal() {
        const close = document.querySelector('.overlay [data-action="close-modal"]');
        if (close) { close.click(); await U.wait(20); }
      }
      async function run(test) {
        try {
          await closeOpenModal();
          st.history = [a, Object.assign({}, b, test.patch || {})];
          st.compareIds = [];
          st.lastReport = null;
          IPOP.render();
          await U.wait(30);
          document.querySelectorAll('.toast').forEach(node => node.remove());
          const boxA = document.querySelector('[data-role="speedtest-compare"][data-id="ab-a"]');
          if (!boxA) throw new Error('missing checkbox A');
          boxA.click();
          await U.wait(20);
          const boxB = document.querySelector('[data-role="speedtest-compare"][data-id="ab-b"]');
          if (!boxB) throw new Error('missing checkbox B');
          boxB.click();
          await U.wait(20);
          const selected = Array.from(st.compareIds || []);
          const button = document.querySelector('[data-action="speedtest-history-compare"]');
          if (!button) throw new Error('missing compare button');
          button.click();
          await U.wait(30);
          const toast = Array.from(document.querySelectorAll('.toast')).map(node =>
            node.textContent.replace(/\\s+/g, ' ').trim()).join(' | ');
          const modal = document.querySelector('.overlay');
          const modalText = modal ? modal.textContent.replace(/\\s+/g, ' ').trim() : '';
          const title = modal ? (modal.querySelector('h3') || {}).textContent || '' : '';
          let metric = null;
          if (modal) {
            const cells = modal.querySelectorAll('table.data tbody tr:first-child td');
            if (cells.length >= 4) metric = Array.from(cells).map(cell => cell.textContent.trim());
          }
          const ok = selected.length === 2 && selected[0] === 'ab-a' && selected[1] === 'ab-b' &&
            (test.legal
              ? /A \\/ B 对比/.test(title) && !!metric && metric[0] === '接收端平均' &&
                /0\\.92/.test(metric[1]) && /0\\.96/.test(metric[2]) && /\\+0\\.04 Mbps/.test(metric[3]) &&
                /发送端平均/.test(modalText)
              : !modal && toast.indexOf(test.reject || '两条记录条件不同') >= 0 &&
                (!test.mismatch || toast.indexOf(test.mismatch) >= 0));
          return { name: test.name, ok, selected, toast: toast.slice(0, 220), title, metric,
            detail: (metric ? metric.join(' | ') : toast.slice(0, 220)) };
        } catch (err) {
          return { name: test.name, ok: false, error: String((err && err.message) || err) };
        }
      }
      const results = [];
      for (const test of cases) results.push(await run(test));
      await closeOpenModal();
      st.history = saved.history;
      st.compareIds = saved.compareIds;
      st.lastReport = saved.lastReport;
      IPOP.render();
      await U.wait(80);
      return results;
    })()`);
    for (const item of compareCases) {
      record('A/B UI：' + item.name, item.ok, item.error || item.detail || JSON.stringify(item.selected));
    }

    const ppsCompare = await evaluate(`(async () => {
      const U = window.__U;
      const IPOP = window.IPOP;
      const st = IPOP.state.speedtest || (IPOP.state.speedtest = {});
      const saved = { history: st.history, compareIds: st.compareIds, lastReport: st.lastReport };
      const base = {
        protocol: 'udp', udpMode: 'pps', role: 'client', mode: 'full',
        requestedDuration: 3, seconds: 3, parallel: 2, blockSize: 1400,
        omit: 0, reverse: false, host: '127.0.0.1', port: 5201,
        receiverStatsAvailable: true, submittedBytes: 4200000, sentBytes: 4190000, receivedBytes: 3990000,
        targetPps: 1000, udpBurst: 32, udpWindow: 128, adaptive: true,
        sendMbps: 11.2, recvMbps: 10.64, error: ''
      };
      st.history = [
        Object.assign({}, base, { id: 'pps-ab-a', finishedAt: Date.now() - 60000,
          targetMbps: 1, achievementPct: 1064, submittedPps: 1200, receivedPps: 950, ppsAchievementPct: 95 }),
        Object.assign({}, base, { id: 'pps-ab-b', finishedAt: Date.now() - 30000,
          targetMbps: 999, achievementPct: 999, submittedPps: 1300, receivedPps: 1100, ppsAchievementPct: 110 })
      ];
      st.compareIds = [];
      st.lastReport = null;
      IPOP.render();
      await U.wait(50);
      document.querySelectorAll('.toast').forEach(node => node.remove());
      document.querySelector('[data-role="speedtest-compare"][data-id="pps-ab-a"]').click();
      await U.wait(30);
      document.querySelector('[data-role="speedtest-compare"][data-id="pps-ab-b"]').click();
      await U.wait(30);
      document.querySelector('[data-action="speedtest-history-compare"]').click();
      await U.wait(50);
      const modal = document.querySelector('.overlay');
      const text = modal ? modal.textContent.replace(/\\s+/g, ' ').trim() : '';
      const rows = modal ? Array.from(modal.querySelectorAll('table.data tbody tr')).map(row => {
        const cells = row.querySelectorAll('td');
        return cells.length ? Array.from(cells).map(cell => cell.textContent.trim()) : [];
      }) : [];
      const submitted = rows.find(row => row[0] === '提交 pps');
      const received = rows.find(row => row[0] === '接收 pps');
      const pct = rows.find(row => row[0] === '接收 pps 目标达成率');
      const out = {
        ok: !!modal && /pps 开环/.test(text) && /目标 1000 pps/.test(text) &&
          !/目标 999 Mbps|目标 1 Mbps|接收端达成率/.test(text) &&
          !!submitted && submitted[1] === '1200 pps' && submitted[2] === '1300 pps' &&
          !!received && received[1] === '950 pps' && received[2] === '1100 pps' &&
          !!pct && pct[1] === '95.0%' && pct[2] === '110.0%' && /不是严格上限/.test(text),
        text: text.slice(0, 300), rows
      };
      const close = modal && modal.querySelector('[data-action="close-modal"]');
      if (close) close.click();
      st.history = saved.history;
      st.compareIds = saved.compareIds;
      st.lastReport = saved.lastReport;
      IPOP.render();
      await U.wait(50);
      return out;
    })()`);
    record('A/B pps 对比忽略残留 Mbps 目标并展示提交/接收 pps 与达成率',
      !!ppsCompare && ppsCompare.ok, ppsCompare && (ppsCompare.text + ' | ' + JSON.stringify(ppsCompare.rows)));

    record('无运行时异常', exceptions.length === 0, exceptions.join(' | '));
  } finally {
    if (client) {
      try {
        await Promise.race([
          client.send('Runtime.evaluate', {
            expression: `(async () => { try { await window.ipopReal.invoke('speedtest.stopServer', {}); } catch (e) {} return true; })()`,
            awaitPromise: true, returnByValue: true
          }),
          sleep(2500)
        ]);
      } catch { }
      client.close();
    }
    killApp();
  }

  await sleep(500);
  if (failed) {
    console.error('SPEEDTEST_UI_TESTS_FAILED ' + failed);
    process.exit(1);
  }
  console.log('ALL PASS · 测速仪表盘 UI');
}

main().catch(err => {
  console.error('SPEEDTEST_UI_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
