"""Marking patches that a whole-slide annotation reaches as annotated.

An uploaded (or whole-slide drawn) annotation belongs to no patch, so the patches it covers would stay
"unannotated": the counts, the gallery and the "annotated" filters would not show it, although every
patch view and export already draws it there (see ``projection.py``). This marks those patches
"annotated", the same as drawing in them would. Only "unannotated" patches change; a reviewed,
skipped or flagged patch keeps its status.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

from app.models.annotation import GeometryAnnotation
from app.models.patch import Patch
from app.models.slide import Slide
from app.services.patch_grid import active_grid_filter
from app.services.projection import project_slide_annotations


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
    reached = project_slide_annotations(annotations, patches)
    for patch in patches:
        if patch.id in reached:
            patch.status = "annotated"
    return len(reached)
