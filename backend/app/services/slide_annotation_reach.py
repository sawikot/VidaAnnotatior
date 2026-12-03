"""Which patches a slide's annotations reach.

Two uses:

* Marking patches "annotated" when a whole-slide (e.g. uploaded) annotation covers them. Such an annotation
  belongs to no patch, so the patches it covers would stay "unannotated": the counts, the gallery and the
  "annotated" filters would not show it, although every patch view and export already draws it there
  (see ``projection.py``). Only "unannotated" patches change; a reviewed, skipped or flagged one keeps its status.
* Cutting a grid around the annotations (``GridSpec.annotation_area``): only the patches an annotation
  touches are kept, and Slide Processing can tell when the annotations have changed since.

"Touches" means overlaps the patch by more than a hair: a shape that only shares an edge with a patch
does not reach it.
"""
from __future__ import annotations

from collections.abc import Sequence

from shapely import STRtree
from shapely.geometry import box
from sqlalchemy.orm import Session

from app.models.annotation import GeometryAnnotation
from app.models.patch import Patch
from app.models.slide import Slide
from app.services.patch_grid import GridSpec, active_grid_filter
from app.services.projection import level0_geometry

_EDGE = 0.5  # Level-0 px: a shape that only touches a patch's border does not reach it


def touched(annotations: Sequence[GeometryAnnotation], rects: Sequence[tuple[float, float, float, float]]) -> set[int]:
    """Indexes of the `rects` (x, y, width, height in Level-0 px) that any of `annotations` reaches."""
    if not annotations or not rects:
        return set()
    geometries = [g for g in (level0_geometry(a.type, a.coordinates_level0) for a in annotations) if g is not None]
    if not geometries:
        return set()
    tree = STRtree([box(x + _EDGE, y + _EDGE, x + max(w - _EDGE, _EDGE + 0.01), y + max(h - _EDGE, _EDGE + 0.01)) for x, y, w, h in rects])
    pairs = tree.query(geometries, predicate="intersects")  # [[annotation index...], [rect index...]]
    return {int(i) for i in pairs[1]}


def area_annotations(db: Session, slide: Slide, config_version_id: int | None, class_ids: Sequence[int] = ()) -> list[GeometryAnnotation]:
    """The slide's annotations (whole-slide and patch-drawn) that decide an annotated-area grid: those of
    `class_ids`, or every one when that is empty."""
    query = db.query(GeometryAnnotation).filter(GeometryAnnotation.slide_id == slide.id)
    if config_version_id is not None:
        query = query.filter(GeometryAnnotation.config_version_id == config_version_id)
    if class_ids:
        query = query.filter(GeometryAnnotation.class_id.in_(list(class_ids)))
    return query.all()


def area_status(db: Session, slide: Slide, spec: GridSpec, candidates: list) -> dict:  # noqa: ANN001 - CandidatePatch
    """How the slide's current patches of the annotated-area grid `spec` compare with what cutting it again
    would give: patch places now reached by annotations but without a patch (`missing`), and patches no
    annotation reaches any more that a re-cut would remove (`removable`: none drawn in them)."""
    annotations = area_annotations(db, slide, slide.active_config_version_id, spec.area_class_ids)
    spots = [(c.x, c.y, c.width_l0, c.height_l0) for c in candidates]
    wanted = {spots[i] for i in touched(annotations, spots)}
    patches = db.query(Patch).filter(Patch.slide_id == slide.id, Patch.grid_key == spec.key).all()
    have = {(p.x, p.y, p.width_l0, p.height_l0): p for p in patches}
    drawn_in = {pid for (pid,) in db.query(GeometryAnnotation.patch_id).filter(GeometryAnnotation.patch_id.in_([p.id for p in patches]))} if patches else set()
    missing = len(wanted - set(have))
    removable = sum(1 for spot, p in have.items() if spot not in wanted and p.id not in drawn_in)
    return {"annotation_count": len(annotations), "missing": missing, "removable": removable, "stale": bool(missing or removable)}


def mark_patches_reached_by_slide_annotations(db: Session, slide: Slide) -> int:
    """Mark the slide's unannotated patches (active grid) that a whole-slide annotation reaches as
    annotated. Returns how many changed. Not committed; new patches must be flushed first (they need ids)."""
    query = db.query(GeometryAnnotation).filter(GeometryAnnotation.slide_id == slide.id, GeometryAnnotation.patch_id.is_(None))
    if slide.active_config_version_id is not None:
        query = query.filter(GeometryAnnotation.config_version_id == slide.active_config_version_id)
    annotations = query.all()
    if not annotations:
        return 0
    patches = active_grid_filter(db.query(Patch).filter(Patch.slide_id == slide.id, Patch.status == "unannotated"), slide).all()
    reached = touched(annotations, [(p.x, p.y, p.width_l0, p.height_l0) for p in patches])
    for i in reached:
        patches[i].status = "annotated"
    return len(reached)
