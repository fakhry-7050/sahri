# What is real and what has limits

[← Back to the README](../README.md)

Everything Sahri shows comes from the machine it runs on. These are the honest limits behind the numbers.

- All numbers come from the machine it runs on (`psutil`, Windows APIs, `nvidia-smi`, PowerShell CIM queries).
- Live GPU load, temperature, power and VRAM come from NVIDIA telemetry (`nvidia-smi`). Other graphics adapters show their name and reported VRAM only; VRAM reported for integrated graphics is often the shared-memory figure Windows gives, not dedicated memory.
- CPU temperature is not shown: Windows does not expose it without a kernel driver.
- Process CPU share is the change in each process's kernel and user time between two snapshots, normalized so one full core is 100 percent. Numbers above 100 percent mean several cores are busy.
- Drive, folder and duplicate scans run in the background, report progress and can be cancelled.
- The junk chamber is a visualisation of the real scan numbers, drawn locally as a projected 3D scene on a 2D canvas (no 3D library, no WebGL needed, no network requests). The recovery log only records runs that actually freed something; a fresh install starts empty.
- The dry run is a lock test only: it checks which files could be removed or are in use and deletes nothing. Auto-scan watch lives in the open page, so closing the app stops it. Sound is synthesised in the browser and can be muted.
- After cleaning graphics shader caches or developer package caches, games and tools rebuild them on the next launch and package managers re-download what they need, so the first run is slower. These two categories take a few free gigabytes on a typical gaming or development PC.
- The health score is Sahri's own estimate (free space, recoverable junk, admin-only categories and scan age), not a Windows figure. The snapshot diff compares the current scan with the previous one saved in the same browser profile; a fresh profile has nothing to compare with and shows no deltas.
- The beyond-whitelist scan is time-budgeted (five seconds). Big folders such as the component store are measured quickly and can be reported as `at least X` with `complete: false`; the panel says so when that happens. Nothing there is ever deleted by Sahri.
- Exclusions live in `%LOCALAPPDATA%\Sahri\exclusions.json` on this PC and apply to scan, inspect, dry run and clean. The age guard and the free-space target live in the browser's local storage like the name guard.
- The Windows toolbox buttons open real Windows utilities (Disk Cleanup, Settings pages, Task Manager and so on). Sahri does not drive them; you decide what to do in each window.
- Report exports are written by the browser's normal download mechanism. Nothing is uploaded anywhere.
- The Agent is rule-based and local (no language model, no API key, no outbound request). Its checkup score is Sahri's own weighted estimate from live data; apps are detected by name, Windows Update is reported as readiness rather than a queue, and battery wear percent is not available. Access level lives in server memory only and resets to Ask me on restart; the journal keeps the last 50 plan decisions on this PC. See [AGENT.md](AGENT.md) for the Agent's own limits.
