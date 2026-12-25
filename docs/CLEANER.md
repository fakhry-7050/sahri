# The cleaner

[← Back to the README](../README.md)

Sahri's cleaner is **whitelist-only**: it scans a fixed, visible list of known junk locations and deletes only what you tick and arm. Nothing outside the whitelist is ever touched. This page collects the full detail; the [README](../README.md) has the short version.

## What it scans (15 categories)

- **Standard categories.** User temp files, browser caches, thumbnail and icon cache, graphics shader caches (NVIDIA, AMD, Intel, DirectX), developer package caches (pip, npm, Yarn, NuGet, Go), Windows Update cache, crash dumps, error reports, recent items, Recycle Bin, prefetch.
- **Administrator-only categories** (added in v1.3.0, read-only for a standard user): Windows temp files, Windows log files, Live kernel reports, Font cache.
- Rows marked "Needs administrator" are skipped when Sahri runs as a standard user.

## Workshop edition (v1.2.0)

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

## v1.3.0: borrowed ideas and new controls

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

## How the cleaner stays safe

- It only touches a fixed, visible whitelist of junk locations. Folders you mark Left alone, files in use and anything matching the name guard are skipped. Deleted junk does not go to the Recycle Bin, so check the ticked categories before cleaning.
- Smart sweep and Reach target only tick checkboxes; the beyond-whitelist panel is read-only; the health dial only reads; and the Windows toolbox buttons only ask Windows to open its own built-in tool in its own window.
- Large files and duplicates are moved to the Recycle Bin with the Windows shell call, so they can be restored.
- Ending processes and toggling startup items are refused for core system processes.
- Startup switching uses the non-destructive `StartupApproved` registry values, the same mechanism Task Manager uses. Machine-wide items need Sahri started as administrator.
