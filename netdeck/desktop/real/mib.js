'use strict';

/* 标准 MIB 树查询层。
   gen_mib_tree.py 从 IETF/IANA 的 SMI 文本离线生成 mib-data.js，本模块把它
   展开成 OID 索引，用于三件事：界面按层浏览 MIB 树、把 sysDescr.0 这类符号名
   解析成数值 OID、以及给查询结果补上 MIB 名称与枚举含义。密码/团体名不在此层。 */

const DATA = require('./mib-data.js');

const ROOT_OID = DATA.o;
const nodes = new Map();
const byName = new Map();

function kindOf(raw) {
  // 生成器只在 kind 为 node 时省略 t，因此缺省即视作层级节点。
  return raw.t || 'node';
}

function ingest(raw, parentOid) {
  const oid = raw.o ? raw.o : (parentOid + '.' + raw.a);
  const kids = Array.isArray(raw.k) ? raw.k : [];
  const node = {
    oid,
    arc: raw.a == null ? null : raw.a,
    parent: raw.o ? '' : parentOid,
    name: raw.n || null,
    kind: kindOf(raw),
    module: raw.m || '',
    syntax: raw.y || '',
    access: raw.x || '',
    desc: raw.d || '',
    enums: raw.e || null,
    childOids: kids.map(child => oid + '.' + child.a)
  };
  nodes.set(oid, node);
  if (node.name && !byName.has(node.name.toLowerCase())) byName.set(node.name.toLowerCase(), oid);
  kids.forEach(child => ingest(child, oid));
}
ingest(DATA, '');

function arcs(oid) {
  return String(oid || '').split('.').filter(Boolean);
}

/* ---------------------------------------------------------------- 符号名解析 */

function resolveOid(text) {
  const raw = String(text == null ? '' : text).trim().replace(/^\./, '').replace(/\s+/g, '');
  if (!raw) return null;
  if (/^\d+(\.\d+)*$/.test(raw)) {
    return raw.split('.').length >= 2 ? raw : null;
  }
  const parts = raw.split('.');
  for (let take = Math.min(parts.length, 3); take >= 1; take -= 1) {
    const cand = parts.slice(0, take).join('.').toLowerCase();
    const oid = byName.get(cand);
    if (!oid) continue;
    const rest = parts.slice(take);
    if (rest.some(item => !/^\d+$/.test(item))) continue;
    return rest.length ? oid + '.' + rest.join('.') : oid;
  }
  return null;
}

/* -------------------------------------------------------------------- 节点查询 */

function baseOf(oid) {
  const list = arcs(oid);
  for (let len = list.length; len >= 1; len -= 1) {
    const cand = list.slice(0, len).join('.');
    const node = nodes.get(cand);
    if (node) return { node, suffix: list.slice(len).join('.') };
  }
  return null;
}

function displayName(oid) {
  const found = baseOf(oid);
  if (!found || !found.node.name) return '';
  return found.suffix ? found.node.name + '.' + found.suffix : found.node.name;
}

function childrenOf(oid) {
  const node = nodes.get(oid);
  if (!node) return [];
  return node.childOids
    .map(child => nodes.get(child))
    .filter(Boolean)
    .map(child => ({
      oid: child.oid,
      arc: child.arc,
      name: child.name || String(child.arc),
      kind: child.kind,
      module: child.module,
      syntax: child.syntax,
      access: child.access,
      hasChildren: child.childOids.length > 0,
      objectCount: countObjects(child.oid)
    }));
}

const countCache = new Map();
function countObjects(oid) {
  const cached = countCache.get(oid);
  if (cached != null) return cached;
  let total = 0;
  const stack = [oid];
  while (stack.length) {
    const node = nodes.get(stack.pop());
    if (!node) continue;
    if (node.kind === 'scalar' || node.kind === 'column') total += 1;
    stack.push.apply(stack, node.childOids);
  }
  countCache.set(oid, total);
  return total;
}

function pathOf(oid) {
  const list = arcs(oid);
  const out = [];
  for (let len = 1; len <= list.length; len += 1) {
    const node = nodes.get(list.slice(0, len).join('.'));
    if (node && node.name) out.push({ oid: node.oid, name: node.name, kind: node.kind });
  }
  return out;
}

function search(term, limit) {
  const q = String(term == null ? '' : term).trim().toLowerCase();
  if (q.length < 1) return [];
  const max = Math.max(1, Math.min(Number(limit) || 40, 200));
  const starts = [];
  const contains = [];
  byName.forEach((oid, name) => {
    const node = nodes.get(oid);
    if (!node) return;
    const item = {
      oid,
      name: node.name,
      kind: node.kind,
      module: node.module,
      syntax: node.syntax,
      desc: node.desc
    };
    if (name.indexOf(q) === 0) starts.push(item);
    else if (name.indexOf(q) > 0) contains.push(item);
  });
  const sorted = list => list.sort((a, b) => (a.name.length - b.name.length) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sorted(starts).concat(sorted(contains)).slice(0, max);
}

/* -------------------------------------------------------------------- 值解释 */

function enumLabel(node, value) {
  if (!node || !node.enums) return '';
  const key = String(value == null ? '' : value);
  if (!key || !/^-?\d+$/.test(key)) return '';
  const label = node.enums[key];
  return label ? label + '(' + key + ')' : '';
}

function hintFor(oid, value) {
  const found = baseOf(oid);
  const node = found && found.node;
  if (!node || !value) return '';
  if (value.type === 'Integer' || value.type === 'Enumeration') {
    return enumLabel(node, value.value);
  }
  if (value.type === 'OctetString' && value.printable === false && node.name) {
    const bytes = String(value.hex || '').replace(/[^0-9a-f]/gi, '');
    if (bytes.length === 12 && /phys|mac|address/i.test(node.name)) {
      return (bytes.match(/.{2}/g) || []).map(part => part.toUpperCase()).join(':');
    }
  }
  return '';
}

function suggest(oid) {
  const found = baseOf(oid);
  if (!found) return 'walk';
  const kind = found.node.kind;
  if (kind === 'scalar') return 'get';
  if (kind === 'notification') return 'none';
  return 'walk';
}

/* -------------------------------------------------------------- 结果标注 */

function annotateVarbind(row) {
  if (!row || !row.oid) return row;
  const found = baseOf(row.oid);
  const node = found && found.node;
  row.name = node && node.name ? displayName(row.oid) : '';
  if (node) {
    if (node.syntax) row.syntax = node.syntax;
    if (node.kind) row.mibKind = node.kind;
    if (found.suffix) row.instance = found.suffix;
    if (node.access) row.access = node.access;
  }
  const hint = hintFor(row.oid, row.value);
  if (hint) {
    if (!row.value) row.value = { type: 'Unknown', value: null };
    if (row.value.hint == null || row.value.hint === '') row.value.hint = hint;
  }
  return row;
}

function annotateColumns(columns) {
  (columns || []).forEach(column => {
    if (!column || !column.oid) return;
    const found = baseOf(column.oid);
    const node = found && found.node;
    if (!node) return;
    if (!column.label) column.label = node.name;
    column.enums = node.enums || null;
    if (!column.parentLabel && found.node.parent) {
      const table = nodes.get(found.node.parent);
      if (table && table.name) column.parentLabel = table.name;
    }
  });
  return columns;
}

/* ------------------------------------------------------------------ 概要 */

function nodeInfo(oid) {
  const raw = String(oid || '').trim();
  const text = resolveOid(raw) || raw;
  const found = baseOf(text);
  if (!found) return null;
  const node = found.node;
  return {
    oid: node.oid,
    arc: node.arc,
    name: node.name || String(node.arc == null ? '' : node.arc),
    kind: node.kind,
    module: node.module,
    syntax: node.syntax,
    access: node.access,
    desc: node.desc,
    enums: node.enums,
    path: pathOf(node.oid),
    suffix: found.suffix,
    childCount: node.childOids.length,
    objectCount: countObjects(node.oid),
    suggest: suggest(node.oid),
    queryOid: node.kind === 'scalar' && !found.suffix ? node.oid + '.0' : text
  };
}

function stats() {
  let objects = 0;
  const modules = new Set();
  nodes.forEach(node => {
    if (node.kind === 'scalar' || node.kind === 'column' || node.kind === 'notification') objects += 1;
    if (node.module) modules.add(node.module);
  });
  return {
    root: ROOT_OID,
    nodes: nodes.size,
    objects,
    names: byName.size,
    modules: Array.from(modules).sort()
  };
}

function rootInfo() {
  const root = nodes.get(ROOT_OID);
  return {
    oid: ROOT_OID,
    name: (root && root.name) || 'internet',
    children: childrenOf(ROOT_OID)
  };
}

module.exports = {
  ROOT_OID,
  resolveOid,
  displayName,
  baseOf,
  childrenOf,
  pathOf,
  search,
  nodeInfo,
  rootInfo,
  hintFor,
  suggest,
  annotateVarbind,
  annotateColumns,
  countObjects,
  stats
};
