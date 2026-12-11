/* NetDeck — lightweight SVG chart helpers (no dependencies) */
(function () {
  let uid = 0;

  function attr(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function niceMax(v) {
    if (!(v > 0) || !Number.isFinite(v)) return 10;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / p;
    const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return step * p;
  }

  function smoothPath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return 'M' + pts[0][0] + ',' + pts[0][1];
    let d = 'M' + pts[0][0].toFixed(1) + ',' + pts[0][1].toFixed(1);
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || p2;
      const t = 0.18;
      const c1x = p1[0] + (p2[0] - p0[0]) * t;
      const c1y = p1[1] + (p2[1] - p0[1]) * t;
      const c2x = p2[0] - (p3[0] - p1[0]) * t;
      const c2y = p2[1] - (p3[1] - p1[1]) * t;
      d += ' C' + c1x.toFixed(1) + ',' + c1y.toFixed(1) + ' ' + c2x.toFixed(1) + ',' + c2y.toFixed(1) + ' ' + p2[0].toFixed(1) + ',' + p2[1].toFixed(1);
    }
    return d;
  }

  function areaChart(series, opts) {
    opts = opts || {};
    const width = 800;
    const height = opts.height || 210;
    const padR = 8;
    const padT = 12;
    const padB = opts.labels ? 24 : 14;
    /* 速率来自本机计数器，理论上可能出现 NaN 或回退后的负值；这里统一夹紧，
       否则 NaN 会写进 path 的 d 属性，整条曲线直接消失。 */
    const rows = (Array.isArray(series) ? series : []).map(s => Object.assign({}, s, {
      values: (Array.isArray(s.values) ? s.values : []).map(v => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : 0;
      })
    }));
    const all = rows.reduce((a, s) => a.concat(s.values), []);
    /* 目标线也要参与纵轴上限：否则 100 Mbps 的限速线会被 20 Mbps 的实测曲线挤出画面。 */
    const ref = opts.ref && Number.isFinite(Number(opts.ref.value)) && Number(opts.ref.value) > 0 ? opts.ref : null;
    if (ref) all.push(Number(ref.value));
    const rawMax = Math.max.apply(null, all.concat([1]));
    const max = niceMax(rawMax * 1.15);
    const ticks = opts.ticks || 4;
    const id = 'chart' + (++uid);
    const fmt = opts.formatY || (v => v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + 'k' : Math.round(v));
    /* 左内边距按“最宽的那一条刻度文字”实算，而不是写死 38：
       .chart-axis text 是 9px 等宽字，viewBox 缩放后文字与 padL 同比例，
       所以 字符数 × 5.4 就是它在 viewBox 里的真实占位。以前固定 38 只在
       “12.5”这类短刻度够用，网卡流量页换成 “610.4 KB/s” 之后文字直接顶穿
       卡片左边界（svg 是 overflow: visible，越界不会被裁掉，只会压住别的内容）。 */
    let widest = 0;
    for (let i = 0; i <= ticks; i += 1) {
      const text = String(fmt(max * (1 - i / ticks)));
      if (text.length > widest) widest = text.length;
    }
    const padL = opts.padLeft != null ? Number(opts.padLeft) : Math.max(38, Math.round(widest * 5.4) + 12);
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;
    const xLabels = opts.labels || [];
    let grid = '';
    let yLabels = '';
    for (let i = 0; i <= ticks; i++) {
      const y = padT + innerH * (i / ticks);
      grid += '<line x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y + '" y2="' + y + '"/>';
      const val = max * (1 - i / ticks);
      yLabels += '<text x="' + (padL - 8) + '" y="' + (y + 3) + '" text-anchor="end">' + attr(fmt(val)) + '</text>';
    }
    let refLine = '';
    if (ref) {
      const y = padT + innerH - (Number(ref.value) / max) * innerH;
      const color = attr(ref.color || 'var(--amber)');
      refLine = '<g class="chart-ref"><line class="chart-ref-line" x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y + '" y2="' + y +
        '" stroke="' + color + '"/><text x="' + (width - padR - 4) + '" y="' + (y - 5) + '" text-anchor="end" fill="' + color + '">' +
        attr(ref.label || ('目标 ' + ref.value)) + '</text></g>';
    }
    const lengths = rows.map(s => (Array.isArray(s.values) ? s.values.length : 0));
    const axisLen = Math.max(1, xLabels.length, ...lengths);
    let xAxis = '';
    if (xLabels.length) {
      const steps = Math.min(6, xLabels.length);
      for (let i = 0; i < steps; i++) {
        const idx = Math.round((xLabels.length - 1) * (i / Math.max(1, steps - 1)));
        const x = padL + innerW * (idx / Math.max(1, axisLen - 1));
        xAxis += '<text x="' + x + '" y="' + (height - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === steps - 1 ? 'end' : 'middle') + '">' + attr(xLabels[idx]) + '</text>';
      }
    }
    let defs = '';
    let paths = '';
    /* 横轴按“标签数与各序列长度里的最大值”统一定位，短序列右对齐（补的是最近的
       采样点）。以前每个序列按自己的长度归一化：对端回报的采样点比本机少几个时，
       短的那条会被横向拉伸，两条曲线左右错位，悬停读到的数值也不再是曲线上的点。 */
    rows.forEach((s, si) => {
      const values = Array.isArray(s.values) ? s.values : [];
      const n = values.length;
      if (!n) return;
      const off = Math.max(0, axisLen - n);
      const span = Math.max(1, axisLen - 1);
      const pts = values.map((v, i) => [
        padL + innerW * ((i + off) / span),
        padT + innerH - (v / max) * innerH
      ]);
      const line = smoothPath(pts);
      if (!line) return;
      const area = line + ' L' + pts[pts.length - 1][0].toFixed(1) + ',' + (padT + innerH) + ' L' + pts[0][0].toFixed(1) + ',' + (padT + innerH) + ' Z';
      const gid = id + '-' + si;
      const color = attr(s.color);
      defs += '<linearGradient id="' + attr(gid) + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + color + '" stop-opacity="' + (s.fill != null ? s.fill : .22) + '"/><stop offset="100%" stop-color="' + color + '" stop-opacity="0"/></linearGradient>';
      if (s.fill !== 0) paths += '<path d="' + area + '" fill="url(#' + attr(gid) + ')" stroke="none"/>';
      paths += '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="' + (s.width || 1.7) + '" stroke-linecap="round" stroke-linejoin="round"/>';
      if (s.endDot !== false && n) {
        const last = pts[pts.length - 1];
        paths += '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.6" fill="' + color + '"/>';
        paths += '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="5.5" fill="' + color + '" opacity=".14"/>';
      }
    });
    const meta = {
      w: width, h: height, pl: padL, pr: padR, pt: padT, pb: padB, max: max,
      unit: opts.unit || '',
      rateUnit: opts.rateUnit === true,
      decimals: opts.tooltipDecimals != null ? opts.tooltipDecimals : 2,
      labels: xLabels.map(v => String(v)),
      /* axis = 横轴采样点数；off = 该序列相对最左侧的偏移（右对齐的短序列 > 0）。
         悬停读取必须用同一套索引，否则读数与曲线点会错位。 */
      axis: axisLen,
      series: rows.map(s => ({
        name: String(s.name || ''),
        color: String(s.color || ''),
        values: s.values,
        off: Math.max(0, axisLen - (Array.isArray(s.values) ? s.values.length : 0))
      }))
    };
    const hoverDots = rows.map((s, si) =>
      '<circle class="chart-hover-dot" r="3.6" data-si="' + si + '" fill="' + attr(s.color) + '"/>'
    ).join('');
    return '<div class="chart-wrap" data-chart="' + attr(JSON.stringify(meta)) + '"><svg viewBox="0 0 ' + width + ' ' + height + '" role="img">' +
      '<defs>' + defs + '</defs>' +
      '<g class="chart-grid">' + grid + '</g>' + refLine +
      '<g class="chart-axis">' + yLabels + xAxis + '</g>' +
      paths +
      '<g class="chart-hover" style="display:none"><line class="chart-hover-line" y1="' + padT + '" y2="' + (padT + innerH) + '"/>' + hoverDots + '</g>' +
      '</svg></div>';
  }

  function sparkline(values, color, opts) {
    opts = opts || {};
    const w = opts.width || 80;
    const h = opts.height || 28;
    const pad = 2;
    const nums = (Array.isArray(values) ? values : []).map(v => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    });
    if (nums.length < 2) return '';
    const max = Math.max.apply(null, nums.concat([1]));
    const min = Math.min.apply(null, nums.concat([0]));
    const range = max - min || 1;
    const pts = nums.map((v, i) => [pad + (w - pad * 2) * (i / Math.max(1, nums.length - 1)), pad + (h - pad * 2) * (1 - (v - min) / range)]);
    const line = smoothPath(pts);
    if (!line) return '';
    const gid = 'spark' + (++uid);
    const stroke = attr(color);
    const area = line + ' L' + (w - pad) + ',' + (h - pad) + ' L' + pad + ',' + (h - pad) + ' Z';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
      '<defs><linearGradient id="' + attr(gid) + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + stroke + '" stop-opacity=".26"/><stop offset="100%" stop-color="' + stroke + '" stop-opacity="0"/></linearGradient></defs>' +
      (opts.fill === false ? '' : '<path d="' + area + '" fill="url(#' + attr(gid) + ')"/>') +
      '<path d="' + line + '" fill="none" stroke="' + stroke + '" stroke-width="1.5" stroke-linecap="round"/></svg>';
  }

  function barRow(label, pct, value, color) {
    const width = Math.max(0, Math.min(100, Number(pct) || 0));
    return '<div class="bar-row"><div class="bar-label">' + label + '</div><div class="bar-track"><div class="bar-fill" style="width:' + width + '%;background:' + attr(color) + '"></div></div><div class="bar-val">' + value + '</div></div>';
  }

  window.Charts = { areaChart, sparkline, barRow };
})();
