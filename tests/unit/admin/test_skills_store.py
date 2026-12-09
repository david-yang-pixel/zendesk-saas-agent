import hashlib
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from starlette.testclient import TestClient

import casework_admin.api_v2 as api_v2
from casework_admin.api_v2 import register_modern_routes
from casework_admin.app import create_app
from casework_admin.skills_store import (
    SkillConflict,
    SkillEditsUnavailable,
    SkillNotFound,
    SkillStore,
    SkillValidationError,
    parse_front_matter,
)

REPO_SKILL = "---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n\nOriginal body.\n"
EDITED_SKILL = REPO_SKILL.replace("Original body.", "Edited body.")


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    skill_dir = tmp_path / "repo" / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(REPO_SKILL, encoding="utf-8")
    (tmp_path / "repo" / "no-skill-file").mkdir()
    return tmp_path / "repo"


@pytest.fixture
def edits(tmp_path: Path) -> Path:
    path = tmp_path / "edits"
    path.mkdir()
    return path


@pytest.fixture
def store(repo: Path, edits: Path) -> SkillStore:
    return SkillStore(repo, edits)


def test_list_reports_repo_content_when_not_edited(store: SkillStore) -> None:
    views = store.list()

    assert [v.id for v in views] == ["demo"]
    view = views[0]
    assert (view.name, view.description) == ("demo", "Demo skill")
    assert view.content == REPO_SKILL
    assert view.revision == sha(REPO_SKILL)
    assert view.edited is False
    assert view.repo_changed_since_edit is False


def test_save_writes_overlay_and_base_hash_and_list_reports_edited(
    store: SkillStore, edits: Path
) -> None:
    saved = store.save("demo", EDITED_SKILL, sha(REPO_SKILL))

    assert saved.edited is True
    assert saved.content == EDITED_SKILL
    assert saved.revision == sha(EDITED_SKILL)
    assert (edits / "demo" / "SKILL.md").read_text(encoding="utf-8") == EDITED_SKILL
    assert (edits / "demo" / "base.sha256").read_text(encoding="utf-8").strip() == sha(REPO_SKILL)
    assert sorted(p.name for p in (edits / "demo").iterdir()) == ["SKILL.md", "base.sha256"]
    assert store.list() == [saved]


def test_save_with_stale_revision_conflicts(store: SkillStore, edits: Path) -> None:
    with pytest.raises(SkillConflict):
        store.save("demo", EDITED_SKILL, "stale")

    assert list(edits.iterdir()) == []


def test_concurrent_saves_from_the_same_revision_let_only_one_win(
    repo: Path, edits: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each request builds its own store, so the race is between two stores.
    other_edit = REPO_SKILL.replace("Original body.", "Other body.")
    first_is_writing = threading.Event()
    release_first = threading.Event()
    write_overlay = SkillStore._write_overlay
    writes = 0

    def first_write_waits(self: SkillStore, skill_id: str, content: bytes, base_hash: str) -> None:
        nonlocal writes
        writes += 1
        if writes == 1:
            first_is_writing.set()
            release_first.wait(timeout=5)
        write_overlay(self, skill_id, content, base_hash)

    monkeypatch.setattr(SkillStore, "_write_overlay", first_write_waits)
    outcomes: dict[str, str] = {}

    def save(who: str, content: str) -> None:
        try:
            SkillStore(repo, edits).save("demo", content, sha(REPO_SKILL))
            outcomes[who] = "saved"
        except SkillConflict:
            outcomes[who] = "conflict"

    first = threading.Thread(target=save, args=("first", EDITED_SKILL))
    first.start()
    assert first_is_writing.wait(timeout=5)
    second = threading.Thread(target=save, args=("second", other_edit))
    second.start()
    second.join(timeout=0.2)  # unserialized, the second save passes its check and writes here
    release_first.set()
    first.join(timeout=5)
    second.join(timeout=5)

    assert outcomes == {"first": "saved", "second": "conflict"}
    assert (edits / "demo" / "SKILL.md").read_text(encoding="utf-8") == EDITED_SKILL


@pytest.mark.parametrize(
    "content",
    [
        "---\ndescription: Demo skill\n---\nbody\n",
        "---\nname: demo\n---\nbody\n",
        "",
    ],
    ids=["no-name", "no-description", "empty"],
)
def test_save_rejects_missing_front_matter(store: SkillStore, edits: Path, content: str) -> None:
    with pytest.raises(SkillValidationError, match="技能开头必须保留 name 和 description 两行"):
        store.save("demo", content, sha(REPO_SKILL))

    assert list(edits.iterdir()) == []


def test_save_rejects_renamed_skill(store: SkillStore) -> None:
    renamed = EDITED_SKILL.replace("name: demo", "name: other")

    with pytest.raises(SkillValidationError) as caught:
        store.save("demo", renamed, sha(REPO_SKILL))

    assert str(caught.value) == "技能名称 name 不能修改（原来是 demo）"


def test_save_checks_conflict_before_validation(store: SkillStore) -> None:
    with pytest.raises(SkillConflict):
        store.save("demo", "", "stale")


def test_save_identical_to_repo_removes_overlay(store: SkillStore, edits: Path) -> None:
    store.save("demo", EDITED_SKILL, sha(REPO_SKILL))

    view = store.save("demo", REPO_SKILL, sha(EDITED_SKILL))

    assert view.edited is False
    assert view.content == REPO_SKILL
    assert not (edits / "demo").exists()


def test_restore_removes_overlay_and_is_idempotent(store: SkillStore, edits: Path) -> None:
    store.save("demo", EDITED_SKILL, sha(REPO_SKILL))

    restored = store.restore("demo")
    again = store.restore("demo")

    assert restored.edited is False
    assert restored.content == REPO_SKILL
    assert again == restored
    assert not (edits / "demo").exists()


def test_restore_without_overlay_does_no_io(repo: Path, tmp_path: Path) -> None:
    store = SkillStore(repo, tmp_path / "missing" / "edits")

    assert store.restore("demo").edited is False
    assert not (tmp_path / "missing").exists()


def test_repo_change_after_edit_is_reported(store: SkillStore, repo: Path) -> None:
    store.save("demo", EDITED_SKILL, sha(REPO_SKILL))
    assert store.get("demo").repo_changed_since_edit is False

    (repo / "demo" / "SKILL.md").write_text(REPO_SKILL + "Upstream line.\n", encoding="utf-8")

    view = store.get("demo")
    assert view.edited is True
    assert view.repo_changed_since_edit is True
    assert view.content == EDITED_SKILL


@pytest.mark.parametrize("skill_id", ["nope", "..", "../etc", "no-skill-file"])
def test_unknown_or_traversal_id_is_not_found(store: SkillStore, skill_id: str) -> None:
    with pytest.raises(SkillNotFound):
        store.get(skill_id)
    with pytest.raises(SkillNotFound):
        store.save(skill_id, EDITED_SKILL, sha(REPO_SKILL))
    with pytest.raises(SkillNotFound):
        store.restore(skill_id)


def test_unwritable_edits_dir_is_unavailable(repo: Path, tmp_path: Path) -> None:
    blocker = tmp_path / "regular-file"
    blocker.write_text("x", encoding="utf-8")
    store = SkillStore(repo, blocker / "edits")

    with pytest.raises(SkillEditsUnavailable):
        store.save("demo", EDITED_SKILL, sha(REPO_SKILL))


def test_missing_edits_dir_is_unavailable(repo: Path, tmp_path: Path) -> None:
    store = SkillStore(repo, tmp_path / "does-not-exist")

    with pytest.raises(SkillEditsUnavailable):
        store.save("demo", EDITED_SKILL, sha(REPO_SKILL))
    assert not (tmp_path / "does-not-exist").exists()


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        ("---\nname: a\ndescription: b\n---\n", ("a", "b")),
        ("name:   spaced  \r\ndescription:\tcrlf\r\n", ("spaced", "crlf")),
        ("name: first\nname: second\ndescription: d\n", ("first", "d")),
        ("  name: indented\ndescription: d\n", (None, "d")),
        ("my name: x\ndescription: d\n", (None, "d")),
        ("", (None, None)),
    ],
)
def test_parse_front_matter_follows_the_agent_rule(
    content: str, expected: tuple[str | None, str | None]
) -> None:
    assert parse_front_matter(content) == expected


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@asynccontextmanager
async def dummy_scope():
    yield None


@pytest.fixture
def client(repo: Path, edits: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setattr(api_v2, "_get_skills_dir", lambda: repo)
    monkeypatch.setenv("CASEWORK_SKILL_EDITS_DIR", str(edits))
    app = create_app()
    register_modern_routes(app, dummy_scope)
    return TestClient(app)


def test_route_get_and_put_return_the_view(client: TestClient) -> None:
    listed = client.get("/api/skills")
    assert listed.status_code == 200
    assert listed.json() == [
        {
            "id": "demo",
            "name": "demo",
            "description": "Demo skill",
            "content": REPO_SKILL,
            "revision": sha(REPO_SKILL),
            "edited": False,
            "repo_changed_since_edit": False,
        }
    ]

    saved = client.put(
        "/api/skills/demo",
        json={"content": EDITED_SKILL, "expected_revision": sha(REPO_SKILL)},
    )
    assert saved.status_code == 200
    assert saved.json()["edited"] is True
    assert saved.json()["revision"] == sha(EDITED_SKILL)

    restored = client.delete("/api/skills/demo/edit")
    assert restored.status_code == 200
    assert restored.json()["edited"] is False
    assert restored.json()["content"] == REPO_SKILL


def test_route_validation_error_is_400_with_message(client: TestClient) -> None:
    res = client.put("/api/skills/demo", json={"content": "", "expected_revision": sha(REPO_SKILL)})

    assert res.status_code == 400
    assert res.json()["detail"] == "技能开头必须保留 name 和 description 两行"


def test_route_unknown_skill_is_404(client: TestClient) -> None:
    put = client.put("/api/skills/nope", json={"content": EDITED_SKILL, "expected_revision": "x"})
    delete = client.delete("/api/skills/nope/edit")

    assert put.status_code == 404
    assert delete.status_code == 404


def test_route_stale_revision_is_409(client: TestClient) -> None:
    res = client.put("/api/skills/demo", json={"content": EDITED_SKILL, "expected_revision": "stale"})

    assert res.status_code == 409


def test_route_unwritable_edits_dir_is_503(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("CASEWORK_SKILL_EDITS_DIR", str(tmp_path / "missing"))

    res = client.put(
        "/api/skills/demo", json={"content": EDITED_SKILL, "expected_revision": sha(REPO_SKILL)}
    )

    assert res.status_code == 503
    assert res.json()["detail"] == "技能修改目录不可写，请检查部署"


def test_route_no_longer_creates_skill_directories(client: TestClient, repo: Path) -> None:
    res = client.put("/api/skills/brand-new", json={"content": EDITED_SKILL, "expected_revision": "x"})

    assert res.status_code == 404
    assert not (repo / "brand-new").exists()
