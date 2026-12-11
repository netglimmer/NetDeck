# NetDeck - Windows system bridge.
# Reads use the same iphlpapi mechanisms as the original IPOP 4.1
# (DeleteIPAddress / CreateIpForwardEntry / DeleteIpForwardEntry / SendARP /
# IcmpSendEcho / GetIpStatistics...); address writes go through New-NetIPAddress
# so they persist across reboots.
# The process stays alive and answers one JSON request per stdin line, so the
# expensive Add-Type compilation happens only once per application session.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

# 网卡重启要交给一个一次性的子引擎进程做，子进程按同一条路径再次启动本脚本。
$script:EngineSelfPath = '' + $PSCommandPath

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class IpopNative
{
    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_IPSTATS
    {
        public uint Forwarding, DefaultTTL, InReceives, InHdrErrors, InAddrErrors,
            ForwDatagrams, InUnknownProtos, InDiscards, InDelivers, OutRequests,
            RoutingDiscards, OutDiscards, OutNoRoutes, ReasmTimeout, ReasmReqds,
            ReasmOks, ReasmFails, FragOks, FragFails, FragCreates, NumIf, NumAddr, NumRoutes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_TCPSTATS
    {
        public uint RtoAlgorithm, RtoMin, RtoMax, MaxConn, ActiveOpens, PassiveOpens,
            AttemptFails, EstabResets, CurrEstab, InSegs, OutSegs, RetransSegs,
            InErrs, OutRsts, NumConns;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_UDPSTATS
    {
        public uint InDatagrams, NoPorts, InErrors, OutDatagrams, NumAddrs;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIBICMPSTATS
    {
        public uint Msgs, Errors, DestUnreachs, TimeExcds, ParmProbs, SrcQuenchs,
            Redirects, Echos, EchoReps, Timestamps, TimestampReps, AddrMasks, AddrMaskReps;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIBICMPINFO
    {
        public MIBICMPSTATS InStats;
        public MIBICMPSTATS OutStats;
    }

    /* GetIcmpStatisticsEx reports per-message-type counters instead of the
       fixed ICMPv4 fields, so the 256-entry type table must be declared. */
    [StructLayout(LayoutKind.Sequential)]
    public struct MIBICMPSTATS_EX
    {
        public uint Msgs;
        public uint Errors;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)]
        public uint[] TypeCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_ICMP_EX
    {
        public MIBICMPSTATS_EX InStats;
        public MIBICMPSTATS_EX OutStats;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_IPFORWARDROW
    {
        public uint dwForwardDest;
        public uint dwForwardMask;
        public uint dwForwardPolicy;
        public uint dwForwardNextHop;
        public uint dwForwardIfIndex;
        public uint dwForwardType;
        public uint dwForwardProto;
        public uint dwForwardAge;
        public uint dwForwardNextHopAS;
        public uint dwForwardMetric1;
        public uint dwForwardMetric2;
        public uint dwForwardMetric3;
        public uint dwForwardMetric4;
    }

    /* MIB_IF_ROW2 is what GetIfTable2 fills in. Only the counter fields are
       read here, but the complete layout must be declared so the offsets of
       InOctets / OutOctets line up with the Windows SDK structure. */
    [StructLayout(LayoutKind.Sequential)]
    public struct MIB_IF_ROW2
    {
        public ulong InterfaceLuid;
        public uint InterfaceIndex;
        public Guid InterfaceGuid;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 257)] public ushort[] Alias;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 257)] public ushort[] Description;
        public uint PhysicalAddressLength;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] PhysicalAddress;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] PermanentPhysicalAddress;
        public uint Mtu;
        public uint Type;
        public uint TunnelType;
        public uint MediaType;
        public uint PhysicalMediumType;
        public uint AccessType;
        public uint DirectionType;
        public byte InterfaceAndOperStatusFlags;
        public uint OperStatus;
        public uint AdminStatus;
        public uint MediaConnectState;
        public Guid NetworkGuid;
        public uint ConnectionType;
        public ulong TransmitLinkSpeed;
        public ulong ReceiveLinkSpeed;
        public ulong InOctets;
        public ulong InUcastPkts;
        public ulong InNUcastPkts;
        public ulong InDiscards;
        public ulong InErrors;
        public ulong InUnknownProtos;
        public ulong InUcastOctets;
        public ulong InMulticastOctets;
        public ulong InBroadcastOctets;
        public ulong OutOctets;
        public ulong OutUcastPkts;
        public ulong OutNUcastPkts;
        public ulong OutDiscards;
        public ulong OutErrors;
        public ulong OutUcastOctets;
        public ulong OutMulticastOctets;
        public ulong OutBroadcastOctets;
        public ulong OutQLen;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IP_OPTION_INFORMATION
    {
        public byte Ttl;
        public byte Tos;
        public byte Flags;
        public byte OptionsSize;
        public IntPtr OptionsData;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ICMP_ECHO_REPLY
    {
        public uint Address;
        public uint Status;
        public uint RoundTripTime;
        public ushort DataSize;
        public ushort Reserved;
        public IntPtr Data;
        public IP_OPTION_INFORMATION Options;
    }

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint DeleteIPAddress(uint nteContext);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint CreateIpForwardEntry(ref MIB_IPFORWARDROW row);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint DeleteIpForwardEntry(ref MIB_IPFORWARDROW row);

    /* Used with a row pointer taken straight out of the GetIpForwardTable buffer, so no
       row size has to be assumed. */
    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint DeleteIpForwardEntry(IntPtr row);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint GetIpForwardTable(IntPtr table, ref int size, bool order);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern int SendARP(uint destIp, uint srcIp, byte[] macAddress, ref int length);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    static extern uint GetExtendedUdpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeLibrary(IntPtr module);

    /* 只检查文件存在会把“装了但缺依赖、实际加载失败”的 wpcap.dll 误报为可用
       （实测 0x8007007E = ERROR_MOD_NOT_FOUND）。按 DLL 所在目录解析依赖，
       真正试加载一次，返回值 0 表示可以装载。 */
    public static int ProbeDll(string path)
    {
        IntPtr handle = IntPtr.Zero;
        try
        {
            handle = LoadLibraryExW(path, IntPtr.Zero, 0x8);
            if (handle == IntPtr.Zero) { return Marshal.GetLastWin32Error(); }
            return 0;
        }
        catch { return -1; }
        finally { if (handle != IntPtr.Zero) { FreeLibrary(handle); } }
    }

    /* kernel32!GetTickCount64：自系统启动以来经过的毫秒数（不含睡眠/休眠时间）。
       必须用 P/Invoke 取：[Environment]::TickCount64 需要 .NET 4.6.1+，在
       Windows PowerShell 5.1（.NET Framework 默认 4.x 但补丁各异）上取属性会
       直接抛 NoSuchMember，原实现正是因此静默失败、开机时刻退化成估算。 */
    [DllImport("kernel32.dll", SetLastError = false)]
    static extern ulong GetTickCount64();

    public static ulong UptimeMs()
    {
        try { return GetTickCount64(); } catch { return 0UL; }
    }

    /* 工作集裁剪：实测一次完整 snapshot 会把常驻 PowerShell 的可用物理页从 121MB
       推到 279MB（空闲 90 秒后仍停在 176MB）——.NET 回收对象但不把页交还系统。
       SetProcessWorkingSetSize(h,-1,-1) 就是 EmptyWorkingSet 的实现，min/max 同为
       -1 表示“按当前可用内存重新推导配额”，等价于裁掉超出部分。
       必须 P/Invoke：.NET Framework 4.x 没有托管的裁剪入口（Process.WorkingSet64
       在 4.6.1 才有 setter，Windows PowerShell 5.1 的基线不保证有）。 */
    [DllImport("kernel32.dll", SetLastError = false)]
    static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr minimumWorkingSetSize, IntPtr maximumWorkingSetSize);

    public static bool TrimWorkingSet()
    {
        try
        {
            return SetProcessWorkingSetSize(GetCurrentProcess(), new IntPtr(-1), new IntPtr(-1));
        }
        catch { return false; }
    }

    [DllImport("iphlpapi.dll")]
    public static extern uint GetIpStatistics(out MIB_IPSTATS stats);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetTcpStatistics(out MIB_TCPSTATS stats);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetUdpStatistics(out MIB_UDPSTATS stats);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetIcmpStatistics(out MIBICMPINFO stats);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetIpStatisticsEx(out MIB_IPSTATS stats, int family);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetTcpStatisticsEx(out MIB_TCPSTATS stats, int family);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetUdpStatisticsEx(out MIB_UDPSTATS stats, int family);

    [DllImport("iphlpapi.dll")]
    public static extern uint GetIcmpStatisticsEx(ref MIB_ICMP_EX stats, int family);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    static extern uint GetIfTable2(out IntPtr table);

    [DllImport("iphlpapi.dll")]
    static extern void FreeMibTable(IntPtr table);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern IntPtr IcmpCreateFile();

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern bool IcmpCloseHandle(IntPtr handle);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    public static extern uint IcmpSendEcho(IntPtr handle, uint destination, byte[] requestData, ushort requestSize,
        IntPtr requestOptions, IntPtr replyBuffer, uint replySize, uint timeout);

    /* Win32 IPAddr values (IcmpSendEcho / SendARP / AddIPAddress / route rows)
       are stored in network byte order. On little-endian Windows the numeric
       value is therefore the reverse of the dotted address — the same value
       inet_addr returns and .NET exposes as IPAddress.Address. Passing a
       big-endian number here sends every probe to a byte-swapped target. */
    public static uint ParseIp(string value)
    {
        byte[] bytes = IPAddress.Parse(value).GetAddressBytes();
        return ((uint)bytes[0]) | ((uint)bytes[1] << 8) | ((uint)bytes[2] << 16) | ((uint)bytes[3] << 24);
    }

    public static string FormatIp(uint value)
    {
        return string.Format("{0}.{1}.{2}.{3}", value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255);
    }

    /* Host-order helpers are only for range arithmetic (start + i). They must
       never be handed to a Win32 API. */
    public static uint ParseIpHost(string value)
    {
        byte[] bytes = IPAddress.Parse(value).GetAddressBytes();
        return ((uint)bytes[0] << 24) | ((uint)bytes[1] << 16) | ((uint)bytes[2] << 8) | bytes[3];
    }

    public static string FormatIpHost(uint value)
    {
        return string.Format("{0}.{1}.{2}.{3}", (value >> 24) & 255, (value >> 16) & 255, (value >> 8) & 255, value & 255);
    }

    public static object[] GetCounters()
    {
        MIB_IPSTATS ip;
        MIB_TCPSTATS tcp;
        MIB_UDPSTATS udp;
        MIBICMPINFO icmp;
        if (GetIpStatistics(out ip) != 0) throw new Exception("GetIpStatistics failed");
        if (GetTcpStatistics(out tcp) != 0) throw new Exception("GetTcpStatistics failed");
        if (GetUdpStatistics(out udp) != 0) throw new Exception("GetUdpStatistics failed");
        bool hasIcmp = GetIcmpStatistics(out icmp) == 0;

        /* AF_INET6 = 23. IPv6 statistics are best-effort: a machine with the
           IPv6 stack disabled still yields useful IPv4 counters. */
        const int AF_INET6 = 23;
        MIB_IPSTATS ip6;
        MIB_TCPSTATS tcp6;
        MIB_UDPSTATS udp6;
        bool hasIp6 = GetIpStatisticsEx(out ip6, AF_INET6) == 0;
        bool hasTcp6 = GetTcpStatisticsEx(out tcp6, AF_INET6) == 0;
        bool hasUdp6 = GetUdpStatisticsEx(out udp6, AF_INET6) == 0;
        var icmp6 = new MIB_ICMP_EX {
            InStats = new MIBICMPSTATS_EX { TypeCount = new uint[256] },
            OutStats = new MIBICMPSTATS_EX { TypeCount = new uint[256] }
        };
        bool hasIcmp6 = false;
        try { hasIcmp6 = GetIcmpStatisticsEx(ref icmp6, AF_INET6) == 0; } catch { hasIcmp6 = false; }

        var result = new Dictionary<string, object>();
        result["ip"] = new Dictionary<string, object> {
            { "inReceives", ip.InReceives }, { "inHdrErrors", ip.InHdrErrors },
            { "inAddrErrors", ip.InAddrErrors }, { "inDelivers", ip.InDelivers },
            { "outRequests", ip.OutRequests }, { "outNoRoutes", ip.OutNoRoutes },
            { "inDiscards", ip.InDiscards }, { "outDiscards", ip.OutDiscards },
            { "fragCreates", ip.FragCreates }, { "numRoutes", ip.NumRoutes }
        };
        result["tcp"] = new Dictionary<string, object> {
            { "currEstab", tcp.CurrEstab }, { "activeOpens", tcp.ActiveOpens },
            { "passiveOpens", tcp.PassiveOpens }, { "inSegs", tcp.InSegs },
            { "outSegs", tcp.OutSegs }, { "retransSegs", tcp.RetransSegs },
            { "inErrs", tcp.InErrs }, { "outRsts", tcp.OutRsts }, { "numConns", tcp.NumConns }
        };
        result["udp"] = new Dictionary<string, object> {
            { "inDatagrams", udp.InDatagrams }, { "noPorts", udp.NoPorts },
            { "inErrors", udp.InErrors }, { "outDatagrams", udp.OutDatagrams },
            { "numAddrs", udp.NumAddrs }
        };
        result["icmp"] = new Dictionary<string, object> {
            { "inMsgs", hasIcmp ? icmp.InStats.Msgs : 0 },
            { "outMsgs", hasIcmp ? icmp.OutStats.Msgs : 0 },
            { "inEchos", hasIcmp ? icmp.InStats.Echos : 0 },
            { "outEchos", hasIcmp ? icmp.OutStats.Echos : 0 },
            { "inErrors", hasIcmp ? icmp.InStats.Errors : 0 }
        };
        result["ip6"] = new Dictionary<string, object> {
            { "inReceives", hasIp6 ? ip6.InReceives : 0 }, { "inHdrErrors", hasIp6 ? ip6.InHdrErrors : 0 },
            { "inAddrErrors", hasIp6 ? ip6.InAddrErrors : 0 }, { "inDelivers", hasIp6 ? ip6.InDelivers : 0 },
            { "outRequests", hasIp6 ? ip6.OutRequests : 0 }, { "outNoRoutes", hasIp6 ? ip6.OutNoRoutes : 0 },
            { "inDiscards", hasIp6 ? ip6.InDiscards : 0 }, { "outDiscards", hasIp6 ? ip6.OutDiscards : 0 },
            { "fragCreates", hasIp6 ? ip6.FragCreates : 0 }, { "numRoutes", hasIp6 ? ip6.NumRoutes : 0 }
        };
        result["tcp6"] = new Dictionary<string, object> {
            { "currEstab", hasTcp6 ? tcp6.CurrEstab : 0 }, { "activeOpens", hasTcp6 ? tcp6.ActiveOpens : 0 },
            { "passiveOpens", hasTcp6 ? tcp6.PassiveOpens : 0 }, { "inSegs", hasTcp6 ? tcp6.InSegs : 0 },
            { "outSegs", hasTcp6 ? tcp6.OutSegs : 0 }, { "retransSegs", hasTcp6 ? tcp6.RetransSegs : 0 },
            { "inErrs", hasTcp6 ? tcp6.InErrs : 0 }, { "outRsts", hasTcp6 ? tcp6.OutRsts : 0 },
            { "numConns", hasTcp6 ? tcp6.NumConns : 0 }
        };
        result["udp6"] = new Dictionary<string, object> {
            { "inDatagrams", hasUdp6 ? udp6.InDatagrams : 0 }, { "noPorts", hasUdp6 ? udp6.NoPorts : 0 },
            { "inErrors", hasUdp6 ? udp6.InErrors : 0 }, { "outDatagrams", hasUdp6 ? udp6.OutDatagrams : 0 },
            { "numAddrs", hasUdp6 ? udp6.NumAddrs : 0 }
        };
        result["icmp6"] = new Dictionary<string, object> {
            { "inMsgs", hasIcmp6 ? icmp6.InStats.Msgs : 0 },
            { "outMsgs", hasIcmp6 ? icmp6.OutStats.Msgs : 0 },
            { "inEchos", hasIcmp6 ? icmp6.InStats.TypeCount[128] : 0 },
            { "outEchos", hasIcmp6 ? icmp6.OutStats.TypeCount[128] : 0 },
            { "inEchoReplies", hasIcmp6 ? icmp6.InStats.TypeCount[129] : 0 },
            { "inErrors", hasIcmp6 ? icmp6.InStats.Errors : 0 }
        };
        return new object[] { result };
    }

    /* Per-interface byte counters straight from the IP Helper API. The
       NetAdapter cmdlets are built on CIM and can silently return nothing on
       machines with a broken WMI repository or a third-party NIC driver,
       which made every throughput figure read 0. GetIfTable2 asks the TCP/IP
       stack directly, the same source the original IPOP used. */
    public static object[] GetInterfaceCounters()
    {
        var rows = new List<object>();
        IntPtr table = IntPtr.Zero;
        try
        {
            uint rc = GetIfTable2(out table);
            if (rc != 0 || table == IntPtr.Zero) throw new Exception("GetIfTable2 failed: " + rc);
            int count = Marshal.ReadInt32(table);
            int rowSize = Marshal.SizeOf(typeof(MIB_IF_ROW2));
            if (rowSize <= 0) throw new Exception("MIB_IF_ROW2 layout unavailable");
            /* MIB_IF_TABLE2 stores ULONG NumEntries followed by row-aligned
               entries (8 bytes on both x86 and x64). */
            int offset = (Marshal.SizeOf(typeof(uint)) + 7) & ~7;
            for (int i = 0; i < count; i++)
            {
                IntPtr p = new IntPtr(table.ToInt64() + offset + (long)i * rowSize);
                MIB_IF_ROW2 row = (MIB_IF_ROW2)Marshal.PtrToStructure(p, typeof(MIB_IF_ROW2));
                var item = new Dictionary<string, object>();
                item["ifIndex"] = (int)row.InterfaceIndex;
                item["rxBytes"] = row.InOctets;
                item["txBytes"] = row.OutOctets;
                item["speed"] = row.ReceiveLinkSpeed;
                item["operStatus"] = (int)row.OperStatus;
                rows.Add(item);
            }
        }
        finally
        {
            if (table != IntPtr.Zero) FreeMibTable(table);
        }
        return rows.ToArray();
    }

    /* Fast socket table readers. Get-NetTCPConnection / Get-NetUDPEndpoint
       are CIM queries and made the first snapshot take seconds; the original
       IPOP reads these same tables through GetExtendedTcpTable. */
    static readonly Dictionary<uint, string> PortProcessNames = new Dictionary<uint, string>();

    static string ProcessName(uint pid)
    {
        if (pid == 0) return "—";
        if (pid == 4) return "System";
        lock (PortProcessNames)
        {
            string cached;
            if (PortProcessNames.TryGetValue(pid, out cached)) return cached;
        }
        string name = "—";
        IntPtr handle = OpenProcess(0x1000, false, pid);
        if (handle != IntPtr.Zero)
        {
            try
            {
                var buffer = new StringBuilder(1024);
                uint size = (uint)buffer.Capacity;
                if (QueryFullProcessImageName(handle, 0, buffer, ref size))
                {
                    string full = buffer.ToString(0, (int)size);
                    name = System.IO.Path.GetFileName(full);
                    if (string.IsNullOrEmpty(name)) name = full;
                }
            }
            finally { CloseHandle(handle); }
        }
        lock (PortProcessNames) { PortProcessNames[pid] = name; }
        return name;
    }

    static int DwordPort(uint value)
    {
        return (int)(((value & 0xFF) << 8) | ((value >> 8) & 0xFF));
    }

    /* MIB_TCP_STATE: 1=CLOSED, 2=LISTEN, 3=SYN_SENT, 4=SYN_RCVD, 5=ESTABLISHED,
       6=FIN_WAIT1, 7=FIN_WAIT2, 8=CLOSE_WAIT, 9=CLOSING, 10=LAST_ACK, 11=TIME_WAIT,
       12=DELETE_TCB. */
    static string TcpStateText(uint state)
    {
        switch (state)
        {
            case 1: return "CLOSED";
            case 2: return "LISTENING";
            case 3: return "SYN_SENT";
            case 4: return "SYN_RCVD";
            case 5: return "ESTABLISHED";
            case 6: return "FIN_WAIT1";
            case 7: return "FIN_WAIT2";
            case 8: return "CLOSE_WAIT";
            case 9: return "CLOSING";
            case 10: return "LAST_ACK";
            case 11: return "TIME_WAIT";
            case 12: return "DELETE_TCB";
            default: return "—";
        }
    }

    public static object[] GetPorts()
    {
        var rows = new List<Dictionary<string, object>>();
        AppendTcpPorts(rows);
        AppendUdpPorts(rows);
        AppendTcp6Ports(rows);
        AppendUdp6Ports(rows);
        rows.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b) {
            return ((int)a["sort"]).CompareTo((int)b["sort"]);
        });
        for (int i = 0; i < rows.Count; i++)
        {
            rows[i]["id"] = i + 1;
            rows[i].Remove("sort");
        }
        return new object[] { rows.ToArray() };
    }

    static void AppendTcpPorts(List<Dictionary<string, object>> rows)
    {
        int size = 0;
        uint rc = GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 5, 0);
        if (rc != 122) return;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            rc = GetExtendedTcpTable(buffer, ref size, false, 2, 5, 0);
            if (rc != 0) return;
            int count = Marshal.ReadInt32(buffer);
            for (int i = 0; i < count; i++)
            {
                IntPtr p = IntPtr.Add(buffer, 4 + i * 24);
                uint state = (uint)Marshal.ReadInt32(p, 0);
                uint localAddr = (uint)Marshal.ReadInt32(p, 4);
                uint localPort = (uint)Marshal.ReadInt32(p, 8);
                uint remoteAddr = (uint)Marshal.ReadInt32(p, 12);
                uint remotePort = (uint)Marshal.ReadInt32(p, 16);
                uint pid = (uint)Marshal.ReadInt32(p, 20);
                int lp = DwordPort(localPort);
                int rp = DwordPort(remotePort);
                var row = new Dictionary<string, object>();
                row["proto"] = "TCP";
                row["local"] = FormatIp(localAddr) + ":" + lp;
                row["remote"] = (remoteAddr == 0 || rp == 0) ? "*:*" : (FormatIp(remoteAddr) + ":" + rp);
                row["state"] = TcpStateText(state);
                row["pid"] = (int)pid;
                row["process"] = ProcessName(pid);
                row["sort"] = lp * 2;
                rows.Add(row);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static void AppendUdpPorts(List<Dictionary<string, object>> rows)
    {
        int size = 0;
        uint rc = GetExtendedUdpTable(IntPtr.Zero, ref size, false, 2, 1, 0);
        if (rc != 122) return;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            rc = GetExtendedUdpTable(buffer, ref size, false, 2, 1, 0);
            if (rc != 0) return;
            int count = Marshal.ReadInt32(buffer);
            for (int i = 0; i < count; i++)
            {
                IntPtr p = IntPtr.Add(buffer, 4 + i * 12);
                uint localAddr = (uint)Marshal.ReadInt32(p, 0);
                uint localPort = (uint)Marshal.ReadInt32(p, 4);
                uint pid = (uint)Marshal.ReadInt32(p, 8);
                int lp = DwordPort(localPort);
                var row = new Dictionary<string, object>();
                row["proto"] = "UDP";
                row["local"] = FormatIp(localAddr) + ":" + lp;
                row["remote"] = "*:*";
                row["state"] = "—";
                row["pid"] = (int)pid;
                row["process"] = ProcessName(pid);
                row["sort"] = lp * 2 + 1;
                rows.Add(row);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static void AppendUdp6Ports(List<Dictionary<string, object>> rows)
    {
        int size = 0;
        uint rc = GetExtendedUdpTable(IntPtr.Zero, ref size, false, 23, 1, 0);
        if (rc != 122) return;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            rc = GetExtendedUdpTable(buffer, ref size, false, 23, 1, 0);
            if (rc != 0) return;
            int count = Marshal.ReadInt32(buffer);
            for (int i = 0; i < count; i++)
            {
                IntPtr p = IntPtr.Add(buffer, 4 + i * 28);
                uint localPort = (uint)Marshal.ReadInt32(p, 20);
                uint pid = (uint)Marshal.ReadInt32(p, 24);
                int lp = DwordPort(localPort);
                var row = new Dictionary<string, object>();
                row["proto"] = "UDP";
                row["local"] = "[" + FormatIp6(p, 0) + "]:" + lp;
                row["remote"] = "*:*";
                row["state"] = "—";
                row["pid"] = (int)pid;
                row["process"] = ProcessName(pid);
                row["sort"] = lp * 2 + 1;
                rows.Add(row);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static string FormatIp6(IntPtr row, int offset)
    {
        byte[] bytes = new byte[16];
        Marshal.Copy(IntPtr.Add(row, offset), bytes, 0, 16);
        var address = new IPAddress(bytes);
        if (address.IsIPv4MappedToIPv6) return address.MapToIPv4().ToString();
        return address.ToString();
    }

    static void AppendTcp6Ports(List<Dictionary<string, object>> rows)
    {
        int size = 0;
        uint rc = GetExtendedTcpTable(IntPtr.Zero, ref size, false, 23, 5, 0);
        if (rc != 122) return;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            rc = GetExtendedTcpTable(buffer, ref size, false, 23, 5, 0);
            if (rc != 0) return;
            int count = Marshal.ReadInt32(buffer);
            for (int i = 0; i < count; i++)
            {
                IntPtr p = IntPtr.Add(buffer, 4 + i * 56);
                uint localPort = (uint)Marshal.ReadInt32(p, 20);
                uint remotePort = (uint)Marshal.ReadInt32(p, 44);
                uint state = (uint)Marshal.ReadInt32(p, 48);
                uint pid = (uint)Marshal.ReadInt32(p, 52);
                int lp = DwordPort(localPort);
                int rp = DwordPort(remotePort);
                bool remoteAny = true;
                for (int b = 0; b < 16; b++) { if (Marshal.ReadByte(p, 24 + b) != 0) { remoteAny = false; break; } }
                var row = new Dictionary<string, object>();
                row["proto"] = "TCP";
                row["local"] = "[" + FormatIp6(p, 0) + "]:" + lp;
                row["remote"] = (remoteAny || rp == 0) ? "*:*" : ("[" + FormatIp6(p, 24) + "]:" + rp);
                row["state"] = TcpStateText(state);
                row["pid"] = (int)pid;
                row["process"] = ProcessName(pid);
                row["sort"] = lp * 2;
                rows.Add(row);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static string ScanAddress(string address)
    {
        return ScanAddress(address, "");
    }

    /* srcIp is the address of the selected adapter in network byte order.
       Passing 0 lets Windows pick the route, which is wrong on multi-homed
       hosts; IPOP lets the user pick the interface before scanning. */
    public static string ScanAddress(string address, string source)
    {
        byte[] mac = new byte[6];
        int length = 6;
        uint ip = ParseIp(address);
        uint src = 0;
        if (!string.IsNullOrEmpty(source))
        {
            try { src = ParseIp(source); } catch { src = 0; }
        }
        int rc = SendARP(ip, src, mac, ref length);
        if (rc != 0 || length == 0) return null;
        return string.Format("{0:X2}:{1:X2}:{2:X2}:{3:X2}:{4:X2}:{5:X2}", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    }

    static bool EchoOnce(uint destination, int timeout)
    {
        IntPtr handle = IcmpCreateFile();
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return false;
        try
        {
            byte[] payload = new byte[32];
            for (int i = 0; i < payload.Length; i++) payload[i] = (byte)('a' + (i % 23));
            int replySize = Marshal.SizeOf(typeof(ICMP_ECHO_REPLY)) + payload.Length + 64;
            IntPtr reply = Marshal.AllocHGlobal(replySize);
            try
            {
                uint n = IcmpSendEcho(handle, destination, payload, (ushort)payload.Length, IntPtr.Zero, reply, (uint)replySize, (uint)timeout);
                return n > 0;
            }
            finally { Marshal.FreeHGlobal(reply); }
        }
        finally { IcmpCloseHandle(handle); }
    }

    public static object[] ScanSubnet(string start, int count, int workers)
    {
        return ScanSubnet(start, count, workers, true, true, "");
    }

    public static object[] ScanSubnet(string start, int count, int workers, bool useArp, bool useIcmp, string source)
    {
        uint first = ParseIpHost(start);
        var found = new List<string>();
        var gate = new object();
        Parallel.For(0, count, new ParallelOptions { MaxDegreeOfParallelism = Math.Max(1, Math.Min(64, workers)) }, i =>
        {
            string address = FormatIpHost(first + (uint)i);
            string mac = useArp ? ScanAddress(address, source) : null;
            bool up = mac != null;
            if (!up && useIcmp) up = EchoOnce(ParseIp(address), 500);
            if (up)
            {
                lock (gate) { found.Add(address + "|" + (mac == null ? "" : mac)); }
            }
        });
        return new object[] { found.ToArray() };
    }

    /* ---- NetBIOS name service (RFC 1002) node status query ---------------- */

    static byte[] NodeStatusQuery(int txId)
    {
        var packet = new List<byte>();
        packet.Add((byte)((txId >> 8) & 0xFF));
        packet.Add((byte)(txId & 0xFF));
        packet.Add(0x01); packet.Add(0x00);   // flags: recursion desired
        packet.Add(0x00); packet.Add(0x01);   // one question
        packet.Add(0x00); packet.Add(0x00);   // no answers / authority / additional
        packet.Add(0x00); packet.Add(0x00);
        packet.Add(0x00); packet.Add(0x00);
        packet.Add(0x20);                     // one 32-octet label: half-octet encoded name
        packet.Add((byte)'C'); packet.Add((byte)'K');   // '*' (0x2A) — wildcard name
        for (int i = 0; i < 14; i++) { packet.Add((byte)'C'); packet.Add((byte)'A'); }
        packet.Add((byte)'A'); packet.Add((byte)'A');   // type byte <00> last of the 16
        packet.Add(0x00);                     // a name always ends with a null label
        packet.Add(0x00); packet.Add(0x21);             // QTYPE = NBSTAT
        packet.Add(0x00); packet.Add(0x01);             // QCLASS = IN
        return packet.ToArray();
    }

    static string NameText(byte[] data, int offset, int length)
    {
        return Encoding.ASCII.GetString(data, offset, length).Trim(' ', '\0', '\t');
    }

    /* Offset just past a DNS-style name: label sequence, or a compressed
       pointer. Returns -1 when the sequence runs off the end of the packet. */
    static int SkipLabels(byte[] data, int pos)
    {
        while (pos < data.Length)
        {
            int len = data[pos];
            if (len == 0) return pos + 1;
            if ((len & 0xC0) == 0xC0) return pos + 2;
            if ((len & 0xC0) != 0) return -1;
            pos += 1 + len;
        }
        return -1;
    }

    /* An RR is NAME + TYPE + CLASS + TTL + RDLENGTH, so the only trustworthy
       anchor for the name table is RDLENGTH: NUM_NAMES + 18 bytes per name +
       6-byte unit id + 4-byte address + statistics. TYPE must say NBSTAT and
       the first entry must carry the ACT flag with a zero second flag byte,
       which rejects offsets found by guesswork. */
    static int TableOffset(byte[] data, int pos)
    {
        int name = SkipLabels(data, pos);
        if (name < 0 || name + 10 > data.Length) return -1;
        if (((data[name] << 8) | data[name + 1]) != 0x0021) return -1;
        if (((data[name + 2] << 8) | data[name + 3]) != 0x0001) return -1;
        int rdlength = (data[name + 8] << 8) | data[name + 9];
        int rdata = name + 10;
        if (rdlength < 11 || rdata + rdlength > data.Length) return -1;
        int count = data[rdata];
        if (count == 0 || 1 + 18 * count > rdlength) return -1;
        int flags = rdata + 1 + 16;                  // NAME_FLAGS follows the 16-octet name
        if ((data[flags] & 0x04) == 0 || data[flags + 1] != 0) return -1;
        return rdata;
    }

    static int FindNodeTable(byte[] data)
    {
        int pos = 12;
        if (((data[4] << 8) | data[5]) > 0)         // some stacks echo the question
        {
            pos = SkipLabels(data, pos);
            if (pos < 0) return -1;
            pos += 4;
        }
        int found = TableOffset(data, pos);
        if (found >= 0) return found;
        /* RFC 1002 puts QDCOUNT at zero in this response, but a responder that
           gets the header counts wrong still encodes the name as one 0x20
           label, so scan for that and revalidate. */
        for (int i = 12; i + 44 < data.Length; i++)
        {
            if (data[i] != 0x20) continue;
            found = TableOffset(data, i);
            if (found >= 0) return found;
        }
        return -1;
    }

    /* One node status reply carries the whole name table, so a single query
       yields the computer name (<00> UNIQUE), the workgroup or domain
       (<00>/<1E>/<1C>/<1B> GROUP) and the interactive logon (<03> UNIQUE). */
    static void ReadNodeStatus(byte[] data, string[] slot)
    {
        if (data == null || data.Length < 32) return;
        if ((data[2] & 0x80) == 0) return;                 // response bit must be set
        if (((data[6] << 8) | data[7]) == 0) return;       // answer count
        int rdata = FindNodeTable(data);
        if (rdata < 0) return;
        int count = data[rdata];
        int limit = rdata + 1 + 18 * count;         // unit id and statistics follow the table
        int entry = rdata + 1;
        string host = ""; string group = ""; string user = "";
        string via1E = ""; string via1C = ""; string via1B = "";
        for (int i = 0; i < count && entry + 18 <= limit; i++, entry += 18)
        {
            string name = NameText(data, entry, 15);
            int suffix = data[entry + 15];
            bool isGroup = (data[entry + 16] & 0x80) != 0;
            if (name.Length == 0) continue;
            if (suffix == 0x00 && !isGroup) { if (host.Length == 0) host = name; }
            else if (suffix == 0x00) { if (group.Length == 0) group = name; }
            else if (suffix == 0x1E) { if (via1E.Length == 0) via1E = name; }
            else if (suffix == 0x1C) { if (via1C.Length == 0) via1C = name; }
            else if (suffix == 0x1B) { if (via1B.Length == 0) via1B = name; }
            else if (suffix == 0x03 && !isGroup) { if (user.Length == 0) user = name; }
        }
        if (host.Length != 0) slot[0] = host;
        if (group.Length != 0) slot[1] = group;
        else if (via1E.Length != 0) slot[1] = via1E;
        else if (via1C.Length != 0) slot[1] = via1C;
        else if (via1B.Length != 0) slot[1] = via1B;
        if (user.Length != 0) slot[2] = user;
    }

    /* The previous implementation spawned nbtstat as a child process per host
       and called the blocking Dns.GetHostEntry, so a 20-host segment needed
       minutes, blew the bridge request timeout and the UI discarded every name
       it had. This fires all probes at once and stops at a hard deadline. */
    public static string[][] ResolveHosts(string[] addresses, bool netbios, int timeoutMs)
    {
        var slots = new List<string[]>();
        var indexByIp = new Dictionary<string, int>();
        for (int i = 0; i < addresses.Length; i++)
        {
            slots.Add(new string[] { "", "", "" });
            string text = (addresses[i] == null ? "" : addresses[i]).Trim();
            if (text.Length == 0 || indexByIp.ContainsKey(text)) continue;
            IPAddress probe;
            if (!IPAddress.TryParse(text, out probe)) continue;
            if (probe.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork) continue;
            indexByIp[text] = i;
        }
        var targets = new List<string>(indexByIp.Keys);
        if (targets.Count == 0) return slots.ToArray();
        /* Monotonic clock: Environment.TickCount wraps about every 25 days of
           uptime, which would silently cut the receive window short. */
        var clock = new System.Diagnostics.Stopwatch();
        clock.Start();

        var answered = new Dictionary<string, bool>();
        var issued = new Dictionary<string, int>();
        System.Net.Sockets.UdpClient socket = null;
        if (netbios)
        {
            try
            {
                socket = new System.Net.Sockets.UdpClient();
                /* SIO_UDP_CONNRESET: on Windows an ICMP "port unreachable" from a
                   NetBIOS-disabled host is delivered as a socket error that would
                   break the next Receive, so one silent host could abort the whole
                   batch. Off means those addresses simply never answer. */
                try { socket.Client.IOControl(-1744830452, new byte[] { 0 }, new byte[] { 4 }); } catch { }
                var random = new Random();
                foreach (string target in targets)
                {
                    IPAddress address = IPAddress.Parse(target);
                    int tx = random.Next(1, 0xFFFF);
                    issued[target] = tx;
                    byte[] query = NodeStatusQuery(tx);
                    try { socket.Send(query, query.Length, new IPEndPoint(address, 137)); }
                    catch { }
                }
            }
            catch { socket = null; }
        }

        int budget = Math.Max(200, Math.Min(6000, timeoutMs));
        long deadline = clock.ElapsedMilliseconds + budget;
        int stalls = 0;
        while (socket != null && clock.ElapsedMilliseconds < deadline && stalls < 8)
        {
            bool ready = false;
            try { ready = socket.Available > 0; } catch { stalls += 1; }
            if (!ready) { Thread.Sleep(15); continue; }
            try
            {
                IPEndPoint remote = null;
                byte[] data = socket.Receive(ref remote);
                string from = remote == null ? "" : remote.Address.ToString();
                int slot;
                /* The transaction id is echoed by the responder, so an
                   unrelated broadcast reply on the segment cannot be
                   mistaken for an answer about this address. */
                int tx;
                if (data.Length > 2 && indexByIp.TryGetValue(from, out slot) &&
                    !answered.ContainsKey(from) && issued.TryGetValue(from, out tx) &&
                    ((data[0] << 8) | data[1]) == tx)
                {
                    ReadNodeStatus(data, slots[slot]);
                    answered[from] = true;
                    if (answered.Count >= targets.Count) break;
                }
            }
            catch { stalls += 1; }
        }
        if (socket != null) { try { socket.Close(); } catch { } }

        /* Hosts with NetBIOS disabled still answer a reverse lookup when the
           DHCP server registers PTR records; that phase gets its own deadline. */
        long ptrDeadline = clock.ElapsedMilliseconds + Math.Max(150, Math.Min(2000, timeoutMs / 2));
        var lookups = new List<KeyValuePair<string, Task<IPHostEntry>>>();
        foreach (string target in targets)
        {
            int slot = indexByIp[target];
            if (slots[slot][0].Length != 0) continue;
            if (lookups.Count >= 32) break;
            try { lookups.Add(new KeyValuePair<string, Task<IPHostEntry>>(target, Dns.GetHostEntryAsync(IPAddress.Parse(target)))); }
            catch { }
        }
        foreach (KeyValuePair<string, Task<IPHostEntry>> lookup in lookups)
        {
            Task<IPHostEntry> task = lookup.Value;
            int wait = (int)(ptrDeadline - clock.ElapsedMilliseconds);
            if (wait > 0) { try { task.Wait(wait); } catch { } }
            if (task.Status != TaskStatus.RanToCompletion) continue;
            string name = (task.Result.HostName ?? "").Trim().TrimEnd('.');
            if (name.Length == 0) continue;
            slots[indexByIp[lookup.Key]][0] = name.Length > 200 ? name.Substring(0, 200) : name;
        }
        /* Duplicated addresses were probed once; every row still needs its own
           answer so the caller can index the result by request position. */
        for (int i = 0; i < addresses.Length; i++)
        {
            string text = (addresses[i] == null ? "" : addresses[i]).Trim();
            int first;
            if (text.Length == 0 || !indexByIp.TryGetValue(text, out first) || first == i) continue;
            slots[i] = slots[first];
        }
        return slots.ToArray();
    }

    public static object AddRoute(string dest, string mask, string gateway, uint ifIndex, int metric)
    {
        var row = new MIB_IPFORWARDROW();
        row.dwForwardDest = ParseIp(dest);
        row.dwForwardMask = ParseIp(mask);
        row.dwForwardPolicy = 0;
        row.dwForwardNextHop = ParseIp(gateway);
        row.dwForwardIfIndex = ifIndex;
        row.dwForwardType = gateway == "0.0.0.0" ? 3u : 4u;
        row.dwForwardProto = 3u;
        row.dwForwardAge = 0;
        row.dwForwardNextHopAS = 0;
        row.dwForwardMetric1 = (uint)Math.Max(1, metric);
        row.dwForwardMetric2 = 0;
        row.dwForwardMetric3 = 0;
        row.dwForwardMetric4 = 0;
        uint rc = CreateIpForwardEntry(ref row);
        return new Dictionary<string, object> { { "code", rc } };
    }

    /* The legacy forward table does not pack rows at sizeof(MIB_IPFORWARDROW) on every
       Windows revision (Server 2019 uses 56-byte rows for a 52-byte structure), so a row
       is located by decoding its identity fields and dwForwardMetric1 at each 4-byte
       offset. DeleteIpForwardEntry receives the pointer the table itself returned; no
       row stride or trailing fields are guessed. Metric is part of the match so routes
       sharing a destination/next hop/interface cannot delete each other. */
    public static object DeleteRoute(string dest, string mask, string gateway, uint ifIndex, uint metric)
    {
        int size = 0;
        GetIpForwardTable(IntPtr.Zero, ref size, false);
        IntPtr buffer = Marshal.AllocHGlobal(size + 512);
        try
        {
            int filled = size + 512;
            uint rc = GetIpForwardTable(buffer, ref filled, false);
            if (rc != 0) return new Dictionary<string, object> { { "code", rc }, { "found", false } };
            uint wantDest = ParseIp(dest);
            uint wantMask = ParseIp(mask);
            bool anyGateway = string.IsNullOrEmpty(gateway) || gateway == "*";
            uint wantGateway = anyGateway ? 0u : ParseIp(gateway);
            IntPtr best = IntPtr.Zero;
            int bestScore = -1;
            for (int off = 4; off + 40 <= filled; off += 4)
            {
                IntPtr p = IntPtr.Add(buffer, off);
                if ((uint)Marshal.ReadInt32(p) != wantDest) continue;
                if ((uint)Marshal.ReadInt32(p, 4) != wantMask) continue;
                if (ifIndex != 0 && (uint)Marshal.ReadInt32(p, 16) != ifIndex) continue;
                if ((uint)Marshal.ReadInt32(p, 36) != metric) continue;
                uint nextHop = (uint)Marshal.ReadInt32(p, 12);
                /* Get-NetRoute reports an on-link route's next hop as 0.0.0.0 while the
                   legacy table stores the interface's own address there, so a requested
                   0.0.0.0 also accepts a row marked as a direct route. */
                int score;
                if (anyGateway) score = 2;
                else if (nextHop == wantGateway) score = 2;
                else if (wantGateway == 0u && (uint)Marshal.ReadInt32(p, 20) == 3u) score = 1;
                else continue;
                if (score <= bestScore) continue;
                bestScore = score;
                best = p;
                if (score == 2) break;
            }
            if (best == IntPtr.Zero) return new Dictionary<string, object> { { "code", 0 }, { "found", false } };
            uint del = DeleteIpForwardEntry(best);
            return new Dictionary<string, object> { { "code", del }, { "found", true } };
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /* IcmpSendEcho rows are rendered as Chinese status text in the UI; doing it
       here keeps the numeric IP_STATUS code (used by tests) untouched. */
    public static string PingStatusText(int status)
    {
        switch (status)
        {
            case 0: return "成功";
            case 11001: return "缓冲区不足";
            case 11002: return "目标网络不可达";
            case 11003: return "目标主机不可达";
            case 11004: return "协议不可达";
            case 11005: return "端口不可达";
            case 11006: return "资源不足";
            case 11007: return "选项错误";
            case 11008: return "硬件错误";
            case 11009: return "报文过大";
            case 11010: return "请求超时";
            case 11011: return "请求无效";
            case 11012: return "路由错误";
            case 11013: return "传输中 TTL 过期";
            case 11014: return "重组时 TTL 过期";
            case 11015: return "参数错误";
            case 11016: return "源端抑制";
            case 11017: return "选项过大";
            case 11018: return "目标地址无效";
            case 11050: return "常规故障";
            default: return status > 0 ? "状态 " + status : "无响应";
        }
    }

    public static object[] Ping(string target, int count, int size, int timeout, int interval)
    {
        IntPtr handle = IcmpCreateFile();
        if (handle == IntPtr.Zero || handle == new IntPtr(-1))
            throw new Exception("IcmpCreateFile failed: " + Marshal.GetLastWin32Error());
        var rows = new List<object>();
        try
        {
            byte[] payload = new byte[Math.Max(8, Math.Min(65500, size))];
            for (int i = 0; i < payload.Length; i++) payload[i] = (byte)('a' + (i % 23));
            uint dest = ParseIp(target);
            for (int i = 0; i < count; i++)
            {
                int replySize = Marshal.SizeOf(typeof(ICMP_ECHO_REPLY)) + payload.Length + 64;
                IntPtr reply = Marshal.AllocHGlobal(replySize);
                try
                {
                    uint n = IcmpSendEcho(handle, dest, payload, (ushort)payload.Length, IntPtr.Zero, reply, (uint)replySize, (uint)timeout);
                    var data = new Dictionary<string, object>();
                    data["seq"] = i + 1;
                    data["size"] = payload.Length;
                    if (n > 0)
                    {
                        var echo = (ICMP_ECHO_REPLY)Marshal.PtrToStructure(reply, typeof(ICMP_ECHO_REPLY));
                        data["ok"] = echo.Status == 0;
                        data["status"] = echo.Status;
                        data["timeMs"] = echo.RoundTripTime;
                        data["ttl"] = echo.Options.Ttl;
                        data["address"] = FormatIp(echo.Address);
                    }
                    else
                    {
                        data["ok"] = false;
                        data["status"] = Marshal.GetLastWin32Error();
                        data["timeMs"] = null;
                        data["ttl"] = null;
                    }
                    rows.Add(data);
                }
                finally { Marshal.FreeHGlobal(reply); }
                if (i + 1 < count) Thread.Sleep(Math.Max(0, interval));
            }
        }
        finally { IcmpCloseHandle(handle); }
        return rows.ToArray();
    }

    /* IcmpSendEcho has no IPv6 counterpart that is easy to marshal (the IPv6
       API needs sockaddr_in6 packing), so IPv6 targets go through .NET's
       System.Net.NetworkInformation.Ping, which uses the same ICMPv6 stack. */
    public static object[] Ping6(string target, int count, int size, int timeout, int interval)
    {
        var rows = new List<object>();
        byte[] payload = new byte[Math.Max(8, Math.Min(65000, size))];
        for (int i = 0; i < payload.Length; i++) payload[i] = (byte)('a' + (i % 23));
        for (int i = 0; i < count; i++)
        {
            var data = new Dictionary<string, object>();
            data["seq"] = i + 1;
            data["size"] = payload.Length;
            try
            {
                using (var ping = new System.Net.NetworkInformation.Ping())
                {
                    var options = new System.Net.NetworkInformation.PingOptions(128, true);
                    var reply = ping.Send(target, Math.Max(200, timeout), payload, options);
                    if (reply.Status == System.Net.NetworkInformation.IPStatus.Success)
                    {
                        data["ok"] = true;
                        data["status"] = 0;
                        data["timeMs"] = (long)reply.RoundtripTime;
                        data["ttl"] = reply.Options != null ? reply.Options.Ttl : 0;
                        data["address"] = reply.Address != null ? reply.Address.ToString() : target;
                    }
                    else
                    {
                        data["ok"] = false;
                        data["status"] = (int)reply.Status;
                        data["timeMs"] = null;
                        data["ttl"] = null;
                        data["address"] = reply.Address != null ? reply.Address.ToString() : null;
                    }
                }
            }
            catch (Exception ex)
            {
                data["ok"] = false;
                data["status"] = -1;
                data["timeMs"] = null;
                data["ttl"] = null;
                data["error"] = ex.Message;
            }
            rows.Add(data);
            if (i + 1 < count) Thread.Sleep(Math.Max(0, interval));
        }
        return rows.ToArray();
    }
}
'@

function Get-PrefixMask($prefix) {
  $parsed = 0
  if (-not [int]::TryParse([string]$prefix, [ref]$parsed) -or $parsed -lt 0 -or $parsed -gt 32) {
    throw 'IPv4 前缀长度必须是 0 到 32 之间的整数'
  }
  $prefix = $parsed
  $mask = [uint32]0
  if ($prefix -eq 0) { return '0.0.0.0' }
  $mask = [uint32]::MaxValue -shl (32 - $prefix)
  $bytes = [BitConverter]::GetBytes($mask)
  [Array]::Reverse($bytes)
  return ([System.Net.IPAddress]::new($bytes)).ToString()
}

function Get-PrefixFromMask([string]$mask) {
  $parts = @(('' + $mask).Split('.'))
  if ($parts.Count -ne 4) { return 0 }
  $bits = 0
  foreach ($part in $parts) {
    $value = -1
    if (-not [int]::TryParse(([string]$part).Trim(), [ref]$value)) { return 0 }
    if ($value -lt 0 -or $value -gt 255) { return 0 }
    for ($i = 7; $i -ge 0; $i--) { if (($value -shr $i) -band 1) { $bits += 1 } }
  }
  return $bits
}

function Get-AdapterType($adapter) {
  $text = ('' + $adapter.InterfaceDescription + ' ' + $adapter.Name)
  if ($text -match 'Loopback') { return '回环' }
  if ($text -match 'Wi-?Fi|Wireless|WLAN|802\.11') { return '无线' }
  if ($text -match 'Virtual|VMware|VirtualBox|Hyper-V|TAP|VPN|Tailscale|ZeroTier') { return '虚拟' }
  return '以太网'
}

function Get-AdapterList {
  $adapters = @()
  try {
    $adapters = @(Get-NetAdapter -ErrorAction Stop | Where-Object { $_.InterfaceDescription -notmatch 'Npcap|WAN Miniport' })
  } catch { }
  try {
    $loopIp = Get-NetIPAddress -AddressFamily IPv4 -IPAddress '127.0.0.1' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($loopIp) {
      $loopAdapter = Get-NetAdapter -InterfaceIndex $loopIp.InterfaceIndex -IncludeHidden -ErrorAction SilentlyContinue | Select-Object -First 1
      if (-not $loopAdapter) {
        $loopAdapter = [pscustomobject]@{
          ifIndex = [int]$loopIp.InterfaceIndex
          Name = '回环'
          InterfaceDescription = 'Software Loopback Interface 1'
          Status = 'Up'
          MacAddress = ''
          PermanentAddress = ''
          LinkSpeed = ''
          InterfaceGuid = '00000000-0000-0000-0000-000000000001'
        }
      }
      $adapters = @($adapters + $loopAdapter)
    }
  } catch { }
  $seen = @{}
  $result = @()
  foreach ($a in $adapters) {
    if ($seen.ContainsKey([int]$a.ifIndex)) { continue }
    $seen[[int]$a.ifIndex] = $true
    $result += $a
  }
  return $result
}

function Get-InterfaceCounters {
  # ifIndex (string) -> @{ rxBytes; txBytes; speed; operStatus }
  $map = @{}
  try {
    foreach ($row in @([IpopNative]::GetInterfaceCounters())) {
      if ($null -eq $row) { continue }
      $index = [int]$row['ifIndex']
      if ($index -le 0) { continue }
      $map[[string]$index] = @{
        rxBytes = [uint64]$row['rxBytes']
        txBytes = [uint64]$row['txBytes']
        speed = [uint64]$row['speed']
        operStatus = [int]$row['operStatus']
      }
    }
  } catch { }
  return $map
}

function Get-AdapterSnapshot {
  param($RouteRows, $RouteRows6, $OnlyIfIndex)
  $list = Get-AdapterList
  # $target narrows every enumeration below to a single interface. Writes use it
  # to hand back just the affected interface instead of paying for a full
  # re-enumeration of adapters, addresses, DNS and routes.
  $target = $null
  if ($null -ne $OnlyIfIndex) { $target = [int]$OnlyIfIndex }
  if ($target -gt 0) { $list = @($list | Where-Object { [int]$_.ifIndex -eq $target }) }
  $scope = @{}
  if ($target -gt 0) { $scope['InterfaceIndex'] = $target }
  $ipByIf = @{}
  try {
    Get-NetIPAddress -AddressFamily IPv4 @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $key = [int]$_.InterfaceIndex
      if (-not $ipByIf.ContainsKey($key)) { $ipByIf[$key] = @() }
      $ipByIf[$key] += $_
    }
  } catch { }
  $ip6ByIf = @{}
  try {
    Get-NetIPAddress -AddressFamily IPv6 @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $key = [int]$_.InterfaceIndex
      if (-not $ip6ByIf.ContainsKey($key)) { $ip6ByIf[$key] = @() }
      $ip6ByIf[$key] += $_
    }
  } catch { }
  $dnsByIf = @{}
  try {
    Get-DnsClientServerAddress -AddressFamily IPv4 @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $dnsByIf[[int]$_.InterfaceIndex] = @($_.ServerAddresses)
    }
  } catch { }
  $dns6ByIf = @{}
  try {
    Get-DnsClientServerAddress -AddressFamily IPv6 @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $dns6ByIf[[int]$_.InterfaceIndex] = @($_.ServerAddresses)
    }
  } catch { }
  $dhcpByIf = @{}
  $mtuByIf = @{}
  $metricByIf = @{}
  try {
    Get-NetIPInterface -AddressFamily IPv4 @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $index = [int]$_.ifIndex
      $dhcpByIf[$index] = ($_.Dhcp -eq 'Enabled')
      if ($_.NlMtu) { $mtuByIf[$index] = [int]$_.NlMtu }
      if ($null -ne $_.InterfaceMetric) { $metricByIf[$index] = [int]$_.InterfaceMetric }
    }
  } catch { }
  $dnsClientByIf = @{}
  try {
    Get-DnsClient @scope -ErrorAction SilentlyContinue | ForEach-Object {
      $dnsClientByIf[[int]$_.InterfaceIndex] = $_
    }
  } catch { }
  # WINS 服务器与每接口 NetBIOS 模式由两个服务共同保存，值名与键位都不同：静态 WINS 在
  # NetBT 每接口键的 NameServerList（REG_MULTI_SZ），NetBIOS 模式在 NetBT 的
  # NetbiosOptions，Tcpip 键根本没有这些值名。CIM 的 Win32_NetworkAdapterConfiguration
  # 正是写入用的那个类，也是控制面板"高级 TCP/IP 设置"的口径，作为兜底一并读出来。
  # 这个类不能用 -Property 做局部投影：它是 WMI 时代的类，Server 2019 上带 -Property
  # 一行都不返回，错误又被 SilentlyContinue 吞掉，WINS 与 NetBIOS 会静默退成空值。
  $cfgByIf = @{}
  $cfgQuery = @{
    ClassName   = 'Win32_NetworkAdapterConfiguration'
    ErrorAction = 'SilentlyContinue'
  }
  if ($target -gt 0) { $cfgQuery['Filter'] = 'InterfaceIndex=' + $target }
  try {
    Get-CimInstance @cfgQuery | ForEach-Object {
      if ($null -ne $_.InterfaceIndex) { $cfgByIf[[int]$_.InterfaceIndex] = $_ }
    }
  } catch { }
  $counterByIf = Get-InterfaceCounters
  $statsByIf = @{}
  if ($counterByIf.Count -eq 0) {
    # Fallback for systems where GetIfTable2 is unavailable; the cmdlets are
    # slower and occasionally empty, so they are only used as a last resort.
    try {
      Get-NetAdapterStatistics -ErrorAction SilentlyContinue | ForEach-Object {
        $statsByIf[[string]$_.ifIndex] = $_
      }
    } catch { }
  }
  $routes = @()
  if ($null -ne $RouteRows) { $routes = @($RouteRows) }
  else {
    try { $routes = @(Get-NetRoute -AddressFamily IPv4 @scope -ErrorAction SilentlyContinue) } catch { }
  }
  $routes6 = @()
  if ($null -ne $RouteRows6) { $routes6 = @($RouteRows6) }
  else {
    try { $routes6 = @(Get-NetRoute -AddressFamily IPv6 @scope -ErrorAction SilentlyContinue) } catch { }
  }
  $result = @()
  # 系统枚举没有“主地址”这个概念：注册表里没有静态列表时（IPOP 用户的机器正是这种
  # 全靠运行期绑定的情形），最新绑定的地址会排在第一行，照第一行取主地址就会在每次
  # 绑定新地址后换人。这里在桥接进程里记住已经认下来的主地址，它还在就继续用它。
  if ($null -eq $script:PrimaryHint) { $script:PrimaryHint = @{} }
  foreach ($a in $list) {
    $ifIndex = [int]$a.ifIndex
    $addresses = @()
    if ($ipByIf.ContainsKey($ifIndex)) { $addresses = @($ipByIf[$ifIndex]) }
    $addresses6 = @()
    if ($ip6ByIf.ContainsKey($ifIndex)) { $addresses6 = @($ip6ByIf[$ifIndex]) }
    $gateways = @()
    foreach ($r in @($routes | Where-Object { $_.DestinationPrefix -eq '0.0.0.0/0' -and [int]$_.ifIndex -eq $ifIndex } | Sort-Object RouteMetric)) {
      if ($r.NextHop -and $r.NextHop -ne '0.0.0.0') {
        $gateways += [ordered]@{ gateway = ('' + $r.NextHop); metric = [int]$r.RouteMetric }
      }
    }
    $gateway = '—'
    if ($gateways.Count -gt 0) { $gateway = $gateways[0].gateway }
    $gateways6 = @()
    foreach ($r in @($routes6 | Where-Object { $_.DestinationPrefix -eq '::/0' -and [int]$_.ifIndex -eq $ifIndex } | Sort-Object RouteMetric)) {
      if ($r.NextHop -and $r.NextHop -ne '::') {
        $gateways6 += [ordered]@{ gateway = ('' + $r.NextHop); metric = [int]$r.RouteMetric }
      }
    }
    $gateway6 = '—'
    if ($gateways6.Count -gt 0) { $gateway6 = $gateways6[0].gateway }
    $mac = '—'
    $permanent = '—'
    if ($a.MacAddress) { $mac = ($a.MacAddress -replace ':', '-').ToUpper() }
    try { if ($a.PermanentAddress) { $permanent = ($a.PermanentAddress -replace ':', '-').ToUpper() } } catch { }
    if ($permanent -eq '—') { $permanent = $mac }
    $speed = '—'
    if ($a.LinkSpeed) { $speed = ('' + $a.LinkSpeed) -replace 'bps', 'bps' }
    $mtu = 1500
    if ($mtuByIf.ContainsKey($ifIndex)) { $mtu = [int]$mtuByIf[$ifIndex] }
    $dns = @()
    if ($dnsByIf.ContainsKey($ifIndex)) { $dns = $dnsByIf[$ifIndex] }
    $dns6 = @()
    if ($dns6ByIf.ContainsKey($ifIndex)) { $dns6 = $dns6ByIf[$ifIndex] }
    $dnsAll = @($dns + $dns6 | Where-Object { $_ } | Select-Object -Unique)
    $reg = $null
    try {
      $regPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces\' + $a.InterfaceGuid
      $reg = Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue
    } catch { }
    $reg6 = $null
    try {
      $regPath6 = 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip6\Parameters\Interfaces\' + $a.InterfaceGuid
      $reg6 = Get-ItemProperty -Path $regPath6 -ErrorAction SilentlyContinue
    } catch { }
    # GetAdaptersInfo 不保证地址顺序：AddIPAddress 新增的地址会排到最前面，
    # 直接取第一行会把运行时地址误标成主地址。注册表里的静态/DHCP 主地址才是
    # 稳定口径，取不到时再退回 SkipAsSource 规则。
    $regPrimary = ''
    if ($reg) {
      if ($null -ne $reg.EnableDHCP -and [int]$reg.EnableDHCP -eq 1) {
        $regPrimary = [string]$reg.DhcpIPAddress
      } else {
        $staticIps = @($reg.IPAddress | Where-Object { $_ })
        if ($staticIps.Count -gt 0) { $regPrimary = [string]$staticIps[0] }
      }
    }
    $primary = $null
    if ($regPrimary -and $regPrimary -ne '0.0.0.0') {
      $primary = $addresses | Where-Object { $_.IPAddress -eq $regPrimary } | Select-Object -First 1
    }
    $guidKey = ''
    try { $guidKey = [string]$a.InterfaceGuid } catch { }
    if (-not $primary -and $guidKey -and $script:PrimaryHint.ContainsKey($guidKey)) {
      $hint = [string]$script:PrimaryHint[$guidKey]
      $primary = $addresses | Where-Object { [string]$_.IPAddress -eq $hint -and -not $_.SkipAsSource } | Select-Object -First 1
    }
    if (-not $primary) { $primary = $addresses | Where-Object { -not $_.SkipAsSource } | Select-Object -First 1 }
    if (-not $primary -and $addresses.Count -gt 0) { $primary = $addresses[0] }
    if ($primary -and $guidKey) { $script:PrimaryHint[$guidKey] = [string]$primary.IPAddress }
    elseif ($guidKey -and $addresses.Count -eq 0) { [void]$script:PrimaryHint.Remove($guidKey) }
    $manualDns = @()
    if ($reg -and $reg.NameServer) {
      $manualDns = @($reg.NameServer -split '[,\s]+' | Where-Object { $_ })
    }
    $manualDns6 = @()
    if ($reg6 -and $reg6.NameServer) {
      $manualDns6 = @($reg6.NameServer -split '[,\s]+' | Where-Object { $_ })
    }
    $dnsAuto = ($manualDns.Count -eq 0 -and $manualDns6.Count -eq 0)
    $dns6Auto = ($manualDns6.Count -eq 0)
    $cfg = $null
    if ($cfgByIf.ContainsKey($ifIndex)) { $cfg = $cfgByIf[$ifIndex] }
    # NetBIOS 模式与静态 WINS 服务器都由 NetBT 保存在每接口键里（Tcpip 键根本没有这些
    # 值名），键名用的是带大括号的 GUID：InterfaceGuid 不带括号，直接拼出来的路径永远
    # 不存在，写入成功后界面仍显示空。SetWINSServer 的落点是 NameServerList
    # （REG_MULTI_SZ，主/备各一项），写完立刻可读，所以以它为主口径；CIM 投影只在
    # 这个值名缺失的老机器上兜底。NetBIOS 两边都读，界面才与控制面板和写入结果一致。
    $nbGuid = ('' + $a.InterfaceGuid).Trim('{}')
    if (-not $nbGuid -and $cfg) { $nbGuid = ('' + $cfg.SettingID).Trim('{}') }
    $nbReg = $null
    if ($nbGuid) {
      try {
        $nbReg = Get-ItemProperty -Path ('HKLM:\SYSTEM\CurrentControlSet\Services\NetBT\Parameters\Interfaces\Tcpip_{' + $nbGuid + '}') -ErrorAction SilentlyContinue
      } catch { }
    }
    $wins = @()
    $winsAuto = $false
    $nbHasStatic = $false
    $nbRaw = $null
    if ($nbReg) {
      if ($null -ne $nbReg.NameServerList) { $nbRaw = $nbReg.NameServerList; $nbHasStatic = $true }
      elseif ($null -ne $nbReg.NameServer) { $nbRaw = $nbReg.NameServer; $nbHasStatic = $true }
    }
    if ($null -ne $nbRaw) { $wins = @([string[]]$nbRaw | Where-Object { $_ }) }
    if ($wins.Count -eq 0 -and -not $nbHasStatic -and $cfg) {
      if ($cfg.WINSPrimaryServer) { $wins += [string]$cfg.WINSPrimaryServer }
      if ($cfg.WINSSecondaryServer) { $wins += [string]$cfg.WINSSecondaryServer }
    }
    if ($wins.Count -eq 0 -and $cfg) {
      if ($cfg.DhcpWINSPrimaryServer) { $wins += [string]$cfg.DhcpWINSPrimaryServer; $winsAuto = $true }
      if ($cfg.DhcpWINSSecondaryServer) { $wins += [string]$cfg.DhcpWINSSecondaryServer; $winsAuto = $true }
    }
    if ($wins.Count -eq 0 -and $reg) {
      if ($reg.WINSPrimaryServer) { $wins += [string]$reg.WINSPrimaryServer }
      if ($reg.WINSSecondaryServer) { $wins += [string]$reg.WINSSecondaryServer }
    }
    $wins = @($wins | Where-Object { $_ })
    $netbiosValue = 0
    if ($cfg -and $null -ne $cfg.TcpipNetbiosOptions) { $netbiosValue = [int]$cfg.TcpipNetbiosOptions }
    if ($netbiosValue -eq 0 -and $nbReg -and $null -ne $nbReg.NetbiosOptions) { $netbiosValue = [int]$nbReg.NetbiosOptions }
    $netbiosText = '默认（跟随 DHCP）'
    if ($netbiosValue -eq 1) { $netbiosText = '已启用' }
    elseif ($netbiosValue -eq 2) { $netbiosText = '已禁用' }
    $dnsSuffix = ''
    if ($dnsClientByIf.ContainsKey($ifIndex) -and $dnsClientByIf[$ifIndex].ConnectionSpecificSuffix) {
      $dnsSuffix = [string]$dnsClientByIf[$ifIndex].ConnectionSpecificSuffix
    }
    if (-not $dnsSuffix -and $reg -and $reg.Domain) { $dnsSuffix = [string]$reg.Domain }
    $metric = 0
    if ($metricByIf.ContainsKey($ifIndex)) { $metric = [int]$metricByIf[$ifIndex] }
    $rx = [uint64]0; $tx = [uint64]0
    $counterKey = [string]$ifIndex
    if ($counterByIf.ContainsKey($counterKey)) {
      $rx = [uint64]$counterByIf[$counterKey].rxBytes
      $tx = [uint64]$counterByIf[$counterKey].txBytes
    } elseif ($statsByIf.ContainsKey($counterKey)) {
      $stats = $statsByIf[$counterKey]
      $rx = [uint64]$stats.ReceivedBytes
      $tx = [uint64]$stats.SentBytes
    }
    $ipv4 = @()
    $primaryIp = '—'; $primaryMask = '—'
    foreach ($addr in $addresses) {
      $mask = Get-PrefixMask ([int]$addr.PrefixLength)
      $kind = '静态'
      if ($addr.PrefixOrigin -eq 'Dhcp') { $kind = 'DHCP' }
      elseif ($addr.PrefixOrigin -eq 'WellKnown') { $kind = '系统' }
      $ipv4 += [ordered]@{
        ip = $addr.IPAddress
        mask = $mask
        prefixLength = [int]$addr.PrefixLength
        kind = $kind
        primary = ($primary -ne $null -and $addr.IPAddress -eq $primary.IPAddress)
        skipAsSource = [bool]$addr.SkipAsSource
      }
    }
    if ($primary) { $primaryIp = $primary.IPAddress; $primaryMask = Get-PrefixMask ([int]$primary.PrefixLength) }
    $ipv6List = @()
    $primary6 = $addresses6 | Where-Object {
      $_.IPAddress -notmatch '^fe80:' -and -not $_.Temporary -and $_.IPAddress -ne '::1'
    } | Select-Object -First 1
    if (-not $primary6) { $primary6 = $addresses6 | Select-Object -First 1 }
    foreach ($addr in $addresses6) {
      $kind6 = '静态'
      if ($addr.PrefixOrigin -eq 'Dhcp') { $kind6 = 'DHCPv6' }
      elseif ($addr.PrefixOrigin -eq 'RouterAdvertisement') { $kind6 = '路由器通告' }
      elseif ($addr.PrefixOrigin -eq 'WellKnown') { $kind6 = '系统' }
      $scope6 = '全局'
      if (('' + $addr.IPAddress) -match '^fe80:') { $scope6 = '链路本地' }
      elseif (('' + $addr.IPAddress) -eq '::1') { $scope6 = '回环' }
      $ipv6List += [ordered]@{
        ip = ('' + $addr.IPAddress)
        mask = ('/' + [int]$addr.PrefixLength)
        prefixLength = [int]$addr.PrefixLength
        kind = $kind6
        scope = $scope6
        temporary = [bool]$addr.Temporary
        primary = ($primary6 -ne $null -and $addr.IPAddress -eq $primary6.IPAddress)
        skipAsSource = [bool]$addr.SkipAsSource
      }
    }
    $ipv6Primary = '—'
    if ($primary6) { $ipv6Primary = '' + $primary6.IPAddress }
    $type = Get-AdapterType $a
    $state = 'down'
    if (('' + $a.Status) -eq 'Up') { $state = 'up' }
    $id = ('' + $a.InterfaceGuid).Trim('{','}').ToLower()
    if (-not $id) { $id = 'if-' + $ifIndex }
    $result += [ordered]@{
      id = $id
      ifIndex = $ifIndex
      guid = ('' + $a.InterfaceGuid).Trim('{','}')
      short = $a.Name
      name = $a.InterfaceDescription
      type = $type
      ip = $primaryIp
      mask = $primaryMask
      gateway = $gateway
      gateways = $gateways
      ipv6Gateway = $gateway6
      ipv6Gateways = $gateways6
      dns = ($dnsAll -join ', ')
      dnsServers = $dnsAll
      dnsAuto = $dnsAuto
      ipv6Dns = @($dns6 | Where-Object { $_ })
      ipv6DnsAuto = $dns6Auto
      winsServers = $wins
      winsAuto = $winsAuto
      netbios = $netbiosText
      netbiosValue = $netbiosValue
      dnsSuffix = $dnsSuffix
      metric = $metric
      mac = $mac
      originalMac = $permanent
      ipv6 = $ipv6Primary
      ipv6List = $ipv6List
      dhcp = ($dhcpByIf.ContainsKey($ifIndex) -and $dhcpByIf[$ifIndex])
      dhcpServer = '—'
      speed = $speed
      mtu = $mtu
      state = $state
      rxBytes = $rx
      txBytes = $tx
      ipv4 = $ipv4
    }
  }
  return $result
}

function Get-BindingSnapshot($adapters) {
  $rows = @()
  $seen = @{}
  foreach ($a in $adapters) {
    $entries = @()
    foreach ($addr in @($a.ipv4)) { $entries += [ordered]@{ addr = $addr; family = 4 } }
    foreach ($addr in @($a.ipv6List)) { $entries += [ordered]@{ addr = $addr; family = 6 } }
    foreach ($item in $entries) {
      $addr = $item.addr
      $key = $a.id + '|' + $addr.ip
      if ($seen.ContainsKey($key)) { continue }
      $seen[$key] = $true
      $rows += [ordered]@{
        ip = $addr.ip
        mask = $addr.mask
        prefixLength = $addr.prefixLength
        family = $item.family
        adapterId = $a.id
        ifIndex = $a.ifIndex
        adapter = $a.name
        adapterShort = $a.short
        kind = $addr.kind
        active = $true
        primary = $addr.primary
      }
    }
  }
  return $rows
}

function Get-RouteSnapshot($adapters, $RouteRows, $RouteRows6) {
  $byIf = @{}
  foreach ($a in $adapters) { $byIf[[int]$a.ifIndex] = $a }
  $rows = @()
  try {
    $routes = @()
    if ($null -ne $RouteRows) { $routes = @($RouteRows) }
    else { $routes = @(Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop) }
    $routes6 = @()
    if ($null -ne $RouteRows6) { $routes6 = @($RouteRows6) }
    else { try { $routes6 = @(Get-NetRoute -AddressFamily IPv6 -ErrorAction SilentlyContinue) } catch { } }
    foreach ($pair in @(
      @{ list = $routes; family = 4 },
      @{ list = $routes6; family = 6 }
    )) {
      foreach ($r in @($pair.list)) {
        $family = [int]$pair.family
        $parts = ('' + $r.DestinationPrefix).Split('/')
        $dest = $parts[0]
        $prefix = 0
        if ($parts.Count -gt 1) { $prefix = [int]$parts[1] }
        if ($family -eq 4) { $mask = Get-PrefixMask $prefix }
        else { $mask = '/' + $prefix }
        $anyHost = '0.0.0.0'; $anyGateway = '0.0.0.0'
        if ($family -eq 6) { $anyHost = '::'; $anyGateway = '::' }
        $gateway = $r.NextHop
        if ($gateway -eq $anyHost -or $gateway -eq $anyGateway -or -not $gateway) { $gateway = '在链路上' }
        $iface = '接口 ' + $r.ifIndex
        if ($byIf.ContainsKey([int]$r.ifIndex)) { $iface = $byIf[[int]$r.ifIndex].short }
        $type = '静态'
        if ($r.DestinationPrefix -eq ($anyHost + '/0')) { $type = '默认' }
        elseif ($r.NextHop -eq $anyGateway) {
          if ($family -eq 4 -and ($dest -match '^224\.' -or $dest -match '^239\.')) { $type = '组播' }
          elseif ($family -eq 6 -and $dest -match '^ff') { $type = '组播' }
          elseif ($family -eq 4 -and $dest -eq '255.255.255.255') { $type = '广播' }
          else { $type = '直连' }
        }
        $rows += [ordered]@{
          id = ('' + $family + ':' + $dest + '/' + $prefix + '-' + $r.ifIndex + '-' + $gateway)
          family = $family
          dest = $dest
          mask = $mask
          prefixLength = $prefix
          gateway = $gateway
          iface = $iface
          ifIndex = [int]$r.ifIndex
          metric = [int]$r.RouteMetric
          type = $type
          state = 'up'
          protocol = ('' + $r.Protocol)
          rawNextHop = ('' + $r.NextHop)
        }
      }
    }
  } catch { Write-Warning ('路由快照读取失败：' + $_.Exception.Message) }
  return $rows
}

function Get-NeighborSnapshot($adapters) {
  $byIf = @{}
  foreach ($a in $adapters) { $byIf[[int]$a.ifIndex] = $a.short }
  $rows = @()
  try {
    # Get-NetNeighbor's AddressFamily parameter only accepts the names IPv4/IPv6;
    # numeric values throw a binding error that the catch below would hide.
    $families = @(
      [ordered]@{ name = 'IPv4'; code = 4 },
      [ordered]@{ name = 'IPv6'; code = 6 }
    )
    $neighbors = @()
    foreach ($family in $families) {
      try {
        $neighbors += @(Get-NetNeighbor -AddressFamily $family.name -ErrorAction SilentlyContinue | Where-Object {
          $_.LinkLayerAddress -and $_.LinkLayerAddress -ne '00-00-00-00-00-00' -and $_.LinkLayerAddress -ne 'FF-FF-FF-FF-FF-FF' -and $_.IPAddress -ne '255.255.255.255'
        } | ForEach-Object { [ordered]@{ item = $_; family = $family.code } })
      } catch { }
    }
    foreach ($entry in $neighbors) {
      $n = $entry.item
      $iface = '—'
      if ($byIf.ContainsKey([int]$n.ifIndex)) { $iface = $byIf[[int]$n.ifIndex] }
      $type = '动态'
      if (('' + $n.State) -eq 'Permanent') { $type = '静态' }
      $rows += [ordered]@{
        ip = $n.IPAddress
        mac = ('' + $n.LinkLayerAddress).ToUpper()
        family = [int]$entry.family
        type = $type
        iface = $iface
        ifIndex = [int]$n.ifIndex
        state = ('' + $n.State)
        age = '—'
      }
    }
  } catch { }
  return $rows
}

function Get-PortSnapshotNative {
  try {
    $rows = @(([IpopNative]::GetPorts())[0])
    return [ordered]@{ ok = $true; rows = $rows }
  } catch {
    return [ordered]@{ ok = $false; rows = @() }
  }
}

function Get-PortSnapshot {
  $native = Get-PortSnapshotNative
  if ($native.ok) { return @($native.rows) }
  return @(Get-PortSnapshotCim)
}

function Get-PortSnapshotCim {
  $procs = @{}
  try {
    Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[[int]$_.Id] = $_.ProcessName }
  } catch { }
  $rows = @()
  $id = 1
  try {
    Get-NetTCPConnection -ErrorAction SilentlyContinue | Sort-Object LocalPort | ForEach-Object {
      $state = ('' + $_.State).ToUpper()
      if ($state -eq 'LISTEN') { $state = 'LISTENING' }
      $proc = '—'
      $pidValue = [int]$_.OwningProcess
      if ($procs.ContainsKey($pidValue)) { $proc = $procs[$pidValue] + '.exe' }
      elseif ($pidValue -eq 4) { $proc = 'System' }
      $remote = '*:*'
      if ($_.RemoteAddress -and $_.RemoteAddress -ne '0.0.0.0' -and $_.RemoteAddress -ne '::') { $remote = $_.RemoteAddress + ':' + $_.RemotePort }
      $rows += [ordered]@{
        id = $id; proto = 'TCP'
        local = ('' + $_.LocalAddress + ':' + $_.LocalPort)
        remote = $remote
        state = $state
        pid = $pidValue
        process = $proc
      }
      $id++
    }
    Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Sort-Object LocalPort | ForEach-Object {
      $proc = '—'
      $pidValue = [int]$_.OwningProcess
      if ($procs.ContainsKey($pidValue)) { $proc = $procs[$pidValue] + '.exe' }
      elseif ($pidValue -eq 4) { $proc = 'System' }
      $rows += [ordered]@{
        id = $id; proto = 'UDP'
        local = ('' + $_.LocalAddress + ':' + $_.LocalPort)
        remote = '*:*'
        state = '—'
        pid = $pidValue
        process = $proc
      }
      $id++
    }
  } catch { }
  return $rows
}

function Get-BootInfo {
  # “累计流量自何时起算”依赖真实开机时刻。两个来源，进程内缓存最优值：
  #   Win32_OperatingSystem.LastBootUpTime —— 系统记录的上次启动时刻，睡眠/休眠后
  #     依然正确；代价是一次 CIM 查询（几十毫秒），所以整个桥接进程只查一次。
  #   kernel32!GetTickCount64 —— 毫秒级“开机以来时长”，随时可读、几乎零开销，
  #     但它不累计睡眠时长，因此 now - tick 反推的时刻只会偏晚、不会偏早。
  # 桥接进程与被监测的网卡同机同启停，进程存活期间不可能换一次开机，故缓存安全。
  $now = Get-Date
  $tick = [uint64]0
  try { $tick = [IpopNative]::UptimeMs() } catch { }
  $tickMs = 0L
  try { if ($tick -le [long]::MaxValue) { $tickMs = [long]$tick } } catch { }
  $tickBoot = $null
  if ($tickMs -gt 0) { try { $tickBoot = $now.AddMilliseconds(-[double]$tickMs) } catch { $tickBoot = $null } }
  if (-not $script:BootInfo) {
    $script:BootInfo = [ordered]@{ boot = $null; source = 'none'; tickMs = 0L }
    $cim = $null
    try {
      $os = Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime -ErrorAction Stop | Select-Object -First 1
      if ($os -and $os.LastBootUpTime) { $cim = [DateTime]$os.LastBootUpTime }
    } catch { }
    if (-not $cim) {
      try {
        $wmi = Get-WmiObject -Class Win32_OperatingSystem -ErrorAction Stop | Select-Object -First 1
        if ($wmi -and $wmi.LastBootUpTime) { $cim = $wmi.ConvertToDateTime([string]$wmi.LastBootUpTime) }
      } catch { }
    }
    if ($cim) { $script:BootInfo.boot = $cim; $script:BootInfo.source = 'cim' }
  }
  # 取历史最早值：睡眠之后 now - tick 会一路偏晚，最早的那次最接近真实开机时刻。
  if ($tickBoot -and ((-not $script:BootInfo.boot) -or ($tickBoot -lt $script:BootInfo.boot))) {
    $script:BootInfo.boot = $tickBoot
    if ($script:BootInfo.source -ne 'cim') { $script:BootInfo.source = 'tick' }
  }
  $script:BootInfo.tickMs = $tickMs
  $boot = $script:BootInfo.boot
  return [ordered]@{
    lastBoot = $(if ($boot) { ([DateTime]$boot).ToString('o') } else { $null })
    bootSource = $script:BootInfo.source
    tickMs = $tickMs
    now = $now.ToString('o')
  }
}

function Get-SystemSnapshot {
  param($AdapterCount = -1)
  $admin = $false
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch { }
  # Registry 与原生 tick 都是毫秒级读取；Win32_OperatingSystem 的 CIM 查询由
  # Get-BootInfo 在整个进程生命周期内只做一次并缓存，不再拖慢每次刷新。
  $osName = 'Windows'
  $osVersion = [Environment]::OSVersion.Version.ToString()
  $boot = Get-BootInfo
  try {
    $cv = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
    if ($cv.ProductName) { $osName = [string]$cv.ProductName }
    $major = 0; $minor = 0; $build = 0; $ubr = 0
    [void][int]::TryParse([string]$cv.CurrentMajorVersionNumber, [ref]$major)
    [void][int]::TryParse([string]$cv.CurrentMinorVersionNumber, [ref]$minor)
    [void][int]::TryParse([string]$cv.CurrentBuildNumber, [ref]$build)
    [void][int]::TryParse([string]$cv.UBR, [ref]$ubr)
    if ($build -gt 0) { $osVersion = ('{0}.{1}.{2}.{3}' -f $major, $minor, $build, $ubr) }
    elseif ($cv.CurrentBuild) { $osVersion = [string]$cv.CurrentBuild }
    if ($build -ge 22000 -and $osName -match 'Windows 10') { $osName = $osName -replace 'Windows 10', 'Windows 11' }
  } catch { }
  $npcapPath = $null
  $npcapError = ''
  $systemRoot = $env:SystemRoot
  if (-not $systemRoot) { $systemRoot = 'C:\Windows' }
  foreach ($candidate in @(
      ([System.IO.Path]::Combine($systemRoot, 'System32\Npcap\wpcap.dll')),
      ([System.IO.Path]::Combine($systemRoot, 'System32\wpcap.dll')),
      ([System.IO.Path]::Combine($systemRoot, 'SysWOW64\Npcap\wpcap.dll')),
      ([System.IO.Path]::Combine($systemRoot, 'SysWOW64\wpcap.dll')))) {
    if (Test-Path -LiteralPath $candidate) { $npcapPath = $candidate; break }
  }
  if ($npcapPath) {
    # 快照每几秒刷新一次，同一路径的试加载结果缓存 60 秒，避免反复加载 DLL。
    $now = [DateTime]::UtcNow
    if ((-not $script:NpcapProbe) -or ($script:NpcapProbe.path -ne $npcapPath) -or
        (($now - $script:NpcapProbe.at).TotalSeconds -gt 60)) {
      $probeCode = 0
      try { $probeCode = [IpopNative]::ProbeDll($npcapPath) } catch { $probeCode = -1 }
      $script:NpcapProbe = @{ at = $now; path = $npcapPath; code = $probeCode }
    }
    if ($script:NpcapProbe.code -ne 0) {
      if ($script:NpcapProbe.code -gt 0) {
        $npcapError = ('wpcap.dll 已安装但加载失败（错误码 0x{0:X8}）' -f [uint32]$script:NpcapProbe.code)
        if ($script:NpcapProbe.code -eq 126) { $npcapError += '，通常是缺少 Packet.dll 依赖或权限不足' }
      } else {
        $npcapError = 'wpcap.dll 已安装但加载失败'
      }
    }
  }
  $npcapUsable = [bool]($npcapPath -and -not $npcapError)
  $nicCount = 0
  if ($AdapterCount -ge 0) { $nicCount = [int]$AdapterCount }
  else { try { $nicCount = @(Get-NetAdapter -ErrorAction SilentlyContinue).Count } catch { } }
  return [ordered]@{
    hostname = $env:COMPUTERNAME
    user = $env:USERNAME
    os = $osName
    osVersion = $osVersion
    platform = 'win32'
    admin = $admin
    npcap = $npcapUsable
    npcapPath = $npcapPath
    npcapError = $npcapError
    powerShell = ($PSVersionTable.PSVersion.ToString())
    lastBoot = $boot.lastBoot
    bootSource = $boot.bootSource
    tickMs = $boot.tickMs
    nicCount = $nicCount
  }
}

function Get-TelemetrySnapshot {
  $rows = @()
  $source = 'iphlpapi'
  $counterByIf = Get-InterfaceCounters
  if ($counterByIf.Count -gt 0) {
    foreach ($key in @($counterByIf.Keys)) {
      $row = $counterByIf[$key]
      $rows += [ordered]@{
        ifIndex = [int]$key
        name = ''
        rxBytes = [uint64]$row.rxBytes
        txBytes = [uint64]$row.txBytes
        # 链路状态与协商速率：Node 侧据此识别“连接变化”，与 TrafficMonitor 的
        # m_connection_change_flag 同理——链路翻动时那一帧的差值没有意义。
        speed = [uint64]$row.speed
        operStatus = [int]$row.operStatus
      }
    }
  } else {
    $source = 'netadapter'
    # Last-resort fallback. Querying one adapter at a time keeps a single
    # broken NIC from discarding the counters of every other interface.
    try {
      foreach ($adapter in @(Get-NetAdapter -ErrorAction SilentlyContinue)) {
        try {
          $stats = $adapter | Get-NetAdapterStatistics -ErrorAction Stop
          if ($stats) {
            $rows += [ordered]@{
              ifIndex = [int]$stats.ifIndex
              name = [string]$stats.Name
              rxBytes = [uint64]$stats.ReceivedBytes
              txBytes = [uint64]$stats.SentBytes
              speed = [uint64]$adapter.Speed
              operStatus = [int]0
            }
          }
        } catch { }
      }
    } catch { }
    if ($rows.Count -eq 0) { $source = 'none' }
  }
  $counters = $null
  try {
    $counters = ([IpopNative]::GetCounters())[0]
  } catch { }
  $boot = Get-BootInfo
  return [ordered]@{
    adapters = $rows
    counters = $counters
    source = $source
    lastBoot = $boot.lastBoot
    bootSource = $boot.bootSource
    tickMs = $boot.tickMs
    sampledAt = $boot.now
  }
}

# 网卡重启会丢掉旧版 AddIPAddress 建立的运行期地址；改 MAC 前后要记下这批地址
# 并在链路恢复后补回去（补回时转为持久配置）。
function Get-VolatileIpv4List([int]$ifIndex) {
  $persistent = @{}
  try {
    $guid = '' + (Get-NetAdapter -InterfaceIndex $ifIndex -ErrorAction Stop).InterfaceGuid
    $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces\' + $guid
    if (Test-Path -LiteralPath $key) {
      $raw = (Get-Item -LiteralPath $key).GetValue('IPAddress', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      foreach ($item in @($raw)) { if ($item) { $persistent[[string]$item] = $true } }
    }
  } catch { }
  $list = @()
  # ForEach-Object 的脚本块在子作用域里跑，$list += 只会改到局部变量，
  # 所以这里必须用 foreach 循环累积。
  $rows = @()
  try {
    $rows = @(Get-NetIPAddress -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction Stop)
  } catch { }
  foreach ($row in $rows) {
    $ip = [string]$row.IPAddress
    if ($persistent.ContainsKey($ip)) { continue }
    # 169.254/16 是地址为空时栈自动生成的，补回去只会多出一条错地址。
    if ($ip -like '169.254.*' -or $ip -eq '0.0.0.0' -or $ip -eq '255.255.255.255') { continue }
    # DHCP 下发的地址不在静态列表里但也不是运行期绑定：切一次 DHCP 后旧租约早该失效，
    # 手工补回去只会在接口上留一条与服务器无关的地址。
    if ([string]$row.SuffixOrigin -eq 'Dhcp') { continue }
    # 掩码走 Get-PrefixMask 逐段还原，不用 IPAddress 的整数构造：它按网络字节序解释
    # 数值，/24 会印成 0.255.255.255，拿这种掩码补地址直接就写不回去。
    $list += [ordered]@{ ip = $ip; mask = (Get-PrefixMask ([int]$row.PrefixLength)) }
  }
  return $list
}

function Restore-VolatileIpv4List([int]$ifIndex, $list, $sink) {
  $live = @()
  foreach ($entry in @($list)) {
    $ip = [string]$entry.ip
    if (-not $ip) { continue }
    # 补回时直接写持久配置：旧版 AddIPAddress 的运行期地址借这次恢复转为持久地址，
    # 之后重启、改静态、切 DHCP 都不再丢。地址已在时 New-NetIPAddress 报“已存在”，
    # 属正常，最终以“写完还能不能查到这一行”为准，查不到下一轮再补。
    try { Add-PersistentIpv4 $ifIndex $ip ([string]$entry.mask) } catch { }
    $present = $false
    try {
      $present = [bool](Get-NetIPAddress -InterfaceIndex $ifIndex -IPAddress $ip -AddressFamily IPv4 -ErrorAction SilentlyContinue)
    } catch { }
    if (-not $present) { continue }
    $live += $ip
    # 持久地址没有 NTE 句柄，登记行号清零，删除走 netsh/Remove-NetIPAddress 路径。
    if ($null -ne $sink) { $sink[[string]$ip] = [long]0 }
  }
  return $live
}

function Resolve-LiveIfIndex([int]$ifIndex, [string]$name) {
  try {
    if (Get-NetAdapter -InterfaceIndex $ifIndex -ErrorAction Stop) { return $ifIndex }
  } catch { }
  if ($name) {
    $row = Get-NetAdapter -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($row) { return [int]$row.ifIndex }
  }
  return $ifIndex
}

# 静态地址写入会让系统重绑这个接口，其它用 AddIPAddress 绑上去的运行期地址会被一起
# 冲掉；实测冲掉发生在写入后约 0.2 秒，所以只能持续补到确认住为止，不能补一次就收工。
function Protect-RuntimeBindings([int]$ifIndex, [string]$name, $volatile, $sink) {
  $list = @()
  if ($null -ne $volatile) { $list = @($volatile) }
  if ($list.Count -eq 0) { return @() }
  $live = @()
  $deadline = [DateTime]::UtcNow.AddMilliseconds(6000)
  while ($true) {
    $live = Restore-VolatileIpv4List (Resolve-LiveIfIndex $ifIndex $name) $list $sink
    if ([DateTime]::UtcNow -ge $deadline) { break }
    if (@($live).Count -lt $list.Count) { Start-Sleep -Milliseconds 400; continue }
    # 刚补回来的地址会被后续的重绑再次冲掉，所以过一会儿再确认一次；确认还在才算补回，
    # 否则界面拿到的是“已恢复”的假报。
    Start-Sleep -Milliseconds 700
    $live = Restore-VolatileIpv4List (Resolve-LiveIfIndex $ifIndex $name) $list $sink
    if (@($live).Count -ge $list.Count) { break }
  }
  return @($live)
}

function Wait-AdapterUp([string]$name, [int]$timeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $row = Get-NetAdapter -Name $name -ErrorAction SilentlyContinue
    if ($row -and [string]$row.Status -eq 'Up') { return $row }
    Start-Sleep -Milliseconds 400
  }
  return (Get-NetAdapter -Name $name -ErrorAction SilentlyContinue)
}

# Restart/Disable-NetAdapter 撞上系统 TCP/IP 栈的重绑时能阻塞上百秒，而桥接是常驻
# 单线程进程，跟着等就等于整个应用失去响应。重启交给一次性子引擎进程，主进程只限时
# 等它的结果；即使限时先到，子进程仍会在重启真正完成后补回运行期地址。
function Start-AdapterRebindChild([int]$ifIndex, [string]$name, $volatile) {
  $scriptPath = '' + $script:EngineSelfPath
  if (-not $scriptPath -or -not (Test-Path -LiteralPath $scriptPath)) { return $null }
  $req = [ordered]@{
    id = 1
    method = 'rebindAdapter'
    params = [ordered]@{ ifIndex = $ifIndex; name = $name; volatile = @($volatile) }
  } | ConvertTo-Json -Compress -Depth 6
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = (Get-Process -Id $PID).Path
  $psi.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $false
  # 子引擎把中文按 UTF-8 写到管道，父进程默认用系统 ANSI 代码页解码会变成乱码，
  # 必须显式指定，否则 note 文案在界面上不可读。
  try { $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
  $psi.CreateNoWindow = $true
  try {
    $child = [System.Diagnostics.Process]::Start($psi)
    $child.StandardInput.WriteLine($req)
    $child.StandardInput.Flush()
    # 关掉 stdin，子引擎答完这一笔就会自己退出，不会留下孤儿进程。
    $child.StandardInput.Close()
    return $child
  } catch { throw ('无法启动网卡重启子进程：' + $_.Exception.Message) }
}

function Wait-AdapterRebindChild($child, [int]$budgetMs) {
  $result = [ordered]@{ done = $false; mac = ''; restored = @() }
  if (-not $child) { return $result }
  try {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($budgetMs)
    $task = $child.StandardOutput.ReadLineAsync()
    while ([DateTime]::UtcNow -lt $deadline) {
      if (-not $task.Wait(400)) { continue }
      $line = $task.Result
      if ($null -eq $line) { break }
      $start = $line.IndexOf('{')
      if ($start -gt 0) { $line = $line.Substring($start) }
      $reply = $null
      try { $reply = $line | ConvertFrom-Json } catch { }
      if ($reply -and $reply.ok) {
        $result.done = $true
        $result.mac = [string]$reply.data.mac
        $list = $reply.data.restored
        if ($null -eq $list) { $result.restored = @() } else { $result.restored = @($list) }
        break
      }
      $task = $child.StandardOutput.ReadLineAsync()
    }
  } catch { }
  return $result
}

function Complete-AdapterRebind([int]$ifIndex, [string]$name, $volatile) {
  $row = Get-NetAdapter -InterfaceIndex $ifIndex -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $row -and $name) { $row = Get-NetAdapter -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1 }
  if (-not $row) { throw '找不到要重启的网卡' }
  $targetName = [string]$row.Name
  try { Restart-NetAdapter -Name $targetName -Confirm:$false -ErrorAction Stop } catch {
    try {
      Disable-NetAdapter -Name $targetName -Confirm:$false -ErrorAction Stop
      Start-Sleep -Milliseconds 600
      Enable-NetAdapter -Name $targetName -Confirm:$false -ErrorAction Stop
    } catch { throw ('网卡重启失败：' + $_.Exception.Message) }
  }
  $fresh = Wait-AdapterUp $targetName 60000
  $liveIndex = $ifIndex
  if ($fresh) { $liveIndex = [int]$fresh.ifIndex }
  $restored = Protect-RuntimeBindings $liveIndex $targetName $volatile $null
  $macOut = ''
  if ($fresh -and $fresh.MacAddress) { $macOut = ($fresh.MacAddress -replace ':', '-').ToUpper() }
  return [ordered]@{ mac = $macOut; adapter = $targetName; restored = @($restored) }
}

function Set-AdapterMac([string]$guid, [string]$mac) {
  $guid = ('' + $guid).Trim('{','}')
  $adapter = Get-NetAdapter -ErrorAction Stop | Where-Object { ('' + $_.InterfaceGuid).Trim('{','}') -eq $guid } | Select-Object -First 1
  if (-not $adapter) { throw '找不到目标网卡' }
  $clean = ($mac -replace '[^0-9A-Fa-f]', '').ToUpper()
  if ($clean.Length -ne 12) { throw 'MAC 地址必须为 12 位十六进制字符' }
  $class = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}'
  $target = $null
  Get-ChildItem $class -ErrorAction SilentlyContinue | ForEach-Object {
    $props = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
    if ($props.NetCfgInstanceId -and ('' + $props.NetCfgInstanceId).Trim('{','}') -eq $guid) { $target = $_.PSPath }
  }
  if (-not $target) { throw '无法定位网卡注册表配置（需要管理员权限）' }
  $previous = Get-ItemProperty -Path $target -ErrorAction Stop
  $hadMac = $null -ne $previous.PSObject.Properties['NetworkAddress']
  $previousMac = [string]$previous.NetworkAddress
  Set-ItemProperty -Path $target -Name 'NetworkAddress' -Value $clean -Type String -ErrorAction Stop
  try {
    $volatile = Get-VolatileIpv4List ([int]$adapter.ifIndex)
    $done = Wait-AdapterRebindChild (Start-AdapterRebindChild ([int]$adapter.ifIndex) ([string]$adapter.Name) $volatile) 45000
  } catch {
    if ($hadMac) { Set-ItemProperty -Path $target -Name 'NetworkAddress' -Value $previousMac -Type String -ErrorAction Stop }
    else { Remove-ItemProperty -Path $target -Name 'NetworkAddress' -ErrorAction SilentlyContinue }
    throw
  }
  $macOut = '' + $done.mac
  if (-not $macOut) {
    # 重启还没落地时读到的仍是旧地址，把它当成结果报回去会让界面记下错的值，
    # 所以这里只回报写入注册表的目标值，并交给 note 说明尚未生效。
    $macOut = ($clean -replace '(..)', '$1-').TrimEnd('-')
  }
  $note = ''
  if (-not $done.done) {
    $note = '网卡重启超过 45 秒仍未结束（系统 TCP/IP 栈正在重绑），MAC 与绑定的地址会在重启完成后自动生效，请稍后刷新确认。'
  } elseif (@($done.restored).Count -lt @($volatile).Count) {
    $note = '有 ' + (@($volatile).Count - @($done.restored).Count) + ' 个运行期地址未能自动补回，请重新绑定。'
  }
  return [ordered]@{ mac = $macOut; adapter = $adapter.Name; restored = @($done.restored); pending = (-not $done.done); note = $note }
}

function Restore-AdapterMac([string]$guid) {
  $guid = ('' + $guid).Trim('{','}')
  $adapter = Get-NetAdapter -ErrorAction Stop | Where-Object { ('' + $_.InterfaceGuid).Trim('{','}') -eq $guid } | Select-Object -First 1
  if (-not $adapter) { throw '找不到目标网卡' }
  $class = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}'
  $target = $null
  Get-ChildItem $class -ErrorAction SilentlyContinue | ForEach-Object {
    $props = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
    if ($props.NetCfgInstanceId -and ('' + $props.NetCfgInstanceId).Trim('{','}') -eq $guid) { $target = $_.PSPath }
  }
  if (-not $target) { throw '无法定位网卡注册表配置（需要管理员权限）' }
  Remove-ItemProperty -Path $target -Name 'NetworkAddress' -ErrorAction SilentlyContinue
  $volatile = Get-VolatileIpv4List ([int]$adapter.ifIndex)
  $done = Wait-AdapterRebindChild (Start-AdapterRebindChild ([int]$adapter.ifIndex) ([string]$adapter.Name) $volatile) 45000
  # 还没落地时读到的仍是覆盖值，引擎无法可靠取回出厂 MAC，留空让界面用记录的原始值显示。
  $macOut = '' + $done.mac
  $note = ''
  if (-not $done.done) {
    $note = '网卡重启超过 45 秒仍未结束（系统 TCP/IP 栈正在重绑），恢复的地址与绑定的地址会在重启完成后自动生效，请稍后刷新确认。'
  } elseif (@($done.restored).Count -lt @($volatile).Count) {
    $note = '有 ' + (@($volatile).Count - @($done.restored).Count) + ' 个运行期地址未能自动补回，请重新绑定。'
  }
  return [ordered]@{ mac = $macOut; adapter = $adapter.Name; restored = @($done.restored); pending = (-not $done.done); note = $note }
}

# NTE 上下文是 DWORD（uint32），运行时新增地址的上下文可能大于 2^31，
# 用 [int] 接会被当成负数或直接溢出，导致删除失败。
function Remove-Binding([string]$guid, [int]$ifIndex, [string]$ip, [uint32]$context) {
  if ($ip -match ':') {
    try {
      if ($ifIndex -gt 0) {
        Remove-NetIPAddress -IPAddress $ip -InterfaceIndex $ifIndex -Confirm:$false -ErrorAction Stop
      } else {
        Remove-NetIPAddress -IPAddress $ip -Confirm:$false -ErrorAction Stop
      }
    } catch {
      $detail = $_.Exception.Message
      $hint = if ($detail -match '拒绝访问|Access is denied|权限') { '删除 IPv6 地址失败（需要管理员权限）：' } else { '删除 IPv6 地址失败：' }
      throw ($hint + $detail)
    }
    return [ordered]@{ removed = $true; method = 'Remove-NetIPAddress' }
  }
  $deleteCode = 0
  if ($context -gt 0) {
    $deleteCode = [int][IpopNative]::DeleteIPAddress([uint32]$context)
    if ($deleteCode -eq 0) { return [ordered]@{ removed = $true; method = 'DeleteIPAddress' } }
  }
  $adapter = $null
  try { $adapter = Get-NetAdapter -ErrorAction Stop | Where-Object { [int]$_.ifIndex -eq $ifIndex } | Select-Object -First 1 } catch { }
  $name = $ip
  if ($adapter) { $name = $adapter.Name }
  $output = & netsh.exe interface ipv4 delete address "name=$name" "address=$ip" 2>&1
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    $text = ($output | Out-String).Trim()
    if ($deleteCode -eq 5) {
      throw ('删除地址失败（需要管理员权限）：' + $text)
    }
    if ($deleteCode -ne 0) {
      throw ('删除地址失败（DeleteIPAddress 错误码 ' + $deleteCode + '）：' + $text)
    }
    throw ('删除地址失败：' + $text)
  }
  return [ordered]@{ removed = $true; method = 'netsh' }
}

# COM 口的友好名只能问 Win32_PnPEntity，它是整条枚举里唯一昂贵的一步（首次
# 两三百毫秒，且每次打开串口选择器都要重付）。串口插拔很少发生，所以这里常驻
# 一份描述缓存：端口名用两个廉价来源实时取值，只有端口集合变化、缓存过期或
# 界面按下 force 时才重新查询 PnP。
$script:serialDesc = @{}
$script:serialSignature = $null
$script:serialPnpAt = [datetime]::MinValue
$script:serialPnpOk = $true
$script:serialTtlSeconds = 120
$script:serialRetrySeconds = 300

function Sort-SerialNames($values) {
  return @($values | Sort-Object { try { [int](($_ -replace '[^0-9]', '')) } catch { 999 } })
}

function Get-SerialPortNames {
  $set = @{}
  try {
    foreach ($name in [System.IO.Ports.SerialPort]::GetPortNames()) {
      $key = ([string]$name).Trim().ToUpper()
      if ($key) { $set[$key] = $true }
    }
  } catch { }
  try {
    $map = Get-ItemProperty -Path 'HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM' -ErrorAction Stop
    foreach ($property in $map.PSObject.Properties) {
      $value = ([string]$property.Value).Trim().ToUpper()
      if ($value -match '^COM\d+$') { $set[$value] = $true }
    }
  } catch { }
  return (Sort-SerialNames @($set.Keys))
}

function Get-SerialPortDescriptions {
  $map = @{}
  $devices = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter "ClassGuid='{4d36e978-e325-11ce-bfc1-08002be10318}'" -ErrorAction Stop)
  foreach ($device in $devices) {
    $name = [string]$device.Name
    if ($name -notmatch '\((COM\d+)\)') { continue }
    $port = $Matches[1].ToUpper()
    if (-not $map.ContainsKey($port)) {
      $map[$port] = ($name -replace '\s*\(COM\d+\)\s*', '').Trim()
    }
  }
  return $map
}

function Get-SerialPorts($force) {
  $names = Get-SerialPortNames
  $signature = ($names -join ',')
  $age = ((Get-Date) - $script:serialPnpAt).TotalSeconds
  $refresh = ([bool]$force -or $null -eq $script:serialSignature -or
    $signature -ne $script:serialSignature -or $age -gt $script:serialTtlSeconds)
  if ($refresh -and ($script:serialPnpOk -or $age -gt $script:serialRetrySeconds)) {
    $described = $null
    try { $described = Get-SerialPortDescriptions } catch { }
    $script:serialPnpOk = ($null -ne $described)
    if ($script:serialPnpOk) { $script:serialDesc = $described }
    $script:serialPnpAt = Get-Date
    $script:serialSignature = $signature
  }
  $seen = @{}
  $list = New-Object System.Collections.ArrayList
  foreach ($port in $names) {
    if ($seen.ContainsKey($port)) { continue }
    $seen[$port] = $true
    $text = ''
    if ($script:serialDesc.ContainsKey($port)) { $text = [string]$script:serialDesc[$port] }
    [void]$list.Add([ordered]@{ name = $port; description = $text })
  }
  # PnP 视图是超集：注册表尚未登记的虚拟口（蓝牙 SPP、未就绪的 USB-Serial）
  # 只有友好名可依据，按缓存补进列表，最长 TTL 后自愈。
  if ($script:serialPnpOk) {
    foreach ($port in (Sort-SerialNames @($script:serialDesc.Keys))) {
      if ($seen.ContainsKey($port)) { continue }
      $seen[$port] = $true
      [void]$list.Add([ordered]@{ name = $port; description = [string]$script:serialDesc[$port] })
    }
  }
  return @($list)
}

# 新增地址一律写入系统持久配置（与 netsh add address 同口径），网卡重置或
# 重启后仍然保留；不再走 AddIPAddress 的临时地址。
function Add-PersistentIpv4([int]$ifIndex, [string]$ip, [string]$mask) {
  $prefix = Get-PrefixFromMask $mask
  if ($prefix -le 0 -or $prefix -gt 32 -or (Get-PrefixMask $prefix) -ne $mask) {
    throw ('子网掩码无效：' + $mask)
  }
  try {
    New-NetIPAddress -InterfaceIndex $ifIndex -IPAddress $ip -PrefixLength $prefix -ErrorAction Stop | Out-Null
  } catch {
    $detail = $_.Exception.Message
    if ($detail -match '拒绝访问|Access is denied|权限') { throw ('添加地址失败（需要管理员权限）：' + $detail) }
    if ($detail -match '已存在|already exists|InstanceAlreadyExists') { throw ('地址已存在：' + $ip) }
    throw ('添加地址失败：' + $detail)
  }
}

function Add-AddressList($ifIndex, $items) {
  $added = @()
  $failed = @()
  foreach ($item in @($items)) {
    $address = [string]$item.ip
    $mask = [string]$item.mask
    try {
      Add-PersistentIpv4 ([int]$ifIndex) $address $mask
      $added += [ordered]@{ ip = $address; mask = $mask; context = 0 }
    } catch {
      # 一条地址写入失败不能让整批停止，也不该吞掉其余地址的写入。
      $failed += [ordered]@{ ip = $address; mask = $mask; code = 87; error = $_.Exception.Message }
    }
  }
  return [ordered]@{ added = $added; failed = $failed }
}

# 查自己的地址时不该 blanks：反向 DNS 与 NetBIOS 都要么没服务器要么被防火墙挡住，
# 但接口上这条地址确实属于本机，直接报本机身份才是实话。
function Get-LocalHostIdentity() {
  if ($script:localIdentity) { return $script:localIdentity }
  $identity = [ordered]@{ host = [string]$env:COMPUTERNAME; group = '' }
  try {
    $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cs) { $identity.group = [string]$cs.Domain }
  } catch { }
  $script:localIdentity = $identity
  return $script:localIdentity
}

function Get-LocalIpSet() {
  $set = @{}
  try {
    foreach ($row in @(Get-NetIPAddress -AddressFamily All -ErrorAction SilentlyContinue)) {
      $ip = [string]$row.IPAddress
      $cut = $ip.IndexOf('%')
      if ($cut -gt 0) { $ip = $ip.Substring(0, $cut) }
      if ($ip) { $set[[string]$ip.ToLowerInvariant()] = $true }
    }
  } catch { }
  return $set
}

# 一次 applyConfig 里 WINS/NetBIOS/静态地址/DHCP 都要问同一个
# Win32_NetworkAdapterConfiguration 对象。用引用式 $state 缓存它，整笔事务只查
# 一次 CIM；$state 是哈希表，所以函数内的赋值对调用方可见。
function Get-NetworkConfig($state, $ifIndex) {
  if (-not $state.ContainsKey('cfg')) {
    $cfg = Get-CimInstance -ClassName Win32_NetworkAdapterConfiguration -Filter ('InterfaceIndex=' + [int]$ifIndex) -ErrorAction Stop | Select-Object -First 1
    if (-not $cfg) { throw '找不到网卡配置' }
    $state['cfg'] = $cfg
  }
  return $state['cfg']
}

# EnableStatic 与 SetGateways 是两个独立 CIM 写入。调用前保存持久地址和网关，
# 任一写入抛错/返回失败码都补偿恢复；恢复本身失败必须显式告知，不能假装成功。
function Get-Ipv4StaticSnapshot($cfg) {
  $ips = @($cfg.IPAddress | Where-Object { $_ })
  $masks = @($cfg.IPSubnet | Where-Object { $_ })
  $gateways = @($cfg.DefaultIPGateway | Where-Object { $_ })
  $metrics = @($cfg.GatewayCostMetric)
  $normalizedMetrics = @()
  for ($i = 0; $i -lt $gateways.Count; $i++) {
    if ($i -lt $metrics.Count) { $normalizedMetrics += [uint16]$metrics[$i] }
    else { $normalizedMetrics += [uint16]1 }
  }
  return [ordered]@{
    ips = @($ips); masks = @($masks); gateways = $gateways; metrics = $normalizedMetrics
    ifIndex = [int]$cfg.InterfaceIndex; dhcp = [bool]$cfg.DHCPEnabled
  }
}

function Restore-Ipv4StaticSnapshot($cfg, $snapshot, [bool]$restoreGateways) {
  $errors = @()
  try {
    if ($snapshot.ips.Count -gt 0) {
      if ($snapshot.masks.Count -ne $snapshot.ips.Count) { throw '写入前地址与掩码数量不一致' }
      $result = Invoke-CimMethod -InputObject $cfg -MethodName EnableStatic -Arguments @{
        IPAddress = [string[]]$snapshot.ips; SubnetMask = [string[]]$snapshot.masks
      } -ErrorAction Stop
      if ([int]$result.ReturnValue -gt 1) { throw ('EnableStatic 返回码 ' + $result.ReturnValue) }
    } elseif ($snapshot.dhcp) {
      $result = Invoke-CimMethod -InputObject $cfg -MethodName EnableDHCP -ErrorAction Stop
      if ([int]$result.ReturnValue -gt 1) { throw ('EnableDHCP 返回码 ' + $result.ReturnValue) }
    } else {
      # 原来没有持久地址时才需要清掉 EnableStatic 可能已经写入的新地址。
      Get-NetIPAddress -InterfaceIndex $snapshot.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-NetIPAddress -IPAddress $_.IPAddress -InterfaceIndex $snapshot.ifIndex -Confirm:$false -ErrorAction Stop
      }
    }
  } catch { $errors += ('恢复地址失败：' + $_.Exception.Message) }
  if ($restoreGateways) {
    try {
      $result = Invoke-CimMethod -InputObject $cfg -MethodName SetGateways -Arguments @{
        DefaultIPGateway = [string[]]$snapshot.gateways; GatewayCostMetric = [uint16[]]$snapshot.metrics
      } -ErrorAction Stop
      if ([int]$result.ReturnValue -gt 1) { throw ('SetGateways 返回码 ' + $result.ReturnValue) }
    } catch { $errors += ('恢复网关失败：' + $_.Exception.Message) }
  }
  return $errors
}

function Invoke-ConfigOp($op, $state, $ifIndex) {
  switch ([string]$op.kind) {
    'static' {
      $ips = @()
      $masks = @()
      $seen = @{}
      $duplicates = 0
      foreach ($entry in @($op.entries)) {
        $ip = ([string]$entry.ip).Trim()
        if (-not $ip) { continue }
        # 同一个地址在列表里出现两次（批量绑定起止同值、或用户重复填了一条），
        # EnableStatic 会当成冲突直接返回错误码；按同一意思只提交一次。
        if ($seen.ContainsKey($ip)) { $duplicates += 1; continue }
        $seen[$ip] = $true
        $ips += $ip
        $masks += ([string]$entry.mask).Trim()
      }
      if ($ips.Count -eq 0) { throw '至少需要一个静态地址' }
      $cfg = Get-NetworkConfig $state $ifIndex
      $snapshot = Get-Ipv4StaticSnapshot $cfg
      $gatewayCode = 0
      $gateways = @()
      $metrics = @()
      foreach ($gw in @($op.gateways)) {
        if (-not $gw -or -not $gw.gateway) { continue }
        $gateways += [string]$gw.gateway
        $metric = 0
        if (-not [int]::TryParse([string]$gw.metric, [ref]$metric) -or $metric -lt 0 -or $metric -gt 9999) {
          throw '网关度量必须是 0 到 9999 之间的整数'
        }
        $metrics += [uint16]$metric
      }
      $gatewayAttempted = $false
      try {
        # EnableStatic 替换该接口的持久静态地址列表；先提交完整列表，避免清掉辅助地址。
        $result = Invoke-CimMethod -InputObject $cfg -MethodName EnableStatic -Arguments @{
          IPAddress = [string[]]$ips
          SubnetMask = [string[]]$masks
        } -ErrorAction Stop
        $code = [int]$result.ReturnValue
        if ($code -gt 1) { throw ('设置静态地址失败，返回码 ' + $code) }
        if ($gateways.Count -gt 0) {
          $gatewayAttempted = $true
          $gwResult = Invoke-CimMethod -InputObject $cfg -MethodName SetGateways -Arguments @{
            DefaultIPGateway = [string[]]$gateways
            GatewayCostMetric = [uint16[]]$metrics
          } -ErrorAction Stop
          $gatewayCode = [int]$gwResult.ReturnValue
          if ($gatewayCode -gt 1) { throw ('设置默认网关失败，返回码 ' + $gatewayCode) }
        }
      } catch {
        $failure = $_.Exception.Message
        $rollbackErrors = @(Restore-Ipv4StaticSnapshot $cfg $snapshot $gatewayAttempted)
        if ($rollbackErrors.Count -gt 0) {
          throw ('设置静态地址或网关失败：' + $failure + '；回滚失败：' + ($rollbackErrors -join '；') + '。请立即检查网卡配置。')
        }
        throw ('设置静态地址或网关失败：' + $failure + '；已恢复写入前的地址和网关。')
      }
      return [ordered]@{
        changed = $true
        code = $code
        gatewayCode = $gatewayCode
        duplicates = $duplicates
        rebootRequired = ($code -eq 1 -or $gatewayCode -eq 1)
      }
    }
    'dhcp' {
      $cfg = Get-NetworkConfig $state $ifIndex
      $result = Invoke-CimMethod -InputObject $cfg -MethodName EnableDHCP -ErrorAction Stop
      $code = [int]$result.ReturnValue
      if ($code -gt 1) { throw ('切换 DHCP 失败，返回码 ' + $code) }
      return [ordered]@{ mode = 'dhcp'; code = $code; rebootRequired = ($code -eq 1) }
    }
    'dns' {
      if ($op.auto) {
        Set-DnsClientServerAddress -InterfaceIndex $ifIndex -ResetServerAddresses -ErrorAction Stop
        return [ordered]@{ auto = $true; servers = @() }
      }
      $servers = @()
      foreach ($server in @($op.servers)) {
        $text = ([string]$server).Trim()
        if ($text) { $servers += $text }
      }
      if ($servers.Count -eq 0) { throw '手动 DNS 模式至少需要一个服务器地址' }
      Set-DnsClientServerAddress -InterfaceIndex $ifIndex -ServerAddresses $servers -ErrorAction Stop
      return [ordered]@{ auto = $false; servers = $servers }
    }
    'wins' {
      $cfg = Get-NetworkConfig $state $ifIndex
      $result = Invoke-CimMethod -InputObject $cfg -MethodName SetWINSServer -Arguments @{
        WINSPrimaryServer = [string]$op.primary
        WINSSecondaryServer = [string]$op.secondary
      } -ErrorAction Stop
      if ([int]$result.ReturnValue -ne 0) { throw ('设置 WINS 失败，返回码 ' + $result.ReturnValue) }
      return [ordered]@{ primary = [string]$op.primary; secondary = [string]$op.secondary }
    }
    'metric' {
      $metric = [int]$op.metric
      if ($metric -lt 1 -or $metric -gt 9999) { throw '接口跃点必须在 1 到 9999 之间' }
      Set-NetIPInterface -InterfaceIndex $ifIndex -InterfaceMetric $metric -ErrorAction Stop
      return [ordered]@{ metric = $metric }
    }
    'netbios' {
      $mode = [int]$op.mode
      if ($mode -lt 0 -or $mode -gt 2) { throw 'NetBIOS 模式必须是 0、1 或 2' }
      $cfg = Get-NetworkConfig $state $ifIndex
      $result = Invoke-CimMethod -InputObject $cfg -MethodName SetTcpipNetbios -Arguments @{ TcpipNetbiosOptions = [uint32]$mode } -ErrorAction Stop
      $code = [int]$result.ReturnValue
      if ($code -ne 0) {
        # Server 2019 上 SetTcpipNetbios(0) 返回 100 且不生效；WMI 写的正是
        # NetBT 的 NetbiosOptions，直接写注册表可以完成同一件事。
        $guid = [string]$cfg.SettingID
        if (-not $guid) { throw ('设置 NetBIOS 失败，返回码 ' + $code) }
        $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\NetBT\Parameters\Interfaces\Tcpip_' + $guid
        if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force -ErrorAction Stop | Out-Null }
        Set-ItemProperty -Path $key -Name 'NetbiosOptions' -Value ([int]$mode) -Type DWord -ErrorAction Stop
        $verify = Get-ItemProperty -Path $key -Name 'NetbiosOptions' -ErrorAction SilentlyContinue
        if ($null -eq $verify -or [int]$verify.NetbiosOptions -ne $mode) {
          throw ('设置 NetBIOS 失败，返回码 ' + $code)
        }
        return [ordered]@{ mode = $mode; viaRegistry = $true }
      }
      return [ordered]@{ mode = $mode }
    }
    'suffix' {
      $suffix = ([string]$op.suffix).Trim()
      Set-DnsClient -InterfaceIndex $ifIndex -ConnectionSpecificSuffix $suffix -ErrorAction Stop
      return [ordered]@{ suffix = $suffix }
    }
    'restore' {
      # EnableStatic / EnableDHCP 会清掉登记在册的地址（旧版运行期地址与持久地址
      # 都在内），所以写入完之后要把它们补回，补回后一律是持久配置。先只读一次该
      # 接口的 IPv4 地址，还在的原样保留，不再重复添加。
      $existing = @{}
      try {
        Get-NetIPAddress -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object {
          $existing[([string]$_.IPAddress).ToUpper()] = $true
        }
      } catch { }
      $items = @()
      $skipped = @()
      foreach ($entry in @($op.entries)) {
        $ip = ([string]$entry.ip).Trim()
        if (-not $ip) { continue }
        if ($existing.ContainsKey($ip.ToUpper())) { $skipped += $ip; continue }
        $items += [ordered]@{ ip = $ip; mask = ([string]$entry.mask).Trim() }
      }
      $result = Add-AddressList $ifIndex $items
      return [ordered]@{ added = $result.added; failed = $result.failed; skipped = $skipped }
    }
    default { throw ('未知配置操作：' + $op.kind) }
  }
}

function Invoke-Request($request) {
  switch ($request.method) {
    'snapshot' {
      $routeRows = @()
      $routeRows6 = @()
      try { $routeRows = @(Get-NetRoute -AddressFamily IPv4 -ErrorAction SilentlyContinue) } catch { }
      try { $routeRows6 = @(Get-NetRoute -AddressFamily IPv6 -ErrorAction SilentlyContinue) } catch { }
      $adapters = @(Get-AdapterSnapshot $routeRows $routeRows6)
      $bindings = @(Get-BindingSnapshot $adapters)
      $routes = @(Get-RouteSnapshot $adapters $routeRows $routeRows6)
      $neighbors = @(Get-NeighborSnapshot $adapters)
      $ports = @(Get-PortSnapshot)
      $system = Get-SystemSnapshot -AdapterCount $adapters.Count
      $counters = $null
      try { $counters = ([IpopNative]::GetCounters())[0] } catch { }
      return [ordered]@{
        time = (Get-Date).ToString('o')
        adapters = $adapters
        bindings = $bindings
        routes = $routes
        neighbors = $neighbors
        ports = $ports
        counters = $counters
        system = $system
      }
    }
    'telemetry' { return (Get-TelemetrySnapshot) }
    'ports' { return @(Get-PortSnapshot) }
    'neighbors' { return @(Get-NeighborSnapshot @(Get-AdapterSnapshot)) }
    'idle-trim' {
      # 裁剪只在调用方确认桥接完全空闲时发来（见 WindowsSystem.trim）：交还物理页后
      # 下一次访问要重新缺页，与其它请求并发就等于拖慢它们。回的是空闲期的账，
      # 所以顺带把裁剪前后的工作集带回去，让“内存确实还给了系统”可被核对。
      $before = 0
      $after = 0
      try { $before = [long](Get-Process -Id $PID).WorkingSet64 } catch { }
      try { [GC]::Collect(); [GC]::WaitForPendingFinalizers(); [GC]::Collect() } catch { }
      $ok = $false
      try { $ok = [IpopNative]::TrimWorkingSet() } catch { }
      Start-Sleep -Milliseconds 80
      try { $after = [long](Get-Process -Id $PID).WorkingSet64 } catch { }
      return [ordered]@{ ok = [bool]$ok; beforeBytes = [long]$before; afterBytes = [long]$after }
    }
    'addBinding' {
      $p = $request.params
      if ([string]$p.ip -match ':') {
        $prefix = 64
        if ($null -ne $p.prefixLength) { $prefix = [int]$p.prefixLength }
        if ($prefix -lt 0 -or $prefix -gt 128) { throw 'IPv6 前缀长度必须在 0 到 128 之间' }
        try {
          New-NetIPAddress -InterfaceIndex ([int]$p.ifIndex) -IPAddress ([string]$p.ip) -PrefixLength $prefix -ErrorAction Stop | Out-Null
        } catch {
          throw ('添加 IPv6 地址失败（需要管理员权限或地址已存在）：' + $_.Exception.Message)
        }
        return [ordered]@{ context = 0; ip = [string]$p.ip; ifIndex = [int]$p.ifIndex; prefixLength = $prefix }
      }
      Add-PersistentIpv4 ([int]$p.ifIndex) ([string]$p.ip) ([string]$p.mask)
      return [ordered]@{ context = 0; ip = $p.ip; ifIndex = [int]$p.ifIndex; persistent = $true }
    }
    'addBindings' {
      $p = $request.params
      $items = @()
      if ($null -ne $p.entries) {
        foreach ($entry in @($p.entries)) {
          $items += [ordered]@{ ip = [string]$entry.ip; mask = [string]$entry.mask }
        }
      } else {
        foreach ($ip in @($p.ips)) {
          $items += [ordered]@{ ip = [string]$ip; mask = [string]$p.mask }
        }
      }
      return (Add-AddressList ([int]$p.ifIndex) $items)
    }
    'applyConfig' {
      $p = $request.params
      $ifIndex = [int]$p.ifIndex
      $adapterName = ''
      try { $adapterName = [string](Get-NetAdapter -InterfaceIndex $ifIndex -ErrorAction Stop).Name } catch { }
      # 只有会让接口重绑的写入才需要保护运行期绑定，其余写入保持原来的快路径。
      $guard = $false
      foreach ($probe in @($p.ops)) {
        if (-not $probe) { continue }
        $probeKind = [string]$probe.kind
        if ($probeKind -eq 'static' -or $probeKind -eq 'dhcp' -or $probeKind -eq 'restore') { $guard = $true }
      }
      $volatile = $null
      if ($guard) {
        $volatile = @(Get-VolatileIpv4List $ifIndex)
        # restore 项里还包含已转为持久配置的登记地址：静态/DHCP 写入同样会把它们
        # 冲掉，所以一并纳入守卫，重绑后按持久配置补回。
        $seen = @{}
        foreach ($v in $volatile) { $seen[[string]$v.ip] = $true }
        foreach ($probe in @($p.ops)) {
          if (-not $probe -or [string]$probe.kind -ne 'restore') { continue }
          foreach ($entry in @($probe.entries)) {
            $eip = [string]$entry.ip
            if (-not $eip -or $seen.ContainsKey($eip)) { continue }
            $seen[$eip] = $true
            $volatile += [ordered]@{ ip = $eip; mask = [string]$entry.mask }
          }
        }
      }
      $state = @{}
      $results = @()
      $blocking = @()
      # 一次请求里按顺序执行全部写入：共享同一个 CIM 配置对象，出错的必需项
      # 先记下来，末尾统一报错，这样界面拿到的仍是明确的成功/失败语义。
      foreach ($op in @($p.ops)) {
        if (-not $op) { continue }
        $kind = [string]$op.kind
        try {
          $data = Invoke-ConfigOp $op $state $ifIndex
          $results += [ordered]@{ kind = $kind; required = [bool]$op.required; ok = $true; data = $data }
        } catch {
          $item = [ordered]@{ kind = $kind; required = [bool]$op.required; ok = $false; error = $_.Exception.Message }
          $results += $item
          if ([bool]$op.required) {
            $blocking += $item
            # 必需项失败后不得继续后续写入，尤其不能把 restore 接到一个回滚失败的
            # 半事务后面。失败详情由最终异常返回给调用方。
            break
          }
        }
      }
      $contexts = @{}
      $kept = Protect-RuntimeBindings $ifIndex $adapterName $volatile $contexts
      if ($blocking.Count -gt 0) { throw ([string]$blocking[0].error) }
      $liveIndex = Resolve-LiveIfIndex $ifIndex $adapterName
      $views = @(Get-AdapterSnapshot -OnlyIfIndex $liveIndex)
      $adapter = $null
      if ($views.Count -gt 0) { $adapter = $views[0] }
      $bindingNote = ''
      $wanted = @()
      if ($null -ne $volatile) { $wanted = @($volatile) }
      if ($wanted.Count -gt @($kept).Count) {
        $bindingNote = '有 ' + ($wanted.Count - @($kept).Count) + ' 个运行期绑定地址在接口重绑后未能自动补回，请重新绑定。'
      }
      # 补回来的地址是新建的行，行号（context）和登记在册的旧值不同，界面拿它才能删掉
      # 这条地址，所以这里一并回传，让登记跟着更新。
      $rebound = @()
      foreach ($boundIp in $contexts.Keys) {
        $rebound += [ordered]@{ ip = [string]$boundIp; context = [long]$contexts[[string]$boundIp] }
      }
      return [ordered]@{ results = $results; adapter = $adapter; restoredBindings = @($kept); reboundContexts = $rebound; bindingNote = $bindingNote }
    }
    'removeBinding' {
      $p = $request.params
      return (Remove-Binding $p.guid ([int]$p.ifIndex) $p.ip ([uint32]$p.context))
    }
    'addRoute' {
      $p = $request.params
      if ([string]$p.dest -match ':') {
        $prefix = 64
        if ($null -ne $p.prefixLength) { $prefix = [int]$p.prefixLength }
        if ($prefix -lt 0 -or $prefix -gt 128) { throw 'IPv6 前缀长度必须在 0 到 128 之间' }
        $nextHop = ('' + $p.gateway).Trim()
        # an IPv6 hop always carries a colon, so anything else (empty, the on-link label,
        # or a label mangled in transit) is the link route
        if ($nextHop -notmatch ':') { $nextHop = '::' }
        try {
          New-NetRoute -DestinationPrefix ([string]$p.dest + '/' + $prefix) -InterfaceIndex ([int]$p.ifIndex) -NextHop $nextHop -RouteMetric ([int]$p.metric) -ErrorAction Stop | Out-Null
        } catch {
          throw ('添加 IPv6 路由失败（需要管理员权限）：' + $_.Exception.Message)
        }
        return [ordered]@{ ok = $true }
      }
      $gateway = ('' + $p.gateway).Trim()
      # only a dotted-quad is a gateway; anything else (the empty string, the engine's own
      # on-link label) means a link route, so a mangled label can never reach ParseIp
      if ($gateway -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { $gateway = '0.0.0.0' }
      $prefix = Get-PrefixFromMask ([string]$p.mask)
      $result = [IpopNative]::AddRoute($p.dest, $p.mask, $gateway, [uint32]$p.ifIndex, [int]$p.metric)
      $rc = [int]$result.code
      if ($rc -eq 0) { return [ordered]@{ ok = $true; via = 'CreateIpForwardEntry' } }
      # 权限不足与路由已存在是明确的拒绝原因，直接如实报错，不再走回退。
      if ($rc -eq 5) { throw '添加路由失败：需要管理员权限（请以管理员身份运行 NetDeck 后重试）。' }
      if ($rc -eq 5010) { throw ('该路由已存在于系统路由表中（' + [string]$p.dest + '/' + $prefix + ' 下一跳 ' + $gateway + '），无需重复添加。') }
      $reason = switch ($rc) {
        87 { '下一跳与所选网卡不在同一子网，或目的前缀参数无效' }
        160 { 'Windows 拒绝写入该直连路由条目' }
        default { ('CreateIpForwardEntry 返回错误码 ' + $rc) }
      }
      # CreateIpForwardEntry 从 Windows 8 起会拒绝无网关的直连路由（错误 160），也会对
      # 下一跳不可达的网关路由返回参数无效（错误 87）。NetTCPIP 与 netsh 走的是另一套
      # 路由接口，对同一行往往仍可写入，因此无论有无网关都按可用机制依次回退。
      $fallback = @()
      if (Get-Command New-NetRoute -ErrorAction SilentlyContinue) {
        try {
          New-NetRoute -InterfaceIndex ([int]$p.ifIndex) -DestinationPrefix ([string]$p.dest + '/' + $prefix) `
            -NextHop $gateway -RouteMetric ([int]$p.metric) -PolicyStore ActiveStore -ErrorAction Stop | Out-Null
          return [ordered]@{ ok = $true; via = 'New-NetRoute' }
        } catch { $fallback += ('New-NetRoute: ' + $_.Exception.Message) }
      }
      $netsh = @(netsh.exe interface ipv4 add route ([string]$p.dest + '/' + $prefix) "interface=$($p.ifIndex)" ('nexthop=' + $gateway) 'store=active' 2>&1)
      if ($LASTEXITCODE -eq 0) { return [ordered]@{ ok = $true; via = 'netsh' } }
      $fallback += ('netsh: ' + ((($netsh | Out-String) -replace '[\r\n\t]+', ' ').Trim()))
      $target = if ($gateway -eq '0.0.0.0') { '无网关的直连路由' } else { ('下一跳为 ' + $gateway + ' 的路由') }
      $hint = if ($gateway -eq '0.0.0.0') {
        '请改为填写网关，或换一个属于该网卡子网的目的前缀。'
      } else {
        ('请确认下一跳 ' + $gateway + ' 与所选网卡的 IPv4 地址在同一子网（网关必须能直接从该网卡二层到达），并确认该网卡已启用、目的前缀与其它接口无冲突。')
      }
      throw ('添加' + $target + '失败（原生错误 ' + $rc + '：' + $reason + '）。' + ($fallback -join '；') + ' ' + $hint)
    }
    'deleteRoute' {
      $p = $request.params
      if ([string]$p.dest -match ':') {
        $prefix = 64
        if ($null -ne $p.prefixLength) { $prefix = [int]$p.prefixLength }
        $nextHop = ('' + $p.gateway).Trim()
        # an IPv6 hop always carries a colon, so anything else (empty, the on-link label,
        # or a label mangled in transit) is the link route
        if ($nextHop -notmatch ':') { $nextHop = '::' }
        try {
          Remove-NetRoute -DestinationPrefix ([string]$p.dest + '/' + $prefix) -InterfaceIndex ([int]$p.ifIndex) -NextHop $nextHop -RouteMetric ([uint32]$p.metric) -Confirm:$false -ErrorAction Stop
        } catch {
          throw ('删除 IPv6 路由失败（需要管理员权限）：' + $_.Exception.Message)
        }
        return [ordered]@{ ok = $true }
      }
      $gateway = ('' + $p.gateway).Trim()
      if ($gateway -ne '*' -and $gateway -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { $gateway = '0.0.0.0' }
      $result = [IpopNative]::DeleteRoute($p.dest, $p.mask, $gateway, [uint32]$p.ifIndex, [uint32]$p.metric)
      $rc = [int]$result.code
      if ($rc -ne 0) {
        $message = switch ($rc) {
          5 { '需要管理员权限' }
          default { 'DeleteIpForwardEntry 失败，错误码 ' + $rc }
        }
        throw $message
      }
      if (-not $result.found) { throw '未在系统路由表中找到匹配条目' }
      return [ordered]@{ ok = $true }
    }
    'scanSubnet' {
      $p = $request.params
      $start = [uint32]([IpopNative]::ParseIpHost($p.start))
      $end = [uint32]([IpopNative]::ParseIpHost($p.end))
      if ($end -lt $start) { throw '终止地址必须大于起始地址' }
      $count = [int]($end - $start + 1)
      if ($count -gt 4096) { throw '单次最多扫描 4096 个地址' }
      $strategy = [string]$p.strategy
      $useArp = ($strategy -ne 'icmp')
      $useIcmp = ($strategy -ne 'arp')
      $source = [string]$p.sourceIp
      $found = ([IpopNative]::ScanSubnet($p.start, $count, 32, $useArp, $useIcmp, $source))[0]
      return @($found)
    }
    'resolveHosts' {
      $ips = @($request.params.ips)
      if ($ips.Count -gt 128) { $ips = $ips[0..127] }
      $netbios = $true
      if ($null -ne $request.params.netbios) { $netbios = [bool]$request.params.netbios }
      $budget = 2500
      if ($null -ne $request.params.budgetMs) { $budget = [int]$request.params.budgetMs }
      $rows = [IpopNative]::ResolveHosts([string[]]$ips, $netbios, $budget)
      $local = $null
      $out = @()
      for ($i = 0; $i -lt $ips.Count; $i++) {
        $slot = $rows[$i]
        $ip = [string]$ips[$i]
        $hostName = [string]$slot[0]
        $group = [string]$slot[1]
        if (-not $hostName) {
          if ($null -eq $local) { $local = Get-LocalIpSet }
          if ($local.ContainsKey([string]$ip.ToLowerInvariant())) {
            $identity = Get-LocalHostIdentity
            $hostName = [string]$identity.host
            if (-not $group) { $group = [string]$identity.group }
          }
        }
        $out += [ordered]@{
          ip = $ip
          host = $hostName
          group = $group
          user = [string]$slot[2]
        }
      }
      return @($out)
    }
    'setMac' { return (Set-AdapterMac $request.params.guid $request.params.mac) }
    'restoreMac' { return (Restore-AdapterMac $request.params.guid) }
    # 一次性子引擎进程走这条：网卡重启加运行期地址补回，全部在这一个进程里做完。
    'rebindAdapter' {
      $p = $request.params
      $list = @()
      if ($null -ne $p.volatile) { $list = @($p.volatile) }
      return (Complete-AdapterRebind ([int]$p.ifIndex) ([string]$p.name) $list)
    }
    'ping' {
      $p = $request.params
      $target = [string]$p.target
      # Bracketed IPv6 literals ([fe80::1]) are legal in URLs but not for Ping.
      if ($target -match '^\[.*\]$') { $target = $target.Substring(1, $target.Length - 2) }
      if ($target.Contains(':')) {
        $rows = [IpopNative]::Ping6($target, [int]$p.count, [int]$p.size, [int]$p.timeout, [int]$p.interval)
      } else {
        $rows = [IpopNative]::Ping($target, [int]$p.count, [int]$p.size, [int]$p.timeout, [int]$p.interval)
      }
      # A one-element array is unrolled when a PowerShell function returns it;
      # wrap it so a single echo still reaches the UI as a row, not an object.
      return [ordered]@{ rows = @($rows) }
    }
    'serial.list' { return @(Get-SerialPorts ([bool]$request.params.force)) }
    'interface' {
      # 写入之后只重读受影响的那一个接口，避免为了刷新一条地址就重付整份快照。
      $views = @(Get-AdapterSnapshot -OnlyIfIndex ([int]$request.params.ifIndex))
      if ($views.Count -gt 0) { return $views[0] }
      return $null
    }
    'resolveMac' {
      $mac = [IpopNative]::ScanAddress($request.params.ip)
      return [ordered]@{ mac = $mac }
    }
    default { throw ('未知命令：' + $request.method) }
  }
}

$request = $null
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $response = $null
  try {
    $request = $line | ConvertFrom-Json
    $data = Invoke-Request $request
    $response = [ordered]@{ id = $request.id; ok = $true; data = $data }
  } catch {
    $failedId = $null
    if ($request) { $failedId = $request.id }
    $response = [ordered]@{ id = $failedId; ok = $false; error = $_.Exception.Message; code = $_.FullyQualifiedErrorId }
  }
  try {
    $json = $response | ConvertTo-Json -Depth 14 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
  } catch {
    $fallbackId = $null
    if ($request) { $fallbackId = $request.id }
    $fallback = [ordered]@{ id = $fallbackId; ok = $false; error = 'JSON 序列化失败：' + $_.Exception.Message }
    [Console]::Out.WriteLine(($fallback | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
}
