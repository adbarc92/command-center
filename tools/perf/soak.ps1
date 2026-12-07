# soak.ps1: the soak run. A test-identifier build of Vantage, on a hidden desktop, hosting long chat
# sessions against a fake `claude`, sampled by monitor.mjs and judged against budgets.json.
#
#   pwsh tools/perf/soak.ps1 -Exe <app.exe> [-Minutes n] [-Port 9343] [-SampleSec 30] [-Dump]
#
# Exit 0: within budget. 1: a budget broken. 2: the run itself was invalid (page not visible, no chat
# events seen, the app reading something other than the scratch data, a port already in use).
# The build must have the identifier com.vantage.perftest (never the owner's): its config is
# written to %APPDATA%\com.vantage.perftest\config.json (the one there is put back afterwards).
# Everything else lives in %TEMP%\vantage-lanes\perf\soak-<time>: CLAUDE_CONFIG_DIR, the project,
# WebView2's user data, the samples and report.txt. -Dump writes heap profiles and a 30 s CPU
# profile a minute before the streaming window ends.
param(
  [Parameter(Mandatory)][string]$Exe,
  [double]$Minutes = 0,
  [int]$Port = 9343,
  [int]$SampleSec = 30,
  [switch]$Dump
)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$budgetsFile = Join-Path $here 'budgets.json'
$budgets = Get-Content $budgetsFile -Raw | ConvertFrom-Json
if ($Minutes -le 0) { $Minutes = $budgets.minutes }
$Exe = (Resolve-Path $Exe).Path

$scratch = Join-Path $env:TEMP "vantage-lanes\perf\soak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
$configDir = Join-Path $scratch 'claude-config'
$project = Join-Path $scratch 'project'
$mon = Join-Path $scratch 'mon'
New-Item -ItemType Directory -Force $configDir, $project, $mon | Out-Null
$report = Join-Path $scratch 'report.txt'
function Say([string]$line) { $l = "$(Get-Date -Format o) $line"; Add-Content $report $l; Write-Host $l }

$appCfgDir = Join-Path $env:APPDATA 'com.vantage.perftest'
$appCfg = Join-Path $appCfgDir 'config.json'
$appCfgBackup = Join-Path $scratch 'perftest-config.backup.json'
$app = $null; $monitor = $null; $tree = @(); $code = 2
$saved = @{}
foreach ($name in 'CLAUDE_CONFIG_DIR', 'WEBVIEW2_USER_DATA_FOLDER', 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', 'PATH', 'FAKE_CLAUDE_RATE', 'FAKE_CLAUDE_DELTAS', 'SOAK_DUMP_FILE') {
  $saved[$name] = [Environment]::GetEnvironmentVariable($name)
}

# The process and all its descendants, by pid. A child must have started after its parent: a
# process whose parent has ended keeps that parent's pid, which Windows may since have given to
# one of ours, and it is not ours.
function Get-Tree([int]$Root) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)
  $born = @{}; foreach ($p in $all) { $born[[int]$p.ProcessId] = $p.CreationDate }
  if (-not $born.ContainsKey($Root)) { return @() }
  $ids = [Collections.Generic.List[int]]::new(); $ids.Add($Root)
  for ($i = 0; $i -lt $ids.Count; $i++) {
    foreach ($p in $all) {
      $id = [int]$p.ProcessId
      if ($p.ParentProcessId -eq $ids[$i] -and $id -ne $Root -and -not $ids.Contains($id) -and $p.CreationDate -ge $born[$ids[$i]]) { $ids.Add($id) }
    }
  }
  $ids
}

try {
  Say "soak: $Exe for $Minutes min, port $Port, samples every $SampleSec s; scratch $scratch"
  # Never drive another app: the port must be free.
  try { Invoke-RestMethod "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 | Out-Null; Say "INVALID something already answers on port $Port"; exit 2 } catch { }

  # Sessions: one long single turn and the rest in turns, in the scratch config dir.
  $ids = node (Join-Path $here 'sessions.mjs') make $configDir $project $budgets.channels $budgets.bigSessionEntries | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or $ids.Count -ne $budgets.channels) { throw 'sessions.mjs failed' }
  $sessionsFile = Join-Path $scratch 'sessions.json'
  @{ project = $project; configDir = $configDir; ids = @($ids) } | ConvertTo-Json | Set-Content $sessionsFile
  Say "sessions: $($ids.Count) ($($budgets.bigSessionEntries) entries in one turn, then $([math]::Floor($budgets.bigSessionEntries / 5)) in turns)"

  # The app's config, in the shape of the owner's but naming only the scratch project.
  New-Item -ItemType Directory -Force $appCfgDir | Out-Null
  if (Test-Path $appCfg) { Copy-Item $appCfg $appCfgBackup }
  $tabs = @($ids | ForEach-Object { "s:$_" })
  [ordered]@{
    version = 1
    workspaces = @(@{ path = $project; name = 'soak'; pinned = $true; hidden = $false })
    profiles = @(@{ id = 'claude'; label = 'Claude Code'; program = 'claude'; newArgs = @('--session-id', '{sessionId}'); resumeArgs = @('--resume', '{sessionId}'); source = 'claude-code' })
    defaultProfileId = 'claude'
    ui = @{ sessions = @{ openTabs = $tabs; selectedTab = $tabs[0] } }
  } | ConvertTo-Json -Depth 8 | Set-Content $appCfg

  $env:CLAUDE_CONFIG_DIR = $configDir
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $scratch 'wv2'
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port --disable-features=CalculateNativeWinOcclusion"
  $env:PATH = "$(Join-Path $here 'fake-claude');$env:PATH"
  if (-not $env:FAKE_CLAUDE_RATE) { $env:FAKE_CLAUDE_RATE = '30' }
  if (-not $env:FAKE_CLAUDE_DELTAS) { $env:FAKE_CLAUDE_DELTAS = '200' }

  . (Join-Path $here 'hidden-desktop.ps1')
  $app = Start-Hidden -Exe $Exe -WorkingDirectory $project
  Say "app pid $($app.Id)"
  $up = $false
  foreach ($i in 1..120) {
    Start-Sleep -Milliseconds 500
    try { if ((Invoke-RestMethod "http://127.0.0.1:$Port/json" -TimeoutSec 2) | Where-Object { $_.type -eq 'page' }) { $up = $true; break } } catch { }
  }
  if (-not $up) { Say 'INVALID the app opened no page on the DevTools port'; exit 2 }
  $browser = Get-Tree $app.Id | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$_" } |
    Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -notmatch '--type=' } | Select-Object -First 1
  if (-not $browser -or $browser.CommandLine -notmatch 'CalculateNativeWinOcclusion') { Say "INVALID WebView2 runs without --disable-features=CalculateNativeWinOcclusion: $($browser.CommandLine)"; exit 2 }

  $monitor = Start-Process node -ArgumentList @((Join-Path $here 'monitor.mjs'), $Port, "`"$mon`"", '--every-sec', $SampleSec, '--gc') -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $scratch 'monitor.out') -RedirectStandardError (Join-Path $scratch 'monitor.err')
  Say "monitor pid $($monitor.Id)"

  if ($Dump) { $env:SOAK_DUMP_FILE = Join-Path $mon 'DUMP' }
  node (Join-Path $here 'soak-drive.mjs') $Port $sessionsFile $Minutes $scratch ([Math]::Max(60, 2 * $SampleSec + 10)) 2>&1 | ForEach-Object { Say "drive: $_" }
  $driveCode = $LASTEXITCODE
  if ($driveCode -ne 0) { Say "INVALID the drive ended with exit $driveCode"; exit 2 }
  # One more sample after the window, so the streaming window's end is covered.
  Start-Sleep -Seconds ($SampleSec + 5)

  if ($Dump) {
    # The drive asked for it a minute before the streaming window ended.
    foreach ($i in 1..60) {
      Start-Sleep -Seconds 5
      if (Select-String -Path (Join-Path $mon 'monitor.log') -Pattern 'dump done' -Quiet) { break }
    }
    Say "dump: $((Get-ChildItem $mon -Filter '*profile' | ForEach-Object Name) -join ', ')"
  }

  node (Join-Path $here 'judge.mjs') (Join-Path $mon 'samples.ndjson') (Join-Path $scratch 'windows.json') $budgetsFile 2>&1 | ForEach-Object { Say "judge: $_" }
  $code = $LASTEXITCODE
} catch {
  Say "INVALID soak failed: $_"
  $code = 2
} finally {
  # The app's tree as it was, by pid and start time (a pid alone may be reused by then).
  if ($app) { $tree = @(Get-Tree $app.Id | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$_" } | ForEach-Object { "$($_.ProcessId)@$($_.CreationDate.Ticks)" }) }
  function Get-Ours { @(Get-CimInstance Win32_Process | Where-Object { $tree -contains "$($_.ProcessId)@$($_.CreationDate.Ticks)" -or ($_.CommandLine -and $_.CommandLine.Contains($scratch)) }) }
  foreach ($p in @($monitor, $app)) { if ($p) { taskkill /T /F /PID $p.Id 2>&1 | Out-Null } }
  # WebView2's children end on their own once their browser has gone; give them 20 s.
  for ($i = 0; $i -lt 20 -and (Get-Ours).Count; $i++) { Start-Sleep -Seconds 1 }
  $left = Get-Ours
  foreach ($p in $left) { Say "left running: $($p.ProcessId) $($p.Name)"; taskkill /T /F /PID $p.ProcessId 2>&1 | Out-Null }
  for ($i = 0; $i -lt 10 -and (Get-Ours).Count; $i++) { Start-Sleep -Seconds 1 }
  $still = Get-Ours
  if ($still.Count) { Say "FAIL $($still.Count) processes of the soak outlived it: $(($still | ForEach-Object { "$($_.ProcessId) $($_.Name)" }) -join ', ')"; if ($code -eq 0) { $code = 1 } }
  else { Say "clean: none of the soak's $($tree.Count) processes is left" }
  if (Test-Path $appCfgBackup) { Copy-Item $appCfgBackup $appCfg -Force }
  foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  Say "exit $code; report $report"
}
exit $code
