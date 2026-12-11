'use strict';

/* Deep capture analysis: protocol tree, protocol hierarchy, conversations,
   TCP stream reassembly, HTTP object extraction and display filtering.

   Everything here is derived from the bytes the capture engine actually
   received. When a stream is incomplete (snaplen, retransmission gaps) the
   output says so instead of inventing content. */

const { compile } = require('../../js/pcap-filter');

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_OBJECT_BYTES = 2 * 1024 * 1024;
const MAX_OBJECT_TOTAL = 8 * 1024 * 1024;
const MAX_OBJECTS = 100;
const MAX_TEXT = 512 * 1024;

const DNS_TYPES = {
  1: 'A', 2: 'NS', 5: 'CNAME', 6: 'SOA', 12: 'PTR', 15: 'MX',
  16: 'TXT', 28: 'AAAA', 33: 'SRV', 41: 'OPT', 65: 'HTTPS'
};

function macText(buf, offset) {
  const parts = [];
  for (let i = 0; i < 6; i += 1) {
    const value = buf[offset + i];
    parts.push((value == null ? 0 : value).toString(16).padStart(2, '0'));
  }
  return parts.join(':');
}

function ipv4Text(buf, offset) {
  return buf[offset] + '.' + buf[offset + 1] + '.' + buf[offset + 2] + '.' + buf[offset + 3];
}

function ipv6Text(buf, offset) {
  const groups = [];
  for (let i = 0; i < 8; i += 1) groups.push(buf.readUInt16BE(offset + i * 2));
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength) { bestStart = i; bestLength = j - i; }
    i = j;
  }
  if (bestLength < 2) bestStart = -1;
  const parts = [];
  for (let i = 0; i < 8; i += 1) {
    if (i === bestStart) { parts.push(''); i += bestLength - 1; continue; }
    parts.push(groups[i].toString(16));
  }
  let text = parts.join(':');
  if (bestStart >= 0) text = text.replace(':::', '::');
  if (text.indexOf('::') < 0) text = text.replace(/(^|:)(0)(:|$)/, '$1::$3');
  if (bestStart === 0) text = ':' + text;
  if (bestStart + bestLength === 8) text += ':';
  return text;
}

function ipv6Full(buf, offset) {
  const parts = [];
  for (let i = 0; i < 8; i += 1) parts.push(buf.readUInt16BE(offset + i * 2).toString(16));
  return parts.join(':');
}

function flagText(flags) {
  const names = [];
  if (flags & 0x01) names.push('FIN');
  if (flags & 0x02) names.push('SYN');
  if (flags & 0x04) names.push('RST');
  if (flags & 0x08) names.push('PSH');
  if (flags & 0x10) names.push('ACK');
  if (flags & 0x20) names.push('URG');
  if (flags & 0x40) names.push('ECE');
  if (flags & 0x80) names.push('CWR');
  return names.join(', ');
}

function readDnsName(buffer, offset, depth) {
  if (depth > 8) return { name: '', next: offset };
  let pos = offset;
  let name = '';
  let next = offset;
  let jumped = false;
  for (let guard = 0; guard < 128; guard += 1) {
    if (pos >= buffer.length) break;
    const length = buffer[pos];
    if (length === 0) { pos += 1; if (!jumped) next = pos; break; }
    if ((length & 0xc0) === 0xc0) {
      if (pos + 1 >= buffer.length) break;
      const pointer = ((length & 0x3f) << 8) | buffer[pos + 1];
      if (!jumped) next = pos + 2;
      if (pointer >= buffer.length) break;
      const inner = readDnsName(buffer, pointer, depth + 1);
      name += (name ? '.' : '') + inner.name;
      pos = inner.next;
      jumped = true;
      break;
    }
    if (length > 63 || pos + 1 + length > buffer.length) break;
    const label = buffer.subarray(pos + 1, pos + 1 + length).toString('latin1');
    name += (name ? '.' : '') + label;
    pos += 1 + length;
    if (!jumped) next = pos;
  }
  return { name, next };
}

function dnsSummary(buffer) {
  const parsed = dnsParse(buffer);
  if (!parsed) return '';
  let text = 'DNS ' + (parsed.response ? 'response' : 'query');
  if (parsed.name) text += ' ' + (DNS_TYPES[parsed.type] || ('type ' + parsed.type)) + ' ' + parsed.name;
  if (parsed.values.length) text += ' → ' + parsed.values.join(', ');
  return text;
}

/* ---------------------------------------------------- Wireshark-style L7 */

const TLS_RECORD_VERSIONS = { 0x0300: 'SSLv3', 0x0301: 'TLSv1.0', 0x0302: 'TLSv1.1', 0x0303: 'TLSv1.2' };
const TLS_ALERT_DESCRIPTIONS = {
  0: 'Close Notify', 10: 'Unexpected Message', 20: 'Bad Record MAC', 40: 'Handshake Failure',
  42: 'Bad Certificate', 43: 'Unsupported Certificate', 44: 'Certificate Revoked', 45: 'Certificate Expired',
  46: 'Certificate Unknown', 47: 'Illegal Parameter', 48: 'Unknown CA', 49: 'Access Denied',
  50: 'Decode Error', 51: 'Decrypt Error', 70: 'Protocol Version', 71: 'Insufficient Security',
  80: 'Internal Error', 90: 'User Canceled', 100: 'No Renegotiation', 110: 'Unsupported Extension',
  112: 'Unrecognized Name', 116: 'Certificate Required'
};
const TLS_HANDSHAKE_TYPES = {
  0: 'Hello Request', 1: 'Client Hello', 2: 'Server Hello', 4: 'New Session Ticket',
  11: 'Certificate', 12: 'Server Key Exchange', 13: 'Certificate Request', 14: 'Server Hello Done',
  15: 'Certificate Verify', 16: 'Client Key Exchange', 20: 'Finished'
};

function tlsExtensionVersion(buffer, pos, end, isServerHello) {
  while (pos + 4 <= end) {
    const type = buffer.readUInt16BE(pos);
    const length = buffer.readUInt16BE(pos + 2);
    if (type === 0x002b && pos + 4 + length <= end) {
      if (isServerHello) {
        if (length >= 2 && buffer.readUInt16BE(pos + 4) === 0x0304) return 'TLSv1.3';
      } else {
        const listEnd = Math.min(end, pos + 4 + length);
        for (let p = pos + 5; p + 1 < listEnd; p += 2) {
          if (buffer.readUInt16BE(p) === 0x0304) return 'TLSv1.3';
        }
      }
    }
    pos += 4 + length;
  }
  return '';
}

function tlsClientHelloWalk(buffer) {
  const result = { sni: '', version: '', legacyVersion: '' };
  try {
    /* ClientHello 记录头常写 0x0301 兼容值，Wireshark 以握手内 client_version 为准。 */
    result.legacyVersion = TLS_RECORD_VERSIONS[buffer.readUInt16BE(9)] || '';
    let pos = 5 + 4 + 2 + 32;
    if (pos >= buffer.length) return result;
    pos += 1 + buffer[pos];
    if (pos + 2 > buffer.length) return result;
    const suites = buffer.readUInt16BE(pos); pos += 2 + suites;
    if (pos >= buffer.length) return result;
    pos += 1 + buffer[pos];
    if (pos + 2 > buffer.length) return result;
    const extensionsEnd = Math.min(buffer.length, pos + 2 + buffer.readUInt16BE(pos));
    pos += 2;
    result.version = tlsExtensionVersion(buffer, pos, extensionsEnd, false);
    while (pos + 4 <= extensionsEnd) {
      const type = buffer.readUInt16BE(pos);
      const length = buffer.readUInt16BE(pos + 2);
      if (type === 0 && pos + 4 + length <= buffer.length) {
        let p = pos + 4 + 2;
        if (p + 3 <= buffer.length) {
          const nameLength = buffer.readUInt16BE(p + 1);
          if (p + 3 + nameLength <= buffer.length) result.sni = buffer.subarray(p + 3, p + 3 + nameLength).toString('latin1');
        }
      }
      pos += 4 + length;
    }
  } catch { /* 截断的 ClientHello 只保留已解出的部分 */ }
  return result;
}

function tlsServerHelloVersion(buffer) {
  try {
    let pos = 5 + 4 + 2 + 32;
    if (pos >= buffer.length) return '';
    pos += 1 + buffer[pos];
    if (pos + 2 > buffer.length) return '';
    pos += 2 + buffer.readUInt16BE(pos);
    if (pos >= buffer.length) return '';
    pos += 1;
    if (pos + 2 > buffer.length) return '';
    const extensionsEnd = Math.min(buffer.length, pos + 2 + buffer.readUInt16BE(pos));
    return tlsExtensionVersion(buffer, pos + 2, extensionsEnd, true);
  } catch { return ''; }
}

function tlsStreamKey(detail) {
  const a = detail.src + ':' + detail.srcPort;
  const b = detail.dst + ':' + detail.dstPort;
  return a <= b ? a + '<>' + b : b + '<>' + a;
}

/* ctx（可选）记住每条流协商出的 TLS 版本：Application Data 记录头永远写
   0x0303，只有跟踪握手才能像 Wireshark 一样区分 TLSv1.2 / TLSv1.3。 */
function tlsInfo(payload, ctx, streamKey) {
  const buffer = payload || Buffer.alloc(0);
  if (buffer.length < 6) return { proto: 'TLS', info: 'TLS (truncated)' };
  const record = buffer[0];
  const recordVersion = TLS_RECORD_VERSIONS[buffer.readUInt16BE(1)] || 'TLS';
  const remember = version => {
    if (ctx && ctx.tls && streamKey && version) {
      if (ctx.tls.size > 4096) ctx.tls.clear();
      ctx.tls.set(streamKey, version);
    }
    return version;
  };
  if (record === 0x17) {
    const negotiated = ctx && ctx.tls && streamKey ? ctx.tls.get(streamKey) : '';
    return { proto: negotiated || recordVersion, info: 'Application Data' };
  }
  if (record === 0x14) return { proto: recordVersion, info: 'Change Cipher Spec' };
  if (record === 0x15) {
    const level = buffer[5] === 2 ? 'Fatal' : 'Warning';
    const description = TLS_ALERT_DESCRIPTIONS[buffer[6]] || ('Description ' + buffer[6]);
    return { proto: recordVersion, info: 'Alert (Level: ' + level + ', Description: ' + description + ')' };
  }
  if (record === 0x16) {
    const handshake = buffer[5];
    if (handshake === 1) {
      const walk = tlsClientHelloWalk(buffer);
      const version = remember(walk.version || walk.legacyVersion || recordVersion);
      return { proto: version, info: 'Client Hello' + (walk.sni ? ' · SNI=' + walk.sni : ''), sni: walk.sni };
    }
    if (handshake === 2) {
      const version = remember(tlsServerHelloVersion(buffer) || recordVersion);
      return { proto: version, info: 'Server Hello' };
    }
    const negotiated = ctx && ctx.tls && streamKey ? ctx.tls.get(streamKey) : '';
    return { proto: negotiated || recordVersion, info: TLS_HANDSHAKE_TYPES[handshake] || ('Handshake ' + handshake) };
  }
  return { proto: recordVersion, info: 'TLS record 0x' + record.toString(16) };
}

function tlsSummary(payload) {
  return tlsInfo(payload).info;
}

function isakmpInfo(payload, port) {
  let buffer = payload || Buffer.alloc(0);
  if (port === 4500) {
    if (buffer.length === 1 && buffer[0] === 0xff) return { proto: 'ISAKMP', info: 'NAT-T Keepalive' };
    if (buffer.length >= 4 && buffer.readUInt32BE(0) !== 0) {
      return { proto: 'ESP', info: 'ESP (SPI=0x' + buffer.readUInt32BE(0).toString(16).padStart(8, '0') + ')' };
    }
    if (buffer.length >= 4) buffer = buffer.subarray(4);
  }
  if (buffer.length < 28) return { proto: 'ISAKMP', info: 'ISAKMP (truncated)' };
  const exchange = buffer[18];
  const names = {
    1: 'Base', 2: 'Identity Protection (Main Mode)', 3: 'Authentication Only',
    4: 'Aggressive', 5: 'Informational', 32: 'Quick Mode', 33: 'New Group Mode'
  };
  return { proto: 'ISAKMP', info: names[exchange] || ('Exchange type ' + exchange) };
}

function ntpInfo(payload) {
  if (!payload || payload.length < 4) return { proto: 'NTP', info: 'NTP (truncated)' };
  const first = payload[0];
  const version = (first >> 3) & 7;
  const mode = first & 7;
  const modes = { 1: 'symmetric active', 2: 'symmetric passive', 3: 'client', 4: 'server', 5: 'broadcast', 6: 'control', 7: 'private' };
  let info = 'NTPv' + (version || 3) + ' ' + (modes[mode] || ('mode ' + mode));
  if (mode === 4 && payload.length >= 2) info += ', stratum ' + payload[1];
  return { proto: 'NTP', info };
}

function dhcpInfo(payload) {
  if (!payload || payload.length < 240) return { proto: 'DHCP', info: 'DHCP (truncated)' };
  const xid = '0x' + payload.readUInt32BE(4).toString(16).padStart(8, '0');
  let messageType = 0;
  if (payload.length > 240 && payload.readUInt32BE(236) === 0x63825363) {
    let pos = 240;
    while (pos < payload.length) {
      const code = payload[pos];
      if (code === 255) break;
      if (code === 0) { pos += 1; continue; }
      if (pos + 1 >= payload.length) break;
      const length = payload[pos + 1];
      if (code === 53 && length >= 1 && pos + 2 < payload.length) { messageType = payload[pos + 2]; break; }
      pos += 2 + length;
    }
  }
  const names = { 1: 'Discover', 2: 'Offer', 3: 'Request', 4: 'Decline', 5: 'ACK', 6: 'NAK', 7: 'Release', 8: 'Inform' };
  const fallback = payload[0] === 2 ? 'Reply' : 'Request';
  return { proto: 'DHCP', info: 'DHCP ' + (names[messageType] || fallback) + ' - Transaction ID ' + xid };
}

function snmpInfo(payload) {
  if (!payload || payload.length < 12 || payload[0] !== 0x30) return null;
  let pos = 2;
  if (payload[pos] !== 0x02) return null;
  const versionLength = payload[pos + 1];
  const version = payload[pos + 2];
  pos += 2 + versionLength;
  if (version === 3) return { proto: 'SNMP', info: 'SNMPv3 message' };
  if (payload[pos] !== 0x04) return null;
  pos += 2 + payload[pos + 1];
  if (pos >= payload.length) return null;
  const names = {
    0xa0: 'get-request', 0xa1: 'get-next-request', 0xa2: 'get-response', 0xa3: 'set-request',
    0xa4: 'trap', 0xa5: 'get-bulk-request', 0xa6: 'inform-request', 0xa7: 'trap', 0xa8: 'report'
  };
  return { proto: 'SNMP', info: names[payload[pos]] || 'SNMP' };
}

function stunInfo(payload) {
  if (!payload || payload.length < 20) return null;
  const names = {
    0x0001: 'Binding Request', 0x0101: 'Binding Success Response', 0x0111: 'Binding Error Response',
    0x0003: 'Allocate Request', 0x0103: 'Allocate Success Response', 0x0113: 'Allocate Error Response',
    0x0004: 'Refresh Request', 0x0104: 'Refresh Success Response', 0x0006: 'CreatePermission Request',
    0x0008: 'ChannelBind Request', 0x0016: 'Send Indication', 0x0017: 'Data Indication'
  };
  const type = payload.readUInt16BE(0);
  if (payload.readUInt32BE(4) === 0x2112a442) return { proto: 'STUN', info: names[type] || ('STUN type 0x' + type.toString(16)) };
  if (type === 0x0001 || type === 0x0101 || type === 0x0111) return { proto: 'CLASSIC-STUN', info: names[type] };
  return null;
}

function tftpInfo(payload) {
  if (!payload || payload.length < 4) return null;
  const opcode = payload.readUInt16BE(0);
  const cstring = start => {
    const end = payload.indexOf(0, start);
    return end > start ? payload.subarray(start, end).toString('latin1') : '';
  };
  if (opcode === 1 || opcode === 2) {
    const file = cstring(2);
    const mode = cstring(2 + file.length + 1);
    return { proto: 'TFTP', info: (opcode === 1 ? 'Read Request' : 'Write Request') + ', File: ' + file + ', Transfer type: ' + mode };
  }
  if (opcode === 3) return { proto: 'TFTP', info: 'Data Packet, Block #' + payload.readUInt16BE(2) };
  if (opcode === 4) return { proto: 'TFTP', info: 'Acknowledgement, Block #' + payload.readUInt16BE(2) };
  if (opcode === 5) return { proto: 'TFTP', info: 'Error Code, Code: ' + payload.readUInt16BE(2) + ', Message: ' + cstring(4) };
  return null;
}

function quicInfo(payload) {
  if (!payload || !payload.length) return null;
  const first = payload[0];
  if ((first & 0xc0) === 0xc0) {
    if (payload.length < 6) return { proto: 'QUIC', info: 'Long Header (truncated)' };
    const version = payload.readUInt32BE(1);
    if (version === 0) return { proto: 'QUIC', info: 'Version Negotiation' };
    const names = { 0: 'Initial', 1: '0-RTT', 2: 'Handshake', 3: 'Retry' };
    return { proto: 'QUIC', info: (version === 2 ? 'QUICv2 ' : '') + (names[(first & 0x30) >> 4] || 'Long Header') };
  }
  if (first & 0x40) return { proto: 'QUIC', info: 'Protected Payload' };
  return null;
}

const SMB2_COMMANDS = {
  0: 'Negotiate Protocol', 1: 'Session Setup', 2: 'Logoff', 3: 'Tree Connect', 4: 'Tree Disconnect',
  5: 'Create', 6: 'Close', 7: 'Flush', 8: 'Read', 9: 'Write', 10: 'Lock', 11: 'Ioctl',
  12: 'Cancel', 13: 'Echo', 14: 'Query Directory', 15: 'Change Notify', 16: 'Query Info',
  17: 'Set Info', 18: 'Oplock Break'
};

function smb2Info(payload) {
  if (!payload || payload.length < 68) return null;
  let buffer = payload;
  if (buffer[0] === 0 && buffer.length >= 68 && buffer.readUInt32BE(0) === buffer.length - 4) buffer = buffer.subarray(4);
  if (buffer.length < 68 || buffer[0] !== 0xfe || buffer.toString('latin1', 1, 4) !== 'SMB') return null;
  const command = buffer.readUInt16LE(12);
  const isResponse = (buffer.readUInt32LE(16) & 1) !== 0;
  const name = SMB2_COMMANDS[command] || ('Command ' + command);
  let info = name + (isResponse ? ' Response' : ' Request');
  if (command === 5 && !isResponse && buffer.length >= 64 + 48) {
    const nameOffset = buffer.readUInt16LE(64 + 44);
    const nameLength = buffer.readUInt16LE(64 + 46);
    if (nameLength > 0 && nameOffset + nameLength <= buffer.length) {
      info += ' File: ' + buffer.subarray(nameOffset, nameOffset + nameLength).toString('utf16le').replace(/\0/g, '');
    }
  }
  return { proto: 'SMB2', info };
}

function tcpOptionsText(segment, dataOffset) {
  if (dataOffset <= 20) return '';
  const parts = [];
  let pos = 20;
  while (pos < dataOffset) {
    const kind = segment[pos];
    if (kind === 0) break;
    if (kind === 1) { pos += 1; continue; }
    if (pos + 1 >= dataOffset) break;
    const length = segment[pos + 1];
    if (length < 2 || pos + length > dataOffset) break;
    if (kind === 2 && length === 4) parts.push('MSS=' + segment.readUInt16BE(pos + 2));
    else if (kind === 3 && length === 3) parts.push('WS=' + (1 << segment[pos + 2]));
    else if (kind === 4 && length === 2) parts.push('SACK_PERM');
    else if (kind === 8 && length === 10) parts.push('TSval=' + segment.readUInt32BE(pos + 2) + ' TSecr=' + segment.readUInt32BE(pos + 6));
    pos += length;
  }
  return parts.length ? ' ' + parts.join(' ') : '';
}

function dnsParse(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const flags = buffer.readUInt16BE(2);
  const questions = buffer.readUInt16BE(4);
  const answers = buffer.readUInt16BE(6);
  let offset = 12;
  let name = '';
  let type = 0;
  if (questions > 0) {
    const q = readDnsName(buffer, offset, 0);
    name = q.name;
    offset = q.next;
    if (offset + 4 <= buffer.length) { type = buffer.readUInt16BE(offset); offset += 4; }
  }
  const values = [];
  if ((flags & 0x8000) !== 0 && answers > 0) {
    for (let i = 0; i < Math.min(answers, 8); i += 1) {
      const rec = readDnsName(buffer, offset, 0);
      offset = rec.next;
      if (offset + 10 > buffer.length) break;
      const recType = buffer.readUInt16BE(offset);
      const rdLength = buffer.readUInt16BE(offset + 8);
      const dataOffset = offset + 10;
      offset = dataOffset + rdLength;
      if (offset > buffer.length) break;
      if (recType === 1 && rdLength === 4) values.push(ipv4Text(buffer, dataOffset));
      else if (recType === 28 && rdLength === 16) values.push(ipv6Text(buffer, dataOffset));
      else if (recType === 5 || recType === 12) values.push(readDnsName(buffer, dataOffset, 0).name);
      else if (recType === 15 && rdLength > 2) values.push(buffer.readUInt16BE(dataOffset) + ' ' + readDnsName(buffer, dataOffset + 2, 0).name);
      else if (recType === 16 && rdLength > 0) values.push('"' + buffer.subarray(dataOffset, dataOffset + rdLength).toString('utf8') + '"');
      else if (recType === 33 && rdLength >= 7) values.push(buffer.readUInt16BE(dataOffset + 4) + ' ' + readDnsName(buffer, dataOffset + 6, 0).name);
    }
  }
  return {
    id: buffer.readUInt16BE(0), flags, response: (flags & 0x8000) !== 0,
    opcode: (flags >> 11) & 15, rcode: flags & 15, name, type, values
  };
}

function dnsInfo(buffer) {
  const parsed = dnsParse(buffer);
  if (!parsed) return '';
  const kind = parsed.opcode === 0 ? 'Standard' : parsed.opcode === 1 ? 'Inverse' : parsed.opcode === 2 ? 'Status' : 'Dynamic';
  let text = kind + ' query' + (parsed.response ? ' response' : '') + ' 0x' + parsed.id.toString(16).padStart(4, '0');
  if (parsed.response && parsed.rcode === 3) text += ' NXDomain';
  else if (parsed.response && parsed.rcode === 2) text += ' ServFail';
  else if (parsed.response && parsed.rcode === 5) text += ' Refused';
  if (parsed.name) text += ' ' + (DNS_TYPES[parsed.type] || ('type ' + parsed.type)) + ' ' + parsed.name;
  if (parsed.values.length) text += ' ' + (DNS_TYPES[parsed.type] || '') + ' ' + parsed.values.join(', ');
  return text;
}

function icmpInfo(payload, ttl) {
  if (!payload || payload.length < 4) return 'ICMP (truncated)';
  const type = payload[0];
  const code = payload[1];
  if (type === 8 || type === 0) {
    if (payload.length < 8) return type === 8 ? 'Echo (ping) request' : 'Echo (ping) reply';
    const id = payload.readUInt16BE(4);
    const seq = payload.readUInt16BE(6);
    const seqLe = ((seq & 255) << 8) | (seq >> 8);
    return (type === 8 ? 'Echo (ping) request' : 'Echo (ping) reply') +
      '  id=0x' + id.toString(16).padStart(4, '0') + ', seq=' + seq + '/' + seqLe + (ttl != null ? ', ttl=' + ttl : '');
  }
  if (type === 3) {
    const codes = {
      0: 'Network unreachable', 1: 'Host unreachable', 2: 'Protocol unreachable', 3: 'Port unreachable',
      4: 'Fragmentation needed', 9: 'Network administratively prohibited', 10: 'Host administratively prohibited',
      13: 'Communication administratively filtered'
    };
    return 'Destination unreachable (' + (codes[code] || ('Code ' + code)) + ')';
  }
  if (type === 11) return 'Time-to-live exceeded (' + (code === 1 ? 'Fragment reassembly time exceeded' : 'Time to live exceeded in transit') + ')';
  if (type === 5) return 'Redirect (Redirect for host)';
  return 'ICMP type ' + type + ' code=' + code;
}

function icmpv6Info(payload) {
  if (!payload || payload.length < 4) return 'ICMPv6 (truncated)';
  const type = payload[0];
  const code = payload[1];
  if (type === 128 || type === 129) {
    if (payload.length < 8) return type === 128 ? 'Echo (ping) request' : 'Echo (ping) reply';
    const id = payload.readUInt16BE(4);
    const seq = payload.readUInt16BE(6);
    return (type === 128 ? 'Echo (ping) request' : 'Echo (ping) reply') +
      '  id=0x' + id.toString(16).padStart(4, '0') + ', seq=' + seq;
  }
  if (type === 133) return 'Router Solicitation';
  if (type === 134) return 'Router Advertisement';
  if (type === 135 && payload.length >= 24) return 'Neighbor Solicitation for ' + ipv6Text(payload, 8);
  if (type === 136 && payload.length >= 24) {
    return 'Neighbor Advertisement ' + ipv6Text(payload, 8) + ((payload[4] & 0x40) ? ' (solicited)' : '');
  }
  if (type === 2) return 'Packet Too Big' + (payload.length >= 8 ? ' (MTU ' + payload.readUInt32BE(4) + ')' : '');
  if (type === 1) return 'Destination Unreachable (Code ' + code + ')';
  if (type === 3) return 'Time Exceeded';
  if (type === 130) return 'Multicast Listener Query';
  if (type === 131) return 'Multicast Listener Report';
  if (type === 132) return 'Multicast Listener Done';
  if (type === 143) return 'MLDv2 Multicast Listener Report';
  return 'ICMPv6 type ' + type + ' code=' + code;
}

function igmpInfo(payload) {
  if (!payload || payload.length < 8) return 'IGMP (truncated)';
  const type = payload[0];
  const group = ipv4Text(payload, 4);
  if (type === 0x11) return 'Membership Query, ' + (group === '0.0.0.0' ? 'general' : 'group ' + group);
  if (type === 0x12) return 'Membership Report group ' + group + ' (v1)';
  if (type === 0x16) return 'Membership Report group ' + group;
  if (type === 0x17) return 'Leave Group ' + group;
  if (type === 0x22) return 'Membership Report / Join group ' + group + ' (v3)';
  return 'IGMP type 0x' + type.toString(16);
}

function colorKeyOf(detail) {
  if (detail.tcp) {
    const flags = detail.tcp.flagBits;
    if (flags & 0x04) return 'rst';
    if (flags & 0x02 || flags & 0x01) return 'synfin';
  }
  const proto = detail.proto || '';
  if (proto === 'HTTP') return 'http';
  if (proto.indexOf('TLS') === 0 || proto === 'SSLv3') return 'tls';
  if (proto === 'DNS' || proto === 'MDNS' || proto === 'LLMNR' || proto === 'NBNS') return 'dns';
  if (proto === 'DHCP' || proto === 'BOOTP') return 'dhcp';
  if (proto === 'ICMP' || proto === 'ICMPv6') return 'icmp';
  if (proto === 'ARP' || proto === 'IGMP') return 'arp';
  if (detail.protoClass === 'udp') return 'udp';
  return '';
}

function printableLine(buffer) {
  if (!buffer || !buffer.length) return '';
  const slice = buffer.subarray(0, 120);
  let printable = 0;
  for (const byte of slice) if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127)) printable += 1;
  if (printable / slice.length < 0.9) return '';
  return slice.toString('latin1').split(/\r?\n/)[0].trim();
}

function l4Base(detail) {
  return {
    srcPort: null, dstPort: null, tcp: null, udp: null,
    payload: null, appLabel: '', info: ''
  };
}

function parseTcp(frame, offset, end, detail) {
  const base = l4Base(detail);
  detail.protoClass = 'tcp';
  if (end - offset < 20) {
    detail.proto = 'TCP';
    detail.info = 'TCP 头部截断';
    detail.layers.push('TCP');
    return base;
  }
  const srcPort = frame.readUInt16BE(offset);
  const dstPort = frame.readUInt16BE(offset + 2);
  const seq = frame.readUInt32BE(offset + 4);
  const ack = frame.readUInt32BE(offset + 8);
  const dataOffset = Math.max(20, (frame[offset + 12] >> 4) * 4);
  const flags = frame[offset + 13];
  const win = frame.readUInt16BE(offset + 14);
  const segment = frame.subarray(offset, end);
  const payloadStart = Math.min(end, offset + dataOffset);
  const payload = frame.subarray(payloadStart, end);
  detail.srcPort = srcPort;
  detail.dstPort = dstPort;
  detail.layers.push('TCP');
  const optionsText = (flags & 0x02) ? tcpOptionsText(segment, Math.min(dataOffset, segment.length)) : '';
  detail.tcp = { srcPort, dstPort, seq, ack, flags: flagText(flags), flagBits: flags, win, headerLength: dataOffset, payloadLength: payload.length, optionsText };
  detail.info = srcPort + ' → ' + dstPort + ' [' + (flagText(flags) || 'ACK') + '] Seq=' + seq + ' Ack=' + ack + ' Win=' + win + ' Len=' + payload.length + optionsText;
  const payloadLine = printableLine(payload);
  const tlsLike = payload.length >= 6 && payload[0] >= 0x14 && payload[0] <= 0x17 && payload[1] === 0x03;
  const smb = smb2Info(payload);
  if (payloadLine && (/^(GET|POST|PUT|HEAD|OPTIONS|DELETE|PATCH|TRACE|CONNECT)\s/.test(payloadLine) || /^HTTP\/\d\.\d\s/.test(payloadLine))) {
    detail.proto = 'HTTP';
    detail.layers.push('HTTP');
    detail.appLabel = payloadLine.slice(0, 160);
    detail.info = payloadLine.slice(0, 160);
  } else if (tlsLike || ((srcPort === 443 || dstPort === 443 || srcPort === 8443 || dstPort === 8443) && payload.length >= 6)) {
    const tls = tlsInfo(payload, detail.ctx, tlsStreamKey(detail));
    detail.proto = tls.proto;
    detail.layers.push('TLS');
    detail.appLabel = tls.info;
    detail.info = tls.info;
    detail.tls = tls;
  } else if (smb) {
    detail.proto = 'SMB2';
    detail.layers.push('SMB2');
    detail.info = smb.info;
  } else if (srcPort === 22 || dstPort === 22 || payload.toString('latin1', 0, 4) === 'SSH-') {
    detail.proto = 'SSH';
    detail.layers.push('SSH');
    detail.info = payloadLine && payloadLine.indexOf('SSH-') === 0 ? 'Protocol (' + payloadLine.slice(0, 100) + ')'
      : payload.length ? 'Encrypted packet (len=' + payload.length + ')' : detail.info;
  } else if ((srcPort === 53 || dstPort === 53) && payload.length > 2) {
    detail.proto = 'DNS';
    detail.layers.push('DNS');
    detail.info = dnsInfo(payload.subarray(2)) || 'DNS over TCP';
  } else if (srcPort === 445 || dstPort === 445 || srcPort === 139 || dstPort === 139) {
    detail.proto = 'SMB';
    detail.layers.push('SMB');
    detail.info = payloadLine ? 'SMB · ' + payloadLine.slice(0, 100) : 'SMB';
  } else if (srcPort === 21 || dstPort === 21) {
    detail.proto = 'FTP';
    detail.layers.push('FTP');
    detail.info = payloadLine ? (/^\d{3}[ -]/.test(payloadLine) ? 'Response: ' : 'Request: ') + payloadLine.slice(0, 140) : detail.info;
  } else if (srcPort === 20 || dstPort === 20) {
    detail.proto = 'FTP-DATA';
    detail.layers.push('FTP-DATA');
  } else if (srcPort === 23 || dstPort === 23) {
    detail.proto = 'TELNET';
    detail.layers.push('TELNET');
    detail.info = payloadLine ? 'Telnet Data: ' + payloadLine.slice(0, 120) : 'Telnet Negotiation';
  } else if (srcPort === 25 || dstPort === 25 || srcPort === 587 || dstPort === 587) {
    detail.proto = 'SMTP';
    detail.layers.push('SMTP');
    detail.info = payloadLine ? (/^\d{3}[ -]/.test(payloadLine) ? 'Response: ' : 'Request: ') + payloadLine.slice(0, 140) : detail.info;
  } else if (srcPort === 110 || dstPort === 110) {
    detail.proto = 'POP';
    detail.layers.push('POP');
    detail.info = payloadLine ? (/^[+-](OK|ERR)/.test(payloadLine) ? 'Response: ' : 'Request: ') + payloadLine.slice(0, 140) : detail.info;
  } else if (srcPort === 143 || dstPort === 143) {
    detail.proto = 'IMAP';
    detail.layers.push('IMAP');
    detail.info = payloadLine ? payloadLine.slice(0, 140) : detail.info;
  } else if (srcPort === 3389 || dstPort === 3389) {
    detail.proto = 'RDP';
    detail.layers.push('RDP');
    detail.info = payload.length >= 4 && payload[0] === 3 ? 'COTP / TPKT Negotiation' : 'RDP Data';
  } else {
    detail.proto = 'TCP';
  }
  return {
    srcPort, dstPort, tcp: detail.tcp, payload,
    appLabel: detail.appLabel
  };
}

function parseUdp(frame, offset, end, detail) {
  const base = l4Base(detail);
  detail.protoClass = 'udp';
  if (end - offset < 8) {
    detail.proto = 'UDP';
    detail.info = 'UDP 头部截断';
    detail.layers.push('UDP');
    return base;
  }
  const srcPort = frame.readUInt16BE(offset);
  const dstPort = frame.readUInt16BE(offset + 2);
  const length = frame.readUInt16BE(offset + 4);
  const payload = frame.subarray(Math.min(end, offset + 8), end);
  detail.srcPort = srcPort;
  detail.dstPort = dstPort;
  detail.layers.push('UDP');
  detail.udp = { srcPort, dstPort, length, payloadLength: payload.length };
  const apply = (result, layer) => {
    detail.proto = result.proto;
    detail.layers.push(layer || result.proto);
    detail.info = result.info;
  };
  const snmp = (srcPort === 161 || dstPort === 161 || srcPort === 162 || dstPort === 162) ? snmpInfo(payload) : null;
  const stun = (srcPort === 3478 || dstPort === 3478 || srcPort === 19302 || dstPort === 19302) ? stunInfo(payload) : null;
  const tftp = (srcPort === 69 || dstPort === 69) ? tftpInfo(payload) : null;
  const quic = (srcPort === 443 || dstPort === 443 || srcPort === 8443 || dstPort === 8443) ? quicInfo(payload) : null;
  if (srcPort === 53 || dstPort === 53) {
    detail.proto = 'DNS';
    detail.layers.push('DNS');
    detail.info = dnsInfo(payload) || 'DNS';
  } else if (srcPort === 67 || dstPort === 67 || srcPort === 68 || dstPort === 68) {
    apply(dhcpInfo(payload), 'DHCP');
  } else if (srcPort === 5353 || dstPort === 5353) {
    detail.proto = 'MDNS';
    detail.layers.push('DNS');
    detail.info = dnsInfo(payload) || 'mDNS';
  } else if (srcPort === 5355 || dstPort === 5355) {
    detail.proto = 'LLMNR';
    detail.layers.push('LLMNR');
    detail.info = dnsInfo(payload) || 'LLMNR';
  } else if (srcPort === 137 || dstPort === 137) {
    detail.proto = 'NBNS';
    detail.layers.push('NBNS');
    detail.info = dnsInfo(payload) || 'NetBIOS Name Service';
  } else if (srcPort === 138 || dstPort === 138) {
    detail.proto = 'NBDS';
    detail.layers.push('NBDS');
    detail.info = 'NetBIOS Datagram';
  } else if (srcPort === 1900 || dstPort === 1900) {
    detail.proto = 'SSDP';
    detail.layers.push('SSDP');
    const line = printableLine(payload);
    detail.info = line ? line.slice(0, 140) : 'SSDP';
  } else if (srcPort === 500 || dstPort === 500 || srcPort === 4500 || dstPort === 4500) {
    const isakmp = isakmpInfo(payload, srcPort === 4500 || dstPort === 4500 ? 4500 : 500);
    apply(isakmp, isakmp.proto);
  } else if (srcPort === 123 || dstPort === 123) {
    apply(ntpInfo(payload), 'NTP');
  } else if (snmp) {
    apply(snmp, 'SNMP');
  } else if (stun) {
    apply(stun, 'STUN');
  } else if (tftp) {
    apply(tftp, 'TFTP');
  } else if (quic) {
    apply(quic, 'QUIC');
  } else if (srcPort === 514 || dstPort === 514) {
    const line = printableLine(payload);
    if (line) {
      detail.proto = 'SYSLOG';
      detail.layers.push('SYSLOG');
      detail.info = line.slice(0, 140);
    } else {
      detail.proto = 'UDP';
      detail.info = srcPort + ' → ' + dstPort + ' Len=' + payload.length;
    }
  } else if (srcPort === 4789 || dstPort === 4789) {
    detail.proto = 'VXLAN';
    detail.layers.push('VXLAN');
    detail.info = payload.length >= 8 ? 'VNI ' + ((payload[4] << 16) | (payload[5] << 8) | payload[6]) : 'VXLAN';
  } else {
    detail.proto = 'UDP';
    detail.info = srcPort + ' → ' + dstPort + ' Len=' + payload.length;
  }
  return { srcPort, dstPort, udp: detail.udp, payload, appLabel: detail.info };
}

function parseIcmp(frame, offset, end, detail, version) {
  const payload = frame.subarray(offset, end);
  detail.protoClass = 'icmp';
  detail.layers.push(version === 6 ? 'ICMPv6' : 'ICMP');
  detail.proto = version === 6 ? 'ICMPv6' : 'ICMP';
  detail.info = version === 6 ? icmpv6Info(payload) : icmpInfo(payload, detail.ttl);
  if (payload.length >= 8) detail.icmp = { type: payload[0], code: payload[1], seq: payload.readUInt16BE(6) };
}

function parseArp(frame, offset, detail) {
  detail.layers.push('ARP');
  detail.proto = 'ARP';
  detail.protoClass = 'arp';
  if (frame.length < offset + 28) { detail.info = 'ARP 头部截断'; return; }
  const operation = frame.readUInt16BE(offset + 6);
  const senderMac = macText(frame, offset + 8);
  const senderIp = ipv4Text(frame, offset + 14);
  const targetMac = macText(frame, offset + 18);
  const targetIp = ipv4Text(frame, offset + 24);
  detail.src = senderIp;
  detail.dst = targetIp;
  detail.mac = { src: senderMac, dst: targetMac };
  detail.arp = { operation, senderMac, senderIp, targetMac, targetIp };
  detail.info = operation === 1 ? 'Who has ' + targetIp + '? Tell ' + senderIp : senderIp + ' is at ' + senderMac;
}

function dissectFrame(frame, meta) {
  const detail = dissectFrameInner(frame, meta);
  detail.colorKey = colorKeyOf(detail);
  return detail;
}

function dissectFrameInner(frame, meta) {
  const info = meta || {};
  const detail = {
    id: info.id,
    tsMillis: Number(info.tsMillis) || 0,
    wireLen: Number(info.wireLen) || frame.length,
    len: frame.length,
    layers: [], src: '—', dst: '—', srcPort: null, dstPort: null,
    proto: 'RAW', protoClass: 'raw', info: frame.length + ' bytes',
    payload: null, tcp: null, udp: null, mac: null, ttl: null,
    ctx: info.ctx || null
  };
  if (!Buffer.isBuffer(frame) || frame.length < 14) return detail;
  detail.layers.push('Ethernet');
  let offset = 14;
  let etherType = frame.readUInt16BE(12);
  detail.mac = { src: macText(frame, 6), dst: macText(frame, 0) };
  while (etherType === 0x8100 && frame.length >= offset + 4) {
    detail.layers.push('VLAN');
    detail.vlan = frame.readUInt16BE(offset);
    etherType = frame.readUInt16BE(offset + 2);
    offset += 4;
  }
  if (etherType === 0x0806) { parseArp(frame, offset, detail); return detail; }
  if (etherType === 0x86dd && frame.length >= offset + 40) {
    detail.layers.push('IPv6');
    detail.family = 6;
    detail.src = ipv6Text(frame, offset + 8);
    detail.dst = ipv6Text(frame, offset + 24);
    detail.srcFull = ipv6Full(frame, offset + 8);
    detail.dstFull = ipv6Full(frame, offset + 24);
    let next = frame[offset + 6];
    const payloadLength = frame.readUInt16BE(offset + 4);
    let cursor = offset + 40;
    const end = Math.min(frame.length, payloadLength ? cursor + payloadLength : frame.length);
    detail.ttl = frame[offset + 7];
    while ((next === 0 || next === 43 || next === 60) && cursor + 8 <= end) {
      const headerLength = (frame[cursor + 1] + 1) * 8;
      next = frame[cursor];
      cursor += headerLength;
    }
    if (next === 44 && cursor + 8 <= end) {
      const fragmentField = frame.readUInt16BE(cursor + 2);
      const fragmentOffset = (fragmentField & 0xfff8) >> 3;
      next = frame[cursor];
      cursor += 8;
      if (fragmentOffset > 0) {
        detail.proto = 'IPv6';
        detail.info = 'IPv6 fragment (offset ' + fragmentOffset + ')';
        return detail;
      }
    }
    const l4 = dissectL4(frame, cursor, end, next, detail, 6);
    if (l4) {
      detail.payload = l4.payload;
    } else {
      detail.proto = 'IPv6';
      detail.info = 'IPv6 next header ' + next;
    }
    return detail;
  }
  if (etherType !== 0x0800 || frame.length < offset + 20) {
    detail.proto = 'Ethernet';
    detail.info = 'EtherType 0x' + etherType.toString(16).padStart(4, '0');
    return detail;
  }
  const versionIhl = frame[offset];
  const headerLength = (versionIhl & 15) * 4;
  if ((versionIhl >> 4) !== 4 || headerLength < 20 || frame.length < offset + headerLength) {
    detail.proto = 'IPv4';
    detail.info = 'IPv4 头部无效';
    return detail;
  }
  detail.layers.push('IPv4');
  detail.family = 4;
  const totalLength = frame.readUInt16BE(offset + 2);
  const protocol = frame[offset + 9];
  const fragmentField = frame.readUInt16BE(offset + 6);
  const fragmentOffset = fragmentField & 0x1fff;
  detail.ttl = frame[offset + 8];
  detail.src = ipv4Text(frame, offset + 12);
  detail.dst = ipv4Text(frame, offset + 16);
  detail.ip = { id: frame.readUInt16BE(offset + 4), totalLength, fragmentOffset, moreFragments: (fragmentField & 0x2000) !== 0, ttl: detail.ttl, protocol };
  const end = Math.min(frame.length, offset + (totalLength || (frame.length - offset)));
  const cursor = offset + headerLength;
  if (fragmentOffset > 0) {
    detail.proto = 'IPv4';
    detail.info = 'IPv4 fragment (offset ' + fragmentOffset + ')';
    return detail;
  }
  const l4 = dissectL4(frame, cursor, end, protocol, detail, 4);
  if (l4) {
    detail.payload = l4.payload;
  } else {
    detail.proto = 'IPv4';
    detail.info = 'IPv4 protocol ' + protocol;
  }
  return detail;
}

function dissectL4(frame, offset, end, protocol, detail, version) {
  if (protocol === 6) return parseTcp(frame, offset, end, detail);
  if (protocol === 17) return parseUdp(frame, offset, end, detail);
  if (protocol === 1 && version === 4) { parseIcmp(frame, offset, end, detail, 4); return { payload: frame.subarray(offset, end) }; }
  if (protocol === 58 && version === 6) { parseIcmp(frame, offset, end, detail, 6); return { payload: frame.subarray(offset, end) }; }
  if (protocol === 2 && version === 4) {
    detail.proto = 'IGMP';
    detail.protoClass = 'arp';
    detail.layers.push('IGMP');
    detail.info = igmpInfo(frame.subarray(offset, end));
    return { payload: frame.subarray(offset, end) };
  }
  if (protocol === 50) {
    const payload = frame.subarray(offset, end);
    detail.proto = 'ESP';
    detail.layers.push('ESP');
    detail.info = payload.length >= 4 ? 'ESP (SPI=0x' + payload.readUInt32BE(0).toString(16).padStart(8, '0') + ')' : 'ESP';
    return { payload };
  }
  if (protocol === 51) {
    detail.proto = 'AH';
    detail.layers.push('AH');
    detail.info = 'Authentication Header';
    return { payload: frame.subarray(offset, end) };
  }
  return null;
}

/* ----------------------------------------------------------- aggregation */

function endpoint(addr, port) {
  return { addr: addr || '—', port: port == null ? null : Number(port) };
}

function endpointKey(point) {
  const address = String(point.addr || '—');
  const host = address.indexOf(':') >= 0 && address.charAt(0) !== '[' ? '[' + address + ']' : address;
  return host + (point.port == null ? '' : ':' + point.port);
}

function packetEndpoints(detail) {
  return { a: endpoint(detail.src, detail.srcPort), b: endpoint(detail.dst, detail.dstPort) };
}

function conversationKey(detail) {
  const pair = packetEndpoints(detail);
  const left = endpointKey(pair.a);
  const right = endpointKey(pair.b);
  return left <= right ? { key: left + '<->' + right, left, right } : { key: right + '<->' + left, left: right, right: left };
}

function bytesOf(detail) {
  return Number(detail.wireLen) || Number(detail.len) || 0;
}

function buildHierarchy(details, totalBytes) {
  const map = new Map();
  details.forEach(detail => {
    const bytes = bytesOf(detail);
    let path = '';
    detail.layers.forEach((layer, index) => {
      path += (index ? '/' : '') + layer;
      const row = map.get(path) || { path, protocol: layer, depth: index, packets: 0, bytes: 0 };
      row.packets += 1;
      row.bytes += bytes;
      map.set(path, row);
    });
  });
  return Array.from(map.values())
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(row => ({ ...row, share: totalBytes ? Math.round(row.bytes / totalBytes * 1000) / 10 : 0 }));
}

function buildTalkers(details, limit) {
  const map = new Map();
  details.forEach(detail => {
    const conv = conversationKey(detail);
    let row = map.get(conv.key);
    if (!row) {
      row = { key: conv.key, a: endpoint(detail.src, detail.srcPort), b: endpoint(detail.dst, detail.dstPort), proto: detail.protoClass, packets: 0, bytes: 0, bytesAB: 0, bytesBA: 0, packetsAB: 0, packetsBA: 0 };
      map.set(conv.key, row);
    }
    const bytes = bytesOf(detail);
    row.packets += 1;
    row.bytes += bytes;
    if (endpointKey(endpoint(detail.src, detail.srcPort)) === conv.left) { row.bytesAB += bytes; row.packetsAB += 1; }
    else { row.bytesBA += bytes; row.packetsBA += 1; }
  });
  return Array.from(map.values()).sort((a, b) => b.bytes - a.bytes).slice(0, limit || 40);
}

function buildEndpoints(details, limit) {
  const map = new Map();
  details.forEach(detail => {
    const bytes = bytesOf(detail);
    for (const side of [
      { addr: detail.src, port: detail.srcPort, dir: 'tx' },
      { addr: detail.dst, port: detail.dstPort, dir: 'rx' }
    ]) {
      if (!side.addr || side.addr === '—') continue;
      let row = map.get(side.addr);
      if (!row) { row = { address: side.addr, packets: 0, bytes: 0, txBytes: 0, rxBytes: 0 }; map.set(side.addr, row); }
      row.packets += 1;
      row.bytes += bytes;
      if (side.dir === 'tx') row.txBytes += bytes; else row.rxBytes += bytes;
    }
  });
  return Array.from(map.values()).sort((a, b) => b.bytes - a.bytes).slice(0, limit || 20);
}

function buildProtocols(details) {
  const map = new Map();
  details.forEach(detail => {
    const key = detail.proto || 'Unknown';
    const row = map.get(key) || { protocol: key, packets: 0, bytes: 0 };
    row.packets += 1;
    row.bytes += bytesOf(detail);
    map.set(key, row);
  });
  return Array.from(map.values()).sort((a, b) => b.bytes - a.bytes);
}

/* ------------------------------------------------------ TCP stream engine */

function streamKeyOf(detail) {
  const conv = conversationKey(detail);
  return conv.key;
}

function buildStreams(details) {
  const streams = new Map();
  details.forEach(detail => {
    if (detail.protoClass !== 'tcp' || !detail.tcp) return;
    const key = streamKeyOf(detail);
    let stream = streams.get(key);
    if (!stream) {
      const conv = conversationKey(detail);
      stream = {
        key,
        left: conv.left,
        right: conv.right,
        packets: 0,
        bytesL: 0,
        bytesR: 0,
        startedAt: detail.tsMillis || 0,
        endedAt: detail.tsMillis || 0,
        hasHTTP: false,
        hasTLS: false,
        synFrom: '',
        segsL: [],
        segsR: [],
        bytesStored: 0,
        truncated: false
      };
      streams.set(key, stream);
    }
    const fromLeft = endpointKey(endpoint(detail.src, detail.srcPort)) === stream.left;
    const bytes = bytesOf(detail);
    stream.packets += 1;
    if (fromLeft) stream.bytesL += bytes; else stream.bytesR += bytes;
    if (detail.tsMillis) {
      if (!stream.startedAt || detail.tsMillis < stream.startedAt) stream.startedAt = detail.tsMillis;
      if (detail.tsMillis > stream.endedAt) stream.endedAt = detail.tsMillis;
    }
    if (detail.proto === 'HTTP') stream.hasHTTP = true;
    if (String(detail.proto).indexOf('TLS') === 0) stream.hasTLS = true;
    if (detail.tcp && (detail.tcp.flagBits & 0x02) && !(detail.tcp.flagBits & 0x10)) stream.synFrom = fromLeft ? 'left' : 'right';
    const payload = detail.payload;
    if (payload && payload.length) {
      if (stream.bytesStored < MAX_STREAM_BYTES) {
        const room = MAX_STREAM_BYTES - stream.bytesStored;
        const slice = payload.length > room ? payload.subarray(0, room) : payload;
        (fromLeft ? stream.segsL : stream.segsR).push({ seq: detail.tcp.seq, data: Buffer.from(slice) });
        stream.bytesStored += slice.length;
        if (slice.length < payload.length) stream.truncated = true;
      } else {
        stream.truncated = true;
      }
    }
  });
  return streams;
}

function reassemble(segments, cap) {
  if (!segments || !segments.length) return Buffer.alloc(0);
  const sorted = segments.slice().sort((a, b) => a.seq - b.seq);
  const base = sorted[0].seq;
  const parts = [];
  let written = 0;
  for (const segment of sorted) {
    let offset = segment.seq - base;
    if (offset < 0) continue;
    let data = segment.data;
    if (offset < written) {
      const overlap = written - offset;
      if (overlap >= data.length) continue;
      data = data.subarray(overlap);
      offset = written;
    }
    if (offset > written) {
      const gap = Math.min(offset - written, 65536);
      parts.push(Buffer.alloc(gap, 0x2e));
      written += gap;
    }
    parts.push(data);
    written += data.length;
    if (written >= (cap || MAX_STREAM_BYTES)) break;
  }
  return Buffer.concat(parts, Math.min(written, cap || MAX_STREAM_BYTES));
}

function textOf(buffer) {
  if (!buffer || !buffer.length) return { text: '', binary: false, bytes: 0, truncated: false };
  const cap = Math.min(buffer.length, MAX_TEXT);
  const slice = buffer.subarray(0, cap);
  let printable = 0;
  const sample = Math.min(slice.length, 8192);
  for (let i = 0; i < sample; i += 1) {
    const byte = slice[i];
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127) || byte >= 0xc0) printable += 1;
  }
  const binary = sample > 0 && printable / sample < 0.82;
  let text;
  if (binary) text = slice.toString('latin1');
  else {
    const utf8 = slice.toString('utf8');
    text = utf8.indexOf('\ufffd') >= 0 ? slice.toString('latin1') : utf8;
  }
  text = text.replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '·');
  return { text, binary, bytes: buffer.length, truncated: buffer.length > cap };
}

function streamSummary(stream, index) {
  const left = stream.left;
  const right = stream.right;
  const leftPoint = splitEndpoint(left);
  const rightPoint = splitEndpoint(right);
  const client = stream.synFrom || (Number(leftPoint.port) && Number(rightPoint.port)
    ? (Number(leftPoint.port) < Number(rightPoint.port) ? 'right' : 'left')
    : 'left');
  return {
    index,
    key: stream.key,
    a: leftPoint,
    b: rightPoint,
    client: client === 'left' ? leftPoint : rightPoint,
    server: client === 'left' ? rightPoint : leftPoint,
    packets: stream.packets,
    bytes: stream.bytesL + stream.bytesR,
    bytesA: stream.bytesL,
    bytesB: stream.bytesR,
    startedAt: stream.startedAt,
    endedAt: stream.endedAt,
    http: stream.hasHTTP,
    tls: stream.hasTLS,
    truncated: stream.truncated
  };
}

function splitEndpoint(value) {
  const text = String(value || '');
  if (text.charAt(0) === '[') {
    const close = text.indexOf(']');
    if (close > 0) return { addr: text.slice(1, close), port: Number(text.slice(close + 2)) || null };
  }
  const pos = text.lastIndexOf(':');
  if (pos > 0 && text.indexOf(':') === pos) {
    return { addr: text.slice(0, pos), port: Number(text.slice(pos + 1)) || null };
  }
  return { addr: text, port: null };
}

function followStream(details, selector) {
  const streams = buildStreams(details);
  let stream = streams.get(String(selector || ''));
  if (!stream && /^\d+$/.test(String(selector))) {
    const list = Array.from(streams.values()).sort((a, b) => a.startedAt - b.startedAt);
    stream = list[Number(selector)];
  }
  if (!stream) throw new Error('找不到该 TCP 流（可能已被缓冲区淘汰）');
  const summary = streamSummary(stream, 0);
  const left = reassemble(stream.segsL, MAX_STREAM_BYTES);
  const right = reassemble(stream.segsR, MAX_STREAM_BYTES);
  const clientIsLeft = summary.client.addr === summary.a.addr && summary.client.port === summary.a.port;
  const clientBuffer = clientIsLeft ? left : right;
  const serverBuffer = clientIsLeft ? right : left;
  const clientText = textOf(clientBuffer);
  const serverText = textOf(serverBuffer);
  return {
    key: stream.key,
    a: summary.a,
    b: summary.b,
    client: summary.client,
    server: summary.server,
    packets: summary.packets,
    bytes: summary.bytes,
    http: stream.hasHTTP,
    tls: stream.hasTLS,
    truncated: stream.truncated,
    clientBytes: clientText.bytes,
    serverBytes: serverText.bytes,
    clientText: clientText.text,
    serverText: serverText.text,
    clientBinary: clientText.binary,
    serverBinary: serverText.binary,
    clientTruncated: clientText.truncated,
    serverTruncated: serverText.truncated
  };
}

/* --------------------------------------------------------- HTTP objects */

function parseHeaders(text) {
  const headers = {};
  const raw = [];
  text.split(/\r?\n/).forEach(line => {
    if (!line) return;
    const match = line.match(/^([^:]+):\s*(.*)$/);
    if (!match) return;
    const name = match[1].trim().toLowerCase();
    headers[name] = match[2].trim();
    raw.push({ name: match[1].trim(), value: match[2].trim() });
  });
  return { headers, raw };
}

function findHeaderEnd(text, start) {
  const crlf = text.indexOf('\r\n\r\n', start);
  const lf = text.indexOf('\n\n', start);
  if (crlf < 0 && lf < 0) return null;
  if (crlf < 0) return { end: lf, body: lf + 2 };
  if (lf < 0 || crlf <= lf) return { end: crlf, body: crlf + 4 };
  return { end: lf, body: lf + 2 };
}

function readChunked(text, start, limit) {
  let pos = start;
  const chunks = [];
  let total = 0;
  while (pos < text.length && total < limit) {
    const lineEnd = text.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const sizeText = text.slice(pos, lineEnd).split(';')[0].trim();
    const size = parseInt(sizeText, 16);
    if (!Number.isFinite(size)) break;
    pos = lineEnd + 2;
    if (size === 0) break;
    if (pos + size > text.length) break;
    chunks.push(Buffer.from(text.slice(pos, pos + size), 'latin1'));
    total += size;
    pos += size + 2;
  }
  return { body: Buffer.concat(chunks), end: pos };
}

function parseHttpRequests(buffer) {
  const text = buffer.toString('latin1');
  const list = [];
  const pattern = /\b(GET|POST|PUT|HEAD|OPTIONS|DELETE|PATCH|TRACE|CONNECT)\s+(\S+)\s+HTTP\/(\d\.\d)\r?\n/g;
  let match;
  while ((match = pattern.exec(text))) {
    const boundary = findHeaderEnd(text, pattern.lastIndex);
    if (!boundary) break;
    const parsed = parseHeaders(text.slice(pattern.lastIndex, boundary.end));
    const length = Number(parsed.headers['content-length']);
    let bodyStart = boundary.body;
    let bodyEnd = bodyStart;
    if (Number.isFinite(length) && length > 0) bodyEnd = Math.min(text.length, bodyStart + length);
    list.push({
      method: match[1],
      path: match[2],
      version: match[3],
      headers: parsed.headers,
      rawHeaders: parsed.raw,
      bodyStart,
      bodyEnd
    });
    pattern.lastIndex = Math.max(bodyEnd, pattern.lastIndex);
  }
  return list;
}

function parseHttpResponses(buffer) {
  const text = buffer.toString('latin1');
  const list = [];
  const pattern = /HTTP\/(\d\.\d)\s+(\d{3})\s*([^\r\n]*)\r?\n/g;
  let match;
  while ((match = pattern.exec(text))) {
    const boundary = findHeaderEnd(text, pattern.lastIndex);
    if (!boundary) break;
    const parsed = parseHeaders(text.slice(pattern.lastIndex, boundary.end));
    const status = Number(match[2]);
    let bodyStart = boundary.body;
    let bodyEnd = bodyStart;
    let body = Buffer.alloc(0);
    let chunked = false;
    if (status !== 204 && status !== 304) {
      if (/chunked/i.test(parsed.headers['transfer-encoding'] || '')) {
        const decoded = readChunked(text, bodyStart, MAX_OBJECT_BYTES);
        body = decoded.body;
        bodyEnd = decoded.end;
        chunked = true;
      } else if (parsed.headers['content-length'] != null) {
        const length = Number(parsed.headers['content-length']);
        bodyEnd = Math.min(text.length, bodyStart + (Number.isFinite(length) ? length : 0));
        body = Buffer.from(text.slice(bodyStart, Math.min(bodyEnd, bodyStart + MAX_OBJECT_BYTES)), 'latin1');
      } else {
        bodyEnd = Math.min(text.length, bodyStart + MAX_OBJECT_BYTES);
        body = Buffer.from(text.slice(bodyStart, bodyEnd), 'latin1');
      }
    }
    if (status >= 100 && status < 200) {
      pattern.lastIndex = Math.max(bodyEnd, pattern.lastIndex);
      continue;
    }
    list.push({
      version: match[1], status, statusText: match[3].trim(),
      headers: parsed.headers, rawHeaders: parsed.raw,
      bodyStart, bodyEnd, body, chunked
    });
    pattern.lastIndex = Math.max(bodyEnd, pattern.lastIndex);
  }
  return list;
}

function safeFilename(value, fallback) {
  const base = String(value || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : fallback;
}

function filenameFor(request, response, index) {
  const disposition = response.headers['content-disposition'] || '';
  const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (match) {
    try { return safeFilename(decodeURIComponent(match[1]), 'http-object-' + index); }
    catch { return safeFilename(match[1], 'http-object-' + index); }
  }
  try {
    const pathname = new URL(request.path, 'http://placeholder').pathname;
    const base = pathname.split('/').filter(Boolean).pop();
    if (base) return safeFilename(base, 'http-object-' + index);
  } catch { }
  return 'http-object-' + index + '.bin';
}

function buildObjects(details, options) {
  const withData = Boolean(options && options.withData);
  const streams = buildStreams(details);
  const objects = [];
  let totalBytes = 0;
  let index = 0;
  for (const stream of streams.values()) {
    const probe = streamSummary(stream, index);
    const ports = [probe.a.port, probe.b.port];
    const httpPort = ports.some(port => [80, 81, 88, 3128, 8000, 8008, 8080, 8081, 8888].indexOf(Number(port)) >= 0);
    if (!stream.hasHTTP && !httpPort) continue;
    const summary = probe;
    const left = reassemble(stream.segsL, MAX_STREAM_BYTES);
    const right = reassemble(stream.segsR, MAX_STREAM_BYTES);
    const clientBuffer = summary.client.addr === summary.a.addr && summary.client.port === summary.a.port ? left : right;
    const serverBuffer = clientBuffer === left ? right : left;
    const requests = parseHttpRequests(clientBuffer);
    if (!requests.length) continue;
    const responses = parseHttpResponses(serverBuffer);
    requests.forEach((request, position) => {
      const response = responses[position] || null;
      if (!response) return;
      const body = response.body || Buffer.alloc(0);
      const contentType = response.headers['content-type'] || '';
      const isText = /text\/|json|xml|javascript|x-www-form-urlencoded/i.test(contentType);
      const length = body.length;
      const truncated = length > MAX_OBJECT_BYTES || totalBytes + length > MAX_OBJECT_TOTAL;
      const data = truncated ? body.subarray(0, Math.max(0, Math.min(MAX_OBJECT_BYTES, MAX_OBJECT_TOTAL - totalBytes))) : body;
      totalBytes += data.length;
      const id = 'http-' + stream.key.replace(/[^a-z0-9]/gi, '_') + '-' + position;
      const preview = isText && data.length ? data.subarray(0, 400).toString('utf8').replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '·') : '';
      const object = {
        id,
        kind: 'http',
        streamKey: stream.key,
        method: request.method,
        path: request.path,
        host: request.headers.host || '',
        status: response.status,
        statusText: response.statusText,
        contentType,
        length,
        storedLength: data.length,
        chunked: response.chunked,
        filename: filenameFor(request, response, objects.length + 1),
        truncated,
        preview,
        client: summary.client,
        server: summary.server
      };
      if (withData) object.base64 = data.toString('base64');
      objects.push(object);
      if (objects.length >= MAX_OBJECTS) return;
    });
    index += 1;
  }
  return objects;
}

/* --------------------------------------------------------------- public */

function prepare(items, filterExpression, _options) {
  const frames = (items || []).filter(item => item && Buffer.isBuffer(item.frame));
  const details = frames.map((item, index) => dissectFrame(item.frame, {
    id: item.id == null ? index + 1 : item.id,
    tsMillis: item.tsMillis,
    wireLen: item.wireLen
  }));
  const compiled = compile(filterExpression);
  const matched = compiled.empty ? details : details.filter(detail => compiled.test(detail));
  const totalBytes = matched.reduce((sum, detail) => sum + bytesOf(detail), 0);
  return { details: matched, all: details, compiled, totalBytes };
}

function analyze(items, options) {
  const opts = options || {};
  const prepared = prepare(items, opts.filter, opts);
  const details = prepared.details;
  const streams = buildStreams(details);
  const streamList = Array.from(streams.values())
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, opts.maxStreams || 200)
    .map((stream, index) => streamSummary(stream, index));
  let objects = [];
  let objectError = '';
  if (opts.objects !== false) {
    try { objects = buildObjects(details, { withData: Boolean(opts.withData) }); }
    catch (err) { objectError = err.message; }
  }
  const first = details.reduce((min, detail) => detail.tsMillis && (!min || detail.tsMillis < min) ? detail.tsMillis : min, 0);
  const last = details.reduce((max, detail) => detail.tsMillis > max ? detail.tsMillis : max, 0);
  return {
    at: new Date().toISOString(),
    total: prepared.all.length,
    matched: details.length,
    bytes: prepared.totalBytes,
    firstTs: first,
    lastTs: last,
    durationMs: first && last ? Math.max(0, last - first) : 0,
    filter: String(opts.filter || ''),
    filterParsed: prepared.compiled.parsed,
    filterError: prepared.compiled.parsed ? '' : prepared.compiled.error,
    hierarchy: buildHierarchy(details, prepared.totalBytes),
    protocols: buildProtocols(details),
    talkers: buildTalkers(details, opts.top || 40),
    endpoints: buildEndpoints(details, opts.endpoints || 20),
    streams: streamList,
    objects,
    objectError
  };
}

function follow(items, selector) {
  const prepared = prepare(items, '', {});
  return followStream(prepared.all, selector);
}

function objectData(items, id) {
  const prepared = prepare(items, '', {});
  const objects = buildObjects(prepared.all, { withData: true });
  const object = objects.find(entry => entry.id === String(id));
  if (!object) throw new Error('找不到该导出对象（可能已被缓冲区淘汰）');
  return object;
}

module.exports = {
  dissectFrame,
  analyze,
  follow,
  objectData,
  buildObjects,
  buildStreams,
  buildHierarchy,
  buildTalkers,
  reassemble,
  parseHttpRequests,
  parseHttpResponses,
  dnsSummary,
  dnsInfo,
  tlsSummary,
  tlsInfo,
  isakmpInfo,
  ntpInfo,
  dhcpInfo,
  snmpInfo,
  stunInfo,
  tftpInfo,
  quicInfo,
  smb2Info,
  icmpInfo,
  icmpv6Info,
  igmpInfo,
  tcpOptionsText,
  colorKeyOf,
  ipv6Text,
  safeFilename
};
