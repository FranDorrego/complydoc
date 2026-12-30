"""A processing worker: takes queued jobs one at a time and sanitises them.

Each job runs in a child process. A document that exhausts memory or hangs takes the
child down, not the worker, and the job is closed with a reason instead of vanishing.
"""

from __future__ import annotations

import json
import logging
import shutil
import signal
import subprocess
import sys
import time

from app import config, db

log = logging.getLogger("worker")
_stop = False


def _on_signal(*_: object) -> None:
    global _stop
    _stop = True


def _run(job_id: str, mode: str, filename: str) -> tuple[dict[str, object] | None, str | None]:
    """Sanitise one job. Returns (result, None) or (None, error code)."""
    source = config.upload(job_id)
    target = config.output(job_id)
    scratch = config.SCRATCH / job_id
    report = scratch / "result.json"
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    if not source.is_file():
        return None, "failed"

    child = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "app.sanitize",
            str(source),
            str(target),
            str(report),
            str(scratch),
            mode,
            filename,
        ]
    )
    deadline = time.monotonic() + config.JOB_TIMEOUT_SECONDS
    error: str | None = None
    try:
        while True:
            try:
                child.wait(timeout=5)
                break
            except subprocess.TimeoutExpired:
                pass
            if time.monotonic() > deadline:
                error = "timeout"
            elif not db.heartbeat(job_id):
                error = "deleted"
            elif _stop:
                error = "interrupted"
            if error:
                child.kill()
                child.wait()
                break

        if error is None:
            outcome = json.loads(report.read_text()) if report.is_file() else {}
            if child.returncode == 0 and "error" not in outcome:
                return outcome, None
            # Killed with no report: the kernel's out-of-memory killer, in practice.
            error = str(
                outcome.get("error") or ("out_of_memory" if child.returncode < 0 else "failed")
            )
        target.unlink(missing_ok=True)
        return None, error
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def _release(job_id: str) -> None:
    """Hand an interrupted job back to the queue without spending an attempt."""
    with db.connect() as conn:
        conn.execute(
            "UPDATE jobs SET status = 'queued', attempts = attempts - 1 "
            "WHERE id = ? AND status = 'processing'",
            (job_id,),
        )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    db.init()
    log.info("ready")

    while not _stop:
        job = db.claim()
        if job is None:
            time.sleep(1)
            continue

        job_id = job["id"]
        started = time.monotonic()
        result, error = _run(job_id, job["mode"], job["filename"])
        took = time.monotonic() - started

        if error == "interrupted":
            _release(job_id)
            log.info("job %s released: shutting down", job_id[:8])
            break
        if error == "deleted":
            log.info("job %s was deleted while processing", job_id[:8])
            continue

        # The upload is no longer needed either way; only the result is kept.
        (config.upload(job_id)).unlink(missing_ok=True)
        if not db.finish(job_id, result=result, error=error):
            (config.output(job_id)).unlink(missing_ok=True)
        log.info("job %s %s in %.1fs", job_id[:8], error or "done", took)


if __name__ == "__main__":
    main()
