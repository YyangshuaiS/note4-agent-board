$port = 8790
$cfgPath = Join-Path $PSScriptRoot 'config.json'
if (Test-Path $cfgPath) {
  try {
    $cfg = Get-Content -Path $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg -and $cfg.port) {
      $parsedPort = 0
      if ([int]::TryParse([string]$cfg.port, [ref]$parsedPort) -and $parsedPort -gt 0) {
        $port = $parsedPort
      }
    }
  } catch {}
}

$normRoot = $PSScriptRoot.Replace('/', '\').TrimEnd('\').ToLowerInvariant()
$normRootWithSep = $normRoot + '\'
$nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)
$stoppedIds = @{}

# 1. 通过 cache\server.pid 精准停止本项目进程
$pidFile = Join-Path $PSScriptRoot 'cache\server.pid'
if (Test-Path $pidFile) {
  try {
    $rawPid = (Get-Content -Path $pidFile -Raw -ErrorAction Stop).Trim()
    $targetPid = 0
    if ([int]::TryParse($rawPid, [ref]$targetPid) -and $targetPid -gt 0) {
      $match = $nodeProcs | Where-Object { $_.ProcessId -eq $targetPid -and $_.CommandLine -and ([string]$_.CommandLine).ToLowerInvariant().Contains('server.mjs') }
      if ($match) {
        Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue
        $stoppedIds[$targetPid] = $true
      }
    }
  } catch {}
}

# 2. 匹配命令行包含本项目目录且包含 server.mjs 的 node.exe
foreach ($proc in $nodeProcs) {
  if ($stoppedIds.ContainsKey($proc.ProcessId)) { continue }
  $cmd = [string]$proc.CommandLine
  if (-not $cmd) { continue }
  $normCmd = $cmd.Replace('/', '\').ToLowerInvariant()
  if ($normCmd.Contains($normRootWithSep) -and $normCmd.Contains('server.mjs')) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    $stoppedIds[$proc.ProcessId] = $true
  }
}

# 3. 兜底检查监听本服务端口的进程（兼容旧版相对路径 node server.mjs）
$conns = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
foreach ($conn in $conns) {
  $ownerPid = [int]$conn.OwningProcess
  if ($ownerPid -le 0 -or $stoppedIds.ContainsKey($ownerPid)) { continue }
  $proc = $nodeProcs | Where-Object { $_.ProcessId -eq $ownerPid } | Select-Object -First 1
  if ($proc -and $proc.CommandLine -and ([string]$proc.CommandLine).ToLowerInvariant().Contains('server.mjs')) {
    Stop-Process -Id $ownerPid -Force -ErrorAction SilentlyContinue
    $stoppedIds[$ownerPid] = $true
  }
}

Start-Sleep -Seconds 1
$vbs = Join-Path $PSScriptRoot 'start-board.vbs'
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "wscript.exe `"$vbs`"" } | Out-Null
Start-Sleep -Seconds 3
(Invoke-WebRequest "http://127.0.0.1:$port/health" -UseBasicParsing).Content
