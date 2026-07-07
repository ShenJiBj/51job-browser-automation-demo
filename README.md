# 51job Browser Automation Demo

This project demonstrates browser automation with Chrome DevTools Protocol (CDP) for opening a filtered 51job search page and preparing a detail-page application workflow.

## Safety Defaults

The public version defaults to dry-run mode. It does not submit applications unless you explicitly pass `-Apply`.

Do not use this project to violate any website terms of service, bypass access controls, spam employers, or automate activity against accounts you do not own.

## Requirements

- Windows 10/11.
- Google Chrome.
- PowerShell 5+.
- Node.js 22+ on `PATH`.
- A 51job account, if you choose to run real applications.

If Node.js is not on `PATH`, the scripts also try Cursor's bundled Node at:

```text
C:\tools\cursor\resources\app\resources\helpers\node.exe
```

No npm install is required. The scripts use only built-in Node.js APIs and Chrome DevTools Protocol.

## Browser Profile

The scripts use a project-local Chrome profile:

```text
chrome-profile/
```

This folder stores login/session data and is intentionally ignored by git. If you run real applications, open the project Chrome profile first and log in manually when needed.

## PowerShell Execution

Commands in this README use:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ...
```

This bypass applies only to the current command invocation.

## Dry Run

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\51job_full_apply.ps1
```

## Real Apply

Real application submission is opt-in:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\51job_full_apply.ps1 -Apply
```

## Scheduler

See `Schedule_Run\README.md`.

The scheduler also defaults to dry-run. Use `-Apply` only if you understand the behavior and accept the risk.
