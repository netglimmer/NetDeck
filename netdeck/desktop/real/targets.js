'use strict';

/* Target list expansion for the PingInfoView-style batch pinger.
   Accepts one entry per line (commas / semicolons / spaces also work) and
   understands the forms network engineers actually type:

     192.168.1.10
     192.168.1.10-192.168.1.30
     192.168.1.10-30
     192.168.1.0/24          (usable hosts, no network/broadcast)
     host.example.com

   Everything is expanded here, before any socket or process is created, so a
   typo produces one clear message instead of a thousand failed pings. */

const net = require('node:net');
const { ipv4ToInt, intToIpv4 } = require('./range');

const MAX_TARGETS = 1024;
const HOSTNAME = /^(?=.{1,253}$)([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9])(\.([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]))*$/;

function splitTokens(input) {
  return String(input == null ? '' : input)
    .replace(/#[^\n\r]*/g, ' ')
    /* “192.168.1.1 - 192.168.1.9” 里的空格会先把区间切成三个 token，
       先把带空格的连接符收紧，再按分隔符拆分。 */
    .replace(/(\d{1,3}(?:\.\d{1,3}){3})\s*[-~]\s*(\d{1,3}(?:\.\d{1,3}){3}|\d{1,3}\b)/g, '$1-$2')
    .split(/[\s,;]+/)
    .map(token => token.trim())
    .filter(Boolean);
}

function expandCidr(token, limit) {
  const match = token.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!match) return null;
  const base = ipv4ToInt(match[1]);
  const prefix = Number(match[2]);
  if (base == null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return { error: 'CIDR 格式无效：' + token };
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (base & mask) >>> 0;
  const broadcast = (network | ((~mask) >>> 0)) >>> 0;
  let first = network;
  let last = broadcast;
  if (prefix <= 30) {
    first = network + 1;
    last = broadcast - 1;
  }
  if (last < first) return { error: 'CIDR 没有可用地址：' + token };
  const count = last - first + 1;
  const take = Math.min(count, limit);
  const ips = [];
  for (let n = first; n < first + take; n += 1) ips.push(intToIpv4(n));
  return { ips, truncated: count > take };
}

function expandIpRange(token, limit) {
  const match = token.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*[-~]\s*(?:(\d{1,3}(?:\.\d{1,3}){3})|(\d{1,3}))$/);
  if (!match) return null;
  const first = ipv4ToInt(match[1]);
  if (first == null) return { error: '起始 IP 格式无效：' + token };
  let last;
  if (match[2]) {
    last = ipv4ToInt(match[2]);
    if (last == null) return { error: '终止 IP 格式无效：' + token };
  } else {
    const tail = Number(match[3]);
    if (!Number.isInteger(tail) || tail < 0 || tail > 255) return { error: '范围结尾无效：' + token };
    last = (((first >>> 8) << 8) | tail) >>> 0;
  }
  if (last < first) return { error: '终止地址必须大于或等于起始地址：' + token };
  const count = last - first + 1;
  const take = Math.min(count, limit);
  const ips = [];
  for (let n = first; n < first + take; n += 1) ips.push(intToIpv4(n));
  return { ips, truncated: count > take };
}

function expandTargets(input, maxCount) {
  const limit = Math.max(1, Math.min(MAX_TARGETS, Number(maxCount) || MAX_TARGETS));
  const tokens = splitTokens(input);
  const targets = [];
  const seen = new Set();
  const invalid = [];
  const notes = [];
  let truncated = false;

  const push = value => {
    if (targets.length >= limit) { truncated = true; return; }
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(value);
  };

  for (const token of tokens) {
    if (targets.length >= limit) { truncated = true; break; }
    if (token.includes('/')) {
      const result = expandCidr(token, limit - targets.length);
      if (!result || result.error) {
        invalid.push(token);
        if (token.includes(':')) notes.push('IPv6 网段不逐地址展开，请直接填写地址：' + token);
        else if (result && result.error) notes.push(result.error);
        continue;
      }
      result.ips.forEach(push);
      if (result.truncated) truncated = true;
      continue;
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}\s*[-~]/.test(token)) {
      const result = expandIpRange(token, limit - targets.length);
      if (!result || result.error) {
        invalid.push(token);
        if (result && result.error) notes.push(result.error);
        continue;
      }
      result.ips.forEach(push);
      if (result.truncated) truncated = true;
      continue;
    }
    const literal = net.isIP(token.replace(/^\[|\]$/g, ''));
    if (literal === 6) { push(token.replace(/^\[|\]$/g, '')); continue; }
    if (ipv4ToInt(token) != null) { push(token); continue; }
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(token)) { invalid.push(token); continue; }
    if (HOSTNAME.test(token)) { push(token); continue; }
    invalid.push(token);
  }

  return {
    targets,
    invalid,
    notes,
    truncated,
    max: limit,
    total: targets.length
  };
}

module.exports = { expandTargets, MAX_TARGETS };
