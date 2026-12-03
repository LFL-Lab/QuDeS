# Builds the Windows setup wizard, dist\QuDeS-Setup-<version>.exe, with Inno Setup 6 (packaging\windows\QuDeS.iss).
# The wizard asks where to install, copies the app, sets up its environments in a console window and adds the shortcuts.
#
#   powershell -ExecutionPolicy Bypass -File packaging\windows\build_installer.ps1 [-Release]
#
# -Release builds from committed files only, with the committed icons, signed DRC code and a commit-time version
# (packaging/build_payload.py --release); it needs only uv, not the app's environment.
#
# Needs Inno Setup 6 on the build computer (once):  winget install -e --id JRSoftware.InnoSetup
param([switch]$Release)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = (Resolve-Path (Join-Path $here '..\..')).Path
$dist = Join-Path $root 'dist'

$iscc = @(
    (Get-Command ISCC.exe -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }),
    "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
    "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
    "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 was not found. Install it once with:  winget install -e --id JRSoftware.InnoSetup' }

Push-Location $root
try {
    if ($Release) {
        # The committed icons, and only the package drc_verify.py needs (the version uv.lock pins)
        & uv run --no-project --with 'cryptography==50.0.1' python packaging/build_payload.py --target windows --release
    } else {
        & uv run python launcher/make_icons.py
        if ($LASTEXITCODE -ne 0) { throw 'make_icons.py failed' }
        & uv run python packaging/build_payload.py --target windows
    }
    if ($LASTEXITCODE -ne 0) { throw 'build_payload.py failed' }
} finally {
    Pop-Location
}
$version = (Get-Content (Join-Path $dist 'payload\app\VERSION') -Raw).Trim()   # e.g. 1.0.1+20261010.2149
$safe = $version -replace '[^0-9A-Za-z.]', '.'
if ($version -notmatch '^(\d+)\.(\d+)\.(\d+)') { throw "Unexpected version '$version'" }
$numeric = "$($Matches[1]).$($Matches[2]).$($Matches[3]).0"

$target = Join-Path $dist "QuDeS-Setup-$safe.exe"
if (Test-Path $target) { Remove-Item $target -Force }
& $iscc "/Qp" "/DAppVersion=$version" "/DSafeVersion=$safe" "/DNumericVersion=$numeric" `
    "/DRoot=$root" "/DPayload=$(Join-Path $dist 'payload\app')" "/DOutDir=$dist" (Join-Path $here 'QuDeS.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed (exit $LASTEXITCODE)" }
if (-not (Test-Path $target)) { throw "Inno Setup did not produce $target" }
$mb = [math]::Round((Get-Item $target).Length / 1MB, 1)
Write-Host "Built $target ($mb MB)" -ForegroundColor Green
