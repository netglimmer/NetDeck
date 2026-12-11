# NetDeck host information bridge (NetAPI).
#
# Reads one JSON request per line from stdin:
#   { "id": 1, "ips": ["192.168.1.10", ...], "budgetMs": 1000, "concurrency": 32 }
# and writes one JSON response per line:
#   { "id": 1, "ok": true, "data": [ { "ip": "...", "host": "...", ... } ] }
#
# NetWkstaGetInfo(100) returns the remote NetBIOS computer name and the
# workgroup / domain; NetWkstaUserEnum(1) returns the interactive logon user.
# Both use the credentials of the account running NetDeck and require local
# administrator rights on the target, exactly like the original IPOP. Access
# denied is a normal result and is reported as an empty row with its rc code,
# never as a hard failure of the batch.
#
# This is a separate process from system.ps1 on purpose: the main bridge stays
# untouched, and a hang in NetAPI cannot stall normal engine requests.

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

Add-Type -TypeDefinition @'
using System;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public static class NetDeckHostInfo
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WKSTA_INFO_100
    {
        public int platform;
        public string computername;
        public string langroup;
        public int major;
        public int minor;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WKSTA_USER_INFO_1
    {
        public string username;
        public string logondomain;
        public string othdomains;
        public string logonserver;
    }

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int NetWkstaGetInfo(string server, int level, out IntPtr buffer);

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int NetWkstaUserEnum(string server, int level, out IntPtr buffer,
        int prefmaxlen, out int entriesread, out int totalentries, ref int resume);

    [DllImport("netapi32.dll")]
    private static extern int NetApiBufferFree(IntPtr buffer);

    private sealed class OfficeResult
    {
        public string host = "";
        public string group = "";
        public string user = "";
        public int hostRc;
        public int userRc;
        public bool timedOut;
    }

    private static string Clean(string value)
    {
        if (value == null) return "";
        return value.Trim().Trim('\0');
    }

    private static bool PortOpen(string host, int port, int timeoutMs)
    {
        TcpClient client = new TcpClient();
        try
        {
            IAsyncResult ar = client.BeginConnect(host, port, null, null);
            if (!ar.AsyncWaitHandle.WaitOne(timeoutMs)) return false;
            client.EndConnect(ar);
            return true;
        }
        catch { return false; }
        finally { try { client.Close(); } catch { } }
    }

    private static OfficeResult ReadWksta(string server)
    {
        OfficeResult result = new OfficeResult();
        /* NetAPI rides on SMB named pipes. If neither 445 nor 139 answers,
           do not ask: the call would sit in the SMB timeout for ~20 s. */
        if (!PortOpen(server, 445, 400) && !PortOpen(server, 139, 400))
        {
            result.hostRc = -1;
            result.userRc = -1;
            return result;
        }

        IntPtr buffer = IntPtr.Zero;
        int rc = NetWkstaGetInfo(server, 100, out buffer);
        result.hostRc = rc;
        if (rc == 0)
        {
            try
            {
                WKSTA_INFO_100 info = (WKSTA_INFO_100)Marshal.PtrToStructure(buffer, typeof(WKSTA_INFO_100));
                result.host = Clean(info.computername);
                result.group = Clean(info.langroup);
            }
            finally
            {
                if (buffer != IntPtr.Zero) NetApiBufferFree(buffer);
            }

            buffer = IntPtr.Zero;
            int read = 0;
            int total = 0;
            int resume = 0;
            int rcUser = NetWkstaUserEnum(server, 1, out buffer, 65535, out read, out total, ref resume);
            /* ERROR_MORE_DATA with rows present still gives a usable first user. */
            if (rcUser == 234 && read > 0) rcUser = 0;
            result.userRc = rcUser;
            if (rcUser == 0 && buffer != IntPtr.Zero)
            {
                try
                {
                    int size = Marshal.SizeOf(typeof(WKSTA_USER_INFO_1));
                    for (int i = 0; i < read; i++)
                    {
                        IntPtr item = new IntPtr(buffer.ToInt64() + (long)i * size);
                        WKSTA_USER_INFO_1 entry = (WKSTA_USER_INFO_1)Marshal.PtrToStructure(item, typeof(WKSTA_USER_INFO_1));
                        string name = Clean(entry.username);
                        if (name.Length > 0) { result.user = name; break; }
                    }
                }
                finally
                {
                    if (buffer != IntPtr.Zero) NetApiBufferFree(buffer);
                }
            }
            else if (buffer != IntPtr.Zero)
            {
                NetApiBufferFree(buffer);
            }
        }
        return result;
    }

    private static string[] Probe(string server, int timeoutMs)
    {
        Task<OfficeResult> task = Task.Run(() => ReadWksta(server));
        if (!task.Wait(timeoutMs))
        {
            OfficeResult late = new OfficeResult();
            late.hostRc = 258;             // WAIT_TIMEOUT
            late.userRc = 258;
            late.timedOut = true;
            return new string[] { "", "", "", "258", "258", "1" };
        }
        OfficeResult done = task.Result;
        return new string[] {
            done.host, done.group, done.user,
            done.hostRc.ToString(), done.userRc.ToString(),
            done.timedOut ? "1" : "0"
        };
    }

    public static string[][] ProbeAll(string[] servers, int budgetMs, int concurrency)
    {
        string[][] results = new string[servers.Length][];
        int workers = Math.Max(1, Math.Min(32, concurrency));
        /* Each Probe blocks one pool thread while it waits for its budget.
           Give the pool enough threads so Parallel.For cannot starve it. */
        int minWorkers;
        int minIo;
        ThreadPool.GetMinThreads(out minWorkers, out minIo);
        ThreadPool.SetMinThreads(Math.Max(minWorkers, workers * 4 + 8), minIo);
        ParallelOptions options = new ParallelOptions();
        options.MaxDegreeOfParallelism = workers;
        int timeout = Math.Max(250, Math.Min(10000, budgetMs));
        Parallel.For(0, servers.Length, options, i =>
        {
            results[i] = Probe(servers[i], timeout);
        });
        return results;
    }
}
'@

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $response = $null
  $id = $null
  try {
    $request = $line | ConvertFrom-Json
    $id = $request.id
    $ips = @($request.ips)
    if ($ips.Count -gt 128) { $ips = @($ips[0..127]) }
    $budget = 1000
    if ($null -ne $request.budgetMs) { $budget = [int]$request.budgetMs }
    $concurrency = 32
    if ($null -ne $request.concurrency) { $concurrency = [int]$request.concurrency }
    $rows = [NetDeckHostInfo]::ProbeAll([string[]]$ips, $budget, $concurrency)
    $data = @()
    for ($i = 0; $i -lt $ips.Count; $i++) {
      $slot = $rows[$i]
      $data += [ordered]@{
        ip = [string]$ips[$i]
        host = [string]$slot[0]
        group = [string]$slot[1]
        user = [string]$slot[2]
        hostRc = [int]$slot[3]
        userRc = [int]$slot[4]
        timeout = ([string]$slot[5] -eq '1')
      }
    }
    $response = [ordered]@{ id = $id; ok = $true; data = @($data) }
  } catch {
    $response = [ordered]@{ id = $id; ok = $false; error = $_.Exception.Message }
  }
  [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress -Depth 5))
}
