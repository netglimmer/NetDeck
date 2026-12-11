'use strict';
/* NetDeck — 局域网带宽测速（iperf3 口径的本机实现）
 *
 * 与 iperf3 的关系：功能与统计口径对齐（TCP 极限带宽 / UDP 丢包与抖动 / 多并发流 /
 * 500ms 窗口速率），但使用 NetDeck 自己的握手报文，不与 iperf3 二进制协议互通 ——
 * 两端都必须是 NetDeck，界面与报告里都按这个前提写。
 *
 * 控制通道：TCP，换行分隔的 JSON。数据通道：TCP 裸字节流；UDP 带序号与发送时间戳的
 * 定长数据报。服务端每 500ms 通过控制通道回推一次接收侧速率，客户端因此能同时画出
 * “发送 / 接收”两条曲线，报告里也能给出两端对照（判断是网卡瓶颈还是应用瓶颈）。
 */

const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const PROTOCOL_TAG = 'NDST1';
const UDP_MAGIC = 'NDU1';
/* UDP 数据报头：magic(4) + token(4) + stream(1) + flags(1) + seq(4) + sentAt(float64,8) */
const UDP_HEADER = 22;
/* 接收热路径按字节比魔数用：避免每秒几万次 toString 分配。 */
const UDP_MAGIC_CODES = [UDP_MAGIC.charCodeAt(0), UDP_MAGIC.charCodeAt(1), UDP_MAGIC.charCodeAt(2), UDP_MAGIC.charCodeAt(3)];
const UDP_MAX_PAYLOAD = 65507 - UDP_HEADER;
/* 默认端口从 5201 换成 15201（2.9.13）：5201 是 iperf3 的公认端口，一边跑真
   iperf3 一边启动测速服务必然 EADDRINUSE；更要紧的是 Wireshark 按端口选
   dissector，5201 上的 NDST1 流量会被当成 iPerf3 解析——UDP 头的 magic 被读成
   “sec”、token 被读成 “usec”、seq 的高半字节被读成序列号，于是每包都冒假丢包
   告警。只改默认值：已存配置里的端口原样保留，跨版本配对靠界面提示填同值。 */
const DEFAULT_PORT = 15201;
const LEGACY_DEFAULT_PORT = 5201;
const TICK_MS = 500;
const MAX_POINTS = 320;
const HISTORY_LIMIT = 50;
/* 多客户端时每个客户端只随事件带最近 60 秒的采样，避免 IPC 体积随时长线性膨胀。 */
const PEER_POINTS = 120;
/* 会话数超过这个门槛后，每路只带 PEER_POINTS_BUSY 个点：
   60 路 × 120 点 × 2 个数组在 500ms 一次的 IPC 里已经是几万个数，再放大就会挤掉界面渲染。 */
const PEER_TRIM_AT = 24;
const PEER_POINTS_BUSY = 40;
const CONNECT_TIMEOUT = 6000;
const REPORT_TIMEOUT = 6000;
/* 控制连接在完成 start 握手前最多闲置这么久：端口扫描/半开连接不能一直占着监听器，
   否则 stopServer 里 tcp.close 的回调要等这些连接全部结束才触发。 */
const CONTROL_IDLE_MS = 10000;
const CONTROL_LINE_MAX = 64 * 1024;
/* 服务端同时接纳的测速会话上限：改为可配置，默认 0 = 不限制。
   几十个客户端同时打流是压测中间设备稳定性的常规用法，写死 16 会让第 17 台连不上。
   会话多到一定程度时靠裁剪随事件推送的采样点控制 IPC 体积（见 serverPeerRows），
   而不是靠拒绝连接。 */
const DEFAULT_MAX_SESSIONS = 0;
const MAX_SESSIONS_CEIL = 4096;
/* 限速按 10ms 窗口结算：窗口太大低速率不精确，太小会把自己睡出锯齿。 */
const PACING_INTERVAL_MS = 10;

/* ---------------- 发送管道（极限压测能否跑到线速的关键） ----------------
   TCP：write() 返回 false 只表示 Node 的内部写队列越过高水位，不代表网络堵。
   旧写法每写一块就等一次 drain，等于“路上永远只留一个 64KB 的包”，内核发送缓冲区
   每隔几毫秒被抽干一次，千兆链路实测只能压到 700 多 Mbps（iperf3 能到 900 多）。
   现在把可写高水位抬到 4MB，并且只有队列真的堆过这条线才等 drain：
   内核始终有料可发，单流才能贴着链路极限跑；4MB 也限制了内存（8 路满打实算 32MB）。 */
const TCP_WRITE_HWM = 4 * 1024 * 1024;
const TCP_PIPE_LIMIT = 4 * 1024 * 1024;
/* 接收侧可读高水位：Node 默认 64KB，千兆满速时每秒要触发约 1700 次 data 回调，
   Windows 上每次 read 的系统调用也比 Linux 贵。抬到 1MB 后同样的字节量少一个数量级
   的回调与拷贝，接收线程才能及时把内核缓冲搬空（带宽上限最终由 NIC 决定，不由这里定）。 */
const TCP_READ_HWM = 1 * 1024 * 1024;
/* UDP：没有内核背压，逐包 await 发送回执会把包速率钉死在“一次事件循环往返一包”。
   1472 字节的包要 8 万包/秒才够千兆，逐包等回执的写法实测约 4.8 万包/秒 ≈ 700 Mbps。
   改成窗口式流水线：同时在途最多 UDP_SEND_WINDOW 个数据报，发满窗口才等窗口回落。
   每个在途包使用独立的池化缓冲，不能边发边改同一块 Buffer；否则排队中的请求可能
   带着后来写入的序号发出，制造重复包并虚高旧版 received。 */
const UDP_SEND_WINDOW = 256;
/* 收尾宽限期：正文回执可能因套接字关闭而迟到，结束 marker 的 send 回调也可能不返回。
   两个方向都用单调时钟设硬上限，不能把整个任务吊死。 */
const UDP_DRAIN_GRACE_MS = 1500;
const UDP_MARKER_TIMEOUT_MS = 1200;
const UDP_SETTLE_GRACE_MS = 1200;
/* 只保留最近一段序号用于去重：正常 UDP 到达顺序下重复包都在窗口内，长测内存保持有界。
   超出窗口的极端乱序无法与真正迟到的旧序号区分，按新序号计入并标记乱序。 */
const UDP_DEDUP_WINDOW = 8192;
/* UDP 限速的突发上限（个）：一个时间片里最多攒这么多包一起丢出去。
   配额按 10 ms 结算时，300 Mbps 单流一片就是 268 个包——一次性压进内核就是一个
   380 KB 的尖峰，接收端那个 208 KB 量级的数据报缓冲（Linux 的 net.core.rmem_max
   默认值）直接被顶穿，回环实测丢了六成。所以码率越高就把片长切得越短，
   最低 1 ms（Node 定时器的粒度），既贴住平均码率又不砸出尖峰。 */
const UDP_BURST_PACKETS = 32;
/* 数据报套接字的内核缓冲：接收侧小→事件循环一卡就丢包，发送侧小→窗口填不满。
   设置失败（权限/平台上限）不报错，只是回到系统默认值。
   注意 Linux 的内核会把请求值夹到 net.core.rmem_max（不少发行版默认只有 208 KB），
   Windows 没有这个全局上限，所以这里申请的 8 MB 在 Windows 上才真正生效；
   夹住也不会报错，接收缓冲只是退回平台上限，不影响启动。 */
const UDP_RCV_BUFFER = 8 * 1024 * 1024;
const UDP_SND_BUFFER = 4 * 1024 * 1024;
/* accept 队列：几百个客户端同时发起连接时，默认 511 的排队深度会让后来的 SYN 直接吃
   重传。显式抬到 1024（系统会再按自身上限夹紧）。 */
const LISTEN_BACKLOG = 1024;
/* 握手期连接失败自动重试：服务端满负荷打流时事件循环被接收侧占满，accept 与
   握手应答可能慢几百毫秒；一次性的 6 秒窗口在这种场景下会误报“连接失败”。 */
const CONNECT_ATTEMPTS = 3;
const CONNECT_RETRY_MS = 300;
/* 单次握手（连接 + start + ack）的时限：整体仍然给了 3 次机会，但把一次等待切成
   4 秒一段，比死等 6 秒更早开始重试，满负荷时第 3 台客户端通常在第 2 段就挤进来。 */
const HANDSHAKE_ATTEMPT_MS = 4000;
/* 接收热路径上不做逐包的单调时钟采样：process.hrtime.bigint() 每次都产生一个
   BigInt，几百路会话满速时是每秒几十万次分配。改为每 STAMP_CHUNKS 个数据块
   （以及每个统计节拍）刷新一次时间戳，误差在毫秒级，不影响 500ms 口径。 */
const STAMP_CHUNKS = 64;
/* 随事件推送的每路波形只给最活跃的几路：会话上百路时把每路 120 个点都塞进 IPC
   会挤掉渲染，而界面同一时刻只会放大显示一路。 */
const PEER_WAVE_LIMIT = 12;
const PEER_LIST_LIMIT = 200;

const LIMITS = {
  port: [1, 65535],
  duration: [1, 300],
  parallel: [1, 8],
  /* 写入块只在启动时分配一次，上限必须收敛：界面填错会直接变成巨量内存分配。 */
  tcpBlock: [1024, 8 * 1024 * 1024],
  udpBlock: [64, UDP_MAX_PAYLOAD],
  bitrate: [1, 40000],
  udpPps: [1, 20000000],
  udpBurst: [1, 256],
  udpWindow: [16, UDP_SEND_WINDOW],
  /* iperf3 -O：预热秒数，这段时间的区间在报告里标记为 omitted，不计入稳态均值。 */
  omit: [0, 60],
  /* 0 表示不限制；填正数才作为闸门，上限只是防手滑（不会真有人一次压 4096 路）。 */
  maxSessions: [0, MAX_SESSIONS_CEIL]
};

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function safeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function mbpsOf(bytes, seconds) {
  if (!(seconds > 0) || !(bytes > 0)) return 0;
  return (bytes * 8) / (seconds * 1e6);
}

/* 「目标码率」只在真正按码率发包时才成立：UDP 没有内核背压，无论界面开关都按码率发；
   TCP 只有定额限速模式才有节奏。极限压测的 TCP 会话照样带着界面上那格目标码率，
   把它当目标画出来就会算出「达成 7319 %」这种荒谬结论（真实报告出现过），
   所以目标一律经过这里统一判定，任何一侧都不许直接用配置里的 bitrate。 */
function pacedTargetMbps(protocol, mode, bitrate, udpMode) {
  const value = Number(bitrate) || 0;
  if (!(value > 0) || (protocol === 'udp' && udpMode === 'pps')) return null;
  return protocol === 'udp' || mode === 'throttle' ? value : null;
}

function normalizeUdpMode(value) {
  return value === 'pps' ? 'pps' : 'rate';
}

function udpTargetPps(protocol, udpMode, pps) {
  return protocol === 'udp' && udpMode === 'pps' ? clamp(pps, LIMITS.udpPps[0], LIMITS.udpPps[1]) : null;
}

function normalizeBind(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text || text === '*' || text.toLowerCase() === 'all') return '0.0.0.0';
  const family = net.isIP(text);
  if (family !== 4 && family !== 6) throw new Error('监听地址必须是合法的 IPv4 或 IPv6 地址');
  return text;
}

function normalizeHost(value) {
  const text = String(value == null ? '' : value).trim().replace(/^\[|\]$/g, '');
  if (!text) throw new Error('请填写对端 IP 或主机名');
  if (net.isIP(text) === 4 || net.isIP(text) === 6) return text;
  if (/^[a-zA-Z0-9._-]{1,253}$/.test(text)) return text;
  throw new Error('目标地址只能是 IPv4、IPv6 或主机名');
}

function udpTypeFor(address) {
  const text = String(address == null ? '' : address).replace(/^\[|\]$/g, '');
  return net.isIP(text) === 6 ? 'udp6' : 'udp4';
}

/* 单调时钟：Date.now 会被 NTP 校时/手动改时间拉动，长测时会把“10 秒 = 100 亿字节”
   算成 9.3 秒，码率凭空偏高。hrtime 不受墙上时钟影响，窗口、限速和总时长统一用它。 */
function monoMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

/* 让出一次事件循环，把执行权交回 libuv：setImmediate 在 check 阶段执行，下一次循环
   仍会经过 timers 与 poll，统计节拍和对端数据都不会被饿着。相比 setTimeout(0)，它不等
   下一格定时器 —— Windows 的定时器粒度可达 15.6ms，旧写法每 8ms 让路一次实际可能停
   两格，满速发送的占空比被砍掉近一半，千兆只能跑到七百多 Mbps。 */
function yieldLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

/* 一次测速窗口的字节计数器：客户端发送侧与服务端接收侧共用。
   计时基准是数据首字节，不是会话/任务创建时间：建连、握手、等待 ack 的时间不能算进
   吞吐分母，否则短测会被压低几个百分点。结束时刻由 close() 冻结，统计完成后再等对端
   回执也不会把平均带宽稀释掉。 */
class Meter {
  constructor() {
    this.bytes = 0;
    this.startedAt = monoMs();
    this.windowStart = this.startedAt;
    this.windowBytes = 0;
    this.lastWindowMbps = null;
    this.peakMbps = 0;
    this.points = [];
    this.labels = [];
    this.endedAt = 0;
  }

  /* 首次收到/发出数据时把起点对齐到这一刻，并清掉握手期间的空窗口。 */
  resetClock(startMono) {
    this.startedAt = startMono;
    this.windowStart = startMono;
    this.windowBytes = this.bytes;
    this.lastWindowMbps = null;
    this.points = [];
    this.labels = [];
    this.endedAt = 0;
  }

  close(endMono) {
    if (!this.endedAt) this.endedAt = Math.max(this.startedAt, endMono || monoMs());
  }

  add(count) {
    if (this.endedAt) return;
    this.bytes += count;
  }

  tick() {
    if (this.endedAt) return this.lastWindowMbps || 0;
    const now = monoMs();
    const seconds = (now - this.windowStart) / 1000;
    const delta = this.bytes - this.windowBytes;
    const mbps = mbpsOf(delta, seconds);
    this.windowBytes = this.bytes;
    this.windowStart = now;
    this.lastWindowMbps = mbps;
    if (mbps > this.peakMbps) this.peakMbps = mbps;
    this.points.push(Number(mbps.toFixed(2)));
    this.labels.push(((now - this.startedAt) / 1000).toFixed(1) + 's');
    if (this.points.length > MAX_POINTS) {
      this.points.shift();
      this.labels.shift();
    }
    return mbps;
  }

  get seconds() {
    const end = this.endedAt || monoMs();
    return Math.max(0.001, (end - this.startedAt) / 1000);
  }

  get avgMbps() {
    return mbpsOf(this.bytes, this.seconds);
  }

  get mbps() {
    /* 窗口刚清零时 delta/seconds 会算出 0.00，让界面在稳速跑满时也显示零带宽。
       口径统一为“最近一个完整采样窗口的码率”，和曲线最后一个点、KPI 卡标题一致；
       只有还没走完第一个窗口时，才按已收字节粗略估算。 */
    if (this.lastWindowMbps !== null) return this.lastWindowMbps;
    const now = this.endedAt || monoMs();
    const seconds = (now - this.windowStart) / 1000;
    return mbpsOf(this.bytes - this.windowBytes, seconds);
  }

  snapshot() {
    return {
      bytes: this.bytes,
      seconds: Number(this.seconds.toFixed(2)),
      mbps: Number(this.mbps.toFixed(2)),
      avgMbps: Number(this.avgMbps.toFixed(2)),
      peakMbps: Number(this.peakMbps.toFixed(2)),
      points: this.points.slice(),
      labels: this.labels.slice()
    };
  }
}

/* UDP 单流接收统计：received 保留为“唯一正文包数”的兼容别名，重复包不再算吞吐或丢包。
   丢包用唯一序号与 marker/发送方汇总中的较大期望值计算，乱序与重复分别计数。 */
class UdpStreamStat {
  constructor(index) {
    this.stream = index;
    this.received = 0;
    this.uniqueReceived = 0;
    this.duplicates = 0;
    this.rawPackets = 0;
    this.bytes = 0;
    this.duplicateBytes = 0;
    this.maxSeq = -1;
    this.sentPackets = 0;
    this.outOfOrder = 0;
    this.reordered = 0;
    this.jitter = 0;
    this.prevDelta = null;
    this.seenSeq = new Uint32Array(UDP_DEDUP_WINDOW);
    this.seenFlags = new Uint8Array(UDP_DEDUP_WINDOW);
  }

  add(seq, sentAt, arrival, size) {
    this.rawPackets += 1;
    const slot = seq % UDP_DEDUP_WINDOW;
    if (this.seenFlags[slot] && this.seenSeq[slot] === seq) {
      this.duplicates += 1;
      this.duplicateBytes += size;
      return;
    }
    this.seenSeq[slot] = seq;
    this.seenFlags[slot] = 1;
    this.received += 1;
    this.uniqueReceived += 1;
    this.bytes += size;
    if (seq < this.maxSeq) {
      this.outOfOrder += 1;
      this.reordered += 1;
    } else {
      this.maxSeq = seq;
    }
    if (this.prevDelta != null) {
      const delta = arrival - sentAt;
      const diff = Math.abs(delta - this.prevDelta);
      this.jitter += (diff - this.jitter) / 16;
    }
    this.prevDelta = arrival - sentAt;
  }

  get expected() {
    return Math.max(this.maxSeq + 1, this.sentPackets || 0);
  }

  get lost() {
    return Math.max(0, this.expected - this.uniqueReceived);
  }
}

/* 控制通道往返时延：每 500ms 发一次 ping，对端把 ts 原样回传，RTT = 现在 − ts。
   只保留最近 240 个样本（约两分钟），P95 用最近样本排序估算，避免长测时内存无限增长。 */
class RttMeter {
  constructor() {
    this.samples = [];
  }

  add(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0 || n > 60000) return;
    this.samples.push(n);
    if (this.samples.length > 240) this.samples.shift();
  }

  get last() {
    return this.samples.length ? this.samples[this.samples.length - 1] : null;
  }

  snapshot() {
    const list = this.samples;
    if (!list.length) return { samples: 0, last: null, min: null, avg: null, max: null, p95: null };
    const sorted = list.slice().sort((a, b) => a - b);
    const avg = list.reduce((a, b) => a + b, 0) / list.length;
    const pick = p => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
    const round = v => Number(v.toFixed(2));
    return {
      samples: list.length,
      last: round(list[list.length - 1]),
      min: round(sorted[0]),
      avg: round(avg),
      max: round(sorted[sorted.length - 1]),
      p95: round(pick(0.95))
    };
  }
}

/* 两端系统时钟差：对端在 tick 里带上它自己的 Date.now()，本机在收到那一刻做差，
   再补回单程传播时间（最近一次 RTT 的一半）。常量偏差本身不影响任何测速结论——
   RFC 3550 抖动取的是相邻报文间隔之差，固定偏移在差分里抵消，RTT 也只用单端时钟；
   它只决定“抓包时间轴对不对得上对端的 sentAt”。所以这里同时报中位数和离散度：
   控制通道在饱和时会排队，样本整体偏晚，离散度就是把估计说清楚的那份证据。 */
class ClockOffsetMeter {
  constructor() {
    this.samples = [];
    this.lastKey = '';
  }

  /* 同一拍可能被控制通道与 UDP 副本各送到一次（服务端两条都发）：按 id + 本拍秒数
     去重，避免样本被复制、中位数只是看着漂亮。 */
  add(id, stamp, remoteWall, lastRttMs) {
    const wall = Number(remoteWall);
    if (!Number.isFinite(wall) || wall <= 0) return;
    const key = String(id || '') + '/' + String(stamp == null ? '' : stamp);
    if (key === this.lastKey) return;
    this.lastKey = key;
    const half = Number(lastRttMs);
    const offset = wall - Date.now() + (Number.isFinite(half) && half > 0 ? half / 2 : 0);
    /* 超过 17 小时说明某一侧根本没对时，报出来只会误导读数，当作没有样本。 */
    if (!Number.isFinite(offset) || Math.abs(offset) > 17 * 3600 * 1000) return;
    this.samples.push(Number(offset.toFixed(1)));
    if (this.samples.length > 240) this.samples.shift();
  }

  snapshot() {
    const list = this.samples;
    if (!list.length) return { samples: 0, median: null, min: null, max: null, spread: null };
    const sorted = list.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      samples: list.length,
      median: Number(median.toFixed(1)),
      min: sorted[0],
      max: sorted[sorted.length - 1],
      spread: Number((sorted[sorted.length - 1] - sorted[0]).toFixed(1))
    };
  }
}

/* RTT 快照一律带上时钟差估计：界面对象只认 rtt 这一个节点，两端形状保持对称。
   旧版对端不发 wall 时 samples 为 0，界面据此显示 “—” 而不是 “0 ms”。 */
function rttWithClock(rttMeter, clockMeter) {
  return Object.assign(rttMeter.snapshot(), { clockOffset: clockMeter ? clockMeter.snapshot() : { samples: 0, median: null, min: null, max: null, spread: null } });
}

function newSessionId() {
  return crypto.randomBytes(8).toString('hex');
}

function newToken() {
  return crypto.randomBytes(4).readUInt32BE(0) || 1;
}

/* 端口口径只留一处。0 与空一律算“用默认端口”：界面清空输入框提交的是
   Number('') || 0 = 0，直接 clamp 会被写成 1 号端口（特权端口，Windows 上还可能
   落在保留区间里），既不是用户想要的也不能回退到默认值。 */
function resolvePort(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PORT;
  return clamp(n, LIMITS.port[0], LIMITS.port[1]);
}

/* 链路诊断由上层用已缓存的网卡与路由数据算好后随任务传入，引擎只做白名单与夹取：
   测速进程绝不为了一个 MTU 去拉子进程或查原生接口。 */
function normalizeLinkHint(value) {
  const src = value && typeof value === 'object' ? value : null;
  const mtu = Number(src && src.mtu);
  if (!src || !Number.isFinite(mtu)) return null;
  const whole = v => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const sources = ['route', 'subnet', 'local', 'none'];
  const mtuFixed = clamp(mtu, 68, 65535);
  const family = Number(src.family) === 6 ? 6 : 4;
  /* 调用方只给 MTU 时这里自己推算，别把 “—” 留给用户：MSS 与 UDP 单包上限只是
     MTU 减去各自头部（IPv4 20+20 / IPv6 40+20 / UDP 8），实际协商值内核不暴露。 */
  return {
    iface: String(src.iface == null ? '' : src.iface).slice(0, 80),
    mtu: mtuFixed,
    family,
    mss: whole(src.mss) != null ? whole(src.mss) : Math.max(0, mtuFixed - (family === 6 ? 60 : 40)),
    udpPayloadMax: whole(src.udpPayloadMax) != null
      ? whole(src.udpPayloadMax) : Math.max(0, mtuFixed - (family === 6 ? 48 : 28)),
    source: sources.indexOf(String(src.source)) >= 0 ? String(src.source) : 'none'
  };
}

class SpeedTest extends EventEmitter {
  constructor(options) {
    const opts = options || {};
    super();
    this.dataDir = String(opts.dataDir || os.tmpdir());
    this.getStack = typeof opts.getStack === 'function' ? opts.getStack : () => 'both';
    this.logger = typeof opts.logger === 'function' ? opts.logger : () => { };
    /* iperf3 的 TCP Retr 列：读系统 TCP 重传计数（Linux /proc/net/snmp、Windows 桥接），
       测试窗口内的增量即本次重传数。取不到时返回 null，界面显示 “-” 而不是假数据。 */
    this.getRetransSegs = typeof opts.getRetransSegs === 'function' ? opts.getRetransSegs : null;
    this.configDir = path.join(this.dataDir, 'speedtest');
    this.configFile = path.join(this.configDir, 'config.json');
    this.config = this.loadConfig();

    this.server = null;
    this.serverSocket = null;
    this.serverUdp = null;
    this.serverStartPromise = null;
    this.serverGeneration = 0;
    this.serverMeter = new Meter();
    this.serverSessions = new Map();
    this.serverPeers = new Map();
    /* token → 会话列表：UDP 每个数据报都要找到归属会话。以前是遍历全部会话，
       几百路客户端 × 每秒几万包 = 每秒几千万次比较，接收侧会先被自己的索引逻辑拖死。
       用列表而不是单个会话，是因为 32 位 token 在上百路客户端时确实可能撞号。 */
    this.serverUdpIndex = new Map();
    /* 所有已接受的控制/数据连接：stopServer 要能主动断开它们，不能只断开已登记的会话。 */
    this.serverControls = new Set();
    this.serverTimer = null;
    this.serverError = '';
    /* 界面当前放大的那一路客户端（服务端视角），决定波形点下发给谁。 */
    this.focusPeer = '';
    this.peerTotal = 0;
    this.stateEmitTimer = null;

    this.job = null;
    this.pendingClient = null;
    this.clientGeneration = 0;
    this.jobTimer = null;
    this.lastReport = null;
    this.historyFile = path.join(this.configDir, 'history.json');
    this.history = this.loadHistory();
  }

  /* ------------------------------------------------------------ 历史结果 */

  loadHistory() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      if (!Array.isArray(raw)) return [];
      return raw
        .filter(item => item && typeof item === 'object' && item.role)
        .slice(0, HISTORY_LIMIT)
        .map(item => Object.assign({}, item, {
          id: String(item.id || ''),
          savedAt: Number(item.savedAt) || Number(item.finishedAt) || Date.now()
        }));
    } catch {
      return [];
    }
  }

  saveHistory() {
    try {
      fs.mkdirSync(this.configDir, { recursive: true });
      const tmp = this.historyFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.history), 'utf8');
      fs.renameSync(tmp, this.historyFile);
    } catch (err) {
      this.logger('history save failed: ' + err.message);
    }
  }

  addHistory(report) {
    if (!report) return null;
    /* 曲线只留最近一段：历史是给人看结论的，不需要把整场采样都塞进 JSON。 */
    const copy = Object.assign({}, report, {
      id: report.id || newSessionId(),
      savedAt: Date.now()
    });
    for (const side of ['client', 'server']) {
      const part = copy[side];
      if (part && Array.isArray(part.points) && part.points.length > PEER_POINTS) {
        copy[side] = Object.assign({}, part, {
          points: part.points.slice(-PEER_POINTS),
          labels: Array.isArray(part.labels) ? part.labels.slice(-PEER_POINTS) : part.labels
        });
      }
    }
    this.history.unshift(copy);
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
    this.saveHistory();
    return copy;
  }

  getHistory() {
    return this.history.map(item => {
      const role = item.role === 'server' ? 'server' : 'client';
      const reverse = item.reverse === true;
      const client = item.client || {};
      const server = item.server || {};
      const sender = reverse ? server : client;
      const receiver = reverse ? client : server;
      const targetMbps = pacedTargetMbps(item.protocol === 'udp' ? 'udp' : 'tcp', item.mode, item.targetMbps || item.bitrate, item.udpMode);
      const udpMode = item.protocol === 'udp' ? normalizeUdpMode(item.udpMode) : null;
      const targetPps = udpTargetPps(item.protocol, udpMode, item.targetPps || item.udpPps);
      const receiverStatsAvailable = item.receiverStatsAvailable != null
        ? item.receiverStatsAvailable === true
        : (role === 'server' ? !reverse && !!server : !!receiver && (role === 'client' && reverse || !!server));
      const udp = receiverStatsAvailable ? (receiver.udp || item.udp || null) : null;
      const receiveSeconds = Number(receiverStatsAvailable && receiver.seconds != null ? receiver.seconds : item.seconds) || 0;
      const receivedPackets = udp ? Number(udp.uniqueReceived != null ? udp.uniqueReceived : udp.packets) || 0 : 0;
      const receivedPps = udp && receiveSeconds > 0 ? Number((receivedPackets / receiveSeconds).toFixed(1)) : null;
      const submittedPackets = Number(item.submittedPackets != null
        ? item.submittedPackets : sender.submittedPackets) || 0;
      const submittedPps = udpMode === 'pps' && Number(item.seconds) > 0
        ? Number((submittedPackets / Number(item.seconds)).toFixed(1))
        : null;
      const sendMbps = Number(sender.avgMbps != null ? sender.avgMbps : sender.mbps) || 0;
      const recvMbps = receiverStatsAvailable
        ? (Number(receiver.avgMbps != null ? receiver.avgMbps : receiver.mbps) ||
          (Number(receiver.bytes) > 0 && Number(item.seconds) > 0 ? Number(receiver.bytes) * 8 / Number(item.seconds) / 1e6 : 0))
        : null;
      const submittedBytes = Number(item.submittedBytes != null
        ? item.submittedBytes : (sender.submittedBytes != null ? sender.submittedBytes : sender.bytes)) || 0;
      const sentBytes = Number(item.sentBytes != null
        ? item.sentBytes : (sender.sentBytes != null ? sender.sentBytes : submittedBytes)) || 0;
      const receivedBytes = receiverStatsAvailable
        ? Number(item.receivedBytes != null ? item.receivedBytes : receiver.bytes) || 0
        : null;
      const achievementPct = receiverStatsAvailable && targetMbps && recvMbps != null
        ? Number((recvMbps / targetMbps * 100).toFixed(1))
        : null;
      const sendAchievementPct = targetMbps && sendMbps > 0 ? Number((sendMbps / targetMbps * 100).toFixed(1)) : null;
      return {
        id: item.id,
        savedAt: item.savedAt,
        finishedAt: item.finishedAt || item.savedAt,
        role,
        protocol: item.protocol === 'udp' ? 'udp' : 'tcp',
        host: item.host || '',
        port: Number(item.port) || 0,
        parallel: Number(item.parallel) || 0,
        requestedDuration: Number(item.requestedDuration) || 0,
        blockSize: Number(item.blockSize) || 0,
        mode: item.mode || '',
        udpMode,
        targetPps,
        submittedPackets,
        submittedPps,
        receivedPps,
        ppsAchievementPct: targetPps && receivedPps != null
          ? Number((receivedPps / targetPps * 100).toFixed(1))
          : null,
        udpWindow: item.udpWindow == null ? null : Number(item.udpWindow),
        udpBurst: item.udpBurst == null ? null : Number(item.udpBurst),
        udpAdaptive: item.udpAdaptive || null,
        adaptive: udpMode ? item.adaptive !== false : null,
        omit: Math.max(0, Number(item.omit) || 0),
        reverse,
        receiverStatsAvailable,
        targetMbps,
        achievementPct,
        sendAchievementPct,
        seconds: Number(item.seconds) || 0,
        sendMbps,
        recvMbps,
        totalBytes: receivedBytes,
        submittedBytes,
        sentBytes,
        receivedBytes,
        receiveRatioPct: item.receiveRatioPct == null ? null : Number(item.receiveRatioPct),
        udp,
        error: item.error || ''
      };
    });
  }

  getHistoryReport(id) {
    return this.history.find(item => item.id === id) || null;
  }

  deleteHistory(id) {
    const target = String(id || '');
    const before = this.history.length;
    this.history = this.history.filter(item => item.id !== target);
    if (this.history.length !== before) this.saveHistory();
    return { ok: this.history.length !== before, removed: before - this.history.length, total: this.history.length };
  }

  clearHistory() {
    const removed = this.history.length;
    this.history = [];
    this.saveHistory();
    return { ok: true, removed, total: 0 };
  }

  /* ------------------------------------------------------------ 配置 */

  loadConfig() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8')); } catch { raw = null; }
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      role: src.role === 'client' ? 'client' : 'server',
      port: resolvePort(src.port),
      bind: this.safeBind(src.bind),
      host: String(src.host || '').slice(0, 253),
      protocol: src.protocol === 'udp' ? 'udp' : 'tcp',
      duration: clamp(src.duration || 10, LIMITS.duration[0], LIMITS.duration[1]),
      parallel: clamp(src.parallel || 1, LIMITS.parallel[0], LIMITS.parallel[1]),
      tcpBlock: clamp(src.tcpBlock || 256 * 1024, LIMITS.tcpBlock[0], LIMITS.tcpBlock[1]),
      udpBlock: clamp(src.udpBlock || 1472, LIMITS.udpBlock[0], LIMITS.udpBlock[1]),
      /* 限速模式对 TCP 与 UDP 生效；旧配置只有 udpBitrate，按同名语义迁移。 */
      mode: src.mode === 'full' ? 'full' : (src.mode === 'throttle' ? 'throttle' : 'full'),
      bitrate: clamp(src.bitrate || src.udpBitrate || 100, LIMITS.bitrate[0], LIMITS.bitrate[1]),
      udpMode: normalizeUdpMode(src.udpMode),
      udpPps: clamp(src.udpPps || 100000, LIMITS.udpPps[0], LIMITS.udpPps[1]),
      udpBurst: clamp(src.udpBurst || UDP_BURST_PACKETS, LIMITS.udpBurst[0], LIMITS.udpBurst[1]),
      udpWindow: clamp(src.udpWindow || UDP_SEND_WINDOW, LIMITS.udpWindow[0], LIMITS.udpWindow[1]),
      adaptive: src.adaptive !== false,
      /* iperf3 -O 预热秒数与 -R 反向：默认 0 / false，旧配置行为完全不变。 */
      omit: clamp(src.omit || 0, LIMITS.omit[0], LIMITS.omit[1]),
      reverse: src.reverse === true,
      /* 旧配置没有这个字段时默认不限制：客户端数量由测试规模决定，不该由软件设上限。 */
      maxSessions: src.maxSessions === undefined
        ? DEFAULT_MAX_SESSIONS
        : clamp(src.maxSessions, LIMITS.maxSessions[0], LIMITS.maxSessions[1])
    };
  }

  safeBind(value) {
    try { return normalizeBind(value); } catch { return '0.0.0.0'; }
  }

  saveConfig() {
    try {
      fs.mkdirSync(this.configDir, { recursive: true });
      const tmp = this.configFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf8');
      fs.renameSync(tmp, this.configFile);
    } catch (err) {
      this.logger('config save failed: ' + err.message);
    }
  }

  updateConfig(patch) {
    const input = patch || {};
    const next = Object.assign({}, this.config);
    if (input.role !== undefined) next.role = input.role === 'client' ? 'client' : 'server';
    /* undefined/null 都是“这次没带端口”，保持原值；空字符串与 0 才是“被清空”，
       回落默认端口——旧实现在这里会把清空写成端口 1。 */
    if (input.port !== undefined && input.port !== null) next.port = resolvePort(input.port);
    if (input.bind !== undefined) next.bind = normalizeBind(input.bind);
    if (input.host !== undefined) next.host = String(input.host || '').trim().slice(0, 253);
    if (input.protocol !== undefined) next.protocol = input.protocol === 'udp' ? 'udp' : 'tcp';
    if (input.duration !== undefined) next.duration = clamp(input.duration, LIMITS.duration[0], LIMITS.duration[1]);
    if (input.parallel !== undefined) next.parallel = clamp(input.parallel, LIMITS.parallel[0], LIMITS.parallel[1]);
    if (input.tcpBlock !== undefined) next.tcpBlock = clamp(input.tcpBlock, LIMITS.tcpBlock[0], LIMITS.tcpBlock[1]);
    if (input.udpBlock !== undefined) next.udpBlock = clamp(input.udpBlock, LIMITS.udpBlock[0], LIMITS.udpBlock[1]);
    if (input.mode !== undefined) next.mode = input.mode === 'throttle' ? 'throttle' : 'full';
    if (input.bitrate !== undefined) next.bitrate = clamp(input.bitrate, LIMITS.bitrate[0], LIMITS.bitrate[1]);
    if (input.udpMode !== undefined) next.udpMode = normalizeUdpMode(input.udpMode);
    if (input.udpPps !== undefined) next.udpPps = clamp(input.udpPps, LIMITS.udpPps[0], LIMITS.udpPps[1]);
    if (input.udpBurst !== undefined) next.udpBurst = clamp(input.udpBurst, LIMITS.udpBurst[0], LIMITS.udpBurst[1]);
    if (input.udpWindow !== undefined) next.udpWindow = clamp(input.udpWindow, LIMITS.udpWindow[0], LIMITS.udpWindow[1]);
    if (input.adaptive !== undefined) next.adaptive = input.adaptive !== false;
    if (input.omit !== undefined) next.omit = clamp(input.omit, LIMITS.omit[0], LIMITS.omit[1]);
    if (input.reverse !== undefined) next.reverse = input.reverse === true;
    if (input.maxSessions !== undefined) next.maxSessions = clamp(input.maxSessions, LIMITS.maxSessions[0], LIMITS.maxSessions[1]);
    this.config = next;
    this.saveConfig();
    this.emit('config', this.getConfig());
    return this.getConfig();
  }

  getConfig() {
    return Object.assign({}, this.config, {
      running: this.isServerRunning(),
      serverError: this.serverError,
      clientRunning: !!(this.job && !this.job.finished)
    });
  }

  /* ------------------------------------------------------- 协议栈作用域 */

  familyAllowed(address) {
    const stack = String((this.getStack && this.getStack()) || 'both');
    if (stack === 'v4') return net.isIP(address) !== 6;
    if (stack === 'v6') return net.isIP(address) !== 4;
    return true;
  }

  /* 主机名先按协议栈解析成字面量再选套接字族：udpTypeFor/net.connect 只看字面量，
     主机名恒被当 IPv4，IPv6-only 域名在仅 IPv6 栈下永远连不上。 */
  resolveClientHost(host) {
    if (net.isIP(host)) return Promise.resolve(host);
    const stack = String((this.getStack && this.getStack()) || 'both');
    const family = stack === 'v6' ? 6 : stack === 'v4' ? 4 : 0;
    return new Promise((resolve, reject) => {
      dns.lookup(host, family ? { family, verbatim: true } : { verbatim: true }, (err, address) => {
        if (err || !address) reject(new Error('无法解析目标主机 ' + host + '：' + ((err && err.message) || '无可用记录')));
        else resolve(address);
      });
    });
  }

  /* ------------------------------------------------------- 服务端（被测端） */

  isServerRunning() {
    return !!this.serverSocket || !!this.serverUdp;
  }

  /* 0 = 不限制。界面按它决定“在线会话 N / 上限”还是“在线会话 N”。 */
  serverSessionLimit() {
    const n = Number(this.config && this.config.maxSessions);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(Math.round(n), MAX_SESSIONS_CEIL);
  }

  async startServer(params) {
    if (this.serverSocket || this.serverUdp || this.serverStartPromise) await this.stopServer();
    this.serverLink = null;
    this.serverGeneration += 1;
    const generation = this.serverGeneration;
    const task = this._startServer(params, generation);
    this.serverStartPromise = task;
    try { return await task; }
    finally { if (this.serverStartPromise === task) this.serverStartPromise = null; }
  }

  async _startServer(params, generation) {
    const input = params || {};
    if (input.port !== undefined || input.bind !== undefined) {
      this.updateConfig({ port: input.port === undefined ? this.config.port : input.port, bind: input.bind === undefined ? this.config.bind : input.bind });
    }
    const port = this.config.port;
    /* 服务端角色同样要留链路摘要：抓包常是在服务端这台机器上做的。 */
    this.serverLink = normalizeLinkHint(input.link);
    let bind = normalizeBind(input.bind === undefined ? this.config.bind : input.bind);
    /* 通配绑定按协议栈落族：仅 IPv6 下 0.0.0.0 必被守卫拒绝；双栈下只听 0.0.0.0
       会让 IPv6 客户端连不上。:: 配合 ipv6Only=false 同时接住两族。 */
    if (bind === '0.0.0.0') {
      const stack = this.getStack();
      if (stack === 'v6' || stack === 'dual') bind = '::';
    }
    if (!this.familyAllowed(bind)) {
      throw new Error('当前协议栈设置只允许 ' + (this.getStack() === 'v4' ? 'IPv4' : 'IPv6') + '，无法监听 ' + bind);
    }
    this.serverError = '';
    this.serverMeter = new Meter();
    this.serverSessions = new Map();
    this.serverPeers = new Map();
    this.serverUdpIndex = new Map();

    /* TCP 与 UDP 用同一个端口号，但分别监听：一次启动就要保证两者都可用，
       否则界面显示“已启动”而客户端只能测一种协议。 */
    const udp = dgram.createSocket({ type: udpTypeFor(bind), reuseAddr: false });
    /* 极限压测下服务端每秒要接住近十万个数据报：默认的内核接收缓冲（Windows 上通常
       只有 64 KB）在一次事件循环卡顿里就会溢出，丢包率直接吃掉十几个百分点。按 iperf3
       的做法把接收缓冲抬到 8 MB；平台不允许或权限不足时静默退回默认值，不影响启动。 */
    try { udp.setRecvBufferSize(UDP_RCV_BUFFER, () => { }); } catch { }
    const udpReady = new Promise((resolve, reject) => {
      udp.once('error', reject);
      udp.once('listening', () => resolve());
      try { udp.bind({ port, address: bind, exclusive: true }); } catch (err) { reject(err); }
    });
    /* 可读高水位直接定在 accept 出来的每条连接上：数据通道与后续握手共用同一个 Socket，
   改在 data 事件里已经太晚（前几个 64KB 块已经按默认水位收完了）。 */
    const tcp = net.createServer({ highWaterMark: TCP_READ_HWM }, socket => this.handleServerControl(socket));
    tcp.unref();
    const tcpReady = new Promise((resolve, reject) => {
      tcp.once('error', reject);
      tcp.once('listening', () => resolve());
      /* 显式给 accept 队列：几百路客户端同时发起连接时，默认队列会把晚到的 SYN 直接丢掉，
         客户端表现为“连接失败/超时”，而不是“排队中”。系统仍会按自身上限夹紧这个值。 */
      try { tcp.listen({ port, host: bind, backlog: LISTEN_BACKLOG, ipv6Only: false }); } catch (err) { reject(err); }
    });
    const settled = await Promise.allSettled([tcpReady, udpReady]);
    const failed = settled.find(item => item.status === 'rejected');
    if (failed) {
      /* 只关已经 listening 的一侧：对尚未 listening 的套接字 close() 会抛错被吞，
         留下已绑定的监听器占住端口，下次启动 EADDRINUSE。 */
      if (settled[0].status === 'fulfilled') { try { tcp.close(); } catch { } }
      if (settled[1].status === 'fulfilled') { try { udp.close(); } catch { } }
      this.serverError = this.describeListenError(failed.reason, port, bind);
      throw new Error(this.serverError);
    }
    if (generation !== this.serverGeneration) {
      await Promise.all([
        new Promise(resolve => { try { tcp.close(() => resolve()); } catch { resolve(); } }),
        new Promise(resolve => { try { udp.close(() => resolve()); } catch { resolve(); } })
      ]);
      throw new Error('测速服务启动已取消');
    }
    udp.on('message', (msg, rinfo) => this.handleUdpPacket(udp, msg, rinfo));
    udp.on('error', err => {
      this.serverError = err.message;
      this.emit('state', this.getState());
    });
    this.serverSocket = tcp;
    this.serverUdp = udp;
    this.serverTimer = setInterval(() => this.serverTick(), TICK_MS);
    /* 统计定时器必须保持 ref：unref 的定时器只在事件循环被别的东西唤醒时才触发，
       限速测速几乎不产生 I/O，界面曲线会整段卡住不刷新。stopServer/dispose 会清掉它。 */
    this.emit('state', this.getState());
    return {
      running: true, port, bind,
      endpoints: [{ protocol: 'tcp', port }, { protocol: 'udp', port }]
    };
  }

  describeListenError(err, port, bind) {
    const code = err && err.code ? String(err.code) : '';
    if (code === 'EADDRINUSE') {
      const why = String(port) === String(LEGACY_DEFAULT_PORT)
        ? '，' + port + ' 还是 iperf3 的默认端口，同机跑过 iperf3 或被 Windows 划入保留端口段都会撞上'
        : '';
      return '端口 ' + port + ' 已被其他程序占用（或被本机保留' + why + '）：' +
        'NetDeck 测速服务从 2.9.13 起默认监听 ' + DEFAULT_PORT + '，改回默认或另选端口即可';
    }
    if (code === 'EACCES' || code === 'EPERM') return '没有权限监听 ' + bind + ':' + port + '，请改用 1024 以上的端口或以管理员身份运行';
    if (code === 'EADDRNOTAVAIL') return '本机没有地址 ' + bind + '，请选择本机网卡地址或 0.0.0.0';
    return '监听 ' + bind + ':' + port + ' 失败：' + ((err && err.message) || code || '未知错误');
  }

  async stopServer(params) {
    this.serverGeneration += 1;
    const starting = this.serverStartPromise;
    this.serverStartPromise = null;
    if (starting) await starting.catch(() => { });
    const stopped = this.isServerRunning() || !!starting;
    if (this.serverTimer) { clearInterval(this.serverTimer); this.serverTimer = null; }
    const sockets = [];
    for (const session of this.serverSessions.values()) {
      if (session.control) sockets.push(session.control);
      for (const stream of session.dataStreams.values()) sockets.push(stream);
    }
    /* 未登记会话的连接（扫描器、半开连接）也必须断开，否则 tcp.close 的回调永远不触发。 */
    for (const socket of this.serverControls) sockets.push(socket);
    this.serverControls.clear();
    this.serverSessions = new Map();
    this.serverPeers = new Map();
    this.serverUdpIndex = new Map();
    this.focusPeer = '';
    if (this.stateEmitTimer) { clearTimeout(this.stateEmitTimer); this.stateEmitTimer = null; }
    /* 停止服务后累计值应归零；历史结果仍留在 lastReport 里供导出。 */
    this.serverMeter = new Meter();
    const tcp = this.serverSocket;
    const udp = this.serverUdp;
    this.serverSocket = null;
    this.serverUdp = null;
    for (const socket of sockets) { try { socket.destroy(); } catch { } }
    if (tcp) await new Promise(resolve => { try { tcp.close(() => resolve()); } catch { resolve(); } });
    if (udp) await new Promise(resolve => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      udp.once('close', done);
      try { udp.close(done); } catch { done(); }
    });
    if (params && params.silent) return { running: false, stopped };
    this.emit('state', this.getState());
    return { running: false, stopped };
  }

  handleServerControl(socket) {
    socket.setNoDelay(true);
    this.serverControls.add(socket);
    let pending = Buffer.alloc(0);
    let session = null;
    const peer = { address: socket.remoteAddress || '', port: socket.remotePort || 0 };
    const close = () => {
      this.serverControls.delete(socket);
      if (session) {
        this.serverSessions.delete(session.id);
        this.dropPeerSession(session.id);
        this.unindexUdpSession(session);
        session = null;
      }
    };
    /* 握手完成前必须有闲置上限：扫描器开一条不发数据的连接就能拖住 stopServer 的关闭回调。 */
    socket.setTimeout(CONTROL_IDLE_MS, () => { if (!session) socket.destroy(); });
    /* 控制行按换行分隔的 JSON 解析，但绝不能用 setEncoding：同一条 TCP 监听也会收到
       数据通道连接，交给数据分支后要立刻把这条 socket 切回裸字节计数，按字符数计会少算。 */
    const onLine = raw => {
      const buf = pending.length ? Buffer.concat([pending, raw]) : raw;
      /* 上限必须在成行之前检查：只看 line.length 的话，对端一直不发 0x0a 就能让
         pending 每次读取都全量 concat 一路膨胀，把主进程内存吃光。 */
      if (buf.length > CONTROL_LINE_MAX) { socket.destroy(); return; }
      let cursor = 0;
      let nl;
      while ((nl = buf.indexOf(0x0a, cursor)) >= 0) {
        const line = buf.slice(cursor, nl).toString('utf8').trim();
        cursor = nl + 1;
        if (!line) continue;
        if (line.length > CONTROL_LINE_MAX) { socket.destroy(); return; }
        let message = null;
        try { message = JSON.parse(line); } catch { socket.destroy(); return; }
        if (!message || message.v !== PROTOCOL_TAG) {
          this.reply(socket, { t: 'error', error: '对端协议不匹配：这不是 NetDeck 测速服务' });
          try { socket.end(); } catch { }
          return;
        }
        /* 时延探测：收到 ping 原样回 pong（带同一个 ts），收到 pong 记一次 RTT。
           用 continue 而不是 return：同一次读取里可能并排着多条控制帧。 */
        if (message.t === 'ping') {
          /* 客户端的 ping 带着它自己的墙上时钟：服务端由此估出对端与本机的时钟差。 */
          if (session) session.clock.add(session.id, 'ping' + message.seq, message.ts, session.rtt.last);
          this.reply(socket, { t: 'pong', seq: message.seq, ts: message.ts });
          continue;
        }
        if (message.t === 'pong') {
          if (session) session.rtt.add(Date.now() - Number(message.ts));
          continue;
        }
        if (message.t === 'start') {
          if (session && String(message.id || '') !== session.id) {
            this.reply(socket, { t: 'error', error: '同一控制连接只能创建一个测速会话' });
            try { socket.end(); } catch { }
            return;
          }
          session = this.createServerSession(message, socket, peer);
          return;
        }
        if (message.t === 'data') {
          socket.removeListener('data', onLine);
          /* 头一行之后的字节已经是第一条数据流的正文（客户端把 ready 请求和首批数据
             挤在同一次 write 里很常见）。以前直接丢掉 pending，这部分字节就不进统计，
             满速时每次测试会凭空少算几百微秒的流量。 */
          const remainder = buf.slice(cursor);
          pending = Buffer.alloc(0);
          this.handleServerDataSocket(socket, message, peer, remainder);
          return;
        }
        if (message.t === 'done') {
          if (session) this.finishServerSession(session, message);
          return;
        }
        if (message.t === 'bye') { try { socket.end(); } catch { } }
      }
      pending = buf.slice(cursor);
    };
    socket.on('data', onLine);
    socket.on('error', close);
    socket.on('close', close);
  }

  createServerSession(message, control, peer) {
    /* 会话建立后由 tick/ping 持续保活，不再套握手期的闲置上限。 */
    try { control.setTimeout(0); } catch { }
    const id = String(message.id || newSessionId()).slice(0, 64);
    const protocol = message.protocol === 'udp' ? 'udp' : 'tcp';
    const udpMode = normalizeUdpMode(message.udpMode);
    const ip = (peer.address || '').replace(/^\[|\]$/g, '');
    const existing = this.serverSessions.get(id);
    if (existing) {
      /* 同一条控制连接重发同一个会话 ID：客户端在满负荷的服务端上等不到 ack 会重发一次，
         而会话本来就是它建的。这时原样再回一份 ack 就行，报“ID 重复”会把一次正常握手判死。 */
      if (existing.control === control) {
        this.reply(control, this.ackMessage(existing));
        return existing;
      }
      this.reply(control, { t: 'error', error: '测速会话 ID 重复，请重新开始测试' });
      try { control.end(); } catch { }
      return null;
    }
    /* 会话数上限默认关闭（配置里 0 = 不限），只有显式填了正数才拦，
       拦截时必须说明原因，不能让后来的客户端以为在测速。 */
    const limit = this.serverSessionLimit();
    if (limit > 0 && this.serverSessions.size >= limit) {
      this.reply(control, { t: 'error', error: '本机测速服务已满（同时最多 ' + limit + ' 个会话），请稍后重试' });
      try { control.end(); } catch { }
      this.logger('rejected session ' + id + ': too many concurrent clients');
      return null;
    }
    const session = {
      id,
      protocol,
      listenPort: this.serverSocket && this.serverSocket.address() ? this.serverSocket.address().port : this.config.port,
      listenBind: this.serverSocket && this.serverSocket.address() ? this.serverSocket.address().address : this.config.bind,
      /* 同一客户端的标识按 ip:port 记录，界面按它分组；会话本身仍以随机 id 隔离。 */
      key: ip + ':' + peer.port,
      token: Number(message.token) || 0,
      expectedStreams: clamp(message.parallel, 1, 64),
      /* 协议里 duration 固定是毫秒（客户端发 duration × 1000）。别再按数值大小猜单位：
         1000 毫秒正好等于“1 秒”，按 >1000 判断会把它当成 1000 秒再夹到 300 秒。 */
      duration: clamp(Number(message.duration) / 1000, LIMITS.duration[0], LIMITS.duration[1]) * 1000,
      blockSize: Number(message.blockSize) || 0,
      /* 发送端把模式与目标码率一起报过来，服务端大盘才能显示“限速 100 Mbps”。 */
      mode: protocol === 'udp' ? (udpMode === 'pps' ? 'full' : 'throttle') : (message.mode === 'throttle' ? 'throttle' : 'full'),
      bitrate: clamp(message.bitrate || 0, 0, LIMITS.bitrate[1]),
      udpMode,
      targetPps: udpTargetPps(protocol, udpMode, message.udpPps),
      udpBurst: clamp(message.udpBurst || UDP_BURST_PACKETS, LIMITS.udpBurst[0], LIMITS.udpBurst[1]),
      udpWindow: clamp(message.udpWindow || UDP_SEND_WINDOW, LIMITS.udpWindow[0], LIMITS.udpWindow[1]),
      adaptive: message.adaptive !== false,
      /* -R 反向：本机改为发送端，数据由服务端泵向客户端（仅 TCP）。 */
      reverse: message.reverse === true && protocol === 'tcp',
      omit: clamp(Number(message.omit) || 0, LIMITS.omit[0], LIMITS.omit[1]),
      reverseStarted: false,
      sendBlock: null,
      control,
      peer: { ip, port: peer.port },
      clientLabel: String(message.hostname || '').slice(0, 64),
      dataStreams: new Map(),
      meter: new Meter(),
      /* 服务端自己测得的控制通道 RTT（服务端 ping → 客户端 pong）。 */
      rtt: new RttMeter(),
      /* 服务端同样能估出对端时钟差：客户端的 ping 带着它的墙上时钟。 */
      clock: new ClockOffsetMeter(),
      pingSeq: 0,
      udpStreams: new Map(),
      /* 每条 UDP 流的来源地址：UDP 没有可靠通道，接收侧快照要靠它单播回客户端。 */
      udpPeers: new Map(),
      udpSource: '',
      udpExpectedStreams: clamp(message.parallel, 1, 64),
      udpDone: new Set(),
      startedAt: Date.now(),
      firstByteMono: 0,
      lastByteMono: 0,
      chunks: 0,
      stampWall: 0,
      finishing: false,
      finished: false,
      /* sent* 是发送方提交口径；confirmed* 是 UDP send 回执确认口径。 */
      sentPackets: Number(message.udpPackets) || 0,
      sentBytes: Number(message.udpBytes) || 0,
      confirmedSentPackets: Number(message.udpSentPackets) || 0,
      confirmedSentBytes: Number(message.udpSentBytes) || 0,
      markerTimeouts: Number(message.udpMarkerTimeouts) || 0,
      settledAfterGrace: false
    };
    this.serverSessions.set(id, session);
    this.serverPeers.set(id, {
      id, key: session.key, ip, protocol, streams: 0, mbps: 0, bytes: 0,
      label: session.clientLabel, since: session.startedAt
    });
    this.reply(control, this.ackMessage(session));
    if (protocol === 'udp') this.indexUdpSession(session);
    /* 几十上百路客户端同时接入时，每路都立刻全量 getState() 会变成 O(N²) 的序列化，
       accept 队列反而被自己的状态推送堵住。合并到下一个节拍发一次。 */
    this.scheduleStateEmit();
    return session;
  }

  /* ack 只有一个来源：握手重发时必须回一份完全一样的内容，界面才不会出现
     “同一会话两个服务端信息”。 */
  ackMessage(session) {
    return {
      t: 'ack',
      id: session.id,
      protocol: session.protocol,
      server: { hostname: os.hostname(), port: session.listenPort, bind: session.listenBind }
    };
  }

  dropPeerSession(id) {
    this.serverPeers.delete(id);
  }

  /* token → 会话列表：UDP 数据报的热路径靠它 O(1) 定位归属，不再遍历全部会话。 */
  indexUdpSession(session) {
    const token = Number(session.token) || 0;
    if (!token) return;
    const list = this.serverUdpIndex.get(token);
    if (!list) this.serverUdpIndex.set(token, [session]);
    else if (!list.includes(session)) list.push(session);
  }

  unindexUdpSession(session) {
    const token = Number(session && session.token) || 0;
    if (!token) return;
    const list = this.serverUdpIndex.get(token);
    if (!list) return;
    const at = list.indexOf(session);
    if (at >= 0) list.splice(at, 1);
    if (!list.length) this.serverUdpIndex.delete(token);
  }

  /* 状态推送合并：会话增删、ack、报告都只登记一次待发送，最多每 200ms 推一版全量状态。 */
  scheduleStateEmit() {
    if (this.stateEmitTimer) return;
    this.stateEmitTimer = setTimeout(() => {
      this.stateEmitTimer = null;
      this.emit('state', this.getState());
    }, 200);
    if (this.stateEmitTimer.unref) this.stateEmitTimer.unref();
  }

  /* 界面选中某一路客户端时告诉引擎：这一路的波形要随事件带上，
     哪怕它的实时速率排不进前 PEER_WAVE_LIMIT。 */
  setFocusPeer(id) {
    const next = String(id || '');
    this.focusPeer = next;
    this.scheduleStateEmit();
    return { focus: next };
  }

  handleServerDataSocket(socket, header, peer, remainder) {
    const session = this.serverSessions.get(header.id);
    if (!session) {
      this.reply(socket, { t: 'error', error: '测试会话不存在或已结束' });
      socket.destroy();
      return;
    }
    /* 会话 id 是随机数，但仍要确认这条数据连接来自同一台客户端：多客户端并发时
       错连接的字节会污染别人的速率。 */
    const from = (peer.address || '').replace(/^\[|\]$/g, '');
    if (session.peer.ip && from && session.peer.ip !== from) {
      this.reply(socket, { t: 'error', error: '数据连接来源与会话不属于同一台主机' });
      socket.destroy();
      return;
    }
    const index = header.stream;
    if (!Number.isInteger(index) || index < 0 || index >= session.expectedStreams) {
      this.reply(socket, { t: 'error', error: '数据流序号超出会话允许范围' });
      socket.destroy();
      return;
    }
    /* 同一序号被第二次认领（客户端重连或异常连接）时先断开旧 socket：
       否则两条连接会同时往同一个会话里记字节，速率与总量都会被算重。 */
    const previous = session.dataStreams.get(index);
    if (previous && previous !== socket) { try { previous.destroy(); } catch { } }
    session.dataStreams.set(index, socket);
    socket.setNoDelay(true);
    socket.setTimeout(0);
    this.reply(socket, { t: 'ready', id: session.id, stream: index });
    /* 旧连接的 close 不能删掉刚登记的新连接。 */
    const forget = () => { if (session.dataStreams.get(index) === socket) session.dataStreams.delete(index); };
    socket.on('error', forget);
    socket.on('close', forget);
    if (session.reverse) {
      /* -R 反向：本机是发送端。等齐所有流后统一开泵，时钟与客户端接收侧对齐。 */
      this.maybeStartReverse(session);
      return;
    }
    /* 接收热路径：满速千兆时每秒几千个数据块，几百路会话更是上万次。
       这里只做“加一个数”，不取单调时钟（BigInt 分配）、不查表、不拼字符串；
       lastByteMono 由 serverTick 每 500ms 刷一次，误差远小于统计窗口本身。 */
    session.chunks = 0;
    const count = bytes => {
      if (session.finished) return;
      if (!session.firstByteMono) {
        const now = monoMs();
        session.firstByteMono = now;
        session.meter.resetClock(now);
      }
      session.meter.add(bytes);
      this.serverMeter.add(bytes);
      session.chunks += 1;
      if ((session.chunks & (STAMP_CHUNKS - 1)) === 0) session.lastByteMono = monoMs();
    };
    if (remainder && remainder.length) count(remainder.length);
    socket.on('data', chunk => count(chunk.length));
  }

  /* 反向测速：所有数据流到齐后统一开始发送，共享同一 deadline，
     与客户端 runTcpClient 里“开齐流再 resetClock”的口径一致。 */
  maybeStartReverse(session) {
    if (session.reverseStarted || session.finished) return;
    if (session.dataStreams.size < session.expectedStreams) return;
    session.reverseStarted = true;
    const now = monoMs();
    session.firstByteMono = now;
    session.dataStartMono = now;
    session.deadlineMono = now + session.duration;
    session.meter.resetClock(now);
    const size = clamp(session.blockSize || 256 * 1024, LIMITS.tcpBlock[0], LIMITS.tcpBlock[1]);
    session.sendBlock = Buffer.alloc(size);
    session.paced = session.mode === 'throttle';
    for (const [index, socket] of session.dataStreams) {
      this.pumpReverseStream(session, socket, index).catch(err => this.logger('reverse pump failed: ' + err.message));
    }
  }

  /* 服务端发送泵：复用客户端满速/限速那套 cork 批量 + 时间片节奏，
     字节计入本会话 meter 与大盘 serverMeter（此时本机是发送端）。 */
  async pumpReverseStream(session, socket, index) {
    const block = session.sendBlock;
    const size = block.length;
    const perStreamBps = session.paced ? (session.bitrate * 1e6) / 8 / session.expectedStreams : 0;
    const bytesPerSlot = perStreamBps * PACING_INTERVAL_MS / 1000;
    const catchUpCap = Math.max(1, Math.ceil(bytesPerSlot * 5));
    const YIELD_BUDGET_MS = 8;
    let corked = false;
    let batchBytes = 0;
    if (!session.paced) { socket.cork(); corked = true; }
    let lastYield = monoMs();
    let sent = 0;
    const add = n => { session.meter.add(n); this.serverMeter.add(n); };
    while (!session.finished && monoMs() < session.deadlineMono && !socket.destroyed) {
      let slice = size;
      if (session.paced) {
        const now = monoMs();
        const slot = Math.floor((now - session.dataStartMono) / PACING_INTERVAL_MS);
        const target = Math.floor(slot * bytesPerSlot);
        if (sent >= target) {
          const wait = session.dataStartMono + (slot + 1) * PACING_INTERVAL_MS - now;
          await sleep(wait > 0 ? wait : 1);
          continue;
        }
        slice = Math.min(size, target - sent, catchUpCap);
      }
      const wrote = socket.write(slice === size ? block : block.subarray(0, slice));
      add(slice);
      sent += slice;
      batchBytes += slice;
      if (!wrote && socket.writableLength > TCP_PIPE_LIMIT) {
        if (corked) { try { socket.uncork(); } catch { } corked = false; batchBytes = 0; }
        await new Promise(resolve => {
          const done = () => { socket.removeListener('drain', done); resolve(); };
          socket.once('drain', done);
          setTimeout(done, 2000);
        });
        if (!session.paced && !socket.destroyed) { socket.cork(); corked = true; }
      } else if (!session.paced && (monoMs() - lastYield >= YIELD_BUDGET_MS || batchBytes >= TCP_WRITE_HWM)) {
        if (corked) { try { socket.uncork(); } catch { } corked = false; }
        batchBytes = 0;
        await yieldLoop();
        lastYield = monoMs();
        if (!socket.destroyed) { socket.cork(); corked = true; }
      }
    }
    if (corked) { try { socket.uncork(); } catch { } }
    await new Promise(resolve => {
      if (socket.destroyed) { resolve(); return; }
      socket.end(() => resolve());
      setTimeout(() => { try { socket.destroy(); } catch { } resolve(); }, 1500);
    });
  }

  handleUdpPacket(socket, msg, rinfo) {
    if (!msg || msg.length < UDP_HEADER) return;
    /* 逐字节比魔数：msg.toString('ascii',0,4) 每个数据报都要分配一个字符串，
       千兆满速时每秒近十万个，GC 停顿直接把接收侧的丢包率顶上去。
       码值从 UDP_MAGIC 现推，改常量不会和这里失配。 */
    if (msg[0] !== UDP_MAGIC_CODES[0] || msg[1] !== UDP_MAGIC_CODES[1] ||
      msg[2] !== UDP_MAGIC_CODES[2] || msg[3] !== UDP_MAGIC_CODES[3]) return;
    const token = msg.readUInt32BE(4);
    const stream = msg[8];
    const flags = msg[9];
    const seq = msg.readUInt32BE(10);
    const sentAt = msg.readDoubleBE(14);
    /* O(1) 归属：以前每个数据报都要遍历一遍全部会话，几百路客户端 × 每秒几万包
       会把接收侧的 CPU 全烧在索引上，UDP 极限压测的带宽就是这么掉下来的。
       同 token 的会话（32 位随机数在上百路时确实可能撞号）按来源地址区分。 */
    const bucket = this.serverUdpIndex.get(token);
    if (!bucket || !bucket.length) return;
    let session = null;
    if (bucket.length === 1) session = bucket[0];
    else {
      for (const candidate of bucket) {
        if (!candidate.udpSource || candidate.udpSource === rinfo.address) { session = candidate; break; }
      }
    }
    if (!session || session.finished || stream >= session.udpExpectedStreams) return;
    /* 一台服务端同时收多个客户端：token 决定会话，来源地址决定归属。首个数据报
       锁定来源后，其他地址带同一 token 的包一律丢弃，否则丢包与抖动会串到别人头上。 */
    if (!session.udpSource) session.udpSource = rinfo.address;
    else if (session.udpSource !== rinfo.address) return;
    if (!session.firstByteMono) {
      const now = monoMs();
      session.firstByteMono = now;
      session.meter.resetClock(now);
    }
    if (!session.peer.ip) session.peer = { ip: rinfo.address, port: rinfo.port };
    /* 来源端口只在真的变了时才重建对象：每包新建一个 {address,port} 就是每秒几万次
       小对象分配，接收侧的 GC 停顿会直接转成丢包。 */
    const peer = session.udpPeers.get(stream);
    if (!peer || peer.port !== rinfo.port || peer.address !== rinfo.address) {
      session.udpPeers.set(stream, { address: rinfo.address, port: rinfo.port });
    }
    if (flags & 0x02) {
      /* 结束标记（长度只有头）：记下该流最后一个序号，丢包按它而不是按观测最大值算。
         正文全丢时也要建立统计项，才能把该流的期望包数计入汇总。 */
      let stat = session.udpStreams.get(stream);
      if (!stat) {
        stat = new UdpStreamStat(stream);
        session.udpStreams.set(stream, stat);
      }
      stat.sentPackets = Math.max(stat.sentPackets, seq + 1);
      session.udpDone.add(stream);
      session.lastByteMono = monoMs();
      return;
    }
    let stat = session.udpStreams.get(stream);
    if (!stat) {
      stat = new UdpStreamStat(stream);
      session.udpStreams.set(stream, stat);
    }
    /* sentAt 是对端墙上时钟戳，跨主机没有可比的单调时钟；仅此处保留同口径到达时间。
       所有本地等待、限速、区间与收尾时限均使用 monoMs。 */
    const before = stat.bytes;
    if ((session.chunks & (STAMP_CHUNKS - 1)) === 0) session.stampWall = Date.now();
    stat.add(seq, sentAt, session.stampWall, msg.length);
    const uniqueBytes = stat.bytes - before;
    session.meter.add(uniqueBytes);
    this.serverMeter.add(uniqueBytes);
    session.chunks += 1;
    if (session.finishing || (session.chunks & (STAMP_CHUNKS - 1)) === 0) session.lastByteMono = monoMs();
  }

  udpSummary(session) {
    let uniqueReceived = 0;
    let duplicates = 0;
    let rawPackets = 0;
    let duplicateBytes = 0;
    let expected = 0;
    let lost = 0;
    let reordered = 0;
    let jitter = 0;
    let counted = 0;
    for (const stat of session.udpStreams.values()) {
      uniqueReceived += stat.uniqueReceived;
      duplicates += stat.duplicates;
      rawPackets += stat.rawPackets;
      duplicateBytes += stat.duplicateBytes;
      expected += stat.expected;
      reordered += stat.reordered;
      /* 重复包不进入 uniqueReceived，因此不会把 lost 抵成 0 或负数。 */
      lost += stat.lost;
      if (stat.uniqueReceived > 0) { jitter += stat.jitter; counted += 1; }
    }
    /* 结束标记自己也可能丢：客户端在 done 里报了总包数，用它补齐末尾未收到的部分。 */
    if (session.sentPackets > expected) {
      lost += session.sentPackets - expected;
      expected = session.sentPackets;
    }
    const expectedStreams = clamp(session.udpExpectedStreams || session.expectedStreams || 1, 1, 64);
    const missingMarkerStreams = [];
    for (let i = 0; i < expectedStreams; i += 1) {
      if (!session.udpDone.has(i)) missingMarkerStreams.push(i);
    }
    return {
      packets: uniqueReceived,
      received: uniqueReceived,
      uniqueReceived,
      duplicates,
      rawPackets,
      duplicateBytes,
      expectedPackets: expected,
      lostPackets: lost,
      reordered,
      outOfOrder: reordered,
      lossPct: expected > 0 ? Number((lost / expected * 100).toFixed(3)) : 0,
      jitterMs: counted > 0 ? Number((jitter / counted).toFixed(3)) : 0,
      expectedStreams,
      markersReceived: expectedStreams - missingMarkerStreams.length,
      missingMarkerStreams,
      settledAfterGrace: session.settledAfterGrace === true
    };
  }

  /* 每个在线客户端的接收侧快照：界面用它列出客户端列表并切换单客户端波形。
     波形点只随“最活跃的前 PEER_WAVE_LIMIT 路 + 界面当前选中的那一路”下发：
     几百路 × 每路上百个点在 500ms 一次的 IPC 里会直接把渲染线程压死，
     而界面同一时刻只会放大显示一路，其余路的数值列照样是完整的。 */
  serverPeerRows() {
    const all = [];
    const cap = this.serverSessions.size > PEER_TRIM_AT ? PEER_POINTS_BUSY : PEER_POINTS;
    for (const entry of this.serverSessions.values()) {
      const udp = entry.protocol === 'udp' ? this.udpSummary(entry) : null;
      all.push({
        id: entry.id, key: entry.key, ip: entry.peer.ip, label: entry.clientLabel,
        protocol: entry.protocol, mode: entry.mode, bitrate: entry.bitrate || null,
        reverse: entry.reverse === true,
        /* 目标码率单独给：极限压测的 TCP 会话有 bitrate 数值但没有目标，
           界面据此判断“这一路是不是限速会话”，不能拿 bitrate 是否非零来猜。 */
        targetMbps: pacedTargetMbps(entry.protocol, entry.mode, entry.bitrate, entry.udpMode),
        targetPps: entry.targetPps || null,
        udpMode: entry.protocol === 'udp' ? entry.udpMode : null,
        udpWindow: entry.udpWindow || null,
        udpBurst: entry.udpBurst || null,
        adaptive: entry.protocol === 'udp' ? entry.adaptive !== false : null,
        adaptiveChanges: entry.protocol === 'udp' && entry.udpAdaptive ? entry.udpAdaptive.changes : null,
        mbps: Number(safeNumber((this.serverPeers.get(entry.id) || {}).mbps, 0)),
        avgMbps: Number(entry.meter.avgMbps.toFixed(2)),
        peakMbps: Number(entry.meter.peakMbps.toFixed(2)),
        bytes: entry.meter.bytes,
        streams: entry.protocol === 'udp' ? entry.udpStreams.size : entry.dataStreams.size,
        seconds: Number(entry.meter.seconds.toFixed(1)),
        udp: udp,
        receivedPps: udp && entry.meter.seconds > 0
          ? Number((udp.uniqueReceived / entry.meter.seconds).toFixed(1))
          : null,
        ppsAchievementPct: entry.targetPps && udp && entry.meter.seconds > 0
          ? Number((udp.uniqueReceived / entry.meter.seconds / entry.targetPps * 100).toFixed(1))
          : null,
        rtt: rttWithClock(entry.rtt, entry.clock),
        points: [], labels: [], wave: false
      });
    }
    const ranked = all.slice().sort((a, b) => b.mbps - a.mbps);
    const wave = new Set(ranked.slice(0, PEER_WAVE_LIMIT).map(row => row.id));
    if (this.focusPeer && this.serverSessions.has(this.focusPeer)) wave.add(this.focusPeer);
    for (const row of all) {
      if (!wave.has(row.id)) continue;
      const entry = this.serverSessions.get(row.id);
      row.points = entry.meter.points.slice(-cap);
      row.labels = entry.meter.labels.slice(-cap);
      row.wave = true;
    }
    /* 列表本身也要有上限：按速率排序后取前 PEER_LIST_LIMIT 路，总数另放在 peerTotal 里。 */
    all.sort((a, b) => b.mbps - a.mbps);
    this.peerTotal = all.length;
    return all.slice(0, PEER_LIST_LIMIT);
  }

  serverTick() {
    const mbps = this.serverMeter.tick();
    const stamp = monoMs();
    for (const entry of this.serverSessions.values()) {
      const streamMbps = entry.meter.tick();
      /* 逐包不再取时钟，收尾用的“最后一字节时刻”由这里每 500ms 刷新一次。
         只有字节数还在增长才推进：发送停止后的空闲尾巴不能计入测速时长，
         否则结算平均码率被稀释。 */
      if (entry.meter.bytes > (entry.tickBytes || 0)) {
        entry.lastByteMono = stamp;
        entry.tickBytes = entry.meter.bytes;
      }
      const peer = this.serverPeers.get(entry.id) || {};
      peer.mbps = Number(streamMbps.toFixed(2));
      peer.bytes = entry.meter.bytes;
      peer.streams = entry.protocol === 'udp' ? entry.udpStreams.size : entry.dataStreams.size;
      peer.udp = entry.protocol === 'udp' ? this.udpSummary(entry) : null;
      this.serverPeers.set(entry.id, peer);
      const rtt = rttWithClock(entry.rtt, entry.clock);
      this.reply(entry.control, {
        t: 'tick', id: entry.id, mbps: peer.mbps, bytes: entry.meter.bytes,
        seconds: Number(entry.meter.seconds.toFixed(2)), streams: peer.streams,
        udp: peer.udp, rtt,
        /* 带上服务端自己的墙上时钟：客户端用它估算两端时钟差，解释“抓包时间轴
           与 sentAt 对不上”。旧版对端不认识这个字段，直接忽略即可。 */
        wall: Date.now()
      });
      /* 时延探测走控制通道（与数据流无关），每 500ms 一次，和统计节拍同频。 */
      entry.pingSeq += 1;
      this.reply(entry.control, { t: 'ping', seq: entry.pingSeq, ts: Date.now() });
      if (entry.protocol === 'udp' && entry.udpPeers.size) {
        /* UDP 没有可靠通道，额外把一次快照单播回客户端 0 号数据报套接字。 */
        const first = entry.udpPeers.get(0) || [...entry.udpPeers.values()][0];
        if (first && this.serverUdp) {
          const payload = Buffer.from(JSON.stringify({ v: PROTOCOL_TAG, t: 'tick', id: entry.id, mbps: peer.mbps, bytes: entry.meter.bytes, seconds: Number(entry.meter.seconds.toFixed(3)), udp: peer.udp }));
          try { this.serverUdp.send(payload, first.port, first.address, () => { }); } catch { }
        }
      }
    }
    const peers = this.serverPeerRows();
    this.emit('tick', {
      role: 'server', mbps: Number(mbps.toFixed(2)), ...this.serverMeter.snapshot(),
      sessions: this.serverSessions.size, peers,
      /* 列表被截断时如实告诉界面还剩多少路没列出来，不能让人以为只有这些。 */
      peerTotal: this.peerTotal || peers.length
    });
  }

  finishServerSession(session, message) {
    if (session.finished || session.finishing) return;
    /* done 只表示发送方已停止提交，UDP 的尾部正文/marker 仍可能在路上。
       settling 期间继续收包，只有快照后才禁止接收并移出索引。 */
    session.finishing = true;
    session.finishRequestedMono = monoMs();
    if (message && Number(message.udpPackets)) session.sentPackets = Number(message.udpPackets);
    if (message && Number(message.udpBytes)) session.sentBytes = Number(message.udpBytes);
    if (message && Number(message.udpSentPackets)) session.confirmedSentPackets = Number(message.udpSentPackets);
    if (message && Number(message.udpSentBytes)) session.confirmedSentBytes = Number(message.udpSentBytes);
    if (message && Number(message.udpMarkerTimeouts)) session.markerTimeouts = Number(message.udpMarkerTimeouts);
    const waitUntil = session.finishRequestedMono + (session.protocol === 'udp' ? UDP_SETTLE_GRACE_MS : 1200);
    const settle = async () => {
      while (monoMs() < waitUntil) {
        const pending = session.protocol === 'udp'
          ? session.udpDone.size < session.udpExpectedStreams
          : session.dataStreams.size > 0;
        if (!pending) break;
        await sleep(40);
      }
      if (session.protocol === 'udp') {
        session.settledAfterGrace = session.udpDone.size < session.udpExpectedStreams;
      }
      const endMono = session.lastByteMono || session.finishRequestedMono;
      session.meter.close(endMono);
      const seconds = session.firstByteMono
        ? Math.max(0.001, (endMono - session.firstByteMono) / 1000)
        : session.meter.seconds;
      const snapshot = session.meter.snapshot();
      const udp = session.protocol === 'udp' ? this.udpSummary(session) : null;
      const recvMbps = mbpsOf(session.meter.bytes, seconds);
      /* UDP 码率模式按目标 Mbps 结算；pps 模式没有码率目标，只比较接收端实收 pps。 */
      const targetMbps = pacedTargetMbps(session.protocol, session.mode, session.bitrate, session.udpMode);
      const targetPps = session.targetPps || null;
      const receivedPps = seconds > 0 ? session.protocol === 'udp' ? (udp ? udp.uniqueReceived : 0) / seconds : null : null;
      const submittedBytes = session.reverse ? session.meter.bytes : session.sentBytes;
      const confirmedSentBytes = session.reverse
        ? session.meter.bytes
        : (session.protocol === 'udp' ? session.confirmedSentBytes : session.sentBytes);
      const receivedBytes = session.reverse ? 0 : session.meter.bytes;
      session.finished = true;
      this.unindexUdpSession(session);
      const report = {
        t: 'report', id: session.id, role: 'server', protocol: session.protocol,
        reverse: session.reverse === true,
        bytes: session.meter.bytes, seconds: Number(seconds.toFixed(3)),
        mbps: Number(recvMbps.toFixed(2)),
        peakMbps: Number(snapshot.peakMbps.toFixed(2)),
        streams: session.protocol === 'udp' ? session.udpStreams.size : Math.max(session.expectedStreams, 1),
        targetMbps,
        targetPps,
        receivedPps: receivedPps == null ? null : Number(receivedPps.toFixed(1)),
        ppsAchievementPct: targetPps && receivedPps != null ? Number((receivedPps / targetPps * 100).toFixed(1)) : null,
        achievementPct: targetMbps ? Number((recvMbps / targetMbps * 100).toFixed(1)) : null,
        udpMode: session.protocol === 'udp' ? session.udpMode : null,
        udpWindow: session.udpWindow || null,
        udpBurst: session.udpBurst || null,
        adaptive: session.adaptive !== false,
        udp,
        rtt: rttWithClock(session.rtt, session.clock),
        submittedBytes, confirmedSentBytes, receivedBytes,
        sentBytes: session.sentBytes,
        sentPackets: session.sentPackets,
        submittedPackets: session.sentPackets,
        submittedPps: session.protocol === 'udp' && seconds > 0
          ? Number((session.sentPackets / seconds).toFixed(1))
          : null,
        confirmedSentPackets: session.confirmedSentPackets,
        markerTimeouts: session.markerTimeouts,
        peer: session.peer, hostname: os.hostname(),
        link: this.serverLink || null
      };
      this.reply(session.control, report);
      this.emit('peer-report', report);
      /* 服务端也要留一份可导出报告：本机是接收端，发送侧数据量以对端回执为准。 */
      this.lastReport = {
        role: 'server',
        protocol: session.protocol,
        reverse: session.reverse === true,
        receiverStatsAvailable: !session.reverse,
        host: session.peer.ip,
        port: this.config.port,
        link: this.serverLink || null,
        parallel: report.streams,
        blockSize: session.blockSize || null,
        mode: session.mode,
        /* bitrate 与 targetMbps 同口径：极限压测必须都留空，否则界面会把配置码率当目标，
           在报告里算出几千percent的“达成率”。 */
        bitrate: targetMbps,
        targetMbps,
        targetPps,
        receivedPps: receivedPps == null ? null : Number(receivedPps.toFixed(1)),
        submittedPps: session.protocol === 'udp' && seconds > 0
          ? Number((session.sentPackets / seconds).toFixed(1))
          : null,
        ppsAchievementPct: targetPps && receivedPps != null ? Number((receivedPps / targetPps * 100).toFixed(1)) : null,
        udpMode: session.protocol === 'udp' ? session.udpMode : null,
        udpWindow: session.udpWindow || null,
        udpBurst: session.udpBurst || null,
        adaptive: session.adaptive !== false,
        achievementPct: targetMbps ? Number((recvMbps / targetMbps * 100).toFixed(1)) : null,
        requestedDuration: Math.round(session.duration / 1000),
        omit: session.omit || 0,
        seconds: Number(seconds.toFixed(3)),
        startedAt: session.startedAt,
        finishedAt: Date.now(),
        submittedBytes, sentBytes: confirmedSentBytes, confirmedSentBytes, receivedBytes,
        submittedPackets: session.sentPackets,
        client: {
          bytes: session.sentBytes, submittedBytes: session.sentBytes,
          submittedPackets: session.sentPackets,
          sentBytes: session.reverse ? 0 : confirmedSentBytes, receivedBytes: 0,
          mbps: mbpsOf(session.sentBytes, seconds),
          avgMbps: mbpsOf(session.sentBytes, seconds), peakMbps: 0,
          points: [], labels: []
        },
        server: {
          bytes: session.meter.bytes,
          submittedBytes: session.reverse ? session.meter.bytes : 0,
          sentBytes: session.reverse ? session.meter.bytes : 0,
          receivedBytes: session.reverse ? 0 : session.meter.bytes,
          mbps: report.mbps, seconds: report.seconds,
          peakMbps: report.peakMbps, hostname: os.hostname(),
          points: snapshot.points, labels: snapshot.labels, udp
        },
        /* 服务端只测得到自己这一侧的 RTT；客户端测得的数值由它自己的报告给出。 */
        rtt: { client: null, server: rttWithClock(session.rtt, session.clock) },
        error: session.sentBytes || session.reverse ? '' : '未收到发送端汇总（对端可能在统计完成前断开），发送侧提交量未知'
      };
      this.lastReport.id = newSessionId();
      this.addHistory(this.lastReport);
      this.serverSessions.delete(session.id);
      this.serverPeers.delete(session.id);
      setTimeout(() => { try { session.control.end(); } catch { } }, 120);
      for (const socket of session.dataStreams.values()) { try { socket.destroy(); } catch { } }
      session.dataStreams.clear();
      this.emit('state', this.getState());
    };
    settle().catch(err => this.logger('finish session failed: ' + err.message));
  }

  reply(socket, object) {
    if (!socket || socket.destroyed) return;
    try { socket.write(JSON.stringify(Object.assign({ v: PROTOCOL_TAG }, object)) + '\n'); } catch { }
  }

  /* ------------------------------------------------------- 客户端（压测端） */

  async startClient(params) {
    if (this.job && !this.job.finished) throw new Error('已有测速任务在运行，请先停止');
    if (this.pendingClient) this.pendingClient.cancelled = true;
    this.clientGeneration += 1;
    const generation = this.clientGeneration;
    const pending = { cancelled: false };
    this.pendingClient = pending;
    let job = null;
    try {
      const input = params || {};
      const config = Object.assign({}, this.config, input);
      let host = normalizeHost(input.host === undefined ? config.host : input.host);
      const port = resolvePort(input.port === undefined ? config.port : input.port);
      const protocol = (input.protocol || config.protocol) === 'udp' ? 'udp' : 'tcp';
      const duration = clamp(input.duration === undefined ? config.duration : input.duration, LIMITS.duration[0], LIMITS.duration[1]);
      const parallel = clamp(input.parallel === undefined ? config.parallel : input.parallel, LIMITS.parallel[0], LIMITS.parallel[1]);
      const blockSize = protocol === 'udp'
        ? clamp(input.udpBlock === undefined ? config.udpBlock : input.udpBlock, LIMITS.udpBlock[0], LIMITS.udpBlock[1])
        : clamp(input.tcpBlock === undefined ? config.tcpBlock : input.tcpBlock, LIMITS.tcpBlock[0], LIMITS.tcpBlock[1]);
      const udpMode = normalizeUdpMode(input.udpMode === undefined ? config.udpMode : input.udpMode);
      const mode = protocol === 'udp'
        ? (udpMode === 'pps' ? 'full' : 'throttle')
        : ((input.mode === undefined ? config.mode : input.mode) === 'throttle' ? 'throttle' : 'full');
      const bitrate = clamp(input.bitrate === undefined ? config.bitrate : input.bitrate, LIMITS.bitrate[0], LIMITS.bitrate[1]);
      const targetPps = udpTargetPps(protocol, udpMode, input.udpPps === undefined ? config.udpPps : input.udpPps);
      const udpBurst = clamp(input.udpBurst === undefined ? config.udpBurst : input.udpBurst, LIMITS.udpBurst[0], LIMITS.udpBurst[1]);
      const udpWindow = clamp(input.udpWindow === undefined ? config.udpWindow : input.udpWindow, LIMITS.udpWindow[0], LIMITS.udpWindow[1]);
      const adaptive = (input.adaptive === undefined ? config.adaptive : input.adaptive) !== false;
      const omit = clamp(input.omit === undefined ? config.omit : input.omit, LIMITS.omit[0], LIMITS.omit[1]);
      const reverse = (input.reverse === undefined ? config.reverse : input.reverse) === true;
      if (reverse && protocol === 'udp') throw new Error('反向测速（-R）目前仅支持 TCP；UDP 请改用正向打流');
      if (!this.familyAllowed(host)) {
        throw new Error('当前协议栈设置只允许 ' + (this.getStack() === 'v4' ? 'IPv4' : 'IPv6') + '，无法连接 ' + host);
      }
      if (!net.isIP(host)) {
        host = await this.resolveClientHost(host);
        if (pending.cancelled || generation !== this.clientGeneration) throw new Error('测速启动已取消');
        if (!this.familyAllowed(host)) {
          throw new Error('当前协议栈设置只允许 ' + (this.getStack() === 'v4' ? 'IPv4' : 'IPv6') + '，无法连接 ' + host);
        }
      }
      if (pending.cancelled || generation !== this.clientGeneration) throw new Error('测速启动已取消');
      const paced = (protocol === 'udp' && udpMode === 'rate') || (protocol === 'tcp' && mode === 'throttle');

      /* 全零缓冲只分配一次：测试循环里反复 alloc 会触发 GC 停顿，曲线会出现假凹陷。
         所有并发流共享同一块内存也是安全的 —— 内容恒定且只读。 */
      const block = Buffer.alloc(blockSize);
      block.write(UDP_MAGIC, 0, 4, 'ascii');
      job = {
        id: newSessionId(),
        token: newToken(),
        host, port, protocol, duration, parallel, blockSize, mode, bitrate, paced,
        udpMode, targetPps, udpBurst, udpWindow, adaptive,
        udpAdaptive: {
          window: udpWindow, lastChangeMono: 0, changes: 0, lastReason: '',
          lastSendErrors: 0, lastExpectedPackets: 0, lastLostPackets: 0
        },
        udpStampWall: 0,
        udpLastTickPackets: 0,
        udpLastTickMono: 0,
        udpSubmittedPps: 0,
        omit, reverse,
        /* 本机出接口与 MTU 摘要：由上层用缓存快照算好后传入，引擎只透传与夹取。 */
        link: normalizeLinkHint(input.link),
        startedAt: Date.now(),
        startedMono: monoMs(),
        dataStartMono: 0,
        deadlineMono: 0,
        finishTimer: null,
        meter: new Meter(),
        /* iperf3 口径区间报告：每路流的累计字节 + 每个 500ms 窗口的增量行（含 SUM）。 */
        streamBytes: new Array(parallel).fill(0),
        intervals: [],
        /* 累计量与显示用 intervals 分离：长测裁剪尾部行时，测量段均值仍覆盖全程。 */
        measuredBytes: 0,
        measuredSeconds: 0,
        omittedBytes: 0,
        intervalStartMono: 0,
        lastIntervalBytes: 0,
        lastStreamBytes: new Array(parallel).fill(0),
        retransLast: null,
        retransTotal: 0,
        rtt: new RttMeter(),
        /* 对端与本机系统时钟的偏差估计，与 RTT 用同一条控制通道采样。 */
        clock: new ClockOffsetMeter(),
        pingSeq: 0,
        control: null,
        sockets: [],
        udpSockets: [],
        udpSentPackets: 0,
        udpSubmittedPackets: 0,
        udpSentBytes: 0,
        udpSubmittedBytes: 0,
        udpSendErrors: 0,
        udpMarkerTimeouts: 0,
        udpMarkerConfirmed: 0,
        udpDrainTimeouts: new Array(parallel).fill(0),
        udpPeers: new Map(),
        cancelled: false,
        finished: false,
        serverTick: null,
        report: null
      };
      this.job = job;
      this.pendingClient = null;
      try {
        /* 等到 ack 再建数据流：服务端的拒绝（会话满/ID 重复）必须变成“开始失败”，
           不能让界面先显示“测试中”，过几百毫秒再莫名其妙地结束。 */
        await this.openControlSession(job);
        /* 先打一个 ping：1 秒的短测也要有至少一个时延样本，不能等第一个 500ms tick。 */
        job.pingSeq += 1;
        this.reply(job.control, { t: 'ping', seq: job.pingSeq, ts: Date.now() });
        if (protocol === 'tcp') await this.runTcpClient(job, block);
        else await this.runUdpClient(job, block);
        /* 握手后立刻被断开（例如数据通道被拒）也要如实失败。 */
        if (job.cancelled && job.error) throw new Error(job.error);
      } catch (err) {
        await this.cleanupJob(job);
        if (this.job === job) this.job = null;
        if (generation === this.clientGeneration) this.emit('state', this.getState());
        throw err;
      }
      return { started: true, host, port, protocol, duration, parallel, blockSize, mode, bitrate, udpMode, targetPps, udpBurst, udpWindow, adaptive };
    } catch (err) {
      if (job && this.job === job && !job.finished) {
        await this.cleanupJob(job);
        this.job = null;
      }
      if (generation === this.clientGeneration) this.emit('state', this.getState());
      throw err;
    } finally {
      if (this.pendingClient === pending) this.pendingClient = null;
    }
  }

  /* 控制通道握手 = 连接 + start + 等 ack，整段可重试。
     服务端正在满负荷收流时，accept 与 ack 可能要几百毫秒才轮到；以前一次 6 秒超时
     就报“连接失败”，第二、第三台客户端最容易撞上这个场景。重试前先把这条控制连接
     关掉，服务端的 close 回调会顺带删掉那次半开会话，所以同一个会话 ID 可以重新握手。 */
  async openControlSession(job) {
    return this.attemptConnect(job, '控制通道握手失败', async attempt => {
      const socket = await this.connectControl(job, HANDSHAKE_ATTEMPT_MS);
      job.control = socket;
      this.wireControlClient(job);
      this.reply(socket, {
        t: 'start', id: job.id, protocol: job.protocol, duration: job.duration * 1000,
        parallel: job.parallel, blockSize: job.blockSize, token: job.token,
        hostname: os.hostname(), mode: job.mode, bitrate: job.bitrate,
        udpMode: job.udpMode, udpPps: job.targetPps, udpBurst: job.udpBurst,
        udpWindow: job.udpWindow, adaptive: job.adaptive,
        omit: job.omit, reverse: job.reverse
      });
      try {
        const server = await this.waitStartAck(job, HANDSHAKE_ATTEMPT_MS);
        if (attempt > 1) this.logger('control session ' + job.id + ' acked on attempt ' + attempt);
        return server;
      } catch (err) {
        job.control = null;
        job.server = null;
        job.startWait = null;
        /* 握手期没有数据泵，取消标记可以安全复位；不复位的话下一次重试会被
           “已取消”立刻挡掉，重试就形同虚设。 */
        job.cancelled = false;
        job.error = null;
        try { socket.destroy(); } catch { }
        throw err;
      }
    });
  }

  connectControl(job, timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : CONNECT_TIMEOUT;
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: job.host, port: job.port });
      let settled = false;
      const done = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const fail = err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch { }
        reject(new Error(this.describeConnectError(err, job)));
      };
      const timer = setTimeout(() => fail(new Error('连接超时')), limit);
      socket.setNoDelay(true);
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.removeListener('error', fail);
        socket.on('error', err => this.onClientControlError(job, err));
        done(socket);
      });
    });
  }

  describeConnectError(err, job) {
    const code = err && err.code ? String(err.code) : '';
    if (code === 'ECONNREFUSED') {
      const hint = job.port === DEFAULT_PORT
        ? '；若对端是 2.9.12 或更早版本，它的默认端口是 ' + LEGACY_DEFAULT_PORT + '，请把两端端口填成同值'
        : '';
      return '对端 ' + job.host + ':' + job.port + ' 拒绝连接：请确认另一台机器已点击“启动测速服务”' + hint;
    }
    if (code === 'ENOTFOUND') return '无法解析 ' + job.host + '，请改用 IP 地址';
    if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '无法到达 ' + job.host + '：请检查网线、VLAN 与防火墙';
    if (code === 'EACCES' || code === 'EPERM') return '系统拒绝连接：权限或防火墙策略限制';
    return '连接 ' + job.host + ':' + job.port + ' 失败：' + ((err && err.message) || code || '未知错误');
  }

  waitStartAck(job, timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : CONNECT_TIMEOUT;
    return new Promise((resolve, reject) => {
      if (job.server) { resolve(job.server); return; }
      if (job.cancelled) { reject(new Error(job.error || '服务端拒绝了测速会话')); return; }
      const timer = setTimeout(() => {
        job.startWait = null;
        reject(new Error('等待服务端确认会话超时：请确认对端是 NetDeck 测速服务'));
      }, limit);
      job.startWait = {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); }
      };
    });
  }

  onClientControlError(job, err) {
    if (!job || job.finished) return;
    job.error = this.describeConnectError(err, job);
  }

  wireControlClient(job) {
    job.control.on('close', () => {
      if (job.finished) return;
      /* 控制连接被掐断（防火墙、对端退出、服务端拒绝后关闭）：立即停下发并如实报告。 */
      if (!job.error) job.error = '与服务端的控制连接已断开（防火墙拦截或服务端进程退出）';
      job.cancelled = true;
      if (job.startWait) {
        const wait = job.startWait;
        job.startWait = null;
        wait.reject(new Error(job.error));
      }
    });
    let buffer = '';
    job.control.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message = null;
        try { message = JSON.parse(line); } catch { continue; }
        if (!message || message.v !== PROTOCOL_TAG) continue;
        if (message.t === 'error') {
          job.error = String(message.error || '对端返回错误');
          /* 服务端专门回了一条 error，说明它听懂了请求并明确拒绝（会话 ID 重复、会话已满、
             协议不符）。这种拒绝重试也是同一个结果，还会把“数秒内报错”拖成十几秒：立即失败，
             并把原因原样交给界面。连接级失败（被拒、超时、断开）才走 attemptConnect 的重试。 */
          job.cancelled = true;
          if (job.startWait) {
            const wait = job.startWait;
            job.startWait = null;
            const err = new Error(job.error);
            err.retryable = false;
            wait.reject(err);
          }
          continue;
        }
        if (message.t === 'ack') {
          job.server = message.server || null;
          if (job.startWait) {
            const wait = job.startWait;
            job.startWait = null;
            wait.resolve(job.server);
          }
          this.emit('state', this.getState());
          continue;
        }
        if (message.t === 'ping') {
          this.reply(job.control, { t: 'pong', seq: message.seq, ts: message.ts });
          continue;
        }
        if (message.t === 'pong') {
          job.rtt.add(Date.now() - Number(message.ts));
          continue;
        }
        if (message.t === 'tick') {
          /* 时钟差只在控制通道这一路采样：UDP 副本是同一拍的第二次投递，两处都记
             会让样本翻倍而中位数并不更准。 */
          if (job.clock && message.wall) job.clock.add(message.id, message.seconds, message.wall, job.rtt.last);
          job.serverTick = message;
          continue;
        }
        if (message.t === 'report') {
          job.report = message;
          if (job.reportWait) { const wait = job.reportWait; job.reportWait = null; wait.resolve(message); }
        }
      }
    });
  }

  /* 连接期重试：服务端正在满负荷收流时，事件循环可能几百毫秒才轮到 accept 与握手应答。
     以前一次 6 秒窗口内没答上就报“连接失败”，第二、第三台客户端最容易撞上这个场景。
     只对连接级错误重试（拒绝、超时、重置），协议不匹配这类确定性错误立刻失败。 */
  async attemptConnect(job, label, makeAttempt) {
    let lastErr = null;
    for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt += 1) {
      try {
        return await makeAttempt(attempt);
      } catch (err) {
        lastErr = err;
        if (err && err.retryable === false) throw err;
        if (attempt < CONNECT_ATTEMPTS) await sleep(CONNECT_RETRY_MS * attempt);
      }
    }
    throw new Error(label + '：' + ((lastErr && lastErr.message) || '未知错误'));
  }

  openTcpStreamOnce(job, index) {
    /* 大的可写高水位是管道化发送的前提：默认 16KB 时 write() 几乎每块都返回 false，
       发送循环就被 drain 事件切成“一块一等”，千兆链路只能跑到七成。 */
    const socket = net.connect({ host: job.host, port: job.port, highWaterMark: TCP_WRITE_HWM });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('数据连接建立超时')), CONNECT_TIMEOUT);
      const fail = err => { clearTimeout(timer); socket.removeListener('error', fail); reject(new Error(this.describeConnectError(err, job))); };
      socket.once('error', fail);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', fail);
        resolve();
      });
    }).then(() => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10000);
      return new Promise((resolve, reject) => {
        let settled = false;
        let buffer = '';
        const fail = reason => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.removeListener('data', onData);
          socket.removeListener('error', onError);
          socket.removeListener('close', onClose);
          try { socket.destroy(); } catch { }
          reject(reason);
        };
        const onData = chunk => {
          buffer += chunk.toString('utf8');
          const index2 = buffer.indexOf('\n');
          if (index2 < 0) return;
          let message = null;
          try { message = JSON.parse(buffer.slice(0, index2).trim()); } catch { fail(new Error('服务端应答格式不正确，对端可能不是 NetDeck 测速服务')); return; }
          if (!message || message.t !== 'ready') {
            const err = new Error((message && message.error) || '对端不是 NetDeck 测速服务（数据通道未就绪）');
            /* 对端明确说“会话不存在/来源不符/已满”：重试也只会是同一个结果，直接失败。 */
            err.retryable = false;
            fail(err);
            return;
          }
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.removeListener('data', onData);
          socket.removeListener('error', onError);
          socket.removeListener('close', onClose);
          resolve(message);
        };
        const onError = err => fail(new Error(this.describeConnectError(err, job)));
        /* 对端在 ready 之前断开必须报错：否则会一直等下去，界面停在“正在测试”。 */
        const onClose = () => fail(new Error('对端在数据通道建立前断开连接：请确认另一台机器的 NetDeck 测速服务仍在运行'));
        /* 服务端在收到数据头之前不回复也是可能的（半开连接），所以这里也要有超时。 */
        const timer = setTimeout(() => fail(new Error('等待服务端确认数据通道超时')), CONNECT_TIMEOUT);
        socket.once('error', onError);
        socket.once('close', onClose);
        socket.on('data', onData);
        socket.write(JSON.stringify({ v: PROTOCOL_TAG, t: 'data', id: job.id, stream: index }) + '\n');
      });
    }).then(ready => ({ socket, ready })).catch(err => {
      /* 任何一步失败都要把半开的 socket 关掉，否则重试会把文件描述符堆在服务端上。 */
      try { socket.destroy(); } catch { }
      throw err;
    });
  }

  /* 返回值固定为 { socket, ready }：runTcpClient 需要拿到套接字继续发送，
     早期版本只回 ready，重试包装器里再补一个 null socket 就会把连接丢掉。 */
  async openTcpStream(job, index) {
    return this.attemptConnect(job, '数据流 ' + (index + 1) + ' 建立失败',
      async attempt => {
        const stream = await this.openTcpStreamOnce(job, index);
        if (attempt > 1) this.logger('data stream ' + index + ' connected on attempt ' + attempt);
        return stream;
      });
  }

  async runTcpClient(job, block) {
    const opened = [];
    for (let i = 0; i < job.parallel; i += 1) {
      /* 逐条建连而不是同时 connect：并发 8 时也能定位是哪一条流被防火墙掐断。 */
      const stream = await this.openTcpStream(job, i);
      job.sockets.push(stream.socket);
      opened.push(stream);
    }
    /* 所有流建立后再统一起跑：后建连的流不能比第一条少跑一段，否则多流短测会偏低。 */
    job.dataStartMono = monoMs();
    job.deadlineMono = job.dataStartMono + job.duration * 1000;
    job.meter.resetClock(job.dataStartMono);
    this.beginIntervals(job);
    this.startClientTicker(job);
    this.scheduleAutoFinish(job);
    if (job.reverse) {
      /* -R 反向：数据由服务端泵出，客户端只负责接收计数（见 receiveTcpStream）。 */
      job.tcpDone = Promise.all(opened.map((stream, index) => this.receiveTcpStream(job, stream.socket, index)));
    } else {
      job.tcpDone = Promise.all(opened.map((stream, index) => this.pumpTcpStream(job, stream.socket, block, index)));
    }
  }

  /* 反向测速的客户端接收侧：与正向服务端一样只数.bytes，按流累加供区间表使用。 */
  receiveTcpStream(job, socket, index) {
    return new Promise(resolve => {
      socket.on('error', err => {
        if (!job.cancelled) {
          job.error = '数据流 ' + (index + 1) + ' 中断：' + ((err && err.message) || (err && err.code) || '未知错误');
          job.cancelled = true;
        }
        resolve();
      });
      const count = bytes => {
        if (job.finished) return;
        job.meter.add(bytes);
        job.streamBytes[index] += bytes;
      };
      socket.on('data', chunk => count(chunk.length));
      socket.on('close', () => resolve());
      socket.on('end', () => resolve());
    });
  }

  async pumpTcpStream(job, socket, block, index) {
    /* 某一条流中途报错：整次测试作废并说明是哪条流，否则“N 流合计”会变成假数据。 */
    socket.on('error', err => {
      if (job.cancelled) return;
      job.error = '数据流 ' + (index + 1) + ' 中断：' + ((err && err.message) || (err && err.code) || '未知错误');
      job.cancelled = true;
    });
    const size = block.length;
    /* 定额限速用绝对时间片：第 n 个 10ms 片的目标累计字节 = n × 每片字节数。
       目标是小数，直接和累计发送量比较，不再每片 floor 一次 —— 156.25 字节/片的零头
       会一直保留到后续片，1 Mbps 长测不会因为逐片取整而稳定少发 0.2%。
       被 drain 卡住时按最多 5 片一批追赶，欠账不会像旧逻辑那样被直接清零。 */
    const perStreamBps = job.paced ? (job.bitrate * 1e6) / 8 / job.parallel : 0;
    const bytesPerSlot = perStreamBps * PACING_INTERVAL_MS / 1000;
    const catchUpCap = Math.max(1, Math.ceil(bytesPerSlot * 5));
    /* 不限速时按时间预算让出事件循环：以前每写一块就自旋 4ms，64KB 块等于把单流
       上限钉在约 128 Mbps，千兆局域网永远测不满。连续写 8ms 再让一次，既不会饿死
       500ms 统计定时器，也不会人为压低满速。 */
    const YIELD_BUDGET_MS = 8;
    /* 满速 TCP 把写入攒成一批再 uncork：Windows 上一次 write 系统调用比 Linux 贵得多，
       逐块写等于每 256KB 打断一次内核；攒到 4MB 一次 writev 出去，相同字节量的系统
       调用少一个数量级。cork 只影响 flush 时机，不改变写入顺序和字节数。 */
    let corked = false;
    let batchBytes = 0;
    if (!job.paced) { socket.cork(); corked = true; }
    let lastYield = monoMs();
    let sent = 0;
    while (!job.cancelled && monoMs() < job.deadlineMono && !socket.destroyed) {
      let slice = size;
      if (job.paced) {
        const now = monoMs();
        const slot = Math.floor((now - job.dataStartMono) / PACING_INTERVAL_MS);
        const target = Math.floor(slot * bytesPerSlot);
        if (sent >= target) {
          const wait = job.dataStartMono + (slot + 1) * PACING_INTERVAL_MS - now;
          await sleep(wait > 0 ? wait : 1);
          continue;
        }
        /* 预算常小于一个块（1 Mbps 单流每片只有 1250 字节），必须切片写入。 */
        slice = Math.min(size, target - sent, catchUpCap);
      }
      /* streams.Writable.write 的第二、三参数是 encoding/callback，不会按 offset/length
         截取：想只发预算那一截必须传 subarray 视图（共享内存，不复制数据）。 */
      const wrote = socket.write(slice === size ? block : block.subarray(0, slice));
      job.meter.add(slice);
      job.streamBytes[index] += slice;
      sent += slice;
      batchBytes += slice;
      if (!wrote && socket.writableLength > TCP_PIPE_LIMIT) {
        /* 内部写队列真的堆到上限才等 drain：这说明对端/内核确实消化不动，
           继续堆只会吃内存。没到上限就接着写——管道化之后内核发送缓冲区不再空转，
           单流极限带宽才能从原来“一块一等 drain”的七成线速抬到接近线速。 */
        if (corked) { try { socket.uncork(); } catch { } corked = false; batchBytes = 0; }
        await new Promise(resolve => {
          const done = () => { socket.removeListener('drain', done); resolve(); };
          socket.once('drain', done);
          setTimeout(done, 2000);
        });
        if (!job.paced && !socket.destroyed) { socket.cork(); corked = true; }
      } else if (!job.paced && (monoMs() - lastYield >= YIELD_BUDGET_MS || batchBytes >= TCP_WRITE_HWM)) {
        /* 一批写完先 flush，再交回完整一轮事件循环（timers→poll→check），
           读对端回执和统计定时器都能跑到。 */
        if (corked) { try { socket.uncork(); } catch { } corked = false; }
        batchBytes = 0;
        await yieldLoop();
        lastYield = monoMs();
        if (!socket.destroyed) { socket.cork(); corked = true; }
      }
    }
    if (corked) { try { socket.uncork(); } catch { } }
    await new Promise(resolve => {
      if (socket.destroyed) { resolve(); return; }
      socket.end(() => resolve());
      setTimeout(() => { try { socket.destroy(); } catch { } resolve(); }, 1500);
    });
  }

  /* 到点立即收尾，而不是等下一个 500ms 统计节拍：定时器晚到 0.4 秒会让 3 秒测试的
     平均带宽被多算 13%，这正是“设定 1 Mbps、显示 0.87”的常见来源。 */
  scheduleAutoFinish(job) {
    if (job.finishTimer) clearTimeout(job.finishTimer);
    const wait = Math.max(0, job.deadlineMono - monoMs()) + 25;
    job.finishTimer = setTimeout(() => {
      job.finishTimer = null;
      this.finishClient(job).catch(err => this.logger('auto finish failed: ' + err.message));
    }, wait);
  }

  async runUdpClient(job, block) {
    /* UDP 按整报文节奏发包：数据报不能切片（切片就变成不同的包长，丢包统计口径会乱），
       所以借用 TCP 那套「绝对时间片 + 累计目标」——只是目标单位从字节换成整包个数：
       第 n 片应发出 floor(n × 每片包数) 个包，零头留在乘法里滚到后面的片，
       1 Mbps 这种“每片不到一个包”的速率依然精确贴线。
       以前这里给每个包算一个绝对时刻（间隔下限 0.05 ms），等于把单流钉死在 2 万包/秒：
       900 Mbps 的限速只能跑到 448 Mbps，极限压测也被同一根天花板压着。 */
    const ppsMode = job.udpMode === 'pps';
    const perStreamBps = (job.bitrate * 1e6) / job.parallel;
    const packetsPerSlot = ppsMode ? 0 : Math.max(0.0001, perStreamBps * PACING_INTERVAL_MS / 8000 / block.length);
    const slotMs = ppsMode ? 0 : (packetsPerSlot > job.udpBurst
      ? Math.max(1, Math.floor(PACING_INTERVAL_MS * job.udpBurst / packetsPerSlot))
      : PACING_INTERVAL_MS);
    const packetsPerPaceSlot = ppsMode ? 0 : packetsPerSlot * slotMs / PACING_INTERVAL_MS;
    /* 先建好每条流的完成回调，再启动发包循环：短测试可能在 Promise 登记前就发完，
       晚登记会让收尾永远等不到。 */
    job.udpStreamDone = new Map();
    const waiters = [];
    for (let i = 0; i < job.parallel; i += 1) {
      waiters.push(new Promise(resolve => job.udpStreamDone.set(i, resolve)));
    }
    const streams = [];
    for (let i = 0; i < job.parallel; i += 1) {
      const socket = dgram.createSocket(udpTypeFor(job.host));
      /* 发送缓冲开大：窗口式流水线会在一次事件循环里压进上百个数据报，
         默认 64 KB 的发送缓冲立刻溢出，send 回执开始报 ENOBUFS/丢包。 */
      try { socket.setSendBufferSize(UDP_SND_BUFFER, () => { }); } catch { }
      /* 每条流一份预分配的发送缓冲：内容只在发包循环里改动序号与时间戳，
         既不会每包重新分配（GC 停顿），也不会因为共享而把两条流的序号写串。 */
      const own = Buffer.alloc(block.length);
      own.write(UDP_MAGIC, 0, 4, 'ascii');
      own.writeUInt32BE(job.token, 4);
      own[8] = i & 0xff;
      await new Promise((resolve, reject) => {
        const fail = err => reject(new Error(this.describeConnectError(err, job)));
        socket.once('error', fail);
        /* udp6 套接字绑 0.0.0.0 会直接 EINVAL：通配地址必须与套接字协议族一致。 */
        const wildcard = udpTypeFor(job.host) === 'udp6' ? '::' : '0.0.0.0';
        socket.bind({ address: wildcard, port: 0 }, () => { socket.removeListener('error', fail); resolve(); });
      });
      socket.on('error', err => { if (!job.cancelled) job.error = this.describeConnectError(err, job); });
      socket.on('message', msg => this.handleUdpTick(job, msg));
      job.udpSockets.push(socket);
      job.udpPeers.set(i, { address: job.host, port: socket.address().port });
      streams.push({ socket, own });
    }
    job.dataStartMono = monoMs();
    job.deadlineMono = job.dataStartMono + job.duration * 1000;
    job.meter.resetClock(job.dataStartMono);
    this.beginIntervals(job);
    this.startClientTicker(job);
    this.scheduleAutoFinish(job);
    job.udpStampWall = Date.now();
    for (let i = 0; i < streams.length; i += 1) {
      this.pumpUdpStream(job, streams[i].socket, streams[i].own, i, packetsPerPaceSlot, slotMs)
        .catch(err => { if (!job.error) job.error = 'UDP 发送失败：' + err.message; });
    }
    job.udpDone = Promise.all(waiters);
  }

  handleUdpTick(job, msg) {
    if (!msg || msg.length < 2 || msg[0] !== 0x7b) return;
    let message = null;
    try { message = JSON.parse(msg.toString('utf8')); } catch { return; }
    if (!message || message.v !== PROTOCOL_TAG || message.t !== 'tick') return;
    /* 必须认会话号：本机同时压多个服务端、或多台机器共用同一源端口时，
       不带 id 校验就会把别人的节拍当成当前任务的对端统计。 */
    if (String(message.id || '') !== String(job.id || '')) return;
    job.serverTick = message;
  }

  async pumpUdpStream(job, socket, block, index, packetsPerSlot, slotMs) {
    /* 窗口式发送：dgram.send 把数据报交给 libuv 就返回，回执只是“已经出网卡”。
       以前每发一个包都 await 这个回执，包速率就被钉在“一次事件循环往返一个包”，
       1472 字节的包约 4.8 万/秒 ≈ 700 Mbps，这正是 UDP 极限压测上不去的原因。
       现在允许同时在途 UDP_SEND_WINDOW 个数据报：窗口没满就继续压队列，满了才等窗口
       回落到低水位。字节数按“已提交发送”即时计量，回执报错再回冲，误差窗口 ≤256 包。 */
    const size = block.length;
    const ppsMode = job.udpMode === 'pps';
    const burst = Math.max(1, job.udpBurst);
    let inflight = 0;
    let release = null;
    const kick = () => { const wait = release; if (wait) { release = null; wait(); } };
    const onSent = err => {
      inflight = Math.max(0, inflight - 1);
      if (err) {
        job.udpSendErrors += 1;
        job.meter.add(-size);
        job.streamBytes[index] -= size;
        if (!job.error) job.error = 'UDP 发送失败：' + err.message;
      } else {
        job.udpSentPackets += 1;
        job.udpSentBytes += size;
      }
      if (inflight <= Math.max(4, Math.floor(job.udpAdaptive.window / 4))) kick();
    };
    try {
      let seq = 0;
      /* 窗口内每个槽位独占一份缓冲，等对应回执后才允许序号回绕复用。
         这既避免每包分配，也杜绝共享 Buffer 在 libuv 排队期间被改写。 */
      const windowSize = Math.max(LIMITS.udpWindow[0], Math.min(UDP_SEND_WINDOW,
        Math.max(Number(job.udpWindow) || 0, job.udpAdaptive.window)));
      const sendBlocks = Array.from({ length: windowSize }, () => {
        const packet = Buffer.alloc(size);
        block.copy(packet, 0, 0, 14);
        return packet;
      });
      const paceSlotMs = slotMs > 0 ? slotMs : PACING_INTERVAL_MS;
      /* 补发上限：被内核或调度卡住时最多补 5 片的量，其余配额留给后续片，
         避免一次卡顿之后砸出几千个包的突发。 */
      const catchUpCap = Math.max(1, Math.ceil(packetsPerSlot * 5));
      const YIELD_BUDGET_MS = 8;
      let lastYield = monoMs();
      while (!job.cancelled) {
        const now = !ppsMode || seq % burst === 0 ? monoMs() : 0;
        if (now >= job.deadlineMono) break;
        if (!ppsMode) {
          /* 片号由当前时刻反推（绝对时间片），所以哪怕整片被睡过头，配额也不会被清零。 */
          const slot = Math.floor((now - job.dataStartMono) / paceSlotMs);
          const target = Math.min(Math.floor(slot * packetsPerSlot), seq + catchUpCap);
          if (seq >= target) {
            const wait = job.dataStartMono + (slot + 1) * paceSlotMs - now;
            await sleep(wait > 0 ? wait : 1);
            continue;
          }
        }
        if (inflight >= job.udpAdaptive.window) {
          await new Promise(resolve => {
            const done = () => {
              clearTimeout(timer);
              if (release === done) release = null;
              resolve();
            };
            /* 2 秒兜底：套接字被外部关闭时在途回执可能永远不来，发送循环不能被吊死。 */
            const timer = setTimeout(done, 2000);
            release = done;
          });
          continue;
        }
        const packet = sendBlocks[seq % windowSize];
        if (seq % STAMP_CHUNKS === 0) job.udpStampWall = Date.now();
        packet.writeDoubleBE(job.udpStampWall, 14);
        packet.writeUInt32BE(seq, 10);
        inflight += 1;
        job.meter.add(size);
        job.streamBytes[index] += size;
        job.udpSubmittedPackets += 1;
        job.udpSubmittedBytes += size;
        /* 套接字已被收尾关闭时 send 会同步抛错：登记好的等待者不能被吊住。 */
        try {
          socket.send(packet, 0, size, job.port, job.host, onSent);
        } catch (err) {
          onSent(err);
          if (!job.error) job.error = 'UDP 发送失败：' + ((err && err.message) || '套接字已关闭');
        }
        seq += 1;
        if (ppsMode ? seq % burst === 0 : monoMs() - lastYield >= YIELD_BUDGET_MS) {
          /* 窗口一直不满（内核吃得很顺）时也要定期交回事件循环：
             否则统计节拍、对端 tick 和其它流的发送队列都会被这一路饿死。 */
          await yieldLoop();
          lastYield = monoMs();
        }
      }
      /* 结束标记：flags=0x02，只发包头，服务端据此确定该流实际发出的包数。
         一个包都没发出去时不要发标记，否则服务端会把 expected 记成 1。 */
      if (seq > 0) {
        /* 标记必须排在所有正文之后：先给在途回执一个有界宽限期，超时后仍发 marker，
           由服务端按 marker/总提交量收口，不能为了等一个缺失回执吊死整个任务。 */
        const drainUntil = monoMs() + UDP_DRAIN_GRACE_MS;
        while (inflight > 0 && monoMs() < drainUntil) await sleep(10);
        if (inflight > 0) job.udpDrainTimeouts[index] += 1;
        block[9] = 0x02;
        block.writeUInt32BE(seq - 1, 10);
        await new Promise(resolve => {
          let settled = false;
          let timer = null;
          const done = err => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (err) {
              job.udpSendErrors += 1;
              if (err.code === 'ETIMEDOUT') job.udpMarkerTimeouts += 1;
              if (!job.error) job.error = 'UDP 结束标记发送回执超时或失败，服务端将按收尾宽限期与提交总量收口';
            } else {
              job.udpMarkerConfirmed += 1;
            }
            resolve();
          };
          timer = setTimeout(() => {
            const err = new Error('UDP 结束标记发送回执超时');
            err.code = 'ETIMEDOUT';
            done(err);
          }, UDP_MARKER_TIMEOUT_MS);
          try { socket.send(block, 0, UDP_HEADER, job.port, job.host, done); } catch (err) { done(err); }
        });
        block[9] = 0x00;
      }
    } finally {
      /* 正常结束、发送抛错、被取消都要唤醒收尾等待：否则 runFinish 会卡在 udpDone 上。 */
      kick();
      const done = job.udpStreamDone && job.udpStreamDone.get(index);
      if (done) done();
    }
  }

  startClientTicker(job) {
    if (this.jobTimer) clearInterval(this.jobTimer);
    this.jobTimer = setInterval(() => this.clientTick(job), TICK_MS);
  }

  /* ---- iperf3 口径区间报告 ----
     每个统计节拍生成一组行：每路流一行 + 一行 SUM，列含 Interval / Transfer / Bitrate，
     TCP 另带 Retr（系统重传计数增量），预热段（-O）标记 omitted。 */
  beginIntervals(job) {
    job.intervalStartMono = job.dataStartMono;
    job.lastIntervalBytes = 0;
    job.lastStreamBytes = new Array(job.parallel).fill(0);
    job.intervals = [];
    job.measuredBytes = 0;
    job.measuredSeconds = 0;
    job.omittedBytes = 0;
    job.intervalRowsDropped = 0;
    job.retransTotal = 0;
    job.retransLast = null;
    this.readRetrans().then(v => { if (!job.finished) job.retransLast = v; });
  }

  async readRetrans() {
    if (!this.getRetransSegs) return null;
    try {
      const value = await this.getRetransSegs();
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : null;
    } catch { return null; }
  }

  async recordInterval(job, endMono) {
    if (!job.dataStartMono || job.finished || job.recordingInterval) return;
    job.recordingInterval = true;
    try {
      await this.recordIntervalInner(job, endMono);
    } finally {
      job.recordingInterval = false;
    }
  }

  async recordIntervalInner(job, endMono) {
    if (!job.dataStartMono || job.finished) return;
    const startSec = (job.intervalStartMono - job.dataStartMono) / 1000;
    const endSec = (endMono - job.dataStartMono) / 1000;
    if (endSec <= startSec) return;
    const seconds = Math.max(0.001, endSec - startSec);
    const totalBytes = job.meter.bytes;
    const sumDelta = Math.max(0, totalBytes - job.lastIntervalBytes);
    const streamDelta = job.streamBytes.map((bytes, i) => Math.max(0, bytes - (job.lastStreamBytes[i] || 0)));
    const omitted = job.omit > 0 && endSec <= job.omit + 1e-6;
    const round = v => Number(v.toFixed(2));
    /* 重传计数取本窗口增量；取不到（无平台计数器）保持 null，界面显示 “-”。 */
    let retr = null;
    const now = await this.readRetrans();
    if (now != null && job.retransLast != null && now >= job.retransLast) {
      retr = now - job.retransLast;
      job.retransTotal += retr;
    }
    if (now != null) job.retransLast = now;
    const rows = [];
    for (let i = 0; i < job.parallel; i += 1) {
      rows.push({
        stream: i, start: round(startSec), end: round(endSec),
        bytes: streamDelta[i], mbps: round(mbpsOf(streamDelta[i], seconds)), omitted
      });
      job.lastStreamBytes[i] = job.streamBytes[i];
    }
    rows.push({
      stream: 'SUM', start: round(startSec), end: round(endSec),
      bytes: sumDelta, mbps: round(mbpsOf(sumDelta, seconds)), omitted,
      retr: job.protocol === 'tcp' ? retr : null
    });
    if (omitted) job.omittedBytes += sumDelta;
    else {
      job.measuredBytes += sumDelta;
      job.measuredSeconds += seconds;
    }
    job.intervals.push(...rows);
    /* 长测只保留最近一段区间行，避免 IPC 与内存随时长线性膨胀（曲线另有 MAX_POINTS）。
       测量均值使用上面的全程累计量，绝不从裁剪后的尾部行反推。 */
    const maxRows = (job.parallel + 1) * 120;
    if (job.intervals.length > maxRows) {
      const dropped = job.intervals.length - maxRows;
      job.intervals.splice(0, dropped);
      job.intervalRowsDropped += dropped;
    }
    job.lastIntervalBytes = totalBytes;
    job.intervalStartMono = endMono;
  }

  adaptUdpWindow(job) {
    if (job.protocol !== 'udp' || !job.adaptive || !job.serverTick || !job.serverTick.udp) return;
    const now = monoMs();
    const state = job.udpAdaptive;
    if (now - state.lastChangeMono < 1000 || now - job.dataStartMono < 1000) return;
    const udp = job.serverTick.udp;
    if (!(Number(udp.expectedPackets) > 0)) return;
    const expected = Number(udp.expectedPackets) || 0;
    const expectedDelta = expected - (Number(state.lastExpectedPackets) || 0);
    const lostDelta = (Number(udp.lostPackets) || 0) - (Number(state.lastLostPackets) || 0);
    state.lastExpectedPackets = expected;
    state.lastLostPackets = Number(udp.lostPackets) || 0;
    const sendErrors = job.udpSendErrors - state.lastSendErrors;
    state.lastSendErrors = job.udpSendErrors;
    /* 用本次 tick 的增量丢包判断，避免早期瞬时丢包永久阻止窗口恢复。 */
    const loss = expectedDelta > 0 && udp.lostPackets != null
      ? Math.max(0, lostDelta) / expectedDelta * 100
      : Number(udp.lossPct) || 0;
    let next = state.window;
    let reason = '';
    if (sendErrors > 0 || loss > 0.5) {
      next = Math.max(LIMITS.udpWindow[0], Math.floor(state.window / 2));
      reason = sendErrors > 0 ? 'send-error' : 'packet-loss';
    } else if (loss <= 0.05 && state.window < job.udpWindow) {
      next = Math.min(job.udpWindow, state.window + 32);
      reason = 'stable';
    }
    if (next === state.window) return;
    state.window = next;
    state.lastChangeMono = now;
    state.changes += 1;
    state.lastReason = reason;
  }

  clientTick(job) {
    if (job.finished) return;
    const mbps = job.meter.tick();
    const tickMono = monoMs();
    if (job.protocol === 'udp') {
      const elapsed = (tickMono - (job.udpLastTickMono || job.dataStartMono)) / 1000;
      const sent = job.udpSubmittedPackets - job.udpLastTickPackets;
      job.udpSubmittedPps = elapsed > 0 ? Number((sent / elapsed).toFixed(1)) : 0;
      job.udpLastTickPackets = job.udpSubmittedPackets;
      job.udpLastTickMono = tickMono;
      this.adaptUdpWindow(job);
    }
    this.recordInterval(job, tickMono).catch(() => { });
    const server = job.serverTick || null;
    const receivedPackets = server && server.udp ? Number(server.udp.uniqueReceived != null ? server.udp.uniqueReceived : server.udp.packets) || 0 : 0;
    const receivedPps = server && Number(server.seconds) > 0 ? receivedPackets / Number(server.seconds) : null;
    job.pingSeq += 1;
    this.reply(job.control, { t: 'ping', seq: job.pingSeq, ts: Date.now() });
    if (server) {
      /* 接收侧速率单独成线：与发送线并列才能看出是网卡瓶颈还是应用瓶颈。 */
      job.serverPoints = job.serverPoints || [];
      job.serverPoints.push(Number(safeNumber(server.mbps, 0)).toFixed(2) * 1);
      if (job.serverPoints.length > MAX_POINTS) job.serverPoints.shift();
    }
    const stats = {
      role: 'client', host: job.host, port: job.port, protocol: job.protocol,
      parallel: job.parallel, mbps: Number(mbps.toFixed(2)),
      mode: job.mode, bitrate: job.paced ? job.bitrate : null,
      targetMbps: job.paced ? job.bitrate : null,
      udpMode: job.protocol === 'udp' ? job.udpMode : null,
      targetPps: job.targetPps,
      submittedPps: job.protocol === 'udp' ? job.udpSubmittedPps : null,
      receivedPps: receivedPps == null ? null : Number(receivedPps.toFixed(1)),
      ppsAchievementPct: job.targetPps && receivedPps != null ? Number((receivedPps / job.targetPps * 100).toFixed(1)) : null,
      udpWindow: job.protocol === 'udp' ? job.udpAdaptive.window : null,
      udpBurst: job.protocol === 'udp' ? job.udpBurst : null,
      adaptive: job.protocol === 'udp' ? job.adaptive : null,
      adaptiveChanges: job.protocol === 'udp' ? job.udpAdaptive.changes : 0,
      duration: job.duration,
      elapsed: Number((((monoMs() - (job.dataStartMono || job.startedMono)) / 1000)).toFixed(1)),
      achievementPct: job.paced ? Number((mbps / job.bitrate * 100).toFixed(1)) : null,
      serverMbps: server ? Number(safeNumber(server.mbps, 0)) : 0,
      serverBytes: server ? Number(safeNumber(server.bytes, 0)) : 0,
      serverAchievementPct: server && server.achievementPct != null ? Number(server.achievementPct) : null,
      udp: server && server.udp ? server.udp : null,
      /* 本机测得的是 client→server→client；服务端回推的 rtt 是 server→client→server，
         两边口径都写清楚，报告里也各占一列。 */
      rtt: rttWithClock(job.rtt, job.clock),
      serverRtt: server && server.rtt && server.rtt.samples ? server.rtt : null,
      error: job.error || '',
      omit: job.omit, reverse: job.reverse,
      retransmits: job.protocol === 'tcp' && job.retransLast != null ? job.retransTotal : null,
      /* 只随 tick 带最近几组区间行，完整表在 done 报告里给。 */
      intervals: job.intervals.slice(-(job.parallel + 1) * 6),
      ...job.meter.snapshot()
    };
    if (job.serverPoints && job.serverPoints.length) stats.serverPoints = job.serverPoints.slice();
    this.emit('tick', stats);
    /* 到点或被判失败（控制连接断开/某条流中断）都立刻收尾，不让界面卡在“正在测试”。 */
    if (job.cancelled || (job.deadlineMono && monoMs() >= job.deadlineMono)) {
      this.finishClient(job).catch(err => this.logger('auto finish failed: ' + err.message));
    }
  }

  finishClient(job) {
    if (!job.finishPromise) job.finishPromise = this.runFinish(job);
    return job.finishPromise;
  }

  async runFinish(job) {
    if (job.finished) return this.lastReport;
    job.cancelled = true;
    if (job.finishTimer) { clearTimeout(job.finishTimer); job.finishTimer = null; }
    /* 在取消的这一刻冻结统计窗口：后面等 drain、等对端回执、关套接字都不是测试时间，
       不能算进分母。自然到点则用计划终点，避免定时器晚到 25ms 影响结果。 */
    const stoppedAt = monoMs();
    const endMono = job.deadlineMono ? Math.min(stoppedAt, job.deadlineMono) : stoppedAt;
    job.meter.close(endMono);
    /* 收尾再补一组区间行，把最后一个统计节拍之后到终点之间的字节也算进控制台表。 */
    await this.recordInterval(job, endMono).catch(() => { });
    if (job.tcpDone) await job.tcpDone.catch(() => { });
    if (job.udpDone) await job.udpDone.catch(() => { });
    const packets = job.protocol === 'udp' ? (job.udpSubmittedPackets || job.udpSentPackets || 0) : 0;
    const localSubmittedBytes = job.protocol === 'udp'
      ? (job.udpSubmittedBytes || job.meter.bytes)
      : job.meter.bytes;
    this.reply(job.control, {
      t: 'done', id: job.id, protocol: job.protocol,
      udpPackets: packets, udpBytes: localSubmittedBytes,
      udpSubmittedPackets: packets, udpSubmittedBytes: localSubmittedBytes,
      udpSentPackets: job.udpSentPackets || 0, udpSentBytes: job.udpSentBytes || 0,
      udpSendErrors: job.udpSendErrors || 0, udpMarkerTimeouts: job.udpMarkerTimeouts || 0
    });
    let report = job.report;
    /* 控制连接已经断了就不必再等 6 秒回执：直接按发送侧结果收尾。 */
    if (!report && job.control && !job.control.destroyed) report = await this.waitReport(job);
    await this.cleanupJob(job);
    this.job = null;
    if (this.jobTimer) { clearInterval(this.jobTimer); this.jobTimer = null; }
    const seconds = job.meter.seconds;
    const client = job.meter.snapshot();
    const targetMbps = pacedTargetMbps(job.protocol, job.mode, job.bitrate, job.udpMode);
    const achievementPct = targetMbps ? Number((client.avgMbps / targetMbps * 100).toFixed(1)) : null;
    const receivedPps = report && report.udp && Number(report.seconds) > 0
      ? Number(((Number(report.udp.uniqueReceived != null ? report.udp.uniqueReceived : report.udp.packets) || 0) / Number(report.seconds)).toFixed(1))
      : null;
    const submittedPps = job.protocol === 'udp' && seconds > 0
      ? Number((packets / seconds).toFixed(1))
      : null;
    /* iperf3 -O：预热区间不计入平均。累计量在记录时即更新，长测裁剪显示行不影响均值。 */
    const measuredBytes = job.measuredBytes || 0;
    const measuredSecs = job.measuredSeconds || 0;
    const measuredAvgMbps = measuredSecs > 0 ? Number((measuredBytes * 8 / measuredSecs / 1e6).toFixed(2)) : null;
    /* 反向时本机是接收端：接收率 = 本机收到 / 对端发出，方向与正向相反。 */
    const receiveRatioPct = report && client.bytes > 0
      ? Number(((job.reverse ? client.bytes / (Number(report.bytes) || 1) : (Number(report.bytes) || 0) / client.bytes) * 100).toFixed(1))
      : null;
    const peerSubmittedBytes = report ? (Number(report.submittedBytes) || 0) : 0;
    const peerSentBytes = report
      ? (Number(report.confirmedSentBytes != null ? report.confirmedSentBytes : report.submittedBytes) || 0)
      : 0;
    const peerReceivedBytes = report ? (Number(report.receivedBytes != null ? report.receivedBytes : report.bytes) || 0) : 0;
    const localSentBytes = job.protocol === 'udp' ? (job.udpSentBytes || 0) : client.bytes;
    const summary = {
      role: 'client',
      protocol: job.protocol,
      host: job.host,
      port: job.port,
      link: job.link || null,
      parallel: job.parallel,
      blockSize: job.blockSize,
      mode: job.mode,
      bitrate: targetMbps,
      targetMbps,
      udpMode: job.protocol === 'udp' ? job.udpMode : null,
      targetPps: job.targetPps,
      submittedPps,
      receivedPps,
      ppsAchievementPct: job.targetPps && receivedPps != null ? Number((receivedPps / job.targetPps * 100).toFixed(1)) : null,
      udpWindow: job.protocol === 'udp' ? job.udpAdaptive.window : null,
      udpBurst: job.protocol === 'udp' ? job.udpBurst : null,
      adaptive: job.protocol === 'udp' ? job.adaptive : null,
      udpAdaptive: job.protocol === 'udp' ? {
        initialWindow: job.udpWindow,
        finalWindow: job.udpAdaptive.window,
        changes: job.udpAdaptive.changes,
        lastReason: job.udpAdaptive.lastReason
      } : null,
      achievementPct,
      serverAchievementPct: report && targetMbps ? Number((Number(report.mbps) / targetMbps * 100).toFixed(1)) : null,
      receiveRatioPct,
      requestedDuration: job.duration,
      seconds: Number(seconds.toFixed(3)),
      startedAt: job.startedAt,
      finishedAt: Date.now(),
      /* iperf3 口径：逐区间控制台表、预热秒数、反向标记、TCP 重传计数与测量段平均。 */
      omit: job.omit,
      reverse: job.reverse,
      receiverStatsAvailable: job.reverse ? true : !!report,
      retransmits: job.protocol === 'tcp' && job.retransLast != null ? job.retransTotal : null,
      measuredAvgMbps,
      measuredBytes,
      measuredSeconds: Number(measuredSecs.toFixed(3)),
      omittedBytes: job.omittedBytes || 0,
      intervals: job.intervals,
      intervalsTruncated: (job.intervalRowsDropped || 0) > 0,
      submittedBytes: job.reverse ? peerSubmittedBytes : localSubmittedBytes,
      sentBytes: job.reverse ? peerSentBytes : localSentBytes,
      receivedBytes: job.reverse ? client.bytes : peerReceivedBytes,
      byteAccounting: {
        submitted: 'socket.write/send 提交量',
        sent: job.protocol === 'udp' ? 'UDP send 回执确认量' : 'TCP write 接受量',
        received: job.reverse ? '本机实际接收量' : '对端实际接收量'
      },
      udpSend: job.protocol === 'udp' ? {
        submittedPackets: packets,
        submittedBytes: localSubmittedBytes,
        sentPackets: job.udpSentPackets || 0,
        sentBytes: job.udpSentBytes || 0,
        sendErrors: job.udpSendErrors || 0,
        markerConfirmed: job.udpMarkerConfirmed || 0,
        markerTimeouts: job.udpMarkerTimeouts || 0,
        drainTimeouts: (job.udpDrainTimeouts || []).slice()
      } : null,
      client: {
        bytes: client.bytes,
        submittedBytes: job.reverse ? 0 : localSubmittedBytes,
        sentBytes: job.reverse ? 0 : localSentBytes,
        receivedBytes: job.reverse ? client.bytes : 0,
        mbps: client.mbps, avgMbps: client.avgMbps,
        peakMbps: client.peakMbps, points: client.points, labels: client.labels
      },
      server: report ? {
        bytes: Number(report.bytes) || 0,
        submittedBytes: job.reverse ? peerSubmittedBytes : 0,
        sentBytes: job.reverse ? peerSentBytes : 0,
        receivedBytes: job.reverse ? 0 : peerReceivedBytes,
        mbps: Number(report.mbps) || 0,
        avgMbps: Number(report.mbps) || 0,
        peakMbps: Number(report.peakMbps) || 0,
        seconds: Number(report.seconds) || 0,
        hostname: report.hostname || '',
        points: job.serverPoints || [],
        labels: client.labels,
        udp: report.udp || null,
        rtt: report.rtt || null
      } : null,
      rtt: {
        client: rttWithClock(job.rtt, job.clock),
        server: report && report.rtt ? report.rtt : null
      },
      error: job.error || (report ? '' : '未收到服务端统计回执（可能被防火墙中途断开），本次结果仅反映本机提交侧')
    };
    this.lastReport = summary;
    summary.id = summary.id || newSessionId();
    this.addHistory(summary);
    this.emit('done', summary);
    this.emit('state', this.getState());
    return summary;
  }

  waitReport(job) {
    return new Promise(resolve => {
      if (job.report) { resolve(job.report); return; }
      const timer = setTimeout(() => { job.reportWait = null; resolve(null); }, REPORT_TIMEOUT);
      job.reportWait = {
        resolve: value => { clearTimeout(timer); resolve(value); }
      };
    });
  }

  async stopClient() {
    const pending = this.pendingClient;
    if (pending) {
      pending.cancelled = true;
      this.pendingClient = null;
      this.clientGeneration += 1;
      this.emit('state', this.getState());
      return { stopped: true, cancelled: true, report: null };
    }
    const job = this.job;
    if (!job || job.finished) return { stopped: false };
    const report = await this.finishClient(job).catch(err => {
      this.logger('stop client failed: ' + err.message);
      return null;
    });
    return { stopped: true, cancelled: true, report };
  }

  async cleanupJob(job) {
    job.finished = true;
    if (job.finishTimer) { clearTimeout(job.finishTimer); job.finishTimer = null; }
    /* 启动阶段失败（例如服务端拒绝会话）也可能已经起了统计定时器：
       只清 job 不认定时器会让它每 500ms 空转一次直到进程退出。 */
    if (this.jobTimer) { clearInterval(this.jobTimer); this.jobTimer = null; }
    for (const socket of job.sockets) { try { socket.destroy(); } catch { } }
    for (const socket of job.udpSockets) {
      await new Promise(resolve => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        try { socket.once('close', done); socket.close(done); } catch { done(); }
        setTimeout(done, 800);
      });
    }
    if (job.control) { try { job.control.destroy(); } catch { } }
  }

  /* 供界面轮询/初始化使用的全量状态。 */
  getState() {
    const job = this.job && !this.job.finished ? this.job : null;
    const listening = this.serverSocket && this.serverSocket.address();
    /* 先算列表再组装状态：peerTotal 是 serverPeerRows 的副产品，
       放在它后面才能保证和 peers 是同一批数据（列表被截断时界面才知道截掉了多少）。 */
    const peers = this.serverPeerRows();
    return {
      config: this.getConfig(),
      server: {
        running: this.isServerRunning(),
        port: listening ? listening.port : this.config.port,
        bind: listening ? listening.address : this.config.bind,
        error: this.serverError,
        hostname: os.hostname(),
        totalBytes: this.serverMeter.bytes,
        /* 聚合速率与波形一起放进状态：界面首次绘制就能显示数值，不必等第一个 tick。 */
        mbps: Number(this.serverMeter.mbps.toFixed(2)),
        avgMbps: Number(this.serverMeter.avgMbps.toFixed(2)),
        peakMbps: Number(this.serverMeter.peakMbps.toFixed(2)),
        points: this.serverMeter.points.slice(-PEER_POINTS),
        labels: this.serverMeter.labels.slice(-PEER_POINTS),
        sessions: this.serverSessions.size,
        maxSessions: this.serverSessionLimit(),
        peers,
        /* 在线会话总数：peers 只带最活跃的前 PEER_LIST_LIMIT 路，界面据此说明是否截断。 */
        peerTotal: this.peerTotal
      },
      client: job ? (() => {
        const rawElapsed = (monoMs() - (job.dataStartMono || job.startedMono)) / 1000;
        const elapsed = Math.max(0, Math.min(job.duration, rawElapsed));
        const target = job.paced ? job.bitrate : null;
        const server = job.serverTick || null;
        return {
          running: true, host: job.host, port: job.port, protocol: job.protocol,
          parallel: job.parallel, blockSize: job.blockSize, mode: job.mode,
          bitrate: target, targetMbps: target,
          udpMode: job.protocol === 'udp' ? job.udpMode : null,
          targetPps: job.targetPps,
          submittedPps: job.protocol === 'udp' ? job.udpSubmittedPps : null,
          receivedPps: server && server.udp && Number(server.seconds) > 0
            ? Number(((Number(server.udp.uniqueReceived != null ? server.udp.uniqueReceived : server.udp.packets) || 0) / Number(server.seconds)).toFixed(1))
            : null,
          ppsAchievementPct: job.targetPps && server && server.udp && Number(server.seconds) > 0
            ? Number(((Number(server.udp.uniqueReceived != null ? server.udp.uniqueReceived : server.udp.packets) || 0) / Number(server.seconds) / job.targetPps * 100).toFixed(1))
            : null,
          udpWindow: job.protocol === 'udp' ? job.udpAdaptive.window : null,
          udpBurst: job.protocol === 'udp' ? job.udpBurst : null,
          adaptive: job.protocol === 'udp' ? job.adaptive : null,
          adaptiveChanges: job.protocol === 'udp' ? job.udpAdaptive.changes : 0,
          duration: job.duration, elapsed: Number(elapsed.toFixed(1)),
          remaining: Number(Math.max(0, job.duration - elapsed).toFixed(1)),
          progressPct: Number((elapsed / job.duration * 100).toFixed(1)),
          achievementPct: target ? Number((job.meter.mbps / target * 100).toFixed(1)) : null,
          bytes: job.meter.bytes, mbps: job.meter.mbps, avgMbps: job.meter.avgMbps, peakMbps: job.meter.peakMbps,
          points: job.meter.points.slice(), labels: job.meter.labels.slice(),
          serverMbps: server ? Number(safeNumber(server.mbps, 0)) : 0,
          serverAchievementPct: server && server.achievementPct != null ? Number(server.achievementPct) : null,
          serverPoints: job.serverPoints || [],
          udp: server && server.udp ? server.udp : null,
          rtt: rttWithClock(job.rtt, job.clock),
          error: job.error || ''
        };
      })() : { running: false },
      lastReport: this.lastReport,
      historyCount: this.history.length
    };
  }

  reportText(format, id) {
    const report = id ? this.getHistoryReport(id) : this.lastReport;
    if (!report) throw new Error(id ? '该历史结果已不存在' : '还没有可导出的测速结果');
    const stamp = new Date(report.finishedAt || Date.now());
    const when = stamp.toLocaleString('zh-CN', { hour12: false });
    if (format === 'json') return JSON.stringify(Object.assign({ tool: 'NetDeck 带宽测速', version: 1, when }, report), null, 2);
    const reverse = report.reverse === true;
    /* 报告对象固定保存 client/server 两端，但表格第一列必须始终是发送端。
       反向 TCP 的服务端才是压测端，不能把客户端写死成发送端。 */
    const send = reverse ? (report.server || {}) : (report.client || {});
    const recv = reverse ? (report.client || {}) : (report.server || {});
    const num = (v, unit) => (v == null ? '—' : Number(v).toFixed(2) + ' ' + unit);
    const avgOf = side => Number(side.avgMbps != null ? side.avgMbps : side.mbps) || 0;
    const localIsSender = report.role === 'server' ? reverse : !reverse;
    const lines = [];
    lines.push('# NetDeck 带宽测速报告');
    lines.push('');
    lines.push('- 测试时间：' + when);
    lines.push('- 本机角色：' + (report.role === 'server'
      ? '服务端（' + (localIsSender ? '发送端' : '接收端') + '），对端 ' + report.host + ' 连入本机端口 ' + report.port
      : '客户端（' + (localIsSender ? '发送端' : '接收端') + '），连接 ' + report.host + ':' + report.port));
    lines.push('- 数据方向：' + (reverse ? '服务端 → 客户端（反向测速）' : '客户端 → 服务端（正向测速）'));
    lines.push('- 协议：' + (report.protocol === 'udp' ? 'UDP' : 'TCP') + ' · 并发流 ' + report.parallel +
      (report.blockSize ? ' · 单次写入 ' + report.blockSize + ' 字节' : ''));
    /* 链路摘要由本机缓存的网卡与路由数据推算，导出里必须写清“推算”二字：
       Node 拿不到内核实际协商的 MSS，这里给的是 MTU 减去头部。 */
    if (report.link && report.link.mtu) {
      const link = report.link;
      const v6 = Number(link.family) === 6;
      const linkNote = { route: '按路由表最长前缀匹配', subnet: '按同网段本机地址', local: '按当前活动网卡', none: '未判定，按默认 MTU' }[link.source] || '未判定';
      lines.push('- 本机链路：出接口 ' + (link.iface || '—') + ' · MTU ' + link.mtu +
        ' · 推算 MSS ' + (link.mss == null ? '—' : link.mss) + ' 字节 · UDP 单包上限 ' +
        (link.udpPayloadMax == null ? '—' : link.udpPayloadMax) + ' 字节' +
        '（' + linkNote + '；MSS = MTU − ' + (v6 ? '60' : '40') + '，UDP 上限 = MTU − 28，实际协商值不对外暴露）');
    }
    /* 目标码率与界面同一口径：极限压测的 TCP 报告不能拿配置里的 bitrate 当目标。 */
    const target = pacedTargetMbps(report.protocol === 'udp' ? 'udp' : 'tcp', report.mode, report.targetMbps || report.bitrate, report.udpMode);
    const ppsMode = report.protocol === 'udp' && report.udpMode === 'pps';
    const targetPps = ppsMode ? Number(report.targetPps) || null : null;
    const submittedPackets = Number(report.submittedPackets != null
      ? report.submittedPackets
      : (send.submittedPackets != null ? send.submittedPackets : (report.udpSend && report.udpSend.submittedPackets))) || 0;
    const submittedPps = ppsMode && Number(report.seconds) > 0 ? submittedPackets / Number(report.seconds) : null;
    const receiverAvailable = report.receiverStatsAvailable != null
      ? report.receiverStatsAvailable === true
      : report.role === 'server' ? !reverse : (!reverse ? !!report.server : true);
    const receivedPackets = recv.udp ? Number(recv.udp.uniqueReceived != null ? recv.udp.uniqueReceived : recv.udp.packets) || 0 : 0;
    const receivedPps = ppsMode && receiverAvailable && recv.seconds > 0 ? receivedPackets / Number(recv.seconds) : null;
    const sendAvg = avgOf(send);
    const recvAvg = receiverAvailable ? avgOf(recv) : null;
    if (ppsMode) {
      lines.push('- 发送模式：UDP 目标 pps 开环极限压测；目标 ' + targetPps + ' pps 是比较基准，不是严格限速上限。');
      lines.push('- 发送参数：突发批量 ' + (report.udpBurst || '—') + ' 包 · 初始发送窗口 ' + (report.udpWindow || '—') +
        ' · 自适应窗口' + (report.adaptive === false ? '关闭' : '开启'));
      if (report.udpAdaptive) {
        lines.push('- 窗口调整：' + report.udpAdaptive.initialWindow + ' → ' + report.udpAdaptive.finalWindow +
          '（' + report.udpAdaptive.changes + ' 次' + (report.udpAdaptive.lastReason ? '，最近原因 ' + report.udpAdaptive.lastReason : '') + '）');
      }
    } else if (target) {
      lines.push('- 发送模式：定额限速 ' + target + ' Mbps（按并发流均分，10 ms 绝对时间片结算，小数余量累计）');
      if (report.role !== 'server') {
        lines.push('- 发送达成率：' + (sendAvg / target * 100).toFixed(1) + '%（发送端平均 ÷ 目标；±3% 内可视为“设定多少就发多少”）');
      }
    } else {
      lines.push('- 发送模式：极限压测（不限速）');
    }
    lines.push('- 计划时长 / 实际耗时：' + report.requestedDuration + ' s / ' + report.seconds + ' s（从首字节起算，到计划终点冻结）');
    lines.push('');
    lines.push('## 结论');
    lines.push('');
    if (target) {
      lines.push('- 目标 ' + target + ' Mbps：发送端平均 ' + num(sendAvg, 'Mbps') + '（达成 ' + (sendAvg / target * 100).toFixed(1) + '%），' +
        '接收端平均 ' + num(recvAvg, 'Mbps') + (recvAvg ? '（达成 ' + (recvAvg / target * 100).toFixed(1) + '%）' : '') + '。');
      const sendHit = sendAvg / target * 100;
      if (sendHit < 97) {
        lines.push('- 发送端未达到目标：优先检查本机 CPU、网卡队列和链路协商速率；链路跑不满时不会强行伪造目标值。');
      } else if (sendHit > 110) {
        lines.push('- 发送端明显高于目标（超速）：这次并没有真正按定额发包，通常是对端 NetDeck 版本过旧或实际以极限模式启动，请两端升级到同一版本后复测。');
      } else if (sendHit > 103) {
        lines.push('- 发送端略高于目标（103%~110%）：限速按 10 ms 时间片结算，片内允许小额突发，属正常范围；持续偏高再看是否有其他程序同时发包。');
      } else {
        lines.push('- 发送节奏与目标一致（±3% 内），符合“设定多少就发多少”的限速口径。');
      }
    } else {
      lines.push('- 极限压测：发送端平均 ' + num(sendAvg, 'Mbps') + '，接收端平均 ' + num(recvAvg, 'Mbps') + '。');
    }
    if (ppsMode) {
      lines.push('- pps 开环压测：提交 ' + (submittedPps == null ? '—' : submittedPps.toFixed(1)) + ' pps，接收端唯一实收 ' +
        (receivedPps == null ? '—' : receivedPps.toFixed(1)) + ' pps' +
        (targetPps && receivedPps != null ? '，目标达成 ' + (receivedPps / targetPps * 100).toFixed(1) + '%' : '') + '。');
      lines.push('- 目标 pps 仅用于横向比较；实际发送速率由 socket、窗口、CPU 与链路共同决定，超过 100% 不代表限速失效。');
    }
    if (recvAvg && sendAvg) {
      const ratio = recvAvg / sendAvg * 100;
      if (ratio < 95) {
        lines.push('- 接收端只有发送端提交/确认量的 ' + ratio.toFixed(1) + '%：可能存在丢包、链路拥塞或接收端处理瓶颈。');
      } else {
        lines.push('- 接收端实收为发送端提交/确认量的 ' + ratio.toFixed(1) + '%，两端基本一致。');
      }
    }
    if (recvAvg) {
      lines.push('- 容量结论：以接收端实收 ' + num(recvAvg, 'Mbps') + ' 为准；发送端 socket 提交量不代表对端实际吞吐。');
    } else {
      lines.push('- 容量结论：缺少接收端实收统计，不能仅凭发送端 socket 提交量判断链路容量。');
    }
    if (recv.udp) {
      const udp = recv.udp;
      lines.push('- UDP 唯一接收 ' + (udp.uniqueReceived != null ? udp.uniqueReceived : udp.packets) + ' / ' + udp.expectedPackets + ' 个正文报文，丢包 ' + udp.lossPct +
        '%，乱序 ' + (udp.reordered != null ? udp.reordered : udp.outOfOrder) + ' 个，重复 ' + (udp.duplicates || 0) + ' 个（重复不计入吞吐或丢包），抖动 ' + udp.jitterMs + ' ms。');
      if (udp.missingMarkerStreams && udp.missingMarkerStreams.length) {
        lines.push('- UDP 流 ' + udp.missingMarkerStreams.join(',') + ' 未收到结束 marker，已在收尾宽限期后按发送方提交总量收口。');
      }
    }
    lines.push('');
    lines.push('## 结果');
    lines.push('');
    lines.push('| 指标 | 发送端（' + (reverse ? '服务端' : '客户端') + '） | 接收端（' + (reverse ? '客户端' : '服务端') + '） |');
    lines.push('| --- | ---: | ---: |');
    if (target) lines.push('| 目标码率 | ' + target.toFixed(2) + ' Mbps | ' + target.toFixed(2) + ' Mbps |');
    lines.push('| 总传输数据量 | ' + ((send.bytes || 0) / 1048576).toFixed(2) + ' MB | ' +
      (receiverAvailable ? ((recv.bytes || 0) / 1048576).toFixed(2) + ' MB' : '—') + ' |');
    const sendSubmitted = send.submittedBytes != null ? send.submittedBytes : (send.bytes || 0);
    const sendConfirmed = send.sentBytes != null ? send.sentBytes : sendSubmitted;
    lines.push('| 应用层字节口径 | 提交 ' + sendSubmitted + ' B；回执确认 ' + sendConfirmed + ' B | 实收 ' +
      (receiverAvailable ? (recv.bytes || 0) + ' B' : '—') + ' |');
    lines.push('| 平均带宽 | ' + num(sendAvg, 'Mbps') + ' | ' + num(recvAvg, 'Mbps') + ' |');
    lines.push('| 峰值带宽 | ' + num(send.peakMbps, 'Mbps') + ' | ' + (receiverAvailable ? num(recv.peakMbps, 'Mbps') : '—') + ' |');
    if (target) {
      lines.push('| 目标达成率 | ' + (sendAvg / target * 100).toFixed(1) + '% | ' + (recvAvg ? (recvAvg / target * 100).toFixed(1) + '%' : '—') + ' |');
    }
    if (ppsMode) {
      lines.push('| 目标 pps | ' + (targetPps || '—') + ' pps | ' + (targetPps || '—') + ' pps |');
      lines.push('| 提交 / 接收 pps | ' + (submittedPps == null ? '—' : submittedPps.toFixed(1)) + ' pps | ' + (receivedPps == null ? '—' : receivedPps.toFixed(1)) + ' pps |');
      lines.push('| 接收 pps 目标达成率 | — | ' + (targetPps && receivedPps != null ? (receivedPps / targetPps * 100).toFixed(1) + '%' : '—') + ' |');
    }
    if (sendAvg && recvAvg) {
      lines.push('| 接收 / 发送 | — | ' + (recvAvg / sendAvg * 100).toFixed(1) + '% |');
    }
    lines.push('| 运行耗时 | ' + report.seconds + ' s | ' + (receiverAvailable && recv.seconds != null ? recv.seconds : '—') + ' s |');
    if (recv.udp) {
      lines.push('| 丢包 | — | ' + recv.udp.lostPackets + ' / ' + recv.udp.expectedPackets + ' 个报文（' + recv.udp.lossPct + '%） |');
      lines.push('| 乱序 / 重复报文 | — | ' + (recv.udp.reordered != null ? recv.udp.reordered : recv.udp.outOfOrder) + ' / ' + (recv.udp.duplicates || 0) + ' |');
      lines.push('| 抖动 | — | ' + recv.udp.jitterMs + ' ms |');
    }
    /* RTT 两列分别是发送端与接收端「自己测得」的往返时延（同一控制通道、方向相反）。 */
    const rtt = report.rtt || {};
    const sendRtt = reverse ? rtt.server : rtt.client;
    const recvRtt = reverse ? rtt.client : rtt.server;
    const rttCell = (meter, field) => {
      if (!meter || !meter.samples) return '—';
      if (field === 'range') return Number(meter.min).toFixed(2) + ' – ' + Number(meter.max).toFixed(2) + ' ms';
      return Number(meter[field]).toFixed(2) + ' ms';
    };
    if (sendRtt || recvRtt) {
      lines.push('| 平均时延 RTT | ' + rttCell(sendRtt, 'avg') + ' | ' + rttCell(recvRtt, 'avg') + ' |');
      lines.push('| 时延范围 | ' + rttCell(sendRtt, 'range') + ' | ' + rttCell(recvRtt, 'range') + ' |');
      lines.push('| P95 时延 | ' + rttCell(sendRtt, 'p95') + ' | ' + rttCell(recvRtt, 'p95') + ' |');
    }
    lines.push('');
    lines.push('（第一列为发送端统计，第二列为接收端统计；本机角色为' + (localIsSender ? '发送端' : '接收端') + '。）');
    if (sendRtt || recvRtt) {
      lines.push('');
      lines.push('> 时延按控制通道每 ' + TICK_MS + ' ms 一次的 ping/pong 测量，只含应用层往返（不含数据流排队）；' +
        '发送端列由发送端测得，接收端列由接收端测得。');
    }
    /* 两端时钟差：报告里两列 RTT 各自带着本机估出的偏差，取有样本的那一侧。 */
    const clock = (sendRtt && sendRtt.clockOffset && sendRtt.clockOffset.samples) ? sendRtt.clockOffset
      : (recvRtt && recvRtt.clockOffset && recvRtt.clockOffset.samples ? recvRtt.clockOffset : null);
    if (clock) {
      const sign = Number(clock.median) > 0 ? '+' : '';
      lines.push('');
      lines.push('> 两端系统时钟差约 ' + sign + Number(clock.median).toFixed(0) + ' ms（对端减本机，' + clock.samples +
        ' 个样本，观测跨度 ' + Number(clock.spread).toFixed(1) + ' ms）：这是两台机器各自时钟的差值，' +
        '不影响抖动与 RTT；抓包里 sentAt 与本机时间轴的平移量就是它。跨度大说明测试期间有对时跳变或控制通道排队。');
    }
    lines.push('');
    lines.push('## 速率采样（每 ' + TICK_MS + ' ms）');
    lines.push('');
    lines.push('| 时刻 | 发送 Mbps | 接收 Mbps |');
    lines.push('| ---: | ---: | ---: |');
    const points = send.points || [];
    const serverPoints = recv.points || [];
    const labels = send.labels || [];
    for (let i = 0; i < points.length; i += 1) {
      lines.push('| ' + (labels[i] || ((i + 1) * TICK_MS / 1000).toFixed(1) + 's') + ' | ' + Number(points[i]).toFixed(2) + ' | ' +
        (serverPoints[i] != null ? Number(serverPoints[i]).toFixed(2) : '—') + ' |');
    }
    if (report.error) { lines.push(''); lines.push('> ⚠️ ' + report.error); }
    /* UDP 单块加头部一旦顶到或超出本机 MTU，链路里任何更小的 MTU（VPN、虚交换、
       另一侧网卡）都会让它分片，而分片会让“丢一个片”变成“丢整个包”。 */
    if (report.link && report.link.mtu && report.protocol === 'udp' && Number(report.blockSize) > 0) {
      const cap = Number(report.link.udpPayloadMax) || (Number(report.link.mtu) - 28);
      if (Number(report.blockSize) > cap) {
        lines.push('');
        lines.push('> ⚠️ 单块 ' + report.blockSize + ' 字节 + 8 UDP + 20 IP = ' + (Number(report.blockSize) + 28) +
          ' 字节，已超出本机出接口 MTU ' + report.link.mtu + '：本报会被 IP 分片，任一分片丢失即整包丢失，丢包率会被放大。' +
          '把 UDP 块大小降到 ' + cap + ' 以下再测。');
      } else if (Number(report.blockSize) + 28 >= Number(report.link.mtu)) {
        lines.push('');
        lines.push('> 提示：单块 ' + report.blockSize + ' 字节加头部正好顶满本机 MTU ' + report.link.mtu +
          '，链路上只要有任何更小的 MTU（VPN、隧道、对端网卡）就会分片；跨非纯二层链路建议降到 ' + cap + ' 以下。');
      }
    }
    lines.push('');
    lines.push('> 说明：测速使用 NetDeck 私有协议（NDST1），不与 iperf3 的二进制协议互通，两端都必须是 NetDeck；');
    lines.push('> 默认端口 ' + DEFAULT_PORT + '（2.9.13 起；此前沿用 iperf3 的 ' + LEGACY_DEFAULT_PORT + '）。' +
      '用抓包工具按端口识别时，' + LEGACY_DEFAULT_PORT + ' 上的流量会被误标成 iPerf3 并报假丢包；');
    lines.push('> 限速与收尾等待按单调时钟结算，小数余量跨片累计，建连/握手时间不计入吞吐分母；');
    lines.push('> 字节口径：submitted 是 socket.write/send 提交量；sent 是 UDP 回执确认量（TCP 无逐写回执，记为 write 接受量）；received 是对端实际接收量；');
    lines.push('> 统计为应用层字节数 × 8 ÷ 时间，不含以太网/IP/TCP/UDP 头部开销；容量结论只采用 received，不用 submitted 代替对端吞吐；');
    lines.push('> 抖动按 RFC 3550 的相邻报文传输间隔差估算；两端时钟的固定偏差会在差分中抵消，' +
      '只有时钟频率长期漂移会带来少量误差。');
    return lines.join('\n');
  }

  async dispose() {
    if (this.pendingClient || (this.job && !this.job.finished)) {
      try { await this.stopClient(); } catch { }
    }
    await this.stopServer({ silent: true }).catch(() => { });
  }

  forceClose() {
    this.serverGeneration += 1;
    this.serverStartPromise = null;
    this.clientGeneration += 1;
    if (this.pendingClient) this.pendingClient.cancelled = true;
    this.pendingClient = null;
    const job = this.job;
    if (job) {
      job.cancelled = true;
      job.finished = true;
      for (const socket of job.sockets) { try { socket.destroy(); } catch { } }
      for (const socket of job.udpSockets) { try { socket.close(); } catch { } try { socket.unref(); } catch { } }
      if (job.control) { try { job.control.destroy(); } catch { } }
    }
    if (job && job.finishTimer) { clearTimeout(job.finishTimer); job.finishTimer = null; }
    if (this.jobTimer) { clearInterval(this.jobTimer); this.jobTimer = null; }
    if (this.serverTimer) { clearInterval(this.serverTimer); this.serverTimer = null; }
    for (const session of this.serverSessions.values()) {
      for (const socket of session.dataStreams.values()) { try { socket.destroy(); } catch { } }
      try { if (session.control) session.control.destroy(); } catch { }
    }
    this.serverSessions = new Map();
    this.serverPeers = new Map();
    this.serverUdpIndex = new Map();
    this.peerTotal = 0;
    this.focusPeer = '';
    if (this.stateEmitTimer) { clearTimeout(this.stateEmitTimer); this.stateEmitTimer = null; }
    for (const socket of this.serverControls) { try { socket.destroy(); } catch { } }
    this.serverControls.clear();
    if (this.serverSocket) { try { this.serverSocket.close(); } catch { } this.serverSocket = null; }
    if (this.serverUdp) { try { this.serverUdp.close(); } catch { } try { this.serverUdp.unref(); } catch { } this.serverUdp = null; }
  }
}

module.exports = {
  SpeedTest, DEFAULT_PORT, LEGACY_DEFAULT_PORT, TICK_MS, UDP_HEADER, mbpsOf,
  /* 抓包工具与回归测试要按同一份字节口径解析，不能再抄一遍常量。 */
  PROTOCOL_TAG, UDP_MAGIC, STAMP_CHUNKS
};
