$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectDir

& (Join-Path $PSScriptRoot 'start-chrome.ps1')
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
  throw 'Chrome could not be started with remote debugging.'
}

Write-Host ''
Write-Host 'Starting the local WhatsApp assistant server...'
Write-Host 'Press Ctrl+C in this window to stop the server. Chrome stays open.'
Write-Host ''
& npm.cmd start
