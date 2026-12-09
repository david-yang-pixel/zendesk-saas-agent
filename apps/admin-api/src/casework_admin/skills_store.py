"""Skill edits kept as an on-disk overlay next to the repo's ``skills/`` directory.

Overlay contract (read by the agent):

* ``<edits_dir>/<skill id>/SKILL.md`` holds the edited content.
* ``<edits_dir>/<skill id>/base.sha256`` holds the hex SHA-256 of the repo
  ``SKILL.md`` bytes at the time of the edit.

The skill id is the directory name under the repo ``skills/`` directory. The
repo copy is never written; a skill without an overlay is served from the repo.
"""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

SKILL_FILE = "SKILL.md"
BASE_HASH_FILE = "base.sha256"

# apps/pi-agent/src/project-skills.ts reads front matter with the JS regexes
# /^name:\s*(.+)$/m and /^description:\s*(.+)$/m. In JS, `.` stops at any line
# terminator and `^` / `$` in multiline mode match at any of them, so the same
# terminator set is spelled out here (Python's `^` / `$` only know "\n").
_LT = "\n\r  "
_NAME_RE = re.compile(rf"(?:^|(?<=[\r  ]))name:\s*([^{_LT}]+)(?=[{_LT}]|\Z)", re.M)
_DESCRIPTION_RE = re.compile(
    rf"(?:^|(?<=[\r  ]))description:\s*([^{_LT}]+)(?=[{_LT}]|\Z)", re.M
)

_MISSING_FRONT_MATTER = "技能开头必须保留 name 和 description 两行"

# The revision check and the overlay write must not interleave, or two saves from the
# same revision both pass and one edit is silently lost. Each request builds its own
# store on the thread pool of the single admin API process, so the lock is module-wide.
_WRITE_LOCK = threading.Lock()


@dataclass(frozen=True)
class SkillView:
    id: str
    name: str
    description: str
    content: str
    revision: str
    edited: bool
    repo_changed_since_edit: bool


class SkillNotFound(LookupError):
    pass


class SkillValidationError(ValueError):
    """``str(error)`` is the Chinese message shown to the user."""


class SkillConflict(RuntimeError):
    pass


class SkillEditsUnavailable(RuntimeError):
    pass


def parse_front_matter(content: str) -> tuple[str | None, str | None]:
    name = _NAME_RE.search(content)
    description = _DESCRIPTION_RE.search(content)
    return (
        name.group(1).strip() if name else None,
        description.group(1).strip() if description else None,
    )


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class SkillStore:
    def __init__(self, repo_dir: Path, edits_dir: Path) -> None:
        self._repo_dir = repo_dir
        self._edits_dir = edits_dir

    # -- reads ---------------------------------------------------------------

    def list(self) -> list[SkillView]:
        if not self._repo_dir.is_dir():
            return []
        return [
            self._view(entry.name)
            for entry in sorted(self._repo_dir.iterdir(), key=lambda p: p.name)
            if (entry / SKILL_FILE).is_file()
        ]

    def get(self, skill_id: str) -> SkillView:
        self._require_known(skill_id)
        return self._view(skill_id)

    # -- writes --------------------------------------------------------------

    def save(self, skill_id: str, content: str, expected_revision: str) -> SkillView:
        self._require_known(skill_id)
        with _WRITE_LOCK:
            return self._save(skill_id, content, expected_revision)

    def restore(self, skill_id: str) -> SkillView:
        self._require_known(skill_id)
        with _WRITE_LOCK:
            self._remove_overlay(skill_id)
            return self._view(skill_id)

    # -- internals -----------------------------------------------------------

    def _save(self, skill_id: str, content: str, expected_revision: str) -> SkillView:
        current = self._view(skill_id)
        if expected_revision != current.revision:
            raise SkillConflict(skill_id)

        name, description = parse_front_matter(content)
        if name is None or description is None:
            raise SkillValidationError(_MISSING_FRONT_MATTER)
        repo_bytes = (self._repo_dir / skill_id / SKILL_FILE).read_bytes()
        original_name, _ = parse_front_matter(repo_bytes.decode("utf-8"))
        if original_name is not None and name != original_name:
            raise SkillValidationError(f"技能名称 name 不能修改（原来是 {original_name}）")

        content_bytes = content.encode("utf-8")
        if content_bytes == repo_bytes:
            self._remove_overlay(skill_id)
        else:
            self._write_overlay(skill_id, content_bytes, _sha256(repo_bytes))
        return self._view(skill_id)

    def _require_known(self, skill_id: str) -> None:
        # Only a plain directory name that holds a SKILL.md is a skill id;
        # anything else (``..``, ``a/b``, unknown names) never reaches the filesystem.
        if (
            not skill_id
            or skill_id in {".", ".."}
            or Path(skill_id).name != skill_id
            or not (self._repo_dir / skill_id / SKILL_FILE).is_file()
        ):
            raise SkillNotFound(skill_id)

    def _view(self, skill_id: str) -> SkillView:
        repo_bytes = (self._repo_dir / skill_id / SKILL_FILE).read_bytes()
        overlay = self._edits_dir / skill_id / SKILL_FILE
        edited = overlay.is_file()
        effective = overlay.read_bytes() if edited else repo_bytes
        repo_changed = False
        if edited:
            try:
                recorded = (self._edits_dir / skill_id / BASE_HASH_FILE).read_text(encoding="utf-8")
            except OSError:
                recorded = ""
            repo_changed = recorded.strip() != _sha256(repo_bytes)
        content = effective.decode("utf-8")
        name, description = parse_front_matter(content)
        return SkillView(
            id=skill_id,
            name=name or skill_id,
            description=description or "",
            content=content,
            revision=_sha256(effective),
            edited=edited,
            repo_changed_since_edit=repo_changed,
        )

    def _write_overlay(self, skill_id: str, content: bytes, base_hash: str) -> None:
        if not self._edits_dir.is_dir():
            raise SkillEditsUnavailable(str(self._edits_dir))
        target = self._edits_dir / skill_id
        try:
            target.mkdir(exist_ok=True)
            # Base hash first: an overlay exists only once SKILL.md does, so the
            # agent never sees edited content without the hash that describes it.
            self._replace(target / BASE_HASH_FILE, (base_hash + "\n").encode("ascii"))
            self._replace(target / SKILL_FILE, content)
        except OSError as error:
            raise SkillEditsUnavailable(str(self._edits_dir)) from error

    @staticmethod
    def _replace(path: Path, data: bytes) -> None:
        fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
            os.chmod(tmp_name, 0o644)
            os.replace(tmp_name, path)
        except BaseException:
            Path(tmp_name).unlink(missing_ok=True)
            raise

    def _remove_overlay(self, skill_id: str) -> None:
        target = self._edits_dir / skill_id
        if not target.exists():
            return
        try:
            # SKILL.md first: once it is gone the skill is no longer overridden.
            (target / SKILL_FILE).unlink(missing_ok=True)
            for leftover in target.iterdir():  # base.sha256 and any interrupted temp file
                leftover.unlink()
            target.rmdir()
        except OSError as error:
            raise SkillEditsUnavailable(str(self._edits_dir)) from error
