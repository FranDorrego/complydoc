"""The HTTP API: upload a file, poll its job, download the result.

    POST   /api/jobs?filename=contract.pdf&mode=redact   body: the file's bytes
    GET    /api/jobs/{id}
    GET    /api/jobs/{id}/download
    DELETE /api/jobs/{id}

A job id is random and unguessable, and it is the only credential: whoever holds it
can read and delete that job, and nobody can list jobs.
"""

from __future__ import annotations

import json
import re
import secrets
import shutil
import sqlite3
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from starlette.requests import ClientDisconnect

from app import config, db, people

app = FastAPI(
    title="PDF Sanitizer",
    summary="Upload a PDF, get back a copy that is safe to share. Powered by complydoc.",
    version="1.0.0",
    docs_url="/api/docs",
    redoc_url=None,
    openapi_url="/api/openapi.json",
)
db.init()

_ID = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_PDF_MAGIC = b"%PDF-"


def _clean_name(raw: str) -> str:
    name = raw.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable()).strip() or "document.pdf"
    return name[-200:]


def _extension(name: str) -> str:
    return "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""


def _public(row: sqlite3.Row) -> dict[str, Any]:
    job: dict[str, Any] = {
        "id": row["id"],
        "filename": row["filename"],
        "size": row["size"],
        "mode": row["mode"],
        "status": row["status"],
        "created_at": row["created_at"],
        "expires_at": row["created_at"] + config.RETENTION_SECONDS,
    }
    if row["status"] == "queued":
        job["position"] = db.position(row["created_at"]) + 1
    if row["status"] == "failed":
        job["error"] = row["error"] or "failed"
    if row["status"] == "done":
        job["result"] = json.loads(row["result"] or "{}")
        job["download_url"] = f"/api/jobs/{row['id']}/download"
    return job


def _job(job_id: str) -> sqlite3.Row:
    row = db.get(job_id) if _ID.match(job_id) else None
    if row is None:
        raise HTTPException(404, "No such job. Files are deleted after the retention window.")
    return row


@app.get("/api/health", include_in_schema=False)
def health() -> dict[str, str]:
    db.queued_count()
    return {"status": "ok"}


@app.get("/api/config")
def limits() -> dict[str, Any]:
    """The limits this instance runs with."""
    return {
        "modes": {mode: list(extensions) for mode, extensions in config.MODES.items()},
        "max_upload_mb": config.MAX_UPLOAD_MB,
        "retention_hours": config.RETENTION_HOURS,
        "max_pages": config.MAX_PAGES,
    }


@app.get("/api/project", include_in_schema=False)
def read_project() -> Response:
    """The engine behind the page: its repository, its stars and the version running here."""
    import complydoc

    data = {**people.load_repo(), "version": complydoc.__version__, "license": "MIT"}
    return Response(
        json.dumps(data),
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/api/people", include_in_schema=False)
def read_people() -> Response:
    """GitHub activity of the people behind the page, for its credits."""
    return Response(
        json.dumps(people.load()),
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/api/people/{login}/avatar", include_in_schema=False)
def read_avatar(login: str) -> FileResponse:
    known = {name.lower() for name in people.LOGINS}
    path = people.avatar_path(login)
    if login.lower() not in known or not path.is_file():
        raise HTTPException(404, "No such person.")
    return FileResponse(
        path, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"}
    )


@app.post("/api/jobs", status_code=201)
async def create_job(
    request: Request,
    filename: str = Query("document.pdf", max_length=300, description="Name of the file."),
    mode: str = Query(
        "redact",
        description=(
            "What to do with the file. `redact`: a PDF rebuilt with identifiers covered. "
            "`text`: the document's text with identifiers masked and hidden text removed. "
            "`copy`: a Word, Excel, PowerPoint, HTML, email or text file with identifiers "
            "masked in place. `audit`: complydoc's full report on the file, as JSON."
        ),
    ),
) -> dict[str, Any]:
    """Upload one file as the raw request body and queue it."""
    name = _clean_name(filename)
    if mode not in config.MODES:
        raise HTTPException(422, f"Unknown mode. Use one of: {', '.join(config.MODES)}.")
    if _extension(name) not in config.MODES[mode]:
        accepted = ", ".join(config.MODES[mode])
        raise HTTPException(415, f"This tool takes {accepted} files.")
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > config.MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"The file is larger than {config.MAX_UPLOAD_MB} MB.")
    if db.queued_count() >= config.MAX_QUEUE:
        raise HTTPException(503, "The queue is full. Try again in a few minutes.")
    free = shutil.disk_usage(config.DATA_DIR).free
    if free < config.MIN_FREE_MB * 1024 * 1024 + int(declared or 0):
        raise HTTPException(507, "The server is out of space. Try again later.")

    job_id = secrets.token_urlsafe(18)
    part = config.SCRATCH / f"{job_id}.part"
    size = 0
    head = b""
    try:
        with part.open("wb") as handle:
            async for chunk in request.stream():
                size += len(chunk)
                if size > config.MAX_UPLOAD_BYTES:
                    raise HTTPException(413, f"The file is larger than {config.MAX_UPLOAD_MB} MB.")
                if len(head) < 1024:
                    head += chunk[: 1024 - len(head)]
                handle.write(chunk)
        if _extension(name) == ".pdf" and _PDF_MAGIC not in head:
            raise HTTPException(415, "This is not a PDF file.")
        if _extension(name) in (".docx", ".xlsx", ".pptx") and not head.startswith(b"PK"):
            raise HTTPException(415, "This is not an Office file.")
        part.replace(config.upload(job_id))
    except ClientDisconnect:
        part.unlink(missing_ok=True)
        raise HTTPException(400, "The upload was interrupted.") from None
    except BaseException:
        part.unlink(missing_ok=True)
        raise

    db.add(job_id, name, size, mode)
    return _public(_job(job_id))


@app.get("/api/jobs/{job_id}")
def read_job(job_id: str) -> dict[str, Any]:
    """Where a job stands: queued, processing, done or failed."""
    return _public(_job(job_id))


@app.get("/api/jobs/{job_id}/download")
def download(job_id: str) -> FileResponse:
    """The result, once the job is done: a PDF, a text file, a clean copy or a report."""
    row = _job(job_id)
    path = config.output(job_id)
    if row["status"] != "done" or not path.is_file():
        raise HTTPException(409, "The file is not ready.")
    result = json.loads(row["result"] or "{}")
    return FileResponse(
        path,
        media_type=result.get("media_type", "application/pdf"),
        filename=result.get("output_name", "sanitized.pdf"),
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@app.delete("/api/jobs/{job_id}", status_code=204)
def delete_job(job_id: str) -> Response:
    """Delete a job and its files now, without waiting for the retention window."""
    _job(job_id)
    db.delete(job_id)
    (config.upload(job_id)).unlink(missing_ok=True)
    (config.output(job_id)).unlink(missing_ok=True)
    return Response(status_code=204)
