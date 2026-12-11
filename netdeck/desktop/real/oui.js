'use strict';

const fs = require('node:fs');
const path = require('node:path');

/* 厂商表是 IEEE 注册管理机构的 OUI/MA-L 全量导出（40,418 个 24 位前缀），由
   work/build/tools/gen_oui.py 生成 oui-data.txt 后随包离线分发。MA-M / MA-S
   号段不在这份公开导出里，命中不到时如实显示“未收录”，不去猜一个厂商名。 */
const DATA_FILE = path.join(__dirname, 'oui-data.txt');
const SOURCE = 'IEEE OUI/MA-L';

let table = null;
let loadError = '';

function loadTable() {
  if (table) return table;
  table = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch (err) {
    loadError = (err && err.message) || String(err);
    return table;
  }
  for (const line of raw.split('\n')) {
    if (!line || line.charAt(0) === '#') continue;
    const sep = line.indexOf('|');
    if (sep !== 6) continue;
    table.set(line.slice(0, sep), line.slice(sep + 1));
  }
  return table;
}

/* 界面与诊断据此判断“未收录”是前缀真的没注册，还是厂商表文件没跟着拷全。 */
function ouiInfo() {
  const rows = loadTable();
  return { source: SOURCE, entries: rows.size, error: loadError };
}

function macPrefix(mac) {
  const clean = String(mac == null ? '' : mac).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return clean.length === 12 ? clean : '';
}

function vendorForMac(mac) {
  const clean = macPrefix(mac);
  if (!clean) return '—';
  const first = parseInt(clean.slice(0, 2), 16);
  if (first & 1) return '组播 / 广播';
  const vendor = loadTable().get(clean.slice(0, 6));
  if (vendor) return vendor;
  if (first & 2) return '本地管理地址';
  return '未收录';
}

module.exports = { vendorForMac, ouiInfo, macPrefix };
