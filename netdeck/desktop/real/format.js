'use strict';

function bytes(value) {
  let n = Number(value);
  if (!Number.isFinite(n) || n < 0) n = 0;
  if (n < 1024) return Math.round(n) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = -1;
  do { n /= 1024; unit++; } while (n >= 1024 && unit < units.length - 1);
  return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + units[unit];
}
function rate(bps) {
  return bytes(bps) + '/s';
}
function bitRate(bps) {
  let n = Number(bps) || 0;
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
  let unit = 0;
  while (n >= 1000 && unit < units.length - 1) { n /= 1000; unit++; }
  return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)) + ' ' + units[unit];
}
function uptime(seconds) {
  let s = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(s / 86400); s %= 86400;
  const hh = Math.floor(s / 3600); s %= 3600;
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  const p = n => String(n).padStart(2, '0');
  return (days ? days + ' 天 ' : '') + p(hh) + ':' + p(mm) + ':' + p(ss);
}
function clock(ms) {
  const d = new Date(ms || Date.now());
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function relativeTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const delta = Math.max(0, Date.now() - t);
  if (delta < 60000) return '刚刚';
  if (delta < 3600000) return Math.floor(delta / 60000) + ' 分钟前';
  if (delta < 86400000) return Math.floor(delta / 3600000) + ' 小时前';
  return Math.floor(delta / 86400000) + ' 天前';
}
function formatMac(value) {
  const clean = String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (clean.length !== 12) return value || '—';
  return clean.match(/../g).join('-');
}

module.exports = { bytes, rate, bitRate, uptime, clock, relativeTime, formatMac };
