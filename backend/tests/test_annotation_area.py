"""Generate Coords around the slide's annotations ("Annotated area"): only the patches an annotation touches,
tissue or not; a clear refusal when there is nothing to cut around; and Slide Processing told when the
annotations changed since, so it can offer to cut again."""
import pytest

from app.services.patch_grid import GridSpec
from tests.test_slide_import_api import SLIDE, env, upload  # noqa: F401  (fixture)


@pytest.fixture()
def slide(env):  # noqa: F811
    """A real slide (1536 x 1024 Level-0 px) whose configuration cuts 512 Level-0 px patches, with two classes."""
    client, pid, _ = env
    slide_id = upload(client, pid, [("Whole.tif", SLIDE)]).json()["slides"][0]["id"]
    config = client.get(f"/api/projects/{pid}/config").json()
    updated = client.put(
        f"/api/configs/{config['id']}",
        json={
            "patch_width": 256, "patch_height": 256, "stride_x": 256, "stride_y": 256, "min_tissue_fraction": 0.5,
            "annotation_classes": [{"name": "Tumor", "color_hex": "#dc2626"}, {"name": "Stroma", "color_hex": "#16a34a"}],
        },
    )  # fmt: skip
    assert updated.status_code == 200, updated.text
    classes = {c["name"]: c["id"] for c in updated.json()["annotation_classes"]}
    return client, slide_id, config["id"], classes


def square(x0, y0, side):
    return [[x0, y0], [x0 + side, y0], [x0 + side, y0 + side], [x0, y0 + side]]


def draw(client, slide_id, coords, class_id=None):
    res = client.post(f"/api/slides/{slide_id}/annotations", json={"type": "polygon", "coordinates_level0": coords, "class_id": class_id})
    assert res.status_code == 201, res.text
    return res.json()


def cut(client, slide_id, config_id, class_ids=None):
    body = {"config_version_id": config_id, "area": "annotations"}
    if class_ids is not None:
        body["area_class_ids"] = class_ids
    return client.post(f"/api/slides/{slide_id}/generate-patches", json=body)


def spots(client, slide_id):
    return {(p["x"], p["y"]) for p in client.get(f"/api/slides/{slide_id}/patches", params={"limit": 5000}).json()["items"]}


def area(client, slide_id):
    return client.get(f"/api/slides/{slide_id}/annotation-area").json()


def test_the_grid_key_records_the_area_and_its_classes():
    spec = GridSpec(512, 512, 512, 512, 20.0, 0.6).over_annotations([7, 3])
    assert spec.key == "512x512_s512x512_m20_t0_e_a3-7" and GridSpec.from_key(spec.key) == spec
    assert GridSpec.from_key("512x512_s512x512_m20_t0_e_a").area_class_ids == ()
    assert not spec.needs_tissue and not spec.whole_slide and "annotated area" in spec.label


def test_with_no_annotations_it_asks_for_some(slide):
    client, slide_id, config_id, _ = slide
    assert area(client, slide_id)["annotation_count"] == 0
    res = cut(client, slide_id, config_id)
    assert res.status_code == 422 and "no annotations" in res.json()["detail"]
    assert spots(client, slide_id) == set()  # nothing cut


def test_only_the_patches_an_annotation_touches_are_cut_without_tissue_detection(slide):
    client, slide_id, config_id, classes = slide
    draw(client, slide_id, square(400, 100, 200), classes["Tumor"])  # crosses the first two of the top row
    draw(client, slide_id, square(1100, 600, 50), classes["Stroma"])  # inside the last of the bottom row
    res = cut(client, slide_id, config_id)
    assert res.status_code == 200, res.text
    assert res.json()["grid_key"].endswith("_a") and res.json()["kept"] == 3
    assert spots(client, slide_id) == {(0, 0), (512, 0), (1024, 512)}
    assert area(client, slide_id) | {"classes": None} == {
        "annotation_count": 2, "classes": None, "active": True, "class_ids": [], "missing": 0, "removable": 0, "stale": False,
    }  # fmt: skip


def test_a_class_choice_limits_the_area(slide):
    client, slide_id, config_id, classes = slide
    draw(client, slide_id, square(400, 100, 200), classes["Tumor"])
    draw(client, slide_id, square(1100, 600, 50), classes["Stroma"])
    res = cut(client, slide_id, config_id, [classes["Stroma"]])
    assert res.status_code == 200 and spots(client, slide_id) == {(1024, 512)}
    assert area(client, slide_id)["class_ids"] == [classes["Stroma"]]
    # A class with no annotations: refused, saying so.
    other = cut(client, slide_id, config_id, [classes["Stroma"] + 99])
    assert other.status_code == 422 and "chosen classes" in other.json()["detail"]


def test_changed_annotations_are_noticed_and_a_recut_follows_them(slide):
    client, slide_id, config_id, classes = slide
    first = draw(client, slide_id, square(400, 100, 200), classes["Tumor"])
    assert cut(client, slide_id, config_id).status_code == 200
    assert not area(client, slide_id)["stale"]

    # Moved to the bottom-right patch: one new place to cut, two patches no annotation reaches.
    client.put(f"/api/annotations/{first['id']}", json={"coordinates_level0": square(1100, 600, 50)})
    status = area(client, slide_id)
    assert (status["stale"], status["missing"], status["removable"]) == (True, 1, 2)

    # Re-generating with no area given keeps cutting around the annotations, and follows them.
    res = client.post(f"/api/slides/{slide_id}/generate-patches", json={"config_version_id": config_id})
    assert res.status_code == 200 and res.json()["grid_key"].endswith("_a")
    assert spots(client, slide_id) == {(1024, 512)}
    assert not area(client, slide_id)["stale"]


def test_a_patch_with_work_in_it_is_kept_when_its_annotation_goes(slide):
    client, slide_id, config_id, classes = slide
    gone = draw(client, slide_id, square(10, 10, 50), classes["Tumor"])
    assert cut(client, slide_id, config_id).status_code == 200
    (patch,) = client.get(f"/api/slides/{slide_id}/patches").json()["items"]
    client.post(f"/api/patches/{patch['id']}/annotations", json={"type": "point", "coordinates_patch_local": [[5, 5]]})
    client.delete(f"/api/annotations/{gone['id']}")
    assert area(client, slide_id)["removable"] == 0  # the point drawn in it still reaches it
    assert cut(client, slide_id, config_id).status_code == 200 and spots(client, slide_id) == {(0, 0)}


def test_the_project_keeps_its_own_area_after_an_annotated_area_cut(slide):
    client, slide_id, config_id, classes = slide
    draw(client, slide_id, square(10, 10, 50), classes["Tumor"])
    area_of = lambda c: (c["min_tissue_fraction"], c["include_edge_patches"])  # noqa: E731
    before = area_of(client.get(f"/api/configs/{config_id}").json())
    assert cut(client, slide_id, config_id).status_code == 200
    assert area_of(client.get(f"/api/configs/{config_id}").json()) == before == (0.5, before[1])
