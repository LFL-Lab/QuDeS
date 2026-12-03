<#
.SYNOPSIS
  Installs the QuDeS DRC service: the only process that can read the foundries' DRC rule decks.

.DESCRIPTION
  You do not normally run this yourself: put the deck in <app>\user_data\drc_vault and press Start DRC service in the app's
  Design tab. It sees a deck that is not locked (or a service older than the app's DRC code) and runs this through
  drc-service-setup.ps1,
  which asks Windows for administrator rights. By hand, from an administrator PowerShell:

      powershell -ExecutionPolicy Bypass -File packaging\windows\drc-service-install.ps1

  What it does:
    1. The service runs as Windows' built-in Local Service account (NT AUTHORITY\LOCAL SERVICE): no password, and no
       "Log on as a batch job" right needed, which a domain's policy may refuse to a new local account. Your account
       (and an agent working as you) cannot act as it or read its process.
    2. The service's home (<drive of the app>\QuDeS-DRC): its own Python and packages, and a copy of only the DRC engine's
       code. Administrators own it; your account and the service's can read it, not change it. So an agent working as
       you cannot edit the code the service runs to make it print the rules.
    3. The vault (<app>\user_data\drc_vault, the decks): owned by Administrators, readable by the service's account
       only. Your account (and every agent working as you) gets "Access denied". A plain deck there (<id>.json) is
       encrypted with a passphrase you choose (<id>.qdeck, backend/services/drc_crypt.py) and the plain file is
       overwritten and deleted. The passphrase is never stored: after each start of the service it has the
       decks locked until you unlock them (drc-unlock.ps1; the Design tab's Unlock rules does the same). Edit: drc-edit.ps1.
    4. The working folder (<app>\user_data\state\qudes_drc): the service writes the GDS it checks there; you can read it.
    5. A scheduled task, "QuDeS DRC service", that runs the service as that account when started - by this setup at
       its end, then by the Design tab's Start DRC service button (not with Windows) - and restarts it if it fails.
       Signed-in users may run and end the task (not change it), so Start / Stop DRC service need no administrator.
       It listens on 127.0.0.1:8781 only. Nothing logs in to use it: the app calls it and gets rule codes and regions
       back, never a value.

  Signed code: the service runs, and the elevated scripts are, only code a release signed (packaging/drc_verify.py,
  packaging/sign_drc.py). Each install or update copies what it uses into <home>\incoming (Administrators only),
  checks it there with the service's own Python against the release key pinned in <home>\trust at the first install,
  and uses only that copy. Unsigned or changed code (a development copy) is installed only after you type UNSIGNED,
  having seen the changed files. Once installed, the elevated steps run the service's own copies of these scripts
  (<home>\trust\packaging\windows), not the app folder's.

  Never run the agents (or Claude Code) in an elevated "Run as administrator" window: an administrator can take any
  file back.

  Undo: packaging\windows\drc-service-uninstall.ps1
#>
#Requires -RunAsAdministrator
param(
    [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
    [int]$Port = 8781,
    [string]$TaskName = 'QuDeS DRC service',
    [string]$Uv = '',
    [switch]$FromApp,  # run by drc-service-setup.ps1 in a window of its own: keep it open on an error
    [switch]$Staged,   # run by the service's own installer from <home>\incoming, which it checked already
    [switch]$Signed    # ... and found signed by the trusted release key
)
# The passphrase goes only to the real DRC service: it runs as Local Service (SID S-1-5-19) in session 0. Every program
# listening on the port is checked, not only the first. Without administrator rights another account's process owner
# cannot be read: such a listener must at least run in session 0 (where services run), not in a signed-in account's.
function Get-ListenerProblem([int]$p) {
    foreach ($conn in @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)) {
        $id = $conn.OwningProcess
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
        $name = if ($proc) { "$($proc.Name) (process $id)" } else { "process $id" }
        $sid = if ($proc) { Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction SilentlyContinue }
        if ($sid -and $sid.ReturnValue -eq 0) {
            if ($sid.Sid -ne 'S-1-5-19') { return "The program listening on port $p, $name, does not run as the DRC service." }
        } elseif ((Get-Process -Id $id -ErrorAction SilentlyContinue).SessionId -ne 0) {
            return "The program listening on port $p, $name, runs in a signed-in account's session, not as the DRC service."
        }
    }
    return $null
}
$ErrorActionPreference = 'Stop'
trap {
    Write-Host "`nThe DRC service was not set up: $_" -ForegroundColor Red
    if ($FromApp) { Read-Host 'Press Enter to close' }
    exit 1
}
$Host.UI.RawUI.WindowTitle = 'QuDeS - protecting the DRC rules'
Write-Host 'QuDeS - protecting the DRC rules: encrypting them and setting up the DRC service that alone can read them.' -ForegroundColor Cyan

$Admins = '*S-1-5-32-544'   # BUILTIN\Administrators
$System = '*S-1-5-18'       # NT AUTHORITY\SYSTEM
$UsersG = '*S-1-5-32-545'   # BUILTIN\Users
$Svc = '*S-1-5-19'          # NT AUTHORITY\LOCAL SERVICE: what the service runs as
# The install is always <drive of the app>\QuDeS-DRC. The uninstall script finds it from the task and falls back to there.
$ServiceHome = Join-Path (Split-Path -Qualifier $AppDir) 'QuDeS-DRC'
$Vault = Join-Path $AppDir 'user_data\drc_vault'
$Work = Join-Path $AppDir 'user_data\state\qudes_drc'
$Py = Join-Path $ServiceHome 'venv\Scripts\python.exe'
$Incoming = Join-Path $ServiceHome 'incoming'
$Trust = Join-Path $ServiceHome 'trust'
# What the service runs and what runs elevated: the lists of packaging/drc_verify.py (a test keeps them equal)
$DrcFiles = @('backend\__init__.py', 'backend\drc_service.py', 'backend\services\__init__.py', 'backend\services\app_paths.py',
              'backend\services\drc.py', 'backend\services\drc_bridge.py', 'backend\services\drc_dolan.py',
              'backend\services\drc_design.py', 'backend\services\drc_client.py', 'backend\services\geometry_export.py', 'backend\services\gds_grid.py',
              'backend\services\drc_crypt.py', 'backend\services\drc_deck_editor.py', 'backend\services\drc_deck_format.py', 'backend\services\drc_deck.py', 'backend\services\local_guard.py')
$ScriptFiles = @('packaging\drc_service_install.py', 'packaging\drc_verify.py', 'packaging\windows\drc-service-install.ps1',
                 'packaging\windows\drc-service-uninstall.ps1', 'packaging\windows\drc-edit.ps1')
$SignedExtra = @('packaging\drc_manifest.json', 'packaging\drc_manifest.sig', 'packaging\drc_signing_key.pub')
# A copy built for release (packaging/build_payload.py --release) installs only signed code: no UNSIGNED override.
$ReleaseCopy = Test-Path -LiteralPath (Join-Path $AppDir 'packaging\release.json') -PathType Leaf
$ReleaseRefusal = ('this is a released copy of QuDeS, which installs only DRC code signed by the release key. Reinstall ' +
                   'the release from its official download; nothing was changed.')
$Packages = @('klayout==0.30.12', 'shapely==2.1.2', 'fastapi==0.141.1', 'uvicorn==0.54.0', 'cryptography==50.0.1')

function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }

# A click in this window would select text, and Windows then pauses the whole setup (QuickEdit mode) until a key is
# pressed, so a long step looked stuck. QuickEdit is turned off for this window (ENABLE_EXTENDED_FLAGS without
# QUICK_EDIT). With no console (redirected output) there is nothing to do.
try {
    Add-Type -Namespace QuDeS -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(System.IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(System.IntPtr h, uint m);
'@
    $stdin = [QuDeS.Console]::GetStdHandle(-10)
    $mode = 0
    if ([QuDeS.Console]::GetConsoleMode($stdin, [ref]$mode)) {
        [void][QuDeS.Console]::SetConsoleMode($stdin, ($mode -band (-bnot 0x40)) -bor 0x80)
    }
} catch { }

# Files named one of `names` under `root`, outside the folders that never hold a deck (packages, caches, git's own
# objects, the tools' environments), without following links. It is one walk for every name, in the service's Python:
# os.walk takes about 30 s over a busy app folder, where a plain "dir /s" per name took minutes with nothing on
# screen. drc_service_install.py's other_copies skips the same folders.
$FindFilesPy = @'
import os, sys
skip = {'node_modules', '.venv', '.git', '__pycache__', 'tools', '.test_tmp'}
names = {n.lower() for n in sys.argv[2:]}
for root, dirs, files in os.walk(sys.argv[1]):
    dirs[:] = [d for d in dirs if d not in skip]
    for f in files:
        if f.lower() in names:
            print(os.path.join(root, f))
'@
function Find-Files([string]$root, [string[]]$names) {
    & $Py -I -c $FindFilesPy $root @names  # -I: no PYTHONPATH, user site or startup files, since this runs elevated
}
function Icacls { & icacls.exe @args | Out-Null; if ($LASTEXITCODE -ne 0) { throw "icacls $($args -join ' ') failed ($LASTEXITCODE)" } }
# Administrators own the folder and everything in it, every earlier entry goes, and only `grants` are left.
function Lock($path, [string[]]$grants) {
    Icacls $path /setowner $Admins /T /C
    Icacls $path /reset /T /C
    Icacls $path /inheritance:r
    Icacls $path /grant:r @grants
}

# The service's home must not sit in a folder your account can change: a parent you can write lets you rename the
# home away and put other code in its place. A folder at the root of a drive is safe once its own ACL is set here.
if ((Split-Path -Parent $ServiceHome) -ne (Split-Path -Qualifier $ServiceHome) + '\') {
    Write-Warning "$ServiceHome is not at the root of a drive: make sure no non-administrator can write its parent folder."
}
if (-not (Test-Path (Join-Path $Vault '*.json')) -and -not (Test-Path (Join-Path $Vault '*.qdeck'))) {
    throw "No rule deck in $Vault - put the decks there first (one <ruleset id>.json each, e.g. foundry.json, or an encrypted <ruleset id>.qdeck)."
}
$plainDecks = @(Get-ChildItem $Vault -Filter *.json -File | ForEach-Object Name)

function Read-Passphrase($prompt) {
    $s = Read-Host -AsSecureString $prompt
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
# The service's Python with the passphrase on its stdin, as UTF-8 bytes written straight to it: a PowerShell pipe to a
# program turns what $OutputEncoding cannot say into '?' (and inside a function ignores $OutputEncoding), which would
# encrypt with another passphrase than the one the service later gets over HTTP.
function Run-Py([string[]]$argv, [string]$secret) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Py
    $psi.Arguments = (@('-E', '-s', '-X', 'utf8') + $argv | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $psi.WorkingDirectory = $ServiceHome
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $bytes = [Text.Encoding]::UTF8.GetBytes("$secret`n")
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.Close()
    $p.WaitForExit()
    return $p.ExitCode
}
# encrypt / decrypt a deck (backend/services/drc_crypt.py)
function Crypt($verb, $src, $dst, $phrase) { return Run-Py @('-m', 'backend.services.drc_crypt', $verb, $src, $dst) $phrase }
# SHA-256 with CRLF read as LF, as packaging/drc_verify.py hashes (code page 28591 maps every byte to one character)
function Text-Hash([string]$path) {
    $latin = [Text.Encoding]::GetEncoding(28591)
    $text = $latin.GetString([IO.File]::ReadAllBytes($path)).Replace("`r`n", "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    return ([BitConverter]::ToString($sha.ComputeHash($latin.GetBytes($text))) -replace '-', '').ToLower()
}
# Where the service keeps its copy of a signed file: the code in the home, the scripts in trust\
function Installed-Copy([string]$f) { if ($f.StartsWith('backend\')) { Join-Path $ServiceHome $f } else { Join-Path $Trust $f } }
# Overwrite before deleting, so the plain deck is not left in the freed disk space (best effort: an SSD may keep copies)
function Wipe($path) {
    $n = (Get-Item $path).Length
    [IO.File]::WriteAllBytes($path, (New-Object byte[] $n))
    Remove-Item -Force $path
}
if (-not $Uv) {
    $cmd = Get-Command uv -ErrorAction SilentlyContinue
    $Uv = if ($cmd) { $cmd.Source } else { Join-Path $env:USERPROFILE '.local\bin\uv.exe' }
}
if (-not (Test-Path $Uv)) { throw "uv not found: pass -Uv <path to uv.exe>" }

Step 'Stopping the service if it runs'
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

Step "The service's home: $ServiceHome"
New-Item -ItemType Directory -Force -Path $ServiceHome | Out-Null
# Administrators only while it is filled, so nothing can be slipped in before it is locked
Lock $ServiceHome @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F")

# First the service's own Python (the code is checked with it, before any of it is used); made again only when the
# pinned packages changed
$pins = Join-Path $ServiceHome 'venv\.qudes-packages'
if ((Test-Path $Py) -and (Test-Path $pins) -and ((Get-Content $pins -Raw) -eq ($Packages -join "`n"))) {
    Write-Host 'Its own Python and packages are there already.'
} else {
Step 'Its own Python and packages (copies, not links into your uv cache)'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $ServiceHome 'python'
$env:UV_CACHE_DIR = Join-Path $ServiceHome 'uv-cache'
$env:UV_LINK_MODE = 'copy'
& $Uv python install 3.13 --no-bin --no-registry --quiet
if ($LASTEXITCODE -ne 0) { throw 'uv python install failed' }
$base = Get-ChildItem $env:UV_PYTHON_INSTALL_DIR -Directory -Filter 'cpython-3.13*' | Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName 'python.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $base) { throw "No Python 3.13 in $env:UV_PYTHON_INSTALL_DIR" }
if (Test-Path (Join-Path $ServiceHome 'venv')) { Remove-Item -Recurse -Force (Join-Path $ServiceHome 'venv') }
& $Uv venv (Join-Path $ServiceHome 'venv') --python $base --quiet
if ($LASTEXITCODE -ne 0) { throw 'uv venv failed' }
& $Uv pip install --python $Py --quiet @Packages
if ($LASTEXITCODE -ne 0) { throw 'uv pip install failed' }
Remove-Item -Recurse -Force $env:UV_CACHE_DIR -ErrorAction SilentlyContinue
Remove-Item Env:UV_PYTHON_INSTALL_DIR, Env:UV_CACHE_DIR, Env:UV_LINK_MODE
Set-Content -Path $pins -Value ($Packages -join "`n") -NoNewline -Encoding ascii
}

if ($Staged) {  # the service's own installer checked this copy and handed over to this one, the release's own
    $acl = Get-Acl -LiteralPath $Incoming -ErrorAction SilentlyContinue
    $owner = if ($acl) { (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
    if ($owner -ne 'S-1-5-32-544') { throw "$Incoming is not a checked copy that only administrators can change." }
    # The installer that checked this copy may be older than this one and not know every file this one installs (a
    # module added since): bring those in from the app as it did, and check them here the same way - against the
    # release key, or shown and confirmed with UNSIGNED. Nothing is installed that was not checked or shown.
    $missing = @($DrcFiles + $ScriptFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $Incoming $_) -PathType Leaf) })
    if ($missing) {
        Step 'Files the installer that checked the code did not know'
        foreach ($f in $missing) {
            $src = Join-Path $AppDir $f
            if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "$src is missing: this copy of the app is incomplete." }
            $dst = Join-Path $Incoming $f
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst
        }
        if ($Signed) {
            $pinned = Join-Path $Trust 'packaging\drc_signing_key.pub'
            $key = if (Test-Path $pinned) { $pinned } else { Join-Path $Incoming 'packaging\drc_signing_key.pub' }
            $verifier = Join-Path $Trust 'packaging\drc_verify.py'
            if (-not (Test-Path $verifier)) { $verifier = Join-Path $Incoming 'packaging\drc_verify.py' }
            $out = & $Py -I $verifier $Incoming $key
            try { $check = ($out | Select-Object -Last 1) | ConvertFrom-Json } catch { throw "The DRC code could not be checked: $out" }
            if (-not $check.ok) {
                Remove-Item -Recurse -Force $Incoming
                throw "the files added for this installer are not signed by the release key ($($check.why)); nothing was changed."
            }
        } else {
            if ($ReleaseCopy) { Remove-Item -Recurse -Force $Incoming; throw "the added DRC files are not signed: $ReleaseRefusal" }
            Write-Host ('This installer also installs these files, which the service does not have and the installer that ' +
                        'checked the code did not show:') -ForegroundColor Yellow
            $missing | ForEach-Object { Write-Host "  $_" }
            if ((Read-Host 'Type UNSIGNED to install them too (anything else stops)') -cne 'UNSIGNED') {
                Remove-Item -Recurse -Force $Incoming
                throw 'the added DRC files are not signed, and installing them was not confirmed (nothing was changed).'
            }
        }
    }
} else {
    Step 'Checking the DRC code against the release key'
    if (Test-Path $Incoming) { Remove-Item -Recurse -Force $Incoming }
    foreach ($f in $DrcFiles + $ScriptFiles + $SignedExtra) {
        $src = Join-Path $AppDir $f
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
            if ($SignedExtra -contains $f) { continue }
            throw "$src is missing: this copy of the app is incomplete."
        }
        $dst = Join-Path $Incoming $f
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
        Copy-Item -LiteralPath $src -Destination $dst
    }
    $pinned = Join-Path $Trust 'packaging\drc_signing_key.pub'
    $key = if (Test-Path $pinned) { $pinned } else { Join-Path $Incoming 'packaging\drc_signing_key.pub' }
    $verifier = Join-Path $Trust 'packaging\drc_verify.py'
    if (-not (Test-Path $verifier)) { $verifier = Join-Path $Incoming 'packaging\drc_verify.py' }
    $verifyArgs = @('-I', $verifier, $Incoming)
    if (Test-Path $key) { $verifyArgs += $key }
    $out = & $Py @verifyArgs  # (stderr to the window: with 2>&1 Windows PowerShell 5.1 would stop on any warning)
    try { $check = ($out | Select-Object -Last 1) | ConvertFrom-Json } catch { throw "The DRC code could not be checked: $out" }
    $Signed = [bool]$check.ok
    if ($Signed) {
        Write-Host "  $($check.why)" -ForegroundColor Green
        if (-not (Test-Path $pinned)) {
            Write-Host "  From now on this service takes only DRC code signed with the release key $($check.key). Compare it with the fingerprint that sign_drc.py keygen printed."
        }
    } else {
        $changed = @($DrcFiles + $ScriptFiles | Where-Object {
            $mine = Installed-Copy $_
            -not (Test-Path $mine) -or (Text-Hash $mine) -ne (Text-Hash (Join-Path $Incoming $_))
        })
        if ($ReleaseCopy) { Remove-Item -Recurse -Force $Incoming; throw "the DRC code is not signed ($($check.why)): $ReleaseRefusal" }
        Write-Host "This DRC code is not signed by the release key the service trusts: $($check.why)." -ForegroundColor Yellow
        Write-Host ('Installing it lets this code run as the DRC service, with your rules decrypted, and as Administrator. Only go ' +
                    'on if you made or checked these changes yourself (a development copy of the app). Changed from what the ' +
                    'service has now:') -ForegroundColor Yellow
        if ($changed) { $changed | ForEach-Object { Write-Host "  $_" } } else { Write-Host '  (nothing: the same code as installed)' }
        if ((Read-Host 'Type UNSIGNED to install it anyway (anything else stops)') -cne 'UNSIGNED') {
            Remove-Item -Recurse -Force $Incoming
            throw 'the DRC code is not signed, and installing it anyway was not confirmed (nothing was changed).'
        }
    }
    # The checked copy brings another installer than this one: go on with that one (the release's own: it may set up
    # more than this one knows), from the checked copy
    $newInstaller = Join-Path $Incoming 'packaging\windows\drc-service-install.ps1'
    if ((Text-Hash $newInstaller) -ne (Text-Hash $PSCommandPath)) {
        Step 'Going on with the checked copy of the new installer'
        $next = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $newInstaller, '-AppDir', $AppDir,
                  '-Port', $Port, '-TaskName', $TaskName, '-Uv', $Uv, '-Staged')
        if ($Signed) { $next += '-Signed' }
        if ($FromApp) { $next += '-FromApp' }
        & powershell.exe @next
        exit $LASTEXITCODE
    }
}

Step "The service's copy of the DRC code (from the checked copy)"
$code = Join-Path $ServiceHome 'backend'
if (Test-Path $code) { Remove-Item -Recurse -Force $code }
New-Item -ItemType Directory -Force -Path (Join-Path $code 'services') | Out-Null
foreach ($f in $DrcFiles) { Copy-Item -LiteralPath (Join-Path $Incoming $f) -Destination (Join-Path $ServiceHome $f) }
# The service's own copies of the elevated scripts (what later elevated steps run), and the release key the first time
# a signed release is installed. A pinned key is never replaced by an install: uninstall and set up again.
$keep = @($ScriptFiles) + @($SignedExtra[0..1] | Where-Object { Test-Path (Join-Path $Incoming $_) })
if ($Signed -and -not (Test-Path (Join-Path $Trust 'packaging\drc_signing_key.pub')) -and (Test-Path (Join-Path $Incoming 'packaging\drc_signing_key.pub'))) {
    $keep += 'packaging\drc_signing_key.pub'
}
foreach ($f in $keep) {
    $dst = Join-Path $Trust $f
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
    Copy-Item -LiteralPath (Join-Path $Incoming $f) -Destination $dst -Force
}

# What the service is told: where the decks are, where it writes, its port. -E -s: no PYTHON* variables, no user site.
# Its output goes to logs\service.log, which only administrators and the service can read (an error message could
# quote a rule).
$run = @"
import os
import runpy
import sys

log = open(r'$(Join-Path $ServiceHome 'logs\service.log')', 'a', encoding='utf-8', buffering=1)
sys.stdout = sys.stderr = log
os.environ.update({'QUDES_DRC_VAULT': r'$Vault', 'QUDES_DRC_WORK': r'$Work', 'QUDES_DRC_PORT': '$Port',
                   'QUDES_DATA_DIR': r'$(Join-Path $ServiceHome 'data')'})
print('starting', flush=True)
runpy.run_module('backend.drc_service', run_name='__main__')
"@
Set-Content -Path (Join-Path $ServiceHome 'run_service.py') -Value $run -Encoding ascii

Step 'Locking the home: Administrators own it; you and the service read it'
Lock $ServiceHome @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F", "${Svc}:(OI)(CI)RX", "${UsersG}:(OI)(CI)RX")
New-Item -ItemType Directory -Force -Path (Join-Path $ServiceHome 'data') | Out-Null
Icacls (Join-Path $ServiceHome 'data') /grant "${Svc}:(OI)(CI)M"
New-Item -ItemType Directory -Force -Path (Join-Path $ServiceHome 'logs') | Out-Null
Lock (Join-Path $ServiceHome 'logs') @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F", "${Svc}:(OI)(CI)M")

# The recovery key: next to the home (never in it: locking the home resets what is inside), in a folder only
# Administrators and SYSTEM can open, not your account and not the service. Each deck written while it is there carries
# a copy that its private half opens (backend/services/drc_crypt.py), so an administrator can give the decks a new
# passphrase when it is forgotten (DRC rules > Recover rules in the app). Rules set aside by Start over live in it too.
$Recovery = "$ServiceHome-recovery"
Step "The recovery key: $Recovery (administrators only)"
function Test-AdminOnly([string]$path) {
    $acl = Get-Acl -LiteralPath $path
    $owner = (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne 'S-1-5-32-544' -or -not $acl.AreAccessRulesProtected) { return $false }
    foreach ($r in $acl.Access) {
        if (@('S-1-5-32-544', 'S-1-5-18') -notcontains $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value) { return $false }
    }
    return $true
}
if (-not (Test-Path -LiteralPath $Recovery)) {
    New-Item -ItemType Directory -Path $Recovery | Out-Null
    Lock $Recovery @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F")
} elseif (-not (Test-AdminOnly $Recovery)) {
    # not made by this setup (any account may make a folder at the root of a drive): a key found there could be anyone's
    Write-Warning "$Recovery was open to others: what was in it is removed and a new recovery key is made."
    Lock $Recovery @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F")
    Get-ChildItem -LiteralPath $Recovery -Force | Remove-Item -Recurse -Force
}
Push-Location $ServiceHome
try { $keyId = & $Py -E -s -X utf8 -m backend.services.drc_crypt recovery-keygen $Recovery } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "Could not make the recovery key in $Recovery" }
Write-Host "  Recovery key $keyId. Administrators can recover the rules with it if the passphrase is forgotten."

Step "Locking the vault: $Vault (the service's account reads it, nobody else)"
Lock $Vault @("${Admins}:(OI)(CI)F", "${System}:(OI)(CI)F", "${Svc}:(OI)(CI)R")
$Phrase = $null
if ($plainDecks) {
    Step "Encrypting $($plainDecks -join ', ') with your passphrase"
    Write-Host 'Only you know it: the service asks for it after each start of the service (Unlock rules in the Design tab of the app).'
    Write-Host 'Keep it in a password manager. Lost, the decks cannot be read again. Never type it into a chat with an agent.'
    $existing = @(Get-ChildItem $Vault -Filter *.qdeck -File)
    while (-not $Phrase) {
        $p1 = Read-Passphrase 'Passphrase (at least 12 characters)'
        if ($p1.Length -lt 12) { Write-Host 'Too short.' -ForegroundColor Yellow; continue }
        if ($existing) {  # the vault has one passphrase: it must open the decks already encrypted
            $probe = Join-Path $Vault "probe-$([guid]::NewGuid()).tmp"  # in the locked vault, never in TEMP
            if ((Crypt decrypt $existing[0].FullName $probe $p1) -ne 0) { Write-Host 'That is not the passphrase of the decks already encrypted here.' -ForegroundColor Yellow; continue }
            Wipe $probe
        } elseif ((Read-Passphrase 'The same again') -ne $p1) { Write-Host 'They differ.' -ForegroundColor Yellow; continue }
        $Phrase = $p1
    }
    foreach ($n in $plainDecks) {
        $src = Join-Path $Vault $n
        $dst = Join-Path $Vault ([IO.Path]::ChangeExtension($n, '.qdeck'))
        if ((Crypt encrypt $src "$dst.new" $Phrase) -ne 0) { throw "Could not encrypt $n" }
        $check = "$dst.check"
        if ((Crypt decrypt "$dst.new" $check $Phrase) -ne 0 -or (Get-FileHash $check).Hash -ne (Get-FileHash $src).Hash) { throw "The encrypted $n does not read back the same" }
        Wipe $check
        Move-Item -Force "$dst.new" $dst
        Wipe $src
        Write-Host "  $n -> $([IO.Path]::GetFileName($dst))"
    }
}

# A deck without a recovery copy for the current recovery key gets one: written again with the same passphrase. Enter skips it; Edit rules and Change passphrase add it too.
$qdecks = @(Get-ChildItem $Vault -Filter *.qdeck -File)
if ($qdecks) {
    Push-Location $ServiceHome
    try { $out = & $Py -E -s -X utf8 -m backend.services.drc_crypt recovery-status @($qdecks | ForEach-Object FullName) } finally { Pop-Location }
    $missing = @((($out | Select-Object -Last 1) | ConvertFrom-Json).decks | Where-Object { -not $_.current } | ForEach-Object name)
    if ($missing) {
        Step "Adding the recovery copy to $($missing -join ', ')"
        Write-Host 'These have no recovery copy for the current recovery key. Type your passphrase once to add it (Enter: not now; Edit rules or Change passphrase adds it later).'
        if (-not $Phrase) { $Phrase = Read-Passphrase 'Your DRC passphrase (Enter: not now)' }
        if ($Phrase) {
            if ((Run-Py (@('-m', 'backend.services.drc_crypt', 'add-recovery') + @($missing | ForEach-Object { Join-Path $Vault $_ })) $Phrase) -eq 0) {
                Write-Host '  Added: an administrator can now recover them if the passphrase is forgotten.' -ForegroundColor Green
            } else {
                Write-Warning 'Not added (not the passphrase of these decks?). Nothing was changed.'
                $Phrase = $null
            }
        } else { Write-Warning 'Not added: these decks cannot be recovered without the passphrase until then.' }
    }
}

$allowed = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-19')  # Administrators, SYSTEM, Local Service (the service)
foreach ($item in @(Get-Item $Vault) + @(Get-ChildItem $Vault -Recurse -Force)) {
    $acl = Get-Acl $item.FullName
    $owner = (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    $others = $acl.Access | Where-Object { $allowed -notcontains $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }
    if ($others -or $owner -ne 'S-1-5-32-544') { throw "$($item.FullName) is still open to: $(($others | ForEach-Object IdentityReference) -join ', ') (owner $($acl.Owner))" }
}
Write-Host 'Only Administrators, SYSTEM and the service can open the decks.'

Step "The working folder: $Work (the service writes, you read)"
New-Item -ItemType Directory -Force -Path $Work | Out-Null
Icacls $Work /grant "${Svc}:(OI)(CI)M"

Step "The scheduled task: $TaskName"
$action = New-ScheduledTaskAction -Execute $Py -Argument "-E -s `"$(Join-Path $ServiceHome 'run_service.py')`"" -WorkingDirectory $ServiceHome
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\LOCAL SERVICE' -LogonType ServiceAccount -RunLevel Limited
# No trigger: it runs when started (the Design tab's Start DRC service), not with Windows.
Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal `
    -Description 'QuDeS DRC service: checks layouts against the rule decks only it can read; answers with rule codes and regions' -Force | Out-Null
# Signed-in users may read, run and end this task (generic read + execute), not change or delete it: Start / Stop DRC
# service in the app then need no administrator. Administrators and SYSTEM keep full control.
try {
    $ts = New-Object -ComObject Schedule.Service
    $ts.Connect()
    $ts.GetFolder('\').GetTask($TaskName).SetSecurityDescriptor('D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;AU)', 0)
    Write-Host 'Signed-in users may start and stop it (not change it).'
} catch {
    Write-Warning "Could not let users start / stop the task ($($_.Exception.Message)): Start / Stop DRC service will ask for administrator rights."
}
Start-ScheduledTask -TaskName $TaskName

Step "Waiting for it on 127.0.0.1:$Port (up to a minute)"
$ok = $false
for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
    Start-Sleep -Seconds 1
    try { $ok = (Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2).ok } catch { }
    if (-not $ok -and $i % 10 -eq 9) { Write-Host "  still waiting ($($i + 1) s; task: $((Get-ScheduledTask -TaskName $TaskName).State))" }
}
if (-not $ok) {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    $log = Join-Path $ServiceHome 'logs\service.log'
    $tail = if (Test-Path $log) { "`nIts log ($log), last lines:`n" + ((Get-Content $log -Tail 15) -join "`n") } else { "`nIt wrote no log ($log): it did not start." }
    throw ("The service did not answer on port $Port. Task: $((Get-ScheduledTask -TaskName $TaskName).State), last result " +
           ('0x{0:X8}' -f $info.LastTaskResult) + ", last run $($info.LastRunTime).$tail")
}
$sets = @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/rulesets")
if ($sets | Where-Object { $_.locked }) {
    Step 'Unlocking the rules in the service'
    if (-not $Phrase) { $Phrase = Read-Passphrase 'Your passphrase, to unlock the rules now (Enter: later, with Unlock rules in the app)' }
    if ($Phrase) {
        $problem = Get-ListenerProblem $Port
        if ($problem) { throw "$problem The passphrase was not sent." }
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/unlock" -Method Post -ContentType 'application/json; charset=utf-8' `
                -Body ([Text.Encoding]::UTF8.GetBytes((@{ passphrase = $Phrase } | ConvertTo-Json)))
            Write-Host "Unlocked: $($r.unlocked -join ', ')"
        } catch { Write-Warning "Not unlocked ($($_.ErrorDetails.Message)): press Unlock rules in the app's Design tab" }
        $sets = @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/rulesets")
    }
    $Phrase = $null
}
Write-Host ("Running. Rule sets: " + (($sets | ForEach-Object { if ($_.locked) { "$($_.id) (locked)" } else { "$($_.id) ($($_.count) rules)" } }) -join ', ')) -ForegroundColor Green
# For the Design tab (where the service's copy of the code is, to see when it is older than the app's) and the
# uninstaller (that there is a service to remove). Nothing secret.
@{ home = $ServiceHome; port = $Port; account = 'NT AUTHORITY\LOCAL SERVICE'; task = $TaskName; installed = (Get-Date).ToString('s') } |
    ConvertTo-Json | Set-Content -Path (Join-Path $Work 'service.json') -Encoding utf8

Step 'Other copies of the decks your account can still read'
$names = @($plainDecks) + @(Get-ChildItem $Vault -Filter *.qdeck -ErrorAction SilentlyContinue | ForEach-Object { [IO.Path]::ChangeExtension($_.Name, '.json') }) | Sort-Object -Unique
if (-not $names) { $names = @('foundry.json') }
Write-Host "Looking through $AppDir for $($names -join ', ') (about half a minute) ..."
$copies = @(Find-Files $AppDir $names | Where-Object { $_ -and -not $_.StartsWith($Vault) })
if ($copies) {
    Write-Warning 'These copies are not protected: delete them (a deck committed to git stays in its history: rewrite the history or replace the deck):'
    $copies | ForEach-Object { Write-Host "  $_" }
} else { Write-Host 'None under the app folder.' }
Remove-Item -Recurse -Force $Incoming -ErrorAction SilentlyContinue
Write-Host "`nCheck from a normal (not elevated) window:  type `"$Vault\foundry.json`"   ->  Access is denied."
if ($FromApp) { Start-Sleep -Seconds 5 }
