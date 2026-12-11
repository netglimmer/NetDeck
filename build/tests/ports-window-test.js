'use strict';
/* 端口信息页分片渲染的纯规则单测：跑的就是渲染层真正加载的那份
   js/ports-window.js，不碰 DOM、不调引擎。
   Usage: node build/tests/ports-window-test.js */

const path = require('node:path');
const W = require(path.resolve(__dirname, '../../netdeck/js/ports-window.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + String(detail).slice(0, 200)));
}

function socket(proto, local, remote, state, process) {
  return { proto, local, remote, state, pid: 400 + process.length, process };
}
const ROWS = [
  socket('TCP', '0.0.0.0:445', '*', 'LISTENING', 'System'),
  socket('TCP', '192.168.1.10:139', '*', 'LISTENING', 'System'),
  socket('TCP', '192.168.1.10:53182', '192.0.2.5:443', 'ESTABLISHED', 'chrome'),
  socket('UDP', '192.168.1.10:5353', '*', 'LISTENING', 'dnscache')
];

/* ---------------- 每页条数 ---------------- */
record('默认每页 100 条', W.pageSize(undefined) === 100 && W.pageSize('abc') === 100);
record('合法条数原样保留', W.PAGE_SIZES.every(n => W.pageSize(n) === n && W.pageSize(String(n)) === n));
record('非法条数回落到默认', W.pageSize(7) === 100 && W.pageSize(0) === 100 && W.pageSize(-50) === 100);

/* ---------------- 搜索与协议筛选 ---------------- */
record('无筛选保留全部行', W.filter(ROWS, '', 'all').length === ROWS.length);
record('无筛选返回副本而非原数组', W.filter(ROWS, '', 'all') !== ROWS);
record('搜索命中本地地址', W.filter(ROWS, '445', 'all').length === 1);
record('搜索命中进程名', W.filter(ROWS, 'chrome', 'all').length === 1);
record('搜索命中远程地址', W.filter(ROWS, '192.0.2.5', 'all').length === 1);
record('搜索忽略大小写', W.filter(ROWS, 'SYSTEM', 'all').length === 2);
record('搜索无命中返回空', W.filter(ROWS, 'nope', 'all').length === 0);
record('协议筛选 TCP', W.filter(ROWS, '', 'TCP').length === 3);
record('协议筛选 UDP', W.filter(ROWS, '', 'UDP').length === 1);
record('搜索与协议叠加', W.filter(ROWS, '192.168.1.10', 'UDP').length === 1);
record('非数组输入安全', W.filter(null, '', 'all').length === 0);

/* ---------------- 分组线性化 ---------------- */
const GROUPS = [
  { ip: '0.0.0.0', family: 4, rows: [{ ip: '0.0.0.0', port: 445, family: 4, row: ROWS[0] }] },
  { ip: '192.168.1.10', family: 4, rows: [
    { ip: '192.168.1.10', port: 139, family: 4, row: ROWS[1] },
    { ip: '192.168.1.10', port: 5353, family: 4, row: ROWS[3] },
    { ip: '192.168.1.10', port: 53182, family: 4, row: ROWS[2] }
  ] }
];
const ITEMS = W.flatten(GROUPS);
record('线性化条目数等于套接字数', ITEMS.length === 4);
record('线性化保持分组顺序', ITEMS.map(i => i.head.ip).join(',') === '0.0.0.0,192.168.1.10,192.168.1.10,192.168.1.10');
record('组标题记录整组规模', ITEMS[1].head.size === 3 && ITEMS[0].head.size === 1);
record('空分组输入安全', W.flatten([]).length === 0 && W.flatten(null).length === 0);
record('缺 rows 的分组被跳过', W.flatten([{ ip: '1.2.3.4', family: 4 }]).length === 0);

/* ---------------- 窗口计算 ---------------- */
record('整页窗口边界', JSON.stringify(W.window(250, 100, 2)) === JSON.stringify({ size: 100, total: 250, pages: 3, page: 2, from: 100, to: 200 }));
record('末页只剩余数', W.window(250, 100, 3).from === 200 && W.window(250, 100, 3).to === 250);
record('页码越界收敛到末页', W.window(250, 100, 99).page === 3 && W.window(250, 100, 99).to === 250);
record('页码小于 1 收敛到首页', W.window(250, 100, 0).page === 1 && W.window(250, 100, -3).from === 0);
record('零条不生成空窗口页', W.window(0, 100, 7).pages === 1 && W.window(0, 100, 7).from === 0 && W.window(0, 100, 7).to === 0);
record('条数变少后页码自动收敛', W.window(80, 100, 5).page === 1);

/* ---------------- 切片与组标题补齐 ---------------- */
/* 三个本地地址：1 + 119 + 10 = 130 个套接字；每页 50 条时第 2、3 页都从组中间开始。 */
function groupOf(ip, n, base) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    rows.push({ ip: ip, port: base + i, family: 4, row: socket('TCP', ip + ':' + (base + i), '*', 'LISTENING', 'svc' + i) });
  }
  return { ip: ip, family: 4, rows: rows };
}
const LOTS = W.flatten([groupOf('0.0.0.0', 1, 445), groupOf('192.168.1.10', 119, 5000), groupOf('10.0.0.1', 10, 6000)]);
const LOT1 = W.slice(LOTS, W.window(LOTS.length, 50, 1));
const LOT2 = W.slice(LOTS, W.window(LOTS.length, 50, 2));
const LOT3 = W.slice(LOTS, W.window(LOTS.length, 50, 3));
record('每页只切出窗口宽度的行数', LOT1.length === 50 && LOT2.length === 50 && LOT3.length === 30);
record('首页首行必带组标题', LOT1[0].first === true && LOT1[0].head.ip === '0.0.0.0');
record('窗口落在组中间时补一行组标题', LOT2[0].first === true && LOT2[0].head.ip === '192.168.1.10');
record('同组后续行不重复标题', LOT2[1].first === false && LOT2[0].entry.row.local === '192.168.1.10:5049');
record('补出的组标题仍记录整组规模', LOT2[0].head.size === 119 && LOT3[0].first === true && LOT3[0].head.size === 119);
record('单页容纳全部行时标题按组出现', W.slice(LOTS, W.window(LOTS.length, 500, 1)).filter(i => i.first).length === 3);
record('非白名单页宽回落 100', W.window(130, 7, 1).size === 100 && W.slice(LOTS, W.window(130, 7, 1)).length === 100);

/* 分页不丢行、不重行：把所有窗口拼起来必须等于完整列表。 */
function stitch(items, size) {
  const sz = W.pageSize(size);
  const out = [];
  for (let page = 1; page <= W.window(items.length, sz, 1).pages; page++) {
    W.slice(items, W.window(items.length, sz, page)).forEach(cell => out.push(cell.entry.row.local));
  }
  return out;
}
record('翻页拼接与完整列表一致', stitch(LOTS, 50).join('|') === LOTS.map(i => i.entry.row.local).join('|'));
record('翻页拼接不重复不丢行', stitch(ITEMS, 50).length === ITEMS.length && new Set(stitch(LOTS, 500)).size === LOTS.length);

/* ---------------- 组标题文案 ---------------- */
record('0.0.0.0 显示为全部 IPv4 接口', W.groupLabel({ ip: '0.0.0.0', family: 4, size: 1 }) === '全部 IPv4 接口');
record(':: 显示为全部 IPv6 接口', W.groupLabel({ ip: '::', family: 6, size: 1 }) === '全部 IPv6 接口');
record('普通地址原样显示', W.groupLabel({ ip: '192.168.1.10', family: 4, size: 1 }) === '192.168.1.10');
record('协议族不同不误判', W.groupLabel({ ip: '0.0.0.0', family: 6, size: 1 }) === '0.0.0.0');
record('无标题返回空串', W.groupLabel(null) === '');

/* ---------------- 全表统计 ---------------- */
const SUM = W.summarize(ROWS);
record('监听数按全表统计', SUM.listening === 3);
record('已建立数按全表统计', SUM.established === 1);
record('进程数去重', SUM.processes === 3);
record('总数即套接字数', SUM.total === 4);
record('空表统计归零', JSON.stringify(W.summarize([])) === JSON.stringify({ total: 0, listening: 0, established: 0, processes: 0 }));

console.log('\n' + (failed ? 'FAILED' : 'OK') + ' ' + (total - failed) + '/' + total + ' ports-window checks');
if (failed) console.log('PORTS_WINDOW_RESULTS failed=' + failed);
process.exit(failed ? 1 : 0);
