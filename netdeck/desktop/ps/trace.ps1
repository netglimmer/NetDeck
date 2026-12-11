param(
  [Parameter(Mandatory = $true)][string]$Target,
  [int]$MaxHops = 30,
  [int]$Probes = 3,
  [int]$TimeoutMs = 1000,
  [ValidateSet('any', '4', '6')][string]$Family = 'any'
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

function Write-Json($Object) {
  $json = $Object | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine($json)
}

try {
  $addresses = @()
  $parsed = $null
  if ([System.Net.IPAddress]::TryParse($Target, [ref]$parsed)) {
    $addresses = @($parsed)
  } else {
    $addresses = @([System.Net.Dns]::GetHostAddresses($Target))
  }
  if ($Family -eq '4') {
    $addresses = @($addresses | Where-Object { $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork })
  } elseif ($Family -eq '6') {
    $addresses = @($addresses | Where-Object { $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6 })
  }
  if ($addresses.Count -eq 0) {
    Write-Json @{ type = 'error'; message = '目标没有可用的 IPv4/IPv6 地址（或与当前协议栈不匹配）' }
    exit 1
  }
  $dest = $addresses[0]
  if ($Family -eq 'any') {
    $v4 = $addresses | Where-Object { $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork } | Select-Object -First 1
    if ($v4) { $dest = $v4 }
  }
  $familyNumber = 4
  if ($dest.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6) { $familyNumber = 6 }
  Write-Json @{ type = 'resolved'; address = $dest.ToString(); family = $familyNumber; host = $Target }

  $payload = New-Object byte[] 32
  for ($i = 0; $i -lt $payload.Length; $i++) {
    $payload[$i] = [byte](97 + ($i % 26))
  }
  $ping = New-Object System.Net.NetworkInformation.Ping
  try {
    for ($ttl = 1; $ttl -le $MaxHops; $ttl++) {
      $probesOut = @()
      $reached = $false
      for ($i = 0; $i -lt $Probes; $i++) {
        $options = New-Object System.Net.NetworkInformation.PingOptions
        $options.Ttl = $ttl
        $options.DontFragment = $false
        $status = 'timeout'
        $address = ''
        $failure = ''
        $rtt = $null
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        try {
          $reply = $ping.Send($dest, $TimeoutMs, $payload, $options)
          $watch.Stop()
          if ($reply.Address) { $address = $reply.Address.ToString() }
          switch ($reply.Status.ToString()) {
            'Success' {
              $status = 'success'
              if ($address -eq $dest.ToString()) { $reached = $true }
            }
            'TtlExpired' { $status = 'ttl' }
            'TimedOut' { $status = 'timeout' }
            'DestinationHostUnreachable' { $status = 'error'; $failure = '目标主机不可达' }
            'DestinationNetUnreachable' { $status = 'error'; $failure = '目标网络不可达' }
            'DestinationPortUnreachable' { $status = 'error'; $failure = '目标端口不可达' }
            default { $status = 'error'; $failure = $reply.Status.ToString() }
          }
        } catch {
          $watch.Stop()
          $status = 'error'
          $failure = $_.Exception.Message
        }
        if ($status -eq 'success' -or $status -eq 'ttl') {
          $rtt = [math]::Round($watch.Elapsed.TotalMilliseconds, 2)
        }
        $probesOut += @{ status = $status; address = $address; rtt = $rtt; error = $failure }
      }
      Write-Json @{ type = 'hop'; hop = $ttl; probes = $probesOut; reached = $reached }
      if ($reached) { break }
    }
    Write-Json @{ type = 'done' }
  } finally {
    $ping.Dispose()
  }
} catch {
  Write-Json @{ type = 'error'; message = $_.Exception.Message }
  exit 1
}
