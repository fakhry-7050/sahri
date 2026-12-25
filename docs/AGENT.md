# Sahri Agent

[← Back to the README](../README.md)

The Agent page (v1.4.0, with the v1.4.1 understanding layer) is a chat with a local assistant that reads this PC and tells you what is missing, broken, extra, slow or cleanable, and how to organise it. **It is rule-based, not a cloud AI**: there is no language model, no API key and no network request. Your text is matched against built-in patterns and a wider vocabulary (English, French, Derja in arabizi and Arabic script, typos included) and answered from live data on this machine. It replies in English. Nothing leaves the PC.

## Understanding (v1.4.1)

A second layer sits behind the exact phrases, so a question does not need the "official" wording. Text is folded first: accents and Arabic diacritics are dropped, hamza/taa marbuta/alef maqsura variants are unified, and arabizi digits become letters (`3andi` becomes `aandi`, `7alek` becomes `halek`). Each topic then has a vocabulary of keywords and phrases in four languages; a keyword counts when it matches as a word, a short prefix (`slow` / `slower` / `slowwww`), an Arabic substring, or a near miss caught by a typo ratio (`slwo pc`, `cleen`, `batery`, `intrenet`). A confident match answers normally; a near miss answers the topic with the note "I'm not sure I read that exactly, but here is what I have on ...". So "chbik ya pc", "el pc waj3a", "kifech nzid espace libre", "nadhaf el temp w el cache", "الجهاز بطيء برشة", "نظف كل شي", "قداش مساحة القرص", "comment vas tu" or "ou est le probleme" all land on the right answer.

## App questions

"3andi winrar?", "andek 7zip", "do i have python", "هل عندي ستيم", "is chrome installed", "check vlc" and "تحقق من كروم" are answered from the real installed-software list: either "Yes. It's on this PC: ..." with version, publisher, size and install scope, or an honest "nothing there matches an app name in ..." with the closest names. Arabic-script names and common nicknames are mapped (`كروم`, `وورد`, `اوفيس`, `وينرار`, `7zip`, `vs code`, `adobe` ...). "nheb nnajjem X" / "how to install X" says it is already installed and nothing needs installing, or that it is not, and that Sahri cannot install it (points to `winget install` or the official source). "kifech n7i X" / "how do i uninstall X" explains that uninstalling is not in Sahri's toolbox and points to Settings > Apps > Installed apps, naming the app if it is installed. Topic questions that merely start with "do I have" ("do I have enough disk space", "do I have a problem", "is my wifi ok") still go to the topic, not the app lookup.

## Small talk and honesty

Greetings, thanks, "how are you" (with live CPU, memory, disk and battery numbers), the PC clock's time and date, and goodbyes are answered directly. Requests outside the PC's lane (write a poem, translate, tell a joke, general knowledge) get a plain "that one is outside my lane" that says it is a local rule-based assistant, not a cloud AI. Shutdown, restart, sleep and lock requests are refused. When nothing matches at all, the reply says so plainly, states again that it is local and rule-based, and lists what it can do with example phrases instead of a dead-end.

## What it reads

Drive space, memory, CPU load, top processes, uptime, battery and power plan, startup items, installed software and a name-based list of essentials (browser, PDF reader, media player, office suite, archiver, password manager, backup and screenshot tools), Windows Security status and update readiness, the cleaner's whitelist scan, and whether Sahri runs as administrator.

## What it says

Missing essentials, software installed and when, "extra" items (bloat or background apps it recognises, junk, old downloads and installers), startup apps that can be switched off, why the PC is slow, and CPU, memory, battery, network, storage and system answers, plus a short suggestion list. Replies often include a small readout grid of the real numbers behind them.

## Full checkup

"Run a checkup" (or the button under Last checkup) scores six areas: storage, speed, startup, security, software and cleanup. You get a 0-100 ring, a grade, a one-line verdict, six area bars, up to ten findings with a "Fix this" chip where one applies, and an honest note that the score is Sahri's own estimate from live Windows data. The checkup only reads.

## Access levels

Chosen in the side console or by asking ("switch to trusted", "observe only", "ask me"):

- **Observe** looks, measures and suggests, and refuses every change.
- **Ask me** (the default) turns each change into a plan that waits for you.
- **Trusted** runs safe actions straight away (whitelist cleaning in Smart mode, DNS flush, opening a known Windows folder or allow-listed Windows tool) while deep cleans and startup changes still ask first.

Access lives in server memory and resets to Ask me when Sahri restarts.

## Plans and consent

One pending plan at a time. Each plan card lists the risk, the steps and an expiry countdown (10 minutes). Nothing runs until you press **Approve** or type **ey**; **No thanks** or **le** declines. A plan works once, a newer plan replaces an older one, and switching to Observe cancels a pending plan. Typing ey or le updates the plan card in place.

## Real actions, same guards

Cleaning plans go through the existing cleaner whitelist, name guard and age guard; the Recycle Bin is never in an Agent plan. Startup toggles use the same `StartupApproved` mechanism as the Startup page. Tool and folder plans open the same allow-listed Windows tools and Sahri folders as the Cleaner page. Anything Windows refuses (for example DNS flush without administrator rights) is reported on the card as "Windows refused it" with the reason.

## Journal and handoff

- **Journal.** Plans you approved, declined or that Trusted mode ran are listed newest first (last 50, saved in `%LOCALAPPDATA%\Sahri\agent_journal.json`), with a Clear button.
- **Handoff.** When the Agent suggests cleaning, its chip jumps to the Cleaner with the matching selection prepared (Smart sweep ticks the safest categories) but never arms or cleans. You still review and arm yourself.
- **Privacy.** Chats are not stored. Only the journal of approved, declined and auto-run plans is written, to `%LOCALAPPDATA%\Sahri\agent_journal.json`.

## Honest limits

- It is not ChatGPT or any cloud model. Since v1.4.1 it understands most short questions in English, French, Derja (arabizi) and Arabic script, including common typos, but it is still pattern matching: unusual wording, long stories or a question about a topic outside the PC can fall back to a general reply that says so and lists what it can do. Short, direct questions work best, and some answers arrive with the "I'm not sure I read that exactly" note when the match was close rather than exact.
- It cannot install or uninstall software; it tells you what is missing and suggests the official source.
- The essentials list is matched by app name against the installed-software list, so a tool installed in an unusual way can be reported as missing.
- Windows Update answers show update readiness (hotfixes, pending restart); the full update queue is not exposed to Sahri.
- Battery wear percent and Defender's full history are not available; it reports what Windows exposes (charge, plugged in, real-time protection, firewall per profile).
- Security findings are read from Windows only. A standard user cannot flip the firewall from Sahri; the Agent says so and points to Windows Security.
- Installing and running other software is not something the Agent does; every change stays inside the existing Sahri guard rails.
- Its checkup score is Sahri's own weighted estimate from live data, not a Windows figure.
