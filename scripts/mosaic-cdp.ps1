# Start (or restart) Mosaic Companion with the remote debugging port enabled.
#
# The Attestor add-on is registered with a `dev` source, so Mosaic serves the
# renderer live from this repo. Edits to index.html / app.js / style.css are
# applied by reloading the add-on tab - see scripts/reload-addon.mjs.
#
# The debugging port is what lets that reload happen without a human clicking
# Addons -> Reload, and what lets the test suites drive the live add-on.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mosaic-cdp.ps1
#
$ErrorActionPreference = 'Continue'

$exe = Join-Path $env:LOCALAPPDATA 'mosaic-companion\mosaic-companion.exe'
if (-not (Test-Path $exe)) {
  Write-Output "mosaic-companion.exe not found at $exe"
  exit 1
}

Get-Process -Name 'mosaic-companion' -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Output "stopping mosaic pid $($_.Id)"
  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 5

Start-Process -FilePath $exe -ArgumentList '--remote-debugging-port=9333'
Start-Sleep -Seconds 25

$c = Get-NetTCPConnection -LocalPort 9333 -State Listen -ErrorAction SilentlyContinue
if ($c) {
  Write-Output "Mosaic is up with CDP on 9333 (pid $($c.OwningProcess))"
} else {
  Write-Output 'Mosaic started but the debugging port is not listening yet.'
  Write-Output 'Give it a few more seconds, then run: node scripts/reload-addon.mjs'
}
