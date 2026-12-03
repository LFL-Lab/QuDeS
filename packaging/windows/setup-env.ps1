# Sets up the environments of an installed QuDeS: checks that uv and git are present and looks for Node.js (offering to
# install them), then `uv sync` (Python). The web app comes built (frontend\dist) and needs no Node.js.
# The optional tools (the design, mesh and schematic tools, Claude Code for the Assistant panel) are set up by the app
# where each is first needed; this script only brings those already there to this version, or, with
# -WithOptionalTools, sets them all up now (for a computer that will be offline later).
# Run by the setup wizard (QuDeS.iss) in a console window after it has copied the files; can be run again by hand
# to repair an installation:
#
#   powershell -ExecutionPolicy Bypass -File setup-env.ps1 [-InstallDir <dir>] [-Quiet] [-WithOptionalTools]
#
# Exit code 0 = ready, 1 = something is missing or failed (the message is left on screen).
param(
    [string]$InstallDir = (Split-Path -Parent $PSScriptRoot),
    [switch]$Quiet,
    [switch]$CheckOnly,   # only check the prerequisites and the free disk space, then stop
    [switch]$WithOptionalTools,  # also set up every optional tool now (launcher\layout_setup.py), not on first use
    [double]$MinFreeGB = 10  # free space wanted on the install drive for a fresh install (an upgrade needs 4)
)
$ErrorActionPreference = 'Stop'
$AppName = 'QuDeS'
$Host.UI.RawUI.WindowTitle = "${AppName}: setting up"

function Say([string]$msg) { Write-Host $msg -ForegroundColor Cyan }
$script:Work = $null
function Cleanup {
    if ($script:Work -and (Test-Path $script:Work)) { Remove-Item $script:Work -Recurse -Force -ErrorAction SilentlyContinue }
}
function Fail([string]$msg) {
    Cleanup
    Write-Host ''
    Write-Host "ERROR: $msg" -ForegroundColor Red
    if (-not $Quiet) { Write-Host ''; Read-Host 'Press Enter to close' | Out-Null }
    exit 1
}
function Ask([string]$question) {
    if ($Quiet) { return $false }
    $a = Read-Host "$question [y/N]"
    return $a -match '^(y|yes)$'
}
function Find-Tool([string]$name, [string[]]$extra) {
    $c = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    foreach ($p in $extra) { if (Test-Path $p) { return $p } }
    return $null
}
function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
        [Environment]::GetEnvironmentVariable('Path', 'User') + ";$env:USERPROFILE\.local\bin"
}
function Short-Hash([string]$file) {
    return (Get-FileHash $file -Algorithm SHA256).Hash.Substring(0, 16).ToLower()
}
# Free space in GB of the drive that holds $path (the folder need not exist yet); $null for a network path.
function Get-FreeGB([string]$path) {
    $p = $path
    while ($p -and -not (Test-Path $p)) { $p = Split-Path $p -Parent }
    if (-not $p) { return $null }
    $root = [IO.Path]::GetPathRoot((Resolve-Path $p).Path)
    if (-not $root -or $root.StartsWith('\\')) { return $null }
    return [math]::Round(([IO.DriveInfo]$root).AvailableFreeSpace / 1GB, 1)
}
function Get-DriveRoot([string]$path) {
    $p = $path
    while ($p -and -not (Test-Path $p)) { $p = Split-Path $p -Parent }
    if (-not $p) { return '' }
    return [IO.Path]::GetPathRoot((Resolve-Path $p).Path).ToUpper()
}
# Claude Code (the Assistant panel) needs Node.js 22 or newer (the engines field in tools\claude_code\package-lock.json).
function Test-NodeVersion([string]$node) {
    if (-not $node) { return $false }
    $v = (& $node --version 2>$null | Select-Object -First 1)
    if ($v -notmatch '^v(\d+)\.') { return $false }
    return [int]$Matches[1] -ge 22
}
# Installs the uv named in <app>\packaging\uv-pin.txt into %USERPROFILE%\.local\bin: downloads its release archive from
# GitHub, checks the SHA-256 against the pin, and only then unpacks it. Nothing is piped into a shell.
function Install-PinnedUv {
    $pin = Join-Path $InstallDir 'packaging\uv-pin.txt'
    if (-not (Test-Path $pin)) { Write-Host "  $pin is missing." -ForegroundColor Yellow; return }
    $lines = Get-Content $pin | Where-Object { $_ -and -not $_.StartsWith('#') }
    $version = ($lines | Where-Object { $_ -match '^version\s+(\S+)' } | ForEach-Object { $Matches[1] } | Select-Object -First 1)
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'aarch64' } else { 'x86_64' }
    $archive = "uv-$arch-pc-windows-msvc.zip"
    $want = ($lines | Where-Object { $_ -match "^([0-9a-f]{64})\s+$([regex]::Escape($archive))$" } | ForEach-Object { $Matches[1] } | Select-Object -First 1)
    if (-not $version -or -not $want) { Write-Host "  $pin names no hash for $archive." -ForegroundColor Yellow; return }
    $tmp = Join-Path $InstallDir '.setup\uv-download'  # on the install drive, like the other downloads
    New-Item -ItemType Directory -Force $tmp | Out-Null
    try {
        $zip = Join-Path $tmp $archive
        $url = "https://github.com/astral-sh/uv/releases/download/$version/$archive"
        Say "Downloading uv $version ($url) ..."
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
        $got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
        if ($got -ne $want) {
            Write-Host "  $archive has SHA-256 $got, not the pinned $want; nothing was installed." -ForegroundColor Red
            return
        }
        Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp 'x') -Force
        $dest = Join-Path $env:USERPROFILE '.local\bin'
        New-Item -ItemType Directory -Force $dest | Out-Null
        foreach ($exe in 'uv.exe', 'uvx.exe', 'uvw.exe') {
            $f = Get-ChildItem -Path (Join-Path $tmp 'x') -Recurse -Filter $exe | Select-Object -First 1
            if ($f) { Copy-Item $f.FullName (Join-Path $dest $exe) -Force }
        }
        # Put the folder on the user's PATH, as uv's own installer does, so a terminal and the launcher find it.
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not (($userPath -split ';') -contains $dest)) {
            [Environment]::SetEnvironmentVariable('Path', (($userPath, $dest) | Where-Object { $_ }) -join ';', 'User')
        }
    } catch {
        Write-Host "  Installing uv failed: $($_.Exception.Message)" -ForegroundColor Yellow
    } finally {
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}
function Node-Version([string]$node) {
    if (-not $node) { return 'not found' }
    return (& $node --version 2>$null | Select-Object -First 1)
}

if (-not (Test-Path (Join-Path $InstallDir 'pyproject.toml'))) { Fail "No installed app found in $InstallDir." }
Write-Host ''
Write-Host "  ${AppName}: setting up the environments in ${InstallDir}" -ForegroundColor White
Write-Host '  The first time this takes several minutes and needs internet access.'
Write-Host ''

# --- prerequisites ------------------------------------------------------
$uvExtra = @("$env:USERPROFILE\.local\bin\uv.exe", "$env:USERPROFILE\.cargo\bin\uv.exe")
$nodeExtra = @("$env:ProgramFiles\nodejs\node.exe")
$winget = Find-Tool 'winget' @()
$uv = Find-Tool 'uv' $uvExtra
if (-not $uv) {
    Write-Host 'uv (the Python package manager the app uses) is not installed.'
    if (Ask 'Install uv now (the pinned release from GitHub, checked against its SHA-256, into your .local\bin)?') {
        Install-PinnedUv
        Refresh-Path
        $uv = Find-Tool 'uv' $uvExtra
    }
    if (-not $uv) { Fail 'uv is required: see https://docs.astral.sh/uv/getting-started/installation/ and run this setup again (Start menu: QuDeS - finish setup).' }
}
$git = Find-Tool 'git' @("$env:ProgramFiles\Git\cmd\git.exe")
if (-not $git) {
    Write-Host 'git is needed to fetch Qiskit Metal, pyEPR and SQuADDS.'
    if ($winget -and (Ask 'Install Git with winget now?')) {
        & $winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements
        Refresh-Path
        $git = Find-Tool 'git' @("$env:ProgramFiles\Git\cmd\git.exe")
    }
    if (-not $git) { Fail 'git is required: install it from https://git-scm.com and run this setup again (Start menu: QuDeS - finish setup).' }
}
# Node.js is optional: only the Assistant panel (Claude Code) runs on it.
$node = Find-Tool 'node' $nodeExtra
if (-not (Test-NodeVersion $node)) {
    if ($node) { Write-Host "Node.js $(Node-Version $node) is too old for the Assistant panel (Claude Code needs Node.js 22 or newer)." }
    else { Write-Host 'Node.js is not installed. The app works without it; only the Assistant panel (Claude Code) needs it.' }
    if ($winget -and (Ask 'Install the current Node.js LTS with winget now?')) {
        & $winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
        Refresh-Path
        $node = Find-Tool 'node' $nodeExtra
        # a fresh install lands in Program Files; an older Node earlier on the PATH must not win
        if (-not (Test-NodeVersion $node) -and (Test-Path $nodeExtra[0]) -and (Test-NodeVersion $nodeExtra[0])) { $node = $nodeExtra[0] }
    }
    if (-not (Test-NodeVersion $node)) {
        Write-Host "Going on without the Assistant panel. To add it later, install the Node.js LTS from https://nodejs.org and run 'QuDeS - finish setup' from the Start menu." -ForegroundColor Yellow
        $node = $null
    }
}
$npm = $null
if ($node) {
    $npm = Join-Path (Split-Path $node) 'npm.cmd'
    if (-not (Test-Path $npm)) { $npm = Find-Tool 'npm.cmd' @() }
    if (-not $npm) { Write-Host 'npm was not found next to node: going on without the Assistant panel.' -ForegroundColor Yellow }
}

# --- keep everything on the install drive -------------------------------
# By default uv's download cache and the Python it downloads, npm's cache, the temp folder and Julia's packages all go
# under the user profile, which is often on a small or nearly full C: drive. For this setup they are moved into the
# install folder, so only the install drive needs room (about 10 GB for a fresh install):
#   <app>\.setup\...          downloads and temporary files, deleted when the setup ends
#   <app>\python              the Python the environment is built on (stays: .venv points to it)
#   <app>\tools\julia-depot   Julia's packages (stays; the launcher points the app's Julia workers at it)
# (Git, Node.js and uv themselves, when they have to be installed, still go where their installers put them.)
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$haveEnv = Test-Path (Join-Path $InstallDir '.venv\Scripts\python.exe')
# an upgrade may rebuild the whole Python environment (a new Python version) and add the mesh environment
$need = if ($haveEnv) { [math]::Min(4, $MinFreeGB) } else { $MinFreeGB }
$free = Get-FreeGB $InstallDir
if ($null -ne $free) {
    Write-Host "  Free disk space on $(Get-DriveRoot $InstallDir): $free GB (everything is kept on this drive)"
    if ($free -lt $need) {
        Fail "Not enough free disk space on $(Get-DriveRoot $InstallDir): $free GB free, about $need GB are needed. Free up space, or uninstall and install again into a folder on a drive with more space, then run 'QuDeS - finish setup' from the Start menu."
    }
}
if ($CheckOnly) {
    Write-Host 'Checks passed.' -ForegroundColor Green
    Write-Host "(downloads would go to $InstallDir\.setup, Python to $InstallDir\python, Julia packages to $InstallDir\tools\julia-depot)"
    exit 0
}
$script:Work = Join-Path $InstallDir '.setup'
foreach ($d in 'uv-cache', 'npm-cache', 'tmp') { New-Item -ItemType Directory -Force -Path (Join-Path $script:Work $d) | Out-Null }
$env:UV_CACHE_DIR = Join-Path $script:Work 'uv-cache'
$env:npm_config_cache = Join-Path $script:Work 'npm-cache'
$env:TEMP = Join-Path $script:Work 'tmp'
$env:TMP = $env:TEMP
$env:UV_PYTHON_INSTALL_DIR = Join-Path $InstallDir 'python'
$env:GIT_TERMINAL_PROMPT = '0'                # a download that wants a GitHub login fails with a message instead of waiting for a sign-in
$env:GCM_INTERACTIVE = 'never'                # (no Git Credential Manager window); every repository the setup uses is public
$env:UV_PYTHON_PREFERENCE = 'only-managed'    # never build the environment on a Windows Store / system Python
$env:JULIA_DEPOT_PATH = Join-Path $InstallDir 'tools\julia-depot'
# an environment built on some other Python, or left by an interrupted setup, is rebuilt on the one in <app>\python
$cfg = Join-Path $InstallDir '.venv\pyvenv.cfg'
if (Test-Path $cfg) {
    $m = Select-String -Path $cfg -Pattern '^home\s*=\s*(.+)$' | Select-Object -First 1
    $pyHome = if ($m) { $m.Matches[0].Groups[1].Value.Trim() } else { '' }
    if (-not $pyHome.StartsWith($InstallDir + '', [StringComparison]::OrdinalIgnoreCase)) {
        Say 'The Python environment was built on another Python: rebuilding it on the one inside the install folder ...'
        Remove-Item (Join-Path $InstallDir '.venv') -Recurse -Force
    }
}

# --- environments -------------------------------------------------------
Push-Location $InstallDir
try {
    Say 'Setting up the Python environment (uv sync) - the first time takes a few minutes ...'
    $env:VIRTUAL_ENV = $null
    # without the default dependency groups (tests, pre-commit, the trame viewer): the app does not use them
    & $uv sync --frozen --no-default-groups
    if ($LASTEXITCODE -ne 0) {
        # On some PCs Windows refuses the junction uv makes for the downloaded Python's minor version
        # (<app>\python\cpython-3.13-...; "untrusted mount point", os error 448 - astral-sh/uv#19616). The Python itself
        # is complete by then and the environment does not need the junction: build it again on that Python directly.
        $pyExe = Get-ChildItem $env:UV_PYTHON_INSTALL_DIR -Directory -Filter 'cpython-3.13.*' -ErrorAction SilentlyContinue |
            Sort-Object { [version]($_.Name -replace '^cpython-(\d+\.\d+\.\d+).*$', '$1') } -Descending |
            ForEach-Object { Join-Path $_.FullName 'python.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
        if ($pyExe) {
            Say "Trying again on the downloaded Python ($pyExe) ..."
            & $uv sync --frozen --no-default-groups --python $pyExe
        }
    }
    if ($LASTEXITCODE -ne 0) {
        $free = Get-FreeGB $InstallDir
        $hint = if ($null -ne $free -and $free -lt 2) { " The disk is nearly full ($free GB free): free up space and run 'QuDeS - finish setup' from the Start menu." } else { '' }
        Fail "uv sync failed (exit $LASTEXITCODE) - see the messages above.$hint"
    }
    Set-Content -Path (Join-Path $InstallDir '.venv\.lock-hash') -Value (Short-Hash (Join-Path $InstallDir 'uv.lock')) -Encoding ascii -NoNewline

    # Optional tools (launcher\layout_setup.py): the gdswell / gdsfactory and mesh environments, Julia with
    # DeviceLayout.jl and JosephsonCircuits.jl (checked against its published hash), and Claude Code for the Assistant
    # panel (pinned in tools\claude_code\package-lock.json). A fresh install sets none of them up: the app offers each
    # where it is first needed. Those already set up (an upgrade) are brought to this version; -WithOptionalTools sets
    # them all up now. A failure here never stops the install: the rest of the app works without them.
    $toolArgs = @('--root', $InstallDir, '--uv', $uv)
    if ($npm) { $toolArgs += @('--npm', $npm) }
    if ($WithOptionalTools) {
        Say 'Setting up the optional tools (design, mesh and schematic tools, Claude Code) - several minutes, ~3 GB ...'
    } else {
        $toolArgs += '--update'
    }
    & (Join-Path $InstallDir '.venv\Scripts\python.exe') (Join-Path $InstallDir 'launcher\layout_setup.py') @toolArgs
    if ($LASTEXITCODE -ne 0) { Write-Host 'Some optional tools could not be set up (see above). The app still works; set them up in the app, or run this again.' -ForegroundColor Yellow }
} finally {
    Pop-Location
    Cleanup
}

Write-Host ''
Write-Host "$AppName is ready." -ForegroundColor Green
Write-Host 'Ansys AEDT (for building and solving) is found by the app itself - install it separately.'
exit 0
