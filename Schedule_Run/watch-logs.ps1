param(
    [ValidateSet("Events", "Daemon", "LatestRun")]
    [string]$Mode = "Events",

    [int]$Tail = 200
)

$ErrorActionPreference = "Stop"
$ScheduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $ScheduleRoot "logs"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ($Mode -eq "Events") {
    $logFile = Join-Path $LogDir "apply-events.log"
    if (-not (Test-Path $logFile)) {
        New-Item -ItemType File -Force -Path $logFile | Out-Null
    }

    Write-Host "Watching trigger/apply events:"
    Write-Host "  $logFile"
    Write-Host ""
    Get-Content -Path $logFile -Tail $Tail -Wait -Encoding UTF8
    exit 0
}

if ($Mode -eq "Daemon") {
    $logFile = Join-Path $LogDir "scheduler-daemon.log"
    if (-not (Test-Path $logFile)) {
        New-Item -ItemType File -Force -Path $logFile | Out-Null
    }

    Write-Host "Watching daemon log:"
    Write-Host "  $logFile"
    Write-Host ""
    Get-Content -Path $logFile -Tail $Tail -Wait -Encoding UTF8
    exit 0
}

$latestRunLog = Get-ChildItem -Path $LogDir -Filter "*-51job-silent-detail-apply.log" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1

if (-not $latestRunLog) {
    Write-Host "No single-run apply log found yet."
    Write-Host "After the scheduler triggers, run this again:"
    Write-Host "  .\watch-logs.ps1 -Mode LatestRun"
    exit 0
}

Write-Host "Watching latest single-run apply log:"
Write-Host "  $($latestRunLog.FullName)"
Write-Host ""
Get-Content -Path $latestRunLog.FullName -Tail $Tail -Wait -Encoding UTF8
