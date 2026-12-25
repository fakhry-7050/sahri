"""Running processes: list with CPU and memory, end a task.

The hot path reads every process in one NtQuerySystemInformation call
(SystemProcessInformation), the same source Task Manager uses, and computes
CPU share from deltas of kernel+user time between two snapshots. If that
call is unavailable the psutil path is used instead.
"""
from __future__ import annotations

import ctypes
import os
import threading
import time
from ctypes import wintypes
from typing import Any

import psutil

_LOCK = threading.Lock()
# (pid, create_time) -> (cpu_seconds_total, wall_time)
_PREV: dict[tuple[int, float], tuple[float, float]] = {}
_LAST_SNAP = [0.0]  # wall time of the baseline stored in _PREV
_USER_CACHE: dict[int, str] = {}


# ----------------------------------------------------------------------------- fast native listing
class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [("Length", wintypes.USHORT), ("MaximumLength", wintypes.USHORT), ("Buffer", ctypes.c_void_p)]


class _SPI(ctypes.Structure):
    """SYSTEM_PROCESS_INFORMATION (x64), up to WorkingSetSize."""

    _fields_ = [
        ("NextEntryOffset", wintypes.ULONG),
        ("NumberOfThreads", wintypes.ULONG),
        ("WorkingSetPrivateSize", ctypes.c_longlong),
        ("HardFaultCount", wintypes.ULONG),
        ("NumberOfThreadsHighWatermark", wintypes.ULONG),
        ("CycleTime", ctypes.c_ulonglong),
        ("CreateTime", ctypes.c_longlong),
        ("UserTime", ctypes.c_longlong),
        ("KernelTime", ctypes.c_longlong),
        ("ImageName", _UNICODE_STRING),
        ("BasePriority", ctypes.c_long),
        ("UniqueProcessId", ctypes.c_void_p),
        ("InheritedFromUniqueProcessId", ctypes.c_void_p),
        ("HandleCount", wintypes.ULONG),
        ("SessionId", wintypes.ULONG),
        ("UniqueProcessKey", ctypes.c_void_p),
        ("PeakVirtualSize", ctypes.c_size_t),
        ("VirtualSize", ctypes.c_size_t),
        ("PageFaultCount", wintypes.ULONG),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
    ]


_LAYOUT_OK = (
    ctypes.sizeof(ctypes.c_void_p) == 8
    and _SPI.NumberOfThreads.offset == 4
    and _SPI.CreateTime.offset == 32
    and _SPI.UserTime.offset == 40
    and _SPI.KernelTime.offset == 48
    and _SPI.ImageName.offset == 56
    and _SPI.UniqueProcessId.offset == 80
    and _SPI.WorkingSetSize.offset == 144
)
_SYSTEM_PROCESS_INFORMATION = 5
_STATUS_INFO_LENGTH_MISMATCH = 0xC0000004

try:
    _ntdll = ctypes.WinDLL("ntdll")
    _nt_query = _ntdll.NtQuerySystemInformation
    _nt_query.argtypes = [wintypes.ULONG, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]
    _nt_query.restype = wintypes.LONG
except Exception:  # pragma: no cover - non-Windows
    _nt_query = None
    _LAYOUT_OK = False


def _query_buffer() -> ctypes.Array | None:
    size = 1 << 20
    for _ in range(8):
        buf = ctypes.create_string_buffer(size)
        needed = wintypes.ULONG(0)
        status = _nt_query(_SYSTEM_PROCESS_INFORMATION, buf, size, ctypes.byref(needed)) & 0xFFFFFFFF
        if status == 0:
            return buf
        if status != _STATUS_INFO_LENGTH_MISMATCH:
            return None
        size = max(size * 2, needed.value + (256 << 10))
        if size > 64 << 20:
            return None
    return None


def _native_snapshot() -> list[tuple[int, str, float, int, int, float]] | None:
    """Return [(pid, name, cpu_seconds_total, working_set, threads, create_time)] or None."""
    if not (_LAYOUT_OK and _nt_query):
        return None
    buf = _query_buffer()
    if buf is None:
        return None
    base = ctypes.addressof(buf)
    size = ctypes.sizeof(buf)
    out: list[tuple[int, str, float, int, int, float]] = []
    offset = 0
    try:
        while offset + ctypes.sizeof(_SPI) <= size:
            spi = _SPI.from_address(base + offset)
            pid = int(spi.UniqueProcessId or 0)
            length = spi.ImageName.Length
            if spi.ImageName.Buffer and 0 < length <= 520:
                name = ctypes.wstring_at(spi.ImageName.Buffer, length // 2)
            elif pid == 0:
                name = "System Idle Process"
            elif pid == 4:
                name = "System"
            else:
                name = f"PID {pid}"
            cpu_total = (spi.UserTime + spi.KernelTime) / 1e7
            out.append((pid, name, cpu_total, int(spi.WorkingSetSize), int(spi.NumberOfThreads), float(spi.CreateTime)))
            nxt = spi.NextEntryOffset
            if not nxt:
                break
            offset += nxt
        return out or None
    except Exception:
        return None


def _psutil_snapshot() -> list[tuple[int, str, float, int, int, float]]:
    out: list[tuple[int, str, float, int, int, float]] = []
    for proc in psutil.process_iter(["pid", "name", "create_time", "memory_info", "cpu_times", "num_threads"]):
        info = proc.info
        ct = info.get("cpu_times")
        cpu_total = (ct.user + ct.system) if ct else 0.0
        mi = info.get("memory_info")
        out.append(
            (
                int(info.get("pid") or 0),
                info.get("name") or "System",
                float(cpu_total),
                int(mi.rss) if mi else 0,
                int(info.get("num_threads") or 0),
                float(info.get("create_time") or 0.0),
            )
        )
    return out


def _username(pid: int) -> str:
    name = _USER_CACHE.get(pid)
    if name is not None:
        return name
    try:
        user = psutil.Process(pid).username() or ""
    except Exception:
        user = ""
    if "\\" in user:
        user = user.split("\\")[-1]
    _USER_CACHE[pid] = user
    return user


def _collect() -> tuple[float, list[dict[str, Any]]]:
    """Take one snapshot and build rows using the previous snapshot for CPU deltas."""
    now = time.time()
    ncpu = psutil.cpu_count() or 1
    total_mem = psutil.virtual_memory().total or 1
    snap = _native_snapshot()
    if snap is None:
        snap = _psutil_snapshot()
    items: list[dict[str, Any]] = []
    seen: dict[tuple[int, float], tuple[float, float]] = {}
    for pid, name, cpu_total, rss, threads, created in snap:
        if pid == 0:
            continue  # System Idle Process: idle time is not a running task
        key = (pid, created)
        prev = _PREV.get(key)
        cpu = 0.0
        if prev is not None:
            dt = now - prev[1]
            delta = cpu_total - prev[0]
            if dt > 0.05 and delta > 0:
                cpu = min(100.0 * ncpu, delta / dt * 100.0)
        seen[key] = (cpu_total, now)
        items.append(
            {
                "pid": pid,
                "name": name,
                "user": "",
                "status": "",
                "cpu": round(cpu, 1),
                "memory": rss,
                "mem_percent": round(rss / total_mem * 100, 2),
                "threads": threads,
                "exe": "",
                "_created": created,
            }
        )
    # Only move the baseline forward when enough time passed, so back-to-back callers
    # (2 s process timer and 5 s overview refresh) never reset each other to 0 %.
    if now - _LAST_SNAP[0] >= 0.2:
        _PREV.clear()
        _PREV.update(seen)
        _LAST_SNAP[0] = now
    return now, items


def list_processes(sort: str = "cpu", limit: int = 300) -> dict[str, Any]:
    with _LOCK:
        if not _PREV:
            # Cold start: two snapshots 0.25 s apart so the first table already has real CPU numbers.
            _collect()
            time.sleep(0.25)
        now, items = _collect()
    key = {
        "cpu": lambda p: (p["cpu"], p["memory"]),
        "memory": lambda p: (p["memory"], p["cpu"]),
        "name": lambda p: p["name"].lower(),
        "pid": lambda p: p["pid"] or 0,
    }.get(sort, lambda p: (p["cpu"], p["memory"]))
    items.sort(key=key, reverse=sort != "name")
    total = len(items)

    # User names cost a handle open each; fill them within a small time budget, cache forever after.
    budget_end = time.time() + 0.12
    out: list[dict[str, Any]] = []
    for item in items[:limit]:
        if item["user"] == "":
            cached = _USER_CACHE.get(item["pid"])
            if cached is None and time.time() < budget_end:
                cached = _username(item["pid"])
            item["user"] = cached or ""
        item.pop("_created", None)
        out.append(item)
    return {"processes": out, "total": total, "timestamp": now}


PROTECTED_NAMES = {
    "system",
    "system idle process",
    "registry",
    "memory compression",
    "smss.exe",
    "csrss.exe",
    "wininit.exe",
    "services.exe",
    "lsass.exe",
    "winlogon.exe",
    "fontdrvhost.exe",
}


def kill_process(pid: int) -> dict[str, Any]:
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return {"ok": False, "error": "Invalid process id"}
    if pid <= 4:
        return {"ok": False, "error": "System processes cannot be ended."}
    if pid == os.getpid():
        return {"ok": False, "error": "That is Sahri itself."}
    try:
        proc = psutil.Process(pid)
        name = (proc.name() or "").lower()
        if name in PROTECTED_NAMES:
            return {"ok": False, "error": f"{proc.name()} is a core Windows process and is protected."}
        proc.kill()
        proc.wait(timeout=3)
        _USER_CACHE.pop(pid, None)
        return {"ok": True}
    except psutil.NoSuchProcess:
        return {"ok": True}
    except psutil.AccessDenied:
        return {"ok": False, "error": "Access denied. This process runs as another user or as administrator."}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
