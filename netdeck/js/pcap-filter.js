/* NetDeck — display filter for capture summaries and deep packet details.

   The same implementation runs in the renderer (window.PcapFilter) and in the
   engine (module.exports), so the table and the analysis view never disagree
   about what a filter means.

   Supported grammar (case-insensitive, libpcap-like subset):
     tcp udp icmp icmp6 arp ip ipv4 ipv6 dns http tls dhcp ssdp mdns vlan
     host X | src host X | dst host X
     net 10.0.0.0/8 | src net … | dst net …
     port 443 | src port 443 | dst port 443   (service names accepted)
     portrange 1-1024
     len > 100 | greater 100 | less 100
     contains "text" | frame contains "text"
     proto HTTP
     ! expr | not expr | expr && expr | expr and expr | expr || expr | expr or expr
     ( expr )      — adjacent primitives are ANDed, e.g. "tcp port 443"
   An expression that does not parse degrades to a plain substring search over
   the summary, which is what the old filter box always did. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PcapFilter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SERVICES = {
    ftp: 21, ssh: 22, telnet: 23, smtp: 25, dns: 53, dhcp: [67, 68], tftp: 69,
    http: 80, https: 443, snmp: 161, snmptrap: 162, kerberos: 88, ntp: 123,
    imap: 143, ldap: 389, smb: 445, syslog: 514, smtps: 465, imaps: 993,
    pop3: 110, pop3s: 995, mysql: 3306, rdp: 3389, postgres: 5432,
    redis: 6379, httpalt: 8080, httpsalt: 8443
  };

  function tokenize(input) {
    const tokens = [];
    let i = 0;
    while (i < input.length) {
      const ch = input[i];
      if (/\s/.test(ch)) { i += 1; continue; }
      if (ch === '(' || ch === ')' || ch === '!') { tokens.push(ch); i += 1; continue; }
      if (ch === '&' && input[i + 1] === '&') { tokens.push('&&'); i += 2; continue; }
      if (ch === '|' && input[i + 1] === '|') { tokens.push('||'); i += 2; continue; }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        let text = '';
        while (i < input.length && input[i] !== quote) {
          if (input[i] === '\\' && i + 1 < input.length) { text += input[i + 1]; i += 2; }
          else { text += input[i]; i += 1; }
        }
        i += 1;
        tokens.push({ quoted: text });
        continue;
      }
      let word = '';
      while (i < input.length && !/\s/.test(input[i]) && '()!&|'.indexOf(input[i]) < 0) {
        word += input[i];
        i += 1;
      }
      if (word) tokens.push(word);
    }
    return tokens;
  }

  function layersOf(packet) {
    if (packet && Array.isArray(packet.layers) && packet.layers.length) {
      return packet.layers.map(layer => String(layer).toUpperCase());
    }
    const proto = String((packet && packet.proto) || '').toUpperCase();
    const cls = String((packet && packet.protoClass) || '').toLowerCase();
    const layers = ['ETHERNET'];
    if (proto === 'ARP') { layers.push('ARP'); return layers; }
    if (proto.indexOf('IPV6') === 0 || proto.indexOf('ICMPV6') === 0) layers.push('IPV6');
    else layers.push('IPV4');
    if (cls === 'tcp' || proto === 'TCP') layers.push('TCP');
    else if (cls === 'udp' || proto === 'UDP') layers.push('UDP');
    else if (proto.indexOf('ICMP') === 0) layers.push(proto.indexOf('V6') > 0 ? 'ICMPV6' : 'ICMP');
    if (proto === 'HTTP') layers.push('HTTP');
    if (proto.indexOf('TLS') === 0) layers.push('TLS');
    if (proto === 'DNS' || proto === 'MDNS') layers.push('DNS');
    if (proto === 'SSDP') layers.push('SSDP');
    if (proto === 'DHCP' || proto === 'BOOTP') layers.push('DHCP');
    if (proto === 'SMB2' || proto === 'SMB') layers.push('SMB');
    if (proto && ['TCP', 'UDP', 'ICMP', 'ICMPV6', 'ARP', 'IPV4', 'IPV6', 'RAW', 'ETHERNET'].indexOf(proto) < 0 && layers.indexOf(proto) < 0) layers.push(proto);
    return layers;
  }

  function addressText(packet, direction) {
    if (direction === 'src') return String((packet && packet.src) || '');
    if (direction === 'dst') return String((packet && packet.dst) || '');
    return String((packet && packet.src) || '') + ' ' + String((packet && packet.dst) || '');
  }

  function portText(packet, direction) {
    if (direction === 'src') return packet && packet.srcPort;
    if (direction === 'dst') return packet && packet.dstPort;
    return null;
  }

  function ipv4ToInt(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 0 || n > 255) return null;
      value = (value * 256) + n;
    }
    return value;
  }

  function inCidr(ip, cidr) {
    const [base, bitsText] = String(cidr).split('/');
    const bits = Number(bitsText);
    const a = ipv4ToInt(ip);
    const b = ipv4ToInt(base);
    if (a == null || b == null) return String(ip).toLowerCase() === String(base).toLowerCase();
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return a === b;
    if (bits === 0) return true;
    const mask = bits === 32 ? 0xffffffff : ((0xffffffff << (32 - bits)) >>> 0);
    return ((a & mask) >>> 0) === ((b & mask) >>> 0);
  }

  function portMatches(value, wanted) {
    if (value == null || value === '') return false;
    const port = Number(value);
    if (!Number.isFinite(port)) return false;
    if (Array.isArray(wanted)) return wanted.indexOf(port) >= 0;
    return port === wanted;
  }

  function servicePorts(value) {
    const key = String(value || '').toLowerCase();
    if (SERVICES[key] != null) return SERVICES[key];
    const port = Number(key);
    return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
  }

  function has(layers, name) { return layers.indexOf(name) >= 0; }

  function protoPredicate(name) {
    const key = String(name || '').toLowerCase();
    return function (packet) {
      const layers = layersOf(packet);
      const proto = String((packet && packet.proto) || '').toUpperCase();
      switch (key) {
        case 'tcp': return has(layers, 'TCP');
        case 'udp': return has(layers, 'UDP');
        case 'icmp': return has(layers, 'ICMP');
        case 'icmp6': case 'icmpv6': return has(layers, 'ICMPV6');
        case 'arp': return has(layers, 'ARP');
        case 'vlan': return has(layers, 'VLAN');
        case 'ip': return has(layers, 'IPV4') || has(layers, 'IPV6');
        case 'ipv4': case 'ip4': return has(layers, 'IPV4');
        case 'ipv6': case 'ip6': return has(layers, 'IPV6');
        case 'dns': return has(layers, 'DNS') || proto === 'DNS' || proto === 'MDNS';
        case 'mdns': return proto === 'MDNS';
        case 'http': return has(layers, 'HTTP') || proto.indexOf('HTTP') === 0;
        case 'tls': case 'ssl': return has(layers, 'TLS') || proto.indexOf('TLS') === 0;
        case 'dhcp': return has(layers, 'DHCP');
        case 'ssdp': return has(layers, 'SSDP') || proto === 'SSDP';
        case 'smb': return has(layers, 'SMB') || has(layers, 'SMB2') || proto.indexOf('SMB') === 0;
        case 'ssh': return has(layers, 'SSH') || proto === 'SSH';
        case 'igmp': return has(layers, 'IGMP') || proto === 'IGMP';
        case 'isakmp': case 'ike': return has(layers, 'ISAKMP') || proto === 'ISAKMP';
        case 'esp': return has(layers, 'ESP') || proto === 'ESP';
        case 'ntp': return has(layers, 'NTP') || proto === 'NTP';
        case 'snmp': return has(layers, 'SNMP') || proto === 'SNMP';
        case 'quic': return has(layers, 'QUIC') || proto === 'QUIC';
        default: return has(layers, key.toUpperCase()) || proto === key.toUpperCase();
      }
    };
  }

  function substring(packet, needle) {
    const haystack = [
      packet && packet.src, packet && packet.dst, packet && packet.proto,
      packet && packet.info, (packet && packet.layers || []).join(' ')
    ].join(' ').toLowerCase();
    return haystack.indexOf(String(needle).toLowerCase()) >= 0;
  }

  function compile(expression) {
    const text = String(expression == null ? '' : expression).trim();
    if (!text) return { test: function () { return true; }, parsed: true, empty: true };
    let tokens;
    try { tokens = tokenize(text); } catch (err) { return fallback(text, err.message); }
    let pos = 0;
    const peek = () => tokens[pos];
    const take = () => tokens[pos++];

    function valueOf(token) {
      if (token && typeof token === 'object' && 'quoted' in token) return token.quoted;
      return String(token == null ? '' : token);
    }

    function parseOr() {
      let left = parseAnd();
      while (peek() === '||' || peek() === 'or') {
        take();
        const right = parseAnd();
        const prev = left;
        left = function (packet) { return prev(packet) || right(packet); };
      }
      return left;
    }

    function parseAnd() {
      let left = parseUnary();
      for (;;) {
        const token = peek();
        if (token === '&&' || token === 'and') take();
        else if (token == null || token === ')' || token === '||' || token === 'or') break;
        /* libpcap treats juxtaposition as AND: "tcp port 80". */
        const right = parseUnary();
        const prev = left;
        left = function (packet) { return prev(packet) && right(packet); };
      }
      return left;
    }

    function parseUnary() {
      if (peek() === '!' || peek() === 'not') {
        take();
        const inner = parseUnary();
        return function (packet) { return !inner(packet); };
      }
      if (peek() === '(') {
        take();
        const inner = parseOr();
        if (take() !== ')') throw new Error('缺少右括号');
        return inner;
      }
      return parsePrimitive();
    }

    function parsePrimitive() {
      let direction = 'either';
      if (peek() === 'src' || peek() === 'dst') direction = take();
      const token = take();
      if (token == null) throw new Error('表达式不完整');
      const word = valueOf(token);
      const key = word.toLowerCase();

      if (key === 'host') {
        const value = valueOf(take());
        if (!value) throw new Error('host 缺少地址');
        return function (packet) {
          return addressText(packet, direction).toLowerCase().split(/\s+/).indexOf(value.toLowerCase()) >= 0;
        };
      }
      if (key === 'net') {
        const value = valueOf(take());
        if (!value) throw new Error('net 缺少网段');
        return function (packet) {
          return addressText(packet, direction).split(/\s+/).some(ip => inCidr(ip, value));
        };
      }
      if (key === 'port' || key === 'portrange') {
        const value = valueOf(take());
        if (!value) throw new Error(key + ' 缺少端口');
        if (key === 'portrange') {
          const parts = value.split('-');
          const low = Number(parts[0]);
          const high = Number(parts[1] == null ? parts[0] : parts[1]);
          if (!Number.isFinite(low) || !Number.isFinite(high)) throw new Error('端口范围无效');
          const lo = Math.min(low, high);
          const hi = Math.max(low, high);
          return function (packet) {
            const direct = portText(packet, direction);
            const values = direct != null ? [direct] : [packet && packet.srcPort, packet && packet.dstPort];
            return values.some(port => Number(port) >= lo && Number(port) <= hi);
          };
        }
        const wanted = servicePorts(value);
        if (wanted == null) throw new Error('端口无效：' + value);
        return function (packet) {
          if (direction !== 'either') return portMatches(portText(packet, direction), wanted);
          return portMatches(packet && packet.srcPort, wanted) || portMatches(packet && packet.dstPort, wanted);
        };
      }
      if (key === 'len') {
        const operator = valueOf(take());
        const number = Number(valueOf(take()));
        if (!Number.isFinite(number)) throw new Error('len 缺少数值');
        if (!['>', 'gt', '>=', 'ge', '<', 'lt', '<=', 'le', '=', '==', '!=', '<>'].includes(operator)) throw new Error('len 比较符无效：' + operator);
        return function (packet) {
          const len = Number(packet && packet.len);
          switch (operator) {
            case '>': case 'gt': return len > number;
            case '>=': case 'ge': return len >= number;
            case '<': case 'lt': return len < number;
            case '<=': case 'le': return len <= number;
            case '=': case '==': return len === number;
            case '!=': case '<>': return len !== number;
          }
        };
      }
      if (key === 'greater' || key === 'less') {
        const number = Number(valueOf(take()));
        if (!Number.isFinite(number)) throw new Error(key + ' 缺少数值');
        return function (packet) {
          const len = Number(packet && packet.len);
          return key === 'greater' ? len > number : len < number;
        };
      }
      if (key === 'contains') {
        const value = valueOf(take());
        if (!value) throw new Error('contains 缺少文本');
        return function (packet) { return substring(packet, value); };
      }
      if (key === 'frame') {
        if (peek() === 'contains') {
          take();
          const value = valueOf(take());
          if (!value) throw new Error('frame contains 缺少文本');
          return function (packet) { return substring(packet, value); };
        }
        throw new Error('frame 仅支持 contains');
      }
      if (key === 'proto') {
        const value = String(valueOf(take()) || '').toUpperCase();
        if (!value) throw new Error('proto 缺少名称');
        return function (packet) { return String((packet && packet.proto) || '').toUpperCase() === value; };
      }

      if (direction !== 'either') throw new Error('未知表达式：' + word);
      const known = ['tcp', 'udp', 'icmp', 'icmp6', 'icmpv6', 'arp', 'vlan', 'ip', 'ipv4', 'ip4',
        'ipv6', 'ip6', 'dns', 'mdns', 'http', 'tls', 'ssl', 'dhcp', 'ssdp', 'smb', 'ssh'];
      if (known.indexOf(key) >= 0) return protoPredicate(key);
      /* 未知单词沿用旧行为：按摘要子串匹配，用户输入 IP 片段也能直接命中。 */
      return function (packet) { return substring(packet, word); };
    }

    try {
      const test = parseOr();
      if (pos !== tokens.length) throw new Error('多余的内容：' + valueOf(tokens[pos]));
      return { test, parsed: true, empty: false };
    } catch (err) {
      return fallback(text, err.message);
    }
  }

  function fallback(text, error) {
    return {
      test: function (packet) { return substring(packet, text); },
      parsed: false,
      error: error || '无法解析过滤表达式',
      empty: false
    };
  }

  function compileFilter(expression) {
    return compile(expression).test;
  }

  return { compile, compileFilter, layersOf, SERVICES };
});
