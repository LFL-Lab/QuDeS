<#
.SYNOPSIS
  Sets up the DRC service from a normal window (or with -Uninstall removes it): says what it is about to do and why, then
  asks Windows for administrator rights and runs drc-service-install.ps1 (drc-service-uninstall.ps1 -UnlockVault) in an
  elevated window.

.DESCRIPTION
  What the Design tab's Start DRC service runs when the service must be set up first (a rule deck in user_data\drc_vault
  that is not locked yet, a setup that did not finish, or service code older than the app's), what the Start-menu
  entry "QuDeS - set up the DRC service" runs, and what the uninstaller runs. -Start / -Stop: only start or stop
  the service's task, for when Windows refuses this account the task itself. Windows' own prompt only names "Windows
  PowerShell", so a message box first says what this is for; No there is the same as No to Windows' prompt. Exit
  code: 0 done (-Uninstall: also when there was no service), 1 the setup failed, 2 declined.
#>
param(
    [switch]$Uninstall,
    [switch]$Start,
    [switch]$Stop,
    [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)
$marker = Join-Path $AppDir 'user_data\state\qudes_drc\service.json'  # written by drc-service-install.ps1
if ($Uninstall -and -not (Test-Path $marker)) { exit 0 }
$vault = Join-Path $AppDir 'user_data\drc_vault'

# A message box in front of everything. The Design tab's Start DRC service and the uninstaller run this without a window of its own, and
# Windows keeps a box of such a process behind the others (a Forms box with a hidden owner was never seen): system
# modal + topmost + set foreground puts it on top. Yes = 6.
function Ask([string]$text, [string]$title = 'QuDeS - DRC rules') {
    $yesNo, $info, $systemModal, $foreground, $topmost = 0x4, 0x40, 0x1000, 0x10000, 0x40000
    return (New-Object -ComObject WScript.Shell).Popup($text, 0, $title, $yesNo + $info + $systemModal + $foreground + $topmost) -eq 6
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
$uac = "Windows will then ask whether to allow `"Windows PowerShell`" to make changes to your device: that is this step."

if ($Start -or $Stop) {  # only the task: Windows refused this account to run / end it itself
    $verb = if ($Start) { 'start' } else { 'stop' }
    $text = "To $verb the QuDeS DRC service, Windows needs administrator rights here (this account may not $verb its task)." +
            "`n`n$uac`n`nContinue?"
    if ($env:QUDES_DRC_SETUP_DRYRUN) { Write-Output $text; exit 2 }
    if (-not (Ask $text)) { exit 2 }
    $cmd = if ($Start) { "Start-ScheduledTask -TaskName 'QuDeS DRC service'" } else { "Stop-ScheduledTask -TaskName 'QuDeS DRC service'" }
    try {
        $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $cmd)
    } catch { exit 2 }
    exit $p.ExitCode
}

if ($Uninstall) {
    $text = "QuDeS is being removed. Its DRC service is removed too: the `"QuDeS DRC service`" " +
            "task and its program folder.`n`nYour account gets access to the DRC rule folder again:`n    $vault`n" +
            "(rule files you encrypted stay encrypted).`n`nThis needs administrator rights. $uac`n`nContinue?"
} else {
    $found = @()  # decks this account can still read: not protected yet (plain, or encrypted ones copied in)
    try { $found = @(Get-ChildItem -LiteralPath $vault -File -ErrorAction Stop | Where-Object { $_.Extension -in '.json', '.qdeck' } | ForEach-Object Name) } catch { }
    $plain = @($found | Where-Object { $_ -like '*.json' })
    if ($found) {
        $first = if ($plain) {
            "  - encrypt it with a passphrase you choose (asked for in the window that opens after Windows' prompt; the plain file is then deleted),`n"
        } else {
            "  - keep it encrypted: you unlock it with your passphrase after each start of the service,`n"
        }
        $text = "QuDeS found the DRC rule file$(if ($found.Count -gt 1) { 's' }):`n    $($found -join "`n    ")`nin $vault`n`n" +
                "To keep its values away from AI agents and other programs on this computer, QuDeS will:`n" + $first +
                "  - make that folder readable only by the QuDeS DRC service (it runs as Windows' built-in Local Service account),`n" +
                "  - run the DRC service now, and again whenever you press Start DRC service. Run DRC then gets only rule codes and regions.`n`n" +
                "This needs administrator rights once. $uac`n`nContinue?"
    } elseif (-not (Test-Path $marker)) {  # locked, but the last setup stopped before the service ran
        $text = "The last setup of the QuDeS DRC service did not finish: your DRC rules in`n    $vault`nare encrypted and " +
                "locked, but the DRC service that checks against them is not running, so Run DRC cannot work yet.`n`n" +
                "QuDeS sets the service up again now (your rule files and passphrase stay as they are; you type the " +
                "passphrase at the end to unlock them).`n`nThis needs administrator rights. $uac`n`nContinue?"
    } else {
        $text = "The QuDeS DRC service runs an older copy of the DRC code than this version of QuDeS, so it is updated " +
                "now. Your rule files and passphrase stay as they are.`n`nThis needs administrator rights. $uac`n`nContinue?"
    }
}
$name = if ($Uninstall) { 'drc-service-uninstall.ps1' } else { 'drc-service-install.ps1' }
$script = Get-TrustedScript $name
if (-not $script) { $script = Join-Path $PSScriptRoot $name }  # not installed yet: the app's (the first install)
$argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"", '-AppDir', "`"$AppDir`"", '-FromApp')
# The elevated window may be another account (a user who is not an administrator types an administrator's name and
# password): it has another profile and PATH, so what is the user's is found here and passed on - uv, and who the
# user is (the vault goes back to them on uninstall).
$me = "$env:USERDOMAIN\$env:USERNAME"
if ($Uninstall) {
    $argv += @('-UnlockVault', '-Owner', "`"$me`"")
} else {
    $uv = (Get-Command uv -ErrorAction SilentlyContinue).Source
    if (-not $uv) { $uv = @("$env:USERPROFILE\.local\bin\uv.exe", "$env:USERPROFILE\.cargo\bin\uv.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1 }
    if ($uv) { $argv += @('-Uv', "`"$uv`"") }
}
# the tests: what the box would say and what the elevated window would get, nothing done
if ($env:QUDES_DRC_SETUP_DRYRUN) { Write-Output $text; Write-Output "ARGS: $($argv -join ' ')"; exit 2 }
if (-not (Ask $text)) { exit 2 }
try {
    $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList $argv
} catch {
    exit 2  # "Do you want to allow this app to make changes" was answered No
}
exit $p.ExitCode
