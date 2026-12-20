param(
  [int]$Port = 9222
)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$profileDir = Join-Path $projectDir '.chrome-profile'
$chromePath = 'C:\Program Files\Google\Chrome\Application\chrome.exe'

if (-not (Test-Path -LiteralPath $chromePath)) {
  $chromePath = 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
}
if (-not (Test-Path -LiteralPath $chromePath)) {
  throw 'Google Chrome was not found. Set the path to chrome.exe manually.'
}

try {
  $existing = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
  if ($existing.Browser) {
    Write-Host "Chrome is already running with debugging on port $Port ($($existing.Browser))."
    Write-Host 'No new instance is needed. Open http://127.0.0.1:4310/'
    exit 0
  }
} catch {
  # Port is not occupied yet: launch Chrome.
}

New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
$chromeArgs = @(
  "--remote-debugging-port=$Port"
  "--user-data-dir=$profileDir"
  '--no-first-run'
  '--no-default-browser-check'
  'https://web.whatsapp.com/'
)

Start-Process -FilePath $chromePath -ArgumentList $chromeArgs
Write-Host "Starting Chrome with debugging port $Port..."
$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  Start-Sleep -Milliseconds 300
  try {
    $version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
    if ($version.Browser) {
      $ready = $true
      break
    }
  } catch {
    # Chrome is still starting.
  }
}

if (-not $ready) {
  throw "Chrome was started, but port $Port did not respond within 9 seconds. Close all Chrome windows and try again."
}

Write-Host "Ready: $($version.Browser), CDP http://127.0.0.1:$Port"
Write-Host 'Open http://127.0.0.1:4310/ to control the queue.'
