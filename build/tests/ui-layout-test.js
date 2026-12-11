'use strict';
/* 2.7.14 界面溢出与布局回归（真启 Electron + CDP 量像素，不看字符串）。
   覆盖用户反馈的四条：
     1) 工作台「实时吞吐」卡：数值不换行、块与块不重叠、长文案省略号截断；
     2) 网卡流量 / 带宽测速曲线：Y 轴刻度文字必须落在卡片内（SVG 是 overflow:visible，
        留白算小了就直接糊到卡片边框外）；
     3) 局域网通讯：本机名片 / 端口 / 加密设置收进「通讯设置」弹窗，联系人列表变高；
     4) IP 绑定：宽屏两列填满卡片、窄屏并回单列，四个页签都不横向溢出；
   5) 390/500/320px 窄屏的服务、发送、吞吐与测速布局，以及 844x390 横屏命令面板；
   6) LAN IM 主题表面、次级文字/角标对比度与触摸设备快捷任务删除按钮。
   顺带对每个访问过的页面断言 .page 没有横向溢出。

   用法：
     IPOP_ELECTRON=/path/to/electron node build/tests/ui-layout-test.js
     IPOP_SHOT_DIR=/tmp/layout-shots node build/tests/ui-layout-test.js
*/
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('node:path');
const cdp = require('./cdp-client.js');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_UI_CDP_PORT || 9396);
const PROFILE = process.env.IPOP_UI_PROFILE || '/tmp/ipop-layout-profile';
const OUT = process.env.IPOP_UI_OUT || '/tmp/ipop-layout.log';
const SHOT_DIR = process.env.IPOP_SHOT_DIR || '/tmp/ipop-layout-shots';
const WIDE = { width: Number(process.env.IPOP_LAYOUT_WIDE_W || 1440), height: 900 };
const NARROW = { width: Number(process.env.IPOP_LAYOUT_NARROW_W || 1024), height: 860 };

let failCount = 0;
function record(name, ok, detail) {
  if (!ok) failCount += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined || detail === null ? '' : '  → ' + String(detail).slice(0, 300)));
}

const UTIL = `
  window.__L = {
    wait: ms => new Promise(r => setTimeout(r, ms || 300)),
    hash: async h => { location.hash = h; await window.__L.wait(800); return location.hash; },
    click: async (sel, ms) => {
      const el = document.querySelector(sel);
      if (!el) return 'missing:' + sel;
      el.click();
      await window.__L.wait(ms == null ? 500 : ms);
      return 'ok';
    },
    rect: el => {
      if (typeof el === 'string') el = document.querySelector(el);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    },
    path: el => {
      const bits = [];
      let node = el;
      for (let i = 0; i < 3 && node && node.classList; i++) {
        bits.unshift(node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.trim().split(/\\s+/).slice(0, 2).join('.') : ''));
        node = node.parentElement;
      }
      return bits.join(' > ');
    },
    /* 整页横向溢出：任何被裁掉的列都算不合格。 */
    pageOverflow: () => {
      const page = document.querySelector('#view .page');
      if (!page) return { ok: false, detail: '没有 .page' };
      return { ok: page.scrollWidth <= page.clientWidth + 1,
        detail: 'page scrollW=' + page.scrollWidth + ' clientW=' + page.clientWidth };
    },
    serviceColumns: () => {
      const grid = document.querySelector('#view .grid.split-320');
      const page = document.querySelector('#view .page');
      if (!grid || !page) return { ok: false, detail: '缺少服务页双栏容器' };
      const cols = Array.from(grid.children).map(el => el.getBoundingClientRect());
      const pr = page.getBoundingClientRect();
      const widths = cols.map(r => Math.round(r.width));
      const stacked = cols.length === 2 && cols[1].top >= cols[0].bottom - 2;
      const inside = cols.every(r => r.left >= pr.left - 1 && r.right <= pr.right + 1);
      return { ok: cols.length === 2 && stacked && widths.every(w => w > 300) && inside,
        detail: 'widths=' + widths.join(',') + ' stacked=' + stacked + ' inside=' + inside };
    },
    sendContainment: () => {
      const page = document.querySelector('#view .page');
      const stacks = Array.from(document.querySelectorAll('#view .grid > .stack'));
      const wrap = document.querySelector('#view .table-wrap');
      if (!page || !wrap) return { ok: false, detail: '缺少发送页或表格容器' };
      const pr = page.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      const minWidths = stacks.map(el => getComputedStyle(el).minWidth);
      const table = wrap.querySelector('table');
      table.style.minWidth = '720px';
      const scrolls = wrap.scrollWidth > wrap.clientWidth + 1;
      const tableWidth = wrap.scrollWidth, wrapWidth = wrap.clientWidth;
      const overflowX = getComputedStyle(wrap).overflowX;
      table.style.removeProperty('min-width');
      return { ok: minWidths.every(v => v === '0px') && scrolls && overflowX === 'auto' && wr.right <= pr.right + 1,
        detail: 'stackMin=' + minWidths.join(',') + ' table=' + tableWidth + '/' + wrapWidth +
          ' overflowX=' + overflowX + ' right=' + Math.round(wr.right) + '/' + Math.round(pr.right) };
    },
    overviewHead: () => {
      const card = document.querySelector('#view .traffic-hero');
      if (!card) return { ok: false, detail: '缺少吞吐卡' };
      const main = card.querySelector('.card-head-main');
      const actions = card.querySelector('.card-actions');
      const scope = card.querySelector('.throughput-scope');
      const cr = card.getBoundingClientRect();
      const bad = [];
      [actions, scope, card.querySelector('.legend')].filter(Boolean).forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.left < cr.left - 1 || r.right > cr.right + 1) bad.push(window.__L.path(el));
      });
      const headWrap = getComputedStyle(card.querySelector('.card-head')).flexWrap;
      const actionWrap = getComputedStyle(actions).flexWrap;
      const maxWidth = getComputedStyle(actions).maxWidth;
      return { ok: main.getBoundingClientRect().width > 100 && !bad.length && headWrap === 'wrap' &&
        actionWrap === 'wrap' && maxWidth !== 'none', detail: 'titleW=' + Math.round(main.getBoundingClientRect().width) +
        ' headWrap=' + headWrap + ' actionWrap=' + actionWrap + ' max=' + maxWidth + ' outside=' + bad.join(',') };
    },
    speedtestActions: () => {
      const card = document.querySelector('#view .speedtest-configbar');
      const actions = card && card.querySelector('.speedtest-configbar-actions');
      if (!actions) return { ok: false, detail: '缺少测速配置操作区' };
      const cr = card.getBoundingClientRect();
      const ar = actions.getBoundingClientRect();
      const cs = getComputedStyle(actions);
      const bad = Array.from(actions.children).filter(el => {
        const r = el.getBoundingClientRect(); return r.left < cr.left - 1 || r.right > cr.right + 1;
      }).map(el => el.className);
      return { ok: ar.left >= cr.left - 1 && ar.right <= cr.right + 1 && cs.minWidth === '0px' &&
        cs.maxWidth !== 'none' && !bad.length,
        detail: 'actions=' + Math.round(ar.width) + '/' + Math.round(cr.width) + ' min=' + cs.minWidth +
          ' max=' + cs.maxWidth + ' outside=' + bad.join(',') };
    },
    paletteBounds: () => {
      const palette = document.querySelector('.palette');
      const results = document.querySelector('.palette-results');
      if (!palette || !results) return { ok: false, detail: '命令面板未打开' };
      const pr = palette.getBoundingClientRect();
      const rr = results.getBoundingClientRect();
      const cs = getComputedStyle(results);
      return { ok: pr.top >= 0 && pr.bottom <= Math.min(window.innerHeight, 390) + 1 && rr.bottom <= pr.bottom + 1 &&
        rr.height > 0 && results.scrollHeight > results.clientHeight + 1 && cs.minHeight === '0px' &&
        cs.overflowY === 'auto', detail: 'palette=' + Math.round(pr.top) + '/' + Math.round(pr.bottom) +
        ' viewportH=' + window.innerHeight + ' results=' + results.clientHeight + '/' + results.scrollHeight +
        ' min=' + cs.minHeight + ' overflowY=' + cs.overflowY };
    },
    touchRemove: () => {
      const wrap = document.querySelector('#view .action-tile-wrap');
      const remove = wrap && wrap.querySelector('.action-tile-remove');
      const tile = wrap && wrap.querySelector('.action-tile');
      if (!remove || !tile) return { ok: false, detail: '缺少快捷任务删除按钮' };
      const cs = getComputedStyle(remove);
      return { ok: cs.opacity === '1' && remove.getBoundingClientRect().width >= 32 &&
        remove.getBoundingClientRect().height >= 32 && parseFloat(getComputedStyle(tile).paddingRight) >= 42,
        detail: 'opacity=' + cs.opacity + ' size=' + Math.round(remove.getBoundingClientRect().width) + 'x' +
          Math.round(remove.getBoundingClientRect().height) + ' tilePadding=' + getComputedStyle(tile).paddingRight +
          ' coarse=' + matchMedia('(hover: none), (pointer: coarse)').matches };
    },
    lanimTheme: () => {
      const root = document.documentElement;
      const previous = root.dataset.theme;
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;left:-10000px;top:0';
      probe.innerHTML = '<div class="lanim-messages"></div><div class="lanim-bubble incoming"></div>' +
        '<span class="lanim-unread">1</span><span class="lanim-tool-count">1</span>' +
        '<div class="nav-item flashing"><span class="nav-item-badge">1</span></div>';
      document.body.appendChild(probe);
      const rgb = value => {
        probe.style.color = value;
        return (getComputedStyle(probe).color.match(/[\\d.]+/g) || []).map(Number).slice(0, 3);
      };
      const lum = c => c.map(v => { v /= 255; return v <= .04045 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); })
        .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
      const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
      const blend = (fg, bg, alpha) => fg.map((v, i) => v * alpha + bg[i] * (1 - alpha));
      const out = {};
      try {
        ['light', 'dark'].forEach(theme => {
          root.dataset.theme = theme;
          const bg = rgb(getComputedStyle(root).getPropertyValue('--bg').trim());
          const unread = probe.querySelector('.lanim-unread');
          const tool = probe.querySelector('.lanim-tool-count');
          const flash = probe.querySelector('.nav-item-badge');
          [unread, tool, flash].forEach(el => { el.style.animation = 'none'; });
          const badge = el => {
            const cs = getComputedStyle(el);
            return { fg: rgb(cs.color), bg: rgb(cs.backgroundColor) };
          };
          const u = badge(unread), t = badge(tool), f = badge(flash);
          const surface2 = getComputedStyle(probe.querySelector('.lanim-messages')).backgroundColor;
          const surface3 = getComputedStyle(probe.querySelector('.lanim-bubble')).backgroundColor;
          out[theme] = {
            muted: contrast(rgb(getComputedStyle(root).getPropertyValue('--muted').trim()), bg),
            faint: contrast(rgb(getComputedStyle(root).getPropertyValue('--faint').trim()), bg),
            unread: contrast(u.fg, u.bg), tool: contrast(t.fg, t.bg), flash: contrast(f.fg, f.bg),
            flashMin: contrast(blend(f.fg, bg, .9), blend(f.bg, bg, .9)),
            surface2: (surface2.match(/[\\d.]+/g) || []).map(Number)[3] > 0,
            surface3: (surface3.match(/[\\d.]+/g) || []).map(Number)[3] > 0
          };
        });
      } finally {
        root.dataset.theme = previous;
        probe.remove();
      }
      return out;
    },
    overviewSummary: () => {
      const box = document.querySelector('.traffic-summary');
      if (!box) return { ok: false, detail: '工作台没有 .traffic-summary' };
      const br = box.getBoundingClientRect();
      const blocks = Array.from(box.querySelectorAll('.ts-block'));
      const out = { blocks: blocks.length, overlap: [], outside: [], wrapped: [], clipped: [] };
      blocks.forEach((el, i) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.right > br.right + 1 || r.left < br.left - 1 || r.bottom > br.bottom + 1) out.outside.push(window.__L.path(el));
        if (!/nowrap|hidden|ellipsis/.test(cs.whiteSpace + cs.overflow)) { /* 允许块本身换行排版 */ }
        blocks.forEach((other, j) => {
          if (j <= i) return;
          const o = other.getBoundingClientRect();
          const hitX = Math.max(0, Math.min(r.right, o.right) - Math.max(r.left, o.left));
          const hitY = Math.max(0, Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top));
          if (hitX > 1 && hitY > 1) out.overlap.push(window.__L.path(el) + ' × ' + window.__L.path(other));
        });
      });
      /* 数值必须单行完整显示：换行或裁切都算不合格。行高基准取"自身行高与最高子元素"
         的较大值——累计流量的标签里内嵌了一个 20px 的清零按钮，不是换行。 */
      box.querySelectorAll('.ts-value, .ts-label').forEach(el => {
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight) || 16;
        const tallest = Array.from(el.children).reduce((m, c) => Math.max(m, c.offsetHeight || 0), 0);
        if (el.offsetHeight > 1.6 * Math.max(lh, tallest)) {
          out.wrapped.push(window.__L.path(el) + '=' + el.textContent.trim().slice(0, 24) +
            ' (h=' + el.offsetHeight + ' lh=' + lh + ' tallest=' + tallest + ')');
        }
        if (el.scrollWidth > el.clientWidth + 1) out.clipped.push(window.__L.path(el) + '=' + el.textContent.trim().slice(0, 24) +
          ' (' + el.scrollWidth + '/' + el.clientWidth + ')');
      });
      /* 长文案（起算时间）要么省略号截断，要么就在块内；不许糊到边框外。 */
      box.querySelectorAll('.ts-since, .ts-sub').forEach(el => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.right > br.right + 1) out.outside.push(window.__L.path(el) + ' 超出容器');
        if (cs.textOverflow !== 'ellipsis' && r.width > el.clientWidth + 1) out.clipped.push(window.__L.path(el));
      });
      return { ok: out.overlap.length === 0 && out.outside.length === 0 && out.wrapped.length === 0 && out.clipped.length === 0,
        detail: JSON.stringify(out) };
    },
    /* SVG 刻度文字越界检查：对每个带 text 的图表，比较最左/最右文字与卡片内容框。 */
    chartBounds: () => {
      const bad = [];
      const svgs = Array.from(document.querySelectorAll('.card-body svg, .chart svg')).filter(s => s.querySelector('text'));
      svgs.forEach((svg, i) => {
        const host = svg.closest('.card') || svg.parentElement;
        const hr = host.getBoundingClientRect();
        let minL = Infinity, maxR = -1;
        svg.querySelectorAll('text').forEach(t => {
          const r = t.getBoundingClientRect();
          if (r.width <= 0) return;
          if (r.left < minL) minL = r.left;
          if (r.right > maxR) maxR = r.right;
        });
        if (minL === Infinity) return;
        if (minL < hr.left - 0.5 || maxR > hr.right + 0.5) {
          bad.push({ chart: i, card: window.__L.path(host), minL: Math.round(minL * 10) / 10, maxR: Math.round(maxR * 10) / 10,
            hostL: Math.round(hr.left * 10) / 10, hostR: Math.round(hr.right * 10) / 10,
            sample: (svg.querySelector('text') || {}).textContent });
        }
      });
      return { ok: bad.length === 0, charts: svgs.length, detail: JSON.stringify(bad) };
    },
    lanimLayout: () => {
      const list = document.querySelector('.lanim-contact-list');
      const bar = document.querySelector('.lanim-identity-bar');
      const legacy = document.querySelector('.lanim-identity');
      const btn = document.querySelector('[data-action="lanim-settings"]');
      const side = document.querySelector('.lanim-sidebar');
      return {
        ok: !legacy && !!bar && !!btn && !!list,
        detail: 'legacy=' + !!legacy + ' bar=' + !!bar + ' btn=' + !!btn + ' list=' + !!list,
        listHeight: list ? Math.round(list.getBoundingClientRect().height) : -1,
        sideHeight: side ? Math.round(side.getBoundingClientRect().height) : -1,
        barText: bar ? bar.textContent.trim().replace(/\\s+/g, ' ').slice(0, 60) : null
      };
    },
    lanimModal: () => {
      const modal = document.querySelector('.modal, .lanim-set-modal');
      if (!modal) return { ok: false, detail: '弹窗未打开' };
      const fields = ['username', 'port', 'bind-ip', 'receive-dir'].map(k => !!modal.querySelector('[data-lanim-' + k + ']'));
      const buttons = ['lanim-save-username', 'lanim-save-port', 'lanim-save-bind-ip', 'lanim-save-receive-dir']
        .map(a => !!modal.querySelector('[data-action="' + a + '"]'));
      const encrypted = /始终启用/.test(modal.textContent) && /AES-256-GCM/.test(modal.textContent);
      return { ok: fields.every(Boolean) && buttons.every(Boolean) && encrypted && modal.getBoundingClientRect().width > 0,
        detail: 'fields=' + fields.join(',') + ' actions=' + buttons.join(',') + ' encrypted=' + encrypted +
          ' w=' + Math.round(modal.getBoundingClientRect().width) };
    },
    bindLayout: () => {
      const card = document.querySelector('.binding-config-card');
      const cols = document.querySelector('.binding-cols');
      const page = document.querySelector('#view .page');
      if (!card || !cols) return { ok: false, detail: '缺少 binding 卡片或两列容器' };
      const kids = Array.from(cols.children);
      const cr = card.getBoundingClientRect();
      const body = card.querySelector('.card-body').getBoundingClientRect();
      const rects = kids.map(el => el.getBoundingClientRect());
      /* 两列并排 = 顶边基本齐平且左右边不同；网格项高度用 DOMRect 的 height，不是 h。 */
      const sideBySide = rects.length >= 2 &&
        Math.abs(rects[0].top - rects[1].top) < Math.max(4, rects[0].height) &&
        Math.abs(rects[0].left - rects[1].left) > 20;
      const used = rects.reduce((a, r) => a + r.width, 0);
      const overflow = [];
      card.querySelectorAll('.binding-col').forEach(el => {
        if (el.scrollWidth > el.clientWidth + 1) overflow.push(window.__L.path(el) + ' (' + el.scrollWidth + '/' + el.clientWidth + ')');
      });
      card.querySelectorAll('.binding-col .input, .binding-col .select, .binding-col .btn.primary').forEach(el => {
        const r = el.getBoundingClientRect();
        const col = el.closest('.binding-col').getBoundingClientRect();
        if (r.right > col.right + 1) overflow.push(window.__L.path(el) + ' 超出列宽');
      });
      return {
        ok: sideBySide && used >= body.width - 80 && overflow.length === 0,
        columns: kids.length, sideBySide, used: Math.round(used), bodyWidth: Math.round(body.width),
        cardWidth: Math.round(cr.width), pageWidth: Math.round(page.getBoundingClientRect().width),
        overflow: overflow,
        detail: 'cols=' + kids.length + ' sideBySide=' + sideBySide + ' used=' + Math.round(used) + '/' + Math.round(body.width) +
          ' overflow=' + JSON.stringify(overflow)
      };
    },
    bindSingleColumn: () => {
      const cols = document.querySelector('.binding-cols');
      if (!cols) return { ok: false, detail: '两列容器丢失' };
      const kids = Array.from(cols.children).map(el => el.getBoundingClientRect());
      const stacked = kids.length >= 2 && kids[1].top >= kids[0].bottom - 2;
      const widths = kids.map(r => Math.round(r.width));
      return { ok: stacked && widths[0] === widths[1], detail: 'stacked=' + stacked + ' widths=' + widths.join(','), stacked };
    },
    bindRoles: () => Array.from(new Set(Array.from(document.querySelectorAll('.binding-config-card [data-role]'))
      .map(el => el.getAttribute('data-role')))).sort(),
    bindActions: () => Array.from(new Set(Array.from(document.querySelectorAll('.binding-config-card [data-action]'))
      .map(el => el.getAttribute('data-action')).filter(a => /^(bind-|remove-binding)/.test(a)))).sort(),
    bindBalance: () => {
      const kids = Array.from(document.querySelectorAll('.binding-cols > .binding-col'));
      return { left: kids[0] ? Math.round(kids[0].getBoundingClientRect().height) : -1, right: kids[1] ? Math.round(kids[1].getBoundingClientRect().height) : -1 };
    }
  };
  true;
`;

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 ' + WIDE.width + 'x' + WIDE.height + 'x24'].concat(args), {
    env: Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } } };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  process.on('SIGINT', () => { killApp(); process.exit(130); });

  let client = null;
  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    async function evaluate(expr) {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    }
    async function viewport(width, height) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await evaluate(`window.dispatchEvent(new Event('resize'))`);
      await evaluate(`window.__L.wait(500)`);
    }
    async function shot(file) {
      const png = await client.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOT_DIR, file), Buffer.from(png.data, 'base64'));
      console.log('SHOT ' + file + ' (' + Math.round(fs.statSync(path.join(SHOT_DIR, file)).size / 1024) + ' KB)');
    }
    let ready = false;
    for (let i = 0; i < 90 && !ready; i++) {
      ready = await evaluate(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`);
      if (!ready) await new Promise(r => setTimeout(r, 400));
    }
    if (!ready) throw new Error('应用未就绪，见 ' + OUT);
    await evaluate(UTIL);
    await viewport(WIDE.width, WIDE.height);

    /* ---------- 1. 工作台实时吞吐卡 ---------- */
    await evaluate(`window.__L.hash('#/overview')`);
    const ov = await evaluate(`window.__L.overviewSummary()`);
    record('工作台·吞吐卡无重叠/无换行/无裁切', ov && ov.ok, ov && ov.detail);
    const ovPage = await evaluate(`window.__L.pageOverflow()`);
    record('工作台·页面无横向溢出', ovPage && ovPage.ok, ovPage && ovPage.detail);
    const ovChart = await evaluate(`window.__L.chartBounds()`);
    record('工作台·曲线刻度不越出卡片', ovChart && ovChart.ok, ovChart && ovChart.detail);
    await shot('wide-overview.png');

    /* ---------- 2. 网卡流量曲线 ---------- */
    await evaluate(`window.__L.hash('#/traffic')`);
    const trChart = await evaluate(`window.__L.chartBounds()`);
    record('网卡流量·曲线刻度不越出卡片', trChart && trChart.ok, trChart && trChart.detail);
    const trPage = await evaluate(`window.__L.pageOverflow()`);
    record('网卡流量·页面无横向溢出', trPage && trPage.ok, trPage && trPage.detail);
    await shot('wide-traffic.png');

    /* 测速页共用同一套图表代码，顺带回归。 */
    await evaluate(`window.__L.hash('#/speedtest')`);
    const spChart = await evaluate(`window.__L.chartBounds()`);
    record('带宽测速·曲线刻度不越出卡片', spChart && spChart.ok, spChart && spChart.detail);

    /* ---------- 3. 局域网通讯设置弹窗 ---------- */
    await evaluate(`window.__L.hash('#/lanim')`);
    const ln = await evaluate(`window.__L.lanimLayout()`);
    record('局域网通讯·设置块收进按钮条', ln && ln.ok, ln && ln.detail);
    record('局域网通讯·联系人列表高度 >= 240px', ln && ln.listHeight >= 240, ln && ('listHeight=' + ln.listHeight));
    await shot('wide-lanim.png');
    const opened = await evaluate(`window.__L.click('[data-action="lanim-settings"]', 700)`);
    record('局域网通讯·点击「通讯设置」打开弹窗', opened === 'ok', opened);
    const lm = await evaluate(`window.__L.lanimModal()`);
    record('局域网通讯·弹窗含名片/端口/网卡/存储且加密常启', lm && lm.ok, lm && lm.detail);
    await shot('wide-lanim-modal.png');
    await evaluate(`window.__L.click('[data-action="close-modal"]', 400)`);

    /* ---------- 4. IP 绑定两列 ---------- */
    /* 每个页签的必填控件（IPv6 相关的按协议栈开关可缺省）。重构 DOM 时只要漏掉
       任何一个 data-role / data-action，app.js 的 handler 就会静默失效，这里兜住。 */
    const BIND_EXPECT = {
      address: {
        roles: ['bind-adapter', 'bind-primary-ip', 'bind-primary-mask', 'bind-start', 'bind-end', 'bind-step', 'bind-mask'],
        actions: ['bind-tab', 'bind-primary-apply', 'bind-add-draft', 'bind-generate', 'bind-apply']
      },
      gateway: {
        roles: ['bind-adapter', 'bind-gateway-ip', 'bind-gateway-metric'],
        actions: ['bind-tab', 'bind-gateway-add']
      },
      dns: {
        roles: ['bind-adapter', 'bind-dns-server', 'bind-wins-primary', 'bind-wins-secondary'],
        actions: ['bind-tab', 'bind-dns-mode', 'bind-dns-apply', 'bind-wins-apply']
      },
      advanced: {
        roles: ['bind-adapter', 'bind-metric', 'bind-netbios', 'bind-suffix'],
        actions: ['bind-tab', 'bind-metric-apply', 'bind-netbios-apply', 'bind-suffix-apply']
      }
    };
    const missingIn = (want, have) => want.filter(k => have.indexOf(k) === -1);
    await evaluate(`window.__L.hash('#/ip-binding')`);
    const bd = await evaluate(`window.__L.bindLayout()`);
    record('IP 绑定·宽屏两列填满卡片', bd && bd.ok, bd && bd.detail);
    await shot('wide-ip-binding.png');
    for (const tab of ['address', 'gateway', 'dns', 'advanced']) {
      if (tab !== 'address') await evaluate(`window.__L.click('[data-action="bind-tab"][data-tab="` + tab + `"]', 600)`);
      const one = await evaluate(`window.__L.bindLayout()`);
      const page = await evaluate(`window.__L.pageOverflow()`);
      const bal = await evaluate(`window.__L.bindBalance()`);
      const roles = await evaluate(`window.__L.bindRoles()`);
      const actions = await evaluate(`window.__L.bindActions()`);
      const missRoles = missingIn(BIND_EXPECT[tab].roles, roles);
      const missActions = missingIn(BIND_EXPECT[tab].actions, actions);
      record('IP 绑定·' + tab + ' 页签两列且无溢出', !!(one && one.ok && page && page.ok),
        (one && one.detail) + ' | ' + (page && page.detail) + ' | 列高 ' + (bal && bal.left) + '/' + (bal && bal.right));
      record('IP 绑定·' + tab + ' 页签控件齐全', missRoles.length === 0 && missActions.length === 0,
        '缺 data-role=' + (missRoles.join(',') || '-') + ' 缺 data-action=' + (missActions.join(',') || '-'));
      if (tab === 'dns') await shot('wide-ip-binding-dns.png');
      if (tab === 'advanced') await shot('wide-ip-binding-advanced.png');
      if (tab === 'gateway') await shot('wide-ip-binding-gateway.png');
    }

    /* ---------- 5. 窄屏并回单列 ---------- */
    await viewport(NARROW.width, NARROW.height);
    await evaluate(`window.__L.hash('#/ip-binding')`);
    const narrow = await evaluate(`window.__L.bindSingleColumn()`);
    record('IP 绑定·窄屏并回单列', narrow && narrow.ok, narrow && narrow.detail);
    const narrowPage = await evaluate(`window.__L.pageOverflow()`);
    record('IP 绑定·窄屏无横向溢出', narrowPage && narrowPage.ok, narrowPage && narrowPage.detail);
    await shot('narrow-ip-binding.png');
    await evaluate(`window.__L.hash('#/overview')`);
    const narrowOv = await evaluate(`window.__L.overviewSummary()`);
    record('工作台·窄屏吞吐卡仍不溢出', narrowOv && narrowOv.ok, narrowOv && narrowOv.detail);
    await shot('narrow-overview.png');
    await evaluate(`window.__L.hash('#/lanim')`);
    const narrowLn = await evaluate(`window.__L.lanimLayout()`);
    record('局域网通讯·窄屏设置按钮条仍在', narrowLn && narrowLn.ok, narrowLn && narrowLn.detail);

    /* ---------- 6. 390/500/320px 响应式缺陷 ---------- */
    await viewport(390, 844);
    await evaluate(`window.__L.hash('#/services')`);
    const mobileServices = await evaluate(`window.__L.serviceColumns()`);
    record('服务页·390px 双栏并回单列且两列均可用', mobileServices && mobileServices.ok, mobileServices && mobileServices.detail);
    const mobileServicesPage = await evaluate(`window.__L.pageOverflow()`);
    record('服务页·390px 无横向溢出', mobileServicesPage && mobileServicesPage.ok, mobileServicesPage && mobileServicesPage.detail);
    await shot('mobile-services.png');

    await viewport(500, 800);
    await evaluate(`window.__L.hash('#/send')`);
    const mobileSend = await evaluate(`window.__L.sendContainment()`);
    record('发送页·500px 网格栈收缩且宽表在容器内滚动', mobileSend && mobileSend.ok, mobileSend && mobileSend.detail);
    const mobileSendPage = await evaluate(`window.__L.pageOverflow()`);
    record('发送页·500px 无横向溢出', mobileSendPage && mobileSendPage.ok, mobileSendPage && mobileSendPage.detail);

    await viewport(320, 720);
    await evaluate(`window.__L.hash('#/overview')`);
    const compactOverview = await evaluate(`window.__L.overviewHead()`);
    record('工作台·320px 吞吐标题与选择器/图例不越界', compactOverview && compactOverview.ok, compactOverview && compactOverview.detail);
    const compactSummary = await evaluate(`window.__L.overviewSummary()`);
    record('工作台·320px 吞吐读数仍不重叠/不裁切', compactSummary && compactSummary.ok, compactSummary && compactSummary.detail);
    const compactOverviewPage = await evaluate(`window.__L.pageOverflow()`);
    record('工作台·320px 无横向溢出', compactOverviewPage && compactOverviewPage.ok, compactOverviewPage && compactOverviewPage.detail);
    await shot('compact-overview.png');

    await viewport(390, 844);
    await evaluate(`window.__L.hash('#/speedtest')`);
    const mobileSpeedtest = await evaluate(`window.__L.speedtestActions()`);
    record('测速页·390px 配置操作区不越界', mobileSpeedtest && mobileSpeedtest.ok, mobileSpeedtest && mobileSpeedtest.detail);
    const mobileSpeedtestPage = await evaluate(`window.__L.pageOverflow()`);
    record('测速页·390px 无横向溢出', mobileSpeedtestPage && mobileSpeedtestPage.ok, mobileSpeedtestPage && mobileSpeedtestPage.detail);

    await evaluate(`window.__L.hash('#/overview')`);
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await client.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evaluate(`window.__L.wait(350)`);
    const touchRemove = await evaluate(`window.__L.touchRemove()`);
    record('触摸设备·快捷任务删除按钮常显且点击区 >= 32px', touchRemove && touchRemove.ok, touchRemove && touchRemove.detail);
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await viewport(390, 844);

    const themes = await evaluate(`window.__L.lanimTheme()`);
    const themeOk = themes && ['light', 'dark'].every(theme => {
      const t = themes[theme];
      return t && t.surface2 && t.surface3 && t.unread >= 4.5 && t.tool >= 4.5 && t.flash >= 4.5 && t.flashMin >= 4.5 &&
        (theme === 'light' ? t.muted >= 4.5 && t.faint >= 4.5 : true);
    });
    record('LAN IM·明暗表面变量有效且角标对比度 >= 4.5:1', !!themeOk, JSON.stringify(themes));
    record('浅色主题·次级/弱化文字对比度 >= 4.5:1', !!themes && themes.light.muted >= 4.5 && themes.light.faint >= 4.5,
      themes && ('muted=' + themes.light.muted.toFixed(2) + ' faint=' + themes.light.faint.toFixed(2)));

    /* ---------- 7. 844x390 横屏命令面板 ---------- */
    await viewport(844, 390);
    await evaluate(`window.__L.click('[data-action="palette"]', 300)`);
    const landscapePalette = await evaluate(`window.__L.paletteBounds()`);
    record('命令面板·844x390 底部不超视口且结果区内部滚动', landscapePalette && landscapePalette.ok,
      landscapePalette && landscapePalette.detail);
    await shot('landscape-palette.png');
    await evaluate(`(() => { const input = document.getElementById('palette-input'); if (input) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
  } finally {
    if (client) client.close();
    killApp();
  }
  await new Promise(r => setTimeout(r, 400));
  console.log('\nSHOTS_DIR ' + SHOT_DIR);
  if (failCount) {
    console.error('UI_LAYOUT_FAILED ' + failCount);
    process.exit(1);
  }
  console.log('UI_LAYOUT_OK');
}

main().catch(err => {
  console.error('UI_LAYOUT_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
