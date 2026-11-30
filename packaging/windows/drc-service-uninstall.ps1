<#
.SYNOPSIS
  Removes the QuDeS DRC service (drc-service-install.ps1): the scheduled task and the service's home.

.DESCRIPTION
  From an administrator PowerShell:

      powershell -ExecutionPolicy Bypass -File packaging\windows\drc-service-uninstall.ps1 [-UnlockVault]

  The vault stays locked unless -UnlockVault is given; with it the decks go back to normal permissions (your account
  can read them, and the app checks in-process again). Without the service and with the vault locked, the app cannot run
  a foundry DRC check.
#>
#Requires -RunAsAdministrator
param(
    [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
    [string]$ServiceHome = '',
    [string]$TaskName = 'QuDeS DRC service',
    [switch]$UnlockVault,
    [string]$Owner = '',  # who gets the vault back (drc-service-setup.ps1 passes the user: this window may be an administrator's)
    [switch]$FromApp  # run by drc-service-setup.ps1 (the uninstaller) in a window of its own: keep it open on an error
)
$ErrorActionPreference = 'Stop'
trap {
    Write-Host "`nThe DRC service was not removed: $_" -ForegroundColor Red
    if ($FromApp) { Read-Host 'Press Enter to close' }
    exit 1
}
$Host.UI.RawUI.WindowTitle = 'QuDeS - removing the DRC service'
Write-Host 'QuDeS - removing the DRC service' -ForegroundColor Cyan
$Vault = Join-Path $AppDir 'user_data\drc_vault'
$marker = Join-Path $AppDir 'user_data\state\qudes_drc\service.json'
# The folder removed (as Administrator) is the one the service's task runs in, which only administrators can change,
# else the default: never one named in service.json, which any program running as you can rewrite.
if (-not $ServiceHome) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.Actions -and $task.Actions[0].WorkingDirectory) { $ServiceHome = [string]$task.Actions[0].WorkingDirectory }
}
if (-not $ServiceHome) { $ServiceHome = Join-Path (Split-Path -Qualifier $AppDir) 'QuDeS-DRC' }
if ((Split-Path -Leaf $ServiceHome) -ne 'QuDeS-DRC' -or -not (Test-Path (Join-Path $ServiceHome 'run_service.py'))) {
    if (Test-Path $ServiceHome) { throw "$ServiceHome does not look like the DRC service's folder: nothing was removed." }
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed the task $TaskName"
}
if (Test-Path $ServiceHome) {
    Remove-Item -Recurse -Force $ServiceHome
    Write-Host "Removed $ServiceHome"
}
if ($UnlockVault -and (Test-Path $Vault)) {
    # back to what the folder above gives (your account's), owned by you (not by the administrator who approved this)
    $me = if ($Owner) { $Owner } else { [System.Security.Principal.WindowsIdentity]::GetCurrent().Name }
    & icacls.exe $Vault /setowner $me /T /C | Out-Null
    & icacls.exe $Vault /reset /T /C | Out-Null
    Write-Host "Unlocked $Vault"
}
Remove-Item $marker -ErrorAction SilentlyContinue
