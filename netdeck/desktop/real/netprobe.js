'use strict';

/* HTTP/TLS inspection and DNS diagnostics built only on node:http(s), node:tls
   and node:dns. Results are ephemeral: no URL, header, certificate or DNS
   query is written to disk. Certificate validation is strict by default; the
   caller may explicitly allow an untrusted certificate for inspection, and the
   result is then marked unauthorized together with the validation error. */

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { domainToASCII } = require('node:url');

const MAX_BODY = 64 * 1024;
const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'PTR', 'SRV'];
const CERT_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_UNTRUSTED', 'ERR_TLS_CERT_ALTNAME_INVALID'
]);

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeUrl(input, fallbackScheme) {
  let text = String(input == null ? '' : input).trim();
  if (!text) throw new Error('请输入目标 URL 或主机名');
  if (text.length > 2048) throw new Error('目标 URL 过长');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = (fallbackScheme || 'http') + '://' + text;
  let url;
  try { url = new URL(text); } catch { throw new Error('URL 格式无效：' + input); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http:// 与 https://');
  if (!url.hostname) throw new Error('URL 缺少主机名');
  return url;
}

function headerList(rawHeaders) {
  const list = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    list.push({ name: String(rawHeaders[i]), value: String(rawHeaders[i + 1]) });
  }
  return list;
}

function headerValue(headers, name) {
  const key = String(name || '').toLowerCase();
  const row = (headers || []).find(item => item.name.toLowerCase() === key);
  return row ? row.value : '';
}

function certDays(validTo) {
  const at = Date.parse(validTo || '');
  if (!Number.isFinite(at)) return null;
  return Math.round((at - Date.now()) / 86400000 * 10) / 10;
}

function certificateSummary(socket) {
  if (!socket || typeof socket.getPeerCertificate !== 'function') return null;
  let cert = null;
  try { cert = socket.getPeerCertificate(true); } catch { cert = null; }
  if (!cert || !Object.keys(cert).length) return null;
  let chain = 0;
  let cursor = cert;
  const seen = new Set();
  while (cursor && !seen.has(cursor.fingerprint256 || cursor.fingerprint)) {
    seen.add(cursor.fingerprint256 || cursor.fingerprint);
    chain += 1;
    if (!cursor.issuerCertificate || cursor.issuerCertificate === cursor) break;
    cursor = cursor.issuerCertificate;
  }
  const cipher = typeof socket.getCipher === 'function' ? socket.getCipher() : null;
  return {
    subject: cert.subject || {},
    issuer: cert.issuer || {},
    subjectText: Object.keys(cert.subject || {}).map(k => k + '=' + cert.subject[k]).join(', '),
    issuerText: Object.keys(cert.issuer || {}).map(k => k + '=' + cert.issuer[k]).join(', '),
    san: cert.subjectaltname || '',
    validFrom: cert.valid_from || '',
    validTo: cert.valid_to || '',
    daysRemaining: certDays(cert.valid_to),
    serial: cert.serialNumber || '',
    fingerprint256: cert.fingerprint256 || cert.fingerprint || '',
    chainLength: chain,
    protocol: typeof socket.getProtocol === 'function' ? socket.getProtocol() : '',
    cipher: cipher ? (cipher.name + ' · ' + (cipher.version || '')) : '',
    alpn: socket.alpnProtocol || '',
    authorized: Boolean(socket.authorized),
    authorizationError: socket.authorizationError ? String(socket.authorizationError) : ''
  };
}

function bodyText(buffer, contentType) {
  const type = String(contentType || '').toLowerCase();
  if (/^(image|audio|video|font)\//.test(type) || /application\/(zip|gzip|octet-stream|pdf)/.test(type)) {
    return { text: '', binary: true };
  }
  const text = buffer.toString('utf8');
  return { text, binary: false };
}

function once(url, options) {
  const opts = options || {};
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let dnsMs = 0;
    let connectStart = started;
    let connectAt = 0;
    let secureAt = 0;
    let responseAt = 0;
    let firstByteAt = 0;
    let settled = false;
    let totalTimer = null;
    const timeoutMs = clamp(opts.timeout, 500, 30000, 8000);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const lookup = net.isIP(host) ? undefined : (hostname, lookupOptions, callback) => {
      const begin = Date.now();
      connectStart = begin;
      dns.lookup(hostname, lookupOptions, (err, address, family) => {
        dnsMs = Date.now() - begin;
        connectStart = Date.now();
        callback(err, address, family);
      });
    };
    const headers = {
      'User-Agent': 'NetDeck/2.8 (HTTP/TLS probe)',
      'Accept': '*/*',
      'Connection': 'close',
      'Host': url.host
    };
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: (url.pathname || '/') + (url.search || ''),
      method: opts.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      agent: false,
      rejectUnauthorized: !opts.allowInsecure,
      servername: net.isIP(host) ? undefined : host,
      lookup
    }, res => {
      responseAt = Date.now();
      const chunks = [];
      let read = 0;
      let truncated = false;
      let tls = null;
      try { tls = certificateSummary(res.socket); } catch { tls = null; }
      res.on('data', chunk => {
        if (!firstByteAt) firstByteAt = Date.now();
        read += chunk.length;
        if (read <= (opts.maxBody || MAX_BODY)) chunks.push(chunk);
        else truncated = true;
      });
      res.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        reject(err);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        const body = Buffer.concat(chunks);
        const headersOut = headerList(res.rawHeaders || []);
        const type = headerValue(headersOut, 'content-type');
        const decoded = bodyText(body, type);
        resolve({
          url: url.toString(),
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          httpVersion: res.httpVersion || '',
          headers: headersOut,
          contentType: type,
          contentLength: Number(headerValue(headersOut, 'content-length')) || null,
          location: headerValue(headersOut, 'location'),
          bodyPreview: decoded.text,
          bodyBinary: decoded.binary,
          bodyBytes: Number(headerValue(headersOut, 'content-length')) || read,
          bodyTruncated: truncated || read > body.length,
          tls,
          timings: {
            dnsMs,
            connectMs: connectAt ? connectAt - connectStart : 0,
            tlsMs: secureAt && connectAt ? secureAt - connectAt : 0,
            ttfbMs: firstByteAt && responseAt ? firstByteAt - responseAt : 0,
            waitMs: responseAt ? responseAt - started : 0,
            totalMs: Date.now() - started
          }
        });
      });
    });
    req.on('socket', socket => {
      if (socket.connecting) {
        socket.once('connect', () => { connectAt = Date.now(); });
      } else {
        connectAt = Date.now();
      }
      if (isHttps) socket.once('secureConnect', () => { secureAt = Date.now(); });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      reject(err);
    });
    totalTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error('请求超时');
      error.code = 'TIMEOUT';
      reject(error);
      try { req.destroy(); } catch { }
    }, timeoutMs);
    if (totalTimer.unref) totalTimer.unref();
    req.end();
  });
}

function parseBodySnippet(result) {
  if (!result) return '';
  const text = String(result.bodyPreview || '');
  return text.length > 4096 ? text.slice(0, 4096) : text;
}

async function probeHttp(params) {
  const opts = params || {};
  const url = normalizeUrl(opts.url, opts.scheme === 'https' ? 'https' : 'http');
  const timeout = clamp(opts.timeout, 500, 30000, 8000);
  const maxRedirects = clamp(opts.maxRedirects, 0, 10, 5);
  const follow = opts.followRedirects !== false;
  const allowInsecure = Boolean(opts.allowInsecure);
  const chain = [];
  let current = url;
  let last = null;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let result;
    try {
      result = await once(current, { method: opts.method, timeout, allowInsecure, maxBody: clamp(opts.maxBody, 1024, 512 * 1024, MAX_BODY) });
    } catch (err) {
      const code = err && err.code;
      if (!allowInsecure && code && CERT_CODES.has(code)) {
        /* 证书链校验失败时，渲染层仍需要看到证书本身与有效期。这里只做一次
           显式降级重试，并在结果中明确标记“未通过校验”，绝不默默信任。 */
        const fallback = await once(current, { method: opts.method, timeout, allowInsecure: true, maxBody: clamp(opts.maxBody, 1024, 512 * 1024, MAX_BODY) }).catch(() => null);
        if (fallback) {
          if (fallback.tls) {
            fallback.tls.authorized = false;
            fallback.tls.authorizationError = String(code);
          }
          fallback.certificateError = String(code);
          chain.push({ url: current.toString(), status: fallback.status, statusText: fallback.statusText, location: fallback.location || '', insecure: true });
          return {
            url: url.toString(),
            finalUrl: fallback.url,
            status: fallback.status,
            statusText: fallback.statusText,
            httpVersion: fallback.httpVersion,
            headers: fallback.headers,
            contentType: fallback.contentType,
            contentLength: fallback.contentLength,
            bodyPreview: parseBodySnippet(fallback),
            bodyBinary: fallback.bodyBinary,
            bodyBytes: fallback.bodyBytes,
            bodyTruncated: fallback.bodyTruncated,
            location: fallback.location || '',
            tls: fallback.tls,
            certificateError: String(code),
            timings: fallback.timings,
            redirects: chain,
            insecureFallback: true
          };
        }
      }
      const message = err && err.message ? err.message : String(err);
      throw new Error('HTTP 探测失败：' + message + (code ? '（' + code + '）' : ''));
    }
    last = result;
    if (!follow) break;
    const status = Number(result.status) || 0;
    if (![301, 302, 303, 307, 308].includes(status) || !result.location) break;
    let next;
    try { next = new URL(result.location, current); } catch { break; }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') break;
    chain.push({ url: current.toString(), status, statusText: result.statusText, location: next.toString() });
    current = next;
    if (hop === maxRedirects) break;
  }
  if (!last) throw new Error('HTTP 探测没有返回结果');
  return {
    url: url.toString(),
    finalUrl: last.url,
    status: last.status,
    statusText: last.statusText,
    httpVersion: last.httpVersion,
    headers: last.headers,
    contentType: last.contentType,
    contentLength: last.contentLength,
    bodyPreview: parseBodySnippet(last),
    bodyBinary: last.bodyBinary,
    bodyBytes: last.bodyBytes,
    bodyTruncated: last.bodyTruncated,
    location: last.location || '',
    tls: last.tls,
    certificateError: '',
    timings: last.timings,
    redirects: chain,
    insecureFallback: false
  };
}

/* --------------------------------------------------------------- DNS probe */

function normalizeDnsName(value, type) {
  let name = String(value == null ? '' : value).trim();
  if (!name) throw new Error('请输入域名或 IP');
  if (name.length > 255) throw new Error('域名过长');
  if (type === 'PTR' && net.isIP(name)) return name;
  if (/^[0-9.]+$/.test(name) && net.isIP(name)) return name;
  name = name.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const ascii = domainToASCII(name);
  if (!ascii) throw new Error('域名格式无效：' + value);
  if (!/^[a-z0-9._-]+$/i.test(ascii)) throw new Error('域名格式无效：' + value);
  return ascii;
}

function normalizeServers(value) {
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(/[\s,;]+/);
  else if (value != null && value !== '') list = [value];
  const out = [];
  for (const item of list) {
    const text = String(item == null ? '' : item).trim();
    if (!text || text === 'system') { if (!out.includes('')) out.push(''); continue; }
    if (!net.isIP(text)) throw new Error('DNS 服务器地址无效：' + text);
    if (!out.includes(text)) out.push(text);
  }
  if (!out.length) out.push('');
  return out.slice(0, 6);
}

function toRecords(type, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (type === 'A' || type === 'AAAA') {
    return list.map(row => typeof row === 'string' ? { value: row } : { value: row.address, ttl: row.ttl });
  }
  if (type === 'MX') return list.map(row => ({ value: row.priority + ' ' + row.exchange, priority: row.priority, exchange: row.exchange }));
  if (type === 'TXT') return list.map(row => ({ value: Array.isArray(row) ? row.join('') : String(row) }));
  if (type === 'SOA') {
    const row = list[0] || {};
    return [{ value: [row.nsname, row.hostmaster, row.serial, row.refresh, row.retry, row.expire, row.minttl].filter(v => v != null).join(' ') }];
  }
  if (type === 'SRV') return list.map(row => ({ value: row.priority + ' ' + row.weight + ' ' + row.port + ' ' + row.name, priority: row.priority, weight: row.weight, port: row.port, target: row.name }));
  return list.map(row => ({ value: String(row) }));
}

/* dns.Resolver is the callback API; wrap it explicitly so A/AAAA can carry
   the TTL option and every type surfaces the real resolver error code. */
function resolveByType(resolver, type, name) {
  return new Promise((resolve, reject) => {
    const done = (err, rows) => err ? reject(err) : resolve(rows);
    switch (type) {
      case 'A': return resolver.resolve4(name, { ttl: true }, done);
      case 'AAAA': return resolver.resolve6(name, { ttl: true }, done);
      case 'CNAME': return resolver.resolveCname(name, done);
      case 'MX': return resolver.resolveMx(name, done);
      case 'TXT': return resolver.resolveTxt(name, done);
      case 'NS': return resolver.resolveNs(name, done);
      case 'SOA': return resolver.resolveSoa(name, done);
      case 'PTR': return net.isIP(name) ? resolver.reverse(name, done) : resolver.resolvePtr(name, done);
      case 'SRV': return resolver.resolveSrv(name, done);
      default: return reject(new Error('不支持的查询类型：' + type));
    }
  });
}

function withTimeout(promise, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (onTimeout) { try { onTimeout(); } catch { } }
      const err = new Error('DNS 查询超时');
      err.code = 'ETIMEOUT';
      reject(err);
    }, ms);
    promise.then(value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function queryOne(server, name, type, timeout) {
  const resolver = new dns.Resolver({ timeout, tries: 1 });
  const label = server || '系统默认';
  const started = Date.now();
  try {
    if (server) resolver.setServers([server]);
    const rows = await withTimeout(resolveByType(resolver, type, name), timeout + 400, () => {
      try { resolver.cancel(); } catch { }
    });
    return {
      server: label,
      ok: true,
      ms: Date.now() - started,
      records: toRecords(type, rows),
      error: '',
      code: ''
    };
  } catch (err) {
    return {
      server: label,
      ok: false,
      ms: Date.now() - started,
      records: [],
      error: (err && (err.code === 'ETIMEOUT' ? '查询超时' : err.code || err.message)) || '查询失败',
      code: (err && err.code) || ''
    };
  } finally {
    try { resolver.cancel(); } catch { }
  }
}

async function probeDns(params) {
  const opts = params || {};
  const type = DNS_TYPES.includes(String(opts.type || '').toUpperCase()) ? String(opts.type).toUpperCase() : 'A';
  const name = normalizeDnsName(opts.name, type);
  const servers = normalizeServers(opts.servers);
  const timeout = clamp(opts.timeout, 300, 10000, 3000);
  const results = await Promise.all(servers.map(server => queryOne(server, name, type, timeout)));
  return {
    name,
    type,
    servers: results,
    at: new Date().toISOString()
  };
}

module.exports = {
  DNS_TYPES,
  normalizeUrl,
  normalizeDnsName,
  normalizeServers,
  certificateSummary,
  probeHttp,
  probeDns,
  toRecords
};
