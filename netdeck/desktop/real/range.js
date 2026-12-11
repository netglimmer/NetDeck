'use strict';

/* IPv4 range arithmetic used by bulk address binding and subnet scanning.
   Kept free of Electron/Windows dependencies so it can be unit tested on any
   host. All numbers are host-order unsigned 32-bit values. */

function ipv4ToInt(value) {
  const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (!parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function intToIpv4(value) {
  const n = Number(value) >>> 0;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/* Expands start..end with a fixed step. Returns { ips, step } or { error }.
   The count is checked before the loop so a huge range cannot exhaust memory. */
function expandRange(start, end, step, maxCount) {
  const first = ipv4ToInt(start);
  const last = ipv4ToInt(end);
  if (first == null) return { error: '起始 IP 地址格式无效' };
  if (last == null) return { error: '终止 IP 地址格式无效' };
  if (last < first) return { error: '终止 IP 地址必须大于或等于起始地址' };
  const rawStep = parseInt(step, 10);
  const stride = Number.isFinite(rawStep) ? Math.max(1, Math.min(255, rawStep)) : 1;
  const limit = Math.max(1, Number(maxCount) || 256);
  const count = Math.floor((last - first) / stride) + 1;
  if (count > limit) return { error: '单次最多绑定 ' + limit + ' 个地址（当前 ' + count + ' 个）' };
  const ips = [];
  for (let n = first; n <= last; n += stride) ips.push(intToIpv4(n));
  return { ips, step: stride, count: ips.length };
}

module.exports = { ipv4ToInt, intToIpv4, expandRange };
