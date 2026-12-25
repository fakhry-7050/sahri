"""Storage analysis: folder tree scan, large-file finder, duplicate finder."""
from __future__ import annotations

import hashlib
import heapq
import os
import stat as stat_mod
import time
from collections import defaultdict
from typing import Any, Callable, Iterator

REPARSE_POINT = 0x400
SKIP_DIR_NAMES = {
    "system volume information",
    "$recycle.bin",
    "config.msi",
    "$sysreset",
    "$windows.~bt",
    "$windows.~ws",
    "$winreagent",
    "documents and settings",
}
VIRTUAL_FILES = {"pagefile.sys", "hiberfil.sys", "swapfile.sys", "dumpstack.log.tmp"}
LARGE_FILE_MIN = 1 * 1024 * 1024  # smallest file that can appear in "largest files"


def _is_reparse(entry: os.DirEntry) -> bool:
    try:
        st = entry.stat(follow_symlinks=False)
        return bool(getattr(st, "st_file_attributes", 0) & REPARSE_POINT)
    except OSError:
        return True


def iter_tree(job: Any, root: str) -> Iterator[tuple[str, os.DirEntry, int]]:
    """Yield (dirpath, entry, depth) for files and folders under root without following links."""
    stack: list[tuple[str, int]] = [(root, 0)]
    while stack:
        if job.cancelled:
            return
        path, depth = stack.pop()
        try:
            it = os.scandir(path)
        except OSError:
            continue
        with it:
            subdirs: list[tuple[str, int]] = []
            for entry in it:
                if job.cancelled:
                    return
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name.lower() in SKIP_DIR_NAMES or _is_reparse(entry):
                            continue
                        subdirs.append((entry.path, depth + 1))
                        yield (path, entry, depth)
                    elif entry.is_file(follow_symlinks=False):
                        yield (path, entry, depth)
                except OSError:
                    continue
            # depth-first order, keeps the "current folder" display meaningful
            stack.extend(reversed(subdirs))


class _TreeScanner:
    def __init__(self, job: Any, root: str) -> None:
        self.job = job
        self.root = root
        self.files = 0
        self.dirs = 0
        self.total = 0
        self.errors = 0
        self.ext_bytes: dict[str, int] = defaultdict(int)
        self.ext_files: dict[str, int] = defaultdict(int)
        self.largest: list[tuple[int, str]] = []
        self._last_progress = 0.0
        self._tick = 0

    def _progress(self, current: str, force: bool = False) -> None:
        now = time.time()
        if force or now - self._last_progress > 0.2:
            self._last_progress = now
            self.job.set_progress(files=self.files, bytes=self.total, current=current)

    def walk(self, path: str, depth: int, node: dict[str, Any] | None) -> tuple[int, int]:
        total = 0
        files = 0
        try:
            it = os.scandir(path)
        except OSError:
            self.errors += 1
            return 0, 0
        with it:
            for entry in it:
                if self.job.cancelled:
                    break
                self._tick += 1
                if self._tick % 128 == 0:
                    self._progress(path)
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name.lower() in SKIP_DIR_NAMES or _is_reparse(entry):
                            continue
                        self.dirs += 1
                        child = None
                        if node is not None and depth < 2:
                            child = {
                                "name": entry.name,
                                "path": entry.path,
                                "size": 0,
                                "files": 0,
                                "loose": 0,
                                "kind": "dir",
                                "children": [],
                            }
                            node["children"].append(child)
                        size, count = self.walk(entry.path, depth + 1, child)
                        if child is not None:
                            child["size"] = size
                            child["files"] = count
                        total += size
                        files += count
                    elif entry.is_file(follow_symlinks=False):
                        size = entry.stat(follow_symlinks=False).st_size
                        total += size
                        files += 1
                        self.files += 1
                        self.total += size
                        lname = entry.name.lower()
                        ext = os.path.splitext(lname)[1] or "(none)"
                        self.ext_bytes[ext] += size
                        self.ext_files[ext] += 1
                        if node is not None and 1 <= depth <= 2:
                            node["loose"] += size
                        if size >= LARGE_FILE_MIN and lname not in VIRTUAL_FILES:
                            item = (size, entry.path)
                            if len(self.largest) < 200:
                                heapq.heappush(self.largest, item)
                            elif item > self.largest[0]:
                                heapq.heapreplace(self.largest, item)
                except OSError:
                    self.errors += 1
                    continue
        return total, files


def _finalize_node(node: dict[str, Any], budget: int = 36) -> dict[str, Any]:
    kids = sorted(node.get("children", []), key=lambda c: c["size"], reverse=True)
    if len(kids) > budget:
        rest = kids[budget - 1 :]
        other = {
            "name": f"{len(rest)} smaller folders",
            "path": "",
            "size": sum(c["size"] for c in rest),
            "files": sum(c["files"] for c in rest),
            "loose": 0,
            "kind": "other",
            "children": [],
        }
        kids = kids[: budget - 1] + [other]
    out_children = [_finalize_node(k, budget) for k in kids]
    if node.get("loose", 0) > 0 and node.get("kind") == "dir":
        out_children.append(
            {
                "name": "files in this folder",
                "path": node.get("path", ""),
                "size": node["loose"],
                "files": 0,
                "kind": "loose",
                "children": [],
            }
        )
        out_children.sort(key=lambda c: c["size"], reverse=True)
    return {
        "name": node["name"],
        "path": node.get("path", ""),
        "size": node["size"],
        "files": node.get("files", 0),
        "kind": node.get("kind", "dir"),
        "children": out_children,
    }


def scan_storage(job: Any, root: str) -> dict[str, Any]:
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        raise FileNotFoundError(f"Folder not found: {root}")
    scanner = _TreeScanner(job, root)
    root_node = {"name": os.path.basename(root.rstrip("\\/")) or root, "path": root, "size": 0, "files": 0, "loose": 0, "kind": "dir", "children": []}
    total, files = scanner.walk(root, 0, root_node)
    root_node["size"] = total
    root_node["files"] = files
    job.set_progress(files=scanner.files, bytes=scanner.total, current="")

    exts = sorted(scanner.ext_bytes.items(), key=lambda kv: kv[1], reverse=True)
    top_exts = [{"ext": e, "bytes": b, "files": scanner.ext_files[e]} for e, b in exts[:14]]
    rest = exts[14:]
    if rest:
        top_exts.append(
            {"ext": f"{len(rest)} other types", "bytes": sum(b for _, b in rest), "files": sum(scanner.ext_files[e] for e, _ in rest)}
        )

    return {
        "root": root,
        "total_bytes": total,
        "total_files": files,
        "total_dirs": scanner.dirs,
        "errors": scanner.errors,
        "cancelled": job.cancelled,
        "tree": _finalize_node(root_node),
        "largest_files": [{"size": s, "path": p} for s, p in sorted(scanner.largest, reverse=True)],
        "extensions": top_exts,
    }


def scan_large_files(job: Any, root: str, min_mb: float = 100, limit: int = 250) -> dict[str, Any]:
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        raise FileNotFoundError(f"Folder not found: {root}")
    min_bytes = int(max(1.0, min_mb) * 1024 * 1024)
    heap: list[tuple[int, str]] = []
    seen = 0
    matched = 0
    scanned_bytes = 0
    last = 0.0
    for dirpath, entry, _depth in iter_tree(job, root):
        if not entry.is_file(follow_symlinks=False):
            continue
        try:
            size = entry.stat(follow_symlinks=False).st_size
        except OSError:
            continue
        seen += 1
        scanned_bytes += size
        if size >= min_bytes and entry.name.lower() not in VIRTUAL_FILES:
            matched += 1
            item = (size, entry.path)
            if len(heap) < limit:
                heapq.heappush(heap, item)
            elif item > heap[0]:
                heapq.heapreplace(heap, item)
        now = time.time()
        if now - last > 0.2:
            last = now
            job.set_progress(files=seen, matched=matched, current=dirpath, bytes=scanned_bytes)
    files = [{"size": s, "path": p} for s, p in sorted(heap, reverse=True)]
    return {
        "root": root,
        "min_bytes": min_bytes,
        "files": files,
        "matched": matched,
        "total_bytes": sum(f["size"] for f in files),
        "scanned_files": seen,
        "scanned_bytes": scanned_bytes,
        "cancelled": job.cancelled,
    }


def _hash_file(path: str, limit: int | None = None) -> str | None:
    h = hashlib.sha1()
    try:
        with open(path, "rb") as fh:
            remaining = limit
            while True:
                chunk = fh.read(min(1024 * 1024, remaining) if remaining is not None else 1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
                if remaining is not None:
                    remaining -= len(chunk)
                    if remaining <= 0:
                        break
        return h.hexdigest()
    except OSError:
        return None


def scan_duplicates(job: Any, root: str, min_mb: float = 1, max_groups: int = 200) -> dict[str, Any]:
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        raise FileNotFoundError(f"Folder not found: {root}")
    min_bytes = int(max(0.1, min_mb) * 1024 * 1024)
    by_size: dict[int, list[str]] = defaultdict(list)
    seen = 0
    last = 0.0
    for dirpath, entry, _depth in iter_tree(job, root):
        if not entry.is_file(follow_symlinks=False):
            continue
        try:
            size = entry.stat(follow_symlinks=False).st_size
        except OSError:
            continue
        seen += 1
        if size >= min_bytes and size > 0 and entry.name.lower() not in VIRTUAL_FILES:
            by_size[size].append(entry.path)
        now = time.time()
        if now - last > 0.2:
            last = now
            job.set_progress(phase="indexing", files=seen, current=dirpath)

    candidates = 0
    for paths in by_size.values():
        if len(paths) > 1:
            candidates += len(paths)
    job.set_progress(phase="hashing", files=seen, candidates=candidates, done=0)

    # stage 1: hash the first 64 KiB, stage 2: hash the whole file only on collisions
    partial: dict[tuple[int, str], list[str]] = defaultdict(list)
    done = 0
    for size, paths in by_size.items():
        if len(paths) < 2:
            continue
        for p in paths:
            if job.cancelled:
                break
            digest = _hash_file(p, 64 * 1024)
            if digest:
                partial[(size, digest)].append(p)
            done += 1
            now = time.time()
            if now - last > 0.2:
                last = now
                job.set_progress(phase="hashing", files=seen, candidates=candidates, done=done, current=p)

    groups: dict[tuple[int, str], list[str]] = defaultdict(list)
    for (size, _digest), paths in partial.items():
        if len(paths) < 2:
            continue
        if size <= 64 * 1024:
            groups[(size, _digest)].extend(paths)
            continue
        for p in paths:
            if job.cancelled:
                break
            digest = _hash_file(p)
            if digest:
                groups[(size, digest)].append(p)
            done += 1
            now = time.time()
            if now - last > 0.2:
                last = now
                job.set_progress(phase="verifying", files=seen, candidates=candidates, done=done, current=p)

    result_groups = []
    for (size, digest), paths in groups.items():
        if len(paths) < 2:
            continue
        result_groups.append({"size": size, "hash": digest[:12], "files": sorted(paths)})
    result_groups.sort(key=lambda g: g["size"] * (len(g["files"]) - 1), reverse=True)
    total_groups = len(result_groups)
    trimmed = result_groups[:max_groups]
    wasted = sum(g["size"] * (len(g["files"]) - 1) for g in trimmed)
    job.set_progress(phase="done", files=seen, candidates=candidates, done=done, current="")
    return {
        "root": root,
        "min_bytes": min_bytes,
        "groups": trimmed,
        "group_count": total_groups,
        "wasted_bytes": wasted,
        "scanned_files": seen,
        "cancelled": job.cancelled,
    }
