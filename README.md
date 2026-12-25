# Sahri

A Windows PC monitor and cleaner that runs entirely on your own machine. A small local Python server reads real system data and serves a single-page interface to an Edge or Chrome app window.

## Run it

**Download the app (no Python needed).** Get `Sahri.exe` from the [Releases page](https://github.com/fakhry-7050/sahri/releases/latest), put it in any folder and double-click it. Sahri starts its local server and opens its own window; quit from the Quit Sahri button inside the app. It needs Windows 10 or 11, 64-bit. The exe is not code-signed, so the first launch may show Microsoft Defender SmartScreen ("Windows protected your PC"): click More info, then Run anyway.

**Or run from source.** Double-click `Sahri.bat`. The first run installs the only dependency (`psutil`) for your Windows user, then starts the server and opens the Sahri window.

Manual start:

```
py -m pip install psutil
py app\server.py
```

Options: `--port 5781` (picks the next free port if taken), `--no-browser` (server only), `SAHRI_PORT` environment variable, `SAHRI_DEBUG=1` for request logging.

Tested with Python 3.14 on Windows 11. Needs Python 3.10 or newer. Nothing is sent to the internet and nothing is installed system-wide.

## What is inside

| Page | What it shows or does |
| --- | --- |
| Overview | Live CPU, GPU, memory and network sampled every second, a three-minute vitals chart, load per thread, busiest processes, drives, battery. |
| Processes | Every running process with CPU share, memory and thread count. Sort, filter, end a task. Core Windows processes are protected. |
| Agent | Chat with a local, rule-based assistant about this PC: what is missing, extra, slow or cleanable, a scored checkup, and plans you approve before anything runs. |
| Cleaner | Scores drive health, scans a fixed list of known junk locations (15 categories), draws them as a turnable 3D junk stack, lets you inspect what is inside each category, leave folders alone, set an age guard and a free-space target, and removes only what you tick and arm. |
| Storage | Folder map (treemap) of any drive or folder with the largest folders, file types and files. |
| Large files and duplicates | Finds heavy files or byte-identical copies in a folder and sends the ones you tick to the Recycle Bin. |
| Startup | Lists registry Run entries and Startup-folder shortcuts, and switches them on or off without uninstalling anything. |
| System info | CPU, memory modules, graphics adapters, disks, volumes, motherboard, BIOS, Windows build, network adapters. |

## The cleaner (workshop edition, v1.2.0)

- **Junk chamber.** A 3D scene drawn on a plain canvas, one shape per category, sized by what it holds. Three views: Stack (tiered discs), Blocks (isometric columns) and Ring (orbiting slabs). Switch with the buttons or keys `1` `2` `3`. Drag to turn it with inertia, hover a shape to read its size and risk, click it to tick or untick that category, press `E` to explode the scene apart. With `prefers-reduced-motion` the automatic motion stops.
- **Odometer and status LEDs.** The recoverable total rolls like a mechanical counter (it shows everything recoverable across all scanned categories, not only the ticked ones). Four lamps show scan, arm, guard and auto-scan state, plus a scan stamp bar with scan number, duration and admin warning.
- **Arm switch with timeout.** Cleaning stays locked until you flip the arm switch. It unlocks the big Clean button for 8 seconds with a visible countdown bar, then locks itself and says so. The confirmation dialog repeats the space and the name guard before anything is deleted.
- **Manifest.** The category list is now a numbered manifest: risk tags (Usually safe, Rebuilds, Slows next launch once) with an expandable explanation, "Shielded n" chips for name-guard hits, filters (All, Safe, Rebuilds, Slows or permanent, Selected), a sort cycle (size, name, risk), a Top 3 preset, and a selected-items strip where each chip can be removed. Keyboard: arrow keys move between rows, `Enter` ticks, `I` inspects.
- **Command palette and shortcuts.** `Ctrl+K` or `/` opens a fuzzy command palette (jump to a category, run presets, switch view, toggle sound/contrast, open tools). `?` shows the full keyboard shortcut sheet.
- **Inspect.** Every category opens a drill-down with three tabs: Breakdown (size by file type, largest folders and files, oldest item), By age (a histogram of file ages), and Newest files (a sample list). Copy the report as text or open the folder in Explorer.
- **Dry run (simulate).** Tests locks on the ticked categories without deleting anything: shows what would be removed, what is in use, what the name guard would shield, what Windows would deny, with a progress bar and a cancel button. The result states plainly that nothing was deleted.
- **Auto-scan watch.** Optional rescan every 5, 15, 30 or 60 minutes with a countdown and its own lamp. It only runs while the cleaner page is open in the browser; it never cleans by itself.
- **Name guard.** Comma-separated names (for example `opencode, projects`). Any folder or file whose name contains one of them is skipped during cleaning and counted as guarded. After editing, a Recount button rescans to refresh the Shielded chips. The list is kept in the browser's local storage.
- **Projection strip.** Shows the system drive now and after cleaning as a segmented gauge with a plain sentence about what the space buys (phone photos, songs).
- **Recovery log.** Every clean that frees something is saved to `%LOCALAPPDATA%\Sahri\history.json` (last 60 runs). Four plaques show freed so far, runs, best run and last clean; a bar chart shows recent runs, and the full list can be expanded. Clearing the log asks for confirmation first.
- **Console.** Activity log with relative timestamps, and four quick tools: flush the DNS cache, restart Explorer, open the temp folder, open the Recycle Bin. None of them deletes files. Some tools can need Sahri started as administrator; the toast says so when that happens.
- **Sound, contrast, standby.** Synthesised click and tick sounds (no audio files) with a mute toggle. A workshop contrast mode raises contrast for bright rooms. After 30 seconds idle the page drops into a dim standby state until you touch it again.
- **Categories.** User temp files, browser caches, thumbnail and icon cache, graphics shader caches (NVIDIA, AMD, Intel, DirectX), developer package caches (pip, npm, Yarn, NuGet, Go), Windows Update cache, crash dumps, error reports, recent items, Recycle Bin, prefetch. Rows marked "Needs administrator" are skipped when Sahri runs as a standard user.

## The cleaner in v1.3.0: borrowed ideas and new controls

Before this version we looked at what the best-known PC cleaners do well (BleachBit, Wise Disk Cleaner, CCleaner, Microsoft PC Manager, Glary Utilities, PrivaZer) and took only the ideas that fit Sahri's whitelist-only, arm-before-clean approach. Nothing was copied; every feature was written from scratch for this app.

| Idea seen in top cleaners | How Sahri does it |
| --- | --- |
| Drive health score dial (PC Manager, CCleaner) | **Health dial** in the hero: a 0-100 score from free space, recoverable junk, administrator-only categories that could not be checked and how fresh the scan is. Four grades: Healthy (85+), Fine (65+), Needs a sweep (45+), Critical (below 45), with a one-line verdict and the exact reasons under the dial. It is a local estimate, not a Windows API number. |
| One-click smart clean (PC Manager, Wise) | **Smart sweep** button (or `H`): ticks only the safest non-empty categories. Never picks the Recycle Bin, admin-only rows, Prefetch or rebuild-heavy caches. It never arms or cleans; you still review and arm yourself. The pick is written to the activity log. |
| Ignore / keep list (CCleaner, BleachBit, PrivaZer) | **Exclusions inside the whitelist**: in the whitelist sheet every listed folder has an Allowed / Left alone switch. A folder set to Left alone is skipped by scan, inspect, dry run and clean, is labelled in the category row and survives a restart in `%LOCALAPPDATA%\Sahri\exclusions.json`. Turning the last one back deletes the file. |
| Age / safety guard (PrivaZer, CCleaner) | **Age guard** chips 0 / 1 / 7 / 30 days (or `G` to cycle): only files older than the chosen age are counted, inspected, dry-run and cleaned. The choice is kept in the browser's local storage and repeated in the scan stamp, ticker and hints. |
| Free-space target (Wise, Glary) | **Free-space target** slider: choose how much free space you want, see how much more is needed and what it buys, and press **Reach target** to tick the safest categories until the target is covered. It never arms. Stored in local storage. |
| Heavy junk outside the whitelist (BleachBit, Wise) | **Beyond the whitelist** panel: a read-only estimate of nine well-known heavy items Sahri never touches (Windows.old, hibernation file, paging and swap files, Windows Installer cache, upgrade leftovers, component store and more), each with a note and, where one exists, a "Handled by" button that opens the right Windows tool. No delete button. |
| Built-in Windows tools (Glary, CCleaner) | **Windows toolbox**: eight buttons that open real Windows utilities as separate windows (Disk Cleanup, Storage settings, Defragment and optimise drives, Installed apps, Startup apps, Windows Update, Task Manager, Power and sleep settings). The server only launches a fixed allow-list of ids; unknown ids are refused with HTTP 400. Sahri itself changes nothing there. |
| Scan history diff (CCleaner) | **Snapshot diff**: the previous scan is remembered in local storage; category rows show `+X since last scan` or `-X since last scan`, and the stamp, ticker and meta line show the total change. |
| Export a report (CCleaner, BleachBit) | **Export report** as JSON (version, drive, health score and reasons, age guard, exclusions, 15 categories, delta since previous scan, recovery history) or CSV (UTF-8 with BOM so Excel opens it cleanly; title line, 15 category rows, then the history block). Files are named `sahri-report-YYYY-MM-DD-HHMMSS.json` / `.csv`. |

Also new in v1.3.0:

- **Four more categories**, all administrator-only and therefore read-only for a standard user: Windows temp files, Windows log files, Live kernel reports and Font cache. The manifest now has 15 categories.
- **New shortcuts**: `H` smart sweep, `G` cycle the age guard, `L` jump to the beyond-whitelist panel, `X` export the report as JSON. They are listed in the command palette and the `?` shortcut sheet (now 19 rows).
- **Ticker fix**: the status ticker now refreshes the moment a scan finishes instead of waiting for the next one-second tick.

## Sahri Agent (v1.4.0, understanding layer v1.4.1)

The Agent page is a chat with a local assistant that reads this PC and tells you what is missing, broken, extra, slow or cleanable, and how to organise it. **It is rule-based, not a cloud AI**: there is no language model, no API key and no network request. Your text is matched against built-in patterns and a wider vocabulary (English, French, Derja in arabizi and Arabic script, typos included) and answered from live data on this machine. It replies in English. Nothing leaves the PC.

- **Understanding (v1.4.1).** A second layer sits behind the exact phrases, so a question does not need the "official" wording. Text is folded first: accents and Arabic diacritics are dropped, hamza/taa marbuta/alef maqsura variants are unified, and arabizi digits become letters (`3andi` becomes `aandi`, `7alek` becomes `halek`). Each topic then has a vocabulary of keywords and phrases in four languages; a keyword counts when it matches as a word, a short prefix (`slow` / `slower` / `slowwww`), an Arabic substring, or a near miss caught by a typo ratio (`slwo pc`, `cleen`, `batery`, `intrenet`). A confident match answers normally; a near miss answers the topic with the note "I'm not sure I read that exactly, but here is what I have on ...". So "chbik ya pc", "el pc waj3a", "kifech nzid espace libre", "nadhaf el temp w el cache", "الجهاز بطيء برشة", "نظف كل شي", "قداش مساحة القرص", "comment vas tu" or "ou est le probleme" all land on the right answer.
- **App questions.** "3andi winrar?", "andek 7zip", "do i have python", "هل عندي ستيم", "is chrome installed", "check vlc" and "تحقق من كروم" are answered from the real installed-software list: either "Yes. It's on this PC: ..." with version, publisher, size and install scope, or an honest "nothing there matches an app name in ..." with the closest names. Arabic-script names and common nicknames are mapped (`كروم`, `وورد`, `اوفيس`, `وينرار`, `7zip`, `vs code`, `adobe` ...). "nheb nnajjem X" / "how to install X" says it is already installed and nothing needs installing, or that it is not, and that Sahri cannot install it (points to `winget install` or the official source). "kifech n7i X" / "how do i uninstall X" explains that uninstalling is not in Sahri's toolbox and points to Settings > Apps > Installed apps, naming the app if it is installed. Topic questions that merely start with "do I have" ("do I have enough disk space", "do I have a problem", "is my wifi ok") still go to the topic, not the app lookup.
- **Small talk and honesty.** Greetings, thanks, "how are you" (with live CPU, memory, disk and battery numbers), the PC clock's time and date, and goodbyes are answered directly. Requests outside the PC's lane (write a poem, translate, tell a joke, general knowledge) get a plain "that one is outside my lane" that says it is a local rule-based assistant, not a cloud AI. Shutdown, restart, sleep and lock requests are refused. When nothing matches at all, the reply says so plainly, states again that it is local and rule-based, and lists what it can do with example phrases instead of the old dead-end.

- **What it reads.** Drive space, memory, CPU load, top processes, uptime, battery and power plan, startup items, installed software and a name-based list of essentials (browser, PDF reader, media player, office suite, archiver, password manager, backup and screenshot tools), Windows Security status and update readiness, the cleaner's whitelist scan, and whether Sahri runs as administrator.
- **What it says.** Missing essentials, software installed and when, "extra" items (bloat or background apps it recognises, junk, old downloads and installers), startup apps that can be switched off, why the PC is slow, CPU, memory, battery, network, storage and system answers, security and update status, and a short suggestion list. Replies often include a small readout grid of the real numbers behind them.
- **Full checkup.** "Run a checkup" (or the button under Last checkup) scores six areas: storage, speed, startup, security, software and cleanup. You get a 0-100 ring, a grade, a one-line verdict, six area bars, up to ten findings with a "Fix this" chip where one applies, and an honest note that the score is Sahri's own estimate from live Windows data. The checkup only reads.
- **Access levels**, chosen in the side console or by asking ("switch to trusted", "observe only", "ask me"): **Observe** looks, measures and suggests, and refuses every change; **Ask me** (the default) turns each change into a plan that waits for you; **Trusted** runs safe actions straight away (whitelist cleaning in Smart mode, DNS flush, opening a known Windows folder or allow-listed Windows tool) while deep cleans and startup changes still ask first. Access lives in server memory and resets to Ask me when Sahri restarts.
- **Plans and consent.** One pending plan at a time. Each plan card lists the risk, the steps and an expiry countdown (10 minutes). Nothing runs until you press **Approve** or type **ey**; **No thanks** or **le** declines. A plan works once, a newer plan replaces an older one, and switching to Observe cancels a pending plan. Typing ey or le updates the plan card in place.
- **Real actions, same guards.** Cleaning plans go through the existing cleaner whitelist, name guard and age guard; the Recycle Bin is never in an Agent plan. Startup toggles use the same `StartupApproved` mechanism as the Startup page. Tool and folder plans open the same allow-listed Windows tools and Sahri folders as the Cleaner page. Anything Windows refuses (for example DNS flush without administrator rights) is reported on the card as "Windows refused it" with the reason.
- **Journal.** Plans you approved, declined or that Trusted mode ran are listed newest first (last 50, saved in `%LOCALAPPDATA%\Sahri\agent_journal.json`), with a Clear button.
- **Handoff.** When the Agent suggests cleaning, its chip jumps to the Cleaner with the matching selection prepared (Smart sweep ticks the safest categories) but never arms or cleans. You still review and arm yourself.

Honest limits of the Agent:

- It is not ChatGPT or any cloud model. Since v1.4.1 it understands most short questions in English, French, Derja (arabizi) and Arabic script, including common typos, but it is still pattern matching: unusual wording, long stories or a question about a topic outside the PC can fall back to a general reply that says so and lists what it can do. Short, direct questions work best, and some answers arrive with the "I'm not sure I read that exactly" note when the match was close rather than exact.
- It cannot install or uninstall software; it tells you what is missing and suggests the official source.
- The essentials list is matched by app name against the installed-software list, so a tool installed in an unusual way can be reported as missing.
- Windows Update answers show update readiness (hotfixes, pending restart); the full update queue is not exposed to Sahri.
- Battery wear percent and Defender's full history are not available; it reports what Windows exposes (charge, plugged in, real-time protection, firewall per profile).
- Security findings are read from Windows only. A standard user cannot flip the firewall from Sahri; the Agent says so and points to Windows Security.
- Installing and running other software is not something the Agent does; every change stays inside the existing Sahri guard rails.

## How it stays safe

- The cleaner only touches a fixed, visible whitelist of junk locations. Folders you mark Left alone, files in use and anything matching the name guard are skipped. Deleted junk does not go to the Recycle Bin, so check the ticked categories before cleaning.
- Nothing in v1.3.0 weakens that: smart sweep and Reach target only tick checkboxes, the beyond-whitelist panel is read-only, the health dial only reads, and the Windows toolbox buttons only ask Windows to open its own built-in tool in its own window.
- The Agent adds a consent layer, not a second cleaner: every change is a plan that expires in 10 minutes, works once, and needs Approve or `ey`; Observe refuses changes; switching to Observe cancels a pending plan; deep cleans and startup changes always ask even in Trusted mode; cleaning still runs through the same whitelist, name guard and age guard, and the Recycle Bin is never in an Agent plan.
- The Agent stores nothing about your chats. Only the journal of approved, declined and auto-run plans is written, to `%LOCALAPPDATA%\Sahri\agent_journal.json`.
- Large files and duplicates are moved to the Recycle Bin with the Windows shell call, so they can be restored.
- Ending processes and toggling startup items are refused for core system processes.
- Startup switching uses the non-destructive `StartupApproved` registry values, the same mechanism Task Manager uses. Machine-wide items need Sahri started as administrator.
- The server listens on `127.0.0.1` only, rejects unknown Host headers, and serves no user files.

## What is real and what has limits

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
- The Agent is rule-based and local (no language model, no API key, no outbound request). Its checkup score is Sahri's own weighted estimate from live data; apps are detected by name, Windows Update is reported as readiness rather than a queue, and battery wear percent is not available. Access level lives in server memory only and resets to Ask me on restart; the journal keeps the last 50 plan decisions on this PC.

## Build the exe

Releases are built on Windows with Python 3.14 and PyInstaller 6.22:

```
py -m pip install psutil pyinstaller pillow
py tools\make_icon.py
py -m PyInstaller --noconfirm --clean Sahri.spec
```

`Sahri.spec` packages `sahri.py` (the launcher that starts the server and opens the window) with `app/web` as data and `app/` for imports, as one windowed `dist\Sahri.exe`. `assets\sahri.ico` is the app icon (drawn by `tools\make_icon.py`), `assets\version_info.txt` is the Windows version resource. Bump `APP_VERSION` in `app/server.py` and the version resource together when cutting a release. The output goes to `dist\`, which is not committed.

## Files

- `Sahri.bat` - launcher (needs Python)
- `sahri.py` - entry point of the packaged exe (also runnable from source: `py sahri.py`)
- `Sahri.spec`, `assets/`, `tools/make_icon.py` - PyInstaller build description, icon and Windows version resource
- `app/server.py` - local HTTP server and JSON API
- `app/core/` - monitor, cleaners (including the v1.3.0 age guard, exclusions and read-only beyond-whitelist scan), storage scans, startup, processes, Windows helpers, and `agent.py` (the v1.4.0 rule-based Agent: chat intents, checkup, plans, access levels, journal; v1.4.1 understanding layer: text folding, multilingual topic vocabulary, typo matching, app lookup, small talk, honest fallback)
- `app/web/` - interface: `index.html`, `css/app.css`, `css/cleaner.css`, `css/agent.css`, `js/` (vanilla ES modules, no libraries, no network assets); cleaner pieces are `js/pages/cleaner.js`, `js/clean-stack.js` (junk chamber) and `js/fx.js` (odometer, sounds, relative time); Agent page is `js/pages/agent.js`

## Design credit

The interface was built with the `unslop` skill by Damir Sokolovsky (@heydamir), CC BY 4.0, as the method for its direction: a night-shift control room in graphite with a single sodium-lamp amber, Bahnschrift and Cascadia Mono from the local Windows fonts.

## Author

Built by Fakhreddine Loussaif (Menzel Bourguiba, Bizerte, Tunisia). Every page of the app carries a footer with the same links: [Portfolio](https://fakhreddine-loussaif.vercel.app), [GitHub](https://github.com/fakhry-7050), and the social profiles Instagram / TikTok / Facebook.
