"""The cleanup process: deletes everything older than the retention window.

Every few minutes it removes expired jobs with their files, puts jobs whose worker
died back in the queue, and sweeps files that belong to no job.
"""

from __future__ import annotations

import logging
import shutil
import signal
import threading
import time

from app import config, db, people

log = logging.getLogger("cleaner")
_stop = threading.Event()
# An upload in flight or a job being worked on has files no row points at yet.
_ORPHAN_GRACE_SECONDS = 2 * 3600


def sweep() -> None:
    expired = db.expire()
    for job_id in expired:
        (config.INBOX / f"{job_id}.pdf").unlink(missing_ok=True)
        (config.OUTBOX / f"{job_id}.pdf").unlink(missing_ok=True)

    requeued, failed = db.recover_stale()

    known = db.all_ids()
    cutoff = time.time() - _ORPHAN_GRACE_SECONDS
    orphans = 0
    for folder in (config.INBOX, config.OUTBOX, config.SCRATCH):
        for path in folder.iterdir():
            if path.name.split(".")[0] in known and folder is not config.SCRATCH:
                continue
            try:
                if path.stat().st_mtime > cutoff:
                    continue
                shutil.rmtree(path) if path.is_dir() else path.unlink()
                orphans += 1
            except OSError:
                pass

    if expired or requeued or failed or orphans:
        log.info(
            "expired=%d requeued=%d failed=%d orphans=%d", len(expired), requeued, failed, orphans
        )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    signal.signal(signal.SIGTERM, lambda *_: _stop.set())
    signal.signal(signal.SIGINT, lambda *_: _stop.set())
    db.init()
    log.info("ready: files are deleted %d h after upload", config.RETENTION_HOURS)
    while not _stop.is_set():
        try:
            sweep()
        except Exception:
            log.exception("sweep failed")
        try:
            if people.refresh():
                log.info("refreshed GitHub activity")
        except Exception as exc:
            log.warning("GitHub activity not refreshed: %s", exc)
        _stop.wait(config.CLEAN_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
