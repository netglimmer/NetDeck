'use strict';

/* Minimal SNMP v1/v2c/v3 implementation with a hand-written BER codec.
   The project intentionally ships without npm runtime dependencies, so GET,
   GETNEXT, WALK, table assembly, USM (auth/priv) and a Trap receiver are built
   directly on dgram plus node:crypto. Community strings and passphrases live
   only in the request object and are never persisted or written to logs. */

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const dns = require('node:dns');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const mib = require('./mib');

const PDU = {
  get: 0xa0,
  getNext: 0xa1,
  response: 0xa2,
  set: 0xa3,
  trapV1: 0xa4,
  getBulk: 0xa5,
  inform: 0xa6,
  trapV2: 0xa7,
  report: 0xa8
};
const PDU_LABELS = {
  0xa0: 'GetRequest', 0xa1: 'GetNextRequest', 0xa2: 'GetResponse',
  0xa3: 'SetRequest', 0xa4: 'Trap(v1)', 0xa5: 'GetBulkRequest',
  0xa6: 'InformRequest', 0xa7: 'Trap(v2c)', 0xa8: 'Report'
};
const ERROR_TEXT = {
  0: 'noError', 1: 'tooBig', 2: 'noSuchName', 3: 'badValue', 4: 'readOnly',
  5: 'genErr', 6: 'noAccess', 7: 'wrongType', 8: 'wrongLength',
  9: 'wrongEncoding', 10: 'wrongValue', 11: 'noCreation', 12: 'inconsistentValue',
  13: 'resourceUnavailable', 14: 'commitFailed', 15: 'undoFailed',
  16: 'authorizationError', 17: 'notWritable', 18: 'inconsistentName'
};
const TYPE_LABELS = {
  0x02: 'Integer', 0x04: 'OctetString', 0x05: 'Null', 0x06: 'ObjectID',
  0x40: 'IpAddress', 0x41: 'Counter32', 0x42: 'Gauge32', 0x43: 'TimeTicks',
  0x44: 'Opaque', 0x46: 'Counter64', 0x80: 'noSuchObject',
  0x81: 'noSuchInstance', 0x82: 'endOfMibView'
};
const WELL_KNOWN_TRAPS = {
  '1.3.6.1.6.3.1.1.5.1': 'coldStart',
  '1.3.6.1.6.3.1.1.5.2': 'warmStart',
  '1.3.6.1.6.3.1.1.5.3': 'linkDown',
  '1.3.6.1.6.3.1.1.5.4': 'linkUp',
  '1.3.6.1.6.3.1.1.5.5': 'authenticationFailure',
  '1.3.6.1.6.3.1.1.5.6': 'egpNeighborLoss'
};
const V1_GENERIC_TRAPS = ['coldStart', 'warmStart', 'linkDown', 'linkUp', 'authenticationFailure', 'egpNeighborLoss', 'enterpriseSpecific'];

/* --------------------------------------------------------------- BER codec */

function encodeLength(length) {
  if (!Number.isInteger(length) || length < 0) throw new Error('BER 长度无效');
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | bytes.length].concat(bytes));
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content || []);
  return Buffer.concat([Buffer.from([tag & 0xff]), encodeLength(body.length), body]);
}

function encodeOid(text) {
  const arcs = String(text == null ? '' : text).trim().split('.').filter(Boolean).map(Number);
  if (arcs.length < 2 || arcs.some(n => !Number.isInteger(n) || n < 0)) {
    throw new Error('OID 格式无效：' + text);
  }
  if (arcs[0] > 2 || (arcs[0] < 2 && arcs[1] > 39)) throw new Error('OID 起始弧无效：' + text);
  const values = [arcs[0] * 40 + arcs[1]].concat(arcs.slice(2));
  const out = [];
  for (const value of values) {
    const stack = [value & 0x7f];
    let n = Math.floor(value / 128);
    while (n > 0) { stack.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
    out.push.apply(out, stack.reverse());
  }
  return Buffer.from(out);
}

function decodeOid(buffer) {
  const arcs = [];
  let value = 0;
  let open = false;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    value = value * 128 + (byte & 0x7f);
    open = (byte & 0x80) !== 0;
    if (open) continue;
    if (!arcs.length) {
      const first = value < 80 ? Math.floor(value / 40) : 2;
      arcs.push(first, value - first * 40);
    } else {
      arcs.push(value);
    }
    value = 0;
  }
  if (open) throw new Error('OID 编码被截断');
  return arcs.join('.');
}

function encodeSignedInteger(value) {
  let v = BigInt(value);
  const bytes = [];
  for (let guard = 0; guard < 12; guard += 1) {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
    if (v === 0n && !(bytes[0] & 0x80)) break;
    if (v === -1n && (bytes[0] & 0x80)) break;
  }
  return tlv(0x02, Buffer.from(bytes));
}

function encodeUnsigned(tag, value) {
  let v = BigInt(value);
  if (v < 0n) throw new Error('无符号整数不能为负');
  const bytes = [];
  do {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
  } while (v > 0n);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(tag, Buffer.from(bytes));
}

function decodeSignedInteger(content) {
  if (!content.length) return 0;
  let value = BigInt(content[0] & 0x80 ? -1 : 0);
  for (const byte of content) value = (value << 8n) | BigInt(byte);
  return Number(value);
}

function decodeUnsigned(content) {
  let value = 0n;
  for (const byte of content) value = (value << 8n) | BigInt(byte);
  return value;
}

function readTlv(buffer, offset) {
  if (offset + 2 > buffer.length) throw new Error('BER 数据被截断');
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let head = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (!count || count > 4) throw new Error('不支持 BER 长度编码');
    if (offset + 2 + count > buffer.length) throw new Error('BER 数据被截断');
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + buffer[offset + 2 + i];
    head += count;
  }
  const start = offset + head;
  const end = start + length;
  if (end > buffer.length) throw new Error('BER 内容长度超出数据');
  return { tag, length, start, end, content: buffer.subarray(start, end), next: end };
}

function printableText(buffer) {
  let text = '';
  for (const byte of buffer) {
    if (byte === 9 || byte === 10 || byte === 13) text += ' ';
    else if (byte >= 32 && byte < 127) text += String.fromCharCode(byte);
    else if (byte >= 0xc0) text += String.fromCharCode(byte);
    else return null;
  }
  return text;
}

function hexText(buffer) {
  return Array.from(buffer).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

function ticksText(ticks) {
  const total = Number(ticks) || 0;
  const days = Math.floor(total / 8640000);
  const rest = total % 8640000;
  const hours = Math.floor(rest / 360000);
  const minutes = Math.floor((rest % 360000) / 6000);
  const seconds = Math.floor((rest % 6000) / 100);
  const centis = rest % 100;
  const p = n => String(n).padStart(2, '0');
  return (days ? days + ' 天 ' : '') + p(hours) + ':' + p(minutes) + ':' + p(seconds) + '.' + p(centis);
}

function decodeValue(content, tag, depth) {
  if ((depth || 0) > 8) throw new Error('BER 嵌套过深');
  switch (tag) {
    case 0x02: {
      const n = decodeSignedInteger(content);
      return { type: 'Integer', tag, value: n, text: String(n) };
    }
    case 0x04: {
      const text = printableText(content);
      return {
        type: 'OctetString', tag,
        value: text == null ? '0x' + hexText(content).replace(/ /g, '') : text,
        hex: hexText(content),
        printable: text != null
      };
    }
    case 0x05:
      return { type: 'Null', tag, value: null, text: 'NULL' };
    case 0x06: {
      const oid = decodeOid(content);
      return { type: 'ObjectID', tag, value: oid, text: oid };
    }
    case 0x40:
      return { type: 'IpAddress', tag, value: Array.from(content).join('.'), text: Array.from(content).join('.') };
    case 0x41:
    case 0x42: {
      const n = Number(decodeUnsigned(content));
      return { type: TYPE_LABELS[tag], tag, value: n, text: String(n) };
    }
    case 0x43: {
      const n = Number(decodeUnsigned(content));
      return { type: 'TimeTicks', tag, value: n, text: ticksText(n) + ' (' + n + ')' };
    }
    case 0x44:
      return { type: 'Opaque', tag, value: '0x' + hexText(content).replace(/ /g, ''), text: '0x' + hexText(content).replace(/ /g, '') };
    case 0x46: {
      const n = decodeUnsigned(content).toString();
      return { type: 'Counter64', tag, value: n, text: n };
    }
    case 0x80:
    case 0x81:
    case 0x82:
      return { type: TYPE_LABELS[tag], tag, value: null, text: TYPE_LABELS[tag] };
    case 0x30: {
      const items = [];
      let off = 0;
      while (off < content.length) {
        const item = readTlv(content, off);
        items.push(decodeValue(item.content, item.tag, (depth || 0) + 1));
        off = item.next;
      }
      return { type: 'Sequence', tag, value: items, text: items.map(i => i.text).join(', ') };
    }
    default: {
      const text = '0x' + hexText(content).replace(/ /g, '');
      return { type: 'Unknown(0x' + tag.toString(16) + ')', tag, value: text, text };
    }
  }
}

function encodeValue(value) {
  if (value == null) return tlv(0x05, Buffer.alloc(0));
  if (typeof value === 'object' && value.tag) {
    const tag = Number(value.tag);
    if (tag === 0x05) return tlv(0x05, Buffer.alloc(0));
    if (tag === 0x02) return encodeSignedInteger(value.value);
    if (tag === 0x06) return tlv(0x06, encodeOid(value.value));
    if (tag === 0x04) {
      const raw = value.hex ? Buffer.from(String(value.hex).replace(/[^0-9a-f]/gi, ''), 'hex') : Buffer.from(String(value.value == null ? '' : value.value), 'utf8');
      return tlv(0x04, raw);
    }
    if (tag === 0x40) {
      const parts = String(value.value || '').split('.').map(Number);
      return tlv(0x40, Buffer.from(parts));
    }
    if (tag === 0x41 || tag === 0x42 || tag === 0x43 || tag === 0x46) return encodeUnsigned(tag, value.value);
    /* 异常类型（noSuchObject / noSuchInstance / endOfMibView）内容长度为 0。 */
    if (tag === 0x80 || tag === 0x81 || tag === 0x82) return tlv(tag, Buffer.alloc(0));
  }
  if (typeof value === 'string') return tlv(0x04, Buffer.from(value, 'utf8'));
  if (typeof value === 'number') return encodeSignedInteger(value);
  if (typeof value === 'boolean') return encodeSignedInteger(value ? 1 : 0);
  throw new Error('无法编码的 SNMP 值');
}

function encodeVarbind(varbind) {
  const oid = tlv(0x06, encodeOid(varbind && varbind.oid));
  const value = encodeValue(varbind ? varbind.value : null);
  return tlv(0x30, Buffer.concat([oid, value]));
}

function encodePdu(type, requestId, varbinds, extra) {
  const opts = extra || {};
  const parts = [
    encodeSignedInteger(requestId),
    encodeSignedInteger(opts.errorStatus || 0),
    encodeSignedInteger(opts.errorIndex || 0),
    tlv(0x30, Buffer.concat((varbinds || []).map(encodeVarbind)))
  ];
  return tlv(type, Buffer.concat(parts));
}

/* ------------------------------------------------------------ SNMPv3 / USM */

const AUTH_PROTOCOLS = {
  none: { label: '无认证', oid: '1.3.6.1.6.3.10.1.1.1', hash: null, digest: 0, keyLen: 0, aliases: ['noauth', 'nopassword', 'none'] },
  md5: { label: 'MD5', oid: '1.3.6.1.6.3.10.1.1.2', hash: 'md5', digest: 12, keyLen: 16, aliases: ['hmacmd5', 'hmacmd596', 'usmHMACMD5AuthProtocol'] },
  sha: { label: 'SHA', oid: '1.3.6.1.6.3.10.1.1.3', hash: 'sha1', digest: 12, keyLen: 20, aliases: ['sha1', 'hmacsha', 'hmacsha96', 'usmHMACSHAAuthProtocol'] },
  sha224: { label: 'SHA-224', oid: '1.3.6.1.6.3.10.1.1.4', hash: 'sha224', digest: 16, keyLen: 28, aliases: ['sha2', 'hmac128sha224', 'usmHMAC128SHA224AuthProtocol'] },
  sha256: { label: 'SHA-256', oid: '1.3.6.1.6.3.10.1.1.5', hash: 'sha256', digest: 24, keyLen: 32, aliases: ['hmac192sha256', 'usmHMAC192SHA256AuthProtocol'] },
  sha384: { label: 'SHA-384', oid: '1.3.6.1.6.3.10.1.1.6', hash: 'sha384', digest: 32, keyLen: 48, aliases: ['hmac256sha384', 'usmHMAC256SHA384AuthProtocol'] },
  sha512: { label: 'SHA-512', oid: '1.3.6.1.6.3.10.1.1.7', hash: 'sha512', digest: 48, keyLen: 64, aliases: ['hmac384sha512', 'usmHMAC384SHA512AuthProtocol'] }
};
/* AES-192/AES-256 只由 net-snmp 私有 OID 标识，请求报文不携带协议 OID，故不做声明。 */
const PRIV_PROTOCOLS = {
  none: { label: '无加密', oid: '1.3.6.1.6.3.10.1.2.1', keyLen: 0, cipher: null, aliases: ['nopriv', 'none'] },
  aes: { label: 'AES-128', oid: '1.3.6.1.6.3.10.1.2.4', keyLen: 16, cipher: 'aes-128-cfb', saltLen: 8, aliases: ['aes128', 'cfb128aes', 'usmAESPrivProtocol', 'usmAES128PrivProtocol'] },
  aes192: { label: 'AES-192', keyLen: 24, cipher: 'aes-192-cfb', saltLen: 8, aliases: ['aes192'] },
  aes256: { label: 'AES-256', keyLen: 32, cipher: 'aes-256-cfb', saltLen: 8, aliases: ['aes256'] }
};
const LEVELS = { noauthnopriv: 'noAuthNoPriv', authnopriv: 'authNoPriv', authpriv: 'authPriv' };
const USM_STATS = {
  '1.3.6.1.6.3.15.1.1.1': '设备不支持该安全级别',
  '1.3.6.1.6.3.15.1.1.2': '引擎启动/计时超出时间窗（请重试或检查设备时间）',
  '1.3.6.1.6.3.15.1.1.3': '未知用户名（安全名不存在）',
  '1.3.6.1.6.3.15.1.1.4': '未知引擎 ID，已重新发现后重试',
  '1.3.6.1.6.3.15.1.1.5': '认证摘要错误（用户名或认证口令不匹配）',
  '1.3.6.1.6.3.15.1.1.6': '解密失败（加密口令或加密算法不匹配）'
};

function flatten(text) {
  return String(text == null ? '' : text).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function protoKey(table, value, fallback) {
  const key = flatten(value);
  if (!key) return fallback;
  if (table[key]) return key;
  const short = key.replace(/^usm/, '').replace(/(auth|priv)protocol$/, '');
  if (table[short]) return short;
  for (const id of Object.keys(table)) {
    const spec = table[id];
    if (flatten(spec.label) === key || flatten(spec.oid || '') === key) return id;
    if ((spec.aliases || []).some(alias => flatten(alias) === key)) return id;
  }
  throw new Error('不支持的 SNMPv3 算法：' + value);
}

function parseEngineId(value) {
  const text = String(value == null ? '' : value).trim().replace(/^0x/i, '').replace(/[\s:,.]/g, '');
  if (!text) return Buffer.alloc(0);
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(text)) throw new Error('引擎 ID 需为十六进制字符串');
  const buffer = Buffer.from(text, 'hex');
  if (buffer.length < 5 || buffer.length > 32) throw new Error('引擎 ID 长度需为 5-32 字节（10-64 个十六进制字符）');
  return buffer;
}

function resolveV3(options) {
  const opts = options || {};
  const user = String(opts.securityName == null ? (opts.secName == null ? '' : opts.secName) : opts.securityName).trim();
  if (!user) throw new Error('请输入 SNMPv3 用户名');
  if (Buffer.byteLength(user, 'utf8') > 32) throw new Error('SNMPv3 用户名过长（最长 32 字节）');
  const authKey = protoKey(AUTH_PROTOCOLS, opts.authProtocol, 'sha');
  let privKey = protoKey(PRIV_PROTOCOLS, opts.privProtocol, 'aes');
  const auth = AUTH_PROTOCOLS[authKey];
  const priv = PRIV_PROTOCOLS[privKey];
  const authPass = String(opts.authPassphrase == null ? (opts.authPassword == null ? '' : opts.authPassword) : opts.authPassphrase);
  const privPass = String(opts.privPassphrase == null ? (opts.privPassword == null ? '' : opts.privPassword) : opts.privPassphrase);
  let level = LEVELS[flatten(opts.securityLevel == null ? opts.secLevel : opts.securityLevel)] || '';
  if (!level) level = privKey !== 'none' && privPass ? 'authPriv' : authKey !== 'none' && authPass ? 'authNoPriv' : 'noAuthNoPriv';
  if (level !== 'noAuthNoPriv') {
    if (!auth.hash) throw new Error('安全级别为 auth 时必须选择认证算法');
    if (authPass.length < 8) throw new Error('SNMPv3 认证口令至少 8 个字符');
  }
  if (level === 'authPriv') {
    if (!priv.cipher) throw new Error('安全级别为 authPriv 时必须选择加密算法');
    if (privPass.length < 8) throw new Error('SNMPv3 加密口令至少 8 个字符');
  }
  if (level === 'authNoPriv' && privKey !== 'none' && privPass) privKey = 'none';
  return {
    user, level, auth, priv: PRIV_PROTOCOLS[privKey], authPass, privPass,
    context: String(opts.contextName == null ? '' : opts.contextName)
  };
}

/* 口令先按 1,048,576 字节循环填充后哈希，再用 engineID 局部化；AES-192/256 需要
   比哈希输出更长的密钥时按 K ‖ H(K) 链接扩展。这是 net-snmp 的实际口径，与
   RFC 3414 A.2.1 的 HMAC 迭代不同，且局部化哈希取自认证算法而非固定 SHA-1。 */
function localizeKey(password, engineId, hash, needed) {
  const pw = Buffer.from(String(password), 'utf8');
  if (!pw.length) return null;
  const block = Buffer.alloc(1048576);
  for (let i = 0; i < block.length; i += pw.length) pw.copy(block, i);
  const ku = crypto.createHash(hash).update(block).digest();
  let key = crypto.createHash(hash).update(Buffer.concat([ku, engineId || Buffer.alloc(0), ku])).digest();
  while (Number.isFinite(needed) && key.length < needed) {
    key = Buffer.concat([key, crypto.createHash(hash).update(key).digest()]);
  }
  return Number.isFinite(needed) ? key.subarray(0, needed) : key;
}

function usmKeys(v3, engineId) {
  if (!engineId || !engineId.length) return { auth: null, priv: null };
  if (v3.level === 'noAuthNoPriv') return { auth: null, priv: null };
  const auth = localizeKey(v3.authPass, engineId, v3.auth.hash, v3.auth.keyLen);
  const priv = v3.level === 'authPriv' ? localizeKey(v3.privPass, engineId, v3.auth.hash, v3.priv.keyLen) : null;
  return { auth, priv };
}

function privIv(boots, ticks, salt) {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(boots >>> 0, 0);
  iv.writeUInt32BE(ticks >>> 0, 4);
  salt.copy(iv, 8, 0, Math.min(salt.length, 8));
  return iv;
}

function aesCfbEncrypt(cipher, key, iv, data) {
  const handle = crypto.createCipheriv(cipher, key, iv);
  return Buffer.concat([handle.update(data), handle.final()]);
}

/* CFB128 的解密不走同一条路径，不能复用加密句柄。 */
function aesCfbDecrypt(cipher, key, iv, data) {
  const handle = crypto.createDecipheriv(cipher, key, iv);
  return Buffer.concat([handle.update(data), handle.final()]);
}

function headerSize(contentLength) {
  return 1 + encodeLength(contentLength).length;
}

function encodeSecurityParameters(fields) {
  const inner = Buffer.concat(fields);
  const seq = tlv(0x30, inner);
  return { wrapper: tlv(0x04, seq), innerLength: inner.length, seqLength: seq.length };
}

function buildV3Message(options) {
  const opts = options || {};
  const requestId = Number(opts.requestId) || Math.floor(Math.random() * 0x7fffffff);
  const type = PDU[opts.pdu] || Number(opts.pduType) || PDU.get;
  const v3 = opts.usm || resolveV3(opts);
  const varbinds = (opts.oids || opts.varbinds || []).map(item => (typeof item === 'string' ? { oid: item, value: null } : item));
  const engineId = opts.engineId || Buffer.alloc(0);
  const boots = Number(opts.boots) || 0;
  const ticks = Number(opts.ticks) || 0;
  const pdu = encodePdu(type, requestId, varbinds, opts);
  const scoped = tlv(0x30, Buffer.concat([
    tlv(0x04, opts.contextEngineId || engineId),
    tlv(0x04, Buffer.from(v3.context, 'utf8')),
    pdu
  ]));
  const digest = v3.level === 'noAuthNoPriv' ? 0 : v3.auth.digest;
  const salt = v3.level === 'authPriv' ? crypto.randomBytes(v3.priv.saltLen) : Buffer.alloc(0);
  const fields = [
    tlv(0x04, engineId),
    encodeUnsigned(0x02, boots),
    encodeUnsigned(0x02, ticks),
    tlv(0x04, Buffer.from(v3.user, 'utf8')),
    tlv(0x04, Buffer.alloc(digest)),
    tlv(0x04, salt)
  ];
  const sec = encodeSecurityParameters(fields);
  let msgData = scoped;
  if (v3.level === 'authPriv') {
    const keys = opts.privKey ? { priv: opts.privKey } : usmKeys(v3, engineId);
    if (!keys.priv) throw new Error('SNMPv3 加密需要设备引擎 ID');
    msgData = tlv(0x04, aesCfbEncrypt(v3.priv.cipher, keys.priv, privIv(boots, ticks, salt), scoped));
  }
  const flags = (v3.level === 'authPriv' ? 3 : v3.level === 'authNoPriv' ? 1 : 0) | 4;
  const global = tlv(0x30, Buffer.concat([
    encodeSignedInteger(requestId),
    encodeUnsigned(0x02, clamp(opts.maxSize, 484, 2147483647, 65535)),
    tlv(0x04, Buffer.from([flags])),
    encodeUnsigned(0x02, 3)
  ]));
  const body = Buffer.concat([encodeSignedInteger(3), global, sec.wrapper, msgData]);
  const message = tlv(0x30, body);
  const result = {
    buffer: message,
    requestId,
    pdu: type,
    version: 3,
    level: v3.level,
    user: v3.user,
    auth: v3.auth,
    priv: v3.priv,
    engineId,
    boots,
    ticks,
    salt,
    authOffset: 0
  };
  if (!digest) return result;
  /* 摘要覆盖整条报文，因此先把 msgAuthenticationParameters 置零后计算，再回填。 */
  const versionTlv = encodeSignedInteger(3);
  let at = (message.length - body.length) + versionTlv.length + global.length
    + headerSize(sec.seqLength) + headerSize(sec.innerLength);
  for (let i = 0; i < 4; i += 1) at += fields[i].length;
  at += headerSize(digest);
  const scratch = Buffer.from(message);
  scratch.fill(0, at, at + digest);
  const keys = opts.authKey ? { auth: opts.authKey } : usmKeys(v3, engineId);
  if (!keys.auth) throw new Error('SNMPv3 认证需要设备引擎 ID');
  crypto.createHmac(v3.auth.hash, keys.auth).update(scratch).digest().copy(message, at, 0, digest);
  result.authOffset = at;
  return result;
}

function readFieldList(content, offset, limit) {
  const items = [];
  let cursor = offset;
  const end = offset + limit;
  while (cursor < end && items.length < 64) {
    const item = readTlv(content, cursor);
    items.push(item);
    cursor = item.next;
  }
  return items;
}

function parseSecurityParameters(buffer, offset) {
  const wrap = readTlv(buffer, offset);
  if (wrap.tag !== 0x04) throw new Error('SNMPv3 缺少安全参数');
  const seq = readTlv(buffer, wrap.start);
  if (seq.tag !== 0x30 || seq.next !== wrap.next) throw new Error('SNMPv3 USM 安全参数格式错误');
  const fields = readFieldList(buffer, seq.start, seq.length);
  const tags = [0x04, 0x02, 0x02, 0x04, 0x04, 0x04];
  if (fields.length !== 6 || fields.some((field, i) => field.tag !== tags[i]) || fields[5].next !== seq.next) {
    throw new Error('SNMPv3 USM 安全参数不完整或格式错误');
  }
  for (const field of fields.slice(1, 3)) {
    if (!field.content.length || field.content.length > 4 || (field.content[0] & 0x80) ||
        decodeUnsigned(field.content) > 0x7fffffffn) {
      throw new Error('SNMPv3 引擎启动/计时格式无效');
    }
  }
  return {
    wrap,
    fields,
    engineId: fields[0].content,
    boots: Number(decodeUnsigned(fields[1].content)),
    ticks: Number(decodeUnsigned(fields[2].content)),
    user: fields[3].content.toString('utf8'),
    userBuffer: fields[3].content,
    authParam: fields[4].content,
    authParamTlv: fields[4],
    privParam: fields[5].content,
    privParamTlv: fields[5]
  };
}

function parseResponsePdu(pduTlv) {
  if (![PDU.get, PDU.getNext, PDU.set, PDU.getBulk, PDU.response, PDU.report].includes(pduTlv.tag)) {
    throw new Error('SNMP PDU 格式无效：0x' + pduTlv.tag.toString(16));
  }
  const requestIdTlv = readTlv(pduTlv.content, 0);
  const errorStatusTlv = readTlv(pduTlv.content, requestIdTlv.next);
  const errorIndexTlv = readTlv(pduTlv.content, errorStatusTlv.next);
  const varbindList = readTlv(pduTlv.content, errorIndexTlv.next);
  if (requestIdTlv.tag !== 0x02 || !requestIdTlv.content.length || requestIdTlv.content.length > 4 ||
      errorStatusTlv.tag !== 0x02 || errorIndexTlv.tag !== 0x02 ||
      varbindList.tag !== 0x30 || varbindList.next !== pduTlv.content.length) {
    throw new Error('SNMP 响应 PDU 格式错误');
  }
  const errorStatus = decodeSignedInteger(errorStatusTlv.content);
  const errorIndex = decodeSignedInteger(errorIndexTlv.content);
  if (errorStatus < 0 || errorStatus > 18 || errorIndex < 0) throw new Error('SNMP 响应错误字段无效');
  return {
    requestId: decodeSignedInteger(requestIdTlv.content),
    errorStatus,
    errorIndex,
    errorText: ERROR_TEXT[errorStatus] || 'error',
    varbinds: readVarbinds(varbindList.content)
  };
}

/* 返回结构化的 v3 报文；需要密钥才能完成的验签与解密交给 decodeV3Message。 */
function parseV3Envelope(buffer) {
  const outer = readTlv(buffer, 0);
  if (outer.tag !== 0x30 || outer.next !== buffer.length) throw new Error('SNMP 报文不是完整 SEQUENCE');
  const versionTlv = readTlv(buffer, outer.start);
  if (versionTlv.tag !== 0x02 || !versionTlv.content.length || versionTlv.content.length > 4 ||
      decodeSignedInteger(versionTlv.content) !== 3) throw new Error('不是 SNMPv3 报文');
  const globalTlv = readTlv(buffer, versionTlv.next);
  if (globalTlv.tag !== 0x30) throw new Error('SNMPv3 缺少全局消息头');
  const globals = readFieldList(buffer, globalTlv.start, globalTlv.length);
  if (globals.length !== 4 || globals[0].tag !== 0x02 || !globals[0].content.length || globals[0].content.length > 4 ||
      globals[1].tag !== 0x02 || globals[2].tag !== 0x04 || globals[2].content.length !== 1 || globals[3].tag !== 0x02 ||
      globals[3].next !== globalTlv.next) {
    throw new Error('SNMPv3 全局消息头格式错误');
  }
  const flags = globals[2].content[0];
  if (flags & 0xf8) throw new Error('SNMPv3 msgFlags 保留位无效');
  const sec = parseSecurityParameters(buffer, globalTlv.next);
  const dataTlv = readTlv(buffer, sec.wrap.next);
  if (dataTlv.next !== outer.next) throw new Error('SNMPv3 报文包含多余数据');
  return {
    version: 3,
    requestId: decodeSignedInteger(globals[0].content),
    maxSize: decodeUnsigned(globals[1].content),
    flags,
    securityModel: decodeSignedInteger(globals[3].content),
    security: sec,
    dataTlv,
    community: '',
    errorStatus: 0,
    errorIndex: 0,
    errorText: '',
    varbinds: [],
    pdu: null,
    pduLabel: (flags & 0x02) ? '加密报文' : 'Report',
    secure: true
  };
}

function decodeV3Message(buffer, v3, keys) {
  const envelope = parseV3Envelope(buffer);
  const sec = envelope.security;
  const encrypted = (envelope.flags & 0x02) === 0x02;
  const result = {
    ...envelope,
    engineIdHex: sec.engineId.toString('hex'),
    boots: sec.boots,
    ticks: sec.ticks,
    user: sec.user
  };
  if (v3 && v3.level !== 'noAuthNoPriv' && keys && keys.auth && sec.authParam.length) {
    const paramTlv = sec.authParamTlv;
    const scratch = Buffer.from(buffer);
    scratch.fill(0, paramTlv.start, paramTlv.start + paramTlv.length);
    const expect = crypto.createHmac(v3.auth.hash, keys.auth).update(scratch).digest().subarray(0, v3.auth.digest);
    result.authState = sec.authParam.length === expect.length && crypto.timingSafeEqual(expect, sec.authParam) ? 'ok' : 'bad';
  } else {
    result.authState = sec.authParam.length ? 'unknown' : 'none';
  }
  let scopedBytes;
  if (encrypted) {
    if (envelope.dataTlv.tag !== 0x04) throw new Error('SNMPv3 加密 msgData 格式错误');
    if (!v3 || !keys || !keys.priv) throw new Error('无法解密 SNMPv3 响应（缺少加密密钥）');
    try {
      const iv = privIv(sec.boots, sec.ticks, sec.privParam);
      scopedBytes = aesCfbDecrypt(v3.priv.cipher, keys.priv, iv, Buffer.from(envelope.dataTlv.content));
    } catch (err) {
      throw new Error('SNMPv3 响应解密失败（加密协议或口令不匹配）：' + err.message);
    }
  } else if (envelope.dataTlv.tag === 0x04) {
    scopedBytes = Buffer.from(envelope.dataTlv.content);
  } else {
    /* net-snmp 未加密时把 msgData 直接写成 SEQUENCE 而不是 OCTET STRING。 */
    scopedBytes = Buffer.from(buffer.subarray(envelope.dataTlv.start - headerSize(envelope.dataTlv.length), envelope.dataTlv.next));
  }
  let scoped;
  let parts;
  try {
    scoped = readTlv(scopedBytes, 0);
    if (scoped.tag !== 0x30 || scoped.next !== scopedBytes.length) throw new Error('SNMPv3 scopedPdu 格式错误');
    parts = readFieldList(scopedBytes, scoped.start, scoped.length);
    if (parts.length !== 3 || parts[0].tag !== 0x04 || parts[1].tag !== 0x04 || parts[2].next !== scoped.next) {
      throw new Error('SNMPv3 scopedPdu 字段不完整或格式错误');
    }
  } catch (err) {
    if (encrypted) throw new Error('SNMPv3 响应解密失败（加密协议或口令不匹配）：' + err.message);
    throw err;
  }
  result.contextEngineId = parts[0].content;
  result.contextName = parts[1].content.toString('utf8');
  const pduTlv = parts[2];
  result.pdu = pduTlv.tag;
  result.pduLabel = PDU_LABELS[pduTlv.tag] || ('未知 PDU 0x' + pduTlv.tag.toString(16));
  Object.assign(result, parseResponsePdu(pduTlv));
  if (pduTlv.tag === PDU.report) {
    /* usmStats 计数器实例固定为 .0，去掉实例号才能对上含义表。 */
    result.report = result.varbinds.map(row => {
      const base = /\.0$/.test(row.oid) ? row.oid.slice(0, -2) : row.oid;
      return {
        oid: row.oid,
        base,
        name: mib.displayName(base) || base,
        text: USM_STATS[base] || (row.value && row.value.text) || '',
        count: row.value && row.value.value,
        valueTag: row.value && row.value.tag
      };
    });
    result.errorText = result.report.map(item => item.text).filter(Boolean).join('；') || '设备返回 Report';
  }
  return result;
}

function needsEngineRefresh(report) {
  return (report || []).some(item => item.base === '1.3.6.1.6.3.15.1.1.2' || item.base === '1.3.6.1.6.3.15.1.1.4');
}

function validateV1Response(buffer, message, community) {
  const reply = parseMessage(buffer);
  if (reply.version !== message.version) throw new Error('SNMP 响应版本与请求不匹配');
  if (!reply.communityBytes || !reply.communityBytes.equals(Buffer.from(community, 'utf8'))) {
    throw new Error('SNMP 响应团体名与请求不匹配');
  }
  if (reply.requestId !== message.requestId) throw new Error('SNMP 响应 request-id 与请求不匹配');
  if (reply.pdu !== PDU.response) throw new Error('SNMP 响应 PDU 不是 GetResponse');
  const outer = readTlv(buffer, 0);
  const versionTlv = readTlv(outer.content, 0);
  const communityTlv = readTlv(outer.content, versionTlv.next);
  const pduTlv = readTlv(outer.content, communityTlv.next);
  return Object.assign(reply, parseResponsePdu(pduTlv));
}

function expectedV3Flags(v3) {
  return (v3.level === 'authPriv' ? 3 : v3.level === 'authNoPriv' ? 1 : 0) | 4;
}

function validateV3Response(buffer, message, v3, keys, engine) {
  const envelope = parseV3Envelope(buffer);
  const sec = envelope.security;
  if (envelope.securityModel !== 3) throw new Error('SNMPv3 响应 security model 与请求不匹配');
  if (!sec.userBuffer.equals(Buffer.from(v3.user, 'utf8'))) throw new Error('SNMPv3 响应 securityName 与请求不匹配');
  if (envelope.requestId !== message.requestId) throw new Error('SNMPv3 响应 msg ID 与请求不匹配');
  const expectedFlags = expectedV3Flags(v3);
  /* USM Report 可用无认证明文上报用户名/摘要/解密错误；普通响应不得降级。 */
  if (envelope.flags !== expectedFlags && envelope.flags !== 4) {
    throw new Error('SNMPv3 响应安全级别与请求不匹配');
  }
  if (envelope.flags === expectedFlags && expectedFlags !== 4) {
    if (!keys || !keys.auth || keys.auth.length !== v3.auth.keyLen) throw new Error('SNMPv3 响应认证密钥或认证协议不匹配');
    if (sec.authParam.length !== v3.auth.digest) throw new Error('SNMPv3 响应认证摘要长度与认证协议不匹配');
    if (v3.level === 'authPriv' && (!keys.priv || keys.priv.length !== v3.priv.keyLen || sec.privParam.length !== v3.priv.saltLen)) {
      throw new Error('SNMPv3 响应加密密钥、加密协议或隐私参数不匹配');
    }
  } else if (sec.authParam.length || sec.privParam.length) {
    throw new Error('SNMPv3 无认证响应携带认证或隐私参数');
  }
  const reply = decodeV3Message(buffer, v3, keys);
  if (reply.pdu === PDU.response && envelope.flags !== expectedFlags) {
    throw new Error('SNMPv3 GetResponse 安全级别与请求不匹配');
  }
  if (reply.pdu !== PDU.response && reply.pdu !== PDU.report) throw new Error('SNMPv3 响应 PDU 无效');
  if (reply.requestId !== message.requestId) throw new Error('SNMPv3 响应 request-id 与请求不匹配');
  if (envelope.flags !== 4 && reply.authState !== 'ok') throw new Error('SNMPv3 响应认证失败（认证协议或口令不匹配）');
  const refreshReport = reply.pdu === PDU.report && needsEngineRefresh(reply.report);
  if (reply.pdu === PDU.report && envelope.flags === 4 && expectedFlags !== 4) {
    /* 降级 Report 是 USM 错误通道，不能成为伪造业务数据的入口。 */
    if (!reply.report.length || reply.report.some(item => !USM_STATS[item.base] || item.oid !== item.base + '.0' ||
        item.valueTag !== 0x41 || !Number.isInteger(item.count) || item.count < 0)) {
      throw new Error('SNMPv3 无认证 Report 包含非 USM 错误数据');
    }
  }
  if (engine && engine.id.length && (reply.pdu === PDU.response || !refreshReport || !reply.report.some(item => item.base === '1.3.6.1.6.3.15.1.1.4'))) {
    if (!sec.engineId.equals(engine.id)) throw new Error('SNMPv3 响应引擎 ID 与请求不匹配');
  }
  if (engine && engine.id.length && (reply.pdu === PDU.response || !reply.report.some(item => item.base === '1.3.6.1.6.3.15.1.1.2'))) {
    const elapsed = Math.max(0, Math.floor((Date.now() - (message.sentAt || Date.now())) / 100));
    const localTicks = engine.ticks + elapsed;
    if (sec.boots !== engine.boots || Math.abs(sec.ticks - localTicks) > 150) {
      throw new Error('SNMPv3 响应引擎启动时间或计时超出时间窗（±150）');
    }
  }
  if (reply.pdu === PDU.response && (!reply.contextEngineId.equals(engine.id) || reply.contextName !== v3.context)) {
    throw new Error('SNMPv3 响应上下文与请求不匹配');
  }
  return reply;
}

function validateV3Discovery(buffer, message, v3) {
  const plain = { ...v3, level: 'noAuthNoPriv', auth: AUTH_PROTOCOLS.none, priv: PRIV_PROTOCOLS.none };
  const reply = validateV3Response(buffer, message, plain, {}, null);
  if (reply.pdu !== PDU.report) throw new Error('SNMPv3 引擎发现响应不是 Report');
  if (!reply.security.engineId.length || reply.security.engineId.length < 5 || reply.security.engineId.length > 32) {
    throw new Error('设备未返回有效 SNMPv3 引擎 ID');
  }
  return reply;
}

function usmProtocolInfo() {
  return {
    auth: Object.keys(AUTH_PROTOCOLS).map(id => ({ id, label: AUTH_PROTOCOLS[id].label, oid: AUTH_PROTOCOLS[id].oid || '', digest: AUTH_PROTOCOLS[id].digest })),
    priv: Object.keys(PRIV_PROTOCOLS).map(id => ({ id, label: PRIV_PROTOCOLS[id].label, oid: PRIV_PROTOCOLS[id].oid || '', keyLen: PRIV_PROTOCOLS[id].keyLen })),
    levels: ['noAuthNoPriv', 'authNoPriv', 'authPriv']
  };
}

function buildMessage(options) {
  const opts = options || {};
  if (Number(opts.version) === 3) return buildV3Message(opts);
  const version = Number(opts.version) === 0 ? 0 : 1;
  const community = String(opts.community == null ? 'public' : opts.community);
  if (Buffer.byteLength(community, 'utf8') > 255) throw new Error('SNMP 团体名过长');
  const requestId = Number(opts.requestId) || Math.floor(Math.random() * 0x7fffffff);
  const type = PDU[opts.pdu] || Number(opts.pduType) || PDU.get;
  const varbinds = (opts.oids || opts.varbinds || []).map(item => {
    if (typeof item === 'string') return { oid: item, value: null };
    return item;
  });
  const pdu = encodePdu(type, requestId, varbinds, opts);
  return {
    buffer: tlv(0x30, Buffer.concat([
      encodeSignedInteger(version),
      tlv(0x04, Buffer.from(community, 'utf8')),
      pdu
    ])),
    requestId,
    pdu: type,
    version
  };
}

function parseVarbind(content) {
  const oidTlv = readTlv(content, 0);
  if (oidTlv.tag !== 0x06) throw new Error('SNMP varbind 缺少 OID');
  const valueTlv = readTlv(content, oidTlv.next);
  if (valueTlv.next !== content.length) throw new Error('SNMP varbind 包含多余数据');
  return {
    oid: decodeOid(oidTlv.content),
    value: decodeValue(valueTlv.content, valueTlv.tag, 0)
  };
}

function parseMessage(buffer) {
  const outer = readTlv(buffer, 0);
  if (outer.tag !== 0x30 || outer.next !== buffer.length) throw new Error('SNMP 报文不是完整 SEQUENCE');
  const versionTlv = readTlv(outer.content, 0);
  if (versionTlv.tag !== 0x02 || !versionTlv.content.length || versionTlv.content.length > 4) throw new Error('SNMP 报文缺少版本');
  const version = decodeSignedInteger(versionTlv.content);
  if (version === 3) return parseV3Envelope(buffer);
  if (version !== 0 && version !== 1) throw new Error('不支持的 SNMP 版本 ' + version);
  const communityTlv = readTlv(outer.content, versionTlv.next);
  if (communityTlv.tag !== 0x04) throw new Error('SNMP 报文缺少团体名');
  const communityBytes = Buffer.from(communityTlv.content);
  const community = communityBytes.toString('utf8');
  const pduTlv = readTlv(outer.content, communityTlv.next);
  if (pduTlv.next !== outer.content.length) throw new Error('SNMP 报文包含多余数据');
  if (!PDU_LABELS[pduTlv.tag]) throw new Error('未知 SNMP PDU 0x' + pduTlv.tag.toString(16));
  if (pduTlv.tag === PDU.trapV1) {
    const fields = [];
    let off = 0;
    while (off < pduTlv.content.length) {
      const item = readTlv(pduTlv.content, off);
      fields.push(item);
      off = item.next;
    }
    if (fields.length < 6) throw new Error('SNMPv1 Trap 字段不完整');
    const varbindList = fields[fields.length - 1];
    const varbinds = varbindList.tag === 0x30
      ? readVarbinds(varbindList.content)
      : [];
    return {
      version, community, pdu: pduTlv.tag, pduLabel: PDU_LABELS[pduTlv.tag],
      enterprise: decodeOid(fields[0].content),
      agentAddress: Array.from(fields[1].content).join('.'),
      genericTrap: decodeSignedInteger(fields[2].content),
      specificTrap: decodeSignedInteger(fields[3].content),
      timestamp: Number(decodeUnsigned(fields[4].content)),
      varbinds,
      errorStatus: 0, errorIndex: 0, requestId: 0
    };
  }
  const requestIdTlv = readTlv(pduTlv.content, 0);
  const errorStatusTlv = readTlv(pduTlv.content, requestIdTlv.next);
  const errorIndexTlv = readTlv(pduTlv.content, errorStatusTlv.next);
  const varbindList = readTlv(pduTlv.content, errorIndexTlv.next);
  const varbinds = varbindList.tag === 0x30 ? readVarbinds(varbindList.content) : [];
  return {
    version, community, communityBytes,
    pdu: pduTlv.tag,
    pduLabel: PDU_LABELS[pduTlv.tag],
    requestId: decodeSignedInteger(requestIdTlv.content),
    errorStatus: decodeSignedInteger(errorStatusTlv.content),
    errorIndex: decodeSignedInteger(errorIndexTlv.content),
    errorText: ERROR_TEXT[decodeSignedInteger(errorStatusTlv.content)] || 'error',
    varbinds
  };
}

function readVarbinds(content) {
  const rows = [];
  let off = 0;
  while (off < content.length) {
    const item = readTlv(content, off);
    if (item.tag !== 0x30) throw new Error('SNMP varbind 列表格式错误');
    rows.push(parseVarbind(item.content));
    off = item.next;
  }
  return rows;
}

/* ------------------------------------------------------------------ client */

function normalizeHost(value) {
  const host = String(value == null ? '' : value).trim();
  if (!host) throw new Error('请输入 SNMP 设备地址');
  if (host.length > 255) throw new Error('设备地址过长');
  return host;
}

function normalizeOid(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\./, '');
  if (!text) throw new Error('请输入 OID');
  if (/^\d+(\.\d+)+$/.test(text)) return text;
  const resolved = mib.resolveOid(text);
  if (resolved) return resolved;
  throw new Error('OID 格式无效或不认识该 MIB 名称：' + value);
}

function resolveAddress(host, timeoutMs) {
  if (net.isIP(host)) return Promise.resolve({ address: host, family: net.isIP(host) });
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('SNMP 设备地址解析超时'));
    }, Math.max(1000, timeoutMs));
    dns.lookup(host, { all: false }, (err, address, family) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(new Error('无法解析 SNMP 设备地址：' + err.message));
      else resolve({ address, family });
    });
  });
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

class SnmpClient {
  constructor(options) {
    this.logger = options && options.logger;
    this.engines = new Map();
  }

  engineIdFor(key) {
    const entry = this.engines.get(key);
    if (!entry || Date.now() - entry.seenAt > 600000) return null;
    const elapsed = Math.max(0, Math.floor((Date.now() - entry.seenAt) / 100));
    let ticks = entry.ticks + elapsed;
    let boots = entry.boots;
    while (ticks > 0x7fffffff) { ticks -= 0x80000000; boots += 1; }
    return { id: entry.id, boots, ticks, hex: entry.hex };
  }

  async discoverEngine(target) {
    const key = target.host + ':' + target.port;
    const cached = this.engineIdFor(key);
    if (cached) return cached;
    const probe = buildV3Message({
      usm: { ...target.v3, level: 'noAuthNoPriv', auth: AUTH_PROTOCOLS.none, priv: PRIV_PROTOCOLS.none },
      engineId: Buffer.alloc(0),
      boots: 0,
      ticks: 0,
      pdu: 'get',
      oids: ['1.3.6.1.2.1.1.1.0'],
      requestId: Math.floor(Math.random() * 0x7fffffff)
    });
    const raw = await this.exchange(target.host, target.port, probe, target.timeout, target.retries, true);
    const parsed = validateV3Discovery(raw, probe, target.v3);
    const id = parsed.security.engineId;
    this.engines.set(key, {
      id,
      hex: id.toString('hex'),
      boots: parsed.security.boots,
      ticks: parsed.security.ticks,
      seenAt: Date.now()
    });
    return this.engineIdFor(key);
  }

  refreshEngine(host, port) {
    this.engines.delete(host + ':' + port);
  }

  prepare(target) {
    if (target.version !== 3) return Promise.resolve(target);
    if (target.engineIdHex) {
      const id = parseEngineId(target.engineIdHex);
      const boots = Number(target.engineBoots) || 0;
      const ticks = Number(target.engineTicks) || 0;
      if (!Number.isInteger(boots) || boots < 0 || boots > 0x7fffffff ||
          !Number.isInteger(ticks) || ticks < 0 || ticks > 0x7fffffff) {
        throw new Error('SNMPv3 引擎启动时间/计时需为 0-2147483647 的整数');
      }
      return Promise.resolve({
        ...target,
        engine: { id, hex: id.toString('hex'), boots, ticks },
        keys: usmKeys(target.v3, id)
      });
    }
    return this.discoverEngine(target).then(engine => ({
      ...target,
      engine,
      keys: usmKeys(target.v3, engine.id)
    }));
  }

  async sendOnce(session, operation, oids) {
    const target = session;
    const engine = session.engine || { id: Buffer.alloc(0), boots: 0, ticks: 0 };
    const message = buildMessage({
      version: target.version,
      community: target.community,
      usm: target.v3,
      engineId: engine.id,
      boots: engine.boots,
      ticks: engine.ticks,
      authKey: session.keys && session.keys.auth,
      privKey: session.keys && session.keys.priv,
      pdu: operation === 'getNext' ? 'getNext' : 'get',
      oids,
      requestId: Math.floor(Math.random() * 0x7fffffff)
    });
    message.sentAt = Date.now();
    const raw = await this.exchange(target.host, target.port, message, target.timeout, target.retries, target.version === 3);
    if (target.version !== 3) {
      const reply = validateV1Response(raw, message, target.community);
      return {
        requestId: reply.requestId,
        errorStatus: reply.errorStatus,
        errorIndex: reply.errorIndex,
        errorText: reply.errorText,
        pduLabel: reply.pduLabel,
        varbinds: reply.varbinds.map(mib.annotateVarbind),
        raw
      };
    }
    const reply = validateV3Response(raw, message, target.v3, session.keys, engine);
    if (reply.pdu === PDU.response) {
      /* 用已认证的引擎计时推进本地窗口，避免正常 WALK 超过 150 厘秒后误拒绝。 */
      session.engine = { ...engine, boots: reply.boots, ticks: reply.ticks };
      const key = target.host + ':' + target.port;
      if (this.engines.has(key)) {
        this.engines.set(key, { id: engine.id, hex: engine.hex, boots: reply.boots, ticks: reply.ticks, seenAt: Date.now() });
      }
    }
    return {
      requestId: reply.requestId,
      errorStatus: reply.errorStatus,
      errorIndex: reply.errorIndex,
      errorText: reply.errorText,
      pduLabel: reply.pduLabel,
      pdu: reply.pdu,
      varbinds: (reply.varbinds || []).map(mib.annotateVarbind),
      authState: reply.authState,
      report: reply.report,
      engine: { hex: reply.engineIdHex, boots: reply.boots, ticks: reply.ticks },
      raw
    };
  }

  /* GET 命中容器/列/未带实例号的标量时，设备会返回 noSuchObject/noSuchInstance。
     这里按 MIB 常识补一次实例号或下一个节点，并把替换过程写进结果提示。 */
  async repairGet(session, oids, reply) {
    const rows = (reply.varbinds || []).slice();
    const failed = [];
    for (let i = 0; i < oids.length; i += 1) {
      const row = rows[i];
      const type = row && row.value && row.value.type;
      const missing = reply.errorStatus === 2 || type === 'noSuchObject' || type === 'noSuchInstance';
      if (missing) failed.push({ index: i, oid: oids[i] });
    }
    if (!failed.length) return rows;
    if (failed.length === oids.length && oids.length > 1 && reply.errorStatus === 2) {
      const combined = [];
      for (let i = 0; i < oids.length; i += 1) {
        const single = await this.sendOnce(session, 'get', [oids[i]]).catch(() => null);
        const row = single && single.varbinds && single.varbinds[0];
        combined.push(row || { oid: oids[i], value: { type: 'Unknown', value: null, text: '' }, hint: '读取失败' });
        if (row && (row.value.type === 'noSuchObject' || row.value.type === 'noSuchInstance' || single.errorStatus === 2)) {
          const repaired = await this.repairOid(session, oids[i]);
          if (repaired) combined[combined.length - 1] = repaired;
        }
      }
      return combined;
    }
    for (const item of failed) {
      const repaired = await this.repairOid(session, item.oid);
      if (repaired) rows[item.index] = repaired;
    }
    return rows;
  }

  async repairOid(session, oid) {
    const attempts = [
      { oid: oid + '.0', kind: 'scalar' },
      { oid, kind: 'next' }
    ];
    for (const attempt of attempts) {
      let reply = null;
      try {
        reply = await this.sendOnce(session, attempt.kind === 'next' ? 'getNext' : 'get', [attempt.oid]);
      } catch {
        continue;
      }
      const row = reply && reply.varbinds && reply.varbinds[0];
      if (!row) continue;
      const type = row.value && row.value.type;
      if (type === 'noSuchObject' || type === 'noSuchInstance' || type === 'endOfMibView') continue;
      if (reply.errorStatus) continue;
      if (attempt.kind === 'next' && !(row.oid === oid || row.oid.indexOf(oid + '.') === 0)) continue;
      row.requested = oid;
      row.hint = attempt.kind === 'scalar'
        ? '该 OID 为标量类型，已按 ' + oid + '.0 读取'
        : '该 OID 为容器/表列，已返回其下首个可读节点 ' + row.oid;
      return row;
    }
    return null;
  }

  async request(params) {
    const opts = params || {};
    const host = normalizeHost(opts.host);
    const port = clamp(opts.port, 1, 65535, 161);
    const version = Number(opts.version) === 3 ? 3 : (Number(opts.version) === 0 ? 0 : 1);
    const timeout = clamp(opts.timeout, 200, 10000, 1500);
    const retries = clamp(opts.retries, 0, 5, 1);
    const community = version === 3 ? '' : String(opts.community == null ? '' : opts.community);
    if (version !== 3 && !community.length) throw new Error('请输入 SNMP 团体名');
    const v3 = version === 3 ? resolveV3(opts) : null;
    const operation = ['get', 'getNext', 'walk'].indexOf(opts.operation) >= 0 ? opts.operation : 'get';
    const target = { host, port, version, community, timeout, retries, v3, engineIdHex: opts.engineId, engineBoots: opts.engineBoots, engineTicks: opts.engineTicks };
    if (operation === 'walk') return this.walk({ ...opts, ...target });
    const oids = Array.isArray(opts.oids) && opts.oids.length ? opts.oids.map(normalizeOid) : [normalizeOid(opts.oid)];
    const session = await this.prepare(target);
    let active = session;
    const pduKind = operation === 'getNext' ? 'getNext' : 'get';
    let reply = await this.sendOnce(active, pduKind, oids);
    if (version === 3 && reply.report && needsEngineRefresh(reply.report)) {
      this.refreshEngine(host, port);
      /* 手工填写的引擎 ID 已被设备拒绝，重试时改用自动发现到的引擎 ID。 */
      active = await this.prepare({ ...target, engineIdHex: '', engineBoots: 0, engineTicks: 0 });
      reply = await this.sendOnce(active, pduKind, oids);
    }
    const varbinds = reply.report
      ? reply.report.map(item => ({
        oid: item.oid,
        name: item.name,
        value: { type: 'Counter32', value: item.count, text: item.count == null ? '' : String(item.count) },
        hint: item.text
      }))
      : (operation === 'get' ? await this.repairGet(active, oids, reply) : reply.varbinds);
    /* 只有确实是 noSuchName 且已被修复路径替换成可读节点时，才丢掉原错误；
       authorizationError 之类的拒绝必须原样上界面。 */
    let errorStatus = reply.errorStatus || 0;
    let errorText = reply.errorText || '';
    if (!reply.report && operation === 'get' && errorStatus === 2 && varbinds.some(row => row && row.requested)) {
      const unreadable = varbinds.some(row => !row || !row.value
        || row.value.type === 'noSuchObject' || row.value.type === 'noSuchInstance' || row.value.type === 'endOfMibView');
      if (!unreadable) { errorStatus = 0; errorText = ''; }
    }
    return {
      version,
      operation,
      host,
      port,
      securityLevel: v3 ? v3.level : '',
      securityName: v3 ? v3.user : '',
      engineId: active.engine ? active.engine.hex : '',
      authState: reply.authState || '',
      report: reply.report || null,
      requestId: reply.requestId,
      errorStatus,
      errorIndex: reply.errorIndex,
      errorText,
      pduLabel: reply.pduLabel,
      varbinds
    };
  }

  async walk(params) {
    const opts = params || {};
    const host = normalizeHost(opts.host);
    const port = clamp(opts.port, 1, 65535, 161);
    const version = Number(opts.version) === 3 ? 3 : (Number(opts.version) === 0 ? 0 : 1);
    const timeout = clamp(opts.timeout, 200, 10000, 1500);
    const retries = clamp(opts.retries, 0, 5, 1);
    const community = version === 3 ? '' : String(opts.community == null ? '' : opts.community);
    if (version !== 3 && !community.length) throw new Error('请输入 SNMP 团体名');
    const v3 = version === 3 ? resolveV3(opts) : null;
    const target = { host, port, version, community, timeout, retries, v3, engineIdHex: opts.engineId, engineBoots: opts.engineBoots, engineTicks: opts.engineTicks };
    let session = await this.prepare(target);
    const root = normalizeOid(opts.oid || '1.3.6.1.2.1.1');
    const maxRows = clamp(opts.maxRows, 1, 5000, 1000);
    const rows = [];
    let cursor = root;
    let refreshed = false;
    let authState = '';
    const startedAt = Date.now();
    for (let i = 0; i < maxRows; i += 1) {
      if (opts.shouldStop && opts.shouldStop()) break;
      let reply = await this.sendOnce(session, 'getNext', [cursor]);
      if (version === 3 && reply.report) {
        if (!refreshed && needsEngineRefresh(reply.report)) {
          refreshed = true;
          this.refreshEngine(host, port);
          session = await this.prepare({ ...target, engineIdHex: '', engineBoots: 0, engineTicks: 0 });
          reply = await this.sendOnce(session, 'getNext', [cursor]);
        }
        if (reply.report) throw new Error('SNMPv3 安全处理失败：' + (reply.errorText || '设备返回 Report'));
      }
      if (version === 3 && reply.authState === 'bad') authState = 'bad';
      else if (version === 3 && !authState && reply.authState) authState = reply.authState;
      if (reply.errorStatus) {
        if (reply.errorStatus === 2 && rows.length) break;
        throw new Error('SNMP 返回错误：' + (reply.errorText || reply.errorStatus) + (reply.errorIndex ? '（第 ' + reply.errorIndex + ' 个 OID）' : ''));
      }
      const row = reply.varbinds && reply.varbinds[0];
      if (!row) break;
      if (row.value && (row.value.type === 'endOfMibView' || row.value.type === 'noSuchObject' || row.value.type === 'noSuchInstance')) break;
      if (!(row.oid === root || row.oid.indexOf(root + '.') === 0)) break;
      rows.push(row);
      cursor = row.oid;
      if (Date.now() - startedAt > 45000) break;
    }
    return {
      version,
      operation: 'walk',
      host,
      port,
      root,
      securityLevel: v3 ? v3.level : '',
      securityName: v3 ? v3.user : '',
      engineId: session.engine ? session.engine.hex : '',
      authState,
      varbinds: rows,
      truncated: rows.length >= maxRows,
      elapsedMs: Date.now() - startedAt
    };
  }

  exchange(host, port, message, timeout, retries, v3) {
    return resolveAddress(host, timeout).then(target => new Promise((resolve, reject) => {
      const family = target.family === 6 ? 'udp6' : 'udp4';
      const socket = dgram.createSocket(family);
      let settled = false;
      let attempt = 0;
      let timer = null;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch { }
        if (err) reject(err);
        else resolve(value);
      };
      const send = () => {
        attempt += 1;
        socket.send(message.buffer, 0, message.buffer.length, port, target.address, err => {
          if (err) finish(new Error('SNMP 发送失败：' + err.message));
        });
        timer = setTimeout(() => {
          if (attempt <= retries) send();
          else finish(new Error('SNMP 请求超时（' + timeout + ' ms × ' + (retries + 1) + ' 次）'));
        }, timeout);
      };
      socket.on('error', err => finish(new Error('SNMP 套接字错误：' + err.message)));
      socket.on('message', buffer => {
        /* 请求关联与认证校验统一在 sendOnce/discoverEngine 中进行，避免把
           伪造的 ID、版本或安全级别不匹配误报成普通超时。 */
        try {
          if (v3) parseV3Envelope(buffer);
          else parseMessage(buffer);
        } catch { return; }
        finish(null, buffer);
      });
      try {
        socket.bind(0, () => send());
      } catch (err) {
        finish(new Error('SNMP 套接字初始化失败：' + err.message));
      }
    }));
  }
}

/* ----------------------------------------------------------- table helpers */

function suffixOf(oid, prefix) {
  const text = String(oid || '');
  const root = String(prefix || '');
  if (text === root) return '';
  return text.indexOf(root + '.') === 0 ? text.slice(root.length + 1) : null;
}

function mergeTable(columns, walks) {
  const byIndex = new Map();
  const cols = Array.isArray(columns) ? columns : [];
  cols.forEach(column => {
    const rows = (walks && walks[column.key]) || [];
    rows.forEach(row => {
      const index = suffixOf(row.oid, column.oid);
      if (index == null) return;
      if (!byIndex.has(index)) byIndex.set(index, { index, values: {} });
      byIndex.get(index).values[column.key] = row.value;
    });
  });
  const rows = Array.from(byIndex.values());
  rows.sort((a, b) => {
    if (a.index === b.index) return 0;
    const nums = [a.index, b.index].map(v => /^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : null);
    if (nums[0] && nums[1]) {
      const len = Math.max(nums[0].length, nums[1].length);
      for (let i = 0; i < len; i += 1) {
        const diff = (nums[0][i] || 0) - (nums[1][i] || 0);
        if (diff) return diff;
      }
      return 0;
    }
    return a.index.localeCompare(b.index);
  });
  return { columns: cols.map(c => ({ key: c.key, label: c.label, oid: c.oid })), rows };
}

/* ----------------------------------------------------------------- traffic */

const IF_OPER_STATUS = { 1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown' };
const IF_ADMIN_STATUS = { 1: 'up', 2: 'down', 3: 'testing' };

function enrichRow(row, columnKey) {
  const value = row && row.value;
  if (!value) return row;
  const text = String(value.text == null ? value.value : value.text);
  let hint = '';
  if (columnKey === 'oper') hint = IF_OPER_STATUS[Number(value.value)] || '';
  else if (columnKey === 'admin') hint = IF_ADMIN_STATUS[Number(value.value)] || '';
  else if (columnKey === 'phys' && value.printable) {
    const bytes = Buffer.from(String(value.hex || '').replace(/ /g, ''), 'hex');
    if (bytes.length === 6) hint = Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  }
  /* 变体列没有专门规则时沿用 MIB 标注的枚举含义。 */
  if (!hint) hint = String(value.hint || '');
  return { type: value.type, value: value.value, text, hint };
}

/* ------------------------------------------------------------------ traps */

class TrapReceiver extends EventEmitter {
  constructor(options) {
    super();
    this.port = (options && options.port) || 162;
    this.host = (options && options.host) || '0.0.0.0';
    this.socket = null;
    this.status = 'idle';
    this.error = '';
    this.startedAt = 0;
    this.entries = [];
    this.nextId = 1;
  }

  state() {
    return {
      status: this.status,
      running: this.status === 'running',
      port: this.port,
      host: this.host,
      error: this.error,
      startedAt: this.startedAt,
      received: this.entries.length,
      entries: this.entries.slice(0, 200)
    };
  }

  async start(options) {
    const opts = options || {};
    if (this.socket) return this.state();
    const port = clamp(opts.port, 1, 65535, 162);
    const host = String(opts.host || '0.0.0.0').trim() || '0.0.0.0';
    const socket = dgram.createSocket(net.isIP(host) === 6 ? 'udp6' : 'udp4');
    this.status = 'starting';
    this.error = '';
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        try { socket.close(); } catch { }
        this.status = err ? 'error' : 'idle';
        this.error = err ? err.message : '';
        if (err) reject(err); else resolve();
      };
      socket.once('error', done);
      socket.on('message', (buffer, remote) => this.handle(buffer, remote));
      socket.bind(port, host, () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', done);
        this.socket = socket;
        this.port = port;
        this.host = host;
        this.status = 'running';
        this.startedAt = Date.now();
        this.error = '';
        socket.on('error', err => {
          this.error = err.message;
          this.status = 'error';
          this.emit('state', this.state());
        });
        resolve();
      });
    });
    this.emit('state', this.state());
    return this.state();
  }

  handle(buffer, remote) {
    let message;
    try { message = parseMessage(buffer); } catch (err) {
      this.emit('log', { level: 'warn', text: '忽略无效 SNMP 报文：' + err.message });
      return;
    }
    if (message.pdu !== PDU.trapV1 && message.pdu !== PDU.trapV2) return;
    const now = new Date().toISOString();
    const varbinds = message.varbinds || [];
    const find = oid => varbinds.find(row => row.oid === oid);
    let trapOid = '';
    let summary = '';
    if (message.pdu === PDU.trapV2) {
      const oidRow = find('1.3.6.1.6.3.1.1.4.1.0');
      trapOid = oidRow && oidRow.value ? String(oidRow.value.value) : '';
      summary = WELL_KNOWN_TRAPS[trapOid] || trapOid || 'SNMP Trap';
    } else {
      trapOid = message.enterprise + '.0.' + message.genericTrap;
      summary = V1_GENERIC_TRAPS[message.genericTrap] || ('generic ' + message.genericTrap);
      if (message.genericTrap === 6) summary += ' / ' + message.specificTrap;
    }
    const entry = {
      id: this.nextId++,
      at: now,
      source: remote ? (remote.address + ':' + remote.port) : '—',
      family: remote && net.isIP(remote.address) === 6 ? 6 : 4,
      version: message.version,
      pdu: message.pdu === PDU.trapV1 ? 'v1' : 'v2c',
      trapOid,
      summary,
      varbinds
    };
    this.entries.unshift(entry);
    while (this.entries.length > 500) this.entries.pop();
    this.emit('trap', entry);
    this.emit('state', this.state());
  }

  async stop() {
    const socket = this.socket;
    this.socket = null;
    this.status = 'idle';
    this.startedAt = 0;
    if (socket) {
      await new Promise(resolve => {
        try { socket.close(() => resolve()); } catch { resolve(); }
      });
    }
    this.emit('state', this.state());
    return this.state();
  }

  clear() {
    this.entries = [];
    this.emit('state', this.state());
    return this.state();
  }

  forceClose() {
    if (this.socket) {
      try { this.socket.close(); } catch { }
      this.socket = null;
    }
    this.status = 'idle';
  }
}

/* ----------------------------------------------------------------- presets */

const PRESETS = {
  system: {
    label: '系统信息', mode: 'get',
    oids: [
      '1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.2.0', '1.3.6.1.2.1.1.3.0',
      '1.3.6.1.2.1.1.4.0', '1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.6.0',
      '1.3.6.1.2.1.1.7.0'
    ]
  },
  interfaces: {
    label: '接口表 (IF-MIB)', mode: 'table',
    columns: [
      { key: 'index', label: '索引', oid: '1.3.6.1.2.1.2.2.1.1' },
      { key: 'descr', label: '接口', oid: '1.3.6.1.2.1.2.2.1.2' },
      { key: 'type', label: '类型', oid: '1.3.6.1.2.1.2.2.1.3' },
      { key: 'speed', label: '速率 (bps)', oid: '1.3.6.1.2.1.2.2.1.5' },
      { key: 'admin', label: '管理状态', oid: '1.3.6.1.2.1.2.2.1.7' },
      { key: 'oper', label: '运行状态', oid: '1.3.6.1.2.1.2.2.1.8' },
      { key: 'inOctets', label: '接收字节', oid: '1.3.6.1.2.1.2.2.1.10' },
      { key: 'inErrors', label: '接收错误', oid: '1.3.6.1.2.1.2.2.1.14' },
      { key: 'outOctets', label: '发送字节', oid: '1.3.6.1.2.1.2.2.1.16' },
      { key: 'outErrors', label: '发送错误', oid: '1.3.6.1.2.1.2.2.1.20' }
    ]
  },
  ifx: {
    label: '接口扩展表 (IF-MIB / ifXTable)', mode: 'table',
    columns: [
      { key: 'name', label: '接口名', oid: '1.3.6.1.2.1.31.1.1.1.1' },
      { key: 'highSpeed', label: '速率 (Mbps)', oid: '1.3.6.1.2.1.31.1.1.1.15' },
      { key: 'inHC', label: '接收字节 (64 位)', oid: '1.3.6.1.2.1.31.1.1.1.6' },
      { key: 'outHC', label: '发送字节 (64 位)', oid: '1.3.6.1.2.1.31.1.1.1.10' },
      { key: 'alias', label: '别名', oid: '1.3.6.1.2.1.31.1.1.1.18' }
    ]
  },
  ipAddr: {
    label: 'IP 地址表 (IP-MIB)', mode: 'table',
    columns: [
      { key: 'addr', label: '地址', oid: '1.3.6.1.2.1.4.20.1.1' },
      { key: 'ifIndex', label: '接口索引', oid: '1.3.6.1.2.1.4.20.1.2' },
      { key: 'mask', label: '掩码', oid: '1.3.6.1.2.1.4.20.1.3' }
    ]
  },
  arp: {
    label: 'ARP 表 (IP-MIB)', mode: 'table',
    columns: [
      { key: 'ifIndex', label: '接口索引', oid: '1.3.6.1.2.1.4.22.1.1' },
      { key: 'phys', label: '物理地址', oid: '1.3.6.1.2.1.4.22.1.2' },
      { key: 'netAddr', label: 'IP 地址', oid: '1.3.6.1.2.1.4.22.1.3' },
      { key: 'type', label: '类型', oid: '1.3.6.1.2.1.4.22.1.4' }
    ]
  },
  routes: {
    label: '路由表 (IP-MIB)', mode: 'table',
    columns: [
      { key: 'dest', label: '目标', oid: '1.3.6.1.2.1.4.21.1.1' },
      { key: 'ifIndex', label: '接口索引', oid: '1.3.6.1.2.1.4.21.1.2' },
      { key: 'nextHop', label: '下一跳', oid: '1.3.6.1.2.1.4.21.1.7' },
      { key: 'metric', label: '度量值', oid: '1.3.6.1.2.1.4.21.1.11' }
    ]
  }
};

function presetInfo() {
  return Object.keys(PRESETS).map(id => ({
    id,
    label: PRESETS[id].label,
    mode: PRESETS[id].mode,
    oids: PRESETS[id].oids || [],
    columns: PRESETS[id].columns || []
  }));
}

module.exports = {
  PDU,
  PDU_LABELS,
  ERROR_TEXT,
  TYPE_LABELS,
  WELL_KNOWN_TRAPS,
  AUTH_PROTOCOLS,
  PRIV_PROTOCOLS,
  USM_STATS,
  PRESETS,
  presetInfo,
  usmProtocolInfo,
  encodeLength,
  encodeOid,
  decodeOid,
  encodeSignedInteger,
  encodeUnsigned,
  encodeValue,
  buildMessage,
  buildV3Message,
  parseMessage,
  parseV3Envelope,
  decodeV3Message,
  decodeValue,
  ticksText,
  suffixOf,
  mergeTable,
  enrichRow,
  normalizeOid,
  localizeKey,
  parseEngineId,
  resolveV3,
  SnmpClient,
  TrapReceiver
};
