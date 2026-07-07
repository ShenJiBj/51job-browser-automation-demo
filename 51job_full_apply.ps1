param(
    [int]$Port = 9231,
    [string]$Profile = "chrome-profile",
    [int]$ApplyLimit = 0,
    [switch]$Apply,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProfilePath = Join-Path $ProjectRoot $Profile

Set-Location $ProjectRoot

function Resolve-NodeExe {
    $pathNode = Get-Command node -ErrorAction SilentlyContinue
    if ($pathNode) {
        return $pathNode.Source
    }

    $candidates = @(
        "C:\tools\cursor\resources\app\resources\helpers\node.exe",
        (Join-Path $env:LOCALAPPDATA "Programs\cursor\resources\app\resources\helpers\node.exe")
    )

    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) {
            return $candidate
        }
    }

    throw "node.exe not found. Install Node.js or make Cursor's helper node.exe available."
}

$NodeExe = Resolve-NodeExe

Write-Host "=== 51job clean/filter/apply workflow ==="
Write-Host "ProjectRoot: $ProjectRoot"
Write-Host "Profile: $ProfilePath"
Write-Host "Port: $Port"
Write-Host "Node: $NodeExe"
Write-Host ""

if (-not $Apply -or $DryRun) {
    Write-Host "Dry-run only. Would run:"
    Write-Host "  & `"$NodeExe`" .\51job_silent_open_filtered.mjs --port=$Port"
    if ($ApplyLimit -gt 0) {
        Write-Host "  & `"$NodeExe`" .\51job_debug_apply.mjs --port=$Port --apply-limit=$ApplyLimit"
    } else {
        Write-Host "  & `"$NodeExe`" .\51job_debug_apply.mjs --port=$Port"
    }
    Write-Host ""
    Write-Host "To perform real applications, rerun with -Apply."
    exit 0
}

Write-Host "Step 1/3: close existing 51job Chrome ..."
Get-CimInstance Win32_Process -Filter "name = 'chrome.exe'" |
    Where-Object {
        $cmd = $_.CommandLine
        $cmd -and (
            $cmd -like "*$ProfilePath*" -or
            $cmd -like "*--remote-debugging-port=$Port*"
        )
    } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped PID $($_.ProcessId)"
    }

Start-Sleep -Seconds 2

Write-Host ""
Write-Host "Step 2/3: open Chrome and apply filters ..."
& $NodeExe .\51job_silent_open_filtered.mjs --port=$Port
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

Write-Host ""
Write-Host "Step 3/3: apply visible first-page jobs ..."
if ($ApplyLimit -gt 0) {
    & $NodeExe .\51job_debug_apply.mjs --port=$Port --apply-limit=$ApplyLimit
} else {
    & $NodeExe .\51job_debug_apply.mjs --port=$Port
}
exit $LASTEXITCODE
