# Changelog

All notable changes to Sahri. v1.4.1 is the first public release; the entries below describe how the app got there.

## v1.4.1 — 2026-12-25 (first public release)

### Added

- **Agent understanding layer.** Text folding (accents, Arabic diacritics, hamza / taa marbuta / alef maqsura, arabizi digits to letters), a topic vocabulary in English, French, Derja (arabizi) and Arabic script, prefix and typo matching, and the "I'm not sure I read that exactly, but here is what I have on ..." note for near misses.
- **App questions.** Installed-software lookup with Arabic-script names and common nicknames, plus plain answers for install and uninstall requests.
- **Small talk and honest fallback.** Greetings, thanks, "how are you" with live numbers, PC time and date, goodbyes; a clear "outside my lane" reply for non-PC requests; refusals for shutdown, restart, sleep and lock.
- **Packaged app.** `Sahri.exe` built with PyInstaller (one windowed exe with `app/web` bundled, own icon and Windows version resource), plus the `sahri.py` launcher and `Sahri.spec`.
- **Footer on every page** with the portfolio, GitHub and social links, and a Back to top button.
- **Documentation.** Redesigned README with a banner and screenshots, plus `docs/CLEANER.md`, `docs/AGENT.md`, `docs/LIMITS.md` and this changelog.

### Changed

- Setup and quit copy now refers to `Sahri.exe` or `Sahri.bat` depending on how Sahri was started.

## v1.4.0 — 2026

### Added

- **Agent page.** A chat with a local, rule-based assistant that reads live data on this PC: what is missing, extra, slow or cleanable. No language model, no API key, no network request.
- **Full checkup.** A 0-100 score over storage, speed, startup, security, software and cleanup, with area bars and findings.
- **Access levels.** Observe, Ask me (default) and Trusted, kept in server memory and reset to Ask me on restart.
- **Plans and consent.** One pending plan at a time, a 10-minute expiry countdown, Approve / `ey` to run, No thanks / `le` to decline, works once.
- **Real actions, same guards.** Cleaning and startup changes go through the existing whitelist, name guard, age guard and `StartupApproved` mechanism; the Recycle Bin is never in an Agent plan.
- **Journal and handoff.** The last 50 plan decisions are saved to `%LOCALAPPDATA%\Sahri\agent_journal.json`, and Agent suggestions can jump to the Cleaner with the selection prepared (never armed).

## v1.3.0 — 2026

### Added

- **Health dial.** A 0-100 local estimate of drive health with four grades and the reasons behind the score.
- **Smart sweep** (`H`) and **free-space target** with Reach target: both only tick the safest categories, never arm or clean.
- **Exclusions inside the whitelist** (Allowed / Left alone per folder, saved in `%LOCALAPPDATA%\Sahri\exclusions.json`) and **age guard** (`G`): 0, 1, 7 or 30 days.
- **Beyond the whitelist** panel (`L`): a read-only estimate of nine heavy items Sahri never touches, with a "Handled by" button where Windows has a tool for it.
- **Windows toolbox.** Eight allow-listed Windows utilities opened as separate windows; unknown ids are refused with HTTP 400.
- **Snapshot diff** against the previous scan and **export report** (`X`) as JSON or CSV.
- **Four administrator-only categories:** Windows temp files, Windows log files, Live kernel reports and Font cache (15 categories in total).

### Fixed

- The status ticker refreshes the moment a scan finishes instead of waiting for the next one-second tick.

## v1.2.0 — 2026

### Added

- **Workshop-edition cleaner.** Junk chamber in three views (Stack, Blocks, Ring) with drag, hover and `E` to explode; key `1` `2` `3` switches views.
- **Odometer and status LEDs**, plus a scan stamp bar with scan number, duration and admin warning.
- **Arm switch with timeout.** Cleaning unlocks for 8 seconds with a visible countdown, then locks itself.
- **Manifest.** Risk tags, Shielded chips, filters, sort cycle, Top 3 preset and a selected-items strip; keyboard arrows, `Enter` and `I`.
- **Command palette** (`Ctrl+K` or `/`) and the `?` shortcut sheet.
- **Inspect** drill-down per category (Breakdown, By age, Newest files) with a copyable report.
- **Dry run.** Tests locks and the name guard on the ticked categories without deleting anything.
- **Auto-scan watch** (5, 15, 30 or 60 minutes) that only runs while the cleaner page is open.
- **Name guard**, **projection strip**, **recovery log** (`%LOCALAPPDATA%\Sahri\history.json`, last 60 runs), **console** with four quick tools, synthesised sound, contrast mode and standby.
