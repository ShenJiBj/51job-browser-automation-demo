param(
    [int]$PollIntervalSeconds = 60,
    [switch]$NoStartupRun,
    [switch]$ShowOnly,
    [switch]$Apply
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ScheduleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScheduleRoot
$StateDir = Join-Path $ScheduleRoot "state"
$LogDir = Join-Path $ScheduleRoot "logs"
$PidFile = Join-Path $StateDir "scheduler.pid"
$StateFile = Join-Path $StateDir "schedule_state.json"
$LockFile = Join-Path $StateDir "scheduler.lock"
$EventLogFile = Join-Path $LogDir "apply-events.log"
$ApplyScript = Join-Path $ProjectRoot "51job_full_apply.ps1"
$ScheduleTimes = @("08:00", "11:00", "15:00")
$PollIntervalSeconds = [Math]::Max(10, $PollIntervalSeconds)
$script:StopRequested = $false

New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-SchedulerLog {
    param([string]$Message)
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
    Write-Host $line
}

function Write-EventLog {
    param([string]$Message)
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
    Add-Content -Path $EventLogFile -Value $line -Encoding UTF8
}

function Read-State {
    if (-not (Test-Path $StateFile)) {
        return [ordered]@{}
    }
    try {
        $json = Get-Content -Path $StateFile -Raw -Encoding UTF8
        if (-not $json.Trim()) {
            return [ordered]@{}
        }
        return ConvertFrom-Json -InputObject $json
    } catch {
        Write-SchedulerLog "state read failed, using empty state: $($_.Exception.Message)"
        return [ordered]@{}
    }
}

function Write-State {
    param([object]$State)
    $State | ConvertTo-Json -Depth 8 | Set-Content -Path $StateFile -Encoding UTF8
}

function Get-ScheduledSlotsAround {
    param([datetime]$Now)
    $dates = @($Now.Date.AddDays(-1), $Now.Date, $Now.Date.AddDays(1))
    $slots = foreach ($date in $dates) {
        foreach ($timeText in $ScheduleTimes) {
            $parts = $timeText.Split(":")
            $date.AddHours([int]$parts[0]).AddMinutes([int]$parts[1])
        }
    }
    return @($slots | Sort-Object)
}

function Get-LatestSlotAtOrBefore {
    param([datetime]$Now)
    $slots = Get-ScheduledSlotsAround -Now $Now
    return @($slots | Where-Object { $_ -le $Now } | Select-Object -Last 1)[0]
}

function Get-NextSlotAfter {
    param([datetime]$Base)
    $slots = Get-ScheduledSlotsAround -Now $Base
    $next = @($slots | Where-Object { $_ -gt $Base } | Select-Object -First 1)[0]
    if ($next) {
        return $next
    }
    return (Get-ScheduledSlotsAround -Now $Base.AddDays(1))[0]
}

function Get-DueSlot {
    param(
        [object]$State,
        [datetime]$Now
    )
    if (-not $State.LastScheduledSlot) {
        return Get-LatestSlotAtOrBefore -Now $Now
    }
    $last = [datetime]::Parse([string]$State.LastScheduledSlot)
    $next = Get-NextSlotAfter -Base $last
    if ($next -le $Now) {
        return $next
    }
    return $null
}

function Save-SlotState {
    param(
        [datetime]$Slot,
        [datetime]$StartedAt,
        [int]$ExitCode,
        [string]$Reason
    )
    $state = [ordered]@{
        LastScheduledSlot = $Slot.ToString("s")
        LastStartedAt = $StartedAt.ToString("s")
        LastFinishedAt = (Get-Date).ToString("s")
        LastExitCode = $ExitCode
        LastReason = $Reason
        Times = $ScheduleTimes
    }
    Write-State -State $state
}

function Invoke-51jobApply {
    param(
        [string]$Reason,
        [datetime]$Slot
    )
    if (Test-Path $LockFile) {
        Write-SchedulerLog "skip $Reason, another 51job apply run is in progress"
        return 0
    }

    Set-Content -Path $LockFile -Value $PID -Encoding UTF8
    $startedAt = Get-Date
    $logFile = Join-Path $LogDir ("{0}-51job-silent-detail-apply.log" -f $startedAt.ToString("yyyyMMdd-HHmmss"))
    $exitCode = 0

    try {
        Write-SchedulerLog "trigger 51job-silent-detail-apply reason=$Reason slot=$($Slot.ToString('s')) log=$logFile"
        Write-EventLog "trigger reason=$Reason slot=$($Slot.ToString('s')) log=$logFile"
        $jobTotal = 0
        $jobSuccess = 0
        $jobFailed = 0
        $exitCode = $null
        $runStamp = $startedAt.ToString("yyyyMMdd-HHmmss")
        $stdoutFile = Join-Path $LogDir ("{0}-51job-child.stdout.tmp" -f $runStamp)
        $stderrFile = Join-Path $LogDir ("{0}-51job-child.stderr.tmp" -f $runStamp)
        $stdoutSeen = 0
        $stderrSeen = 0
        $deadline = (Get-Date).AddMinutes(90)

        function Process-ApplyOutputLine {
            param([string]$Line)

            Add-Content -Path $logFile -Value $Line -Encoding UTF8
            if ($Line -match '^\[(job-start|job-result|round-summary)\]') {
                Write-EventLog $Line
                Write-Host $Line
            } elseif ($Line -match '^(===|Step \d+/\d+:|ProjectRoot:|Profile:|Port:|Node:|ERROR running)') {
                Write-Host $Line
            }
            if ($Line -match '^\[job-result\]') {
                $script:CurrentRunJobTotal += 1
                if ($Line -match '\sok=true(?:\s|$)') {
                    $script:CurrentRunJobSuccess += 1
                } else {
                    $script:CurrentRunJobFailed += 1
                }
            }
        }

        function Receive-ChildOutputFile {
            param(
                [string]$Path,
                [ref]$Seen,
                [switch]$AsError
            )
            if (-not (Test-Path $Path)) {
                return
            }
            $lines = @(Get-Content -Path $Path -ErrorAction SilentlyContinue)
            for ($i = $Seen.Value; $i -lt $lines.Count; $i += 1) {
                $line = [string]$lines[$i]
                if ($AsError) {
                    $line = "ERROR running 51job-silent-detail-apply: $line"
                }
                Process-ApplyOutputLine -Line $line
            }
            $Seen.Value = $lines.Count
        }

        $script:CurrentRunJobTotal = 0
        $script:CurrentRunJobSuccess = 0
        $script:CurrentRunJobFailed = 0
        $process = $null
        try {
            $process = Start-Process -FilePath "powershell" `
                -ArgumentList $(if ($Apply) { @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $ApplyScript, "-Apply") } else { @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $ApplyScript) }) `
                -WorkingDirectory $ProjectRoot `
                -RedirectStandardOutput $stdoutFile `
                -RedirectStandardError $stderrFile `
                -WindowStyle Hidden `
                -PassThru

            while (-not $process.HasExited) {
                Receive-ChildOutputFile -Path $stdoutFile -Seen ([ref]$stdoutSeen)
                Receive-ChildOutputFile -Path $stderrFile -Seen ([ref]$stderrSeen) -AsError
                if ((Get-Date) -gt $deadline) {
                    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
                    throw "51job-silent-detail-apply timed out after 90 minutes"
                }
                Start-Sleep -Seconds 1
            }
            Receive-ChildOutputFile -Path $stdoutFile -Seen ([ref]$stdoutSeen)
            Receive-ChildOutputFile -Path $stderrFile -Seen ([ref]$stderrSeen) -AsError
            $exitCode = $process.ExitCode
            $jobTotal = $script:CurrentRunJobTotal
            $jobSuccess = $script:CurrentRunJobSuccess
            $jobFailed = $script:CurrentRunJobFailed
            Write-EventLog "apply-summary total=$jobTotal success=$jobSuccess failed=$jobFailed exit=$exitCode"
        } finally {
            if ($process -and -not $process.HasExited) {
                Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
            }
            Remove-Item $stdoutFile, $stderrFile -Force -ErrorAction SilentlyContinue
            Remove-Item variable:script:CurrentRunJobTotal -ErrorAction SilentlyContinue
            Remove-Item variable:script:CurrentRunJobSuccess -ErrorAction SilentlyContinue
            Remove-Item variable:script:CurrentRunJobFailed -ErrorAction SilentlyContinue
        }
    } catch {
        $exitCode = 1
        $message = "ERROR running 51job-silent-detail-apply: $($_.Exception.Message)"
        Write-SchedulerLog $message
        Add-Content -Path $logFile -Value $message -Encoding UTF8
        Write-EventLog "error reason=$Reason slot=$($Slot.ToString('s')) message=""$($_.Exception.Message)"""
    } finally {
        Save-SlotState -Slot $Slot -StartedAt $startedAt -ExitCode $exitCode -Reason $Reason
        Write-SchedulerLog "51job-silent-detail-apply finished exit=$exitCode"
        Write-EventLog "finish reason=$Reason slot=$($Slot.ToString('s')) exit=$exitCode"
        Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
    }
    return $exitCode
}

function Show-Schedule {
    $state = Read-State
    $now = Get-Date
    $base = if ($state.LastScheduledSlot) { [datetime]::Parse([string]$state.LastScheduledSlot) } else { $now }
    $next = Get-NextSlotAfter -Base $base

    Write-Host ""
    Write-Host "============================================================"
    Write-Host " 51job PowerShell Scheduler"
    Write-Host "============================================================"
    Write-Host " Startup run : trigger once when daemon starts"
    Write-Host " Times       : $($ScheduleTimes -join ', ')"
    Write-Host " Poll        : ${PollIntervalSeconds}s"
    Write-Host " Command     : 51job_full_apply.ps1"
    Write-Host " Last slot   : $(if ($state.LastScheduledSlot) { $state.LastScheduledSlot } else { '-' })"
    Write-Host " Last start  : $(if ($state.LastStartedAt) { $state.LastStartedAt } else { '-' })"
    Write-Host " Last exit   : $(if ($null -ne $state.LastExitCode) { $state.LastExitCode } else { '-' })"
    Write-Host " Next run    : $($next.ToString('yyyy-MM-dd HH:mm:ss'))"
    Write-Host "============================================================"
    Write-Host ""
}

if ($ShowOnly) {
    Show-Schedule
    exit 0
}

try {
    Set-Content -Path $PidFile -Value $PID -Encoding UTF8
    Write-SchedulerLog "daemon started pid=$PID"
    Show-Schedule

    if (-not $NoStartupRun) {
        $now = Get-Date
        $startupSlot = Get-LatestSlotAtOrBefore -Now $now
        if (-not $startupSlot) {
            $startupSlot = $now
        }
        [void](Invoke-51jobApply -Reason "startup" -Slot $startupSlot)
    }

    while (-not $script:StopRequested) {
        $now = Get-Date
        $state = Read-State
        $dueSlot = Get-DueSlot -State $state -Now $now
        if ($dueSlot) {
            [void](Invoke-51jobApply -Reason "scheduled" -Slot $dueSlot)
        } else {
            $base = if ($state.LastScheduledSlot) { [datetime]::Parse([string]$state.LastScheduledSlot) } else { $now }
            $next = Get-NextSlotAfter -Base $base
            Write-SchedulerLog "no due tasks next=$($next.ToString('s'))"
        }
        Start-Sleep -Seconds $PollIntervalSeconds
    }
} finally {
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
    Write-SchedulerLog "daemon stopped"
}

