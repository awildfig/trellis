<#
.SYNOPSIS
  Assemble the release archive: one file that installs on Windows, and one that
  installs on Linux.

.DESCRIPTION
  ./release.ps1                 build both archives under dist/
  ./release.ps1 -Version 0.2.0  stamp a version other than package.json's
  ./release.ps1 -WindowsOnly    skip the tar (no bash available)

  What goes in:
    install.ps1, install.sh   the single-file installers
    server/                   the control plane source (Node runs it directly)
    ui/                       the pages
    engine.exe / engine       the compiled core, when it has been built
    LICENSE, NOTICE.md        ours, and what is not
    README.txt                how to run it, in plain words
    SHA256SUMS                one line per file, so a download can be checked

  What never goes in: vendor/, ghidra-out/, evidence/, corpus/, fixtures/.
  The release is the rebuild, not the study of the original.

  Determinism: file order is sorted and timestamps inside the archive are the
  files' own. Two builds of the same tree differ only in the archive timestamp.
#>
[CmdletBinding()]
param(
  [string]$Version = "",
  [string]$OutDir = "",
  [switch]$WindowsOnly
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Brand = if ($env:CURRENTS_BRAND) { $env:CURRENTS_BRAND } else { "currents-desk" }
$DisplayName = if ($env:CURRENTS_DISPLAY_NAME) { $env:CURRENTS_DISPLAY_NAME } else { "Currents Desk" }

if (-not $Version) {
  $package = Get-Content (Join-Path $PSScriptRoot "server/package.json") -Raw | ConvertFrom-Json
  $Version = $package.version
}
if (-not $OutDir) { $OutDir = Join-Path $Root "dist" }

function Say($message) { Write-Host "  $message" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$engineDir = Join-Path $PSScriptRoot "engine"
$engineWin = Join-Path $engineDir "currents-engine.exe"
$engineLinux = Join-Path $engineDir "currents-engine-linux-amd64"

# Build the engine rather than hoping a previous build is lying around: both
# targets are pure Go, so a Windows box can produce the Linux binary too.
$go = (Get-Command go -ErrorAction SilentlyContinue)
$goExe = $go.Source
if (-not $goExe) {
  foreach ($candidate in @((Join-Path $env:ProgramFiles "Go/bin/go.exe"), (Join-Path $HOME "go/bin/go.exe"))) {
    if (Test-Path $candidate) { $goExe = $candidate; break }
  }
}
if ($goExe) {
  Say "building the engine: windows/amd64 and linux/amd64"
  Push-Location $engineDir
  try {
    & $goExe build -trimpath -o $engineWin .
    if ($LASTEXITCODE -ne 0) { throw "the windows engine build failed" }
    $env:GOOS = "linux"; $env:GOARCH = "amd64"
    & $goExe build -trimpath -o $engineLinux .
    if ($LASTEXITCODE -ne 0) { throw "the linux engine build failed" }
  } finally {
    Remove-Item Env:GOOS -ErrorAction SilentlyContinue
    Remove-Item Env:GOARCH -ErrorAction SilentlyContinue
    Pop-Location
  }
} else {
  Say "no Go toolchain found: using whatever engine binaries exist, if any"
}

$engine = @($engineWin, (Join-Path $engineDir "bin/engine.exe"), (Join-Path $engineDir "engine.exe")) |
  Where-Object { Test-Path $_ } | Select-Object -First 1
$linuxEngine = @($engineLinux, (Join-Path $engineDir "currents-engine"), (Join-Path $engineDir "bin/engine")) |
  Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $engine) {
  Say "warning: no Windows engine binary; the archive will refuse trading decisions"
}
if (-not $linuxEngine) {
  Say "warning: no Linux engine binary; the tarball will refuse trading decisions"
}

$readme = @"
$DisplayName $Version

Install on Windows:
  Right-click install.ps1, Run with PowerShell, or:
    powershell -ExecutionPolicy Bypass -File install.ps1

Install on Linux:
  ./install.sh

Both installers are idempotent (running again repairs), keep the previous tree
until the new one answers /api/health, and keep your data when you uninstall.
The server needs Node 22.13 or newer with built-in SQLite.

Data lives beside the install, not inside it, so an upgrade never touches it.
Uninstall:
  powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
  ./install.sh --uninstall
"@

function New-Stage($name) {
  $stage = Join-Path $OutDir (".stage-" + $name)
  if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  Copy-Item (Join-Path $PSScriptRoot "install.ps1") $stage
  Copy-Item (Join-Path $PSScriptRoot "install.sh") $stage
  Copy-Item (Join-Path $PSScriptRoot "LICENSE") $stage
  Copy-Item (Join-Path $PSScriptRoot "NOTICE.md") $stage
  Copy-Item -Recurse (Join-Path $PSScriptRoot "server") (Join-Path $stage "server")
  Copy-Item -Recurse (Join-Path $PSScriptRoot "ui") (Join-Path $stage "ui")
  foreach ($junk in @("node_modules", "data", "out.log", "err.log", "out2.log", "err2.log", "out3.log", "err3.log", "out4.log", "err4.log", "out5.log", "err5.log", "out6.log", "err6.log", "out7.log", "err7.log")) {
    $path = Join-Path (Join-Path $stage "server") $junk
    if (Test-Path $path) { Remove-Item -Recurse -Force $path }
  }
  # Test runs and engine probes leave numbered logs and a test directory behind;
  # an archive is a product, not a workbench.
  $serverStage = Join-Path $stage "server"
  Get-ChildItem $serverStage -Filter "*.log" -File -ErrorAction SilentlyContinue | Remove-Item -Force
  if (Test-Path (Join-Path $serverStage "test")) { Remove-Item -Recurse -Force (Join-Path $serverStage "test") }
  Get-ChildItem (Join-Path $stage "ui") -Filter "*.log" -File -ErrorAction SilentlyContinue | Remove-Item -Force
  # Each archive carries the engine for its own platform, under the name its
  # installer looks for: engine.exe on Windows, engine on Linux.
  if ($name -eq "windows") {
    if ($engine) { Copy-Item $engine (Join-Path $stage "engine.exe") }
  } else {
    if ($linuxEngine) { Copy-Item $linuxEngine (Join-Path $stage "engine") }
  }
  Set-Content -Path (Join-Path $stage "README.txt") -Value $readme -Encoding utf8
  return $stage
}

# A manifest a person can check without trusting us: relative path, then hash.
function Write-Manifest($stage) {
  $lines = Get-ChildItem $stage -Recurse -File |
    Sort-Object FullName |
    ForEach-Object {
      $relative = $_.FullName.Substring($stage.Length + 1).Replace("\", "/")
      $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
      "$hash  $relative"
    }
  Set-Content -Path (Join-Path $stage "SHA256SUMS") -Value $lines -Encoding ascii
}

# 1. Windows zip
$windows = New-Stage "windows"
Write-Manifest $windows
$zip = Join-Path $OutDir "$Brand-$Version-win-x64.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path (Join-Path $windows "*") -DestinationPath $zip -CompressionLevel Optimal
Remove-Item -Recurse -Force $windows
Say "windows archive: $zip"

# 2. Linux tar, assembled under WSL because GNU tar with fixed ownership is the
# format a server expects. Without WSL the Windows archive still installs
# anywhere Node runs; the installers are shell scripts either way.
if (-not $WindowsOnly) {
  $wsl = Get-Command wsl -ErrorAction SilentlyContinue
  if (-not $wsl) {
    Say "no WSL: skipped the Linux archive"
  } else {
    $linux = New-Stage "linux"
    Write-Manifest $linux
    $tar = Join-Path $OutDir "$Brand-$Version-linux-x64.tar.gz"
    if (Test-Path $tar) { Remove-Item -Force $tar }
    # Translate the Windows path for the tool inside WSL.
    $wslStage = (& wsl -e wslpath -a $linux).Trim()
    $wslTar = (& wsl -e wslpath -a $tar).Trim()
    & wsl -e bash -lc "cd '$wslStage' && tar --numeric-owner --owner=0 --group=0 -czf '$wslTar' ."
    if ($LASTEXITCODE -ne 0) { throw "tar failed" }
    Remove-Item -Recurse -Force $linux
    Say "linux archive: $tar"
  }
}

Write-Host ""
Write-Host "Release $Version in $OutDir"
Get-ChildItem $OutDir -Filter "$Brand-$Version-*" | ForEach-Object {
  Write-Host ("  {0}  {1:N1} MB" -f $_.Name, ($_.Length / 1MB))
}
