"""Settings, all read from the environment. Defaults match compose.yaml."""

from __future__ import annotations

import os
from pathlib import Path


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name, default))


DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
INBOX = DATA_DIR / "in"
OUTBOX = DATA_DIR / "out"
SCRATCH = DATA_DIR / "tmp"
DB_PATH = DATA_DIR / "jobs.sqlite"

MAX_UPLOAD_MB = _int("MAX_UPLOAD_MB", 500)
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
RETENTION_HOURS = _int("RETENTION_HOURS", 24)
RETENTION_SECONDS = RETENTION_HOURS * 3600

# A sanitised PDF is rebuilt from page images, so cost grows with the page count.
MAX_PAGES = _int("MAX_PAGES", 500)
# Pages sanitised together. Memory grows with this, speed barely does.
RUN_PAGES = _int("RUN_PAGES", 10)
# A single page that would render to more than this is refused.
MAX_PAGE_MB = _int("MAX_PAGE_MB", 400)
JOB_TIMEOUT_SECONDS = _int("JOB_TIMEOUT_SECONDS", 1800)
# A job whose worker died is retried once, then failed.
MAX_ATTEMPTS = _int("MAX_ATTEMPTS", 2)
STALE_AFTER_SECONDS = _int("STALE_AFTER_SECONDS", 120)

# Uploads are refused when the queue or the disk is this full.
MAX_QUEUE = _int("MAX_QUEUE", 200)
MIN_FREE_MB = _int("MIN_FREE_MB", 1024)

CLEAN_INTERVAL_SECONDS = _int("CLEAN_INTERVAL_SECONDS", 300)


# What each tool accepts. `redact` is the PDF sanitiser; the others are complydoc's
# other ways of making a document safe to pass on.
_DOCUMENTS = (".docx", ".xlsx", ".pptx", ".html", ".htm", ".md", ".txt", ".eml")
MODES: dict[str, tuple[str, ...]] = {
    "redact": (".pdf",),
    "text": (".pdf", *_DOCUMENTS),
    "copy": _DOCUMENTS,
    "audit": (".pdf", *_DOCUMENTS),
}


def upload(job_id: str) -> Path:
    """Where a job's upload is kept until it has been processed."""
    return INBOX / f"{job_id}.bin"


def output(job_id: str) -> Path:
    """Where a job's result is kept until it expires."""
    return OUTBOX / f"{job_id}.bin"


def ensure_dirs() -> None:
    for folder in (INBOX, OUTBOX, SCRATCH):
        folder.mkdir(parents=True, exist_ok=True)
