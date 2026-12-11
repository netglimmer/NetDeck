/* NetDeck — Ethernet / IPv4 frame builder shared by the UI preview and the
   desktop sender. The same byte layout is used for the live preview and the
   actual pcap_sendpacket call, so what you see is what is transmitted. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IPOP_FRAME = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function parseIp(value) {
    const m = String(value == null ? '' : value).trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const p = m.slice(1).map(Number);
    return p.every(n => n >= 0 && n <= 255) ? p : null;
  }
  function ipBytes(value, fallback) {
    return parseIp(value) || fallback || [0, 0, 0, 0];
  }
  /* 统一 MAC 写法：接受 6C-1F-F7-64-33-9F、6C:1F:F7:64:33:9F、
     6C1F-F764-339F 与裸 12 位十六进制；输出大写短横线格式。 */
  function normalizeMac(value) {
    const clean = String(value == null ? '' : value).trim().toUpperCase().replace(/[\s:-]/g, '');
    if (!/^[0-9A-F]{12}$/.test(clean)) return '';
    return clean.match(/.{2}/g).join('-');
  }
  function macBytes(value, fallback) {
    if (Array.isArray(value) && value.length === 6 && value.every(n => Number.isFinite(Number(n)))) {
      return value.slice(0, 6).map(n => Math.max(0, Math.min(255, parseInt(n, 10) || 0)));
    }
    const text = normalizeMac(value) || normalizeMac(fallback) || 'FF-FF-FF-FF-FF-FF';
    return text.split('-').map(x => parseInt(x, 16) & 255);
  }
  function number(value, fallback, min, max) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  function asciiBytes(text) {
    return Array.from(new TextEncoder().encode(String(text == null ? '' : text)));
  }
  function hexBytes(text) {
    const clean = String(text || '').replace(/[^0-9a-fA-F]/g, '');
    const out = [];
    for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
    return out;
  }
  function payloadBytes(payload, mode) {
    const raw = mode === 'HEX' || mode === 'hex' ? hexBytes(payload) : asciiBytes(payload);
    return raw.slice(0, 1024);
  }
  function checksum(bytes) {
    let sum = 0;
    for (let i = 0; i < bytes.length; i += 2) {
      sum += (bytes[i] << 8) + (i + 1 < bytes.length ? bytes[i + 1] : 0);
      sum = (sum & 0xffff) + (sum >>> 16);
    }
    while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
    return (~sum) & 0xffff;
  }
  function push16(out, value) {
    out.push((value >>> 8) & 255, value & 255);
  }
  function push32(out, value) {
    out.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
  }

  const TEMPLATE_PROTO = { ip: 0, icmp: 1, igmp: 2, tcp: 6, udp: 17 };

  function ethernetHeader(srcMac, dstMac, etherType) {
    return macBytes(dstMac).concat(macBytes(srcMac), [(etherType >> 8) & 255, etherType & 255]);
  }
  /* IPv4 组播帧的目的 MAC 由组地址决定：01-00-5E + 组地址的低 23 位（最高位清零）。
     这是交换机/网卡做组播过滤的唯一依据，写死成一个固定值会让报文在二层就被丢掉：
     上层根本收不到，而发送界面照样把它计入“已发送”。 */
  function multicastMac(groupBytes) {
    const g = groupBytes && groupBytes.length === 4 ? groupBytes : [239, 255, 255, 250];
    return [0x01, 0x00, 0x5e, g[1] & 0x7f, g[2], g[3]];
  }
  function multicastMacText(groupIp) {
    return multicastMac(parseIp(groupIp)).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('-');
  }

  function ipv4Header(fields, proto, payloadLen, options) {
    const src = ipBytes(fields.srcIp);
    const dst = ipBytes(fields.dstIp);
    const opts = options || [];
    /* 选项必须 4 字节对齐，IHL 随之增大，否则路由器按 20 字节头解析就会错位。 */
    const padded = opts.slice();
    while (padded.length % 4) padded.push(0x01);
    const ihl = 5 + padded.length / 4;
    const total = ihl * 4 + payloadLen;
    const id = number(fields.ipId, 0x1a2b, 0, 0xffff);
    const tos = number(fields.tos, 0, 0, 255);
    const ttl = number(fields.ttl, 64, 1, 255);
    const h = [0x40 | ihl, tos];
    push16(h, total);
    push16(h, id);
    /* 默认不分片位是“关闭”：以前写成“除非显式 false 否则一律置 DF”，而界面
       从来没有写过 dontFragment，于是每个手工构造的 IPv4 报文都带着 DF。
       超过 MTU 的负载会被路径上的路由器直接丢弃（并回 ICMP 需要分片），
       用户既看不到原因也无法关闭。现在由字段显式控制，缺省为 0。 */
    push16(h, number(fields.dontFragment, 0, 0, 1) ? 0x4000 : 0);
    h.push(ttl, proto);
    h.push(0, 0);
    h.push.apply(h, src);
    h.push.apply(h, dst);
    h.push.apply(h, padded);
    const sum = checksum(h);
    h[10] = (sum >> 8) & 255;
    h[11] = sum & 255;
    return h;
  }

  function buildArp(fields) {
    fields = fields || {};
    const op = number(fields.op, 1, 1, 2);
    const srcMac = macBytes(fields.srcMac);
    const dstMac = op === 1 ? [255, 255, 255, 255, 255, 255] : macBytes(fields.dstMac, 'FF-FF-FF-FF-FF-FF');
    const srcIp = ipBytes(fields.srcIp);
    const dstIp = ipBytes(fields.dstIp);
    const targetMac = op === 1 ? [0, 0, 0, 0, 0, 0] : macBytes(fields.dstMac, 'FF-FF-FF-FF-FF-FF');
    const arp = [0, 1, 8, 0, 6, 4];
    arp.push(0, op);
    arp.push.apply(arp, srcMac);
    arp.push.apply(arp, srcIp);
    arp.push.apply(arp, targetMac);
    arp.push.apply(arp, dstIp);
    return ethernetHeader(srcMac, dstMac, 0x0806).concat(arp);
  }

  function buildRawMac(fields, payload) {
    fields = fields || {};
    const srcMac = macBytes(fields.srcMac);
    const dstMac = macBytes(fields.dstMac);
    const type = number(fields.etherType, 0x0800, 0, 0xffff);
    const body = payloadBytes(payload, fields.payloadMode);
    return ethernetHeader(srcMac, dstMac, type).concat(body);
  }

  function buildIp(fields, payload) {
    fields = fields || {};
    const body = payloadBytes(payload, fields.payloadMode);
    const proto = number(fields.ipProto, 6, 0, 255);
    const src = macBytes(fields.srcMac);
    const dst = macBytes(fields.dstMac);
    const ip = ipv4Header(fields, proto, body.length);
    return ethernetHeader(src, dst, 0x0800).concat(ip, body);
  }

  function buildIcmp(fields, payload) {
    fields = fields || {};
    const body = payloadBytes(payload, fields.payloadMode);
    const type = number(fields.icmpType, 8, 0, 255);
    const code = number(fields.icmpCode, 0, 0, 255);
    const icmp = [type, code, 0, 0];
    push16(icmp, number(fields.icmpId, 0x0012, 0, 0xffff));
    push16(icmp, number(fields.icmpSeq, 1, 0, 0xffff));
    icmp.push.apply(icmp, body);
    const sum = checksum(icmp);
    icmp[2] = (sum >> 8) & 255;
    icmp[3] = sum & 255;
    const ip = ipv4Header(fields, 1, icmp.length);
    return ethernetHeader(fields.srcMac, fields.dstMac, 0x0800).concat(ip, icmp);
  }

  function pseudoChecksum(srcIp, dstIp, proto, segment) {
    const src = ipBytes(srcIp);
    const dst = ipBytes(dstIp);
    const pseudo = src.concat(dst, [0, proto, (segment.length >> 8) & 255, segment.length & 255]);
    return checksum(pseudo.concat(segment));
  }

  function buildUdp(fields, payload) {
    fields = fields || {};
    const body = payloadBytes(payload, fields.payloadMode);
    const udp = [];
    push16(udp, number(fields.srcPort, 50000, 1, 65535));
    push16(udp, number(fields.dstPort, 5000, 1, 65535));
    push16(udp, 8 + body.length);
    push16(udp, 0);
    udp.push.apply(udp, body);
    const sum = pseudoChecksum(fields.srcIp, fields.dstIp, 17, udp);
    const encoded = sum || 0xffff;
    udp[6] = (encoded >> 8) & 255;
    udp[7] = encoded & 255;
    const ip = ipv4Header(fields, 17, udp.length);
    return ethernetHeader(fields.srcMac, fields.dstMac, 0x0800).concat(ip, udp);
  }

  function flagBits(fields) {
    let bits = 0;
    const flags = Array.isArray(fields.tcpFlags) ? fields.tcpFlags.map(x => String(x).toUpperCase()) : ['SYN'];
    if (flags.includes('FIN')) bits |= 0x01;
    if (flags.includes('SYN')) bits |= 0x02;
    if (flags.includes('RST')) bits |= 0x04;
    if (flags.includes('PSH')) bits |= 0x08;
    if (flags.includes('ACK')) bits |= 0x10;
    if (flags.includes('URG')) bits |= 0x20;
    return bits;
  }

  function buildTcp(fields, payload) {
    fields = fields || {};
    const body = payloadBytes(payload, fields.payloadMode);
    const tcp = [];
    push16(tcp, number(fields.srcPort, 50000, 1, 65535));
    push16(tcp, number(fields.dstPort, 8080, 1, 65535));
    push32(tcp, number(fields.seq, 1, 0, 0xffffffff));
    push32(tcp, number(fields.ack, 0, 0, 0xffffffff));
    tcp.push(5 << 4, 0);
    push16(tcp, number(fields.window, 64240, 0, 0xffff));
    push16(tcp, 0);
    push16(tcp, 0);
    const flags = flagBits(fields);
    tcp[12] = (5 << 4) | ((flags >> 8) & 1);
    tcp[13] = flags & 255;
    tcp.push.apply(tcp, body);
    const sum = pseudoChecksum(fields.srcIp, fields.dstIp, 6, tcp);
    tcp[16] = (sum >> 8) & 255;
    tcp[17] = sum & 255;
    const ip = ipv4Header(fields, 6, tcp.length);
    return ethernetHeader(fields.srcMac, fields.dstMac, 0x0800).concat(ip, tcp);
  }

  function buildIgmp(fields, payload) {
    fields = fields || {};
    const type = number(fields.igmpType, 0x16, 0, 255);
    const group = ipBytes(fields.groupIp, [239, 255, 255, 250]);
    const igmp = [type, 0, 0, 0];
    igmp.push.apply(igmp, group);
    const body = payloadBytes(payload, fields.payloadMode);
    igmp.push.apply(igmp, body);
    const sum = checksum(igmp);
    igmp[2] = (sum >> 8) & 255;
    igmp[3] = sum & 255;
    const ipFields = Object.assign({}, fields, { srcIp: fields.srcIp, dstIp: fields.groupIp || '239.255.255.250', ttl: 1 });
    /* RFC 2113：组播路由器只会把带 Router Alert 选项的 IGMP 交给上层，
       缺了这个选项，报文发出去也不会被组播路由器处理。 */
    const ip = ipv4Header(ipFields, 2, igmp.length, [0x94, 0x04, 0x00, 0x00]);
    /* 目的 MAC 一律按组地址推导，不接受手填值：组播过滤发生在二层，
       用错 MAC 的报文永远不会到达订阅该组的主机。 */
    return ethernetHeader(fields.srcMac, multicastMac(group), 0x0800).concat(ip, igmp);
  }

  function build(template, fields, adapter, payload) {
    fields = fields || {};
    adapter = adapter || {};
    const merged = Object.assign({
      srcMac: adapter.mac,
      srcIp: adapter.ip,
      dstIp: adapter.gateway && adapter.gateway !== '—' ? adapter.gateway : '255.255.255.255',
      payloadMode: fields.payloadMode || 'ASCII'
    }, fields);
    let frame;
    switch (template) {
      case 'arp': frame = buildArp(merged); break;
      case 'mac': frame = buildRawMac(merged, payload); break;
      case 'ip': frame = buildIp(merged, payload); break;
      case 'icmp': frame = buildIcmp(merged, payload); break;
      case 'udp': frame = buildUdp(merged, payload); break;
      case 'tcp': frame = buildTcp(merged, payload); break;
      case 'igmp': frame = buildIgmp(merged, payload); break;
      default: frame = buildArp(merged); break;
    }
    while (frame.length < 60) frame.push(0);
    return new Uint8Array(frame);
  }

  function frameSize(template) {
    const sizes = { arp: 42, mac: 64, ip: 60, icmp: 98, udp: 72, tcp: 74, igmp: 46 };
    return sizes[template] || 60;
  }

  return {
    build,
    parseIp,
    macBytes,
    normalizeMac,
    ipBytes,
    checksum,
    frameSize,
    multicastMac,
    multicastMacText,
    TEMPLATE_PROTO,
    defaults(adapter) {
      const gateway = adapter && adapter.gateway && adapter.gateway !== '—' ? adapter.gateway : '192.168.1.1';
      return {
        arp: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', srcIp: adapter.ip, dstIp: gateway, op: 1 },
        mac: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', etherType: 0x0800 },
        ip: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', srcIp: adapter.ip, dstIp: '8.8.8.8', ttl: 64, ipProto: 6, tos: 0, ipId: 0x1a2b, dontFragment: 0 },
        icmp: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', srcIp: adapter.ip, dstIp: gateway, ttl: 64, icmpType: 8, icmpCode: 0, icmpId: 0x0012, icmpSeq: 1, dontFragment: 0 },
        udp: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', srcIp: adapter.ip, dstIp: gateway, ttl: 64, srcPort: 50000, dstPort: 5000, dontFragment: 0 },
        tcp: { srcMac: adapter.mac, dstMac: 'FF-FF-FF-FF-FF-FF', srcIp: adapter.ip, dstIp: gateway, ttl: 64, srcPort: 50000, dstPort: 8080, seq: 1, ack: 0, window: 64240, tcpFlags: ['SYN'], dontFragment: 0 },
        igmp: { srcMac: adapter.mac, dstMac: multicastMacText('239.255.255.250'), srcIp: adapter.ip, groupIp: '239.255.255.250', ttl: 1, igmpType: 0x16, dontFragment: 0 }
      };
    }
  };
});
