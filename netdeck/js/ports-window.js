/* NetDeck — pure rules for the local-socket table on the ports page.
   A real host easily carries a few thousand sockets; putting all of them into
   the DOM on every snapshot made one >800ms task and kept hundreds of MB of
   nodes alive. Only the rows inside the current window are rendered, and the
   window math lives here so the UI and plain Node tests share one definition.
   No DOM, no engine access. Loaded before pages2.js / app.js and exposed as
   window.IPOP_PORTSW in the renderer. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IPOP_PORTSW = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PAGE_SIZES = [50, 100, 200, 500];
  const DEFAULT_SIZE = 100;

  function pageSize(value) {
    const n = Number(value);
    return PAGE_SIZES.indexOf(n) >= 0 ? n : DEFAULT_SIZE;
  }

  /* 搜索框与协议下拉的过滤口径：页面渲染、翻页按钮和单测都走这里。 */
  function matches(row, needle, proto) {
    if (!row) return false;
    if (needle) {
      const text = (row.local + ' ' + row.remote + ' ' + row.process + ' ' + row.state).toLowerCase();
      if (text.indexOf(needle) < 0) return false;
    }
    return !proto || proto === 'all' || row.proto === proto;
  }

  function filter(rows, search, proto) {
    const list = Array.isArray(rows) ? rows : [];
    const needle = String(search || '').toLowerCase();
    if (!needle && (!proto || proto === 'all')) return list.slice();
    return list.filter(row => matches(row, needle, proto));
  }

  /* 分组结构 → 显示顺序的线性条目。组标题跟着成员走，不单独占分页名额，
     所以“共 N 个套接字”与页签角标始终是同一个口径。 */
  function flatten(groups) {
    const items = [];
    (Array.isArray(groups) ? groups : []).forEach(group => {
      if (!group || !Array.isArray(group.rows)) return;
      const head = {
        ip: String(group.ip == null ? '—' : group.ip),
        family: Number(group.family) === 4 ? 4 : 6,
        size: group.rows.length
      };
      group.rows.forEach(entry => items.push({ head: head, entry: entry }));
    });
    return items;
  }

  /* 页码每次渲染都按当前条数收敛：套接字被关完、或搜索词把列表缩到一页以内时，
     停在第 9 页只会看到一片没有解释的空白。 */
  function window(total, size, page) {
    const count = Math.max(0, Number(total) || 0);
    const sz = pageSize(size);
    const pages = Math.max(1, Math.ceil(count / sz));
    const current = Math.min(pages, Math.max(1, Number(page) || 1));
    return {
      size: sz, total: count, pages: pages, page: current,
      from: count ? (current - 1) * sz : 0,
      to: Math.min(count, current * sz)
    };
  }

  /* 窗口落在某个地址中间时，第一行前面补一行组标题：屏幕上的地址归属不能凭空消失。 */
  function slice(items, win) {
    const list = Array.isArray(items) ? items : [];
    const from = Math.max(0, Math.min(win.from, list.length));
    const to = Math.max(from, Math.min(win.to, list.length));
    const out = [];
    for (let i = from; i < to; i++) {
      const item = list[i];
      const prev = i > from && i > 0 ? list[i - 1].head : null;
      out.push({ head: item.head, entry: item.entry, first: item.head !== prev });
    }
    return out;
  }

  function groupLabel(head) {
    if (!head) return '';
    if (head.family === 4 && head.ip === '0.0.0.0') return '全部 IPv4 接口';
    if (head.family === 6 && head.ip === '::') return '全部 IPv6 接口';
    return head.ip;
  }

  /* 卡片角标与页脚统计：一次遍历出全表口径，避免每 0.7s 的重绘再扫四遍。 */
  function summarize(rows) {
    const list = Array.isArray(rows) ? rows : [];
    let listening = 0;
    let established = 0;
    const processes = new Set();
    for (let i = 0; i < list.length; i++) {
      const row = list[i] || {};
      if (row.state === 'LISTENING') listening += 1;
      else if (row.state === 'ESTABLISHED') established += 1;
      processes.add(String(row.process == null ? '' : row.process));
    }
    return { total: list.length, listening: listening, established: established, processes: processes.size };
  }

  return {
    PAGE_SIZES: PAGE_SIZES,
    DEFAULT_SIZE: DEFAULT_SIZE,
    pageSize: pageSize,
    matches: matches,
    filter: filter,
    flatten: flatten,
    window: window,
    slice: slice,
    groupLabel: groupLabel,
    summarize: summarize
  };
});
