# NetDeck - serial console bridge.
# Opens a real COM port with System.IO.Ports and exchanges base64 lines with
# the Electron main process. This replaces the canned COM demo with an actual
# serial session (115200 8-N-1 by default).

param(
  [Parameter(Mandatory = $true)][string]$Port,
  [int]$Baud = 115200,
  [string]$Parity = 'None',
  [int]$DataBits = 8,
  [string]$StopBits = 'One'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

Add-Type -TypeDefinition @'
using System;
using System.IO.Ports;
using System.Text;
using System.Threading;

public static class IpopSerial
{
    static SerialPort port;
    static readonly object gate = new object();

    static string Quote(string value)
    {
        if (value == null) return "null";
        var sb = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\n') sb.Append("\\n");
            else if (c < ' ') sb.Append(' ');
            else sb.Append(c);
        }
        sb.Append('"');
        return sb.ToString();
    }

    static void Emit(string json)
    {
        lock (gate)
        {
            Console.WriteLine(json);
            Console.Out.Flush();
        }
    }

    public static void Run(string name, int baud, string parityName, int dataBits, string stopName)
    {
        var settings = new SerialPort(name, baud, (Parity)Enum.Parse(typeof(Parity), parityName, true), dataBits, (StopBits)Enum.Parse(typeof(StopBits), stopName, true));
        settings.Handshake = Handshake.None;
        settings.ReadTimeout = 200;
        settings.WriteTimeout = 1500;
        port = settings;
        port.DataReceived += delegate
        {
            try
            {
                int available = port.BytesToRead;
                if (available <= 0) return;
                byte[] buffer = new byte[available];
                int read = port.Read(buffer, 0, available);
                if (read <= 0) return;
                byte[] exact = new byte[read];
                Array.Copy(buffer, exact, read);
                Emit("{\"type\":\"data\",\"data\":\"" + Convert.ToBase64String(exact) + "\"}");
            }
            catch (Exception ex) { Emit("{\"type\":\"error\",\"message\":" + Quote(ex.Message) + "}"); }
        };
        port.Open();
        Emit("{\"type\":\"ready\",\"port\":" + Quote(name) + ",\"baud\":" + baud + "}");
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            if (line == "QUIT") break;
            try
            {
                byte[] data = Convert.FromBase64String(line);
                port.Write(data, 0, data.Length);
                Emit("{\"type\":\"sent\",\"len\":" + data.Length + "}");
            }
            catch (Exception ex) { Emit("{\"type\":\"error\",\"message\":" + Quote(ex.Message) + "}"); }
        }
        try { port.Close(); } catch { }
    }
}
'@

try {
  [IpopSerial]::Run($Port, $Baud, $Parity, $DataBits, $StopBits)
} catch {
  $message = $_.Exception.Message.Replace('\', '\\').Replace('"', '\"').Replace("`r", ' ').Replace("`n", ' ')
  [Console]::Out.WriteLine('{"type":"error","message":"' + $message + '"}')
  [Console]::Out.Flush()
  exit 1
}
