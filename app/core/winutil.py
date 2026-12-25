"""Thin wrappers around the few Windows shell calls psutil does not cover."""
from __future__ import annotations

import ctypes
import subprocess
from ctypes import wintypes

CREATE_NO_WINDOW = 0x08000000


class _SHQUERYRBINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("i64Size", ctypes.c_longlong), ("i64NumItems", ctypes.c_longlong)]


class _SHFILEOPSTRUCTW(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("wFunc", wintypes.UINT),
        ("pFrom", wintypes.LPCWSTR),
        ("pTo", wintypes.LPCWSTR),
        ("fFlags", wintypes.WORD),
        ("fAnyOperationsAborted", wintypes.BOOL),
        ("hNameMappings", ctypes.c_void_p),
        ("lpszProgressTitle", wintypes.LPCWSTR),
    ]


FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040
FOF_NOERRORUI = 0x0400
SHERB_NOCONFIRMATION = 0x1
SHERB_NOPROGRESSUI = 0x2
SHERB_NOSOUND = 0x4


def is_admin() -> bool:
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def recycle_bin_info() -> tuple[int, int]:
    """Return (bytes, item count) currently held in the Recycle Bin."""
    try:
        info = _SHQUERYRBINFO()
        info.cbSize = ctypes.sizeof(_SHQUERYRBINFO)
        hr = ctypes.windll.shell32.SHQueryRecycleBinW(None, ctypes.byref(info))
        if hr != 0:
            return (0, 0)
        return (int(info.i64Size), int(info.i64NumItems))
    except Exception:
        return (0, 0)


def empty_recycle_bin() -> tuple[bool, str | None]:
    try:
        flags = SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND
        hr = ctypes.windll.shell32.SHEmptyRecycleBinW(None, None, flags)
        # S_OK (0) or E_UNEXPECTED when already empty are both fine
        return (hr in (0, -2147418113), None if hr in (0, -2147418113) else f"shell error 0x{hr & 0xFFFFFFFF:08X}")
    except Exception as exc:
        return (False, str(exc))


def send_to_recycle_bin(paths: list[str]) -> dict[str, object]:
    """Send files or folders to the Recycle Bin so the action can be undone."""
    import os

    ok = 0
    failed: list[str] = []
    chunk: list[str] = []

    def flush(batch: list[str]) -> None:
        nonlocal ok
        if not batch:
            return
        abs_paths = [os.path.abspath(p) for p in batch]
        pfrom = "\0".join(abs_paths) + "\0\0"
        op = _SHFILEOPSTRUCTW()
        op.hwnd = None
        op.wFunc = FO_DELETE
        op.pFrom = pfrom
        op.pTo = None
        op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT
        res = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
        if res == 0 and not op.fAnyOperationsAborted:
            ok += len(batch)
        else:
            # Find out which ones actually vanished so the report stays honest.
            for p in abs_paths:
                if not os.path.exists(p):
                    ok += 1
                else:
                    failed.append(p)

    for p in paths:
        chunk.append(p)
        if len(chunk) >= 150:
            flush(chunk)
            chunk = []
    flush(chunk)
    return {"recycled": ok, "failed": failed}


def open_recycle_bin() -> tuple[bool, str | None]:
    """Open the Recycle Bin window in Explorer. Nothing is changed."""
    try:
        subprocess.Popen(["explorer.exe", "shell:RecycleBinFolder"], creationflags=CREATE_NO_WINDOW)
        return True, None
    except Exception as exc:
        return False, str(exc)


_K32 = None


def lock_state(path: str) -> str:
    """Test, without deleting or modifying anything, whether a file could be removed right now.

    Opens the file asking for DELETE access with no sharing allowed, then closes the handle at once.
    - 'free':   the handle opened, so nothing else holds the file and a delete would be allowed
    - 'locked': another process holds the file (sharing or lock violation)
    - 'denied': Windows refused access for any other reason (permissions, read-only volume...)
    """
    global _K32
    try:
        if _K32 is None:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateFileW.restype = wintypes.HANDLE
            k32.CreateFileW.argtypes = [
                wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
            ]
            k32.CloseHandle.restype = wintypes.BOOL
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            _K32 = k32
        k32 = _K32
        delete = 0x00010000
        open_existing = 3
        flags = 0x02000000 | 0x80  # FILE_FLAG_BACKUP_SEMANTICS | FILE_ATTRIBUTE_NORMAL
        handle = k32.CreateFileW(path, delete, 0, None, open_existing, flags, None)
        invalid = ctypes.c_void_p(-1).value
        if handle is None or handle == invalid or handle == wintypes.HANDLE(-1).value:
            err = ctypes.get_last_error()
            if err in (32, 33):  # ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
                return "locked"
            return "denied"
        k32.CloseHandle(handle)
        return "free"
    except Exception:
        return "denied"


def flush_dns() -> tuple[bool, str]:
    try:
        out = subprocess.run(
            ["ipconfig", "/flushdns"], capture_output=True, timeout=15, creationflags=CREATE_NO_WINDOW
        )
        text = out.stdout.decode("mbcs", errors="replace")
        ok = out.returncode == 0
        return ok, text.strip().splitlines()[-1] if text.strip() else ("ok" if ok else "failed")
    except Exception as exc:
        return False, str(exc)
