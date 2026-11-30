<#
.SYNOPSIS
  Unlocks the encrypted DRC rule decks in the DRC service with your passphrase, once after each start of the service.

.DESCRIPTION
  The app's Design tab opens this: Start DRC service when the rules are locked, and Unlock rules. Runs as
  you, no administrator rights: the passphrase goes to the service on 127.0.0.1 only, which decrypts the decks into its
  own memory; the files stay encrypted. Type the passphrase here only, never into a chat with an agent.
#>
param([string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path)
$port = 8781
$marker = Join-Path $AppDir 'user_data\state\qudes_drc\service.json'
if (Test-Path $marker) {
    # the marker is a file any program running as you can write: only a plain port number is taken from it
    $named = [string](Get-Content $marker -Raw | ConvertFrom-Json).port
    $p = 0
    if (-not [int]::TryParse($named, [ref]$p) -or $p -lt 1 -or $p -gt 65535) {
        Write-Host "service.json names no valid port ($named): nothing was sent." -ForegroundColor Red
        Read-Host 'Press Enter to close'
        exit 1
    }
    $port = $p
}
$base = "http://127.0.0.1:$port"

function Done($text, $color) { Write-Host $text -ForegroundColor $color; Start-Sleep -Seconds 4; exit }

# (A port written into the marker file by something running as you is covered too.)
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
$problem = Get-ListenerProblem $port  # nothing listening: the next request says the service does not answer
if ($problem) {
    Write-Host $problem -ForegroundColor Red
    Write-Host 'Your passphrase was not sent. Press Stop DRC service and then Start DRC service in the Design tab of the app, or ask whoever set it up.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
try {
    $sets = @(Invoke-RestMethod -Uri "$base/rulesets" -TimeoutSec 5)
} catch {
    Write-Host "The DRC service does not answer on port $port. Press Start DRC service in the app's Design tab." -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
$locked = @($sets | Where-Object { $_.locked })
if (-not $locked) { Done 'The DRC rules are unlocked already.' Green }
Write-Host "Locked: $(($locked | ForEach-Object { $_.label }) -join ', ')"
for ($try = 1; $try -le 3; $try++) {
    $s = Read-Host -AsSecureString 'Your DRC passphrase'
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { $phrase = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    if (-not $phrase) { exit }
    try {
        $r = Invoke-RestMethod -Uri "$base/unlock" -Method Post -ContentType 'application/json; charset=utf-8' -TimeoutSec 60 `
            -Body ([Text.Encoding]::UTF8.GetBytes((@{ passphrase = $phrase } | ConvertTo-Json)))
        $phrase = $null
        Done "Unlocked: $($r.unlocked -join ', '). Run DRC works until the service stops." Green
    } catch {
        $phrase = $null
        $why = try { ($_.ErrorDetails.Message | ConvertFrom-Json).detail } catch { $_.Exception.Message }
        Write-Host $why -ForegroundColor Yellow
    }
}
Read-Host 'Not unlocked. Press Enter to close'
exit 1
