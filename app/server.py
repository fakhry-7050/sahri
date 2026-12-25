"""Sahri local server: serves the UI and a small JSON API over real system data."""
from __future__ import annotations

import argparse
import ctypes
import json
import mimetypes
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import psutil

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from core import agent, cleaner, processes, startup, storage, sysinfo, winutil  # noqa: E402
from core.jobs import Job, JobManager  # noqa: E402
from core.monitor import Sampler  # noqa: E402

APP_NAME = "Sahri"
APP_VERSION = "1.4.1"
WEB_ROOT = os.path.join(HERE, "web")
CREATE_NO_WINDOW = 0x08000000

# The only Windows tools Sahri will open for you. Unknown ids are refused.
WIN_TOOLS: dict[str, dict[str, str]] = {
    "disk_cleanup": {"label": "Disk Cleanup", "exe": "cleanmgr.exe"},
    "storage_settings": {"label": "Storage settings", "uri": "ms-settings:storagesense"},
    "defrag": {"label": "Defragment and optimise drives", "exe": "dfrgui.exe"},
    "apps": {"label": "Installed apps", "uri": "ms-settings:appsfeatures"},
    "startup": {"label": "Startup apps", "uri": "ms-settings:startupapps"},
    "windows_update": {"label": "Windows Update", "uri": "ms-settings:windowsupdate"},
    "task_mgr": {"label": "Task Manager", "exe": "taskmgr.exe"},
    "power": {"label": "Power and sleep settings", "uri": "ms-settings:powersleep"},
}


def _open_win_tool(tool_id: str) -> tuple[bool, str]:
    tool = WIN_TOOLS.get(tool_id)
    if tool is None:
        return False, "Unknown tool"
    try:
        if tool.get("uri"):
            os.startfile(tool["uri"])  # noqa: S606
        else:
            subprocess.Popen([tool["exe"]], creationflags=CREATE_NO_WINDOW, close_fds=True)
        return True, f"Opened {tool['label']}"
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"

sampler = Sampler(interval=1.0)
jobs = JobManager()
_started_at = time.time()


# ----------------------------------------------------------------------------- helpers
def volume_label(mount: str) -> str:
    try:
        buf = ctypes.create_unicode_buffer(261)
        ok = ctypes.windll.kernel32.GetVolumeInformationW(
            ctypes.c_wchar_p(mount), buf, 261, None, None, None, None, 0
        )
        return buf.value if ok else ""
    except Exception:
        return ""


def list_drives() -> list[dict[str, Any]]:
    drives = []
    for part in psutil.disk_partitions(all=False):
        if "cdrom" in part.opts or not part.fstype:
            continue
        try:
            usage = psutil.disk_usage(part.mountpoint)
        except OSError:
            continue
        mount = part.mountpoint
        drives.append(
            {
                "mount": mount,
                "device": part.device,
                "fstype": part.fstype,
                "label": volume_label(mount) or "Local disk",
                "total": usage.total,
                "used": usage.used,
                "free": usage.free,
                "percent": round(usage.percent, 1),
            }
        )
    return drives


def shortcuts() -> dict[str, str]:
    home = os.path.expanduser("~")
    out = {"Home": home}
    for name in ("Downloads", "Desktop", "Documents", "Pictures", "Videos", "Music"):
        p = os.path.join(home, name)
        if os.path.isdir(p):
            out[name] = p
    sysdrive = os.environ.get("SystemDrive", "C:") + "\\"
    out[sysdrive] = sysdrive
    for d in list_drives():
        if d["mount"] not in out:
            out[d["mount"]] = d["mount"]
    return out


def overview() -> dict[str, Any]:
    procs = processes.list_processes("cpu", 300)["processes"]
    by_mem = sorted(procs, key=lambda p: p["memory"], reverse=True)[:5]
    info = sysinfo.collect_system_info()
    net = psutil.net_io_counters()
    gpu_names = [g.get("name") or "" for g in info.get("gpus") or []]
    return {
        "top_cpu": procs[:6],
        "top_mem": by_mem,
        "drives": list_drives(),
        "shortcuts": shortcuts(),
        "admin": winutil.is_admin(),
        "hostname": socket.gethostname(),
        "started": _started_at,
        "version": APP_VERSION,
        "cpu_name": ((info.get("cpus") or [{}])[0].get("name") or "CPU").replace("(R)", "").replace("(TM)", "").replace("CPU", "").strip(),
        "os_name": (info.get("os", {}).get("caption") or "Windows").replace("Microsoft ", ""),
        "gpu_name": sampler.gpu.name or (gpu_names[0] if gpu_names else "") or "GPU",
        "computer": f"{info.get('computer', {}).get('manufacturer', '')} {info.get('computer', {}).get('model', '')}".strip(),
        "net": {"sent": net.bytes_sent if net else 0, "recv": net.bytes_recv if net else 0},
    }


def system_payload() -> dict[str, Any]:
    info = sysinfo.collect_system_info()
    payload = dict(info)
    payload["drives"] = list_drives()
    payload["admin"] = winutil.is_admin()
    payload["gpu_live"] = sampler.gpu.name if sampler.gpu else None
    payload["boot_time"] = psutil.boot_time()
    payload["physical"] = {
        "cpu_count": psutil.cpu_count(logical=False),
        "logical_count": psutil.cpu_count(logical=True),
    }
    return payload


# ----------------------------------------------------------------------------- job starters
def _start_cleaner_scan(keep: list[str] | None = None, min_age_days: Any = 0) -> Job:
    terms = [str(k) for k in (keep or []) if isinstance(k, str)]
    days = cleaner._age_days(min_age_days)

    def run(job: Job) -> Any:
        return cleaner.scan(job, terms, days)

    return jobs.start("cleaner-scan", run, {})


def _start_cleaner_inspect(cat_id: str, min_age_days: Any = 0) -> Job:
    days = cleaner._age_days(min_age_days)

    def run(job: Job) -> Any:
        return cleaner.inspect_category(cat_id, job, days)

    return jobs.start("cleaner-inspect", run, {"id": cat_id})


def _start_cleaner_dryrun(ids: list[str], keep: list[str] | None = None, min_age_days: Any = 0) -> Job:
    terms = [str(k) for k in (keep or []) if isinstance(k, str)]
    days = cleaner._age_days(min_age_days)

    def run(job: Job) -> Any:
        return cleaner.dry_run(ids, terms, job, days)

    return jobs.start("cleaner-dryrun", run, {"ids": ids})


def _start_leftovers() -> Job:
    def run(job: Job) -> Any:
        return cleaner.leftovers_payload(job)

    return jobs.start("leftovers", run, {})


def _start_storage_scan(params: dict[str, Any]) -> Job:
    path = str(params.get("path") or "").strip() or os.environ.get("SystemDrive", "C:") + "\\"

    def run(job: Job) -> Any:
        return storage.scan_storage(job, path)

    return jobs.start("storage", run, {"path": path})


def _start_large_scan(params: dict[str, Any]) -> Job:
    path = str(params.get("path") or "").strip() or os.path.expanduser("~")
    min_mb = float(params.get("min_mb") or 100)

    def run(job: Job) -> Any:
        return storage.scan_large_files(job, path, min_mb)

    return jobs.start("large", run, {"path": path, "min_mb": min_mb})


def _start_dupe_scan(params: dict[str, Any]) -> Job:
    path = str(params.get("path") or "").strip() or os.path.expanduser("~")
    min_mb = float(params.get("min_mb") or 1)

    def run(job: Job) -> Any:
        return storage.scan_duplicates(job, path, min_mb)

    return jobs.start("dupes", run, {"path": path, "min_mb": min_mb})


def _start_agent_audit(purpose: str = "full", mode: str = "full", auto: bool = False) -> Job:
    """Run the agent checkup in the background. It only reads and measures; any cleaning is a separate plan."""
    purpose = purpose if purpose in ("full", "clean") else "full"
    mode = mode if mode in ("full", "safe", "caches", "deep") else "full"

    def run(job: Job) -> Any:
        return agent.run_audit(job, purpose, mode, auto and purpose == "clean")

    return jobs.start("agent-audit", run, {"purpose": purpose, "mode": mode})


# ----------------------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "Sahri/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:  # keep the console quiet
        if os.environ.get("SAHRI_DEBUG"):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def handle(self) -> None:
        # browsers and PowerShell drop keep-alive sockets without a goodbye; that is not an error
        try:
            super().handle()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError):
            pass

    # -- responses
    def _send_json(self, data: Any, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status: int = 400) -> None:
        self._send_json({"error": message}, status)

    def _read_json(self) -> dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        raw = self.rfile.read(min(length, 2_000_000))
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        return host in ("127.0.0.1", "localhost", "[::1]", "::1")

    # -- static files
    def _serve_static(self, rel: str) -> None:
        rel = urllib.parse.unquote(rel)
        if rel in ("", "/"):
            rel = "index.html"
        rel = rel.lstrip("/\\")
        full = os.path.normpath(os.path.join(WEB_ROOT, rel))
        if not full.startswith(os.path.normpath(WEB_ROOT)) or not os.path.isfile(full):
            self._send_error_json("Not found", 404)
            return
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json", "image/svg+xml"):
            ctype += "; charset=utf-8"
        with open(full, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # -- routing
    def do_GET(self) -> None:
        if not self._host_ok():
            self._send_error_json("Forbidden host", 403)
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if path.startswith("/api/"):
                self._route_get(path, query)
            else:
                self._serve_static(path)
        except BrokenPipeError:
            pass
        except Exception as exc:
            self._send_error_json(f"{type(exc).__name__}: {exc}", 500)

    def do_POST(self) -> None:
        if not self._host_ok():
            self._send_error_json("Forbidden host", 403)
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json()
            self._route_post(path, body)
        except BrokenPipeError:
            pass
        except Exception as exc:
            self._send_error_json(f"{type(exc).__name__}: {exc}", 500)

    def _route_get(self, path: str, query: dict[str, list[str]]) -> None:
        if path == "/api/health":
            self._send_json({"ok": True, "admin": winutil.is_admin(), "version": APP_VERSION, "pid": os.getpid()})
        elif path == "/api/vitals":
            self._send_json(sampler.snapshot())
        elif path == "/api/overview":
            self._send_json(overview())
        elif path == "/api/system":
            self._send_json(system_payload())
        elif path == "/api/drives":
            self._send_json({"drives": list_drives(), "shortcuts": shortcuts()})
        elif path == "/api/processes":
            sort = (query.get("sort") or ["cpu"])[0]
            self._send_json(processes.list_processes(sort, 300))
        elif path == "/api/startup":
            self._send_json(startup.list_items())
        elif path == "/api/cleaner/categories":
            self._send_json({"categories": [{k: v for k, v in c.items() if k not in ("paths", "dynamic")} for c in cleaner.categories()]})
        elif path == "/api/cleaner/history":
            self._send_json(cleaner.history_payload())
        elif path == "/api/cleaner/whitelist":
            self._send_json(cleaner.whitelist_payload())
        elif path == "/api/cleaner/exclusions":
            self._send_json({"exclusions": cleaner.exclusions()})
        elif path == "/api/cleaner/win-tools":
            self._send_json({"tools": [{"id": k, "label": v["label"]} for k, v in WIN_TOOLS.items()]})
        elif path == "/api/agent/state":
            self._send_json(agent.state_payload())
        elif path.startswith("/api/jobs/"):
            job = jobs.get(path.rsplit("/", 1)[-1])
            if job is None:
                self._send_error_json("Job not found", 404)
            else:
                self._send_json(job.snapshot())
        else:
            self._send_error_json("Unknown endpoint", 404)

    def _route_post(self, path: str, body: dict[str, Any]) -> None:
        if path == "/api/cleaner/scan":
            keep = [str(k) for k in (body.get("keep") or []) if isinstance(k, str)]
            days = cleaner._age_days(body.get("min_age_days"))
            self._send_json(_start_cleaner_scan(keep, days).snapshot(with_result=False))
        elif path == "/api/cleaner/dryrun":
            ids = [str(i) for i in (body.get("ids") or []) if isinstance(i, str)]
            allowed = {c["id"] for c in cleaner.categories()}
            ids = [i for i in ids if i in allowed]
            if not ids:
                self._send_error_json("Nothing selected")
                return
            keep = [str(k) for k in (body.get("keep") or []) if isinstance(k, str)]
            days = cleaner._age_days(body.get("min_age_days"))
            self._send_json(_start_cleaner_dryrun(ids, keep, days).snapshot(with_result=False))
        elif path == "/api/cleaner/exclusions":
            paths = [str(p) for p in (body.get("paths") or []) if isinstance(p, str)]
            if not isinstance(body.get("paths"), list):
                self._send_error_json("paths must be a list")
                return
            self._send_json({"ok": True, "exclusions": cleaner.set_exclusions(paths)})
        elif path == "/api/cleaner/history/clear":
            self._send_json({"ok": True, "cleared": cleaner.clear_history()})
        elif path == "/api/cleaner/clean":
            ids = [str(i) for i in (body.get("ids") or []) if isinstance(i, str)]
            allowed = {c["id"] for c in cleaner.categories()}
            ids = [i for i in ids if i in allowed]
            if not ids:
                self._send_error_json("Nothing selected")
                return
            keep = [str(k) for k in (body.get("keep") or []) if isinstance(k, str)]
            days = cleaner._age_days(body.get("min_age_days"))
            self._send_json({"ok": True, "result": cleaner.clean(ids, keep, days)})
        elif path == "/api/jobs/cleaner-inspect":
            cid = str(body.get("id") or "")
            allowed = {c["id"] for c in cleaner.categories()}
            if cid not in allowed:
                self._send_error_json("Unknown category")
                return
            days = cleaner._age_days(body.get("min_age_days"))
            self._send_json(_start_cleaner_inspect(cid, days).snapshot(with_result=False))
        elif path == "/api/jobs/leftovers":
            self._send_json(_start_leftovers().snapshot(with_result=False))
        elif path == "/api/tools/win":
            tool_id = str(body.get("id") or "")
            if tool_id not in WIN_TOOLS:
                self._send_error_json("Unknown tool")
                return
            ok, message = _open_win_tool(tool_id)
            self._send_json({"ok": ok, "message": message, "id": tool_id})
        elif path == "/api/tools/flushdns":
            ok, message = winutil.flush_dns()
            self._send_json({"ok": ok, "message": message})
        elif path == "/api/tools/restart-explorer":
            ok, message = _restart_explorer()
            self._send_json({"ok": ok, "message": message})
        elif path == "/api/tools/open-recycle":
            ok, message = winutil.open_recycle_bin()
            self._send_json({"ok": ok, "message": message})
        elif path == "/api/jobs/storage":
            self._send_json(_start_storage_scan(body).snapshot(with_result=False))
        elif path == "/api/jobs/large":
            self._send_json(_start_large_scan(body).snapshot(with_result=False))
        elif path == "/api/jobs/dupes":
            self._send_json(_start_dupe_scan(body).snapshot(with_result=False))
        elif path.startswith("/api/jobs/") and path.endswith("/cancel"):
            job_id = path[len("/api/jobs/") : -len("/cancel")]
            self._send_json({"ok": jobs.cancel(job_id)})
        elif path == "/api/processes/kill":
            self._send_json(processes.kill_process(body.get("pid")))
        elif path == "/api/startup/toggle":
            item_id = str(body.get("id") or "")
            self._send_json(startup.set_enabled(item_id, bool(body.get("enabled"))))
        elif path == "/api/files/recycle":
            paths = [str(p) for p in (body.get("paths") or []) if isinstance(p, str) and p.strip()]
            if not paths:
                self._send_error_json("No paths given")
                return
            self._send_json({"ok": True, "result": winutil.send_to_recycle_bin(paths)})
        elif path == "/api/files/reveal":
            target = str(body.get("path") or "")
            ok = _reveal(target)
            self._send_json({"ok": ok})
        elif path == "/api/agent/chat":
            res = agent.chat(body.get("text"))
            if res.get("audit"):
                auto = agent.state_payload().get("access") == "auto" and res["audit"].get("purpose") == "clean"
                job = _start_agent_audit(res["audit"].get("purpose", "full"), res["audit"].get("mode", "full"), auto)
                res["job"] = job.snapshot(with_result=False)
            self._send_json(res)
        elif path == "/api/agent/audit":
            job = _start_agent_audit(str(body.get("purpose") or "full"), str(body.get("mode") or "full"), False)
            self._send_json(job.snapshot(with_result=False))
        elif path == "/api/agent/access":
            ok, message = agent._set_access(str(body.get("level") or ""))
            if not ok:
                self._send_error_json(message, 400)
            else:
                self._send_json({"ok": True, "message": message, "state": agent.state_payload()})
        elif path == "/api/agent/decide":
            self._send_json(agent.decide(str(body.get("id") or ""), bool(body.get("approve"))))
        elif path == "/api/agent/journal/clear":
            self._send_json({"ok": True, "cleared": agent.clear_journal()})
        elif path == "/api/shutdown":
            self._send_json({"ok": True})
            threading.Thread(target=_shutdown, daemon=True).start()
        else:
            self._send_error_json("Unknown endpoint", 404)


def _reveal(path: str) -> bool:
    """Open Explorer with the file or folder selected."""
    try:
        if not path or not os.path.exists(path):
            return False
        if os.path.isdir(path):
            os.startfile(path)  # noqa: S606
        else:
            subprocess.Popen(["explorer.exe", f"/select,{os.path.normpath(path)}"])
        return True
    except Exception:
        return False


def _restart_explorer() -> tuple[bool, str]:
    """Restart explorer.exe the way Task Manager does. Open File Explorer windows close."""
    try:
        subprocess.run(
            ["taskkill", "/f", "/im", "explorer.exe"],
            capture_output=True,
            timeout=10,
            creationflags=CREATE_NO_WINDOW,
        )
        time.sleep(0.8)
        subprocess.Popen(["explorer.exe"], creationflags=CREATE_NO_WINDOW, close_fds=True)
        return True, "Explorer restarted"
    except Exception as exc:
        return False, str(exc)


# The agent borrows the same whitelisted functions the rest of Sahri uses; it never gets raw shell access.
agent.set_executors(
    clean=cleaner.clean,
    flush_dns=winutil.flush_dns,
    win_tool=_open_win_tool,
    startup_toggle=startup.set_enabled,
    open_folder=_reveal,
)


def _shutdown() -> None:
    time.sleep(0.3)
    sampler.stop()
    os._exit(0)


def _pick_port(preferred: int) -> int:
    for port in range(preferred, preferred + 30):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError("No free port found")


def _find_browser() -> str | None:
    candidates = [
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return None


def _open_ui(url: str) -> None:
    browser = _find_browser()
    if browser:
        try:
            subprocess.Popen([browser, f"--app={url}", "--window-size=1480,960", "--no-first-run"])
            return
        except Exception:
            pass
    webbrowser.open(url)


def _warm_up() -> None:
    """Fill the slow caches (PowerShell hardware query, process CPU baseline) before the UI asks."""
    try:
        processes.list_processes("cpu", 1)
    except Exception:
        pass
    try:
        sysinfo.collect_system_info()
    except Exception:
        pass
    try:
        processes.list_processes("cpu", 1)
    except Exception:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Sahri local server")
    parser.add_argument("--port", type=int, default=int(os.environ.get("SAHRI_PORT", "5781")))
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    port = _pick_port(args.port)
    sampler.start()
    threading.Thread(target=_warm_up, daemon=True).start()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.daemon_threads = True
    url = f"http://127.0.0.1:{port}/"
    print(f"Sahri running at {url}", flush=True)
    if not args.no_browser:
        threading.Timer(0.4, lambda: _open_ui(url)).start()
    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        sampler.stop()
        httpd.server_close()


if __name__ == "__main__":
    main()
