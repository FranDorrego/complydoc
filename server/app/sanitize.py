"""Sanitise one PDF with complydoc. Run as a child process, one per job:

    python -m app.sanitize INPUT.pdf OUTPUT.pdf RESULT.json SCRATCH_DIR

The work is complydoc's `clean_document(..., redact=True)`: every page is rendered to
an image, detected identifiers are painted over, and the PDF is rebuilt with no text
layer and no metadata, so hidden text and embedded objects do not survive either.

complydoc holds every page image of a file in memory at once. To keep that bounded
whatever the size of the upload, a long document is cut into runs of pages, each run
is sanitised on its own, and the results are joined back in order.
"""

from __future__ import annotations

import json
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


def main() -> int:
    source, target, report, scratch = (Path(arg) for arg in sys.argv[1:5])
    scratch.mkdir(parents=True, exist_ok=True)
    try:
        outcome: dict[str, object] = sanitize(source, target, scratch)
        code = 0
    except JobError as exc:
        outcome, code = {"error": str(exc)}, 2
    except MemoryError:
        outcome, code = {"error": "out_of_memory"}, 2
    report.write_text(json.dumps(outcome))
    return code


if __name__ == "__main__":
    sys.exit(main())
