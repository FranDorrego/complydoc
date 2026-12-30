"""The job queue: one SQLite file on the shared volume.

Every process (API replicas, workers, cleaner) opens the same file. SQLite's write
lock makes `claim` atomic, so two workers never take the same job, and there is no
broker to run or to lose.
"""

from __future__ import annotations

import contextlib
import json
import sqlite3
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from app import config

_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id           TEXT PRIMARY KEY,
    filename     TEXT NOT NULL,
    size         INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'queued',  -- queued | processing | done | failed
    created_at   REAL NOT NULL,
    started_at   REAL,
    heartbeat_at REAL,
    finished_at  REAL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    error        TEXT,
    result       TEXT
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs (status, created_at);
"""


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(config.DB_PATH, timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        yield conn
    finally:
        conn.close()


def init() -> None:
    config.ensure_dirs()
    with connect() as conn:
        conn.executescript(_SCHEMA)
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
        if "mode" not in columns:
            with contextlib.suppress(sqlite3.OperationalError):  # another process got there first
                conn.execute("ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'redact'")


def add(job_id: str, filename: str, size: int, mode: str = "redact") -> None:
    with connect() as conn:
        conn.execute(
            "INSERT INTO jobs (id, filename, size, created_at, mode) VALUES (?, ?, ?, ?, ?)",
            (job_id, filename, size, time.time(), mode),
        )


def get(job_id: str) -> sqlite3.Row | None:
    with connect() as conn:
        return conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()


def delete(job_id: str) -> bool:
    with connect() as conn:
        return conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,)).rowcount > 0


def queued_count() -> int:
    with connect() as conn:
        return conn.execute("SELECT COUNT(*) FROM jobs WHERE status = 'queued'").fetchone()[0]


def position(created_at: float) -> int:
    """How many queued jobs are ahead of one created at this time."""
    with connect() as conn:
        return conn.execute(
            "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND created_at < ?", (created_at,)
        ).fetchone()[0]


def claim() -> sqlite3.Row | None:
    """Take the oldest queued job, or None. Atomic across processes."""
    now = time.time()
    with connect() as conn:
        return conn.execute(
            """
            UPDATE jobs
               SET status = 'processing', started_at = ?, heartbeat_at = ?,
                   attempts = attempts + 1
             WHERE id = (SELECT id FROM jobs WHERE status = 'queued'
                         ORDER BY created_at LIMIT 1)
            RETURNING *
            """,
            (now, now),
        ).fetchone()


def heartbeat(job_id: str) -> bool:
    """Say the job is still being worked on. False when it was deleted meanwhile."""
    with connect() as conn:
        return (
            conn.execute(
                "UPDATE jobs SET heartbeat_at = ? WHERE id = ? AND status = 'processing'",
                (time.time(), job_id),
            ).rowcount
            > 0
        )


def finish(job_id: str, *, result: dict[str, Any] | None = None, error: str | None = None) -> bool:
    """Close a job. False when it is no longer this worker's to close."""
    with connect() as conn:
        return (
            conn.execute(
                """
                UPDATE jobs SET status = ?, finished_at = ?, error = ?, result = ?
                 WHERE id = ? AND status = 'processing'
                """,
                (
                    "failed" if error else "done",
                    time.time(),
                    error,
                    json.dumps(result) if result else None,
                    job_id,
                ),
            ).rowcount
            > 0
        )


def recover_stale() -> tuple[int, int]:
    """Requeue jobs whose worker went silent; fail the ones already retried."""
    cutoff = time.time() - config.STALE_AFTER_SECONDS
    with connect() as conn:
        failed = conn.execute(
            """
            UPDATE jobs SET status = 'failed', finished_at = ?, error = 'failed'
             WHERE status = 'processing' AND heartbeat_at < ? AND attempts >= ?
            """,
            (time.time(), cutoff, config.MAX_ATTEMPTS),
        ).rowcount
        requeued = conn.execute(
            "UPDATE jobs SET status = 'queued' WHERE status = 'processing' AND heartbeat_at < ?",
            (cutoff,),
        ).rowcount
    return requeued, failed


def expire() -> list[str]:
    """Remove jobs past the retention window and return their ids."""
    cutoff = time.time() - config.RETENTION_SECONDS
    with connect() as conn:
        rows = conn.execute(
            "DELETE FROM jobs WHERE created_at < ? RETURNING id", (cutoff,)
        ).fetchall()
    return [row["id"] for row in rows]


def all_ids() -> set[str]:
    with connect() as conn:
        return {row["id"] for row in conn.execute("SELECT id FROM jobs")}
