'use strict';

/* WEB 服务（HTTP 文件共享）：目录浏览 + 下载/上传/删除/新建目录/重命名，
   带访客与账号权限、会话时长、黑白名单、目录打包下载与可选 HTTPS。
   只用 Node 内置模块：zip 由本地实现（deflate/stored），缩略图交给浏览器
   缩放（不做服务端解码），因此不引入任何图像或归档依赖。 */

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { bytes } = require('./format');

const COOKIE = 'ndshare';
const UPLOAD_MAX = 512 * 1024 * 1024;
const ZIP_MAX_ENTRIES = 2000;
const ZIP_MAX_BYTES = 512 * 1024 * 1024;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;
const LOGIN_BLOCK_MS = 60 * 1000;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico']);
/* 共享目录里的网页/矢量图按下载返回：否则别人上传的脚本会在本页同源执行。 */
const DOWNLOAD_EXT = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml']);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.tar': 'application/x-tar',
  '.gz': 'application/gzip', '.7z': 'application/x-7z-compressed',
  '.pcap': 'application/vnd.tcpdump.pcap', '.pcapng': 'application/vnd.tcpdump.pcap-ng',
  '.conf': 'text/plain; charset=utf-8', '.cfg': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.bin': 'application/octet-stream', '.iso': 'application/octet-stream',
  '.img': 'application/octet-stream', '.exe': 'application/x-msdownload',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { }
}
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeXml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}
function mimeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}
function extOf(file) {
  return path.extname(file).toLowerCase();
}
function clockText(ms) {
  const d = new Date(ms || Date.now());
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function stampText(ms) {
  const d = new Date(ms || Date.now());
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* ------------------------------------------------------------------- 路径 */

/* 与 FTP/TFTP 服务同一套越界判定：先按 POSIX 归一化再解析，任何 .. 与
   绝对路径都收敛回共享目录内，越界直接抛错。 */
function resolveTarget(root, pathname) {
  const text = String(pathname == null ? '' : pathname);
  if (text.indexOf('\0') >= 0) throw new Error('路径包含非法字符');
  const joined = '/' + text.replace(/\\/g, '/').replace(/^\/+/, '');
  const rel = path.posix.normalize(joined).replace(/^\/+/g, '');
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('路径超出共享目录');
  return { full, rel: rel ? '/' + rel : '/' };
}
function hrefOf(rel) {
  return String(rel || '').split('/').filter(Boolean).map(seg => encodeURIComponent(seg)).join('/');
}
/* 目录的 URL 前缀：根目录是 "/"，其余以 "/" 开头并以 "/" 结尾。 */
function dirHref(rel) {
  return rel === '/' ? '/' : '/' + hrefOf(rel) + '/';
}
/* 共享目录里放一个指向 C:\ 的软链接就等于把整个盘交出去，因此逐级排除
   符号链接；Windows 上普通用户建不了软链接，但仍要防别的机器放进来。 */
function containsSymlink(root, full) {
  const base = path.resolve(root);
  const target = path.resolve(full);
  if (target !== base && !target.startsWith(base + path.sep)) return true;
  const hops = [];
  let cursor = target;
  while (cursor !== base) {
    hops.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) return true;
    cursor = parent;
  }
  for (let i = hops.length - 1; i >= 0; i--) {
    try { if (fs.lstatSync(hops[i]).isSymbolicLink()) return true; } catch { return false; }
  }
  return false;
}

/* --------------------------------------------------------------- 地址过滤 */

function v6ToGroups(text) {
  const halves = String(text).split('::');
  if (halves.length > 2) return null;
  const head = [];
  const tail = [];
  const push = (groups, list) => {
    for (const token of list) {
      if (!token) return false;
      if (token.indexOf('.') >= 0) {
        const v4 = ipBytes(token);
        if (!v4 || v4.family !== 4) return false;
        groups.push(v4.bytes.readUInt16BE(0), v4.bytes.readUInt16BE(2));
      } else if (/^[0-9a-fA-F]{1,4}$/.test(token)) {
        groups.push(parseInt(token, 16));
      } else return false;
    }
    return true;
  };
  if (!push(head, halves[0] ? halves[0].split(':') : [])) return null;
  if (!push(tail, halves.length > 1 && halves[1] ? halves[1].split(':') : [])) return null;
  /* "::" 补的是中间缺的组，不是尾部：head 与 tail 之间补零才能还原
     ::ffff:10.0.0.1 这类映射地址。 */
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 8) return null;
  const groups = head.slice();
  while (groups.length < 8 - tail.length) groups.push(0);
  return groups.concat(tail);
}
function ipBytes(value) {
  const raw = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!raw) return null;
  const family = net.isIP(raw);
  if (family === 4) return { family: 4, bytes: Buffer.from(raw.split('.').map(Number)) };
  if (family !== 6) return null;
  const groups = v6ToGroups(raw);
  if (!groups) return null;
  const buf = Buffer.alloc(16);
  groups.forEach((g, i) => buf.writeUInt16BE(g & 0xffff, i * 2));
  /* ::ffff:a.b.c.d 归一成 IPv4，避免 v4 规则被映射地址绕过。 */
  if (buf.subarray(0, 10).equals(Buffer.alloc(10)) && buf.readUInt16BE(10) === 0xffff) {
    return { family: 4, bytes: buf.subarray(12, 16) };
  }
  return { family: 6, bytes: buf };
}
function prefixMatch(a, b, bits) {
  for (let i = 0; i < bits; i++) {
    const mask = 1 << (7 - (i % 8));
    const byte = i >> 3;
    if (((a[byte] || 0) & mask) !== ((b[byte] || 0) & mask)) return false;
  }
  return true;
}
function parseAclRules(text) {
  const rules = [];
  const invalid = [];
  String(text == null ? '' : text).split(/[\r\n,;]+/).forEach(line => {
    const item = line.trim();
    if (!item || item.startsWith('#')) return;
    const slash = item.indexOf('/');
    const addr = slash < 0 ? item : item.slice(0, slash);
    const ip = ipBytes(addr);
    const max = ip ? (ip.family === 4 ? 32 : 128) : 0;
    const bits = slash < 0 ? max : Number(item.slice(slash + 1));
    if (!ip || !Number.isInteger(bits) || bits < 0 || bits > max) { invalid.push(item); return; }
    rules.push({ family: ip.family, bytes: ip.bytes, bits, text: item });
  });
  return { rules, invalid };
}
function aclHit(rules, peer) {
  const ip = ipBytes(peer);
  if (!ip) return false;
  return rules.some(rule => rule.family === ip.family && prefixMatch(rule.bytes, ip.bytes, rule.bits));
}

/* -------------------------------------------------------------------- zip */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosStamp(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}
/* 单文件条目压缩，压完更大就退回 stored；不支持 zip64，超限由调用方拦截。
   装配与压缩分离：同步版供单测，异步版供请求路径，避免大目录 deflateRawSync
   长时间卡死主进程、拖垮所有服务。 */
function packZipEntry(entry, deflated, offset) {
  const nameBuf = Buffer.from(entry.name, 'utf8');
  const useDeflate = deflated.length < entry.data.length;
  const data = useDeflate ? deflated : entry.data;
  const method = useDeflate ? 8 : 0;
  const crc = crc32(entry.data);
  const stamp = dosStamp(entry.mtime);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(stamp.time, 10);
  local.writeUInt16LE(stamp.date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(entry.data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(stamp.time, 12);
  central.writeUInt16LE(stamp.date, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(entry.data.length, 24);
  central.writeUInt16LE(nameBuf.length, 26);
  central.writeUInt32LE(0x20, 38);
  central.writeUInt32LE(offset, 42);
  return { locals: [local, nameBuf, data], centrals: [central, nameBuf], size: local.length + nameBuf.length + data.length };
}
function finishZip(locals, centrals, count, offset) {
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(locals), centralBuf, end]);
}
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach(entry => {
    const deflated = zlib.deflateRawSync(entry.data, { level: 6 });
    const part = packZipEntry(entry, deflated, offset);
    locals.push(...part.locals); centrals.push(...part.centrals); offset += part.size;
  });
  return finishZip(locals, centrals, entries.length, offset);
}
async function buildZipAsync(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    /* 逐条目异步压缩：每个条目之间让出事件循环，其它请求/服务不被饿死。 */
    const deflated = await new Promise((resolve, reject) => {
      zlib.deflateRaw(entry.data, { level: 6 }, (err, out) => err ? reject(err) : resolve(out));
    });
    const part = packZipEntry(entry, deflated, offset);
    locals.push(...part.locals); centrals.push(...part.centrals); offset += part.size;
  }
  return finishZip(locals, centrals, entries.length, offset);
}
function collectZip(root, full) {
  const entries = [];
  let total = 0;
  let tooBig = false;
  let hasChildDir = false;
  const walk = (dir, prefix) => {
    if (tooBig) return;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    list.forEach(item => {
      if (tooBig) return;
      const abs = path.join(dir, item.name);
      const name = prefix ? prefix + '/' + item.name : item.name;
      if (item.isDirectory()) {
        hasChildDir = true;
        walk(abs, name);
        return;
      }
      if (!item.isFile()) return;
      let stat = null;
      try { stat = fs.lstatSync(abs); } catch { return; }
      if (entries.length >= ZIP_MAX_ENTRIES || total + stat.size > ZIP_MAX_BYTES) { tooBig = true; return; }
      let data = null;
      try { data = fs.readFileSync(abs); } catch { return; }
      total += data.length;
      entries.push({ name, data, mtime: stat.mtime });
    });
  };
  walk(full, '');
  return { entries, total, tooBig, hasChildDir };
}
/* 只判断“有没有子目录”，避免为了显示打包按钮而整棵树读一遍。 */
function hasSubDirectory(full) {
  try {
    return fs.readdirSync(full, { withFileTypes: true }).some(item => item.isDirectory());
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------- 页面 */

/* 共享页默认图标 = 软件图标（pulse-N 标）的矢量副本，随包内联，不依赖外部文件。
   自定义图标只接受 base64 图片 data URL：配置来自本机界面，仍按不可信输入校验，
   非法值一律退回默认，避免把任意字符串拼进 <img src> / favicon。 */
const SHARE_LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">' +
  '<defs>' +
  '<linearGradient id="t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d222b"/><stop offset=".55" stop-color="#0b1a21"/><stop offset="1" stop-color="#0a1318"/></linearGradient>' +
  '<linearGradient id="b" gradientUnits="userSpaceOnUse" x1="292" y1="262" x2="292" y2="762"><stop offset="0" stop-color="#34d399"/><stop offset=".6" stop-color="#22c4b0"/><stop offset="1" stop-color="#3b82f6"/></linearGradient>' +
  '<linearGradient id="m" gradientUnits="userSpaceOnUse" x1="292" y1="262" x2="706" y2="332"><stop offset="0" stop-color="#34d399"/><stop offset=".62" stop-color="#2dd4bf"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>' +
  '<linearGradient id="p" gradientUnits="userSpaceOnUse" x1="292" y1="618" x2="768" y2="286"><stop offset="0" stop-color="#2dd4bf"/><stop offset=".5" stop-color="#22b8e6"/><stop offset="1" stop-color="#3b82f6"/></linearGradient>' +
  '</defs>' +
  '<rect width="1024" height="1024" rx="230" fill="url(#t)"/>' +
  '<rect x="1.5" y="1.5" width="1021" height="1021" rx="228.5" fill="none" stroke="#38bdf8" stroke-opacity=".16" stroke-width="3"/>' +
  '<g fill="none" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M292 262V762" stroke="url(#b)" stroke-width="62"/>' +
  '<path d="M292 262L508 556L640 404" stroke="url(#m)" stroke-width="62"/>' +
  '<path d="M640 404L688 350" stroke="#22d3ee" stroke-width="20"/>' +
  '<path d="M292 618L380 512L508 672L742 398" stroke="url(#p)" stroke-width="62"/>' +
  '<circle cx="706" cy="332" r="24" stroke="#22d3ee" stroke-width="18"/>' +
  '<circle cx="768" cy="286" r="34" stroke="#38bdf8" stroke-width="22"/>' +
  '</g></svg>';
const DEFAULT_LOGO_URI = 'data:image/svg+xml;base64,' + Buffer.from(SHARE_LOGO_SVG, 'utf8').toString('base64');
const LOGO_DATA_RE = /^data:image\/(png|jpeg|webp|gif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;
function normalizeShareLogo(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.length > 400000 || !LOGO_DATA_RE.test(text)) return '';
  return text;
}
function shareLogoUri(config) {
  return normalizeShareLogo(config && config.logo) || DEFAULT_LOGO_URI;
}

/* 共享页样式：方案 B 云朵磨砂，默认浅色并跟随系统切换深色；
   全部集中在这里是为了 CSP 只放行 style-src 'self'，页面里不能写 style=。 */
const SHARE_CSS = [
  ':root{--bg:#e8f8f6;--bg-deep:#d5eaf5;--panel:rgba(238,252,252,.32);--panel-2:rgba(255,255,255,.20);',
  '--glass:rgba(255,255,255,.48);--glass-edge:rgba(255,255,255,.86);--control-bg:rgba(255,255,255,.42);',
  /* 下拉列表要实色底：半透明 control-bg 会让浏览器退回系统 field 色，深色模式下白底配浅字读不出。 */
  '--field-solid:#ffffff;',
  '--table:rgba(255,255,255,.24);--table-deep:rgba(255,255,255,.09);',
  '--cloud-peach:rgba(255,184,145,.68);--cloud-cyan:rgba(108,224,214,.62);--cloud-blue:rgba(142,196,250,.58);',
  '--card-shadow:0 30px 80px rgba(54,94,113,.20),0 8px 24px rgba(54,94,113,.08);',
  '--line:rgba(47,83,101,.12);--line-soft:rgba(47,83,101,.075);--fg:#20343f;--muted:#6c828d;',
  '--accent:#159986;--accent-2:#0c7d6e;--accent-soft:rgba(21,153,134,.11);--bad:#c2413b;',
  '--c-dir:#4b7bd6;--c-image:#8862cc;--c-video:#c65b94;--c-audio:#239d88;--c-zip:#bd8734;',
  '--c-doc:#3188b8;--c-code:#69963d;--c-exe:#d2754c;--c-disk:#7d68bd;',
  '--radius:16px;--radius-lg:28px;',
  '--sans:"Inter","Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;',
  '--mono:"Cascadia Mono","JetBrains Mono",ui-monospace,Consolas,monospace}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0c151b;--bg-deep:#081016;--panel:rgba(255,255,255,.06);' +
  '--panel-2:rgba(255,255,255,.035);--glass:rgba(255,255,255,.09);--glass-edge:rgba(255,255,255,.19);' +
  '--control-bg:rgba(255,255,255,.065);--field-solid:#16212b;--table:rgba(255,255,255,.055);--table-deep:rgba(255,255,255,.025);' +
  '--cloud-peach:rgba(251,146,60,.12);--cloud-cyan:rgba(45,212,191,.11);' +
  '--cloud-blue:rgba(96,165,250,.14);--card-shadow:0 30px 80px rgba(0,0,0,.34);' +
  '--line:rgba(255,255,255,.13);--line-soft:rgba(255,255,255,.07);--fg:#eaf1f8;--muted:#93a2b4;' +
  '--accent:#54cbb7;--accent-2:#39b7a2;--accent-soft:rgba(84,203,183,.13);--bad:#fca5a5;' +
  '--c-dir:#8ab4ff;--c-image:#c9adff;--c-video:#f9a8d4;--c-audio:#7fd8c8;--c-zip:#f0c07a;' +
  '--c-doc:#7dd3fc;--c-code:#b5e07a;--c-exe:#ff9d7a;--c-disk:#c4b5fd}}',
  '*{box-sizing:border-box}',
  'body{margin:0;padding:34px 24px calc(36px + env(safe-area-inset-bottom,0px));color:var(--fg);font:14px/1.55 var(--sans);-webkit-font-smoothing:antialiased;' +
    'background:radial-gradient(760px 500px at 4% 2%,var(--cloud-peach),transparent 68%),' +
    'radial-gradient(680px 520px at 96% 8%,var(--cloud-cyan),transparent 66%),' +
    'radial-gradient(900px 700px at 52% 104%,var(--cloud-blue),transparent 70%),' +
    'linear-gradient(160deg,var(--bg),var(--bg-deep));background-repeat:no-repeat;background-attachment:fixed}',
  'body::before,body::after{content:"";position:fixed;z-index:0;border-radius:50%;pointer-events:none;filter:blur(16px);opacity:.9}',
  'body::before{width:340px;height:340px;left:2%;top:30%;background:radial-gradient(circle at 35% 35%,rgba(255,255,255,.94),var(--cloud-cyan) 56%,transparent 72%)}',
  'body::after{width:430px;height:430px;right:-2%;bottom:3%;background:radial-gradient(circle at 40% 35%,rgba(255,255,255,.9),var(--cloud-peach) 54%,transparent 72%)}',
  'a{color:var(--accent)}',
  '.wrap{position:relative;z-index:1;max-width:1040px;margin:0 auto}',
  '.card{background:linear-gradient(145deg,var(--glass),var(--panel));border:1px solid var(--glass-edge);border-radius:var(--radius-lg);' +
    'backdrop-filter:blur(26px) saturate(145%);-webkit-backdrop-filter:blur(26px) saturate(145%);' +
    'box-shadow:var(--card-shadow),inset 0 1px 0 var(--glass-edge)}',
  '.head{display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between;' +
    'padding:22px 26px;border-bottom:1px solid var(--line-soft)}',
  '.brand{display:flex;gap:13px;align-items:center;min-width:0}',
  '.mark{width:42px;height:42px;flex:0 0 42px;border-radius:13px;display:block;object-fit:contain;' +
    'filter:drop-shadow(0 7px 15px rgba(54,94,113,.18))}',
  '.brand-text{min-width:0}',
  'h1{margin:0;font-size:20px;font-weight:650;letter-spacing:.01em;overflow-wrap:anywhere}',
  '.head-tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:flex-end;min-width:0}',
  '.head-tools .hint{margin:0;font-size:11px}',
  '.tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
  '.who{display:inline-flex;gap:7px;align-items:center;padding:5px 11px;border:1px solid var(--line);' +
    'border-radius:999px;background:var(--panel-2);font-size:12px;color:var(--muted);max-width:100%}',
  '.who strong{color:var(--fg);font-weight:600;overflow-wrap:anywhere}',
  '.who .perm{opacity:.85}',
  '.dot{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:var(--accent)}',
  '.dot.guest{background:var(--muted)}',
  '.notice{display:flex;gap:11px;align-items:flex-start;margin:14px 18px 0;padding:12px 14px;' +
    'border:1px solid var(--line);border-radius:var(--radius);' +
    'background:linear-gradient(120deg,var(--accent-soft),rgba(96,165,250,.10) 58%,var(--panel-2));' +
    'color:var(--fg);font-size:13px}',
  '.notice-ic{flex:0 0 26px;width:26px;height:26px;display:grid;place-items:center;border-radius:8px;' +
    'background:var(--accent-soft);color:var(--accent)}',
  '.notice-ic svg{width:15px;height:15px;display:block}',
  '.notice-body{min-width:0;white-space:pre-wrap;word-break:break-word;padding-top:3px}',
  '.crumb{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:18px 26px 10px;padding:7px 12px;' +
    'border:1px solid var(--line-soft);border-radius:999px;background:rgba(255,255,255,.28);font-size:12px;color:var(--muted)}',
  '.crumb a{color:var(--accent);text-decoration:none}',
  '.crumb a:hover{text-decoration:underline}',
  '.crumb .sep{opacity:.55}',
  '.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 26px 12px;padding:11px 13px;' +
    'border:1px solid var(--line);border-radius:18px;background:linear-gradient(120deg,var(--glass),var(--panel-2));' +
    'backdrop-filter:blur(16px) saturate(135%);-webkit-backdrop-filter:blur(16px) saturate(135%);' +
    'box-shadow:0 10px 28px rgba(54,94,113,.07),inset 0 1px 0 var(--glass-edge)}',
  '.bar .hint{color:var(--muted);font-size:12px;margin-left:auto}',
  '.hint.left{margin-left:0}',
  '.hint.ok{color:var(--accent)}',
  '.hint.bad{color:var(--bad)}',
  'button,.btn,input,select,textarea{font:inherit;color:var(--fg);background:var(--control-bg);' +
    'border:1px solid var(--line);border-radius:10px;padding:7px 12px}',
  'input::placeholder{color:var(--muted)}',
  /* select 控件本体也钉成实色：半透明 control-bg 下浏览器会退回系统 field 色，
     深色模式里控件会比卡片更亮、像一块灰斑。放在合并规则之后，同权重后者胜出。 */
  'select{background-color:var(--field-solid)}',
  'select option,select optgroup{background:var(--field-solid);color:var(--fg)}',
  'select option:checked{background:var(--field-solid);' +
    'background:color-mix(in srgb,var(--accent) 26%,var(--field-solid))}',
  'button,.btn{cursor:pointer;text-decoration:none;white-space:nowrap;transition:border-color .15s,color .15s,background .15s}',
  'button:hover,.btn:hover{border-color:var(--accent);color:var(--accent)}',
  'button:disabled{opacity:.45;cursor:not-allowed}',
  '.btn.sm{padding:5px 10px;font-size:12px;border-radius:8px}',
  '.go{border-color:rgba(21,153,134,.22);background:linear-gradient(145deg,var(--accent-soft),rgba(21,153,134,.18));color:var(--accent);font-weight:650;' +
    'box-shadow:inset 0 1px 0 var(--glass-edge)}',
  '.go:hover{background:var(--accent);color:#fff;border-color:var(--accent)}',
  '.danger:hover{border-color:var(--bad);color:var(--bad)}',
  '.lang{font-weight:600;letter-spacing:.04em}',
  '.q{flex:1;min-width:200px;max-width:440px}',
  '.file-tools{gap:12px}',
  '.search-field{position:relative;display:block;flex:1 1 320px;max-width:560px;min-width:0}',
  '.search-field input.q{width:100%;min-width:0;padding:10px 14px 10px 40px;border-radius:12px;' +
    'background:var(--control-bg);box-shadow:inset 0 1px 0 var(--glass-edge)}',
  '.search-ic{position:absolute;left:14px;top:50%;width:16px;height:16px;transform:translateY(-50%);' +
    'display:block;color:var(--muted);pointer-events:none}',
  '.search-ic svg{width:16px;height:16px;display:block}',
  '.file-tools>.hint{margin-left:auto}',
  '.sort-controls{display:none;gap:8px;align-items:center}',
  '.sort-controls select{width:auto;min-width:110px}',
  '.sort-label{font-size:12px;color:var(--muted)}',
  '.pager{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:0 26px 24px;padding:14px 16px;' +
    'border:1px solid var(--line);border-radius:18px;background:linear-gradient(120deg,var(--glass),var(--panel-2));' +
    'backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);' +
    'box-shadow:0 12px 32px rgba(54,94,113,.08),inset 0 1px 0 var(--glass-edge)}',
  '.pager[hidden]{display:none}',
  '.pager label{display:inline-flex;gap:8px;align-items:center;color:var(--muted);font-size:12px}',
  '.pager select{width:auto;min-width:78px}',
  '.pager .spacer{flex:1}',
  '.page-info{color:var(--muted);font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums}',
  '.page-nav{display:flex;gap:6px;align-items:center}',
  '.page-nav .btn{min-width:74px;justify-content:center}',
  '.only-s{display:none}',
  '.table{margin:8px 26px 20px;border:1px solid var(--line);border-radius:20px;overflow:hidden;' +
    'background:linear-gradient(150deg,var(--table),var(--table-deep));' +
    'backdrop-filter:blur(18px) saturate(130%);-webkit-backdrop-filter:blur(18px) saturate(130%);' +
    'box-shadow:0 16px 40px rgba(54,94,113,.08),inset 0 1px 0 var(--glass-edge)}',
  'table{width:100%;border-collapse:collapse}',
  'th,td{padding:14px 16px;border-bottom:1px solid var(--line-soft);text-align:left;font-weight:400}',
  'th{font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--muted);background:var(--panel-2);' +
    'border-bottom:1px solid var(--line)}',
  'th .sort{background:none;border:0;padding:0;font:inherit;color:inherit;letter-spacing:inherit;' +
    'display:inline-flex;gap:5px;align-items:center}',
  'th .sort::after{content:"\\2195";opacity:.4;font-size:11px}',
  'th .sort:hover{color:var(--accent)}',
  'th[aria-sort] .sort{color:var(--accent)}',
  'th[aria-sort=ascending] .sort::after{content:"\\2191";opacity:1}',
  'th[aria-sort=descending] .sort::after{content:"\\2193";opacity:1}',
  'tbody tr:last-child td{border-bottom:0}',
  'tbody tr:hover td{background:var(--accent-soft)}',
  'tr.hide{display:none}',
  'td a{color:var(--fg);text-decoration:none}',
  'td a:hover{color:var(--accent)}',
  'td.num,th.num{text-align:right;white-space:nowrap;color:var(--muted);font-family:var(--mono);font-size:12.5px;' +
    'font-variant-numeric:tabular-nums}',
  'th.num .sort{justify-content:flex-end;width:100%}',
  'td.time{white-space:nowrap;color:var(--muted);font-family:var(--mono);font-size:12.5px;font-variant-numeric:tabular-nums}',
  'th.col-size{width:130px}th.col-time{width:190px}',
  'td.act,th.act{text-align:right;white-space:nowrap;width:1%}',
  'td.act .btn{margin-left:6px;display:inline-flex;align-items:center;gap:5px}',
  '.act .btn svg{width:13px;height:13px;flex:0 0 13px}',
  '.name{display:flex;gap:10px;align-items:center;min-width:0}',
  '.fname{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
  'tr[data-dir="1"] .fname{font-weight:600}',
  '.fi{width:22px;height:22px;flex:0 0 22px;display:grid;place-items:center;color:var(--muted)}',
  '.fi svg{width:20px;height:20px;display:block}',
  '.fi.k-dir{color:var(--c-dir)}.fi.k-image{color:var(--c-image)}.fi.k-video{color:var(--c-video)}',
  '.fi.k-audio{color:var(--c-audio)}.fi.k-zip{color:var(--c-zip)}.fi.k-doc{color:var(--c-doc)}',
  '.fi.k-code{color:var(--c-code)}.fi.k-exe{color:var(--c-exe)}.fi.k-disk{color:var(--c-disk)}',
  '.thumb{display:block;width:40px;height:40px;flex:0 0 40px;object-fit:cover;border-radius:8px;border:1px solid var(--line)}',
  '.empty{padding:40px 16px;color:var(--muted);text-align:center}',
  '.foot{margin:14px 6px 0;color:var(--muted);font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;opacity:.85}',
  '.form{display:flex;flex-direction:column;align-items:stretch;gap:11px;max-width:400px;margin:18px auto;' +
    'padding:20px;border:1px solid var(--line);border-radius:var(--radius);' +
    'background:linear-gradient(145deg,var(--glass),var(--panel-2));' +
    'backdrop-filter:blur(18px) saturate(130%);-webkit-backdrop-filter:blur(18px) saturate(130%);' +
    'box-shadow:var(--card-shadow),inset 0 1px 0 var(--glass-edge)}',
  '.form-title{font-size:16px;font-weight:600}',
  '.form label{display:block;font-size:12px;color:var(--muted)}',
  '.form input{width:100%;margin-top:5px}',
  '.form .go{padding:9px 12px}',
  '.err{color:var(--bad);font-size:13px}',
  '.back{display:inline-block;padding:7px 12px;border:1px solid var(--line);border-radius:10px;text-decoration:none;text-align:center}',
  '.prog{height:6px;border-radius:4px;background:var(--control-bg);overflow:hidden;display:none;flex:1;min-width:120px}',
  '.prog i{display:block;height:100%;width:0;background:var(--accent);transition:width .15s}',
  '.prog.on{display:block}',
  'a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
  '@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){' +
    '.card,.bar,.pager,.table,.form{background:var(--bg-deep)}}',
  /* 桌面：表头点击排序；≤900px：行改竖排卡片 + 工具条排序下拉，
     避免 auto 表格在窄屏把长文件名挤出视口、操作列被裁掉够不着。 */
  '@media (max-width:900px){.wrap{max-width:none}body{padding:14px 10px 28px}.head{padding:16px 16px;gap:12px}' +
    '.head-tools{width:100%;justify-content:space-between}' +
    '.file-tools .search-field{flex:1 1 100%;max-width:none}.file-tools>.hint{flex:1 1 100%;order:3;margin-left:0}' +
    '.sort-controls{display:flex;width:100%}.sort-controls select{flex:1;min-width:0}' +
    '.crumb,.bar,.notice{margin-left:16px;margin-right:16px}.form{margin:14px 12px;max-width:none}' +
    '.pager{margin-left:16px;margin-right:16px}.pager .spacer{display:none}.page-info{flex:1 1 100%;order:-1}' +
    '.page-nav{margin-left:auto}' +
    '.q{max-width:none;min-width:0;flex:1 1 160px}.only-s{display:flex}.hide-s{display:none}' +
    'button,.btn,select{min-height:36px}.btn.sm{min-height:34px}' +
    '.bar input[type=file]{flex:1 1 100%;min-width:0}.bar #mk-name{flex:1;min-width:120px}' +
    '.table{margin:4px 16px 16px;border-radius:16px}' +
    /* 窄屏把表格行改竖排卡片：名称整行在上（最多两行回绕），大小/时间/操作在下，
       避免 auto 表格把长文件名挤出视口、操作列被 overflow:hidden 裁掉够不着。 */
    '.table table,.table tbody{display:block;width:100%}' +
    '.table thead{display:none}' +
    '.table tbody tr{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;padding:10px 12px;border-bottom:1px solid var(--line-soft)}' +
    '.table tbody tr:last-child{border-bottom:0}' +
    '.table tbody tr.hide{display:none}' +
    '.table tbody tr:hover{background:var(--accent-soft)}' +
    '.table td{display:block;border:0;padding:0;width:auto}' +
    '.table td.cell-name{flex:1 1 100%;min-width:0}' +
    '.table td.num{order:2}' +
    '.table td.time.hide-s{display:block;order:3}' +
    '.table td.time::before{content:"·";margin-right:6px;opacity:.6}' +
    '.table td.act{order:4;margin-left:auto;width:auto}' +
    '.table td.empty{width:100%}' +
    '.fname{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow-wrap:anywhere}' +
    '.who .perm{display:none}}',
  '@media (max-width:560px){h1{font-size:16px}.mark{width:30px;height:30px;flex-basis:30px}' +
    '.fi{width:18px;height:18px;flex-basis:18px}.fi svg{width:16px;height:16px}' +
    '.thumb{width:34px;height:34px;flex-basis:34px}' +
    '.btn.sm{padding:6px 10px;font-size:12px;min-height:36px}td.act .btn{margin-left:6px}' +
    '.table tbody tr{padding:10px 10px;gap:2px 8px}' +
    'td.num,th.num{font-size:11.5px}.table td.time{font-size:11.5px}' +
    '.bar{gap:6px;padding:9px 10px}.foot{margin-left:2px}' +
    '.page-nav{width:100%}.page-nav .btn{flex:1;min-width:0}}',
  '@media (prefers-reduced-motion:reduce){*{transition:none!important}}'
].join('');

const SHARE_JS = [
  '(function(){',
  '"use strict";',
  'var lang=(document.documentElement.lang||"zh").indexOf("en")===0?"en":"zh";',
  'var MSG={zh:{pick:"请先选择文件",done:"已上传 ",fail:"上传失败：",net:"网络错误",abort:"上传中断",',
  '  mkNeed:"请输入目录名",mkFail:"新建失败：",mkAbort:"新建中断",del:"删除 {name} ？",',
  '  delFail:"失败 ",delAbort:"中断",all:"共 {n} 项",match:"匹配 {a} / {b} 项",asc:"升序",desc:"降序",',
  '  perPage:"每页",prev:"上一页",next:"下一页",',
  '  pageInfo:"第 {page} / {pages} 页 · {from}–{to} / {total} 项"},',
  ' en:{pick:"Choose a file first",done:"Uploaded ",fail:"Upload failed: ",net:"network error",abort:"Upload interrupted",',
  '  mkNeed:"Enter a folder name",mkFail:"Create failed: ",mkAbort:"Create interrupted",del:"Delete {name}?",',
  '  delFail:"Failed ",delAbort:"Interrupted",all:"{n} items",match:"{a} of {b} matched",asc:"Ascending",desc:"Descending",',
  '  perPage:"Per page",prev:"Previous",next:"Next",',
  '  pageInfo:"Page {page} of {pages} · {from}–{to} of {total}"}};',
  'function m(key,vars){var s=(MSG[lang]||MSG.zh)[key];if(s==null)s=MSG.zh[key];if(s==null)return key;',
  '  if(vars)Object.keys(vars).forEach(function(k){s=s.split("{"+k+"}").join(String(vars[k]));});return s;}',
  'function flash(el,text,bad){if(!el)return;el.textContent=text;el.classList.toggle("bad",!!bad);el.classList.toggle("ok",!bad);}',
  'function here(){var p=location.pathname;return p.charAt(p.length-1)==="/"?p:p+"/";}',
  'var pick=document.getElementById("up-file"),bar=document.getElementById("up-bar"),',
  'stat=document.getElementById("up-stat"),btn=document.getElementById("up-go");',
  'if(btn&&pick){btn.addEventListener("click",function(){',
  '  var f=pick.files&&pick.files[0];',
  '  if(!f){flash(stat,m("pick"),true);return;}',
  '  var xhr=new XMLHttpRequest();',
  '  btn.disabled=true;bar.classList.add("on");',
  '  xhr.open("PUT",here()+encodeURIComponent(f.name),true);',
  '  xhr.upload.onprogress=function(e){if(e.lengthComputable)bar.firstElementChild.style.width=Math.round(e.loaded/e.total*100)+"%";};',
  '  xhr.onload=function(){bar.classList.remove("on");bar.firstElementChild.style.width="0";btn.disabled=false;',
  '    if(xhr.status>=200&&xhr.status<300){flash(stat,m("done")+f.name);setTimeout(function(){location.reload();},350);}',
  '    else flash(stat,m("fail")+(xhr.status||m("net"))+" "+(xhr.responseText||""),true);};',
  '  xhr.onerror=function(){bar.classList.remove("on");btn.disabled=false;flash(stat,m("abort"),true);};',
  '  xhr.send(f);',
  '});}',
  'var mk=document.getElementById("mk-name"),mkbtn=document.getElementById("mk-go"),mkstat=document.getElementById("mk-stat");',
  'function mkdir(){',
  '  var name=(mk.value||"").trim().replace(/[\\/]+/g,"");',
  '  if(!name){flash(mkstat,m("mkNeed"),true);return;}',
  '  var xhr=new XMLHttpRequest();',
  '  xhr.open("MKCOL",here()+encodeURIComponent(name),true);',
  '  xhr.onload=function(){if(xhr.status>=200&&xhr.status<300)location.reload();',
  '    else flash(mkstat,m("mkFail")+xhr.status,true);};',
  '  xhr.onerror=function(){flash(mkstat,m("mkAbort"),true);};',
  '  xhr.send();',
  '}',
  'if(mkbtn&&mk){mkbtn.addEventListener("click",mkdir);',
  '  mk.addEventListener("keydown",function(ev){if(ev.key==="Enter"){ev.preventDefault();mkdir();}});}',
  'Array.prototype.forEach.call(document.querySelectorAll("[data-del]"),function(node){',
  '  node.addEventListener("click",function(ev){',
  '    ev.preventDefault();',
  '    var url=node.getAttribute("data-del");',
  '    var name=node.getAttribute("data-name")||decodeURIComponent(url);',
  '    if(!window.confirm(m("del",{name:name})))return;',
  '    var xhr=new XMLHttpRequest();',
  '    xhr.open("DELETE",url,true);',
  '    xhr.onload=function(){if(xhr.status>=200&&xhr.status<300)location.reload();',
  '      else{node.textContent=m("delFail")+xhr.status;node.title=xhr.responseText||"";}};',
  '    xhr.onerror=function(){node.textContent=m("delAbort");};',
  '    xhr.send();',
  '  });',
  '});',
  /* 页内搜索、排序与分页只作用于本页已渲染的行：不请求服务端，也不改地址栏。
     顺序固定为排序 → 搜索过滤 → 分页；每页数量与现有排序偏好一样按浏览器记忆。 */
  'var q=document.getElementById("q"),hint=document.getElementById("q-hint"),',
  'tbody=document.querySelector("#files tbody"),',
  'rows=[].slice.call(document.querySelectorAll("#files tbody tr[data-n]")),',
  'filteredRows=[],key="name",dir=1,page=1,pageSize=20,pageSizes=[10,20,50,100,200],',
  'pager=document.getElementById("share-pager"),pageSizeSelect=document.getElementById("share-page-size"),',
  'pageInfo=document.getElementById("share-page-info"),pagePrev=document.getElementById("share-prev"),',
  'pageNext=document.getElementById("share-next");',
  'try{var savedSize=Number(localStorage.getItem("nd.share.pageSize"));',
  '  if(pageSizes.indexOf(savedSize)>=0)pageSize=savedSize;}catch(e){}',
  'if(pageSizeSelect)pageSizeSelect.value=String(pageSize);',
  'try{localStorage.setItem("nd.share.pageSize",String(pageSize));}catch(e){}',
  'try{var saved=JSON.parse(localStorage.getItem("nd.share.sort")||"null");',
  '  if(saved&&(saved.k==="name"||saved.k==="size"||saved.k==="time")){key=saved.k;dir=saved.d===-1?-1:1;}}catch(e){}',
  'function value(tr){',
  '  if(key==="size")return Number(tr.getAttribute("data-size"))||0;',
  '  if(key==="time")return Number(tr.getAttribute("data-time"))||0;',
  '  return String(tr.getAttribute("data-n")||"");',
  '}',
  'function cmp(a,b){',
  '  var va=value(a),vb=value(b),r=0;',
  '  if(typeof va==="number")r=va-vb;else r=va.localeCompare(vb,lang==="en"?"en":"zh-CN");',
  '  if(!r)r=String(a.getAttribute("data-n")||"").localeCompare(String(b.getAttribute("data-n")||""));',
  '  return r*dir;',
  '}',
  'function applyPage(){',
  '  var pages=Math.max(1,Math.ceil(filteredRows.length/pageSize));',
  '  if(page<1)page=1;if(page>pages)page=pages;',
  '  var from=filteredRows.length?(page-1)*pageSize+1:0;',
  '  var to=Math.min(page*pageSize,filteredRows.length);',
  '  rows.forEach(function(tr){tr.classList.add("hide");});',
  '  for(var i=from-1;i<to;i++)if(filteredRows[i])filteredRows[i].classList.remove("hide");',
  '  if(pager)pager.hidden=filteredRows.length<=pageSize;',
  '  if(pagePrev)pagePrev.disabled=page<=1;',
  '  if(pageNext)pageNext.disabled=page>=pages;',
  '  if(pageInfo)pageInfo.textContent=m("pageInfo",{page:page,pages:pages,from:from,to:to,total:filteredRows.length});',
  '}',
  'function applyFilter(){',
  '  var k=(q&&q.value||"").trim().toLowerCase(),hit=0;',
  '  filteredRows=[];',
  '  rows.forEach(function(tr){',
  '    var ok=!k||String(tr.getAttribute("data-n")||"").indexOf(k)>=0;',
  '    if(ok){hit++;filteredRows.push(tr);}',
  '  });',
  '  if(hint)hint.textContent=k?m("match",{a:hit,b:rows.length}):m("all",{n:rows.length});',
  '  applyPage();',
  '}',
  'function applySort(){',
  '  if(!tbody||!rows.length)return;',
  '  rows.sort(cmp);',
  '  rows.forEach(function(tr){tbody.appendChild(tr);});',
  '  Array.prototype.forEach.call(document.querySelectorAll("#files th[data-key]"),function(th){',
  '    if(th.getAttribute("data-key")===key)th.setAttribute("aria-sort",dir===1?"ascending":"descending");',
  '    else th.removeAttribute("aria-sort");',
  '  });',
  '  var sel=document.getElementById("sort-key");if(sel)sel.value=key;',
  '  var db=document.getElementById("sort-dir");',
  '  if(db){db.setAttribute("data-dir",dir===1?"asc":"desc");db.textContent=dir===1?m("asc"):m("desc");}',
  '  try{localStorage.setItem("nd.share.sort",JSON.stringify({k:key,d:dir}));}catch(e){}',
  '}',
  'function setSort(k,d){key=k;dir=d;page=1;applySort();applyFilter();}',
  'if(rows.length){',
  '  Array.prototype.forEach.call(document.querySelectorAll("#files th .sort"),function(node){',
  '    node.addEventListener("click",function(){',
  '      var k=node.getAttribute("data-sort");',
  '      setSort(k,k===key?-dir:1);',
  '    });',
  '  });',
  '  var sel=document.getElementById("sort-key");',
  '  if(sel)sel.addEventListener("change",function(){setSort(sel.value,dir);});',
  '  var db=document.getElementById("sort-dir");',
  '  if(db)db.addEventListener("click",function(){setSort(key,-dir);});',
  '  if(q)q.addEventListener("input",function(){page=1;applyFilter();});',
  '  if(pageSizeSelect)pageSizeSelect.addEventListener("change",function(){',
  '    var n=Number(pageSizeSelect.value);pageSize=pageSizes.indexOf(n)>=0?n:20;page=1;',
  '    try{localStorage.setItem("nd.share.pageSize",String(pageSize));}catch(e){}',
  '    applyPage();',
  '  });',
  '  if(pagePrev)pagePrev.addEventListener("click",function(){page--;applyPage();});',
  '  if(pageNext)pageNext.addEventListener("click",function(){page++;applyPage();});',
  '  applySort();applyFilter();',
  '}',
  '})();'
].join('');

/* 中英文案：语言只由 cookie 决定，切换走 /__lang 写 cookie 再跳回原路径，
   这样禁脚本的浏览器也能换语言，且不会和登录会话的 Set-Cookie 互相覆盖。 */
const LANG_COOKIE = 'ndlang';
/* 样式与脚本带内容指纹：升级后浏览器不会继续用缓存里的旧 UI。 */
const ASSET_TAG = crypto.createHash('sha1').update(SHARE_CSS + SHARE_JS).digest('hex').slice(0, 10);
const STR = {
  zh: {
    brand: 'NetDeck 文件共享', shareTitle: '文件共享',
    login: '登录', logout: '退出', guest: '访客', perm: '权限',
    rightGet: '读取', rightPut: '写入', rightDel: '删除', rightNone: '无',
    crumbRoot: '根目录', searchPh: '在当前页面中搜索…', searchAria: '在当前页面中搜索',
    hintAll: '共 {n} 项', hintMatch: '匹配 {a} / {b} 项',
    thName: '文件', thSize: '大小', thTime: '修改时间', thAct: '操作',
    sortLabel: '排序', sortAsc: '升序', sortDesc: '降序', sortAria: '切换排序方向',
    pageSizeLabel: '每页显示', prevPage: '上一页', nextPage: '下一页', pageNav: '文件分页',
    kindDir: '目录', kindFile: '文件', actOpen: '进入', actZip: '打包', actGet: '下载', actDel: '删除',
    empty: '目录为空', emptyPut: '，可直接上传文件',
    zipLeaf: '本目录含子目录，按“仅叶子节点”策略不提供整体打包。',
    upBtn: '上传到此目录', upHint: '上传走 HTTP PUT，也可用 curl -T 上传',
    mkPh: '新建子目录名称', mkBtn: '新建目录',
    loginTitle: '登录', loginLead: '需要账号后才能访问共享目录',
    loginNoUsers: '尚未创建共享账号，当前以访客身份浏览。可在 NetDeck 调试服务 → WEB 服务 → 配置 → 共享账号 中添加账号后再登录。',
    loginUser: '用户名', loginPass: '密码', loginSession: '会话时长 {n} 分钟，超时后需重新登录', loginBack: '返回文件列表',
    errCreds: '用户名或密码不正确。', errWait: '失败次数过多，请 {n} 秒后再试。', loggedOut: '已退出登录。',
    backRoot: '返回共享根目录',
    m403: '403 访问被拒绝', m403d: '请求路径超出共享目录范围。',
    mSym: '403 不支持符号链接', mSymd: '共享目录内的软链接与联接点不会被访问。',
    m404: '404 未找到', m404d: '{p} 不在共享目录中。',
    mRead: '403 禁止访问', mReadd: '当前身份没有读取权限。',
    mZipOff: '403 目录下载已禁止', mZipOffd: '当前策略为“禁止所有目录打包”。',
    mZipLeaf: '403 仅叶子节点可打包', mZipLeafd: '{p} 仍包含子目录。',
    m507: '507 目录过大', m507d: '打包上限 {n} 个文件 / {size}。',
    mList: '403 目录浏览已关闭', mListd: '可在 WEB 服务设置里开启“允许目录浏览”。'
  },
  en: {
    brand: 'NetDeck File Share', shareTitle: 'File Share',
    login: 'Sign in', logout: 'Sign out', guest: 'Guest', perm: 'Access',
    rightGet: 'read', rightPut: 'write', rightDel: 'delete', rightNone: 'none',
    crumbRoot: 'Root', searchPh: 'Search this page…', searchAria: 'Search this page',
    hintAll: '{n} items', hintMatch: '{a} of {b} matched',
    thName: 'Name', thSize: 'Size', thTime: 'Modified', thAct: 'Actions',
    sortLabel: 'Sort', sortAsc: 'Ascending', sortDesc: 'Descending', sortAria: 'Toggle sort direction',
    pageSizeLabel: 'Per page', prevPage: 'Previous', nextPage: 'Next', pageNav: 'File pages',
    kindDir: 'DIR', kindFile: 'FILE', actOpen: 'Open', actZip: 'Zip', actGet: 'Get', actDel: 'Del',
    empty: 'This folder is empty', emptyPut: ' — upload files below',
    zipLeaf: 'This folder has subfolders, so whole-folder ZIP is disabled by the leaf-only policy.',
    upBtn: 'Upload here', upHint: 'Uploads use HTTP PUT; curl -T works too',
    mkPh: 'New subfolder name', mkBtn: 'New folder',
    loginTitle: 'Sign in', loginLead: 'An account is required to access this share',
    loginNoUsers: 'No share accounts exist yet, so you are browsing as a guest. Add accounts in NetDeck → WEB service → Configure → Share accounts, then sign in.',
    loginUser: 'Username', loginPass: 'Password', loginSession: 'Sessions last {n} minutes; sign in again after they expire', loginBack: 'Back to files',
    errCreds: 'Incorrect username or password.', errWait: 'Too many failed attempts. Try again in {n} seconds.', loggedOut: 'You have signed out.',
    backRoot: 'Back to share root',
    m403: '403 Access denied', m403d: 'The requested path is outside the shared folder.',
    mSym: '403 Symlinks not supported', mSymd: 'Symlinks and junctions inside the share are never served.',
    m404: '404 Not found', m404d: '{p} is not in the shared folder.',
    mRead: '403 Forbidden', mReadd: 'This identity has no read permission.',
    mZipOff: '403 Folder download disabled', mZipOffd: 'The policy is set to no folder ZIP.',
    mZipLeaf: '403 Leaf folders only', mZipLeafd: '{p} still contains subfolders.',
    m507: '507 Folder too large', m507d: 'ZIP limit is {n} files / {size}.',
    mList: '403 Listing disabled', mListd: 'Enable "Allow directory listing" in the WEB service settings.'
  }
};
function t(ctx, key, vars) {
  const dict = ctx.lang === 'en' ? STR.en : STR.zh;
  let text = dict[key] == null ? STR.zh[key] : dict[key];
  if (text == null) return key;
  if (vars) Object.keys(vars).forEach(k => { text = text.split('{' + k + '}').join(String(vars[k])); });
  return text;
}
/* 日志固定用中文口径，页面才跟随语言切换。 */
function rightsText(rights) {
  const list = [];
  if (rights.get) list.push('读取');
  if (rights.put) list.push('写入');
  if (rights.del) list.push('删除');
  return list.length ? list.join(' / ') : '无';
}
function rightsLabel(ctx, rights) {
  const list = [];
  if (rights.get) list.push(t(ctx, 'rightGet'));
  if (rights.put) list.push(t(ctx, 'rightPut'));
  if (rights.del) list.push(t(ctx, 'rightDel'));
  return list.length ? list.join(' / ') : t(ctx, 'rightNone');
}
function safeHref(value) {
  const text = String(value == null ? '' : value);
  return text.startsWith('/') && !text.startsWith('//') ? text : '/';
}
function pageShell(ctx, title, body, identity, here, noAuth) {
  const conf = ctx.config;
  const en = ctx.lang === 'en';
  const next = encodeURIComponent(here || '/');
  const tools = ['<a class="btn sm lang" href="/__lang?to=' + (en ? 'zh' : 'en') + '&next=' + next +
    '" hreflang="' + (en ? 'zh-CN' : 'en') + '">' + (en ? '中文' : 'EN') + '</a>'];
  if (!noAuth) {
    if (identity && !identity.guest) {
      tools.push('<span class="who"><span class="dot" aria-hidden="true"></span><strong>' + escapeHtml(identity.name) + '</strong>' +
        '<span class="perm">' + escapeHtml(t(ctx, 'perm') + ' ' + rightsLabel(ctx, identity.rights)) + '</span></span>');
      tools.push('<a class="btn sm" href="/__logout">' + escapeHtml(t(ctx, 'logout')) + '</a>');
    } else {
      if (identity) {
        tools.push('<span class="who"><span class="dot guest" aria-hidden="true"></span>' + escapeHtml(t(ctx, 'guest')) +
          '<span class="perm">' + escapeHtml(t(ctx, 'perm') + ' ' + rightsLabel(ctx, identity.rights)) + '</span></span>');
      }
      tools.push('<a class="btn sm go" href="/__login?next=' + next + '">' + escapeHtml(t(ctx, 'login')) + '</a>');
    }
  }
  const logo = escapeHtml(shareLogoUri(conf));
  return '<!DOCTYPE html><html lang="' + (en ? 'en' : 'zh-CN') + '"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<meta name="color-scheme" content="dark light">' +
    '<title>' + escapeHtml(title) + '</title>' +
    '<link rel="icon" href="' + logo + '">' +
    '<link rel="stylesheet" href="/__share.css?v=' + ASSET_TAG + '"></head><body><div class="wrap">' +
    '<div class="card"><div class="head"><div class="brand"><img class="mark" src="' + logo + '" alt="">' +
    '<div class="brand-text"><h1>' + escapeHtml(conf.title || t(ctx, 'brand')) + '</h1></div></div>' +
    '<div class="head-tools"><div class="tools">' + tools.join('') + '</div></div></div>' +
    (conf.notice ? '<div class="notice" role="status"><span class="notice-ic" aria-hidden="true">' + NOTICE_ICON + '</span>' +
      '<div class="notice-body">' + escapeHtml(conf.notice) + '</div></div>' : '') +
    body +
    '</div><div class="foot">NetDeck</div>' +
    '</div><script src="/__share.js?v=' + ASSET_TAG + '"></' + 'script></body></html>';
}
function crumbHtml(ctx, rel) {
  const segs = String(rel || '/').split('/').filter(Boolean);
  let acc = '';
  const parts = ['<a href="/">' + escapeHtml(t(ctx, 'crumbRoot')) + '</a>'];
  segs.forEach(seg => {
    acc += '/' + encodeURIComponent(seg);
    parts.push('<a href="' + acc + '/">' + escapeHtml(seg) + '</a>');
  });
  return '<div class="crumb">' + parts.join('<span class="sep">/</span>') + '</div>';
}
/* 类型图标：按扩展名归类着色，悬停 title 显示类型；目录用文件夹，文件按媒体/压缩包/文档等分色。 */
function kindOf(ctx, item) {
  if (item.dir) return t(ctx, 'kindDir');
  const ext = extOf(item.name).slice(1);
  return ext ? ext.toUpperCase() : t(ctx, 'kindFile');
}
const VIDEO_EXT = new Set(['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.wmv', '.flv']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma', '.opus']);
const ZIP_EXT = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.cab', '.deb', '.rpm', '.apk', '.jar']);
const DISK_EXT = new Set(['.iso', '.raw', '.img', '.qcow2', '.vmdk', '.vhd', '.vhdx', '.dmg']);
const EXE_EXT = new Set(['.exe', '.msi', '.dll', '.bat', '.cmd', '.com', '.so', '.bin']);
const CODE_EXT = new Set(['.js', '.ts', '.jsx', '.tsx', '.py', '.c', '.h', '.cpp', '.cs', '.java', '.sh', '.ps1', '.html', '.css', '.yml', '.yaml', '.json', '.xml', '.go', '.rs', '.rb', '.php', '.sql', '.ini', '.conf', '.toml']);
const DOC_EXT = new Set(['.txt', '.md', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.log', '.rtf', '.epub']);
function kindClass(item) {
  if (item.dir) return 'k-dir';
  const ext = extOf(item.name);
  if (IMAGE_EXT.has(ext) || ext === '.svg') return 'k-image';
  if (VIDEO_EXT.has(ext)) return 'k-video';
  if (AUDIO_EXT.has(ext)) return 'k-audio';
  if (ZIP_EXT.has(ext)) return 'k-zip';
  if (DISK_EXT.has(ext)) return 'k-disk';
  if (EXE_EXT.has(ext)) return 'k-exe';
  if (CODE_EXT.has(ext)) return 'k-code';
  if (DOC_EXT.has(ext)) return 'k-doc';
  return '';
}
function svgIcon(inner) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
}
const NOTICE_ICON = svgIcon('<path d="M4 10v4h3l6 4V6l-6 4H4z"/><path d="M16.5 9.2a4.3 4.3 0 0 1 0 5.6"/><path d="M19 6.8a7.6 7.6 0 0 1 0 10.4"/>');
const SEARCH_ICON = svgIcon('<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/>');
const KIND_ICONS = {
  'k-dir': svgIcon('<path fill="currentColor" fill-opacity=".16" d="M3 7.2A2.2 2.2 0 0 1 5.2 5h3.9l2 2.4h7.7A2.2 2.2 0 0 1 21 9.6v7.2a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 16.8z"/>'),
  'k-image': svgIcon('<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10" r="1.5"/><path d="M5 17l4.5-4.5 3 3L16 12l3 3"/>'),
  'k-video': svgIcon('<rect x="3" y="6" width="13" height="12" rx="2.5"/><path d="M16 10.5l5-3v9l-5-3"/>'),
  'k-audio': svgIcon('<path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/>'),
  'k-zip': svgIcon('<rect x="3" y="4" width="18" height="4.5" rx="1.2"/><path d="M5 8.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5"/><path d="M10 12.5h4"/>'),
  'k-doc': svgIcon('<path d="M7 3h7l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>'),
  'k-code': svgIcon('<path d="M9 8l-4 4 4 4"/><path d="M15 8l4 4-4 4"/>'),
  'k-exe': svgIcon('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 9l3 3-3 3"/><path d="M13 15h4"/>'),
  'k-disk': svgIcon('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'),
  '': svgIcon('<path d="M7 3h7l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v4h4"/>')
};
function kindIcon(item) {
  return KIND_ICONS[kindClass(item)] || KIND_ICONS[''];
}
const ACT_ICONS = {
  open: svgIcon('<path d="M5 12h13"/><path d="M13 6l6 6-6 6"/>'),
  zip: svgIcon('<rect x="3" y="4" width="18" height="4.5" rx="1.2"/><path d="M5 8.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5"/><path d="M10 12.5h4"/>'),
  get: svgIcon('<path d="M12 4v11"/><path d="M7.5 11 12 15.5 16.5 11"/><path d="M5 19.5h14"/>'),
  del: svgIcon('<path d="M4.5 6.5h15"/><path d="M9 6.5V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v1.5"/><path d="M6.5 6.5 7.5 19a2 2 0 0 0 2 1.8h5a2 2 0 0 0 2-1.8l1-12.5"/><path d="M10 10.5v6M14 10.5v6"/>')
};
function sortHead(ctx, key, label, extra) {
  return '<th class="' + extra + '" data-key="' + key + '"' + (key === 'name' ? ' aria-sort="ascending"' : '') + '>' +
    '<button type="button" class="sort" data-sort="' + key + '">' + escapeHtml(label) + '</button></th>';
}
function listingHtml(ctx, rel, entries, identity, zipState) {
  const rights = identity.rights;
  const base = dirHref(rel);
  const rows = entries.map(item => {
    const url = base + encodeURIComponent(item.name);
    const actions = [];
    if (item.dir) {
      actions.push('<a class="btn sm" href="' + url + '/">' + ACT_ICONS.open + escapeHtml(t(ctx, 'actOpen')) + '</a>');
      if (zipState === 'ok') actions.push('<a class="btn sm" href="' + url + '/?__zip=1">' + ACT_ICONS.zip + escapeHtml(t(ctx, 'actZip')) + '</a>');
      if (rights.del) actions.push('<button class="btn sm danger" data-del="' + escapeHtml(url + '/') + '" data-name="' + escapeHtml(item.name) + '">' + ACT_ICONS.del + escapeHtml(t(ctx, 'actDel')) + '</button>');
    } else {
      actions.push('<a class="btn sm go" href="' + url + '?dl=1">' + ACT_ICONS.get + escapeHtml(t(ctx, 'actGet')) + '</a>');
      if (rights.del) actions.push('<button class="btn sm danger" data-del="' + escapeHtml(url) + '" data-name="' + escapeHtml(item.name) + '">' + ACT_ICONS.del + escapeHtml(t(ctx, 'actDel')) + '</button>');
    }
    const thumb = !item.dir && ctx.config.thumbnails && IMAGE_EXT.has(extOf(item.name));
    return '<tr data-n="' + escapeHtml(String(item.name).toLowerCase()) + '" data-dir="' + (item.dir ? 1 : 0) +
      '" data-size="' + (item.dir ? 0 : item.size) + '" data-time="' + Math.round(item.mtime || 0) + '">' +
      '<td class="cell-name"><div class="name">' +
      (thumb
        ? '<img class="thumb" src="' + url + '" alt="" loading="lazy">'
        : '<span class="fi ' + kindClass(item) + '" title="' + escapeHtml(kindOf(ctx, item)) + '">' + kindIcon(item) + '</span>') +
      '<a class="fname" href="' + (item.dir ? url + '/' : url) + '" title="' + escapeHtml(item.name) + '">' + escapeHtml(item.name + (item.dir ? '/' : '')) + '</a></div></td>' +
      '<td class="num">' + (item.dir ? '—' : escapeHtml(bytes(item.size))) + '</td>' +
      '<td class="time hide-s" title="' + escapeHtml(stampText(item.mtime)) + '">' + escapeHtml(clockText(item.mtime)) + '</td>' +
      '<td class="act">' + actions.join('') + '</td></tr>';
  }).join('');
  /* 搜索与排序只在多于一条时出现：单条目录里过滤和排序都没有意义。 */
  const many = entries.length > 1;
  const sortControls = many
    ? '<div class="sort-controls only-s"><label class="sort-label" for="sort-key">' + escapeHtml(t(ctx, 'sortLabel')) + '</label>' +
      '<select id="sort-key"><option value="name">' + escapeHtml(t(ctx, 'thName')) + '</option>' +
      '<option value="size">' + escapeHtml(t(ctx, 'thSize')) + '</option>' +
      '<option value="time">' + escapeHtml(t(ctx, 'thTime')) + '</option></select>' +
      '<button type="button" class="btn sm" id="sort-dir" data-dir="asc" aria-label="' + escapeHtml(t(ctx, 'sortAria')) + '">' + escapeHtml(t(ctx, 'sortAsc')) + '</button></div>'
    : '';
  const search = many
    ? '<div class="bar file-tools"><label class="search-field"><span class="search-ic" aria-hidden="true">' + SEARCH_ICON + '</span>' +
      '<input class="q" id="q" type="search" placeholder="' + escapeHtml(t(ctx, 'searchPh')) + '" aria-label="' + escapeHtml(t(ctx, 'searchAria')) + '"></label>' +
      sortControls + '<span class="hint" id="q-hint"></span></div>'
    : '';
  const bar = rights.put
    ? '<div class="bar"><input type="file" id="up-file"><button class="go" id="up-go">' + escapeHtml(t(ctx, 'upBtn')) + '</button>' +
      '<span class="prog" id="up-bar"><i></i></span><span class="hint" id="up-stat">' + escapeHtml(t(ctx, 'upHint')) + '</span></div>' +
      '<div class="bar"><input type="text" id="mk-name" placeholder="' + escapeHtml(t(ctx, 'mkPh')) + '"><button class="go" id="mk-go">' + escapeHtml(t(ctx, 'mkBtn')) + '</button>' +
      '<span class="hint" id="mk-stat"></span></div>'
    : '';
  const note = zipState === 'leaf'
    ? '<div class="bar"><span class="hint left">' + escapeHtml(t(ctx, 'zipLeaf')) + '</span></div>'
    : '';
  const pager = many
    ? '<nav class="pager" id="share-pager" aria-label="' + escapeHtml(t(ctx, 'pageNav')) + '" hidden>' +
      '<label for="share-page-size">' + escapeHtml(t(ctx, 'pageSizeLabel')) +
      '<select id="share-page-size"><option value="10">10</option><option value="20" selected>20</option>' +
      '<option value="50">50</option><option value="100">100</option><option value="200">200</option></select></label>' +
      '<span class="spacer"></span><span class="page-info" id="share-page-info" aria-live="polite"></span>' +
      '<span class="page-nav"><button type="button" class="btn sm" id="share-prev">' + escapeHtml(t(ctx, 'prevPage')) + '</button>' +
      '<button type="button" class="btn sm" id="share-next">' + escapeHtml(t(ctx, 'nextPage')) + '</button></span></nav>'
    : '';
  const head = '<thead><tr>' + sortHead(ctx, 'name', t(ctx, 'thName'), '') +
    sortHead(ctx, 'size', t(ctx, 'thSize'), 'num col-size') +
    sortHead(ctx, 'time', t(ctx, 'thTime'), 'hide-s col-time') +
    '<th class="act">' + escapeHtml(t(ctx, 'thAct')) + '</th></tr></thead>';
  return pageShell(ctx, (ctx.config.title || t(ctx, 'shareTitle')) + ' · ' + rel,
    crumbHtml(ctx, rel) + search + bar + note +
    '<div class="table"><table id="files">' + head + '<tbody>' +
    (rows || '<tr><td colspan="4" class="empty">' + escapeHtml(t(ctx, 'empty') + (rights.put ? t(ctx, 'emptyPut') : '')) + '</td></tr>') +
    '</tbody></table></div>' + pager, identity, rel, false);
}
function loginHtml(ctx, next, error) {
  const hasUsers = Array.isArray(ctx.config.users) && ctx.config.users.length > 0;
  const back = escapeHtml(safeHref(next));
  const body = hasUsers
    ? '<form class="form" method="post" action="/__login">' +
      '<div class="form-title">' + escapeHtml(t(ctx, 'loginTitle')) + '</div>' +
      '<div class="hint left">' + escapeHtml(t(ctx, 'loginLead')) + '</div>' +
      '<input type="hidden" name="next" value="' + escapeHtml(next || '/') + '">' +
      '<label>' + escapeHtml(t(ctx, 'loginUser')) + '<input type="text" name="user" autocomplete="username" autofocus></label>' +
      '<label>' + escapeHtml(t(ctx, 'loginPass')) + '<input type="password" name="password" autocomplete="current-password"></label>' +
      (error ? '<div class="err">' + escapeHtml(error) + '</div>' : '') +
      '<button class="go" type="submit">' + escapeHtml(t(ctx, 'loginTitle')) + '</button>' +
      '<span class="hint left">' + escapeHtml(t(ctx, 'loginSession', { n: ctx.config.sessionMinutes })) + '</span>' +
      '<a class="back" href="' + back + '">' + escapeHtml(t(ctx, 'loginBack')) + '</a>' +
      '</form>'
    : '<div class="form"><div class="form-title">' + escapeHtml(t(ctx, 'loginTitle')) + '</div>' +
      '<div class="hint left">' + escapeHtml(t(ctx, 'loginNoUsers')) + '</div>' +
      (error ? '<div class="err">' + escapeHtml(error) + '</div>' : '') +
      '<a class="back" href="' + back + '">' + escapeHtml(t(ctx, 'loginBack')) + '</a></div>';
  return pageShell(ctx, t(ctx, 'loginTitle') + ' · ' + (ctx.config.title || t(ctx, 'shareTitle')),
    crumbHtml(ctx, '/') + body, null, '/__login?next=' + encodeURIComponent(safeHref(next)), true);
}
function messageHtml(ctx, title, detail, identity) {
  return pageShell(ctx, title,
    crumbHtml(ctx, '/') +
    '<div class="bar"><span class="hint left">' + escapeHtml(title) + (detail ? ' · ' + escapeHtml(detail) : '') + '</span></div>' +
    '<div class="bar"><a class="back" href="/">' + escapeHtml(t(ctx, 'backRoot')) + '</a></div>', identity, '/');
}

/* ------------------------------------------------------------------- 服务 */

function createHttpShare(options) {
  const config = options.config || {};
  const runtime = options.runtime || { conns: 0, rxBytes: 0, txBytes: 0, sent: 0, uploads: 0, deletes: 0, denied: 0 };
  const log = typeof options.log === 'function' ? options.log : () => { };
  const root = path.resolve(String(config.root || ''));
  const trashRoot = path.join(String(options.dataDir || root), 'service-data', 'web', '.trash');
  const scheme = config.tls ? 'https' : 'http';
  const sessions = new Map();
  const failures = new Map();
  const ctx = { config, root, scheme };
  /* 语言只读 cookie，每个请求各自生成视图对象：并发请求不会互相改 ctx.lang。 */
  function viewOf(req) {
    const hit = String(req.headers.cookie || '').split(/;\s*/).find(item => item.indexOf(LANG_COOKIE + '=') === 0);
    const lang = hit && hit.slice(LANG_COOKIE.length + 1) === 'en' ? 'en' : 'zh';
    return Object.assign({}, ctx, { lang });
  }
  ensureDir(root);

  const sweeper = setInterval(() => {
    const now = Date.now();
    sessions.forEach((value, key) => { if (value.expires <= now) sessions.delete(key); });
    failures.forEach((value, key) => {
      /* 未封禁项 until=0，按 until<=now 会每轮被清零，限流退化成约每分钟 8 次。
         封禁项等到期删，未封禁项等失败窗口过期删。 */
      const expired = value.until > 0 ? value.until <= now : now - value.first > LOGIN_WINDOW_MS;
      if (expired) failures.delete(key);
    });
  }, 60000);
  if (sweeper.unref) sweeper.unref();
  /* 目录打包单飞：异步压缩期间每个请求仍持有最多 512MB 条目内存，
     并发打包会叠加占内存，这里同一时刻只允许一个打包任务。 */
  let zipBusy = false;

  const peerOf = req => String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const sessionMs = () => Math.max(1, Number(config.sessionMinutes) || 30) * 60 * 1000;

  /* sanitize 传下来的 filterRules 是原始文本，必须先编译成规则再比对，
     否则每个请求都会在 aclHit 里抛错变成 500。文本没变就复用编译结果。 */
  let aclCache = { raw: null, rules: [] };
  function aclRules() {
    const raw = String(config.filterRules || '');
    if (aclCache.raw !== raw) aclCache = { raw, rules: parseAclRules(raw).rules };
    return aclCache.rules;
  }

  function baseHeaders(extra) {
    return Object.assign({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'self'; base-uri 'none'"
    }, extra || {});
  }
  function send(res, status, type, body, extra) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? '' : body), 'utf8');
    res.writeHead(status, baseHeaders(Object.assign({ 'Content-Type': type, 'Content-Length': buf.length }, extra || {})));
    res.end(buf);
    runtime.txBytes += buf.length;
  }
  function redirect(res, location, extra) {
    res.writeHead(302, baseHeaders(Object.assign({ Location: location, 'Content-Length': '0' }, extra || {})));
    res.end();
  }
  // 每一次拒绝只从这里出口，保证界面「拦截」计数与访问日志说的是同一件事。
  function refusal(peer, detail) {
    runtime.denied++;
    log('warn', detail + ' · ' + peer);
  }
  function readBody(req, limit) {
    return new Promise(resolve => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(Buffer.concat(chunks).toString('utf8')); };
      req.on('data', chunk => {
        size += chunk.length;
        if (size > limit) { try { req.destroy(); } catch { } finish(); return; }
        chunks.push(chunk);
      });
      req.on('end', finish);
      req.on('error', finish);
    });
  }
  function drain(req) {
    return new Promise(resolve => {
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 64 * 1024) { try { req.destroy(); } catch { } resolve(size); }
      });
      req.on('end', () => resolve(size));
      req.on('error', () => resolve(size));
    });
  }

  /* ------------------------------------------------------------ 身份会话 */

  function accountOf(name) {
    const key = String(name == null ? '' : name).trim().toLowerCase();
    if (!key) return null;
    const list = Array.isArray(config.users) ? config.users : [];
    return list.find(u => String(u.name || '').trim().toLowerCase() === key) || null;
  }
  function passwordMatch(input, expected) {
    const a = crypto.createHash('sha256').update(String(input == null ? '' : input), 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(expected == null ? '' : expected), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  }
  function effectiveRights(rights) {
    const r = rights || {};
    return {
      get: r.get !== false,
      put: r.put === true && config.allowWrite !== false,
      del: r.del === true && config.allowDelete === true
    };
  }
  function guestIdentity() {
    return { name: '访客', label: 'guest', guest: true, rights: effectiveRights(config.guestRights) };
  }
  function identityOf(user) {
    return { name: String(user.name || ''), label: String(user.name || '').trim().toLowerCase(), guest: false, rights: effectiveRights(user.rights) };
  }
  function cookieOf(req) {
    const header = String(req.headers.cookie || '');
    const hit = header.split(/;\s*/).find(item => item.indexOf(COOKIE + '=') === 0);
    return hit ? hit.slice(COOKIE.length + 1) : '';
  }
  function sessionIdentity(req) {
    const token = cookieOf(req);
    if (!token) return null;
    const hit = sessions.get(token);
    if (!hit) return null;
    if (hit.expires <= Date.now()) { sessions.delete(hit.token); return null; }
    hit.expires = Date.now() + sessionMs();
    return hit.identity;
  }
  function sessionCookie(identity) {
    const token = crypto.randomBytes(24).toString('base64url');
    sessions.set(token, { token, identity, expires: Date.now() + sessionMs() });
    return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
      Math.floor(sessionMs() / 1000) + (scheme === 'https' ? '; Secure' : '');
  }
  function clearCookie() {
    return COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
  }
  /* 先查是否已被封禁，再决定是否计数：成功登录不能算进失败窗口。 */
  function blockedNow(peer) {
    const hit = failures.get(peer);
    if (!hit) return 0;
    if (hit.until > Date.now()) return Math.ceil((hit.until - Date.now()) / 1000);
    if (Date.now() - hit.first > LOGIN_WINDOW_MS) failures.delete(peer);
    return 0;
  }
  function recordFailure(peer) {
    const now = Date.now();
    const hit = failures.get(peer) || { count: 0, first: now, until: 0 };
    if (now - hit.first > LOGIN_WINDOW_MS) { hit.first = now; hit.count = 0; }
    hit.count++;
    if (hit.count > LOGIN_MAX_FAILS) hit.until = now + LOGIN_BLOCK_MS;
    failures.set(peer, hit);
  }

  /* Basic 的 realm 只能写 latin1，中文标题直接拼进去会让 Node 抛
     “Invalid character in header content”，所以先剥成 ASCII。 */
  function authChallenge() {
    const realm = String(config.title || 'NetDeck')
      .replace(/[^\x20-\x7e]/g, '')
      .replace(/["\\]/g, ' ')
      .trim()
      .slice(0, 64);
    return 'Basic realm="' + (realm || 'NetDeck') + '"';
  }

  /* Basic 与 Cookie 会话都支持：浏览器走登录页，curl / 脚本走 -u。
     Basic 的失败同样计入限流窗口，否则脚本可以绕过登录页无限重试。 */
  function authorized(req, res) {
    const header = String(req.headers.authorization || '');
    if (/^Basic /i.test(header)) {
      const peer = peerOf(req);
      const wait = blockedNow(peer);
      const challenge = authChallenge();
      if (wait) {
        res.setHeader('WWW-Authenticate', challenge);
        res.setHeader('Retry-After', String(wait));
        return 'deny';
      }
      let text = '';
      try { text = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8'); } catch { text = ''; }
      const split = text.indexOf(':');
      const name = split < 0 ? text : text.slice(0, split);
      const pass = split < 0 ? '' : text.slice(split + 1);
      if (!name) {
        if (config.allowGuest) return guestIdentity();
        res.setHeader('WWW-Authenticate', challenge);
        return 'deny';
      }
      const user = accountOf(name);
      /* 存储口令为空的账号不允许登录（与 FTP 一致）：否则空密码即可通过。 */
      if (user && String(user.password || '') && passwordMatch(pass, user.password)) {
        failures.delete(peer);
        return identityOf(user);
      }
      recordFailure(peer);
      log('warn', 'Basic 认证失败 ' + peer + ' · 账号 ' + (name || '（空）'));
      res.setHeader('WWW-Authenticate', challenge);
      return 'deny';
    }
    const session = sessionIdentity(req);
    if (session) return session;
    if (config.allowGuest) return guestIdentity();
    return 'anonymous';
  }

  /* --------------------------------------------------------------- 内容 */

  function listEntries(full) {
    let list = [];
    try { list = fs.readdirSync(full, { withFileTypes: true }); } catch { return []; }
    const out = [];
    list.forEach(item => {
      if (item.isSymbolicLink()) return;
      const abs = path.join(full, item.name);
      let size = 0;
      let mtime = Date.now();
      try {
        const stat = fs.lstatSync(abs);
        size = stat.size;
        mtime = stat.mtimeMs;
      } catch { }
      out.push({ name: item.name, dir: item.isDirectory(), size, mtime });
    });
    return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh-CN') : a.dir ? -1 : 1));
  }
  function disposition(full, inline) {
    const base = path.basename(full);
    const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return (inline ? 'inline' : 'attachment') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(base);
  }
  function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match) return null;
    let start = match[1] === '' ? null : Number(match[1]);
    let end = match[2] === '' ? null : Number(match[2]);
    if (start === null && end === null) return null;
    if (start === null) { start = Math.max(0, size - end); end = size - 1; }
    else if (end === null || end >= size) end = size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true };
    return { start, end };
  }
  function serveFile(req, res, full, rel, stat) {
    const inline = !(req.query && req.query.dl === '1') && !DOWNLOAD_EXT.has(extOf(full));
    const headers = {
      'Content-Type': mimeOf(full),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Disposition': disposition(full, inline)
    };
    const range = inline ? parseRange(req.headers.range, stat.size) : null;
    if (range && range.invalid) {
      res.writeHead(416, baseHeaders({ 'Content-Range': 'bytes */' + stat.size, 'Content-Length': '0' }));
      res.end();
      return;
    }
    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, baseHeaders(Object.assign({}, headers, {
        'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + stat.size,
        'Content-Length': String(length)
      })));
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(full, { start: range.start, end: range.end });
      stream.on('error', () => { try { res.destroy(); } catch { } });
      stream.on('data', chunk => { runtime.txBytes += chunk.length; });
      stream.pipe(res);
      return;
    }
    res.writeHead(200, baseHeaders(Object.assign({ 'Content-Length': String(stat.size) }, headers)));
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(full);
    stream.on('error', err => {
      log('err', '读取失败 ' + rel + ' · ' + err.message);
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', '500 读取失败');
      else { try { res.destroy(); } catch { } }
    });
    stream.on('data', chunk => { runtime.txBytes += chunk.length; });
    stream.pipe(res);
  }
  function propfindXml(full, rel, depth) {
    const stat = fs.statSync(full);
    const one = (href, name, isDir, size, mtime) => '<D:response><D:href>' + escapeXml(href) + '</D:href>' +
      '<D:propstat><D:prop>' +
      '<D:displayname>' + escapeXml(name) + '</D:displayname>' +
      (isDir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>') +
      (isDir ? '' : '<D:getcontentlength>' + size + '</D:getcontentlength>') +
      '<D:getcontenttype>' + escapeXml(isDir ? 'http/unix-directory' : mimeOf(name)) + '</D:getcontenttype>' +
      '<D:getlastmodified>' + escapeXml(new Date(mtime).toUTCString()) + '</D:getlastmodified>' +
      '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
    const selfHref = rel === '/' ? '/' : '/' + hrefOf(rel);
    const rows = [one(selfHref, rel === '/' ? '共享根目录' : path.basename(full), stat.isDirectory(), stat.size, stat.mtimeMs)];
    if (String(depth || '1') !== '0' && stat.isDirectory()) {
      listEntries(full).forEach(item => {
        const child = (rel === '/' ? '' : rel) + '/' + item.name;
        rows.push(one('/' + hrefOf(child), item.name, item.dir, item.size, item.mtime));
      });
    }
    return '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">' + rows.join('') + '</D:multistatus>';
  }

  /* --------------------------------------------------------------- 写入 */

  function moveToTrash(full) {
    const stat = fs.lstatSync(full);
    const rel = path.relative(root, full).replace(/[\\/]+/g, '__');
    const day = stampText(stat.mtimeMs).slice(0, 10).replace(/-/g, '');
    const dir = path.join(trashRoot, day);
    ensureDir(dir);
    let dest = path.join(dir, rel);
    let guard = 0;
    while (fs.existsSync(dest) && guard++ < 200) dest = path.join(dir, rel + '.' + guard);
    try {
      fs.renameSync(full, dest);
    } catch (err) {
      /* 共享目录与回收站可能不同盘（root 在 D:、dataDir 在 C:），rename 跨盘
         抛 EXDEV：回退复制+删除，否则默认 trash 模式删除必 500。 */
      if (err && err.code === 'EXDEV') {
        fs.cpSync(full, dest, { recursive: true });
        fs.rmSync(full, { recursive: true, force: true });
      } else throw err;
    }
    return dest;
  }
  async function handleWrite(req, res, method, target, identity, peer) {
    const rights = identity.rights;
    if (method === 'PUT') {
      if (!rights.put) {
        await drain(req);
        refusal(peer, '无写入权限 PUT ' + target.rel + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 当前身份没有写入权限');
        return;
      }
      if (target.rel === '/' || /\/$/.test(String(req.url || '').split('?')[0])) {
        await drain(req);
        send(res, 400, 'text/plain; charset=utf-8', '400 上传必须指定文件名');
        return;
      }
      if (fs.existsSync(target.full) && fs.statSync(target.full).isDirectory()) {
        await drain(req);
        send(res, 409, 'text/plain; charset=utf-8', '409 目标是目录');
        return;
      }
      ensureDir(path.dirname(target.full));
      const tmp = target.full + '.ndpart-' + crypto.randomBytes(4).toString('hex');
      const stream = fs.createWriteStream(tmp);
      let size = 0;
      let tooBig = false;
      try {
        await new Promise((resolve, reject) => {
          req.on('data', chunk => {
            size += chunk.length;
            runtime.rxBytes += chunk.length;
            if (size > UPLOAD_MAX) {
              tooBig = true;
              try { req.destroy(); } catch { }
              reject(new Error('上传超过 ' + bytes(UPLOAD_MAX) + ' 限制'));
            }
          });
          req.on('aborted', () => reject(new Error('客户端中断上传')));
          req.on('error', reject);
          stream.on('error', reject);
          stream.on('finish', resolve);
          req.pipe(stream);
        });
      } catch (err) {
        try { stream.destroy(); } catch { }
        try { fs.unlinkSync(tmp); } catch { }
        if (!res.destroyed) send(res, tooBig ? 413 : 500, 'text/plain; charset=utf-8', (tooBig ? 413 : 500) + ' ' + err.message);
        log('warn', 'PUT ' + target.rel + ' · ' + err.message + ' · ' + peer);
        return;
      }
      try { fs.renameSync(tmp, target.full); } catch (err) {
        try { fs.unlinkSync(tmp); } catch { }
        send(res, 500, 'text/plain; charset=utf-8', '500 ' + err.message);
        return;
      }
      runtime.uploads++;
      log('ok', 'PUT ' + target.rel + ' · 上传 ' + bytes(size) + ' · ' + peer + ' · ' + identity.name);
      send(res, 201, 'application/json; charset=utf-8', JSON.stringify({ ok: true, path: target.rel, bytes: size }));
      return;
    }
    if (method === 'MKCOL') {
      if (!rights.put) {
        await drain(req);
        refusal(peer, '无写入权限 MKCOL ' + target.rel + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 当前身份没有写入权限');
        return;
      }
      if (target.rel === '/' || fs.existsSync(target.full)) { await drain(req); send(res, 405, 'text/plain; charset=utf-8', '405 目录已存在'); return; }
      try { fs.mkdirSync(target.full); } catch (err) { await drain(req); send(res, 500, 'text/plain; charset=utf-8', '500 ' + err.message); return; }
      await drain(req);
      log('ok', 'MKCOL ' + target.rel + ' · ' + peer + ' · ' + identity.name);
      send(res, 201, 'text/plain; charset=utf-8', '201 Created');
      return;
    }
    if (method === 'DELETE') {
      if (!rights.del) {
        await drain(req);
        refusal(peer, '无删除权限 DELETE ' + target.rel + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 当前身份没有删除权限');
        return;
      }
      if (target.rel === '/' || !fs.existsSync(target.full)) { await drain(req); send(res, 404, 'text/plain; charset=utf-8', '404 不存在'); return; }
      try {
        if (config.deleteMode === 'hard') fs.rmSync(target.full, { recursive: true, force: true });
        else moveToTrash(target.full);
      } catch (err) {
        await drain(req);
        send(res, 500, 'text/plain; charset=utf-8', '500 ' + err.message);
        return;
      }
      await drain(req);
      runtime.deletes++;
      log('warn', 'DELETE ' + target.rel + ' · ' + (config.deleteMode === 'hard' ? '彻底删除' : '移入回收目录') + ' · ' + peer + ' · ' + identity.name);
      send(res, 204, 'text/plain; charset=utf-8', '');
      return;
    }
    if (method === 'MOVE') {
      await drain(req);
      if (!rights.put || !rights.del) {
        refusal(peer, '重命名权限不足 MOVE ' + target.rel + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 重命名需要写入与删除权限');
        return;
      }
      let dest = String(req.headers.destination || '');
      if (!dest) { send(res, 400, 'text/plain; charset=utf-8', '400 缺少 Destination'); return; }
      try { dest = decodeURIComponent(dest); } catch { }
      if (/^https?:\/\//i.test(dest)) { try { dest = new URL(dest).pathname; } catch { dest = '/'; } }
      let to = null;
      try { to = resolveTarget(root, dest); } catch {
        refusal(peer, 'MOVE 目标越界 ' + dest + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 目标路径超出共享目录');
        return;
      }
      if (containsSymlink(root, to.full)) {
        refusal(peer, 'MOVE 目标含符号链接 ' + to.rel + ' · ' + identity.name);
        send(res, 403, 'text/plain; charset=utf-8', '403 目标路径含符号链接');
        return;
      }
      if (!fs.existsSync(target.full)) { send(res, 404, 'text/plain; charset=utf-8', '404 源不存在'); return; }
      if (fs.existsSync(to.full)) { send(res, 409, 'text/plain; charset=utf-8', '409 目标已存在'); return; }
      ensureDir(path.dirname(to.full));
      try { fs.renameSync(target.full, to.full); } catch (err) { send(res, 500, 'text/plain; charset=utf-8', '500 ' + err.message); return; }
      log('ok', 'MOVE ' + target.rel + ' → ' + to.rel + ' · ' + peer + ' · ' + identity.name);
      send(res, 201, 'text/plain; charset=utf-8', '201 Moved');
      return;
    }
    await drain(req);
    send(res, 405, 'text/plain; charset=utf-8', '405 Method Not Allowed', { Allow: 'GET, HEAD, PUT, DELETE, MKCOL, MOVE, OPTIONS, PROPFIND' });
  }

  /* --------------------------------------------------------------- 路由 */

  async function handleLogin(req, res, nextParam, peer) {
    const view = viewOf(req);
    if (req.method === 'GET') { send(res, 200, 'text/html; charset=utf-8', loginHtml(view, nextParam, '')); return; }
    if (req.method !== 'POST') { await drain(req); send(res, 405, 'text/plain; charset=utf-8', '405'); return; }
    const wait = blockedNow(peer);
    if (wait) {
      runtime.denied++;
      log('warn', '登录失败次数过多，暂时拒绝 ' + peer + '（' + wait + ' 秒）');
      send(res, 429, 'text/html; charset=utf-8', loginHtml(view, nextParam, t(view, 'errWait', { n: wait })));
      return;
    }
    const form = new URLSearchParams(String(await readBody(req, 16 * 1024) || ''));
    const name = String(form.get('user') || '').trim();
    const pass = String(form.get('password') || '');
    const target = safeNext(form.get('next') || nextParam);
    const user = accountOf(name);
    if (!user || !String(user.password || '') || !passwordMatch(pass, user.password)) {
      recordFailure(peer);
      runtime.denied++;
      log('warn', '登录失败 ' + peer + ' · 账号 ' + (name || '（空）'));
      send(res, 401, 'text/html; charset=utf-8', loginHtml(view, target, t(view, 'errCreds')));
      return;
    }
    failures.delete(peer);
    const identity = identityOf(user);
    log('ok', '登录成功 ' + peer + ' · ' + identity.name + ' · ' + rightsText(identity.rights));
    redirect(res, target, { 'Set-Cookie': sessionCookie(identity) });
  }
  function safeNext(value) {
    const text = String(value || '/');
    if (!text.startsWith('/') || text.startsWith('//')) return '/';
    const clean = text.replace(/[\x00-\x1f\x7f"\\]/g, '').slice(0, 512);
    // Location 头只能写 latin1，中文目录名要先按 RFC 3986 百分号编码
    try { return encodeURI(clean); } catch { return '/'; }
  }

  async function route(req, res) {
    const peer = peerOf(req);
    let pathname = '/';
    let query = new URLSearchParams();
    try {
      const url = new URL(req.url, scheme + '://share.local');
      pathname = decodeURIComponent(url.pathname);
      query = url.searchParams;
    } catch {
      try { pathname = decodeURIComponent(String(req.url || '/').split('?')[0]); } catch { pathname = '/'; }
      query = new URLSearchParams(String(req.url || '').split('?')[1] || '');
    }
    req.query = query;
    const view = viewOf(req);

    if (config.filterMode === 'black' || config.filterMode === 'white') {
      const hit = aclHit(aclRules(), peer);
      const denied = config.filterMode === 'black' ? hit : !hit;
      if (denied) {
        refusal(peer, '地址过滤拒绝 ' + req.method + ' ' + pathname + ' · ' + (config.filterMode === 'black' ? '黑名单' : '白名单'));
        send(res, 403, 'text/plain; charset=utf-8', '403 本机地址不在允许范围内');
        return;
      }
    }

    if (pathname === '/__share.css') { send(res, 200, 'text/css; charset=utf-8', SHARE_CSS, { 'Cache-Control': 'public, max-age=3600' }); return; }
    if (pathname === '/__share.js') { send(res, 200, 'application/javascript; charset=utf-8', SHARE_JS, { 'Cache-Control': 'public, max-age=3600' }); return; }
    if (pathname === '/__lang') {
      const to = query.get('to') === 'en' ? 'en' : 'zh';
      redirect(res, safeNext(query.get('next') || '/'), {
        'Set-Cookie': LANG_COOKIE + '=' + to + '; Path=/; SameSite=Lax; Max-Age=31536000'
      });
      return;
    }
    if (pathname === '/__login') { await handleLogin(req, res, query.get('next') || '/', peer); return; }
    if (pathname === '/__logout') {
      const token = cookieOf(req);
      if (token) sessions.delete(token);
      res.setHeader('Set-Cookie', clearCookie());
      send(res, 200, 'text/html; charset=utf-8', loginHtml(view, '/', t(view, 'loggedOut')));
      return;
    }

    const identity = authorized(req, res);
    if (identity === 'deny') {
      runtime.denied++;
      send(res, 401, 'text/plain; charset=utf-8', '401 用户名或密码不正确');
      return;
    }
    if (identity === 'anonymous') {
      if (req.method === 'GET' || req.method === 'HEAD') { redirect(res, '/__login?next=' + encodeURIComponent(pathname)); return; }
      refusal(peer, '未登录的写请求 ' + req.method + ' ' + pathname);
      res.setHeader('WWW-Authenticate', authChallenge());
      send(res, 401, 'text/plain; charset=utf-8', '401 需要登录（支持 Basic 认证）');
      return;
    }

    let target = null;
    try { target = resolveTarget(root, pathname); } catch {
      refusal(peer, '路径越界 ' + req.method + ' ' + pathname + ' · ' + identity.name);
      send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'm403'), t(view, 'm403d'), identity));
      return;
    }
    if (containsSymlink(root, target.full)) {
      refusal(peer, '拒绝符号链接 ' + target.rel + ' · ' + identity.name);
      send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'mSym'), t(view, 'mSymd'), identity));
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      await drain(req);
      send(res, 200, 'text/plain; charset=utf-8', '', {
        Allow: 'GET, HEAD, PUT, DELETE, MKCOL, MOVE, OPTIONS, PROPFIND',
        DAV: '1',
        'MS-Author-Via': 'DAV'
      });
      return;
    }
    if (method === 'PROPFIND') {
      await drain(req);
      if (!identity.rights.get) { refusal(peer, 'PROPFIND 无读取权限 ' + target.rel + ' · ' + identity.name); send(res, 403, 'text/plain; charset=utf-8', '403 当前身份没有读取权限'); return; }
      if (!fs.existsSync(target.full)) { send(res, 404, 'text/plain; charset=utf-8', '404 不存在'); return; }
      send(res, 207, 'application/xml; charset=utf-8', propfindXml(target.full, target.rel, req.headers.depth || '1'));
      return;
    }
    if (method === 'LOCK' || method === 'UNLOCK' || method === 'PROPPATCH') {
      await drain(req);
      send(res, 501, 'text/plain; charset=utf-8', '501 只实现只读 WebDAV 子集（OPTIONS / PROPFIND）');
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      await handleWrite(req, res, method, target, identity, peer);
      return;
    }

    if (!fs.existsSync(target.full)) {
      send(res, 404, 'text/html; charset=utf-8', messageHtml(view, t(view, 'm404'), t(view, 'm404d', { p: pathname }), identity));
      return;
    }
    let stat = null;
    try { stat = fs.lstatSync(target.full); } catch (err) {
      send(res, 500, 'text/plain; charset=utf-8', '500 ' + err.message);
      return;
    }
    if (!identity.rights.get) {
      refusal(peer, '无读取权限 ' + req.method + ' ' + target.rel + ' · ' + identity.name);
      send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'mRead'), t(view, 'mReadd'), identity));
      return;
    }

    if (stat.isDirectory()) {
      if (query.get('__zip') === '1') {
        if (config.dirDownload === 'none') {
          refusal(peer, '目录打包被策略拒绝 ' + target.rel + ' · ' + identity.name);
          send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'mZipOff'), t(view, 'mZipOffd'), identity));
          return;
        }
        if (config.dirDownload === 'leaf' && hasSubDirectory(target.full)) {
          refusal(peer, '目录含子项不可打包 ' + target.rel + ' · ' + identity.name);
          send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'mZipLeaf'), t(view, 'mZipLeafd', { p: target.rel }), identity));
          return;
        }
        if (zipBusy) {
          send(res, 503, 'text/html; charset=utf-8', messageHtml(view, '打包繁忙', '已有目录正在打包，请稍后再试。', identity));
          return;
        }
        zipBusy = true;
        let info;
        let zip;
        try {
          info = collectZip(root, target.full);
          if (info.tooBig) {
            send(res, 507, 'text/html; charset=utf-8', messageHtml(view, t(view, 'm507'),
              t(view, 'm507d', { n: ZIP_MAX_ENTRIES, size: bytes(ZIP_MAX_BYTES) }), identity));
            return;
          }
          if (!info.entries.length) { send(res, 404, 'text/plain; charset=utf-8', '404 目录为空'); return; }
          zip = await buildZipAsync(info.entries);
        } finally { zipBusy = false; }
        const name = (target.rel === '/' ? 'share' : path.basename(target.full)) + '.zip';
        runtime.sent++;
        log('ok', 'GET ' + target.rel + ' · 打包 ' + info.entries.length + ' 个文件 ' + bytes(zip.length) + ' · ' + peer + ' · ' + identity.name);
        send(res, 200, 'application/zip', zip, {
          'Content-Disposition': 'attachment; filename="' + name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') + '"',
          'X-Entry-Count': String(info.entries.length)
        });
        return;
      }
      if (!config.listing) {
        send(res, 403, 'text/html; charset=utf-8', messageHtml(view, t(view, 'mList'), t(view, 'mListd'), identity));
        return;
      }
      const entries = listEntries(target.full);
      const zipState = config.dirDownload === 'none' ? 'off'
        : (config.dirDownload === 'leaf' && hasSubDirectory(target.full) ? 'leaf' : 'ok');
      runtime.sent++;
      log('info', 'GET ' + target.rel + ' · ' + entries.length + ' 项 · ' + peer + ' · ' + identity.name);
      send(res, 200, 'text/html; charset=utf-8', listingHtml(view, target.rel, entries, identity, zipState));
      return;
    }

    runtime.sent++;
    log('info', 'GET ' + target.rel + ' · ' + bytes(stat.size) + ' · ' + peer + ' · ' + identity.name);
    serveFile(req, res, target.full, target.rel, stat);
  }

  const handler = (req, res) => {
    runtime.conns++;
    res.on('close', () => { runtime.conns = Math.max(0, runtime.conns - 1); });
    route(req, res).catch(err => {
      log('err', '请求处理异常 ' + (req.url || '') + ' · ' + (err && err.message ? err.message : String(err)));
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', '500 内部错误');
      else { try { res.destroy(); } catch { } }
    });
  };

  let server = null;
  if (config.tls) {
    let cert = null;
    let key = null;
    try {
      cert = fs.readFileSync(config.certFile);
      key = fs.readFileSync(config.keyFile);
    } catch (err) {
      throw new Error('HTTPS 证书读取失败：' + err.message + '（请检查证书与私钥路径）');
    }
    try {
      server = https.createServer({ cert, key }, handler);
    } catch (err) {
      throw new Error('HTTPS 初始化失败：' + err.message + '（证书与私钥需要成对且为 PEM 格式）');
    }
  } else {
    server = http.createServer(handler);
  }
  server.keepAliveTimeout = 30000;
  server.headersTimeout = 60000;

  return {
    server,
    runtime,
    sessions,
    dispose: () => {
      clearInterval(sweeper);
      sessions.clear();
      failures.clear();
    }
  };
}

module.exports = {
  createHttpShare,
  parseAclRules,
  ipBytes,
  aclHit,
  buildZip,
  buildZipAsync,
  crc32,
  resolveTarget,
  collectZip,
  containsSymlink,
  normalizeShareLogo,
  shareLogoUri,
  COOKIE
};
