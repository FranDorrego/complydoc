"""One job through complydoc. Run as a child process, one per job:

    python -m app.sanitize INPUT OUTPUT RESULT.json SCRATCH_DIR MODE FILENAME

MODE picks the tool: `redact` (below), `text`, `copy` or `audit` (at the end).

For `redact`, the work is complydoc's `clean_document(..., redact=True)`: every page is rendered to
an image, detected identifiers are painted over, and the PDF is rebuilt with no text
layer and no metadata, so hidden text and embedded objects do not survive either.

complydoc holds every page image of a file in memory at once. To keep that bounded
whatever the size of the upload, a long document is cut into runs of pages, each run
is sanitised on its own, and the results are joined back in order.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from collections import Counter
from pathlib import Path

from app import config

_DPI = 150  # what complydoc renders at
_RUN_PAGES = config.RUN_PAGES
_RUN_BYTES = _RUN_PAGES * 8 * 1024 * 1024  # page images held in memory for one run


class JobError(Exception):
    """A failure the user can be told about, by code."""


def _page_bytes(page: object) -> int:
    box = page.mediabox  # type: ignore[attr-defined]
    scale = _DPI / 72
    return int(float(box.width) * scale * float(box.height) * scale * 3)


def _plan(reader: object) -> list[list[int]]:
    runs: list[list[int]] = []
    current: list[int] = []
    used = 0
    for index, page in enumerate(reader.pages):  # type: ignore[attr-defined]
        cost = _page_bytes(page)
        if cost > config.MAX_PAGE_MB * 1024 * 1024:
            raise JobError("page_too_large")
        if current and (used + cost > _RUN_BYTES or len(current) >= _RUN_PAGES):
            runs.append(current)
            current, used = [], 0
        current.append(index)
        used += cost
    if current:
        runs.append(current)
    return runs


def sanitize(source: Path, target: Path, scratch: Path) -> dict[str, object]:
    import pypdf
    from pypdf.errors import PyPdfError

    import complydoc as cd

    try:
        reader = pypdf.PdfReader(str(source))
        if reader.is_encrypted and not reader.decrypt(""):
            raise JobError("encrypted")
        pages = len(reader.pages)
        if pages == 0:
            raise JobError("invalid_pdf")
        if pages > config.MAX_PAGES:
            raise JobError("too_many_pages")
        runs = _plan(reader)
    except JobError:
        raise
    except (PyPdfError, ValueError, KeyError, OSError, RecursionError) as exc:
        raise JobError("invalid_pdf") from exc

    masked = 0
    categories: Counter[str] = Counter()
    unscanned: set[str] = set()
    out_dir = scratch / "out"
    parts: list[Path] = []

    for number, run in enumerate(runs):
        # complydoc titles its copy after the file it read, and the upload is named
        # after the job id, which is a credential: give every piece a neutral name.
        piece = scratch / f"part-{number:04d}.pdf"
        if len(runs) == 1:
            piece.symlink_to(source)
        else:
            writer = pypdf.PdfWriter()
            for index in run:
                writer.add_page(reader.pages[index])
            with piece.open("wb") as handle:
                writer.write(handle)

        result = cd.clean_document(piece, out_dir, redact=True)
        piece.unlink(missing_ok=True)
        if not result.written or result.output is None:
            print(f"complydoc wrote no copy: {result.skipped}", file=sys.stderr)
            raise JobError("invalid_pdf" if len(runs) == 1 else "failed")

        masked += result.masked
        categories.update(change.label for change in result.changes)
        unscanned.update(result.unscanned_categories)
        parts.append(result.output)

    # Joined into one file that carries no document information at all.
    merged = pypdf.PdfWriter()
    for part in parts:
        merged.append(str(part))
    merged._info = None
    with target.open("wb") as handle:
        merged.write(handle)

    return {
        "pages": pages,
        "masked": masked,
        "categories": dict(categories.most_common()),
        "unscanned": sorted(unscanned),
        "output_size": target.stat().st_size,
    }


def _stem(filename: str) -> str:
    return filename.rsplit(".", 1)[0] if "." in filename else filename


def _check_pdf(source: Path) -> None:
    """The same limits the PDF sanitiser applies, for the tools that also read PDFs."""
    import pypdf
    from pypdf.errors import PyPdfError

    try:
        reader = pypdf.PdfReader(str(source))
        if reader.is_encrypted and not reader.decrypt(""):
            raise JobError("encrypted")
        if len(reader.pages) > config.MAX_PAGES:
            raise JobError("too_many_pages")
    except JobError:
        raise
    except (PyPdfError, ValueError, KeyError, OSError, RecursionError) as exc:
        raise JobError("invalid_pdf") from exc


def masked_text(piece: Path, target: Path) -> dict[str, object]:
    """`cd.load`: the document's text, identifiers masked, hidden text taken out."""
    import complydoc as cd

    doc = cd.load(str(piece))
    target.write_text(doc.text, encoding="utf-8")
    return {
        "verdict": str(doc.verdict),
        "summary": doc.summary(),
        "masked": doc.masked,
        "categories": dict(doc.identifiers),
        "hidden": doc.removed,
        "instruction": bool(doc.instruction),
        "unscanned": sorted(doc.unscanned),
        "tokens": cd.count_tokens(doc.text).tokens,
        "media_type": "text/plain; charset=utf-8",
        "suffix": "-masked.txt",
    }


def clean_copy(piece: Path, target: Path, scratch: Path) -> dict[str, object]:
    """`cd.clean_document`: the same file, identifiers masked in place, metadata removed."""
    import complydoc as cd

    result = cd.clean_document(piece, scratch / "out")
    if not result.written or result.output is None:
        print(f"complydoc wrote no copy: {result.skipped}", file=sys.stderr)
        raise JobError("failed")
    shutil.move(result.output, target)
    return {
        "masked": result.masked,
        "categories": dict(Counter(change.label for change in result.changes).most_common()),
        "metadata_removed": len(result.metadata_removed),
        "unscanned": sorted(result.unscanned_categories),
        "media_type": "application/octet-stream",
        "suffix": f"-clean{piece.suffix}",
    }


def audit(piece: Path, target: Path) -> dict[str, object]:
    """`cd.full_audit`: cost, readiness and identifiers, written as complydoc's JSON report."""
    import complydoc as cd

    report = cd.full_audit(str(piece))
    cd.write_json(report, target)
    return {
        # No score when a part of the audit could not run on this kind of file.
        "score": None if report.overall.score is None else round(report.overall.score),
        "label": str(report.overall.label),
        "masked": report.aggregate.sensitive_total,
        "quick_wins": [win.title for win in report.quick_wins][:5],
        "media_type": "application/json",
        "suffix": "-report.json",
    }


def run(mode: str, source: Path, target: Path, scratch: Path, filename: str) -> dict[str, object]:
    extension = "." + filename.rsplit(".", 1)[-1].lower()
    if mode == "redact":
        outcome = sanitize(source, target, scratch)
        outcome.update(media_type="application/pdf", suffix="-sanitized.pdf")
    else:
        # complydoc reads a file by its extension; the upload is stored without one.
        # A hard link, not a symbolic one: complydoc follows those back to the stored name.
        piece = scratch / f"document{extension}"
        try:
            os.link(source, piece)
        except OSError:
            shutil.copyfile(source, piece)
        if extension == ".pdf":
            _check_pdf(piece)
        try:
            if mode == "text":
                outcome = masked_text(piece, target)
            elif mode == "copy":
                outcome = clean_copy(piece, target, scratch)
            else:
                outcome = audit(piece, target)
        except JobError:
            raise
        except Exception as exc:
            print(f"{mode} failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            raise JobError("failed") from exc
    outcome["output_name"] = _stem(filename) + str(outcome.pop("suffix"))
    outcome["output_size"] = target.stat().st_size
    return outcome


def main() -> int:
    source, target, report, scratch = (Path(arg) for arg in sys.argv[1:5])
    mode, filename = sys.argv[5], sys.argv[6]
    scratch.mkdir(parents=True, exist_ok=True)
    try:
        outcome: dict[str, object] = run(mode, source, target, scratch, filename)
        code = 0
    except JobError as exc:
        outcome, code = {"error": str(exc)}, 2
    except MemoryError:
        outcome, code = {"error": "out_of_memory"}, 2
    report.write_text(json.dumps(outcome))
    return code


if __name__ == "__main__":
    sys.exit(main())
