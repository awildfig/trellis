<#
.SYNOPSIS
  Single-file installer for Currents Desk, on Windows.

.DESCRIPTION
  ./install.ps1                    install to %LOCALAPPDATA%\currents-desk and start it at logon
  ./install.ps1 -Prefix D:\currents-desk      install somewhere else
  ./install.ps1 -Port 8790         choose the port
  ./install.ps1 -NoTask            install the files, do not register the logon task
  ./install.ps1 -Uninstall         stop the task, remove the files, keep the data

  Properties that matter, in order:
    1. Idempotent. Running it twice is a repair, not a second install.
    2. Atomic. Files are staged, then swapped by rename; a failed stage changes
       nothing.
    3. Reversible. The previous tree is kept until the new one answers
       /api/health, and is put back if it does not.
    4. Honest. A missing engine, an old Node, or a port already in use is a
       sentence, not a half-installed product.

  No network access, no package manager, no administrator rights: the task runs
  as the current user, at logon.
#>
[CmdletBinding()]
param(
  [string]$Prefix = "",
  [int]$Port = 8790,
  [string]$BindHost = "127.0.0.1",
  [switch]$NoTask,
  [switch]$Uninstall,
  [string]$NodeBin = "node"
)

$ErrorActionPreference = "Stop"
$Brand = if ($env:CURRENTS_BRAND) { $env:CURRENTS_BRAND } else { "currents-desk" }
$DisplayName = if ($env:CURRENTS_DISPLAY_NAME) { $env:CURRENTS_DISPLAY_NAME } else { "Currents Desk" }
if (-not $Prefix) { $Prefix = Join-Path $env:LOCALAPPDATA $Brand }
$App = Join-Path $Prefix "app"
$AppPrev = Join-Path $Prefix "app.prev"
$Data = Join-Path $Prefix "data"
$TaskName = $Brand
$Source = Join-Path $PSScriptRoot "server"

# An existing install records its port next to the app. Use that when the caller
# did not name one, or an uninstall would look on the wrong port and leave the
# old process holding its files.
if (-not $PSBoundParameters.ContainsKey("Port")) {
  $marker = Join-Path $Prefix ".port"
  if (Test-Path $marker) {
    $recorded = (Get-Content $marker -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($recorded -match '^\d+$') { $Port = [int]$recorded }
  }
}

function Say($message) { Write-Host "  $message" }
function Fail($message) { Write-Host ""; Write-Host "[install] $message" -ForegroundColor Red; exit 1 }

function Stop-App {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  # The launcher cds into the install root, so the command line does not carry
  # the path. Find the node that owns our port instead, and only stop a node.
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object {
      $proc = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "node") { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$App*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
}

function Test-Health {
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $answer = Invoke-RestMethod -Uri "http://$BindHost`:$Port/api/health" -TimeoutSec 2
      if ($answer.ok) { return $true }
    } catch { }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Remove-Tree($path) {
  if (-not (Test-Path $path)) { return $true }
  for ($attempt = 0; $attempt -lt 12; $attempt++) {
    try { Remove-Item -Recurse -Force $path -ErrorAction Stop; return $true }
    catch { Start-Sleep -Milliseconds 500 }
  }
  return -not (Test-Path $path)
}

if ($Uninstall) {
  Write-Host "Uninstalling $DisplayName from $Prefix"
  Stop-App
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Say "removed the logon task"
  }
  if (Test-Path $App) {
    if (Remove-Tree $App) { Say "removed $App" }
    else { Say "could not remove ${App}: something is still running from it. Stop it and run -Uninstall again." }
  }
  Remove-Tree $AppPrev | Out-Null
  Remove-Item (Join-Path $Prefix ".port") -ErrorAction SilentlyContinue
  Say "kept $Data (delete it yourself if you mean it: Remove-Item -Recurse '$Data')"
  exit 0
}

Write-Host "Installing $DisplayName"
Write-Host ""

# 1. Preflight
$node = Get-Command $NodeBin -ErrorAction SilentlyContinue
if (-not $node) { Fail "node is not on PATH. Install Node 22.13 or newer and run this again." }
$nodeVersion = & $NodeBin -p "process.versions.node"
& $NodeBin -e "if (!process.getBuiltinModule?.('node:sqlite')?.DatabaseSync) process.exit(1)" 2>$null
if ($LASTEXITCODE -ne 0) { Fail "Node 22.13 or newer with built-in SQLite is required; found $nodeVersion." }

if (-not (Test-Path $Source)) { Fail "the server source is not next to this script (expected $Source)." }
if (-not (Test-Path (Join-Path $Source "src/server.ts"))) { Fail "the server source is incomplete (no src/server.ts)." }

$enginePath = $null
foreach ($candidate in @(
    (Join-Path $PSScriptRoot "engine.exe"),
    (Join-Path $PSScriptRoot "engine/engine.exe"),
    (Join-Path $PSScriptRoot "engine/currents-engine.exe"),
    (Join-Path $PSScriptRoot "engine/bin/engine.exe"))) {
  if (Test-Path $candidate) { $enginePath = $candidate; break }
}

New-Item -ItemType Directory -Force -Path $Prefix, $Data | Out-Null
Set-Content -Path (Join-Path $Prefix ".port") -Value $Port -Encoding ascii

# 2. Stage
$stage = Join-Path $Prefix (".stage." + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -Recurse -Force (Join-Path $Source "*") $stage
foreach ($junk in @("node_modules", "out.log", "err.log", "out2.log", "err2.log")) {
  $path = Join-Path $stage $junk
  if (Test-Path $path) { Remove-Item -Recurse -Force $path }
}
# Test runs leave numbered logs beside the source; they are not part of an install.
Get-ChildItem $stage -Filter "out*.log" -File -ErrorAction SilentlyContinue | Remove-Item -Force
Get-ChildItem $stage -Filter "err*.log" -File -ErrorAction SilentlyContinue | Remove-Item -Force
$uiSource = Join-Path $PSScriptRoot "ui"
if (Test-Path $uiSource) {
  Copy-Item -Recurse -Force $uiSource (Join-Path $stage "ui")
  Say "ui included"
}
if ($enginePath) {
  Copy-Item -Force $enginePath (Join-Path $stage "engine.exe")
  Say "engine included"
} else {
  Say "engine not built yet: the server will run, but trading decisions will refuse"
}

# 3. Swap, keeping the previous tree for rollback
Stop-App
if (Test-Path $App) {
  if (Test-Path $AppPrev) { Remove-Item -Recurse -Force $AppPrev }
  # A just-killed process can hold its directory for a moment; retry rather
  # than fail an otherwise healthy repair.
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    try { Move-Item $App $AppPrev -ErrorAction Stop; break }
    catch { Start-Sleep -Milliseconds 500 }
  }
  if (Test-Path $App) { Fail "could not move the running copy aside; stop $TaskName and run this again." }
}
Move-Item $stage $App
Say "files installed to $App"

# A launcher rather than a long command line in the task, so the environment is
# visible and editable in one file.
$runCmd = Join-Path $App "run.cmd"
$lines = @(
  "@echo off",
  "set PORT=$Port",
  "set HOST=$BindHost",
  "set CURRENTS_DATA=$Data\state.json",
  "cd /d `"$App`""
)
# The engine sits beside the app, not in rebuild/engine where the source default
# looks. Naming it here is the difference between an install that decides and one
# that answers every route while quietly refusing every tick.
if ($enginePath) { $lines += "set CURRENTS_ENGINE_BIN=$App\engine.exe" }
$lines += "`"$($node.Source)`" --experimental-strip-types src\server.ts"
Set-Content -Path $runCmd -Value $lines -Encoding ascii
Say "launcher written to $runCmd"

# 4. Task
$useTask = -not $NoTask
if ($useTask) {
  $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$runCmd`"" -WorkingDirectory $App
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force -Description "$DisplayName local trading desk service" | Out-Null
  Say "logon task registered as $TaskName"
  Start-ScheduledTask -TaskName $TaskName
} else {
  Say "no task requested; start it with `"$runCmd`""
}

# 5. Verify, and roll back if the new tree does not answer
if ($useTask) {
  if (Test-Health) {
    Say "health check passed on http://$BindHost`:$Port"
    if (Test-Path $AppPrev) { Remove-Item -Recurse -Force $AppPrev }
  } else {
    Stop-App
    if (Test-Path $AppPrev) {
      Remove-Item -Recurse -Force $App
      Move-Item $AppPrev $App
      Start-ScheduledTask -TaskName $TaskName
      Fail "the new tree did not answer /api/health; the previous one is back in place"
    }
    Fail "the new tree did not answer /api/health and there was nothing to roll back to"
  }
} else {
  Say "task not started, so no health check was run"
}

Write-Host ""
Write-Host "Done. Data lives in $Data; settings are created on first save."
Write-Host "Open http://$BindHost`:$Port in a browser."
Write-Host "Stop with: Stop-ScheduledTask -TaskName $TaskName"
