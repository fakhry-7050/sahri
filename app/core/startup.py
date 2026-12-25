"""Startup items and a non-destructive on/off switch backed by StartupApproved."""
from __future__ import annotations

import os
import winreg

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_KEY_WOW = r"Software\Microsoft\Windows\CurrentVersion\Run"
APPROVED = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved"
ENABLED_BLOB = bytes([0x02]) + b"\x00" * 11
DISABLED_BLOB = bytes([0x03]) + b"\x00" * 11

HIVes = {"HKCU": winreg.HKEY_CURRENT_USER, "HKLM": winreg.HKEY_LOCAL_MACHINE}


def _approved_state(hive_name: str, kind: str, name: str) -> bool:
    try:
        with winreg.OpenKey(HIVes[hive_name], f"{APPROVED}\\{kind}", 0, winreg.KEY_READ) as key:
            data, _typ = winreg.QueryValueEx(key, name)
            if isinstance(data, (bytes, bytearray)) and len(data) >= 1:
                return data[0] in (0x02, 0x00, 0x01)
    except OSError:
        return True
    return True


def _read_run(hive_name: str, admin_required: bool) -> list[dict]:
    items = []
    views = [(winreg.KEY_WOW64_64KEY, "")] if hive_name == "HKLM" else [(0, "")]
    if hive_name == "HKLM":
        views.append((winreg.KEY_WOW64_32KEY, " (32-bit)"))
    for flag, suffix in views:
        try:
            with winreg.OpenKey(HIVes[hive_name], RUN_KEY, 0, winreg.KEY_READ | flag) as key:
                index = 0
                while True:
                    try:
                        name, command, _typ = winreg.EnumValue(key, index)
                    except OSError:
                        break
                    index += 1
                    if not name:
                        continue
                    items.append(
                        {
                            "id": f"{hive_name}:Run{suffix}:{name}",
                            "name": name,
                            "command": command or "",
                            "kind": "Run",
                            "hive": hive_name,
                            "suffix": suffix,
                            "location": ("Registry, all users" if hive_name == "HKLM" else "Registry, current user") + suffix,
                            "enabled": _approved_state(hive_name, "Run", name),
                            "admin_required": admin_required,
                        }
                    )
        except OSError:
            continue
    return items


def _read_folder(hive_name: str, folder: str, admin_required: bool) -> list[dict]:
    items = []
    if not folder or not os.path.isdir(folder):
        return items
    try:
        for entry in sorted(os.scandir(folder), key=lambda e: e.name.lower()):
            if not entry.is_file(follow_symlinks=False):
                continue
            if entry.name.lower() == "desktop.ini":
                continue
            items.append(
                {
                    "id": f"{hive_name}:StartupFolder:{entry.name}",
                    "name": entry.name,
                    "command": entry.path,
                    "kind": "StartupFolder",
                    "hive": hive_name,
                    "suffix": "",
                    "location": "Startup folder, all users" if hive_name == "HKLM" else "Startup folder, current user",
                    "enabled": _approved_state(hive_name, "StartupFolder", entry.name),
                    "admin_required": admin_required,
                }
            )
    except OSError:
        pass
    return items


def list_items() -> dict:
    user_startup = os.path.join(os.environ.get("APPDATA", ""), r"Microsoft\Windows\Start Menu\Programs\Startup")
    common_startup = os.path.join(os.environ.get("ProgramData", ""), r"Microsoft\Windows\Start Menu\Programs\Startup")
    items = []
    items += _read_run("HKCU", False)
    items += _read_folder("HKCU", user_startup, False)
    items += _read_run("HKLM", True)
    items += _read_folder("HKLM", common_startup, True)
    return {"items": items}


def set_enabled(item_id: str, enable: bool) -> dict:
    try:
        hive_name, kind, name = item_id.split(":", 2)
    except ValueError:
        return {"ok": False, "error": "Unknown startup item"}
    suffix = ""
    if kind.startswith("Run ("):
        suffix = kind[len("Run") :]
        kind = "Run"
    if hive_name not in HIVes or kind not in ("Run", "StartupFolder"):
        return {"ok": False, "error": "Unknown startup item"}
    blob = ENABLED_BLOB if enable else DISABLED_BLOB
    try:
        path = f"{APPROVED}\\{kind}"
        with winreg.CreateKeyEx(HIVes[hive_name], path, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, name, 0, winreg.REG_BINARY, blob)
        return {"ok": True}
    except PermissionError:
        return {"ok": False, "error": "Administrator rights are needed to change items for all users."}
    except OSError as exc:
        return {"ok": False, "error": str(exc)}
