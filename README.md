<p align="center">
  <img src="assets/readme/banner.svg" alt="Sahri — PC instrument panel: monitor, cleaner and local Agent, on your PC" width="100%">
</p>

<p align="center">
  <a href="https://github.com/fakhry-7050/sahri/releases/latest"><img src="https://img.shields.io/github/v/release/fakhry-7050/sahri?style=for-the-badge&label=RELEASE&labelColor=151617&color=ffb24a" alt="Latest release"></a>
  <a href="https://github.com/fakhry-7050/sahri/releases/latest"><img src="https://img.shields.io/badge/DOWNLOAD-Sahri.exe-ffb24a?style=for-the-badge&labelColor=151617" alt="Download Sahri.exe"></a>
  <img src="https://img.shields.io/badge/WINDOWS-10%20%2F%2011%2064--bit-2b2d30?style=for-the-badge&labelColor=151617" alt="Windows 10 or 11, 64-bit">
  <img src="https://img.shields.io/badge/PYTHON-3.10%2B%20from%20source-2b2d30?style=for-the-badge&labelColor=151617" alt="Python 3.10 or newer from source">
  <img src="https://img.shields.io/badge/100%25%20LOCAL-No%20cloud%2C%20no%20account-2b2d30?style=for-the-badge&labelColor=151617" alt="100% local, no cloud, no account">
</p>

<p align="center"><b>Monitor. Cleaner. Agent.</b> A Windows PC monitor, a whitelisted cleaner and an offline rule-based Agent — all running on your own machine.</p>

<p align="center">
  <img src="assets/readme/divider.svg" alt="" width="100%">
</p>

## What is Sahri

**Sahri** is a small local app for Windows that shows what your PC is really doing, cleans the junk it is allowed to touch, and answers questions about your machine — without sending a single byte anywhere.

A local Python server reads real system data (`psutil`, Windows APIs, `nvidia-smi`, CIM queries) and serves a single-page interface to an Edge or Chrome app window. The interface is vanilla ES modules: no framework, no build step, no network assets. The Agent is rule-based: no language model, no API key, no account.

> **The short version:** your PC, measured and cleaned locally — and nothing leaves it.

<table>
  <tr>
    <td>🖥️ <b>What it is</b></td>
    <td>A Windows PC monitor, a whitelisted cleaner and a local rule-based Agent in one app</td>
  </tr>
  <tr>
    <td>⬇️ <b>Download</b></td>
    <td><a href="https://github.com/fakhry-7050/sahri/releases/latest"><b>Sahri.exe</b></a> — one file, no Python needed (about 9 MB)</td>
  </tr>
  <tr>
    <td>🧱 <b>Built with</b></td>
    <td>Python 3 · psutil · vanilla JS ES modules · a local server on <code>127.0.0.1</code></td>
  </tr>
  <tr>
    <td>🔒 <b>Privacy</b></td>
    <td>No cloud, no account, no API key, no telemetry. Nothing leaves your PC.</td>
  </tr>
  <tr>
    <td>💻 <b>Runs on</b></td>
    <td>Windows 10 / 11, 64-bit · Python 3.10+ when running from source</td>
  </tr>
  <tr>
    <td>📦 <b>Version</b></td>
    <td>v1.4.1 · <a href="CHANGELOG.md">changelog</a> · <a href="https://github.com/fakhry-7050/sahri/releases">releases</a></td>
  </tr>
</table>

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top"><img src="assets/readme/overview.webp" alt="Overview page: live CPU, GPU, memory and network with a vitals chart"></td>
    <td width="50%" valign="top"><img src="assets/readme/cleaner.webp" alt="Cleaner page: junk chamber, health dial and the category manifest"></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="assets/readme/agent.webp" alt="Agent page: chat with the local rule-based assistant"></td>
    <td width="50%" valign="top"><img src="assets/readme/system.webp" alt="System info page: CPU, memory, graphics, disks and Windows build"></td>
  </tr>
</table>

<p align="center"><sub>Overview · Cleaner · Agent · System info — real screens from the app window.</sub></p>

<p align="center">
  <img src="assets/readme/divider.svg" alt="" width="100%">
</p>

## What is inside

| Page | What it shows or does |
| --- | --- |
| Overview | Live CPU, GPU, memory and network sampled every second, a three-minute vitals chart, load per thread, busiest processes, drives, battery. |
| Processes | Every running process with CPU share, memory and thread count. Sort, filter, end a task. Core Windows processes are protected. |
| Agent | Chat with a local, rule-based assistant about this PC: what is missing, extra, slow or cleanable, a scored checkup, and plans you approve before anything runs. [Full detail](docs/AGENT.md) |
| Cleaner | Scores drive health, scans a fixed list of known junk locations (15 categories), draws them as a turnable 3D junk stack, lets you inspect what is inside each category, leave folders alone, set an age guard and a free-space target, and removes only what you tick and arm. [Full detail](docs/CLEANER.md) |
| Storage | Folder map (treemap) of any drive or folder with the largest folders, file types and files. |
| Large files and duplicates | Finds heavy files or byte-identical copies in a folder and sends the ones you tick to the Recycle Bin. |
| Startup | Lists registry Run entries and Startup-folder shortcuts, and switches them on or off without uninstalling anything. |
| System info | CPU, memory modules, graphics adapters, disks, volumes, motherboard, BIOS, Windows build, network adapters. |

## The cleaner

The cleaner is **whitelist-only**: it scans a fixed, visible list of 15 known junk locations and deletes only what you tick and arm.

- **Junk chamber.** A 3D scene on a plain canvas, one shape per category, sized by what it holds. Three views (Stack, Blocks, Ring) switched with `1` `2` `3`; drag to turn it, hover to read its size and risk, click to tick it, `E` to explode it apart. Automatic motion stops with `prefers-reduced-motion`.
- **Arm before clean.** Cleaning stays locked until you flip the arm switch. It unlocks the Clean button for 8 seconds with a visible countdown, then locks itself. The confirmation dialog repeats the space and the name guard first.
- **You stay in control.** Smart sweep (`H`) and Reach target only tick the safest categories — they never arm or clean. Exclusions (Allowed / Left alone per folder), age guard (0 / 1 / 7 / 30 days, `G`) and a name guard all narrow what can be removed. Saved data: `%LOCALAPPDATA%\Sahri\exclusions.json` and the browser's local storage.
- **Look before you delete.** Inspect drill-down per category (breakdown, ages, newest files), a dry run that deletes nothing, a recovery log (`%LOCALAPPDATA%\Sahri\history.json`, last 60 runs), a snapshot diff against the previous scan, and JSON / CSV report export (`X`).
- **Honest about the rest.** A read-only *Beyond the whitelist* panel estimates nine heavy items Sahri never touches, and a Windows toolbox opens eight real Windows utilities in their own window via a fixed allow-list.
- **Workshop feel.** Command palette (`Ctrl+K` or `/`), `?` shortcut sheet, a drive health dial, synthesised sounds, contrast mode, standby after 30 s idle and a console with four quick tools.

Everything the cleaner does, the categories it scans and the ideas it borrowed (from the best-known PC cleaners, rewritten from scratch) are in **[docs/CLEANER.md](docs/CLEANER.md)**.

## Sahri Agent

The Agent page is a chat with a local assistant that reads this PC and tells you what is missing, broken, extra, slow or cleanable, and how to organise it. **It is rule-based, not a cloud AI**: no language model, no API key and no network request. It replies in English, and nothing leaves the PC.

- **Understands more than exact phrases.** A text-folding and vocabulary layer (v1.4.1) accepts English, French, Derja in arabizi and Arabic script, including common typos. "chbik ya pc", "el pc waj3a", "kifech nzid espace libre", "nadhaf el temp w el cache", "الجهاز بطيء برشة" or "comment vas tu" all land on the right answer. A close match answers with an honest "I'm not sure I read that exactly, but here is what I have on ..." note.
- **App questions.** "3andi winrar?", "do i have python", "هل عندي ستيم" are answered from the real installed-software list, with version, publisher and size. Install and uninstall requests get a plain answer and a pointer (winget, the official source, or Settings > Apps) — Sahri does not install or remove software.
- **Full checkup.** Scores six areas (storage, speed, startup, security, software, cleanup) with a 0-100 ring, findings and a "Fix this" chip where one applies. It only reads.
- **Access levels.** **Observe** refuses every change, **Ask me** (default) turns each change into a plan, **Trusted** runs safe actions straight away while deep cleans and startup changes still ask. Stored in server memory and reset on restart.
- **Plans and consent.** One pending plan, a 10-minute expiry, **Approve** / `ey` to run, **No thanks** / `le` to decline. A plan works once, and switching to Observe cancels it.
- **Real actions, same guards.** Cleaning plans go through the cleaner's whitelist, name guard and age guard; the Recycle Bin is never in an Agent plan; startup toggles use `StartupApproved`. A journal of the last 50 decisions lives in `%LOCALAPPDATA%\Sahri\agent_journal.json`.

What it reads, what it says and its honest limits are in **[docs/AGENT.md](docs/AGENT.md)**.

## How it stays safe

- The cleaner only touches a fixed, visible whitelist of junk locations. Folders you mark Left alone, files in use and anything matching the name guard are skipped. Deleted junk does not go to the Recycle Bin, so check the ticked categories before cleaning.
- Smart sweep and Reach target only tick checkboxes, the beyond-whitelist panel is read-only, the health dial only reads, and the Windows toolbox buttons only ask Windows to open its own built-in tool in its own window.
- The Agent adds a consent layer, not a second cleaner: every change is a plan that expires in 10 minutes, works once, and needs Approve or `ey`; Observe refuses changes; switching to Observe cancels a pending plan; deep cleans and startup changes always ask even in Trusted mode; cleaning still runs through the same whitelist, name guard and age guard, and the Recycle Bin is never in an Agent plan.
- The Agent stores nothing about your chats. Only the journal of approved, declined and auto-run plans is written, to `%LOCALAPPDATA%\Sahri\agent_journal.json`.
- Large files and duplicates are moved to the Recycle Bin with the Windows shell call, so they can be restored.
- Ending processes and toggling startup items are refused for core system processes.
- Startup switching uses the non-destructive `StartupApproved` registry values, the same mechanism Task Manager uses. Machine-wide items need Sahri started as administrator.
- The server listens on `127.0.0.1` only, rejects unknown Host headers, and serves no user files.

<p align="center">
  <img src="assets/readme/divider.svg" alt="" width="100%">
</p>

## Download and run

**Download the app (no Python needed).** Get `Sahri.exe` from the [Releases page](https://github.com/fakhry-7050/sahri/releases/latest), put it in any folder and double-click it. Sahri starts its local server and opens its own window; quit from the Quit Sahri button inside the app. It needs Windows 10 or 11, 64-bit. The exe is not code-signed, so the first launch may show Microsoft Defender SmartScreen ("Windows protected your PC"): click More info, then Run anyway.

**Or run from source.** Double-click `Sahri.bat`. The first run installs the only dependency (`psutil`) for your Windows user, then starts the server and opens the Sahri window.

Manual start:

```
py -m pip install psutil
py app\server.py
```

Options: `--port 5781` (picks the next free port if taken), `--no-browser` (server only), `SAHRI_PORT` environment variable, `SAHRI_DEBUG=1` for request logging.

Tested with Python 3.14 on Windows 11. Needs Python 3.10 or newer. Nothing is sent to the internet and nothing is installed system-wide.

## Build the exe

Releases are built on Windows with Python 3.14 and PyInstaller 6.22:

```
py -m pip install psutil pyinstaller pillow
py tools\make_icon.py
py -m PyInstaller --noconfirm --clean Sahri.spec
```

`Sahri.spec` packages `sahri.py` (the launcher that starts the server and opens the window) with `app/web` as data and `app/` for imports, as one windowed `dist\Sahri.exe`. `assets\sahri.ico` is the app icon (drawn by `tools\make_icon.py`), `assets\version_info.txt` is the Windows version resource. Bump `APP_VERSION` in `app/server.py` and the version resource together when cutting a release. The output goes to `dist\`, which is not committed.

## Honest limits

Everything Sahri shows comes from the machine it runs on — and some things are simply not available.

- Live GPU telemetry (load, temperature, power, VRAM) comes from NVIDIA (`nvidia-smi`); other adapters show their name and reported VRAM only. CPU temperature is not shown because Windows does not expose it without a kernel driver.
- The cleaner's health score and the Agent's checkup are Sahri's own estimates from live data, not Windows figures. Windows Update is reported as readiness, not the full queue.
- The Agent is pattern matching, not a language model: short, direct questions work best, and a tool installed in an unusual way can be reported as missing.

The full list is in **[docs/LIMITS.md](docs/LIMITS.md)**.

## Project layout

```
Sahri.bat            launcher (needs Python): installs psutil, starts the server, opens the window
sahri.py             entry point of the packaged exe (also runnable: py sahri.py)
Sahri.spec           PyInstaller build description (one windowed exe)
app/
  server.py          local HTTP server and JSON API on 127.0.0.1
  core/              monitor, cleaners, storage, startup, processes, Windows helpers, agent.py
  web/               interface: index.html, css/, js/ (vanilla ES modules, no network assets)
assets/              sahri.ico, version_info.txt, readme/ (banner, divider, screenshots)
tools/make_icon.py   redraws the app icon
docs/                CLEANER.md, AGENT.md, LIMITS.md
CHANGELOG.md         v1.2.0 to v1.4.1
```

## Design

The interface was built with the `unslop` skill by Damir Sokolovsky (@heydamir), CC BY 4.0, as the method for its direction: a night-shift control room in graphite with a single sodium-lamp amber, Bahnschrift and Cascadia Mono from the local Windows fonts. No emoji in the app UI, no gradients between hues, no pulsing, a 4px grid, and reduced motion respected.

## Author

Built by **Fakhreddine Loussaif** (Menzel Bourguiba, Bizerte, Tunisia). Every page of the app carries a footer with the same links:

<p align="center">
  <a href="https://fakhreddine-loussaif.vercel.app"><img src="https://img.shields.io/badge/PORTFOLIO-VISIT-ffb24a?style=for-the-badge&labelColor=151617" alt="Portfolio"></a>
  <a href="https://github.com/fakhry-7050"><img src="https://img.shields.io/badge/GITHUB-fakhry--7050-2b2d30?style=for-the-badge&labelColor=151617" alt="GitHub"></a>
  <a href="https://www.instagram.com/Fakhry_Loussaif"><img src="https://img.shields.io/badge/INSTAGRAM-Fakhry__Loussaif-E4405F?style=for-the-badge&labelColor=151617" alt="Instagram"></a>
  <a href="https://www.tiktok.com/@fakhry705"><img src="https://img.shields.io/badge/TIKTOK-@fakhry705-0b1220?style=for-the-badge" alt="TikTok"></a>
  <a href="https://www.facebook.com/fahkrie.kis"><img src="https://img.shields.io/badge/FACEBOOK-fahkrie.kis-1877F2?style=for-the-badge&labelColor=151617" alt="Facebook"></a>
</p>

<p align="center">
  <img src="assets/readme/footer.webp" alt="The Sahri app footer: portfolio, GitHub, Instagram, TikTok and Facebook links" width="78%">
</p>

<p align="center"><i>Measured on your PC. Cleaned on your PC. Answered on your PC.</i></p>
