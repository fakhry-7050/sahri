"""Hardware and operating-system facts, collected once through CIM and psutil."""
from __future__ import annotations

import json
import subprocess
import threading
import time
from typing import Any

import psutil

CREATE_NO_WINDOW = 0x08000000

_PS_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$os   = Get-CimInstance Win32_OperatingSystem
$cs   = Get-CimInstance Win32_ComputerSystem
$cpu  = @(Get-CimInstance Win32_Processor)
$mems = @(Get-CimInstance Win32_PhysicalMemory)
$gpus = @(Get-CimInstance Win32_VideoController)
$bb   = Get-CimInstance Win32_BaseBoard
$bios = Get-CimInstance Win32_BIOS
$disks = @(Get-CimInstance Win32_DiskDrive)
$nets = @(Get-CimInstance Win32_NetworkAdapter -Filter "PhysicalAdapter=True")
$res = [pscustomobject]@{
  os = [pscustomobject]@{
    caption = $os.Caption; version = $os.Version; build = $os.BuildNumber;
    arch = $os.OSArchitecture; install = $os.InstallDate; lastBoot = $os.LastBootUpTime;
    serial = $os.SerialNumber
  }
  computer = [pscustomobject]@{
    manufacturer = $cs.Manufacturer; model = $cs.Model;
    domain = $cs.Domain; totalMemory = $cs.TotalPhysicalMemory
  }
  cpu = @($cpu | ForEach-Object {
    [pscustomobject]@{
      name = $_.Name; cores = $_.NumberOfCores; threads = $_.NumberOfLogicalProcessors;
      maxClock = $_.MaxClockSpeed; l2 = $_.L2CacheSize; l3 = $_.L3CacheSize;
      socket = $_.SocketDesignation; virtualization = $_.VirtualizationFirmwareEnabled
    }
  })
  memory = @($mems | ForEach-Object {
    [pscustomobject]@{
      slot = $_.DeviceLocator; capacity = $_.Capacity; speed = $_.ConfiguredClockSpeed;
      maxSpeed = $_.Speed; type = $_.SMBIOSMemoryType; manufacturer = $_.Manufacturer;
      part = $_.PartNumber
    }
  })
  gpus = @($gpus | ForEach-Object {
    [pscustomobject]@{
      name = $_.Name; memory = $_.AdapterRAM; driver = $_.DriverVersion;
      driverDate = $_.DriverDate; resolution = "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)";
      refresh = $_.CurrentRefreshRate
    }
  })
  board = [pscustomobject]@{ manufacturer = $bb.Manufacturer; product = $bb.Product; version = $bb.Version }
  bios = [pscustomobject]@{ vendor = $bios.Manufacturer; version = $bios.SMBIOSBIOSVersion; date = $bios.ReleaseDate }
  disks = @($disks | ForEach-Object {
    [pscustomobject]@{
      model = $_.Model; size = $_.Size; interface = $_.InterfaceType; media = $_.MediaType;
      serial = $_.SerialNumber; partitions = $_.Partitions
    }
  })
  networks = @($nets | ForEach-Object {
    [pscustomobject]@{ name = $_.Name; mac = $_.MACAddress; speed = $_.Speed; connection = $_.NetConnectionID }
  })
}
$res | ConvertTo-Json -Depth 5 -Compress
"""

_MEM_TYPES = {
    20: "DDR", 21: "DDR2", 22: "DDR2 FB-DIMM", 24: "DDR3", 26: "DDR4", 34: "DDR5",
    0: "Unknown",
}

_cache: dict[str, Any] | None = None
_lock = threading.Lock()


def _run_ps(script: str, timeout: int = 25) -> Any:
    out = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        capture_output=True,
        timeout=timeout,
        creationflags=CREATE_NO_WINDOW,
    )
    text = out.stdout.decode("utf-8", errors="replace").strip()
    if not text:
        raise RuntimeError(out.stderr.decode("utf-8", errors="replace")[:400] or "empty powershell output")
    return json.loads(text)


def _arr(value: Any) -> list[Any]:
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def collect_system_info(force: bool = False) -> dict[str, Any]:
    """Return a normalized system spec sheet. Cached for the process lifetime."""
    global _cache
    with _lock:
        if _cache is not None and not force:
            return _cache
        raw: dict[str, Any] = {}
        error = None
        try:
            raw = _run_ps(_PS_SCRIPT, timeout=30)
        except Exception as exc:
            error = str(exc)

        os_raw = raw.get("os") or {}
        comp = raw.get("computer") or {}
        board = raw.get("board") or {}
        bios = raw.get("bios") or {}

        cpus = []
        for c in _arr(raw.get("cpu")):
            cpus.append(
                {
                    "name": (c.get("name") or "CPU").strip(),
                    "cores": c.get("cores"),
                    "threads": c.get("threads"),
                    "max_clock_mhz": c.get("maxClock"),
                    "l2_kb": c.get("l2"),
                    "l3_kb": c.get("l3"),
                    "socket": (c.get("socket") or "").strip(),
                }
            )

        memory = []
        for m in _arr(raw.get("memory")):
            memory.append(
                {
                    "slot": (m.get("slot") or "Slot").replace("DIMM ", "DIMM ").strip() or "Slot",
                    "capacity": m.get("capacity") or 0,
                    "speed": m.get("speed") or m.get("maxSpeed"),
                    "max_speed": m.get("maxSpeed"),
                    "type": _MEM_TYPES.get(m.get("type"), f"Type {m.get('type')}" if m.get("type") else "RAM"),
                    "manufacturer": (m.get("manufacturer") or "").strip(),
                    "part": (m.get("part") or "").strip(),
                }
            )

        gpus = []
        for g in _arr(raw.get("gpus")):
            gpus.append(
                {
                    "name": (g.get("name") or "GPU").strip(),
                    "memory": g.get("memory"),
                    "driver": g.get("driver"),
                    "resolution": g.get("resolution") if g.get("refresh") else None,
                    "refresh_hz": g.get("refresh"),
                }
            )

        disks = []
        for d in _arr(raw.get("disks")):
            disks.append(
                {
                    "model": (d.get("model") or "Disk").strip(),
                    "size": d.get("size"),
                    "interface": d.get("interface"),
                    "media": (d.get("media") or "").strip() or None,
                }
            )

        networks = []
        for n in _arr(raw.get("networks")):
            if not n.get("mac"):
                continue
            networks.append(
                {
                    "name": (n.get("name") or "").strip(),
                    "mac": n.get("mac"),
                    "speed_mbps": round(n["speed"] / 1_000_000) if isinstance(n.get("speed"), (int, float)) and n["speed"] else None,
                    "connection": (n.get("connection") or "").strip() or None,
                }
            )

        vm = psutil.virtual_memory()
        boot = psutil.boot_time()
        data = {
            "collected_at": time.time(),
            "error": error,
            "os": {
                "caption": os_raw.get("caption") or "Windows",
                "version": os_raw.get("version"),
                "build": os_raw.get("build"),
                "arch": os_raw.get("arch"),
                "install_date": os_raw.get("install"),
                "hostname": (comp.get("domain") or ""),
            },
            "computer": {
                "manufacturer": (comp.get("manufacturer") or "").strip(),
                "model": (comp.get("model") or "").strip(),
                "total_memory": comp.get("totalMemory") or vm.total,
            },
            "board": {
                "manufacturer": (board.get("manufacturer") or "").strip(),
                "product": (board.get("product") or "").strip(),
            },
            "bios": {
                "vendor": (bios.get("vendor") or "").strip(),
                "version": (bios.get("version") or "").strip(),
                "date": bios.get("date"),
            },
            "cpus": cpus,
            "memory_modules": memory,
            "gpus": gpus,
            "disks": disks,
            "networks": networks,
            "memory": {"total": vm.total, "boot_time": boot},
            "python": {"platform": psutil.os.name if hasattr(psutil, "os") else "windows"},
        }
        _cache = data
        return data
