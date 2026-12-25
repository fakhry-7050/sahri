"""Tiny background job runner so long scans never block the UI."""
from __future__ import annotations

import threading
import time
import traceback
import uuid
from typing import Any, Callable

MAX_KEPT = 12


class Job:
    def __init__(self, kind: str, params: dict[str, Any] | None = None) -> None:
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.params = params or {}
        self.state = "running"  # running | done | error | cancelled
        self.progress: dict[str, Any] = {}
        self.result: Any = None
        self.error: str | None = None
        self.started = time.time()
        self.finished: float | None = None
        self._cancel = threading.Event()

    def set_progress(self, **kw: Any) -> None:
        self.progress.update(kw)

    def cancel(self) -> None:
        self._cancel.set()

    @property
    def cancelled(self) -> bool:
        return self._cancel.is_set()

    def snapshot(self, with_result: bool = True) -> dict[str, Any]:
        data = {
            "id": self.id,
            "kind": self.kind,
            "params": self.params,
            "state": self.state,
            "progress": self.progress,
            "error": self.error,
            "started": self.started,
            "finished": self.finished,
            "elapsed": (self.finished or time.time()) - self.started,
        }
        if with_result:
            data["result"] = self.result
        return data


class JobManager:
    def __init__(self) -> None:
        self._jobs: dict[str, Job] = {}
        self._order: list[str] = []
        self._lock = threading.Lock()

    def start(self, kind: str, fn: Callable[[Job], Any], params: dict[str, Any] | None = None) -> Job:
        job = Job(kind, params)
        with self._lock:
            self._jobs[job.id] = job
            self._order.append(job.id)
            while len(self._order) > MAX_KEPT:
                old = self._order.pop(0)
                if self._jobs.get(old) and self._jobs[old].state != "running":
                    self._jobs.pop(old, None)

        def runner() -> None:
            try:
                result = fn(job)
                job.result = result
                job.state = "cancelled" if job.cancelled else "done"
            except Exception as exc:  # surface the failure to the UI
                job.error = f"{type(exc).__name__}: {exc}"
                job.state = "error"
                traceback.print_exc()
            finally:
                job.finished = time.time()

        threading.Thread(target=runner, daemon=True, name=f"sahri-job-{kind}").start()
        return job

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        job = self.get(job_id)
        if job and job.state == "running":
            job.cancel()
            return True
        return False
