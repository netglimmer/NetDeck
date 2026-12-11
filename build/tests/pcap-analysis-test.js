'use strict';
/* Capture analysis: synthetic Ethernet/IPv4/IPv6 frames are fed through the
   exact dissector, display filter, stream reassembler and HTTP object builder
   used by the desktop engine. No pcap file or Npcap is required. */

const path = require('node:path');
const ANALYSIS = require(path.resolve(__dirname, '../../netdeck/desktop/real/pcap-analysis.js'));
const FILTER = require(path.resolve(__dirname, '../../netdeck/js/pcap-filter.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 300) : ''));
}

/* ----------------------------------------------------------- frame builder */

function mac(fill) { return Buffer.alloc(6, fill); }
function ether(payload, etherType) {
  const header = Buffer.alloc(14);
  mac(0xaa).copy(header, 0);
  mac(0xbb).copy(header, 6);
  header.writeUInt16BE(etherType, 12);
  return Buffer.concat([header, payload]);
}
function ipv4(proto, payload, src, dst) {
  const header = Buffer.alloc(20);
  header[0] = 0x45;
  header.writeUInt16BE(20 + payload.length, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(0x4000, 6);
  header[8] = 64;
  header[9] = proto;
  header.writeUInt16BE(0, 10);
  src.split('.').forEach((part, i) => { header[12 + i] = Number(part); });
  dst.split('.').forEach((part, i) => { header[16 + i] = Number(part); });
  return Buffer.concat([header, payload]);
}
function tcp(options) {
  const opts = options || {};
  const header = Buffer.alloc(20);
  header.writeUInt16BE(opts.srcPort || 40000, 0);
  header.writeUInt16BE(opts.dstPort || 80, 2);
  header.writeUInt32BE(opts.seq || 0, 4);
  header.writeUInt32BE(opts.ack || 0, 8);
  header[12] = 0x50;
  header[13] = opts.flags == null ? 0x18 : opts.flags;
  header.writeUInt16BE(65535, 14);
  return Buffer.concat([header, opts.payload || Buffer.alloc(0)]);
}
function tcp4(options) {
  const segment = tcp(options);
  return ether(ipv4(6, segment, options.src || '10.1.1.10', options.dst || '93.184.216.34'), 0x0800);
}
function udp4(options) {
  const payload = options.payload || Buffer.alloc(0);
  const header = Buffer.alloc(8);
  header.writeUInt16BE(options.srcPort || 5353, 0);
  header.writeUInt16BE(options.dstPort || 53, 2);
  header.writeUInt16BE(8 + payload.length, 4);
  header.writeUInt16BE(0, 6);
  return ether(ipv4(17, Buffer.concat([header, payload]), options.src || '10.1.1.10', options.dst || '8.8.8.8'), 0x0800);
}
function ipv6Bytes(text) {
  const halves = String(text).split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const words = halves.length > 1
    ? head.concat(new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail)
    : head;
  const buffer = Buffer.alloc(16);
  words.slice(0, 8).forEach((word, index) => buffer.writeUInt16BE(parseInt(word || '0', 16), index * 2));
  return buffer;
}
function ipv6(proto, payload, src, dst) {
  const header = Buffer.alloc(40);
  header[0] = 0x60;
  header.writeUInt16BE(payload.length, 4);
  header[6] = proto;
  header[7] = 64;
  ipv6Bytes(src).copy(header, 8);
  ipv6Bytes(dst).copy(header, 24);
  return ether(Buffer.concat([header, payload]), 0x86dd);
}
function dnsQuery(name) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = String(name).split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header].concat(labels, [Buffer.from([0]), tail]));
}

/* ------------------------------------------------------ HTTP conversation */

const request = Buffer.from(
  'GET /index.html HTTP/1.1\r\nHost: example.test\r\nUser-Agent: NetDeckTest\r\nAccept: */*\r\n\r\n', 'latin1');
const responseHead = Buffer.from(
  'HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 18\r\nConnection: close\r\n\r\n', 'latin1');
const body = Buffer.from('<html>hello</html>', 'latin1');
const firstHalf = body.subarray(0, 10);
const secondHalf = body.subarray(10);

const frames = [
  tcp4({ srcPort: 40000, seq: 1000, ack: 0, flags: 0x02 }),                                  // SYN
  tcp4({ srcPort: 80, dstPort: 40000, seq: 5000, ack: 1001, flags: 0x12, src: '93.184.216.34', dst: '10.1.1.10' }), // SYN-ACK
  tcp4({ srcPort: 40000, seq: 1001, ack: 5001, flags: 0x10 }),                                // ACK
  tcp4({ srcPort: 40000, seq: 1001, ack: 5001, payload: request }),                           // request
  tcp4({ srcPort: 80, dstPort: 40000, seq: 5000 + responseHead.length + firstHalf.length, ack: 1001 + request.length,
    flags: 0x18, src: '93.184.216.34', dst: '10.1.1.10', payload: secondHalf }),              // response tail first
  tcp4({ srcPort: 80, dstPort: 40000, seq: 5000, ack: 1001 + request.length,
    flags: 0x18, src: '93.184.216.34', dst: '10.1.1.10', payload: Buffer.concat([responseHead, firstHalf]) })
];
const base = Date.now();
const items = frames.map((frame, index) => ({ id: index + 1, tsMillis: base + index * 5, wireLen: frame.length, frame }));

/* -------------------------------------------------------------- dissector */

const detail = ANALYSIS.dissectFrame(frames[3], { id: 4, tsMillis: base });
record('HTTP 请求协议栈与端点', detail.layers.join('/') === 'Ethernet/IPv4/TCP/HTTP' &&
  detail.src === '10.1.1.10' && detail.dst === '93.184.216.34' &&
  detail.srcPort === 40000 && detail.dstPort === 80, detail.layers.join('/'));
record('TCP 标志与摘要', /PSH/.test(detail.tcp.flags) && /ACK/.test(detail.tcp.flags) &&
  /GET \/index\.html/.test(detail.info), JSON.stringify({ flags: detail.tcp.flags, info: detail.info }));

const dnsFrame = udp4({ srcPort: 40000, dstPort: 53, payload: dnsQuery('example.test') });
const dnsDetail = ANALYSIS.dissectFrame(dnsFrame, { id: 99 });
record('DNS 查询解析问题名与记录类型', dnsDetail.proto === 'DNS' && dnsDetail.protoClass === 'udp' &&
  dnsDetail.layers.join('/') === 'Ethernet/IPv4/UDP/DNS' &&
  /Standard query 0x1234 A example\.test/.test(dnsDetail.info), JSON.stringify({ layers: dnsDetail.layers, info: dnsDetail.info }));

const v6 = ANALYSIS.dissectFrame(ipv6(6, tcp({ srcPort: 12345, dstPort: 443 }), '2001:db8::1', '2001:db8::2'), { id: 100 });
record('IPv6 地址压缩与 TCP 端口', v6.src === '2001:db8::1' && v6.dst === '2001:db8::2' &&
  v6.srcPort === 12345 && v6.dstPort === 443, JSON.stringify({ src: v6.src, dst: v6.dst }));

/* ----------------------------------------------------------- display filter */

const result = ANALYSIS.analyze(items, { filter: '', top: 10 });
record('分析总数与匹配数', result.total === 6 && result.matched === 6, JSON.stringify({ total: result.total, matched: result.matched }));
const httpPath = result.hierarchy.find(row => row.path === 'Ethernet/IPv4/TCP/HTTP');
record('协议分层包含 HTTP 子树', !!httpPath && httpPath.packets === 2 && httpPath.depth === 3,
  JSON.stringify(httpPath));
record('Top Talkers 聚合为一条会话', result.talkers.length === 1 && result.talkers[0].packets === 6 &&
  result.talkers[0].proto === 'tcp', JSON.stringify(result.talkers[0]));
record('TCP 流识别客户端与服务端', result.streams.length === 1 &&
  result.streams[0].client.port === 40000 && result.streams[0].server.port === 80 &&
  result.streams[0].packets === 6, JSON.stringify({ client: result.streams[0].client, server: result.streams[0].server }));

const onlyTcp = ANALYSIS.analyze(items, { filter: 'tcp port 80', top: 10 });
record('过滤器 tcp port 80 匹配全部报文', onlyTcp.matched === 6 && onlyTcp.filterParsed === true,
  JSON.stringify({ matched: onlyTcp.matched, parsed: onlyTcp.filterParsed }));
const onlyHost = ANALYSIS.analyze(items, { filter: 'src host 10.1.1.10', top: 10 });
record('过滤器 src host 只匹配客户端发出的报文', onlyHost.matched === 3, 'matched=' + onlyHost.matched);
const onlyUdp = ANALYSIS.analyze(items, { filter: 'udp', top: 10 });
record('过滤器 udp 不匹配 TCP 会话', onlyUdp.matched === 0, 'matched=' + onlyUdp.matched);
const broken = ANALYSIS.analyze(items, { filter: 'tcp &&', top: 10 });
record('非法表达式降级为子串并报告原因', broken.filterParsed === false && broken.filterError.length > 0,
  JSON.stringify({ parsed: broken.filterParsed, error: broken.filterError }));

record('独立过滤器支持复合条件', (() => {
  const compiled = FILTER.compile('tcp port 443 && host 10.0.0.1');
  return compiled.test({ src: '10.0.0.1', dst: '10.0.0.2', proto: 'TCP', protoClass: 'tcp', srcPort: 5555, dstPort: 443, len: 60, info: '' }) &&
    !compiled.test({ src: '10.0.0.9', dst: '10.0.0.2', proto: 'TCP', protoClass: 'tcp', srcPort: 5555, dstPort: 443, len: 60, info: '' });
})());

record('len 非法比较符在编译阶段报告错误', (() => {
  const compiled = FILTER.compile('len ~ 60');
  return compiled.parsed === false && /len 比较符/.test(compiled.error);
})());
record('len 合法比较符正常工作', (() => {
  const compiled = FILTER.compile('len >= 60');
  return compiled.test({ len: 60 }) && !compiled.test({ len: 59 });
})());

/* --------------------------------------------------------------- stream */

const stream = ANALYSIS.follow(items, result.streams[0].key);
record('跟随流按序列号重组乱序响应', stream.serverText.indexOf('<html>hello</html>') >= 0,
  JSON.stringify(stream.serverText));
record('跟随流保留请求文本', stream.clientText.indexOf('GET /index.html HTTP/1.1') >= 0 &&
  stream.clientText.indexOf('Host: example.test') >= 0, JSON.stringify(stream.clientText.slice(0, 80)));
record('跟随流统计收发字节', stream.clientBytes === request.length &&
  stream.serverBytes === responseHead.length + body.length,
  JSON.stringify({ client: stream.clientBytes, server: stream.serverBytes }));

const overlap = ANALYSIS.reassemble([
  { seq: 10, data: Buffer.from('ABCD') },
  { seq: 12, data: Buffer.from('CDEF') }
], 1024).toString();
record('重组丢弃重叠片段', overlap === 'ABCDEF', overlap);
const gap = ANALYSIS.reassemble([
  { seq: 10, data: Buffer.from('AB') },
  { seq: 16, data: Buffer.from('GH') }
], 1024).toString();
record('重组缺口以点补齐', gap === 'AB....GH', gap);

/* --------------------------------------------------------------- objects */

record('提取一个 HTTP 对象', result.objects.length === 1 &&
  result.objects[0].method === 'GET' && result.objects[0].path === '/index.html' &&
  result.objects[0].status === 200 && result.objects[0].length === 18 &&
  result.objects[0].filename === 'index.html', JSON.stringify(result.objects[0]));
const object = ANALYSIS.objectData(items, result.objects[0].id);
record('对象正文可导出且内容正确', Buffer.from(object.base64, 'base64').toString() === '<html>hello</html>' &&
  object.contentType.indexOf('text/html') === 0, object.contentType);

/* ------------------------------------------------------------ edge cases */

record('空缓冲区分析不抛错', (() => {
  const empty = ANALYSIS.analyze([], {});
  return empty.total === 0 && empty.matched === 0 && empty.hierarchy.length === 0;
})());
record('无 TCP 的抓包没有流与对象', (() => {
  const udpOnly = ANALYSIS.analyze([{ id: 1, tsMillis: base, frame: dnsFrame }], {});
  return udpOnly.streams.length === 0 && udpOnly.objects.length === 0;
})());
record('安全文件名去掉路径与控制字符', ANALYSIS.safeFilename('..\\evil/na?me.txt', 'fallback.bin') === 'na_me.txt',
  ANALYSIS.safeFilename('..\\evil/na?me.txt', 'fallback.bin'));

console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} pcap analysis checks`);
if (failed) process.exit(1);
