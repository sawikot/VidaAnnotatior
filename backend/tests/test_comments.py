"""Comments on slides, spots, patches and annotations: who may do what, what happens to a comment when
the thing it is about moves or goes, versions, the notes from before, and the export."""
import gzip
import io
import json
import zipfile

import pytest

from app.core.config import get_settings
from app.database.session import _carry_notes_into_comments, get_db
from app.main import app
from app.models.annotation import GeometryAnnotation
from app.models.comment import Comment
from app.models.patch import Patch
from app.models.version import ProjectVersion
from app.services import versioning
from tests.test_auth import add_user, api, client_for, setup_admin  # noqa: F401  (fixture)
from tests.test_export_formats import rows
from tests.test_slide_import_api import SLIDE

GRID = {"patch_width": 512, "patch_height": 512, "stride_x": 512, "stride_y": 512, "target_magnification": 40, "min_tissue_fraction": 0}
SQUARE = [[10, 10], [60, 10], [60, 40], [10, 40]]


class Work:
    """A project with two slides, one of them cut into patches; Ann and Ben annotate in it, Max manages it."""

    def __init__(self, api):  # noqa: F811
        self.admin = setup_admin(api)
        add_user(self.admin, "Max", "max@lab.org", "manager")
        self.people = {n: add_user(self.admin, n, f"{n.lower()}@lab.org", "annotator") for n in ("Ann", "Ben", "Out")}
        self.max = client_for(api, "max@lab.org")
        self.ann, self.ben, self.out = (client_for(api, f"{n}@lab.org") for n in ("ann", "ben", "out"))
        self.pid = self.max.post("/api/projects", json={"name": "Work"}).json()["id"]
        files = [("files", (n, SLIDE, "application/octet-stream")) for n in ("s1.tif", "s2.tif")]
        slides = self.max.post(f"/api/projects/{self.pid}/slides/upload", files=files).json()["slides"]
        self.sid, self.other = (next(s["id"] for s in slides if s["filename"] == n) for n in ("s1.tif", "s2.tif"))
        self.max.post(f"/api/projects/{self.pid}/members", json={"user_id": self.people["Ann"]["id"]})
        self.max.post(f"/api/projects/{self.pid}/members", json={"user_id": self.people["Ben"]["id"], "all_slides": False, "slide_ids": [self.sid]})
        self.config = self.max.get(f"/api/projects/{self.pid}").json()["active_config_version_id"]
        self.cut()

    def cut(self, **grid):
        res = self.max.post(f"/api/slides/{self.sid}/generate-patches", json={"config_version_id": self.config, "grid": {**GRID, **grid}})
        assert res.status_code == 200, res.text

    def patches(self):
        return self.max.get(f"/api/slides/{self.sid}/patches").json()["items"]

    def draw(self, points=SQUARE):
        res = self.ann.post(f"/api/slides/{self.sid}/annotations", json={"type": "polygon", "coordinates_level0": points})
        assert res.status_code == 201, res.text
        return res.json()

    def say(self, who, kind, text="hello", sid=None, **where):
        return who.post(f"/api/slides/{sid or self.sid}/comments", json={"kind": kind, "text": text, **where})

    def comments(self, who=None, sid=None):
        return (who or self.ann).get(f"/api/slides/{sid or self.sid}/comments").json()

    def save(self):
        res = self.max.post(f"/api/projects/{self.pid}/versions", json={"name": None})
        assert res.status_code == 201, res.text
        return res.json()["current_version_id"]

    def unsaved(self):
        return self.max.get(f"/api/projects/{self.pid}/versions").json()["has_unsaved_changes"]

    def open(self, version_id):
        res = self.max.post(f"/api/projects/{self.pid}/versions/{version_id}/switch", json={"discard_changes": True})
        assert res.status_code == 200, res.text


@pytest.fixture()
def work(api, monkeypatch):  # noqa: F811
    monkeypatch.setattr("app.api.processing.get_settings", get_settings)
    return Work(api)


@pytest.fixture()
def session(work):
    gen = app.dependency_overrides[get_db]()
    yield next(gen)
    gen.close()


def test_the_four_kinds_and_where_each_is(work):
    patch, shape = work.patches()[1], work.draw()
    assert work.say(work.ann, "slide", "  re-scan  ").json()["text"] == "re-scan"
    pin = work.say(work.ann, "pin", x=700.5, y=20).json()
    on_patch = work.say(work.ann, "patch", patch_id=patch["id"]).json()
    on_shape = work.say(work.ann, "annotation", annotation_id=shape["id"]).json()

    assert [c["kind"] for c in work.comments()] == ["slide", "pin", "patch", "annotation"]
    assert work.comments()[0]["x"] is None and (pin["x"], pin["y"]) == (700.5, 20)
    assert (on_patch["x"], on_patch["width"], on_patch["patch_index"]) == (patch["x"], patch["width_l0"], patch["patch_index"])
    assert (on_shape["x"], on_shape["y"], on_shape["width"], on_shape["height"]) == (10, 10, 50, 30)
    assert on_shape["author"] == "Ann" and not on_shape["original_removed"]


@pytest.mark.parametrize("body", [
    {"kind": "slide", "text": "   "}, {"kind": "slide", "text": "x" * 4001}, {"kind": "pin", "text": "a"}, {"kind": "pin", "text": "a", "x": -5, "y": 3},
    {"kind": "pin", "text": "a", "x": 5, "y": 99999}, {"kind": "patch", "text": "a"}, {"kind": "annotation", "text": "a", "annotation_id": 999}, {"kind": "page", "text": "a"},
])  # fmt: skip
def test_what_cannot_be_posted(work, body):
    assert work.ann.post(f"/api/slides/{work.sid}/comments", json=body).status_code == 422
    assert work.comments() == []


def test_a_patch_of_another_slide_is_refused(work):
    assert work.say(work.max, "patch", sid=work.other, patch_id=work.patches()[0]["id"]).status_code == 422


def test_replies_and_resolving(work):
    top = work.say(work.ann, "slide", "Blurry?").json()
    thread = work.ben.post(f"/api/comments/{top['id']}/replies", json={"text": "Yes"}).json()
    assert [(r["author"], r["text"]) for r in thread["replies"]] == [("Ben", "Yes")]
    # a reply to a reply joins the same thread
    thread = work.ann.post(f"/api/comments/{thread['replies'][0]['id']}/replies", json={"text": "Thanks"}).json()
    assert thread["id"] == top["id"] and [r["text"] for r in thread["replies"]] == ["Yes", "Thanks"]

    done = work.ben.put(f"/api/comments/{top['id']}", json={"resolved": True}).json()
    assert (done["resolved"], done["resolved_by"], done["edited_at"]) == (True, "Ben", None) and done["resolved_at"]
    assert work.ben.put(f"/api/comments/{thread['replies'][0]['id']}", json={"resolved": True}).status_code == 422
    again = work.ann.put(f"/api/comments/{top['id']}", json={"resolved": False}).json()
    assert (again["resolved"], again["resolved_by"], again["resolved_at"]) == (False, None, None)


def test_only_the_author_edits_and_only_the_author_or_a_manager_deletes(work):
    top = work.say(work.ann, "slide", "Mine").json()
    url = f"/api/comments/{top['id']}"
    assert (top["can_edit"], top["can_delete"]) == (True, True)
    seen = {name: work.comments(who)[0] for name, who in (("ben", work.ben), ("max", work.max))}
    assert (seen["ben"]["can_edit"], seen["ben"]["can_delete"]) == (False, False)
    assert (seen["max"]["can_edit"], seen["max"]["can_delete"]) == (False, True)
    for who in (work.ben, work.max, work.admin):
        assert who.put(url, json={"text": "Changed"}).status_code == 403
    assert work.ben.delete(url).status_code == 403
    edited = work.ann.put(url, json={"text": "Better"}).json()
    assert edited["text"] == "Better" and edited["edited_at"]

    # Ann cannot delete Ben's answer along with her own comment; a manager can
    reply = work.ben.post(f"{url}/replies", json={"text": "Agreed"}).json()["replies"][0]
    assert work.ann.delete(url).status_code == 403 and not work.comments(work.ann)[0]["can_delete"]
    assert work.ann.delete(f"/api/comments/{reply['id']}").status_code == 403
    assert work.max.delete(url).status_code == 204
    assert work.comments() == []


def test_who_reaches_the_slide_reaches_its_comments(work):
    here, there = work.say(work.ann, "slide").json(), work.say(work.ann, "slide", sid=work.other).json()
    # Out is no member; Ben has only the first slide
    for who, comment, sid in ((work.out, here, work.sid), (work.ben, there, work.other)):
        assert who.get(f"/api/slides/{sid}/comments").status_code == 403
        assert work.say(who, "slide", sid=sid).status_code == 403
        assert who.post(f"/api/comments/{comment['id']}/replies", json={"text": "x"}).status_code == 403
        assert who.put(f"/api/comments/{comment['id']}", json={"resolved": True}).status_code == 403
        assert who.delete(f"/api/comments/{comment['id']}").status_code == 403
    assert work.ann.put("/api/comments/999", json={"resolved": True}).status_code == 404


def test_the_slide_list_counts_comments_without_replies(work):
    first = work.say(work.ann, "slide").json()
    work.say(work.ann, "pin", x=1, y=1)
    work.ben.post(f"/api/comments/{first['id']}/replies", json={"text": "x"})
    work.ben.put(f"/api/comments/{first['id']}", json={"resolved": True})
    counts = {s["id"]: (s["comment_count"], s["open_comment_count"]) for s in work.ann.get(f"/api/projects/{work.pid}/slides").json()}
    assert counts == {work.sid: (2, 1), work.other: (0, 0)}


def test_a_comment_follows_its_annotation_and_stays_when_it_is_deleted(work):
    shape = work.draw()
    work.say(work.ann, "annotation", annotation_id=shape["id"])
    moved = [[x + 100, y + 200] for x, y in SQUARE]
    work.ann.put(f"/api/annotations/{shape['id']}", json={"coordinates_level0": moved})
    (c,) = work.comments()
    assert (c["x"], c["y"], c["width"]) == (110, 210, 50)

    assert work.ann.delete(f"/api/annotations/{shape['id']}").status_code == 204
    (c,) = work.comments()
    assert c["original_removed"] and c["annotation_id"] is None and (c["x"], c["y"]) == (110, 210)

    work.draw()  # somewhere else: not the one that was deleted
    assert work.comments()[0]["original_removed"]
    back = work.draw(moved)  # undo makes it again, whatever id it gets
    (c,) = work.comments()
    assert c["annotation_id"] == back["id"] and not c["original_removed"]


def test_a_comment_in_a_patch_drawn_annotation_comes_back_with_undo(work):
    patch = work.patches()[1]
    body = {"type": "polygon", "coordinates_patch_local": SQUARE}
    shape = work.ann.post(f"/api/patches/{patch['id']}/annotations", json=body).json()
    work.say(work.ann, "annotation", annotation_id=shape["id"])
    work.ann.delete(f"/api/annotations/{shape['id']}")
    assert work.comments()[0]["original_removed"]
    again = work.ann.post(f"/api/patches/{patch['id']}/annotations", json=body).json()
    assert work.comments()[0]["annotation_id"] == again["id"]


def test_a_comment_outlives_its_patch_and_rejoins_the_same_patch_cut_again(work):
    patch = work.patches()[1]
    work.say(work.ann, "patch", patch_id=patch["id"])
    work.cut(patch_width=300, patch_height=300, stride_x=300, stride_y=300)
    (c,) = work.comments()
    assert c["original_removed"] and (c["x"], c["width"]) == (patch["x"], patch["width_l0"])
    work.cut()
    (c,) = work.comments()
    now = next(p for p in work.patches() if (p["x"], p["y"]) == (patch["x"], patch["y"]))
    assert c["patch_id"] == now["id"] and not c["original_removed"]


def test_comments_are_part_of_a_version(work):
    shape = work.draw()
    top = work.say(work.ann, "annotation", "First", annotation_id=shape["id"]).json()
    work.ben.post(f"/api/comments/{top['id']}/replies", json={"text": "Seen"})
    v1 = work.save()
    assert not work.unsaved()

    work.ann.put(f"/api/comments/{top['id']}", json={"text": "Changed"})
    assert work.unsaved()
    work.max.delete(f"/api/comments/{top['id']}")
    # another project's comment takes the freed id meanwhile
    pid2 = work.max.post("/api/projects", json={"name": "Two"}).json()["id"]
    sid2 = work.max.post(f"/api/projects/{pid2}/slides/upload", files=[("files", ("z.tif", SLIDE, "application/octet-stream"))]).json()["slides"][0]["id"]
    taken = [work.say(work.max, "slide", f"theirs {i}", sid=sid2).json()["id"] for i in range(2)]
    assert top["id"] in taken

    work.open(v1)
    (c,) = work.comments()
    assert (c["text"], c["author"], c["annotation_id"]) == ("First", "Ann", shape["id"]) and [r["text"] for r in c["replies"]] == ["Seen"]
    assert c["can_edit"] and c["id"] != top["id"]
    assert [x["text"] for x in work.comments(work.max, sid2)] == ["theirs 0", "theirs 1"]
    assert all(x["replies"] == [] for x in work.comments(work.max, sid2))
    assert not work.unsaved()


def write_notes(session, work):
    # (requests share the test's one connection, so all of them come before the first change)
    (patch, blank), shape = work.patches()[:2], work.draw()
    session.get(Patch, patch["id"]).notes = " old patch note "
    session.get(GeometryAnnotation, shape["id"]).notes = "old shape note"
    session.get(Patch, blank["id"]).notes = "  "
    session.commit()
    return patch, shape


def test_old_notes_become_comments_once_and_leave_nothing_unsaved(work, session):
    patch, shape = write_notes(session, work)
    work.save()
    bind = session.get_bind()
    assert _carry_notes_into_comments(bind) == 2
    assert _carry_notes_into_comments(bind) == 0  # not again at the next start
    first, second = work.comments()
    assert (first["kind"], first["text"], first["patch_id"], first["from_note"], first["author"]) == ("patch", "old patch note", patch["id"], True, None)
    assert (second["kind"], second["text"], second["annotation_id"], second["x"]) == ("annotation", "old shape note", shape["id"], 10)
    assert not first["can_edit"] and not first["can_delete"] and work.comments(work.max)[0]["can_delete"]
    assert not work.unsaved()

    # deleting it does not leave the note behind in the patch table
    assert work.max.delete(f"/api/comments/{first['id']}").status_code == 204
    table = rows(work.max.get(f"/api/slides/{work.sid}/export/patch_csv", params={"patches": "all"}).text)
    assert {r["notes"].strip() for r in table} == {""}


def test_a_version_from_before_comments_opens_with_its_notes_as_comments(work, session):
    write_notes(session, work)
    vid = work.save()
    # as the release before wrote it: format 1
    version = session.get(ProjectVersion, vid)
    path = versioning.version_dir(get_settings().wsi_storage_dir, version) / "state.jsonl.gz"
    lines = [json.loads(line) for line in gzip.open(path, "rt", encoding="utf-8")]
    lines[0][1]["format"] = 1
    with gzip.open(path, "wt", encoding="utf-8") as out:
        out.writelines(json.dumps(line) + "\n" for line in lines)

    listed = work.max.get(f"/api/projects/{work.pid}/export/comments", params={"version": vid})  # read without opening it
    assert [r["text"] for r in rows(listed.text)] == ["old patch note", "old shape note"]
    work.open(vid)
    assert [c["text"] for c in work.comments()] == ["old patch note", "old shape note"]


def test_the_export_lists_every_comment_and_needs_no_patches(work):
    patch = work.patches()[0]
    top = work.say(work.ann, "slide", "=1+1").json()
    work.ben.post(f"/api/comments/{top['id']}/replies", json={"text": "No, stain"})
    work.say(work.ann, "patch", "Fold here", patch_id=patch["id"])
    work.say(work.max, "pin", "Look", sid=work.other, x=5, y=6)  # that slide has no patches

    res = work.max.get(f"/api/projects/{work.pid}/export", params={"formats": "comments"})
    assert res.headers["content-type"].startswith("text/csv")
    table = rows(res.text)
    assert sorted((r["slide"], r["type"], r["author"], r["text"]) for r in table) == [
        ("s1.tif", "patch", "Ann", "Fold here"), ("s1.tif", "slide", "Ann", "'=1+1"), ("s1.tif", "slide", "Ben", "No, stain"), ("s2.tif", "pin", "Max", "Look"),
    ]  # fmt: skip
    assert all((r["level0_x"] == "") == (r["type"] == "slide") for r in table) and {r["reply_to"] for r in table} == {"", str(top["id"])}
    # an annotator limited to some slides gets only theirs
    assert {r["slide"] for r in rows(work.ben.get(f"/api/projects/{work.pid}/export", params={"formats": "comments"}).text)} == {"s1.tif"}

    # beside other files: one comments.csv for all the slides, those without patches too
    archive = zipfile.ZipFile(io.BytesIO(work.max.get(f"/api/projects/{work.pid}/export", params={"formats": "coco,comments"}).content))
    assert len(rows(archive.read("comments.csv").decode())) == 4
    assert [f["format"] for f in json.loads(archive.read("manifest.json"))["annotation_files"]] == ["coco", "comments"]
    table = rows(work.max.get(f"/api/slides/{work.sid}/export/patch_csv", params={"patches": "all"}).text)
    assert next(r for r in table if r["patch_id"] == str(patch["id"]))["notes"] == "Fold here"


def test_deleting_the_slide_or_the_project_takes_the_comments_along(work, session):
    top = work.say(work.ann, "slide").json()
    work.ben.post(f"/api/comments/{top['id']}/replies", json={"text": "x"})
    work.say(work.ann, "slide", sid=work.other)
    assert work.max.delete(f"/api/slides/{work.sid}").status_code == 204
    assert session.query(Comment).count() == 1
    assert work.max.delete(f"/api/projects/{work.pid}").status_code == 204
    assert session.query(Comment).count() == 0


def test_a_removed_account_leaves_its_comments_under_its_name(work):
    work.say(work.ann, "slide")
    assert work.admin.delete(f"/api/users/{work.people['Ann']['id']}").status_code == 204
    (c,) = work.comments(work.max)
    assert c["author"] == "Ann" and not c["can_edit"]
