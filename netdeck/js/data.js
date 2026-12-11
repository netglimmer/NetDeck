/* NetDeck — mock dataset + navigation schema */
(function () {
  /* 公开代码仓库地址：换仓库只改这一行，“关于”页的 GitHub 入口跟着走。
     留空表示仓库尚未公布，此时“关于”页不渲染该区块，避免出现指向不存在仓库的死链。
     “关于”页只做展示与跳转，不会因为这里有值就发起任何网络请求。 */
  window.NETDECK_GITHUB_REPO = window.NETDECK_GITHUB_REPO || 'https://github.com/netglimmer/NetDeck';

  const NAV = [
    { label: '开始', items: [
      { id: 'overview', label: '工作台', icon: 'dashboard', badge: 'live' },
      { id: 'intro', label: '产品介绍', icon: 'globe', demoOnly: true }
    ]},
    { label: '网络配置', items: [
      { id: 'ip-binding', label: 'IP 绑定', icon: 'ip' },
      { id: 'routes', label: '路由', icon: 'route' },
      { id: 'mac', label: 'MAC 信息', icon: 'mac' },
      { id: 'portmap', label: '端口映射', icon: 'map' }
    ]},
    { label: '监控与诊断', items: [
      { id: 'events', label: '事件中心', icon: 'dashboard', badge: 'events' },
      { id: 'sessions', label: '排障会话', icon: 'terminal' },
      { id: 'stats', label: '网络统计', icon: 'stats' },
      { id: 'traffic', label: '网卡流量', icon: 'traffic' },
      { id: 'ports', label: '端口信息', icon: 'ports' },
      { id: 'capture', label: '报文捕获', icon: 'capture', badge: 'capture' },
      { id: 'trace', label: '路径诊断', icon: 'route' },
      { id: 'snmp', label: 'SNMP 工具', icon: 'server' },
      { id: 'probe', label: '协议探测', icon: 'globe' }
    ]},
    { label: '工具箱', items: [
      { id: 'tools', label: '网络计算器', icon: 'sliders' },
      { id: 'send', label: '报文发送', icon: 'send' },
      { id: 'speedtest', label: '带宽测速', icon: 'gauge' },
      { id: 'terminal', label: '终端工具', icon: 'terminal', badge: 'sessions' }
    ]},
    { label: '服务', items: [
      { id: 'services', label: '调试服务', icon: 'server', badge: 'services' },
      { id: 'lanim', label: '局域网通讯', icon: 'message', badge: 'lanim' }
    ]}
  ];

  const PAGES = {
    overview:  { title: '网络工作台', eyebrow: 'Overview', desc: '实时掌握接口状态、吞吐、调试会话与最近网络活动。', group: '开始' },
    intro:     { title: '产品介绍', eyebrow: 'Product Overview', desc: 'NetDeck（网台）— 现代化网络工程与局域网协同套件。', group: '开始' },
    events:    { title: '事件中心', eyebrow: 'Event Center', desc: '聚合网络、服务与引擎异常，支持确认、静默和追溯。', group: '监控与诊断' },
    sessions:  { title: '排障会话', eyebrow: 'Troubleshooting Session', desc: '关联诊断结果与事件证据，生成脱敏排障报告。', group: '监控与诊断' },
    'ip-binding': { title: 'IP 绑定', eyebrow: 'Address Management', desc: '将静态 IP 地址绑定到指定网卡，支持单地址与多地址策略。', group: '网络配置' },
    routes:    { title: '路由', eyebrow: 'Routing Table', desc: '查看、添加和维护本机路由条目，显示与写入按当前协议栈裁剪。', group: '网络配置' },
    mac:       { title: 'MAC 信息', eyebrow: 'Neighbor Discovery', desc: '查询网卡 MAC、扫描 IPv4 网段主机，并维护 ARP / NDP 邻居表。', group: '网络配置' },
    portmap:   { title: '端口映射', eyebrow: 'Port Forwarding', desc: '把本机端口的流量转发到内网目标，支持 TCP 与 UDP 协议。', group: '网络配置' },
    stats:     { title: '网络统计', eyebrow: 'Network Counters', desc: '按协议查看收发报文、错误与丢包计数，监控链路健康度。', group: '监控与诊断' },
    traffic:   { title: '网卡流量', eyebrow: 'Interface Throughput', desc: '聚合与拆分查看每块网卡的实时上下行速率和历史趋势。', group: '监控与诊断' },
    ports:     { title: '端口信息', eyebrow: 'Ports & Sockets', desc: '列出本机监听端口与连接，或对远端主机执行端口扫描。', group: '监控与诊断' },
    capture:   { title: '报文捕获', eyebrow: 'Packet Capture', desc: '按接口和过滤表达式捕获流量，逐包查看协议树与十六进制内容。', group: '监控与诊断' },
    trace:     { title: '路径诊断', eyebrow: 'Path Diagnostics', desc: '按 TTL 逐跳探测目标路径，持续统计每跳时延、丢包与抖动。', group: '监控与诊断' },
    snmp:      { title: 'SNMP 工具', eyebrow: 'SNMP Tools', desc: '对网络设备执行 SNMP v1/v2c GET、GETNEXT、WALK 与常用 MIB 表格查询，并接收 Trap。', group: '监控与诊断' },
    probe:     { title: '协议探测', eyebrow: 'HTTP · TLS · DNS', desc: '检查 HTTP 状态、重定向与 TLS 证书，并向多个解析器对比 DNS 结果。', group: '监控与诊断' },
    terminal:  { title: '终端工具', eyebrow: 'Terminal Workspace', desc: '在统一工作区中管理 SSH、Telnet 与串口会话，快速下发命令。', group: '工具箱' },
    services:  { title: '调试服务', eyebrow: 'Service Console', desc: '一键启停 FTP、TFTP、HTTP、Syslog 等本机调试服务，并查看监听与握手状态。', group: '服务' },
    send:      { title: '报文发送', eyebrow: 'Packet Builder', desc: '构造 ARP、MAC、IP、ICMP、UDP、TCP 与 IGMP 报文并循环发送。', group: '工具箱' },
    speedtest: { title: '带宽测速', eyebrow: 'Throughput Test', desc: '用 NetDeck 私有协议在两机之间压测带宽：服务端可接纳多个客户端并发，客户端支持极限压测或定额限速发包。', group: '工具箱' },
    tools:     { title: '网络计算器', eyebrow: 'Network Calculators', desc: '离线计算子网掩码、通配符范围与十进制 IP 换算，结果可直接复制。', group: '工具箱' },
    lanim:     { title: '局域网通讯', eyebrow: 'LAN Messenger', desc: '自动发现与手动添加联系人，支持加密聊天记录、图片与代码片段，以及 P2P 文件与文件夹传输。', group: '服务' },
    settings:  { title: '设置', eyebrow: 'Preferences', desc: '外观、常规行为、快捷键与版本信息。', group: '系统' }
  };

  const ADAPTERS = [
    {
      id: 'eth0', short: '以太网', name: 'Intel(R) Ethernet Connection I219-V', type: '以太网',
      ip: '192.168.100.23', mask: '255.255.255.0', gateway: '192.168.100.1', dns: '192.168.100.1',
      mac: 'A4-BB-6D-6D-3E-56', ipv6: '2001:db8:100::23', dhcp: true, dhcpServer: '192.168.100.1',
      speed: '1.0 Gbps', mtu: 1500, state: 'up', rxRate: '8.42 MB/s', txRate: '1.24 MB/s',
      rxTotal: '18.6 GB', txTotal: '4.3 GB',
      rxBytes: 19971597926, txBytes: 4617089843, rxBps: 8829009, txBps: 1300234, rxMbps: 70.6, txMbps: 10.4,
      gateways: [{ gateway: '192.168.100.1', metric: 25 }],
      dnsServers: ['192.168.100.1', '2001:4860:4860::8888'],
      winsServers: [], winsAuto: false,
      ipv4: [{ ip: '192.168.100.23', mask: '255.255.255.0', prefixLength: 24, kind: '静态', primary: true }],
      ipv6List: [
        { ip: '2001:db8:100::23', mask: '/64', prefixLength: 64, kind: '静态', primary: true },
        { ip: 'fe80::1cbe:8f6f:1e8f:3a56', mask: '/64', prefixLength: 64, kind: '链路本地', scope: 'Link' }
      ],
      ipv6Primary: '2001:db8:100::23', ipv6Gateway: 'fe80::1',
      ipv6Gateways: [{ gateway: 'fe80::1', metric: 25 }], ipv6Dns: ['2001:4860:4860::8888'],
      ipv6DnsAuto: false
    },
    {
      id: 'eth1', short: '以太网 2', name: 'Realtek USB GbE Family Controller', type: '以太网',
      ip: '10.46.250.20', mask: '255.255.255.0', gateway: '10.46.250.1', dns: '10.46.250.1',
      mac: 'F8-E4-3B-05-B4-24', ipv6: 'fe80::a1b2:c3d4:e5f6:7480', dhcp: false, dhcpServer: '—',
      speed: '1.0 Gbps', mtu: 1500, state: 'up', rxRate: '24.6 KB/s', txRate: '4.1 KB/s',
      rxTotal: '764 MB', txTotal: '98 MB',
      rxBytes: 801112064, txBytes: 102760448, rxBps: 25190, txBps: 4198, rxMbps: 0.2, txMbps: 0.0
    },
    {
      id: 'wlan0', short: 'Wi-Fi', name: 'Intel(R) Wi-Fi 6 AX201 160MHz', type: '无线',
      ip: '—', mask: '—', gateway: '—', dns: '—',
      mac: '6C-6A-77-2B-9D-14', ipv6: '—', dhcp: true, dhcpServer: '—',
      speed: '—', mtu: 1500, state: 'down', rxRate: '0 B/s', txRate: '0 B/s',
      rxTotal: '0 B', txTotal: '0 B',
      rxBytes: 0, txBytes: 0, rxBps: 0, txBps: 0, rxMbps: 0, txMbps: 0
    },
    {
      id: 'lo', short: '回环', name: 'Software Loopback Interface 1', type: '回环',
      ip: '127.0.0.1', mask: '255.0.0.0', gateway: '—', dns: '—',
      mac: '—', ipv6: '::1', dhcp: false, dhcpServer: '—',
      speed: '—', mtu: 65535, state: 'up', rxRate: '12.8 KB/s', txRate: '12.8 KB/s',
      rxTotal: '2.1 GB', txTotal: '2.1 GB',
      rxBytes: 2254857830, txBytes: 2254857830, rxBps: 13107, txBps: 13107, rxMbps: 0.1, txMbps: 0.1
    }
  ];

  const BINDINGS = [
    { ip: '192.168.100.23', mask: '255.255.255.0', prefixLength: 24, family: 4, adapter: 'Intel(R) Ethernet Connection I219-V', kind: '静态', active: true, primary: true },
    { ip: '10.46.250.20', mask: '255.255.255.0', prefixLength: 24, family: 4, adapter: 'Realtek USB GbE Family Controller', kind: '静态', active: true },
    { ip: '192.168.56.1', mask: '255.255.255.0', prefixLength: 24, family: 4, adapter: 'VirtualBox Host-Only Network', kind: 'DHCP', active: false },
    { ip: '2001:db8:100::23', mask: '/64', prefixLength: 64, family: 6, adapter: 'Intel(R) Ethernet Connection I219-V', kind: '静态', active: true, primary: true },
    { ip: 'fe80::1cbe:8f6f:1e8f:3a56', mask: '/64', prefixLength: 64, family: 6, adapter: 'Intel(R) Ethernet Connection I219-V', kind: '链路本地', active: true }
  ];

  const ROUTES = [
    { id: 1, dest: '0.0.0.0', mask: '0.0.0.0', gateway: '192.168.100.1', iface: 'Intel I219-V', metric: 25, type: '默认', state: 'up' },
    { id: 2, dest: '10.46.250.0', mask: '255.255.255.0', gateway: '10.46.250.20', iface: 'Realtek USB GbE', metric: 281, type: '静态', state: 'up' },
    { id: 3, dest: '192.168.100.0', mask: '255.255.255.0', gateway: '在链路上', iface: 'Intel I219-V', metric: 25, type: '直连', state: 'up' },
    { id: 4, dest: '192.168.56.0', mask: '255.255.255.0', gateway: '在链路上', iface: 'VirtualBox Host-Only', metric: 281, type: '直连', state: 'up' },
    { id: 5, dest: '127.0.0.0', mask: '255.0.0.0', gateway: '在链路上', iface: 'Loopback', metric: 331, type: '直连', state: 'up' },
    { id: 6, dest: '224.0.0.0', mask: '240.0.0.0', gateway: '在链路上', iface: 'Intel I219-V', metric: 25, type: '组播', state: 'up' },
    { id: 7, dest: '255.255.255.255', mask: '255.255.255.255', gateway: '在链路上', iface: 'Intel I219-V', metric: 25, type: '广播', state: 'up' },
    { id: 8, dest: '::', mask: '0', prefixLength: 0, family: 6, gateway: 'fe80::1', iface: 'Intel I219-V', metric: 25, type: '默认', state: 'up' },
    { id: 9, dest: '2001:db8:100::', mask: '/64', prefixLength: 64, family: 6, gateway: '在链路上', iface: 'Intel I219-V', metric: 256, type: '直连', state: 'up' },
    { id: 10, dest: 'fe80::', mask: '/64', prefixLength: 64, family: 6, gateway: '在链路上', iface: 'Intel I219-V', metric: 256, type: '直连', state: 'up' }
  ];

  const MAC_RESULTS = [
    { ip: '192.168.100.1', mac: 'A4:BB:6D:6D:3E:56', host: 'WIN-DEVICE-01', group: 'WORKGROUP', user: '李工', status: 'up' },
    { ip: '192.168.100.23', mac: 'A4:BB:6D:6D:3E:56', host: 'NETDECK-WORKSTATION', group: 'WORKGROUP', user: 'admin', status: 'up' },
    { ip: '192.168.100.20', mac: '00:0E:0C:7E:E6:55', host: 'WIN-9J2L7A3K', group: 'WORKGROUP', user: '王工', status: 'up' },
    { ip: '192.168.100.41', mac: '3C:52:82:1B:44:0F', host: 'DESKTOP-QA01', group: 'WORKGROUP', user: '陈工', status: 'up' },
    { ip: '192.168.100.66', mac: 'F8:E4:3B:38:05:B4', host: 'LAB-ROUTER', group: 'LAB', user: '—', status: 'up' },
    { ip: '192.168.100.101', mac: '00:1C:42:24:B7:1A', host: '—', group: '—', user: '—', status: 'down' }
  ];

  const ARP_ENTRIES = [
    { ip: '192.168.100.1', mac: 'A4-BB-6D-6D-3E-56', type: '动态', iface: 'Intel I219-V', age: '12s' },
    { ip: '192.168.100.20', mac: '00-0E-0C-7E-E6-55', type: '动态', iface: 'Intel I219-V', age: '34s' },
    { ip: '192.168.100.41', mac: '3C-52-82-1B-44-0F', type: '动态', iface: 'Intel I219-V', age: '1m 08s' },
    { ip: '192.168.100.66', mac: 'F8-E4-3B-38-05-B4', type: '动态', iface: 'Intel I219-V', age: '2m 41s' },
    { ip: '10.46.250.1', mac: 'F8-E4-3B-05-B4-24', type: '静态', iface: 'Realtek USB GbE', age: '—' },
    { ip: 'fe80::a4bb:6dff:fe6d:3e56', mac: 'A4-BB-6D-6D-3E-56', family: 6, type: '动态', iface: 'Intel I219-V', age: '18s' },
    { ip: '2001:db8:100::1', mac: 'A4-BB-6D-6D-3E-56', family: 6, type: '动态', iface: 'Intel I219-V', age: '41s' }
  ];

  const LOCAL_PORTS = [
    { id: 1, proto: 'TCP', local: '0.0.0.0:135', remote: '*:*', state: 'LISTENING', pid: 1292, process: 'svchost.exe' },
    { id: 2, proto: 'TCP', local: '0.0.0.0:445', remote: '*:*', state: 'LISTENING', pid: 4, process: 'System' },
    { id: 3, proto: 'TCP', local: '192.168.100.23:139', remote: '*:*', state: 'LISTENING', pid: 4, process: 'System' },
    { id: 4, proto: 'TCP', local: '192.168.100.23:50022', remote: '10.46.250.20:443', state: 'ESTABLISHED', pid: 7216, process: 'chrome.exe' },
    { id: 5, proto: 'TCP', local: '0.0.0.0:8000', remote: '*:*', state: 'LISTENING', pid: 6044, process: 'NetDeck.exe' },
    { id: 6, proto: 'TCP', local: '192.168.100.23:22', remote: '192.168.100.41:51810', state: 'ESTABLISHED', pid: 3548, process: 'sshd.exe' },
    { id: 7, proto: 'UDP', local: '0.0.0.0:5353', remote: '*:*', state: '—', pid: 1988, process: 'svchost.exe' },
    { id: 8, proto: 'UDP', local: '0.0.0.0:1900', remote: '*:*', state: '—', pid: 1988, process: 'svchost.exe' },
    { id: 9, proto: 'UDP', local: '0.0.0.0:69', remote: '*:*', state: '—', pid: 6044, process: 'NetDeck.exe' },
    { id: 10, proto: 'TCP', local: '[::]:135', remote: '*:*', state: 'LISTENING', pid: 1292, process: 'svchost.exe' },
    { id: 11, proto: 'TCP', local: '[::]:8000', remote: '*:*', state: 'LISTENING', pid: 6044, process: 'NetDeck.exe' },
    { id: 12, proto: 'UDP', local: '[::]:5353', remote: '*:*', state: '—', pid: 1988, process: 'svchost.exe' }
  ];

  const REMOTE_SCAN = [
    { port: 21, proto: 'TCP', service: 'ftp', state: '开放', latency: '0.8 ms' },
    { port: 22, proto: 'TCP', service: 'ssh', state: '开放', latency: '0.4 ms' },
    { port: 80, proto: 'TCP', service: 'http', state: '开放', latency: '0.9 ms' },
    { port: 161, proto: 'UDP', service: 'snmp', state: '开放', latency: '2.1 ms' },
    { port: 443, proto: 'TCP', service: 'https', state: '开放', latency: '1.1 ms' },
    { port: 3306, proto: 'TCP', service: 'mysql', state: '关闭', latency: '—' }
  ];

  const MAPPINGS = [
    { id: 1, name: 'Web 调试代理', localIp: '192.168.100.23', localPort: 8000, targetIp: '10.46.250.20', targetPort: 8080, proto: 'TCP', enabled: true, hits: '12,408' },
    { id: 2, name: '内网 SSH 跳板', localIp: '192.168.100.23', localPort: 2222, targetIp: '192.168.100.50', targetPort: 22, proto: 'TCP', enabled: true, hits: '864' },
    { id: 3, name: 'TFTP 回环', localIp: '0.0.0.0', localPort: 69, targetIp: '127.0.0.1', targetPort: 6969, proto: 'UDP', enabled: false, hits: '0' }
  ];

  const CAPTURE_PACKETS = [
    { id: 1, time: '11:24:31.204812', src: '192.168.100.23', dst: '224.0.0.251', proto: 'MDNS', protoClass: 'udp', colorKey: 'dns', len: 74, info: 'Standard query 0x0000 PTR _ipp._tcp.local', srcPort: 5353, dstPort: 5353, ttl: 255 },
    { id: 2, time: '11:24:31.310664', src: '192.168.100.1', dst: '192.168.100.23', proto: 'ICMP', protoClass: 'icmp', colorKey: 'icmp', len: 98, info: 'Echo (ping) reply  id=0x0012, seq=1/256, ttl=64', srcPort: null, dstPort: null, ttl: 64 },
    { id: 3, time: '11:24:32.010441', src: '192.168.100.23', dst: '10.46.250.20', proto: 'TCP', protoClass: 'tcp', colorKey: '', len: 66, info: '50022 → 443 [ACK] Seq=1 Ack=1 Win=2052 Len=0', srcPort: 50022, dstPort: 443, ttl: 128 },
    { id: 4, time: '11:24:32.284119', src: '10.46.250.20', dst: '192.168.100.23', proto: 'TLSv1.3', protoClass: 'tcp', colorKey: 'tls', len: 1434, info: 'Application Data', srcPort: 443, dstPort: 50022, ttl: 61 },
    { id: 5, time: '11:24:33.415002', src: '192.168.100.1', dst: '192.168.100.255', proto: 'ARP', protoClass: 'arp', colorKey: 'arp', len: 42, info: 'Who has 192.168.100.255? Tell 192.168.100.1', srcPort: null, dstPort: null, ttl: null },
    { id: 6, time: '11:24:34.102810', src: '192.168.100.23', dst: '8.8.8.8', proto: 'DNS', protoClass: 'udp', colorKey: 'dns', len: 80, info: 'Standard query 0x5a21 A www.example.com', srcPort: 52344, dstPort: 53, ttl: 128 },
    { id: 7, time: '11:24:34.132501', src: '8.8.8.8', dst: '192.168.100.23', proto: 'DNS', protoClass: 'udp', colorKey: 'dns', len: 96, info: 'Standard query response 0x5a21 A 93.184.216.34', srcPort: 53, dstPort: 52344, ttl: 118 },
    { id: 8, time: '11:24:35.587044', src: '192.168.100.23', dst: '93.184.216.34', proto: 'TCP', protoClass: 'tcp', colorKey: 'synfin', len: 74, info: '52346 → 80 [SYN] Seq=0 Win=64240 Len=0 MSS=1460', srcPort: 52346, dstPort: 80, ttl: 128 },
    { id: 9, time: '11:24:35.612992', src: '93.184.216.34', dst: '192.168.100.23', proto: 'TCP', protoClass: 'tcp', colorKey: 'synfin', len: 74, info: '80 → 52346 [SYN, ACK] Seq=0 Ack=1 Win=65535 Len=0', srcPort: 80, dstPort: 52346, ttl: 118 },
    { id: 10, time: '11:24:35.613221', src: '192.168.100.23', dst: '93.184.216.34', proto: 'HTTP', protoClass: 'tcp', colorKey: 'http', len: 372, info: 'GET / HTTP/1.1', srcPort: 52346, dstPort: 80, ttl: 128 },
    { id: 11, time: '11:24:35.744188', src: '93.184.216.34', dst: '192.168.100.23', proto: 'TCP', protoClass: 'tcp', colorKey: '', len: 1434, info: '80 → 52346 [ACK] Seq=1 Ack=285 Win=65535 Len=1380', srcPort: 80, dstPort: 52346, ttl: 118 },
    { id: 12, time: '11:24:36.028501', src: '192.168.100.20', dst: '192.168.100.23', proto: 'SMB2', protoClass: 'tcp', colorKey: '', len: 254, info: 'Negotiate Protocol Response', srcPort: 445, dstPort: 50210, ttl: 128 },
    { id: 13, time: '11:24:37.811238', src: '192.168.100.23', dst: '239.255.255.250', proto: 'SSDP', protoClass: 'udp', colorKey: 'udp', len: 181, info: 'M-SEARCH * HTTP/1.1', srcPort: 52348, dstPort: 1900, ttl: 2 },
    { id: 14, time: '11:24:38.201844', src: 'fe80::a1b2:c3d4:e5f6:7480', dst: 'ff02::1:2', proto: 'ICMPv6', protoClass: 'icmp', colorKey: 'icmp', len: 86, info: 'Router solicitation', srcPort: null, dstPort: null, ttl: 255 },
    { id: 15, time: '11:24:39.842016', src: '192.168.100.23', dst: '192.168.100.1', proto: 'IGMP', protoClass: 'arp', colorKey: 'arp', len: 46, info: 'Membership Report group 239.255.255.250', srcPort: null, dstPort: null, ttl: 1 },
    { id: 16, time: '11:24:40.115509', src: '192.168.100.23', dst: '10.46.250.30', proto: 'ISAKMP', protoClass: 'udp', colorKey: 'udp', len: 296, info: 'Identity Protection (Main Mode)', srcPort: 500, dstPort: 500, ttl: 64 },
    { id: 17, time: '11:24:40.220417', src: '10.46.250.30', dst: '192.168.100.23', proto: 'ISAKMP', protoClass: 'udp', colorKey: 'udp', len: 188, info: 'Quick Mode', srcPort: 500, dstPort: 500, ttl: 64 },
    { id: 18, time: '11:24:41.004512', src: '192.168.100.23', dst: '10.46.250.1', proto: 'NTP', protoClass: 'udp', colorKey: 'udp', len: 90, info: 'NTPv4 client', srcPort: 123, dstPort: 123, ttl: 64 },
    { id: 19, time: '11:24:41.031885', src: '0.0.0.0', dst: '255.255.255.255', proto: 'DHCP', protoClass: 'udp', colorKey: 'dhcp', len: 342, info: 'DHCP Discover - Transaction ID 0x3f21a8c0', srcPort: 68, dstPort: 67, ttl: 128 },
    { id: 20, time: '11:24:42.118204', src: '192.168.100.23', dst: '142.250.71.14', proto: 'QUIC', protoClass: 'udp', colorKey: 'udp', len: 1292, info: 'Initial', srcPort: 54211, dstPort: 443, ttl: 128 }
  ];

  const TERMINAL_SESSIONS = [
    {
      id: 'ssh-core', type: 'SSH', name: '核心交换机 SSH', host: '192.168.1.10', port: 22, user: 'admin',
      status: 'connected', prompt: '<CORE-SW-01>', started: '已连接 18 分钟',
      lines: [
        { c: 't-dim', t: 'Connecting to 192.168.1.10:22 …' },
        { c: 't-green', t: 'Login authentication succeeded.' },
        { c: '', t: '' },
        { c: 't-cyan', t: 'HUAWEI S5735-L48T4X-A1' },
        { c: 't-dim', t: 'Copyright (C) 2000-2024 Huawei Technologies Co., Ltd.' },
        { c: '', t: '' },
        { c: 't-prompt', t: '<CORE-SW-01>display ip interface brief' },
        { c: 't-dim', t: 'Interface                    PHY   Protocol IP Address         Description' },
        { c: '', t: 'Vlanif1                  up    up       192.168.1.10/24' },
        { c: '', t: 'Vlanif10                 up    up       10.10.10.1/24' },
        { c: '', t: 'GE0/0/1                  up    up       unassigned         Uplink-Core' },
        { c: '', t: 'GE0/0/24                 down  down     unassigned         Access-PC' },
        { c: '', t: '' },
        { c: 't-prompt', t: '<CORE-SW-01>display version' },
        { c: '', t: 'Huawei Versatile Routing Platform Software' },
        { c: '', t: 'VRP (R) software, Version 5.170 (S5735 V200R019C10SPC800)' },
        { c: '', t: 'Uptime is 42 days, 6 hours, 12 minutes' },
        { c: '', t: '' },
        { c: 't-prompt', t: '<CORE-SW-01>' },
      ]
    },
    {
      id: 'telnet-agg', type: 'TELNET', name: '汇聚交换机', host: '192.168.1.110', port: 23, user: 'admin',
      status: 'connected', prompt: '<AGG-SW-02>', started: '已连接 6 分钟',
      lines: [
        { c: 't-dim', t: 'Telnet session established with 192.168.1.110.' },
        { c: '', t: '' },
        { c: 't-cyan', t: 'HUAWEI S5720-28X-SI-AC' },
        { c: 't-prompt', t: '<AGG-SW-02>display interface GigabitEthernet 0/0/1' },
        { c: '', t: 'GigabitEthernet0/0/1 current state : UP' },
        { c: '', t: 'Line protocol current state : UP' },
        { c: '', t: 'Last 300 seconds input rate 1.24 kbps' },
        { c: '', t: 'Last 300 seconds output rate 864 bps' },
        { c: '', t: '' },
        { c: 't-prompt', t: '<AGG-SW-02>' }
      ]
    },
    {
      id: 'com4', type: 'COM', name: '串口控制台', host: 'COM4', port: '115200', user: '—',
      status: 'connected', prompt: '<LAB-R1>', started: '已连接 2 分钟',
      lines: [
        { c: 't-dim', t: 'COM4 opened · 115200 8-N-1 · flow control none' },
        { c: '', t: '' },
        { c: 't-cyan', t: 'Router Lab R1 booting …' },
        { c: '', t: 'System Bootstrap, Version 15.2(4r)S, RELEASE SOFTWARE' },
        { c: '', t: 'cisco ISR4331/K9 platform with 4194304 Kbytes of memory.' },
        { c: '', t: '' },
        { c: 't-amber', t: 'Press RETURN to get started.' },
        { c: '', t: '' },
        { c: 't-prompt', t: 'LAB-R1>' }
      ]
    },
    {
      id: 'ftp-lab', type: 'FTP', name: '实验室 FTP', host: '10.0.0.10', port: 21, user: 'lab',
      status: 'idle', prompt: 'ftp>', started: '空闲 · 12 分钟',
      lines: [
        { c: 't-dim', t: 'FTP session to 10.0.0.10 closed by remote host.' },
        { c: '', t: '' },
        { c: 't-dim', t: 'Press “重新连接” to open a new session.' }
      ]
    }
  ];

  const QUICK_COMMANDS = [
    { label: 'display version', key: '1' },
    { label: 'display ip interface brief', key: '2' },
    { label: 'display interface brief', key: '3' },
    { label: 'display arp all', key: '4' },
    { label: 'save', key: '5' },
    { label: 'reset counters interface', key: '6' }
  ];

  const SERVICES = [
    { id: 'tcp', name: 'TCP 服务端', short: 'TCP·S', role: 'server', port: '9000', endpoint: '0.0.0.0:9000', listening: '9000', status: 'running', icon: 'terminal', tone: 'blue', desc: '监听端口，接收客户端连接并按配置回显数据。', auto: true, uptime: '02:14:06', conns: 6, sent: 0, rx: '1.8 MB', tx: '640 KB', config: { port: 9000, bind: '0.0.0.0', auto: true, echo: true, logPayload: true, encoding: 'UTF-8' } },
    { id: 'tcp-client', name: 'TCP 客户端', short: 'TCP·C', role: 'client', port: '自动', endpoint: '127.0.0.1:9000', listening: '自动', status: 'stopped', icon: 'terminal', tone: 'blue', desc: '主动连接远端 TCP 服务，可定时或手动发送报文。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 0, bind: '0.0.0.0', auto: false, target: '127.0.0.1', targetPort: 9000, connectOnStart: true, autoReconnect: true, timeout: 3000, sendInterval: 0, payload: 'NetDeck TCP client', payloadMode: 'TEXT', logPayload: true, appendNewline: false } },
    { id: 'udp', name: 'UDP 服务端', short: 'UDP·S', role: 'server', port: '9001', endpoint: '0.0.0.0:9001', listening: '9001', status: 'stopped', icon: 'waveform', tone: 'purple', desc: '监听 UDP 端口，记录收到的报文并按配置回显。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 9001, bind: '0.0.0.0', auto: false, echo: 'raw', logPayload: true, logHex: true, encoding: 'UTF-8' } },
    { id: 'udp-client', name: 'UDP 客户端', short: 'UDP·C', role: 'client', port: '自动', endpoint: '127.0.0.1:9001', listening: '自动', status: 'stopped', icon: 'waveform', tone: 'purple', desc: '向指定地址/端口发送 UDP 报文并记录回程数据。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 0, bind: '0.0.0.0', auto: false, target: '127.0.0.1', targetPort: 9001, broadcast: false, timeout: 3000, sendInterval: 0, payload: 'NetDeck UDP client', payloadMode: 'TEXT', logPayload: true, logHex: true, appendNewline: false } },
    { id: 'ping', name: 'Ping', short: 'PING', role: 'probe', port: '—', endpoint: '—', listening: '—', status: 'ready', icon: 'crosshair', tone: 'amber', desc: '使用 Windows IcmpSendEcho 的连通性探测。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '—', tx: '—', config: { port: 0, bind: '0.0.0.0', auto: false, size: 32, timeout: 1000, interval: 1000 } },
    { id: 'batchping', name: '批量 Ping', short: 'B·PING', role: 'probe', port: '—', endpoint: '—', listening: '—', status: 'ready', icon: 'crosshair', tone: 'green', desc: '按列表、IP 段或 CIDR 批量探测，逐台统计丢包与 RTT（PingInfoView 风格）。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '—', tx: '—', config: { port: 0, bind: '0.0.0.0', auto: false, targets: '', count: 4, size: 32, timeout: 1000, interval: 1000, workers: 16 } },
    { id: 'tcping', name: 'TCPing', short: 'TCPING', role: 'probe', port: '—', endpoint: '—', listening: '—', status: 'ready', icon: 'ports', tone: 'blue', desc: '对 IP / 域名的指定 TCP 端口做握手探测，统计连通率与握手时延（tcping 风格）。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '—', tx: '—', config: { port: 0, bind: '0.0.0.0', auto: false, target: '', targetPort: 80, count: 4, timeout: 1000, interval: 1000, source: '' } },
    { id: 'telnet', name: 'Telnet 服务', short: 'TELNET', role: 'server', port: '23', endpoint: '0.0.0.0:23', listening: '23', status: 'stopped', icon: 'code', tone: 'blue', desc: '轻量 Telnet 命令回显服务。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 23, bind: '0.0.0.0', auto: false, greeting: 'NetDeck Telnet Service ready.', maxClients: 16 } },
    { id: 'ftp', name: 'FTP 服务', short: 'FTP', role: 'server', port: '21', endpoint: '0.0.0.0:21', listening: '21', status: 'running', icon: 'folder', tone: 'accent', desc: '带账号权限控制的 FTP 服务（下载/上传/删除/重命名）。', auto: true, uptime: '02:14:02', conns: 2, sent: 0, rx: '86 MB', tx: '214 MB', config: { port: 21, bind: '0.0.0.0', auto: true, root: 'C:\\NetDeck\\ftp\\root', listing: true, anonymous: false, perUserDir: true, maxClients: 16, allowWrite: true, allowDelete: true, users: [{ id: 'ftp-netdeck', name: 'netdeck', password: '', masked: '••••••••', hasPassword: true, dir: '', rights: { get: true, put: true, del: true, rename: true } }] } },
    { id: 'tftp', name: 'TFTP 服务', short: 'TFTP', role: 'server', port: '69', endpoint: '0.0.0.0:69', listening: '69', status: 'stopped', icon: 'archive', tone: 'green', desc: '设备镜像与配置文件的快速传输。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 69, bind: '0.0.0.0', auto: false, root: 'C:\\NetDeck\\tftp\\root', readOnly: false, blockSize: 512 } },
    { id: 'web', name: 'WEB 服务', short: 'WEB', role: 'server', port: '80', endpoint: '0.0.0.0:80', listening: '80', status: 'stopped', icon: 'globe', tone: 'blue', desc: 'HTTP 文件共享：目录浏览、上传下载与账号权限。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', uploads: 0, deletes: 0, denied: 0, config: { port: 80, bind: '0.0.0.0', auto: false, root: 'C:\\NetDeck\\www', listing: true, title: 'NetDeck 文件共享', notice: '', thumbnails: true, allowGuest: true, guestRights: { get: true, put: false, del: false }, users: [{ id: 'share-demo', name: 'admin', password: '', hasPassword: true, masked: '\u2022\u2022\u2022\u2022\u2022\u2022\u2022', rights: { get: true, put: true, del: false } }], sessionMinutes: 30, filterMode: 'off', filterRules: '', dirDownload: 'all', deleteMode: 'trash', allowWrite: true, allowDelete: false, certFile: '', keyFile: '', tls: false } },
    { id: 'syslog', name: 'Syslog 服务', short: 'SYSLOG', role: 'server', port: '514', endpoint: '0.0.0.0:514', listening: '514', status: 'stopped', icon: 'file', tone: 'amber', desc: '接收并归档网络设备日志。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 514, bind: '0.0.0.0', auto: false, protocol: 'UDP', logFile: 'C:\\NetDeck\\logs\\syslog.log', split: true } },
    { id: 'smtp', name: 'SMTP 服务', short: 'SMTP', role: 'server', port: '25', endpoint: '0.0.0.0:25', listening: '25', status: 'stopped', icon: 'mail', tone: 'accent', desc: '本地 SMTP 收件箱，用于验证邮件告警链路。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 25, bind: '0.0.0.0', auto: false, domain: 'netdeck.local', account: 'alert@netdeck.local', maxSizeMb: 10 } },
    { id: 'smtp-client', name: 'SMTP 客户端', short: 'SMTP·C', role: 'client', port: '自动', endpoint: '127.0.0.1:25', listening: '自动', status: 'stopped', icon: 'mail', tone: 'green', desc: '向真实 SMTP 服务器投递测试邮件，验证告警邮件链路。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 0, bind: '0.0.0.0', auto: false, target: '127.0.0.1', targetPort: 25, timeout: 10000, sendInterval: 0, from: 'alert@netdeck.local', to: 'admin@netdeck.local', subject: 'NetDeck SMTP test', body: '这是一封来自 NetDeck 的测试邮件。', clientName: 'NetDeck', logPayload: true } },
    { id: 'dhcp', name: 'DHCP 服务', short: 'DHCP', role: 'server', port: '67', endpoint: '0.0.0.0:67', listening: '67', status: 'stopped', icon: 'server', tone: 'amber', desc: '为局域网设备自动分配 IPv4 地址与网络参数（RFC 2131）。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', serverId: '', leases: [], config: { port: 67, bind: '0.0.0.0', auto: false, poolStart: '', poolSize: 50, leaseMinutes: 1440, subnetMask: '255.255.255.0', router: '', dns: '', wins: '', ntp: '', sip: '', domain: '', bootFile: '', extraOptions: '', pingBeforeAssign: true, persistentLeases: true, doubleAnswerRelay: false } },
    { id: 'tftp-client', name: 'TFTP 客户端', short: 'TFTP·C', role: 'client', port: '自动', endpoint: '127.0.0.1:69', listening: '自动', status: 'stopped', icon: 'archive', tone: 'green', desc: '从真实 TFTP 服务器下载或上传设备镜像与配置。', auto: false, uptime: '—', conns: 0, sent: 0, rx: '0 B', tx: '0 B', config: { port: 0, bind: '0.0.0.0', auto: false, target: '127.0.0.1', targetPort: 69, direction: 'download', remoteFile: '', localFile: '', blockSize: 512, timeout: 3000, retries: 5 } }
  ];

  const SERVICE_LOGS = {
    tcp: [
      { time: '11:22:04', level: 'info', text: 'TCP server listening on 0.0.0.0:9000' },
      { time: '11:23:18', level: 'ok', text: 'Client 192.168.100.41:51812 connected' },
      { time: '11:23:18', level: 'info', text: 'RX 48 bytes · HEX 48 45 4C 4C 4F' },
      { time: '11:23:31', level: 'ok', text: 'TX 12 bytes · ACK' }
    ],
    ftp: [
      { time: '11:19:42', level: 'info', text: 'FTP server listening on 0.0.0.0:21' },
      { time: '11:21:06', level: 'ok', text: 'USER lab · 331 password required' },
      { time: '11:21:09', level: 'ok', text: 'PASS *** · 230 login successful' },
      { time: '11:22:54', level: 'info', text: 'RETR /fw/S5735-V200R019.bin · 86.4 MB' }
    ],
    ping: [
      { time: '11:20:00', level: 'ok', text: 'Reply from 192.168.1.1: bytes=32 time=1ms TTL=64' },
      { time: '11:20:01', level: 'ok', text: 'Reply from 192.168.1.1: bytes=32 time=2ms TTL=64' },
      { time: '11:20:02', level: 'ok', text: 'Reply from 192.168.1.1: bytes=32 time=1ms TTL=64' },
      { time: '11:20:03', level: 'ok', text: 'Reply from 192.168.1.1: bytes=32 time=1ms TTL=64' }
    ],
    udp: [
      { time: '11:24:02', level: 'info', text: 'UDP 已绑定 0.0.0.0:9001' }
    ],
    'tcp-client': [
      { time: '11:24:10', level: 'warn', text: '尚未连接 127.0.0.1:9000，点击“启动”后自动发起连接。' }
    ],
    'udp-client': [
      { time: '11:24:12', level: 'warn', text: '尚未发送，启动后可手动或定时发送报文。' }
    ],
    'smtp-client': [
      { time: '11:24:20', level: 'warn', text: '尚未投递，启动后可手动或定时发送测试邮件。' }
    ],
    dhcp: [
      { time: '11:26:02', level: 'info', text: 'DHCP 已监听 0.0.0.0:67 · 地址池 192.168.82.28 × 2' }
    ],
    'tftp-client': [
      { time: '11:26:10', level: 'warn', text: '尚未传输，启动后可下载或上传文件。' }
    ]
  };

  const SEND_TEMPLATES = [
    { id: 'arp', name: 'ARP', icon: 'mac', desc: '地址解析请求 / 应答' },
    { id: 'mac', name: 'MAC', icon: 'layers', desc: '二层以太网帧' },
    { id: 'ip', name: 'IP', icon: 'ip', desc: '自定义 IPv4 报文' },
    { id: 'icmp', name: 'ICMP', icon: 'crosshair', desc: '探测与差错报文' },
    { id: 'udp', name: 'UDP', icon: 'waveform', desc: '无连接数据报' },
    { id: 'tcp', name: 'TCP', icon: 'terminal', desc: '自定义 TCP 标志位' },
    { id: 'igmp', name: 'IGMP', icon: 'globe', desc: '组播成员报文' }
  ];

  /* 事件文本会整体转义后渲染，所以这里不能带 HTML 标签。 */
  const ACTIVITIES = [
    { icon: 'check', tone: 'ok', text: 'IP 绑定 192.168.100.23 已应用到 Intel I219-V', time: '2 分钟前' },
    { icon: 'play', tone: 'info', text: 'FTP 服务启动成功，监听端口 21', time: '14 分钟前' },
    { icon: 'capture', tone: 'info', text: '报文捕获已抓取 128 个报文，保存为 capture_1124.pcap', time: '26 分钟前' },
    { icon: 'terminal', tone: 'ok', text: 'SSH 会话 CORE-SW-01 已建立', time: '38 分钟前' },
    { icon: 'alert', tone: 'warn', text: '接口 Wi-Fi 无连接，已跳过网关探测', time: '1 小时前' }
  ];

  const PROTOCOL_STATS = [
    { name: 'IPv4', rx: 1842936, tx: 1208344, pct: 100, color: 'var(--accent)' },
    { name: 'IPv6', rx: 118402, tx: 96510, pct: 6, color: 'var(--green)' },
    { name: 'TCP', rx: 1298431, tx: 986332, pct: 70, color: 'var(--blue)' },
    { name: 'UDP', rx: 428176, tx: 118402, pct: 23, color: 'var(--purple)' },
    { name: 'ICMP', rx: 248, tx: 248, pct: 1, color: 'var(--amber)' }
  ];

  const COUNTERS = [
    { name: '接收报文', current: '1,842,936', delta: '+2,481', rate: '4.2 K/s' },
    { name: '发送报文', current: '1,208,344', delta: '+1,104', rate: '1.9 K/s' },
    { name: '接收字节', current: '18.62 GB', delta: '+36.4 MB', rate: '8.4 MB/s' },
    { name: '发送字节', current: '4.31 GB', delta: '+5.12 MB', rate: '1.2 MB/s' },
    { name: '报头错误', current: '0', delta: '0', rate: '0/s' },
    { name: '丢弃报文', current: '12', delta: '+1', rate: '0.2/s' },
    { name: 'UDP 接收错误', current: '0', delta: '0', rate: '0/s' },
    { name: 'TCP 重置', current: '3', delta: '0', rate: '0/s' },
    { name: '地址错误', current: '0', delta: '0', rate: '0/s' }
  ];

  const SEND_RECENT = [
    { time: '11:23:58', template: 'ARP', target: '192.168.100.1', count: 10, size: '42 B', status: 'ok' },
    { time: '11:21:34', template: 'ICMP', target: '8.8.8.8', count: 4, size: '98 B', status: 'ok' },
    { time: '11:18:12', template: 'UDP', target: '192.168.100.66:5000', count: 100, size: '512 B', status: 'ok' },
    { time: '11:06:45', template: 'TCP', target: '10.46.250.20:8080', count: 1, size: '74 B', status: 'warn' }
  ];

  /* 工作台“快捷操作”的可选任务清单。id 会写进设置持久化，
     nav / action / service 决定点击后的去向，三者只取其一。 */
  const QUICK_ACTIONS = [
    { id: 'capture', title: '开始捕获', sub: '抓取实时报文', icon: 'capture', action: 'start-capture' },
    { id: 'terminal', title: '新建终端', sub: 'SSH / Telnet / COM', icon: 'terminal', nav: 'terminal' },
    { id: 'services', title: '调试服务', sub: '服务端与客户端', icon: 'server', nav: 'services' },
    { id: 'ip-binding', title: '绑定 IP', sub: '应用到指定网卡', icon: 'ip', nav: 'ip-binding' },
    { id: 'ping', title: 'Ping 探测', sub: '连通性与往返时延', icon: 'crosshair', service: 'ping' },
    { id: 'tcping', title: 'TCPing 端口', sub: '指定端口握手探测', icon: 'ports', service: 'tcping' },
    { id: 'batchping', title: '批量 Ping', sub: '网段逐台统计丢包', icon: 'crosshair', service: 'batchping' },
    { id: 'send', title: '报文发送', sub: '构造二三层报文', icon: 'send', nav: 'send' },
    { id: 'ports', title: '端口信息', sub: '监听端口与远端扫描', icon: 'ports', nav: 'ports' },
    { id: 'mac', title: 'MAC 扫描', sub: '网段主机与邻居表', icon: 'mac', nav: 'mac' },
    { id: 'routes', title: '路由表', sub: '查看与添加静态路由', icon: 'route', nav: 'routes' },
    { id: 'portmap', title: '端口映射', sub: '本机端口转发到内网', icon: 'map', nav: 'portmap' },
    { id: 'trace', title: '路径诊断', sub: '逐跳时延与丢包', icon: 'route', nav: 'trace' },
    { id: 'snmp', title: 'SNMP 工具', sub: 'GET / WALK / Trap', icon: 'server', nav: 'snmp' },
    { id: 'probe', title: '协议探测', sub: 'HTTP / TLS / DNS', icon: 'globe', nav: 'probe' },
    { id: 'speedtest', title: '带宽测速', sub: '吞吐与时延基准', icon: 'gauge', nav: 'speedtest' },
    { id: 'capture-view', title: '捕获分析', sub: '逐包分层与导出', icon: 'capture', nav: 'capture' },
    { id: 'stats', title: '网络统计', sub: '协议计数与错误', icon: 'stats', nav: 'stats' },
    { id: 'traffic', title: '网卡流量', sub: '每网卡实时速率', icon: 'traffic', nav: 'traffic' },
    { id: 'tools', title: '网络计算器', sub: '子网 / 反掩码 / 进制', icon: 'sliders', nav: 'tools' },
    { id: 'lanim', title: '局域网通讯', sub: '消息与文件互传', icon: 'message', nav: 'lanim' }
  ];
  const QUICK_ACTION_DEFAULTS = ['capture', 'terminal', 'services', 'ip-binding'];
  const QUICK_ACTION_LIMIT = 12;

  window.IPOP_NAV = NAV;
  window.IPOP_PAGES = PAGES;
  window.MOCK = {
    ADAPTERS, BINDINGS, ROUTES, MAC_RESULTS, ARP_ENTRIES, LOCAL_PORTS, REMOTE_SCAN, MAPPINGS,
    CAPTURE_PACKETS, TERMINAL_SESSIONS, QUICK_COMMANDS, SERVICES, SERVICE_LOGS,
    SEND_TEMPLATES, ACTIVITIES, PROTOCOL_STATS, COUNTERS, SEND_RECENT,
    QUICK_ACTIONS, QUICK_ACTION_DEFAULTS, QUICK_ACTION_LIMIT
  };
})();
