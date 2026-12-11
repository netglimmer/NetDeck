param(
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$Destination,
  [Parameter(Mandatory = $true)][string]$Log
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$tempZip = $null
function Write-ExtractLog([string]$Message) {
  Add-Content -LiteralPath $Log -Value $Message -Encoding UTF8
}
try {
  Write-ExtractLog ("START source={0} destination={1}" -f $Source, $Destination)
  $sourceStream = [IO.File]::OpenRead($Source)
  try {
    if ($sourceStream.Length -lt 22) { throw 'Installer payload is too small.' }
    $sourceStream.Seek(-22, [IO.SeekOrigin]::End) | Out-Null
    $reader = New-Object IO.BinaryReader($sourceStream)
    $eocd = $reader.ReadBytes(22)
    if ($eocd.Length -ne 22 -or [BitConverter]::ToUInt32($eocd, 0) -ne [uint32]0x06054b50) {
      throw 'Installer payload has no valid ZIP directory.'
    }
    $centralDirectorySize = [BitConverter]::ToUInt32($eocd, 12)
    $centralDirectoryOffset = [BitConverter]::ToUInt32($eocd, 16)
    $eocdOffset = $sourceStream.Length - 22
    $zipOffset = $eocdOffset - [int64]$centralDirectorySize - [int64]$centralDirectoryOffset
    if ($zipOffset -lt 0) { throw 'Installer payload has an invalid ZIP offset.' }
    $sourceStream.Seek($zipOffset, [IO.SeekOrigin]::Begin) | Out-Null
    $localHeader = $reader.ReadBytes(4)
    if ($localHeader.Length -ne 4 -or [BitConverter]::ToUInt32($localHeader, 0) -ne [uint32]0x04034b50) {
      throw 'Installer payload ZIP prefix is invalid.'
    }
    $sourceStream.Seek($zipOffset, [IO.SeekOrigin]::Begin) | Out-Null
    $tempZip = Join-Path ([IO.Path]::GetTempPath()) ('netdeck-payload-' + [Guid]::NewGuid().ToString('N') + '.zip')
    $output = [IO.File]::Create($tempZip)
    try { $sourceStream.CopyTo($output) } finally { $output.Dispose() }
  } finally {
    $sourceStream.Dispose()
  }
  Write-ExtractLog ("PAYLOAD offset={0} temp={1}" -f $zipOffset, $tempZip)
  [IO.Directory]::CreateDirectory($Destination) | Out-Null
  $destinationRoot = [IO.Path]::GetFullPath($Destination).TrimEnd('\') + '\'
  $archive = [IO.Compression.ZipFile]::OpenRead($tempZip)
  try {
    foreach ($entry in $archive.Entries) {
      $target = [IO.Path]::GetFullPath((Join-Path $Destination $entry.FullName))
      if (-not $target.StartsWith($destinationRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw ("ZIP entry escapes destination: {0}" -f $entry.FullName)
      }
      if ($entry.FullName.EndsWith('/')) {
        [IO.Directory]::CreateDirectory($target) | Out-Null
        continue
      }
      [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
      Write-ExtractLog ("EXTRACT {0}" -f $entry.FullName)
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
    }
  } finally {
    $archive.Dispose()
  }
  Write-ExtractLog 'COMPLETE'
} catch {
  $message = $_ | Out-String
  Write-ExtractLog ("ERROR {0}" -f $message)
  [Console]::Error.WriteLine($message)
  exit 1
} finally {
  if ($tempZip -and (Test-Path -LiteralPath $tempZip)) {
    Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
  }
}
