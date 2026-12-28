# Installs the deepcode CLI globally from this checkout (Windows PowerShell).
# Usage:  .\install.ps1            (runs checks, packs, npm install -g, verifies)
#         .\install.ps1 -SkipChecks
param(
  [switch]$SkipChecks
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $here
try {
  $old = Get-ChildItem -Filter "deepseek-deepcode-*.tgz" -ErrorAction SilentlyContinue
  if ($old) { $old | Remove-Item -Force }
  if (-not (Test-Path "node_modules\typescript")) {
    # The build needs TypeScript; no package scripts are run.
    npm ci --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
  }
  if ($SkipChecks) {
    Write-Host "Building (checks skipped)..." -ForegroundColor Cyan
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "build failed" }
    npm pack --ignore-scripts | Out-Null
  } else {
    Write-Host "Packing (builds dist/, runs typecheck + tests)..." -ForegroundColor Cyan
    npm pack | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
  $tgz = Get-ChildItem -Filter "deepseek-deepcode-*.tgz" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $tgz) { throw "no tarball produced" }
  Write-Host "Installing globally from $($tgz.Name)..." -ForegroundColor Cyan
  npm install -g $tgz.FullName
  if ($LASTEXITCODE -ne 0) { throw "npm install -g failed" }
  Write-Host "Installed. Verifying:" -ForegroundColor Green
  deepcode --version
  Write-Host ""
  Write-Host "Next steps:" -ForegroundColor Cyan
  Write-Host '  $env:DEEPSEEK_API_KEY = "sk-..."   # once per shell (https://platform.deepseek.com/api_keys)'
  Write-Host "  cd C:\path\to\project; deepcode"
  Write-Host "  deepcode plugins install graphics; deepcode plugins install gpu   # optional bundled plugins"
} finally {
  Pop-Location
}
