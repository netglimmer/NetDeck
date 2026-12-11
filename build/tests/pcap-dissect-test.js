'use strict';
/* Wireshark-parity dissection: top-layer protocol names (ISAKMP / NTP / DHCP /
   QUIC / TLS versions …), Info-column summaries and row coloring keys. */

const path = require('node:path');
const PCAP = require(path.resolve(__dirname, '../../netdeck/desktop/real/pcap.js'));
const ANALYSIS = require(path.resolve(__dirname, '../../netdeck/desktop/real/pcap-analysis.js'));
const FILTER = require(path.resolve(__dirname, '../../netdeck/js/pcap-filter.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}

function ether(payload, etherType) {
  const header = Buffer.alloc(14);
  header.writeUInt16BE(etherType, 12);
  return Buffer.concat([header, payload]);
}
function ipv4(proto, payload, src, dst, ttl) {
  const header = Buffer.alloc(20);
  header[0] = 0x45;
  header.writeUInt16BE(20 + payload.length, 2);
  header[8] = ttl == null ? 64 : ttl;
  header[9] = proto;
  src.split('.').forEach((part, i) => { header[12 + i] = Number(part); });
  dst.split('.').forEach((part, i) => { header[16 + i] = Number(part); });
  return Buffer.concat([header, payload]);
}
function udp(srcPort, dstPort, payload) {
  const header = Buffer.alloc(8);
  header.writeUInt16BE(srcPort, 0);
  header.writeUInt16BE(dstPort, 2);
  header.writeUInt16BE(8 + payload.length, 4);
  return Buffer.concat([header, payload]);
}
function udpFrame(srcPort, dstPort, payload, src, dst) {
  return ether(ipv4(17, udp(srcPort, dstPort, payload), src || '10.1.1.10', dst || '10.1.1.1'), 0x0800);
}
function tcpFrame(options) {
  const opts = options || {};
  const header = Buffer.alloc(20);
  header.writeUInt16BE(opts.srcPort || 40000, 0);
  header.writeUInt16BE(opts.dstPort || 80, 2);
  header.writeUInt32BE(opts.seq || 0, 4);
  header.writeUInt32BE(opts.ack || 0, 8);
  header[12] = opts.dataOffset == null ? 0x50 : (opts.dataOffset / 4) << 4;
  header[13] = opts.flags == null ? 0x18 : opts.flags;
  header.writeUInt16BE(65535, 14);
  const segment = Buffer.concat([header, opts.options || Buffer.alloc(0), opts.payload || Buffer.alloc(0)]);
  return ether(ipv4(6, segment, opts.src || '10.1.1.10', opts.dst || '93.184.216.34'), 0x0800);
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
function ipv6Frame(proto, payload, src, dst) {
  const header = Buffer.alloc(40);
  header[0] = 0x60;
  header.writeUInt16BE(payload.length, 4);
  header[6] = proto;
  header[7] = 64;
  ipv6Bytes(src).copy(header, 8);
  ipv6Bytes(dst).copy(header, 24);
  return ether(Buffer.concat([header, payload]), 0x86dd);
}
function dissect(frame, ctx) {
  return PCAP.dissectEthernet(frame, 1700000000000, 1, ctx);
}

/* ------------------------------------------------------------ ISAKMP/IKE */

const isakmpMain = Buffer.alloc(28);
isakmpMain[18] = 2;
const main = dissect(udpFrame(500, 500, isakmpMain, '10.1.1.10', '10.1.1.30'));
record('ISAKMP 主模式顶层协议名', main.proto === 'ISAKMP' && main.info === 'Identity Protection (Main Mode)', main.proto + ' | ' + main.info);
const isakmpQuick = Buffer.alloc(28);
isakmpQuick[18] = 32;
record('ISAKMP 快速模式', dissect(udpFrame(500, 500, isakmpQuick)).info === 'Quick Mode');
const espPayload = Buffer.alloc(32);
espPayload.writeUInt32BE(0x12345678, 0);
const esp = dissect(udpFrame(4500, 4500, espPayload));
record('NAT-T 4500 非零标记识别为 ESP', esp.proto === 'ESP' && esp.info === 'ESP (SPI=0x12345678)', esp.proto + ' | ' + esp.info);
record('NAT-T Keepalive', dissect(udpFrame(4500, 4500, Buffer.from([0xff]))).info === 'NAT-T Keepalive');

/* ------------------------------------------------------------------ NTP */

const ntpClient = Buffer.alloc(48);
ntpClient[0] = (4 << 3) | 3;
record('NTPv4 客户端', dissect(udpFrame(123, 123, ntpClient)).info === 'NTPv4 client');
const ntpServer = Buffer.alloc(48);
ntpServer[0] = (4 << 3) | 4;
ntpServer[1] = 2;
record('NTPv4 服务端含 stratum', dissect(udpFrame(123, 123, ntpServer)).info === 'NTPv4 server, stratum 2');

/* ----------------------------------------------------------------- DHCP */

function dhcpPayload(type, xid) {
  const payload = Buffer.alloc(244);
  payload[0] = type === 2 || type === 5 ? 2 : 1;
  payload.writeUInt32BE(xid, 4);
  payload.writeUInt32BE(0x63825363, 236);
  payload[240] = 53; payload[241] = 1; payload[242] = type;
  payload[243] = 255;
  return payload;
}
const discover = dissect(udpFrame(68, 67, dhcpPayload(1, 0x3f21a8c0), '0.0.0.0', '255.255.255.255'));
record('DHCP Discover 摘要与事务 ID', discover.proto === 'DHCP' && discover.info === 'DHCP Discover - Transaction ID 0x3f21a8c0' && discover.colorKey === 'dhcp', discover.info);
record('DHCP Offer', dissect(udpFrame(67, 68, dhcpPayload(2, 0x3f21a8c0))).info === 'DHCP Offer - Transaction ID 0x3f21a8c0');
record('DHCP ACK', dissect(udpFrame(67, 68, dhcpPayload(5, 1))).info === 'DHCP ACK - Transaction ID 0x00000001');

/* ------------------------------------------------------------------ DNS */

function dnsQuery(name, id) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = String(name).split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header].concat(labels, [Buffer.from([0]), tail]));
}
const query = dissect(udpFrame(52344, 53, dnsQuery('www.example.com', 0x5a21)));
record('DNS 查询 Wireshark 摘要', query.proto === 'DNS' && query.info === 'Standard query 0x5a21 A www.example.com' && query.colorKey === 'dns', query.info);
const answer = dnsQuery('www.example.com', 0x5a21);
answer.writeUInt16BE(0x8180, 2);
answer.writeUInt16BE(1, 6);
const rr = Buffer.concat([Buffer.from([0xc0, 0x0c]), (() => { const b = Buffer.alloc(10); b.writeUInt16BE(1, 0); b.writeUInt16BE(1, 2); b.writeUInt32BE(300, 4); b.writeUInt16BE(4, 8); return b; })(), Buffer.from([93, 184, 216, 34])]);
const response = dissect(udpFrame(53, 52344, Buffer.concat([answer, rr])));
record('DNS 响应带回答地址', /Standard query response 0x5a21 A www\.example\.com A 93\.184\.216\.34/.test(response.info), response.info);

/* ------------------------------------------------------- SNMP/STUN/TFTP */

const snmp = Buffer.concat([Buffer.from([0x30, 17, 0x02, 0x01, 0x00, 0x04, 0x06]), Buffer.from('public'), Buffer.from([0xa0, 4, 0x02, 0x01, 0x01, 0x02])]);
record('SNMP get-request', dissect(udpFrame(50000, 161, snmp)).info === 'get-request');
const stun = Buffer.alloc(20);
stun.writeUInt16BE(0x0001, 0);
stun.writeUInt32BE(0x2112a442, 4);
record('STUN Binding Request', dissect(udpFrame(54320, 3478, stun)).info === 'Binding Request');
const tftp = Buffer.concat([Buffer.from([0, 1]), Buffer.from('test.bin\0octet\0')]);
record('TFTP 读请求含文件名', dissect(udpFrame(50000, 69, tftp)).info === 'Read Request, File: test.bin, Transfer type: octet');
const syslog = dissect(udpFrame(514, 514, Buffer.from('<13>Nov 20 11:00:00 host netdeck: link up')));
record('Syslog 文本摘要', syslog.proto === 'SYSLOG' && /link up/.test(syslog.info), syslog.proto);

/* ----------------------------------------------------------------- QUIC */

const quicInitial = Buffer.alloc(24);
quicInitial[0] = 0xc0;
quicInitial.writeUInt32BE(1, 1);
quicInitial[5] = 8;
record('QUIC Initial', dissect(udpFrame(54211, 443, quicInitial)).info === 'Initial');
const quicShort = Buffer.alloc(24);
quicShort[0] = 0x40;
record('QUIC Protected Payload', dissect(udpFrame(54211, 443, quicShort)).info === 'Protected Payload');

/* ------------------------------------------------------------------ TLS */

function u16(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; }
function tlsClientHello(sni, with13) {
  const exts = [];
  if (with13) {
    const body = Buffer.from([2, 0x03, 0x04]);
    exts.push(Buffer.concat([u16(0x002b), u16(body.length), body]));
  }
  if (sni) {
    const name = Buffer.from(sni, 'latin1');
    const entry = Buffer.concat([Buffer.from([0]), u16(name.length), name]);
    const body = Buffer.concat([u16(entry.length), entry]);
    exts.push(Buffer.concat([u16(0), u16(body.length), body]));
  }
  const extBlock = Buffer.concat(exts);
  const handshakeBody = Buffer.concat([
    Buffer.from([0x03, 0x03]), Buffer.alloc(32, 7), Buffer.from([0]),
    Buffer.from([0x00, 0x02, 0x13, 0x01]), Buffer.from([0x01, 0x00]),
    u16(extBlock.length), extBlock
  ]);
  const hs = Buffer.concat([Buffer.from([0x01]), Buffer.from([0, (handshakeBody.length >> 8) & 255, handshakeBody.length & 255]), handshakeBody]);
  return Buffer.concat([Buffer.from([0x16, 0x03, 0x01]), u16(hs.length), hs]);
}
const ctx = { tls: new Map() };
const hello13 = dissect(tcpFrame({ srcPort: 50128, dstPort: 443, payload: tlsClientHello('api.example.com', true) }), ctx);
record('TLSv1.3 ClientHello 识别 supported_versions 与 SNI', hello13.proto === 'TLSv1.3' && hello13.info === 'Client Hello · SNI=api.example.com' && hello13.colorKey === 'tls', hello13.proto + ' | ' + hello13.info);
const appData = Buffer.concat([Buffer.from([0x17, 0x03, 0x03]), u16(16), Buffer.alloc(16, 9)]);
const app13 = dissect(tcpFrame({ srcPort: 443, dstPort: 50128, src: '93.184.216.34', dst: '10.1.1.10', payload: appData }), ctx);
record('Application Data 沿用流内协商的 TLSv1.3', app13.proto === 'TLSv1.3' && app13.info === 'Application Data', app13.proto);
const hello12 = dissect(tcpFrame({ srcPort: 50129, dstPort: 443, payload: tlsClientHello('old.example.com', false) }));
record('无 supported_versions 时按记录版本 TLSv1.2', hello12.proto === 'TLSv1.2', hello12.proto);
const appNoCtx = dissect(tcpFrame({ srcPort: 443, dstPort: 50130, payload: appData }));
record('无握手上下文时 Application Data 按记录版本', appNoCtx.proto === 'TLSv1.2' && appNoCtx.info === 'Application Data', appNoCtx.proto);

/* ------------------------------------------------------------- TCP/ICMP */

const synOptions = Buffer.from([2, 4, 0x05, 0xb4, 4, 2, 3, 3, 0, 1, 1, 8, 10, 0, 0, 0x01, 0x02, 0, 0, 0, 0]);
const syn = dissect(tcpFrame({ srcPort: 52346, dstPort: 80, flags: 0x02, dataOffset: 20 + synOptions.length, options: synOptions }));
record('SYN 摘要含 MSS/SACK_PERM/WS 选项', syn.proto === 'TCP' && /MSS=1460/.test(syn.info) && /SACK_PERM/.test(syn.info) && /WS=1/.test(syn.info) && syn.colorKey === 'synfin', syn.info);
const rst = dissect(tcpFrame({ srcPort: 80, dstPort: 52346, flags: 0x14, src: '93.184.216.34', dst: '10.1.1.10' }));
record('RST 行着色键', rst.colorKey === 'rst' && /\[RST, ACK\]/.test(rst.info), rst.info);
const http = dissect(tcpFrame({ srcPort: 52346, dstPort: 80, payload: Buffer.from('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n') }));
record('HTTP 请求顶层协议与着色', http.proto === 'HTTP' && http.info === 'GET / HTTP/1.1' && http.colorKey === 'http', http.info);

const echo = Buffer.alloc(16);
echo[0] = 8;
echo.writeUInt16BE(1, 4);
echo.writeUInt16BE(1, 6);
const ping = dissect(ether(ipv4(1, echo, '10.1.1.10', '10.1.1.1', 64), 0x0800));
record('ICMP Echo Wireshark 摘要', ping.proto === 'ICMP' && ping.info === 'Echo (ping) request  id=0x0001, seq=1/256, ttl=64' && ping.colorKey === 'icmp', ping.info);
const unreach = Buffer.alloc(8);
unreach[0] = 3; unreach[1] = 3;
record('ICMP 端口不可达', dissect(ether(ipv4(1, unreach, '10.1.1.1', '10.1.1.10'), 0x0800)).info === 'Destination unreachable (Port unreachable)');

/* ------------------------------------------------------------ ARP/IGMP */

const arp = Buffer.alloc(28);
arp.writeUInt16BE(1, 0); arp.writeUInt16BE(0x0800, 2);
arp[4] = 6; arp[5] = 4; arp.writeUInt16BE(1, 6);
Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01]).copy(arp, 8);
Buffer.from([10, 1, 1, 10]).copy(arp, 14);
Buffer.from([10, 1, 1, 1]).copy(arp, 24);
const arpPacket = dissect(ether(arp, 0x0806));
record('ARP 请求摘要不带冗余 MAC 后缀', arpPacket.proto === 'ARP' && arpPacket.info === 'Who has 10.1.1.1? Tell 10.1.1.10' && arpPacket.colorKey === 'arp', arpPacket.info);

const igmp = Buffer.alloc(8);
igmp[0] = 0x16;
Buffer.from([239, 1, 1, 1]).copy(igmp, 4);
const igmpPacket = dissect(ether(ipv4(2, igmp, '10.1.1.10', '239.1.1.1'), 0x0800));
record('IGMPv2 成员报告', igmpPacket.proto === 'IGMP' && igmpPacket.info === 'Membership Report group 239.1.1.1', igmpPacket.proto + ' | ' + igmpPacket.info);

/* ----------------------------------------------------------------- SMB2 */

const smb = Buffer.alloc(72);
smb[0] = 0xfe;
smb.write('SMB', 1, 'latin1');
smb.writeUInt16LE(64, 4);
smb.writeUInt16LE(0, 12);
smb.writeUInt32LE(0, 16);
const smbPacket = dissect(tcpFrame({ srcPort: 50210, dstPort: 445, payload: smb }));
record('SMB2 Negotiate Request', smbPacket.proto === 'SMB2' && smbPacket.info === 'Negotiate Protocol Request', smbPacket.proto + ' | ' + smbPacket.info);

/* --------------------------------------------------------------- ICMPv6 */

const ns = Buffer.alloc(24);
ns[0] = 135;
ipv6Bytes('2001:db8::1').copy(ns, 8);
const nsPacket = dissect(ipv6Frame(58, ns, 'fe80::1', 'ff02::1:ff00:1'));
record('ICMPv6 邻居请求含目标地址', nsPacket.proto === 'ICMPv6' && nsPacket.info === 'Neighbor Solicitation for 2001:db8::1' && nsPacket.colorKey === 'icmp', nsPacket.proto + ' | ' + nsPacket.info);

/* -------------------------------------------------------- filter + pcap */

record('显示过滤 isakmp/ntp/quic 命中新协议', FILTER.compile('isakmp').test(main) && FILTER.compile('ntp').test(dissect(udpFrame(123, 123, ntpClient))) && FILTER.compile('quic').test(dissect(udpFrame(54211, 443, quicInitial))));
record('显示过滤 tls 命中 TLSv1.3', FILTER.compile('tls').test(hello13));
const roundTrip = PCAP.parsePcap(PCAP.writePcap([main, discover, hello13]));
record('pcap 导出/导入保留协议名与着色', roundTrip.length === 3 && roundTrip[0].proto === 'ISAKMP' && roundTrip[1].proto === 'DHCP' && roundTrip[2].proto === 'TLSv1.3' && roundTrip[0].colorKey === 'udp', JSON.stringify(roundTrip.map(p => p.proto)));

console.log('\n' + (failed ? 'PCAP_DISSECT_TESTS_FAILED ' + failed + '/' + total : 'PCAP_DISSECT_TESTS_PASSED ' + total));
process.exit(failed ? 1 : 0);