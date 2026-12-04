<#
.SYNOPSIS
  Edits the encrypted DRC rule decks: one deck's rules, the passphrase of them all, recovers them with the recovery key,
  or starts over without them.

.DESCRIPTION
  The DRC panel's DRC rules menu in the app runs this (an installed app also has the Start menu entry "QuDeS - edit
  the DRC rules"). Every mode asks for administrator rights, because the vault is the service's.

  Edit (the default): your passphrase, then the deck opens in a small editor window (backend/services/drc_deck_editor.py)
  that decrypts it in memory only. No plaintext file is ever written, so no editor autosave or recent-files list keeps
  a copy. Save checks the deck and encrypts it again with the same passphrase.

  -ChangePassphrase: your current passphrase, then a new one twice. Every deck in the vault is encrypted again with the
  new one (backend/services/drc_crypt.py rekey: all are opened first, so a wrong passphrase changes nothing), and a
  running service gets the new one.

  -Recover: for a forgotten passphrase. A new passphrase twice; every deck in the vault is opened with the recovery
  key (<service home>-recovery, which only administrators can read; backend/services/drc_crypt.py recover)
  and encrypted again with the new one. A deck without a recovery copy cannot be recovered: for
  those only -StartOver is left.

  -StartOver: the service stops, every file in the vault moves to <service home>-recovery\set-aside\<date-time> (only
  administrators can open it; the decks there stay encrypted, and those with a recovery copy can still be recovered),
  and the empty vault is your account's again. Copy the foundry's deck into it and press Start DRC service: the setup
  encrypts it with a new passphrase.

      powershell -ExecutionPolicy Bypass -File packaging\windows\drc-edit.ps1 [-Ruleset foundry | -ChangePassphrase | -Recover | -StartOver]
#>
param(
    [string]$Ruleset = 'foundry',
    [switch]$ChangePassphrase,
    [switch]$StartOver,
    [switch]$Recover,
    [string]$Owner = '',  # who gets the vault back after -StartOver (the elevated window may be an administrator's)
    [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)
$Mode = if ($StartOver) { 'StartOver' } elseif ($ChangePassphrase) { 'ChangePassphrase' } elseif ($Recover) { 'Recover' } else { 'Edit' }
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
# Once the service is installed, what runs elevated is the service's own copy of the script (in its home, which only
# administrators can change), not the app folder's: that copy checks the app's new DRC code against the pinned release
# key before it uses any of it. Used only when the copy and every folder above it up to the home are owned by
# Administrators (or SYSTEM) and nobody else may write them.
function Get-TrustedScript([string]$name) {
    $home_ = Join-Path (Split-Path -Qualifier $AppDir) 'QuDeS-DRC'
    $path = Join-Path $home_ "trust\packaging\windows\$name"
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    $admins = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')  # + TrustedInstaller
    [int64]$write = 0x2 -bor 0x4 -bor 0x10 -bor 0x40 -bor 0x100 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000
    $p = $path
    while ($true) {
        try { $acl = Get-Acl -LiteralPath $p } catch { return $null }
        try {
            $owner = (New-Object System.Security.Principal.NTAccount($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value
        } catch { return $null }
        if ($admins -notcontains $owner) { return $null }
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne 'Allow') { continue }
            try { $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { return $null }
            if ($admins -notcontains $sid -and (([int64]$rule.FileSystemRights) -band $write)) { return $null }
        }
        if ($p -eq $home_) { break }
        $p = Split-Path -Parent $p
    }
    return $path
}
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    # Windows' prompt only names "Windows PowerShell": say first what it is for
    $vaultShown = Join-Path $AppDir 'user_data\drc_vault'
    $what = @{
        Edit             = @("To edit the DRC rules ($Ruleset.qdeck)", 'Then you type your DRC passphrase and the rules open in an editor window.', 'edit the DRC rules')
        ChangePassphrase = @('To change the passphrase of the DRC rules', 'Then you type your current passphrase and a new one, and every rule file is encrypted again with the new one.', 'change the DRC passphrase')
        Recover          = @('To recover the DRC rules with the recovery key', 'Then you choose a new passphrase, and every rule file is opened with the recovery key, which only administrators can read, and encrypted again with the new passphrase.', 'recover the DRC rules')
        StartOver        = @('To start over with the DRC rules', "Then the DRC service stops, the encrypted rule files move to a folder only administrators can open (they stay encrypted), and the empty folder above is yours again. Copy the foundry's deck into it and press Start DRC service to choose a new passphrase.", 'start over with the DRC rules')
    }[$Mode]
    $text = "$($what[0]), QuDeS needs administrator rights: the rule folder`n    $vaultShown`nis readable only by the DRC service.`n`n" +
        "Windows will next ask whether to allow `"Windows PowerShell`" to make changes to your device: that is this step. " +
        "$($what[1])`n`nContinue?"
    # Yes/No, information, in front of every window (system modal, foreground, topmost); Yes = 6
    if ((New-Object -ComObject WScript.Shell).Popup($text, 0, "QuDeS - $($what[2])", 0x4 + 0x40 + 0x1000 + 0x10000 + 0x40000) -ne 6) { exit }
    $script = Get-TrustedScript 'drc-edit.ps1'
    if ($script -and $Mode -ne 'Edit' -and -not (Select-String -LiteralPath $script -SimpleMatch "[switch]`$$Mode" -Quiet)) {
        # the service's own copy is older than this mode: never fall back to the app folder's copy once it is installed
        $null = (New-Object -ComObject WScript.Shell).Popup("The DRC service runs an older copy of this script. Update it first: press Stop DRC service, then Start DRC service in the Design tab of the app.", 0, "QuDeS - $($what[2])", 0x30 + 0x1000 + 0x10000 + 0x40000)
        exit
    }
    if (-not $script) {
        # No trusted copy: once the service is installed (its marker, or its home folder that only administrators own),
        # never run the app folder's copy elevated. Any program running as you can change it, and it reads the passphrase.
        $installed = (Test-Path -LiteralPath (Join-Path $AppDir 'user_data\state\qudes_drc\service.json')) -or
            (Test-Path -LiteralPath (Join-Path (Split-Path -Qualifier $AppDir) 'QuDeS-DRC'))
        if ($installed) {
            $null = (New-Object -ComObject WScript.Shell).Popup("The DRC service is installed, but its own trusted copy of this script is missing or can be changed by others, so it was not run with administrator rights. Set the DRC service up again: press Stop DRC service, then Start DRC service in the Design tab of the app.", 0, "QuDeS - $($what[2])", 0x30 + 0x1000 + 0x10000 + 0x40000)
            exit 1
        }
        $script = $PSCommandPath
    }
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"", '-Ruleset', $Ruleset, '-AppDir', "`"$AppDir`"")
    if ($Mode -ne 'Edit') { $argv += @("-$Mode", '-Owner', "`"$([Security.Principal.WindowsIdentity]::GetCurrent().Name)`"") }
    try {
        Start-Process powershell.exe -Verb RunAs -ArgumentList $argv
    } catch { Write-Host "Administrator rights are needed to $($what[2])." -ForegroundColor Red; Start-Sleep 4 }
    exit
}
$ErrorActionPreference = 'Stop'
trap { Write-Host "`n$_" -ForegroundColor Red; Read-Host 'Press Enter to close'; exit 1 }

$Vault = Join-Path $AppDir 'user_data\drc_vault'
$marker = Join-Path $AppDir 'user_data\state\qudes_drc\service.json'
if (-not (Test-Path $marker)) { throw 'The DRC service is not set up (Start DRC service in the Design tab of the app sets it up).' }
$svc = Get-Content $marker -Raw | ConvertFrom-Json
# This runs as Administrator: the Python it starts and the folder it runs in come from the service's scheduled task,
# which only administrators can change, never from service.json (any program running as you can rewrite that file).
$task = Get-ScheduledTask -TaskName $(if ($svc.task) { [string]$svc.task } else { 'QuDeS DRC service' }) -ErrorAction SilentlyContinue
if (-not $task -or -not $task.Actions -or -not $task.Actions[0].WorkingDirectory) {
    throw 'The DRC service task is not registered (Start DRC service in the Design tab of the app sets it up).'
}
$serviceHome = [string]$task.Actions[0].WorkingDirectory
$Py = [string]$task.Actions[0].Execute
if (-not $Py.StartsWith((Join-Path $serviceHome 'venv\'), [StringComparison]::OrdinalIgnoreCase)) {
    throw "The DRC service task runs $Py, not the service's own Python in $serviceHome. Set the DRC service up again."
}
$svc | Add-Member -NotePropertyName home -NotePropertyValue $serviceHome -Force
$port = 0
if (-not [int]::TryParse([string]$svc.port, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { throw "service.json names no valid port ($($svc.port))." }
$svc.port = $port

function Read-Secret([string]$prompt) {
    $s = Read-Host -AsSecureString $prompt
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
# Gives the running service the passphrase (so it reads the decks again). $false when it is not running or did not take it.
function Send-Unlock([string]$phrase) {
    if (-not (Get-NetTCPConnection -LocalPort ([int]$svc.port) -State Listen -ErrorAction SilentlyContinue)) { return $false }
    $problem = Get-ListenerProblem ([int]$svc.port)
    if ($problem) { throw "$problem The passphrase was not sent." }
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$($svc.port)/unlock" -Method Post -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes((@{ passphrase = $phrase } | ConvertTo-Json))) | Out-Null
        return $true
    } catch { return $false }
}
# The service's Python with lines on its stdin, as UTF-8 bytes written straight to it (a PowerShell pipe would turn
# characters it cannot encode into '?': another passphrase than the service gets). @{code; err}
function Invoke-ServicePython([string]$arguments, [string[]]$lines, [switch]$KeepStderr) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Py
    $psi.Arguments = "-E -s -X utf8 $arguments"
    $psi.WorkingDirectory = $svc.home
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardError = [bool]$KeepStderr
    $p = [System.Diagnostics.Process]::Start($psi)
    $bytes = [Text.Encoding]::UTF8.GetBytes((($lines | ForEach-Object { "$_`n" }) -join ''))
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.Close()
    $err = if ($KeepStderr) { $p.StandardError.ReadToEnd() } else { '' }
    $p.WaitForExit()
    return @{ code = $p.ExitCode; err = $err.Trim() }
}

if ($Mode -eq 'StartOver') {
    $Host.UI.RawUI.WindowTitle = 'QuDeS - starting over with the DRC rules'
    Write-Host "QuDeS - starting over with the DRC rules`n" -ForegroundColor Cyan
    Write-Host 'Stopping the DRC service'
    Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 30 -and (Get-NetTCPConnection -LocalPort ([int]$svc.port) -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
    $items = @(Get-ChildItem -LiteralPath $Vault -Force -ErrorAction SilentlyContinue)
    if ($items) {
        # in the recovery folder next to the service's home, which only administrators can open (not inside the home:
        # updating the service resets what is inside it to the home's entries, which let every account read)
        $recovery = "$serviceHome-recovery"
        if (-not (Test-Path -LiteralPath $recovery)) {
            New-Item -ItemType Directory -Path $recovery | Out-Null
            & icacls.exe $recovery /setowner '*S-1-5-32-544' | Out-Null
            & icacls.exe $recovery /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Could not lock $recovery (icacls exit $LASTEXITCODE): nothing was moved." }
        }
        if (-not (Get-Acl -LiteralPath $recovery).AreAccessRulesProtected) { throw "$recovery is open to others: nothing was moved." }
        $aside = Join-Path $recovery ('set-aside\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        New-Item -ItemType Directory -Path $aside -Force | Out-Null
        foreach ($item in $items) {
            Move-Item -LiteralPath $item.FullName -Destination $aside -Force
            # a move keeps a file's entries (the service's read right among them): take the folder's instead. Only the
            # moved item is reset, never $aside itself, which would let it inherit from above again.
            & icacls.exe (Join-Path $aside $item.Name) /reset /T /C | Out-Null
        }
        Write-Host "Moved $($items.Count) file(s) from the rule folder to $aside" -ForegroundColor Green
        Write-Host '  Only administrators can open that folder. The decks there stay encrypted; those with a recovery copy can still be recovered (copy one back into the rule folder, Start DRC service, then Recover rules).'
    } else {
        Write-Host 'The rule folder is empty already.'
    }
    $me = if ($Owner) { $Owner } else { [Security.Principal.WindowsIdentity]::GetCurrent().Name }
    & icacls.exe $Vault /setowner $me /T /C | Out-Null
    & icacls.exe $Vault /reset /T /C | Out-Null
    Write-Host "`nThe rule folder is yours again:`n    $Vault" -ForegroundColor Green
    Write-Host "Copy the foundry's deck into it (for example foundry.json), then press Start DRC service in the Design tab of the app."
    Write-Host 'The setup encrypts the deck with a new passphrase you choose. Keep that one in a password manager.'
    Read-Host "`nPress Enter to close"
    exit
}

if ($Mode -eq 'ChangePassphrase') {
    $Host.UI.RawUI.WindowTitle = 'QuDeS - changing the DRC passphrase'
    Write-Host "QuDeS - changing the DRC passphrase`n" -ForegroundColor Cyan
    $decks = @(Get-ChildItem -LiteralPath $Vault -Filter *.qdeck -File)
    if (-not $decks) { throw "There is no encrypted deck in $Vault" }
    Write-Host "Every encrypted deck is encrypted again with the new passphrase: $(($decks | ForEach-Object Name) -join ', ')`n"
    $old = Read-Secret 'Your current DRC passphrase'
    while ($true) {
        $new = Read-Secret 'A new passphrase (at least 12 characters)'
        if ($new.Length -lt 12) { Write-Host 'At least 12 characters, please.' -ForegroundColor Yellow; continue }
        if ($new -ceq $old) { Write-Host 'That is the current passphrase.' -ForegroundColor Yellow; continue }
        if ((Read-Secret 'The same again') -cne $new) { Write-Host 'They differ.' -ForegroundColor Yellow; continue }
        break
    }
    $files = ($decks | ForEach-Object { "`"$($_.FullName)`"" }) -join ' '
    $r = Invoke-ServicePython "-m backend.services.drc_crypt rekey $files" @($old, $new) -KeepStderr
    $old = $null
    if ($r.code -eq 2) {
        $new = $null
        throw 'The DRC service runs an older copy of the DRC code. Update it first (Stop DRC service, then Start DRC service), then change the passphrase. Nothing was changed.'
    }
    if ($r.code -ne 0) { $new = $null; throw "Nothing was changed: $($r.err)" }
    Write-Host "`nThe passphrase is changed. Keep the new one in a password manager." -ForegroundColor Green
    if (Send-Unlock $new) { Write-Host 'The DRC service has the rules unlocked with it now.' }
    else { Write-Host 'Unlock the rules with the new passphrase the next time you start the DRC service.' }
    $new = $null
    Read-Host "`nPress Enter to close"
    exit
}

if ($Mode -eq 'Recover') {
    $Host.UI.RawUI.WindowTitle = 'QuDeS - recovering the DRC rules'
    Write-Host "QuDeS - recovering the DRC rules`n" -ForegroundColor Cyan
    $key = Join-Path "$serviceHome-recovery" 'recovery-mlkem1024.key'
    if (-not (Test-Path -LiteralPath $key -PathType Leaf)) {
        $key = Join-Path "$serviceHome-recovery" 'recovery.key'
    }
    if (-not (Test-Path -LiteralPath $key)) {
        throw "There is no recovery key in $serviceHome-recovery. Set the DRC service up again (Stop DRC service, then Start DRC service) to make one. Decks it encrypts from then on can be recovered."
    }
    $decks = @(Get-ChildItem -LiteralPath $Vault -Filter *.qdeck -File)
    if (-not $decks) { throw "There is no encrypted deck in $Vault" }
    Write-Host "Every encrypted deck is opened with the recovery key and encrypted again with a new passphrase: $(($decks | ForEach-Object Name) -join ', ')"
    Write-Host "Type the new passphrase only here, never into a chat with an AI agent. Keep it in a password manager.`n"
    while ($true) {
        $new = Read-Secret 'A new passphrase (at least 12 characters)'
        if ($new.Length -lt 12) { Write-Host 'At least 12 characters, please.' -ForegroundColor Yellow; continue }
        if ((Read-Secret 'The same again') -cne $new) { Write-Host 'They differ.' -ForegroundColor Yellow; continue }
        break
    }
    $files = ($decks | ForEach-Object { "`"$($_.FullName)`"" }) -join ' '
    $r = Invoke-ServicePython "-m backend.services.drc_crypt recover `"$key`" $files" @($new) -KeepStderr
    if ($r.code -eq 2) {
        $new = $null
        throw 'The DRC service runs an older copy of the DRC code. Update it first (Stop DRC service, then Start DRC service), then recover. Nothing was changed.'
    }
    if ($r.code -ne 0) { $new = $null; throw "Nothing was changed: $($r.err)" }
    Write-Host "`nRecovered: the rules have the new passphrase now." -ForegroundColor Green
    if (Send-Unlock $new) { Write-Host 'The DRC service has the rules unlocked with it now.' }
    else { Write-Host 'Unlock the rules with the new passphrase the next time you start the DRC service.' }
    $new = $null
    Read-Host "`nPress Enter to close"
    exit
}

$Host.UI.RawUI.WindowTitle = "QuDeS - editing the DRC rules ($Ruleset)"
Write-Host "QuDeS - editing the DRC rules ($Ruleset.qdeck)`n" -ForegroundColor Cyan
$deck = Join-Path $Vault "$Ruleset.qdeck"
if (-not (Test-Path $deck)) { throw "There is no encrypted deck $Ruleset.qdeck in $Vault" }

$phrase = Read-Secret "Your DRC passphrase (to open $Ruleset)"
Write-Host 'The editor window is open (it may be behind this one).'
$code = (Invoke-ServicePython "-m backend.services.drc_deck_editor `"$deck`"" @($phrase)).code
if ($code -eq 3) { $phrase = $null; Write-Host 'No change.'; Start-Sleep 3; exit }
if ($code -ne 0) { $phrase = $null; throw 'The deck was not opened (wrong passphrase?).' }
if (Send-Unlock $phrase) { Write-Host 'Saved. The DRC service uses the new rules now.' -ForegroundColor Green }
else { Write-Warning 'Saved, but the service did not take the new rules: unlock again (Unlock rules in the Design tab of the app).' }
$phrase = $null
Start-Sleep -Seconds 4
