"""Sahri live sampler: CPU, memory, GPU, disk and network, sampled once a second."""
from __future__ import annotations

import collections
import shutil
import subprocess
import threading
import time
from typing import Any

import psutil

CREATE_NO_WINDOW = 0x08000000 if hasattr(subprocess, "STARTUPINFO") else 0

HISTORY_LEN = 180

NVIDIA_FIELDS = (
    "name,utilization.gpu,memory.used,memory.total,temperature.gpu,"
    "power.draw,power.limit,fan.speed,clocks.current.graphics,clocks.current.memory"
)


def _num(value: str) -> float | None:
    try:
        return float(value.strip())
    except (TypeError, ValueError):
        return None


def find_nvidia_smi() -> str | None:
    path = shutil.which("nvidia-smi")
    if path:
        return path
    for candidate in (
        r"C:\Windows\System32\nvidia-smi.exe",
        r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe",
    ):
        import os

        if os.path.exists(candidate):
            return candidate
    return None


class GpuReader:
    """Reads NVIDIA GPU telemetry through nvidia-smi. Returns None when absent."""

    def __init__(self) -> None:
        self.bin = find_nvidia_smi()
        self.name: str | None = None
        self._fail_count = 0

    def read(self) -> dict[str, Any] | None:
        if not self.bin or self._fail_count > 5:
            return None
        try:
            out = subprocess.run(
                [self.bin, f"--query-gpu={NVIDIA_FIELDS}", "--format=csv,noheader,nounits"],
                capture_output=True,
                text=True,
                timeout=4,
                creationflags=CREATE_NO_WINDOW,
            )
            line = (out.stdout or "").strip().splitlines()[0]
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 10:
                raise ValueError("short nvidia-smi row")
            self.name = parts[0]
            self._fail_count = 0
            return {
                "available": True,
                "name": parts[0],
                "util": _num(parts[1]),
                "mem_used_mb": _num(parts[2]),
                "mem_total_mb": _num(parts[3]),
                "temp_c": _num(parts[4]),
                "power_w": _num(parts[5]),
                "power_limit_w": _num(parts[6]),
                "fan_pct": _num(parts[7]),
                "clock_mhz": _num(parts[8]),
                "mem_clock_mhz": _num(parts[9]),
            }
        except Exception:
            self._fail_count += 1
            return None


class Sampler(threading.Thread):
    def __init__(self, interval: float = 1.0) -> None:
        super().__init__(daemon=True, name="sahri-sampler")
        self.interval = interval
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self.history: collections.deque[dict[str, Any]] = collections.deque(maxlen=HISTORY_LEN)
        self.latest: dict[str, Any] = {}
        self.gpu = GpuReader()
        self._cpu_count = psutil.cpu_count(logical=True) or 1
        self._phys = psutil.cpu_count(logical=False) or 1

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        psutil.cpu_percent(interval=None)
        psutil.cpu_percent(interval=None, percpu=True)
        prev_io = psutil.disk_io_counters()
        prev_net = psutil.net_io_counters()
        prev_t = time.time()
        while not self._stop.is_set():
            now = time.time()
            dt = max(now - prev_t, 0.05)
            prev_t = now
            try:
                self._sample(now, dt, prev_io, prev_net)
                prev_io = psutil.disk_io_counters()
                prev_net = psutil.net_io_counters()
            except Exception as exc:  # keep sampling even if one probe fails
                with self._lock:
                    self.latest = {**self.latest, "error": str(exc)}
            self._stop.wait(self.interval)

    def _sample(self, now: float, dt: float, prev_io, prev_net) -> None:
        cpu_pct = psutil.cpu_percent(interval=None)
        per_core = psutil.cpu_percent(interval=None, percpu=True)
        freq = psutil.cpu_freq()
        mem = psutil.virtual_memory()
        swap = psutil.swap_memory()
        gpu = self.gpu.read()
        io = psutil.disk_io_counters()
        net = psutil.net_io_counters()
        read_bps = write_bps = None
        if io and prev_io:
            read_bps = max(0, io.read_bytes - prev_io.read_bytes) / dt
            write_bps = max(0, io.write_bytes - prev_io.write_bytes) / dt
        down_bps = up_bps = None
        if net and prev_net:
            down_bps = max(0, net.bytes_recv - prev_net.bytes_recv) / dt
            up_bps = max(0, net.bytes_sent - prev_net.bytes_sent) / dt

        bat = None
        try:
            b = psutil.sensors_battery()
            if b is not None:
                bat = {"percent": round(b.percent, 1), "plugged": bool(b.power_plugged)}
        except Exception:
            pass

        sample = {
            "ts": now,
            "cpu": {
                "percent": round(cpu_pct, 1),
                "per_core": [round(c, 1) for c in per_core],
                "freq_mhz": round(freq.current, 0) if freq else None,
                "freq_max_mhz": round(freq.max, 0) if freq and freq.max else None,
                "cores": self._phys,
                "threads": self._cpu_count,
            },
            "mem": {
                "total": mem.total,
                "used": mem.total - mem.available,
                "available": mem.available,
                "percent": round(mem.percent, 1),
                "swap_total": swap.total,
                "swap_used": swap.used,
            },
            "gpu": gpu if gpu else {"available": False},
            "disk": {"read_bps": read_bps, "write_bps": write_bps},
            "net": {"down_bps": down_bps, "up_bps": up_bps},
            "battery": bat,
            "uptime": time.time() - psutil.boot_time(),
        }
        with self._lock:
            self.latest = sample
            self.history.append(
                {
                    "t": now,
                    "cpu": sample["cpu"]["percent"],
                    "gpu": (gpu or {}).get("util") if gpu else None,
                    "ram": sample["mem"]["percent"],
                }
            )

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            data = dict(self.latest)
            hist = list(self.history)
        data["history"] = {
            "t": [h["t"] for h in hist],
            "cpu": [h["cpu"] for h in hist],
            "gpu": [h["gpu"] for h in hist],
            "ram": [h["ram"] for h in hist],
        }
        return data
