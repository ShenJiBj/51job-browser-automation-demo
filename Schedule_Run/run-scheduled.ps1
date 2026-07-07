param(
    [string]$TaskId = "",

    [switch]$DryRun,

    [switch]$List,

    [switch]$Apply
)

$ErrorActionPreference = "Stop"
$ScheduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScheduleRoot
$DaemonScript = Join-Path $ScheduleRoot "scheduler-daemon.ps1"
$ApplyScript = Join-Path $ProjectRoot "51job_full_apply.ps1"

Set-Location $ScheduleRoot

if ($List) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $DaemonScript -ShowOnly
    exit $LASTEXITCODE
}

if ($TaskId -and $TaskId -ne "51job-silent-detail-apply-daily-slots") {
    Write-Host "Unknown task id: $TaskId"
    Write-Host "Known task id: 51job-silent-detail-apply-daily-slots"
    exit 1
}

Push-Location $ProjectRoot
try {
    if ($Apply -and -not $DryRun) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $ApplyScript -Apply
    } else {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $ApplyScript -DryRun
    }
} finally {
    Pop-Location
}
exit $LASTEXITCODE
