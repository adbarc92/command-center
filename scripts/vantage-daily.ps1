#requires -Version 7
# The owner's daily copy of Vantage: build from a worktree, run it, keep the build before it.
# See vantage-daily.md.
param(
    [Parameter(Mandatory, Position = 0)][ValidateSet('build', 'run')][string]$Verb,
    [switch]$Previous,
    # run only: opens the WebView2 DevTools port for tools/perf/monitor.mjs. While open, any local
    # process can drive the app; leave it off unless measuring.
    [int]$DebugPort = 0,
    [string]$Source = (Split-Path $PSScriptRoot -Parent)
)
$ErrorActionPreference = 'Stop'

$base = Join-Path $env:LOCALAPPDATA 'Vantage-daily'
$builds = Join-Path $base 'builds'
$next = Join-Path $builds 'next'
$current = Join-Path $builds 'current'
$old = Join-Path $builds 'previous'

function Invoke-Step([string]$Dir, [string]$Exe, [string[]]$Arguments) {
    Write-Host "> $Exe $Arguments  ($Dir)"
    Push-Location $Dir
    try {
        & $Exe @Arguments
        if ($LASTEXITCODE -ne 0) { throw "$Exe $Arguments failed with exit code $LASTEXITCODE" }
    } finally { Pop-Location }
}

# Rotating moves current and deletes previous, so neither may be in use.
function Assert-NotRunning {
    $exes = @($current, $old) | ForEach-Object { Join-Path $_ 'Vantage.exe' }
    $running = Get-Process -Name Vantage -ErrorAction SilentlyContinue | Where-Object { $_.Path -in $exes }
    if ($running) { throw "Quit Vantage (daily) first, then build again. Running: $($running.Path -join ', ')" }
}

if ($Verb -eq 'run') {
    $exe = Join-Path ($Previous ? $old : $current) 'Vantage.exe'
    if (-not (Test-Path $exe)) { throw "No build at $exe. Run: vantage-daily.ps1 build" }
    # A debug build is a console program. CreateNoWindow hides the console and leaves the app's window
    # alone; Start-Process -WindowStyle Hidden would ask for that window to be hidden too.
    $start = [System.Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.WorkingDirectory = Split-Path $exe
    if ($DebugPort -gt 0) { $start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--remote-debugging-port=$DebugPort" }
    [void][System.Diagnostics.Process]::Start($start)
    return
}

Assert-NotRunning
$ui = Join-Path $Source 'cockpit\ui'
$hostSource = Join-Path $ui 'agent-host'
if (-not (Test-Path (Join-Path $hostSource 'package.json'))) { throw "No agent-host in $Source. Pass -Source <worktree>." }

$env:CARGO_TARGET_DIR = if ($env:VANTAGE_DAILY_TARGET_DIR) {
    $env:VANTAGE_DAILY_TARGET_DIR
} elseif ($env:CARGO_TARGET_DIR) {
    $env:CARGO_TARGET_DIR
} else {
    Join-Path $base 'target'
}
Invoke-Step $ui npm ci
Invoke-Step $ui npx tauri, build, --debug, --no-bundle
Invoke-Step $hostSource npm ci
Invoke-Step $hostSource npm run, build

if (Test-Path $next) { Remove-Item $next -Recurse -Force }
$hostNext = Join-Path $next 'agent-host'
New-Item -ItemType Directory -Force $hostNext | Out-Null
Copy-Item (Join-Path $env:CARGO_TARGET_DIR 'debug\app.exe') (Join-Path $next 'Vantage.exe')
foreach ($item in 'dist', 'package.json', 'package-lock.json') {
    Copy-Item (Join-Path $hostSource $item) $hostNext -Recurse
}
Invoke-Step $hostNext npm ci, --omit=dev

$version = node (Join-Path $hostNext 'dist\main.js') --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+') { throw "Smoke check failed: agent-host --version gave '$version' (exit $LASTEXITCODE)" }
Write-Host "agent-host loads, SDK $version"

Assert-NotRunning
if (Test-Path $current) {
    if (Test-Path $old) { Remove-Item $old -Recurse -Force }
    Rename-Item $current 'previous'
}
Rename-Item $next 'current'
Write-Host "Built $Source into $current"

# The shortcut runs a copy of this script kept beside the builds, so it outlives the worktree (or drive)
# the build came from.
$runner = Join-Path $base 'vantage-daily.ps1'
if ($PSCommandPath -ne $runner) { Copy-Item $PSCommandPath $runner -Force }
$shortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Vantage (daily).lnk'
New-Item -ItemType Directory -Force (Split-Path $shortcut) | Out-Null
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
$link.TargetPath = (Get-Command pwsh).Source
$link.Arguments = "-NoProfile -WindowStyle Hidden -File `"$runner`" run"
$link.IconLocation = "$(Join-Path $current 'Vantage.exe'),0"
$link.Save()
Write-Host "Start menu: $shortcut runs $runner"
