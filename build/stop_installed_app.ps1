param([Parameter(Mandatory = $true)][string]$TargetExe, [string]$LogPath)

$ErrorActionPreference = 'Stop'

function Write-StopLog([string]$Message) {
  if ($LogPath) { Add-Content -LiteralPath $LogPath -Value $Message -Encoding UTF8 }
}

function Get-EquivalentExePath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
  $fullPath = [IO.Path]::GetFullPath($Path)
  try { return [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $fullPath -ErrorAction Stop).Path) } catch { return $fullPath }
}

$targetPath = Get-EquivalentExePath $TargetExe

function Get-TargetProcesses {
  @(Get-CimInstance Win32_Process -Filter "Name='NetDeck.exe'" -ErrorAction Stop | Where-Object { (Get-EquivalentExePath $_.ExecutablePath) -ieq $targetPath })
}

Write-StopLog "TARGET=$TargetExe"
$observed = @(Get-CimInstance Win32_Process -Filter "Name='NetDeck.exe'" -ErrorAction Stop)
foreach ($process in $observed) { Write-StopLog "OBSERVED id=$($process.ProcessId) path=$($process.ExecutablePath) match=$((Get-EquivalentExePath $process.ExecutablePath) -ieq $targetPath)" }
$initial = @($observed | Where-Object { (Get-EquivalentExePath $_.ExecutablePath) -ieq $targetPath })
Write-StopLog "INITIAL_COUNT=$($initial.Count)"
if ($initial.Count -eq 0) { exit 0 }

$targetIds = @($initial | ForEach-Object { $_.ProcessId })
$rootIds = @($initial | Where-Object { $targetIds -notcontains $_.ParentProcessId } | ForEach-Object { $_.ProcessId })
Write-StopLog "ROOT_IDS=$($rootIds -join ',')"
$taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
foreach ($processId in $rootIds) {
  & $taskkill /F /T /PID $processId 2>$null | Out-Null
  Write-StopLog "TASKKILL id=$processId exit=$LASTEXITCODE"
}

$deadline = (Get-Date).AddSeconds(10)
do {
  $remaining = @(Get-TargetProcesses)
  if ($remaining.Count -eq 0) { Write-StopLog 'EXIT=0'; exit 0 }
  Start-Sleep -Milliseconds 200
} while ((Get-Date) -lt $deadline)

foreach ($process in $remaining) {
  & $taskkill /F /PID $process.ProcessId 2>$null | Out-Null
}
$deadline = (Get-Date).AddSeconds(5)
do {
  $remaining = @(Get-TargetProcesses)
  if ($remaining.Count -eq 0) { Write-StopLog 'EXIT=0'; exit 0 }
  Start-Sleep -Milliseconds 200
} while ((Get-Date) -lt $deadline)

[Console]::Error.WriteLine('NetDeck processes are still running: ' + ($remaining.ProcessId -join ', '))
Write-StopLog "EXIT=1 remaining=$($remaining.ProcessId -join ',')"
exit 1
