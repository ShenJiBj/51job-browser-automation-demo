param(
    [int]$PollInterval = 0,
    [switch]$Apply
)

$ErrorActionPreference = "Stop"
$ScheduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScheduleRoot
$PidFile = Join-Path $ScheduleRoot "state\scheduler.pid"
$LogFile = Join-Path $ScheduleRoot "logs\scheduler-daemon.log"
$DaemonScript = Join-Path $ScheduleRoot "scheduler-daemon.ps1"

New-Item -ItemType Directory -Force -Path (Join-Path $ScheduleRoot "logs") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $ScheduleRoot "state") | Out-Null

if (Test-Path $PidFile) {
    $existingPid = Get-Content $PidFile -ErrorAction SilentlyContinue
    if ($existingPid -and (Get-Process -Id $existingPid -ErrorAction SilentlyContinue)) {
        Write-Host "Scheduler already running (pid=$existingPid). Stop with .\stop-scheduler.ps1"
        exit 1
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

function Escape-SingleQuotedPowerShell {
    param([string]$Value)
    return $Value.Replace("'", "''")
}

Write-Host "Starting 51job scheduler daemon ..."
Write-Host "Log: $LogFile"
Write-Host ""
if ($Apply) {
    Write-Host "Startup: daemon will first trigger a REAL 51job apply run, then enter the daily timer loop."
} else {
    Write-Host "Startup: daemon will first run in DRY-RUN mode, then enter the daily timer loop."
    Write-Host "Use .\start-scheduler.ps1 -Apply to enable real applications."
}
Write-Host "Progress: $LogFile"
Write-Host ""

$escapedScheduleRoot = Escape-SingleQuotedPowerShell $ScheduleRoot
$escapedLogFile = Escape-SingleQuotedPowerShell $LogFile
$escapedDaemonScript = Escape-SingleQuotedPowerShell $DaemonScript
$daemonCommand = "Set-Location '$escapedScheduleRoot'; & powershell -NoProfile -ExecutionPolicy Bypass -File '$escapedDaemonScript'"
if ($PollInterval -gt 0) {
    $daemonCommand += " -PollIntervalSeconds $PollInterval"
}
if ($Apply) {
    $daemonCommand += " -Apply"
}
$daemonCommand += " *>> '$escapedLogFile'"

$process = Start-Process -FilePath "powershell" `
    -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $daemonCommand) `
    -WorkingDirectory $ScheduleRoot `
    -WindowStyle Hidden `
    -PassThru

Start-Sleep -Seconds 2

if (Test-Path $PidFile) {
    $schedulerPid = Get-Content $PidFile
    Write-Host "Scheduler started pid=$schedulerPid"
    Write-Host ""
    Write-Host "To stop scheduler:"
    Write-Host "  cd $ScheduleRoot"
    Write-Host "  .\stop-scheduler.ps1"
    exit 0
}

if (-not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
    Write-Host "Scheduler failed to start. See $LogFile"
    exit 1
}

Write-Host "Scheduler starting (wrapper pid=$($process.Id)). See $LogFile"
Write-Host ""
Write-Host "To stop scheduler:"
Write-Host "  cd $ScheduleRoot"
Write-Host "  .\stop-scheduler.ps1"
