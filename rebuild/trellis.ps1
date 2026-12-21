<#
.SYNOPSIS
  trellis: run and look after an installed Trellis on Windows.

.DESCRIPTION
  trellis status      is it running, on which address, which version
  trellis open        open the desk in your browser
  trellis start       start it
  trellis stop        stop it
  trellis restart     stop, then start
  trellis logs        show the latest log lines and follow new ones
  trellis update      download the latest release, check it, swap it in,
                            and go back to this version if the new one fails
  trellis backup      save your data folder to a .zip in this folder
  trellis uninstall   remove the program; your data folder is kept
  trellis password    set the sign-in password (server installs), then restart
  trellis version     print the installed version
  trellis run         run in the foreground (what the logon task calls)

  The installer writes the settings this reads to ..\trellis.env beside this file.
#>
param([string]$Command = "status", [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)

$ErrorActionPreference = "Stop"
$Rest = @($Rest | Where-Object { $_ })
$Prefix = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Prefix "trellis.env"
if (-not (Test-Path $EnvFile)) { Write-Host "Trellis is not installed here ($EnvFile is missing). Run the installer again."; exit 1 }
$cfg = @{}
foreach ($line in Get-Content $EnvFile -Encoding UTF8) {
  if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
  $key, $value = $line -split '=', 2
  $cfg[$key.Trim()] = $value
}
$ProbeHost = if ($cfg.HOST -in @("0.0.0.0", "::", "[::]")) { "127.0.0.1" } else { $cfg.HOST }
$Url = "http://$($ProbeHost):$($cfg.PORT)"
$TaskName = "trellis"
$Log = Join-Path $cfg.LOGS "trellis.log"
$ErrLog = Join-Path $cfg.LOGS "desk.err.log"
$Quiet = $Rest -contains "--quiet"
function Say($m) { if (-not $Quiet) { Write-Host $m } }

function Test-Answering {
  try { return [bool](Invoke-RestMethod -Uri "$Url/api/health" -TimeoutSec 2 -UseBasicParsing).ok } catch { return $false }
}
function Wait-Until([bool]$up) {
  for ($i = 0; $i -lt 30; $i++) { if ((Test-Answering) -eq $up) { return $true }; Start-Sleep -Seconds 1 }
  return $false
}

function Start-Desk {
  if (Test-Answering) { Say "Already running at $Url"; return }
  if ($cfg.SERVICE -eq "task" -and (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    Start-ScheduledTask -TaskName $TaskName
  } else {
    Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @("-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "run")
  }
  if (Wait-Until $true) { Say "Running at $Url" } else { Say "Started, but it is not answering yet. See: trellis logs"; exit 1 }
}

function Stop-Desk {
  if ($cfg.SERVICE -eq "task") { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  # Found by its own path, not by port: after PORT is edited the running copy is
  # still on the old one, and leaving it there would run two desks on one account.
  $entry = Join-Path $cfg.APP "server\src\server.ts"
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($entry, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Wait-Until $false | Out-Null
  Say "Stopped"
}

switch ($Command) {
  "run" {
    New-Item -ItemType Directory -Force -Path $cfg.LOGS | Out-Null
    foreach ($name in @("PORT", "HOST", "TRELLIS_DATA", "TRELLIS_ENGINE_BIN", "TRELLIS_VERSION", "TRELLIS_PUBLIC_ORIGIN", "TRELLIS_ALLOW_INSECURE_HTTP")) { Set-Item -Path "Env:$name" -Value $cfg[$name] }
    $secretFile = Join-Path (Split-Path -Parent $cfg.TRELLIS_DATA) "install.secret"
    if (-not $env:TRELLIS_SECRET -and (Test-Path $secretFile)) { $env:TRELLIS_SECRET = (Get-Content $secretFile -Raw).Trim() }
    $nodeArgs = @($cfg.NODE_FLAGS -split ' ' | Where-Object { $_ }) + @("`"$(Join-Path $cfg.APP 'server\src\server.ts')`"")
    # Keep the previous run's log for one restart, so a crash is still readable.
    foreach ($f in @($Log, $ErrLog)) { if (Test-Path $f) { Move-Item -Force $f "$f.1" } }
    $p = Start-Process -FilePath $cfg.NODE_BIN -ArgumentList $nodeArgs -WorkingDirectory $cfg.APP -NoNewWindow -PassThru `
      -RedirectStandardOutput $Log -RedirectStandardError $ErrLog
    $p.WaitForExit()
    exit $p.ExitCode
  }
  "start" { Start-Desk }
  "stop" { Stop-Desk }
  "restart" { Stop-Desk; Start-Desk }
  "status" {
    $v = Get-Content (Join-Path $cfg.APP "VERSION") -ErrorAction SilentlyContinue | Select-Object -First 1
    if (Test-Answering) { Write-Host "Trellis $v is running at $Url" }
    else { Write-Host "Trellis $v is installed but not running. Start it with: trellis start"; exit 3 }
    Write-Host "Data: $(Split-Path -Parent $cfg.TRELLIS_DATA)"
  }
  "open" {
    if (-not (Test-Answering)) { Start-Desk }
    # A server desk answers people only at its public address; the local one is for health checks.
    Start-Process $(if ($cfg.TRELLIS_PUBLIC_ORIGIN) { $cfg.TRELLIS_PUBLIC_ORIGIN } else { $Url })
  }
  "logs" {
    if (-not (Test-Path $Log)) { Write-Host "No log yet at $Log"; exit 0 }
    if (Test-Path $ErrLog) { Get-Content $ErrLog -Tail 50 }
    Get-Content $Log -Tail 200 -Wait
  }
  "update" {
    $installer = Join-Path $PSScriptRoot "install.ps1"
    $forward = @{ Download = $true; Prefix = $Prefix; Port = [int]$cfg.PORT; BindHost = $cfg.HOST; NoOpen = $true }
    if ($cfg.SERVICE -eq "none") { $forward.NoTask = $true }
    $i = [array]::IndexOf([string[]]$Rest, "--version"); if ($i -ge 0) { $forward.Version = $Rest[$i + 1] }
    & $installer @forward
  }
  "backup" {
    $dataDir = Split-Path -Parent $cfg.TRELLIS_DATA
    $out = Join-Path (Get-Location) ("trellis-backup-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".zip")
    Compress-Archive -Path $dataDir -DestinationPath $out
    Write-Host "Saved $out"
    Write-Host "Keep it private: it holds your encrypted exchange keys and the secret that unlocks them."
  }
  "uninstall" {
    # Run the uninstaller from a temporary copy: it removes the folder this script is in.
    $copy = Join-Path ([IO.Path]::GetTempPath()) "trellis-uninstall.ps1"
    Copy-Item -Force (Join-Path $PSScriptRoot "install.ps1") $copy
    $env:TRELLIS_DESK_SELF_UNINSTALL = "1"
    & $copy -Uninstall -Prefix $Prefix
  }
  "password" {
    if (-not $cfg.TRELLIS_PUBLIC_ORIGIN) { Write-Host "This desk only answers this computer, so it has no password."; exit 1 }
    $env:TRELLIS_DATA = $cfg.TRELLIS_DATA
    $tool = Join-Path $cfg.APP "server\src\set-password.ts"
    $flags = @($cfg.NODE_FLAGS -split ' ' | Where-Object { $_ })
    if ($Rest -contains "--random") {
      Write-Host "New sign-in password: $(& $cfg.NODE_BIN @flags $tool --random)"
    } else {
      $a = Read-Host "New password (at least 12 characters)" -AsSecureString
      $b = Read-Host "The same again" -AsSecureString
      $pa = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($a))
      $pb = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($b))
      if ($pa -ne $pb) { Write-Host "Those did not match. Nothing changed."; exit 1 }
      # Windows PowerShell pipes plain ASCII unless told otherwise, which would turn an
      # accented letter into "?" and save a different password from the one typed.
      $OutputEncoding = New-Object Text.UTF8Encoding $false
      $pa | & $cfg.NODE_BIN @flags $tool
      if ($LASTEXITCODE -ne 0) { exit 1 }
      Write-Host "Password changed."
    }
    Stop-Desk; Start-Desk
    Write-Host "Everyone was signed out; sign in again with the new password."
  }
  "version" { Get-Content (Join-Path $cfg.APP "VERSION") -ErrorAction SilentlyContinue }
  default { Get-Help $PSCommandPath -Detailed | Out-Host }
}
