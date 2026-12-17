<#
.SYNOPSIS
  Currents Desk installer for Windows.

.DESCRIPTION
  One command, from anywhere (in PowerShell or the Command Prompt):
    powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/awildfig/trellis/main/rebuild/install.ps1 | iex"

  Or double-click install.cmd in an unpacked release, or from a terminal:
    ./install.ps1                    install to %LOCALAPPDATA%\currents-desk and start it at logon
    ./install.ps1 -Prefix D:\desk    install somewhere else
    ./install.ps1 -Port 8790         choose the port
    ./install.ps1 -NoTask            install the files only; start it with: currents-desk start
    ./install.ps1 -NoOpen            do not open the browser at the end
    ./install.ps1 -Version 1.0.0     install that release instead of the latest
    ./install.ps1 -Uninstall         stop it and remove the program; your data is kept
    ./install.ps1 -Server https://desk.example.com
                                     run it as a server desk with a password, behind your
                                     HTTPS proxy; prints a first sign-in password once

  What it does, in order:
    1. Finds Node 22.13 or newer. If there is none, it downloads Node 22 from
       nodejs.org into the install folder (checksum verified). No Go, no
       compiler, no environment variables, no administrator rights.
    2. When run on its own, it downloads the Windows release from GitHub and
       checks it against the published SHA-256 list.
    3. Copies the program into place next to the old one, swaps them, starts it,
       and puts the old one back if the new one does not answer.
    4. Registers a task that starts it, hidden, every time you log in.
    5. Adds the currents-desk command to your PATH: start, stop, status, open,
       logs, update, backup, uninstall.
#>
[CmdletBinding()]
param(
  [string]$Prefix = "",
  [int]$Port = 0,
  [string]$BindHost = "",
  [switch]$NoTask,
  [switch]$NoOpen,
  [switch]$Uninstall,
  [switch]$Download,
  [string]$Version = "",
  [string]$Server = "",
  [switch]$InsecureHttp
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$DisplayName = "Currents Desk"
$TaskName = "currents-desk"
$Repo = if ($env:CURRENTS_REPO) { $env:CURRENTS_REPO } else { "awildfig/trellis" }
$Here = $PSScriptRoot
$Piped = -not $Here
if (-not $Prefix) { $Prefix = Join-Path $env:LOCALAPPDATA "currents-desk" }
$App = Join-Path $Prefix "app"
$AppPrev = Join-Path $Prefix "app.prev"
$Data = Join-Path $Prefix "data"
$Logs = Join-Path $Prefix "logs"
$Bin = Join-Path $Prefix "bin"
$EnvFile = Join-Path $Prefix "desk.env"

function Say($message) { Write-Host "  $message" }
function Fail($message) {
  Write-Host ""
  Write-Host "[install] $message" -ForegroundColor Red
  # Piped into iex, exit would close the window the person typed into.
  if ($Piped) { break } else { exit 1 }
}

function Read-DeskEnv {
  $values = @{}
  if (Test-Path $EnvFile) {
    foreach ($line in Get-Content $EnvFile) {
      if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
      $key, $value = $line -split '=', 2
      $values[$key.Trim()] = $value
    }
  }
  return $values
}

$previous = Read-DeskEnv
if (-not $Server -and $previous.CURRENTS_PUBLIC_ORIGIN) { $Server = $previous.CURRENTS_PUBLIC_ORIGIN }
if (-not $InsecureHttp -and $previous.CURRENTS_ALLOW_INSECURE_HTTP -eq "1") { $InsecureHttp = $true }
$Server = $Server.TrimEnd('/')
if ($Server -and $Server -notmatch '^https://' -and -not ($Server -match '^http://' -and $InsecureHttp)) {
  Write-Host "[install] -Server needs the full https:// address people will open (or -InsecureHttp on a private network)." -ForegroundColor Red
  if ($Piped) { return } else { exit 1 }
}
if (-not $BindHost) { $BindHost = if ($previous.HOST) { $previous.HOST } else { "127.0.0.1" } }
# The health check asks this machine; "any address" binds are reached on loopback.
$ProbeHost = if ($BindHost -in @("0.0.0.0", "::", "[::]")) { "127.0.0.1" } else { $BindHost }
if ($Port -eq 0) { $Port = if ($previous.PORT -match '^\d+$') { [int]$previous.PORT } else { 8790 } }

function Get-File($url, $path) {
  Invoke-WebRequest -Uri $url -OutFile $path -UseBasicParsing
}

function Test-Checksum($file, $sumsFile, $name) {
  $want = $null
  foreach ($line in Get-Content $sumsFile) {
    $parts = $line -split '\s+', 2
    if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $name) { $want = $parts[0].ToLower(); break }
  }
  if (-not $want) { Fail "$name is not in the published checksum list, so it cannot be trusted." }
  $got = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { Fail "$name did not match its published checksum (expected $want, got $got). Nothing was installed." }
}

function Stop-Desk {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  $ports = @($Port)
  if ($previous.PORT -match '^\d+$') { $ports += [int]$previous.PORT }
  foreach ($p in ($ports | Select-Object -Unique)) {
    Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
      $proc = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "node") { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    }
  }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$App*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
}

function Test-Health {
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $answer = Invoke-RestMethod -Uri "http://$ProbeHost`:$Port/api/health" -TimeoutSec 2 -UseBasicParsing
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

function Set-UserPath([string]$dir, [bool]$add) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @(); if ($current) { $parts = $current -split ';' | Where-Object { $_ -and $_ -ne $dir } }
  if ($add) { $parts += $dir }
  [Environment]::SetEnvironmentVariable("Path", ($parts -join ';'), "User")
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
if ($Uninstall) {
  Write-Host "Removing $DisplayName from $Prefix"
  Stop-Desk
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Say "removed the logon task"
  }
  Set-UserPath $Bin $false
  $ok = $true
  foreach ($path in @($App, $AppPrev, (Join-Path $Prefix "node"))) { if (-not (Remove-Tree $path)) { $ok = $false } }
  Remove-Item $EnvFile -ErrorAction SilentlyContinue
  if ($env:CURRENTS_DESK_SELF_UNINSTALL) {
    # Started by `currents-desk uninstall`: cmd.exe is still reading
    # currents-desk.cmd from that folder, so remove it a moment after it exits.
    Start-Process cmd.exe -WindowStyle Hidden -ArgumentList "/c ping -n 4 127.0.0.1 >nul & rmdir /s /q `"$Bin`""
  } else {
    Remove-Tree $Bin | Out-Null
  }
  if ($ok) { Say "removed the program" } else { Say "some files are still in use; close anything using $Prefix and run this again" }
  Say "kept your data in $Data (it holds your settings and encrypted keys)"
  Say "to delete that too: Remove-Item -Recurse '$Data'"
  return
}

# ---------------------------------------------------------------------------
# Download mode: fetch the Windows release and run its installer
# ---------------------------------------------------------------------------
if ($Download -or $Piped -or -not (Test-Path (Join-Path $Here "server/src/server.ts"))) {
  $asset = "currents-desk-windows-x64.zip"
  $base = if ($env:CURRENTS_RELEASE_BASE) { $env:CURRENTS_RELEASE_BASE } elseif ($Version) { "https://github.com/$Repo/releases/download/v$($Version.TrimStart('v'))" } else { "https://github.com/$Repo/releases/latest/download" }
  Write-Host "Downloading $DisplayName $Version for Windows"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("currents-desk-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    try { Get-File "$base/SHA256SUMS.txt" (Join-Path $tmp "SHA256SUMS.txt") }
    catch { Fail "Could not reach the release on GitHub ($base). If no release has been published yet, see 'Running from source' in the README." }
    try { Get-File "$base/$asset" (Join-Path $tmp $asset) } catch { Fail "Could not download $asset from $base." }
    Test-Checksum (Join-Path $tmp $asset) (Join-Path $tmp "SHA256SUMS.txt") $asset
    Say "checksum verified"
    Expand-Archive -Path (Join-Path $tmp $asset) -DestinationPath (Join-Path $tmp "x") -Force
    $inner = Join-Path $tmp "x/install.ps1"
    if (-not (Test-Path $inner)) { Fail "The downloaded archive has no installer in it." }
    $forward = @{ Prefix = $Prefix; Port = $Port; BindHost = $BindHost }
    if ($NoTask) { $forward.NoTask = $true }
    if ($NoOpen) { $forward.NoOpen = $true }
    if ($Server) { $forward.Server = $Server }
    if ($InsecureHttp) { $forward.InsecureHttp = $true }
    & $inner @forward
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
  return
}

# ---------------------------------------------------------------------------
# Local install, from the folder this script is in
# ---------------------------------------------------------------------------
$Source = Join-Path $Here "server"
$DeskVersion = if (Test-Path (Join-Path $Here "VERSION")) { (Get-Content (Join-Path $Here "VERSION") | Select-Object -First 1).Trim() }
  else { (Get-Content (Join-Path $Source "package.json") -Raw | ConvertFrom-Json).version }
Write-Host "Installing $DisplayName $DeskVersion"
Write-Host ""
New-Item -ItemType Directory -Force -Path $Prefix, $Data, $Logs, $Bin | Out-Null

# 1. Node ---------------------------------------------------------------------
$nodeCheck = "const [a,b]=process.versions.node.split('.').map(Number);process.exit((a>22||(a===22&&b>=13))&&process.getBuiltinModule?.('node:sqlite')?.DatabaseSync?0:1)"
function Test-Node($path) {
  if (-not $path -or -not (Test-Path $path)) { return $false }
  & $path -e $nodeCheck 2>$null | Out-Null
  return $LASTEXITCODE -eq 0
}
$NodeBin = $null
$onPath = (Get-Command node -ErrorAction SilentlyContinue).Source
foreach ($candidate in @($env:CURRENTS_NODE, (Join-Path $Prefix "node/node.exe"), $onPath)) {
  if (Test-Node $candidate) { $NodeBin = $candidate; break }
}
if (-not $NodeBin) {
  Say "no Node 22.13 or newer found: downloading Node 22 for this install only"
  $nodeBase = "https://nodejs.org/dist/latest-v22.x"
  $ntmp = Join-Path ([IO.Path]::GetTempPath()) ("currents-node-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $ntmp | Out-Null
  try {
    try { Get-File "$nodeBase/SHASUMS256.txt" (Join-Path $ntmp "SHASUMS256.txt") } catch { Fail "Could not reach nodejs.org to download Node." }
    $zipName = (Get-Content (Join-Path $ntmp "SHASUMS256.txt") | ForEach-Object { ($_ -split '\s+')[1] } |
      Where-Object { $_ -match '^node-v[\d.]+-win-x64\.zip$' } | Select-Object -First 1)
    if (-not $zipName) { Fail "nodejs.org has no Node 22 build for Windows x64." }
    Get-File "$nodeBase/$zipName" (Join-Path $ntmp $zipName)
    Test-Checksum (Join-Path $ntmp $zipName) (Join-Path $ntmp "SHASUMS256.txt") $zipName
    Expand-Archive -Path (Join-Path $ntmp $zipName) -DestinationPath $ntmp -Force
    $nodeDir = Join-Path $Prefix "node"
    Remove-Tree $nodeDir | Out-Null
    Move-Item (Join-Path $ntmp ($zipName -replace '\.zip$', '')) $nodeDir
  } finally {
    Remove-Item -Recurse -Force $ntmp -ErrorAction SilentlyContinue
  }
  $NodeBin = Join-Path $Prefix "node/node.exe"
  if (-not (Test-Node $NodeBin)) { Fail "The downloaded Node does not run on this computer." }
  Say "Node $(& $NodeBin --version) installed in $(Join-Path $Prefix 'node')"
} else {
  Say "using Node $(& $NodeBin --version) at $NodeBin"
}
& $NodeBin -e "process.exit(process.features.typescript ? 0 : 1)" 2>$null | Out-Null
$NodeFlags = if ($LASTEXITCODE -eq 0) { "--disable-warning=ExperimentalWarning" } else { "--disable-warning=ExperimentalWarning --experimental-strip-types" }

# 2. The engine ---------------------------------------------------------------
$enginePath = $null
foreach ($candidate in @((Join-Path $Here "engine.exe"), (Join-Path $Here "engine/currents-engine.exe"), (Join-Path $Here "engine/bin/engine.exe"))) {
  if (Test-Path $candidate -PathType Leaf) { $enginePath = $candidate; break }
}
if (-not $enginePath -and (Test-Path (Join-Path $Here "engine/go.mod")) -and (Get-Command go -ErrorAction SilentlyContinue)) {
  Say "building the engine from source with Go"
  Push-Location (Join-Path $Here "engine")
  try { $env:CGO_ENABLED = "0"; & go build -trimpath -o currents-engine.exe . } finally { Pop-Location }
  if ($LASTEXITCODE -eq 0) { $enginePath = Join-Path $Here "engine/currents-engine.exe" }
}
if (-not $enginePath) { Fail "There is no engine next to the installer. Use the one-line install in the README, which downloads it, or install Go 1.24 and run this again from a checkout." }

# 3. Stage --------------------------------------------------------------------
$stage = Join-Path $Prefix (".stage." + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -Recurse $Source (Join-Path $stage "server")
Copy-Item -Recurse (Join-Path $Here "ui") (Join-Path $stage "ui")
foreach ($junk in @("server/node_modules", "server/data", "server/test", "ui/test")) {
  $path = Join-Path $stage $junk
  if (Test-Path $path) { Remove-Item -Recurse -Force $path }
}
Get-ChildItem $stage -Recurse -Filter "*.log" -File -ErrorAction SilentlyContinue | Remove-Item -Force
Copy-Item $enginePath (Join-Path $stage "currents-engine.exe")
Set-Content -Path (Join-Path $stage "VERSION") -Value $DeskVersion -Encoding ascii
foreach ($file in @("install.ps1", "currents-desk.ps1", "currents-desk.cmd")) { Copy-Item (Join-Path $Here $file) (Join-Path $stage $file) }
Say "program files ready"

# 4. Data: one file name everywhere (desk.json). Earlier installers called it state.json.
$oldData = Join-Path $Data "state.json"; $newData = Join-Path $Data "desk.json"
if ((Test-Path $oldData) -and -not (Test-Path $newData)) {
  Move-Item $oldData $newData
  Say "moved your existing settings from state.json to desk.json"
}

# The secret that seals exchange keys on disk. Made once and kept with the data,
# so an update or reinstall can still open keys saved earlier. Never printed.
$secretFile = Join-Path $Data "install.secret"
if (-not (Test-Path $secretFile) -or (Get-Item $secretFile).Length -eq 0) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [IO.File]::WriteAllText($secretFile, (($bytes | ForEach-Object { $_.ToString("x2") }) -join ""))
  # Only this Windows account may read it.
  $acl = Get-Acl $secretFile
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.WindowsIdentity]::GetCurrent().Name, "FullControl", "Allow")))
  Set-Acl $secretFile $acl
  Say "created the secret that protects your saved exchange keys"
}

# 5. Swap, keeping the previous copy until the new one answers
Stop-Desk
if (Test-Path $App) {
  Remove-Tree $AppPrev | Out-Null
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    try { Move-Item $App $AppPrev -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if (Test-Path $App) { Remove-Tree $stage | Out-Null; Fail "Could not move the running copy aside. Run: currents-desk stop, then this again." }
}
Move-Item $stage $App
foreach ($file in @("install.ps1", "currents-desk.ps1", "currents-desk.cmd")) { Copy-Item -Force (Join-Path $App $file) (Join-Path $Bin $file) }

$kind = if ($NoTask) { "none" } else { "task" }
@(
  "# Written by the installer. Edit PORT here and run: currents-desk restart",
  "PORT=$Port",
  "HOST=$BindHost",
  "CURRENTS_DATA=$newData",
  "CURRENTS_ENGINE_BIN=$(Join-Path $App 'currents-engine.exe')",
  "CURRENTS_VERSION=$DeskVersion",
  "NODE_BIN=$NodeBin",
  "NODE_FLAGS=$NodeFlags",
  "APP=$App",
  "LOGS=$Logs",
  "SERVICE=$kind",
  "REPO=$Repo"
) | Set-Content -Path $EnvFile -Encoding ascii
$firstPassword = $null
if ($Server) {
  Add-Content -Path $EnvFile -Value "CURRENTS_PUBLIC_ORIGIN=$Server" -Encoding ascii
  if ($InsecureHttp) { Add-Content -Path $EnvFile -Value "CURRENTS_ALLOW_INSECURE_HTTP=1" -Encoding ascii }
  if (-not (Test-Path (Join-Path $Data "login.hash"))) {
    $env:CURRENTS_DATA = $newData
    $firstPassword = & $NodeBin @($NodeFlags -split ' ') (Join-Path $App "server\src\set-password.ts") --random
    Remove-Item Env:CURRENTS_DATA
  }
}

# 6. Start at logon, hidden --------------------------------------------------
$deskPs1 = Join-Path $Bin "currents-desk.ps1"
if ($kind -eq "task") {
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$deskPs1`" run" -WorkingDirectory $App
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force -Description "$DisplayName, your local trading desk" | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Say "starts, hidden, every time you log in (task: $TaskName)"
} elseif (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

# 7. The currents-desk command on PATH ---------------------------------------
Set-UserPath $Bin $true
Say "added the currents-desk command (open a new terminal window to use it)"

# 8. Check it answers; roll back if not --------------------------------------
$url = "http://$BindHost`:$Port"
if ($kind -eq "none") {
  Remove-Tree $AppPrev | Out-Null
  Write-Host ""
  Write-Host "Installed, not started. Start it with: currents-desk start"
  if ($firstPassword) { Write-Host "  Sign-in password: $firstPassword  (shown only this once; change it with: currents-desk password)" }
  return
}
if (Test-Health) {
  Remove-Tree $AppPrev | Out-Null
  Say "running and answering on $url"
} else {
  Stop-Desk
  if (Test-Path $AppPrev) {
    Remove-Tree $App | Out-Null
    Move-Item $AppPrev $App
    Start-ScheduledTask -TaskName $TaskName
    Fail "The new version did not start, so the previous one is back in place. The log is in $Logs."
  }
  Fail "It did not start. The log is in $Logs (or run: currents-desk logs)."
}

Write-Host ""
Write-Host "Done. $DisplayName is running at $url"
if ($Server) {
  Write-Host "People open it at $Server and sign in with its password."
  if ($firstPassword) { Write-Host "  Sign-in password: $firstPassword  (shown only this once; change it with: currents-desk password)" }
}
Write-Host ""
Write-Host "  Your settings and encrypted keys live in $Data"
Write-Host "  currents-desk status | stop | start | open | logs | update | backup | uninstall"
if (-not $NoOpen -and -not $Server) { Start-Process $url -ErrorAction SilentlyContinue }
