"""Sahri launcher: starts the local server and opens the app window.

This is the entry point of the packaged Sahri.exe. Double-clicking the exe does the same as Sahri.bat, but needs no
Python install. Running it from source also works:  py sahri.py  (same options as app/server.py).
"""
from __future__ import annotations

import os
import sys


def _bundle_dir() -> str:
    """Folder that holds the app/ tree: the PyInstaller temp folder when frozen, the repo otherwise."""
    if getattr(sys, "frozen", False):
        return getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def _show_error(message: str) -> None:
    """A windowed exe has no console, so surface startup errors in a message box instead of failing silently."""
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, "Sahri", 0x10)
    except Exception:
        pass


def main() -> None:
    base = _bundle_dir()
    if getattr(sys, "frozen", False):
        # The bundle keeps the modules (server, core) at its root and the interface in <root>/web.
        app_dir = base
        web_dir = os.path.join(base, "web")
    else:
        app_dir = os.path.join(base, "app")
        web_dir = os.path.join(app_dir, "web")
    if app_dir not in sys.path:
        sys.path.insert(0, app_dir)

    import server  # noqa: E402

    # Pin the interface folder explicitly: server.py works it out from its own __file__, which differs between
    # a source checkout and a frozen bundle.
    server.WEB_ROOT = web_dir
    server.main()


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        if getattr(sys, "frozen", False):
            _show_error(f"Sahri could not start.\n\n{type(exc).__name__}: {exc}")
            raise SystemExit(1)
        raise
