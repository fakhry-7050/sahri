"""Sahri Agent: a local, rule-based PC assistant. No cloud, no API keys, nothing leaves this PC.

It reads real data from this machine (psutil, the registry, PowerShell, the cleaner whitelist),
explains what is missing or extra, suggests what to tidy, and turns any change into a plan that
needs an explicit yes (a button or typing ey). One pending plan at a time, single use, 10 min TTL.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import subprocess
import threading
import time
import unicodedata
import uuid
from datetime import datetime
from typing import Any, Callable

import psutil

from . import cleaner, processes, startup, sysinfo, winutil

CREATE_NO_WINDOW = 0x08000000
PLAN_TTL = 600
JOURNAL_MAX = 50
PLAN_KEEP = 40

# ----------------------------------------------------------------------------- access levels
ACCESS_LEVELS: dict[str, dict[str, str]] = {
    "observe": {
        "id": "observe",
        "label": "Observe",
        "desc": "Read-only. I look, measure and suggest. Change requests are refused.",
        "detail": "Good for letting someone look around without any risk.",
    },
    "ask": {
        "id": "ask",
        "label": "Ask me",
        "desc": "Every change becomes a plan. Nothing runs until you press Approve or type ey.",
        "detail": "The default. Plans work once and expire after 10 minutes.",
    },
    "auto": {
        "id": "auto",
        "label": "Trusted",
        "desc": "Safe tidying runs as soon as you ask: safe junk, caches, DNS flush, folders and tools.",
        "detail": "Riskier changes (startup apps, deep cleans) still ask first. Resets to Ask me on restart.",
    },
}
_ACCESS_ORDER = ("observe", "ask", "auto")

RISK_RANK = {
    "Safe": 0,
    "Usually safe": 0,
    "Rebuilds": 1,
    "Re-downloads": 1,
    "Slows next start": 2,
    "Slows next launch once": 2,
    "Permanent": 3,
}
SHORT = {
    "user_temp": "User temp",
    "browser_cache": "Browser cache",
    "thumbnails": "Thumbnails",
    "gpu_shaders": "Shaders",
    "dev_caches": "Dev caches",
    "recent_items": "Recent items",
    "recycle_bin": "Recycle Bin",
    "crash_dumps": "Crash dumps",
    "error_reports": "Error reports",
    "update_cache": "Update cache",
    "prefetch": "Prefetch",
    "system_temp": "System temp",
    "win_logs": "Windows logs",
    "kernel_reports": "Kernel reports",
    "font_cache": "Font cache",
}

_LOCK = threading.RLock()
_ACCESS = "ask"  # server memory only: resets to Ask me on restart
_PLANS: dict[str, dict[str, Any]] = {}
_PENDING_ID: str | None = None
_LAST_CANCELLED: str | None = None  # plan cancelled by switching to Observe (so the UI can close its card)
_LAST_AUDIT: dict[str, Any] | None = None
_CACHE: dict[str, tuple[float, Any]] = {}
_EXECUTORS: dict[str, Callable[..., Any]] = {}


def set_executors(
    clean: Callable[..., Any] | None = None,
    flush_dns: Callable[..., Any] | None = None,
    win_tool: Callable[..., Any] | None = None,
    startup_toggle: Callable[..., Any] | None = None,
    open_folder: Callable[..., Any] | None = None,
) -> None:
    """server.py injects its own functions so the agent never imports the server (no cycle)."""
    if clean is not None:
        _EXECUTORS["clean"] = clean
    if flush_dns is not None:
        _EXECUTORS["flush_dns"] = flush_dns
    if win_tool is not None:
        _EXECUTORS["win_tool"] = win_tool
    if startup_toggle is not None:
        _EXECUTORS["startup"] = startup_toggle
    if open_folder is not None:
        _EXECUTORS["open_folder"] = open_folder


def _executor(name: str) -> Callable[..., Any] | None:
    fn = _EXECUTORS.get(name)
    if fn is not None:
        return fn
    if name == "clean":
        return cleaner.clean
    if name == "flush_dns":
        return winutil.flush_dns
    if name == "startup":
        return startup.set_enabled
    return None


# ----------------------------------------------------------------------------- small helpers
def _clamp(value: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, value))


def _norm(text: Any) -> str:
    s = unicodedata.normalize("NFKD", str(text or ""))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("\u00b4", "'")
    s = s.lower()
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _tokens(n: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", n)


def fmt_bytes(n: Any) -> str:
    try:
        v = float(n or 0)
    except (TypeError, ValueError):
        v = 0.0
    if v < 1024:
        return f"{int(v)} B"
    if v < 1024**2:
        return f"{v / 1024:.0f} KB"
    if v < 1024**3:
        m = v / 1024**2
        return f"{m:.0f} MB" if m >= 100 else f"{m:.1f} MB"
    if v < 1024**4:
        return f"{v / 1024**3:.1f} GB"
    return f"{v / 1024**4:.2f} TB"


def fmt_uptime(seconds: Any) -> str:
    try:
        s = int(seconds or 0)
    except (TypeError, ValueError):
        s = 0
    days, rem = divmod(max(0, s), 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days:
        return f"{days} d {hours} h"
    if hours:
        return f"{hours} h {mins} min"
    return f"{mins} min"


def _cache_get(key: str, ttl: float) -> tuple[bool, Any]:
    with _LOCK:
        hit = _CACHE.get(key)
    if hit and (time.time() - hit[0]) < ttl:
        return True, hit[1]
    return False, None


def _cache_put(key: str, value: Any) -> Any:
    with _LOCK:
        _CACHE[key] = (time.time(), value)
    return value


def _peek(key: str) -> Any:
    with _LOCK:
        hit = _CACHE.get(key)
    return hit[1] if hit else None


def _chips(*pairs: tuple[str, str]) -> list[dict[str, str]]:
    return [{"label": label, "send": send} for label, send in pairs]


CHIP_CHECKUP = {"label": "Run a full checkup", "send": "Run a full checkup"}
CHIP_MISSING = {"label": "What's missing on this PC?", "send": "What's missing on this PC?"}
CHIP_SLOW = {"label": "Why is my PC slow?", "send": "Why is my PC slow?"}
CHIP_CLEAN = {"label": "What can I clean?", "send": "What can I clean?"}
CHIP_SUGGEST = {"label": "What do you suggest?", "send": "What do you suggest?"}
CHIP_EXTRAS = {"label": "What is extra on my PC?", "send": "What is extra on my PC?"}
CHIP_STARTUP = {"label": "Show startup apps", "send": "Show startup apps"}
CHIP_SECURITY = {"label": "Check my security", "send": "Check my security"}
CHIP_HELP = {"label": "What can you do?", "send": "What can you do?"}
STARTER_CHIPS = [CHIP_CHECKUP, CHIP_MISSING, CHIP_SLOW, CHIP_CLEAN, CHIP_SUGGEST]

CHIP_OPEN_CLEANER = {"label": "Open Cleaner", "action": "open_cleaner", "mode": "smart"}
CHIP_OPEN_PROCESSES = {"label": "Open Processes", "action": "route", "route": "processes"}
CHIP_OPEN_CLEANER_LEFT = {"label": "Open Cleaner", "action": "open_cleaner", "mode": "leftovers"}


# ----------------------------------------------------------------------------- journal
def _journal_path() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Sahri", "agent_journal.json")


def _load_journal() -> list[dict[str, Any]]:
    try:
        with open(_journal_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return []
    return [e for e in entries if isinstance(e, dict)]


def _add_journal(action: str, title: str, ok: bool, result: str) -> None:
    entry = {"ts": time.time(), "action": action, "title": title, "ok": bool(ok), "result": str(result or "")[:400]}
    with _LOCK:
        entries = _load_journal()
        entries.append(entry)
        path = _journal_path()
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"entries": entries[-JOURNAL_MAX:]}, fh)
            os.replace(tmp, path)
        except OSError:
            pass


def journal_payload() -> dict[str, Any]:
    entries = _load_journal()[-JOURNAL_MAX:]
    entries.reverse()  # newest first
    return {"entries": entries, "limit": JOURNAL_MAX}


def clear_journal() -> int:
    with _LOCK:
        entries = _load_journal()
        try:
            os.remove(_journal_path())
        except OSError:
            pass
    return len(entries)


# ----------------------------------------------------------------------------- plans (state only)
def _prune_plans() -> None:
    if len(_PLANS) <= PLAN_KEEP:
        return
    ordered = sorted(_PLANS.values(), key=lambda p: p.get("created") or 0)
    for plan in ordered[: max(0, len(ordered) - PLAN_KEEP)]:
        if plan["id"] != _PENDING_ID and plan.get("state") != "pending":
            _PLANS.pop(plan["id"], None)


def _active_pending() -> dict[str, Any] | None:
    global _PENDING_ID
    if not _PENDING_ID:
        return None
    plan = _PLANS.get(_PENDING_ID)
    if plan is None:
        _PENDING_ID = None
        return None
    if plan.get("state") == "pending" and (plan.get("expires") or 0) <= time.time():
        plan["state"] = "expired"
        _PENDING_ID = None
        return None
    if plan.get("state") != "pending":
        _PENDING_ID = None
        return None
    return plan


def _public_plan(plan: dict[str, Any]) -> dict[str, Any]:
    now = time.time()
    out: dict[str, Any] = {}
    for key in ("id", "action", "title", "summary", "risk", "steps", "state", "created", "auto", "origin"):
        if key in plan:
            out[key] = plan[key]
    out["expires"] = plan.get("expires") or 0
    out["expires_in"] = max(0, int(round((plan.get("expires") or 0) - now))) if plan.get("state") == "pending" else 0
    for key in ("results", "result_text", "via", "ok", "params"):
        if key in plan:
            out[key] = plan[key]
    return out


# ----------------------------------------------------------------------------- quick facts (live, cached ~4 s)
def quick_facts(force: bool = False) -> dict[str, Any]:
    if not force:
        ok, hit = _cache_get("facts", 4.0)
        if ok:
            return hit
    cpu = 0.0
    try:
        cpu = float(psutil.cpu_percent(interval=0.2))
    except Exception:
        pass
    vm = psutil.virtual_memory()
    try:
        sw = psutil.swap_memory()
        swap_pct = float(sw.percent)
    except Exception:
        swap_pct = 0.0
    disks: list[dict[str, Any]] = []
    sysdisk: dict[str, Any] | None = None
    sysroot = os.path.normcase(os.environ.get("SystemDrive", "C:") + "\\")
    try:
        parts = psutil.disk_partitions(all=False)
    except Exception:
        parts = []
    for part in parts:
        opts = (part.opts or "").lower()
        if "cdrom" in opts or not part.fstype:
            continue
        try:
            usage = psutil.disk_usage(part.mountpoint)
        except OSError:
            continue
        row = {
            "mount": part.mountpoint,
            "total": int(usage.total),
            "used": int(usage.used),
            "free": int(usage.free),
            "percent": round(float(usage.percent), 1),
            "free_pct": round(100.0 - float(usage.percent), 1),
        }
        disks.append(row)
        if sysdisk is None and os.path.normcase(part.mountpoint).startswith(sysroot):
            sysdisk = row
    if sysdisk is None and disks:
        sysdisk = disks[0]
    proc_doc: dict[str, Any] = {"processes": [], "total": 0}
    try:
        proc_doc = processes.list_processes("cpu", 400)
    except Exception:
        pass
    procs = [p for p in proc_doc.get("processes", []) if str(p.get("name", "")).lower() != "system idle process"]
    top_cpu = sorted(procs, key=lambda p: float(p.get("cpu") or 0), reverse=True)[:5]
    top_mem = sorted(procs, key=lambda p: float(p.get("memory") or 0), reverse=True)[:5]
    try:
        items = startup.list_items().get("items", [])
    except Exception:
        items = []
    enabled_items = [i for i in items if i.get("enabled")]
    bat = None
    try:
        b = psutil.sensors_battery()
        if b is not None:
            secs = b.secsleft
            bat = {
                "percent": int(round(float(b.percent))),
                "plugged": bool(b.power_plugged),
                "secsleft": int(secs) if isinstance(secs, (int, float)) and 0 < secs < 86400 * 7 else None,
            }
    except Exception:
        bat = None
    net = None
    try:
        io = psutil.net_io_counters()
        net = {"sent": int(io.bytes_sent), "recv": int(io.bytes_recv)}
    except Exception:
        net = None
    try:
        boot = psutil.boot_time()
    except Exception:
        boot = time.time()
    try:
        admin = bool(winutil.is_admin())
    except Exception:
        admin = False
    facts = {
        "ts": time.time(),
        "cpu": round(cpu, 1),
        "cpu_cores_phys": psutil.cpu_count(logical=False) or 0,
        "cpu_cores_log": psutil.cpu_count(logical=True) or 0,
        "mem_total": int(vm.total),
        "mem_used": int(vm.used),
        "mem_avail": int(vm.available),
        "mem_pct": round(float(vm.percent), 1),
        "swap_pct": round(swap_pct, 1),
        "disks": disks,
        "sysdisk": sysdisk,
        "top_cpu": [{"name": p.get("name"), "cpu": round(float(p.get("cpu") or 0), 1), "mem_percent": round(float(p.get("mem_percent") or 0), 1)} for p in top_cpu],
        "top_mem": [{"name": p.get("name"), "cpu": round(float(p.get("cpu") or 0), 1), "mem_percent": round(float(p.get("mem_percent") or 0), 1)} for p in top_mem],
        "proc_count": int(proc_doc.get("total") or len(procs)),
        "startup_enabled": [i.get("name") for i in enabled_items],
        "startup_disabled": [i.get("name") for i in items if not i.get("enabled")],
        "startup_count": len(items),
        "battery": bat,
        "uptime": max(0.0, time.time() - boot),
        "net": net,
        "admin": admin,
    }
    return _cache_put("facts", facts)


# ----------------------------------------------------------------------------- installed software (registry)
_UNINSTALL_KEYS = (
    ("HKLM", r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "machine"),
    ("HKLM", r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall", "machine"),
    ("HKCU", r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "user"),
)
_SKIP_RELEASE = {"update", "hotfix", "security update"}


def _read_installed() -> list[dict[str, Any]]:
    try:
        import winreg
    except ImportError:
        return []
    seen: dict[str, dict[str, Any]] = {}

    def _val(key: Any, name: str) -> Any:
        try:
            return winreg.QueryValueEx(key, name)[0]
        except OSError:
            return None

    for hive_name, path, scope in _UNINSTALL_KEYS:
        hive = winreg.HKEY_LOCAL_MACHINE if hive_name == "HKLM" else winreg.HKEY_CURRENT_USER
        view = winreg.KEY_WOW64_64KEY if hive_name == "HKLM" else 0
        try:
            root = winreg.OpenKey(hive, path, 0, winreg.KEY_READ | view)
        except OSError:
            continue
        with root:
            idx = 0
            while True:
                try:
                    sub = winreg.EnumKey(root, idx)
                    idx += 1
                except OSError:
                    break
                try:
                    with winreg.OpenKey(root, sub) as sk:
                        name = _val(sk, "DisplayName")
                        if not name or not str(name).strip():
                            continue
                        if _val(sk, "SystemComponent") == 1:
                            continue
                        release = str(_val(sk, "ReleaseType") or "").strip().lower()
                        if release in _SKIP_RELEASE:
                            continue
                        clean_name = re.sub(r"\s+", " ", str(name)).strip()
                        key = clean_name.lower()
                        if key in seen:
                            continue
                        try:
                            size_kb = int(_val(sk, "EstimatedSize") or 0)
                        except (TypeError, ValueError):
                            size_kb = 0
                        seen[key] = {
                            "name": clean_name,
                            "version": str(_val(sk, "DisplayVersion") or ""),
                            "publisher": str(_val(sk, "Publisher") or ""),
                            "date": str(_val(sk, "InstallDate") or ""),
                            "size_kb": size_kb,
                            "scope": scope,
                        }
                except OSError:
                    continue
    return sorted(seen.values(), key=lambda a: a["name"].lower())


def software(force: bool = False) -> list[dict[str, Any]]:
    ok, hit = _cache_get("software", 120.0)
    if ok and not force:
        return hit
    return _cache_put("software", _read_installed())


# ----------------------------------------------------------------------------- essentials catalog
# pattern = regex against "name publisher" of each installed app. optional = not scored.
ESSENTIALS: list[dict[str, Any]] = [
    {
        "id": "browser",
        "label": "Web browser",
        "optional": False,
        "patterns": r"\b(brave|google chrome|mozilla firefox|microsoft edge|opera|vivaldi|chromium)\b",
        "hint": "Keep one modern browser you trust. Brave, Firefox or Edge all work.",
        "why": "Every PC needs a browser you chose and keep updated.",
    },
    {
        "id": "archive",
        "label": "Archive tool",
        "optional": False,
        "patterns": r"\b(7-zip|winrar|peazip|bandizip|izarc|winzip)\b",
        "hint": "7-Zip is free, light and opens zip, rar and 7z files.",
        "why": "Windows cannot open RAR or 7z archives on its own.",
    },
    {
        "id": "pdf",
        "label": "PDF reader",
        "optional": False,
        "patterns": r"\b(adobe acrobat|acrobat reader|foxit|sumatra|pdf24|pdf-xchange|nitro pdf|pdfgear|mupdf|onlyoffice)\b",
        "hint": "Adobe Acrobat Reader or Sumatra PDF (free and very light).",
        "why": "Edge can show PDFs, but a real reader gives you search, notes and printing without surprises.",
    },
    {
        "id": "media",
        "label": "Media player",
        "optional": False,
        "patterns": r"\b(vlc|mpv|potplayer|smplayer|media player classic|k-lite|gom player|kmplayer)\b",
        "hint": "VLC plays almost any video or audio file, with no extra codecs.",
        "why": "Windows Media Player still refuses some formats and codecs.",
    },
    {
        "id": "office",
        "label": "Office suite",
        "optional": False,
        "patterns": r"\b(microsoft office|microsoft 365|office 365|libreoffice|openoffice|onlyoffice|wps office|softmaker)\b",
        "hint": "LibreOffice is free; OnlyOffice is light and opens Word files closely.",
        "why": "For documents, spreadsheets and slides without depending on a website.",
    },
    {
        "id": "password",
        "label": "Password manager",
        "optional": False,
        "patterns": r"\b(bitwarden|keepass|1password|dashlane|nordpass|proton pass|enpass|lastpass|roboform|keeper)\b",
        "hint": "Bitwarden (free tier) or KeePassXC, both open source.",
        "why": "One strong password per site, and you only remember one master password.",
    },
    {
        "id": "backup",
        "label": "Backup tool",
        "optional": False,
        "patterns": r"\b(macrium|acronis|veeam|aomei backupper|easeus todo|backblaze|duplicati|cobian backup|hasleo|paragon backup|macrium reflect)\b",
        "hint": "Aomei Backupper (free), Duplicati or a scheduled copy to another drive.",
        "why": "A dead SSD or a bad click costs less when you have a copy.",
    },
    {
        "id": "messaging",
        "label": "Messaging or calls app",
        "optional": False,
        "patterns": r"\b(whatsapp|telegram|signal|discord|slack|zoom|teams|skype|viber)\b",
        "hint": "Install the one you really use, not all of them.",
        "why": "Most people need at least one app for calls and messages on the PC.",
    },
    {
        "id": "capture",
        "label": "Screenshot tool",
        "optional": False,
        "patterns": r"\b(sharex|greenshot|flameshot|obs studio|lightshot|picpick|snagit)\b",
        "hint": "ShareX or Greenshot; Windows already has Win+Shift+S built in.",
        "why": "A dedicated tool saves, annotates and uploads screenshots faster than copying into Paint.",
    },
    {
        "id": "runtime",
        "label": "Runtimes (optional)",
        "optional": True,
        "patterns": r"\b(python|node\.js|java|oracle jre|microsoft \.net|dotnet|visual c\+\+ redistributable)\b",
        "hint": "Only needed if you code or run apps that ask for it.",
        "why": "Developers and some games need these; most people do not.",
    },
]


def essentials_payload(apps: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    apps = software() if apps is None else apps
    out: list[dict[str, Any]] = []
    for entry in ESSENTIALS:
        pat = re.compile(entry["patterns"], re.IGNORECASE)
        match = None
        for app in apps:
            hay = f"{app.get('name', '')} {app.get('publisher', '')}"
            if pat.search(hay):
                match = app.get("name")
                break
        out.append(
            {
                "id": entry["id"],
                "label": entry["label"],
                "optional": bool(entry["optional"]),
                "installed": match is not None,
                "match": match,
                "hint": entry["hint"],
                "why": entry["why"],
            }
        )
    return out


# ----------------------------------------------------------------------------- security posture
_SECURITY_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$mp = $null
try {
  $m = Get-MpComputerStatus -ErrorAction Stop
  $mp = [pscustomobject]@{
    am = [bool]$m.AMServiceEnabled; av = [bool]$m.AntivirusEnabled; rtp = [bool]$m.RealTimeProtectionEnabled;
    sig_age = $m.AntivirusSignatureAge
    sig_date = if ($m.AntivirusSignatureLastUpdated) { $m.AntivirusSignatureLastUpdated.ToString('yyyy-MM-dd') } else { $null }
    quick_age = $m.QuickScanAge
  }
} catch {}
$fw = @(Get-NetFirewallProfile | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; enabled = [bool]$_.Enabled } })
$hf = $null
try {
  $h = Get-HotFix | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn -Descending | Select-Object -First 1
  if ($h) { $hf = [pscustomobject]@{ id = [string]$h.HotFixID; date = $h.InstalledOn.ToString('yyyy-MM-dd') } }
} catch {}
$dev = @(Get-CimInstance Win32_PnPEntity -Filter "ConfigManagerErrorCode <> 0" | Select-Object -First 8 | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; class = [string]$_.PNPClass } })
$bl = $null
if ($isAdmin) { try { $v = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop; if ($v) { $bl = [string]$v.ProtectionStatus } } catch {} }
$sb = $null
if ($isAdmin) { try { $sb = [bool](Confirm-SecureBootUEFI -ErrorAction Stop) } catch {} }
[pscustomobject]@{ defender = $mp; firewall = $fw; hotfix = $hf; devices = $dev; bitlocker = $bl; secure_boot = $sb } | ConvertTo-Json -Depth 5 -Compress
"""


def _run_ps_json(script: str, timeout: int = 45) -> Any:
    try:
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
            encoding="utf-8",
            errors="replace",
        )
    except Exception:
        return None
    for line in reversed((proc.stdout or "").splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def _windows_flags() -> dict[str, Any]:
    uac: bool | None = None
    reasons: list[str] = []
    try:
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System") as key:
                uac = bool(winreg.QueryValueEx(key, "EnableLUA")[0])
        except OSError:
            uac = None
        for path in (
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired",
        ):
            try:
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path):
                    reasons.append("Windows servicing")
            except OSError:
                pass
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager") as key:
                val = winreg.QueryValueEx(key, "PendingFileRenameOperations")[0]
                if val:
                    reasons.append("pending file renames")
        except OSError:
            pass
    except Exception:
        pass
    uniq = list(dict.fromkeys(reasons))
    return {"uac": uac, "pending_reboot": bool(uniq), "pending_reason": ", ".join(uniq) if uniq else None}


def security(force: bool = False) -> dict[str, Any]:
    now = time.time()
    with _LOCK:
        hit = _CACHE.get("security")
    if hit and not force:
        ttl = 180.0 if not (hit[1] or {}).get("error") else 20.0
        if now - hit[0] < ttl:
            return hit[1]
    raw = _run_ps_json(_SECURITY_PS, timeout=45)
    err = None
    if not isinstance(raw, dict):
        err = "PowerShell did not return security status."
        raw = {}
    defender = raw.get("defender") if isinstance(raw.get("defender"), dict) else None
    fw_raw = raw.get("firewall") if isinstance(raw.get("firewall"), list) else []
    firewall = [{"name": str(p.get("name") or "?"), "enabled": bool(p.get("enabled"))} for p in fw_raw if isinstance(p, dict)]
    hotfix = raw.get("hotfix") if isinstance(raw.get("hotfix"), dict) else None
    devices = [d for d in (raw.get("devices") or []) if isinstance(d, dict)] if isinstance(raw.get("devices"), list) else []
    doc = {
        "defender": defender,
        "firewall": firewall,
        "hotfix": hotfix,
        "devices": devices,
        "bitlocker": raw.get("bitlocker"),
        "secure_boot": raw.get("secure_boot"),
        "error": err,
        **_windows_flags(),
        "ts": now,
    }
    return _cache_put("security", doc)


def power_plan(force: bool = False) -> str | None:
    ok, hit = _cache_get("power", 60.0)
    if ok and not force:
        return hit
    name = None
    try:
        proc = subprocess.run(
            ["powercfg", "/getactivescheme"],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=CREATE_NO_WINDOW,
            encoding="utf-8",
            errors="replace",
        )
        for line in (proc.stdout or "").splitlines():
            if "(" in line and ")" in line:
                cand = line[line.rfind("(") + 1 : line.rfind(")")].strip()
                if cand:
                    name = cand
                    break
    except Exception:
        name = None
    return _cache_put("power", name)


# ----------------------------------------------------------------------------- extras (old installers, clutter)
_INSTALLER_EXT = {".exe", ".msi", ".msix", ".zip", ".rar", ".7z", ".iso", ".img"}


def _extras_scan() -> dict[str, Any]:
    home = os.path.expanduser("~")
    now = time.time()
    out: dict[str, Any] = {
        "dirs": [],
        "files": 0,
        "bytes": 0,
        "installers": 0,
        "installer_bytes": 0,
        "top_installers": [],
        "checked": [],
    }
    found: list[dict[str, Any]] = []
    for name in ("Downloads", "Desktop"):
        path = os.path.join(home, name)
        if not os.path.isdir(path):
            continue
        out["checked"].append(name)
        dfiles = 0
        dbytes = 0
        dinst = 0
        try:
            entries = list(os.scandir(path))
        except OSError:
            continue
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            dfiles += 1
            dbytes += int(st.st_size)
            ext = os.path.splitext(entry.name)[1].lower()
            age_days = (now - st.st_mtime) / 86400.0
            if ext in _INSTALLER_EXT and age_days >= 30 and st.st_size >= 20 * 1024 * 1024:
                dinst += 1
                found.append(
                    {
                        "name": entry.name,
                        "folder": name,
                        "path": entry.path,
                        "bytes": int(st.st_size),
                        "age_days": int(age_days),
                    }
                )
        out["dirs"].append({"name": name, "path": path, "files": dfiles, "bytes": dbytes, "installers": dinst})
        out["files"] += dfiles
        out["bytes"] += dbytes
        out["installers"] += dinst
    found.sort(key=lambda f: f["bytes"], reverse=True)
    out["installer_bytes"] = sum(f["bytes"] for f in found)
    out["top_installers"] = found[:5]
    return out


def extras(force: bool = False) -> dict[str, Any]:
    ok, hit = _cache_get("extras", 60.0)
    if ok and not force:
        return hit
    return _cache_put("extras", _extras_scan())


# ----------------------------------------------------------------------------- cleaner picks (whitelist only)
def _pick_clean(cat_results: list[dict[str, Any]], mode: str = "safe", limit: int = 6) -> list[dict[str, Any]]:
    """Choose whitelisted categories. Never the Recycle Bin, never a 'Permanent' or slow-next-start risk."""
    try:
        cats = {c["id"]: c for c in cleaner.categories()}
        admin = bool(winutil.is_admin())
    except Exception:
        return []
    rows = {str(r.get("id")): r for r in (cat_results or []) if isinstance(r, dict)}
    picks: list[dict[str, Any]] = []
    for cid, row in rows.items():
        cat = cats.get(cid)
        if not cat or cid == "recycle_bin":
            continue
        risk = cat.get("risk") or "Safe"
        rank = RISK_RANK.get(risk, 0)
        if risk == "Permanent" or rank >= 2:
            continue
        if cat.get("admin") and not admin:
            continue
        size = int(row.get("bytes") or 0)
        if size <= 0:
            continue
        group = cat.get("group") or ""
        if mode == "safe" and rank > 0:
            continue
        if mode == "caches" and not (group == "Temp and caches" and rank <= 1):
            continue
        if mode == "deep" and rank > 1:
            continue
        picks.append(
            {
                "id": cid,
                "name": cat.get("name") or cid,
                "short": SHORT.get(cid, cat.get("name") or cid),
                "group": group,
                "bytes": size,
                "files": int(row.get("files") or 0),
                "risk": risk,
                "rank": rank,
            }
        )
    picks.sort(key=lambda p: p["bytes"], reverse=True)
    return picks[: max(1, int(limit))]


def _clean_summary(picks: list[dict[str, Any]], mode: str) -> str:
    total = sum(p["bytes"] for p in picks)
    return (
        f"{fmt_bytes(total)} across {len(picks)} whitelisted categories. "
        "Files in use are skipped, the Recycle Bin is never touched, and the Cleaner page's name guard "
        "('keep' terms) does not apply to agent cleans."
    )


def _clean_steps(picks: list[dict[str, Any]]) -> list[dict[str, str]]:
    steps = [
        {
            "label": f"Clear {p['short']} — {fmt_bytes(p['bytes'])}",
            "detail": f"{p['files']:,} files · {p['risk']}",
        }
        for p in picks
    ]
    steps.append({"label": "Stop at the whitelist edge", "detail": "Nothing outside Sahri's whitelisted folders is touched. Recycle Bin is excluded."})
    return steps


# ----------------------------------------------------------------------------- audit scoring
_AREAS = (
    ("storage", "Storage", 0.20),
    ("speed", "Speed", 0.18),
    ("startup", "Startup", 0.10),
    ("security", "Security", 0.27),
    ("software", "Software", 0.10),
    ("cleanup", "Cleanup", 0.15),
)
_TONE_ORDER = {"bad": 0, "warn": 1, "good": 2}


def _tone_for(score: float) -> tuple[str, str]:
    if score >= 85:
        return "good", "In good shape"
    if score >= 70:
        return "ok", "Mostly fine"
    if score >= 50:
        return "warn", "Needs attention"
    return "bad", "Needs work"


def _area_tone(score: float) -> str:
    return "good" if score >= 85 else ("ok" if score >= 70 else ("warn" if score >= 50 else "bad"))


def _finding(area: str, tone: str, title: str, detail: str, fix_label: str | None = None, fix_send: str | None = None) -> dict[str, Any]:
    fix = {"label": fix_label, "send": fix_send} if fix_label and fix_send else None
    return {"area": area, "tone": tone, "title": title, "detail": detail, "fix": fix}


def _storage_area(facts: dict[str, Any]) -> tuple[float, list[dict[str, Any]]]:
    d = facts.get("sysdisk") or {}
    findings: list[dict[str, Any]] = []
    if not d:
        return 70.0, findings
    free_pct = float(d.get("free_pct") or 0)
    if free_pct >= 25:
        score = 100.0
    elif free_pct >= 15:
        score = 88.0
    elif free_pct >= 10:
        score = 70.0
    elif free_pct >= 5:
        score = 48.0
    else:
        score = 25.0
    others_full = [x for x in (facts.get("disks") or []) if x is not d and x.get("mount") != d.get("mount") and float(x.get("free_pct") or 100) < 5 and int(x.get("total") or 0) > 0]
    if others_full:
        score -= 12.0
    score = _clamp(score)
    mount = str(d.get("mount") or "C:")
    nums = f"{fmt_bytes(d.get('free'))} free of {fmt_bytes(d.get('total'))} ({free_pct:.0f}% free)"
    if score >= 100:
        findings.append(_finding("storage", "good", f"{mount} has room to breathe", f"{nums}. Windows has space for updates, swap and temp files."))
    else:
        tone = "warn" if score >= 70 else "bad"
        detail = f"{nums}. Windows needs room for updates, swap and temp files; 15% free is a healthy target."
        if others_full:
            detail += " Another drive is almost full too."
        fix = ("What can I clean?", "What can I clean?") if free_pct < 20 else (None, None)
        findings.append(_finding("storage", tone, f"{mount} is {float(d.get('percent') or 0):.0f}% full", detail, *fix))
    return score, findings


def _speed_area(facts: dict[str, Any], power: str | None, pending_reboot: bool) -> tuple[float, list[dict[str, Any]]]:
    findings: list[dict[str, Any]] = []
    mem_pct = float(facts.get("mem_pct") or 0)
    cpu = float(facts.get("cpu") or 0)
    enabled = facts.get("startup_enabled") or []
    uptime_days = float(facts.get("uptime") or 0) / 86400.0
    score = 100.0
    if mem_pct >= 92:
        score -= 45
    elif mem_pct >= 82:
        score -= 30
    elif mem_pct >= 70:
        score -= 12
    if cpu >= 90:
        score -= 25
    elif cpu >= 70:
        score -= 12
    if len(enabled) > 8:
        score -= 18
    elif len(enabled) > 4:
        score -= 9
    if uptime_days >= 7:
        score -= 10
    elif uptime_days >= 3:
        score -= 5
    if pending_reboot:
        score -= 8
    if power and ("power saver" in power.lower() or "economiseur" in power.lower()):
        score -= 8
    score = _clamp(score)
    issues = 0
    top_mem = facts.get("top_mem") or []
    if mem_pct >= 82:
        issues += 1
        hogs = ", ".join(f"{p['name']} ({p['mem_percent']:.0f}%)" for p in top_mem[:2] if p.get("name"))
        findings.append(
            _finding(
                "speed",
                "bad" if mem_pct >= 92 else "warn",
                f"Memory is {mem_pct:.0f}% full",
                f"Biggest users right now: {hogs or 'not clear'}. Close what you are not using before buying more RAM.",
                "Why is my PC slow?",
                "Why is my PC slow?",
            )
        )
    if len(enabled) > 4:
        issues += 1
        names = ", ".join(str(n) for n in enabled[:5])
        more = f" and {len(enabled) - 5} more" if len(enabled) > 5 else ""
        findings.append(
            _finding(
                "speed",
                "warn",
                f"{len(enabled)} apps start with Windows",
                f"Switched on: {names}{more}. Each one takes boot time and memory. You can turn off the ones you do not need.",
                "Show startup apps",
                "Show startup apps",
            )
        )
    if uptime_days >= 3:
        issues += 1
        findings.append(
            _finding(
                "speed",
                "warn" if uptime_days >= 7 else "good",
                f"The PC has been on for {fmt_uptime(facts.get('uptime'))}",
                "A restart clears leaked memory, finishes pending updates and usually feels faster. Save your work and restart when convenient.",
            )
        )
    if pending_reboot:
        issues += 1
        findings.append(_finding("speed", "warn", "A restart is pending", "Windows has updates or file changes waiting for a reboot."))
    if power and ("power saver" in power.lower() or "economiseur" in power.lower()):
        issues += 1
        findings.append(_finding("speed", "warn", "Power Saver is the active plan", "It slows the CPU on purpose. Switch to Balanced or Performance in Power settings when you are plugged in."))
    if issues == 0:
        findings.append(
            _finding(
                "speed",
                "good",
                "No obvious speed drag right now",
                f"CPU {cpu:.0f}%, memory {mem_pct:.0f}% used, {len(enabled)} startup apps on, power plan: {power or 'unknown'}.",
            )
        )
    return score, findings


def _startup_area(facts: dict[str, Any]) -> tuple[float, list[dict[str, Any]]]:
    findings: list[dict[str, Any]] = []
    enabled = facts.get("startup_enabled") or []
    n = len(enabled)
    if n <= 2:
        score = 100.0
    elif n <= 4:
        score = 90.0
    elif n <= 6:
        score = 75.0
    elif n <= 8:
        score = 62.0
    else:
        score = 45.0
    if n == 0:
        findings.append(_finding("startup", "good", "No startup apps are switched on", f"{facts.get('startup_count', 0)} entries exist, all disabled."))
    elif n <= 4:
        findings.append(_finding("startup", "good", f"Startup list is lean ({n} on)", "Starting with Windows: " + ", ".join(str(x) for x in enabled) + "."))
    else:
        names = ", ".join(str(x) for x in enabled[:6]) + (f" and {n - 6} more" if n > 6 else "")
        findings.append(
            _finding(
                "startup",
                "warn",
                f"{n} apps launch with Windows",
                f"On: {names}. Ask me to disable one by name, for example: disable Steam at startup.",
                "Show startup apps",
                "Show startup apps",
            )
        )
    return score, findings


def _security_area(sec: dict[str, Any]) -> tuple[float, list[dict[str, Any]]]:
    findings: list[dict[str, Any]] = []
    s = 0.0
    d = sec.get("defender") if isinstance(sec.get("defender"), dict) else None
    if sec.get("error") or not d:
        findings.append(_finding("security", "warn", "Defender status could not be read", "PowerShell did not return Microsoft Defender status. Open Windows Security to check it yourself."))
    else:
        rtp = bool(d.get("rtp"))
        av = bool(d.get("av"))
        sig_age = d.get("sig_age") if isinstance(d.get("sig_age"), (int, float)) else None
        if rtp:
            s += 35
            if sig_age is not None and sig_age > 7:
                s -= 5
            findings.append(
                _finding(
                    "security",
                    "warn" if sig_age is not None and sig_age > 7 else "good",
                    "Defender real-time protection is " + ("on" if sig_age is None or sig_age <= 7 else "on, signatures are old"),
                    f"Signatures are {sig_age if sig_age is not None else '?'} days old"
                    + (f"; last quick scan {d.get('quick_age')} days ago." if d.get("quick_age") is not None else "."),
                )
            )
        elif av:
            s += 15
            findings.append(_finding("security", "warn", "Defender real-time protection is off", "Antivirus is installed but real-time protection is disabled. Turn it on in Windows Security → Virus & threat protection."))
        else:
            findings.append(_finding("security", "bad", "Microsoft Defender looks disabled", "Antivirus and real-time protection are off. Open Windows Security and turn them on, or install a trusted antivirus."))
    fw = sec.get("firewall") or []
    off = [p["name"] for p in fw if not p.get("enabled")]
    if fw and not off:
        s += 25
        findings.append(_finding("security", "good", "Firewall is on for every profile", "Domain, Private and Public networks are all protected."))
    elif fw:
        s += 25 if len(off) == 0 else 10
        findings.append(
            _finding(
                "security",
                "bad",
                f"Firewall is off for {', '.join(off)}",
                "Open Windows Security → Firewall & network protection and switch it on for each profile. A standard user cannot flip it from Sahri.",
            )
        )
    else:
        findings.append(_finding("security", "warn", "Firewall status could not be read", "Windows did not report firewall profiles."))
    uac = sec.get("uac")
    if uac is True:
        s += 18
    elif uac is False:
        findings.append(_finding("security", "bad", "User Account Control is off", "UAC is the prompt that stops apps from changing Windows silently. Turn it back on in Control Panel → User Accounts → Change User Account Control settings."))
    sb = sec.get("secure_boot")
    if sb is True:
        s += 7
    elif sb is None:
        s += 3
        findings.append(_finding("security", "good", "Secure Boot: not checked", "Confirming Secure Boot needs administrator rights; it is not a sign of a problem."))
    else:
        findings.append(_finding("security", "warn", "Secure Boot is off", "Secure Boot protects the boot loader. It is enabled in the motherboard firmware settings (UEFI)."))
    bl = str(sec.get("bitlocker") or "").lower()
    if bl in ("on", "1", "true"):
        s += 10
        findings.append(_finding("security", "good", "BitLocker is on for the system drive", "If the laptop is lost or stolen, the files stay unreadable."))
    elif sec.get("bitlocker") is None:
        s += 4
    else:
        findings.append(_finding("security", "warn", "BitLocker is off", "Drive encryption is off on the system drive. Turn it on in Settings → Privacy & security → Device encryption, and keep the recovery key somewhere safe."))
    hf = sec.get("hotfix") if isinstance(sec.get("hotfix"), dict) else {}
    hf_age = None
    if hf.get("date"):
        try:
            hf_age = (time.time() - time.mktime(time.strptime(str(hf["date"]), "%Y-%m-%d"))) / 86400.0
        except Exception:
            hf_age = None
    if hf_age is not None and hf_age <= 45:
        s += 5
    elif hf.get("id"):
        s += 2
        findings.append(_finding("security", "warn", "The last hotfix is more than 45 days old", f"{hf.get('id')} was installed on {hf.get('date')}. Check Windows Update for newer patches."))
    else:
        findings.append(_finding("security", "warn", "No recent hotfix was found", "Windows did not report an installed update. Check Windows Update."))
    if sec.get("pending_reboot"):
        s -= 5
        findings.append(_finding("security", "warn", "Security updates are waiting for a restart", str(sec.get("pending_reason") or "A restart is pending.")))
    devices = sec.get("devices") or []
    if devices:
        s -= min(12, 6 * len(devices))
        names = ", ".join(str(x.get("name") or x.get("class") or "device") for x in devices[:3])
        findings.append(_finding("security", "warn", f"{len(devices)} device(s) report a problem", f"Device Manager shows an error on: {names}. A missing driver can be harmless or can disable hardware."))
    return _clamp(s), findings


def _software_area(ess: list[dict[str, Any]]) -> tuple[float, float, list[dict[str, Any]]]:
    count_ess = [e for e in ess if not e["optional"]]
    missing = [e for e in count_ess if not e["installed"]]
    hits = len(count_ess) - len(missing)
    score = float(min(100, 30 + 10 * hits))
    findings: list[dict[str, Any]] = []
    if missing:
        names = ", ".join(e["label"].lower() for e in missing[:4]) + (f" and {len(missing) - 4} more" if len(missing) > 4 else "")
        findings.append(
            _finding(
                "software",
                "warn",
                f"{len(missing)} of {len(count_ess)} essentials are missing",
                f"No {names}. Ask me what's missing for the full list and what I would install.",
                "What's missing on this PC?",
                "What's missing on this PC?",
            )
        )
    else:
        findings.append(_finding("software", "good", "The everyday essentials are covered", f"All {len(count_ess)} essentials matched an installed program."))
    return score, hits / max(1, len(count_ess)), findings


def _cleanup_area(cat_results: list[dict[str, Any]], admin: bool, access: str) -> tuple[float, dict[str, Any], list[dict[str, Any]]]:
    findings: list[dict[str, Any]] = []
    cats = {c["id"]: c for c in cleaner.categories()}
    junk_cats: list[dict[str, Any]] = []
    for row in cat_results or []:
        cid = str(row.get("id"))
        cat = cats.get(cid) or {"name": cid, "group": "", "risk": "Safe", "admin": False}
        usable = (cid != "recycle_bin") and not (cat.get("admin") and not admin) and RISK_RANK.get(cat.get("risk") or "Safe", 0) <= 1
        junk_cats.append(
            {
                "id": cid,
                "name": cat.get("name") or cid,
                "short": SHORT.get(cid, cat.get("name") or cid),
                "group": cat.get("group") or "",
                "risk": cat.get("risk") or "Safe",
                "admin": bool(cat.get("admin")),
                "usable": usable,
                "bytes": int(row.get("bytes") or 0),
                "files": int(row.get("files") or 0),
            }
        )
    junk_cats.sort(key=lambda c: c["bytes"], reverse=True)
    safe_picks = _pick_clean(cat_results, "safe", 50)
    cache_picks = _pick_clean(cat_results, "caches", 50)
    deep_picks = _pick_clean(cat_results, "deep", 50)
    total = sum(c["bytes"] for c in junk_cats)
    junk = {
        "total": total,
        "safe": sum(p["bytes"] for p in safe_picks),
        "caches": sum(p["bytes"] for p in cache_picks),
        "deep": sum(p["bytes"] for p in deep_picks),
        "count": sum(1 for c in junk_cats if c["bytes"] > 0),
        "cats": junk_cats,
    }
    if total < 0.5 * 1024**3:
        score = 100.0
    elif total < 2 * 1024**3:
        score = 92.0
    elif total < 5 * 1024**3:
        score = 80.0
    elif total < 10 * 1024**3:
        score = 65.0
    elif total < 20 * 1024**3:
        score = 48.0
    else:
        score = 32.0
    if total >= 0.5 * 1024**3:
        fix = ("Clean safe junk", "Clean safe junk") if junk["safe"] > 0 else (None, None)
        detail = f"{fmt_bytes(junk['safe'])} of that is in the safest categories, {fmt_bytes(junk['deep'])} at rebuild/re-download cost. Recycle Bin is never part of my plans."
        findings.append(
            _finding(
                "cleanup",
                "bad" if total >= 20 * 1024**3 else "warn",
                f"{fmt_bytes(total)} of junk and caches can be cleared",
                detail,
                *fix,
            )
        )
    else:
        findings.append(_finding("cleanup", "good", "Junk is under control", f"Only {fmt_bytes(total)} sits in the whitelisted temp and cache categories."))
    return score, junk, findings


# ----------------------------------------------------------------------------- the audit job
def run_audit(job: Any, purpose: str = "full", mode: str = "full", auto: bool = False) -> dict[str, Any]:
    """Full PC checkup on real data. Also used by 'what can I clean' to measure first, then plan."""
    started = time.time()
    global _LAST_AUDIT
    purpose = purpose if purpose in ("full", "clean") else "full"
    mode = mode if mode in ("safe", "caches", "deep") else "full"

    job.set_progress(stage="Checking Windows security")
    sec = security()
    job.set_progress(stage="Reading installed software and folders")
    apps = software()
    ess = essentials_payload(apps)
    ext = extras()
    power = power_plan()
    facts = quick_facts()
    admin = bool(facts.get("admin"))

    job.set_progress(stage="Measuring junk and caches inside the whitelist")
    scan = cleaner.scan(job, [], 0)
    cat_results = scan.get("categories") if isinstance(scan, dict) else []
    job.set_progress(stage="Scoring what I found")

    findings: list[dict[str, Any]] = []
    scores: dict[str, float] = {}

    s_storage, f_storage = _storage_area(facts)
    scores["storage"] = s_storage
    findings += f_storage

    s_speed, f_speed = _speed_area(facts, power, bool(sec.get("pending_reboot")))
    scores["speed"] = s_speed
    findings += f_speed

    s_startup, f_startup = _startup_area(facts)
    scores["startup"] = s_startup
    findings += f_startup

    s_security, f_security = _security_area(sec)
    scores["security"] = s_security
    findings += f_security

    s_software, _ratio, f_software = _software_area(ess)
    scores["software"] = s_software
    findings += f_software

    s_cleanup, junk, f_cleanup = _cleanup_area(cat_results, admin, _ACCESS)
    scores["cleanup"] = s_cleanup
    findings += f_cleanup

    areas = [
        {"id": aid, "label": label, "weight": weight, "score": int(round(scores[aid])), "tone": _area_tone(scores[aid])}
        for aid, label, weight in _AREAS
    ]
    overall = int(round(sum(scores[aid] * weight for aid, _label, weight in _AREAS)))
    tone, grade = _tone_for(overall)

    issues = sorted([a for a in areas if a["tone"] in ("bad", "warn")], key=lambda a: a["score"])
    names = ", ".join(a["label"].lower() for a in issues[:3])
    if tone == "good":
        verdict = "This PC is in good shape. Nothing urgent came up."
    elif tone == "ok":
        verdict = "Mostly fine. A few things are worth fixing" + (f" — start with {names}." if names else ".")
    elif tone == "warn":
        verdict = "Needs attention" + (f" in {names}." if names else ".")
    else:
        verdict = "Needs work" + (f" — focus on {names} first." if names else ".")
    if any(a["id"] == "cleanup" for a in issues):
        verdict += f" You can clear {fmt_bytes(junk['total'])} of junk and caches from the whitelist."

    ordered = sorted(findings, key=lambda f: _TONE_ORDER.get(f["tone"], 3))
    findings_public = ordered[:10]

    disk = facts.get("sysdisk") or {}
    result: dict[str, Any] = {
        "ts": time.time(),
        "purpose": purpose,
        "mode": mode,
        "score": overall,
        "grade": grade,
        "tone": tone,
        "verdict": verdict,
        "areas": areas,
        "findings": findings_public,
        "duration": round(time.time() - started, 1),
        "highlights": {
            "junk_total": junk["total"],
            "junk_safe": junk["safe"],
            "junk_deep": junk["deep"],
            "apps": len(apps),
            "essentials_missing": [e["label"] for e in ess if not e["optional"] and not e["installed"]],
            "essentials_hits": sum(1 for e in ess if not e["optional"] and e["installed"]),
            "disk_free_pct": disk.get("free_pct"),
            "disk_free": disk.get("free"),
            "mem_pct": facts.get("mem_pct"),
            "startup_on": len(facts.get("startup_enabled") or []),
            "admin": admin,
        },
        "essentials": ess,
        "junk": junk,
        "extras": ext,
        "security": sec,
        "power": power,
        "boot": {"uptime": facts.get("uptime"), "cpu": facts.get("cpu"), "mem_pct": facts.get("mem_pct")},
        "plan": None,
        "note": None,
    }

    if purpose == "clean":
        picks = _pick_clean(cat_results, mode if mode in ("safe", "caches", "deep") else "safe", 6)
        if picks:
            plan, refused = _make_clean_plan(picks, mode if mode in ("safe", "caches", "deep") else "safe", origin="audit", allow_auto=bool(auto))
            result["plan"] = plan
            if refused:
                result["note"] = "Access is set to Observe, so I only measured. Nothing was cleaned. Switch to Ask me to get a plan you can approve."
            elif plan and plan.get("state") == "pending":
                result["note"] = "Review the plan below. Press Approve or type ey to run it, or le to decline."
        else:
            result["note"] = "Nothing in the whitelist needs cleaning right now. Recycle Bin is never included in my plans."

    with _LOCK:
        _LAST_AUDIT = result
    return result


# ----------------------------------------------------------------------------- access + plans
def _access_label(level: str | None = None) -> str:
    lvl = level or _ACCESS
    return (ACCESS_LEVELS.get(lvl) or {}).get("label", lvl)


def _set_access(level: str) -> tuple[bool, str]:
    global _ACCESS, _PENDING_ID, _LAST_CANCELLED
    level = str(level or "").strip().lower()
    if level not in ACCESS_LEVELS:
        return False, "Unknown access level. Use observe, ask or auto."
    with _LOCK:
        _ACCESS = level
        cancelled = False
        if level == "observe":
            pending = _active_pending()
            if pending is not None:
                pending["state"] = "cancelled"
                _PENDING_ID = None
                _LAST_CANCELLED = pending["id"]
                cancelled = True
        info = ACCESS_LEVELS[level]
        msg = f"Access is now {info['label']}. {info['desc']}"
        if cancelled:
            msg += " Your pending plan was cancelled, because Observe never changes anything."
        msg += " This choice resets to Ask me when Sahri restarts."
    return True, msg


def _make_plan(
    action: str,
    title: str,
    summary: str,
    steps: list[dict[str, str]],
    params: dict[str, Any],
    risk: str = "low",
    origin: str = "chat",
    allow_auto: bool = True,
) -> tuple[dict[str, Any] | None, bool]:
    """Create a plan. Returns (public plan or None, refused in Observe).

    In Trusted mode a low-risk plan runs immediately; anything else waits as the single pending plan
    and replaces any older pending one.
    """
    global _PENDING_ID
    with _LOCK:
        if _ACCESS == "observe":
            return None, True
        now = time.time()
        plan: dict[str, Any] = {
            "id": uuid.uuid4().hex[:10],
            "action": action,
            "title": title,
            "summary": summary,
            "risk": risk,
            "steps": steps,
            "params": params,
            "created": now,
            "expires": now + PLAN_TTL,
            "state": "pending",
            "origin": origin,
        }
        _PLANS[plan["id"]] = plan
        if allow_auto and _ACCESS == "auto" and risk == "low":
            plan["auto"] = True
            _run_plan(plan, via="auto")
        else:
            old = _active_pending()
            if old is not None and old["id"] != plan["id"]:
                old["state"] = "replaced"
            _PENDING_ID = plan["id"]
        _prune_plans()
        return _public_plan(plan), False


def _make_clean_plan(
    picks: list[dict[str, Any]],
    mode: str = "safe",
    origin: str = "chat",
    allow_auto: bool = True,
) -> tuple[dict[str, Any] | None, bool]:
    mode = mode if mode in ("safe", "caches", "deep") else "safe"
    total = sum(int(p.get("bytes") or 0) for p in picks)
    titles = {"safe": "Clean safe junk", "caches": "Clean temp and caches", "deep": "Deep clean inside the whitelist"}
    risk = "medium" if mode == "deep" else "low"
    title = f"{titles[mode]} — {fmt_bytes(total)}"
    steps = _clean_steps(picks)
    summary = _clean_summary(picks, mode)
    params = {"ids": [p["id"] for p in picks], "mode": mode, "bytes": total}
    return _make_plan("clean", title, summary, steps, params, risk=risk, origin=origin, allow_auto=allow_auto)


def _public_clean_result(plan_id: str) -> dict[str, Any] | None:
    with _LOCK:
        plan = _PLANS.get(plan_id)
        return _public_plan(plan) if plan else None


def _execute(plan: dict[str, Any]) -> tuple[list[dict[str, Any]], bool, str | None, str | None]:
    """Run one plan. Returns (results, ok_all, error_text, ok_text)."""
    action = plan.get("action")
    params = plan.get("params") or {}
    if action == "clean":
        raw_ids = [str(i) for i in (params.get("ids") or []) if isinstance(i, str)]
        try:
            cats = {c["id"]: c for c in cleaner.categories()}
            admin = bool(winutil.is_admin())
        except Exception as exc:
            return [], False, f"The cleaner whitelist could not be read: {exc}", None
        safe_ids: list[str] = []
        for cid in raw_ids:
            cat = cats.get(cid)
            if not cat or cid == "recycle_bin":
                continue
            if cat.get("admin") and not admin:
                continue
            if RISK_RANK.get(cat.get("risk") or "Safe", 0) > 1:
                continue
            safe_ids.append(cid)
        safe_ids = list(dict.fromkeys(safe_ids))
        if not safe_ids:
            return [], False, "None of the planned categories can be cleaned right now. They may need administrator rights or no longer exist.", None
        fn = _executor("clean")
        if fn is None:
            return [], False, "The cleaner is not available in this build.", None
        try:
            res = fn(safe_ids, [], 0) or {}
        except Exception as exc:
            return [], False, f"The cleaner stopped: {type(exc).__name__}: {exc}", None
        freed = int(res.get("freed") or 0)
        deleted = int(res.get("deleted") or 0)
        skipped = int(res.get("skipped") or 0)
        names = ", ".join(SHORT.get(i, i) for i in safe_ids)
        ok = freed > 0 or deleted > 0
        if not ok:
            return [{"label": "Clean whitelisted categories", "ok": False, "detail": "Nothing was freed."}], False, "Nothing could be freed. Those categories may already be empty or locked by open apps.", None
        detail = f"Freed {fmt_bytes(freed)} · {deleted:,} items removed · {skipped:,} skipped because in use"
        ok_text = f"Freed {fmt_bytes(freed)} across {len(safe_ids)} categories ({names}). {skipped:,} items in use were skipped."
        return [{"label": "Clean whitelisted categories", "ok": True, "detail": detail}], True, None, ok_text

    if action == "flush_dns":
        fn = _executor("flush_dns")
        if fn is None:
            return [], False, "DNS flush is not available in this build.", None
        try:
            ok, msg = fn()
        except Exception as exc:
            return [], False, f"DNS flush failed: {type(exc).__name__}: {exc}", None
        msg = str(msg or "")
        if ok:
            return [{"label": "Flush the DNS cache", "ok": True, "detail": msg or "DNS cache flushed."}], True, None, msg or "DNS cache flushed."
        low = msg.lower()
        err = f"Windows refused it: {msg or 'unknown error'}."
        if "elevation" in low or "admin" in low or "privilege" in low:
            err += " Nothing harmful happened. Start Sahri as administrator (Sahri.exe or Sahri.bat) if you want this action to work."
        else:
            err += " Nothing harmful happened."
        return [{"label": "Flush the DNS cache", "ok": False, "detail": msg or "Refused"}], False, err, None

    if action == "win_tool":
        tool_id = str(params.get("tool") or "")
        label = str(params.get("label") or tool_id)
        fn = _executor("win_tool")
        if fn is None:
            return [], False, "Opening Windows tools is not available in this build.", None
        try:
            ok, msg = fn(tool_id)
        except Exception as exc:
            return [], False, f"The tool could not be opened: {type(exc).__name__}: {exc}", None
        if ok:
            return [{"label": f"Open {label}", "ok": True, "detail": str(msg or f"Opened {label}")}], True, None, str(msg or f"Opened {label}")
        return [{"label": f"Open {label}", "ok": False, "detail": str(msg or "Failed")}], False, f"The tool could not be opened: {msg}.", None

    if action == "open_folder":
        path = str(params.get("path") or "")
        label = str(params.get("label") or "folder")
        fn = _executor("open_folder")
        if fn is None:
            return [], False, "Opening folders is not available in this build.", None
        try:
            ok = bool(fn(path))
        except Exception:
            ok = False
        if ok:
            msg = f"Opened the {label} folder."
            return [{"label": f"Open {label}", "ok": True, "detail": msg}], True, None, msg
        return [{"label": f"Open {label}", "ok": False, "detail": "Folder not found"}], False, f"Windows could not open {path}. It may have been moved or deleted.", None

    if action == "startup":
        item_id = str(params.get("item_id") or "")
        name = str(params.get("name") or "That app")
        enable = bool(params.get("enabled"))
        fn = _executor("startup")
        if fn is None:
            return [], False, "Startup changes are not available in this build.", None
        try:
            res = fn(item_id, enable) or {}
        except Exception as exc:
            return [], False, f"The startup change failed: {type(exc).__name__}: {exc}", None
        if res.get("ok"):
            msg = f"{name} is now {'switched on' if enable else 'switched off'} at startup. You can turn it back on any time from this chat or the Startup page."
            return [{"label": f"{'Enable' if enable else 'Disable'} {name} at startup", "ok": True, "detail": msg}], True, None, msg
        return [{"label": f"Change {name} at startup", "ok": False, "detail": str(res.get("error") or "Refused")}], False, str(res.get("error") or "Windows refused the change.") + " Nothing was changed.", None

    return [], False, "Unknown plan action.", None


def _run_plan(plan: dict[str, Any], via: str = "approved") -> tuple[bool, str | None]:
    results, ok_all, err, ok_text = _execute(plan)
    plan["decided"] = time.time()
    plan["results"] = results
    plan["ok"] = ok_all
    plan["via"] = via
    plan["state"] = "approved" if ok_all else "failed"
    plan["result_text"] = ok_text if ok_all else (err or "The action did not complete.")
    _add_journal("plan_auto" if via == "auto" else "plan_approved", plan["title"], ok_all, plan["result_text"])
    if plan.get("action") == "clean" and ok_all:
        global _LAST_AUDIT
        with _LOCK:
            _LAST_AUDIT = None
    return ok_all, (None if ok_all else plan["result_text"])


_STATE_ERRORS = {
    "approved": "That plan was already approved and ran once.",
    "failed": "That plan already ran and failed. Ask me again if you want a fresh one.",
    "declined": "That plan was already declined.",
    "expired": "That plan expired. Ask me again and I'll make a fresh one.",
    "replaced": "A newer plan replaced that one. Answer the latest plan instead.",
    "cancelled": "That plan was cancelled when access changed to Observe.",
}


def decide(plan_id: str, approve: bool) -> dict[str, Any]:
    """Approve or decline one pending plan. Single use; stale plans answer ok=False without raising."""
    global _PENDING_ID
    with _LOCK:
        plan = _PLANS.get(str(plan_id or ""))
        if plan is None:
            return {"ok": False, "error": "That plan no longer exists. Ask me again and I'll make a fresh one."}
        if plan.get("state") == "pending" and (plan.get("expires") or 0) <= time.time():
            plan["state"] = "expired"
            if _PENDING_ID == plan["id"]:
                _PENDING_ID = None
        if plan.get("state") != "pending":
            return {"ok": False, "error": _STATE_ERRORS.get(plan.get("state"), "That plan is no longer waiting for an answer."), "plan": _public_plan(plan)}
        if not approve:
            plan["state"] = "declined"
            plan["decided"] = time.time()
            plan["ok"] = True
            plan["result_text"] = "Declined. Nothing was changed."
            if _PENDING_ID == plan["id"]:
                _PENDING_ID = None
            _add_journal("plan_declined", plan["title"], True, "Declined — nothing was changed")
            return {"ok": True, "approve": False, "executed": False, "plan": _public_plan(plan), "results": [], "message": "Declined. Nothing was changed.", "error": None}
        if _ACCESS == "observe":
            return {"ok": False, "error": "Access is set to Observe, so I can't run changes. Switch to Ask me or Trusted first.", "plan": _public_plan(plan)}
        if _PENDING_ID == plan["id"]:
            _PENDING_ID = None
        ok_all, err = _run_plan(plan, via="approved")
        return {
            "ok": True,
            "approve": True,
            "executed": bool(ok_all),
            "plan": _public_plan(plan),
            "results": plan.get("results") or [],
            "message": plan.get("result_text") or "",
            "error": err,
        }


# ----------------------------------------------------------------------------- state + greeting
def greeting_payload() -> dict[str, Any]:
    facts = quick_facts()
    disk = facts.get("sysdisk") or {}
    free_pct = float(disk.get("free_pct") or 0)
    readout = []
    if disk:
        readout.append({"k": f"Drive {disk.get('mount')} free", "v": f"{fmt_bytes(disk.get('free'))} ({free_pct:.0f}%)", "tone": "bad" if free_pct < 10 else ("warn" if free_pct < 15 else "good")})
    readout.append({"k": "Memory in use", "v": f"{facts.get('mem_pct', 0):.0f}% of {fmt_bytes(facts.get('mem_total'))}", "tone": "bad" if float(facts.get("mem_pct") or 0) >= 90 else "plain"})
    readout.append({"k": "CPU load", "v": f"{facts.get('cpu', 0):.0f}%", "tone": "plain"})
    bat = facts.get("battery")
    if bat:
        readout.append({"k": "Battery", "v": f"{bat['percent']}% · {'plugged in' if bat['plugged'] else 'on battery'}", "tone": "good" if bat["plugged"] or bat["percent"] >= 30 else "warn"})
    else:
        readout.append({"k": "Uptime", "v": fmt_uptime(facts.get("uptime")), "tone": "plain"})
    reply = (
        "Aslema. I'm Sahri Agent, your local PC assistant. I read this machine directly and tell you what's missing, "
        "what's extra, what's slowing it down and what can be cleaned. Nothing leaves this PC and there is no cloud AI behind me."
    )
    return _msg("greeting", reply, readout=readout, chips=STARTER_CHIPS)


def state_payload() -> dict[str, Any]:
    with _LOCK:
        _active_pending()
        pending = _public_plan(_PLANS[_PENDING_ID]) if _PENDING_ID and _PENDING_ID in _PLANS else None
        access = _ACCESS
        audit = _LAST_AUDIT
        cancelled = _public_plan(_PLANS[_LAST_CANCELLED]) if _LAST_CANCELLED and _LAST_CANCELLED in _PLANS else None
    return {
        "access": access,
        "access_levels": [ACCESS_LEVELS[k] for k in _ACCESS_ORDER],
        "pending": pending,
        "cancelled": cancelled,
        "audit": audit,
        "journal": journal_payload(),
        "greeting": greeting_payload(),
        "plan_ttl": PLAN_TTL,
        "access_note": "Access lives in server memory and resets to Ask me when Sahri restarts.",
    }


# ----------------------------------------------------------------------------- message helpers
def _msg(
    intent: str,
    reply: str,
    readout: list[dict[str, Any]] | None = None,
    plan: dict[str, Any] | None = None,
    chips: list[dict[str, Any]] | None = None,
    audit: dict[str, str] | None = None,
    results: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "intent": intent,
        "reply": reply,
        "readout": readout or [],
        "plan": plan,
        "chips": chips or [],
        "audit": audit,
        "results": results or [],
    }


_OBSERVE_REFUSAL = (
    "My access is set to Observe, so I can only read, measure and suggest. I did not prepare or run any change. "
    "Switch to Ask me to approve changes one at a time, or Trusted to let safe tidying run straight away."
)
_OBSERVE_CHIPS = _chips(("Switch to Ask me", "Switch to Ask me"), ("Run a full checkup", "Run a full checkup"))

_PENDING_TAIL = (
    "Review the plan below. Press Approve or type ey to run it; press No thanks or type le to decline. "
    "It works once and expires in 10 minutes."
)


def _plan_reply(
    intent: str,
    intro: str,
    plan: dict[str, Any] | None,
    refused: bool,
    pending_chips: list[dict[str, Any]] | None = None,
    after_chips: list[dict[str, Any]] | None = None,
    note: str = "",
) -> dict[str, Any]:
    if refused:
        return _msg(intent, _OBSERVE_REFUSAL, chips=_OBSERVE_CHIPS)
    if plan is None:
        return _msg(intent, "I couldn't build a plan for that.", chips=STARTER_CHIPS)
    state = plan.get("state")
    if state == "pending":
        reply = intro
        if note:
            reply += "\n\n" + note
        reply += "\n\n" + _PENDING_TAIL
        return _msg(intent, reply, plan=plan, chips=pending_chips or [{"label": "No thanks", "send": "No thanks"}])
    if state == "approved":
        details = "\n".join(f"- {r['detail']}" for r in (plan.get("results") or []) if r.get("detail"))
        reply = intro + " Trusted mode ran it straight away.\n\n" + (details or str(plan.get("result_text") or ""))
        return _msg(intent, reply, plan=plan, chips=after_chips or [CHIP_CHECKUP, CHIP_SUGGEST], results=plan.get("results"))
    reply = intro + " I tried to run it straight away, but Windows refused.\n\n" + str(plan.get("result_text") or "Nothing was changed.")
    return _msg(intent, reply, plan=plan, chips=after_chips or [CHIP_SUGGEST, CHIP_HELP], results=plan.get("results"))


# ----------------------------------------------------------------------------- yes / no detection
_APPROVE_WORDS = {
    "ey", "ay", "eyy", "ayi", "yes", "yep", "yeah", "yup", "oui", "ouais", "ok", "okay", "okey",
    "daccord", "accord", "valid", "valide", "confirme", "confirmer", "go", "yalla", "yallah",
    "a3mel", "a3melha", "3mel", "3melha", "approved", "approve", "proceed", "sure", "amen",
}
_APPROVE_FILLER = {
    "please", "si", "go", "ahead", "do", "it", "clean", "now", "then", "sahri", "ya", "bro", "khoya",
    "i", "trust", "you", "lets", "let", "s", "launch", "run", "d", "accord", "bien", "sur", "tres",
    "eh", "3aychek", "merci", "thanks", "thank", "a3mel", "a3melha", "3mel", "3melha", "yalla", "yallah",
    "yes", "ey", "ay", "ok", "okay", "flush", "dns", "open", "them", "those", "the", "safe", "junk",
    "caches", "cache", "temp", "files", "and", "all", "on", "my", "pc", "cleaner", "right", "away",
}
_APPROVE_PHRASES = {
    "go ahead", "do it", "i trust you", "d accord", "let s do it", "lets do it", "clean it", "run it",
    "approve it", "i agree", "bien sur", "vas y", "c est bon", "ca marche", "yalla a3mel",
}
_DENY_WORDS = {
    "le", "la", "no", "non", "nope", "nah", "cancel", "stop", "later", "ba3ed", "baad", "refuse",
    "decline", "reject", "niet", "annule", "annuler", "arrete", "wa9ef", "9if",
}
_DENY_FILLER = {
    "thanks", "thank", "you", "merci", "please", "for", "now", "shokran", "chokran", "sahri", "khoya",
    "bro", "ya", "not", "dont", "do", "it", "never", "no", "le", "la", "ba3ed", "later", "stop",
    "cancel", "3aychek", "t7ayeti", "wait", "not", "now",
}
_DENY_PHRASES = {
    "no thanks", "no thank you", "not now", "not yet", "leave it", "dont do it", "do not do it",
    "le la", "non merci", "pas maintenant", "la ba3ed", "le ba3ed", "mouch taw", "ba3ed chwaya",
}


def _is_approve(text: str) -> bool:
    n = _norm(text)
    toks = _tokens(n)
    if not toks or len(toks) > 5:
        return False
    if n in _APPROVE_PHRASES:
        return True
    if toks[0] not in _APPROVE_WORDS:
        return False
    return all(t in _APPROVE_WORDS or t in _APPROVE_FILLER for t in toks[1:])


def _is_deny(text: str) -> bool:
    n = _norm(text)
    toks = _tokens(n)
    if not toks or len(toks) > 4:
        return False
    if n in _DENY_PHRASES:
        return True
    if len(toks) == 1:
        return toks[0] in _DENY_WORDS
    return toks[0] in _DENY_WORDS and all(t in _DENY_WORDS or t in _DENY_FILLER for t in toks[1:])


def _decision_reply(approve: bool) -> dict[str, Any]:
    with _LOCK:
        pending = _active_pending()
        pending_id = pending["id"] if pending else None
    if pending_id is None:
        reply = "Nothing is waiting for your approval right now. Ask for a checkup or tell me what to clean, and I'll make a plan when something needs a decision."
        return _msg("no_pending", reply, chips=STARTER_CHIPS)
    res = decide(pending_id, approve)
    plan = res.get("plan")
    if not res.get("ok"):
        return _msg("plan_stale", str(res.get("error") or "That plan is no longer waiting for an answer."), plan=plan, chips=STARTER_CHIPS)
    if not approve:
        return _msg("plan_declined", "No problem. I left everything as it was, nothing was changed.", plan=plan, chips=[CHIP_SUGGEST, CHIP_CHECKUP])
    if res.get("executed"):
        if plan and plan.get("action") == "clean":
            bullets = "\n".join(f"- {r['detail']}" for r in (res.get("results") or []) if r.get("detail"))
            reply = "Done. " + str(res.get("message") or "")
            if bullets:
                reply += "\n\n" + bullets
        else:
            reply = "Done. " + str(res.get("message") or "")
        return _msg("plan_approved", reply, plan=plan, chips=[CHIP_CHECKUP, CHIP_SUGGEST], results=res.get("results"))
    return _msg("plan_failed", str(res.get("error") or res.get("message") or "The action did not complete."), plan=plan, chips=[CHIP_SUGGEST, CHIP_HELP])


# ----------------------------------------------------------------------------- access by chat
_ACCESS_PATTERNS = (
    ("observe", r"\b(observe|observer|observation|read only|readonly|lecture seule|chouf w bas)\b"),
    ("auto", r"\b(trusted|trust|autopilot|automatic|automatique|auto|auto mode|mode auto|access auto|full access|acces total|acces complet|acces full|full acces)\b"),
    ("ask", r"\b(ask me|ask mode|mode ask|access ask|acces ask|demande moi|demander avant|confirm each|confirm every)\b"),
)


def _match_access(text: str) -> str | None:
    n = _norm(text)
    toks = _tokens(n)
    if not toks or len(toks) > 8:
        return None
    if n in ("auto", "trusted", "observe", "ask me", "ask"):
        return {"auto": "auto", "trusted": "auto", "observe": "observe", "ask me": "ask", "ask": "ask"}[n]
    if not re.search(r"\b(switch|change|set|mode|access|acces|passe|baddel|active|enable|use|give|put|trusted|observe|autopilot|read only|readonly)\b", n):
        return None
    for level, pat in _ACCESS_PATTERNS:
        if re.search(pat, n):
            return level
    return None


def _access_reply(level: str) -> dict[str, Any]:
    ok, message = _set_access(level)
    if not ok:
        return _msg("access", message, chips=STARTER_CHIPS)
    return _msg(
        "access",
        message + " Tell me what to check, or ask me to clean safe junk, and I'll use the new level.",
        chips=_chips(("Run a full checkup", "Run a full checkup"), ("What can I clean?", "What can I clean?")),
    )


# ----------------------------------------------------------------------------- Windows tools + folders
_FOLDER_LABELS = (("downloads", "Downloads"), ("desktop", "Desktop"), ("documents", "Documents"))


def _tool_match(n: str) -> tuple[str, str, str] | None:
    wants_open = bool(re.search(r"\b(open|ouvre|ouvrir|7el|launch|lancer|go to|affiche|amener|run)\b", n))
    if wants_open and not re.search(r"\b(clean|nettoy|nadhaf|n9adhaf|dhcp|wallpaper)\b", n):
        for key, label in _FOLDER_LABELS:
            if re.search(rf"\b{key}\b", n):
                return ("open_folder", key, f"Open {label}")
    for pat, tid, label in (
        (r"\b(disk cleanup|cleanmgr|nettoyage de disque)\b", "disk_cleanup", "Disk Cleanup"),
        (r"\b(defrag\w*|defragment\w*|optimise\w* drives?|optimiser les lecteurs|fragmentation)\b", "defrag", "Defragment and optimise drives"),
        (r"\b(task manager|gestionnaire des taches|gestionnaire de taches)\b", "task_mgr", "Task Manager"),
    ):
        if re.search(pat, n):
            return ("win_tool", tid, label)
    if not wants_open:
        return None
    for pat, tid, label in (
        (r"\b(storage settings?|parametres de stockage|storage sense)\b", "storage_settings", "Storage settings"),
        (r"\b(installed apps|apps settings?|applications installees|programs and features|add remove programs)\b", "apps", "Installed apps"),
        (r"\b(startup apps?|startup settings?|apps? de demarrage|startup folder)\b", "startup", "Startup apps"),
        (r"\b(windows update|mise a jour windows|update settings?)\b", "windows_update", "Windows Update"),
        (r"\b(power settings?|power and sleep|battery settings?|parametres d alimentation)\b", "power", "Power and sleep settings"),
    ):
        if re.search(pat, n):
            return ("win_tool", tid, label)
    return None


def _tool_reply(match: tuple[str, str, str]) -> dict[str, Any]:
    kind, value, label = match
    if kind == "open_folder":
        home = os.path.expanduser("~")
        name = {"downloads": "Downloads", "desktop": "Desktop", "documents": "Documents"}.get(value, value.title())
        path = os.path.join(home, name)
        if not os.path.isdir(path):
            return _msg("open_folder", f"I couldn't find the {name} folder at {path}. It may have been moved.", chips=STARTER_CHIPS)
        plan, refused = _make_plan(
            "open_folder",
            label,
            f"Open {path} in File Explorer. Nothing is changed or deleted.",
            [{"label": f"Open {name}", "detail": path}],
            {"path": path, "label": name},
            risk="low",
            origin="chat",
        )
        return _plan_reply("open_folder", f"I'll open your {name} folder in File Explorer.", plan, refused, after_chips=[CHIP_EXTRAS, CHIP_SUGGEST])
    plan, refused = _make_plan(
        "win_tool",
        f"Open {label}",
        f"Launch the built-in Windows tool: {label}. Nothing is changed by Sahri itself.",
        [{"label": f"Open {label}", "detail": "Built-in Windows tool, opened the same way the Cleaner page opens it."}],
        {"tool": value, "label": label},
        risk="low",
        origin="chat",
    )
    return _plan_reply("win_tool", f"I'll open {label} for you.", plan, refused, after_chips=[CHIP_SUGGEST, CHIP_CHECKUP])


# ----------------------------------------------------------------------------- startup by chat
_STARTUP_STOP = {"app", "apps", "electron", "services", "microsoft", "windows", "update", "launcher", "startup", "the", "and", "for", "with", "run", "start", "auto", "launch", "manager"}
_STARTUP_DISABLE_RE = re.compile(r"\b(disable|desactive|desactiver|turn off|switch off|stop|remove|enlever|arrete|arreter|9if|wa9ef|kill|off)\b")
_STARTUP_ENABLE_RE = re.compile(r"\b(enable|active|activer|turn on|switch on|remets|remettre|rallume|restore|on)\b")


def _startup_tokens(name: str) -> set[str]:
    return {t for t in _tokens(_norm(name)) if len(t) >= 2 and t not in _STARTUP_STOP and not t.isdigit()}


def _match_startup_item(items: list[dict[str, Any]], n_tokens: set[str]) -> dict[str, Any] | None:
    best = None
    best_score = 0
    for it in items:
        hit = _startup_tokens(str(it.get("name") or "")) & n_tokens
        if not hit:
            continue
        score = sum(len(t) for t in hit) + (2 if it.get("enabled") else 1)
        if score > best_score:
            best, best_score = it, score
    return best


def _startup_reply(n: str, n_tokens: set[str], startup_kw: bool) -> dict[str, Any]:
    try:
        items = startup.list_items().get("items", [])
    except Exception as exc:
        return _msg("startup", f"I couldn't read the startup list: {exc}", chips=STARTER_CHIPS)
    enable_verb = bool(_STARTUP_ENABLE_RE.search(n))
    disable_verb = bool(_STARTUP_DISABLE_RE.search(n))
    wants_change = startup_kw and (enable_verb or disable_verb) and not (enable_verb and disable_verb and re.search(r"\b(or|ou)\b", n))
    if wants_change:
        item = _match_startup_item(items, n_tokens)
        if item is not None:
            enable = enable_verb and not disable_verb
            name = str(item.get("name") or "That app")
            if bool(item.get("enabled")) == enable:
                return _msg(
                    "startup",
                    f"{name} is already switched {'on' if enable else 'off'} at startup. Nothing to change.",
                    chips=[CHIP_STARTUP, CHIP_SLOW],
                )
            plan, refused = _make_plan(
                "startup",
                f"{'Enable' if enable else 'Disable'} {name} at startup",
                f"Flip the same Windows StartupApproved switch Task Manager uses. {name} stays installed and can be turned back any time. This is a change, so it always asks first.",
                [{"label": f"{'Switch on' if enable else 'Switch off'} {name}", "detail": str(item.get('location') or 'Startup entry')}],
                {"item_id": item.get("id"), "name": name, "enabled": enable},
                risk="medium",
                origin="chat",
            )
            return _plan_reply(
                "startup_toggle",
                f"I can {'switch on' if enable else 'switch off'} {name} at startup. It does not uninstall anything.",
                plan,
                refused,
                after_chips=[CHIP_STARTUP, CHIP_SUGGEST],
            )
        return _msg(
            "startup",
            "I couldn't match that name to a startup entry on this PC. Ask me to \"show startup apps\" and I'll list the exact names.",
            chips=[CHIP_STARTUP],
        )
    enabled = [i for i in items if i.get("enabled")]
    disabled = [i for i in items if not i.get("enabled")]
    readout = []
    for it in items[:16]:
        readout.append(
            {
                "k": str(it.get("name") or "?"),
                "v": f"{'on' if it.get('enabled') else 'off'} · {it.get('location') or ''}".strip(" ·"),
                "tone": "warn" if it.get("enabled") else "plain",
            }
        )
    reply = f"You have {len(items)} startup entries: {len(enabled)} switched on and {len(disabled)} switched off."
    if enabled:
        reply += "\n\nOn right now: " + ", ".join(str(i.get("name")) for i in enabled[:8]) + ("." if len(enabled) <= 8 else ", ….")
    reply += "\n\nEvery one that is on takes boot time and memory. Ask me to switch one off by name, for example: disable " + (str(enabled[0].get("name")) if enabled else "Steam") + " at startup. Nothing is uninstalled."
    chips: list[dict[str, Any]] = []
    if enabled:
        first = str(enabled[0].get("name") or "")
        if first and len(first) <= 28 and re.fullmatch(r"[A-Za-z0-9 ._-]+", first):
            chips.append({"label": f"Disable {first} at startup", "send": f"Disable {first} at startup"})
    chips += [CHIP_SLOW, CHIP_SUGGEST]
    return _msg("startup", reply, readout=readout, chips=chips)


# ----------------------------------------------------------------------------- reply builders
_HELP_TEXT = (
    "I'm a local, rule-based assistant: no cloud AI and no API keys. I read this PC directly. I understand English, French, Derja (arabizi) and Arabic script, typos included, and I reply in English. Here is what I can do:\n\n"
    "- Checkup: score storage, speed, startup, security, software and cleanup, with fixes you can approve.\n"
    "- What's missing: compare installed programs against everyday essentials and suggest what to install.\n"
    "- What's extra: old installers on Downloads and Desktop, startup apps you may not need, junk and caches.\n"
    "- What to clean: measure the Cleaner whitelist, then offer a plan. I never touch the Recycle Bin or personal files.\n"
    "- Why is it slow: CPU, memory, disk, startup apps and uptime, with the top culprits named.\n"
    "- Security: Defender, firewall, UAC, Secure Boot, BitLocker, hotfix and pending restart.\n"
    "- Changes with your consent: clean junk, flush DNS, switch a startup app, open built-in Windows tools or a folder. Every change becomes a plan; you press Approve or type ey, or decline with le.\n"
    "- Access levels: Observe (read only), Ask me (approve each change) and Trusted (safe tidying runs when you ask).\n"
    "- App questions: ask whether something is installed (\"3andi chrome?\", \"is VLC installed?\") or how to remove it.\n"
    "- Small talk: greetings, thanks, \"how are you\", the time and date. I can't write texts, translate or tell jokes, and I say so.\n\n"
    "Try: \"why is my PC slow\", \"what's missing\", \"3andi chrome?\", \"nadhaf el temp\", \"disable Steam at startup\", \"flush DNS\" or \"switch to trusted\"."
)


def _help_reply() -> dict[str, Any]:
    return _msg("help", _HELP_TEXT, chips=[CHIP_CHECKUP, CHIP_MISSING, CHIP_SLOW, CHIP_CLEAN, CHIP_SUGGEST, CHIP_HELP])


def _recycle_reply() -> dict[str, Any]:
    reply = (
        "I never empty the Recycle Bin from chat. That step is permanent, so it stays a manual decision on the Cleaner page: "
        "open it, review the Recycle Bin category yourself, select it and arm the clean.\n\n"
        "My own plans only clean whitelisted temp and cache categories, and Recycle Bin is always excluded."
    )
    return _msg("recycle", reply, chips=[CHIP_OPEN_CLEANER_LEFT, CHIP_CLEAN, CHIP_EXTRAS])


def _cleaner_redirect() -> dict[str, Any]:
    reply = (
        "The Cleaner page is the right place for a full manual pass: it shows every whitelisted category, the keep-name guard, "
        "the age guard and the arm step, and nothing runs until you confirm there. Tap Open Cleaner to go there.\n\n"
        "Or ask me to \"clean safe junk\" and I'll measure the whitelist first, then hand you a plan to approve."
    )
    return _msg("cleaner_page", reply, chips=[CHIP_OPEN_CLEANER, CHIP_CLEAN])


_CLEAN_PERSONAL_AR = re.compile(r"(ملفاتي|صوري|الصور|فيديوهات|فيديوهاتي|تحميل|التحميل|سطح المكتب|المستندات|مستنداتي|اغاني|أغاني|ملفات شخصيه|الملفات الشخصيه|دوكومون|ديبلوم)")
_CLEAN_DEEP_AR = re.compile(r"(كل شي|كول شي|الكل|جميع|كل الملفات|كامل|كل حاجه|كل حاجة)")
_CLEAN_CACHE_AR = re.compile(r"(كاش|مؤقت|المؤقت|مؤقته|تيمب)")


def _clean_reply(n: str) -> dict[str, Any]:
    if re.search(r"\b(installers?|installateurs?|downloads|telechargements?|desktop|bureau|documents|photos?|videos?|mes fichiers|my files|personal files|dokument|document)\b", n) or _CLEAN_PERSONAL_AR.search(n):
        reply = (
            "I only clean inside Sahri's whitelisted temp and cache folders, so I won't delete installers, downloads, "
            "desktop files or personal folders. Old installers are your call: I can show you what's extra and where they are, "
            "then you remove them yourself in File Explorer."
        )
        return _msg("clean_personal", reply, chips=[CHIP_EXTRAS, CHIP_CLEAN])
    deep = bool(re.search(r"\b(deep|max|maximum|aggressive|everything|all junk|tout|profond|kol chay|koll chay|all)\b", n)) or bool(_CLEAN_DEEP_AR.search(n))
    caches = bool(re.search(r"\b(caches?|cache only|temporaires?|temp|tmp)\b", n)) or bool(_CLEAN_CACHE_AR.search(n))
    mode = "deep" if deep else ("caches" if (caches and not re.search(r"\bsafe\b", n)) else "safe")
    label = {"safe": "safe junk", "caches": "temp and caches", "deep": "a deep clean"}[mode]
    reply = f"Give me a moment. I'm measuring the whitelisted categories for {label}. If there is something worth clearing, I'll come back with a plan."
    if _ACCESS == "auto" and mode == "safe":
        reply += " Access is Trusted, so safe junk will be cleaned as soon as the numbers are in."
    elif _ACCESS == "auto" and mode == "caches":
        reply += " Access is Trusted, so temp and caches will be cleaned as soon as the numbers are in."
    elif _ACCESS == "auto":
        reply += " A deep clean is riskier, so I'll still ask you before running it."
    elif _ACCESS == "observe":
        reply += " Access is Observe, so I'll only measure and report; nothing will be planned or changed."
    return _msg("clean", reply, audit={"purpose": "clean", "mode": mode})


def _dns_reply() -> dict[str, Any]:
    facts = quick_facts()
    intro = "Flushing the DNS cache makes Windows forget old lookup answers. It is harmless: browsers simply look domain names up again, which can fix a site that stopped loading after moving servers."
    note = ""
    if not facts.get("admin"):
        note = "Heads up: this action needs administrator rights and Sahri is running as a standard user on this PC. You can still approve it, but Windows will refuse unless you start Sahri as administrator (Sahri.exe or Sahri.bat)."
    plan, refused = _make_plan(
        "flush_dns",
        "Flush the DNS cache",
        "Run ipconfig /flushdns. Harmless, needs administrator rights; nothing is deleted.",
        [{"label": "Run ipconfig /flushdns", "detail": "Resets the Windows DNS resolver cache"}],
        {},
        risk="low",
        origin="chat",
    )
    return _plan_reply("dns", intro, plan, refused, note=note, after_chips=[CHIP_SUGGEST, CHIP_CHECKUP])


def _updates_reply() -> dict[str, Any]:
    sec = security()
    facts = quick_facts()
    hf = sec.get("hotfix") or {}
    readout = [
        {"k": "Latest hotfix", "v": f"{hf.get('id')} · installed {hf.get('date')}" if hf.get("id") else "not found", "tone": "plain"},
        {"k": "Restart pending", "v": "Yes" if sec.get("pending_reboot") else "No", "tone": "warn" if sec.get("pending_reboot") else "good"},
        {"k": "Uptime", "v": fmt_uptime(facts.get("uptime")), "tone": "plain"},
        {"k": "Power plan", "v": power_plan() or "unknown", "tone": "plain"},
    ]
    lines = []
    if hf.get("id"):
        lines.append(f"- Last hotfix Windows reports: {hf.get('id')}, installed {hf.get('date')}.")
    else:
        lines.append("- Windows did not report an installed hotfix to me.")
    lines.append("- A restart is pending." if sec.get("pending_reboot") else "- No restart is pending for Windows updates.")
    if sec.get("pending_reboot"):
        lines.append("- Restart when convenient so the waiting updates can finish.")
    reply = "Here is what Windows exposes about updates:\n\n" + "\n".join(lines)
    reply += "\n\nI can't see Windows Update's download queue from here, so open Windows Update to check for new updates or to install them."
    return _msg("updates", reply, readout=readout, chips=[{"label": "Open Windows Update", "send": "Open Windows Update"}, CHIP_CHECKUP])


def _security_reply() -> dict[str, Any]:
    sec = security()
    readout: list[dict[str, Any]] = []
    issues: list[str] = []
    good: list[str] = []
    d = sec.get("defender") if isinstance(sec.get("defender"), dict) else {}
    if sec.get("error") or not d:
        readout.append({"k": "Real-time protection", "v": "unavailable", "tone": "warn"})
        issues.append("Open Windows Security and check that antivirus and real-time protection are on; I could not read them from here.")
    else:
        rtp = bool(d.get("rtp"))
        sig = d.get("sig_age") if isinstance(d.get("sig_age"), (int, float)) else None
        sig_txt = f"{int(sig)} days old" if sig is not None else "age unknown"
        readout.append({"k": "Real-time protection", "v": "On" if rtp else "Off", "tone": "good" if rtp else "bad"})
        readout.append({"k": "Signatures", "v": sig_txt, "tone": "good" if sig is not None and sig <= 7 else "warn"})
        if not rtp:
            issues.append("Microsoft Defender real-time protection is off. Turn it on in Windows Security → Virus & threat protection.")
        elif sig is not None and sig > 7:
            issues.append(f"Defender signatures are {sig_txt}. Update them from Windows Security.")
        else:
            good.append("Defender real-time protection is on" + (f", signatures {sig_txt}" if sig is not None else ""))
        quick = d.get("quick_age")
        if isinstance(quick, (int, float)):
            readout.append({"k": "Last quick scan", "v": f"{int(quick)} days ago", "tone": "good" if quick <= 14 else "warn"})
            if quick > 30:
                issues.append(f"The last Defender quick scan was {int(quick)} days ago. Run one from Windows Security when convenient.")
    fw = sec.get("firewall") or []
    off = [p["name"] for p in fw if not p.get("enabled")]
    if fw and not off:
        readout.append({"k": "Firewall", "v": f"On for all {len(fw)} profiles", "tone": "good"})
        good.append("Firewall is on for every network profile")
    elif fw:
        readout.append({"k": "Firewall", "v": f"Off for {', '.join(off)}", "tone": "bad"})
        issues.append(f"Firewall is off for {', '.join(off)}. Open Windows Security → Firewall & network protection and switch it on for each profile. It needs administrator rights, so I can't flip it from here.")
    else:
        readout.append({"k": "Firewall", "v": "unavailable", "tone": "warn"})
    uac = sec.get("uac")
    readout.append({"k": "UAC prompts", "v": "On" if uac else ("Off" if uac is False else "unknown"), "tone": "good" if uac else ("bad" if uac is False else "plain")})
    if uac is False:
        issues.append("User Account Control is off. Turn it back on in Control Panel → User Accounts → Change User Account Control settings.")
    sb = sec.get("secure_boot")
    readout.append({"k": "Secure Boot", "v": "On" if sb is True else ("Off" if sb is False else "needs admin to check"), "tone": "good" if sb is True else ("warn" if sb is False else "plain")})
    if sb is False:
        issues.append("Secure Boot is off. It is enabled in the motherboard firmware settings (UEFI).")
    bl = sec.get("bitlocker")
    bl_s = str(bl or "").lower()
    bl_on = bl_s in ("on", "1", "true")
    readout.append({"k": "BitLocker (system drive)", "v": "On" if bl_on else ("Off" if bl else "needs admin to check"), "tone": "good" if bl_on else ("warn" if bl else "plain")})
    if bl and not bl_on:
        issues.append("BitLocker is off on the system drive. Turn it on in Settings → Privacy & security → Device encryption and keep the recovery key safe.")
    hf = sec.get("hotfix") or {}
    readout.append({"k": "Latest hotfix", "v": f"{hf.get('id')} · {hf.get('date')}" if hf.get("id") else "not found", "tone": "plain"})
    pending = bool(sec.get("pending_reboot"))
    readout.append({"k": "Pending restart", "v": "Yes" if pending else "No", "tone": "warn" if pending else "good"})
    if pending:
        issues.append("A restart is pending for Windows updates. Restart when convenient.")
    dev = sec.get("devices") or []
    if dev:
        readout.append({"k": "Devices with problems", "v": str(len(dev)), "tone": "warn"})
        issues.append("Device Manager reports a problem with: " + ", ".join(str(x.get("name") or x.get("class") or "device") for x in dev[:3]) + ".")
    if issues:
        reply = "Here is your security posture from Windows itself. A few things need your attention:\n\n" + "\n".join(f"- {x}" for x in issues)
        if good:
            reply += "\n\nWhat is already fine:\n\n" + "\n".join(f"- {x}" for x in good)
    else:
        reply = "Good news: nothing obvious is wrong in the security checks I can read."
        if good:
            reply += "\n\n" + "\n".join(f"- {x}" for x in good)
    reply += "\n\nI only report what Windows exposes; I don't scan files for viruses myself."
    return _msg("security", reply, readout=readout, chips=[CHIP_SUGGEST, CHIP_CHECKUP])


def _slow_reply() -> dict[str, Any]:
    facts = quick_facts()
    disk = facts.get("sysdisk") or {}
    enabled = facts.get("startup_enabled") or []
    mem_pct = float(facts.get("mem_pct") or 0)
    cpu = float(facts.get("cpu") or 0)
    free_pct = float(disk.get("free_pct") or 0)
    top_mem = facts.get("top_mem") or []
    top_cpu = facts.get("top_cpu") or []
    uptime = float(facts.get("uptime") or 0)
    power = power_plan()
    readout = [
        {"k": "CPU load", "v": f"{cpu:.0f}%", "tone": "bad" if cpu >= 90 else ("warn" if cpu >= 70 else "plain")},
        {"k": "Memory in use", "v": f"{mem_pct:.0f}% of {fmt_bytes(facts.get('mem_total'))}", "tone": "bad" if mem_pct >= 90 else ("warn" if mem_pct >= 80 else "plain")},
        {"k": f"Drive {disk.get('mount') or 'C:'} free", "v": f"{fmt_bytes(disk.get('free'))} ({free_pct:.0f}%)" if disk else "unknown", "tone": "bad" if free_pct < 10 else ("warn" if free_pct < 15 else "good")},
        {"k": "Top memory", "v": f"{top_mem[0]['name']} · {top_mem[0]['mem_percent']:.0f}%" if top_mem else "n/a", "tone": "plain"},
        {"k": "Top CPU", "v": f"{top_cpu[0]['name']} · {top_cpu[0]['cpu']:.0f}%" if top_cpu else "n/a", "tone": "plain"},
        {"k": "Startup apps on", "v": str(len(enabled)), "tone": "warn" if len(enabled) > 4 else "plain"},
        {"k": "Uptime", "v": fmt_uptime(uptime), "tone": "warn" if uptime / 86400.0 >= 3 else "plain"},
        {"k": "Power plan", "v": power or "unknown", "tone": "plain"},
    ]
    causes: list[str] = []
    if mem_pct >= 82:
        hogs = ", ".join(f"{p['name']} ({p['mem_percent']:.0f}%)" for p in top_mem[:2] if p.get("name"))
        causes.append(f"Memory is {mem_pct:.0f}% full. Biggest users right now: {hogs or 'not clear'}. Close apps and browser tabs you are not using.")
    elif mem_pct >= 70:
        causes.append(f"Memory is getting busy at {mem_pct:.0f}%. It has little room left when you open something heavy.")
    if cpu >= 75:
        causes.append(f"CPU is at {cpu:.0f}% right now, mostly {top_cpu[0]['name'] if top_cpu else 'one process'}. If it stays there, check the Processes page.")
    if disk and free_pct < 15:
        causes.append(f"Your {disk.get('mount')} drive has only {fmt_bytes(disk.get('free'))} free ({free_pct:.0f}%). A nearly full drive slows Windows and updates.")
    if len(enabled) > 4:
        causes.append(f"{len(enabled)} apps start with Windows ({', '.join(str(x) for x in enabled[:5])}{'…' if len(enabled) > 5 else ''}). Turning off the ones you don't need speeds up boot and frees memory.")
    if uptime / 86400.0 >= 3:
        causes.append(f"The PC has been on for {fmt_uptime(uptime)}. A restart clears leaked memory and finishes pending updates.")
    if power and ("power saver" in power.lower() or "economiseur" in power.lower()):
        causes.append("Power Saver is the active plan, which slows the CPU on purpose. Switch to Balanced or Performance when plugged in.")
    if causes:
        reply = "Here is what I see right now that can make this PC feel slow:\n\n" + "\n".join(f"- {x}" for x in causes)
        reply += "\n\nIf it only feels slow in one app, tell me which one and what you were doing."
    else:
        reply = (
            f"Honestly, nothing looks slow right now: CPU {cpu:.0f}%, memory {mem_pct:.0f}%, drive {free_pct:.0f}% free, {len(enabled)} startup apps on. "
            "If it only feels slow in one game or app, tell me which one; if it stutters at random moments, keep an eye on the Overview chart for spikes."
        )
    return _msg("slow", reply, readout=readout, chips=[CHIP_CLEAN, CHIP_STARTUP, CHIP_CHECKUP])


def _extras_reply() -> dict[str, Any]:
    ext = extras()
    apps = software()
    if not ext.get("checked"):
        return _msg("extras", "I couldn't find or read your Downloads or Desktop folders, so I have nothing to report about old installers.", chips=[CHIP_CHECKUP])
    lines = []
    for d in ext.get("dirs", []):
        lines.append(f"- {d['name']}: {d['files']} files on the top level, {fmt_bytes(d['bytes'])}.")
    if ext.get("installers"):
        lines.append(f"- Old installers (30+ days old, 20 MB or more): {ext['installers']} files, {fmt_bytes(ext['installer_bytes'])}.")
        for f in ext.get("top_installers", [])[:3]:
            lines.append(f"  {f['name']} — {fmt_bytes(f['bytes'])}, {f['age_days']} days old, in {f['folder']}.")
    else:
        lines.append("- No old installers (30+ days, 20 MB or more) in Downloads or Desktop.")
    lines.append(f"- Installed programs in the registry: {len(apps)}. I can't tell which ones you actually use; only you know that.")
    reply = "I looked at your Downloads and Desktop folders and the installed-software list:\n\n" + "\n".join(lines)
    if ext.get("installers"):
        reply += "\n\nOld installers are the safest thing to remove first: they are only useful if you want to reinstall that exact version. I never delete personal files from chat, so remove them yourself in File Explorer."
    reply += "\n\nTo free real space, ask me what I can clean. For installed apps you never use, Windows Settings → Installed apps uninstalls them properly."
    readout = [
        {"k": "Downloads + Desktop", "v": f"{ext.get('files', 0)} files · {fmt_bytes(ext.get('bytes'))}", "tone": "plain"},
        {"k": "Old installers", "v": f"{ext.get('installers', 0)} files · {fmt_bytes(ext.get('installer_bytes'))}", "tone": "warn" if ext.get("installers") else "good"},
        {"k": "Installed programs", "v": str(len(apps)), "tone": "plain"},
    ]
    chips = _chips(("Open Downloads folder", "Open Downloads folder"), ("Open Desktop folder", "Open Desktop folder"), ("What can I clean?", "What can I clean?"))
    return _msg("extras", reply, readout=readout, chips=chips)


def _software_reply(n: str, missing_query: bool) -> dict[str, Any]:
    apps = software()
    if not apps:
        return _msg("software", "I couldn't read the installed-software list from the Windows registry, so I can't tell what's missing. Restart Sahri and try again.", chips=STARTER_CHIPS)
    ess = essentials_payload(apps)
    counted = [e for e in ess if not e["optional"]]
    missing = [e for e in counted if not e["installed"]]
    covered = [e for e in counted if e["installed"]]
    optional_missing = [e for e in ess if e["optional"] and not e["installed"]]
    readout = [
        {"k": "Installed programs", "v": str(len(apps)), "tone": "plain"},
        {"k": "Essentials covered", "v": f"{len(covered)} of {len(counted)}", "tone": "good" if not missing else ("warn" if len(missing) <= 3 else "bad")},
        {"k": "Missing essentials", "v": ", ".join(e["label"] for e in missing) if missing else "none", "tone": "warn" if missing else "good"},
    ]
    if missing_query:
        if missing:
            reply = f"I checked {len(apps)} installed programs against {len(counted)} things most PCs need. You are missing {len(missing)}:"
            reply += "\n\n" + "\n".join(f"- {e['label']}: none found. I'd add {e['hint']}" for e in missing)
            if covered:
                reply += "\n\nAlready covered: " + ", ".join(f"{e['label'].lower()} ({e['match']})" for e in covered) + "."
        else:
            reply = f"Nothing essential is missing. All {len(counted)} items on my list matched an installed program:"
            reply += "\n\n" + "\n".join(f"- {e['label']}: {e['match']}" for e in counted)
        if optional_missing:
            reply += "\n\nOptional, only if you need them: " + ", ".join(e["label"].lower() for e in optional_missing) + "."
        reply += "\n\nI match names from the installed-software list, so a portable app that never registers itself would not show up. I can list what's missing, but I can't install software for you."
    else:
        sample = ", ".join(a["name"] for a in apps[:10])
        more = f" and {len(apps) - 10} more" if len(apps) > 10 else ""
        reply = f"Windows lists {len(apps)} installed programs. A sample: {sample}{more}."
        if missing:
            reply += f"\n\nAgainst my essentials list, {len(missing)} things are missing: " + ", ".join(e["label"].lower() for e in missing) + "."
        else:
            reply += "\n\nAll the everyday essentials on my list are covered."
        reply += "\n\nAsk me \"what's missing on this PC?\" for the shortlist, or \"what is extra?\" for old installers and clutter."
    return _msg("software", reply, readout=readout, chips=[CHIP_MISSING, CHIP_EXTRAS, CHIP_CHECKUP])


def _cpu_reply() -> dict[str, Any]:
    facts = quick_facts()
    cpu = float(facts.get("cpu") or 0)
    top = facts.get("top_cpu") or []
    readout = [
        {"k": "CPU load", "v": f"{cpu:.0f}%", "tone": "bad" if cpu >= 90 else ("warn" if cpu >= 70 else "good")},
        {"k": "Cores", "v": f"{facts.get('cpu_cores_phys')} physical · {facts.get('cpu_cores_log')} logical", "tone": "plain"},
        {"k": "Processes", "v": str(facts.get("proc_count")), "tone": "plain"},
    ]
    for p in top[:3]:
        readout.append({"k": p["name"], "v": f"{p['cpu']:.0f}% CPU · {p['mem_percent']:.1f}% RAM", "tone": "plain"})
    lines = [f"- {p['name']}: {p['cpu']:.0f}%" for p in top[:3]]
    reply = f"CPU is at {cpu:.0f}% right now, with {facts.get('cpu_cores_phys')} physical cores and {facts.get('cpu_cores_log')} threads."
    if lines:
        reply += "\n\nBusiest processes:\n\n" + "\n".join(lines)
    reply += "\n\nProcess shares are of the whole CPU, so they can add up past 100% on a multi-core machine. A short spike is normal; 80% or more for minutes means something is working hard."
    if cpu >= 80:
        reply += " Right now that is worth a look on the Processes page."
    return _msg("cpu", reply, readout=readout, chips=[CHIP_OPEN_PROCESSES, CHIP_SLOW])


def _ram_reply() -> dict[str, Any]:
    facts = quick_facts()
    mem_pct = float(facts.get("mem_pct") or 0)
    top = facts.get("top_mem") or []
    readout = [
        {"k": "Memory", "v": f"{mem_pct:.0f}% used · {fmt_bytes(facts.get('mem_used'))} of {fmt_bytes(facts.get('mem_total'))}", "tone": "bad" if mem_pct >= 90 else ("warn" if mem_pct >= 80 else "good")},
        {"k": "Available", "v": fmt_bytes(facts.get("mem_avail")), "tone": "plain"},
        {"k": "Page file in use", "v": f"{float(facts.get('swap_pct') or 0):.0f}%", "tone": "warn" if float(facts.get("swap_pct") or 0) > 50 else "plain"},
    ]
    for p in top[:3]:
        readout.append({"k": p["name"], "v": f"{p['mem_percent']:.1f}% RAM · {p['cpu']:.0f}% CPU", "tone": "plain"})
    reply = f"Memory is {mem_pct:.0f}% used: {fmt_bytes(facts.get('mem_used'))} of {fmt_bytes(facts.get('mem_total'))}, with {fmt_bytes(facts.get('mem_avail'))} still available."
    if top:
        reply += "\n\nBiggest users right now:\n\n" + "\n".join(f"- {p['name']}: {p['mem_percent']:.1f}% of RAM" for p in top[:3])
    if mem_pct >= 85:
        reply += "\n\nThat is high. Close what you are not using before opening more; if it stays here with normal use, more RAM would help more than any cleanup."
    elif mem_pct >= 70:
        reply += "\n\nThat is busy but workable. Keep an eye on it when you open something heavy."
    else:
        reply += "\n\nThere is enough headroom right now."
    return _msg("ram", reply, readout=readout, chips=[CHIP_OPEN_PROCESSES, CHIP_SLOW])


def _battery_reply() -> dict[str, Any]:
    facts = quick_facts()
    bat = facts.get("battery")
    power = power_plan()
    if not bat:
        return _msg("battery", "I couldn't read a battery on this PC. It may be a desktop, or Windows is not exposing the sensor right now.", chips=[CHIP_CHECKUP, CHIP_SUGGEST])
    pct = int(bat.get("percent") or 0)
    plugged = bool(bat.get("plugged"))
    readout = [
        {"k": "Battery", "v": f"{pct}%", "tone": "good" if plugged or pct >= 30 else "warn"},
        {"k": "Power", "v": "Plugged in" if plugged else "On battery", "tone": "plain"},
        {"k": "Power plan", "v": power or "unknown", "tone": "plain"},
    ]
    if bat.get("secsleft") and not plugged:
        readout.append({"k": "Estimated time left", "v": fmt_uptime(bat["secsleft"]), "tone": "warn" if bat["secsleft"] < 1800 else "plain"})
    if plugged and pct >= 95:
        reply = f"Plugged in at {pct}%. Lithium batteries last longer when they are not held at 100% and warm for days; many laptops have a charge limit or conservation mode in their own vendor app."
    elif plugged:
        reply = f"Plugged in, charging at {pct}%."
    else:
        reply = f"On battery at {pct}%." + (f" Windows estimates about {fmt_uptime(bat['secsleft'])} left." if bat.get("secsleft") else "")
    if plugged and pct < 95:
        reply += " Keep it plugged in until it is charged, then use it normally; there is no need to drain it to zero."
    reply += "\n\nWindows does not report battery wear here, so I can't give you a health percentage. If you need it, run powercfg /batteryreport in a terminal and open the HTML file it writes."
    return _msg("battery", reply, readout=readout, chips=[CHIP_SUGGEST, CHIP_CHECKUP])


def _network_reply() -> dict[str, Any]:
    facts = quick_facts()
    net = facts.get("net")
    uptime = max(1.0, float(facts.get("uptime") or 1))
    if not net:
        return _msg("network", "I couldn't read the network counters right now.", chips=[CHIP_CHECKUP])
    recv = int(net.get("recv") or 0)
    sent = int(net.get("sent") or 0)
    hours = uptime / 3600.0
    readout = [
        {"k": "Received since boot", "v": f"{fmt_bytes(recv)} · {fmt_bytes(recv / hours)} per hour", "tone": "plain"},
        {"k": "Sent since boot", "v": f"{fmt_bytes(sent)} · {fmt_bytes(sent / hours)} per hour", "tone": "plain"},
        {"k": "Uptime", "v": fmt_uptime(uptime), "tone": "plain"},
    ]
    reply = (
        f"Since this PC booted ({fmt_uptime(uptime)} ago) it has received {fmt_bytes(recv)} and sent {fmt_bytes(sent)}, "
        f"about {fmt_bytes(recv / hours)} down and {fmt_bytes(sent / hours)} up per hour on average.\n\n"
        "I don't measure live speed from chat; the Overview page charts the network in real time. If sites are slow or fail to open while the connection looks fine, flushing the DNS cache is a harmless first step."
    )
    return _msg("network", reply, readout=readout, chips=[{"label": "Flush DNS", "send": "Flush DNS"}, CHIP_CHECKUP])


def _storage_reply() -> dict[str, Any]:
    facts = quick_facts()
    disks = facts.get("disks") or []
    if not disks:
        return _msg("storage", "I couldn't read any fixed drive.", chips=[CHIP_CHECKUP])
    readout = []
    for d in disks:
        free_pct = float(d.get("free_pct") or 0)
        readout.append(
            {
                "k": f"Drive {d.get('mount')}",
                "v": f"{fmt_bytes(d.get('free'))} free of {fmt_bytes(d.get('total'))} ({free_pct:.0f}% free)",
                "tone": "bad" if free_pct < 10 else ("warn" if free_pct < 15 else "good"),
            }
        )
    sysd = facts.get("sysdisk") or disks[0]
    free_pct = float(sysd.get("free_pct") or 0)
    reply = f"{sysd.get('mount')} is {float(sysd.get('percent') or 0):.0f}% full: {fmt_bytes(sysd.get('free'))} free of {fmt_bytes(sysd.get('total'))} ({free_pct:.0f}% free)."
    if free_pct < 10:
        reply += " That is tight. Windows needs free space for updates, the page file and temp files, so freeing a few GB matters."
    elif free_pct < 15:
        reply += " That is below the 15% I would keep free. It still works, but updates and big installs may struggle."
    else:
        reply += " That is a healthy amount of free space."
    audit = _LAST_AUDIT
    if audit and isinstance(audit.get("junk"), dict):
        junk = audit["junk"]
        reply += f"\n\nMy last checkup found {fmt_bytes(junk.get('total'))} of junk and caches in the whitelist, {fmt_bytes(junk.get('safe'))} of it in the safest categories. Ask me to clean safe junk and I'll offer a plan."
        readout.append({"k": "Last checkup junk", "v": f"{fmt_bytes(junk.get('total'))} total · {fmt_bytes(junk.get('safe'))} safe", "tone": "warn" if junk.get("total", 0) >= 2 * 1024**3 else "plain"})
    else:
        reply += "\n\nI haven't measured junk in this session. Ask me \"what can I clean?\" and I'll measure the whitelist, then offer a plan."
    readout.append({"k": "Run as administrator", "v": "Yes" if facts.get("admin") else "No (admin-only categories are read-only)", "tone": "plain"})
    return _msg("storage", reply, readout=readout, chips=[CHIP_CLEAN, CHIP_CHECKUP, CHIP_SUGGEST])


def _system_reply() -> dict[str, Any]:
    try:
        info = sysinfo.collect_system_info()
    except Exception as exc:
        return _msg("system", f"I couldn't read the system spec sheet: {exc}", chips=STARTER_CHIPS)
    os_info = info.get("os") or {}
    comp = info.get("computer") or {}
    cpus = info.get("cpus") or []
    gpus = info.get("gpus") or []
    disks = info.get("disks") or []
    c0 = cpus[0] if cpus else {}
    mem_total = comp.get("total_memory") or (info.get("memory") or {}).get("total") or 0
    facts = quick_facts()
    gpu_txt = ", ".join(str(g.get("name")) for g in gpus if g.get("name")) or "unknown"
    disk_txt = ", ".join(str(d.get("model")) for d in disks if d.get("model")) or "unknown"
    readout = [
        {"k": "System", "v": f"{comp.get('manufacturer', '')} {comp.get('model', '')}".strip() or "unknown", "tone": "plain"},
        {"k": "Windows", "v": f"{os_info.get('caption', 'Windows')} · build {os_info.get('build', '?')} · {os_info.get('arch', '')}".strip(), "tone": "plain"},
        {"k": "CPU", "v": f"{c0.get('name', 'unknown')} · {c0.get('cores', '?')} cores / {c0.get('threads', '?')} threads", "tone": "plain"},
        {"k": "Memory", "v": fmt_bytes(mem_total), "tone": "plain"},
        {"k": "Graphics", "v": gpu_txt, "tone": "plain"},
        {"k": "Drive", "v": disk_txt, "tone": "plain"},
        {"k": "Uptime", "v": fmt_uptime(facts.get("uptime")), "tone": "plain"},
    ]
    reply = (
        f"This PC is a {comp.get('model') or 'unknown model'} running {os_info.get('caption', 'Windows')} (build {os_info.get('build', '?')}). "
        f"It has a {c0.get('name', 'unknown CPU')} with {c0.get('cores', '?')} cores and {c0.get('threads', '?')} threads, "
        f"{fmt_bytes(mem_total)} of RAM, and {gpu_txt} for graphics.\n\n"
        "The System page has the full spec sheet: motherboard, BIOS, memory slots, network adapters and more."
    )
    return _msg("system", reply, readout=readout, chips=[CHIP_SLOW, CHIP_CHECKUP])


def _suggestions_reply() -> dict[str, Any]:
    facts = quick_facts()
    disk = facts.get("sysdisk") or {}
    free_pct = float(disk.get("free_pct") or 0)
    mem_pct = float(facts.get("mem_pct") or 0)
    enabled = facts.get("startup_enabled") or []
    uptime = float(facts.get("uptime") or 0)
    actions: list[tuple[str, dict[str, Any] | None]] = []

    if disk and free_pct < 15:
        actions.append((f"Free space on {disk.get('mount')}: it is {float(disk.get('percent') or 0):.0f}% full with only {fmt_bytes(disk.get('free'))} left. Run a checkup and let me clear the safe junk first.", CHIP_CLEAN))
    else:
        audit = _LAST_AUDIT
        if audit and isinstance(audit.get("junk"), dict) and audit["junk"].get("total", 0) >= 2 * 1024**3:
            actions.append((f"Clear the junk: my last checkup found {fmt_bytes(audit['junk']['total'])} of temp and cache files in the whitelist, {fmt_bytes(audit['junk']['safe'])} of it safe to clear.", CHIP_CLEAN))
        elif not audit:
            actions.append(("Measure what can be cleaned: I haven't run a checkup in this session, so start with one to see junk, security and startup in one report.", CHIP_CHECKUP))
    if len(enabled) > 3:
        names = ", ".join(str(x) for x in enabled[:4]) + ("…" if len(enabled) > 4 else "")
        actions.append((f"Trim startup: {len(enabled)} apps start with Windows ({names}). Keep the ones you use every day and ask me to disable the rest, for example: disable {enabled[0]} at startup.", CHIP_STARTUP))
    if mem_pct >= 80:
        actions.append((f"Memory is {mem_pct:.0f}% used right now. Close heavy apps you are not using; if this is normal for your work, extra RAM would help.", CHIP_OPEN_PROCESSES))
    try:
        missing = [e for e in essentials_payload(software()) if not e["optional"] and not e["installed"]]
    except Exception:
        missing = []
    if missing:
        labels = ", ".join(e["label"].lower() for e in missing[:4]) + ("…" if len(missing) > 4 else "")
        actions.append((f"Cover the missing essentials: no {labels} found. Ask me what's missing for the shortlist and what I would install.", CHIP_MISSING))
    sec = _peek("security")
    if isinstance(sec, dict):
        off = [p["name"] for p in (sec.get("firewall") or []) if not p.get("enabled")]
        if off:
            actions.append((f"Turn the firewall on for {', '.join(off)}. It is off right now; Windows Security → Firewall & network protection has the switches and needs administrator rights.", CHIP_SECURITY))
    try:
        ext = extras()
    except Exception:
        ext = {"installers": 0}
    if ext.get("installers"):
        actions.append((f"Clear out old installers: {ext['installers']} files ({fmt_bytes(ext['installer_bytes'])}) in Downloads or Desktop are a month old or more. Ask me what's extra to see the list, then delete them yourself.", CHIP_EXTRAS))
    if uptime / 86400.0 >= 3:
        actions.append((f"Restart the PC: it has been on for {fmt_uptime(uptime)}. A restart clears leaked memory and finishes pending updates.", None))
    if not actions:
        actions.append(("Nothing urgent. Keep the routine: a checkup once a month, clear safe junk when it passes a couple of GB, and keep the startup list short.", CHIP_CHECKUP))

    organise = [
        "Keep at least 15% of C: free. Windows needs room for updates, the page file and temp files.",
        "Keep installers in Downloads only until the app works, then delete them a month later; if you reinstall often, keep just the latest one.",
        "Move big personal files (videos, captures, old projects, game installs you never play) to another drive or a cloud folder so C: does not carry everything.",
        "Keep startup to what you use every day: sync, security and at most one utility. Everything else opens faster from the Start menu.",
        "Run a checkup once a month and clean safe junk when it finds a couple of GB. Nothing outside Sahri's whitelist is ever touched by the cleaner.",
        "Keep Defender and the firewall on, add a PDF reader if you are missing one, use a password manager and keep a backup copy of what matters.",
    ]
    reply = "Here is what I would do next on this PC, most useful first:\n\n" + "\n".join(f"- {text}" for text, _chip in actions)
    reply += "\n\nHow I would organise it:\n\n" + "\n".join(f"- {x}" for x in organise)
    first_chip = next((chip for _t, chip in actions if chip), None)
    chips: list[dict[str, Any]] = []
    if first_chip:
        chips.append(first_chip)
    for chip in (CHIP_CHECKUP, CHIP_CLEAN, CHIP_EXTRAS):
        if chip not in chips:
            chips.append(chip)
    return _msg("suggestions", reply, chips=chips[:4])


def _checkup_reply() -> dict[str, Any]:
    reply = (
        "Give me a few seconds. I'm reading storage, speed, startup, security, installed software and the Cleaner whitelist, "
        "then I'll show you a score with what's wrong and what's already fine."
    )
    if _ACCESS == "observe":
        reply += " Access is Observe, so the report is read-only: I won't prepare a cleaning plan, only tell you what I see."
    elif _ACCESS == "auto":
        reply += " Access is Trusted, so if the report finds safe junk worth clearing, I'll clean that part straight away."
    else:
        reply += " Nothing is changed by the checkup itself; if it finds junk worth clearing, I'll come back with a plan for you to approve."
    return _msg("checkup", reply, audit={"purpose": "full", "mode": "full"})


def _fallback_reply() -> dict[str, Any]:
    reply = (
        "I couldn't tie that to anything I can read on this PC, and I'd rather say so than guess. "
        "I'm a local, rule-based assistant, not a cloud AI: I have no language model, so unusual wording can slip past me.\n\n"
        "Try saying it with one of these words:\n\n"
        "- slow, lagging, \"why is it slow\"\n- clean, junk, temp, cache\n- missing, install, essentials\n- extra, old installers, clutter\n"
        "- disk, space, storage\n- memory, ram, cpu, battery, network, wifi\n- security, antivirus, firewall, updates\n- startup, checkup, suggest\n\n"
        "Or name an app and ask whether it is installed (\"3andi chrome?\" / \"is VLC installed?\"). "
        "Write in English, French, Derja or Arabic script and I'll try to follow."
    )
    return _msg("unknown", reply, chips=STARTER_CHIPS + [CHIP_HELP])


# ----------------------------------------------------------------------------- routing
MAX_TEXT = 600

_GREETING_RE = re.compile(
    r"^(hi+|hello+|hey+|salut|bonjour|bonsoir|aslema|3aslema|aaslema|ahla|ahla bik|salam|salamo? 3likom|slm|yo|cc|coucou|"
    r"sba7? el khir|sbah el khir|good (morning|afternoon|evening)|howdy|hola|labas|ca va|comment ca va|kifek|chhal halek)\b"
)
_THANKS_RE = re.compile(
    r"\b(thanks?|thank you|thx|ty|merci|chokran|shokran|3aychek|3ayshek|t7ayeti|barak ?allah ?oufik|good (bot|job)|"
    r"nice|great|parfait|mrigel|mrigla|bien joue|bravo|excellent)\b"
)
_HELP_RE = re.compile(
    r"\b(help|aide|aidez moi|what can you do|what do you do|commands?|que (peux|sais) tu faire|chnowa tnajem ta3mel|"
    r"tnajem ta3mel chnowa|how do you work|who are you|chkoun enti|what are you|are you (an? )?(ai|bot|chatgpt)|"
    r"tu es (une )?(ia|intelligence)|explique moi|explain yourself)\b"
)
_RECYCLE_RE = re.compile(r"\b(recycle|recycle bin|corbeille|poubelle)\b")
_CHECKUP_RE = re.compile(
    r"\b(checkup|check up|full check|health check|diagnos\w*|diagnostic\w*|bilan|audit|check (my|this|the) (pc|computer|laptop|system|machine)|"
    r"how is my (pc|computer|laptop)|scan my (pc|computer|laptop)|full report|rapport complet|run a check|do a check|inspect my pc|"
    r"3mel checkup|checkup complet|etat de mon pc|how healthy)\b"
)
_CLEANER_PAGE_RE = re.compile(
    r"\b(open (the )?cleaner|cleaner page|page (du )?nettoyeur|ouvre (le )?nettoyeur|nettoyeur|clean manually|manual clean|"
    r"nettoyage manuel|manual pass|open cleaner)\b"
)
_DNS_RE = re.compile(r"\b(flush|dns|ipconfig|resolver cache|cache dns|vfri dns|reset (the )?dns|vider (le )?cache dns)\b")
_UPDATES_RE = re.compile(r"\b(updates?|mise[s]? a jour|mises a jour|hotfix|kb\d{5,}|patch\w*|windows update|maj)\b")
_SECURITY_RE = re.compile(
    r"\b(security|securite|antivirus|anti virus|defender|firewall|pare ?feu|virus|malware|bitlocker|secure boot|uac|"
    r"protection|hacked|hacker|attaque|vulnerab\w*|menace|threats?|am i safe|safe or not|securise)\b"
)
_SLOW_RE = re.compile(
    r"\b(slow|slows|slower|lag|laggy|lagging|sluggish|lent|lente|lents|ralenti|ralentit|performance|freezes?|freezing|stutter\w*|"
    r"t9il|th9il|t9ila|9a3ed yt9al|batii|chay yt9al|pas rapide|pas fluide)\b"
)
_EXTRAS_RE = re.compile(
    r"\b(extra|extras|clutter|encombre\w*|inutile|inutiles|old installers?|installers?|installateurs?|leftovers?|desordre|"
    r"mess|unused files|fichiers inutiles|what can i (delete|remove)|what should i (delete|remove)|zeyed|el zeyed|chnowa zeyed|"
    r"big files|gros fichiers|what.*taking (up )?space|what.*using (my )?space)\b"
)
_MISSING_RE = re.compile(
    r"\b(missing|manquant\w*|manque|manquent|n9es|na9es|na9sa|n9as|what.*install|should i install|do i need|besoin d|"
    r"essentials?|essentiel\w*|recommend.*(apps?|software|programs?)|apps? (i|do i) need|logiciels? (utiles|recommandes?))\b"
)
_INSTALLED_RE = re.compile(
    r"\b(installed|installe\w*|what(?!sapp).*(programs?|apps?|software|logiciels?)|which (programs?|apps?|software)|"
    r"mes programmes|programs list|list (my )?(apps|programs|software)|show (me )?(my )?(apps|programs|software))\b"
)
_CPU_RE = re.compile(r"\b(cpu|processor|processeur|cores?|threads?)\b")
_RAM_RE = re.compile(r"\b(ram|memory|memoire|memoire vive)\b")
_BATTERY_RE = re.compile(r"\b(batter\w*|batterie|charge|charger|chargement|power|alimentation|plugged|branche|on battery)\b")
_NETWORK_RE = re.compile(
    r"\b(network|reseau|internet|wifi|wi fi|connexion|connection|debit|bande passante|bandwidth|download speed|upload speed|"
    r"data usage|consommation data|ethernet|4g|hotspot)\b"
)
_STORAGE_RE = re.compile(
    r"\b(storage|disk space|drive space|free space|space on (my )?(c|disk|drive|pc)|how much (space|storage)|espace libre|"
    r"stockage|ssd|disques?|hard drive|capacite|disk usage|how full)\b"
)
_SYSTEM_RE = re.compile(
    r"\b(system|specs?|specifications?|caracteristiques?|config(uration)?|hardware|materiel|gpu|carte graphique|graphics|"
    r"what (pc|laptop|computer) (is this|do i have)|modele|model|windows version|quelle version|which windows|os version|my pc details)\b"
)
_SUGGEST_RE = re.compile(
    r"\b(suggest\w*|advice|advise|recommend\w*|what should i do|what (do|would) you (suggest|recommend)|organi[sz]\w*|nasa7ni|"
    r"tips?|conseils?|plan d action|optimis\w*|ameliorer|improve|speed up|boost|accelere|acceleration|next steps?|what else|chnowa ta3mel|"
    r"chnowa nasa7ek|how (do|can) i (organi[sz]e|tidy|take care))\b"
)
_STARTUP_KW_RE = re.compile(
    r"\b(startup|start up|starts? (with|when) (windows|boot|login|the pc)|start with windows|demarrage|autostart|auto start|"
    r"launch at (boot|login|startup)|opens? at (boot|login|startup)|opens? when (windows|the pc) starts?|on boot|at boot|at login|"
    r"boot time|boot speed)\b"
)
_CLEAN_RE = re.compile(
    r"\b(clean|cleanup|clear (junk|temp|cache|caches|temp files|the cache)|free up (some )?space|free some space|free space up|"
    r"nettoy\w*|nadh\w*|n9adh\w*|n9ad\w*|junk|fichiers temporaires|temp files?|delete temp|remove temp|gain (some )?space|"
    r"libérer? de l espace|liberer de l espace|gagner de l espace|what can i clean|what.*clean|what to clean|chnowa nnadh[ae]f)\b"
)

_EMPTY_REPLY = "Type a question or pick one of the suggestions below. For example: \"Run a full checkup\" or \"Why is my PC slow?\"."


# ----------------------------------------------------------------------------- understanding layer
# The regex routing in chat() is fast and precise for the phrases Sahri was built around. When it
# finds nothing, this layer folds the message (accents, Arabic script variants, arabizi digits,
# doubled letters) and matches it against a wider vocabulary per topic, with prefix and typo
# tolerance. It is still rule-based: no language model, no API key and no network request.
_FOLD_LATIN = str.maketrans({"3": "a", "7": "h", "5": "k", "2": "a", "4": "a", "8": "g", "6": "t", "9": "q"})
_FOLD_ARABIC = str.maketrans(
    {"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ى": "ي", "ئ": "ي", "ؤ": "و", "ة": "ه", "گ": "ك", "پ": "ب", "ڤ": "ف", "چ": "ش", "ژ": "ج", "ٹ": "ت"}
)
_AR_MARKS = re.compile(r"[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]")


def _fold(text: Any) -> str:
    """Lower-case, strip accents and Arabic diacritics, unify Arabic letter forms, read arabizi digits as letters."""
    s = unicodedata.normalize("NFKD", str(text or ""))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("\u00b4", "'").lower()
    s = _AR_MARKS.sub("", s).translate(_FOLD_ARABIC)

    def _digits(m: re.Match[str]) -> str:
        tok = m.group(0)
        return tok if tok.isdigit() else tok.translate(_FOLD_LATIN)

    s = re.sub(r"[a-z0-9]+", _digits, s)
    s = re.sub(r"([a-z])\1{2,}", r"\1\1", s)
    return re.sub(r"\s+", " ", s).strip()


def _ftokens(f: str) -> list[str]:
    # Arabic letters only: the range deliberately leaves out Arabic punctuation (؟ ، ؛) and digits
    return re.findall(r"[a-z0-9]+|[\u0621-\u064a\u066e-\u06d3\u06fa-\u06ff]+", f)


def _kw_score(kw: str, f: str, ft: list[str]) -> float:
    """Score one folded keyword against the folded message. 1.0 exact word, 0.92 prefix/inflection, ratio on typos."""
    if not kw:
        return 0.0
    if " " in kw:
        return 1.3 if kw in f else 0.0
    if re.search(r"[\u0600-\u06ff]", kw):
        return 1.2 if kw in f else 0.0
    kl = len(kw)
    best = 0.0
    for t in ft:
        if not re.search(r"[a-z]", t):
            continue
        if t == kw:
            return 1.0
        tl = len(t)
        if kl <= 3:
            # short keywords (ram, cpu, dns) only match as a word or with a short plural suffix
            if tl >= 4 and tl <= 5 and t.startswith(kw) and kl >= 3:
                best = max(best, 0.92)
            continue
        if tl >= 4:
            if t.startswith(kw) and tl - kl <= 3:
                best = max(best, 0.92)
                continue
            if kw.startswith(t) and kl - tl <= 1:
                best = max(best, 0.92)
                continue
        if abs(tl - kl) <= 2 + (1 if kl >= 8 else 0):
            r = difflib.SequenceMatcher(None, kw, t).ratio()
            if r >= 0.72:
                best = max(best, r)
    return best


# One vocabulary per topic: English, French, Derja in arabizi, Arabic script. Phrases (with a space)
# and Arabic keywords are matched as substrings of the folded message; Latin words per token.
_LEXICON: dict[str, list[str]] = {
    "help": [
        "help", "aide", "aidez moi", "what can you do", "what do you do", "commands", "commandes", "que peux tu faire",
        "que sais tu faire", "comment tu marches", "how do you work", "what are you", "are you ai", "are you chatgpt",
        "are you a bot", "chatgpt", "une ia", "intelligence artificielle", "explique toi", "explain yourself", "your features",
        "your abilities", "what are your capabilities", "capabilities", "شكون انت", "من انت", "منو انت", "شنوة تنجم تعمل", "شتنحجم تعمل",
        "شني تنجم تعمل", "قدراتك", "امكانياتك", "مساعدة", "ساعدني", "شنيعمل", "شتعمل",
    ],
    "checkup": [
        "checkup", "check up", "check-up", "full check", "health check", "diagnostic", "diagnose", "bilan", "audit",
        "check my pc", "check this pc", "check the pc", "check my computer", "check my laptop", "scan my pc", "scan my computer",
        "scan this pc", "full report", "rapport complet", "health report", "how healthy", "how is my pc", "how is my computer",
        "how is the pc", "etat de mon pc", "etat du pc", "pc health", "system health", "inspect my pc", "check everything",
        "problem", "problems", "probleme", "problemes", "issue", "issues", "what is wrong", "what s wrong", "whats wrong",
        "qu est ce qui ne va pas", "quest ce qui ne va pas", "ou est le probleme", "c est quoi le probleme",
        "فحص", "تشخيص", "تقرير", "صحة الجهاز", "حالة الجهاز", "فحص شامل", "شوفلي الجهاز", "اعمل فحص", "الفحص", "المشكل", "مشكل", "شنوه المشكل", "فما مشكل",
    ],
    "recycle": ["recycle bin", "recycle", "recycle-bin", "corbeille", "poubelle", "سلة المحذوفات", "المحذوفات", "المهملات", "قفة"],
    "dns": ["dns", "flush", "ipconfig", "flush dns", "resolver cache", "vider dns", "vfri dns", "dns cache", "دي ان اس"],
    "clean": [
        "clean", "cleanup", "clean up", "clean-up", "junk", "temp", "temps", "tmp", "temporary", "temporaire", "temporaires",
        "cache", "caches", "nadhaf", "nadhif", "nadhafa", "n9adhaf", "n9adaf", "nadhef", "nadaf", "nadafa", "tandhif", "tan9if",
        "nettoyer", "nettoyage", "nettoie", "nettoye", "menage", "debarrasser", "vider", "vide", "free space", "free up space",
        "espace libre", "liberer", "gagner de l espace", "delete junk", "remove junk", "clear junk", "clear temp", "clear cache",
        "delete temp", "remove temp", "delete cache", "reclaim", "tidy up", "tidy", "كل شي", "كول شي", "نظف", "نضف", "نظافه",
        "تنظيف", "مؤقته", "المؤقته", "مؤقت", "كاش", "مخلفات", "فرغ", "فضاء", "مسح الملفات", "امسح", "احذف المؤقت",
    ],
    "network": [
        "network", "net", "reseau", "internet", "wifi", "wi fi", "wi-fi", "connexion", "connection", "connextion", "debit",
        "bandwidth", "download speed", "upload speed", "ethernet", "4g", "hotspot", "ping", "latence", "latency", "web",
        "انترنت", "إنترنت", "النت", "نت", "واي فاي", "وايفاي", "الشبكه", "شبكه", "كونيكسيون", "كونكسيون", "الكونيكسيون", "دبي", "التدفق",
    ],
    "security": [
        "security", "securite", "antivirus", "anti virus", "anti-virus", "defender", "firewall", "pare feu", "pare-feu", "virus",
        "malware", "bitlocker", "secure boot", "uac", "protection", "hacked", "hacker", "attaque", "vulnerable", "menace",
        "threat", "threats", "am i safe", "safe or not", "securise", "securiser", "spyware", "ransomware", "keylogger",
        "حمايه", "الحمايه", "امان", "الامان", "فيروس", "فيروسات", "انتي فيروس", "انتي", "جدار ناري", "جدار الحمايه", "مخترق",
        "اختراق", "هاكر", "محمي", "محمايه", "الدفاع",
    ],
    "updates": [
        "update", "updates", "mise a jour", "mises a jour", "mise a jours", "maj", "hotfix", "patch", "patches",
        "windows update", "update windows", "up to date", "a jour", "تحديث", "تحديثات", "التحديث", "تحديث ويندوز", "تحديثات ويندوز",
    ],
    "startup": [
        "startup", "start up", "start-up", "autostart", "auto start", "auto-start", "boot", "boot time", "boot speed", "demarrage",
        "demarrer", "starts with windows", "start with windows", "open at boot", "opens at boot", "at login", "at boot", "on boot",
        "login apps", "launch at startup", "بدء التشغيل", "بدء", "الاقلاع", "تشغيل تلقائي", "ستارتب", "ستارت اب", "ستارت",
    ],
    "slow": [
        "slow", "slows", "slower", "slowly", "slowness", "lag", "laggy", "lagging", "sluggish", "lent", "lente", "lents", "lentes",
        "ralenti", "ralentie", "performance", "freeze", "freezes", "freezing", "stutter", "stutters", "stuttering", "t9il", "t9ila",
        "t9al", "yt9al", "yt9l", "th9il", "tqil", "tqila", "ytqal", "ytqel", "t9el", "bati", "batii", "battia", "batit", "battaa",
        "pas rapide", "pas fluide", "rame", "rame beaucoup", "chbik", "mahboul", "mahboul", "mablat", "tard", "lentement", "cpu high",
        "100%", "saturer", "sature", "بطيء", "بطي", "بطيئه", "بطيئ", "تقيل", "تقيله", "ثقيل", "ثقيله", "تقال", "يتقال", "يتقل",
        "تعليق", "يعلق", "معلق", "تعطل", "يتعطل", "كراش", "يهرث", "بطي جدا", "ما يخدمش بالزربة", "شبيك",
        "waj3a", "wja3", "wajaa", "t3aben", "ta3ban", "mrid", "mrib", "وجع", "وجيعه", "تعبان", "تعبانه", "مريض", "مريضه", "يعاني",
    ],
    "extras": [
        "extra", "extras", "zeyed", "zyed", "zayd", "zaid", "zeyda", "clutter", "encombre", "encombrement", "inutile", "inutiles",
        "leftovers", "leftover", "installers", "installer", "installateurs", "desordre", "mess", "unused", "unused files", "reste",
        "restes", "residus", "big files", "gros fichiers", "large files", "what can i delete", "what can i remove",
        "what should i delete", "what should i remove", "what take space", "what is taking space", "what is using space",
        "taking up space", "taking space", "waste", "wasting", "gaspillage", "doublons", "duplicates", "old files", "fichiers inutiles",
        "clutter", "زايد", "الزايد", "زوائد", "فضول", "فاضل", "زحمه", "دوشه", "شنوه الزايد", "المخلفات", "بقايا", "ملفات قديمه", "تكرار",
    ],
    "missing": [
        "missing", "manque", "manquant", "manquants", "manquante", "manquantes", "n9es", "n9esni", "na9es", "na9sa", "n9as", "na9s",
        "n9esni", "need", "needed", "besoin", "essentials", "essentiel", "essentiels", "essentielle", "recommend", "recommends",
        "recommendation", "recommande", "recommandes", "what should i install", "should i install", "what to install",
        "what do i need", "what am i missing", "what is missing", "install", "installer", "logiciels", "logiciel", "programs",
        "programmes", "apps", "applications", "tools", "outils", "browser", "browsers", "navigateur", "navigateurs", "pdf reader",
        "password manager", "gestionnaire de mots de passe", "office suite", "suite bureautique", "backup tool", "screenshot tool",
        "media player", "lecteur multimedia", "archive tool", "outil de compression", "what do i have", "what have i got",
        "what should i have", "what should i get", "what to get", "qu est ce que je dois installer", "que dois je installer",
        "ناقص", "ناقصه", "ناقصني", "ينقصني", "ناقصين", "محتاج", "برامج",
        "تطبيقات", "لازم", "محسوب", "موصي", "موصي", "شنوه ناقص", "شكون ناقص", "الناقص", "ما عنديش", "مانعرفش",
    ],
    "installed": [
        "installed", "installe", "installee", "installes", "installees", "installation", "what programs", "what apps",
        "which programs", "which apps", "list programs", "list apps", "list software", "my programs", "my apps", "mes programmes",
        "mes applications", "mawjoud", "mawjouda", "mawjoudin", "mawjoudah", "existe", "existant", "dispo", "disponible",
        "مثبت", "المثبته", "مثبته", "البرامج المثبته", "التطبيقات المثبته", "شنوه مثبت", "شنية البرامج", "عندي برامج",
    ],
    "cpu": ["cpu", "processor", "processeur", "cores", "core", "threads", "thread", "overclock", "معالج", "المعالج", "بروسيسور", "البروسيسور", "انويه"],
    "ram": ["ram", "memory", "memoire", "memoire vive", "memoire ram", "ddr", "ذاكره", "الذاكره", "رام", "الرام", "رامات", "الرامات", "الذاكره الحيه"],
    "battery": [
        "battery", "batterie", "batteries", "charge", "charger", "chargement", "charging", "plugged", "branche", "branchee",
        "on battery", "power", "alimentation", "autonomie", "chargeur", "plugged in", "battery level", "battery health",
        "بطاريه", "البطاريه", "شارج", "شاحن", "الشاحن", "الطاقه", "طاقه", "تشارج", "شارجير", "بطاريه ضعيفه",
    ],
    "storage": [
        "storage", "disk", "disks", "disk space", "drive space", "drive", "drives", "free space", "space", "stockage", "disque",
        "disques", "disque dur", "ssd", "hdd", "nvme", "hard drive", "capacite", "capacity", "how full", "espace", "espace libre",
        "espace disque", "gigabyte", "gb free", "disk usage", "storage space", "هارد", "الهارد", "هارديسك", "الهارديسك", "قرص", "القرص",
        "اقراص", "مساحه", "المساحه", "مساحه القرص", "تخزين", "التخزين", "ديسك", "القرص الصلب", "قداش مساحه", "شحال مساحه", "الستوكاج",
    ],
    "system": [
        "system", "systeme", "specs", "spec", "specifications", "caracteristiques", "config", "configuration", "hardware", "materiel",
        "gpu", "graphics", "carte graphique", "carte graphique", "gfx", "windows version", "os version", "version windows",
        "version de windows", "version mta3 windows", "version mta3", "version du pc", "win 11", "win 10", "win11", "win10",
        "windows 11", "windows 10", "modele", "model", "what pc", "what laptop", "what computer", "which pc", "which laptop",
        "my pc details", "pc details", "about my pc", "about this pc", "system info", "system information", "computer info",
        "نظام", "النظام", "مواصفات", "المواصفات", "كرت الشاشه", "كارت الشاشه", "كرت", "ويندوز", "نسخه ويندوز", "نوع الجهاز",
        "جهازي شنوه", "مكونات", "المكونات", "معلومات الجهاز", "شنوه مواصفات", "caracteristique",
    ],
    "suggest": [
        "suggest", "suggestion", "suggestions", "advice", "advise", "recommend", "recommendation", "recommendations", "organize",
        "organise", "organiser", "organisation", "organization", "nasa7ni", "nasi7a", "nasa7ek", "nasayeh", "tips", "tip",
        "conseils", "conseil", "optimize", "optimise", "optimisation", "optimization", "improve", "improvement", "ameliorer",
        "amelioration", "speed up", "boost", "next steps", "what else", "what next", "what now", "how do i organize",
        "how to organize", "how do i tidy", "take care of my pc", "plan d action", "accelere", "acceleration",
        "ranger", "range", "rangement", "ranger mon pc", "ranger le pc", "organiser mon pc", "organise mon pc", "tidy my pc",
        "clean up my pc", "what should i do", "que faire", "que dois je faire", "qu est ce que je fais",
        "نصيحه", "نصائح", "انصحني", "تنظيم", "نظم", "تحسين", "تسريع", "شنوه نعمل", "شتنصحني", "اقتراح", "اقتراحات", "مقترحات", "شنوه بعد", "و بعد شنوه", "شنوه الحل", "نعمل شنوه",
    ],
    "greet": [
        "salam", "salamo alikom", "aslema", "aaslema", "ahla", "ahla bik", "marhba", "marhaba", "hello", "hi", "hey", "salut",
        "bonjour", "bonsoir", "coucou", "hola", "good morning", "good afternoon", "good evening", "howdy", "yo", "cc", "sbah el khir",
        "sba7 el khir", "سلام", "السلام عليكم", "سلام عليكم", "مرحبا", "اهلا", "أهلا", "هاي", "هلو", "صباح الخير", "مساء الخير", "صباحو", "عسلامه",
    ],
    "thanks": [
        "thanks", "thank you", "thank u", "thx", "merci", "merci beaucoup", "chokran", "shokran", "choukran", "3aychek", "3ayshek",
        "t7ayeti", "barak allah oufik", "good bot", "good job", "nice", "great", "parfait", "mrigel", "mrigla", "bravo", "excellent",
        "شكرا", "يعطيك الصحه", "يعطيك الصحة", "مشكور", "تسلم", "بارك الله فيك", "شكرا برشه", "ميرسي", "احسنت",
    ],
    "howru": [
        "how are you", "how r u", "how are u", "how are ya", "how do you feel", "how is it going", "how s it going", "hows it going",
        "what s up", "whats up", "whassup", "wassup", "sup", "comment ca va", "comment vas tu", "comment tu vas", "ca va", "ca va bien",
        "kifek", "kifech 7alek", "kifech halek", "chhal halek", "7alek", "7walek", "a7welek", "a7walek", "labas", "labes", "labas 3lik",
        "chnowa a7walek", "kif el 7al", "كيف حالك", "كيفك", "كيف الحال", "شحال حالك", "لاباس", "شنية احوالك", "اخبارك", "أخبارك",
        "شني اخبارك", "كيف امورك", "عامل كيف", "كيفاش انت",
    ],
    "time": ["what time", "time now", "current time", "the time", "heure", "quelle heure", "il est quelle heure", "heure actuelle", "قداش في الساعه", "الساعه قداش", "شحال الساعه", "شنية الساعه", "وقتاش", "الساعه"],
    "date": ["what date", "date today", "today s date", "what day", "which day", "what is the date", "quelle date", "quel jour", "on est quel jour", "la date", "تاريخ اليوم", "شنية التاريخ", "قداش التاريخ", "اليوم شنوه", "شنوه النهار", "اي يوم", "التاريخ"],
    "bye": ["bye", "goodbye", "good bye", "see you", "see ya", "later", "ciao", "a plus", "a bientot", "au revoir", "bonne nuit", "good night", "bselama", "bslama", "bye bye", "tchao", "tchaw", "بسلامه", "الى اللقاء", "وداعا", "تصبح علي خير", "نشوفك"],
    "power": [
        "shutdown", "shut down", "shut down pc", "shut down the pc", "shut down my pc", "power off", "turn off the pc", "turn off my pc",
        "turn off pc", "turn off computer", "restart pc", "restart the pc", "restart my pc", "restart computer", "reboot", "reboot pc",
        "sleep pc", "sleep mode", "hibernate", "log off", "logoff", "sign out", "lock the pc", "lock my pc", "redemarrer",
        "redemarre", "eteindre", "eteins", "mettre en veille", "verrouiller", "fermer le pc", "fermer mon pc", "طفي", "اطفي", "طفي الجهاز",
        "اقفل", "سكر الجهاز", "ريستارت", "اعاده تشغيل", "اعد تشغيل", "اقفل الكمبيوتر", "سبات", "وضع السبات", "قفل الجهاز",
    ],
    "offtopic": [
        "write", "write me", "poem", "poetry", "essay", "story", "letter", "email", "translate", "translation", "traduire",
        "traduction", "traduis", "joke", "jokes", "blague", "blagues", "funny", "raconte", "histoire", "chanson", "song", "recipe",
        "recette", "weather", "meteo", "news", "actualite", "actualites", "football", "match", "score", "who won", "movie", "film",
        "capital of", "president", "religion", "politics", "politique", "math", "calculate", "combien font", "poeme", "redige",
        "resume", "summarize", "summary", "explain quantum", "philosophy", "philosophie", "python code", "javascript code",
        "write code", "love", "poeme d amour", "قصيده", "شعر", "ترجمه", "ترجم", "نكته", "اضحكني", "اكتب", "رساله", "مقال", "قصه",
        "حكايه", "اغنيه", "طقس", "اخبار", "ماتش", "كوره", "فيلم", "مسلسل", "سياسه", "دين", "رياضيات", "احسب", "لخص", "ملخص", "كود", "برمجه",
    ],
    "uninstall": [
        "uninstall", "uninstaller", "remove program", "remove app", "remove software", "desinstaller", "desinstallation", "desinstalle",
        "supprimer un programme", "supprimer une application", "supprimer logiciel", "nzid n7i", "nheb n7i", "kifech n7i",
        "kifech nzid n7i", "n7i program", "n7i app", "n7i logiciel", "how to remove", "how do i remove", "how to uninstall",
        "how do i uninstall", "get rid of", "ازاله", "حذف برنامج", "حذف تطبيق", "نحي برنامج", "نحي", "كيفاش نحي", "كيف نحذف", "الغاء تثبيت",
    ],
}
_SEM_KEYS: list[tuple[str, list[str]]] = [(intent, [_fold(k) for k in kws]) for intent, kws in _LEXICON.items()]


def _semantic_match(f: str) -> tuple[str | None, float, int]:
    """Best topic for a folded message. Strong (>= 0.86) wins; otherwise a weak typo hint (0.72-0.86)."""
    ft = _ftokens(f)
    s_intent: str | None = None
    s_score = 0.0
    s_hits = 0
    w_intent: str | None = None
    w_score = 0.0
    for intent, kws in _SEM_KEYS:
        best = 0.0
        hits = 0
        for k in kws:
            sc = _kw_score(k, f, ft)
            if sc > best:
                best = sc
            if sc >= 0.86:
                hits += 1
        if best >= 0.86:
            if best > s_score or (best == s_score and hits > s_hits):
                s_intent, s_score, s_hits = intent, best, hits
        elif best > w_score:
            w_intent, w_score = intent, best
    if s_intent is not None:
        return s_intent, s_score, s_hits
    if w_intent is not None and w_score >= 0.72:
        return w_intent, w_score, 0
    return None, 0.0, 0


_TOPIC_LABEL = {
    "help": "what I can do", "checkup": "a checkup of this PC", "recycle": "the Recycle Bin", "dns": "the DNS cache",
    "clean": "cleaning junk", "network": "the network", "security": "security", "updates": "Windows updates",
    "startup": "startup apps", "slow": "why the PC is slow", "extras": "what is extra on this PC", "missing": "what's missing",
    "installed": "installed programs", "cpu": "the CPU", "ram": "memory", "battery": "the battery", "storage": "disk space",
    "system": "this PC's specs", "suggest": "what to do next", "greet": "greetings", "thanks": "that", "howru": "how I'm doing",
    "time": "the time", "date": "the date", "bye": "that", "power": "power controls", "offtopic": "that question",
    "uninstall": "uninstalling an app",
}


def _chitchat_reply(kind: str) -> dict[str, Any]:
    """Small talk and honesty replies. No topic data is invented; the numbers come from this PC."""
    if kind == "howru":
        facts = quick_facts()
        bat = facts.get("battery")
        disk = facts.get("sysdisk") or {}
        readout = [
            {"k": "CPU load", "v": f"{float(facts.get('cpu') or 0):.0f}%", "tone": "plain"},
            {"k": "Memory in use", "v": f"{float(facts.get('mem_pct') or 0):.0f}% of {fmt_bytes(facts.get('mem_total'))}", "tone": "plain"},
        ]
        if disk:
            readout.append({"k": f"Drive {disk.get('mount')} free", "v": fmt_bytes(disk.get("free")), "tone": "plain"})
        if bat:
            readout.append({"k": "Battery", "v": f"{bat['percent']}% · {'plugged in' if bat['plugged'] else 'on battery'}", "tone": "good" if bat["plugged"] or bat["percent"] >= 30 else "warn"})
        reply = (
            "Doing well, thanks for asking. I'm a local assistant, so I don't get tired: I just read this PC's numbers. "
            f"Right now the CPU is at {float(facts.get('cpu') or 0):.0f}% and memory is {float(facts.get('mem_pct') or 0):.0f}% used."
        )
        return _msg("howru", reply, readout=readout, chips=[CHIP_CHECKUP, CHIP_SLOW, CHIP_HELP])
    if kind == "identity":
        reply = (
            "I'm Sahri Agent, the assistant built into Sahri. I'm local and rule-based: no cloud AI, no account, no API key, "
            "and nothing you type leaves this PC.\n\n"
            "That is also my limit: I can't write essays, translate your messages or answer general-knowledge questions. "
            "What I do is read this PC (drives, memory, CPU, battery, startup apps, installed software, security, junk) and "
            "answer from those numbers, or prepare a change for you to approve.\n\n"
            "I read English, French, Derja in arabizi and Arabic script. My replies come back in English for now."
        )
        return _msg("identity", reply, chips=[CHIP_HELP, CHIP_CHECKUP, CHIP_SUGGEST])
    if kind == "time":
        now = datetime.now()
        return _msg("time", f"It's {now.strftime('%H:%M')} on this PC ({now.strftime('%A')}). That's the clock Windows reports.", chips=[CHIP_CHECKUP, CHIP_HELP])
    if kind == "date":
        now = datetime.now()
        return _msg("date", f"Today is {now.strftime('%A')}, {now.day} {now.strftime('%B %Y')} on this PC.", chips=[CHIP_CHECKUP, CHIP_SUGGEST])
    if kind == "greet":
        return greeting_payload()
    if kind == "thanks":
        return _msg("thanks", "You're welcome. Ask me anything else about this PC, or tell me if something is still bothering you.", chips=[CHIP_CHECKUP, CHIP_SUGGEST])
    if kind == "bye":
        return _msg("bye", "See you. I stay right here on this PC whenever you want a check on it.", chips=[CHIP_CHECKUP, CHIP_SUGGEST])
    if kind == "power":
        return _msg(
            "power",
            "I can't shut down, restart, sleep or lock Windows. That isn't in my toolbox, and I'd rather say so than pretend. "
            "Use the Windows Start menu for restart or shut down; close Sahri whenever you are done with it.",
            chips=[CHIP_CHECKUP, CHIP_SUGGEST],
        )
    reply = (
        "That one is outside my lane. I'm a local, rule-based assistant inside Sahri, not a cloud AI: I can't write texts, "
        "translate, tell jokes or answer general-knowledge questions.\n\n"
        "What I can do is read this PC and help you look after it: what's missing or extra, why it's slow, CPU, memory, "
        "battery, network, storage, security, updates, a scored checkup, and cleaning plans that wait for your approval."
    )
    return _msg("offtopic", reply, chips=[CHIP_CHECKUP, CHIP_SLOW, CHIP_MISSING, CHIP_SUGGEST])


# ---- app lookup: "3andi chrome?", "is VLC installed", "n7eb nnajjem X", "kifech n7i X" ----
# Keys and targets are compact lower-case forms: digits kept as typed (7zip), everything else folded.
_APP_ALIASES: dict[str, str] = {
    "chrome": "chrome", "googlechrome": "googlechrome", "edge": "microsoftedge", "firefox": "firefox", "mozilla": "firefox",
    "brave": "brave", "opera": "opera", "vivaldi": "vivaldi", "chromium": "chromium",
    "7zip": "7zip", "hzip": "7zip", "sevenzip": "7zip", "winrar": "winrar", "rar": "winrar", "peazip": "peazip", "winzip": "winzip",
    "vlc": "vlc", "mpv": "mpv", "potplayer": "potplayer", "kmplayer": "kmplayer",
    "office": "office", "word": "office", "excel": "office", "powerpoint": "office", "libreoffice": "libreoffice", "wps": "wpsoffice",
    "acrobat": "acrobat", "adobe": "adobe", "foxit": "foxit", "sumatra": "sumatra", "pdf24": "pdf24", "pdfgear": "pdfgear",
    "telegram": "telegram", "whatsapp": "whatsapp", "discord": "discord", "zoom": "zoom", "teams": "teams", "skype": "skype",
    "viber": "viber", "signal": "signal", "steam": "steam", "spotify": "spotify", "python": "python", "node": "nodejs",
    "nodejs": "nodejs", "git": "git", "java": "java", "bitwarden": "bitwarden", "keepass": "keepass", "keepassxc": "keepass",
    "1password": "1password", "dashlane": "dashlane", "sharex": "sharex", "greenshot": "greenshot", "lightshot": "lightshot",
    "obs": "obsstudio", "snagit": "snagit", "dropbox": "dropbox", "onedrive": "onedrive", "googledrive": "googledrive",
    "idm": "internetdownloadmanager", "idman": "internetdownloadmanager", "anydesk": "anydesk", "teamviewer": "teamviewer",
    "vscode": "visualstudiocode", "visualstudio": "visualstudio", "epic": "epicgames", "ubisoft": "ubisoft", "battlenet": "battlenet",
    "winamp": "winamp", "audacity": "audacity", "gimp": "gimp", "photoshop": "photoshop", "notepad": "notepad",
    "telechargement": "internetdownloadmanager", "free": "free", "utorrent": "utorrent", "qbittorrent": "qbittorrent",
    # Arabic script names
    "كروم": "chrome", "جوجل": "googlechrome", "فايرفوكس": "firefox", "فايرفوكس": "firefox", "ايدج": "microsoftedge",
    "وورد": "office", "ورد": "office", "اوفيس": "office", "افيس": "office", "اكسل": "office", "اكسيل": "office",
    "ليبر": "libreoffice", "ادوبي": "adobe", "اكروبات": "acrobat", "قارئ": "reader", "فوتوشوب": "photoshop",
    "تليجرام": "telegram", "تلجرام": "telegram", "واتساب": "whatsapp", "واتس": "whatsapp", "ديسكورد": "discord",
    "زوم": "zoom", "تيمز": "teams", "سكايب": "skype", "ستيم": "steam", "سبوتيفاي": "spotify", "سبوتيفى": "spotify",
    "بايثون": "python", "بايثن": "python", "جافا": "java", "جيت": "git", "وينرار": "winrar", "ونرار": "winrar",
    "زيب": "7zip", "الزيب": "7zip", "بت": "bitwarden", "بتواردن": "bitwarden", "كيباس": "keepass",
}
_APP_STOP = {
    "is", "are", "was", "were", "do", "does", "did", "i", "u", "you", "we", "my", "me", "mine", "this", "that", "the", "a", "an",
    "on", "in", "of", "to", "for", "with", "at", "from", "and", "or", "not", "no", "yes", "there", "here", "have", "has", "got",
    "it", "its", "pc", "computer", "laptop", "machine", "system", "windows", "win", "please", "plz", "now", "still", "any",
    "what", "which", "who", "where", "when", "how", "why", "whats", "check", "checker", "tell", "show", "list", "find", "look",
    "know", "installed", "installe", "installee", "installes", "installees", "mawjoud", "mawjouda", "mawjoudin", "mawjoudah",
    "aandi", "aandek", "aandou", "aandha", "andek", "andi", "andou", "el", "al", "fi", "f", "mta3", "ta3", "men", "mel",
    "sur", "mon", "ma", "mes", "ce", "cette", "est", "sont", "que", "qui", "quoi", "j", "ai", "as", "t", "tu", "il", "elle",
    "y", "en", "dans", "un", "une", "des", "le", "la", "les", "de", "du", "et", "ou", "present", "presente", "dispo",
    "disponible", "existe", "existant", "nheb", "nnajjem", "najjem", "nsabbet", "sabbet", "install", "installer",
    "installation", "telecharger", "download", "telecharge", "bro", "khouya", "sahbi", "sahbe", "yezi", "chwaya", "barcha",
    "barche", "bech", "vrm", "vraiment", "version", "versions", "verifier", "verifie", "si", "if", "whether", "نحب", "نجم", "نصب",
    "تثبيت", "انستول", "عندي", "عندك", "عندو", "عندها", "موجود", "موجوده", "مثبت", "مثبته", "هل", "في", "على", "من", "ال", "شنوه",
    "شنية", "واش", "برشه", "شويه", "كان", "يا", "desinstaller", "uninstall", "remove", "supprimer", "n7i", "nhi", "nzid", "kifech",
    "comment", "how", "to", "get", "rid", "ازاله", "حذف", "نحي", "كيفاش", "كيف",
    # hardware and PC nouns are topics, not app names
    "gpu", "graphics", "carte", "graphique", "ram", "memory", "memoire", "cpu", "processor", "processeur", "disk", "storage",
    "ssd", "hdd", "battery", "batterie", "wifi", "network", "internet", "bluetooth", "camera", "webcam", "microphone", "mic",
    "sound", "audio", "screen", "ecran", "keyboard", "clavier", "mouse", "souris", "touchpad", "printer", "imprimante",
    "updates", "update", "startup", "junk", "temp", "cache", "cleaner", "antivirus", "defender", "firewall", "virus",
    "سطح", "المكتب", "ذاكره", "الذاكره", "رام", "الرام", "معالج", "المعالج", "كرت", "الكرت", "الشاشه", "بطاريه", "البطاريه",
    "انترنت", "الانترنت", "واي", "فاي", "الواي", "الفاي", "قرص", "القرص", "مساحه", "المساحه", "نظام", "النظام", "هارد", "الهارد",
    # question words and quantifiers
    "chnowa", "chnawa", "chnoua", "chnou", "chnia", "chneya", "شنوه", "شنية", "شني", "شنو", "اشنو", "شكون", "علاش", "ليش", "فوقاش",
    "وقتاش", "قداش", "قداه", "شحال", "kifech", "kifach", "kifech", "3lech", "alech", "علاش", "وين", "فين", "9adeh", "9adech",
    "kadech", "chhal", "chnowa", "much", "many", "combien", "كم", "هل", "ماهو", "ماهي", "شنية", "واش", "ايه", "اي",
    # installer nouns / verbs never name an app
    "installers", "installer", "installateurs", "installateur", "desinstaller", "desinstalle", "uninstaller", "installations",
    # asking about a topic rather than naming an app: "nheb nese2el 3ala el securite"
    "aala", "ala", "3ala", "على", "nese2el", "nse2el", "nseel", "es2el", "se2el", "as2el", "neseel", "تسول", "نسال", "اسال", "نسول", "سؤال", "حول",
    "about", "sur", "propos", "sujet", "securite", "security", "haja", "7aja", "chay", "حاجه", "شي", "شئ", "bara", "باش", "بش", "المجال", "موضوع",
    # "I want to know what's installed": knowing verbs and generic program words are not app names
    "naref", "na3ref", "n3ref", "a3ref", "3ref", "know", "savoir", "connaitre", "programme", "programmes", "program",
    "programs", "app", "apps", "application", "applications", "logiciel", "logiciels", "برنامج", "برامج", "تطبيق", "تطبيقات",
    # essential categories are topics, not app names
    "browser", "browsers", "navigateur", "navigateurs", "archive", "archiveur", "backup", "sauvegarde", "messaging",
    "screenshot", "screenshots", "capture", "reader", "lecteur", "player", "gestionnaire", "password", "passwords", "mot",
    "mots", "passe", "bureautique", "انتي", "فيروس", "فيروسات", "مضاد", "حمايه",
    # vague nouns: "do I have a problem / enough space" is a topic question, not an app name
    "problem", "problems", "probleme", "problemes", "issue", "issues", "enough", "assez", "beaucoup", "barcha", "barche",
    "مشكل", "المشكل", "مشاكل", "كفايه", "برشه",
    # folders: "clean my downloads" is a cleaning request, not the app "Internet Download Manager"
    "downloads", "telechargements", "telechargement", "desktop", "bureau", "document", "documents", "dossier", "dossiers",
    "folder", "folders", "recycle", "corbeille", "التحميل", "التنزيلات", "سطح", "المستندات", "مجلد", "مجلدات",
    "file", "files", "fichier", "fichiers", "ملف", "ملفات", "taches", "tasks", "processus", "processes", "process", "services",
    # praise words: "3andi PC mrigel?" is a question about the PC, not thanks
    "mrigel", "mrigla", "bravo", "parfait", "excellent", "good", "nice", "great", "مريغل", "برافو",
    # greetings and question nouns that sometimes ride along with "3andi" ("aslema, 3andi so2el")
    "aslema", "asslema", "salam", "salem", "bonjour", "bonsoir", "hello", "hi", "so2el", "s2el", "soel", "su2al", "question",
    "questions", "سؤال", "سلام", "عسلامه",
}
_APP_STOP_F = {_fold(w) for w in _APP_STOP}
# Strong cues: the message really asks whether something is on the PC ("3andi X?", "is X installed", "j'ai X ?").
_LOOKUP_STRONG_RE = re.compile(
    r"\b(aandi|aandek|aandou|aandha|andek|andi|andou|andha|mawjoud\w*|installed|installe\w*|present\w*|dispo|disponible|existe\w*)\b|"
    r"\b(j ai|ai je|est ce que j ai|do i have|is there)\b|عندي|عندك|عندو|عندها|موجود|مثبت|هل عندي"
)
# Install cues: "nheb nnajjem X", "how to install X", "telecharger X". A miss gets the honest "I can't install" answer.
# Note: the noun "downloads" / "telechargements" is a folder, not an install request, so it is deliberately not matched.
_INSTALL_CUE_RE = re.compile(
    r"\b(nheb|nnajjem|najjem|nsabbet|sabbet|install\w*|download|downloading|telecharger|telecharge|telechargez)\b|نحب|نجم|نصب|ثبت|حمل"
)
# Weak cues: only count when the message names an app that is actually installed.
_LOOKUP_WEAK_RE = re.compile(r"\b(have|has|got|check|checker|checking|voir|verifier|verifie|verifiez)\b|تاكد|تحقق")
# Probe verbs: a weak cue that looks at something ("check vlc", "verifie chrome") may miss: that miss is still an app answer.
_LOOKUP_PROBE_RE = re.compile(r"\b(check|checker|checking|voir|verifier|verifie|verifiez)\b|تاكد|تحقق")


def _compact(s: str) -> str:
    return re.sub(r"[^a-z0-9\u0600-\u06ff]+", "", s)


_APP_ALIASES_F = {_compact(_fold(k)): v for k, v in _APP_ALIASES.items()}


def _app_candidates(f: str) -> list[str]:
    return [t for t in _ftokens(f) if t not in _APP_STOP_F and len(t) >= 2 and not t.isdigit()]


def _raw_compact(name: str) -> str:
    """Compact form that keeps arabizi digits as typed, so '7-Zip' and '7zip' can meet."""
    s = _norm(name)
    s = _AR_MARKS.sub("", s).translate(_FOLD_ARABIC)
    return _compact(s)


def _alias_target(cands: list[str]) -> str | None:
    for c in cands:
        hit = _APP_ALIASES_F.get(_compact(c))
        if hit:
            return hit
    return None


def _app_score(app: dict[str, Any], cands: list[str]) -> float:
    name_f = _fold(app.get("name") or "")
    name_toks = set(_ftokens(name_f))
    best = 0.0
    target = _alias_target(cands)
    if target and target in _raw_compact(app.get("name") or ""):
        best = 1.0
    for c in cands:
        for t in name_toks:
            if c == t:
                best = max(best, 1.0)
            elif len(c) >= 3 and len(t) >= 3:
                if (t.startswith(c) and len(t) - len(c) <= 3) or (c.startswith(t) and len(c) - len(t) <= 1):
                    best = max(best, 0.9)
                elif abs(len(t) - len(c)) <= 2:
                    r = difflib.SequenceMatcher(None, c, t).ratio()
                    if r >= 0.84:
                        best = max(best, r)
    return best


def _find_apps(apps: list[dict[str, Any]], cands: list[str]) -> list[tuple[float, dict[str, Any]]]:
    hits = [(_app_score(a, cands), a) for a in apps]
    hits = [h for h in hits if h[0] >= 0.86]
    hits.sort(key=lambda h: (-h[0], str(h[1].get("name", "")).lower()))
    return hits


def _app_line(app: dict[str, Any]) -> str:
    bits = []
    if app.get("version"):
        bits.append(f"version {app['version']}")
    if app.get("publisher"):
        bits.append(str(app["publisher"]))
    if app.get("size_kb"):
        bits.append(fmt_bytes(int(app["size_kb"]) * 1024))
    tail = f" ({', '.join(bits)})" if bits else ""
    return f"{app.get('name')}{tail}"


def _app_not_found(cands: list[str], apps: list[dict[str, Any]], raw: str = "") -> dict[str, Any]:
    shown = re.sub(r"\s+", " ", str(raw or "")).strip()[:70].rstrip(" ?!؟.")
    if not shown:
        shown = " ".join(cands)[:70]
    scored: list[tuple[float, str]] = []
    for a in apps:
        sc = _app_score(a, cands)
        if sc > 0.45:
            scored.append((sc, str(a.get("name"))))
    scored.sort(key=lambda h: (-h[0], h[1].lower()))
    near = [n for _s, n in scored[:3]]
    reply = f"I looked through the {len(apps)} installed programs Windows lists, and nothing there matches an app name in \"{shown}\"."
    if near:
        reply += "\n\nClosest names in the list: " + ", ".join(near) + "."
        reply += "\nIf one of those is what you meant, ask me again with that name."
    reply += (
        "\n\nIf it really isn't installed, I can't install it for you. Get it from the publisher's official site, or from "
        "the Microsoft Store, or with `winget install` in a terminal. After installing, ask me again and I'll confirm it shows up."
    )
    return _msg("app_missing", reply, readout=[{"k": "Installed programs", "v": str(len(apps)), "tone": "plain"}], chips=[CHIP_MISSING, CHIP_EXTRAS, CHIP_CHECKUP])


_TOPIC_GUARD_RES = (
    "_CHECKUP_RE", "_CLEANER_PAGE_RE", "_CLEAN_RE", "_DNS_RE", "_UPDATES_RE", "_SECURITY_RE", "_SLOW_RE", "_EXTRAS_RE",
    "_CPU_RE", "_RAM_RE", "_BATTERY_RE", "_NETWORK_RE", "_STORAGE_RE", "_SYSTEM_RE", "_SUGGEST_RE", "_STARTUP_KW_RE", "_RECYCLE_RE",
)


def _topic_regex_hit(raw: str) -> bool:
    """True when a message with no matching app name still clearly asks about a PC topic ("do I have enough disk space")."""
    n = _norm(raw)
    for name in _TOPIC_GUARD_RES:
        rx = globals().get(name)
        if rx is not None and rx.search(n):
            return True
    return False


def _app_lookup(f: str, raw: str = "", strong_only: bool = False, miss_only: bool = False) -> dict[str, Any] | None:
    """Answer "do I have X" / "I want to install X" from the real installed-software list. None = not an app question.

    miss_only is the safety-net call from _semantic_reply: only the "nothing matches" answer for a strong cue is returned,
    so a message that reached the fallback still gets an honest app answer instead of the generic one.
    """
    strong = bool(_LOOKUP_STRONG_RE.search(f))
    install_cue = bool(_INSTALL_CUE_RE.search(f))
    weak = bool(_LOOKUP_WEAK_RE.search(f))
    probe = bool(_LOOKUP_PROBE_RE.search(f))
    if not strong and not install_cue and (strong_only or not weak):
        return None
    cands = _app_candidates(f)
    if not cands:
        return None
    apps = software()
    if not apps:
        return None
    hits = _find_apps(apps, cands)
    if hits:
        if miss_only:
            return None
        top = hits[0][1]
        reply = f"Yes. It's on this PC: {_app_line(top)}."
        if install_cue and not strong:
            reply = f"It's already on this PC: {_app_line(top)}. Nothing to install."
        others = [h[1] for h in hits[1:4] if h[1].get("name") != top.get("name")]
        if others:
            reply += "\n\nAlso matching: " + ", ".join(f"{a.get('name')}" + (f" ({a.get('version')})" if a.get("version") else "") for a in others) + "."
        readout = [
            {"k": "Name", "v": str(top.get("name")), "tone": "good"},
            {"k": "Version", "v": str(top.get("version") or "not reported"), "tone": "plain"},
        ]
        if top.get("publisher"):
            readout.append({"k": "Publisher", "v": str(top.get("publisher")), "tone": "plain"})
        if top.get("size_kb"):
            readout.append({"k": "Size", "v": fmt_bytes(int(top["size_kb"]) * 1024), "tone": "plain"})
        readout.append({"k": "Installed for", "v": "all users" if top.get("scope") == "machine" else "this user", "tone": "plain"})
        return _msg("app_found", reply, readout=readout, chips=[CHIP_EXTRAS, CHIP_MISSING, CHIP_CHECKUP])
    if not (strong or install_cue or (weak and probe and not miss_only)):
        return None
    if miss_only and not strong:
        return None
    if (strong or weak) and _topic_regex_hit(raw):
        # "do I have enough disk space", "check disk space": a topic question, not a missing app
        return None
    return _app_not_found(cands, apps, raw)


def _uninstall_reply(f: str) -> dict[str, Any]:
    cands = _app_candidates(f)
    apps = software() if cands else []
    hits = _find_apps(apps, cands) if (apps and cands) else []
    reply = (
        "I can't uninstall programs: that isn't in my toolbox, and I won't pretend a plan will do it. "
        "The clean way is Windows itself: open Settings, go to Apps, then Installed apps, find the program, "
        "choose Uninstall and follow its own uninstaller. With winget in a terminal you can also run "
        "`winget uninstall \"name of the app\"`."
    )
    readout: list[dict[str, Any]] = []
    if hits:
        app = hits[0][1]
        reply = (
            f"I can't uninstall programs: that isn't in my toolbox. {app.get('name')} is installed on this PC "
            f"({_app_line(app)}). To remove it, open Settings, go to Apps, then Installed apps, find it there, "
            "choose Uninstall and follow its own uninstaller."
        )
        readout = [
            {"k": "App", "v": str(app.get("name")), "tone": "plain"},
            {"k": "Where", "v": "Installed apps", "tone": "plain"},
        ]
    reply += "\n\nDon't delete its folder by hand: the program leaves registry entries and services behind. If you want, ask me \"what is extra on my PC?\" to see leftover installers and junk first."
    return _msg("uninstall", reply, readout=readout, chips=[CHIP_EXTRAS, CHIP_CLEAN, CHIP_CHECKUP])


def _semantic_reply(n: str, f: str, raw: str = "") -> dict[str, Any]:
    """Second chance for a message no regex matched: find the closest topic in _LEXICON and answer it."""
    intent, score, _hits = _semantic_match(f)
    if intent is None:
        # Last check before the generic reply: did the message name an app that isn't installed ("3andi chrome?")?
        miss = _app_lookup(f, raw, miss_only=True)
        if miss is not None:
            return miss
        return _fallback_reply()
    weak = score < 0.86
    if intent in ("greet", "thanks") and _LOOKUP_STRONG_RE.search(f):
        # "3andi PC mrigel?" reads like praise but asks "do I have a good PC": that is a health question.
        intent, weak = "checkup", False
    if intent in ("howru", "identity", "time", "date", "greet", "thanks", "bye", "power", "offtopic"):
        return _chitchat_reply(intent)
    if intent == "help":
        out = _help_reply()
    elif intent == "checkup":
        out = _checkup_reply()
    elif intent == "recycle":
        out = _recycle_reply()
    elif intent == "dns":
        out = _dns_reply()
    elif intent == "clean":
        out = _clean_reply(f)
    elif intent == "network":
        out = _network_reply()
    elif intent == "security":
        out = _security_reply()
    elif intent == "updates":
        out = _updates_reply()
    elif intent == "startup":
        out = _startup_reply(n, set(_tokens(n)) | set(_ftokens(f)), True)
    elif intent == "slow":
        out = _slow_reply()
    elif intent == "extras":
        out = _extras_reply()
    elif intent in ("missing", "installed"):
        out = _software_reply(n, intent == "missing")
    elif intent == "cpu":
        out = _cpu_reply()
    elif intent == "ram":
        out = _ram_reply()
    elif intent == "battery":
        out = _battery_reply()
    elif intent == "storage":
        out = _storage_reply()
    elif intent == "system":
        out = _system_reply()
    elif intent == "suggest":
        out = _suggestions_reply()
    elif intent == "uninstall":
        out = _uninstall_reply(f)
    else:
        return _fallback_reply()
    if weak:
        label = _TOPIC_LABEL.get(intent, "that")
        out["reply"] = f"I'm not sure I read that exactly, but here is what I have on {label}:\n\n" + str(out.get("reply") or "")
    return out


def chat(text: Any) -> dict[str, Any]:
    raw = str(text or "").strip()
    if not raw:
        return _msg("empty", _EMPTY_REPLY, chips=STARTER_CHIPS)
    if len(raw) > MAX_TEXT:
        return _msg(
            "too_long",
            f"That message is {len(raw)} characters long, over my {MAX_TEXT} limit. I'm a local rule-based assistant, so short direct questions work best: one thing at a time.",
            chips=STARTER_CHIPS,
        )
    n = _norm(raw)
    toks = _tokens(n)
    n_tokens = set(toks)

    # 1. Answers to a waiting plan come first, so "ey" / "le" are never read as anything else.
    if _is_deny(raw):
        return _decision_reply(False)
    if _is_approve(raw):
        return _decision_reply(True)

    # 2. Small talk. "3andi PC mrigel?" contains a thanks-like word but asks a real question: the lookup cue wins.
    f = _fold(raw)
    lookup_cue = bool(_LOOKUP_STRONG_RE.search(f))
    if len(toks) <= 6 and _GREETING_RE.search(n) and not lookup_cue:
        return greeting_payload()
    if len(toks) <= 5 and _THANKS_RE.search(n) and not lookup_cue:
        return _msg(
            "thanks",
            "You're welcome. Ask me anything else about this PC, or tell me if something is still bothering you.",
            chips=[CHIP_CHECKUP, CHIP_SUGGEST],
        )

    # 3. Access level by chat.
    level = _match_access(raw)
    if level is not None:
        return _access_reply(level)

    # 4. Help and the specific safety answer about the Recycle Bin.
    if _HELP_RE.search(n):
        return _help_reply()
    if _RECYCLE_RE.search(n):
        return _recycle_reply()

    # 5. Checkup and cleaner page.
    if _CHECKUP_RE.search(n):
        return _checkup_reply()
    if _CLEANER_PAGE_RE.search(n):
        return _cleaner_redirect()

    # 6. Windows tools and folders (each becomes a plan, nothing opens before approval).
    tool = _tool_match(n)
    if tool is not None:
        return _tool_reply(tool)

    # 7. Startup apps: list, enable or disable.
    startup_kw = bool(_STARTUP_KW_RE.search(n))
    if not startup_kw and (_STARTUP_DISABLE_RE.search(n) or _STARTUP_ENABLE_RE.search(n)):
        try:
            _items = startup.list_items().get("items", [])
            if _match_startup_item(_items, n_tokens):
                startup_kw = True
        except Exception:
            pass
    if startup_kw:
        return _startup_reply(n, n_tokens, True)

    # 8. App questions ("3andi chrome?", "is VLC installed?", "how do I install X"): answered from the real
    #    installed list before the broader topics, so a miss gets an honest answer instead of a topic guess.
    app_hit = _app_lookup(f, raw)
    if app_hit is not None:
        return app_hit

    # 9. Cleaning (measures first, then offers a plan).
    if _CLEAN_RE.search(n):
        return _clean_reply(n)
    if _DNS_RE.search(n):
        return _dns_reply()
    if _UPDATES_RE.search(n) and not _SECURITY_RE.search(n):
        return _updates_reply()
    if _SECURITY_RE.search(n):
        return _security_reply()
    if _SLOW_RE.search(n):
        return _slow_reply()
    if _EXTRAS_RE.search(n):
        return _extras_reply()

    # 10. Software: what is missing, what is installed.
    missing_q = bool(_MISSING_RE.search(n))
    if missing_q or _INSTALLED_RE.search(n):
        return _software_reply(n, missing_q)

    # 11. Single-topic hardware and network questions.
    if _CPU_RE.search(n) and not _SYSTEM_RE.search(n):
        return _cpu_reply()
    if _RAM_RE.search(n) and not _SYSTEM_RE.search(n):
        return _ram_reply()
    if _BATTERY_RE.search(n) and not _SYSTEM_RE.search(n):
        return _battery_reply()
    if _NETWORK_RE.search(n) and not _SYSTEM_RE.search(n):
        return _network_reply()
    if _STORAGE_RE.search(n) and not _SYSTEM_RE.search(n):
        return _storage_reply()
    if _SYSTEM_RE.search(n):
        return _system_reply()
    if _SUGGEST_RE.search(n):
        return _suggestions_reply()

    # 12. Nothing above matched: try the wider vocabulary (folded text, prefixes, typos, other languages).
    return _semantic_reply(n, f, raw)






