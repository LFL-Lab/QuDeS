# Compares two app versions like '1.0.0+20260928.1441' or '1.1.0b2+20261105.0900' (a, b, rc = pre-releases, which come
# before their release): the numbers first, then the pre-release, then the build stamp.
#
#   compare-version.ps1 <new> <old>     exit code 0 = new is the same or newer, 2 = new is older, 3 = not understood
#
# Used by the setup wizard (QuDeS.iss) to warn before an older version is installed over a newer one.
param([string]$New, [string]$Old)

function Version-Key([string]$v) {
    $main, $stamp = $v.Trim() -split '\+', 2
    if ($main -notmatch '^(\d+)\.(\d+)\.(\d+)(?:[-.]?(a|alpha|b|beta|rc)[.]?(\d*))?$') { throw "Unrecognized version '$v'" }
    $rank = @{ a = 0; alpha = 0; b = 1; beta = 1; rc = 2 }
    $pre = if ($Matches[4]) { $rank[$Matches[4]] } else { 3 }
    $preNum = if ($Matches[5]) { [int]$Matches[5] } else { 0 }
    return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3], $pre, $preNum, [string]$stamp)
}
function Compare-AppVersion([string]$a, [string]$b) {
    $ka = Version-Key $a
    $kb = Version-Key $b
    for ($i = 0; $i -lt 5; $i++) {
        if ($ka[$i] -ne $kb[$i]) { return [math]::Sign($ka[$i] - $kb[$i]) }
    }
    return [math]::Sign([string]::CompareOrdinal($ka[5], $kb[5]))
}

try {
    if ((Compare-AppVersion $New $Old) -lt 0) { exit 2 }
    exit 0
} catch {
    exit 3
}
