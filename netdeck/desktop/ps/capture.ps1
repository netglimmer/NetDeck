# NetDeck - WinPcap/Npcap bridge.
# The original IPOP 4.1 shipped WinPcap (wpcap.dll / packet.dll) and called
# pcap_* directly. This script reuses the same driver API from the installed
# Npcap/WinPcap runtime. If no capture driver is present, a precise error is
# returned instead of silently simulating traffic.

param(
  [ValidateSet('list', 'capture', 'send')]
  [string]$Mode = 'list',
  [string]$Device = '',
  [string]$Filter = '',
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

# Npcap installs wpcap.dll/packet.dll under %SystemRoot%\System32\Npcap on
# current Windows; WinPcap kept them in System32. The DllImport below only
# names the module, so preload it by full path first and add its directory to
# the DLL search path for the dependent packet.dll.
try {
  if (-not ('IpopPcapLoader' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class IpopPcapLoader
{
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool SetDllDirectoryW(string path);
}
'@
  }
  $candidates = @(
    (Join-Path $env:SystemRoot 'System32\Npcap'),
    (Join-Path $env:SystemRoot 'SysWOW64\Npcap'),
    (Join-Path $env:SystemRoot 'System32'),
    (Join-Path $env:SystemRoot 'SysWOW64')
  )
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Npcap') }
  foreach ($dir in $candidates) {
    $dll = Join-Path $dir 'wpcap.dll'
    if (-not (Test-Path -LiteralPath $dll)) { continue }
    [void][IpopPcapLoader]::SetDllDirectoryW($dir)
    # LOAD_WITH_ALTERED_SEARCH_PATH (0x8) also resolves packet.dll next to wpcap.dll
    $handle = [IpopPcapLoader]::LoadLibraryExW($dll, [IntPtr]::Zero, 0x8)
    if ($handle -ne [IntPtr]::Zero) { break }
  }
} catch { }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class IpopPcap
{
    const int PCAP_ERRBUF_SIZE = 256;
    const uint PCAP_NETMASK_UNKNOWN = 0xffffffff;

    [StructLayout(LayoutKind.Sequential)]
    public struct bpf_program
    {
        public uint bf_len;
        public IntPtr bf_insns;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct pcap_if
    {
        public IntPtr next;
        public IntPtr name;
        public IntPtr description;
        public IntPtr addresses;
        public uint flags;
    }

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
    static extern int pcap_findalldevs(out IntPtr alldevs, StringBuilder errbuf);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void pcap_freealldevs(IntPtr alldevs);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
    static extern IntPtr pcap_open_live(string device, int snaplen, int promisc, int to_ms, StringBuilder errbuf);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void pcap_close(IntPtr handle);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
    static extern int pcap_compile(IntPtr handle, out bpf_program program, string filter, int optimize, uint netmask);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int pcap_setfilter(IntPtr handle, ref bpf_program program);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int pcap_freecode(ref bpf_program program);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int pcap_next_ex(IntPtr handle, out IntPtr header, out IntPtr data);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr pcap_geterr(IntPtr handle);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int pcap_sendpacket(IntPtr handle, byte[] data, int size);

    [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void pcap_breakloop(IntPtr handle);

    static string Err(IntPtr handle)
    {
        try { return Marshal.PtrToStringAnsi(pcap_geterr(handle)); } catch { return "unknown"; }
    }

    static string Ascii(IntPtr value)
    {
        return value == IntPtr.Zero ? "" : (Marshal.PtrToStringAnsi(value) ?? "");
    }

    public static object[] ListDevices()
    {
        IntPtr list = IntPtr.Zero;
        var errbuf = new StringBuilder(PCAP_ERRBUF_SIZE);
        int rc = pcap_findalldevs(out list, errbuf);
        if (rc != 0) throw new Exception("pcap_findalldevs 失败：" + errbuf.ToString());
        var rows = new List<object>();
        try
        {
            IntPtr current = list;
            while (current != IntPtr.Zero)
            {
                var item = (pcap_if)Marshal.PtrToStructure(current, typeof(pcap_if));
                rows.Add(new Dictionary<string, object> {
                    { "name", Ascii(item.name) },
                    { "description", Ascii(item.description) },
                    { "loopback", (item.flags & 1) != 0 }
                });
                current = item.next;
            }
        }
        finally { pcap_freealldevs(list); }
        return rows.ToArray();
    }

    public static void Capture(string device, string filter, string outFile, int maxPackets)
    {
        var errbuf = new StringBuilder(PCAP_ERRBUF_SIZE);
        IntPtr handle = pcap_open_live(device, 65535, 1, 250, errbuf);
        if (handle == IntPtr.Zero) throw new Exception("无法打开捕获接口：" + errbuf.ToString());
        // Graceful stop: the parent writes STOP to stdin. pcap_breakloop makes
        // pcap_next_ex return -2 so the pcap file is closed cleanly.
        var stopper = new Thread(() =>
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.Trim().Equals("STOP", StringComparison.OrdinalIgnoreCase))
                    {
                        pcap_breakloop(handle);
                        break;
                    }
                }
            }
            catch { }
        });
        stopper.IsBackground = true;
        stopper.Start();
        try
        {
            if (!string.IsNullOrWhiteSpace(filter))
            {
                bpf_program program;
                int compiled = pcap_compile(handle, out program, filter, 1, PCAP_NETMASK_UNKNOWN);
                if (compiled != 0) throw new Exception("BPF 过滤表达式无效：" + Err(handle));
                try
                {
                    if (pcap_setfilter(handle, ref program) != 0) throw new Exception("pcap_setfilter 失败：" + Err(handle));
                }
                finally { pcap_freecode(ref program); }
            }
            using (var writer = new BinaryWriter(new FileStream(outFile, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), Encoding.ASCII))
            {
                writer.Write((uint)0xa1b2c3d4);
                writer.Write((ushort)2);
                writer.Write((ushort)4);
                writer.Write((int)0);
                writer.Write((uint)0);
                writer.Write((uint)65535);
                writer.Write((uint)1);
                writer.Flush();
                Console.WriteLine("{\"type\":\"ready\",\"file\":" + Quote(outFile) + "}");
                Console.Out.Flush();
                int count = 0;
                while (true)
                {
                    IntPtr header;
                    IntPtr data;
                    int rc = pcap_next_ex(handle, out header, out data);
                    if (rc == 0) continue;
                    if (rc == -2) break;
                    if (rc < 0) throw new Exception("捕获失败：" + Err(handle));
                    uint sec = (uint)Marshal.ReadInt32(header, 0);
                    uint usec = (uint)Marshal.ReadInt32(header, 4);
                    uint caplen = (uint)Marshal.ReadInt32(header, 8);
                    uint origlen = (uint)Marshal.ReadInt32(header, 12);
                    if (caplen == 0 || caplen > 262144) continue;
                    byte[] bytes = new byte[caplen];
                    Marshal.Copy(data, bytes, 0, (int)caplen);
                    writer.Write(sec);
                    writer.Write(usec);
                    writer.Write(caplen);
                    writer.Write(origlen);
                    writer.Write(bytes);
                    count++;
                    writer.Flush();
                    string b64 = Convert.ToBase64String(bytes);
                    Console.WriteLine("{\"type\":\"packet\",\"sec\":" + sec + ",\"usec\":" + usec + ",\"len\":" + origlen + ",\"data\":\"" + b64 + "\"}");
                    Console.Out.Flush();
                    if (maxPackets > 0 && count >= maxPackets) break;
                }
                writer.Flush();
                Console.WriteLine("{\"type\":\"stopped\",\"count\":" + count + "}");
                Console.Out.Flush();
            }
        }
        finally { pcap_close(handle); }
    }

    public static void Send(string device)
    {
        var errbuf = new StringBuilder(PCAP_ERRBUF_SIZE);
        IntPtr handle = pcap_open_live(device, 65535, 0, 100, errbuf);
        if (handle == IntPtr.Zero) throw new Exception("无法打开发送接口：" + errbuf.ToString());
        try
        {
            Console.WriteLine("{\"type\":\"ready\"}");
            Console.Out.Flush();
            string line;
            long sent = 0;
            while ((line = Console.In.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                if (line == "QUIT") break;
                try
                {
                    byte[] frame = Convert.FromBase64String(line);
                    int rc = pcap_sendpacket(handle, frame, frame.Length);
                    if (rc != 0)
                    {
                        Console.WriteLine("{\"type\":\"result\",\"ok\":false,\"error\":" + Quote(Err(handle)) + "}");
                    }
                    else
                    {
                        sent++;
                        Console.WriteLine("{\"type\":\"result\",\"ok\":true,\"len\":" + frame.Length + ",\"sent\":" + sent + "}");
                    }
                }
                catch (Exception ex)
                {
                    Console.WriteLine("{\"type\":\"result\",\"ok\":false,\"error\":" + Quote(ex.Message) + "}");
                }
                Console.Out.Flush();
            }
        }
        finally { pcap_close(handle); }
    }

    public static string Quote(string value)
    {
        if (value == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c < ' ') sb.Append(' ');
            else sb.Append(c);
        }
        sb.Append('"');
        return sb.ToString();
    }
}
'@

function Write-Error-Json([string]$message) {
  # ConvertTo-Json handles quotes/backslashes/control chars and emits \uXXXX
  # for non-ASCII, so the line stays pure ASCII regardless of console codepage.
  $json = @{ type = 'error'; message = $message } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

try {
  switch ($Mode) {
    'list' {
      $rows = [IpopPcap]::ListDevices()
      $devices = @()
      foreach ($row in $rows) {
        $devices += [ordered]@{
          name = '' + $row['name']
          description = '' + $row['description']
          loopback = [bool]$row['loopback']
        }
      }
      $json = @{ type = 'devices'; devices = $devices } | ConvertTo-Json -Depth 4 -Compress
      [Console]::Out.WriteLine($json)
      [Console]::Out.Flush()
    }
    'capture' {
      if (-not $Device) { throw '缺少捕获接口名称' }
      if (-not $Out) { throw '缺少抓包文件路径' }
      [IpopPcap]::Capture($Device, $Filter, $Out, 0)
    }
    'send' {
      if (-not $Device) { throw '缺少发送接口名称' }
      [IpopPcap]::Send($Device)
    }
  }
} catch {
  Write-Error-Json $_.Exception.Message
  exit 1
}
