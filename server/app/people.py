"""The two people behind the page, as GitHub shows them.

The cleaner fetches each account's public contribution calendar and avatar a few times
a day and keeps them on the shared volume. The API only ever reads those files, so a
visitor's browser talks to this site alone and a slow GitHub never slows a page down.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import time
import urllib.request
from pathlib import Path

from app import config

LOGINS = [
    login.strip()
    for login in os.environ.get("GITHUB_PEOPLE", "duartecaldascardoso,FranDorrego").split(",")
    if re.fullmatch(r"[A-Za-z0-9-]{1,39}", login.strip())
]
FOLDER = config.DATA_DIR / "people"
REFRESH_SECONDS = 6 * 3600

_DAY = re.compile(r'data-date="(\d{4}-\d{2}-\d{2})"[^>]*data-level="(\d)"')
_COUNT = re.compile(r">\s*([\d,]+|No) contributions? on ")
_TOTAL = re.compile(r"([\d,]+)\s+contributions?\s+in the last year")


def _get(url: str) -> bytes:
    # Only ever called with https://github.com/ addresses built below.
    request = urllib.request.Request(  # noqa: S310
        url, headers={"User-Agent": "pdf-sanitizer", "X-Requested-With": "XMLHttpRequest"}
    )
    with urllib.request.urlopen(request, timeout=20) as response:  # noqa: S310
        return response.read(4 * 1024 * 1024)


def parse(html: str) -> dict[str, object]:
    days = sorted((date, int(level)) for date, level in _DAY.findall(html))
    total = _TOTAL.search(html)
    if total:
        count = int(total.group(1).replace(",", ""))
    else:
        count = sum(int(n.replace(",", "")) for n in _COUNT.findall(html) if n != "No")
    return {"total": count, "days": days}


def json_path(login: str) -> Path:
    return FOLDER / f"{login.lower()}.json"


def avatar_path(login: str) -> Path:
    return FOLDER / f"{login.lower()}.jpg"


def refresh() -> int:
    """Fetch what is stale. Returns how many accounts were updated."""
    FOLDER.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError, ValueError, KeyError):
        refresh_repo()
    updated = 0
    for login in LOGINS:
        target = json_path(login)
        if target.is_file() and time.time() - target.stat().st_mtime < REFRESH_SECONDS:
            continue
        data = parse(
            _get(f"https://github.com/users/{login}/contributions").decode("utf-8", "replace")
        )
        if not data["days"]:
            continue
        data["login"] = login
        part = target.with_suffix(".part")
        part.write_text(json.dumps(data))
        part.replace(target)
        avatar = _get(f"https://github.com/{login}.png?size=200")
        part.write_bytes(avatar)
        part.replace(avatar_path(login))
        updated += 1
    return updated


REPO = os.environ.get("GITHUB_REPO", "complydoc/complydoc")


def refresh_repo() -> None:
    """Stars and forks of the engine's repository, from GitHub's public API."""
    target = FOLDER / "_repo.json"
    if target.is_file() and time.time() - target.stat().st_mtime < REFRESH_SECONDS:
        return
    raw = json.loads(_get(f"https://api.github.com/repos/{REPO}"))
    data = {"repo": REPO, "stars": raw["stargazers_count"], "forks": raw["forks_count"]}
    part = target.with_suffix(".part")
    part.write_text(json.dumps(data))
    part.replace(target)


def load_repo() -> dict[str, object]:
    try:
        return dict(json.loads((FOLDER / "_repo.json").read_text()))
    except (OSError, ValueError):
        return {"repo": REPO}


def load() -> list[dict[str, object]]:
    people = []
    for login in LOGINS:
        with contextlib.suppress(OSError, ValueError):
            people.append(json.loads(json_path(login).read_text()))
    return people
