'use strict';
/* HTTP/TLS probe and DNS diagnostics against local loopback servers only.
   The TLS case generates a throw-away self-signed certificate with openssl;
   no external host, resolver or network is contacted. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const probe = require(path.resolve(__dirname, '../../netdeck/desktop/real/netprobe.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 300) : ''));
}
async function rejects(fn, pattern) {
  try {
    await fn();
    return false;
  } catch (err) {
    return !pattern || pattern.test(err && err.message ? err.message : String(err));
  }
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}
function close(server) {
  return new Promise(resolve => {
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}
function headerOf(result, name) {
  const row = (result.headers || []).find(item => item.name.toLowerCase() === name.toLowerCase());
  return row ? row.value : '';
}

/* ------------------------------------------------------------ URL / input */

record('URL 补全协议与端口', (() => {
  const bare = probe.normalizeUrl('example.com/a?b=1');
  const secure = probe.normalizeUrl('example.com', 'https');
  const tls = probe.normalizeUrl('https://example.com');
  return bare.toString() === 'http://example.com/a?b=1' && secure.protocol === 'https:' &&
    tls.protocol === 'https:' && tls.host === 'example.com';
})(), probe.normalizeUrl('example.com/a?b=1').toString());
record('URL 拒绝非 HTTP 协议与空输入', (() => {
  let scheme = false;
  let empty = false;
  try { probe.normalizeUrl('ftp://example.com'); } catch (err) { scheme = /只支持/.test(err.message); }
  try { probe.normalizeUrl('   '); } catch (err) { empty = /请输入/.test(err.message); }
  return scheme && empty;
})());
record('URL 保留显式端口', probe.normalizeUrl('http://example.com:8080/x').port === '8080');

record('DNS 类型覆盖常见记录', ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'PTR', 'SRV']
  .every(type => probe.DNS_TYPES.includes(type)), probe.DNS_TYPES.join(','));
record('DNS 域名规范化（去尾点/IDN/IP）', (() => {
  const plain = probe.normalizeDnsName('Example.COM.');
  const idn = probe.normalizeDnsName('例子.测试');
  const ip = probe.normalizeDnsName('127.0.0.1', 'A');
  return plain === 'example.com' && idn.startsWith('xn--') && ip === '127.0.0.1';
})(), probe.normalizeDnsName('例子.测试'));
record('DNS 域名拒绝非法字符', (() => {
  try { probe.normalizeDnsName('bad name'); return false; } catch (err) { return /域名格式无效/.test(err.message); }
})());
record('DNS 服务器列表分隔/去重/系统默认', (() => {
  const mixed = probe.normalizeServers('8.8.8.8, 1.1.1.1; system');
  const dedup = probe.normalizeServers('8.8.8.8 8.8.8.8');
  const fallback = probe.normalizeServers('  ');
  const capped = probe.normalizeServers('1.1.1.1 2.2.2.2 3.3.3.3 4.4.4.4 5.5.5.5 6.6.6.6 7.7.7.7 8.8.8.8');
  return JSON.stringify(mixed) === JSON.stringify(['8.8.8.8', '1.1.1.1', '']) &&
    dedup.length === 1 && dedup[0] === '8.8.8.8' &&
    fallback.length === 1 && fallback[0] === '' && capped.length === 6;
})(), JSON.stringify(probe.normalizeServers('8.8.8.8, 1.1.1.1; system')));
record('DNS 服务器拒绝主机名', (() => {
  try { probe.normalizeServers('dns.example.com'); return false; } catch (err) { return /DNS 服务器地址无效/.test(err.message); }
})());
record('DNS 记录格式（MX/TXT/SOA/SRV）', (() => {
  const mx = probe.toRecords('MX', [{ priority: 10, exchange: 'mail.test' }])[0].value;
  const txt = probe.toRecords('TXT', [['part1', 'part2']])[0].value;
  const soa = probe.toRecords('SOA', [{ nsname: 'ns.test', hostmaster: 'host.test', serial: 7, refresh: 1, retry: 2, expire: 3, minttl: 4 }])[0].value;
  const srv = probe.toRecords('SRV', [{ priority: 1, weight: 2, port: 443, name: 'srv.test' }])[0];
  return mx === '10 mail.test' && txt === 'part1part2' &&
    soa === 'ns.test host.test 7 1 2 3 4' && srv.port === 443 && srv.target === 'srv.test';
})());

/* --------------------------------------------------------------- HTTP */

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-probe-'));
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      res.end();
      return;
    }
    if (req.url === '/final') {
      const body = '<html>ok</html>';
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Test': 'yes'
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (req.url === '/binary') {
      const body = Buffer.from([0x00, 0x9f, 0x92, 0x96]);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      let sent = 0;
      const timer = setInterval(() => {
        res.write('x');
        sent += 1;
        if (sent === 8) { clearInterval(timer); res.end(); }
      }, 150);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  const base = 'http://127.0.0.1:' + await listen(httpServer);

  const redirected = await probe.probeHttp({ url: base + '/start', timeout: 4000 });
  record('HTTP 跟随 302 并记录重定向链', redirected.status === 200 &&
    redirected.finalUrl === base + '/final' && redirected.redirects.length === 1 &&
    redirected.redirects[0].status === 302 && redirected.redirects[0].location === base + '/final',
  JSON.stringify({ status: redirected.status, final: redirected.finalUrl, chain: redirected.redirects }));
  record('HTTP 返回头、类型与正文片段', redirected.contentType.includes('text/html') &&
    headerOf(redirected, 'x-test') === 'yes' && redirected.bodyPreview === '<html>ok</html>' &&
    redirected.contentLength === 15, JSON.stringify({ type: redirected.contentType, body: redirected.bodyPreview }));
  record('HTTP 计时字段完整', ['dnsMs', 'connectMs', 'tlsMs', 'ttfbMs', 'waitMs', 'totalMs']
    .every(key => Number.isFinite(redirected.timings[key]) && redirected.timings[key] >= 0), JSON.stringify(redirected.timings));

  const head = await probe.probeHttp({ url: base + '/final', method: 'HEAD', timeout: 4000 });
  record('HTTP HEAD 只取头不取正文', head.status === 200 && head.bodyPreview === '' && head.contentLength === 15,
    JSON.stringify({ status: head.status, body: head.bodyPreview }));

  const binary = await probe.probeHttp({ url: base + '/binary', timeout: 4000 });
  record('HTTP 二进制正文不按文本渲染', binary.status === 200 && binary.bodyBinary === true && binary.bodyPreview === '',
    JSON.stringify({ binary: binary.bodyBinary, preview: binary.bodyPreview }));

  const loop = await probe.probeHttp({ url: base + '/loop', maxRedirects: 2, timeout: 4000 });
  record('HTTP 重定向上限生效', loop.status === 302 && loop.redirects.length === 3 && loop.finalUrl === base + '/loop',
    JSON.stringify({ status: loop.status, chain: loop.redirects.length }));

  const noFollow = await probe.probeHttp({ url: base + '/start', followRedirects: false, timeout: 4000 });
  record('HTTP 可关闭重定向跟随', noFollow.status === 302 && noFollow.redirects.length === 0 &&
    noFollow.location === '/final', JSON.stringify({ status: noFollow.status, location: noFollow.location }));

  record('HTTP 非 HTTP 协议报错', await rejects(() => probe.probeHttp({ url: 'ftp://example.com' }), /只支持/));

  const slowStarted = Date.now();
  const slowRejected = await rejects(() => probe.probeHttp({ url: base + '/slow', timeout: 500 }), /请求超时/);
  record('HTTP 总超时不被持续回包重置', slowRejected && Date.now() - slowStarted < 2500, Date.now() - slowStarted + 'ms');

  const dead = http.createServer();
  const deadPort = await listen(dead);
  await close(dead);
  record('HTTP 连接失败如实上报', await rejects(() => probe.probeHttp({ url: 'http://127.0.0.1:' + deadPort + '/', timeout: 1500 }), /HTTP 探测失败/));

  /* ------------------------------------------------------------- TLS */

  let tlsChecked = false;
  try {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
      '-subj', '/CN=netdeck-test.local',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout', keyPath, '-out', certPath
    ], { stdio: 'ignore', timeout: 20000 });
    const secureServer = https.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath)
    }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('secure-ok');
    });
    const securePort = await listen(secureServer);
    const secureUrl = 'https://127.0.0.1:' + securePort + '/';

    const strict = await probe.probeHttp({ url: secureUrl, timeout: 4000 });
    record('TLS 自签证书默认拒绝但显式降级取证', strict.status === 200 && strict.insecureFallback === true &&
      strict.tls && strict.tls.authorized === false && /SELF_SIGNED|UNABLE_TO_VERIFY/.test(strict.certificateError),
    JSON.stringify({ status: strict.status, fallback: strict.insecureFallback, error: strict.certificateError }));

    const insecure = await probe.probeHttp({ url: secureUrl, allowInsecure: true, timeout: 4000 });
    record('TLS 允许不校验证书时读取证书详情', insecure.status === 200 && insecure.insecureFallback === false &&
      insecure.bodyPreview === 'secure-ok' && insecure.tls && insecure.tls.authorized === false &&
      /CN=netdeck-test\.local/.test(insecure.tls.subjectText) && /DNS:localhost/.test(insecure.tls.san),
    JSON.stringify({ subject: insecure.tls && insecure.tls.subjectText, san: insecure.tls && insecure.tls.san }));
    record('TLS 协议、套件与有效期可读', insecure.tls &&
      /TLSv1\.[23]/.test(insecure.tls.protocol) && !!insecure.tls.cipher &&
      typeof insecure.tls.daysRemaining === 'number' && insecure.tls.daysRemaining > 20 &&
      insecure.tls.chainLength >= 1,
    JSON.stringify({ protocol: insecure.tls && insecure.tls.protocol, days: insecure.tls && insecure.tls.daysRemaining }));
    tlsChecked = true;
    await close(secureServer);
  } catch (err) {
    record('TLS 自签证书探测（需要 openssl）', false, err && err.message);
  }

  /* ------------------------------------------------------------- DNS */

  const dnsResult = await probe.probeDns({ name: 'netdeck.invalid', type: 'BOGUS', servers: '127.0.0.2', timeout: 400 });
  record('DNS 未知类型回退为 A', dnsResult.type === 'A' && dnsResult.name === 'netdeck.invalid', dnsResult.type);
  record('DNS 不可达服务器如实失败', dnsResult.servers.length === 1 && dnsResult.servers[0].ok === false &&
    !!dnsResult.servers[0].error, JSON.stringify(dnsResult.servers[0]));

  await close(httpServer);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} netprobe checks${tlsChecked ? '' : '（TLS 跳过）'}`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.error('NETPROBE_TEST_FATAL', err && err.stack ? err.stack : err);
  process.exit(2);
});
