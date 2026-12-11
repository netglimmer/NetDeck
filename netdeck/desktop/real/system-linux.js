'use strict';

/* Development-only Linux bridge. The released desktop build targets Windows;
   this bridge lets the real data path and UI be exercised on Linux without
   pretending that Windows mutation APIs are available. */

const os = require('node:os');
const fs = require('node:fs');
const dns = require('node:dns');
const net = require('node:net');
const { execFile } = require('node:child_process');

const exec = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024, ...(options || {}) }, (err, stdout, stderr) => {
    if (err) {
      err.message = (stderr || err.message || '').trim() || err.message;
      reject(err);
      return;
    }
    resolve(String(stdout));
  });
});
const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const readNumber = file => Number(read(file).trim());

function prefixToMask(prefix) {
  if (!Number.isFinite(prefix) || prefix <= 0) return '0.0.0.0';
  const value = prefix >= 32 ? 0xffffffff : (0xffffffff << (32 - prefix)) >>> 0;
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}
function stateUp(value) { return value === 'UP' || value === 'up' || value === 'UNKNOWN'; }

async function ipJson(args) {
  try { return JSON.parse(await exec('ip', ['-j', ...args])); } catch { return []; }
}

/* 交给系统 ping 的目标只能是地址或主机名：以 “-” 开头或带空白/控制的文本会被
   ping 自己当成选项（“-t” 会永远打下去），探测行为就此被改写。 */
function validPingHost(text) {
  const value = String(text == null ? '' : text).trim();
  if (!value || value.startsWith('-') || /\s/.test(value)) return false;
  return /^[A-Za-z0-9\u4e00-\u9fa5._:\-%[\]]{1,253}$/.test(value);
}

class LinuxSystem {
  constructor() {
    this.npcap = false;
    this.platform = 'linux';
  }

  async adapters() {
    const [links, routes4, routes6] = await Promise.all([
      ipJson(['address', 'show']), ipJson(['route', 'show']), ipJson(['-6', 'route', 'show'])
    ]);
    const dns = (read('/etc/resolv.conf').match(/^nameserver\s+(\S+)/gm) || []).map(x => x.split(/\s+/)[1]);
    const searchMatch = read('/etc/resolv.conf').match(/^search\s+(.+)$/m);
    const dnsSuffix = searchMatch ? searchMatch[1].trim().split(/\s+/)[0] : '';
    const gatewayByIf = {};
    const gatewaysByIf = {};
    for (const route of routes4) {
      if (route.dst === 'default' && route.dev) {
        if (!gatewayByIf[route.dev]) gatewayByIf[route.dev] = route.gateway || '—';
        if (route.gateway) {
          if (!gatewaysByIf[route.dev]) gatewaysByIf[route.dev] = [];
          gatewaysByIf[route.dev].push({ gateway: route.gateway, metric: Number(route.metric) || 0 });
        }
      }
    }
    const gateways6ByIf = {};
    for (const route of routes6) {
      const dst = String(route.dst || '');
      if ((dst === 'default' || dst === '::/0') && route.dev && route.gateway) {
        if (!gateways6ByIf[route.dev]) gateways6ByIf[route.dev] = [];
        gateways6ByIf[route.dev].push({ gateway: route.gateway, metric: Number(route.metric) || 0 });
      }
    }
    const dns6 = dns.filter(v => net.isIP(String(v)) === 6);
    const rows = [];
    for (const link of (Array.isArray(links) ? links : [])) {
      const name = link.ifname;
      const ifIndex = Number(link.ifindex);
      if (!name || name.startsWith('docker') || name.startsWith('br-') || name.startsWith('virbr')) continue;
      const addresses = (link.addr_info || []).filter(a => a.family === 'inet');
      const primary = addresses[0];
      const mac = String(link.address || '—').toUpperCase().replace(/:/g, '-');
      const wireless = fs.existsSync('/sys/class/net/' + name + '/wireless') || /^wl/.test(name);
      const loopback = name === 'lo';
      const type = loopback ? '回环' : wireless ? '无线' : /^(veth|tun|tap|wg)/.test(name) ? '虚拟' : '以太网';
      let speed = '—';
      const speedValue = readNumber('/sys/class/net/' + name + '/speed');
      if (Number.isFinite(speedValue) && speedValue > 0) speed = speedValue >= 1000 ? (speedValue / 1000).toFixed(1) + ' Gbps' : speedValue + ' Mbps';
      const rx = readNumber('/sys/class/net/' + name + '/statistics/rx_bytes');
      const tx = readNumber('/sys/class/net/' + name + '/statistics/tx_bytes');
      const mtu = Number(link.mtu) || 1500;
      const ipv6Rows = (link.addr_info || []).filter(a => a.family === 'inet6' && net.isIP(String(a.local)) === 6).map((a, i) => {
        const text = String(a.local);
        const scope = /^fe80:/i.test(text) ? 'link' : text === '::1' ? 'host' : 'global';
        return {
          ip: text,
          mask: '/' + (Number(a.prefixlen) || 0),
          prefixLength: Number(a.prefixlen) || 0,
          kind: '静态',
          primary: false,
          scope,
          temporary: Boolean(a.temporary) || (Array.isArray(a.flags) && a.flags.includes('temporary')),
          skipAsSource: false
        };
      });
      const primary6 = ipv6Rows.find(r => r.scope === 'global' && !r.temporary) || ipv6Rows[0];
      if (primary6) primary6.primary = true;
      rows.push({
        id: name,
        guid: name,
        ifIndex,
        short: name,
        name: name,
        type,
        ip: primary ? primary.local : '—',
        mask: primary ? prefixToMask(primary.prefixlen) : '—',
        gateway: gatewayByIf[name] || '—',
        gateways: gatewaysByIf[name] || [],
        dns: dns.join(', ') || '—',
        dnsServers: dns,
        dnsAuto: dns.length === 0,
        winsServers: [],
        winsAuto: false,
        netbios: '—',
        netbiosValue: 0,
        dnsSuffix,
        metric: 0,
        mac,
        originalMac: mac,
        ipv6: primary6 ? primary6.ip : '—',
        ipv6List: ipv6Rows,
        ipv6Primary: primary6 ? primary6.ip : '—',
        ipv6Gateway: gateways6ByIf[name] && gateways6ByIf[name][0] ? gateways6ByIf[name][0].gateway : '—',
        ipv6Gateways: gateways6ByIf[name] || [],
        ipv6Dns: dns6,
        ipv6DnsAuto: dns6.length === 0,
        dhcp: false,
        dhcpServer: '—',
        speed,
        mtu,
        state: loopback || stateUp(String(link.operstate).toUpperCase()) ? 'up' : 'down',
        rxBytes: Number.isFinite(rx) ? rx : 0,
        txBytes: Number.isFinite(tx) ? tx : 0,
        ipv4: addresses.map((a, i) => ({
          ip: a.local,
          mask: prefixToMask(a.prefixlen),
          prefixLength: a.prefixlen,
          kind: '静态',
          primary: i === 0,
          skipAsSource: false
        }))
      });
    }
    return rows;
  }

  async routes(adapters) {
    const [list4, list6] = await Promise.all([ipJson(['route', 'show']), ipJson(['-6', 'route', 'show'])]);
    const ifByName = Object.fromEntries(adapters.map(a => [a.short, a]));
    const rows = [];
    const add = (route, family) => {
      const destRaw = route.dst || 'default';
      if (!route.dev) return;
      const isDefault = destRaw === 'default' || destRaw === '::/0' || destRaw === '0.0.0.0/0';
      const defaultDest = family === 6 ? '::' : '0.0.0.0';
      let dest = defaultDest;
      let prefix = 0;
      if (!isDefault) {
        const parts = destRaw.split('/');
        dest = parts[0];
        prefix = Number(parts[1] || 0);
      }
      const mask = family === 6 ? '/' + prefix : prefixToMask(prefix);
      const gateway = route.gateway || '在链路上';
      const iface = ifByName[route.dev] ? ifByName[route.dev].short : route.dev;
      const multicast = family === 6 ? /^ff/i.test(dest) : /^224\.|^239\./.test(dest);
      const type = isDefault ? '默认' : route.gateway ? '静态' : multicast ? '组播' : '直连';
      rows.push({
        id: 'v' + family + '-' + destRaw + '-' + route.dev + '-' + (route.gateway || 'link'),
        dest,
        mask,
        prefixLength: prefix,
        family,
        gateway,
        iface,
        ifIndex: ifByName[route.dev]?.ifIndex || 0,
        metric: Number(route.metric) || 0,
        type,
        state: 'up',
        protocol: route.protocol || 'static',
        rawNextHop: route.gateway || (family === 6 ? '::' : '0.0.0.0')
      });
    };
    for (const route of (Array.isArray(list4) ? list4 : [])) add(route, 4);
    for (const route of (Array.isArray(list6) ? list6 : [])) add(route, 6);
    return rows;
  }

  async neighbors(adapters) {
    const list = await ipJson(['neigh', 'show']);
    const ifByIndex = {};
    adapters.forEach(a => { ifByIndex[a.ifIndex] = a.short; });
    const rows = [];
    for (const item of (Array.isArray(list) ? list : [])) {
      if (!item.lladdr || !item.dst) continue;
      const ifName = item.dev;
      rows.push({
        ip: item.dst,
        mac: String(item.lladdr).toUpperCase().replace(/:/g, ':'),
        family: item.family === 'inet6' || net.isIP(String(item.dst)) === 6 ? 6 : 4,
        type: item.state === 'permanent' ? '静态' : '动态',
        iface: ifName,
        ifIndex: adapters.find(a => a.short === ifName)?.ifIndex || 0,
        state: item.state || 'REACHABLE',
        age: '—'
      });
    }
    return rows;
  }

  async ports() {
    let text = '';
    try { text = await exec('ss', ['-H', '-t', '-u', '-a', '-n', '-p']); } catch { return []; }
    const rows = [];
    let id = 1;
    for (const line of text.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const netid = parts[0];
      const stateRaw = parts[1];
      const local = parts[4];
      const remote = parts[5];
      const processText = parts.slice(6).join(' ');
      const processMatch = processText.match(/\("([^"]+)",pid=(\d+)/);
      const state = stateRaw === 'LISTEN' ? 'LISTENING' : stateRaw.toUpperCase();
      rows.push({
        id: id++,
        proto: netid === 'tcp' ? 'TCP' : netid === 'udp' ? 'UDP' : netid.toUpperCase(),
        local,
        remote: remote === '*' || remote.includes('*:*') ? '*:*' : remote,
        state: netid === 'udp' ? '—' : state,
        pid: processMatch ? Number(processMatch[2]) : 0,
        process: processMatch ? processMatch[1] : '—'
      });
    }
    return rows;
  }

  counters() {
    const text = read('/proc/net/snmp');
    const blocks = {};
    let current = null;
    let headers = null;
    for (const line of text.split('\n')) {
      const [name, ...rest] = line.trim().split(/\s+/);
      if (!name) continue;
      if (name === 'Ip' || name === 'Tcp' || name === 'Udp' || name === 'Icmp') {
        if (!headers || current !== name) {
          headers = rest;
          current = name;
          blocks[name] = {};
        } else {
          const values = {};
          rest.forEach((v, i) => { values[headers[i]] = Number(v) || 0; });
          blocks[name] = values;
          current = null;
        }
      }
    }
    /* /proc/net/snmp6 carries IPv6 and ICMPv6 counters named Ip6* / Icmp6* /
       Udp6*; Linux does not expose per-family TCP MIB counters. */
    const v6 = {};
    for (const line of read('/proc/net/snmp6').split('\n')) {
      const [key, value] = line.trim().split(/\s+/);
      if (key) v6[key] = Number(value) || 0;
    }
    const ip = blocks.Ip || {};
    const tcp = blocks.Tcp || {};
    const udp = blocks.Udp || {};
    const icmp = blocks.Icmp || {};
    return {
      ip: {
        inReceives: ip.InReceives || 0, inHdrErrors: ip.InHdrErrors || 0,
        inAddrErrors: ip.InAddrErrors || 0, inDelivers: ip.InDelivers || 0,
        outRequests: ip.OutRequests || 0, outNoRoutes: ip.OutNoRoutes || 0,
        inDiscards: ip.InDiscards || 0, outDiscards: ip.OutDiscards || 0,
        fragCreates: ip.FragCreates || 0, numRoutes: 0
      },
      tcp: {
        currEstab: tcp.CurrEstab || 0, activeOpens: tcp.ActiveOpens || 0,
        passiveOpens: tcp.PassiveOpens || 0, inSegs: tcp.InSegs || 0,
        outSegs: tcp.OutSegs || 0, retransSegs: tcp.RetransSegs || 0,
        inErrs: tcp.InErrs || 0, outRsts: tcp.OutRsts || 0, numConns: 0
      },
      udp: {
        inDatagrams: udp.InDatagrams || 0, noPorts: udp.NoPorts || 0,
        inErrors: udp.InErrors || 0, outDatagrams: udp.OutDatagrams || 0, numAddrs: 0
      },
      icmp: {
        inMsgs: icmp.InMsgs || 0, outMsgs: icmp.OutMsgs || 0,
        inEchos: icmp.InEchos || 0, outEchos: icmp.OutEchos || 0,
        inErrors: icmp.InErrors || 0
      },
      ip6: {
        inReceives: v6.Ip6InReceives || 0, inHdrErrors: v6.Ip6InHdrErrors || 0,
        inAddrErrors: v6.Ip6InAddrErrors || 0, inDelivers: v6.Ip6InDelivers || 0,
        outRequests: v6.Ip6OutRequests || 0, outNoRoutes: v6.Ip6OutNoRoutes || 0,
        inDiscards: v6.Ip6InDiscards || 0, outDiscards: v6.Ip6OutDiscards || 0,
        fragCreates: 0, numRoutes: 0
      },
      tcp6: {
        currEstab: 0, activeOpens: 0, passiveOpens: 0, inSegs: 0,
        outSegs: 0, retransSegs: 0, inErrs: 0, outRsts: 0, numConns: 0
      },
      udp6: {
        inDatagrams: v6.Udp6InDatagrams || 0, noPorts: v6.Udp6NoPorts || 0,
        inErrors: v6.Udp6InErrors || 0, outDatagrams: v6.Udp6OutDatagrams || 0, numAddrs: 0
      },
      icmp6: {
        inMsgs: v6.Icmp6InMsgs || 0, outMsgs: v6.Icmp6OutMsgs || 0,
        inEchos: v6.Icmp6InEchos || 0, outEchos: v6.Icmp6OutEchos || 0,
        inEchoReplies: v6.Icmp6InEchoReplies || 0, inErrors: v6.Icmp6InErrors || 0
      }
    };
  }

  async snapshot() {
    const adapters = await this.adapters();
    const [routes, neighbors, ports] = await Promise.all([
      this.routes(adapters), this.neighbors(adapters), this.ports()
    ]);
    const bindings = [];
    for (const a of adapters) {
      for (const entry of a.ipv4) {
        bindings.push({
          ip: entry.ip, mask: entry.mask, prefixLength: entry.prefixLength,
          family: 4,
          adapterId: a.id, ifIndex: a.ifIndex, adapter: a.name, adapterShort: a.short,
          kind: entry.kind, active: true, primary: entry.primary
        });
      }
      for (const entry of (a.ipv6List || [])) {
        bindings.push({
          ip: entry.ip, mask: entry.mask, prefixLength: entry.prefixLength,
          family: 6,
          adapterId: a.id, ifIndex: a.ifIndex, adapter: a.name, adapterShort: a.short,
          kind: entry.kind, active: true, primary: entry.primary
        });
      }
    }
    const boot = this.bootInfo();
    return {
      time: boot.now,
      adapters, routes, neighbors, ports, bindings,
      counters: this.counters(),
      system: {
        hostname: os.hostname(),
        user: (os.userInfo() || {}).username || 'user',
        os: os.type() + ' ' + os.release(),
        osVersion: os.release(),
        platform: 'linux',
        admin: typeof process.getuid === 'function' && process.getuid() === 0,
        npcap: false,
        npcapPath: null,
        powerShell: '—',
        lastBoot: boot.lastBoot,
        bootSource: boot.bootSource,
        tickMs: boot.tickMs,
        nicCount: adapters.length,
        dev: true
      }
    };
  }

  /* 开发机（Linux）上的开机时刻：/proc/uptime 使用 CLOCK_BOOTTIME，包含挂起时间，
     因此 now - uptime 就是真实开机时刻。Windows 侧由 system.ps1 用
     Win32_OperatingSystem.LastBootUpTime 提供同样的字段，两边字段名保持一致，
     backend 不必区分平台。 */
  bootInfo() {
    const now = Date.now();
    let uptimeMs = 0;
    try {
      const parts = String(fs.readFileSync('/proc/uptime', 'utf8')).trim().split(/\s+/);
      uptimeMs = Math.round((Number(parts[0]) || 0) * 1000);
    } catch { uptimeMs = Math.round((os.uptime() || 0) * 1000); }
    if (!(uptimeMs > 0)) uptimeMs = 0;
    return {
      lastBoot: uptimeMs ? new Date(now - uptimeMs).toISOString() : null,
      bootSource: uptimeMs ? 'procfs' : 'none',
      tickMs: uptimeMs,
      now: new Date(now).toISOString()
    };
  }

  async telemetry() {
    const adapters = [];
    let entries = [];
    try { entries = fs.readdirSync('/sys/class/net'); } catch { }
    const OPERSTATE = { up: 1, down: 2, dormant: 6, lowerlayerdown: 7 };
    for (const name of entries) {
      const base = '/sys/class/net/' + name;
      /* speed 是 Mbps，换算成比特/秒以对齐 Windows 的 MIB_IF_ROW2 字段；
         取不到（虚拟网卡/未连线）时给 0，表示“未知”。 */
      const mbps = Number(read(base + '/speed')) || 0;
      adapters.push({
        ifIndex: Number(read(base + '/ifindex')) || 0,
        name,
        rxBytes: readNumber(base + '/statistics/rx_bytes') || 0,
        txBytes: readNumber(base + '/statistics/tx_bytes') || 0,
        speed: mbps > 0 ? mbps * 1e6 : 0,
        operStatus: OPERSTATE[String(read(base + '/operstate') || '').toLowerCase()] || 4
      });
    }
    const boot = this.bootInfo();
    return {
      adapters,
      counters: this.counters(),
      source: adapters.length ? 'sysfs' : 'none',
      lastBoot: boot.lastBoot,
      bootSource: boot.bootSource,
      tickMs: boot.tickMs,
      sampledAt: boot.now
    };
  }

  async portsOnly() { return this.ports(); }
  async neighborsOnly() { const adapters = await this.adapters(); return this.neighbors(adapters); }

  async scanSubnet(params) {
    const start = String(params.start || '').trim();
    const end = String(params.end || '').trim();
    if (start.includes(':') || end.includes(':')) throw new Error('IPv6 网段不做逐地址扫描（地址空间过大），请使用批量 Ping 指定目标');
    const startParts = start.split('.').map(Number);
    const endParts = end.split('.').map(Number);
    if (startParts.length !== 4 || endParts.length !== 4) throw new Error('扫描范围无效');
    const startNum = ((startParts[0] << 24) | (startParts[1] << 16) | (startParts[2] << 8) | startParts[3]) >>> 0;
    const endNum = ((endParts[0] << 24) | (endParts[1] << 16) | (endParts[2] << 8) | endParts[3]) >>> 0;
    if (endNum < startNum || endNum - startNum > 4095) throw new Error('单次最多扫描 4096 个地址');
    const ips = [];
    for (let n = startNum; n <= endNum; n++) ips.push([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
    const found = new Map();
    let cursor = 0;
    const workers = Array.from({ length: 48 }, async () => {
      while (cursor < ips.length) {
        const ip = ips[cursor++];
        try {
          await exec('ping', ['-c', '1', '-W', '1', '-n', '-q', ip], { timeout: 2500 });
          found.set(ip, '');
        } catch { }
      }
    });
    await Promise.all(workers);
    // The neighbour table is populated by the probes themselves; never flush
    // the system cache (it would disrupt unrelated connections).
    const neighbors = await this.neighborsPlain();
    const byIp = new Map(neighbors.map(n => [n.ip, n]));
    return Array.from(found.keys()).map(ip => ({ ip, mac: byIp.get(ip)?.mac || '—' }));
  }

  async neighborsPlain() {
    try { return await this.neighbors(await this.adapters()); } catch { return []; }
  }

  async ping(params) {
    const count = Math.max(1, Math.min(10000, Number(params.count) || 4));
    const target = String(params.target || '');
    const family = net.isIP(target.replace(/^\[|\]$/g, ''));
    const host = target.replace(/^\[|\]$/g, '');
    /* 载荷大小要真的传给 ping：以前只把它写进返回行，界面上显示 1472 字节、
       实际发的是默认 56 字节，测 MTU 时会得出完全错误的结论。 */
    const size = Math.max(0, Math.min(65500, Number(params.size) || 56));
    /* 目标必须是地址或主机名，且不能以 “-” 开头：这一串直接进 ping 的 argv，
       “-t”“--interval” 之类会被当成 ping 自己的选项，探测行为被改写。 */
    if (!validPingHost(host)) throw new Error('目标地址无效：' + (host || '(空)'));
    const args = ['-c', String(count), '-W', String(Math.max(1, Math.ceil((Number(params.timeout) || 1000) / 1000))), '-s', String(size)];
    if (family === 6) args.push('-6');
    args.push(host);
    let text = '';
    try {
      text = await exec('ping', args, { timeout: 1000 + count * 2500 });
    } catch (err) {
      text = (err.stdout || '') + '';
    }
    const rows = [];
    let seq = 0;
    for (const line of text.split('\n')) {
      /* iputils 的回复行是 “64 bytes from 1.2.3.4: icmp_seq=1 ttl=64 time=0.043 ms”，
         ttl 在 time 之前；Windows ping 才是 time 在前。以前两条正则都要求 time 先出现，
         Linux 上一行都匹配不到，rows 为空 → 下面按发包数补满“请求超时”，
         结果是明明通顺的链路显示 100% 丢包。这里改为：只认回复行，
         time / ttl 各自独立提取，不依赖先后顺序。 */
      if (!/\b\d+\s+bytes from\b/i.test(line)) continue;
      const timeMatch = line.match(/\btime\s*[=<]\s*([\d.]+)\s*ms\b/i);
      const ttlMatch = line.match(/\b(?:ttl|hoplimit|hl)\s*[=:]\s*(\d+)/i);
      const seqMatch = line.match(/\b(?:icmp_seq|seq)\s*[=:]\s*(\d+)/i);
      const sizeMatch = line.match(/\b(\d+)\s+bytes from\b/i);
      seq++;
      rows.push({
        seq: seqMatch ? Number(seqMatch[1]) : seq,
        size: sizeMatch ? Number(sizeMatch[1]) : size,
        ok: true,
        status: 0,
        timeMs: timeMatch ? Math.round(Number(timeMatch[1]) * 10) / 10 : 0,
        ttl: ttlMatch ? Number(ttlMatch[1]) : null,
        address: target
      });
    }
    /* 只补到 ping 自己报告的发包数：主机名解析失败、权限不足这些情况一个包都没发出去，
       补满 count 会把“未知主机”显示成一串“无响应”，等于编造了探测结果。 */
    const transmitted = Number((text.match(/(\d+)\s+packets? transmitted/i) || [])[1]) || 0;
    while (rows.length < transmitted) {
      rows.push({ seq: rows.length + 1, size, ok: false, status: 11010, timeMs: null, ttl: null });
    }
    return rows;
  }

  async resolveMac(ip) {
    try {
      const text = await exec('ip', ['neigh', 'show', ip]);
      const match = text.match(/lladdr\s+([0-9a-f:]+)/i);
      return { mac: match ? match[1].toUpperCase() : null };
    } catch { return { mac: null }; }
  }

  async resolveHosts(params) {
    const ips = Array.isArray(params && params.ips) ? params.ips.slice(0, 128) : [];
    const rows = await Promise.all(ips.map(async ip => {
      try {
        const names = await dns.promises.reverse(String(ip));
        return { ip, host: names[0] || '', group: '', user: '' };
      } catch {
        return { ip, host: '', group: '', user: '' };
      }
    }));
    return rows;
  }

  async request(method, params) {
    switch (method) {
      case 'snapshot': return this.snapshot();
      case 'telemetry': return this.telemetry();
      case 'ports': return this.portsOnly();
      case 'neighbors': return this.neighborsOnly();
      case 'scanSubnet': return this.scanSubnet(params || {});
      case 'resolveHosts': return this.resolveHosts(params || {});
      case 'ping': return this.ping(params || {});
      case 'resolveMac': return this.resolveMac(params?.ip);
      case 'interface': {
        /* 与 Windows 桥接同构：写入后只回读受影响的那一个接口。Linux 上没有
           配置写入可做，但增量读取的路径要能在开发预览里跑通。 */
        const adapters = await this.adapters();
        const wanted = Number(params && params.ifIndex);
        return adapters.find(item => Number(item.ifIndex) === wanted) || null;
      }
      case 'applyConfig':
      case 'addBinding':
      case 'removeBinding':
      case 'addRoute':
      case 'deleteRoute':
      case 'setMac':
      case 'restoreMac':
        throw new Error('该操作系统操作仅在 Windows 桌面版可用（当前为 Linux 开发预览）');
      default:
        throw new Error('未知系统命令：' + method);
    }
  }

  close() { }
}

module.exports = { LinuxSystem };
