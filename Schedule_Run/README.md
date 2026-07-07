# 51job Schedule Run

Local timer for this project only. Public-copy scheduler defaults to dry-run mode.

It triggers `51job-silent-detail-apply` by running:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ..\51job_full_apply.ps1
```

## Start / Stop

```powershell
cd path\to\this\repo\Schedule_Run
.\start-scheduler.ps1
.\stop-scheduler.ps1
```

`start-scheduler.ps1` starts a background daemon. The daemon triggers once immediately on startup, then checks the daily timer loop. By default, startup and scheduled runs are dry-run only.

To enable real application submission, start with:

```powershell
.\start-scheduler.ps1 -Apply
```

## Timer

Configured in `scheduler-daemon.ps1`:

```powershell
$ScheduleTimes = @("08:00", "11:00", "15:00")
```

Default poll interval is 60 seconds.

## Manual Checks

```powershell
.\run-scheduled.ps1 -List
.\run-scheduled.ps1 -DryRun
.\run-scheduled.ps1 -TaskId 51job-silent-detail-apply-daily-slots -DryRun
```

`-DryRun` calls `51job_full_apply.ps1 -DryRun`, so it verifies the resolved Node path and prints the commands without closing Chrome, opening pages, or applying.

## Watch Logs

Watch every scheduler trigger, every job apply result, and each round summary:

```powershell
.\watch-logs.ps1
```

The event log includes live `[job-start]` and `[job-result]` lines while the apply round is running.

Watch the raw long-running daemon log:

```powershell
.\watch-logs.ps1 -Mode Daemon
```

Watch the latest raw single-run apply log:

```powershell
.\watch-logs.ps1 -Mode LatestRun
```

Logs and state stay under this directory:

- `logs\scheduler-daemon.log`
- `logs\apply-events.log`
- `logs\yyyyMMdd-HHmmss-51job-silent-detail-apply.log`
- `state\schedule_state.json`
- `state\scheduler.pid`
