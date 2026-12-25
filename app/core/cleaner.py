"""Junk cleaner: scans a fixed, auditable set of safe locations and removes what the user picks."""
from __future__ import annotations

import glob
import heapq
import json
import os
import stat as stat_mod
import threading
import time
from typing import Any

import psutil

from . import winutil

LOCAL = os.environ.get("LOCALAPPDATA", r"C:\Users\Default\AppData\Local")
ROAM = os.environ.get("APPDATA", "")
WINDIR = os.environ.get("SystemRoot", r"C:\Windows")
PROGRAMDATA = os.environ.get("ProgramData", r"C:\ProgramData")

MAX_SESSIONS = 60
_HISTORY_LOCK = threading.Lock()
_EXCL_LOCK = threading.Lock()

# What cleaning each category costs you afterwards, in plain words. Shown on every row and in the drill-down.
_META: dict[str, tuple[str, str]] = {
    "user_temp": ("Usually safe", "Apps recreate what they need. Anything open right now is skipped."),
    "browser_cache": ("Rebuilds", "Pages load a little slower for a while. Logins, history and bookmarks are not touched."),
    "thumbnails": ("Rebuilds", "Explorer rebuilds previews as you browse. Files themselves are untouched."),
    "gpu_shaders": ("Slows next launch once", "The next launch of a game rebuilds its shaders and may stutter briefly."),
    "dev_caches": ("Re-downloads", "Package managers fetch what they need again the next time you install or build."),
    "recent_items": ("Safe", "Clears the recent files list in Explorer. The files stay where they are."),
    "recycle_bin": ("Permanent", "Empties the Recycle Bin. Those files cannot be restored afterwards."),
    "crash_dumps": ("Safe", "Only useful for debugging a crash that already happened."),
    "error_reports": ("Safe", "Archived reports only. Nothing is in use."),
    "update_cache": ("Re-downloads", "Windows Update downloads updates again when it needs them."),
    "prefetch": ("Slows next start", "Apps open slower once while Windows rebuilds its startup hints."),
    "system_temp": ("Usually safe", "Windows and services recreate scratch files on demand. Files in use are skipped, and this folder usually needs administrator."),
    "win_logs": ("Safe", "Setup, servicing and update logs. They only help when troubleshooting something that already went wrong."),
    "kernel_reports": ("Safe", "Diagnostic dumps from past kernel resets. Only useful while investigating a live crash."),
    "font_cache": ("Rebuilds", "Windows rebuilds its font cache on the next sign-in. Text may look plain for a moment."),
}

# How many days old a file must be before the age guard lets the cleaner touch it.
MIN_AGE_CHOICES = (0, 1, 7, 30)
_AGE_WORDING = {
    0: "any age",
    1: "older than 1 day",
    7: "older than 7 days",
    30: "older than 30 days",
}


def _age_days(value: Any) -> int:
    """Normalise the age guard to one of the offered choices (0 means off)."""
    try:
        days = int(float(value or 0))
    except (TypeError, ValueError):
        return 0
    allowed = [d for d in MIN_AGE_CHOICES if d <= days]
    return max(allowed) if allowed else 0


def _age_cutoff(min_age_days: Any) -> float | None:
    days = _age_days(min_age_days)
    return time.time() - days * 86400 if days > 0 else None

# File age buckets used by the drill-down histogram (label, max age in seconds).
AGE_BUCKETS: list[tuple[str, float]] = [
    ("This week", 7 * 86400),
    ("This month", 30 * 86400),
    ("Last 3 months", 90 * 86400),
    ("This year", 365 * 86400),
    ("Last 3 years", 1095 * 86400),
    ("Older", float("inf")),
]


def _join(base: str, *parts: str) -> str:
    return os.path.join(base, *parts)


def _chromium_cache_dirs() -> list[str]:
    dirs: list[str] = []
    vendors = [
        (LOCAL, r"Google\Chrome\User Data"),
        (LOCAL, r"Microsoft\Edge\User Data"),
        (LOCAL, r"BraveSoftware\Brave-Browser\User Data"),
        (LOCAL, r"Vivaldi\User Data"),
        (LOCAL, r"Chromium\User Data"),
        (ROAM, r"Opera Software\Opera Stable"),
        (ROAM, r"Opera Software\Opera GX Stable"),
    ]
    subs = ("Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "Service Worker\\CacheStorage", "Service Worker\\ScriptCache")
    for base, rel in vendors:
        if not base:
            continue
        user_data = _join(base, *rel.split("\\"))
        if not os.path.isdir(user_data):
            continue
        profiles = [user_data] if "Opera" in rel else [d for d in glob.glob(_join(user_data, "*")) if os.path.isdir(d)]
        for prof in profiles:
            for sub in subs:
                p = _join(prof, *sub.split("\\"))
                if os.path.isdir(p):
                    dirs.append(p)
    for base in (LOCAL, ROAM):
        if not base:
            continue
        for prof in glob.glob(_join(base, "Mozilla", "Firefox", "Profiles", "*")):
            for sub in ("cache2", "startupCache", "jumpListCache"):
                p = _join(prof, sub)
                if os.path.isdir(p):
                    dirs.append(p)
    inet = _join(LOCAL, "Microsoft", "Windows", "INetCache")
    if os.path.isdir(inet):
        dirs.append(inet)
    return dirs


def _shader_cache_dirs() -> list[str]:
    rels = [
        r"NVIDIA\DXCache",
        r"NVIDIA\GLCache",
        r"NVIDIA Corporation\NV_Cache",
        r"AMD\DxCache",
        r"AMD\GLCache",
        r"AMD\DxcCache",
        r"AMD\VkCache",
        r"Intel\ShaderCache",
        r"D3DSCache",
    ]
    return [p for p in (_join(LOCAL, *rel.split("\\")) for rel in rels) if os.path.isdir(p)]


def _dev_cache_dirs() -> list[str]:
    rels = [
        r"pip\Cache",
        r"npm-cache",
        r"Yarn\Cache",
        r"NuGet\v3-cache",
        r"go-build",
        r"pnpm\store",
        r"pnpm-store",
        r"uv\cache",
        r"bun\install\cache",
    ]
    home = os.path.expanduser("~")
    paths = [_join(LOCAL, *rel.split("\\")) for rel in rels]
    paths.append(_join(home, ".bun", "install", "cache"))
    return [p for p in paths if os.path.isdir(p)]


def _thumbnail_cache_files() -> list[str]:
    explorer = _join(LOCAL, "Microsoft", "Windows", "Explorer")
    found: list[str] = []
    for pattern in ("thumbcache_*.db", "iconcache_*.db"):
        found.extend(glob.glob(_join(explorer, pattern)))
    return found


def temp_dir() -> str:
    return os.environ.get("TEMP") or _join(LOCAL, "Temp")


def categories() -> list[dict[str, Any]]:
    user_temp = temp_dir()
    temp_paths = []
    for p in (user_temp, _join(LOCAL, "Temp")):
        rp = os.path.normcase(os.path.normpath(p))
        if rp not in [os.path.normcase(os.path.normpath(x)) for x in temp_paths]:
            temp_paths.append(p)

    cats: list[dict[str, Any]] = [
        {
            "id": "user_temp",
            "group": "Temp and caches",
            "name": "User temp files",
            "desc": "Scratch files left in your profile by apps and installers. Files still in use are skipped.",
            "admin": False,
            "kind": "dir_contents",
            "paths": temp_paths,
            "recursive": True,
        },
        {
            "id": "browser_cache",
            "group": "Temp and caches",
            "name": "Browser caches",
            "desc": "Cached pages, scripts and images from Chrome, Edge, Brave, Vivaldi, Opera and Firefox. Open browsers keep a few files locked.",
            "admin": False,
            "kind": "dir_contents",
            "dynamic": "browser",
            "paths": [],
            "recursive": True,
        },
        {
            "id": "thumbnails",
            "group": "Temp and caches",
            "name": "Thumbnail and icon cache",
            "desc": "Explorer's cached previews. Windows rebuilds them as you browse.",
            "admin": False,
            "kind": "glob_files",
            "dynamic": "thumbs",
            "paths": [],
        },
        {
            "id": "gpu_shaders",
            "group": "Temp and caches",
            "name": "Graphics shader caches",
            "desc": "Compiled shaders that games and GPU drivers rebuild on the next launch. The first start after cleaning is a little slower.",
            "admin": False,
            "kind": "dir_contents",
            "dynamic": "shaders",
            "paths": [],
            "recursive": True,
        },
        {
            "id": "dev_caches",
            "group": "Temp and caches",
            "name": "Developer package caches",
            "desc": "Downloaded archives from pip, npm, Yarn, pnpm, bun, uv, NuGet and Go. They download again the next time you install a package.",
            "admin": False,
            "kind": "dir_contents",
            "dynamic": "dev",
            "paths": [],
            "recursive": True,
        },
        {
            "id": "recent_items",
            "group": "Temp and caches",
            "name": "Recent items",
            "desc": "Shortcuts to recently opened files in Explorer. The files themselves are not touched.",
            "admin": False,
            "kind": "dir_contents",
            "paths": [_join(ROAM, "Microsoft", "Windows", "Recent")] if ROAM else [],
            "recursive": False,
        },
        {
            "id": "recycle_bin",
            "group": "System",
            "name": "Recycle bin",
            "desc": "Files you deleted that still take up space on disk.",
            "admin": False,
            "kind": "recycle",
            "paths": [],
        },
        {
            "id": "crash_dumps",
            "group": "System",
            "name": "Crash dumps",
            "desc": "Memory dumps written when an app or Windows crashed.",
            "admin": False,
            "kind": "dir_contents",
            "paths": [_join(LOCAL, "CrashDumps"), _join(WINDIR, "Minidump")],
            "recursive": True,
        },
        {
            "id": "error_reports",
            "group": "System",
            "name": "Error reports",
            "desc": "Archived Windows Error Reporting queues.",
            "admin": False,
            "kind": "dir_contents",
            "paths": [
                _join(PROGRAMDATA, "Microsoft", "Windows", "WER", "ReportArchive"),
                _join(PROGRAMDATA, "Microsoft", "Windows", "WER", "ReportQueue"),
                _join(PROGRAMDATA, "Microsoft", "Windows", "WER", "Temp"),
                _join(LOCAL, "Microsoft", "Windows", "WER", "ReportArchive"),
                _join(LOCAL, "Microsoft", "Windows", "WER", "ReportQueue"),
            ],
            "recursive": True,
        },
        {
            "id": "update_cache",
            "group": "System",
            "name": "Windows Update cache",
            "desc": "Update packages Windows has already installed or no longer needs. Requires administrator.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [
                _join(WINDIR, "SoftwareDistribution", "Download"),
                _join(WINDIR, "SoftwareDistribution", "DeliveryOptimization"),
                _join(WINDIR, "ServiceProfiles", "NetworkService", "AppData", "Local", "Microsoft", "Windows", "DeliveryOptimization"),
            ],
            "recursive": True,
        },
        {
            "id": "prefetch",
            "group": "System",
            "name": "Prefetch data",
            "desc": "Startup hints Windows uses to open apps faster. Removing them slows the next launch of each app once. Requires administrator.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [_join(WINDIR, "Prefetch")],
            "recursive": True,
        },
        {
            "id": "system_temp",
            "group": "Temp and caches",
            "name": "Windows temp files",
            "desc": "Scratch files Windows and background services leave in the system Temp folder. Most are held open; this folder needs administrator.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [_join(WINDIR, "Temp")],
            "recursive": True,
        },
        {
            "id": "win_logs",
            "group": "System",
            "name": "Windows log files",
            "desc": "Setup, servicing and Windows Update logs kept for diagnostics. Requires administrator.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [
                _join(WINDIR, "Logs", "CBS"),
                _join(WINDIR, "Logs", "DISM"),
                _join(WINDIR, "Logs", "WindowsUpdate"),
                _join(WINDIR, "Logs", "MoSetup"),
            ],
            "recursive": True,
        },
        {
            "id": "kernel_reports",
            "group": "System",
            "name": "Live kernel reports",
            "desc": "Small diagnostic dumps written when a driver or Windows component resets. Only useful when hunting a live crash. Requires administrator.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [_join(WINDIR, "LiveKernelReports")],
            "recursive": True,
        },
        {
            "id": "font_cache",
            "group": "System",
            "name": "Font cache",
            "desc": "Font files Windows caches so text draws faster. Rebuilds on the next sign-in. Requires administrator; files in use are skipped.",
            "admin": True,
            "kind": "dir_contents",
            "paths": [_join(WINDIR, "ServiceProfiles", "LocalService", "AppData", "Local", "FontCache")],
            "recursive": True,
        },
    ]
    for c in cats:
        risk, tip = _META.get(c["id"], ("Safe", ""))
        c["risk"] = risk
        c["tip"] = tip
    return cats


def _keep_terms(keep: list[str] | None) -> list[str]:
    return [str(t).strip().lower() for t in (keep or []) if isinstance(t, str) and len(str(t).strip()) >= 2][:8]


def _guard_hits_top(dirs: list[str], loose: list[str], terms: list[str]) -> int:
    """Count top-level folders and files that the name guard would leave alone (cheap: no recursion)."""
    if not terms:
        return 0
    hits = 0
    for base in dirs:
        try:
            with os.scandir(base) as it:
                for e in it:
                    if _keep_hit(e.name, terms):
                        hits += 1
        except OSError:
            continue
    for p in loose:
        if _keep_hit(os.path.basename(p), terms):
            hits += 1
    return hits


# ----------------------------------------------------------------------------- exclusions


def _exclusions_path() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Sahri", "exclusions.json")


def _norm_path(p: str) -> str:
    return os.path.normcase(os.path.normpath(os.path.abspath(p)))


def exclusions() -> list[str]:
    """Whitelist folders the user has told Sahri to leave alone."""
    try:
        with open(_exclusions_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    raw = data.get("paths") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for p in raw:
        if not isinstance(p, str) or not p.strip():
            continue
        try:
            n = os.path.normpath(p.strip())
            k = _norm_path(n)
        except (OSError, ValueError):
            continue
        if k not in seen:
            seen.add(k)
            out.append(n)
    return out


def set_exclusions(paths: list[str]) -> list[str]:
    """Replace the exclusion list. Only folders that are whitelist roots right now are accepted."""
    allowed: set[str] = set()
    for c in categories():
        dirs, loose = _resolved_raw(c)
        for p in list(dirs) + list(loose):
            allowed.add(_norm_path(p))
    clean: list[str] = []
    seen: set[str] = set()
    for p in paths or []:
        if not isinstance(p, str) or not p.strip():
            continue
        try:
            n = os.path.normpath(p.strip())
            k = _norm_path(n)
        except (OSError, ValueError):
            continue
        if k in allowed and k not in seen:
            seen.add(k)
            clean.append(n)
    clean.sort(key=str.lower)
    target = _exclusions_path()
    with _EXCL_LOCK:
        try:
            if clean:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                tmp = target + ".tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump({"paths": clean}, fh)
                os.replace(tmp, target)
            else:
                try:
                    os.remove(target)
                except OSError:
                    pass
        except OSError:
            pass
    return clean


def _excluded_keys() -> set[str]:
    return {_norm_path(p) for p in exclusions()}


def _under_any(path: str, excluded: set[str]) -> bool:
    if not excluded:
        return False
    k = _norm_path(path)
    for e in excluded:
        if k == e or k.startswith(e + os.sep):
            return True
    return False


def _resolved_raw(cat: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Return (directories, loose files) for a category, filtered only to what exists on disk."""
    dynamic = cat.get("dynamic")
    if dynamic == "browser":
        dirs = [d for d in _chromium_cache_dirs() if os.path.isdir(d)]
        return dirs, []
    if dynamic == "shaders":
        return _shader_cache_dirs(), []
    if dynamic == "dev":
        return _dev_cache_dirs(), []
    if dynamic == "thumbs":
        return [], [f for f in _thumbnail_cache_files() if os.path.isfile(f)]
    dirs = [p for p in cat.get("paths", []) if os.path.isdir(p)]
    return dirs, []


def _resolved(cat: dict[str, Any]) -> tuple[list[str], list[str]]:
    """What the cleaner may actually touch for a category: exists on disk and not excluded by the user."""
    dirs, loose = _resolved_raw(cat)
    excluded = _excluded_keys()
    if not excluded:
        return dirs, loose
    return (
        [d for d in dirs if not _under_any(d, excluded)],
        [f for f in loose if not _under_any(f, excluded)],
    )


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except PermissionError:
        os.chmod(path, stat_mod.S_IWRITE | stat_mod.S_IWRITE)
        os.unlink(path)


def _keep_hit(rel: str, terms: list[str]) -> bool:
    low = rel.lower()
    return any(t in low for t in terms)


def _prune_empty_dirs(root: str, keep: list[str] | None = None) -> None:
    for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
        if os.path.normcase(dirpath) == os.path.normcase(root):
            continue
        if keep and _keep_hit(os.path.relpath(dirpath, root), keep):
            continue
        if not filenames:
            try:
                os.rmdir(dirpath)
            except OSError:
                pass


def _disk_info() -> dict[str, Any] | None:
    try:
        mount = os.environ.get("SystemDrive", "C:") + "\\"
        usage = psutil.disk_usage(mount)
        return {
            "mount": mount,
            "total": int(usage.total),
            "used": int(usage.used),
            "free": int(usage.free),
            "percent": round(float(usage.percent), 1),
        }
    except Exception:
        return None


def _iter_files(dirs: list[str], recursive: bool, job: Any | None = None):
    for base in dirs:
        if recursive:
            for dirpath, dirnames, filenames in os.walk(base):
                if job is not None and job.cancelled:
                    return
                dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]
                for name in filenames:
                    yield os.path.join(dirpath, name)
        else:
            try:
                with os.scandir(base) as it:
                    for e in it:
                        if e.is_file(follow_symlinks=False):
                            yield e.path
            except OSError:
                continue


def scan(job: Any | None = None, keep: list[str] | None = None, min_age_days: Any = 0) -> dict[str, Any]:
    """Measure every category. Files newer than the age guard are left out of the totals."""
    result = []
    last = 0.0
    terms = _keep_terms(keep)
    days = _age_days(min_age_days)
    cutoff = _age_cutoff(days)
    cats = categories()
    for cat in cats:
        if job is not None and job.cancelled:
            break
        dirs, loose = _resolved(cat)
        size = 0
        count = 0
        guarded = 0
        if cat["kind"] == "recycle":
            size, count = winutil.recycle_bin_info()
        else:
            for path in list(loose) + list(_iter_files(dirs, cat.get("recursive", True), job)):
                try:
                    st = os.stat(path, follow_symlinks=False)
                except OSError:
                    continue
                if cutoff is not None and st.st_mtime > cutoff:
                    continue
                size += st.st_size
                count += 1
            guarded = _guard_hits_top(dirs, loose, terms)
        result.append({"id": cat["id"], "bytes": size, "files": count, "guarded": guarded})
        if job is not None:
            now = time.time()
            if now - last > 0.1:
                last = now
                job.set_progress(current=cat["name"], done=len(result), total=len(cats))
    return {
        "categories": result,
        "disk": _disk_info(),
        "temp": temp_dir(),
        "ts": time.time(),
        "guarded_terms": terms,
        "min_age_days": days,
        "excluded": exclusions(),
    }


def whitelist_payload() -> dict[str, Any]:
    """Everything the cleaner is ever allowed to touch, as it resolves on this machine right now."""
    out = []
    for c in categories():
        # Raw roots on purpose: the sheet lists every location, then marks the excluded ones.
        dirs, loose = _resolved_raw(c)
        out.append({
            "id": c["id"],
            "name": c["name"],
            "group": c["group"],
            "desc": c["desc"],
            "admin": c["admin"],
            "kind": c["kind"],
            "risk": c["risk"],
            "tip": c["tip"],
            "recursive": bool(c.get("recursive", True)),
            "roots": dirs,
            "files": loose,
        })
    return {"categories": out, "temp": temp_dir(), "excluded": exclusions()}


def inspect_category(cat_id: str, job: Any | None = None, min_age_days: Any = 0) -> dict[str, Any]:
    """List the largest files, folders and file types inside one category."""
    cat = {c["id"]: c for c in categories()}.get(cat_id)
    if cat is None:
        raise KeyError("Unknown category")
    days = _age_days(min_age_days)
    cutoff = _age_cutoff(days)
    dirs, loose = _resolved(cat)
    out: dict[str, Any] = {
        "id": cat_id,
        "name": cat["name"],
        "kind": cat["kind"],
        "roots": list(dirs[:12]) + list(loose[:12]),
        "files": 0,
        "bytes": 0,
        "top_files": [],
        "top_dirs": [],
        "exts": [],
        "oldest": None,
        "newest": None,
        "ages": [],
        "recent": [],
        "min_age_days": days,
    }
    if cat["kind"] == "recycle":
        size, count = winutil.recycle_bin_info()
        out["bytes"] = size
        out["files"] = count
        out["note"] = "The Recycle Bin is emptied by the Windows shell, so its items cannot be listed one by one."
        return out

    top: list[tuple[int, str, str, str, float]] = []  # min-heap of (size, name, full path, rel, mtime)
    recent: list[tuple[float, int, str, str]] = []  # min-heap of (mtime, size, name, rel)
    dir_totals: dict[str, list[int]] = {}
    ext_totals: dict[str, list[int]] = {}
    age_totals: list[list[int]] = [[0, 0] for _ in AGE_BUCKETS]
    files = 0
    total = 0
    oldest: float | None = None
    newest: float | None = None
    last = 0.0
    now_ts = time.time()
    multi = len(dirs) > 1

    def account(full: str, rel: str, size: int, mtime: float, bucket: str | None) -> None:
        nonlocal files, total, oldest, newest
        files += 1
        total += size
        if oldest is None or mtime < oldest:
            oldest = mtime
        if newest is None or mtime > newest:
            newest = mtime
        item = (size, os.path.basename(full), full, rel, mtime)
        if len(top) < 12:
            heapq.heappush(top, item)
        elif size > top[0][0]:
            heapq.heapreplace(top, item)
        age = max(0.0, now_ts - mtime)
        for idx, (_label, edge) in enumerate(AGE_BUCKETS):
            if age < edge:
                age_totals[idx][0] += size
                age_totals[idx][1] += 1
                break
        ritem = (mtime, size, os.path.basename(full), rel)
        if len(recent) < 16:
            heapq.heappush(recent, ritem)
        elif mtime > recent[0][0]:
            heapq.heapreplace(recent, ritem)
        if bucket:
            slot = dir_totals.setdefault(bucket, [0, 0])
            slot[0] += size
            slot[1] += 1
        ext = os.path.splitext(full)[1].lower()
        if not ext:
            ext = "(no extension)"
        elif len(ext) > 12:
            ext = "(other)"
        eslot = ext_totals.setdefault(ext, [0, 0])
        eslot[0] += size
        eslot[1] += 1

    def tick(label: str) -> None:
        nonlocal last
        if job is None:
            return
        now = time.time()
        if now - last > 0.15:
            last = now
            job.set_progress(current=label, files=files, bytes=total)

    for base in dirs:
        if job is not None and job.cancelled:
            break
        if cat.get("recursive", True):
            for dirpath, dirnames, filenames in os.walk(base):
                if job is not None and job.cancelled:
                    break
                dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]
                for name in filenames:
                    full = os.path.join(dirpath, name)
                    try:
                        st = os.stat(full, follow_symlinks=False)
                    except OSError:
                        continue
                    if cutoff is not None and st.st_mtime > cutoff:
                        continue
                    rel = os.path.relpath(full, base)
                    first = rel.split(os.sep)[0]
                    if multi:
                        bucket = os.path.basename(base.rstrip("\\/")) + (" \\ " + first if first != rel else "")
                    else:
                        bucket = first if first != rel else "(files at the top level)"
                    account(full, rel, st.st_size, st.st_mtime, bucket)
                tick(os.path.basename(dirpath.rstrip("\\/")) or base)
        else:
            try:
                with os.scandir(base) as it:
                    for e in it:
                        if not e.is_file(follow_symlinks=False):
                            continue
                        try:
                            st = e.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if cutoff is not None and st.st_mtime > cutoff:
                            continue
                        account(e.path, e.name, st.st_size, st.st_mtime, None)
            except OSError:
                pass
            tick(os.path.basename(base.rstrip("\\/")) or base)

    out["files"] = files
    out["bytes"] = total
    out["oldest"] = oldest
    out["newest"] = newest
    out["top_files"] = [
        {"name": n, "path": p, "rel": r, "bytes": s, "mtime": m}
        for (s, n, p, r, m) in sorted(top, key=lambda x: x[0], reverse=True)
    ]
    out["top_dirs"] = [
        {"name": k, "bytes": v[0], "files": v[1]}
        for k, v in sorted(dir_totals.items(), key=lambda kv: kv[1][0], reverse=True)[:8]
    ]
    out["exts"] = [
        {"ext": k, "bytes": v[0], "files": v[1]}
        for k, v in sorted(ext_totals.items(), key=lambda kv: kv[1][0], reverse=True)[:6]
    ]
    out["ages"] = [
        {"label": label, "bytes": age_totals[idx][0], "files": age_totals[idx][1]}
        for idx, (label, _edge) in enumerate(AGE_BUCKETS)
    ]
    out["recent"] = [
        {"name": n, "rel": r, "bytes": s, "mtime": m}
        for (m, s, n, r) in sorted(recent, key=lambda x: x[0], reverse=True)
    ]
    out["checked_at"] = now_ts
    return out


def _clean_dir(base: str, recursive: bool, keep: list[str], cutoff: float | None = None) -> tuple[int, int, int, int]:
    """Delete the contents of one directory. Returns (freed, deleted, skipped, kept). Files newer than cutoff stay."""
    freed = deleted = skipped = kept = 0
    if recursive:
        for dirpath, dirnames, filenames in os.walk(base):
            walk_dirs = []
            for d in dirnames:
                full = os.path.join(dirpath, d)
                if os.path.islink(full):
                    continue
                if keep and _keep_hit(os.path.relpath(full, base), keep):
                    kept += 1  # the whole folder and everything under it stays
                    continue
                walk_dirs.append(d)
            dirnames[:] = walk_dirs
            for name in filenames:
                full = os.path.join(dirpath, name)
                if keep and _keep_hit(os.path.relpath(full, base), keep):
                    kept += 1
                    continue
                try:
                    st = os.stat(full, follow_symlinks=False)
                except OSError:
                    skipped += 1
                    continue
                if cutoff is not None and st.st_mtime > cutoff:
                    continue  # too new for the age guard
                try:
                    _unlink(full)
                    freed += st.st_size
                    deleted += 1
                except OSError:
                    skipped += 1
    else:
        try:
            with os.scandir(base) as it:
                for e in it:
                    if not e.is_file(follow_symlinks=False):
                        continue
                    if keep and _keep_hit(e.name, keep):
                        kept += 1
                        continue
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        skipped += 1
                        continue
                    if cutoff is not None and st.st_mtime > cutoff:
                        continue  # too new for the age guard
                    try:
                        _unlink(e.path)
                        freed += st.st_size
                        deleted += 1
                    except OSError:
                        skipped += 1
        except OSError:
            pass
    return freed, deleted, skipped, kept


def clean(selected_ids: list[str], keep: list[str] | None = None, min_age_days: Any = 0) -> dict[str, Any]:
    """Delete the selected categories. Names in `keep` are left alone (matched against each item's path inside its category root). Files newer than the age guard stay too."""
    cats = {c["id"]: c for c in categories()}
    keep_terms = [str(t).strip().lower() for t in (keep or []) if isinstance(t, str) and len(str(t).strip()) >= 2][:8]
    cutoff = _age_cutoff(min_age_days)
    freed = 0
    deleted = 0
    skipped = 0
    kept_total = 0
    report = []
    for cid in selected_ids:
        cat = cats.get(cid)
        if not cat:
            continue
        dirs, loose = _resolved(cat)
        if cat["kind"] == "recycle":
            size, _count = winutil.recycle_bin_info()
            ok, err = winutil.empty_recycle_bin()
            cat_freed = size if ok else 0
            cat_deleted = 1 if ok else 0
            cat_skipped = 0 if ok else 1
            report.append({"id": cid, "freed": cat_freed, "deleted": cat_deleted, "skipped": cat_skipped, "kept": 0, "note": err})
            freed += cat_freed
            deleted += cat_deleted
            skipped += cat_skipped
            continue
        cat_freed = cat_deleted = cat_skipped = cat_kept = 0
        for path in loose:
            if keep_terms and _keep_hit(os.path.basename(path), keep_terms):
                cat_kept += 1
                continue
            try:
                st = os.stat(path, follow_symlinks=False)
            except OSError:
                cat_skipped += 1
                continue
            if cutoff is not None and st.st_mtime > cutoff:
                continue  # too new for the age guard
            try:
                _unlink(path)
                cat_freed += st.st_size
                cat_deleted += 1
            except OSError:
                cat_skipped += 1
        for base in dirs:
            f, d, s, k = _clean_dir(base, cat.get("recursive", True), keep_terms, cutoff)
            cat_freed += f
            cat_deleted += d
            cat_skipped += s
            cat_kept += k
        if cat.get("recursive", True):
            for base in dirs:
                _prune_empty_dirs(base, keep_terms)
        report.append({"id": cid, "freed": cat_freed, "deleted": cat_deleted, "skipped": cat_skipped, "kept": cat_kept})
        freed += cat_freed
        deleted += cat_deleted
        skipped += cat_skipped
        kept_total += cat_kept
    result = {"freed": freed, "deleted": deleted, "skipped": skipped, "kept": kept_total, "report": report}
    if freed > 0 or deleted > 0:
        try:
            _record_history(result)
        except Exception:
            pass
    return result


# ----------------------------------------------------------------------------- recovery log


def _history_path() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Sahri", "history.json")


def _load_sessions() -> list[dict[str, Any]]:
    try:
        with open(_history_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    sessions = data.get("sessions") if isinstance(data, dict) else None
    if not isinstance(sessions, list):
        return []
    return [s for s in sessions if isinstance(s, dict)]


def _record_history(result: dict[str, Any]) -> None:
    entry = {
        "ts": time.time(),
        "freed": int(result.get("freed") or 0),
        "deleted": int(result.get("deleted") or 0),
        "skipped": int(result.get("skipped") or 0),
        "kept": int(result.get("kept") or 0),
        "by_cat": {r["id"]: int(r.get("freed") or 0) for r in result.get("report", []) if int(r.get("freed") or 0) > 0},
    }
    with _HISTORY_LOCK:
        sessions = _load_sessions()
        sessions.append(entry)
        path = _history_path()
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"sessions": sessions[-MAX_SESSIONS:]}, fh)
            os.replace(tmp, path)
        except OSError:
            pass


def history_payload() -> dict[str, Any]:
    sessions = _load_sessions()[-MAX_SESSIONS:]
    lifetime = {"freed": 0, "deleted": 0, "sessions": len(sessions)}
    by_cat: dict[str, int] = {}
    for s in sessions:
        lifetime["freed"] += int(s.get("freed") or 0)
        lifetime["deleted"] += int(s.get("deleted") or 0)
        for cid, val in (s.get("by_cat") or {}).items():
            by_cat[cid] = by_cat.get(cid, 0) + int(val or 0)
    return {"sessions": sessions[::-1], "lifetime": lifetime, "by_cat": by_cat}


def clear_history() -> bool:
    """Delete the recovery log file. Returns True when a log existed and is now gone."""
    with _HISTORY_LOCK:
        try:
            os.remove(_history_path())
            return True
        except OSError:
            return False


# ----------------------------------------------------------------------------- dry run (simulation, nothing is deleted)


def _lock_sim_dir(base: str, recursive: bool, keep: list[str], job: Any | None, counter: list[float], cutoff: float | None = None) -> tuple[int, int, int, int, int]:
    """Walk one folder like _clean_dir would, but only test lock state. Returns (would, bytes, locked, guarded, denied). Files newer than cutoff are ignored."""
    would = would_bytes = locked = guarded = denied = 0
    if recursive:
        for dirpath, dirnames, filenames in os.walk(base):
            if job is not None and job.cancelled:
                break
            walk_dirs = []
            for d in dirnames:
                full = os.path.join(dirpath, d)
                if os.path.islink(full):
                    continue
                if keep and _keep_hit(os.path.relpath(full, base), keep):
                    guarded += 1  # the whole folder would stay behind
                    continue
                walk_dirs.append(d)
            dirnames[:] = walk_dirs
            for name in filenames:
                full = os.path.join(dirpath, name)
                if keep and _keep_hit(os.path.relpath(full, base), keep):
                    guarded += 1
                    continue
                try:
                    st = os.stat(full, follow_symlinks=False)
                except OSError:
                    denied += 1
                    continue
                if cutoff is not None and st.st_mtime > cutoff:
                    continue
                size = st.st_size
                state = winutil.lock_state(full)
                counter[0] += 1
                if state == "free":
                    would += 1
                    would_bytes += size
                elif state == "locked":
                    locked += 1
                else:
                    denied += 1
                if job is not None and counter[0] % 150 == 0:
                    now = time.time()
                    if now - counter[1] > 0.15:
                        counter[1] = now
                        job.set_progress(current=os.path.basename(dirpath.rstrip("\\/")) or base, checked=int(counter[0]), bytes=would_bytes)
    else:
        try:
            with os.scandir(base) as it:
                for e in it:
                    if not e.is_file(follow_symlinks=False):
                        continue
                    if keep and _keep_hit(e.name, keep):
                        guarded += 1
                        continue
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        denied += 1
                        continue
                    if cutoff is not None and st.st_mtime > cutoff:
                        continue
                    size = st.st_size
                    state = winutil.lock_state(e.path)
                    counter[0] += 1
                    if state == "free":
                        would += 1
                        would_bytes += size
                    elif state == "locked":
                        locked += 1
                    else:
                        denied += 1
        except OSError:
            pass
    return would, would_bytes, locked, guarded, denied


def dry_run(selected_ids: list[str], keep: list[str] | None = None, job: Any | None = None, min_age_days: Any = 0) -> dict[str, Any]:
    """Simulate a clean without touching a single file: every candidate is opened asking for delete access and closed again."""
    started = time.time()
    cats = {c["id"]: c for c in categories()}
    terms = _keep_terms(keep)
    days = _age_days(min_age_days)
    cutoff = _age_cutoff(days)
    totals = {"would": 0, "bytes": 0, "locked": 0, "guarded": 0, "denied": 0}
    report: list[dict[str, Any]] = []
    checked = 0.0
    for cid in selected_ids:
        cat = cats.get(cid)
        if not cat:
            continue
        if job is not None and job.cancelled:
            break
        dirs, loose = _resolved(cat)
        if cat["kind"] == "recycle":
            size, count = winutil.recycle_bin_info()
            report.append({"id": cid, "name": cat["name"], "would": int(count), "bytes": int(size), "locked": 0, "guarded": 0, "denied": 0, "note": "Recycle Bin items are removed by the Windows shell; they cannot be lock-tested one by one."})
            totals["would"] += int(count)
            totals["bytes"] += int(size)
            continue
        cw = cb = cl = cg = cd = 0
        for path in loose:
            if terms and _keep_hit(os.path.basename(path), terms):
                cg += 1
                continue
            try:
                st = os.stat(path, follow_symlinks=False)
            except OSError:
                cd += 1
                continue
            if cutoff is not None and st.st_mtime > cutoff:
                continue
            size = st.st_size
            state = winutil.lock_state(path)
            checked += 1
            if state == "free":
                cw += 1
                cb += size
            elif state == "locked":
                cl += 1
            else:
                cd += 1
        counter = [checked, 0.0]
        for base in dirs:
            if job is not None and job.cancelled:
                break
            w, b, l, g, d = _lock_sim_dir(base, cat.get("recursive", True), terms, job, counter, cutoff)
            cw += w
            cb += b
            cl += l
            cg += g
            cd += d
        checked = counter[0]
        report.append({"id": cid, "name": cat["name"], "would": cw, "bytes": cb, "locked": cl, "guarded": cg, "denied": cd})
        totals["would"] += cw
        totals["bytes"] += cb
        totals["locked"] += cl
        totals["guarded"] += cg
        totals["denied"] += cd
        if job is not None:
            job.set_progress(current=cat["name"], checked=int(checked), bytes=totals["bytes"])
    return {
        **totals,
        "checked": int(checked),
        "cats": report,
        "secs": round(time.time() - started, 1),
        "cancelled": bool(job is not None and job.cancelled),
        "min_age_days": days,
    }


# ----------------------------------------------------------------------------- beyond the whitelist (read-only probe)


def _path_size(path: str, deadline: float) -> tuple[int, bool]:
    """Add up a file or folder without following links, giving up at deadline. Returns (bytes, complete)."""
    try:
        st = os.stat(path, follow_symlinks=False)
        if not os.path.isdir(path) or os.path.islink(path):
            return int(st.st_size), True
    except OSError:
        return 0, True
    total = 0
    stack = [path]
    while stack:
        if time.monotonic() > deadline:
            return total, False
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total, True


# (id, name, path, kind, note, tool id that can deal with it, label for that tool)
_LEFTOVERS: list[tuple[str, str, str, str, str, str]] = [
    (
        "windows_old",
        "Previous Windows install",
        r"C:\Windows.old",
        "folder",
        "Left behind by a feature update. Disk Cleanup removes it safely once you no longer plan to go back.",
        "disk_cleanup",
    ),
    (
        "hiberfil",
        "Hibernation file",
        r"C:\hiberfil.sys",
        "file",
        "Sleeps the PC by saving memory to disk. Windows only removes it when hibernation is turned off; do not delete it by hand.",
        "power",
    ),
    (
        "pagefile",
        "Paging file",
        r"C:\pagefile.sys",
        "file",
        "Virtual memory Windows uses when RAM runs short. Leave it alone unless you know exactly why you are changing it.",
        "storage_settings",
    ),
    (
        "swapfile",
        "Swap file",
        r"C:\swapfile.sys",
        "file",
        "Works with the paging file for store apps. Windows manages it; never delete it by hand.",
        "storage_settings",
    ),
    (
        "installer_cache",
        "Windows Installer cache",
        r"C:\Windows\Installer",
        "folder",
        "Cached installers Windows needs to repair and update apps. Deleting it breaks uninstall and repair.",
        "",
    ),
    (
        "upgrade_leftovers",
        "Windows upgrade leftovers",
        r"C:\$Windows.~BT",
        "folder",
        "Temporary files from a feature update. Disk Cleanup clears them safely.",
        "disk_cleanup",
    ),
    (
        "upgrade_leftovers_ws",
        "Windows upgrade leftovers (WS)",
        r"C:\$Windows.~WS",
        "folder",
        "Temporary files from the upgrade assistant. Disk Cleanup clears them safely.",
        "disk_cleanup",
    ),
    (
        "package_cache",
        "Package cache",
        os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Package Cache"),
        "folder",
        "Installers cached by Visual Studio and other setup tools. Remove them only through the app's own uninstaller.",
        "",
    ),
    (
        "winsxs",
        "Component store",
        os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "WinSxS"),
        "folder",
        "Looks huge because most files are hard links. Never delete it by hand; Disk Cleanup can trim old components.",
        "disk_cleanup",
    ),
]

LEFTOVER_BUDGET_SECS = 5.0


def leftovers_payload(job: Any | None = None) -> dict[str, Any]:
    """Read-only report on big Windows files outside the whitelist. Nothing here is deleted or changed."""
    started = time.time()
    deadline = time.monotonic() + LEFTOVER_BUDGET_SECS
    items: list[dict[str, Any]] = []
    total = len(_LEFTOVERS)
    for idx, (lid, name, path, kind, note, tool) in enumerate(_LEFTOVERS):
        if job is not None and job.cancelled:
            break
        exists = os.path.exists(path)
        size, complete = (0, True)
        if exists and time.monotonic() < deadline:
            size, complete = _path_size(path, deadline)
        items.append({
            "id": lid,
            "name": name,
            "path": path,
            "kind": kind,
            "exists": exists,
            "bytes": size,
            "complete": complete,
            "note": note,
            "tool": tool,
        })
        if job is not None:
            job.set_progress(current=name, done=idx + 1, total=total)
    return {"items": items, "ts": time.time(), "secs": round(time.time() - started, 1)}
