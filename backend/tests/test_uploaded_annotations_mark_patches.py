"""An uploaded (whole-slide) annotation belongs to no patch, but the patches it covers count as annotated:
in their status, the patch-size counts and the "annotated" filters -- whether the patches are cut
before or after the upload."""
import pytest

from tests.test_slide_import_api import SLIDE, env, upload  # noqa: F401  (fixture)


@pytest.fixture()
def slide(env):  # noqa: F811
    """A real slide whose configuration cuts a 3 x 2 grid of 512 Level-0 px patches."""
    client, pid, _ = env
    slide_id = upload(client, pid, [("Whole.tif", SLIDE)]).json()["slides"][0]["id"]
    config = client.get(f"/api/projects/{pid}/config").json()
    updated = client.put(
        f"/api/configs/{config['id']}",
        json={"patch_width": 256, "patch_height": 256, "stride_x": 256, "stride_y": 256, "min_tissue_fraction": 0.0},
    )
    assert updated.status_code == 200, updated.text
    return client, slide_id, config["id"]


def upload_square(client, slide_id, x0, y0, side):
    """Import one polygon with no patch of its own, as an uploaded annotation file does."""
    square = [[x0, y0], [x0 + side, y0], [x0 + side, y0 + side], [x0, y0 + side]]
    res = client.post(f"/api/slides/{slide_id}/import-annotations", json={"annotations": [{"type": "polygon", "coordinates": square}]})
    assert res.status_code == 200 and res.json()["imported"] == 1, res.text


def statuses(client, slide_id):
    items = client.get(f"/api/slides/{slide_id}/patches", params={"limit": 5000}).json()["items"]
    return {(p["x"], p["y"]): p["status"] for p in items}


def generate(client, slide_id, config_id):
    res = client.post(f"/api/slides/{slide_id}/generate-patches", json={"config_version_id": config_id})
    assert res.status_code == 200, res.text


def test_patches_cut_after_the_upload_are_annotated_where_it_reaches(slide):
    client, slide_id, config_id = slide
    upload_square(client, slide_id, 400, 100, 200)  # crosses the first two patches of the top row
    generate(client, slide_id, config_id)

    status = statuses(client, slide_id)
    assert {spot for spot, s in status.items() if s == "annotated"} == {(0, 0), (512, 0)}
    assert sum(s == "unannotated" for s in status.values()) == len(status) - 2

    (grid,) = [g for g in client.get(f"/api/slides/{slide_id}/grids").json() if g["active"]]
    assert grid["annotated_patch_count"] == 2
    listed = client.get(f"/api/slides/{slide_id}/patches", params={"limit": 5000, "status": "unannotated"}).json()["items"]
    assert (0, 0) not in {(p["x"], p["y"]) for p in listed}


def test_an_upload_onto_patches_already_cut_marks_them_too(slide):
    client, slide_id, config_id = slide
    generate(client, slide_id, config_id)
    upload_square(client, slide_id, 600, 600, 100)  # inside the second patch of the bottom row
    assert {spot for spot, s in statuses(client, slide_id).items() if s == "annotated"} == {(512, 512)}


def test_a_whole_slide_shape_drawn_or_moved_marks_the_patches_it_reaches(slide):
    client, slide_id, config_id = slide
    generate(client, slide_id, config_id)
    square = [[10, 10], [60, 10], [60, 60], [10, 60]]
    ann = client.post(f"/api/slides/{slide_id}/annotations", json={"type": "polygon", "coordinates_level0": square}).json()
    assert statuses(client, slide_id)[(0, 0)] == "annotated"

    moved = [[x + 1100, y] for x, y in square]
    assert client.put(f"/api/annotations/{ann['id']}", json={"coordinates_level0": moved}).status_code == 200
    assert statuses(client, slide_id)[(1024, 0)] == "annotated"


def test_a_reviewed_patch_keeps_its_status(slide):
    client, slide_id, config_id = slide
    generate(client, slide_id, config_id)
    items = client.get(f"/api/slides/{slide_id}/patches", params={"limit": 5000}).json()["items"]
    first = next(p for p in items if (p["x"], p["y"]) == (0, 0))
    assert client.put(f"/api/patches/{first['id']}", json={"status": "reviewed"}).status_code == 200
    upload_square(client, slide_id, 10, 10, 50)
    assert statuses(client, slide_id)[(0, 0)] == "reviewed"


def test_a_whole_slide_shape_moved_or_deleted_leaves_no_bare_patch_annotated(slide):
    client, slide_id, config_id = slide
    generate(client, slide_id, config_id)
    square = [[10, 10], [60, 10], [60, 60], [10, 60]]
    ann = client.post(f"/api/slides/{slide_id}/annotations", json={"type": "polygon", "coordinates_level0": square}).json()

    moved = [[x + 1100, y] for x, y in square]
    assert client.put(f"/api/annotations/{ann['id']}", json={"coordinates_level0": moved}).status_code == 200
    status = statuses(client, slide_id)
    assert status[(0, 0)] == "unannotated" and status[(1024, 0)] == "annotated"

    assert client.delete(f"/api/annotations/{ann['id']}").status_code == 204
    assert "annotated" not in statuses(client, slide_id).values()


def test_a_patch_with_its_own_shape_stays_annotated_when_a_whole_slide_shape_leaves(slide):
    client, slide_id, config_id = slide
    generate(client, slide_id, config_id)
    items = client.get(f"/api/slides/{slide_id}/patches", params={"limit": 5000}).json()["items"]
    first = next(p for p in items if (p["x"], p["y"]) == (0, 0))
    own = client.post(f"/api/patches/{first['id']}/annotations", json={"type": "polygon", "coordinates_patch_local": [[5, 5], [40, 5], [40, 40]]})
    assert own.status_code == 201, own.text
    ann = client.post(f"/api/slides/{slide_id}/annotations", json={"type": "polygon", "coordinates_level0": [[10, 10], [60, 10], [60, 60]]}).json()
    assert client.delete(f"/api/annotations/{ann['id']}").status_code == 204
    assert statuses(client, slide_id)[(0, 0)] == "annotated"


def test_next_annotated_goes_only_to_patches_with_annotations(slide):
    client, slide_id, config_id = slide
    upload_square(client, slide_id, 600, 100, 100)  # inside the second patch of the top row
    upload_square(client, slide_id, 600, 600, 100)  # inside the second patch of the bottom row
    generate(client, slide_id, config_id)

    def step(index, direction="next"):
        params = {"current_index": index, "direction": direction, "filter": "annotated"}
        return client.get(f"/api/slides/{slide_id}/patches/next", params=params).json()

    first = step(-1)
    assert (first["x"], first["y"]) == (512, 0)
    client.put(f"/api/patches/{first['id']}", json={"status": "reviewed"})  # a validated patch is still an annotated one
    assert step(-1)["id"] == first["id"]
    second = step(first["patch_index"])
    assert (second["x"], second["y"]) == (512, 512)
    assert step(second["patch_index"]) is None
    assert step(second["patch_index"], "prev")["id"] == first["id"]
