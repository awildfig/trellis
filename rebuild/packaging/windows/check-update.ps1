<#
.SYNOPSIS
  Checks that the Windows setup updates an installed Trellis and keeps what is the person's.

.DESCRIPTION
  Installs an earlier copy the way it was handed out (the zip's install.ps1, or an
  earlier setup), puts an account and a bot in it, runs the new setup over it while it
  is running, and checks: the new program is in place, it answers on the same port, the
  account, key and bot are kept, and there is one task and one running desk. Then it
  checks that a setup that cannot finish says so and leaves the desk's data alone.
  It installs into this Windows account, so run it on a throwaway computer only.
#>
param(
  [Parameter(Mandatory = $true)][string]$Setup,
  [string]$OldZipFolder = "",
  [string]$OldSetup = "",
  [string]$OldCheckout = "",
  [int]$Port = 8799
)
$ErrorActionPreference = "Stop"
$root = Join-Path $env:LOCALAPPDATA "trellis"
if (Test-Path $root) { throw "$root already exists: this check is for a computer without Trellis" }
$desk = Join-Path $root "bin\trellis.cmd"
$data = Join-Path $root "data"
$tool = Join-Path $PSScriptRoot "upgrade-data.mjs"
$silent = @("/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART")

function Invoke-Setup($exe) { return (Start-Process $exe -ArgumentList $silent -Wait -PassThru).ExitCode }
function Get-Desks { return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*\trellis\app\server\src\server.ts*" }) }

# 1. The earlier copy, on a port of its own choosing
if ($OldSetup) {
  if ((Invoke-Setup $OldSetup) -ne 0) { throw "the earlier setup failed" }
  $envFile = Join-Path $root "trellis.env"
  & $desk stop
  (Get-Content $envFile -Encoding UTF8) -replace '^PORT=.*', "PORT=$Port" | Set-Content $envFile -Encoding UTF8
} else {
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $OldZipFolder "install.ps1") -Port $Port -NoOpen
  if ($LASTEXITCODE -ne 0) { throw "the earlier install failed" }
  & $desk stop
}
& node --experimental-strip-types --no-warnings $tool seed $data $OldCheckout
if ($LASTEXITCODE -ne 0) { throw "could not put an account in the earlier copy" }
& $desk start; if ($LASTEXITCODE -ne 0) { throw "the earlier copy did not start" }
$secret = (Get-FileHash (Join-Path $data "install.secret")).Hash
# Something only the earlier version had, in the program and in the setup's own copy.
Set-Content (Join-Path $root "app\server\src\only-in-the-old-one.ts") "// old"
if (Test-Path (Join-Path $root "setup\server")) { Set-Content (Join-Path $root "setup\server\src\only-in-the-old-one.ts") "// old" }

# 2. The new setup over it, while it runs
$code = Invoke-Setup $Setup
if ($code -ne 0) { throw "the new setup exited $code" }
& $desk status; if ($LASTEXITCODE -ne 0) { throw "not running after the update" }
& node --experimental-strip-types --no-warnings $tool check $data "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) { throw "something of the person's was lost" }
if ((Get-FileHash (Join-Path $data "install.secret")).Hash -ne $secret) { throw "the key secret changed" }
if (Test-Path (Join-Path $root "app\server\src\only-in-the-old-one.ts")) { throw "a file of the earlier version is still there" }
$new = Join-Path $root "setup"
foreach ($file in Get-ChildItem (Join-Path $new "server\src") -Recurse -File) {
  $installed = Join-Path $root ("app" + $file.FullName.Substring($new.Length))
  if ((Get-FileHash $file.FullName).Hash -ne (Get-FileHash $installed).Hash) { throw "$installed is not the new version" }
}
if ((Get-FileHash (Join-Path $new "engine.exe")).Hash -ne (Get-FileHash (Join-Path $root "app\trellis-engine.exe")).Hash) { throw "the engine is not the new version" }
$running = @(Get-Desks).Count
if ($running -ne 1) { throw "$running desks are running, not one" }
Write-Host "Updated, with everything kept."

# 3. A setup that cannot finish must say so, and keep the data
& $desk stop
$other = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, $Port)
$other.Start()
try { $code = Invoke-Setup $Setup } finally { $other.Stop() }
if ($code -eq 0) { throw "the setup claimed success while another program held the port" }
if ((Get-FileHash (Join-Path $data "install.secret")).Hash -ne $secret) { throw "a failed setup touched the key secret" }
if ((Invoke-Setup $Setup) -ne 0) { throw "the setup did not recover once the port was free" }
& $desk status; if ($LASTEXITCODE -ne 0) { throw "not running after the second try" }
& node --experimental-strip-types --no-warnings $tool check $data "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) { throw "something of the person's was lost on the second try" }
Write-Host "A setup that could not finish said so, and the next one worked."

# 4. Leave the computer as it was
$p = Start-Process (Join-Path $root "setup\unins000.exe") -ArgumentList $silent -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "the uninstaller exited $($p.ExitCode)" }
Start-Sleep -Seconds 8
Remove-Item -Recurse -Force $root
exit 0
