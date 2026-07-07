$ErrorActionPreference = "Stop"
$ScheduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScheduleRoot
$PidFile = Join-Path $ScheduleRoot "state\scheduler.pid"
$LockPath = Join-Path $ScheduleRoot "state\scheduler.lock"

if (Test-Path $PidFile) {
    $schedulerPid = Get-Content $PidFile -ErrorAction SilentlyContinue
    $proc = Get-Process -Id $schedulerPid -ErrorAction SilentlyContinue
    if ($proc) {
        Write-Host "Stopping scheduler pid=$schedulerPid ..."
        Stop-Process -Id $schedulerPid -Force
        Start-Sleep -Seconds 1
    } else {
        Write-Host "Stale pid file (pid=$schedulerPid not found)."
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
} else {
    Write-Host "Scheduler is not running (no pid file)."
}

if (Test-Path $LockPath) {
    Remove-Item $LockPath -Force
    Write-Host "Removed scheduler.lock"
}

$workflowPatterns = @(
    "51job_full_apply\.ps1",
    "51job_silent_open_filtered\.mjs",
    "51job_debug_apply\.mjs",
    "scheduler-daemon\.ps1"
)

$killed = @()
Get-CimInstance Win32_Process | ForEach-Object {
    $cmd = $_.CommandLine
    if (-not $cmd) { return }
    foreach ($pattern in $workflowPatterns) {
        if ($cmd -match $pattern -and $_.ProcessId -ne $PID) {
            Write-Host "Killing workflow pid=$($_.ProcessId) name=$($_.Name)"
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            $killed += $_.ProcessId
            break
        }
    }
}

Start-Sleep -Seconds 1

$remaining = @(Get-CimInstance Win32_Process | Where-Object {
    $_.Name -in @("powershell.exe", "node.exe") -and
    $_.CommandLine -match "51job_full_apply|51job_silent_open_filtered|51job_debug_apply|scheduler-daemon"
})

Write-Host ""
if ($killed.Count -gt 0) {
    Write-Host "Killed workflow PIDs: $(($killed | Sort-Object -Unique) -join ', ')"
} else {
    Write-Host "No running 51job workflow processes found."
}

if ($remaining.Count -gt 0) {
    Write-Host "Warning: remaining scheduler/workflow processes:"
    foreach ($proc in $remaining) {
        Write-Host "  pid=$($proc.ProcessId) $($proc.CommandLine)"
    }
    exit 1
}

$chromeCount = @(Get-Process chrome -ErrorAction SilentlyContinue).Count
Write-Host "Chrome left running: $chromeCount process(es)"
Write-Host "Scheduler stopped and workflow cleaned."
